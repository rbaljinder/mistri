/**
 * `createHandler`: an App served from inside somebody else's server,
 * under a path that server chose.
 *
 * Nothing here routes. The startup is the command line's (cli/serve.ts
 * `startServing`, cli/tenant.ts `startTenantServing`) with the listening left
 * out: it hands back the `node:http` server it wired, unlistened, and every
 * request is given to that server's own `request` listeners — the same
 * dispatch, gate, error mapping and analytics beacon a port would reach.
 * `node` is that for a Node host (http.createServer, Express, Fastify's raw
 * request); `fetch` is the same through a bridge (fetchBridge.ts) for a host
 * whose routes speak Fetch. The base path is the server's own `--base-path`,
 * so cookies, links in mail, the page's files and an App's canonical
 * addresses are all said under it exactly as they are behind a proxy.
 *
 * What the command line would refuse, this refuses — by throwing, never by
 * exiting the host's process — and a config that serves no App is refused
 * too: the standalone database browser is never mounted inside another
 * server, since its connection form treats whoever reaches it as the
 * operator.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseBasePath, SERVER_SEGMENTS } from '@mistriwork/engine/shared/mount.js';
import { embedOrigin } from './issuerConfig.js';
import { bridgeFetch } from './fetchBridge.js';
import { SurfaceTokenRefused } from '../auth/surfaceToken.js';
import { claimsApiNamespace } from '../api/apiHttpAdmission.js';
import type { SearchProvider } from '../app/searchProvider.js';
import type { PublicCachePurgeHook } from '../http/publicPageCache.js';
import type { MountedServing } from '../cli/serve.js';
import { validateLiveNotification, type LiveChangeNotification } from '../live/liveStore.js';
import { CONFIG_SECTIONS } from '../serviceConnections.js';
import { defaultServerSettings, withServerSettings, type ServerSettings } from '@mistriwork/engine/adapters/serverSettings.js';
import { SHARED_RATE_LIMIT_WARNING, warnOnce } from '@mistriwork/engine/server/startupWarnings.js';

export type { LiveChangeNotification };

export interface HandlerOptions {
  /** A mistri config file path (as `--config` reads it) or a programmatic config object (connections, apps, auth). */
  config: string | Readonly<Record<string, unknown>>;
  /** Optional default extractor for visitor client IP passed to `handler.fetch()` when `context.clientAddress` is omitted. */
  fetchClientAddress?: (request: Request) => string | undefined;
  /** Where the host serves the handler, like `/crm`: the server's `--base-path`. Every address it answers is under it. */
  basePath: string;
  /** The origin people's browsers use, like `https://example.com` (or a callback returning it once an ephemeral `port: 0` server binds): the Host and Origin checks, sign-in callbacks and links in mail are minted for it. */
  publicOrigin: string | (() => string);
  /** An App directory to serve, as `--app` names one; the config's `"apps"` otherwise. A tenant App is named here. */
  app?: string;
  /** The App's commands module, as `--commands`. */
  commands?: string;
  /** A row-policy or tenant App's policy module, as `--policy`. */
  policy?: string;
  /**
   * Whether to serve the App's declared `api:` block (defaults to `true` when `app.api` is declared).
   * Pass `false` to disable the App API routes even when the App declares `api:`.
   */
  api?: boolean;
  /**
   * Optional base path for App API routes (`/api/apps/<id>/v<n>/*`), independent of `basePath`.
   * Defaults to `basePath` when omitted. Pass `""` or `"/"` to mount the App API at the origin root
   * while keeping browser/UI routes under `basePath`.
   */
  apiBasePath?: string;
  /**
   * A `defineJobs` module's path, as `--jobs` names one: its jobs run in this
   * process, beside the requests, and stop with `close()`. Needs `app`. Absent,
   * no job runs here — run them in a `mistri --jobs` process of their own
   * over the same database, as a deployment with several web processes does.
   */
  jobs?: string;
  /**
   * How background jobs and timers run inside this handler:
   * - `'auto'` (default): scheduled jobs, event jobs, workflows, effects, and retention timers run normally.
   * - `'manual'`: scheduled jobs and machine timers are not enqueued automatically; trigger them via `handler.runJob(...)`.
   * - `'disabled'`: no background job loops, effect publishers, or retention timers start in this process.
   */
  jobsMode?: 'auto' | 'manual' | 'disabled';
  /**
   * Standalone tenant host routing (subdomains, custom domains, or static host-to-tenant mappings)
   * for a tenant App without needing `mistri suite`.
   */
  hosts?: {
    /** Parent domain under which tenants claim `<slug>.<domain>` subdomains (e.g. `"yourapp.com"`). */
    domain?: string;
    /** Extra lowercase single DNS labels tenants may not claim under `domain`. */
    reserved?: readonly string[];
    /** When `true`, live custom-domain rows in the tenant host table are routed automatically. */
    customDomains?: boolean;
    /** Static operator-configured `{ host, tenant }` mappings. */
    mappings?: readonly Readonly<{ host: string; tenant: string }>[];
  };
  /**
   * A search provider pack (`@mistriwork/search-sqlite`, `@mistriwork/search-postgres`,
   * `@mistriwork/search-typesense`, or a custom `SearchProvider` from `@mistriwork/mistri/search`)
   * answering the connections declared by resources' `search` blocks. Closed with `close()`.
   */
  search?: SearchProvider;
  /**
   * Non-blocking edge CDN purge hook fired whenever a write invalidates cached public HTML
   * tables, custom tags, or an App (`createCloudflarePurgeHook`, `createWebhookPurgeHook`, or custom).
   */
  onPublicCacheInvalidate?: PublicCachePurgeHook;
  /** A host on another origin than `publicOrigin`, or framing the App's pages. */
  embed?: {
    /**
     * Browser origins, exactly (`https://app.example.com`: no path, no
     * wildcard; http only on localhost), that may call this handler — CORS,
     * answered to that origin alone, `Vary: Origin`, never with credentials —
     * and frame an App's page asked for with `?embed=frame`. Added to the
     * origins the config file's hosts (`"kind": "embed"`) list. A request from
     * one never reads a cookie: it is signed in only by the bearer a host's
     * exchange gave that origin, which only an issuer's own origins are given.
     */
    origins?: readonly string[];
  };
}

export interface Handler {
  /** Node listener: `http.createServer(mistri.node)`, Express `app.use(mistri.node)`. Mount it before any body parser. */
  node(req: IncomingMessage, res: ServerResponse, next?: (error?: unknown) => void): void;
  /** Fetch handler: a Next route handler, a TanStack Start server route, Hono's `c.req.raw`. */
  fetch(request: Request, context?: { clientAddress?: string }): Promise<Response>;
  /**
   * A server component's credential for one surface of a headless App: reads the person the request's session cookie
   * says is signed in (a server component has no browser, so give it the cookie: `new Request(url, { headers: await headers() })`
   * in Next) and mints a bearer for them and `surface`, to send as `Authorization: Bearer …` to the App's API. It stands for
   * that person on that surface alone, so a read or command outside it is refused as `X-Mistri-Surface` would refuse it,
   * and the person's grants and row policy are read live; it ends with `ttl` seconds (at most 300, 60 by default), with the
   * session, or with the account. Rejects with a `SurfaceTokenRefused` (`code`: `no_session`, `unknown_surface`, `bad_ttl`)
   * where there is nothing to mint.
   */
  tokenFor(request: { headers: { get(name: string): string | null } }, input: { surface: string; ttl?: number }): Promise<string>;
  /**
   * Trigger a declared job (or machine timer) once on demand and await its completion.
   * Works with `jobsMode: 'auto'` and `jobsMode: 'manual'` when a `jobs` module is configured.
   */
  runJob(
    name: string,
    options?: { tenantId?: string; timeoutMs?: number },
  ): Promise<Readonly<{ state: string; code: string | null; ran?: number; error?: string }>>;
  /**
   * Notify active `/api/live` SSE subscribers of an out-of-band database write (such as external SQL,
   * webhook handlers, or host-app ORM writes). Cleanly no-ops if live sync is disabled or unprovisioned.
   */
  notifyChange(change: LiveChangeNotification | readonly LiveChangeNotification[]): Promise<void>;
  /**
   * Resolve a verified tenant custom domain (from `domainsForm()` or `mistri tenant host`) to its
   * `{ tenantId, host, verified }`, or `null` when unknown, unverified, or not a tenant App.
   */
  resolveCustomDomain(host: string): Promise<Readonly<{ tenantId: string; host: string; verified: boolean }> | null>;
  /** Settles when the Apps, sign-in and pools are loaded. Requests before it wait; past ten seconds they are answered 503 with Retry-After. */
  readonly ready: Promise<void>;
  /** Stops the jobs, drains what is in flight and closes the pools and sign-in stores. Requests after it are answered 503. */
  close(): Promise<void>;
}

/** How long a request waits for startup before it is told to come back, as `/readyz` would say. */
const STARTUP_WAIT_MS = 10_000;

/** The origin as a browser sends it, or a refusal naming what is wrong with it. */
function parseOrigin(value: string): URL {
  let origin: URL;
  try {
    origin = new URL(value);
  } catch {
    throw new Error(
      `createHandler: publicOrigin "${value}" is not a URL; give the origin people's browsers use, like https://example.com.`,
    );
  }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== value.replace(/\/+$/, '')) {
    throw new Error(
      `createHandler: publicOrigin "${value}" must be an origin alone — scheme, host and port, like https://example.com — with no path.`,
    );
  }
  return origin;
}

/**
 * Why a base path cannot be the handler's, or undefined. Its segments are the
 * host's address for mistri, and the server's own first segments
 * (shared/mount.ts SERVER_SEGMENTS) said again inside it make an address that
 * reads as two things: `/assets/mistri` is the host's static files to every CDN
 * and build tool rule that caches `/assets/*` for a year, `/healthz/mistri` is an
 * orchestrator's probe, and `/api` itself, or `/mistri/api`, puts mistri's API
 * at `/api/api/…`. One shape is the host's own and is recommended: `api` first,
 * under a segment of the host's (`/api/mistri`), beside the host's other routes.
 */
function basePathClash(base: string): string | undefined {
  const segments = base.split('/').filter(Boolean);
  const clash = segments.find(
    (segment, at) => SERVER_SEGMENTS.includes(segment) && !(at === 0 && segment === 'api' && segments.length > 1),
  );
  if (clash === undefined) return undefined;
  return (
    `createHandler: basePath "${base}" says "${clash}", one of the paths mistri answers itself (${SERVER_SEGMENTS.join(', ')}), ` +
    'so its addresses would read as two things. Mount it at a path of your own, like /crm, or under your API as /api/mistri.'
  );
}

/** The handler's `embed.origins`, each checked as a config file's host origin is; the public origin is its own already. */
function embedOriginsOf(embed: HandlerOptions['embed'], publicOrigin: URL): string[] {
  if (embed === undefined) return [];
  if (!embed || typeof embed !== 'object' || Object.keys(embed).some((key) => key !== 'origins')) {
    throw new Error('createHandler: embed takes { origins: ["https://app.example.com"] }.');
  }
  if (embed.origins === undefined) return [];
  if (!Array.isArray(embed.origins))
    throw new Error('createHandler: embed.origins is a list of origins, like ["https://app.example.com"].');
  const origins = embed.origins.map((value) => embedOrigin(value, 'createHandler: embed.origins'));
  if (new Set(origins).size !== origins.length) throw new Error('createHandler: embed.origins names the same origin twice.');
  return origins.filter((value) => value !== publicOrigin.origin);
}

/** Validate `hosts` standalone tenant host routing options at handler construction time. */
function hostsOf(hosts: HandlerOptions['hosts']): HandlerOptions['hosts'] | undefined {
  if (hosts === undefined) return undefined;
  if (
    !hosts ||
    typeof hosts !== 'object' ||
    Array.isArray(hosts) ||
    Object.keys(hosts).some((key) => !['domain', 'reserved', 'customDomains', 'mappings'].includes(key))
  ) {
    throw new Error('createHandler: hosts takes { domain?, reserved?, customDomains?, mappings? }.');
  }
  if (hosts.domain !== undefined && (typeof hosts.domain !== 'string' || !hosts.domain.trim())) {
    throw new Error('createHandler: hosts.domain must be a domain name such as "yourapp.com".');
  }
  if (hosts.reserved !== undefined && (!Array.isArray(hosts.reserved) || hosts.reserved.some((label) => typeof label !== 'string'))) {
    throw new Error('createHandler: hosts.reserved must be a list of DNS labels.');
  }
  if (hosts.customDomains !== undefined && typeof hosts.customDomains !== 'boolean') {
    throw new Error('createHandler: hosts.customDomains must be a boolean.');
  }
  if (
    hosts.mappings !== undefined &&
    (!Array.isArray(hosts.mappings) ||
      hosts.mappings.some(
        (entry) =>
          !entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.host !== 'string' || typeof entry.tenant !== 'string',
      ))
  ) {
    throw new Error('createHandler: hosts.mappings must be a list of { host, tenant } objects.');
  }
  return hosts;
}

/**
 * The handler's own settings, read from the environment as the command line
 * reads them, and the options the startup is given. Settings, not process
 * globals (adapters/serverSettings.ts): a host process can mount several
 * handlers, and each keys its limits by its own proxy trust and sizes its
 * own pools.
 */
async function prepare(
  options: HandlerOptions,
  base: string,
  apiBase: string | undefined,
  origin: URL,
  embedOrigins: readonly string[],
  hosts: HandlerOptions['hosts'] | undefined,
): Promise<{ opts: import('@mistriwork/engine/server/cli/args.js').Options; settings: ServerSettings }> {
  const [{ parseArgs, postgresPoolFlags, shutdownTimings }, { parseClientAddressPolicy, parseTrustedProxies }] = await Promise.all([
    import('@mistriwork/engine/server/cli/args.js'),
    import('@mistriwork/engine/server/http/trust.js'),
  ]);
  /* The command line's options, as `mistri --config … --base-path …`
     would read them: the environment's pool and proxy settings apply as they
     would there, and nothing else the environment says about a database. */
  const opts = parseArgs([]);
  if (opts.retired) throw new Error(opts.retired);
  opts.target = '';
  opts.targetFromEnvironment = false;
  opts.config = resolve(typeof options.config === 'string' ? options.config : '');
  opts.basePath = base;
  if (apiBase !== undefined) opts.apiBasePath = apiBase;
  if (options.app !== undefined) opts.apps = [options.app];
  if (options.commands !== undefined) opts.commands = options.commands;
  if (options.policy !== undefined) opts.policy = options.policy;
  if (options.jobs !== undefined) opts.jobs = options.jobs;
  opts.host = origin.hostname.replace(/^\[|\]$/g, '');
  opts.port = Number(origin.port) || (origin.protocol === 'https:' ? 443 : 80);
  opts.portGiven = true;
  opts.open = false;
  // The host's name is the one the Host check accepts; it is never "this machine" (trust.ts clientTrusted).
  opts.allowedHosts = [...new Set([origin.host, ...opts.allowedHosts])];
  opts.embedded = {
    publicURL: origin.origin,
    ...(embedOrigins.length ? { origins: embedOrigins } : {}),
    ...(options.api !== undefined ? { api: options.api } : {}),
    ...(apiBase !== undefined ? { apiBasePath: apiBase } : {}),
    ...(options.jobsMode !== undefined ? { jobsMode: options.jobsMode } : {}),
    ...(hosts !== undefined ? { hosts } : {}),
  };
  const proxies = parseTrustedProxies(opts.trustProxy);
  if (proxies.invalid.length) throw new Error(`MISTRI_TRUST_PROXY: ${proxies.invalid.join(', ')} is not an address or range.`);
  opts.trustedProxies = proxies.ranges;
  const client = parseClientAddressPolicy({ hops: opts.trustProxyHops, cloudflare: opts.trustProxyCloudflare });
  if ('error' in client) throw new Error(client.error);
  const pools = postgresPoolFlags(opts);
  if (typeof pools === 'string') throw new Error(pools);
  const timings = shutdownTimings(opts);
  if (typeof timings === 'string') throw new Error(timings);
  // Read by every module load: refused here with the other settings, not at the first load (moduleLoadTimeout.ts).
  (await import('../app/moduleLoadTimeout.js')).moduleLoadTimeout();
  return {
    opts,
    settings: {
      ...defaultServerSettings(),
      clientAddress: client.policy,
      // The host's own origin: https there means its requests reached it over TLS, as its socket says too (fetchBridge.ts).
      ...(origin.protocol === 'https:' ? { httpsFront: true } : {}),
      ...(pools.readers !== undefined ? { readers: pools.readers } : {}),
      ...(pools.pooler !== undefined ? { pooler: pools.pooler } : {}),
      ...(pools.writers !== undefined ? { writers: pools.writers } : {}),
      ...(pools.lockTimeoutMs !== undefined ? { lockTimeoutMs: pools.lockTimeoutMs } : {}),
      ...(pools.idleSeconds !== undefined ? { idleSeconds: pools.idleSeconds } : {}),
    },
  };
}

/** Startup, inside the handler's settings scope: what it opens takes them. */
async function start(
  opts: import('@mistriwork/engine/server/cli/args.js').Options,
  settings: ServerSettings,
  embedOrigins: readonly string[],
  search?: SearchProvider,
  onPublicCacheInvalidate?: PublicCachePurgeHook,
): Promise<MountedServing> {
  const { Registry } = await import('@mistriwork/engine/server/connections.js');
  const registry = new Registry();
  try {
    if (onPublicCacheInvalidate) {
      const { registerPublicCachePurgeHook } = await import('../http/publicPageCache.js');
      registerPublicCachePurgeHook(registry, onPublicCacheInvalidate);
    }
    /* The config's identity and email sections are registered by serviceConnections. */
    const [{ readStartupConfig }, { loadStartupApps }, { isRowPolicyApp, isTenantApp }] = await Promise.all([
      import('../serviceConnections.js').then(() => import('@mistriwork/engine/server/cli/config.js')),
      import('../cli/apps.js'),
      import('../../shared/appModel.js'),
    ]);
    const config = await readStartupConfig(opts, registry, CONFIG_SECTIONS);
    if (search) {
      const { plugSearch } = await import('../app/searchProvider.js');
      plugSearch(registry, search);
    } else if (config.search) {
      const { plugConfiguredSearch } = await import('../app/searchConfig.js');
      await plugConfiguredSearch(registry, config.search);
    }
    if (opts.noLive) (await import('../live/liveBinding.js')).setLiveSync(false);
    // Settled once the config is read, as the command line settles it (writeLanes.ts).
    settings.writeOrder = 'keyed';
    const apps = await loadStartupApps(opts, registry, config);
    const { loadedApps } = apps;
    if (!loadedApps.length) {
      throw new Error(
        'createHandler serves an App, and this config names none. The standalone database browser is never mounted ' +
          'inside another server: name an App with the config\'s "apps" or the handler\'s app option.',
      );
    }
    if (loadedApps.some((loaded) => isTenantApp(loaded.app))) {
      /* A tenant App's host holds its door to the origins its hosts' issuers list (embed/crossOrigin.ts), and to nothing beside them. */
      if (embedOrigins.length) {
        throw new Error(
          'createHandler: a tenant App takes cross-origin requests from the origins its hosts list in the config file ("kind": "embed"), not from embed.origins.',
        );
      }
      const { startTenantServing } = await import('../cli/tenant.js');
      const served = await startTenantServing(opts, registry, config, apps, false);
      if (!served) throw new Error('The tenant App stopped while it started.');
      return served;
    }
    if (opts.policy !== undefined || loadedApps.some((loaded) => isRowPolicyApp(loaded.app))) {
      if (!opts.policy || opts.apps?.length !== 1 || loadedApps.length !== 1) {
        throw new Error('A row-policy App needs the policy option and exactly one app.');
      }
      const { assertHttpRowPolicyApp } = await import('../policy/appPolicyHttp.js');
      assertHttpRowPolicyApp(loadedApps[0].app, opts.commands !== undefined || loadedApps.some((loaded) => loaded.commands));
    }
    // A bad connection is a startup error, as on the command line, not a broken page.
    if (registry.active) await registry.open(registry.active);
    // An App's declared API validates before anything is served (cli/mistriMain.ts does the same).
    if (loadedApps.some((loaded) => loaded.app.api)) {
      const { loadAppRuntimeResources } = await import('../app/appRuntimeResources.js');
      for (const loaded of loadedApps.filter((candidate) => candidate.app.api)) {
        const scoped = loaded.app.connection;
        const match = registry.list().find((connection) => connection.id === scoped || connection.name === scoped);
        if (scoped && !match) throw new Error('API application entry connection is unavailable.');
        await loadAppRuntimeResources(registry, loaded.app, match?.id ?? registry.active!);
      }
    }
    const { hostCommands } = await import('../cli/commandHost.js');
    const hosted = await hostCommands(opts, registry, loadedApps);
    const { startServing } = await import('../cli/serve.js');
    const served = await startServing(opts, registry, config, apps, hosted, false);
    if (!served) throw new Error('The server stopped while it started.');
    return served;
  } catch (error) {
    // startServing closes what it opened; before it, the registry is still ours.
    await registry.closeAll().catch(() => {});
    await registry.closeServices().catch(() => {});
    throw error;
  }
}

export function createHandler(options: HandlerOptions): Handler {
  if (!options) {
    throw new Error('createHandler: options are required.');
  }
  let configPath: string;
  let tempConfigDir: string | undefined;
  if (typeof options.config === 'string') {
    if (!options.config) throw new Error('createHandler: config names the mistri config file to serve.');
    if (!existsSync(options.config)) throw new Error(`createHandler: no config file at ${resolve(options.config)}.`);
    configPath = resolve(options.config);
  } else if (options.config && typeof options.config === 'object' && !Array.isArray(options.config)) {
    tempConfigDir = mkdtempSync(join(tmpdir(), 'mistri-handler-'));
    configPath = join(tempConfigDir, 'mistri.json');
    writeFileSync(configPath, `${JSON.stringify(options.config, null, 2)}\n`, { mode: 0o600 });
  } else {
    throw new Error('createHandler: config must be a mistri config file path or a config object.');
  }
  const cleanupTempConfig = () => {
    if (!tempConfigDir) return;
    const dir = tempConfigDir;
    tempConfigDir = undefined;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on already-removed temp dirs.
    }
  };
  const resolvedOptions: HandlerOptions = { ...options, config: configPath };
  if (typeof options.basePath !== 'string') {
    cleanupTempConfig();
    throw new Error('createHandler: basePath is where the host serves the handler, like /crm.');
  }
  let base: string;
  let apiBase: string | undefined;
  let origin: URL;
  let embedOrigins: readonly string[];
  let hosts: HandlerOptions['hosts'] | undefined;
  try {
    base = parseBasePath(options.basePath, 'createHandler: basePath');
    const clash = basePathClash(base);
    if (clash) throw new Error(clash);
    if (options.api !== undefined && typeof options.api !== 'boolean') {
      throw new Error('createHandler: api must be a boolean.');
    }
    if (options.apiBasePath !== undefined) {
      if (typeof options.apiBasePath !== 'string') {
        throw new Error('createHandler: apiBasePath must be a path like "/" or "/api-root".');
      }
      apiBase = parseBasePath(options.apiBasePath, 'createHandler: apiBasePath');
    }
    if (options.jobsMode !== undefined && options.jobsMode !== 'auto' && options.jobsMode !== 'manual' && options.jobsMode !== 'disabled') {
      throw new Error('createHandler: jobsMode must be "auto", "manual", or "disabled".');
    }
    const rawPublicOrigin =
      typeof options.publicOrigin === 'function' ? options.publicOrigin() || 'http://127.0.0.1:0' : String(options.publicOrigin ?? '');
    origin = parseOrigin(rawPublicOrigin);
    if (options.jobs !== undefined && (typeof options.jobs !== 'string' || !options.jobs)) {
      throw new Error(
        'createHandler: jobs is the path of a defineJobs module, as --jobs names one; leave it out to run the jobs in a mistri --jobs process of their own.',
      );
    }
    if (options.jobs !== undefined && options.app === undefined) {
      throw new Error('createHandler: jobs run the commands of one App; name it with the app option.');
    }
    embedOrigins = embedOriginsOf(options.embed, origin);
    hosts = hostsOf(options.hosts);
  } catch (error) {
    cleanupTempConfig();
    throw error;
  }

  let served: MountedServing | undefined;
  let failure: Error | undefined;
  let closing: Promise<void> | undefined;
  /* Filled in before startup opens anything; until then a request waits for `ready`, so none reads it unset. */
  let settings: ServerSettings | undefined;
  const ready = prepare(resolvedOptions, base, apiBase, origin, embedOrigins, hosts)
    .then((prepared) => {
      settings = prepared.settings;
      return withServerSettings(prepared.settings, () =>
        start(prepared.opts, prepared.settings, embedOrigins, options.search, options.onPublicCacheInvalidate),
      );
    })
    .then(
      (serving) => {
        served = serving;
      },
      (error: unknown) => {
        cleanupTempConfig();
        failure = error instanceof Error ? error : new Error(String(error));
        throw failure;
      },
    );
  // A host that never awaits `ready` still gets its requests refused with the reason, not an unhandled rejection.
  ready.catch(() => {});

  const under = (path: string) => {
    if (!base || path === base || path.startsWith(`${base}/`)) return true;
    if (options.api === false) return false;
    const effectiveApiBase = served?.apiBasePath ?? apiBase ?? base;
    if (effectiveApiBase !== base) {
      if (effectiveApiBase === '') {
        if (claimsApiNamespace(path)) return true;
      } else if (path === effectiveApiBase || path.startsWith(`${effectiveApiBase}/`)) {
        if (claimsApiNamespace(path.slice(effectiveApiBase.length) || '/')) return true;
      }
    }
    if (
      served?.oauthWellKnown &&
      (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/oauth-protected-resource'))
    ) {
      return true;
    }
    return false;
  };
  const unavailable = (res: ServerResponse, message: string, retry: boolean) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(retry ? { 'retry-after': '5' } : {}),
    });
    res.end(JSON.stringify({ error: message }));
  };
  const dispatch = (req: IncomingMessage, res: ServerResponse) => {
    if (closing) return unavailable(res, 'This App is shutting down.', false);
    if (failure) return unavailable(res, `This App could not start: ${failure.message}`, false);
    // Everything the request runs is this handler's: its proxy trust keys its limits, its pools serve it.
    withServerSettings(settings!, () => served!.server.emit('request', req, res));
  };

  const node: Handler['node'] = (req, res, next) => {
    /* Express takes its mount off `req.url` and keeps the whole of it in
       `originalUrl`. The server takes the base path off itself, so it reads
       the whole address either way: one rule, whatever the host stripped. */
    const original = (req as IncomingMessage & { originalUrl?: unknown }).originalUrl;
    const full = typeof original === 'string' ? original : (req.url ?? '/');
    if (!under(full.split('?')[0])) {
      // Not ours: the host's router has the request back as it gave it.
      if (next) return next();
      res
        .writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        .end(`Not found: mistri is mounted at ${base}.\n`);
      return;
    }
    /* The server reads its own bodies, bounded (http/reply.ts). A body parser
       ahead of it has already drained the stream, and a body read as empty
       would be a quieter and worse failure than saying so. */
    const parsed = (req as IncomingMessage & { _body?: unknown })._body === true;
    if (parsed || (req.readableEnded && req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({
          error:
            'mistri reads its own request bodies, and a body parser (express.json(), bodyParser) read this one first. Mount mistri before it.',
        }),
      );
      return;
    }
    req.url = full;
    if (served || failure || closing) return dispatch(req, res);
    let waited = false;
    const timer = setTimeout(() => {
      waited = true;
      unavailable(res, 'This App is starting. Try again in a moment.', true);
    }, STARTUP_WAIT_MS);
    void ready
      .catch(() => {})
      .then(() => {
        clearTimeout(timer);
        if (!waited) dispatch(req, res);
      });
  };

  return {
    node,
    fetch: (request, context) => {
      const resolvedClientAddress = context?.clientAddress?.trim() || options.fetchClientAddress?.(request)?.trim();
      const effectiveContext = resolvedClientAddress ? { ...context, clientAddress: resolvedClientAddress } : context;
      // Without the visitor's address the bridge names one peer for everyone (fetchBridge.ts), so they share one budget.
      if (!effectiveContext?.clientAddress?.trim()) warnOnce('shared-rate-limit', SHARED_RATE_LIMIT_WARNING);
      return bridgeFetch(request, node, effectiveContext);
    },
    async tokenFor(request, input) {
      await ready;
      const minter = served
        ?.apps?.()
        .find((host) => host.auth?.surfaceTokens && host.app.app.surfaces && Object.hasOwn(host.app.app.surfaces, input?.surface))
        ?.auth?.surfaceTokens;
      if (!minter) {
        throw new SurfaceTokenRefused(
          'unknown_surface',
          `tokenFor: no signed-in App served here has a surface "${String(input?.surface)}" (a tenant App is not minted for here).`,
        );
      }
      return minter.mint(request, input);
    },
    async runJob(name, runOptions) {
      if (closing) throw new Error('This App is shutting down.');
      await ready;
      if (!served?.runJob) {
        throw new Error(`This handler runs no jobs: configure the jobs option to run "${name}".`);
      }
      return withServerSettings(settings!, () => served!.runJob!(name, runOptions));
    },
    async notifyChange(change) {
      const list = (Array.isArray(change) ? change : [change]).map((item) => validateLiveNotification(item));
      if (!list.length) return;
      await ready;
      if (closing || !served?.notifyChange) return;
      return withServerSettings(settings!, () => served!.notifyChange!(list));
    },
    async resolveCustomDomain(host) {
      if (closing) return null;
      await ready;
      if (closing || !served?.resolveCustomDomain) return null;
      return withServerSettings(settings!, () => served!.resolveCustomDomain!(host));
    },
    ready,
    close() {
      if (!closing) {
        closing = ready
          .catch(() => {})
          .then(() => (served && settings ? withServerSettings(settings, () => served!.close()) : undefined))
          .finally(() => cleanupTempConfig());
      }
      return closing;
    },
  };
}
