import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const stub = pathToFileURL(new URL('./support/containersStub.ts', import.meta.url).pathname).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === '@cloudflare/containers' ? { url: stub, shortCircuit: true } : next(specifier, context),
});

const { DRAINING_HEADER, MistriContainer, mistriWorker } = await import('../packages/cloudflare/src/index.js');
import {
  D1_SESSION_STORAGE_SQL,
  createD1SessionStore,
  createDurableLeaseCoordinator,
  createQueueJobBridge,
  type D1DatabaseLike,
  type DurableObjectStorageLike,
} from '../packages/cloudflare/src/workerStorage.js';

const TOKEN = 'ha-restart-token-00000000000000000000000';

function createFakeD1(): { readonly db: D1DatabaseLike; readonly sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      const row = sqlite.prepare(sql).get(...(params as never[]));
      return (row as T | undefined) ?? null;
    },
    async all<T = Record<string, unknown>>() {
      const results = sqlite.prepare(sql).all(...(params as never[])) as T[];
      return { success: true, results };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...(params as never[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
    _sql: sql,
    _params: params,
  });
  const db: D1DatabaseLike = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch<T = Record<string, unknown>>(
      statements: readonly import('../packages/cloudflare/src/workerStorage.js').D1PreparedStatementLike[],
    ) {
      sqlite.exec('BEGIN');
      try {
        const out: Array<{ success: boolean; results?: T[]; meta?: { changes?: number } }> = [];
        for (const s of statements) {
          const st = s as unknown as ReturnType<typeof makeStmt>;
          if (/^\s*SELECT\b/i.test(st._sql)) {
            const results = sqlite.prepare(st._sql).all(...(st._params as never[])) as T[];
            out.push({ success: true, results });
          } else {
            const info = sqlite.prepare(st._sql).run(...(st._params as never[]));
            out.push({ success: true, meta: { changes: Number(info.changes ?? 0) } });
          }
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, sqlite };
}

function createFakeDoStorage() {
  const map = new Map<string, unknown>();
  const alarms: number[] = [];
  const storage: DurableObjectStorageLike = {
    async get<T = unknown>(key: string) {
      return map.get(key) as T | undefined;
    },
    async put(key: string, value: unknown) {
      map.set(key, value);
    },
    async delete(key: string | string[]) {
      if (Array.isArray(key)) {
        let count = 0;
        for (const k of key) if (map.delete(k)) count += 1;
        return count;
      }
      return map.delete(key);
    },
    async list<T = unknown>(options?: { prefix?: string }) {
      const out = new Map<string, T>();
      const prefix = options?.prefix ?? '';
      for (const [k, v] of map.entries()) {
        if (!prefix || k.startsWith(prefix)) out.set(k, v as T);
      }
      return out;
    },
    async setAlarm(scheduledTime: number | Date) {
      alarms.push(typeof scheduledTime === 'number' ? scheduledTime : scheduledTime.getTime());
    },
  };
  return { storage, map, alarms };
}

test('MistriContainer enforces maxActiveRequests backpressure and reports active load headers', async () => {
  const kv = new Map<string, unknown>();
  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    startedFirst = resolve;
  });

  class SlowContainer extends MistriContainer {
    static override options = {
      vars: [],
      maxActiveRequests: 1,
      upgradeDrainMs: 25,
    };
  }

  const baseProto = Object.getPrototypeOf(MistriContainer.prototype) as { fetch: (r: Request) => Promise<Response> };
  const originalFetch = baseProto.fetch;
  baseProto.fetch = async function (this: unknown, request: Request) {
    if (new URL(request.url).pathname === '/slow') {
      startedFirst();
      await firstInFlight;
    }
    return new Response('ok');
  };

  try {
    const ctx = {
      storage: {
        get: async (k: string) => kv.get(k),
        put: async (k: string, v: unknown) => void kv.set(k, v),
      },
      container: { running: true, inspect: async () => ({ image: 'IMG-1' }) },
    };
    const app = new SlowContainer(ctx as never, { MISTRI_RESTART_TOKEN: TOKEN });

    const p1 = app.fetch(new Request('https://app.test/slow'));
    await firstStarted;

    // Second request hits maxActiveRequests backpressure (503 + retry-after)
    const busy = await app.fetch(new Request('https://app.test/fast'));
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('retry-after'), '1');

    // Status probe with ?detail=1 reports activeRequests=1 and headers
    const probe = await app.fetch(new Request('https://app.test/__mistri/status?detail=1', { headers: { 'x-mistri-restart': TOKEN } }));
    assert.equal(probe.headers.get('x-mistri-active-requests'), '1');
    const body = (await probe.json()) as { activeRequests?: number; draining?: boolean };
    assert.equal(body.activeRequests, 1);
    assert.equal(body.draining, false);

    releaseFirst();
    const res1 = await p1;
    assert.equal(res1.status, 200);
  } finally {
    baseProto.fetch = originalFetch;
  }
});

test('mistriWorker routes with affinity, fails over on draining/503 with cooldown, and runs sequential rollingUpgrade', async () => {
  const calls: Array<{ instance: string; url: string }> = [];
  const statusByInstance = new Map<string, { status: number; draining?: boolean }>([
    ['app-1', { status: 200 }],
    ['app-2', { status: 200 }],
  ]);

  const env = {
    MISTRI_PUBLIC_URL: 'https://app.test',
    APP: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        fetch: async (request: Request) => {
          calls.push({ instance: id, url: request.url });
          const cfg = statusByInstance.get(id) ?? { status: 200 };
          return new Response(`from ${id}`, {
            status: cfg.status,
            headers: cfg.draining ? { [DRAINING_HEADER]: '1' } : {},
          });
        },
      }),
    },
  };

  const worker = mistriWorker({
    binding: 'APP',
    instances: ['app-1', 'app-2'],
    affinityHeader: 'x-mistri-tenant',
    unhealthyCooldownMs: 60_000,
    rollingUpgrade: true,
  });

  // Deterministic affinity for the same tenant header
  const first = await worker.fetch(new Request('https://app.test/a', { headers: { 'x-mistri-tenant': 'acme' } }), env);
  const firstText = await first.text();
  const second = await worker.fetch(new Request('https://app.test/b', { headers: { 'x-mistri-tenant': 'acme' } }), env);
  assert.equal(await second.text(), firstText);

  // Mark preferred instance draining -> worker transparently fails over to sibling
  const preferred = firstText.replace('from ', '');
  const fallback = preferred === 'app-1' ? 'app-2' : 'app-1';
  statusByInstance.set(preferred, { status: 503, draining: true });

  const failedOver = await worker.fetch(new Request('https://app.test/c', { headers: { 'x-mistri-tenant': 'acme' } }), env);
  assert.equal(failedOver.status, 200);
  assert.equal(await failedOver.text(), `from ${fallback}`);

  // Subsequent request during cooldown goes straight to healthy fallback without retrying cooled instance first
  const callsBefore = calls.length;
  const cachedHealthy = await worker.fetch(new Request('https://app.test/d', { headers: { 'x-mistri-tenant': 'acme' } }), env);
  assert.equal(await cachedHealthy.text(), `from ${fallback}`);
  assert.equal(calls.length - callsBefore, 1);

  // Sequential rolling upgrade in scheduled() probes app-1 then app-2 in order
  const probeOrder: string[] = [];
  const sequentialEnv = {
    MISTRI_PUBLIC_URL: 'https://app.test',
    APP: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        fetch: async () => {
          probeOrder.push(`start:${id}`);
          await new Promise((r) => setTimeout(r, 10));
          probeOrder.push(`end:${id}`);
          return new Response('ok', { status: 200 });
        },
      }),
    },
  };
  await worker.scheduled(undefined, sequentialEnv);
  assert.deepEqual(probeOrder, ['start:app-1', 'end:app-1', 'start:app-2', 'end:app-2']);
});

test('createQueueJobBridge deduplicates with D1, applies exponential retry backoff, and invokes dead-letter callback', async () => {
  const { db } = createFakeD1();
  const sent: unknown[] = [];
  const bridge = createQueueJobBridge<{ n: number }>({
    queue: {
      async send(body) {
        sent.push(body);
      },
      async sendBatch(messages) {
        for (const m of messages) sent.push(m.body);
      },
    },
    dedupDb: db,
    maxAttempts: 3,
    baseRetryDelaySeconds: 5,
    maxRetryDelaySeconds: 60,
  });

  await bridge.ensureDedupSchema();
  const job1 = await bridge.enqueue('invoice.sync', { n: 1 }, { idempotencyKey: 'inv-1' });
  const batchJobs = await bridge.enqueueBatch([
    { kind: 'invoice.sync', payload: { n: 2 }, idempotencyKey: 'inv-2' },
    { kind: 'invoice.sync', payload: { n: 3 }, idempotencyKey: 'inv-3' },
  ]);
  assert.equal(sent.length, 3);

  const acked: string[] = [];
  const retried: Array<{ id: string; delay?: number }> = [];
  const deadLettered: string[] = [];
  const handled: number[] = [];

  const outcome = await bridge.handleBatch(
    {
      queue: 'jobs',
      messages: [
        // Succeeds first time
        {
          id: 'm1',
          body: job1,
          attempts: 1,
          ack: () => acked.push('m1'),
          retry: (o) => retried.push({ id: 'm1', delay: o?.delaySeconds }),
        },
        // Duplicate of inv-1 -> deduplicated & acked without running handler
        { id: 'm1-dup', body: { ...job1, jobId: 'other-id' }, attempts: 1, ack: () => acked.push('m1-dup'), retry: () => {} },
        // Fails on attempt 2 -> retried with backoff 5 * 2^(2-1) = 10s
        {
          id: 'm2',
          body: batchJobs[0]!,
          attempts: 2,
          ack: () => acked.push('m2'),
          retry: (o) => retried.push({ id: 'm2', delay: o?.delaySeconds }),
        },
        // Fails on attempt 3 (= maxAttempts) -> dead-lettered & acked
        {
          id: 'm3',
          body: batchJobs[1]!,
          attempts: 3,
          ack: () => acked.push('m3'),
          retry: (o) => retried.push({ id: 'm3', delay: o?.delaySeconds }),
        },
      ],
    },
    async (job) => {
      if (job.payload.n === 1) {
        handled.push(1);
        return;
      }
      throw new Error(`boom-${job.payload.n}`);
    },
    async (job, _err, attempts) => {
      deadLettered.push(`${job.payload.n}@${attempts}`);
    },
  );

  assert.deepEqual(outcome, { processed: 1, deduplicated: 1, retried: 1, deadLettered: 1 });
  assert.deepEqual(handled, [1]);
  assert.deepEqual(acked, ['m1', 'm1-dup', 'm3']);
  assert.deepEqual(retried, [{ id: 'm2', delay: 10 }]);
  assert.deepEqual(deadLettered, ['3@3']);
});

test('createDurableLeaseCoordinator enforces exclusive locks, monotonic fencing tokens, presence, and alarm sweep', async () => {
  const { storage, alarms } = createFakeDoStorage();
  let clock = 1000;
  const coord = createDurableLeaseCoordinator(storage, { now: () => clock });

  const first = await coord.acquireLease({ resource: 'tenant:acme', holder: 'worker-a', ttlMs: 500 });
  assert.equal(first.acquired, true);
  if (!first.acquired) throw new Error('expected acquire');
  assert.equal(first.lease.fencingToken, 1);

  // Competing holder blocked while lease is live
  const blocked = await coord.acquireLease({ resource: 'tenant:acme', holder: 'worker-b', ttlMs: 500 });
  assert.equal(blocked.acquired, false);

  // Renew with wrong token fails; right token extends expiry
  assert.equal(await coord.renewLease('tenant:acme', 'wrong', 500), null);
  const renewed = await coord.renewLease('tenant:acme', first.lease.token, 1000);
  assert.equal(renewed?.expiresAt, 2000);

  // Presence heartbeat & listing
  await coord.heartbeatPresence({ room: 'doc:1', peerId: 'u1', ttlMs: 300, data: { name: 'Ada' } });
  await coord.heartbeatPresence({ room: 'doc:1', peerId: 'u2', ttlMs: 1200, data: { name: 'Lin' } });
  assert.equal((await coord.listPresence('doc:1')).length, 2);

  // Advance time past u1 expiry, sweep cleans expired presence and reschedules alarm
  clock = 1500;
  const sweep1 = await coord.sweepExpired();
  assert.deepEqual(sweep1, { expiredLeases: 0, expiredPresence: 1 });
  assert.deepEqual(
    (await coord.listPresence('doc:1')).map((p) => p.peerId),
    ['u2'],
  );

  // Advance past lease expiry -> worker-b acquires with higher monotonic fencingToken
  clock = 2500;
  const second = await coord.acquireLease({ resource: 'tenant:acme', holder: 'worker-b', ttlMs: 500 });
  assert.equal(second.acquired, true);
  if (!second.acquired) throw new Error('expected re-acquire');
  assert.equal(second.lease.fencingToken, 2);
  assert.equal(await coord.releaseLease('tenant:acme', second.lease.token), true);
  assert.equal(await coord.getLease('tenant:acme'), null);
  assert.ok(alarms.length > 0);
});

test('createD1SessionStore supports put/get, expiry enforcement, per-account revocation, and pruning', async () => {
  const { db } = createFakeD1();
  assert.equal(D1_SESSION_STORAGE_SQL.length, 3);
  let clock = 10_000;
  const store = createD1SessionStore(db, { now: () => clock });
  await store.ensureSchema();

  await store.put({ id: 's1', accountId: 'acct-1', tenantId: 't1', payload: { role: 'admin' }, ttlMs: 1_000 });
  await store.put({ id: 's2', accountId: 'acct-1', tenantId: 't1', payload: { role: 'member' }, ttlMs: 5_000 });
  await store.put({ id: 's3', accountId: 'acct-2', tenantId: 't2', payload: { role: 'owner' }, ttlMs: 5_000 });

  const got = await store.get('s1');
  assert.equal(got?.accountId, 'acct-1');
  assert.deepEqual(got?.payload, { role: 'admin' });

  clock = 11_500;
  assert.equal(await store.get('s1'), null);
  assert.equal(await store.pruneExpired(), 1);

  assert.equal(await store.revokeAccount('acct-1'), 1);
  assert.equal(await store.get('s2'), null);
  assert.equal((await store.get('s3'))?.accountId, 'acct-2');
  assert.equal(await store.revoke('s3'), true);
  assert.equal(await store.get('s3'), null);
});
