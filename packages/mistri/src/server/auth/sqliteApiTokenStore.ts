/** Private owner-supplied transaction storage, not issuance or bearer auth.
 * No DDL, connections, commits, telemetry or permission grants are created. */
import { DatabaseSync } from 'node:sqlite';
import { isPromise, isProxy } from 'node:util/types';
import { snapshot } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { STORE_META_TABLE, sqliteStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import {
  API_TOKEN_STORE_ID,
  API_TOKEN_STORE_VERSION,
  SQLITE_API_TOKEN_TABLES,
  encodeApiTokenStoreBinding,
  parseApiTokenStoreBinding,
} from '../../adapters/auth/sqliteApiTokenLayout.js';
import { assertSqliteAuthTokenLayout } from '../../adapters/auth/sqliteAuthStoreLayout.js';
import { assertApiTokenAppId, assertApiTokenSecretId } from '../api/apiTokenSecret.js';
import {
  apiTokenSqlColumns,
  captureStoredApiToken,
  decodeApiTokenSqlRow,
  encodeApiTokenSqlRow,
  planApiTokenRevocation,
} from '../api/apiTokenStorageContract.js';

/** Says which way the layout differs where the version row does (layoutRefusal.ts); otherwise only that the storage is unavailable. */
class SqliteApiTokenStoreUnavailable extends Error {
  constructor(message = 'SQLite API token storage is unavailable.') {
    super(message);
    this.name = 'SqliteApiTokenStoreUnavailable';
  }
}
const refuse = (message?: string): never => {
  throw new SqliteApiTokenStoreUnavailable(message);
};
const layoutMessage = (found: unknown) => layoutRefusal('The API token store', found, API_TOKEN_STORE_VERSION);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const times = new Set<string>(['created_at', 'expires_at', 'revoked_at', 'last_used_at']);
const table = `main."${SQLITE_API_TOKEN_TABLES.token}"`;
function text(raw: unknown): string {
  if (!(raw instanceof Uint8Array)) return refuse();
  return decoder.decode(raw);
}
function exact(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refuse();
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) return refuse();
  return value;
}

const STORE_META_SQL = `SELECT version, immutable, CAST(binding_json AS BLOB) AS binding_json, typeof(binding_json) AS binding_type,
  (binding_json = ? COLLATE BINARY) AS matches
  FROM main."${STORE_META_TABLE}" WHERE store_id = ? COLLATE BINARY`;
const LOOKUP_PROJECTION = apiTokenSqlColumns
  .flatMap((name) => [`${times.has(name) ? name : `CAST(${name} AS BLOB)`} AS "${name}"`, `typeof(${name}) AS "type_${name}"`])
  .join(',');
const LOOKUP_SQL = `SELECT ${LOOKUP_PROJECTION} FROM ${table} WHERE token_id = ? COLLATE BINARY AND app_id = ? COLLATE BINARY`;
const INSERT_SQL = `INSERT INTO ${table} (${apiTokenSqlColumns.join(',')}) VALUES (${apiTokenSqlColumns.map(() => '?').join(',')})`;
const REVOKE_SQL = `UPDATE ${table} SET version=?,revoked_at=?,revoked_by=?
  WHERE token_id = ? COLLATE BINARY AND app_id = ? COLLATE BINARY AND version = ? COLLATE BINARY AND revoked_at IS NULL`;

interface SqliteTokenStoreCache {
  schemaVersion: number;
  readonly versionStmt: ReturnType<DatabaseSync['prepare']>;
  metaStmt?: ReturnType<DatabaseSync['prepare']>;
  lookupStmt?: ReturnType<DatabaseSync['prepare']>;
  insertStmt?: ReturnType<DatabaseSync['prepare']>;
  revokeStmt?: ReturnType<DatabaseSync['prepare']>;
}

const tokenStoreCaches = new WeakMap<DatabaseSync, SqliteTokenStoreCache>();

function sqliteTokenCacheOf(db: DatabaseSync): SqliteTokenStoreCache {
  let cache = tokenStoreCaches.get(db);
  if (!cache) {
    cache = { schemaVersion: -1, versionStmt: db.prepare('PRAGMA main.schema_version') };
    tokenStoreCaches.set(db, cache);
  }
  return cache;
}

export function createSqliteApiTokenStore(db: DatabaseSync, input: { appId: string; storeId: string }, assertCurrent: () => void) {
  try {
    const capturedOwner = exact(snapshot(input, 4096).value, ['appId', 'storeId']);
    assertApiTokenAppId(capturedOwner.appId);
    assertApiTokenSecretId(capturedOwner.storeId);
    const owner = Object.freeze({ appId: capturedOwner.appId, storeId: capturedOwner.storeId });
    const expectedBinding = encodeApiTokenStoreBinding(owner.appId, owner.storeId);
    if (isProxy(db) || !(db instanceof DatabaseSync) || typeof assertCurrent !== 'function' || isProxy(assertCurrent)) return refuse();
    const cache = sqliteTokenCacheOf(db);
    const active = () => {
      if (!db.isTransaction) return refuse();
      const result = assertCurrent() as unknown;
      if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
      if (result !== undefined || !db.isTransaction) return refuse();
    };
    const ensureLayout = () => {
      const row = cache.versionStmt.get() as { schema_version?: unknown } | undefined;
      const version = typeof row?.schema_version === 'number' ? row.schema_version : -2;
      if (cache.schemaVersion === version && version >= 0) return;
      try {
        assertSqliteAuthTokenLayout(db);
      } catch {
        cache.schemaVersion = -1;
        return refuse(layoutMessage(sqliteStoreMetaVersion(db, API_TOKEN_STORE_ID)));
      }
      cache.schemaVersion = version;
      cache.metaStmt = undefined;
      cache.lookupStmt = undefined;
      cache.insertStmt = undefined;
      cache.revokeStmt = undefined;
    };
    const verified = () => {
      active();
      ensureLayout();
      const rows = (cache.metaStmt ??= db.prepare(STORE_META_SQL)).all(expectedBinding, API_TOKEN_STORE_ID);
      if (rows.length !== 1) return refuse();
      const meta = rows[0];
      const binding = meta.binding_type === 'text' ? text(meta.binding_json) : null;
      const parsed = parseApiTokenStoreBinding(binding);
      if (
        meta.version !== API_TOKEN_STORE_VERSION ||
        meta.immutable !== 0 ||
        meta.binding_type !== 'text' ||
        meta.matches !== 1 ||
        binding !== expectedBinding ||
        !parsed ||
        parsed.app_id !== owner.appId ||
        parsed.store_id !== owner.storeId
      )
        return refuse(layoutMessage(meta.version));
      active();
    };
    const invoke = <T>(raw: unknown, work: (captured: unknown) => T): T => {
      try {
        const captured = snapshot(raw, 1_048_576).value;
        verified();
        const result = work(captured);
        verified();
        return result;
      } catch (error) {
        if (error instanceof SqliteApiTokenStoreUnavailable) throw error;
        return refuse();
      }
    };
    const lookup = (id: string) => {
      assertApiTokenSecretId(id);
      const rows = (cache.lookupStmt ??= db.prepare(LOOKUP_SQL)).all(id, owner.appId);
      active();
      if (rows.length > 1) return refuse();
      if (!rows.length) return null;
      const values = Object.fromEntries(
        apiTokenSqlColumns.map((name) => {
          const value = rows[0][name],
            kind = rows[0][`type_${name}`];
          if (value === null) {
            if (kind !== 'null') return refuse();
            return [name, null];
          }
          if (kind !== (times.has(name) ? 'integer' : 'text')) return refuse();
          return [name, times.has(name) ? value : text(value)];
        }),
      );
      const result = decodeApiTokenSqlRow(values);
      if (result.record.id !== id || result.record.appId !== owner.appId) return refuse();
      return result;
    };
    return Object.freeze({
      lookup: (id: string) =>
        invoke(id, (value) => {
          assertApiTokenSecretId(value);
          return lookup(value);
        }),
      /** Valid historical snapshots are supported; caller owns issuance/restore policy. */
      insert: (raw: unknown) =>
        invoke(raw, (value) => {
          const stored = captureStoredApiToken(value);
          if (stored.record.appId !== owner.appId) return refuse();
          const row = encodeApiTokenSqlRow(stored);
          const result = (cache.insertStmt ??= db.prepare(INSERT_SQL)).run(...apiTokenSqlColumns.map((name) => row[name]));
          active();
          if (result.changes !== 1) return refuse();
        }),
      revoke: (raw: unknown) =>
        invoke(raw, (value) => {
          const request = exact(value, ['tokenId', 'appId', 'expectedVersion', 'revokedAt', 'revokedBy']);
          assertApiTokenSecretId(request.tokenId);
          if (request.appId !== owner.appId) return refuse();
          const plan = planApiTokenRevocation(lookup(request.tokenId), request);
          const result = (cache.revokeStmt ??= db.prepare(REVOKE_SQL)).run(
            plan.next.version,
            plan.next.record.revokedAt!,
            plan.next.record.revokedBy!,
            plan.where.tokenId,
            plan.where.appId,
            plan.where.version,
          );
          active();
          if (result.changes !== 1) return refuse();
        }),
    });
  } catch {
    return refuse();
  }
}
