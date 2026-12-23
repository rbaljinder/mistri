/**
 * Public pages drawn on the server: which addresses get their content pane
 * as HTML, from what, and the renderer that draws it.
 *
 * A public form, the landing at `/{app}/welcome`, a signed-out visitor's
 * list or record, and a public custom `definePage({ public: true })` are what
 * a search engine, a link preview, and a first-time visitor fetch, and
 * the shell is one static page. So for those, and only those, the page
 * arrives with its content pane drawn (client/ssr/render.tsx): the landing
 * and the form from the very answer the page's data block carries
 * (http/firstPaint.ts), which the client then takes over in place; a room
 * from the words http/publicPage.ts read under the public grant; and a public
 * custom page from its compiled component, first-paint answers, and loopback
 * public reads. A signed-in reader's pages stay the client's to draw.
 *
 * The renderer is client code, so the server never imports it: from the
 * build it is dist/ssr/render.js (config/vite.ssr.config.ts, React inside); under
 * tsx, the source through Vite's server-side loader. A missing renderer or a
 * component error leaves rendering to the client. A required page read
 * that fails or times out must reach the HTTP handler so it can return 503.
 * MISTRI_SSR=0 disables server rendering.
 */
import { PageReadUnavailable } from '@mistriwork/engine/shared/pageReadUnavailable.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FROM_SOURCE, SOURCE_CLIENT, devClient } from '@mistriwork/engine/server/devclient.js';
import { readKey } from '@mistriwork/engine/shared/firstPaint.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { StreamPaneWriter } from '@mistriwork/engine/server/clientHttp.js';
import { CLIENT_FILES } from './clientFiles.js';
import type { PublicRoom } from '../shared/publicDocument.js';
import type { AppPayloadApp } from '../shared/appPayload.js';
import { readAppSegments } from '../shared/appAddress.js';
import { publicAddressBook } from './http/publicPage.js';
import { componentChunks, componentCode, type CompiledComponents } from './app/appComponents.js';

import type { AppPageSeo } from '../shared/appPublicCache.js';

type PublicPageReader = (
  method: 'GET' | 'POST',
  target: string,
  body?: unknown,
  headers?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<{ status: number; body: unknown }>;

type PageRenderInput = {
  kind: 'page';
  mount: string;
  app: AppPayloadApp;
  schema: DatabaseSchema;
  viewKey: string;
  dashboard: unknown;
  page: unknown;
  place: Record<string, string>;
  code: string;
  layouts?: ReadonlyArray<{ id: string; code: string }>;
  chunks?: Readonly<Record<string, string>>;
  answers?: Readonly<Record<string, { body: unknown }>>;
  read: PublicPageReader;
  signedIn?: boolean;
  onSeo?: (seo: AppPageSeo) => void;
  onHydrationState?: (json: string) => void;
  signal?: AbortSignal;
};

/** What the renderer is asked to draw (client ssr/render.tsx, PublicRenderInput). */
type RenderInput =
  | { kind: 'landing'; mount: string; app: unknown; landing: unknown }
  | { kind: 'form'; mount: string; app: unknown; form: unknown }
  | { kind: 'room'; mount: string; room: PublicRoom }
  | PageRenderInput;

/** A content pane the server drew, its kind (`data-ssr` on the pane), any dynamic SEO computed from its loader, and optional dehydrated query state. */
export interface DrawnPane {
  kind: RenderInput['kind'];
  html: string;
  seo?: AppPageSeo;
  ssrState?: string;
}

type Renderer = (input: RenderInput) => Promise<string>;
type StreamRenderer = (input: PageRenderInput, sink: StreamPaneWriter, options: { nonce: string }) => Promise<boolean>;
type RendererModule = { renderPublic?: Renderer; renderPublicStream?: StreamRenderer };

/* The renderer's source is this package's; Vite, rooted at the kit's page, loads it by its path. */
const SOURCE = fileURLToPath(new URL('../client/ssr/render.tsx', import.meta.url));
/* The built renderer beside the built server; under tsx with the built client, the one `npm run build` left in dist/. */
const BUILT = new URL(FROM_SOURCE ? '../../dist/ssr/render.js' : '../ssr/render.js', import.meta.url);

let built: Promise<RendererModule | undefined> | undefined;

async function rendererModule(base: string): Promise<RendererModule | undefined> {
  if (SOURCE_CLIENT) {
    const vite = await devClient(CLIENT_FILES, base);
    const module = await vite.ssrLoadModule?.(SOURCE);
    return module as RendererModule | undefined;
  }
  built ??= import(pathToFileURL(fileURLToPath(BUILT)).href).then(
    (module: RendererModule) => module,
    () => undefined,
  );
  return built;
}

/** Pre-warm the built SSR renderer in the background during server boot so the first public page does not pay cold React/SSR module parse time. */
export function warmPublicRenderer(): void {
  if (SOURCE_CLIENT || process.env.MISTRI_SSR === '0') return;
  void rendererModule('').catch(() => {});
}

async function draw(input: RenderInput, base: string): Promise<DrawnPane | undefined> {
  if (process.env.MISTRI_SSR === '0') return undefined;
  try {
    const mod = await rendererModule(base);
    if (!mod?.renderPublic) return undefined;
    let dynamicSeo: AppPageSeo | undefined;
    let ssrState: string | undefined;
    const renderInput: RenderInput =
      input.kind === 'page'
        ? {
            ...input,
            onSeo: (resolved) => {
              dynamicSeo = resolved;
            },
            onHydrationState: (json) => {
              ssrState = json;
            },
          }
        : input;
    const html = await mod.renderPublic(renderInput);
    return html ? { kind: input.kind, html, ...(dynamicSeo ? { seo: dynamicSeo } : {}), ...(ssrState ? { ssrState } : {}) } : undefined;
  } catch (error) {
    return PageReadUnavailable.fallback(error, undefined);
  }
}

/* The addresses the client's public chunk draws (clientSurface.ts, client publicRoutes.js): the landing for anyone, and a public form as it opens — not its status check or account screen, which ask who is here. */
const WELCOME = /^\/([^/@~]+)\/welcome\/?$/;
const FORM = /^\/([^/@~]+)\/form\/([a-z0-9][a-z0-9-]{0,63})\/?$/;

const decoded = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
};

interface PublicPageContext {
  appId: string;
  search: string;
  components?: CompiledComponents;
  read: PublicPageReader;
  /** True for anonymous visitors; false for signed-in users (SSR runs strictly against their projected App & session). */
  visitor: boolean;
  /** Aborted when the client disconnects before the HTML response finishes. */
  signal?: AbortSignal;
}

/** Resolve which custom `definePage` (if any) a path opens, along with its initial address params. */
function resolveCustomPage(
  app: AppPayloadApp,
  schema: DatabaseSchema,
  path: string,
  search: string,
  visitor: boolean,
):
  | {
      viewKey: string;
      dashboard: Record<string, unknown>;
      page: Record<string, unknown>;
      componentId: string;
      layoutIds: string[];
      place: Record<string, string>;
    }
  | undefined {
  const segments = path.split('/').filter(Boolean).slice(1);
  let viewKey: string | undefined;
  let routePlace: Record<string, string> | undefined;
  if (!segments.length) {
    viewKey = app.home;
  } else {
    const book = publicAddressBook(app, schema);
    const parsed = readAppSegments(book, segments);
    if (parsed?.kind === 'route' && parsed.target.kind === 'dashboard') {
      viewKey = parsed.target.view;
      if (parsed.params) routePlace = { ...parsed.params };
    } else if (parsed?.kind === 'record' && parsed.target.kind === 'dashboard') {
      viewKey = parsed.target.view;
      routePlace = parsed.params ? { ...parsed.params } : {};
      if (parsed.natural) {
        const param = parsed.target.recordParam ?? parsed.natural.column;
        routePlace[param] = parsed.natural.value;
        if (parsed.natural.column !== param) routePlace[parsed.natural.column] = parsed.natural.value;
      } else {
        const pkVal = Object.values(parsed.key)[0];
        if (pkVal !== undefined && pkVal !== null) {
          const param = parsed.target.recordParam ?? Object.keys(parsed.key)[0] ?? 'id';
          routePlace[param] = String(pkVal);
        }
      }
    }
  }
  if (!viewKey || !Object.hasOwn(app.views, viewKey)) return undefined;
  const view = app.views[viewKey] as unknown as Record<string, unknown>;
  if (!Array.isArray(view.sections)) return undefined;
  const page = view.page as
    | { public?: true; render?: 'stream' | 'static' | 'client'; params?: readonly string[]; layouts?: ReadonlyArray<{ id?: string }> }
    | undefined;
  if (!page) return undefined;
  if (page.render === 'client') return undefined;
  if (visitor && page.public !== true) return undefined;
  const sections = view.sections;
  const componentId = (sections[0] as { component?: { id?: string } } | undefined)?.component?.id;
  if (!componentId) return undefined;
  const layoutIds = (page.layouts ?? []).map((decl) => decl.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  const said = new URLSearchParams(search);
  const place: Record<string, string> = {};
  for (const name of page.params ?? []) {
    const value = routePlace?.[name] ?? said.get(name) ?? null;
    if (value !== null && !value.includes(';')) place[name] = value;
  }
  return { viewKey, dashboard: { id: viewKey, ...view }, page: page as Record<string, unknown>, componentId, layoutIds, place };
}

function buildCustomPageInput(
  path: string,
  mount: { base: string; json: string },
  worn: string | undefined,
  customPage: PublicPageContext,
  answers: Readonly<Record<string, { body: unknown }>> | undefined,
): PageRenderInput | undefined {
  if (!customPage.components) return undefined;
  const scoped = (route: string) => `${route}?${new URLSearchParams({ app: customPage.appId })}`;
  const appPayload = answers?.[readKey('GET', scoped('/api/app'))]?.body as { app?: AppPayloadApp; appId?: string } | undefined;
  const schemaPayload = answers?.[readKey('GET', scoped('/api/schema'))]?.body as DatabaseSchema | undefined;
  const servedApp = appPayload?.appId === customPage.appId ? appPayload.app : undefined;
  if (!servedApp || !schemaPayload) return undefined;
  const resolved = resolveCustomPage(servedApp, schemaPayload, path, customPage.search, customPage.visitor);
  if (!resolved) return undefined;
  const code = componentCode(customPage.components, resolved.componentId);
  if (!code) return undefined;
  const layouts: Array<{ id: string; code: string }> = [];
  for (const id of resolved.layoutIds) {
    const layoutCode = componentCode(customPage.components, id);
    if (!layoutCode) return undefined;
    layouts.push({ id, code: layoutCode });
  }
  const chunks = componentChunks(customPage.components, [resolved.componentId, ...resolved.layoutIds]);
  const namedApp = worn ? { ...servedApp, name: worn } : servedApp;
  return {
    kind: 'page',
    mount: mount.json,
    app: namedApp,
    schema: schemaPayload,
    viewKey: resolved.viewKey,
    dashboard: resolved.dashboard,
    page: resolved.page,
    place: resolved.place,
    code,
    ...(layouts.length ? { layouts } : {}),
    ...(chunks ? { chunks } : {}),
    answers,
    read: customPage.read,
    ...(!customPage.visitor ? { signedIn: true } : {}),
    ...(customPage.signal ? { signal: customPage.signal } : {}),
  };
}

/**
 * How this page's content pane is drawn on the server, if it is: a function
 * of the page's carried answers (by request, as firstPaint.ts keys them),
 * or undefined for a page the server leaves to the client.
 */
export function publicPane(
  path: string,
  room: PublicRoom | undefined,
  mount: { base: string; json: string },
  /** The name the page's public branding wears (a tenant's saved name), which the client says over the App's. */
  worn?: string,
  /** Context for rendering a custom `definePage` on the server (public or signed-in). */
  customPage?: PublicPageContext,
): ((answers: Readonly<Record<string, { body: unknown }>> | undefined) => Promise<DrawnPane | undefined>) | undefined {
  const welcome = WELCOME.exec(path);
  if (welcome) {
    const app = decoded(welcome[1]);
    return async (answers) => {
      const found = answers?.[readKey('GET', '/api/landing')]?.body as
        | { app?: { id?: unknown; name?: unknown }; landing?: unknown }
        | undefined;
      // As the client checks it (publicSurface.js): this App's landing, or the client draws something else.
      if (!found?.landing || found.app?.id !== app) return undefined;
      const named = typeof found.app?.name === 'string' ? { ...found.app, name: worn ?? found.app.name } : found.app;
      return draw({ kind: 'landing', mount: mount.json, app: named, landing: found.landing }, mount.base);
    };
  }
  const form = FORM.exec(path);
  if (form) {
    const [app, id] = [decoded(form[1]), form[2]];
    return async (answers) => {
      const found = answers?.[readKey('GET', `/api/forms/${encodeURIComponent(id)}`)]?.body as
        | { app?: { id?: unknown; name?: unknown }; form?: { id?: unknown; save?: unknown; steps?: unknown } }
        | undefined;
      /* Only the form the plain surface draws (client publicForm.js): a form saved on every step, or one placed, draws its own. */
      if (!found?.form || found.form.id !== id || found.app?.id !== app || typeof found.app?.name !== 'string') return undefined;
      if ('placement' in found || (found.form.save && found.form.steps)) return undefined;
      /* In the name the client draws it in (publicForm.js), or the page it takes over says another. */
      const named = { ...found.app, name: worn ?? found.app.name };
      return draw({ kind: 'form', mount: mount.json, app: named, form: found.form }, mount.base);
    };
  }
  /* Custom `definePage` SSR works for both public pages and signed-in pages (respecting `render: 'client'` opt-out). */
  if (customPage?.components) {
    return async (answers) => {
      const input = buildCustomPageInput(path, mount, worn, customPage, answers);
      if (input) {
        const drawn = await draw(input, mount.base);
        if (drawn) return drawn;
      }
      return room ? draw({ kind: 'room', mount: mount.json, room }, mount.base) : undefined;
    };
  }
  if (room) return () => draw({ kind: 'room', mount: mount.json, room }, mount.base);
  return undefined;
}

/**
 * Progressive streaming SSR renderer for uncached custom pages (public and signed-in):
 * flushes the shell on `onShellReady` and streams `<Suspense>` boundaries out-of-order
 * with a per-request CSP `nonce`.
 */
export function publicPaneStream(
  path: string,
  mount: { base: string; json: string },
  worn: string | undefined,
  customPage: PublicPageContext | undefined,
  /** A signed-in person's page: a failed read leaves it for their browser to draw (undrawnOnFailedRead). */
  personal = false,
):
  | ((
      answers: Readonly<Record<string, { body: unknown }>> | undefined,
      writer: StreamPaneWriter,
      options: { nonce: string },
    ) => Promise<boolean>)
  | undefined {
  if (!customPage?.components) return undefined;
  if (WELCOME.test(path) || FORM.test(path)) return undefined;
  return async (answers, writer, options) => {
    if (process.env.MISTRI_SSR === '0') return false;
    const input = buildCustomPageInput(path, mount, worn, customPage, answers);
    if (!input) return false;
    try {
      const mod = await rendererModule(mount.base);
      if (!mod?.renderPublicStream) return false;
      return await mod.renderPublicStream(input, writer, options);
    } catch (error) {
      /* The renderer drains its reads before it opens the pane, so nothing of the page has been sent. */
      return personal ? false : PageReadUnavailable.fallback(error, false);
    }
  };
}

/** A drawing that answers nothing where a read it needs failed, so the page is sent without it. */
export function undrawnOnFailedRead<Answers, Pane>(
  drawing: (answers: Answers) => Promise<Pane>,
): (answers: Answers) => Promise<Pane | undefined> {
  return async (answers) => {
    try {
      return await drawing(answers);
    } catch (error) {
      if (PageReadUnavailable.is(error)) return undefined;
      throw error;
    }
  };
}
