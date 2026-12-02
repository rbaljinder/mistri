/**
 * Scoped per-App request middleware (`middleware.{ts,mjs,js}` beside `app.ts`):
 * authored with `defineMiddleware({ match?, timeout?, handle })` from `@mistriwork/mistri/commands`.
 *
 * Strictly scoped to preserve Mistri's security invariants:
 *   - Always runs AFTER `door` (host, origin, rate-limit, session/identity resolution, row policy).
 *   - Never runs on `/api/*` endpoints, and can never bypass RBAC, field projection, or row policies.
 *   - Bounded by a strict timeout (default 2s, max 5s).
 *   - Cannot strip or overwrite platform CSP or framing headers on pass-through responses.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { parseDuration } from '@mistriwork/engine/shared/duration.js';
import type { RedirectStatus } from '../../shared/appRedirects.js';

export interface AppMiddlewareActor {
  readonly account?: string;
  readonly roles: readonly string[];
  readonly signedIn: boolean;
}

export interface AppMiddlewareContext {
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
  /** Aborted when the client disconnects or the middleware timeout expires. */
  readonly signal: AbortSignal;
}

export type AppMiddlewareDecision =
  | void
  | undefined
  | { readonly action: 'next'; readonly headers?: Readonly<Record<string, string>> }
  | {
      readonly action: 'redirect';
      readonly to: string;
      readonly status?: RedirectStatus;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly action: 'rewrite'; readonly to: string; readonly headers?: Readonly<Record<string, string>> }
  | { readonly action: 'respond'; readonly response: Response };

export interface AppMiddleware {
  readonly match?: readonly string[];
  readonly timeout: number;
  readonly handle: (ctx: AppMiddlewareContext) => AppMiddlewareDecision | Promise<AppMiddlewareDecision>;
}

export interface LoadedAppMiddleware {
  readonly file: string;
  readonly middleware: AppMiddleware;
}

const MIDDLEWARE_KEYS = new Set(['match', 'timeout', 'handle']);
const MIDDLEWARE_TIMEOUT_DEFAULT = 2_000;
const MIDDLEWARE_TIMEOUT_MOST = 5_000;
const SEGMENT = /^(?:[A-Za-z0-9._~%-]+|:[A-Za-z_][A-Za-z0-9_]*|\*)$/;
const MIDDLEWARE_BRAND = Symbol.for('mistri.middleware');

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

/**
 * Define scoped per-App request middleware (`middleware.ts` beside `app.ts`). @preview
 */
export function defineMiddleware(definition: {
  readonly match?: readonly string[];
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
  let match: readonly string[] | undefined;
  if (definition.match !== undefined) {
    if (!Array.isArray(definition.match) || !definition.match.length) {
      throw new TypeError('defineMiddleware "match" must be a non-empty array of path patterns.');
    }
    match = Object.freeze(definition.match.map(checkMatchPattern));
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
  const candidate = mod.default as Record<PropertyKey, unknown> | undefined;
  if (!candidate || typeof candidate !== 'object' || candidate[MIDDLEWARE_BRAND] !== true) {
    throw new Error(`[middleware-file] ${file} has no default export made by defineMiddleware: export default defineMiddleware({ … }).`);
  }
  return { file, middleware: candidate as unknown as AppMiddleware };
}

/** Test whether an in-App path matches the middleware's `match` patterns (all paths match when omitted). */
export function middlewareMatches(middleware: AppMiddleware, path: string): boolean {
  if (!middleware.match?.length) return true;
  const segments = path.split('/').filter(Boolean);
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
