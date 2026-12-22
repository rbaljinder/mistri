/**
 * Pre-1.0 Wave 2 regression tests covering:
 *  - Fail-closed webhook command execution (requires service role or public command)
 *  - Tenant-App load-time refusal for custom routes and middleware
 *  - Generated Rows literal unions for CHECK (...) vocabulary columns
 *  - Configurable auth.session (idle & absolute) parsing and absolute expiry enforcement
 *  - Preview graduation of field.files, field.signature, Loaded + ignoring synthesized assistant defaults
 *  - Skipping 0-event receipts of non-subscribed commands in eventDeliveryStore.discover()
 *  - SQLite boolean wire parity on App /api/insert and /api/update
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { createApp } from './support/createApp.js';
import { eventDeliveryFixture, eventDeliveryPolicy } from './support/eventDeliveryFixture.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { typesForSchema } from '../packages/mistri/src/server/typegen.js';
import { parseAuthGrants } from '../packages/mistri/src/shared/appAuthGrants.js';
import { parseAppAssistant } from '../packages/mistri/src/shared/appAssistant.js';
import { previewFieldsUsed, previewKeysUsed } from '../packages/mistri/src/shared/preview.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { readPostgresSessionDirect } from '../packages/mistri/src/server/auth/fastSessionRead.js';
import { field } from '../packages/mistri/src/server/commands/commandFields.js';
import { createSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { EVENT_DELIVERY_TABLES } from '../packages/mistri/src/adapters/events/eventDeliverySchema.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';

const ROOT = resolve('.');
const COMMANDS_IMPORT = resolve(ROOT, 'packages/mistri/src/server/commands.ts');

async function linkMistriPackage(dir: string): Promise<void> {
  await mkdir(join(dir, 'node_modules', '@mistriwork'), { recursive: true });
  await symlink(resolve(ROOT, 'packages/mistri'), join(dir, 'node_modules', '@mistriwork', 'mistri'), 'dir');
}

test('defineWebhook refuses non-public commands with 403 when the App has no service: true role', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-wave2-webhook-'));
  const prevSecret = process.env.MISTRI_WAVE2_HOOK_SECRET;
  process.env.MISTRI_WAVE2_HOOK_SECRET = 'wave2-webhook-secret';
  t.after(async () => {
    if (prevSecret === undefined) delete process.env.MISTRI_WAVE2_HOOK_SECRET;
    else process.env.MISTRI_WAVE2_HOOK_SECRET = prevSecret;
    await rm(dir, { recursive: true, force: true });
  });

  const dbPath = join(dir, 'data.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE item (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL); INSERT INTO item (title) VALUES ('initial');`);
  db.close();

  await linkMistriPackage(dir);
  await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
  await mkdir(join(dir, 'routes', 'webhooks'), { recursive: true });
  await writeFile(
    join(dir, 'app.ts'),
    `export default {
  id: 'hookapp',
  name: 'Hook App',
  connection: 'db',
  resources: { item: { access: 'write' } },
  views: { items: { kind: 'list', from: 'item', label: 'Items', show: ['title'] } },
  nav: ['items'],
  auth: {
    roles: { admin: { read: true, write: false, commands: ['renameItem'] } },
    public: { read: ['item'] },
  },
};`,
  );
  await writeFile(
    join(dir, 'commands.ts'),
    `import { defineCommand, defineCommands, field, shape, text } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineCommands({
  renameItem: defineCommand({
    targets: 'none',
    source: 'db',
    target: 'item',
    read: ['item'],
    write: ['item'],
    input: { title: field.text() },
    output: shape({ title: text() }),
    async handle(ctx, input) {
      await ctx.db.item.insert({ title: input.title });
      return { title: input.title };
    },
  }),
});`,
  );
  await writeFile(
    join(dir, 'routes', 'webhooks', 'ingest.route.ts'),
    `import { defineWebhook } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineWebhook({
  verify: { hmac: 'sha256', header: 'x-sig', secret: 'MISTRI_WAVE2_HOOK_SECRET' },
  commands: ['renameItem'],
  async handle({ bodyJson, run }) {
    const body = bodyJson<{ title: string }>();
    return await run('renameItem', { title: body.title });
  },
});`,
  );

  const registry = new Registry();
  registry.add({ id: 'db', name: 'db', url: dbPath, source: 'config', writable: true });
  t.after(() => registry.closeAll());
  const loaded = await loadApp(dir, { lock: 'report' });
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({
    registry,
    bound,
    apps: [
      {
        app: loaded,
        pages: loaded.pages,
        auth: {
          spec: loaded.app.auth!,
          store: join(dir, 'auth.db'),
          close() {},
          handler: async () => {},
          session: async () => null,
        },
      },
    ],
  });
  server.listen(0, bound.host);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = (server.address() as { port: number }).port;
  bound.port = port;

  const payload = JSON.stringify({ title: 'from-webhook' });
  const sig = createHmac('sha256', 'wave2-webhook-secret').update(payload).digest('hex');
  const res = await fetch(`http://127.0.0.1:${port}/webhooks/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sig': sig },
    body: payload,
  });
  assert.equal(res.status, 403);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /service role/i);
});

test('tenant Apps load custom routes, webhooks, and middleware while validating roles', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-wave2-tenant-routes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await linkMistriPackage(dir);
  await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
  await writeFile(
    join(dir, 'app.ts'),
    `export default {
  id: 'tenantapp',
  name: 'Tenant App',
  sources: { main: { connection: 'db', default: true } },
  resources: { item: { access: 'write', owner: 'tenant' } },
  views: { items: { kind: 'list', from: 'item', label: 'Items', show: ['title'] } },
  nav: ['items'],
  auth: {
    rows: 'tenant',
    roles: { member: { read: ['item'], write: ['item'] } },
  },
};`,
  );

  await mkdir(join(dir, 'routes'), { recursive: true });
  await writeFile(
    join(dir, 'routes', 'ping.route.ts'),
    `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({ methods: ['GET'], auth: 'public', handle: () => ({ ok: true }) });`,
  );
  const loadedPublic = await loadApp(dir, { lock: 'report' });
  assert.equal(loadedPublic.routes?.length, 1);

  await writeFile(
    join(dir, 'routes', 'mutate.route.ts'),
    `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({ methods: ['POST'], auth: { roles: ['member'] }, handle: () => ({ ok: true }) });`,
  );
  const loadedMutate = await loadApp(dir, { lock: 'report' });
  assert.equal(loadedMutate.routes?.length, 2);

  await writeFile(
    join(dir, 'routes', 'bad-role.route.ts'),
    `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({ methods: ['POST'], auth: { roles: ['nonexistent'] }, handle: () => ({ ok: true }) });`,
  );
  await assert.rejects(() => loadApp(dir, { lock: 'report' }), /\[route-auth\].*unknown role/i);

  await rm(join(dir, 'routes'), { recursive: true, force: true });
  await writeFile(
    join(dir, 'middleware.ts'),
    `import { defineMiddleware } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineMiddleware({ handle: () => undefined });`,
  );
  const loadedWithMw = await loadApp(dir, { lock: 'report' });
  assert.ok(loadedWithMw.middleware);
});

test('typesForSchema emits literal unions in Rows for CHECK (...) vocabulary columns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-wave2-typegen-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'vocab.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE invoice (
      id INTEGER PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('open', 'paid', 'void')),
      priority TEXT CHECK (priority IN ('low', 'high')),
      note TEXT NOT NULL
    );
  `);
  db.close();

  const adapter = new SqliteAdapter(dbPath);
  t.after(() => adapter.close());
  const schema = await adapter.introspect();
  const output = typesForSchema(schema, 'Billing');
  assert.match(output, /status: "open" \| "paid" \| "void";/);
  assert.match(output, /priority: "low" \| "high" \| null;/);
  assert.match(output, /note: string\b/);
});

test('auth.session parses idle/absolute durations, validates bounds, and enforces absolute expiry', async (t) => {
  const parsed = parseAuthGrants(
    {
      session: { idle: '30 minutes', absolute: '12 hours' },
      roles: { staff: { read: true } },
    },
    'test',
    { read: ['item'], write: [] },
    0,
  );
  assert.deepEqual(parsed?.session, { idleSeconds: 1800, absoluteSeconds: 43200 });

  assert.throws(
    () =>
      parseAuthGrants(
        { session: { idle: '12 hours', absolute: '1 hour' }, roles: { staff: { read: true } } },
        'test',
        { read: ['item'], write: [] },
        0,
      ),
    /absolute must be at least as long as.*idle/,
  );
  assert.throws(
    () => parseAuthGrants({ session: { idle: '1 minute' }, roles: { staff: { read: true } } }, 'test', { read: ['item'], write: [] }, 0),
    /between "5 minutes" and "90 days"/,
  );

  // Verify direct PostgreSQL fast-path enforces absoluteMs on createdAt even when expiresAt is in the future.
  const secret = 'test-auth-secret-32-chars-minimum!!';
  const token = 'session-token-abc';
  const sig = createHmac('sha256', secret).update(token).digest('base64');
  const cookie = `mistri-app.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const fakePool = {
    query: async () => ({
      rows: [
        {
          s_id: 's1',
          s_expiresAt: new Date(nowMs + 3_600_000),
          s_token: token,
          s_createdAt: new Date(nowMs - 7_200_000), // created 2 hours ago
          s_updatedAt: new Date(nowMs - 60_000),
          s_ipAddress: null,
          s_userAgent: null,
          s_userId: 'u1',
          s_impersonatedBy: null,
          u_id: 'u1',
          u_name: 'Alice',
          u_email: 'alice@example.test',
          u_emailVerified: true,
          u_image: null,
          u_createdAt: new Date(nowMs - 86_400_000),
          u_updatedAt: new Date(nowMs - 86_400_000),
          u_role: 'staff',
          u_banned: false,
          u_banReason: null,
          u_banExpires: null,
        },
      ],
    }),
  };
  const fakeReq = { headers: { cookie } } as IncomingMessage;
  // Within 3-hour absolute cap -> valid
  const within = await readPostgresSessionDirect(
    fakePool as never,
    fakeReq,
    'mistri-app.session_token',
    secret,
    () => nowMs,
    3 * 3_600_000,
  );
  assert.equal(within?.user.id, 'u1');
  // Past 1-hour absolute cap -> rejected as null even though sliding expiresAt is still in the future
  const past = await readPostgresSessionDirect(fakePool as never, fakeReq, 'mistri-app.session_token', secret, () => nowMs, 1 * 3_600_000);
  assert.equal(past, null);

  // Verify createAppAuth accepts auth.session cleanly on SQLite store.
  const dir = await mkdtemp(join(tmpdir(), 'mistri-wave2-auth-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const appDef = parseAppConfig(
    {
      id: 'sessapp',
      name: 'Session App',
      connection: 'db',
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item', label: 'Items' } },
      nav: ['items'],
      auth: {
        store: join(dir, 'auth.db'),
        session: { idle: '30 minutes', absolute: '8 hours' },
        roles: { staff: { read: true } },
      },
    },
    'sessapp',
  );
  const runtime = await createAppAuth({ path: join(dir, 'app.ts'), dir, app: appDef, pages: [], sources: {}, origins: [] } as never, {
    baseURL: 'http://127.0.0.1:4111',
    trustedOrigins: ['http://127.0.0.1:4111'],
    environment: { BETTER_AUTH_SECRET: secret },
  });
  t.after(() => runtime.close());
  assert.ok(runtime);
});

test('previewKeysUsed ignores synthesized assistant defaults and field.files / field.signature are graduated', () => {
  const assistant = parseAppAssistant({ model: 'claude-sonnet-4-5' }, { roles: ['staff'], actions: { item: [] } }, 'test.assistant');
  const used = previewKeysUsed({ assistant });
  assert.deepEqual(used, [], `synthesized defaults must not appear in previewKeysUsed: ${JSON.stringify(used)}`);

  const explicit = parseAppAssistant(
    { model: 'claude-sonnet-4-5', reasoning: 'expanded' },
    { roles: ['staff'], actions: { item: [] } },
    'test.assistant',
  );
  assert.deepEqual(previewKeysUsed({ assistant: explicit }), []);

  const fields = previewFieldsUsed({
    uploadDoc: { input: { doc: field.files('attachment'), sig: field.signature('signature_file'), when: field.time() } },
  });
  assert.deepEqual(fields, []);
});

test('eventDeliveryStore.discover skips 0-event receipts of non-subscribed commands', async (t) => {
  const policy = eventDeliveryPolicy(1, 'app');
  const fixture = eventDeliveryFixture(t, policy);

  // Record a real receipt for a non-subscribed command that declares no events (event_count IS NULL).
  const operations = new TransactionOperations();
  fixture.db.exec('BEGIN IMMEDIATE');
  try {
    await createSqliteCommandJournal(fixture.db, operations, { scope: 'app', ...policy.source }).commit(
      {
        id: randomUUID(),
        appId: policy.source.appId,
        actorId: 'service:tick',
        commandId: 'idleSweep',
        commandVersion: 1,
        idempotencyKey: `attempt-${randomUUID()}`,
        fingerprint: 'fp-idle',
        resultJson: '{}',
        requestId: 'req-idle-1',
        completedAt: '2026-09-08T12:00:00.000Z',
      },
      { target: 'effects', keyJson: '{"id":1}', changesJson: '[]' },
    );
    await operations.finish();
    fixture.db.exec('COMMIT');
  } catch (error) {
    await operations.finish().catch(() => {});
    if (fixture.db.isTransaction) fixture.db.exec('ROLLBACK');
    throw error;
  }

  const store = fixture.open();
  assert.deepEqual(await store.discover(), { scanned: 0, scheduled: 0, pressure: false });

  const receiptRows = fixture.db.prepare(`SELECT count(*) AS n FROM "${EVENT_DELIVERY_TABLES.delivery}" WHERE kind='receipt'`).get() as {
    n: number;
  };
  assert.equal(receiptRows.n, 0, 'non-event command receipt must not write a zero-event delivery row');
});

test('App /api/insert and /api/update on SQLite return JSON booleans instead of 1/0', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-wave2-sqlite-bool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'bools.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE device (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      in_service BOOLEAN NOT NULL DEFAULT 1,
      flagged INTEGER NOT NULL DEFAULT 0 CHECK (flagged IN (0, 1))
    );
  `);
  db.close();

  await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
  await writeFile(
    join(dir, 'app.ts'),
    `export default {
  id: 'devices',
  name: 'Devices',
  connection: 'db',
  resources: { device: { access: 'write' } },
  views: { devices: { kind: 'list', from: 'device', label: 'Devices', show: ['name', 'in_service', 'flagged'] } },
  nav: ['devices'],
};`,
  );

  const registry = new Registry();
  registry.add({ id: 'db', name: 'db', url: dbPath, source: 'config', writable: true });
  t.after(() => registry.closeAll());
  const loaded = await loadApp(dir, { lock: 'report' });
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [{ app: loaded, pages: loaded.pages }] });
  server.listen(0, bound.host);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = (server.address() as { port: number }).port;
  bound.port = port;

  const insertRes = await fetch(`http://127.0.0.1:${port}/api/insert`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ app: 'devices', table: 'device', values: { name: 'Router', in_service: true, flagged: false } }),
  });
  assert.equal(insertRes.status, 200);
  const inserted = (await insertRes.json()) as { key: { id: number }; row: Record<string, unknown>; applied: Record<string, unknown> };
  assert.strictEqual(inserted.row.in_service, true);
  assert.strictEqual(inserted.row.flagged, false);
  assert.strictEqual(inserted.applied.in_service, true);
  assert.strictEqual(inserted.applied.flagged, false);

  const updateRes = await fetch(`http://127.0.0.1:${port}/api/update`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ app: 'devices', table: 'device', key: inserted.key, values: { in_service: false, flagged: true } }),
  });
  assert.equal(updateRes.status, 200);
  const updated = (await updateRes.json()) as { applied: Record<string, unknown> };
  assert.strictEqual(updated.applied.in_service, false);
  assert.strictEqual(updated.applied.flagged, true);
});
