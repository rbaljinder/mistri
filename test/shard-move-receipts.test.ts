/**
 * A tenant moved to another shard (adapters/sharding/tenantShardMigration.ts) takes the receipts of its new records with
 * it, so one whose answer was lost before the move and is sent again after it is still saved once; and a move that has
 * switched the tenant over is never taken back. On SQLite, and on PostgreSQL where `TABLEWALK_TEST_PG` names a server.
 */
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, beforeEach, describe, test } from 'node:test';
import { connect } from '../packages/engine/src/adapters/connect.js';
import type { Adapter } from '../packages/engine/src/adapters/adapter.js';
import { recordedInsert } from '../packages/engine/src/server/recordWriteOperations.js';
import { insertOnce } from '../packages/mistri/src/adapters/receipts/insertReceipt.js';
import { provisionPostgresInsertReceipts } from '../packages/mistri/src/adapters/receipts/postgresInsertReceipt.js';
import { provisionSqliteInsertReceipts } from '../packages/mistri/src/adapters/receipts/sqliteInsertReceipt.js';
import { MemoryShardDirectory } from '../packages/mistri/src/adapters/sharding/shardDirectory.js';
import { moveTenantShard, type MoveTenantShardOptions } from '../packages/mistri/src/adapters/sharding/tenantShardMigration.js';
import { runShardCommand } from '../packages/mistri/src/server/cli/shardCommand.js';
import '../packages/mistri/src/server/stores/writeCaptures.js';
import { liveSkip } from './live.js';
import { pgClient, uuidPostgresDatabase } from './support/tenantDialects.js';

const LIVE = process.env.TABLEWALK_TEST_PG;

interface Shard {
  url: string;
  adapter: Adapter;
  provision(): Promise<unknown>;
  receipts(): Promise<string[]>;
  close(): Promise<void>;
}
const TABLE = 'CREATE TABLE task (id text PRIMARY KEY, tenant_id text NOT NULL, title text NOT NULL)';
const RECEIPTS = (table: string) =>
  `SELECT tenant || '/' || owner || '/' || value_json AS said FROM ${table} WHERE namespace = 'insert-receipt' ORDER BY 1`;

async function sqlite(): Promise<Shard> {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-shard-receipts-'));
  const url = join(dir, 'shard.db');
  const db = new DatabaseSync(url);
  db.exec(TABLE);
  const adapter = connect(url);
  return {
    url,
    adapter,
    provision: async () => provisionSqliteInsertReceipts(url),
    receipts: async () =>
      db
        .prepare(RECEIPTS('__mistri_app_setting'))
        .all()
        .map((row) => String(row.said)),
    close: async () => {
      await adapter.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
async function postgres(): Promise<Shard> {
  const owned = await uuidPostgresDatabase('tw_shard_receipts');
  const control = await pgClient(owned.url);
  await control.query(TABLE);
  const adapter = connect(owned.url);
  return {
    url: owned.url,
    adapter,
    provision: () => provisionPostgresInsertReceipts(owned.url),
    receipts: async () => (await control.query(RECEIPTS('mistri.app_setting'))).rows.map((row) => String((row as { said: string }).said)),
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
  describe(`a tenant moved between shards on ${name}`, { skip }, () => {
    let shards: Record<string, Shard> = {};
    let directory: MemoryShardDirectory;
    const closeAll = async () => {
      for (const shard of Object.values(shards)) await shard.close();
      shards = {};
    };
    beforeEach(async () => {
      await closeAll();
      shards = { north: await open(), south: await open() };
      directory = new MemoryShardDirectory({ strategy: 'directory' });
      for (const shardId of ['north', 'south']) await directory.registerShard({ shardId, label: shardId, status: 'active', weight: 1 });
      for (const tenantId of ['acme', 'globex']) await directory.placeTenant({ tenantId, shardId: 'north' });
    });
    after(closeAll);

    /** A new record from a browser's queue, saved on whichever shard the tenant is on. */
    const send = async (key: string, tenant: string, id: string, person = 'ada') => {
      const { adapter } = shards[(await directory.getTenant(tenant))!.shardId]!;
      const values = { id, tenant_id: tenant, title: key };
      return insertOnce({ key, app: 'desk', tenant, person, request: ['task', key] }, async () => {
        const saved = await recordedInsert({ adapter, connection: 'shard', journal: false }, { table: 'task', values });
        return saved.result.key;
      });
    };
    const ids = async (shard: string, tenant = 'acme') =>
      (
        await shards[shard]!.adapter.query({
          table: 'task',
          filter: { groups: [[{ column: 'tenant_id', op: '=', value: tenant }]] },
          orderBy: [{ column: 'id', direction: 'asc' }],
          limit: 50,
          offset: 0,
        })
      ).rows.map((row) => row.id);
    const move = (options: Partial<MoveTenantShardOptions> = {}) =>
      moveTenantShard({ directory, tenantId: 'acme', targetShardId: 'south', openShard: async (id) => shards[id]!.adapter, ...options });
    const provisioned = async (...names: string[]) => {
      for (const shard of names) await shards[shard]!.provision();
    };

    for (const mode of ['fenced', 'online'] as const)
      test(`a record sent again after the move is answered with the one it made (${mode})`, async () => {
        await provisioned('north', 'south');
        assert.deepEqual(await send('first', 'acme', 'a1'), { saved: { id: 'a1' } });
        await send('theirs', 'globex', 'g1');
        // As the App's own server would write it: another process, outside the transaction the copy is in.
        const elsewhere = <F extends () => Promise<void>>(write: F) => AsyncResource.bind(write);
        const moved = await move({
          mode,
          // Saved on the old shard while the first copy is made: an online move catches it up, its receipt with it.
          ...(mode === 'online' ? { onAfterCopyTable: elsewhere(async () => void (await send('during', 'acme', 'a2'))) } : {}),
        });
        assert.equal(moved.cutover, true);
        assert.deepEqual(await send('first', 'acme', 'a9'), { repeated: { id: 'a1' } });
        if (mode === 'online') assert.deepEqual(await send('during', 'acme', 'a8'), { repeated: { id: 'a2' } });
        assert.deepEqual(await ids('south'), mode === 'online' ? ['a1', 'a2'] : ['a1']);
        // Another person's, or another record, is another insert there as it was here; no other tenant's came along.
        assert.ok('saved' in (await send('first', 'acme', 'a7', 'grace')));
        assert.ok(!(await shards.south!.receipts()).some((said) => said.startsWith('globex/')));
        assert.deepEqual(await send('theirs', 'globex', 'g9'), { repeated: { id: 'g1' } });
      });

    test('a source that is retired keeps none of them, and the tenant can move back', async () => {
      await provisioned('north', 'south');
      await send('first', 'acme', 'a1');
      await send('theirs', 'globex', 'g1');
      await move({ retireSource: true });
      assert.deepEqual(await shards.north!.receipts(), ['globex/ada/{"id":"g1"}']);
      await send('second', 'acme', 'a2');
      await move({ targetShardId: 'north', retireSource: true });
      assert.deepEqual(await send('first', 'acme', 'a9'), { repeated: { id: 'a1' } });
      assert.deepEqual(await send('second', 'acme', 'a8'), { repeated: { id: 'a2' } });
      assert.deepEqual(await ids('north'), ['a1', 'a2']);
      assert.deepEqual(await shards.south!.receipts(), []);
    });

    test('a move that fails leaves none behind', async () => {
      await provisioned('north', 'south');
      await send('first', 'acme', 'a1');
      const onBeforeCutover = async () => {
        assert.equal((await shards.south!.receipts()).length, 1);
        throw new Error('stopped');
      };
      await assert.rejects(move({ onBeforeCutover }), /stopped/);
      assert.deepEqual(await shards.south!.receipts(), []);
      assert.deepEqual(await send('first', 'acme', 'a9'), { repeated: { id: 'a1' } });
      assert.deepEqual(await ids('north'), ['a1']);
    });

    test('a shard with nowhere to keep them is refused before anything is touched, and only where there are some', async () => {
      await provisioned('north');
      await send('first', 'acme', 'a1');
      const fenced: string[] = [];
      const writeFence = { acquire: async () => void fenced.push('acquire'), release: async () => void fenced.push('release') };
      await assert.rejects(move({ writeFence }), /"south".*mistri migrate stores up/s);
      assert.deepEqual(fenced, []);
      assert.equal((await directory.getTenant('acme'))?.status, 'active');
      assert.deepEqual(await ids('south'), []);
      await shards.north!.adapter.insert!({ table: 'task', values: { id: 'i1', tenant_id: 'initech', title: 'No receipt' } });
      await directory.placeTenant({ tenantId: 'initech', shardId: 'north' });
      assert.equal((await move({ tenantId: 'initech' })).cutover, true);
    });

    test('mistri shard move takes them, and says how many', async () => {
      await provisioned('north', 'south');
      await send('first', 'acme', 'a1');
      const said: string[] = [];
      const code = await runShardCommand(
        ['move', '--tenant', 'acme', '--to', 'south', '--from-url', shards.north!.url, '--to-url', shards.south!.url],
        (line) => said.push(line),
        {
          openDirectory: async () => Object.assign(Object.create(directory), { close: async () => {} }),
          writeError: (line) => said.push(line),
        },
      );
      assert.equal(code, 0, said.join('\n'));
      assert.match(said.join('\n'), /1 receipt of a new record/);
      assert.deepEqual(await send('first', 'acme', 'a9'), { repeated: { id: 'a1' } });
    });

    test('a move that has switched over is not taken back when what follows it fails', async () => {
      await shards.north!.adapter.insert!({ table: 'task', values: { id: 'a1', tenant_id: 'acme', title: 'Only copy' } });
      const release = async () => {
        throw new Error('the fence is gone');
      };
      const failed = await move({ retireSource: true, writeFence: { acquire: async () => {}, release } }).catch((error: Error) => error);
      // The source was retired: the target's rows are the only ones there are.
      assert.deepEqual(await ids('south'), ['a1']);
      assert.equal((await directory.getTenant('acme'))?.shardId, 'south');
      assert.equal((await directory.getTenant('acme'))?.status, 'active');
      assert.match(String(failed), /moved to "south".*the fence is gone/s);
    });
  });
