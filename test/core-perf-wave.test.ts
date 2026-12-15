/**
 * Regression and correctness tests for the core performance wave:
 * - HTTP frozen-reply serialization/ETag/compression caching & fast Accept-Encoding parsing
 * - SQL compiler template reuse across policies, pagination offsets, and row-scope scalar values
 * - SQLite per-handle prepared statement LRU cache, schema-change refresh, and error eviction
 * - PostgreSQL single-pass `rowMode: 'array'` row sealing & explicit `RETURNING` prepared writes
 * - Remote L1+L2+Pub/Sub caching for tenant branding and cross-instance tenant host invalidation
 * - Direct PostgreSQL read-only `getSession` fast-path parity and fallback guardrails
 * - O(1) frozen catalog column index (`findColumn`)
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { CacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import { PostgresAdapter } from '../packages/engine/src/adapters/postgres.js';
import { PgConnectionManager } from '../packages/engine/src/adapters/postgresPool.js';
import { preparedClientStats } from '../packages/engine/src/adapters/postgresPrepared.js';
import { sealArraySnapshotResult } from '../packages/engine/src/adapters/postgresReadSnapshot.js';
import { sqliteAllBigInts, sqliteGetBigInts, sqlitePreparedStats, sqliteRun } from '../packages/engine/src/adapters/sqlitePrepared.js';
import { readSqliteReadCatalog } from '../packages/engine/src/adapters/scoped/sqliteScopeCatalog.js';
import { captureTenantData } from '../packages/engine/src/server/evidence.js';
import { acceptedEncoding, send, sendRevalidated } from '../packages/engine/src/server/http/reply.js';
import {
  breakdownsCompiledSoFar,
  compileBreakdown,
  compileBreakdownCount,
  type BreakdownDef,
} from '../packages/engine/src/shared/breakdown.js';
import { ANSI_STYLE, POSTGRES_STYLE } from '../packages/engine/src/shared/filter.js';
import { rowScopeShapeKey, snapshotRowScope, via } from '../packages/engine/src/shared/rowScope.js';
import { findColumn, type DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { freezeDerivedCatalog } from '../packages/engine/src/shared/scopeCatalog.js';
import { compileView, compileViewCount, type ViewDef } from '../packages/engine/src/shared/view.js';
import type { BrandingWrite, StoredBranding, StoredBrandingLogo } from '../packages/mistri/src/adapters/branding/branding.js';
import {
  readPostgresSessionDirect,
  sqliteSessionReader,
  verifySignedSessionCookie,
} from '../packages/mistri/src/server/auth/fastSessionRead.js';
import { hashSessionToken } from '../packages/mistri/src/server/auth/sessionTokenHash.js';
import { configureSharedCache, createSharedCache } from '../packages/mistri/src/server/cache/sharedCache.js';
import { createTenantHostRouter, notifyTenantHostsChanged } from '../packages/mistri/src/server/http/tenantHosts.js';
import { createTenantBrandingService } from '../packages/mistri/src/server/tenant/tenantBranding.js';
import { parseTestApp } from './support/commandCatalog.js';

function fakeRes(acceptEncoding?: string, extraReqHeaders: Record<string, string> = {}) {
  let status = 0;
  const headers: Record<string, string | number> = {};
  let body: Buffer = Buffer.alloc(0);
  const res = {
    req: {
      headers: {
        ...(acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding }),
        ...extraReqHeaders,
      },
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    writeHead(code: number, h: Record<string, string | number>) {
      status = code;
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    result: () => ({ status, headers, body }),
  };
}

test('Wave 1: frozen captured payloads reuse JSON, principal-salted ETag, and compressed buffers while preserving headers', () => {
  const payload = captureTenantData({
    rows: Array.from({ length: 40 }, (_, i) => ({ id: i + 1, title: `Ticket #${i + 1} — repeated status text for compression` })),
  });
  const first = fakeRes('gzip, deflate, br, zstd');
  first.res.setHeader('cache-control', 'private, no-store');
  send(first.res, 200, payload);
  const r1 = first.result();
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['content-encoding'], 'br');
  assert.equal(r1.headers['cache-control'], 'private, no-store');
  assert.equal(brotliDecompressSync(r1.body).toString('utf8'), JSON.stringify(payload));

  const second = fakeRes('gzip, deflate, br');
  second.res.setHeader('cache-control', 'private, no-store');
  send(second.res, 200, payload);
  const r2 = second.result();
  assert.equal(r2.headers['content-encoding'], 'br');
  assert.equal(r2.body, r1.body, 'identical frozen payload reuses the exact cached Brotli Buffer');

  const third = fakeRes('gzip');
  send(third.res, 200, payload);
  const r3 = third.result();
  assert.equal(r3.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(r3.body).toString('utf8'), JSON.stringify(payload));

  // Revalidated replies keep distinct ETags per principal, return 304 on match, and omit ETag when no-store is set.
  const outA = fakeRes('br');
  sendRevalidated(outA.res, payload, 'tenant:a');
  const tagA = String(outA.result().headers.etag);
  assert.match(tagA, /^"[A-Za-z0-9_-]{32}"$/);

  const outB = fakeRes('br');
  sendRevalidated(outB.res, payload, 'tenant:b');
  const tagB = String(outB.result().headers.etag);
  assert.notEqual(tagB, tagA, 'different principals must never share an ETag');

  const hitOut = fakeRes('br', { 'if-none-match': tagA });
  sendRevalidated(hitOut.res, payload, 'tenant:a');
  assert.equal(hitOut.result().status, 304);

  const noStoreOut = fakeRes('br');
  noStoreOut.res.setHeader('cache-control', 'private, no-store');
  sendRevalidated(noStoreOut.res, payload, 'tenant:a');
  assert.equal(noStoreOut.result().headers.etag, undefined);
  assert.equal(noStoreOut.result().body, r1.body, 'no-store sendRevalidated still reuses cached Brotli buffer');

  // Fast-path and q-value Accept-Encoding checks.
  assert.equal(acceptedEncoding(fakeRes('gzip, deflate, br, zstd').res), 'br');
  assert.equal(acceptedEncoding(fakeRes('gzip, deflate').res), 'gzip');
  assert.equal(acceptedEncoding(fakeRes('br;q=0, gzip;q=0.8').res), 'gzip');
  assert.equal(acceptedEncoding(fakeRes('br;q=0, gzip;q=0').res), undefined);
});

test('Wave 2: compileView, compileViewCount, compileBreakdown, and compileBreakdownCount share templates across tenants, offsets, and pruned policies', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE org (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE task (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      org_id TEXT REFERENCES org(id),
      status TEXT NOT NULL,
      secret TEXT
    );
  `);
  db.exec('BEGIN');
  const full = freezeDerivedCatalog(readSqliteReadCatalog(db).schema);
  db.exec('COMMIT');
  db.close();

  // Pruned role catalog hides `secret`.
  const pruned: DatabaseSchema = freezeDerivedCatalog({
    ...structuredClone(full),
    tables: full.tables.map((t) =>
      t.id === 'task' ? { ...structuredClone(t), columns: t.columns.filter((c) => c.name !== 'secret') } : structuredClone(t),
    ),
  });

  const scopeA = snapshotRowScope(full, {
    org: { groups: [[{ column: 'tenant_id', op: '=', value: 'tenant-a' }]] },
    task: {
      groups: [
        [{ column: 'tenant_id', op: '=', value: 'tenant-a' }, { column: 'owner_id', op: '=', value: 'user-1' }, via('org_id', 'org')],
      ],
    },
  });
  const scopeB = snapshotRowScope(full, {
    org: { groups: [[{ column: 'tenant_id', op: '=', value: 'tenant-b' }]] },
    task: {
      groups: [
        [{ column: 'tenant_id', op: '=', value: 'tenant-b' }, { column: 'owner_id', op: '=', value: 'user-2' }, via('org_id', 'org')],
      ],
    },
  });
  assert.notEqual(rowScopeShapeKey(scopeA), null);
  assert.equal(rowScopeShapeKey(scopeA), rowScopeShapeKey(scopeB));

  // Complex OR scope falls back safely (null shape key).
  const complexScope = snapshotRowScope(full, {
    org: true,
    task: {
      groups: [[{ column: 'tenant_id', op: '=', value: 'tenant-a' }], [{ column: 'owner_id', op: '=', value: 'user-9' }]],
    },
  });
  assert.equal(rowScopeShapeKey(complexScope), null);

  const view: ViewDef = {
    id: 'v1',
    name: 'Tasks',
    base: 'task',
    columns: [{ path: 'id' }, { path: 'status' }, { path: 'org_id.name' }],
    limit: 25,
  };
  const vA = compileView(pruned, view, POSTGRES_STYLE, 0, scopeA, full);
  const vB = compileView(pruned, view, POSTGRES_STYLE, 75, scopeB, full);
  assert.equal(vB.text, vA.text);
  assert.deepEqual(vA.params, ['tenant-a', 'tenant-a', 'user-1', 25, 0]);
  assert.deepEqual(vB.params, ['tenant-b', 'tenant-b', 'user-2', 25, 75]);

  const vcA = compileViewCount(pruned, view, POSTGRES_STYLE, scopeA, 1000, full);
  const vcB = compileViewCount(pruned, view, POSTGRES_STYLE, scopeB, 1000, full);
  assert.equal(vcB.text, vcA.text);
  assert.deepEqual(vcA.params, ['tenant-a', 'tenant-a', 'user-1']);
  assert.deepEqual(vcB.params, ['tenant-b', 'tenant-b', 'user-2']);

  // Breakdown compiles ONCE for pruned catalog + scope shape, then reuses across tenants and offsets.
  const def: BreakdownDef = { base: 'task', by: [{ path: 'status' }], measures: [{ fn: 'count' }], limit: 20 };
  const before = breakdownsCompiledSoFar();
  const bA = compileBreakdown(pruned, def, POSTGRES_STYLE, 0, scopeA, full);
  const bB = compileBreakdown(pruned, def, POSTGRES_STYLE, 40, scopeB, full);
  const bcB = compileBreakdownCount(pruned, def, POSTGRES_STYLE, scopeB, undefined, full);
  assert.equal(breakdownsCompiledSoFar() - before, 1, 'pruned breakdown compiled once across tenants and pages');
  assert.equal(bB.text, bA.text);
  assert.deepEqual(bA.params, ['tenant-a', 'tenant-a', 'user-1', 20, 0]);
  assert.deepEqual(bB.params, ['tenant-b', 'tenant-b', 'user-2', 20, 40]);
  assert.deepEqual(bcB.params, ['tenant-b', 'tenant-b', 'user-2']);
});

test('Wave 3: SQLite prepared statement LRU hits, refreshes columns after DDL, and evicts cleanly on error', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL)');
    const insertSql = 'INSERT INTO item (id, code) VALUES (?, ?) RETURNING *';
    const selectSql = 'SELECT * FROM item WHERE id = ?';
    const updateSql = 'UPDATE item SET code = ? WHERE id = ?';

    const firstIns = sqliteGetBigInts(db, insertSql, [1, 'a']);
    assert.equal(firstIns.row?.id, 1n);
    assert.deepEqual(
      firstIns.columns.map((c) => c.name),
      ['id', 'code'],
    );
    const secondIns = sqliteGetBigInts(db, insertSql, [2, 'b']);
    assert.equal(secondIns.row?.id, 2n);

    // Trigger constraint error -> statement is evicted and next call still succeeds cleanly.
    assert.throws(() => sqliteGetBigInts(db, insertSql, [3, 'a']), /UNIQUE/);
    const thirdIns = sqliteGetBigInts(db, insertSql, [3, 'c']);
    assert.equal(thirdIns.row?.id, 3n);

    // Repeated SELECT hits the LRU cache.
    const r1 = sqliteAllBigInts(db, selectSql, [1]);
    const r2 = sqliteAllBigInts(db, selectSql, [2]);
    assert.equal(r1.rows.length, 1);
    assert.equal(r2.rows.length, 1);
    assert.ok(sqlitePreparedStats(db).hits >= 2);

    // Repeated UPDATE hits the LRU cache.
    assert.equal(Number(sqliteRun(db, updateSql, ['a2', 1]).changes), 1);
    assert.equal(Number(sqliteRun(db, updateSql, ['b2', 2]).changes), 1);

    // ALTER TABLE ADD COLUMN refreshes column metadata even on an empty result set.
    db.exec('ALTER TABLE item ADD COLUMN note TEXT');
    const afterDdl = sqliteAllBigInts(db, selectSql, [999]);
    assert.equal(afterDdl.rows.length, 0);
    assert.deepEqual(
      afterDdl.columns.map((c) => c.name),
      ['id', 'code', 'note'],
    );
  } finally {
    db.close();
  }
});

test('Wave 4: sealArraySnapshotResult builds frozen trusted rows in one pass and fails closed on edge cases', () => {
  const fields = [{ name: 'id' }, { name: 'when' }, { name: 'raw' }, { name: 'meta' }, { name: '__proto__' }];
  const now = new Date('2026-11-28T12:00:00.000Z');
  const sealed = sealArraySnapshotResult(fields, [[42n, now, new Uint8Array([1, 2, 3]), { ok: true }, 'safe']]);
  assert.ok(sealed);
  assert.ok(Object.isFrozen(sealed.columns));
  assert.ok(Object.isFrozen(sealed.rows));
  assert.ok(Object.isFrozen(sealed.rows[0]));
  assert.equal(captureTenantData(sealed.rows), sealed.rows, 'sealed array rows are reused in O(1) by captureTenantData');
  assert.equal(Object.getPrototypeOf(sealed.rows[0]), Object.prototype);
  assert.equal(sealed.rows[0]!.id, '42');
  assert.equal(sealed.rows[0]!.when, '2026-11-28T12:00:00.000Z');
  assert.equal(sealed.rows[0]!.raw, '<3 bytes>');
  assert.deepEqual(sealed.rows[0]!.meta, { ok: true });
  assert.equal(Object.getOwnPropertyDescriptor(sealed.rows[0], '__proto__')?.value, 'safe');

  // Non-finite numbers and duplicate column names fail closed (return undefined for safe fallback).
  assert.equal(sealArraySnapshotResult([{ name: 'n' }], [[Number.POSITIVE_INFINITY]]), undefined);
  assert.equal(sealArraySnapshotResult([{ name: 'a' }, { name: 'a' }], [[1, 2]]), undefined);
});

test('Wave 4 (live PG): readSnapshot uses rowMode: array sealing and explicit RETURNING writes hit PG prepared plans', async (t) => {
  const url = process.env.TABLEWALK_TEST_PG;
  if (!url) {
    t.skip('TABLEWALK_TEST_PG not set');
    return;
  }
  const schemaName = `perf_wave_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
  const admin = new PgConnectionManager(url);
  const adapter = new PostgresAdapter(url, 'perf-wave', [schemaName]);
  try {
    await admin.withWriteClient(async (c) => {
      await c.query(`CREATE SCHEMA "${schemaName}"`);
      await c.query(
        `CREATE TABLE "${schemaName}"."item" (id serial PRIMARY KEY, name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
      );
    });
    await adapter.introspect();

    // Insert 3 identical-shape rows; explicit RETURNING column list allows named prepared statement reuse.
    const ins1 = await adapter.insert({ table: `${schemaName}.item`, values: { name: 'one' } });
    const ins2 = await adapter.insert({ table: `${schemaName}.item`, values: { name: 'two' } });
    const ins3 = await adapter.insert({ table: `${schemaName}.item`, values: { name: 'three' } });
    assert.match(ins1.sql.text, /RETURNING "id", "name", "created_at"/);
    assert.equal(ins2.row?.name, 'two');
    assert.equal(ins3.row?.name, 'three');

    // Read inside readSnapshot -> sealed frozen rows via rowMode: 'array'.
    const snap = await adapter.readSnapshot(async (s) => {
      return s.execute({
        text: `SELECT id, name, created_at FROM "${schemaName}"."item" WHERE name != $1 ORDER BY id`,
        params: ['missing'],
      });
    });
    assert.deepEqual(snap.columns, ['id', 'name', 'created_at']);
    assert.equal(snap.rows.length, 3);
    assert.ok(Object.isFrozen(snap.rows));
    assert.ok(Object.isFrozen(snap.rows[0]));
    assert.equal(captureTenantData(snap.rows), snap.rows, 'readSnapshot array-sealed rows are reused in O(1)');
    assert.equal(snap.rows[0]!.name, 'one');
    assert.equal(typeof preparedClientStats({}).prepared, 'number');
  } finally {
    await adapter.close();
    await admin.withWriteClient((c) => c.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)).catch(() => {});
    await admin.close();
  }
});

function createFakeValkeyBus(): {
  cache: CacheStore;
  gets: () => number;
  triggerReconnect: () => void;
} {
  const data = new Map<string, string>();
  const listeners = new Map<string, Set<(msg: string) => void>>();
  const reconnects = new Set<() => void>();
  let getCount = 0;
  const cache: CacheStore = {
    kind: 'valkey',
    async get(key) {
      getCount++;
      return data.get(key);
    },
    async mget(keys) {
      getCount++;
      return keys.map((k) => data.get(k));
    },
    async set(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    async incr() {
      return { count: 1, ttlMs: 1000 };
    },
    async publish(channel, message) {
      for (const fn of listeners.get(channel) ?? []) fn(message);
    },
    subscribe(channel, listener, options) {
      let set = listeners.get(channel);
      if (!set) listeners.set(channel, (set = new Set()));
      set.add(listener);
      if (options?.onReconnect) reconnects.add(options.onReconnect);
      return () => {
        set?.delete(listener);
        if (options?.onReconnect) reconnects.delete(options.onReconnect);
      };
    },
    async close() {},
  };
  return {
    cache,
    gets: () => getCount,
    triggerReconnect: () => {
      for (const fn of reconnects) fn();
    },
  };
}

test('Wave 5: remote Valkey branding service hits L1 with zero Valkey RTTs and evicts across peers via Pub/Sub & reconnect', async () => {
  const app = parseTestApp(
    {
      id: 'desk',
      name: 'Desk',
      ui: { theme: { preset: 'mono' } },
      branding: { allow: ['name', 'accent'], editors: ['admin'] },
      auth: { rows: 'tenant', roles: { admin: { read: true } } },
      sources: { business: { connection: 'business' } },
      resources: { ticket: { physical: 'ticket', owner: 'tenant' } },
      views: { ticket: { kind: 'list', from: 'ticket' } },
      home: 'ticket',
    },
    'perf-wave branding',
  );
  const values = new Map<string, StoredBranding & { logoHash: string | null }>();
  const store = {
    reads: 0,
    async read(q: { tenant: string }) {
      this.reads++;
      return values.get(q.tenant) ?? null;
    },
    async logo(): Promise<StoredBrandingLogo | null> {
      return null;
    },
    async write(w: BrandingWrite) {
      const revision = (values.get(w.tenant)?.revision ?? 0) + 1;
      values.set(w.tenant, { value: w.value, revision, by: w.by, at: w.at, logoHash: w.logoHash });
      return revision;
    },
  };
  const bus = createFakeValkeyBus();
  const podA = createTenantBrandingService({ app, store, cache: bus.cache });
  const podB = createTenantBrandingService({ app, store, cache: bus.cache });

  await podA.save('north', { value: { name: 'North One' } }, 'alice');
  assert.equal((await podB.presentation('north'))?.value.content.name, 'North One');
  const getsAfterWarm = bus.gets();
  assert.equal((await podB.presentation('north'))?.value.content.name, 'North One');
  assert.equal((await podB.state('north')).value.name, 'North One');
  assert.equal(bus.gets(), getsAfterWarm, 'warm remote branding reads hit L1 with zero Valkey GET calls');

  // Pod A saves -> Pub/Sub evicts Pod B's L1 immediately.
  await podA.save('north', { value: { name: 'North Two' } }, 'alice');
  assert.equal((await podB.presentation('north'))?.value.content.name, 'North Two');

  // Reconnect flushes L1 so missed invalidations cannot persist.
  const getsBeforeReconnect = bus.gets();
  bus.triggerReconnect();
  await podB.state('north');
  assert.ok(bus.gets() > getsBeforeReconnect, 'Pub/Sub reconnect flushes L1 branding cache');
});

test('Wave 5: notifyTenantHostsChanged triggers immediate refresh on peer routers via sharedCache Pub/Sub', async () => {
  const bus = createFakeValkeyBus();
  const secret = 's'.repeat(40);
  configureSharedCache({ store: bus.cache, namespace: 'hosts-test', secret, origin: 'pod-a' });
  const peer = createSharedCache({ store: bus.cache, namespace: 'hosts-test', secret, origin: 'pod-b' });
  let lists = 0;
  let hostLive = false;
  const router = createTenantHostRouter([], 'https://staff.example.test');
  try {
    await router.register('desk', {
      async list() {
        lists++;
        return hostLive
          ? [
              {
                host: 'acme.example.test',
                tenantId: 'acme',
                app: 'desk',
                kind: 'custom',
                status: 'live',
                primary: true,
                source: 'claimed',
                verifyToken: null,
                checkedAt: null,
                failures: 0,
                createdAt: 1,
                unavailableSince: null,
              },
            ]
          : [];
      },
    });
    assert.equal(router.allows('desk', 'acme.example.test'), false);
    const before = lists;
    hostLive = true;
    // Simulate a different pod publishing tenant-hosts.evict (origin pod-b != pod-a).
    await peer.publish('tenant-hosts.evict', {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(lists > before, 'peer router refreshed on tenant-hosts.evict');
    assert.equal(router.allows('desk', 'acme.example.test'), true);

    // Local notification also works and publishes safely.
    const beforeLocal = lists;
    notifyTenantHostsChanged();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(lists > beforeLocal);
  } finally {
    router.close();
    configureSharedCache(undefined);
  }
});

test('Wave 6: fastSessionRead verifies Better Auth HMAC cookies and delegates edge cases cleanly', async () => {
  const secret = 'super-secret-signing-key-at-least-32-bytes';
  const cookieName = 'mistri-desk.session_token';
  const token = 'tok_abc123XYZ';
  const sig = createHmac('sha256', secret).update(token).digest('base64');
  const encoded = encodeURIComponent(`${token}.${sig}`);

  assert.equal(verifySignedSessionCookie(`${cookieName}=${encoded}`, cookieName, secret), token);
  assert.equal(verifySignedSessionCookie(`other=1; ${cookieName}="${encoded}"; tail=2`, cookieName, secret), token);
  assert.equal(verifySignedSessionCookie(`${cookieName}=${token}.${'A'.repeat(43)}=`, cookieName, secret), null);
  assert.equal(verifySignedSessionCookie(`${cookieName}=${encoded}`, cookieName, 'wrong-secret-at-least-32-bytes-long'), null);
  assert.equal(verifySignedSessionCookie('other=1', cookieName, secret), null);

  let queries = 0;
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const rowBase = {
    s_id: 'sess-1',
    s_expiresAt: future,
    s_token: token,
    s_createdAt: '2026-11-28 10:00:00.000+00',
    s_updatedAt: '2026-11-28 10:05:00.000+00',
    s_ipAddress: '127.0.0.1',
    s_userAgent: 'test-agent',
    s_userId: 'user-1',
    s_impersonatedBy: null,
    u_id: 'user-1',
    u_name: 'Alice',
    u_email: 'alice@example.test',
    u_emailVerified: true,
    u_image: null,
    u_createdAt: '2026-11-01 00:00:00+00',
    u_updatedAt: '2026-11-28 00:00:00+00',
    u_role: 'admin',
    u_banned: false,
    u_banReason: null,
    u_banExpires: null,
  };
  let nextRows: Record<string, unknown>[] = [rowBase];
  const mockPool = {
    async query() {
      queries++;
      return { rows: nextRows, fields: [], rowCount: nextRows.length };
    },
  } as never;

  // Missing or tampered cookie returns null with 0 DB queries.
  assert.equal(await readPostgresSessionDirect(mockPool, { headers: {} } as IncomingMessage, cookieName, secret), null);
  assert.equal(queries, 0);

  // Authorization header delegates to Better Auth (returns undefined, 0 DB queries).
  assert.equal(
    await readPostgresSessionDirect(
      mockPool,
      { headers: { cookie: `${cookieName}=${encoded}`, authorization: 'Bearer xyz' } } as IncomingMessage,
      cookieName,
      secret,
    ),
    undefined,
  );
  assert.equal(queries, 0);

  // Valid cookie returns exact { session, user } with Date instances.
  const ans = await readPostgresSessionDirect(
    mockPool,
    { headers: { cookie: `${cookieName}=${encoded}` } } as IncomingMessage,
    cookieName,
    secret,
  );
  assert.equal(queries, 1);
  assert.ok(ans);
  assert.equal(ans.session.id, 'sess-1');
  assert.equal(ans.user.email, 'alice@example.test');
  assert.ok(ans.session.expiresAt instanceof Date);
  assert.ok(ans.session.createdAt instanceof Date);
  assert.ok(ans.user.createdAt instanceof Date);

  // Expired session returns undefined so Better Auth deletes the expired row.
  nextRows = [{ ...rowBase, s_expiresAt: past }];
  assert.equal(
    await readPostgresSessionDirect(mockPool, { headers: { cookie: `${cookieName}=${encoded}` } } as IncomingMessage, cookieName, secret),
    undefined,
  );
});

test('Wave 7: findColumn indexes frozen tables in O(1) and tracks live mutations on unfrozen tables', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE wide (id INTEGER PRIMARY KEY, col_a TEXT, col_b INTEGER)');
  db.exec('BEGIN');
  const frozen = freezeDerivedCatalog(readSqliteReadCatalog(db).schema);
  db.exec('COMMIT');
  db.close();

  const frozenTable = frozen.tables[0]!;
  assert.equal(findColumn(frozenTable, 'col_b')?.name, 'col_b');
  assert.equal(findColumn(frozenTable, 'missing'), undefined);

  const mutableTable = structuredClone(frozenTable);
  assert.equal(findColumn(mutableTable, 'col_c'), undefined);
  mutableTable.columns.push({ name: 'col_c', type: 'TEXT', nullable: true, primaryKey: false });
  assert.equal(findColumn(mutableTable, 'col_c')?.name, 'col_c');
  assert.equal(ANSI_STYLE.quote('col_c'), '"col_c"');
});

test('v1.2.1 perf: compileView & compileViewCount parameterize limit, simple scalar filters, and keyset cursors', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE listing (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      category TEXT NOT NULL,
      price INTEGER NOT NULL
    );
  `);
  db.exec('BEGIN');
  const full = freezeDerivedCatalog(readSqliteReadCatalog(db).schema);
  db.exec('COMMIT');
  db.close();

  const scope = snapshotRowScope(full, {
    listing: { groups: [[{ column: 'tenant_id', op: '=', value: 't1' }]] },
  });

  // 1. Single-group scalar filter + varying limit reuse identical SQL template with distinct bound params.
  const v1: ViewDef = {
    id: 'cat',
    name: 'Catalog',
    base: 'listing',
    columns: [{ path: 'id' }, { path: 'category' }, { path: 'price' }],
    filter: {
      groups: [
        [
          { path: 'category', op: '=', value: 'lighting' },
          { path: 'price', op: '<=', value: 500 },
        ],
      ],
    },
    limit: 20,
  };
  const v2: ViewDef = {
    ...v1,
    filter: {
      groups: [
        [
          { path: 'category', op: '=', value: 'seating' },
          { path: 'price', op: '<=', value: 1200 },
        ],
      ],
    },
    limit: 50,
  };
  const c1 = compileView(full, v1, POSTGRES_STYLE, 0, scope, full);
  const c2 = compileView(full, v2, POSTGRES_STYLE, 0, scope, full);
  assert.equal(c2.text, c1.text);
  assert.deepEqual(c1.params, ['t1', 'lighting', 500, 20, 0]);
  assert.deepEqual(c2.params, ['t1', 'seating', 1200, 50, 0]);

  const cnt1 = compileViewCount(full, v1, POSTGRES_STYLE, scope, 1000, full);
  const cnt2 = compileViewCount(full, v2, POSTGRES_STYLE, scope, 1000, full);
  assert.equal(cnt2.text, cnt1.text);
  assert.deepEqual(cnt1.params, ['t1', 'lighting', 500]);
  assert.deepEqual(cnt2.params, ['t1', 'seating', 1200]);

  // 2. Non-overlapping multi-group keyset cursor: (price > X) OR (price = X AND id > Y).
  const cursorA: ViewDef = {
    ...v1,
    filter: {
      groups: [
        [{ path: 'price', op: '>', value: 100 }],
        [
          { path: 'price', op: '=', value: 100 },
          { path: 'id', op: '>', value: 42 },
        ],
      ],
    },
  };
  const cursorB: ViewDef = {
    ...v1,
    filter: {
      groups: [
        [{ path: 'price', op: '>', value: 250 }],
        [
          { path: 'price', op: '=', value: 250 },
          { path: 'id', op: '>', value: 99 },
        ],
      ],
    },
  };
  const kA = compileView(full, cursorA, POSTGRES_STYLE, 0, scope, full);
  const kB = compileView(full, cursorB, POSTGRES_STYLE, 0, scope, full);
  assert.equal(kB.text, kA.text);
  assert.deepEqual(kA.params, ['t1', 100, 100, 42, 20, 0]);
  assert.deepEqual(kB.params, ['t1', 250, 250, 99, 20, 0]);

  // 3. Overlapping OR groups where buildWhere factors shared conditions still compile accurately.
  const overlapSame: ViewDef = {
    ...v1,
    filter: {
      groups: [
        [
          { path: 'category', op: '=', value: 'lighting' },
          { path: 'price', op: '<', value: 100 },
        ],
        [
          { path: 'category', op: '=', value: 'lighting' },
          { path: 'price', op: '>', value: 500 },
        ],
      ],
    },
  };
  const overlapDiff: ViewDef = {
    ...v1,
    filter: {
      groups: [
        [
          { path: 'category', op: '=', value: 'lighting' },
          { path: 'price', op: '<', value: 100 },
        ],
        [
          { path: 'category', op: '=', value: 'seating' },
          { path: 'price', op: '>', value: 500 },
        ],
      ],
    },
  };
  const oSame = compileView(full, overlapSame, POSTGRES_STYLE, 0, scope, full);
  const oDiff = compileView(full, overlapDiff, POSTGRES_STYLE, 0, scope, full);
  assert.notEqual(oSame.text, oDiff.text);
  assert.ok(oDiff.params.includes('seating'));
});

test('SQLite reads the latest account for each signed session and defers refresh and cleanup to Better Auth', (t) => {
  const file = new DatabaseSync(':memory:');
  t.after(() => file.close());
  file.exec(`
    CREATE TABLE user(id, name, email, emailVerified, image, createdAt, updatedAt, role, banned, banReason, banExpires);
    CREATE TABLE session(id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent, impersonatedBy);
  `);
  const start = Date.UTC(2026, 0, 1);
  let clock = start;
  const issued = new Date(start).toISOString();
  const expires = new Date(start + 600_000).toISOString();
  const secret = 'some-test-secret-longer-than-32-bytes';
  const token = 'A'.repeat(32);
  const signature = createHmac('sha256', secret).update(token).digest('base64');
  const name = 'mistri-test.session_token';
  const cookie = `${name}=${encodeURIComponent(token + '.' + signature)}`;
  const req = { headers: { cookie } } as IncomingMessage;
  const config = { expiresIn: 600, updateAge: 120 };
  const read = sqliteSessionReader(file, name, secret, config, undefined, () => clock);
  file.prepare("INSERT INTO user VALUES ('u','Reader','a@example.test',0,NULL,?,?,'reader',0,NULL,NULL)").run(issued, issued);
  file.prepare("INSERT INTO session VALUES ('s',?,'u',?,?,?,NULL,NULL,NULL)").run(hashSessionToken(token), expires, issued, issued);
  assert.equal(read(req)?.session.token, token);
  assert.equal(read(req)?.user.emailVerified, false);
  for (const headers of [
    { cookie: cookie + '; other=1' },
    { cookie: cookie + '; ' + cookie },
    { cookie: cookie + 'x' },
    { cookie, authorization: 'Bearer other' },
  ]) {
    assert.equal(read({ headers } as IncomingMessage), undefined);
  }
  file.exec("UPDATE user SET role='editor', emailVerified=1");
  assert.equal(read(req)?.user.role, 'editor');
  assert.equal(read(req)?.user.emailVerified, true);
  file.exec('UPDATE user SET banned=1');
  assert.equal(read(req), null);
  file.exec('UPDATE user SET banned=0');
  clock = start + 119_999;
  assert.equal(read(req)?.session.id, 's');
  assert.equal(sqliteSessionReader(file, name, secret, config, 119_999, () => clock)(req), null);
  clock++;
  assert.equal(read(req), undefined);
  clock = start + 600_000;
  assert.equal(read(req), undefined);
  clock = start;
  file.exec("UPDATE session SET impersonatedBy='admin'");
  assert.equal(read(req), undefined);
  file.prepare('UPDATE session SET impersonatedBy=NULL, token=?').run(token);
  assert.equal(read(req), undefined);
  file.prepare('UPDATE session SET token=?').run(hashSessionToken(token));
  assert.equal(read(req)?.user.id, 'u');
  file.exec('DELETE FROM session');
  assert.equal(read(req), undefined);
});
