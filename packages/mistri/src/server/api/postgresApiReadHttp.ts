/** The PostgreSQL read transport, mounted by createApp under the explicit
 * `--api-reads` opt-in for an App on PostgreSQL: loopback, or beyond it for
 * an App that declares `api.network`. The SQLite read
 * transport's admission, routes, statuses and error bodies, over the
 * PostgreSQL read owner: the owner calls `send` inside its native token
 * handoff, so the socket write happens after the final authorization and
 * while the token's native locks are still held — never from a buffered
 * result later. Cookies and proxy roles never authenticate this namespace. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isProxy } from 'node:util/types';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { AppHost } from '../app/apps.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import type { Bound } from '@mistriwork/engine/server/http/trust.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import { withoutCancellation } from '@mistriwork/engine/adapters/statementControl.js';
import { ApiReadFailure, apiReadStatus } from './apiReadFailure.js';
import { CHOICE_HEADER, withChosenHeader } from './apiChosen.js';
import { readApiBearerHeader } from './apiBearerHeader.js';
import { bearerChallenge, presentsAuthorization } from '../auth/oauthResource.js';
import { parseApiReadRoute } from './apiReadRoute.js';
import { createPostgresApiReadOwner } from './postgresApiReadOwner.js';
import {
  admitApiRequest,
  apiAdmission,
  ApiAdmission,
  apiTransportBound,
  API_PENDING_LIMIT,
  claimsApiNamespace,
  compileCapturedTenantMatcher,
  isDeeplyFrozen,
  presentsCredential,
} from './apiHttpAdmission.js';
import type { ApiPublicSpec } from './apiPublicSpec.js';
import { formatApiReadExport, parseApiReadExportFormat } from './apiReadExportFormat.js';
import { streamApiEvents } from './apiEventStream.js';

/** Matches `apiScopeMint.ts` `API_SCOPE_BODY_BYTES` without pulling the minting runtime into hot read paths. */
const API_SCOPE_BODY_BYTES = 4096;
let apiYamlMod: Promise<typeof import('./apiYaml.js')> | undefined;
const loadApiYaml = () => (apiYamlMod ??= import('./apiYaml.js'));
let apiExplorerMod: Promise<typeof import('./apiExplorer.js')> | undefined;
const loadApiExplorer = () => (apiExplorerMod ??= import('./apiExplorer.js'));

type Send = (response: Readonly<{ status: number; body: string }>) => void;
/** An owner that hands its one answer over through `send`, after its own
 * final authorization: the PostgreSQL read owner, or a tenant App's owner. */
type HandoffReadOwner = {
  readSpec(credential: string, send: Send, signal: AbortSignal): Promise<unknown>;
  readList(credential: string, operationId: string, query: string, send: Send, signal: AbortSignal): Promise<unknown>;
  readItem(credential: string, operationId: string, key: string, send: Send, signal: AbortSignal): Promise<unknown>;
  /** The event feed and AsyncAPI document; an owner without them answers 404. */
  readEvents?(credential: string, query: string, send: Send, signal: AbortSignal): Promise<unknown>;
  readAsyncApi?(credential: string, send: Send, signal: AbortSignal): Promise<unknown>;
  /** `GET $whoami`: token identity, roles, operations, scope, and expiry; an owner without it answers 404. */
  readWhoami?(credential: string, send: Send, signal: AbortSignal): Promise<unknown>;
  /** `POST $scope` (apiScopeMint.ts): a row-scoped child of the credential; an owner without it answers 404. */
  mintScope?(credential: string, body: unknown, send: Send): Promise<unknown>;
  retire(): Promise<unknown>;
};

/** Upper bound for receiving a small `POST /$scope` request body before aborting a stalled socket. */
const API_SCOPE_BODY_TIMEOUT_MS = 10_000;

/** A `$scope` body, exactly as long as it said it was. */
function readBody(
  req: IncomingMessage,
  length: number,
  signal: AbortSignal,
  retireSignal?: AbortSignal,
  timeoutMs = API_SCOPE_BODY_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted || retireSignal?.aborted || req.aborted || ((req.destroyed || req.closed) && !req.complete)) {
      reject(new Error('The request was aborted before the body completed.'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', data);
      req.removeListener('end', end);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAbort);
      req.removeListener('close', onClose);
      signal.removeEventListener('abort', onCancel);
      retireSignal?.removeEventListener('abort', onCancel);
    };
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else if (size !== length) reject(new Error('The body is not the length it declared.'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > length) return done(new Error('The body is longer than it declared.'));
      chunks.push(chunk);
    };
    const end = () => done();
    const onError = (error: Error) => done(error);
    const onAbort = () => done(new Error('The request was aborted.'));
    const onClose = () => {
      if (!req.complete) done(new Error('The request closed before its body completed.'));
    };
    const onCancel = () => done(new Error('The request was cancelled.'));
    const timer = setTimeout(() => done(new Error('Timed out reading the request body.')), timeoutMs);
    timer.unref?.();
    req.on('data', data);
    req.once('end', end);
    req.once('error', onError);
    req.once('aborted', onAbort);
    req.once('close', onClose);
    signal.addEventListener('abort', onCancel, { once: true });
    retireSignal?.addEventListener('abort', onCancel, { once: true });
  });
}

function own(value: object, key: string): unknown {
  if (!value || typeof value !== 'object' || isProxy(value)) throw new Error('API transport configuration is unavailable.');
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value')) throw new Error('API transport configuration is unavailable.');
  return descriptor.value;
}

type TransportOptions = {
  bound: Bound;
  integers: 'decimal-string' | 'number';
  requestsPerMinute: number;
  /** The App API's budgets, shared with the App's command transport when it has one. */
  admission?: ApiAdmission;
  /** The App's commands, whose declared events the feed and AsyncAPI document describe. */
  commands?: BusinessCommandRegistry;
  /** `api.publicSpec`: the whole document for a request that presents no credential. */
  publicSpec?: ApiPublicSpec;
};

export function createPostgresApiReadHttp(registry: Registry, host: AppHost, options: TransportOptions) {
  return createApiReadHandoffHttp(host, options, () => createPostgresApiReadOwner(registry, host, options.integers, options.commands));
}

/** The same transport over any owner that hands its answer over through
 * `send`: the tenant host mounts it over its deployment's own owner. */
export function createApiReadHandoffHttp<Owner extends HandoffReadOwner>(
  host: AppHost,
  options: TransportOptions,
  build: () => Promise<Owner>,
) {
  const loaded = own(host, 'app') as object,
    auth = own(host, 'auth');
  const rawInitialApp = own(loaded, 'app');
  const rawAppFrozen = isDeeplyFrozen(rawInitialApp);
  const app = captureTenantData(rawInitialApp) as AppHost['app']['app'];
  if (
    !app?.api ||
    !['decimal-string', 'number'].includes(options.integers) ||
    !Number.isSafeInteger(options.requestsPerMinute) ||
    options.requestsPerMinute < 1 ||
    options.requestsPerMinute > 1000000
  )
    throw new Error('API transport configuration is unavailable.');
  const admission = options.admission ?? apiAdmission(options.requestsPerMinute);
  if (!(admission instanceof ApiAdmission) || isProxy(admission) || !apiTransportBound(options.bound, admission, app))
    throw new Error('API transport configuration is unavailable.');
  const publicSpec = app.api.publicSpec ? options.publicSpec : undefined;
  const pending = new Set<Promise<boolean>>();
  const retiring = new AbortController();
  let retired = false,
    owner: Promise<Owner> | undefined,
    settledOwner: Owner | undefined;
  // One owner for this serving lifetime, never built in a request's
  // cancellation context; a failed acquisition stays failed.
  const acquire = () => {
    if (!owner) {
      owner = withoutCancellation(build).then((resolved) => {
        settledOwner = resolved;
        return resolved;
      });
      void owner.catch(() => {});
    }
    return owner;
  };
  const matchApp = rawAppFrozen ? undefined : compileCapturedTenantMatcher(app);
  const currentHost = () => {
    try {
      const observedApp = own(loaded, 'app');
      if (
        retired ||
        own(host, 'app') !== loaded ||
        own(host, 'auth') !== auth ||
        own(host, 'unavailable') ||
        own(host, 'loadError') ||
        (!(rawAppFrozen && observedApp === rawInitialApp) && !(matchApp ?? compileCapturedTenantMatcher(app))(observedApp))
      )
        throw new Error();
    } catch {
      retired = true;
      void owner?.then(
        (active) => active.retire(),
        () => {},
      );
      throw new ApiReadFailure('temporarily_unavailable');
    }
  };
  const DEFAULT_ERROR_BODIES: Readonly<Record<string, Buffer>> = {
    temporarily_unavailable: Buffer.from(
      JSON.stringify({ error: { code: 'temporarily_unavailable', message: 'The API request could not be completed.' } }),
    ),
    rate_limited: Buffer.from(JSON.stringify({ error: { code: 'rate_limited', message: 'The API request could not be completed.' } })),
    invalid_request: Buffer.from(
      JSON.stringify({ error: { code: 'invalid_request', message: 'The API request could not be completed.' } }),
    ),
    forbidden: Buffer.from(JSON.stringify({ error: { code: 'forbidden', message: 'The API request could not be completed.' } })),
    unauthenticated: Buffer.from(
      JSON.stringify({ error: { code: 'unauthenticated', message: 'The API request could not be completed.' } }),
    ),
    not_found: Buffer.from(JSON.stringify({ error: { code: 'not_found', message: 'The API request could not be completed.' } })),
  };
  /** `detail` is a caller's own mistake about a choice or syntactic filter, named by the sentence it is told (apiReadFailure.ts); never a row. */
  const respond = (res: ServerResponse, status: number, code: string, detail?: string, field?: string) => {
    if (res.destroyed || res.writableEnded) return;
    const prebuilt = detail === undefined && field === undefined ? DEFAULT_ERROR_BODIES[code] : undefined;
    if (prebuilt) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': prebuilt.length });
      res.end(prebuilt);
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error: {
          code,
          message: detail ?? 'The API request could not be completed.',
          ...(field ? { field } : {}),
          ...(detail && code === 'invalid_request' ? { detail } : {}),
        },
      }),
    );
  };
  return Object.freeze({
    prepare: async (): Promise<void> => {
      currentHost();
      await acquire();
      currentHost();
    },
    /** The owner this transport answers through, for the App MCP beside it. */
    owner: (): Promise<Owner> => {
      currentHost();
      return acquire();
    },
    handle: (req: IncomingMessage, res: ServerResponse, basePath?: string): Promise<boolean> => {
      if (!claimsApiNamespace(req.url ?? '')) return Promise.resolve(false);
      // A rate budget limits arrivals, not outstanding work.
      if (pending.size >= API_PENDING_LIMIT) {
        if (!res.destroyed && !res.writableEnded) {
          const body = DEFAULT_ERROR_BODIES.temporarily_unavailable!;
          res.writeHead(503, {
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'content-type': 'application/json; charset=utf-8',
            'content-length': body.length,
          });
          res.end(body);
        }
        return Promise.resolve(true);
      }
      const cancellation = new AbortController();
      let written = false;
      const disconnect = () => {
        if (!written) cancellation.abort();
      };
      const reqClose = () => {
        if (!req.complete) disconnect();
      };
      req.once('aborted', disconnect);
      req.once('close', reqClose);
      res.once('close', disconnect);
      if (req.aborted || ((req.destroyed || req.closed) && !req.complete) || res.destroyed || res.writableEnded) cancellation.abort();
      const work = Promise.resolve().then(async () => {
        let client: string | undefined;
        try {
          if (cancellation.signal.aborted) return true;
          res.setHeader('cache-control', 'no-store');
          res.setHeader('x-content-type-options', 'nosniff');
          currentHost();
          const admitted = admitApiRequest(req, options.bound, admission);
          if (!admitted.ok) {
            respond(res, admitted.status, admitted.code);
            return true;
          }
          const hasRequestBody =
            req.headers['transfer-encoding'] !== undefined ||
            (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0');
          // Parse route once and reuse across `$docs`, `$scope`, `$openapi`, and normal dispatch.
          let parsedRoute: ReturnType<typeof parseApiReadRoute> | undefined;
          let routeInvalid = false;
          try {
            parsedRoute = parseApiReadRoute(req.url);
          } catch {
            routeInvalid = true;
          }
          // Self-hosted OpenAPI Explorer at `/$docs` when `api.explorer` is enabled:
          // serves only the static shell (no private spec or secrets), charged to the address budget.
          if (
            app.api!.explorer &&
            parsedRoute?.operationId === '$docs' &&
            parsedRoute.appId === app.id &&
            parsedRoute.version === app.api!.version
          ) {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.setHeader('allow', 'GET, HEAD');
              respond(res, 405, 'method_not_allowed');
              return true;
            }
            if (hasRequestBody) {
              res.setHeader('connection', 'close');
              respond(res, 400, 'invalid_request');
              return true;
            }
            const charged = admission.charge(admitted.client);
            if (!charged.ok) {
              res.setHeader('retry-after', charged.retryAfterSeconds);
              respond(res, 429, 'rate_limited');
              return true;
            }
            currentHost();
            const { sendApiExplorer } = await loadApiExplorer();
            if (cancellation.signal.aborted || res.destroyed || res.writableEnded) return true;
            currentHost();
            written = true;
            sendApiExplorer(req, res, {
              appId: app.id,
              appName: app.name,
              version: app.api!.version,
              publicSpec: app.api!.publicSpec,
              ...(basePath ? { basePath } : {}),
            });
            return true;
          }
          // `$scope` is the one address with a body: POST, JSON, small; every other address is a GET without one.
          const scoping = parsedRoute?.operationId === '$scope';
          const method = scoping ? 'POST' : 'GET';
          if (req.method !== method) {
            res.setHeader('allow', method);
            respond(res, 405, 'method_not_allowed');
            return true;
          }
          if (
            req.headers['transfer-encoding'] !== undefined ||
            (scoping
              ? !/^\d{1,4}$/.test(req.headers['content-length'] ?? '') ||
                Number(req.headers['content-length']) > API_SCOPE_BODY_BYTES ||
                !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')
              : req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')
          ) {
            res.setHeader('connection', 'close');
            respond(res, 400, 'invalid_request');
            return true;
          }
          // The published document answers only a request that presents no
          // credential at all: a bad one is refused below, never ignored.
          if (
            publicSpec &&
            (parsedRoute?.operationId === '$openapi' || parsedRoute?.operationId === '$openapi.yaml') &&
            parsedRoute.appId === app.id &&
            parsedRoute.version === app.api!.version &&
            !presentsCredential(req)
          ) {
            const charged = admission.charge(admitted.client);
            if (!charged.ok) {
              res.setHeader('retry-after', charged.retryAfterSeconds);
              respond(res, 429, 'rate_limited');
              return true;
            }
            currentHost();
            const [body, yamlApi] = await Promise.all([publicSpec.read(), loadApiYaml()]);
            if (cancellation.signal.aborted || res.destroyed || res.writableEnded) return true;
            currentHost();
            written = true;
            const yaml = parsedRoute.operationId === '$openapi.yaml' || yamlApi.wantsOpenApiYaml(req.headers.accept);
            res.writeHead(200, {
              'content-type': yaml ? 'application/yaml; charset=utf-8' : 'application/json; charset=utf-8',
              vary: 'accept, authorization',
            });
            res.end(yaml ? yamlApi.renderOpenApiYaml(JSON.parse(body)) : body);
            return true;
          }
          let credential: string;
          try {
            credential = readApiBearerHeader(req.rawHeaders).credential;
          } catch {
            // No credential is the address's to answer for, and an address
            // over its budget is told to wait rather than to sign in.
            const charged = admission.charge(admitted.client);
            if (!charged.ok) {
              res.setHeader('retry-after', charged.retryAfterSeconds);
              respond(res, 429, 'rate_limited');
              return true;
            }
            res.setHeader('www-authenticate', bearerChallenge(auth, 'rest', presentsAuthorization(req)));
            respond(res, 401, 'unauthenticated');
            return true;
          }
          if (routeInvalid || !parsedRoute) {
            respond(res, 400, 'invalid_request');
            return true;
          }
          const route = parsedRoute;
          if (route.appId !== app.id || route.version !== app.api!.version || route.operationId === '$docs') {
            respond(res, 404, 'not_found');
            return true;
          }
          const isList = (route.operationId.startsWith('list:') || route.operationId.startsWith('view:')) && route.rawKey === undefined;
          const exportQuery = isList ? parseApiReadExportFormat(route.rawQuery) : {};
          // The token's own budget, before the owner does any work for it.
          const spent = admission.spend(credential);
          if (!spent.ok) {
            res.setHeader('retry-after', spent.retryAfterSeconds);
            respond(res, 429, 'rate_limited');
            return true;
          }
          client = admitted.client;
          let body: unknown;
          if (scoping) {
            try {
              body = JSON.parse(await readBody(req, Number(req.headers['content-length']), cancellation.signal, retiring.signal));
            } catch {
              if (cancellation.signal.aborted || res.destroyed || res.writableEnded) return true;
              if (retired) {
                respond(res, 503, 'temporarily_unavailable');
                return true;
              }
              res.setHeader('connection', 'close');
              respond(res, 400, 'invalid_request');
              return true;
            }
          }
          let active = settledOwner;
          if (!active) {
            active = await acquire();
            currentHost();
          }
          const isSpec = route.operationId === '$openapi' || route.operationId === '$openapi.yaml';
          const yamlApi = isSpec ? await loadApiYaml() : undefined;
          const wantYaml = isSpec && (route.operationId === '$openapi.yaml' || yamlApi!.wantsOpenApiYaml(req.headers.accept));
          // Synchronous and void, as the owner requires: it runs inside the
          // native handoff, after the owner's final authorization.
          const send = (response: Readonly<{ status: number; body: string }>) => {
            currentHost();
            if (response.status === 401) admission.charge(admitted.client);
            if (cancellation.signal.aborted || res.destroyed || res.writableEnded) return;
            written = true;
            if (response.status === 401) res.setHeader('www-authenticate', bearerChallenge(auth, 'rest', true));
            if (response.status === 200 && wantYaml) {
              res.writeHead(200, { 'content-type': 'application/yaml; charset=utf-8', vary: 'accept, authorization' });
              res.end(yamlApi!.renderOpenApiYaml(JSON.parse(response.body)));
            } else if (response.status === 200 && exportQuery.format) {
              const formatted = formatApiReadExport(exportQuery.format, route.operationId, response.body, exportQuery.fields);
              res.writeHead(200, {
                'content-type': formatted.contentType,
                'content-disposition': formatted.contentDisposition,
                'content-length': formatted.body.length,
              });
              res.end(formatted.body);
            } else {
              const byteLen = Buffer.byteLength(response.body, 'utf8');
              res.writeHead(
                response.status,
                isSpec
                  ? { 'content-type': 'application/json; charset=utf-8', 'content-length': byteLen, vary: 'accept, authorization' }
                  : { 'content-type': 'application/json; charset=utf-8', 'content-length': byteLen },
              );
              res.end(response.body);
            }
          };
          const signal = cancellation.signal;
          if (scoping) {
            if (!active.mintScope) {
              respond(res, 404, 'not_found');
              return true;
            }
            await active.mintScope(credential, body, send);
            if (!written && !signal.aborted) respond(res, 503, 'temporarily_unavailable');
            return true;
          }
          const metadata =
            route.operationId === '$events' ||
            route.operationId === '$events:stream' ||
            route.operationId === '$asyncapi' ||
            route.operationId === '$whoami';
          if (
            metadata &&
            !(route.operationId === '$events' || route.operationId === '$events:stream'
              ? active.readEvents
              : route.operationId === '$asyncapi'
                ? active.readAsyncApi
                : active.readWhoami)
          ) {
            respond(res, 404, 'not_found');
            return true;
          }
          if (route.operationId === '$events:stream') {
            await streamApiEvents(req, res, {
              rawQuery: route.rawQuery,
              signal,
              readPage: async (feedQuery, sig) => {
                let captured: { status: number; body: string } | undefined;
                await active.readEvents!(
                  credential,
                  feedQuery,
                  (response) => {
                    captured = { status: response.status, body: response.body };
                  },
                  sig,
                );
                if (!captured) throw new ApiReadFailure('temporarily_unavailable');
                return captured;
              },
              onNonOk: (page) => {
                written = true;
                if (res.destroyed || res.writableEnded) return;
                res.writeHead(page.status, {
                  'content-type': 'application/json; charset=utf-8',
                  'content-length': Buffer.byteLength(page.body, 'utf8'),
                });
                res.end(page.body);
              },
            });
            written = true;
            return true;
          }
          await (isSpec
            ? active.readSpec(credential, send, signal)
            : route.operationId === '$whoami'
              ? active.readWhoami!(credential, send, signal)
              : route.operationId === '$events'
                ? active.readEvents!(credential, route.rawQuery, send, signal)
                : route.operationId === '$asyncapi'
                  ? active.readAsyncApi!(credential, send, signal)
                  : route.rawKey === undefined
                    ? active.readList(
                        credential,
                        route.operationId,
                        withChosenHeader(app, route.rawQuery, req.headers[CHOICE_HEADER]),
                        send,
                        signal,
                      )
                    : active.readItem(credential, route.operationId, route.rawKey, send, signal));
          if (!written && !signal.aborted) respond(res, 503, 'temporarily_unavailable');
          return true;
        } catch (error) {
          if (written || cancellation.signal.aborted) return true;
          const code = error instanceof ApiReadFailure ? error.code : 'temporarily_unavailable';
          const { status, code: wire } = apiReadStatus(code);
          // A refused credential is the address's to answer for.
          if (status === 401 && client !== undefined) admission.charge(client);
          if (status === 401 && !res.destroyed && !res.writableEnded)
            res.setHeader('www-authenticate', bearerChallenge(auth, 'rest', true));
          respond(
            res,
            status,
            wire,
            error instanceof ApiReadFailure ? error.detail : undefined,
            error instanceof ApiReadFailure ? error.field : undefined,
          );
          return true;
        } finally {
          req.removeListener('aborted', disconnect);
          req.removeListener('close', reqClose);
          res.removeListener('close', disconnect);
        }
      });
      pending.add(work);
      void work.then(
        () => pending.delete(work),
        () => pending.delete(work),
      );
      return work;
    },
    retire: async () => {
      retired = true;
      retiring.abort();
      if (owner)
        await owner.then(
          (active) => active.retire(),
          () => {},
        );
      await Promise.allSettled([...pending]);
    },
  });
}
