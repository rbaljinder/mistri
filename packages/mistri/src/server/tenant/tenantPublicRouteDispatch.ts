/**
 * Read-only public custom route dispatch (`routes/*.route.ts` with `auth: 'public'`, `GET`/`HEAD`)
 * on Tenant Apps.
 *
 * Placement uses the exact same three public rules as `tenantAuthHttpPublic.ts`:
 *   1. Verified custom domain or subdomain (`mappedHost(req)` -> `{ tenant }`),
 *   2. Opt-in `policy.public.pathPrefix` (`/{app}/{prefix}/{address}/...` or `/{prefix}/{address}/...` -> `{ address }`),
 *   3. `?via=<address>` query parameter (`/{app}/...` or `/...` -> `{ address }`).
 *
 * Execution runs strictly inside `withPublicContext(placement, ...)` over `tenantServedSchema`
 * (hidden columns stripped) and `readAdapter(context.reader, schema)` (tenant-fenced and
 * `auth.public` grant-fenced), so custom SVG badges, RSS/Atom feeds, or status JSON endpoints
 * can never read another tenant's rows, read hidden columns, or mutate state.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { appTime } from '@mistriwork/engine/server/http/clock.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import type { AddressMount } from '@mistriwork/engine/shared/mount.js';
import { databaseFault, TenantRequestFault } from '@mistriwork/engine/server/evidence.js';
import { reportRefusal } from '@mistriwork/engine/server/http/refusalReport.js';
import type { AppDef } from '../../shared/appModel.js';
import { cacheWindowSeconds } from '../../shared/appPublicCache.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import { matchAppRoute, type AppRouteContext, type AppRouteMethod, type LoadedAppRoute } from '../app/appRoutes.js';
import { commandCatalog, createCommandDb, type ReadTable, type UntypedRow } from '../commands/commandDb.js';
import { coerceRouteResponse, createResponseHelpers, readOnlyTable, writeWebResponse } from '../http/customRouteDispatch.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import type { AppTenantPolicy } from '../policy/appTenantPolicy.js';
import { tenantHttpHeader } from './tenantHttp.js';
import { publicAddress } from './tenantPublicRead.js';
import { resolvePublicPathPlacement } from './tenantPublicReadHttp.js';
import { TenantPublicNotFound, type PublicPlacement, type PublicReadContext } from './tenantPublicReadRuntime.js';
import { readAdapter } from './tenantReadAdapter.js';
import { tenantServedSchema, withRequestInstant } from './tenantServedSchema.js';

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

function publicCacheControl(route: LoadedAppRoute['route']): string {
  if (!route.cache) return 'no-store';
  const { revalidate, staleWhileRevalidate } = cacheWindowSeconds(route.cache);
  return staleWhileRevalidate !== undefined
    ? `public, max-age=0, s-maxage=${revalidate}, stale-while-revalidate=${staleWhileRevalidate}`
    : `public, max-age=0, s-maxage=${revalidate}`;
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

interface TenantPublicRouteDispatch {
  /** True when `path` (directly or under `policy.public.pathPrefix`) matches a declared public custom route. */
  matchesPath(path: string): boolean;
  /** Attempt to dispatch a public custom route on a Tenant App. Returns true when handled. */
  handle(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean>;
}

export function createTenantPublicRouteDispatch(options: {
  readonly app: AppDef;
  readonly routes: readonly LoadedAppRoute[];
  readonly policy: Pick<AppTenantPolicy, 'public'> | undefined;
  readonly mount: AddressMount;
  readonly withPublicContext: <T>(placement: PublicPlacement, run: (context: PublicReadContext) => T | Promise<T>) => Promise<T>;
  readonly mappedHost: (req: IncomingMessage) => TenantHostIntent | undefined;
  readonly bound: Bound;
  readonly now: () => number;
  readonly assertActive: () => void;
}): TenantPublicRouteDispatch {
  const { app, routes, policy, mount, withPublicContext, mappedHost, bound, now, assertActive } = options;

  const matchInAppPath = (inAppPath: string) => {
    if (inAppPath === '/api' || inAppPath.startsWith('/api/')) return undefined;
    const segments = toSegments(inAppPath);
    if (!segments?.length) return undefined;
    return matchAppRoute(routes, segments);
  };

  const matchesPath = (path: string): boolean => {
    if (!routes.length) return false;
    if (matchInAppPath(stripAppPrefix(path, app.id))) return true;
    const slug = resolvePublicPathPlacement(app, policy, path);
    return slug ? Boolean(matchInAppPath(stripAppPrefix(slug.rewrittenPath, app.id))) : false;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> => {
    if (!routes.length) return false;
    const host = mappedHost(req);
    const hasVia = url.searchParams.has('via');

    let placement: PublicPlacement | undefined;
    let inAppPath: string | undefined;

    if (host) {
      inAppPath = stripAppPrefix(path, app.id);
      if (matchInAppPath(inAppPath)) {
        if (hasVia) {
          sendJson(res, 400, { error: 'This request is not valid.', code: 'invalid_request' });
          return true;
        }
        placement = { tenant: host.tenant };
      }
    } else if (!hasVia) {
      const slug = resolvePublicPathPlacement(app, policy, path);
      if (slug) {
        inAppPath = stripAppPrefix(slug.rewrittenPath, app.id);
        if (matchInAppPath(inAppPath)) {
          placement = { address: slug.address };
        }
      }
    } else {
      inAppPath = stripAppPrefix(path, app.id);
      if (matchInAppPath(inAppPath)) {
        const vias = url.searchParams.getAll('via');
        placement = { address: vias.length === 1 ? (publicAddress(vias[0]!) ?? '') : '' };
      }
    }

    if (!placement || !inAppPath) return false;
    const matched = matchInAppPath(inAppPath);
    if (!matched) return false;

    const method = (req.method ?? 'GET').toUpperCase() as AppRouteMethod;
    const allowed = matched.route.route.methods;
    if (!allowed.includes(method) && !(method === 'HEAD' && allowed.includes('GET'))) {
      const allowList = [...new Set([...allowed, ...(allowed.includes('GET') ? ['HEAD'] : [])])].join(', ');
      sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: allowList });
      return true;
    }

    // Same strict visitor boundary as handleVisitorRead: no bearer, no tenant/realm/lease headers or query params.
    if (req.headers.authorization !== undefined) {
      sendJson(res, 403, { error: 'Forbidden.', code: 'forbidden' });
      return true;
    }
    try {
      for (const name of Object.values(headers)) tenantHttpHeader(req, name);
      const appHeader = tenantHttpHeader(req, headers.app);
      if (
        (appHeader !== undefined && appHeader !== app.id) ||
        Object.values(headers).some((name) => name !== headers.app && req.headers[name] !== undefined) ||
        url.searchParams.has('tenant') ||
        url.searchParams.has('realm') ||
        url.searchParams.has('conn')
      ) {
        sendJson(res, 400, { error: 'This request is not valid.', code: 'invalid_request' });
        return true;
      }
    } catch {
      sendJson(res, 400, { error: 'This request is not valid.', code: 'invalid_request' });
      return true;
    }

    if (doorRefusal(req, bound, { writing: false })) {
      sendJson(res, 403, { error: 'Forbidden.', code: 'forbidden' });
      return true;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Custom route timed out.')), matched.route.route.timeout);
    timer.unref?.();
    const onAbort = () => controller.abort();
    req.once('close', onAbort);

    try {
      assertActive();
      const route = matched.route.route;
      const helpers = createResponseHelpers(mount, app.id);

      // Strip Cookie and Authorization so public tenant routes remain strictly anonymous.
      const webHeaders = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (lower === 'cookie' || lower === 'authorization') continue;
        if (Array.isArray(value)) {
          for (const item of value) webHeaders.append(key, item);
        } else {
          webHeaders.set(key, value);
        }
      }
      const origin = requestOrigin(req, bound) || 'http://localhost';
      const reqUrl = new URL(url.pathname + url.search, origin);
      const webReq = new Request(reqUrl.toString(), {
        method,
        headers: webHeaders,
        signal: controller.signal,
      });

      const webRes = await withPublicContext(placement, (context) =>
        withRequestInstant(appTime(now()), async () => {
          const schema = tenantServedSchema(context, app, appTime(now()));
          const adapter = readAdapter({ ...context, schema });
          const idOf = (name: string) => schema.tables.find((t) => t.name === name || t.id === name)?.id;
          let db: Record<string, ReadTable<UntypedRow>> = Object.freeze({});
          if (route.reads.length > 0) {
            for (const name of route.reads) {
              if (idOf(name) === undefined) throw new TenantPublicNotFound();
            }
            const catalog = commandCatalog(schema, route.reads, (name) => idOf(name)!);
            if (!catalog) throw new TenantPublicNotFound();
            const isOpen = () => !controller.signal.aborted;
            const revoked = () => Object.assign(new Error('Custom route timed out.'), { status: 504 });
            const tx = Object.freeze({
              query: async (request: Parameters<typeof adapter.query>[0]) => {
                if (!isOpen()) throw revoked();
                const result = await adapter.query({ ...request, table: idOf(request.table)! });
                if (!isOpen()) throw revoked();
                return result;
              },
              count: async (table: string, filter?: Parameters<typeof adapter.count>[1]) => {
                if (!isOpen()) throw revoked();
                const result = await adapter.count(idOf(table)!, filter);
                if (!isOpen()) throw revoked();
                return result;
              },
            });
            const rawDb = createCommandDb({
              tx,
              catalog,
              read: route.reads,
              write: [],
              now: () => appTime(now()),
            }) as Record<string, ReadTable<UntypedRow>>;
            db = Object.freeze(Object.fromEntries(Object.entries(rawDb).map(([name, table]) => [name, readOnlyTable(table)])));
          }
          const query = new URLSearchParams(url.searchParams);
          query.delete('via');

          const ctx: AppRouteContext = {
            ...helpers,
            req: webReq,
            params: Object.freeze({ ...matched.params }),
            query,
            db: db as unknown as AppRouteContext['db'],
            actor: Object.freeze({ roles: Object.freeze([]), signedIn: false }),
            tenantId: context.principal.tenantId,
            run: async () => {
              throw new Error('Public tenant routes are read-only and cannot execute commands.');
            },
            invalidateTags: async () => {},
            userToken: async () => undefined,
            signal: controller.signal,
          };
          const out = await (route.handle as (input: AppRouteContext) => Promise<unknown> | unknown)(ctx);
          return coerceRouteResponse(out as never, helpers);
        }),
      );

      assertActive();
      if (req.aborted || res.destroyed || res.writableEnded) return true;
      let finalRes = webRes;
      if (!webRes.headers.has('cache-control')) {
        const nextHeaders = new Headers(webRes.headers);
        nextHeaders.set('cache-control', publicCacheControl(route));
        finalRes = new Response(webRes.body, {
          status: webRes.status,
          statusText: webRes.statusText,
          headers: nextHeaders,
        });
      }
      await writeWebResponse(res, finalRes, method === 'HEAD', {
        'referrer-policy': 'no-referrer',
      });
      return true;
    } catch (error) {
      if (controller.signal.aborted && !req.aborted) {
        sendJson(res, 504, { error: 'Custom route timed out.', code: 'gateway_timeout' });
        return true;
      }
      if (error instanceof TenantPublicNotFound || (error instanceof TenantRequestFault && error.status === 404)) {
        sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
        return true;
      }
      if (error instanceof TenantRequestFault) {
        reportRefusal(req, error.status, error.code, error.message, error);
        sendJson(res, error.status, { error: error.message, code: error.code });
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

  return Object.freeze({ matchesPath, handle });
}
