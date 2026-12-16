/**
 * Scoped per-App and composable per-route request middleware:
 * authored with `defineMiddleware({ match?, timeout?, handle })` from `@mistriwork/mistri/commands`,
 * usable both as root `middleware.ts` (beside `app.ts`) and composed per-route via
 * `defineRoute({ middleware: [...] })`.
 *
 * Strictly scoped to preserve Mistri's security invariants:
 *   - Always runs AFTER `door` (host, origin, rate-limit, session/identity resolution, row policy).
 *   - Never runs on `/api/*` endpoints, and can never bypass RBAC, field projection, or row policies.
 *   - Supports static/env-computed path pattern arrays AND dynamic per-request match predicates `(ctx) => boolean`.
 *   - Bounded by a strict timeout (default 2s, max 5s).
 *   - Cannot strip or overwrite platform CSP or framing headers on pass-through responses.
 */
import { statSync } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { join } from 'node:path';
import { parseDuration } from '@mistriwork/engine/shared/duration.js';
import type { RedirectStatus } from '../../shared/appRedirects.js';

export interface AppMiddlewareActor {
  readonly account?: string;
  readonly roles: readonly string[];
  readonly signedIn: boolean;
}

/** Request facts available to a dynamic `match(ctx)` predicate and middleware `handle(ctx)`. */
export interface AppMiddlewareMatchContext {
  /** In-App path without the App id prefix (e.g. `/`, `/about`, `/docs-guide`). */
  readonly path: string;
  /** Raw query string including leading `?`, or `''`. */
  readonly search: string;
  /** HTTP method (`GET`, `HEAD`, `POST`, ...). */
  readonly method: string;
  /** Lowercased incoming HTTP request headers. */
  readonly headers: Readonly<Record<string, string>>;
  /** Parsed request cookies. */
  readonly cookies: Readonly<Record<string, string>>;
  /** Authenticated identity resolved by Mistri's door (or anonymous visitor). */
  readonly actor: AppMiddlewareActor;
  /** Process environment variables (`process.env`), enabling env-driven dynamic matching and toggles. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Opaque short-circuit signal returned by `ctx.redirect(...)`, `ctx.rewrite(...)`, or `ctx.respond(...)`. */
export type AppMiddlewareControl =
  | { readonly [MIDDLEWARE_SIGNAL]: 'redirect'; readonly to: string; readonly status?: RedirectStatus }
  | { readonly [MIDDLEWARE_SIGNAL]: 'rewrite'; readonly to: string }
  | { readonly [MIDDLEWARE_SIGNAL]: 'respond'; readonly response: Response };

export type AppMiddlewareDecision = void | undefined | Response | AppMiddlewareControl;

export interface AppMiddlewareContext extends AppMiddlewareMatchContext {
  /** Aborted when the client disconnects or the middleware timeout expires. */
  readonly signal: AbortSignal;
  /** Attach a safe pass-through response header (platform CSP/framing headers are protected). */
  header(name: string, value: string): void;
  /** Short-circuit with an HTTP redirect (defaults to `302`). */
  redirect(to: string, status?: RedirectStatus): AppMiddlewareControl;
  /** Short-circuit by rewriting the internal in-App path without changing the browser URL. */
  rewrite(to: string): AppMiddlewareControl;
  /** Short-circuit with a Web standard `Response`. */
  respond(response: Response): AppMiddlewareControl;
}

export type AppMiddlewareMatcher = readonly string[] | ((ctx: AppMiddlewareMatchContext) => boolean);

export interface AppMiddleware {
  readonly match?: AppMiddlewareMatcher;
  readonly timeout: number;
  readonly handle: (ctx: AppMiddlewareContext) => AppMiddlewareDecision | Promise<AppMiddlewareDecision>;
}

export interface LoadedAppMiddleware {
  readonly file: string;
  readonly middleware: AppMiddleware | readonly AppMiddleware[];
}

const MIDDLEWARE_KEYS = new Set(['match', 'timeout', 'handle']);
const MIDDLEWARE_TIMEOUT_DEFAULT = 2_000;
const MIDDLEWARE_TIMEOUT_MOST = 5_000;
const SEGMENT = /^(?:[A-Za-z0-9._~%-]+|:[A-Za-z_][A-Za-z0-9_]*|\*)$/;
const MIDDLEWARE_BRAND = Symbol.for('mistri.middleware');
const MIDDLEWARE_SIGNAL = Symbol.for('mistri.middleware.signal');

/** Headers that pass-through middleware may never override to protect CSP, framing, and HTTP framing integrity. */
export const FORBIDDEN_MIDDLEWARE_HEADERS = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'x-content-type-options',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'set-cookie',
  'cache-control',
  'vary',
  'access-control-allow-origin',
  'access-control-allow-credentials',
]);

function checkMatchPattern(pattern: unknown): string {
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) {
    throw new TypeError(`defineMiddleware match pattern ${JSON.stringify(pattern)} must start with "/".`);
  }
  if (pattern === '/' || pattern === '/*') return pattern;
  if (pattern.endsWith('/')) {
    throw new TypeError(`defineMiddleware match pattern "${pattern}" must not end with "/".`);
  }
  const parts = pattern.slice(1).split('/');
  if (!parts.every((s) => SEGMENT.test(s))) {
    throw new TypeError(`defineMiddleware match pattern "${pattern}" has an invalid segment.`);
  }
  const starAt = parts.indexOf('*');
  if (starAt >= 0 && starAt !== parts.length - 1) {
    throw new TypeError(`defineMiddleware match pattern "${pattern}" may only place "*" as the final segment.`);
  }
  return pattern;
}

/** True when `value` was created by `defineMiddleware(...)`. */
export function isAppMiddleware(value: unknown): value is AppMiddleware {
  return Boolean(value && typeof value === 'object' && (value as Record<PropertyKey, unknown>)[MIDDLEWARE_BRAND] === true);
}

/**
 * Define scoped per-App or composable per-route request middleware (`middleware.ts` or `defineRoute({ middleware })`).
 */
export function defineMiddleware(definition: {
  /** Static/env-derived path pattern list (`['/blog/*']`) OR a dynamic per-request predicate `({ path, headers, env }) => boolean`. */
  readonly match?: AppMiddlewareMatcher;
  readonly timeout?: string | number;
  readonly handle: (ctx: AppMiddlewareContext) => AppMiddlewareDecision | Promise<AppMiddlewareDecision>;
}): AppMiddleware {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError('defineMiddleware takes an object: defineMiddleware({ match?, timeout?, handle }).');
  }
  for (const key of Object.keys(definition)) {
    if (!MIDDLEWARE_KEYS.has(key)) {
      throw new TypeError(`defineMiddleware has no "${key}". It takes match, timeout and handle.`);
    }
  }
  let match: AppMiddlewareMatcher | undefined;
  if (definition.match !== undefined) {
    if (typeof definition.match === 'function') {
      match = definition.match;
    } else if (Array.isArray(definition.match)) {
      if (!definition.match.length) {
        throw new TypeError('defineMiddleware "match" array must be non-empty (or pass a predicate function).');
      }
      match = Object.freeze(definition.match.map(checkMatchPattern));
    } else {
      throw new TypeError('defineMiddleware "match" must be a non-empty array of path patterns or a predicate function.');
    }
  }
  let timeout = MIDDLEWARE_TIMEOUT_DEFAULT;
  if (definition.timeout !== undefined) {
    const parsed = typeof definition.timeout === 'number' ? definition.timeout : parseDuration(definition.timeout);
    if (parsed === undefined || !Number.isFinite(parsed) || parsed < 50 || parsed > MIDDLEWARE_TIMEOUT_MOST) {
      throw new TypeError(`defineMiddleware "timeout" must be between 50ms and ${MIDDLEWARE_TIMEOUT_MOST}ms.`);
    }
    timeout = Math.floor(parsed);
  }
  if (typeof definition.handle !== 'function') {
    throw new TypeError('defineMiddleware requires a "handle" function.');
  }
  const middleware: AppMiddleware = {
    ...(match ? { match } : {}),
    timeout,
    handle: definition.handle,
  };
  Object.defineProperty(middleware, MIDDLEWARE_BRAND, { value: true });
  return Object.freeze(middleware);
}

/** Discover `middleware.{ts,mts,mjs,js}` beside `app.ts`, if present. */
export function besideMiddleware(home: string): string | undefined {
  return ['middleware.ts', 'middleware.mts', 'middleware.mjs', 'middleware.js']
    .map((name) => join(home, name))
    .find((file) => {
      try {
        return statSync(file).isFile();
      } catch {
        return false;
      }
    });
}

/** Load and verify a `middleware.{ts,js}` module. */
export async function loadAppMiddleware(
  file: string | undefined,
  importer: (href: string) => Promise<Record<string, unknown>>,
): Promise<LoadedAppMiddleware | undefined> {
  if (!file) return undefined;
  const mod = await importer(file);
  const candidate = mod.default;
  if (Array.isArray(candidate)) {
    if (candidate.length === 0) throw new Error(`[middleware-file] ${file} must export at least one defineMiddleware handler.`);
    // Copy before validation so later mutations to the module's export cannot change a loaded App.
    const handlers = [...candidate];
    for (const [index, handler] of handlers.entries()) {
      if (!isAppMiddleware(handler)) {
        throw new Error(`[middleware-file] ${file} default export at index ${index} must be made by defineMiddleware.`);
      }
    }
    return { file, middleware: Object.freeze(handlers) };
  }
  if (!isAppMiddleware(candidate)) {
    throw new Error(`[middleware-file] ${file} has no default export made by defineMiddleware: export default defineMiddleware({ … }).`);
  }
  return { file, middleware: candidate };
}

/** Test whether a request matches the middleware's `match` patterns or dynamic predicate (all requests match when omitted). */
export function middlewareMatches(middleware: AppMiddleware, ctx: AppMiddlewareMatchContext): boolean {
  if (!middleware.match) return true;
  if (typeof middleware.match === 'function') {
    return Boolean(middleware.match(ctx));
  }
  const segments = ctx.path.split('/').filter(Boolean);
  for (const pattern of middleware.match) {
    if (pattern === '/*') return true;
    if (pattern === '/') {
      if (segments.length === 0) return true;
      continue;
    }
    const parts = pattern.split('/').filter(Boolean);
    const hasStar = parts[parts.length - 1] === '*';
    if (hasStar) {
      if (segments.length < parts.length - 1) continue;
    } else if (parts.length !== segments.length) {
      continue;
    }
    let matched = true;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part === '*') break;
      if (part.startsWith(':')) continue;
      if (part !== segments[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** Validate an HTTP header name and value against Node's RFC 9110 checks (rejecting CR/LF, NUL, and invalid token chars). */
export function isValidHttpHeader(name: unknown, value: unknown): boolean {
  if (typeof name !== 'string' || typeof value !== 'string' || !name) return false;
  try {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    return true;
  } catch {
    return false;
  }
}

/** Construct the imperative middleware context helpers (`header`, `redirect`, `rewrite`, `respond`). */
export function createMiddlewareContext(
  base: AppMiddlewareMatchContext,
  signal: AbortSignal,
  headersOut: Record<string, string>,
): AppMiddlewareContext {
  return {
    ...base,
    signal,
    header(name: string, value: string) {
      if (typeof name !== 'string' || typeof value !== 'string') {
        throw new TypeError('Middleware header name and value must be strings.');
      }
      const lower = name.toLowerCase();
      if (FORBIDDEN_MIDDLEWARE_HEADERS.has(lower)) return;
      if (!isValidHttpHeader(name, value)) {
        throw new TypeError('Invalid HTTP header name or value.');
      }
      headersOut[lower] = value;
    },
    redirect(to: string, status?: RedirectStatus): AppMiddlewareControl {
      return { [MIDDLEWARE_SIGNAL]: 'redirect', to, ...(status ? { status } : {}) };
    },
    rewrite(to: string): AppMiddlewareControl {
      return { [MIDDLEWARE_SIGNAL]: 'rewrite', to };
    },
    respond(response: Response): AppMiddlewareControl {
      return { [MIDDLEWARE_SIGNAL]: 'respond', response };
    },
  };
}

/** Inspect a middleware's return value (Response, control signal, or void). */
export function readMiddlewareControl(
  decision: AppMiddlewareDecision,
):
  | { kind: 'redirect'; to: string; status?: RedirectStatus }
  | { kind: 'rewrite'; to: string }
  | { kind: 'respond'; response: Response }
  | undefined {
  if (decision instanceof Response) return { kind: 'respond', response: decision };
  if (!decision || typeof decision !== 'object') return undefined;
  const kind = (decision as Record<PropertyKey, unknown>)[MIDDLEWARE_SIGNAL];
  if (kind === 'redirect') {
    const d = decision as { to: string; status?: RedirectStatus };
    return { kind: 'redirect', to: d.to, ...(d.status ? { status: d.status } : {}) };
  }
  if (kind === 'rewrite') {
    return { kind: 'rewrite', to: (decision as { to: string }).to };
  }
  if (kind === 'respond') {
    return { kind: 'respond', response: (decision as { response: Response }).response };
  }
  return undefined;
}

/** Parse a `Cookie` header into a plain key-value map. */
export function parseRequestCookies(cookieHeader: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : (cookieHeader ?? '');
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const pair of raw.split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}
