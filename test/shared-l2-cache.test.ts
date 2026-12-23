/**
 * Pluggable L2 + Pub/Sub caching layer:
 * - AES-256-GCM sealing + Date codec + tamper/AAD/wrong-key rejection
 * - Multi-pod auth session cache (L1 + sealed L2 + Pub/Sub targeted eviction + cold-pod revocation markers + reconnect L1 flush)
 * - Multi-pod admission evidence cache (L1 + sealed L2 + Pub/Sub drop + sign-out revocation)
 * - Multi-pod tenant context leases (open on Pod A -> read/renew/switch/release/reclaim/sign-out on Pod B)
 * - Clean L1-only behavior when no shared cache is configured
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test, type TestContext } from 'node:test';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { MemoryCacheStore, ValkeyCacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import { RespClient, RespSubscriber } from '../packages/engine/src/adapters/cache/resp.js';
import { readSqliteReadCatalog } from '../packages/engine/src/adapters/scoped/sqliteScopeCatalog.js';
import { TenantContextError } from '../packages/engine/src/server/evidence.js';
import type { RowScope } from '../packages/engine/src/shared/rowScope.js';
import { appResourceCatalog } from '../packages/mistri/src/server/app/appResources.js';
import { createAuthStoreReads } from '../packages/mistri/src/server/auth/authStoreReads.js';
import {
  activeSharedCache,
  configureSharedCache,
  createSharedCache,
  type SharedCacheHandle,
} from '../packages/mistri/src/server/cache/sharedCache.js';
import { createFlagSnapshotCache } from '../packages/mistri/src/server/flags/flagSnapshotCache.js';
import {
  createAdmissionCache,
  endAdmissionSession,
  noteAdmissionSession,
} from '../packages/mistri/src/server/tenant/tenantAdmissionCache.js';
import { createTenantContexts, TenantLeaseError } from '../packages/mistri/src/server/tenant/tenantContexts.js';
import { createTenantDeployment } from '../packages/mistri/src/server/tenant/tenantDeployment.js';
import { captureTenantOwnership } from '../packages/mistri/src/server/tenant/tenantOwnership.js';
import { openSqliteTenantReadSource } from '../packages/mistri/src/server/tenant/tenantReadSource.js';
import { createSqliteTenantAdministration, provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { openSqliteTenantWriteSource } from '../packages/mistri/src/server/tenant/tenantWriteSource.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { startFakeValkey, type FakeValkey } from './support/fakeValkey.js';

const PERMISSIVE = { allowPrivate: true, allowLinkLocal: false };
const SECRET = 'mistri-test-l2-cache-secret-at-least-32-bytes-long!!';
const OTHER_SECRET = 'different-test-l2-cache-secret-at-least-32-bytes!!!!';

let fake: FakeValkey;
before(async () => {
  fake = await startFakeValkey({ password: 'l2-password' });
});
after(async () => {
  configureSharedCache(undefined);
  await fake.close();
});

const waitFor = async (predicate: () => boolean, timeoutMs = 1_500) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(predicate(), 'timed out waiting for cross-pod state');
};

function openPodValkey(namespace: string, origin: string, secret: string | undefined = SECRET) {
  const opts = {
    host: '127.0.0.1',
    port: fake.port,
    tls: false,
    password: 'l2-password',
    policy: PERMISSIVE,
    retryAfterMs: 30,
  };
  const store = new ValkeyCacheStore(new RespClient(opts), () => {}, new RespSubscriber(opts));
  const handle = createSharedCache({ store, namespace, origin, ...(secret === undefined ? { environment: {} } : { secret }) });
  return { store, handle };
}

test('sharedCache: AES-256-GCM sealing preserves Dates and rejects tampering, AAD swaps, and wrong secrets', async () => {
  const rawStore = new MemoryCacheStore();
  const handle = createSharedCache({ store: rawStore, namespace: 'seal-test', secret: SECRET });
  const other = createSharedCache({ store: rawStore, namespace: 'seal-test', secret: OTHER_SECRET });
  assert.equal(handle.canSeal, true);

  const expiresAt = new Date('2027-05-01T12:00:00.000Z');
  await handle.setSealed('auth', 'k1', { user: { id: 'user-secret-u1' }, session: { id: 's1', expiresAt } }, 60_000);

  // Stored value in backing store is encrypted ciphertext, not plaintext JSON.
  const raw = await rawStore.get('mistri:l2:seal-test:k1');
  assert.ok(raw && raw.startsWith('v1.') && !raw.includes('user-secret-u1') && !raw.includes('2027'));

  // Round-trip preserves Date instance.
  const opened = await handle.getSealed<{ user: { id: string }; session: { id: string; expiresAt: Date } }>('auth', 'k1');
  assert.ok(opened);
  assert.equal(opened.user.id, 'user-secret-u1');
  assert.ok(opened.session.expiresAt instanceof Date);
  assert.equal(opened.session.expiresAt.getTime(), expiresAt.getTime());

  // Wrong secret cannot open it.
  assert.equal(await other.getSealed('auth', 'k1'), undefined);
  // Wrong purpose (AAD mismatch) cannot open it.
  assert.equal(await handle.getSealed('admission', 'k1'), undefined);
  // Swapping ciphertext to another key (AAD mismatch) fails verification.
  await rawStore.set('mistri:l2:seal-test:k2', raw, 60_000);
  assert.equal(await handle.getSealed('auth', 'k2'), undefined);
  // Tampering with ciphertext fails GCM auth tag.
  await rawStore.set('mistri:l2:seal-test:k1', `${raw.slice(0, -2)}AA`, 60_000);
  assert.equal(await handle.getSealed('auth', 'k1'), undefined);

  // Without a >=32-byte secret, sealing is disabled (fail closed) while unconfigured default is undefined.
  const unsealed = createSharedCache({ store: rawStore, namespace: 'no-secret', environment: {} });
  assert.equal(unsealed.canSeal, false);
  await unsealed.setSealed('auth', 'plain', { secret: 'nope' }, 60_000);
  assert.equal(await rawStore.get('mistri:l2:no-secret:plain'), undefined);
  assert.equal(activeSharedCache(), undefined);
});

test('authStoreReads: shares sealed sessions across pods, evicts via Pub/Sub, blocks cold pods via revocation markers, and flushes on reconnect', async (t) => {
  const podA = openPodValkey('auth-mp', 'pod-a');
  const podB = openPodValkey('auth-mp', 'pod-b');
  const podC = openPodValkey('auth-mp', 'pod-c');
  t.after(async () => {
    await Promise.all([podA.store.close(), podB.store.close(), podC.store.close()]);
  });

  let now = 10_000;
  const clock = () => now;
  const url = 'postgres://user:pass@remote.db:5432/auth_mp';
  const readsA = createAuthStoreReads(url, 60_000, clock, podA.handle);
  const readsB = createAuthStoreReads(url, 60_000, clock, podB.handle);
  await waitFor(() => fake.commands.filter((cmd) => cmd[0] === 'SUBSCRIBE').length >= 2);

  let dbReadsA = 0;
  let dbReadsB = 0;
  let dbReadsC = 0;
  const expiresAt = new Date(now + 120_000);

  // 1. Pod A loads from PG -> writes through sealed entry to Valkey L2.
  const answerA = await readsA.read(
    'get-session:fixed:cred-alice',
    async () => {
      dbReadsA += 1;
      return { user: { id: 'alice' }, session: { id: 'sess-1', expiresAt } };
    },
    { tags: { sessionId: 'sess-1', userId: 'alice' } },
  );
  assert.equal(dbReadsA, 1);
  assert.equal(answerA.user.id, 'alice');
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SET' && cmd[1].includes('auth:e:')));

  // 2. Pod B hits Valkey L2 with 0 PG queries, preserving Date instance.
  now += 500;
  const answerB = await readsB.read(
    'get-session:fixed:cred-alice',
    async () => {
      dbReadsB += 1;
      return { user: { id: 'alice-fresh' }, session: { id: 'sess-1', expiresAt } };
    },
    { tags: { sessionId: 'sess-1', userId: 'alice' } },
  );
  assert.equal(dbReadsB, 0);
  assert.equal(answerB.user.id, 'alice');
  assert.ok(answerB.session.expiresAt instanceof Date);

  // 3. Pod A revokes sess-1 -> writes revocation marker + publishes Pub/Sub -> Pod B L1 is evicted immediately.
  now += 100;
  const client = {};
  const finish = readsA.statement(client, 'DELETE FROM mistri.auth_session WHERE id = $1', ['sess-1']);
  finish();
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'PUBLISH' && cmd[1].includes('auth.evict')));
  await new Promise((resolve) => setTimeout(resolve, 40));

  now += 50;
  const afterRevokeB = await readsB.read(
    'get-session:fixed:cred-alice',
    async () => {
      dbReadsB += 1;
      return { user: { id: 'alice-reloaded' }, session: { id: 'sess-1', expiresAt } };
    },
    { keep: () => false, tags: { sessionId: 'sess-1', userId: 'alice' } },
  );
  assert.equal(dbReadsB, 1);
  assert.equal(afterRevokeB.user.id, 'alice-reloaded');

  // 4. Cold Pod C starts AFTER revocation (missed the Pub/Sub event):
  //    even if a stale entry is re-planted at an earlier timestamp, Pod C sees the revocation marker and hits PG.
  const readsC = createAuthStoreReads(url, 60_000, clock, podC.handle);
  const answerC = await readsC.read(
    'get-session:fixed:cred-alice',
    async () => {
      dbReadsC += 1;
      return { user: { id: 'alice-cold-pg' }, session: { id: 'sess-1', expiresAt } };
    },
    { keep: () => false, tags: { sessionId: 'sess-1', userId: 'alice' } },
  );
  assert.equal(dbReadsC, 1);
  assert.equal(answerC.user.id, 'alice-cold-pg');

  // 5. Valkey outage + restart -> Pod B degrades cleanly during outage, then onReconnect flushes Pod B L1.
  now += 100;
  await readsB.read(
    'get-session:fixed:cred-bob',
    async () => {
      dbReadsB += 1;
      return { user: { id: 'bob' }, session: { id: 'sess-2', expiresAt } };
    },
    { tags: { sessionId: 'sess-2', userId: 'bob' } },
  );
  const bobReadsBeforeOutage = dbReadsB;
  await fake.stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await fake.start();
  // Wait for RespSubscriber reconnect + onReconnect flush on Pod B.
  await new Promise((resolve) => setTimeout(resolve, 150));
  await readsB.read(
    'get-session:fixed:cred-bob',
    async () => {
      dbReadsB += 1;
      return { user: { id: 'bob-after-reconnect' }, session: { id: 'sess-2', expiresAt } };
    },
    { tags: { sessionId: 'sess-2', userId: 'bob' } },
  );
  assert.equal(dbReadsB, bobReadsBeforeOutage + 1);
});

test('authStoreReads: never resurrects pre-partition or post-tag-eviction Valkey L2 entries', async (t) => {
  const podA = openPodValkey('auth-resurrect', 'pod-a');
  const podB = openPodValkey('auth-resurrect', 'pod-b');
  t.after(async () => {
    await Promise.all([podA.store.close(), podB.store.close()]);
  });

  let now = 2_000_000_000_000;
  const clock = () => now;
  const url = 'postgres://user:pass@db.example/auth_resurrect';
  const readsB = createAuthStoreReads(url, 60_000, clock, podB.handle);
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SUBSCRIBE' && cmd[1].includes('auth.evict')));

  const expiresAt = new Date(now + 3_600_000);
  let dbReadsB = 0;

  // 1. Pod B warms carol into both L1 and Valkey L2 at `at = now`.
  const first = await readsB.read(
    'get-session:fixed:cred-carol',
    async () => {
      dbReadsB += 1;
      return { user: { id: 'carol' }, session: { id: 'sess-carol', expiresAt } };
    },
    { tags: { sessionId: 'sess-carol', userId: 'carol' } },
  );
  assert.equal(dbReadsB, 1);
  assert.equal(first.user.id, 'carol');
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SET' && cmd[1].includes('auth:e:')));

  // 2. Simulate a Valkey network partition: Valkey preserves the pre-partition sealed L2 entry
  //    (unlike a cold Valkey restart), while Pod B drops and reconnects its subscriber at now + 200.
  now += 200;
  await fake.stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await fake.start();
  // Wait for RespSubscriber reconnect + onReconnect globalAt floor bump on Pod B.
  await new Promise((resolve) => setTimeout(resolve, 150));

  // Even if the pre-partition L2 entry is still present in Valkey with `at < globalAt`,
  // Pod B MUST NOT resurrect it from L2 and MUST fall back to PG.
  now += 50;
  const afterPartition = await readsB.read(
    'get-session:fixed:cred-carol',
    async () => {
      dbReadsB += 1;
      return { user: { id: 'carol-reloaded-post-partition' }, session: { id: 'sess-carol', expiresAt } };
    },
    { keep: () => false, tags: { sessionId: 'sess-carol', userId: 'carol' } },
  );
  assert.equal(dbReadsB, 2);
  assert.equal(afterPartition.user.id, 'carol-reloaded-post-partition');

  // 3. Targeted Pub/Sub eviction vs missing/delayed L2 revocation marker:
  //    warm dave in L1 + L2, then publish a targeted `auth.evict` WITHOUT writing the L2 marker.
  now += 100;
  let daveReads = 0;
  await readsB.read(
    'get-session:fixed:cred-dave',
    async () => {
      daveReads += 1;
      return { user: { id: 'dave' }, session: { id: 'sess-dave', expiresAt } };
    },
    { tags: { sessionId: 'sess-dave', userId: 'dave' } },
  );
  assert.equal(daveReads, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));

  now += 50;
  // Publish targeted eviction directly from podA (simulating setMarker race / transient drop).
  const storeDigest = (await import('node:crypto')).createHash('sha256').update(url).digest('base64url').slice(0, 22);
  await podA.handle.publish('auth.evict', { store: storeDigest, tag: 'u:dave' });
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Pod B MUST reject the stale L2 entry via its local `tagAt` floor even without an L2 marker.
  now += 10;
  const afterTagPub = await readsB.read(
    'get-session:fixed:cred-dave',
    async () => {
      daveReads += 1;
      return { user: { id: 'dave-fresh-from-pg' }, session: { id: 'sess-dave', expiresAt } };
    },
    { keep: () => false, tags: { sessionId: 'sess-dave', userId: 'dave' } },
  );
  assert.equal(daveReads, 2);
  assert.equal(afterTagPub.user.id, 'dave-fresh-from-pg');
});

test('admissionCache: shares sealed evidence across pods and evicts via drop and sign-out Pub/Sub', async (t) => {
  const podA = openPodValkey('adm-mp', 'pod-a');
  const podB = openPodValkey('adm-mp', 'pod-b');
  const podC = openPodValkey('adm-mp', 'pod-c');
  t.after(async () => {
    await Promise.all([podA.store.close(), podB.store.close(), podC.store.close()]);
  });

  const identity = {
    appId: 'app-1',
    storeId: 'store-1',
    canonicalPath: '/db/app.db',
    source: { id: 'business', connection: 'business-db' },
  };
  const cacheA = createAdmissionCache(identity, 'dep-1', podA.handle);
  const cacheB = createAdmissionCache(identity, 'dep-1', podB.handle);
  const cacheC = createAdmissionCache(identity, 'dep-1', podC.handle);
  t.after(() => {
    cacheA.retire();
    cacheB.retire();
    cacheC.retire();
  });
  await waitFor(() => fake.commands.filter((cmd) => cmd[0] === 'SUBSCRIBE' && cmd[1].includes('admission.evict')).length >= 2);

  const reqA = { id: 'req-a' };
  const reqB = { id: 'req-b' };
  const reqC = { id: 'req-c' };
  noteAdmissionSession(reqA, 'sess-adm-1');
  noteAdmissionSession(reqB, 'sess-adm-1');
  noteAdmissionSession(reqC, 'sess-adm-1');

  const slotA = cacheA.find(reqA, 'alice', 'north');
  const evidence = Object.freeze({
    appId: 'app-1',
    accountId: 'alice',
    tenantId: 'north',
    source: { id: 'business', connection: 'business-db' },
    deployment: 'dep-1',
    membershipId: 'm-1',
    membershipVersion: '1',
    tenantVersion: '1',
    roles: Object.freeze(['editor']),
    verifiedAt: Date.now() - 100,
    validUntil: Date.now() + 60_000,
  });
  cacheA.keep(slotA.key, evidence);
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SET' && cmd[1].includes('adm:e:')));

  // Pod B misses L1, hydrates from sealed L2 via findShared.
  assert.equal(cacheB.find(reqB, 'alice', 'north').evidence, undefined);
  const fromL2 = await cacheB.findShared!(reqB, 'alice', 'north');
  assert.equal(fromL2.evidence?.membershipId, 'm-1');
  // Now warm in Pod B L1.
  assert.equal(cacheB.find(reqB, 'alice', 'north').evidence?.membershipId, 'm-1');

  // Pod A drops it -> Pub/Sub evicts Pod B L1 and deletes L2.
  cacheA.drop(slotA.key);
  await waitFor(() => cacheB.find(reqB, 'alice', 'north').evidence === undefined);
  assert.equal((await cacheB.findShared!(reqB, 'alice', 'north')).evidence, undefined);

  // Re-populate and sign out session -> evicts Pod B L1 and blocks cold Pod C via revocation marker.
  cacheA.keep(slotA.key, evidence);
  await waitFor(() => fake.commands.filter((cmd) => cmd[0] === 'SET' && cmd[1].includes('adm:e:')).length >= 2);
  assert.equal((await cacheB.findShared!(reqB, 'alice', 'north')).evidence?.membershipId, 'm-1');
  endAdmissionSession('sess-adm-1', podA.handle);
  await waitFor(() => cacheB.find(reqB, 'alice', 'north').evidence === undefined);
  assert.equal((await cacheC.findShared!(reqC, 'alice', 'north')).evidence, undefined);
});

async function openMultiPodTenantFixture(t: TestContext, handleA: SharedCacheHandle, handleB: SharedCacheHandle) {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-l2-contexts-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'business.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE db_item (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
    INSERT INTO db_item VALUES ('north-row', 'north', 'North'), ('south-row', 'south', 'South');`);
  const binding = { appId: 'mp-app', source: { id: 'business', connection: 'business-db' }, storeId: 'mp-store' };
  provisionSqliteTenantStore(path, binding);
  const operations = new TransactionOperations();
  db.exec('BEGIN IMMEDIATE');
  const admin = createSqliteTenantAdministration(db, operations, binding);
  for (const tenantId of ['north', 'south']) {
    await admin.putTenant({ tenantId, status: 'active', expectedVersion: null });
    await admin.putMembership({
      tenantId,
      accountId: 'alice',
      membershipId: `${tenantId}-alice`,
      status: 'active',
      roles: ['editor'],
      validUntil: Date.now() + 600_000,
      expectedVersion: null,
    });
  }
  await operations.finish();
  db.exec('COMMIT');
  db.exec('BEGIN');
  const physicalSchema = readSqliteReadCatalog(db).schema;
  db.exec('COMMIT');
  db.close();

  const resources = { item: 'db_item' };
  const catalog = appResourceCatalog(physicalSchema, resources);
  const ownership = captureTenantOwnership({
    appId: binding.appId,
    source: binding.source,
    physicalSchema,
    schema: catalog.schema,
    resources,
    ownership: { item: { kind: 'tenant', column: 'tenant_id' } },
  });
  const app = parseAppConfig(
    {
      id: binding.appId,
      name: 'Multi-pod app',
      sources: { business: { connection: binding.source.connection } },
      resources: { item: { physical: resources.item, access: 'write' } },
      auth: { roles: { editor: { read: ['item'], write: ['item'] } } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'multi-pod contexts test',
  );
  let now = Date.now();
  const clock = () => now;
  const rows: RowScope = { item: true };
  type Req = { account: string; session: string };
  const makePod = async (sharedCache: SharedCacheHandle) => {
    const reader = openSqliteTenantReadSource(path, ownership, binding, clock);
    const writer = await openSqliteTenantWriteSource(path, ownership, binding, clock);
    const deployment = createTenantDeployment<Req>({
      app,
      reader,
      writer,
      deployment: 'dep-mp',
      roles: ['editor'],
      maxLifetimeMs: 60_000,
      now: clock,
      sharedCache,
      verifySession: (req) => ({ id: req.account, who: `${req.account}@example.test` }),
      resolveMembershipRows: () => rows,
      resolveRows: () => rows,
    });
    const contexts = createTenantContexts<Req>({
      deployment,
      now: clock,
      maxLifetimeMs: 60_000,
      sharedCache,
      verifySessionInstance: (req) => ({
        identity: { id: req.account, who: `${req.account}@example.test` },
        sessionId: req.session,
        expiresAt: now + 300_000,
      }),
    });
    return { deployment, contexts };
  };
  const podA = await makePod(handleA);
  const podB = await makePod(handleB);
  t.after(async () => {
    await podA.contexts.retire();
    await podB.contexts.retire();
    await podA.deployment.retire();
    await podB.deployment.retire();
  });
  return {
    podA,
    podB,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/**
 * Refused once the other pod's word arrives: it comes over Pub/Sub, so for a moment after a change the pod still
 * answers from its own copy. How long is the machine's business (a fixed 40 ms was too short for a busy one); that it ends is the test's.
 */
async function refusedOnceHeard(ask: () => Promise<unknown>, refusal: (error: unknown) => boolean): Promise<void> {
  for (const deadline = Date.now() + 5_000; ; await new Promise((resolve) => setTimeout(resolve, 10))) {
    try {
      await ask();
    } catch (error) {
      assert.ok(refusal(error), String(error));
      return;
    }
    assert.ok(Date.now() < deadline, 'still answered from the copy the other pod ended');
  }
}

test('tenantContexts: lease opened on Pod A serves reads, renew, switch, release/reclaim, and sign-out seamlessly on Pod B', async (t) => {
  const podAValkey = openPodValkey('ctx-mp', 'pod-a');
  const podBValkey = openPodValkey('ctx-mp', 'pod-b');
  t.after(async () => {
    await Promise.all([podAValkey.store.close(), podBValkey.store.close()]);
  });

  const fx = await openMultiPodTenantFixture(t, podAValkey.handle, podBValkey.handle);
  await waitFor(
    () => fake.commands.filter((cmd) => cmd[0] === 'SUBSCRIBE' && cmd.slice(1).some((ch) => ch.includes('context.evict'))).length >= 2,
  );

  const reqA = { account: 'alice', session: 'sess-ctx-1' };
  const reqB = { account: 'alice', session: 'sess-ctx-1' };
  noteAdmissionSession(reqA, reqA.session);
  noteAdmissionSession(reqB, reqB.session);

  // 1. Pod A opens a tenant tab lease for 'north'.
  const opened = await fx.podA.contexts.open(reqA, ['north']);
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SET' && cmd[1].includes(`:${opened.tabId}`)));

  // 2. Pod B has never seen this tab locally -> hydrates from sealed Valkey L2 and serves reads!
  const readOnB = await fx.podB.contexts.withContext(
    reqB,
    ['north'],
    { tabId: opened.tabId, expectedContext: opened.context, expectedRevision: opened.revision },
    async (ctx) => (await ctx.data.query({ table: 'item', limit: 10, offset: 0 })).rows,
  );
  assert.equal(readOnB.value.length, 1);
  assert.equal((readOnB.value[0] as { name: string }).name, 'North');

  // 3. Pod A renews the lease (revision 1 -> 2) -> Pod B serves rev 2 and refuses stale rev 1!
  fx.advance(500);
  const renewed = await fx.podA.contexts.renew(reqA, ['north'], {
    tabId: opened.tabId,
    expectedContext: opened.context,
    expectedRevision: opened.revision,
  });
  assert.equal(renewed.revision, 2);
  await refusedOnceHeard(
    () =>
      fx.podB.contexts.withContext(
        reqB,
        ['north'],
        { tabId: opened.tabId, expectedContext: opened.context, expectedRevision: 1 },
        async () => 'stale',
      ),
    (error: unknown) => error instanceof TenantLeaseError && error.code === 'tenant_lease_stale',
  );
  const readRev2OnB = await fx.podB.contexts.withContext(
    reqB,
    ['north'],
    { tabId: opened.tabId, expectedContext: renewed.context, expectedRevision: renewed.revision },
    async (ctx) => (await ctx.data.query({ table: 'item', limit: 10, offset: 0 })).rows,
  );
  assert.equal((readRev2OnB.value[0] as { name: string }).name, 'North');

  // 4. Pod A switches tenant ('north' -> 'south') -> Pod B refuses old token and serves 'south'!
  fx.advance(500);
  const switched = await fx.podA.contexts.switch(reqA, ['south'], {
    tabId: opened.tabId,
    expectedContext: renewed.context,
    expectedRevision: renewed.revision,
  });
  assert.equal(switched.tenantId, 'south');
  assert.notEqual(switched.context, renewed.context);
  await refusedOnceHeard(
    () =>
      fx.podB.contexts.withContext(
        reqB,
        ['north'],
        { tabId: opened.tabId, expectedContext: renewed.context, expectedRevision: renewed.revision },
        async () => 'old-tenant',
      ),
    (error: unknown) => error instanceof TenantContextError,
  );
  const readSouthOnB = await fx.podB.contexts.withContext(
    reqB,
    ['south'],
    { tabId: switched.tabId, expectedContext: switched.context, expectedRevision: switched.revision },
    async (ctx) => (await ctx.data.query({ table: 'item', limit: 10, offset: 0 })).rows,
  );
  assert.equal((readSouthOnB.value[0] as { name: string }).name, 'South');

  // 5. Pod A releases tab (pagehide) -> Pod B reclaims it cleanly on reload!
  fx.advance(500);
  await fx.podA.contexts.release(reqA, {
    tabId: switched.tabId,
    expectedContext: switched.context,
    expectedRevision: switched.revision,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const reclaimedOnB = await fx.podB.contexts.reclaim(reqB, ['south'], { tabId: switched.tabId });
  assert.equal(reclaimedOnB.context, switched.context);

  // 6. Sign-out on Pod A -> Pub/Sub evicts Pod B's L1 tab and session revocation blocks L2 re-hydration!
  endAdmissionSession(reqA.session, podAValkey.handle);
  await refusedOnceHeard(
    () =>
      fx.podB.contexts.withContext(
        reqB,
        ['south'],
        { tabId: switched.tabId, expectedContext: switched.context, expectedRevision: switched.revision },
        async () => 'after-signout',
      ),
    (error: unknown) => error instanceof TenantContextError,
  );
});

test('admissionCache: never resurrects pre-partition Valkey L2 evidence after reconnect', async (t) => {
  const podA = openPodValkey('adm-reconnect', 'pod-a');
  const podB = openPodValkey('adm-reconnect', 'pod-b');
  t.after(async () => {
    await Promise.all([podA.store.close(), podB.store.close()]);
  });

  const identity = {
    appId: 'app-adm-rc',
    storeId: 'store-adm-rc',
    canonicalPath: '/db/app-rc.db',
    source: { id: 'business', connection: 'business-db' },
  };
  const cacheA = createAdmissionCache(identity, 'dep-rc', podA.handle);
  const cacheB = createAdmissionCache(identity, 'dep-rc', podB.handle);
  t.after(() => {
    cacheA.retire();
    cacheB.retire();
  });
  await waitFor(() => fake.commands.filter((cmd) => cmd[0] === 'SUBSCRIBE' && cmd[1].includes('admission.evict')).length >= 2);

  const reqA = { id: 'req-rc-a' };
  const reqB = { id: 'req-rc-b' };
  noteAdmissionSession(reqA, 'sess-adm-rc');
  noteAdmissionSession(reqB, 'sess-adm-rc');

  const slotA = cacheA.find(reqA, 'alice', 'north');
  const evidence = Object.freeze({
    appId: 'app-adm-rc',
    accountId: 'alice',
    tenantId: 'north',
    source: { id: 'business', connection: 'business-db' },
    deployment: 'dep-rc',
    membershipId: 'm-rc-1',
    membershipVersion: '1',
    tenantVersion: '1',
    roles: Object.freeze(['member']),
    verifiedAt: Date.now() - 100,
    validUntil: Date.now() + 600_000,
  });
  cacheA.keep(slotA.key, evidence);
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SET' && cmd[1].includes('adm:e:')));

  // Warm Pod B from L2 before partition.
  const beforePartition = await cacheB.findShared!(reqB, 'alice', 'north');
  assert.equal(beforePartition.evidence?.membershipId, 'm-rc-1');

  // Simulate Valkey network partition (store preserved across stop/start).
  await new Promise((resolve) => setTimeout(resolve, 15));
  await fake.stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await fake.start();
  await new Promise((resolve) => setTimeout(resolve, 150));

  // Pod B MUST NOT resurrect pre-partition L2 evidence after reconnect.
  const afterReconnect = await cacheB.findShared!(reqB, 'alice', 'north');
  assert.equal(afterReconnect.evidence, undefined);
});

test('tenantContexts: never resurrects pre-partition Valkey L2 tab lease after reconnect', async (t) => {
  const podAValkey = openPodValkey('ctx-reconnect', 'pod-a');
  const podBValkey = openPodValkey('ctx-reconnect', 'pod-b');
  t.after(async () => {
    await Promise.all([podAValkey.store.close(), podBValkey.store.close()]);
  });
  const fx = await openMultiPodTenantFixture(t, podAValkey.handle, podBValkey.handle);
  await waitFor(
    () => fake.commands.filter((cmd) => cmd[0] === 'SUBSCRIBE' && cmd.slice(1).some((ch) => ch.includes('context.evict'))).length >= 2,
  );

  const reqA = { session: 'sess-ctx-rc', account: 'alice' };
  const reqB = { session: 'sess-ctx-rc', account: 'alice' };
  noteAdmissionSession(reqA, reqA.session);
  noteAdmissionSession(reqB, reqB.session);

  const opened = await fx.podA.contexts.open(reqA, ['north']);
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SET' && cmd[1].includes(`:${opened.tabId}`)));

  // Warm Pod B from L2 before partition.
  const before = await fx.podB.contexts.withContext(
    reqB,
    ['north'],
    { tabId: opened.tabId, expectedContext: opened.context, expectedRevision: opened.revision },
    async (ctx) => (await ctx.data.query({ table: 'item', limit: 10, offset: 0 })).rows,
  );
  assert.equal(before.value.length, 1);

  // Advance clock and simulate Valkey network partition (Valkey retains the pre-partition sealed tab).
  fx.advance(50);
  await fake.stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await fake.start();
  await new Promise((resolve) => setTimeout(resolve, 150));

  // Pod B's L1 tab was flushed on reconnect AND pre-partition L2 tab MUST NOT be resurrected.
  await assert.rejects(
    fx.podB.contexts.withContext(
      reqB,
      ['north'],
      { tabId: opened.tabId, expectedContext: opened.context, expectedRevision: opened.revision },
      async () => 'should-not-resurrect',
    ),
    (error: unknown) => error instanceof TenantContextError,
  );
});

test('flagSnapshotCache: never resurrects pre-partition Valkey L2 flag snapshots after reconnect', async (t) => {
  const podA = openPodValkey('flags-reconnect', 'pod-a');
  const podB = openPodValkey('flags-reconnect', 'pod-b');
  t.after(async () => {
    await Promise.all([podA.store.close(), podB.store.close()]);
  });

  const cacheA = createFlagSnapshotCache({ cache: () => podA.handle });
  const cacheB = createFlagSnapshotCache({ cache: () => podB.handle });
  t.after(() => {
    cacheA.close();
    cacheB.close();
  });
  await waitFor(() => fake.commands.filter((cmd) => cmd[0] === 'SUBSCRIBE' && cmd[1].includes('flags.changed')).length >= 2);

  const scope = { appId: 'app-flags-rc', environment: 'prod', tenantId: null } as const;
  let loadsB = 0;
  await cacheA.read(scope, async () => ({
    global: { appId: 'app-flags-rc', environment: 'prod', tenantId: null, revision: 1, overrides: {} },
    tenant: null,
  }));
  await waitFor(() => fake.commands.some((cmd) => cmd[0] === 'SET' && cmd[1].includes('flags:')));

  // Warm Pod B from L2 with 0 DB loads.
  const hitBefore = await cacheB.read(scope, async () => {
    loadsB += 1;
    return {
      global: { appId: 'app-flags-rc', environment: 'prod', tenantId: null, revision: 2, overrides: {} },
      tenant: null,
    };
  });
  assert.equal(loadsB, 0);
  assert.equal(hitBefore.global.revision, 1);

  // Simulate Valkey network partition (Valkey retains the stale pre-partition flag snapshot).
  await new Promise((resolve) => setTimeout(resolve, 15));
  await fake.stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await fake.start();
  await new Promise((resolve) => setTimeout(resolve, 150));

  // Pod B MUST NOT resurrect pre-partition L2 flag snapshot and MUST reload fresh from backing store.
  const freshAfter = await cacheB.read(scope, async () => {
    loadsB += 1;
    return {
      global: { appId: 'app-flags-rc', environment: 'prod', tenantId: null, revision: 2, overrides: {} },
      tenant: null,
    };
  });
  assert.equal(loadsB, 1);
  assert.equal(freshAfter.global.revision, 2);
});
