/**
 * End-to-end and unit regression tests for the v1.3.0 open-gap fixes:
 * - #705: MISTRI_API=off lets `mistri shot` start an App declaring `api` without an API token store
 * - #706: custom `frozen.message` returned with 409 `frozen` on direct `/api/update` and `/api/delete`
 * - #674: machine verb `409 ineligible_state` names the blocking status when readable
 * - #700, #701, #702: status groups in command `when`, linked-record path filters, and server `db.*.where`
 * - #703: typegen emits exact `Rollups` and registers `computed` + `rollups` in `Register.schema()`
 * - #672: atomic `{ add: number }` numeric delta updates in commands (including NULL coercion and concurrency)
 * - 256 KiB command answer cap + N-1 pre-1.3.0 command journal startup acceptance & in-place upgrade
 * - #686: resumable read-audit stream (`event.id`, NDJSON `id`, `readReadAudit({ after })`, `mistri audit reads --after`)
 * - #617: key rotation (`MISTRI_SECRETS_KEY_PREVIOUS`, `MISTRI_FORM_KEY_PREVIOUS`, `rotateIntegrationSecrets`)
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  assertSqliteCommandJournal,
  COMMAND_JOURNAL_TABLES,
  migrateSqliteCommandJournal,
} from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { openIntegrationStore, provisionSqliteIntegrations } from '../packages/mistri/src/adapters/integrations/integrationStore.js';
import { provisionSqliteReadAudit } from '../packages/mistri/src/adapters/readAudit/sqliteReadAudit.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import { noticeWordsSeal, openNoticeWords } from '../packages/mistri/src/server/app/noticeWordsSeal.js';
import type { Identity } from '../packages/mistri/src/server/auth/auth.js';
import { createDelegatedTokenStore, type DelegatedTokenAdapter } from '../packages/mistri/src/server/auth/delegatedTokens.js';
import { deployFindings } from '../packages/mistri/src/server/build/checkDeploy.js';
import { runShot } from '../packages/mistri/src/server/build/shot.js';
import { runAuditCommand } from '../packages/mistri/src/server/cli/auditCommand.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { field, int, shape, text } from '../packages/mistri/src/server/commands.js';
import { configureFormKey, keyedHash, keyedMatches } from '../packages/mistri/src/server/forms/formKey.js';
import { issueTicket, ticketRefusal } from '../packages/mistri/src/server/forms/publicTicket.js';
import { configureSecretsKey, openSecret, sealSecret } from '../packages/mistri/src/server/integrations/integrationSecrets.js';
import { linkSession, linkToken, linkTokenMatches, newLinkId, readLinkSession } from '../packages/mistri/src/server/links/linkToken.js';
import { refSeal, refSealed } from '../packages/mistri/src/server/links/refSeal.js';
import { readReadAudit, rotateIntegrationSecrets, type RotateSecretsResult } from '../packages/mistri/src/server/maintenance.js';
import { forgetReadAuditCoalescing } from '../packages/mistri/src/server/readAudit.js';
import {
  createBatchedNdjsonAuditSink,
  registerReadAuditStreamSink,
  type ReadAuditStreamEvent,
} from '../packages/mistri/src/server/readAuditStream.js';
import { typesForSchema } from '../packages/mistri/src/server/typegen.js';
import { parseAppConfig, withRollups } from '../packages/mistri/src/shared/app.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { parsePagesConfig } from '../packages/engine/src/shared/page.js';
import { parseViewQuery } from '../packages/engine/src/shared/view.js';
import { catalogOf } from './support/commandCatalog.js';
import { createApp } from './support/createApp.js';

const KEY_1 = 'alpha-rotation-key-0123456789abcdef-v1';
const KEY_2 = 'beta-rotation-key-fedcba9876543210-v2!';
const KEY_3 = 'gamma-rotation-key-5555666677778888-v3';

function withTempDir(prefix: string, run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('#706: direct /api/update and /api/delete on a frozen record return 409 frozen with the App custom message', async () => {
  await withTempDir('mistri-706-', async (dir) => {
    const file = join(dir, 'app.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE account (id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
      INSERT INTO account (id, name, status) VALUES
        (1, 'Live', 'active'),
        (2, 'Merged', 'merged');
    `);
    db.close();
    migrateSqliteCommandJournal(file);
    clearJournal('db-706');
    const registry = new Registry();
    registry.add({ id: 'db-706', name: 'Main', url: file, writable: true, source: 'config' });

    const customMessage = 'This record was merged into another record: open that one.';
    const manifest = parseAppConfig(
      {
        id: 'records',
        name: 'Records',
        sources: { main: { connection: 'db-706', default: true } },
        resources: {
          account: {
            access: 'write',
            delete: true,
            frozen: { when: 'status = merged', message: customMessage },
            actions: {
              rename: { label: 'Rename', set: { name: 'Renamed' } },
            },
          },
        },
        auth: {
          providers: ['email'],
          roles: {
            editor: { read: true, write: ['account'] },
            actionOnly: { read: true, actions: { account: ['rename'] } },
          },
        },
        views: { accounts: { kind: 'list', from: 'account' } },
        home: 'accounts',
        nav: ['accounts'],
      },
      'frozen custom message',
    );
    const pages = parsePagesConfig({ pages: [] }, 'pages');
    let currentRole = 'editor';
    const host: AppHost = {
      app: { app: manifest, path: '/private/records/app.ts', pages, sources: {} },
      pages,
      auth: {
        spec: manifest.auth!,
        store: '/private/records/auth.db',
        close() {},
        handler: async () => {},
        session: async (): Promise<Identity> => ({ id: `acc-${currentRole}`, who: `${currentRole}@example.test`, role: currentRole }),
      },
    };
    const bound = { host: '127.0.0.1', port: 0 };
    const server = createApp({ registry, bound, apps: [host], pages });
    server.listen(0, bound.host);
    await once(server, 'listening');
    bound.port = (server.address() as { port: number }).port;
    const post = async (path: string, body: object) => {
      const res = await fetch(`http://${bound.host}:${bound.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mistri-account': `acc-${currentRole}` },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    try {
      // Broad writer: direct update and direct delete both return 409 frozen with custom message.
      const upd = await post('/api/update', { app: 'records', table: 'account', key: { id: 2 }, values: { name: 'Changed' } });
      assert.equal(upd.status, 409);
      assert.equal((upd.body.errors as Array<Record<string, unknown>>)[0].code, 'frozen');
      assert.equal((upd.body.errors as Array<Record<string, unknown>>)[0].message, customMessage);

      const del = await post('/api/delete', { app: 'records', table: 'account', key: { id: 2 }, confirm: true });
      assert.equal(del.status, 409);
      assert.equal((del.body.errors as Array<Record<string, unknown>>)[0].code, 'frozen');
      assert.equal((del.body.errors as Array<Record<string, unknown>>)[0].message, customMessage);

      // Action-only role submitting the exact granted action on a frozen row also gets 409 frozen with custom message.
      currentRole = 'actionOnly';
      const act = await post('/api/update', { app: 'records', table: 'account', key: { id: 2 }, values: { name: 'Renamed' } });
      assert.equal(act.status, 409);
      assert.equal((act.body.errors as Array<Record<string, unknown>>)[0].code, 'frozen');
      assert.equal((act.body.errors as Array<Record<string, unknown>>)[0].message, customMessage);

      // Action-only role attempting an ungranted edit STILL gets 403 (never leaks frozen state for ungranted writes).
      const ungranted = await post('/api/update', { app: 'records', table: 'account', key: { id: 2 }, values: { name: 'Unauthorized' } });
      assert.equal(ungranted.status, 403);
    } finally {
      server.close();
      await registry.closeAll();
    }
  });
});

test('#674 & #700-#702: machine verb refusal names blocking status, and status groups work in command when, linked paths, and server db.where', async () => {
  await withTempDir('mistri-groups-674-', async (dir) => {
    const file = join(dir, 'orders.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE work_order (id INTEGER PRIMARY KEY, status TEXT NOT NULL, title TEXT NOT NULL);
      CREATE TABLE work_line (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES work_order(id), label TEXT NOT NULL);
      INSERT INTO work_order (id, status, title) VALUES
        (1, 'draft', 'Draft job'),
        (2, 'pending', 'Pending job'),
        (3, 'active', 'Active job'),
        (4, 'archived', 'Archived job');
      INSERT INTO work_line (id, order_id, label) VALUES
        (10, 1, 'L-draft'),
        (11, 2, 'L-pending'),
        (12, 4, 'L-archived');
    `);
    db.close();
    migrateSqliteCommandJournal(file);
    clearJournal('orders-db');
    const registry = new Registry();
    registry.add({ id: 'orders-db', name: 'Orders', url: file, writable: true, source: 'config' });

    const commands = defineCommands({
      archive: defineCommand({
        source: 'orders',
        target: 'work_order',
        async handle({ db: tables, record }) {
          await tables.work_order.update(record, { status: 'archived' });
        },
      }),
      bump: defineCommand({
        source: 'orders',
        target: 'work_order',
        when: 'status is queued',
        output: shape({ queuedCount: int(), notDoneCount: int() }),
        async handle({ db: tables, record }) {
          // #702: server query using status group in db.*.where(...)
          const queuedOrders = await tables.work_order.where('status is queued');
          const notDone = await tables.work_order.where('status is not done');
          await tables.work_order.update(record, { title: `queued=${queuedOrders.length},notDone=${notDone.length}` });
          return { queuedCount: queuedOrders.length, notDoneCount: notDone.length };
        },
      }),
    });

    const manifest = parseAppConfig(
      {
        id: 'orders',
        name: 'Orders',
        sources: { orders: { connection: 'orders-db', default: true } },
        resources: {
          work_order: {
            access: 'write',
            labels: { status: 'Order status' },
            machine: {
              column: 'status',
              entry: ['draft'],
              states: {
                draft: {},
                pending: {},
                active: { on: { archive: { to: 'archived', label: 'Archive' } } },
                archived: { final: true },
              },
              groups: {
                queued: ['draft', 'pending'],
                done: ['archived'],
              },
            },
            actions: {
              bump: { label: 'Bump', command: 'bump' },
            },
          },
          work_line: {},
        },
        auth: {
          providers: ['email'],
          roles: {
            agent: { read: true, commands: ['archive', 'bump'] },
            blind: { read: true, fields: { work_order: { read: ['id', 'title'] } }, commands: ['archive'] },
          },
        },
        views: {
          orders: { kind: 'list', from: 'work_order' },
          'queued-lines': { kind: 'list', from: 'work_line', query: 'order_id.status is queued' },
        },
        home: 'orders',
        nav: ['orders', 'queued-lines'],
      },
      'orders app',
      { commands: catalogOf({ archive: { target: 'work_order' }, bump: { target: 'work_order' } }) },
    );

    // #701: linked-record path filter using status group on joined parent table
    const adapter = new SqliteAdapter(file);
    try {
      const schema = await adapter.introspect();
      const orderTable = schema.tables.find((t) => t.name === 'work_order')!;
      orderTable.columns.find((c) => c.name === 'status')!.states = {
        open: ['draft', 'pending', 'active'],
        final: ['archived'],
        groups: { queued: ['draft', 'pending'], done: ['archived'] },
      };
      const parsed = parseViewQuery(schema, 'work_line', 'order_id.status is queued');
      assert.ok('filter' in parsed, JSON.stringify(parsed));
      const parsedNeg = parseViewQuery(schema, 'work_line', 'order_id.status is not done');
      assert.ok('filter' in parsedNeg, JSON.stringify(parsedNeg));
    } finally {
      await adapter.close();
    }

    const pages = parsePagesConfig({ pages: [] }, 'pages');
    let role = 'agent';
    const host: AppHost = {
      app: { app: manifest, path: '/private/orders/app.ts', pages, sources: {} },
      pages,
      auth: {
        spec: manifest.auth!,
        store: '/private/orders/auth.db',
        close() {},
        handler: async () => {},
        session: async (): Promise<Identity> => ({ id: `acc-${role}`, who: `${role}@example.test`, role }),
      },
    };
    const bound = { host: '127.0.0.1', port: 0 };
    const server = createApp({ registry, bound, apps: [host], pages, commands: { appId: 'orders', registry: commands } });
    server.listen(0, bound.host);
    await once(server, 'listening');
    bound.port = (server.address() as { port: number }).port;
    let seq = 0;
    const postJson = async (path: string, body: object) => {
      const res = await fetch(`http://${bound.host}:${bound.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mistri-account': `acc-${role}` },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const runCmd = async (command: string, id: number) => {
      const prepared = await postJson('/api/commands/prepare', { command, commandVersion: 1, key: { id } });
      return postJson('/api/commands/execute', {
        command,
        commandVersion: 1,
        key: { id },
        expectedVersion: prepared.body.expectedVersion ?? 1,
        input: {},
        idempotencyKey: `orders-command-req-${String(++seq).padStart(4, '0')}`,
      });
    };
    try {
      // #674: calling machine verb `archive` on a `draft` row names the blocking status when readable.
      const refused = await runCmd('archive', 1);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.code, 'ineligible_state');
      assert.match(String(refused.body.error), /Order status is draft; needs to be active/i);

      // Role that cannot read `status` gets generic wording without leaking status.
      role = 'blind';
      const blindRefused = await runCmd('archive', 1);
      assert.equal(blindRefused.status, 409, JSON.stringify(blindRefused.body));
      assert.equal(blindRefused.body.code, 'ineligible_state');
      assert.doesNotMatch(String(blindRefused.body.error), /draft|active/);

      // #700 & #702: command `when: 'status is queued'` and handler `db.work_order.where('status is queued')` work.
      role = 'agent';
      const ok = await runCmd('bump', 1);
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.deepEqual(ok.body.result, { queuedCount: 2, notDoneCount: 3 });

      const closedRefused = await runCmd('bump', 4);
      assert.equal(closedRefused.status, 409, JSON.stringify(closedRefused.body));
      assert.equal(closedRefused.body.code, 'ineligible_state');

      // #701 over live view query endpoint: `query: 'order_id.status is queued'`
      const viewRes = await postJson('/api/view/run', {
        app: 'orders',
        query: 'order_id.status is queued',
        view: {
          base: 'work_line',
          columns: ['id', 'label'],
        },
      });
      assert.equal(viewRes.status, 200, JSON.stringify(viewRes.body));
      assert.deepEqual((viewRes.body.rows as Array<{ label: string }>).map((r) => r.label).sort(), ['L-draft', 'L-pending']);
    } finally {
      server.close();
      await registry.closeAll();
    }
  });
});

test('#703: generateTypes emits exact Rollups and registers computed + rollups in Register.schema()', async () => {
  await withTempDir('mistri-703-', async (dir) => {
    const file = join(dir, 'billing.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE invoice (id INTEGER PRIMARY KEY, amount_cents INTEGER NOT NULL, discount_cents INTEGER NOT NULL);
      CREATE TABLE line_item (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoice(id), price_cents INTEGER NOT NULL);
    `);
    db.close();
    const adapter = new SqliteAdapter(file);
    try {
      const schema = await adapter.introspect();
      const app = parseAppConfig(
        {
          id: 'billing',
          name: 'Billing',
          sources: { main: { connection: 'main', default: true } },
          resources: {
            invoice: {
              computed: { net_cents: { type: 'number', value: 'amount_cents - discount_cents' } },
              rollups: {
                item_count: { fn: 'count', from: 'line_item' },
                total_cents: { fn: 'sum', from: 'line_item', column: 'price_cents' },
                avg_cents: { fn: 'avg', from: 'line_item', column: 'price_cents' },
              },
            },
            line_item: {},
          },
          views: { invoices: { kind: 'list', from: 'invoice' } },
          home: 'invoices',
          nav: ['invoices'],
        },
        'billing app',
      );
      const dts = typesForSchema(withRollups(app, schema), 'billing');
      assert.match(
        dts,
        /export type Rollups = \{[\s\S]*invoice: \{[\s\S]*item_count: number;[\s\S]*total_cents: number;[\s\S]*avg_cents: number \| null\s*\}/,
      );
      assert.match(dts, /computed: Computed;\s*rollups: Rollups;/);
    } finally {
      await adapter.close();
    }
  });
});

test('#672 & 256 KiB cap: atomic { add } updates, concurrent deltas, 256 KiB answers, and N-1 pre-1.3.0 journal upgrade', async () => {
  await withTempDir('mistri-672-cap-', async (dir) => {
    const file = join(dir, 'ledger.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE wallet (
        id INTEGER PRIMARY KEY,
        balance INTEGER,
        version INTEGER NOT NULL DEFAULT 1,
        label TEXT NOT NULL DEFAULT 'main',
        status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE TABLE payment (
        id INTEGER PRIMARY KEY,
        wallet_id INTEGER NOT NULL REFERENCES wallet(id),
        amount INTEGER NOT NULL
      );
      INSERT INTO wallet (id, balance, version, label, status) VALUES
        (1, 100, 1, 'primary', 'open'),
        (2, NULL, 1, 'empty', 'open');
      INSERT INTO payment (id, wallet_id, amount) VALUES
        (10, 1, 10),
        (11, 1, 25);
    `);
    db.close();

    // First verify N-1 pre-1.3.0 command journal (16384 check) passes attestation AND upgrades in place to 262144.
    const upgradeFile = join(dir, 'legacy-journal.db');
    const legacyDb = new DatabaseSync(upgradeFile);
    migrateSqliteCommandJournal(upgradeFile);
    // Simulate a pre-1.3.0 16384 receipt table with all its indexes and an existing row intact.
    const t = COMMAND_JOURNAL_TABLES;
    const receiptSql = (
      legacyDb.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t.receipt) as { sql: string }
    ).sql.replace('262144', '16384');
    const receiptIndexes = (
      legacyDb.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`).all(t.receipt) as Array<{
        sql: string;
      }>
    ).map((r) => r.sql);
    legacyDb.exec(`PRAGMA foreign_keys = OFF; DROP TABLE "${t.receipt}";`);
    legacyDb.exec(receiptSql);
    for (const idx of receiptIndexes) legacyDb.exec(idx);
    const receiptCols = `id, store_id, source_id, realm, tenant_id, app_id, actor_id, command_id, command_version, idempotency_key, fingerprint, result_json, request_id, completed_at, membership_id, membership_version, realm_version, roles_json, deployment, target, owners_json, keys_json, changes_json, actor_kind`;
    legacyDb.exec(`
      INSERT INTO "${t.receipt}" (${receiptCols})
      VALUES ('r-old', '', 'ledger', 'tenant', '', 'ledger', 'acc-1', 'credit', 1, 'old-key', 'fp-1', '{"ok":true}', 'req-1', '2026-01-01T00:00:00.000Z', '', '', '', '["agent"]', 'local', 'wallet', '["ledger"]', '[{"id":1}]', '[]', 'person');
      PRAGMA foreign_keys = ON;
    `);
    // N-1 acceptance: startup attestation accepts the pre-1.3.0 16384 journal.
    assert.doesNotThrow(() => assertSqliteCommandJournal(legacyDb));
    legacyDb.close();

    // In-place upgrade raises the limit to 262144 and preserves existing rows.
    const migrated = migrateSqliteCommandJournal(upgradeFile);
    assert.equal(migrated.migrated, true);
    const afterUpgrade = new DatabaseSync(upgradeFile);
    try {
      assert.doesNotThrow(() => assertSqliteCommandJournal(afterUpgrade));
      const kept = afterUpgrade.prepare(`SELECT id, result_json FROM "${t.receipt}" WHERE id = 'r-old'`).get() as {
        id: string;
        result_json: string;
      };
      assert.deepEqual({ ...kept }, { id: 'r-old', result_json: '{"ok":true}' });
      const bigJson = JSON.stringify({ payload: 'x'.repeat(40_000) });
      afterUpgrade
        .prepare(
          `INSERT INTO "${t.receipt}" (${receiptCols})
           VALUES ('r-big', '', 'ledger', 'tenant', '', 'ledger', 'acc-1', 'credit', 1, 'big-key', 'fp-2', ?, 'req-2', '2026-01-01T00:00:01.000Z', '', '', '', '["agent"]', 'local', 'wallet', '["ledger"]', '[{"id":1}]', '[]', 'person')`,
        )
        .run(bigJson);
    } finally {
      afterUpgrade.close();
    }

    // Now test atomic { add } and 40 KiB command answers end-to-end over HTTP.
    migrateSqliteCommandJournal(file);
    clearJournal('ledger-db');
    const registry = new Registry();
    registry.add({ id: 'ledger-db', name: 'Ledger', url: file, writable: true, source: 'config' });

    const commands = defineCommands({
      adjust: defineCommand({
        source: 'ledger',
        target: 'wallet',
        input: { delta: field.number() },
        output: shape({ balance: int() }),
        async handle({ db: tables, record }, input) {
          const updated = await tables.wallet.update(record, { balance: { add: input.delta } });
          return { balance: Number(updated.balance) };
        },
      }),
      applyPayment: defineCommand({
        source: 'ledger',
        target: 'payment',
        write: ['wallet'],
        output: shape({ balance: int() }),
        async handle({ db: tables, record }) {
          const updated = await tables.wallet.update({ id: record.wallet_id }, { balance: { add: Number(record.amount) } });
          return { balance: Number(updated.balance) };
        },
      }),
      badTextAdd: defineCommand({
        source: 'ledger',
        target: 'wallet',
        async handle({ db: tables, record }) {
          await tables.wallet.update(record, { label: { add: 1 } as never });
        },
      }),
      badFractionAdd: defineCommand({
        source: 'ledger',
        target: 'wallet',
        async handle({ db: tables, record }) {
          await tables.wallet.update(record, { balance: { add: 1.5 } });
        },
      }),
      bigAnswer: defineCommand({
        source: 'ledger',
        target: 'wallet',
        track: 'receipts',
        output: shape({ data: text() }),
        async handle({ db: tables, record }) {
          await tables.wallet.update(record, { label: 'big' });
          return { data: 'a'.repeat(40_000) };
        },
      }),
      tooBigAnswer: defineCommand({
        source: 'ledger',
        target: 'wallet',
        track: 'receipts',
        output: shape({ data: text() }),
        async handle() {
          return { data: 'b'.repeat(270_000) };
        },
      }),
    });

    const manifest = parseAppConfig(
      {
        id: 'ledger',
        name: 'Ledger',
        sources: { ledger: { connection: 'ledger-db', default: true } },
        resources: {
          wallet: {
            access: 'write',
            actions: {
              adjust: { label: 'Adjust', command: 'adjust' },
              badTextAdd: { label: 'Bad text', command: 'badTextAdd' },
              badFractionAdd: { label: 'Bad fraction', command: 'badFractionAdd' },
              bigAnswer: { label: 'Big answer', command: 'bigAnswer' },
              tooBigAnswer: { label: 'Too big', command: 'tooBigAnswer' },
            },
          },
          payment: {
            access: 'write',
            actions: {
              applyPayment: { label: 'Apply payment', command: 'applyPayment' },
            },
          },
        },
        auth: {
          providers: ['email'],
          roles: {
            agent: {
              read: true,
              commands: ['adjust', 'applyPayment', 'badTextAdd', 'badFractionAdd', 'bigAnswer', 'tooBigAnswer'],
            },
          },
        },
        views: { wallets: { kind: 'list', from: 'wallet' } },
        home: 'wallets',
        nav: ['wallets'],
      },
      'ledger app',
      {
        commands: catalogOf({
          adjust: { target: 'wallet' },
          applyPayment: { target: 'payment' },
          badTextAdd: { target: 'wallet' },
          badFractionAdd: { target: 'wallet' },
          bigAnswer: { target: 'wallet' },
          tooBigAnswer: { target: 'wallet' },
        }),
      },
    );

    const pages = parsePagesConfig({ pages: [] }, 'pages');
    const host: AppHost = {
      app: { app: manifest, path: '/private/ledger/app.ts', pages, sources: {} },
      pages,
      auth: {
        spec: manifest.auth!,
        store: '/private/ledger/auth.db',
        close() {},
        handler: async () => {},
        session: async (): Promise<Identity> => ({ id: 'acc-1', who: 'agent@example.test', role: 'agent' }),
      },
    };
    const bound = { host: '127.0.0.1', port: 0 };
    const server = createApp({ registry, bound, apps: [host], pages, commands: { appId: 'ledger', registry: commands } });
    server.listen(0, bound.host);
    await once(server, 'listening');
    bound.port = (server.address() as { port: number }).port;
    let seq = 0;
    const postJson = async (path: string, body: object) => {
      const res = await fetch(`http://${bound.host}:${bound.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mistri-account': 'acc-1' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const run = async (
      command: string,
      key: Record<string, number>,
      input: object = {},
      idempotencyKey = `ledger-command-req-${String(++seq).padStart(4, '0')}`,
    ) => {
      const prepared = await postJson('/api/commands/prepare', { command, commandVersion: 1, key });
      return postJson('/api/commands/execute', {
        command,
        commandVersion: 1,
        key,
        expectedVersion: prepared.body.expectedVersion ?? 1,
        input,
        idempotencyKey,
      });
    };
    try {
      // Positive and negative atomic deltas
      const r1 = await run('adjust', { id: 1 }, { delta: 250 });
      assert.equal(r1.status, 200, JSON.stringify(r1.body));
      assert.equal(r1.body.result.balance, 350);

      const r2 = await run('adjust', { id: 1 }, { delta: -50 });
      assert.equal(r2.status, 200, JSON.stringify(r2.body));
      assert.equal(r2.body.result.balance, 300);

      // NULL balance coerced via COALESCE(balance, 0) + 75 = 75
      const rNull = await run('adjust', { id: 2 }, { delta: 75 });
      assert.equal(rNull.status, 200, JSON.stringify(rNull.body));
      assert.equal(rNull.body.result.balance, 75);

      // Concurrent atomic deltas against the same shared wallet row both succeed with zero lost updates or retries
      const [c1, c2] = await Promise.all([run('applyPayment', { id: 10 }), run('applyPayment', { id: 11 })]);
      assert.equal(c1.status, 200, JSON.stringify(c1.body));
      assert.equal(c2.status, 200, JSON.stringify(c2.body));
      const checkDb = new DatabaseSync(file, { readOnly: true });
      const finalRow = checkDb.prepare('SELECT balance FROM wallet WHERE id = 1').get() as { balance: number };
      checkDb.close();
      assert.deepEqual({ ...finalRow }, { balance: 335 });

      // Refusals on non-numeric column and fractional delta on integer column
      const badText = await run('badTextAdd', { id: 1 });
      assert.ok(badText.status >= 400);
      const badFrac = await run('badFractionAdd', { id: 1 });
      assert.ok(badFrac.status >= 400);

      // 40 KiB command answer succeeds and replays identically from receipt
      const bigPrep = await postJson('/api/commands/prepare', { command: 'bigAnswer', commandVersion: 1, key: { id: 1 } });
      const bigReq = {
        command: 'bigAnswer',
        commandVersion: 1,
        key: { id: 1 },
        expectedVersion: bigPrep.body.expectedVersion ?? 1,
        input: {},
        idempotencyKey: 'big-answer-replay-key-0001',
      };
      const big1 = await postJson('/api/commands/execute', bigReq);
      assert.equal(big1.status, 200, JSON.stringify(big1.body));
      assert.equal(big1.body.result.data.length, 40_000);
      const big2 = await postJson('/api/commands/execute', bigReq);
      assert.equal(big2.status, 200, JSON.stringify(big2.body));
      assert.equal(big2.body.replayed, true);
      assert.equal(big2.body.result.data.length, 40_000);

      // > 256 KiB command answer is refused
      const tooBig = await run('tooBigAnswer', { id: 1 });
      assert.ok(tooBig.status >= 400);
    } finally {
      server.close();
      await registry.closeAll();
    }
  });
});

test('#686: resumable read-audit stream emits store row id and resumes in ascending order via readReadAudit({ after }) and CLI --after', async () => {
  await withTempDir('mistri-686-', async (dir) => {
    forgetReadAuditCoalescing();
    const file = join(dir, 'audit.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE secret_doc (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
      INSERT INTO secret_doc (id, title) VALUES (1, 'One'), (2, 'Two'), (3, 'Three');
    `);
    db.close();
    migrateSqliteCommandJournal(file);
    provisionSqliteReadAudit(file);
    clearJournal('audit-db');

    // Write a minimal app.ts so `mistri audit reads --after` can load it too.
    writeFileSync(
      join(dir, 'app.ts'),
      `export default {
        id: 'vault',
        name: 'Vault',
        resources: { secret_doc: { audit: { reads: { coalesce: false } } } },
        views: { docs: { kind: 'list', from: 'secret_doc' } },
        home: 'docs',
        nav: ['docs'],
      };`,
    );

    const registry = new Registry();
    registry.add({ id: 'audit-db', name: 'Vault', url: file, writable: true, source: 'config' });
    const commands = defineCommands({
      inspectDoc: defineCommand({
        source: 'vault',
        target: 'secret_doc',
        async handle({ db: tables, record }) {
          await tables.secret_doc.get({ id: record.id });
        },
      }),
    });
    const manifest = parseAppConfig(
      {
        id: 'vault',
        name: 'Vault',
        sources: { vault: { connection: 'audit-db', default: true } },
        resources: {
          secret_doc: {
            access: 'write',
            audit: { reads: { coalesce: false } },
            actions: { inspectDoc: { label: 'Inspect', command: 'inspectDoc' } },
          },
        },
        auth: { providers: ['email'], roles: { reader: { read: true, commands: ['inspectDoc'] } } },
        views: { docs: { kind: 'list', from: 'secret_doc' } },
        home: 'docs',
        nav: ['docs'],
      },
      'vault app',
      { commands: catalogOf({ inspectDoc: { target: 'secret_doc' } }) },
    );
    const pages = parsePagesConfig({ pages: [] }, 'pages');
    const host: AppHost = {
      app: { app: manifest, path: join(dir, 'app.ts'), pages, sources: {} },
      pages,
      auth: {
        spec: manifest.auth!,
        store: join(dir, 'auth.db'),
        close() {},
        handler: async () => {},
        session: async (): Promise<Identity> => ({ id: 'acc-reader', who: 'reader@example.test', role: 'reader' }),
      },
    };
    const bound = { host: '127.0.0.1', port: 0 };
    const server = createApp({ registry, bound, apps: [host], pages, commands: { appId: 'vault', registry: commands } });
    server.listen(0, bound.host);
    await once(server, 'listening');
    bound.port = (server.address() as { port: number }).port;

    const events: ReadAuditStreamEvent[] = [];
    const ndjsonLines: Array<Record<string, unknown>> = [];
    const sink = createBatchedNdjsonAuditSink({
      flushIntervalMs: 0,
      deliver: (ndjson) => {
        for (const line of ndjson.trim().split('\n')) ndjsonLines.push(JSON.parse(line) as Record<string, unknown>);
      },
    });
    const unsubEvents = registerReadAuditStreamSink((event) => events.push(event));
    const unsubSink = registerReadAuditStreamSink(sink.listener);
    const readDoc = async (id: number) => {
      const res = await fetch(`http://${bound.host}:${bound.port}/api/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mistri-account': 'acc-reader' },
        body: JSON.stringify({
          app: 'vault',
          table: 'secret_doc',
          filter: { groups: [[{ column: 'id', op: '=', value: id }]] },
          limit: 1,
        }),
      });
      assert.equal(res.status, 200, await res.text());
    };
    try {
      // 1) Direct read + command read while stream listener is active
      await readDoc(1);
      const prepRes = await fetch(`http://${bound.host}:${bound.port}/api/commands/prepare`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mistri-account': 'acc-reader' },
        body: JSON.stringify({ command: 'inspectDoc', commandVersion: 1, key: { id: 2 } }),
      });
      const prepBody = (await prepRes.json()) as Record<string, unknown>;
      const cmdRes = await fetch(`http://${bound.host}:${bound.port}/api/commands/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mistri-account': 'acc-reader' },
        body: JSON.stringify({
          command: 'inspectDoc',
          commandVersion: 1,
          key: { id: 2 },
          expectedVersion: prepBody.expectedVersion ?? 1,
          input: {},
          idempotencyKey: 'cmd-read-audit-0001',
        }),
      });
      assert.equal(cmdRes.status, 200, await cmdRes.text());
      await sink.flush();

      assert.ok(events.length >= 2, `expected >= 2 streamed events, got ${events.length}`);
      assert.ok(
        events.every((e) => typeof e.id === 'number' && e.id > 0),
        'every synchronous streamed event must carry its persisted store row id',
      );
      assert.deepEqual(
        ndjsonLines.map((l) => l.id),
        events.map((e) => e.id),
      );
      const checkpoint = Math.max(...events.map((e) => e.id!));

      // 2) Simulate restart: detach stream listeners, perform two more audited reads while offline
      unsubEvents();
      unsubSink();
      await readDoc(2);
      await readDoc(3);

      // 3) Catch up from checkpoint via maintenance `readReadAudit({ after })`
      const caughtUp = await readReadAudit({ sqlite: file }, { after: checkpoint });
      assert.equal(caughtUp.length, 2);
      assert.ok(
        caughtUp[0].id > checkpoint && caughtUp[1].id > caughtUp[0].id,
        'catch-up rows must be strictly ascending after checkpoint',
      );
      assert.deepEqual(
        caughtUp.map((r) => r.record),
        ['2', '3'],
      );

      // 4) Catch up from checkpoint via `mistri audit reads --after <id> --all`
      const printed: Array<Record<string, unknown>> = [];
      const code = await runAuditCommand(['reads', '--app', dir, '--after', String(checkpoint), '--all', file], (line) =>
        printed.push(JSON.parse(line) as Record<string, unknown>),
      );
      assert.equal(code, 0);
      assert.deepEqual(
        printed.map((r) => r.id),
        caughtUp.map((r) => r.id),
      );
    } finally {
      unsubEvents();
      unsubSink();
      await sink.close();
      server.close();
      await registry.closeAll();
    }
  });
});

test('#617: key rotation via MISTRI_SECRETS_KEY_PREVIOUS, MISTRI_FORM_KEY_PREVIOUS, rotateIntegrationSecrets, and checkDeploy', async () => {
  await withTempDir('mistri-617-', async (dir) => {
    const dbFile = join(dir, 'integrations.db');
    new DatabaseSync(dbFile).close();
    provisionSqliteIntegrations(dbFile);

    // 1) Integration secrets + notice words rotation + offline re-encryption
    const place = { app: 'desk', tenant: 't1', integration: 'mail', name: 'api_key' };
    let unbind = configureSecretsKey('desk', { MISTRI_SECRETS_KEY: KEY_1 });
    const sealedUnderV1 = sealSecret(place, 'super-secret-token');
    const sealedNotice = noticeWordsSeal('desk')('Your code is 482910', ['desk', 'n-1']);
    unbind();

    // Save v1 ciphertext in the integrations store alongside a second secret sealed under v2
    const store = await openIntegrationStore({ sqlite: dbFile });
    try {
      await store.saveSecret({
        app: 'desk',
        tenant: 't1',
        integration: 'mail',
        name: 'api_key',
        sealed: sealedUnderV1,
        savedBy: 'admin',
        at: Date.now(),
      });
    } finally {
      await store.close();
    }

    // Rotate primary to KEY_2 while keeping KEY_1 in MISTRI_SECRETS_KEY_PREVIOUS
    unbind = configureSecretsKey('desk', { MISTRI_SECRETS_KEY: KEY_2, MISTRI_SECRETS_KEY_PREVIOUS: KEY_1 });
    try {
      assert.equal(openSecret(place, sealedUnderV1), 'super-secret-token');
      assert.equal(openNoticeWords('desk', ['desk', 'n-1'], sealedNotice), 'Your code is 482910');
      const sealedUnderV2 = sealSecret({ ...place, name: 'webhook_secret' }, 'hook-val');
      const store2 = await openIntegrationStore({ sqlite: dbFile });
      try {
        await store2.saveSecret({
          app: 'desk',
          tenant: 't1',
          integration: 'mail',
          name: 'webhook_secret',
          sealed: sealedUnderV2,
          savedBy: 'admin',
          at: Date.now(),
        });
      } finally {
        await store2.close();
      }

      // Run rotateIntegrationSecrets to re-seal KEY_1 rows under KEY_2
      const report: RotateSecretsResult = await rotateIntegrationSecrets(
        { sqlite: dbFile },
        { env: { MISTRI_SECRETS_KEY: KEY_2, MISTRI_SECRETS_KEY_PREVIOUS: KEY_1 } },
      );
      assert.deepEqual(report, { scanned: 2, rotated: 1, alreadyCurrent: 1, unreadable: 0 });
    } finally {
      unbind();
    }

    // Drop MISTRI_SECRETS_KEY_PREVIOUS: all rows now open under KEY_2 alone
    unbind = configureSecretsKey('desk', { MISTRI_SECRETS_KEY: KEY_2 });
    try {
      const store3 = await openIntegrationStore({ sqlite: dbFile });
      const rows = await store3.secrets('desk', 't1', 'mail');
      await store3.close();
      const byName = Object.fromEntries(rows.map((r) => [r.name, openSecret({ ...place, name: r.name }, r.sealed)]));
      assert.deepEqual(byName, { api_key: 'super-secret-token', webhook_secret: 'hook-val' });
    } finally {
      unbind();
    }

    // 2) Delegated OIDC token rotation
    const verifications = new Map<string, Record<string, unknown>>();
    const adapter: DelegatedTokenAdapter = {
      async create<T>({ data }: { model: string; data: Record<string, unknown> }) {
        verifications.set(String(data.id), data);
        return data as T;
      },
      async findOne<T>({ where }: { model: string; where: { field: string; value: unknown }[] }) {
        const id = where.find((w) => w.field === 'id')?.value;
        return (id ? (verifications.get(String(id)) ?? null) : null) as T | null;
      },
      async findMany<T>({ where }: { model: string; where: { field: string; value: unknown }[] }) {
        const ident = where.find((w) => w.field === 'identifier')?.value;
        return [...verifications.values()].filter((r) => r.identifier === ident) as T[];
      },
      async delete({ where }) {
        const id = where.find((w) => w.field === 'id')?.value;
        if (id) verifications.delete(String(id));
      },
      async deleteMany() {
        return 0;
      },
    };
    const providers = new Map([['idp', { id: 'idp', refreshAccessToken: async () => null }]]);
    const tokenStoreV1 = createDelegatedTokenStore({
      appId: 'desk',
      adapter: async () => adapter,
      providers,
      environment: { MISTRI_SECRETS_KEY: KEY_1 },
    });
    await tokenStoreV1.save('user-1', { providerId: 'idp', accessToken: 'tok-v1', scopes: ['openid'] });
    const tokenStoreRotated = createDelegatedTokenStore({
      appId: 'desk',
      adapter: async () => adapter,
      providers,
      environment: { MISTRI_SECRETS_KEY: KEY_2, MISTRI_SECRETS_KEY_PREVIOUS: KEY_1 },
    });
    assert.equal(await tokenStoreRotated.userAccessToken('user-1'), 'tok-v1');

    // 3) MISTRI_FORM_KEY_PREVIOUS rotation: keyedHash, publicTicket, linkToken, linkSession, refSeal
    let unbindForm = configureFormKey('desk', { MISTRI_FORM_KEY: KEY_1 });
    const storedHash = keyedHash('ssn4', '1234', 'desk');
    const linkRow = { id: newLinkId(), tenant: '', resource: 'doc', rowKey: '{"id":1}', name: 'share' };
    const oldLinkTok = linkToken('desk', linkRow);
    const now = Date.now();
    const oldSession = linkSession('desk', '', linkRow.id, 1, now);
    const oldSeal = refSeal('desk', 'link', linkRow.id);
    unbindForm();

    const prevFormEnv = process.env.MISTRI_FORM_KEY;
    const prevFormPrevEnv = process.env.MISTRI_FORM_KEY_PREVIOUS;
    try {
      process.env.MISTRI_FORM_KEY = KEY_1;
      delete process.env.MISTRI_FORM_KEY_PREVIOUS;
      const oldTicket = issueTicket('desk', 'apply', now);

      process.env.MISTRI_FORM_KEY = KEY_2;
      process.env.MISTRI_FORM_KEY_PREVIOUS = `${KEY_3}, ${KEY_1}`;
      assert.equal(ticketRefusal(oldTicket, 'desk', 'apply', now + 5_000), undefined);

      unbindForm = configureFormKey('desk', { MISTRI_FORM_KEY: KEY_2, MISTRI_FORM_KEY_PREVIOUS: `${KEY_3}, ${KEY_1}` });
      assert.equal(keyedMatches('ssn4', '1234', storedHash, 'desk'), true);
      assert.equal(keyedMatches('ssn4', '9999', storedHash, 'desk'), false);
      assert.equal(linkTokenMatches('desk', oldLinkTok, linkRow), true);
      assert.deepEqual(readLinkSession('desk', '', linkRow.id, oldSession, now + 10_000), { gates: 1, opened: Math.floor(now / 1000) });
      assert.equal(refSealed('desk', 'link', linkRow.id, oldSeal), true);
      unbindForm();

      // After removing previous keys, old artifacts no longer verify
      delete process.env.MISTRI_FORM_KEY_PREVIOUS;
      assert.equal(ticketRefusal(oldTicket, 'desk', 'apply', now + 5_000), 'invalid');
      unbindForm = configureFormKey('desk', { MISTRI_FORM_KEY: KEY_2 });
      assert.equal(keyedMatches('ssn4', '1234', storedHash, 'desk'), false);
      assert.equal(linkTokenMatches('desk', oldLinkTok, linkRow), false);
      assert.equal(refSealed('desk', 'link', linkRow.id, oldSeal), false);
      unbindForm();
    } finally {
      if (prevFormEnv === undefined) delete process.env.MISTRI_FORM_KEY;
      else process.env.MISTRI_FORM_KEY = prevFormEnv;
      if (prevFormPrevEnv === undefined) delete process.env.MISTRI_FORM_KEY_PREVIOUS;
      else process.env.MISTRI_FORM_KEY_PREVIOUS = prevFormPrevEnv;
    }

    // 4) checkDeploy rejects malformed *_PREVIOUS keys and accepts valid ones
    const baseInput = {
      app: {
        id: 'desk',
        connection: 'pg',
        auth: {
          store: 'postgres://u:p@h/auth',
          providers: ['email' as const],
          rows: 'all' as const,
          signUp: 'open' as const,
          defaultRole: 'member',
        },
      },
      connections: [{ id: 'pg', name: 'pg', url: 'postgres://u:p@h/app' }],
      cache: true,
      env: {
        BETTER_AUTH_SECRET: KEY_1,
        MISTRI_PUBLIC_URL: 'https://desk.example.test',
        MISTRI_SECRETS_KEY: KEY_2,
        MISTRI_SECRETS_KEY_PREVIOUS: 'too-short',
      },
    };
    const badFindings = deployFindings(baseInput);
    assert.ok(badFindings.some((f) => f.code === 'deploy-invalid-previous-key'));
    const okFindings = deployFindings({
      ...baseInput,
      env: { ...baseInput.env, MISTRI_SECRETS_KEY_PREVIOUS: KEY_1, MISTRI_FORM_KEY_PREVIOUS: KEY_3 },
    });
    assert.ok(!okFindings.some((f) => f.code === 'deploy-invalid-previous-key'));
  });
});

test('#705: MISTRI_API=off lets a server start an App declaring api without an API token store', async (t) => {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    t.skip('mistri shot spawns the CLI which requires Node 24+');
    return;
  }
  await withTempDir('mistri-705-', async (dir) => {
    const file = join(dir, 'api-app.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO item (id, name) VALUES (1, 'Widget');`);
    db.close();
    writeFileSync(
      join(dir, 'app.ts'),
      `export default {
        id: 'catalog',
        name: 'Catalog',
        resources: { item: {} },
        api: {
          version: 1,
          integers: 'number',
          requestsPerMinute: 60,
          roles: ['viewer'],
          resources: { item: { fields: ['id', 'name'] } },
        },
        auth: {
          providers: ['email'],
          roles: { viewer: { read: true } },
        },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
        nav: ['items'],
      };`,
    );
    const prevAuthSecret = process.env.BETTER_AUTH_SECRET;
    process.env.BETTER_AUTH_SECRET = KEY_1;
    const out: string[] = [];
    const errs: string[] = [];
    try {
      const code = await runShot(
        ['--app', dir, '--text', '--as', 'viewer', file],
        (line) => out.push(line),
        (line) => errs.push(line),
      );
      assert.equal(code, 0, `mistri shot failed:\nstdout:\n${out.join('\n')}\nstderr:\n${errs.join('\n')}`);
      assert.match(out.join('\n'), /title: Item · Catalog/);
      assert.match(out.join('\n'), /1 row/);
    } finally {
      if (prevAuthSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = prevAuthSecret;
    }
  });
});
