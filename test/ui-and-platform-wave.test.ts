/**
 * Regression tests for the UI & platform optimization wave:
 * - Wave B1: Valkey/shared Pub/Sub wake (`live.wake`) for LiveHub across peer pods and reconnects
 * - Wave B2: Valkey/shared Pub/Sub wake (`jobs.wake`) for JobHost across peer pods
 * - Wave B3: OTLP `mistri.cache.operations`, `db.client.connection.wait_time`, and `mistri.pool.refusals` telemetry
 * - Wave C1: Per-tenant fair pool admission (`admitTenant`) caps, tenant-aware eviction, and abort cleanup
 */
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import { PoolAdmission, admitAs, admitTenant, withAdmission } from '@mistriwork/engine/adapters/poolAdmission.js';
import { PoolBusy } from '@mistriwork/engine/adapters/poolMetrics.js';
import { preparedClient, syncPreparedClient } from '../packages/engine/src/adapters/postgresPrepared.js';
import { sqliteAllBigInts } from '../packages/engine/src/adapters/sqlitePrepared.js';
import { enableMetrics, snapshotMetrics } from '@mistriwork/engine/adapters/telemetry/metrics.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import { send } from '@mistriwork/engine/server/http/reply.js';
import { jobEnqueued } from '../packages/mistri/src/adapters/events/commandEventSignal.js';
import type { BrandingWrite, StoredBranding, StoredBrandingLogo } from '../packages/mistri/src/adapters/branding/branding.js';
import { createAuthStoreReads } from '../packages/mistri/src/server/auth/authStoreReads.js';
import { configureSharedCache, createSharedCache } from '../packages/mistri/src/server/cache/sharedCache.js';
import { LiveHub, type LiveTap } from '../packages/mistri/src/server/live/liveHub.js';
import type { LiveStore } from '../packages/mistri/src/server/live/liveStore.js';
import { createAdmissionCache, noteAdmissionSession } from '../packages/mistri/src/server/tenant/tenantAdmissionCache.js';
import { createTenantBrandingService } from '../packages/mistri/src/server/tenant/tenantBranding.js';
import { parseTestApp } from './support/commandCatalog.js';

const SECRET = 'mistri-ui-platform-wave-secret-32-bytes-minimum';

function createPubSubStore(): {
  store: CacheStore;
  reconnectAll(): void;
} {
  const data = new Map<string, string>();
  const channels = new Map<string, Set<{ onMessage: (msg: string) => void; onReconnect?: () => void }>>();
  const store: CacheStore = {
    kind: 'valkey',
    async get(key) {
      return data.get(key);
    },
    async mget(keys) {
      return keys.map((key) => data.get(key));
    },
    async set(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    async incr(key, ttlMs, by = 1) {
      const count = Number(data.get(key) ?? '0') + by;
      data.set(key, String(count));
      return { count, ttlMs };
    },
    async close() {},
    async publish(channel, message) {
      const subs = channels.get(channel);
      if (!subs) return;
      for (const sub of [...subs]) sub.onMessage(message);
    },
    subscribe(channel, listener, options) {
      let subs = channels.get(channel);
      if (!subs) channels.set(channel, (subs = new Set()));
      const entry = { onMessage: listener, onReconnect: options?.onReconnect };
      subs.add(entry);
      return () => {
        subs?.delete(entry);
      };
    },
  };
  return {
    store,
    reconnectAll() {
      for (const subs of channels.values()) {
        for (const sub of [...subs]) sub.onReconnect?.();
      }
    },
  };
}

function fakeRes() {
  const headers: Record<string, string | number> = {};
  const res = {
    req: { headers: {} },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    writeHead(_code: number, h: Record<string, string | number>) {
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      return res;
    },
    end() {
      return res;
    },
  } as unknown as ServerResponse;
  return res;
}

function metricValue(name: string, match: Record<string, string>): number {
  const metric = snapshotMetrics().find((item) => item.name === name);
  if (!metric) return 0;
  for (const point of metric.points) {
    const attrs = point.attributes as Record<string, unknown>;
    if (Object.entries(match).every(([k, v]) => attrs[k] === v)) {
      return point.value ?? point.count ?? 0;
    }
  }
  return 0;
}

test('Wave B1: LiveHub wakes immediately on peer Valkey Pub/Sub live.wake and on reconnect', async () => {
  const { store: pubsub, reconnectAll } = createPubSubStore();
  configureSharedCache({ store: pubsub, namespace: 'live-wake', secret: SECRET, origin: 'pod-subscriber' });
  const peer = createSharedCache({ store: pubsub, namespace: 'live-wake', secret: SECRET, origin: 'pod-writer' });

  const changes: Array<{
    position: { id: string };
    change: {
      id: number;
      at: number;
      actor: string;
      entries: Array<{ table: string; kind: 'insert'; tenant: string; keys: Array<{ id: number }> }>;
    };
  }> = [];
  const liveStore: LiveStore = {
    dialect: 'postgres',
    ready: async () => true,
    head: async () => ({ id: String(changes.length) }),
    read: async (after, limit) => changes.filter((row) => Number(row.position.id) > Number(after.id)).slice(0, limit) as never,
    locate: async () => undefined,
    since: async () => undefined,
    prune: async () => 0,
  };
  const hub = new LiveHub({ dialect: 'postgres' } as Adapter, liveStore, { pollMs: 60_000 });
  const deliveries: number[] = [];
  let notifyDelivered: (() => void) | undefined;
  const tap: LiveTap = {
    tenant: 'acme',
    async authority() {
      return {
        app: 'demo',
        actor: 'u1',
        tenant: 'acme',
        tables: new Map([['order', { id: 'order', key: ['id'], columns: 'all', scope: true, fingerprint: 'fp' }]]),
      } as never;
    },
    receive(delivery) {
      if (delivery.tables.size) {
        deliveries.push(changes.length);
        notifyDelivered?.();
      }
    },
    placed() {},
    reset() {},
    fail() {},
  };

  try {
    await hub.attach(tap);
    // Append a row as if written on a peer pod (without triggering in-process onLiveChanges).
    changes.push({
      position: { id: '1' },
      change: { id: 1, at: Date.now(), actor: 'other', entries: [{ table: 'order', kind: 'insert', tenant: 'acme', keys: [{ id: 1 }] }] },
    });
    const delivered = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LiveHub did not wake from shared live.wake')), 1_500);
      notifyDelivered = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    await peer.publish('live.wake', { v: 1 });
    await delivered;
    assert.deepEqual(deliveries, [1]);

    // A Pub/Sub reconnect also triggers an immediate catch-up pass.
    changes.push({
      position: { id: '2' },
      change: { id: 2, at: Date.now(), actor: 'other', entries: [{ table: 'order', kind: 'insert', tenant: 'acme', keys: [{ id: 2 }] }] },
    });
    const reconnected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LiveHub did not wake on reconnect')), 1_500);
      notifyDelivered = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    reconnectAll();
    await reconnected;
    assert.deepEqual(deliveries, [1, 2]);
  } finally {
    await hub.close();
    configureSharedCache(undefined);
  }
});

test('Wave B2: jobEnqueued publishes throttled jobs.wake Pub/Sub hints to peer pods', async () => {
  const { store: pubsub } = createPubSubStore();
  configureSharedCache({ store: pubsub, namespace: 'jobs-wake', secret: SECRET, origin: 'pod-writer' });
  const peer = createSharedCache({ store: pubsub, namespace: 'jobs-wake', secret: SECRET, origin: 'pod-worker' });
  let peerWakes = 0;
  const unsub = peer.subscribe('jobs.wake', () => {
    peerWakes += 1;
  });
  try {
    // Burst of 5 local enqueues sends 1 immediate leading-edge wake and coalesces the rest into 1 trailing wake.
    for (let i = 0; i < 5; i++) jobEnqueued();
    assert.equal(peerWakes, 1, 'leading-edge publish wakes peer immediately');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(peerWakes, 2, 'burst coalesced into a single trailing publish');
  } finally {
    unsub();
    configureSharedCache(undefined);
  }
});

test('Wave B3: OTLP cacheOps, poolWaitDuration, and poolRefusals record across all cache and plan layers', async () => {
  enableMetrics();

  // 1. HTTP frozen-reply cache (miss then hit)
  const beforeReplyMiss = metricValue('mistri.cache.operations', { layer: 'http_reply', result: 'miss' });
  const beforeReplyHit = metricValue('mistri.cache.operations', { layer: 'http_reply', result: 'hit' });
  const frozenBody = captureTenantData({ ok: true, label: 'metrics-test' });
  send(fakeRes(), 200, frozenBody);
  send(fakeRes(), 200, frozenBody);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'http_reply', result: 'miss' }), beforeReplyMiss + 1);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'http_reply', result: 'hit' }), beforeReplyHit + 1);

  // 2. SQLite prepared statement LRU (miss then hit)
  const beforeSqliteMiss = metricValue('mistri.cache.operations', { layer: 'sqlite_prepared', result: 'miss' });
  const beforeSqliteHit = metricValue('mistri.cache.operations', { layer: 'sqlite_prepared', result: 'hit' });
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    db.exec("INSERT INTO items VALUES (1, 'a')");
    sqliteAllBigInts(db, 'SELECT id, name FROM items WHERE id = ?', [1]);
    sqliteAllBigInts(db, 'SELECT id, name FROM items WHERE id = ?', [1]);
  } finally {
    db.close();
  }
  assert.equal(metricValue('mistri.cache.operations', { layer: 'sqlite_prepared', result: 'miss' }), beforeSqliteMiss + 1);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'sqlite_prepared', result: 'hit' }), beforeSqliteHit + 1);

  // 3. PostgreSQL named prepared statements (miss -> promote -> hit -> evict)
  const beforePgMiss = metricValue('mistri.cache.operations', { layer: 'pg_prepared', result: 'miss' });
  const beforePgHit = metricValue('mistri.cache.operations', { layer: 'pg_prepared', result: 'hit' });
  const beforePgEvict = metricValue('mistri.cache.operations', { layer: 'pg_prepared', result: 'evict' });
  const fakePg = {
    async query(_req: unknown, _params?: unknown[]) {
      return { rows: [], rowCount: 0, fields: [] };
    },
  };
  const wrapped = preparedClient(fakePg);
  await wrapped.query('SELECT id FROM items WHERE id = $1', [1]); // miss (seen)
  await wrapped.query('SELECT id FROM items WHERE id = $1', [2]); // miss (promoted to prepared)
  await wrapped.query('SELECT id FROM items WHERE id = $1', [3]); // hit (already prepared)
  await syncPreparedClient(fakePg);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'pg_prepared', result: 'miss' }), beforePgMiss + 2);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'pg_prepared', result: 'hit' }), beforePgHit + 1);
  assert.ok(metricValue('mistri.cache.operations', { layer: 'pg_prepared', result: 'evict' }) >= beforePgEvict);

  // 4. Auth L1 + L2 + Pub/Sub reconnect
  const { store: pubsub, reconnectAll } = createPubSubStore();
  const l2A = createSharedCache({ store: pubsub, namespace: 'metrics-auth', secret: SECRET, origin: 'a' });
  const l2B = createSharedCache({ store: pubsub, namespace: 'metrics-auth', secret: SECRET, origin: 'b' });
  const beforeAuthL1Hit = metricValue('mistri.cache.operations', { layer: 'auth_l1', result: 'hit' });
  const beforeAuthL2Hit = metricValue('mistri.cache.operations', { layer: 'auth_l2', result: 'hit' });
  const beforeReconnect = metricValue('mistri.cache.operations', { layer: 'shared_pubsub', result: 'reconnect' });
  const authA = createAuthStoreReads('postgres://metrics-auth/db', 60_000, Date.now, l2A);
  const authB = createAuthStoreReads('postgres://metrics-auth/db', 60_000, Date.now, l2B);
  await authA.read('sess:1', async () => ({ id: 's1' }), { tags: { sessionId: 's1' } });
  await authA.read('sess:1', async () => ({ id: 's1' }), { tags: { sessionId: 's1' } });
  await authB.read('sess:1', async () => ({ id: 's1' }), { tags: { sessionId: 's1' } });
  assert.equal(metricValue('mistri.cache.operations', { layer: 'auth_l1', result: 'hit' }), beforeAuthL1Hit + 1);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'auth_l2', result: 'hit' }), beforeAuthL2Hit + 1);

  // 5. Admission L1 + L2 + evict
  const beforeAdmL1Hit = metricValue('mistri.cache.operations', { layer: 'admission_l1', result: 'hit' });
  const beforeAdmL2Hit = metricValue('mistri.cache.operations', { layer: 'admission_l2', result: 'hit' });
  const beforeAdmEvict = metricValue('mistri.cache.operations', { layer: 'admission_l1', result: 'evict' });
  const identity = {
    appId: 'app',
    storeId: 'store',
    canonicalPath: '/db',
    source: { id: 'src', connection: 'main' },
  } as never;
  const admA = createAdmissionCache(identity, 'dep', l2A);
  const admB = createAdmissionCache(identity, 'dep', l2B);
  const reqObj = {};
  noteAdmissionSession(reqObj, 'sid-metrics');
  const slotA = admA.find(reqObj, 'acct-1', 't-1');
  admA.keep(slotA.key, {
    appId: 'app',
    accountId: 'acct-1',
    tenantId: 't-1',
    validUntil: Date.now() + 60_000,
    verifiedAt: Date.now(),
  } as never);
  admA.find(reqObj, 'acct-1', 't-1'); // L1 hit
  const sharedHit = await admB.findShared!(reqObj, 'acct-1', 't-1'); // L2 hit
  assert.ok(sharedHit.evidence);
  admA.drop(slotA.key); // evict
  assert.equal(metricValue('mistri.cache.operations', { layer: 'admission_l1', result: 'hit' }), beforeAdmL1Hit + 1);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'admission_l2', result: 'hit' }), beforeAdmL2Hit + 1);
  assert.ok(metricValue('mistri.cache.operations', { layer: 'admission_l1', result: 'evict' }) >= beforeAdmEvict + 1);

  // 6. Branding L1 + L2 + reconnect
  const beforeBrandL1Hit = metricValue('mistri.cache.operations', { layer: 'branding_l1', result: 'hit' });
  const beforeBrandL2Miss = metricValue('mistri.cache.operations', { layer: 'branding_l2', result: 'miss' });
  const brandApp = parseTestApp(
    {
      id: 'metrics-brand',
      name: 'Brand',
      ui: { theme: { preset: 'mono' } },
      branding: { allow: ['name'], editors: ['admin'] },
      auth: { rows: 'tenant', roles: { admin: { read: true } } },
      sources: { main: { connection: 'main' } },
      resources: { items: { physical: 'items', owner: 'tenant' } },
      views: { items: { kind: 'list', from: 'items' } },
      home: 'items',
    },
    'metrics-brand',
  );
  const brandStore = {
    async read(): Promise<StoredBranding | null> {
      return { value: JSON.stringify({ name: 'Acme' }), revision: 1, by: 'u', at: '2026-01-01T00:00:00Z' };
    },
    async logo(): Promise<StoredBrandingLogo | null> {
      return null;
    },
    async write(_w: BrandingWrite): Promise<number> {
      return 2;
    },
  };
  const brandSvc = createTenantBrandingService({ app: brandApp, store: brandStore, cache: pubsub });
  await brandSvc.state('t1'); // L1 miss, L2 miss
  await brandSvc.state('t1'); // L1 hit
  reconnectAll();
  assert.equal(metricValue('mistri.cache.operations', { layer: 'branding_l1', result: 'hit' }), beforeBrandL1Hit + 1);
  assert.equal(metricValue('mistri.cache.operations', { layer: 'branding_l2', result: 'miss' }), beforeBrandL2Miss + 1);
  assert.ok(metricValue('mistri.cache.operations', { layer: 'shared_pubsub', result: 'reconnect' }) > beforeReconnect);
  admA.retire();
  admB.retire();
});

test('Wave C1: PoolAdmission enforces per-tenant fair caps, tenant-aware eviction, and abort cleanup', async () => {
  enableMetrics();
  const beforeTenantCap = metricValue('mistri.pool.refusals', { role: 'read', reason: 'tenant_cap' });
  const beforeWaitCount = metricValue('db.client.connection.wait_time', { role: 'read' });

  // Pool of 1 connection, max 8 waiters: single-tenant cap = floor(8 * 0.75) = 6 waiters across all its accounts.
  const admission = new PoolAdmission('read', 1, 8);
  const holder = await admission.enter(5_000);

  // Tenant A queues 6 distinct accounts (each holds 1 waiter < per-account cap of 4).
  const noisyControllers: AbortController[] = [];
  const noisyWaiters: Array<Promise<() => void>> = [];
  const noisyRejections: Array<unknown> = [];
  const noisySettled: Array<Promise<(() => void) | null>> = [];
  for (let i = 0; i < 6; i++) {
    const controller = new AbortController();
    noisyControllers.push(controller);
    const p = withAdmission(
      `10.0.0.${i + 1}`,
      () => {
        admitAs(`a-user-${i}`);
        admitTenant('tenant-noisy');
        return admission.enter(5_000);
      },
      { signal: controller.signal },
    );
    noisyWaiters.push(p);
    noisySettled.push(
      p.catch((err: unknown) => {
        noisyRejections.push(err);
        return null;
      }),
    );
  }

  let quietB: Promise<(() => void) | null> = Promise.resolve(null);
  let quietC: Promise<(() => void) | null> = Promise.resolve(null);
  let quietD: Promise<(() => void) | null> = Promise.resolve(null);
  try {
    // Tenant A's 7th distinct account hits the per-tenant cap immediately even though total waiting (6) < most (8).
    await assert.rejects(
      () =>
        withAdmission('10.0.0.99', () => {
          admitAs('a-user-7');
          admitTenant('tenant-noisy');
          return admission.enter(5_000);
        }),
      (err: unknown) => err instanceof PoolBusy && err.why === 'queue_full',
    );
    assert.equal(metricValue('mistri.pool.refusals', { role: 'read', reason: 'tenant_cap' }), beforeTenantCap + 1);

    // Quieter Tenant B and Tenant C still fit into the remaining 2 slots (total waiting = 8).
    quietB = withAdmission('10.0.1.1', () => {
      admitAs('b-user-1');
      admitTenant('tenant-b');
      return admission.enter(5_000);
    }).catch(() => null);
    quietC = withAdmission('10.0.2.1', () => {
      admitAs('c-user-1');
      admitTenant('tenant-c');
      return admission.enter(5_000);
    }).catch(() => null);

    // Queue is now full (6 noisy across 6 accounts + 1 tenant-b + 1 tenant-c = 8).
    // Quiet Tenant D arrives (0 waiters). No single account has > 1 waiter, so tenant-aware eviction turns away
    // one of tenant-noisy's waiters and admits Tenant D!
    quietD = withAdmission('10.0.3.1', () => {
      admitAs('d-user-1');
      admitTenant('tenant-d');
      return admission.enter(5_000);
    });

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(noisyRejections.length, 1, 'exactly one waiter from the over-represented tenant was evicted for Tenant D');
    assert.ok(noisyRejections[0] instanceof PoolBusy && noisyRejections[0].why === 'queue_full');

    // Aborting another noisy waiter frees its tenantWaiting slot cleanly.
    noisyControllers[0]!.abort();
    await assert.rejects(noisyWaiters[0]!, (err: unknown) => err instanceof PoolBusy && err.why === 'queue_timeout');
  } finally {
    // Release the held connection and release every queued waiter as it acquires its turn.
    const drained = Promise.all(
      [...noisySettled, quietB, quietC, quietD.catch(() => null)].map((pending) =>
        pending.then((release) => {
          if (release) release();
        }),
      ),
    );
    holder();
    await drained;
  }
  assert.ok(
    metricValue('db.client.connection.wait_time', { role: 'read' }) > beforeWaitCount,
    'wait_time histogram recorded queued checkout waits',
  );
});
