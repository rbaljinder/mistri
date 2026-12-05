/** Private observation on a trusted caller-owned PostgreSQL transaction.
 * No opens/writes/commits, cookie proof or durable execution authority. Native
 * transaction attestation is not provenance for an arbitrary supplied PgQuery.
 */
import { isPromise, isProxy } from 'node:util/types';
import { TransactionOperations } from '@mistriwork/engine/adapters/adapter.js';
import type { PgQuery, PgResult } from '@mistriwork/engine/adapters/postgresPool.js';
import type { AppDef } from '../../shared/appModel.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { assertAppApiContext } from '../api/appApiValidation.js';
import { apiReadTokenCatalog } from '../api/apiEventOperations.js';
import type { ApiTenantCatalog } from '../api/apiTenantCommandCatalog.js';
import { apiTokenSecretId, matchesApiTokenSecret } from '../api/apiTokenSecret.js';
import {
  narrowApiTokenScope,
  narrowTenantApiTokenScope,
  narrowTenantServiceTokenScope,
  observedRowScope,
  scopeOperation,
} from '../api/apiTokenScope.js';
import {
  API_TOKEN_STORE_ID,
  API_TOKEN_STORE_VERSION,
  encodeApiTokenStoreBinding,
  parseApiTokenStoreBinding,
} from '../../adapters/auth/postgresApiTokenLayout.js';
import { assertPostgresAuthStore } from '../../adapters/auth/postgresAuthStore.js';
import { POSTGRES_STORE_META_TABLE } from '@mistriwork/engine/adapters/storeMeta.js';
import { apiTokenSqlColumns, decodeApiTokenSqlRow } from '../api/apiTokenStorageContract.js';
import { parsePostgresEligibleAccountRow } from './nativeAccountObservation.js';
import { ApiTokenStoreUnavailable, throughApiTokenStoreAsync } from './apiTokenStoreFailure.js';
import type { captureApiTokenCommandContext } from './apiTokenCommandContext.js';
import type { LayoutTrust } from '../../adapters/commands/postgresRelations.js';

const readCatalogCache = new WeakMap<AppDef, WeakMap<DatabaseSchema, ReadonlyArray<ReturnType<typeof scopeOperation>>>>();
function cachedReadScopeOperations(app: AppDef, schema: DatabaseSchema) {
  let bySchema = readCatalogCache.get(app);
  if (!bySchema) {
    bySchema = new WeakMap();
    readCatalogCache.set(app, bySchema);
  }
  let ops = bySchema.get(schema);
  if (!ops) {
    const catalog = apiReadTokenCatalog(app.api!, app, schema);
    ops = Object.freeze(catalog.operations.map((operation) => Object.freeze(scopeOperation(operation))));
    bySchema.set(schema, ops);
  }
  return ops;
}

const refuse = (): never => {
  throw new Error('PostgreSQL API token observation is unavailable.');
};
const accounts = runtimeTable('postgres', 'auth_user'),
  tokens = runtimeTable('postgres', 'auth_api_token'),
  grants = runtimeTable('postgres', 'auth_oauth_grant');
const timeCols = new Set<string>(['created_at', 'expires_at', 'revoked_at', 'last_used_at']);
const tokenProjection = apiTokenSqlColumns.map((name) => `${name}${timeCols.has(name) ? '::float8' : ''} AS "${name}"`).join(',');
const DISCOVERY_SQL = `SELECT subject_kind, subject_id, digest FROM ${tokens} WHERE token_id=$1 COLLATE "C" AND app_id=$2 COLLATE "C"`;
const LOCKED_BUNDLE_SQL = `WITH tok_lock AS (
  SELECT ${tokenProjection}, (oauth_grant_id IS NOT NULL) AS "__has_oauth"
  FROM ${tokens}
  WHERE token_id=$1 COLLATE "C" AND app_id=$2 COLLATE "C"
  FOR SHARE
),
parent_row AS (
  SELECT ${tokenProjection}
  FROM ${tokens}
  WHERE app_id=$2 COLLATE "C" AND token_id=(SELECT scope_parent_id FROM tok_lock)
  FOR SHARE
),
meta AS (
  SELECT version, immutable, binding_json, (binding_json = $3 COLLATE "C") AS matches
  FROM ${POSTGRES_STORE_META_TABLE}
  WHERE store_id=$4 COLLATE "C"
),
acct AS (
  SELECT id, role, banned, floor(extract(epoch FROM "banExpires") * 1000)::float8 AS "banExpires"
  FROM ${accounts}
  WHERE id=$5 COLLATE "C"
)
SELECT
  (SELECT row_to_json(tok_lock) FROM tok_lock) AS token,
  (SELECT row_to_json(parent_row) FROM parent_row) AS parent,
  (SELECT row_to_json(meta) FROM meta) AS meta,
  (SELECT row_to_json(acct) FROM acct) AS account`;
const LOCKED_SERVICE_BUNDLE_SQL = `WITH tok_lock AS (
  SELECT ${tokenProjection}, (oauth_grant_id IS NOT NULL) AS "__has_oauth"
  FROM ${tokens}
  WHERE token_id=$1 COLLATE "C" AND app_id=$2 COLLATE "C"
  FOR SHARE
),
parent_row AS (
  SELECT ${tokenProjection}
  FROM ${tokens}
  WHERE app_id=$2 COLLATE "C" AND token_id=(SELECT scope_parent_id FROM tok_lock)
  FOR SHARE
),
meta AS (
  SELECT version, immutable, binding_json, (binding_json = $3 COLLATE "C") AS matches
  FROM ${POSTGRES_STORE_META_TABLE}
  WHERE store_id=$4 COLLATE "C"
)
SELECT
  (SELECT row_to_json(tok_lock) FROM tok_lock) AS token,
  (SELECT row_to_json(parent_row) FROM parent_row) AS parent,
  (SELECT row_to_json(meta) FROM meta) AS meta`;
const catalogScopeOperationsCache = new WeakMap<object, readonly ReturnType<typeof scopeOperation>[]>();
function cachedCatalogScopeOperations(catalog: { readonly operations: readonly Parameters<typeof scopeOperation>[0][] }) {
  let ops = catalogScopeOperationsCache.get(catalog);
  if (!ops) {
    ops = Object.freeze(catalog.operations.map((operation) => Object.freeze(scopeOperation(operation))));
    catalogScopeOperationsCache.set(catalog, ops);
  }
  return ops;
}

/** `commands` is the combined read + command catalog from
 * `captureApiTokenCommandContext`, exactly as the SQLite observer takes it;
 * without it the App must be a read-only API context, as before. */
export async function observePostgresAccountToken(
  client: PgQuery,
  operations: TransactionOperations,
  input: {
    app: AppDef;
    schema?: DatabaseSchema;
    storeId: string;
    assertCurrent: () => void;
    /** Shared auth-store layout trust for this observation owner. */
    trust?: LayoutTrust;
    /** True when the caller's transaction already attested layout (warm trust) and locked store_meta + auth_api_token IN ROW EXCLUSIVE MODE. */
    tableLocked?: boolean;
    /** Already-discovered subject (e.g. from the initial observe in a two-phase handoff) to skip redundant discovery while still locking and verifying against the fresh locked token row. */
    knownSubject?: Readonly<{ kind: string; id: string }>;
    /** Where OAuth-issued tokens are honoured (api/oauthConfig.ts): the ceiling on the roles they carry. */
    oauth?: Readonly<{ roles: readonly string[] }>;
  },
  rawCredential: unknown,
  clock: () => number,
  commands?: ReturnType<typeof captureApiTokenCommandContext>['catalog'],
  /** A tenant App's catalog — its reads and any commands: its token must be
   * bound to a membership, never beside the ordinary command evidence. */
  tenant?: ApiTenantCatalog,
) {
  try {
    if (
      !client ||
      isProxy(client) ||
      typeof client.query !== 'function' ||
      typeof input.assertCurrent !== 'function' ||
      isProxy(input.assertCurrent) ||
      typeof clock !== 'function' ||
      isProxy(clock)
    )
      return refuse();
    const { app, schema, storeId, assertCurrent, trust, tableLocked, knownSubject } = input;
    if (!app.api) return refuse();
    if (tenant ? commands !== undefined || app.auth?.rows !== 'tenant' : app.auth?.rows === 'tenant') return refuse();
    if (!commands && !tenant) assertAppApiContext(app);
    const id = apiTokenSecretId(rawCredential);
    const expectedBinding = encodeApiTokenStoreBinding(app.id, storeId);
    const scopeOperations =
      tenant || commands ? cachedCatalogScopeOperations((tenant ?? commands)!) : cachedReadScopeOperations(app, schema!);
    // Only the facts narrowApiTokenScope reads are retained across awaits.
    // The complete parsed App remains the trusted catalog construction input.
    const scopedApp = {
      ...app,
      api: {
        ...app.api,
        roles: [...app.api.roles],
        ...(app.api.service ? { service: { ...app.api.service, roles: [...app.api.service.roles] } } : {}),
      },
      auth: { ...app.auth!, roles: { ...app.auth!.roles } },
    };
    let previous = -1;
    const now = () => {
      const value: unknown = clock();
      if (isPromise(value)) void Promise.prototype.then.call(value, undefined, () => {});
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 8640000000000000 || value < previous)
        return refuse();
      previous = value;
      return value;
    };
    now();
    return await operations.run(async () => {
      let live = true;
      const current = () => {
        if (!live) return refuse();
        const result: unknown = assertCurrent();
        if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
        if (result !== undefined || !live) return refuse();
      };
      const isPgTransportOrTimeoutError = (error: unknown): boolean => {
        if (error instanceof ApiTokenStoreUnavailable) return true;
        if (!(error instanceof Error)) return false;
        if (error.name === 'PoolBusy' || error.name === 'TransactionOutcomeUnknown') return true;
        const { code } = error as { code?: unknown };
        if (typeof code === 'string') {
          if (
            code.startsWith('08') ||
            code.startsWith('53') ||
            code === '57014' ||
            code === '57P01' ||
            code === '57P02' ||
            code === '57P03' ||
            code === '55P03' ||
            code === '40001' ||
            code === '40P01' ||
            code === 'ECONNREFUSED' ||
            code === 'ECONNRESET' ||
            code === 'EPIPE' ||
            code === 'ETIMEDOUT' ||
            code === 'EHOSTUNREACH' ||
            code === 'ENETUNREACH' ||
            code === 'ENOTFOUND' ||
            code === 'EAI_AGAIN'
          )
            return true;
        }
        return /^(?:Connection terminated|Client has encountered a connection error|Client was closed|timeout exceeded|Query read timeout|Observed PostgreSQL checkout is unavailable|Postgres connection manager is closed)/i.test(
          error.message,
        );
      };
      // Store-judgement queries (attest, lock table, discovery, locked bundle): contract/schema refusals stay opaque judgements,
      // while transport, connection, and timeout failures surface as ApiTokenStoreUnavailable (-> 503).
      function rawQuery(sql: string, values?: unknown[]): Promise<PgResult<Record<string, unknown>>>;
      function rawQuery(sql: { text: string; values?: unknown[]; rowMode?: string }): Promise<PgResult<unknown[]>>;
      async function rawQuery(sql: string | { text: string; values?: unknown[]; rowMode?: string }, values?: unknown[]) {
        current();
        let result: PgResult<Record<string, unknown>> | PgResult<unknown[]>;
        try {
          result = typeof sql === 'string' ? await client.query(sql, values) : await client.query(sql);
        } catch (error) {
          if (isPgTransportOrTimeoutError(error)) throw new ApiTokenStoreUnavailable();
          throw error;
        }
        current();
        return result;
      }
      function query(sql: string, values?: unknown[]): Promise<PgResult<Record<string, unknown>>>;
      function query(sql: { text: string; values?: unknown[]; rowMode?: string }): Promise<PgResult<unknown[]>>;
      async function query(sql: string | { text: string; values?: unknown[]; rowMode?: string }, values?: unknown[]) {
        current();
        // The driver call alone is the store: a statement that will not run is
        // the store failing, while this owner's own lifetime checks around it
        // stay the opaque refusal they were.
        const result =
          typeof sql === 'string'
            ? await throughApiTokenStoreAsync(() => client.query(sql, values))
            : await throughApiTokenStoreAsync(() => client.query(sql));
        current();
        return result;
      }
      const rawGuarded: PgQuery = { query: rawQuery };
      try {
        current();
        if (!tableLocked) {
          try {
            if (trust) await trust.through('auth', () => assertPostgresAuthStore(rawGuarded));
            else await assertPostgresAuthStore(rawGuarded);
          } catch (error) {
            trust?.forget();
            if (error instanceof ApiTokenStoreUnavailable) throw error;
            return refuse();
          }
          current();
          await rawQuery(`LOCK TABLE ${POSTGRES_STORE_META_TABLE}, ${tokens} IN ROW EXCLUSIVE MODE`);
        }
        let subjectKind: string;
        let subjectId: string;
        let service: boolean;
        if (knownSubject) {
          subjectKind = knownSubject.kind;
          subjectId = knownSubject.id;
          service = tenant !== undefined && subjectKind === 'service';
          if (subjectKind !== 'account' && !service) return refuse();
        } else {
          // Discovery is not the result. Lock account before token, matching
          // maintenance revoke when audit actor and token subject are identical.
          const initialRows = (await rawQuery(DISCOVERY_SQL, [id, scopedApp.id])).rows;
          if (initialRows.length !== 1) return refuse();
          const initial = initialRows[0];
          if (
            typeof initial.subject_kind !== 'string' ||
            typeof initial.subject_id !== 'string' ||
            !matchesApiTokenSecret(scopedApp.id, id, rawCredential, initial.digest)
          )
            return refuse();
          subjectKind = initial.subject_kind;
          subjectId = initial.subject_id;
          service = tenant !== undefined && subjectKind === 'service';
          if (subjectKind !== 'account' && !service) return refuse();
        }
        if (!service) {
          const accountLock = (await query(`SELECT id FROM ${accounts} WHERE id=$1 COLLATE "C" FOR SHARE`, [subjectId])).rows;
          if (accountLock.length !== 1 || accountLock[0].id !== subjectId) return refuse();
        }
        // Single locked read: acquires FOR SHARE on token (and its `$scope` parent, if any) strictly after
        // accountLock, and returns the EvalPlanQual post-lock token/parent rows, store_meta ownership check,
        // and the already-locked account row in one round trip.
        const bundleRows = (
          await rawQuery(
            service ? LOCKED_SERVICE_BUNDLE_SQL : LOCKED_BUNDLE_SQL,
            service
              ? [id, scopedApp.id, expectedBinding, API_TOKEN_STORE_ID]
              : [id, scopedApp.id, expectedBinding, API_TOKEN_STORE_ID, subjectId],
          )
        ).rows;
        if (bundleRows.length !== 1) return refuse();
        const bundle = bundleRows[0];
        const meta =
          bundle.meta && typeof bundle.meta === 'object' && !Array.isArray(bundle.meta) ? (bundle.meta as Record<string, unknown>) : null;
        const parsedMeta = meta && typeof meta.binding_json === 'string' ? parseApiTokenStoreBinding(meta.binding_json) : null;
        if (
          !meta ||
          meta.version !== API_TOKEN_STORE_VERSION ||
          meta.immutable !== false ||
          meta.matches !== true ||
          !parsedMeta ||
          parsedMeta.app_id !== scopedApp.id ||
          parsedMeta.store_id !== storeId
        )
          return refuse();
        const rawToken =
          bundle.token && typeof bundle.token === 'object' && !Array.isArray(bundle.token)
            ? ({ ...(bundle.token as Record<string, unknown>) } as Record<string, unknown>)
            : null;
        if (!rawToken) return refuse();
        const hasOauth = rawToken.__has_oauth;
        delete rawToken.__has_oauth;
        const stored = decodeApiTokenSqlRow(rawToken);
        if (
          stored.record.id !== id ||
          stored.record.appId !== scopedApp.id ||
          stored.record.subject.kind !== subjectKind ||
          stored.record.subject.id !== subjectId ||
          !matchesApiTokenSecret(scopedApp.id, id, rawCredential, stored.digest)
        )
          return refuse();
        const parent =
          bundle.parent && typeof bundle.parent === 'object' && !Array.isArray(bundle.parent)
            ? decodeApiTokenSqlRow(bundle.parent)
            : undefined;
        if (parent && (parent.record.appId !== scopedApp.id || parent.record.id !== stored.record.rowScope?.parentId)) return refuse();
        const account = service
          ? undefined
          : parsePostgresEligibleAccountRow(
              bundle.account && typeof bundle.account === 'object' && !Array.isArray(bundle.account)
                ? (bundle.account as Record<string, unknown>)
                : null,
              subjectId,
            );
        current();
        if (!service && !account) return refuse();
        /* A token the OAuth authorization server issued is honoured only where
           that server is configured, while its grant stands, and for the API
           it was issued for; the operator's ceiling narrows its roles first.
           Any other token has no row (sqliteApiTokenObservation.ts says the same). */
        const access =
          hasOauth === false
            ? []
            : (
                await query(
                  `SELECT k.app_id, k.oauth_api_version::float8 AS version, g.revoked_at::float8 AS revoked_at, g.expires_at::float8 AS expires_at
                   FROM ${tokens} k JOIN ${grants} g ON g.grant_id = k.oauth_grant_id WHERE k.token_id = $1 COLLATE "C" FOR SHARE OF g`,
                  [id],
                )
              ).rows;
        current();
        const instant = now();
        current();
        let record = stored.record;
        if (access.length) {
          const [row] = access;
          if (
            access.length !== 1 ||
            !input.oauth ||
            row.revoked_at !== null ||
            typeof row.expires_at !== 'number' ||
            !(row.expires_at > instant) ||
            row.app_id !== scopedApp.id ||
            row.version !== scopedApp.api.version
          )
            return refuse();
          const ceiling = input.oauth.roles;
          record = { ...record, roles: record.roles.filter((role) => ceiling.includes(role)) };
        }
        const bound = service
          ? narrowTenantServiceTokenScope(
              record,
              scopedApp,
              { appId: scopedApp.id, subject: stored.record.subject },
              scopeOperations,
              instant,
            )
          : tenant
            ? narrowTenantApiTokenScope(
                record,
                scopedApp,
                { appId: scopedApp.id, subject: stored.record.subject, eligible: true },
                scopeOperations,
                instant,
              )
            : undefined;
        const rowScope = observedRowScope(stored.record, scopedApp, parent?.record, instant);
        const scope =
          bound ??
          narrowApiTokenScope(
            record,
            scopedApp,
            {
              appId: scopedApp.id,
              subject: stored.record.subject,
              eligible: true,
              roles: account!.roles,
            },
            scopeOperations,
            instant,
          );
        current();
        return Object.freeze({
          stage: 'token-observation' as const,
          authorization: 'pending' as const,
          tokenId: scope.tokenId,
          appId: scope.appId,
          subject: scope.subject,
          version: stored.version,
          expiresAt: stored.record.expiresAt,
          roles: scope.roles,
          operations: scope.operations,
          ...(bound ? { tenant: bound.tenant } : {}),
          ...(rowScope ? { scope: rowScope } : {}),
        });
      } finally {
        live = false;
      }
    });
  } catch (error) {
    // A store that could not answer stays distinguishable; every judgement
    // this observer made stays the one opaque refusal it already was.
    if (error instanceof ApiTokenStoreUnavailable) throw error;
    return refuse();
  }
}
