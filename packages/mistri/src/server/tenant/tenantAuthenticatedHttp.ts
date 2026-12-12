import { startTenantWarmup } from './tenantWarmup.js';
import { pausedTenantWriters } from './tenantWriterHealth.js';
import { DEFAULT_SHUTDOWN_TIMINGS } from '@mistriwork/engine/server/cli/args.js';
import { dirname } from 'node:path';
import { namedTenants } from './tenantNames.js';
import { createTenantBrandingService, BRANDING_LOGO_PATH } from './tenantBranding.js';
import { hasReplicas, readsAs } from '@mistriwork/engine/adapters/replicas.js';
import { readFreshness } from '@mistriwork/engine/server/http/readRouting.js';
import { MemoryCacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import {
  APP_FLAG_VALUES_PATH,
  EXPERIMENT_EXPOSURES_PATH,
  EXPERIMENT_VISITOR_PATH,
  EXPERIMENT_FORM_HEADER,
} from '../../shared/appFlagValues.js';
import { applyServerTimeouts } from '@mistriwork/engine/server/serverTimeouts.js';
import { platformRequests, routedPath, servedApp } from '@mistriwork/engine/server/http/traceRequest.js';
import { routeAddress } from '@mistriwork/engine/server/http/serverCore.js';
import { arrivedUrls } from '@mistriwork/engine/server/http/context.js';
import { NO_MOUNT, outward, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import { probe } from '@mistriwork/engine/server/http/probes.js';
import { embedBoot } from '../embed/boot.js';
import { observerRoute } from '../observe/mount.js';
import type { TestControl } from '../http/testControl.js';
import type { TenantDomainsService } from '../http/customDomains.js';
import { signInOf } from '../../shared/app.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { isPromise } from 'node:util/types';
import { LOADED_APP_KEYS, type LoadedApp } from '../app/apps.js';
import {
  authHoldsOwnProof,
  captureAppAuthRuntime,
  captureNativeDisplayName,
  captureHostSignIn,
  captureNativeSignInAge,
  signInInfo,
  type AppAuthRuntime,
  type VerifiedSessionInstance,
} from '../auth/auth.js';
import { appTenantDirectories, bindTenantDirectories } from '../auth/scimDirectory.js';
import { hostSignInPath } from '../auth/hostHandoff.js';
import { createTenantHostSignIn } from './tenantHostSignIn.js';
import { nativeAccountEmailOf, nativeAccountProfileOf, nativeAccountProfilesOf } from '../auth/authAccounts.js';
import { tenantTeamService } from './tenantTeamRoute.js';
import { doorRefusal, writes, type Bound, type ProxyRange } from '@mistriwork/engine/server/http/trust.js';
import { frontDoor } from '@mistriwork/engine/server/http/frontDoor.js';
import { embedDoor } from '../embed/crossOrigin.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import {
  captureTenantData,
  databaseUnanswered,
  denyTenant,
  tenantIdentifier,
  tenantOptions,
  tenantRecord,
} from '@mistriwork/engine/server/evidence.js';
import { poolBusyRetryAfterSeconds } from '@mistriwork/engine/adapters/poolMetrics.js';
import {
  captureTenantAdministrationEnrollment,
  captureTenantEnrollment,
  createTenantEnrollment,
  type TenantEnrollmentOptions,
} from './tenantEnrollment.js';
import { openTenantAdministration, type TenantAdministration } from './tenantAdministration.js';
import { tenantClonePlan } from './tenantClonePlan.js';
import { openTenantSupport, type TenantSupport } from './tenantSupportOperations.js';
import { SUPPORT_OPENING_AGE_MS, SUPPORT_REFUSAL_CODES } from '../../shared/tenantSupport.js';
import { createTenantAdministrationHttp, isTenantAdministrationHttpRequest } from './tenantAdministrationHttp.js';
import {
  ADMINISTRATION_HTTP_HEADER,
  type AdministrationMembershipPageRequest,
  type AdministrationPageRequest,
} from '../../shared/tenantAdministration.js';
import { INVITATION_HTTP_HEADER } from '../../shared/tenantInvitations.js';
import { createTenantInvitationHttp, isTenantInvitationHttpRequest } from './tenantInvitationHttp.js';
import { preferencesAt } from '../app/appPreferences.js';
import { tenantPreferences } from './tenantPreferences.js';
import { createTenantHttpServer, tenantHttpBinding, tenantHttpHeader } from './tenantHttp.js';
import { readRouteOf, withReadRoute } from '../readAudit.js';
import type { PageLoader } from '../commands/pageLoaders.js';
import { challengesOf, namedChallenge } from '../commands/challenges.js';
import { openTenantInboundHost, openTenantJobHost, tenantDecisionProviders, type TenantJobHost } from './tenantJobs.js';
import { tenantServiceActor } from './tenantServiceActor.js';
import type { TenantMail } from './tenantMail.js';
import type { openTenantNoticeMail } from './tenantNoticeMail.js';
import type { ContactMail } from '../email/contactMail.js';
import { UNSUBSCRIBE_PATH } from '../email/unsubscribe.js';
import type { TenantIntegrations } from './tenantIntegrations.js';
import { tenantRetirement } from './tenantRetirement.js';
import { isTenantPublicPath } from './tenantPublicHttp.js';
import { publicHome } from '../../shared/appHome.js';
import { withTenantApiRequests } from './tenantApiRequest.js';
import { tenantApiScopeCatalog } from '../api/tenantApiReadOwner.js';
import { createTenantTokenService } from './tenantTokenService.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { LINK_PATH, linkDoor, type LinkStep } from '../links/linkDoor.js';
import { servesLinks } from '../links/linkLookup.js';
import { tenantPublicLinks, withPublicUrls } from '../links/publicLink.js';
import { openTenantSearch, type TenantSearch } from './tenantSearch.js';
import { answerOAuthWellKnown, bindOAuthTenancy } from '../auth/oauthResource.js';
import { claimsApiNamespace } from '../api/apiHttpAdmission.js';
import { SHARE_CARD_PATH } from '../http/shareCard.js';
import { captureCompiledComponents } from '../app/componentCapture.js';
import { attachDevClient, closeDevClientHmr, SOURCE_CLIENT, retireDevClient } from '@mistriwork/engine/server/devclient.js';
import { endAdmissionSession, noteAdmissionSession } from './tenantAdmissionCache.js';
import { admitAs } from '@mistriwork/engine/adapters/poolAdmission.js';
import { getTenantHostIntent, type TenantHostIntent } from '../http/tenantHosts.js';
import { createSuiteLinkAccess } from './suiteLinkAccess.js';
import { createTenantAssistant, type TenantAssistant } from './tenantAssistant.js';
import { captureSuiteFlagAccess, captureSuiteFlagScopeProof, captureSuiteFlagScopes } from './suiteFlagAccess.js';
import { tenantFilesSweep } from './tenantFilesSweep.js';
import type { TenantLook } from './tenantLook.js';
import { isPublicReadRequest } from '../../shared/tenantPublicReads.js';
import { emailOf } from '../serviceConnections.js';
import { timeRequests } from '@mistriwork/engine/adapters/telemetry/serverTiming.js';
import { notifyTenantLiveChanges } from './tenantLiveNotify.js';
import type { LiveChangeNotification } from '../live/liveStore.js';
import type { CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import type { TenantQuotaPolicy } from './tenantQuotas.js';
import { createTenantCustomDomainHostBridge, type TenantCustomDomainStoreLike } from './tenantCustomDomains.js';
import { burnClaimsOnSignOut } from '../forms/formLink.js';
import { secureRequest } from '../forms/savedForms.js';
import { mountTenantAuthHttpApi, type TenantAuthHttpApiMount } from './tenantAuthHttpApi.js';
import { createTenantAuthCustomDomains, isCustomDomainStore } from './tenantAuthHttpDomains.js';
import { createTenantAuthUsageHandler } from './tenantAuthHttpUsage.js';
import { createTenantAuthAuditLogHandler, TENANT_AUDIT_LOG_PATH } from './tenantAuthHttpAuditLog.js';
import type { TenantUsageMountOptions } from './tenantAuthHttpUsage.js';
import type { TenantAuditLogMountOptions } from './tenantAuthHttpAuditLog.js';
import { createTenantAuthSso } from './tenantAuthHttpSsoMount.js';
import { createTenantAuthExport } from './tenantAuthHttpExport.js';
import { createTenantAuthKnowledge } from './tenantAuthHttpKnowledge.js';
import type { KnowledgeDocStore } from '../assistant/knowledgeStore.js';
import {
  createSelfServiceApiTokensMount,
  createSelfServiceTokenStoreFromAuthRuntime,
  SELF_SERVICE_API_TOKENS_PATH,
} from '../auth/selfServiceApiTokensStore.js';
import { createTenantAuthPublicHandlers } from './tenantAuthHttpPublic.js';
import { createTenantReadAuditService, openTenantAuthOutbound, openTenantAuthPrimaryMail } from './tenantAuthHttpServices.js';
import { createTenantAuthShell, resolveVisitorComponents } from './tenantAuthHttpShell.js';
import { createTenantAuthWebhooksAndBilling } from './tenantAuthHttpWebhooks.js';
import {
  AuthRequestRefusal,
  createWhoamiAnswer,
  ownedAuth,
  pinnedRoute,
  refuse,
  sendJson as send,
  type TenantAuthenticatedHttpOptions,
  type TenantBillingWebhookConfig,
  type TenantCustomDomainMountOptions,
  type TenantExportMountOptions,
  type TenantKnowledgeMountOptions,
  type TenantSsoMountOptions,
  type TenantWebhookMountOptions,
} from './tenantAuthHttpHelpers.js';
export { pinnedRoute } from './tenantAuthHttpHelpers.js';

/** One dedicated host composes native authentication with the existing tenant
 * transport. The captured data listener is invoked directly, never over another
 * network request. Its unlistened server remains the data-operation owner;
 * only this outer listener is exposed. Browser files require explicit opt-in;
 * public CLI startup enters through tenantStartup, never ordinary createApp. */
export async function createTenantAuthenticatedHttpServer(options: TenantAuthenticatedHttpOptions) {
  let enrollment: Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>> | undefined;
  let data: ReturnType<typeof createTenantHttpServer> | undefined;
  let administration: TenantAdministration | undefined;
  let support: TenantSupport | undefined;
  let claimedAuth: AppAuthRuntime | undefined;
  let apiOwner: TenantAuthHttpApiMount['owner'] | undefined;
  let jobHost: TenantJobHost | undefined;
  let standaloneInbound: Awaited<ReturnType<typeof openTenantInboundHost>> | undefined;
  let retentionTimer: { stop(): void } | undefined;
  let filesSwept = false;
  let search: TenantSearch | undefined;
  let tenantAssistant: TenantAssistant | undefined;
  let mail: TenantMail | undefined;
  let integrations: TenantIntegrations | undefined;
  let noticeMail: ReturnType<typeof openTenantNoticeMail<IncomingMessage>> | undefined;
  let contactMail: ContactMail | undefined;
  let customDomainBridge: Awaited<ReturnType<typeof createTenantCustomDomainHostBridge>> | undefined;
  let closeAutoWebhooks: (() => Promise<void> | void) | undefined;
  let closeAutoCustomDomains: (() => Promise<void> | void) | undefined;
  let closeAutoSso: (() => Promise<void> | void) | undefined;
  let closeAutoKnowledge: (() => Promise<void> | void) | undefined;
  let resolveKnowledgeStore: (() => Promise<KnowledgeDocStore | undefined>) | undefined;
  /* The look a save changed in place (tenantLook.ts, G175): worn by the shell, the App payload, its faces and its public pages. */
  let look: TenantLook | undefined;
  try {
    const raw = tenantOptions(options, [
      'loaded',
      'auth',
      'enrollment',
      'bound',
      'browser',
      'api',
      'mount',
      'sourceClient',
      'registry',
      'publicURL',
      'hosts',
      'primaryHost',
      'hostIntent',
      'platformHost',
      'suiteBase',
      'domains',
      'testControl',
      'trustedProxies',
      'shutdown',
      'jobsMode',
      'acceptHost',
      'webhooks',
      'quotas',
      'quotaCache',
      'quotaMeter',
      'usedStorageBytes',
      'billing',
      'customDomains',
      'usage',
      'auditLog',
      'sso',
      'export',
      'knowledge',
    ]);
    if (raw.jobsMode !== undefined && raw.jobsMode !== 'auto' && raw.jobsMode !== 'manual' && raw.jobsMode !== 'disabled')
      return denyTenant();
    const jobsMode = raw.jobsMode as 'auto' | 'manual' | 'disabled' | undefined;
    if (raw.acceptHost !== undefined && typeof raw.acceptHost !== 'function') return denyTenant();
    const acceptHost = raw.acceptHost as ((req: IncomingMessage) => boolean) | undefined;
    let shutdown = DEFAULT_SHUTDOWN_TIMINGS as { readonly drainMs: number; readonly graceMs: number };
    if (raw.shutdown !== undefined) {
      const timings = tenantOptions(raw.shutdown, ['drainMs', 'graceMs']);
      if (
        typeof timings.drainMs !== 'number' ||
        !Number.isFinite(timings.drainMs) ||
        timings.drainMs < 0 ||
        typeof timings.graceMs !== 'number' ||
        !Number.isFinite(timings.graceMs) ||
        timings.graceMs <= 0
      )
        return denyTenant();
      shutdown = Object.freeze({ drainMs: timings.drainMs, graceMs: timings.graceMs });
    }
    if (raw.trustedProxies !== undefined && !Array.isArray(raw.trustedProxies)) return denyTenant();
    if (Object.hasOwn(raw, 'testControl') && typeof (raw.testControl as TestControl | undefined)?.handle !== 'function')
      return denyTenant();
    const testControl = raw.testControl as TestControl | undefined;
    if (Object.hasOwn(raw, 'browser') && raw.browser !== true) return denyTenant();
    if (Object.hasOwn(raw, 'sourceClient') && raw.sourceClient !== false) return denyTenant();
    const browser = raw.browser === true;
    const sourceClient = browser && SOURCE_CLIENT && raw.sourceClient !== false;
    // `build` is admitted because a tenant App served from a `mistri build`
    // output carries it (apps.ts) — production is exactly the case a tenant
    // App is built for, and leaving it off this list refused every built
    // tenant deployment with a message that named nothing. `components` is
    // the App's compiled custom components (appComponents.ts): code served
    // to a signed-in reader, never a row.
    // Handlers belong to enrollment, not to the browser/auth metadata snapshot.
    const metadata = tenantOptions(raw.loaded, LOADED_APP_KEYS);
    /* A page's loaders are code beside the commands, so they are not data to capture: they are handed to the
       data server as they are, which holds each one by its own check (tenantHttp.ts capturedLoaders). */
    const pageLoaders = metadata.loaders;
    /* The App's human checks are code too: held apart, each one defineChallenges made, and the one `auth.challenge`
       names asked by every tenant's public doors (tenantPublicHttp.ts). One check for the App — its secret is the
       deployment's, in the verifier — never a tenant's, and never in anything a tenant or a visitor is sent. */
    const challenges = metadata.challenges === undefined ? undefined : challengesOf({ challenges: metadata.challenges }, 'commands');
    const compiledComponents = captureCompiledComponents(metadata.components);
    const capturedLoaded = captureTenantData({
      ...metadata,
      commands: undefined,
      loaders: undefined,
      challenges: undefined,
      routes: undefined,
      middleware: undefined,
      components: undefined,
    }) as unknown as LoadedApp;
    const loaded: LoadedApp = compiledComponents ? Object.freeze({ ...capturedLoaded, components: compiledComponents }) : capturedLoaded;
    tenantIdentifier(loaded.path, 32768);
    tenantRecord(loaded.app);
    const challenge = namedChallenge(loaded.app.auth?.challenge, challenges, loaded.path);
    if (!Array.isArray(loaded.pages)) return denyTenant();
    const auth = captureAppAuthRuntime(raw.auth as AppAuthRuntime);
    if (loaded.app.id !== auth.appId || !isDeepStrictEqual(signInOf(loaded.app.auth), signInOf(auth.spec))) return denyTenant();
    const originalBinding = tenantHttpBinding(raw.bound);
    const baseBound = originalBinding();
    const allowsWithCustomDomains = (host: string) =>
      Boolean(originalBinding().allowsHost?.(host)) || Boolean(customDomainBridge?.allowsHost(host));
    const dataBound: Bound = { ...baseBound, allowsHost: allowsWithCustomDomains };
    /* The public doors' boundary: the host's, with the proxies whose forwarded address names a visitor, as the App API's
       is given its own (`api.trustedProxies`); the tenant binding itself takes none. */
    const publicBound: Bound = {
      ...baseBound,
      allowsHost: allowsWithCustomDomains,
      ...((raw.trustedProxies as readonly ProxyRange[] | undefined)?.length
        ? { trustedProxies: captureTenantData(raw.trustedProxies) as readonly ProxyRange[] }
        : {}),
    };
    const binding = (): Bound => {
      const live = originalBinding();
      if (dataBound.port !== live.port) dataBound.port = live.port;
      if (publicBound.port !== live.port) publicBound.port = live.port;
      return Object.freeze({ ...live, allowsHost: allowsWithCustomDomains });
    };
    // `platformSources` travels with the source it belongs to: an App that
    // declares one is refused without it (tenantEnrollment's capture).
    const input = tenantOptions(raw.enrollment, [
      'policy',
      'source',
      'platformSources',
      'deployment',
      'roles',
      'maxLifetimeMs',
      'commands',
      'jobs',
      'now',
      'supportAuditKey',
    ]) as unknown as Omit<TenantEnrollmentOptions<IncomingMessage>, 'app' | 'pages' | 'verifySession'>;
    auth.assertCurrent();
    const signIn = captureTenantData(signInInfo(raw.auth as AppAuthRuntime, loaded.app.name));
    // Reserve before acquisition yields: two successful hosts must not each
    // believe they can close the same native store beneath the other's work.
    if (ownedAuth.has(raw.auth as AppAuthRuntime)) return denyTenant();
    claimedAuth = raw.auth as AppAuthRuntime;
    ownedAuth.add(claimedAuth);
    /* Sign-in on a tenant's own host (auth/hostHandoff.ts): absent where the runtime keeps no native sessions. */
    const hostSignIns = captureHostSignIn(claimedAuth);
    /* One tenant request asks for its session at every fence it crosses, a
       dozen times and more. The cookie cannot change within a request, so
       the token's resolution to a session (Better Auth's getSession, which
       skips its cookie cache here) is looked up once per request object and
       kept only as long as that object lives. Every call, first or not,
       observes the session row and its account (`assertSessionCurrent`, and
       `observeSession` on PostgreSQL), which refuses one that ended, was
       shortened or impersonated, or whose account is banned. Either store's
       answer may be one read up to a minute ago, kept until anything in this
       process writes the store (authStoreReads.ts): a sign-out here is seen by
       the next observation, and so is any change to the file; one made
       elsewhere to a PostgreSQL store within MISTRI_AUTH_SESSION_CACHE.
       Membership and roles are not among it: each snapshot reads them with its
       own data (tenantReadSource.ts). Only a proof is kept, never a signed-out
       answer. */
    const resolved = new WeakMap<IncomingMessage, VerifiedSessionInstance>();
    // Both adapters derive from the same captured strong method.
    const verify = async (request: IncomingMessage) => {
      /* On a tenant's own host only a session pinned to that host, App and
         tenant resolves (auth.ts `sessionInstance`, hostHandoff.ts); a cookie of
         the deployment's own host, or one pinned elsewhere, is no session there. */
      const kept = resolved.get(request);
      let proof: VerifiedSessionInstance | null = kept ?? null;
      /* A kept proof crosses no await before `assertSessionCurrent`, which
         asserts the runtime current on both sides of its own check, so only
         a fresh resolution needs fencing here. */
      if (!kept) {
        auth.assertCurrent();
        proof = await auth.sessionInstance(request);
        auth.assertCurrent();
        if (proof) resolved.set(request, proof);
      }
      if (proof) auth.assertSessionCurrent(proof);
      // A PostgreSQL auth store is read here, at the verifier's last await:
      // on admission, and again after a write's callback, before its COMMIT.
      if (proof && !auth.synchronous) {
        await auth.observeSession(proof);
        auth.assertCurrent();
      }
      // Which login this request was verified as: what kept admissions are keyed by (tenantAdmissionCache.ts).
      noteAdmissionSession(request, proof ? proof.sessionId : null);
      // Its pool checkouts wait their turn as the account's from here (poolAdmission.ts).
      if (proof) admitAs(proof.identity.id);
      return captureTenantData(proof);
    };
    // One verifier for the one deployment: a browser request's session, or an
    // App API request's own native token observation (tenantApiRequest.ts).
    const verifiedRequest = withTenantApiRequests<IncomingMessage>(async (request) => (await verify(request))?.identity ?? null);
    enrollment = await createTenantEnrollment({
      ...input,
      app: loaded.app,
      pages: loaded.pages,
      verifySession: async (request: IncomingMessage) => {
        const identity = await verifiedRequest(request);
        // An API token's request waits in the pool's line as its account's, as a session's does (poolAdmission.ts).
        admitAs(identity?.id);
        return identity;
      },
      // A notice to a person (a tenant App's people hold account ids) is kept at the account's email.
      accountEmail: (accountId: string) => nativeAccountEmailOf(raw.auth as AppAuthRuntime, accountId),
    });
    auth.assertCurrent();
    binding();
    const { clock: now } = captureTenantEnrollment(enrollment);
    const administrationOptions = captureTenantAdministrationEnrollment(enrollment);
    // A tenant's own SCIM directory writes that tenant's member rows through this owner (auth/scimDirectory.ts).
    const directories = appTenantDirectories(raw.auth as AppAuthRuntime);
    if (administrationOptions) {
      // Support has its own owner and writer; administration never sees its policy.
      const { support: supportPolicy, supportAuditKey: key, ...administrationOnly } = administrationOptions;
      if (administrationOnly.policy || administrationOnly.invitations) {
        const held = captureTenantEnrollment(enrollment);
        const clone = tenantClonePlan(held.app, held.ownership, input.policy);
        administration = await openTenantAdministration({
          ...administrationOnly,
          auth: raw.auth as AppAuthRuntime,
          // The App's assistant has a per-tenant switch, set here.
          ...(loaded.app.assistant ? { assistant: true as const } : {}),
          // So does each provider the App's decisions ask (setTenantDecisions).
          ...((providers) => (providers ? { decisions: providers } : {}))(tenantDecisionProviders(enrollment)),
          // The App marks resources clone: a tenant's owner clones it into a sandbox, and approves its import, here.
          ...(clone ? { clone } : {}),
          ...(Object.keys(directories).length ? { directories } : {}),
        });
      }
      if (supportPolicy) {
        support = await openTenantSupport({
          ...(administrationOnly.path === undefined ? { url: administrationOnly.url } : { path: administrationOnly.path }),
          binding: administrationOnly.binding,
          auth: raw.auth as AppAuthRuntime,
          app: loaded.app,
          policy: supportPolicy,
          key: key ?? denyTenant(),
          deployment: administrationOnly.deployment,
          now: administrationOnly.now,
        });
      }
    }
    if (Object.keys(directories).length) {
      const owner = administration?.directory;
      if (!owner) {
        throw new Error(
          `the SCIM directory "${Object.keys(directories)[0]}" manages a tenant's members, and "${loaded.app.id}" administers no tenants' members: give its tenant policy (defineAppTenantPolicy) "administration" or "invitations".`,
        );
      }
      bindTenantDirectories(raw.auth as AppAuthRuntime, (name, accountId, roles, displayName) =>
        owner(name).apply(accountId, roles, displayName),
      );
    }
    auth.assertCurrent();
    binding();
    // The deployment's one job host, when enrolled with jobs: opened (its
    // stores attested again) now, started once the listener is up.
    /* With it, each tenant's bucket objects no row names are swept daily, one tenant to a run (tenantFilesSweep.ts). */
    const captured = captureTenantEnrollment(enrollment);
    const rawCustomDomains = raw.customDomains as TenantCustomDomainStoreLike | TenantCustomDomainMountOptions | undefined;
    const explicitCustomDomainStore = isCustomDomainStore(rawCustomDomains) ? rawCustomDomains : rawCustomDomains?.store;
    const customDomainMountConfig: TenantCustomDomainMountOptions | undefined = isCustomDomainStore(rawCustomDomains)
      ? { store: rawCustomDomains }
      : rawCustomDomains;
    customDomainBridge = await createTenantCustomDomainHostBridge({
      appId: loaded.app.id,
      ...(explicitCustomDomainStore ? { store: explicitCustomDomainStore } : {}),
      ...('path' in captured.source ? { sourcePath: captured.source.path } : {}),
    });
    const builtIn = tenantFilesSweep(loaded.app, captured.ownership, captured.source);
    const jobEnv = (raw.registry as Registry | undefined)?.environment;
    jobHost = await openTenantJobHost(enrollment, {
      ...(builtIn.length ? { builtIn } : {}),
      source: captured.source,
      ...(jobsMode === 'manual' ? { manual: true } : {}),
      ...(jobEnv ? { environment: jobEnv } : {}),
      ...(input.policy.decisions ? { decisionPolicy: input.policy.decisions } : {}),
      ...(loaded.authority
        ? { decisionsDirectory: dirname(loaded.authority.lockPath) }
        : loaded.dir
          ? { decisionsDirectory: loaded.dir }
          : {}),
    });
    if (!jobHost) standaloneInbound = await openTenantInboundHost(enrollment, { ...(jobEnv ? { environment: jobEnv } : {}) });
    filesSwept = Boolean(jobHost && builtIn.length);
    /* An App with no jobs opens no job host, so nothing would schedule its retention: the same job runs on its own timer. */
    if (!jobHost && jobsMode !== 'disabled') {
      const { retentionJob, retentionPrunes, startRetentionTimer } = await import('../retention.js');
      const { storeTargetOf } = await import('../commands/appCommandEvents.js');
      const target = storeTargetOf('path' in captured.source ? captured.source.path : captured.source.url);
      if (target && retentionPrunes(loaded.app.retention)) {
        retentionTimer = startRetentionTimer(
          retentionJob({ ...(loaded.app.retention ? { retention: loaded.app.retention } : {}), targets: [target] }),
        );
      }
    }
    auth.assertCurrent();
    binding();
    const brandingRegistry = raw.registry as Registry | undefined;
    /* Each tenant's branding, where the App declares it: kept in the deployment's own store, copied in the
       deployment's shared cache (Valkey when the config names one), so a save on one instance is the next
       page on every other. */
    const branding = loaded.app.branding
      ? createTenantBrandingService({
          app: loaded.app,
          store: enrollment.deployment.branding,
          cache: brandingRegistry ? brandingRegistry.cache() : new MemoryCacheStore(),
        })
      : undefined;
    const primaryMail = await openTenantAuthPrimaryMail({
      loaded,
      enrollment,
      registry: raw.registry as Registry | undefined,
      publicURL: raw.publicURL,
      mount: raw.mount,
      branding,
    });
    mail = primaryMail.mail;
    const platformEmailFallback = primaryMail.platformEmailFallback;
    auth.assertCurrent();
    binding();
    /* Where a tenant's capability links are written: its own mapped host when the suite maps one to it, else a
       verified custom domain, else the shared address, so a tenant's customer is sent to the address that tenant gave
       them. Either host opens it (the door finds the tenant by the link); only another tenant's host misses. */
    const linkHosts = new Map<string, string>();
    if (raw.hosts !== undefined) {
      if (!Array.isArray(raw.hosts)) return denyTenant();
      for (const intent of captureTenantData(raw.hosts) as readonly TenantHostIntent[]) {
        tenantRecord(intent, ['host', 'app', 'tenant']);
        if (typeof intent.host !== 'string' || typeof intent.tenant !== 'string') return denyTenant();
        if (!linkHosts.has(intent.tenant)) linkHosts.set(intent.tenant, intent.host);
      }
    }
    const linkOrigin = String(raw.publicURL ?? `http://localhost`).replace(/\/+$/, '');
    const linkPath = outward(
      raw.mount === undefined ? NO_MOUNT : (raw.mount as AddressMount),
      `/${encodeURIComponent(loaded.app.id)}/l`,
    ).slice(0, -2);
    if (raw.primaryHost !== undefined && typeof raw.primaryHost !== 'function') return denyTenant();
    const primaryHost = raw.primaryHost as ((tenant: string) => string | undefined) | undefined;
    /* The router's own reading of a host for this App (tenantHosts.ts `intentFor`): the one place a host sign-in learns
       where it may send a code, so a host the table does not hold is never a redirect's target. */
    if (raw.hostIntent !== undefined && typeof raw.hostIntent !== 'function') return denyTenant();
    const hostIntent = raw.hostIntent as ((app: string, host: string) => TenantHostIntent | undefined) | undefined;
    if (raw.platformHost !== undefined && typeof raw.platformHost !== 'function') return denyTenant();
    const platformHost = raw.platformHost as ((host: string) => boolean) | undefined;
    if (raw.domains !== undefined && (typeof raw.domains !== 'object' || raw.domains === null)) return denyTenant();
    const domains = raw.domains as TenantDomainsService | undefined;
    const reads = createTenantReadAuditService({
      loaded,
      enrollment,
      auth: raw.auth as AppAuthRuntime,
      domains,
      branding,
    });
    /* The tenant's members by name, for any of its members: `useTeam()` for a reader who does not manage the team. */
    const team = tenantTeamService(
      loaded.app,
      administration,
      (id) => nativeAccountProfileOf(raw.auth as AppAuthRuntime, id),
      (ids) => nativeAccountProfilesOf(raw.auth as AppAuthRuntime, ids),
    );
    if (
      raw.suiteBase !== undefined &&
      (typeof raw.suiteBase !== 'string' || (raw.suiteBase !== '' && !/^\/[^?#]*[^/?#]$/.test(raw.suiteBase)))
    )
      return denyTenant();
    const tenantOrigin = (tenant: string): string | undefined => {
      // The table's primary, else a verified custom domain, else the configuration's mapping, else the shared address.
      const host = primaryHost?.(tenant) ?? customDomainBridge?.primaryDomain(tenant) ?? linkHosts.get(tenant);
      if (host === undefined) return linkOrigin;
      try {
        const url = new URL(linkOrigin);
        url.hostname = host;
        return url.origin;
      } catch {
        return undefined;
      }
    };
    const linkBase = (tenant: string): string | undefined => {
      const origin = tenantOrigin(tenant);
      return origin === undefined ? undefined : `${origin}${linkPath}`;
    };
    /* A public link (context.publicLink) is the tenant's: its own host, the view's address and the address it hands
       out, read as it stands when the link is said (publicLink.ts). */
    const publicMount = raw.mount === undefined ? NO_MOUNT : (raw.mount as AddressMount);
    const publicUrl = tenantPublicLinks(loaded.app, {
      origin: tenantOrigin,
      outward: (path) => outward(publicMount, path),
      addresses: enrollment.addresses,
    });
    const outboundServices = await openTenantAuthOutbound({
      loaded,
      enrollment,
      auth: raw.auth as AppAuthRuntime,
      registry: raw.registry as Registry | undefined,
      publicURL: raw.publicURL,
      mount: raw.mount,
      source: captured.source,
      platformEmailFallback,
      linkBase,
      publicUrl,
      assertCurrent: () => auth.assertCurrent(),
      checkBinding: () => {
        binding();
      },
    });
    noticeMail = outboundServices.noticeMail;
    integrations = outboundServices.integrations;
    contactMail = outboundServices.contactMail;
    const { components, visitorFiles, visitorHrefs } = resolveVisitorComponents(loaded);
    // A member's own API tokens, wherever the App declares an API: issued here, used wherever it is served.
    // An API this deployment cannot serve (no command registry for its commands) offers no tokens either.
    let tokens: ReturnType<typeof createTenantTokenService> | undefined;
    if (loaded.app.api) {
      try {
        const anchors = captureTenantEnrollment(enrollment).services.reader;
        tokens = createTenantTokenService({
          loaded,
          catalog: tenantApiScopeCatalog(enrollment),
          now: Date.now,
          platformActive: async () => (await anchors.readServiceAnchors(null)).platformVersion !== null,
          onTokenRevoked: () => (raw.auth as AppAuthRuntime).invalidateAuthReads?.(),
          ...(administrationOptions?.policy ? { administration: administrationOptions.policy } : {}),
        });
      } catch {
        tokens = undefined;
      }
    }
    // Search, where the App declares it and a search provider is plugged in: the index follows this deployment's writer.
    const registry = raw.registry as Registry | undefined;
    const searched = captureTenantEnrollment(enrollment);
    search = registry
      ? openTenantSearch({
          registry,
          app: loaded.app,
          ownership: searched.ownership,
          ...('url' in searched.source ? { url: searched.source.url } : {}),
        })
      : undefined;
    /* The reader's own name, for a dashboard's "Hello, {me.name}": the sign-in
       store's, read off the proof this request was verified by. A store that
       keeps none (or a name that is not one line) greets nobody. */
    let names: ReturnType<typeof captureNativeDisplayName> | undefined;
    try {
      names = captureNativeDisplayName(raw.auth as AppAuthRuntime);
    } catch {
      names = undefined;
    }
    const readerName = (request: IncomingMessage): string | undefined => {
      const proof = resolved.get(request);
      if (!proof || !names) return undefined;
      try {
        return names.displayName(proof);
      } catch {
        return undefined;
      }
    };
    /* Whether a request's login was made here a moment ago, as opening a support session asks
       (tenantSupportOperations.ts): issuing an API token asks it too. Read off the proof this request was
       verified by; a session a host's assertion opened never counts (embed/ledger.ts). */
    let signInAge: ReturnType<typeof captureNativeSignInAge> | undefined;
    try {
      signInAge = captureNativeSignInAge(raw.auth as AppAuthRuntime);
    } catch {
      signInAge = undefined;
    }
    const recentSignIn = async (request: IncomingMessage): Promise<boolean> => {
      const proof = resolved.get(request);
      if (!proof || !signInAge) return false;
      try {
        const observed = signInAge.observeRecent(proof, Date.now(), SUPPORT_OPENING_AGE_MS);
        if (isPromise(observed)) await observed;
        return true;
      } catch {
        return false;
      }
    };
    const mintedLinks = enrollment.deployment.links;
    /* An answer's link refs as the tenant's addresses: the member's answer and a test's service actor say the same. */
    const renderAnswerLinks = async (value: unknown, tenantId: string): Promise<unknown> =>
      withPublicUrls(mintedLinks ? await mintedLinks.rendered(value, tenantId, linkBase) : value, loaded.app.id, (view) =>
        publicUrl(view, tenantId),
      );
    const effectiveQuotaPolicy = (raw.quotas as TenantQuotaPolicy | undefined) ?? input.policy.quotas;
    const quotaCache = raw.quotaCache as CacheStore | undefined;
    const quotaMeter = raw.quotaMeter as TenantAuthenticatedHttpOptions['quotaMeter'];
    const usedStorageBytes = raw.usedStorageBytes as TenantAuthenticatedHttpOptions['usedStorageBytes'];

    const pickedAt = loaded.app.choose ? captureTenantEnrollment(enrollment).source : undefined;
    data = createTenantHttpServer({
      app: loaded.app,
      look: () => look,
      enrollment,
      verifySessionInstance: verify,
      /* Entering says who-am-I too (whoamiAnswer): the page's first request is the entry, not who-am-I before it. */
      whoami: async (req: IncomingMessage, expected: string | undefined, proof: VerifiedSessionInstance | null) => {
        const answered = await whoamiAnswer(req, new URL('/api/whoami', 'http://localhost'), expected, proof);
        return 'refused' in answered ? denyTenant() : answered.body;
      },
      readerName,
      recentSignIn,
      bound: dataBound,
      ...(loaded.build ? {} : { authoring: loaded.path }),
      ...(support ? { support } : {}),
      ...(components ? { components } : {}),
      ...(pageLoaders === undefined ? {} : { loaders: pageLoaders as Readonly<Record<string, PageLoader>> }),
      ...(tokens ? { tokens } : {}),
      ...(search ? { search } : {}),
      ...(branding ? { branding } : {}),
      ...(domains ? { domains } : {}),
      ...(reads ? { reads } : {}),
      ...(team ? { team } : {}),
      /* A member's picks (`choose`), kept beside the tenant source and scoped to the tenant (tenantPreferences.ts). */
      ...(pickedAt ? { preferences: tenantPreferences(loaded.app, () => preferencesAt(loaded.app, pickedAt)) } : {}),
      ...(integrations?.settings ? { integrations: integrations.settings } : {}),
      ...(effectiveQuotaPolicy ? { quotas: effectiveQuotaPolicy } : {}),
      ...(quotaCache ? { quotaCache } : {}),
      ...(quotaMeter ? { quotaMeter } : {}),
      ...(usedStorageBytes ? { usedStorageBytes } : {}),
      renderLinks: renderAnswerLinks,
      // Asked once the assistant below exists; it is made on this server's own listener.
      ...(loaded.app.assistant
        ? {
            assistant: {
              offered: (tenantId: string) => tenantAssistant?.offered(tenantId) ?? Promise.resolve(false),
            },
          }
        : {}),
    });
    const listeners = data.server.listeners('request');
    if (listeners.length !== 1) return denyTenant();
    const dispatchData = listeners[0] as (req: IncomingMessage, res: ServerResponse) => void;
    /* The in-App assistant (tenantAssistant.ts): its store beside the tenant source, attested now where a model is
       set up, and its conversations purged past the platform owner's retention while the host runs. */
    if (loaded.app.assistant) {
      const held = captureTenantEnrollment(enrollment);
      tenantAssistant = createTenantAssistant({
        app: loaded.app,
        dispatch: dispatchData,
        binding,
        where: held.source,
        ...(held.assistant ? { policy: held.assistant } : {}),
        now,
        propose: (req, draft, signal) => (data ? data.propose(req, draft, signal) : denyTenant()),
        knowledgeStore: () => resolveKnowledgeStore?.() ?? Promise.resolve(undefined),
      });
      await tenantAssistant.attest();
      auth.assertCurrent();
      binding();
      tenantAssistant.start();
    }
    // The App API: the ordinary transports' admission, routes and statuses, over this deployment's own owner — its reader and writer,
    // never a second connection. Commands mount first, as createApp mounts
    // them; the read transport keeps the rest of the namespace.
    let api: TenantAuthHttpApiMount['api'] | undefined;
    let configuredApiBase: string | undefined;
    if (raw.api !== undefined) {
      const mounted = await mountTenantAuthHttpApi({
        rawApi: raw.api,
        loaded,
        enrollment,
        auth: raw.auth as AppAuthRuntime,
        bound: raw.bound as Bound,
        renderLinks: renderAnswerLinks,
      });
      apiOwner = mounted.owner;
      api = mounted.api;
      configuredApiBase = mounted.configuredApiBase;
    }
    let draining = false;
    let retired = false;
    const pending = new Set<Promise<void>>(),
      accepted = new Set<IncomingMessage>();
    const active = () => {
      if (retired) return denyTenant();
      auth.assertCurrent();
    };
    /* One membership read now by account, with no session at all: where an OAuth code is exchanged or a grant
       refreshed, and where a sign-in is handed to a tenant's own host (hostHandoff.ts). Only an active membership of
       an active tenant. */
    const observeMember = captureSuiteFlagAccess(enrollment, active);
    const memberOf = async (accountId: string, tenantId: string, environment: string) => {
      const observed = await observeMember({ appId: loaded.app.id, environment, tenantId }, accountId);
      if (!observed) return null;
      const record = observed.record;
      if (
        record.appId !== loaded.app.id ||
        record.accountId !== accountId ||
        !('tenantId' in record) ||
        record.tenantId !== tenantId ||
        record.status !== 'active' ||
        record.tenantStatus !== 'active' ||
        !(record.validUntil > now())
      )
        return null;
      observed.assertCurrent();
      return Object.freeze({
        tenantId,
        membershipId: record.membershipId,
        membershipVersion: record.membershipVersion,
        roles: Object.freeze([...record.roles]),
      });
    };
    /* The authorization server's view of this App's memberships (auth/oauthServer.ts): the tenants a signed-in
       person may consent for, as the host's chooser finds them, and one membership read now by account. */
    if (loaded.app.api) {
      const enrolled = enrollment;
      bindOAuthTenancy(raw.auth as AppAuthRuntime, {
        async tenants(req) {
          active();
          const found = await enrolled.discover(req);
          active();
          if (found.status !== 'ready' || !found.memberships.length) return [];
          const ids = found.memberships.map((membership) => membership.tenantId);
          const named = await enrolled.names(ids);
          active();
          return ids.map((id) => (Object.hasOwn(named, id) ? { id, name: named[id] } : { id }));
        },
        membership: (accountId, tenantId) => memberOf(accountId, tenantId, 'oauth'),
      });
    }
    const dispatchAdministration = createTenantAdministrationHttp({
      appId: loaded.app.id,
      administration,
      bound: raw.bound as Bound,
      assertActive: active,
      names: enrollment.names,
    });
    const dispatchInvitations = createTenantInvitationHttp({
      appId: loaded.app.id,
      invitations: administration?.invitations,
      bound: raw.bound as Bound,
      trustedProxies: publicBound.trustedProxies,
      assertActive: active,
      names: enrollment.names,
    });
    // The landing and public forms: the only data a signed-out visitor reaches here.
    const deployment = enrollment.deployment;
    const home = publicHome(loaded.app);
    const mount: AddressMount = raw.mount === undefined ? NO_MOUNT : (captureTenantData(raw.mount) as AddressMount);
    const apiBase = configuredApiBase !== undefined ? configuredApiBase : mount.base;
    const separateApiReq = new WeakSet<IncomingMessage>();
    const suiteBase = (raw.suiteBase as string | undefined) ?? mount.base;
    /* This App's own mapped host, which names the tenant a visitor there reads. */
    const mappedHost = (req: IncomingMessage) => {
      const host = getTenantHostIntent(req);
      return host && host.app === loaded.app.id ? host : undefined;
    };
    const publicHandlers = createTenantAuthPublicHandlers({
      loaded,
      policy: input.policy,
      enrollment,
      captured,
      auth: raw.auth as AppAuthRuntime,
      registry: raw.registry as Registry | undefined,
      mount,
      publicBound,
      branding,
      challenge,
      search,
      pageLoaders,
      visitorHrefs,
      publicUrl,
      platformEmailFallback,
      getLook: () => look,
      verify,
      active,
      now,
      memberOf,
      readerName,
      mappedHost,
    });
    const { hostBranding, placedBranding, dispatchPublic, dispatchPublicReads } = publicHandlers;
    const webhooksAndBilling = createTenantAuthWebhooksAndBilling({
      billingConfig: raw.billing as TenantBillingWebhookConfig | undefined,
      effectiveQuotaPolicy,
      webhookConfig: raw.webhooks as TenantWebhookMountOptions | undefined,
      source: captured.source,
      brandingEditors: branding?.declaration.editors,
      domainEditors: domains?.editors,
      enrollment,
      verify,
      active,
      now,
      mappedHost,
      memberOf,
    });
    const { billingPath, billingHandler, webhooksBasePath, webhooksHandler } = webhooksAndBilling;
    closeAutoWebhooks = webhooksAndBilling.close;
    const customDomainsHttp = createTenantAuthCustomDomains({
      domainConfig: customDomainMountConfig,
      source: captured.source,
      brandingEditors: branding?.declaration.editors,
      domainEditors: domains?.editors,
      enrollment,
      verify,
      active,
      now,
      mappedHost,
      memberOf,
      onStoreReady: (store) => customDomainBridge?.attachStore(store),
    });
    const { customDomainsBasePath, customDomainsHandler } = customDomainsHttp;
    closeAutoCustomDomains = customDomainsHttp.close;
    const appUsdLimit = loaded.app.assistant?.limits.usdPerTenantPerDay;
    const policyUsdLimit = captured.assistant?.usdPerTenantPerDay;
    const aiUsdLimitPerDay =
      appUsdLimit !== undefined && policyUsdLimit !== undefined ? Math.min(appUsdLimit, policyUsdLimit) : (appUsdLimit ?? policyUsdLimit);
    const usageHttp = createTenantAuthUsageHandler({
      usageConfig: raw.usage as TenantUsageMountOptions | undefined,
      effectiveQuotaPolicy,
      quotaCache: raw.quotaCache as Parameters<typeof createTenantAuthUsageHandler>[0]['quotaCache'],
      usedStorageBytes: raw.usedStorageBytes as Parameters<typeof createTenantAuthUsageHandler>[0]['usedStorageBytes'],
      ...(aiUsdLimitPerDay !== undefined ? { aiUsdLimitPerDay } : {}),
      ...(tenantAssistant && aiUsdLimitPerDay !== undefined
        ? {
            readAiBudget: async (tenantId: string, nowMs: number) => ({
              spentUsdToday: await tenantAssistant!.spentTodayUsd(tenantId, nowMs),
              limitUsdPerDay: aiUsdLimitPerDay,
            }),
          }
        : {}),
      brandingEditors: branding?.declaration.editors,
      domainEditors: domains?.editors,
      enrollment,
      verify,
      active,
      now,
      mappedHost,
      memberOf,
    });
    const { usagePath, usageHandler } = usageHttp;
    const auditLogConfig = (raw.auditLog as TenantAuditLogMountOptions | undefined) ?? {};
    const auditLogBasePath = (auditLogConfig.basePath ?? TENANT_AUDIT_LOG_PATH).replace(/\/+$/, '') || TENANT_AUDIT_LOG_PATH;
    const auditLogHandler = createTenantAuthAuditLogHandler({
      ...auditLogConfig,
      runtime: {
        source: captured.source,
        brandingEditors: branding?.declaration.editors,
        domainEditors: domains?.editors,
        enrollment,
        verify,
        active,
        now,
        mappedHost,
        memberOf,
      },
    });
    const ssoHttp = createTenantAuthSso({
      ssoConfig: raw.sso as TenantSsoMountOptions | undefined,
      source: captured.source,
      publicUrl: typeof raw.publicURL === 'string' ? raw.publicURL : undefined,
      brandingEditors: branding?.declaration.editors,
      domainEditors: domains?.editors,
      enrollment,
      verify,
      active,
      now,
      mappedHost,
      memberOf,
    });
    const { ssoBasePath, scimBasePath, ssoHandler } = ssoHttp;
    closeAutoSso = ssoHttp.close;
    const exportHttp = createTenantAuthExport({
      exportConfig: raw.export as TenantExportMountOptions | undefined,
      appId: loaded.app.id,
      ownership: captured.ownership.ownership,
      resources: captured.ownership.resources,
      source: captured.source,
      brandingEditors: branding?.declaration.editors,
      domainEditors: domains?.editors,
      enrollment,
      verify,
      active,
      now,
      mappedHost,
      memberOf,
    });
    const { exportBasePath, exportHandler } = exportHttp;
    const knowledgeHttp = createTenantAuthKnowledge({
      appId: loaded.app.id,
      knowledgeConfig: raw.knowledge as TenantKnowledgeMountOptions | undefined,
      source: captured.source,
      brandingEditors: branding?.declaration.editors,
      domainEditors: domains?.editors,
      enrollment,
      verify,
      active,
      now,
      mappedHost,
      memberOf,
    });
    const { basePath: knowledgeBasePath, knowledgeHandler } = knowledgeHttp;
    closeAutoKnowledge = knowledgeHttp.close;
    resolveKnowledgeStore = knowledgeHttp.resolveStore;
    /* Whether this request is a visitor's read: an address it carries, or this App's mapped host, on a read's route. */
    /* The requests on this App's mapped host that carry a session pinned to it (auth/hostHandoff.ts), noted once at
       the mapped host's gate: a member's reads there are a member's, never answered as the visitor's. */
    const pinnedRequests = new WeakSet<IncomingMessage>();
    const notePinned = async (req: IncomingMessage, path: string) => {
      if (!hostSignIns || !mappedHost(req) || req.headers.cookie === undefined) return false;
      if (path !== '/api/whoami' && !pinnedRoute(path)) return false;
      // A bearer, an administrator's or an inviter's request is never a pinned session's, whatever its path.
      if (req.headers.authorization !== undefined || isTenantInvitationHttpRequest(req) || isTenantAdministrationHttpRequest(req))
        return false;
      const proof = await verify(req).catch(() => null);
      if (!proof || !hostSignIns.pinned(proof)) return false;
      pinnedRequests.add(req);
      return true;
    };
    /* Where a signed-out visitor on this App's mapped host signs in: through the deployment's own host, handed back
       here (hostSignIn below). Nothing on any other host, nor where the runtime keeps no native sessions. */
    const hostSignInOffer = (req: IncomingMessage) =>
      hostSignIns && mappedHost(req) ? { hostSignIn: hostSignInPath(mount, loaded.app.id, 'sign-in') } : {};
    const visitorRead = (req: IncomingMessage, path: string, url: URL) =>
      dispatchPublicReads !== undefined &&
      isPublicReadRequest(req.method, path) &&
      (url.searchParams.has('via') || (mappedHost(req) !== undefined && !pinnedRequests.has(req)));
    /* Each page's address in its inside form (`/{app}/…`), as the reserved
       routes read it before the handler (shared/mount.ts). */
    const insidePaths = new WeakMap<IncomingMessage, string>();
    /* What each page says of itself before the client boots: where it is
       mounted, so the client reads and writes its addresses by the server's
       rule (client addressMount.js); the App's name, which the tab shows
       from the first byte; and the observer, when one runs. */
    const authShell = createTenantAuthShell({
      loaded,
      mount,
      publicBound,
      branding,
      challenge,
      visitorFiles,
      insidePaths,
      getLook: () => look,
      hostBranding,
      placedBranding,
      verify,
      active,
      now,
    });
    /* Its pool checkouts wait in line as its client's (a forwarded address only from --trust-proxy) until its
       session names the account (verify, above; poolAdmission.ts). The data server runs inside this frame: it is
       dispatched to, never listened on, and its own binding takes no proxies. */
    /* Who-am-I's answer for this request's session. One function for both routes that say it — `/api/whoami` and
       `/api/tenant/enter`, which carries it so that a page's first request is its entry (tenantHttp.ts `whoami`) — so
       what the one says of a person the other cannot differ. A refusal is a status for the route to answer; the
       account a signed-in answer is for is the one the route names in its header. */
    const whoamiAnswer = createWhoamiAnswer({
      loaded,
      browser,
      home,
      signIn: signIn as Record<string, unknown>,
      dispatchPublicReads: Boolean(dispatchPublicReads),
      mappedHost,
      pinnedRequests,
      hostSignInOffer,
      hostSignIns,
      verify,
      active,
      now,
      hasInvitationClaim: Boolean(administration?.invitations?.claim),
      hasAdministrationPolicy: Boolean(administrationOptions?.policy),
      hasInvitations: Boolean(administration?.invitations),
      hasSupport: Boolean(support),
    });
    const server = frontDoor({ trustedProxies: publicBound.trustedProxies }, (req, res) => {
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      pending.add(held);
      accepted.add(req);
      // Retirement can interrupt admission before the native body reader has
      // attached its own listener. Its later body wait needs an error, not just
      // a socket close, so always own that error channel from acceptance.
      req.once('error', () => {});
      let dispatchedMutation = false;
      const work = async () => {
        binding();
        await customDomainBridge?.ensureRequestIntent(req);
        /* A host's page on another origin (embed/crossOrigin.ts): its preflight
           answered, its bearer read as the session it stands for, and its
           cookies dropped either way. Never on a mapped public host. */
        if (auth.embed && !getTenantHostIntent(req)) {
          const at = (req.url ?? '').split('?')[0];
          if ((await embedDoor(req, res, at, auth.embed)) === 'answered') return;
        }
        /* A test host's setup, before any gate as on the ordinary server: it answers only its own token from
           loopback in a process started with NODE_ENV=test (http/testControl.ts), and never on a mapped host. */
        if (testControl && !getTenantHostIntent(req) && (await testControl.handle(req, res, new URL(req.url ?? '/', 'http://localhost'))))
          return;
        // Before bearer APIs, support, administration or invitation dispatch:
        // mapped hosts expose only public intake/landing, static files and the
        // signed-out whoami. The canonical-path and Host checks below still
        // apply; neither a tenant header nor a cookie of the deployment's own
        // host can widen this surface. Only a session pinned to this host, App
        // and tenant (hostHandoff.ts) reaches the tenant's data here.
        const asked = new URL(req.url ?? '/', 'http://localhost');
        if (getTenantHostIntent(req)) {
          const path = (req.url ?? '').split('?')[0];
          const pinned = await notePinned(req, path);
          if (
            !isTenantPublicPath(path) &&
            !visitorRead(req, asked.pathname, asked) &&
            !path.startsWith(BRANDING_LOGO_PATH) &&
            !(
              [APP_FLAG_VALUES_PATH, EXPERIMENT_EXPOSURES_PATH, EXPERIMENT_VISITOR_PATH].includes(path) &&
              req.headers[EXPERIMENT_FORM_HEADER]
            ) &&
            path !== '/api/whoami' &&
            /* A capability link: its holder has no account, and its tenant's own host is where the link names it. */
            !(deployment.links && LINK_PATH.test(insidePaths.get(req) ?? path)) &&
            !(browser && path === SHARE_CARD_PATH) &&
            !(browser && path.startsWith('/') && path !== '/api' && !path.startsWith('/api/')) &&
            !pinned
          )
            return refuse(403);
        }
        /* A public address opens a visitor's reads and nothing else: on any other
           API route it is refused before a bearer, a session or a lease is read,
           so no member's request is ever answered as a visitor's or the reverse.
           Who-am-I reads it to answer as the visitor; a public form and its
           flags carry their own address. */
        if (
          asked.searchParams.has('via') &&
          (asked.pathname === '/api' || asked.pathname.startsWith('/api/')) &&
          asked.pathname !== '/api/whoami' &&
          !isTenantPublicPath(asked.pathname) &&
          ![APP_FLAG_VALUES_PATH, EXPERIMENT_EXPOSURES_PATH, EXPERIMENT_VISITOR_PATH].includes(asked.pathname) &&
          !visitorRead(req, asked.pathname, asked)
        )
          return refuse(403);
        /* A mail provider's delivery and a requester's signed link: each proves
           itself (an HMAC, a signed token), never a session, so neither reaches
           a session's routes. The Host is still this deployment's; the Origin and the body's type are not asked, as
           a provider posts from no page and a link is followed from a mail client. */
        const proven = { writing: writes(req), origin: 'none', json: false } as const;
        if (mail) {
          const at = (req.url ?? '').split('?')[0];
          if (at === '/api/mail/inbound' || at === '/api/mail/link') {
            if (doorRefusal(req, binding(), proven)) return refuse(403);
            if (await mail.handle(req, res, new URL(req.url ?? '/', 'http://localhost'))) return;
          }
        }
        // The link at the foot of a contact email proves itself by its signed token, before any session.
        if (contactMail && (req.url ?? '').split('?')[0] === UNSUBSCRIBE_PATH) {
          if (doorRefusal(req, binding(), proven)) return refuse(403);
          if (await contactMail.handle(req, res, new URL(req.url ?? '/', 'http://localhost'))) return;
        }
        // An integration's webhook or tenant defineInbound endpoint proves itself by signature under one tenant's secret.
        const tenantInbound = jobHost?.inbound ?? standaloneInbound;
        if ((integrations || tenantInbound) && (req.url ?? '').split('?')[0].startsWith('/api/inbound/')) {
          if (doorRefusal(req, binding(), proven)) return refuse(403);
          const inboundUrl = new URL(req.url ?? '/', 'http://localhost');
          if (integrations && (await integrations.handle(req, res, inboundUrl))) return;
          if (tenantInbound && (await tenantInbound.handle(req, res, inboundUrl))) return;
        }
        // A signed billing webhook proves itself by HMAC signature, blocks replays, and invalidates cached tenant quotas.
        if (billingHandler && billingPath && (req.url ?? '').split('?')[0] === billingPath) {
          if (doorRefusal(req, binding(), proven)) return refuse(403);
          await billingHandler(req, res);
          return;
        }
        // A bearer request claims the App API namespace before anything else,
        // with its own admission; it never reaches a browser or data route.
        if (api) {
          if (separateApiReq.has(req) || apiBase === mount.base) {
            if (await api.mcp.handle(req, res)) return;
            if (api.commands && (await api.commands.handle(req, res, apiBase))) return;
            if (await api.reads.handle(req, res, apiBase)) return;
          }
          if (await api.live.handle(req, res)) return;
          if (separateApiReq.has(req)) return refuse(404);
        }
        // Never inside a dealer: an account holding a live support session
        // manages no tenant and no invitation until it exits. Fails closed.
        if (support && (isTenantInvitationHttpRequest(req) || isTenantAdministrationHttpRequest(req)) && (await support.holds(req))) {
          active();
          return send(req, res, 403, {
            error: 'Exit the dealer before managing tenants or invitations.',
            code: SUPPORT_REFUSAL_CODES.active,
            outcome: 'not_applied',
          });
        }
        if (isTenantInvitationHttpRequest(req)) return dispatchInvitations(req, res);
        if (isTenantAdministrationHttpRequest(req)) return dispatchAdministration(req, res);
        active();
        if (tenantHttpHeader(req, ADMINISTRATION_HTTP_HEADER) !== undefined) return refuse();
        if (tenantHttpHeader(req, INVITATION_HTTP_HEADER) !== undefined) return refuse();
        const target = req.url ?? '';
        if (!target.startsWith('/') || target.startsWith('//') || target.includes('#')) return refuse();
        const url = new URL(target, 'http://localhost'),
          path = url.pathname;
        if (path !== target.split('?')[0]) return refuse();
        const bound = binding();
        /* The Host, for everything below. A write's Origin and body are each dispatcher's own door further in: the
           data server's (tenantHttp.ts), a public form's, a visitor's read, the assistant's and native auth's below. */
        if (doorRefusal(req, bound, { writing: false })) return refuse(403);
        /* A capability link (links/linkDoor.ts): its own principal, before any session is read. The door misses
           alike for an id that is not a link, a link of another tenant asked on this tenant's host, and a deployment
           that serves no links; on the shared host the link's own row names its tenant. */
        {
          const link = LINK_PATH.exec(insidePaths.get(req) ?? path);
          let linkApp: string | undefined;
          try {
            linkApp = link ? decodeURIComponent(link[1]) : undefined;
          } catch {
            linkApp = undefined;
          }
          if (link && linkApp === loaded.app.id && servesLinks(loaded.app)) {
            const registry = raw.registry as Registry | undefined;
            // A host mapped to another App names no tenant of this one: nothing opens there.
            const host = getTenantHostIntent(req);
            const backend =
              host && !mappedHost(req)
                ? undefined
                : deployment.links?.backend(mappedHost(req)?.tenant, () => (registry ? emailOf(registry) : undefined));
            await linkDoor({ req, res, bound, mount, app: loaded.app, segment: link[2], step: link[3] as LinkStep | undefined }, backend);
            active();
            return;
          }
        }
        if (visitorRead(req, path, url)) return publicHandlers.handleVisitorRead(req, res, url);
        if (await publicHandlers.handlePublicSlugRead(req, res, path, url)) return;
        /* A tenant's logo: public, as its sign-in page and its email need it, and named by the hash of its bytes,
           which only its tenant's pages say. Served as an image that runs nothing, whatever it holds. */
        if (branding && path.startsWith(BRANDING_LOGO_PATH)) return authShell.handleBrandingLogo(req, res, path, url);
        /* The landing's share card (shareCard.ts): drawn from the landing's words in the host tenant's published
           look, whoever asks — the address names the landing and nothing else, and no query names a tenant. */
        if (browser && path === SHARE_CARD_PATH) return authShell.handleShareCard(req, res, url);
        if (browser && path !== '/api' && !path.startsWith('/api/')) return authShell.handleBrowserRequest(req, res, path, url);
        if (
          [APP_FLAG_VALUES_PATH, EXPERIMENT_EXPOSURES_PATH, EXPERIMENT_VISITOR_PATH].includes(path) &&
          req.headers[EXPERIMENT_FORM_HEADER]
        ) {
          await publicHandlers.handlePublicFlagValues(req, res, url, bound);
          return;
        }
        if (isTenantPublicPath(path)) return dispatchPublic(req, res, url);
        const whoami = path === '/api/whoami',
          native = path === '/api/auth' || path.startsWith('/api/auth/');
        if (tenantAssistant?.handles(path)) return tenantAssistant.handle(req, res, url, path);
        const isWebhookRoute = Boolean(webhooksHandler && (path === webhooksBasePath || path.startsWith(`${webhooksBasePath}/`)));
        const isCustomDomainRoute = Boolean(
          customDomainsHandler && (path === customDomainsBasePath || path.startsWith(`${customDomainsBasePath}/`)),
        );
        const isUsageRoute = Boolean(usageHandler && path === usagePath);
        const isAuditLogRoute = path === auditLogBasePath || path.startsWith(`${auditLogBasePath}/`);
        const isSsoOrScimRoute = Boolean(
          ssoHandler &&
          (path === ssoBasePath || path.startsWith(`${ssoBasePath}/`) || path === scimBasePath || path.startsWith(`${scimBasePath}/`)),
        );
        const isExportRoute = Boolean(exportHandler && (path === exportBasePath || path.startsWith(`${exportBasePath}/`)));
        const isKnowledgeRoute = Boolean(knowledgeHandler && (path === knowledgeBasePath || path.startsWith(`${knowledgeBasePath}/`)));
        if (
          isWebhookRoute ||
          isCustomDomainRoute ||
          isUsageRoute ||
          isAuditLogRoute ||
          isSsoOrScimRoute ||
          isExportRoute ||
          isKnowledgeRoute
        ) {
          if (doorRefusal(req, bound, { writing: writes(req), origin: 'writes', sameSite: true, json: false })) return refuse(403);
          if (isWebhookRoute && (await webhooksHandler!(req, res))) return;
          if (isCustomDomainRoute && (await customDomainsHandler!(req, res))) return;
          if (isUsageRoute && (await usageHandler!(req, res))) return;
          if (isAuditLogRoute && (await auditLogHandler(req, res))) return;
          if (isSsoOrScimRoute && (await ssoHandler!(req, res, bound))) return;
          if (isExportRoute && (await exportHandler!(req, res, bound))) return;
          if (isKnowledgeRoute && (await knowledgeHandler!(req, res, bound))) return;
        }
        if (!whoami && !native) {
          dispatchData(req, res);
          return;
        }
        // Native account administration is deployment-wide, not tenant-scoped.
        // Keep it off this bounded host; future operator APIs have their own
        // explicit authority. Canonical native paths prevent encoded/duplicate
        // separators from reaching a differently normalizing provider router.
        if (
          native &&
          (path.includes('%') ||
            path.includes('//') ||
            path.toLowerCase() === '/api/auth/admin' ||
            path.toLowerCase().startsWith('/api/auth/admin/'))
        )
          return refuse(403);
        // Native auth is not a JSON-only resource API: sign-out may be
        // bodyless and OAuth callbacks may be cross-site form POSTs. The routes
        // that hold their own proof are not asked their Origin (auth.ts).
        const ownProof = authHoldsOwnProof(path, auth.embed !== undefined);
        if (doorRefusal(req, bound, { writing: writes(req), origin: ownProof ? 'none' : 'writes', sameSite: true, json: false }))
          return refuse(403);
        /* Self-serve personal API keys (`/api/auth/api-tokens`), strictly bounded to active membership roles ∩ app.api.roles. */
        if (native && loaded.app.api && (path === SELF_SERVICE_API_TOKENS_PATH || path.startsWith(`${SELF_SERVICE_API_TOKENS_PATH}/`))) {
          const tokenStore = createSelfServiceTokenStoreFromAuthRuntime(raw.auth as AppAuthRuntime, loaded.app.id);
          if (tokenStore) {
            const proto = secureRequest(req, publicBound.trustedProxies) ? 'https' : 'http';
            const hostHeader = typeof req.headers.host === 'string' && req.headers.host ? req.headers.host : '127.0.0.1';
            const publicOrigin =
              typeof raw.publicURL === 'string' && raw.publicURL ? new URL(raw.publicURL).origin : `${proto}://${hostHeader}`;
            if (!enrollment) return refuse(503);
            const enrolled = enrollment;
            const tokensMount = createSelfServiceApiTokensMount({
              app: loaded.app,
              catalog: () => tenantApiScopeCatalog(enrolled),
              store: tokenStore,
              bound,
              trustedOrigins: [publicOrigin, `${proto}://${hostHeader}`],
              caller: async (r) => {
                const proof = await verify(r);
                active();
                if (!proof || proof.expiresAt <= now()) return null;
                let tenantId = tenantHttpHeader(r, headers.tenant) ?? mappedHost(r)?.tenant;
                if (!tenantId) {
                  const found = await enrolled.discover(r);
                  active();
                  if (found.status === 'ready' && found.memberships.length === 1) tenantId = found.memberships[0]!.tenantId;
                }
                if (!tenantId) return { accountId: proof.identity.id, roles: [] };
                const member = await memberOf(proof.identity.id, tenantId, 'api-tokens');
                active();
                if (!member) return { accountId: proof.identity.id, roles: [] };
                return { accountId: proof.identity.id, roles: member.roles, tenant: member };
              },
            });
            if (await tokensMount.handle(req, res)) return;
          }
        }
        for (const name of Object.values(headers)) tenantHttpHeader(req, name);
        const expected = tenantHttpHeader(req, headers.account),
          app = tenantHttpHeader(req, headers.app);
        if (
          (app !== undefined && app !== loaded.app.id) ||
          [headers.tenant, headers.tab, headers.context, headers.revision].some((name) => tenantHttpHeader(req, name) !== undefined)
        )
          return refuse();
        if (
          url.searchParams.has('tenant') ||
          url.searchParams.has('conn') ||
          url.searchParams.getAll('app').length > 1 ||
          (url.searchParams.has('app') && url.searchParams.get('app') !== loaded.app.id)
        )
          return refuse();
        if (whoami) {
          if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405);
          if (
            url.searchParams.getAll('app').length !== 1 ||
            [...url.searchParams.keys()].some((key) => key !== 'app' && !(key === 'via' && dispatchPublicReads)) ||
            req.headers['transfer-encoding'] !== undefined ||
            (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')
          )
            return refuse();
          const answered = await whoamiAnswer(req, url, expected);
          if ('refused' in answered) return refuse(answered.refused);
          if (answered.account !== undefined) res.setHeader(headers.account, answered.account);
          return send(req, res, 200, answered.body);
        }
        if (path === '/api/auth/sign-out') {
          // A sign-out that names no account is not refused for a session that no longer verifies.
          const proof = expected !== undefined ? await verify(req) : await verify(req).catch(() => null);
          active();
          if (expected !== undefined && proof !== null && proof.identity.id !== expected) return refuse(409);
          // Before the session ends, not after: evidence kept for it is gone however the sign-out goes.
          if (proof !== null) endAdmissionSession(proof.sessionId);
          burnClaimsOnSignOut(res, loaded.app, secureRequest(req, publicBound.trustedProxies), mount.base);
        }
        active();
        if (req.aborted || res.destroyed) return denyTenant();
        // Preserve native cookies, redirects, body limits and profile outcome
        // handling; these are auth operations, not selected tenant DTOs.
        res.setHeader('cache-control', 'no-store');
        dispatchedMutation = req.method !== 'GET' && req.method !== 'HEAD';
        /* Better Auth routes by the whole address, the base path with it
           (auth.ts): given back what the browser sent. */
        req.url = arrivedUrls.get(req) ?? req.url;
        await auth.handler(req, res);
      };
      /* Whether this browser (or token) wrote a moment ago, for every route
         below: a fresh one reads the primary (adapters/replicas.ts). */
      /* The door this request came in by, for an audited resource's read (readAudit.ts): every route below, the
         data server it dispatches to and the assistant's own requests to it included. Named before the base path
         is taken off (routeAddress, inside work), so it is taken off here too. */
      const arrived = (req.url ?? '/').split('?')[0];
      const inBase = mount.base && arrived.startsWith(`${mount.base}/`) ? arrived.slice(mount.base.length) : arrived;
      void withReadRoute(readRouteOf(inBase, req.headers), () =>
        hasReplicas() ? readsAs(readFreshness(req, res, mount.base), work) : work(),
      )
        .catch((error) => {
          if (res.headersSent) {
            if (!res.writableEnded) res.destroy();
            return;
          }
          for (const name of Object.values(headers)) res.removeHeader(name);
          /* Nothing dispatched and the store did not answer (a whoami whose session lookup found the pool busy):
             nothing was decided, so not the 403 a refusal is but a 503 with when to come back, as the tenant
             routes answer it (tenantWire.ts send). */
          const unanswered = !dispatchedMutation && !(error instanceof AuthRequestRefusal) && databaseUnanswered(error);
          if (unanswered) res.setHeader('retry-after', String(poolBusyRetryAfterSeconds(error)));
          send(req, res, error instanceof AuthRequestRefusal ? error.status : dispatchedMutation || unanswered ? 503 : 403, {
            error: 'The authentication request could not be confirmed.',
            code: dispatchedMutation ? 'auth_unknown' : unanswered ? 'auth_temporarily_unavailable' : 'auth_unavailable',
            ...(dispatchedMutation ? { outcome: 'unknown' } : {}),
          });
        })
        .catch(() => {
          if (!res.destroyed) res.destroy();
        })
        .finally(() => {
          pending.delete(held);
          accepted.delete(req);
          finish();
        });
    });
    // The probes and the dev observer's address, and a span per request, as the App server has (http/server.ts).
    /* Every address read through the mount first, as createApp reads it
       (http/server.ts): the base path off `req.url`, which every route below
       reads, and the page's inside address kept for the shell. */
    /* Warm the shared connection pool and catalog attestation on boot (bounded so /readyz stays O(1) at 1,000+ tenants). */
    const warmup = startTenantWarmup(captureTenantEnrollment(enrollment).services.reader, { maxTenants: 8 });
    platformRequests(server, (req, res) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        return false;
      }
      acceptHost?.(req);
      customDomainBridge?.acceptSync(req);
      /* The OAuth documents a client discovers the API's authorization server by (auth/oauthResource.ts), read
         before the base path as the App server reads them (http/server.ts). Only where the API is served. */
      if (api && answerOAuthWellKnown(raw.auth, req, res, url.pathname)) {
        routedPath(req, url.pathname);
        return true;
      }
      if (api && apiBase !== mount.base) {
        const stripped = apiBase
          ? url.pathname === apiBase || url.pathname.startsWith(`${apiBase}/`)
            ? url.pathname.slice(apiBase.length) || '/'
            : undefined
          : url.pathname;
        if (stripped !== undefined && claimsApiNamespace(stripped)) {
          if (apiBase) {
            arrivedUrls.set(req, req.url ?? '/');
            const rawUrl = req.url ?? '/';
            req.url = rawUrl.startsWith(apiBase) ? rawUrl.slice(apiBase.length) || '/' : stripped + url.search;
          }
          separateApiReq.add(req);
          routedPath(req, stripped);
          servedApp(req, loaded.app.id);
          return false;
        }
      }
      if (!routeAddress(req, res, url, mount)) {
        routedPath(req, undefined);
        return true;
      }
      routedPath(req, url.pathname);
      servedApp(req, loaded.app.id);
      insidePaths.set(req, url.pathname);
      /* Bare whatever it is asked: the tenant host carries no first answers, and its shell asks for itself. */
      return (
        probe(req, res, url.pathname, () => (draining || retired || pausedTenantWriters().length > 0 ? false : warmup.answer())) ||
        embedBoot(req, res, url.pathname, { origins: auth.embed?.origins }) ||
        observerRoute(req, res, url, mount)
      );
    });
    /* Outermost, so a request's timing covers every listener above (serverTiming.ts); nothing when off. */
    timeRequests(server);
    applyServerTimeouts(server);
    const close = server.close.bind(server);
    const { drainMs, graceMs } = shutdown;
    // The API first: nothing may answer a bearer once the deployment begins to drain.
    // The job host too: no attempt starts once it does, and one running is waited for.
    const jobs = jobHost;
    const inboundHost = standaloneInbound;
    const retentionTick = retentionTimer;
    const mailHost = mail;
    const outbound = integrations;
    const notices = noticeMail;
    const contacts = contactMail;
    const retire = tenantRetirement(
      [
        async () => {
          draining = true;
          if (drainMs > 0) await new Promise((resolve) => setTimeout(resolve, drainMs));
          retired = true;
          warmup.stop();
        },
        ...(mailHost ? [() => mailHost.stop()] : []),
        ...(notices ? [() => notices.stop()] : []),
        ...(contacts ? [() => contacts.stop()] : []),
        ...(outbound ? [() => outbound.stop()] : []),
        ...(jobs ? [() => jobs.stop()] : []),
        ...(inboundHost ? [() => inboundHost.stop()] : []),
        ...(retentionTick ? [async () => retentionTick.stop()] : []),
        ...(search ? [async () => search!.close()] : []),
        ...(tenantAssistant ? [tenantAssistant.close] : []),
        async () => {
          customDomainBridge?.close();
          await closeAutoWebhooks?.();
          await closeAutoCustomDomains?.();
          await closeAutoSso?.();
          await closeAutoKnowledge?.();
        },
        ...(api?.commands ? [api.commands.retire] : []),
        ...(api ? [api.reads.retire, api.live.retire] : []),
        data.retire,
        ...(administration ? [administration.retire] : []),
        ...(support ? [support.retire] : []),
        ...(sourceClient ? [() => closeDevClientHmr(server)] : []),
        async () => {
          const stopped = new Promise<void>((resolve, reject) =>
            close((error) => {
              if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
              else resolve();
            }),
          );
          void stopped.catch(() => {});
          for (const request of accepted) if (!request.complete) request.destroy(new Error('The server is stopping.'));
          await Promise.allSettled([...pending]);
          if (sourceClient) await retireDevClient(server);
          server.closeIdleConnections();
          const grace = setTimeout(() => server.closeAllConnections(), graceMs);
          try {
            await stopped;
          } finally {
            clearTimeout(grace);
          }
        },
      ],
      [
        async () => {
          auth.close();
        },
      ],
    );
    if (sourceClient) attachDevClient(server);
    const tenantNamesOf = enrollment.names;
    const readAudit = enrollment.deployment.readAudit;
    const hostSignIn = createTenantHostSignIn({
      appId: loaded.app.id,
      linkOrigin,
      suiteBase,
      mount,
      hostSignIns,
      hostIntent,
      platformHost,
      active,
      binding,
      verify,
      memberOf,
      mappedHost,
    });
    return Object.freeze({
      server,
      /** Sign-in on a tenant's own host: the suite routes its four addresses here, before any App's dispatch. */
      hostSignIn,
      /* One tenant's read audit, for the test host's `readAudit()` (http/testControl.ts); no member's route reads it. */
      readAudit: readAudit.read,
      /* The suite router's host refresh: a plain read on the running reader, never a maintenance transaction. */
      readHosts: enrollment.deployment.readHosts,
      /** Out-of-band live sync notification for external writes (`handler.notifyChange`). */
      notifyChange: (changes: readonly LiveChangeNotification[]) => notifyTenantLiveChanges(loaded.app, captured.ownership, changes),
      /** Wear a look a save changed in place (tenantLook.ts): the next page and payload are dressed in it. */
      restyle(next: TenantLook): void {
        if (retired) return;
        look = next;
      },
      retire(): Promise<void> {
        draining = true;
        if (drainMs <= 0) retired = true;
        return retire();
      },
      linkAccess: createSuiteLinkAccess(enrollment, active),
      flagAccess: captureSuiteFlagAccess(enrollment, active),
      flagScopeProof: captureSuiteFlagScopeProof(enrollment, active, {
        auth: claimedAuth,
        roles: loaded.app.auth!.roles!,
      }),
      flagScopes: captureSuiteFlagScopes(enrollment, active, claimedAuth),
      attachFlagRuntime: enrollment.attachFlagRuntime,
      experimentConversionAuthority: enrollment.experimentConversionAuthority,
      /* Membership administration, read only, for the suite Console's Governance room: the same owner its own
         screen asks, with the caller's own native login, so its grant alone decides what is read. */
      ...(administration && administrationOptions?.policy
        ? {
            administrationReads: Object.freeze({
              open: async (request: IncomingMessage, accountId: string) => {
                active();
                return administration!.open(request, {
                  expectedAccount: accountId,
                });
              },
              tenants: async (request: IncomingMessage, input: AdministrationPageRequest) => {
                active();
                const page = await administration!.tenants(request, input);
                return {
                  ...page,
                  items: await namedTenants(page.items, tenantNamesOf),
                };
              },
              memberships: async (request: IncomingMessage, input: AdministrationMembershipPageRequest) => {
                active();
                return administration!.memberships(request, input);
              },
            }),
          }
        : {}),
      /* Whether this host's jobs sweep the App's buckets: the CLI says how to otherwise (files/fileStorage.ts unsweptBuckets). */
      filesSwept,
      // Started by the host once it listens; its readiness is the job host's.
      ...(jobs || mailHost || outbound || notices || contacts
        ? {
            jobs: Object.freeze({
              /* `scheduled: false` (MISTRI_JOBS=off, cli/tenant.ts): what the jobs module schedules and sends stays
                 unstarted, as a single App's does (cli/serve.ts); a test's run-now still runs a job. */
              start: ({ scheduled = true }: { scheduled?: boolean } = {}) => {
                if (scheduled) {
                  jobs?.start();
                  mailHost?.start();
                  outbound?.start();
                }
                notices?.start();
                contacts?.start();
              },
              readiness: () => [...(jobs?.readiness() ?? []), ...(outbound?.readiness() ?? [])],
              /* A test host's "run this job now" (http/testControl.ts), the declared jobs' own; nothing else calls it. */
              runNow: (name: string, timeoutMs?: number, tenantId?: string) =>
                jobs
                  ? jobs.runNow(name, timeoutMs, tenantId)
                  : Promise.reject(new Error(`This server runs no jobs: start the App with --jobs to run "${name}".`)),
              /* A test host's service actor (http/testControl.ts): one service role's command in one tenant, bound as
                 a job's principal is; undefined without jobs. Nothing else calls it. */
              service: jobs ? tenantServiceActor(enrollment, renderAnswerLinks) : undefined,
            }),
          }
        : {}),
    });
  } catch (error) {
    await tenantRetirement(
      [
        ...(mail ? [() => mail!.stop()] : []),
        ...(noticeMail ? [() => noticeMail!.stop()] : []),
        ...(contactMail ? [() => contactMail!.stop()] : []),
        ...(integrations ? [() => integrations!.stop()] : []),
        ...(jobHost ? [() => jobHost!.stop()] : []),
        ...(standaloneInbound ? [() => standaloneInbound!.stop()] : []),
        ...(retentionTimer ? [async () => retentionTimer!.stop()] : []),
        ...(search ? [async () => search!.close()] : []),
        ...(tenantAssistant ? [tenantAssistant.close] : []),
        async () => {
          customDomainBridge?.close();
          await closeAutoWebhooks?.();
          await closeAutoCustomDomains?.();
          await closeAutoSso?.();
          await closeAutoKnowledge?.();
        },
        ...(apiOwner ? [() => apiOwner!.retire()] : []),
        ...(data ? [data.retire] : enrollment ? [enrollment.retire] : []),
        ...(administration ? [administration.retire] : []),
        ...(support ? [support.retire] : []),
      ],
      [],
    )().catch(() => {});
    if (claimedAuth) ownedAuth.delete(claimedAuth);
    // The refusal still says nothing — acquisition failing must not tell a
    // caller why — but the reason is recorded for the trusted reader, so the
    // operator who started the deployment is not left with one sentence and
    // no way to tell a bad store from a bad policy from a second copy of a
    // module. Dropping it entirely cost a diagnosis once.
    return denyTenant(error);
  }
}
