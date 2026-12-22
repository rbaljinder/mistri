/**
 * A tenant's insert receipts (insertReceipt.ts) in its archive (server/tenant/tenantArchive.ts), so that a record saved
 * before an export and sent again after the restore is still saved once.
 *
 * They are one more table of the archive, under a name no App's table can have: its digest and the archive's signature
 * cover them as they do the rows. The namespace, the App and the tenant are the archive's own and never read from a
 * line of it, so a file names receipts only in the tenant it is for.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { INSERT_RECEIPT_NAMESPACE, INSERT_RECEIPT_RETENTION_MS } from './insertReceipt.js';
import { postgresInsertReceiptsReady } from './postgresInsertReceipt.js';
import { sqliteInsertReceiptsReady } from './sqliteInsertReceipt.js';
import {
  POSTGRES_RECEIPTS,
  SQLITE_RECEIPTS,
  postgresReceiptsHere,
  sqliteReceiptsHere,
  writePostgresReceipts,
  writeSqliteReceipts,
  type StoredReceipt,
} from './storedInsertReceipts.js';

export const ARCHIVED_RECEIPTS = '__mistri_insert_receipts';

interface ArchivedRead {
  readonly sql: string;
  readonly params: readonly string[];
}
const COLUMNS = 'owner, key, value_json, updated_at';

/** What reads them, in an order of its own; undefined where the database holds none for this tenant. */
export function sqliteArchivedReceipts(db: DatabaseSync, app: string, tenant: string): ArchivedRead | undefined {
  if (!sqliteReceiptsHere(db)) return undefined;
  const whose = `FROM ${SQLITE_RECEIPTS} WHERE namespace = ? AND app = ? AND tenant = ?`;
  const params = [INSERT_RECEIPT_NAMESPACE, app, tenant];
  if (!db.prepare(`SELECT 1 ${whose} LIMIT 1`).get(...params)) return undefined;
  return { sql: `SELECT ${COLUMNS} ${whose} ORDER BY owner, key`, params };
}
export async function postgresArchivedReceipts(client: PgQuery, app: string, tenant: string): Promise<ArchivedRead | undefined> {
  if (!(await postgresReceiptsHere(client))) return undefined;
  const whose = `FROM ${POSTGRES_RECEIPTS} WHERE namespace = $1 AND app = $2 AND tenant = $3`;
  const params = [INSERT_RECEIPT_NAMESPACE, app, tenant];
  if (!(await client.query(`SELECT 1 ${whose} LIMIT 1`, params)).rows.length) return undefined;
  return { sql: `SELECT ${COLUMNS} ${whose} ORDER BY owner, key`, params };
}

/* A statement takes this many: a large tenant's thirty days are not one parameter. */
const BATCH = 5_000;
const batches = (receipts: readonly StoredReceipt[]) =>
  Array.from({ length: Math.ceil(receipts.length / BATCH) }, (_, at) => receipts.slice(at * BATCH, (at + 1) * BATCH));

/**
 * The archive's receipts, to be written in the restore's own transaction. A target with nowhere to keep them is refused,
 * except where every one is past its thirty days and would answer nothing: then none are written.
 */
function restored(rows: readonly Record<string, unknown>[], app: string, ready: boolean): StoredReceipt[] {
  const receipts = rows.map((row) => ({
    app,
    owner: String(row.owner),
    key: String(row.key),
    value_json: String(row.value_json),
    updated_at: String(row.updated_at),
  }));
  if (ready) return receipts;
  const since = new Date(Date.now() - INSERT_RECEIPT_RETENTION_MS).toISOString();
  if (receipts.some((receipt) => receipt.updated_at >= since))
    throw new Error(
      'The archive holds receipts of new records sent offline, and the target database has no insert receipt store to keep them in: a record sent again after the restore would be saved twice. Run mistri migrate stores up against the target first.',
    );
  return [];
}
/* A receipt already there is kept: the record it names is in this database. */
export function restoreSqliteReceipts(db: DatabaseSync, rows: readonly Record<string, unknown>[], app: string, tenant: string) {
  const receipts = restored(rows, app, sqliteInsertReceiptsReady(db));
  return {
    count: receipts.length,
    write: () => {
      for (const batch of batches(receipts)) writeSqliteReceipts(db, tenant, batch, 'kept');
    },
  };
}
export async function restorePostgresReceipts(client: PgQuery, rows: readonly Record<string, unknown>[], app: string, tenant: string) {
  const receipts = restored(rows, app, await postgresInsertReceiptsReady(client));
  return {
    count: receipts.length,
    write: async () => {
      for (const batch of batches(receipts)) await writePostgresReceipts(client, tenant, batch, 'kept');
    },
  };
}
