/**
 * Regression tests for pre-1.0.0 final hardening Track 2 (Findings #5–#15).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import type { WriteTransaction } from '../packages/engine/src/adapters/adapter.js';
import { createPinnedPostgresReadOwner } from '../packages/engine/src/adapters/postgresReadCatalog.js';
import { coercePgNumericValue } from '../packages/engine/src/adapters/postgresValues.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { storeEpoch, transactionEpoch } from '../packages/engine/src/adapters/sqliteHandles.js';
import { plan as planMigrations, readRows } from '../packages/engine/src/server/migrate/history.js';
import { migrateBaseline, migrateRepair, migrationStatus, migrateUp } from '../packages/engine/src/server/migrate/runner.js';
import { compileCte, cteReadReferences, cteTables, remapCteTables } from '../packages/engine/src/shared/cte.js';
import { ANSI_STYLE, POSTGRES_STYLE } from '../packages/engine/src/shared/filter.js';
import { recordRefusalCause, refusalCause, refusalSaid, sayRefusal } from '../packages/engine/src/shared/refusal.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { checkVocabulary } from '../packages/engine/src/shared/vocabulary.js';
import { AppAccessDenied } from '../packages/mistri/src/server/app/appAccess.js';
import { defineCommand } from '../packages/mistri/src/server/commands/businessCommands.js';
import { createCommandDb, defineSource, type CommandCatalog } from '../packages/mistri/src/server/commands/commandDb.js';
import { BusinessCommandExecutionError, refuse, refusalReason } from '../packages/mistri/src/server/commands/commandErrors.js';
import { rethrowCommandFailure } from '../packages/mistri/src/server/commands/commandFailure.js';
import { field } from '../packages/mistri/src/server/commands/commandFields.js';
import { readPreparedRecord } from '../packages/mistri/src/server/commands/commandPrepare.js';
import { bool } from '../packages/mistri/src/server/commands/commandShapes.js';
import { withoutRevealed } from '../packages/mistri/src/server/commands/commandWriteGuards.js';
import { parseComputed } from '../packages/engine/src/shared/computedParse.js';

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Finding #5: withoutRevealed scrubs reason, refusalSaid, message args, and string causes', () => {
  test('scrubs error.reason on BusinessCommandExecutionError', async () => {
    const secret = 'tok_live_987654321';
    let caught: unknown;
    try {
      await withoutRevealed({ token: secret }, async () => {
        refuse(`Rejected token ${secret} for account`);
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof BusinessCommandExecutionError);
    assert.equal(caught.message, 'Rejected token [sensitive] for account');
    assert.equal(caught.reason, 'Rejected token [sensitive] for account');
    assert.equal(
      refusalReason(caught, () => undefined),
      'Rejected token [sensitive] for account',
    );
  });

  test('scrubs non-configurable refusalSaid while preserving error prototype', async () => {
    const secret = 'ssn-123-45-6789';
    let caught: unknown;
    try {
      await withoutRevealed({ ssn: secret }, async () => {
        throw sayRefusal(new AppAccessDenied(), `Denied for ${secret}`);
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof AppAccessDenied);
    assert.equal(refusalSaid(caught), 'Denied for [sensitive]');
  });

  test('scrubs string throws, string error.cause, string refusalCause, and msg() args', async () => {
    const secret = 'secret-value-42';
    await assert.rejects(
      withoutRevealed({ key: secret }, async () => {
        throw `raw throw ${secret}`;
      }),
      (err) => err === 'raw throw [sensitive]',
    );

    let caughtCause: unknown;
    try {
      await withoutRevealed({ key: secret }, async () => {
        throw new Error('outer', { cause: `cause ${secret}` });
      });
    } catch (error) {
      caughtCause = error;
    }
    assert.ok(caughtCause instanceof Error);
    assert.equal(caughtCause.cause, 'cause [sensitive]');

    let caughtRefusalCause: unknown;
    try {
      await withoutRevealed({ key: secret }, async () => {
        const err = new BusinessCommandExecutionError('invalid_result');
        Object.defineProperty(err, Symbol.for('mistri.refusalCause'), { value: `recorded ${secret}`, enumerable: false });
        throw err;
      });
    } catch (error) {
      caughtRefusalCause = error;
    }
    assert.ok(caughtRefusalCause instanceof BusinessCommandExecutionError);
    assert.equal(refusalCause(caughtRefusalCause), 'recorded [sensitive]');

    let caughtMsg: unknown;
    const msgSecret = 'secret_value_42';
    try {
      await withoutRevealed({ key: msgSecret }, async () => {
        refuse({ message: 'err.bad_key', args: { given: msgSecret } });
      });
    } catch (error) {
      caughtMsg = error;
    }
    assert.ok(caughtMsg instanceof BusinessCommandExecutionError);
    assert.equal(
      refusalReason(caughtMsg, (ref) => `Key ${String(ref.args?.given)} rejected`),
      undefined,
    );
    const rawMsg = (caughtMsg as unknown as Record<symbol, { args?: Record<string, unknown> }>)[Symbol.for('mistri.refusalMessage')];
    assert.equal(rawMsg.args?.given, '[sensitive]');
  });

  test('scrubs nested recordRefusalCause Error with refusalSaid', async () => {
    const secret = 'api_secret_xyz';
    let caught: unknown;
    try {
      await withoutRevealed({ api: secret }, async () => {
        const inner = sayRefusal(new Error(`inner ${secret}`), `said ${secret}`);
        throw recordRefusalCause(new BusinessCommandExecutionError('forbidden'), inner);
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof BusinessCommandExecutionError);
    const inner = refusalCause(caught) as Error;
    assert.equal(inner.message, 'inner [sensitive]');
    assert.equal(refusalSaid(inner), 'said [sensitive]');
  });
});

describe('Finding #6: commandPrepare servedInitial and startingValues hardening', () => {
  const source = defineSource<{
    item: { id: number; version: number; ssn: string; lo: number; hi: number; price: number };
    line_item: { id: number; item_id: number; ssn: string; lo: number };
  }>('store');
  const catalog: CommandCatalog = {
    item: {
      name: 'item',
      key: ['id'],
      kinds: { id: 'number', version: 'number', ssn: 'text', lo: 'number', hi: 'number', price: 'number' },
      meta: {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'version', type: 'INTEGER', nullable: false, primaryKey: false },
          { name: 'ssn', type: 'TEXT', nullable: true, primaryKey: false },
          { name: 'lo', type: 'INTEGER', nullable: true, primaryKey: false },
          { name: 'hi', type: 'INTEGER', nullable: true, primaryKey: false },
          { name: 'price', type: 'NUMERIC', nullable: true, primaryKey: false },
        ],
      },
    },
    line_item: {
      name: 'line_item',
      key: ['id'],
      kinds: { id: 'number', item_id: 'number', ssn: 'text', lo: 'number' },
      meta: {
        id: 'line_item',
        name: 'line_item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'item_id', type: 'INTEGER', nullable: false, primaryKey: false },
          { name: 'ssn', type: 'TEXT', nullable: true, primaryKey: false },
          { name: 'lo', type: 'INTEGER', nullable: true, primaryKey: false },
        ],
      },
    },
  };
  const base = { source, target: 'item' as const, output: bool(), handle: () => true };
  const reader = {
    query: async () => ({ rows: [{ id: 1, version: 3, ssn: '123-45-6789', lo: 50, hi: 10, price: 19 }] }),
    count: async () => 1,
  } as unknown as WriteTransaction;

  test('drops sensitive fields, strips nested undefined, validates groups/lines per subfield, skips null groups/lines, checks sibling bounds, and forwards currency', async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
    try {
      const cmd = defineCommand({
        ...base,
        targets: 'none',
        write: ['item', 'line_item'],
        input: {
          secret: field.text({ sensitive: { keep: 'hash' }, optional: true }),
          start_date: field.date({ below: 'end_date', optional: true }),
          end_date: field.date({ optional: true }),
          amount: field.money({ minor: true, optional: true }),
          details: field.group({
            city: field.text({ optional: true }),
            pin: field.text({ sensitive: { keep: 'hash' }, optional: true }),
            zip: field.text({ pattern: '^\\d{5}$', optional: true }),
            min_qty: field.number({ below: 'max_qty', optional: true }),
            max_qty: field.number({ optional: true }),
          }),
          empty_group: field.group({ note: field.text({ optional: true }) }),
          entries: field.group(
            {
              label: field.text({ optional: true }),
              qty: field.number({ min: 1, optional: true }),
            },
            { repeat: { max: 5 } },
          ),
          empty_entries: field.group({ label: field.text({ optional: true }) }, { repeat: { max: 5 } }),
          line_rows: field.lines('line_item', { show: ['ssn', 'lo'], max: 5 }),
          null_lines: field.lines('line_item', { show: ['lo'], max: 5 }),
        },
        initial: () =>
          ({
            secret: 'should-never-appear',
            start_date: '2026-08-20',
            end_date: '2026-08-01',
            amount: '15.50',
            details: {
              city: 'Austin',
              pin: '9999',
              zip: 'bad-zip',
              extra: undefined,
              min_qty: 20,
              max_qty: 5,
            },
            empty_group: null,
            entries: [{ label: 'first', qty: -5, omitted: undefined }, undefined, { label: 'second', qty: 3 }],
            empty_entries: null,
            line_rows: [{ ssn: 'row1', lo: { bad: true } as never, extra: undefined }],
            null_lines: null,
          }) as never,
      });

      // With JPY (0 decimals), '15.50' fails precision and is dropped!
      const preparedJpy = await readPreparedRecord(reader, {
        command: cmd,
        commandId: 'test_initial',
        actor: { id: 'u1', appId: 'store', roles: ['staff'] },
        key: {},
        catalog,
        currency: 'JPY',
      });
      assert.deepEqual(preparedJpy.initial, {
        end_date: '2026-08-01',
        details: { city: 'Austin', max_qty: 5 },
        entries: [{ label: 'first' }, { label: 'second', qty: 3 }],
        line_rows: [{ ssn: 'row1' }],
      });
      assert.ok(warnings.some((w) => w.includes('sensitive field "secret"')));
      assert.ok(warnings.some((w) => w.includes('sensitive field "details.pin"')));
      assert.ok(warnings.some((w) => w.includes('details.zip')));
      assert.ok(warnings.some((w) => w.includes('start_date')));
      assert.ok(warnings.some((w) => w.includes('details.min_qty')));

      // With USD (2 decimals), '19' is accepted and formatted to '19.00'
      const usdCmd = defineCommand({
        ...base,
        targets: 'none',
        input: { amount: field.money({ minor: true, optional: true }) },
        initial: () => ({ amount: '19' }) as never,
      });
      const preparedUsd = await readPreparedRecord(reader, {
        command: usdCmd,
        commandId: 'test_usd',
        actor: { id: 'u1', appId: 'store', roles: ['staff'] },
        key: {},
        catalog,
        currency: 'USD',
      });
      assert.deepEqual(preparedUsd.initial, { amount: '19.00' });
    } finally {
      console.warn = origWarn;
    }
  });

  test('startingValues drops violating sibling below/above defaults and forwards currency', async () => {
    const cmd = defineCommand({
      ...base,
      input: {
        lo: field.number({ below: 'hi', default: { record: 'lo' } }),
        hi: field.number({ default: { record: 'hi' } }),
        price: field.money({ minor: true, default: { record: 'price' } }),
      },
    });
    const prepared = await readPreparedRecord(reader, {
      command: cmd,
      commandId: 'test_starts',
      actor: { id: 'u1', appId: 'store', roles: ['staff'] },
      key: { id: 1 },
      catalog,
      currency: 'USD',
    });
    // lo=50 violates below: hi=10 -> lo dropped, hi kept; price=19 formatted to '19.00' under USD
    assert.deepEqual(prepared.initial, { hi: 10, price: '19.00' });
  });
});

describe('Finding #7: commandFailure scoped constraint & PG 22xxx classification', () => {
  const callRethrow = (cause: unknown, scoped: boolean, given: Record<string, unknown> = { email: 'a@b.test', amount: -1 }) => {
    try {
      rethrowCommandFailure({
        error: cause,
        cause,
        statusOnly: false,
        priorOutcomeUnknown: false,
        transactionStarted: false,
        scoped,
        snapshot: false,
        conflictKey: undefined,
        given,
        refusedKey: () => undefined,
        sayRefusal: () => undefined,
      });
    } catch (error) {
      return error as BusinessCommandExecutionError;
    }
    throw new Error('Expected rethrowCommandFailure to throw');
  };

  test('classifies check and required on scoped runs while masking unique and reference to prevent visibility oracles', () => {
    const uniqueErr = Object.assign(new Error('UNIQUE constraint failed: user.email'), { errcode: 2067 });
    const scopedUnique = callRethrow(uniqueErr, true);
    assert.equal(scopedUnique.code, 'temporarily_unavailable');

    const unscopedUnique = callRethrow(uniqueErr, false);
    assert.equal(unscopedUnique.code, 'duplicate_record');
    assert.equal(unscopedUnique.field, 'email');

    const checkErr = Object.assign(new Error('CHECK constraint failed: amount >= 0'), { errcode: 275 });
    const scopedCheck = callRethrow(checkErr, true);
    assert.equal(scopedCheck.code, 'invalid_input');
    assert.equal(scopedCheck.field, 'amount');

    const requiredErr = Object.assign(new Error('NOT NULL constraint failed: user.email'), { errcode: 1299 });
    const scopedRequired = callRethrow(requiredErr, true);
    assert.equal(scopedRequired.code, 'invalid_input');
    assert.equal(scopedRequired.field, 'email');

    const fkErr = Object.assign(new Error('FOREIGN KEY constraint failed'), { errcode: 787 });
    assert.equal(callRethrow(fkErr, true).code, 'temporarily_unavailable');
    assert.equal(callRethrow(fkErr, false).code, 'ineligible_state');
  });

  test('classifies PostgreSQL 22xxx data exceptions as invalid_input on both scoped and unscoped runs', () => {
    const pg22 = Object.assign(new Error('invalid input syntax for type integer'), { code: '22P02', severity: 'ERROR' });
    assert.equal(callRethrow(pg22, false).code, 'invalid_input');
    assert.equal(callRethrow(pg22, true).code, 'invalid_input');

    const pg22001 = Object.assign(new Error('value too long'), { code: '22001', severity: 'ERROR' });
    assert.equal(callRethrow(pg22001, true).code, 'invalid_input');
  });

  test('classifies visible in-scope unique conflicts on scoped runs as duplicate_record while keeping invisible ones forbidden', async () => {
    const { createScopedTransaction } = await import('../packages/engine/src/adapters/scoped/scopedTransaction.js');
    const memberTable = {
      id: 'member',
      name: 'member',
      schema: '',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'tenant_id', type: 'TEXT', primaryKey: false, nullable: false },
        { name: 'email', type: 'TEXT', primaryKey: false, nullable: false },
      ],
    };
    const catalog = {
      schema: { dialect: 'sqlite' as const, label: 'test', readAt: '', tables: [memberTable], foreignKeys: [] },
      writable: new Set(['member']),
    };
    const makeTx = (err: Error) => ({
      insert: async () => {
        throw err;
      },
      update: async () => ({ rows: [], count: 0 }),
      delete: async () => ({ count: 0 }),
      query: async () => ({ columns: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
      count: async () => 0,
      aggregate: async () => ({ columns: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
      cte: async () => ({ columns: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
    });
    const runWithScope = async (
      err: Error,
      scope: Record<string, { groups: Array<Array<{ column: string; op: '='; value: string }>>; binary?: string[] }>,
    ) => {
      const tx = makeTx(err);
      const wrapped = createScopedTransaction(
        catalog as never,
        tx as never,
        tx as never,
        tx as never,
        undefined,
        undefined,
        undefined,
        undefined,
        scope as never,
      );
      try {
        await wrapped.insert({ table: 'member', values: { tenant_id: 't1', email: 'ada@example.test' } });
      } catch (caught) {
        return callRethrow(caught, true);
      }
      throw new Error('Expected insert to fail');
    };

    // Visible conflict (tenant_id is part of the unique key and pinned in binary scope): 409 duplicate_record.
    const visibleErr = Object.assign(new Error('UNIQUE constraint failed: member.tenant_id, member.email'), { errcode: 2067 });
    const visibleClassified = await runWithScope(visibleErr, {
      member: { groups: [[{ column: 'tenant_id', op: '=', value: 't1' }]], binary: ['tenant_id'] },
    });
    assert.equal(visibleClassified.code, 'duplicate_record');
    assert.equal(visibleClassified.field, 'email');

    // Invisible conflict (global unique on email alone, not pinned by tenant scope): 403 forbidden (no existence oracle).
    const invisibleErr = Object.assign(new Error('UNIQUE constraint failed: member.email'), { errcode: 2067 });
    const invisibleClassified = await runWithScope(invisibleErr, {
      member: { groups: [[{ column: 'tenant_id', op: '=', value: 't1' }]], binary: ['tenant_id'] },
    });
    assert.equal(invisibleClassified.code, 'forbidden');
  });
});

describe('Finding #8: commandDb write methods omit undefined values while preserving claim where check', () => {
  test('insert, insertMany, update, updateWhere, and claim handle undefined values cleanly on SQLite', async (t) => {
    const dir = tempDir(t, 'mistri-cmd-db-undef-');
    const dbPath = join(dir, 'app.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT 'default-note',
        status TEXT NOT NULL DEFAULT 'open'
      );
    `);
    raw.close();

    const adapter = new SqliteAdapter(dbPath);
    t.after(() => adapter.close());
    const schema = await adapter.introspect();
    const itemMeta = schema.tables.find((tbl) => tbl.name === 'item')!;
    const catalog: CommandCatalog = {
      item: {
        name: 'item',
        key: ['id'],
        kinds: { id: 'number', name: 'text', note: 'text', status: 'text' },
        meta: itemMeta,
      },
    };

    await adapter.transaction(async (tx) => {
      const db = createCommandDb({ tx, catalog, read: ['item'], write: ['item'], now: () => new Date() });
      const items = db.item as import('../packages/mistri/src/server/commands/commandDb.js').WriteTable<
        import('../packages/mistri/src/server/commands/commandDb.js').UntypedRow
      >;

      const inserted = await items.insert({ name: 'alpha', note: undefined });
      assert.equal(inserted.name, 'alpha');
      assert.equal(inserted.note, 'default-note');

      const many = await items.insertMany([
        { name: 'beta', note: undefined },
        { name: 'gamma', note: 'explicit' },
      ]);
      assert.equal(many[0].note, 'default-note');
      assert.equal(many[1].note, 'explicit');

      // No-op update with only undefined
      const same = await items.update(inserted, { note: undefined });
      assert.equal(same.note, 'default-note');

      // Partial update omitting undefined
      const updated = await items.update(inserted, { name: 'alpha-2', note: undefined });
      assert.equal(updated.name, 'alpha-2');
      assert.equal(updated.note, 'default-note');

      // updateWhere omitting undefined
      const batchUpdated = await items.updateWhere({ id: updated.id }, { status: 'closed', note: undefined });
      assert.equal(batchUpdated.length, 1);
      assert.equal(batchUpdated[0].status, 'closed');
      assert.equal(batchUpdated[0].note, 'default-note');

      // claim.set omits undefined
      const claimed = await items.claim(batchUpdated[0], { where: { status: 'closed' }, set: { status: 'archived', note: undefined } });
      assert.ok(claimed);
      assert.equal(claimed.status, 'archived');
      assert.equal(claimed.note, 'default-note');

      // claim.where STILL explicitly rejects undefined
      await assert.rejects(
        items.claim(claimed, { where: { note: undefined }, set: { status: 'open' } }),
        /claim "where\.note" cannot be undefined/,
      );

      // Unknown column name is still rejected even when value is undefined
      await assert.rejects(items.update(claimed, { nonexistent: undefined }), /not one of its columns/);
    });
  });
});

describe('Findings #9 & #13: commandDb .orderBy(fk.col) with dotted/any/computed filters & CTE date units', () => {
  test('orderBy(fk.col) composes cleanly with dotted, any, no, and computed filters on SQLite (scoped and unscoped)', async (t) => {
    const dir = tempDir(t, 'mistri-cte-order-');
    const dbPath = join(dir, 'app.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE customer (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, name TEXT NOT NULL, vip INTEGER NOT NULL);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, customer_id INTEGER NOT NULL REFERENCES customer(id), amount INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE line_item (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, order_id INTEGER NOT NULL REFERENCES orders(id), qty INTEGER NOT NULL);
      INSERT INTO customer VALUES (1, 1, 'Zeta', 1), (2, 1, 'Alpha', 1), (3, 1, 'Beta', 0), (4, 2, 'OtherTenant', 1);
      INSERT INTO orders VALUES
        (10, 1, 1, 500, '2026-01-05 09:15:00'),
        (11, 1, 2, 200, '2026-01-11 14:30:00'),
        (12, 1, 3, 900, '2026-01-07 09:45:00'),
        (13, 2, 4, 800, '2026-01-06 10:00:00');
      INSERT INTO line_item VALUES (1, 1, 10, 5), (2, 1, 11, 1), (3, 1, 12, 8), (4, 2, 13, 9);
    `);
    raw.close();

    const adapter = new SqliteAdapter(dbPath);
    t.after(() => adapter.close());
    const schema = await adapter.introspect();
    const tableMap = Object.fromEntries(schema.tables.map((tbl) => [tbl.name, tbl]));
    const declared = { tables: schema.tables, foreignKeys: schema.foreignKeys };
    const isHigh = parseComputed('amount >= 400', () => false);

    const catalog: CommandCatalog = {
      customer: {
        name: 'customer',
        key: ['id'],
        kinds: { id: 'number', tenant_id: 'number', name: 'text', vip: 'number' },
        meta: tableMap.customer,
        declared,
      },
      orders: {
        name: 'orders',
        key: ['id'],
        kinds: { id: 'number', tenant_id: 'number', customer_id: 'number', amount: 'number', created_at: 'text' },
        meta: { ...tableMap.orders, computed: { is_high: { type: 'boolean', expr: isHigh, reads: ['amount'] } } },
        declared,
      },
      line_item: {
        name: 'line_item',
        key: ['id'],
        kinds: { id: 'number', tenant_id: 'number', order_id: 'number', qty: 'number' },
        meta: tableMap.line_item,
        declared,
      },
    };

    const runChecks = async (tx: WriteTransaction, expectedTenant2Included: boolean) => {
      const db = createCommandDb({ tx, catalog, read: ['customer', 'orders', 'line_item'], write: [], now: () => new Date() });

      // 1. Dotted filter (`within`) + orderBy('fk.col')
      const vipOrders = await db.orders.where('customer_id.vip = 1').orderBy('customer_id.name', 'asc');
      assert.deepEqual(
        vipOrders.map((r) => r.id),
        expectedTenant2Included ? [11, 13, 10] : [11, 10],
      );

      // 2. `any` filter + orderBy('fk.col')
      const bigItemOrders = await db.orders.where('any line_item where qty >= 5').orderBy('customer_id.name', 'asc');
      assert.deepEqual(
        bigItemOrders.map((r) => r.id),
        expectedTenant2Included ? [12, 13, 10] : [12, 10],
      );

      // 3. `no` filter + orderBy('fk.col')
      const smallItemOrders = await db.orders.where('no line_item where qty >= 5').orderBy('customer_id.name', 'asc');
      assert.deepEqual(
        smallItemOrders.map((r) => r.id),
        [11],
      );

      // 4. Computed filter + orderBy('fk.col')
      const highOrders = await db.orders.where('is_high = true').orderBy('customer_id.name', 'asc');
      assert.deepEqual(
        highOrders.map((r) => r.id),
        expectedTenant2Included ? [12, 13, 10] : [12, 10],
      );
    };

    // Unscoped transaction
    await adapter.transaction((tx) => runChecks(tx, true));

    // Scoped reader (tenant_id = 1)
    const scoped = await adapter.scopeReads!({
      customer: { groups: [[{ column: 'tenant_id', op: '=', value: 1 }]] },
      orders: { groups: [[{ column: 'tenant_id', op: '=', value: 1 }]] },
      line_item: { groups: [[{ column: 'tenant_id', op: '=', value: 1 }]] },
    });
    await runChecks(scoped as unknown as WriteTransaction, false);

    // Finding #13: hour and ISO weekday buckets (Monday=1 .. Sunday=7)
    const weekdayCte = await adapter.cte({
      with: [],
      query: {
        from: 'orders',
        by: [{ column: 'created_at', bucket: 'weekday', name: 'dow' }],
        measures: [{ fn: 'count', name: 'n' }],
        orderBy: [{ column: 'dow', direction: 'asc' }],
      },
    });
    // 2026-01-05 Mon(1), 2026-01-06 Tue(2), 2026-01-07 Wed(3), 2026-01-11 Sun(7)
    assert.deepEqual(
      weekdayCte.rows.map((r) => r.dow),
      [1, 2, 3, 7],
    );

    const hourCte = await adapter.cte({
      with: [],
      query: {
        from: 'orders',
        by: [{ column: 'created_at', bucket: 'hour', name: 'hr' }],
        measures: [{ fn: 'count', name: 'n' }],
        orderBy: [{ column: 'hr', direction: 'asc' }],
      },
    });
    assert.deepEqual(
      hourCte.rows.map((r) => r.hr),
      ['2026-01-05 09', '2026-01-06 10', '2026-01-07 09', '2026-01-11 14'],
    );

    // Postgres SQL uses ISODOW for weekday and TO_CHAR(DATE_TRUNC('hour', ...)) for hour
    const pgWeekday = compileCte(
      schema,
      {
        with: [],
        query: { from: 'orders', by: [{ column: 'created_at', bucket: 'weekday', name: 'dow' }], measures: [{ fn: 'count', name: 'n' }] },
      },
      POSTGRES_STYLE,
    );
    assert.match(pgWeekday.text, /EXTRACT\(ISODOW FROM/);
    const pgHour = compileCte(
      schema,
      {
        with: [],
        query: { from: 'orders', by: [{ column: 'created_at', bucket: 'hour', name: 'hr' }], measures: [{ fn: 'count', name: 'n' }] },
      },
      POSTGRES_STYLE,
    );
    assert.match(pgHour.text, /DATE_TRUNC\('hour'/);

    // Verify cteTables, remapCteTables, and cteReadReferences track any/within/computed
    const cteReq = {
      with: [],
      query: {
        from: 'orders',
        filter: {
          groups: [
            [
              {
                column: 'customer_id',
                op: 'in' as const,
                within: { table: 'customer', filter: { groups: [[{ column: 'vip', op: '=' as const, value: 1 }]] } },
              },
              {
                column: '',
                op: 'isNotNull' as const,
                any: { via: 'line_item.order_id', filter: { groups: [[{ column: 'qty', op: '>' as const, value: 2 }]] } },
              },
              { column: 'is_high', op: '=' as const, value: true },
            ],
          ],
          computed: { is_high: { type: 'boolean' as const, expr: isHigh } },
        },
        select: [{ column: 'id', alias: 'id' }],
      },
    };
    assert.deepEqual(cteTables(cteReq).sort(), ['customer', 'line_item', 'orders']);
    const remapped = remapCteTables(cteReq, (name) => `public.${name}`);
    assert.equal(remapped.query.from, 'public.orders');
    assert.equal(remapped.query.filter!.groups[0][0].within!.table, 'public.customer');
    assert.equal(remapped.query.filter!.groups[0][1].any!.via, 'public.line_item.order_id');
    const refs = Object.fromEntries(cteReadReferences(cteReq, schema).map((r) => [r.table, r.columns.slice().sort()]));
    assert.deepEqual(refs.customer, ['id', 'vip']);
    assert.deepEqual(refs.line_item, ['order_id', 'qty']);
    assert.ok(refs.orders.includes('amount'));
    assert.ok(!refs.orders.includes('is_high'));
  });
});

describe('Finding #10: vocabulary.ts CHECK parser fixes', () => {
  test('stripCasts handles PG type casts without eating IN/AND/OR', () => {
    assert.deepEqual(checkVocabulary("status::text IN ('draft', 'open')", 'status'), ['draft', 'open']);
    assert.deepEqual(checkVocabulary("((status)::text IN ('draft', 'open'))", 'status'), ['draft', 'open']);
    assert.deepEqual(checkVocabulary("(status)::character varying(50) IN ('a', 'b')", 'status'), ['a', 'b']);
    assert.deepEqual(
      checkVocabulary("((status)::pg_catalog.text = ANY ((ARRAY['a'::character varying(20), 'b'::pg_catalog.text])::text[]))", 'status'),
      ['a', 'b'],
    );
    assert.equal(checkVocabulary("status::text = 'a' AND other = 1", 'status'), undefined);
    assert.equal(checkVocabulary("status::text = 'a' OR status = 'b'", 'status'), undefined);
  });

  test('literals skips tabs/newlines, supports quoted identifiers with spaces, and literal-first equality', () => {
    assert.deepEqual(checkVocabulary("status IN (\n\t'draft',\n\t'open',\r\n  'paid'\n)", 'status'), ['draft', 'open', 'paid']);
    assert.deepEqual(checkVocabulary(`"order status" IN ('open', 'closed')`, 'order status'), ['open', 'closed']);
    assert.deepEqual(checkVocabulary(`("order status")::text = 'only'::text`, 'order status'), ['only']);
    assert.deepEqual(checkVocabulary(`'only' = status`, 'status'), ['only']);
    assert.deepEqual(checkVocabulary(`('only'::text = (status)::text)`, 'status'), ['only']);
    assert.deepEqual(checkVocabulary(`'only' = "order status"`, 'order status'), ['only']);
  });
});

describe('Findings #11 & #15: migrateRepair version normalization and V0 baseline gap detection', () => {
  test('Finding #11: migrateRepair matches zero-padded version "001" against "1" in history', async (t) => {
    const dir = tempDir(t, 'mistri-migrate-repair-');
    const dbPath = join(dir, 'app.db');
    const migrations = join(dir, 'migrations');
    const target = { url: dbPath, schemas: ['main'], dir: migrations, table: 'schema_migrations' };

    // Apply V1__init.sql first
    const fs = await import('node:fs');
    fs.mkdirSync(migrations, { recursive: true });
    writeFileSync(join(migrations, 'V1__init.sql'), 'CREATE TABLE widget (id INTEGER PRIMARY KEY);\n');
    await migrateUp(target);

    // Rename file to zero-padded V001__init.sql with an edited comment (checksum change)
    fs.unlinkSync(join(migrations, 'V1__init.sql'));
    writeFileSync(join(migrations, 'V001__init.sql'), '-- edited\nCREATE TABLE widget (id INTEGER PRIMARY KEY);\n');

    const repaired = await migrateRepair(target);
    assert.ok(repaired.actions.some((a) => a.includes('V001__init.sql') && a.includes('checksum')));
    assert.ok(!repaired.actions.some((a) => a.includes('marked') && a.includes('deleted')));

    const after = await migrationStatus(target);
    assert.deepEqual(after.plan.problems, []);
  });

  test('Finding #15: version gap warning still triggers after migrateBaseline V0', async (t) => {
    const dir = tempDir(t, 'mistri-migrate-v0-gap-');
    const dbPath = join(dir, 'app.db');
    const migrations = join(dir, 'migrations');
    const fs = await import('node:fs');
    fs.mkdirSync(migrations, { recursive: true });
    const raw = new DatabaseSync(dbPath);
    raw.exec('CREATE TABLE existing (id INTEGER PRIMARY KEY);');
    raw.close();

    const target = { url: dbPath, schemas: ['main'], dir: migrations, table: 'schema_migrations' };
    await migrateBaseline(target);
    writeFileSync(join(migrations, 'V2__skip_v1.sql'), 'CREATE TABLE extra (id INTEGER PRIMARY KEY);\n');

    const status = await migrationStatus(target);
    assert.ok(status.plan.notes.some((n) => n.includes('V0 -> V2') && n.includes('skipping V1')));

    // Unit check: V1 directly after V0 baseline produces no gap note
    const rows: Parameters<typeof readRows>[0] = [
      {
        installed_rank: 1,
        version: '0',
        description: '<< Baseline >>',
        type: 'BASELINE',
        script: '<< Baseline >>',
        checksum: null,
        installed_by: 'test',
        installed_on: '2026-01-01',
        execution_time: 0,
        success: true,
      },
    ];
    const clean = planMigrations(
      [
        {
          kind: 'versioned',
          version: '1',
          description: 'init',
          script: 'V1__init.sql',
          path: '/tmp/V1__init.sql',
          sql: 'SELECT 1;',
          checksum: 1,
          transactional: true,
        },
      ],
      readRows(rows),
    );
    assert.deepEqual(clean.notes, []);
  });
});

describe('Finding #12: postgresValues precision guard and PinnedPostgresRead.execute numericColumns forwarding', () => {
  test('coercePgNumericValue preserves >15 sig fig decimals as strings and normalizes -0 to 0', () => {
    assert.equal(coercePgNumericValue('123.4500'), 123.45);
    assert.equal(coercePgNumericValue('123456789012345.00'), 123456789012345);
    assert.equal(coercePgNumericValue('0.000000000000000123456789012345'), 1.23456789012345e-16);

    // >15 significant digits preserved as string
    assert.equal(coercePgNumericValue('1234567890123456.78'), '1234567890123456.78');
    assert.equal(coercePgNumericValue('0.1234567890123456'), '0.1234567890123456');
    assert.equal(coercePgNumericValue('1.0000000000000001'), '1.0000000000000001');
    // Overflow & underflow preserved as string
    assert.equal(coercePgNumericValue('1e309'), '1e309');
    assert.equal(coercePgNumericValue('1e-400'), '1e-400');

    // -0 normalized to +0
    assert.ok(Object.is(coercePgNumericValue(-0), 0));
    assert.ok(Object.is(coercePgNumericValue('-0'), 0));
    assert.ok(Object.is(coercePgNumericValue('-0.00'), 0));
    assert.ok(Object.is(coercePgNumericValue('-0e5'), 0));
  });

  test('PinnedPostgresRead.execute forwards hint.numericColumns on both fast and transaction paths', async () => {
    const schema: DatabaseSchema = {
      label: 'test',
      dialect: 'postgres',
      readAt: '',
      tables: [
        {
          id: 'public.item',
          schema: 'public',
          name: 'item',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'total', type: 'numeric', nullable: true, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const factsRow = {
      schema: 'public',
      name: 'item',
      oid: '16384',
      kind: 'r',
      persistence: 'p',
      partition: false,
      rls: false,
      force: false,
      inheritance: false,
      rules: false,
      policies: false,
      columns: [
        {
          name: 'id',
          number: 1,
          typeOid: '23',
          type: 'int4',
          typeSchema: 'pg_catalog',
          typeKind: 'b',
          modifier: -1,
          notnull: true,
          dropped: false,
          generated: '',
          identity: '',
          collation: '0',
        },
      ],
      primary: [{ oid: '16385', index: '16386', keys: [1], valid: true, ready: true, deferrable: false }],
      fkeys: [],
    };
    const seenHints: Array<{ path: string; hint: unknown }> = [];
    const owner = await createPinnedPostgresReadOwner(
      async (run) =>
        run({
          client: {
            query: async (sql: string) => {
              if (sql.includes('AS fp')) return { rows: [{ schema: 'public', name: 'item', fp: 'fp1' }] };
              if (sql.includes('pg_attribute')) return { rows: [factsRow] };
              return { rows: [] };
            },
          } as never,
          describe: async () => schema,
          assertCurrent: () => {},
          execute: async (_stmt, hint) => {
            seenHints.push({ path: 'tx', hint });
            return { columns: ['id', 'total'], rows: [{ id: 1, total: 42 }], ms: 1, sql: { text: '', params: [] } };
          },
        }),
      [{ schema: 'public', name: 'item' }],
      () => {},
      async (run) =>
        run(
          async (_stmt, hint) => {
            seenHints.push({ path: 'fast', hint });
            return { columns: ['id', 'total'], rows: [{ id: 1, total: 42 }], ms: 1, sql: { text: '', params: [] } };
          },
          () => {},
        ),
    );

    // Fast path (singleStatement: true)
    await owner.withSnapshot(
      async (read) => {
        await read.execute({ text: 'SELECT id, total FROM public.item', params: [] }, { numericColumns: ['total'] });
      },
      { singleStatement: true },
    );
    // Transaction path (singleStatement: false)
    await owner.withSnapshot(
      async (read) => {
        await read.execute({ text: 'SELECT id, total FROM public.item', params: [] }, { numericColumns: ['total'], binary: true });
      },
      { singleStatement: false },
    );

    assert.equal(seenHints.length, 2);
    assert.deepEqual(seenHints[0], { path: 'fast', hint: { numericColumns: ['total'] } });
    assert.deepEqual(seenHints[1], { path: 'tx', hint: { binary: true, numericColumns: ['total'] } });
    await owner.retire();
  });
});

describe('Finding #14: sqliteHandles quoting and SqliteAdapter.close() draining & independent handle closing', () => {
  test('transactionEpoch and storeEpoch properly quote table names containing double quotes', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const weirdTable = 'weird"meta';
      db.exec(`CREATE TABLE ${ANSI_STYLE.quote(weirdTable)} (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL);`);
      db.exec(`INSERT INTO ${ANSI_STYLE.quote(weirdTable)} VALUES (1, 7);`);
      const txEpoch = transactionEpoch(db, { table: weirdTable, version: 7 });
      assert.equal(txEpoch.journal, true);
      assert.ok(txEpoch.epoch);
      const stEpoch = storeEpoch(db, { table: weirdTable, version: 7 });
      assert.ok(stEpoch);
    } finally {
      db.close();
    }
  });

  test('SqliteAdapter.close() drains in-flight write before closing handles and closes writeDb even if db.close() throws', async (t) => {
    const dir = tempDir(t, 'mistri-sqlite-close-');
    const dbPath = join(dir, 'app.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');
    raw.close();

    const adapter = new SqliteAdapter(dbPath);
    let releaseTx!: () => void;
    let enteredTx!: () => void;
    const inTx = new Promise<void>((resolve) => {
      enteredTx = resolve;
    });
    const holdTx = new Promise<void>((resolve) => {
      releaseTx = resolve;
    });

    const events: string[] = [];
    const writePromise = adapter.transaction(async (tx) => {
      enteredTx();
      await tx.insert({ table: 'item', values: { id: 1, name: 'drained' } });
      await holdTx;
      events.push('tx-committed');
    });

    await inTx;
    const closePromise = adapter.close().then(() => {
      events.push('closed');
    });
    // Yield microtasks: close() must wait for the in-flight write to finish.
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(events, []);

    releaseTx();
    await Promise.all([writePromise, closePromise]);
    assert.deepEqual(events, ['tx-committed', 'closed']);

    const check = new DatabaseSync(dbPath);
    try {
      const rows = (check.prepare('SELECT id, name FROM item').all() as Array<{ id: number; name: string }>).map((r) => ({ ...r }));
      assert.deepEqual(rows, [{ id: 1, name: 'drained' }]);
    } finally {
      check.close();
    }

    // Verify independent try/finally: even if db.close() throws, writeDb.close() still runs.
    const adapter2 = new SqliteAdapter(dbPath);
    await adapter2.insert({ table: 'item', values: { id: 2, name: 'second' } });
    const internal = adapter2 as unknown as { db: { close: () => void }; writeDb: { close: () => void } | null };
    const origDbClose = internal.db.close.bind(internal.db);
    const origWriteClose = internal.writeDb!.close.bind(internal.writeDb!);
    let writeClosed = false;
    internal.db.close = () => {
      origDbClose();
      throw new Error('simulated db close failure');
    };
    internal.writeDb!.close = () => {
      writeClosed = true;
      origWriteClose();
    };
    await assert.rejects(adapter2.close(), /simulated db close failure/);
    assert.equal(writeClosed, true);
  });
});
