/**
 * Regression tests for Wave 3 auth, multi-tenancy, token cache, and live sync hardening:
 * C1, C2, C3, H1, H2, H3, H4, H5, H6, H10, H22, M4, M9, M14, M15, L4, L6, L10.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import type { PgClient, PgPool, PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { createAppAuth, type AppAuthRuntime, type VerifiedSessionInstance } from '../packages/mistri/src/server/auth/auth.js';
import { hostPins, sessionLive, HOST_PIN, type HostAdapter } from '../packages/mistri/src/server/auth/hostHandoff.js';
import { embedSessionMarks, type LedgerAdapter } from '../packages/mistri/src/server/embed/ledger.js';
import { acquirePostgresTokenObservation } from '../packages/mistri/src/server/auth/nativeTokenObservation.js';
import { observePostgresAccountToken } from '../packages/mistri/src/server/auth/postgresApiTokenObservation.js';
import { ApiTokenStoreUnavailable } from '../packages/mistri/src/server/auth/apiTokenStoreFailure.js';
import { identityHooks } from '../packages/mistri/src/server/auth/identityRoles.js';
import { IDP_SESSION_MODEL } from '../packages/mistri/src/server/auth/identityStore.js';
import { resetSignInState } from '../packages/mistri/src/server/auth/signInState.js';
import { createOAuthServer } from '../packages/mistri/src/server/auth/oauthServer.js';
import { postgresObserver, sqliteObserver } from '../packages/mistri/src/server/auth/storeObserver.js';
import { createAccountProfileHandler, type AccountProfileApi } from '../packages/mistri/src/server/auth/accountProfile.js';
import { homeRealm } from '../packages/mistri/src/server/auth/requestRules.js';
import { backchannelLogout, type LogoutContext } from '../packages/mistri/src/server/auth/backchannelLogout.js';
import { compileCapturedTenantMatcher } from '../packages/mistri/src/server/api/apiHttpAdmission.js';
import { openSqliteTenantAdministration } from '../packages/mistri/src/server/tenant/tenantAdministration.js';
import { ADMINISTRATION_OPERATIONS, type AdministrationPolicy } from '../packages/mistri/src/server/tenant/tenantAdministrationModel.js';
import { INVITATION_TABLES, provisionSqliteTenantInvitations } from '../packages/mistri/src/server/tenant/tenantInvitationStore.js';
import { TENANT_TABLES } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { createTenantAssistant } from '../packages/mistri/src/server/tenant/tenantAssistant.js';
import { MAIL_INBOUND_PATH, openTenantMail } from '../packages/mistri/src/server/tenant/tenantMail.js';
import {
  createAdmissionCache,
  endAdmissionSession,
  noteAdmissionSession,
} from '../packages/mistri/src/server/tenant/tenantAdmissionCache.js';
import { createTenantWriteRuntime } from '../packages/mistri/src/server/tenant/tenantWriteRuntime.js';
import { openSqliteTenantReadSource } from '../packages/mistri/src/server/tenant/tenantReadSource.js';
import { openSqliteTenantWriteSource } from '../packages/mistri/src/server/tenant/tenantWriteSource.js';
import { captureTenantOwnership } from '../packages/mistri/src/server/tenant/tenantOwnership.js';
import { appResourceCatalog } from '../packages/mistri/src/server/app/appResources.js';
import { readSqliteReadCatalog } from '../packages/engine/src/adapters/scoped/sqliteScopeCatalog.js';
import { createTenantApiRequest, withTenantApiRequests } from '../packages/mistri/src/server/tenant/tenantApiRequest.js';
import { createTenantHostRouter, getTenantHostIntent } from '../packages/mistri/src/server/http/tenantHosts.js';
import { liveRoute } from '../packages/mistri/src/server/live/liveRoute.js';
import { ensureAppLive } from '../packages/mistri/src/server/live/liveBinding.js';
import { parseTrustedProxies } from '../packages/engine/src/server/http/trust.js';
import { tenantAdministrationFixture } from './support/tenantAdministrationFixture.js';
import { encodeApiTokenStoreBinding, API_TOKEN_STORE_ID } from '../packages/mistri/src/adapters/auth/postgresApiTokenLayout.js';
import { mintApiTokenSecret } from '../packages/mistri/src/server/api/apiTokenSecret.js';
import { provisionSqliteMailStore } from '../packages/mistri/src/adapters/mail/mailStore.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { createAppSourceAdapter } from '../packages/mistri/src/server/app/appSourceAdapter.js';
import { createAppPolicyContext } from '../packages/mistri/src/server/policy/appPolicyContext.js';

const SECRET = 'wave-3-hardening-secret-at-least-thirty-two-characters-long';

function memoryVerificationAdapter(): { adapter: HostAdapter; rows: Map<string, Record<string, unknown>> } {
  const rows = new Map<string, Record<string, unknown>>();
  const matches = (row: Record<string, unknown>, where: { field: string; value: unknown; operator?: string }[]) =>
    where.every(({ field, value, operator }) => {
      const actual = row[field];
      if (operator === 'lt')
        return (actual instanceof Date ? actual.getTime() : Number(actual)) < (value instanceof Date ? value.getTime() : Number(value));
      if (operator === 'gt')
        return (actual instanceof Date ? actual.getTime() : Number(actual)) > (value instanceof Date ? value.getTime() : Number(value));
      if (operator === 'starts_with') return typeof actual === 'string' && typeof value === 'string' && actual.startsWith(value);
      return actual === value;
    });
  const adapter: HostAdapter = {
    async create({ data }) {
      const id = String(data.id ?? randomUUID());
      rows.set(id, { ...data, id });
      return rows.get(id);
    },
    async findOne<T>({ where }: { model: string; where: { field: string; value: unknown; operator?: string }[] }) {
      for (const row of rows.values()) if (matches(row, where)) return row as T;
      return null;
    },
    async findMany<T>({ where }: { model: string; where: { field: string; value: unknown; operator?: string }[] }) {
      return [...rows.values()].filter((row) => matches(row, where)) as T[];
    },
    async delete({ where }) {
      for (const [id, row] of rows) if (matches(row, where)) rows.delete(id);
    },
    async deleteMany({ where }) {
      let count = 0;
      for (const [id, row] of rows) {
        if (matches(row, where)) {
          rows.delete(id);
          count++;
        }
      }
      return count;
    },
  };
  return { adapter, rows };
}

async function serveHandler(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return `http://127.0.0.1:${addr.port}`;
}

/* ---------- C1 & H6: HOST_PIN lifetime under sliding refresh + sessionLive absoluteMs ---------- */

test('C1 & H6: hostPins survive sliding refresh sweeps and sessionLive enforces absoluteMs', async () => {
  let clock = 1_700_000_000_000;
  const { adapter, rows } = memoryVerificationAdapter();
  const absoluteMs = 24 * 3600_000;
  const pins = hostPins(
    async () => adapter,
    () => clock,
    absoluteMs,
  );
  // Short sliding initial expiry (1 hour), but hard absolute ceiling is 24 hours.
  await pins.pin('sess-1', { app: 'desk', tenant: 'acme', host: 'acme.example.test', staffSessionId: 'staff-1' }, clock + 3600_000, clock);
  // Advance past initial sliding expiry (2 hours), well within absoluteMs (24 hours), and trigger sweep via another pin.
  clock += 2 * 3600_000;
  await pins.pin('sess-2', { app: 'desk', tenant: 'acme', host: 'acme.example.test', staffSessionId: 'staff-2' }, clock + 3600_000, clock);
  const stillPinned = await pins.read('sess-1');
  assert.ok(stillPinned, 'active HOST_PIN must not be swept past initial sliding expiresAt while within absoluteMs');
  assert.equal(stillPinned.tenant, 'acme');
  assert.equal(stillPinned.host, 'acme.example.test');
  // Verify default (no absoluteMs) extends beyond 1 hour sliding window too.
  const unlimitedPins = hostPins(
    async () => adapter,
    () => clock,
  );
  await unlimitedPins.pin(
    'sess-3',
    { app: 'desk', tenant: 'beta', host: 'beta.example.test', staffSessionId: 'staff-3' },
    clock + 3600_000,
    clock,
  );
  clock += 30 * 86_400_000;
  await unlimitedPins.pin(
    'sess-4',
    { app: 'desk', tenant: 'beta', host: 'beta.example.test', staffSessionId: 'staff-4' },
    clock + 3600_000,
    clock,
  );
  assert.ok(await unlimitedPins.read('sess-3'), 'unlimited HOST_PIN must survive sliding sweeps for active sessions');
  assert.ok([...rows.values()].some((r) => r.identifier === HOST_PIN));

  // H6: sessionLive rejects a staff session past createdAt + absoluteMs even if sliding expiresAt is in the future.
  const sessionAdapter: LedgerAdapter = {
    async create() {},
    async delete() {},
    async deleteMany() {
      return 0;
    },
    async findOne<T>() {
      return {
        userId: 'u-1',
        createdAt: new Date(1_000_000),
        expiresAt: new Date(9_000_000),
      } as T;
    },
  };
  assert.equal(await sessionLive(sessionAdapter, 's-1', 5_000_000, 'u-1'), true);
  assert.equal(await sessionLive(sessionAdapter, 's-1', 5_000_000, 'u-1', 3_000_000), false);
  assert.equal(await sessionLive(sessionAdapter, 's-1', 3_500_000, 'u-1', 3_000_000), true);
});

/* ---------- H1: embedSessionMarks lifetime under sliding refresh ---------- */

test('H1: embedSessionMarks outlive initial sliding expiry so marks are not swept while session is alive', async () => {
  let clock = 1_700_000_000_000;
  const { adapter } = memoryVerificationAdapter();
  const marks = embedSessionMarks(
    async () => adapter,
    () => clock,
    12 * 3600_000,
  );
  await marks.mark('embed-sess-1', clock + 1800_000, JSON.stringify({ issuer: 'portal', roles: ['viewer'] }));
  // Advance past initial 30-minute sliding window, within 12-hour absolute ceiling, and trigger a sweep.
  clock += 2 * 3600_000;
  await marks.mark('embed-sess-2', clock + 1800_000, 'embed');
  assert.equal(await marks.marked('embed-sess-1'), true);
  assert.equal(await marks.recorded('embed-sess-1'), JSON.stringify({ issuer: 'portal', roles: ['viewer'] }));
});

/* ---------- C2 & C3: nativeTokenObservation cache bypass, singleflight epoch, preparedDirectClient cleanup ---------- */

test('C2 & C3: nativeTokenObservation marks broken client if preparedDirectClient fails', async () => {
  const released: Array<unknown> = [];
  const fakeClient = {
    // Throw when preparedDirectClient attempts to inspect or query the client.
    query: async () => {
      throw new Error('driver socket broken');
    },
    release: (err?: unknown) => {
      released.push(err);
    },
  };
  // Force preparedDirectClient to throw via a hostile getter on connection / query or by failing on first connect.
  const failingClient = new Proxy(fakeClient, {
    get(target, prop, receiver) {
      if (prop === 'query') throw new Error('broken client during prepare');
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as PgClient;
  const pool = {
    connect: async () => failingClient,
    query: async () => ({ rows: [] }),
  } as unknown as PgPool;
  const runtime = {} as AppAuthRuntime;
  const app = parseAppConfig(
    {
      id: 'tok-app',
      name: 'Token App',
      auth: { signUp: 'invite', roles: { reader: { read: ['item'] } } },
      api: { version: 1, integers: 'number', requestsPerMinute: 60, roles: ['reader'], resources: { item: { fields: ['id'] } } },
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'token app',
  );
  const schema: DatabaseSchema = {
    label: 'PG',
    dialect: 'postgres',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [{ name: 'id', type: 'text', primaryKey: true, nullable: false }],
      },
    ],
  };
  const stores = new WeakMap<AppAuthRuntime, PgPool>([[runtime, pool]]);
  await assert.rejects(
    acquirePostgresTokenObservation(
      {
        capture: () => ({ appId: 'tok-app', assertCurrent: () => {} }) as never,
        stores,
        oauthOf: () => ({}),
      },
      runtime,
      app,
      schema,
    ),
    /Native token observation is unavailable/,
  );
  assert.equal(released.length, 1);
  assert.equal(released[0], true, 'client must be released with broken=true when preparedDirectClient throws');
});

/* ---------- H2 & H3: freshSession bypasses memoization & liveRoute skips public byKey ---------- */

test('H2: freshSession bypasses sessionsAsked and surfaceAdmitted memoization and does not slide expiry', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave3-fresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, 'auth.db');
  const parsed = parseAppConfig(
    {
      id: 'fresh-app',
      name: 'Fresh App',
      auth: {
        signUp: 'open',
        store,
        session: { idle: '1 hour', absolute: '2 hours' },
        roles: { user: { read: ['item'] } },
      },
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'fresh app',
  );
  const app = { ...parsed, surfaces: { panel: { key: 'panel', label: 'Panel', reads: ['item'], commands: [] } } };
  let auth!: AppAuthRuntime;
  const origin = await serveHandler(t, (req, res) => auth.handler(req, res));
  auth = await createAppAuth(
    { path: join(dir, 'app.ts'), pages: [], sources: {}, app },
    { baseURL: origin, trustedOrigins: [origin], environment: { ...process.env, BETTER_AUTH_SECRET: SECRET } },
  );
  t.after(() => auth.close());

  const signedUp = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email: 'ada@example.test', password: 'password-123456' }),
  });
  assert.equal(signedUp.status, 200);
  const cookie = signedUp.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .join('; ');

  // Same IncomingMessage object reused as in an SSE stream.
  const req = { headers: { cookie, origin } } as unknown as IncomingMessage;
  const first = await auth.session(req);
  assert.ok(first?.id);

  // Mint a surface token on the same session and verify H6 clamping on mint and admit.
  assert.ok(auth.surfaceTokens);
  const surfaceToken = await auth.surfaceTokens.mint(
    { headers: { get: (n) => (n.toLowerCase() === 'cookie' ? cookie : null) } },
    { surface: 'panel', ttl: 300 },
  );
  const surfaceReq = { headers: { authorization: `Bearer ${surfaceToken}` } } as unknown as IncomingMessage;
  const admitted = await auth.surfaceTokens.admit(surfaceReq);
  assert.equal(admitted?.identity.id, first.id);

  // Move session createdAt past absoluteSeconds while sliding expiresAt remains in the future -> H6!
  const db = new DatabaseSync(store);
  try {
    const oldCreated = new Date(Date.now() - 8_000_000).toISOString();
    const futureExpires = new Date(Date.now() + 3_600_000).toISOString();
    db.prepare('UPDATE "session" SET createdAt = ?, expiresAt = ?').run(oldCreated, futureExpires);
  } finally {
    db.close();
  }

  // Memoized session() still returns stale identity on same req, but freshSession() re-verifies and returns null!
  assert.equal((await auth.session(req))?.id, first.id);
  assert.equal(await auth.freshSession!(req), null, 'freshSession must bypass sessionsAsked and reject expired absolute session');
  // Surface token memoized on surfaceReq is also re-verified by freshSession() and rejected against absoluteMs!
  assert.equal((await auth.session(surfaceReq))?.id, first.id);
  assert.equal(await auth.freshSession!(surfaceReq), null, 'freshSession must bypass surfaceAdmitted and re-validate surface token');
});

test('H3: liveRoute skips auth.public.byKey tables for public principals under row policy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave3-bykey-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'main.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE secret_ticket (id TEXT NOT NULL PRIMARY KEY, title TEXT NOT NULL)`);
  db.close();
  const adapter = new SqliteAdapter(dbPath, 'main');
  t.after(() => adapter.close());
  const physicalSchema = await adapter.introspect();
  const runtime = createAppSourceAdapter(
    { main: { adapter, schema: physicalSchema, resources: { secret_ticket: 'secret_ticket' }, writable: false } },
    'main',
  );
  const resources = {
    adapter: runtime.adapter,
    schema: runtime.schema,
    connections: ['conn-1'],
    connectionFor: () => 'conn-1',
    toPhysical: (name: string) => runtime.resolve(name).physicalTable,
    toLogical: (name: string) => runtime.catalogs.get('main')!.toLogical(name),
    toLogicalAt: (name: string) => runtime.catalogs.get('main')!.toLogical(name),
    forConnection: () => runtime.forSource('main'),
  };

  const runCase = async (byKey: string[]) => {
    const app = parseAppConfig(
      {
        id: 'policy-bykey',
        name: 'Policy ByKey',
        live: true,
        sources: { main: { connection: 'conn-1', default: true } },
        auth: {
          signUp: 'invite',
          rows: 'policy',
          public: { read: ['secret_ticket'], ...(byKey.length ? { byKey } : {}) },
          roles: { staff: { read: ['secret_ticket'] } },
        },
        resources: { secret_ticket: {} },
        views: { tickets: { kind: 'list', from: 'secret_ticket', roles: ['staff'] } },
        home: 'tickets',
      },
      'policy bykey',
    );
    const policy = createAppPolicyContext<IncomingMessage>({
      app,
      resources: resources as never,
      sourceConnections: new Map([['main', 'conn-1']]),
      verifySession: async () => null,
      resolveRows: () => ({ secret_ticket: true }),
      resolvePublicRows: () => ({ secret_ticket: true }),
    });
    let statusCode = 0;
    let hubRequested = false;
    const req = { method: 'GET', headers: {} } as unknown as IncomingMessage;
    const resObj = {
      headersSent: false,
      writableEnded: false,
      writeHead(code: number) {
        statusCode = code;
      },
      setHeader() {},
      end() {
        resObj.writableEnded = true;
      },
    };
    const res = resObj as unknown as ServerResponse;
    const appHost = { app: { app, sources: {} } };
    const registry = {
      list: () => [{ id: 'conn-1', name: 'conn-1' }],
      open: async () => {
        hubRequested = true;
      },
      dialedAdapter: () => undefined,
      configOf: () => undefined,
      onAdapterDialed: () => () => {},
    };
    ensureAppLive(registry as never, appHost as never);
    const handled = await policy.withContext(req, (policyContext) =>
      liveRoute({
        req,
        res,
        path: '/api/live',
        url: new URL('http://127.0.0.1/api/live?app=policy-bykey'),
        identity: {},
        bound: { trustedProxies: [] },
        appHosts: [appHost],
        registry,
        policyContext,
        policy,
      } as never),
    );
    return { handled, statusCode, hubRequested };
  };

  // When secret_ticket is public.byKey, liveRoute skips it -> no hub requested, 204 live-off!
  const withByKey = await runCase(['secret_ticket']);
  assert.equal(withByKey.handled, true);
  assert.equal(withByKey.hubRequested, false, 'public.byKey table must not be subscribed to live hub for public principals');
  assert.equal(withByKey.statusCode, 204);

  // Control: when secret_ticket is NOT in byKey, liveRoute attempts to open the hub for conn-1.
  const withoutByKey = await runCase([]);
  assert.equal(withoutByKey.handled, true);
  assert.equal(withoutByKey.hubRequested, true, 'ordinary public table should request connection hub');
});

/* ---------- H4: Federated IdP step-up evidence durability ---------- */

test('H4: federated IdP step-up evidence survives signInState reset and fails closed when missing or unreadable', async () => {
  resetSignInState();
  const { adapter, rows } = memoryVerificationAdapter();
  const idpRows = new Map<string, Record<string, unknown>>();
  const combinedAdapter = {
    async create({ model, data, forceAllowId }: { model: string; data: Record<string, unknown>; forceAllowId?: boolean }) {
      if (model === IDP_SESSION_MODEL) {
        idpRows.set(String(data.sessionId), { ...data });
        return data;
      }
      return adapter.create({ model, data, forceAllowId });
    },
    async findOne<T>({ model, where }: { model: string; where: { field: string; value: unknown; operator?: string }[] }) {
      if (model === IDP_SESSION_MODEL) {
        const sid = where.find((w) => w.field === 'sessionId')?.value;
        return (typeof sid === 'string' ? (idpRows.get(sid) ?? null) : null) as T | null;
      }
      return adapter.findOne<T>({ model, where });
    },
    deleteMany: adapter.deleteMany.bind(adapter),
  };
  let failDb = false;
  const evidence = new WeakMap<object, any>();
  const { hooks, stepUp } = identityHooks({
    signUp: 'open',
    roles: new Set(['member']),
    mapping: {},
    providers: new Map(),
    evidence,
    audit: () => ({ transaction: async (fn: any) => fn(), write: async () => {} }) as never,
    APIError: class extends Error {} as never,
    appName: 'Test App',
    adapter: async () => {
      if (failDb) throw new Error('db unreachable');
      return combinedAdapter;
    },
  });

  const ctx = {
    context: {
      adapter: combinedAdapter,
      internalAdapter: {
        findUserById: async () => null,
        findAccounts: async () => [],
        deleteAccount: async () => {},
        deleteUserSessions: async () => {},
        deleteSession: async () => {},
        updateUser: async () => {},
      },
    },
  };
  const authInstantSec = Math.floor(Date.now() / 1000) - 30;
  // Case 1: IdP sign-in WITH MFA/auth_time -> persisted and recovered after cache clear.
  evidence.set(ctx, {
    provider: { name: 'corp', kind: 'oidc', mfa: ['mfa'] },
    token: 'oidc:corp',
    issuer: 'https://idp.example',
    subject: 'sub-1',
    claims: { auth_time: authInstantSec, amr: ['pwd', 'mfa'] },
    email: 'ada@example.test',
    emailVerified: true,
  });
  await hooks.session.create.after({ id: 'sess-mfa', expiresAt: new Date(Date.now() + 3600_000), token: 't1' }, ctx as never);

  // Case 2: IdP sign-in WITHOUT MFA -> stepUpAt is null; must STILL return { provider: 'corp', at: null } after cache clear!
  evidence.set(ctx, {
    provider: { name: 'corp', kind: 'oidc', mfa: ['mfa'] },
    token: 'oidc:corp',
    issuer: 'https://idp.example',
    subject: 'sub-2',
    claims: { auth_time: authInstantSec, amr: ['pwd'] },
    email: 'bob@example.test',
    emailVerified: true,
  });
  await hooks.session.create.after({ id: 'sess-nomfa', expiresAt: new Date(Date.now() + 3600_000), token: 't2' }, ctx as never);

  // Wipe in-memory signInState cache (simulating restart or cache eviction).
  resetSignInState();

  assert.deepEqual(await stepUp.evidence('sess-mfa'), { provider: 'corp', at: authInstantSec * 1000 });
  assert.deepEqual(await stepUp.evidence('sess-nomfa'), { provider: 'corp', at: null });
  assert.equal(await stepUp.evidence('non-idp-session'), undefined);

  // Case 3: verification row missing for known idpSession -> fails closed to { provider, at: null }.
  resetSignInState();
  rows.clear();
  assert.deepEqual(await stepUp.evidence('sess-mfa'), { provider: 'corp', at: null });

  // Case 4: DB error -> fails closed with at: null (never undefined!).
  resetSignInState();
  failDb = true;
  const failed = await stepUp.evidence('sess-mfa');
  assert.ok(failed !== undefined && failed.at === null);
});

/* ---------- H5: OAuth consent role narrowing & embed restriction ---------- */

test('H5: OAuth consent intersects tokenable roles with session roles and blocks embed-opened sessions', async (t) => {
  resetSignInState();
  const app = parseAppConfig(
    {
      id: 'oauth-app',
      name: 'OAuth App',
      auth: { signUp: 'invite', roles: { reader: { read: ['item'] }, editor: { read: ['item'], write: ['item'] } } },
      api: { version: 1, integers: 'number', requestsPerMinute: 60, roles: ['reader', 'editor'], resources: { item: { fields: ['id'] } } },
      resources: { item: { access: 'write' } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'oauth app',
  );
  const clientId = `twc1.${randomUUID()}`;
  const redirectUri = 'https://client.example/cb';
  let currentProof: VerifiedSessionInstance = {
    identity: { id: 'u-1', who: 'ada@example.test', role: 'reader' },
    sessionId: 'sess-narrowed',
    expiresAt: Date.now() + 3600_000,
  };
  let isEmbed = false;
  let issuedCodeCount = 0;
  const store = async (work: any) => {
    const gen = work({
      client: 'auth_oauth_client',
      credential: 'auth_oauth_credential',
      grant: 'auth_oauth_grant',
      token: 'auth_api_token',
    });
    let next = gen.next();
    while (!next.done) {
      const step = next.value as { kind: string; sql?: string; accountId?: string; params?: unknown[] };
      if (step.kind === 'eligible') {
        // Account has BOTH reader and editor in DB, while session only holds 'reader'!
        next = gen.next({ accountId: step.accountId ?? 'u-1', roles: ['reader', 'editor'] });
      } else if (step.kind === 'all' && step.sql?.includes('auth_oauth_client')) {
        next = gen.next([
          { client_id: clientId, name: 'Demo', redirect_uris_json: JSON.stringify([redirectUri]), created_at: 1, consented_at: null },
        ]);
      } else if (step.kind === 'run' && step.sql?.includes('UPDATE auth_oauth_client')) {
        next = gen.next(1);
      } else if (step.kind === 'run' && step.sql?.includes('INSERT INTO auth_oauth_credential')) {
        issuedCodeCount++;
        next = gen.next(1);
      } else if (step.kind === 'run') {
        next = gen.next(0);
      } else {
        next = gen.next([]);
      }
    }
    return next.value;
  };
  let serverDoor!: ReturnType<typeof createOAuthServer>;
  const origin = await serveHandler(t, (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    return serverDoor.handle(req, res, u.pathname.replace(/^\/api\/auth\/oauth/, ''));
  });
  serverDoor = createOAuthServer({
    app,
    config: { kind: 'oauth', name: 'oa', apps: ['oauth-app'], roles: ['reader', 'editor'] },
    origin,
    under: '',
    home: '',
    store: store as never,
    sessionInstance: async () => currentProof,
    isEmbedSession: async () => isEmbed,
    trustedOrigins: [origin],
  });

  // Start authorize to create a pending request id.
  const challenge = 'A'.repeat(43);
  const authRes = await fetch(
    `${origin}/api/auth/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=st1&resource=${encodeURIComponent(`${origin}/api/apps/oauth-app/v1`)}`,
    { redirect: 'manual' },
  );
  assert.equal(authRes.status, 303);
  const requestId = new URL(authRes.headers.get('location')!, origin).searchParams.get('authorize')!;

  // consentView must only offer 'reader' (intersected with session's role), NOT 'editor'!
  const viewRes = await fetch(`${origin}/api/auth/oauth/consent?request=${requestId}`);
  assert.equal(viewRes.status, 200);
  const viewBody = (await viewRes.json()) as { roles: string[]; nonce: string };
  assert.deepEqual(viewBody.roles, ['reader']);

  // Submitting 'editor' on POST consent must be rejected (400).
  const escalateRes = await fetch(`${origin}/api/auth/oauth/consent`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request: requestId, nonce: viewBody.nonce, decision: 'allow', role: 'editor' }).toString(),
  });
  assert.equal(escalateRes.status, 400);
  assert.equal(issuedCodeCount, 0);

  // Embed-opened session must be rejected with 403 on POST consent.
  isEmbed = true;
  const authRes2 = await fetch(
    `${origin}/api/auth/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=st2&resource=${encodeURIComponent(`${origin}/api/apps/oauth-app/v1`)}`,
    { redirect: 'manual' },
  );
  const requestId2 = new URL(authRes2.headers.get('location')!, origin).searchParams.get('authorize')!;
  const viewRes2 = await fetch(`${origin}/api/auth/oauth/consent?request=${requestId2}`);
  const viewBody2 = (await viewRes2.json()) as { nonce: string };
  const embedConsentRes = await fetch(`${origin}/api/auth/oauth/consent`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request: requestId2, nonce: viewBody2.nonce, decision: 'allow', role: 'reader' }).toString(),
  });
  assert.equal(embedConsentRes.status, 403);
  assert.equal(issuedCodeCount, 0);
});

/* ---------- H6 & M4: storeObserver proof.expiresAt check + accountProfile basePath/absoluteMs/ban ---------- */

test('H6: sqliteObserver and postgresObserver reject proofs past proof.expiresAt even if DB row slid forward', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, banned INTEGER);
    CREATE TABLE "session" (id TEXT PRIMARY KEY, userId TEXT NOT NULL, expiresAt TEXT NOT NULL, createdAt TEXT NOT NULL, impersonatedBy TEXT);
  `);
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const created = new Date(Date.now() - 10_000).toISOString();
  db.prepare('INSERT INTO "user"(id, banned) VALUES (?, 0)').run('u-1');
  db.prepare('INSERT INTO "session"(id, userId, expiresAt, createdAt, impersonatedBy) VALUES (?, ?, ?, ?, NULL)').run(
    's-1',
    'u-1',
    future,
    created,
  );
  const expiredProof: VerifiedSessionInstance = {
    identity: { id: 'u-1', who: 'ada@example.test' },
    sessionId: 's-1',
    expiresAt: Date.now() - 1_000,
  };
  assert.throws(() => sqliteObserver(db).checkSession(expiredProof));

  const pgPool: PgQuery = {
    query: (async () => ({
      rows: [
        {
          userId: 'u-1',
          expiresAt: Date.now() + 3_600_000,
          createdAt: Date.now() - 10_000,
          impersonatedBy: null,
          banned: false,
          token: 'tok-1',
        },
      ],
      fields: [],
      rowCount: 1,
    })) as unknown as PgQuery['query'],
  };
  await assert.rejects(async () => {
    await postgresObserver(pgPool).checkSession(expiredProof);
  });
  db.close();
});

test('M4 & H6: accountProfile works under basePath and rejects banned or absoluteMs-expired sessions', async (t) => {
  let state: { banned?: boolean; createdAt: Date; expiresAt: Date } = {
    banned: false,
    createdAt: new Date(Date.now() - 1_000),
    expiresAt: new Date(Date.now() + 60_000),
  };
  const api: AccountProfileApi = {
    getSession: async () => ({
      user: { id: 'ada', name: 'Ada', email: 'ada@example.test', banned: state.banned },
      session: { createdAt: state.createdAt, expiresAt: state.expiresAt },
    }),
    listUserAccounts: async () => [{ userId: 'ada', providerId: 'credential' }],
    updateUser: async () => ({ status: true }),
  };
  let handler!: ReturnType<typeof createAccountProfileHandler>;
  const origin = await serveHandler(t, (req, res) => handler(req, res));
  handler = createAccountProfileHandler({
    appId: 'profile-app',
    basePath: '/portal',
    absoluteMs: 10_000,
    trustedOrigins: [origin],
    api,
    headers: (h) => {
      const out = new Headers();
      for (const [k, v] of Object.entries(h)) if (typeof v === 'string') out.set(k, v);
      return out;
    },
  });

  const ok = await fetch(`${origin}/portal/api/auth/profile?app=profile-app`, {
    headers: { origin, cookie: 'c=1', 'x-mistri-account': 'ada' },
  });
  assert.equal(ok.status, 200);

  // Banned account rejected with 401.
  state.banned = true;
  const bannedRes = await fetch(`${origin}/portal/api/auth/profile?app=profile-app`, {
    headers: { origin, cookie: 'c=1', 'x-mistri-account': 'ada' },
  });
  assert.equal(bannedRes.status, 401);

  // Session past absoluteMs rejected with 401 even though sliding expiresAt is in the future.
  state = { banned: false, createdAt: new Date(Date.now() - 30_000), expiresAt: new Date(Date.now() + 60_000) };
  const absExpired = await fetch(`${origin}/portal/api/auth/profile?app=profile-app`, {
    headers: { origin, cookie: 'c=1', 'x-mistri-account': 'ada' },
  });
  assert.equal(absExpired.status, 401);
});

/* ---------- H10: compileCapturedTenantMatcher WeakSet scoping ---------- */

test('H10: compileCapturedTenantMatcher does not share verifiedFrozen across different subtrees', () => {
  const matcher = compileCapturedTenantMatcher({ a: { x: 1 }, b: { y: 2 } });
  const sharedFrozen = Object.freeze({ x: 1 });
  assert.equal(matcher({ a: sharedFrozen, b: Object.freeze({ y: 2 }) }), true);
  assert.equal(matcher({ a: sharedFrozen, b: sharedFrozen }), false, 'frozen subtree verified for property a must not satisfy property b');

  const arrMatcher = compileCapturedTenantMatcher([[1], [2]]);
  const frozenOne = Object.freeze([1]);
  assert.equal(arrMatcher([frozenOne, Object.freeze([2])]), true);
  assert.equal(arrMatcher([frozenOne, frozenOne]), false, 'frozen array verified for index 0 must not satisfy index 1');
});

/* ---------- M9: postgresApiTokenObservation DB timeout classification ---------- */

test('M9: postgresApiTokenObservation maps PG timeout/connection errors to ApiTokenStoreUnavailable and preserves SQL refusals', async () => {
  const app = parseAppConfig(
    {
      id: 'pg-tok',
      name: 'PG Tok',
      auth: { signUp: 'invite', roles: { reader: { read: ['item'] } } },
      api: { version: 1, integers: 'number', requestsPerMinute: 60, roles: ['reader'], resources: { item: { fields: ['id'] } } },
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'pg tok',
  );
  const schema: DatabaseSchema = {
    label: 'PG',
    dialect: 'postgres',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [{ name: 'id', type: 'text', primaryKey: true, nullable: false }],
      },
    ],
  };
  const storeId = randomUUID();
  const fakeCred = mintApiTokenSecret(app.id, randomUUID()).token;

  const makeClient = (onQuery: (sql: string) => never): PgQuery => ({
    query: (async (sql: string | { text: string }) => {
      onQuery(typeof sql === 'string' ? sql : sql.text);
    }) as PgQuery['query'],
  });

  // Statement timeout (SQLSTATE 57014) -> ApiTokenStoreUnavailable (-> 503).
  const timeoutError = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014', severity: 'ERROR' });
  await assert.rejects(
    observePostgresAccountToken(
      makeClient(() => {
        throw timeoutError;
      }),
      new TransactionOperations(),
      { app, schema, storeId, assertCurrent: () => {}, tableLocked: true },
      fakeCred,
      () => 1500,
    ),
    (err: unknown) => err instanceof ApiTokenStoreUnavailable,
  );

  // Connection terminated -> ApiTokenStoreUnavailable (-> 503).
  await assert.rejects(
    observePostgresAccountToken(
      makeClient(() => {
        throw new Error('Connection terminated unexpectedly');
      }),
      new TransactionOperations(),
      { app, schema, storeId, assertCurrent: () => {}, tableLocked: true },
      fakeCred,
      () => 1500,
    ),
    (err: unknown) => err instanceof ApiTokenStoreUnavailable,
  );

  // Non-transient contract error (25P01 no active tx) -> opaque refusal (NOT ApiTokenStoreUnavailable).
  const noTxError = Object.assign(new Error('LOCK TABLE can only be used in transaction blocks'), { code: '25P01', severity: 'ERROR' });
  await assert.rejects(
    observePostgresAccountToken(
      makeClient(() => {
        throw noTxError;
      }),
      new TransactionOperations(),
      { app, schema, storeId, assertCurrent: () => {}, tableLocked: true },
      fakeCred,
      () => 1500,
    ),
    (err: unknown) =>
      !(err instanceof ApiTokenStoreUnavailable) && /PostgreSQL API token observation is unavailable/.test((err as Error).message),
  );
  void encodeApiTokenStoreBinding;
  void API_TOKEN_STORE_ID;
});

/* ---------- M14: SCIM directory().apply() handling invited memberships & linked invitations ---------- */

test('M14: SCIM directory().apply() revokes linked tenant_invitation and inserts fresh active membership on activation', async (t) => {
  const f = await tenantAdministrationFixture(t);
  provisionSqliteTenantInvitations(f.path, f.binding);
  const policy: AdministrationPolicy = {
    id: 'operators',
    version: 'v1',
    maxMembershipLifetimeMs: 86_400_000,
    operators: [
      {
        accountId: f.users.operator.accountId,
        tenants: ['north'],
        operations: ADMINISTRATION_OPERATIONS,
        roles: ['reader', 'manager'],
      },
    ],
  };
  const service = await openSqliteTenantAdministration({
    path: f.path,
    binding: f.binding,
    auth: f.auth,
    policy,
    deployment: 'test',
    maxLifetimeMs: 30_000,
    directories: { 'north-scim': 'north' },
  });
  f.addCleanup(service.retire);
  const opened = await service.open(f.users.operator.request, { expectedAccount: f.users.operator.accountId });
  assert.ok(opened);
  await service.execute(f.users.operator.request, {
    expectedAccount: f.users.operator.accountId,
    context: opened.context,
    idempotencyKey: 'create-north',
    intent: { operation: 'createTenant', tenantId: 'north' },
  });

  // Seed an invited membership with a linked pending invitation for target user.
  const invitedMembershipId = randomUUID();
  const invitationId = randomUUID();
  const now = Date.now();
  const digest1 = 'a'.repeat(64);
  f.db
    .prepare(
      `INSERT INTO "${TENANT_TABLES.membership}" (id, tenant_id, account_id, status, version, roles_json, valid_until, kind)
       VALUES (?, 'north', ?, 'invited', '1', '["reader"]', ?, 'member')`,
    )
    .run(invitedMembershipId, f.users.target.accountId, now + 86_400_000);
  f.db
    .prepare(
      `INSERT INTO "${INVITATION_TABLES.invitation}" (invitation_id, version, tenant_id, membership_id, account_id, inviter_id, issuance_operation, roles_json, expected_tenant_version, policy_id, policy_version, created_at, redeem_until, valid_until, status, digest)
       VALUES (?, '1', 'north', ?, ?, ?, 'issueInvitation', '["reader"]', '1', 'operators', 'v1', ?, ?, ?, 'pending', ?)`,
    )
    .run(
      invitationId,
      invitedMembershipId,
      f.users.target.accountId,
      f.users.operator.accountId,
      now,
      now + 3600_000,
      now + 86_400_000,
      digest1,
    );

  const applied = await service.directory!('north-scim').apply(f.users.target.accountId, ['manager']);
  assert.equal(applied, true);

  const invRow = f.db
    .prepare(`SELECT status, version FROM "${INVITATION_TABLES.invitation}" WHERE invitation_id = ?`)
    .get(invitationId) as {
    status: string;
    version: string;
  };
  assert.equal(invRow.status, 'revoked', 'linked invitation must be revoked when SCIM activates an invited account');

  const oldMember = f.db.prepare(`SELECT status FROM "${TENANT_TABLES.membership}" WHERE id = ?`).get(invitedMembershipId) as {
    status: string;
  };
  assert.equal(oldMember.status, 'revoked', 'old invited membership reservation must be revoked');

  const activeMembers = f.db
    .prepare(
      `SELECT id, status, roles_json FROM "${TENANT_TABLES.membership}" WHERE tenant_id = 'north' AND account_id = ? AND status = 'active'`,
    )
    .all(f.users.target.accountId) as Array<{ id: string; status: string; roles_json: string }>;
  assert.equal(activeMembers.length, 1);
  assert.notEqual(activeMembers[0].id, invitedMembershipId, 'SCIM activation must insert a fresh active membership row');
  assert.deepEqual(JSON.parse(activeMembers[0].roles_json), ['manager']);

  // Also test revoking an invited account via SCIM (roles = null).
  const invited2 = randomUUID();
  const inv2 = randomUUID();
  const otherAccount = 'scim-invited-revoke';
  const digest2 = 'b'.repeat(64);
  f.db
    .prepare(
      `INSERT INTO "${TENANT_TABLES.membership}" (id, tenant_id, account_id, status, version, roles_json, valid_until, kind)
       VALUES (?, 'north', ?, 'invited', '1', '["reader"]', ?, 'member')`,
    )
    .run(invited2, otherAccount, now + 86_400_000);
  f.db
    .prepare(
      `INSERT INTO "${INVITATION_TABLES.invitation}" (invitation_id, version, tenant_id, membership_id, account_id, inviter_id, issuance_operation, roles_json, expected_tenant_version, policy_id, policy_version, created_at, redeem_until, valid_until, status, digest)
       VALUES (?, '1', 'north', ?, ?, ?, 'issueInvitation', '["reader"]', '1', 'operators', 'v1', ?, ?, ?, 'pending', ?)`,
    )
    .run(inv2, invited2, otherAccount, f.users.operator.accountId, now, now + 3600_000, now + 86_400_000, digest2);

  assert.equal(await service.directory!('north-scim').apply(otherAccount, null), true);
  const inv2Row = f.db.prepare(`SELECT status FROM "${INVITATION_TABLES.invitation}" WHERE invitation_id = ?`).get(inv2) as {
    status: string;
  };
  assert.equal(inv2Row.status, 'revoked', 'linked invitation must be revoked when SCIM revokes an invited account');
});

/* ---------- M15: tenantAssistant forwarded() propagates TenantHostIntent ---------- */

test('M15: tenantAssistant propagates TenantHostIntent onto synthetic forwarded() requests', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave3-assistant-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = parseAppConfig(
    {
      id: 'assist-app',
      name: 'Assist App',
      sources: { business: { connection: 'conn-1' } },
      auth: { signUp: 'invite', rows: 'tenant', roles: { member: { read: ['item'] } } },
      assistant: { roles: ['member'] },
      resources: { item: { owner: 'tenant' } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'assist app',
  );
  const seenIntents: unknown[] = [];
  const assistant = createTenantAssistant({
    app,
    where: { path: join(dir, 'business.db') },
    binding: () => ({ host: '127.0.0.1', port: 80, allowedHosts: ['north.example.test'], trustedProxies: [] }),
    dispatch: (req, res) => {
      seenIntents.push(getTenantHostIntent(req));
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'stop' }));
    },
  });

  const router = createTenantHostRouter([Object.freeze({ host: 'north.example.test', app: 'assist-app', tenant: 'north' })]);
  t.after(async () => {
    await assistant.close();
    router.close();
  });
  const incoming = Object.assign(Readable.from([]), {
    method: 'GET',
    url: '/api/assistant?app=assist-app',
    headers: {
      host: 'north.example.test',
      origin: 'http://north.example.test',
      'sec-fetch-site': 'same-origin',
      [TENANT_HTTP_HEADERS.app]: 'assist-app',
      [TENANT_HTTP_HEADERS.account]: 'u-1',
      [TENANT_HTTP_HEADERS.tab]: 'tab-1',
      [TENANT_HTTP_HEADERS.context]: 'ctx-1',
      [TENANT_HTTP_HEADERS.revision]: '1',
    },
    rawHeaders: [
      'host',
      'north.example.test',
      'origin',
      'http://north.example.test',
      'sec-fetch-site',
      'same-origin',
      TENANT_HTTP_HEADERS.app,
      'assist-app',
      TENANT_HTTP_HEADERS.account,
      'u-1',
      TENANT_HTTP_HEADERS.tab,
      'tab-1',
      TENANT_HTTP_HEADERS.context,
      'ctx-1',
      TENANT_HTTP_HEADERS.revision,
      '1',
    ],
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage;
  assert.equal(router.accept(incoming), true);
  const intent = getTenantHostIntent(incoming);
  assert.ok(intent);

  const resObj = {
    headersSent: false,
    writableEnded: false,
    writeHead() {},
    setHeader() {},
    end() {
      resObj.writableEnded = true;
    },
  };
  const res = resObj as unknown as ServerResponse;

  await assistant.handle(incoming, res, new URL('http://north.example.test/api/assistant?app=assist-app'), '/api/assistant');
  assert.ok(seenIntents.length >= 1, 'forwarded request must reach dispatch');
  assert.equal(seenIntents[0], intent, 'synthetic forwarded() request must inherit parent TenantHostIntent');
});

/* ---------- H22: tenantMail pre-body signature check + canonical lowercase replay key ---------- */

test('H22: tenantMail rejects unsigned requests before reading body and canonicalizes uppercase replay signatures', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave3-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mailPath = join(dir, 'mail.db');
  new DatabaseSync(mailPath).close();
  provisionSqliteMailStore(mailPath);
  const inboundSecret = 'mail-inbound-secret-value';
  const nowMs = 1_700_000_000_000;
  const app = parseAppConfig(
    {
      id: 'mail-app',
      name: 'Mail App',
      sources: { business: { connection: 'conn-1' } },
      auth: { signUp: 'invite', rows: 'tenant', roles: { agent: { read: ['ticket'] } } },
      resources: { ticket: { owner: 'tenant' } },
      views: { tickets: { kind: 'list', from: 'ticket' } },
      home: 'tickets',
    },
    'mail app',
  );
  const mail = await openTenantMail({
    runtime: {
      app,
      target: { sqlite: mailPath },
      mail: { receive: { command: { id: 'intake', version: 1 }, runAs: 'mailer' } },
      commands: {},
      principals: new Map([['mailer', ['agent']]]),
      tenants: async () => [],
      deliver: async () => {
        throw new Error('no tenant');
      },
    } as never,
    service: {
      name: 'smtp',
      from: 'help@example.test',
      inbound: { secret: inboundSecret, domain: 'in.example.test' },
    } as never,
    baseURL: 'https://desk.example.test',
    now: () => nowMs,
    warn: () => {},
  });
  t.after(async () => {
    await mail.stop();
  });

  // 1. Pre-body check: missing/invalid signature headers must return 401 WITHOUT reading body chunks!
  let bodyRead = false;
  const unreadStream = new Readable({
    read() {
      bodyRead = true;
      this.push(Buffer.from('should-not-be-read'));
      this.push(null);
    },
  });
  const unsignedReq = Object.assign(unreadStream, {
    method: 'POST',
    url: MAIL_INBOUND_PATH,
    headers: { 'content-type': 'application/json' },
  }) as unknown as IncomingMessage;
  let unsignedStatus = 0;
  const res1Obj = {
    headersSent: false,
    writeHead(code: number) {
      unsignedStatus = code;
      res1Obj.headersSent = true;
    },
    end() {},
  };
  const res1 = res1Obj as unknown as ServerResponse;
  await mail.handle(unsignedReq, res1, new URL(`https://desk.example.test${MAIL_INBOUND_PATH}`));
  assert.equal(unsignedStatus, 401);
  assert.equal(bodyRead, false, 'unsigned mail webhook must be rejected before reading the request body');

  // 2. Canonical lowercase replay key: same delivery with UPPERCASE hex signature must be rejected as 409 replay!
  const payload = Buffer.from(
    JSON.stringify({
      recipient: 'acme@in.example.test',
      from: { address: 'customer@outside.test' },
      to: [{ address: 'acme@in.example.test' }],
      subject: 'Hi',
      text: 'Hello',
      messageId: '<msg-1@outside.test>',
    }),
    'utf8',
  );
  const ts = String(Math.floor(nowMs / 1000));
  const hexLower = createHmac('sha256', inboundSecret)
    .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), payload]))
    .digest('hex');

  const sendSigned = async (sigHex: string) => {
    const req = Object.assign(Readable.from([payload]), {
      method: 'POST',
      url: MAIL_INBOUND_PATH,
      headers: {
        'content-type': 'application/json',
        'content-length': String(payload.length),
        'x-mistri-timestamp': ts,
        'x-mistri-signature': `v1=${sigHex}`,
      },
    }) as unknown as IncomingMessage;
    let code = 0;
    const resObjInner = {
      headersSent: false,
      writeHead(c: number) {
        code = c;
        resObjInner.headersSent = true;
      },
      end() {},
    };
    const res = resObjInner as unknown as ServerResponse;
    await mail.handle(req, res, new URL(`https://desk.example.test${MAIL_INBOUND_PATH}`));
    return code;
  };

  const firstCode = await sendSigned(hexLower);
  assert.equal(firstCode, 404, 'first delivery verifies signature and proceeds to routing/delivery');
  const replayUpperCode = await sendSigned(hexLower.toUpperCase());
  assert.equal(replayUpperCode, 409, 'uppercase hex variant of same signature must be rejected as a 409 replay');

  // 3. Bounded large-body semaphore: 5th concurrent inbound body returns 503 with retry-after without reading body.
  const openStreams: Readable[] = [];
  const pendingHandlers: Promise<boolean>[] = [];
  for (let i = 0; i < 4; i++) {
    const slow = new Readable({ read() {} });
    openStreams.push(slow);
    const req = Object.assign(slow, {
      method: 'POST',
      url: MAIL_INBOUND_PATH,
      headers: {
        'content-type': 'application/json',
        'x-mistri-timestamp': ts,
        'x-mistri-signature': `v1=${'0'.repeat(64)}`,
      },
    }) as unknown as IncomingMessage;
    const res = { headersSent: false, writeHead() {}, end() {} } as unknown as ServerResponse;
    pendingHandlers.push(mail.handle(req, res, new URL(`https://desk.example.test${MAIL_INBOUND_PATH}`)));
  }
  let fifthStatus = 0;
  let fifthRetryAfter = '';
  let fifthRead = false;
  const fifthStream = new Readable({
    read() {
      fifthRead = true;
      this.push(null);
    },
  });
  const fifthReq = Object.assign(fifthStream, {
    method: 'POST',
    url: MAIL_INBOUND_PATH,
    headers: {
      'content-type': 'application/json',
      'x-mistri-timestamp': ts,
      'x-mistri-signature': `v1=${'0'.repeat(64)}`,
    },
  }) as unknown as IncomingMessage;
  const fifthRes = {
    headersSent: false,
    writeHead(code: number, hdrs?: Record<string, string>) {
      fifthStatus = code;
      fifthRetryAfter = hdrs?.['retry-after'] ?? '';
    },
    end() {},
  } as unknown as ServerResponse;
  await mail.handle(fifthReq, fifthRes, new URL(`https://desk.example.test${MAIL_INBOUND_PATH}`));
  assert.equal(fifthStatus, 503);
  assert.equal(fifthRetryAfter, '5');
  assert.equal(fifthRead, false);
  for (const s of openStreams) s.push(null);
  await Promise.all(pendingHandlers);
});

/* ---------- L4, L6, L10: trustedProxies rate-limit keys, admission cache index cleanup, writeRuntime actingRoles ---------- */

test('L4: homeRealm and backchannelLogout key rate limits by clientAddress(req, trustedProxies)', async () => {
  const proxies = parseTrustedProxies(['127.0.0.1/32']).ranges;
  const realm = homeRealm([{ name: 'corp', kind: 'oidc', domains: ['corp.example'] } as never], proxies);
  const callRealm = async (forwardedFor: string) => {
    const body = Buffer.from(JSON.stringify({ email: 'a@corp.example' }));
    const req = Object.assign(Readable.from([body]), {
      method: 'POST',
      headers: { 'x-forwarded-for': forwardedFor },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as IncomingMessage;
    let statusCode = 200;
    const resObjInner = {
      statusCode: 200,
      setHeader() {},
      end() {
        statusCode = resObjInner.statusCode;
      },
    };
    const res = resObjInner as unknown as ServerResponse;
    await realm(req, res);
    return statusCode;
  };
  for (let i = 0; i < 60; i++) assert.equal(await callRealm('203.0.113.10'), 200);
  assert.equal(await callRealm('203.0.113.10'), 429, 'client A hits per-client limit');
  assert.equal(await callRealm('203.0.113.11'), 200, 'distinct client B behind trusted proxy has its own bucket');

  const logout = backchannelLogout({
    providers: new Map([['corp', { verifyLogoutToken: async () => ({ iss: 'https://idp', jti: randomUUID() }) }]]),
    context: async () => ({}) as LogoutContext,
    where: 'test',
    trustedProxies: proxies,
  });
  const callLogout = async (forwardedFor: string) => {
    const req = Object.assign(Readable.from([]), {
      method: 'POST',
      headers: { 'x-forwarded-for': forwardedFor, 'content-type': 'text/plain' },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as IncomingMessage;
    let statusCode = 200;
    const resObjInner = {
      statusCode: 200,
      setHeader() {},
      end() {
        statusCode = resObjInner.statusCode;
      },
    };
    const res = resObjInner as unknown as ServerResponse;
    await logout(req, res, 'corp');
    return statusCode;
  };
  for (let i = 0; i < 120; i++) assert.equal(await callLogout('198.51.100.1'), 400);
  assert.equal(await callLogout('198.51.100.1'), 429);
  assert.equal(await callLogout('198.51.100.2'), 400, 'distinct client behind trusted proxy is not throttled by another client');
});

test('L6: endAdmissionSession removes entries via deleteLocal without leaking reverse indexes', () => {
  const identity = {
    appId: 'adm-app',
    storeId: 'store-1',
    canonicalPath: '/tmp/adm.db',
    source: { id: 'main', connection: 'conn-1' },
  };
  const cache = createAdmissionCache(identity, 'dep-1');
  const req1 = {};
  const req2 = {};
  noteAdmissionSession(req1, 'sess-a');
  noteAdmissionSession(req2, 'sess-b');
  const k1 = cache.find(req1, 'u-1', 't-1').key!;
  const k2 = cache.find(req2, 'u-2', 't-1').key!;
  const evidence = { validUntil: Date.now() + 60_000 } as never;
  cache.keep(k1, evidence);
  cache.keep(k2, evidence);
  assert.ok(cache.find(req1, 'u-1', 't-1').evidence);
  endAdmissionSession('sess-a');
  assert.equal(cache.find(req1, 'u-1', 't-1').evidence, undefined);
  assert.ok(cache.find(req2, 'u-2', 't-1').evidence);
  cache.retire();
});

test('L10: tenantWriteRuntime grants fixed actions from actingRoles rather than broad principalRoles', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave3-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'business.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE physical_ticket (id TEXT NOT NULL PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL)`);
  db.prepare(`INSERT INTO physical_ticket VALUES ('t1', 'north', 'open')`).run();
  const { provisionSqliteTenantStore, createSqliteTenantAdministration } =
    await import('../packages/mistri/src/server/tenant/tenantStore.js');
  const source = { id: 'business', connection: 'conn-1' };
  const binding = { appId: 'write-app', source, storeId: 'store-1' };
  provisionSqliteTenantStore(dbPath, binding);
  const ops = new TransactionOperations();
  db.exec('BEGIN IMMEDIATE');
  const admin = createSqliteTenantAdministration(db, ops, binding);
  await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
  await admin.putMembership({
    membershipId: 'm-1',
    tenantId: 'north',
    accountId: 'u-1',
    status: 'active',
    roles: ['viewer', 'approver'],
    validUntil: Date.now() + 3600_000,
    expectedVersion: null,
  });
  await ops.finish();
  db.exec('COMMIT');
  db.exec('BEGIN');
  const physicalSchema = readSqliteReadCatalog(db).schema;
  db.exec('COMMIT');
  db.close();
  const resources = { ticket: 'physical_ticket' };
  const catalog = appResourceCatalog(physicalSchema, resources);
  const ownership = captureTenantOwnership({
    appId: binding.appId,
    source: binding.source,
    physicalSchema,
    schema: catalog.schema,
    resources,
    ownership: { ticket: { kind: 'tenant', column: 'tenant_id' } },
  });

  const app = parseAppConfig(
    {
      id: 'write-app',
      name: 'Write App',
      auth: {
        signUp: 'invite',
        rows: 'tenant',
        roles: {
          viewer: { read: ['ticket'] },
          approver: { read: ['ticket'], actions: { ticket: ['approve'] } },
        },
      },
      sources: { business: { connection: source.connection } },
      resources: {
        ticket: {
          physical: 'physical_ticket',
          owner: 'tenant',
          access: 'write',
          actions: { approve: { label: 'Approve', set: { status: 'approved' } } },
        },
      },
      views: { tickets: { kind: 'list', from: 'ticket' } },
      home: 'tickets',
    },
    'write app',
  );
  const reader = openSqliteTenantReadSource(dbPath, ownership, binding);
  const writer = await openSqliteTenantWriteSource(dbPath, ownership, binding);
  const runtime = createTenantWriteRuntime<object>({
    app,
    reader,
    writer,
    deployment: 'test',
    roles: ['viewer', 'approver'],
    maxLifetimeMs: 60_000,
    verifySession: withTenantApiRequests(() => ({ id: 'u-1', who: 'ada@example.test', role: 'viewer,approver' })),
    resolveMembershipRows: () => ({ ticket: true }),
    resolveRows: () => ({ ticket: true }),
  });
  t.after(async () => {
    await runtime.retire();
    await reader.close();
    await writer.close();
  });

  // Request narrowed by API token to ONLY ['viewer'] must NOT inherit 'approver' fixed actions!
  const narrowedReq = createTenantApiRequest(async () => ({ id: 'u-1', who: 'ada@example.test', role: 'viewer' }), ['viewer']);
  await assert.rejects(
    runtime.transaction(narrowedReq, ['north'], async (ctx) => {
      await ctx.data.update({ table: 'ticket', key: { id: 't1' }, values: { status: 'approved' } });
    }),
    (err: unknown) => err instanceof Error && err.name === 'TenantWriteFailure',
  );
  // Full approver session request CAN execute the fixed action.
  await runtime.transaction({}, ['north'], async (ctx) => {
    const res = await ctx.data.update({ table: 'ticket', key: { id: 't1' }, values: { status: 'approved' } });
    assert.equal(res.affected, 1);
  });
});
