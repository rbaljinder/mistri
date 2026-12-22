/** Insert receipts on SQLite: rows of the shared `app_setting` table, provisioned explicitly (insertReceipt.ts). */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { ensureSqliteAppSettingTable, sqliteAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import {
  ensureSqliteStoreMeta,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import {
  INSERT_RECEIPT_NAMESPACE,
  INSERT_RECEIPT_RETENTION_MS,
  INSERT_RECEIPT_STORE_ID,
  INSERT_RECEIPT_TABLE,
  INSERT_RECEIPT_VERSION,
  InsertReceiptsUnavailable,
  type InsertReceipt,
  type InsertReceiptSink,
  type RecordKey,
} from './insertReceipt.js';

export function sqliteInsertReceiptsReady(db: DatabaseSync): boolean {
  try {
    return sqliteAppSettingTableReady(db) && sqliteStoreMetaReady(db, INSERT_RECEIPT_STORE_ID, INSERT_RECEIPT_VERSION) !== null;
  } catch {
    return false;
  }
}

/** Explicit maintenance, never run when an App opens: idempotent, and refuses a foreign layout unchanged. */
export function provisionSqliteInsertReceipts(existingPath: string): { version: typeof INSERT_RECEIPT_VERSION; provisioned: boolean } {
  if (!statSync(existingPath).isFile()) throw new Refusal('Insert receipt provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      const provisioned = sqliteStoreMetaRow(db, INSERT_RECEIPT_STORE_ID) === null;
      if (provisioned) {
        ensureSqliteAppSettingTable(db);
        ensureSqliteStoreMeta(db, INSERT_RECEIPT_STORE_ID, INSERT_RECEIPT_VERSION);
      }
      if (!sqliteInsertReceiptsReady(db))
        throw new InsertReceiptsUnavailable(
          layoutRefusal('The insert receipt store', sqliteStoreMetaVersion(db, INSERT_RECEIPT_STORE_ID), INSERT_RECEIPT_VERSION),
        );
      db.exec('COMMIT');
      return { version: INSERT_RECEIPT_VERSION, provisioned };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* Preserve the provisioning failure. */
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

const TABLE = `main."${INSERT_RECEIPT_TABLE}"`;
const OWNED = 'namespace = ? AND app = ? AND tenant = ? AND owner = ?';
const owned = (receipt: InsertReceipt) => [INSERT_RECEIPT_NAMESPACE, receipt.app, receipt.tenant, receipt.person] as const;

export const sqliteInsertReceipts = (db: DatabaseSync): InsertReceiptSink => ({
  ready: async () => sqliteInsertReceiptsReady(db),
  claim: async (receipt, at) => {
    db.prepare(`DELETE FROM ${TABLE} WHERE ${OWNED} AND updated_at < ?`).run(
      ...owned(receipt),
      new Date(at.getTime() - INSERT_RECEIPT_RETENTION_MS).toISOString(),
    );
    const claimed = db
      .prepare(
        `INSERT INTO ${TABLE} (namespace, app, tenant, owner, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?, '{}', ?)
        ON CONFLICT DO NOTHING`,
      )
      .run(...owned(receipt), receipt.request, at.toISOString());
    if (Number(claimed.changes) === 1) return undefined;
    const row = db.prepare(`SELECT value_json FROM ${TABLE} WHERE ${OWNED} AND key = ?`).get(...owned(receipt), receipt.request);
    return JSON.parse(String(row!.value_json)) as RecordKey;
  },
  keep: async (receipt, key) => {
    db.prepare(`UPDATE ${TABLE} SET value_json = ? WHERE ${OWNED} AND key = ?`).run(
      JSON.stringify(key),
      ...owned(receipt),
      receipt.request,
    );
  },
});
