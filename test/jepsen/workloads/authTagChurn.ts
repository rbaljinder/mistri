/**
 * Jepsen Auth Tag-Map Churn, TTL Pruning & Cross-Pod Valkey Invalidation workload.
 *
 * Topology:
 *  - Phase 1 (Deterministic scale proof): drives `createAuthStoreReads` past
 *    `MAX_TAG_SEQ` (40,000) targeted revocations across a controlled monotonic
 *    clock, proving Wave 2's `tagAt` TTL pruning prevents cluster-wide
 *    `bumpGlobal` stampedes while still honoring the hard memory-bound ceiling
 *    when >40,000 active tags churn inside a single 60 s window.
 *  - Phase 2 (Live Valkey L2 + Pub/Sub chaos): connects two independent
 *    `createAuthStoreReads` pods over `createSharedCache` + `ValkeyCacheStore`
 *    behind a `FaultProxy` to a live Valkey 8 server.
 *
 * Behaviour under test:
 *  - Concurrent workers read & cache tagged sessions across both pods while
 *    revokers mutate the authoritative backing store and fire targeted SQL
 *    `DELETE FROM mistri.auth_session WHERE "userId" = $1` notifications.
 *  - Nemesis injects Valkey network partitions, TCP resets, and latency spikes.
 *  - Verifies:
 *    1. Zero cluster stampede on expired-tag churn past 40,000 tags.
 *    2. Hard fail-closed global wipe when >40,000 live tags churn within 60 s.
 *    3. Zero stale post-revocation reads on the mutating pod.
 *    4. Zero stale post-revocation reads on the peer pod after Pub/Sub delivery
 *       and after Valkey partition heal / Pub/Sub reconnect.
 *    5. Unrelated active bystander sessions stay cached during targeted
 *       revocations (no unnecessary global wipes).
 */
import { join } from 'node:path';
import { scopedCache, ValkeyCacheStore } from '../../../packages/engine/src/adapters/cache/cacheStore.js';
import { RespClient, RespSubscriber } from '../../../packages/engine/src/adapters/cache/resp.js';
import { createAuthStoreReads } from '../../../packages/mistri/src/server/auth/authStoreReads.js';
import { createSharedCache } from '../../../packages/mistri/src/server/cache/sharedCache.js';
import { FaultProxy, type FaultProxyStats } from '../faultProxy.js';
import { HistoryRecorder } from '../history.js';
import { SeededRng, sleep } from '../pgHelper.js';

export interface AuthTagChurnWorkloadOptions {
  readonly valkeyUrl: string;
  readonly durationSec: number;
  readonly concurrency: number;
  readonly nemesis: boolean;
  readonly seed: number;
  readonly outDir?: string;
}

export interface AuthTagChurnViolation {
  readonly code: string;
  readonly detail: string;
}

export interface AuthTagChurnCheckResult {
  readonly valid: boolean;
  readonly violations: readonly AuthTagChurnViolation[];
  readonly summary: {
    readonly phase1PrunedTagsChurned: number;
    readonly phase1StampedePrevented: boolean;
    readonly phase1HardCapEnforced: boolean;
    readonly crossPodReadsOk: number;
    readonly targetedRevocations: number;
    readonly bystanderCacheHits: number;
    readonly partitionReconnectChecks: number;
    readonly staleLocalReads: number;
    readonly staleCrossPodReads: number;
  };
}

export interface AuthTagChurnWorkloadReport {
  readonly workload: 'auth-tag-churn';
  readonly valid: boolean;
  readonly durationMs: number;
  readonly nemesisEvents: number;
  readonly proxyStats: readonly { readonly node: string; readonly stats: FaultProxyStats }[];
  readonly check: AuthTagChurnCheckResult;
  readonly historyFiles?: { readonly jsonl: string; readonly edn: string };
}

interface SessionRecord {
  readonly userId: string;
  readonly sessionId: string;
  readonly token: string;
  readonly version: number;
  readonly revoked: boolean;
}

export async function runAuthTagChurnWorkload(options: AuthTagChurnWorkloadOptions): Promise<AuthTagChurnWorkloadReport> {
  const startedAt = Date.now();
  const rng = new SeededRng(options.seed);
  const history = new HistoryRecorder<unknown>();
  const violations: AuthTagChurnViolation[] = [];

  let nemesisEvents = 0;
  let phase1PrunedTagsChurned = 0;
  let phase1StampedePrevented = false;
  let phase1HardCapEnforced = false;
  let crossPodReadsOk = 0;
  let targetedRevocations = 0;
  let bystanderCacheHits = 0;
  let partitionReconnectChecks = 0;
  let staleLocalReads = 0;
  let staleCrossPodReads = 0;

  // ---------------------------------------------------------------------------
  // Phase 1: Deterministic 40,000+ tag-churn & TTL pruning verification
  // ---------------------------------------------------------------------------
  {
    let fakeNow = 1_700_000_000_000;
    const clock = () => fakeNow;
    const storeUrl = `postgres://jepsen-phase1-${options.seed}@127.0.0.1:5432/auth_prune`;
    const reads = createAuthStoreReads(storeUrl, 60_000, clock);
    const fakeClient = {};

    // Fill tagSeq close to MAX_TAG_SEQ (40,000) at T0.
    const batch1 = 39_990;
    for (let i = 0; i < batch1; i++) {
      const done = reads.statement(fakeClient, 'DELETE FROM mistri.auth_session WHERE id = $1', [`expired-sess-${i}`]);
      done();
    }
    phase1PrunedTagsChurned += batch1;

    // Advance clock past MAX_TAG_AGE_MS (60 s) and prime a fresh quiet user session.
    fakeNow += 61_000;
    let quietLoads = 0;
    const loadQuiet = async () => {
      quietLoads++;
      return { userId: 'quiet-user', sessionId: 'quiet-sess', active: true };
    };
    await reads.read('sess:quiet', loadQuiet, { tags: { userId: 'quiet-user', sessionId: 'quiet-sess' } });

    // Churn 2,500 more targeted revocations at T0 + 62s.
    // Without Wave 2's tagAt TTL pruning, crossing 40,000 triggers bumpGlobal and evicts quiet-user.
    fakeNow += 1_000;
    const batch2 = 2_500;
    for (let i = 0; i < batch2; i++) {
      const done = reads.statement(fakeClient, 'DELETE FROM mistri.auth_session WHERE id = $1', [`fresh-sess-${i}`]);
      done();
    }
    phase1PrunedTagsChurned += batch2;

    const loadsBefore = quietLoads;
    await reads.read('sess:quiet', loadQuiet, { tags: { userId: 'quiet-user', sessionId: 'quiet-sess' } });
    if (quietLoads === loadsBefore) {
      phase1StampedePrevented = true;
      history.ok(0, 'phase1-ttl-prune', { churned: phase1PrunedTagsChurned, quietLoads });
    } else {
      violations.push({
        code: 'TAG_TTL_PRUNE_STAMPEDE',
        detail: `Quiet user session was globally evicted after expired-tag churn (loads went ${loadsBefore} -> ${quietLoads})`,
      });
    }

    // Hard-cap fail-safe check: churn 40,500 DISTINCT tags within the same 1 s window (none expired).
    // Must trigger bumpGlobal so memory stays bounded and quiet-user is evicted.
    const capStoreUrl = `postgres://jepsen-phase1-cap-${options.seed}@127.0.0.1:5432/auth_cap`;
    let capNow = 1_700_100_000_000;
    const capReads = createAuthStoreReads(capStoreUrl, 60_000, () => capNow);
    let capQuietLoads = 0;
    const loadCapQuiet = async () => {
      capQuietLoads++;
      return { userId: 'cap-quiet', sessionId: 'cap-quiet-sess', active: true };
    };
    await capReads.read('sess:cap-quiet', loadCapQuiet, { tags: { userId: 'cap-quiet', sessionId: 'cap-quiet-sess' } });
    for (let i = 0; i < 40_500; i++) {
      const done = capReads.statement(fakeClient, 'DELETE FROM mistri.auth_session WHERE id = $1', [`burst-sess-${i}`]);
      done();
    }
    const capLoadsBefore = capQuietLoads;
    await capReads.read('sess:cap-quiet', loadCapQuiet, { tags: { userId: 'cap-quiet', sessionId: 'cap-quiet-sess' } });
    if (capQuietLoads > capLoadsBefore) {
      phase1HardCapEnforced = true;
      history.ok(0, 'phase1-hard-cap', { evictedOnOverflow: true });
    } else {
      violations.push({
        code: 'TAG_HARD_CAP_NOT_ENFORCED',
        detail: `40,500 active tags within 1 s did not trigger global safety fallback`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 2: Two live pods over Valkey L2 + Pub/Sub behind FaultProxy
  // ---------------------------------------------------------------------------
  const parsedValkey = new URL(options.valkeyUrl);
  const valkeyHost = parsedValkey.hostname || '127.0.0.1';
  const valkeyPort = Number(parsedValkey.port || 6379);
  const valkeyDb = Number(parsedValkey.pathname.replace(/^\//, '') || 0);

  const proxy = new FaultProxy(valkeyHost, valkeyPort);
  await proxy.start();

  const makePod = (podName: string) => {
    const respOpts = {
      host: proxy.host,
      port: proxy.port,
      tls: false as const,
      db: valkeyDb,
      policy: { allowPrivate: true, allowLinkLocal: false },
      connectTimeoutMs: 400,
      commandTimeoutMs: 400,
      retryAfterMs: 120,
    };
    const client = new RespClient(respOpts);
    const subscriber = new RespSubscriber(respOpts);
    const raw = new ValkeyCacheStore(client, () => {}, subscriber);
    const store = scopedCache(raw, `jepsen-auth:${options.seed}`);
    const shared = createSharedCache({
      store,
      namespace: `auth-churn-${options.seed}`,
      secret: 'jepsen-auth-tag-churn-shared-secret-32-bytes',
      origin: podName,
    });
    return { client, raw, shared };
  };

  const podA = makePod('pod-a');
  const podB = makePod('pod-b');

  try {
    const authStoreUrl = `postgres://jepsen-live-${options.seed}@127.0.0.1:5432/auth_live`;
    let monoNow = Date.now();
    const monotonicClock = () => {
      const now = Date.now();
      if (now > monoNow) monoNow = now;
      return monoNow;
    };

    const readsA = createAuthStoreReads(authStoreUrl, 60_000, monotonicClock, podA.shared);
    const readsB = createAuthStoreReads(authStoreUrl, 60_000, monotonicClock, podB.shared);

    // Give Pub/Sub subscribers a moment to establish their Valkey subscriptions.
    await sleep(180);

    // Authoritative backing store for 24 regular users + 1 untouched bystander.
    const users = new Map<string, SessionRecord>();
    const setActiveUser = (userId: string, version: number) => {
      users.set(userId, {
        userId,
        sessionId: `s-${userId}-v${version}`,
        token: `tok-${userId}-v${version}`,
        version,
        revoked: false,
      });
    };
    const userIds = Array.from({ length: 24 }, (_, i) => `user-${i}`);
    for (const uid of userIds) setActiveUser(uid, 1);
    setActiveUser('bystander', 1);

    const loadUser = (uid: string, counter?: { loads: number }) => async (): Promise<SessionRecord | null> => {
      if (counter) counter.loads++;
      const rec = users.get(uid);
      if (!rec || rec.revoked) return null;
      return rec;
    };

    const readOpts = {
      keep: (val: SessionRecord | null) => val !== null && !val.revoked,
      tags: (val: SessionRecord | null) => (val ? { userId: val.userId, sessionId: val.sessionId, token: val.token } : undefined),
    };

    // Prime bystander on both pods.
    const bystanderCounterA = { loads: 0 };
    const bystanderCounterB = { loads: 0 };
    await readsA.read('k:bystander', loadUser('bystander', bystanderCounterA), readOpts);
    await readsB.read('k:bystander', loadUser('bystander', bystanderCounterB), readOpts);

    let partitioned = false;
    let lastFaultAt = 0;
    const inFlightRevoke = new Set<string>();
    const stopAt = Date.now() + options.durationSec * 1_000;
    const fakePgClient = {};

    const nemesisLoop = async () => {
      if (!options.nemesis) return;
      let round = 0;
      let victimSeq = 0;
      while (Date.now() < stopAt) {
        await sleep(450);
        if (Date.now() >= stopAt) break;
        const action = round % 3;
        round++;
        nemesisEvents++;

        if (action === 0) {
          // Dedicated victim per partition round so concurrent workers never race to reactivate it.
          const victim = `partition-victim-${++victimSeq}`;
          setActiveUser(victim, 1);
          // Warm victim on podB BEFORE partition so it sits in BOTH podB L1 and Valkey L2!
          await readsB.read(`k:${victim}`, loadUser(victim), readOpts);
          // Give L2 setSealed a moment to land in Valkey before cutting the link.
          await sleep(30);

          partitioned = true;
          lastFaultAt = Date.now();
          proxy.setPartition(true);
          history.info('nemesis', 'valkey-partition-start', { victim });
          await sleep(220);

          // Revoke victim on podA during partition (its Valkey setMarker/publish/deleteKey all fail!).
          const cur = users.get(victim)!;
          users.set(victim, { ...cur, revoked: true });
          const done = readsA.statement(fakePgClient, 'DELETE FROM mistri.auth_session WHERE "userId" = $1', [victim]);
          done();
          targetedRevocations++;

          await sleep(220);
          proxy.setPartition(false);
          partitioned = false;
          lastFaultAt = Date.now();
          history.info('nemesis', 'valkey-partition-heal', { victim });

          // Wait for RespSubscriber reconnect + onReconnect globalAt floor bump on podB.
          await sleep(450);
          const afterHeal = await readsB.read(`k:${victim}`, loadUser(victim), readOpts);
          partitionReconnectChecks++;
          if (afterHeal !== null) {
            staleCrossPodReads++;
            violations.push({
              code: 'STALE_POST_PARTITION_RECONNECT',
              detail: `podB still served revoked session for ${victim} after Valkey partition heal: ${JSON.stringify(afterHeal)}`,
            });
          } else {
            history.ok('nemesis', 'partition-reconnect-evicted', { victim });
          }
        } else if (action === 1) {
          lastFaultAt = Date.now();
          const count = proxy.resetConnections();
          history.info('nemesis', 'valkey-tcp-reset', { sockets: count });
        } else {
          proxy.setLatency(30, 15);
          history.info('nemesis', 'valkey-latency', { ms: 30 });
          await sleep(220);
          proxy.setLatency(0, 0);
        }
      }
      proxy.heal();
      partitioned = false;
      lastFaultAt = Date.now();
    };

    const workerLoop = async (workerId: number) => {
      while (Date.now() < stopAt) {
        const uid = userIds[rng.int(0, userIds.length)]!;
        const roll = rng.next();

        if (roll < 0.25) {
          // Targeted revocation on podA + immediate local freshness assertion.
          const cur = users.get(uid)!;
          if (!cur.revoked && !inFlightRevoke.has(uid)) {
            inFlightRevoke.add(uid);
            try {
              const healthyBefore = !partitioned && Date.now() - lastFaultAt > 350;
              users.set(uid, { ...cur, revoked: true });
              const done = readsA.statement(fakePgClient, 'DELETE FROM mistri.auth_session WHERE "userId" = $1', [uid]);
              done();
              targetedRevocations++;
              history.invoke(workerId, 'revoke-user', { uid, version: cur.version });

              const localCheck = await readsA.read(`k:${uid}`, loadUser(uid), readOpts);
              if (localCheck !== null) {
                staleLocalReads++;
                violations.push({
                  code: 'STALE_LOCAL_POST_REVOKE',
                  detail: `podA returned revoked session for ${uid} immediately after targeted revocation`,
                });
              } else {
                history.ok(workerId, 'revoke-user', { uid, version: cur.version });
              }

              // If Valkey remained fault-free throughout, allow brief Pub/Sub propagation and verify podB.
              if (healthyBefore) {
                await sleep(80);
                if (!partitioned && Date.now() - lastFaultAt > 350) {
                  const peerCheck = await readsB.read(`k:${uid}`, loadUser(uid), readOpts);
                  if (peerCheck !== null) {
                    staleCrossPodReads++;
                    violations.push({
                      code: 'STALE_CROSS_POD_POST_REVOKE',
                      detail: `podB served stale session for revoked ${uid} over healthy Valkey Pub/Sub`,
                    });
                  }
                }
              }

              // Re-issue next version so the user remains active for subsequent cycles.
              setActiveUser(uid, cur.version + 1);
            } finally {
              inFlightRevoke.delete(uid);
            }
          }
        } else if (roll < 0.4) {
          // Bystander L1 cache hit check on podA (should stay cached across targeted revocations).
          const beforeLoads = bystanderCounterA.loads;
          const val = await readsA.read('k:bystander', loadUser('bystander', bystanderCounterA), readOpts);
          if (val && bystanderCounterA.loads === beforeLoads) {
            bystanderCacheHits++;
          }
        } else {
          // Normal concurrent reads across both pods.
          const pod = roll < 0.7 ? readsA : readsB;
          await pod.read(`k:${uid}`, loadUser(uid), readOpts);
          crossPodReadsOk++;
        }

        await sleep(rng.int(5, 25));
      }
    };

    const workers = Math.max(2, options.concurrency);
    await Promise.all([...Array.from({ length: workers }, (_, i) => workerLoop(i)), nemesisLoop()]);

    // Post-chaos clean convergence check after healing proxy.
    proxy.heal();
    await sleep(250);
    const finalTarget = 'user-0';
    setActiveUser(finalTarget, 999);
    await readsB.read(`k:${finalTarget}`, loadUser(finalTarget), readOpts);
    users.set(finalTarget, { ...users.get(finalTarget)!, revoked: true });
    const done = readsA.statement(fakePgClient, 'DELETE FROM mistri.auth_session WHERE "userId" = $1', [finalTarget]);
    done();
    await sleep(150);
    const postHealPeer = await readsB.read(`k:${finalTarget}`, loadUser(finalTarget), readOpts);
    if (postHealPeer !== null) {
      staleCrossPodReads++;
      violations.push({
        code: 'POST_HEAL_PEER_STALE',
        detail: `podB failed to evict ${finalTarget} after full proxy heal`,
      });
    }

    if (bystanderCacheHits === 0) {
      violations.push({
        code: 'BYSTANDER_NO_CACHE_HITS',
        detail: 'Expected targeted revocations to preserve bystander L1 cache hits, observed 0',
      });
    }
  } finally {
    await podA.raw.close().catch(() => {});
    await podB.raw.close().catch(() => {});
    await proxy.close().catch(() => {});
  }

  const check: AuthTagChurnCheckResult = {
    valid: violations.length === 0,
    violations,
    summary: {
      phase1PrunedTagsChurned,
      phase1StampedePrevented,
      phase1HardCapEnforced,
      crossPodReadsOk,
      targetedRevocations,
      bystanderCacheHits,
      partitionReconnectChecks,
      staleLocalReads,
      staleCrossPodReads,
    },
  };

  const historyFiles = options.outDir ? history.writeFiles(join(options.outDir, 'auth-tag-churn-history')) : undefined;

  return {
    workload: 'auth-tag-churn',
    valid: check.valid,
    durationMs: Date.now() - startedAt,
    nemesisEvents,
    proxyStats: [{ node: 'valkey', stats: proxy.stats() }],
    check,
    ...(historyFiles ? { historyFiles } : {}),
  };
}
