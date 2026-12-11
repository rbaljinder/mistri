/**
 * Wave 2 (v1.9.1) — PostgreSQL parity, admin-gated `/api/tenant/custom-domains`
 * HTTP API, and declarative `domainsForm()` dashboard section for custom tenant
 * domains.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import type { PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import { refusalCause } from '../packages/engine/src/shared/refusal.js';
import { createAppAuth, type AppAuthRuntime } from '../packages/mistri/src/server/auth/auth.js';
import { resetSignInState } from '../packages/mistri/src/server/auth/signInState.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { getTenantHostIntent } from '../packages/mistri/src/server/http/tenantHosts.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { createTenantAuthenticatedHttpServer } from '../packages/mistri/src/server/tenant/tenantAuthenticatedHttp.js';
import { createTenantCustomDomainHostBridge, type ResolveTxtFn } from '../packages/mistri/src/server/tenant/tenantCustomDomains.js';
import {
  createPostgresTenantCustomDomainStore,
  POSTGRES_TENANT_CUSTOM_DOMAINS_TABLE,
  postgresTenantCustomDomainsSchemaStatements,
  provisionPostgresTenantCustomDomains,
} from '../packages/mistri/src/server/tenant/tenantCustomDomainsPostgres.js';
import { createSqliteTenantAdministration, provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { resolveDashboard } from '../packages/mistri/src/shared/appResolveDashboard.js';
import { domainsForm } from '../packages/mistri/src/shared/appViews.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';
import { holdPort } from './support/heldPort.js';

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
process.env.MISTRI_TEST_AUTH_LIMITS = 'off';

const PASSWORD = 'Disposable-local-password-123!';

/* ---------- In-memory mock PgQuery runner for PostgreSQL store parity ---------- */

interface MockPgRow {
  domain: string;
  tenant_id: string;
  verification_token: string;
  status: 'pending' | 'verified';
  created_at: string;
  verified_at: string | null;
}

function createMockPgPool() {
  const rows = new Map<string, MockPgRow>();
  let tableCreated = false;
  const queries: string[] = [];

  const pool: PgQuery = {
    query: (async (sqlOrConfig: unknown, params: unknown[] = []) => {
      const sql = (typeof sqlOrConfig === 'string' ? sqlOrConfig : (sqlOrConfig as { text: string }).text).trim();
      const args = typeof sqlOrConfig === 'string' ? params : ((sqlOrConfig as { values?: unknown[] }).values ?? []);
      queries.push(sql);

      if (/^SELECT table_name FROM information_schema\.tables/i.test(sql)) {
        return {
          rows: tableCreated ? [{ table_name: POSTGRES_TENANT_CUSTOM_DOMAINS_TABLE }] : [],
          rowCount: tableCreated ? 1 : 0,
          fields: [],
        };
      }
      if (/^CREATE TABLE IF NOT EXISTS/i.test(sql)) {
        tableCreated = true;
        return { rows: [], rowCount: 0, fields: [] };
      }
      if (/^CREATE INDEX IF NOT EXISTS/i.test(sql)) {
        return { rows: [], rowCount: 0, fields: [] };
      }
      if (/^INSERT INTO/i.test(sql)) {
        const [domain, tenantId, token, status, createdAt, verifiedAt] = args as [
          string,
          string,
          string,
          'pending' | 'verified',
          string,
          string | null,
        ];
        if (rows.has(domain)) {
          return { rows: [], rowCount: 0, fields: [] };
        }
        const row: MockPgRow = {
          domain,
          tenant_id: tenantId,
          verification_token: token,
          status,
          created_at: createdAt,
          verified_at: verifiedAt,
        };
        rows.set(domain, row);
        return { rows: [{ ...row }], rowCount: 1, fields: [] };
      }
      if (/^SELECT[\s\S]*WHERE domain = \$1$/i.test(sql)) {
        const row = rows.get(String(args[0]));
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0, fields: [] };
      }
      if (/^SELECT[\s\S]*WHERE tenant_id = \$1/i.test(sql)) {
        const tenantId = String(args[0]);
        const found = [...rows.values()]
          .filter((r) => r.tenant_id === tenantId)
          .sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0))
          .map((r) => ({ ...r }));
        return { rows: found, rowCount: found.length, fields: [] };
      }
      if (/^SELECT[\s\S]*WHERE status = 'verified'/i.test(sql)) {
        const found = [...rows.values()]
          .filter((r) => r.status === 'verified')
          .sort((a, b) => {
            const at = a.verified_at ?? '';
            const bt = b.verified_at ?? '';
            if (at !== bt) return at < bt ? -1 : 1;
            return a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0;
          })
          .map((r) => ({ ...r }));
        return { rows: found, rowCount: found.length, fields: [] };
      }
      if (/^SELECT /i.test(sql)) {
        const found = [...rows.values()].sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0)).map((r) => ({ ...r }));
        return { rows: found, rowCount: found.length, fields: [] };
      }
      if (/^UPDATE /i.test(sql)) {
        const [verifiedAt, domain] = args as [string, string];
        const existing = rows.get(domain);
        if (!existing) return { rows: [], rowCount: 0, fields: [] };
        const updated: MockPgRow = { ...existing, status: 'verified', verified_at: verifiedAt };
        rows.set(domain, updated);
        return { rows: [{ ...updated }], rowCount: 1, fields: [] };
      }
      if (/^DELETE FROM/i.test(sql)) {
        const domain = String(args[0]);
        const existed = rows.delete(domain);
        return { rows: existed ? [{ domain }] : [], rowCount: existed ? 1 : 0, fields: [] };
      }
      throw new Error(`Unexpected SQL in mock PG runner: ${sql}`);
    }) as unknown as PgQuery['query'],
  };

  return { pool, rows, queries };
}

/* ---------- HTTP test harness ---------- */

type Answer = { status: number; headers: Headers; body: Record<string, unknown>; text: string };

async function sendHttp(
  origin: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown; skipOrigin?: boolean } = {},
): Promise<Answer> {
  const method = init.method ?? (init.body !== undefined ? 'POST' : 'GET');
  const payload = init.body !== undefined ? JSON.stringify(init.body) : undefined;
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(!init.skipOrigin && method !== 'GET' && method !== 'HEAD' ? { origin } : {}),
      ...(init.headers ?? {}),
    },
    ...(payload !== undefined ? { body: payload } : {}),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = {};
  }
  return { status: res.status, headers: res.headers, body, text };
}

function cookieFrom(res: Answer): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

async function createTenantHarness(
  t: TestContext,
  opts: { customDomains?: Parameters<typeof createTenantAuthenticatedHttpServer>[0]['customDomains'] } = {},
) {
  resetSignInState();
  const appId = 'custom-domains-http';
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v191-domains-'));
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const db = new DatabaseSync(businessPath);
  const held = await holdPort();
  const origin = `http://127.0.0.1:${held.port}`;

  let owner: Awaited<ReturnType<typeof createTenantAuthenticatedHttpServer>> | undefined;
  let auth: AppAuthRuntime | undefined;

  t.after(async () => {
    try {
      if (owner) {
        owner.server.closeAllConnections();
        await owner.retire();
      }
    } finally {
      auth?.close();
      await held.release();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE item (
      id TEXT NOT NULL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL
    );
    INSERT INTO item (id, tenant_id, name) VALUES ('n1', 'north', 'North Item'), ('s1', 'south', 'South Item');
  `);

  const binding = { appId, source: { id: 'business', connection: 'BUSINESS_DB' }, storeId: 'STORE_1' };
  provisionSqliteTenantStore(businessPath, binding);

  const runMaintenance = async (fn: (admin: ReturnType<typeof createSqliteTenantAdministration>) => Promise<void>) => {
    const ops = new TransactionOperations();
    db.exec('BEGIN IMMEDIATE');
    try {
      await fn(createSqliteTenantAdministration(db, ops, binding));
      await ops.finish();
      db.exec('COMMIT');
    } catch (err) {
      await ops.finish().catch(() => {});
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  };

  await runMaintenance(async (admin) => {
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putTenant({ tenantId: 'south', status: 'active', expectedVersion: null });
  });

  const app = parseAppConfig(
    {
      id: appId,
      name: 'Custom Domains App',
      sources: { business: { connection: 'BUSINESS_DB' } },
      resources: {
        item: {
          physical: 'item',
          owner: 'tenant',
          access: 'write',
          fields: { read: ['id', 'name'], write: ['id', 'name'] },
        },
      },
      views: {
        items: { kind: 'list', label: 'Items', from: 'item' },
        settings: {
          kind: 'dashboard',
          label: 'Settings',
          sections: [domainsForm('Custom domains')],
        },
      },
      home: 'items',
      nav: ['items', 'settings'],
      auth: {
        providers: ['email'],
        signUp: 'open',
        store: authPath,
        rows: 'tenant',
        roles: {
          admin: { read: true, write: true },
          member: { read: true, write: true },
        },
      },
    },
    'PRIVATE_APP_PATH',
  );

  const loaded: LoadedApp = {
    app,
    path: join(dir, 'app.mjs'),
    pages: [],
    sources: {},
  };

  const prevSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = 'synthetic-v191-custom-domains-secret-32-chars';
  try {
    auth = await createAppAuth(loaded, {
      baseURL: origin,
      trustedOrigins: [origin],
    });
  } finally {
    if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = prevSecret;
  }

  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId,
    storeId: binding.storeId,
    ownership: { item: { kind: 'tenant', column: 'tenant_id' } },
    resolveMembershipRows: () => ({ item: true }),
    resolveRows: () => ({ item: true }),
  });

  try {
    owner = await createTenantAuthenticatedHttpServer({
      loaded,
      auth,
      enrollment: {
        policy,
        source: { id: 'business', connection: 'BUSINESS_DB', existingPath: businessPath },
        deployment: 'test-deployment',
        roles: ['admin', 'member'],
        maxLifetimeMs: 60_000,
      },
      bound: { host: '127.0.0.1', port: held.port },
      ...(opts.customDomains ? { customDomains: opts.customDomains } : {}),
    });
  } catch (err) {
    const cause = refusalCause(err);
    throw new Error(`createTenantAuthenticatedHttpServer failed: ${cause ?? (err instanceof Error ? err.message : String(err))}`, {
      cause: err,
    });
  }

  await held.adopt(owner.server);

  const signUp = async (email: string, name: string) => {
    const res = await sendHttp(origin, '/api/auth/sign-up/email', {
      method: 'POST',
      body: { email, name, password: PASSWORD },
    });
    assert.equal(res.status, 200, `signUp failed: ${res.text}`);
    const accountId = String((res.body.user as Record<string, unknown>).id);
    const cookie = cookieFrom(res);
    return { accountId, cookie, email, name };
  };

  const northAdmin = await signUp('admin@north.test', 'North Admin');
  const northMember = await signUp('member@north.test', 'North Member');
  const southAdmin = await signUp('admin@south.test', 'South Admin');

  const validUntil = Date.now() + 30 * 24 * 60 * 60_000;
  await runMaintenance(async (admin) => {
    await admin.putMembership({
      membershipId: randomUUID(),
      tenantId: 'north',
      accountId: northAdmin.accountId,
      status: 'active',
      roles: ['admin'],
      validUntil,
      expectedVersion: null,
    });
    await admin.putMembership({
      membershipId: randomUUID(),
      tenantId: 'north',
      accountId: northMember.accountId,
      status: 'active',
      roles: ['member'],
      validUntil,
      expectedVersion: null,
    });
    await admin.putMembership({
      membershipId: randomUUID(),
      tenantId: 'south',
      accountId: southAdmin.accountId,
      status: 'active',
      roles: ['admin'],
      validUntil,
      expectedVersion: null,
    });
  });

  return { origin, northAdmin, northMember, southAdmin, owner };
}

/* ========================================================================== */
/* 1. PostgreSQL Schema DDL, Provisioning & Store Parity                      */
/* ========================================================================== */

describe('Wave 2.1: PostgreSQL custom tenant domains parity', () => {
  test('schema DDL lives in runtime schema and validates schema identifier', () => {
    assert.equal(POSTGRES_TENANT_CUSTOM_DOMAINS_TABLE, 'tenant_custom_domains');
    const stmts = postgresTenantCustomDomainsSchemaStatements();
    assert.equal(stmts.length, 2);
    assert.match(stmts[0]!, /CREATE TABLE IF NOT EXISTS "mistri"\."tenant_custom_domains"/);
    assert.match(stmts[0]!, /domain TEXT PRIMARY KEY/);
    assert.match(stmts[0]!, /status TEXT NOT NULL CHECK \(status IN \('pending', 'verified'\)\)/);
    assert.match(
      stmts[1]!,
      /CREATE INDEX IF NOT EXISTS tenant_custom_domains_tenant_idx ON "mistri"\."tenant_custom_domains" \(tenant_id\)/,
    );

    const customSchema = postgresTenantCustomDomainsSchemaStatements('custom_runtime');
    assert.match(customSchema[0]!, /"custom_runtime"\."tenant_custom_domains"/);

    assert.throws(() => postgresTenantCustomDomainsSchemaStatements('bad-schema; DROP TABLE x'), /Invalid PostgreSQL schema identifier/);
  });

  test('provisionPostgresTenantCustomDomains is idempotent and rejects invalid URLs', async () => {
    const mock = createMockPgPool();
    const first = await provisionPostgresTenantCustomDomains(mock.pool);
    assert.deepEqual(first, { version: 1, provisioned: true });

    const second = await provisionPostgresTenantCustomDomains(mock.pool);
    assert.deepEqual(second, { version: 1, provisioned: false });

    await assert.rejects(provisionPostgresTenantCustomDomains('sqlite:///tmp/a.db'), /postgres:\/\//);
  });

  test('createPostgresTenantCustomDomainStore matches SQLite semantics and works with host bridge', async () => {
    const mock = createMockPgPool();
    await provisionPostgresTenantCustomDomains(mock.pool);
    let clock = Date.parse('2026-12-11T10:00:00.000Z');
    const store = createPostgresTenantCustomDomainStore({ pool: mock.pool, now: () => clock });
    let changeEvents = 0;
    const unsub = store.onChange(() => {
      changeEvents += 1;
    });

    // Add normalizes domain and keeps pending status (not routed yet).
    const first = await store.add('acme', 'Portal.Acme.com.');
    assert.equal(first.domain, 'portal.acme.com');
    assert.equal(first.tenantId, 'acme');
    assert.equal(first.status, 'pending');
    assert.equal(first.verifiedAt, null);
    assert.ok(first.verificationToken.length >= 32);
    assert.equal(changeEvents, 1);
    assert.equal(store.resolveTenantByHost('portal.acme.com'), undefined);
    assert.equal(store.primaryDomainForTenant('acme'), undefined);

    // Duplicate domain rejected regardless of tenant.
    await assert.rejects(store.add('beta', 'portal.acme.com'), /already registered/i);
    await assert.rejects(store.add('acme', 'localhost'));
    await assert.rejects(store.add('acme', '127.0.0.1'));
    await assert.rejects(store.add('acme', '*.acme.com'));
    await assert.rejects(store.add('INVALID TENANT', 'valid.acme.com'));

    // List and get work per-tenant and globally.
    assert.equal((await store.list('acme')).length, 1);
    assert.equal((await store.list('beta')).length, 0);
    assert.equal((await store.get('PORTAL.ACME.COM'))?.domain, 'portal.acme.com');
    assert.equal(await store.get('not valid!'), null);

    // DNS error leaves status pending.
    const errRes = await store.verify('portal.acme.com', {
      resolveTxt: async () => {
        const err = new Error('NXDOMAIN') as NodeJS.ErrnoException;
        err.code = 'ENOTFOUND';
        throw err;
      },
    });
    assert.equal(errRes.verified, false);
    assert.equal(errRes.record.status, 'pending');
    assert.match(errRes.reason ?? '', /ENOTFOUND/);

    // TXT mismatch leaves status pending.
    const mismatchRes = await store.verify('portal.acme.com', {
      resolveTxt: async (host) => {
        assert.equal(host, '_mistri-verify.portal.acme.com');
        return [['mistri-verify=wrong']];
      },
    });
    assert.equal(mismatchRes.verified, false);
    assert.equal(mismatchRes.record.status, 'pending');

    // TXT match (split chunks) verifies domain and updates in-memory snapshot immediately.
    clock += 60_000;
    const okRes = await store.verify('portal.acme.com', {
      resolveTxt: async (host) => {
        assert.equal(host, '_mistri-verify.portal.acme.com');
        return [['unrelated'], ['mistri-verify=', first.verificationToken]];
      },
    });
    assert.equal(okRes.verified, true);
    assert.equal(okRes.record.status, 'verified');
    assert.equal(okRes.record.verifiedAt, '2026-12-11T10:01:00.000Z');
    assert.equal(store.resolveTenantByHost('PORTAL.ACME.COM:443'), 'acme');
    assert.equal(store.primaryDomainForTenant('acme'), 'portal.acme.com');

    // Second verified domain does not displace earliest verified primary.
    const second = await store.add('acme', 'app.acme.com');
    clock += 60_000;
    await store.verify(second.domain, {
      resolveTxt: async () => [[`mistri-verify=${second.verificationToken}`]],
    });
    assert.equal(store.primaryDomainForTenant('acme'), 'portal.acme.com');

    // Host bridge works seamlessly with async PostgreSQL store.
    const secondInstance = createPostgresTenantCustomDomainStore(mock.pool);
    const bridge = await createTenantCustomDomainHostBridge({ appId: 'demo', store: secondInstance });
    try {
      assert.equal(bridge.allowsHost('portal.acme.com'), true);
      assert.equal(bridge.allowsHost('unknown.acme.com'), false);
      assert.equal(bridge.primaryDomain('acme'), 'portal.acme.com');
      const fakeReq = { headers: { host: 'portal.acme.com' }, rawHeaders: ['Host', 'portal.acme.com'] } as unknown as IncomingMessage;
      bridge.acceptSync(fakeReq);
      assert.equal(getTenantHostIntent(fakeReq)?.tenant, 'acme');
    } finally {
      bridge.close();
      await secondInstance.close();
    }

    // Remove stops routing and updates primary domain.
    assert.equal(await store.remove('portal.acme.com'), true);
    assert.equal(await store.remove('portal.acme.com'), false);
    assert.equal(store.resolveTenantByHost('portal.acme.com'), undefined);
    assert.equal(store.primaryDomainForTenant('acme'), 'app.acme.com');

    unsub();
    await store.close();
    assert.equal(store.resolveTenantByHost('app.acme.com'), undefined);
    await assert.rejects(store.list(), /closed/i);
  });

  const livePgUrl = process.env.MISTRI_TEST_PG_URL;
  test('live PostgreSQL provisioning + CRUD parity when MISTRI_TEST_PG_URL is set', { skip: !livePgUrl }, async () => {
    const schema = `mistri_cd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const specifier = 'pg';
    const pgMod = (await import(specifier)) as {
      Client?: new (options: unknown) => PgQuery & { connect(): Promise<void>; end(): Promise<void> };
      default?: { Client?: new (options: unknown) => PgQuery & { connect(): Promise<void>; end(): Promise<void> } };
    };
    const Client = pgMod.Client ?? pgMod.default?.Client;
    assert.ok(Client, 'pg.Client must be available');
    const client = new Client({ connectionString: livePgUrl });
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      const first = await provisionPostgresTenantCustomDomains(client, { schema });
      assert.equal(first.provisioned, true);
      const second = await provisionPostgresTenantCustomDomains(client, { schema });
      assert.equal(second.provisioned, false);

      const store = createPostgresTenantCustomDomainStore(client, { schema });
      const added = await store.add('acme', 'live.acme.example');
      assert.equal(added.status, 'pending');
      const verified = await store.verify(added.domain, {
        resolveTxt: async () => [[`mistri-verify=${added.verificationToken}`]],
      });
      assert.equal(verified.verified, true);
      assert.equal(store.resolveTenantByHost('live.acme.example'), 'acme');
      assert.equal(await store.remove('live.acme.example'), true);
      await store.close();
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await client.end().catch(() => {});
    }
  });
});

/* ========================================================================== */
/* 2. Admin-Gated /api/tenant/custom-domains HTTP Route                       */
/* ========================================================================== */

describe('Wave 2.2: /api/tenant/custom-domains admin-gated HTTP route', () => {
  test('enforces auth (401), admin role (403), CSRF fence (403), CRUD, TXT verification, 409 without leakage, and cross-tenant 404', async (t) => {
    const txtRecords = new Map<string, string[][]>();
    const resolveTxt: ResolveTxtFn = async (host) => {
      const found = txtRecords.get(host);
      if (!found) {
        const err = new Error('NXDOMAIN') as NodeJS.ErrnoException;
        err.code = 'ENOTFOUND';
        throw err;
      }
      return found;
    };

    const h = await createTenantHarness(t, {
      customDomains: { resolveTxt },
    });

    // 1. Anonymous -> 401 with security headers
    const unauth = await sendHttp(h.origin, '/api/tenant/custom-domains');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.code, 'unauthorized');
    assert.equal(unauth.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(unauth.headers.get('cache-control'), 'no-store');

    // 2. Non-admin member -> 403 forbidden
    const memberRes = await sendHttp(h.origin, '/api/tenant/custom-domains', {
      headers: {
        cookie: h.northMember.cookie,
        [TENANT_HTTP_HEADERS.tenant]: 'north',
      },
    });
    assert.equal(memberRes.status, 403);
    assert.equal(memberRes.body.code, 'forbidden');

    // 3. Cross-tenant admin targeting south -> 403 forbidden
    const crossList = await sendHttp(h.origin, '/api/tenant/custom-domains', {
      headers: {
        cookie: h.northAdmin.cookie,
        [TENANT_HTTP_HEADERS.tenant]: 'south',
      },
    });
    assert.equal(crossList.status, 403);

    const northHeaders = {
      cookie: h.northAdmin.cookie,
      [TENANT_HTTP_HEADERS.tenant]: 'north',
    };
    const southHeaders = {
      cookie: h.southAdmin.cookie,
      [TENANT_HTTP_HEADERS.tenant]: 'south',
    };

    // 4. Cross-origin CSRF write blocked by doorRefusal -> 403
    const csrfBlocked = await sendHttp(h.origin, '/api/tenant/custom-domains', {
      method: 'POST',
      skipOrigin: true,
      headers: {
        ...northHeaders,
        origin: 'https://evil.example',
      },
      body: { domain: 'csrf.north.example' },
    });
    assert.equal(csrfBlocked.status, 403);

    // 5. Invalid hostnames -> 400
    for (const bad of ['localhost', '127.0.0.1', '*.north.example', 'https://portal.north.example', '']) {
      const badRes = await sendHttp(h.origin, '/api/tenant/custom-domains', {
        method: 'POST',
        headers: northHeaders,
        body: { domain: bad },
      });
      assert.equal(badRes.status, 400, `expected 400 for "${bad}", got ${badRes.status}: ${badRes.text}`);
      assert.equal(badRes.body.code, 'invalid_domain');
    }

    // 6. Register valid domain -> 201 with record + TXT instructions
    const created = await sendHttp(h.origin, '/api/tenant/custom-domains', {
      method: 'POST',
      headers: northHeaders,
      body: { domain: 'Portal.North.Example.' },
    });
    assert.equal(created.status, 201, created.text);
    const createdRec = created.body.record as Record<string, unknown>;
    assert.equal(createdRec.domain, 'portal.north.example');
    assert.equal(createdRec.status, 'pending');
    assert.equal(createdRec.expectedHost, '_mistri-verify.portal.north.example');
    assert.match(String(createdRec.expectedValue), /^mistri-verify=[a-f0-9]{48}$/);
    assert.equal(created.body.expectedHost, createdRec.expectedHost);
    assert.equal(created.body.expectedValue, createdRec.expectedValue);

    // 7. Duplicate conflict -> 409 without leaking owner tenant id
    const dupSame = await sendHttp(h.origin, '/api/tenant/custom-domains', {
      method: 'POST',
      headers: northHeaders,
      body: { domain: 'portal.north.example' },
    });
    assert.equal(dupSame.status, 409);
    assert.equal(dupSame.body.code, 'domain_conflict');

    const dupOther = await sendHttp(h.origin, '/api/tenant/custom-domains', {
      method: 'POST',
      headers: southHeaders,
      body: { domain: 'portal.north.example' },
    });
    assert.equal(dupOther.status, 409);
    assert.equal(dupOther.body.code, 'domain_conflict');
    assert.doesNotMatch(dupOther.text, /\bnorth\b/i, '409 conflict must never leak owning tenant id');

    // 8. List returns only active tenant's domains
    const northList = await sendHttp(h.origin, '/api/tenant/custom-domains', { headers: northHeaders });
    assert.equal(northList.status, 200);
    const domains = northList.body.domains as Array<Record<string, unknown>>;
    assert.equal(domains.length, 1);
    assert.equal(domains[0]!.domain, 'portal.north.example');
    assert.equal(domains[0]!.expectedHost, '_mistri-verify.portal.north.example');
    assert.equal(domains[0]!.expectedValue, createdRec.expectedValue);

    const southList = await sendHttp(h.origin, '/api/tenant/custom-domains', { headers: southHeaders });
    assert.equal(southList.status, 200);
    assert.deepEqual(southList.body.domains, []);

    // 9. Cross-tenant verify/delete -> 404
    const crossVerify = await sendHttp(h.origin, '/api/tenant/custom-domains/portal.north.example/verify', {
      method: 'POST',
      headers: southHeaders,
    });
    assert.equal(crossVerify.status, 404);

    const crossDelete = await sendHttp(h.origin, '/api/tenant/custom-domains/portal.north.example', {
      method: 'DELETE',
      headers: southHeaders,
    });
    assert.equal(crossDelete.status, 404);

    // 10. Verify fails before DNS TXT record is published, then succeeds once published
    const verifyFail = await sendHttp(h.origin, '/api/tenant/custom-domains/portal.north.example/verify', {
      method: 'POST',
      headers: northHeaders,
    });
    assert.equal(verifyFail.status, 200);
    assert.equal(verifyFail.body.verified, false);
    assert.match(String(verifyFail.body.reason), /ENOTFOUND/);

    txtRecords.set(String(createdRec.expectedHost), [[String(createdRec.expectedValue)]]);
    const verifyOk = await sendHttp(h.origin, '/api/tenant/custom-domains/portal.north.example/verify', {
      method: 'POST',
      headers: northHeaders,
    });
    assert.equal(verifyOk.status, 200, verifyOk.text);
    assert.equal(verifyOk.body.verified, true);
    const verifiedRec = verifyOk.body.record as Record<string, unknown>;
    assert.equal(verifiedRec.status, 'verified');
    assert.equal(typeof verifiedRec.verifiedAt, 'string');

    // 11. Delete removes domain cleanly and repeat delete returns 404
    const deleted = await sendHttp(h.origin, '/api/tenant/custom-domains/portal.north.example', {
      method: 'DELETE',
      headers: northHeaders,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.removed, true);

    const deletedAgain = await sendHttp(h.origin, '/api/tenant/custom-domains/portal.north.example', {
      method: 'DELETE',
      headers: northHeaders,
    });
    assert.equal(deletedAgain.status, 404);

    const emptyAfter = await sendHttp(h.origin, '/api/tenant/custom-domains', { headers: northHeaders });
    assert.equal(emptyAfter.status, 200);
    assert.deepEqual(emptyAfter.body.domains, []);
  });

  test('auto-mounted /api/tenant/custom-domains lazy-provisions SQLite sibling store with zero glue', async (t) => {
    // No `customDomains` option supplied at all!
    const h = await createTenantHarness(t);
    const northHeaders = {
      cookie: h.northAdmin.cookie,
      [TENANT_HTTP_HEADERS.tenant]: 'north',
    };
    const created = await sendHttp(h.origin, '/api/tenant/custom-domains', {
      method: 'POST',
      headers: northHeaders,
      body: { domain: 'zero-glue.north.example' },
    });
    assert.equal(created.status, 201, created.text);

    const listed = await sendHttp(h.origin, '/api/tenant/custom-domains', { headers: northHeaders });
    assert.equal(listed.status, 200);
    assert.equal((listed.body.domains as unknown[]).length, 1);

    const removed = await sendHttp(h.origin, '/api/tenant/custom-domains/zero-glue.north.example', {
      method: 'DELETE',
      headers: northHeaders,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, true);
  });
});

/* ========================================================================== */
/* 3. Declarative domainsForm() DSL Parsing & Dashboard Resolution            */
/* ========================================================================== */

describe('Wave 2.3: domainsForm() DSL helper & dashboard resolution', () => {
  test('domainsForm() parses into a Settings dashboard section, resolves cleanly without a table, and rejects invalid keys', () => {
    const section = domainsForm('Custom Domains', { icon: 'globe', width: 'full' });
    assert.deepEqual(section, { kind: 'domains', title: 'Custom Domains', icon: 'globe', width: 'full' });

    const parsed = parseAppConfig(
      {
        id: 'domain-settings-app',
        name: 'Domain Settings App',
        sources: { main: { connection: 'MAIN_DB' } },
        resources: { item: { physical: 'item' } },
        views: {
          settings: {
            kind: 'dashboard',
            label: 'Settings',
            sections: [domainsForm('Custom Domains', { width: 'half' })],
          },
        },
        home: 'settings',
        nav: ['settings'],
      },
      'domain-settings-app',
    );

    const settingsView = parsed.views.settings;
    assert.ok(settingsView && 'sections' in settingsView);
    assert.equal(settingsView.sections[0]?.kind, 'domains');
    assert.equal(settingsView.sections[0]?.title, 'Custom Domains');
    assert.equal(settingsView.sections[0]?.width, 'half');

    const resolved = resolveDashboard(
      settingsView,
      {
        label: 'main',
        dialect: 'sqlite',
        foreignKeys: [],
        readAt: '2026-12-11T00:00:00.000Z',
        tables: [
          {
            id: 'item',
            schema: 'public',
            name: 'item',
            isView: false,
            columns: [{ name: 'id', type: 'text', nullable: false, primaryKey: true }],
          },
        ],
      },
      undefined,
      parsed.views,
    );
    assert.equal(resolved.error, undefined);
    assert.equal(resolved.sections[0]?.kind, 'domains');
    assert.equal(resolved.sections[0]?.title, 'Custom Domains');

    // Rejects invalid keys like `from` (table-less settings section).
    assert.throws(
      () =>
        parseAppConfig(
          {
            id: 'bad-domains-app',
            name: 'Bad Domains Section',
            sources: { main: { connection: 'MAIN_DB' } },
            resources: { item: { physical: 'item' } },
            views: {
              settings: {
                kind: 'dashboard',
                label: 'Settings',
                sections: [{ kind: 'domains', from: 'item' }],
              },
            },
            home: 'settings',
            nav: ['settings'],
          },
          'bad-domains-app',
        ),
      /"from"/,
    );
  });
});
