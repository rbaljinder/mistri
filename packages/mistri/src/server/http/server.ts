/**
 * The App framework's HTTP server: the engine's server (serverCore.ts) with
 * what an App deployment adds before its dispatcher (handler.ts) — the App
 * API's transports and its OAuth documents, the inbound endpoints, a test
 * host's controls, the embed's protocol check, the dev observer — and an
 * App's failures said in its words. cli/serve.ts listens on it, as a suite's
 * Apps and the Console do.
 */
import { homeSourceOf, isRowPolicyApp, isTenantApp } from '../../shared/appModel.js';
import type { Server, ServerResponse } from 'node:http';
import { Registry } from '@mistriwork/engine/server/connections.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import type { AppHost } from '../app/apps.js';
import type { ConfigLayout } from '@mistriwork/engine/shared/recordview.js';
import { AppSourceUnavailable } from '../app/appRuntimeResources.js';
import { connectionFailure } from '../storeConnection.js';
import type { HttpAppPolicy } from '../policy/appPolicyHttp.js';
import { assertHttpRowPolicyApp } from '../policy/appPolicyHttpHelpers.js';
import type { ViewDef } from '@mistriwork/engine/shared/view.js';
import type { SavedQuery } from '@mistriwork/engine/shared/sqlsaved.js';
import type { RequestDiagnostics } from '@mistriwork/engine/server/operations/diagnostics.js';
import { appError } from '../app/appErrors.js';
import { reportRefusal } from '@mistriwork/engine/server/http/refusalReport.js';
import { businessCommandHttpError, isBusinessCommandPath } from '../commands/businessCommandHttpErrors.js';
import type { CommandHosting } from './handler.js';
let handlerMod: Promise<typeof import('./handler.js')> | undefined;
let settledHandler: typeof import('./handler.js') | undefined;
const loadHandler = () =>
  (handlerMod ??= import('./handler.js').then((mod) => {
    settledHandler = mod;
    return mod;
  }));
let customRouteMod: Promise<typeof import('./customRouteDispatch.js')> | undefined;
let settledCustomRoute: typeof import('./customRouteDispatch.js') | undefined;
const loadCustomRoute = () =>
  (customRouteMod ??= import('./customRouteDispatch.js').then((mod) => {
    settledCustomRoute = mod;
    return mod;
  }));
// Under unbuilt tsx test runs, start transpiling handler.ts before individual HTTP request timeouts tick;
// built dist/server bundles keep handler lazy so API-only cold starts skip browser/HTML route code.
if (import.meta.url.endsWith('.ts')) void loadHandler().catch(() => {});
import type { JobsReadiness } from './appContext.js';
import { HttpError, send } from '@mistriwork/engine/server/http/reply.js';
import { doorRefusal, writes, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { tracing } from '@mistriwork/engine/adapters/telemetry/trace.js';
import { appHostingError } from '../app/appEntrypoint.js';
import { apiAdmission, apiTransportBound, claimsApiNamespace } from '../api/apiHttpAdmission.js';
import type { ApiPublicSpec } from '../api/apiPublicSpec.js';
import { ReadAuditFailed, readAuditRefusal } from '../readAudit.js';
import type { createAppMcpSession } from '../api/appMcpSession.js';
import type { createPolicyApiOwner } from '../api/policyApiOwner.js';
import type { createPostgresApiReadHttp } from '../api/postgresApiReadHttp.js';
import type { createSqliteApiReadHttp } from '../api/sqliteApiReadHttp.js';
import type { createPostgresApiCommandHttp } from '../api/postgresApiCommandHttp.js';
import type { createSqliteApiCommandHttp } from '../api/sqliteApiCommandHttp.js';
import type { AppAuthRuntime } from '../auth/auth.js';
import { readApiApp } from '../api/appApiValidation.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import { apiExposesCommands } from '../../shared/appApi.js';
import { appMounts, NO_MOUNT, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import { consoleDispatchOwners } from './appContext.js';
import { SurfaceRefused } from './surfaceRefused.js';
import { commandOperations, listen } from '@mistriwork/engine/server/http/serverCore.js';
import type { InboundHost } from '../jobs/inboundHost.js';
import type { TestControl } from './testControl.js';
import { observerMounted, observerRoute } from '../observe/mount.js';
import { themeBenchRoute } from '../themeBench/mount.js';
import { answerOAuthWellKnown, bearerChallenge } from '../auth/oauthResource.js';
import { sendHtmlPage } from '@mistriwork/engine/server/clientHttp.js';
import { requestOrigin } from '@mistriwork/engine/server/http/requestOrigin.js';
import { appGeneration, canonicalCacheSearch } from './handlerLoopback.js';
import { publicPageCacheFor } from './publicPageCache.js';
import { recordBrandingSpec } from './recordBranding.js';
import { catalogLocales } from '../app/readerLocale.js';

interface ApiTransportHandle {
  prepare(): Promise<void>;
  retire(): Promise<void>;
  handle(req: import('node:http').IncomingMessage, res: ServerResponse, basePath?: string): Promise<boolean>;
  owner?: () => Promise<unknown>;
}

function lazyApiTransport(build: () => Promise<ApiTransportHandle>): ApiTransportHandle {
  let active: Promise<ApiTransportHandle> | undefined;
  let settled: ApiTransportHandle | undefined;
  let retired = false;
  const get = () => {
    if (!active) {
      active = build().then((transport) => {
        settled = transport;
        return transport;
      });
      void active.catch(() => {});
    }
    return active;
  };
  return {
    prepare: async () => {
      if (!retired) await (settled ?? (await get())).prepare();
    },
    retire: async () => {
      retired = true;
      if (settled) await settled.retire();
      else if (active) await (await active).retire();
    },
    handle: (req, res, basePath) => (settled ? settled.handle(req, res, basePath) : get().then((t) => t.handle(req, res, basePath))),
    owner: () => {
      const resolve = (transport: ApiTransportHandle) => {
        if (!transport.owner) throw new Error('API transport owner is unavailable.');
        return transport.owner();
      };
      return settled ? resolve(settled) : get().then(resolve);
    },
  };
}

/** Which App a request is for, as far as its address says: the only one
    served, the App its inside path names, or the one its `?app=` names. */
function requestApp(hosts: readonly AppHost[], url: URL): string | undefined {
  const ids = hosts.map((host) => host.app.app.id);
  if (ids.length <= 1) return ids[0];
  let first: string | undefined;
  try {
    first = decodeURIComponent(url.pathname.split('/')[1] ?? '');
  } catch {
    first = undefined;
  }
  const asked = url.searchParams.get('app');
  return first !== undefined && ids.includes(first) ? first : asked !== null && ids.includes(asked) ? asked : undefined;
}

/* Where they were read before the engine's server held them; a caller still imports them from here. */
export { commandOperations } from '@mistriwork/engine/server/http/serverCore.js';

/** The App API's one lifetime: its read transport and, for an App that exposes
 * commands, its command transport, prepared and retired together. */
export const apiReadLifetimes = new WeakMap<Server, Readonly<{ prepare(): Promise<void>; retire(): Promise<void> }>>();

/**
 * The server, wired but not listening.
 *
 * This used to be four lines inside `main`, which meant the only way to reach
 * an endpoint was to run the process — so nothing tested a status code, and
 * the two error vocabularies (`{error}` for infrastructure, `{errors}` for a
 * mistake in the language) were only ever agreed to by convention. A test that
 * rebuilt this wiring for itself would prove the wiring it wrote rather than
 * the wiring that ships, so it is pulled out whole and `main` calls it.
 *
 * `bound` is read on every request instead of copied, so a caller listening on
 * port 0 can fill the port in once the kernel has chosen one. That matters
 * because `doorRefusal` compares the `Host` header against it, and a
 * bound record that disagrees with the socket refuses every write.
 */
export function createApp(options: {
  registry: Registry;
  /** A suite owns the source client and HMR at its shared listener. */
  sourceClient?: false;
  /** A suite must drain even disconnected form submissions before closing its App registry. */
  drainRequests?: true;
  views?: ViewDef[];
  /** The file this session read its connections from, and writes them back to. */
  configPath?: string;
  queries?: SavedQuery[];
  pages?: PageDef[];
  layouts?: ConfigLayout[];
  apps?: AppHost[];
  commands?: CommandHosting;
  policy?: HttpAppPolicy;
  policyUnavailable?: boolean | string;
  diagnostics?: RequestDiagnostics;
  /** The `--jobs` host: its readiness joins the operator reads. */
  jobs?: JobsReadiness;
  /** The jobs module's verified inbound endpoints (`/api/inbound/{name}`), its integrations' signed webhooks among
   * them (integrationInbound.ts), answered before any gate. */
  inbound?: InboundHost;
  /** A test host's setup and job runs (testControl.ts): present only in a process startTestApp started. */
  testControl?: TestControl;
  /** Explicit App API opt-in. CLI/default policy and other engines are
   * separate; no cookies or browser routes acquire bearer authority.
   * `network`: the operator listens beyond loopback — honoured only for an
   * App whose api declares `network: true`. */
  apiReads?: {
    integers: 'decimal-string' | 'number';
    requestsPerMinute: number;
    engine?: 'sqlite' | 'postgres';
    network?: true;
    apiBasePath?: string;
  };
  bound: Bound;
  /**
   * Where the Apps are served and under what path (shared/mount.ts): one App
   * at the root, several under their ids, unless `mounts` says otherwise.
   * Read per request, like the Apps: a reload keeps its App's place.
   */
  addresses?: { base?: string; mounts?: Readonly<Record<string, string>> };
  /** Whether the server should take traffic now: false while it starts, reloads its policy or shuts down (`/readyz`). */
  ready?: () => boolean;
}): Server {
  if (options.apps?.some((host) => isTenantApp(host.app.app))) {
    throw new Error('Tenant applications are not enabled in public transports.');
  }
  if (options.policy || options.apps?.some((host) => isRowPolicyApp(host.app.app))) {
    const hosts = options.apps ?? [];
    if (hosts.length !== 1 || !hosts[0].auth || options.commands || !options.policy?.matches(hosts[0].app.app)) {
      throw new Error(
        'A policy application requires a matching deployment and its own authenticated HTTP server; register commands only through that deployment.',
      );
    }
    assertHttpRowPolicyApp(hosts[0].app.app, options.policy.commands !== undefined);
  }
  /* A row-policy App's API runs through its policy deployment (policyApiOwner.ts),
     checked above to be this App's; an ordinary App's through the engine owners. */
  const policyApi = options.apiReads !== undefined && options.policy !== undefined;
  if (options.apiReads && (options.apps?.length !== 1 || !options.apps[0].auth || isRowPolicyApp(options.apps[0].app.app) !== policyApi)) {
    throw new Error('The App API requires one authenticated application: an ordinary one, or a row-policy one under its policy.');
  }
  const apiHost = options.apiReads ? options.apps![0] : undefined;
  const apiApp = apiHost?.app.app;
  const hasWritableConnection = (() => {
    if (!apiApp) return false;
    if (apiApp.sources) {
      return Object.values(apiApp.sources).some((src) =>
        options.registry
          .list()
          .some((c) => (c.id === src.connection || c.name === src.connection) && options.registry.configOf(c.id)?.writable === true),
      );
    }
    const matches = apiApp.connection
      ? options.registry.list().filter((c) => c.id === apiApp.connection || c.name === apiApp.connection)
      : options.registry.list();
    return matches.some((c) => options.registry.configOf(c.id)?.writable === true);
  })();
  const autoWrites = Boolean(apiApp?.api?.auto?.writes && (apiApp.auth?.rows ?? 'all') === 'all' && hasWritableConnection);
  const autoCommands = Boolean(
    apiApp?.api?.auto?.commands && hasWritableConnection && (policyApi ? options.policy!.commands : options.commands?.appId === apiApp.id),
  );
  const exposesCommands = apiExposesCommands(apiApp?.api) || autoWrites || autoCommands;
  if (exposesCommands && (policyApi ? !options.policy!.commands : options.commands?.appId !== apiHost!.app.app.id)) {
    throw new Error("The command API requires the application's registered commands.");
  }
  // Both must choose the network: the App in its authority-locked api, the operator by where it listens.
  if (options.apiReads?.network !== undefined && (options.apiReads.network !== true || apiApp?.api?.network !== true)) {
    throw new Error('The App API serves beyond loopback only for an App whose api declares network: true.');
  }
  // One admission for the whole App API, whichever transport answers: the same budgets.
  const admission = options.apiReads
    ? apiAdmission(options.apiReads.requestsPerMinute, { network: options.apiReads.network === true })
    : undefined;
  // The engine startup checked; each owner still refuses a store of the other.
  const postgres = options.apiReads?.engine === 'postgres';
  /* The App's runtime resources, for what the owners do not hold: the MCP's
     routing and the published document. Kept per opened catalog, so a
     refreshed schema is read afresh. Routing only — every call is still the
     owners' to authorize. */
  const apiResources = async () => {
    const app = apiApp!;
    const reference = app.sources ? app.sources[homeSourceOf(app)!]?.connection : app.connection;
    const matches = options.registry
      .list()
      .filter((connection) => reference === undefined || connection.id === reference || connection.name === reference);
    if (matches.length !== 1) throw new Error("The App's entry connection is unavailable or ambiguous.");
    return loadAppRuntimeResources(options.registry, readApiApp(app), matches[0].id);
  };
  const apiEvidence = (resources: Awaited<ReturnType<typeof apiResources>>) => ({
    connectionFor: resources.connectionFor,
    writableConnection: (id: string) => options.registry.configOf(id)?.writable === true,
    transactionalConnection: (id: string) => !!resources.forConnection(id).commandTransaction,
  });
  if (options.apiReads) {
    if (
      !apiApp?.api ||
      !['decimal-string', 'number'].includes(options.apiReads.integers) ||
      !Number.isSafeInteger(options.apiReads.requestsPerMinute) ||
      options.apiReads.requestsPerMinute < 1 ||
      options.apiReads.requestsPerMinute > 1_000_000 ||
      !apiTransportBound(options.bound, admission!, apiApp)
    ) {
      throw new Error('API transport configuration is unavailable.');
    }
  }
  /* A row-policy App: one owner over its deployment for reads, commands and
     MCP alike, built once on first use from the deployment serving now.
     Retired with the transports; an App reload retires them as it does an
     ordinary App's. */
  let policyOwner: ReturnType<typeof createPolicyApiOwner> | undefined;
  const acquirePolicyOwner = () => {
    if (!policyOwner) {
      policyOwner = import('../api/policyApiOwner.js').then(({ createPolicyApiOwner }) =>
        createPolicyApiOwner({
          policy: options.policy!,
          app: apiApp!,
          auth: apiHost!.auth as AppAuthRuntime,
          registry: options.registry,
          integers: options.apiReads!.integers,
        }),
      );
      void policyOwner.catch(() => {});
    }
    return policyOwner;
  };
  let publicSpecImpl: Promise<ApiPublicSpec> | undefined;
  const publicSpec: ApiPublicSpec | undefined =
    options.apiReads && apiApp?.api?.publicSpec
      ? Object.freeze({
          async read(): Promise<string> {
            publicSpecImpl ??= import('../api/apiPublicSpec.js').then(({ createApiPublicSpec, renderAppApiOpenApi }) =>
              createApiPublicSpec(async () => {
                if (policyApi) {
                  const routing = (await acquirePolicyOwner()).routing;
                  return {
                    from: routing,
                    document: () =>
                      renderAppApiOpenApi(routing.app, routing.schema, {
                        integers: options.apiReads!.integers,
                        ...(routing.registry ? { commands: routing.registry, evidence: routing.evidence } : {}),
                      }),
                  };
                }
                const resources = await apiResources();
                return {
                  from: resources,
                  document: () =>
                    renderAppApiOpenApi(apiApp, resources.schema, {
                      integers: options.apiReads!.integers,
                      ...(exposesCommands ? { commands: options.commands!.registry, evidence: apiEvidence(resources) } : {}),
                    }),
                };
              }),
            );
            return (await publicSpecImpl).read();
          },
        })
      : undefined;
  const api = options.apiReads && {
    bound: options.bound,
    integers: options.apiReads.integers,
    requestsPerMinute: options.apiReads.requestsPerMinute,
    admission,
    ...(publicSpec ? { publicSpec } : {}),
  };
  const apiCommands =
    !api || !exposesCommands
      ? undefined
      : lazyApiTransport(async () => {
          if (policyApi) {
            const { createApiCommandHttp } = await import('../api/apiCommandHttp.js');
            return createApiCommandHttp(apiHost!, api, {
              acquire: acquirePolicyOwner,
              async deliver(owner, kind, credential, envelope, signal, write) {
                const send = (answer: Readonly<{ status: number; headers?: Readonly<Record<string, string>>; body: string }>) =>
                  write({ status: answer.status, headers: answer.headers ?? {}, body: answer.body });
                await (kind === 'spec'
                  ? owner.readSpec(credential, send)
                  : kind === 'whoami'
                    ? owner.readWhoami(credential, send, signal)
                    : kind === 'prepare'
                      ? owner.prepare(credential, envelope, send, signal)
                      : kind === 'recover'
                        ? owner.recover(credential, envelope, send, signal)
                        : owner.execute(credential, envelope, send, signal));
              },
            });
          }
          if (postgres) {
            const { createPostgresApiCommandHttp } = await import('../api/postgresApiCommandHttp.js');
            return createPostgresApiCommandHttp(options.registry, apiHost!, options.commands!, api);
          }
          const { createSqliteApiCommandHttp } = await import('../api/sqliteApiCommandHttp.js');
          return createSqliteApiCommandHttp(options.registry, apiHost!, options.commands!, api);
        });
  // The App's commands describe its feed's events in the AsyncAPI document the reads serve.
  const reads = api && { ...api, ...(options.commands?.appId === apiHost!.app.app.id ? { commands: options.commands.registry } : {}) };
  const apiReads = !reads
    ? undefined
    : lazyApiTransport(async () => {
        if (policyApi) {
          const { createApiReadHandoffHttp } = await import('../api/postgresApiReadHttp.js');
          return createApiReadHandoffHttp(apiHost!, reads, acquirePolicyOwner);
        }
        if (postgres) {
          const { createPostgresApiReadHttp } = await import('../api/postgresApiReadHttp.js');
          return createPostgresApiReadHttp(options.registry, apiHost!, reads);
        }
        const { createSqliteApiReadHttp } = await import('../api/sqliteApiReadHttp.js');
        return createSqliteApiReadHttp(options.registry, apiHost!, reads);
      });
  /* The same API as MCP tools over HTTP (`…/$mcp`): the transports' own
     owners, never a second connection, each fetched per call so a retired
     one refuses rather than answers. Mounted first: the reads claim the
     namespace. */
  let apiMcpHandle: Promise<{ handle(req: import('node:http').IncomingMessage, res: ServerResponse): Promise<boolean> }> | undefined;
  const apiMcp =
    api && apiApp?.api
      ? {
          handle: (req: import('node:http').IncomingMessage, res: ServerResponse): Promise<boolean> => {
            const rawUrl = req.url ?? '';
            if (!rawUrl.includes('$mcp')) return Promise.resolve(false);
            apiMcpHandle ??= Promise.all([
              import('../api/appMcpHttp.js'),
              import('../api/appMcpSession.js'),
              import('../auth/localAuth.js'),
            ]).then(([{ createAppMcpHttp }, mcpSession, { localApiTokenOf }]) =>
              createAppMcpHttp({
                appId: apiApp.id,
                version: apiApp.api!.version,
                bound: options.bound,
                admission: admission!,
                app: apiApp,
                challenge: (presented: boolean) => bearerChallenge(apiHost!.auth, 'mcp', presented),
                localCredential: () => localApiTokenOf(apiHost!.auth),
                session: async (): Promise<Omit<Parameters<typeof createAppMcpSession>[0], 'input' | 'output' | 'credential'>> => {
                  if (policyApi) {
                    // Routing from the owner's own catalogs; every call is still the owner's to authorize.
                    const owner = await acquirePolicyOwner(),
                      routing = owner.routing;
                    return {
                      version: runtimeVersion(),
                      app: routing.app,
                      schema: routing.schema,
                      integers: options.apiReads!.integers,
                      deliver: mcpSession.tenantAppMcpReads(owner),
                      tenant: { reads: routing.reads, ...(routing.commands ? { commands: routing.commands } : {}) },
                      ...(routing.commands
                        ? {
                            commands: {
                              registry: routing.registry!,
                              evidence: routing.evidence,
                              deliver: mcpSession.tenantAppMcpCommands(owner),
                            },
                          }
                        : {}),
                    };
                  }
                  const resources = await apiResources();
                  const readsTransport = apiReads!;
                  type Deliver = Parameters<typeof createAppMcpSession>[0]['deliver'];
                  type CommandDeliver = NonNullable<Parameters<typeof createAppMcpSession>[0]['commands']>['deliver'];
                  type PgReadOwner = Awaited<ReturnType<ReturnType<typeof createPostgresApiReadHttp>['owner']>>;
                  type SqliteReadOwner = Awaited<ReturnType<ReturnType<typeof createSqliteApiReadHttp>['owner']>>;
                  type PgCmdOwner = Awaited<ReturnType<ReturnType<typeof createPostgresApiCommandHttp>['owner']>>;
                  type SqliteCmdOwner = Awaited<ReturnType<ReturnType<typeof createSqliteApiCommandHttp>['owner']>>;
                  const deliver: Deliver = postgres
                    ? async (...call) => mcpSession.postgresAppMcpReads((await readsTransport.owner!()) as PgReadOwner)(...call)
                    : async (...call) => mcpSession.sqliteAppMcpReads((await readsTransport.owner!()) as SqliteReadOwner)(...call);
                  const runs: CommandDeliver | undefined = !apiCommands
                    ? undefined
                    : postgres
                      ? async (...call) => mcpSession.postgresAppMcpCommands((await apiCommands.owner!()) as PgCmdOwner)(...call)
                      : async (...call) => mcpSession.sqliteAppMcpCommands((await apiCommands.owner!()) as SqliteCmdOwner)(...call);
                  return {
                    version: runtimeVersion(),
                    app: apiApp,
                    schema: resources.schema,
                    integers: options.apiReads!.integers,
                    deliver,
                    ...(runs
                      ? { commands: { registry: options.commands!.registry, evidence: apiEvidence(resources), deliver: runs } }
                      : {}),
                  };
                },
              }),
            );
            return apiMcpHandle.then((mcp) => mcp.handle(req, res));
          },
        }
      : undefined;
  const apiLifetime =
    apiReads &&
    Object.freeze({
      // Commands first: that transport also claims the composed `$openapi`.
      prepare: async () => {
        await apiCommands?.prepare();
        await apiReads.prepare();
      },
      // Both revoke synchronously, before either awaits: no queued work outlives it.
      retire: async () => {
        await Promise.all([apiCommands?.retire(), apiReads.retire()]);
      },
    });
  let cachedMountApps: readonly AppHost[] | undefined;
  let cachedMountIds: string | undefined;
  let cachedMountAddresses: typeof options.addresses;
  let cachedMount: AddressMount | undefined;
  const mountOf = (): AddressMount => {
    const apps = options.apps;
    if (apps === cachedMountApps && options.addresses === cachedMountAddresses && cachedMount !== undefined) {
      if (!apps?.length) return cachedMount;
      if (apps.length === 1 && apps[0]!.app.app.id === cachedMountIds) return cachedMount;
    }
    const ids = (apps ?? []).map((host) => host.app.app.id);
    const key = ids.length === 1 ? ids[0] : ids.join('\0');
    if (apps === cachedMountApps && options.addresses === cachedMountAddresses && key === cachedMountIds && cachedMount !== undefined) {
      return cachedMount;
    }
    let resolved: AddressMount;
    if (!ids.length && !options.addresses?.base) resolved = NO_MOUNT;
    else {
      /* Startup checked the mounts against the Apps it loaded (cli/serve.ts);
         an App that since stopped answering to a mounted id keeps the default. */
      try {
        resolved = appMounts(ids, options.addresses);
      } catch {
        resolved = appMounts(ids, { base: options.addresses?.base });
      }
    }
    cachedMountApps = apps;
    cachedMountAddresses = options.addresses;
    cachedMountIds = key;
    cachedMount = resolved;
    return resolved;
  };
  const inbounds = (url: URL) =>
    options.inbound !== undefined && (url.pathname.startsWith('/api/inbound/') || url.pathname === '/api/mail/unsubscribe');
  const configuredApiBase = options.apiReads?.apiBasePath;
  const effectiveApiBase = (mount: AddressMount) => (configuredApiBase !== undefined ? configuredApiBase : mount.base);
  const stripSeparateApi = (pathname: string, base: string): string | undefined => {
    if (base) {
      if (pathname !== base && !pathname.startsWith(`${base}/`)) return undefined;
      const stripped = pathname.slice(base.length) || '/';
      return claimsApiNamespace(stripped) ? stripped : undefined;
    }
    return claimsApiNamespace(pathname) ? pathname : undefined;
  };
  if (options.apps?.some((host) => host.app.routes?.length)) void loadCustomRoute().catch(() => {});
  const tryFastPublicRequest = (
    req: import('node:http').IncomingMessage,
    res: ServerResponse,
    pathname: string,
    mount: AddressMount,
    url?: URL,
  ): boolean | Promise<void> => {
    if (
      consoleDispatchOwners.has(server) ||
      (req.method !== 'GET' && req.method !== 'HEAD') ||
      tracing() ||
      observerMounted() ||
      options.policy ||
      options.policyUnavailable ||
      options.testControl ||
      req.headers.cookie ||
      req.headers.authorization ||
      req.headers.origin ||
      (options.bound.identityHeader && req.headers[options.bound.identityHeader.toLowerCase()]) ||
      pathname.startsWith('/api/') ||
      options.apps?.length !== 1
    ) {
      return false;
    }
    if (configuredApiBase !== undefined && configuredApiBase !== mount.base) {
      if (stripSeparateApi(req.url ?? '/', configuredApiBase) !== undefined) return false;
    }
    const host = options.apps[0]!;
    const app = host.app.app;
    if (
      (pathname !== `/${app.id}` && !pathname.startsWith(`/${app.id}/`)) ||
      host.unavailable ||
      host.app.middleware ||
      isTenantApp(app) ||
      isRowPolicyApp(app) ||
      app.ui?.redirects ||
      app.ui?.rewrites ||
      app.ui?.headless ||
      appHostingError(options.apps)
    ) {
      return false;
    }
    const hasRoutes = Boolean(host.app.routes?.length);
    if (hasRoutes && !settledCustomRoute) return false;

    // On door refusal, fall through to the standard handler so reportRefusal and JSON error formatting stay identical.
    if (doorRefusal(req, options.bound, { writing: false })) return false;

    if (hasRoutes) {
      const handled = settledCustomRoute!.tryFastStaticPublicRoute({
        req,
        res,
        pathname,
        url,
        mount,
        bound: options.bound,
        registry: options.registry,
        appId: app.id,
        routes: host.app.routes!,
      });
      if (handled) return handled;
    }

    if (
      app.auth?.public &&
      !recordBrandingSpec(app) &&
      catalogLocales(app).length <= 1 &&
      !url?.searchParams.has('authorize') &&
      url?.searchParams.get('embed') !== 'frame'
    ) {
      const cache = publicPageCacheFor(options.registry);
      const gen = appGeneration(app);
      const routeMeta = cache.getRouteMeta(`${app.id}#${gen}|${pathname}`);
      if (routeMeta) {
        const origin = requestOrigin(req, options.bound) ?? '';
        const canonicalSearch = url ? canonicalCacheSearch(app, routeMeta.viewKey, url.searchParams) : '';
        const earlyKey = `${app.id}#${gen}|${origin}|${mount.base}|${pathname}${canonicalSearch}|`;
        const hit = cache.peekL1(earlyKey, app.id);
        if (hit && hit.status === 'HIT') {
          const pending = sendHtmlPage(req, res, hit.page, routeMeta.hitOptions);
          if (pending) {
            return pending.catch(() => {
              if (!res.writableEnded) res.destroy();
            });
          }
          return true;
        }
      }
    }
    return false;
  };
  const server: Server = listen(options, {
    mount: mountOf,
    /* The OAuth documents a client discovers the API's authorization server by
       (auth/oauthResource.ts): their suffix follows the origin, so they are
       read before the base path is. When `apiBasePath` differs from `basePath`,
       App API requests under `apiBasePath` are also claimed before `routeAddress`. */
    outside: (req, res, url) => {
      if (apiHost && url.pathname.startsWith('/.well-known/') && answerOAuthWellKnown(apiHost.auth, req, res, url.pathname)) {
        return true;
      }
      if (!apiReads) return false;
      const currentMount = mountOf();
      const targetApiBase = effectiveApiBase(currentMount);
      if (targetApiBase === currentMount.base) return false;
      const stripped = stripSeparateApi(url.pathname, targetApiBase);
      if (stripped === undefined) return false;
      if (targetApiBase) {
        const raw = req.url ?? '/';
        req.url = raw.startsWith(targetApiBase) ? raw.slice(targetApiBase.length) || '/' : stripped + url.search;
      }
      const operation = (async () => {
        if (apiMcp && (await apiMcp.handle(req, res))) return;
        if (apiCommands && (await apiCommands.handle(req, res, targetApiBase))) return;
        if (await apiReads.handle(req, res, targetApiBase)) return;
        send(res, 404, { error: 'Not found.' });
      })().catch((err: Error) => {
        if (!res.headersSent) send(res, 500, { error: err.message });
        else if (!res.writableEnded) res.destroy();
      });
      const ops = commandOperations.get(server);
      if (ops) {
        ops.add(operation);
        void operation.finally(() => ops.delete(operation));
      }
      return true;
    },
    served: (url) => requestApp(options.apps ?? [], url),
    // Zero-URL fast path for anonymous static public custom routes and warm L1 ISR HTML cache hits.
    aheadFast: (req, res, pathname, mount) => tryFastPublicRequest(req, res, pathname, mount),
    // The dev observer, theme bench, and O(1) anonymous static public custom routes / L1 ISR cache hits (Host-checked here).
    ahead: (req, res, url, mount) => {
      if (consoleDispatchOwners.has(server)) return false;
      if (observerRoute(req, res, url, mount) || themeBenchRoute(req, res, url, mount)) return true;
      return tryFastPublicRequest(req, res, url.pathname, mount, url);
    },
    answer: async (req, res, url, mount) => {
      if (url.pathname === '/api/embed/boot') {
        const [{ embedBoot }, { embedDoorFor }] = await Promise.all([import('../embed/boot.js'), import('../embed/crossOrigin.js')]);
        if (
          embedBoot(req, res, url, {
            origins: embedDoorFor(options.apps?.find((host) => host.auth)?.auth?.embed, options.bound.embedOrigins)?.origins,
            deferred: Boolean(options.apps?.length),
          })
        ) {
          return;
        }
      }
      if (options.testControl && (await options.testControl.handle(req, res, url))) return;
      /* A signed delivery from outside carries no session: it proves itself, and answers before the browser gate.
         The Host is still this deployment's, as the tenant server holds it; the Origin and the body's type are not
         asked, as a provider posts from no page of ours and a link is followed from a mail client. */
      if (inbounds(url)) {
        const refused = doorRefusal(req, options.bound, { writing: writes(req), origin: 'none', json: false });
        if (refused) return send(res, 403, { error: refused.error });
      }
      if (options.inbound && (await options.inbound.handle(req, res, url))) return;
      // Dedicated namespace owns malformed aliases as well as valid routes,
      // before the browser gate can inspect a cookie or proxy identity.
      const targetApiBase = effectiveApiBase(mount);
      if (targetApiBase === mount.base) {
        if (apiMcp && (await apiMcp.handle(req, res))) return;
        if (apiCommands && (await apiCommands.handle(req, res, targetApiBase))) return;
        if (apiReads && (await apiReads.handle(req, res, targetApiBase))) return;
      }
      const { handle } = settledHandler ?? (await loadHandler());
      const dispatch = (reply: ServerResponse) =>
        handle(req, reply, url, {
          registry: options.registry,
          views: options.views,
          configPath: options.configPath,
          bound: options.bound,
          queries: options.queries,
          pages: options.pages,
          layouts: options.layouts,
          apps: options.apps,
          commands: options.policy?.commands ? { appId: options.policy.appId, registry: options.policy.commands } : options.commands,
          policy: options.policy,
          policyUnavailable: options.policyUnavailable,
          diagnostics: options.diagnostics,
          jobs: options.jobs,
          mount,
        });
      const consoleDispatch = consoleDispatchOwners.get(server);
      if (consoleDispatch) await consoleDispatch(req, res, dispatch);
      else await dispatch(res);
    },
    /* A command's outcome is its own record: it keeps its report even when
       its client left, in the shape its client reads. */
    failed: (err, req, res, url) => {
      /* A read of an audited resource whose row could not be written: nothing it read leaves, and the same words
         leave as the tenant host's (tenantHttp.ts), never why: busy with Retry-After when the pool lent the row no
         writer, else read_not_recorded (readAudit.ts readAuditRefusal). */
      if (err instanceof ReadAuditFailed) {
        const refusal = readAuditRefusal(err);
        if (!res.headersSent) {
          res.setHeader('cache-control', 'no-store');
          if (refusal.retryAfter !== undefined) res.setHeader('retry-after', String(refusal.retryAfter));
        }
        send(res, 503, refusal.body);
        return true;
      }
      /* A headless App's request that named no surface, found where its App was resolved (surfaceGate.ts). */
      if (err instanceof SurfaceRefused) {
        send(res, 403, { error: err.message, code: err.code });
        return true;
      }
      if (!isBusinessCommandPath(url.pathname)) return false;
      const failure = businessCommandHttpError(err, url.pathname === '/api/commands/status');
      if (failure.retryAfter !== undefined && !res.headersSent) res.setHeader('retry-after', String(failure.retryAfter));
      if (failure.errorClaim !== undefined && !res.headersSent) res.setHeader('x-mistri-error-claim', failure.errorClaim);
      const cause = reportRefusal(req, failure.status, failure.body.code, failure.body.message, err);
      send(res, failure.status, { ...failure.body, ...(cause ? { cause } : {}) });
      return true;
    },
    status: (err) => (err instanceof AppSourceUnavailable || connectionFailure(err) !== undefined ? 503 : undefined),
    /* An App never says a driver's words: its failures are said by code (appErrors.ts). */
    said: (err, req, res, status) => {
      if (!options.apps?.length || err instanceof HttpError || err instanceof AppSourceUnavailable) return false;
      const failure = appError(err);
      const cause = reportRefusal(req, status, failure.code, failure.message, err);
      send(res, status, {
        error: failure.message,
        code: failure.code,
        ...(failure.columns ? { columns: failure.columns } : {}),
        ...(cause ? { cause } : {}),
      });
      return true;
    },
    drains: (url) => Boolean(options.policy || isBusinessCommandPath(url.pathname) || inbounds(url) || apiReads),
  });
  if (apiLifetime) {
    apiReadLifetimes.set(server, apiLifetime);
    // Composition owners must still await retirement before closing auth/DB;
    // this also sweeps unused local hosts when a caller only closes its server.
    server.once('close', () => {
      void apiLifetime.retire().catch(() => {});
    });
  }
  return server;
}
