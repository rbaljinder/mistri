/**
 * Loopback request adapters, static boot caching, social/share-card heads, and free-form page asset resolution
 * for the public HTTP handler (`handler.ts`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { shellEgress, type SocialHead } from '@mistriwork/engine/server/clientHttp.js';
import { Registry } from '@mistriwork/engine/server/connections.js';
import type { GatedContext, RequestContext } from '@mistriwork/engine/server/http/context.js';
import { CapturedReply } from '@mistriwork/engine/server/http/captured.js';
import { loopbackRequest, type Loop } from '@mistriwork/engine/server/http/firstPaint.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { filterAddressWord } from '@mistriwork/engine/shared/listFilters.js';
import { outward } from '@mistriwork/engine/shared/mount.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import type { AppDef } from '../../shared/app.js';
import { resolveHome, type HomePrincipal } from '../../shared/appHome.js';
import { publicComponentIds } from '../../shared/appComponentPlaces.js';
import { pageAssetHref } from '../app/appComponents.js';
import type { AppHost } from '../app/apps.js';
import { catalogLocales, requestLocale, unvaryOnLanguage } from '../app/readerLocale.js';
import { publicHead, type ShellHead } from './publicHead.js';
import { requestRecordBranding, type BrandingPresentation } from './recordBranding.js';
import { inheritTenantHostIntent } from './tenantHosts.js';
import type { Serving } from './handler.js';

type HandleDispatch = (req: IncomingMessage, res: ServerResponse, url: URL, serving: Serving) => Promise<void>;

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

let shareCardMod: Promise<typeof import('./shareCard.js')> | undefined;
let loadedShareCard: typeof import('./shareCard.js') | undefined;
const loadShareCard = () =>
  (shareCardMod ??= import('./shareCard.js').then((mod) => {
    loadedShareCard = mod;
    return mod;
  }));
const shellEgressCache = new WeakMap<
  readonly AppHost[],
  { readonly apps: readonly object[]; readonly result: ReturnType<typeof shellEgress> }
>();
export function shellEgressFor(appHosts: readonly AppHost[] | undefined): ReturnType<typeof shellEgress> {
  if (!appHosts?.length) return undefined;
  const cached = shellEgressCache.get(appHosts);
  if (cached && cached.apps.length === appHosts.length) {
    let same = true;
    for (let i = 0; i < appHosts.length; i++) {
      if (cached.apps[i] !== appHosts[i]!.app) {
        same = false;
        break;
      }
    }
    if (same) return cached.result;
  }
  const apps: object[] = [];
  const result = shellEgress(
    appHosts.map((host) => {
      apps.push(host.app);
      const challengeName = host.app.app.auth?.challenge;
      const widget =
        challengeName && host.app.challenges && Object.hasOwn(host.app.challenges, challengeName)
          ? host.app.challenges[challengeName]?.widget?.script
          : undefined;
      return { ui: host.app.app.ui, components: Boolean(host.app.components), ...(widget ? { widget } : {}) };
    }),
  );
  shellEgressCache.set(appHosts, { apps, result });
  return result;
}

const publicComponentIdsCache = new WeakMap<AppDef, { readonly pages: readonly PageDef[]; readonly ids: Set<string> }>();
export function publicComponentIdsFor(served: AppDef, appPages: readonly PageDef[]): Set<string> {
  const cached = publicComponentIdsCache.get(served);
  if (cached && cached.pages === appPages) return cached.ids;
  const ids = publicComponentIds(served, appPages);
  publicComponentIdsCache.set(served, { pages: appPages, ids });
  return ids;
}

interface StaticBootEntry {
  readonly appEpoch: number;
  readonly schema: object;
  readonly pagesRef: readonly PageDef[];
  readonly hostPagesRef: readonly PageDef[];
  readonly blockOnly: { readonly block: string };
  readonly withAnswers: { readonly block: string; readonly answers?: Readonly<Record<string, { body: unknown }>> };
}
const staticBootCaches = new WeakMap<Registry, Map<string, StaticBootEntry>>();
const STATIC_BOOT_CACHE_CAP = 64;

export function resolveSingleConnectionId(registry: Registry, configured: string | undefined): string | undefined {
  if (!configured) return registry.active ?? undefined;
  const list = registry.list();
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    if (item.id === configured || item.name === configured) return item.id;
  }
  return undefined;
}

export function readStaticBootCache(
  registry: Registry,
  key: string,
  appEpoch: number,
  schema: object,
  pagesRef: readonly PageDef[],
  hostPagesRef: readonly PageDef[],
): StaticBootEntry | undefined {
  const map = staticBootCaches.get(registry);
  if (!map) return undefined;
  const hit = map.get(key);
  if (!hit) return undefined;
  if (hit.appEpoch !== appEpoch || hit.schema !== schema || hit.pagesRef !== pagesRef || hit.hostPagesRef !== hostPagesRef) {
    map.delete(key);
    return undefined;
  }
  return hit;
}

export function writeStaticBootCache(registry: Registry, key: string, entry: StaticBootEntry): void {
  let map = staticBootCaches.get(registry);
  if (!map) {
    map = new Map();
    staticBootCaches.set(registry, map);
  }
  if (map.size >= STATIC_BOOT_CACHE_CAP) map.delete(map.keys().next().value!);
  map.set(key, entry);
}

/* Auto-incrementing generation per loaded AppDef object so hot-reloads never hit stale cached HTML. */
let nextAppGen = 1;
const appGens = new WeakMap<object, number>();
export function appGeneration(app: object): number {
  let gen = appGens.get(app);
  if (gen === undefined) {
    gen = nextAppGen++;
    appGens.set(app, gen);
  }
  return gen;
}

/** Strip undeclared query parameters and sort canonically so arbitrary query strings cannot bust or evict L1 LRU. */
export function canonicalCacheSearch(served: AppDef, viewKey: string | undefined, searchParams: URLSearchParams): string {
  if (!searchParams.size) return '';
  const view = viewKey && Object.hasOwn(served.views, viewKey) ? (served.views[viewKey] as unknown as Record<string, unknown>) : undefined;
  if (!view) return '';
  const allowed = new Set<string>();
  const page = view.page as { params?: readonly string[] } | undefined;
  if (page) {
    for (const p of page.params ?? []) allowed.add(p);
  } else if (Array.isArray(view.sections)) {
    if (Array.isArray(view.windows) && view.windows.length) allowed.add('period');
    if (Array.isArray(view.filters)) for (const f of view.filters) if (typeof f === 'string') allowed.add(f);
    for (const list of [view.sections, view.aside]) {
      if (!Array.isArray(list)) continue;
      for (const sec of list as Array<{ windowKey?: unknown }>) {
        if (typeof sec?.windowKey === 'string') allowed.add(`period.${sec.windowKey}`);
      }
    }
  } else if (typeof view.table === 'string') {
    if (Array.isArray(view.tabs) && view.tabs.length) allowed.add('tab');
    if (Array.isArray(view.filters)) {
      for (const f of view.filters) if (typeof f === 'string') allowed.add(filterAddressWord(f));
    }
    allowed.add('search');
    allowed.add('sort');
    allowed.add('q');
  }
  if (!allowed.size) return '';
  const kept: Array<[string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    if (allowed.has(k)) kept.push([k, v]);
  }
  if (!kept.length) return '';
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonical = new URLSearchParams(kept).toString();
  return canonical ? `?${canonical}` : '';
}

/** A detached, credential-free request snapshot for rendering publicly cacheable HTML and SWR refreshes. */
export function anonymousRequest(ctx: GatedContext, urlOverride?: string): IncomingMessage {
  const headers: Record<string, string | string[] | undefined> = { ...ctx.req.headers };
  delete headers.cookie;
  delete headers.authorization;
  if (ctx.bound.identityHeader) delete headers[ctx.bound.identityHeader.toLowerCase()];
  return {
    method: 'GET',
    url: urlOverride ?? ctx.req.url ?? ctx.path,
    headers,
    httpVersion: ctx.req.httpVersion,
    httpVersionMajor: ctx.req.httpVersionMajor,
    httpVersionMinor: ctx.req.httpVersionMinor,
    socket: {
      remoteAddress: ctx.req.socket?.remoteAddress,
      remotePort: ctx.req.socket?.remotePort,
      remoteFamily: ctx.req.socket?.remoteFamily,
    },
  } as unknown as IncomingMessage;
}

/** Detached, credential-free loopback so first-paint reads on cached public pages never carry session cookies. */
export function anonymousLoopback(dispatch: HandleDispatch, ctx: GatedContext, pages: PageDef[]): Loop {
  const anonCtx = { ...ctx, req: anonymousRequest(ctx) } as GatedContext;
  return loopback(dispatch, anonCtx, pages, undefined, true);
}

/**
 * What a link preview reads of a public page (clientHttp.ts socialMeta):
 * absolute addresses, from the origin this request was made to — a
 * white-label host's page names its own host. The picture is the page's
 * share card (shareCard.ts), drawn from these same words in the App's look,
 * except on a record with a photo of its own, which is the better picture of
 * it; where this server draws no card, the page's first photo, at the width
 * previews draw, or none.
 */
export async function socialHead(
  ctx: RequestContext,
  head: ShellHead | undefined,
  branding: BrandingPresentation | undefined,
): Promise<{ social?: SocialHead }> {
  const origin = head?.canonical && head.title && head.site ? requestOrigin(ctx.req, ctx.bound) : undefined;
  if (!origin || !head?.canonical || !head.title || !head.site) return {};
  const image = head.page?.image;
  const title = socialTitle(head);
  const description = head.page?.description?.slice(0, 300);
  const explicitImage = head.seoImage
    ? {
        image: head.seoImage.src.startsWith('/') ? `${origin}${head.seoImage.src}` : head.seoImage.src,
        ...(head.seoImage.alt ? { imageAlt: head.seoImage.alt } : {}),
      }
    : undefined;
  const photo = image ? { image: `${origin}${image.src.replace(/&variant=[^&]*/, '')}&w=1280`, imageAlt: image.alt } : undefined;
  const app = ctx.signedIn?.app.app;
  const card =
    app && !explicitImage && !(photo && head.page?.room?.kind === 'record') && !loadedShareCard?.shareCardUnavailable()
      ? await (loadedShareCard ? Promise.resolve(loadedShareCard) : loadShareCard())
          .then(({ shareCard, shareCardImage, shareCardUnavailable }) =>
            shareCardUnavailable()
              ? undefined
              : shareCardImage(
                  origin,
                  ctx.mount,
                  head.canonical!,
                  shareCard({
                    site: head.site!,
                    title,
                    ...(description ? { summary: description } : {}),
                    ui: app.ui,
                    ...(branding ? { branding } : {}),
                  }),
                  catalogLocales(app).length > 1 ? requestLocale(app, { visitor: true, req: ctx.req }) : undefined,
                ),
          )
          .catch(() => undefined)
      : undefined;
  return {
    social: {
      url: origin + outward(ctx.mount, head.canonical),
      title,
      site: head.site,
      type: head.seoType ?? (head.page?.room?.kind === 'record' ? 'article' : 'website'),
      ...(description ? { description } : {}),
      ...(explicitImage ?? (card ? { image: card, imageAlt: title } : (photo ?? {}))),
    },
  };
}

/** A page's name as a preview says it: the landing's heading, else the title without the site after it, which the preview says on its own line. */
const socialTitle = (head: ShellHead) =>
  head.headline ?? (head.title!.endsWith(` · ${head.site}`) ? head.title!.slice(0, -(head.site!.length + 3)) : head.title!);

/**
 * `/api/og?path=…&v=…`: the card of the public page at `path`, read as the
 * public principal whoever asks — the head the page's signed-out visitor is
 * given, and the branding they are shown — so a signed-in member's grants
 * never reach a picture anyone may fetch.
 */
export async function shareCardRoute(ctx: GatedContext): Promise<void> {
  const { cardRequest, sendShareCard, shareCard } = await loadShareCard();
  const asked = ctx.req.method === 'GET' || ctx.req.method === 'HEAD' ? cardRequest(ctx.url) : undefined;
  const app = ctx.signedIn?.app.app;
  let card;
  if (asked && app) {
    /* Said in the locale the card's address names, or the App's own: never the fetcher's Accept-Language, so one
       address is one picture to every cache (shareCard.ts shareCardImage). The request itself is asked, as its host
       mapping is kept by it; its headers are its own again once the card's words are read. */
    const sent = ctx.req.headers;
    const { 'accept-language': _asked, ...headers } = sent;
    ctx.req.headers = asked.locale ? { ...headers, 'accept-language': asked.locale } : headers;
    try {
      const visitor = { ...ctx, identity: {}, path: asked.inside.pathname, url: asked.inside };
      const head = await publicHead(visitor, true).catch(() => undefined);
      if (head?.title && head.site && head.canonical && !head.redirect) {
        const branding = await requestRecordBranding(visitor, undefined, true).catch(() => undefined);
        const description = head.page?.description?.slice(0, 300);
        card = shareCard({
          site: head.site,
          title: socialTitle(head),
          ...(description ? { summary: description } : {}),
          ui: app.ui,
          ...(branding ? { branding } : {}),
        });
      }
    } finally {
      ctx.req.headers = sent;
      unvaryOnLanguage(ctx.res);
    }
  }
  if (ctx.res.destroyed || ctx.res.writableEnded) return;
  return sendShareCard(ctx.req, ctx.res, card, asked?.version);
}

/**
 * The dispatcher, asked by the server on a page's behalf (firstPaint.ts):
 * the whole of `handle` — the gate, the row policy, the routes — for the
 * request a fetch from that page would make, answered into memory.
 */
export function loopback(
  dispatch: HandleDispatch,
  ctx: GatedContext,
  pages: PageDef[],
  mark?: WeakSet<IncomingMessage>,
  detached = false,
): Loop {
  // Snapshot headers and peer socket info upfront so detached background runs stay valid after the 202 response closes.
  const sourceReq: IncomingMessage = detached
    ? ({
        headers: { ...ctx.req.headers },
        httpVersion: ctx.req.httpVersion,
        httpVersionMajor: ctx.req.httpVersionMajor,
        httpVersionMinor: ctx.req.httpVersionMinor,
        socket: {
          remoteAddress: ctx.req.socket?.remoteAddress,
          remotePort: ctx.req.socket?.remotePort,
          remoteFamily: ctx.req.socket?.remoteFamily,
        },
      } as unknown as IncomingMessage)
    : ctx.req;
  return async (method, target, body, signal) => {
    if (signal?.aborted || (!detached && ctx.res.destroyed)) return undefined;
    const form = /^\/api\/forms\/([a-z0-9][a-z0-9-]{0,63})(?:\?|$)/.exec(target);
    if (method === 'GET' && form && ctx.policy?.publicPlacement?.isPlacedForm(form[1])) return undefined;
    const request = loopbackRequest(sourceReq, method, target, body);
    mark?.add(request);
    inheritTenantHostIntent(ctx.req, request);
    const reply = new CapturedReply();
    // Routes cancel their reads on response close, just as for a disconnected fetch.
    const cancel = () => {
      request.destroy();
      reply.destroy();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (!detached) ctx.res.once('close', cancel);
    try {
      await dispatch(request, reply.asResponse(), new URL(target, 'http://localhost'), {
        registry: ctx.registry,
        views: ctx.configViews,
        configPath: ctx.configPath,
        bound: ctx.bound,
        queries: ctx.configQueries,
        pages,
        layouts: ctx.configLayouts,
        apps: ctx.appHosts,
        commands: ctx.commands,
        policy: ctx.policy,
        policyUnavailable: ctx.policyUnavailable,
        diagnostics: ctx.diagnostics,
        jobs: ctx.jobs,
        mount: ctx.mount,
      });
    } catch {
      return undefined;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (!detached) ctx.res.off('close', cancel);
    }
    if (reply.destroyed || signal?.aborted) return undefined;
    const answer = reply.answer();
    if (!answer) return undefined;
    const account = reply.getHeader('x-mistri-account');
    return {
      ...answer,
      ...(typeof account === 'string' ? { account } : {}),
      carriable: !reply.hasHeader('set-cookie') && !reply.hasHeader('x-mistri-search'),
    };
  };
}

/** Detached unauthenticated loopback for signed inbound webhooks (carries host only, never session cookies). */
export function webhookLoopback(
  dispatch: HandleDispatch,
  req: IncomingMessage,
  serving: Serving,
  appHosts: AppHost[] | undefined,
  pages: PageDef[],
): Loop {
  const bound = serving.bound ?? { host: '127.0.0.1', port: 4111 };
  const sourceReq = {
    headers: { host: req.headers.host ?? `${bound.host}:${bound.port}` },
    httpVersion: req.httpVersion,
    httpVersionMajor: req.httpVersionMajor,
    httpVersionMinor: req.httpVersionMinor,
    socket: {
      remoteAddress: req.socket?.remoteAddress ?? '127.0.0.1',
      remotePort: req.socket?.remotePort ?? 0,
      remoteFamily: req.socket?.remoteFamily ?? 'IPv4',
    },
  } as unknown as IncomingMessage;
  return async (method, target, body, signal) => {
    if (signal?.aborted) return undefined;
    const request = loopbackRequest(sourceReq, method, target, body);
    const reply = new CapturedReply();
    const cancel = () => {
      request.destroy();
      reply.destroy();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await dispatch(request, reply.asResponse(), new URL(target, 'http://localhost'), {
        ...serving,
        pages,
        apps: appHosts,
      });
    } catch {
      return undefined;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    if (reply.destroyed || signal?.aborted) return undefined;
    const answer = reply.answer();
    return answer ? { ...answer, carriable: false } : undefined;
  };
}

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
export function pageAssetFor(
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

/** In-process loopback reader for SSR of public custom pages, forwarding per-page headers like `x-mistri-page`. */
export function ssrLoopback(dispatch: HandleDispatch, ctx: GatedContext, pages: PageDef[], anonymous = false) {
  const sourceReq = anonymous ? anonymousRequest(ctx) : ctx.req;
  return async (
    method: 'GET' | 'POST',
    target: string,
    body?: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: unknown }> => {
    if ((!anonymous && ctx.res.destroyed) || signal?.aborted) return { status: 503, body: {} };
    const request = loopbackRequest(sourceReq, method, target, body as Record<string, unknown> | undefined);
    if (headers) {
      for (const [name, value] of Object.entries(headers)) request.headers[name.toLowerCase()] = value;
    }
    inheritTenantHostIntent(ctx.req, request);
    const reply = new CapturedReply();
    let onAbort: (() => void) | undefined;
    try {
      const work = dispatch(request, reply.asResponse(), new URL(target, 'http://localhost'), {
        registry: ctx.registry,
        views: ctx.configViews,
        configPath: ctx.configPath,
        bound: ctx.bound,
        queries: ctx.configQueries,
        pages,
        layouts: ctx.configLayouts,
        apps: ctx.appHosts,
        commands: ctx.commands,
        policy: ctx.policy,
        policyUnavailable: ctx.policyUnavailable,
        diagnostics: ctx.diagnostics,
        jobs: ctx.jobs,
        mount: ctx.mount,
      });
      if (signal) {
        const aborted = new Promise<'aborted'>((resolve) => {
          if (signal.aborted) {
            resolve('aborted');
            return;
          }
          onAbort = () => resolve('aborted');
          signal.addEventListener('abort', onAbort, { once: true });
        });
        const winner = await Promise.race([work.then(() => 'done' as const), aborted]);
        if (winner === 'aborted') {
          void work.catch(() => {});
          return { status: 503, body: {} };
        }
      } else {
        await work;
      }
    } catch {
      return { status: 500, body: {} };
    } finally {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    }
    const answer = reply.answer();
    return answer ? { status: answer.status, body: answer.body } : { status: 500, body: {} };
  };
}
