/**
 * Federation wiring for an App's auth runtime: resolves configured OIDC and SAML
 * providers, binds identity role/session hooks, back-channel logout verifiers,
 * and opt-in encrypted delegated OIDC user token storage (`delegatedTokens.ts`).
 *
 * Extracted from `auth.ts` so `auth.ts` stays within the module size cap while
 * keeping all federation lifecycle wiring in one focused module.
 */
import { TENANT_OIDC, TENANT_SAML, type AppSignIn } from '../../shared/app.js';
import type { AppDef } from '../../shared/appModel.js';
import { captureTenantData, denyTenant } from '@mistriwork/engine/server/evidence.js';
import type { createAccountAuditStore } from './accountAudit.js';
import {
  assertDelegatedTokenKey,
  createDelegatedTokenStore,
  type DelegatedTokenAdapter,
  type DelegatedTokenRefresher,
  type DelegatedTokenStore,
} from './delegatedTokens.js';
import {
  backchannelLogoutUrl,
  identityProblems,
  samlServiceProvider,
  type FederatedProviderConfig,
  type IdentityProviderConfig,
  type SamlProviderConfig,
} from './identityConfig.js';
import { oidcProvider, type Jose, type SignInEvidence } from './identityProviders.js';
import { identityHooks, namedProviders, roleClaimsOf, sessionRoles, signUpShut, type FederatedSignIn } from './identityRoles.js';

export async function buildAuthFederation(input: {
  readonly app: AppDef;
  readonly spec: AppSignIn;
  readonly identity?: readonly FederatedProviderConfig[];
  readonly baseURL: string;
  readonly at: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly development: boolean;
  readonly jose: Jose;
  readonly APIError: new (status: string, body: { code: string; message: string }) => Error;
  readonly current: () => object | undefined;
  readonly load: (name: string) => Promise<Record<string, unknown>>;
  readonly absoluteMs?: number;
  readonly federatedSignIn?: FederatedSignIn;
}) {
  const { app, spec, at, environment, development, jose, APIError, current, load, absoluteMs, federatedSignIn } = input;
  const configs = captureTenantData([...(input.identity ?? [])]);
  const problems = identityProblems(app, configs);
  if (problems.length) throw new Error(`${at}: ${problems[0]}`);
  const named = namedProviders(spec.providers).map((name) => configs.find((config) => config.name === name)!);
  const tenants = configs.filter(
    (config) => config.tenant !== undefined && spec.providers.includes(config.kind === 'saml' ? TENANT_SAML : TENANT_OIDC),
  );
  const used = new Map([...named, ...tenants].map((config) => [config.name, config]));
  if (!used.size) return undefined;

  const evidence = new WeakMap<object, SignInEvidence>();
  let auditStore: ReturnType<typeof createAccountAuditStore> | undefined;
  let authAdapter: (() => Promise<DelegatedTokenAdapter>) | undefined;
  let delegatedStore: DelegatedTokenStore | undefined;
  const mapping = roleClaimsOf(app.auth?.roles);
  const { hooks, stepUp } = identityHooks({
    signUp: spec.signUp,
    roles: new Set(Object.keys(app.auth?.roles ?? {})),
    mapping,
    providers: used,
    evidence,
    APIError,
    appName: app.name,
    audit: () => auditStore ?? denyTenant(),
    adapter: () => (authAdapter ? authAdapter() : Promise.reject(new Error('Auth store adapter is not bound.'))),
    saveDelegatedToken: async (accountId, token) => {
      if (delegatedStore) await delegatedStore.save(accountId, token);
    },
    ...(absoluteMs !== undefined ? { absoluteMs } : {}),
    ...(federatedSignIn ? { federated: federatedSignIn } : {}),
  });
  const built = [...used.values()]
    .filter((config): config is IdentityProviderConfig => config.kind === 'oidc')
    .map((config) =>
      oidcProvider(config, {
        jose,
        where: at,
        evidence,
        environment,
        current,
        signUp: (token) => !signUpShut(spec.signUp, token),
      }),
    );

  const forwardable = new Map<string, DelegatedTokenRefresher>(
    built
      .filter((provider) => (used.get(provider.id) as IdentityProviderConfig).forwardTokens === true)
      .map((provider) => [provider.id, provider]),
  );
  if (forwardable.size > 0) {
    assertDelegatedTokenKey(app.id, environment, development);
    delegatedStore = createDelegatedTokenStore({
      appId: app.id,
      adapter: () => (authAdapter ? authAdapter() : Promise.reject(new Error('Auth store adapter is not bound.'))),
      providers: forwardable,
      environment,
      development,
    });
  }

  const samls = [...used.values()].filter((config): config is SamlProviderConfig => config.kind === 'saml');
  /* Loaded only here: no other process pays for the SAML stack (samlSignIn.ts). */
  const saml = samls.length
    ? await (
        await import('./samlSignIn.js')
      ).samlSignInPlugin({ configs: samls, baseURL: input.baseURL, evidence, current, APIError, where: at, load })
    : undefined;
  /* What each provider's administrator registers: printed once, at startup. */
  for (const config of used.values()) {
    if (config.kind === 'saml') {
      const sp = samlServiceProvider(input.baseURL, config.name);
      console.log(`mistri: SAML provider "${config.name}" for "${app.name}": entity ID ${sp.entityId}, ACS ${sp.acs}`);
    } else if (config.backchannelLogout) {
      console.log(
        `mistri: identity provider "${config.name}" for "${app.name}": back-channel logout ${backchannelLogoutUrl(input.baseURL, config.name)}`,
      );
    }
  }
  return {
    hooks: hooks as Record<string, unknown>,
    stepUp: stepUp as { evidence(sessionId: string): Promise<{ provider: string; at: number | null } | undefined> },
    tenants,
    saml,
    delegatedStore,
    /* The providers that may end sessions here (backchannelLogout.ts), by name. */
    logout: new Map(
      built
        .filter((provider) => (used.get(provider.id) as IdentityProviderConfig).backchannelLogout)
        .map((provider) => [provider.id, provider]),
    ),
    /* What a session's roles are (identityRoles.ts sessionRoles): the ones the claims gave only through the provider's own session. */
    rolesFor: (role: string | null | undefined, opener: string | undefined) =>
      sessionRoles(role, mapping, opener, (name) => {
        const provider = used.get(name);
        return provider !== undefined && provider.tenant === undefined;
      }),
    bindAudit: (store: ReturnType<typeof createAccountAuditStore>) => {
      auditStore = store;
    },
    bindAdapter: (getAdapter: () => Promise<DelegatedTokenAdapter>) => {
      authAdapter = getAdapter;
    },
    plugin: {
      id: 'mistri-identity',
      init: (ctx: { socialProviders: unknown[] }) => ({ context: { socialProviders: [...built, ...ctx.socialProviders] } }),
    },
    labels: Object.fromEntries(named.map((config) => [`${config.kind}:${config.name}`, config.label ?? config.name])),
  };
}
