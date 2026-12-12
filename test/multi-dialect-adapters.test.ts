/**
 * Cross-dialect conformance, pluggable adapter registry, built-in MySQL/MariaDB,
 * live DuckDB/Parquet, SQL Server, and ClickHouse adapter tests.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  ANSI_STYLE,
  CLICKHOUSE_STYLE,
  DUCKDB_STYLE,
  MSSQL_STYLE,
  MYSQL_STYLE,
  Refusal,
  TransactionOutcomeUnknown,
  WriteConflict,
  buildWhere,
  refuseStacked,
} from '@mistriwork/engine/adapters/adapter.js';
import { connectAsync } from '@mistriwork/engine/adapters/connectAsync.js';
import { databaseOf, heldConnections } from '@mistriwork/engine/adapters/connectionBudget.js';
import { MysqlAdapter } from '@mistriwork/engine/adapters/mysql.js';
import {
  MysqlPoolManager,
  detectMysqlFlavor,
  sessionTimeoutSql,
  type MysqlClient,
  type MysqlPool,
} from '@mistriwork/engine/adapters/mysqlPool.js';
import { withAdmission } from '@mistriwork/engine/adapters/poolAdmission.js';
import { PoolBusy } from '@mistriwork/engine/adapters/poolMetrics.js';
import { ManagedLane } from '@mistriwork/engine/adapters/poolRuntime.js';
import { registerAdapter, registeredAdapters, styleForDialect } from '@mistriwork/engine/adapters/registry.js';
import { lagTolerantReads } from '@mistriwork/engine/adapters/replicas.js';
import { reservedInText } from '@mistriwork/engine/adapters/reservedSql.js';
import { watchSocketSilence } from '@mistriwork/engine/adapters/socketSilence.js';
import { SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { withCancellation } from '@mistriwork/engine/adapters/statementControl.js';
import { observeStatement } from '@mistriwork/engine/adapters/telemetry/drivers.js';
import { addSink, inSpan, type SpanRecord } from '@mistriwork/engine/adapters/telemetry/trace.js';
import { poolOf, replicaEngine } from '../packages/engine/src/server/poolConfig.js';
import { compileBreakdown } from '@mistriwork/engine/shared/breakdown.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { compileView } from '@mistriwork/engine/shared/view.js';
import { mysqlEnumVocabulary } from '@mistriwork/engine/shared/vocabulary.js';
import { DuckdbAdapter } from '@mistriwork/engine/adapters/duckdb.js';
import { MssqlAdapter, mssqlValueSafe, parseMssqlUrl } from '@mistriwork/engine/adapters/mssql.js';
import {
  ClickhouseAdapter,
  bindClickhouseParams,
  clickhouseEnumVocabulary,
  parseClickhouseUrl,
} from '@mistriwork/engine/adapters/clickhouse.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('core adapter extensibility & shared dialect SQL conformance', () => {
  test('styleForDialect returns dialect-specific styles and honors registered custom providers', async () => {
    assert.equal(styleForDialect('sqlite'), ANSI_STYLE);
    assert.equal(styleForDialect('mysql'), MYSQL_STYLE);
    assert.equal(styleForDialect('duckdb'), DUCKDB_STYLE);
    assert.equal(styleForDialect('mssql'), MSSQL_STYLE);
    assert.equal(styleForDialect('clickhouse'), CLICKHOUSE_STYLE);

    const customStyle = { ...ANSI_STYLE };
    const unregister = registerAdapter({
      id: 'custom-test-provider',
      dialect: 'sqlite',
      style: customStyle,
      matches: (target) => target.startsWith('custom://'),
      connect: () => {
        throw new Error('not called');
      },
    });
    try {
      assert.equal(
        registeredAdapters().some((p) => p.id === 'custom-test-provider'),
        true,
      );
      assert.equal(styleForDialect('sqlite'), customStyle);
    } finally {
      unregister();
    }
    assert.equal(styleForDialect('sqlite'), ANSI_STYLE);

    /* Built-in lazy dispatch via connectAsync without separate adapter packages. */
    const duck = await connectAsync('duckdb::memory:');
    const mssql = await connectAsync('mssql://sa:pw@localhost/app');
    const ch = await connectAsync('clickhouse://localhost:8123/analytics');
    try {
      assert.equal(duck.dialect, 'duckdb');
      assert.equal(mssql.dialect, 'mssql');
      assert.equal(ch.dialect, 'clickhouse');
    } finally {
      await duck.close();
      await mssql.close();
      await ch.close();
    }
  });

  test('buildWhere compiles case-insensitive patterns cleanly for MySQL, DuckDB, MSSQL, and ClickHouse', () => {
    const filter = { groups: [[{ column: 'name', op: 'contains' as const, value: '50% Off' }]] };

    const mysqlWhere = buildWhere(filter, MYSQL_STYLE);
    assert.equal(mysqlWhere.text, " WHERE LOWER(`name`) LIKE LOWER(?) ESCAPE '#'");
    assert.deepEqual(mysqlWhere.params, ['%50#% Off%']);

    const duckdbWhere = buildWhere(filter, DUCKDB_STYLE);
    assert.equal(duckdbWhere.text, ' WHERE "name" ILIKE $1 ESCAPE \'#\'');
    assert.deepEqual(duckdbWhere.params, ['%50#% Off%']);

    const mssqlWhere = buildWhere(filter, MSSQL_STYLE);
    assert.equal(mssqlWhere.text, " WHERE LOWER([name]) LIKE LOWER(@p1) ESCAPE '#'");
    assert.deepEqual(mssqlWhere.params, ['%50#% Off%']);

    const chWhere = buildWhere(filter, CLICKHOUSE_STYLE);
    assert.equal(chWhere.text, " WHERE `name` ILIKE ? ESCAPE '#'");
    assert.deepEqual(chWhere.params, ['%50#% Off%']);
  });

  test('refuseStacked and reservedInText respect MySQL # comments, backslash escapes, reserved schemas, and MSSQL brackets', () => {
    assert.equal(refuseStacked("SELECT 'a\\'; DROP TABLE x;' AS s # comment; ignored", 'mysql'), null);
    assert.ok(refuseStacked('SELECT 1; DROP TABLE users', 'mysql'));
    assert.equal(refuseStacked('SELECT [a;b] FROM [orders];', 'mssql'), null);
    assert.ok(refuseStacked('SELECT 1; DELETE FROM [orders]', 'mssql'));

    assert.ok(reservedInText('SELECT * FROM mysql.user', 'mysql'));
    assert.ok(reservedInText('SELECT * FROM performance_schema.events_statements_current', 'mysql'));
    assert.ok(reservedInText('SELECT * FROM __mistri_sessions', 'mysql'));
    assert.ok(reservedInText('SELECT * FROM mistri.command', 'mysql'));
    assert.equal(reservedInText('SELECT * FROM orders', 'mysql'), null);
    assert.ok(reservedInText('SELECT * FROM [__mistri_sessions]', 'mssql'));
  });

  test('mysqlEnumVocabulary parses ENUM and SET definitions including escaped quotes', () => {
    assert.deepEqual(mysqlEnumVocabulary("enum('open','paid','it''s','can\\'t')"), ['open', 'paid', "it's", "can't"]);
    assert.deepEqual(mysqlEnumVocabulary("set('read','write')"), ['read', 'write']);
    assert.equal(mysqlEnumVocabulary('varchar(64)'), undefined);
  });

  test('compileView and compileBreakdown emit valid MSSQL OFFSET…FETCH NEXT paging with identical parameter order', () => {
    const schema: DatabaseSchema = {
      label: 'sales',
      dialect: 'mssql',
      readAt: new Date().toISOString(),
      foreignKeys: [],
      tables: [
        {
          id: 'orders',
          name: 'orders',
          schema: 'dbo',
          isView: false,
          columns: [
            { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
            { name: 'status', type: 'nvarchar', nullable: false, primaryKey: false },
            { name: 'total', type: 'decimal', nullable: false, primaryKey: false },
          ],
        },
      ],
    };
    const view = compileView(
      schema,
      { id: 'v', name: 'v', base: 'orders', columns: [{ path: 'id' }, { path: 'status' }], limit: 25 },
      MSSQL_STYLE,
      10,
    );
    assert.match(view.text, /ORDER BY \(SELECT NULL\)\n OFFSET @p2 ROWS FETCH NEXT @p1 ROWS ONLY$/);
    assert.deepEqual(view.params.slice(-2), [25, 10]);

    const bd = compileBreakdown(
      schema,
      { base: 'orders', by: [{ path: 'status' }], measures: [{ fn: 'count' }], limit: 15 },
      MSSQL_STYLE,
      5,
    );
    assert.match(bd.text, /ORDER BY \(SELECT NULL\)\n OFFSET @p2 ROWS FETCH NEXT @p1 ROWS ONLY$/);
    assert.deepEqual(bd.params.slice(-2), [15, 5]);
  });
});

describe('MySQL 8 / MariaDB built-in adapter', () => {
  function createMockMysql() {
    const log: Array<{ role: 'read' | 'write'; sql: string; params?: readonly unknown[] }> = [];
    const seenDriverOpts: Array<{ role: 'read' | 'write'; opts: Record<string, unknown> }> = [];
    let killedThreadId: number | null = null;
    let commitShouldFail = false;

    const rows = new Map<string, Record<string, unknown>>([
      ['9007199254740993', { id: '9007199254740993', customer_id: '1', status: 'open', amount: 100 }],
      ['9007199254740994', { id: '9007199254740994', customer_id: '1', status: 'paid', amount: 250 }],
    ]);
    let nextInsertId = 9007199254740995n;
    let inTx = false;
    let txSnapshot: Map<string, Record<string, unknown>> | null = null;

    const makeClient = (role: 'read' | 'write', threadId: number): MysqlClient => ({
      threadId,
      async query(sql: string, params?: readonly unknown[]) {
        log.push({ role, sql, params });
        const trimmed = sql.trim();

        if (/^KILL QUERY (\d+)/i.test(trimmed)) {
          killedThreadId = Number(/^KILL QUERY (\d+)/i.exec(trimmed)![1]);
          return { rows: [], fields: [] };
        }
        if (/^SELECT VERSION\(\)/i.test(trimmed)) {
          return { rows: [{ v: '8.0.36' }], fields: [{ name: 'v' }] };
        }
        if (/^SET SESSION/i.test(trimmed)) return { rows: [], fields: [] };
        if (/^START TRANSACTION/i.test(trimmed)) {
          if (role === 'write') {
            inTx = true;
            txSnapshot = new Map([...rows.entries()].map(([k, v]) => [k, { ...v }]));
          }
          return { rows: [], fields: [] };
        }
        if (/^COMMIT$/i.test(trimmed)) {
          if (commitShouldFail) throw new Error('lost connection during commit');
          inTx = false;
          txSnapshot = null;
          return { rows: [], fields: [] };
        }
        if (/^ROLLBACK$/i.test(trimmed)) {
          if (inTx && txSnapshot) {
            rows.clear();
            for (const [k, v] of txSnapshot.entries()) rows.set(k, v);
          }
          inTx = false;
          txSnapshot = null;
          return { rows: [], fields: [] };
        }
        if (/FROM information_schema\.TABLES/i.test(trimmed)) {
          if (/TABLE_NAME = \?/i.test(trimmed)) {
            const name = String(params?.[1] ?? '');
            if (name === 'orders') return { rows: [{ table_type: 'BASE TABLE', approx_rows: 2 }], fields: [] };
            if (name === 'customers') return { rows: [{ table_type: 'BASE TABLE', approx_rows: 1 }], fields: [] };
            if (name === 'active_orders') return { rows: [{ table_type: 'VIEW', approx_rows: null }], fields: [] };
            return { rows: [], fields: [] };
          }
          return {
            rows: [
              { table_schema: 'shop', table_name: 'customers', table_type: 'BASE TABLE', table_rows: 1, table_comment: '' },
              { table_schema: 'shop', table_name: 'orders', table_type: 'BASE TABLE', table_rows: 2, table_comment: 'Customer orders' },
              { table_schema: 'shop', table_name: 'active_orders', table_type: 'VIEW', table_rows: null, table_comment: '' },
            ],
            fields: [],
          };
        }
        if (/FROM information_schema\.COLUMNS/i.test(trimmed)) {
          const allCols = [
            {
              table_schema: 'shop',
              table_name: 'customers',
              column_name: 'id',
              ordinal_position: 1,
              column_type: 'bigint',
              data_type: 'bigint',
              is_nullable: 'NO',
              column_default: null,
              extra: 'auto_increment',
              numeric_scale: null,
              character_maximum_length: null,
              column_comment: '',
            },
            {
              table_schema: 'shop',
              table_name: 'orders',
              column_name: 'id',
              ordinal_position: 1,
              column_type: 'bigint',
              data_type: 'bigint',
              is_nullable: 'NO',
              column_default: null,
              extra: 'auto_increment',
              numeric_scale: null,
              character_maximum_length: null,
              column_comment: '',
            },
            {
              table_schema: 'shop',
              table_name: 'orders',
              column_name: 'customer_id',
              ordinal_position: 2,
              column_type: 'bigint',
              data_type: 'bigint',
              is_nullable: 'NO',
              column_default: null,
              extra: '',
              numeric_scale: null,
              character_maximum_length: null,
              column_comment: '',
            },
            {
              table_schema: 'shop',
              table_name: 'orders',
              column_name: 'status',
              ordinal_position: 3,
              column_type: "enum('open','paid','void')",
              data_type: 'enum',
              is_nullable: 'NO',
              column_default: 'open',
              extra: '',
              numeric_scale: null,
              character_maximum_length: 4,
              column_comment: '',
            },
            {
              table_schema: 'shop',
              table_name: 'orders',
              column_name: 'amount',
              ordinal_position: 4,
              column_type: 'int',
              data_type: 'int',
              is_nullable: 'NO',
              column_default: '0',
              extra: '',
              numeric_scale: null,
              character_maximum_length: null,
              column_comment: '',
            },
            {
              table_schema: 'shop',
              table_name: 'orders',
              column_name: 'doubled',
              ordinal_position: 5,
              column_type: 'int',
              data_type: 'int',
              is_nullable: 'YES',
              column_default: null,
              extra: 'VIRTUAL GENERATED',
              numeric_scale: null,
              character_maximum_length: null,
              column_comment: '',
            },
            {
              table_schema: 'shop',
              table_name: 'active_orders',
              column_name: 'id',
              ordinal_position: 1,
              column_type: 'bigint',
              data_type: 'bigint',
              is_nullable: 'NO',
              column_default: null,
              extra: '',
              numeric_scale: null,
              character_maximum_length: null,
              column_comment: '',
            },
          ];
          const tableFilter = /TABLE_NAME = \?/i.test(trimmed) ? String(params?.[1] ?? '') : undefined;
          return {
            rows: tableFilter ? allCols.filter((c) => c.table_name === tableFilter) : allCols,
            fields: [],
          };
        }
        if (/FROM information_schema\.KEY_COLUMN_USAGE/i.test(trimmed) && /PRIMARY/i.test(trimmed)) {
          const allPks = [
            { table_schema: 'shop', table_name: 'customers', column_name: 'id', ordinal_position: 1 },
            { table_schema: 'shop', table_name: 'orders', column_name: 'id', ordinal_position: 1 },
          ];
          const tableFilter = /TABLE_NAME = \?/i.test(trimmed) ? String(params?.[1] ?? '') : undefined;
          return { rows: tableFilter ? allPks.filter((c) => c.table_name === tableFilter) : allPks, fields: [] };
        }
        if (/FROM information_schema\.KEY_COLUMN_USAGE/i.test(trimmed) && /REFERENTIAL_CONSTRAINTS/i.test(trimmed)) {
          return {
            rows: [
              {
                constraint_schema: 'shop',
                constraint_name: 'fk_orders_customer',
                table_name: 'orders',
                column_name: 'customer_id',
                ordinal_position: 1,
                referenced_table_schema: 'shop',
                referenced_table_name: 'customers',
                referenced_column_name: 'id',
                delete_rule: 'CASCADE',
              },
            ],
            fields: [],
          };
        }
        if (/FROM information_schema\.STATISTICS/i.test(trimmed)) {
          return {
            rows: [
              { table_schema: 'shop', table_name: 'orders', index_name: 'PRIMARY', non_unique: 0, seq_in_index: 1, column_name: 'id' },
              {
                table_schema: 'shop',
                table_name: 'orders',
                index_name: 'idx_customer',
                non_unique: 1,
                seq_in_index: 1,
                column_name: 'customer_id',
              },
            ],
            fields: [],
          };
        }
        if (/FROM information_schema\.TABLE_CONSTRAINTS/i.test(trimmed)) {
          return { rows: [], fields: [] };
        }
        if (/^SHOW CREATE TABLE/i.test(trimmed)) {
          return { rows: [{ Table: 'orders', 'Create Table': 'CREATE TABLE `orders` (`id` bigint PRIMARY KEY)' }], fields: [] };
        }
        if (/^SELECT COUNT\(\*\) AS n FROM `shop`\.`orders`/i.test(trimmed)) {
          if (params?.length === 1) {
            return { rows: [{ n: rows.has(String(params[0])) ? '1' : '0' }], fields: [{ name: 'n' }] };
          }
          return { rows: [{ n: String(rows.size) }], fields: [{ name: 'n' }] };
        }
        if (/^SELECT \* FROM `shop`\.`orders` WHERE `id` = \? LIMIT 1$/i.test(trimmed)) {
          const found = rows.get(String(params?.[0]));
          return { rows: found ? [{ ...found }] : [], fields: [] };
        }
        if (/^SELECT `id` FROM `shop`\.`orders` WHERE `id` = \? FOR UPDATE$/i.test(trimmed)) {
          const found = rows.get(String(params?.[0]));
          return { rows: found ? [{ id: found.id }] : [], fields: [{ name: 'id' }] };
        }
        if (/^SELECT .* FROM `shop`\.`orders`/i.test(trimmed)) {
          return {
            rows: [...rows.values()].map((r) => ({ ...r })),
            fields: [{ name: 'id' }, { name: 'customer_id' }, { name: 'status' }, { name: 'amount' }],
          };
        }
        if (/^INSERT INTO `shop`\.`orders`/i.test(trimmed)) {
          const id = String(nextInsertId);
          nextInsertId += 1n;
          rows.set(id, {
            id,
            customer_id: String(params?.[0] ?? '1'),
            status: String(params?.[1] ?? 'open'),
            amount: Number(params?.[2] ?? 0),
          });
          return { rows: [], fields: [], affectedRows: 1, insertId: id };
        }
        if (/^UPDATE `shop`\.`orders` SET/i.test(trimmed)) {
          const key = String(params?.[trimmed.includes('COALESCE') && trimmed.includes('`status`') ? 2 : 1]);
          const target = rows.get(key);
          if (!target) return { rows: [], fields: [], affectedRows: 0 };
          // Handle optimistic expected guard on status.
          if (/COLLATE utf8mb4_bin = \?/i.test(trimmed)) {
            const expectedStatus = String(params?.at(-1));
            if (target.status !== expectedStatus) return { rows: [], fields: [], affectedRows: 0 };
          }
          if (trimmed.includes('`status` = ?')) target.status = String(params?.[0]);
          if (trimmed.includes('COALESCE(`amount`, 0) + ?')) {
            const deltaIdx = trimmed.includes('`status` = ?') ? 1 : 0;
            target.amount = Number(target.amount) + Number(params?.[deltaIdx]);
          }
          return { rows: [], fields: [], affectedRows: 1 };
        }
        if (/^DELETE FROM `shop`\.`orders`/i.test(trimmed)) {
          const key = String(params?.[0]);
          const existed = rows.delete(key);
          return { rows: [], fields: [], affectedRows: existed ? 1 : 0 };
        }
        return { rows: [], fields: [] };
      },
      async queryRowsAsArray(sql: string) {
        log.push({ role, sql });
        if (/^EXPLAIN FORMAT=JSON/i.test(sql.trim())) {
          return {
            rows: [[JSON.stringify({ query_block: { select_id: 1, table: { table_name: 'orders' } } })]],
            fields: [{ name: 'EXPLAIN' }],
          };
        }
        if (/SLEEP/i.test(sql)) {
          await new Promise((r) => setTimeout(r, 80));
        }
        return {
          rows: [['9007199254740993', '9007199254740993']],
          fields: [{ name: 'id' }, { name: 'id' }],
        };
      },
      release() {},
    });

    const poolManager = new MysqlPoolManager('mysql://user:secret@localhost:3306/shop', {
      createPool: async (role, opts): Promise<MysqlPool> => {
        seenDriverOpts.push({ role, opts: opts as unknown as Record<string, unknown> });
        let tid = role === 'read' ? 100 : 200;
        return {
          async getConnection() {
            tid += 1;
            return makeClient(role, tid);
          },
          async end() {},
        };
      },
    });

    const adapter = new MysqlAdapter('mysql://user:secret@localhost:3306/shop', 'shop', [], undefined, poolManager);
    return {
      adapter,
      log,
      seenDriverOpts,
      rows,
      getKilledThreadId: () => killedThreadId,
      setCommitFail: (v: boolean) => {
        commitShouldFail = v;
      },
    };
  }

  test('detectMysqlFlavor and sessionTimeoutSql handle MySQL 8 vs MariaDB', () => {
    assert.equal(detectMysqlFlavor('8.0.36'), 'mysql');
    assert.equal(detectMysqlFlavor('11.4.2-MariaDB'), 'mariadb');
    assert.equal(sessionTimeoutSql('mysql', 5000), 'SET SESSION MAX_EXECUTION_TIME = 5000');
    assert.equal(sessionTimeoutSql('mariadb', 5000), 'SET SESSION max_statement_time = 5');
  });

  test('connectAsync accepts mysql:// and mariadb:// URLs lazily', async () => {
    const adapter = await connectAsync('mariadb://user:pass@localhost:3306/app');
    assert.equal(adapter.dialect, 'mysql');
    assert.equal(adapter.dialectCapabilities?.().supportsExplainJson, true);
    assert.equal(adapter.dialectCapabilities?.().supportsWrites, true);
    await adapter.close();
  });

  test('introspect, query, 2^53 BigInt safety, runSql, explainSql, ddl, poolMetrics, and KILL QUERY', async () => {
    const { adapter, log, seenDriverOpts, getKilledThreadId } = createMockMysql();
    try {
      const schema = await adapter.introspect();
      assert.equal(schema.dialect, 'mysql');
      assert.equal(schema.tables.length, 3);
      assert.equal(schema.tables.find((t) => t.name === 'active_orders')?.isView, true);

      const orders = schema.tables.find((t) => t.name === 'orders')!;
      assert.equal(orders.fillsKey, true);
      assert.equal(orders.approxRows, 2);
      assert.deepEqual(orders.indexed, ['id', 'customer_id']);
      assert.deepEqual(orders.columns.find((c) => c.name === 'status')?.allowed, ['open', 'paid', 'void']);
      assert.equal(orders.columns.find((c) => c.name === 'doubled')?.writable, false);
      assert.deepEqual(orders.columns.find((c) => c.name === 'customer_id')?.references, { table: 'customers', column: 'id' });
      assert.equal(schema.foreignKeys[0]?.onDelete, 'cascade');

      // Driver pool options strictly enforce multipleStatements: false and bigNumberStrings: true.
      assert.equal(seenDriverOpts[0]?.opts.multipleStatements, false);
      assert.equal(seenDriverOpts[0]?.opts.supportBigNumbers, true);
      assert.equal(seenDriverOpts[0]?.opts.bigNumberStrings, true);
      // Read connection initialized READ ONLY + MAX_EXECUTION_TIME.
      assert.ok(log.some((entry) => entry.role === 'read' && entry.sql === 'SET SESSION TRANSACTION READ ONLY'));
      assert.ok(log.some((entry) => entry.role === 'read' && entry.sql.startsWith('SET SESSION MAX_EXECUTION_TIME')));

      // Query preserves > 2^53 BIGINT IDs as exact strings.
      const q = await adapter.query({ table: 'orders', limit: 10, offset: 0 });
      assert.equal(q.rows[0]?.id, '9007199254740993');

      // runSql wraps, dedupes duplicate columns, and runs inside START TRANSACTION READ ONLY.
      const raw = await adapter.runSql({ text: 'SELECT id, id FROM orders', limit: 10, refuseReserved: true });
      assert.deepEqual(raw.columns, ['id', 'id_2']);
      assert.equal(raw.rows[0]?.[0], '9007199254740993');
      assert.equal(raw.bounded, true);
      assert.ok(log.some((e) => e.sql === 'START TRANSACTION READ ONLY'));

      // explainSql returns EXPLAIN FORMAT=JSON output.
      const plan = await adapter.explainSql({ text: 'SELECT * FROM orders' });
      assert.match(plan.plan.join('\n'), /"query_block"/);

      // ddl returns SHOW CREATE TABLE.
      const ddl = await adapter.ddl('orders');
      assert.match(ddl ?? '', /CREATE TABLE/);

      // poolStats and poolMetrics agree; write pool has not opened during reads.
      assert.equal(adapter.poolStats().length, 1);
      assert.equal(adapter.poolMetrics().length, 1);
      assert.equal(adapter.poolMetrics()[0]?.role, 'read');

      // Cancellation issues KILL QUERY <threadId>.
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 15);
      await assert.rejects(() => withCancellation(ac.signal, () => adapter.runSql({ text: 'SELECT SLEEP(5)', limit: 1 })), /cancelled/i);
      assert.ok((getKilledThreadId() ?? 0) > 100);
    } finally {
      await adapter.close();
    }
  });

  test('writes, expected optimistic guard, atomic { add }, transactions, rollback, and TransactionOutcomeUnknown', async () => {
    const { adapter, rows, log, setCommitFail } = createMockMysql();
    try {
      await adapter.introspect();

      // Insert + auto_increment key readback.
      const inserted = await adapter.insert({ table: 'orders', values: { customer_id: '1', status: 'open', amount: 50 } });
      assert.equal(inserted.key.id, '9007199254740995');
      assert.equal(inserted.row?.amount, 50);
      assert.equal(adapter.poolMetrics().length, 2); // write pool lazily opened

      // Atomic { add } + optimistic expected guard succeeds when expected matches.
      const updated = await adapter.update({
        table: 'orders',
        key: { id: '9007199254740993' },
        values: { status: 'paid', amount: { add: 25 } },
        expected: { status: 'open' },
      });
      assert.equal(updated.affected, 1);
      assert.equal(updated.applied.amount, 125);

      // Stale expected throws WriteConflict.
      await assert.rejects(
        () =>
          adapter.update({
            table: 'orders',
            key: { id: '9007199254740993' },
            values: { status: 'void' },
            expected: { status: 'open' },
          }),
        WriteConflict,
      );

      // Transaction with lockRecord + dry-run rollback restores state cleanly.
      const beforeSize = rows.size;
      await assert.rejects(
        () =>
          adapter.transaction(async (tx) => {
            await tx.lockRecord!({ table: 'orders', key: { id: '9007199254740993' } });
            await tx.insertMany!([
              { table: 'orders', values: { customer_id: '1', status: 'open', amount: 10 } },
              { table: 'orders', values: { customer_id: '1', status: 'paid', amount: 20 } },
            ]);
            throw new Error('DryRunRollback');
          }),
        /DryRunRollback/,
      );
      assert.equal(rows.size, beforeSize);
      assert.ok(log.some((e) => e.role === 'write' && e.sql.includes('FOR UPDATE')));

      // Failed commit throws TransactionOutcomeUnknown.
      setCommitFail(true);
      await assert.rejects(
        () =>
          adapter.transaction(async (tx) => {
            await tx.remove({ table: 'orders', key: { id: '9007199254740995' } });
          }),
        TransactionOutcomeUnknown,
      );
    } finally {
      await adapter.close();
    }
  });
});

interface OptionalDuckdbModule {
  DuckDBInstance: {
    create(path?: string): Promise<{
      connect(): Promise<{ run(sql: string): Promise<unknown>; closeSync(): void }>;
      closeSync(): void;
    }>;
  };
}

async function loadOptionalDuckdb(): Promise<OptionalDuckdbModule | null> {
  try {
    const pkg = '@duckdb/node-api';
    return (await import(pkg)) as OptionalDuckdbModule;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

describe('built-in DuckDB / Parquet adapter (DuckDB + Parquet + period bucketing parity)', () => {
  test('opens .duckdb read-only, preserves 2^53 BigInt/HUGEINT/DECIMAL, matches SQLite period labels byte-for-byte, and runs SUMMARIZE + EXPLAIN JSON', async (t) => {
    const duckdbMod = await loadOptionalDuckdb();
    if (!duckdbMod) {
      t.skip('optional peer @duckdb/node-api is not installed');
      return;
    }
    const dir = makeTempDir('mistri-duckdb-');
    const duckdbPath = join(dir, 'analytics.duckdb');
    const sqlitePath = join(dir, 'parity.sqlite');

    // Seed a real .duckdb database via @duckdb/node-api, then close it before opening READ_ONLY via DuckdbAdapter.
    const { DuckDBInstance } = duckdbMod;
    const seedInst = await DuckDBInstance.create(duckdbPath);
    const seedConn = await seedInst.connect();
    await seedConn.run(`
      CREATE TABLE customers (
        id BIGINT PRIMARY KEY,
        name VARCHAR NOT NULL
      );
      CREATE TABLE events (
        id BIGINT PRIMARY KEY,
        huge_id HUGEINT,
        customer_id BIGINT REFERENCES customers(id),
        amount DECIMAL(18, 4),
        occurred_at TIMESTAMP
      );
      CREATE VIEW recent_events AS SELECT id, customer_id, amount FROM events;
      INSERT INTO customers VALUES (1, 'Acme'), (2, 'Globex');
      INSERT INTO events VALUES
        (9007199254740993, 123456789012345678901234567890, 1, 1234.5678, TIMESTAMP '2026-03-15 14:30:00'),
        (9007199254740994, 9007199254740999, 2, 99.0001, TIMESTAMP '2026-07-04 09:05:00');
    `);
    seedConn.closeSync();
    seedInst.closeSync();

    // Seed matching SQLite database to assert byte-for-byte period bucketing parity.
    const sq = new DatabaseSync(sqlitePath);
    sq.exec(`
      CREATE TABLE events (id TEXT PRIMARY KEY, occurred_at TIMESTAMP);
      INSERT INTO events VALUES
        ('9007199254740993', '2026-03-15 14:30:00'),
        ('9007199254740994', '2026-07-04 09:05:00');
    `);
    sq.close();

    // Connect via core connectAsync() lazy auto-discovery!
    const duck = await connectAsync(duckdbPath);
    const sqlite = new SqliteAdapter(sqlitePath);
    try {
      assert.equal(duck.dialect, 'duckdb');
      assert.equal(duck.dialectCapabilities?.().supportsExplainJson, true);
      assert.equal(duck.dialectCapabilities?.().supportsWrites, false);

      const schema = await duck.introspect();
      assert.equal(schema.dialect, 'duckdb');
      assert.ok(schema.tables.some((t) => t.name === 'customers' && !t.isView));
      assert.ok(schema.tables.some((t) => t.name === 'events' && !t.isView));
      assert.ok(schema.tables.some((t) => t.name === 'recent_events' && t.isView));
      assert.ok(schema.foreignKeys.some((fk) => fk.from.table === 'events' && fk.to.table === 'customers'));

      // Query & 2^53 precision safety for BIGINT, HUGEINT, DECIMAL.
      const res = await duck.query({ table: 'events', orderBy: [{ column: 'id', direction: 'asc' }], limit: 10, offset: 0 });
      assert.equal(res.rows[0]?.id, '9007199254740993');
      assert.equal(res.rows[0]?.huge_id, '123456789012345678901234567890');
      assert.equal(res.rows[0]?.amount, '1234.5678');

      // Period bucketing parity against SQLite for every DateUnit!
      for (const bucket of ['day', 'week', 'month', 'quarter', 'year', 'weekday', 'hour'] as const) {
        const duckBd = await duck.runBreakdown!({
          base: 'events',
          by: [{ path: 'occurred_at', bucket, alias: 'period' }],
          measures: [{ fn: 'count', alias: 'n' }],
          orderBy: [{ name: 'period', direction: 'asc' }],
          limit: 10,
        });
        const sqliteBd = await sqlite.runBreakdown!({
          base: 'events',
          by: [{ path: 'occurred_at', bucket, alias: 'period' }],
          measures: [{ fn: 'count', alias: 'n' }],
          orderBy: [{ name: 'period', direction: 'asc' }],
          limit: 10,
        });
        assert.deepEqual(
          duckBd.rows.map((r) => [r.period, Number(r.n)]),
          sqliteBd.rows.map((r) => [r.period, Number(r.n)]),
          `period bucket "${bucket}" mismatch between DuckDB and SQLite`,
        );
      }

      // SUMMARIZE profile & EXPLAIN (FORMAT JSON).
      const prof = await duck.profile!('events');
      assert.equal(prof.rows, 2);
      assert.ok(prof.columns.some((c) => c.column === 'amount'));
      const plan = await duck.explainSql!({ text: 'SELECT * FROM events WHERE customer_id = 1' });
      assert.match(plan.plan.join('\n'), /"children"|"name"/);

      // Read-only enforcement refuses writes.
      await assert.rejects(() => duck.runSql!({ text: 'DELETE FROM events', limit: 10 }), Refusal);
      await assert.rejects(() => duck.runSql!({ text: 'SELECT 1', limit: 10, write: true }), Refusal);
    } finally {
      await duck.close();
      await sqlite.close();
    }
  });

  test('mounts a directory of .parquet files as virtual views and infers <parent>_id virtual foreign keys', async (t) => {
    const duckdbMod = await loadOptionalDuckdb();
    if (!duckdbMod) {
      t.skip('optional peer @duckdb/node-api is not installed');
      return;
    }
    const dir = makeTempDir('mistri-parquet-');
    const customersPq = join(dir, 'customers.parquet');
    const ordersPq = join(dir, 'orders.parquet');

    const { DuckDBInstance } = duckdbMod;
    const inst = await DuckDBInstance.create(':memory:');
    const conn = await inst.connect();
    await conn.run(`
      COPY (SELECT 1::BIGINT AS id, 'Acme' AS name UNION ALL SELECT 2::BIGINT, 'Globex') TO '${customersPq}' (FORMAT PARQUET);
      COPY (SELECT 9007199254740993::BIGINT AS id, 1::BIGINT AS customer_id, 'open' AS status) TO '${ordersPq}' (FORMAT PARQUET);
    `);
    conn.closeSync();
    inst.closeSync();

    // Directory of parquet files auto-discovered via connectAsync()!
    const adapter = await connectAsync(dir);
    try {
      assert.equal(adapter.dialect, 'duckdb');
      const schema = await adapter.introspect();
      assert.deepEqual(schema.tables.map((t) => t.name).sort(), ['customers', 'orders']);
      const orders = schema.tables.find((t) => t.name === 'orders')!;
      assert.deepEqual(orders.columns.find((c) => c.name === 'customer_id')?.references, {
        table: 'customers',
        column: 'id',
      });
      assert.ok(schema.foreignKeys.some((fk) => fk.from.table === 'orders' && fk.to.table === 'customers' && fk.declared));

      // Cross-table view join over inferred Parquet FK works out of the box!
      const view = await adapter.runView!({
        id: 'orders_with_customer',
        name: 'Orders with customer',
        base: 'orders',
        columns: [{ path: 'id' }, { path: 'customer_id.name', alias: 'customer_name' }],
        limit: 10,
      });
      assert.equal(view.rows[0]?.id, '9007199254740993');
      assert.equal(view.rows[0]?.customer_name, 'Acme');
    } finally {
      await adapter.close();
    }

    // Single .parquet file also opens directly.
    const single = new DuckdbAdapter(ordersPq);
    try {
      const schema = await single.introspect();
      assert.equal(schema.tables.length, 1);
      assert.equal(schema.tables[0]?.name, 'orders');
      assert.equal(await single.count('orders'), 1);
    } finally {
      await single.close();
    }
  });
});

describe('@mistriwork/adapter-mssql', () => {
  test('parses URLs, introspects sys.*, runs OFFSET…FETCH queries, TOP counts, and preserves BigInt > 2^53', async () => {
    const parsed = parseMssqlUrl('mssql://sa:Pass%21@sql.local:1434/erp?encrypt=true&trustServerCertificate=true');
    assert.equal(parsed.server, 'sql.local');
    assert.equal(parsed.port, 1434);
    assert.equal(parsed.database, 'erp');
    assert.equal(parsed.password, 'Pass!');
    assert.equal(parsed.encrypt, true);
    assert.equal(parsed.trustServerCertificate, true);
    assert.equal(mssqlValueSafe(9007199254740993n), '9007199254740993');

    const queries: Array<{ sql: string; params?: readonly unknown[] }> = [];
    const adapter = new MssqlAdapter('mssql://sa:pw@localhost/erp', {
      runner: {
        async query(sql, params) {
          queries.push({ sql, params });
          if (/FROM sys\.objects/i.test(sql)) {
            return {
              columns: ['schema_name', 'table_name', 'object_type', 'approx_rows'],
              rows: [{ schema_name: 'dbo', table_name: 'invoices', object_type: 'U', approx_rows: 42 }],
            };
          }
          if (/FROM sys\.columns/i.test(sql)) {
            return {
              columns: [
                'schema_name',
                'table_name',
                'column_name',
                'ordinal_position',
                'data_type',
                'max_length',
                'precision',
                'scale',
                'is_nullable',
                'is_identity',
                'is_computed',
                'default_definition',
              ],
              rows: [
                {
                  schema_name: 'dbo',
                  table_name: 'invoices',
                  column_name: 'id',
                  ordinal_position: 1,
                  data_type: 'bigint',
                  max_length: 8,
                  precision: 19,
                  scale: 0,
                  is_nullable: false,
                  is_identity: true,
                  is_computed: false,
                  default_definition: null,
                },
                {
                  schema_name: 'dbo',
                  table_name: 'invoices',
                  column_name: 'status',
                  ordinal_position: 2,
                  data_type: 'nvarchar',
                  max_length: 64,
                  precision: 0,
                  scale: 0,
                  is_nullable: false,
                  is_identity: false,
                  is_computed: false,
                  default_definition: null,
                },
              ],
            };
          }
          if (/FROM sys\.indexes/i.test(sql)) {
            return {
              columns: [
                'schema_name',
                'table_name',
                'index_name',
                'is_primary_key',
                'is_unique',
                'has_filter',
                'key_ordinal',
                'column_name',
              ],
              rows: [
                {
                  schema_name: 'dbo',
                  table_name: 'invoices',
                  index_name: 'PK_invoices',
                  is_primary_key: true,
                  is_unique: true,
                  has_filter: false,
                  key_ordinal: 1,
                  column_name: 'id',
                },
              ],
            };
          }
          if (/FROM sys\.check_constraints/i.test(sql)) {
            return {
              columns: ['schema_name', 'table_name', 'check_clause'],
              rows: [{ schema_name: 'dbo', table_name: 'invoices', check_clause: "([status] IN ('draft', 'sent'))" }],
            };
          }
          if (/FROM sys\.foreign_keys/i.test(sql)) return { columns: [], rows: [] };
          if (/SELECT COUNT\(\*\) AS n/i.test(sql)) return { columns: ['n'], rows: [{ n: 1 }] };
          return {
            columns: ['id', 'status'],
            rows: [{ id: 9007199254740993n, status: 'sent' }],
            arrays: [[9007199254740993n, 'sent']],
          };
        },
      },
    });

    try {
      const schema = await adapter.introspect();
      assert.equal(schema.dialect, 'mssql');
      assert.equal(schema.tables[0]?.fillsKey, true);
      assert.deepEqual(schema.tables[0]?.columns.find((c) => c.name === 'status')?.allowed, ['draft', 'sent']);

      const res = await adapter.query({ table: 'invoices', limit: 10, offset: 5 });
      assert.equal(res.rows[0]?.id, '9007199254740993');
      assert.match(res.sql.text, /OFFSET @p2 ROWS FETCH NEXT @p1 ROWS ONLY/);

      assert.equal(await adapter.count('invoices', undefined, 100), 1);
      assert.ok(queries.some((q) => q.sql.includes('TOP (100)')));

      await assert.rejects(() => adapter.runSql({ text: 'DELETE FROM invoices', limit: 10 }), Refusal);
      await assert.rejects(() => adapter.runSql({ text: 'SELECT 1', limit: 10, write: true }), Refusal);
    } finally {
      await adapter.close();
    }
  });
});

describe('@mistriwork/adapter-clickhouse', () => {
  test('parses URLs, binds typed ClickHouse HTTP params, parses Enum8/16, enforces readonly=1 & 64-bit quoting, and runs EXPLAIN json = 1', async () => {
    const parsed = parseClickhouseUrl('ch+https://reader:tok@ch.example.com/analytics');
    assert.equal(parsed.baseUrl, 'https://ch.example.com:8443');
    assert.equal(parsed.database, 'analytics');
    assert.equal(parsed.username, 'reader');

    assert.deepEqual(clickhouseEnumVocabulary("Enum8('info' = 1, 'error' = 2)"), ['info', 'error']);
    const bound = bindClickhouseParams("SELECT * FROM logs WHERE host = ? AND code = ? AND note != '?'", ['web-1', 500]);
    assert.equal(bound.text, "SELECT * FROM logs WHERE host = {p1:String} AND code = {p2:Int64} AND note != '?'");
    assert.deepEqual(bound.queryParams, { param_p1: 'web-1', param_p2: '500' });

    const seenRequests: Array<{ url: URL; body: string }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = String(init?.body ?? '');
      seenRequests.push({ url, body });
      assert.equal(url.searchParams.get('readonly'), '1');

      if (body.startsWith('EXPLAIN json = 1')) {
        return new Response('[{"Plan": {"Node Type": "ReadFromMergeTree"}}]', { status: 200 });
      }
      if (body.includes('FROM system.tables')) {
        return Response.json({
          meta: [
            { name: 'database', type: 'String' },
            { name: 'name', type: 'String' },
            { name: 'engine', type: 'String' },
            { name: 'total_rows', type: 'UInt64' },
            { name: 'comment', type: 'String' },
            { name: 'sorting_key', type: 'String' },
          ],
          data: [['analytics', 'events', 'MergeTree', '1000000', 'Event log', 'id']],
        });
      }
      if (body.includes('FROM system.columns')) {
        return Response.json({
          meta: [
            { name: 'database', type: 'String' },
            { name: 'table', type: 'String' },
            { name: 'name', type: 'String' },
            { name: 'type', type: 'String' },
            { name: 'default_expression', type: 'String' },
            { name: 'is_in_primary_key', type: 'UInt8' },
            { name: 'is_in_sorting_key', type: 'UInt8' },
            { name: 'comment', type: 'String' },
          ],
          data: [
            ['analytics', 'events', 'id', 'UInt64', '', 1, 1, ''],
            ['analytics', 'events', 'level', "Enum8('info' = 1, 'error' = 2)", '', 0, 0, ''],
          ],
        });
      }
      return Response.json({
        meta: [
          { name: 'id', type: 'UInt64' },
          { name: 'level', type: 'Enum8' },
        ],
        data: [['9007199254740993', 'error']],
      });
    };

    const adapter = new ClickhouseAdapter('clickhouse://localhost:8123/analytics', { fetch: mockFetch });
    try {
      const schema = await adapter.introspect();
      assert.equal(schema.dialect, 'clickhouse');
      assert.equal(schema.tables[0]?.approxRows, 1_000_000);
      assert.deepEqual(schema.tables[0]?.columns.find((c) => c.name === 'level')?.allowed, ['info', 'error']);

      const res = await adapter.query({
        table: 'events',
        filter: { groups: [[{ column: 'level', op: '=', value: 'error' }]] },
        limit: 10,
        offset: 0,
      });
      assert.equal(res.rows[0]?.id, '9007199254740993');
      const queryReq = seenRequests.at(-1)!;
      assert.equal(queryReq.url.searchParams.get('output_format_json_quote_64bit_integers'), '1');
      assert.equal(queryReq.url.searchParams.get('cancel_http_readonly_queries_on_client_close'), '1');
      assert.equal(queryReq.url.searchParams.get('param_p1'), 'error');

      const metrics = adapter.poolMetrics();
      assert.equal(metrics.length, 1);
      assert.equal(metrics[0]?.role, 'read');
      assert.ok((metrics[0]?.checkouts ?? 0) >= 2);

      const plan = await adapter.explainSql({ text: 'SELECT * FROM events' });
      assert.match(plan.plan.join('\n'), /ReadFromMergeTree/);

      await assert.rejects(() => adapter.runSql({ text: 'SELECT 1', limit: 10, write: true }), Refusal);
    } finally {
      await adapter.close();
    }
  });
});

describe('shared adapter performance & resilience constructs', () => {
  test('ManagedLane enforces fair per-account backpressure (PoolBusy 503) and meters checkouts', async () => {
    const lane = new ManagedLane({ role: 'read', size: 1, queuePerConnection: 2, queueWaitMs: 500 });
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      void lane.runSlot(async () => {
        resolve();
        await firstDone;
      });
    });
    await started;

    /* One account may hold at most half of a 2-slot queue (1 queued waiter); a second waiter from the same account is refused immediately. */
    const queued = withAdmission('10.0.0.1', () => lane.runSlot(async () => 'ok'));
    await assert.rejects(
      () => withAdmission('10.0.0.1', () => lane.runSlot(async () => 'refused')),
      (error: unknown) => error instanceof PoolBusy && error.role === 'read',
    );
    releaseFirst();
    assert.equal(await queued, 'ok');
    const stats = lane.stats();
    assert.ok(stats.checkouts >= 2);
    assert.ok(stats.timedOut >= 1);
    lane.close();
  });

  test('watchSocketSilence destroys a silent socket with ETIMEDOUT only while waiting on a statement', async () => {
    let clock = 0;
    let destroyedError: Error | undefined;
    const listeners = new Map<string, () => void>();
    let waiting = false;
    const fakeStream = {
      bytesWritten: 0,
      destroyed: false,
      on(event: 'data' | 'close', fn: () => void) {
        listeners.set(event, fn);
      },
      destroy(err?: Error) {
        fakeStream.destroyed = true;
        destroyedError = err;
        listeners.get('close')?.();
      },
    };
    const installed = watchSocketSilence(
      fakeStream,
      () => waiting,
      200,
      () => clock,
    );
    assert.equal(installed, true);

    /* While idle, advancing time never destroys the socket. */
    clock = 500;
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(fakeStream.destroyed, false);

    /* Once a query is in flight and server stays silent past silenceMs, socket is destroyed with ETIMEDOUT. */
    waiting = true;
    clock = 800;
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(fakeStream.destroyed, true);
    assert.equal((destroyedError as NodeJS.ErrnoException | undefined)?.code, 'ETIMEDOUT');
  });

  test('databaseOf resolves dialect default ports and poolOf / replicaEngine support MySQL and MSSQL', () => {
    assert.equal(databaseOf('postgres://u:p@db.internal/app'), 'db.internal:5432/app');
    assert.equal(databaseOf('mysql://u:p@db.internal/shop'), 'db.internal:3306/shop');
    assert.equal(databaseOf('mariadb://u:p@db.internal/shop'), 'db.internal:3306/shop');
    assert.equal(databaseOf('mssql://u:p@db.internal/erp'), 'db.internal:1433/erp');
    assert.equal(databaseOf('clickhouse://u:p@ch.internal/events'), 'ch.internal:8123/events');

    assert.deepEqual(poolOf({ name: 'shop', url: 'mysql://u@host/shop', pool: { read: 8, write: 2 } }, false, 'mistri.json'), {
      read: 8,
      write: 2,
    });
    assert.deepEqual(poolOf({ name: 'erp', url: 'mssql://u@host/erp', pool: { read: 6 } }, false, 'mistri.json'), {
      read: 6,
    });
    assert.equal(replicaEngine('postgres://u@host/app'), 'PostgreSQL');
    assert.equal(replicaEngine('mysql://u@host/shop'), 'MySQL');
    assert.equal(replicaEngine('mariadb://u@host/shop'), 'MySQL');
    assert.equal(replicaEngine('./local.sqlite'), undefined);
  });

  test('MysqlAdapter tracks connection budget, reuses writer socket on clean rollback, routes replica reads, and emits spans', async () => {
    const destroyedRoles: Array<{ role: string; destroy: boolean }> = [];
    const hitHosts: string[] = [];

    const adapter = new MysqlAdapter('mysql://u:p@primary.internal/shop', 'shop', ['shop'], {
      readers: 3,
      writers: 2,
      replicas: ['mysql://u:p@replica1.internal/shop'],
      createPool: async (role, opts) => ({
        async getConnection(): Promise<MysqlClient> {
          return {
            threadId: 77,
            async query(sql: string) {
              hitHosts.push(`${role}:${opts.host}`);
              if (sql.includes('SELECT VERSION()')) return { rows: [{ v: '8.0.36' }], fields: [{ name: 'v' }] };
              if (sql.includes('SET SESSION')) return { rows: [], fields: [] };
              if (sql.includes('FROM information_schema.TABLES') && sql.includes('TABLE_TYPE')) {
                return { rows: [{ table_type: 'BASE TABLE' }], fields: [{ name: 'table_type' }] };
              }
              if (sql.includes('FROM information_schema.COLUMNS')) {
                return {
                  rows: [
                    {
                      table_schema: 'shop',
                      table_name: 'orders',
                      column_name: 'id',
                      ordinal_position: 1,
                      column_type: 'bigint',
                      data_type: 'bigint',
                      is_nullable: 'NO',
                      column_default: null,
                      extra: 'auto_increment',
                      numeric_scale: null,
                      character_maximum_length: null,
                      column_comment: '',
                    },
                    {
                      table_schema: 'shop',
                      table_name: 'orders',
                      column_name: 'status',
                      ordinal_position: 2,
                      column_type: 'varchar(32)',
                      data_type: 'varchar',
                      is_nullable: 'NO',
                      column_default: null,
                      extra: '',
                      numeric_scale: null,
                      character_maximum_length: 32,
                      column_comment: '',
                    },
                  ],
                  fields: [],
                };
              }
              if (sql.includes('FROM information_schema.KEY_COLUMN_USAGE')) {
                return { rows: [{ column_name: 'id' }], fields: [{ name: 'column_name' }] };
              }
              if (sql.startsWith('UPDATE ')) return { rows: [], fields: [], affectedRows: 0 };
              if (sql.startsWith('START TRANSACTION') || sql.startsWith('ROLLBACK') || sql.startsWith('COMMIT')) {
                return { rows: [], fields: [] };
              }
              return { rows: [{ id: '1', status: 'open' }], fields: [{ name: 'id' }, { name: 'status' }] };
            },
            async queryRowsAsArray() {
              return { rows: [], fields: [] };
            },
            release(destroy = false) {
              destroyedRoles.push({ role, destroy });
            },
          };
        },
        async end() {},
      }),
    });

    const recordedSpans: SpanRecord[] = [];
    const removeSink = addSink({ onEnd: (span) => recordedSpans.push(span) });
    try {
      assert.equal(heldConnections().get('primary.internal:3306/shop'), 5);
      assert.equal(heldConnections().get('replica1.internal:3306/shop'), 4);

      /* Lag-tolerant read routes to replica and emits a mysql DB span inside an active request span. */
      await inSpan('GET /api/orders', {}, async () => {
        await lagTolerantReads(async () => {
          const res = await adapter.query({ table: 'orders', limit: 10, offset: 0 });
          assert.equal(res.rows.length, 1);
        });
      });
      assert.ok(hitHosts.some((h) => h === 'read:replica1.internal'));
      assert.ok(recordedSpans.some((s) => s.attributes['db.system.name'] === 'mysql'));

      /* Clean ROLLBACK on WriteConflict reuses the writer socket (destroy === false). */
      await assert.rejects(
        () =>
          adapter.transaction(async (tx) => {
            await tx.update({
              table: 'orders',
              key: { id: '1' },
              values: { status: 'paid' },
              expected: { status: 'stale' },
            });
          }),
        WriteConflict,
      );
      const writerRelease = destroyedRoles.filter((r) => r.role === 'write').at(-1);
      assert.equal(writerRelease?.destroy, false, 'clean ROLLBACK should return healthy writer socket to pool');
    } finally {
      removeSink();
      await adapter.close();
      assert.equal(heldConnections().get('primary.internal:3306/shop'), undefined);
      assert.equal(heldConnections().get('replica1.internal:3306/shop'), undefined);
    }
  });

  test('MssqlAdapter batches countEach into one TOP-bounded statement and exposes estimateCount', async () => {
    const executedSql: string[] = [];
    const adapter = new MssqlAdapter('mssql://sa:pw@sql.internal:1433/erp', {
      readers: 3,
      runner: {
        async query(sql: string) {
          executedSql.push(sql);
          if (sql.includes('FROM sys.objects')) {
            return {
              rows: [{ table_schema: 'dbo', table_name: 'orders', kind: 'table', approx_rows: 50_000 }],
              columns: ['table_schema', 'table_name', 'kind', 'approx_rows'],
            };
          }
          if (sql.includes('FROM sys.columns')) {
            return {
              rows: [
                {
                  table_schema: 'dbo',
                  table_name: 'orders',
                  column_name: 'id',
                  data_type: 'bigint',
                  max_length: 8,
                  scale: 0,
                  is_nullable: false,
                  is_identity: true,
                  is_computed: false,
                  column_default: null,
                  is_primary_key: 1,
                },
                {
                  table_schema: 'dbo',
                  table_name: 'orders',
                  column_name: 'status',
                  data_type: 'nvarchar',
                  max_length: 64,
                  scale: 0,
                  is_nullable: false,
                  is_identity: false,
                  is_computed: false,
                  column_default: null,
                  is_primary_key: 0,
                },
              ],
              columns: [],
            };
          }
          if (sql.includes('FROM sys.foreign_keys') || sql.includes('FROM sys.indexes')) return { rows: [], columns: [] };
          if (sql.includes('sys.dm_db_partition_stats')) {
            return { rows: [{ approx_rows: 50_000 }], columns: ['approx_rows'] };
          }
          if (sql.includes('UNION ALL')) {
            return {
              rows: [
                { i: 0, n: 12 },
                { i: 1, n: 5 },
              ],
              columns: ['i', 'n'],
            };
          }
          return { rows: [], columns: [] };
        },
      },
    });

    try {
      await adapter.introspect();
      const before = executedSql.length;
      const counts = await adapter.countEach(
        [
          { table: 'orders', filter: { groups: [[{ column: 'status', op: '=', value: 'open' }]] } },
          { table: 'orders', filter: { groups: [[{ column: 'status', op: '=', value: 'paid' }]] } },
        ],
        100,
      );
      assert.deepEqual(counts, [12, 5]);
      assert.equal(executedSql.length - before, 1, 'countEach should execute in a single round-trip');
      assert.match(executedSql.at(-1)!, /SELECT TOP \(100\) 1 AS one/);
      assert.match(executedSql.at(-1)!, /UNION ALL/);

      const est = await adapter.estimateCount('orders');
      assert.equal(est, 50_000);
      assert.equal(adapter.poolMetrics()[0]?.size, 3);
    } finally {
      await adapter.close();
    }
  });

  test('observeStatement is zero-overhead outside an active span and records spans inside one', async () => {
    const spans: SpanRecord[] = [];
    const removeSink = addSink({ onEnd: (s) => spans.push(s) });
    try {
      const bare = await observeStatement('duckdb', 'SELECT 1', [], async () => ({ rows: [{ a: 1 }] }));
      assert.equal(bare.rows.length, 1);
      assert.equal(spans.length, 0);

      await inSpan('GET /analytics', {}, async () => {
        await observeStatement('duckdb', 'SELECT * FROM events', [], async () => ({ rows: [{ a: 1 }, { a: 2 }] }));
      });
      const dbSpan = spans.find((s) => s.attributes['db.system.name'] === 'duckdb');
      assert.ok(dbSpan);
      assert.equal(dbSpan.attributes['db.operation.name'], 'SELECT');
      assert.equal(dbSpan.attributes['db.collection.name'], 'events');
      assert.equal(dbSpan.attributes['db.response.returned_rows'], 2);
    } finally {
      removeSink();
    }
  });
});
