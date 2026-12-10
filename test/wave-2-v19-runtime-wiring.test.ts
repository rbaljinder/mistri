/**
 * Wave 2 (v1.9.0) verification suite — First-Class Runtime Wiring for v1.8 Primitives:
 *
 * - 2.1: `wireDistributedRuntimeStores` auto-wiring a non-memory `CacheStore` (Valkey/Redis)
 *   into agent stream Pub/Sub fan-out, read-replica stickiness, and tenant quota cache + `dispose()`
 * - 2.2: `createTenantWebhookHandler` (CRUD, dual-secret rotation, SSRF protection, deliveries, replay,
 *   tenant-admin role enforcement, nosniff/no-store headers) + PostgreSQL `TenantWebhookRegistry`
 *   offline adapter/SSRF/schema contract & live PostgreSQL test gated by `liveSkip`
 * - 2.3: `enforceTenantRequestQuota`, `enforceTenantUploadQuota`, `createBillingWebhookHandler`
 * - 2.4: `perfCommand` `--mode tenant-writes` (127-table Gap 825 epoch-cached SQLite write benchmark)
 *   & `--mode replica-lag` check helper
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, test } from 'node:test';
import { CacheUnavailable, MemoryCacheStore, type CacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import type { PgQuery, PgResult } from '../packages/engine/src/adapters/postgresPool.js';
import { lagTolerantReads, noteWrite, readsAs, ReplicaSet } from '../packages/engine/src/adapters/replicas.js';
import { publishAgentEvent, subscribeAgentStream } from '../packages/mistri/src/server/agents/agentStream.js';
import { wireDistributedRuntimeStores } from '../packages/mistri/src/server/cache/runtimeCacheWiring.js';
import { runPerfCommand, runReplicaLagCheck, runTenantWritesBenchmark } from '../packages/mistri/src/server/cli/perfCommand.js';
import {
  createBillingWebhookHandler,
  enforceTenantRequestQuota,
  enforceTenantUploadQuota,
  resetTenantRequestQuotaCounters,
} from '../packages/mistri/src/server/tenant/tenantQuotaEnforcement.js';
import { captureQuotaPolicy, invalidateTenantQuotas, resolveTenantQuotas } from '../packages/mistri/src/server/tenant/tenantQuotas.js';
import { createTenantWebhookRegistry } from '../packages/mistri/src/server/tenant/tenantWebhookRegistry.js';
import {
  createPostgresTenantWebhookRegistry,
  POSTGRES_TENANT_WEBHOOK_TABLES,
  postgresTenantWebhookSchemaStatements,
  provisionPostgresTenantWebhooks,
  validateTenantWebhookUrl,
} from '../packages/mistri/src/server/tenant/tenantWebhookRegistryPostgres.js';
import { createTenantWebhookHandler } from '../packages/mistri/src/server/tenant/tenantWebhookRoutes.js';
import { liveSkip } from './live.js';

/** Fake Valkey `CacheStore` with KV, atomic incr, and Pub/Sub tracking for unit tests. */
function createFakeValkeyCache() {
  const kv = new Map<string, { value: string; expiresAt: number }>();
  const channels = new Map<string, Set<(message: string) => void>>();
  const published: Array<{ channel: string; message: string }> = [];
  const sets: Array<{ key: string; value: string; ttlMs: number }> = [];
  const deletes: string[] = [];

  const store: CacheStore = {
    kind: 'valkey',
    async get(key) {
      const hit = kv.get(key);
      if (!hit) return undefined;
      if (hit.expiresAt <= Date.now()) {
        kv.delete(key);
        return undefined;
      }
      return hit.value;
    },
    async set(key, value, ttlMs) {
      sets.push({ key, value, ttlMs });
      kv.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    async delete(key) {
      deletes.push(key);
      kv.delete(key);
    },
    async incr(key, ttlMs, by = 1) {
      const now = Date.now();
      const existing = kv.get(key);
      if (existing && existing.expiresAt > now) {
        const next = Number(existing.value) + by;
        existing.value = String(next);
        return { count: next, ttlMs: existing.expiresAt - now };
      }
      kv.set(key, { value: String(by), expiresAt: now + ttlMs });
      return { count: by, ttlMs };
    },
    async publish(channel, message) {
      published.push({ channel, message });
      const listeners = channels.get(channel);
      if (!listeners) return;
      for (const fn of [...listeners]) fn(message);
    },
    subscribe(channel, listener) {
      let set = channels.get(channel);
      if (!set) {
        set = new Set();
        channels.set(channel, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) channels.delete(channel);
      };
    },
    async close() {
      kv.clear();
      channels.clear();
    },
  };

  return { store, kv, channels, published, sets, deletes };
}

async function startTestServer(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('2.1 — wireDistributedRuntimeStores (Valkey auto-wiring)', () => {
  test('leaves defaults untouched for undefined or in-memory CacheStore', () => {
    const offUndefined = wireDistributedRuntimeStores(undefined);
    assert.equal(offUndefined.active, false);
    assert.deepEqual(offUndefined.wired, { agentStream: false, replicaStickiness: false, tenantQuotas: false });

    const mem = new MemoryCacheStore();
    const offMemory = wireDistributedRuntimeStores(mem, { namespace: 'local' });
    assert.equal(offMemory.active, false);
    assert.deepEqual(offMemory.wired, { agentStream: false, replicaStickiness: false, tenantQuotas: false });
    offMemory.dispose();
  });

  test('wires agentStream Pub/Sub, replica stickiness, and tenant quota cache with clean dispose()', async () => {
    const fake = createFakeValkeyCache();
    const wiring = wireDistributedRuntimeStores(fake.store, { namespace: 'acme' });

    try {
      assert.equal(wiring.active, true);
      assert.deepEqual(wiring.wired, { agentStream: true, replicaStickiness: true, tenantQuotas: true });
      assert.equal(fake.channels.get('mistri:agent-stream:acme:events')?.size, 1);

      // 1. Agent stream Pub/Sub fan-out (local publish -> Valkey, peer message -> local subscriber)
      const received: Array<{ seq: number; event: string }> = [];
      const unsubStream = subscribeAgentStream('sess_1', (env) => {
        received.push({ seq: env.seq, event: env.event });
      });
      try {
        publishAgentEvent('sess_1', { event: 'text', data: { delta: 'hello' } });
        assert.equal(fake.published.length, 1);
        assert.equal(fake.published[0]!.channel, 'mistri:agent-stream:acme:events');

        // Simulate a peer replica publishing to the same Valkey channel with a different origin
        await fake.store.publish!(
          'mistri:agent-stream:acme:events',
          JSON.stringify({
            origin: 'peer-pod-2',
            sessionId: 'sess_1',
            envelope: {
              seq: 42,
              sessionId: 'sess_1',
              timestamp: Date.now(),
              event: 'text',
              data: { delta: 'from-peer' },
            },
          }),
        );
        assert.equal(received.length, 2);
        assert.equal(received[1]!.seq, 42);
      } finally {
        unsubStream();
      }

      // 2. Replica stickiness across pods
      const replicaSet = new ReplicaSet(['replica-1'], () => 1_700_000_000_000);
      readsAs({ fresh: false, key: 'bearer-pod-a' }, () => {
        noteWrite(1_700_000_000_000, 'shard-a');
      });
      await new Promise((r) => setImmediate(r));
      assert.ok(
        fake.sets.some((entry) => entry.key.startsWith('mistri:replica:acme:mistri:ryw:bearer-pod-a')),
        'noteWrite should persist stickiness under mistri:replica:<ns>:',
      );

      // Simulate a different pod that never wrote locally: pre-seed stickiness in fake Valkey
      await fake.store.set('mistri:replica:acme:mistri:ryw:bearer-pod-b', String(1_700_000_000_000), 10_000);
      const routed = await readsAs({ fresh: false, key: 'bearer-pod-b' }, () =>
        lagTolerantReads(() =>
          replicaSet.read(
            async () => 'replica',
            async () => 'primary',
          ),
        ),
      );
      assert.equal(routed, 'primary', 'distributed stickiness marker from another pod keeps read on primary');

      // 3. Tenant quota L2 cache & invalidation
      let resolveCalls = 0;
      const policyA = captureQuotaPolicy({
        maxSeats: 5,
        resolve: async () => {
          resolveCalls += 1;
          return { maxSeats: 25, apiRequestsPerMinute: 120 };
        },
      });
      const first = await resolveTenantQuotas(policyA, 'tenant_valkey');
      assert.equal(first.maxSeats, 25);
      assert.equal(resolveCalls, 1);
      assert.ok(
        fake.sets.some((entry) => entry.key === 'mistri:quota:acme:mistri:tenant:quotas:tenant_valkey'),
        'resolveTenantQuotas should populate L2 under mistri:quota:<ns>:',
      );

      // A second policy instance (simulating another pod with empty L1) reads from Valkey L2 without calling resolve()
      let pod2Calls = 0;
      const policyB = captureQuotaPolicy({
        maxSeats: 5,
        resolve: async () => {
          pod2Calls += 1;
          return { maxSeats: 99 };
        },
      });
      const second = await resolveTenantQuotas(policyB, 'tenant_valkey');
      assert.equal(second.maxSeats, 25);
      assert.equal(pod2Calls, 0);

      await invalidateTenantQuotas(policyB, 'tenant_valkey');
      assert.ok(fake.deletes.includes('mistri:quota:acme:mistri:tenant:quotas:tenant_valkey'));
    } finally {
      wiring.dispose();
      // Idempotent second dispose
      wiring.dispose();
    }

    assert.equal(fake.channels.size, 0, 'dispose() should release all Pub/Sub subscriptions');

    // After dispose(), publishing agent events no longer touches fake Valkey
    const publishedBefore = fake.published.length;
    publishAgentEvent('sess_after', { event: 'text', data: { delta: 'local-only' } });
    assert.equal(fake.published.length, publishedBefore);
  });
});

describe('2.2 — TenantWebhookHandler HTTP routes & PostgreSQL TenantWebhookRegistry', () => {
  test('HTTP routes enforce tenant-admin auth, nosniff/no-store headers, SSRF checks, CRUD, rotation, deliveries & replay', async () => {
    let downstreamStatus = 500;
    const receivedHeaders: Array<Record<string, string>> = [];
    const registry = createTenantWebhookRegistry({
      path: ':memory:',
      allowLocalhost: false,
      fetch: (async (_url: string | URL, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        receivedHeaders.push({ ...hdrs });
        return new Response(null, { status: downstreamStatus });
      }) as typeof fetch,
    });

    const handler = createTenantWebhookHandler({
      registry,
      basePath: '/api/tenant/webhooks',
      authenticate: (req) => {
        const token = req.headers.authorization;
        if (token === 'Bearer admin-t1') return { tenantId: 't1', actorId: 'u1', roles: ['admin'] };
        if (token === 'Bearer admin-t2') return { tenantId: 't2', actorId: 'u2', roles: ['owner'] };
        if (token === 'Bearer member-t1') return { tenantId: 't1', actorId: 'u3', roles: ['member'] };
        return null;
      },
    });

    const srv = await startTestServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    try {
      // Unauthenticated -> 401 + security headers
      const unauth = await fetch(`${srv.origin}/api/tenant/webhooks/endpoints`);
      assert.equal(unauth.status, 401);
      assert.equal(unauth.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(unauth.headers.get('cache-control'), 'no-store');

      // Non-admin member -> 403
      const forbidden = await fetch(`${srv.origin}/api/tenant/webhooks/endpoints`, {
        headers: { authorization: 'Bearer member-t1' },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(forbidden.headers.get('cache-control'), 'no-store');

      // SSRF blocked URLs -> 400 invalid_webhook_url
      for (const badUrl of [
        'http://hooks.example.com/ingest',
        'https://127.0.0.1/hook',
        'https://169.254.169.254/latest/meta-data/',
        'https://10.0.0.5/internal',
        'https://[::ffff:127.0.0.1]/hook',
        'https://user:pass@hooks.example.com/hook',
        'https://metadata.internal/hook',
      ]) {
        const ssrfRes = await fetch(`${srv.origin}/api/tenant/webhooks/endpoints`, {
          method: 'POST',
          headers: { authorization: 'Bearer admin-t1', 'content-type': 'application/json' },
          body: JSON.stringify({ url: badUrl, events: ['order.created'] }),
        });
        assert.equal(ssrfRes.status, 400, `Expected 400 for SSRF URL ${badUrl}`);
        const ssrfJson = (await ssrfRes.json()) as { code: string };
        assert.equal(ssrfJson.code, 'invalid_webhook_url');
      }

      // POST /endpoints -> 201
      const createRes = await fetch(`${srv.origin}/api/tenant/webhooks/endpoints`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-t1', 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://hooks.example.com/orders', events: ['order.created'], description: 'Orders' }),
      });
      assert.equal(createRes.status, 201);
      assert.equal(createRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(createRes.headers.get('cache-control'), 'no-store');
      const created = (await createRes.json()) as { endpoint: { id: string; hasPreviousSecret: boolean }; secret: string };
      assert.ok(created.secret.startsWith('whsec_'));
      assert.equal(created.endpoint.hasPreviousSecret, false);

      // Tenant isolation: t2 cannot see t1's endpoints
      const listT2 = (await (
        await fetch(`${srv.origin}/api/tenant/webhooks/endpoints`, { headers: { authorization: 'Bearer admin-t2' } })
      ).json()) as { endpoints: unknown[] };
      assert.equal(listT2.endpoints.length, 0);

      // POST /endpoints/:id/rotate -> dual-secret grace window
      const rotRes = await fetch(`${srv.origin}/api/tenant/webhooks/endpoints/${created.endpoint.id}/rotate`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-t1', 'content-type': 'application/json' },
        body: JSON.stringify({ gracePeriodMs: 60_000 }),
      });
      assert.equal(rotRes.status, 200);
      const rotated = (await rotRes.json()) as { endpoint: { hasPreviousSecret: boolean }; secret: string };
      assert.notEqual(rotated.secret, created.secret);
      assert.equal(rotated.endpoint.hasPreviousSecret, true);

      // Dispatch fails with HTTP 500, verify dual v1= signatures
      const dispatched = await registry.dispatch('t1', 'order.created', { orderId: 'ord_1' });
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]!.status, 'failed');
      assert.equal(dispatched[0]!.httpStatus, 500);
      const sig = receivedHeaders[0]!['x-mistri-signature']!;
      assert.equal((sig.match(/v1=/g) ?? []).length, 2, 'Rotated endpoint must emit dual v1= signatures during grace window');

      // GET /deliveries
      const delivRes = await fetch(
        `${srv.origin}/api/tenant/webhooks/deliveries?endpointId=${encodeURIComponent(created.endpoint.id)}&limit=10`,
        { headers: { authorization: 'Bearer admin-t1' } },
      );
      assert.equal(delivRes.status, 200);
      const delivBody = (await delivRes.json()) as { deliveries: Array<{ id: string; status: string; attempt: number }> };
      assert.equal(delivBody.deliveries.length, 1);
      assert.equal(delivBody.deliveries[0]!.status, 'failed');

      // Downstream recovers -> POST /deliveries/:id/replay
      downstreamStatus = 200;
      const replayRes = await fetch(`${srv.origin}/api/tenant/webhooks/deliveries/${delivBody.deliveries[0]!.id}/replay`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-t1' },
      });
      assert.equal(replayRes.status, 200);
      const replayed = (await replayRes.json()) as { delivery: { status: string; attempt: number; httpStatus: number } };
      assert.equal(replayed.delivery.status, 'delivered');
      assert.equal(replayed.delivery.attempt, 2);
      assert.equal(replayed.delivery.httpStatus, 200);

      // DELETE /endpoints/:id
      const delRes = await fetch(`${srv.origin}/api/tenant/webhooks/endpoints/${created.endpoint.id}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer admin-t1' },
      });
      assert.equal(delRes.status, 200);
      const delAgain = await fetch(`${srv.origin}/api/tenant/webhooks/endpoints/${created.endpoint.id}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer admin-t1' },
      });
      assert.equal(delAgain.status, 404);
    } finally {
      await srv.close();
      registry.close();
    }
  });

  test('PostgreSQL TenantWebhookRegistry schema, offline adapter contract & core-egress DNS-rebinding SSRF refusal', async () => {
    const ddl = postgresTenantWebhookSchemaStatements();
    assert.equal(ddl.length, 4);
    assert.match(ddl[0]!, new RegExp(`CREATE TABLE IF NOT EXISTS "mistri"\\."${POSTGRES_TENANT_WEBHOOK_TABLES.endpoints}"`));
    assert.match(ddl[2]!, new RegExp(`CREATE TABLE IF NOT EXISTS "mistri"\\."${POSTGRES_TENANT_WEBHOOK_TABLES.deliveries}"`));

    // URL validator rejects metadata & private IPs
    assert.throws(() => validateTenantWebhookUrl('https://169.254.169.254/latest'), /refused/i);
    assert.throws(() => validateTenantWebhookUrl('https://10.1.2.3/hook'), /refused/i);
    assert.equal(validateTenantWebhookUrl('https://hooks.example.com/v1'), 'https://hooks.example.com/v1');

    // In-memory fake PgQuery pool verifying full SQL parameter & row mapping contract
    const endpoints = new Map<string, Record<string, unknown>>();
    const deliveries = new Map<string, Record<string, unknown>>();
    const fakePool: PgQuery = {
      async query(textOrConfig: string | { text: string; values?: unknown[] }, params?: unknown[]): Promise<PgResult<any>> {
        const sql = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
        const p = (typeof textOrConfig === 'string' ? params : textOrConfig.values) ?? [];
        if (sql.includes('INSERT INTO') && sql.includes(POSTGRES_TENANT_WEBHOOK_TABLES.endpoints)) {
          const row = {
            id: p[0],
            tenant_id: p[1],
            url: p[2],
            events_json: p[3],
            active: true,
            description: p[4],
            secret: p[5],
            previous_secret: null,
            previous_secret_expires_at: null,
            created_at: p[6],
            updated_at: p[7],
          };
          endpoints.set(String(p[0]), row);
          return { rows: [row], fields: [], rowCount: 1 };
        }
        if (sql.includes('SELECT * FROM') && sql.includes(POSTGRES_TENANT_WEBHOOK_TABLES.endpoints)) {
          if (sql.includes('WHERE id = $1 AND tenant_id = $2')) {
            const row = endpoints.get(String(p[0]));
            const match = row && row.tenant_id === p[1] ? [row] : [];
            return { rows: match, fields: [], rowCount: match.length };
          }
          const rows = [...endpoints.values()].filter((r) => r.tenant_id === p[0] && (!sql.includes('active = TRUE') || r.active === true));
          return { rows, fields: [], rowCount: rows.length };
        }
        if (sql.includes('UPDATE') && sql.includes('previous_secret = $2')) {
          const row = endpoints.get(String(p[4]));
          if (!row || row.tenant_id !== p[5]) return { rows: [], fields: [], rowCount: 0 };
          row.secret = p[0];
          row.previous_secret = p[1];
          row.previous_secret_expires_at = String(p[2]);
          row.updated_at = p[3];
          return { rows: [row], fields: [], rowCount: 1 };
        }
        if (sql.includes('DELETE FROM') && sql.includes(POSTGRES_TENANT_WEBHOOK_TABLES.endpoints)) {
          const row = endpoints.get(String(p[0]));
          if (!row || row.tenant_id !== p[1]) return { rows: [], fields: [], rowCount: 0 };
          endpoints.delete(String(p[0]));
          return { rows: [], fields: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO') && sql.includes(POSTGRES_TENANT_WEBHOOK_TABLES.deliveries)) {
          const row = {
            id: p[0],
            endpoint_id: p[1],
            tenant_id: p[2],
            event: p[3],
            payload_json: p[4],
            status: p[5],
            http_status: p[6],
            error: p[7],
            attempt: p[8],
            created_at: p[9],
          };
          deliveries.set(String(p[0]), row);
          return { rows: [row], fields: [], rowCount: 1 };
        }
        if (sql.includes('SELECT * FROM') && sql.includes(POSTGRES_TENANT_WEBHOOK_TABLES.deliveries)) {
          if (sql.includes('WHERE id = $1 AND tenant_id = $2')) {
            const row = deliveries.get(String(p[0]));
            const match = row && row.tenant_id === p[1] ? [row] : [];
            return { rows: match, fields: [], rowCount: match.length };
          }
          const rows = [...deliveries.values()].filter((r) => r.tenant_id === p[0]);
          return { rows, fields: [], rowCount: rows.length };
        }
        throw new Error(`Unexpected fake PG SQL: ${sql}`);
      },
    };

    // Core egress DNS-rebinding test: public hostname resolves to AWS metadata IP 169.254.169.254 -> refused!
    const pgReg = createPostgresTenantWebhookRegistry(fakePool, {
      resolver: (_host, _opts, cb) => cb(null, [{ address: '169.254.169.254', family: 4 }]),
    });
    const { endpoint } = await pgReg.register({
      tenantId: 'pg_t1',
      url: 'https://rebind.example.com/hook',
      events: ['invoice.paid'],
    });
    assert.equal((await pgReg.list('pg_t1')).length, 1);

    const rotated = await pgReg.rotateSecret('pg_t1', endpoint.id, { gracePeriodMs: 60_000 });
    assert.equal(rotated.endpoint.hasPreviousSecret, true);

    const dispatched = await pgReg.dispatch('pg_t1', 'invoice.paid', { id: 'inv_1' });
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]!.status, 'failed');
    assert.match(dispatched[0]!.error ?? '', /may not reach|169\.254\.169\.254/i);

    const listedDeliveries = await pgReg.listDeliveries('pg_t1');
    assert.equal(listedDeliveries.length, 1);
    const replayed = await pgReg.replayDelivery('pg_t1', listedDeliveries[0]!.id);
    assert.equal(replayed.attempt, 2);
    assert.equal(await pgReg.remove('pg_t1', endpoint.id), true);
    await pgReg.close();
  });

  const pgUrl = process.env.TABLEWALK_TEST_PG;
  test(
    'live PostgreSQL provisionPostgresTenantWebhooks + createPostgresTenantWebhookRegistry CRUD',
    { skip: liveSkip('postgres', pgUrl) },
    async () => {
      const first = await provisionPostgresTenantWebhooks(pgUrl!);
      assert.equal(first.version, 1);
      const second = await provisionPostgresTenantWebhooks(pgUrl!);
      assert.equal(second.provisioned, false);

      const pgSpec = 'pg';
      const pg = (await import(pgSpec)) as {
        Pool?: new (o: { connectionString: string }) => PgQuery & { end(): Promise<void> };
        default?: { Pool?: new (o: { connectionString: string }) => PgQuery & { end(): Promise<void> } };
      };
      const Pool = pg.Pool ?? pg.default!.Pool!;
      const pool = new Pool({ connectionString: pgUrl! });
      try {
        const reg = createPostgresTenantWebhookRegistry(pool, {
          fetch: (async () => new Response(null, { status: 204 })) as typeof fetch,
        });
        const tenantId = `pg_live_${Date.now()}`;
        const { endpoint } = await reg.register({ tenantId, url: 'https://hooks.example.com/live', events: ['ping'] });
        const deliveries = await reg.dispatch(tenantId, 'ping', { ok: true });
        assert.equal(deliveries[0]!.status, 'delivered');
        assert.equal(await reg.remove(tenantId, endpoint.id), true);
      } finally {
        await pool.end();
      }
    },
  );
});

describe('2.3 — Tenant quota enforcement middleware & billing webhook helper', () => {
  after(() => {
    resetTenantRequestQuotaCounters();
  });

  test('enforceTenantRequestQuota enforces apiRequestsPerMinute and custom meters with 429 + Retry-After', async () => {
    resetTenantRequestQuotaCounters();
    const policy = captureQuotaPolicy({
      apiRequestsPerMinute: 2,
      meters: { aiTokensPerMonth: 1000 },
    });

    const fixedNow = 1_700_000_010_000;
    const r1 = await enforceTenantRequestQuota({ policy, tenantId: 't_rpm', nowMs: fixedNow });
    assert.equal(r1.ok, true);
    assert.equal(r1.remaining, 1);

    const r2 = await enforceTenantRequestQuota({ policy, tenantId: 't_rpm', nowMs: fixedNow });
    assert.equal(r2.ok, true);
    assert.equal(r2.remaining, 0);

    const r3 = await enforceTenantRequestQuota({ policy, tenantId: 't_rpm', nowMs: fixedNow });
    assert.equal(r3.ok, false);
    if (!r3.ok) {
      assert.equal(r3.status, 429);
      assert.equal(r3.code, 'quota_exceeded');
      assert.ok(r3.retryAfterSeconds >= 1);
      assert.equal(r3.headers['retry-after'], String(r3.retryAfterSeconds));
      assert.equal(r3.headers['x-content-type-options'], 'nosniff');
    }

    // Custom meter exceeded on fresh tenant
    const meterDenied = await enforceTenantRequestQuota({
      policy,
      tenantId: 't_meter',
      nowMs: fixedNow,
      meter: { name: 'aiTokensPerMonth', currentUsage: 950, addingUsage: 100, retryAfterSeconds: 120 },
    });
    assert.equal(meterDenied.ok, false);
    if (!meterDenied.ok) {
      assert.equal(meterDenied.status, 429);
      assert.equal(meterDenied.code, 'quota_exceeded');
      assert.equal(meterDenied.meter, 'aiTokensPerMonth');
      assert.equal(meterDenied.headers['retry-after'], '120');
    }

    // CacheUnavailable fails closed with 429
    const brokenCache: CacheStore = {
      kind: 'valkey',
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
      incr: async () => {
        throw new CacheUnavailable('redis down');
      },
      close: async () => {},
    };
    const unavailable = await enforceTenantRequestQuota({ policy, tenantId: 't_down', cache: brokenCache, nowMs: fixedNow });
    assert.equal(unavailable.ok, false);
    if (!unavailable.ok) assert.equal(unavailable.status, 429);
  });

  test('enforceTenantUploadQuota returns 413 storage_quota_exceeded when upload exceeds maxStorageBytes', async () => {
    const policy = captureQuotaPolicy({ maxStorageBytes: 10_000 });

    const ok = await enforceTenantUploadQuota({ policy, tenantId: 't_up', usedBytes: 6_000, addingBytes: 4_000 });
    assert.equal(ok.ok, true);
    assert.equal(ok.remaining, 0);

    const denied = await enforceTenantUploadQuota({ policy, tenantId: 't_up', usedBytes: 6_000, addingBytes: 4_001 });
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.status, 413);
      assert.equal(denied.code, 'storage_quota_exceeded');
      assert.equal(denied.limit, 10_000);
      assert.equal(denied.current, 6_000);
      assert.equal(denied.addingBytes, 4_001);
      assert.equal(denied.headers['x-content-type-options'], 'nosniff');
    }
  });

  test('createBillingWebhookHandler verifies HMAC, blocks replays, and invalidates cached quotas', async () => {
    const secret = 'whsec_test_billing_secret_0123456789abcdef';
    const plans = new Map<string, number>([['t_bill', 10]]);
    const policy = captureQuotaPolicy({
      maxSeats: 5,
      resolve: async (tenantId: string) => ({ maxSeats: plans.get(tenantId) ?? 5 }),
    });

    // Warm L1 dynamic quota cache
    assert.equal((await resolveTenantQuotas(policy, 't_bill')).maxSeats, 10);

    let updateCount = 0;
    let currentNow = 1_700_000_000_000;
    const handler = createBillingWebhookHandler({
      secret,
      policy,
      toleranceSeconds: 300,
      now: () => currentNow,
      mapEvent: (payload) =>
        payload.type === 'plan.upgraded'
          ? {
              tenantId: String(payload.tenantId),
              plan: String(payload.plan),
              limits: { maxSeats: Number(payload.maxSeats) },
            }
          : null,
      onUpdate: async (event) => {
        updateCount += 1;
        plans.set(event.tenantId, event.limits.maxSeats ?? 5);
      },
    });

    const srv = await startTestServer((req, res) => {
      void handler(req, res);
    });

    const sign = (body: string, tsSec: number) => {
      const mac = createHmac('sha256', secret).update(`${tsSec}.${body}`, 'utf8').digest('hex');
      return `t=${tsSec},v1=${mac}`;
    };

    try {
      const payload = JSON.stringify({ id: 'evt_1', type: 'plan.upgraded', tenantId: 't_bill', plan: 'pro', maxSeats: 50 });
      const tsSec = Math.floor(currentNow / 1000);

      // Missing signature -> 401
      const noSig = await fetch(srv.origin, { method: 'POST', body: payload });
      assert.equal(noSig.status, 401);
      assert.equal(noSig.headers.get('x-content-type-options'), 'nosniff');

      // Forged signature -> 401 (and must NOT poison replay cache!)
      const badSig = await fetch(srv.origin, {
        method: 'POST',
        headers: { 'x-mistri-signature': `t=${tsSec},v1=${'0'.repeat(64)}` },
        body: payload,
      });
      assert.equal(badSig.status, 401);

      // Stale timestamp -> 401
      const stale = await fetch(srv.origin, {
        method: 'POST',
        headers: { 'x-mistri-signature': sign(payload, tsSec - 600) },
        body: payload,
      });
      assert.equal(stale.status, 401);

      // Valid signed delivery -> 200 + quota cache invalidated immediately
      const validSig = sign(payload, tsSec);
      const ok = await fetch(srv.origin, {
        method: 'POST',
        headers: { 'stripe-signature': validSig, 'content-type': 'application/json' },
        body: payload,
      });
      assert.equal(ok.status, 200);
      assert.equal(updateCount, 1);
      assert.equal((await resolveTenantQuotas(policy, 't_bill')).maxSeats, 50);

      // Replay of the same event -> 409 webhook_replay, onUpdate not called again
      const replay = await fetch(srv.origin, {
        method: 'POST',
        headers: { 'stripe-signature': validSig, 'content-type': 'application/json' },
        body: payload,
      });
      assert.equal(replay.status, 409);
      const replayJson = (await replay.json()) as { code: string };
      assert.equal(replayJson.code, 'webhook_replay');
      assert.equal(updateCount, 1);
    } finally {
      await srv.close();
    }
  });
});

describe('2.4 — perfCommand tenant-writes (127-table Gap 825) & replica-lag workloads', () => {
  test('runTenantWritesBenchmark and CLI --mode tenant-writes prove O(1) warm epoch-cached writes across 127 tables', async () => {
    const direct = runTenantWritesBenchmark({ tables: 127, writes: 40, budgetMs: 50 });
    assert.equal(direct.mode, 'tenant-writes');
    assert.equal(direct.tables, 127);
    assert.equal(direct.writes, 40);
    assert.equal(direct.epochInvalidatedOnDdl, true);
    assert.equal(direct.ok, true);
    assert.ok(direct.warmP95Ms <= direct.budgetMs, `warm p95 ${direct.warmP95Ms}ms should stay within ${direct.budgetMs}ms`);
    assert.ok(direct.coldAttestMs > direct.warmP50Ms, 'cold full-catalog attestation should be slower than warm epoch-cached writes');

    const lines: string[] = [];
    const code = await runPerfCommand(['--mode', 'tenant-writes', '--tables', '127', '--writes', '25', '--json'], (l) => lines.push(l));
    assert.equal(code, 0);
    const parsed = JSON.parse(lines.join('\n')) as { ok: boolean; tables: number; epochInvalidatedOnDdl: boolean };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tables, 127);
    assert.equal(parsed.epochInvalidatedOnDdl, true);
  });

  test('runReplicaLagCheck verifies healthy replicas, flags lagging replicas, and rejects primaries', async () => {
    const healthy = await runReplicaLagCheck({
      replicas: ['postgres://user:secret@replica-1.internal:5432/app'],
      maxLagBytes: 1_048_576,
      probe: async () => ({ inRecovery: true, lagBytes: 4096, lagMs: 12.5 }),
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.replicas[0]!.eligibleForReads, true);
    assert.equal(healthy.replicas[0]!.withinBudget, true);
    assert.ok(!healthy.replicas[0]!.replica.includes('secret'), 'replica credentials must be redacted');

    const lagging = await runReplicaLagCheck({
      replicas: ['postgres://replica-2.internal:5432/app'],
      maxLagBytes: 1_048_576,
      probe: async () => ({ inRecovery: true, lagBytes: 5_000_000, lagMs: 2_500 }),
    });
    assert.equal(lagging.ok, false);
    assert.equal(lagging.replicas[0]!.eligibleForReads, false);
    assert.equal(lagging.replicas[0]!.withinBudget, false);

    const notReplica = await runReplicaLagCheck({
      replicas: ['postgres://primary.internal:5432/app'],
      maxLagBytes: 1_048_576,
      probe: async () => ({ inRecovery: false, lagBytes: 0, lagMs: 0 }),
    });
    assert.equal(notReplica.ok, false);
    assert.match(notReplica.replicas[0]!.error ?? '', /not in recovery/i);
  });
});
