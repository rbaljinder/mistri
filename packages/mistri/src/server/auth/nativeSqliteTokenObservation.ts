/**
 * SQLite bearer-token observation against the native SQLite auth store.
 * Split from nativeTokenObservation.ts so PostgreSQL servers and serve-core
 * never parse SQLite or command-catalog modules on cold start.
 */
import { isProxy } from 'node:util/types';
import { captureTenantData, recordRefusalCause } from '@mistriwork/engine/server/evidence.js';
import { STORE_META_TABLE } from '@mistriwork/engine/adapters/storeMeta.js';
import { cachedStatement } from '@mistriwork/engine/adapters/sqlite.js';
import type { AppDef } from '../../shared/appModel.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { DatabaseSync } from 'node:sqlite';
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
import { ApiTokenStoreUnavailable, throughApiTokenStore } from './apiTokenStoreFailure.js';
import { captureApiTokenCommandContext } from './apiTokenCommandContext.js';
import { nativeSqliteTokenOwner, type AppAuthRuntime, type AppAuthRuntimeBinding } from './auth.js';

interface NativeSqliteTokenOwner {
  readonly capture: (runtime: AppAuthRuntime) => AppAuthRuntimeBinding;
  readonly stores: WeakMap<AppAuthRuntime, DatabaseSync>;
  readonly oauthOf: (runtime: AppAuthRuntime) => { oauth?: Readonly<{ roles: readonly string[] }> };
  readonly localTokenOf?: (
    runtime: AppAuthRuntime,
  ) => Readonly<{ token: string; role: string; createdAt: number; expiresAt: number }> | undefined;
}

const tokenStoreNotReady = (cause: unknown): never => {
  throw recordRefusalCause(
    new Error(
      "This App's API token store could not be read: it is not provisioned, or not reachable. " +
        'Provision it first: mistri api-token provision (see mistri api-token --help).',
    ),
    cause,
  );
};

function acquireSqliteTokenObservation(
  owner: NativeSqliteTokenOwner,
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
      throughApiTokenStore(() => db.exec('BEGIN'));
      try {
        current();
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
    return refuse(error);
  }
}

/** Explicit private capability acquisition, not bearer admission. Only a
 * genuinely registered runtime supplies the native file; App/schema are the
 * trusted host's captured catalog, not proof of a serving deployment epoch. */
export function acquireSqliteApiTokenObservation(runtime: AppAuthRuntime, app: AppDef, schema: DatabaseSchema) {
  return acquireSqliteTokenObservation(nativeSqliteTokenOwner, runtime, app, schema);
}

/** Explicit private command-capable counterpart. Same genuine runtime/native
 * file proof and opaque observation lifetime; not command execution admission. */
export function acquireSqliteApiCommandTokenObservation(
  runtime: AppAuthRuntime,
  app: AppDef,
  schema: DatabaseSchema,
  registry: Parameters<typeof createSqliteAccountCommandTokenObserver>[2],
  evidence: Parameters<typeof createSqliteAccountCommandTokenObserver>[3],
) {
  return acquireSqliteTokenObservation(nativeSqliteTokenOwner, runtime, app, schema, { registry, evidence });
}

/** A tenant App's token observation on the native file, scoped by the tenant
 * catalog trusted composition built from the deployment's attested ownership —
 * its reads and, when it exposes them, its commands. Bound tokens only; never
 * the ordinary command evidence. Not membership observation: that is the
 * tenant runtime's, in the business store. */
export function acquireSqliteApiTenantTokenObservation(runtime: AppAuthRuntime, app: AppDef, catalog: ApiTenantCatalog) {
  return acquireSqliteTokenObservation(nativeSqliteTokenOwner, runtime, app, undefined, undefined, catalog);
}
