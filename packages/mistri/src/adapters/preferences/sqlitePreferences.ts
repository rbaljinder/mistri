/**
 * The preferences store on SQLite: backed by the unified `store_meta` and
 * `app_setting` foundation tables, provisioned explicitly and attested on open.
 */
import { realpathSync, statSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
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
  PREFERENCES_STORE_ID,
  PREFERENCES_VERSION,
  PreferencesUnavailable,
  createPreferencesStore,
  type Db,
  type PreferencesStore,
  type Row,
} from './preferences.js';

/** Whether `store_meta` holds this version of `preferences` and `app_setting` matches this build's exact layout. */
export function sqlitePreferencesReady(db: DatabaseSync): boolean {
  try {
    return sqliteAppSettingTableReady(db) && sqliteStoreMetaReady(db, PREFERENCES_STORE_ID, PREFERENCES_VERSION) !== null;
  } catch {
    return false;
  }
}

/**
 * Explicit maintenance. Never run when an App opens: ensures `app_setting` and
 * `store_meta` hold the `preferences` entry; idempotent; refuses a foreign layout unchanged.
 */
export function provisionSqlitePreferences(existingPath: string): { version: typeof PREFERENCES_VERSION; provisioned: boolean } {
  if (!statSync(existingPath).isFile()) throw new Refusal('Preferences store provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      let provisioned = false;
      if (sqliteStoreMetaRow(db, PREFERENCES_STORE_ID) === null) {
        ensureSqliteAppSettingTable(db);
        ensureSqliteStoreMeta(db, PREFERENCES_STORE_ID, PREFERENCES_VERSION);
        provisioned = true;
      }
      if (!sqlitePreferencesReady(db))
        throw new PreferencesUnavailable(
          layoutRefusal('The preferences store', sqliteStoreMetaVersion(db, PREFERENCES_STORE_ID), PREFERENCES_VERSION),
        );
      db.exec('COMMIT');
      return { version: PREFERENCES_VERSION, provisioned };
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

/** One private connection over an existing, provisioned file; opening attests, and a store that cannot be is not returned. */
export function openSqlitePreferences(existingPath: string): PreferencesStore {
  const db = new DatabaseSync(realpathSync(existingPath));
  db.exec('PRAGMA busy_timeout = 5000');
  if (!sqlitePreferencesReady(db)) {
    const message = layoutRefusal('The preferences store', sqliteStoreMetaVersion(db, PREFERENCES_STORE_ID), PREFERENCES_VERSION);
    db.close();
    throw new PreferencesUnavailable(message);
  }
  let closed = false;
  const driver: Db = {
    all: async (sql, ...params) => db.prepare(sql).all(...(params as SQLInputValue[])) as Row[],
    run: async (sql, ...params) => Number(db.prepare(sql).run(...(params as SQLInputValue[])).changes),
  };
  let queue = Promise.resolve();
  const transaction = <T>(work: (db: Db) => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      if (closed) throw new PreferencesUnavailable();
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await work(driver);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    });
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  return createPreferencesStore(
    transaction,
    (name) => `main."${name}"`,
    async () => {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  );
}
