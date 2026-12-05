/**
 * The SQLite FTS5 search pack (packages/search-sqlite): a provider that holds
 * its index in a file, on Node's built-in `node:sqlite`, and answers the
 * same seam the memory provider and the Typesense pack do — ensureCollection,
 * upsert, remove, search with an optional exact-match scope. A phrase hit is
 * asked beside each word hit, an earlier declared field weighs more than a
 * later one, ties fall to the key, a field added later rebuilds the table
 * (FTS5 tables cannot be altered), and a file reopened after a close still
 * holds its documents.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sqliteSearch, sqliteSearchConnectionOf, SqliteFtsIndex } from '@mistriwork/search-sqlite';

describe('the SQLite search pack', () => {
  test('only a configured connection has an index, and a bad entry is refused', () => {
    const provider = sqliteSearch([{ name: 'fts', file: ':memory:' }]);
    assert.ok(provider.index('fts'));
    assert.equal(provider.index('search'), undefined);
    assert.equal(provider.index('memory'), undefined);
    assert.throws(
      () =>
        sqliteSearch([
          { name: 'fts', file: ':memory:' },
          { name: 'fts', file: ':memory:' },
        ]),
      /already configured/,
    );
    assert.throws(() => sqliteSearchConnectionOf({ name: 'fts' }, 'connection "fts"'), /has no "file"/);
    assert.throws(
      () => sqliteSearchConnectionOf({ name: 'fts', file: './search.db', url: 'https://x' }, 'connection "fts"'),
      /does not take/,
    );
    assert.throws(
      () => sqliteSearchConnectionOf({ name: 'fts', file: './search.db', collectionPrefix: '9bad' }, 'connection "fts"'),
      /collectionPrefix/,
    );
    provider.close();
  });

  test('phrase and word hits, field order, scope, remove, limit, and a collection never indexed', async () => {
    const provider = sqliteSearch([{ name: 'fts', file: ':memory:' }]);
    const index = provider.index('fts')!;
    assert.equal(index.collectionPrefix, 'mistri');
    await index.ensureCollection('mistri_test_app_task', ['name', 'note']);
    await index.upsert('mistri_test_app_task', { id: '1', name: 'Stone countertop', note: 'Kitchen remodel' });
    await index.upsert('mistri_test_app_task', { id: '2', name: 'Stone path', note: 'Garden' });
    await index.upsert('mistri_test_app_task', { id: '3', name: 'Wooden deck', note: 'Stone steps' });
    const hits = await index.search('mistri_test_app_task', 'stone', ['name', 'note'], 10);
    assert.deepEqual([...hits].sort(), ['1', '2', '3']);
    // bm25, not the memory provider's strict field order: the same query
    // answers in the same order twice, and a word held by one record only
    // finds that record whichever field holds it.
    assert.deepEqual(await index.search('mistri_test_app_task', 'stone', ['name', 'note'], 10), hits);
    assert.deepEqual(await index.search('mistri_test_app_task', 'countertop', ['name', 'note'], 10), ['1']);
    assert.deepEqual(await index.search('mistri_test_app_task', 'steps', ['name', 'note'], 10), ['3']);
    assert.deepEqual(await index.search('mistri_test_app_task', 'stone countertop', ['name', 'note'], 10), ['1', '3', '2']);
    // The phrase is asked beside each word, not instead of them: the record
    // holding the phrase leads, and the word-only records still answer.
    assert.deepEqual(await index.search('mistri_test_app_task', 'stone', ['name', 'note'], 10, { field: 'note', value: 'Garden' }), ['2']);
    assert.deepEqual(
      await index.search('mistri_test_app_task', 'stone', ['name', 'note'], 10, { field: 'mistri_tenant', value: 'nope' }),
      [],
    );
    assert.equal((await index.search('mistri_test_app_task', 'stone', ['name', 'note'], 2)).length, 2);
    await index.remove('mistri_test_app_task', '2');
    assert.deepEqual((await index.search('mistri_test_app_task', 'stone', ['name', 'note'], 10)).sort(), ['1', '3']);
    assert.deepEqual(await index.search('mistri_test_app_task', 'nope', ['name', 'note'], 10), []);
    assert.deepEqual(await index.search('mistri_test_app_task', '', ['name'], 10), []);
    assert.deepEqual(await index.search('never-indexed', 'stone', ['name'], 10), []);
    await index.remove('never-indexed', '9');
    provider.close();
  });

  test('a field added later rebuilds the table and keeps the rows already indexed', async () => {
    const provider = sqliteSearch([{ name: 'fts', file: ':memory:' }]);
    const index = provider.index('fts')!;
    await index.ensureCollection('mistri_test_app_task', ['name']);
    await index.upsert('mistri_test_app_task', { id: '1', name: 'Stone countertop' });
    await index.ensureCollection('mistri_test_app_task', ['name', 'note']);
    await index.upsert('mistri_test_app_task', { id: '2', name: 'Wooden deck', note: 'Stone steps' });
    assert.deepEqual((await index.search('mistri_test_app_task', 'stone', ['name', 'note'], 10)).sort(), ['1', '2']);
    assert.deepEqual(await index.search('mistri_test_app_task', 'countertop', ['name', 'note'], 10), ['1']);
    provider.close();
  });

  test('an earlier declared field weighs more than a later one when the word is equally rare in both', async () => {
    const provider = sqliteSearch([{ name: 'fts', file: ':memory:' }]);
    const index = provider.index('fts')!;
    await index.ensureCollection('mistri_test_app_task', ['name', 'note']);
    for (let i = 0; i < 20; i++) await index.upsert('mistri_test_app_task', { id: `f${i}`, name: 'common common', note: 'common common' });
    await index.upsert('mistri_test_app_task', { id: '1', name: 'quarry common', note: 'common common' });
    await index.upsert('mistri_test_app_task', { id: '2', name: 'common common', note: 'quarry common' });
    assert.deepEqual(await index.search('mistri_test_app_task', 'quarry', ['name', 'note'], 10), ['1', '2']);
    provider.close();
  });

  test('a tenant scope is an exact match on the tenant column', async () => {
    const provider = sqliteSearch([{ name: 'fts', file: ':memory:' }]);
    const index = provider.index('fts')!;
    await index.ensureCollection('mistri_test_app_task', ['name']);
    await index.upsert('mistri_test_app_task', { id: '1', name: 'Stone countertop', mistri_tenant: 'tenant-a' });
    await index.upsert('mistri_test_app_task', { id: '2', name: 'Stone path', mistri_tenant: 'tenant-b' });
    assert.deepEqual(await index.search('mistri_test_app_task', 'stone', ['name'], 10, { field: 'mistri_tenant', value: 'tenant-a' }), [
      '1',
    ]);
    assert.deepEqual(await index.search('mistri_test_app_task', 'stone', ['name'], 10, { field: 'mistri_tenant', value: 'tenant-b' }), [
      '2',
    ]);
    provider.close();
  });

  test('a tenant App passes its tenant field in, and the table still names it once', async () => {
    /* Core passes the tenant field in with the declared fields
       (appSearchRuntime.ts); the definition appends it once, so
       ensureCollection drops it first — naming it twice refused the
       create, on every tenant App. */
    const db = new DatabaseSync(':memory:');
    const index = new SqliteFtsIndex(db, 'mistri');
    await index.ensureCollection('mistri_test_app_task', ['name', 'mistri_tenant']);
    const columns = db.prepare(`SELECT name FROM pragma_table_info(?)`).all('mistri_test_app_task') as Array<{ name: string }>;
    assert.equal(columns.filter((column) => column.name === 'mistri_tenant').length, 1);
    await index.upsert('mistri_test_app_task', { id: '1', name: 'Stone countertop', mistri_tenant: 'tenant-a' });
    await index.upsert('mistri_test_app_task', { id: '2', name: 'Stone path', mistri_tenant: 'tenant-b' });
    assert.deepEqual(await index.search('mistri_test_app_task', 'stone', ['name'], 10, { field: 'mistri_tenant', value: 'tenant-a' }), [
      '1',
    ]);
    db.close();
  });

  test('updates, removes and re-upserts keep one row per key, across a rebuild', async () => {
    const db = new DatabaseSync(':memory:');
    const index = new SqliteFtsIndex(db, 'mistri');
    const table = 'mistri_test_app_task';
    await index.ensureCollection(table, ['name']);
    for (let i = 0; i < 15; i++) await index.upsert(table, { id: `m${i}`, name: `Marble slab ${i}` });
    for (let i = 0; i < 15; i++) await index.upsert(table, { id: `g${i}`, name: `Granite slab ${i}` });
    /* Updates reuse their rowids; removes drop their map rows. */
    for (let i = 0; i < 5; i++) await index.upsert(table, { id: `m${i}`, name: `Marble tile ${i}` });
    for (let i = 0; i < 14; i++) await index.remove(table, `g${i}`);
    /* A field added later rebuilds the table; rowids travel with the rows,
       so the map still names the same rows after the rename. */
    await index.ensureCollection(table, ['name', 'note']);
    await index.upsert(table, { id: 'g14', name: 'Granite slab 14', note: 'Veined' });
    const keys = db.prepare(`SELECT COUNT(*) AS count FROM "${table}__keys"`).get() as { count: number };
    assert.equal(keys.count, 16);
    const hits = await index.search(table, 'marble', ['name'], 50);
    assert.equal(hits.length, 15);
    assert.equal(new Set(hits).size, 15);
    assert.deepEqual([...hits].sort(), Array.from({ length: 15 }, (_, i) => `m${i}`).sort());
    db.close();
  });

  test("two tenants whose records share an id hold two documents; a scoped remove drops only that tenant's", async () => {
    const db = new DatabaseSync(':memory:');
    const index = new SqliteFtsIndex(db, 'mistri');
    const table = 'mistri_test_app_task';
    await index.ensureCollection(table, ['name', 'mistri_tenant']);
    await index.upsert(table, { id: '1', name: 'Stone countertop', mistri_tenant: 'tenant-a' });
    await index.upsert(table, { id: '1', name: 'Stone path', mistri_tenant: 'tenant-b' });
    assert.deepEqual(await index.search(table, 'countertop', ['name'], 10, { field: 'mistri_tenant', value: 'tenant-a' }), ['1']);
    assert.deepEqual(await index.search(table, 'path', ['name'], 10, { field: 'mistri_tenant', value: 'tenant-b' }), ['1']);
    // The same tenant's second write replaces its document and leaves the other tenant's alone.
    await index.upsert(table, { id: '1', name: 'Granite slab', mistri_tenant: 'tenant-a' });
    assert.deepEqual(await index.search(table, 'countertop', ['name'], 10), []);
    assert.deepEqual(await index.search(table, 'path', ['name'], 10), ['1']);
    await index.remove(table, '1', { field: 'mistri_tenant', value: 'tenant-a' });
    assert.deepEqual(await index.search(table, 'granite', ['name'], 10), []);
    assert.deepEqual(await index.search(table, 'path', ['name'], 10), ['1']);
    await index.remove(table, '1');
    assert.deepEqual(await index.search(table, 'path', ['name'], 10), []);
    db.close();
  });

  test('a new key is written once, in one transaction, with its rowid in the map', async () => {
    const db = new DatabaseSync(':memory:');
    const index = new SqliteFtsIndex(db, 'mistri');
    const table = 'mistri_test_app_task';
    await index.ensureCollection(table, ['name']);
    // A failed insert (the column count is right, the value is not bindable) rolls back whole: no row, no map entry.
    await assert.rejects(() => index.upsert(table, { id: 'x', name: Symbol('nope') as unknown as string }));
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number }).count, 0);
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM "${table}__keys"`).get() as { count: number }).count, 0);
    await index.upsert(table, { id: 'x', name: 'Marble' });
    await index.upsert(table, { id: 'x', name: 'Marble again' });
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number }).count, 1);
    db.close();
  });

  test('a field named like an SQL keyword is a column; rank and rowid are refused by name', async () => {
    const db = new DatabaseSync(':memory:');
    const index = new SqliteFtsIndex(db, 'mistri');
    const table = 'mistri_test_app_task';
    await index.ensureCollection(table, ['group', 'order']);
    await index.upsert(table, { id: '1', group: 'Stone', order: 'First' });
    // A rebuild copies the columns by quoted name too.
    await index.ensureCollection(table, ['group', 'order', 'index']);
    assert.deepEqual(await index.search(table, 'stone', ['group'], 10), ['1']);
    assert.deepEqual(await index.search(table, 'first', ['order'], 10), ['1']);
    await assert.rejects(() => index.ensureCollection('mistri_other', ['rank']), /reserves/);
    await assert.rejects(() => index.ensureCollection('mistri_other', ['name', 'RowID']), /reserves/);
    db.close();
  });

  test('a file survives a close and reopen, and a second provider over it reads the same index', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-search-sqlite-'));
    try {
      const file = join(dir, 'search.db');
      const first = sqliteSearch([{ name: 'fts', file, collectionPrefix: 'acme' }]);
      const index = first.index('fts')!;
      assert.equal(index.collectionPrefix, 'acme');
      await index.ensureCollection('acme_test_app_task', ['name']);
      await index.upsert('acme_test_app_task', { id: '7', name: 'Stone countertop' });
      first.close();
      const second = sqliteSearch([{ name: 'fts', file, collectionPrefix: 'acme' }]);
      assert.deepEqual(await second.index('fts')!.search('acme_test_app_task', 'stone', ['name'], 10), ['7']);
      second.close();
      // The file is opened in WAL, so a reader and a writer do not wait on each other.
      const probe = new DatabaseSync(file);
      assert.equal((probe.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
      probe.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a name that is not word characters is refused, never quoted into SQL', async () => {
    const provider = sqliteSearch([{ name: 'fts', file: ':memory:' }]);
    const index = provider.index('fts')!;
    await assert.rejects(() => index.ensureCollection('bad-name; DROP TABLE x', ['name']), /not a name/);
    await assert.rejects(() => index.ensureCollection('ok', ['na me']), /not a name/);
    assert.deepEqual(await index.search('bad-name; DROP TABLE x', 'stone', ['name'], 10), []);
    provider.close();
  });

  test('upsertBatch indexes and updates documents in one transaction with tenant isolation', async () => {
    const db = new DatabaseSync(':memory:');
    const index = new SqliteFtsIndex(db, 'mistri');
    const table = 'mistri_test_app_batch';
    await index.ensureCollection(table, ['name', 'note', 'mistri_tenant']);
    await index.upsertBatch(table, [
      { id: '1', name: 'Oak table', note: 'Dining room', mistri_tenant: 't-a' },
      { id: '2', name: 'Oak chair', note: 'Living room', mistri_tenant: 't-a' },
      { id: '1', name: 'Oak bench', note: 'Entryway', mistri_tenant: 't-b' },
    ]);
    assert.deepEqual((await index.search(table, 'oak', ['name', 'note'], 10, { field: 'mistri_tenant', value: 't-a' })).sort(), ['1', '2']);
    assert.deepEqual(await index.search(table, 'oak', ['name', 'note'], 10, { field: 'mistri_tenant', value: 't-b' }), ['1']);
    // Updating id=1 in t-a via upsertBatch replaces only t-a's copy.
    await index.upsertBatch(table, [{ id: '1', name: 'Walnut table', note: 'Dining room', mistri_tenant: 't-a' }]);
    assert.deepEqual(await index.search(table, 'walnut', ['name', 'note'], 10, { field: 'mistri_tenant', value: 't-a' }), ['1']);
    assert.deepEqual(await index.search(table, 'oak', ['name', 'note'], 10, { field: 'mistri_tenant', value: 't-a' }), ['2']);
    assert.deepEqual(await index.search(table, 'oak', ['name', 'note'], 10, { field: 'mistri_tenant', value: 't-b' }), ['1']);
    db.close();
  });
});
