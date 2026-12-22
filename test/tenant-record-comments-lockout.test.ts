/**
 * Regression suite for SQLite tenant Apps and `/api/record-comments`:
 *
 * 1. When an App has not enabled record comments, `/api/record-comments` answers
 *    404 and opens no store, leaving SQLite's `schema_version` untouched so no
 *    tenant is ever locked out.
 * 2. Asking every mounted tenant route once as a read-only member of one tenant
 *    never mutates the SQLite schema or breaks reads/new leases for another tenant.
 * 3. When an App enables `comments: true` without provisioning `record-comments`,
 *    parameter validation (400) and record authorization (403) run before opening
 *    the store, and authorized requests return 503 without executing DDL in-flight.
 * 4. When `record-comments` is provisioned before startup (`provisionStores`),
 *    record comments work with strict tenant isolation and zero schema drift.
 * 5. External SQLite DDL after startup still refuses tenant reads opaquely (403)
 *    and writes an operator diagnostic log naming the unexpected table.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { createTenantEnrollment } from '../packages/mistri/src/server/tenant/tenantEnrollment.js';
import { createTenantHttpServer } from '../packages/mistri/src/server/tenant/tenantHttp.js';
import { createSqliteTenantAdministration, provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import { RECORD_COMMENTS_TABLE } from '../packages/mistri/src/server/comments/recordComments.js';
import { RECORD_COMMENTS_PATH } from '../packages/mistri/src/server/comments/recordCommentsRoute.js';
import { declaredStores } from '../packages/mistri/src/server/stores/declaredStores.js';

interface TenantLease {
  readonly appId: string;
  readonly accountId: string;
  readonly tenantId: string;
  readonly tabId: string;
  readonly context: string;
  readonly revision: number;
}

async function startSqliteTenantHarness(
  t: TestContext,
  options: { readonly comments?: boolean; readonly provisionComments?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-tenant-comments-lockout-'));
  const dbPath = join(dir, 'business.db');
  const db = new DatabaseSync(dbPath);
  const appId = 'shelves';
  const binding = { appId, source: { id: 'business', connection: 'main' }, storeId: 'shelves-store' };

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE db_item (
      id TEXT NOT NULL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL
    );
    INSERT INTO db_item (id, tenant_id, name) VALUES
      ('n1', 'north', 'North Shelf'),
      ('s1', 'south', 'South Shelf');
  `);

  provisionSqliteTenantStore(dbPath, binding);
  const operations = new TransactionOperations();
  db.exec('BEGIN IMMEDIATE');
  try {
    const admin = createSqliteTenantAdministration(db, operations, binding);
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putTenant({ tenantId: 'south', status: 'active', expectedVersion: null });
    const validUntil = Date.now() + 600_000;
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'reader-north',
      membershipId: 'm-north-reader',
      status: 'active',
      roles: ['reader'],
      validUntil,
      expectedVersion: null,
    });
    await admin.putMembership({
      tenantId: 'south',
      accountId: 'editor-south',
      membershipId: 'm-south-editor',
      status: 'active',
      roles: ['editor'],
      validUntil,
      expectedVersion: null,
    });
    await admin.putMembership({
      tenantId: 'south',
      accountId: 'late-south',
      membershipId: 'm-south-late',
      status: 'active',
      roles: ['reader'],
      validUntil,
      expectedVersion: null,
    });
    await operations.finish();
    db.exec('COMMIT');
  } catch (error) {
    await operations.finish().catch(() => {});
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }

  if (options.provisionComments) {
    await provisionStores({ sqlite: dbPath }, { only: ['record-comments'] });
  }

  const app = parseAppConfig(
    {
      id: appId,
      name: 'Shelves',
      ...(options.comments ? { comments: true } : {}),
      sources: { business: { connection: 'main', default: true } },
      resources: {
        item: {
          physical: 'db_item',
          owner: 'tenant',
          access: 'write',
          fields: { read: ['id', 'name'], write: ['id', 'name'] },
        },
      },
      views: { items: { kind: 'list', from: 'item', label: 'Items' } },
      nav: ['items'],
      home: [{ view: 'items' }],
      auth: {
        rows: 'tenant',
        roles: {
          reader: { read: ['item'] },
          editor: { read: ['item'], write: ['item'] },
        },
      },
    },
    'shelves fixture',
  );

  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId,
    storeId: binding.storeId,
    ownership: { item: { kind: 'tenant', column: 'tenant_id' } },
    resolveMembershipRows: () => ({ item: true }),
    resolveRows: async () => ({ item: true }),
    authorizeDeletedRecord: () => true,
  });

  const sessions: Record<string, { identity: { id: string; who: string; role: string }; sessionId: string }> = {
    'reader-north': { identity: { id: 'reader-north', who: 'North Reader', role: 'reader' }, sessionId: 'sess-north' },
    'editor-south': { identity: { id: 'editor-south', who: 'South Editor', role: 'editor' }, sessionId: 'sess-south' },
    'late-south': { identity: { id: 'late-south', who: 'Late South', role: 'reader' }, sessionId: 'sess-late' },
  };
  const cookieOf = (req: IncomingMessage) => {
    const raw = req.headers.cookie ?? '';
    const match = /user=([^;]+)/.exec(raw);
    return match ? match[1]! : '';
  };

  const enrollment = await createTenantEnrollment<IncomingMessage>({
    app,
    policy,
    source: { ...binding.source, existingPath: dbPath },
    deployment: 'shelves-deployment',
    roles: ['reader', 'editor'],
    maxLifetimeMs: 300_000,
    verifySession: async (req) => sessions[cookieOf(req)]?.identity ?? null,
  });

  const bound = { host: '127.0.0.1', port: 0 };
  const owner = createTenantHttpServer({
    app,
    enrollment,
    bound,
    verifySessionInstance: (req) => {
      const found = sessions[cookieOf(req)];
      if (!found) return null;
      return {
        identity: found.identity,
        sessionId: found.sessionId,
        expiresAt: Date.now() + 600_000,
      };
    },
  });

  owner.server.listen(0, bound.host);
  await once(owner.server, 'listening');
  const addr = owner.server.address();
  assert.ok(addr && typeof addr === 'object');
  bound.port = addr.port;
  const base = `http://${bound.host}:${bound.port}`;

  t.after(async () => {
    const closed = new Promise<void>((resolve) => owner.server.close(() => resolve()));
    owner.server.closeAllConnections();
    await closed;
    await owner.retire();
    await enrollment.retire();
    rmSync(dir, { recursive: true, force: true });
  });

  const schemaVersion = (): number => {
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = reader.prepare('PRAGMA schema_version').get() as { schema_version: number };
      return Number(row.schema_version);
    } finally {
      reader.close();
    }
  };

  const hasCommentsTable = (): boolean => {
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return Boolean(reader.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(RECORD_COMMENTS_TABLE));
    } finally {
      reader.close();
    }
  };

  const openLease = async (user: keyof typeof sessions, tenant: string): Promise<TenantLease> => {
    const res = await fetch(`${base}/api/tenant/context/open?app=${appId}&tenant=${tenant}`, {
      method: 'POST',
      headers: {
        cookie: `user=${user}`,
        origin: base,
        'content-type': 'application/json',
        'x-mistri-account': user,
        'x-mistri-app': appId,
      },
      body: '{}',
    });
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 200, `openLease(${user}, ${tenant}) failed: ${JSON.stringify(body)}`);
    return body as unknown as TenantLease;
  };

  const request = async (
    user: keyof typeof sessions,
    lease: TenantLease,
    path: string,
    init: { method?: string; query?: Record<string, string>; body?: unknown } = {},
  ) => {
    const params = new URLSearchParams({ app: appId, tenant: lease.tenantId, ...(init.query ?? {}) });
    const method = init.method ?? 'GET';
    const headers: Record<string, string> = {
      cookie: `user=${user}`,
      origin: base,
      'x-mistri-app': appId,
      'x-mistri-account': lease.accountId,
      'x-mistri-tab': lease.tabId,
      'x-mistri-context': lease.context,
      'x-mistri-lease-revision': String(lease.revision),
    };
    if (init.body !== undefined || method !== 'GET') headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${path}?${params.toString()}`, {
      method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* non-JSON response */
    }
    return { status: res.status, text, body: json };
  };

  return { app, dbPath, base, openLease, request, schemaVersion, hasCommentsTable };
}

describe('SQLite tenant /api/record-comments lockout defense', () => {
  test('disabled comments route returns 404 without mutating SQLite schema or locking out any tenant', async (t) => {
    const h = await startSqliteTenantHarness(t);
    const north = await h.openLease('reader-north', 'north');
    const south = await h.openLease('editor-south', 'south');
    const initialVersion = h.schemaVersion();

    assert.equal((await h.request('editor-south', south, '/api/runtime')).status, 200);

    // Reproducer: read-only member calls /api/record-comments (bare, with valid params, and write methods).
    assert.equal((await h.request('reader-north', north, RECORD_COMMENTS_PATH)).status, 404);
    assert.equal(
      (
        await h.request('reader-north', north, RECORD_COMMENTS_PATH, {
          query: { resource: 'item', recordKey: 'n1' },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await h.request('reader-north', north, RECORD_COMMENTS_PATH, {
          method: 'POST',
          body: { resource: 'item', recordKey: 'n1', body: 'Should be 404' },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await h.request('reader-north', north, `${RECORD_COMMENTS_PATH}/c1`, {
          method: 'PATCH',
          body: { body: 'Edited' },
        })
      ).status,
      404,
    );
    assert.equal((await h.request('reader-north', north, `${RECORD_COMMENTS_PATH}/c1`, { method: 'DELETE' })).status, 404);

    // SQLite schema_version did not move and __mistri_record_comments was never created.
    assert.equal(h.schemaVersion(), initialVersion);
    assert.equal(h.hasCommentsTable(), false);

    // Both tenants and a brand-new session still read normally.
    assert.equal((await h.request('reader-north', north, '/api/runtime')).status, 200);
    assert.equal((await h.request('editor-south', south, '/api/runtime')).status, 200);
    const lateSouth = await h.openLease('late-south', 'south');
    assert.equal((await h.request('late-south', lateSouth, '/api/runtime')).status, 200);
  });

  test('sweeping mounted tenant routes as a read-only member of one tenant never locks out another tenant', async (t) => {
    const h = await startSqliteTenantHarness(t);
    const north = await h.openLease('reader-north', 'north');
    const south = await h.openLease('editor-south', 'south');
    const initialVersion = h.schemaVersion();

    const probes: Array<{ method: string; path: string; query?: Record<string, string>; body?: unknown }> = [
      { method: 'GET', path: '/api/app' },
      { method: 'GET', path: '/api/runtime' },
      { method: 'GET', path: '/api/pages' },
      { method: 'GET', path: '/api/schema' },
      { method: 'GET', path: '/api/pages/suggested', query: { table: 'item' } },
      { method: 'GET', path: '/api/search', query: { q: 'North' } },
      { method: 'GET', path: '/api/live/presence', query: { table: 'item', key: 'n1' } },
      { method: 'POST', path: '/api/live/presence', body: { table: 'item', key: 'n1', tabId: 'tab-1' } },
      { method: 'GET', path: RECORD_COMMENTS_PATH },
      { method: 'GET', path: RECORD_COMMENTS_PATH, query: { resource: 'item', recordKey: 'n1' } },
      { method: 'POST', path: RECORD_COMMENTS_PATH, body: { resource: 'item', recordKey: 'n1', body: 'hi' } },
      { method: 'POST', path: '/api/query', body: { table: 'item' } },
      { method: 'POST', path: '/api/count', body: { table: 'item' } },
      { method: 'POST', path: '/api/insert', body: { table: 'item', values: { id: 'x', name: 'x' } } },
      { method: 'POST', path: '/api/update', body: { table: 'item', key: { id: 'n1' }, values: { name: 'x' } } },
      { method: 'POST', path: '/api/delete', body: { table: 'item', key: { id: 'n1' } } },
    ];

    for (const probe of probes) {
      await h.request('reader-north', north, probe.path, {
        method: probe.method,
        ...(probe.query ? { query: probe.query } : {}),
        ...(probe.body !== undefined ? { body: probe.body } : {}),
      });
    }

    assert.equal(h.schemaVersion(), initialVersion, 'no tenant route may run SQLite DDL during a request');
    const southRuntime = await h.request('editor-south', south, '/api/runtime');
    assert.equal(southRuntime.status, 200, southRuntime.text);
    const southQuery = await h.request('editor-south', south, '/api/query', { method: 'POST', body: { table: 'item' } });
    assert.equal(southQuery.status, 200, southQuery.text);
    const lateSouth = await h.openLease('late-south', 'south');
    assert.equal((await h.request('late-south', lateSouth, '/api/runtime')).status, 200);
  });

  test('opt-in comments: true validates params (400) and record access (403) before opening store, and returns 503 without DDL when unprovisioned', async (t) => {
    const h = await startSqliteTenantHarness(t, { comments: true, provisionComments: false });
    assert.ok((await declaredStores(h.app)).includes('record-comments'));

    const north = await h.openLease('reader-north', 'north');
    const south = await h.openLease('editor-south', 'south');
    const initialVersion = h.schemaVersion();

    // Missing query params -> 400 (checked before opening store).
    const missingParams = await h.request('reader-north', north, RECORD_COMMENTS_PATH);
    assert.equal(missingParams.status, 400);

    // Cross-tenant record -> 403 (checked before opening store).
    const crossTenant = await h.request('reader-north', north, RECORD_COMMENTS_PATH, {
      query: { resource: 'item', recordKey: 's1' },
    });
    assert.equal(crossTenant.status, 403);

    // Authorized own record when store is NOT provisioned -> 503, never runs CREATE TABLE!
    const unprovisioned = await h.request('reader-north', north, RECORD_COMMENTS_PATH, {
      query: { resource: 'item', recordKey: 'n1' },
    });
    assert.equal(unprovisioned.status, 503);
    assert.match(String(unprovisioned.body.error ?? ''), /migrate stores up/i);

    assert.equal(h.schemaVersion(), initialVersion);
    assert.equal(h.hasCommentsTable(), false);
    assert.equal((await h.request('reader-north', north, '/api/runtime')).status, 200);
    assert.equal((await h.request('editor-south', south, '/api/runtime')).status, 200);
  });

  test('opt-in comments: true with pre-provisioned store serves tenant-isolated comments with zero schema drift', async (t) => {
    const h = await startSqliteTenantHarness(t, { comments: true, provisionComments: true });
    const north = await h.openLease('reader-north', 'north');
    const south = await h.openLease('editor-south', 'south');
    const initialVersion = h.schemaVersion();
    assert.equal(h.hasCommentsTable(), true);

    const created = await h.request('reader-north', north, RECORD_COMMENTS_PATH, {
      method: 'POST',
      body: { resource: 'item', recordKey: 'n1', body: 'North shelf checked.' },
    });
    assert.equal(created.status, 201, created.text);

    const listed = await h.request('reader-north', north, RECORD_COMMENTS_PATH, {
      query: { resource: 'item', recordKey: 'n1' },
    });
    assert.equal(listed.status, 200, listed.text);
    assert.equal((listed.body.comments as unknown[]).length, 1);

    // South cannot read North's comments.
    const southDenied = await h.request('editor-south', south, RECORD_COMMENTS_PATH, {
      query: { resource: 'item', recordKey: 'n1' },
    });
    assert.equal(southDenied.status, 403);

    // Both tenants remain healthy and schema_version never moved.
    assert.equal(h.schemaVersion(), initialVersion);
    assert.equal((await h.request('reader-north', north, '/api/runtime')).status, 200);
    assert.equal((await h.request('editor-south', south, '/api/runtime')).status, 200);
  });

  test('external SQLite DDL after startup still refuses reads opaquely and logs the unexpected table name', async (t) => {
    const h = await startSqliteTenantHarness(t);
    const south = await h.openLease('editor-south', 'south');
    assert.equal((await h.request('editor-south', south, '/api/runtime')).status, 200);

    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    };
    t.after(() => {
      console.error = origError;
    });

    const external = new DatabaseSync(h.dbPath);
    try {
      external.exec('CREATE TABLE unexpected_ext_table (id INTEGER PRIMARY KEY)');
    } finally {
      external.close();
    }

    const refused = await h.request('editor-south', south, '/api/runtime');
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'tenant_context_unavailable');
    // HTTP body must NOT leak internal table names.
    assert.doesNotMatch(refused.text, /unexpected_ext_table/);
    // Server operator log names the exact unexpected table.
    assert.ok(
      logged.some((line) => line.includes('unexpected_ext_table') && line.includes('SQLite schema changed')),
      `expected schema-change log naming unexpected_ext_table, got: ${JSON.stringify(logged)}`,
    );
  });
});
