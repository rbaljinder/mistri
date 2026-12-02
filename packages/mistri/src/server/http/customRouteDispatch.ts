/**
 * HTTP dispatch for custom App routes (`routes/*.route.ts`) and scoped per-App middleware (`middleware.ts`).
 *
 * Both run strictly AFTER Mistri's `door` (host, origin, auth/session, row policy):
 *   - Custom routes enforce explicit `auth` (`'public' | 'signedIn' | { roles }`), expose only
 *     a read-only `db` handle scoped to the caller's grants, stream Web `Response` bodies (including
 *     SSE / `ReadableStream`), and provide `invalidateTags()` for on-demand ISR cache purging.
 *   - Scoped middleware inspects request metadata/cookies/actor within a strict timeout and may
 *     add safe response headers, redirect, rewrite internally, or short-circuit with a Web `Response`
 *     without ever bypassing `door`, RBAC, field projection, or CSP invariants.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import { outward } from '@mistriwork/engine/shared/mount.js';
import { tableNamed } from '@mistriwork/engine/shared/schema.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { send } from '@mistriwork/engine/server/http/reply.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import type { AppHost } from '../app/apps.js';
import { matchAppRoute, type AppRouteActor, type AppRouteMethod } from '../app/appRoutes.js';
import { FORBIDDEN_MIDDLEWARE_HEADERS, middlewareMatches, parseRequestCookies, type AppMiddlewareDecision } from '../app/appMiddleware.js';
import { commandCatalog, createCommandDb, type ReadTable, type UntypedRow } from '../commands/commandDb.js';
import { sessionRoles } from '../../shared/appViewRoles.js';
import { resolveSource } from './source.js';
import { publicPageCacheFor } from './publicPageCache.js';

const MAX_ROUTE_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

function readOnlyTable(handle: ReadTable<UntypedRow>): ReadTable<UntypedRow> {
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

async function readIncomingBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body exceeds 10 MiB limit.'), { status: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function toWebRequest(ctx: RequestContext, signal: AbortSignal): Promise<Request> {
  const origin = requestOrigin(ctx.req, ctx.bound) ?? `http://${ctx.req.headers.host ?? '127.0.0.1'}`;
  const fullUrl = new URL(`${ctx.url.pathname}${ctx.url.search}`, origin);
  const headers = new Headers();
  for (const [name, value] of Object.entries(ctx.req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(name, v);
    } else {
      headers.set(name, value);
    }
  }
  const method = (ctx.req.method ?? 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const body = hasBody ? await readIncomingBody(ctx.req, MAX_ROUTE_BODY_BYTES) : undefined;
  return new Request(fullUrl, {
    method,
    headers,
    ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
    signal,
  });
}

async function writeWebResponse(
  res: ServerResponse,
  response: Response,
  head: boolean,
  extraHeaders?: Record<string, string>,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'transfer-encoding' || lower === 'connection') return;
    const existing = headers[lower];
    if (existing === undefined) headers[lower] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else headers[lower] = [existing, value];
  });
  if (typeof response.headers.getSetCookie === 'function') {
    const cookies = response.headers.getSetCookie();
    if (cookies.length) headers['set-cookie'] = cookies;
  }
  if (!headers['x-content-type-options']) headers['x-content-type-options'] = 'nosniff';
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (!headers[k.toLowerCase()]) headers[k.toLowerCase()] = v;
    }
  }
  res.writeHead(response.status, headers);
  if (head || !response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      if (res.destroyed) {
        await reader.cancel().catch(() => {});
        return;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const ok = res.write(value);
        if (!ok && !res.destroyed) {
          await new Promise<void>((resolve) => {
            const onDone = () => {
              res.off('drain', onDone);
              res.off('close', onDone);
              resolve();
            };
            res.once('drain', onDone);
            res.once('close', onDone);
          });
        }
      }
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch {
    await reader.cancel().catch(() => {});
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

async function openRouteDb(
  ctx: RequestContext,
  appId: string,
  reads: readonly string[],
  isOpen: () => boolean,
): Promise<Readonly<Record<string, ReadTable<UntypedRow>>>> {
  if (!reads.length) return Object.freeze({});
  const source = await resolveSource(ctx, appId);
  const idOf = (name: string) => tableNamed(source.schema, name)?.id;
  for (const name of reads) {
    if (idOf(name) === undefined) {
      throw Object.assign(new Error(`Caller cannot read resource "${name}".`), { status: 403 });
    }
  }
  const catalog = commandCatalog(source.schema, reads, (name) => idOf(name)!);
  if (!catalog) {
    throw Object.assign(new Error('Caller cannot read declared route resources.'), { status: 403 });
  }
  const adapter = source.adapter;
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

/**
 * Dispatch a request matching `routes/*.route.{ts,js}` on the addressed App.
 * Returns `true` if a custom route matched and handled the response, `false` otherwise.
 */
export async function customRouteDispatch(ctx: RequestContext): Promise<boolean> {
  if (ctx.path.startsWith('/api/')) return false;
  const [, rawId, ...rawRest] = ctx.path.split('/');
  if (!rawId || !rawRest.length) return false;
  const appId = decodeSegment(rawId);
  const host = (ctx.appHosts ?? []).find((h) => h.app.app.id === appId);
  if (!host?.app.routes?.length) return false;
  const segments = rawRest.filter(Boolean).map(decodeSegment);
  const matched = matchAppRoute(host.app.routes, segments);
  if (!matched) return false;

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

  /* Enforce route auth declaration. */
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

  let open = true;
  const controller = new AbortController();
  const onClose = () => {
    open = false;
    controller.abort();
  };
  ctx.res.once('close', onClose);
  const timer = setTimeout(() => {
    open = false;
    controller.abort();
  }, route.timeout);
  timer.unref();

  try {
    const [webReq, db] = await Promise.all([
      toWebRequest(ctx, controller.signal),
      openRouteDb(ctx, host.app.app.id, route.reads, () => open),
    ]);
    const invalidateTags = async (tags: readonly string[]): Promise<void> => {
      const clean = tags.map((t) => String(t).trim()).filter(Boolean);
      if (clean.length) publicPageCacheFor(ctx.registry).invalidateTags(host.app.app.id, clean);
    };
    const response = await Promise.race([
      Promise.resolve().then(() =>
        route.handle(
          Object.freeze({
            req: webReq,
            params: Object.freeze({ ...matched.params }),
            query: new URLSearchParams(ctx.url.search),
            db,
            actor,
            invalidateTags,
            signal: controller.signal,
          }),
        ),
      ),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Custom route timed out.'), { status: 504 })), {
          once: true,
        });
      }),
    ]);
    if (!(response instanceof Response)) {
      send(ctx.res, 500, { error: 'Custom route handler must return a Web Response.' });
      return true;
    }
    const extraHeaders: Record<string, string> = {};
    if (route.cache && route.auth === 'public' && (method === 'GET' || head)) {
      const swr =
        route.cache.staleWhileRevalidate && route.cache.staleWhileRevalidate > 0
          ? `, stale-while-revalidate=${route.cache.staleWhileRevalidate}`
          : '';
      extraHeaders['cache-control'] = `public, max-age=0, s-maxage=${route.cache.revalidate}${swr}`;
      const tags = [
        ...route.reads.map((r) => `mistri:${host.app.app.id}:${r}`),
        ...(route.cache.tags ?? []).map((t) => `mistri:${host.app.app.id}:tag:${t}`),
      ];
      if (tags.length) {
        extraHeaders['cache-tag'] = tags.join(',');
        extraHeaders['surrogate-key'] = tags.join(' ');
      }
    }
    await writeWebResponse(ctx.res, response, head, extraHeaders);
    return true;
  } catch (error) {
    if (!ctx.res.destroyed && !ctx.res.writableEnded) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
      const message = status >= 500 && status !== 504 ? 'Route handler failed.' : (error as Error).message || 'Request refused.';
      send(ctx.res, status, { error: message });
    }
    return true;
  } finally {
    open = false;
    clearTimeout(timer);
    ctx.res.off('close', onClose);
  }
}

function applySafeHeaders(res: ServerResponse, headers: Readonly<Record<string, string>> | undefined): void {
  if (!headers || res.headersSent || res.destroyed) return;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (FORBIDDEN_MIDDLEWARE_HEADERS.has(lower)) continue;
    res.setHeader(name, value);
  }
}

type MiddlewareOutcome = { kind: 'continue' } | { kind: 'rewrite'; path: string } | { kind: 'handled' };

/**
 * Execute an App's scoped `middleware.ts` (when present and matching the in-App path), strictly after `door`.
 */
export async function runAppMiddleware(ctx: RequestContext, host: AppHost | undefined): Promise<MiddlewareOutcome> {
  const loaded = host?.app.middleware;
  if (!loaded || ctx.path.startsWith('/api/')) return { kind: 'continue' };
  const appId = host.app.app.id;
  const [, rawId, ...rawRest] = ctx.path.split('/');
  if (!rawId || decodeSegment(rawId) !== appId) return { kind: 'continue' };
  const inAppPath = rawRest.filter(Boolean).length ? `/${rawRest.filter(Boolean).join('/')}` : '/';
  if (!middlewareMatches(loaded.middleware, inAppPath)) return { kind: 'continue' };

  const flatHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(ctx.req.headers)) {
    if (v === undefined) continue;
    flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  const roles = sessionRoles(ctx.identity.role);
  const controller = new AbortController();
  const onClose = () => controller.abort();
  ctx.res.once('close', onClose);
  const timer = setTimeout(() => controller.abort(), loaded.middleware.timeout);
  timer.unref();

  let decision: AppMiddlewareDecision;
  try {
    decision = await Promise.race([
      Promise.resolve().then(() =>
        loaded.middleware.handle(
          Object.freeze({
            path: inAppPath,
            search: ctx.url.search,
            method: (ctx.req.method ?? 'GET').toUpperCase(),
            headers: Object.freeze(flatHeaders),
            cookies: Object.freeze(parseRequestCookies(ctx.req.headers.cookie)),
            actor: Object.freeze({
              ...(ctx.identity.id !== undefined ? { account: String(ctx.identity.id) } : {}),
              roles: Object.freeze([...roles]),
              signedIn: ctx.identity.id !== undefined,
            }),
            signal: controller.signal,
          }),
        ),
      ),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Middleware timed out.'), { status: 504 })), {
          once: true,
        });
      }),
    ]);
  } catch (error) {
    if (!ctx.res.destroyed && !ctx.res.writableEnded) {
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
      send(ctx.res, status, { error: status === 504 ? 'Middleware timed out.' : 'Middleware error.' });
    }
    return { kind: 'handled' };
  } finally {
    clearTimeout(timer);
    ctx.res.off('close', onClose);
  }

  if (!decision || decision.action === 'next') {
    if (decision?.action === 'next') applySafeHeaders(ctx.res, decision.headers);
    return { kind: 'continue' };
  }
  if (decision.action === 'redirect') {
    applySafeHeaders(ctx.res, decision.headers);
    const status = decision.status ?? 302;
    const isExternal = /^https:\/\//i.test(decision.to);
    if (!isExternal && !decision.to.startsWith('/')) {
      send(ctx.res, 500, { error: 'Middleware redirect target must start with "/" or "https://".' });
      return { kind: 'handled' };
    }
    const location = isExternal ? decision.to : outward(ctx.mount, `/${rawId}${decision.to === '/' ? '' : decision.to}`);
    ctx.res.writeHead(status, { location, 'cache-control': 'no-store' }).end();
    return { kind: 'handled' };
  }
  if (decision.action === 'rewrite') {
    if (!decision.to.startsWith('/') || decision.to.startsWith('/api/')) {
      send(ctx.res, 500, { error: 'Middleware rewrite target must be an in-App path starting with "/".' });
      return { kind: 'handled' };
    }
    applySafeHeaders(ctx.res, decision.headers);
    const rewritten = `/${rawId}${decision.to === '/' ? '' : decision.to}`;
    return { kind: 'rewrite', path: rewritten };
  }
  if (decision.action === 'respond') {
    if (!(decision.response instanceof Response)) {
      send(ctx.res, 500, { error: 'Middleware respond action must provide a Web Response.' });
      return { kind: 'handled' };
    }
    await writeWebResponse(ctx.res, decision.response, (ctx.req.method ?? 'GET').toUpperCase() === 'HEAD');
    return { kind: 'handled' };
  }
  return { kind: 'continue' };
}
