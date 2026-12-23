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
import { buildLocalAuthRuntime } from './localAuth.js';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { installedBetterAuthVersion } from './betterAuthBundle.js';
import { loadBetterAuthModules, sessionCookieName, type AuthLike, type LoadedBetterAuthModules } from './betterAuthLoader.js';
import { buildModernAuthPlugins, hasModernAuthPlugins } from './authModernPlugins.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { signInOf, type AppSignIn } from '../../shared/appModel.js';
import { accountTokenRoles } from '../api/apiTokenScope.js';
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
import { registerNativeAccounts } from './authAccounts.js';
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
import { readPostgresSessionDirect, sqliteSessionReader } from './fastSessionRead.js';
import type { PgQuery, PgPool } from '@mistriwork/engine/adapters/postgresPool.js';
import { withPostgresAuthModels } from '../../adapters/auth/postgresAuthStore.js';

import { instantOf, observedSessionKey, observedSessionOf, postgresObserver, sessionTagsOf, sqliteObserver } from './storeObserver.js';
import { signInState } from './signInState.js';
import { provenAddressPlugin, provenByReset, type ProvenAddressOptions } from './provenAddress.js';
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

import { timedSum } from '@mistriwork/engine/adapters/telemetry/serverTiming.js';

import { RECENT_SIGN_IN_MAX_MS } from './nativeSignInAge.js';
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
import {
  nativeHostSignIns,
  nativeOAuth,
  nativeTokenFiles,
  nativeTokenPools,
  nativeTokenReads,
  registerAppAuthRuntime,
  type AppAuthRuntime,
  type Identity,
  type VerifiedSessionInstance,
} from './authRuntimeRegistry.js';

export type { AppAuthRuntime, AppAuthRuntimeBinding, Identity, VerifiedSessionInstance } from './authRuntimeRegistry.js';
export {
  acquireApiTokenStoreOperation,
  acquirePostgresApiCommandTokenObservation,
  acquirePostgresApiTenantTokenObservation,
  acquirePostgresApiTokenObservation,
  assertAppAuthStoreSeparation,
  captureAppAuthRuntime,
  captureHostSignIn,
  captureNativeDisplayName,
  captureNativeSignInAge,
  captureNativeStepUpProvider,
  nativeSqliteTokenOwner,
} from './authRuntimeRegistry.js';
export { createSuiteAppAuth } from './authSuiteProjection.js';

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

interface AuthCapabilities {
  readonly twoFactor: boolean;
  readonly passkey: boolean;
  readonly magicLink: boolean;
  readonly emailOtp: boolean;
  readonly personalApiTokens: boolean;
}

/** Boolean auth capability flags for an App, defaulting to `false` unless explicitly configured. */
export function authCapabilitiesOf(
  spec: Pick<AppSignIn, 'twoFactor' | 'passkey' | 'magicLink' | 'emailOtp'>,
  options?: { personalApiTokens?: boolean },
): AuthCapabilities {
  return Object.freeze({
    twoFactor: Boolean(spec.twoFactor),
    passkey: Boolean(spec.passkey),
    magicLink: Boolean(spec.magicLink),
    emailOtp: Boolean(spec.emailOtp),
    personalApiTokens: Boolean(options?.personalApiTokens),
  });
}

/** What the client needs to draw the sign-in screen. Never the store, the roles, an identity provider's
    configuration or which domains may sign up: a provider's button words, and whether accounts are made at a
    first sign-in through one (`provider`). A tenant's own provider is found by an email's domain, never listed. */
export function signInInfo(runtime: AppAuthRuntime, appName: string): Record<string, unknown> {
  const signUp = runtime.spec.signUp;
  const capabilities = authCapabilitiesOf(runtime.spec);
  return {
    app: appName,
    providers: runtime.spec.providers,
    signUp: typeof signUp === 'string' ? signUp : 'provider',
    ...(runtime.suite ? { suite: runtime.suite } : {}),
    ...(runtime.labels && Object.keys(runtime.labels).length ? { labels: runtime.labels } : {}),
    ...(runtime.passwordReset ? { reset: runtime.passwordReset } : {}),
    ...(capabilities.twoFactor ? { twoFactor: true } : {}),
    ...(capabilities.passkey ? { passkey: true } : {}),
    ...(capabilities.magicLink ? { magicLink: true } : {}),
    ...(capabilities.emailOtp ? { emailOtp: true } : {}),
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
  tenantRecord(spec, [
    'mode',
    'providers',
    'signUp',
    'store',
    'defaultRole',
    'session',
    'twoFactor',
    'magicLink',
    'emailOtp',
    'passkey',
    'profile',
    'password',
  ]);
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
  const hasTwoFactor = sessions && Boolean(spec.twoFactor);
  const hasPasskey = sessions && Boolean(spec.passkey);
  const authFeatures = { federation: hasFederation, scim: directories.length > 0, twoFactor: hasTwoFactor, passkey: hasPasskey };
  const canDeferBetterAuth =
    postgres &&
    Boolean(installedBetterAuthVersion()) &&
    !hasFederation &&
    !directories.length &&
    !hasEmbed &&
    !hasAdminBootstrap &&
    !hasTwoFactor &&
    !hasPasskey;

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
            onPasswordReset: async ({ user }: { user: { id: string; email: string; emailVerified?: unknown } }) => {
              await revokeAccountTokens(user.id, user.id);
              /* Only a link that went by mail says the mailbox is theirs; one read from the log was handed over. */
              const { auth } = await ensureBetterAuth();
              if (mail)
                await provenByReset((await auth.$context) as unknown as Parameters<typeof provenByReset>[0], user, keptFeatures, (id) =>
                  revokeAccountTokens(id, id),
                );
            },
          },
        }
      : {};

    const keptFeatures = new Set([...(spec.passkey ? ['passkey'] : []), ...(spec.twoFactor ? ['twoFactor'] : [])]);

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
            trustedOrigins:
              environment.NODE_ENV !== 'production' &&
              [...opts.trustedOrigins, opts.baseURL].some((entry) =>
                /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(entry),
              )
                ? (request?: Request) => {
                    const list = [...opts.trustedOrigins];
                    const reqOrigin = request?.headers?.get('origin');
                    if (
                      reqOrigin &&
                      /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(reqOrigin) &&
                      !list.includes(reqOrigin)
                    ) {
                      list.push(reqOrigin);
                    }
                    return list;
                  }
                : [...opts.trustedOrigins],
            ...providers,
            ...endsTokens,
            plugins: [
              mods.admin({ defaultRole: spec.defaultRole }),
              accountAuditPlugin(),
              ...(mail && spec.providers.includes('email')
                ? [
                    provenAddressPlugin({
                      createAuthMiddleware: mods.createAuthMiddleware as unknown as ProvenAddressOptions['createAuthMiddleware'],
                      jwtVerify: mods.jose.jwtVerify as unknown as ProvenAddressOptions['jwtVerify'],
                      session: (await mods.load('better-auth/api')).getSessionFromCtx as ProvenAddressOptions['session'],
                      features: keptFeatures,
                      revokeTokens: (id) => revokeAccountTokens(id, id),
                      signIn: `${served.origin}${under}/sign-in`,
                    }),
                  ]
                : []),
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
            twoFactor: Boolean(spec.twoFactor),
            passkey: Boolean(spec.passkey),
            ...(loaded.app.api?.roles.length
              ? {
                  eligibleApiRoles: (user: Record<string, unknown>) =>
                    accountTokenRoles(loaded.app, rolesOf(typeof user.role === 'string' ? user.role : undefined)).filter((role) =>
                      loaded.app.api!.roles.includes(role),
                    ),
                }
              : {}),
          });
          const audit = createAccountAuditStore(authCtx.adapter as AuditAdapter, mods.transactions);
          auditRef = audit;
          federation?.bindAudit(audit);
          const administration = createAccountAdministration(authRef.api as unknown as AccountAdminApi, {
            passwords: spec.providers.includes('email'),
            passwordPolicy: spec.password,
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
    const context = eager
      ? ((await eager.auth.$context) as unknown as {
          authCookies: { sessionToken: { name: string } };
          sessionConfig: { expiresIn: number; updateAge: number };
        })
      : undefined;
    const sessionCookie = context?.authCookies.sessionToken.name ?? sessionCookieName(opts.baseURL, loaded.app.id);
    const readSqlite =
      handle.file &&
      context?.sessionConfig &&
      !hasExternalAuthPlugins &&
      !federation &&
      !embedPlugin &&
      spec.providers.length === 1 &&
      spec.providers[0] === 'email'
        ? sqliteSessionReader(handle.file, sessionCookie, secret, context.sessionConfig, absoluteMs)
        : undefined;
    /* Timed as the request's `auth` where server timing is on (serverTiming.ts). */
    const sessionOf = (req: IncomingMessage, fixed: boolean) => timedSum('auth', () => readSession(req, fixed));
    const readSession = async (req: IncomingMessage, fixed: boolean) => {
      if (!req.headers.authorization && (!req.headers.cookie || !req.headers.cookie.includes(`${sessionCookie}=`))) return null;
      const ask = async () => {
        if (!fixed && readSqlite) {
          const direct = readSqlite(req);
          if (direct !== undefined) return direct;
        }
        if (fixed && postgresPool && !hasTwoFactor) {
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
        ...(spec.signUp === 'open' && !verified && user.email && mail && spec.providers.includes('email')
          ? { emailAsked: true as const }
          : {}),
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
