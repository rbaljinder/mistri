/**
 * Private built-in provenance registry for `AppAuthRuntime` instances: WeakMap
 * ownership tables, runtime verification and registration, native token/store
 * observation acquisition, and store-separation checks.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { isProxy } from 'node:util/types';
import type { PgPool } from '@mistriwork/engine/adapters/postgresPool.js';
import { captureTenantData, denyTenant, denyTenantFor, tenantIdentifier } from '@mistriwork/engine/server/evidence.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { AppDef, AppSignIn } from '../../shared/appModel.js';
import type { ApiTenantCatalog } from '../api/apiTenantCommandCatalog.js';
import type { AccountAdministrationRuntime } from './accountAdministration.js';
import type { captureApiTokenCommandContext } from './apiTokenCommandContext.js';
import type { AuthStoreHandle } from './authStore.js';
import {
  assertAuthStoreSeparation,
  assertPostgresAuthStoreServerSeparation,
  type AuthStoreExclusion,
  type PostgresSeparationConnection,
} from './authStoreSeparation.js';
import type { UserAccessTokenOptions } from './delegatedTokens.js';
import type { HostSignIn } from './hostHandoff.js';
import { localApiTokenRecordOf } from './localAuth.js';
import { createNativeSignInAge } from './nativeSignInAge.js';
import type { AccountRoles, StoreObserver } from './storeObserver.js';

export interface Identity {
  id: string;
  /** The email, which is how a person is named in the journal. */
  who: string;
  role?: string;
  /** The account's own name, for a dashboard that greets its reader (appGreeting.ts): words on a screen, never
      an authority, and absent where it is not a plain line of text. */
  name?: string;
  /** The sign-in store says the account proved its email (a verification link): what a link by email needs. */
  emailVerified?: true;
  /** Anyone may sign up here and this account has not proved its email: until it does, the address names
      nobody — no `me`, no inbox — since any visitor could have typed it (appStamps.ts signedInAs). */
  emailUnproven?: true;
  /** And this App sends mail, so the person can be told to follow the link, and sent another. */
  emailAsked?: true;
}

/** Server-only identity for one particular verified login, never a cookie token
 * or browser credential. A same-account new login has a different session ID. */
export interface VerifiedSessionInstance {
  readonly identity: Readonly<Identity>;
  readonly sessionId: string;
  readonly expiresAt: number;
}

export interface AppAuthRuntime {
  /** Captured by suite composition; absent for standalone Apps. */
  readonly suite?: Readonly<{ basePath: string }>;
  /** Only the built-in own-account name editor, not general user management. */
  accountProfile?: true;
  /** An administrator's accounts screen (accountAdministration.ts): the
      accounts, their roles and whether each signs in, through Better Auth's
      admin API with the request's own session. Absent where nothing signs in. */
  accounts?: AccountAdministrationRuntime;
  /** A forgotten password is reset by a one-time link the server delivers
   * (`passwordResetDelivery`). Absent: an administrator resets it. */
  passwordReset?: 'link';
  /** The manifest's block, for what the client is told. */
  spec: AppSignIn;
  /** The words on each identity provider's button, by how `auth.providers` names it: never its configuration. */
  labels?: Readonly<Record<string, string>>;
  /** The Better Auth routes, mounted under /api/auth. */
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Who this request is, by its session cookie, or null. */
  session: (req: IncomingMessage) => Promise<Identity | null>;
  /** Non-memoized, non-sliding session re-verification for long-lived streams (liveRoute.ts). */
  freshSession?: (req: IncomingMessage) => Promise<Identity | null>;
  /** Optional for other auth implementations; tenant contexts require it and
   * never substitute the account-only session() method. */
  sessionInstance?: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  /** Where sessions live, for the startup log: the file's path, or a
   * `postgres://` URL shown without its password. */
  store: string;
  /** Release the session store after requests have drained. Idempotent. */
  close: () => void;
  /** Short-lived bearers for one surface of a headless App (surfaceToken.ts): minted from a request's session
      cookie for a server component, and admitted at the door in place of that session. Absent where nothing signs in. */
  surfaceTokens?: Readonly<{
    mint(request: { headers: { get(name: string): string | null } }, input: { surface: string; ttl?: number }): Promise<string>;
    /** The person and surface a request's surface token stands for, or `undefined` for one that does not hold (tampered, expired,
        its session ended). Admitted, `session(req)` answers that person for this request and no other. */
    admit(req: IncomingMessage): Promise<{ identity: Identity; surface: string } | undefined>;
  }>;
  /** Hosts that sign people in for this App (embed/): the origins they are on, and a cross-origin
      bearer as the session cookie it stands for. Absent where the config file names none. */
  embed?: Readonly<{
    origins: ReadonlySet<string>;
    sessionCookie: string;
    bearer: (req: IncomingMessage) => Promise<string | undefined>;
  }>;
  /** Invalidate cached auth/API-token store reads (L1, L2 rev marker, auth.evict, session.evict, writeEpoch). */
  invalidateAuthReads?: () => void;
  /** Server-only: load, decrypt, and (if expiring within 60s) refresh a user's delegated OIDC access token. */
  userAccessToken?: (accountId: string, options?: UserAccessTokenOptions) => Promise<string | undefined>;
}

/** Private built-in provenance, not a structural alternative auth provider.
 * The composition owner must drain requests before closing the auth store. */
export interface AppAuthRuntimeBinding {
  readonly appId: string;
  readonly spec: AppSignIn;
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly sessionInstance: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  /** Final synchronous observation of a proof issued by this binding. This is
   * not a credential verifier or a distributed auth/business transaction. */
  readonly assertSessionCurrent: (proof: VerifiedSessionInstance) => void;
  /** Private exact native user-ID existence only, not email verification or an
   * authorization decision. The owner must authorize before using this lookup.
   * Synchronous stores only: refuses on a PostgreSQL store (`lookupAccountCurrent`). */
  readonly lookupAccount: (accountId: string) => Readonly<{ accountId: string }> | null;
  /** Current native account/ban eligibility, independent of any ongoing login.
   * Private observation only: no tenant grant or distributed transaction.
   * Synchronous stores only, as `lookupAccount`. */
  readonly lookupEligibleAccount: (accountId: string) => Readonly<{ accountId: string }> | null;
  readonly close: () => void;
  readonly assertCurrent: () => void;
  /** Whether the store can be read synchronously: the file store. A PostgreSQL
   * store is observed with the asynchronous methods below, which the owner calls
   * at its last await before COMMIT; there `assertSessionCurrent` checks only
   * what needs no read — a proof this binding issued, not yet expired. */
  readonly synchronous: boolean;
  /** A fresh observation of an issued proof's session and account in the
   * store: refuses a session that ended, was shortened or is impersonated, and
   * an account that is banned. On the file store, `assertSessionCurrent`. */
  readonly observeSession: (proof: VerifiedSessionInstance) => Promise<void>;
  readonly lookupAccountCurrent: (accountId: string) => Promise<Readonly<{ accountId: string }> | null>;
  readonly lookupEligibleAccountCurrent: (accountId: string) => Promise<Readonly<{ accountId: string }> | null>;
  /** One native row observation, not a token verifier or an admitted principal.
   * Null roles mean no roles; signup defaults never broaden this observation. */
  readonly lookupEligibleAccountRolesCurrent: (accountId: string) => Promise<AccountRoles | null>;
  /** The hosts that sign people in here, for a server's cross-origin door (embed/crossOrigin.ts). */
  readonly embed?: AppAuthRuntime['embed'];
}

export const authRuntimes = new WeakMap<AppAuthRuntime, AppAuthRuntimeBinding>();
export const nativeTokenFiles = new WeakMap<AppAuthRuntime, DatabaseSync>();
export const nativeTokenPools = new WeakMap<AppAuthRuntime, PgPool>();
export const nativeTokenReads = new WeakMap<AppAuthRuntime, NonNullable<AuthStoreHandle['reads']>>();
export const suiteAuthSources = new WeakMap<AppAuthRuntime, AppAuthRuntime>();
export const nativeSignInAges = new WeakMap<AppAuthRuntime, ReturnType<typeof createNativeSignInAge>>();
export const nativeDisplayNames = new WeakMap<AppAuthRuntime, Readonly<{ displayName(proof: VerifiedSessionInstance): string }>>();
export const nativeStepUpProviders = new WeakMap<
  AppAuthRuntime,
  Readonly<{ provider(proof: VerifiedSessionInstance): string | undefined }>
>();
export const nativeHostSignIns = new WeakMap<AppAuthRuntime, HostSignIn>();
/** Where the deployment's OAuth authorization server issues for this runtime's App: the ceiling on its tokens' roles.
 * Absent, a token it issued is refused (the token observers). */
export const nativeOAuth = new WeakMap<AppAuthRuntime, Readonly<{ roles: readonly string[] }>>();

const oauthOf = (runtime: AppAuthRuntime) => {
  const oauth = nativeOAuth.get(runtime);
  return oauth ? { oauth } : {};
};
const writeEpochOf = (runtime: AppAuthRuntime) => nativeTokenReads.get(runtime)?.writeEpoch?.();

// What the token observers (nativeTokenObservation.ts / nativeSqliteTokenObservation.ts) may ask of a runtime: only these, never the maps' other readers.
const nativePoolOwner = { capture: captureAppAuthRuntime, stores: nativeTokenPools, oauthOf, writeEpochOf };
export const nativeSqliteTokenOwner = {
  capture: captureAppAuthRuntime,
  stores: nativeTokenFiles,
  oauthOf,
  localTokenOf: localApiTokenRecordOf,
};

/** Native issued-proof age only; not a support grant or a structural provider port. */
export function captureNativeSignInAge(runtime: AppAuthRuntime) {
  captureAppAuthRuntime(runtime);
  return nativeSignInAges.get(runtime) ?? denyTenant();
}

/** The display name the native store held when it issued a proof, for a record
 * others read (a support session's audit), where the email must not appear.
 * Only a proof this runtime issued has one; a copy or a proxy has none. */
export function captureNativeDisplayName(runtime: AppAuthRuntime) {
  captureAppAuthRuntime(runtime);
  return nativeDisplayNames.get(runtime) ?? denyTenant();
}

/** The identity provider a proof's session came through, where a step-up goes back to: absent for any
 * other sign-in. Only a proof this runtime issued has one; a copy or a proxy has none. */
export function captureNativeStepUpProvider(runtime: AppAuthRuntime) {
  captureAppAuthRuntime(runtime);
  return nativeStepUpProviders.get(runtime) ?? denyTenant();
}

/** The sign-in handed to tenants' hosts, where this runtime signs people in; undefined where it signs no one in. */
export function captureHostSignIn(runtime: AppAuthRuntime): HostSignIn | undefined {
  captureAppAuthRuntime(runtime);
  return nativeHostSignIns.get(runtime);
}

/** Genuine native-pool observation only. The composition owner must retire
 * and drain this capability before closing auth; this is not HTTP admission. */
export async function acquirePostgresApiTokenObservation(runtime: AppAuthRuntime, app: AppDef, schema: DatabaseSchema) {
  const { acquirePostgresTokenObservation } = await import('./nativeTokenObservation.js');
  return acquirePostgresTokenObservation(nativePoolOwner, runtime, app, schema);
}

/** Explicit private command-capable counterpart, as on SQLite: the same native
 * pool, held transactions, retirement and handoff, with the combined read +
 * command catalog instead of the read-only assertion. Not execution admission. */
export async function acquirePostgresApiCommandTokenObservation(
  runtime: AppAuthRuntime,
  app: AppDef,
  schema: DatabaseSchema,
  registry: Parameters<typeof captureApiTokenCommandContext>[2],
  evidence: Parameters<typeof captureApiTokenCommandContext>[3],
) {
  const { acquirePostgresTokenObservation } = await import('./nativeTokenObservation.js');
  return acquirePostgresTokenObservation(nativePoolOwner, runtime, app, schema, { registry, evidence });
}

/** A tenant App's token observation on the same native pool, held transactions
 * and handoff, scoped by the tenant catalog trusted composition built from the
 * deployment's attested ownership — its reads and, when it exposes them, its
 * commands. Bound tokens only; never the ordinary command evidence. */
export async function acquirePostgresApiTenantTokenObservation(runtime: AppAuthRuntime, app: AppDef, catalog: ApiTenantCatalog) {
  const { acquirePostgresTokenObservation } = await import('./nativeTokenObservation.js');
  return acquirePostgresTokenObservation(nativePoolOwner, runtime, app, undefined, undefined, catalog);
}

/** One operation in one transaction of the native store this runtime's API tokens live in (oauthStore.ts): how a
 * `$scope` child token (apiScopeMint.ts) is read against its parent and inserted beside it. Trusted composition only. */
export async function acquireApiTokenStoreOperation(runtime: AppAuthRuntime, appId: string) {
  captureAppAuthRuntime(runtime);
  const { sqliteOAuthStore, postgresOAuthStore } = await import('./oauthStore.js');
  const file = nativeTokenFiles.get(runtime);
  if (file) return sqliteOAuthStore(file, appId);
  const pool = nativeTokenPools.get(runtime);
  return pool ? postgresOAuthStore(pool, appId) : denyTenant();
}

export function captureAppAuthRuntime(runtime: AppAuthRuntime): AppAuthRuntimeBinding {
  try {
    if (!runtime || typeof runtime !== 'object' || isProxy(runtime)) return denyTenant();
    const binding = authRuntimes.get(runtime);
    if (!binding) return denyTenant();
    binding.assertCurrent();
    return binding;
  } catch {
    return denyTenant();
  }
}

/** Injection cannot bypass the store fence: resolve the private native owner,
 * never a caller-provided store label, and compare before mounting a child. */
export async function assertAppAuthStoreSeparation(
  runtime: AppAuthRuntime,
  exclusions: readonly AuthStoreExclusion[],
  connections: readonly PostgresSeparationConnection[],
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const binding = captureAppAuthRuntime(runtime);
  const source = suiteAuthSources.get(runtime) ?? runtime;
  captureAppAuthRuntime(source);
  const db = nativeTokenFiles.get(source),
    pool = nativeTokenPools.get(source);
  if (db) {
    const file = db
      .prepare('PRAGMA database_list')
      .all()
      .find((row) => row.name === 'main')?.file;
    if (typeof file !== 'string' || !file) return denyTenant();
    for (const exclusion of exclusions) assertAuthStoreSeparation(file, exclusion);
  } else if (pool) await assertPostgresAuthStoreServerSeparation(pool, connections, environment);
  else return denyTenant();
  binding.assertCurrent();
}

export function registerAppAuthRuntime(
  runtime: AppAuthRuntime,
  appId: string,
  closed: () => boolean,
  observer: StoreObserver,
  signInInstants: WeakMap<VerifiedSessionInstance, number>,
  displayNames: WeakMap<VerifiedSessionInstance, string>,
  stepUps: { instants: WeakMap<VerifiedSessionInstance, number | null>; providers: WeakMap<VerifiedSessionInstance, string> },
): void {
  /* Listed once: a tenant request asks `assertCurrent` dozens of times, and
     listing the captured descriptors anew each time was one of the largest
     allocations a request made. The runtime itself is still read every time. */
  let frozen = Object.isFrozen(runtime);
  const descKeys = frozen ? [] : Object.keys(runtime);
  const descValues = frozen ? [] : descKeys.map((key) => Object.getOwnPropertyDescriptor(runtime, key)!);
  const prototype = Object.getPrototypeOf(runtime);
  const { handler, sessionInstance, close, spec, embed } = runtime;
  const proofs = new WeakSet<VerifiedSessionInstance>();
  if (!sessionInstance) return denyTenant();
  const assertCurrent = () => {
    try {
      if (closed()) return denyTenant();
      if (frozen) return;
      if (Object.getPrototypeOf(runtime) !== prototype) return denyTenant();
      const nowFrozen = Object.isFrozen(runtime);
      if (nowFrozen && Reflect.ownKeys(runtime).length !== descKeys.length) return denyTenant();
      for (let i = 0; i < descKeys.length; i++) {
        const captured = descValues[i]!;
        const current = Object.getOwnPropertyDescriptor(runtime, descKeys[i]!);
        if (
          !current ||
          !('value' in current) ||
          current.value !== captured.value ||
          current.enumerable !== captured.enumerable ||
          (!nowFrozen && (current.configurable !== captured.configurable || current.writable !== captured.writable))
        )
          return denyTenant();
      }
      if (nowFrozen) frozen = true;
    } catch {
      return denyTenant();
    }
  };
  const binding: AppAuthRuntimeBinding = {
    appId,
    spec,
    assertCurrent,
    close,
    ...(embed ? { embed } : {}),
    handler: async (req, res) => {
      assertCurrent();
      await handler(req, res);
      assertCurrent();
    },
    sessionInstance: async (req) => {
      assertCurrent();
      const result = await sessionInstance(req);
      assertCurrent();
      if (result) proofs.add(result);
      return result;
    },
    assertSessionCurrent: (proof) => {
      try {
        assertCurrent();
        if (!proofs.has(proof)) return denyTenant();
        if (observer.synchronous) observer.checkSession(proof);
        // Nothing here can read a PostgreSQL store; `observeSession` does.
        else if (!(proof.expiresAt > Date.now())) return denyTenant();
        assertCurrent();
      } catch {
        return denyTenant();
      }
    },
    lookupAccount: (accountId) => {
      try {
        assertCurrent();
        tenantIdentifier(accountId, 1024);
        if (!observer.synchronous) return denyTenant();
        const result = observer.lookupAccount(accountId);
        assertCurrent();
        return result === null ? null : captureTenantData({ accountId: result.accountId });
      } catch {
        return denyTenant();
      }
    },
    lookupEligibleAccount: (accountId) => {
      try {
        assertCurrent();
        tenantIdentifier(accountId, 1024);
        if (!observer.synchronous) return denyTenant();
        const result = captureTenantData(observer.lookupEligibleAccount(accountId));
        if (result !== null && result.accountId !== accountId) return denyTenant();
        assertCurrent();
        return result;
      } catch {
        return denyTenant();
      }
    },
    synchronous: observer.synchronous,
    observeSession: async (proof) => {
      try {
        assertCurrent();
        if (!proofs.has(proof)) return denyTenant();
        if (observer.synchronous) observer.checkSession(proof);
        else await observer.checkSession(proof);
        assertCurrent();
      } catch (error) {
        /* A store that did not answer (a pool that would not lend a
           connection, a statement cancelled, a connection lost) decided
           nothing about the session: still refused, but as unavailable,
           which a tenant host answers 503 rather than as a lost context. */
        return denyTenantFor(error);
      }
    },
    lookupAccountCurrent: async (accountId) => {
      try {
        assertCurrent();
        tenantIdentifier(accountId, 1024);
        const result = observer.synchronous ? observer.lookupAccount(accountId) : await observer.lookupAccount(accountId);
        assertCurrent();
        return result === null ? null : captureTenantData({ accountId: result.accountId });
      } catch {
        return denyTenant();
      }
    },
    lookupEligibleAccountCurrent: async (accountId) => {
      try {
        assertCurrent();
        tenantIdentifier(accountId, 1024);
        const result = captureTenantData(
          observer.synchronous ? observer.lookupEligibleAccount(accountId) : await observer.lookupEligibleAccount(accountId),
        );
        if (result !== null && result.accountId !== accountId) return denyTenant();
        assertCurrent();
        return result;
      } catch {
        return denyTenant();
      }
    },
    lookupEligibleAccountRolesCurrent: async (accountId) => {
      try {
        assertCurrent();
        tenantIdentifier(accountId, 1024);
        if (/\p{Cs}/u.test(accountId)) return denyTenant();
        const result = captureTenantData(
          observer.synchronous ? observer.lookupEligibleAccountRoles(accountId) : await observer.lookupEligibleAccountRoles(accountId),
        );
        if (result !== null && result.accountId !== accountId) return denyTenant();
        assertCurrent();
        return result;
      } catch {
        return denyTenant();
      }
    },
  };
  // Omit these observations from enumerable binding snapshots. Genuine runtime
  // capture still relies on the WeakMap; no runtime/HTTP method is installed.
  for (const key of [
    'lookupEligibleAccount',
    'synchronous',
    'observeSession',
    'lookupAccountCurrent',
    'lookupEligibleAccountCurrent',
    'lookupEligibleAccountRolesCurrent',
  ]) {
    Object.defineProperty(binding, key, { enumerable: false });
  }
  authRuntimes.set(runtime, Object.freeze(binding));
  nativeSignInAges.set(runtime, createNativeSignInAge(proofs, signInInstants, assertCurrent, observer, stepUps.instants));
  nativeStepUpProviders.set(
    runtime,
    Object.freeze({
      provider(proof: VerifiedSessionInstance): string | undefined {
        assertCurrent();
        if (!proofs.has(proof)) return denyTenant();
        return stepUps.providers.get(proof);
      },
    }),
  );
  nativeDisplayNames.set(
    runtime,
    Object.freeze({
      displayName(proof: VerifiedSessionInstance): string {
        assertCurrent();
        // Identity before field access: a copied or proxied proof has no name.
        if (!proofs.has(proof)) return denyTenant();
        return displayNames.get(proof) ?? denyTenant();
      },
    }),
  );
}
