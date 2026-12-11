/**
 * Suite auth projection (`createSuiteAppAuth`): projects a suite's native login
 * runtime through one App's current grant, fencing grant revisions on both
 * sides of awaits and forwarding profile and federated auth routes to the
 * suite's native auth store.
 */
import type { IncomingMessage } from 'node:http';
import { captureTenantData, denyTenant, tenantIdentifier, tenantOptions } from '@mistriwork/engine/server/evidence.js';
import { TENANT_OIDC, TENANT_SAML, type AppSignIn } from '../../shared/appModel.js';
import { registerSuiteAccountObservations } from './authAccounts.js';
import {
  authRuntimes,
  captureAppAuthRuntime,
  captureNativeDisplayName,
  captureNativeSignInAge,
  captureNativeStepUpProvider,
  nativeDisplayNames,
  nativeHostSignIns,
  nativeSignInAges,
  nativeStepUpProviders,
  suiteAuthSources,
  type AppAuthRuntime,
  type AppAuthRuntimeBinding,
  type Identity,
  type VerifiedSessionInstance,
} from './authRuntimeRegistry.js';
import type { HostPlace } from './hostHandoff.js';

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
