/**
 * A tenant's archive (server/tenant/tenantArchive.ts) carries the receipts of its new records, so one whose answer was
 * lost before the export and is sent again after the restore is still saved once. On SQLite, and on PostgreSQL where
 * `TABLEWALK_TEST_PG` names a server; as one file and as a directory. A tenant erased (tenantErase.ts) leaves none.
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, beforeEach, describe, test } from 'node:test';
import { connect } from '../packages/engine/src/adapters/connect.js';
import type { Adapter } from '../packages/engine/src/adapters/adapter.js';
import { recordedInsert } from '../packages/engine/src/server/recordWriteOperations.js';
import { insertOnce } from '../packages/mistri/src/adapters/receipts/insertReceipt.js';
import { provisionPostgresInsertReceipts } from '../packages/mistri/src/adapters/receipts/postgresInsertReceipt.js';
import { provisionSqliteInsertReceipts } from '../packages/mistri/src/adapters/receipts/sqliteInsertReceipt.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { runTenantExportCli } from '../packages/mistri/src/server/cli/tenantExportCli.js';
import { buildTenantArchive, type TenantArchive } from '../packages/mistri/src/server/tenant/tenantArchive.js';
import { collectTenantArchive, type TenantArchiveSource } from '../packages/mistri/src/server/tenant/tenantArchiveCollector.js';
import { eraseTenantData } from '../packages/mistri/src/server/tenant/tenantErase.js';
import '../packages/mistri/src/server/stores/writeCaptures.js';
import { liveSkip } from './live.js';
import { scratch } from './support/scratch.js';
import { pgClient, uuidPostgresDatabase } from './support/tenantDialects.js';

const LIVE = process.env.TABLEWALK_TEST_PG;
const TABLES = [
  'CREATE TABLE task (id text PRIMARY KEY, tenant_id text NOT NULL, title text NOT NULL)',
  'CREATE TABLE note (id text PRIMARY KEY, tenant_id text NOT NULL)',
];
const ownership = { task: { kind: 'tenant', column: 'tenant_id' }, note: { kind: 'tenant', column: 'tenant_id' } } as const;
const RECEIPTS = '__mistri_insert_receipts';

interface Place {
  url: string;
  source: TenantArchiveSource;
  adapter: Adapter;
  provision(): Promise<unknown>;
  run(sql: string): Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}
async function sqlite(dir: string, name: string): Promise<Place> {
  const url = join(dir, `${name}.db`);
  const db = new DatabaseSync(url);
  for (const sql of TABLES) db.exec(sql);
  const adapter = connect(url);
  return {
    url,
    source: { path: url },
    adapter,
    provision: async () => provisionSqliteInsertReceipts(url),
    run: async (sql) => db.prepare(sql.replaceAll('SETTINGS', '__mistri_app_setting')).all(),
    close: async () => {
      await adapter.close();
      db.close();
    },
  };
}
async function postgres(): Promise<Place> {
  const owned = await uuidPostgresDatabase('tw_archive_receipts');
  const control = await pgClient(owned.url);
  for (const sql of TABLES) await control.query(sql);
  const adapter = connect(owned.url);
  return {
    url: owned.url,
    source: { url: owned.url },
    adapter,
    provision: () => provisionPostgresInsertReceipts(owned.url),
    run: async (sql) => (await control.query(sql.replaceAll('SETTINGS', 'mistri.app_setting'))).rows as Record<string, unknown>[],
    close: async () => {
      await adapter.close();
      await control.end();
      await owned.drop();
    },
  };
}

for (const [name, open, skip] of [
  ['SQLite', sqlite, false],
  ['PostgreSQL', postgres, liveSkip('postgres', LIVE)],
] as const)
  describe(`a tenant's archive on ${name}`, { skip }, () => {
    let from: Place, to: Place;
    let places: Place[] = [];
    const closeAll = async () => {
      for (const place of places) await place.close();
      places = [];
    };
    let dir = '';
    beforeEach(async (t) => {
      await closeAll();
      dir = scratch(t as never, 'mistri-archive-receipts-').directory;
      places = [(from = await open(dir, 'from')), (to = await open(dir, 'to'))];
      await from.provision();
    });
    after(closeAll);

    const send = (place: Place, key: string, id: string, { tenant = 'acme', person = 'ada', app = 'desk' } = {}) =>
      insertOnce({ key, app, tenant, person, request: ['task', key] }, async () => {
        const values = { id, tenant_id: tenant, title: key };
        const saved = await recordedInsert({ adapter: place.adapter, connection: 'c', journal: false }, { table: 'task', values });
        return saved.result.key;
      });
    const ids = async (place: Place) => (await place.run('SELECT id FROM task ORDER BY id')).map((row) => row.id);
    const collect = (place: Place, more: object = {}) =>
      collectTenantArchive({
        app: 'desk',
        tenantId: 'acme',
        ownership,
        source: place.source,
        exportedAt: '2026-06-01T00:00:00.000Z',
        ...more,
      });
    const exported = async (format: 'json' | 'dir') => {
      const out = join(dir, `out-${format}`);
      const said: string[] = [];
      const fail = (why: string) => (said.push(why), 1);
      const code = await runTenantExportCli({
        app: 'desk',
        tenantId: 'acme',
        ownership,
        source: from.source,
        out,
        format,
        write: (line) => said.push(line),
        fail,
      });
      assert.equal(code, 0, said.join('\n'));
      return out;
    };
    const imported = async (file: string) => {
      const said: string[] = [];
      const code = await runTenantCommand(['import', '--file', file, '--target', to.url, '--json'], (line) => said.push(line));
      return {
        code,
        ...(JSON.parse(said.join('\n')) as {
          ok: boolean;
          error?: string;
          totalImportedRows: number;
          tableOrder: string[];
          insertReceipts?: number;
        }),
      };
    };

    for (const format of ['json', 'dir'] as const)
      test(`a record sent again after the restore is answered with the one it made (${format})`, async () => {
        await to.provision();
        assert.ok('saved' in (await send(from, 'first', 'a1')));
        await send(from, 'theirs', 'g1', { tenant: 'globex' });
        await send(from, 'elsewhere', 'a2', { app: 'other' });
        const out = await exported(format);
        const verified: string[] = [];
        assert.equal(await runTenantCommand(['verify-archive', out], (line) => verified.push(line)), 0, verified.join('\n'));
        const done = await imported(out);
        assert.equal(done.ok, true, done.error);
        assert.deepEqual([done.tableOrder, done.totalImportedRows, done.insertReceipts], [['note', 'task'], 2, 1]);
        assert.deepEqual(await send(to, 'first', 'a9'), { repeated: { id: 'a1' } });
        // Another tenant's, and another App's, stayed where they were.
        const kept = await to.run("SELECT app, tenant FROM SETTINGS WHERE namespace = 'insert-receipt'");
        assert.deepEqual(
          kept.map((row) => ({ ...row })),
          [{ app: 'desk', tenant: 'acme' }],
        );
        assert.deepEqual(await ids(to), ['a1', 'a2']);
        // Restored exactly: exported again, it is the same archive. Imported again, it changes nothing.
        const again = await collect(to);
        assert.deepEqual(again.manifest.tables, (await collect(from)).manifest.tables);
        assert.equal((await imported(out)).ok, true);
        assert.deepEqual((await collect(to)).files, again.files);
      });

    test('a target with nowhere to keep them is refused with nothing written, unless they are all out of date', async () => {
      await send(from, 'first', 'a1');
      const refused = await imported(await exported('json'));
      assert.equal(refused.code, 1);
      assert.match(refused.error ?? '', /mistri migrate stores up/);
      assert.deepEqual(await ids(to), []);
      await from.run("UPDATE SETTINGS SET updated_at = '2020-01-01T00:00:00.000Z' WHERE namespace = 'insert-receipt'");
      const old = await imported(await exported('json'));
      assert.equal(old.ok, true, old.error);
      assert.deepEqual(await ids(to), ['a1']);
    });

    test('an import that fails keeps none of them', async () => {
      await to.provision();
      await send(from, 'first', 'a1');
      const archive = await collect(from);
      const lines = (table: string) =>
        (archive.files[table] ?? '')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      const out = join(dir, 'broken.json');
      const broken = buildTenantArchive({
        app: 'desk',
        tenant: 'acme',
        tables: [
          { name: 'task', rows: lines('task') },
          { name: RECEIPTS, rows: [...lines(RECEIPTS), { ...lines(RECEIPTS)[0], key: 'k2', value_json: 'not json' }] },
        ],
      });
      writeFileSync(out, JSON.stringify(broken));
      assert.equal((await imported(out)).ok, false);
      assert.deepEqual(await ids(to), []);
      assert.deepEqual(await to.run('SELECT key FROM SETTINGS'), []);
    });

    test('some of the tables, or a database that keeps none, exports as it did', async () => {
      await send(from, 'first', 'a1');
      const names = async (made: Promise<TenantArchive>) => (await made).manifest.tables.map((table) => table.name);
      // A receipt does not say which table its record is in: with only some of them, it could name a record that is not there.
      assert.deepEqual(await names(collect(from, { tables: ['task'] })), ['task']);
      assert.deepEqual(await names(collect(from, { tables: ['task', 'note'] })), [RECEIPTS, 'note', 'task']);
      assert.deepEqual(await names(collect(to)), ['note', 'task']);
      await to.provision();
      assert.deepEqual(await names(collect(to)), ['note', 'task']);
      // Not among the rows the limits are for, and never without one of their own.
      assert.deepEqual(await names(collect(from, { maxRows: 1, maxRowsPerTable: 1 })), [RECEIPTS, 'note', 'task']);
      await from.run('DELETE FROM task');
      await send(from, 'second', 'a2');
      await assert.rejects(collect(from, { maxRows: 1 }), /receipts of new records.*--format dir/s);
      const manifest = JSON.parse(readFileSync(join(await exported('dir'), 'manifest.json'), 'utf8')) as TenantArchive['manifest'];
      assert.equal(manifest.tables.find((table) => table.name === RECEIPTS)?.rowCount, 2);
    });

    const erase = (more: object = {}) =>
      eraseTenantData({
        app: 'desk',
        tenantId: 'acme',
        ownership,
        target: from.url,
        confirm: 'acme',
        erasedAt: '2026-06-01T00:00:00.000Z',
        ...more,
      });

    test('an erased tenant leaves none behind, and a record its older archive does not have is saved when sent again', async () => {
      await send(from, 'first', 'a1');
      const before = await collect(from);
      await send(from, 'later', 'a2');
      await send(from, 'elsewhere', 'a3', { app: 'other' });
      await send(from, 'theirs', 'g1', { tenant: 'globex' });
      const preview = await erase({ dryRun: true });
      assert.equal(preview.insertReceiptsDeleted, 3);
      assert.equal((await from.run('SELECT key FROM SETTINGS')).length, 4);
      const erased = await erase();
      assert.equal(erased.insertReceiptsDeleted, 3);
      const left = await from.run("SELECT tenant FROM SETTINGS WHERE namespace = 'insert-receipt'");
      assert.deepEqual(
        left.map((row) => row.tenant),
        ['globex'],
      );
      assert.deepEqual(await ids(from), ['g1']);
      // The count is under the signed digest, and an erasure that had none is digested as it was.
      const none = await erase();
      assert.ok(!('insertReceiptsDeleted' in none));
      assert.notEqual(none.receiptSha256, erased.receiptSha256);

      const file = join(dir, 'before.json');
      writeFileSync(file, JSON.stringify(before));
      assert.equal(await runTenantCommand(['import', '--file', file, '--target', from.url], () => {}), 0);
      assert.deepEqual(await send(from, 'first', 'a9'), { repeated: { id: 'a1' } });
      assert.ok('saved' in (await send(from, 'later', 'a2')));
      assert.deepEqual(await ids(from), ['a1', 'a2', 'g1']);
    });

    test('an erasure that says it is done has erased, where the database keeps no receipts and no comments', async () => {
      await to.run("INSERT INTO task VALUES ('a1', 'acme', 'Here')");
      const erased = await erase({ target: to.url, includeComments: true });
      assert.equal(erased.totalRowsDeleted, 1);
      assert.deepEqual(await ids(to), []);
    });
  });
