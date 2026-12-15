/**
 * Run explicitly in multi-db CI. Missing service URLs or optional drivers must
 * fail this job. Each test owns a fresh table in its disposable test database.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Refusal, WriteConflict } from '@mistriwork/engine/adapters/adapter.js';
import { ClickhouseAdapter, parseClickhouseUrl } from '@mistriwork/engine/adapters/clickhouse.js';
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
