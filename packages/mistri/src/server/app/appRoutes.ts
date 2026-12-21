/**
 * Custom per-App server routes and webhooks (`routes/<path>.route.{ts,mjs,js}` beside `app.ts`):
 *   - `defineRoute({ methods, auth, reads?, commands?, middleware?, cache?, timeout?, handle })`
 *   - `defineWebhook({ verify, reads?, commands?, timeout?, handle })`
 *
 * File-based routing inside `<appDir>/routes/`:
 *   - `routes/feed.xml.route.ts`            -> `/<appId>/feed.xml`
 *   - `routes/posts/[slug].route.ts`        -> `/<appId>/posts/:slug`
 *   - `routes/files/[...path].route.ts`     -> `/<appId>/files/*`
 *   - `routes/webhooks/stripe.route.ts`     -> `/<appId>/webhooks/stripe`
 *
 * Security invariants:
 *   - `defineRoute` ALWAYS enforces Mistri's Origin/Host checks on mutating methods and explicit `auth`.
 *   - `defineWebhook` is the sole opt-in for external server-to-server `POST` webhooks: strictly anonymous
 *     (session cookies stripped at `gate.ts`), requires an explicit `verify` strategy (built-in timing-safe
 *     HMAC or custom verifier), runs on raw body bytes, and is explicitly attested in `authority.lock`.
 *   - `db` is read-only and restricted to declared `reads` (schema-typed when `source` is provided).
 *   - Writes go through declared `commands` via `run(name, input)` (transactional, audited, auto-invalidating ISR).
 */
import { appFiles } from './appFiles.js';
import { join } from 'node:path';
import { parseDuration } from '@mistriwork/engine/shared/duration.js';
import { RESERVED_PATHS } from '../../shared/appAddress.js';
import { isRowPolicyApp, isTenantApp, type AppDef } from '../../shared/appModel.js';
import { parsePublicCache, type AppPublicCache, type AppPublicCacheInput } from '../../shared/appPublicCache.js';
import type { RedirectStatus } from '../../shared/appRedirects.js';
import type { CommandTables, SourceTables } from '../commands/commandDb.js';
import { isAppMiddleware, type AppMiddleware } from './appMiddleware.js';

export type AppRouteMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export type AppRouteAuth = 'public' | 'signedIn' | { readonly roles: readonly string[] };

export interface AppRouteActor {
  readonly account?: string;
  readonly roles: readonly string[];
  readonly signedIn: boolean;
}

/** Built-in timing-safe HMAC verification for `defineWebhook({ verify })`. */
export interface WebhookHmacVerify {
  readonly hmac: 'sha256' | 'sha512';
  /** Incoming signature header name (case-insensitive, e.g. `'x-hub-signature-256'`). */
  readonly header: string;
  /** Name of the environment variable holding the shared webhook secret (e.g. `'STRIPE_WEBHOOK_SECRET'`). */
  readonly secret: string;
  /** Optional prefix stripped from the header value before comparison (e.g. `'sha256='`). */
  readonly prefix?: string;
  /** Digest encoding (`'hex'` default or `'base64'`). */
  readonly encoding?: 'hex' | 'base64';
}

export interface WebhookVerifyContext {
  readonly req: Request;
  readonly rawBody: string;
  readonly rawBytes: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export type WebhookVerify = WebhookHmacVerify | ((ctx: WebhookVerifyContext) => boolean | Promise<boolean>);

/** Ergonomic response builders handed to route handlers alongside raw Web `Response`. */
export interface RouteResponseHelpers {
  json(data: unknown, init?: ResponseInit | number): Response;
  text(body: string, init?: ResponseInit | number): Response;
  html(body: string, init?: ResponseInit | number): Response;
  xml(body: string, init?: ResponseInit | number): Response;
  sse(
    stream: ReadableStream<Uint8Array> | AsyncIterable<string | { event?: string; data: unknown; id?: string }>,
    init?: ResponseInit,
  ): Response;
  redirect(to: string, status?: RedirectStatus): Response;
  notFound(message?: string): Response;
}

export interface AppRouteContext<Src = string, R extends string = string> extends RouteResponseHelpers {
  /** Incoming request as a Web standard Fetch `Request`. */
  readonly req: Request;
  /** Dynamic path parameters captured from `[param]` and `[...rest]` segments. */
  readonly params: Readonly<Record<string, string>>;
  /** Parsed query string parameters. */
  readonly query: URLSearchParams;
  /** Read-only database handles for the route's declared `reads`, scoped to the caller's grants. */
  readonly db: CommandTables<SourceTables<Src, string>, R, never>;
  /** Authenticated caller identity (or anonymous visitor for `auth: 'public'`). */
  readonly actor: AppRouteActor;
  /** Resolved tenant identifier on a Tenant App's public route (absent on single-tenant Apps). */
  readonly tenantId?: string;
  /** Execute one of the route's declared `commands` transactionally with Mistri audit & ISR invalidation. */
  readonly run: (
    command: string,
    input?: Record<string, unknown>,
    options?: {
      readonly key?: Readonly<Record<string, string | number>>;
      readonly expectedVersion?: number;
      readonly idempotencyKey?: string;
    },
  ) => Promise<unknown>;
  /** Purge cached public HTML pages matching any of the given ISR tags (`definePage({ cache: { tags } })`). */
  readonly invalidateTags: (tags: readonly string[]) => Promise<void>;
  /** Resolve the signed-in caller's delegated OIDC bearer token (or `undefined` when anonymous or unavailable). */
  readonly userToken: (provider?: string) => Promise<string | undefined>;
  /** Aborted when the client disconnects or the route's timeout expires. */
  readonly signal: AbortSignal;
}

export interface AppWebhookContext<Src = string, R extends string = string> {
  /** Incoming request as a Web standard Fetch `Request`. */
  readonly req: Request;
  /** Raw UTF-8 request body string (already verified by `verify`). */
  readonly rawBody: string;
  /** Raw request body bytes (already verified by `verify`). */
  readonly rawBytes: Uint8Array;
  /** Parse the verified raw body as JSON. */
  bodyJson<T = unknown>(): T;
  /** Dynamic path parameters captured from `[param]` and `[...rest]` segments. */
  readonly params: Readonly<Record<string, string>>;
  /** Parsed query string parameters. */
  readonly query: URLSearchParams;
  /** Read-only database handles for the webhook's declared `reads`. */
  readonly db: CommandTables<SourceTables<Src, string>, R, never>;
  /** Execute one of the webhook's declared `commands` transactionally with webhook audit attribution & ISR invalidation. */
  readonly run: (
    command: string,
    input?: Record<string, unknown>,
    options?: {
      readonly key?: Readonly<Record<string, string | number>>;
      readonly expectedVersion?: number;
      readonly idempotencyKey?: string;
    },
  ) => Promise<unknown>;
  /** Purge cached public HTML pages matching any of the given ISR tags. */
  readonly invalidateTags: (tags: readonly string[]) => Promise<void>;
  /** Aborted when the client disconnects or the webhook's timeout expires. */
  readonly signal: AbortSignal;
  /** Ergonomic JSON / text response builders (or return a plain object directly). */
  json(data: unknown, init?: ResponseInit | number): Response;
  text(body: string, init?: ResponseInit | number): Response;
}

export type RouteReturn = Response | string | Uint8Array | Record<string, unknown> | readonly unknown[] | void;

export interface AppRoute {
  readonly kind: 'route' | 'webhook';
  readonly methods: readonly AppRouteMethod[];
  readonly auth: AppRouteAuth;
  readonly role?: string;
  readonly reads: readonly string[];
  readonly commands: readonly string[];
  readonly middleware?: readonly AppMiddleware[];
  readonly cache?: AppPublicCache;
  readonly verify?: WebhookVerify;
  readonly timeout: number;
  readonly handle: (ctx: never) => RouteReturn | Promise<RouteReturn>;
}

interface RouteSegment {
  readonly kind: 'static' | 'param' | 'catchall';
  readonly value: string;
}

export interface LoadedAppRoute {
  /** File path relative to the App directory (`routes/feed.xml.route.ts`). */
  readonly file: string;
  /** Canonical in-App pattern (`/feed.xml`, `/posts/[slug]`, `/files/[...path]`). */
  readonly pattern: string;
  readonly segments: readonly RouteSegment[];
  readonly route: AppRoute;
}

const ROUTE_METHODS = new Set<AppRouteMethod>(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const ROUTE_KEYS = new Set(['methods', 'auth', 'source', 'reads', 'commands', 'middleware', 'cache', 'timeout', 'handle']);
const WEBHOOK_KEYS = new Set(['verify', 'role', 'source', 'reads', 'commands', 'timeout', 'handle']);
const ROUTE_FILE = /^(.+)\.route\.(ts|mts|mjs|js)$/;
const STATIC_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const PARAM_SEGMENT = /^\[([A-Za-z_][A-Za-z0-9_]*)\]$/;
const CATCHALL_SEGMENT = /^\[\.\.\.([A-Za-z_][A-Za-z0-9_]*)\]$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const ROUTE_TIMEOUT_DEFAULT = 10_000;
const ROUTE_TIMEOUT_MOST = 30_000;
const ROUTE_BRAND = Symbol.for('mistri.route');

function parseNameList(raw: unknown, owner: string, key: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    throw new TypeError(`${owner} "${key}" must be an array of non-empty names.`);
  }
  return [...new Set(raw.map((item) => item.trim()))];
}

function parseTimeout(raw: unknown, owner: string): number {
  if (raw === undefined) return ROUTE_TIMEOUT_DEFAULT;
  const parsed = typeof raw === 'number' ? raw : parseDuration(raw);
  if (parsed === undefined || !Number.isFinite(parsed) || parsed < 100 || parsed > ROUTE_TIMEOUT_MOST) {
    throw new TypeError(`${owner} "timeout" must be between 100ms and ${ROUTE_TIMEOUT_MOST}ms.`);
  }
  return Math.floor(parsed);
}

/**
 * Define a custom server route (`routes/<path>.route.ts`).
 */
export function defineRoute<Src = string, const R extends string = string>(definition: {
  readonly methods: readonly AppRouteMethod[];
  readonly auth: AppRouteAuth;
  readonly source?: Src;
  readonly reads?: readonly R[];
  readonly commands?: readonly string[];
  readonly middleware?: readonly AppMiddleware[];
  readonly cache?: AppPublicCacheInput;
  readonly timeout?: string | number;
  readonly handle: (ctx: AppRouteContext<Src, R>) => RouteReturn | Promise<RouteReturn>;
}): AppRoute {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError('defineRoute takes an object: defineRoute({ methods, auth, handle }).');
  }
  for (const key of Object.keys(definition)) {
    if (!ROUTE_KEYS.has(key)) {
      throw new TypeError(
        `defineRoute has no "${key}". It takes methods, auth, source, reads, commands, middleware, cache, timeout and handle.`,
      );
    }
  }
  if (!Array.isArray(definition.methods) || !definition.methods.length) {
    throw new TypeError('defineRoute requires a non-empty "methods" list (e.g. ["GET"]).');
  }
  const methods: AppRouteMethod[] = [];
  for (const method of definition.methods) {
    if (typeof method !== 'string' || !ROUTE_METHODS.has(method as AppRouteMethod)) {
      throw new TypeError(`defineRoute method ${JSON.stringify(method)} is not supported.`);
    }
    if (!methods.includes(method as AppRouteMethod)) methods.push(method as AppRouteMethod);
  }
  let auth: AppRouteAuth;
  if (definition.auth === 'public' || definition.auth === 'signedIn') {
    auth = definition.auth;
  } else if (
    definition.auth &&
    typeof definition.auth === 'object' &&
    !Array.isArray(definition.auth) &&
    Array.isArray(definition.auth.roles) &&
    definition.auth.roles.length > 0 &&
    definition.auth.roles.every((r) => typeof r === 'string' && r.trim().length > 0)
  ) {
    auth = Object.freeze({ roles: Object.freeze([...new Set(definition.auth.roles.map((r) => r.trim()))]) });
  } else {
    throw new TypeError('defineRoute requires auth: "public" | "signedIn" | { roles: ["..."] }.');
  }
  const reads = parseNameList(definition.reads, 'defineRoute', 'reads');
  const commands = parseNameList(definition.commands, 'defineRoute', 'commands');
  let middleware: readonly AppMiddleware[] | undefined;
  if (definition.middleware !== undefined) {
    if (!Array.isArray(definition.middleware) || !definition.middleware.every(isAppMiddleware)) {
      throw new TypeError('defineRoute "middleware" must be an array of defineMiddleware(...) handlers.');
    }
    if (definition.middleware.length) middleware = Object.freeze([...definition.middleware]);
  }
  const cache = definition.cache === undefined ? undefined : parsePublicCache(definition.cache, 'defineRoute');
  if (cache && auth !== 'public') {
    throw new TypeError('defineRoute "cache" is only allowed when auth is \'public\'.');
  }
  const timeout = parseTimeout(definition.timeout, 'defineRoute');
  if (typeof definition.handle !== 'function') {
    throw new TypeError('defineRoute requires a "handle" function.');
  }
  const route: AppRoute = {
    kind: 'route',
    methods: Object.freeze(methods),
    auth,
    reads: Object.freeze(reads),
    commands: Object.freeze(commands),
    ...(middleware ? { middleware } : {}),
    ...(cache ? { cache } : {}),
    timeout,
    handle: definition.handle as AppRoute['handle'],
  };
  Object.defineProperty(route, ROUTE_BRAND, { value: true });
  return Object.freeze(route);
}

/**
 * Define an external server-to-server webhook endpoint (`routes/webhooks/<name>.route.ts`).
 * Strictly anonymous (session cookies stripped), skips browser `Origin`/JSON checks,
 * requires explicit signature verification (`verify`), and attests cleanly in `authority.lock`.
 */
export function defineWebhook<Src = string, const R extends string = string>(definition: {
  readonly verify: WebhookVerify;
  /** Optional service role (`service: true` in `auth.roles`) this webhook runs under (required when an App declares multiple service roles). */
  readonly role?: string;
  readonly source?: Src;
  readonly reads?: readonly R[];
  readonly commands?: readonly string[];
  readonly timeout?: string | number;
  readonly handle: (ctx: AppWebhookContext<Src, R>) => RouteReturn | Promise<RouteReturn>;
}): AppRoute {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError('defineWebhook takes an object: defineWebhook({ verify, handle }).');
  }
  for (const key of Object.keys(definition)) {
    if (!WEBHOOK_KEYS.has(key)) {
      throw new TypeError(`defineWebhook has no "${key}". It takes verify, role, source, reads, commands, timeout and handle.`);
    }
  }
  let verify: WebhookVerify;
  if (typeof definition.verify === 'function') {
    verify = definition.verify;
  } else if (definition.verify && typeof definition.verify === 'object' && !Array.isArray(definition.verify)) {
    const v = definition.verify as unknown as Record<string, unknown>;
    if (v.hmac !== 'sha256' && v.hmac !== 'sha512') {
      throw new TypeError('defineWebhook verify.hmac must be "sha256" or "sha512".');
    }
    if (typeof v.header !== 'string' || !v.header.trim()) {
      throw new TypeError('defineWebhook verify.header must be a non-empty HTTP header name.');
    }
    if (typeof v.secret !== 'string' || !ENV_NAME.test(v.secret)) {
      throw new TypeError('defineWebhook verify.secret must be an environment variable name (e.g. "STRIPE_WEBHOOK_SECRET").');
    }
    if (v.prefix !== undefined && typeof v.prefix !== 'string') {
      throw new TypeError('defineWebhook verify.prefix must be a string.');
    }
    if (v.encoding !== undefined && v.encoding !== 'hex' && v.encoding !== 'base64') {
      throw new TypeError('defineWebhook verify.encoding must be "hex" or "base64".');
    }
    verify = Object.freeze({
      hmac: v.hmac,
      header: v.header.trim().toLowerCase(),
      secret: v.secret,
      ...(v.prefix !== undefined ? { prefix: v.prefix } : {}),
      ...(v.encoding !== undefined ? { encoding: v.encoding } : {}),
    });
  } else {
    throw new TypeError(
      'defineWebhook requires "verify": either { hmac: "sha256" | "sha512", header, secret } or a verification function.',
    );
  }
  let role: string | undefined;
  if (definition.role !== undefined) {
    if (typeof definition.role !== 'string' || !definition.role.trim()) {
      throw new TypeError('defineWebhook "role" must be a non-empty role name.');
    }
    role = definition.role.trim();
  }
  const reads = parseNameList(definition.reads, 'defineWebhook', 'reads');
  const commands = parseNameList(definition.commands, 'defineWebhook', 'commands');
  const timeout = parseTimeout(definition.timeout, 'defineWebhook');
  if (typeof definition.handle !== 'function') {
    throw new TypeError('defineWebhook requires a "handle" function.');
  }
  const route: AppRoute = {
    kind: 'webhook',
    methods: Object.freeze(['POST'] as const),
    auth: 'public',
    ...(role ? { role } : {}),
    reads: Object.freeze(reads),
    commands: Object.freeze(commands),
    verify,
    timeout,
    handle: definition.handle as AppRoute['handle'],
  };
  Object.defineProperty(route, ROUTE_BRAND, { value: true });
  return Object.freeze(route);
}

/** Discover custom route files under `<appDir>/routes/` matching `*.route.{ts,mts,mjs,js}`. */
export async function routeFiles(dir: string): Promise<string[]> {
  return (await appFiles(dir, 'routes')).filter((file) => ROUTE_FILE.test(file));
}

function parseRoutePath(file: string): { pattern: string; segments: RouteSegment[] } {
  const match = ROUTE_FILE.exec(file);
  if (!match) throw new Error(`[route-file] routes/${file} is not a *.route.ts file.`);
  const rawParts = match[1]!.split('/').filter(Boolean);
  if (!rawParts.length || (rawParts.length === 1 && rawParts[0] === 'index')) {
    throw new Error(`[route-file] routes/${file} cannot shadow the App root "/". Name the route (e.g. routes/feed.xml.route.ts).`);
  }
  const first = rawParts[0]!;
  if (first === 'api' || RESERVED_PATHS.includes(first)) {
    throw new Error(
      `[route-file] routes/${file}: "/${first}" is reserved by Mistri (api, ${RESERVED_PATHS.join(', ')}). Choose another route path.`,
    );
  }
  const segments: RouteSegment[] = [];
  const seenParams = new Set<string>();
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i]!;
    const catchall = CATCHALL_SEGMENT.exec(part);
    if (catchall) {
      if (i !== rawParts.length - 1) {
        throw new Error(`[route-file] routes/${file}: catch-all segment "${part}" must be the last segment.`);
      }
      if (seenParams.has(catchall[1]!)) {
        throw new Error(`[route-file] routes/${file}: duplicate parameter "${catchall[1]}".`);
      }
      seenParams.add(catchall[1]!);
      segments.push({ kind: 'catchall', value: catchall[1]! });
      continue;
    }
    const param = PARAM_SEGMENT.exec(part);
    if (param) {
      if (seenParams.has(param[1]!)) {
        throw new Error(`[route-file] routes/${file}: duplicate parameter "${param[1]}".`);
      }
      seenParams.add(param[1]!);
      segments.push({ kind: 'param', value: param[1]! });
      continue;
    }
    if (!STATIC_SEGMENT.test(part)) {
      throw new Error(`[route-file] routes/${file}: segment "${part}" must be literal URL characters, [param], or [...rest].`);
    }
    segments.push({ kind: 'static', value: part });
  }
  const pattern = `/${segments
    .map((s) => (s.kind === 'static' ? s.value : s.kind === 'param' ? `[${s.value}]` : `[...${s.value}]`))
    .join('/')}`;
  return { pattern, segments };
}

function segmentRank(seg: RouteSegment): number {
  return seg.kind === 'static' ? 0 : seg.kind === 'param' ? 1 : 2;
}

/** Deterministic specificity sort: static > [param] > [...catchall], then lexicographical. */
function compareRoutes(a: LoadedAppRoute, b: LoadedAppRoute): number {
  const len = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < len; i++) {
    const diff = segmentRank(a.segments[i]!) - segmentRank(b.segments[i]!);
    if (diff !== 0) return diff;
    if (a.segments[i]!.kind === 'static' && a.segments[i]!.value !== b.segments[i]!.value) {
      return a.segments[i]!.value < b.segments[i]!.value ? -1 : 1;
    }
  }
  if (a.segments.length !== b.segments.length) return b.segments.length - a.segments.length;
  return a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0;
}

/** Load every discovered `routes/*.route.{ts,js}` module beside an App. */
export async function loadAppRoutes(
  dir: string,
  files: readonly string[],
  importer: (href: string) => Promise<Record<string, unknown>>,
): Promise<LoadedAppRoute[]> {
  if (!files.length) return [];
  const loaded: LoadedAppRoute[] = [];
  const seenPatterns = new Map<string, string>();
  for (const rel of files) {
    const { pattern, segments } = parseRoutePath(rel);
    const fullPath = join(dir, 'routes', rel);
    const existing = seenPatterns.get(pattern);
    if (existing) {
      throw new Error(`[route-file] routes/${rel} and ${existing} both serve "${pattern}".`);
    }
    seenPatterns.set(pattern, `routes/${rel}`);
    const mod = await importer(fullPath);
    const candidate = mod.default as Record<PropertyKey, unknown> | undefined;
    if (!candidate || typeof candidate !== 'object' || candidate[ROUTE_BRAND] !== true) {
      throw new Error(
        `[route-file] routes/${rel} has no default export made by defineRoute or defineWebhook: export default defineRoute({ … }).`,
      );
    }
    loaded.push({
      file: `routes/${rel}`,
      pattern,
      segments,
      route: candidate as unknown as AppRoute,
    });
  }
  loaded.sort(compareRoutes);
  return loaded;
}

/** Validate loaded routes against the App's views, resources, roles, commands, and `auth.public` grants. */
export function validateAppRoutes(routes: readonly LoadedAppRoute[], app: AppDef, where: string, commandNames?: ReadonlySet<string>): void {
  if (!routes.length) return;
  if (isTenantApp(app)) {
    for (const entry of routes) {
      const r = entry.route;
      const safeOnly = r.methods.every((method) => method === 'GET' || method === 'HEAD');
      if (r.kind !== 'route' || r.auth !== 'public' || !safeOnly || r.commands.length > 0 || (r.middleware?.length ?? 0) > 0) {
        throw new Error(
          `[route-file] ${where}: ${entry.file}: tenant Apps only support read-only public routes (auth: "public", GET/HEAD, no commands or middleware) in routes/*.route.ts; use defineInbound in jobs.ts for signed webhooks.`,
        );
      }
    }
  }
  if (isRowPolicyApp(app)) {
    throw new Error(`[route-file] ${where}: custom routes and webhooks (routes/*.route.ts) are not supported on row-policy Apps.`);
  }
  const viewKeys = new Set(Object.keys(app.views));
  const resources = new Set(Object.keys(app.resources ?? {}));
  const publicReads = new Set(app.auth?.public?.read ?? []);
  const declaredRoles = new Set(Object.keys(app.auth?.roles ?? {}));

  for (const entry of routes) {
    const at = `${where}: ${entry.file}`;
    const label = entry.route.kind === 'webhook' ? 'webhook' : 'custom route';
    const first = entry.segments[0];
    if (entry.segments.length === 1 && first?.kind === 'static' && viewKeys.has(first.value)) {
      throw new Error(
        `[route-clash] ${at}: "${entry.pattern}" clashes with existing view "${first.value}". Rename the route file or view.`,
      );
    }
    for (const table of entry.route.reads) {
      if (!resources.has(table)) {
        throw new Error(`[route-reads] ${at}: ${label} reads unknown resource "${table}".`);
      }
      if (entry.route.kind === 'route' && entry.route.auth === 'public' && app.auth && !publicReads.has(table)) {
        throw new Error(
          `[route-reads] ${at}: public route reads "${table}", which is not in auth.public.read. Add "${table}" to auth.public.read or require sign-in.`,
        );
      }
    }
    if (typeof entry.route.auth === 'object') {
      for (const role of entry.route.auth.roles) {
        if (!declaredRoles.has(role)) {
          throw new Error(`[route-auth] ${at}: route names unknown role "${role}".`);
        }
      }
    }
    if (entry.route.kind === 'webhook' && entry.route.role !== undefined) {
      const grant = Object.hasOwn(app.auth?.roles ?? {}, entry.route.role) ? app.auth!.roles![entry.route.role] : undefined;
      if (!grant || grant.service !== true) {
        throw new Error(`[route-auth] ${at}: webhook role "${entry.route.role}" must name a service role (service: true) in auth.roles.`);
      }
    }
    if (commandNames && entry.route.commands.length) {
      for (const command of entry.route.commands) {
        if (!commandNames.has(command)) {
          throw new Error(`[route-commands] ${at}: ${label} names unknown command "${command}".`);
        }
      }
    }
  }
}

/** Reload bundled custom routes written by `mistri build` (`server/routes.json` + `server/route-N.mjs`). */
export async function loadBuiltAppRoutes(
  dir: string,
  indexText: string,
  importer: (file: string) => Promise<Record<string, unknown>>,
): Promise<LoadedAppRoute[]> {
  const entries = JSON.parse(indexText) as Array<{
    file: string;
    pattern: string;
    segments: readonly RouteSegment[];
    module: string;
  }>;
  const loaded: LoadedAppRoute[] = [];
  for (const item of entries) {
    const mod = await importer(join(dir, item.module));
    const candidate = mod.default as Record<PropertyKey, unknown> | undefined;
    if (!candidate || typeof candidate !== 'object' || candidate[ROUTE_BRAND] !== true) {
      throw new Error(`[route-file] built ${item.file} has no default export made by defineRoute or defineWebhook.`);
    }
    loaded.push({
      file: item.file,
      pattern: item.pattern,
      segments: item.segments,
      route: candidate as unknown as AppRoute,
    });
  }
  loaded.sort(compareRoutes);
  return loaded;
}

/** Match decoded in-App path segments (after `/<appId>/`) against sorted loaded routes. */
export function matchAppRoute(
  routes: readonly LoadedAppRoute[],
  segments: readonly string[],
): { route: LoadedAppRoute; params: Record<string, string> } | undefined {
  if (!segments.length) return undefined;
  for (const entry of routes) {
    const params: Record<string, string> = {};
    const spec = entry.segments;
    const last = spec[spec.length - 1];
    const hasCatchall = last?.kind === 'catchall';
    if (hasCatchall) {
      if (segments.length < spec.length) continue;
    } else if (segments.length !== spec.length) {
      continue;
    }
    let ok = true;
    for (let i = 0; i < spec.length; i++) {
      const s = spec[i]!;
      if (s.kind === 'catchall') {
        params[s.value] = segments.slice(i).join('/');
        break;
      }
      if (s.kind === 'param') {
        params[s.value] = segments[i]!;
        continue;
      }
      if (s.value !== segments[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route: entry, params };
  }
  return undefined;
}

/** Deterministic authority facts for `authority.lock` attestation. */
export function routeAuthorityFacts(routes: readonly LoadedAppRoute[] | undefined): string[] {
  if (!routes?.length) return [];
  return [...routes]
    .sort((a, b) => a.pattern.localeCompare(b.pattern))
    .map((entry) => {
      const r = entry.route;
      if (r.kind === 'webhook') {
        const verifyTag =
          typeof r.verify === 'function' ? 'verify:custom' : `verify:hmac-${r.verify!.hmac}(${r.verify!.header},${r.verify!.secret})`;
        const role = r.role ? `, role:${r.role}` : '';
        const cmds = r.commands.length ? `, commands:${r.commands.join(',')}` : '';
        const reads = r.reads.length ? `, reads:${r.reads.join(',')}` : '';
        return `webhook ${entry.pattern} (POST, ${verifyTag}${role}${reads}${cmds})`;
      }
      const auth = r.auth === 'public' ? 'public' : r.auth === 'signedIn' ? 'signedIn' : `roles:${r.auth.roles.join(',')}`;
      const reads = r.reads.length ? `, reads:${r.reads.join(',')}` : '';
      const cmds = r.commands.length ? `, commands:${r.commands.join(',')}` : '';
      return `route ${entry.pattern} (${r.methods.join('|')}, ${auth}${reads}${cmds})`;
    });
}
