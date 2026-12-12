/**
 * SQLite and PostgreSQL `SelfServiceTokenStore` adapters over Mistri's existing
 * API token tables (`main."__mistri_api_token"` and `_mistri.auth_api_token`),
 * plus `createSelfServiceApiTokensMount` for mounting `/api/auth/api-tokens`
 * with `doorRefusal` CSRF/origin protection.
 *
 * Reuses the existing provisioned API token tables and `store_meta` binding —
 * zero extra DDL, zero parallel tables, and strict parity with
 * `sqliteApiTokenStore.ts` / `postgresApiTokenStore.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { PgClient, PgPool, PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { postgresStoreMetaRow, sqliteStoreMetaRow } from '@mistriwork/engine/adapters/storeMeta.js';
import { doorRefusal, writes, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { API_TOKEN_STORE_ID, API_TOKEN_STORE_VERSION, parseApiTokenStoreBinding } from '../../adapters/auth/postgresApiTokenLayout.js';
import { SQLITE_API_TOKEN_TABLES } from '../../adapters/auth/sqliteApiTokenLayout.js';
import { assertSqliteAuthTokenLayout } from '../../adapters/auth/sqliteAuthStoreLayout.js';
import type { AppDef } from '../../shared/appModel.js';
import { assertApiTokenAppId, assertApiTokenSecretId } from '../api/apiTokenSecret.js';
import {
  apiTokenSqlColumns,
  captureStoredApiToken,
  decodeApiTokenSqlRow,
  encodeApiTokenSqlRow,
  type planApiTokenRevocation,
} from '../api/apiTokenStorageContract.js';
import type { IssueCatalog } from './apiTokenIssuance.js';
import { ApiTokenStoreUnavailable, throughApiTokenStore, throughApiTokenStoreAsync } from './apiTokenStoreFailure.js';
import { nativeTokenFiles, nativeTokenPools, type AppAuthRuntime } from './authRuntimeRegistry.js';
import {
  createSelfServiceApiTokenHandler,
  type SelfServiceCaller,
  type SelfServiceTokenStore,
  type StoredApiToken,
} from './selfServiceApiTokens.js';
import { createSqliteApiTokenStore } from './sqliteApiTokenStore.js';

export const SELF_SERVICE_API_TOKENS_PATH = '/api/auth/api-tokens';

const TIMES = new Set<string>(['created_at', 'expires_at', 'revoked_at', 'last_used_at']);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const SQLITE_TABLE = `main."${SQLITE_API_TOKEN_TABLES.token}"`;
const SQLITE_PROJECTION = apiTokenSqlColumns
  .flatMap((name) => [`${TIMES.has(name) ? name : `CAST(${name} AS BLOB)`} AS "${name}"`, `typeof(${name}) AS "type_${name}"`])
  .join(',');
const SQLITE_LIST_SQL = `SELECT ${SQLITE_PROJECTION} FROM ${SQLITE_TABLE}
  WHERE app_id = ? COLLATE BINARY AND subject_kind = 'account' AND subject_id = ? COLLATE BINARY
  ORDER BY created_at DESC, token_id DESC`;
const SQLITE_GET_SQL = `SELECT ${SQLITE_PROJECTION} FROM ${SQLITE_TABLE}
  WHERE token_id = ? COLLATE BINARY AND app_id = ? COLLATE BINARY`;
const SQLITE_COUNT_ACTIVE_SQL = `SELECT count(*) AS n FROM ${SQLITE_TABLE}
  WHERE app_id = ? COLLATE BINARY AND subject_kind = 'account' AND subject_id = ? COLLATE BINARY
  AND revoked_at IS NULL AND expires_at > ?`;
const SQLITE_REVOKE_SQL = `UPDATE ${SQLITE_TABLE} SET version = ?, revoked_at = ?, revoked_by = ?
  WHERE token_id = ? COLLATE BINARY AND app_id = ? COLLATE BINARY AND version = ? COLLATE BINARY AND revoked_at IS NULL`;

const PG_TABLE = runtimeTable('postgres', 'auth_api_token');
const PG_PROJECTION = apiTokenSqlColumns.map((name) => `${name}${TIMES.has(name) ? '::float8' : ''} AS "${name}"`).join(',');
const PG_LIST_SQL = `SELECT ${PG_PROJECTION} FROM ${PG_TABLE}
  WHERE app_id = $1 COLLATE "C" AND subject_kind = 'account' AND subject_id = $2 COLLATE "C"
  ORDER BY created_at DESC, token_id DESC`;
const PG_GET_SQL = `SELECT ${PG_PROJECTION} FROM ${PG_TABLE}
  WHERE token_id = $1 COLLATE "C" AND app_id = $2 COLLATE "C"`;
const PG_COUNT_ACTIVE_SQL = `SELECT count(*)::float8 AS n FROM ${PG_TABLE}
  WHERE app_id = $1 COLLATE "C" AND subject_kind = 'account' AND subject_id = $2 COLLATE "C"
  AND revoked_at IS NULL AND expires_at > $3`;
const PG_INSERT_SQL = `INSERT INTO ${PG_TABLE} (${apiTokenSqlColumns.join(',')})
  VALUES (${apiTokenSqlColumns.map((_, i) => `$${i + 1}`).join(',')})`;
const PG_REVOKE_SQL = `UPDATE ${PG_TABLE} SET version = $1, revoked_at = $2, revoked_by = $3
  WHERE token_id = $4 COLLATE "C" AND app_id = $5 COLLATE "C" AND version = $6 COLLATE "C" AND revoked_at IS NULL`;

const SQLITE_WAIT_TURNS = 400;
const waitTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function decodeSqliteRow(raw: Record<string, unknown>): StoredApiToken {
  const values = Object.fromEntries(
    apiTokenSqlColumns.map((name) => {
      const value = raw[name];
      const kind = raw[`type_${name}`];
      if (value === null) {
        if (kind !== 'null') throw new ApiTokenStoreUnavailable();
        return [name, null];
      }
      if (kind !== (TIMES.has(name) ? 'integer' : 'text')) throw new ApiTokenStoreUnavailable();
      if (TIMES.has(name)) return [name, value];
      if (!(value instanceof Uint8Array)) throw new ApiTokenStoreUnavailable();
      return [name, UTF8_DECODER.decode(value)];
    }),
  );
  return decodeApiTokenSqlRow(values);
}

function assertSqliteBinding(db: DatabaseSync, appId: string): string {
  assertSqliteAuthTokenLayout(db);
  const meta = sqliteStoreMetaRow(db, API_TOKEN_STORE_ID);
  if (!meta || meta.version !== API_TOKEN_STORE_VERSION || meta.immutable !== false) {
    throw new ApiTokenStoreUnavailable();
  }
  const binding = parseApiTokenStoreBinding(meta.bindingJson);
  if (!binding || binding.app_id !== appId) {
    throw new ApiTokenStoreUnavailable();
  }
  assertApiTokenSecretId(binding.store_id);
  return binding.store_id;
}

/**
 * `SelfServiceTokenStore` backed by the App's provisioned SQLite API token
 * table (`main."__mistri_api_token"`).
 */
export function createSqliteSelfServiceTokenStore(
  db: DatabaseSync,
  options: Readonly<{ appId: string; onMutate?: () => void }>,
): SelfServiceTokenStore {
  assertApiTokenAppId(options.appId);
  const ownerAppId = options.appId;

  const assertApp = (appId: string) => {
    assertApiTokenAppId(appId);
    if (appId !== ownerAppId) throw new ApiTokenStoreUnavailable();
  };

  const withTransaction = async <T>(work: (storeId: string, current: () => void) => T): Promise<T> => {
    for (let waited = 0; db.isTransaction; waited += 1) {
      if (waited >= SQLITE_WAIT_TURNS) throw new ApiTokenStoreUnavailable();
      await waitTurn();
    }
    throughApiTokenStore(() => db.exec('BEGIN IMMEDIATE'));
    try {
      const current = () => {
        if (!db.isTransaction) throw new ApiTokenStoreUnavailable();
      };
      const storeId = assertSqliteBinding(db, ownerAppId);
      const result = work(storeId, current);
      current();
      throughApiTokenStore(() => db.exec('COMMIT'));
      return result;
    } finally {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* transaction already aborted */
        }
      }
    }
  };

  return Object.freeze({
    async listByAccount(appId: string, accountId: string): Promise<readonly StoredApiToken[]> {
      assertApp(appId);
      return withTransaction(() => {
        const rows = db.prepare(SQLITE_LIST_SQL).all(ownerAppId, accountId) as Record<string, unknown>[];
        return Object.freeze(
          rows.map((row) => {
            const decoded = decodeSqliteRow(row);
            if (
              decoded.record.appId !== ownerAppId ||
              decoded.record.subject.kind !== 'account' ||
              decoded.record.subject.id !== accountId
            ) {
              throw new ApiTokenStoreUnavailable();
            }
            return decoded;
          }),
        );
      });
    },

    async getById(appId: string, tokenId: string): Promise<StoredApiToken | undefined> {
      assertApp(appId);
      try {
        assertApiTokenSecretId(tokenId);
      } catch {
        return undefined;
      }
      return withTransaction(() => {
        const rows = db.prepare(SQLITE_GET_SQL).all(tokenId, ownerAppId) as Record<string, unknown>[];
        if (rows.length > 1) throw new ApiTokenStoreUnavailable();
        if (!rows.length) return undefined;
        const decoded = decodeSqliteRow(rows[0]);
        if (decoded.record.id !== tokenId || decoded.record.appId !== ownerAppId) throw new ApiTokenStoreUnavailable();
        return decoded;
      });
    },

    async countActiveByAccount(appId: string, accountId: string, now: number): Promise<number> {
      assertApp(appId);
      return withTransaction(() => {
        const row = db.prepare(SQLITE_COUNT_ACTIVE_SQL).get(ownerAppId, accountId, now) as { n?: unknown } | undefined;
        return Number(row?.n ?? 0);
      });
    },

    async insert(stored: StoredApiToken): Promise<void> {
      const captured = captureStoredApiToken(stored);
      assertApp(captured.record.appId);
      await withTransaction((storeId, current) => {
        const tokenStore = createSqliteApiTokenStore(db, { appId: ownerAppId, storeId }, current);
        tokenStore.insert(captured);
      });
      options.onMutate?.();
    },

    async revoke(plan: ReturnType<typeof planApiTokenRevocation>): Promise<boolean> {
      assertApp(plan.where.appId);
      assertApiTokenSecretId(plan.where.tokenId);
      const changed = await withTransaction(() => {
        const result = db
          .prepare(SQLITE_REVOKE_SQL)
          .run(
            plan.next.version,
            plan.next.record.revokedAt!,
            plan.next.record.revokedBy!,
            plan.where.tokenId,
            plan.where.appId,
            plan.where.version,
          );
        return Number(result.changes) === 1;
      });
      if (changed) options.onMutate?.();
      return changed;
    },
  });
}

function isPgPool(target: PgPool | PgQuery): target is PgPool {
  return typeof (target as PgPool).connect === 'function';
}

async function assertPostgresBinding(client: PgQuery, appId: string): Promise<string> {
  const meta = await postgresStoreMetaRow(client, API_TOKEN_STORE_ID);
  if (!meta || meta.version !== API_TOKEN_STORE_VERSION || meta.immutable !== false) {
    throw new ApiTokenStoreUnavailable();
  }
  const binding = parseApiTokenStoreBinding(meta.bindingJson);
  if (!binding || binding.app_id !== appId) {
    throw new ApiTokenStoreUnavailable();
  }
  assertApiTokenSecretId(binding.store_id);
  return binding.store_id;
}

/**
 * `SelfServiceTokenStore` backed by the App's provisioned PostgreSQL API token
 * table (`_mistri.auth_api_token`). Accepts either a `PgPool` (runs each
 * operation in its own transaction) or a bare `PgQuery` client.
 */
export function createPostgresSelfServiceTokenStore(
  poolOrClient: PgPool | PgQuery,
  options: Readonly<{ appId: string; onMutate?: () => void }>,
): SelfServiceTokenStore {
  assertApiTokenAppId(options.appId);
  const ownerAppId = options.appId;

  const assertApp = (appId: string) => {
    assertApiTokenAppId(appId);
    if (appId !== ownerAppId) throw new ApiTokenStoreUnavailable();
  };

  const withClient = async <T>(work: (client: PgQuery) => Promise<T>): Promise<T> => {
    if (!isPgPool(poolOrClient)) {
      await assertPostgresBinding(poolOrClient, ownerAppId);
      return work(poolOrClient);
    }
    const client: PgClient = await throughApiTokenStoreAsync(() => poolOrClient.connect());
    let begun = false;
    let broken = false;
    try {
      try {
        await client.query('BEGIN');
        begun = true;
      } catch {
        broken = true;
        throw new ApiTokenStoreUnavailable();
      }
      await assertPostgresBinding(client, ownerAppId);
      const result = await work(client);
      try {
        await client.query('COMMIT');
        begun = false;
      } catch {
        broken = true;
        throw new ApiTokenStoreUnavailable();
      }
      return result;
    } finally {
      if (begun) {
        try {
          await client.query('ROLLBACK');
        } catch {
          broken = true;
        }
      }
      client.release(broken);
    }
  };

  return Object.freeze({
    async listByAccount(appId: string, accountId: string): Promise<readonly StoredApiToken[]> {
      assertApp(appId);
      return withClient(async (client) => {
        const result = await client.query(PG_LIST_SQL, [ownerAppId, accountId]);
        return Object.freeze(
          result.rows.map((row) => {
            const decoded = decodeApiTokenSqlRow(row);
            if (
              decoded.record.appId !== ownerAppId ||
              decoded.record.subject.kind !== 'account' ||
              decoded.record.subject.id !== accountId
            ) {
              throw new ApiTokenStoreUnavailable();
            }
            return decoded;
          }),
        );
      });
    },

    async getById(appId: string, tokenId: string): Promise<StoredApiToken | undefined> {
      assertApp(appId);
      try {
        assertApiTokenSecretId(tokenId);
      } catch {
        return undefined;
      }
      return withClient(async (client) => {
        const result = await client.query(PG_GET_SQL, [tokenId, ownerAppId]);
        if (result.rows.length > 1) throw new ApiTokenStoreUnavailable();
        if (!result.rows.length) return undefined;
        const decoded = decodeApiTokenSqlRow(result.rows[0]);
        if (decoded.record.id !== tokenId || decoded.record.appId !== ownerAppId) throw new ApiTokenStoreUnavailable();
        return decoded;
      });
    },

    async countActiveByAccount(appId: string, accountId: string, now: number): Promise<number> {
      assertApp(appId);
      return withClient(async (client) => {
        const result = await client.query(PG_COUNT_ACTIVE_SQL, [ownerAppId, accountId, now]);
        return Number(result.rows[0]?.n ?? 0);
      });
    },

    async insert(stored: StoredApiToken): Promise<void> {
      const captured = captureStoredApiToken(stored);
      assertApp(captured.record.appId);
      const row = encodeApiTokenSqlRow(captured);
      await withClient(async (client) => {
        const result = await client.query(
          PG_INSERT_SQL,
          apiTokenSqlColumns.map((name) => row[name]),
        );
        if (result.rowCount !== 1) throw new ApiTokenStoreUnavailable();
      });
      options.onMutate?.();
    },

    async revoke(plan: ReturnType<typeof planApiTokenRevocation>): Promise<boolean> {
      assertApp(plan.where.appId);
      assertApiTokenSecretId(plan.where.tokenId);
      const changed = await withClient(async (client) => {
        const result = await client.query(PG_REVOKE_SQL, [
          plan.next.version,
          plan.next.record.revokedAt!,
          plan.next.record.revokedBy!,
          plan.where.tokenId,
          plan.where.appId,
          plan.where.version,
        ]);
        return result.rowCount === 1;
      });
      if (changed) options.onMutate?.();
      return changed;
    },
  });
}

/**
 * Creates a `SelfServiceTokenStore` from a built-in `AppAuthRuntime` (SQLite
 * file or PostgreSQL pool), wiring cache invalidation on writes. Returns
 * `undefined` for runtimes without a native token store (e.g. local mode).
 */
export function createSelfServiceTokenStoreFromAuthRuntime(runtime: AppAuthRuntime, appId: string): SelfServiceTokenStore | undefined {
  const onMutate = runtime.invalidateAuthReads;
  const sqlite = nativeTokenFiles.get(runtime);
  if (sqlite) return createSqliteSelfServiceTokenStore(sqlite, { appId, ...(onMutate ? { onMutate } : {}) });
  const pg = nativeTokenPools.get(runtime);
  if (pg) return createPostgresSelfServiceTokenStore(pg, { appId, ...(onMutate ? { onMutate } : {}) });
  return undefined;
}

interface SelfServiceApiTokensMountOptions {
  readonly app: AppDef;
  readonly catalog: IssueCatalog | (() => Promise<IssueCatalog> | IssueCatalog);
  readonly store: SelfServiceTokenStore;
  readonly bound: Bound;
  readonly trustedOrigins: readonly string[];
  readonly caller: (req: IncomingMessage) => Promise<SelfServiceCaller | null>;
  /** Optional mount base path (e.g. `/tools`). */
  readonly basePath?: string;
  readonly now?: () => number;
}

interface SelfServiceApiTokensMount {
  readonly path: string;
  matches(pathname: string): boolean;
  /** Returns `true` when the request matched `/api/auth/api-tokens` (or `/:id`) and was answered. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

/**
 * Builds a drop-in route mount for `/api/auth/api-tokens` (and
 * `/api/auth/api-tokens/:id`), enforcing `doorRefusal` CSRF/origin protection
 * and delegating to `createSelfServiceApiTokenHandler` (which bounds minted
 * tokens to `caller.roles ∩ app.api.roles` and isolates by `caller.accountId`).
 */
export function createSelfServiceApiTokensMount(options: SelfServiceApiTokensMountOptions): SelfServiceApiTokensMount {
  const prefix = `${(options.basePath ?? '').replace(/\/+$/, '')}${SELF_SERVICE_API_TOKENS_PATH}`;

  const matches = (pathname: string): boolean => {
    if (pathname === prefix) return true;
    if (!pathname.startsWith(`${prefix}/`)) return false;
    const rest = pathname.slice(prefix.length + 1);
    return rest.length > 0 && !rest.includes('/') && !rest.includes('%') && rest !== '.' && rest !== '..';
  };

  let cachedCatalog: IssueCatalog | undefined;
  let cachedHandler: ReturnType<typeof createSelfServiceApiTokenHandler> | undefined;

  const getHandler = async () => {
    if (cachedHandler) return cachedHandler;
    const catalog = typeof options.catalog === 'function' ? await options.catalog() : options.catalog;
    cachedCatalog = catalog;
    cachedHandler = createSelfServiceApiTokenHandler({
      app: options.app,
      catalog: cachedCatalog,
      store: options.store,
      trustedOrigins: options.trustedOrigins,
      caller: options.caller,
      ...(options.now ? { now: options.now } : {}),
    });
    return cachedHandler;
  };

  const replyJson = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': String(Buffer.byteLength(text)),
    });
    res.end(text);
  };

  return Object.freeze({
    path: prefix,
    matches,
    async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const rawUrl = req.url ?? '/';
      const pathname = new URL(rawUrl, 'http://tokens.invalid').pathname;
      if (!matches(pathname)) return false;
      const method = req.method ?? 'GET';
      const refusal = doorRefusal(req, options.bound, { writing: writes(req), origin: 'always', sameSite: true, json: method === 'POST' });
      if (refusal) {
        replyJson(res, 403, { code: 'forbidden', error: refusal.error });
        return true;
      }
      const handler = await getHandler();
      await handler(req, res);
      return true;
    },
  });
}
