/**
 * Regression suite for runtime, security, and correctness fixes across tenant and single-App hosts:
 *  - SQLite tenant App declared date columns (`types: { col: 'date' }`)
 *  - Tenant public host step check endpoint (`POST /api/forms/<key>/check/<step>`)
 *  - Response compression (`sendCompressed`) for JSON and `/_components/*`
 *  - Signed-in tenant `refuse(..., { keep })` persisting keep writes and returning `not_applied`
 *  - Signed-in tenant `refuse(words, { api: true })` preserving RFC 9457 `detail` over API
 *  - Signed-in tenant `files.read(id)` in `lookup` followed by a main transaction write
 *  - Plain App public command `remove()` refused at runtime (`PUBLIC_REMOVAL`)
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { parsePagesConfig } from '../packages/engine/src/shared/page.js';
import { refusalReasons } from '../packages/engine/src/shared/refusal.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { sendCompressed } from '../packages/engine/src/server/http/reply.js';
import { resetPublicFormLimits } from '../packages/engine/src/server/http/rateLimit.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { provisionSqlitePublicPlacementJournal } from '../packages/mistri/src/adapters/commands/publicPlacementJournal.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { loadAppRuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { bindBusinessCommands } from '../packages/mistri/src/server/commands/businessCommandAccess.js';
import {
  BusinessCommandExecutionError,
  executeBusinessCommand,
  refuse,
} from '../packages/mistri/src/server/commands/businessCommandExecution.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { businessCommandHttpError } from '../packages/mistri/src/server/commands/businessCommandHttp.js';
import { literal, shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { publicReference, publicReferencePattern } from '../packages/mistri/src/server/forms/publicReference.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { configureFormKey } from '../packages/mistri/src/server/forms/formKey.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { createTenantEnrollment } from '../packages/mistri/src/server/tenant/tenantEnrollment.js';
import { createTenantAuthenticatedHttpServer } from '../packages/mistri/src/server/tenant/tenantAuthenticatedHttp.js';
import { commandProblem } from '../packages/mistri/src/server/api/apiCommandResponse.js';
import { refusalApiDetail } from '../packages/mistri/src/server/commands/commandErrors.js';
import { componentRoutes } from '../packages/mistri/src/server/http/componentRoutes.js';
import { openTenantEngine } from './support/tenantDialects.js';
import { parseTestApp } from './support/commandCatalog.js';

async function rawRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.end(options.body);
    else req.end();
  });
}

test('SQLite tenant App honors declared date types on TEXT columns during enrollment and queries', async (t) => {
  const binding = { appId: 'ledger', source: { id: 'business', connection: 'ledger-db' }, storeId: 'ledger-dates' };
  const engine = await openTenantEngine('sqlite', {
    sqlite: `CREATE TABLE org (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
      CREATE TABLE invoice (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL REFERENCES org(id), issued_at TEXT NOT NULL);
      INSERT INTO org VALUES ('north', 'North Co');
      INSERT INTO invoice VALUES ('inv-1', 'north', '2026-03-01');`,
    postgres: '',
    tables: ['invoice', 'org'],
    database: 'unused',
  });
  t.after(async () => {
    await engine.close();
  });
  await engine.provisionStore(binding);
  await engine.migrateCommandJournal();
  await engine.maintenance(binding, async (admin) => {
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putPlatform({ status: 'active', expectedVersion: null });
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'alice',
      membershipId: 'north-alice',
      status: 'active',
      validUntil: 1_000_000,
      expectedVersion: null,
      roles: ['staff'],
    });
  });
  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId: binding.appId,
    storeId: binding.storeId,
    ownership: { org: { kind: 'platform' }, invoice: { kind: 'tenant', column: 'tenant_id' } },
    resolveMembershipRows: () => ({ org: true, invoice: true }),
    resolveRows: () => ({ org: true, invoice: true }),
    resolvePlatformRows: () => ({ org: true, invoice: true }),
  });
  const app = parseTestApp(
    {
      id: binding.appId,
      name: 'Ledger',
      sources: { business: { connection: binding.source.connection } },
      resources: {
        org: { owner: 'platform' },
        invoice: { owner: 'tenant', types: { issued_at: 'date' } },
      },
      auth: {
        rows: 'tenant',
        tenancy: { label: 'Organization', profile: 'org', platform: { label: 'Platform' } },
        roles: { staff: { realm: 'tenant', read: true } },
      },
      views: {
        invoices: { kind: 'list', from: 'invoice' },
        board: {
          kind: 'dashboard',
          label: 'Board',
          windows: ['last 30 days'],
          sections: [{ kind: 'metric', title: 'Issued', from: 'invoice', over: 'issued_at' }],
        },
      },
      home: 'invoices',
      nav: [{ id: 'work', label: 'Work', realm: 'tenant', children: ['invoices', 'board'] }],
    },
    'ledger.ts',
  );
  const service = await createTenantEnrollment<{ cookie?: string }>({
    app,
    policy,
    source: { ...binding.source, existingPath: engine.path },
    deployment: 'dates-gen',
    roles: ['staff'],
    maxLifetimeMs: 60_000,
    now: () => 100,
    verifySession: (req) => (req.cookie === 'alice' ? { id: 'alice', who: 'alice@example.test' } : null),
  });
  t.after(() => service.retire());
  const colType = await service.deployment.withContext(
    { cookie: 'alice' },
    ['north'],
    (ctx) => ctx.schema.tables.find((table) => table.id === 'invoice')?.columns.find((column) => column.name === 'issued_at')?.type,
  );
  assert.equal(colType, 'TEXT as date');
});

test('sendCompressed compresses >1 KB JSON and /_components/* assets with Brotli or gzip and sets Vary', async (t) => {
  const bigScript = `export const payload = ${JSON.stringify('x'.repeat(2048))};\n`;
  const bigJson = { items: Array.from({ length: 60 }, (_, i) => ({ id: i, label: `Record number ${i}` })) };
  const server = createServer(async (req, res) => {
    if (req.url === '/big.json') {
      sendCompressed(req, res, 200, JSON.stringify(bigJson), { 'Content-Type': 'application/json; charset=utf-8' });
      return;
    }
    if (req.url === '/small.json') {
      sendCompressed(req, res, 200, JSON.stringify({ ok: true }), { 'Content-Type': 'application/json; charset=utf-8' });
      return;
    }
    const handled = componentRoutes({
      req,
      res,
      path: req.url ?? '/',
      mount: { base: '', prefix: '' },
      identity: { id: 'user-1', name: 'User', roles: [] },
      appHosts: [
        {
          app: {
            app: { id: 'demo', views: {}, resources: {} } as never,
            components: { files: { 'widget-abc12345.js': bigScript }, entries: {}, publicEntries: {} } as never,
          },
        } as never,
      ],
    } as never);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const br = await rawRequest(addr.port, '/big.json', { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(String(br.headers.vary), /Accept-Encoding/i);
  assert.deepEqual(JSON.parse(brotliDecompressSync(br.raw).toString('utf8')), bigJson);

  const gz = await rawRequest(addr.port, '/demo/_components/widget-abc12345.js', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(String(gz.headers.vary), /Accept-Encoding/i);
  assert.equal(gunzipSync(gz.raw).toString('utf8'), bigScript);

  const small = await rawRequest(addr.port, '/small.json', { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(small.status, 200);
  assert.equal(small.headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(small.raw.toString('utf8')), { ok: true });
});

test('tenant public host serves POST /api/forms/<key>/check/<step> and validates step input', async (t) => {
  resetPublicFormLimits();
  const binding = { appId: 'portal', source: { id: 'business', connection: 'portal-db' }, storeId: 'portal-store' };
  const NORTH = 'north-intake-AAAAAAAAAAAAAAAA';
  const engine = await openTenantEngine('sqlite', {
    sqlite: `CREATE TABLE org (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, intake_address TEXT);
      CREATE TABLE request_row (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL REFERENCES org(id),
        name TEXT, email TEXT, status TEXT NOT NULL);
      INSERT INTO org VALUES ('north', 'North Co', '${NORTH}');`,
    postgres: '',
    tables: ['request_row', 'org'],
    database: 'unused',
  });
  const directory = mkdtempSync(join(tmpdir(), 'mistri-tenant-step-check-'));
  const disposeKey = configureFormKey(binding.appId, { MISTRI_FORM_KEY: 'k'.repeat(40) });
  let auth: Awaited<ReturnType<typeof createAppAuth>> | undefined;
  let owner: Awaited<ReturnType<typeof createTenantAuthenticatedHttpServer>> | undefined;
  t.after(async () => {
    try {
      owner?.server.closeAllConnections();
      await owner?.retire();
    } finally {
      disposeKey();
      auth?.close();
      await engine.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  await engine.provisionStore(binding);
  await engine.migrateCommandJournal();
  provisionSqlitePublicPlacementJournal(engine.path);
  await engine.maintenance(binding, async (admin) => {
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putPlatform({ status: 'active', expectedVersion: null });
  });
  const app = parseTestApp(
    {
      id: binding.appId,
      name: 'Portal',
      sources: { business: { connection: binding.source.connection } },
      resources: {
        org: { owner: 'platform' },
        request_row: { access: 'write', owner: 'tenant' },
      },
      auth: {
        store: join(directory, 'auth.db'),
        signUp: 'open',
        rows: 'tenant',
        tenancy: { label: 'Organization', profile: 'org', platform: { label: 'Platform' } },
        roles: { staff: { realm: 'tenant', read: true } },
      },
      views: {
        requests: { kind: 'list', from: 'request_row' },
        apply: {
          kind: 'form',
          label: 'Apply',
          public: true,
          steps: [
            { id: 'about', label: 'About', fields: ['name'] },
            { id: 'contact', label: 'Contact', fields: ['email'] },
          ],
          command: {
            id: 'submit_request',
            version: 1,
            input: {
              name: { label: 'Name', type: 'text', min: 3, max: 80 },
              email: { label: 'Email', type: 'text', format: 'email' },
            },
          },
        },
      },
      home: 'requests',
      nav: [{ id: 'work', label: 'Work', realm: 'tenant', children: ['requests'] }],
    },
    'portal.ts',
  );
  const commands = defineCommands({
    submit_request: defineCommand({
      targets: 'none',
      source: 'business',
      target: 'request_row',
      public: true,
      read: ['request_row'],
      write: ['request_row'],
      input: {
        name: { label: 'Name', type: 'text', min: 3, max: 80 },
        email: { label: 'Email', type: 'text', format: 'email' },
      },
      output: shape({ reference: text({ pattern: publicReferencePattern('REQ') }), message: literal('Submitted') }),
      async handle({ tx }, input) {
        await tx.insert({ table: 'request_row', values: { id: randomUUID(), name: input.name, email: input.email, status: 'new' } });
        return { reference: publicReference('REQ'), message: 'Submitted' as const };
      },
    }),
  });
  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId: binding.appId,
    storeId: binding.storeId,
    ownership: { org: { kind: 'platform' }, request_row: { kind: 'tenant', column: 'tenant_id' } },
    resolveMembershipRows: () => ({ org: true, request_row: true }),
    resolveRows: () => ({ org: true, request_row: true }),
    resolvePlatformRows: () => ({ org: true, request_row: true }),
    intake: { address: 'intake_address' },
    resultReferences: { submit_request: () => [] },
  });
  const front = createServer();
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  const frontAddr = front.address();
  assert.ok(frontAddr && typeof frontAddr === 'object');
  const port = frontAddr.port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    front.closeAllConnections();
    await new Promise<void>((resolve) => front.close(() => resolve()));
  });
  const loaded = { path: join(directory, 'app.ts'), app, pages: parsePagesConfig({ pages: [] }, 'portal pages'), sources: {} };
  const savedSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = 'tenant-step-check-secret-long-enough-32';
  try {
    auth = await createAppAuth(loaded, { baseURL: origin, trustedOrigins: [origin] });
  } finally {
    if (savedSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = savedSecret;
  }
  const bound = { host: '127.0.0.1', port };
  owner = await createTenantAuthenticatedHttpServer({
    loaded,
    auth,
    browser: true,
    publicURL: origin,
    bound,
    enrollment: {
      policy,
      source: { ...binding.source, existingPath: engine.path },
      deployment: 'step-check-gen',
      roles: ['staff'],
      maxLifetimeMs: 60_000,
      commands: { registry: commands },
    },
  }).catch((error) => {
    throw new Error(`createTenantAuthenticatedHttpServer failed: ${refusalReasons(error).join(' | ')}`, { cause: error });
  });
  front.on('request', (req, res) => owner!.server.emit('request', req, res));

  // Step 'about' with short name -> 200 with field problem (not 404).
  const bad = await rawRequest(port, `/api/forms/apply/check/about?via=${NORTH}`, {
    method: 'POST',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin },
    body: JSON.stringify({ input: { name: 'Al' } }),
  });
  assert.equal(bad.status, 200, bad.raw.toString('utf8'));
  const badBody = JSON.parse(bad.raw.toString('utf8')) as { problems: Record<string, string> };
  assert.ok(badBody.problems.name, `expected problem on name, got ${JSON.stringify(badBody)}`);

  // Step 'about' with valid name -> 200 with empty problems.
  const good = await rawRequest(port, `/api/forms/apply/check/about?via=${NORTH}`, {
    method: 'POST',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', origin },
    body: JSON.stringify({ input: { name: 'Ada Lovelace' } }),
  });
  assert.equal(good.status, 200, good.raw.toString('utf8'));
  assert.deepEqual(JSON.parse(good.raw.toString('utf8')), { problems: {} });
});

test('signed-in tenant commands support refuse({ keep }), refuse({ api: true }) detail, and lookup files.read(id) + write', async (t) => {
  const binding = { appId: 'desk', source: { id: 'business', connection: 'desk-db' }, storeId: 'desk-cmds' };
  const engine = await openTenantEngine('sqlite', {
    sqlite: `CREATE TABLE org (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
      CREATE TABLE account_row (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL REFERENCES org(id),
        failures INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE attempt_log (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL REFERENCES org(id), note TEXT NOT NULL);
      CREATE TABLE doc (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL REFERENCES org(id),
        file_name TEXT NOT NULL, data BLOB NOT NULL);
      INSERT INTO org VALUES ('north', 'North Co');
      INSERT INTO account_row VALUES ('a1', 'north', 0, 0);
      INSERT INTO doc VALUES ('d1', 'north', 'brief.txt', X'68656c6c6f');`,
    postgres: '',
    tables: ['attempt_log', 'doc', 'account_row', 'org'],
    database: 'unused',
  });
  t.after(async () => {
    await engine.close();
  });
  await engine.provisionStore(binding);
  await engine.migrateCommandJournal();
  await engine.maintenance(binding, async (admin) => {
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putPlatform({ status: 'active', expectedVersion: null });
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'alice',
      membershipId: 'north-alice',
      status: 'active',
      validUntil: 1_000_000,
      expectedVersion: null,
      roles: ['staff'],
    });
  });
  const everything = { org: true, account_row: true, attempt_log: true, doc: true };
  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId: binding.appId,
    storeId: binding.storeId,
    ownership: {
      org: { kind: 'platform' },
      account_row: { kind: 'tenant', column: 'tenant_id' },
      attempt_log: { kind: 'tenant', column: 'tenant_id' },
      doc: { kind: 'tenant', column: 'tenant_id' },
    },
    resolveMembershipRows: () => everything,
    resolveRows: () => everything,
    resolvePlatformRows: () => everything,
    resultReferences: { try_pin: () => [], api_check: () => [], internal_check: () => [], stamp_from_file: () => [] },
  });
  const app = parseTestApp(
    {
      id: binding.appId,
      name: 'Desk',
      sources: { business: { connection: binding.source.connection } },
      resources: {
        org: { owner: 'platform' },
        account_row: { access: 'write', owner: 'tenant' },
        attempt_log: { access: 'write', owner: 'tenant' },
        doc: { access: 'write', owner: 'tenant', file: { name: 'file_name', content: 'data' } },
      },
      auth: {
        rows: 'tenant',
        tenancy: { label: 'Organization', profile: 'org', platform: { label: 'Platform' } },
        roles: { staff: { realm: 'tenant', read: true, commands: ['try_pin', 'api_check', 'internal_check', 'stamp_from_file'] } },
      },
      views: { accounts: { kind: 'list', from: 'account_row' } },
      home: 'accounts',
      nav: [{ id: 'work', label: 'Work', realm: 'tenant', children: ['accounts'] }],
    },
    'desk.ts',
  );
  const registry = defineCommands({
    try_pin: defineCommand({
      source: 'business',
      target: 'account_row',
      read: ['account_row', 'attempt_log'],
      write: ['account_row', 'attempt_log'],
      refused: { writes: ['account_row', 'attempt_log'] },
      input: {},
      output: shape({ ok: text() }),
      async handle({ db, record }) {
        await db.attempt_log.insert({ id: 'should-rollback', note: 'rolled back' });
        refuse('Invalid PIN.', {
          keep: async (kept) => {
            await kept.attempt_log.insert({ id: 'kept-1', note: 'wrong pin' });
            const cur = (await kept.account_row.get({ id: String(record.id) }))!;
            await kept.account_row.update(cur, { failures: Number(cur.failures) + 1 });
          },
        });
      },
    }),
    api_check: defineCommand({
      source: 'business',
      target: 'account_row',
      read: ['account_row'],
      write: ['account_row'],
      input: {},
      output: shape({ ok: text() }),
      handle() {
        refuse('Quota exceeded for this workspace.', { api: true });
      },
    }),
    internal_check: defineCommand({
      source: 'business',
      target: 'account_row',
      read: ['account_row'],
      write: ['account_row'],
      input: {},
      output: shape({ ok: text() }),
      handle() {
        refuse('Internal detail that must stay private.');
      },
    }),
    stamp_from_file: defineCommand({
      source: 'business',
      target: 'account_row',
      read: ['account_row', 'attempt_log', 'doc'],
      write: ['account_row', 'attempt_log', 'doc'],
      input: { upload: { type: 'files', from: 'doc', accept: ['text/plain'], max: 1 } },
      output: shape({ seen: text() }),
      async lookup({ files }, input) {
        const ids = input.upload as string[];
        const file = await files.read(ids[0]!);
        return { text: Buffer.from(file.data).toString('utf8') };
      },
      async handle({ db, lookup }, input) {
        const textValue = (lookup as { text: string }).text;
        const uploaded = input.upload as Array<Parameters<typeof db.doc.insertFile>[0]>;
        await db.doc.insertFile(uploaded[0]!, { id: 'stored-1' });
        await db.attempt_log.insert({ id: 'from-file', note: textValue });
        return { seen: textValue };
      },
    }),
  });

  const service = await createTenantEnrollment<{ cookie?: string }>({
    app,
    policy,
    source: { ...binding.source, existingPath: engine.path },
    deployment: 'cmd-wave1',
    roles: ['staff'],
    maxLifetimeMs: 60_000,
    now: () => 100,
    commands: { registry },
    verifySession: (req) => (req.cookie === 'alice' ? { id: 'alice', who: 'alice@example.test' } : null),
  });
  t.after(() => service.retire());

  // 1. refuse(..., { keep }) persists keep writes and returns 409 not_applied (not unknown).
  let keepErr: unknown;
  try {
    await service.deployment.execute({ cookie: 'alice' }, ['north'], {
      command: 'try_pin',
      commandVersion: 1,
      key: { id: 'a1' },
      expectedVersion: 0,
      idempotencyKey: 'try-pin-00000001',
      input: {},
    });
  } catch (err) {
    keepErr = err;
  }
  assert.ok(keepErr instanceof BusinessCommandExecutionError, String(keepErr));
  const httpKeep = businessCommandHttpError(keepErr);
  assert.equal(httpKeep.status, 409);
  assert.equal(httpKeep.body.outcome, 'not_applied');
  assert.equal(httpKeep.body.message, 'Invalid PIN.');
  assert.deepEqual(
    (await engine.all('SELECT id, note FROM attempt_log ORDER BY id')).map((r) => ({ ...r })),
    [{ id: 'kept-1', note: 'wrong pin' }],
  );
  assert.deepEqual(
    (await engine.all('SELECT failures, version FROM account_row WHERE id = ?', ['a1'])).map((r) => ({ ...r })),
    [{ failures: 1, version: 1 }],
  );

  // 2. refuse(..., { api: true }) preserves detail over API; without { api: true }, keeps generic wording.
  let apiErr: unknown;
  try {
    await service.deployment.execute({ cookie: 'alice' }, ['north'], {
      command: 'api_check',
      commandVersion: 1,
      key: { id: 'a1' },
      expectedVersion: 1,
      idempotencyKey: 'api-check-000001',
      input: {},
    });
  } catch (err) {
    apiErr = err;
  }
  assert.ok(apiErr instanceof BusinessCommandExecutionError, String(apiErr));
  const apiProblem = commandProblem(apiErr.code, apiErr.outcome, apiErr.field, undefined, refusalApiDetail(apiErr));
  assert.equal(apiProblem.status, 409);
  assert.equal(apiProblem.detail, 'Quota exceeded for this workspace.');

  let privErr: unknown;
  try {
    await service.deployment.execute({ cookie: 'alice' }, ['north'], {
      command: 'internal_check',
      commandVersion: 1,
      key: { id: 'a1' },
      expectedVersion: 1,
      idempotencyKey: 'priv-check-00001',
      input: {},
    });
  } catch (err) {
    privErr = err;
  }
  assert.ok(privErr instanceof BusinessCommandExecutionError, String(privErr));
  const privProblem = commandProblem(privErr.code, privErr.outcome, privErr.field, undefined, refusalApiDetail(privErr));
  assert.equal(privProblem.status, 409);
  assert.equal(privProblem.detail, undefined);

  // 3. lookup files.read(id) followed by a main transaction write commits cleanly.
  const staged = (await service.deployment.stage({ cookie: 'alice' }, ['north'], {
    command: 'stamp_from_file',
    field: 'upload',
    file: { name: 'brief.txt', type: 'text/plain', data: Buffer.from('hello').toString('base64') },
  })) as { id?: string; refused?: unknown };
  assert.ok(staged.id, JSON.stringify(staged));
  const stamped = await service.deployment
    .execute({ cookie: 'alice' }, ['north'], {
      command: 'stamp_from_file',
      commandVersion: 1,
      key: { id: 'a1' },
      expectedVersion: 1,
      idempotencyKey: 'stamp-file-00001',
      input: { upload: [staged.id] },
    })
    .catch((err) => {
      throw new Error(`stamp_from_file failed: ${refusalReasons(err).join(' | ')}`, { cause: err });
    });
  assert.equal(stamped.status, 'applied');
  assert.deepEqual(JSON.parse(JSON.stringify(stamped.result)), { seen: 'hello' });
  assert.deepEqual(
    (await engine.all('SELECT id, note FROM attempt_log WHERE id = ?', ['from-file'])).map((r) => ({ ...r })),
    [{ id: 'from-file', note: 'hello' }],
  );
});

test('plain App public command calling tx.remove() is refused at runtime with PUBLIC_REMOVAL', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-public-remove-'));
  const file = join(directory, 'plain.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO item VALUES (1, 'Keep me');`);
  db.close();
  migrateSqliteCommandJournal(file);
  const registry = new Registry();
  registry.add({ id: 'plain-db', name: 'Plain', url: file, writable: true, source: 'config' });
  t.after(async () => {
    await registry.closeAll();
    rmSync(directory, { recursive: true, force: true });
  });
  const app = parseAppConfig(
    {
      id: 'plain',
      name: 'Plain',
      sources: { main: { connection: 'plain-db' } },
      resources: { item: { access: 'write' } },
      auth: { roles: { staff: { read: true } } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'plain fixture',
  );
  const commands = defineCommands({
    drop_item: defineCommand({
      targets: 'none',
      public: true,
      source: 'main',
      target: 'item',
      read: ['item'],
      write: ['item'],
      input: {},
      output: shape({ ok: text() }),
      async handle({ tx }) {
        await tx.remove({ table: 'item', key: { id: 1 } });
        return { ok: 'deleted' };
      },
    }),
  });
  const resources = await loadAppRuntimeResources(registry, app, 'plain-db');
  const binding = bindBusinessCommands({ app, registry: commands, resources, writableConnection: () => true });
  await assert.rejects(
    executeBusinessCommand(
      binding,
      { id: 'public', appId: 'plain', roles: [], kind: 'public' },
      { command: 'drop_item', commandVersion: 1, key: {}, expectedVersion: 0, idempotencyKey: 'pub-remove-00001', input: {} },
    ),
    (error: unknown) => {
      assert.ok(error instanceof BusinessCommandExecutionError);
      assert.equal(error.code, 'forbidden');
      return true;
    },
  );
  const check = new DatabaseSync(file);
  try {
    assert.deepEqual(
      check
        .prepare('SELECT id, name FROM item')
        .all()
        .map((row) => ({ ...row })),
      [{ id: 1, name: 'Keep me' }],
    );
  } finally {
    check.close();
  }
});
