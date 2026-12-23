/**
 * Shared types, pinned-host route policy, JSON reply helper, and whoami payload
 * builder extracted from `tenantAuthenticatedHttp.ts`.
 */
import { validateHeaderValue, type IncomingMessage, type ServerResponse } from 'node:http';
import { sendCompressed } from '@mistriwork/engine/server/http/reply.js';
import type { Bound, ProxyRange } from '@mistriwork/engine/server/http/trust.js';
import type { AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { denyTenant, tenantIdentifier } from '@mistriwork/engine/server/evidence.js';
import type { LoadedApp } from '../app/apps.js';
import type { AppAuthRuntime, VerifiedSessionInstance } from '../auth/auth.js';
import type { TestControl } from '../http/testControl.js';
import type { TenantDomainsService } from '../http/customDomains.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import { appLook } from '../../shared/appUi.js';
import { withIconGlyphs } from '../app/iconPayload.js';
import { appKeepsInbox } from '../../shared/appNotify.js';
import { keepsRoles, roleLabelsOf } from '../../shared/appModel.js';
import { PLATFORM_TENANT_ID, TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import type { LinkAccount } from '../forms/formLinkHttp.js';
import type { ResolveTxtFn, TenantCustomDomainStoreLike } from './tenantCustomDomains.js';
import type { TenantEnrollmentOptions } from './tenantEnrollment.js';
import type { BillingWebhookHandlerOptions, EnforceTenantRequestQuotaInput } from './tenantQuotaEnforcement.js';
import type { TenantQuotaPolicy } from './tenantQuotas.js';
import type { TenantWebhookRegistryLike } from './tenantWebhookRoutes.js';
import type { TenantUsageMountOptions } from './tenantAuthHttpUsage.js';
import type { TenantAuditLogMountOptions } from './tenantAuthHttpAuditLog.js';
import type { TenantSsoStore } from './tenantAuthHttpSso.js';
import type { TenantExportMountOptions } from './tenantAuthHttpExport.js';
import type { TenantKnowledgeMountOptions } from './tenantAuthHttpKnowledge.js';

export type { TenantExportMountOptions, TenantKnowledgeMountOptions };

type EnrollmentOptions = Omit<TenantEnrollmentOptions<IncomingMessage>, 'app' | 'pages' | 'verifySession'>;

export interface TenantWebhookMountOptions {
  /** Mount the self-serve tenant webhooks HTTP API (default `true`). */
  readonly enabled?: boolean;
  /** Mount prefix (default `'/api/tenant/webhooks'`). */
  readonly basePath?: string;
  /** Optional pre-created SQLite/PostgreSQL webhook registry (lazy-provisioned automatically when omitted). */
  readonly registry?: TenantWebhookRegistryLike;
  /** Roles authorized to administer tenant webhooks. */
  readonly adminRoles?: readonly string[];
  /** Allow `http://localhost` / loopback endpoints for local development/tests (default `false`). */
  readonly allowLocalhost?: boolean;
  /** Maximum JSON body bytes accepted per request (default 64 KiB). */
  readonly maxBodyBytes?: number;
  /** Optional custom HTTP fetcher used when auto-provisioning the registry. */
  readonly fetch?: typeof fetch;
}

export interface TenantCustomDomainMountOptions {
  /** Mount the self-serve tenant custom domains HTTP API (default `true`). */
  readonly enabled?: boolean;
  /** Mount prefix (default `'/api/tenant/custom-domains'`). */
  readonly basePath?: string;
  /** Optional pre-created SQLite/PostgreSQL custom domain store (lazy-provisioned automatically when omitted). */
  readonly store?: TenantCustomDomainStoreLike;
  /** Roles authorized to administer tenant custom domains. */
  readonly adminRoles?: readonly string[];
  /** Maximum JSON body bytes accepted per request (default 64 KiB). */
  readonly maxBodyBytes?: number;
  /** Optional injectable DNS TXT resolver (for tests). */
  readonly resolveTxt?: ResolveTxtFn;
}

export interface TenantBillingWebhookConfig extends Omit<BillingWebhookHandlerOptions, 'policy'> {
  /** Route path for the signed billing webhook endpoint (default `'/api/billing/webhook'`). */
  readonly path?: string;
  /** Optional quota policy whose cache is invalidated on updates (defaults to the tenant policy's `quotas`). */
  readonly policy?: TenantQuotaPolicy;
}

export interface TenantAuthenticatedHttpOptions {
  readonly loaded: LoadedApp;
  /** Already opened by the host. This factory never migrates or provisions auth. */
  readonly auth: AppAuthRuntime;
  readonly enrollment: EnrollmentOptions;
  readonly bound: Bound;
  /** Serve the shared client in the dedicated enrolled tenant host. */
  readonly browser?: true;
  /** The suite listener owns source-client HMR when false. */
  readonly sourceClient?: false;
  readonly api?: Readonly<{
    integers: 'decimal-string' | 'number';
    requestsPerMinute: number;
    network?: true;
    trustedProxies?: readonly ProxyRange[];
    basePath?: string;
  }>;
  readonly jobsMode?: 'auto' | 'manual' | 'disabled';
  readonly acceptHost?: (req: IncomingMessage) => boolean;
  readonly trustedProxies?: readonly ProxyRange[];
  readonly mount?: AddressMount;
  readonly registry?: Registry;
  readonly publicURL?: string;
  readonly hosts?: readonly TenantHostIntent[];
  readonly primaryHost?: (tenant: string) => string | undefined;
  readonly hostIntent?: (app: string, host: string) => TenantHostIntent | undefined;
  readonly platformHost?: (host: string) => boolean;
  readonly suiteBase?: string;
  readonly domains?: TenantDomainsService;
  readonly testControl?: TestControl;
  readonly shutdown?: Readonly<{ drainMs: number; graceMs: number }>;
  /** Optional configuration for auto-mounted self-serve tenant webhooks (`/api/tenant/webhooks`). */
  readonly webhooks?: TenantWebhookMountOptions;
  /** Optional tenant quota policy override (defaults to `enrollment.policy.quotas` when configured). */
  readonly quotas?: TenantQuotaPolicy;
  /** Optional distributed `CacheStore` for cross-pod per-tenant RPM enforcement. */
  readonly quotaCache?: CacheStore;
  /** Optional custom usage meter resolver checked alongside `apiRequestsPerMinute`. */
  readonly quotaMeter?: (
    req: IncomingMessage,
    tenantId: string,
    path: string,
  ) => EnforceTenantRequestQuotaInput['meter'] | undefined | Promise<EnforceTenantRequestQuotaInput['meter'] | undefined>;
  /** Optional override returning the current stored bytes attributed to a tenant before upload quota checks. */
  readonly usedStorageBytes?: (tenantId: string) => number | Promise<number>;
  /** Optional signed billing webhook configuration (mounts `createBillingWebhookHandler` at `/api/billing/webhook`). */
  readonly billing?: TenantBillingWebhookConfig;
  /** Optional isolated custom domain store or self-serve `/api/tenant/custom-domains` mount configuration. */
  readonly customDomains?: TenantCustomDomainStoreLike | TenantCustomDomainMountOptions;
  /** Optional self-serve `/api/tenant/usage` mount configuration. */
  readonly usage?: TenantUsageMountOptions;
  /** Optional self-serve `/api/tenant/audit-log` mount configuration. */
  readonly auditLog?: TenantAuditLogMountOptions;
  /** Optional self-serve `/api/tenant/sso` and `/api/tenant/scim` mount configuration. */
  readonly sso?: TenantSsoMountOptions;
  /** Optional self-serve `/api/tenant/export` verifiable GDPR archive mount configuration. */
  readonly export?: TenantExportMountOptions;
  /** Optional self-serve `/api/tenant/knowledge` assistant knowledge base mount configuration. */
  readonly knowledge?: TenantKnowledgeMountOptions;
}

export interface TenantSsoMountOptions {
  /** Mount the self-serve tenant SSO/SCIM HTTP API (default `true`). */
  readonly enabled?: boolean;
  /** Optional explicit SSO/SCIM store (otherwise auto-provisioned on SQLite or PostgreSQL). */
  readonly store?: TenantSsoStore;
  /** Optional base path for SSO routes (defaults to `/api/tenant/sso`). */
  readonly ssoBasePath?: string;
  /** Optional base path for SCIM routes (defaults to `/api/tenant/scim`). */
  readonly scimBasePath?: string;
  /** Roles allowed to administer tenant SSO/SCIM (defaults to `['admin', 'owner']` plus branding/domain editors). */
  readonly adminRoles?: readonly string[];
  /** Test seam allowing private/loopback IdP URLs. */
  readonly allowPrivateUrls?: boolean;
  /** Optional fetch implementation for SSO connection tests. */
  readonly fetch?: typeof fetch;
}

export class AuthRequestRefusal extends Error {
  constructor(readonly status: number) {
    super('The authentication request is unavailable.');
  }
}

export const refuse = (status = 400): never => {
  throw new AuthRequestRefusal(status);
};

export const ownedAuth = new WeakSet<AppAuthRuntime>();

export function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendCompressed(req, res, status, json, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
}

/* What a session pinned to a tenant's own host (auth/hostHandoff.ts) reaches there beyond a visitor's surface: the
   tenant's data and its whoami, never native auth, an operator's routes, a bearer's, the assistant or the flags. Each
   is a prefix and what is under it, matched on the routed path; anything else stays the visitor's. */
const NOT_FOR_PINNED = [
  '/api/auth',
  '/api/v1',
  '/api/mcp',
  '/api/oauth',
  '/api/accounts',
  '/api/tokens',
  '/api/tenant/administration',
  '/api/tenant/invitations',
  '/api/tenant/support',
  '/api/tenant/webhooks',
  '/api/tenant/custom-domains',
  '/api/tenant/usage',
  '/api/tenant/audit-log',
  '/api/tenant/sso',
  '/api/tenant/scim',
  '/api/tenant/export',
  '/api/tenant/knowledge',
  '/api/billing/webhook',
  '/api/integrations',
  '/api/branding',
  '/api/domains',
  '/api/reads',
  '/api/reads/export',
  '/api/console',
  '/api/suite',
  '/api/apps',
  '/api/inbound',
  '/api/mail',
  '/api/flags',
  '/api/experiments',
  '/api/assistant',
];

/** Whether a path is one a session pinned to a tenant's host may take there (exported for its test). */
export function pinnedRoute(path: string): boolean {
  if (!path.startsWith('/api/') || path.includes('%') || path.includes('//')) return false;
  // A dot segment is a path some layer may still resolve: `/api/x/../auth` must not pass as `/api/x`.
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) return false;
  const lower = path.toLowerCase();
  return !NOT_FOR_PINNED.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`));
}

interface WhoamiBuilderDeps {
  readonly loaded: LoadedApp;
  readonly browser: boolean;
  readonly home: string | undefined;
  readonly signIn: Record<string, unknown>;
  readonly dispatchPublicReads: boolean;
  readonly mappedHost: (req: IncomingMessage) => TenantHostIntent | undefined;
  readonly pinnedRequests: WeakSet<IncomingMessage>;
  readonly hostSignInOffer: (req: IncomingMessage) => Record<string, unknown>;
  readonly hostSignIns: { pinned(proof: VerifiedSessionInstance): unknown } | undefined;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly active: () => void;
  readonly now: () => number;
  readonly hasInvitationClaim: boolean;
  readonly hasAdministrationPolicy: boolean;
  readonly hasInvitations: boolean;
  readonly hasSupport: boolean;
}

/** Shared `/api/whoami` and `/api/tenant/enter` payload builder. */
export function createWhoamiAnswer(deps: WhoamiBuilderDeps) {
  const { loaded, browser, home, signIn } = deps;
  const cachedLook = browser ? withIconGlyphs(appLook(loaded.app)) : undefined;
  const cachedRoleLabels = roleLabelsOf(loaded.app.auth);
  const cachedKeepsRoles = keepsRoles(loaded.app.auth);
  const hasInbox = appKeepsInbox(loaded.app);
  const publicSignIn = {
    ...signIn,
    ...(cachedLook ? { look: cachedLook } : {}),
  };
  const signedOutSignIn = {
    ...signIn,
    ...(cachedLook ? { look: cachedLook } : {}),
    ...(deps.hasInvitationClaim && Array.isArray(signIn.providers) && signIn.providers.includes('email')
      ? { invitationClaim: loaded.app.id }
      : {}),
  };
  return async (
    req: IncomingMessage,
    url: URL,
    expected: string | undefined,
    held?: VerifiedSessionInstance | null,
  ): Promise<{ readonly body: Record<string, unknown>; readonly account?: string } | { readonly refused: number | undefined }> => {
    if (deps.dispatchPublicReads && (url.searchParams.has('via') || (deps.mappedHost(req) && !deps.pinnedRequests.has(req)))) {
      if (deps.mappedHost(req) && url.searchParams.has('via')) return { refused: undefined };
      deps.active();
      return {
        body: {
          signedIn: false,
          accountId: null,
          appId: loaded.app.id,
          who: null,
          header: null,
          ...(signIn.suite ? { suite: signIn.suite } : {}),
          signIn: publicSignIn,
          public: true,
          tenantPublic: true,
          ...deps.hostSignInOffer(req),
          ...(browser
            ? {
                appName: loaded.app.name,
                ...(loaded.app.shortName ? { appShortName: loaded.app.shortName } : {}),
                ...(home === undefined ? {} : { home }),
                ...(loaded.app.landing ? { landingView: loaded.app.landing.view } : {}),
              }
            : {}),
        },
      };
    }
    const proof = held !== undefined ? held : await deps.verify(req);
    deps.active();
    const instant = deps.now();
    deps.active();
    if (!Number.isFinite(instant)) return denyTenant();
    if (proof === null)
      return {
        body: {
          signedIn: false,
          accountId: null,
          appId: loaded.app.id,
          who: null,
          header: null,
          ...(signIn.suite ? { suite: signIn.suite } : {}),
          signIn: signedOutSignIn,
          ...deps.hostSignInOffer(req),
          ...(browser
            ? {
                tenant: true,
                appName: loaded.app.name,
                ...(loaded.app.shortName ? { appShortName: loaded.app.shortName } : {}),
                ...(home === undefined ? {} : { home }),
                ...(loaded.app.landing ? { landingView: loaded.app.landing.view } : {}),
              }
            : {}),
        },
      };
    tenantIdentifier(proof.identity.id, 1024);
    validateHeaderValue(headers.account, proof.identity.id);
    if (proof.expiresAt <= instant) return denyTenant();
    if (expected !== undefined && expected !== proof.identity.id) return { refused: 409 };
    const pinned = deps.hostSignIns?.pinned(proof) != null;
    return {
      body: {
        signedIn: true,
        accountId: proof.identity.id,
        appId: loaded.app.id,
        who: proof.identity.who,
        ...(proof.identity.name ? { name: proof.identity.name } : {}),
        header: null,
        accountProfile: true,
        ...cachedRoleLabels,
        ...cachedKeepsRoles,
        ...(signIn.suite ? { suite: signIn.suite } : {}),
        ...(pinned ? { pinned: true } : {}),
        ...(!pinned && deps.hasAdministrationPolicy ? { tenantAdministration: true } : {}),
        ...(!pinned && deps.hasInvitations ? { tenantInvitations: true } : {}),
        ...(!pinned && deps.hasSupport ? { tenantSupport: true } : {}),
        ...(hasInbox ? { inbox: true } : {}),
        ...(proof.identity.emailAsked ? { confirmEmail: true } : {}),
        ...(browser
          ? {
              tenant: true,
              appName: loaded.app.name,
              ...(loaded.app.shortName ? { appShortName: loaded.app.shortName } : {}),
              look: cachedLook,
              ...(loaded.app.auth?.tenancy?.label ? { tenantLabel: loaded.app.auth.tenancy.label } : {}),
              ...(loaded.app.auth?.tenancy?.platform ? { platformLabel: loaded.app.auth.tenancy.platform.label } : {}),
            }
          : {}),
      },
      account: proof.identity.id,
    };
  };
}

/**
 * Resolve the authenticated account for saved-form link operations in a tenant
 * App. Requires a live session and, when the form landed in a tenant, either
 * active membership in that tenant or a verified email on the account (in which
 * case non-members may only link rows matching their verified email).
 */
export function createSavedFormLinkAccountResolver(
  deps: Readonly<{
    verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
    active: () => void;
    now: () => number;
    memberOf: (accountId: string, tenantId: string, environment: string) => Promise<unknown>;
    readerName: (req: IncomingMessage) => string | undefined;
    verifiedEmailOf?: (accountId: string, who: string) => Promise<string | undefined>;
  }>,
) {
  return async (req: IncomingMessage, tenantId: string, actionKind: string): Promise<LinkAccount | undefined> => {
    const proof = await deps.verify(req).catch(() => null);
    deps.active();
    if (!proof || proof.expiresAt <= deps.now()) return undefined;
    let verifiedEmail = proof.identity.emailVerified && proof.identity.who ? proof.identity.who.trim().toLowerCase() : undefined;
    if (!verifiedEmail && deps.verifiedEmailOf && proof.identity.who) {
      verifiedEmail = await deps.verifiedEmailOf(proof.identity.id, proof.identity.who).catch(() => undefined);
      deps.active();
    }
    const isMember =
      tenantId !== PLATFORM_TENANT_ID ? Boolean(await deps.memberOf(proof.identity.id, tenantId, 'form-link').catch(() => null)) : false;
    deps.active();
    if (tenantId !== PLATFORM_TENANT_ID && !isMember && !verifiedEmail) return undefined;
    if (actionKind === 'found' && !verifiedEmail) return undefined;
    const name = deps.readerName(req);
    return {
      id: proof.identity.id,
      ...(proof.identity.who ? { who: proof.identity.who } : {}),
      ...(name ? { name } : {}),
      ...(verifiedEmail ? { verifiedEmail } : {}),
      ...(tenantId !== PLATFORM_TENANT_ID && !isMember ? { requireVerifiedEmailMatch: true as const } : {}),
    };
  };
}
