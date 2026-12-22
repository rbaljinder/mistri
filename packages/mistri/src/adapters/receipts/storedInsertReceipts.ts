/** Insert receipts (insertReceipt.ts) as rows, for what takes a tenant's to another database: a shard move, an archive. */
import type { DatabaseSync } from 'node:sqlite';
import { POSTGRES_APP_SETTING_TABLE } from '@mistriwork/engine/adapters/appSetting.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { INSERT_RECEIPT_NAMESPACE, INSERT_RECEIPT_TABLE } from './insertReceipt.js';

/** One receipt as it is stored: whose, which, and the record it made. */
export interface StoredReceipt {
  readonly app: string;
  readonly owner: string;
  readonly key: string;
  readonly value_json: string;
  readonly updated_at: string;
}

export const SQLITE_RECEIPTS = `main."${INSERT_RECEIPT_TABLE}"`;
export const POSTGRES_RECEIPTS = POSTGRES_APP_SETTING_TABLE;
export const STORED_COLUMNS = 'app, owner, key, value_json, updated_at';

/* Each statement takes the receipts as one JSON list, so those it is given go in or out together. */
export const SQLITE_LISTED = `SELECT value ->> 'app' AS app, value ->> 'owner' AS owner, value ->> 'key' AS key,
  value ->> 'value_json' AS value_json, value ->> 'updated_at' AS updated_at FROM json_each(?)`;
export const POSTGRES_LISTED = 'json_to_recordset($3::json) AS listed(app text, owner text, key text, value_json text, updated_at text)';

/** What becomes of a receipt the database already holds. */
type Clash = 'replaced' | 'kept';
const CLASH: Record<Clash, string> = {
  replaced:
    'ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
  kept: 'ON CONFLICT (namespace, app, tenant, owner, key) DO NOTHING',
};

/** Whether the table is there at all. One that is and cannot be read is for the read to say: its receipts would be left behind unsaid. */
export const sqliteReceiptsHere = (db: DatabaseSync): boolean =>
  db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(INSERT_RECEIPT_TABLE) !== undefined;
export const postgresReceiptsHere = async (client: PgQuery): Promise<boolean> =>
  (
    await client.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE format('%I.%I', n.nspname, c.relname) = $1`,
      [POSTGRES_RECEIPTS.replaceAll('"', '')],
    )
  ).rows.length > 0;

export function writeSqliteReceipts(db: DatabaseSync, tenant: string, receipts: readonly StoredReceipt[], clash: Clash): void {
  // `WHERE true`: without it SQLite reads the upsert's ON as a join's.
  db.prepare(
    `INSERT INTO ${SQLITE_RECEIPTS} (namespace, tenant, ${STORED_COLUMNS})
      SELECT ?, ?, ${STORED_COLUMNS} FROM (${SQLITE_LISTED}) WHERE true ${CLASH[clash]}`,
  ).run(INSERT_RECEIPT_NAMESPACE, tenant, JSON.stringify(receipts));
}
export async function writePostgresReceipts(
  client: PgQuery,
  tenant: string,
  receipts: readonly StoredReceipt[],
  clash: Clash,
): Promise<void> {
  await client.query(
    `INSERT INTO ${POSTGRES_RECEIPTS} (namespace, tenant, ${STORED_COLUMNS})
      SELECT $1, $2, ${STORED_COLUMNS} FROM ${POSTGRES_LISTED} ${CLASH[clash]}`,
    [INSERT_RECEIPT_NAMESPACE, tenant, JSON.stringify(receipts)],
  );
}
