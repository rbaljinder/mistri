/** Private admission shared by the App API transports: the loopback bound
 * (unless the App and the operator both chose the network), the namespace
 * claim that keeps normalization aliases away from the cookie-authenticated
 * dispatcher, repeated Host/Origin refusal, Host/Origin trust, and the
 * process-local budgets. Each transport keeps its own error body. No
 * authentication or authority: a budget spent is never permission. */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isProxy, isUint8Array } from 'node:util/types';
import { doorRefusal, forwardedClient, writes, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { FixedWindowLimiter } from '@mistriwork/engine/server/http/rateLimit.js';
import type { CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';

/** Distributed rate-limit counter used by `ApiAdmission.spendAsync` / `chargeAsync`. */
interface SharedRateLimiter {
  take(key: string, limit: number, windowMs: number): Promise<Spent>;
}

/**
 * Wraps a `CacheStore` (such as `ValkeyCacheStore`) as a distributed sliding/fixed
 * window limiter using atomic `incr(key, windowMs, 1)`. Callers fail back to the
 * process-local limiter if the shared cache throws (`CacheUnavailable`, network error).
 */
export function createValkeyRateLimiter(cache: Pick<CacheStore, 'incr'>, options: Readonly<{ prefix?: string }> = {}): SharedRateLimiter {
  const prefix = options.prefix ?? 'mistri:api:rl:';
  return {
    async take(key: string, limit: number, windowMs: number): Promise<Spent> {
      const { count, ttlMs } = await cache.incr(`${prefix}${key}`, windowMs, 1);
      if (count <= limit) return { ok: true };
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(Math.max(1, ttlMs) / 1000)) };
    },
  };
}

/** True only when `value` is a non-Proxy, deeply frozen plain-data tree whose
 * serialized representation cannot change without replacing the reference. */
export function isDeeplyFrozen(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== 'object') return true;
  if (isProxy(value) || !Object.isFrozen(value)) return false;
  if (seen.has(value)) return true;
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, 'value')) return false;
    if (!isDeeplyFrozen(desc.value, seen)) return false;
  }
  return true;
}

/**
 * Compiles a captured tenant-data tree once into a specialized matcher function.
 * Avoids repeated `for..in` / type-dispatch / Map-lookup overhead on hot request paths
 * and remembers deeply-frozen subtrees after their first successful verification.
 */
export function compileCapturedTenantMatcher(captured: unknown): (raw: unknown) => boolean {
  const compile = (cap: unknown, depth: number): ((raw: unknown) => boolean) => {
    if (depth > 24) return () => false;
    if (cap === undefined || cap === null || typeof cap === 'boolean' || typeof cap === 'string') {
      return (raw) => raw === cap;
    }
    if (typeof cap === 'number') {
      return (raw) => typeof raw === 'number' && Number.isFinite(raw) && raw === cap;
    }
    if (isUint8Array(cap)) {
      const len = cap.byteLength;
      return (raw) => {
        if (typeof raw !== 'object' || raw === null || isProxy(raw) || !isUint8Array(raw) || raw.byteLength !== len) return false;
        for (let i = 0; i < len; i++) if (raw[i] !== cap[i]) return false;
        return true;
      };
    }
    if (Array.isArray(cap)) {
      const verifiedFrozen = new WeakSet<object>();
      const len = cap.length;
      const items = cap.map((item) => compile(item, depth + 1));
      return (raw) => {
        if (typeof raw !== 'object' || raw === null || isProxy(raw)) return false;
        if (verifiedFrozen.has(raw)) return true;
        if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) return false;
        const lenDesc = Object.getOwnPropertyDescriptor(raw, 'length');
        if (!lenDesc || lenDesc.value !== len) return false;
        if (Reflect.ownKeys(raw).length !== len + 1) return false;
        for (let i = 0; i < len; i++) {
          const desc = Object.getOwnPropertyDescriptor(raw, i);
          if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return false;
          if (!items[i]!(desc.value)) return false;
        }
        if (Object.isFrozen(raw) && isDeeplyFrozen(raw)) verifiedFrozen.add(raw);
        return true;
      };
    }
    const verifiedFrozen = new WeakSet<object>();
    const capObj = cap as Record<string, unknown>;
    const expectedKeys: string[] = [];
    const expectedMatchers: Array<(raw: unknown) => boolean> = [];
    const matchMap = new Map<string, (raw: unknown) => boolean>();
    for (const key of Object.keys(capObj)) {
      const val = capObj[key];
      if (val !== undefined) {
        const matcher = compile(val, depth + 1);
        expectedKeys.push(key);
        expectedMatchers.push(matcher);
        matchMap.set(key, matcher);
      }
    }
    const expectedDefined = expectedKeys.length;
    return (raw) => {
      if (typeof raw !== 'object' || raw === null || isProxy(raw)) return false;
      if (verifiedFrozen.has(raw)) return true;
      if (Array.isArray(raw)) return false;
      const proto = Object.getPrototypeOf(raw);
      if (proto !== Object.prototype && proto !== null) return false;
      const rawKeys = Reflect.ownKeys(raw);
      if (rawKeys.length === expectedDefined) {
        let sameOrder = true;
        for (let i = 0; i < expectedDefined; i++) {
          if (rawKeys[i] !== expectedKeys[i]) {
            sameOrder = false;
            break;
          }
        }
        if (sameOrder) {
          for (let i = 0; i < expectedDefined; i++) {
            const desc = Object.getOwnPropertyDescriptor(raw, expectedKeys[i]!);
            if (!desc?.enumerable || !Object.hasOwn(desc, 'value') || !expectedMatchers[i]!(desc.value)) return false;
          }
          if (Object.isFrozen(raw) && isDeeplyFrozen(raw)) verifiedFrozen.add(raw);
          return true;
        }
      }
      if (rawKeys.length > 65_537) return false;
      let matched = 0;
      for (let i = 0; i < rawKeys.length; i++) {
        const key = rawKeys[i];
        if (typeof key !== 'string') return false;
        const desc = Object.getOwnPropertyDescriptor(raw, key);
        if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return false;
        const val = desc.value;
        const child = matchMap.get(key);
        if (val === undefined) {
          if (child !== undefined) return false;
          continue;
        }
        if (child === undefined || !child(val)) return false;
        matched++;
      }
      if (matched !== expectedDefined) return false;
      if (Object.isFrozen(raw) && isDeeplyFrozen(raw)) verifiedFrozen.add(raw);
      return true;
    };
  };
  return compile(captured, 0);
}

/** Outstanding requests retained across adapter awaits, independent of arrivals. */
export const API_PENDING_LIMIT = 640;

/** The most unauthenticated requests one address may make a minute, whatever the token budget. */
const API_UNAUTHENTICATED_PER_MINUTE = 60;

const loopbackAddress = (address: string | undefined) => /^(localhost|127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(address ?? '');

/** Recursively freeze plain-data objects and arrays in place so hot admission checks
 * can use O(1) reference identity (`isDeeplyFrozen`) instead of re-walking every property. */
export function freezeDeep<T>(value: T, seen = new Set<object>()): T {
  if (value === null || typeof value !== 'object' || isProxy(value) || seen.has(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && Object.hasOwn(desc, 'value')) freezeDeep(desc.value, seen);
  }
  return Object.freeze(value);
}

/** Claim `/api/apps` and its normalization aliases too, so a raw parser refuses
 * them; they must never fall through to the cookie-authenticated dispatcher. */
export function claimsApiNamespace(raw: string): boolean {
  if (raw.startsWith('/api/apps/')) return true;
  if (raw === '/api/apps' || raw.startsWith('/api/apps?')) return true;
  if (raw.charCodeAt(0) === 47 && !raw.includes('%') && !raw.includes('..') && !raw.includes('\\') && !raw.includes('//')) {
    return false;
  }
  try {
    const path = new URL(raw, 'http://localhost').pathname;
    return path === '/api/apps' || path.startsWith('/api/apps/');
  } catch {
    /* An unrelated malformed target belongs to the outer server. */
    return false;
  }
}

type Spent = Readonly<{ ok: true } | { ok: false; retryAfterSeconds: number }>;
const SPENT_OK: Spent = Object.freeze({ ok: true });

/**
 * One App API's budgets, shared by every transport that answers it (reads,
 * commands, MCP over HTTP). Process-local only: a second process, or a
 * restart, counts afresh; shared cache or proxy quotas are not implied.
 *
 * - Each presented credential spends its own budget, `requestsPerMinute`.
 *   It is keyed by a digest of the whole credential, never by its token ID
 *   (which is printed and logged), so only the secret's holder can spend a
 *   token's budget — a forged secret under a real ID spends a budget of its
 *   own, and is charged to its address when the owner refuses it. A valid
 *   token is judged by this budget alone: nothing another credential or
 *   another client at its address does can spend it, so a shared NAT or
 *   proxy never locks an integration out. There is no ceiling across
 *   credentials for the same reason; the transports' pending limit bounds
 *   the work forged ones cost.
 * - Each address spends a second budget on what it does unauthenticated: a
 *   request with no credential, a credential the owner refuses (401), and the
 *   public document. Over it, those are 429 instead of 401 until its window
 *   rolls over; a request with a credential is still checked.
 *
 * `network`: the App declared `api.network` and the operator listens beyond
 * loopback. Peers off this machine are then admitted, and the address is the
 * one `forwardedClient` resolves (a forwarded header only from a trusted
 * proxy). Without it, only loopback peers are.
 */
interface ApiAdmissionOptions {
  readonly network?: boolean;
  readonly now?: () => number;
  /** Optional distributed rate limiter (e.g. from `createValkeyRateLimiter(cache)`). */
  readonly sharedLimiter?: SharedRateLimiter;
  /** Convenience shorthand: wraps any `CacheStore` (such as Valkey) via `createValkeyRateLimiter`. */
  readonly cache?: Pick<CacheStore, 'incr'>;
}

export class ApiAdmission {
  readonly network: boolean;
  private readonly now: () => number;
  private readonly tokens: FixedWindowLimiter;
  private readonly unauthenticated: FixedWindowLimiter;
  private readonly unauthenticatedLimit: number;
  private readonly sharedLimiter?: SharedRateLimiter;
  private readonly credentialKeys = new Map<string, string>();
  private readonly overrideLimiters = new Map<number, FixedWindowLimiter>();

  constructor(
    readonly requestsPerMinute: number,
    options: ApiAdmissionOptions = {},
  ) {
    if (!Number.isSafeInteger(requestsPerMinute) || requestsPerMinute < 1 || requestsPerMinute > 1000000)
      throw new Error('API transport configuration is unavailable.');
    this.network = options.network === true;
    this.now = options.now ?? Date.now;
    this.sharedLimiter = options.sharedLimiter ?? (options.cache ? createValkeyRateLimiter(options.cache) : undefined);
    this.unauthenticatedLimit = Math.min(requestsPerMinute, API_UNAUTHENTICATED_PER_MINUTE);
    this.tokens = new FixedWindowLimiter([{ limit: requestsPerMinute, ms: 60000 }], this.now, {
      maxClients: 4096,
      // A forgotten budget is a fresh one, never a refusal: a flood of forged
      // credentials cannot crowd a real token out of its own budget.
      whenFull: 'evict',
    });
    this.unauthenticated = new FixedWindowLimiter([{ limit: this.unauthenticatedLimit, ms: 60000 }], this.now, {
      maxClients: 10000,
      whenFull: 'evict',
    });
  }

  private credentialKey(credential: string): string {
    let key = this.credentialKeys.get(credential);
    if (key === undefined) {
      key = `token_${createHash('sha256').update(credential).digest('hex')}`;
      if (this.credentialKeys.size >= 4096) this.credentialKeys.delete(this.credentialKeys.keys().next().value!);
      this.credentialKeys.set(credential, key);
    }
    return key;
  }

  private resolveLimit(overrideLimit?: number): number {
    if (overrideLimit === undefined) return this.requestsPerMinute;
    if (!Number.isSafeInteger(overrideLimit) || overrideLimit < 1 || overrideLimit > 1_000_000) return this.requestsPerMinute;
    return overrideLimit;
  }

  private localTokenLimiter(limit: number): FixedWindowLimiter {
    if (limit === this.requestsPerMinute) return this.tokens;
    let limiter = this.overrideLimiters.get(limit);
    if (!limiter) {
      if (this.overrideLimiters.size >= 128) this.overrideLimiters.delete(this.overrideLimiters.keys().next().value!);
      limiter = new FixedWindowLimiter([{ limit, ms: 60000 }], this.now, { maxClients: 4096, whenFull: 'evict' });
      this.overrideLimiters.set(limit, limiter);
    }
    return limiter;
  }

  /** The credential's own budget, before the owner does any work for it. */
  spend(credential: string, overrideLimit?: number): Spent {
    const key = this.credentialKey(credential);
    const limit = this.resolveLimit(overrideLimit);
    const decision = this.localTokenLimiter(limit).take(key);
    return decision.ok ? SPENT_OK : { ok: false, retryAfterSeconds: decision.retryAfterSeconds };
  }

  /**
   * Distributed-aware token spend: consults the shared Valkey rate limiter when
   * configured, failing safely back to the process-local limiter on cache errors.
   */
  async spendAsync(credential: string, overrideLimit?: number): Promise<Spent> {
    if (!this.sharedLimiter) return this.spend(credential, overrideLimit);
    const key = this.credentialKey(credential);
    const limit = this.resolveLimit(overrideLimit);
    try {
      return await this.sharedLimiter.take(key, limit, 60000);
    } catch {
      return this.spend(credential, overrideLimit);
    }
  }

  /** One unauthenticated request from the address: refused credentials are counted after the fact. */
  charge(client: string): Spent {
    const decision = this.unauthenticated.take(client);
    return decision.ok ? SPENT_OK : { ok: false, retryAfterSeconds: decision.retryAfterSeconds };
  }

  /** Distributed-aware unauthenticated address charge with process-local fallback. */
  async chargeAsync(client: string): Promise<Spent> {
    if (!this.sharedLimiter) return this.charge(client);
    try {
      return await this.sharedLimiter.take(`unauth_${client}`, this.unauthenticatedLimit, 60000);
    } catch {
      return this.charge(client);
    }
  }
}

/** Process-local by default; pass `cache` or `sharedLimiter` for Valkey-backed distributed budgets. */
export function apiAdmission(requestsPerMinute: number, options: ApiAdmissionOptions = {}): ApiAdmission {
  return new ApiAdmission(requestsPerMinute, options);
}

/** The bound a transport may be built on: loopback, or beyond it only when the
 * App declared `api.network` and this admission was made for the network. */
export function apiTransportBound(bound: Bound, admission: ApiAdmission, app: { api?: { network?: true } }): boolean {
  if (admission.network && app.api?.network !== true) return false;
  return admission.network || loopbackAddress(bound.host);
}

type ApiAdmitted = Readonly<
  { ok: true; client: string } | { ok: false; status: 400; code: 'invalid_request' } | { ok: false; status: 403; code: 'forbidden' }
>;

const warnedLoopbackPeers = new Set<string>();

/** Decided before any credential is read: a repeated Host/Origin is ambiguous,
 * and a foreign peer (off the network), Host or Origin is refused. `client` is
 * the address a later unauthenticated request is charged to. */
export function admitApiRequest(req: IncomingMessage, bound: Bound, admission: ApiAdmission): ApiAdmitted {
  const rawHeaders = req.rawHeaders;
  let hostCount = 0;
  let originCount = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    const len = name.length;
    if (len === 4 && (name === 'Host' || name === 'host' || name.toLowerCase() === 'host')) {
      if (++hostCount > 1) return { ok: false, status: 400, code: 'invalid_request' };
    } else if (len === 6 && (name === 'Origin' || name === 'origin' || name.toLowerCase() === 'origin')) {
      if (++originCount > 1) return { ok: false, status: 400, code: 'invalid_request' };
    }
  }
  const nonLoopbackPeer =
    !admission.network &&
    !loopbackAddress(req.socket.remoteAddress) &&
    !(req.socket.remoteAddress === 'embedded' && loopbackAddress(bound.host));
  if (
    nonLoopbackPeer ||
    /* The bearer is the credential and no browser's: the Origin is checked on every request, a host's vouch never
       passes, and the body's type is the API's own reader's to refuse, in the API's own error shape. */
    doorRefusal(req, bound, { writing: writes(req), origin: 'always', json: false })
  ) {
    if (nonLoopbackPeer) {
      const peer = req.socket.remoteAddress ?? 'unknown';
      const key = `${bound.host}|${peer}`;
      if (warnedLoopbackPeers.size < 32 && !warnedLoopbackPeers.has(key)) {
        warnedLoopbackPeers.add(key);
        console.warn(
          `mistri: refused API request from non-loopback peer "${peer}" (403) because the API is in loopback-only mode (bound host "${bound.host}"). ` +
            'Behind Docker bridge NAT or a reverse proxy, declare api: { network: true } and configure a non-loopback publicOrigin / trustedProxies.',
        );
      }
    }
    return { ok: false, status: 403, code: 'forbidden' };
  }
  return { ok: true, client: forwardedClient(req, bound.trustedProxies ?? []) };
}

/** Whether the request carries any Authorization header at all: the public
 * document answers only a request that presents no credential, so a bad one
 * is still refused rather than quietly ignored. */
export function presentsCredential(req: IncomingMessage): boolean {
  const rawHeaders = req.rawHeaders;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    if (name.length === 13 && (name === 'Authorization' || name === 'authorization' || name.toLowerCase() === 'authorization')) return true;
  }
  return false;
}
