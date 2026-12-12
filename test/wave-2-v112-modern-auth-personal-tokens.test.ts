/**
 * Wave 2 (v1.12.0) regression suite:
 * - Auth capability flags (`authCapabilitiesOf`, `signInInfo`, `accountProfile`, `signInOf`)
 * - SQLite & PostgreSQL `SelfServiceTokenStore` over existing API token tables
 * - `createSelfServiceApiTokensMount` (`/api/auth/api-tokens` + `/:id`)
 * - Role-escalation refusal, cross-account isolation, and `doorRefusal` CSRF/origin protection
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { PgClient, PgPool, PgResult } from '@mistriwork/engine/adapters/postgresPool.js';
import { encodeApiTokenStoreBinding } from '../packages/mistri/src/adapters/auth/postgresApiTokenLayout.js';
import { apiTokenSqlColumns, planApiTokenRevocation } from '../packages/mistri/src/server/api/apiTokenStorageContract.js';
import { authCapabilitiesOf, createAppAuth, signInInfo, type AppAuthRuntime } from '../packages/mistri/src/server/auth/auth.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import {
  createPersonalApiToken,
  listPersonalApiTokens,
  revokePersonalApiToken,
  type SelfServiceCaller,
} from '../packages/mistri/src/server/auth/selfServiceApiTokens.js';
import {
  createPostgresSelfServiceTokenStore,
  createSelfServiceApiTokensMount,
  createSelfServiceTokenStoreFromAuthRuntime,
  createSqliteSelfServiceTokenStore,
} from '../packages/mistri/src/server/auth/selfServiceApiTokensStore.js';
import { parseAppConfig, signInOf } from '../packages/mistri/src/shared/app.js';

const TEST_SECRET = 'wave2-modern-auth-test-secret-at-least-32-chars';

function withAuthEnv<T>(work: () => Promise<T>): Promise<T> {
  const saved = {
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    MISTRI_AUTH_ADMIN_EMAIL: process.env.MISTRI_AUTH_ADMIN_EMAIL,
    MISTRI_AUTH_ADMIN_PASSWORD: process.env.MISTRI_AUTH_ADMIN_PASSWORD,
  };
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  delete process.env.MISTRI_AUTH_ADMIN_EMAIL;
  delete process.env.MISTRI_AUTH_ADMIN_PASSWORD;
  return work().finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function serveHttp(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Promise<{ origin: string; port: number }> {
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
  return { origin: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

function makeApiApp(store: string, extraAuth: Record<string, unknown> = {}) {
  return parseAppConfig(
    {
      id: 'desk',
      name: 'Support Desk',
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: {
        store,
        signUp: 'open',
        defaultRole: 'viewer',
        roles: {
          guest: { read: ['item'], write: false },
          viewer: { read: ['item'], write: false },
          admin: { read: true, write: false },
        },
        ...extraAuth,
      },
      api: {
        version: 1,
        roles: ['viewer', 'admin'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id'] } },
      },
    },
    'wave2-fixture',
  );
}

const CATALOG = { operations: [{ id: 'list:item', eligibleRoles: ['viewer', 'admin'] }] };

// ---------------------------------------------------------------------------
// 1. Auth capability flags: defaults, signInOf, signInInfo, and accountProfile
// ---------------------------------------------------------------------------
test('authCapabilitiesOf defaults all flags to false and signInInfo + accountProfile expose configured capabilities', async (t) => {
  assert.deepEqual(authCapabilitiesOf({}), {
    twoFactor: false,
    passkey: false,
    magicLink: false,
    emailOtp: false,
    personalApiTokens: false,
  });

  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave2-caps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'auth.db');
  const app = makeApiApp(storePath, {
    twoFactor: { issuer: 'Support Desk' },
    magicLink: { expiresIn: 300 },
    emailOtp: { otpLength: 6, expiresIn: 300 },
  });

  // signInOf must preserve modern auth plugin fields across runtime capture & reload checks
  const capturedSignIn = signInOf(app.auth!);
  assert.deepEqual(capturedSignIn.twoFactor, { issuer: 'Support Desk' });
  assert.deepEqual(capturedSignIn.magicLink, { expiresIn: 300 });
  assert.deepEqual(capturedSignIn.emailOtp, { otpLength: 6, expiresIn: 300 });

  let runtime!: AppAuthRuntime;
  const { origin } = await serveHttp(t, (req, res) => runtime.handler(req, res));
  runtime = await withAuthEnv(() =>
    createAppAuth(
      { path: join(dir, 'app.ts'), dir, pages: [], sources: {}, app },
      { baseURL: origin, trustedOrigins: [origin], development: true },
    ),
  );
  t.after(() => runtime.close());

  const info = signInInfo(runtime, app.name);
  assert.equal(info.twoFactor, true);
  assert.equal(info.magicLink, true);
  assert.equal(info.emailOtp, true);
  assert.equal('passkey' in info, false);

  // Sign up a viewer (API-eligible role) and verify /api/auth/profile exposes twoFactor + personalApiTokens + roles
  const signUpRes = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email: 'ada@example.test', password: 'StrongPassword123!' }),
  });
  assert.equal(signUpRes.status, 200);
  const signUpBody = (await signUpRes.json()) as { user: { id: string } };
  const cookie = signUpRes.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');

  const profileRes = await fetch(`${origin}/api/auth/profile?app=desk`, {
    headers: { origin, cookie, 'x-mistri-account': signUpBody.user.id },
  });
  assert.equal(profileRes.status, 200);
  const profileBody = (await profileRes.json()) as { profile: Record<string, unknown> };
  assert.equal(profileBody.profile.twoFactor, true);
  assert.equal('passkey' in profileBody.profile, false);
  assert.equal(profileBody.profile.personalApiTokens, true);
  assert.deepEqual(profileBody.profile.personalApiTokenRoles, ['viewer']);

  // Downgrade user to non-API role ("guest"): personalApiTokens must not be advertised
  const db = new DatabaseSync(storePath);
  try {
    db.prepare('UPDATE "user" SET role = ? WHERE id = ?').run('guest', signUpBody.user.id);
  } finally {
    db.close();
  }
  const guestProfileRes = await fetch(`${origin}/api/auth/profile?app=desk`, {
    headers: { origin, cookie, 'x-mistri-account': signUpBody.user.id },
  });
  assert.equal(guestProfileRes.status, 200);
  const guestBody = (await guestProfileRes.json()) as { profile: Record<string, unknown> };
  assert.equal('personalApiTokens' in guestBody.profile, false);
  assert.equal('personalApiTokenRoles' in guestBody.profile, false);
});

// ---------------------------------------------------------------------------
// 2. SQLite SelfServiceTokenStore over real provisioned __mistri_api_token
// ---------------------------------------------------------------------------
test('createSqliteSelfServiceTokenStore persists, lists, counts, revokes with CAS, and isolates accounts on real SQLite tables', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave2-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'auth.db');
  const app = makeApiApp(storePath);

  const runtime = await withAuthEnv(() =>
    createAppAuth(
      { path: join(dir, 'app.ts'), dir, pages: [], sources: {}, app },
      { baseURL: 'http://127.0.0.1:4111', trustedOrigins: ['http://127.0.0.1:4111'] },
    ),
  );
  t.after(() => runtime.close());

  provisionSqliteApiTokenStore(storePath, { appId: app.id, storeId: randomUUID(), exclusions: [] });

  const runtimeStore = createSelfServiceTokenStoreFromAuthRuntime(runtime, app.id);
  assert.ok(runtimeStore, 'SQLite runtime should produce a SelfServiceTokenStore');

  let mutations = 0;
  const db = new DatabaseSync(storePath);
  t.after(() => db.close());
  const store = createSqliteSelfServiceTokenStore(db, {
    appId: app.id,
    onMutate: () => {
      mutations += 1;
    },
  });

  const now = 1_700_000_000_000;
  const alice: SelfServiceCaller = { accountId: 'acct-alice', roles: ['viewer'] };
  const bob: SelfServiceCaller = { accountId: 'acct-bob', roles: ['admin'] };

  // Role escalation refused
  const escalated = await createPersonalApiToken(
    { app, catalog: CATALOG, store, caller: alice, now: () => now },
    { label: 'Escalation', roles: ['admin'] },
  );
  assert.ok('error' in escalated && escalated.status === 403 && escalated.code === 'role_not_held');

  // Create token for Alice
  const created = await createPersonalApiToken(
    { app, catalog: CATALOG, store, caller: alice, now: () => now },
    { label: 'Alice CLI', roles: ['viewer'], ttlSeconds: 3600 },
  );
  assert.ok(!('error' in created));
  assert.ok(created.token.startsWith('twa1.'));
  assert.equal(mutations, 1);

  // Digest only stored in SQLite (raw secret never persisted)
  const rawRow = db.prepare('SELECT label, digest, subject_id FROM "__mistri_api_token" WHERE token_id = ?').get(created.summary.id) as {
    label: string;
    digest: string;
    subject_id: string;
  };
  assert.equal(rawRow.label, 'Alice CLI');
  assert.equal(rawRow.subject_id, 'acct-alice');
  assert.equal(rawRow.digest.length, 64);
  assert.ok(!created.token.includes(rawRow.digest));

  // Cross-account isolation on list and revoke
  assert.equal((await listPersonalApiTokens(store, app.id, alice)).length, 1);
  assert.equal((await listPersonalApiTokens(store, app.id, bob)).length, 0);
  const crossRevoke = await revokePersonalApiToken(store, app.id, bob, created.summary.id, now + 100);
  assert.ok('error' in crossRevoke && crossRevoke.status === 404);

  // Active count & point lookup
  assert.equal(await store.countActiveByAccount!(app.id, alice.accountId, now + 10), 1);
  const found = await store.getById!(app.id, created.summary.id);
  assert.equal(found?.record.id, created.summary.id);

  // Wrong appId fails closed
  await assert.rejects(() => store.listByAccount('other-app', alice.accountId));

  // Revoke succeeds via CAS and updates active count
  const revoked = await revokePersonalApiToken(store, app.id, alice, created.summary.id, now + 200);
  assert.ok(!('error' in revoked) && revoked.revoked === true);
  assert.equal(mutations, 2);
  assert.equal(await store.countActiveByAccount!(app.id, alice.accountId, now + 200), 0);

  // Stale CAS version returns false cleanly
  const stalePlan = planApiTokenRevocation(found!, {
    tokenId: created.summary.id,
    appId: app.id,
    expectedVersion: found!.version,
    revokedAt: now + 300,
    revokedBy: alice.accountId,
  });
  assert.equal(await store.revoke(stalePlan), false);
});

// ---------------------------------------------------------------------------
// 3. PostgreSQL SelfServiceTokenStore parity (pool transactions + store_meta)
// ---------------------------------------------------------------------------
test('createPostgresSelfServiceTokenStore executes transacted PG SQL parity with store_meta attestation and CAS revoke', async () => {
  const storeId = randomUUID();
  const appId = 'desk';
  const app = makeApiApp('/tmp/unused-pg.db');
  const rows = new Map<string, Record<string, unknown>>();
  const txLog: string[] = [];

  const pgRes = <T extends Record<string, unknown>>(rows: T[], rowCount: number): PgResult<T> => ({ rows, rowCount, fields: [] });

  const runQuery = async (sql: string, values: unknown[] = []): Promise<PgResult<Record<string, unknown>>> => {
    const trimmed = sql.trim();
    if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
      txLog.push(trimmed);
      return pgRes([], 0);
    }
    if (trimmed.includes('pg_class')) {
      return pgRes([{ '?column?': 1 }], 1);
    }
    if (trimmed.includes('store_meta')) {
      return pgRes(
        [
          {
            store_id: 'api-tokens',
            version: 1,
            binding_json: encodeApiTokenStoreBinding(appId, storeId),
            immutable: false,
            intact_binding: true,
          },
        ],
        1,
      );
    }
    if (trimmed.startsWith('INSERT INTO')) {
      const record = Object.fromEntries(apiTokenSqlColumns.map((col, idx) => [col, values[idx]]));
      rows.set(String(record.token_id), record);
      return pgRes([], 1);
    }
    if (trimmed.startsWith('SELECT count(*)')) {
      const [qAppId, qSubId, qNow] = values as [string, string, number];
      const count = [...rows.values()].filter(
        (r) =>
          r.app_id === qAppId &&
          r.subject_kind === 'account' &&
          r.subject_id === qSubId &&
          r.revoked_at === null &&
          Number(r.expires_at) > qNow,
      ).length;
      return pgRes([{ n: count }], 1);
    }
    if (trimmed.includes('WHERE token_id = $1')) {
      const [qId, qAppId] = values as [string, string];
      const hit = rows.get(qId);
      return hit && hit.app_id === qAppId ? pgRes([{ ...hit }], 1) : pgRes([], 0);
    }
    if (trimmed.includes('ORDER BY created_at DESC')) {
      const [qAppId, qSubId] = values as [string, string];
      const matched = [...rows.values()]
        .filter((r) => r.app_id === qAppId && r.subject_kind === 'account' && r.subject_id === qSubId)
        .sort((a, b) => Number(b.created_at) - Number(a.created_at));
      return pgRes(
        matched.map((r) => ({ ...r })),
        matched.length,
      );
    }
    if (trimmed.startsWith('UPDATE')) {
      const [nextVersion, revokedAt, revokedBy, tokenId, qAppId, expectedVersion] = values as [
        string,
        number,
        string,
        string,
        string,
        string,
      ];
      const existing = rows.get(tokenId);
      if (!existing || existing.app_id !== qAppId || existing.version !== expectedVersion || existing.revoked_at !== null) {
        return pgRes([], 0);
      }
      rows.set(tokenId, { ...existing, version: nextVersion, revoked_at: revokedAt, revoked_by: revokedBy });
      return pgRes([], 1);
    }
    throw new Error(`Unexpected SQL in PG parity mock: ${trimmed}`);
  };

  let released = 0;
  const mockPool: PgPool = {
    query: runQuery as PgPool['query'],
    connect: async (): Promise<PgClient> => ({
      query: runQuery as PgClient['query'],
      release: () => {
        released += 1;
      },
    }),
    end: async () => {},
    on: () => {},
  };

  let mutations = 0;
  const store = createPostgresSelfServiceTokenStore(mockPool, {
    appId,
    onMutate: () => {
      mutations += 1;
    },
  });

  const now = 1_700_000_000_000;
  const caller: SelfServiceCaller = { accountId: 'acct-pg-1', roles: ['viewer', 'admin'] };

  const created = await createPersonalApiToken(
    { app, catalog: CATALOG, store, caller, now: () => now },
    { label: 'PG Key', roles: ['viewer'], ttlSeconds: 7200 },
  );
  assert.ok(!('error' in created));
  assert.equal(mutations, 1);

  const list = await listPersonalApiTokens(store, appId, caller);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].roles, ['viewer']);

  // Cross-account revoke refused
  const cross = await revokePersonalApiToken(store, appId, { accountId: 'acct-pg-2', roles: ['admin'] }, created.summary.id, now + 50);
  assert.ok('error' in cross && cross.status === 404);

  // Own revoke commits cleanly
  const revoked = await revokePersonalApiToken(store, appId, caller, created.summary.id, now + 100);
  assert.ok(!('error' in revoked) && revoked.revoked === true);
  assert.equal(mutations, 2);
  assert.equal(await store.countActiveByAccount!(appId, caller.accountId, now + 100), 0);
  assert.ok(released >= 4);
  assert.ok(txLog.includes('BEGIN') && txLog.includes('COMMIT'));
});

// ---------------------------------------------------------------------------
// 4. HTTP mount (`/api/auth/api-tokens` + `/:id`): CRUD, role ceiling, CSRF/origin
// ---------------------------------------------------------------------------
test('createSelfServiceApiTokensMount enforces doorRefusal CSRF/origin protection, role bounds, and DELETE /:id', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave2-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'auth.db');
  const app = makeApiApp(storePath);

  const runtime = await withAuthEnv(() =>
    createAppAuth(
      { path: join(dir, 'app.ts'), dir, pages: [], sources: {}, app },
      { baseURL: 'http://127.0.0.1:4111', trustedOrigins: ['http://127.0.0.1:4111'] },
    ),
  );
  t.after(() => runtime.close());
  provisionSqliteApiTokenStore(storePath, { appId: app.id, storeId: randomUUID(), exclusions: [] });

  const db = new DatabaseSync(storePath);
  t.after(() => db.close());
  const store = createSqliteSelfServiceTokenStore(db, { appId: app.id });

  const callers: Record<string, SelfServiceCaller> = {
    alice: { accountId: 'acct-alice', roles: ['viewer'] },
    bob: { accountId: 'acct-bob', roles: ['admin'] },
  };

  let mount!: ReturnType<typeof createSelfServiceApiTokensMount>;
  const { origin, port } = await serveHttp(t, async (req, res) => {
    const handled = await mount.handle(req, res);
    if (!handled) {
      res.writeHead(404).end();
    }
  });
  mount = createSelfServiceApiTokensMount({
    app,
    catalog: CATALOG,
    store,
    bound: { host: '127.0.0.1', port },
    trustedOrigins: [origin],
    caller: async (req) => {
      const who = String(req.headers['x-test-user'] ?? '');
      return callers[who] ?? null;
    },
  });

  // Unauthenticated refused 401
  const unauth = await fetch(`${origin}/api/auth/api-tokens`);
  assert.equal(unauth.status, 401);

  // Cross-site Sec-Fetch-Site refused 403 by doorRefusal
  const crossSite = await fetch(`${origin}/api/auth/api-tokens`, {
    headers: { 'x-test-user': 'alice', 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  // Untrusted Origin on POST refused 403 by doorRefusal
  const evilOrigin = await fetch(`${origin}/api/auth/api-tokens`, {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      'content-type': 'application/json',
      'x-test-user': 'alice',
    },
    body: JSON.stringify({ label: 'Bad' }),
  });
  assert.equal(evilOrigin.status, 403);

  // Non-JSON POST refused 403 by doorRefusal
  const nonJson = await fetch(`${origin}/api/auth/api-tokens`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'text/plain',
      'x-test-user': 'alice',
    },
    body: 'label=bad',
  });
  assert.equal(nonJson.status, 403);

  // Missing Origin on POST refused 403
  const noOriginPost = await fetch(`${origin}/api/auth/api-tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
    body: JSON.stringify({ label: 'No origin' }),
  });
  assert.equal(noOriginPost.status, 403);

  // GET returns tokens + eligibleRoles
  const initial = await fetch(`${origin}/api/auth/api-tokens`, {
    headers: { origin, 'x-test-user': 'alice' },
  });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { tokens: [], eligibleRoles: ['viewer'] });

  // Role escalation on POST refused 403
  const escalated = await fetch(`${origin}/api/auth/api-tokens`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-test-user': 'alice' },
    body: JSON.stringify({ label: 'Escalate', roles: ['admin'] }),
  });
  assert.equal(escalated.status, 403);
  assert.equal(((await escalated.json()) as { code: string }).code, 'role_not_held');

  // Valid POST creates personal token bounded to viewer
  const createdRes = await fetch(`${origin}/api/auth/api-tokens`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-test-user': 'alice' },
    body: JSON.stringify({ label: 'Deploy Script', ttlSeconds: 86400 }),
  });
  assert.equal(createdRes.status, 201);
  const created = (await createdRes.json()) as { token: string; summary: { id: string; roles: string[]; label: string } };
  assert.ok(created.token.startsWith('twa1.'));
  assert.deepEqual(created.summary.roles, ['viewer']);

  // Bob cannot revoke Alice's token via DELETE /:id (404)
  const bobDelete = await fetch(`${origin}/api/auth/api-tokens/${created.summary.id}`, {
    method: 'DELETE',
    headers: { origin, 'x-test-user': 'bob' },
  });
  assert.equal(bobDelete.status, 404);

  // Alice revokes her own token via DELETE /:id (200, no JSON body required)
  const aliceDelete = await fetch(`${origin}/api/auth/api-tokens/${created.summary.id}`, {
    method: 'DELETE',
    headers: { origin, 'x-test-user': 'alice' },
  });
  assert.equal(aliceDelete.status, 200);
  assert.deepEqual(await aliceDelete.json(), { revoked: true, tokenId: created.summary.id });

  // Verify token now shows revokedAt in GET
  const after = (await (await fetch(`${origin}/api/auth/api-tokens`, { headers: { origin, 'x-test-user': 'alice' } })).json()) as {
    tokens: Array<{ id: string; revokedAt?: string }>;
  };
  assert.equal(after.tokens.length, 1);
  assert.ok(typeof after.tokens[0].revokedAt === 'string');
});
