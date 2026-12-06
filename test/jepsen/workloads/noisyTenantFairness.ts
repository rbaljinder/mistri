/**
 * Jepsen Noisy-Tenant PoolAdmission Active-Slot Fairness Chaos workload.
 *
 * Topology:
 *  - Opens a real `PostgresAdapter` with a tightly bounded 4-connection reader
 *    pool (`readers: 4`) routed through `FaultProxy` to live PostgreSQL 16.
 *
 * Behaviour under test:
 *  - Phase 1 (Uncontended single-tenant burst): `tenant-noisy` fires 4 concurrent
 *    queries alone and MUST reach 100% pool utilization (`maxConcurrent === 4`)
 *    — proving Wave 2's active-slot fairness cap never throttles uncontended traffic.
 *  - Phase 2 (Contended noisy flood + chaos): `tenant-noisy` floods the 4-slot
 *    pool with 10 concurrent slow reads (multiple accounts under `tenant-noisy`)
 *    while `tenant-quiet` issues steady reads, AND the nemesis injects `AbortSignal`
 *    cancellations, `FaultProxy` latency spikes, and TCP resets.
 *  - Verifies:
 *    1. Uncontended single-tenant burst reaches full pool width (4/4).
 *    2. Quiet tenant is NEVER starved under noisy-tenant saturation
 *       (`quietSuccessRate >= 0.70` and `quietOk > 0`).
 *    3. Zero leaked `PoolAdmission` slots (`inUse === 0`, `waiting === 0` after
 *       drain) and clean post-chaos full-pool recovery.
 */
import { join } from 'node:path';
import { admitAs, admitTenant, withAdmission } from '../../../packages/engine/src/adapters/poolAdmission.js';
import { PostgresAdapter } from '../../../packages/engine/src/adapters/postgres.js';
import type { PgConnectionManager } from '../../../packages/engine/src/adapters/postgresPool.js';
import { FaultProxy, type FaultProxyStats } from '../faultProxy.js';
import { HistoryRecorder } from '../history.js';
import { SeededRng, sleep, withIsolatedPostgresDb } from '../pgHelper.js';

export interface NoisyTenantFairnessOptions {
  readonly pgUrl: string;
  readonly durationSec: number;
  readonly concurrency: number;
  readonly nemesis: boolean;
  readonly seed: number;
  readonly outDir?: string;
}

export interface NoisyTenantFairnessViolation {
  readonly code: string;
  readonly detail: string;
}

export interface NoisyTenantFairnessCheckResult {
  readonly valid: boolean;
  readonly violations: readonly NoisyTenantFairnessViolation[];
  readonly summary: {
    readonly uncontendedBurstMax: number;
    readonly noisyOk: number;
    readonly noisyBusy: number;
    readonly quietOk: number;
    readonly quietBusy: number;
    readonly quietSuccessRate: number;
    readonly quietP95Ms: number;
    readonly abortedWaiters: number;
    readonly leakedSlots: number;
  };
}

export interface NoisyTenantFairnessReport {
  readonly workload: 'noisy-tenant-fairness';
  readonly valid: boolean;
  readonly durationMs: number;
  readonly nemesisEvents: number;
  readonly proxyStats: readonly { readonly node: string; readonly stats: FaultProxyStats }[];
  readonly check: NoisyTenantFairnessCheckResult;
  readonly historyFiles?: { readonly jsonl: string; readonly edn: string };
}

export async function runNoisyTenantFairnessWorkload(options: NoisyTenantFairnessOptions): Promise<NoisyTenantFairnessReport> {
  const startedAt = Date.now();
  const rng = new SeededRng(options.seed);

  return withIsolatedPostgresDb(options.pgUrl, 'fairness', async ({ dbUrl, control }) => {
    await control.query(`
      CREATE TABLE public.fair_row (
        id integer PRIMARY KEY,
        tenant text NOT NULL,
        val integer NOT NULL
      );
      INSERT INTO public.fair_row VALUES (1, 'noisy', 100), (2, 'quiet', 200);
    `);

    const parsed = new URL(dbUrl);
    const proxy = new FaultProxy(parsed.hostname || '127.0.0.1', Number(parsed.port || 5432));
    await proxy.start();

    const POOL_SIZE = 4;
    const adapter = new PostgresAdapter(proxy.proxiedUrl(dbUrl), 'jepsen-fairness', ['public'], undefined, {
      readers: POOL_SIZE,
      writers: 2,
    });

    const history = new HistoryRecorder<unknown>();
    const violations: NoisyTenantFairnessViolation[] = [];
    let nemesisEvents = 0;

    try {
      await adapter.introspect();
      const connections = (adapter as unknown as { connections: PgConnectionManager }).connections;

      const runTenantQuery = async (tenant: string, account: string, sql: string, signal?: AbortSignal): Promise<void> => {
        await withAdmission(
          `127.0.0.1`,
          async () => {
            admitAs(account);
            admitTenant(tenant);
            await connections.withReadClient(async (client) => {
              await client.query(sql);
            });
          },
          signal ? { signal } : undefined,
        );
      };

      // Phase 1: Uncontended single-tenant burst MUST reach 100% pool width (4/4 concurrent slots).
      let activeBurst = 0;
      let uncontendedBurstMax = 0;
      await Promise.all(
        Array.from({ length: POOL_SIZE }, (_, idx) =>
          withAdmission(`127.0.0.1`, async () => {
            admitAs(`noisy-burst-${idx}`);
            admitTenant('tenant-noisy');
            await connections.withReadClient(async (client) => {
              activeBurst++;
              if (activeBurst > uncontendedBurstMax) uncontendedBurstMax = activeBurst;
              try {
                await client.query('SELECT pg_sleep(0.12), id FROM public.fair_row WHERE id = 1');
              } finally {
                activeBurst--;
              }
            });
          }),
        ),
      );
      if (uncontendedBurstMax < POOL_SIZE) {
        violations.push({
          code: 'UNCONTENDED_BURST_THROTTLED',
          detail: `Single-tenant uncontended burst reached only ${uncontendedBurstMax}/${POOL_SIZE} concurrent slots`,
        });
      }
      history.info(0, 'uncontended-burst', { uncontendedBurstMax, poolSize: POOL_SIZE });

      // Phase 2: Contended noisy-tenant flood vs quiet tenant under chaos.
      const stopAt = Date.now() + options.durationSec * 1_000;
      let noisyOk = 0;
      let noisyBusy = 0;
      let quietOk = 0;
      let quietBusy = 0;
      let abortedWaiters = 0;
      const quietLatencies: number[] = [];

      const noisyWorker = async (idx: number) => {
        while (Date.now() < stopAt) {
          const abort = rng.next() < 0.12 ? new AbortController() : undefined;
          const abortTimer = abort ? setTimeout(() => abort.abort(), rng.int(15, 45)) : undefined;
          try {
            await runTenantQuery(
              'tenant-noisy',
              `noisy-acct-${idx}`,
              'SELECT pg_sleep(0.05), val FROM public.fair_row WHERE id = 1',
              abort?.signal,
            );
            noisyOk++;
          } catch (error) {
            if (abort?.signal.aborted) {
              abortedWaiters++;
            } else {
              noisyBusy++;
              history.fail(idx, 'noisy-read', { tenant: 'tenant-noisy' }, error instanceof Error ? error.message : String(error));
            }
          } finally {
            if (abortTimer) clearTimeout(abortTimer);
          }
        }
      };

      const quietWorker = async (idx: number) => {
        while (Date.now() < stopAt) {
          const t0 = Date.now();
          try {
            await runTenantQuery('tenant-quiet', `quiet-acct-${idx}`, 'SELECT val FROM public.fair_row WHERE id = 2');
            const elapsed = Date.now() - t0;
            quietLatencies.push(elapsed);
            quietOk++;
            history.ok(100 + idx, 'quiet-read', { elapsedMs: elapsed });
          } catch (error) {
            quietBusy++;
            history.fail(100 + idx, 'quiet-read', { tenant: 'tenant-quiet' }, error instanceof Error ? error.message : String(error));
          }
          await sleep(rng.int(15, 35));
        }
      };

      const nemesisLoop = async () => {
        if (!options.nemesis) return;
        let round = 0;
        while (Date.now() < stopAt) {
          await sleep(1_200);
          if (Date.now() >= stopAt) break;
          round++;
          nemesisEvents++;
          if (round % 2 === 0) {
            const count = proxy.resetConnections();
            history.info('nemesis', 'tcp-reset', { sockets: count });
          } else {
            proxy.setLatency(20, 10);
            await sleep(180);
            proxy.setLatency(0, 0);
            history.info('nemesis', 'latency-spike', { ms: 20 });
          }
        }
        proxy.heal();
      };

      const noisyCount = Math.max(8, options.concurrency + 4);
      await Promise.all([...Array.from({ length: noisyCount }, (_, i) => noisyWorker(i)), quietWorker(0), quietWorker(1), nemesisLoop()]);

      // Drain and check zero leaked slots + post-chaos full-pool liveness.
      proxy.heal();
      await sleep(100);
      const snapshot = connections.stats();
      const leakedSlots = snapshot.reduce((sum, role) => sum + role.inUse + role.waiting, 0);
      if (leakedSlots !== 0) {
        violations.push({
          code: 'POOL_SLOT_LEAK',
          detail: `Non-zero pool slots after drain: ${JSON.stringify(snapshot)}`,
        });
      }

      // Post-chaos liveness check: quiet tenant must read cleanly.
      try {
        await runTenantQuery('tenant-quiet', 'quiet-recovery', 'SELECT val FROM public.fair_row WHERE id = 2');
      } catch (err) {
        violations.push({ code: 'POST_CHAOS_RECOVERY_FAILED', detail: String(err) });
      }

      const quietTotal = quietOk + quietBusy;
      const quietSuccessRate = quietTotal > 0 ? quietOk / quietTotal : 0;
      quietLatencies.sort((a, b) => a - b);
      const quietP95Ms = quietLatencies.length
        ? quietLatencies[Math.min(quietLatencies.length - 1, Math.floor(quietLatencies.length * 0.95))]!
        : 0;

      if (quietOk === 0 || quietSuccessRate < 0.7) {
        violations.push({
          code: 'QUIET_TENANT_STARVED',
          detail: `Quiet tenant starved under noisy flood: quietOk=${quietOk}, quietBusy=${quietBusy}, rate=${(quietSuccessRate * 100).toFixed(1)}%`,
        });
      }

      const check: NoisyTenantFairnessCheckResult = {
        valid: violations.length === 0,
        violations,
        summary: {
          uncontendedBurstMax,
          noisyOk,
          noisyBusy,
          quietOk,
          quietBusy,
          quietSuccessRate: Number(quietSuccessRate.toFixed(3)),
          quietP95Ms,
          abortedWaiters,
          leakedSlots,
        },
      };

      const historyFiles = options.outDir ? history.writeFiles(join(options.outDir, 'noisy-tenant-fairness-history')) : undefined;
      return {
        workload: 'noisy-tenant-fairness',
        valid: check.valid,
        durationMs: Date.now() - startedAt,
        nemesisEvents,
        proxyStats: [{ node: 'fairness-pg', stats: proxy.stats() }],
        check,
        ...(historyFiles ? { historyFiles } : {}),
      };
    } finally {
      await adapter.close().catch(() => {});
      await proxy.close().catch(() => {});
    }
  });
}
