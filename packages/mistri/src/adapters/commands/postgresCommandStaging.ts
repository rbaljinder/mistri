/**
 * The store of files held for commands on PostgreSQL: the SQLite store's
 * table (see commandStaging.ts), in the runtime schema, attested the way the
 * journal is — against the catalog description its DDL produces. A take
 * deletes the rows in the command's transaction, so a second command sent
 * the same id waits for the first and then finds nothing.
 */
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { APP_BLOB_TABLE, ensurePostgresAppBlobTable, postgresAppBlobTableReady } from '@mistriwork/engine/adapters/appBlob.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { ensurePostgresStoreMeta, postgresStoreMetaReady, postgresStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import {
  COMMAND_STAGED_KIND,
  COMMAND_STAGED_STORE_ID,
  COMMAND_STAGED_VERSION,
  CommandStagingUnavailable,
  STAGED_SWEEP,
  StagedFileRefused,
  StagedFilesFull,
  checkStagedRow,
  checkStagedTake,
  stagedMetaJson,
  type StagedFileRow,
  type StagedLimits,
  type StagedNamespace,
  type StagedTake,
  type TakenFile,
} from './commandStaging.js';

const q = runtimeTable('postgres', APP_BLOB_TABLE);
/* The place's own count (commandStaging.ts PLACE): $3..$6 are tenantId, storeId, sourceId, realm. */
const PLACE = `tenant = $3 AND (meta_json::jsonb)->>'store_id' = $4 AND (meta_json::jsonb)->>'source_id' = $5 AND (meta_json::jsonb)->>'realm' = $6`;

async function assertPostgresCommandStaging(client: PgQuery): Promise<void> {
  const meta = await postgresStoreMetaReady(client, COMMAND_STAGED_STORE_ID, COMMAND_STAGED_VERSION);
  if (!meta || meta.bindingJson !== null || meta.immutable || !(await postgresAppBlobTableReady(client))) {
    throw new CommandStagingUnavailable(
      layoutRefusal(
        'The store of files held for commands',
        await postgresStoreMetaVersion(client, COMMAND_STAGED_STORE_ID),
        COMMAND_STAGED_VERSION,
      ),
    );
  }
}

/** Inside the journal migration's transaction and lock: create where missing, then attest. */
export async function provisionPostgresCommandStaging(client: PgQuery): Promise<boolean> {
  let created = false;
  try {
    created = (await ensurePostgresStoreMeta(client, COMMAND_STAGED_STORE_ID, COMMAND_STAGED_VERSION)).created;
    await ensurePostgresAppBlobTable(client);
  } catch {
    throw new CommandStagingUnavailable(
      layoutRefusal(
        'The store of files held for commands',
        await postgresStoreMetaVersion(client, COMMAND_STAGED_STORE_ID),
        COMMAND_STAGED_VERSION,
      ),
    );
  }
  await assertPostgresCommandStaging(client);
  return created;
}

/**
 * Holds one file in the caller's open transaction, unless its sender holds enough already. The sender's rows are
 * counted under a transaction lock on the sender, so two uploads at once cannot both slip under the cap; a public
 * form's whole share is counted under one lock for the App's visitors.
 */
export async function stagePostgresFile(
  client: PgQuery,
  appId: string,
  namespace: StagedNamespace,
  row: StagedFileRow,
  most: StagedLimits,
  now: number,
): Promise<void> {
  await assertPostgresCommandStaging(client);
  checkStagedRow(row);
  const [storeId, sourceId, realm, tenantId] = namespace;
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(row.expiresAt).toISOString();
  const lock = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
  if (most.shared) await client.query(lock, [`mistri.staged:${appId}:${most.shared.prefix}`]);
  await client.query(lock, [`mistri.staged:${appId}:${row.owner}`]);
  await client.query(`DELETE FROM ${q} WHERE kind = $1 AND app = $2 AND (meta_json::jsonb)->>'owner' = $3 AND expires_at <= $4`, [
    COMMAND_STAGED_KIND,
    appId,
    row.owner,
    nowIso,
  ]);
  // A few of anyone's lapsed files too (commandStaging.ts STAGED_SWEEP); one another sender holds is skipped, not waited on.
  await client.query(
    `DELETE FROM ${q} WHERE ctid IN (SELECT ctid FROM ${q} WHERE kind = $1 AND app = $2 AND expires_at <= $3 LIMIT ${STAGED_SWEEP} FOR UPDATE SKIP LOCKED)`,
    [COMMAND_STAGED_KIND, appId, nowIso],
  );
  const held = (
    await client.query(
      `SELECT count(*)::bigint AS files, coalesce(sum(octet_length(bytes)), 0)::bigint AS bytes FROM ${q} WHERE kind = $1 AND app = $2 AND ${PLACE} AND (meta_json::jsonb)->>'owner' = $7 AND expires_at > $8`,
      [COMMAND_STAGED_KIND, appId, tenantId, storeId, sourceId, realm, row.owner, nowIso],
    )
  ).rows[0] as { files: string | number; bytes: string | number };
  if (Number(held.files) + 1 > most.files || Number(held.bytes) + row.size > most.bytes) throw new StagedFilesFull();
  if (most.shared) {
    const all = (
      await client.query(
        `SELECT coalesce(sum(octet_length(bytes)), 0)::bigint AS bytes FROM ${q} WHERE kind = $1 AND app = $2 AND ${PLACE} AND starts_with((meta_json::jsonb)->>'owner', $7) AND expires_at > $8`,
        [COMMAND_STAGED_KIND, appId, tenantId, storeId, sourceId, realm, most.shared.prefix, nowIso],
      )
    ).rows[0] as { bytes: string | number };
    if (Number(all.bytes) + row.size > most.shared.bytes) throw new StagedFilesFull(true);
  }
  await client.query(
    `INSERT INTO ${q} (kind, app, tenant, id, content_type, bytes, meta_json, created_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [COMMAND_STAGED_KIND, appId, tenantId, row.idHash, row.type, Buffer.from(row.data), stagedMetaJson(namespace, row), nowIso, expiresIso],
  );
}

/** Takes the files in the caller's open transaction: every one, deleted as it is read, or none and refused. */
export async function takePostgresStaged(
  client: PgQuery,
  appId: string,
  namespace: StagedNamespace,
  take: StagedTake,
): Promise<TakenFile[]> {
  await assertPostgresCommandStaging(client);
  checkStagedTake(take);
  const [storeId, sourceId, realm, tenantId] = namespace;
  const nowIso = new Date(take.now).toISOString();
  const taken: TakenFile[] = [];
  for (const hash of take.hashes) {
    const row = (
      await client.query(
        `DELETE FROM ${q}
        WHERE kind = $1 AND app = $2 AND tenant = $3 AND id = $4
          AND (meta_json::jsonb)->>'store_id' = $5 AND (meta_json::jsonb)->>'source_id' = $6 AND (meta_json::jsonb)->>'realm' = $7
          AND (meta_json::jsonb)->>'owner' = $8 AND (meta_json::jsonb)->>'command_id' = $9 AND (meta_json::jsonb)->>'field' = $10
          AND expires_at > $11
        RETURNING content_type, bytes, meta_json`,
        [COMMAND_STAGED_KIND, appId, tenantId, hash, storeId, sourceId, realm, take.owner, take.command, take.field, nowIso],
      )
    ).rows[0] as { content_type: string; bytes: Uint8Array; meta_json: string } | undefined;
    // The transaction rolls back with the refusal, so a file taken before this one is held again.
    if (!row) throw new StagedFileRefused(take.field);
    const meta = JSON.parse(row.meta_json) as { name: string; size: number };
    taken.push({ name: meta.name, type: row.content_type, size: Number(meta.size), data: new Uint8Array(row.bytes) });
  }
  return taken;
}
