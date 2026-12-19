/** The command transport core, shared by the SQLite and PostgreSQL
 * compositions: loopback, or beyond it for an App that declares `api.network`. createApp mounts the one for the App's engine, before its read
 * transport, under the explicit `--api-reads` opt-in for an App that exposes
 * commands. The owner uses the api-v1 wire; the integer representation
 * and rate budget are explicit deployment choices; cookies never authenticate
 * here. It claims only command routes, so the read transport keeps the rest —
 * except `$openapi` for an App that exposes commands, which no read owner
 * serves: that document is composed. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isProxy } from 'node:util/types';
import type { AppHost } from '../app/apps.js';
import type { Bound } from '@mistriwork/engine/server/http/trust.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import { commandBody } from '../commands/businessCommandHttp.js';
import { readApiBearerHeader } from './apiBearerHeader.js';
import { bearerChallenge, presentsAuthorization } from '../auth/oauthResource.js';
import { parseApiCommandRoute, type ApiCommandRoute } from './apiCommandRoute.js';
import { parseApiReadRoute } from './apiReadRoute.js';
import { ApiCommandRequestError, readApiCommandHeaders } from './apiCommandHeaders.js';
import { apiTransportProblem, chosenProblem, commandProblem } from './apiCommandResponse.js';
import { CHOICE_HEADER, takeBodyChosen } from './apiChosen.js';
import { ApiReadFailure } from './apiReadFailure.js';
import { ApiCommandUnauthenticated } from './sqliteApiCommandOwner.js';
import {
  admitApiRequest,
  apiAdmission,
  ApiAdmission,
  apiTransportBound,
  API_PENDING_LIMIT,
  claimsApiNamespace,
  isDeeplyFrozen,
  presentsCredential,
} from './apiHttpAdmission.js';
import type { ApiPublicSpec } from './apiPublicSpec.js';
import { apiExposesCommands } from './apiGenericWrites.js';
import { renderOpenApiYaml, wantsOpenApiYaml } from './apiYaml.js';
import { sendApiExplorer } from './apiExplorer.js';

type Answer = Readonly<{ status: number; headers: Readonly<Record<string, string>>; body: string }>;
function own(value: object, key: string): unknown {
  if (!value || typeof value !== 'object' || isProxy(value)) throw new Error('API transport configuration is unavailable.');
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!Object.hasOwn(descriptor, 'value')) throw new Error('API transport configuration is unavailable.');
  return descriptor.value;
}

/** `deliver` runs one mapped request (or the document request, `spec`) on the
 * engine's owner and hands its one serialized, re-authorized answer to
 * `write` — once, or not at all. */
export function createApiCommandHttp<
  Owner extends {
    map(
      route: ApiCommandRoute,
      headers: Readonly<{ expectedVersion?: number; idempotencyKey?: string }>,
      body: unknown,
      chosen?: unknown,
    ): unknown;
    retire(): Promise<void>;
  },
>(
  host: AppHost,
  options: {
    bound: Bound;
    integers: 'decimal-string' | 'number';
    requestsPerMinute: number;
    /** The App API's budgets, shared with the read transport beside it. */
    admission?: ApiAdmission;
    /** `api.publicSpec`: the whole composed document for a request that presents no credential. */
    publicSpec?: ApiPublicSpec;
  },
  engine: {
    acquire(): Promise<Owner>;
    deliver(
      owner: Owner,
      kind: ApiCommandRoute['kind'] | 'spec' | 'whoami',
      credential: string,
      envelope: unknown,
      signal: AbortSignal,
      write: (answer: Answer) => void,
    ): Promise<void>;
  },
) {
  const loaded = own(host, 'app') as object,
    auth = own(host, 'auth');
  const rawInitialApp = own(loaded, 'app');
  const rawAppFrozen = isDeeplyFrozen(rawInitialApp);
  const app = captureTenantData(rawInitialApp) as AppHost['app']['app'];
  const definition = JSON.stringify(app);
  if (
    !app?.api ||
    !['decimal-string', 'number'].includes(options.integers) ||
    !Number.isSafeInteger(options.requestsPerMinute) ||
    options.requestsPerMinute < 1 ||
    options.requestsPerMinute > 1000000
  )
    throw new Error('API transport configuration is unavailable.');
  const api = app.api,
    servesSpec = apiExposesCommands(api) || Boolean(api.auto && (api.auto.writes || api.auto.commands));
  const admission = options.admission ?? apiAdmission(options.requestsPerMinute);
  if (!(admission instanceof ApiAdmission) || isProxy(admission) || !apiTransportBound(options.bound, admission, app))
    throw new Error('API transport configuration is unavailable.');
  const publicSpec = api.publicSpec ? options.publicSpec : undefined;
  const pending = new Set<Promise<boolean>>();
  let retired = false,
    owner: Promise<Owner> | undefined;
  // One lazily built owner; a failed acquisition stays failed rather than retrying per request.
  const acquire = () => {
    if (!owner) {
      owner = engine.acquire();
      void owner.catch(() => {});
    }
    return owner;
  };
  const currentHost = () => {
    const observedApp = own(loaded, 'app');
    if (
      retired ||
      own(host, 'app') !== loaded ||
      own(host, 'auth') !== auth ||
      own(host, 'unavailable') ||
      own(host, 'loadError') ||
      (!(rawAppFrozen && observedApp === rawInitialApp) && JSON.stringify(captureTenantData(observedApp)) !== definition)
    ) {
      retired = true;
      void owner?.then(
        (active) => active.retire(),
        () => {},
      );
      throw new Error('The command transport is retired.');
    }
  };
  const send = (res: ServerResponse, status: number, body: string, headers: Readonly<Record<string, string>> = {}) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'content-type': status === 200 ? 'application/json; charset=utf-8' : 'application/problem+json; charset=utf-8',
      ...headers,
    });
    res.end(body);
  };
  const renderSpec = (body: string, yaml: boolean): { body: string; headers: Readonly<Record<string, string>> } => {
    const vary = { vary: 'accept, authorization' };
    if (yaml) return { body: renderOpenApiYaml(JSON.parse(body)), headers: { 'content-type': 'application/yaml; charset=utf-8', ...vary } };
    return { body, headers: vary };
  };
  const refuseEarly = (
    res: ServerResponse,
    code: Parameters<typeof apiTransportProblem>[0],
    diagnostic?: Readonly<{ field?: string; detail?: string }>,
  ) => {
    const problem = apiTransportProblem(code, diagnostic);
    send(res, problem.status, JSON.stringify(problem.value));
  };
  // The owner may have had the request: its outcome cannot be denied.
  const unknown = (res: ServerResponse) => send(res, 503, JSON.stringify(commandProblem('temporarily_unavailable', 'unknown')));
  const isSpec = (raw: string) => {
    if (!servesSpec) return false;
    const path = raw.split('?')[0];
    return path.endsWith('/$openapi') || path.endsWith('/$openapi.yaml');
  };
  const isDocs = (raw: string) => servesSpec && Boolean(api.explorer) && raw.split('?')[0].endsWith('/$docs');
  const isWhoami = (raw: string) => servesSpec && raw.split('?')[0].endsWith('/$whoami');
  // Command routes only; a normalization alias still reaches the raw parser.
  const claims = (raw: string) =>
    claimsApiNamespace(raw) && (/\/commands(?:\/|$)/.test(raw.split('?')[0]) || isSpec(raw) || isDocs(raw) || isWhoami(raw));
  return Object.freeze({
    prepare: async (): Promise<void> => {
      currentHost();
      await acquire();
      currentHost();
    },
    /** The owner commands run through, for the App MCP beside them: never a second one. */
    owner: (): Promise<Owner> => {
      currentHost();
      return acquire();
    },
    handle: (req: IncomingMessage, res: ServerResponse, basePath?: string): Promise<boolean> => {
      if (!claims(req.url ?? '')) return Promise.resolve(false);
      if (pending.size >= API_PENDING_LIMIT) {
        res.setHeader('cache-control', 'no-store');
        res.setHeader('x-content-type-options', 'nosniff');
        refuseEarly(res, 'temporarily_unavailable');
        return Promise.resolve(true);
      }
      const cancellation = new AbortController();
      let written = false;
      const disconnect = () => {
        if (!written) cancellation.abort();
      };
      req.once('aborted', disconnect);
      res.once('close', disconnect);
      if (req.aborted || res.destroyed || res.writableEnded) cancellation.abort();
      const readOnly = isDocs(req.url ?? '') || isSpec(req.url ?? '') || isWhoami(req.url ?? '');
      const work = Promise.resolve().then(async () => {
        let client: string | undefined;
        try {
          if (cancellation.signal.aborted) return true;
          res.setHeader('cache-control', 'no-store');
          res.setHeader('x-content-type-options', 'nosniff');
          currentHost();
          const admitted = admitApiRequest(req, options.bound, admission);
          if (!admitted.ok) {
            refuseEarly(res, admitted.code);
            return true;
          }
          const hasRequestBody =
            req.headers['transfer-encoding'] !== undefined ||
            (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0');
          if (isDocs(req.url ?? '')) {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              res.setHeader('allow', 'GET, HEAD');
              refuseEarly(res, 'method_not_allowed');
              return true;
            }
            if (hasRequestBody) {
              res.setHeader('connection', 'close');
              refuseEarly(res, 'invalid_request');
              return true;
            }
            let docsRoute: ReturnType<typeof parseApiReadRoute>;
            try {
              docsRoute = parseApiReadRoute(req.url);
            } catch {
              refuseEarly(res, 'invalid_request');
              return true;
            }
            if (docsRoute.operationId !== '$docs' || docsRoute.appId !== app.id || docsRoute.version !== api.version) {
              refuseEarly(res, 'not_found');
              return true;
            }
            const charged = admission.charge(admitted.client);
            if (!charged.ok) {
              res.setHeader('retry-after', charged.retryAfterSeconds);
              refuseEarly(res, 'rate_limited');
              return true;
            }
            currentHost();
            written = true;
            sendApiExplorer(req, res, {
              appId: app.id,
              appName: app.name,
              version: api.version,
              publicSpec: api.publicSpec,
              ...(basePath ? { basePath } : {}),
            });
            return true;
          }
          const spec = isSpec(req.url ?? '');
          const whoami = isWhoami(req.url ?? '');
          let route: ApiCommandRoute | undefined;
          let specYaml = false;
          if (!spec && !whoami) {
            try {
              route = parseApiCommandRoute(req.url);
            } catch {
              refuseEarly(res, 'invalid_request');
              return true;
            }
          }
          const method = route?.method ?? 'GET';
          if (req.method !== method) {
            res.setHeader('allow', method);
            refuseEarly(res, 'method_not_allowed');
            return true;
          }
          if (method === 'GET' && hasRequestBody) {
            res.setHeader('connection', 'close');
            refuseEarly(res, 'invalid_request');
            return true;
          }
          // The published document answers only a request that presents no
          // credential at all: a bad one is refused below, never ignored.
          if (spec && publicSpec && !presentsCredential(req)) {
            let published: ReturnType<typeof parseApiReadRoute> | undefined;
            try {
              published = parseApiReadRoute(req.url);
            } catch {
              /* Invalid syntax falls through to auth or invalid_request below. */
            }
            if (
              (published?.operationId === '$openapi' || published?.operationId === '$openapi.yaml') &&
              published.appId === app.id &&
              published.version === api.version
            ) {
              const charged = admission.charge(admitted.client);
              if (!charged.ok) {
                res.setHeader('retry-after', charged.retryAfterSeconds);
                refuseEarly(res, 'rate_limited');
                return true;
              }
              const body = await publicSpec.read();
              if (cancellation.signal.aborted) return true;
              currentHost();
              const rendered = renderSpec(body, published.operationId === '$openapi.yaml' || wantsOpenApiYaml(req.headers.accept));
              written = true;
              send(res, 200, rendered.body, rendered.headers);
              return true;
            }
          }
          let credential: string;
          try {
            credential = readApiBearerHeader(req.rawHeaders).credential;
          } catch {
            // No credential is the address's to answer for.
            const charged = admission.charge(admitted.client);
            if (!charged.ok) {
              res.setHeader('retry-after', charged.retryAfterSeconds);
              refuseEarly(res, 'rate_limited');
              return true;
            }
            res.setHeader('www-authenticate', bearerChallenge(auth, 'rest', presentsAuthorization(req)));
            refuseEarly(res, 'unauthenticated');
            return true;
          }
          if (spec || whoami) {
            let parsed: ReturnType<typeof parseApiReadRoute>;
            try {
              parsed = parseApiReadRoute(req.url);
            } catch {
              refuseEarly(res, 'invalid_request');
              return true;
            }
            if (
              (whoami ? parsed.operationId !== '$whoami' : parsed.operationId !== '$openapi' && parsed.operationId !== '$openapi.yaml') ||
              parsed.appId !== app.id ||
              parsed.version !== api.version
            ) {
              refuseEarly(res, 'not_found');
              return true;
            }
            if (spec) specYaml = parsed.operationId === '$openapi.yaml' || wantsOpenApiYaml(req.headers.accept);
          }
          // The token's own budget, before the owner does any work for it.
          const spent = admission.spend(credential);
          if (!spent.ok) {
            res.setHeader('retry-after', spent.retryAfterSeconds);
            refuseEarly(res, 'rate_limited');
            return true;
          }
          client = admitted.client;
          let headers: ReturnType<typeof readApiCommandHeaders> | undefined, body: unknown;
          if (route) {
            try {
              headers = readApiCommandHeaders(req.rawHeaders, route.kind);
              // The browser command path's reader: 512 KiB, fatal UTF-8, BOM refusal.
              body = route.method === 'POST' ? await commandBody(req) : undefined;
            } catch (error) {
              if (error instanceof ApiCommandRequestError) {
                refuseEarly(res, error.code, { field: error.field, detail: error.detail });
              } else {
                refuseEarly(res, 'invalid_request');
              }
              return true;
            }
          }
          if (cancellation.signal.aborted) return true;
          const active = await acquire();
          currentHost();
          let envelope: unknown;
          if (route) {
            try {
              /* An App's `choose`: the call's own picks, from the body's `chosen` and the browser's header, judged in the
                 mapper and read again by the owner under the token's reach (apiChosen.ts). Never a stored pick. */
              const taken =
                route.kind === 'prepare' || route.kind === 'recover'
                  ? { body, said: undefined }
                  : takeBodyChosen(app, body, req.headers[CHOICE_HEADER]);
              envelope = active.map(route, headers!, taken.body, taken.said);
            } catch (error) {
              if (error instanceof ApiCommandRequestError) {
                refuseEarly(res, error.code, { field: error.field, detail: error.detail });
                return true;
              }
              if (error instanceof ApiReadFailure && error.detail !== undefined) {
                send(res, 422, JSON.stringify(chosenProblem(error)));
                return true;
              }
              throw error;
            }
          }
          await engine.deliver(active, route?.kind ?? (whoami ? 'whoami' : 'spec'), credential, envelope, cancellation.signal, (answer) => {
            // Hand the bytes to the socket on the owner's stack, with no
            // asynchronous gap after its final authorization.
            currentHost();
            if (answer.status === 401) admission.charge(admitted.client);
            if (spec && answer.status === 200) {
              const rendered = renderSpec(answer.body, specYaml);
              written = true;
              send(res, 200, rendered.body, rendered.headers);
              return;
            }
            written = true;
            send(
              res,
              answer.status,
              answer.body,
              answer.status === 401 ? { ...answer.headers, 'www-authenticate': bearerChallenge(auth, 'rest', true) } : answer.headers,
            );
          });
          // An owner that could not hand its answer over cannot deny a command's outcome;
          // read-only spec/docs endpoints never mutate and never claim an unknown outcome.
          if (!written && !cancellation.signal.aborted) {
            if (readOnly) refuseEarly(res, 'temporarily_unavailable');
            else unknown(res);
          }
          return true;
        } catch (error) {
          if (written || cancellation.signal.aborted) return true;
          if (error instanceof ApiCommandUnauthenticated) {
            // A refused credential is the address's to answer for.
            if (client !== undefined) admission.charge(client);
            if (!res.destroyed && !res.writableEnded) res.setHeader('www-authenticate', bearerChallenge(auth, 'rest', true));
            refuseEarly(res, 'unauthenticated');
            return true;
          }
          if (readOnly) refuseEarly(res, 'temporarily_unavailable');
          else unknown(res);
          return true;
        } finally {
          req.removeListener('aborted', disconnect);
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
      if (owner)
        await owner.then(
          (active) => active.retire(),
          () => {},
        );
      await Promise.allSettled([...pending]);
    },
  });
}
