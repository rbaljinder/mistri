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
import { send } from '@mistriwork/engine/server/http/reply.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { outward } from '@mistriwork/engine/shared/mount.js';
import { tableNamed } from '@mistriwork/engine/shared/schema.js';
import { isTenantApp } from '../../shared/appModel.js';
import { sessionRoles } from '../../shared/appViewRoles.js';
import { cacheWindowSeconds } from '../../shared/appPublicCache.js';
import { publicActorId } from '../../shared/publicActor.js';
import { appEntrypoint } from '../app/appEntrypoint.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import {
  createMiddlewareContext,
  FORBIDDEN_MIDDLEWARE_HEADERS,
  middlewareMatches,
  parseRequestCookies,
  readMiddlewareControl,
  type AppMiddleware,
  type AppMiddlewareActor,
  type AppMiddlewareMatchContext,
} from '../app/appMiddleware.js';
import {
  matchAppRoute,
  type AppRouteActor,
  type AppRouteMethod,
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
import { invalidatePublicApp, invalidatePublicTables, publicPageCacheFor } from './publicPageCache.js';
import { resolveSource } from './source.js';

const MAX_ROUTE_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap for custom route / webhook bodies
const SAFE_METHOD = new Set(['GET', 'HEAD']);
const TEXT_ENCODER = new TextEncoder();

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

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
    const lower = key.toLowerCase();
    if (FORBIDDEN_MIDDLEWARE_HEADERS.has(lower)) continue;
    res.setHeader(key, value);
  }
}

async function readRawBody(req: IncomingMessage, signal: AbortSignal): Promise<Buffer | undefined> {
  if (SAFE_METHOD.has((req.method ?? 'GET').toUpperCase())) return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    if (signal.aborted) return undefined;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_ROUTE_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large.'), { status: 413 });
    }
    chunks.push(buf);
  }
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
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

function normalizeInit(init: ResponseInit | number | undefined, contentType: string): ResponseInit {
  const base: ResponseInit = typeof init === 'number' ? { status: init } : { ...(init ?? {}) };
  const headers = new Headers(base.headers);
  if (!headers.has('content-type')) headers.set('content-type', contentType);
  return { ...base, headers };
}

function createResponseHelpers(appMountPrefix: string): RouteResponseHelpers {
  return {
    json(data, init) {
      return new Response(JSON.stringify(data), normalizeInit(init, 'application/json; charset=utf-8'));
    },
    text(body, init) {
      return new Response(body, normalizeInit(init, 'text/plain; charset=utf-8'));
    },
    html(body, init) {
      return new Response(body, normalizeInit(init, 'text/html; charset=utf-8'));
    },
    xml(body, init) {
      return new Response(body, normalizeInit(init, 'application/xml; charset=utf-8'));
    },
    sse(source, init) {
      const stream =
        source instanceof ReadableStream
          ? source
          : new ReadableStream<Uint8Array>({
              async start(controller) {
                try {
                  for await (const item of source) {
                    if (typeof item === 'string') {
                      controller.enqueue(TEXT_ENCODER.encode(`data: ${item}\n\n`));
                    } else {
                      let frame = '';
                      if (item.id) frame += `id: ${item.id}\n`;
                      if (item.event) frame += `event: ${item.event}\n`;
                      const payload = typeof item.data === 'string' ? item.data : JSON.stringify(item.data);
                      frame += `data: ${payload}\n\n`;
                      controller.enqueue(TEXT_ENCODER.encode(frame));
                    }
                  }
                  controller.close();
                } catch (err) {
                  controller.error(err);
                }
              },
            });
      const headers = new Headers(init?.headers);
      headers.set('content-type', 'text/event-stream; charset=utf-8');
      headers.set('cache-control', 'no-cache, no-transform');
      return new Response(stream, { ...init, headers });
    },
    redirect(to, status = 302) {
      const location = /^https?:\/\//i.test(to) ? to : `${appMountPrefix}${to.startsWith('/') ? to : `/${to}`}`;
      return new Response(null, { status, headers: { location, 'cache-control': 'no-store' } });
    },
    notFound(message = 'Not found.') {
      return new Response(JSON.stringify({ error: message }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    },
  };
}

function coerceRouteResponse(result: RouteReturn, helpers: RouteResponseHelpers): Response {
  if (result instanceof Response) return result;
  if (result === undefined) return new Response(null, { status: 204 });
  return helpers.json(result);
}

/** Write a Web standard `Response` (including streaming `ReadableStream` bodies like SSE) to Node's `ServerResponse`. */
async function writeWebResponse(
  res: ServerResponse,
  webRes: Response,
  head: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  const status = webRes.status || 200;
  const setCookies: string[] = [];
  if (typeof (webRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function') {
    setCookies.push(...(webRes.headers as unknown as { getSetCookie: () => string[] }).getSetCookie());
  }
  const headers: Record<string, string | string[]> = {};
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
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

  if (head || !webRes.body) {
    res.writeHead(status, headers);
    res.end();
    return;
  }

  const contentType = String(headers['content-type'] ?? '').toLowerCase();
  const isStream = contentType.includes('text/event-stream') || !webRes.headers.has('content-length');
  if (isStream) {
    delete headers['content-length'];
  }
  res.writeHead(status, headers);
  const reader = webRes.body.getReader();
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
            res.once('drain', resolve);
            res.once('close', resolve);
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
    if (!middlewareMatches(middleware, matchCtx)) continue;

    const controller = new AbortController();
    const onClose = () => controller.abort();
    ctx.res.once('close', onClose);
    const timer = setTimeout(() => controller.abort(), middleware.timeout);
    timer.unref();
    try {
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
        const isExternal = /^https:\/\//i.test(control.to);
        if (!isExternal && !control.to.startsWith('/')) {
          send(ctx.res, 500, { error: 'Middleware redirect target must start with "/" or "https://".' });
          return { handled: true };
        }
        const location = isExternal ? control.to : outward(ctx.mount, `/${rawId}${control.to === '/' ? '' : control.to}`);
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
        if (!control.to.startsWith('/') || control.to.startsWith('/api/')) {
          send(ctx.res, 500, { error: 'Middleware rewrite target must be an in-App path starting with "/".' });
          return { handled: true };
        }
        currentPath = control.to;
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
  if (!host?.app.routes?.length || isTenantApp(host.app.app)) return false;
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
    const mwOutcome = await runMiddlewareChain(ctx, rawId, inAppPath, route.middleware);
    if (mwOutcome.handled) return true;
    routeMwHeaders = mwOutcome.headers;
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
    const rawBodyBuf = await readRawBody(ctx.req, controller.signal);
    const webReq = toWebRequest(ctx, rawBodyBuf, controller.signal);
    const headersIn = flatHeaders(ctx.req);

    if (route.kind === 'webhook') {
      const rawBytes = rawBodyBuf ? new Uint8Array(rawBodyBuf) : new Uint8Array(0);
      const rawBody = rawBodyBuf ? rawBodyBuf.toString('utf8') : '';
      const verified = route.verify ? await verifyWebhookRequest(route.verify, webReq, rawBytes, rawBody, headersIn) : false;
      if (!verified) {
        send(ctx.res, 401, { error: 'Webhook verification failed.' });
        return true;
      }
    }

    const db = await openRouteDb(ctx, appId, route.reads, () => open && !controller.signal.aborted);
    const appMountPrefix = outward(ctx.mount, `/${rawId}`);
    const helpers = createResponseHelpers(appMountPrefix);

    const run = async (
      commandName: string,
      input?: Record<string, unknown>,
      options?: {
        readonly key?: Readonly<Record<string, string | number>>;
        readonly expectedVersion?: number;
        readonly idempotencyKey?: string;
      },
    ) => {
      if (!open || controller.signal.aborted) {
        throw Object.assign(new Error('Custom route timed out.'), { status: 504 });
      }
      if (!route.commands.includes(commandName)) {
        throw Object.assign(new Error(`Command "${commandName}" is not declared in this route's commands list.`), { status: 403 });
      }
      const registry = host.app.commands?.registry;
      if (!registry) {
        throw Object.assign(new Error('App has no command registry loaded.'), { status: 500 });
      }
      const commandDef = Object.hasOwn(registry, commandName) ? registry[commandName] : undefined;
      if (!commandDef) {
        throw Object.assign(new Error(`Unknown command "${commandName}".`), { status: 404 });
      }
      let cmdActor: BusinessCommandActor;
      if (route.kind === 'webhook') {
        const roleEntries = Object.entries(host.app.app.auth?.roles ?? {});
        const serviceRoles = roleEntries.filter(([, grant]) => grant.service === true).map(([name]) => name);
        if (serviceRoles.length) {
          const slug =
            matched.route.pattern
              .replace(/[^a-z0-9_-]+/gi, '-')
              .replace(/^-+|-+$/g, '')
              .toLowerCase()
              .slice(0, 54) || 'route';
          cmdActor = { id: `service:webhook-${slug}`, appId, roles: serviceRoles, kind: 'service' };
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
          undefined,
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
          const answer = await executeBusinessCommand(binding, cmdActor, envelope, { signal: controller.signal });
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

    const rawBytes = rawBodyBuf ? new Uint8Array(rawBodyBuf) : new Uint8Array(0);
    const rawBody = rawBodyBuf ? rawBodyBuf.toString('utf8') : '';
    const handlerCtx =
      route.kind === 'webhook'
        ? {
            req: webReq,
            rawBody,
            rawBytes,
            bodyJson: <T = unknown>() => JSON.parse(rawBody) as T,
            params: Object.freeze({ ...matched.params }),
            query: ctx.url.searchParams,
            db,
            run,
            invalidateTags,
            signal: controller.signal,
            json: helpers.json,
            text: helpers.text,
          }
        : {
            ...helpers,
            req: webReq,
            params: Object.freeze({ ...matched.params }),
            query: ctx.url.searchParams,
            db,
            actor,
            run,
            invalidateTags,
            signal: controller.signal,
          };

    const result = await Promise.race([
      Promise.resolve(route.handle(handlerCtx as never)),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Custom route timed out.'), { status: 504 })), {
          once: true,
        });
      }),
    ]);

    const webRes = coerceRouteResponse(result, helpers);
    /* Apply declarative public route cache headers when configured and response is 200. */
    if (route.cache && route.auth === 'public' && !signedIn && webRes.status === 200 && !webRes.headers.has('cache-control')) {
      const window = cacheWindowSeconds(route.cache);
      const swr = window.staleWhileRevalidate ? `, stale-while-revalidate=${window.staleWhileRevalidate}` : '';
      webRes.headers.set('cache-control', `public, max-age=0, s-maxage=${window.revalidate}${swr}`);
      if (route.cache.tags?.length) {
        webRes.headers.set('cache-tag', route.cache.tags.join(','));
        webRes.headers.set('surrogate-key', route.cache.tags.join(' '));
      }
    }
    await writeWebResponse(ctx.res, webRes, head, routeMwHeaders);
    return true;
  } catch (error) {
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
    clearTimeout(timer);
    ctx.res.off('close', onClose);
  }
}

/**
 * Run scoped per-App `middleware.ts` BEFORE redirects, rewrites, custom routes, and shell serving.
 * Always runs AFTER `door` and NEVER on `/api/*`.
 */
export async function runAppMiddleware(
  ctx: RequestContext,
  host?: {
    readonly app: { readonly app?: Parameters<typeof isTenantApp>[0]; readonly middleware?: { readonly middleware: AppMiddleware } };
  },
): Promise<{ kind: 'handled' } | { kind: 'rewrite'; path: string } | { kind: 'continue' }> {
  if (ctx.path.startsWith('/api/')) return { kind: 'continue' };
  const [, rawId, ...rawRest] = ctx.path.split('/');
  if (!rawId) return { kind: 'continue' };
  const appId = decodeSegment(rawId);
  const resolvedHost = host ?? (ctx.appHosts ?? []).find((h) => h.app.app.id === appId);
  const middleware = resolvedHost?.app.middleware?.middleware;
  if (!middleware || (resolvedHost?.app.app && isTenantApp(resolvedHost.app.app))) return { kind: 'continue' };

  const inAppPath = rawRest.length ? `/${rawRest.filter(Boolean).map(decodeSegment).join('/')}` : '/';
  const outcome = await runMiddlewareChain(ctx, rawId, inAppPath, [middleware]);
  if (outcome.handled) return { kind: 'handled' };
  applySafeHeaders(ctx.res, outcome.headers);
  if (outcome.rewrittenPath) return { kind: 'rewrite', path: outcome.rewrittenPath };
  return { kind: 'continue' };
}
