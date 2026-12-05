/**
 * Jepsen PgBouncer Transaction-Mode & Direct Prepared-Statement Epoch Sync Chaos workload.
 *
 * Topology:
 *  - Opens two Mistri `PostgresAdapter` pools against the same isolated database:
 *    1. A `pooler: 'direct'` pool (where prepared statements + `needsPreparedSync`
 *       are active, hitting the 2-hit auto-prepare filter and epoch `DEALLOCATE ALL`).
 *    2. A `pooler: 'transaction'` pool routed through live PgBouncer (or direct PG
 *       with transaction-mode pooling rules when `--pgbouncer-pg` is omitted),
 *       where named prepared statements MUST stay disabled across multiplexed backends.
 *  - Both links sit behind `FaultProxy` instances.
 *
 * Behaviour under test:
 *  - Workers repeatedly run parameterized `query`, `runView`, `count`, and `insert`
 *    statements so every statement shape crosses the 2-hit preparation threshold.
 *  - Nemesis injects live online DDL (`ADD COLUMN`, `DROP COLUMN`, `ALTER COLUMN TYPE`)
 *    forcing prepared-statement epoch invalidation, interleaved with `FaultProxy`
 *    TCP resets and latency spikes.
 *  - Verifies zero escaped PostgreSQL prepared-statement errors (`42P05`, `26000`,
 *    `0A000` cached plan result type change), zero data corruption, and clean
 *    post-chaos execution on both direct and PgBouncer pools.
 */
import { join } from 'node:path';
import { PostgresAdapter } from '../../../packages/engine/src/adapters/postgres.js';
import { invalidatePreparedStatements } from '../../../packages/engine/src/adapters/postgresPrepared.js';
import { FaultProxy, type FaultProxyStats } from '../faultProxy.js';
import { HistoryRecorder } from '../history.js';
import { SeededRng, sleep, withIsolatedPostgresDb } from '../pgHelper.js';

export interface PgBouncerPreparedChaosOptions {
  readonly pgUrl: string;
  readonly pgbouncerUrl?: string;
  readonly durationSec: number;
  readonly concurrency: number;
  readonly nemesis: boolean;
  readonly seed: number;
  readonly outDir?: string;
}

export interface PgBouncerPreparedViolation {
  readonly code: string;
  readonly detail: string;
}

export interface PgBouncerPreparedCheckResult {
  readonly valid: boolean;
  readonly violations: readonly PgBouncerPreparedViolation[];
  readonly summary: {
    readonly directReadsOk: number;
    readonly bouncerReadsOk: number;
    readonly writesOk: number;
    readonly ddlAndEpochBumps: number;
    readonly preparedProtocolErrors: number;
    readonly stalePlanErrors: number;
  };
}

export interface PgBouncerPreparedChaosReport {
  readonly workload: 'pgbouncer-prepared-chaos';
  readonly valid: boolean;
  readonly durationMs: number;
  readonly nemesisEvents: number;
  readonly usedPgBouncer: boolean;
  readonly proxyStats: readonly { readonly node: string; readonly stats: FaultProxyStats }[];
  readonly check: PgBouncerPreparedCheckResult;
  readonly historyFiles?: { readonly jsonl: string; readonly edn: string };
}

const PREPARED_ERROR_CODES = new Set(['42P05', '26000']);
const STALE_PLAN_CODE = '0A000';

function pgErrorCodeOf(error: unknown): string | undefined {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 6; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && code.length === 5) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

export async function runPgBouncerPreparedChaosWorkload(options: PgBouncerPreparedChaosOptions): Promise<PgBouncerPreparedChaosReport> {
  const startedAt = Date.now();
  const rng = new SeededRng(options.seed);

  return withIsolatedPostgresDb(options.pgUrl, 'prepchaos', async ({ dbUrl, dbName, control }) => {
    await control.query(`
      CREATE TABLE public.prep_item (
        id integer PRIMARY KEY,
        bucket text NOT NULL,
        amount integer NOT NULL,
        label text NOT NULL
      );
    `);
    for (let i = 1; i <= 30; i++) {
      await control.query(`INSERT INTO public.prep_item (id, bucket, amount, label) VALUES ($1, $2, $3, $4)`, [
        i,
        i % 2 === 0 ? 'even' : 'odd',
        i * 5,
        `row-${i}`,
      ]);
    }

    let bouncerTargetUrl = dbUrl;
    let usedPgBouncer = false;
    if (options.pgbouncerUrl) {
      const parsed = new URL(options.pgbouncerUrl);
      parsed.pathname = `/${dbName}`;
      bouncerTargetUrl = parsed.href;
      usedPgBouncer = true;
    }

    const directParsed = new URL(dbUrl);
    const bouncerParsed = new URL(bouncerTargetUrl);
    const directProxy = new FaultProxy(directParsed.hostname || '127.0.0.1', Number(directParsed.port || 5432));
    const bouncerProxy = new FaultProxy(bouncerParsed.hostname || '127.0.0.1', Number(bouncerParsed.port || 5432));
    await Promise.all([directProxy.start(), bouncerProxy.start()]);

    const directAdapter = new PostgresAdapter(directProxy.proxiedUrl(dbUrl), 'jepsen-prep-direct', ['public'], undefined, {
      pooler: 'session',
      readers: 3,
      writers: 2,
    });
    const bouncerAdapter = new PostgresAdapter(bouncerProxy.proxiedUrl(bouncerTargetUrl), 'jepsen-prep-bouncer', ['public'], undefined, {
      pooler: 'transaction',
      readers: 3,
      writers: 2,
    });

    const history = new HistoryRecorder<unknown>();
    const violations: PgBouncerPreparedViolation[] = [];
    let nemesisEvents = 0;
    let ddlAndEpochBumps = 0;
    let directReadsOk = 0;
    let bouncerReadsOk = 0;
    let writesOk = 0;
    let preparedProtocolErrors = 0;
    let stalePlanErrors = 0;

    try {
      await Promise.all([directAdapter.introspect(), bouncerAdapter.introspect()]);
      const stopAt = Date.now() + options.durationSec * 1_000;
      let nextId = 100;

      const nemesisLoop = async () => {
        const ddlSteps = [
          () => control.query(`ALTER TABLE public.prep_item ADD COLUMN IF NOT EXISTS tag_a text DEFAULT 'v1'`),
          () => control.query(`ALTER TABLE public.prep_item ADD COLUMN IF NOT EXISTS tag_b integer DEFAULT 0`),
          () => control.query(`ALTER TABLE public.prep_item DROP COLUMN IF EXISTS tag_a`),
          () => control.query(`ALTER TABLE public.prep_item ADD COLUMN IF NOT EXISTS tag_c text DEFAULT 'v2'`),
          () => control.query(`ALTER TABLE public.prep_item DROP COLUMN IF EXISTS tag_b`),
        ];
        let step = 0;
        while (Date.now() < stopAt) {
          await sleep(500);
          if (Date.now() >= stopAt) break;
          if (step < ddlSteps.length) {
            try {
              await ddlSteps[step]();
              invalidatePreparedStatements();
              ddlAndEpochBumps++;
              nemesisEvents++;
              history.info('nemesis', 'ddl-and-epoch-bump', { step: step + 1 });
            } catch (err) {
              history.info('nemesis', 'ddl-error', { step: step + 1, error: String(err) });
            }
            step++;
          } else {
            invalidatePreparedStatements();
            ddlAndEpochBumps++;
            if (options.nemesis) {
              nemesisEvents++;
              if (nemesisEvents % 2 === 0) {
                const d = directProxy.resetConnections();
                const b = bouncerProxy.resetConnections();
                history.info('nemesis', 'tcp-reset', { directSockets: d, bouncerSockets: b });
              } else {
                bouncerProxy.setLatency(20, 10);
                directProxy.setLatency(20, 10);
                await sleep(120);
                bouncerProxy.setLatency(0, 0);
                directProxy.setLatency(0, 0);
                history.info('nemesis', 'latency-spike', { ms: 20 });
              }
            }
          }
        }
        directProxy.heal();
        bouncerProxy.heal();
      };

      const checkError = (source: string, error: unknown) => {
        const code = pgErrorCodeOf(error);
        const msg = error instanceof Error ? error.message : String(error);
        if (code && PREPARED_ERROR_CODES.has(code)) {
          preparedProtocolErrors++;
          violations.push({ code: `PREPARED_PROTOCOL_${code}`, detail: `${source} escaped PG ${code}: ${msg}` });
        } else if (code === STALE_PLAN_CODE || /cached plan must not change result type/i.test(msg)) {
          stalePlanErrors++;
          violations.push({ code: 'STALE_PLAN_0A000', detail: `${source} escaped PG 0A000 stale plan: ${msg}` });
        }
      };

      const viewCols = [{ path: 'id' }, { path: 'bucket' }, { path: 'amount' }, { path: 'label' }];

      const workerLoop = async (workerId: number) => {
        const useBouncer = workerId % 2 === 1;
        const adapter = useBouncer ? bouncerAdapter : directAdapter;
        const tag = useBouncer ? 'bouncer' : 'direct';

        while (Date.now() < stopAt) {
          const op = rng.int(0, 4);
          try {
            if (op === 0) {
              const bucket = rng.next() < 0.5 ? 'even' : 'odd';
              const res = await adapter.query({
                table: 'public.prep_item',
                filter: { groups: [[{ column: 'bucket', op: '=', value: bucket }]] },
                orderBy: [{ column: 'id', direction: 'asc' }],
                limit: 10,
                offset: 0,
              });
              for (const row of res.rows) {
                if (row.bucket !== bucket || row.amount !== Number(row.id) * 5) {
                  violations.push({
                    code: 'ROW_CORRUPTION',
                    detail: `${tag} query returned unexpected row: ${JSON.stringify(row)}`,
                  });
                }
              }
              if (useBouncer) bouncerReadsOk++;
              else directReadsOk++;
              history.ok(workerId, `${tag}-query`, { rows: res.rows.length });
            } else if (op === 1) {
              const res = await adapter.runView(
                {
                  id: 'prep-items',
                  name: 'Prep Items',
                  base: 'public.prep_item',
                  columns: viewCols,
                  orderBy: [{ path: 'id', direction: 'asc' }],
                  limit: 12,
                },
                0,
              );
              for (const row of res.rows) {
                if (row.amount !== Number(row.id) * 5 || row.label !== `row-${String(row.id)}`) {
                  violations.push({
                    code: 'VIEW_TUPLE_CORRUPTION',
                    detail: `${tag} runView returned mismatched columns: ${JSON.stringify(row)}`,
                  });
                }
              }
              if (useBouncer) bouncerReadsOk++;
              else directReadsOk++;
              history.ok(workerId, `${tag}-runView`, { rows: res.rows.length });
            } else if (op === 2) {
              const n = await adapter.count('public.prep_item', { groups: [[{ column: 'bucket', op: '=', value: 'even' }]] }, 100);
              if (n < 15) {
                violations.push({ code: 'COUNT_UNDERCOUNT', detail: `${tag} count(even) returned ${n}, expected >= 15` });
              }
              if (useBouncer) bouncerReadsOk++;
              else directReadsOk++;
            } else {
              const id = nextId++;
              await adapter.insert({
                table: 'public.prep_item',
                values: { id, bucket: id % 2 === 0 ? 'even' : 'odd', amount: id * 5, label: `row-${id}` },
              });
              writesOk++;
              history.ok(workerId, `${tag}-insert`, { id });
            }
          } catch (error) {
            checkError(tag, error);
          }
          await sleep(rng.int(4, 15));
        }
      };

      const workers = Array.from({ length: Math.max(4, options.concurrency) }, (_, i) => workerLoop(i));
      await Promise.all([...workers, nemesisLoop()]);

      // Post-chaos recovery: both direct and PgBouncer adapters MUST succeed cleanly after heal.
      directProxy.heal();
      bouncerProxy.heal();
      await sleep(100);
      try {
        const dRes = await directAdapter.runView(
          {
            id: 'prep-items-recovery-d',
            name: 'Prep Items Recovery Direct',
            base: 'public.prep_item',
            columns: viewCols,
            orderBy: [{ path: 'id', direction: 'asc' }],
            limit: 5,
          },
          0,
        );
        if (dRes.rows.length !== 5) violations.push({ code: 'POST_CHAOS_DIRECT_SHORT', detail: `got ${dRes.rows.length} rows` });
      } catch (err) {
        checkError('post-chaos-direct', err);
        violations.push({ code: 'POST_CHAOS_DIRECT_FAILED', detail: String(err) });
      }
      try {
        const bRes = await bouncerAdapter.runView(
          {
            id: 'prep-items-recovery-b',
            name: 'Prep Items Recovery Bouncer',
            base: 'public.prep_item',
            columns: viewCols,
            orderBy: [{ path: 'id', direction: 'asc' }],
            limit: 5,
          },
          0,
        );
        if (bRes.rows.length !== 5) violations.push({ code: 'POST_CHAOS_BOUNCER_SHORT', detail: `got ${bRes.rows.length} rows` });
      } catch (err) {
        checkError('post-chaos-bouncer', err);
        violations.push({ code: 'POST_CHAOS_BOUNCER_FAILED', detail: String(err) });
      }

      if (directReadsOk === 0 || bouncerReadsOk === 0 || ddlAndEpochBumps === 0) {
        violations.push({
          code: 'INSUFFICIENT_COVERAGE',
          detail: `directReadsOk=${directReadsOk}, bouncerReadsOk=${bouncerReadsOk}, ddlAndEpochBumps=${ddlAndEpochBumps}`,
        });
      }

      const check: PgBouncerPreparedCheckResult = {
        valid: violations.length === 0,
        violations,
        summary: {
          directReadsOk,
          bouncerReadsOk,
          writesOk,
          ddlAndEpochBumps,
          preparedProtocolErrors,
          stalePlanErrors,
        },
      };

      const historyFiles = options.outDir ? history.writeFiles(join(options.outDir, 'pgbouncer-prepared-chaos-history')) : undefined;
      return {
        workload: 'pgbouncer-prepared-chaos',
        valid: check.valid,
        durationMs: Date.now() - startedAt,
        nemesisEvents,
        usedPgBouncer,
        proxyStats: [
          { node: 'prep-direct', stats: directProxy.stats() },
          { node: 'prep-bouncer', stats: bouncerProxy.stats() },
        ],
        check,
        ...(historyFiles ? { historyFiles } : {}),
      };
    } finally {
      await Promise.all([directAdapter.close().catch(() => {}), bouncerAdapter.close().catch(() => {})]);
      await Promise.all([directProxy.close().catch(() => {}), bouncerProxy.close().catch(() => {})]);
    }
  });
}
