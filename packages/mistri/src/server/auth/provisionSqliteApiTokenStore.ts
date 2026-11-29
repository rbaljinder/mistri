/** Explicit private operator maintenance, never cookie-auth initialization.
 * The operator supplies the existing auth path and every in-scope SQLite
 * business exclusion. Structural validation is not proof of file history or
 * OS ownership; hostile concurrent filesystem writers are outside this fence.
 */
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { STORE_META_TABLE, ensureSqliteStoreMeta } from '@mistriwork/engine/adapters/storeMeta.js';
import {
  API_TOKEN_STORE_ID,
  API_TOKEN_STORE_VERSION,
  SQLITE_API_TOKEN_DDL,
  SQLITE_API_TOKEN_TABLES,
  encodeApiTokenStoreBinding,
  parseApiTokenStoreBinding,
} from '../../adapters/auth/sqliteApiTokenLayout.js';
import {
  assertSqliteAuthCoreLayout,
  assertSqliteAuthTokenLayout,
  migrateLegacySqliteAuthMeta,
} from '../../adapters/auth/sqliteAuthStoreLayout.js';
import { assertApiTokenAppId, assertApiTokenSecretId } from '../api/apiTokenSecret.js';
import { captureTenantData, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { assertAuthStoreSeparation, type AuthStoreExclusion } from './authStoreSeparation.js';

const refuse = (): never => {
  throw new Error('SQLite API token storage could not be provisioned.');
};
interface ProvisionOptions {
  appId: string;
  storeId: string;
  exclusions: readonly AuthStoreExclusion[];
}

export function provisionSqliteApiTokenStore(existingPath: string, rawOptions: ProvisionOptions) {
  let db: DatabaseSync | undefined;
  try {
    if (typeof existingPath !== 'string' || !isAbsolute(existingPath) || existingPath.includes('\0')) return refuse();
    const options = captureTenantData(rawOptions);
    tenantRecord(options, ['appId', 'storeId', 'exclusions']);
    assertApiTokenAppId(options.appId);
    assertApiTokenSecretId(options.storeId);
    if (!Array.isArray(options.exclusions) || options.exclusions.length > 128) return refuse();
    const path = realpathSync(existingPath),
      identity = statSync(path);
    if (!identity.isFile()) return refuse();
    const fence = () => {
      const current = statSync(path);
      if (realpathSync(existingPath) !== path || !current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino)
        return refuse();
      for (const exclusion of options.exclusions) assertAuthStoreSeparation(path, exclusion);
    };
    fence();
    // mode=rw refuses a missing target instead of SQLite's default CREATE.
    // The encoded URI retains spaces, Unicode and literal ?/# in file names.
    const uri = pathToFileURL(path);
    uri.searchParams.set('mode', 'rw');
    db = new DatabaseSync(uri.href, { enableForeignKeyConstraints: true, timeout: 5000 });
    fence();
    db.exec('BEGIN IMMEDIATE');
    fence();
    migrateLegacySqliteAuthMeta(db);
    const existing = db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ? COLLATE BINARY').get(SQLITE_API_TOKEN_TABLES.token);
    const expectedBinding = encodeApiTokenStoreBinding(options.appId, options.storeId);
    let migrated = false;
    if (existing) {
      assertSqliteAuthTokenLayout(db);
    } else {
      assertSqliteAuthCoreLayout(db);
      for (const ddl of SQLITE_API_TOKEN_DDL) db.exec(ddl);
      ensureSqliteStoreMeta(db, API_TOKEN_STORE_ID, API_TOKEN_STORE_VERSION, { bindingJson: expectedBinding });
      migrated = true;
    }
    assertSqliteAuthTokenLayout(db);
    const rows = db
      .prepare(
        `SELECT version, binding_json, immutable,
        (binding_json = ? COLLATE BINARY) AS binding_matches,
        instr(binding_json, char(0)) AS binding_nul
        FROM main."${STORE_META_TABLE}" WHERE store_id = ? COLLATE BINARY`,
      )
      .all(expectedBinding, API_TOKEN_STORE_ID);
    if (rows.length !== 1) return refuse();
    const meta = rows[0];
    const parsed = parseApiTokenStoreBinding(typeof meta.binding_json === 'string' ? meta.binding_json : null);
    if (
      meta.version !== API_TOKEN_STORE_VERSION ||
      meta.immutable !== 0 ||
      meta.binding_matches !== 1 ||
      meta.binding_nul !== 0 ||
      !parsed ||
      parsed.app_id !== options.appId ||
      parsed.store_id !== options.storeId
    )
      return refuse();
    fence();
    if (!db.isTransaction) return refuse();
    db.exec('COMMIT');
    return Object.freeze({ migrated, version: API_TOKEN_STORE_VERSION, appId: options.appId, storeId: options.storeId });
  } catch {
    return refuse();
  } finally {
    try {
      if (db?.isTransaction) db.exec('ROLLBACK');
    } catch {
      /* owner handle still closes */
    }
    try {
      db?.close();
    } catch {
      /* no sensitive driver diagnostics */
    }
  }
}
