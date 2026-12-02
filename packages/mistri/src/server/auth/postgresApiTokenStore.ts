/** Private transaction-borrowing storage. Not issuance, auth or provisioning. */
import {
  API_TOKEN_STORE_ID,
  API_TOKEN_STORE_VERSION,
  encodeApiTokenStoreBinding,
  parseApiTokenStoreBinding,
} from '../../adapters/auth/postgresApiTokenLayout.js';
import { isPromise, isProxy } from 'node:util/types';
import type { TransactionOperations } from '@mistriwork/engine/adapters/adapter.js';
import type { PgQuery, PgResult } from '@mistriwork/engine/adapters/postgresPool.js';
import { snapshot } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { POSTGRES_STORE_META_TABLE, postgresStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { assertPostgresAuthStore } from '../../adapters/auth/postgresAuthStore.js';
import type { LayoutTrust } from '../../adapters/commands/postgresRelations.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { assertApiTokenAppId, assertApiTokenSecretId } from '../api/apiTokenSecret.js';
import {
  apiTokenSqlColumns,
  captureStoredApiToken,
  decodeApiTokenSqlRow,
  encodeApiTokenSqlRow,
  planApiTokenRevocation,
} from '../api/apiTokenStorageContract.js';

/** Says which way the layout differs where the version row does (layoutRefusal.ts); otherwise only that the storage is unavailable. */
class PostgresApiTokenStoreUnavailable extends Error {
  constructor(message = 'PostgreSQL API token storage is unavailable.') {
    super(message);
    this.name = 'PostgresApiTokenStoreUnavailable';
  }
}
const refuse = (message?: string): never => {
  throw new PostgresApiTokenStoreUnavailable(message);
};
const layoutMessage = (found: unknown) => layoutRefusal('The PostgreSQL API token store', found, API_TOKEN_STORE_VERSION);
const table = runtimeTable('postgres', 'auth_api_token');
const times = new Set<string>(['created_at', 'expires_at', 'revoked_at', 'last_used_at']);
function exact(raw: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return refuse();
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field))) return refuse();
  return value;
}

export function createPostgresApiTokenStore(
  client: PgQuery,
  operations: TransactionOperations,
  input: { appId: string; storeId: string },
  assertCurrent: () => void,
  trust?: LayoutTrust,
) {
  try {
    const value = exact(snapshot(input, 4096).value, ['appId', 'storeId']);
    assertApiTokenAppId(value.appId);
    assertApiTokenSecretId(value.storeId);
    const owner = Object.freeze({ appId: value.appId, storeId: value.storeId });
    const expectedBinding = encodeApiTokenStoreBinding(owner.appId, owner.storeId);
    if (!client || isProxy(client) || typeof client.query !== 'function' || typeof assertCurrent !== 'function' || isProxy(assertCurrent))
      return refuse();
    const active = () => {
      const result = assertCurrent() as unknown;
      if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
      if (result !== undefined) return refuse();
    };
    // Guard even individual SQL awaits inside the shared full-layout attestor.
    function query(sql: string, values?: unknown[]): Promise<PgResult<Record<string, unknown>>>;
    function query(sql: { text: string; values?: unknown[]; rowMode?: string }): Promise<PgResult<unknown[]>>;
    async function query(sql: string | { text: string; values?: unknown[]; rowMode?: string }, values?: unknown[]) {
      active();
      const result = typeof sql === 'string' ? await client.query(sql, values) : await client.query(sql);
      active();
      return result;
    }
    const guarded: PgQuery = { query };
    /* The full layout attestation once per store: a store lives inside one transaction, and the ROW EXCLUSIVE lock
       taken here holds off every ALTER, DROP and CREATE INDEX on the two tables until it ends, so attesting again
       before and after each operation proved nothing new and cost the whole catalog walk each time (a token request
       paid it four times). The ownership row is still read around every operation: the lock does not stop an
       UPDATE of it. A failed attestation stays failed for the store. */
    let ready: Promise<void> | undefined;
    const attest = async () => {
      try {
        if (trust) await trust.through('auth', () => assertPostgresAuthStore(guarded));
        else await assertPostgresAuthStore(guarded);
      } catch (error) {
        trust?.forget();
        const message = layoutMessage(await postgresStoreMetaVersion(guarded, API_TOKEN_STORE_ID));
        if (message === undefined) throw error;
        return refuse(message);
      }
      active();
      // Missing extension refuses, even though core-only native auth is valid.
      await query(`LOCK TABLE ${POSTGRES_STORE_META_TABLE}, ${table} IN ROW EXCLUSIVE MODE`);
    };
    const verified = async () => {
      active();
      ready ??= attest();
      await ready;
      active();
      const rows = (
        await query(
          `SELECT version, immutable, binding_json, (binding_json = $1 COLLATE "C") AS matches
          FROM ${POSTGRES_STORE_META_TABLE} WHERE store_id = $2 COLLATE "C"`,
          [expectedBinding, API_TOKEN_STORE_ID],
        )
      ).rows;
      active();
      const parsed = rows.length === 1 && typeof rows[0].binding_json === 'string' ? parseApiTokenStoreBinding(rows[0].binding_json) : null;
      if (
        rows.length !== 1 ||
        rows[0].version !== API_TOKEN_STORE_VERSION ||
        rows[0].immutable !== false ||
        rows[0].matches !== true ||
        !parsed ||
        parsed.app_id !== owner.appId ||
        parsed.store_id !== owner.storeId
      )
        return refuse(layoutMessage(rows.length === 1 ? rows[0].version : undefined));
    };
    const invoke = <T>(raw: unknown, work: (captured: unknown) => Promise<T>): Promise<T> => {
      let captured: unknown,
        invalid = false;
      try {
        captured = snapshot(raw, 1_048_576).value;
      } catch {
        invalid = true;
      }
      const pending = operations
        .run(async () => {
          try {
            if (invalid) return refuse();
            await verified();
            active();
            const result = await work(captured);
            active();
            await verified();
            active();
            return result;
          } catch (error) {
            if (error instanceof PostgresApiTokenStoreUnavailable) throw error;
            return refuse();
          }
        })
        .catch((error) => {
          if (error instanceof PostgresApiTokenStoreUnavailable) throw error;
          return refuse();
        });
      void pending.catch(() => {});
      return pending;
    };
    const lookup = async (id: string) => {
      assertApiTokenSecretId(id);
      const projection = apiTokenSqlColumns.map((name) => `${name}${times.has(name) ? '::float8' : ''} AS "${name}"`).join(',');
      const rows = (
        await query(`SELECT ${projection} FROM ${table} WHERE token_id=$1 COLLATE "C" AND app_id=$2 COLLATE "C"`, [id, owner.appId])
      ).rows;
      active();
      if (rows.length > 1) return refuse();
      if (!rows.length) return null;
      const result = decodeApiTokenSqlRow(rows[0]);
      if (result.record.id !== id || result.record.appId !== owner.appId) return refuse();
      return result;
    };
    /* A token and, when it is a `$scope` child, its parent: one statement, so the parent an observation must read
       (observedRowScope) costs no round trip of its own. */
    const lookupWithParent = async (id: string) => {
      assertApiTokenSecretId(id);
      const projection = apiTokenSqlColumns.map((name) => `${name}${times.has(name) ? '::float8' : ''} AS "${name}"`).join(',');
      const rows = (
        await query(
          `SELECT ${projection} FROM ${table} WHERE app_id=$2 COLLATE "C" AND (token_id=$1 COLLATE "C"
            OR token_id=(SELECT scope_parent_id FROM ${table} WHERE token_id=$1 COLLATE "C" AND app_id=$2 COLLATE "C"))`,
          [id, owner.appId],
        )
      ).rows;
      active();
      if (rows.length > 2) return refuse();
      const decoded = rows.map((row) => decodeApiTokenSqlRow(row));
      if (decoded.some((each) => each.record.appId !== owner.appId)) return refuse();
      const token = decoded.find((each) => each.record.id === id);
      if (!token) return decoded.length ? refuse() : null;
      const parentId = token.record.rowScope?.parentId;
      const parent = parentId === undefined ? undefined : decoded.find((each) => each.record.id === parentId);
      if (decoded.length !== 1 + (parent ? 1 : 0)) return refuse();
      return Object.freeze({ token, parent });
    };
    return Object.freeze({
      lookup: (id: string) =>
        invoke(id, async (value) => {
          assertApiTokenSecretId(value);
          return lookup(value);
        }),
      lookupWithParent: (id: string) =>
        invoke(id, async (value) => {
          assertApiTokenSecretId(value);
          return lookupWithParent(value);
        }),
      /** Historical snapshots allowed; issuance/restore authority is not here. */
      insert: (raw: unknown) =>
        invoke(raw, async (value) => {
          const stored = captureStoredApiToken(value);
          if (stored.record.appId !== owner.appId) return refuse();
          const row = encodeApiTokenSqlRow(stored);
          const result = await query(
            `INSERT INTO ${table} (${apiTokenSqlColumns.join(',')}) VALUES (${apiTokenSqlColumns.map((_, i) => `$${i + 1}`).join(',')})`,
            apiTokenSqlColumns.map((name) => row[name]),
          );
          active();
          if (result.rowCount !== 1) return refuse();
        }),
      revoke: (raw: unknown) =>
        invoke(raw, async (value) => {
          const request = exact(value, ['tokenId', 'appId', 'expectedVersion', 'revokedAt', 'revokedBy']);
          assertApiTokenSecretId(request.tokenId);
          if (request.appId !== owner.appId) return refuse();
          const previous = await lookup(request.tokenId);
          active();
          const plan = planApiTokenRevocation(previous, request);
          const result = await query(
            `UPDATE ${table} SET version=$1,revoked_at=$2,revoked_by=$3
          WHERE token_id=$4 COLLATE "C" AND app_id=$5 COLLATE "C" AND version=$6 COLLATE "C" AND revoked_at IS NULL`,
            [
              plan.next.version,
              plan.next.record.revokedAt,
              plan.next.record.revokedBy,
              plan.where.tokenId,
              plan.where.appId,
              plan.where.version,
            ],
          );
          active();
          if (result.rowCount !== 1) return refuse();
        }),
    });
  } catch {
    return refuse();
  }
}
