/**
 * A read answered from what is kept is the read the file would answer
 * (adapters/sqliteKeptReads.ts): one commit by anyone — this adapter, another
 * handle, another process — forgets it, and a statement that reads anything
 * besides the file is asked every time.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { KeptReads } from '../packages/engine/src/adapters/sqliteKeptReads.js';

function fixture(journal: 'wal' | 'delete' = 'delete') {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-kept-reads-'));
  const file = join(directory, 'rows.db');
  const writer = new DatabaseSync(file);
  writer.exec(`PRAGMA journal_mode = ${journal};
    CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT, n INTEGER, doc TEXT);
    CREATE VIEW recent AS SELECT id, name, random() % 100 AS n FROM item;
    INSERT INTO item (id, name, n) VALUES (1, 'one', 1), (2, 'two', 9007199254740993);`);
  return { file, writer, done: () => (writer.close(), rmSync(directory, { recursive: true, force: true })) };
}

/** How often each statement reached the file. */
function counted(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  const kept = new KeptReads(db);
  let ran = 0;
  const read = (sql: string, ...params: (string | number | bigint | null | Uint8Array)[]) =>
    kept.through(sql, params, () => {
      ran++;
      return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    });
  const runs = async (times: number, sql: string, ...params: Parameters<typeof read> extends [string, ...infer P] ? P : never) => {
    const before = ran;
    for (let i = 0; i < times; i++) await read(sql, ...params);
    return ran - before;
  };
  return { read, runs, close: () => db.close() };
}

for (const journal of ['delete', 'wal'] as const) {
  test(`a commit by any other connection is read at once (${journal})`, async () => {
    const f = fixture(journal);
    const c = counted(f.file);
    try {
      const sql = 'SELECT name FROM item WHERE id = ?';
      assert.equal(await c.runs(5, sql, 1), 2, 'kept from the second time');
      f.writer.exec("UPDATE item SET name = 'changed' WHERE id = 1");
      assert.equal((await c.read(sql, 1))[0]!.name, 'changed');
      await c.runs(3, sql, 1);
      // An open transaction elsewhere is not a commit; its commit is.
      f.writer.exec("BEGIN; UPDATE item SET name = 'later' WHERE id = 1");
      if (journal === 'wal') assert.equal((await c.read(sql, 1))[0]!.name, 'changed');
      f.writer.exec('COMMIT');
      assert.equal((await c.read(sql, 1))[0]!.name, 'later');
      await c.runs(3, sql, 1);
      execFileSync(process.execPath, [
        '-e',
        `new (require('node:sqlite').DatabaseSync)(${JSON.stringify(f.file)}).exec("UPDATE item SET name = 'elsewhere' WHERE id = 1")`,
      ]);
      assert.equal((await c.read(sql, 1))[0]!.name, 'elsewhere');
    } finally {
      c.close();
      f.done();
    }
  });
}

test('a statement that reads the clock, chance or a view is asked every time', async () => {
  const f = fixture();
  const c = counted(f.file);
  try {
    for (const sql of [
      'SELECT random() % 100 AS n FROM item',
      "SELECT datetime('now') AS at",
      'SELECT CURRENT_TIMESTAMP AS at',
      'SELECT date() AS at',
      "SELECT strftime('%s') AS at",
      'SELECT n FROM "recent"',
      'SELECT n FROM Recent',
    ])
      assert.equal(await c.runs(4, sql), 4, sql);
    assert.equal(await c.runs(4, 'SELECT datetime(?) AS at', 'now'), 4);
    assert.equal(await c.runs(4, 'SELECT length(?) AS n', new Uint8Array(3)), 4);
    // What is a view now was not when the text was first seen.
    assert.equal(await c.runs(4, 'SELECT count(*) AS n FROM item'), 2);
    f.writer.exec('ALTER TABLE item RENAME TO kept; CREATE VIEW item AS SELECT *, random() % 100 AS r FROM kept');
    assert.equal(await c.runs(4, 'SELECT count(*) AS n FROM item'), 4);
  } finally {
    c.close();
    f.done();
  }
});

test('values that read alike are different questions', async () => {
  const f = fixture();
  const c = counted(f.file);
  try {
    const sql = 'SELECT typeof(?) AS t, ? AS v';
    for (let round = 0; round < 3; round++) {
      assert.equal((await c.read(sql, 1n, 'a'))[0]!.t, 'integer');
      assert.equal((await c.read(sql, '1', 'a'))[0]!.t, 'text');
      assert.equal((await c.read(sql, null, 'a'))[0]!.t, 'null');
      assert.equal((await c.read(sql, 'a\0s1:b', 'c'))[0]!.v, 'c');
      assert.equal((await c.read(sql, 'a', 'b\0s1:c'))[0]!.v, 'b\0s1:c');
    }
  } finally {
    c.close();
    f.done();
  }
});

test('an answer too large to hold is read again, and what is held stays bounded', async () => {
  const f = fixture();
  const c = counted(f.file);
  try {
    f.writer.prepare('UPDATE item SET doc = ? WHERE id = 1').run('x'.repeat(400_000));
    assert.equal(await c.runs(4, 'SELECT doc FROM item'), 4);
    assert.equal(await c.runs(4, 'SELECT id FROM item WHERE id = ?', 1), 2);
    for (let i = 0; i < 1200; i++) await c.read('SELECT id FROM item WHERE id = ?', i + 10);
    assert.equal(await c.runs(1, 'SELECT id FROM item WHERE id = ?', 1), 1, 'the oldest went first');
  } finally {
    c.close();
    f.done();
  }
});

test("the adapter's own write is read back, and a caller may change the rows it was handed", async () => {
  const f = fixture();
  const adapter = new SqliteAdapter(f.file);
  try {
    const ask = () => adapter.query({ table: 'item', columns: ['id', 'name', 'n'], limit: 10, offset: 0 });
    await ask();
    const second = await ask();
    second.rows[0]!.name = 'scribbled';
    second.rows.pop();
    const third = await ask();
    assert.deepEqual(third.rows, [
      { id: 1, name: 'one', n: 1 },
      { id: 2, name: 'two', n: '9007199254740993' },
    ]);
    await adapter.update({ table: 'item', key: { id: 1 }, values: { name: 'saved' } });
    assert.equal((await ask()).rows[0]!.name, 'saved');
    assert.equal(await adapter.count('item'), 2);
    assert.equal(await adapter.count('item'), 2);
    f.writer.exec('DELETE FROM item WHERE id = 2');
    assert.equal(await adapter.count('item'), 1);
  } finally {
    await adapter.close();
    f.done();
  }
});
