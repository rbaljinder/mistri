/**
 * Run explicitly in multi-db CI. Missing service URLs or optional drivers must
 * fail this job. Each test owns a fresh table in its disposable test database.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Refusal, WriteConflict } from '@mistriwork/engine/adapters/adapter.js';
import { ClickhouseAdapter, parseClickhouseUrl } from '@mistriwork/engine/adapters/clickhouse.js';
import { MssqlAdapter, parseMssqlUrl } from '@mistriwork/engine/adapters/mssql.js';
import { MysqlAdapter } from '@mistriwork/engine/adapters/mysql.js';

const id = '9007199254740993';

test('ClickHouse reads a bound filter and preserves UInt64 through HTTP', async (t) => {
  const url = process.env.TABLEWALK_TEST_CLICKHOUSE;
  assert.ok(url, 'Set TABLEWALK_TEST_CLICKHOUSE to a disposable ClickHouse database');
  const { baseUrl, username, password, database } = parseClickhouseUrl(url);
  const endpoint = new URL(baseUrl);
  if (database) endpoint.searchParams.set('database', database);
  // Only the fixture writes. All reads use the adapter's normal read-only transport.
  async function fixture(body: string) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': username ?? 'default', 'X-ClickHouse-Key': password ?? '' },
      body,
    });
    const message = await response.text();
    assert.ok(response.ok, message);
  }
  const table = 'events_' + randomUUID().replaceAll('-', '');
  await fixture(`CREATE TABLE ${table} (id UInt64, level String) ENGINE = Memory`);
  t.after(() => fixture(`DROP TABLE ${table}`));
  await fixture(`INSERT INTO ${table} VALUES (1, 'info'), (${id}, 'error')`);

  const adapter = new ClickhouseAdapter(url);
  t.after(() => adapter.close());
  const schema = await adapter.introspect();
  assert.ok(schema.tables.some((entry) => entry.id === table));
  const result = await adapter.query({
    table,
    filter: { groups: [[{ column: 'level', op: '=', value: 'error' }]] },
    limit: 2,
    offset: 0,
  });
  assert.deepEqual(result.rows, [{ id, level: 'error' }]);
  await assert.rejects(adapter.runSql({ text: 'SELECT 1', limit: 1, write: true }), Refusal);
});

test('MySQL preserves BIGINT, commits updates, rejects stale writes and rolls back a transaction', async () => {
  const url = process.env.TABLEWALK_TEST_MYSQL;
  assert.ok(url, 'Set TABLEWALK_TEST_MYSQL to a disposable MySQL database');
  const adapter = new MysqlAdapter(url);
  const table = 'orders_' + randomUUID().replaceAll('-', '');
  const ddl = (sql: string) => adapter.poolManager().withWriter((client) => client.query(sql));
  try {
    await ddl(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, amount INT NOT NULL) ENGINE=InnoDB`);
    try {
      const schema = await adapter.introspect();
      assert.ok(schema.tables.some((entry) => entry.id === table));
      await adapter.insert({ table, values: { id, amount: 10 } });
      const change = { table, key: { id }, values: { amount: { add: 5 } }, expected: { amount: 10 } };
      await adapter.update(change);
      await assert.rejects(adapter.update(change), WriteConflict);
      const rollback = new Error('Roll back the second update');
      await assert.rejects(
        adapter.transaction(async (tx) => {
          const update = await tx.update({ table, key: { id }, values: { amount: 20 } });
          assert.equal(update.affected, 1);
          throw rollback;
        }),
        rollback,
      );
      const result = await adapter.query({ table, limit: 2, offset: 0 });
      assert.deepEqual(result.rows, [{ id, amount: 15 }]);
    } finally {
      await ddl(`DROP TABLE ${table}`);
    }
  } finally {
    await adapter.close();
  }
});

test('MariaDB supports INSERT RETURNING, optimistic updates, stale write conflicts, and transaction rollback', async () => {
  const url = process.env.TABLEWALK_TEST_MARIADB;
  assert.ok(url, 'Set TABLEWALK_TEST_MARIADB to a disposable MariaDB database');
  const adapter = new MysqlAdapter(url);
  const table = 'maria_orders_' + randomUUID().replaceAll('-', '');
  const ddl = (sql: string) => adapter.poolManager().withWriter((client) => client.query(sql));
  try {
    await ddl(`CREATE TABLE ${table} (id BIGINT PRIMARY KEY, amount INT NOT NULL) ENGINE=InnoDB`);
    try {
      const schema = await adapter.introspect();
      assert.ok(schema.tables.some((entry) => entry.id === table));
      const inserted = await adapter.insert({ table, values: { id, amount: 12 } });
      assert.equal(inserted.row?.amount, 12);
      const change = { table, key: { id }, values: { amount: { add: 8 } }, expected: { amount: 12 } };
      await adapter.update(change);
      await assert.rejects(adapter.update(change), WriteConflict);
      const rollback = new Error('Roll back MariaDB transaction');
      await assert.rejects(
        adapter.transaction(async (tx) => {
          const update = await tx.update({ table, key: { id }, values: { amount: 99 } });
          assert.equal(update.affected, 1);
          throw rollback;
        }),
        rollback,
      );
      const result = await adapter.query({ table, limit: 2, offset: 0 });
      assert.deepEqual(result.rows, [{ id, amount: 20 }]);
    } finally {
      await ddl(`DROP TABLE ${table}`);
    }
  } finally {
    await adapter.close();
  }
});

test('SQL Server (MSSQL) enforces read-only by default and supports opt-in writes, conflicts, and rollback', async () => {
  const url = process.env.TABLEWALK_TEST_MSSQL;
  assert.ok(url, 'Set TABLEWALK_TEST_MSSQL to a disposable SQL Server database');
  const parsed = parseMssqlUrl(url);
  const pkg = 'mssql';
  const imported = (await import(pkg)) as {
    default?: {
      ConnectionPool: new (cfg: Record<string, unknown>) => {
        connect(): Promise<unknown>;
        request(): { query(sql: string): Promise<unknown> };
        close(): Promise<void>;
      };
    };
    ConnectionPool?: new (cfg: Record<string, unknown>) => {
      connect(): Promise<unknown>;
      request(): { query(sql: string): Promise<unknown> };
      close(): Promise<void>;
    };
  };
  const ConnectionPool = imported.ConnectionPool ?? imported.default!.ConnectionPool;
  const fixturePool = new ConnectionPool({
    server: parsed.server,
    port: parsed.port,
    user: parsed.user,
    password: parsed.password,
    database: parsed.database,
    options: { encrypt: parsed.encrypt, trustServerCertificate: parsed.trustServerCertificate },
  });
  await fixturePool.connect();
  const table = 'mssql_orders_' + randomUUID().replaceAll('-', '');
  const readOnly = new MssqlAdapter(url);
  const writable = new MssqlAdapter(url, { writable: true });
  try {
    await fixturePool
      .request()
      .query(`CREATE TABLE [dbo].[${table}] ([id] INT PRIMARY KEY, [status] NVARCHAR(32) NOT NULL, [amount] INT NOT NULL)`);
    try {
      const roSchema = await readOnly.introspect();
      const target = roSchema.tables.find((entry) => entry.name === table);
      assert.ok(target, `expected introspected MSSQL table ${table}`);
      await assert.rejects(readOnly.insert({ table: target.id, values: { id: 1, status: 'open', amount: 10 } }), Refusal);

      const wrSchema = await writable.introspect();
      assert.ok(wrSchema.tables.some((entry) => entry.id === target.id));
      await writable.insert({ table: target.id, values: { id: 1, status: 'open', amount: 10 } });
      await writable.insert({ table: target.id, values: { id: 2, status: 'closed', amount: 25 } });

      const filtered = await readOnly.query({
        table: target.id,
        filter: { groups: [[{ column: 'status', op: '=', value: 'open' }]] },
        limit: 5,
        offset: 0,
      });
      assert.deepEqual(filtered.rows, [{ id: 1, status: 'open', amount: 10 }]);

      const change = { table: target.id, key: { id: 1 }, values: { amount: 15 }, expected: { amount: 10 } };
      await writable.update(change);
      await assert.rejects(writable.update(change), WriteConflict);

      const rollback = new Error('Roll back MSSQL transaction');
      await assert.rejects(
        writable.transaction(async (tx) => {
          const updated = await tx.update({ table: target.id, key: { id: 1 }, values: { amount: 99 } });
          assert.equal(updated.affected, 1);
          throw rollback;
        }),
        rollback,
      );
      const after = await readOnly.query({
        table: target.id,
        filter: { groups: [[{ column: 'id', op: '=', value: 1 }]] },
        limit: 1,
        offset: 0,
      });
      assert.deepEqual(after.rows, [{ id: 1, status: 'open', amount: 15 }]);
    } finally {
      await fixturePool.request().query(`DROP TABLE [dbo].[${table}]`);
    }
  } finally {
    await readOnly.close();
    await writable.close();
    await fixturePool.close();
  }
});
