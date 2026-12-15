/**
 * The shared client files. Callers own host checks and API dispatch.
 *
 * From source, Vite's middleware answers (devclient.ts). From the build,
 * dist/client is served the way `vite build` left it (vite.config.ts): the
 * scripts and stylesheets under assets/ are named for their content, so a
 * browser may keep them for a year and never ask again; index.html and
 * anything else unhashed is revalidated on every load, by ETag, so an
 * unchanged page costs a 304. Every text file has a `.br` and a `.gz` beside
 * it, and the request's Accept-Encoding picks one; the one thing compressed
 * here, per request, is a public page with its own head (publicHead.ts).
 */
import { PageReadUnavailable } from '../shared/pageReadUnavailable.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { brotliCompress, brotliCompressSync, constants as zlib, createBrotliCompress, createGzip, gzip, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join, normalize, relative, sep } from 'node:path';
import { SOURCE_CLIENT, devClient, type ClientFiles } from './devclient.js';
import { indexPreloadAssets, SURFACE_PAGES, surfaceFor, type PageGrounds, type PreloadIndex } from './clientSurface.js';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
import { FONT_TOKENS, PALETTE_TOKENS, parseThemes, shapeTokens } from '../shared/theme.js';
import { headingWeight, inheritThemePreset } from '../shared/themePresets.js';
import { typeTokens } from '../shared/themeType.js';
import { fieldEdge } from '../shared/themeColor.js';
import { recipeAttributes } from '../shared/themeRecipes.js';
import { localeDirection } from '../shared/appLocale.js';
import { APP_PAGE_MICROPHONE_PERMISSIONS_POLICY, APP_PAGE_PERMISSIONS_POLICY } from './http/baselineHeaders.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * The page's Content-Security-Policy: what the shell — the one page every
 * App, sign-in and the Workbench are drawn in — may load and talk to.
 *
 * The reason is egress. Every endpoint the page can reach is authorized on
 * the server, so a script in the page can do nothing the reader could not;
 * what the server cannot stop is a script sending what the reader sees
 * somewhere else. So scripts come from this origin and from the inline
 * startup scripts in index.html, pinned by their hashes, and the page talks
 * to this origin alone (`connect-src 'self'`, which also admits the dev
 * server's hot-reload socket on the same port). Images may come from any
 * https address, because an App may name a picture by URL in a column (a
 * card's image); nothing else leaves the origin. Styles keep
 * `'unsafe-inline'`: React's style props, the layout preview's copied
 * sheets and the dev server's injected stylesheets are all inline, and a
 * stylesheet cannot send anything the image and connect rules do not let
 * out. The hashes are read from the page being sent — Vite adds its own
 * inline script in development — so a changed startup script cannot drift
 * from its policy.
 */
export function shellPolicy(html: string, { fromSource = false, socket }: { fromSource?: boolean; socket?: string } = {}): string {
  const hashes: string[] = [];
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    /* A data or JSON-LD block (firstPaint.ts, withHead) is never run, so it is never allowed to be. */
    if (/\bsrc\s*=/i.test(attributes) || /\btype\s*=\s*"application\/(?:ld\+)?json"/i.test(attributes)) continue;
    hashes.push(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
  return [
    "default-src 'self'",
    ["script-src 'self'", ...hashes].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    /* From source only, the dev client's hot-reload socket where it is not this origin's (devclient.ts devSocket). */
    ["connect-src 'self'", ...(fromSource && socket ? [socket] : [])].join(' '),
    "object-src 'none'",
    /* An attached PDF is previewed in a frame of a Blob the page made from
       bytes it checked begin `%PDF-` (FilePreview.tsx): a document of this
       origin, typed by the page, never a URL a column names. */
    "frame-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    /* From source only: Vite's client, when its hot-reload socket drops,
       waits for the server in a shared worker it makes from a blob. The
       built client has no such worker and is not offered one. */
    ...(fromSource ? ["worker-src 'self' blob:"] : []),
  ].join('; ');
}

/**
 * Where the served Apps' custom components may reach beyond the page's own
 * origin (`ui.csp`, recorded in each App's authority.lock).
 * One shell draws every App a server serves, and a reader moves between them
 * without it reloading, so the policy opens the union — nothing any of them
 * did not declare. Once any App serves components, the page's pictures stop
 * coming from any https address: an image request is a way out too, so its
 * origins are the declared ones.
 */
interface ShellEgress {
  connect: readonly string[];
  images: readonly string[];
  narrowImages: boolean;
  /** A human check's provider (`auth.challenge` with a widget): its script, the frame it draws and what it asks. */
  widgets?: readonly string[];
}

/** The egress of the Apps a server serves, from their `ui`, whether each serves components, and the origin of the
    human check widget its public forms draw (the App framework's commands/challenges.ts), if any. */
export function shellEgress(
  apps: ReadonlyArray<{
    ui: { csp?: { connect?: readonly string[]; images?: readonly string[]; imgSrc?: readonly string[] } };
    components: boolean;
    widget?: string;
  }>,
): ShellEgress | undefined {
  const connect = [...new Set(apps.flatMap((app) => app.ui.csp?.connect ?? []))].sort();
  const images = [...new Set(apps.flatMap((app) => [...(app.ui.csp?.images ?? []), ...(app.ui.csp?.imgSrc ?? [])]))].sort();
  const narrowImages = apps.some((app) => app.components);
  const widgets = [...new Set(apps.flatMap((app) => (app.widget ? [new URL(app.widget).origin] : [])))].sort();
  return connect.length || images.length || narrowImages || widgets.length
    ? { connect, images, narrowImages, ...(widgets.length ? { widgets } : {}) }
    : undefined;
}

/** The shell's policy with the served Apps' egress in its connect and image sources (shellPolicy writes both directives exactly so). */
export function withEgress(policy: string, egress: ShellEgress | undefined): string {
  if (!egress) return policy;
  return policy
    .split('; ')
    .map((directive) => {
      const widgets = egress.widgets ?? [];
      if (directive.startsWith("connect-src 'self'")) return [directive, ...egress.connect, ...widgets].join(' ');
      if (widgets.length && (directive.startsWith("script-src 'self'") || directive.startsWith("frame-src 'self'")))
        return [directive, ...widgets].join(' ');
      if (directive.startsWith('img-src ') && egress.narrowImages) return ["img-src 'self' data: blob:", ...egress.images].join(' ');
      if (directive.startsWith('img-src ')) return [directive, ...egress.images].join(' ');
      return directive;
    })
    .join('; ');
}

/**
 * The shell's policy with who may frame it: `'self'` alone, unless the page
 * was asked for as a frame (`?embed=frame`, http/handler.ts) and a host's
 * origins are listed for it (embed/crossOrigin.ts) — the iframe fallback for
 * a page that is not a React app, or whose own unlayered CSS would reach an
 * embedded shell. Only an origin listed is ever named: everyone else is
 * refused the frame, as before. shellPolicy writes the directive exactly so.
 */
function withFrameAncestors(policy: string, origins: readonly string[] | undefined): string {
  if (!origins?.length) return policy;
  return policy.replace("frame-ancestors 'self'", ["frame-ancestors 'self'", ...origins].join(' '));
}

/**
 * An App's page may use the camera (the scan input); the database browser's
 * has no such input and keeps the baseline's refusal (http/baselineHeaders.ts).
 * The microphone is the App's to ask for (`ui.microphone`), never the default.
 */
const pagePermissions = (shell: ShellTitle | undefined): Record<string, string> =>
  shell?.workbench
    ? {}
    : { 'permissions-policy': shell?.microphone ? APP_PAGE_MICROPHONE_PERMISSIONS_POLICY : APP_PAGE_PERMISSIONS_POLICY };

/** A page's whole policy: its own, the served Apps' egress, and who may frame it. */
const pagePolicy = (policy: string, shell: ShellTitle | undefined) =>
  shell?.unframed
    ? withEgress(policy, shell.egress).replace("frame-ancestors 'self'", "frame-ancestors 'none'")
    : withFrameAncestors(withEgress(policy, shell?.egress), shell?.frameAncestors);

/** An extra `<meta>` tag written into `<head>` for public SEO pages. */
interface MetaEntry {
  readonly name?: string;
  readonly property?: string;
  readonly content: string;
}

/** A `<link rel="alternate" hreflang="..." href="...">` entry for localized public pages. */
interface AlternateLink {
  readonly hrefLang: string;
  readonly href: string;
}

/** Options for sending a publicly cacheable SSR HTML response with CDN headers and ETag. */
export interface PublicCacheSendOptions {
  /** Freshness window in seconds (`s-maxage`). */
  readonly revalidate: number;
  /** Optional `stale-while-revalidate` window in seconds. */
  readonly staleWhileRevalidate?: number;
  /** CDN surrogate / cache tags (`Cache-Tag` & `Surrogate-Key`). */
  readonly tags?: readonly string[];
  /** Whether `Vary` includes `Accept-Language` beside `Accept-Encoding`. */
  readonly varyLanguage?: boolean;
  /** Diagnostic cache status header (`X-Mistri-Cache`). */
  readonly status?: 'HIT' | 'STALE' | 'MISS' | 'BYPASS';
}

/** A rendered HTML shell page ready to cache and serve across encodings. */
export interface RenderedHtmlPage {
  readonly html: string;
  readonly policy?: string;
  readonly permissions: Readonly<Record<string, string>>;
  readonly supportsCompression: boolean;
  /** True when all requested first-paint data and SSR pane draws completed cleanly (safe to cache). */
  readonly complete: boolean;
}

/**
 * What one page's shell says of itself beyond the static file: a public
 * page's title and canonical address (http/publicHead.ts), the served Apps'
 * egress, and where the Apps are mounted (shared/mount.ts) — the base path
 * its own files are under and the mounts the client reads its addresses by —
 * with the inside address the page is for, which names its surface, and
 * where the dev observer is when one runs (server/observe/): the page reports
 * its errors and layout shifts there and shows its badge.
 */
export interface ShellTitle {
  title?: string;
  canonical?: string;
  /** Robots directive for public pages (`<meta name="robots" content="...">`). */
  robots?: string;
  /** Structured data serialized as `<script type="application/ld+json">` (escaped, skipped by CSP hashes). */
  jsonLd?: Readonly<Record<string, unknown>> | readonly Readonly<Record<string, unknown>>[];
  /** Alternate language links (`<link rel="alternate" hreflang="..." href="...">`). */
  alternates?: readonly AlternateLink[];
  /** Extra `<meta name|property="..." content="...">` entries for public SEO pages. */
  meta?: readonly MetaEntry[];
  /** Zero-JS static SSR mode (`render: 'static'`): strips client scripts & preloads when SSR pane renders cleanly. */
  staticHtml?: true;
  /** Initial `<body>` class names stamped into SSR HTML so public/bare pages avoid pre-hydration layout shift (CLS). */
  bodyClass?: string;
  /** True when the SSR pane resolves dynamic `seo({ data, params })` that must populate `<head>` before streaming. */
  dynamicSeo?: true;
  /** Disables public/browser caching (`Cache-Control: private, no-store`), e.g. for missing record routes. */
  noStore?: true;
  egress?: ShellEgress;
  /** Origins besides this one that may frame the page (`withFrameAncestors`). */
  frameAncestors?: readonly string[];
  /** Nobody may frame the page, this origin included: an OAuth consent page (http/handler.ts). */
  unframed?: boolean;
  mount?: { base: string; json: string };
  path?: string;
  /** Internal rewritten path when `ui.rewrites` or `middleware.ts` rewrote the incoming URL, for client hydration. */
  rewrittenPath?: string;
  /** The database browser's page (browserHandler.ts): its own surface, and the meta that starts its main (clientSurface.ts). */
  workbench?: true;
  /** Explicit client surface override (e.g. `'site'` for lean signed-out `definePage({ public: true })` pages). */
  surface?: 'site';
  observe?: string;
  /** Already resolved under the request's read owner, before streaming begins. */
  branding?: HeadBranding;
  /** The look sheets the App at this address wears (clientSurface.ts lookSheetsFor), preloaded beside the entry. */
  looks?: readonly string[];
  /** The density that look starts at (clientSurface.ts lookDensityFor), said in the page so boot zooms to it once. */
  density?: string;
  /**
   * The App at this address is an installable PWA (mistri http/pwaRoutes.ts):
   * its manifest and the script that registers its worker, both from this
   * origin, so the page's `script-src 'self'` admits them with no inline
   * script and no hash to keep. Absent, the page says nothing of the kind.
   */
  pwa?: { manifest: string; register: string };
  /**
   * The App's control kit (Preview; the App framework's appComponents.ts compileUiKit): its module, preloaded and named
   * in a meta the shell reads to install it before its first render, and its stylesheet, linked so it is in force from
   * the first paint. Never the Workbench's.
   */
  uiKit?: { js: string; css?: string };
  /** A custom `definePage`'s compiled module and stylesheet, preloaded in `<head>` so first paint arrives styled and without a JS waterfall. */
  pageAsset?: { id: string; js: string; css?: string; sharedCss?: readonly string[] };
  /** Compiled nested layout assets (`pages/_layout.tsx`, `pages/<dir>/_layout.tsx`), preloaded outer-to-inner in `<head>`. */
  layoutAssets?: ReadonlyArray<{ id: string; js: string; css?: string; sharedCss?: readonly string[] }>;
  /** The App declared `ui.microphone`: its pages may ask for the microphone, from this origin alone (`pagePermissions`). */
  microphone?: true;
  /** The scheme that look says (clientSurface.ts lookSchemeFor), said in the page so it is dark from its first paint. */
  scheme?: 'dark' | 'dark-only';
  /** The page's colours in each mode (clientSurface.ts lookGroundsFor), written as `color-scheme` and `theme-color`. */
  grounds?: PageGrounds;
  /** The look sheets whose face that look is set in (clientSurface.ts lookFacesFor), preloaded beside them. */
  faces?: readonly string[];
  /** The App theme's own faces: their `@font-face` rules and the heading face's preload (clientSurface.ts appFaceHead). */
  appFaces?: string;
  /** A tenant host's page: its shell page preloads the tenant's flows too (clientSurface.ts tenantPreloads). */
  tenant?: true;
  /** A tenant App's own address (not a tenant's mapped host): the page's first request is `/api/tenant/enter`, which
      answers who-am-I too, so the client asks no who-am-I before it. Named in the head for the client to read. */
  enters?: true;
  /** The reader's locale where the server knows it (an App's), so a non-English reader's chrome words are preloaded (clientSurface.ts localePreloads). */
  locale?: string;
  /** The page's first answers (http/firstPaint.ts), asked only when a page — not a file — is what is sent. */
  data?: () => Promise<ShellData | undefined>;
  /** What a link preview reads (http/publicHead.ts): the page's absolute address, its words and its picture. */
  social?: SocialHead;
  /** The content pane drawn on the server (publicRender.ts), from the page's carried answers where it needs them. */
  pane?: (answers: ShellData['answers']) => Promise<DrawnPane | undefined>;
  /** Progressive streaming SSR pane renderer (publicRender.ts): flushes `<Suspense>` chunks with a per-request CSP nonce. */
  streamPane?: (answers: ShellData['answers'], writer: StreamPaneWriter, options: { nonce: string }) => Promise<boolean>;
}

/** Sink passed to `ShellTitle.streamPane` for progressive `<Suspense>` chunk streaming. */
export interface StreamPaneWriter {
  /** Emit the opening `<main id="content" data-ssr="...">` element right before the first rendered chunk streams. */
  open(kind: string): void;
  /** Write one rendered HTML chunk and flush immediately through any active compressor. */
  write(chunk: Uint8Array | string): void;
  /** Optional XSS-escaped JSON hydration payload emitted right after `</main>` for public custom pages. */
  state?(json: string): void;
}

/**
 * A record's look a page is sent in (the App framework's http/recordBranding.ts
 * BrandingPresentation): the theme, which is validated again here before a
 * token is written, whether the look is one person's (the page is then never
 * stored by a shared cache), and the whole presentation, which the page
 * carries as JSON.
 */
interface HeadBranding {
  readonly value: { readonly theme: unknown; readonly icon?: unknown };
  readonly private: boolean;
}

/** Dynamic per-page SEO metadata computed during SSR from a page's loader data. */
interface DrawnPaneSeo {
  readonly title?: string;
  readonly description?: string;
  readonly robots?: string;
  readonly type?: 'website' | 'article';
  readonly image?: string;
  readonly imageAlt?: string;
  readonly jsonLd?: Readonly<Record<string, unknown>>;
}

/** A content pane drawn on the server (the App framework's publicRender.ts): its kind, said to the client, its markup, and optional dynamic SEO / hydration state. */
interface DrawnPane {
  kind: string;
  html: string;
  seo?: DrawnPaneSeo;
  ssrState?: string;
}

/** Merge dynamic per-page SEO computed during SSR into the shell head before writing `<head>`. */
function withDynamicSeo(shell: ShellTitle | undefined, seo: DrawnPaneSeo | undefined): ShellTitle | undefined {
  if (!shell || !seo) return shell;
  let resolvedImage = seo.image;
  if (resolvedImage && resolvedImage.startsWith('/')) {
    const baseUrl = shell.social?.url ?? (shell.canonical && /^https?:\/\//i.test(shell.canonical) ? shell.canonical : undefined);
    if (baseUrl) {
      try {
        resolvedImage = `${new URL(baseUrl).origin}${resolvedImage}`;
      } catch {
        /* Keep original path when base URL is unparseable. */
      }
    }
  }
  const social: SocialHead | undefined = shell.social
    ? {
        ...shell.social,
        ...(seo.title ? { title: seo.title } : {}),
        ...(seo.description ? { description: seo.description } : {}),
        ...(seo.type ? { type: seo.type } : {}),
        ...(resolvedImage ? { image: resolvedImage } : {}),
        ...(seo.imageAlt ? { imageAlt: seo.imageAlt } : {}),
      }
    : undefined;
  const meta: readonly MetaEntry[] | undefined =
    !social && seo.description
      ? [...(shell.meta ?? []).filter((entry) => entry.name !== 'description'), { name: 'description', content: seo.description }]
      : shell.meta;
  return {
    ...shell,
    ...(seo.title ? { title: seo.title } : {}),
    ...(seo.robots ? { robots: seo.robots } : {}),
    ...(seo.jsonLd ? { jsonLd: seo.jsonLd } : {}),
    ...(social ? { social } : {}),
    ...(meta ? { meta } : {}),
  };
}

/** A page's data block (firstPaint.ts), written where the page's body ends, and the answers it carries by request. */
interface ShellData {
  block: string;
  answers?: Readonly<Record<string, { body: unknown }>>;
}

/** A public page as a link preview and a search result say it: Open Graph and Twitter's card. */
export interface SocialHead {
  /** The canonical address, absolute. */
  url: string;
  title: string;
  site: string;
  description?: string;
  /** The preview picture, absolute. */
  image?: string;
  imageAlt?: string;
  type: 'website' | 'article';
}

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** JSON safe inside an HTML `<script type="application/ld+json">` element (cannot close the script tag or break JS parsers). */
const escapeJsonScript = (value: unknown): string =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Whether a page's head changes its bytes: anything but the egress, which is only its policy. */
const writesHead = (head: ShellTitle | undefined) =>
  Boolean(
    head?.title ||
    head?.canonical ||
    head?.robots ||
    head?.jsonLd ||
    head?.alternates?.length ||
    head?.meta?.length ||
    head?.mount ||
    head?.rewrittenPath ||
    head?.workbench ||
    head?.observe ||
    head?.density ||
    head?.scheme ||
    head?.grounds ||
    head?.branding ||
    head?.looks?.length ||
    head?.social ||
    head?.bodyClass ||
    head?.pane ||
    head?.streamPane ||
    head?.pageAsset ||
    head?.layoutAssets?.length ||
    head?.uiKit ||
    head?.pwa ||
    head?.locale ||
    head?.surface ||
    (!head?.workbench && typeof head?.path === 'string' && surfaceFor(head.path) === 'public'),
  );

/** What an App's own theme carries that a page's head never writes: its served files and where its menu sits. */
const HEAD_UNWRITTEN: ReadonlySet<string> = new Set(['faces', 'stylesheet', 'shell']);

const BRANDING_HEAD_CACHE = new WeakMap<HeadBranding, { readonly block: string; readonly attrs: string }>();

/** Generate only registered token names and validated theme values. Row text
 * exists only in escaped JSON; it can never close a style/script element. */
function brandingHead(html: string, presentation: HeadBranding, base?: string): string {
  let compiled = BRANDING_HEAD_CACHE.get(presentation);
  if (!compiled) {
    /* A tenant's theme starts from the App's own, which may ship font files, a stylesheet or a menu placement. The head
       writes none of them (the shell serves the App's already), so the validator is not asked them: a field report's
       App wore its own faces, and every public form of a tenant that had saved a name answered 403. */
    const said = presentation.value.theme;
    const tokens =
      said && typeof said === 'object' && !Array.isArray(said)
        ? Object.fromEntries(Object.entries(said).filter(([key]) => !HEAD_UNWRITTEN.has(key)))
        : said;
    const theme = parseThemes([tokens], 'Request branding', 'themes', { platform: true })![0];
    const inherited = inheritThemePreset(theme);
    const sharedTail = [
      ...Object.entries(FONT_TOKENS)
        .map(([key, token]): [string, string] | undefined => {
          const value = theme.fonts?.[key as keyof NonNullable<typeof theme.fonts>];
          return value ? [token, value] : undefined;
        })
        .filter((pair): pair is [string, string] => pair !== undefined),
      ...Object.entries(shapeTokens(theme)),
      ...Object.entries(typeTokens(inherited.type)),
      ['--heading-weight', String(headingWeight(theme))] as [string, string],
    ];
    const declarations = (mode: 'light' | 'dark') => {
      const pairs: Array<[string, string]> = [];
      for (const [key, token] of Object.entries(PALETTE_TOKENS)) {
        const value = theme[mode][key as keyof typeof theme.light];
        if (value) pairs.push([token, value]);
      }
      // A command form's field edge at rest, as the App's theme writer derives it (appTheme.js).
      const edge = fieldEdge(theme[mode]);
      if (edge) pairs.push(['--field-edge', edge]);
      pairs.push(...sharedTail);
      return pairs.map(([key, value]) => `${key}:${value}`).join(';');
    };
    const root = ':root[data-record-branding]';
    const darkDecl = declarations('dark');
    const css = `${root}{${declarations('light')}}@media(prefers-color-scheme:dark){${root}:not([data-theme="light"]){${darkDecl}}}${root}[data-theme="dark"]{${darkDecl}}`;
    const json = JSON.stringify(presentation).replace(
      /[<>&\u2028\u2029]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    const block = `<style id="mistri-branding-style">${css}</style><script type="application/json" id="mistri-branding">${json}</script>`;
    /* The recipes are menu values (parseThemes refused anything else), written as attributes the sheets answer. */
    const looks = Object.entries(recipeAttributes(inherited).attributes)
      .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`)
      .join('');
    const attrs = ` data-record-branding data-custom-theme data-visual-theme="${theme.id}" data-theme-style="${theme.base ?? ''}" data-theme-palette="default"${looks}`;
    compiled = { block, attrs };
    BRANDING_HEAD_CACHE.set(presentation, compiled);
  }
  const { block, attrs } = compiled;
  let out = html.replace(/<html\b([^>]*)>/i, (_, attributes: string) => `<html${attributes}${attrs}>`);
  out = /<meta charset[^>]*>/i.test(out)
    ? out.replace(/<meta charset[^>]*>/i, (match) => `${match}\n${block}`)
    : /<head>/i.test(out)
      ? out.replace(/<head>/i, (match) => `${match}${block}`)
      : `${block}${out}`;
  return tenantIcon(out, presentation.value.icon, base);
}

/** An address a tenant's tab icon may have: the App's own branding-image route, by content hash (server tenantBranding.ts). */
const BRAND_ICON_ADDRESS = /^\/api\/branding\/logo\/[0-9a-f]{64}$/;

/**
 * A tenant's own tab icon, in the page's `<link rel="icon">` from the first byte, so the tab never shows another icon first.
 * It replaces the shell's default icon; `data-brand-icon` tells the client not to draw its own over it (appBrand.tsx).
 * Anything but the App's own image address is ignored: the App's icon, then the platform's, stands.
 */
function tenantIcon(html: string, icon: unknown, base?: string): string {
  if (typeof icon !== 'string' || !BRAND_ICON_ADDRESS.test(icon)) return html;
  const link = `<link rel="icon" data-brand-icon href="${base ?? ''}${icon}" />`;
  let replaced = false;
  const out = html.replace(/<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, (tag) => {
    if (replaced || !/\brel=["']icon["']/i.test(tag)) return tag;
    replaced = true;
    return link;
  });
  return replaced ? out : out.replace(/<\/head>/i, `${link}</head>`);
}

/**
 * The shell with a page's own head written in. Under a base path the page's
 * own files are said under it (a component's host modules are said under it
 * where the component is served, componentRoutes.ts). An inline script the
 * head adds changes the page, so a caller whose page changed takes its policy
 * from the page it sends (shellPolicy), never the static file's.
 */
export function withHead(html: string, head: ShellTitle | undefined): string {
  if (!writesHead(head)) return html;
  let out = html;
  if (head?.locale && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(head.locale)) {
    const dirAttr = localeDirection(head.locale) === 'rtl' ? ' dir="rtl"' : '';
    out = out.replace(
      /<html\b([^>]*?)\blang="[^"]*"/i,
      (_m, before: string) => `<html${before}lang="${escapeHtml(head.locale!)}"${dirAttr}`,
    );
  }
  const publicSurface =
    head?.surface === 'site' || (!head?.workbench && typeof head?.path === 'string' && surfaceFor(head.path) === 'public');
  if (publicSurface) {
    out = out.replace(/\s*<form class="querybar" id="querybar"[\s\S]*?<\/form>/, '');
  }
  if (head?.bodyClass) {
    const cls = escapeHtml(head.bodyClass);
    out = out.replace(/<body(\b[^>]*)>/i, (_m, attrs: string) =>
      /\bclass="/i.test(attrs) ? `<body${attrs.replace(/\bclass="([^"]*)"/i, `class="$1 ${cls}"`)}>` : `<body${attrs} class="${cls}">`,
    );
  }
  if (head?.branding) out = brandingHead(out, head.branding, head.mount?.base);
  const base = head!.mount?.base;
  if (base) {
    out = out.replace(/(\s(?:src|href)=")\/(?=assets\/)/g, (_, attribute: string) => `${attribute}${base}/`);
  }
  /* Before any script reads them: index.html's first script keys its startup colours by App and stamps its scheme. */
  const earlyMetas: string[] = [];
  if (head!.mount) earlyMetas.push(`<meta name="mistri-mount" content="${escapeHtml(head!.mount.json)}">`);
  if (head!.rewrittenPath) earlyMetas.push(`<meta name="mistri-rewritten-path" content="${escapeHtml(head!.rewrittenPath)}">`);
  /* Read by the entry before it starts a main (packages/kit/src/client/shellStart.js): the Workbench's, not an App's. */
  if (head!.workbench) earlyMetas.push('<meta name="mistri-shell" content="workbench">');
  if (head!.scheme) earlyMetas.push(`<meta name="mistri-scheme" content="${escapeHtml(head!.scheme)}">`);
  /* Before the scripts too: the first one keys its cached startup colours by the look these grounds say. */
  if (head!.grounds) earlyMetas.push(groundsMeta(head!.grounds!).replace(/\n  /g, '\n    '));
  if (earlyMetas.length) {
    /* Preserve reverse insertion order from sequential beforeScripts calls so markup is byte-identical. */
    earlyMetas.reverse();
    const joined = earlyMetas.join('\n    ');
    const charsetMatch = /<meta charset[^>]*>/i.exec(out);
    if (charsetMatch) {
      const idx = charsetMatch.index + charsetMatch[0].length;
      out = `${out.slice(0, idx)}\n    ${joined}${out.slice(idx)}`;
    } else {
      const headMatch = /<head>/i.exec(out);
      if (headMatch) {
        const idx = headMatch.index + headMatch[0].length;
        out = `${out.slice(0, idx)}${earlyMetas.join('')}${out.slice(idx)}`;
      } else {
        out = out.replace(/<title>|<script/i, (match) => `${earlyMetas.join('')}${match}`);
      }
    }
  }
  const headTail: string[] = [];
  if (head!.observe) headTail.push(`  <meta name="mistri-observe" content="${escapeHtml(head!.observe!)}">\n`);
  if (head!.density) headTail.push(`  <meta name="mistri-density" content="${escapeHtml(head!.density!)}">\n`);
  /* An installable App: its manifest, and the script that registers its
     worker once the page has loaded. Both from this origin, so no inline
     script is needed and the page's policy admits them as they stand. */
  if (head!.pwa) {
    headTail.push(
      `  <link rel="manifest" href="${escapeHtml(head!.pwa!.manifest)}">\n  <script src="${escapeHtml(head!.pwa!.register)}" defer></script>\n`,
    );
  }
  /* The kit's module is fetched beside the entry rather than after it, and its sheet is a link in the head, so the
     first render draws the kit's controls in the kit's rules: nothing is swapped, and nothing moves, after paint. */
  if (head!.uiKit && !head!.workbench) {
    const kit = head!.uiKit;
    const css = kit.css ? `  <link rel="stylesheet" href="${escapeHtml(kit.css)}" data-component-css="ui-kit">\n` : '';
    headTail.push(
      `  <link rel="modulepreload" crossorigin href="${escapeHtml(kit.js)}">\n${css}` +
        `  <meta name="mistri-ui-kit" content="${escapeHtml(kit.js)}"${kit.css ? ` data-css="${escapeHtml(kit.css)}"` : ''}>\n`,
    );
  }
  if ((head!.layoutAssets?.length || head!.pageAsset) && !head!.workbench) {
    const sharedSeen = new Set<string>();
    const layoutList = head!.layoutAssets;
    if (layoutList) {
      for (let i = 0; i < layoutList.length; i++) {
        const shared = layoutList[i]!.sharedCss;
        if (!shared) continue;
        for (let j = 0; j < shared.length; j++) {
          const href = shared[j]!;
          if (sharedSeen.has(href)) continue;
          sharedSeen.add(href);
          headTail.push(`  <link rel="stylesheet" href="${escapeHtml(href)}" data-component-css="shared">\n`);
        }
      }
    }
    if (head!.pageAsset?.sharedCss) {
      const shared = head!.pageAsset.sharedCss;
      for (let j = 0; j < shared.length; j++) {
        const href = shared[j]!;
        if (sharedSeen.has(href)) continue;
        sharedSeen.add(href);
        headTail.push(`  <link rel="stylesheet" href="${escapeHtml(href)}" data-component-css="shared">\n`);
      }
    }
  }
  if (head!.layoutAssets?.length && !head!.workbench) {
    for (const asset of head!.layoutAssets) {
      const css = asset.css
        ? `  <link rel="stylesheet" href="${escapeHtml(asset.css)}" data-component-css="${escapeHtml(asset.id)}">\n`
        : '';
      headTail.push(`  <link rel="modulepreload" crossorigin href="${escapeHtml(asset.js)}">\n${css}`);
    }
  }
  if (head!.pageAsset && !head!.workbench) {
    const asset = head!.pageAsset;
    const css = asset.css ? `  <link rel="stylesheet" href="${escapeHtml(asset.css)}" data-component-css="${escapeHtml(asset.id)}">\n` : '';
    headTail.push(`  <link rel="modulepreload" crossorigin href="${escapeHtml(asset.js)}">\n${css}`);
  }
  /* Replaced by a function, never a replacement string: a string's `$&`,
     `` $` `` and `$'` are patterns, and a record's name is anybody's text —
     `$'` in a title would pour the rest of the page into it. */
  const title = head?.title && `<title>${escapeHtml(head.title)}</title>`;
  if (head?.canonical) headTail.push(`  <link rel="canonical" href="${escapeHtml(head.canonical)}">\n`);
  if (head?.robots) headTail.push(`  <meta name="robots" content="${escapeHtml(head.robots)}">\n`);
  if (head?.alternates?.length) {
    for (const item of head.alternates) {
      if (item.hrefLang && item.href) {
        headTail.push(`  <link rel="alternate" hreflang="${escapeHtml(item.hrefLang)}" href="${escapeHtml(item.href)}">\n`);
      }
    }
  }
  if (head?.meta?.length) {
    for (const item of head.meta) {
      if ((item.name || item.property) && item.content) {
        headTail.push(
          item.property
            ? `  <meta property="${escapeHtml(item.property)}" content="${escapeHtml(item.content)}">\n`
            : `  <meta name="${escapeHtml(item.name!)}" content="${escapeHtml(item.content)}">\n`,
        );
      }
    }
  }
  if (head?.social) headTail.push(socialMeta(head.social));
  if (head?.jsonLd) {
    const jsonLdList = Array.isArray(head.jsonLd) ? head.jsonLd : [head.jsonLd];
    for (const entry of jsonLdList) {
      if (entry && typeof entry === 'object') {
        headTail.push(`  <script type="application/ld+json">${escapeJsonScript(entry)}</script>\n`);
      }
    }
  }
  if (title) out = out.replace(/<title>[^<]*<\/title>/i, () => title);
  if (headTail.length) {
    const tailText = headTail.join('');
    out = out.replace(/<\/head>/i, () => `${tailText}  </head>`);
  }
  return out;
}

/**
 * What the browser draws around the page: the form controls and scroll bars in the scheme the theme wears
 * (`color-scheme`; a dark-only theme says dark alone), and the address bar and overscroll in its ground, one
 * `theme-color` for each mode the reader's machine can be in. Plain HTML in the head: nothing for a script to wait on.
 */
export function groundsMeta(grounds: PageGrounds): string {
  const colors = [grounds.light, grounds.dark].map(escapeHtml);
  if (grounds.scheme === 'dark-only')
    return `<meta name="color-scheme" content="dark">\n  <meta name="theme-color" content="${colors[1]}">`;
  return [
    '<meta name="color-scheme" content="light dark">',
    `<meta name="theme-color" content="${colors[0]}" media="(prefers-color-scheme: light)">`,
    `<meta name="theme-color" content="${colors[1]}" media="(prefers-color-scheme: dark)">`,
  ].join('\n  ');
}

/** The tags a link preview and a search result read, every value escaped: a record's name and words are anybody's text. */
function socialMeta(social: SocialHead): string {
  const tags: Array<[attribute: 'name' | 'property', key: string, value: string | undefined]> = [
    ['name', 'description', social.description],
    ['property', 'og:type', social.type],
    ['property', 'og:site_name', social.site],
    ['property', 'og:title', social.title],
    ['property', 'og:url', social.url],
    ['property', 'og:description', social.description],
    ['property', 'og:image', social.image],
    ['property', 'og:image:alt', social.image ? social.imageAlt || undefined : undefined],
    ['name', 'twitter:card', social.image ? 'summary_large_image' : 'summary'],
    ['name', 'twitter:title', social.title],
    ['name', 'twitter:description', social.description],
    ['name', 'twitter:image', social.image],
  ];
  return tags
    .filter(([, , value]) => value)
    .map(([attribute, key, value]) => `  <meta ${attribute}="${key}" content="${escapeHtml(value!)}">\n`)
    .join('');
}

/** The tag that opens the content pane, and everything to its close: the place a server-drawn pane goes. */
const PANE = /<main\b([^>]*\bid="content"[^>]*)>[\s\S]*?<\/main>/i;

/** The page with its content pane drawn in, and marked with its kind for the client (client serverDrawing.js). */
function withPane(html: string, pane: DrawnPane | undefined): string {
  if (!pane) return html;
  const stateBlock = pane.ssrState ? `\n    <script type="application/json" id="mistri-ssr-state">${pane.ssrState}</script>` : '';
  return html.replace(PANE, (_, attributes: string) => `<main${attributes} data-ssr="${pane.kind}">${pane.html}</main>${stateBlock}`);
}

/** Leave ordinary rendering errors to the client. A failed data read must reach the HTTP handler. */
async function drawnPane(shell: ShellTitle | undefined, data: ShellData | undefined): Promise<DrawnPane | undefined> {
  if (!shell?.pane) return undefined;
  try {
    return await shell.pane(data?.answers);
  } catch (error) {
    return PageReadUnavailable.fallback(error, undefined);
  }
}

/** The page asking for its look's sheets, its reader's words and a tenant host's flows beside the entry (clientSurface.ts), ahead of the entry's own script. */
function withLooks(html: string, shell: ShellTitle | undefined, preloads: PreloadIndex | undefined): string {
  const isShell = !shell?.workbench && shell?.surface !== 'site' && surfaceFor(shell?.path ?? '') === 'shell';
  const links =
    (preloads ? preloads.lookLinks(shell?.looks ?? [], shell?.faces) : '') +
    (shell?.appFaces ?? '') +
    (preloads ? preloads.localeLink(shell?.locale) : '') +
    (preloads && shell?.tenant && isShell ? preloads.tenantLinks : '') +
    (shell?.enters && isShell ? '    <meta name="mistri-tenant-enters" content="1">\n' : '');
  if (!links) return html;
  return /<script type="module"/i.test(html)
    ? html.replace(/<script type="module"/i, (match) => `${links.trimStart()}    ${match}`)
    : html.replace(/<\/head>/i, () => `${links}  </head>`);
}

/** The page with its data block (firstPaint.ts) at the end of its body, where nothing waits on it. */
function withData(html: string, data: ShellData | undefined): string {
  if (!data) return html;
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => `${data.block}\n  </body>`) : `${html}${data.block}`;
}

/** The page's data, or none: a page is served whole whether or not its data could be asked. */
async function pageData(shell: ShellTitle | undefined, head: boolean): Promise<ShellData | undefined> {
  if (head || !shell?.data) return undefined;
  try {
    return await shell.data();
  } catch {
    return undefined;
  }
}

/**
 * How a page is kept. The shell alone is everybody's and revalidated; one
 * that may carry answers is one reader's (`Vary: Cookie`) and is not kept at
 * all: who-am-I, the first of them, never is either.
 */
const PERSONAL = 'private, no-store';
const pageCache = (data: ShellData | undefined, shell?: ShellTitle) =>
  data || shell?.branding?.private || shell?.noStore ? PERSONAL : 'no-cache';

/** Add a per-request CSP script nonce (`'nonce-...'`) for React streaming `<Suspense>` inline swap scripts without `'unsafe-inline'`. */
function withScriptNonce(policy: string, nonce: string): string {
  return policy
    .split('; ')
    .map((directive) => (directive.startsWith('script-src ') ? `${directive} 'nonce-${nonce}'` : directive))
    .join('; ');
}

/**
 * A page that carries its data, sent as it is made: everything up to the end
 * of its body at once — the entry and its preloads start downloading — and
 * the data block once it is asked, then the rest. The entry is a module,
 * which runs once the page is parsed, so it reads the block however late it
 * comes; the browser's wait for the answers overlaps its wait for the script.
 * Compressed as it streams, flushed at the break. No ETag: the bytes are not
 * known when the headers go, and the page is not kept anyway.
 */
async function streamPage(
  res: ServerResponse,
  text: string,
  headers: Record<string, string>,
  encoding: 'br' | 'gzip' | undefined,
  data: () => Promise<ShellData | undefined>,
  shell?: ShellTitle,
): Promise<void> {
  /* Split the document at the pane so the renderer can stream its contents
     between the shell and the remaining data and scripts. */
  const paneMatch = shell?.streamPane || shell?.pane ? PANE.exec(text) : null;
  const at = paneMatch ? paneMatch.index : text.search(/<\/body>/i);
  const [before, after] = at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at)];
  const nonce = shell?.streamPane && paneMatch ? randomBytes(16).toString('base64') : undefined;
  const responseHeaders: Record<string, string> = {
    ...headers,
    ...(nonce && headers['content-security-policy']
      ? { 'content-security-policy': withScriptNonce(headers['content-security-policy'], nonce) }
      : {}),
    ...(encoding ? { 'content-encoding': encoding } : {}),
  };
  const createCoder = () =>
    encoding === 'br'
      ? createBrotliCompress({ params: { [zlib.BROTLI_PARAM_QUALITY]: 4, [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT } })
      : encoding === 'gzip'
        ? createGzip({ level: 6 })
        : undefined;
  const finished = new Promise<void>((resolve) => {
    const done = () => {
      res.off('finish', done);
      res.off('close', done);
      resolve();
    };
    res.once('finish', done);
    res.once('close', done);
  });
  // Keep the status mutable while custom page reads can still fail. Once React
  // opens the pane, stream each chunk as usual, including Suspense boundaries.
  let coder: ReturnType<typeof createCoder>;
  let out: ServerResponse | NonNullable<typeof coder> = res;
  const start = () => {
    if (res.headersSent) return;
    res.writeHead(200, responseHeaders);
    coder = createCoder();
    if (coder) {
      out = coder;
      coder.pipe(res);
      coder.on('error', () => res.destroy());
    }
    out.write(before);
    coder?.flush();
  };
  if (!shell?.streamPane || !paneMatch) start();
  let block: ShellData | undefined;
  try {
    block = res.destroyed ? undefined : await data();
  } catch {
    block = undefined;
  }
  if (res.destroyed) {
    coder?.destroy();
    return;
  }
  if (shell?.streamPane && paneMatch && nonce) {
    let opened = false;
    let flushScheduled = false;
    const scheduleFlush = () => {
      if (!coder || flushScheduled) return;
      flushScheduled = true;
      queueMicrotask(() => {
        flushScheduled = false;
        if (!res.destroyed && !res.writableEnded) coder?.flush();
      });
    };
    let streamedState: string | undefined;
    const writer: StreamPaneWriter = {
      open(kind: string) {
        if (opened || res.destroyed) return;
        opened = true;
        start();
        out.write(`<main${paneMatch[1]} data-ssr="${escapeHtml(kind)}">`);
        scheduleFlush();
      },
      write(chunk: Uint8Array | string) {
        if (res.destroyed) return;
        out.write(chunk);
        scheduleFlush();
      },
      state(json: string) {
        if (!res.destroyed && json) streamedState = json;
      },
    };
    try {
      await shell.streamPane(block?.answers, writer, { nonce });
    } catch (error) {
      if (PageReadUnavailable.is(error)) throw error;
      /* If streaming failed before opening `<main>`, fall back cleanly below. */
    }
    if (res.destroyed) {
      coder?.destroy();
      return;
    }
    const afterPane = text.slice(paneMatch.index + paneMatch[0].length);
    if (opened) {
      const stateBlock = streamedState ? `\n    <script type="application/json" id="mistri-ssr-state">${streamedState}</script>` : '';
      out.end(`</main>${stateBlock}${withData(afterPane, block)}`);
      await finished;
      return;
    }
    const fallbackPane = await drawnPane(shell, block);
    if (res.destroyed) {
      coder?.destroy();
      return;
    }
    start();
    out.end(withData(withPane(paneMatch[0] + afterPane, fallbackPane), block));
    await finished;
    return;
  }
  if (shell?.pane && at >= 0) {
    const pane = await drawnPane(shell, block);
    if (res.destroyed) {
      coder?.destroy();
      return;
    }
    start();
    out.end(withData(withPane(after, pane), block));
    await finished;
    return;
  }
  out.end(`${block ? `${block.block}\n  ` : ''}${after}`);
  await finished;
}

export function sendPageUnavailable(res: ServerResponse): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(503, { 'cache-control': 'no-store', 'retry-after': '1' }).end();
}

export async function serveClient(files: ClientFiles, req: IncomingMessage, res: ServerResponse, shell?: ShellTitle): Promise<void> {
  const head = req.method === 'HEAD';
  if (req.method !== 'GET' && !head) {
    res.writeHead(405, { allow: 'GET, HEAD' }).end('Method not allowed');
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  if (SOURCE_CLIENT) {
    const base = shell?.mount?.base ?? '';
    const vite = await devClient(files, base);
    if (res.destroyed || res.writableEnded) return;
    // App routing already removed its base. Vite's native base middleware
    // expects the external address and removes it itself when serving files.
    const sourceURL = `${base}${req.url ?? '/'}`;
    req.url = sourceURL;
    // Middleware owns module/style responses; unmatched paths render the SPA.
    // Hold the request through completion, including an in-flight HTML fallback
    // after disconnect, so a retiring host does not release its owner early.
    await new Promise<void>((resolve, reject) => {
      let fallback: Promise<void> | undefined;
      const clean = () => {
        res.off('finish', complete);
        res.off('close', complete);
        res.off('error', fail);
      };
      const done = () => {
        clean();
        resolve();
      };
      const fail = (error: unknown) => {
        clean();
        reject(error);
      };
      const complete = () => {
        if (fallback) void fallback.then(done, fail);
        else done();
      };
      res.once('finish', complete);
      res.once('close', complete);
      res.once('error', fail);
      try {
        vite.middlewares(req, res, (error?: unknown) => {
          fallback = Promise.resolve().then(async () => {
            if (res.destroyed || res.writableEnded) return;
            if (error) {
              res.writeHead(500).end(head ? undefined : String(error));
              return;
            }
            try {
              const raw = await readFile(join(files.source, 'index.html'), 'utf8');
              /* Hash only the static template's inline scripts before dynamic
                 head, pane or data blocks are spliced in. */
              const template = await vite.transformIndexHtml(sourceURL, raw);
              /* No built files to preload from source; an App theme's own faces are the App's, and are said as in a build. */
              const rawPolicy = pagePolicy(shellPolicy(template, { fromSource: true, socket: vite.socket }), shell);
              if (res.destroyed || res.writableEnded) return;
              if (!head && !shell?.staticHtml && !shell?.dynamicSeo && shell?.streamPane && shell?.data) {
                const baseHtml = withHead(withLooks(template, shell, undefined), shell);
                const headers: Record<string, string> = {
                  'content-type': MIME['.html'],
                  'cache-control': PERSONAL,
                  vary: 'Cookie',
                  'x-content-type-options': 'nosniff',
                  'content-security-policy': rawPolicy,
                  ...pagePermissions(shell),
                };
                await streamPage(res, baseHtml, headers, undefined, shell.data, shell);
                return;
              }
              const needsRender = Boolean((shell?.staticHtml || shell?.dynamicSeo) && shell?.pane);
              const data = await pageData(shell, head && !needsRender);
              const pane = head && !needsRender ? undefined : await drawnPane(shell, data);
              const effectiveShell = withDynamicSeo(shell, pane?.seo);
              const baseHtml = withHead(withLooks(template, effectiveShell, undefined), effectiveShell);
              const staticRendered = Boolean(shell?.staticHtml && pane?.kind === 'page');
              const html = staticRendered
                ? stripClientRuntime(baseHtml, pane!.html, effectiveShell?.bodyClass)
                : withData(withPane(baseHtml, pane), data);
              if (res.destroyed || res.writableEnded) return;
              const cacheable = staticRendered && !shell?.noStore;
              res.writeHead(200, {
                'content-type': MIME['.html'],
                'content-length': String(Buffer.byteLength(html, 'utf8')),
                'cache-control': pageCache(staticRendered ? undefined : data, shell),
                ...((!cacheable && (data || shell?.noStore)) || shell?.branding?.private ? { vary: 'Cookie' } : {}),
                'x-content-type-options': 'nosniff',
                'content-security-policy': staticRendered ? staticScriptPolicy(rawPolicy) : rawPolicy,
                ...pagePermissions(shell),
              });
              res.end(head ? undefined : html);
            } catch (error) {
              if (PageReadUnavailable.is(error)) return sendPageUnavailable(res);
              if (!res.destroyed && !res.writableEnded) res.writeHead(404).end(head ? undefined : 'Not found');
            }
          });
          void fallback.then(() => {
            if (res.destroyed || res.writableFinished) complete();
          }, fail);
        });
      } catch (error) {
        fail(error);
      }
    });
    return;
  }
  await fromBuild(files.built)(req, res, head, shell);
}

/** One way a file can be sent: as it is, or as one of the compressed copies beside it. */
interface Variant {
  file: string;
  size: number;
  etag: string;
  encoding?: 'br' | 'gzip';
}
/** A servable file, its variants in the order the server prefers them. */
interface Asset {
  type: string;
  cache: string;
  variants: Variant[];
  policy?: string;
  /** Cached UTF-8 template for small built `.html` shell pages so dynamic SSR/streaming avoids disk reads per request. */
  html?: string;
}

interface Inventory {
  assets: Map<string, Asset>;
  preloads: PreloadIndex;
}

/** Named for their content (vite.config.ts): a changed file is a new name, never new bytes under an old one. */
const IMMUTABLE = 'public, max-age=31536000, immutable';
/** A source map is named after its script, not its own content, so it is asked about each time. */
const hashed = (rel: string) => rel.startsWith('assets/') && !rel.endsWith('.map');
const COMPRESSED: Array<[suffix: string, encoding: 'br' | 'gzip']> = [
  ['.br', 'br'],
  ['.gz', 'gzip'],
];

/** A strong ETag: the hash of the bytes sent, so two servers behind one balancer agree. */
const strongTag = (data: Buffer) => `"${createHash('sha256').update(data).digest('base64url').slice(0, 27)}"`;

const CLIENT_ASSET_MANIFEST_FILE = 'asset-manifest.json';

interface SerializedAssetManifest {
  readonly version: 1;
  readonly assets: Record<
    string,
    {
      readonly type: string;
      readonly cache: string;
      readonly variants: ReadonlyArray<{
        readonly rel: string;
        readonly size: number;
        readonly etag: string;
        readonly encoding?: 'br' | 'gzip';
      }>;
      readonly policy?: string;
      readonly html?: string;
    }
  >;
}

/** Build a precomputed `asset-manifest.json` payload for a built `dist/client` directory so runtime startup skips scanning & hashing every asset. */
export async function buildClientAssetManifest(dir: string): Promise<string> {
  const root = dir.endsWith(sep) ? dir : dir + sep;
  const scanned = await scanInventory(root);
  const assets: SerializedAssetManifest['assets'] = {};
  for (const [rel, asset] of scanned.assets) {
    assets[rel] = {
      type: asset.type,
      cache: asset.cache,
      variants: asset.variants.map((v) => ({
        rel: relative(root, v.file).split(sep).join('/'),
        size: v.size,
        etag: v.etag,
        ...(v.encoding ? { encoding: v.encoding } : {}),
      })),
      ...(asset.policy ? { policy: asset.policy } : {}),
      ...(asset.html !== undefined ? { html: asset.html } : {}),
    };
  }
  const manifest: SerializedAssetManifest = { version: 1, assets };
  return JSON.stringify(manifest);
}

async function readManifestInventory(dir: string): Promise<Inventory | undefined> {
  try {
    const raw = await readFile(join(dir, CLIENT_ASSET_MANIFEST_FILE), 'utf8');
    const parsed = JSON.parse(raw) as Partial<SerializedAssetManifest>;
    if (parsed?.version !== 1 || !parsed.assets || typeof parsed.assets !== 'object') return undefined;
    const assets = new Map<string, Asset>();
    for (const [rel, item] of Object.entries(parsed.assets)) {
      const variants: Variant[] = item.variants.map((v) => ({
        file: join(dir, v.rel),
        size: v.size,
        etag: v.etag,
        ...(v.encoding ? { encoding: v.encoding } : {}),
      }));
      assets.set(rel, {
        type: item.type,
        cache: item.cache,
        variants,
        ...(item.policy ? { policy: item.policy } : {}),
        ...(item.html !== undefined ? { html: item.html } : {}),
      });
    }
    return { assets, preloads: indexPreloadAssets(assets.keys()) };
  } catch {
    return undefined;
  }
}

async function scanInventory(dir: string): Promise<Inventory> {
  const names = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((rel) => rel !== CLIENT_ASSET_MANIFEST_FILE);
  const present = new Set(names);
  const tag = async (file: string) => {
    const data = await readFile(file);
    return { size: data.length, etag: strongTag(data), data };
  };
  const assets = new Map<string, Asset>();
  await Promise.all(
    names
      .filter((rel) => !COMPRESSED.some(([suffix]) => rel.endsWith(suffix) && present.has(rel.slice(0, -suffix.length))))
      .map(async (rel) => {
        const file = join(dir, rel);
        const variants: Variant[] = [];
        for (const [suffix, encoding] of COMPRESSED) {
          if (present.has(rel + suffix)) {
            const { size, etag } = await tag(file + suffix);
            variants.push({ file: file + suffix, encoding, size, etag });
          }
        }
        const plain = await tag(file);
        variants.push({ file, size: plain.size, etag: plain.etag });
        /* A page carries its policy and cached template, read from the page itself once (shellPolicy). */
        const html = extname(rel) === '.html' ? plain.data.toString('utf8') : undefined;
        const policy = html !== undefined ? shellPolicy(html) : undefined;
        assets.set(rel, {
          type: MIME[extname(rel)] ?? 'application/octet-stream',
          cache: hashed(rel) ? IMMUTABLE : 'no-cache',
          variants,
          ...(policy ? { policy } : {}),
          ...(html !== undefined ? { html } : {}),
        });
      }),
  );
  return { assets, preloads: indexPreloadAssets(assets.keys()) };
}

/**
 * Every file in the directory, read once and kept. dist does not change
 * while the process runs — a new build is a new install and a restart — so
 * each variant's strong ETag is the hash of its bytes, precomputed in
 * `asset-manifest.json` at package build time (or computed on first request
 * when serving an unmanifested directory), and every request after it is a
 * map lookup. The hash is of the content rather than a timestamp so two
 * servers behind one balancer agree.
 */
async function inventory(dir: string): Promise<Inventory> {
  return (await readManifestInventory(dir)) ?? scanInventory(dir);
}

/**
 * The codings a request will take (RFC 9110 §12.5.3). A coding named with
 * `q=0` is refused, `*` answers for every coding not named, and a request
 * that names none gets the file as it is. The server's order decides among
 * the acceptable ones — brotli is smaller than gzip for the same text — so
 * only a zero weight counts, not how two nonzero weights compare.
 */
const ACCEPT_NONE = () => false;
const ACCEPT_GZIP = (encoding: 'br' | 'gzip') => encoding === 'gzip';
const ACCEPT_BR = (encoding: 'br' | 'gzip') => encoding === 'br';
const ACCEPT_BOTH = () => true;

function acceptable(header: string | string[] | undefined): (encoding: 'br' | 'gzip') => boolean {
  if (!header) return ACCEPT_NONE;
  if (typeof header === 'string') {
    if (header === 'gzip, deflate, br' || header === 'gzip, deflate, br, zstd' || header === 'br, gzip') return ACCEPT_BOTH;
    if (header === 'gzip' || header === 'gzip, deflate') return ACCEPT_GZIP;
    if (header === 'br') return ACCEPT_BR;
    if (header === 'identity') return ACCEPT_NONE;
  }
  const weights = new Map<string, number>();
  for (const part of (Array.isArray(header) ? header.join(',') : header).split(',')) {
    const [name = '', ...params] = part.split(';').map((piece) => piece.trim().toLowerCase());
    if (!name) continue;
    const q = params.map((param) => /^q\s*=\s*([\d.]+)$/.exec(param)?.[1]).find((value) => value !== undefined);
    weights.set(name, q === undefined ? 1 : Number(q) || 0);
  }
  return (encoding) => (weights.get(encoding) ?? (encoding === 'gzip' ? weights.get('x-gzip') : undefined) ?? weights.get('*') ?? 0) > 0;
}

/** A page with its own head, compressed asynchronously on the libuv threadpool:
 * brotli at quality 4 or gzip at 6, as API replies are (http/reply.ts). */
function compressPage(page: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> {
  return encoding === 'br'
    ? brotliCompressAsync(page, {
        params: {
          [zlib.BROTLI_PARAM_QUALITY]: 4,
          [zlib.BROTLI_PARAM_SIZE_HINT]: page.length,
          [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
        },
      })
    : gzipAsync(page, { level: 6 });
}

/** If-None-Match names this representation, by the weak comparison the header is defined with. */
function unchanged(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t.replace(/^W\//, '') === etag;
  });
}

/** Serves a built client directory: the one the package ships, or a test's. */
export function builtClient(dir: string): (req: IncomingMessage, res: ServerResponse, head: boolean, shell?: ShellTitle) => Promise<void> {
  const root = dir.endsWith(sep) ? dir : dir + sep;
  let files: Promise<Inventory> | undefined;
  const serve: ReturnType<typeof builtClient> = async (req, res, head, shell) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    // Normalize before joining so .. cannot walk out of the client directory.
    const rel = normalize(path).replace(/^(\.\.[/\\])+/, '');
    const file = join(root, rel);
    if (!file.startsWith(root)) {
      res.writeHead(403).end(head ? undefined : 'Forbidden');
      return;
    }
    let built: Inventory;
    try {
      built = await (files ??= inventory(root));
    } catch (error) {
      files = undefined;
      throw error;
    }
    const { assets, preloads } = built;
    /* Unknown paths are SPA routes, not missing files: the page for the
       surface the address will draw, which preloads that part (clientSurface.ts).
       A build without per-surface pages (a test's) has index.html alone.
       The root is a route like any other, not the file index.html, which is
       an App's shell page: the database browser's landing is at `/`, and its
       page preloads its own main, not the App's chrome. */
    const asset =
      (path === '/' ? undefined : assets.get(relative(root, file).split(sep).join('/'))) ??
      assets.get(SURFACE_PAGES[shell?.workbench ? 'workbench' : (shell?.surface ?? surfaceFor(shell?.path ?? path))]) ??
      assets.get('index.html');
    if (!asset) {
      if (!res.destroyed && !res.writableEnded) res.writeHead(404).end(head ? undefined : 'Not found');
      return;
    }
    /* A public page's own head (withHead): the shell's bytes with it written
       in, sent as they are. It names one record, so it is never the shared
       file's ETag and never a cached copy of another page's: its ETag is the
       hash of these bytes, so a revisit is still a 304 until the head — a
       record's name, the App's — or the shell under it changes. Without one
       every public page was downloaded whole on every visit.
       It is compressed as it is sent, as the shared page's copies were at
       build time: the public page is the one a stranger's first visit and
       every link preview fetches, and it went out at its full size while the
       signed-in shell went as brotli. The tag is of the bytes sent, so each
       coding has its own, as the static copies do. */
    const isPage = asset.type === MIME['.html'];
    if (isPage && (shell?.staticHtml || shell?.dynamicSeo) && shell?.pane) {
      const plain = asset.variants.find((v) => !v.encoding)!;
      const data = await pageData(shell, false);
      const pane = await drawnPane(shell, data);
      const effectiveShell = withDynamicSeo(shell, pane?.seo);
      const staticRendered = Boolean(shell?.staticHtml && pane?.kind === 'page');
      const template = asset.html ?? (await readFile(plain.file, 'utf8'));
      const baseHtml = withHead(withLooks(template, effectiveShell, preloads), effectiveShell);
      const text = staticRendered
        ? stripClientRuntime(baseHtml, pane!.html, effectiveShell?.bodyClass)
        : withData(withPane(baseHtml, pane), data);
      const page = Buffer.from(text, 'utf8');
      if (res.destroyed || res.writableEnded) return;
      const accepts = acceptable(req.headers['accept-encoding']);
      const encoding = asset.variants.some((v) => v.encoding) ? COMPRESSED.map(([, e]) => e).find(accepts) : undefined;
      const body = encoding ? await compressPage(page, encoding) : page;
      if (res.destroyed || res.writableEnded) return;
      const rawPolicy = asset.policy ? pagePolicy(asset.policy, shell) : undefined;
      const cacheable = staticRendered && !shell?.noStore;
      const headers: Record<string, string> = {
        'cache-control': cacheable ? 'no-cache' : PERSONAL,
        ...(cacheable ? { etag: strongTag(body) } : {}),
        'x-content-type-options': 'nosniff',
        ...(rawPolicy
          ? {
              'content-security-policy': staticRendered ? staticScriptPolicy(rawPolicy) : rawPolicy,
              ...pagePermissions(shell),
            }
          : {}),
        ...(asset.variants.length > 1 || !cacheable
          ? { vary: [asset.variants.length > 1 ? 'Accept-Encoding' : '', !cacheable ? 'Cookie' : ''].filter(Boolean).join(', ') }
          : {}),
      };
      if (cacheable && unchanged(req.headers['if-none-match'], headers.etag)) {
        res.writeHead(304, headers).end();
        return;
      }
      res.writeHead(200, {
        ...headers,
        'content-type': asset.type,
        'content-length': String(body.length),
        ...(encoding ? { 'content-encoding': encoding } : {}),
      });
      res.end(head ? undefined : body);
      return;
    }
    if (isPage && shell?.data) {
      const template = asset.html ?? (await readFile(asset.variants.find((v) => !v.encoding)!.file, 'utf8'));
      const text = withHead(withLooks(template, shell, preloads), shell);
      if (res.destroyed || res.writableEnded) return;
      const accepts = acceptable(req.headers['accept-encoding']);
      const encoding = asset.variants.some((v) => v.encoding) ? COMPRESSED.map(([, e]) => e).find(accepts) : undefined;
      const headers: Record<string, string> = {
        'cache-control': PERSONAL,
        'x-content-type-options': 'nosniff',
        'content-type': asset.type,
        vary: asset.variants.length > 1 ? 'Accept-Encoding, Cookie' : 'Cookie',
        ...(asset.policy
          ? {
              'content-security-policy': pagePolicy(asset.policy, shell),
              ...pagePermissions(shell),
            }
          : {}),
      };
      if (head) {
        res.writeHead(200, headers).end();
        return;
      }
      await streamPage(res, text, headers, encoding, shell.data, shell);
      return;
    }
    if (isPage && writesHead(shell)) {
      const template = asset.html ?? (await readFile(asset.variants.find((v) => !v.encoding)!.file, 'utf8'));
      const pane = head ? undefined : await drawnPane(shell, undefined);
      const text = withPane(withHead(withLooks(template, shell, preloads), shell), pane);
      const page = Buffer.from(text, 'utf8');
      if (res.destroyed || res.writableEnded) return;
      const accepts = acceptable(req.headers['accept-encoding']);
      const encoding = asset.variants.some((v) => v.encoding) ? COMPRESSED.map(([, e]) => e).find(accepts) : undefined;
      const body = encoding ? await compressPage(page, encoding) : page;
      if (res.destroyed || res.writableEnded) return;
      const privately = Boolean(shell?.branding?.private || shell?.noStore);
      const headers: Record<string, string> = {
        'cache-control': privately ? PERSONAL : 'no-cache',
        ...(!privately ? { etag: strongTag(body) } : {}),
        'x-content-type-options': 'nosniff',
        ...(asset.policy
          ? {
              'content-security-policy': pagePolicy(asset.policy, shell),
              ...pagePermissions(shell),
            }
          : {}),
        ...(asset.variants.length > 1 || privately
          ? { vary: [asset.variants.length > 1 ? 'Accept-Encoding' : '', privately ? 'Cookie' : ''].filter(Boolean).join(', ') }
          : {}),
      };
      if (!privately && unchanged(req.headers['if-none-match'], headers.etag)) {
        res.writeHead(304, headers).end();
        return;
      }
      res.writeHead(200, {
        ...headers,
        'content-type': asset.type,
        'content-length': body.length,
        ...(encoding ? { 'content-encoding': encoding } : {}),
      });
      res.end(head ? undefined : body);
      return;
    }
    const accepts = acceptable(req.headers['accept-encoding']);
    const variant = asset.variants.find((v) => !v.encoding || accepts(v.encoding))!;
    const headers: Record<string, string | number> = {
      'cache-control': asset.cache,
      etag: variant.etag,
      'x-content-type-options': 'nosniff',
      ...(asset.policy ? { 'content-security-policy': pagePolicy(asset.policy, shell), ...pagePermissions(shell) } : {}),
    };
    if (asset.variants.length > 1) headers.vary = 'Accept-Encoding';
    if (unchanged(req.headers['if-none-match'], variant.etag)) {
      if (!res.destroyed && !res.writableEnded) res.writeHead(304, headers).end();
      return;
    }
    const bytes = head ? undefined : await readFile(variant.file);
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, {
      ...headers,
      'content-type': asset.type,
      'content-length': variant.size,
      ...(variant.encoding ? { 'content-encoding': variant.encoding } : {}),
    });
    res.end(bytes);
  };
  return (req, res, head, shell) => {
    const result = serve(req, res, head, shell);
    if (!shell?.pane && !shell?.streamPane) return result;
    return result.catch((error: unknown) => {
      if (!PageReadUnavailable.is(error)) throw error;
      sendPageUnavailable(res);
    });
  };
}

/* One server per built page, made on its first request: a process serves one page, but a test may serve its own. */
const built = new Map<string, ReturnType<typeof builtClient>>();
const fromBuild = (dir: string) => {
  let serve = built.get(dir);
  if (!serve) built.set(dir, (serve = builtClient(dir)));
  return serve;
};

/* Cached inventory for renderHtmlPage in built mode, shared per dist/client directory. */
const builtInventories = new Map<string, Promise<Inventory>>();
async function loadInventory(dir: string): Promise<Inventory> {
  const root = dir.endsWith(sep) ? dir : dir + sep;
  let pending = builtInventories.get(root);
  if (!pending) {
    pending = inventory(root).catch((error) => {
      builtInventories.delete(root);
      throw error;
    });
    builtInventories.set(root, pending);
  }
  return pending;
}

/**
 * Render one HTML shell document into memory (for public ISR/SWR caching).
 * Works in both source mode (Vite dev middleware) and built mode (`dist/client`).
 * `complete` is false whenever a requested first-paint data read or SSR pane fails
 * so degraded fallback HTML is never stored in a shared cache.
 */
/**
 * Convert a server-rendered public custom page shell into a zero-JS static HTML
 * document (`render: 'static'`): removes `data-starting`, all `<link rel="modulepreload">`,
 * all executable `<script>` elements (preserving `<script type="application/ld+json">`),
 * and replaces `<body>` with only the server-rendered `<main id="content" data-ssr="page" data-render="static">`.
 */
export function stripClientRuntime(shellHtml: string, paneHtml: string, bodyClass?: string): string {
  let out = shellHtml.replace(
    /<html\b([^>]*)>/i,
    (_, attrs: string) => `<html${attrs.replace(/\s+data-starting(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '')}>`,
  );
  /* Strip JS module preloads. */
  out = out.replace(/^[ \t]*<link\b[^>]*\brel=["']modulepreload["'][^>]*>\r?\n?/gim, '');
  /* Strip all <script> tags except non-executable JSON-LD structured data. */
  out = out.replace(/<script\b([^>]*)>[\s\S]*?<\/script>\s*/gi, (full, attrs: string) =>
    /\btype\s*=\s*["']application\/ld\+json["']/i.test(attrs) ? full : '',
  );
  /* Replace staff shell body (topbar, sidebar, startup skeleton, boot script) with clean SSR content only. */
  const cls = escapeHtml(bodyClass ? `site-mode ${bodyClass}` : 'app-mode site-mode');
  const main = `<body class="${cls}">\n    <main class="content" id="content" data-ssr="page" data-render="static">${paneHtml}</main>\n  </body>`;
  if (/<body\b[^>]*>[\s\S]*?<\/body>/i.test(out)) {
    out = out.replace(/<body\b[^>]*>[\s\S]*?<\/body>/i, () => main);
  }
  return out;
}

/** Tighten a CSP policy for zero-JS static HTML (`script-src 'none'`). */
export function staticScriptPolicy(policy: string): string {
  return policy
    .split('; ')
    .map((directive) => (directive.startsWith('script-src ') ? "script-src 'none'" : directive))
    .join('; ');
}

export async function renderHtmlPage(files: ClientFiles, req: IncomingMessage, shell?: ShellTitle): Promise<RenderedHtmlPage | undefined> {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  let data: ShellData | undefined;
  let complete = true;
  if (shell?.data) {
    try {
      data = await shell.data();
    } catch {
      complete = false;
    }
  }
  let pane: DrawnPane | undefined;
  if (shell?.pane) {
    try {
      pane = await shell.pane(data?.answers);
      if (!pane) complete = false;
    } catch (error) {
      if (PageReadUnavailable.is(error)) throw error;
      complete = false;
    }
  }
  const effectiveShell = withDynamicSeo(shell, pane?.seo);
  const staticRendered = Boolean(shell?.staticHtml && pane?.kind === 'page');
  if (SOURCE_CLIENT) {
    const base = shell?.mount?.base ?? '';
    const vite = await devClient(files, base);
    const sourceURL = `${base}${req.url ?? '/'}`;
    const raw = await readFile(join(files.source, 'index.html'), 'utf8');
    const template = await vite.transformIndexHtml(sourceURL, raw);
    const baseHtml = withHead(withLooks(template, effectiveShell, undefined), effectiveShell);
    const html = staticRendered
      ? stripClientRuntime(baseHtml, pane!.html, effectiveShell?.bodyClass)
      : withData(withPane(baseHtml, pane), data);
    const rawPolicy = pagePolicy(shellPolicy(template, { fromSource: true, socket: vite.socket }), effectiveShell);
    return {
      html,
      policy: staticRendered ? staticScriptPolicy(rawPolicy) : rawPolicy,
      permissions: pagePermissions(effectiveShell),
      supportsCompression: false,
      complete,
    };
  }
  const { assets, preloads } = await loadInventory(files.built);
  const surface = SURFACE_PAGES[shell?.workbench ? 'workbench' : (shell?.surface ?? surfaceFor(shell?.path ?? path))];
  const asset = assets.get(surface) ?? assets.get('index.html');
  if (!asset || asset.type !== MIME['.html']) return undefined;
  const plain = asset.variants.find((v) => !v.encoding)!;
  const template = asset.html ?? (await readFile(plain.file, 'utf8'));
  const baseHtml = withHead(withLooks(template, effectiveShell, preloads), effectiveShell);
  const html = staticRendered
    ? stripClientRuntime(baseHtml, pane!.html, effectiveShell?.bodyClass)
    : withData(withPane(baseHtml, pane), data);
  const rawPolicy = asset.policy ? pagePolicy(asset.policy, effectiveShell) : undefined;
  return {
    html,
    ...(rawPolicy ? { policy: staticRendered ? staticScriptPolicy(rawPolicy) : rawPolicy } : {}),
    permissions: pagePermissions(effectiveShell),
    supportsCompression: asset.variants.some((v) => v.encoding),
    complete,
  };
}

interface EncodedPage {
  readonly body: Buffer;
  readonly etag: string;
}

interface PageEncodingState {
  plain?: Buffer;
  readonly encoded: Map<'plain' | 'br' | 'gzip', EncodedPage>;
  readonly inFlight: Map<'br' | 'gzip', Promise<EncodedPage>>;
}

const encodedPages = new WeakMap<RenderedHtmlPage, PageEncodingState>();

function encodingStateOf(page: RenderedHtmlPage): PageEncodingState {
  let state = encodedPages.get(page);
  if (!state) {
    state = { encoded: new Map(), inFlight: new Map() };
    encodedPages.set(page, state);
  }
  return state;
}

function plainBufferOf(page: RenderedHtmlPage, state: PageEncodingState): Buffer {
  return (state.plain ??= Buffer.from(page.html, 'utf8'));
}

const HTML_COMPRESS_INLINE_BELOW = 4 * 1024;

function compressPageSync(raw: Buffer, encoding: 'br' | 'gzip'): Buffer {
  return encoding === 'br'
    ? brotliCompressSync(raw, {
        params: {
          [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
          [zlib.BROTLI_PARAM_QUALITY]: 4,
        },
      })
    : gzipSync(raw, { level: 6 });
}

async function compressPageAsync(raw: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> {
  return encoding === 'br'
    ? brotliCompressAsync(raw, {
        params: {
          [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
          [zlib.BROTLI_PARAM_QUALITY]: 4,
        },
      })
    : gzipAsync(raw, { level: 6 });
}

function encodeCachedPageFast(page: RenderedHtmlPage, encoding: 'br' | 'gzip' | undefined): EncodedPage | Promise<EncodedPage> {
  const state = encodingStateOf(page);
  const key = encoding ?? 'plain';
  const hit = state.encoded.get(key);
  if (hit) return hit;
  const raw = plainBufferOf(page, state);
  if (!encoding) {
    const plainEntry: EncodedPage = { body: raw, etag: strongTag(raw) };
    state.encoded.set('plain', plainEntry);
    return plainEntry;
  }
  if (raw.byteLength < HTML_COMPRESS_INLINE_BELOW) {
    const body = compressPageSync(raw, encoding);
    const entry: EncodedPage = { body, etag: strongTag(body) };
    state.encoded.set(encoding, entry);
    return entry;
  }
  const existing = state.inFlight.get(encoding);
  if (existing) return existing;
  const pending = compressPageAsync(raw, encoding)
    .then((body) => {
      const entry: EncodedPage = { body, etag: strongTag(body) };
      state.encoded.set(encoding, entry);
      return entry;
    })
    .finally(() => {
      state.inFlight.delete(encoding);
    });
  state.inFlight.set(encoding, pending);
  return pending;
}

function writeEncodedHtmlPage(
  req: IncomingMessage,
  res: ServerResponse,
  page: RenderedHtmlPage,
  options: PublicCacheSendOptions,
  encoding: 'br' | 'gzip' | undefined,
  encoded: EncodedPage,
): void {
  if (res.destroyed || res.writableEnded) return;
  const head = req.method === 'HEAD';
  const { body, etag } = encoded;
  const hasSetCookie = typeof res.hasHeader === 'function' ? res.hasHeader('set-cookie') : false;
  const bypass = options.status === 'BYPASS' || hasSetCookie;
  const swr =
    options.staleWhileRevalidate && options.staleWhileRevalidate > 0 ? `, stale-while-revalidate=${options.staleWhileRevalidate}` : '';
  const headers: Record<string, string> = {
    'cache-control': bypass ? PERSONAL : `public, max-age=0, s-maxage=${options.revalidate}${swr}`,
    'x-content-type-options': 'nosniff',
  };
  if (!bypass) headers.etag = etag;
  if (page.supportsCompression && options.varyLanguage) headers.vary = 'Accept-Encoding, Accept-Language';
  else if (page.supportsCompression) headers.vary = 'Accept-Encoding';
  else if (options.varyLanguage) headers.vary = 'Accept-Language';
  if (!bypass && options.tags?.length) {
    let cacheTag = '';
    let surrogateKey = '';
    for (let i = 0; i < options.tags.length; i++) {
      const tag = options.tags[i];
      if (!tag) continue;
      if (cacheTag) {
        cacheTag += `,${tag}`;
        surrogateKey += ` ${tag}`;
      } else {
        cacheTag = tag;
        surrogateKey = tag;
      }
    }
    if (cacheTag) {
      headers['cache-tag'] = cacheTag;
      headers['surrogate-key'] = surrogateKey;
    }
  }
  if (options.status) headers['x-mistri-cache'] = options.status;
  if (page.policy) headers['content-security-policy'] = page.policy;
  for (const key in page.permissions) {
    if (Object.hasOwn(page.permissions, key)) headers[key] = page.permissions[key]!;
  }
  if (!bypass && unchanged(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers).end();
    return;
  }
  headers['content-type'] = MIME['.html'];
  headers['content-length'] = String(body.length);
  if (encoding) headers['content-encoding'] = encoding;
  res.writeHead(200, headers);
  res.end(head ? undefined : body);
}

/**
 * Send a rendered (or cached) public HTML page with CDN-friendly Cache-Control,
 * strong ETag + 304 support, Cache-Tag / Surrogate-Key headers, and memoized
 * off-event-loop compression.
 */
export function sendHtmlPage(
  req: IncomingMessage,
  res: ServerResponse,
  page: RenderedHtmlPage,
  options: PublicCacheSendOptions,
): void | Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  const accepts = acceptable(req.headers['accept-encoding']);
  const encoding: 'br' | 'gzip' | undefined = page.supportsCompression
    ? accepts('br')
      ? 'br'
      : accepts('gzip')
        ? 'gzip'
        : undefined
    : undefined;
  const result = encodeCachedPageFast(page, encoding);
  if (result instanceof Promise) {
    return result.then((encoded) => {
      writeEncodedHtmlPage(req, res, page, options, encoding, encoded);
    });
  }
  writeEncodedHtmlPage(req, res, page, options, encoding, result);
}
