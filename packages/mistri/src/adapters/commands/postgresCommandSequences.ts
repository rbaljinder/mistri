/**
 * The command sequence store on PostgreSQL: the SQLite store's table (see
 * commandSequences.ts), in `public` under the reserved prefix, attested the
 * way the journal is — against the catalog description its DDL produces.
 * The upsert takes the sequence row's lock until the command's transaction
 * ends, so a second command asking for the same sequence waits for the first
 * to commit or roll back, and then takes the next number or the same one.
 */
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { APP_SETTING_TABLE, ensurePostgresAppSettingTable, postgresAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { ensurePostgresStoreMeta, postgresStoreMetaReady, postgresStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import {
  COMMAND_SEQUENCE_NAMESPACE,
  COMMAND_SEQUENCE_STORE_ID,
  COMMAND_SEQUENCE_VERSION,
  CommandSequenceUnavailable,
  sequenceNumber,
  sequenceOwner,
  sequenceSettingKey,
  type CommandSequenceKey,
} from './commandSequences.js';

const q = runtimeTable('postgres', APP_SETTING_TABLE);

/** The store: shared `store_meta` and `app_setting` tables, and the sequence version row. */
async function assertPostgresCommandSequences(client: PgQuery): Promise<void> {
  const meta = await postgresStoreMetaReady(client, COMMAND_SEQUENCE_STORE_ID, COMMAND_SEQUENCE_VERSION);
  if (!meta || meta.bindingJson !== null || meta.immutable || !(await postgresAppSettingTableReady(client))) {
    throw new CommandSequenceUnavailable(
      layoutRefusal(
        'The command sequence store',
        await postgresStoreMetaVersion(client, COMMAND_SEQUENCE_STORE_ID),
        COMMAND_SEQUENCE_VERSION,
      ),
    );
  }
}

/** Inside the journal migration's transaction and lock: create where missing, then attest. */
export async function provisionPostgresCommandSequences(client: PgQuery): Promise<boolean> {
  let created = false;
  try {
    created = (await ensurePostgresStoreMeta(client, COMMAND_SEQUENCE_STORE_ID, COMMAND_SEQUENCE_VERSION)).created;
    await ensurePostgresAppSettingTable(client);
  } catch {
    throw new CommandSequenceUnavailable(
      layoutRefusal(
        'The command sequence store',
        await postgresStoreMetaVersion(client, COMMAND_SEQUENCE_STORE_ID),
        COMMAND_SEQUENCE_VERSION,
      ),
    );
  }
  await assertPostgresCommandSequences(client);
  return created;
}

/** The next number, in the caller's open transaction: one past the count, and never below `least` (see commandSequences.ts). */
export async function nextPostgresCommandNumber(client: PgQuery, key: CommandSequenceKey, least: number): Promise<number> {
  await assertPostgresCommandSequences(client);
  const result = await client.query(
    `INSERT INTO ${q} AS s (namespace, app, tenant, owner, key, value_json, revision, updated_at)
    VALUES ($1, $2, $3, $4, $5, '{}', $6, $7)
    ON CONFLICT (namespace, app, tenant, owner, key)
    DO UPDATE SET revision = GREATEST(s.revision + 1, EXCLUDED.revision), updated_at = EXCLUDED.updated_at
    RETURNING revision`,
    [
      COMMAND_SEQUENCE_NAMESPACE,
      key.appId,
      key.namespace[3],
      sequenceOwner(key.namespace),
      sequenceSettingKey(key.name, key.per),
      least,
      new Date().toISOString(),
    ],
  );
  return sequenceNumber(result.rows[0]?.revision);
}
