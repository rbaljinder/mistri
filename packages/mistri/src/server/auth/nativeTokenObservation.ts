/**
 * What reads a bearer token against the native auth store (SQLite file or
 * PostgreSQL pool), for the API's token observers (auth.ts exports the
 * acquire* doors).
 *
 * The runtime's private state stays in auth.ts: this module is handed the
 * owner's few accessors (`NativeTokenOwner`) rather than the maps, so a
 * token observer can only ask for what the genuine runtime holds, and a copy
 * or a proxy of a runtime still gets nothing.
 */
import { createHash } from 'node:crypto';
import { isAsyncFunction, isGeneratorFunction, isPromise, isProxy } from 'node:util/types';
import { captureTenantData, recordRefusalCause } from '@mistriwork/engine/server/evidence.js';
import { preparedDirectClient, type PgQuery, type PgClient, type PgResult } from '@mistriwork/engine/adapters/postgresPool.js';
import { apiReadCacheTtlMs } from '@mistriwork/engine/adapters/postgresReadCatalog.js';
import { assertPostgresAuthStore, authStoreLayoutTrust } from '../../adapters/auth/postgresAuthStore.js';
import { POSTGRES_STORE_META_TABLE, STORE_META_TABLE, postgresStoreMetaRow } from '@mistriwork/engine/adapters/storeMeta.js';
import { cachedStatement } from '@mistriwork/engine/adapters/sqlite.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import type { AppDef } from '../../shared/appModel.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import {
  observeSqliteAccountToken,
  observeSqliteTenantAccountToken,
  createSqliteAccountCommandTokenObserver,
} from './sqliteApiTokenObservation.js';
import { createSqliteApiTokenStore } from './sqliteApiTokenStore.js';
import { assertSqliteAuthTokenLayout } from '../../adapters/auth/sqliteAuthStoreLayout.js';
import { API_TOKEN_STORE_ID, parseApiTokenStoreBinding } from '../../adapters/auth/sqliteApiTokenLayout.js';
import { assertApiTokenSecretId } from '../api/apiTokenSecret.js';
import { apiReadTokenCatalog } from '../api/apiEventOperations.js';
import { checkApiReadCatalog } from '../api/apiReadCatalog.js';
import { narrowApiTokenScope, scopeOperation } from '../api/apiTokenScope.js';
import type { ApiTenantCatalog } from '../api/apiTenantCommandCatalog.js';
import { assertAppApiContext } from '../api/appApiValidation.js';
import { TransactionOperations } from '@mistriwork/engine/adapters/adapter.js';
import { observePostgresAccountToken } from './postgresApiTokenObservation.js';
import { ApiTokenStoreUnavailable, throughApiTokenStore, throughApiTokenStoreAsync } from './apiTokenStoreFailure.js';
import { captureApiTokenCommandContext } from './apiTokenCommandContext.js';
import { createPostgresApiTokenStore } from './postgresApiTokenStore.js';
import type { PgPool } from '@mistriwork/engine/adapters/postgresPool.js';
import type { DatabaseSync } from 'node:sqlite';
import type { AppAuthRuntime, AppAuthRuntimeBinding } from './auth.js';

const MAX_API_TOKEN_CACHE = 4_096;
const credentialDigests = new Map<string, string>();
const credentialDigest = (raw: string): string => {
  let digest = credentialDigests.get(raw);
  if (digest === undefined) {
    digest = createHash('sha256').update(raw).digest('base64url');
    if (credentialDigests.size >= MAX_API_TOKEN_CACHE) credentialDigests.delete(credentialDigests.keys().next().value!);
    credentialDigests.set(raw, digest);
  }
  return digest;
};

/** The runtime-private lookups auth.ts lends an observer: the genuine binding, the native store, the OAuth ceiling. */
interface NativeTokenOwner<Store> {
  readonly capture: (runtime: AppAuthRuntime) => AppAuthRuntimeBinding;
  readonly stores: WeakMap<AppAuthRuntime, Store>;
  readonly oauthOf: (runtime: AppAuthRuntime) => { oauth?: Readonly<{ roles: readonly string[] }> };
  readonly writeEpochOf?: (runtime: AppAuthRuntime) => number | undefined;
  readonly localTokenOf?: (
    runtime: AppAuthRuntime,
  ) => Readonly<{ token: string; role: string; createdAt: number; expiresAt: number }> | undefined;
}

/* The first read an API owner makes is the token store's own metadata; a
   store that never answers it has not been provisioned (or cannot be
   reached), and the server that will not start says so. */
const tokenStoreNotReady = (cause: unknown): never => {
  throw recordRefusalCause(
    new Error(
      "This App's API token store could not be read: it is not provisioned, or not reachable. " +
        'Provision it first: mistri api-token provision (see mistri api-token --help).',
    ),
    cause,
  );
};

export async function acquirePostgresTokenObservation(
  owner: NativeTokenOwner<PgPool>,
  runtime: AppAuthRuntime,
  app: AppDef,
  schema: DatabaseSchema | undefined,
  commands?: {
    registry: Parameters<typeof captureApiTokenCommandContext>[2];
    evidence: Parameters<typeof captureApiTokenCommandContext>[3];
  },
  tenantCatalog?: ApiTenantCatalog,
) {
  const refuse = (cause?: unknown): never => {
    throw recordRefusalCause(new Error('Native token observation is unavailable.'), cause);
  };
  try {
    const binding = owner.capture(runtime),
      pool = owner.stores.get(runtime);
    const capturedApp = captureTenantData(app),
      capturedSchema = schema === undefined ? undefined : captureTenantData(schema);
    if (!pool || capturedApp.id !== binding.appId) return refuse();
    if (!capturedApp.api) return refuse();
    const tenant = tenantCatalog === undefined ? undefined : captureTenantData(tenantCatalog);
    if (tenant ? commands !== undefined || capturedApp.auth?.rows !== 'tenant' : capturedApp.auth?.rows === 'tenant' || !capturedSchema)
      return refuse();
    const commandContext =
      commands &&
      (await import('./apiTokenCommandContext.js')).captureApiTokenCommandContext(
        capturedApp,
        capturedSchema!,
        commands.registry,
        commands.evidence,
      );
    if (!commandContext && !tenant) {
      assertAppApiContext(capturedApp);
      checkApiReadCatalog(capturedApp.api, capturedApp, capturedSchema!);
    }
    // The catalog the observations derive scope from: read-only, or combined.
    const observeInput = { app: commandContext?.app ?? capturedApp, schema: commandContext?.schema ?? capturedSchema };
    let retired = false;
    const pending = new Set<Promise<unknown>>();
    const current = () => {
      binding.assertCurrent();
      if (retired || owner.stores.get(runtime) !== pool) return refuse();
    };
    const trust = authStoreLayoutTrust(pool);
    const authTokenTable = runtimeTable('postgres', 'auth_api_token');
    const transaction = <T>(
      work: (client: PgQuery, operations: TransactionOperations, tableLocked: boolean) => Promise<T>,
      lockTables = false,
    ): Promise<T> => {
      current();
      // Register before any pool callback can reentrantly retire the owner.
      const operation = Promise.resolve().then(async () => {
        let client: PgClient | undefined,
          begun = false,
          broken = false,
          drained = false;
        let failed = false,
          value!: T;
        // Kept, so a store that could not answer stays distinguishable from a
        // judgement about the credential after this catch flattens both.
        let thrown: unknown;
        const operations = new TransactionOperations();
        try {
          current();
          client = await throughApiTokenStoreAsync(() => pool.connect());
          let runner: PgQuery;
          try {
            runner = await throughApiTokenStoreAsync(() => preparedDirectClient(client!));
          } catch (error) {
            broken = true;
            throw error;
          }
          current();
          function query(sql: string, values?: unknown[]): Promise<PgResult<Record<string, unknown>>>;
          function query(sql: { text: string; values?: unknown[]; rowMode?: string }): Promise<PgResult<unknown[]>>;
          async function query(sql: string | { text: string; values?: unknown[]; rowMode?: string }, values?: unknown[]) {
            current();
            const result = typeof sql === 'string' ? await runner.query(sql, values) : await runner.query(sql);
            current();
            return result;
          }
          // Even a failed BEGIN may have reached the server; cleanup must not
          // return an uncertain transaction to the native auth pool.
          // Read-only observation transactions only take ephemeral FOR SHARE locks;
          // disabling synchronous_commit locally avoids unnecessary WAL fsyncs on COMMIT.
          const willLock = lockTables && Boolean(trust.warm?.('auth'));
          const openSql = willLock
            ? `BEGIN; SET LOCAL synchronous_commit = off; LOCK TABLE ${POSTGRES_STORE_META_TABLE}, ${authTokenTable} IN ROW EXCLUSIVE MODE`
            : 'BEGIN; SET LOCAL synchronous_commit = off';
          begun = true;
          try {
            await query(openSql);
          } catch {
            broken = true;
            throw new ApiTokenStoreUnavailable();
          }
          value = await work({ query }, operations, willLock);
          current();
          await operations.finish();
          drained = true;
          current();
          try {
            await client.query('COMMIT');
          } catch {
            broken = true;
            throw new ApiTokenStoreUnavailable();
          }
          begun = false;
          current();
        } catch (error) {
          failed = true;
          thrown = error;
          trust.forget();
        } finally {
          try {
            if (!drained) {
              try {
                await operations.finish();
              } catch {
                /* Original refusal retained. */
              }
            }
            if (client && begun) {
              try {
                await client.query('ROLLBACK');
              } catch {
                broken = true;
              }
            }
          } finally {
            if (client) {
              try {
                client.release(broken);
              } catch {
                failed = true;
              }
            }
          }
        }
        // A store that could not be read decided nothing about the credential;
        // anything else stays the one opaque refusal it already was.
        if (failed) {
          if (thrown instanceof ApiTokenStoreUnavailable) throw thrown;
          return refuse();
        }
        return value;
      });
      pending.add(operation);
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
      );
      return operation;
    };
    const storeId = await transaction(async (client, operations) => {
      await trust.through('auth', () => assertPostgresAuthStore(client));
      current();
      const bindingRow = await postgresStoreMetaRow(client, API_TOKEN_STORE_ID);
      const parsed = parseApiTokenStoreBinding(bindingRow?.bindingJson ?? null);
      if (!parsed) return refuse();
      const id = parsed.store_id;
      assertApiTokenSecretId(id);
      await createPostgresApiTokenStore(client, operations, { appId: binding.appId, storeId: id }, current, trust).lookup(id);
      current();
      return id;
    }).catch(tokenStoreNotReady);
    current();
    type Observation = Awaited<ReturnType<typeof observePostgresAccountToken>>;
    const handles = new WeakMap<object, Observation>();
    const handedOff = new WeakSet<object>();
    const hasMutatingScope =
      Boolean(commands) ||
      Boolean(tenant?.operations.some((op) => op.id.startsWith('command:'))) ||
      Boolean(observeInput.app.api?.scopes && Object.keys(observeInput.app.api.scopes).length > 0);
    const cacheTtlMs = hasMutatingScope ? 0 : apiReadCacheTtlMs();
    interface CachedObservation {
      readonly value: Observation;
      readonly digest: string;
      readonly validUntil: number;
      readonly epoch: number | undefined;
    }
    interface InFlightObservation {
      readonly epoch: number | undefined;
      readonly promise: Promise<Observation>;
    }
    const tokenCache = new Map<string, CachedObservation>();
    const cachedHandles = new WeakMap<object, CachedObservation>();
    const handleCredentials = new WeakMap<object, string>();
    const inFlight = new Map<string, InFlightObservation>();
    const currentEpoch = () => owner.writeEpochOf?.(runtime);
    const getCached = (digest: string): CachedObservation | undefined => {
      if (cacheTtlMs <= 0) return undefined;
      const entry = tokenCache.get(digest);
      if (!entry) return undefined;
      const now = Date.now();
      if (now >= entry.validUntil || !(entry.value.expiresAt > now) || entry.epoch !== currentEpoch()) {
        tokenCache.delete(digest);
        return undefined;
      }
      tokenCache.delete(digest);
      tokenCache.set(digest, entry);
      return entry;
    };
    const putCached = (digest: string, value: Observation, epochBefore: number | undefined): CachedObservation | undefined => {
      if (cacheTtlMs <= 0) return undefined;
      const epochAfter = currentEpoch();
      if (epochBefore !== epochAfter) return undefined;
      const now = Date.now();
      const validUntil = Math.min(now + cacheTtlMs, value.expiresAt);
      if (!(validUntil > now)) return undefined;
      const entry: CachedObservation = Object.freeze({ value, digest, validUntil, epoch: epochAfter });
      if (tokenCache.size >= MAX_API_TOKEN_CACHE) tokenCache.delete(tokenCache.keys().next().value!);
      tokenCache.set(digest, entry);
      return entry;
    };
    return Object.freeze({
      /** Trusted composition only: send an already serialized response while
       * the native subject/token locks remain held. No client or observation
       * escapes to the callback. This does not prove business-schema lifetime.
       * Once entered, a callback or cleanup failure is irreversible uncertainty,
       * never permission to retry the callback or emit another response. */
      handoff: async (credential: unknown, expectedHandle: unknown, send: () => void) => {
        let entered = false;
        try {
          current();
          if (
            typeof send !== 'function' ||
            isProxy(send) ||
            isAsyncFunction(send) ||
            isGeneratorFunction(send) ||
            !expectedHandle ||
            typeof expectedHandle !== 'object' ||
            isProxy(expectedHandle)
          )
            return refuse();
          const expected = handles.get(expectedHandle);
          const now = Date.now();
          if (!expected || handedOff.has(expectedHandle) || !(expected.expiresAt > now)) return refuse();
          // Claim before the first await; concurrent calls cannot reuse a send.
          handedOff.add(expectedHandle);
          const cached = cacheTtlMs > 0 ? cachedHandles.get(expectedHandle) : undefined;
          const credentialMatchesCached =
            cached !== undefined &&
            typeof credential === 'string' &&
            (handleCredentials.get(expectedHandle) === credential || credentialDigest(credential) === cached.digest);
          if (credentialMatchesCached && now < cached.validUntil && cached.epoch === currentEpoch()) {
            current();
            entered = true;
            const result: unknown = send();
            if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
            if (result !== undefined) return refuse();
            current();
            return Object.freeze({ stage: 'token-handoff' as const, outcome: 'complete' as const });
          }
          // When read caching is enabled and a handle crossed its 30s TTL boundary while the
          // business query ran, coalesce concurrent revalidations onto a single fresh DB observation
          // instead of stampeding the auth store with N parallel LOCK TABLE transactions.
          if (credentialMatchesCached) {
            const digest = cached.digest;
            const refreshed = getCached(digest);
            let observed: Observation;
            if (refreshed && refreshed.validUntil > cached.validUntil && refreshed.epoch === currentEpoch()) {
              observed = refreshed.value;
            } else {
              const epochBefore = currentEpoch();
              const loadFresh = () =>
                transaction(
                  (client, operations, tableLocked) =>
                    observePostgresAccountToken(
                      client,
                      operations,
                      {
                        app: observeInput.app,
                        schema: observeInput.schema,
                        storeId,
                        assertCurrent: current,
                        trust,
                        tableLocked,
                        knownSubject: expected.subject,
                        ...owner.oauthOf(runtime),
                      },
                      credential,
                      Date.now,
                      commandContext?.catalog,
                      tenant,
                    ),
                  true,
                );
              let flight = inFlight.get(digest);
              if (!flight || flight.epoch !== epochBefore) {
                const started: InFlightObservation = {
                  epoch: epochBefore,
                  promise: loadFresh().finally(() => {
                    if (inFlight.get(digest) === started) inFlight.delete(digest);
                  }),
                };
                inFlight.set(digest, started);
                flight = started;
              }
              observed = await flight.promise;
              if (flight.epoch !== currentEpoch()) observed = await loadFresh();
              else putCached(digest, observed, flight.epoch);
            }
            current();
            if (!(observed.expiresAt > Date.now()) || (observed !== expected && JSON.stringify(observed) !== JSON.stringify(expected)))
              return refuse();
            entered = true;
            const result: unknown = send();
            if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
            if (result !== undefined) return refuse();
            current();
            return Object.freeze({ stage: 'token-handoff' as const, outcome: 'complete' as const });
          }
          await transaction(async (client, operations, tableLocked) => {
            const observed = await observePostgresAccountToken(
              client,
              operations,
              {
                app: observeInput.app,
                schema: observeInput.schema,
                storeId,
                assertCurrent: current,
                trust,
                tableLocked,
                knownSubject: expected.subject,
                ...owner.oauthOf(runtime),
              },
              credential,
              Date.now,
              commandContext?.catalog,
              tenant,
            );
            await operations.finish();
            current();
            if (!(observed.expiresAt > Date.now()) || JSON.stringify(observed) !== JSON.stringify(expected)) return refuse();
            entered = true;
            const result: unknown = send();
            // Never inspect a then getter. Native promises are drained solely
            // to avoid an unhandled rejection from an invalid trusted callback.
            if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
            if (result !== undefined) return refuse();
          }, true);
          current();
          return Object.freeze({ stage: 'token-handoff' as const, outcome: 'complete' as const });
        } catch {
          if (!entered) return refuse();
          return Object.freeze({ stage: 'token-handoff' as const, outcome: 'uncertain' as const });
        }
      },
      retire: async () => {
        retired = true;
        tokenCache.clear();
        await Promise.allSettled([...pending]);
      },
      observe: async (credential: unknown): Promise<Readonly<object>> => {
        try {
          current();
          const digest = cacheTtlMs > 0 && typeof credential === 'string' ? credentialDigest(credential) : undefined;
          if (digest !== undefined) {
            const hit = getCached(digest);
            if (hit) {
              const handle = Object.freeze(Object.create(null) as object);
              handles.set(handle, hit.value);
              cachedHandles.set(handle, hit);
              handleCredentials.set(handle, credential as string);
              return handle;
            }
          }
          const epochBefore = digest !== undefined ? currentEpoch() : undefined;
          const load = () =>
            transaction(
              (client, operations, tableLocked) =>
                observePostgresAccountToken(
                  client,
                  operations,
                  {
                    app: observeInput.app,
                    schema: observeInput.schema,
                    storeId,
                    assertCurrent: current,
                    trust,
                    tableLocked,
                    ...owner.oauthOf(runtime),
                  },
                  credential,
                  Date.now,
                  commandContext?.catalog,
                  tenant,
                ),
              true,
            );
          let value: Observation;
          let cacheEpoch: number | undefined;
          let shouldCache = false;
          if (digest !== undefined) {
            let flight = inFlight.get(digest);
            if (!flight || flight.epoch !== epochBefore) {
              const started: InFlightObservation = {
                epoch: epochBefore,
                promise: load().finally(() => {
                  if (inFlight.get(digest) === started) inFlight.delete(digest);
                }),
              };
              inFlight.set(digest, started);
              flight = started;
            }
            value = await flight.promise;
            if (flight.epoch !== currentEpoch()) {
              value = await load();
            } else {
              cacheEpoch = flight.epoch;
              shouldCache = true;
            }
          } else {
            value = await load();
          }
          current();
          const handle = Object.freeze(Object.create(null) as object);
          handles.set(handle, value);
          if (digest !== undefined && shouldCache) {
            const stored = putCached(digest, value, cacheEpoch);
            if (stored) {
              cachedHandles.set(handle, stored);
              handleCredentials.set(handle, credential as string);
            }
          }
          return handle;
        } catch (error) {
          if (error instanceof ApiTokenStoreUnavailable) throw error;
          return refuse();
        }
      },
      /** Provenance/lifetime only, not a fresh token or role observation. */
      inspect: (handle: unknown): Observation => {
        try {
          current();
          if (!handle || typeof handle !== 'object' || isProxy(handle)) return refuse();
          const value = handles.get(handle);
          if (!value || !(value.expiresAt > Date.now())) return refuse();
          return value;
        } catch {
          return refuse();
        }
      },
    });
  } catch (error) {
    // Kept for the operator: a server that will not start says why.
    return refuse(error);
  }
}

export function acquireSqliteTokenObservation(
  owner: NativeTokenOwner<DatabaseSync>,
  runtime: AppAuthRuntime,
  app: AppDef,
  schema: DatabaseSchema | undefined,
  commands?: {
    registry: Parameters<typeof createSqliteAccountCommandTokenObserver>[2];
    evidence: Parameters<typeof createSqliteAccountCommandTokenObserver>[3];
  },
  tenantCatalog?: ApiTenantCatalog,
) {
  const refuse = (cause?: unknown): never => {
    throw recordRefusalCause(new Error('Native token observation is unavailable.'), cause);
  };
  try {
    const binding = owner.capture(runtime),
      db = owner.stores.get(runtime),
      local = owner.localTokenOf?.(runtime);
    const capturedApp = captureTenantData(app),
      capturedSchema = schema === undefined ? undefined : captureTenantData(schema);
    if (capturedApp.id !== binding.appId) return refuse();
    if (!capturedApp.api) return refuse();
    const tenant = tenantCatalog === undefined ? undefined : captureTenantData(tenantCatalog);
    if (tenant ? commands !== undefined || capturedApp.auth?.rows !== 'tenant' : capturedApp.auth?.rows === 'tenant' || !capturedSchema)
      return refuse();
    if (local && !tenant) {
      const commandContext = commands && captureApiTokenCommandContext(capturedApp, capturedSchema!, commands.registry, commands.evidence);
      if (!commandContext) {
        assertAppApiContext(capturedApp);
        checkApiReadCatalog(capturedApp.api, capturedApp, capturedSchema!);
      }
      const ops = commandContext
        ? commandContext.catalog.operations.map((operation) => scopeOperation(operation))
        : apiReadTokenCatalog(capturedApp.api, capturedApp, capturedSchema!).operations.map((operation) => scopeOperation(operation));
      let retired = false;
      const current = () => {
        binding.assertCurrent();
        if (retired) return refuse();
      };
      type Observation = ReturnType<typeof observeSqliteAccountToken>;
      const handles = new WeakMap<object, Observation>();
      return Object.freeze({
        retire: () => {
          retired = true;
        },
        observe: (credential: unknown): Readonly<object> => {
          try {
            current();
            if (typeof credential !== 'string' || credential !== local.token) return refuse();
            const now = Date.now();
            const subject = Object.freeze({ kind: 'account' as const, id: 'local-operator' });
            const scope = narrowApiTokenScope(
              {
                id: '00000000-0000-4000-8000-000000000001',
                appId: capturedApp.id,
                subject,
                label: 'local-mode',
                roles: [local.role],
                createdAt: local.createdAt,
                createdBy: 'local-operator',
                expiresAt: local.expiresAt,
              },
              capturedApp,
              { appId: capturedApp.id, subject, eligible: true, roles: [local.role] },
              ops,
              now,
            );
            const value: Observation = Object.freeze({
              stage: 'token-observation' as const,
              authorization: 'pending' as const,
              tokenId: scope.tokenId,
              appId: scope.appId,
              subject: scope.subject,
              version: '1',
              expiresAt: local.expiresAt,
              roles: scope.roles,
              operations: scope.operations,
            });
            const handle = Object.freeze(Object.create(null) as object);
            handles.set(handle, value);
            return handle;
          } catch {
            return refuse();
          }
        },
        inspect: (handle: unknown): Observation => {
          try {
            current();
            if (!handle || typeof handle !== 'object' || isProxy(handle)) return refuse();
            const value = handles.get(handle);
            if (!value || !(value.expiresAt > Date.now())) return refuse();
            return value;
          } catch {
            return refuse();
          }
        },
      });
    }
    if (!db) return refuse();
    const commandObserver =
      commands && createSqliteAccountCommandTokenObserver(capturedApp, capturedSchema!, commands.registry, commands.evidence);
    if (!commandObserver && !tenant) {
      assertAppApiContext(capturedApp);
      checkApiReadCatalog(capturedApp.api, capturedApp, capturedSchema!);
    }
    let retired = false;
    const current = () => {
      binding.assertCurrent();
      if (retired || owner.stores.get(runtime) !== db) return refuse();
    };
    const transaction = <T>(work: () => T): T => {
      current();
      if (db.isTransaction) return refuse();
      // A file that will not open a transaction, or will not commit one, has
      // decided nothing about any credential: that is the store being down.
      throughApiTokenStore(() => db.exec('BEGIN'));
      try {
        current();
        // SQLite's BEGIN is deferred, so a locked or unreadable file refuses at
        // the first read, not at BEGIN. This one reads the store's own metadata
        // and no token, so it can never stand in for a judgement about a
        // credential — it only answers whether the store can be read at all.
        throughApiTokenStore(() => {
          cachedStatement(db, `SELECT store_id FROM main."${STORE_META_TABLE}" WHERE store_id = ? COLLATE BINARY LIMIT 1`).get(
            API_TOKEN_STORE_ID,
          );
        });
        const value = work();
        current();
        throughApiTokenStore(() => db.exec('COMMIT'));
        current();
        return value;
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    };
    const storeId = (() => {
      try {
        return transaction(() => {
          assertSqliteAuthTokenLayout(db);
          const rows = cachedStatement(
            db,
            `SELECT CAST(binding_json AS BLOB) AS binding FROM main."${STORE_META_TABLE}" WHERE store_id = ? COLLATE BINARY`,
          ).all(API_TOKEN_STORE_ID);
          if (rows.length !== 1 || !(rows[0].binding instanceof Uint8Array)) return refuse();
          const parsed = parseApiTokenStoreBinding(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rows[0].binding));
          if (!parsed) return refuse();
          const id = parsed.store_id;
          assertApiTokenSecretId(id);
          // This forces the shared exact metadata/layout validator, including
          // App binding, even when no token records exist yet.
          createSqliteApiTokenStore(db, { appId: binding.appId, storeId: id }, current).lookup(id);
          return id;
        });
      } catch (error) {
        return tokenStoreNotReady(error);
      }
    })();
    type Observation = ReturnType<typeof observeSqliteAccountToken>;
    const handles = new WeakMap<object, Observation>();
    return Object.freeze({
      retire: () => {
        retired = true;
      },
      observe: (credential: unknown): Readonly<object> => {
        try {
          const value = transaction(() =>
            tenant
              ? observeSqliteTenantAccountToken(
                  db,
                  { app: capturedApp, catalog: tenant, storeId, assertCurrent: current, ...owner.oauthOf(runtime) },
                  credential,
                  Date.now(),
                )
              : commandObserver
                ? commandObserver(db, { storeId, assertCurrent: current, ...owner.oauthOf(runtime) }, credential, Date.now())
                : observeSqliteAccountToken(
                    db,
                    { app: capturedApp, schema: capturedSchema!, storeId, assertCurrent: current, ...owner.oauthOf(runtime) },
                    credential,
                    Date.now(),
                  ),
          );
          current();
          const handle = Object.freeze(Object.create(null) as object);
          handles.set(handle, value);
          return handle;
        } catch (error) {
          if (error instanceof ApiTokenStoreUnavailable) throw error;
          return refuse();
        }
      },
      /** Provenance/lifetime inspection only. Not a new account/role/token
       * observation: callers must freshly observe before admission. */
      inspect: (handle: unknown): Observation => {
        try {
          current();
          if (!handle || typeof handle !== 'object' || isProxy(handle)) return refuse();
          const value = handles.get(handle);
          if (!value || !(value.expiresAt > Date.now())) return refuse();
          return value;
        } catch {
          return refuse();
        }
      },
    });
  } catch (error) {
    // Kept for the operator: a server that will not start says why.
    return refuse(error);
  }
}
