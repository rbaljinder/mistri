/**
 * Sign-in for an app, through Better Auth.
 *
 * mistri's own trust model is loopback, or a header a proxy sets. An app
 * that says `auth` in its manifest wants people to sign in to *it*: email
 * and password, or a social provider, with sessions, verification, rate
 * limits and an admin plugin that this project would otherwise write badly
 * and slowly. Better Auth does all of that; what this file does is fit it:
 *
 *   - it is an optional dependency, imported only when a manifest asks, so
 *     nobody else pays for it — the pattern `pg` sets;
 *   - the store is a SQLite file of mistri's own, through node:sqlite,
 *     or a PostgreSQL database of its own when `auth.store` is a
 *     `postgres://` URL (authStore.ts) — never the app's database (it is
 *     not ours to add tables to) and never the app directory (it is
 *     committed);
 *   - secrets come from the environment, refused at startup when missing,
 *     the way `${VAR}` connections are;
 *   - the handler mounts on the plain node:http server at /api/auth/*, and
 *     `session()` is the whole server-side check, answering the `who` the
 *     journal and the write scope already read.
 */
import { buildLocalAuthRuntime, localApiTokenRecordOf } from './localAuth.js';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { installedBetterAuthVersion } from './betterAuthBundle.js';
import { loadBetterAuthModules, sessionCookieName, type AuthLike, type LoadedBetterAuthModules } from './betterAuthLoader.js';
import { buildModernAuthPlugins, hasModernAuthPlugins } from './authModernPlugins.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { isProxy } from 'node:util/types';
import { TENANT_OIDC, TENANT_SAML, signInOf, type AppSignIn } from '../../shared/appModel.js';
import { isAuthProvider } from '../../shared/appAuthGrants.js';
import type { FederatedProviderConfig } from './identityConfig.js';
import type { FederatedSignIn } from './identityRoles.js';
import type { UserAccessTokenOptions } from './delegatedTokens.js';
import type { LogoutContext } from './backchannelLogout.js';
import { surfaceFor } from '../../shared/surfaceLookup.js';
import { sessionRoles as readerRoles } from '../../shared/appViewRoles.js';
import { isSurfaceToken, issueSurfaceToken, readSurfaceToken, surfaceTokenTtl, SurfaceTokenRefused } from './surfaceToken.js';
import { LOADED_APP_KEYS } from '../app/appKeys.js';
import type { LoadedApp } from '../app/apps.js';
import { captureCompiledComponents } from '../app/componentCapture.js';
import { createAccountProfileHandler } from './accountProfile.js';
import { createAccountAdministration, type AccountAdminApi, type AccountAdministrationRuntime } from './accountAdministration.js';
import { ADMIN_ROLE, rolesOf } from '../../shared/accountAdministration.js';
import { accountAuditPlugin, createAccountAuditStore, provisionSqliteAccountAudit, type AuditAdapter } from './accountAudit.js';
import { TEST_AUTH_LIMITS, authLimitsOffForTests, closedNativeAdminPath, homeRealm, nativeAdminPath } from './requestRules.js';
export { TEST_AUTH_LIMITS };
import { identityStorePlugin } from './identityStore.js';
import { registerNativeAccounts, registerSuiteAccountObservations } from './authAccounts.js';
import {
  captureTenantData,
  denyTenant,
  denyTenantFor,
  tenantIdentifier,
  tenantOptions,
  tenantRecord,
} from '@mistriwork/engine/server/evidence.js';
import {
  assertAuthStoreSeparation,
  assertPostgresAuthStoreSeparation,
  assertPostgresAuthStoreServerSeparation,
  preparePostgresAuthStoreServerSeparation,
  type AuthStoreExclusion,
  type PostgresSeparationConnection,
} from './authStoreSeparation.js';
import { isPostgresAuthStore, openPostgresAuthStore, openSqliteAuthStore, storeFailureBeneath, type AuthStoreHandle } from './authStore.js';
import { cloneSessionAnswer, createCredentialDigestCache } from './authStoreReads.js';
import { readPostgresSessionDirect } from './fastSessionRead.js';
import type { PgQuery, PgPool } from '@mistriwork/engine/adapters/postgresPool.js';
import { withPostgresAuthModels } from '../../adapters/auth/postgresAuthStore.js';

import {
  instantOf,
  observedSessionKey,
  observedSessionOf,
  postgresObserver,
  sessionTagsOf,
  sqliteObserver,
  type AccountRoles,
  type StoreObserver,
} from './storeObserver.js';
import type { DatabaseSync } from 'node:sqlite';
import { signInState } from './signInState.js';
import { signInLockoutPlugin } from './signInLockout.js';
import { accountSecurityPlugin } from './accountSecurityPlugin.js';
import { installSessionTokenHashing } from './sessionTokenHash.js';
import { clientAddress } from '@mistriwork/engine/server/http/rateLimit.js';
import { envName } from '@mistriwork/engine/server/product.js';
import {
  insecureCookieWarning,
  insecureSignInRefusal,
  RESET_WITHOUT_MAIL_WARNING,
  warnOnce,
} from '@mistriwork/engine/server/startupWarnings.js';
import type { AppDef } from '../../shared/appModel.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';

import type { ApiTenantCatalog } from '../api/apiTenantCommandCatalog.js';

import { timedSum } from '@mistriwork/engine/adapters/telemetry/serverTiming.js';

import type { captureApiTokenCommandContext } from './apiTokenCommandContext.js';

import { createNativeSignInAge, RECENT_SIGN_IN_MAX_MS } from './nativeSignInAge.js';
import type { EmailTransport } from '../email/email.js';
import { appAuthProviders, passwordResetDelivery } from './authProviders.js';
import { embedProblems, issuersFor, type EmbedIssuerConfig } from '../embed/issuerConfig.js';
import { EmbedRefusal, embedIssuers } from '../embed/assertion.js';
import { createEmbedExchange } from '../embed/exchange.js';
import { assertionLedger, embedSessionMarks, type LedgerAdapter } from '../embed/ledger.js';
import type { ProxyRange } from '@mistriwork/engine/server/http/trust.js';
import { embedSignInPlugin, type EmbedApi, type EmbedSignInAnswer } from '../embed/signInPlugin.js';
import { getTenantHostIntent, tenantHostIntentOf, type TenantHostIntent } from '../http/tenantHosts.js';
import {
  hostHandoffCodes,
  hostPins,
  hostSignInPlugin,
  sessionLive,
  type HostAdapter,
  type HostApi,
  type HostPin,
  type HostPlace,
  type HostSignIn,
  type SessionCookies,
  clearingCookies,
} from './hostHandoff.js';
import { oauthProblems, oauthRoleCeiling, type OAuthServerConfig } from '../api/oauthConfig.js';
import { bindOAuthResource, oauthTenancyOf } from './oauthResource.js';
import { scimEntriesFor, type ScimDirectoryConfig } from './scimConfig.js';
import { scimProvisioning } from './scimDirectory.js';
import { accountTokenRevoker } from './accountApiTokens.js';
import { authFailureLog } from './authFailureLog.js';
import {
  betterAuthSessionConfig,
  clampedSessionExpiry,
  isActiveBan,
  isSessionAlive,
  resolveSessionPolicy,
  sayableName,
  signUpShape,
} from './sessionPolicy.js';

/** A display name for an account made with only an email (the bootstrapped admin): its local part
 * as words, so a dashboard greets "Margaret Hollis" and not "margaret.hollis". The person can change it. */

/** The header Better Auth reads the client's address from: set by this server on every auth request, never the client's. */
const CLIENT_ADDRESS_HEADER = 'x-mistri-client-address';

export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  const words = local.split(/[._+-]+/).filter((word) => /^\p{L}/u.test(word));
  return words.length ? words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ') : local;
}

/**
 * Why the first-start admin variables made no account, or undefined when they
 * are unset or would make one. Said on the log because a half-set pair or an
 * App with no sign-in otherwise ends in a sign-in screen that knows no one,
 * with nothing to say the variables were read at all.
 */
export function ignoredAdminEnvironment(env: NodeJS.ProcessEnv, appName: string, signsIn: boolean): string | undefined {
  const email = Boolean(env.MISTRI_AUTH_ADMIN_EMAIL?.trim());
  const password = Boolean(env.MISTRI_AUTH_ADMIN_PASSWORD);
  if (!email && !password) return undefined;
  const named =
    email && password
      ? 'MISTRI_AUTH_ADMIN_EMAIL and MISTRI_AUTH_ADMIN_PASSWORD are'
      : email
        ? 'MISTRI_AUTH_ADMIN_EMAIL is'
        : 'MISTRI_AUTH_ADMIN_PASSWORD is';
  if (!signsIn) return `mistri: ${named} set, but "${appName}" declares no auth, so no one signs in to it and no admin account was made.`;
  if (email && password) return undefined;
  const missing = email ? 'MISTRI_AUTH_ADMIN_PASSWORD' : 'MISTRI_AUTH_ADMIN_EMAIL';
  return `mistri: ${named} set but ${missing} is not, so no admin account was made for "${appName}". Set both.`;
}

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
const authRuntimes = new WeakMap<AppAuthRuntime, AppAuthRuntimeBinding>();
const nativeTokenFiles = new WeakMap<AppAuthRuntime, DatabaseSync>();
const nativeTokenPools = new WeakMap<AppAuthRuntime, PgPool>();
const nativeTokenReads = new WeakMap<AppAuthRuntime, NonNullable<AuthStoreHandle['reads']>>();
const suiteAuthSources = new WeakMap<AppAuthRuntime, AppAuthRuntime>();
const nativeSignInAges = new WeakMap<AppAuthRuntime, ReturnType<typeof createNativeSignInAge>>();
const nativeDisplayNames = new WeakMap<AppAuthRuntime, Readonly<{ displayName(proof: VerifiedSessionInstance): string }>>();
const nativeStepUpProviders = new WeakMap<AppAuthRuntime, Readonly<{ provider(proof: VerifiedSessionInstance): string | undefined }>>();
const nativeHostSignIns = new WeakMap<AppAuthRuntime, HostSignIn>();
/** Where the deployment's OAuth authorization server issues for this runtime's App: the ceiling on its tokens' roles.
 * Absent, a token it issued is refused (the token observers). */
const nativeOAuth = new WeakMap<AppAuthRuntime, Readonly<{ roles: readonly string[] }>>();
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

type SuiteGrantVia = Readonly<{ provider: string | undefined }> | 'account';
type SuiteGrantRead = Readonly<{ revision: number; roles: readonly string[] }>;

/** A suite's native login, projected through one App's current grant. The
 * child owns only its projection lifetime; the suite closes the native store
 * after all children drain. Never alias native token/account administration:
 * those operations need separately scoped owners. */
export function createSuiteAppAuth(
  source: AppAuthRuntime,
  options: {
    appId: string;
    spec: AppSignIn;
    roles: readonly string[];
    basePath: string;
    suiteBase: string;
    /** The grant a session may use (`{ provider }`: the identity provider that opened it, if any), or the account's own ('account'). */
    grant?: (subjectId: string, appId: string, via: SuiteGrantVia) => SuiteGrantRead;
    /** The same read from a store that answers asynchronously (a suite's grants on PostgreSQL), given instead of `grant`. */
    grantCurrent?: (subjectId: string, appId: string, via: SuiteGrantVia) => Promise<SuiteGrantRead>;
  },
): AppAuthRuntime {
  const native = captureAppAuthRuntime(source);
  const given = tenantOptions(options, ['appId', 'spec', 'roles', 'basePath', 'suiteBase', 'grant', 'grantCurrent']);
  const { appId, spec, roles, basePath, suiteBase } = captureTenantData({
    ...given,
    grant: undefined,
    grantCurrent: undefined,
  }) as unknown as typeof options;
  const grant = given.grant as typeof options.grant,
    grantCurrent = given.grantCurrent as typeof options.grantCurrent;
  if ((grant === undefined) === (grantCurrent === undefined) || typeof (grant ?? grantCurrent) !== 'function') return denyTenant();
  /* A grant store read synchronously (the SQLite ledger) keeps every fence a
     final synchronous check can make: each check below re-reads the grant. One
     read asynchronously (PostgreSQL) cannot be read there, so the projection is
     not synchronous either and fences as a PostgreSQL session does: the owner
     observes it (`observeSession`, which re-reads the grant) at its last await
     before COMMIT, and the synchronous checks hold only what needs no read. */
  const synchronous = grant !== undefined;
  tenantIdentifier(appId, 64);
  const allowed = new Set(roles);
  let closed = false;
  const current = () => {
    if (closed) return denyTenant();
    native.assertCurrent();
  };
  /* Every session's authority is read with the provider that opened it, so a
     grant derived from claims holds only for that provider's sessions
     (suiteGrantStore.ts readForSession); no sign-in path reaches a role around it. */
  const sessionProvider = captureNativeStepUpProvider(source);
  const checked = (value: SuiteGrantRead) => {
    if (
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0 ||
      !Array.isArray(value.roles) ||
      new Set(value.roles).size !== value.roles.length ||
      value.roles.some((role) => typeof role !== 'string' || !allowed.has(role))
    )
      return denyTenant();
    return value;
  };
  const readGrant = (id: string, via: SuiteGrantVia) => {
    current();
    if (!grant) return denyTenant();
    return checked(captureTenantData(grant(id, appId, via)));
  };
  const readGrantCurrent = async (id: string, via: SuiteGrantVia) => {
    current();
    if (!grantCurrent) return denyTenant();
    const value = await grantCurrent(id, appId, via);
    current();
    return checked(captureTenantData(value));
  };
  const proofs = new WeakMap<
    VerifiedSessionInstance,
    { native: VerifiedSessionInstance; revision: number; provider: string | undefined }
  >();
  const keptOf = (proof: VerifiedSessionInstance) => {
    current();
    return proofs.get(proof) ?? denyTenant();
  };
  const unchanged = (proof: VerifiedSessionInstance, kept: { revision: number }, value: SuiteGrantRead) => {
    if (!value.roles.length || value.revision !== kept.revision || value.roles.join(',') !== proof.identity.role) return denyTenant();
  };
  /** The native proof behind one this projection issued, its grant re-read where that can be done synchronously; with an
   * asynchronous grant store only that the proof is ours and unexpired, as a PostgreSQL session's synchronous check. */
  const original = (proof: VerifiedSessionInstance) => {
    const kept = keptOf(proof);
    if (synchronous) unchanged(proof, kept, readGrant(kept.native.identity.id, { provider: kept.provider }));
    else if (!(proof.expiresAt > Date.now())) return denyTenant();
    return kept.native;
  };
  /** `original` with the grant re-read from an asynchronous store: the fence at each await an asynchronous owner observes. */
  const originalCurrent = async (proof: VerifiedSessionInstance) => {
    const kept = keptOf(proof);
    unchanged(proof, kept, await readGrantCurrent(kept.native.identity.id, { provider: kept.provider }));
    return kept.native;
  };
  const instance = async (req: IncomingMessage): Promise<VerifiedSessionInstance | null> => {
    current();
    const proof = await native.sessionInstance(req);
    current();
    if (!proof) return null;
    await native.observeSession(proof);
    current();
    const provider = sessionProvider.provider(proof);
    const value = synchronous ? readGrant(proof.identity.id, { provider }) : await readGrantCurrent(proof.identity.id, { provider });
    if (!value.roles.length) return null;
    native.assertSessionCurrent(proof);
    const projected = captureTenantData({
      identity: { ...proof.identity, role: value.roles.join(',') },
      sessionId: proof.sessionId,
      expiresAt: proof.expiresAt,
    });
    proofs.set(projected, { native: proof, revision: value.revision, provider });
    return projected;
  };
  const projectSession = async (req: IncomingMessage, fresh: boolean): Promise<Identity | null> => {
    const proof = await instance(req);
    if (!proof) return null;
    const identity = await (fresh && source.freshSession ? source.freshSession(req) : source.session(req));
    current();
    if (synchronous) {
      await native.observeSession(original(proof));
      native.assertSessionCurrent(original(proof));
    } else {
      await native.observeSession(await originalCurrent(proof));
      native.assertSessionCurrent(await originalCurrent(proof));
    }
    if (!identity || identity.id !== proof.identity.id) return denyTenant();
    return { ...identity, role: proof.identity.role };
  };
  const runtime: AppAuthRuntime = {
    spec,
    store: source.store,
    accountProfile: source.accountProfile,
    passwordReset: source.passwordReset,
    ...(source.labels ? { labels: source.labels } : {}),
    suite: Object.freeze({ basePath: suiteBase }),
    close: () => {
      closed = true;
    },
    sessionInstance: instance,
    session: (req) => projectSession(req, false),
    freshSession: (req) => projectSession(req, true),
    handler: async (req, res) => {
      current();
      const arrived = req.url;
      const url = new URL(arrived ?? '/', 'http://localhost');
      const prefix = `${basePath}/api/auth`;
      const route = url.pathname.slice(prefix.length);
      // A suite App may manage its own profile, never the native admin plugin
      // or automatic provider linking in the central identity store.
      const routes = [
        '/sign-in/email',
        '/sign-up/email',
        '/sign-out',
        '/profile',
        '/update-user',
        '/change-password',
        '/request-password-reset',
        '/reset-password',
        '/verify-email',
        '/send-verification-email',
      ];
      /* An identity provider's sign-in starts from the App's door and returns to
         the native store's own callback, both the single App's code: state,
         nonce and PKCE, and linking only on a verified email (identityRoles.ts). */
      const own = basePath === suiteBase;
      const oidc = native.spec.providers.some((provider) => provider.startsWith('oidc:'));
      const saml = native.spec.providers.some((provider) => provider.startsWith('saml:'));
      /* Which tenant's provider an address signs in through (homeRealm): asked at the App's door before any session. */
      const tenantRealm = native.spec.providers.some((provider) => provider === TENANT_OIDC || provider === TENANT_SAML);
      const federated =
        (tenantRealm && route === '/work-email') ||
        (oidc &&
          (route === '/sign-in/social' ||
            (own && (/^\/callback\/[A-Za-z0-9_-]+$/.test(route) || /^\/backchannel-logout\/[a-z][a-z0-9-]{0,39}$/.test(route))))) ||
        /* A SAML provider's sign-in starts from the App's door; its responses
           and the service provider's metadata are the native store's own. */
        (saml &&
          (route === '/sign-in/sso' ||
            (own && (/^\/sso\/saml2\/sp\/acs\/[a-z][a-z0-9-]{0,39}$/.test(route) || route === '/sso/saml2/sp/metadata'))));
      if (!url.pathname.startsWith(`${prefix}/`) || (!routes.includes(route) && !federated)) {
        res
          .writeHead(404, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          })
          .end(JSON.stringify({ error: 'No suite authentication route.' }));
        return;
      }
      req.url = `${suiteBase}/api/auth${route}${url.search}`;
      try {
        await native.handler(req, res);
      } finally {
        req.url = arrived;
      }
    },
    ...(source.invalidateAuthReads ? { invalidateAuthReads: () => source.invalidateAuthReads!() } : {}),
    ...(source.userAccessToken ? { userAccessToken: (accountId, opts) => source.userAccessToken!(accountId, opts) } : {}),
  };
  const eligible = (id: string) => readGrant(id, 'account').roles.length > 0;
  const eligibleCurrent = async (id: string) =>
    (synchronous ? readGrant(id, 'account') : await readGrantCurrent(id, 'account')).roles.length > 0;
  const binding = Object.freeze<AppAuthRuntimeBinding>({
    appId,
    spec,
    handler: runtime.handler,
    sessionInstance: instance,
    close: runtime.close,
    assertCurrent: current,
    synchronous: native.synchronous && synchronous,
    assertSessionCurrent: (proof) => {
      native.assertSessionCurrent(original(proof));
      original(proof);
    },
    observeSession: async (proof) => {
      if (synchronous) {
        await native.observeSession(original(proof));
        original(proof);
      } else {
        await native.observeSession(await originalCurrent(proof));
        await originalCurrent(proof);
      }
    },
    // A synchronous lookup reads the grant; an asynchronous grant store refuses it, as a PostgreSQL sign-in store does.
    lookupAccount: (id) => (eligible(id) ? native.lookupAccount(id) : null),
    lookupEligibleAccount: (id) => (eligible(id) ? native.lookupEligibleAccount(id) : null),
    lookupAccountCurrent: async (id) => {
      const found = await native.lookupAccountCurrent(id);
      return (synchronous ? eligible(id) : await eligibleCurrent(id)) ? found : null;
    },
    lookupEligibleAccountCurrent: async (id) => {
      const found = await native.lookupEligibleAccountCurrent(id);
      return (synchronous ? eligible(id) : await eligibleCurrent(id)) ? found : null;
    },
    lookupEligibleAccountRolesCurrent: async (id) => {
      const found = await native.lookupEligibleAccountCurrent(id);
      const value = synchronous ? readGrant(id, 'account') : await readGrantCurrent(id, 'account');
      return found && value.roles.length ? Object.freeze({ accountId: id, roles: value.roles }) : null;
    },
  });
  authRuntimes.set(runtime, binding);
  suiteAuthSources.set(runtime, source);
  // Tenant support consumes native observations with the App's issued proof.
  // Map back by object identity and fence its grant on both sides of awaits.
  const age = captureNativeSignInAge(source);
  const assertAge = (proof: VerifiedSessionInstance, at: number, maximumAgeMs: number) => {
    age.assertAge(original(proof), at, maximumAgeMs);
    original(proof);
  };
  nativeSignInAges.set(
    runtime,
    // Sign-in age is synchronous only where both the native store and the grant can be read synchronously.
    age.synchronous && synchronous
      ? Object.freeze({
          synchronous: true as const,
          assertAge,
          observeRecent(proof: VerifiedSessionInstance, at: number, maximumAgeMs: number) {
            age.observeRecent(original(proof), at, maximumAgeMs);
            original(proof);
          },
        })
      : Object.freeze({
          synchronous: false as const,
          assertAge,
          async observeRecent(proof: VerifiedSessionInstance, at: number, maximumAgeMs: number) {
            if (synchronous) {
              await age.observeRecent(original(proof), at, maximumAgeMs);
              original(proof);
            } else {
              await age.observeRecent(await originalCurrent(proof), at, maximumAgeMs);
              await originalCurrent(proof);
            }
          },
        }),
  );
  const display = captureNativeDisplayName(source);
  nativeDisplayNames.set(runtime, Object.freeze({ displayName: (proof: VerifiedSessionInstance) => display.displayName(original(proof)) }));
  nativeStepUpProviders.set(
    runtime,
    Object.freeze({ provider: (proof: VerifiedSessionInstance) => sessionProvider.provider(original(proof)) }),
  );
  /* The same pins, read through the native proof: a projection's proof is the native session's under the App's roles. */
  const hosts = nativeHostSignIns.get(source);
  if (hosts)
    nativeHostSignIns.set(
      runtime,
      Object.freeze({
        pinned: (proof: VerifiedSessionInstance) => hosts.pinned(original(proof)),
        mint: (proof: VerifiedSessionInstance, at: HostPlace, verifierHash: string, to: string) =>
          hosts.mint(original(proof), at, verifierHash, to),
        redeem: hosts.redeem,
        signOut: (proof: VerifiedSessionInstance, everywhere: boolean, ending?: (sessionIds: readonly string[]) => void) =>
          hosts.signOut(original(proof), everywhere, ending),
        clearing: hosts.clearing,
      }),
    );
  registerSuiteAccountObservations(runtime, source, synchronous ? eligible : eligibleCurrent, current);
  return Object.freeze(runtime);
}

function registerAppAuthRuntime(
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

/**
 * Whether a write under `/api/auth` holds its own proof, so the door does not
 * ask its Origin (an App's gate, http/gate.ts, and a tenant's native host,
 * tenantAuthenticatedHttp.ts, ask the rest alike). Each is posted from
 * somewhere that is not the App's page: an identity provider's callback is a
 * cross-site form POST and carries its state; a SAML response is a
 * provider's form POST and a logout token is posted server to server, each
 * signed (samlSignIn.ts, backchannelLogout.ts); an OAuth client registers,
 * exchanges and revokes from its own process with a code's verifier or a
 * refresh token, and is answered no cookie (oauthServer.ts); a host's
 * exchange and sign-out hold their own origin line, to the origins its
 * issuers list (embed/exchange.ts).
 */
export function authHoldsOwnProof(path: string, embedded: boolean): boolean {
  return (
    path.startsWith('/api/auth/callback/') ||
    (embedded && (path === '/api/auth/embed/exchange' || path === '/api/auth/embed/sign-out')) ||
    path.startsWith('/api/auth/sso/saml2/sp/acs/') ||
    path.startsWith('/api/auth/backchannel-logout/') ||
    path === '/api/auth/oauth/register' ||
    path === '/api/auth/oauth/token' ||
    path === '/api/auth/oauth/revoke'
  );
}

/** What the client needs to draw the sign-in screen. Never the store, the roles, an identity provider's
    configuration or which domains may sign up: a provider's button words, and whether accounts are made at a
    first sign-in through one (`provider`). A tenant's own provider is found by an email's domain, never listed. */
export function signInInfo(runtime: AppAuthRuntime, appName: string): Record<string, unknown> {
  const signUp = runtime.spec.signUp;
  return {
    app: appName,
    providers: runtime.spec.providers,
    signUp: typeof signUp === 'string' ? signUp : 'provider',
    ...(runtime.suite ? { suite: runtime.suite } : {}),
    ...(runtime.labels && Object.keys(runtime.labels).length ? { labels: runtime.labels } : {}),
    ...(runtime.passwordReset ? { reset: runtime.passwordReset } : {}),
  };
}

/**
 * Where the session store lives when the manifest does not say: the config
 * directory mistri already keeps, named for the app.
 */
export { appAuthStore } from './authStorePath.js';
import { appAuthStore } from './authStorePath.js';

/** The config directory `mistri dev` gives the App in `appDir` (devMode.ts): its default auth store is under it. */
export const devConfigHome = (appDir: string) => join(appDir, '.mistri', 'config');

/**
 * The auth store a command run on this machine keeps the App's accounts in, and the environment that opens it.
 * `mistri tenant grant` made its account in the store a plain start keeps while `mistri dev` read its own, and the
 * sign-in it reported done failed (a field report). One rule now, the one `shot --as` reads by: the store the App
 * names (`auth.store`), where it names one; else mistri dev's, once dev has started the App here (its
 * `.mistri/dev.json`) and this is not production, where dev never runs; else a plain start's.
 */
export function localAuthStore(
  loaded: LoadedApp,
  env: NodeJS.ProcessEnv = process.env,
): { store: string; kept: 'named' | 'dev' | 'start'; env: NodeJS.ProcessEnv } {
  if (loaded.app.auth?.store) return { store: appAuthStore(loaded, env), kept: 'named', env };
  const dir = loaded.dir ?? dirname(loaded.path);
  const devHome = devConfigHome(dir);
  let osHome: string | undefined;
  try {
    osHome = userInfo().homedir;
  } catch {
    osHome = undefined;
  }
  const explicitHome = Boolean(env.HOME && osHome && resolve(env.HOME) !== resolve(osHome));
  if (explicitHome) return { store: appAuthStore(loaded, env), kept: 'start', env };
  const dev = { ...env, XDG_CONFIG_HOME: devHome };
  const devStore = appAuthStore(loaded, dev);
  if (
    env.NODE_ENV !== 'production' &&
    (existsSync(join(dir, '.mistri', 'dev.json')) || existsSync(join(dir, '.mistri', 'dev.pid')) || existsSync(devStore))
  ) {
    return { store: devStore, kept: 'dev', env: dev };
  }
  return { store: appAuthStore(loaded, env), kept: 'start', env };
}

export async function createAppAuth(
  loaded: LoadedApp,
  opts: {
    baseURL: string;
    trustedOrigins: string[];
    excludeStore?: AuthStoreExclusion;
    excludeStores?: readonly AuthStoreExclusion[];
    /** This App's private deployment environment; captured before startup awaits. */
    environment?: NodeJS.ProcessEnv;
    /** Every configured connection; a PostgreSQL store naming or reaching one of their databases is refused. */
    excludeConnections?: readonly PostgresSeparationConnection[];
    /** `false`: a process that serves no sign-in (App MCP). It never holds the
     * session-signing secret — Better Auth gets a random per-process one, since
     * nothing it signs outlives the process — configures no OAuth provider,
     * bootstraps no admin, and every session entry point refuses. The native
     * store and its token observation are exactly the serving ones. */
    sessions?: false;
    /** The server's email service: verification and reset links go by email. */
    mail?: EmailTransport;
    /** The identity providers the config file names (kinds "oidc" and "saml"), as written: secrets still references. */
    identity?: readonly FederatedProviderConfig[];
    /** Trusted server code told of each sign-in through an identity provider, before its session is made:
     * a suite derives its Apps' grants from the claims here (suiteIdentity.ts). A throw refuses the sign-in. */
    federatedSignIn?: FederatedSignIn;
    /** The hosts the config file names (kind "embed"), as written: secrets still references. */
    embed?: readonly EmbedIssuerConfig[];
    /** `--trust-proxy`: whose X-Forwarded-For names the client a host's exchange is budgeted by. */
    trustedProxies?: readonly ProxyRange[];
    /** `mistri dev` / `--dev`: the one start where a password-reset link, with no mail to carry it, may be written to the log. */
    development?: boolean;
    /** The address the server listens on (`--host`). Absent, the host of `baseURL`: what a test's server is. */
    listenHost?: string;
    /** The deployment's OAuth authorization server (kind "oauth"), as written, and the App's home as the
     * browser shows it, its consent page under it. Served only when it names this App and sign-in is. */
    oauth?: Readonly<{ config: OAuthServerConfig; home: string }>;
    /** The SCIM directories the config file names (kind "scim"), as written: tokens still references. */
    scim?: readonly ScimDirectoryConfig[];
  },
): Promise<AppAuthRuntime> {
  // Capture before any import/migration wait: metadata and native configuration
  // must describe the same App, paths and origins even if the caller mutates it.
  // The loader now keeps executable commands beside its data. Authentication
  // needs the manifest and paths, never the handlers; inspect descriptors
  // before separating them so an accessor cannot run during capture.
  const metadata = tenantOptions(loaded, LOADED_APP_KEYS);
  captureCompiledComponents(metadata.components);
  /* Loaders, challenges, routes/middleware, and compiled browser components are code beside commands: auth needs none of them. */
  for (const key of ['commands', 'loaders', 'challenges', 'routes', 'middleware', 'components']) metadata[key] = undefined;
  loaded = captureTenantData(metadata) as unknown as LoadedApp;
  /* The transport is trusted server code, not evidence: held apart from what
     is captured. Taken off the options without invoking an accessor, as
     captureTenantData reads the rest; spreading the options first ran a
     hostile getter before anything refused it. */
  const given = tenantOptions(opts, [
    'baseURL',
    'trustedOrigins',
    'excludeStore',
    'excludeStores',
    'excludeConnections',
    'sessions',
    'mail',
    'identity',
    'environment',
    'federatedSignIn',
    'embed',
    'trustedProxies',
    'listenHost',
    'development',
    'oauth',
    'scim',
  ]);
  const transport = given.mail as EmailTransport | undefined;
  const federatedSignIn = given.federatedSignIn as FederatedSignIn | undefined;
  if (federatedSignIn !== undefined && typeof federatedSignIn !== 'function') return denyTenant();
  opts = captureTenantData({ ...given, mail: undefined, federatedSignIn: undefined }) as typeof opts;
  tenantRecord(loaded);
  tenantRecord(loaded.app);
  tenantRecord(opts, [
    'baseURL',
    'trustedOrigins',
    'excludeStore',
    'excludeStores',
    'excludeConnections',
    'sessions',
    'mail',
    'identity',
    'environment',
    'federatedSignIn',
    'embed',
    'trustedProxies',
    'listenHost',
    'development',
    'oauth',
    'scim',
  ]);
  if (opts.sessions !== undefined && opts.sessions !== false) return denyTenant();
  const sessions = opts.sessions !== false;
  const environment = opts.environment ?? { ...process.env };
  tenantRecord(environment);
  if (Object.values(environment).some((value) => value !== undefined && typeof value !== 'string')) return denyTenant();
  /* The sign-in settings only: the role grants are the App's, re-read per
     request, and a reload may change them without a restart. */
  const spec = captureTenantData(signInOf(loaded.app.auth));
  tenantRecord(spec, ['mode', 'providers', 'signUp', 'store', 'defaultRole', 'session', 'profile', 'password']);
  const { idleSeconds, absoluteMs } = resolveSessionPolicy(spec.session);
  tenantIdentifier(loaded.app.id, 1024);
  tenantIdentifier(loaded.app.name, 1024);
  tenantIdentifier(loaded.path, 4096);
  if (loaded.dir !== undefined) tenantIdentifier(loaded.dir, 4096);
  tenantIdentifier(opts.baseURL, 4096);
  if (!Array.isArray(opts.trustedOrigins) || opts.trustedOrigins.length > 256) return denyTenant();
  for (const origin of opts.trustedOrigins) tenantIdentifier(origin, 4096);
  if (
    !Array.isArray(spec.providers) ||
    !spec.providers.length ||
    spec.providers.some((provider) => !isAuthProvider(provider)) ||
    !signUpShape(spec)
  )
    return denyTenant();
  tenantIdentifier(spec.defaultRole, 1024);
  if (spec.store !== undefined) tenantIdentifier(spec.store, 4096);

  if (spec.mode === 'local')
    return buildLocalAuthRuntime(loaded.app.id, loaded.path, spec, opts.listenHost, environment, denyTenant, registerAppAuthRuntime);
  const at = loaded.path;
  const store = appAuthStore(loaded, environment);
  const postgres = isPostgresAuthStore(store);
  if (opts.excludeConnections !== undefined && !Array.isArray(opts.excludeConnections)) return denyTenant();
  if (opts.excludeStores !== undefined && !Array.isArray(opts.excludeStores)) return denyTenant();
  const separate = () => {
    /* The file rule protects a captured SQLite business file and its sidecars
       from a file store. A postgres:// store cannot alias a file; it is kept
       apart from every configured connection below instead. */
    if (opts.excludeStore !== undefined && !postgres) assertAuthStoreSeparation(store, opts.excludeStore);
    if (!postgres) for (const exclusion of opts.excludeStores ?? []) assertAuthStoreSeparation(store, exclusion);
    if (postgres && opts.excludeConnections !== undefined) assertPostgresAuthStoreSeparation(store, opts.excludeConnections, environment);
  };
  separate();

  /* Imported through a variable so the type checker does not demand the
     package be installed to compile this file, and so a missing install is
     one sentence naming the command. When the build emitted a pre-bundled
     `betterAuthCore.mjs` matching the installed `better-auth` version (and no
     external `@better-auth/sso` / `@better-auth/scim` plugin is active, which
     must share Node's module copy of `@better-auth/core/context`), loading the
     single chunk skips ~400 ESM file stats and package.json reads at cold start. */
  const hasExternalAuthPlugins =
    sessions &&
    (hasModernAuthPlugins(spec) ||
      (opts.scim?.length ?? 0) > 0 ||
      spec.providers.some((p) => typeof p === 'string' && p.startsWith('saml')) ||
      (opts.identity ?? []).some((provider) => (provider as { protocol?: unknown }).protocol === 'saml'));
  const secret = sessions
    ? (environment.BETTER_AUTH_SECRET ?? '').trim()
    : Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  if (secret.length < 32) {
    throw new Error(
      `${at}: "auth" needs BETTER_AUTH_SECRET in the environment — at least 32 characters, ` +
        'generated once and kept: `openssl rand -base64 32`. Sessions are signed with it.',
    );
  }
  const isDevAuth = opts.development === true && environment.NODE_ENV !== 'production';
  const mail = transport ? { send: transport.send.bind(transport), app: loaded.app.name } : undefined;
  const providers = sessions ? appAuthProviders(spec, environment, at, mail, isDevAuth) : {};
  const passwordReset = sessions && passwordResetDelivery(spec, environment, at, Boolean(mail)) !== undefined;
  if (passwordReset && !mail && opts.development !== true) warnOnce(`reset-without-mail ${loaded.app.id}`, RESET_WITHOUT_MAIL_WARNING);
  /* The authorization server that issues for this App (api/oauthConfig.ts):
     judged now, before the store opens, as an identity provider is. Its
     consent is a session's, so a process that signs no one in serves none. */
  const oauth = (() => {
    if (!sessions || !opts.oauth || !opts.oauth.config.apps.includes(loaded.app.id)) return undefined;
    const { config, home } = opts.oauth;
    const problems = oauthProblems(loaded.app, [config]);
    if (problems.length) throw new Error(`${at}: ${problems[0]}`);
    const base = new URL(opts.baseURL);
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(base.hostname))) {
      throw new Error(
        `${at}: the OAuth authorization server "${config.name}" is reached over https: its codes and tokens cross the network. ` +
          `Serve it behind TLS and set MISTRI_PUBLIC_URL to its https address (http only on this machine).`,
      );
    }
    // The App's home as the browser has it: '' at the root, else a path with no trailing slash.
    if (typeof home !== 'string' || (home !== '' && !/^\/[^\s?#]*[^/\s?#]$/.test(home)) || home.length > 4096) {
      throw new Error(`${at}: the OAuth authorization server's App home is not a path.`);
    }
    return { config, home, ceiling: Object.freeze(oauthRoleCeiling(loaded.app, config)) };
  })();
  /* The directories that provision this App (scimConfig.ts), judged before the store opens: none where no one signs in. */
  const directories = sessions ? scimEntriesFor(loaded.app, opts.scim ?? [], opts.identity ?? [], at) : [];
  const hasFederation =
    sessions &&
    ((opts.identity?.length ?? 0) > 0 ||
      spec.providers.some((p) => typeof p === 'string' && (p.startsWith('oidc') || p.startsWith('saml'))));
  const hasEmbed = sessions && (opts.embed?.length ?? 0) > 0;
  const adminEmail = environment.MISTRI_AUTH_ADMIN_EMAIL?.trim();
  const adminPassword = environment.MISTRI_AUTH_ADMIN_PASSWORD;
  const halfSet = sessions ? ignoredAdminEnvironment(environment, loaded.app.name, true) : undefined;
  const hasAdminBootstrap = sessions && Boolean(adminEmail && adminPassword);
  const authFeatures = { federation: hasFederation, scim: directories.length > 0 };
  const canDeferBetterAuth =
    postgres && Boolean(installedBetterAuthVersion()) && !hasFederation && !directories.length && !hasEmbed && !hasAdminBootstrap;

  const earlyPgStore = postgres ? openPostgresAuthStore(store, authFeatures) : undefined;
  void earlyPgStore?.catch(() => {});
  const earlySeparation =
    postgres && opts.excludeConnections !== undefined
      ? preparePostgresAuthStoreServerSeparation(opts.excludeConnections, environment)
      : undefined;

  let eagerMods: LoadedBetterAuthModules | undefined;
  if (!canDeferBetterAuth) {
    try {
      eagerMods = await loadBetterAuthModules(at, hasExternalAuthPlugins);
    } catch (err) {
      void earlyPgStore?.then(
        (h) => h.close(),
        () => {},
      );
      throw err;
    }
  }

  /* Identity providers: each `oidc('<name>')` or `saml('<name>')` the App
     names is the config file's entry of that name, and `oidc.tenants()` and
     `saml.tenants()` are every entry of that kind a tenant owns. A process
     that signs no one in needs none of them. */
  const federation =
    sessions && eagerMods && (hasFederation || Boolean(opts.identity?.length))
      ? await (
          await import('./authFederation.js')
        ).buildAuthFederation({
          app: loaded.app,
          spec,
          ...(opts.identity ? { identity: opts.identity } : {}),
          baseURL: opts.baseURL,
          at,
          environment,
          development: opts.development === true,
          jose: eagerMods.jose,
          APIError: eagerMods.APIError,
          current: () => eagerMods!.transactions.tryGetCurrentAuthEndpointContext() ?? undefined,
          load: eagerMods.load,
          ...(absoluteMs !== undefined ? { absoluteMs } : {}),
          ...(federatedSignIn ? { federatedSignIn } : {}),
        })
      : undefined;
  /* Hosts that sign their own people in here (embed/): each issuer the config
     file names for this App, its key read now so a missing secret refuses
     startup. A process that signs no one in trusts none. */
  const embedded = (() => {
    if (!sessions || !opts.embed?.length || !eagerMods) return [];
    const configs = issuersFor(loaded.app.id, captureTenantData([...opts.embed]));
    const problems = embedProblems(loaded.app, configs);
    if (problems.length) throw new Error(`${at}: ${problems[0]}`);
    return embedIssuers(configs, eagerMods.jose, environment, at);
  })();
  const embedPlugin = embedded.length && eagerMods ? await embedSignInPlugin(eagerMods.load) : undefined;

  try {
    separate();
  } catch (err) {
    void earlyPgStore?.then(
      (h) => h.close(),
      () => {},
    );
    throw err;
  }
  const handle: AuthStoreHandle = postgres ? await earlyPgStore! : openSqliteAuthStore(store, separate);
  separate();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    handle.close();
  };
  try {
    /* The URL comparison above cannot see aliases; the servers can. Each
       PostgreSQL connection is asked who it is before sign-in is accepted. */
    if (postgres && opts.excludeConnections !== undefined) {
      await assertPostgresAuthStoreServerSeparation(
        handle.database as PgQuery,
        opts.excludeConnections,
        environment,
        undefined,
        earlySeparation,
      );
    }
    /* `baseURL` is where the server is served, a reverse proxy's path
       included (shared/mount.ts): its routes and the links it mails are
       under that path, and its cookies are named for this App and scoped to
       it, so a second App on the same host — the main App at `/` beside
       `/billing`, or another container behind the proxy — never reads this
       one's session, nor overwrites it. */
    const served = new URL(opts.baseURL);
    const under = served.pathname.replace(/\/+$/, '');
    /* Better Auth marks its cookies Secure from this address alone. Over plain http beyond this machine a password is
       sent in the clear, so a start is refused unless the operator chose it (`--insecure-http-sign-in`, whose flag the
       process environment carries too), and then it is still said. */
    if (sessions) {
      const listening = opts.listenHost ?? served.hostname;
      const chosen = [environment, process.env].some((env) => /^(1|true)$/i.test(env[envName('INSECURE_HTTP_SIGN_IN')]?.trim() ?? ''));
      const refusal = chosen ? undefined : insecureSignInRefusal(opts.baseURL, listening);
      if (refusal) throw new Error(`${at}: ${refusal}`);
      const insecure = insecureCookieWarning(opts.baseURL, listening);
      if (insecure) warnOnce(`insecure-cookies ${served.origin}`, insecure);
    }
    const failures = authFailureLog(loaded.app.id, under);
    /* A reset ends the account's sessions (revokeSessionsOnPasswordReset); its API tokens and OAuth grants go
       with them, since whoever held the old password may have made one, and a token outlives every session. */
    const revokeAccountTokens = accountTokenRevoker(handle.file ? { file: handle.file } : { pool: handle.database as PgQuery });
    const passwords = (providers as { emailAndPassword?: Record<string, unknown> }).emailAndPassword;
    const endsTokens = passwords
      ? {
          emailAndPassword: {
            ...passwords,
            onPasswordReset: async ({ user }: { user: { id: string } }) => revokeAccountTokens(user.id, user.id),
          },
        }
      : {};

    interface InitializedBetterAuth {
      readonly mods: LoadedBetterAuthModules;
      readonly auth: AuthLike;
      readonly nativeHandler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
      readonly profileHandler: ReturnType<typeof createAccountProfileHandler>;
      readonly audit: ReturnType<typeof createAccountAuditStore>;
      readonly administration: ReturnType<typeof createAccountAdministration>;
      readonly hostApi: HostApi;
      readonly provisioning: Awaited<ReturnType<typeof scimProvisioning>> | undefined;
    }

    let initialized: Promise<InitializedBetterAuth> | undefined;
    const ensureBetterAuth = (): Promise<InitializedBetterAuth> => {
      if (closed) return Promise.reject(new Error('The authentication runtime is closed.'));
      if (!initialized) {
        const loading = (async (): Promise<InitializedBetterAuth> => {
          const mods = eagerMods ?? (await loadBetterAuthModules(at, hasExternalAuthPlugins));
          if (closed) throw new Error('The authentication runtime is closed.');
          const hostPlugin = sessions ? await hostSignInPlugin(mods.load) : undefined;
          let authRef!: AuthLike;
          const current = () => mods.transactions.tryGetCurrentAuthEndpointContext() ?? undefined;
          const scim = { environment, baseURL: opts.baseURL, APIError: mods.APIError, store: handle, current };
          const provisioning = directories.length ? await scimProvisioning(directories, loaded, scim, () => authRef.handler) : undefined;
          const modernPlugins = hasModernAuthPlugins(spec)
            ? await buildModernAuthPlugins({ spec, appName: loaded.app.name, load: mods.load, mail, development: isDevAuth })
            : [];
          let auditRef: ReturnType<typeof createAccountAuditStore> | undefined;
          const given = {
            appName: loaded.app.name,
            database: handle.database,
            baseURL: `${served.origin}${under}/api/auth`,
            basePath: '/api/auth',
            ...betterAuthSessionConfig(idleSeconds),
            advanced: {
              cookiePrefix: `mistri-${loaded.app.id.replace(/[^A-Za-z0-9_-]/g, '-')}`,
              defaultCookieAttributes: { path: under || '/' },
              ipAddress: { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] },
              database: { joins: true },
            },
            secret,
            trustedOrigins: [...opts.trustedOrigins],
            ...providers,
            ...endsTokens,
            plugins: [
              mods.admin({ defaultRole: spec.defaultRole }),
              accountAuditPlugin(),
              signInLockoutPlugin({ appId: loaded.app.id, createAuthMiddleware: mods.createAuthMiddleware, APIError: mods.APIError }),
              accountSecurityPlugin({
                profile: spec.profile,
                password: spec.password,
                getAudit: () => auditRef,
                createAuthMiddleware: mods.createAuthMiddleware as Parameters<typeof accountSecurityPlugin>[0]['createAuthMiddleware'],
                APIError: mods.APIError,
              }),
              ...(federation || provisioning
                ? [identityStorePlugin({ federation: Boolean(federation), scim: Boolean(provisioning) })]
                : []),
              ...(federation ? [federation.plugin] : []),
              ...(federation?.saml ? [federation.saml] : []),
              ...(embedPlugin ? [embedPlugin] : []),
              ...(hostPlugin ? [hostPlugin] : []),
              ...(provisioning ? [provisioning.plugin] : []),
              ...modernPlugins,
            ],
            ...(federation?.saml ? { disabledPaths: [...(await import('./samlSignIn.js')).SAML_DISABLED_PATHS] } : {}),
            account: { accountLinking: { enabled: true, requireLocalEmailVerified: false, trustedProviders: [] } },
            ...(federation ? { databaseHooks: federation.hooks } : {}),
            telemetry: { enabled: false },
            onAPIError: { onError: failures.onError },
            rateLimit: {
              enabled: !authLimitsOffForTests(opts.listenHost ?? new URL(opts.baseURL).hostname, environment),
              customStorage: { consume: signInState.consume },
              ...(provisioning ? { customRules: { '/scim/**': false } } : {}),
            },
          };
          const options = postgres ? withPostgresAuthModels(given) : given;
          if (!postgres) {
            await handle.prepare(async () => {
              const { getMigrations } = (await mods.load('better-auth/db/migration')) as {
                getMigrations: (o: Record<string, unknown>) => Promise<{ runMigrations: () => Promise<void> }>;
              };
              const { runMigrations } = await getMigrations(options);
              await runMigrations();
              if (handle.file) provisionSqliteAccountAudit(handle.file);
            });
          }
          separate();
          if (closed) throw new Error('The authentication runtime is closed.');
          authRef = mods.betterAuth(options);
          const authCtx = await authRef.$context;
          await (authCtx as unknown as { checkSchema?: () => Promise<void> | undefined }).checkSchema?.();
          installSessionTokenHashing(authCtx as unknown as { adapter?: unknown });
          if (closed) throw new Error('The authentication runtime is closed.');
          const nativeHandler = mods.toNodeHandler(authRef);
          const profileHandler = createAccountProfileHandler({
            appId: loaded.app.id,
            basePath: under,
            ...(absoluteMs !== undefined ? { absoluteMs } : {}),
            trustedOrigins: [...opts.trustedOrigins, opts.baseURL],
            api: authRef.api,
            headers: mods.fromNodeHeaders,
            emailChange: Boolean(mail && spec.providers.includes('email')),
            connectedClients: Boolean(oauth),
            allowNameChange: spec.profile?.name !== false,
          });
          const audit = createAccountAuditStore(authCtx.adapter as AuditAdapter, mods.transactions);
          auditRef = audit;
          federation?.bindAudit(audit);
          const administration = createAccountAdministration(authRef.api as unknown as AccountAdminApi, {
            passwords: spec.providers.includes('email'),
            audit,
            revokeTokens: revokeAccountTokens,
          });
          return {
            mods,
            auth: authRef,
            nativeHandler,
            profileHandler,
            audit,
            administration,
            hostApi: authRef.api as unknown as HostApi,
            provisioning,
          };
        })();
        initialized = loading;
        void loading.catch(() => {
          if (initialized === loading) initialized = undefined;
        });
      }
      return initialized;
    };

    const eager = canDeferBetterAuth ? undefined : await ensureBetterAuth();
    if (halfSet) console.error(halfSet);
    if (hasAdminBootstrap && eager) {
      try {
        await eager.auth.api.createUser({
          // The operator names this address: it is proven as far as this App can know.
          body: {
            email: adminEmail!,
            password: adminPassword!,
            name: nameFromEmail(adminEmail!),
            role: 'admin',
            data: { emailVerified: true },
          },
        });
        console.log(`mistri: created the admin account ${adminEmail} for "${loaded.app.name}"`);
      } catch (err) {
        if (!/exist|already/i.test((err as Error).message ?? '')) throw err;
        const context = (await eager.auth.$context) as unknown as {
          internalAdapter: {
            findUserByEmail(
              email: string,
              options: { includeAccounts: true },
            ): Promise<{ accounts: { providerId: string; password?: string | null }[] } | null>;
          };
          password: { verify(data: { password: string; hash: string }): Promise<boolean> };
        };
        const found = await context.internalAdapter.findUserByEmail(adminEmail!.toLowerCase(), { includeAccounts: true });
        const hash = found?.accounts.find((account) => account.providerId === 'credential')?.password;
        if (!hash || !(await context.password.verify({ password: adminPassword!, hash }))) {
          const where = postgres ? 'its PostgreSQL auth store' : store;
          console.error(
            `mistri: the admin account ${adminEmail} already exists in ${where} with another password, so MISTRI_AUTH_ADMIN_PASSWORD was not applied: it is read only when the account is made.`,
          );
        }
      }
    }

    const signInInstants = new WeakMap<VerifiedSessionInstance, number>();
    const displayNames = new WeakMap<VerifiedSessionInstance, string>();
    const sessionsAsked = new WeakMap<IncomingMessage, Promise<Identity | null>>();
    const reads = handle.reads;
    const postgresPool = handle.kind === 'postgres' ? (handle.database as PgQuery) : undefined;
    const credentialDigestOf = createCredentialDigestCache();
    const sessionCookie = eager
      ? ((await eager.auth.$context) as unknown as { authCookies: { sessionToken: { name: string } } }).authCookies.sessionToken.name
      : sessionCookieName(opts.baseURL, loaded.app.id);
    /* Timed as the request's `auth` where server timing is on (serverTiming.ts). */
    const sessionOf = (req: IncomingMessage, fixed: boolean) => timedSum('auth', () => readSession(req, fixed));
    const readSession = async (req: IncomingMessage, fixed: boolean) => {
      if (!req.headers.authorization && (!req.headers.cookie || !req.headers.cookie.includes(`${sessionCookie}=`))) return null;
      const ask = async () => {
        if (fixed && postgresPool) {
          const direct = await readPostgresSessionDirect(postgresPool, req, sessionCookie, secret, Date.now, absoluteMs);
          if (direct !== undefined) return direct;
        }
        const ready = await ensureBetterAuth();
        const headers = ready.mods.fromNodeHeaders(req.headers);
        const answer = await storeFailureBeneath(() =>
          ready.auth.api.getSession(fixed ? { headers, query: { disableCookieCache: true, disableRefresh: true } } : { headers }),
        );
        if (answer?.session && !isSessionAlive(answer.session, absoluteMs)) return null;
        return answer;
      };
      if (!reads) return ask();
      const presented = credentialDigestOf(req);
      const got = await reads.read(
        `get-session:${fixed ? 'fixed' : 'refreshing'}:${presented}`,
        async (mark) => {
          const answer = await ask();
          const row = observedSessionOf(answer?.session, answer?.user);
          if (row && typeof answer?.session?.id === 'string')
            reads.prime(observedSessionKey(answer.session.id), row, mark, sessionTagsOf(answer.session));
          return answer;
        },
        {
          keep: (answer) => Boolean(answer?.user && answer.session),
          usable: (answer) => isSessionAlive(answer?.session, absoluteMs),
          tags: (answer) => sessionTagsOf(answer?.session),
        },
      );
      return got && cloneSessionAnswer(got);
    };
    const stepUps = {
      instants: new WeakMap<VerifiedSessionInstance, number | null>(),
      providers: new WeakMap<VerifiedSessionInstance, string>(),
    };
    const workEmail = federation?.tenants.length ? homeRealm(federation.tenants, opts.trustedProxies) : undefined;
    /* Loaded only where a provider takes it (backchannelLogout.ts). */
    const logout = federation?.logout.size
      ? (await import('./backchannelLogout.js')).backchannelLogout({
          providers: federation.logout,
          context: async () => (await (await ensureBetterAuth()).auth.$context) as unknown as LogoutContext,
          where: at,
          ...(opts.trustedProxies ? { trustedProxies: opts.trustedProxies } : {}),
        })
      : undefined;
    const logoutPrefix = `${under}/api/auth/backchannel-logout/`;
    const oauthPrefix = `${under}/api/auth/oauth/`;
    let oauthDoor: { handle(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> } | undefined;
    /* Sessions handed to a tenant's own host (hostHandoff.ts), and where each is pinned. */
    const hostAdapter = async () => ((await (await ensureBetterAuth()).auth.$context) as unknown as { adapter: HostAdapter }).adapter;
    federation?.bindAdapter(hostAdapter);
    const embedSessions = embedSessionMarks(hostAdapter, Date.now, absoluteMs);
    const openedByHost = new Map<string, boolean>();
    const hostOpened = async (sessionId: string): Promise<boolean> => {
      const known = openedByHost.get(sessionId);
      if (known !== undefined) return known;
      let marked: boolean;
      try {
        marked = await embedSessions.marked(sessionId);
      } catch {
        // A store that cannot say counts the session as a host's: a step-up then asks again, and nothing opens.
        return true;
      }
      if (openedByHost.size >= 10_000) openedByHost.delete(openedByHost.keys().next().value!);
      openedByHost.set(sessionId, marked);
      return marked;
    };
    const pins = hostPins(hostAdapter, Date.now, absoluteMs);
    const handoffs = hostHandoffCodes(hostAdapter);
    const pinsKnown = new Map<string, HostPin | null>();
    const pinOf = async (sessionId: string): Promise<HostPin | null> => {
      const known = pinsKnown.get(sessionId);
      if (known !== undefined) return known;
      const pin = await pins.read(sessionId);
      if (pinsKnown.size >= 10_000) pinsKnown.delete(pinsKnown.keys().next().value!);
      pinsKnown.set(sessionId, pin);
      return pin;
    };
    const countsAt = (intent: TenantHostIntent | undefined, pin: HostPin | null) => {
      if (!intent) return pin === null;
      return pin !== null && pin.host === intent.host && pin.app === intent.app && pin.tenant === intent.tenant;
    };
    const countsHere = (req: IncomingMessage, pin: HostPin | null) => countsAt(getTenantHostIntent(req), pin);
    const pinnedProofs = new WeakMap<VerifiedSessionInstance, HostPin>();
    const issuedProofs = new WeakSet<VerifiedSessionInstance>();
    const embedExchange =
      embedded.length && eager
        ? createEmbedExchange({
            appId: loaded.app.id,
            issuers: embedded,
            jose: eager.mods.jose,
            ...(opts.trustedProxies ? { trustedProxies: opts.trustedProxies } : {}),
            spend: assertionLedger(async () => ((await eager.auth.$context) as unknown as { adapter: LedgerAdapter }).adapter).spend,
            signIn: async (assertion, userAgent, lifetimeMs) => {
              const { config } = assertion.issuer;
              let answer: { headers: Headers; response: EmbedSignInAnswer };
              try {
                answer = await (eager.auth.api as unknown as EmbedApi).mistriEmbedSignIn({
                  body: {
                    issuer: config.name,
                    iss: config.issuer,
                    subject: assertion.subject,
                    ...(assertion.email ? { email: assertion.email } : {}),
                    emailVerified: assertion.emailVerified,
                    ...(assertion.name || assertion.email ? { name: assertion.name ?? nameFromEmail(assertion.email!) } : {}),
                    link: config.accounts === 'link-verified-email',
                    create: config.createAccounts !== false,
                    ...(lifetimeMs ? { lifetimeMs } : {}),
                  },
                  headers: new Headers(userAgent ? { 'user-agent': userAgent } : {}),
                  returnHeaders: true,
                });
              } catch (error) {
                if ((error as { statusCode?: unknown }).statusCode !== undefined || (error as Error).name === 'APIError') {
                  throw new EmbedRefusal(403, 'account_refused', 'This account may not sign in.');
                }
                throw error;
              }
              const { response } = answer;
              if ('refused' in response) throw new EmbedRefusal(response.refused.status, response.refused.code, response.refused.message);
              const cookies = answer.headers.getSetCookie();
              const token = cookies
                .find((line) => line.startsWith(`${sessionCookie}=`))
                ?.slice(sessionCookie.length + 1)
                .split(';')[0];
              if (!token) throw new Error(`${at}: the embed sign-in set no session cookie.`);
              try {
                const roles = config.roles ? JSON.stringify({ issuer: config.name, roles: [...assertion.roles] }) : undefined;
                await embedSessions.mark(response.sessionId, response.expiresAt, roles);
              } catch (error) {
                await (eager.auth.api as unknown as EmbedApi).mistriEmbedEnd({ body: { token } }).catch(() => {});
                throw error;
              }
              return { accountId: response.accountId, sessionId: response.sessionId, expiresAt: response.expiresAt, cookies, token };
            },
            endSession: async (token) => {
              await (eager.auth.api as unknown as EmbedApi).mistriEmbedEnd({ body: { token } });
            },
            signOutCookie: async (req) => {
              try {
                const { headers } = await (eager.auth.api as unknown as EmbedApi).signOut({
                  headers: eager.mods.fromNodeHeaders(req.headers),
                  returnHeaders: true,
                });
                return headers.getSetCookie();
              } catch {
                return [];
              }
            },
          })
        : undefined;
    const roleMappings = new Map(
      embedded.flatMap((issuer) => (issuer.config.roles ? [[issuer.config.name, issuer.config.roles] as const] : [])),
    );
    const embedRecords = new Map<string, string | null>();
    const embedRecordOf = async (sessionId: string): Promise<string | null> => {
      const known = embedRecords.get(sessionId);
      if (known !== undefined) return known;
      const kept = await embedSessions.recorded(sessionId);
      if (embedRecords.size >= 10_000) embedRecords.delete(embedRecords.keys().next().value!);
      embedRecords.set(sessionId, kept);
      return kept;
    };
    const embedRole = async (sessionId: string | undefined, role: string | null | undefined): Promise<string | undefined | null> => {
      if (!roleMappings.size || !sessionId) return role ?? undefined;
      let kept: string | null;
      try {
        kept = await embedRecordOf(sessionId);
      } catch {
        return null;
      }
      if (kept === null || kept === 'embed') return role ?? undefined;
      let record: { issuer?: unknown; roles?: unknown } | undefined;
      try {
        record = JSON.parse(kept) as typeof record;
      } catch {
        return null;
      }
      const mapping = typeof record?.issuer === 'string' ? roleMappings.get(record.issuer) : undefined;
      if (!mapping || !Array.isArray(record!.roles)) return null;
      const given = record!.roles.filter((held): held is string => typeof held === 'string' && Object.hasOwn(mapping, held));
      const next = [...new Set([...rolesOf(role).filter((held) => !Object.hasOwn(mapping, held)), ...given])];
      return next.length ? next.join(',') : undefined;
    };
    type SessionUser = { id: string; email?: string; name?: string; role?: string | null; emailVerified?: unknown };
    const identityOf = async (user: SessionUser, sessionId: string | undefined): Promise<Identity | null> => {
      const role = await embedRole(
        sessionId,
        federation ? federation.rolesFor(user.role, (await federation.stepUp.evidence(sessionId ?? ''))?.provider) : user.role,
      );
      if (role === null) return null;
      const verified = (user.emailVerified === true || user.emailVerified === 1) && Boolean(user.email);
      return {
        id: user.id,
        who: user.email ?? user.name ?? user.id,
        ...(role ? { role } : {}),
        ...(sayableName(user.name) ? { name: user.name } : {}),
        ...(verified ? { emailVerified: true as const } : {}),
        ...(spec.signUp === 'open' && !verified ? { emailUnproven: true as const } : {}),
      };
    };
    const surfaceAdmitted = new WeakMap<IncomingMessage, Identity>();
    const surfaceTokens: AppAuthRuntime['surfaceTokens'] = sessions
      ? Object.freeze({
          mint: async (request, input) => {
            const seconds = surfaceTokenTtl(input.ttl);
            if (typeof input.surface !== 'string' || !input.surface)
              throw new SurfaceTokenRefused('unknown_surface', 'tokenFor: name the surface the token is for.');
            const cookie = request.headers.get('cookie');
            const got = cookie ? await sessionOf({ headers: { cookie } } as IncomingMessage, true) : null;
            if (!got?.user || !got.session || isActiveBan(got.user as { banned?: unknown; banExpires?: unknown })) {
              throw new SurfaceTokenRefused(
                'no_session',
                'tokenFor: the request carries no signed-in session, so there is no one to mint a token for.',
              );
            }
            const pin = await pinOf(got.session.id).catch(() => undefined);
            if (pin === undefined || !countsAt(tenantHostIntentOf(request), pin))
              throw new SurfaceTokenRefused('no_session', 'tokenFor: this session is not signed in here.');
            const identity = await identityOf(got.user as SessionUser, got.session.id);
            if (!identity) throw new SurfaceTokenRefused('no_session', 'tokenFor: this session has no roles in this App.');
            if (!surfaceFor(loaded.app, readerRoles(identity.role), input.surface)) {
              throw new SurfaceTokenRefused(
                'unknown_surface',
                `tokenFor: ${loaded.app.name} has no surface "${input.surface}" for this person.`,
              );
            }
            const sessionExpiry = clampedSessionExpiry(instantOf(got.session.expiresAt), instantOf(got.session.createdAt), absoluteMs);
            const expires = Math.min(Date.now() + seconds * 1000, sessionExpiry);
            if (!Number.isSafeInteger(expires) || expires <= Date.now()) {
              throw new SurfaceTokenRefused('no_session', 'tokenFor: this session has expired.');
            }
            return issueSurfaceToken(secret, {
              app: loaded.app.id,
              person: identity.id,
              session: got.session.id,
              surface: input.surface,
              expires,
            });
          },
          admit: async (req) => {
            const credential = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
            if (!credential || !isSurfaceToken(credential)) return undefined;
            const claims = readSurfaceToken(secret, loaded.app.id, credential);
            if (!claims) return undefined;
            const db = ((await (await ensureBetterAuth()).auth.$context) as unknown as { adapter: LedgerAdapter }).adapter;
            const row = await storeFailureBeneath(async () => {
              const session = await db.findOne<{ userId?: unknown; expiresAt?: unknown; createdAt?: unknown }>({
                model: 'session',
                where: [{ field: 'id', value: claims.session }],
              });
              if (!session || session.userId !== claims.person || !isSessionAlive(session, absoluteMs)) return undefined;
              return db.findOne<SessionUser & { banned?: unknown; banExpires?: unknown }>({
                model: 'user',
                where: [{ field: 'id', value: claims.person }],
              });
            });
            if (!row || isActiveBan(row)) return undefined;
            const pin = await pinOf(claims.session).catch(() => undefined);
            if (pin === undefined || !countsHere(req, pin)) return undefined;
            const identity = await identityOf(row, claims.session);
            if (!identity) return undefined;
            surfaceAdmitted.set(req, identity);
            return { identity: { ...identity }, surface: claims.surface };
          },
        })
      : undefined;
    const resolveSession = async (req: IncomingMessage, fixed: boolean): Promise<Identity | null> => {
      const got = await sessionOf(req, fixed);
      if (!got?.user || isActiveBan(got.user as { banned?: unknown; banExpires?: unknown })) return null;
      const pin = typeof got.session?.id === 'string' ? await pinOf(got.session.id).catch(() => undefined) : null;
      if (pin === undefined || !countsHere(req, pin)) return null;
      return identityOf(got.user as SessionUser, got.session?.id);
    };
    const runtime: AppAuthRuntime = {
      accountProfile: true,
      ...(sessions
        ? {
            accounts: {
              list: async (req, options, roles) => {
                const ready = await ensureBetterAuth();
                return ready.administration.list(ready.mods.fromNodeHeaders(req.headers), options, roles);
              },
              change: async (req, actor, change, roles) => {
                const ready = await ensureBetterAuth();
                return ready.administration.change(ready.mods.fromNodeHeaders(req.headers), actor, change, roles);
              },
              trail: async (options) => (await ensureBetterAuth()).administration.trail(options),
            } satisfies AccountAdministrationRuntime,
          }
        : {}),
      ...(passwordReset ? { passwordReset: 'link' as const } : {}),
      spec,
      ...(federation && Object.keys(federation.labels).length ? { labels: Object.freeze(federation.labels) } : {}),
      store: handle.label,
      close,
      ...(embedExchange ? { embed: Object.freeze({ origins: embedExchange.origins, sessionCookie, bearer: embedExchange.bearer }) } : {}),
      ...(surfaceTokens ? { surfaceTokens } : {}),
      handler: async (req, res) => {
        /* Gaps 829 & 834: Every response leaving /api/auth/* (including Better Auth's
           internal endpoints) carries X-Content-Type-Options: nosniff, defaults to
           Cache-Control: no-store, and mirrors Better Auth's x-retry-after onto the
           standard Retry-After header for 429 responses. */
        const origWriteHead = res.writeHead as (...args: unknown[]) => ServerResponse;
        let authHeadersStamped = false;
        res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
          if (!authHeadersStamped && !this.headersSent) {
            authHeadersStamped = true;
            const status = typeof args[0] === 'number' ? args[0] : this.statusCode;
            const last = args.length >= 2 ? args[args.length - 1] : undefined;
            const passedObj = last && typeof last === 'object' && !Array.isArray(last) ? (last as Record<string, unknown>) : undefined;
            const hasKey = (name: string): boolean => {
              if (this.getHeader(name) !== undefined) return true;
              if (!passedObj) return false;
              return Object.keys(passedObj).some((k) => k.toLowerCase() === name);
            };
            const readKey = (name: string): unknown => {
              const direct = this.getHeader(name);
              if (direct !== undefined) return direct;
              if (!passedObj) return undefined;
              const match = Object.keys(passedObj).find((k) => k.toLowerCase() === name);
              return match ? passedObj[match] : undefined;
            };
            if (!hasKey('x-content-type-options')) this.setHeader('x-content-type-options', 'nosniff');
            if (!hasKey('cache-control')) this.setHeader('cache-control', 'no-store');
            if (status === 429 && !hasKey('retry-after')) {
              const xRetry = readKey('x-retry-after');
              if (typeof xRetry === 'string' || typeof xRetry === 'number') this.setHeader('retry-after', String(xRetry));
            }
          }
          return origWriteHead.apply(this, args);
        } as ServerResponse['writeHead'];
        req.headers[CLIENT_ADDRESS_HEADER] = clientAddress(req, opts.trustedProxies ?? []);
        const path = new URL(req.url ?? '', opts.baseURL).pathname;
        if (req.headers.cookie?.includes(`${sessionCookie}=`)) {
          const got = await sessionOf(req, true).catch(() => null);
          const id = got?.session?.id;
          if (typeof id === 'string' && (await pinOf(id).catch(() => undefined)) !== null) {
            res
              .writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' })
              .end(JSON.stringify({ error: 'unauthorized' }));
            return;
          }
          if (req.destroyed || closed) {
            req.destroy();
            return;
          }
        }
        if (path === `${under}/api/auth/profile`) return (await ensureBetterAuth()).profileHandler(req, res);
        if (workEmail && path === `${under}/api/auth/work-email`) return workEmail(req, res);
        if (path.startsWith(logoutPrefix)) {
          const name = path.slice(logoutPrefix.length);
          if (logout) return logout(req, res, name);
          res
            .writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end(JSON.stringify({ error: 'not_found' }));
          return;
        }
        if (path.startsWith(oauthPrefix)) {
          if (oauthDoor) return oauthDoor.handle(req, res, path.slice(oauthPrefix.length - 1));
          res
            .writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end(JSON.stringify({ error: 'not_found' }));
          return;
        }
        if (eager?.provisioning && path.startsWith(`${under}/api/auth/scim/`))
          return eager.provisioning.serve(req, res, String(req.headers[CLIENT_ADDRESS_HEADER]));
        if (embedExchange && path === `${under}/api/auth/embed/exchange`) return embedExchange.exchange(req, res);
        if (embedExchange && path === `${under}/api/auth/embed/sign-out`) return embedExchange.signOut(req, res);
        if (nativeAdminPath(path.slice(under.length)) && !rolesOf((await runtime.session(req))?.role).includes(ADMIN_ROLE)) {
          res.statusCode = 403;
          res.setHeader('content-type', 'application/json');
          res.setHeader('cache-control', 'no-store');
          res.end(JSON.stringify({ error: 'Only an administrator manages accounts.' }));
          return;
        }
        if (closedNativeAdminPath(path.slice(under.length))) {
          res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(
            JSON.stringify({
              error: 'not_found',
              message:
                loaded.app.auth?.rows === 'tenant'
                  ? "Better Auth's own admin endpoints that make or change an account are not served: a tenant App's members are added and changed in its tenants' administration."
                  : "Better Auth's own admin endpoints that make or change an account are not served: an administrator makes and changes accounts on the App's accounts screen, or with POST /api/accounts.",
            }),
          );
          return;
        }
        return (await ensureBetterAuth()).nativeHandler(req, res);
      },
      session: (req) => {
        const surfaced = surfaceAdmitted.get(req);
        if (surfaced) return Promise.resolve({ ...surfaced });
        let asked = sessionsAsked.get(req);
        if (!asked) sessionsAsked.set(req, (asked = resolveSession(req, false)));
        return asked.then((identity) => identity && { ...identity });
      },
      freshSession: async (req) => {
        const credential = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
        if (surfaceTokens && (surfaceAdmitted.has(req) || (credential !== undefined && isSurfaceToken(credential)))) {
          surfaceAdmitted.delete(req);
          const admitted = await surfaceTokens.admit(req);
          return admitted ? { ...admitted.identity } : null;
        }
        sessionsAsked.delete(req);
        const identity = await resolveSession(req, true);
        sessionsAsked.set(req, Promise.resolve(identity));
        return identity && { ...identity };
      },
      sessionInstance: async (req) => {
        try {
          if (closed) return denyTenant();
          const got = await sessionOf(req, true);
          if (closed) return denyTenant();
          if (got === null) return null;
          if (!got?.user || !got.session) return denyTenant();
          if (isActiveBan(got.user as { banned?: unknown; banExpires?: unknown })) return null;
          const user = got.user,
            session = got.session;
          if (session.impersonatedBy !== undefined && session.impersonatedBy !== null) return denyTenant();
          const pin = typeof session.id === 'string' ? await pinOf(session.id) : null;
          if (closed) return denyTenant();
          if (!countsHere(req, pin)) return null;
          const evidence = await federation?.stepUp.evidence(session.id);
          if (closed) return denyTenant();
          const role = await embedRole(
            session.id,
            federation
              ? federation.rolesFor(typeof user.role === 'string' ? user.role : undefined, evidence?.provider)
              : (user.role as string | null | undefined),
          );
          if (closed) return denyTenant();
          if (role === null) return null;
          const identity = captureTenantData({ id: user.id, who: user.email ?? user.name ?? user.id, ...(role ? { role } : {}) });
          tenantIdentifier(identity.id, 1024);
          tenantIdentifier(session.id, 1024);
          if (
            typeof identity.who !== 'string' ||
            (identity.role !== undefined && typeof identity.role !== 'string') ||
            session.userId !== identity.id
          )
            return denyTenant();
          const createdAt = instantOf(session.createdAt);
          const expiresAt = clampedSessionExpiry(instantOf(session.expiresAt), createdAt, absoluteMs);
          if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return denyTenant();
          const proof = captureTenantData({ identity: identity as unknown as Identity, sessionId: session.id, expiresAt });
          if (Number.isSafeInteger(createdAt) && createdAt >= 0 && createdAt <= Date.now() && createdAt < expiresAt) {
            signInInstants.set(proof, createdAt);
          }
          const name: unknown = user.name;
          if (sayableName(name)) displayNames.set(proof, name);
          issuedProofs.add(proof);
          if (pin) {
            pinnedProofs.set(proof, pin);
            stepUps.instants.set(proof, null);
          } else if (evidence) {
            stepUps.instants.set(proof, evidence.at);
            stepUps.providers.set(proof, evidence.provider);
          } else if (Number.isSafeInteger(createdAt) && Date.now() - createdAt <= RECENT_SIGN_IN_MAX_MS && (await hostOpened(session.id))) {
            if (closed) return denyTenant();
            stepUps.instants.set(proof, null);
          }
          return proof;
        } catch (error) {
          return denyTenantFor(error);
        }
      },
      ...(reads ? { invalidateAuthReads: () => reads.invalidate?.() } : {}),
      userAccessToken: async (accountId: string, options?: UserAccessTokenOptions) => {
        if (closed || !sessions || !federation?.delegatedStore) return undefined;
        return federation.delegatedStore.userAccessToken(accountId, options);
      },
      ...(sessions
        ? {}
        : {
            handler: (_req: IncomingMessage, res: ServerResponse) => {
              res.statusCode = 404;
              res.end();
              return Promise.resolve();
            },
            session: async () => null,
            freshSession: async () => null,
            sessionInstance: async () => denyTenant(),
          }),
    };
    if (sessions)
      nativeHostSignIns.set(
        runtime,
        Object.freeze({
          pinned: (proof: VerifiedSessionInstance) => (issuedProofs.has(proof) ? (pinnedProofs.get(proof) ?? null) : denyTenant()),
          async mint(proof: VerifiedSessionInstance, at: HostPlace, verifierHash: string, to: string) {
            if (!issuedProofs.has(proof) || pinnedProofs.has(proof) || !(proof.expiresAt > Date.now())) return denyTenant();
            return handoffs.mint({ ...at, userId: proof.identity.id, staffSessionId: proof.sessionId, to }, verifierHash);
          },
          async redeem(code: unknown, verifier: unknown, at: HostPlace, userAgent: string) {
            if (closed) return denyTenant();
            const handoff = await handoffs.redeem(code, verifier, at);
            if (!handoff) return null;
            if (!(await sessionLive(await hostAdapter(), handoff.staffSessionId, Date.now(), handoff.userId, absoluteMs))) return null;
            const { hostApi } = await ensureBetterAuth();
            const answer = await hostApi.mistriHostSignIn({
              body: { userId: handoff.userId },
              headers: new Headers({ 'user-agent': userAgent }),
              returnHeaders: true,
            });
            if ('refused' in answer.response) return null;
            const { sessionId, expiresAt, createdAt } = answer.response;
            const pin = Object.freeze({ ...at, staffSessionId: handoff.staffSessionId });
            try {
              await pins.pin(sessionId, pin, expiresAt, createdAt);
            } catch (error) {
              await hostApi.mistriHostEnd({ body: { sessionIds: [sessionId] } }).catch(() => {});
              throw error;
            }
            pinsKnown.set(sessionId, pin);
            return { cookies: answer.headers.getSetCookie(), to: handoff.to };
          },
          async signOut(proof: VerifiedSessionInstance, everywhere: boolean, ending?: (sessionIds: readonly string[]) => void) {
            const pin = issuedProofs.has(proof) ? pinnedProofs.get(proof) : undefined;
            if (!pin) return denyTenant();
            const ended = new Set([proof.sessionId]);
            if (everywhere) {
              ended.add(pin.staffSessionId);
              for (const id of await pins.from(pin.staffSessionId)) ended.add(id);
            }
            ending?.([...ended]);
            const { hostApi } = await ensureBetterAuth();
            try {
              await hostApi.mistriHostEnd({ body: { sessionIds: [...ended] } });
            } finally {
              for (const id of ended) {
                pinsKnown.delete(id);
                await pins.drop(id).catch(() => {});
              }
            }
          },
          async clearing(cookieHeader: string | undefined) {
            const { authCookies } = (await (await ensureBetterAuth()).auth.$context) as unknown as { authCookies: SessionCookies };
            return clearingCookies(authCookies, cookieHeader);
          },
        }),
      );
    const unwatched = runtime.handler;
    runtime.handler = (req, res) => failures.watch(req, res, () => unwatched(req, res));
    const database = handle.file;
    if (database) nativeTokenFiles.set(runtime, database);
    else {
      nativeTokenPools.set(runtime, handle.database as PgPool);
      if (handle.reads) nativeTokenReads.set(runtime, handle.reads);
    }
    if (oauth) {
      const [{ createOAuthServer }, { sqliteOAuthStore, postgresOAuthStore }] = await Promise.all([
        import('./oauthServer.js'),
        import('./oauthStore.js'),
      ]);
      const store = database ? sqliteOAuthStore(database, loaded.app.id) : postgresOAuthStore(handle.database as PgPool, loaded.app.id);
      try {
        await store(function* (tables) {
          yield { kind: 'all', sql: `SELECT count(*) AS n FROM ${tables.client}`, params: [] };
          return true;
        });
      } catch {
        throw new Error(
          `${at}: the OAuth authorization server "${oauth.config.name}" issues API tokens, and this App's API token store ` +
            'is not ready. Provision it first: mistri api-token provision (see mistri api-token --help).',
        );
      }
      oauthDoor = createOAuthServer({
        app: loaded.app,
        config: oauth.config,
        origin: served.origin,
        under,
        home: oauth.home,
        store,
        sessionInstance: runtime.sessionInstance!,
        isEmbedSession: hostOpened,
        trustedOrigins: [...opts.trustedOrigins, opts.baseURL],
        ...(opts.trustedProxies ? { trustedProxies: opts.trustedProxies } : {}),
        tenancy: () => oauthTenancyOf(runtime),
      });
      nativeOAuth.set(runtime, Object.freeze({ roles: oauth.ceiling }));
      bindOAuthResource(runtime, { origin: served.origin, under, appId: loaded.app.id, version: loaded.app.api!.version });
    }
    if (eager?.provisioning) eager.provisioning.register(runtime);
    const lazyAudit =
      eager?.audit ??
      Object.freeze({
        transaction: async <T>(work: () => Promise<T>) => (await ensureBetterAuth()).audit.transaction(work),
        write: async (row: Parameters<ReturnType<typeof createAccountAuditStore>['write']>[0]) =>
          (await ensureBetterAuth()).audit.write(row),
        lock: async (accountIds: readonly string[]) => (await ensureBetterAuth()).audit.lock(accountIds),
        read: async (options: { offset: number; accountId?: string }) => (await ensureBetterAuth()).audit.read(options),
      });
    registerNativeAccounts(runtime, {
      create: async (body) => (await ensureBetterAuth()).auth.api.createUser({ body }),
      setPassword: async (accountId, password) => {
        const context = (await (
          await ensureBetterAuth()
        ).auth.$context) as unknown as {
          password: { hash(password: string): Promise<string> };
          internalAdapter: {
            findCredentialAccount(userId: string): Promise<unknown>;
            updatePassword(userId: string, hashed: string): Promise<unknown>;
            createAccount(account: Record<string, unknown>): Promise<unknown>;
          };
        };
        const hashed = await context.password.hash(password);
        if (await context.internalAdapter.findCredentialAccount(accountId)) await context.internalAdapter.updatePassword(accountId, hashed);
        else await context.internalAdapter.createAccount({ userId: accountId, providerId: 'credential', accountId, password: hashed });
      },
      audit: lazyAudit,
      closed: () => closed,
      ...(database ? { file: database } : { pool: handle.database as PgQuery }),
    });
    if (!database)
      registerAppAuthRuntime(
        runtime,
        loaded.app.id,
        () => closed,
        postgresObserver(handle.database as PgQuery, handle.reads),
        signInInstants,
        displayNames,
        stepUps,
      );
    else registerAppAuthRuntime(runtime, loaded.app.id, () => closed, sqliteObserver(database), signInInstants, displayNames, stepUps);
    return runtime;
  } catch (error) {
    close();
    throw error;
  }
}
