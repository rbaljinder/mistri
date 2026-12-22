/**
 * Authenticated custom routes (`defineRoute` with `auth: 'signedIn' | { roles }`),
 * signed webhooks (`defineWebhook`), and scoped `middleware.ts` dispatch for Tenant Apps.
 *
 * Extracted into its own module so `tenantAuthenticatedHttp.ts` stays concise while
 * maintaining strict tenant fencing (`deployment.withContext` / `deployment.execute` /
 * `tenantServiceActor`) and reusing hardened helpers from `customRouteDispatch.ts`.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { appTime } from '@mistriwork/engine/server/http/clock.js';
import { databaseFault, TenantRequestFault } from '@mistriwork/engine/server/evidence.js';
import { reportRefusal } from '@mistriwork/engine/server/http/refusalReport.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import type { AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { AppDef } from '../../shared/appModel.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { AppMiddleware, LoadedAppMiddleware } from '../app/appMiddleware.js';
import { matchAppRoute, type AppRouteActor, type AppRouteContext, type AppRouteMethod, type LoadedAppRoute } from '../app/appRoutes.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import { commandCatalog, createCommandDb, type ReadTable, type UntypedRow } from '../commands/commandDb.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import {
  applySafeHeaders,
  coerceRouteResponse,
  createResponseHelpers,
  flatHeaders,
  readOnlyTable,
  readRawBody,
  resolveWebhookServiceRole,
  runMiddlewareChain,
  verifyWebhookRequest,
  writeWebResponse,
} from '../http/customRouteDispatch.js';
import type { PublicPageCache } from '../http/publicPageCache.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import { tenantHttpHeader } from './tenantHttp.js';
import { readAdapter } from './tenantReadAdapter.js';
import { tenantServedSchema, withRequestInstant } from './tenantServedSchema.js';
import { tenantServiceActor } from './tenantServiceActor.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const EMPTY_DB: Readonly<Record<string, ReadTable<UntypedRow>>> = Object.freeze({});

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function stripAppPrefix(path: string, appId: string): string {
  const prefix = `/${appId}`;
  if (path === prefix) return '/';
  if (path.startsWith(`${prefix}/`)) return path.slice(prefix.length);
  return path;
}

function toSegments(inAppPath: string): string[] | undefined {
  if (!inAppPath.startsWith('/') || inAppPath.includes('//') || inAppPath.includes('\\')) return undefined;
  const parts = inAppPath.split('/').filter(Boolean).map(decodeSegment);
  if (parts.some((seg) => seg === '.' || seg === '..')) return undefined;
  return parts;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extra,
  });
  res.end(payload);
}

interface TenantCustomRouteDispatch {
  matchesWebhook(path: string): boolean;
  handleWebhook(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean>;
  runMiddleware(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<{ kind: 'handled' } | { kind: 'rewrite'; path: string } | { kind: 'continue' }>;
  handleAuthenticatedRoute(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean>;
}

export function createTenantCustomRouteDispatch(options: {
  readonly app: AppDef;
  readonly routes?: readonly LoadedAppRoute[];
  readonly middleware?: LoadedAppMiddleware;
  readonly commands?: BusinessCommandRegistry;
  readonly enrollment: TenantEnrollmentRuntime;
  readonly mount: AddressMount;
  readonly bound: () => Bound;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly memberOf: (
    accountId: string,
    tenantId: string,
    environment: string,
  ) => Promise<Readonly<{ tenantId: string; membershipId: string; membershipVersion: string; roles: readonly string[] }> | null>;
  readonly mappedHost: (req: IncomingMessage) => TenantHostIntent | undefined;
  readonly renderLinks?: (value: unknown, tenantId: string) => Promise<unknown>;
  readonly publicCache?: PublicPageCache;
  readonly now: () => number;
  readonly assertActive: () => void;
}): TenantCustomRouteDispatch {
  const {
    app,
    routes = [],
    middleware,
    commands,
    enrollment,
    mount,
    bound,
    verify,
    memberOf,
    mappedHost,
    renderLinks,
    publicCache,
    now,
    assertActive,
  } = options;
  const deployment = enrollment.deployment;
  const webhookRoutes = routes.filter((entry) => entry.route.kind === 'webhook');
  const authRoutes = routes.filter((entry) => entry.route.kind === 'route' && entry.route.auth !== 'public');
  const serviceRunner = tenantServiceActor(enrollment, renderLinks);

  const matchIn = (list: readonly LoadedAppRoute[], path: string) => {
    if (!list.length) return undefined;
    const inApp = stripAppPrefix(path, app.id);
    if (inApp === '/api' || inApp.startsWith('/api/')) return undefined;
    const segments = toSegments(inApp);
    if (!segments?.length) return undefined;
    const matched = matchAppRoute(list, segments);
    return matched ? { ...matched, inApp } : undefined;
  };

  const makeMiddlewareCtx = (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    actor: { id?: string; roles?: readonly string[] },
  ): RequestContext =>
    ({
      req,
      res,
      url,
      path,
      mount,
      bound: bound(),
      identity: {
        ...(actor.id !== undefined ? { id: actor.id } : {}),
        ...(actor.roles?.length ? { role: actor.roles.join(',') } : {}),
      },
    }) as unknown as RequestContext;

  const buildWebRequest = (
    req: IncomingMessage,
    url: URL,
    method: string,
    rawBodyBuf: Buffer | undefined,
    signal: AbortSignal,
  ): Request => {
    const webHeaders = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) webHeaders.append(key, item);
      } else {
        webHeaders.set(key, value);
      }
    }
    const origin = requestOrigin(req, bound()) || 'http://localhost';
    const reqUrl = new URL(url.pathname + url.search, origin);
    return new Request(reqUrl.toString(), {
      method,
      headers: webHeaders,
      ...(rawBodyBuf !== undefined && !SAFE_METHODS.has(method) ? { body: new Uint8Array(rawBodyBuf) } : {}),
      signal,
    });
  };

  const runMiddleware: TenantCustomRouteDispatch['runMiddleware'] = async (req, res, path, url) => {
    if (!middleware || path === '/api' || path.startsWith('/api/')) return { kind: 'continue' };
    const inApp = stripAppPrefix(path, app.id);
    const proof = req.headers.cookie ? await verify(req).catch(() => null) : null;
    const activeProof = proof && proof.expiresAt > now() ? proof : null;
    const mwHandlers: readonly AppMiddleware[] = 'handle' in middleware.middleware ? [middleware.middleware] : middleware.middleware;
    const mwCtx = makeMiddlewareCtx(req, res, url, path, { ...(activeProof ? { id: activeProof.identity.id } : {}) });
    const outcome = await runMiddlewareChain(mwCtx, app.id, inApp, mwHandlers, { allowRewrite: true, routes });
    if (outcome.handled) return { kind: 'handled' };
    applySafeHeaders(res, outcome.headers);
    if (outcome.rewrittenPath) return { kind: 'rewrite', path: outcome.rewrittenPath };
    return { kind: 'continue' };
  };

  const matchesWebhook = (path: string) => Boolean(matchIn(webhookRoutes, path));

  const handleWebhook: TenantCustomRouteDispatch['handleWebhook'] = async (req, res, path, url) => {
    const matched = matchIn(webhookRoutes, path);
    if (!matched) return false;
    const method = (req.method ?? 'POST').toUpperCase() as AppRouteMethod;
    const route = matched.route.route;
    if (!route.methods.includes(method) && !(method === 'HEAD' && route.methods.includes('GET'))) {
      sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: route.methods.join(', ') });
      return true;
    }
    const writing = !SAFE_METHODS.has(method);
    if (doorRefusal(req, bound(), { writing, origin: 'none', json: false })) {
      sendJson(res, 403, { error: 'Forbidden.', code: 'forbidden' });
      return true;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Webhook timed out.')), route.timeout);
    timer.unref?.();
    const onAbort = () => controller.abort();
    req.once('close', onAbort);

    try {
      assertActive();
      const rawBodyBuf = await readRawBody(req, controller.signal);
      const rawBytes = rawBodyBuf ? new Uint8Array(rawBodyBuf) : new Uint8Array(0);
      const rawBody = rawBodyBuf ? rawBodyBuf.toString('utf8') : '';
      const webReq = buildWebRequest(req, url, method, rawBodyBuf, controller.signal);
      const headersIn = flatHeaders(req);
      const verified = route.verify ? await verifyWebhookRequest(route.verify, webReq, rawBytes, rawBody, headersIn) : false;
      if (!verified) {
        sendJson(res, 401, { error: 'Webhook verification failed.', code: 'unauthorized' });
        return true;
      }

      const tenantId =
        mappedHost(req)?.tenant ?? matched.params.tenant ?? matched.params.tenantId ?? url.searchParams.get('tenant') ?? undefined;
      if (!tenantId) {
        sendJson(res, 400, {
          error: 'Webhook must identify a target tenant via mapped host, :tenant route param, or ?tenant=.',
          code: 'invalid_request',
        });
        return true;
      }

      const helpers = createResponseHelpers(mount, app.id);
      const serviceRole = resolveWebhookServiceRole(app, route);
      const run = async (
        commandName: string,
        cmdInput?: Record<string, unknown>,
        opts?: {
          readonly key?: Readonly<Record<string, string | number>>;
          readonly expectedVersion?: number;
          readonly idempotencyKey?: string;
        },
      ) => {
        if (controller.signal.aborted) throw Object.assign(new Error('Webhook timed out.'), { status: 504 });
        if (!route.commands.includes(commandName)) {
          throw Object.assign(new Error(`Command "${commandName}" is not declared in this webhook's commands list.`), { status: 403 });
        }
        if (!serviceRole || !serviceRunner) {
          throw Object.assign(
            new Error('Tenant webhook command execution requires a declared service role (service: true) and enrolled jobs runtime.'),
            { status: 403 },
          );
        }
        const cmdDef = commands && Object.hasOwn(commands, commandName) ? commands[commandName] : undefined;
        const answer = await serviceRunner({
          tenant: tenantId,
          role: serviceRole,
          command: commandName,
          ...(cmdDef ? { version: cmdDef.version } : {}),
          input: cmdInput ?? {},
          ...(opts?.key ? { key: opts.key } : {}),
          idempotencyKey: opts?.idempotencyKey ?? randomUUID(),
        });
        if (answer.status >= 400) {
          const msg =
            answer.body && typeof answer.body === 'object' && 'error' in answer.body
              ? String((answer.body as { error: unknown }).error)
              : 'Webhook command refused.';
          throw Object.assign(new Error(msg), { status: answer.status });
        }
        const body = answer.body as { result?: unknown } | undefined;
        return body && typeof body === 'object' && 'result' in body ? body.result : answer.body;
      };

      const invalidateTags = async (tags: readonly string[]) => {
        if (publicCache && tags.length) publicCache.invalidateTenantTags(app.id, tenantId, tags);
      };

      const invokeWithDb = async (db: Readonly<Record<string, ReadTable<UntypedRow>>>) => {
        const out = await (route.handle as (ctx: unknown) => Promise<unknown> | unknown)({
          req: webReq,
          rawBody,
          rawBytes,
          bodyJson: <T = unknown>() => JSON.parse(rawBody) as T,
          params: Object.freeze({ ...matched.params }),
          query: url.searchParams,
          db,
          tenantId,
          run,
          invalidateTags,
          signal: controller.signal,
          json: helpers.json,
          text: helpers.text,
        });
        return coerceRouteResponse(out as never, helpers);
      };

      let webRes: Response;
      if (route.reads.length > 0 && deployment.publicReads) {
        webRes = await deployment.withPublicContext({ tenant: tenantId }, (context) =>
          withRequestInstant(appTime(now()), async () => {
            const schema = tenantServedSchema(context, app, appTime(now()));
            const adapter = readAdapter({ ...context, schema });
            const idOf = (name: string) => schema.tables.find((t) => t.name === name || t.id === name)?.id;
            for (const name of route.reads) {
              if (idOf(name) === undefined) throw Object.assign(new Error(`Unknown or unreadable table "${name}".`), { status: 403 });
            }
            const catalog = commandCatalog(schema, route.reads, (name) => idOf(name)!);
            if (!catalog) throw Object.assign(new Error('Read catalog unavailable.'), { status: 403 });
            const tx = Object.freeze({
              query: async (r: Parameters<typeof adapter.query>[0]) => adapter.query({ ...r, table: idOf(r.table)! }),
              count: async (t: string, f?: Parameters<typeof adapter.count>[1]) => adapter.count(idOf(t)!, f),
            });
            const rawDb = createCommandDb({ tx, catalog, read: route.reads, write: [], now: () => appTime(now()) }) as Record<
              string,
              ReadTable<UntypedRow>
            >;
            const db = Object.freeze(Object.fromEntries(Object.entries(rawDb).map(([n, tbl]) => [n, readOnlyTable(tbl)])));
            return invokeWithDb(db);
          }),
        );
      } else {
        webRes = await invokeWithDb(EMPTY_DB);
      }

      assertActive();
      if (req.aborted || res.destroyed || res.writableEnded) return true;
      await writeWebResponse(res, webRes, method === 'HEAD', { 'referrer-policy': 'no-referrer' });
      return true;
    } catch (error) {
      if (controller.signal.aborted && !req.aborted) {
        sendJson(res, 504, { error: 'Webhook timed out.', code: 'gateway_timeout' });
        return true;
      }
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
      const msg = error instanceof Error && status < 500 ? error.message : 'Webhook failed.';
      sendJson(res, status, { error: msg, code: status >= 500 ? 'webhook_failed' : 'refused' });
      return true;
    } finally {
      clearTimeout(timer);
      req.off('close', onAbort);
    }
  };

  const handleAuthenticatedRoute: TenantCustomRouteDispatch['handleAuthenticatedRoute'] = async (req, res, path, url) => {
    const matched = matchIn(authRoutes, path);
    if (!matched) return false;
    const route = matched.route.route;
    const method = (req.method ?? 'GET').toUpperCase() as AppRouteMethod;
    if (!route.methods.includes(method) && !(method === 'HEAD' && route.methods.includes('GET'))) {
      const allow = [...new Set([...route.methods, ...(route.methods.includes('GET') ? ['HEAD'] : [])])].join(', ');
      sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow });
      return true;
    }
    const writing = !SAFE_METHODS.has(method);
    if (writing && doorRefusal(req, bound(), { writing: true, origin: 'writes', sameSite: true, json: false })) {
      sendJson(res, 403, { error: 'Forbidden.', code: 'forbidden' });
      return true;
    }

    const proof = await verify(req);
    assertActive();
    if (!proof || proof.expiresAt <= now()) {
      sendJson(res, 401, { error: 'Sign in required.', code: 'unauthorized' });
      return true;
    }

    let tenantId = mappedHost(req)?.tenant ?? tenantHttpHeader(req, headers.tenant) ?? url.searchParams.get('tenant') ?? undefined;
    if (!tenantId) {
      const found = await enrollment.discover(req);
      assertActive();
      if (found.status === 'ready' && found.memberships.length === 1) {
        tenantId = found.memberships[0]!.tenantId;
      }
    }
    if (!tenantId) {
      sendJson(res, 400, { error: 'Select a tenant via mapped host, X-Mistri-Tenant header, or ?tenant=.', code: 'invalid_request' });
      return true;
    }

    const member = await memberOf(proof.identity.id, tenantId, 'custom-route');
    assertActive();
    if (!member) {
      sendJson(res, 403, { error: 'Forbidden.', code: 'forbidden' });
      return true;
    }
    if (typeof route.auth === 'object' && !route.auth.roles.some((r) => member.roles.includes(r))) {
      sendJson(res, 403, { error: 'Forbidden.', code: 'forbidden' });
      return true;
    }

    let routeMwHeaders: Readonly<Record<string, string>> = {};
    if (route.middleware?.length) {
      const mwCtx = makeMiddlewareCtx(req, res, url, path, { id: proof.identity.id, roles: member.roles });
      const mwOutcome = await runMiddlewareChain(mwCtx, app.id, matched.inApp, route.middleware, { allowRewrite: false });
      if (mwOutcome.handled) return true;
      routeMwHeaders = mwOutcome.headers;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Custom route timed out.')), route.timeout);
    timer.unref?.();
    const onAbort = () => controller.abort();
    req.once('close', onAbort);

    try {
      assertActive();
      const rawBodyBuf = await readRawBody(req, controller.signal);
      const webReq = buildWebRequest(req, url, method, rawBodyBuf, controller.signal);
      const helpers = createResponseHelpers(mount, app.id);
      const actor: AppRouteActor = Object.freeze({
        account: proof.identity.id,
        roles: Object.freeze([...member.roles]),
        signedIn: true,
      });

      const run = async (
        commandName: string,
        cmdInput?: Record<string, unknown>,
        opts?: {
          readonly key?: Readonly<Record<string, string | number>>;
          readonly expectedVersion?: number;
          readonly idempotencyKey?: string;
        },
      ) => {
        if (controller.signal.aborted) throw Object.assign(new Error('Custom route timed out.'), { status: 504 });
        if (!route.commands.includes(commandName)) {
          throw Object.assign(new Error(`Command "${commandName}" is not declared in this route's commands list.`), { status: 403 });
        }
        const cmdDef = commands && Object.hasOwn(commands, commandName) ? commands[commandName] : undefined;
        if (!cmdDef) throw Object.assign(new Error(`Unknown command "${commandName}".`), { status: 404 });
        const out = await deployment.execute(
          req,
          [tenantId],
          {
            command: commandName,
            commandVersion: cmdDef.version,
            key: opts?.key ?? {},
            expectedVersion: opts?.expectedVersion ?? 0,
            input: cmdInput ?? {},
            idempotencyKey: opts?.idempotencyKey ?? randomUUID(),
          },
          { signal: controller.signal },
        );
        return out.result;
      };

      const invalidateTags = async (tags: readonly string[]) => {
        if (publicCache && tags.length) publicCache.invalidateTenantTags(app.id, tenantId, tags);
      };

      const invokeWithDb = async (db: Readonly<Record<string, ReadTable<UntypedRow>>>) => {
        const ctx: AppRouteContext = {
          ...helpers,
          req: webReq,
          params: Object.freeze({ ...matched.params }),
          query: url.searchParams,
          db: db as unknown as AppRouteContext['db'],
          actor,
          tenantId,
          run,
          invalidateTags,
          userToken: async () => undefined,
          signal: controller.signal,
        };
        const out = await (route.handle as (input: AppRouteContext) => Promise<unknown> | unknown)(ctx);
        return coerceRouteResponse(out as never, helpers);
      };

      let webRes: Response;
      if (route.reads.length > 0) {
        webRes = await deployment.withContext(req, [tenantId], (context) =>
          withRequestInstant(appTime(now()), async () => {
            const schema = tenantServedSchema(context, app, appTime(now()));
            const adapter = readAdapter({ ...context, schema });
            const idOf = (name: string) => schema.tables.find((t) => t.name === name || t.id === name)?.id;
            for (const name of route.reads) {
              if (idOf(name) === undefined)
                throw Object.assign(new Error(`Forbidden: read access to "${name}" is not granted.`), { status: 403 });
            }
            const catalog = commandCatalog(schema, route.reads, (name) => idOf(name)!);
            if (!catalog) throw Object.assign(new Error('Forbidden: read access is not granted.'), { status: 403 });
            const revoked = () => Object.assign(new Error('Custom route timed out.'), { status: 504 });
            const tx = Object.freeze({
              query: async (r: Parameters<typeof adapter.query>[0]) => {
                if (controller.signal.aborted) throw revoked();
                return adapter.query({ ...r, table: idOf(r.table)! });
              },
              count: async (t: string, f?: Parameters<typeof adapter.count>[1]) => {
                if (controller.signal.aborted) throw revoked();
                return adapter.count(idOf(t)!, f);
              },
            });
            const rawDb = createCommandDb({ tx, catalog, read: route.reads, write: [], now: () => appTime(now()) }) as Record<
              string,
              ReadTable<UntypedRow>
            >;
            const db = Object.freeze(Object.fromEntries(Object.entries(rawDb).map(([n, tbl]) => [n, readOnlyTable(tbl)])));
            return invokeWithDb(db);
          }),
        );
      } else {
        webRes = await invokeWithDb(EMPTY_DB);
      }

      assertActive();
      if (req.aborted || res.destroyed || res.writableEnded) return true;
      await writeWebResponse(res, webRes, method === 'HEAD', {
        ...routeMwHeaders,
        'cache-control': webRes.headers.get('cache-control') ?? 'private, no-store',
        'referrer-policy': 'no-referrer',
      });
      return true;
    } catch (error) {
      if (controller.signal.aborted && !req.aborted) {
        sendJson(res, 504, { error: 'Custom route timed out.', code: 'gateway_timeout' });
        return true;
      }
      if (error instanceof TenantRequestFault) {
        reportRefusal(req, error.status, error.code, error.message, error);
        sendJson(res, error.status, { error: error.message, code: error.code });
        return true;
      }
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : undefined;
      if (status !== undefined) {
        sendJson(res, status, { error: error instanceof Error ? error.message : 'Route failed.', code: 'refused' });
        return true;
      }
      const unavailable = databaseFault(error);
      reportRefusal(
        req,
        unavailable ? 503 : 500,
        unavailable ? 'temporarily_unavailable' : 'route_failed',
        'Route failed.',
        error,
        unavailable,
      );
      sendJson(res, unavailable ? 503 : 500, {
        error: unavailable ? 'This page is temporarily unavailable.' : 'Route failed.',
        code: unavailable ? 'temporarily_unavailable' : 'route_failed',
      });
      return true;
    } finally {
      clearTimeout(timer);
      req.off('close', onAbort);
    }
  };

  return Object.freeze({ matchesWebhook, handleWebhook, runMiddleware, handleAuthenticatedRoute });
}
