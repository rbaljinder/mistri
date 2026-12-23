/**
 * Every request the public HTTP server answers, as one ordered dispatcher.
 * `createApp` (server.ts) wires it. `handle` is the door (`door`: the closed
 * App, the gate in gate.ts, the context every route reads), then two tables
 * of routes tried in order: OPEN_ROUTES, which read no App rows as the
 * person asking (the crawler's reads, the public landing, accounts, the
 * assistant, the embed boot, public forms), and ROUTES, inside the row
 * policy's context where the deployment has one — scopedWrites,
 * operationsRoutes, commandRoutes, connectionRoutes, importRoutes, then a
 * POST resolves its source from its body (`postRoute`) and goes to
 * `handlePost` (authoringRoutes, the resource reads, dataWriteRoutes) as a
 * PostContext, while a page is the shell and a GET goes to readRoutes. The
 * row-policy wrapper (`underPolicy`) stays here whole: it is the one piece
 * that sees the reply before the client does.
 */
import { PageReadUnavailable } from '@mistriwork/engine/shared/pageReadUnavailable.js';
import { renderHtmlPage, sendHtmlPage, sendPageUnavailable, serveClient, type ShellTitle } from '@mistriwork/engine/server/clientHttp.js';
import { CLIENT_FILES } from '../clientFiles.js';
import {
  anonymousLoopback,
  anonymousRequest,
  appGeneration,
  canonicalCacheSearch,
  loopback,
  publicComponentIdsFor,
  readStaticBootCache,
  resolveSingleConnectionId,
  shareCardRoute,
  shellEgressFor,
  socialHead,
  ssrLoopback,
  webhookLoopback,
  writeStaticBootCache,
} from './handlerLoopback.js';
import { AppValidationDenied } from '../app/appValidationDenied.js';
import { appError, namedRequired } from '../app/appErrors.js';
import { lookHeadFor } from '@mistriwork/engine/server/clientSurface.js';
import { fontRoute } from './fontRoutes.js';
import { brandRoute } from './brandRoutes.js';
import { pwaRoute } from './pwaRoutes.js';
import { pwaUrls } from '../app/appPwa.js';
import { pageAssetHref, uiKitHref } from '../app/appComponents.js';
import { publicHead } from './publicHead.js';
import { hasLocaleCookie, hasSessionCookie, publicPageCacheFor, resolvePublicCachePlan } from './publicPageCache.js';
import { cacheWindowSeconds } from '../../shared/appPublicCache.js';
import { personAddress } from './personAddress.js';
import { matchedRedirect, rewrittenTo } from '../../shared/appRedirects.js';
let customRouteDispatchMod: Promise<typeof import('./customRouteDispatch.js')> | undefined;
let settledCustomRouteDispatch: typeof import('./customRouteDispatch.js') | undefined;
const loadCustomRouteDispatch = () =>
  (customRouteDispatchMod ??= import('./customRouteDispatch.js').then((mod) => {
    settledCustomRouteDispatch = mod;
    return mod;
  }));
const SHARE_CARD_PATH = '/api/og';
import { publicPane, publicPaneStream, undrawnOnFailedRead } from '../publicRender.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { firstPaint, firstPaintBlock } from '@mistriwork/engine/server/http/firstPaint.js';
import { APP_PAINT_ROOMS, placedPublicFormPage } from './firstPaintRooms.js';
import { FIRST_PAINT_ELEMENT } from '@mistriwork/engine/shared/firstPaint.js';
import { EMBED_BOOT_PATH } from '../../shared/embedProtocol.js';
import { embedBootRoute } from '../embed/boot.js';
import { embedDoorFor } from '../embed/crossOrigin.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Registry } from '@mistriwork/engine/server/connections.js';
import { Refusal, TransactionOutcomeUnknown, WriteConflict } from '@mistriwork/engine/adapters/adapter.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import { isRowPolicyApp, isTenantApp, type AppDef } from '../../shared/app.js';
import { resolveHome, type HomePrincipal } from '../../shared/appHome.js';
import type { AppHost } from '../app/apps.js';
import { askedLocale, catalogLocales, requestLocale } from '../app/readerLocale.js';
import type { ConfigLayout } from '@mistriwork/engine/shared/recordview.js';
import { accountOf } from '../app/appStamps.js';
import { attributeWrites } from '@mistriwork/engine/adapters/writeAttribution.js';
import { referencedBeneath } from '@mistriwork/engine/adapters/scoped/scopedTransaction.js';
import { AppAccessDenied } from '@mistriwork/engine/server/columnGrants.js';
import type { HttpAppPolicy } from '../policy/appPolicyHttp.js';
import { httpRowPolicyAllows } from '../policy/appPolicyHttpHelpers.js';
import type { AppPolicyContext } from '../policy/appPolicyContext.js';
import { withPersonPolicy } from './personPolicy.js';
import { writeFailureOutcome, writeRefusalStatus } from '@mistriwork/engine/server/constraints.js';
import { PathError, type ViewDef } from '@mistriwork/engine/shared/view.js';
import type { SavedQuery } from '@mistriwork/engine/shared/sqlsaved.js';
import type { RequestDiagnostics } from '@mistriwork/engine/server/operations/diagnostics.js';
import { businessCommandHttpError, isBusinessCommandPath } from '../commands/businessCommandHttpErrors.js';
import { BusinessCommandExecutionError } from '../commands/commandErrors.js';
import { clientTrusted, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { HttpError, policyResponses, send, sendBusy, sendRowLocked, FILE_UPLOAD_PATH } from '@mistriwork/engine/server/http/reply.js';
import { lockTimedOut } from '@mistriwork/engine/adapters/writeLanes.js';
import { isPoolBusy } from '@mistriwork/engine/adapters/poolMetrics.js';
import { gate } from './gate.js';
import { scopedWriteRoutes, writtenCaption } from './scopedWrites.js';
import { operationsRoutes } from './operationsRoutes.js';
let commandRoutesMod: Promise<typeof import('./commandRoutes.js')> | undefined;
const loadCommandRoutes = () => (commandRoutesMod ??= import('./commandRoutes.js'));
let formRoutesMod: Promise<typeof import('./formRoutes.js')> | undefined;
const loadFormRoutes = () => (formRoutesMod ??= import('./formRoutes.js'));
let pageCommandRoutesMod: Promise<typeof import('./pageCommandRoutes.js')> | undefined;
const loadPageCommandRoutes = () => (pageCommandRoutesMod ??= import('./pageCommandRoutes.js'));
let linkRoutesMod: Promise<typeof import('../links/linkRoutes.js')> | undefined;
const loadLinkRoutes = () => (linkRoutesMod ??= import('../links/linkRoutes.js'));
import {
  addressedApp,
  HEADLESS_SCREEN,
  headlessHeld,
  headlessScreen,
  isSurfaceRefusal,
  namedSurface,
  surfaceBootAsks,
  surfaceCommands,
  surfaceGateRoute,
  surfaceRefusal,
} from './surfaceGate.js';
import { SURFACE_HEADER } from '../../shared/appSurfaces.js';
import { landingRoute, LANDING_PATH } from './landingRoutes.js';
import { seoRoutes } from './sitemap.js';
import { recordBrandingSpec, requestRecordBranding, publicBrandingSurface } from './recordBranding.js';
import { appConnectionRoutes } from './appConnections.js';
import { accountRoutes } from './accountRoutes.js';
import { componentRoutes } from './componentRoutes.js';
import { PAGE_HEADER, pageManifestRefusal } from './pageLoad.js';
import { APP_DATA } from './appData.js';
import { getData, postData } from '@mistriwork/engine/server/http/dataRoutes.js';
import { sessionRoles } from '../../shared/appViewRoles.js';
import { ensureAppRecordHistory } from '../recordHistory.js';

let importRoutesMod: Promise<typeof import('./importRoutes.js')> | undefined;
const loadImportRoutes = () => (importRoutesMod ??= import('./importRoutes.js'));
let assistantRoutesMod: Promise<typeof import('./assistantRoutes.js')> | undefined;
const loadAssistantRoutes = () => (assistantRoutesMod ??= import('./assistantRoutes.js'));
let assistantAutomationsMod: Promise<typeof import('../assistant/assistantAutomations.js')> | undefined;
const loadAssistantAutomations = () =>
  (assistantAutomationsMod ??= import('../assistant/assistantAutomations.js').then((mod) => {
    mod.registerAssistantRecordLoopFactory((ctx) => loopback(handle, ctx, ctx.configPages, undefined, true));
    return mod;
  }));
import { currentReadRoute, readRouteOf, withReadRoute } from '../readAudit.js';
import { ensureAppReadAudit } from '../readAuditStore.js';
import { ensureAppInbox } from '../inbox.js';
import { ensureAppLive } from '../live/liveBinding.js';
import { LIVE_PATH, liveRoute } from '../live/liveRoute.js';
import { LIVE_PRESENCE_PATH, livePresenceRoute } from '../live/livePresenceRoute.js';
import { GLOBAL_SEARCH_PATH, globalSearchRoute } from './globalSearchRoute.js';
import { RECORD_COMMENTS_PATH, recordCommentsRoute } from '../comments/recordCommentsRoute.js';
import { ASSISTANT_KNOWLEDGE_BASE_PATH, handleKnowledgeRequest } from '../assistant/knowledgeHttp.js';
import { knowledgeStoreFor } from '../assistant/assistantStores.js';
import { agentStreamRoute } from './agentStreamRoute.js';
import { readFreshness } from '@mistriwork/engine/server/http/readRouting.js';
import { hasReplicas, readsAs } from '@mistriwork/engine/adapters/replicas.js';
import { noteAuthorRequest, reportRefusal } from '@mistriwork/engine/server/http/refusalReport.js';
import { administersAccounts } from '../../shared/accountAdministration.js';
import { isFrozenRefusal, recordRefusalCause, refusalCause, refusalSaid } from '@mistriwork/engine/shared/refusal.js';
import { currentSpan } from '@mistriwork/engine/adapters/telemetry/trace.js';
import { observerHome, observerMounted } from '../observe/mount.js';
import type { GatedContext, RequestContext } from '@mistriwork/engine/server/http/context.js';
import type { CommandHosting, CommandRefusalCode, JobsReadiness } from './appContext.js';
import { route, type Route } from '@mistriwork/engine/server/http/router.js';
import { mountJson, NO_MOUNT, outward, type AddressMount } from '@mistriwork/engine/shared/mount.js';

export type { CommandHosting } from './appContext.js';

/** Match decoded inside-App path segments against a free-form page's `path` pattern (`:param`, `*rest`, static, or record suffix). */
function matchPagePattern(pattern: string, segments: readonly string[], hasRecord: boolean): boolean {
  const clean = pattern.replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  const pat = clean.split('/').filter(Boolean);
  if (!pat.length) return false;
  const catchAll = pat[pat.length - 1]!.startsWith('*');
  const hasParam = pat.some((seg) => seg.startsWith(':') || seg.startsWith('*'));
  if (catchAll) {
    const minLen = pat.length >= 2 ? pat.length - 1 : pat.length;
    if (segments.length < minLen) return false;
  } else if (hasRecord && !hasParam) {
    if (segments.length !== pat.length && segments.length !== pat.length + 1) return false;
  } else if (segments.length !== pat.length) {
    return false;
  }
  for (let i = 0; i < pat.length; i++) {
    const expected = pat[i]!;
    if (expected.startsWith('*')) return segments.slice(i).every(Boolean);
    if (expected.startsWith(':')) {
      if (!segments[i]) return false;
      continue;
    }
    if (segments[i] !== expected) return false;
  }
  return true;
}

/** Resolve the compiled JS/CSS assets for a free-form page and its nested layouts matching this path, for `<head>` preloading. */
function pageAssetFor(
  served: Pick<AppDef, 'id' | 'views' | 'home'>,
  components: Parameters<typeof pageAssetHref>[1],
  path: string,
  outwardFn: (inside: string) => string,
  principal: HomePrincipal,
  allowedIds?: ReadonlySet<string>,
  viewKey?: string,
):
  | {
      pageAsset?: { id: string; js: string; css?: string; sharedCss?: readonly string[] };
      layoutAssets?: Array<{ id: string; js: string; css?: string; sharedCss?: readonly string[] }>;
    }
  | undefined {
  if (!components) return undefined;
  let matched: unknown;
  if (viewKey && Object.hasOwn(served.views, viewKey)) {
    const candidate = served.views[viewKey] as { page?: unknown } | undefined;
    if (candidate?.page) matched = candidate;
  }
  if (!matched) {
    const segments = path.split('/').filter(Boolean).slice(1).map(decodeSegment);
    if (!segments.length) {
      const homeKey = served.home?.length ? resolveHome(served, principal) : undefined;
      if (homeKey && Object.hasOwn(served.views, homeKey)) matched = served.views[homeKey];
    } else {
      let bestScore = -1;
      for (const [key, view] of Object.entries(served.views)) {
        const v = view as { path?: string; page?: { recordQuery?: unknown } };
        if (!v?.page) continue;
        const rawPattern = v.path ?? key;
        if (!matchPagePattern(rawPattern, segments, Boolean(v.page.recordQuery))) continue;
        const pat = rawPattern
          .replace(/^\/+|\/+$/g, '')
          .split('/')
          .filter(Boolean);
        const catchAll = pat[pat.length - 1]?.startsWith('*') ? 1 : 0;
        const hasParams = pat.some((seg) => seg.startsWith(':') || seg.startsWith('*')) ? 1 : 0;
        const literals = pat.filter((seg) => !seg.startsWith(':') && !seg.startsWith('*')).length;
        const score = (1 - catchAll) * 10_000 + (1 - hasParams) * 1_000 + literals * 10 + pat.length;
        if (score > bestScore) {
          bestScore = score;
          matched = v;
        }
      }
    }
  }
  const page = (matched as { page?: { public?: true; layouts?: ReadonlyArray<{ id?: string }> } } | undefined)?.page;
  if (allowedIds && page && page.public !== true) return undefined;
  const sections = (matched as { sections?: Array<{ component?: { id?: string } }> } | undefined)?.sections;
  const componentId = sections?.[0]?.component?.id;
  if (!componentId || (allowedIds && !allowedIds.has(componentId))) return undefined;
  const pageAsset = pageAssetHref(served.id, components, componentId, outwardFn);
  const layoutAssets = (page?.layouts ?? [])
    .map((decl) =>
      decl.id && (!allowedIds || allowedIds.has(decl.id)) ? pageAssetHref(served.id, components, decl.id, outwardFn) : undefined,
    )
    .filter((asset): asset is { id: string; js: string; css?: string; sharedCss?: readonly string[] } => asset !== undefined);
  return {
    ...(pageAsset ? { pageAsset } : {}),
    ...(layoutAssets.length ? { layoutAssets } : {}),
  };
}

/**
 * What one server serves, as `createApp` (server.ts) was given it: read on
 * every request and changed by none. A loopback request (firstPaint.ts) is
 * the same server asked again, with the pages its page was drawn from.
 */
export interface Serving {
  readonly registry: Registry;
  readonly views?: ViewDef[];
  /** The file this session read its connections from, and writes them back to. */
  readonly configPath?: string;
  readonly bound?: Bound;
  readonly queries?: SavedQuery[];
  readonly pages?: PageDef[];
  readonly layouts?: ConfigLayout[];
  readonly apps?: AppHost[];
  readonly commands?: CommandHosting;
  readonly policy?: HttpAppPolicy;
  readonly policyUnavailable?: boolean | string;
  readonly diagnostics?: RequestDiagnostics;
  readonly jobs?: JobsReadiness;
  /** Where the Apps are served (shared/mount.ts); the request's `url` is already its inside form. */
  readonly mount?: AddressMount;
}

/** A request past the door: who is asking is settled, the row policy is not yet entered. */
interface Admitted extends GatedContext {
  /** Whether this browser (or token) wrote a moment ago, so its reads go to the primary (replicas.ts). */
  readonly freshness?: ReturnType<typeof readFreshness>;
  /** Who this request's writes are, for the record history (writeAttribution.ts). */
  readonly attribution: Parameters<typeof attributeWrites>[0];
}

const withFreshness = <T>(freshness: ReturnType<typeof readFreshness> | undefined, work: () => T): T =>
  freshness ? readsAs(freshness, work) : work();

/**
 * Every request: the door, then the routes that read no App rows, then the
 * row policy's context (when the deployment has one) around the routes that
 * do. Each table is tried in order and the first route that answers ends it.
 */
export async function handle(req: IncomingMessage, res: ServerResponse, url: URL, serving: Serving): Promise<void> {
  /* The door a reader came in by, for the read audit (readAudit.ts): read off the address, once, where every route
     starts. A loopback (an assistant's tool call, a first paint's reads) keeps the door its request came in by. */
  const work = async () => {
    const admitted = await door(req, res, url, serving);
    if (!admitted) return;
    if (await route(admitted, OPEN_ROUTES)) return;
    return underPolicy(admitted, async (policyContext) => {
      await route<RequestContext>({ ...admitted, policyContext }, ROUTES);
    });
  };
  const needsReadAudit =
    Boolean(serving.policy) ||
    Boolean(serving.apps?.some((host) => host.app.app.resources && Object.values(host.app.app.resources).some((r) => r.audit?.reads)));
  return needsReadAudit && currentReadRoute() === undefined ? withReadRoute(readRouteOf(url.pathname, req.headers), work) : work();
}

/**
 * The door: what refuses a request before any route reads it — an App that
 * is closed until a restart, the gate (gate.ts) — and the context every
 * route reads, built once. `undefined` when it already answered.
 */
async function door(req: IncomingMessage, res: ServerResponse, url: URL, serving: Serving): Promise<Admitted | undefined> {
  const { registry, policy, diagnostics, jobs, commands } = serving;
  const bound = serving.bound ?? { host: '127.0.0.1', port: 4111 };
  const mount = serving.mount ?? NO_MOUNT;
  const policyUnavailable = serving.policyUnavailable ?? false;
  if (serving.apps?.some((host) => isTenantApp(host.app.app))) {
    res.setHeader('cache-control', 'no-store');
    send(res, 503, { error: 'Tenant applications are not enabled in public transports.' });
    return undefined;
  }
  const path = url.pathname;
  /* Whether this browser (or token) wrote a moment ago: if so its reads go
     to the primary, so a save shows in the list it returns to (replicas.ts). */
  const freshness = hasReplicas() ? readFreshness(req, res, mount.base) : undefined;
  const commandRequest = isBusinessCommandPath(path);
  const commandRefusal = (code: CommandRefusalCode) => {
    const failure = businessCommandHttpError(
      new BusinessCommandExecutionError(
        code,
        policy || policyUnavailable || serving.apps?.some((host) => isRowPolicyApp(host.app.app)) ? 'unknown' : 'not_applied',
      ),
      path === '/api/commands/status',
    );
    return send(res, failure.status, failure.body);
  };
  /* A reload changed what an App grants (authorityLock.ts): neither its old
     authority nor the new one is served until the server restarts. */
  const closed = serving.apps?.find((host) => host.unavailable)?.unavailable;
  if (closed && (commandRequest || path.startsWith('/api/'))) {
    res.setHeader('cache-control', 'no-store');
    if (commandRequest) commandRefusal('temporarily_unavailable');
    else send(res, 503, { error: closed });
    return undefined;
  }
  if (
    commandRequest ||
    (path.startsWith('/api/') && (policy || policyUnavailable || serving.apps?.some((host) => isRowPolicyApp(host.app.app))))
  )
    res.setHeader('cache-control', 'no-store');
  // A policy reload applies to the next request, never half of this one.
  const appHosts = serving.apps?.map((host) => ({ ...host, app: { ...host.app } }));
  const configPages = (serving.pages ?? []).slice();

  if (path.startsWith('/api/assistant/webhooks/')) {
    const { assistantWebhookRoute } = await loadAssistantRoutes();
    if (
      await assistantWebhookRoute({
        req,
        res,
        path,
        registry,
        appHosts,
        bound,
        bgLoop: () => webhookLoopback(handle, req, serving, appHosts, configPages),
      })
    ) {
      return undefined;
    }
  }

  const gated = await gate({ req, res, path, bound, appHosts, commandRequest, commandRefusal, mount });
  /* The gate's decision, on the request's span: allowed or refused, and
     whether anyone was signed in. Never who: that stays local, for the dev
     observer's access view. */
  currentSpan()?.event('mistri.auth.decision', {
    'mistri.auth.outcome': gated ? 'allowed' : 'refused',
    ...(gated ? { 'mistri.auth.signed_in': gated.identity.id !== undefined } : { 'http.response.status_code': res.statusCode }),
  });
  if (!gated) return undefined;
  const { identity } = gated;
  currentSpan()?.detail(() => ({ identity: { account: identity.id, who: identity.who, role: identity.role } }));
  // Whether a refusal may tell this reader its cause (refusalReport.ts).
  noteAuthorRequest(
    req,
    bound,
    identity.id !== undefined && administersAccounts(identity.role),
    (appHosts ?? []).map((host) => host.app),
  );
  const appConfigured = Boolean(appHosts?.length);
  return {
    req,
    res,
    url,
    path,
    registry,
    configViews: serving.views ?? [],
    configPath: serving.configPath,
    bound,
    configQueries: serving.queries ?? [],
    configPages,
    configLayouts: serving.layouts ?? [],
    appHosts,
    commands,
    policy,
    policyUnavailable,
    diagnostics,
    jobs,
    commandRequest,
    commandRefusal,
    mount,
    ...gated,
    /* Whether the browser on this listener is the operator — see `clientTrusted`.
       Decided once per request and consulted by every route that takes a
       database address, a file path, or a place to write from the client. */
    trusted: clientTrusted(bound),
    appConfigured,
    freshness,
    /* Who this request's writes are, for the record history: the verified
       session's account (or the operator's proxy header in the Workbench),
       set here for everything below and never read from a body. A public form
       is nobody's, even for a signed-in caller, as its principal is. */
    attribution: {
      actor: appConfigured ? accountOf(identity) : identity.who?.trim() || undefined,
      ...(appConfigured && identity.name?.trim() ? { name: identity.name.trim() } : {}),
      via: appConfigured ? ('app' as const) : ('workbench' as const),
    },
  };
}

const ensuredRuntimeStores = new WeakMap<Registry, WeakSet<object>>();
function alreadyEnsuredStores(registry: Registry, app: object): boolean {
  return ensuredRuntimeStores.get(registry)?.has(app) === true;
}
function markEnsuredStores(registry: Registry, app: object): void {
  let set = ensuredRuntimeStores.get(registry);
  if (!set) {
    set = new WeakSet();
    ensuredRuntimeStores.set(registry, set);
  }
  set.add(app);
}

/** The routes before the row policy: none of them reads an App's rows as the person asking. */
const OPEN_ROUTES: readonly Route<Admitted>[] = [
  /* What a crawler asks first: read as the public principal, whoever asks (sitemap.ts). */
  (ctx) => !ctx.path.startsWith('/api/') && seoRoutes(ctx),
  /* A link preview's picture, the same way (shareCard.ts). */
  async (ctx) => {
    if (ctx.path !== SHARE_CARD_PATH) return false;
    await shareCardRoute(ctx);
    return true;
  },
  // Static landings still need no source. A record-backed landing obtains its
  // public presentation through an explicit authorized owner first.
  async (ctx) => {
    if (ctx.path !== LANDING_PATH) return false;
    const branding = ctx.req.method === 'GET' || ctx.req.method === 'HEAD' ? await requestRecordBranding(ctx, undefined, true) : undefined;
    return landingRoute({ ...ctx, branding });
  },
  /* An administrator's accounts screen reads and writes the auth store alone,
     never the App's rows, so it answers before any source or row policy. */
  (ctx) => ctx.path === '/api/accounts' && accountRoutes(ctx),
  /* Before any route can write: the tables this App's history pages keep
     are bound to their adapters (recordHistory.ts). Once per load. */
  /* And the tables whose writes tell people (inbox.ts), for the same reason. */
  (ctx) => {
    const hosts = ctx.appHosts;
    if (!hosts?.length) return false;
    let allEnsured = true;
    for (let i = 0; i < hosts.length; i++) {
      if (!alreadyEnsuredStores(ctx.registry, hosts[i]!.app.app)) {
        allEnsured = false;
        break;
      }
    }
    if (allEnsured) return false;
    return (async () => {
      for (const host of hosts) {
        if (alreadyEnsuredStores(ctx.registry, host.app.app)) continue;
        await ensureAppRecordHistory(ctx.registry, host);
        await ensureAppInbox(ctx.registry, host);
        await ensureAppReadAudit(ctx.registry, host);
        /* And the databases live sync announces their writes from (live/liveBinding.ts): marked only, nothing opened. */
        ensureAppLive(ctx.registry, host);
        markEnsuredStores(ctx.registry, host.app.app);
      }
      return false;
    })();
  },
  /* The assistant's own routes read no rows: what it reads goes back through
     this dispatcher as this request (the loop), row policy and all. Background
     runs use a detached loopback cancelled only by their own AbortSignal. */
  (ctx) =>
    (ctx.path === '/api/assistant' || ctx.path.startsWith('/api/assistant/')) &&
    loadAssistantRoutes().then(({ assistantRoutes }) =>
      assistantRoutes(
        ctx,
        () => loopback(handle, ctx, ctx.configPages),
        () => loopback(handle, ctx, ctx.configPages, undefined, true),
      ),
    ),
  /* The embed's boot, with its first answers (embed/boot.ts): asked through
     the same loop, as this request, so it carries nothing a fetch would not
     be given. What a served page would not carry, it does not either. */
  async (ctx) =>
    ctx.path === EMBED_BOOT_PATH &&
    (await embedBootRoute(
      {
        req: ctx.req,
        res: ctx.res,
        url: ctx.url,
        path: ctx.path,
        signedIn: ctx.identity.id !== undefined,
        carries: (asked) =>
          !placedPublicFormPage(asked, ctx.policy?.publicPlacement?.isPlacedForm) &&
          !ctx.appHosts?.some((host) => recordBrandingSpec(host.app.app)),
        surface: (key) => {
          const app = addressedApp(ctx);
          if (!app) return { status: 404, body: { error: 'No App is served here.' } };
          const roles = sessionRoles(ctx.identity.role);
          const named = namedSurface(app, roles, key);
          if (named === undefined || isSurfaceRefusal(named))
            return named ?? { status: 403, body: { error: 'Name a surface.', code: 'surface' } };
          const registry = ctx.commands?.appId === app.id ? ctx.commands.registry : undefined;
          return { surface: named, commands: surfaceCommands(app, named, registry, roles) };
        },
        surfaceLoop: () => loopback(handle, ctx, ctx.configPages, surfaceBootAsks),
      },
      () => loopback(handle, ctx, ctx.configPages),
    )),
  // Public forms have their own deployment capability and always a public
  // principal, even for signed-in callers. They must not borrow account rows.
  (ctx) =>
    (ctx.path === '/api/forms' || ctx.path.startsWith('/api/forms/')) &&
    withFreshness(ctx.freshness, () =>
      attributeWrites({ via: 'form' }, () => loadFormRoutes().then(({ publicFormRoutes }) => publicFormRoutes(ctx))),
    ),
  /* A public page's door (pageCommandRoutes.ts): the public principal again, whoever asks. */
  (ctx) =>
    ctx.path.startsWith('/api/pages/') &&
    withFreshness(ctx.freshness, () =>
      attributeWrites({ via: 'form' }, () => loadPageCommandRoutes().then(({ pageCommandRoutes }) => pageCommandRoutes(ctx))),
    ),
  /* A capability link (links/linkRoutes.ts): the link's own principal, whoever asks. */
  (ctx) =>
    ctx.path.includes('/l/') &&
    withFreshness(ctx.freshness, () => attributeWrites({ via: 'form' }, () => loadLinkRoutes().then(({ linkRoutes }) => linkRoutes(ctx)))),
];

/** The routes under the row policy, when the deployment has one. The last answers whatever is left. */
const ROUTES: readonly Route<RequestContext>[] = [
  /* A headless front end's request is held to the surface it names, and a headless App answers no other (surfaceGate.ts). */
  (ctx) => surfaceGateRoute(ctx),
  (ctx) => scopedWriteRoutes(ctx),
  (ctx) => operationsRoutes(ctx),
  /* Live sync's stream: the reader's authority, resolved here under the row policy where there is one. */
  (ctx) => ctx.path === LIVE_PATH && liveRoute(ctx),
  /* Live record presence & soft-lock heartbeats (`POST/GET /api/live/presence`), scoped by session and read grants. */
  (ctx) => ctx.path === LIVE_PRESENCE_PATH && livePresenceRoute(ctx),
  /* Live cross-resource record search (`GET /api/search?q=...`) for Cmd+K palette. */
  (ctx) => ctx.path === GLOBAL_SEARCH_PATH && globalSearchRoute(ctx),
  /* Record-scoped threaded comments (`GET|POST|PATCH|DELETE /api/record-comments[/:id]`). */
  (ctx) => (ctx.path === RECORD_COMMENTS_PATH || ctx.path.startsWith(`${RECORD_COMMENTS_PATH}/`)) && recordCommentsRoute(ctx),
  /* Self-serve assistant knowledge base (`GET/POST/DELETE /api/assistant/knowledge`) on plain Apps. */
  (ctx) => {
    if (ctx.path !== ASSISTANT_KNOWLEDGE_BASE_PATH && !ctx.path.startsWith(`${ASSISTANT_KNOWLEDGE_BASE_PATH}/`)) return false;
    return (async () => {
      const app = addressedApp(ctx);
      const host = ctx.appHosts?.find((each) => each.app.app.id === app?.id) ?? ctx.appHosts?.[0];
      if (!host) {
        send(ctx.res, 404, { error: 'This App has no knowledge base.' });
        return true;
      }
      const store = await knowledgeStoreFor(ctx.registry, host).catch(() => undefined);
      if (!store) {
        send(ctx.res, 503, { error: 'The knowledge base store is unavailable.' });
        return true;
      }
      const targetApp = host.app.app;
      return handleKnowledgeRequest({
        req: ctx.req,
        res: ctx.res,
        bound: ctx.bound,
        basePath: ASSISTANT_KNOWLEDGE_BASE_PATH,
        requireTenant: false,
        store,
        authenticate: async () => {
          if (targetApp.auth) {
            if (!ctx.identity.id) return null;
            return {
              appId: targetApp.id,
              tenantId: '',
              actorId: ctx.identity.id,
              roles: sessionRoles(ctx.identity.role),
            };
          }
          return {
            appId: targetApp.id,
            tenantId: '',
            actorId: ctx.identity.who?.trim() || 'local',
            roles: ['admin'],
          };
        },
      });
    })();
  },
  /* Live agent event stream (`GET /api/agent-stream?session=<id>`), fed by `publishAgentEvent`. */
  (ctx) => ctx.path === '/api/agent-stream' && agentStreamRoute(ctx),
  /* A command a free-form page runs says so (x-mistri-page): one its page does not declare is refused (pageLoad.ts).
     So is one a surface does not run (x-mistri-surface, surfaceGate.ts). */
  (ctx) => {
    if (!ctx.commandRequest) return false;
    return (async () => {
      let pageCommand: unknown;
      const pageHeader = ctx.req.headers[PAGE_HEADER];
      const surfaceHeader = ctx.req.headers[SURFACE_HEADER];
      /* A command runs in the App its catalog belongs to (commandRoutes.ts), whatever `?app=` names: that is the
         App a headless front end is held to and its surface is judged against. */
      const app = ctx.appHosts?.find((host) => host.app.app.id === ctx.commands?.appId)?.app.app ?? addressedApp(ctx);
      if (ctx.commandRequest) headlessHeld(ctx, app);
      if (ctx.commandRequest && (pageHeader !== undefined || surfaceHeader !== undefined) && app) {
        const { commandBody } = await import('../commands/businessCommandHttp.js');
        pageCommand = await commandBody(ctx.req);
        const body = pageCommand && typeof pageCommand === 'object' ? (pageCommand as Record<string, unknown>) : {};
        const roles = sessionRoles(ctx.identity.role);
        const surface = namedSurface(app, roles, surfaceHeader);
        const refused = isSurfaceRefusal(surface)
          ? surface
          : surface
            ? surfaceRefusal({ surface, path: ctx.path, body })
            : ctx.signedIn?.app && pageManifestRefusal({ app, roles, header: pageHeader, path: ctx.path, body });
        if (refused) {
          send(ctx.res, refused.status, refused.body);
          return true;
        }
      }
      const { commandRoutes } = await loadCommandRoutes();
      return commandRoutes(ctx, pageCommand);
    })();
  },
  (ctx) => appConnectionRoutes(ctx),
  (ctx) => ctx.path === '/api/import' && loadImportRoutes().then(({ importRoutes }) => importRoutes(ctx)),
  /* Everything else that takes a body, on the source the body names (dataRoutes.ts), with the App's hooks. */
  async (ctx) => {
    if (ctx.req.method !== 'POST' || !ctx.path.startsWith('/api/')) return false;
    if (ctx.appHosts?.some((host) => host.app.app.assistant)) {
      const { bindAssistantWriteContext } = await loadAssistantAutomations();
      bindAssistantWriteContext(ctx);
    }
    await postData(ctx, APP_DATA);
    return true;
  },
  /* Only the API needs a database. Resolving before the static handler at the
     bottom meant `GET /` — the page itself — answered 409 "No connection is
     open" when there was nothing to open, so the one screen that could have
     asked for a connection was the one screen behind the requirement. */
  // A custom component's code and the host modules it imports (componentRoutes.ts).
  async (ctx) => !ctx.path.startsWith('/api/') && (await componentRoutes(ctx)),
  // A theme's font files (fontRoutes.ts): the App's own, from its own origin.
  (ctx) =>
    !ctx.path.startsWith('/api/') && fontRoute(ctx, ctx.path, (id) => ctx.appHosts?.find((host) => host.app.app.id === id)?.app.fonts),
  // Its logo's pictures (brandRoutes.ts), the same way.
  (ctx) =>
    !ctx.path.startsWith('/api/') && brandRoute(ctx, ctx.path, (id) => ctx.appHosts?.find((host) => host.app.app.id === id)?.app.brand),
  // An opted-in App's PWA files (pwaRoutes.ts), the same way.
  (ctx) => !ctx.path.startsWith('/api/') && pwaRoute(ctx, ctx.path, (id) => ctx.appHosts?.find((host) => host.app.app.id === id)?.app.app),
  async (ctx) => {
    if (ctx.path.startsWith('/api/')) return false;
    const originalPath = ctx.path;
    let activeCtx = ctx;
    const [, rawId] = activeCtx.path.split('/');
    const host = rawId ? (activeCtx.appHosts ?? []).find((h) => h.app.app.id === decodeSegment(rawId)) : undefined;
    if (host?.app.middleware) {
      const { runAppMiddleware } = settledCustomRouteDispatch ?? (await loadCustomRouteDispatch());
      const outcome = await runAppMiddleware(activeCtx, host);
      if (outcome.kind === 'handled') return true;
      if (outcome.kind === 'rewrite') activeCtx = { ...activeCtx, path: outcome.path };
    }
    const moved = movedAddress(activeCtx);
    if (moved) {
      activeCtx.res.writeHead(moved.status, { location: moved.location, 'cache-control': 'no-cache' }).end();
      return true;
    }
    const rewritten = rewrittenAddress(activeCtx);
    if (rewritten) activeCtx = { ...activeCtx, path: rewritten };
    if (activeCtx.appHosts?.some((h) => h.app.routes?.length)) {
      const { customRouteDispatch } = settledCustomRouteDispatch ?? (await loadCustomRouteDispatch());
      if (await customRouteDispatch(activeCtx)) return true;
    }
    if (headlessScreen(activeCtx)) {
      send(activeCtx.res, 404, { error: HEADLESS_SCREEN });
      return true;
    }
    await serveShell(activeCtx, activeCtx.path !== originalPath ? activeCtx.path : undefined);
    return true;
  },
  /* A read of the API, on the source its query names. */
  async (ctx) => {
    await getData(ctx, APP_DATA);
    return true;
  },
];

/**
 * The routes in the row policy's context, where the deployment has one: the
 * context the policy owner issues for this request (and checks against the
 * gate's own reading of who is asking), and the mapping of what a write or
 * an import failed with inside it. Without one, the routes simply run.
 */
async function underPolicy(ctx: Admitted, routes: (policyContext?: AppPolicyContext) => Promise<void>): Promise<void> {
  const { req, res, url, path, identity, signedIn, policy, policyUnavailable, appHosts, commandRequest, commandRefusal, freshness } = ctx;
  const run = (policyContext?: AppPolicyContext) =>
    withFreshness(freshness, () => attributeWrites(ctx.attribution, () => routes(policyContext)));
  if (!(path.startsWith('/api/') && (policyUnavailable || policy || appHosts?.some((host) => isRowPolicyApp(host.app.app))))) return run();
  res.setHeader('cache-control', 'no-store');
  if (policyUnavailable || !policy || appHosts?.length !== 1 || !signedIn?.auth || !policy.matches(signedIn.app.app)) {
    if (commandRequest) return commandRefusal('temporarily_unavailable');
    return send(res, 503, {
      error:
        typeof policyUnavailable === 'string'
          ? policyUnavailable
          : 'Application policy is unavailable. Restart with a valid policy configuration.',
    });
  }
  if (!httpRowPolicyAllows(req.method, path, policy.commands !== undefined)) {
    if (commandRequest) return commandRefusal('forbidden');
    return send(res, 403, { error: 'This operation is unavailable in a row-policy application.' });
  }
  if (url.searchParams.has('conn') || (url.searchParams.has('app') && url.searchParams.get('app') !== policy.appId)) {
    if (commandRequest) return commandRefusal('forbidden');
    return send(res, 400, { error: 'This request must identify the policy application.' });
  }
  const deferred: { reply?: () => void } = {};
  policyResponses.set(res, deferred);
  try {
    await withPersonPolicy({ req, identity, signedIn, policy }, run);
  } catch (error) {
    // Preserve executor-confirmed outcomes. Before the executor can establish
    // receipt absence, even a refusal cannot claim that an earlier attempt did
    // not commit. The outer command formatter supplies that conservative error.
    if (commandRequest) throw error;
    /* A write that waited out another transaction's lock rolled back:
       nothing landed, and the same request can simply be sent again. */
    if (['/api/update', '/api/insert', FILE_UPLOAD_PATH, '/api/delete', '/api/import'].includes(path) && lockTimedOut(error)) {
      policyResponses.delete(res);
      return sendRowLocked(
        res,
        path === '/api/delete' ? { deleted: false } : path === '/api/import' ? { rows: 0, ready: 0, refused: [] } : {},
      );
    }
    /* The pool had no connection for it: it never began, and says so. */
    if (['/api/update', '/api/insert', FILE_UPLOAD_PATH, '/api/delete', '/api/import', '/api/revert'].includes(path) && isPoolBusy(error)) {
      policyResponses.delete(res);
      return sendBusy(
        res,
        path === '/api/delete'
          ? { deleted: false }
          : path === '/api/import'
            ? { rows: 0, ready: 0, refused: [] }
            : path === '/api/revert'
              ? { reverted: false }
              : {},
        true,
        error,
      );
    }
    /* An import's commit is one scoped transaction: refused, it wrote
       nothing; uncertain, it says so. Never the provider's own words. */
    if (path === '/api/import' && !(error instanceof AppAccessDenied) && !(error instanceof HttpError)) {
      policyResponses.delete(res);
      const rejected =
        error instanceof WriteConflict ||
        error instanceof Refusal ||
        (!(error instanceof TransactionOutcomeUnknown) && writeFailureOutcome(error) === 'rejected');
      const said = rejected
        ? 'Nothing was imported: a row is not allowed under the current permissions or record state. Check the file again.'
        : 'The import could not be confirmed. Refresh the list before trying again.';
      const cause = reportRefusal(req, rejected ? 400 : 503, rejected ? 'not_applied' : 'unknown', said, error);
      return send(res, 200, {
        outcome: rejected ? 'not_applied' : 'unknown',
        rows: 0,
        ready: 0,
        refused: [],
        error: said,
        ...(cause ? { cause } : {}),
      });
    }
    if (['/api/update', '/api/insert', FILE_UPLOAD_PATH, '/api/delete', '/api/revert'].includes(path)) {
      // Keep write uncertainty intact across the context's drain. Refusal
      // messages from providers/adapters can contain private schema details.
      policyResponses.delete(res);
      /* The App's own rules refusing the record, or one of its lines: the person's to fix, said by field
         with the rule's own sentence, as the single-App host and a tenant lease say it (appErrors.ts). */
      if (error instanceof AppValidationDenied && (path === '/api/insert' || path === '/api/update')) {
        const failure = appError(error, 'write');
        return send(res, 422, {
          code: failure.code,
          message: failure.message,
          error: failure.message,
          errors: [failure],
          outcome: 'rejected',
        });
      }
      const conflict = error instanceof WriteConflict;
      const frozen = isFrozenRefusal(error);
      const denied = error instanceof AppAccessDenied;
      const rejected =
        conflict ||
        denied ||
        error instanceof Refusal ||
        error instanceof HttpError ||
        (!(error instanceof TransactionOutcomeUnknown) && writeFailureOutcome(error) === 'rejected');
      const outcome = rejected ? (path === '/api/revert' ? 'not_applied' : 'rejected') : 'unknown';
      const refused = rejected
        ? {
            code: conflict ? 'record_conflict' : frozen ? 'frozen' : denied ? 'forbidden' : 'validation_failed',
            /* The rule that refused, where the code that refused said it (sayRefusal): the role, a column, the row
               policy. Otherwise the fixed sentence, and the server's log names the cause. */
            message: conflict
              ? new WriteConflict().message
              : (refusalSaid(error) ?? 'The change is unavailable under the current permissions or record state.'),
          }
        : {
            code: 'write_unconfirmed',
            message: 'The change could not be confirmed. Refresh and reconcile the record before trying again.',
          };
      /* The database refusing the write for good (a key taken, a reference to nothing, a value its column cannot
         hold): 409 or 422 by what it refused (constraints.ts), in appError's fixed sentence for its code. Its codes
         alone reach appError, so no column, constraint or value of a row the policy hides is said. The policy's
         writer keeps the refusal it met beneath its own (appPolicyUpdates.ts). */
      const broke = error instanceof Refusal ? refusalCause(error) : error;
      const refusedBy = rejected && !conflict && !denied ? writeRefusalStatus(broke) : undefined;
      const { code, errcode, severity } = (refusedBy ? broke : {}) as { code?: unknown; errcode?: unknown; severity?: unknown };
      /* A delete refused while rows still point at it (scopedTransaction.ts ReferencedRefusal) says only the rows
         the principal reads, or nothing, so its own sentence is the answer, by the code the database's would be. */
      const referenced = rejected && !conflict && !denied && !refusedBy ? referencedBeneath(error) : undefined;
      /* A required value missing from the row written is said by the field, by the App's word (writtenCaption). */
      const caption = writtenCaption(req);
      const named = refusedBy && caption ? namedRequired(broke, caption) : undefined;
      const said = refusedBy ? (named ?? appError({ code, errcode, severity }, 'write')) : referenced && appError(referenced, 'write');
      const failure = said ? { code: said.code, message: said.message, ...(said.fields ? { fields: said.fields } : {}) } : refused;
      // A body past its ceiling is too large, not a refusal of the change: the client can shrink it.
      const tooLarge = error instanceof HttpError && error.status === 413;
      const status = tooLarge ? 413 : denied ? 403 : conflict || frozen ? 409 : (refusedBy ?? (referenced ? 409 : rejected ? 400 : 200));
      const cause = reportRefusal(req, rejected ? status : 503, failure.code, failure.message, error);
      /* One refusal body for every route: the code and message at the top, as a command's say them, and errors[]
         for the readers of a write's per-field list. */
      return send(res, status, {
        ...(path === '/api/revert' ? { reverted: false } : path === '/api/delete' ? { deleted: rejected ? false : null } : {}),
        code: failure.code,
        message: failure.message,
        error: failure.message,
        errors: [failure],
        outcome,
        ...(cause ? { cause } : {}),
      });
    }
    // A provider can throw Refusal too; its private message is not a public
    // validation diagnostic. Buffered handler replies are discarded on error.
    if (error instanceof AppAccessDenied || error instanceof HttpError || isPoolBusy(error)) throw error;
    // The replacement keeps what it replaces for the operator (refusalReport.ts).
    if (error instanceof Refusal || error instanceof PathError)
      throw recordRefusalCause(new HttpError(400, 'The scoped request could not be completed.'), error);
    throw recordRefusalCause(new Error('Application data is unavailable.'), error);
  } finally {
    policyResponses.delete(res);
  }
  if (!res.destroyed) deferred.reply?.();
}

/**
 * A page: the shell, with a public page's head written in, or a 301 to the
 * spelling of its address that is canonical (publicHead.ts). Every other
 * visitor, and every file, is the static shell as ever.
 */
const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/** Where the App has moved this page to (`ui.redirects`), with status and query; undefined where it has not. */
function movedAddress(ctx: RequestContext): { location: string; status: number } | undefined {
  if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') return undefined;
  const [, id, ...rest] = ctx.path.split('/');
  const redirects = (ctx.appHosts ?? []).find((host) => host.app.app.id === decodeSegment(id ?? ''))?.app.app.ui?.redirects;
  const hit = matchedRedirect(redirects, rest.filter(Boolean));
  if (!hit) return undefined;
  if (hit.external) {
    const location = ctx.url.search && !hit.to.includes('?') ? `${hit.to}${ctx.url.search}` : hit.to;
    return { location, status: hit.status };
  }
  return { location: outward(ctx.mount, `/${id}${hit.to}${ctx.url.search}`), status: hit.status };
}

/** Internal rewrite destination (`ui.rewrites`) inside the App, preserving the browser URL. */
function rewrittenAddress(ctx: RequestContext): string | undefined {
  const [, id, ...rest] = ctx.path.split('/');
  const rewrites = (ctx.appHosts ?? []).find((host) => host.app.app.id === decodeSegment(id ?? ''))?.app.app.ui?.rewrites;
  const to = rewrittenTo(rewrites, rest.filter(Boolean));
  return to === undefined ? undefined : `/${id}${to}`;
}

async function serveShell(ctx: RequestContext, rewrittenPath?: string): Promise<void> {
  const { req, res } = ctx;
  const segment = ctx.path.split('/')[1] ?? '';
  const servedHost = (ctx.appHosts ?? []).find((host) => host.app.app.id === decodeSegment(segment));
  const served = servedHost?.app.app;
  const placedFormPage = placedPublicFormPage(ctx.path, ctx.policy?.publicPlacement?.isPlacedForm);
  const staticAsset = /\.(?:js|mjs|cjs|ts|tsx|jsx|css|map|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|json|txt|xml)$/i.test(ctx.path);
  /* `?embed=frame`: an App's page in a host's iframe (clientHttp.ts withFrameAncestors), framed only by the origins listed for it. */
  const framed =
    served && ctx.url.searchParams.get('embed') === 'frame'
      ? embedDoorFor(ctx.appHosts?.find((host) => host.auth)?.auth?.embed, ctx.bound.embedOrigins)?.origins
      : undefined;
  /* `?authorize=`: an OAuth consent page (auth/oauthServer.ts). Its one button gives a token away, so nothing
     frames it, the App's own pages included: a click cannot be borrowed through an overlay. */
  const consenting = ctx.url.searchParams.has('authorize');
  const multiLocale = served ? catalogLocales(served).length > 1 : false;
  const resolvedLocale = served
    ? requestLocale(served, {
        visitor: ctx.identity.id === undefined,
        req,
        asked: ctx.identity.id === undefined || /^\/[^/]+\/form\/[^/]+$/.test(ctx.path) ? askedLocale(req) : null,
      })
    : undefined;

  /* Early zero-DB ISR cache HIT fast path: strictly anonymous public GET/HEAD pages already verified and
     cached in L1 skip requestRecordBranding, personAddress, publicHead, resolveSource, socialHead, and shell assembly.
     Any table/tag/app mutation bumps epochs immediately so stale/redirected/deleted routes miss here and re-verify below. */
  const hasRecordBranding = Boolean(ctx.appHosts?.some((host) => recordBrandingSpec(host.app.app)));
  const routeMetaKey = served ? `${served.id}#${appGeneration(served)}|${ctx.path}` : undefined;
  if (
    served &&
    routeMetaKey &&
    !staticAsset &&
    !observerMounted() &&
    ctx.identity.id === undefined &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    served.auth?.public &&
    !isTenantApp(served) &&
    !placedFormPage &&
    !consenting &&
    !framed?.size &&
    !hasRecordBranding &&
    !hasSessionCookie(req.headers.cookie) &&
    !(multiLocale && hasLocaleCookie(req.headers.cookie, served.id)) &&
    !req.headers.authorization &&
    !(ctx.bound.identityHeader && req.headers[ctx.bound.identityHeader.toLowerCase()])
  ) {
    const cache = publicPageCacheFor(ctx.registry);
    const routeMeta = cache.getRouteMeta(routeMetaKey);
    if (routeMeta) {
      const origin = requestOrigin(req, ctx.bound) ?? '';
      const canonicalSearch = canonicalCacheSearch(served, routeMeta.viewKey, ctx.url.searchParams);
      const rwKey = !routeMeta.staticHtml && rewrittenPath ? '|rw' : '';
      const earlyKey = `${served.id}#${appGeneration(served)}|${origin}|${ctx.mount.base}|${ctx.path}${canonicalSearch}${rwKey}|${multiLocale ? (resolvedLocale ?? '') : ''}`;
      const hit = cache.peekL1(earlyKey, served.id);
      if (hit && hit.status === 'HIT') {
        await sendHtmlPage(req, res, hit.page, routeMeta.hitOptions);
        return;
      }
    }
  }

  /* The pages as this request arrived with them: the head's source narrows them for its own reader. */
  const pages = ctx.configPages.slice();
  const branding = await requestRecordBranding(ctx, undefined, publicBrandingSurface(ctx.signedIn?.app.app, ctx.path));
  /* A record at an address this person is not served is sent on to theirs (personAddress.ts). */
  const theirs = await personAddress(ctx);
  if (res.destroyed || res.writableEnded) return;
  if (theirs) {
    res.writeHead(302, { location: outward(ctx.mount, theirs), 'cache-control': 'no-store' }).end();
    return;
  }
  const head = await publicHead(ctx);
  if (res.destroyed || res.writableEnded) return;
  if (head?.redirect) {
    res.writeHead(301, { location: outward(ctx.mount, head.redirect), 'cache-control': 'no-cache' }).end();
    return;
  }
  /* The served Apps' declared egress, in the page's policy (clientHttp.ts shellEgress). */
  const egress = shellEgressFor(ctx.appHosts);
  /* Every page says where it is mounted, so the client reads and writes its
     addresses by the server's rule (client addressMount.js), and names the surface
     its inside address will draw (clientSurface.ts). */
  /* An App's page is titled with the App's name from its first byte, not
     "tablewalk" until the client boots; a public page's own title stands. */
  /* Who the page is drawn for, so its first paint is guessed in their theme (ui.theme.for, themeResolve.ts). */
  const audience = { public: ctx.identity.id === undefined, roles: sessionRoles(ctx.identity.role) };
  const homePrincipal: HomePrincipal = audience.public ? { signedIn: false } : { signedIn: true, roles: audience.roles };
  /* Its control kit (Preview), preloaded and installed before the first render; an App without one says nothing. */
  const uiKit = served ? uiKitHref(served.id, servedHost.app.components, (href) => outward(ctx.mount, href)) : undefined;
  const visitorComponentIds =
    served && servedHost.auth && audience.public ? publicComponentIdsFor(served, servedHost.app.pages) : undefined;
  const pageAssets = served
    ? pageAssetFor(
        served,
        servedHost.app.components,
        ctx.path,
        (href) => outward(ctx.mount, href),
        homePrincipal,
        visitorComponentIds,
        head?.viewKey,
      )
    : undefined;
  const pageAsset = pageAssets?.pageAsset;
  const layoutAssets = pageAssets?.layoutAssets;
  const named = served?.name;
  const mount = { base: ctx.mount.base, json: mountJson(ctx.mount) };
  /* A public page's content pane drawn on the server (publicRender.ts); a placed form owns a fresh token and never is. */
  const worn = branding && !branding.private ? branding.value.content.name : undefined;
  const ssrAbort = served && servedHost.app.components && !placedFormPage ? new AbortController() : undefined;
  const onSsrClose = ssrAbort
    ? () => {
        if (!res.writableEnded) ssrAbort.abort();
      }
    : undefined;
  if (onSsrClose) res.once('close', onSsrClose);
  const customPageCtx =
    served && servedHost.app.components && !placedFormPage
      ? {
          appId: served.id,
          search: ctx.url.search,
          components: servedHost.app.components,
          read: ssrLoopback(handle, ctx, pages),
          visitor: audience.public,
          ...(ssrAbort ? { signal: ssrAbort.signal } : {}),
        }
      : undefined;
  /* A page whose read failed is no page to a search engine or a shared cache, and answers 503. A signed-in person's is
     theirs alone and never kept: it opens undrawn, and their browser draws it and says the failed read in its place. */
  const personal = ctx.identity.id !== undefined;
  const drawnFirst = placedFormPage ? undefined : publicPane(ctx.path, head?.page?.room, mount, worn, customPageCtx);
  const pane = personal && drawnFirst ? undrawnOnFailedRead(drawnFirst) : drawnFirst;
  const {
    page: _page,
    site: _site,
    headline: _headline,
    viewKey: _viewKey,
    notFound: _notFound,
    seoType: _seoType,
    seoImage: _seoImage,
    ...shellHead
  } = head ?? {};
  if (consenting) res.setHeader('x-frame-options', 'DENY');
  const matchedView =
    served && head?.viewKey && Object.hasOwn(served.views, head.viewKey)
      ? (served.views[head.viewKey] as {
          layout?: 'bare';
          viewport?: 'fixed';
          page?: { public?: true; layout?: 'bare'; render?: 'stream' | 'static' | 'client'; dynamicSeo?: true };
        })
      : undefined;
  const staticHtml = Boolean(
    !staticAsset &&
    ctx.identity.id === undefined &&
    !observerMounted() &&
    matchedView?.page?.public === true &&
    matchedView.page.render === 'static',
  );
  const dynamicSeo = Boolean(
    !staticAsset &&
    ctx.identity.id === undefined &&
    !observerMounted() &&
    matchedView?.page?.public === true &&
    matchedView.page.dynamicSeo === true,
  );
  const cachePlan =
    !staticAsset && served && !observerMounted() && !head?.notFound
      ? resolvePublicCachePlan({
          req,
          served,
          identityId: ctx.identity.id,
          ...(ctx.bound.identityHeader ? { authProxyHeader: ctx.bound.identityHeader } : {}),
          privateBranding: Boolean(branding?.private),
          placedFormPage,
          framed: Boolean(framed?.size),
          consenting,
          ...(head?.viewKey ? { viewKey: head.viewKey } : {}),
          multiLocale,
        })
      : undefined;
  const streamPane =
    !placedFormPage && !staticHtml && !dynamicSeo && !cachePlan && customPageCtx
      ? publicPaneStream(ctx.path, mount, worn, customPageCtx, personal)
      : undefined;
  const publicCustomPage = Boolean(
    !staticAsset && ctx.identity.id === undefined && !observerMounted() && !placedFormPage && matchedView?.page?.public === true,
  );
  const siteSurface = publicCustomPage && !staticHtml;
  const isBarePage = matchedView?.layout === 'bare' || matchedView?.page?.layout === 'bare';
  const isFixedViewport = matchedView?.viewport === 'fixed';
  const fixedSuffix = isFixedViewport ? ' page-viewport-fixed' : '';
  const bodyClass = publicCustomPage
    ? isBarePage
      ? `app-mode app-topnav app-hide-search app-hide-menu-search page-bare${fixedSuffix}`
      : served?.ui?.site
        ? `app-mode app-topnav app-hide-search app-hide-menu-search app-site${served.ui.site.showName === false ? ' app-site-hide-name' : ''}${fixedSuffix}`
        : `app-mode app-topnav app-hide-search app-hide-menu-search${fixedSuffix}`
    : isFixedViewport
      ? isBarePage
        ? 'page-bare page-viewport-fixed'
        : 'page-viewport-fixed'
      : undefined;
  const lookHead = lookHeadFor(served?.ui, (href) => outward(ctx.mount, href), ctx.mount.base, audience, branding?.value.theme);
  const baseShell: Omit<ShellTitle, 'data' | 'pane' | 'streamPane'> = {
    ...(consenting ? { unframed: true } : framed?.size ? { frameAncestors: [...framed].sort() } : {}),
    ...(staticHtml ? { staticHtml: true as const } : {}),
    ...(siteSurface ? { surface: 'site' as const } : {}),
    ...(bodyClass ? { bodyClass } : {}),
    ...(dynamicSeo ? { dynamicSeo: true as const } : {}),
    ...(head?.notFound ? { noStore: true as const } : {}),
    ...(named ? { title: branding?.value.content.name ?? named } : {}),
    ...shellHead,
    ...(branding ? { branding } : {}),
    ...(await socialHead(ctx, head, branding)),
    ...(head?.canonical ? { canonical: outward(ctx.mount, head.canonical) } : {}),
    ...(egress ? { egress } : {}),
    /* An opted-in App's install story (pwaRoutes.ts): its manifest and
       registration, said in the head, and nowhere else. */
    ...(served?.ui?.microphone ? { microphone: true as const } : {}),
    ...(served?.ui?.pwa
      ? (() => {
          const urls = pwaUrls(ctx.mount, served.id);
          return { pwa: { manifest: urls.manifest, register: urls.register } };
        })()
      : {}),
    mount,
    path: ctx.path,
    ...(rewrittenPath ? { rewrittenPath } : {}),
    ...(uiKit ? { uiKit } : {}),
    ...(layoutAssets?.length ? { layoutAssets } : {}),
    ...(pageAsset ? { pageAsset } : {}),
    looks: lookHead.looks,
    faces: lookHead.faces,
    appFaces: lookHead.appFaces,
    density: lookHead.density,
    scheme: lookHead.scheme,
    grounds: lookHead.grounds,
    /* Read as the client's first words will be (messages.ts setMessageScope): a guess wrong only by a fetch. */
    ...(resolvedLocale ? { locale: resolvedLocale } : {}),
    ...(observerMounted() ? { observe: observerHome(ctx.mount) } : {}),
  };

  if (cachePlan && served) {
    /* Detach any request-scoped SSR close listener so background SWR refreshes complete cleanly. */
    if (onSsrClose) res.off('close', onSsrClose);
    const origin = requestOrigin(req, ctx.bound) ?? '';
    const canonicalSearch = canonicalCacheSearch(served, head?.viewKey, ctx.url.searchParams);
    const rwKey = !staticHtml && rewrittenPath ? '|rw' : '';
    const cacheKey = `${served.id}#${appGeneration(served)}|${origin}|${ctx.mount.base}|${ctx.path}${canonicalSearch}${rwKey}|${multiLocale ? (resolvedLocale ?? '') : ''}`;
    const anonReq = anonymousRequest(ctx, `${ctx.path}${canonicalSearch}`);
    const anonLoop = anonymousLoopback(handle, ctx, pages);
    const anonSsrRead = ssrLoopback(handle, ctx, pages, true);
    const anonPane = placedFormPage
      ? undefined
      : publicPane(
          ctx.path,
          head?.page?.room,
          mount,
          worn,
          servedHost?.app.components
            ? {
                appId: served.id,
                search: canonicalSearch,
                components: servedHost.app.components,
                read: anonSsrRead,
                visitor: true,
              }
            : undefined,
        );
    const cache = publicPageCacheFor(ctx.registry);
    const pending = cache.getOrRender({
      key: cacheKey,
      appId: served.id,
      plan: cachePlan,
      render: () =>
        renderHtmlPage(CLIENT_FILES, anonReq, {
          ...baseShell,
          ...(anonPane ? { pane: anonPane } : {}),
          ...(!placedFormPage && !branding && !hasRecordBranding
            ? {
                data: async () => {
                  const page = await firstPaint({
                    path: ctx.path,
                    search: canonicalSearch,
                    loop: anonLoop,
                    rooms: APP_PAINT_ROOMS,
                  });
                  return page.json
                    ? {
                        block: firstPaintBlock(FIRST_PAINT_ELEMENT, page.json, page.escaped),
                        ...(anonPane && page.reads ? { answers: page.reads } : {}),
                      }
                    : undefined;
                },
              }
            : {}),
        }),
    });
    const result = await pending.catch((error: unknown) => {
      if (!PageReadUnavailable.is(error)) throw error;
      return null;
    });
    if (result === null) return sendPageUnavailable(res);
    if (result) {
      const options = {
        ...cacheWindowSeconds(cachePlan.policy),
        tags: cachePlan.tags,
        varyLanguage: cachePlan.varyLanguage,
      };
      if (result.status !== 'BYPASS' && routeMetaKey && !branding && !hasRecordBranding) {
        cache.rememberRouteMeta(routeMetaKey, {
          ...(head?.viewKey ? { viewKey: head.viewKey } : {}),
          staticHtml,
          hitOptions: { ...options, status: 'HIT' },
        });
      }
      await sendHtmlPage(req, res, result.page, { ...options, status: result.status });
      return;
    }
  }

  /* Strictly anonymous public non-tenant non-row-policy single-source routes whose first-paint block carries
     ONLY static boot metadata (zero room reads/batches) can reuse the pre-packed boot block across dynamic SSR
     requests, verified against App generation, cache appEpoch, Registry schema identity, and page arrays. */
  const canMemoStaticBoot = Boolean(
    served &&
    servedHost &&
    !servedHost.loadError &&
    !servedHost.unavailable &&
    !staticAsset &&
    !observerMounted() &&
    ctx.identity.id === undefined &&
    served.auth?.public &&
    !isTenantApp(served) &&
    !isRowPolicyApp(served) &&
    !ctx.policy &&
    !ctx.policyUnavailable &&
    !(served.sources && Object.keys(served.sources).length > 0) &&
    !placedFormPage &&
    !branding &&
    !hasRecordBranding &&
    !hasSessionCookie(req.headers.cookie) &&
    !(multiLocale && hasLocaleCookie(req.headers.cookie, served.id)) &&
    !req.headers.authorization &&
    !(ctx.bound.identityHeader && req.headers[ctx.bound.identityHeader.toLowerCase()]),
  );

  try {
    return await serveClient(CLIENT_FILES, req, res, {
      ...baseShell,
      ...(pane ? { pane } : {}),
      ...(streamPane ? { streamPane } : {}),
      // A branding head is already the request's authorized snapshot. Its API
      // reads arrive normally, rather than loopback requests losing host intent.
      ...(!placedFormPage && !branding && !hasRecordBranding
        ? {
            data: async () => {
              const needsAnswers = Boolean(pane || streamPane);
              if (canMemoStaticBoot && served && servedHost) {
                const connId = resolveSingleConnectionId(ctx.registry, served.connection);
                const currentSchema = connId ? ctx.registry.cachedSchema(connId) : undefined;
                if (currentSchema) {
                  const cache = publicPageCacheFor(ctx.registry);
                  const appEpoch = cache.appEpochOf(served.id);
                  const bootKey = `${served.id}#${appGeneration(served)}|${ctx.mount.base}|${ctx.path}${ctx.url.search}|${multiLocale ? (resolvedLocale ?? '') : ''}|${ctx.req.headers.host ?? ''}`;
                  const hit = readStaticBootCache(ctx.registry, bootKey, appEpoch, currentSchema, ctx.configPages, servedHost.pages);
                  if (hit) return needsAnswers ? hit.withAnswers : hit.blockOnly;
                  const page = await firstPaint({
                    path: ctx.path,
                    search: ctx.url.search,
                    loop: loopback(handle, ctx, pages),
                    rooms: APP_PAINT_ROOMS,
                    cookie: ctx.req.headers.cookie,
                  });
                  if (!page.json) return undefined;
                  const block = firstPaintBlock(FIRST_PAINT_ELEMENT, page.json, page.escaped);
                  const blockOnly = { block };
                  const withAnswers = page.reads ? { block, answers: page.reads } : blockOnly;
                  if (page.staticOnly) {
                    writeStaticBootCache(ctx.registry, bootKey, {
                      appEpoch,
                      schema: currentSchema,
                      pagesRef: ctx.configPages,
                      hostPagesRef: servedHost.pages,
                      blockOnly,
                      withAnswers,
                    });
                  }
                  return needsAnswers ? withAnswers : blockOnly;
                }
              }
              const page = await firstPaint({
                path: ctx.path,
                search: ctx.url.search,
                loop: loopback(handle, ctx, pages),
                rooms: APP_PAINT_ROOMS,
                cookie: ctx.req.headers.cookie,
              });
              /* The answers by request, for a pane the server draws from them: exactly what the client will read. */
              return page.json
                ? {
                    block: firstPaintBlock(FIRST_PAINT_ELEMENT, page.json, page.escaped),
                    ...(needsAnswers && page.reads ? { answers: page.reads } : {}),
                  }
                : undefined;
            },
          }
        : {}),
    });
  } finally {
    if (onSsrClose) res.off('close', onSsrClose);
  }
}
