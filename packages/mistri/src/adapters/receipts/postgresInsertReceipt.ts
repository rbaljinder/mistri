/** Insert receipts on PostgreSQL: rows of the shared `mistri.app_setting`, provisioned explicitly (insertReceipt.ts). */
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import {
  POSTGRES_APP_SETTING_TABLE as TABLE,
  ensurePostgresAppSettingTable,
  postgresAppSettingTableReady,
} from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  ensurePostgresStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import {
  INSERT_RECEIPT_NAMESPACE,
  INSERT_RECEIPT_RETENTION_MS,
  INSERT_RECEIPT_STORE_ID,
  INSERT_RECEIPT_VERSION,
  InsertReceiptsUnavailable,
  type InsertReceipt,
  type InsertReceiptSink,
  type RecordKey,
} from './insertReceipt.js';

export async function postgresInsertReceiptsReady(client: PgQuery): Promise<boolean> {
  try {
    return (
      (await postgresAppSettingTableReady(client)) &&
      (await postgresStoreMetaReady(client, INSERT_RECEIPT_STORE_ID, INSERT_RECEIPT_VERSION)) !== null
    );
  } catch {
    return false;
  }
}

/** Explicit maintenance, under the shared migration lock: idempotent, and refuses a foreign layout unchanged. */
export async function provisionPostgresInsertReceipts(
  url: string,
): Promise<{ version: typeof INSERT_RECEIPT_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Insert receipt provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => {
    const provisioned = (await postgresStoreMetaRow(client, INSERT_RECEIPT_STORE_ID)) === null;
    if (provisioned) {
      await ensurePostgresAppSettingTable(client);
      await ensurePostgresStoreMeta(client, INSERT_RECEIPT_STORE_ID, INSERT_RECEIPT_VERSION);
    }
    if (!(await postgresInsertReceiptsReady(client)))
      throw new InsertReceiptsUnavailable(
        layoutRefusal('The insert receipt store', await postgresStoreMetaVersion(client, INSERT_RECEIPT_STORE_ID), INSERT_RECEIPT_VERSION),
      );
    return { version: INSERT_RECEIPT_VERSION, provisioned };
  });
}

const OWNED = 'namespace = $1 AND app = $2 AND tenant = $3 AND owner = $4';
const owned = (receipt: InsertReceipt) => [INSERT_RECEIPT_NAMESPACE, receipt.app, receipt.tenant, receipt.person];

/* Asked on the insert's own client, inside its transaction, where a statement that fails takes the insert with it: what
   the role may not touch is found out from the catalog before either table is read. */
async function usable(client: PgQuery): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT COALESCE(bool_and(has_table_privilege(c.oid, 'SELECT') AND (c.relname <> 'app_setting' OR
        (has_table_privilege(c.oid, 'INSERT') AND has_table_privilege(c.oid, 'UPDATE') AND has_table_privilege(c.oid, 'DELETE')))), false)
      AND count(*) = 2 AS usable
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'mistri' AND c.relname IN ('store_meta', 'app_setting') AND has_schema_privilege(n.oid, 'USAGE')`,
  );
  return rows[0]?.usable === true && (await postgresInsertReceiptsReady(client));
}

export const postgresInsertReceipts = (client: PgQuery): InsertReceiptSink => ({
  ready: () => usable(client),
  claim: async (receipt, at) => {
    // A row another insert of theirs is letting go of is left to it.
    await client.query(
      `DELETE FROM ${TABLE} WHERE ${OWNED} AND key IN
        (SELECT key FROM ${TABLE} WHERE ${OWNED} AND updated_at < $5 FOR UPDATE SKIP LOCKED)`,
      [...owned(receipt), new Date(at.getTime() - INSERT_RECEIPT_RETENTION_MS).toISOString()],
    );
    const claimed = await client.query(
      `INSERT INTO ${TABLE} (namespace, app, tenant, owner, key, value_json, updated_at) VALUES ($1, $2, $3, $4, $5, '{}', $6)
        ON CONFLICT DO NOTHING`,
      [...owned(receipt), receipt.request, at.toISOString()],
    );
    if (claimed.rowCount === 1) return undefined;
    const { rows } = await client.query(`SELECT value_json FROM ${TABLE} WHERE ${OWNED} AND key = $5`, [
      ...owned(receipt),
      receipt.request,
    ]);
    return JSON.parse(String((rows[0] as { value_json: string }).value_json)) as RecordKey;
  },
  keep: async (receipt, key) => {
    await client.query(`UPDATE ${TABLE} SET value_json = $6 WHERE ${OWNED} AND key = $5`, [
      ...owned(receipt),
      receipt.request,
      JSON.stringify(key),
    ]);
  },
});
