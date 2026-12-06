/**
 * Track 3 integration and unit tests:
 * - `GET /api/apps/<id>/v<n>/$whoami` across SQLite read-only, SQLite command-exposing,
 *   Tenant (including revoked membership & suspended tenant -> 403), and Row-Policy Apps
 * - `renderApiReadOpenApi` optional `basePath` prefix on `servers[0].url`
 * - `mistri api-token` honoring `mistri.json`'s `auth.<appId>.store` (including `sqlite:./...`)
 *   and running without `--store-id` across provision (idempotent) -> issue -> inspect -> revoke
 * - `mistri migrate stores up` provisioning `api-tokens` automatically when `app.api` is declared
 * - Actionable JSON snippet error for flat `"auth": { "store": "..." }`
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { sqliteStoreMetaRow } from '../packages/engine/src/adapters/storeMeta.js';
import { runMigrate } from '../packages/engine/src/server/migrate/cli.js';
import { MIGRATE_APPS } from '../packages/mistri/src/server/cli/appTargets.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { parseDeploymentAuth } from '../packages/mistri/src/server/app/deploymentAuth.js';
import { captureAuthStoreExclusion } from '../packages/mistri/src/server/auth/authStoreSeparation.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import {
  issueSqliteApiCommandToken,
  issueSqliteApiTenantToken,
  issueSqliteApiToken,
} from '../packages/mistri/src/server/auth/sqliteApiTokenMaintenance.js';
import { API_TOKEN_STORE_ID, parseApiTokenStoreBinding } from '../packages/mistri/src/adapters/auth/sqliteApiTokenLayout.js';
import { runApiTokenMaintenance } from '../packages/mistri/src/server/cli/apiTokenMaintenance.js';
import { parseApiReadRoute } from '../packages/mistri/src/server/api/apiReadRoute.js';
import { renderApiReadOpenApi } from '../packages/mistri/src/server/api/apiReadOpenApi.js';
import { createSqliteApiReadHttp } from '../packages/mistri/src/server/api/sqliteApiReadHttp.js';
import { createSqliteApiCommandHttp } from '../packages/mistri/src/server/api/sqliteApiCommandHttp.js';
import { createApiReadHandoffHttp } from '../packages/mistri/src/server/api/postgresApiReadHttp.js';
import { createTenantApiOwner } from '../packages/mistri/src/server/api/tenantApiReadOwner.js';
import { createPolicyApiOwner } from '../packages/mistri/src/server/api/policyApiOwner.js';
import { loadHttpAppPolicy } from '../packages/mistri/src/server/policy/appPolicyHttp.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { captureTenantEnrollment, createTenantEnrollment } from '../packages/mistri/src/server/tenant/tenantEnrollment.js';
import { withTenantApiRequests } from '../packages/mistri/src/server/tenant/tenantApiRequest.js';
import {
  createSqliteTenantAdministration,
  provisionSqliteTenantStore,
  type TenantStoreAdministration,
} from '../packages/mistri/src/server/tenant/tenantStore.js';
import { checkApiTenantReadCatalog } from '../packages/mistri/src/server/api/apiTenantReadCatalog.js';
import { readApiApp } from '../packages/mistri/src/server/api/appApiValidation.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { loadAppRuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { commandsOf } from '../packages/mistri/src/server/stores/commandStores.js';
import { DEPOT_ROWS, DEPOT_STORE, DEPOT_TABLE, SESSION_SECRET, writeDepotApp } from './appApiCli.js';

const LOOPBACK = Object.freeze({ host: '127.0.0.1', port: 0, trustProxy: [] as const });

async function withSecret<T>(work: () => Promise<T>): Promise<T> {
  const names = ['BETTER_AUTH_SECRET', 'MISTRI_AUTH_ADMIN_EMAIL', 'MISTRI_AUTH_ADMIN_PASSWORD'] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  process.env.BETTER_AUTH_SECRET = SESSION_SECRET;
  delete process.env.MISTRI_AUTH_ADMIN_EMAIL;
  delete process.env.MISTRI_AUTH_ADMIN_PASSWORD;
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function insertAuthUsers(authPath: string, users: ReadonlyArray<{ id: string; role: string }>) {
  const db = new DatabaseSync(authPath);
  try {
    for (const user of users) {
      db.prepare('INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES (?,?,?,1,?,?,?,0)').run(
        user.id,
        user.id,
        `${user.id}@example.test`,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        user.role,
      );
    }
  } finally {
    db.close();
  }
}

async function serveHandlers(
  t: TestContext,
  handlers: ReadonlyArray<(req: IncomingMessage, res: ServerResponse) => Promise<boolean>>,
): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      for (const handle of handlers) {
        if (await handle(req, res)) return;
      }
      if (!res.writableEnded) {
        res.writeHead(404);
        res.end();
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

test('parseApiReadRoute recognizes $whoami without query parameters and renderApiReadOpenApi respects basePath', async (t) => {
  const parsed = parseApiReadRoute('/api/apps/catalog/v1/$whoami');
  assert.deepEqual(parsed, { appId: 'catalog', version: 1, operationId: '$whoami', rawQuery: '' });
  assert.throws(() => parseApiReadRoute('/api/apps/catalog/v1/$whoami?x=1'));
  assert.throws(() => parseApiReadRoute('/api/apps/catalog/v1/$whoami/extra'));

  const dir = mkdtempSync(join(tmpdir(), 'mistri-openapi-basepath-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'data.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  db.close();
  writeFileSync(
    join(dir, 'app.json'),
    JSON.stringify({
      id: 'catalog',
      name: 'Catalog',
      connection: 'data',
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: { store: join(dir, 'auth.db'), roles: { reader: { read: true } } },
      api: {
        version: 2,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id', 'name'] } },
      },
    }),
  );
  const loaded = await loadApp(dir);
  const registry = new Registry();
  registry.add({ name: 'data', url: dbPath, source: 'config' });
  t.after(() => registry.closeAll());
  const { schema } = await registry.open(registry.list()[0].id);
  const defaultDoc = renderApiReadOpenApi(loaded.app, schema, { integers: 'decimal-string' }).document;
  assert.deepEqual(defaultDoc.servers, [{ url: '/api/apps/catalog/v2' }]);
  assert.equal(Object.hasOwn(defaultDoc.paths, '/$whoami'), false);
  const prefixedDoc = renderApiReadOpenApi(loaded.app, schema, { integers: 'decimal-string', basePath: '/portal/' }).document;
  assert.deepEqual(prefixedDoc.servers, [{ url: '/portal/api/apps/catalog/v2' }]);
});

test('GET /$whoami works on SQLite read-only and SQLite command-exposing Apps with Cache-Control: no-store', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-whoami-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const businessPath = join(dir, 'business.db');
  const authReadPath = join(dir, 'auth-read.db');
  const authCmdPath = join(dir, 'auth-cmd.db');
  const db = new DatabaseSync(businessPath);
  db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0)');
  db.exec("INSERT INTO item VALUES (1, 'Alpha', 0)");
  db.close();
  migrateSqliteCommandJournal(businessPath);

  const readAppDir = join(dir, 'read-app');
  mkdirSync(readAppDir);
  writeFileSync(
    join(readAppDir, 'app.json'),
    JSON.stringify({
      id: 'read-app',
      name: 'Read App',
      connection: 'data',
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: { store: authReadPath, roles: { reader: { read: true } } },
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id', 'title'] } },
      },
    }),
  );
  const loadedRead = await loadApp(readAppDir);
  const authRead = await withSecret(() =>
    createAppAuth(loadedRead, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] }),
  );
  t.after(() => authRead.close());
  insertAuthUsers(authReadPath, [{ id: 'reader-1', role: 'reader' }]);
  const readStoreId = randomUUID();
  const exclusions = [captureAuthStoreExclusion(businessPath)];
  provisionSqliteApiTokenStore(authReadPath, { appId: 'read-app', storeId: readStoreId, exclusions });
  const registry = new Registry();
  registry.add({ id: 'data', name: 'data', url: businessPath, writable: true, source: 'config' });
  t.after(() => registry.closeAll());
  const runtimeRead = await loadAppRuntimeResources(registry, loadedRead.app, 'data');
  const expiresAt = Date.parse('2035-06-15T12:00:00.000Z');
  const readToken = issueSqliteApiToken(
    authReadPath,
    loadedRead.app,
    runtimeRead.schema,
    {
      storeId: readStoreId,
      exclusions,
      subjectId: 'reader-1',
      actorId: 'reader-1',
      roles: ['reader'],
      label: 'Read Token',
      expiresAt,
    },
    Date.now(),
  );
  const readHost = { app: loadedRead, auth: authRead } as unknown as AppHost;
  const readHttp = createSqliteApiReadHttp(registry, readHost, {
    bound: LOOPBACK,
    integers: 'decimal-string',
    requestsPerMinute: 600,
  });
  t.after(() => readHttp.retire());
  await readHttp.prepare();
  const readBase = await serveHandlers(t, [(req, res) => readHttp.handle(req, res)]);

  const unauthRes = await fetch(`${readBase}/api/apps/read-app/v1/$whoami`);
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers.get('cache-control'), 'no-store');

  const readRes = await fetch(`${readBase}/api/apps/read-app/v1/$whoami`, {
    headers: { Authorization: `Bearer ${readToken.token}` },
  });
  assert.equal(readRes.status, 200);
  assert.equal(readRes.headers.get('cache-control'), 'no-store');
  const readBody = (await readRes.json()) as Record<string, unknown>;
  assert.deepEqual(readBody, {
    tokenId: readToken.tokenId,
    appId: 'read-app',
    subject: { kind: 'account', id: 'reader-1' },
    roles: ['reader'],
    operations: ['list:item', 'item:item'],
    expiresAt: '2035-06-15T12:00:00.000Z',
  });
  assert.equal(Object.hasOwn(readBody, 'tenantId'), false);
  assert.equal(Object.hasOwn(readBody, 'scope'), false);

  // Command-exposing SQLite App: command transport claims /$whoami and reports both read & command operations.
  const cmdAppDir = join(dir, 'cmd-app');
  mkdirSync(cmdAppDir);
  const commandsFile = join(cmdAppDir, 'commands.mjs');
  const businessCommandsPath = new URL('../packages/mistri/src/server/commands/businessCommands.ts', import.meta.url).href;
  writeFileSync(
    commandsFile,
    `import { defineCommand, defineCommands } from ${JSON.stringify(businessCommandsPath)};
export default defineCommands({
  rename: defineCommand({
    source: 'data',
    target: 'item',
    read: ['item'],
    write: ['item'],
    async handle() {
      return {};
    },
  }),
});
`,
  );
  writeFileSync(
    join(cmdAppDir, 'app.json'),
    JSON.stringify({
      id: 'cmd-app',
      name: 'Cmd App',
      sources: { data: { connection: 'data', default: true } },
      resources: { item: { access: 'write' } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: { store: authCmdPath, roles: { editor: { read: true, commands: ['rename'] } } },
      api: {
        version: 1,
        roles: ['editor'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id', 'title'] } },
        commands: ['rename'],
      },
    }),
  );
  const loadedCmd = await loadApp(cmdAppDir, { commands: commandsFile });
  const cmdRegistry = loadedCmd.commands!.registry;
  const authCmd = await withSecret(() =>
    createAppAuth(loadedCmd, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] }),
  );
  t.after(() => authCmd.close());
  insertAuthUsers(authCmdPath, [{ id: 'editor-1', role: 'editor' }]);
  const cmdStoreId = randomUUID();
  provisionSqliteApiTokenStore(authCmdPath, { appId: 'cmd-app', storeId: cmdStoreId, exclusions });
  const runtimeCmd = await loadAppRuntimeResources(registry, readApiApp(loadedCmd.app), 'data');
  const evidence = Object.freeze({
    connectionFor: runtimeCmd.connectionFor,
    writableConnection: (id: string) => id === 'data',
    transactionalConnection: (id: string) => typeof commandsOf(runtimeCmd.forConnection(id)).commandTransaction === 'function',
  });
  const cmdToken = issueSqliteApiCommandToken(
    authCmdPath,
    loadedCmd.app,
    runtimeCmd.schema,
    cmdRegistry,
    evidence,
    {
      storeId: cmdStoreId,
      exclusions,
      subjectId: 'editor-1',
      actorId: 'editor-1',
      roles: ['editor'],
      label: 'Editor Token',
      expiresAt,
    },
    Date.now(),
  );
  const cmdHost = { app: loadedCmd, auth: authCmd } as unknown as AppHost;
  const cmdHttp = createSqliteApiCommandHttp(
    registry,
    cmdHost,
    { appId: 'cmd-app', registry: cmdRegistry },
    { bound: LOOPBACK, integers: 'decimal-string', requestsPerMinute: 600 },
  );
  const cmdReadHttp = createSqliteApiReadHttp(registry, cmdHost, {
    bound: LOOPBACK,
    integers: 'decimal-string',
    requestsPerMinute: 600,
    commands: cmdRegistry,
  });
  t.after(async () => {
    await cmdHttp.retire();
    await cmdReadHttp.retire();
  });
  await cmdHttp.prepare();
  await cmdReadHttp.prepare();
  const cmdBase = await serveHandlers(t, [(req, res) => cmdHttp.handle(req, res), (req, res) => cmdReadHttp.handle(req, res)]);

  const cmdRes = await fetch(`${cmdBase}/api/apps/cmd-app/v1/$whoami`, {
    headers: { Authorization: `Bearer ${cmdToken.token}` },
  });
  assert.equal(cmdRes.status, 200);
  assert.equal(cmdRes.headers.get('cache-control'), 'no-store');
  const cmdBody = (await cmdRes.json()) as Record<string, unknown>;
  assert.deepEqual(cmdBody, {
    tokenId: cmdToken.tokenId,
    appId: 'cmd-app',
    subject: { kind: 'account', id: 'editor-1' },
    roles: ['editor'],
    operations: ['list:item', 'item:item', 'command:rename'],
    expiresAt: '2035-06-15T12:00:00.000Z',
  });
});

test('GET /$whoami on a Tenant App returns tenantId and enforces live membership/tenant admission (-> 403 on revoke/suspend)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-whoami-tenant-'));
  const priorApiCache = process.env.MISTRI_API_READ_CACHE;
  process.env.MISTRI_API_READ_CACHE = '0';
  t.after(() => {
    if (priorApiCache === undefined) delete process.env.MISTRI_API_READ_CACHE;
    else process.env.MISTRI_API_READ_CACHE = priorApiCache;
    rmSync(dir, { recursive: true, force: true });
  });
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const storeBinding = { appId: 'depot', source: { id: 'business', connection: 'data' }, storeId: DEPOT_STORE };
  const db = new DatabaseSync(businessPath);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; ${DEPOT_TABLE('physical_item')}; ${DEPOT_ROWS('physical_item')}`);
  provisionSqliteTenantStore(businessPath, storeBinding);

  const maintenance = async (run: (admin: TenantStoreAdministration) => Promise<void>) => {
    const operations = new TransactionOperations();
    db.exec('BEGIN IMMEDIATE');
    try {
      await run(createSqliteTenantAdministration(db, operations, storeBinding));
      await operations.finish();
      db.exec('COMMIT');
    } catch (error) {
      await operations.finish().catch(() => {});
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
  await maintenance(async (admin) => {
    for (const tenantId of ['north', 'south']) await admin.putTenant({ tenantId, status: 'active', expectedVersion: null });
    for (const [accountId, tenantId] of [
      ['alice', 'north'],
      ['bob', 'south'],
    ]) {
      await admin.putMembership({
        tenantId,
        accountId,
        membershipId: `m-${accountId}-${tenantId}`,
        roles: ['member'],
        status: 'active',
        validUntil: Date.now() + 3600000,
        expectedVersion: null,
      });
    }
  });

  const written = writeDepotApp(dir, { business: businessPath, authStore: authPath, physical: 'physical_item', commands: false });
  const loaded = await loadApp(written.appDir);
  const auth = await withSecret(() => createAppAuth(loaded, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] }));
  t.after(() => auth.close());
  insertAuthUsers(authPath, [
    { id: 'alice', role: 'member' },
    { id: 'bob', role: 'member' },
  ]);
  const storeId = randomUUID();
  const exclusions = [captureAuthStoreExclusion(businessPath)];
  provisionSqliteApiTokenStore(authPath, { appId: 'depot', storeId, exclusions });

  const enrollment = await createTenantEnrollment({
    app: loaded.app,
    pages: loaded.pages,
    policy: defineAppTenantPolicy({
      kind: 'tenant',
      appId: 'depot',
      storeId: DEPOT_STORE,
      ownership: { item: { kind: 'tenant', column: 'tenant_id' } },
      resolveMembershipRows: () => ({ item: true }),
      resolveRows: () => ({ item: true }),
    }),
    source: { id: 'business', connection: 'data', existingPath: businessPath },
    deployment: randomUUID(),
    roles: ['member'],
    maxLifetimeMs: 60000,
    verifySession: withTenantApiRequests(async () => null),
  });
  t.after(() => enrollment.retire());
  const captured = captureTenantEnrollment(enrollment);
  const catalog = checkApiTenantReadCatalog(readApiApp(loaded.app), captured.ownership);
  const owner = await createTenantApiOwner({ enrollment, auth, integers: 'decimal-string' });
  t.after(() => owner.retire());
  const apiHost = { app: loaded, auth } as unknown as AppHost;
  const http = createApiReadHandoffHttp(
    apiHost,
    { bound: LOOPBACK, integers: 'decimal-string', requestsPerMinute: 600 },
    async () => owner,
  );
  t.after(() => http.retire());
  await http.prepare();
  const base = await serveHandlers(t, [(req, res) => http.handle(req, res)]);

  const expiresAt = Date.parse('2035-06-15T12:00:00.000Z');
  const aliceToken = issueSqliteApiTenantToken(
    authPath,
    loaded.app,
    catalog,
    {
      storeId,
      exclusions,
      subjectId: 'alice',
      actorId: 'alice',
      roles: ['member'],
      label: 'Alice',
      expiresAt,
      tenant: {
        tenantId: 'north',
        membershipId: 'm-alice-north',
        membershipVersion: '1',
        roles: ['member'],
      },
    },
    Date.now(),
  );
  const bobToken = issueSqliteApiTenantToken(
    authPath,
    loaded.app,
    catalog,
    {
      storeId,
      exclusions,
      subjectId: 'bob',
      actorId: 'bob',
      roles: ['member'],
      label: 'Bob',
      expiresAt,
      tenant: {
        tenantId: 'south',
        membershipId: 'm-bob-south',
        membershipVersion: '1',
        roles: ['member'],
      },
    },
    Date.now(),
  );

  // Active member receives 200 with tenantId and Cache-Control: no-store.
  const okRes = await fetch(`${base}/api/apps/depot/v1/$whoami`, {
    headers: { Authorization: `Bearer ${aliceToken.token}` },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('cache-control'), 'no-store');
  const okBody = (await okRes.json()) as Record<string, unknown>;
  assert.deepEqual(okBody, {
    tokenId: aliceToken.tokenId,
    appId: 'depot',
    tenantId: 'north',
    subject: { kind: 'account', id: 'alice' },
    roles: ['member'],
    operations: ['list:item', 'item:item'],
    expiresAt: '2035-06-15T12:00:00.000Z',
  });

  // Revoke Alice's membership -> /$whoami MUST immediately return 403, never stale 200.
  await maintenance(async (admin) => {
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'alice',
      membershipId: 'm-alice-north',
      roles: ['member'],
      status: 'revoked',
      validUntil: Date.now() + 3600000,
      expectedVersion: '1',
    });
  });
  const revokedRes = await fetch(`${base}/api/apps/depot/v1/$whoami`, {
    headers: { Authorization: `Bearer ${aliceToken.token}` },
  });
  assert.equal(revokedRes.status, 403);

  // Suspend Bob's tenant -> /$whoami MUST immediately return 403, never stale 200.
  const bobBefore = await fetch(`${base}/api/apps/depot/v1/$whoami`, {
    headers: { Authorization: `Bearer ${bobToken.token}` },
  });
  assert.equal(bobBefore.status, 200);
  await maintenance(async (admin) => {
    await admin.putTenant({ tenantId: 'south', status: 'suspended', expectedVersion: '1' });
  });
  const suspendedRes = await fetch(`${base}/api/apps/depot/v1/$whoami`, {
    headers: { Authorization: `Bearer ${bobToken.token}` },
  });
  assert.equal(suspendedRes.status, 403);
});

test('GET /$whoami works on a Row-Policy App and reports row scope when scoped', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-whoami-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const db = new DatabaseSync(businessPath);
  db.exec(
    'CREATE TABLE project (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);' +
      'CREATE TABLE ticket (id INTEGER PRIMARY KEY, owner TEXT NOT NULL, project_id TEXT NOT NULL, title TEXT NOT NULL);' +
      "INSERT INTO project VALUES ('p-1', 'ann', 'Core');" +
      "INSERT INTO ticket VALUES (1, 'ann', 'p-1', 'Fix');",
  );
  db.close();

  const appDir = join(dir, 'desk');
  mkdirSync(appDir);
  writeFileSync(
    join(appDir, 'app.json'),
    JSON.stringify({
      id: 'desk',
      name: 'Desk',
      connection: 'data',
      resources: { project: {}, ticket: {} },
      views: { tickets: { kind: 'list', from: 'ticket' } },
      home: 'tickets',
      auth: { store: authPath, rows: 'policy', roles: { agent: { read: ['project', 'ticket'] } } },
      api: {
        version: 1,
        roles: ['agent'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: {
          project: { fields: ['id', 'name'] },
          ticket: { fields: ['id', 'owner', 'project_id', 'title'] },
        },
        scopes: {
          project: { key: 'project', rows: { project: 'id', ticket: 'project_id' } },
        },
      },
    }),
  );
  const policyFile = join(dir, 'policy.mjs');
  writeFileSync(
    policyFile,
    `export default {
  appId: 'desk',
  resolveRows(principal) {
    const own = { groups: [[{ column: 'owner', op: '=', value: principal.id }]] };
    return { project: own, ticket: own };
  },
};
`,
  );
  const loaded = await loadApp(appDir);
  const auth = await withSecret(() => createAppAuth(loaded, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] }));
  t.after(() => auth.close());
  insertAuthUsers(authPath, [{ id: 'ann', role: 'agent' }]);
  const storeId = randomUUID();
  const exclusions = [captureAuthStoreExclusion(businessPath)];
  provisionSqliteApiTokenStore(authPath, { appId: 'desk', storeId, exclusions });

  const registry = new Registry();
  registry.add({ id: 'data', name: 'data', url: businessPath, source: 'config' });
  t.after(() => registry.closeAll());
  const runtime = await loadAppRuntimeResources(registry, loaded.app, 'data');
  const expiresAt = Date.parse('2035-06-15T12:00:00.000Z');
  const scopedToken = issueSqliteApiToken(
    authPath,
    loaded.app,
    runtime.schema,
    {
      storeId,
      exclusions,
      subjectId: 'ann',
      actorId: 'ann',
      roles: ['agent'],
      label: 'Scoped Agent',
      expiresAt,
      rowScope: { name: 'project', key: 'p-1' },
    },
    Date.now(),
  );
  const httpPolicy = await loadHttpAppPolicy({
    app: loaded.app,
    registry,
    file: policyFile,
    verifySession: withTenantApiRequests(async () => null),
  });
  t.after(() => httpPolicy.retire());
  const owner = await createPolicyApiOwner({
    policy: httpPolicy,
    app: loaded.app,
    auth,
    registry,
    integers: 'decimal-string',
  });
  t.after(() => owner.retire());
  const apiHost = { app: loaded, auth } as unknown as AppHost;
  const http = createApiReadHandoffHttp(
    apiHost,
    { bound: LOOPBACK, integers: 'decimal-string', requestsPerMinute: 600 },
    async () => owner,
  );
  t.after(() => http.retire());
  await http.prepare();
  const base = await serveHandlers(t, [(req, res) => http.handle(req, res)]);

  const res = await fetch(`${base}/api/apps/desk/v1/$whoami`, {
    headers: { Authorization: `Bearer ${scopedToken.token}` },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), {
    tokenId: scopedToken.tokenId,
    appId: 'desk',
    subject: { kind: 'account', id: 'ann' },
    roles: ['agent'],
    operations: ['list:project', 'item:project', 'list:ticket', 'item:ticket'],
    scope: { name: 'project', key: 'p-1' },
    expiresAt: '2035-06-15T12:00:00.000Z',
  });
});

test('mistri api-token honors mistri.json auth.<appId>.store (with sqlite:./...) and works without --store-id across provision -> issue -> inspect -> revoke', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-token-cli-ergonomics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appDir = join(dir, 'app');
  mkdirSync(appDir);
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'deploy-auth.db');
  const configPath = join(dir, 'mistri.json');
  const db = new DatabaseSync(businessPath);
  db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  db.close();
  // App manifest deliberately omits auth.store; mistri.json supplies auth.<appId>.store with sqlite:./ prefix.
  writeFileSync(
    join(appDir, 'app.json'),
    JSON.stringify({
      id: 'tracker',
      name: 'Tracker',
      connection: 'business',
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: { roles: { reader: { read: true } } },
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id', 'name'] } },
      },
    }),
  );
  writeFileSync(
    configPath,
    JSON.stringify({
      connections: [{ name: 'business', url: 'sqlite:./business.db' }],
      auth: { tracker: { store: 'sqlite:./deploy-auth.db' } },
    }),
  );
  const deploymentAuth = { file: configPath, apps: parseDeploymentAuth({ tracker: { store: 'sqlite:./deploy-auth.db' } }, configPath) };
  const loaded = await loadApp(appDir, { deploymentAuth });
  writeFileSync(join(appDir, 'authority.lock'), loaded.authority!.report);
  const runtime = await withSecret(() => createAppAuth(loaded, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] }));
  runtime.close();
  insertAuthUsers(authPath, [
    { id: 'subject-1', role: 'reader' },
    { id: 'actor-1', role: 'reader' },
  ]);

  const common = ['--app', appDir, '--config', configPath];
  // 1. Before provisioning, inspect without --store-id refuses cleanly.
  await assert.rejects(runApiTokenMaintenance(['inspect', ...common, '--token-id', randomUUID()]), /not provisioned yet/);

  // 2. First provision without --store-id generates a UUID and provisions deploy-auth.db.
  const firstProvision = await runApiTokenMaintenance(['provision', ...common]);
  assert.equal(firstProvision.verb, 'provision');
  const firstResult = firstProvision.result as { migrated: boolean; appId: string; storeId: string };
  assert.equal(firstResult.migrated, true);
  assert.equal(firstResult.appId, 'tracker');
  assert.match(firstResult.storeId, /^[0-9a-f-]{36}$/);

  // 3. Second provision without --store-id reuses the exact same storeId idempotently!
  const secondProvision = await runApiTokenMaintenance(['provision', ...common]);
  const secondResult = secondProvision.result as { migrated: boolean; appId: string; storeId: string };
  assert.equal(secondResult.migrated, false);
  assert.equal(secondResult.storeId, firstResult.storeId);

  // 4. Issue without --store-id auto-reads storeId from deploy-auth.db.
  const issued = await runApiTokenMaintenance([
    'issue',
    ...common,
    '--subject',
    'subject-1',
    '--actor',
    'actor-1',
    '--role',
    'reader',
    '--label',
    'CI Bot',
    '--expires-at',
    '2035-06-15T12:00:00Z',
  ]);
  assert.equal(issued.verb, 'issue');
  const issuedResult = issued.result as { token: string; tokenId: string; version: string };
  assert.ok(issuedResult.token.startsWith(`twa1.${issuedResult.tokenId}.`));

  // 5. Inspect without --store-id returns metadata.
  const inspected = await runApiTokenMaintenance(['inspect', ...common, '--token-id', issuedResult.tokenId]);
  assert.equal(inspected.verb, 'inspect');
  const inspectedResult = inspected.result as {
    record: { id: string; label: string; revokedAt?: number };
    version: string;
  };
  assert.equal(inspectedResult.record.id, issuedResult.tokenId);
  assert.equal(inspectedResult.record.label, 'CI Bot');
  assert.equal(inspectedResult.record.revokedAt, undefined);

  // 6. Revoke without --store-id succeeds and increments version.
  const revoked = await runApiTokenMaintenance([
    'revoke',
    ...common,
    '--token-id',
    issuedResult.tokenId,
    '--expected-version',
    inspectedResult.version,
    '--actor',
    'actor-1',
  ]);
  assert.equal(revoked.verb, 'revoke');
  assert.equal((revoked.result as { version: string }).version, '2');
});

test('mistri migrate stores up provisions api-tokens automatically when app.api is declared and is idempotent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-migrate-api-tokens-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const configPath = join(dir, 'mistri.json');
  const appDir = join(dir, 'app');
  mkdirSync(appDir);
  const db = new DatabaseSync(businessPath);
  db.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  db.close();
  writeFileSync(
    join(appDir, 'app.json'),
    JSON.stringify({
      id: 'inventory',
      name: 'Inventory',
      connection: 'business',
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: { roles: { reader: { read: true } } },
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id', 'name'] } },
      },
    }),
  );
  writeFileSync(
    configPath,
    JSON.stringify({
      connections: [{ name: 'business', url: 'sqlite:./business.db', writable: true }],
      auth: { inventory: { store: 'sqlite:./auth.db' } },
    }),
  );

  const runUp = async () => {
    const lines: string[] = [];
    const code = await runMigrate(
      ['stores', 'up', '--app', appDir, '--config', configPath],
      (line) => lines.push(line),
      undefined,
      MIGRATE_APPS,
    );
    return { code, text: lines.join('\n') };
  };

  // First run initializes SQLite auth core layout and provisions api-tokens (without needing BETTER_AUTH_SECRET).
  const first = await runUp();
  assert.equal(first.code, 0, first.text);
  assert.match(first.text, /auth\.store: api-tokens provisioned/);

  // Inspect store_meta directly to confirm api-tokens binding matches appId.
  const authDb = new DatabaseSync(authPath, { readOnly: true });
  try {
    const meta = sqliteStoreMetaRow(authDb, API_TOKEN_STORE_ID);
    assert.ok(meta);
    const binding = parseApiTokenStoreBinding(meta.bindingJson);
    assert.equal(binding?.app_id, 'inventory');
    assert.match(binding?.store_id ?? '', /^[0-9a-f-]{36}$/);
  } finally {
    authDb.close();
  }

  // Second run skips cleanly without re-provisioning.
  const second = await runUp();
  assert.equal(second.code, 0, second.text);
  assert.doesNotMatch(second.text, /api-tokens provisioned/);
});

test('parseDeploymentAuth produces an actionable JSON snippet error for flat auth.store and normalizes sqlite: paths', () => {
  const file = '/etc/deploy/mistri.json';
  assert.throws(
    () => parseDeploymentAuth({ store: 'sqlite:./auth.db' }, file),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /\{ "auth": \{ "<appId>": \{ "store": "sqlite:\.\/auth\.db" \} \} \}/);
      return true;
    },
  );
  assert.throws(
    () => parseDeploymentAuth({ catalog: 'auth.db' }, file),
    /"auth\.catalog" must be an object with "store".*\{ "auth": \{ "<appId>": \{ "store": "\.\.\." \} \} \}/,
  );
  assert.deepEqual(parseDeploymentAuth({ catalog: { store: 'sqlite:./auth.db' } }, file), {
    catalog: { store: '/etc/deploy/auth.db' },
  });
  assert.deepEqual(parseDeploymentAuth({ catalog: { store: 'sqlite:///var/lib/auth.db' } }, file), {
    catalog: { store: '/var/lib/auth.db' },
  });
  assert.throws(() => parseDeploymentAuth({ catalog: { store: 'sqlite::memory:' } }, file), /"auth\.catalog"\.store must be/);
  assert.throws(() => parseDeploymentAuth({ catalog: { store: 'sqlite:./auth.db?mode=rwc' } }, file), /"auth\.catalog"\.store must be/);
});
