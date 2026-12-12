/**
 * Wave 2 (v1.15.0) — Universal Data Sources for Mistri Apps:
 * - Multi-dialect `compileCte` & `compileAggregate` across MySQL, DuckDB, MSSQL, and ClickHouse
 * - `aggregate()`, `cte()`, and `scopeReads()` parity on MySQL, DuckDB, MSSQL, and ClickHouse adapters
 * - Opt-in SQL Server (`mssql://`) write operations (`OUTPUT INSERTED.*`, `expected`, `{ add }`, `DryRunRollback`)
 * - Opt-in DuckDB writable `.duckdb` operations + CSV / JSONL / Iceberg lakehouse target discovery
 * - Multi-dialect `appRuntimeResources` schema scoping & `snapshotCommandChecks`
 * - End-to-end Mistri App reading/writing MySQL/DuckDB/ClickHouse sources via `prepareAppSourceAdapter`
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { CLICKHOUSE_STYLE, DUCKDB_STYLE, MSSQL_STYLE, MYSQL_STYLE, Refusal, WriteConflict } from '@mistriwork/engine/adapters/adapter.js';
import { ClickhouseAdapter } from '@mistriwork/engine/adapters/clickhouse.js';
import { DuckdbAdapter } from '@mistriwork/engine/adapters/duckdb.js';
import { MssqlAdapter } from '@mistriwork/engine/adapters/mssql.js';
import { MysqlAdapter } from '@mistriwork/engine/adapters/mysql.js';
import { isDuckdbOrParquetTarget, styleForDialect } from '@mistriwork/engine/adapters/registry.js';
import { compileAggregate } from '@mistriwork/engine/shared/aggregate.js';
import { compileCte } from '@mistriwork/engine/shared/cte.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { prepareAppSourceAdapter } from '../packages/mistri/src/server/app/appSourceAdapter.js';
import { snapshotCommandChecks } from '../packages/mistri/src/server/app/appSnapshotChecks.js';

function sampleSchema(dialect: DatabaseSchema['dialect'], schemaName?: string): DatabaseSchema {
  const id = (name: string) => (schemaName ? `${schemaName}.${name}` : name);
  const table: DatabaseSchema['tables'][number] = {
    id: id('orders'),
    schema: schemaName ?? '',
    name: 'orders',
    isView: false,
    columns: [
      { name: 'id', type: 'integer', nullable: false, primaryKey: true },
      { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
      { name: 'status', type: 'text', nullable: false, primaryKey: false },
      { name: 'amount', type: 'integer', nullable: false, primaryKey: false },
      { name: 'created_at', type: 'timestamp', nullable: false, primaryKey: false },
    ],
  };
  return {
    dialect,
    label: `test-${dialect}`,
    readAt: '2026-01-01T00:00:00Z',
    foreignKeys: [],
    tables: [table],
  };
}

describe('Wave 2 (v1.15.0): Multi-dialect CTE & aggregate compilation', () => {
  test('compileCte emits dialect-native dateBucket and pagination across MySQL, DuckDB, MSSQL, and ClickHouse', () => {
    for (const [dialect, style, expectedBucket, expectedPage] of [
      ['mysql', MYSQL_STYLE, 'LEFT(', 'LIMIT 10 OFFSET 5'],
      ['duckdb', DUCKDB_STYLE, 'strftime(', 'LIMIT 10 OFFSET 5'],
      ['mssql', MSSQL_STYLE, 'CONVERT(VARCHAR(7),', 'OFFSET 5 ROWS FETCH NEXT 10 ROWS ONLY'],
      ['clickhouse', CLICKHOUSE_STYLE, 'formatDateTime(', 'LIMIT 10 OFFSET 5'],
    ] as const) {
      const schema = sampleSchema(dialect, dialect === 'mssql' ? 'dbo' : undefined);
      const table = schema.tables[0]!.id;
      const compiled = compileCte(
        schema,
        {
          with: [
            {
              name: 'monthly',
              from: table,
              by: [{ name: 'ym', column: 'created_at', bucket: 'month' }],
              measures: [{ name: 'total', fn: 'sum', column: 'amount' }],
            },
          ],
          query: {
            from: 'monthly',
            select: [{ column: 'ym' }, { column: 'total' }],
            limit: 10,
            offset: 5,
          },
        },
        style,
      );
      assert.ok(compiled.text.includes(expectedBucket), `${dialect} CTE missing ${expectedBucket}: ${compiled.text}`);
      assert.ok(compiled.text.includes(expectedPage), `${dialect} CTE missing ${expectedPage}: ${compiled.text}`);
      assert.deepEqual(compiled.columns, ['ym', 'total']);
    }
  });

  test('compileAggregate works cleanly with styleForDialect for every dialect', () => {
    for (const dialect of ['mysql', 'duckdb', 'mssql', 'clickhouse'] as const) {
      const schema = sampleSchema(dialect);
      const compiled = compileAggregate(
        schema,
        {
          table: 'orders',
          by: [{ name: 'status', column: 'status' }],
          measures: [
            { name: 'n', fn: 'count' },
            { name: 'rev', fn: 'sum', column: 'amount' },
          ],
          limit: 20,
        },
        styleForDialect(dialect),
      );
      assert.ok(compiled.text.includes('COUNT(*)'));
      assert.ok(compiled.text.includes('SUM('));
    }
  });
});

describe('Wave 2 (v1.15.0): Opt-in MSSQL & DuckDB writes, lakehouse formats, and scoped reads', () => {
  test('MssqlAdapter enforces read-only by default and supports opt-in writes, expected conflicts, { add }, and DryRunRollback', async () => {
    const ro = new MssqlAdapter('mssql://sa:pw@localhost/app', {
      runner: { query: async () => ({ columns: [], rows: [] }) },
    });
    assert.equal(ro.dialectCapabilities().supportsWrites, false);
    await assert.rejects(() => ro.insert({ table: 'dbo.orders', values: { amount: 10 } }), Refusal);
    await ro.close();

    const executed: Array<{ sql: string; params: readonly unknown[] }> = [];
    const store = new Map<number, Record<string, unknown>>([
      [1, { id: 1, tenant_id: 't1', status: 'open', amount: 100, created_at: '2026-01-01T00:00:00Z' }],
    ]);
    const rw = new MssqlAdapter('mssql://sa:pw@localhost/app', {
      writable: true,
      runner: {
        query: async (sql, params = []) => {
          executed.push({ sql, params });
          if (sql.includes('FROM sys.columns')) {
            return {
              columns: ['schema_name', 'table_name', 'column_name', 'ordinal_position', 'data_type', 'is_nullable', 'is_identity'],
              rows: [
                {
                  schema_name: 'dbo',
                  table_name: 'orders',
                  column_name: 'id',
                  ordinal_position: 1,
                  data_type: 'int',
                  is_nullable: false,
                  is_identity: true,
                },
                {
                  schema_name: 'dbo',
                  table_name: 'orders',
                  column_name: 'tenant_id',
                  ordinal_position: 2,
                  data_type: 'nvarchar',
                  is_nullable: false,
                  is_identity: false,
                },
                {
                  schema_name: 'dbo',
                  table_name: 'orders',
                  column_name: 'status',
                  ordinal_position: 3,
                  data_type: 'nvarchar',
                  is_nullable: false,
                  is_identity: false,
                },
                {
                  schema_name: 'dbo',
                  table_name: 'orders',
                  column_name: 'amount',
                  ordinal_position: 4,
                  data_type: 'int',
                  is_nullable: false,
                  is_identity: false,
                },
                {
                  schema_name: 'dbo',
                  table_name: 'orders',
                  column_name: 'created_at',
                  ordinal_position: 5,
                  data_type: 'datetime2',
                  is_nullable: false,
                  is_identity: false,
                },
              ],
            };
          }
          if (sql.includes('FROM sys.indexes')) {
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
                  table_name: 'orders',
                  index_name: 'PK_orders',
                  is_primary_key: true,
                  is_unique: true,
                  has_filter: false,
                  key_ordinal: 1,
                  column_name: 'id',
                },
              ],
            };
          }
          if (sql.includes('FROM sys.foreign_keys') || sql.includes('FROM sys.check_constraints')) {
            return { columns: [], rows: [] };
          }
          if (sql.includes('FROM sys.objects')) {
            return {
              columns: ['schema_name', 'table_name', 'object_type', 'approx_rows'],
              rows: [{ schema_name: 'dbo', table_name: 'orders', object_type: 'U', approx_rows: 1 }],
            };
          }
          if (sql.startsWith('INSERT INTO [dbo].[orders]')) {
            const row = { id: 2, tenant_id: params[0], status: params[1], amount: params[2], created_at: params[3] };
            store.set(2, row);
            return { columns: Object.keys(row), rows: [row] };
          }
          if (sql.startsWith('UPDATE [dbo].[orders]')) {
            assert.ok(sql.includes('OUTPUT INSERTED.*'));
            const id = Number(params[1]);
            const cur = store.get(id);
            if (!cur || (params.length > 2 && cur.status !== params[2])) return { columns: [], rows: [] };
            const updated = { ...cur, amount: Number(cur.amount) + Number(params[0]) };
            store.set(id, updated);
            return { columns: Object.keys(updated), rows: [updated] };
          }
          if (sql.startsWith('SELECT TOP (1) * FROM [dbo].[orders]')) {
            const cur = store.get(Number(params[0]));
            return { columns: cur ? Object.keys(cur) : [], rows: cur ? [cur] : [] };
          }
          if (sql.startsWith('DELETE FROM [dbo].[orders]')) {
            const cur = store.get(Number(params[0]));
            if (!cur) return { columns: [], rows: [] };
            store.delete(Number(params[0]));
            return { columns: Object.keys(cur), rows: [cur] };
          }
          return { columns: ['status', 'n'], rows: [{ status: 'open', n: 1 }] };
        },
      },
    });
    assert.equal(rw.dialectCapabilities().supportsWrites, true);
    assert.equal(rw.dialectCapabilities().supportsReturning, true);

    const inserted = await rw.insert({
      table: 'orders',
      values: { tenant_id: 't1', status: 'open', amount: 50, created_at: '2026-02-01T00:00:00Z' },
    });
    assert.equal(inserted.row?.id, 2);

    const updated = await rw.update({
      table: 'orders',
      key: { id: 1 },
      values: { amount: { add: 25 } },
      expected: { status: 'open' },
    });
    assert.equal(updated.row?.amount, 125);

    await assert.rejects(
      () => rw.update({ table: 'orders', key: { id: 1 }, values: { amount: { add: 1 } }, expected: { status: 'closed' } }),
      WriteConflict,
    );

    class RollbackSentinel extends Error {
      constructor(readonly value: unknown) {
        super('dry-run rollback');
      }
    }
    const dryErr = await rw
      .transaction(async (tx) => {
        const res = await tx.remove({ table: 'orders', key: { id: 2 } });
        throw new RollbackSentinel(res.affected);
      })
      .catch((e) => e);
    assert.ok(dryErr instanceof RollbackSentinel);
    assert.equal(dryErr.value, 1);
    assert.ok(executed.some((q) => q.sql === 'ROLLBACK TRANSACTION'));

    // Scoped reads + aggregate + cte work on MSSQL
    const agg = await rw.aggregate({
      table: 'orders',
      by: [{ name: 'status', column: 'status' }],
      measures: [{ name: 'n', fn: 'count' }],
      limit: 10,
    });
    assert.equal(agg.rows.length, 1);
    const scoped = await rw.scopeReads({
      orders: { groups: [[{ column: 'tenant_id', op: '=', value: 't1' }]] },
    });
    const scopedRes = await scoped.query({ table: 'orders', limit: 5, offset: 0 });
    assert.ok(scopedRes.sql?.text.includes('OFFSET @p2 ROWS FETCH NEXT @p3 ROWS ONLY'));
    await rw.close();
  });

  test('isDuckdbOrParquetTarget recognizes CSV, TSV, JSONL, NDJSON, and Iceberg directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-lakehouse-'));
    try {
      const csvFile = join(dir, 'events.csv');
      const jsonlFile = join(dir, 'logs.jsonl');
      writeFileSync(csvFile, 'id,name\n1,a\n');
      writeFileSync(jsonlFile, '{"id":1}\n');
      const iceDir = join(dir, 'orders_iceberg');
      mkdirSync(join(iceDir, 'metadata'), { recursive: true });
      writeFileSync(join(iceDir, 'metadata', 'v1.metadata.json'), '{}');

      assert.equal(isDuckdbOrParquetTarget(csvFile), true);
      assert.equal(isDuckdbOrParquetTarget(jsonlFile), true);
      assert.equal(isDuckdbOrParquetTarget(dir), true);
      assert.equal(isDuckdbOrParquetTarget(iceDir), true);
      assert.equal(isDuckdbOrParquetTarget('data.sqlite'), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('DuckdbAdapter supports opt-in writes on .duckdb targets while refusing writes on file-based views', async () => {
    const fileAdapter = new DuckdbAdapter('/tmp/events.csv', {
      writable: true,
      runner: { query: async () => ({ columns: [], rows: [], arrays: [] }) },
    });
    assert.equal(fileAdapter.dialectCapabilities().supportsWrites, false);
    await assert.rejects(() => fileAdapter.insert({ table: 'events', values: { id: 1 } }), Refusal);
    await fileAdapter.close();

    const executed: string[] = [];
    const rw = new DuckdbAdapter('duckdb::memory:', {
      writable: true,
      runner: {
        query: async (sql, params = []) => {
          executed.push(sql);
          if (sql.includes('duckdb_tables()')) {
            return {
              columns: ['schema_name', 'table_name', 'estimated_size'],
              rows: [{ schema_name: 'main', table_name: 'orders', estimated_size: 1 }],
              arrays: [],
            };
          }
          if (sql.includes('duckdb_views()') || sql.includes('duckdb_constraints()')) return { columns: [], rows: [], arrays: [] };
          if (sql.includes('duckdb_columns()')) {
            return {
              columns: ['schema_name', 'table_name', 'column_name', 'data_type', 'is_nullable'],
              rows: [
                { schema_name: 'main', table_name: 'orders', column_name: 'id', data_type: 'INTEGER', is_nullable: false },
                { schema_name: 'main', table_name: 'orders', column_name: 'amount', data_type: 'INTEGER', is_nullable: false },
              ],
              arrays: [],
            };
          }
          if (sql.startsWith('INSERT INTO')) {
            return { columns: ['id', 'amount'], rows: [{ id: params[0], amount: params[1] }], arrays: [] };
          }
          if (sql.startsWith('UPDATE')) {
            return { columns: ['id', 'amount'], rows: [{ id: 1, amount: 150 }], arrays: [] };
          }
          return { columns: ['n'], rows: [{ n: 1 }], arrays: [] };
        },
      },
    });
    assert.equal(rw.dialectCapabilities().supportsWrites, true);
    assert.equal(rw.dialectCapabilities().supportsReturning, true);
    const ins = await rw.insert({ table: 'orders', values: { id: 1, amount: 100 } });
    assert.equal(ins.row?.amount, 100);
    const upd = await rw.update({ table: 'orders', key: { id: 1 }, values: { amount: { add: 50 } } });
    assert.equal(upd.row?.amount, 150);
    assert.ok(executed.some((s) => s.includes('RETURNING *')));
    await rw.close();
  });

  test('ClickhouseAdapter and MysqlAdapter expose aggregate, cte, and scopeReads for multi-source Mistri Apps', async () => {
    const chQueries: string[] = [];
    const ch = new ClickhouseAdapter('clickhouse://default:@localhost:8123/analytics', {
      fetch: async (_url, init) => {
        const body = String(init?.body ?? '');
        chQueries.push(body);
        if (body.includes('system.tables')) {
          return new Response(
            JSON.stringify({
              meta: [
                { name: 'database', type: 'String' },
                { name: 'name', type: 'String' },
                { name: 'engine', type: 'String' },
                { name: 'total_rows', type: 'Nullable(UInt64)' },
              ],
              data: [['analytics', 'events', 'MergeTree', '100']],
            }),
            { status: 200 },
          );
        }
        if (body.includes('system.columns')) {
          return new Response(
            JSON.stringify({
              meta: [
                { name: 'database', type: 'String' },
                { name: 'table', type: 'String' },
                { name: 'name', type: 'String' },
                { name: 'type', type: 'String' },
                { name: 'is_in_primary_key', type: 'UInt8' },
              ],
              data: [
                ['analytics', 'events', 'id', 'UInt64', 1],
                ['analytics', 'events', 'tenant_id', 'String', 0],
                ['analytics', 'events', 'amount', 'Int64', 0],
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            meta: [
              { name: 'id', type: 'UInt64' },
              { name: 'tenant_id', type: 'String' },
              { name: 'amount', type: 'Int64' },
            ],
            data: [['1', 'acme', '42']],
          }),
          { status: 200 },
        );
      },
    });
    const chSchema = await ch.introspect();
    const chTableId = chSchema.tables[0]!.id;
    const scopedCh = await ch.scopeReads({
      [chTableId]: { groups: [[{ column: 'tenant_id', op: '=', value: 'acme' }]] },
    });
    const scopedRows = await scopedCh.query({ table: chTableId, limit: 5, offset: 0 });
    assert.equal(scopedRows.rows.length, 1);
    assert.equal(scopedRows.rows[0]?.tenant_id, 'acme');

    // Bind ClickHouse analytics source alongside a MySQL business source in one Mistri App source adapter
    const my = new MysqlAdapter('mysql://root:pw@localhost/app', 'mysql-biz', [], {
      createPool: async () => ({
        getConnection: async () => ({
          threadId: 1,
          queryRowsAsArray: async () => ({ rows: [], fields: [] }),
          query: async (sql: string) => {
            if (sql.includes('information_schema.TABLES')) {
              return {
                rows: [{ table_schema: 'app', table_name: 'orders', table_type: 'BASE TABLE', table_rows: 1, table_comment: '' }],
                fields: [],
              };
            }
            if (sql.includes('information_schema.COLUMNS')) {
              return {
                rows: [
                  {
                    table_schema: 'app',
                    table_name: 'orders',
                    column_name: 'id',
                    ordinal_position: 1,
                    data_type: 'int',
                    column_type: 'int',
                    is_nullable: 'NO',
                    column_default: null,
                    extra: 'auto_increment',
                    numeric_scale: null,
                    character_maximum_length: null,
                    column_comment: '',
                  },
                  {
                    table_schema: 'app',
                    table_name: 'orders',
                    column_name: 'total',
                    ordinal_position: 2,
                    data_type: 'int',
                    column_type: 'int',
                    is_nullable: 'NO',
                    column_default: null,
                    extra: '',
                    numeric_scale: null,
                    character_maximum_length: null,
                    column_comment: '',
                  },
                ],
                fields: [],
              };
            }
            if (sql.includes('KEY_COLUMN_USAGE') || sql.includes('STATISTICS') || sql.includes('CHECK_CONSTRAINTS')) {
              return { rows: [], fields: [] };
            }
            if (sql.includes('SELECT COUNT(*)')) return { rows: [{ n: 1 }], fields: [{ name: 'n' }] };
            return { rows: [{ id: 1, total: 99 }], fields: [{ name: 'id' }, { name: 'total' }] };
          },
          release: () => {},
          destroy: () => {},
        }),
        end: async () => {},
      }),
    });
    const mySchema = await my.introspect();
    const myTableId = mySchema.tables[0]!.id;
    const prepared = prepareAppSourceAdapter(
      {
        business: {
          schema: mySchema,
          resources: { orders: myTableId },
        },
        analytics: {
          schema: chSchema,
          resources: { events: chTableId },
        },
      },
      'business',
    );
    const runtime = prepared.bind({
      business: { adapter: my, writable: true },
      analytics: { adapter: ch, writable: false },
    });
    const bizCount = await runtime.adapter.count('orders');
    assert.equal(bizCount, 1);
    const analyticsRows = await runtime.adapter.query({ table: 'analytics.events', limit: 5, offset: 0 });
    assert.equal(analyticsRows.rows.length, 1);
    assert.equal(analyticsRows.rows[0]?.amount, '42');
    await Promise.all([ch.close(), my.close()]);
  });

  test('snapshotCommandChecks flags ClickHouse as problem and MySQL as InnoDB warning', () => {
    const { problems, warnings } = snapshotCommandChecks(
      {
        clickCmd: { id: 'clickCmd', target: 'events', snapshot: true } as never,
        mysqlCmd: { id: 'mysqlCmd', target: 'orders', snapshot: true } as never,
      },
      (resource) => (resource === 'events' ? 'clickhouse' : 'mysql'),
    );
    assert.equal(problems.length, 1);
    assert.ok(problems[0]!.includes('ClickHouse'));
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.includes('InnoDB'));
  });
});
