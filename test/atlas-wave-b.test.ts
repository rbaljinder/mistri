/**
 * Regression suite for Atlas Freight Wave B fixes:
 * - #11: `grade --as all` / matrix output prints per-row scores and itemises every error and warning.
 * - #13: `file.content` / `file.thumbnail` typecheck under `fields` ceilings / `hidden`, and `CONNECTION_HIDDEN`
 *        survives `captureScopeCatalog`.
 * - #14: `mistri policy explain` includes role-level `fields` columns in its synthetic catalog and loads the real
 *        database schema when `mistri.json` / `--db` is present.
 * - #15: `field.reference(..., { query })` is re-checked server-side inside the command transaction.
 * - #16: `moneyUnitWarnings` warns when `field.money({ minor: true })` targets a fractional (`REAL`/`NUMERIC`) column.
 * - #18: `devPeople` matches narrowed roles (e.g. `customer`) to their own contact/people table (`client_contact`)
 *        instead of falling back to `auth.me` (`driver`).
 * - #19: `stripEquivalentUniqueIndexChurn` eliminates SQLite inline `UNIQUE` ↔ named unique index churn while
 *        preserving real schema diffs.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { Writable } from 'node:stream';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { matrixFindingLines, matrixTable, type MatrixRow } from '../packages/mistri/src/server/build/gradeMatrix.js';
import type { GradeFinding } from '../packages/mistri/src/server/build/gradeJudge.js';
import { explainAppPolicy, runPolicyCommand } from '../packages/mistri/src/server/cli/policyExplainCommand.js';
import { referenceQueryBreak } from '../packages/mistri/src/server/commands/commandDefined.js';
import { defineCommand } from '../packages/mistri/src/server/commands/businessCommands.js';
import { field } from '../packages/mistri/src/server/commands/commandFields.js';
import { moneyUnitWarnings } from '../packages/mistri/src/server/build/checkCommands.js';
import { devPeople } from '../packages/mistri/src/server/cli/devMode.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import type { Registry } from '../packages/engine/src/server/connections.js';
import { readSqliteUniqueIndexes, stripEquivalentUniqueIndexChurn } from '../packages/engine/src/server/migrate/desired.js';
import { CONNECTION_HIDDEN, type DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { captureScopeCatalog } from '../packages/engine/src/shared/scopeCatalog.js';
import { withoutHiddenColumns } from '../packages/engine/src/server/hiddenColumns.js';
import { resolveAppAccess } from '../packages/mistri/src/shared/appAccess.js';
import type { CommandCatalog } from '../packages/mistri/src/server/commands/commandDb.js';

function bufferStream() {
  let data = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      data += String(chunk);
      cb();
    },
  });
  return { stream: stream as unknown as NodeJS.WriteStream, read: () => data };
}

describe('Atlas Wave B (#11): grade matrix scores and itemised warnings', () => {
  const finding = (
    code: GradeFinding['code'],
    severity: GradeFinding['severity'],
    page: string,
    windows: string[],
    message = `${code} on ${page}`,
  ): GradeFinding => ({
    code,
    severity,
    page,
    windows,
    message,
    fix: 'fix it',
  });

  test('matrixTable prints per-row score column when scores are provided', () => {
    const rows: MatrixRow[] = [
      { theme: 'lumen', palette: 'default', role: 'admin', windows: ['1280', '390'], findings: [], captures: 20, score: 100 },
      {
        theme: 'lumen',
        palette: 'default',
        role: 'driver',
        windows: ['1280', '390'],
        findings: [
          finding('overlap', 'error', '/shipments', ['1280', '390']),
          finding('clipped-text', 'warning', '/shipments', ['390']),
          finding('small-target', 'warning', '/stops', ['390']),
        ],
        captures: 20,
        score: 94,
      },
    ];
    const table = matrixTable(rows);
    assert.match(table[0]!, /score$/);
    assert.match(table[1]!, /100\/100$/);
    assert.match(table[2]!, /94\/100$/);
  });

  test('matrixFindingLines itemises EVERY error and warning across rows (not just one per cell)', () => {
    const rows: MatrixRow[] = [
      {
        theme: 'lumen',
        palette: 'default',
        role: 'driver',
        windows: ['1280', '390'],
        findings: [
          finding('overlap', 'error', '/shipments', ['1280', '390']),
          finding('clipped-text', 'warning', '/shipments', ['390']),
          finding('small-target', 'warning', '/stops', ['390']),
        ],
      },
    ];
    const lines = matrixFindingLines(rows, () => undefined);
    assert.equal(lines.length, 3, 'all 3 findings (1 error + 2 warnings) must be itemised');
    assert.match(lines[0]!, /^overlap lumen\/default\/driver 1280,390 \/shipments —/);
    assert.match(lines[1]!, /^warning: clipped-text lumen\/default\/driver 390 \/shipments —/);
    assert.match(lines[2]!, /^warning: small-target lumen\/default\/driver 390 \/stops —/);
  });
});

describe('Atlas Wave B (#13): CONNECTION_HIDDEN survives captureScopeCatalog', () => {
  test('a catalog with connection-hidden columns survives captureScopeCatalog and resolveAppAccess hidden checks', () => {
    const raw: DatabaseSchema = {
      label: 'atlas',
      dialect: 'sqlite',
      readAt: new Date(0).toISOString(),
      tables: [
        {
          id: 'file',
          name: 'file',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'file_name', type: 'TEXT', nullable: false, primaryKey: false },
            { name: 'content', type: 'BLOB', nullable: true, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const pruned = withoutHiddenColumns(raw, { file: ['content'] }, 'atlas');
    const captured = captureScopeCatalog(pruned);
    assert.deepEqual(captured.tables[0]![CONNECTION_HIDDEN], ['content']);

    const app = parseAppConfig(
      {
        id: 'atlas',
        name: 'Atlas',
        connection: 'atlas',
        resources: { file: { hidden: ['content'] } },
        auth: { roles: { admin: { read: ['file'] } } },
        views: { files: { kind: 'list', from: 'file' } },
        home: 'files',
      },
      'hidden file test',
    );
    const access = resolveAppAccess(app, captured, ['admin']);
    assert.equal(access.readable.has('file'), true);
  });
});

describe('Atlas Wave B (#14): policy explain handles role-level fields without resource ceilings and loads live DB schema', () => {
  test('synthetic schema includes columns named only in role-level fields rules', () => {
    const app = parseAppConfig(
      {
        id: 'atlas',
        name: 'Atlas',
        connection: 'atlas',
        resources: {
          shipment: {},
          payment: {},
        },
        auth: {
          rows: 'policy',
          roles: {
            admin: { read: ['shipment', 'payment'] },
            customer: {
              read: ['shipment'],
              fields: { shipment: { read: ['id', 'reference', 'status', 'quoted_price'] } },
            },
          },
        },
        views: { shipments: { kind: 'list', from: 'shipment' } },
        home: 'shipments',
      },
      'policy explain synthetic test',
    );
    const allowed = explainAppPolicy(app, { role: 'customer', table: 'shipment', column: 'reference' });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.read, true);

    const denied = explainAppPolicy(app, { role: 'customer', table: 'payment' });
    assert.equal(denied.allowed, false);
  });

  test('runPolicyCommand loads real SQLite schema from mistri.json beside the App', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-policy-explain-'));
    try {
      const dbPath = join(dir, 'atlas.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE shipment (id INTEGER PRIMARY KEY, reference TEXT NOT NULL, internal_margin REAL);
      `);
      db.close();
      writeFileSync(join(dir, 'mistri.json'), JSON.stringify({ connections: [{ id: 'atlas', name: 'atlas', url: dbPath }] }, null, 2));
      writeFileSync(
        join(dir, 'app.json'),
        JSON.stringify(
          {
            id: 'atlas',
            name: 'Atlas',
            connection: 'atlas',
            resources: { shipment: {} },
            auth: {
              roles: {
                customer: {
                  read: ['shipment'],
                  fields: { shipment: { read: ['id', 'reference'] } },
                },
              },
            },
            views: { shipments: { kind: 'list', from: 'shipment' } },
            home: 'shipments',
          },
          null,
          2,
        ),
      );
      const out = bufferStream();
      const err = bufferStream();
      const code = await runPolicyCommand(
        ['explain', '--app', dir, '--role', 'customer', '--table', 'shipment', '--column', 'internal_margin', '--json'],
        { stdout: out.stream, stderr: err.stream },
      );
      assert.equal(err.read(), '');
      assert.equal(code, 1, 'excluded column from real DB schema should exit 1 (denied)');
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.allowed, false);
      assert.equal(parsed.column, 'internal_margin');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Atlas Wave B (#15): reference input query enforced server-side', () => {
  test('refuses an on-leave driver when field.reference declares query: status = active, and accepts an active driver', async () => {
    const assignDriver = defineCommand({
      source: 'atlas',
      target: 'shipment',
      read: ['shipment', 'driver'],
      write: ['shipment'],
      input: {
        driver_id: field.reference('driver', { by: 'id', labelColumn: 'name', query: 'status = active' }),
      },
      async handle() {
        return {};
      },
    });
    const catalog = {
      driver: {
        name: 'driver',
        meta: {
          id: 'driver',
          name: 'driver',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
            { name: 'status', type: 'TEXT', nullable: false, primaryKey: false },
          ],
        },
        key: ['id'],
        kinds: { id: 'number', name: 'text', status: 'text' },
      },
    } as unknown as CommandCatalog;

    const drivers = [
      { id: 1, name: 'Maya', status: 'active' },
      { id: 2, name: 'Leo', status: 'on_leave' },
    ];
    const reader = {
      async query(req: { filter?: { groups: Array<Array<{ column: string; op: string; value?: unknown }>> } }) {
        const groups = req.filter?.groups ?? [[]];
        const rows = drivers.filter((row) =>
          groups.some((group) =>
            group.every((c) => {
              const actual = row[c.column as keyof typeof row];
              return c.op === '=' ? String(actual) === String(c.value) : true;
            }),
          ),
        );
        return { rows, columns: ['id'], total: rows.length, ms: 0, sql: { text: '', params: [] } };
      },
      async count() {
        return 0;
      },
      async aggregate() {
        return { rows: [], columns: [], ms: 0, sql: { text: '', params: [] } };
      },
    };

    const ok = await referenceQueryBreak(reader, catalog, assignDriver, { driver_id: 1 }, { targets: [{ id: 10 }], now: new Date() });
    assert.equal(ok, undefined, 'active driver satisfies query and is allowed');

    const refused = await referenceQueryBreak(reader, catalog, assignDriver, { driver_id: 2 }, { targets: [{ id: 10 }], now: new Date() });
    assert.deepEqual(refused, { path: 'driver_id', reason: 'This is not one of the choices.' });
  });
});

describe('Atlas Wave B (#16): moneyUnitWarnings catches minor: true on fractional columns', () => {
  test('warns when minor: true writes to a REAL column and stays quiet on INTEGER columns', () => {
    const app = parseAppConfig(
      {
        id: 'atlas',
        name: 'Atlas',
        sources: { atlas: { connection: 'atlas', default: true } },
        resources: { payment: { access: 'write' }, ledger_cents: { access: 'write' } },
        views: { payments: { kind: 'list', from: 'payment' } },
        home: 'payments',
      },
      'money unit test',
    );
    const schema: DatabaseSchema = {
      label: 'atlas',
      dialect: 'sqlite',
      readAt: new Date(0).toISOString(),
      tables: [
        {
          id: 'payment',
          name: 'payment',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'amount', type: 'REAL', nullable: false, primaryKey: false },
          ],
        },
        {
          id: 'ledger_cents',
          name: 'ledger_cents',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'amount', type: 'INTEGER', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const recordPayment = defineCommand({
      source: 'atlas',
      target: 'payment',
      read: ['payment'],
      write: ['payment'],
      input: { amount: field.money({ minor: true }) },
      async handle() {
        return {};
      },
    });
    const recordCents = defineCommand({
      source: 'atlas',
      target: 'ledger_cents',
      read: ['ledger_cents'],
      write: ['ledger_cents'],
      input: { amount: field.money({ minor: true }) },
      async handle() {
        return {};
      },
    });
    const warnings = moneyUnitWarnings(app, { recordPayment, recordCents }, schema);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /recordPayment.*amount.*minor: true.*payment\.amount is REAL \[money-unit-mismatch\]/);
  });
});

describe('Atlas Wave B (#18): devPeople matches customer role to client_contact instead of driver', () => {
  test('customer gets a client_contact email rather than a driver email', async () => {
    const driver = {
      id: 'driver',
      name: 'driver',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'name', type: 'TEXT' },
        { name: 'email', type: 'TEXT' },
      ],
    };
    const client = {
      id: 'client',
      name: 'client',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'name', type: 'TEXT' },
        { name: 'email', type: 'TEXT' },
      ],
    };
    const clientContact = {
      id: 'client_contact',
      name: 'client_contact',
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true },
        { name: 'name', type: 'TEXT' },
        { name: 'email', type: 'TEXT' },
      ],
    };
    const registry = {
      list: () => [{ id: 'atlas', name: 'atlas' }],
      open: async () => ({
        schema: { tables: [driver, client, clientContact] },
        adapter: {
          query: async (asked: { table: string }) => {
            if (asked.table === 'driver') {
              return {
                rows: [
                  { id: 1, name: 'Carlos Vega', email: 'carlos@atlas.test' },
                  { id: 2, name: 'Priya Nair', email: 'priya@atlas.test' },
                ],
              };
            }
            if (asked.table === 'client') {
              return { rows: [{ id: 1, name: 'Acme Freight', email: 'billing@acme.test' }] };
            }
            return { rows: [{ id: 10, name: 'Jordan Lee', email: 'jordan@acme.test' }] };
          },
        },
      }),
    } as unknown as Registry;

    const loaded = {
      app: {
        connection: 'atlas',
        auth: {
          me: { from: 'driver', column: 'email' },
          roles: {
            dispatcher: { read: true },
            driver: { read: ['driver'] },
            customer: { read: ['client', 'client_contact'] },
          },
        },
      },
    } as unknown as LoadedApp;

    const people = await devPeople(loaded, ['dispatcher', 'driver', 'customer'], registry);
    assert.deepEqual(people.get('driver'), { email: 'carlos@atlas.test', name: 'Carlos Vega' });
    assert.deepEqual(people.get('dispatcher'), { email: 'priya@atlas.test', name: 'Priya Nair' });
    assert.deepEqual(people.get('customer'), {
      email: 'jordan@acme.test',
      name: 'Jordan Lee',
      from: 'client_contact',
    });
  });
});

describe('Atlas Wave B (#19): SQLite inline UNIQUE ↔ named unique index churn filter', () => {
  test('strips semantically identical DROP INDEX + CREATE UNIQUE INDEX pairs while preserving real diffs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-uniq-churn-'));
    try {
      const dbFile = join(dir, 'app.db');
      const db = new DatabaseSync(dbFile);
      db.exec(`
        CREATE TABLE client (id INTEGER PRIMARY KEY, email TEXT UNIQUE);
        CREATE TABLE driver (id INTEGER PRIMARY KEY, email TEXT);
        CREATE UNIQUE INDEX idx_driver_email ON driver (email);
      `);
      db.close();

      const existing = readSqliteUniqueIndexes(dbFile);
      const churnOnly = [
        '-- Drop index "client_email" from table: "client"',
        'DROP INDEX `client_email`;',
        '-- Create index "idx_client_email" to table: "client"',
        'CREATE UNIQUE INDEX `idx_client_email` ON `client` (`email`);',
        '-- Drop index "idx_driver_email" from table: "driver"',
        'DROP INDEX `idx_driver_email`;',
        '-- Create index "driver_email" to table: "driver"',
        'CREATE UNIQUE INDEX `driver_email` ON `driver` (`email`);',
      ].join('\n');
      assert.equal(stripEquivalentUniqueIndexChurn(churnOnly, existing), '');

      const withRealDiff = [
        churnOnly,
        '-- Create index "idx_client_name" to table: "client"',
        'CREATE INDEX `idx_client_name` ON `client` (`name`);',
      ].join('\n');
      const remaining = stripEquivalentUniqueIndexChurn(withRealDiff, existing);
      assert.match(remaining, /CREATE INDEX `idx_client_name` ON `client` \(`name`\);/);
      assert.doesNotMatch(remaining, /client_email/);
      assert.doesNotMatch(remaining, /driver_email/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
