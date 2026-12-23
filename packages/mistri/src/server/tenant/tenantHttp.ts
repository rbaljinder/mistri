import { appTime } from '@mistriwork/engine/server/http/clock.js';
import { LIVE_AGE, liveSince } from '../../shared/liveAge.js';
import { hasReplicas, lagTolerantReads } from '@mistriwork/engine/adapters/replicas.js';
import { toleratesLag } from '@mistriwork/engine/server/http/readRouting.js';
import type { TenantBrandingService } from './tenantBranding.js';
import { resolveLocale } from '@mistriwork/engine/shared/appLocale.js';
import { pickedLocale, signedInLocales } from '../app/readerLocale.js';
import type { readTenantMessages } from '../app/recordMessages.js';
import { tenantImporter } from './tenantImport.js';
import { tenantProjection } from './tenantProjection.js';
import { EXPERIMENT_EXPOSURES_PATH } from '../experiments/exposureHttp.js';
import { applyServerTimeouts } from '@mistriwork/engine/server/serverTimeouts.js';
import { platformRequests } from '@mistriwork/engine/server/http/traceRequest.js';
import { probe } from '@mistriwork/engine/server/http/probes.js';
import { observerRoute } from '../observe/mount.js';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { AsyncResource } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { isProxy } from 'node:util/types';
import { isTenantApp, tenantAppShape, zonedNow, type AppDef } from '../../shared/app.js';
import { appUsesRecordComments } from '../../shared/appModel.js';
import { appZone } from '../../shared/appUi.js';
import { localeWeekStart } from '@mistriwork/engine/shared/weekStart.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { FILE_READ_PATH, FILE_UPLOAD_PATH, HttpError, TENANT_FILE_UPLOAD_BODY } from '@mistriwork/engine/server/http/reply.js';
import type { ResourceHttpPath } from '@mistriwork/engine/shared/resourceHttp.js';
import { TENANT_HTTP_HEADERS as headers, type TenantContextAssertion, type TenantContextReply } from '../../shared/tenantContext.js';
import type { CommandProposalRow } from '../../adapters/commands/commandJournalTypes.js';
import type { ProposalDraft } from '../commands/proposals.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import { getTenantHostIntent } from '../http/tenantHosts.js';
import { MAX_COMMAND_BYTES } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { doorRefusal, writes as changesSomething, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { frontDoor } from '@mistriwork/engine/server/http/frontDoor.js';
import { BREAKDOWN_BATCH, dispatchResourceReadHttp } from '@mistriwork/engine/server/resourceReadHttp.js';
import { APP_READS } from '../app/appReads.js';
import { chosenFor, withChosen } from '../app/appChoices.js';
import type { TenantPreferences } from './tenantPreferences.js';
import type { TenantSavedViews } from './tenantSavedViews.js';
import { TENANT_HTTP_OPTION_KEYS, readSafeReaderName, type TenantHttpOptions } from './tenantHttpOptions.js';
import { createTenantContexts, lostContext, tenantLeaseFailureCode } from './tenantContexts.js';
import { arrivalGate, arrivalWidth } from './tenantArrivals.js';
import { captureTenantData, denyTenant, TenantRequestFault, tenantOptions, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { noteAuthorRequest, reportRefusal } from '@mistriwork/engine/server/http/refusalReport.js';
import { databaseUnanswered } from './tenantWriteFault.js';
import { RECORD_LINKS_PATH, RECORD_LINKS_REVOKE_PATH } from '../http/recordLinkRoutes.js';
import type { RecordLinksRequest } from './tenantLinkRevoke.js';
import { captureTenantEnrollment, type TenantEnrollment } from './tenantEnrollment.js';
import { tenantSessionDiscovery } from './tenantDiscovery.js';
import { pageLoads } from '../http/firstPaintRooms.js';
import { enterTenant, letGoOf, reenterTenant, type AddressesAhead } from './tenantEnter.js';
import { parseTenantSelector } from './tenantMembership.js';
import { withBoundedReads, type TenantReadContext } from './tenantReadRuntime.js';
import type { PlatformReadContext } from './tenantPlatformReadRuntime.js';
import type { SupportReadContext } from './tenantSupportReadRuntime.js';
import { tenantRetirement } from './tenantRetirement.js';
import { TenantHttpRequests } from './tenantHttpDrain.js';
import { composeInputValid, isSingleWaveBootRead, mergeComposeVerbs } from './tenantCompose.js';
import {
  BRANDING_SAVE_BODY,
  IMPORT_BODY,
  TENANT_COMMAND_ROUTES as commands,
  TENANT_CONTROL_ROUTES as controls,
  TENANT_EXPORT_PATH,
  TENANT_METADATA_GETS as metadataGets,
  TENANT_METADATA_POSTS as metadataPosts,
  TENANT_READ_ROUTES as reads,
  TENANT_ROUTE_FIELDS as fields,
  TENANT_WRITE_ROUTES as writes,
  tenantRouteBody,
} from './tenantHttpRoutes.js';
import { servedBaseOf, tenantServedSchema, withRequestInstant } from './tenantServedSchema.js';
import { lookupTenantPerson } from '../app/appMe.js';
import { compileAppStamps } from '../app/appStamps.js';
import { enforceTenantRequestQuota } from './tenantQuotaEnforcement.js';
import {
  BOUNDED_READS,
  ReadsTold,
  capturedLoaders,
  carriable,
  isBoundedPageBoot,
  isBoundedReadPath,
  type TenantDiscovery,
} from './tenantRequestParts.js';
import { tenantExport, tenantFileRead } from './tenantFiles.js';
import { TenantWriteFailure } from './tenantWriteSource.js';
import { SUPPORT_HTTP_OPERATIONS, SUPPORT_HTTP_ROOT } from '../../shared/tenantSupport.js';
import { SUPPORT_LOG_PATH, SUPPORT_SESSIONS_PATH, type SupportAuditReply, type SupportLogReply } from '../../shared/tenantSupportLog.js';
import { projectSupportAudit, projectSupportLog, type SupportLogFields } from './tenantSupportLogProjection.js';
import { resolveAppAccess } from '../../shared/appAccess.js';
import { dispatchTenantSupportHttp } from './tenantSupportHttp.js';
import { TenantSupportUnledgered, tenantSupportRefused } from './tenantSupportLease.js';
import type { TenantSupport } from './tenantSupportOperations.js';
import type { RecordActivityQuery, RecordHistoryQuery } from '../../adapters/history/recordHistory.js';
import { appSurfaceForRealm } from '../../shared/appTenancy.js';
import { PAGE_HEADER, pageManifestRefusal } from '../http/pageLoad.js';
import { currentReadRoute, readRouteOf, withReadKind, withReadRoute } from '../readAudit.js';
import { handleTenantHttpError } from './tenantHttpError.js';
import { attributeWrites } from '@mistriwork/engine/adapters/writeAttribution.js';
import type { TenantTokenService } from './tenantTokenService.js';
import { answerLiveOff, LIVE_PATH } from '../live/liveRoute.js';
import { defaultLivePresenceRegistry, livePresenceEnabled, tenantScopeKey } from '../live/livePresence.js';
import { handleTenantLivePresence, LIVE_PRESENCE_PATH } from '../live/livePresenceRoute.js';
import {
  handleTenantRecordComments,
  openTenantRecordCommentsStore,
  RECORD_COMMENTS_PATH,
  recordProbeChecker,
} from '../comments/recordCommentsRoute.js';
import { GLOBAL_SEARCH_PATH } from '../http/globalSearchRoute.js';
import { handleTenantGlobalSearch } from './tenantGlobalSearch.js';
import { tenantSearchColumns } from './tenantSearch.js';
import { liveOffResources, liveSyncOn } from '../live/liveBinding.js';
import { READS_HEADER, trackingReads } from '../live/liveReads.js';
import { keptAnswer, type AnswerScope } from '@mistriwork/engine/server/http/keptAnswers.js';
import { sayUnkept } from '@mistriwork/engine/adapters/readWitness.js';
import { tenantAnswerScopeOf } from './tenantKeptAnswers.js';
import type { RoomInput } from '../http/firstPaintRooms.js';
import { bootRoom } from './tenantBootRoom.js';
import { itemKey, readKey, type FirstPaintData } from '@mistriwork/engine/shared/firstPaint.js';
import {
  TENANT_BOOT_PATH,
  TENANT_ENTER_PATH,
  tenantBatchRequest,
  tenantBootRequest,
  tenantEnterRequest,
  tenantReadAddress,
  tenantReadBody,
} from '../../shared/tenantBoot.js';
import { PLATFORM_TENANT_ID } from '../../shared/tenantContext.js';
import type { AppPayloadApp } from '../../shared/appPayload.js';
import { endLiveStreams } from '../live/liveStream.js';
import { tenantLiveHub } from './tenantLive.js';
import { tenantWriterPaused } from './tenantWriterHealth.js';
import { openTenantLiveStream, tenantLiveAuthority, tenantLiveGrants, tenantProbe } from './tenantLiveRoute.js';
import { closeRecordBranding } from '../http/recordBranding.js';
import type { TenantDomainsService } from '../http/customDomains.js';
import { tenantDomainsRoute } from './tenantDomainsRoute.js';
import { tenantReadsRoute, type TenantReadsService } from './tenantReadsRoute.js';
import { tenantTeamRoute, type TenantTeamService } from './tenantTeamRoute.js';
import { leaseAssertion, ownerHeadersRefused, tenantSelectors } from './tenantLeaseRequest.js';
import { flagHttpRequest } from '../flags/httpRuntime.js';
import { APP_FLAG_VALUES_PATH } from '../../shared/appFlagValues.js';
import { carriesBearer } from '../embed/crossOrigin.js';
import { timedPart, timeRequests } from '@mistriwork/engine/adapters/telemetry/serverTiming.js';
import { exposed, invalid, ownerHeaders, body, tenantHttpHeader, tenantHttpBinding, send, sendWithEtag } from './tenantWire.js';
export { tenantHttpBinding, tenantHttpHeader, send } from './tenantWire.js';
import { readAdapter, together, type ReadContext } from './tenantReadAdapter.js';
import { answerTenantMetadataRoute } from './tenantHttpMetadata.js';
import { handleTenantWriteRoute } from './tenantHttpWrites.js';

/** Private integration server, deliberately not mounted by the CLI/createApp.
 * No Registry, ordinary adapter, authoring store, static UI or raw-SQL fallback
 * is reachable here. Successful construction transfers enrollment retirement. */
export function createTenantHttpServer(options: TenantHttpOptions) {
  const raw = tenantOptions(options, TENANT_HTTP_OPTION_KEYS);
  const picks = raw.preferences as TenantPreferences | undefined;
  const savedViews = raw.savedViews as TenantSavedViews | undefined;
  const integrationSettings = raw.integrations as TenantHttpOptions['integrations'];
  const tokens = raw.tokens as TenantTokenService | undefined;
  const tenantBranding = raw.branding as TenantBrandingService | undefined;
  const tenantDomains = raw.domains as TenantDomainsService | undefined;
  const domainsRoute = tenantDomains && tenantDomainsRoute(tenantDomains, tenantBranding);
  if (raw.reads !== undefined && (typeof raw.reads !== 'object' || raw.reads === null)) return denyTenant();
  const readsRoute = raw.reads ? tenantReadsRoute(raw.reads as TenantReadsService) : undefined;
  if (raw.team !== undefined && (typeof raw.team !== 'object' || raw.team === null)) return denyTenant();
  const teamRoute = raw.team ? tenantTeamRoute(raw.team as TenantTeamService) : undefined;
  const search = raw.search as TenantHttpOptions['search'];
  const assistantSwitch = raw.assistant as TenantHttpOptions['assistant'];
  if (raw.readerName !== undefined && (typeof raw.readerName !== 'function' || isProxy(raw.readerName))) return denyTenant();
  const readerName = raw.readerName as TenantHttpOptions['readerName'];
  if (raw.whoami !== undefined && (typeof raw.whoami !== 'function' || isProxy(raw.whoami))) return denyTenant();
  const whoami = raw.whoami as TenantHttpOptions['whoami'];
  if (raw.recentSignIn !== undefined && (typeof raw.recentSignIn !== 'function' || isProxy(raw.recentSignIn))) return denyTenant();
  const recentSignIn = raw.recentSignIn as TenantHttpOptions['recentSignIn'];
  if (raw.renderLinks !== undefined && (typeof raw.renderLinks !== 'function' || isProxy(raw.renderLinks))) return denyTenant();
  const renderLinks = raw.renderLinks as TenantHttpOptions['renderLinks'];
  if (raw.look !== undefined && (typeof raw.look !== 'function' || isProxy(raw.look))) return denyTenant();
  const look = raw.look as TenantHttpOptions['look'];
  const quotaPolicy = raw.quotas as TenantHttpOptions['quotas'];
  const quotaCache = raw.quotaCache as TenantHttpOptions['quotaCache'];
  if (raw.quotaMeter !== undefined && (typeof raw.quotaMeter !== 'function' || isProxy(raw.quotaMeter))) return denyTenant();
  const quotaMeter = raw.quotaMeter as TenantHttpOptions['quotaMeter'];
  if (raw.usedStorageBytes !== undefined && (typeof raw.usedStorageBytes !== 'function' || isProxy(raw.usedStorageBytes)))
    return denyTenant();
  const usedStorageBytes = raw.usedStorageBytes as TenantHttpOptions['usedStorageBytes'];
  const nameOf = (req: IncomingMessage): string | undefined => readSafeReaderName(readerName, req);
  const components = raw.components === undefined ? undefined : (captureTenantData(raw.components) as TenantHttpOptions['components']);
  const loaders = raw.loaders === undefined ? undefined : capturedLoaders(raw.loaders);
  const support = raw.support as TenantSupport | undefined;
  if (support !== undefined && (!support || typeof support !== 'object' || isProxy(support))) return denyTenant();
  const {
    enrollment,
    app: enrolled,
    pages,
    clock: now,
    ownership,
    source: tenantSource,
  } = captureTenantEnrollment(raw.enrollment as TenantEnrollment<IncomingMessage>);
  const explicitComments = raw.recordComments as TenantHttpOptions['recordComments'];
  let managedComments: Awaited<ReturnType<typeof openTenantRecordCommentsStore>>;
  const resolveCommentsStore = async () => {
    if (explicitComments) return explicitComments;
    if (!managedComments) managedComments = await openTenantRecordCommentsStore(tenantSource);
    return managedComments?.store;
  };
  const app = captureTenantData(raw.app as AppDef);
  const commentsEnabled = Boolean(explicitComments || appUsesRecordComments(app));
  // App logic's clock (http/clock.ts): a schema's, loader's or command's `now`; sessions, contexts and leases keep `now`.
  const appNow = (): Date => appTime(now());
  /* The history store as readRecordHistoryFor asks for one: reads by the store key, which the route derives. */
  const historyStore = Object.freeze({
    recordHistoryReady: async () => true,
    readRecordHistory: (query: RecordHistoryQuery) => enrollment.deployment.recordHistory(query),
    readRecordActivity: (query: RecordActivityQuery) => enrollment.deployment.recordActivity(query),
  });
  if (
    !isDeepStrictEqual(app, enrolled) ||
    !isTenantApp(app) ||
    !tenantAppShape(app) ||
    typeof raw.verifySessionInstance !== 'function' ||
    isProxy(raw.verifySessionInstance)
  )
    return denyTenant();
  exposed(headers.app, app.id);
  /* A file rule's `stamps`, written on an upload as a single App's are (appStamps.ts formDefaultStamps). */
  const uploadStamps = compileAppStamps(ownership.schema, app);
  const uploadsMeOwned = app.auth?.me ? ownership.ownership[app.auth.me.from]?.kind === 'tenant' : false;
  const computedSaysMe = Object.values(app.resources ?? {}).some((resource) =>
    Object.values(resource.computed ?? {}).some((computed) => /\bme\b/i.test(computed.value)),
  );
  // The host may fill an ephemeral port after listen(). Capture one consistent
  // descriptor-safe binding per request, never access mutable config mid-check.
  const binding = tenantHttpBinding(raw.bound);
  const verify = raw.verifySessionInstance as TenantHttpOptions['verifySessionInstance'];
  let retired = false;
  const requests = new TenantHttpRequests();
  const expectedAccounts = new WeakMap<IncomingMessage, string | undefined>();
  const assertActive = () => {
    if (retired) return denyTenant();
  };
  const { verified, discoverFor } = tenantSessionDiscovery({ verify, expectedAccounts, assertActive, now, enrollment, app });
  const contexts = createTenantContexts({
    deployment: enrollment.deployment,
    verifySessionInstance: verified,
    now,
    ...(support
      ? {
          support: {
            admit: (request: IncomingMessage, target: Parameters<TenantSupport['admit']>[1]) => support.admit(request, target),
            holds: (request: IncomingMessage) => support.holds(request),
          },
        }
      : {}),
  });
  const tenantImport = tenantImporter({ app, contexts, appNow });
  /* Hoisted once per realm so each projection keeps its WeakMap cache across requests instead of rebuilding per request. */
  const tenantRealmProjection = tenantProjection({ app, pages, schema: ownership.schema, platform: false, look });
  const platformRealmProjection = tenantProjection({ app, pages, schema: ownership.schema, platform: true, look });
  /* Live streams this server holds open: ended when it retires, so its close does not wait ten minutes for them. */
  const liveStreams = new Set<ServerResponse>();
  /* People arriving, a few at a time (tenantArrivals.ts): a burst of them queued here, cheaply, instead of for the
     readers the people already in are using, where they waited past the pool's limit and were answered busy. */
  const arrivals = arrivalGate(arrivalWidth());
  /* It queues no one: its callers are the platform's own, and a pool's line is the front's (admit: false). */
  const server = frontDoor({ trustedProxies: () => (raw.bound as Bound | undefined)?.trustedProxies, admit: false }, (req, res) => {
    requests.accept(req);
    let path = '',
      completedWrite = false;
    /* The App table a Save or New writes, for naming a required field the database refused it (refusedWrite). */
    let writtenTable: string | undefined;
    /* An arrival's turn (below), given back when the request is done, however it ends. */
    let arrival: (() => void) | undefined;
    const controller = new AbortController(),
      abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    const work = async () => {
      assertActive();
      const target = req.url ?? '';
      if (!target.startsWith('/') || target.startsWith('//') || target.includes('#')) return invalid();
      const url = new URL(target, 'http://localhost');
      path = url.pathname;
      if (path !== target.split('?')[0]) return invalid();
      const bound = binding();
      if (doorRefusal(req, bound, { writing: changesSomething(req) })) return invalid(403);
      /* Every member of an authored App is its author's guest on this machine: the cause is for the one running it
         (loopback, no proxy identity, never a build), whatever role they signed in as. */
      if (raw.authoring) noteAuthorRequest(req, bound, true, [{ path: raw.authoring as string }]);
      // Reject duplicate ownership headers even on bootstrap/control requests.
      for (const name of Object.values(headers)) tenantHttpHeader(req, name);
      expectedAccounts.set(req, tenantHttpHeader(req, headers.account));
      // The two views are under the same root but are not the login's own
      // operations: each is read on a lease — the dealer's log on that dealer's
      // tenant lease, the lender's audit view on a platform one — so they go
      // the ordinary lease-bearing way below.
      if (path.startsWith(`${SUPPORT_HTTP_ROOT}/`) && path !== SUPPORT_LOG_PATH && path !== SUPPORT_SESSIONS_PATH) {
        const operation = path.slice(SUPPORT_HTTP_ROOT.length + 1) as (typeof SUPPORT_HTTP_OPERATIONS)[number];
        if (!support || !SUPPORT_HTTP_OPERATIONS.includes(operation)) return invalid(403);
        if (req.method !== 'POST') return invalid(405);
        // A bearer belongs to the App API or a host's page, never to a support session. The
        // embed door takes a host's Authorization header away, so the header alone is not the test.
        if (carriesBearer(req)) return invalid(403);
        if (
          [...url.searchParams.keys()].some((key) => key !== 'app') ||
          url.searchParams.getAll('app').length !== 1 ||
          url.searchParams.get('app') !== app.id
        )
          return invalid();
        // The native login's own request: it names no tenant, realm, tab or lease.
        if (
          [headers.tenant, headers.realm, headers.tab, headers.context, headers.revision].some(
            (name) => tenantHttpHeader(req, name) !== undefined,
          ) ||
          (tenantHttpHeader(req, headers.app) !== undefined && tenantHttpHeader(req, headers.app) !== app.id)
        )
          return invalid();
        const account = tenantHttpHeader(req, headers.account);
        if (account === undefined) return invalid();
        exposed(headers.account, account);
        const input = await body(req, 16384);
        assertActive();
        if (req.aborted || res.destroyed) return denyTenant();
        const reply = await dispatchTenantSupportHttp(req, operation, input, account, { support, contexts, names: enrollment.names });
        assertActive();
        if (req.aborted || res.destroyed) return denyTenant();
        return send(req, res, reply.status, reply.body, reply.context ? ownerHeaders(reply.context) : {});
      }
      /* `let`, these four: an enter request, once its lease is open, is answered as the boot on that lease (below). */
      let control = controls.has(path);
      /* An enter request past its lease: discovery's answer and the lease, which its boot's answer carries. */
      let entering:
        | {
            /* Discovery's answer; a reload's re-entry has none, and says whose session it is (tenantEnter.ts). */
            found: TenantDiscovery | { status: 'ready'; appId: string; accountId: string; reentered: true };
            lease: TenantContextReply;
            whoami?: Record<string, unknown>;
            addresses?: AddressesAhead;
          }
        | undefined;
      const selected =
        !control || path.endsWith('/open') || path.endsWith('/switch') || path.endsWith('/renew') || path.endsWith('/resume');
      const supportLog = path === SUPPORT_LOG_PATH,
        supportSessions = path === SUPPORT_SESSIONS_PATH;
      const flagValues = path === APP_FLAG_VALUES_PATH && flagHttpRequest()?.request === req;
      const flagExposures = path === EXPERIMENT_EXPOSURES_PATH && flagHttpRequest()?.request === req;
      const live = path === LIVE_PATH;
      const livePresence = path === LIVE_PRESENCE_PATH;
      const livePresenceGet = livePresence && (req.method === 'GET' || req.method === 'HEAD');
      const recordComments = path === RECORD_COMMENTS_PATH || path.startsWith(`${RECORD_COMMENTS_PATH}/`);
      const recordCommentsGet = recordComments && (req.method === 'GET' || req.method === 'HEAD');
      const globalSearch = path === GLOBAL_SEARCH_PATH;
      const get =
        flagValues ||
        live ||
        livePresenceGet ||
        recordCommentsGet ||
        globalSearch ||
        path === '/api/schema' ||
        path === '/api/tenant/bootstrap' ||
        metadataGets.has(path) ||
        supportLog ||
        supportSessions;
      if (!(
        control ||
        reads.has(path) ||
        path === TENANT_EXPORT_PATH ||
        writes.has(path) ||
        commands.has(path) ||
        path === '/api/schema' ||
        metadataGets.has(path) ||
        metadataPosts.has(path) ||
        supportLog ||
        supportSessions ||
        flagValues ||
        flagExposures ||
        live ||
        livePresence ||
        recordComments ||
        globalSearch
      ))
        return invalid(403);
      if (
        recordComments
          ? req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST' && req.method !== 'PATCH' && req.method !== 'DELETE'
          : get
            ? req.method !== 'GET' && req.method !== 'HEAD'
            : req.method !== 'POST'
      )
        return invalid(405);
      if (
        get &&
        (req.headers['transfer-encoding'] !== undefined ||
          (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0'))
      )
        return invalid();
      const keys = [...url.searchParams.keys()];
      const suggested = path === '/api/pages/suggested';
      // A selected request names one tenant (`?tenant=`) or the platform realm
      // (`?realm=platform`), never both, and the realm only where the
      // deployment has it.
      const realm = selected ? url.searchParams.get('realm') : null;
      const platform = selected && realm === 'platform';
      // A support session names both: the realm it is acting in, and the dealer
      // it entered. It names the dealer so that every path which is not a read
      // still reaches the tenant families and is refused there by the one
      // support rule, rather than dying earlier on an empty selector and
      // answering something other than "support refused this".
      const onSupport = selected && realm === 'support';
      if (
        keys.some(
          (key) =>
            ![
              'app',
              ...(selected ? (platform ? ['realm'] : onSupport ? ['realm', 'tenant'] : ['tenant']) : []),
              ...(suggested ? ['table'] : []),
              ...(live ? ['after', LIVE_AGE.param] : []),
              ...(livePresenceGet ? ['table', 'key', 'tabId'] : []),
              ...(recordCommentsGet ? ['resource', 'recordKey', 'cursor', 'limit'] : []),
              ...(globalSearch ? ['q', 'limit'] : []),
            ].includes(key),
        ) ||
        url.searchParams.getAll('app').length !== 1 ||
        url.searchParams.get('app') !== app.id ||
        (selected && !platform && url.searchParams.getAll('tenant').length !== 1) ||
        (selected && (platform || onSupport) && url.searchParams.getAll('realm').length !== 1) ||
        (realm !== null && !platform && !onSupport) ||
        (platform && !enrollment.deployment.platform) ||
        // A support lease is opened through the support routes, never by naming
        // its realm on a context control path.
        (onSupport && (!support || control)) ||
        (suggested && url.searchParams.getAll('table').length !== 1) ||
        (live && ['after', LIVE_AGE.param].some((key) => url.searchParams.getAll(key).length > 1))
      )
        return invalid();
      // Not offered on a support lease, where each card is its own ledgered
      // read: a 404 tells the client to ask each card alone (breakdownBatch.ts).
      if (onSupport && path === '/api/breakdowns') return invalid(404);
      /* Nor a composed record page, for the same reason: its client asks the plan and each part alone. */
      if (onSupport && path === '/api/pages/compose') return invalid(404);
      /* Nor the page's boot, which is many reads in one: its client asks each read alone (shared/tenantBoot.ts). */
      if (onSupport && path === TENANT_BOOT_PATH) return invalid(404);
      /* Nor the streamed export: a support read is ledgered before its body is released, and a stream releases its rows
         as they are read. Its client exports through `/api/run`, one ledgered read held to its ceiling. */
      if (onSupport && path === TENANT_EXPORT_PATH) return invalid(403);
      let selectors = tenantSelectors(url, selected && !platform);
      /* A tenant's own host names that tenant and no other, and no realm: a session pinned there reaches nothing else
         by asking for it, and a staff session never reaches this far on that host (auth.ts `sessionInstance`). */
      const hostIntent = getTenantHostIntent(req);
      if (hostIntent && (platform || onSupport || realm !== null || (selected && selectors[0] !== hostIntent.tenant))) return denyTenant();
      if (ownerHeadersRefused(req, app.id)) return invalid();
      if (control && [headers.tab, headers.context, headers.revision].some((name) => tenantHttpHeader(req, name) !== undefined))
        return invalid();
      let assertion: TenantContextAssertion | undefined = control ? undefined : leaseAssertion(req);
      if (!control && !assertion) return invalid();
      let input =
        get || flagExposures || livePresence || recordComments
          ? {}
          : await body(
              req,
              path === '/api/commands/files'
                ? TENANT_FILE_UPLOAD_BODY
                : commands.has(path)
                  ? MAX_COMMAND_BYTES
                  : control
                    ? 16384
                    : path === '/api/import'
                      ? IMPORT_BODY
                      : path === FILE_UPLOAD_PATH
                        ? TENANT_FILE_UPLOAD_BODY
                        : path === '/api/branding/save'
                          ? BRANDING_SAVE_BODY
                          : 262144,
            );
      if (!get && !flagExposures && !livePresence && !recordComments) tenantRouteBody(path, input);
      assertActive();
      if (req.aborted || res.destroyed) return denyTenant();
      if (path === '/api/tenant/bootstrap') {
        arrival = await arrivals.admit(controller.signal);
        assertActive();
        if (req.aborted || res.destroyed) return denyTenant();
        const found = await discoverFor(req);
        if (req.aborted || res.destroyed) return denyTenant();
        return send(req, res, 200, found);
      }
      if (path === TENANT_ENTER_PATH) {
        const asked = tenantEnterRequest(input, app.id) ?? invalid();
        const whoamiProof = async (proof: VerifiedSessionInstance | null) => whoami?.(req, expectedAccounts.get(req), proof);
        const back = await reenterTenant({ req, asked, contexts, verified, whoami: whoamiProof, assertActive });
        if (back) {
          entering = {
            found: { status: 'ready', appId: app.id, accountId: back.accountId, reentered: true },
            lease: back.lease,
            ...(back.whoami ? { whoami: back.whoami } : {}),
          };
        } else {
          arrival = await arrivals.admit(controller.signal);
          assertActive();
          if (req.aborted || res.destroyed) return denyTenant();
          const entered = await enterTenant({
            req,
            asked,
            contexts,
            discoverFor,
            whoami: whoamiProof,
            assertActive,
            gone: () => req.aborted || res.destroyed,
          });
          if (!entered.lease || entered.sole === undefined)
            return send(req, res, 200, entered.whoami ? { ...entered.found, whoami: entered.whoami } : entered.found);
          entering = {
            found: entered.found,
            lease: entered.lease,
            ...(entered.whoami ? { whoami: entered.whoami } : {}),
            ...(entered.addresses ? { addresses: entered.addresses } : {}),
          };
        }
        const { lease } = entering;
        parseTenantSelector([lease.tenantId]);
        exposed(headers.tenant, lease.tenantId);
        control = false;
        selectors = [lease.tenantId];
        assertion = { tabId: lease.tabId, expectedContext: lease.context, expectedRevision: lease.revision };
        input = { path: asked.page.path, search: asked.page.search, ...(asked.page.loaders ? { loaders: asked.page.loaders } : {}) };
        path = TENANT_BOOT_PATH;
      }
      if (control) {
        const asserted = input as unknown as TenantContextAssertion,
          opening = input as Record<string, never>;
        const result = path.endsWith('/open')
          ? await (platform ? contexts.openPlatform(req, opening) : contexts.open(req, selectors, opening))
          : path.endsWith('/switch')
            ? await (platform ? contexts.switchToPlatform(req, asserted) : contexts.switch(req, selectors, asserted))
            : path.endsWith('/renew')
              ? await (platform ? contexts.renewPlatform(req, asserted) : contexts.renew(req, selectors, asserted))
              : path.endsWith('/resume')
                ? await (platform
                    ? contexts.resumePlatform(req, input as unknown as { tabId: string })
                    : contexts.resume(req, selectors, input as unknown as { tabId: string }))
                : path.endsWith('/release')
                  ? await contexts.release(req, asserted)
                  : await contexts.recover(req, input as unknown as { tabId: string });
        return send(req, res, 200, result, 'context' in result ? ownerHeaders(result) : {});
      }
      const expected = assertion!;
      if (quotaPolicy && !platform && !onSupport && selectors.length === 1) {
        const quotaSession = await verified(req);
        assertActive();
        if (req.aborted || res.destroyed) return denyTenant();
        if (quotaSession) {
          const tenantId = selectors[0]!;
          const meter = quotaMeter ? await quotaMeter(req, tenantId, path) : undefined;
          const decision = await enforceTenantRequestQuota({
            policy: quotaPolicy,
            tenantId,
            ...(quotaCache ? { cache: quotaCache } : {}),
            ...(meter ? { meter } : {}),
            nowMs: now(),
            res,
          });
          if (!decision.ok) return;
          for (const [headerName, headerValue] of Object.entries(decision.headers)) {
            res.setHeader(headerName, headerValue);
          }
        }
      }
      if (flagValues || flagExposures) {
        if (onSupport) return invalid(403);
        const scope = flagHttpRequest()!;
        const handler = scope.runtime.valuesHttp({
          bound,
          async withRequest(request, response, guard, use) {
            const run = async (context: TenantReadContext | PlatformReadContext, lease: TenantContextReply) => {
              guard();
              if (lease.realm === 'support') return denyTenant();
              await use(await scope.runtime.tenant(request, context.principal), { ...lease, realm: lease.realm });
            };
            const admitted = platform
              ? await contexts.withPlatformContext(request, expected, run)
              : await contexts.withContext(request, selectors, expected, run);
            assertActive();
            guard();
            for (const [name, value] of Object.entries(ownerHeaders(admitted.context))) response.setHeader(name, value);
          },
        });
        await handler(req, res);
        return;
      }
      if (livePresence) {
        if (platform || onSupport) return invalid(404);
        const session = await verified(req);
        if (!session) return denyTenant();
        await withRequestInstant(appNow(), () =>
          withBoundedReads(() =>
            contexts.withContext(req, selectors, expected, async (context: TenantReadContext, lease: TenantContextReply) => {
              const grants = tenantLiveGrants(context, app, ownership, appNow().getTime());
              const grantById = new Map(grants.tables.map((t) => [t.id, t]));
              const probe = recordProbeChecker(context.schema, (q) => context.data.query(q));
              await handleTenantLivePresence({
                req,
                res,
                url,
                bound,
                app,
                tenantId: grants.tenantId,
                accountId: grants.accountId,
                displayName: session.identity.who || grants.accountId,
                readableTables: new Set<string>(grantById.keys()),
                canReadRecord: (tableId, recordKey) => {
                  const grant = grantById.get(tableId);
                  if (!grant) return false;
                  return grant.scope === true ? true : probe(grant.id, recordKey);
                },
                headers: ownerHeaders(lease),
              });
            }),
          ),
        );
        return;
      }
      if (recordComments) {
        if (platform || onSupport || !commentsEnabled) return invalid(404);
        const session = await verified(req);
        if (!session) return denyTenant();
        await withRequestInstant(appNow(), () =>
          withBoundedReads(() =>
            contexts.withContext(req, selectors, expected, async (context: TenantReadContext, lease: TenantContextReply) => {
              await handleTenantRecordComments({
                req,
                res,
                url,
                bound,
                app,
                tenantId: context.principal.tenantId,
                actor: {
                  id: context.principal.accountId,
                  name: session.identity.who || context.principal.accountId,
                  isAdmin: context.principal.roles.includes('admin'),
                },
                store: resolveCommentsStore,
                canReadRecord: recordProbeChecker(context.schema, (q) => context.data.query(q)),
                headers: ownerHeaders(lease),
              });
            }),
          ),
        );
        return;
      }
      if (globalSearch) {
        if (platform || onSupport) return invalid(404);
        const session = await verified(req);
        if (!session) return denyTenant();
        await withRequestInstant(appNow(), () =>
          withBoundedReads(() =>
            contexts.withContext(req, selectors, expected, async (context: TenantReadContext, lease: TenantContextReply) => {
              await handleTenantGlobalSearch({
                req,
                res,
                url,
                bound,
                app,
                context,
                pages,
                tenantColumns: tenantSearchColumns(ownership.ownership),
                ...(search?.provider ? { searchProvider: search.provider } : {}),
                headers: ownerHeaders(lease),
              });
            }),
          ),
        );
        return;
      }
      if (live) {
        /* A member's own tenant only: the platform realm reads across tenants and a support visit is ledgered read by read, so neither follows changes. */
        if (platform || onSupport) return invalid(404);
        const hub = tenantLiveHub(ownership);
        if (req.method !== 'GET') return send(req, res, 404, { error: 'Live sync is read with GET.' });
        /* A writer an uncertain write closed takes its hub with it until it
           reopens. Off (204) told each browser live sync was off for the rest
           of the page load, so every stream the reopen ended came back as a
           page that no longer heard anything (a field report: 729 of them in
           four minutes). It is back in a moment: 503, and when to ask again. */
        if (!hub && liveSyncOn() && app.live && tenantWriterPaused(`${ownership.appId}/${ownership.source.id}`))
          return send(req, res, 503, { error: 'Live sync is reopening; try again in a moment.', code: 'tenant_temporarily_unavailable' });
        if (!hub || !liveSyncOn() || !app.live) return answerLiveOff(res);
        const session = await verified(req);
        if (!session) return denyTenant();
        const actor = session.identity.who;
        /* The stream lasts as long as the tab, and each resolution and probe is a read of its own, asked when it is
           asked: each at its own instant, never the one the stream opened at, nor whatever the hub's change came in on. */
        const resolve = () =>
          withRequestInstant(appNow(), async () => {
            const admitted = await contexts.withContext(req, selectors, expected, (context: TenantReadContext) =>
              tenantLiveGrants(context, app, ownership, appNow().getTime()),
            );
            return { grants: admitted.value, context: admitted.context };
          });
        const probe = (table: string, keys: Parameters<typeof tenantProbe>[2]) =>
          withRequestInstant(appNow(), () =>
            withBoundedReads(() =>
              contexts.withContext(req, selectors, expected, (context: TenantReadContext) => {
                context.lastWave?.();
                return tenantProbe(context, table, keys);
              }),
            ).then((answer) => answer.value),
          );
        const since = liveSince(url.searchParams, Date.now());
        const first = await resolve();
        assertActive();
        if (req.aborted || res.destroyed) return denyTenant();
        const cursor = url.searchParams.get('after') ?? undefined;
        const tabHeader = typeof req.headers['x-mistri-tab'] === 'string' ? req.headers['x-mistri-tab'].trim() : undefined;
        const tabQuery = url.searchParams.get('tabId')?.trim() || undefined;
        const presenceTabId = tabHeader || tabQuery;
        await openTenantLiveStream({
          req,
          res,
          hub,
          account: first.grants.accountId,
          ...(cursor === undefined ? {} : { cursor }),
          ...(since === undefined ? {} : { since }),
          authority: tenantLiveAuthority(app.id, first.grants, actor, probe),
          resolve: async () => {
            const again = await resolve();
            /* The same member of the same tenant, or the stream ends: a lease switched to another tenant is another stream. */
            if (again.grants.tenantId !== first.grants.tenantId || again.grants.accountId !== first.grants.accountId) return denyTenant();
            return tenantLiveAuthority(app.id, again.grants, actor, probe);
          },
          headers: ownerHeaders(first.context),
          off: liveOffResources(app),
          ...(livePresenceEnabled(app)
            ? {
                presence: {
                  registry: defaultLivePresenceRegistry(),
                  appId: app.id,
                  scopeKey: tenantScopeKey(first.grants.tenantId),
                  accountId: first.grants.accountId,
                  ...(presenceTabId ? { tabId: presenceTabId } : {}),
                },
              }
            : {}),
        });
        /* The stream's probes and re-resolutions are this request's reads, verified against the account it named, until it closes. */
        if (res.destroyed || res.writableEnded) return;
        liveStreams.add(res);
        res.once('close', () => {
          liveStreams.delete(res);
          expectedAccounts.delete(req);
        });
        return;
      }
      if (supportLog) {
        // A dealer's own view of support visits into it. The lease is the
        // authority: it proves this account is a member of this dealer, and
        // the tenant whose history is read is taken from the admitted evidence
        // rather than from the request, so no id in a URL can reach another
        // dealer's sessions. The support realm has no business here — an
        // operator inside a dealer reads that dealer's rows, not its log of
        // being visited.
        if (!support || platform || onSupport) return invalid(403);
        // What comes back out of the lease is plain data, as every context
        // result must be: the tenant it admitted, and the readable columns of
        // each resource as arrays. The map is built here, outside.
        const viewer = await contexts.withContext(req, selectors, expected, (context: TenantReadContext) => {
          const roles = context.principal.roles;
          // The grant is a role's, declared in the App as `operations: ['support']`, which parsing folds into this
          // `supportLog` flag (appAuthGrants.ts supportSessions); an authored `supportLog` is refused. Without it the log is
          // refused outright: being a member of the dealer is not by itself
          // being someone the dealer chose to show its support history to.
          if (!roles.some((role) => app.auth?.roles?.[role]?.supportLog === true)) return denyTenant();
          // Resolved against the deployment's own attested catalog: a tenant
          // context's schema omits the platform's resources while the App's
          // ceilings name them, so only the whole catalog can say what a role
          // may read.
          const access = resolveAppAccess(app, ownership.schema, roles);
          return {
            tenantId: context.principal.tenantId,
            fields: [...access.readable].map((id) => ({
              id,
              read: [...(access.fields?.get(id)?.read ?? [])],
              all: access.fields?.get(id) === undefined,
            })),
          };
        });
        const { tenantId, fields } = viewer.value;
        const rows = await support.readLog(req, tenantId);
        assertActive();
        if (req.aborted || res.destroyed) return denyTenant();
        const readable: SupportLogFields = new Map(fields.map((field) => [field.id, field.all ? undefined : new Set(field.read)]));
        const label = app.auth?.tenancy?.platform?.label ?? 'Platform';
        const body: SupportLogReply = { tenantId, sessions: projectSupportLog(rows, tenantId, label, readable), more: rows.more };
        return send(req, res, 200, body, ownerHeaders(viewer.context));
      }
      if (supportSessions) {
        // The lender's own audit view: every dealer's sessions, on a platform
        // lease, for a platform role granted `supportAudit`. This is the one
        // view that carries an operator's email — a dealer's log deliberately
        // does not — so it is the platform realm's alone and reads nothing on
        // a tenant's lease.
        if (!support || !platform) return invalid(403);
        const viewer = await contexts.withPlatformContext(req, expected, (context: PlatformReadContext) => {
          const roles = context.principal.roles;
          if (!roles.some((role) => app.auth?.roles?.[role]?.supportAudit === true)) return denyTenant();
          const access = resolveAppAccess(app, ownership.schema, roles);
          return {
            fields: [...access.readable].map((id) => ({
              id,
              read: [...(access.fields?.get(id)?.read ?? [])],
              all: access.fields?.get(id) === undefined,
            })),
          };
        });
        const { rows, emails } = await support.readAudit(req);
        assertActive();
        if (req.aborted || res.destroyed) return denyTenant();
        const readable: SupportLogFields = new Map(
          viewer.value.fields.map((field) => [field.id, field.all ? undefined : new Set(field.read)]),
        );
        const label = app.auth?.tenancy?.platform?.label ?? 'Platform';
        const body: SupportAuditReply = {
          sessions: projectSupportAudit(rows, label, readable, (accountId) => emails[accountId] ?? null),
          more: rows.more,
        };
        return send(req, res, 200, body, ownerHeaders(viewer.context));
      }
      if (path === RECORD_LINKS_PATH || path === RECORD_LINKS_REVOKE_PATH) {
        /* A record's live links and their revoke: a member's, in their own tenant, never the platform realm's or a
           support operator's. Each runs in the writer's transaction under the member's own grant (tenantLinkRevoke.ts);
           the revoke is noted in the record's history as the verified session's account, as a Save is. */
        if (platform || onSupport) return denyTenant();
        const target = { table: input.table, key: input.key } as RecordLinksRequest;
        try {
          if (path === RECORD_LINKS_PATH) {
            const result = await contexts.countLinks(req, selectors, expected, target);
            return send(req, res, 200, result.value, ownerHeaders(result.context));
          }
          const session = await verified(req);
          const name = session ? nameOf(req) : undefined;
          const result = await attributeWrites(
            { via: 'app', ...(session ? { actor: session.identity.who, ...(name ? { name } : {}) } : {}) },
            () => contexts.revokeLinks(req, selectors, expected, target),
          );
          return send(req, res, 200, result.value, ownerHeaders(result.context));
        } catch (error) {
          /* Refused before anything ran — no grant to write it, no links declared, a record out of reach — is the
             single App's 403, not a denial of the context: the page keeps its lease. Anything else, a lease to renew
             included, is answered as every request's is, below. */
          if (
            error instanceof TenantWriteFailure &&
            error.outcome === 'not_applied' &&
            !tenantLeaseFailureCode(error) &&
            !lostContext(error, path) &&
            !tenantSupportRefused(error) &&
            !databaseUnanswered(error)
          ) {
            reportRefusal(req, 403, 'forbidden', 'Access to this resource is denied.', error);
            return send(req, res, 403, { error: 'Access to this resource is denied.', code: 'forbidden' });
          }
          if (error instanceof TenantWriteFailure && error.outcome === 'unknown') {
            const message = 'The change could not be confirmed. Refresh and reconcile before trying again.';
            reportRefusal(req, 503, 'write_unconfirmed', message, error);
            return send(req, res, 503, { error: message, code: 'write_unconfirmed', outcome: 'unknown' });
          }
          throw error;
        }
      }
      if (reads.has(path) || path === TENANT_EXPORT_PATH || path === '/api/schema' || metadataGets.has(path) || metadataPosts.has(path)) {
        // One read path for either realm's lease: the platform realm's context
        // presents its own commands and no edits, and reads across tenants.
        const within = <T>(run: (context: ReadContext) => Promise<T>) =>
          platform
            ? contexts.withPlatformContext(req, expected, (context: PlatformReadContext) => run(context))
            : onSupport
              ? contexts.withSupportContext(req, selectors, expected, (context: SupportReadContext) => run(context))
              : contexts.withContext(req, selectors, expected, (context: TenantReadContext) => run(context));
        /* Who `me` is on this lease (appMe.ts lookupTenantPerson), asked on
           every request that compares with it and never kept: the admitted
           membership's account, in the lease's own realm, read through its
           own reader. A tenant's people are its own rows (a tenant-owned
           table), the platform realm's its own — its staff, where
           auth.tenancy.platform.me names them; a people table of
           the other realm, or a shared one, holds nobody's row here, and a
           support operator is never one of a dealer's people. */
        /* A bounded request's session, asked before its context opens (withBoundedReads) and read here inside it:
           asked between its reads, a session store slow to answer held the request's snapshot open, and a
           connection of the pool with it. The context asks the session again after its snapshot ends, and that
           check decides; this one only says who the reader is. */
        let sessionAsked: { readonly value: VerifiedSessionInstance | null } | undefined;
        const metadataMemo: {
          brandingLocaleAsked?: Promise<string | undefined>;
          tenantWordsOnce?: Promise<Awaited<ReturnType<typeof readTenantMessages>>>;
        } = {};
        const sessionOf = async () => (sessionAsked ? sessionAsked.value : verified(req));
        /* This member's stored picks in their tenant's own lease (tenantPreferences.ts); a platform or support lease holds none. */
        const storedFor = (context: ReadContext) => (picks ? picks.storedFor(context.principal, !platform && !onSupport) : {});
        const personCache = new WeakMap<ReadContext, Promise<Awaited<ReturnType<typeof withChosen>>>>();
        const tenantPerson = (context: ReadContext, schema: ReturnType<typeof tenantServedSchema>) => {
          const cached = personCache.get(context);
          if (cached) return cached;
          const work = (async () => {
            const session = await sessionOf();
            const staff = platform ? app.auth?.tenancy?.platform?.me : undefined;
            const people = staff ? { ...app, auth: { ...app.auth!, me: staff } } : app;
            const owned = people.auth?.me ? ownership.ownership[people.auth.me.from]?.kind : undefined;
            const account = (context.principal as { accountId?: unknown }).accountId;
            const own = !onSupport && owned === (platform ? 'platform' : 'tenant') && typeof account === 'string';
            const [person, chosen] = await Promise.all([
              lookupTenantPerson(
                people,
                schema,
                session?.identity.who ?? null,
                own ? (account as string) : undefined,
                readAdapter(context),
                platform ? undefined : context.tenant,
              ),
              (async () => chosenFor(app, schema, readAdapter(context), req, await storedFor(context)))(),
            ]);
            return withChosen(person, chosen);
          })();
          personCache.set(context, work);
          return work;
        };
        if (path === TENANT_EXPORT_PATH) {
          const readerEmail = computedSaysMe ? ((await sessionOf())?.identity.who ?? null) : null;
          return tenantExport<ReadContext>({
            req,
            res,
            body: input,
            app,
            now,
            within: (exporting) =>
              platform
                ? contexts.withPlatformContext(req, expected, (context: PlatformReadContext, lease) => exporting(context, lease))
                : contexts.withContext(req, selectors, expected, (context: TenantReadContext, lease) => exporting(context, lease)),
            schemaOf: (context) => tenantServedSchema(context, app, appNow(), readerEmail),
            reader: readAdapter,
            person: tenantPerson,
            settled: assertActive,
          });
        }
        /* The App and its pages as this context is offered them (tenantProjection.ts): what `/api/app` and `/api/pages`
           answer from, and what the page's boot plans its room from. */
        const { projected, variantOf } = platform ? platformRealmProjection : tenantRealmProjection;
        const topPath = path;
        /* A batch of the page's own reads (`POST /api/boot` with `reads`) every one of which is a bounded read
           (BOUNDED_READS) is answered as each would be alone, bounded: the one snapshot of the batch and its release
           fence in the message that ends it, where it took the unbounded path — a fence snapshot of its own — after
           the reads. The reads in it do not name a last wave: whichever asked last is not known to the rest. */
        const boundedBatch =
          path === TENANT_BOOT_PATH &&
          (platform || !search) &&
          input.reads !== undefined &&
          (tenantBatchRequest(input)?.every((read) => BOUNDED_READS.has(read.path.split('?')[0]!)) ?? false);
        const boundedPageBoot = isBoundedPageBoot({
          isBootPath: path === TENANT_BOOT_PATH,
          onSupport,
          platform,
          hasSearch: Boolean(search),
          hasBatchReads: input.reads !== undefined,
          hasChoose: Boolean(app.choose),
          hasBranding: Boolean(tenantBranding) || app.ui.branding !== undefined,
          hasAssistantSwitch: Boolean(assistantSwitch),
          hasPicks: Boolean(picks),
          loaderCount: tenantBootRequest(input, app.id)?.loaders?.length ?? 0,
        });
        const boundedBoot = boundedBatch || boundedPageBoot;
        /* What a finished answer here may be kept under (tenantKeptAnswers.ts), and the catalog with it: the copy this
           reader is served, so the day and the reader a computed column says are in it. A member's bounded request
           alone, and whole: one read, one batch of them, or one composed record. A page's boot is answered from many
           sources beside its rows, and its reads keep to the one snapshot they share. */
        const keptUnder = (context: ReadContext, schema: DatabaseSchema): AnswerScope | undefined => {
          if (!bounded || platform || onSupport) return undefined;
          const scope = tenantAnswerScopeOf(context);
          // And whether it says which tables it read, which a page following changes asks of it.
          return scope && { owners: [...scope.owners, schema], said: [...scope.said, liveSyncOn() ? 'live' : ''] };
        };
        const keptAsked = (context: ReadContext) => ({
          path: topPath,
          body: input,
          now: () => zonedNow(appZone(app.ui, context.zone), appNow()),
          held: captureTenantData,
        });
        /* One read on this context, as its own request is answered: the
           metadata posts and the resource reads. A composed record page asks
           each of its parts through this, under the one context it holds. */
        const route = async (
          context: ReadContext,
          schema: ReturnType<typeof tenantServedSchema>,
          path: string,
          input: Record<string, unknown>,
          /* A read asked inside another (the page's boot): its own query string, and where the tables it answered
             from are told, where its own request's reply would have said them. */
          asked: {
            query?: URLSearchParams;
            told?: ReadsTold;
            onChecks?: (checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>) => void;
          } = {},
        ): Promise<{ status: number; body: unknown; headers?: Record<string, string>; raw?: string; contentType?: string }> => {
          if (path === '/api/schema') return { status: 200, body: schema };
          if (metadataGets.has(path) || metadataPosts.has(path)) {
            const record = path === '/api/pages/compose' && topPath === path ? keptUnder(context, schema) : undefined;
            return answerTenantMetadataRoute({
              app,
              pages,
              ownership,
              enrollment,
              historyStore,
              loaders,
              components,
              picks,
              savedViews,
              tenantBranding,
              tenantDomains,
              domainsRoute,
              readsRoute,
              teamRoute,
              integrationSettings,
              tokens,
              support,
              assistantSwitch,
              recentSignIn,
              nameOf,
              appNow,
              verified,
              req,
              res,
              url,
              platform,
              onSupport,
              entering,
              bounded,
              boundedBoot,
              topPath,
              keptRecord:
                record &&
                (async (planned, work) =>
                  // The App and pages as this reader is offered them: the words, the roles' actions, the look.
                  (await keptAnswer(
                    { ...record, owners: [...record.owners, planned] },
                    { ...keptAsked(context), res, headers: [READS_HEADER] },
                    work,
                  ))!),
              projected,
              variantOf,
              sessionOf,
              storedFor,
              memo: metadataMemo,
              ask: (part, given) => route(context, schema, part, given, { told: asked.told }),
              context,
              schema,
              path,
              input,
              asked,
            });
          }
          if (path === FILE_READ_PATH) {
            /* A member reads its own tenant's objects; the platform realm, any tenant's of this App, as it reads their rows. */
            const tenantId = (context.principal as { tenantId?: unknown }).tenantId;
            if (!platform && typeof tenantId !== 'string') return denyTenant();
            return tenantFileRead(
              app,
              readAdapter(context),
              schema,
              input,
              platform ? { app: app.id, anyTenant: true } : { app: app.id, tenant: tenantId as string },
              platform ? undefined : { context, person: async () => (await tenantPerson(context, schema)).person?.key ?? null },
            );
          }
          /* A list's text filter on a searched field is asked of the engine
             within this context's tenant, then read here as any row is. The
             platform realm, which spans tenants, filters on the database. */
          const tenantId = (context.principal as { tenantId?: unknown }).tenantId;
          const reader =
            search && !platform && typeof tenantId === 'string'
              ? search.reader(readAdapter(context), schema, tenantId)
              : readAdapter(context);
          /* A list, a count, a breakdown may read a replica of the tenant's
             database, under the same membership and row scope (tenantReadSource.ts). */
          /* And each says which tables it answered from, as an App's own reads do (live/liveReads.ts): a member's
             page asks it again only when one of them changes, where without it every change asked every list,
             count and breakdown on the page. Only a member follows changes (the live route below). */
          /* Told from the kept catalog, not this request's copy of it: an App whose computed columns say `now` is
             served a new copy on every request (tenantServedSchema.ts bound), which differs from the kept one only in
             those columns' folded constants, and so names the same tables; the tables a read answers from are kept by
             the catalog (liveReads.ts), and over a new copy every time they were walked afresh for every read (a
             field report: a fifth of a tenant enter's CPU). */
          const told =
            liveSyncOn() && app.live && !platform && !onSupport ? trackingReads(reader, servedBaseOf(schema), asked.told ?? res) : reader;
          const dispatch = () =>
            dispatchResourceReadHttp(path as ResourceHttpPath, input, told, schema, {
              app: APP_READS,
              now: () => zonedNow(appZone(app.ui, context.zone), appNow()),
              weekStart: localeWeekStart(app.ui.locale),
              // Who is asking is theirs alone: an answer that asked is kept for nobody.
              me: () => {
                sayUnkept();
                return tenantPerson(context, schema);
              },
              lastWave: bounded && !boundedBoot && topPath !== '/api/pages/compose' ? context.lastWave : undefined,
              ...(bounded || topPath === TENANT_BOOT_PATH ? { concurrency: BREAKDOWN_BATCH } : {}),
            });
          const kept = topPath === path && BOUNDED_READS.has(path) ? keptUnder(context, schema) : undefined;
          const answer = () => keptAnswer(kept, { ...keptAsked(context), res, headers: [READS_HEADER] }, dispatch);
          const result = await (hasReplicas() && toleratesLag(path, input) ? lagTolerantReads(answer) : answer());
          if (!result) return denyTenant();
          return result;
        };
        if (path === '/api/pages/compose' && !composeInputValid(input)) return invalid();
        /* A free-form page's read (x-mistri-page) is held to the page's declared reads, as in a single-database
           App (http/appData.ts): the roles are the lease's own, the tables those of the catalog this reader sees. */
        const pageRefusal = (context: ReadContext, schema: DatabaseSchema, at: string, body: Record<string, unknown>) =>
          req.headers[PAGE_HEADER] === undefined
            ? undefined
            : pageManifestRefusal({
                app: appSurfaceForRealm(app, pages, platform ? 'platform' : 'tenant').app,
                roles: context.principal.roles,
                header: req.headers[PAGE_HEADER],
                path: at,
                body,
                schema,
              });
        /* Bounded reads run on one snapshot whose end carries the release fence (`withBoundedReads`), across tenant,
           platform and support leases, except where a search engine filters rows outside the database. */
        const bounded = boundedBoot || (!onSupport && path === '/api/inbox') || ((platform || !search) && isBoundedReadPath(path));
        /* A computed column that says `me` is this reader's: their session is
           asked only where one does, since asking it costs a store read; and for a bounded request, before its
           snapshot opens (sessionOf). */
        const session = bounded || computedSaysMe ? await verified(req) : null;
        if (bounded) sessionAsked = { value: session };
        const readerEmail = computedSaysMe ? (session?.identity.who ?? null) : null;
        /* A composed record page without its `checks`, and with which of its verbs the record offers: advice,
           asked as its own request asks it (the command's footprint, in one read snapshot), once the page's
           reads are in. A refusal leaves them to the page. */
        const askVerbs = (checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>) => {
          const asked = { checks };
          return (
            platform
              ? contexts.availabilityPlatform(req, expected, asked, { signal: controller.signal })
              : contexts.availability(req, selectors, expected, asked, { signal: controller.signal })
          )
            .then((verbs) => ({ path: '/api/commands/availability', body: asked, status: 200, reply: verbs.value }))
            .catch(() => undefined);
        };
        const withVerbs = (value: unknown, started?: Promise<unknown>) => mergeComposeVerbs(value, askVerbs, started);
        if (path === TENANT_BOOT_PATH) {
          /* The page's first reads in one (shared/tenantBoot.ts), on the one context this request holds: the
             runtime, the App, its pages and its schema, each as its own request is answered, and then the room
             the address opens, planned as an ordinary App's first page plans it (http/firstPaintRooms.ts) and
             each read asked through the route its own request reaches. Each answer is keyed by that request as
             the tenant transport sends it, and only a success is carried: anything else, the page asks itself
             and hears in its own words. Asked with `reads` instead, it is a batch of the page's own reads asked in
             one moment past its first (shared/tenantBoot.ts `tenantBatchRequest`): those, and nothing planned. */
          const batch = input.reads === undefined ? undefined : (tenantBatchRequest(input) ?? invalid());
          const page = batch ? undefined : (tenantBootRequest(input, app.id) ?? invalid());
          const leaseTenant = platform ? PLATFORM_TENANT_ID : selectors[0];
          const keyOf = (method: 'GET' | 'POST', target: string, body?: Record<string, unknown>) =>
            readKey(method, tenantReadAddress(target, app.id, leaseTenant), tenantReadBody(body));
          const following = liveSyncOn() && app.live && !platform;
          const withinBoot = <R>(run: (context: ReadContext) => Promise<R>) =>
            boundedBoot ? withBoundedReads(() => within(run)) : within(run);
          /* A record page's verbs, started the moment its compose has said which they are, beside the rest of the
             boot's snapshot rather than after its end: advice read in a snapshot that keeps its own fence
             (`withVerbs`), three flights that waited on the boot's. They run as this request's own, outside the boot's
             snapshot scope (bound here), on a reader of their own. The boot never waits on them while it holds its
             reader — they are awaited once its snapshot is over — so a pool of one reader runs them after it, as it
             did, a pool of two or more together, and neither can wait on the other. */
          const verbsAhead = new Map<string, Promise<unknown>>();
          const checksAhead = new Map<string, Promise<unknown>>();
          const startChecks = AsyncResource.bind(
            (key: string, checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>) => {
              if (!checks.length || checksAhead.has(key)) return;
              const started = askVerbs(checks);
              started.catch(() => undefined);
              checksAhead.set(key, started);
            },
          );
          const startVerbs = AsyncResource.bind((key: string, composed: unknown) => {
            const verbs = withVerbs(composed, checksAhead.get(key));
            verbs.catch(() => undefined);
            verbsAhead.set(key, verbs);
          });
          /* Every read on one snapshot of the one context, as a composed page's are (tenantReadSource.ts `together`). */
          const reading = withinBoot((context) =>
            together(context, async () => {
              const schema = tenantServedSchema(context, app, appNow(), readerEmail);
              const answers: FirstPaintData['reads'] = {};
              const itemAnswers: FirstPaintData['items'] = {};
              const one = (target: string, body: Record<string, unknown> | undefined, kind?: string) =>
                timedPart(
                  `read.${new URL(target, 'http://mistri.invalid').pathname.replace(/^\/api\//, '').replace(/[^a-z0-9-]+/gi, '.')}`,
                  () => answerOne(target, body, kind),
                );
              const answerOne = async (target: string, body: Record<string, unknown> | undefined, kind?: string) => {
                const address = new URL(target, 'http://mistri.invalid');
                const at = address.pathname;
                const given = tenantReadBody(body) ?? {};
                const query = new URLSearchParams(address.search);
                query.delete('app');
                const getting = at === '/api/schema' || metadataGets.has(at);
                if (
                  at === TENANT_BOOT_PATH ||
                  !(getting || reads.has(at) || metadataPosts.has(at)) ||
                  getting !== (body === undefined) ||
                  [...query.keys()].some((key) => at !== '/api/pages/suggested' || key !== 'table') ||
                  (at === '/api/pages/suggested' && query.getAll('table').length !== 1) ||
                  (at === '/api/pages/compose' && !composeInputValid(given))
                )
                  return undefined;
                try {
                  if (!getting) tenantRecord(given, fields[at]);
                } catch {
                  return undefined;
                }
                if (pageRefusal(context, schema, at, given)) return undefined;
                const told = new ReadsTold();
                const onChecks =
                  at === '/api/pages/compose'
                    ? (checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>) =>
                        startChecks(keyOf('POST', target, body), checks)
                    : undefined;
                try {
                  const reply = await withReadKind(at, kind, () => route(context, schema, at, given, { query, told, onChecks }));
                  return carriable(reply) ? { body: reply.body, reads: following ? told.value : undefined } : undefined;
                } catch (error) {
                  if (error instanceof TenantRequestFault || error instanceof HttpError) return undefined;
                  throw error;
                }
              };
              const carry = (key: string, answer: { body: unknown; reads?: string } | undefined) => {
                if (answer) answers[key] = { body: answer.body, ...(answer.reads === undefined ? {} : { reads: answer.reads }) };
                if (answer && key.startsWith('POST /api/pages/compose?')) startVerbs(key, answer.body);
                return answer?.body;
              };
              /* Each read asked once, however many plans name it: the room is planned twice below. */
              const asking = new Map<string, Promise<unknown>>();
              let multiWaveRoom = false;
              const ask = (method: 'GET' | 'POST', target: string, body?: Record<string, unknown>, kind?: string) => {
                if (method === 'POST' && !isSingleWaveBootRead(target, body, schema)) multiWaveRoom = true;
                const key = keyOf(method, target, body);
                let answer = asking.get(key);
                if (!answer) asking.set(key, (answer = one(target, body, kind).then((read) => carry(key, read))));
                return answer;
              };
              if (batch) {
                const answered = async () => {
                  if (batch.every((read) => read.method === 'POST' && isSingleWaveBootRead(read.path, read.body, schema)))
                    context.lastWave?.();
                  await Promise.all(batch.map((read) => ask(read.method, read.path, read.body, read.read)));
                  // One left out is the page's to ask itself, and to hear why.
                  if (Object.keys(answers).length < asking.size) sayUnkept();
                  return { status: 200, body: { reads: answers, items: itemAnswers } };
                };
                /* Whole, never read by read: what it carries is one state (`together`), and a kept answer beside one
                   just read could be two. */
                const kept = boundedBatch ? keptUnder(context, schema) : undefined;
                return (await keptAnswer(kept, { ...keptAsked(context), res, headers: [] }, answered))!.body;
              }
              const plannedRoom = bootRoom(ask, one, (kind, key, body) => {
                itemAnswers[itemKey(kind, app.id, key)] = { body };
              });
              const askRoom = (payload: AppPayloadApp, pages: RoomInput['pages']) => {
                const room = { app: app.id, path: page!.path, search: page!.search, payload, schema, pages, me: {}, visitor: false };
                return Promise.all([
                  plannedRoom(room),
                  ...(app.choose ? [] : pageLoads(room, page!.loaders).map((load) => ask(load.method, load.target, load.body))),
                ]);
              };
              let early: Promise<unknown> = Promise.resolve();
              let earlyPlanned = false;
              try {
                const projection = projected(
                  context,
                  schema,
                  resolveLocale({
                    person: context.locale ?? pickedLocale(app, req, signedInLocales(app)),
                    tenant: undefined,
                    app: app.ui.locale,
                  }),
                  undefined,
                );
                if (projection.app) {
                  earlyPlanned = true;
                  early = askRoom(projection.app as unknown as AppPayloadApp, { pages: projection.pages as RoomInput['pages']['pages'] });
                }
              } catch {
                /* Planned once, from the payload. */
              }
              void early.catch(() => {});
              const metadataAsks = Promise.all([
                ask('GET', '/api/runtime'),
                ask('GET', '/api/app'),
                ask('GET', '/api/pages'),
                ask('GET', '/api/schema'),
                ask('GET', '/api/filters'),
              ]);
              const staticBoot =
                earlyPlanned &&
                !multiWaveRoom &&
                !tenantBranding &&
                app.ui.branding === undefined &&
                !picks &&
                !app.choose &&
                !page!.loaders?.length &&
                !search;
              if (staticBoot) context.lastWave?.();
              const [, payload, pageList] = await metadataAsks;
              const appPayload = (payload as { app?: AppPayloadApp } | undefined)?.app;
              await Promise.all([
                !staticBoot && appPayload && pageList ? askRoom(appPayload, pageList as RoomInput['pages']) : undefined,
                early,
              ]);
              return { reads: answers, items: itemAnswers };
            }),
          );
          const settleAhead = () => Promise.allSettled([...verbsAhead.values(), ...checksAhead.values()]);
          const booted = entering
            ? await reading.catch(() => undefined)
            : await reading.catch(async (error: unknown) => {
                await settleAhead();
                throw error;
              });
          if (!booted) {
            await settleAhead();
            /* A re-entry whose boot is refused is refused whole, and its context let go again: its lease was taken
               back on the boot's say-so alone, and the page enters afresh, through discovery, and hears why there. */
            if ('reentered' in entering!.found) {
              await letGoOf(req, contexts, entering!.lease);
              return denyTenant();
            }
            assertActive();
            if (req.aborted || res.destroyed) return denyTenant();
            return send(
              req,
              res,
              200,
              { ...entering!.found, ...(entering!.whoami ? { whoami: entering!.whoami } : {}), entered: { context: entering!.lease } },
              ownerHeaders(entering!.lease),
            );
          }
          /* A record page's verbs, as its own compose request would have carried them. */
          const carried = Object.fromEntries(
            await Promise.all(
              Object.entries(booted.value.reads).map(async ([key, read]) =>
                key.startsWith('POST /api/pages/compose?')
                  ? [key, { ...read, body: await (verbsAhead.get(key) ?? withVerbs(read.body)) }]
                  : [key, read],
              ),
            ),
          ) as FirstPaintData['reads'];
          assertActive();
          if (req.aborted || res.destroyed) return denyTenant();
          const boot = { reads: carried, items: booted.value.items };
          if (entering)
            return send(
              req,
              res,
              200,
              { ...entering.found, ...(entering.whoami ? { whoami: entering.whoami } : {}), entered: { context: booted.context, boot } },
              ownerHeaders(booted.context),
            );
          return sendWithEtag(req, res, 200, boot, ownerHeaders(booted.context));
        }
        let composeVerbs: Promise<unknown> | undefined;
        const onChecks =
          path === '/api/pages/compose'
            ? AsyncResource.bind((checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>) => {
                if (checks.length) composeVerbs = askVerbs(checks);
              })
            : undefined;
        const answer = () =>
          within(async (context) => {
            const schema = tenantServedSchema(context, app, appNow(), readerEmail);
            return pageRefusal(context, schema, path, input) ?? route(context, schema, path, input, { onChecks });
          });
        const result = await (bounded ? withBoundedReads(answer) : answer()).catch(async (error: unknown) => {
          await composeVerbs;
          throw error;
        });
        const value = path === '/api/pages/compose' ? await withVerbs(result.value.body, composeVerbs) : result.value.body;
        const failure =
          result.value.status >= 400 ||
          (value &&
            typeof value === 'object' &&
            ('error' in value || ('errors' in value && Array.isArray(value.errors) && value.errors.length > 0)));
        // The read is ledgered here: after the body exists, and before a byte of
        // it is released. The entry commits in its own short writer transaction,
        // and this await is what makes the ledger a precondition of the answer
        // rather than a note taken alongside it — if the commit fails, the throw
        // reaches the handler below and the operator is told the read was
        // refused. A read that cannot be ledgered is refused, never truncated.
        if (onSupport && !failure) {
          // The ledger's own failure is not repeated to the caller: it is the
          // owner's, and may name its store. What the operator is told is that
          // the read was refused, with the one public code.
          try {
            await support!.ledgerRead(req, {
              tenantId: result.context.tenantId,
              supportId: result.context.supportId!,
              detail: { path, ...(suggested ? { table: url.searchParams.get('table')! } : {}) },
            });
          } catch {
            throw new TenantSupportUnledgered();
          }
          assertActive();
          if (req.aborted || res.destroyed) return denyTenant();
        }
        if (!failure && result.value.status === 200 && (path === '/api/app' || path === '/api/pages' || path === '/api/schema')) {
          return sendWithEtag(req, res, 200, value, ownerHeaders(result.context));
        }
        const rawReply = result.value as { raw?: string; contentType?: string; headers?: Record<string, string> };
        if (!failure && typeof rawReply.raw === 'string') {
          res.writeHead(result.value.status, {
            'content-type': rawReply.contentType ?? 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            ...ownerHeaders(result.context),
            ...(rawReply.headers ?? {}),
          });
          res.end(rawReply.raw);
          return;
        }
        return send(req, res, result.value.status, value, failure ? (rawReply.headers ?? {}) : ownerHeaders(result.context));
      }
      return handleTenantWriteRoute({
        req,
        res,
        path,
        input,
        platform,
        selectors,
        expected,
        signal: controller.signal,
        app,
        pages,
        ownership,
        contexts,
        tenantImport,
        verified,
        nameOf,
        appNow,
        uploadStamps,
        uploadsMeOwned,
        quotaPolicy,
        usedStorageBytes,
        renderLinks,
        onCompletedWrite: () => {
          completedWrite = true;
        },
        onWrittenTable: (table) => {
          writtenTable = table;
        },
      });
    };
    /* One instant for the request: every catalog it is served and every statement it writes says the same `now`
       (tenantServedSchema.ts servedInstant). A request that lasts — the live stream, an import — gives each read and
       write inside it an instant of its own (above). */
    /* The door this request came in by, for an audited resource's read (readAudit.ts). The authenticated host
       names it before dispatching here, and the assistant's own requests keep its `assistant`; a data server
       reached directly names it from the address. */
    /* Run inside an async boundary so a synchronous refusal in appNow() (e.g. clock step backward)
       rejects into handleTenantHttpError and the finally cleanup instead of leaking an accepted request. */
    const run = async () => {
      const instant = () => withRequestInstant(appNow(), work);
      return currentReadRoute() === undefined
        ? await withReadRoute(readRouteOf((req.url ?? '/').split('?')[0], req.headers), instant)
        : await instant();
    };
    void run()
      .catch((error) => handleTenantHttpError({ req, res, path, app, ownership, completedWrite, writtenTable }, error))
      .catch(() => {
        if (!res.destroyed) res.destroy();
      })
      .finally(() => {
        arrival?.();
        req.off('aborted', abort);
        res.off('close', abort);
        if (!liveStreams.has(res)) expectedAccounts.delete(req);
        requests.finish(req);
      });
  });
  // The probes and the dev observer's address, and a span per request, as the App server has (http/server.ts).
  platformRequests(server, (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    return probe(req, res, path) || observerRoute(req, res, new URL(req.url ?? '/', 'http://localhost'));
  });
  /* Outermost, so a request's timing covers every listener above (serverTiming.ts); nothing when off. */
  timeRequests(server);
  applyServerTimeouts(server);
  const retire = tenantRetirement(
    [contexts.retire, requests.drain(server, { endStreams: () => endLiveStreams(liveStreams, 'stopping') })],
    [enrollment.retire],
  );
  return Object.freeze({
    server,
    /**
     * A command's proposal for review, kept for the assistant on a tenant App's host (tenantAssistant.ts). Built here,
     * by the host, never from a client's body: no route takes a `propose` step (tenantDraftHttp.ts proposalRequest
     * builds a client's). `req` is the host's request on the recovered lease, read as a command request's is (the
     * same selectors and assertion); the lease is admitted again on the way in, the member's grant and row policy
     * decide the proposal (commands/proposals.ts createProposal), as they would decide the member's own run.
     */
    async propose(req: IncomingMessage, draft: ProposalDraft, signal: AbortSignal): Promise<CommandProposalRow> {
      assertActive();
      const url = new URL(req.url ?? '', 'http://localhost');
      if (
        [...url.searchParams.keys()].some((key) => key !== 'app' && key !== 'tenant') ||
        url.searchParams.getAll('app').length !== 1 ||
        url.searchParams.get('app') !== app.id ||
        url.searchParams.getAll('tenant').length !== 1
      )
        return denyTenant();
      for (const name of Object.values(headers)) tenantHttpHeader(req, name);
      expectedAccounts.set(req, tenantHttpHeader(req, headers.account));
      try {
        const selectors = tenantSelectors(url, true);
        const expected = leaseAssertion(req);
        if (ownerHeadersRefused(req, app.id) || !expected) return denyTenant();
        const proposed = await contexts.proposals(req, selectors, expected, { step: 'propose', draft }, { signal });
        return proposed.value as CommandProposalRow;
      } finally {
        expectedAccounts.delete(req);
      }
    },
    retire(): Promise<void> {
      retired = true;
      closeRecordBranding(enrollment);
      const closeComments = managedComments?.close().catch(() => {}) ?? Promise.resolve();
      return retire().finally(() => closeComments);
    },
  });
}
