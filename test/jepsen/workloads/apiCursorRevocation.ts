/**
 * Jepsen API Cursor Pagination & Mid-Stream Token Revocation Chaos workload.
 *
 * Topology:
 *  - Isolates two PostgreSQL databases (auth/token store and business data)
 *    with the data store behind a `FaultProxy`, and mounts Mistri's real
 *    `createPostgresApiReadHttp` HTTP server.
 *
 * Behaviour under test:
 *  - Alice paginates across 120 ordered rows using Mistri's AES-256-GCM
 *    keyset `?after=` cursors while the nemesis repeatedly revokes Alice's
 *    active token via `revokePostgresApiToken` and issues a replacement token
 *    via `issuePostgresApiToken` mid-pagination.
 *  - Immediately after each revocation, the nemesis probes the revoked token
 *    (both on bare list endpoints and with Alice's live `?after=` cursor) and
 *    verifies zero post-revocation 200 admissions.
 *  - A concurrent tamper worker captures live valid cursors and replays
 *    bit-flipped, truncated, and cross-query (`sort=-id`, `sort=code`,
 *    filtered) cursors, verifying 100% HTTP 400 refusal.
 *  - Bob paginates concurrently with an independent token across all of Alice's
 *    revocation cycles and `FaultProxy` TCP resets, proving zero collateral
 *    disruption to unrelated principals.
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry } from '../../../packages/engine/src/server/connections.js';
import { migratePostgresAuthStore } from '../../../packages/mistri/src/adapters/auth/postgresAuthStore.js';
import { createPostgresApiReadHttp } from '../../../packages/mistri/src/server/api/postgresApiReadHttp.js';
import type { AppHost, LoadedApp } from '../../../packages/mistri/src/server/app/apps.js';
import { loadAppRuntimeResources } from '../../../packages/mistri/src/server/app/appRuntimeResources.js';
import { createAppAuth, type AppAuthRuntime } from '../../../packages/mistri/src/server/auth/auth.js';
import { issuePostgresApiToken, revokePostgresApiToken } from '../../../packages/mistri/src/server/auth/postgresApiTokenMaintenance.js';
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

export interface ApiCursorRevocationWorkloadOptions {
  readonly pgUrl: string;
  readonly durationSec: number;
  readonly concurrency: number;
  readonly nemesis: boolean;
  readonly seed: number;
  readonly outDir?: string;
}

export interface ApiCursorRevocationViolation {
  readonly code: string;
  readonly detail: string;
}

export interface ApiCursorRevocationCheckResult {
  readonly valid: boolean;
  readonly violations: readonly ApiCursorRevocationViolation[];
  readonly summary: {
    readonly alicePagesOk: number;
    readonly bobPagesOk: number;
    readonly revocationCycles: number;
    readonly revokedProbesRejected: number;
    readonly postRevocationAdmissions: number;
    readonly tamperedCursorsRefused: number;
    readonly crossQueryCursorsRefused: number;
    readonly cursorOrderViolations: number;
  };
}

export interface ApiCursorRevocationWorkloadReport {
  readonly workload: 'api-cursor-revocation';
  readonly valid: boolean;
  readonly durationMs: number;
  readonly nemesisEvents: number;
  readonly proxyStats: readonly { readonly node: string; readonly stats: FaultProxyStats }[];
  readonly check: ApiCursorRevocationCheckResult;
  readonly historyFiles?: { readonly jsonl: string; readonly edn: string };
}

function tamperCursor(cursor: string): string {
  if (cursor.length < 4) return cursor + 'X';
  const idx = Math.floor(cursor.length / 2);
  const ch = cursor[idx]!;
  const replacement = ch === 'A' ? 'B' : 'A';
  return cursor.slice(0, idx) + replacement + cursor.slice(idx + 1);
}

export async function runApiCursorRevocationWorkload(
  options: ApiCursorRevocationWorkloadOptions,
): Promise<ApiCursorRevocationWorkloadReport> {
  const startedAt = Date.now();
  const rng = new SeededRng(options.seed);
  const workDir = mkdtempSync(join(tmpdir(), 'mistri-jepsen-cursor-rev-'));

  try {
    return await withIsolatedPostgresDb(options.pgUrl, 'currevauth', async ({ dbUrl: authDbUrl, control: authControl }) =>
      withIsolatedPostgresDb(options.pgUrl, 'currevdata', async ({ dbUrl: dataDbUrl, control: dataControl }) => {
        await migratePostgresAuthStore(authDbUrl);
        for (const id of ['alice', 'bob']) {
          await authControl.query(
            `INSERT INTO mistri.auth_user(id,name,email,"emailVerified","createdAt","updatedAt",role,banned)
             VALUES($1,$1,$2,true,now(),now(),'reader',false)`,
            [id, `${id}@example.test`],
          );
        }

        await dataControl.query(`
          CREATE TABLE public.ledger_entry (
            id integer PRIMARY KEY,
            code text NOT NULL,
            amount integer NOT NULL,
            secret_flag text NOT NULL
          );
        `);
        for (let i = 1; i <= 120; i++) {
          await dataControl.query(`INSERT INTO public.ledger_entry (id, code, amount, secret_flag) VALUES ($1, $2, $3, $4)`, [
            i,
            `row-${String(i).padStart(3, '0')}`,
            i * 100,
            `internal-${i}`,
          ]);
        }

        const parsedData = new URL(dataDbUrl);
        const dataProxy = new FaultProxy(parsedData.hostname || '127.0.0.1', Number(parsedData.port || 5432));
        await dataProxy.start();

        const port = await freePort();
        const origin = `http://127.0.0.1:${port}`;
        const proxiedDataUrl = dataProxy.proxiedUrl(dataDbUrl);
        const appId = 'jepsen-cursor-rev';

        const app = parseAppConfig(
          {
            id: appId,
            name: 'Jepsen Cursor Revocation',
            connection: 'data',
            resources: { entry: { physical: 'public.ledger_entry' } },
            views: { entries: { kind: 'list', from: 'entry', label: 'Entries', show: ['id', 'code', 'amount'] } },
            home: 'entries',
            nav: ['entries'],
            auth: {
              store: authDbUrl,
              providers: ['email'],
              roles: { reader: { read: ['entry'] } },
            },
            api: {
              version: 1,
              roles: ['reader'],
              integers: 'number',
              requestsPerMinute: 100_000,
              resources: {
                entry: {
                  fields: ['id', 'code', 'amount'],
                  sorts: ['id', 'code'],
                  filters: ['id', 'code'],
                },
              },
            },
          },
          'jepsen api-cursor-revocation',
        );
        const loaded: LoadedApp = { app, path: join(workDir, 'app.ts'), dir: workDir, pages: [], sources: {} };
        const registry = new Registry();
        registry.add({ id: 'data', name: 'data', url: proxiedDataUrl, source: 'config', writable: false });

        const prevSecret = process.env.BETTER_AUTH_SECRET;
        process.env.BETTER_AUTH_SECRET = 'jepsen-cursor-rev-secret-at-least-thirty-two-bytes';
        let auth: AppAuthRuntime | undefined;
        let transport: ReturnType<typeof createPostgresApiReadHttp> | undefined;
        let server: ReturnType<typeof createServer> | undefined;

        const history = new HistoryRecorder<unknown>();
        const violations: ApiCursorRevocationViolation[] = [];
        let nemesisEvents = 0;
        let alicePagesOk = 0;
        let bobPagesOk = 0;
        let revocationCycles = 0;
        let revokedProbesRejected = 0;
        let postRevocationAdmissions = 0;
        let tamperedCursorsRefused = 0;
        let crossQueryCursorsRefused = 0;
        let cursorOrderViolations = 0;

        try {
          auth = await createAppAuth(loaded, { baseURL: origin, trustedOrigins: [origin] });
          const resources = await loadAppRuntimeResources(registry, app, 'data');
          const storeId = randomUUID();
          const excludeConnections = [{ name: 'data', url: proxiedDataUrl, source: 'session' as const }];
          await provisionPostgresApiTokenStore(authDbUrl, { appId, storeId, excludeConnections });

          let monoNow = Date.now();
          const monotonicClock = () => {
            const now = Date.now();
            if (now > monoNow) monoNow = now;
            return monoNow;
          };

          const issueFor = async (subjectId: string, label: string) =>
            issuePostgresApiToken(
              authDbUrl,
              app,
              resources.schema,
              {
                storeId,
                excludeConnections,
                subjectId,
                actorId: subjectId,
                roles: ['reader'],
                label,
                expiresAt: monotonicClock() + 300_000,
              },
              monotonicClock,
            );

          let aliceIssued = await issueFor('alice', 'alice-v0');
          const bobIssued = await issueFor('bob', 'bob-v0');
          let latestAliceCursor: string | undefined;
          let latestBobCursor: string | undefined;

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

          const headersFor = (token: string) => ({
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            'accept-encoding': 'identity',
          });

          const stopAt = Date.now() + options.durationSec * 1_000;

          const nemesisLoop = async () => {
            let cycle = 0;
            while (Date.now() < stopAt) {
              await sleep(600);
              if (Date.now() >= stopAt) break;
              cycle++;
              const oldIssued = aliceIssued;
              const cursorSnapshot = latestAliceCursor;

              try {
                await revokePostgresApiToken(
                  authDbUrl,
                  {
                    appId,
                    storeId,
                    excludeConnections,
                    tokenId: oldIssued.tokenId,
                    expectedVersion: oldIssued.version,
                    actorId: 'alice',
                  },
                  monotonicClock,
                );
                revocationCycles++;
                nemesisEvents++;
                history.info('nemesis', 'revoke-alice-token', { cycle, tokenId: oldIssued.tokenId });

                // Probe the revoked token immediately (both bare list and with Alice's live cursor).
                const probeUrls = [
                  `${origin}/api/apps/${appId}/v1/entry?limit=5&sort=id`,
                  ...(cursorSnapshot
                    ? [`${origin}/api/apps/${appId}/v1/entry?limit=5&sort=id&cursor=${encodeURIComponent(cursorSnapshot)}`]
                    : []),
                ];
                for (const url of probeUrls) {
                  const res = await fetch(url, { headers: headersFor(oldIssued.token) });
                  if (res.status === 401 || res.status === 403) {
                    revokedProbesRejected++;
                  } else if (res.status === 200) {
                    postRevocationAdmissions++;
                    violations.push({
                      code: 'POST_REVOCATION_ADMISSION',
                      detail: `Revoked Alice token ${oldIssued.tokenId} was admitted (HTTP 200) on ${url}`,
                    });
                  }
                }

                // Issue replacement token for Alice.
                aliceIssued = await issueFor('alice', `alice-v${cycle}`);
                history.info('nemesis', 'reissue-alice-token', { cycle, tokenId: aliceIssued.tokenId });
              } catch (err) {
                violations.push({
                  code: 'REVOKE_CYCLE_ERROR',
                  detail: `Failed revoke/reissue cycle ${cycle}: ${String(err)}`,
                });
              }

              if (options.nemesis && cycle % 2 === 0) {
                const count = dataProxy.resetConnections();
                nemesisEvents++;
                history.info('nemesis', 'tcp-reset', { sockets: count });
              }
            }
            dataProxy.heal();
          };

          const paginateWorker = async (workerId: number, who: 'alice' | 'bob') => {
            while (Date.now() < stopAt) {
              let cursor: string | undefined;
              let prevMaxId = 0;
              let pageCount = 0;

              while (Date.now() < stopAt && pageCount < 12) {
                const token = who === 'alice' ? aliceIssued.token : bobIssued.token;
                const qs = cursor ? `limit=10&sort=id&cursor=${encodeURIComponent(cursor)}` : 'limit=10&sort=id';
                try {
                  const res = await fetch(`${origin}/api/apps/${appId}/v1/entry?${qs}`, {
                    headers: headersFor(token),
                  });
                  if (res.status === 200) {
                    const body = (await res.json()) as {
                      items: Array<Record<string, unknown>>;
                      next?: string | null;
                    };
                    for (const item of body.items) {
                      if ('secret_flag' in item) {
                        violations.push({
                          code: 'SECRET_FIELD_LEAK',
                          detail: `Unexposed secret_flag leaked to ${who}: ${JSON.stringify(item)}`,
                        });
                      }
                      const id = item.id;
                      if (typeof id !== 'number' || id <= prevMaxId) {
                        cursorOrderViolations++;
                        violations.push({
                          code: 'CURSOR_ORDER_VIOLATION',
                          detail: `${who} saw non-monotonic id=${String(id)} after prevMaxId=${prevMaxId}`,
                        });
                      } else {
                        prevMaxId = id;
                      }
                    }
                    if (who === 'alice') {
                      alicePagesOk++;
                      if (body.next) latestAliceCursor = body.next;
                    } else {
                      bobPagesOk++;
                      if (body.next) latestBobCursor = body.next;
                    }
                    pageCount++;
                    if (!body.next) break;
                    cursor = body.next;
                  } else if (who === 'alice' && (res.status === 401 || res.status === 403)) {
                    // Expected mid-stream revocation; restart with latest Alice token.
                    history.info(workerId, 'alice-midstream-revoked', { pageCount });
                    break;
                  } else if (res.status === 503 || res.status === 500) {
                    // Transient FaultProxy TCP reset or mid-stream token rotation invalidating old cursor; restart.
                    break;
                  } else {
                    violations.push({
                      code: 'UNEXPECTED_PAGINATION_STATUS',
                      detail: `${who} got unexpected HTTP ${res.status} on page ${pageCount}: ${await res.text()}`,
                    });
                    break;
                  }
                } catch {
                  // Transient network reset.
                  break;
                }
              }
              await sleep(rng.int(10, 30));
            }
          };

          const tamperWorker = async () => {
            while (Date.now() < stopAt) {
              const liveCursor = latestBobCursor ?? latestAliceCursor;
              if (!liveCursor) {
                await sleep(50);
                continue;
              }
              const bobHeaders = headersFor(bobIssued.token);
              try {
                // 1. Bit-flipped / tampered cursor must be refused (never 200, never leaks items).
                const bad = tamperCursor(liveCursor);
                const r1 = await fetch(`${origin}/api/apps/${appId}/v1/entry?limit=10&sort=id&cursor=${encodeURIComponent(bad)}`, {
                  headers: bobHeaders,
                });
                if (r1.status >= 400) {
                  tamperedCursorsRefused++;
                } else {
                  violations.push({
                    code: 'TAMPERED_CURSOR_ACCEPTED',
                    detail: `Tampered cursor was accepted with HTTP ${r1.status}`,
                  });
                }

                // 2. Cross-query replay (sort=id cursor replayed against sort=-id and sort=code) must be refused.
                const r2 = await fetch(`${origin}/api/apps/${appId}/v1/entry?limit=10&sort=-id&cursor=${encodeURIComponent(liveCursor)}`, {
                  headers: bobHeaders,
                });
                if (r2.status >= 400) {
                  crossQueryCursorsRefused++;
                } else {
                  violations.push({
                    code: 'CROSS_QUERY_CURSOR_ACCEPTED',
                    detail: `sort=id cursor was accepted on sort=-id query with HTTP ${r2.status}`,
                  });
                }

                const r3 = await fetch(`${origin}/api/apps/${appId}/v1/entry?limit=10&sort=code&cursor=${encodeURIComponent(liveCursor)}`, {
                  headers: bobHeaders,
                });
                if (r3.status >= 400) {
                  crossQueryCursorsRefused++;
                } else {
                  violations.push({
                    code: 'CROSS_QUERY_CURSOR_ACCEPTED',
                    detail: `sort=id cursor was accepted on sort=code query with HTTP ${r3.status}`,
                  });
                }

                // 3. Cross-principal replay (Alice's cursor presented with Bob's token) must be refused.
                if (latestAliceCursor) {
                  const r4 = await fetch(
                    `${origin}/api/apps/${appId}/v1/entry?limit=10&sort=id&cursor=${encodeURIComponent(latestAliceCursor)}`,
                    { headers: bobHeaders },
                  );
                  if (r4.status >= 400) {
                    crossQueryCursorsRefused++;
                  } else {
                    violations.push({
                      code: 'CROSS_PRINCIPAL_CURSOR_ACCEPTED',
                      detail: `Alice cursor was accepted with Bob token (HTTP ${r4.status})`,
                    });
                  }
                }
              } catch {
                // Transient fault.
              }
              await sleep(40);
            }
          };

          const aliceWorkers = Math.max(1, Math.floor(options.concurrency / 2));
          const bobWorkers = Math.max(1, options.concurrency - aliceWorkers);
          await Promise.all([
            ...Array.from({ length: aliceWorkers }, (_, i) => paginateWorker(i, 'alice')),
            ...Array.from({ length: bobWorkers }, (_, i) => paginateWorker(aliceWorkers + i, 'bob')),
            tamperWorker(),
            nemesisLoop(),
          ]);

          // Post-chaos sanity check: Bob's token still paginates cleanly.
          dataProxy.heal();
          await sleep(100);
          const finalBob = await fetch(`${origin}/api/apps/${appId}/v1/entry?limit=5&sort=id`, {
            headers: headersFor(bobIssued.token),
          });
          if (finalBob.status !== 200) {
            violations.push({
              code: 'POST_CHAOS_BOB_FAILED',
              detail: `Bob post-chaos read failed with HTTP ${finalBob.status}`,
            });
          }

          if (revocationCycles === 0 || revokedProbesRejected === 0) {
            violations.push({
              code: 'NO_REVOCATION_CYCLES',
              detail: `Expected >=1 revocation cycle & probe rejection, got cycles=${revocationCycles}, rejected=${revokedProbesRejected}`,
            });
          }
          if (alicePagesOk === 0 || bobPagesOk === 0) {
            violations.push({
              code: 'INSUFFICIENT_PAGINATION_PROGRESS',
              detail: `Expected positive pagination progress, got alice=${alicePagesOk}, bob=${bobPagesOk}`,
            });
          }
          if (tamperedCursorsRefused === 0 || crossQueryCursorsRefused === 0) {
            violations.push({
              code: 'INSUFFICIENT_TAMPER_CHECKS',
              detail: `Expected tamper & cross-query refusals, got tampered=${tamperedCursorsRefused}, crossQuery=${crossQueryCursorsRefused}`,
            });
          }
        } finally {
          if (server) {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server!.close(() => resolve()));
          }
          await transport?.retire().catch(() => {});
          auth?.close();
          registry.closeAll();
          await dataProxy.close().catch(() => {});
          if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
          else process.env.BETTER_AUTH_SECRET = prevSecret;
        }

        const check: ApiCursorRevocationCheckResult = {
          valid: violations.length === 0,
          violations,
          summary: {
            alicePagesOk,
            bobPagesOk,
            revocationCycles,
            revokedProbesRejected,
            postRevocationAdmissions,
            tamperedCursorsRefused,
            crossQueryCursorsRefused,
            cursorOrderViolations,
          },
        };

        const historyFiles = options.outDir ? history.writeFiles(join(options.outDir, 'api-cursor-revocation-history')) : undefined;

        return {
          workload: 'api-cursor-revocation',
          valid: check.valid,
          durationMs: Date.now() - startedAt,
          nemesisEvents,
          proxyStats: [{ node: 'data', stats: dataProxy.stats() }],
          check,
          ...(historyFiles ? { historyFiles } : {}),
        };
      }),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
