/**
 * Jepsen Zero-Object Array-Mode Tuple Reads + Online DDL Chaos workload.
 *
 * Topology:
 *  - Isolates two PostgreSQL databases (one for the auth/token store, one for
 *    business data) behind `FaultProxy` links and mounts Mistri's real
 *    `createPostgresApiReadHttp` transport over a live HTTP server.
 *
 * Behaviour under test:
 *  - Concurrent API readers exercise full-field list reads, sparse fieldsets
 *    (`?fields=title`, `?fields=score,title`), single-item reads, and keyset
 *    cursor pagination — all streaming through Wave 2's zero-object
 *    `rowMode: 'array'` tuple pipeline (`postgresReadSnapshot.ts` →
 *    `postgresSnapshotReads.ts` → `apiReadResult.ts`).
 *  - A live nemesis runs online DDL (`ADD COLUMN`, `DROP COLUMN`, `CREATE INDEX`,
 *    column defaults) and concurrent `INSERT`/`UPDATE` mutations plus
 *    `FaultProxy` TCP resets and latency spikes.
 *  - Verifies zero column-index shift / mis-mapped field values, zero leaks of
 *    the unexposed `secret_note` column, and clean post-chaos liveness.
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '../../../packages/engine/src/server/connections.js';
import { createPostgresApiReadHttp } from '../../../packages/mistri/src/server/api/postgresApiReadHttp.js';
import type { AppHost, LoadedApp } from '../../../packages/mistri/src/server/app/apps.js';
import { loadAppRuntimeResources } from '../../../packages/mistri/src/server/app/appRuntimeResources.js';
import { migratePostgresAuthStore } from '../../../packages/mistri/src/adapters/auth/postgresAuthStore.js';
import { createAppAuth, type AppAuthRuntime } from '../../../packages/mistri/src/server/auth/auth.js';
import { issuePostgresApiToken } from '../../../packages/mistri/src/server/auth/postgresApiTokenMaintenance.js';
import { provisionPostgresApiTokenStore } from '../../../packages/mistri/src/server/auth/provisionPostgresApiTokenStore.js';
import { parseAppConfig } from '../../../packages/mistri/src/shared/app.js';
import { FaultProxy, type FaultProxyStats } from '../faultProxy.js';
import { HistoryRecorder } from '../history.js';
import { SeededRng, sleep, withIsolatedPostgresDb } from '../pgHelper.js';

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

export interface ApiTupleDdlWorkloadOptions {
  readonly pgUrl: string;
  readonly durationSec: number;
  readonly concurrency: number;
  readonly nemesis: boolean;
  readonly seed: number;
  readonly outDir?: string;
}

export interface ApiTupleDdlViolation {
  readonly code: string;
  readonly detail: string;
}

export interface ApiTupleDdlCheckResult {
  readonly valid: boolean;
  readonly violations: readonly ApiTupleDdlViolation[];
  readonly summary: {
    readonly fullListOk: number;
    readonly sparseListOk: number;
    readonly itemOk: number;
    readonly cursorPagesOk: number;
    readonly ddlStepsExecuted: number;
    readonly columnShiftErrors: number;
    readonly secretLeaks: number;
    readonly unexpected5xx: number;
  };
}

export interface ApiTupleDdlWorkloadReport {
  readonly workload: 'api-tuple-ddl';
  readonly valid: boolean;
  readonly durationMs: number;
  readonly nemesisEvents: number;
  readonly proxyStats: readonly { readonly node: string; readonly stats: FaultProxyStats }[];
  readonly check: ApiTupleDdlCheckResult;
  readonly historyFiles?: { readonly jsonl: string; readonly edn: string };
}

function validateItemShape(
  item: Record<string, unknown>,
  mode: 'full' | 'sparse-title' | 'sparse-score-title',
  violations: ApiTupleDdlViolation[],
  counters: { columnShiftErrors: number; secretLeaks: number },
): void {
  if ('secret_note' in item) {
    counters.secretLeaks++;
    violations.push({ code: 'SECRET_COLUMN_LEAK', detail: `Unexposed secret_note leaked in ${mode}: ${JSON.stringify(item)}` });
  }
  const title = item.title;
  if (typeof title !== 'string' || !/^item-\d+$/.test(title)) {
    counters.columnShiftErrors++;
    violations.push({ code: 'COLUMN_SHIFT_TITLE', detail: `Corrupted title in ${mode}: ${JSON.stringify(item)}` });
    return;
  }
  const expectedId = Number(title.slice('item-'.length));
  if (mode === 'full') {
    if (item.id !== expectedId) {
      counters.columnShiftErrors++;
      violations.push({ code: 'COLUMN_SHIFT_ID', detail: `Expected id=${expectedId} for ${title}, got ${JSON.stringify(item)}` });
    }
    const expectedScore = expectedId % 5 === 0 ? null : expectedId * 10;
    if (item.score !== expectedScore) {
      counters.columnShiftErrors++;
      violations.push({ code: 'COLUMN_SHIFT_SCORE', detail: `Expected score=${expectedScore} for ${title}, got ${JSON.stringify(item)}` });
    }
    if (item.status !== (expectedId % 2 === 0 ? 'open' : 'closed')) {
      counters.columnShiftErrors++;
      violations.push({ code: 'COLUMN_SHIFT_STATUS', detail: `Unexpected status for ${title}: ${JSON.stringify(item)}` });
    }
  } else if (mode === 'sparse-score-title') {
    const expectedScore = expectedId % 5 === 0 ? null : expectedId * 10;
    if (item.score !== expectedScore) {
      counters.columnShiftErrors++;
      violations.push({
        code: 'SPARSE_COLUMN_SHIFT_SCORE',
        detail: `Expected score=${expectedScore} for ${title} in sparse read, got ${JSON.stringify(item)}`,
      });
    }
    if ('status' in item) {
      counters.columnShiftErrors++;
      violations.push({ code: 'SPARSE_EXTRA_FIELD', detail: `Unexpected field status in sparse read: ${JSON.stringify(item)}` });
    }
  } else if (mode === 'sparse-title') {
    if ('score' in item || 'status' in item) {
      counters.columnShiftErrors++;
      violations.push({ code: 'SPARSE_EXTRA_FIELD', detail: `Unexpected extra fields in title-only read: ${JSON.stringify(item)}` });
    }
  }
}

export async function runApiTupleDdlWorkload(options: ApiTupleDdlWorkloadOptions): Promise<ApiTupleDdlWorkloadReport> {
  const startedAt = Date.now();
  const rng = new SeededRng(options.seed);
  const workDir = mkdtempSync(join(tmpdir(), 'mistri-jepsen-tuple-ddl-'));

  try {
    return await withIsolatedPostgresDb(options.pgUrl, 'tupleauth', async ({ dbUrl: authDbUrl, control: authControl }) =>
      withIsolatedPostgresDb(options.pgUrl, 'tupledata', async ({ dbUrl: dataDbUrl, control }) => {
        await migratePostgresAuthStore(authDbUrl);
        await authControl.query(
          `INSERT INTO mistri.auth_user(id,name,email,"emailVerified","createdAt","updatedAt",role,banned)
           VALUES($1,$1,$2,true,now(),now(),'reader',false)`,
          ['jepsen-reader', 'jepsen-reader@example.test'],
        );
        await control.query(`
          CREATE TABLE public.catalog_item (
            id integer PRIMARY KEY,
            title text NOT NULL,
            score integer,
            status text NOT NULL,
            secret_note text NOT NULL
          );
        `);
        for (let i = 1; i <= 40; i++) {
          await control.query(`INSERT INTO public.catalog_item (id, title, score, status, secret_note) VALUES ($1, $2, $3, $4, $5)`, [
            i,
            `item-${i}`,
            i % 5 === 0 ? null : i * 10,
            i % 2 === 0 ? 'open' : 'closed',
            `classified-${i}`,
          ]);
        }

        const parsedData = new URL(dataDbUrl);
        const dataProxy = new FaultProxy(parsedData.hostname || '127.0.0.1', Number(parsedData.port || 5432));
        await dataProxy.start();

        const port = await freePort();
        const origin = `http://127.0.0.1:${port}`;
        const proxiedDataUrl = dataProxy.proxiedUrl(dataDbUrl);
        const appId = 'jepsen-tuple-ddl';

        const app = parseAppConfig(
          {
            id: appId,
            name: 'Jepsen Tuple DDL',
            connection: 'data',
            resources: { item: { physical: 'public.catalog_item' } },
            views: { items: { kind: 'list', from: 'item', label: 'Items', show: ['id', 'title', 'score', 'status'] } },
            home: 'items',
            nav: ['items'],
            auth: {
              store: authDbUrl,
              providers: ['email'],
              roles: { reader: { read: ['item'] } },
            },
            api: {
              version: 1,
              roles: ['reader'],
              integers: 'number',
              requestsPerMinute: 100_000,
              resources: {
                item: {
                  fields: ['id', 'title', 'score', 'status'],
                  sorts: ['id', 'title'],
                  filters: ['id', 'status'],
                },
              },
            },
          },
          'jepsen api-tuple-ddl',
        );
        const loaded: LoadedApp = { app, path: join(workDir, 'app.ts'), dir: workDir, pages: [], sources: {} };
        const registry = new Registry();
        registry.add({ id: 'data', name: 'data', url: proxiedDataUrl, source: 'config', writable: false });

        const prevSecret = process.env.BETTER_AUTH_SECRET;
        process.env.BETTER_AUTH_SECRET = 'jepsen-tuple-ddl-secret-at-least-thirty-two-bytes';
        let auth: AppAuthRuntime | undefined;
        let transport: ReturnType<typeof createPostgresApiReadHttp> | undefined;
        let server: ReturnType<typeof createServer> | undefined;

        const history = new HistoryRecorder<unknown>();
        const violations: ApiTupleDdlViolation[] = [];
        const counters = { columnShiftErrors: 0, secretLeaks: 0 };
        let nemesisEvents = 0;
        let ddlStepsExecuted = 0;
        let fullListOk = 0;
        let sparseListOk = 0;
        let itemOk = 0;
        let cursorPagesOk = 0;
        let unexpected5xx = 0;

        try {
          auth = await createAppAuth(loaded, { baseURL: origin, trustedOrigins: [origin] });
          const resources = await loadAppRuntimeResources(registry, app, 'data');
          const storeId = randomUUID();
          const excludeConnections = [{ name: 'data', url: proxiedDataUrl, source: 'session' as const }];
          await provisionPostgresApiTokenStore(authDbUrl, { appId, storeId, excludeConnections });
          const issued = await issuePostgresApiToken(
            authDbUrl,
            app,
            resources.schema,
            {
              storeId,
              excludeConnections,
              subjectId: 'jepsen-reader',
              actorId: 'jepsen-reader',
              roles: ['reader'],
              label: 'Tuple DDL reader',
              expiresAt: Date.now() + 300_000,
            },
            Date.now,
          );

          const host: AppHost = { app: loaded, auth, pages: [] };
          transport = createPostgresApiReadHttp(registry, host, {
            integers: 'number',
            requestsPerMinute: 100_000,
            bound: { host: '127.0.0.1', port },
          });
          await transport.prepare();

          server = createServer((req, res) => {
            void transport!.handle(req, res, `/api/apps/${appId}/v1`).then((handled) => {
              if (!handled && !res.writableEnded) {
                res.writeHead(404);
                res.end();
              }
            });
          });
          await new Promise<void>((resolve, reject) => {
            server!.once('error', reject);
            server!.listen(port, '127.0.0.1', () => {
              server!.off('error', reject);
              resolve();
            });
          });

          const authHeader = { authorization: `Bearer ${issued.token}`, accept: 'application/json', 'accept-encoding': 'identity' };
          const stopAt = Date.now() + options.durationSec * 1_000;
          let nextInsertId = 41;

          const nemesisLoop = async () => {
            const ddlSteps = [
              () => control.query(`ALTER TABLE public.catalog_item ADD COLUMN IF NOT EXISTS extra_a text DEFAULT 'alpha'`),
              () => control.query(`ALTER TABLE public.catalog_item ADD COLUMN IF NOT EXISTS extra_b integer DEFAULT 7`),
              () => control.query(`CREATE INDEX IF NOT EXISTS catalog_item_status_idx ON public.catalog_item (status)`),
              () => control.query(`ALTER TABLE public.catalog_item DROP COLUMN IF EXISTS extra_a`),
              () => control.query(`ALTER TABLE public.catalog_item ADD COLUMN IF NOT EXISTS extra_c boolean DEFAULT true`),
              () => control.query(`ALTER TABLE public.catalog_item DROP COLUMN IF EXISTS extra_b`),
            ];
            let idx = 0;
            while (Date.now() < stopAt) {
              await sleep(500);
              if (Date.now() >= stopAt) break;
              if (idx < ddlSteps.length) {
                try {
                  await ddlSteps[idx]();
                  ddlStepsExecuted++;
                  nemesisEvents++;
                  history.info('nemesis', 'ddl-step', { step: idx + 1 });
                } catch (err) {
                  history.info('nemesis', 'ddl-error', { step: idx + 1, error: String(err) });
                }
                idx++;
              } else {
                // Insert new valid rows and inject TCP faults
                const id = nextInsertId++;
                await control
                  .query(`INSERT INTO public.catalog_item (id, title, score, status, secret_note) VALUES ($1, $2, $3, $4, $5)`, [
                    id,
                    `item-${id}`,
                    id % 5 === 0 ? null : id * 10,
                    id % 2 === 0 ? 'open' : 'closed',
                    `classified-${id}`,
                  ])
                  .catch(() => {});
                if (options.nemesis) {
                  nemesisEvents++;
                  if (nemesisEvents % 2 === 0) {
                    const count = dataProxy.resetConnections();
                    history.info('nemesis', 'tcp-reset', { sockets: count });
                  } else {
                    dataProxy.setLatency(20, 10);
                    await sleep(120);
                    dataProxy.setLatency(0, 0);
                    history.info('nemesis', 'latency-spike', { ms: 20 });
                  }
                }
              }
            }
            dataProxy.heal();
          };

          const workerLoop = async (workerId: number) => {
            while (Date.now() < stopAt) {
              const op = rng.int(0, 4);
              try {
                if (op === 0) {
                  const res = await fetch(`${origin}/api/apps/${appId}/v1/item?limit=15&sort=id`, { headers: authHeader });
                  if (res.status === 200) {
                    const body = (await res.json()) as { items?: Record<string, unknown>[] };
                    for (const row of body.items ?? []) validateItemShape(row, 'full', violations, counters);
                    fullListOk++;
                    history.ok(workerId, 'full-list', { count: body.items?.length ?? 0 });
                  } else if (res.status >= 500 && !options.nemesis && res.status !== 503) {
                    unexpected5xx++;
                  }
                } else if (op === 1) {
                  const sparseMode = rng.next() < 0.5 ? 'sparse-title' : 'sparse-score-title';
                  const fieldsParam = sparseMode === 'sparse-title' ? 'title' : 'score,title';
                  const res = await fetch(`${origin}/api/apps/${appId}/v1/item?limit=12&fields=${fieldsParam}&sort=title`, {
                    headers: authHeader,
                  });
                  if (res.status === 200) {
                    const body = (await res.json()) as { items?: Record<string, unknown>[] };
                    for (const row of body.items ?? []) validateItemShape(row, sparseMode, violations, counters);
                    sparseListOk++;
                    history.ok(workerId, sparseMode, { count: body.items?.length ?? 0 });
                  } else if (res.status >= 500 && !options.nemesis && res.status !== 503) {
                    unexpected5xx++;
                  }
                } else if (op === 2) {
                  const targetId = rng.int(1, 41);
                  const res = await fetch(`${origin}/api/apps/${appId}/v1/item/${targetId}`, { headers: authHeader });
                  if (res.status === 200) {
                    const body = (await res.json()) as { item?: Record<string, unknown> };
                    if (body.item) validateItemShape(body.item, 'full', violations, counters);
                    itemOk++;
                    history.ok(workerId, 'item-read', { id: targetId });
                  }
                } else {
                  let after: string | undefined;
                  let prevId = 0;
                  for (let page = 0; page < 3; page++) {
                    const url = `${origin}/api/apps/${appId}/v1/item?limit=5&sort=id${after ? `&cursor=${encodeURIComponent(after)}` : ''}`;
                    const res = await fetch(url, { headers: authHeader });
                    if (res.status !== 200) break;
                    const body = (await res.json()) as { items?: Record<string, unknown>[]; next?: string };
                    for (const row of body.items ?? []) {
                      validateItemShape(row, 'full', violations, counters);
                      if (typeof row.id === 'number' && row.id <= prevId) {
                        violations.push({
                          code: 'CURSOR_ORDER_VIOLATION',
                          detail: `Non-increasing cursor id ${row.id} after ${prevId}`,
                        });
                      }
                      if (typeof row.id === 'number') prevId = row.id;
                    }
                    cursorPagesOk++;
                    after = body.next;
                    if (!after) break;
                  }
                }
              } catch {
                /* transient fault proxy reset */
              }
              await sleep(rng.int(5, 20));
            }
          };

          const workers = Array.from({ length: Math.max(2, options.concurrency) }, (_, i) => workerLoop(i));
          await Promise.all([...workers, nemesisLoop()]);

          // Post-chaos recovery verification: full + sparse reads MUST succeed cleanly after heal.
          dataProxy.heal();
          await sleep(100);
          const postFull = await fetch(`${origin}/api/apps/${appId}/v1/item?limit=20&sort=id`, { headers: authHeader });
          if (postFull.status !== 200) {
            violations.push({ code: 'POST_CHAOS_FULL_READ_FAILED', detail: `Post-chaos full list returned ${postFull.status}` });
          } else {
            const body = (await postFull.json()) as { items?: Record<string, unknown>[] };
            if (!body.items?.length) violations.push({ code: 'POST_CHAOS_EMPTY', detail: 'Post-chaos full list returned 0 items' });
            for (const row of body.items ?? []) validateItemShape(row, 'full', violations, counters);
          }
          const postSparse = await fetch(`${origin}/api/apps/${appId}/v1/item?limit=20&fields=score,title&sort=id`, {
            headers: authHeader,
          });
          if (postSparse.status !== 200) {
            violations.push({ code: 'POST_CHAOS_SPARSE_READ_FAILED', detail: `Post-chaos sparse list returned ${postSparse.status}` });
          } else {
            const body = (await postSparse.json()) as { items?: Record<string, unknown>[] };
            for (const row of body.items ?? []) validateItemShape(row, 'sparse-score-title', violations, counters);
          }

          if (fullListOk === 0 || sparseListOk === 0 || itemOk === 0 || ddlStepsExecuted === 0) {
            violations.push({
              code: 'INSUFFICIENT_COVERAGE',
              detail: `fullListOk=${fullListOk}, sparseListOk=${sparseListOk}, itemOk=${itemOk}, ddlSteps=${ddlStepsExecuted}`,
            });
          }

          const check: ApiTupleDdlCheckResult = {
            valid: violations.length === 0,
            violations,
            summary: {
              fullListOk,
              sparseListOk,
              itemOk,
              cursorPagesOk,
              ddlStepsExecuted,
              columnShiftErrors: counters.columnShiftErrors,
              secretLeaks: counters.secretLeaks,
              unexpected5xx,
            },
          };

          const historyFiles = options.outDir ? history.writeFiles(join(options.outDir, 'api-tuple-ddl-history')) : undefined;
          return {
            workload: 'api-tuple-ddl',
            valid: check.valid,
            durationMs: Date.now() - startedAt,
            nemesisEvents,
            proxyStats: [{ node: 'tuple-data', stats: dataProxy.stats() }],
            check,
            ...(historyFiles ? { historyFiles } : {}),
          };
        } finally {
          if (server) {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server!.close(() => resolve()));
          }
          if (transport) await transport.retire().catch(() => {});
          if (auth) auth.close();
          registry.closeAll();
          await dataProxy.close().catch(() => {});
          if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
          else process.env.BETTER_AUTH_SECRET = prevSecret;
        }
      }),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
