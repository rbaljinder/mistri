/**
 * The tenant switch on SQLite: backed by the unified `store_meta` and `app_setting`
 * foundation tables, shared by the assistant and decision stores.
 */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ensureSqliteAppSettingTable, sqliteAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import {
  ensureSqliteStoreMeta,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { TENANT_SWITCH_STORE_ID, TENANT_SWITCH_VERSION } from './tenantSwitch.js';

/** Whether `store_meta` holds this version of `tenant-switch` and `app_setting` matches this build's exact layout. */
export function sqliteTenantSwitchReady(db: DatabaseSync): boolean {
  try {
    return sqliteAppSettingTableReady(db) && sqliteStoreMetaReady(db, TENANT_SWITCH_STORE_ID, TENANT_SWITCH_VERSION) !== null;
  } catch {
    return false;
  }
}

/**
 * Inside the caller's transaction: ensures `app_setting` and `store_meta` hold `tenant-switch`.
 * Returns whether this call made it.
 */
export function provisionSqliteTenantSwitch(db: DatabaseSync): boolean {
  let provisioned = false;
  if (sqliteStoreMetaRow(db, TENANT_SWITCH_STORE_ID) === null) {
    ensureSqliteAppSettingTable(db);
    ensureSqliteStoreMeta(db, TENANT_SWITCH_STORE_ID, TENANT_SWITCH_VERSION);
    provisioned = true;
  }
  if (!sqliteTenantSwitchReady(db))
    throw new Refusal(
      layoutRefusal('The tenant switch store', sqliteStoreMetaVersion(db, TENANT_SWITCH_STORE_ID), TENANT_SWITCH_VERSION) ??
        'The tenant switch store is not the layout this version expects.',
    );
  return provisioned;
}

/** Explicit maintenance for the store on its own: the same step, in a transaction of its own over an existing file. */
export function provisionSqliteTenantSwitchAt(existingPath: string): { version: typeof TENANT_SWITCH_VERSION; provisioned: boolean } {
  if (!statSync(existingPath).isFile()) throw new Refusal('Tenant switch store provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      const provisioned = provisionSqliteTenantSwitch(db);
      db.exec('COMMIT');
      return { version: TENANT_SWITCH_VERSION, provisioned };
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
