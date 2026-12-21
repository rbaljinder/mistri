/**
 * HTTP dispatch for custom per-App routes (`routes/*.route.ts`), webhooks (`defineWebhook`),
 * and scoped/composable middleware (`middleware.ts` and `defineRoute({ middleware })`).
 *
 * Execution order (always AFTER `door` — Host, Origin, body-size, session & row policy):
 *   1. `runAppMiddleware` (optional `middleware.ts`, never on `/api/*`):
 *      - supports static/env-computed path patterns AND dynamic `(ctx) => boolean` predicates with `ctx.env`
 *      - imperative `ctx.header(k, v)`, `ctx.redirect(to, status?)`, `ctx.rewrite(to)`, `ctx.respond(res)`
 *      - protected headers (`FORBIDDEN_MIDDLEWARE_HEADERS`) cannot be overridden on pass-through
 *   2. `ui.redirects` & `ui.rewrites` (handled in `handler.ts`)
 *   3. `customRouteDispatch` (optional `routes/*.route.ts`, never on `/api/*`):
 *      - `defineRoute`: enforces `methods` + `auth`, runs composable per-route `middleware: [...]`,
 *        opens read-only `db`, provides `run(command, input)`, `invalidateTags`, and ergonomic response helpers
 *      - `defineWebhook`: reads raw bytes once, runs timing-safe HMAC or custom `verify` (401 on refusal),
 *        provides `rawBody`, `rawBytes`, `bodyJson()`, read-only `db`, `run(command, input)` with webhook audit,
 *        and `invalidateTags`
 *      - accepts Web `Response` (including SSE `ReadableStream`) OR plain JSON-serializable objects
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { HttpError, send } from '@mistriwork/engine/server/http/reply.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { outward, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import { tableNamed } from '@mistriwork/engine/shared/schema.js';
import { resolveAppAccess } from '../../shared/app.js';
import { withMachineStates } from '../../shared/appRollups.js';
import { isRowPolicyApp, isTenantApp, type AppDef } from '../../shared/appModel.js';
import { sessionRoles } from '../../shared/appViewRoles.js';
import { cacheWindowSeconds } from '../../shared/appPublicCache.js';
import { publicActorId } from '../../shared/publicActor.js';
import { AppAccessDenied, authorizeResources } from '../app/appAccess.js';
import { appEntrypoint } from '../app/appEntrypoint.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import {
  createMiddlewareContext,
  FORBIDDEN_MIDDLEWARE_HEADERS,
  isValidHttpHeader,
  middlewareMatches,
  parseRequestCookies,
  readMiddlewareControl,
  type AppMiddleware,
  type AppMiddlewareActor,
  type LoadedAppMiddleware,
  type AppMiddlewareMatchContext,
} from '../app/appMiddleware.js';
import {
  matchAppRoute,
  type AppRoute,
  type AppRouteActor,
  type AppRouteMethod,
  type LoadedAppRoute,
  type RouteResponseHelpers,
  type RouteReturn,
  type WebhookVerify,
} from '../app/appRoutes.js';
import { executeBusinessCommand } from '../commands/businessCommandExecution.js';
import { businessCommandHttpError } from '../commands/businessCommandHttp.js';
import { bindHttpBusinessCommands } from '../commands/businessCommandLoader.js';
import type { BusinessCommandActor } from '../commands/businessCommands.js';
import { commandCatalog, createCommandDb, type ReadTable, type UntypedRow } from '../commands/commandDb.js';
import { hearingWrites } from '../commands/commandWrites.js';
import { sessionCommandActor } from './commandRoutes.js';
import { hasSessionCookie, invalidatePublicApp, invalidatePublicTables, publicPageCacheFor } from './publicPageCache.js';
import { resolveSource } from './source.js';

const MAX_ROUTE_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap for custom route / webhook bodies
const SAFE_METHOD = new Set(['GET', 'HEAD']);
const TEXT_ENCODER = new TextEncoder();
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function hasDotDotSegment(pathname: string): boolean {
  return pathname.split('/').some((seg) => seg === '..' || decodeSegment(seg) === '..');
}

function validateRedirectTarget(to: string, mount: AddressMount, rawId: string, allowRelativePath: boolean): string {
  if (typeof to !== 'string' || !to || hasControlChars(to)) {
    throw new Error('Redirect target must be a non-empty path or https:// URL without control characters.');
  }
  if (/^https:\/\//i.test(to)) {
    let parsed: URL;
    try {
      parsed = new URL(to);
    } catch {
      throw new Error('Redirect target must be a valid https:// URL.');
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      throw new Error('Redirect target must be a valid https:// URL.');
    }
    return to;
  }
  if (HAS_SCHEME.test(to)) {
    throw new Error('External redirect targets must use "https://".');
  }
  if (to.startsWith('//') || to.startsWith('/\\') || to.includes('\\')) {
    throw new Error('Redirect target must not be protocol-relative or contain backslashes.');
  }
  if (!allowRelativePath && !to.startsWith('/')) {
    throw new Error('Middleware redirect target must start with "/" or "https://".');
  }
  const normalized = to.startsWith('/') ? to : `/${to}`;
  if (normalized.startsWith('//') || normalized.startsWith('/\\')) {
    throw new Error('Redirect target must not be protocol-relative.');
  }
  const tailAt = normalized.search(/[?#]/);
  const pathPart = tailAt < 0 ? normalized : normalized.slice(0, tailAt);
  if (hasDotDotSegment(pathPart)) {
    throw new Error('Redirect target must not contain ".." path segments.');
  }
  return outward(mount, `/${rawId}${normalized === '/' ? '' : normalized}`);
}

function validateRewriteTarget(to: string): string {
  if (typeof to !== 'string' || !to || hasControlChars(to)) {
    throw new Error('Middleware rewrite target must be a valid in-App path.');
  }
  if (!to.startsWith('/') || to.startsWith('//') || to.startsWith('/\\') || to.includes('\\')) {
    throw new Error('Middleware rewrite target must be an in-App path starting with "/".');
  }
  if (to.includes('?') || to.includes('#')) {
    throw new Error('Middleware rewrite target must not contain query strings or fragments.');
  }
  if (hasDotDotSegment(to)) {
    throw new Error('Middleware rewrite target must not contain ".." path segments.');
  }
  const parts = to.split('/').filter(Boolean);
  const normalized = parts.length ? `/${parts.join('/')}` : '/';
  const firstDecoded = parts[0] ? decodeSegment(parts[0]).toLowerCase() : '';
  if (normalized === '/api' || normalized.startsWith('/api/') || firstDecoded === 'api') {
    throw new Error('Middleware rewrite target must not point to /api/.');
  }
  return normalized;
}

function isWebhookPath(routes: readonly LoadedAppRoute[] | undefined, inAppPath: string): boolean {
  if (!routes?.length) return false;
  const segments = inAppPath.split('/').filter(Boolean).map(decodeSegment);
  const matched = matchAppRoute(routes, segments);
  return matched?.route.route.kind === 'webhook';
}

function resolveWebhookServiceRole(app: AppDef, route: AppRoute): string | undefined {
  const roles = app.auth?.roles ?? {};
  if (route.role !== undefined) {
    const grant = Object.hasOwn(roles, route.role) ? roles[route.role] : undefined;
    if (!grant || grant.service !== true) {
      throw Object.assign(new Error(`Webhook role "${route.role}" must be a declared service role (service: true) in auth.roles.`), {
        status: 403,
      });
    }
    return route.role;
  }
  const serviceRoles = Object.entries(roles)
    .filter(([, grant]) => grant.service === true)
    .map(([name]) => name);
  if (serviceRoles.length > 1) {
    throw Object.assign(
      new Error(
        `Webhook has multiple service roles (${serviceRoles.join(', ')}); specify "role" in defineWebhook({ role: '...' }) to grant least privilege.`,
      ),
      { status: 403 },
    );
  }
  return serviceRoles[0];
}

export function readOnlyTable(handle: ReadTable<UntypedRow>): ReadTable<UntypedRow> {
  const refuseWrite = () => {
    throw new Error('Custom routes have read-only database access; mutate state through App commands.');
  };
  return Object.freeze({
    ...handle,
    insert: refuseWrite,
    insertFile: refuseWrite,
    moveFile: refuseWrite,
    update: refuseWrite,
    remove: refuseWrite,
  });
}

function flatHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

function applySafeHeaders(res: ServerResponse, headers: Readonly<Record<string, string>> | undefined): void {
  if (!headers) return;
  for (const [key, value] of Object.entries(headers)) {
    if (!isValidHttpHeader(key, value)) continue;
    const lower = key.toLowerCase();
    if (FORBIDDEN_MIDDLEWARE_HEADERS.has(lower)) continue;
    try {
      res.setHeader(key, value);
    } catch {
      /* Ignore headers rejected by Node HTTP header validation. */
    }
  }
}

function readRawBody(req: IncomingMessage, signal: AbortSignal): Promise<Buffer | undefined> {
  if (SAFE_METHOD.has((req.method ?? 'GET').toUpperCase())) return Promise.resolve(undefined);
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_ROUTE_BODY_BYTES) {
    return Promise.reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
  }
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('Custom route timed out.'), { status: 504 }));
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      signal.removeEventListener('abort', onSignalAbort);
    };
    const finish = (err?: unknown, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err !== undefined) reject(err);
      else resolve(buf ?? Buffer.alloc(0));
    };
    const onSignalAbort = () => {
      req.resume();
      finish(Object.assign(new Error('Custom route timed out.'), { status: 504 }));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > MAX_ROUTE_BODY_BYTES) {
        req.pause();
        finish(Object.assign(new Error('Request body too large.'), { status: 413 }));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(undefined, chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0));
    const onError = (err: Error) => finish(err);
    const onAborted = () => finish(Object.assign(new Error('Custom route timed out.'), { status: 504 }));

    signal.addEventListener('abort', onSignalAbort, { once: true });
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  });
}

function toWebRequest(ctx: RequestContext, body: Buffer | undefined, signal: AbortSignal): Request {
  const origin = requestOrigin(ctx.req, ctx.bound) ?? 'http://localhost';
  const url = `${origin}${ctx.url.pathname}${ctx.url.search}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(ctx.req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  const method = (ctx.req.method ?? 'GET').toUpperCase();
  const init: RequestInit = { method, headers, signal };
  if (body !== undefined && !SAFE_METHOD.has(method)) {
    init.body = new Uint8Array(body);
  }
  return new Request(url, init);
}

const BUFFERED_RESPONSES = new WeakMap<Response, Buffer>();
const EMPTY_DB = Object.freeze({}) as Readonly<Record<string, ReadTable<UntypedRow>>>;
const EMPTY_PARAMS = Object.freeze({}) as Readonly<Record<string, string>>;
const ANONYMOUS_ACTOR: AppRouteActor = Object.freeze({ roles: Object.freeze([] as string[]), signedIn: false });

function normalizeInit(init: ResponseInit | number | undefined, contentType: string, byteLength?: number): ResponseInit {
  const base: ResponseInit = typeof init === 'number' ? { status: init } : { ...(init ?? {}) };
  const headers = new Headers(base.headers);
  if (!headers.has('content-type')) headers.set('content-type', contentType);
  if (byteLength !== undefined && !headers.has('content-length')) headers.set('content-length', String(byteLength));
  return { ...base, headers };
}

function makeBufferedResponse(body: string, contentType: string, init?: ResponseInit | number): Response {
  const buf = Buffer.from(body, 'utf8');
  const res = new Response(buf, normalizeInit(init, contentType, buf.byteLength));
  BUFFERED_RESPONSES.set(res, buf);
  return res;
}

export function createResponseHelpers(mount: AddressMount, rawId: string): RouteResponseHelpers {
  return {
    json(data, init) {
      return makeBufferedResponse(JSON.stringify(data), 'application/json; charset=utf-8', init);
    },
    text(body, init) {
      return makeBufferedResponse(body, 'text/plain; charset=utf-8', init);
    },
    html(body, init) {
      return makeBufferedResponse(body, 'text/html; charset=utf-8', init);
    },
    xml(body, init) {
      return makeBufferedResponse(body, 'application/xml; charset=utf-8', init);
    },
    sse(source, init) {
      const stream =
        source instanceof ReadableStream
          ? source
          : (() => {
              const iterator = source[Symbol.asyncIterator]();
              let cancelled = false;
              return new ReadableStream<Uint8Array>({
                async pull(controller) {
                  if (cancelled) return;
                  try {
                    const next = await iterator.next();
                    if (cancelled) return;
                    if (next.done) {
                      controller.close();
                      return;
                    }
                    const item = next.value;
                    let frame = '';
                    if (typeof item === 'string') {
                      const lines = item.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
                      frame = lines.map((line) => `data: ${line}\n`).join('') + '\n';
                    } else {
                      if (item.id !== undefined && item.id !== '') {
                        const safeId = String(item.id).replace(/[\r\n\0]+/g, '');
                        if (safeId) frame += `id: ${safeId}\n`;
                      }
                      if (item.event !== undefined && item.event !== '') {
                        const safeEvent = String(item.event).replace(/[\r\n\0]+/g, '');
                        if (safeEvent) frame += `event: ${safeEvent}\n`;
                      }
                      const payload = typeof item.data === 'string' ? item.data : JSON.stringify(item.data);
                      const lines = payload.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
                      frame += lines.map((line) => `data: ${line}\n`).join('') + '\n';
                    }
                    controller.enqueue(TEXT_ENCODER.encode(frame));
                  } catch (err) {
                    controller.error(err);
                  }
                },
                async cancel() {
                  cancelled = true;
                  await iterator.return?.().catch(() => {});
                },
              });
            })();
      const headers = new Headers(init?.headers);
      headers.set('content-type', 'text/event-stream; charset=utf-8');
      headers.set('cache-control', 'no-cache, no-transform');
      return new Response(stream, { ...init, headers });
    },
    redirect(to, status = 302) {
      const location = validateRedirectTarget(to, mount, rawId, true);
      return new Response(null, { status, headers: { location, 'cache-control': 'no-store' } });
    },
    notFound(message = 'Not found.') {
      return makeBufferedResponse(JSON.stringify({ error: message }), 'application/json; charset=utf-8', 404);
    },
  };
}

export function coerceRouteResponse(result: RouteReturn, helpers: RouteResponseHelpers): Response {
  if (result instanceof Response) return result;
  if (result === undefined) return new Response(null, { status: 204 });
  if (typeof result === 'string') return helpers.text(result);
  if (result instanceof Uint8Array) {
    const buf = Buffer.isBuffer(result) ? result : Buffer.from(result.buffer, result.byteOffset, result.byteLength);
    const res = new Response(buf as unknown as BodyInit, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(buf.byteLength) },
    });
    BUFFERED_RESPONSES.set(res, buf);
    return res;
  }
  return helpers.json(result);
}

interface DirectPayload {
  readonly buf: Buffer;
  readonly contentType: string;
}

function encodeDirectReturn(result: Exclude<RouteReturn, Response | void>): DirectPayload {
  if (typeof result === 'string') {
    return { buf: Buffer.from(result, 'utf8'), contentType: 'text/plain; charset=utf-8' };
  }
  if (result instanceof Uint8Array) {
    const buf = Buffer.isBuffer(result) ? result : Buffer.from(result.buffer, result.byteOffset, result.byteLength);
    return { buf, contentType: 'application/octet-stream' };
  }
  return { buf: Buffer.from(JSON.stringify(result), 'utf8'), contentType: 'application/json; charset=utf-8' };
}

interface PrecomputedRouteCacheHeaders {
  readonly cacheControl: string;
  readonly cacheTag?: string;
  readonly surrogateKey?: string;
}

const ROUTE_CACHE_HEADERS = new WeakMap<AppRoute, PrecomputedRouteCacheHeaders>();
function precomputedRouteCacheHeaders(appId: string, route: AppRoute): PrecomputedRouteCacheHeaders | undefined {
  if (!route.cache) return undefined;
  let cached = ROUTE_CACHE_HEADERS.get(route);
  if (cached) return cached;
  const window = cacheWindowSeconds(route.cache);
  const swr = window.staleWhileRevalidate ? `, stale-while-revalidate=${window.staleWhileRevalidate}` : '';
  const tags = [
    `mistri:${appId}`,
    ...route.reads.map((table) => `mistri:${appId}:${table}`),
    ...(route.cache.tags ?? []).map((tag) => `mistri:${appId}:tag:${tag}`),
  ];
  cached = {
    cacheControl: `public, max-age=0, s-maxage=${window.revalidate}${swr}`,
    ...(tags.length ? { cacheTag: tags.join(','), surrogateKey: tags.join(' ') } : {}),
  };
  ROUTE_CACHE_HEADERS.set(route, cached);
  return cached;
}

function buildWebResponseHeaders(webRes: Response, extraHeaders?: Readonly<Record<string, string>>): Record<string, string | string[]> {
  const setCookies: string[] = [];
  if (typeof (webRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function') {
    setCookies.push(...(webRes.headers as unknown as { getSetCookie: () => string[] }).getSetCookie());
  }
  const headers: Record<string, string | string[]> = {};
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (!isValidHttpHeader(k, v)) continue;
      if (!FORBIDDEN_MIDDLEWARE_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
    }
  }
  webRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie') return;
    if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') return;
    headers[lower] = value;
  });
  if (setCookies.length) headers['set-cookie'] = setCookies;
  if (!headers['x-content-type-options']) headers['x-content-type-options'] = 'nosniff';
  if (!headers['cache-control']) headers['cache-control'] = 'private, no-store';
  return headers;
}

/** Write a Web standard `Response` (including streaming `ReadableStream` bodies like SSE) to Node's `ServerResponse`. */
export function writeWebResponse(
  res: ServerResponse,
  webRes: Response,
  head: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): void | Promise<void> {
  // Fast synchronous path for helper-created buffered responses (avoids WHATWG ReadableStream allocation).
  const cachedBuf = !webRes.bodyUsed ? BUFFERED_RESPONSES.get(webRes) : undefined;
  if (cachedBuf !== undefined) {
    if (res.destroyed || res.writableEnded) return;
    const status = webRes.status || 200;
    const headers = buildWebResponseHeaders(webRes, extraHeaders);
    headers['content-length'] = String(cachedBuf.byteLength);
    res.writeHead(status, headers);
    res.end(head ? undefined : cachedBuf);
    return;
  }

  // HEAD can invoke a GET handler that has already started a producer.
  // A disconnected client can also leave a newly returned body unread.
  if (head || res.destroyed || res.writableEnded) {
    void webRes.body?.cancel().catch(() => {});
    if (res.destroyed || res.writableEnded) return;
  }
  const status = webRes.status || 200;
  const headers = buildWebResponseHeaders(webRes, extraHeaders);

  if (head || !webRes.body) {
    res.writeHead(status, headers);
    res.end();
    return;
  }

  const contentType = String(headers['content-type'] ?? '').toLowerCase();
  const isStream = contentType.includes('text/event-stream') || !webRes.headers.has('content-length');
  if (!isStream) {
    return webRes
      .arrayBuffer()
      .then((ab) => {
        if (res.destroyed || res.writableEnded) return;
        const buf = Buffer.from(ab);
        headers['content-length'] = String(buf.byteLength);
        res.writeHead(status, headers);
        res.end(buf);
      })
      .catch(() => {
        if (!res.destroyed && !res.writableEnded) res.end();
      });
  }
  delete headers['content-length'];
  res.writeHead(status, headers);
  return (async () => {
    const reader = webRes.body!.getReader();
    const onClose = () => {
      void reader.cancel().catch(() => {});
    };
    res.once('close', onClose);
    try {
      while (true) {
        if (res.destroyed || res.writableEnded) {
          await reader.cancel().catch(() => {});
          break;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) {
          const ok = res.write(value);
          if (!ok) {
            await new Promise<void>((resolve) => {
              const doneWait = () => {
                res.off('drain', doneWait);
                res.off('close', doneWait);
                resolve();
              };
              res.once('drain', doneWait);
              res.once('close', doneWait);
            });
          }
        }
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch {
      await reader.cancel().catch(() => {});
      if (!res.destroyed && !res.writableEnded) res.end();
    } finally {
      res.off('close', onClose);
    }
  })();
}

async function openRouteDb(
  ctx: RequestContext,
  host: NonNullable<RequestContext['appHosts']>[number],
  appId: string,
  route: AppRoute,
  isOpen: () => boolean,
  releases: Array<() => void>,
): Promise<Readonly<Record<string, ReadTable<UntypedRow>>>> {
  const reads = route.reads;
  if (!reads.length) return Object.freeze({});
  let schema: import('@mistriwork/engine/shared/schema.js').DatabaseSchema;
  let adapter: Adapter;
  if (route.kind === 'webhook') {
    const serviceRole = resolveWebhookServiceRole(host.app.app, route);
    if (serviceRole) {
      const connection = appEntrypoint(host, ctx.registry);
      if (!connection) {
        throw Object.assign(new Error('App has no database connection available.'), { status: 503 });
      }
      const resources = await loadAppRuntimeResources(ctx.registry, host.app.app, connection, (owner) =>
        releases.push(ctx.registry.lease(owner)),
      );
      const grant = resolveAppAccess(host.app.app, resources.schema, [serviceRole]);
      const authorized = authorizeResources(resources, grant);
      schema = authorized.schema;
      adapter = authorized.adapter;
    } else {
      const source = await resolveSource(ctx, appId);
      schema = source.schema;
      adapter = source.adapter;
    }
  } else {
    const source = await resolveSource(ctx, appId);
    schema = source.schema;
    adapter = source.adapter;
  }
  const idOf = (name: string) => tableNamed(schema, name)?.id;
  for (const name of reads) {
    if (idOf(name) === undefined) {
      throw Object.assign(new Error(`Caller cannot read resource "${name}".`), { status: 403 });
    }
  }
  const catalog = commandCatalog(withMachineStates(host.app.app, schema), reads, (name) => idOf(name)!);
  if (!catalog) {
    throw Object.assign(new Error('Caller cannot read declared route resources.'), { status: 403 });
  }
  const revoked = () => Object.assign(new Error('Custom route timed out.'), { status: 504 });
  const tx = Object.freeze({
    query: async (request: Parameters<Adapter['query']>[0]) => {
      if (!isOpen()) throw revoked();
      const result = await adapter.query({ ...request, table: idOf(request.table)! });
      if (!isOpen()) throw revoked();
      return result;
    },
    count: async (table: string, filter?: Parameters<Adapter['count']>[1]) => {
      if (!isOpen()) throw revoked();
      if (!adapter.count) throw Object.assign(new Error(`Cannot count "${table}" here.`), { status: 403 });
      const result = await adapter.count(idOf(table)!, filter);
      if (!isOpen()) throw revoked();
      return result;
    },
    ...(adapter.aggregate
      ? {
          aggregate: async (request: Parameters<NonNullable<Adapter['aggregate']>>[0]) => {
            if (!isOpen()) throw revoked();
            const result = await adapter.aggregate!({ ...request, table: idOf(request.table)! });
            if (!isOpen()) throw revoked();
            return result;
          },
        }
      : {}),
  });
  const handles = createCommandDb({
    tx,
    catalog,
    read: reads,
    write: [],
    now: () => new Date(),
  });
  return Object.freeze(Object.fromEntries(Object.entries(handles).map(([name, handle]) => [name, readOnlyTable(handle)])));
}

async function verifyWebhookRequest(
  verify: WebhookVerify,
  req: Request,
  rawBytes: Uint8Array,
  rawBody: string,
  headers: Readonly<Record<string, string>>,
): Promise<boolean> {
  if (typeof verify === 'function') {
    return Boolean(await verify({ req, rawBody, rawBytes, headers, env: process.env }));
  }
  const secretValue = process.env[verify.secret];
  if (!secretValue) return false;
  const incomingRaw = headers[verify.header];
  if (!incomingRaw) return false;
  const stripped = verify.prefix
    ? incomingRaw.startsWith(verify.prefix)
      ? incomingRaw.slice(verify.prefix.length)
      : undefined
    : incomingRaw;
  if (!stripped) return false;
  const encoding = verify.encoding ?? 'hex';
  const expected = createHmac(verify.hmac, secretValue).update(rawBytes).digest(encoding);
  const actualBuf = Buffer.from(stripped, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/** Run a sequence of `AppMiddleware` handlers, returning short-circuit status or collected safe headers. */
async function runMiddlewareChain(
  ctx: RequestContext,
  rawId: string,
  inAppPath: string,
  middlewares: readonly AppMiddleware[],
  options: { readonly allowRewrite?: boolean; readonly routes?: readonly LoadedAppRoute[] } = {},
): Promise<
  | { readonly handled: true }
  | { readonly handled: false; readonly rewrittenPath?: string; readonly headers: Readonly<Record<string, string>> }
> {
  const roles = sessionRoles(ctx.identity.role);
  const actor: AppMiddlewareActor = Object.freeze({
    ...(ctx.identity.id !== undefined ? { account: String(ctx.identity.id) } : {}),
    roles: Object.freeze([...roles]),
    signedIn: ctx.identity.id !== undefined,
  });
  const headersIn = flatHeaders(ctx.req);
  const cookies = parseRequestCookies(ctx.req.headers.cookie);
  const method = (ctx.req.method ?? 'GET').toUpperCase();
  const collectedHeaders: Record<string, string> = {};
  let currentPath = inAppPath;

  for (const middleware of middlewares) {
    const matchCtx: AppMiddlewareMatchContext = {
      path: currentPath,
      search: ctx.url.search,
      method,
      headers: headersIn,
      cookies,
      actor,
      env: process.env,
    };

    const controller = new AbortController();
    const onClose = () => controller.abort();
    ctx.res.once('close', onClose);
    const timer = setTimeout(() => controller.abort(), middleware.timeout);
    timer.unref();
    try {
      if (!middlewareMatches(middleware, matchCtx)) continue;
      if (controller.signal.aborted) {
        throw Object.assign(new Error('Middleware timed out.'), { status: 504 });
      }
      const mwCtx = createMiddlewareContext(matchCtx, controller.signal, collectedHeaders);
      const decision = await Promise.race([
        Promise.resolve(middleware.handle(mwCtx)),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Middleware timed out.'), { status: 504 })), {
            once: true,
          });
        }),
      ]);
      const control = readMiddlewareControl(decision);
      if (!control) continue;
      if (control.kind === 'respond') {
        await writeWebResponse(ctx.res, control.response, method === 'HEAD', collectedHeaders);
        return { handled: true };
      }
      if (control.kind === 'redirect') {
        const status = control.status ?? 302;
        let location: string;
        try {
          location = validateRedirectTarget(control.to, ctx.mount, rawId, false);
        } catch (err) {
          send(ctx.res, 500, { error: (err as Error).message });
          return { handled: true };
        }
        ctx.res
          .writeHead(status, {
            ...collectedHeaders,
            location,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          })
          .end();
        return { handled: true };
      }
      if (control.kind === 'rewrite') {
        if (options.allowRewrite === false) {
          send(ctx.res, 500, { error: 'Per-route middleware cannot rewrite the request path.' });
          return { handled: true };
        }
        let normalized: string;
        try {
          normalized = validateRewriteTarget(control.to);
        } catch (err) {
          send(ctx.res, 500, { error: (err as Error).message });
          return { handled: true };
        }
        if (isWebhookPath(options.routes, currentPath) || isWebhookPath(options.routes, normalized)) {
          send(ctx.res, 500, { error: 'Middleware cannot rewrite to or from a webhook path.' });
          return { handled: true };
        }
        currentPath = normalized;
      }
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
      if (!ctx.res.destroyed && !ctx.res.writableEnded) {
        send(ctx.res, status, { error: status === 504 ? 'Middleware timed out.' : 'Middleware error.' });
      }
      return { handled: true };
    } finally {
      clearTimeout(timer);
      ctx.res.off('close', onClose);
    }
  }

  return {
    handled: false,
    ...(currentPath !== inAppPath ? { rewrittenPath: `/${rawId}${currentPath === '/' ? '' : currentPath}` } : {}),
    headers: collectedHeaders,
  };
}

/**
 * Dispatch a request matching `routes/*.route.{ts,js}` on the addressed App (both `defineRoute` and `defineWebhook`).
 * Returns `true` if a custom route/webhook matched and handled the response, `false` otherwise.
 */
export async function customRouteDispatch(ctx: RequestContext): Promise<boolean> {
  if (ctx.path.startsWith('/api/')) return false;
  const [, rawId, ...rawRest] = ctx.path.split('/');
  if (!rawId || !rawRest.length) return false;
  const appId = decodeSegment(rawId);
  const host = (ctx.appHosts ?? []).find((h) => h.app.app.id === appId);
  if (!host?.app.routes?.length || isTenantApp(host.app.app) || isRowPolicyApp(host.app.app)) return false;
  const segments = rawRest.filter(Boolean).map(decodeSegment);
  const matched = matchAppRoute(host.app.routes, segments);
  if (!matched) return false;

  if (host.unavailable || ctx.hostingError) {
    ctx.res.setHeader('cache-control', 'no-store');
    send(ctx.res, 503, { error: host.unavailable ?? ctx.hostingError ?? 'Application is temporarily unavailable.' });
    return true;
  }

  const { route } = matched.route;
  const method = (ctx.req.method ?? 'GET').toUpperCase() as AppRouteMethod;
  const head = method === 'HEAD';
  const methodAllowed = route.methods.includes(method) || (head && route.methods.includes('GET'));
  if (!methodAllowed) {
    const allow = route.methods.includes('GET') && !route.methods.includes('HEAD') ? [...route.methods, 'HEAD'] : route.methods;
    ctx.res.writeHead(405, { allow: allow.join(', '), 'x-content-type-options': 'nosniff' }).end('Method not allowed');
    return true;
  }

  const roles = sessionRoles(ctx.identity.role);
  const signedIn = ctx.identity.id !== undefined;
  const actor: AppRouteActor = Object.freeze({
    ...(ctx.identity.id !== undefined ? { account: String(ctx.identity.id) } : {}),
    roles: Object.freeze([...roles]),
    signedIn,
  });

  /* Enforce route auth declaration (webhooks are always public + verified below). */
  if (route.kind === 'route') {
    if (route.auth === 'signedIn') {
      if (!signedIn) {
        send(ctx.res, 401, { error: 'Sign in required.' });
        return true;
      }
    } else if (typeof route.auth === 'object') {
      if (!signedIn) {
        send(ctx.res, 401, { error: 'Sign in required.' });
        return true;
      }
      if (!route.auth.roles.some((r) => roles.includes(r))) {
        send(ctx.res, 403, { error: 'Forbidden.' });
        return true;
      }
    }
  }

  /* Composable per-route middleware (`defineRoute({ middleware: [...] })`). */
  let routeMwHeaders: Readonly<Record<string, string>> = {};
  if (route.middleware?.length) {
    const inAppPath = `/${segments.join('/')}`;
    const mwOutcome = await runMiddlewareChain(ctx, rawId, inAppPath, route.middleware, { allowRewrite: false });
    if (mwOutcome.handled) return true;
    routeMwHeaders = mwOutcome.headers;
  }

  let open = true;
  let controller: AbortController | undefined;
  let onClose: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ensureAbort = (): AbortController => {
    if (controller) return controller;
    controller = new AbortController();
    onClose = () => {
      open = false;
      controller!.abort();
    };
    ctx.res.once('close', onClose);
    timer = setTimeout(() => {
      open = false;
      controller!.abort();
    }, route.timeout);
    timer.unref();
    return controller;
  };
  const dbReleases: Array<() => void> = [];

  try {
    const isSafeMethod = SAFE_METHOD.has(method);
    const rawBodyBuf = isSafeMethod ? undefined : await readRawBody(ctx.req, ensureAbort().signal);
    let cachedWebReq: Request | undefined;
    const getWebReq = () => (cachedWebReq ??= toWebRequest(ctx, rawBodyBuf, ensureAbort().signal));

    if (route.kind === 'webhook') {
      const webReq = getWebReq();
      const headersIn = flatHeaders(ctx.req);
      const rawBytes = rawBodyBuf ? new Uint8Array(rawBodyBuf) : new Uint8Array(0);
      const rawBody = rawBodyBuf ? rawBodyBuf.toString('utf8') : '';
      const verified = route.verify ? await verifyWebhookRequest(route.verify, webReq, rawBytes, rawBody, headersIn) : false;
      if (!verified) {
        send(ctx.res, 401, { error: 'Webhook verification failed.' });
        return true;
      }
    }

    const db =
      route.reads.length === 0
        ? EMPTY_DB
        : await openRouteDb(ctx, host, appId, route, () => open && !ensureAbort().signal.aborted, dbReleases);
    const helpers = createResponseHelpers(ctx.mount, rawId);

    const authRuntime = host.auth ?? ctx.signedIn?.auth;
    const userToken = async (provider?: string): Promise<string | undefined> => {
      if (ctx.identity.id === undefined || !authRuntime?.userAccessToken) return undefined;
      return authRuntime.userAccessToken(String(ctx.identity.id), provider !== undefined ? { provider } : undefined);
    };

    const run = async (
      commandName: string,
      input?: Record<string, unknown>,
      options?: {
        readonly key?: Readonly<Record<string, string | number>>;
        readonly expectedVersion?: number;
        readonly idempotencyKey?: string;
      },
    ) => {
      const ctrl = ensureAbort();
      if (!open || ctrl.signal.aborted) {
        throw Object.assign(new Error('Custom route timed out.'), { status: 504 });
      }
      if (!route.commands.includes(commandName)) {
        throw Object.assign(new Error(`Command "${commandName}" is not declared in this route's commands list.`), { status: 403 });
      }
      const registry = host.app.commands?.registry ?? (ctx.commands?.appId === appId ? ctx.commands.registry : undefined);
      if (!registry) {
        throw Object.assign(new Error('App has no command registry loaded.'), { status: 500 });
      }
      const commandDef = Object.hasOwn(registry, commandName) ? registry[commandName] : undefined;
      if (!commandDef) {
        throw Object.assign(new Error(`Unknown command "${commandName}".`), { status: 404 });
      }
      let cmdActor: BusinessCommandActor;
      if (route.kind === 'webhook') {
        const serviceRole = resolveWebhookServiceRole(host.app.app, route);
        if (serviceRole) {
          const slug =
            matched.route.pattern
              .replace(/[^a-z0-9_-]+/gi, '-')
              .replace(/^-+|-+$/g, '')
              .toLowerCase()
              .slice(0, 54) || 'route';
          cmdActor = { id: `service:webhook-${slug}`, appId, roles: [serviceRole], kind: 'service' };
        } else if (commandDef.public) {
          cmdActor = { id: `webhook:${matched.route.pattern}`, appId, roles: [], kind: 'public' };
        } else {
          throw Object.assign(new Error(`Webhook command "${commandName}" requires a service role (service: true) or a public command.`), {
            status: 403,
          });
        }
      } else if (ctx.identity.id !== undefined) {
        cmdActor = sessionCommandActor(ctx.identity, String(ctx.identity.id), appId);
      } else if (commandDef.public) {
        cmdActor = { id: publicActorId(matched.route.pattern), appId, roles: [], kind: 'public' };
      } else {
        throw Object.assign(new Error('Sign in required to run this command.'), { status: 401 });
      }
      const connection = appEntrypoint(host, ctx.registry);
      if (!connection) {
        throw Object.assign(new Error('App has no database connection available.'), { status: 500 });
      }
      const releases: Array<() => void> = [];
      try {
        const resources = await loadAppRuntimeResources(ctx.registry, host.app.app, connection, (owner) =>
          releases.push(ctx.registry.lease(owner)),
        );
        const { binding } = bindHttpBusinessCommands(
          host.app.app,
          registry,
          resources,
          (owner) => ctx.registry.configOf(owner)?.writable === true,
          ctx.commands?.appId === appId ? ctx.commands.events : undefined,
        );
        const envelope = {
          command: commandName,
          commandVersion: commandDef.version,
          key: options?.key ?? {},
          expectedVersion: options?.expectedVersion ?? 0,
          input: input ?? {},
          idempotencyKey: options?.idempotencyKey ?? randomUUID(),
        };
        const out = await hearingWrites(async (heard) => {
          const answer = await executeBusinessCommand(binding, cmdActor, envelope, {
            signal: ctrl.signal,
            ...(route.kind === 'route' && ctx.identity.id !== undefined ? { userToken } : {}),
          });
          const tables = [...new Set([...heard.values()].flat())];
          if (tables.length) invalidatePublicTables(ctx.registry, appId, tables);
          else if (answer.status === 'applied') invalidatePublicApp(ctx.registry, appId);
          return answer;
        });
        return out.result;
      } finally {
        for (const release of releases.reverse()) release();
      }
    };

    const invalidateTags = async (tags: readonly string[]) => {
      if (!tags.length) return;
      publicPageCacheFor(ctx.registry).invalidateTags(appId, tags);
    };

    const paramsObj = Object.keys(matched.params).length === 0 ? EMPTY_PARAMS : Object.freeze({ ...matched.params });
    const handlerCtx =
      route.kind === 'webhook'
        ? (() => {
            const rawBytes = rawBodyBuf ? new Uint8Array(rawBodyBuf) : new Uint8Array(0);
            const rawBody = rawBodyBuf ? rawBodyBuf.toString('utf8') : '';
            return {
              req: getWebReq(),
              rawBody,
              rawBytes,
              bodyJson: <T = unknown>() => JSON.parse(rawBody) as T,
              params: paramsObj,
              query: ctx.url.searchParams,
              db,
              run,
              invalidateTags,
              signal: ensureAbort().signal,
              json: helpers.json,
              text: helpers.text,
            };
          })()
        : {
            ...helpers,
            get req() {
              return getWebReq();
            },
            params: paramsObj,
            query: ctx.url.searchParams,
            db,
            actor,
            run,
            invalidateTags,
            userToken,
            get signal() {
              return ensureAbort().signal;
            },
          };

    if (controller?.signal.aborted) {
      throw Object.assign(new Error('Custom route timed out.'), { status: 504 });
    }
    const rawResult = route.handle(handlerCtx as never);
    let result: RouteReturn;
    if (
      rawResult !== null &&
      (typeof rawResult === 'object' || typeof rawResult === 'function') &&
      typeof (rawResult as PromiseLike<RouteReturn>).then === 'function'
    ) {
      const sig = ensureAbort().signal;
      result = await Promise.race([
        rawResult as PromiseLike<RouteReturn>,
        new Promise<never>((_, reject) => {
          sig.addEventListener('abort', () => reject(Object.assign(new Error('Custom route timed out.'), { status: 504 })), {
            once: true,
          });
        }),
      ]);
    } else {
      result = rawResult as RouteReturn;
    }

    const cacheableMethod = method === 'GET' || method === 'HEAD';
    const hasCookieSession = hasSessionCookie(ctx.req.headers.cookie) || Boolean(ctx.req.headers.cookie?.includes('session_token='));
    const hasAuthHeader =
      Boolean(ctx.req.headers.authorization) ||
      Boolean(ctx.bound?.identityHeader && ctx.req.headers[ctx.bound.identityHeader.toLowerCase()]);
    const canAttachPublicCache = Boolean(
      route.cache && route.auth === 'public' && !signedIn && cacheableMethod && !hasCookieSession && !hasAuthHeader,
    );

    // Direct synchronous buffer fast path for string, Uint8Array/Buffer, and plain-object returns (avoids constructing a Web Response).
    if (result !== undefined && !(result instanceof Response)) {
      if (ctx.res.destroyed || ctx.res.writableEnded) return true;
      const { buf, contentType } = encodeDirectReturn(result);
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(routeMwHeaders)) {
        if (!isValidHttpHeader(k, v)) continue;
        if (!FORBIDDEN_MIDDLEWARE_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
      }
      headers['content-type'] = contentType;
      headers['content-length'] = String(buf.byteLength);
      if (!headers['x-content-type-options']) headers['x-content-type-options'] = 'nosniff';
      const cacheHeaders = canAttachPublicCache ? precomputedRouteCacheHeaders(appId, route) : undefined;
      if (cacheHeaders && !headers['cache-control']) {
        headers['cache-control'] = cacheHeaders.cacheControl;
        if (cacheHeaders.cacheTag) headers['cache-tag'] = cacheHeaders.cacheTag;
        if (cacheHeaders.surrogateKey) headers['surrogate-key'] = cacheHeaders.surrogateKey;
      } else if (!headers['cache-control']) {
        headers['cache-control'] = 'private, no-store';
      }
      ctx.res.writeHead(200, headers);
      ctx.res.end(head ? undefined : buf);
      return true;
    }

    const webRes = coerceRouteResponse(result, helpers);
    /* Apply declarative public route cache headers only on anonymous, cookie-free, auth-header-free GET/HEAD 200 responses. */
    if (canAttachPublicCache && route.cache && webRes.status === 200 && !webRes.headers.has('cache-control')) {
      const hasSetCookie =
        webRes.headers.has('set-cookie') ||
        (typeof (webRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function' &&
          (webRes.headers as unknown as { getSetCookie: () => string[] }).getSetCookie().length > 0);
      if (!hasSetCookie) {
        const cacheHeaders = precomputedRouteCacheHeaders(appId, route);
        if (cacheHeaders) {
          webRes.headers.set('cache-control', cacheHeaders.cacheControl);
          if (cacheHeaders.cacheTag) webRes.headers.set('cache-tag', cacheHeaders.cacheTag);
          if (cacheHeaders.surrogateKey) webRes.headers.set('surrogate-key', cacheHeaders.surrogateKey);
        }
      }
    }
    const writePending = writeWebResponse(ctx.res, webRes, head, routeMwHeaders);
    if (writePending) await writePending;
    return true;
  } catch (error) {
    if (error instanceof AppAccessDenied) {
      if (!ctx.res.destroyed && !ctx.res.writableEnded) send(ctx.res, 403, { error: 'Forbidden.' });
      return true;
    }
    if (error instanceof HttpError) {
      if (!ctx.res.destroyed && !ctx.res.writableEnded) send(ctx.res, error.status, { error: error.message });
      return true;
    }
    if (error && typeof error === 'object' && 'code' in error && 'outcome' in error) {
      const mapped = businessCommandHttpError(error);
      if (!ctx.res.destroyed && !ctx.res.writableEnded) send(ctx.res, mapped.status, mapped.body);
      return true;
    }
    const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
    const message =
      status === 504
        ? 'Custom route timed out.'
        : status === 413 || status === 403 || status === 401 || status === 404
          ? (error as Error).message
          : 'Custom route failed.';
    if (!ctx.res.destroyed && !ctx.res.writableEnded) send(ctx.res, status, { error: message });
    return true;
  } finally {
    open = false;
    if (timer) clearTimeout(timer);
    if (onClose) ctx.res.off('close', onClose);
    for (const release of dbReleases.reverse()) release();
  }
}

const STATIC_PUBLIC_ROUTE_INDEX = new WeakMap<readonly LoadedAppRoute[], Map<string, LoadedAppRoute>>();

function staticPublicRouteMap(routes: readonly LoadedAppRoute[]): Map<string, LoadedAppRoute> {
  let map = STATIC_PUBLIC_ROUTE_INDEX.get(routes);
  if (map) return map;
  map = new Map();
  for (const entry of routes) {
    const { route } = entry;
    if (
      route.kind === 'route' &&
      route.auth === 'public' &&
      route.reads.length === 0 &&
      route.commands.length === 0 &&
      !route.middleware?.length &&
      route.methods.includes('GET') &&
      entry.segments.length > 0 &&
      entry.segments.every((seg) => seg.kind === 'static')
    ) {
      map.set(entry.pattern, entry);
    }
  }
  STATIC_PUBLIC_ROUTE_INDEX.set(routes, map);
  return map;
}

const REFUSE_UNDECLARED_COMMAND = async (commandName: string) => {
  throw Object.assign(new Error(`Command "${commandName}" is not declared in this route's commands list.`), { status: 403 });
};
const NO_USER_TOKEN = async () => undefined;
const EMPTY_SEARCH_PARAMS = new URLSearchParams();

function writeCustomRouteError(res: ServerResponse, error: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (error instanceof AppAccessDenied) {
    send(res, 403, { error: 'Forbidden.' });
    return;
  }
  if (error instanceof HttpError) {
    send(res, error.status, { error: error.message });
    return;
  }
  const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
  const message =
    status === 504
      ? 'Custom route timed out.'
      : status === 413 || status === 403 || status === 401 || status === 404
        ? (error as Error).message
        : 'Custom route failed.';
  send(res, status, { error: message });
}

const CACHED_ROUTE_HELPERS = new WeakMap<AddressMount, Map<string, RouteResponseHelpers>>();
function cachedResponseHelpers(mount: AddressMount, appId: string): RouteResponseHelpers {
  let byApp = CACHED_ROUTE_HELPERS.get(mount);
  if (!byApp) {
    byApp = new Map();
    CACHED_ROUTE_HELPERS.set(mount, byApp);
  }
  let helpers = byApp.get(appId);
  if (!helpers) {
    helpers = createResponseHelpers(mount, appId);
    byApp.set(appId, helpers);
  }
  return helpers;
}

function writeDirectStaticReturn(
  res: ServerResponse,
  head: boolean,
  appId: string,
  route: AppRoute,
  result: Exclude<RouteReturn, Response | void>,
): void {
  if (res.destroyed || res.writableEnded) return;
  const { buf, contentType } = encodeDirectReturn(result);
  const cacheHeaders = precomputedRouteCacheHeaders(appId, route);
  if (!cacheHeaders) {
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': buf.byteLength,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    res.end(head ? undefined : buf);
    return;
  }
  const headers: Record<string, string | number> = {
    'content-type': contentType,
    'content-length': buf.byteLength,
    'x-content-type-options': 'nosniff',
    'cache-control': cacheHeaders.cacheControl,
  };
  if (cacheHeaders.cacheTag) headers['cache-tag'] = cacheHeaders.cacheTag;
  if (cacheHeaders.surrogateKey) headers['surrogate-key'] = cacheHeaders.surrogateKey;
  res.writeHead(200, headers);
  res.end(head ? undefined : buf);
}

/**
 * O(1) synchronous fast path for anonymous `GET`/`HEAD` static-path public `defineRoute`s
 * with zero declared `reads`, zero `commands`, and zero middleware.
 * Caller MUST have already verified `Host` through the door (`{ writing: false }`),
 * absence of cookies/authorization/identity headers/origin, and absence of App middleware/redirects/rewrites.
 * Returns `true` if handled, `false` to fall through to the full dispatcher.
 */
export function tryFastStaticPublicRoute(input: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly pathname: string;
  readonly url?: URL;
  readonly mount: AddressMount;
  readonly bound: RequestContext['bound'];
  readonly registry: RequestContext['registry'];
  readonly appId: string;
  readonly routes: readonly LoadedAppRoute[];
}): boolean {
  const { req, res, pathname, mount, bound, registry, appId, routes } = input;
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') return false;
  const prefix = `/${appId}/`;
  if (!pathname.startsWith(prefix)) return false;
  const inAppPath = pathname.slice(appId.length + 1);
  const entry = staticPublicRouteMap(routes).get(inAppPath);
  if (!entry) return false;

  const { route } = entry;
  const head = method === 'HEAD';

  // Zero-argument handler fast path (e.g. `() => 'Hello, World!'`, `() => HELLO_BUF`, `() => ({ ok: true })`):
  // skips allocating handlerCtx, URL, AbortController, and closures completely on synchronous direct returns.
  if (route.handle.length === 0) {
    try {
      const rawResult = (route.handle as () => RouteReturn | Promise<RouteReturn>)();
      if (
        rawResult !== undefined &&
        !(rawResult instanceof Response) &&
        !(
          rawResult !== null &&
          (typeof rawResult === 'object' || typeof rawResult === 'function') &&
          typeof (rawResult as PromiseLike<RouteReturn>).then === 'function'
        )
      ) {
        writeDirectStaticReturn(res, head, appId, route, rawResult as Exclude<RouteReturn, Response | void>);
        return true;
      }
      if (rawResult instanceof Response) {
        if (route.cache && rawResult.status === 200 && !rawResult.headers.has('cache-control')) {
          const hasSetCookie =
            rawResult.headers.has('set-cookie') ||
            (typeof (rawResult.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function' &&
              (rawResult.headers as unknown as { getSetCookie: () => string[] }).getSetCookie().length > 0);
          if (!hasSetCookie) {
            const cacheHeaders = precomputedRouteCacheHeaders(appId, route);
            if (cacheHeaders) {
              rawResult.headers.set('cache-control', cacheHeaders.cacheControl);
              if (cacheHeaders.cacheTag) rawResult.headers.set('cache-tag', cacheHeaders.cacheTag);
              if (cacheHeaders.surrogateKey) rawResult.headers.set('surrogate-key', cacheHeaders.surrogateKey);
            }
          }
        }
        const pending = writeWebResponse(res, rawResult, head);
        if (pending) void pending.catch((error) => writeCustomRouteError(res, error));
        return true;
      }
      if (rawResult === undefined) {
        res.writeHead(204, { 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' }).end();
        return true;
      }
      // Async zero-arg handler: fall through to timeout-guarded promise handling below.
      const ctrl = new AbortController();
      const onClose = () => ctrl.abort();
      res.once('close', onClose);
      const timer = setTimeout(() => ctrl.abort(), route.timeout);
      timer.unref();
      const helpers = cachedResponseHelpers(mount, appId);
      void Promise.race([
        rawResult as PromiseLike<RouteReturn>,
        new Promise<never>((_, reject) => {
          ctrl.signal.addEventListener('abort', () => reject(Object.assign(new Error('Custom route timed out.'), { status: 504 })), {
            once: true,
          });
        }),
      ])
        .then((resolved) => {
          if (resolved !== undefined && !(resolved instanceof Response)) {
            writeDirectStaticReturn(res, head, appId, route, resolved);
            return;
          }
          const webRes = coerceRouteResponse(resolved, helpers);
          return writeWebResponse(res, webRes, head);
        })
        .catch((error) => writeCustomRouteError(res, error))
        .finally(() => {
          clearTimeout(timer);
          res.off('close', onClose);
        });
      return true;
    } catch (error) {
      writeCustomRouteError(res, error);
      return true;
    }
  }

  const helpers = cachedResponseHelpers(mount, appId);
  let resolvedUrl = input.url;
  const getUrl = (): URL => {
    if (resolvedUrl) return resolvedUrl;
    resolvedUrl = new URL(req.url ?? '/', 'http://localhost');
    resolvedUrl.pathname = pathname;
    return resolvedUrl;
  };

  let controller: AbortController | undefined;
  let onClose: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ensureAbort = (): AbortController => {
    if (controller) return controller;
    controller = new AbortController();
    onClose = () => controller!.abort();
    res.once('close', onClose);
    timer = setTimeout(() => controller!.abort(), route.timeout);
    timer.unref();
    return controller;
  };
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (onClose) res.off('close', onClose);
  };

  let cachedWebReq: Request | undefined;
  const handlerCtx = {
    json: helpers.json,
    text: helpers.text,
    html: helpers.html,
    xml: helpers.xml,
    sse: helpers.sse,
    redirect: helpers.redirect,
    notFound: helpers.notFound,
    get req() {
      const u = getUrl();
      return (cachedWebReq ??= toWebRequest(
        { req, res, url: u, path: pathname, bound, mount, registry } as unknown as RequestContext,
        undefined,
        ensureAbort().signal,
      ));
    },
    params: EMPTY_PARAMS,
    get query() {
      return resolvedUrl ? resolvedUrl.searchParams : EMPTY_SEARCH_PARAMS;
    },
    db: EMPTY_DB,
    actor: ANONYMOUS_ACTOR,
    run: REFUSE_UNDECLARED_COMMAND,
    invalidateTags: async (tags: readonly string[]) => {
      if (!tags.length) return;
      publicPageCacheFor(registry).invalidateTags(appId, tags);
    },
    userToken: NO_USER_TOKEN,
    get signal() {
      return ensureAbort().signal;
    },
  };

  const finishResult = (result: RouteReturn): void | Promise<void> => {
    if (res.destroyed || res.writableEnded) return;
    if (result !== undefined && !(result instanceof Response)) {
      writeDirectStaticReturn(res, head, appId, route, result);
      return;
    }
    const webRes = coerceRouteResponse(result, helpers);
    if (route.cache && webRes.status === 200 && !webRes.headers.has('cache-control')) {
      const hasSetCookie =
        webRes.headers.has('set-cookie') ||
        (typeof (webRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function' &&
          (webRes.headers as unknown as { getSetCookie: () => string[] }).getSetCookie().length > 0);
      if (!hasSetCookie) {
        const cacheHeaders = precomputedRouteCacheHeaders(appId, route);
        if (cacheHeaders) {
          webRes.headers.set('cache-control', cacheHeaders.cacheControl);
          if (cacheHeaders.cacheTag) webRes.headers.set('cache-tag', cacheHeaders.cacheTag);
          if (cacheHeaders.surrogateKey) webRes.headers.set('surrogate-key', cacheHeaders.surrogateKey);
        }
      }
    }
    return writeWebResponse(res, webRes, head);
  };

  try {
    const rawResult = route.handle(handlerCtx as never);
    if (
      rawResult !== null &&
      (typeof rawResult === 'object' || typeof rawResult === 'function') &&
      typeof (rawResult as PromiseLike<RouteReturn>).then === 'function'
    ) {
      const sig = ensureAbort().signal;
      void Promise.race([
        rawResult as PromiseLike<RouteReturn>,
        new Promise<never>((_, reject) => {
          sig.addEventListener('abort', () => reject(Object.assign(new Error('Custom route timed out.'), { status: 504 })), {
            once: true,
          });
        }),
      ])
        .then((resolved) => finishResult(resolved))
        .catch((error) => writeCustomRouteError(res, error))
        .finally(cleanup);
      return true;
    }
    const pending = finishResult(rawResult as RouteReturn);
    if (pending) {
      void pending.catch((error) => writeCustomRouteError(res, error)).finally(cleanup);
    } else {
      cleanup();
    }
    return true;
  } catch (error) {
    writeCustomRouteError(res, error);
    cleanup();
    return true;
  }
}

/**
 * Run scoped per-App `middleware.ts` BEFORE redirects, rewrites, custom routes, and shell serving.
 * Always runs AFTER `door` and NEVER on `/api/*`.
 */
export async function runAppMiddleware(
  ctx: RequestContext,
  host?: {
    readonly unavailable?: string;
    readonly app: {
      readonly app?: Parameters<typeof isTenantApp>[0] & Parameters<typeof isRowPolicyApp>[0];
      readonly routes?: readonly LoadedAppRoute[];
      readonly middleware?: Pick<LoadedAppMiddleware, 'middleware'>;
    };
  },
): Promise<{ kind: 'handled' } | { kind: 'rewrite'; path: string } | { kind: 'continue' }> {
  if (ctx.path.startsWith('/api/')) return { kind: 'continue' };
  const [, rawId, ...rawRest] = ctx.path.split('/');
  if (!rawId) return { kind: 'continue' };
  const appId = decodeSegment(rawId);
  const resolvedHost = host ?? (ctx.appHosts ?? []).find((h) => h.app.app.id === appId);
  const middleware = resolvedHost?.app.middleware?.middleware;
  if (
    !middleware ||
    resolvedHost?.unavailable ||
    ctx.hostingError ||
    (resolvedHost?.app.app && (isTenantApp(resolvedHost.app.app) || isRowPolicyApp(resolvedHost.app.app)))
  ) {
    return { kind: 'continue' };
  }

  const inAppPath = rawRest.length ? `/${rawRest.filter(Boolean).map(decodeSegment).join('/')}` : '/';
  const handlers: readonly AppMiddleware[] = 'handle' in middleware ? [middleware] : middleware;
  const outcome = await runMiddlewareChain(ctx, rawId, inAppPath, handlers, {
    allowRewrite: true,
    routes: resolvedHost.app.routes,
  });
  if (outcome.handled) return { kind: 'handled' };
  applySafeHeaders(ctx.res, outcome.headers);
  if (outcome.rewrittenPath) return { kind: 'rewrite', path: outcome.rewrittenPath };
  return { kind: 'continue' };
}
