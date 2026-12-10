/**
 * Wave 1 (v1.9.0 Security & Data Safety Follow-Ups) test suite:
 * - 1.1: Tenant membership display names (`actor.name` vs `actor.accountName`) + `mistri tenant grant --name`
 * - 1.2: Pre-transaction write grant fast-reject (Gap 825 part 2) — zero write transactions opened on grant-refused writes
 * - 1.3: Per-role create-only columns (`fields.<table>.create`) & opt-in safe trigger messages (`MISTRI_SAFE:`)
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import type { IncomingMessage, Server } from 'node:http';
import { createApp } from './support/createApp.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { MISTRI_SAFE_TRIGGER_PREFIX, safeTriggerMessage } from '../packages/engine/src/server/constraints.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { appError } from '../packages/mistri/src/server/app/appErrors.js';
import { createAppAuth, type VerifiedSessionInstance } from '../packages/mistri/src/server/auth/auth.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { createTenantEnrollment } from '../packages/mistri/src/server/tenant/tenantEnrollment.js';
import { createTenantHttpServer } from '../packages/mistri/src/server/tenant/tenantHttp.js';
import {
  createSqliteTenantAdministration,
  provisionSqliteTenantStore,
  readSqliteTenantMembership,
} from '../packages/mistri/src/server/tenant/tenantStore.js';
import { provisionSqliteTenantAdministrationJournal } from '../packages/mistri/src/server/tenant/tenantAdministrationJournal.js';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory.js';
import { provisionSqliteLiveChange } from '../packages/mistri/src/adapters/live/sqliteLiveChange.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { createAppAccounts, grantTenantMembership, putTenant } from '../packages/mistri/src/server/tenant/tenantMaintenance.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { parseTestApp } from './support/commandCatalog.js';
import { TransactionOperations } from '@mistriwork/engine/adapters/adapter.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';

process.env.BETTER_AUTH_SECRET = 'wave1-v19-secret-that-is-at-least-thirty-two-characters-long';

function cookieHeader(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

function countBeginImmediate(work: () => Promise<void>): Promise<number> {
  const origExec = DatabaseSync.prototype.exec;
  let begins = 0;
  DatabaseSync.prototype.exec = function patchedExec(sql: string) {
    if (typeof sql === 'string' && /\bBEGIN\s+IMMEDIATE\b/i.test(sql)) begins++;
    return origExec.call(this, sql);
  };
  return work().then(
    () => {
      DatabaseSync.prototype.exec = origExec;
      return begins;
    },
    (err) => {
      DatabaseSync.prototype.exec = origExec;
      throw err;
    },
  );
}

/* ── 1.1: Tenant membership display names (actor.name vs actor.accountName) & CLI grant --name ── */

describe('1.1: tenant membership display names (actor.name vs actor.accountName)', () => {
  let tmp: string;
  let owner: ReturnType<typeof createTenantHttpServer>;
  let origin = '';
  let closeAll: (() => Promise<void>) | undefined;
  let observedActors: Array<{ name?: string; accountName?: string; email?: string }> = [];

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'mistri-wave1-11-'));
    const dataPath = join(tmp, 'biz.db');
    const db = new DatabaseSync(dataPath);
    db.exec(`
      CREATE TABLE item (
        id TEXT NOT NULL PRIMARY KEY,
        org_id TEXT NOT NULL,
        title TEXT NOT NULL
      );
      INSERT INTO item (id, org_id, title) VALUES ('i1', 'north', 'Initial');
    `);
    db.close();

    const app = parseTestApp(
      {
        id: 'desk',
        name: 'Desk',
        connection: 'desk',
        home: 'items',
        auth: {
          rows: 'tenant',
          tenancy: { label: 'Org' },
          roles: {
            editor: { read: ['item'], commands: ['stampActor'] },
          },
        },
        resources: {
          item: {
            owner: 'tenant',
            access: 'write',
            actions: { stamp: { label: 'Stamp', command: { id: 'stampActor', version: 1, target: 'item', input: {} } } },
          },
        },
        views: {
          items: { kind: 'list', from: 'item' },
        },
      },
      'desk.json',
    );

    const binding = { appId: 'desk', source: { id: 'desk', connection: 'desk' }, storeId: 'desk-store' };
    provisionSqliteTenantStore(dataPath, binding);
    provisionSqliteRecordHistory(dataPath);
    provisionSqliteLiveChange(dataPath);
    migrateSqliteCommandJournal(dataPath);

    const storeDb = new DatabaseSync(dataPath);
    storeDb.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
    const ops = new TransactionOperations();
    const admin = createSqliteTenantAdministration(storeDb, ops, binding);
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'acc-alice',
      membershipId: 'mem-alice',
      status: 'active',
      roles: ['editor'],
      validUntil: Date.now() + 86_400_000,
      expectedVersion: null,
      displayName: 'Alice (North Admin Label)',
    });
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'acc-bob',
      membershipId: 'mem-bob',
      status: 'active',
      roles: ['editor'],
      validUntil: Date.now() + 86_400_000,
      expectedVersion: null,
    });
    await ops.finish();
    storeDb.exec('COMMIT');
    storeDb.close();

    const stampActor = defineCommand({
      source: 'desk',
      target: 'item',
      write: ['item'],
      input: {},
      output: {
        parse(value) {
          const obj = value as { actorName: string | null; accountName: string | null };
          return { actorName: obj.actorName ?? null, accountName: obj.accountName ?? null };
        },
      },
      async handle({ actor, db, record }) {
        observedActors.push({ name: actor.name, accountName: actor.accountName, email: actor.email });
        await db.item.update(record, { title: `${actor.name ?? ''} / ${actor.accountName ?? ''}` });
        return { actorName: actor.name ?? null, accountName: actor.accountName ?? null };
      },
    });

    const policy = defineAppTenantPolicy({
      kind: 'tenant',
      appId: 'desk',
      storeId: 'desk-store',
      ownership: { item: { kind: 'tenant', column: 'org_id' } },
      resolveMembershipRows: () => ({ item: true }),
      resolveRows: () => ({ item: true }),
      resultReferences: { stampActor: () => [] },
    });

    const now = Date.now();
    const sessions = new Map<string, { session: VerifiedSessionInstance; accountName: string }>([
      [
        'alice',
        {
          session: {
            identity: { id: 'acc-alice', who: 'alice@north.example', role: 'editor' },
            sessionId: 'sess-alice',
            expiresAt: now + 240_000,
          },
          accountName: 'Alice Self-Renamed',
        },
      ],
      [
        'bob',
        {
          session: {
            identity: { id: 'acc-bob', who: 'bob@north.example', role: 'editor' },
            sessionId: 'sess-bob',
            expiresAt: now + 240_000,
          },
          accountName: 'Bob Self-Managed',
        },
      ],
    ]);

    const enrollment = await createTenantEnrollment<IncomingMessage>({
      app,
      policy,
      source: { ...binding.source, existingPath: dataPath },
      deployment: 'wave1-desk',
      roles: ['editor'],
      maxLifetimeMs: 300_000,
      now: () => Date.now(),
      verifySession: (req) => sessions.get(String(req.headers['x-test-user'] ?? ''))?.session.identity ?? null,
      commands: { registry: defineCommands({ stampActor }) },
    });

    const bound = { host: '127.0.0.1', port: 0 };
    owner = createTenantHttpServer({
      app,
      enrollment,
      bound,
      verifySessionInstance: (req) => sessions.get(String(req.headers['x-test-user'] ?? ''))?.session ?? null,
      readerName: (req) => sessions.get(String(req.headers['x-test-user'] ?? ''))?.accountName,
    });
    await new Promise<void>((resolve) => owner.server.listen(0, bound.host, resolve));
    const addr = owner.server.address() as { port: number };
    bound.port = addr.port;
    origin = `http://${bound.host}:${bound.port}`;
    closeAll = async () => {
      const stopped = new Promise<void>((resolve) => owner.server.close(() => resolve()));
      owner.server.closeAllConnections();
      await stopped;
      await owner.retire();
      await enrollment.retire();
    };
  });

  after(async () => {
    await closeAll?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  const select = (path: string) => `${origin}${path}?app=desk&tenant=north`;
  async function enter(user: 'alice' | 'bob') {
    const res = await fetch(select('/api/tenant/context/open'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'x-test-user': user },
      body: JSON.stringify({}),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text) as { tabId: string; context: string; revision: number; accountId: string };
  }
  const leaseHeaders = (user: 'alice' | 'bob', ctx: { tabId: string; context: string; revision: number; accountId: string }) => ({
    'content-type': 'application/json',
    origin,
    'x-test-user': user,
    'x-mistri-tab': ctx.tabId,
    'x-mistri-context': ctx.context,
    'x-mistri-lease-revision': String(ctx.revision),
    'x-mistri-account': ctx.accountId,
  });

  test('membership displayName overrides actor.name while actor.accountName preserves self-managed name; unset falls back', async () => {
    observedActors = [];
    const aliceCtx = await enter('alice');
    const alicePrep = await fetch(select('/api/commands/prepare'), {
      method: 'POST',
      headers: leaseHeaders('alice', aliceCtx),
      body: JSON.stringify({ command: 'stampActor', commandVersion: 1, key: { id: 'i1' } }),
    });
    const alicePrepText = await alicePrep.text();
    assert.equal(alicePrep.status, 200, alicePrepText);
    const aliceExpectedVersion = (JSON.parse(alicePrepText) as { expectedVersion: number }).expectedVersion;

    const aliceRes = await fetch(select('/api/commands/execute'), {
      method: 'POST',
      headers: leaseHeaders('alice', aliceCtx),
      body: JSON.stringify({
        command: 'stampActor',
        commandVersion: 1,
        key: { id: 'i1' },
        expectedVersion: aliceExpectedVersion,
        idempotencyKey: 'wave1-alice-actor-0001',
        input: {},
      }),
    });
    const aliceText = await aliceRes.text();
    assert.equal(aliceRes.status, 200, aliceText);
    const aliceBody = JSON.parse(aliceText) as { result?: { actorName: string | null; accountName: string | null } };
    assert.equal(aliceBody.result?.actorName, 'Alice (North Admin Label)');
    assert.equal(aliceBody.result?.accountName, 'Alice Self-Renamed');

    const bobCtx = await enter('bob');
    const bobPrep = await fetch(select('/api/commands/prepare'), {
      method: 'POST',
      headers: leaseHeaders('bob', bobCtx),
      body: JSON.stringify({ command: 'stampActor', commandVersion: 1, key: { id: 'i1' } }),
    });
    const bobPrepText = await bobPrep.text();
    assert.equal(bobPrep.status, 200, bobPrepText);
    const bobExpectedVersion = (JSON.parse(bobPrepText) as { expectedVersion: number }).expectedVersion;

    const bobRes = await fetch(select('/api/commands/execute'), {
      method: 'POST',
      headers: leaseHeaders('bob', bobCtx),
      body: JSON.stringify({
        command: 'stampActor',
        commandVersion: 1,
        key: { id: 'i1' },
        expectedVersion: bobExpectedVersion,
        idempotencyKey: 'wave1-bob-actor-0001',
        input: {},
      }),
    });
    const bobText = await bobRes.text();
    assert.equal(bobRes.status, 200, bobText);
    const bobBody = JSON.parse(bobText) as { result?: { actorName: string | null; accountName: string | null } };
    assert.equal(bobBody.result?.actorName, 'Bob Self-Managed');
    assert.equal(bobBody.result?.accountName, 'Bob Self-Managed');

    assert.equal(observedActors.length, 2);
    assert.equal(observedActors[0].name, 'Alice (North Admin Label)');
    assert.equal(observedActors[0].accountName, 'Alice Self-Renamed');
    assert.equal(observedActors[1].name, 'Bob Self-Managed');
    assert.equal(observedActors[1].accountName, 'Bob Self-Managed');
  });

  test('grantTenantMembership and CLI `mistri tenant grant --name` store membership displayName', async () => {
    const cliTmp = mkdtempSync(join(tmpdir(), 'mistri-wave1-cli-grant-'));
    const prevPw = process.env.MISTRI_ACCOUNT_PASSWORD;
    process.env.MISTRI_ACCOUNT_PASSWORD = 'StrongPassword!2026#1';
    try {
      const dbPath = join(cliTmp, 'biz.db');
      const authPath = join(cliTmp, 'auth.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`CREATE TABLE item (id TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL, title TEXT NOT NULL);`);
      db.close();

      const appDir = join(cliTmp, 'app');
      mkdirSync(join(appDir, 'server'), { recursive: true });
      writeFileSync(
        join(appDir, 'app.json'),
        JSON.stringify({
          id: 'deskcli',
          name: 'Desk CLI',
          connection: 'deskcli',
          home: 'items',
          auth: {
            providers: ['email'],
            store: authPath,
            rows: 'tenant',
            tenancy: { label: 'Org' },
            roles: {
              editor: { read: ['item'], write: ['item'] },
            },
          },
          resources: { item: { owner: 'tenant', access: 'write' } },
          views: { items: { kind: 'list', from: 'item' } },
        }),
      );
      const policyPath = join(appDir, 'server', 'tenant-policy.mjs');
      writeFileSync(
        policyPath,
        `export default {
          kind: 'tenant',
          appId: 'deskcli',
          storeId: 'deskcli-store',
          ownership: { item: { kind: 'tenant', column: 'org_id' } },
          resolveMembershipRows: () => ({ item: true }),
          resolveRows: () => ({ item: true }),
        };`,
      );
      const configPath = join(cliTmp, 'mistri.json');
      writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'deskcli', url: dbPath, writable: true }] }));

      const binding = { appId: 'deskcli', source: { id: 'deskcli', connection: 'deskcli' }, storeId: 'deskcli-store' };
      provisionSqliteTenantStore(dbPath, binding);
      provisionSqliteTenantAdministrationJournal(dbPath, binding);
      provisionSqliteRecordHistory(dbPath);
      provisionSqliteLiveChange(dbPath);
      migrateSqliteCommandJournal(dbPath);

      await putTenant({ sqlite: dbPath }, binding, {
        tenantId: 'north',
        status: 'active',
        expectedVersion: null,
        operator: 'ops',
      });

      // 1) Programmatic grantTenantMembership with displayName
      const [directAccountId] = await createAppAccounts(appDir, [
        { email: 'direct@north.example', name: 'Direct Self', password: 'StrongPassword!2026#2' },
      ]);
      await grantTenantMembership({ sqlite: dbPath }, binding, {
        app: appDir,
        tenantId: 'north',
        accountId: directAccountId,
        roles: ['editor'],
        validUntil: Date.now() + 86_400_000,
        operator: 'ops',
        displayName: 'Direct Admin Name',
      });

      // 2) Pre-existing account granted via CLI `mistri tenant grant --name`
      const [existingId] = await createAppAccounts(appDir, [
        { email: 'existing@north.example', name: 'Existing Self Name', password: 'StrongPassword!2026#3' },
      ]);
      const out: string[] = [];
      const code = await runTenantCommand(
        [
          'grant',
          'existing@north.example',
          '--tenant',
          'north',
          '--roles',
          'editor',
          '--name',
          'CLI Controlled Name',
          '--app',
          appDir,
          '--policy',
          policyPath,
          '--config',
          configPath,
          '--operator',
          'ops',
        ],
        (line) => out.push(line),
      );
      assert.equal(code, 0, out.join('\n'));

      const readDb = new DatabaseSync(dbPath);
      readDb.exec('PRAGMA foreign_keys = ON');
      try {
        const directRec = readSqliteTenantMembership(readDb, binding, {
          appId: 'deskcli',
          accountId: directAccountId,
          tenantId: 'north',
          source: binding.source,
          deployment: 'test',
        });
        assert.equal(directRec?.displayName, 'Direct Admin Name');

        const cliRec = readSqliteTenantMembership(readDb, binding, {
          appId: 'deskcli',
          accountId: existingId,
          tenantId: 'north',
          source: binding.source,
          deployment: 'test',
        });
        assert.equal(cliRec?.displayName, 'CLI Controlled Name');
      } finally {
        readDb.close();
      }
    } finally {
      if (prevPw === undefined) delete process.env.MISTRI_ACCOUNT_PASSWORD;
      else process.env.MISTRI_ACCOUNT_PASSWORD = prevPw;
      rmSync(cliTmp, { recursive: true, force: true });
    }
  });
});

/* ── 1.2 & 1.3 on Plain App: fast-reject before write tx, fields.<table>.create, MISTRI_SAFE: triggers ── */

describe('1.2 & 1.3 on plain App: fast-reject, create-only columns, and MISTRI_SAFE: triggers', () => {
  let tmp: string;
  let server: Server;
  let host: AppHost;
  let registry: Registry;
  let origin = '';
  let creatorCookie = '';
  let readerCookie = '';

  const PASS = 'StrongPassphrase!2026#99';

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'mistri-wave1-plain-'));
    const dataDbPath = join(tmp, 'shelf.db');
    const authDbPath = join(tmp, 'auth.db');

    const db = new DatabaseSync(dataDbPath);
    db.exec(`
      CREATE TABLE item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO item (code, title, notes, created_at) VALUES ('INIT-1', 'first', 'internal', '2026-01-01');
      CREATE TRIGGER item_guard BEFORE UPDATE ON item
      BEGIN
        SELECT CASE
          WHEN NEW.title = 'safe-abort' THEN RAISE(ABORT, 'MISTRI_SAFE: Budget exceeded for this quarter.')
          WHEN NEW.title = 'opaque-abort' THEN RAISE(ABORT, 'internal sql secret=42')
        END;
      END;
    `);
    db.close();

    const dir = join(tmp, 'app');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'app.json'),
      JSON.stringify({
        id: 'shelf',
        name: 'Shelf',
        home: 'items',
        auth: {
          providers: ['email'],
          signUp: 'open',
          store: authDbPath,
          defaultRole: 'creator',
          roles: {
            creator: {
              read: ['item'],
              write: ['item'],
              fields: {
                item: {
                  read: ['id', 'code', 'title', 'notes', 'created_at'],
                  write: ['title', 'created_at'],
                  create: ['code'],
                },
              },
            },
            reader: { read: ['item'] },
          },
        },
        resources: {
          item: {
            access: 'write',
            immutable: ['created_at'],
            form: { show: ['code', 'title', 'created_at'] },
          },
        },
        views: {
          items: { kind: 'list', from: 'item', show: ['code', 'title', 'notes', 'created_at'] },
        },
      }),
    );

    const loaded = await loadApp(dir);
    registry = new Registry();
    registry.add({ name: 'shelf', url: dataDbPath, source: 'config', writable: true });
    registry.setActive('shelf');
    await registry.open('shelf');

    host = { app: loaded, pages: [] };
    server = createApp({ registry, apps: [host], bound: { host: '127.0.0.1', port: 0 } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    host.auth = await createAppAuth(loaded, { baseURL: origin, trustedOrigins: [origin] });

    const up1 = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ name: 'Creator', email: 'creator@shelf.example', password: PASS }),
    });
    assert.equal(up1.status, 200, await up1.text());
    creatorCookie = cookieHeader(up1);

    const up2 = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ name: 'Reader', email: 'reader@shelf.example', password: PASS }),
    });
    assert.equal(up2.status, 200, await up2.text());
    readerCookie = cookieHeader(up2);
    // Demote reader account to 'reader' role in auth DB
    const authDb = new DatabaseSync(authDbPath);
    authDb.prepare(`UPDATE "user" SET role = 'reader' WHERE email = 'reader@shelf.example'`).run();
    authDb.close();
  });

  after(async () => {
    host?.auth?.close();
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await registry?.closeAll?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  test('1.3: fields.<table>.create allows column on insert, refuses on update, and validates DSL ceilings', async () => {
    // Insert with create-only `code` + writable `title` + `created_at` succeeds
    const ins = await fetch(`${origin}/api/insert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie: creatorCookie },
      body: JSON.stringify({ table: 'item', values: { code: 'NEW-2', title: 'second', created_at: '2026-06-01' } }),
    });
    assert.equal(ins.status, 200, await ins.text());

    // Update of writable `title` succeeds
    const okUpd = await fetch(`${origin}/api/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie: creatorCookie },
      body: JSON.stringify({ table: 'item', key: { id: 1 }, values: { title: 'updated' } }),
    });
    assert.equal(okUpd.status, 200, await okUpd.text());

    // Update of create-only `code` is refused with 403 and opens ZERO write transactions
    const createOnlyTx = await countBeginImmediate(async () => {
      const badUpd = await fetch(`${origin}/api/update`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: creatorCookie },
        body: JSON.stringify({ table: 'item', key: { id: 1 }, values: { code: 'HACKED' } }),
      });
      assert.equal(badUpd.status, 403, await badUpd.text());
    });
    assert.equal(createOnlyTx, 0, 'refused create-only column update must not open a write transaction');

    // Insert of non-writable, non-create column `notes` is refused with 403 and opens ZERO write transactions
    const notesTx = await countBeginImmediate(async () => {
      const badIns = await fetch(`${origin}/api/insert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: creatorCookie },
        body: JSON.stringify({ table: 'item', values: { code: 'NEW-3', title: 'x', notes: 'forbidden', created_at: '2026-06-01' } }),
      });
      assert.equal(badIns.status, 403, await badIns.text());
    });
    assert.equal(notesTx, 0, 'refused field insert must not open a write transaction');

    // DSL parser rejects create column that is not in read list
    assert.throws(
      () =>
        parseAppConfig(
          {
            id: 'bad',
            name: 'Bad',
            home: 'items',
            auth: {
              providers: ['email'],
              roles: {
                creator: {
                  read: ['item'],
                  write: ['item'],
                  fields: { item: { read: ['id', 'title'], create: ['secret'] } },
                },
              },
            },
            resources: { item: { access: 'write' } },
            views: { items: { kind: 'list', from: 'item' } },
          },
          'bad.json',
        ),
      /\.create requires readable columns/i,
    );
  });

  test('1.2 (plain App): statically refused table, field, and immutable writes open ZERO write transactions', async () => {
    const readerTx = await countBeginImmediate(async () => {
      const r1 = await fetch(`${origin}/api/update`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: readerCookie },
        body: JSON.stringify({ table: 'item', key: { id: 1 }, values: { title: 'nope' } }),
      });
      assert.equal(r1.status, 403, await r1.text());

      const r2 = await fetch(`${origin}/api/insert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: readerCookie },
        body: JSON.stringify({ table: 'item', values: { code: 'X', title: 'nope', created_at: '2026-01-01' } }),
      });
      assert.equal(r2.status, 403, await r2.text());

      const r3 = await fetch(`${origin}/api/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: readerCookie },
        body: JSON.stringify({ table: 'item', key: { id: 1 }, confirm: true }),
      });
      assert.equal(r3.status, 403, await r3.text());
    });
    assert.equal(readerTx, 0, 'role without table write grant must open 0 write transactions');

    const immTx = await countBeginImmediate(async () => {
      const res = await fetch(`${origin}/api/update`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: creatorCookie },
        body: JSON.stringify({ table: 'item', key: { id: 1 }, values: { created_at: '1999-01-01' } }),
      });
      const text = await res.text();
      assert.equal(res.status, 422, text);
      const body = JSON.parse(text) as { errors?: Array<{ fields?: Array<{ field: string }> }> };
      assert.equal(body.errors?.[0]?.fields?.[0]?.field, 'created_at');
    });
    assert.equal(immTx, 0, 'immutable field update must open 0 write transactions');
  });

  test('1.3: MISTRI_SAFE: trigger abort surfaces stripped message on 422; unprefixed trigger stays opaque', async () => {
    const safeRes = await fetch(`${origin}/api/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie: creatorCookie },
      body: JSON.stringify({ table: 'item', key: { id: 1 }, values: { title: 'safe-abort' } }),
    });
    const safeText = await safeRes.text();
    assert.equal(safeRes.status, 422, safeText);
    const safeBody = JSON.parse(safeText) as { errors?: Array<{ code?: string; message?: string }>; outcome?: string };
    assert.equal(safeBody.errors?.[0]?.code, 'constraint_failed');
    assert.equal(safeBody.errors?.[0]?.message, 'Budget exceeded for this quarter.');
    assert.equal(safeBody.outcome, 'rejected');

    const opaqueRes = await fetch(`${origin}/api/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie: creatorCookie },
      body: JSON.stringify({ table: 'item', key: { id: 1 }, values: { title: 'opaque-abort' } }),
    });
    const opaqueText = await opaqueRes.text();
    assert.equal(opaqueRes.status, 422, opaqueText);
    const opaqueBody = JSON.parse(opaqueText) as { errors?: Array<{ code?: string; message?: string }>; outcome?: string };
    assert.equal(opaqueBody.errors?.[0]?.code, 'constraint_failed');
    assert.equal(opaqueBody.outcome, 'rejected');
    assert.doesNotMatch(opaqueText, /internal sql secret|secret=42/);

    // Unit check for PG P0001 and SQLite 1811 safeTriggerMessage helper
    assert.equal(MISTRI_SAFE_TRIGGER_PREFIX, 'MISTRI_SAFE:');
    const pgSafe = Object.assign(new Error('MISTRI_SAFE:   Cannot approve twice.\n'), { code: 'P0001', severity: 'ERROR' });
    const pgUnsafe = Object.assign(new Error('relation secret_tbl violates xyz'), { code: 'P0001', severity: 'ERROR' });
    const nonTrigger = Object.assign(new Error('MISTRI_SAFE: should be ignored'), { code: '23505', severity: 'ERROR' });
    assert.equal(safeTriggerMessage(pgSafe), 'Cannot approve twice.');
    assert.equal(appError(pgSafe, 'write').message, 'Cannot approve twice.');
    assert.equal(safeTriggerMessage(pgUnsafe), undefined);
    assert.equal(safeTriggerMessage(nonTrigger), undefined);
  });
});

/* ── 1.2 & 1.3 on Tenant App: zero BEGIN IMMEDIATE on grant-refused writes + create-only + MISTRI_SAFE: ── */

describe('1.2 & 1.3 on tenant App: pre-transaction fast-reject, create-only columns, and MISTRI_SAFE: triggers', () => {
  let tmp: string;
  let owner: ReturnType<typeof createTenantHttpServer>;
  let origin = '';
  let closeAll: (() => Promise<void>) | undefined;

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'mistri-wave1-tenant-'));
    const dataPath = join(tmp, 'shelves.db');
    const db = new DatabaseSync(dataPath);
    db.exec(`
      CREATE TABLE item (
        id TEXT NOT NULL PRIMARY KEY,
        org_id TEXT NOT NULL,
        code TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO item (id, org_id, code, title, notes, created_at)
        VALUES ('i1', 'north', 'C-1', 'first', 'priv', '2026-01-01');
      CREATE TRIGGER tenant_item_guard BEFORE UPDATE ON item
      BEGIN
        SELECT CASE
          WHEN NEW.title = 'safe-abort' THEN RAISE(ABORT, 'MISTRI_SAFE: Invoice is already finalized.')
          WHEN NEW.title = 'opaque-abort' THEN RAISE(ABORT, 'tenant_secret_col leaked')
        END;
      END;
    `);
    db.close();

    const app = parseTestApp(
      {
        id: 'shelves',
        name: 'Shelves',
        connection: 'shelves',
        home: 'items',
        auth: {
          rows: 'tenant',
          tenancy: { label: 'Org' },
          roles: {
            editor: {
              read: ['item'],
              write: ['item'],
              fields: {
                item: {
                  read: ['id', 'code', 'title', 'notes', 'created_at'],
                  write: ['title', 'created_at'],
                  create: ['id', 'code'],
                },
              },
            },
            reader: { read: ['item'] },
          },
        },
        resources: {
          item: {
            owner: 'tenant',
            access: 'write',
            immutable: ['created_at'],
          },
        },
        views: {
          items: { kind: 'list', from: 'item' },
        },
      },
      'shelves.json',
    );

    const binding = { appId: 'shelves', source: { id: 'shelves', connection: 'shelves' }, storeId: 'shelves-store' };
    provisionSqliteTenantStore(dataPath, binding);
    provisionSqliteRecordHistory(dataPath);
    provisionSqliteLiveChange(dataPath);
    migrateSqliteCommandJournal(dataPath);

    const storeDb = new DatabaseSync(dataPath);
    storeDb.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
    const ops = new TransactionOperations();
    const admin = createSqliteTenantAdministration(storeDb, ops, binding);
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'acc-editor',
      membershipId: 'mem-editor',
      status: 'active',
      roles: ['editor'],
      validUntil: Date.now() + 86_400_000,
      expectedVersion: null,
    });
    await admin.putMembership({
      tenantId: 'north',
      accountId: 'acc-reader',
      membershipId: 'mem-reader',
      status: 'active',
      roles: ['reader'],
      validUntil: Date.now() + 86_400_000,
      expectedVersion: null,
    });
    await ops.finish();
    storeDb.exec('COMMIT');
    storeDb.close();

    const policy = defineAppTenantPolicy({
      kind: 'tenant',
      appId: 'shelves',
      storeId: 'shelves-store',
      ownership: { item: { kind: 'tenant', column: 'org_id' } },
      resolveMembershipRows: () => ({ item: true }),
      resolveRows: () => ({ item: true }),
    });

    const now = Date.now();
    const sessions = new Map<string, VerifiedSessionInstance>([
      [
        'editor',
        { identity: { id: 'acc-editor', who: 'editor@north.example', role: 'editor' }, sessionId: 's-ed', expiresAt: now + 240_000 },
      ],
      [
        'reader',
        { identity: { id: 'acc-reader', who: 'reader@north.example', role: 'reader' }, sessionId: 's-rd', expiresAt: now + 240_000 },
      ],
    ]);

    const enrollment = await createTenantEnrollment<IncomingMessage>({
      app,
      policy,
      source: { ...binding.source, existingPath: dataPath },
      deployment: 'wave1-shelves',
      roles: ['editor', 'reader'],
      maxLifetimeMs: 300_000,
      now: () => Date.now(),
      verifySession: (req) => sessions.get(String(req.headers['x-test-user'] ?? ''))?.identity ?? null,
    });

    const bound = { host: '127.0.0.1', port: 0 };
    owner = createTenantHttpServer({
      app,
      enrollment,
      bound,
      verifySessionInstance: (req) => sessions.get(String(req.headers['x-test-user'] ?? '')) ?? null,
    });
    await new Promise<void>((resolve) => owner.server.listen(0, bound.host, resolve));
    const addr = owner.server.address() as { port: number };
    bound.port = addr.port;
    origin = `http://${bound.host}:${bound.port}`;
    closeAll = async () => {
      const stopped = new Promise<void>((resolve) => owner.server.close(() => resolve()));
      owner.server.closeAllConnections();
      await stopped;
      await owner.retire();
      await enrollment.retire();
    };
  });

  after(async () => {
    await closeAll?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  const select = (path: string) => `${origin}${path}?app=shelves&tenant=north`;
  async function enter(user: 'editor' | 'reader') {
    const res = await fetch(select('/api/tenant/context/open'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, 'x-test-user': user },
      body: JSON.stringify({}),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text) as { tabId: string; context: string; revision: number; accountId: string };
  }
  const leaseHeaders = (user: 'editor' | 'reader', ctx: { tabId: string; context: string; revision: number; accountId: string }) => ({
    'content-type': 'application/json',
    origin,
    'x-test-user': user,
    'x-mistri-tab': ctx.tabId,
    'x-mistri-context': ctx.context,
    'x-mistri-lease-revision': String(ctx.revision),
    'x-mistri-account': ctx.accountId,
  });

  test('1.2 (tenant App): refused table, field, create-only, and immutable writes open ZERO SQLite write transactions', async () => {
    const edCtx = await enter('editor');
    const rdCtx = await enter('reader');

    // Warm up one allowed update (proves allowed writes DO open a BEGIN IMMEDIATE write transaction)
    const allowedBegins = await countBeginImmediate(async () => {
      const ok = await fetch(select('/api/update'), {
        method: 'POST',
        headers: leaseHeaders('editor', edCtx),
        body: JSON.stringify({ table: 'item', key: { id: 'i1' }, values: { title: 'warm' } }),
      });
      assert.equal(ok.status, 200, await ok.text());
    });
    assert.ok(allowedBegins >= 1, `expected allowed write to open a write transaction, saw ${allowedBegins}`);

    // Now test ALL static grant refusals — ZERO BEGIN IMMEDIATE transactions should be opened!
    const refusedBegins = await countBeginImmediate(async () => {
      // 1) Reader trying update, insert, delete on non-writable table
      const rUpd = await fetch(select('/api/update'), {
        method: 'POST',
        headers: leaseHeaders('reader', rdCtx),
        body: JSON.stringify({ table: 'item', key: { id: 'i1' }, values: { title: 'denied' } }),
      });
      assert.equal(rUpd.status, 403, await rUpd.text());

      const rIns = await fetch(select('/api/insert'), {
        method: 'POST',
        headers: leaseHeaders('reader', rdCtx),
        body: JSON.stringify({ table: 'item', values: { id: 'i9', code: 'X', title: 'denied', created_at: '2026-01-01' } }),
      });
      assert.equal(rIns.status, 403, await rIns.text());

      const rDel = await fetch(select('/api/delete'), {
        method: 'POST',
        headers: leaseHeaders('reader', rdCtx),
        body: JSON.stringify({ table: 'item', key: { id: 'i1' }, confirm: true }),
      });
      assert.equal(rDel.status, 403, await rDel.text());

      // 2) Editor trying to update non-writable field `notes`
      const fUpd = await fetch(select('/api/update'), {
        method: 'POST',
        headers: leaseHeaders('editor', edCtx),
        body: JSON.stringify({ table: 'item', key: { id: 'i1' }, values: { notes: 'denied' } }),
      });
      assert.equal(fUpd.status, 403, await fUpd.text());

      // 3) Editor trying to update create-only field `code`
      const cUpd = await fetch(select('/api/update'), {
        method: 'POST',
        headers: leaseHeaders('editor', edCtx),
        body: JSON.stringify({ table: 'item', key: { id: 'i1' }, values: { code: 'CHANGED' } }),
      });
      assert.equal(cUpd.status, 403, await cUpd.text());

      // 4) Editor trying to update immutable field `created_at` -> 422 without opening a write transaction
      const immUpd = await fetch(select('/api/update'), {
        method: 'POST',
        headers: leaseHeaders('editor', edCtx),
        body: JSON.stringify({ table: 'item', key: { id: 'i1' }, values: { created_at: '1999-01-01' } }),
      });
      const immText = await immUpd.text();
      assert.equal(immUpd.status, 422, immText);
      const immBody = JSON.parse(immText) as { errors?: Array<{ fields?: Array<{ field: string }> }> };
      assert.equal(immBody.errors?.[0]?.fields?.[0]?.field, 'created_at');
    });
    assert.equal(refusedBegins, 0, `expected 0 BEGIN IMMEDIATE write transactions for statically refused writes, saw ${refusedBegins}`);
  });

  test('1.3 (tenant App): create-only column succeeds on insert and MISTRI_SAFE: trigger surfaces message on 422', async () => {
    const edCtx = await enter('editor');
    const ins = await fetch(select('/api/insert'), {
      method: 'POST',
      headers: leaseHeaders('editor', edCtx),
      body: JSON.stringify({ table: 'item', values: { id: 'i2', code: 'C-2', title: 'created', created_at: '2026-06-01' } }),
    });
    assert.equal(ins.status, 200, await ins.text());

    const safeRes = await fetch(select('/api/update'), {
      method: 'POST',
      headers: leaseHeaders('editor', edCtx),
      body: JSON.stringify({ table: 'item', key: { id: 'i1' }, values: { title: 'safe-abort' } }),
    });
    const safeText = await safeRes.text();
    assert.equal(safeRes.status, 422, safeText);
    const safeBody = JSON.parse(safeText) as { errors?: Array<{ code?: string; message?: string }>; outcome?: string };
    assert.equal(safeBody.errors?.[0]?.code, 'constraint_failed');
    assert.equal(safeBody.errors?.[0]?.message, 'Invoice is already finalized.');
    assert.equal(safeBody.outcome, 'rejected');

    const opaqueRes = await fetch(select('/api/update'), {
      method: 'POST',
      headers: leaseHeaders('editor', edCtx),
      body: JSON.stringify({ table: 'item', key: { id: 'i1' }, values: { title: 'opaque-abort' } }),
    });
    const opaqueText = await opaqueRes.text();
    assert.equal(opaqueRes.status, 422, opaqueText);
    assert.doesNotMatch(opaqueText, /tenant_secret_col/);
  });
});
