/**
 * Standardized SSRF-safe outbound HTTP, HMAC payload signing/verification, and fail-closed
 * deployment compliance guards for `@mistriwork/mistri/integration`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { refuse } from '../commands/commandErrors.js';

const MIN_HMAC_SECRET_CHARS = 24;
const DEFAULT_REPLAY_WINDOW_SECONDS = 300;
const DEFAULT_VENDOR_TIMEOUT_MS = 15_000;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::' || host === '::1') return true;
  if (isIP(host) === 4 && (host.startsWith('127.') || host.startsWith('169.254.'))) return true;
  if (isIP(host) === 6 && /^::(ffff:)?(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)$/i.test(host)) return true;
  return false;
}

/* ---------- Fail-closed compliance guard ---------- */

export type ComplianceMode = 'strict' | 'standard' | 'dev';

export interface ComplianceGuardOptions {
  /** Raw deployment mode string (e.g. `process.env.COMPLIANCE_MODE`). Unknown non-empty values fail closed to `'strict'`. */
  readonly mode?: string | undefined;
  /** Default mode when `mode` is unset/empty (default `'strict'` — fail closed). */
  readonly defaultMode?: ComplianceMode;
  /** Block loopback/link-local hosts when mode is `'strict'` (default `true`). */
  readonly blockLoopback?: boolean;
  /** Explicit allow-list of outbound hostnames permitted in `'strict'` mode. */
  readonly allowedHosts?: readonly string[];
  /** Explicit allow-list of AI model identifiers permitted in `'strict'` mode. */
  readonly allowedModels?: readonly string[];
}

export interface ComplianceStatus {
  readonly mode: ComplianceMode;
  readonly failClosed: boolean;
  readonly blockLoopback: boolean;
  readonly allowedHosts: readonly string[];
  readonly allowedModels: readonly string[];
}

export interface ComplianceGuard {
  readonly status: ComplianceStatus;
  readonly isStrict: boolean;
  hostAllowed(urlOrHost: string): boolean;
  assertHostAllowed(urlOrHost: string): void;
  modelAllowed(model: string): boolean;
  assertModelAllowed(model: string): void;
}

const KNOWN_MODES = new Set<ComplianceMode>(['strict', 'standard', 'dev']);

/**
 * Fail-closed deployment compliance guard: ambiguous or misspelled env values (e.g. `'true'`, `'prod'`)
 * never silently weaken policy and fall back to `'strict'`.
 */
export function createComplianceGuard(options: ComplianceGuardOptions = {}): ComplianceGuard {
  const raw = options.mode?.trim().toLowerCase();
  const defaultMode = options.defaultMode ?? 'strict';
  let mode: ComplianceMode;
  let failClosed = false;
  if (!raw) {
    mode = defaultMode;
  } else if (KNOWN_MODES.has(raw as ComplianceMode)) {
    mode = raw as ComplianceMode;
  } else {
    // Unknown or typo'd mode value -> fail closed to strict.
    mode = 'strict';
    failClosed = true;
  }
  const blockLoopback = options.blockLoopback ?? true;
  const allowedHosts = Object.freeze((options.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
  const allowedModels = Object.freeze((options.allowedModels ?? []).map((m) => m.trim()).filter(Boolean));
  const hostSet = new Set(allowedHosts);
  const modelSet = new Set(allowedModels);
  const isStrict = mode === 'strict';

  const extractHost = (urlOrHost: string): string => {
    try {
      return new URL(urlOrHost).hostname.toLowerCase();
    } catch {
      return urlOrHost
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '');
    }
  };

  const hostAllowed = (urlOrHost: string): boolean => {
    const host = extractHost(urlOrHost);
    if (!host) return false;
    if (isStrict && blockLoopback && isLoopbackHost(host)) return false;
    if (isStrict && hostSet.size > 0 && !hostSet.has(host)) return false;
    return true;
  };

  const modelAllowed = (model: string): boolean => {
    const trimmed = model.trim();
    if (!trimmed) return false;
    if (isStrict && modelSet.size > 0 && !modelSet.has(trimmed)) return false;
    return true;
  };

  const status: ComplianceStatus = Object.freeze({
    mode,
    failClosed,
    blockLoopback,
    allowedHosts,
    allowedModels,
  });

  return Object.freeze({
    status,
    isStrict,
    hostAllowed,
    assertHostAllowed(urlOrHost: string) {
      if (!hostAllowed(urlOrHost)) {
        throw new Error(`Compliance policy (${mode}) blocked outbound host "${extractHost(urlOrHost)}".`);
      }
    },
    modelAllowed,
    assertModelAllowed(model: string) {
      if (!modelAllowed(model)) {
        throw new Error(`Compliance policy (${mode}) blocked model "${model}".`);
      }
    },
  });
}

/* ---------- HMAC signing & replay-window verification ---------- */

export interface HmacSignOptions {
  readonly secret: string;
  readonly body: string | Uint8Array;
  readonly timestampSeconds?: number;
}

export interface HmacVerifyOptions {
  readonly secret: string;
  readonly body: string | Uint8Array;
  readonly timestampSeconds: number | string;
  readonly signature: string;
  /** Maximum clock skew / replay window in seconds (default 300 = 5 minutes). */
  readonly maxAgeSeconds?: number;
  readonly nowMs?: number;
}

function assertHmacSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length < MIN_HMAC_SECRET_CHARS) {
    throw new Error(`HMAC signing secret must be at least ${MIN_HMAC_SECRET_CHARS} characters.`);
  }
}

/** Sign `<timestamp>.<body>` with HMAC-SHA256 hex digest, enforcing a 24-char minimum secret. */
export function signHmacPayload(options: HmacSignOptions): { readonly timestamp: number; readonly signature: string } {
  assertHmacSecret(options.secret);
  const timestamp = options.timestampSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new RangeError('Invalid HMAC timestamp.');
  const payload = typeof options.body === 'string' ? Buffer.from(options.body, 'utf8') : Buffer.from(options.body);
  const signature = createHmac('sha256', options.secret).update(`${timestamp}.`).update(payload).digest('hex');
  return Object.freeze({ timestamp, signature });
}

/** Constant-time HMAC-SHA256 verification over `<timestamp>.<body>` with replay-window enforcement. */
export function verifyHmacSignature(options: HmacVerifyOptions): boolean {
  assertHmacSecret(options.secret);
  const ts = typeof options.timestampSeconds === 'number' ? options.timestampSeconds : Number(options.timestampSeconds);
  if (!Number.isSafeInteger(ts) || ts < 0) return false;
  const maxAge = options.maxAgeSeconds ?? DEFAULT_REPLAY_WINDOW_SECONDS;
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > maxAge) return false;
  const cleaned = options.signature.trim().replace(/^sha256=/i, '');
  if (!/^[0-9a-f]{64}$/i.test(cleaned)) return false;
  const expected = signHmacPayload({ secret: options.secret, body: options.body, timestampSeconds: ts }).signature;
  return timingSafeEqual(Buffer.from(cleaned.toLowerCase(), 'hex'), Buffer.from(expected, 'hex'));
}

/* ---------- SSRF-safe vendor HTTP client ---------- */

export interface VendorCallOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly headers?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  readonly body?: BodyInit | null;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly blockLoopback?: boolean;
  readonly compliance?: ComplianceGuard;
  readonly fetch?: typeof globalThis.fetch;
}

export interface VendorCallResponse<T = unknown> {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly data: T;
  readonly text: string;
}

export class VendorHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly bodyText: string;

  constructor(message: string, status: number, retryable: boolean, bodyText: string) {
    super(message);
    this.name = 'VendorHttpError';
    this.status = status;
    this.retryable = retryable;
    this.bodyText = bodyText;
  }
}

/**
 * SSRF-safe outbound vendor HTTP call:
 * - Forces `redirect: 'error'` (no open-redirect SSRF)
 * - Enforces optional `ComplianceGuard` / `blockLoopback`
 * - Attaches `Idempotency-Key` and bounded timeout / `AbortSignal`
 * - Throws `VendorHttpError` with `retryable: true` on 5xx / 429 and `retryable: false` on 4xx.
 */
export async function vendorCall<T = unknown>(url: string, options: VendorCallOptions = {}): Promise<VendorCallResponse<T>> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new VendorHttpError(`Unsupported outbound protocol "${parsed.protocol}".`, 400, false, '');
  }
  if (options.compliance) {
    options.compliance.assertHostAllowed(parsed.href);
  } else if (options.blockLoopback && isLoopbackHost(parsed.hostname)) {
    throw new VendorHttpError(`Outbound call to loopback host "${parsed.hostname}" is blocked.`, 400, false, '');
  }

  const headers = new Headers(options.headers);
  if (options.idempotencyKey) headers.set('idempotency-key', options.idempotencyKey);
  let body = options.body;
  if (options.json !== undefined) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    body = JSON.stringify(options.json);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_VENDOR_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const doFetch = options.fetch ?? globalThis.fetch;

  const response = await doFetch(parsed.href, {
    method: options.method ?? (body !== undefined ? 'POST' : 'GET'),
    headers,
    body,
    redirect: 'error',
    signal,
  });

  const text = await response.text();
  let data: unknown = text;
  const ct = response.headers.get('content-type') ?? '';
  if (text && ct.includes('json')) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    throw new VendorHttpError(`Vendor HTTP ${response.status} from ${parsed.hostname}`, response.status, retryable, text.slice(0, 500));
  }

  return Object.freeze({
    status: response.status,
    ok: true,
    headers: response.headers,
    data: data as T,
    text,
  });
}

/**
 * Calls `vendorCall()` and converts non-retryable 4xx responses into a command `refuse()`,
 * while rethrowing retryable 5xx / 429 / network errors so durable command/job retries kick in.
 */
export async function vendorCallOrRefuse<T = unknown>(
  url: string,
  options: VendorCallOptions & { readonly refusalMessage?: (error: VendorHttpError) => string } = {},
): Promise<VendorCallResponse<T>> {
  try {
    return await vendorCall<T>(url, options);
  } catch (error) {
    if (error instanceof VendorHttpError && !error.retryable) {
      refuse(options.refusalMessage ? options.refusalMessage(error) : `External provider rejected the request (${error.status}).`);
    }
    throw error;
  }
}
