/**
 * A new record a browser sends again, because the answer to the first was lost, is saved once: its receipt commits
 * with it (adapters/receipts/insertReceipt.ts). On SQLite, and on PostgreSQL where `TABLEWALK_TEST_PG` names a server.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Adapter } from '../packages/engine/src/adapters/adapter.js';
import { PostgresAdapter } from '../packages/engine/src/adapters/postgres.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { recordedInsert, type LineCollection } from '../packages/engine/src/server/recordWriteOperations.js';
import { INSERT_RECEIPT_RETENTION_MS, insertOnce } from '../packages/mistri/src/adapters/receipts/insertReceipt.js';
import { provisionPostgresInsertReceipts } from '../packages/mistri/src/adapters/receipts/postgresInsertReceipt.js';
import { provisionSqliteInsertReceipts } from '../packages/mistri/src/adapters/receipts/sqliteInsertReceipt.js';
import '../packages/mistri/src/server/stores/writeCaptures.js';
import { liveSkip } from './live.js';
import { LIVE_PG as LIVE, ownedPostgresDatabase, pgControl, type Control } from './support/jobStoreEngines.js';

interface Engine {
  adapter: Adapter;
  settings: string;
  provision(): Promise<{ provisioned: boolean }>;
  exec(sql: string): Promise<void>;
  names(table: string): Promise<string[]>;
  close(): Promise<void>;
}

const TABLES = (id: string) => `
  CREATE TABLE ticket (id ${id}, name TEXT NOT NULL UNIQUE);
  CREATE TABLE part (id ${id}, ticket_id INTEGER NOT NULL REFERENCES ticket(id), name TEXT NOT NULL);`;

async function sqlite(): Promise<Engine> {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-insert-receipts-'));
  const path = join(dir, 'data.db');
  const db = new DatabaseSync(path);
  db.exec(TABLES('INTEGER PRIMARY KEY'));
  const adapter = new SqliteAdapter(path);
  return {
    adapter,
    settings: '__mistri_app_setting',
    provision: async () => provisionSqliteInsertReceipts(path),
    exec: async (sql) => void db.exec(sql),
    names: async (table) =>
      db
        .prepare(`SELECT name FROM ${table} ORDER BY id`)
        .all()
        .map((row) => String(row.name)),
    close: async () => {
      await adapter.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
async function postgres(): Promise<Engine> {
  const url = await ownedPostgresDatabase();
  const control: Control = await pgControl(url);
  await control.query(TABLES('integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY'));
  const adapter = new PostgresAdapter(url);
  return {
    adapter,
    settings: 'mistri.app_setting',
    provision: () => provisionPostgresInsertReceipts(url),
    exec: async (sql) => void (await control.query(sql)),
    names: async (table) => (await control.query(`SELECT name FROM ${table} ORDER BY id`)).rows.map((row) => String(row.name)),
    close: async () => {
      await adapter.close();
      await control.end();
    },
  };
}

for (const [name, open, skip] of [
  ['SQLite', sqlite, false],
  ['PostgreSQL', postgres, liveSkip('postgres', LIVE)],
] as const)
  describe(`insert receipts on ${name}`, { skip }, () => {
    let engine: Engine;
    before(async () => {
      engine = await open();
    });
    beforeEach(() => engine.exec('DELETE FROM part; DELETE FROM ticket;'));
    after(() => engine?.close());

    const send = (
      key: string | undefined,
      values: Record<string, string>,
      { person = 'ada', lines, before }: { person?: string; lines?: LineCollection[]; before?: () => Promise<void> } = {},
    ) =>
      insertOnce({ key, app: 'desk', person, request: { table: 'ticket', values, lines } }, async () => {
        await before?.();
        return (
          await recordedInsert(
            { adapter: engine.adapter, connection: 'receipts', journal: false },
            { table: 'ticket', values },
            undefined,
            lines,
          )
        ).result.key;
      });
    const parts = (...rows: Array<string | null>): LineCollection[] => [
      { table: 'part', whose: 'ticket_id', refers: 'id', rows: rows.map((part) => ({ values: { name: part } })) },
    ];

    test('without the store an insert is as it was, and nothing is provisioned by serving', async () => {
      assert.ok('saved' in (await send('early', { name: 'Early' })));
      await assert.rejects(send('early', { name: 'Early' }), /unique/i);
    });

    test('provisioning is explicit and idempotent', async () => {
      assert.equal((await engine.provision()).provisioned, true);
      assert.equal((await engine.provision()).provisioned, false);
    });

    test('the same request again is answered with the record it made', async () => {
      const first = await send('k1', { name: 'Printer jam' });
      assert.ok('saved' in first);
      assert.deepEqual(await send('k1', { name: 'Printer jam' }), { repeated: first.saved });
      assert.deepEqual(await engine.names('ticket'), ['Printer jam']);
    });

    test('its lines are saved with it, once', async () => {
      await send('k2', { name: 'Two parts' }, { lines: parts('Fuser', 'Roller') });
      assert.ok('repeated' in (await send('k2', { name: 'Two parts' }, { lines: parts('Fuser', 'Roller') })));
      assert.deepEqual(await engine.names('part'), ['Fuser', 'Roller']);
    });

    test('two sent at once save one, and both are told of it', async () => {
      // Both past the door before either writes.
      let waiting = 0;
      let go!: () => void;
      const both = new Promise<void>((done) => (go = done));
      const meet = async () => {
        if (++waiting === 2) go();
        await both;
      };
      const answers = await Promise.all([1, 2].map(() => send('k3', { name: 'Raced' }, { before: meet })));
      assert.deepEqual(await engine.names('ticket'), ['Raced']);
      assert.deepEqual(answers.map((answer) => Object.keys(answer)[0]).sort(), ['repeated', 'saved']);
      assert.deepEqual(...(answers.map((answer) => Object.values(answer)[0]) as [unknown, unknown]));
    });

    test('one that was refused leaves no receipt: the same request may save later', async () => {
      await assert.rejects(send('k4', { name: 'Half' }, { lines: parts(null) }));
      assert.deepEqual(await engine.names('ticket'), []);
      await send(undefined, { name: 'Taken' });
      await assert.rejects(send('k5', { name: 'Taken' }), /unique/i);
      await engine.exec("DELETE FROM ticket WHERE name = 'Taken'");
      assert.ok('saved' in (await send('k5', { name: 'Taken' })));
    });

    test('another person, another record or no key is another insert', async () => {
      assert.ok('saved' in (await send('k6', { name: 'Ada' })));
      assert.ok('saved' in (await send('k6', { name: 'Ada again' })));
      await engine.exec("UPDATE ticket SET name = 'Renamed' WHERE name = 'Ada'");
      assert.ok('saved' in (await send('k6', { name: 'Ada' }, { person: 'bob' })));
      assert.ok('saved' in (await send(undefined, { name: 'No key' })));
      assert.deepEqual(await engine.names('ticket'), ['Renamed', 'Ada again', 'Ada', 'No key']);
    });

    test('receipts past their time are let go as the same person saves', async () => {
      await send('old', { name: 'Old' });
      const past = new Date(Date.now() - INSERT_RECEIPT_RETENTION_MS - 60_000).toISOString();
      await engine.exec(`UPDATE ${engine.settings} SET updated_at = '${past}';`);
      await send('new', { name: 'New' });
      await engine.exec("DELETE FROM ticket WHERE name = 'Old'");
      assert.ok('saved' in (await send('old', { name: 'Old' })));
    });
  });
