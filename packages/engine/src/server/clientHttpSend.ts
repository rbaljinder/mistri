/**
 * Encoded HTML page sending, static-HTML runtime stripping, Accept-Encoding
 * negotiation, and ETag comparison helpers extracted from `clientHttp.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { brotliCompress, brotliCompressSync, constants as zlib, gzip, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const PERSONAL_CACHE_CONTROL = 'private, no-store';
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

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

/** A strong ETag: the hash of the bytes sent, so two servers behind one balancer agree. */
export const strongTag = (data: Buffer) => `"${createHash('sha256').update(data).digest('base64url').slice(0, 27)}"`;

export const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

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

export function acceptable(header: string | string[] | undefined): (encoding: 'br' | 'gzip') => boolean {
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
export function compressPage(page: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> {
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
export function unchanged(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t.replace(/^W\//, '') === etag;
  });
}

/**
 * Transform a shell HTML document + SSR pane markup into a pure zero-JS HTML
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

const CACHED_HTML_HEADERS = new WeakMap<EncodedPage, WeakMap<PublicCacheSendOptions, Readonly<Record<string, string>>>>();

function buildPublicHtmlHeaders(
  page: RenderedHtmlPage,
  options: PublicCacheSendOptions,
  encoding: 'br' | 'gzip' | undefined,
  encoded: EncodedPage,
  bypass: boolean,
): Record<string, string> {
  const { body, etag } = encoded;
  const swr =
    options.staleWhileRevalidate && options.staleWhileRevalidate > 0 ? `, stale-while-revalidate=${options.staleWhileRevalidate}` : '';
  const headers: Record<string, string> = {
    'cache-control': bypass ? PERSONAL_CACHE_CONTROL : `public, max-age=0, s-maxage=${options.revalidate}${swr}`,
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
  headers['content-type'] = HTML_CONTENT_TYPE;
  headers['content-length'] = String(body.length);
  if (encoding) headers['content-encoding'] = encoding;
  return headers;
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

  if (!bypass) {
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && unchanged(ifNoneMatch, etag)) {
      const headers = buildPublicHtmlHeaders(page, options, encoding, encoded, false);
      delete headers['content-type'];
      delete headers['content-length'];
      delete headers['content-encoding'];
      res.writeHead(304, headers).end();
      return;
    }
    let byOptions = CACHED_HTML_HEADERS.get(encoded);
    let headers = byOptions?.get(options);
    if (!headers) {
      headers = buildPublicHtmlHeaders(page, options, encoding, encoded, false);
      if (!byOptions) {
        byOptions = new WeakMap();
        CACHED_HTML_HEADERS.set(encoded, byOptions);
      }
      byOptions.set(options, headers);
    }
    res.writeHead(200, headers);
    res.end(head ? undefined : body);
    return;
  }

  const headers = buildPublicHtmlHeaders(page, options, encoding, encoded, true);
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
