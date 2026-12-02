/**
 * Custom App routes (`routes/<path>.route.{ts,js}`): server-side HTTP endpoints authored with
 * `defineRoute({ methods, auth, reads?, cache?, timeout?, handle })` from `@mistriwork/mistri/commands`.
 *
 * Designed for RSS/Atom feeds, sitemaps, webhook receivers, SSE / AI token streams, OG image
 * endpoints, and on-demand ISR tag revalidation (`invalidateTags`) without breaking Mistri's
 * invariants:
 *   - Every route explicitly declares `auth: 'public' | 'signedIn' | { roles: [...] }`.
 *   - Every route sits behind Mistri's `door` (host, origin, auth/session, row policy).
 *   - Optional `reads` provides a scoped, read-only `db` handle governed by the caller's grants
 *     (`auth.public` for public routes, role grants + field projection for signed-in routes).
 *   - File paths map deterministically to in-App paths with `[param]` and `[...rest]` segments,
 *     refusing collisions with `/api/*`, reserved platform prefixes, and declared views/pages.
 */
import { readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { parseDuration } from '@mistriwork/engine/shared/duration.js';
import { RESERVED_PATHS } from '../../shared/appAddress.js';
import type { AppDef } from '../../shared/appModel.js';
import { parsePublicCache, type AppPublicCache } from '../../shared/appPublicCache.js';
import type { ReadTable, UntypedRow } from '../commands/commandDb.js';

export type AppRouteMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export type AppRouteAuth = 'public' | 'signedIn' | { readonly roles: readonly string[] };

export interface AppRouteActor {
  readonly account?: string;
  readonly roles: readonly string[];
  readonly signedIn: boolean;
}

export interface AppRouteContext {
  /** Incoming request as a Web standard Fetch `Request`. */
  readonly req: Request;
  /** Dynamic path parameters captured from `[param]` and `[...rest]` segments. */
  readonly params: Readonly<Record<string, string>>;
  /** Parsed query string parameters. */
  readonly query: URLSearchParams;
  /** Read-only database handles for the route's declared `reads`, scoped to the caller's grants. */
  readonly db: Readonly<Record<string, ReadTable<UntypedRow>>>;
  /** Authenticated caller identity (or anonymous visitor for `auth: 'public'`). */
  readonly actor: AppRouteActor;
  /** Purge cached public HTML pages matching any of the given ISR tags (`definePage({ cache: { tags } })`). */
  readonly invalidateTags: (tags: readonly string[]) => Promise<void>;
  /** Aborted when the client disconnects or the route's timeout expires. */
  readonly signal: AbortSignal;
}

export interface AppRoute {
  readonly methods: readonly AppRouteMethod[];
  readonly auth: AppRouteAuth;
  readonly reads: readonly string[];
  readonly cache?: AppPublicCache;
  /** Set `false` on `auth: 'public'` routes to accept external server-to-server webhooks without browser `Origin`/JSON checks (attested in `authority.lock`; cookies are ignored). */
  readonly originCheck?: false;
  readonly timeout: number;
  readonly handle: (ctx: AppRouteContext) => Response | Promise<Response>;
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
const ROUTE_KEYS = new Set(['methods', 'auth', 'reads', 'cache', 'originCheck', 'timeout', 'handle']);
const ROUTE_FILE = /^(.+)\.route\.(ts|mts|mjs|js)$/;
const STATIC_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const PARAM_SEGMENT = /^\[([A-Za-z_][A-Za-z0-9_]*)\]$/;
const CATCHALL_SEGMENT = /^\[\.\.\.([A-Za-z_][A-Za-z0-9_]*)\]$/;
const ROUTE_TIMEOUT_DEFAULT = 10_000;
const ROUTE_TIMEOUT_MOST = 30_000;
const ROUTE_BRAND = Symbol.for('mistri.route');

/**
 * Define a custom server route (`routes/<path>.route.ts`). @preview
 */
export function defineRoute(definition: {
  readonly methods: readonly AppRouteMethod[];
  readonly auth: AppRouteAuth;
  readonly reads?: readonly string[];
  readonly cache?: AppPublicCache;
  readonly originCheck?: boolean;
  readonly timeout?: string | number;
  readonly handle: (ctx: AppRouteContext) => Response | Promise<Response>;
}): AppRoute {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError('defineRoute takes an object: defineRoute({ methods, auth, handle }).');
  }
  for (const key of Object.keys(definition)) {
    if (!ROUTE_KEYS.has(key)) {
      throw new TypeError(`defineRoute has no "${key}". It takes methods, auth, reads, cache, originCheck, timeout and handle.`);
    }
  }
  if (!Array.isArray(definition.methods) || !definition.methods.length) {
    throw new TypeError('defineRoute requires a non-empty "methods" array (e.g. [\'GET\']).');
  }
  const methods: AppRouteMethod[] = [];
  for (const m of definition.methods) {
    const upper = typeof m === 'string' ? (m.toUpperCase() as AppRouteMethod) : ('' as AppRouteMethod);
    if (!ROUTE_METHODS.has(upper)) {
      throw new TypeError(`defineRoute method "${String(m)}" is not valid (use GET, HEAD, POST, PUT, PATCH, DELETE, or OPTIONS).`);
    }
    if (!methods.includes(upper)) methods.push(upper);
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
    auth = Object.freeze({ roles: Object.freeze([...new Set(definition.auth.roles)]) });
  } else {
    throw new TypeError("defineRoute requires \"auth\": 'public', 'signedIn', or { roles: ['...'] }.");
  }
  const reads: string[] = [];
  if (definition.reads !== undefined) {
    if (!Array.isArray(definition.reads) || !definition.reads.every((r) => typeof r === 'string' && r.trim().length > 0)) {
      throw new TypeError('defineRoute "reads" must be an array of resource names.');
    }
    for (const r of definition.reads) if (!reads.includes(r)) reads.push(r);
  }
  const cache = definition.cache === undefined ? undefined : parsePublicCache(definition.cache, 'defineRoute.cache');
  if (cache && auth !== 'public') {
    throw new TypeError('defineRoute "cache" is only allowed when auth is \'public\'.');
  }
  if (definition.originCheck !== undefined && typeof definition.originCheck !== 'boolean') {
    throw new TypeError('defineRoute "originCheck" must be true or false.');
  }
  if (definition.originCheck === false && auth !== 'public') {
    throw new TypeError(
      'defineRoute "originCheck: false" is only allowed when auth is \'public\' (authenticated routes always require Origin checks).',
    );
  }
  let timeout = ROUTE_TIMEOUT_DEFAULT;
  if (definition.timeout !== undefined) {
    const parsed = typeof definition.timeout === 'number' ? definition.timeout : parseDuration(definition.timeout);
    if (parsed === undefined || !Number.isFinite(parsed) || parsed < 100 || parsed > ROUTE_TIMEOUT_MOST) {
      throw new TypeError(`defineRoute "timeout" must be between 100ms and ${ROUTE_TIMEOUT_MOST}ms.`);
    }
    timeout = Math.floor(parsed);
  }
  if (typeof definition.handle !== 'function') {
    throw new TypeError('defineRoute requires a "handle" function returning a Web Response.');
  }
  const route: AppRoute = {
    methods: Object.freeze(methods),
    auth,
    reads: Object.freeze(reads),
    ...(cache ? { cache } : {}),
    ...(definition.originCheck === false ? { originCheck: false as const } : {}),
    timeout,
    handle: definition.handle,
  };
  Object.defineProperty(route, ROUTE_BRAND, { value: true });
  return Object.freeze(route);
}

/** Discover custom route files under `<appDir>/routes/` matching `*.route.{ts,mts,mjs,js}`. */
export async function routeFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, 'routes'), { recursive: true }))
      .map((file) => file.split(sep).join('/'))
      .filter((file) => ROUTE_FILE.test(file) && !file.split('/').includes('node_modules'))
      .sort();
  } catch {
    return [];
  }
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

function routeSignature(segments: readonly RouteSegment[]): string {
  return segments.map((s) => (s.kind === 'static' ? `s:${s.value}` : s.kind === 'param' ? 'p' : 'c')).join('/');
}

/** Load and validate every `routes/*.route.{ts,js}` module beside an App. */
export async function loadAppRoutes(
  dir: string,
  files: readonly string[],
  importer: (href: string) => Promise<Record<string, unknown>>,
): Promise<LoadedAppRoute[]> {
  if (!files.length) return [];
  const loaded: LoadedAppRoute[] = [];
  const signatures = new Map<string, string>();
  for (const file of files) {
    const rel = `routes/${file}`;
    const { pattern, segments } = parseRoutePath(file);
    const sig = routeSignature(segments);
    const dup = signatures.get(sig);
    if (dup) {
      throw new Error(`[route-file] ${rel} and ${dup} match the exact same route shape "${pattern}".`);
    }
    signatures.set(sig, rel);
    const mod = await importer(join(dir, rel));
    const candidate = mod.default as Record<PropertyKey, unknown> | undefined;
    if (!candidate || typeof candidate !== 'object' || candidate[ROUTE_BRAND] !== true) {
      throw new Error(`[route-file] ${rel} has no default export made by defineRoute: export default defineRoute({ … }).`);
    }
    loaded.push({ file: rel, pattern, segments, route: candidate as unknown as AppRoute });
  }
  return loaded.sort(compareRoutes);
}

/** Validate loaded custom routes against the parsed App definition (resource reads, auth roles, and route collisions). */
export function validateAppRoutes(routes: readonly LoadedAppRoute[], app: AppDef, where: string): void {
  if (!routes.length) return;
  const viewKeys = new Set(Object.keys(app.views));
  const declaredResources = new Set(Object.keys(app.resources ?? {}));
  const publicReads = new Set(app.auth?.public?.read ?? []);
  const declaredRoles = new Set(Object.keys(app.auth?.roles ?? {}));

  for (const entry of routes) {
    const at = `${where}: ${entry.file}`;
    const first = entry.segments[0]!;
    if (first.kind === 'static' && viewKeys.has(first.value)) {
      throw new Error(
        `[route-clash] ${at}: route "${entry.pattern}" collides with view "${first.value}". Rename the route or view so every address has one owner.`,
      );
    }
    if (typeof entry.route.auth === 'object') {
      for (const role of entry.route.auth.roles) {
        if (!declaredRoles.has(role)) {
          throw new Error(`[route-auth] ${at}: role "${role}" is not declared in auth.roles.`);
        }
      }
    }
    for (const resource of entry.route.reads) {
      if (declaredResources.size > 0 && !declaredResources.has(resource)) {
        throw new Error(`[route-reads] ${at}: reads "${resource}", which is not a declared resource of this App.`);
      }
      if (entry.route.auth === 'public' && app.auth && !publicReads.has(resource)) {
        throw new Error(
          `[route-reads] ${at}: public route reads "${resource}", which is not opened in auth.public.read. Add it to auth.public.read or require authentication.`,
        );
      }
    }
  }
}

/** Match decoded in-App path segments (after the App id) against sorted custom routes. */
export function matchAppRoute(
  routes: readonly LoadedAppRoute[] | undefined,
  segments: readonly string[],
): { route: LoadedAppRoute; params: Record<string, string> } | undefined {
  if (!routes?.length || !segments.length) return undefined;
  for (const entry of routes) {
    const parts = entry.segments;
    const hasCatchall = parts[parts.length - 1]?.kind === 'catchall';
    if (hasCatchall) {
      if (segments.length < parts.length) continue;
    } else if (parts.length !== segments.length) {
      continue;
    }
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.kind === 'catchall') {
        params[part.value] = segments.slice(i).join('/');
        break;
      }
      if (part.kind === 'param') {
        params[part.value] = segments[i]!;
      } else if (part.value !== segments[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return { route: entry, params };
  }
  return undefined;
}

/** Load bundled custom routes written by `mistri build` (`server/routes.json` + `server/route-*.mjs`). */
export async function loadBuiltAppRoutes(
  dir: string,
  indexText: string,
  importer: (file: string) => Promise<Record<string, unknown>>,
): Promise<LoadedAppRoute[]> {
  const entries = JSON.parse(indexText) as Array<{
    file: string;
    pattern: string;
    segments: RouteSegment[];
    module: string;
  }>;
  const loaded: LoadedAppRoute[] = [];
  for (const entry of entries) {
    const mod = await importer(join(dir, entry.module));
    const candidate = mod.default as Record<PropertyKey, unknown> | undefined;
    if (!candidate || typeof candidate !== 'object' || candidate[ROUTE_BRAND] !== true) {
      throw new Error(`[route-file] ${entry.file} in build has no default export made by defineRoute.`);
    }
    loaded.push({ file: entry.file, pattern: entry.pattern, segments: entry.segments, route: candidate as unknown as AppRoute });
  }
  return loaded.sort(compareRoutes);
}

/** Authority lock facts for custom routes (`route <pattern> <methods> <auth>`). */
export function routeAuthorityFacts(routes: readonly LoadedAppRoute[] | undefined): string[] {
  if (!routes?.length) return [];
  return [...routes]
    .sort((a, b) => (a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0))
    .map((entry) => {
      const methods = [...entry.route.methods].sort().join(',');
      const auth =
        entry.route.auth === 'public'
          ? 'public'
          : entry.route.auth === 'signedIn'
            ? 'signedIn'
            : `roles:${[...entry.route.auth.roles].sort().join(',')}`;
      const reads = entry.route.reads.length ? ` reads:${[...entry.route.reads].sort().join(',')}` : '';
      const origin = entry.route.originCheck === false ? ' originCheck:false' : '';
      return `route ${entry.pattern} ${methods} ${auth}${reads}${origin}`;
    });
}
