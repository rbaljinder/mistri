/**
 * The public pages, drawn on the server: what a search engine, a link
 * preview and a reader without scripts get as HTML (server/publicRender.ts
 * loads this module and splices its output into the content pane).
 *
 * Four kinds, and only public ones; a signed-in screen is always the
 * client's to draw:
 *
 *   landing   `/{app}/welcome`: LandingSurface, the very component the
 *             public chunk draws, from the same answer the page carries in
 *             its data block (firstPaint.ts), so the client takes the
 *             server's markup over in place (`hydrateRoot`, mount.tsx).
 *   form      `/{app}/form/{id}`: FormSurface as it opens, the same way.
 *   room      a signed-out visitor's list or record (`auth.public`): a plain
 *             document (PublicRoom.tsx) the App's own room replaces when it
 *             boots, behind the startup hold, so nothing a reader sees moves.
 *   page      a signed-out visitor's custom `definePage({ public: true })`
 *             (home, directory, article, detail, storefront, etc.): rendered
 *             through the SSR `UiHost` with a fast prefetch pass so data,
 *             photographs, formatted values, and `ui.site` chrome arrive in
 *             the very first HTML response.
 *
 * Drawn with React's streaming renderer and collected whole: nothing in
 * these trees suspends, so the stream is one piece, and the page that
 * carries it is itself streamed (clientHttp.ts). Built for Node with React
 * inside (config/vite.ssr.config.ts), so an install needs no React of its own;
 * under tsx the server loads the same module through Vite (devclient.ts). Never part of
 * the client bundle.
 */
import { PageReadUnavailable } from '@mistriwork/engine/shared/pageReadUnavailable.js';
import * as React from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import { createElement, type ReactNode } from 'react';
import { renderToPipeableStream, renderToString } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ComponentStyleScope, installSurfaceSeam, UiKitProvider, UiSurfaceSeamContext, type UiKit } from '@mistriwork/ui';
import type { AppLanding } from '../../shared/app.js';
import { parsePageSeo } from '../../shared/appPublicCache.js';
import { serializeSsrHydration } from '../../shared/ssrHydration.js';
import { outward, readMountJson } from '@mistriwork/engine/shared/mount.js';
import type { PublicRoom as Room } from '../../shared/publicDocument.js';
import type { LandingSurface } from '@mistriwork/kit/client/components/LandingSurface.js';
import { AppFooter } from '@mistriwork/kit/client/components/AppFooter.js';
import { rooted } from '@mistriwork/kit/client/components/mount.js';
import { installShell } from '@mistriwork/kit/client/shellMode.js';
import { installLanguageReader, preloadMessageLanguage } from '@mistriwork/kit/client/messages.js';
import type { FormPresentation } from '../components/FormSurface.js';
import { SiteHeader } from '../components/SiteHeader.js';
import { say as saySiteHeader } from '../copy/components/components/SiteHeader.js';
import { UiHostContext, UiPageContext, UiParamKindsContext } from '../components/sdk/context.js';
import { pageLoadKey, pageLoadPlace } from '../components/sdk/hooks.js';
import * as sdkUi from '../components/sdk/index.js';
import * as sdkPage from '../components/sdk/page.js';
import { registerPageBlocks } from '../components/sdk/pageBlocks.js';
import { mistriSurfaceSeam } from '../components/sdk/seam.js';
import { currentFormat, withFormat, withMount } from './requestMount.js';
import {
  createSsrPageHost,
  getCachedSsrPageComponent,
  loadSsrPageComponent,
  ssrCodeKey,
  type SsrLearnedPrefetchEntry,
  type SsrPageInput,
} from './pageHost.js';

type LandingApp = Parameters<typeof LandingSurface>[0]['app'];

const EMPTY_UI_KIT: UiKit = Object.freeze({});
const EMPTY_PARAM_KINDS: Readonly<Record<string, never>> = Object.freeze({});
const NOOP_REFRESH = () => {};

export type PublicRenderInput =
  | { kind: 'landing'; mount: string; app: LandingApp; landing: AppLanding; uiKit?: UiKit }
  | { kind: 'form'; mount: string; app: { id: string; name: string }; form: FormPresentation; uiKit?: UiKit }
  | { kind: 'room'; mount: string; room: Room; uiKit?: UiKit }
  | SsrPageInput;

interface Chunked {
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: 'end' | 'error', listener: (error?: unknown) => void): unknown;
}

const stream = (
  globalThis as unknown as { process?: { getBuiltinModule?: (name: string) => { PassThrough: new () => Chunked } } }
).process?.getBuiltinModule?.('node:stream');

/** How long a buffered render may take before it is abandoned and the page goes without it. */
const MOST_MS = 2_000;
/** How long a progressive streaming `<Suspense>` render may stay open before aborting unresolved boundaries. */
const STREAM_MOST_MS = 10_000;
const PREFETCH_PASSES = 2;

let ssrBaseInstalled = false;
const ssrSurfacePromises = new Map<string, Promise<unknown>>();
const ssrResolvedBlocks = new Set<string>();
type HostModules = Readonly<Record<string, unknown>>;
const ssrHostModulesCache = new Map<string, HostModules>();
const pendingHostModules = new Map<string, Promise<HostModules>>();
const SSR_HOST_MODULES_CAP = 64;
const ssrPreloadedLocales = new Set<string>();
const ssrPrefetchPlans = new Map<string, readonly SsrLearnedPrefetchEntry[]>();
const SSR_PREFETCH_PLANS_CAP = 128;

const OPTIONAL_SURFACES: ReadonlyArray<{ spec: string; file: string; load: () => Promise<unknown> }> = [
  { spec: '@mistriwork/mistri/behaviors', file: 'behaviors.js', load: () => import('../components/sdk/behaviors.js') },
  { spec: '@mistriwork/mistri/primitives', file: 'primitives.js', load: () => import('../components/sdk/primitives.js') },
  { spec: '@mistriwork/mistri/charts', file: 'charts.js', load: () => import('../components/sdk/charts.js') },
  { spec: '@mistriwork/mistri/views', file: 'views.js', load: () => import('../components/sdk/views.js') },
];

// Concurrent first requests for the same compiled page share module loading.
// Keep request data, locale and rendering outside the shared promise.
function getSsrHostModules(sources: readonly string[], cacheKey: string): Promise<HostModules> {
  const pending = pendingHostModules.get(cacheKey);
  if (pending) return pending;
  const loading = loadSsrHostModules(sources)
    .then((modules) => {
      if (ssrHostModulesCache.size >= SSR_HOST_MODULES_CAP) ssrHostModulesCache.delete(ssrHostModulesCache.keys().next().value!);
      ssrHostModulesCache.set(cacheKey, modules);
      return modules;
    })
    .finally(() => pendingHostModules.delete(cacheKey));
  pendingHostModules.set(cacheKey, loading);
  return loading;
}

async function loadSsrHostModules(sources: readonly string[]): Promise<HostModules> {
  if (!ssrBaseInstalled) {
    installSurfaceSeam(mistriSurfaceSeam);
    installShell({ format: () => currentFormat() });
    installLanguageReader(() => currentFormat()?.locale);
    registerPageBlocks(() => import('../components/sdk/blocks.js'));
    ssrBaseInstalled = true;
  }
  const neededSurfaces = OPTIONAL_SURFACES.filter((surface) => sources.some((s) => s.includes(surface.spec) || s.includes(surface.file)));
  const needsAllBlocks = sources.some((s) => /\*\s+as\s+[A-Za-z_$]/.test(s));
  const [loadedSurfaces] = await Promise.all([
    Promise.all(
      neededSurfaces.map(async (surface) => {
        let promise = ssrSurfacePromises.get(surface.spec);
        if (!promise) {
          promise = surface.load();
          ssrSurfacePromises.set(surface.spec, promise);
          promise.catch(() => {
            if (ssrSurfacePromises.get(surface.spec) === promise) ssrSurfacePromises.delete(surface.spec);
          });
        }
        return [surface.spec, await promise] as const;
      }),
    ),
    Promise.all(
      Object.entries(sdkPage).flatMap(([exportName, val]) => {
        const maybe = val as { ready?: () => Promise<void> } | null;
        if (typeof maybe?.ready !== 'function' || ssrResolvedBlocks.has(exportName)) return [];
        if (!needsAllBlocks && !sources.some((s) => s.includes(exportName))) return [];
        return [
          maybe
            .ready()
            .then(() => {
              ssrResolvedBlocks.add(exportName);
            })
            .catch(() => undefined),
        ];
      }),
    ),
  ]);
  const modules: Record<string, unknown> = {
    react: React,
    'react/jsx-runtime': JsxRuntime,
    'react-dom': ReactDOM,
    '@mistriwork/mistri/ui': sdkUi,
    '@mistriwork/mistri/page': sdkPage,
  };
  for (const [spec, mod] of loadedSurfaces) modules[spec] = mod;
  return Object.freeze(modules);
}

function renderStream(mountJsonText: string, element: ReactNode, signal?: AbortSignal): Promise<string> {
  if (!stream) return Promise.reject(new Error('The server renderer runs only on Node.'));
  if (signal?.aborted) return Promise.reject(new Error('The public render was cancelled.'));
  return new Promise<string>((done, fail) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    };
    const resolve = (html: string) => {
      cleanup();
      done(html);
    };
    const reject = (error: unknown) => {
      cleanup();
      fail(error);
    };
    const sink = new stream.PassThrough();
    const parts: string[] = [];
    const decoder = new TextDecoder();
    sink.on('data', (chunk) => parts.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })));
    sink.on('end', () => resolve(parts.join('') + decoder.decode()));
    sink.on('error', reject);
    let failed: unknown;
    const rendering = withMount(readMountJson(mountJsonText), () =>
      renderToPipeableStream(element, {
        onAllReady: () => (failed ? reject(failed) : rendering.pipe(sink as never)),
        onShellError: reject,
        onError: (error) => {
          failed ??= error;
        },
      }),
    );
    if (signal) {
      onAbort = () => {
        rendering.abort();
        reject(new Error('The public render was cancelled.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      rendering.abort();
      reject(new Error('The public render took too long.'));
    }, MOST_MS);
  });
}

function ssrRooted(tree: ReactNode, uiKit?: UiKit): ReactNode {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  return rooted(createElement(UiKitProvider, { kit: uiKit ?? EMPTY_UI_KIT, alone: true }, tree), client);
}

async function syncTree(input: Exclude<PublicRenderInput, SsrPageInput>): Promise<ReactNode> {
  if (input.kind === 'landing') {
    const { LandingSurface } = await import('@mistriwork/kit/client/components/LandingSurface.js');
    return ssrRooted(createElement(LandingSurface, { landing: input.landing, app: input.app }), input.uiKit);
  }
  if (input.kind === 'form') {
    const { FormSurface } = await import('../components/FormSurface.js');
    return ssrRooted(
      createElement(FormSurface, {
        form: input.form,
        appName: input.app.name,
        review: Boolean(input.form.steps?.length),
        visitor: { app: input.app.id },
        held: { form: input.form.id },
        submit: () => Promise.reject(new Error('Not in the page yet.')),
      }),
      input.uiKit,
    );
  }
  const { PublicRoom } = await import('./PublicRoom.js');
  return createElement(UiKitProvider, { kit: input.uiKit ?? EMPTY_UI_KIT, alone: true }, createElement(PublicRoom, { room: input.room }));
}

interface PreparedPublicPage {
  mount: ReturnType<typeof readMountJson>;
  format: { locale?: string; currency?: string; timezone?: string; clockZone?: string } | null;
  controller: AbortController;
  buildElement: () => ReactNode;
  cleanup: () => void;
  readyHtml?: string;
  hydrationState?: string;
}

async function preparePublicPage(input: SsrPageInput, timeoutMs: number): Promise<PreparedPublicPage> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const onParentAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timeout);
    if (input.signal) input.signal.removeEventListener('abort', onParentAbort);
  };
  const mount = readMountJson(input.mount);
  const ui = input.app.ui as { locale?: string; currency?: string; timezone?: string; clockZone?: string } | undefined;
  const format = ui
    ? {
        ...(ui.locale ? { locale: ui.locale } : {}),
        ...(ui.currency ? { currency: ui.currency } : {}),
        ...(ui.timezone ? { timezone: ui.timezone } : {}),
        ...(ui.clockZone ? { clockZone: ui.clockZone } : {}),
      }
    : null;
  try {
    return await withMount(mount, () =>
      withFormat(format, async () => {
        if (controller.signal.aborted) throw new Error('The public render was cancelled.');
        // A reload can change imports without changing byte length or layout IDs.
        const pageKey = `${input.app.id}\0${input.viewKey}\0${ssrCodeKey(input.code, input.chunks)}`;
        const hostKey = input.layouts?.length ? `${pageKey}\0${input.layouts.map((layout) => ssrCodeKey(layout.code)).join(',')}` : pageKey;
        const localeKey = format?.locale ?? '';
        let hostModules = ssrHostModulesCache.get(hostKey);
        const needLocale = !ssrPreloadedLocales.has(localeKey);
        if (!hostModules || needLocale) {
          const [resolvedHost] = await Promise.all([
            hostModules ??
              getSsrHostModules(
                [
                  input.code,
                  ...(input.layouts ? input.layouts.map((l) => l.code) : []),
                  ...(input.chunks ? Object.values(input.chunks) : []),
                ],
                hostKey,
              ),
            needLocale
              ? preloadMessageLanguage(format?.locale).then(() => {
                  ssrPreloadedLocales.add(localeKey);
                })
              : Promise.resolve(),
          ]);
          hostModules = resolvedHost;
        }
        if (controller.signal.aborted) throw new Error('The public render was cancelled.');
        timeout = setTimeout(() => controller.abort(), timeoutMs);
        let PageComponent = getCachedSsrPageComponent(input.code, hostModules, input.chunks);
        let loadedLayouts: Array<{ id: string; Component: React.ComponentType<Record<string, unknown>> }> | undefined;
        if (!input.layouts?.length) {
          loadedLayouts = [];
        } else {
          const cachedLayouts: Array<{ id: string; Component: React.ComponentType<Record<string, unknown>> }> = [];
          let allCached = true;
          for (const layout of input.layouts) {
            const comp = getCachedSsrPageComponent(layout.code, hostModules, input.chunks);
            if (!comp) {
              allCached = false;
              break;
            }
            cachedLayouts.push({ id: layout.id, Component: comp });
          }
          if (allCached) loadedLayouts = cachedLayouts;
        }
        if (!PageComponent || !loadedLayouts) {
          const [resolvedPage, resolvedLayouts] = await Promise.all([
            PageComponent ? Promise.resolve(PageComponent) : loadSsrPageComponent(input.code, hostModules, input.chunks),
            loadedLayouts
              ? Promise.resolve(loadedLayouts)
              : Promise.all(
                  (input.layouts ?? []).map(async (layout) => ({
                    id: layout.id,
                    Component: await loadSsrPageComponent(layout.code, hostModules, input.chunks),
                  })),
                ),
          ]);
          PageComponent = resolvedPage;
          loadedLayouts = resolvedLayouts;
        }
        if (controller.signal.aborted) throw new Error('The public render was cancelled.');
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false, staleTime: Infinity } },
        });
        const { host, frame, drain, resolveSiteLinkHref, prewarm, discovered, markAccessed, wasAccessed } = createSsrPageHost(
          input,
          queryClient,
          controller.signal,
          mount,
        );
        const placeShape = Object.keys(input.place).sort().join(',');
        const prefetchPlanKey = `${hostKey}\0${input.signedIn ? '1' : '0'}\0${placeShape}`;
        const learnedPlan = ssrPrefetchPlans.get(prefetchPlanKey);

        /* Preload the page's primary loader (`data`), declarative `record`, and/or declarative `rows` in parallel. */
        type RuntimeRowsEntry = {
          where?:
            | Readonly<Record<string, unknown>>
            | ((ctx: { params: Readonly<Record<string, string>> }) => Readonly<Record<string, unknown>> | false | undefined);
        };
        const pageDef = (
          PageComponent as {
            definition?: {
              seo?: unknown;
              rows?: RuntimeRowsEntry | Readonly<Record<string, RuntimeRowsEntry>>;
            };
          }
        ).definition;
        const recQuery = input.page.recordQuery;
        const rowsQuery = input.page.rowsQuery;
        const resolveRecordLookup = (): { natural?: string; value: string | number } | undefined => {
          if (!recQuery) return undefined;
          const raw = input.place[recQuery.param];
          if (raw === undefined || raw === '') return undefined;
          const table = input.schema.tables.find((t) => t.id === recQuery.from || t.name === recQuery.from);
          const pkCol = table?.columns.find((c) => c.primaryKey)?.name;
          const declaredAddress = table ? input.app.resources[table.id]?.address : undefined;
          const naturalCol =
            declaredAddress && declaredAddress !== pkCol && table?.columns.some((c) => c.name === declaredAddress)
              ? declaredAddress
              : undefined;
          const colMeta = (naturalCol ?? pkCol) ? table?.columns.find((c) => c.name === (naturalCol ?? pkCol)) : undefined;
          const numericCol = colMeta ? /int|num|dec|real|float|double/i.test(colMeta.type) : false;
          if (naturalCol) {
            if (numericCol) {
              if (!/^\d+$/.test(raw)) return undefined;
              const n = Number(raw);
              return { natural: naturalCol, value: Number.isSafeInteger(n) ? n : raw };
            }
            return { natural: naturalCol, value: raw };
          }
          if (numericCol) {
            const match = /^(\d+)(?:-|$)/.exec(raw);
            if (!match) return undefined;
            const digits = match[1]!;
            const n = Number(digits);
            return { value: Number.isSafeInteger(n) ? n : digits };
          }
          return { value: raw };
        };
        const recordLookup = resolveRecordLookup();
        const resolveRowsEntry = (
          spec: {
            readonly from: string;
            readonly where?: Readonly<Record<string, unknown>>;
            readonly query?: string;
            readonly show?: readonly string[];
            readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
            readonly sort?: string;
            readonly limit?: number;
          },
          runtimeEntry: RuntimeRowsEntry | undefined,
        ) => {
          if (typeof runtimeEntry?.where === 'function') {
            const out = runtimeEntry.where({ params: input.place });
            if (out === false) return { skipped: true, where: undefined as Readonly<Record<string, unknown>> | undefined };
            return { skipped: false, where: out };
          }
          return {
            skipped: false,
            where: (runtimeEntry?.where as Readonly<Record<string, unknown>> | undefined) ?? spec.where,
          };
        };
        const fetchRowsEntry = async (
          spec: {
            readonly from: string;
            readonly where?: Readonly<Record<string, unknown>>;
            readonly query?: string;
            readonly show?: readonly string[];
            readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
            readonly sort?: string;
            readonly limit?: number;
          },
          resolved: { skipped: boolean; where: Readonly<Record<string, unknown>> | undefined },
        ) => {
          if (resolved.skipped) return [];
          return host
            .rows(spec.from, {
              keys: true,
              page: input.viewKey,
              ...(resolved.where ? { where: resolved.where } : {}),
              ...(spec.query ? { query: spec.query } : {}),
              ...(spec.show ? { show: spec.show } : {}),
              ...(spec.include ? { include: spec.include } : {}),
              ...(spec.sort ? { sort: spec.sort } : {}),
              ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
            })
            .then((reply) => reply.rows)
            .catch((error) => PageReadUnavailable.fallback(error, []));
        };
        let rowsQueryCacheKey: readonly unknown[] | undefined;
        const loadInitialRows = async (): Promise<unknown> => {
          if (!rowsQuery) return undefined;
          const isMap = 'kind' in rowsQuery;
          const rawEntries = isMap ? Object.entries(rowsQuery.queries) : ([['', rowsQuery]] as const);
          const runtimeMap = isMap ? (pageDef?.rows as Readonly<Record<string, RuntimeRowsEntry>> | undefined) : undefined;
          const runtimeSingle = !isMap ? (pageDef?.rows as RuntimeRowsEntry | undefined) : undefined;
          const planned = rawEntries.map(([name, spec]) => {
            const resolved = resolveRowsEntry(spec, isMap ? runtimeMap?.[name] : runtimeSingle);
            return { name, spec, ...resolved };
          });
          rowsQueryCacheKey = [
            'mistri-page-rows',
            ...host.scope,
            input.viewKey,
            isMap,
            planned.map((e) => [
              e.name,
              e.spec.from,
              e.skipped,
              e.where ?? null,
              e.spec.query ?? null,
              e.spec.show ?? null,
              e.spec.include ?? null,
              e.spec.sort ?? null,
              e.spec.limit ?? null,
            ]),
          ];
          if (isMap) {
            const pairs = await Promise.all(planned.map(async (entry) => [entry.name, await fetchRowsEntry(entry.spec, entry)] as const));
            return Object.fromEntries(pairs);
          }
          return planned[0] ? fetchRowsEntry(planned[0].spec, planned[0]) : [];
        };
        const [initialData, initialRecord, initialRows] = await Promise.all([
          input.page.loader
            ? host.load(input.viewKey, input.place, input.page.loader).catch((error) => PageReadUnavailable.fallback(error, undefined))
            : Promise.resolve(undefined),
          recQuery && recordLookup !== undefined
            ? recordLookup.natural
              ? host
                  .rows(recQuery.from, {
                    keys: true,
                    page: input.viewKey,
                    where: { [recordLookup.natural]: recordLookup.value },
                    limit: 1,
                    ...(recQuery.show ? { show: recQuery.show } : {}),
                    ...(recQuery.include ? { include: recQuery.include } : {}),
                  })
                  .then((reply) => reply.rows[0] ?? null)
                  .catch((error) => PageReadUnavailable.fallback(error, null))
              : host
                  .record(recQuery.from, recordLookup.value, recQuery.show, {
                    page: input.viewKey,
                    ...(recQuery.include ? { include: recQuery.include } : {}),
                  })
                  .catch((error) => PageReadUnavailable.fallback(error, null))
            : Promise.resolve(null),
          loadInitialRows(),
          learnedPlan?.length ? prewarm(learnedPlan) : Promise.resolve(),
        ]);
        if (controller.signal.aborted) throw new Error('The public render was cancelled.');

        /* Seed primary page reads into queryClient under the exact keys CustomPageBody uses so client hydration skips double-fetches. */
        if (input.page.loader !== undefined && initialData !== undefined) {
          const loadKey = pageLoadKey(host.scope, input.viewKey, input.page.loader, pageLoadPlace(frame, input.page.loader));
          queryClient.setQueryData(loadKey, initialData ?? null);
          markAccessed(loadKey);
        }
        if (recQuery && recordLookup !== undefined) {
          const recKey = [
            'mistri-page-record',
            ...host.scope,
            input.viewKey,
            recQuery.from,
            recordLookup.natural ?? null,
            recordLookup.value ?? null,
            recQuery.show ?? null,
            recQuery.include ?? null,
          ];
          queryClient.setQueryData(recKey, initialRecord ?? null);
          markAccessed(recKey);
        }
        if (rowsQueryCacheKey && initialRows !== undefined) {
          queryClient.setQueryData(rowsQueryCacheKey, initialRows);
          markAccessed(rowsQueryCacheKey);
        }

        /* Co-located dynamic SEO: reuse the loader's `data`, declarative `record`, and/or `rows` with zero duplicate DB reads. */
        const seoFn = pageDef?.seo;
        if (typeof seoFn === 'function' && !input.signedIn && input.onSeo) {
          try {
            const rawSeo = seoFn({
              data: initialData ?? null,
              ...(recQuery ? { record: initialRecord ?? null } : {}),
              ...(rowsQuery ? { rows: initialRows } : {}),
              params: input.place,
            });
            if (rawSeo !== undefined && rawSeo !== null) {
              input.onSeo(parsePageSeo(rawSeo, input.viewKey));
            }
          } catch {
            /* Invalid or throwing dynamic seo() never breaks SSR HTML rendering. */
          }
        }

        const bare = input.dashboard.layout === 'bare';
        const site = !bare && !input.signedIn ? input.app.ui.site : undefined;
        const siteFooter = site?.footer;
        const footer = siteFooter
          ? {
              ...(siteFooter.text ? { text: siteFooter.text } : {}),
              ...(siteFooter.links?.length
                ? { links: siteFooter.links.map((link) => ({ label: link.label, href: resolveSiteLinkHref(link) })) }
                : {}),
            }
          : !input.signedIn
            ? input.app.ui.footer
            : undefined;
        const signInHref =
          site && (site.signIn ?? 'footer') === 'footer' ? outward(mount, `/${encodeURIComponent(input.app.id)}/sign-in`) : undefined;

        const pageProps = {
          data: initialData ?? null,
          params: input.place,
          ...(recQuery ? { record: initialRecord ?? null } : {}),
          ...(rowsQuery ? { rows: initialRows } : {}),
          props: EMPTY_PARAM_KINDS,
          refresh: NOOP_REFRESH,
          isFetching: false,
          isPlaceholderData: false,
        };
        const componentId = input.dashboard.sections[0]?.component?.id;
        let renderedPage: ReactNode = componentId
          ? createElement(
              'div',
              { className: 'custom-room', 'data-component': componentId },
              createElement(
                UiSurfaceSeamContext.Provider,
                { value: mistriSurfaceSeam },
                createElement(ComponentStyleScope.Provider, { value: componentId }, createElement(PageComponent, pageProps)),
              ),
            )
          : createElement(UiSurfaceSeamContext.Provider, { value: mistriSurfaceSeam }, createElement(PageComponent, pageProps));

        /* Wrap nested layouts outer-to-inner (`pages/_layout.tsx` -> `pages/<dir>/_layout.tsx` -> page). */
        for (let i = loadedLayouts.length - 1; i >= 0; i--) {
          const { id, Component } = loadedLayouts[i]!;
          renderedPage = createElement(
            'div',
            { className: 'custom-layout', 'data-component': id },
            createElement(
              UiSurfaceSeamContext.Provider,
              { value: mistriSurfaceSeam },
              createElement(ComponentStyleScope.Provider, { value: id }, createElement(Component, { path: input.viewKey }, renderedPage)),
            ),
          );
        }

        const buildElement = (): ReactNode =>
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(
              UiKitProvider,
              { kit: input.uiKit ?? EMPTY_UI_KIT, alone: true },
              createElement(
                UiHostContext.Provider,
                { value: host },
                createElement(
                  UiPageContext.Provider,
                  { value: frame },
                  createElement(
                    UiParamKindsContext.Provider,
                    { value: EMPTY_PARAM_KINDS },
                    createElement(
                      'div',
                      {
                        className: `page-body free-page-body${bare ? ' is-bare' : ''}`,
                        ...(site?.maxWidth
                          ? { style: { '--site-max-width': site.maxWidth === 'none' ? '100%' : site.maxWidth } as React.CSSProperties }
                          : {}),
                      },
                      site
                        ? createElement(
                            'header',
                            { className: 'ssr-site-header' },
                            createElement(SiteHeader, {
                              app: { id: input.app.id, name: input.app.name, views: input.app.views },
                              site,
                              resolveHref: resolveSiteLinkHref,
                              activeView: input.viewKey,
                            }),
                          )
                        : null,
                      createElement('section', { className: 'page-section width-full' }, renderedPage),
                      !bare && (footer || signInHref)
                        ? createElement(AppFooter, {
                            footer,
                            signInHref,
                            signInLabel: signInHref ? saySiteHeader('signIn') : undefined,
                          })
                        : null,
                    ),
                  ),
                ),
              ),
            ),
          );

        /* Adaptive single-pass prefetch: warm requests pre-run learned Pass-0 hook reads alongside primary
           loader/record/rows so pass 0 settles with zero queued reads and emits `readyHtml` in one React render.
           Cold requests (or routes with newly discovered dependent hooks) fall through cleanly to pass 2. */
        let readyHtml: string | undefined;
        let pass0Ran = false;
        for (let pass = 0; pass < PREFETCH_PASSES; pass++) {
          if (controller.signal.aborted) throw new Error('The public render was cancelled.');
          let passHtml: string | undefined;
          try {
            passHtml = renderToString(buildElement());
          } catch {
            /* Any throw or Suspense boundary during prefetch is caught; final render handles streaming or fallback. */
          }
          const ran = await drain();
          if (pass === 0 && ran) pass0Ran = true;
          if (!ran) {
            if (passHtml !== undefined && !passHtml.includes('<!--$!-->') && !passHtml.includes('<!--$?-->')) {
              readyHtml = passHtml;
            }
            break;
          }
        }

        if (pass0Ran && !controller.signal.aborted) {
          const found = discovered();
          if (found.length) {
            if (ssrPrefetchPlans.size >= SSR_PREFETCH_PLANS_CAP) {
              const oldest = ssrPrefetchPlans.keys().next().value;
              if (oldest !== undefined) ssrPrefetchPlans.delete(oldest);
            }
            ssrPrefetchPlans.set(prefetchPlanKey, [...found]);
          }
        }

        if (controller.signal.aborted) throw new Error('The public render was cancelled.');
        /* Dehydrate only public (signed-out) query results that this render actually accessed so prewarmed
           conditional reads never leak unused data into HTML. */
        let hydrationState: string | undefined;
        if (!input.signedIn) {
          const dehydrated = queryClient
            .getQueryCache()
            .getAll()
            .filter((query) => query.state.status === 'success' && query.state.data !== undefined && wasAccessed(query.queryKey))
            .map((query) => ({ queryKey: query.queryKey, data: query.state.data }));
          hydrationState = serializeSsrHydration(input.app.id, input.viewKey, dehydrated);
          if (hydrationState) input.onHydrationState?.(hydrationState);
        }
        return {
          mount,
          format,
          controller,
          buildElement,
          cleanup,
          ...(readyHtml !== undefined ? { readyHtml } : {}),
          ...(hydrationState !== undefined ? { hydrationState } : {}),
        };
      }),
    );
  } catch (error) {
    cleanup();
    if (controller.signal.aborted && !input.signal?.aborted) throw new PageReadUnavailable();
    controller.abort();
    throw error;
  }
}

async function renderPublicPage(input: SsrPageInput): Promise<string> {
  const prepared = await preparePublicPage(input, MOST_MS);
  try {
    if (prepared.readyHtml !== undefined) return prepared.readyHtml;
    return await withMount(prepared.mount, () =>
      withFormat(prepared.format, () => {
        try {
          return Promise.resolve(renderToString(prepared.buildElement()));
        } catch {
          return renderStream(input.mount, prepared.buildElement(), prepared.controller.signal);
        }
      }),
    );
  } finally {
    prepared.cleanup();
  }
}

/**
 * Progressive streaming SSR for public custom pages: flushes the initial shell on `onShellReady`
 * and streams resolved `<Suspense>` boundaries out-of-order using React's per-request CSP `nonce`.
 */
export async function renderPublicStream(
  input: SsrPageInput,
  sink: { open(kind: string): void; write(chunk: Uint8Array | string): void; state?(json: string): void },
  options: { nonce: string },
): Promise<boolean> {
  if (!stream) return false;
  const prepared = await preparePublicPage(input, STREAM_MOST_MS);
  try {
    if (prepared.controller.signal.aborted) return false;
    // When preparePublicPage already settled all queries and rendered the complete tree synchronously,
    // flush `readyHtml` directly instead of spinning up a redundant PassThrough + renderToPipeableStream pass.
    if (prepared.readyHtml !== undefined) {
      if (prepared.hydrationState) sink.state?.(prepared.hydrationState);
      sink.open('page');
      sink.write(prepared.readyHtml);
      return true;
    }
    return await withMount(prepared.mount, () =>
      withFormat(
        prepared.format,
        () =>
          new Promise<boolean>((resolve) => {
            if (prepared.controller.signal.aborted) {
              resolve(false);
              return;
            }
            let settled = false;
            let opened = false;
            const finish = (ok: boolean) => {
              if (settled) return;
              settled = true;
              prepared.controller.signal.removeEventListener('abort', onAbort);
              resolve(ok);
            };
            const pass = new stream.PassThrough();
            pass.on('data', (chunk) => sink.write(chunk));
            pass.on('end', () => finish(opened));
            pass.on('error', () => finish(opened));
            const rendering = renderToPipeableStream(prepared.buildElement(), {
              nonce: options.nonce,
              onShellReady() {
                if (prepared.controller.signal.aborted || settled) {
                  rendering.abort();
                  finish(false);
                  return;
                }
                opened = true;
                if (prepared.hydrationState) sink.state?.(prepared.hydrationState);
                sink.open('page');
                rendering.pipe(pass as never);
              },
              onShellError() {
                finish(false);
              },
              onError() {
                /* Boundary errors after shell flush are handled by React fallback markup. */
              },
            });
            const onAbort = () => {
              rendering.abort();
              if (!opened) finish(false);
            };
            prepared.controller.signal.addEventListener('abort', onAbort, { once: true });
          }),
      ),
    );
  } finally {
    prepared.cleanup();
  }
}

/** The HTML of one public page's content pane, or a refusal the server answers by sending the page without it. */
export async function renderPublic(input: PublicRenderInput): Promise<string> {
  if (input.kind === 'page') return renderPublicPage(input);
  return renderStream(input.mount, await syncTree(input));
}
