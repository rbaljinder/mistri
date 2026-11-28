/** Account preferences are navigation hints, never App authority. The suite
 * owner opens/closes `${identity.store}.preferences` and enforces separation
 * from identity, grant and business stores before passing this handle. */
import type { DatabaseSync } from 'node:sqlite';
import {
  APP_SETTING_PREFIX,
  APP_SETTING_TABLE,
  ensureSqliteAppSettingTable,
  sqliteAppSettingTableReady,
} from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import {
  ensureSqliteStoreMeta,
  STORE_META_PREFIX,
  STORE_META_TABLE,
  sqliteStoreMetaRow,
  sqliteStoreMetaTableReady,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { captureTenantData, tenantRecord } from '@mistriwork/engine/server/evidence.js';

export const SUITE_PREFERENCES_STORE_ID = 'suite-preferences';
export const SUITE_PREFERENCE_NAMESPACE = 'suite_preference';

/** The message says which way the layout differs where the version row does (layoutRefusal.ts); otherwise only that the store is unavailable. */
class SuitePreferencesUnavailable extends Error {
  constructor(message = 'Suite preferences storage is unavailable.') {
    super(message);
    this.name = 'SuitePreferencesUnavailable';
  }
}
export const unavailable = (message?: string): never => {
  throw new SuitePreferencesUnavailable(message);
};
const SUITE_PREFERENCES_VERSION = 1;
export const invalid = (): never => {
  throw new Error('Invalid suite preference.');
};
export const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value);
export const appName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);

function isolated(db: DatabaseSync): void {
  if (
    db
      .prepare('PRAGMA database_list')
      .all()
      .some((row) => row.name !== 'main' && row.name !== 'temp') ||
    db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get()
  )
    return unavailable();
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  // Never commit or roll back a caller's transaction, including on refusal.
  if (db.isTransaction) return unavailable();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** Explicit installation into an empty, isolated caller-owned database only. */
export function provisionSuitePreferencesStore(db: DatabaseSync, suiteId: string): void {
  if (!appName(suiteId)) return invalid();
  transaction(db, () => {
    isolated(db);
    if (db.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get()) return unavailable();
    ensureSqliteStoreMeta(db, SUITE_PREFERENCES_STORE_ID, SUITE_PREFERENCES_VERSION, { bindingJson: JSON.stringify({ suiteId }) });
    ensureSqliteAppSettingTable(db);
  });
}

export class SuitePreferencesConflict extends Error {
  constructor() {
    super('The App preference changed. Read its current revision before trying again.');
  }
}

export function suiteBindingId(bindingJson: string | null): string | null {
  if (typeof bindingJson !== 'string') return null;
  try {
    const parsed = JSON.parse(bindingJson) as Record<string, unknown>;
    return typeof parsed === 'object' && parsed !== null && Object.keys(parsed).length === 1 && typeof parsed.suiteId === 'string'
      ? parsed.suiteId
      : null;
  } catch {
    return null;
  }
}

/** Recognize exactly; opening never provisions, migrates or repairs storage. */
export function openSuitePreferencesStore(db: DatabaseSync, suiteId: string) {
  if (!appName(suiteId)) return invalid();
  const recognize = () => {
    try {
      isolated(db);
      const foreign = db
        .prepare(
          `SELECT 1 FROM main.sqlite_schema
           WHERE sql IS NOT NULL
             AND substr(name, 1, ?) <> ? COLLATE NOCASE AND substr(tbl_name, 1, ?) <> ? COLLATE NOCASE
             AND substr(name, 1, ?) <> ? COLLATE NOCASE AND substr(tbl_name, 1, ?) <> ? COLLATE NOCASE
           LIMIT 1`,
        )
        .get(
          STORE_META_PREFIX.length,
          STORE_META_PREFIX,
          STORE_META_PREFIX.length,
          STORE_META_PREFIX,
          APP_SETTING_PREFIX.length,
          APP_SETTING_PREFIX,
          APP_SETTING_PREFIX.length,
          APP_SETTING_PREFIX,
        );
      if (foreign || !sqliteStoreMetaTableReady(db) || !sqliteAppSettingTableReady(db))
        return unavailable(
          layoutRefusal('The suite preferences store', sqliteStoreMetaVersion(db, SUITE_PREFERENCES_STORE_ID), SUITE_PREFERENCES_VERSION),
        );
      const total = Number((db.prepare(`SELECT count(*) AS n FROM main."${STORE_META_TABLE}"`).get() as { n?: unknown })?.n ?? 0);
      const meta = sqliteStoreMetaRow(db, SUITE_PREFERENCES_STORE_ID);
      if (total !== 1 || !meta || meta.version !== SUITE_PREFERENCES_VERSION || suiteBindingId(meta.bindingJson) !== suiteId)
        return unavailable(layoutRefusal('The suite preferences store', meta?.version, SUITE_PREFERENCES_VERSION));
    } catch (error) {
      if (error instanceof SuitePreferencesUnavailable) throw error;
      return unavailable();
    }
  };
  recognize();
  const read = (subjectId: string): { readonly defaultApp: string | null; readonly revision: number } => {
    if (!identifier(subjectId)) return invalid();
    recognize();
    try {
      const row = db
        .prepare(
          `SELECT value_json, revision FROM main."${APP_SETTING_TABLE}"
           WHERE namespace = ? AND app = '' AND tenant = '' AND owner = '' AND key = ?`,
        )
        .get(SUITE_PREFERENCE_NAMESPACE, subjectId);
      if (!row) return Object.freeze({ defaultApp: null, revision: 0 });
      if (typeof row.value_json !== 'string' || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1)
        return unavailable();
      const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !Object.hasOwn(parsed, 'defaultApp') ||
        (parsed.defaultApp !== null && !appName(parsed.defaultApp))
      )
        return unavailable();
      return Object.freeze({ defaultApp: parsed.defaultApp as string | null, revision: row.revision });
    } catch {
      return unavailable();
    }
  };
  return Object.freeze({
    read,
    /** Trusted caller establishes the native subject and checks current App
     * authority. Null means Ask each time; its revision is never discarded. */
    change: (input: { subjectId: string; defaultApp: string | null; expectedRevision: number }): number => {
      const value = captureTenantData(input);
      tenantRecord(value, ['subjectId', 'defaultApp', 'expectedRevision']);
      if (
        !identifier(value.subjectId) ||
        (value.defaultApp !== null && !appName(value.defaultApp)) ||
        !Number.isSafeInteger(value.expectedRevision) ||
        value.expectedRevision < 0 ||
        value.expectedRevision >= Number.MAX_SAFE_INTEGER
      )
        return invalid();
      return transaction(db, () => {
        const previous = read(value.subjectId);
        if (previous.revision !== value.expectedRevision) throw new SuitePreferencesConflict();
        const revision = previous.revision + 1;
        db.prepare(
          `INSERT INTO main."${APP_SETTING_TABLE}" (namespace, app, tenant, owner, key, value_json, revision, updated_at)
           VALUES (?, '', '', '', ?, ?, ?, ?)
           ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE
             SET value_json = excluded.value_json, revision = excluded.revision, updated_at = excluded.updated_at`,
        ).run(SUITE_PREFERENCE_NAMESPACE, value.subjectId, JSON.stringify({ defaultApp: value.defaultApp }), revision, String(Date.now()));
        return revision;
      });
    },
  });
}
