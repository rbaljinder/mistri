/**
 * Runtime HTTP/middleware enforcement helpers for Mistri's tenant quotas (`tenantQuotas.ts`):
 *
 * - `enforceTenantRequestQuota`  — enforces `apiRequestsPerMinute` + optional custom meter,
 *   returning structured `429 quota_exceeded` + `Retry-After`
 * - `enforceTenantUploadQuota`   — enforces `maxStorageBytes` before committing uploads,
 *   returning structured `413 storage_quota_exceeded`
 * - `createBillingWebhookHandler` — wraps `createBillingQuotaSync` into a signed HTTP webhook
 *   handler with constant-time HMAC verification, replay protection, and immediate cache invalidation
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CacheUnavailable, scopedCache, type CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import {
  checkMeterQuota,
  checkStorageQuota,
  createBillingQuotaSync,
  resolveTenantQuotas,
  type BillingQuotaEvent,
  type BillingQuotaSyncOptions,
  type TenantQuotaPolicy,
} from './tenantQuotas.js';

const RPM_WINDOW_MS = 60_000;
const MAX_LOCAL_RPM_ENTRIES = 16_384;
const MAX_LOCAL_REPLAY_ENTRIES = 16_384;
const DEFAULT_BILLING_MAX_BODY_BYTES = 256 * 1024;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
});

const localRpmCounters = new Map<string, { count: number; expiresAt: number }>();

/** Clear in-process RPM counters (for deterministic test isolation). */
export function resetTenantRequestQuotaCounters(): void {
  localRpmCounters.clear();
}

function incrementLocalRpm(key: string, windowMs: number, cost: number, nowMs: number): { count: number; ttlMs: number } {
  const existing = localRpmCounters.get(key);
  if (existing && existing.expiresAt > nowMs) {
    existing.count += cost;
    return { count: existing.count, ttlMs: existing.expiresAt - nowMs };
  }
  if (existing) localRpmCounters.delete(key);
  if (localRpmCounters.size >= MAX_LOCAL_RPM_ENTRIES) {
    for (const [entryKey, entry] of localRpmCounters) {
      if (entry.expiresAt <= nowMs) localRpmCounters.delete(entryKey);
      if (localRpmCounters.size < MAX_LOCAL_RPM_ENTRIES) break;
    }
    while (localRpmCounters.size >= MAX_LOCAL_RPM_ENTRIES) {
      const oldest = localRpmCounters.keys().next().value;
      if (oldest === undefined) break;
      localRpmCounters.delete(oldest);
    }
  }
  const expiresAt = nowMs + windowMs;
  localRpmCounters.set(key, { count: cost, expiresAt });
  return { count: cost, ttlMs: windowMs };
}

export interface EnforceTenantRequestQuotaInput {
  readonly policy: TenantQuotaPolicy | undefined;
  readonly tenantId: string;
  /** Optional distributed `CacheStore` (e.g. Valkey) for cross-pod RPM windows. */
  readonly cache?: CacheStore;
  /** Optional custom usage meter checked via `checkMeterQuota` alongside `apiRequestsPerMinute`. */
  readonly meter?: {
    readonly name: string;
    readonly currentUsage: number;
    readonly addingUsage?: number;
    /** Suggested `Retry-After` seconds when the custom meter is exceeded (default `60`). */
    readonly retryAfterSeconds?: number;
  };
  /** Number of request units to consume from `apiRequestsPerMinute` (default `1`). */
  readonly cost?: number;
  /** Optional clock override in ms (default `Date.now()`). */
  readonly nowMs?: number;
  /** Optional `ServerResponse` to automatically write `429` JSON + `Retry-After` when denied. */
  readonly res?: ServerResponse;
}

export type TenantRequestQuotaDecision =
  | Readonly<{
      ok: true;
      limit?: number;
      remaining?: number;
      resetAtMs?: number;
      headers: Readonly<Record<string, string>>;
    }>
  | Readonly<{
      ok: false;
      status: 429;
      code: 'quota_exceeded';
      error: string;
      limit: number;
      current: number;
      retryAfterSeconds: number;
      meter?: string;
      headers: Readonly<Record<string, string>>;
      body: Readonly<{
        error: string;
        code: 'quota_exceeded';
        limit: number;
        current: number;
        retryAfterSeconds: number;
        meter?: string;
      }>;
    }>;

function writeJsonResponse(res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...SECURITY_HEADERS,
    ...headers,
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
  });
  res.end(payload);
}

/**
 * Enforce per-tenant `apiRequestsPerMinute` and optional custom usage meters.
 * Returns a structured decision (`429 quota_exceeded` + `Retry-After` when denied)
 * and optionally writes the HTTP response when `input.res` is supplied.
 */
export async function enforceTenantRequestQuota(input: EnforceTenantRequestQuotaInput): Promise<TenantRequestQuotaDecision> {
  const nowMs = input.nowMs ?? Date.now();
  const cost = input.cost ?? 1;
  if (!Number.isSafeInteger(cost) || cost < 1) {
    throw new Error('Request quota cost must be a positive whole number.');
  }

  const limits = await resolveTenantQuotas(input.policy, input.tenantId);
  let rpmLimit: number | undefined;
  let rpmRemaining: number | undefined;
  let resetAtMs: number | undefined;

  if (limits.apiRequestsPerMinute !== undefined) {
    rpmLimit = limits.apiRequestsPerMinute;
    const bucket = Math.floor(nowMs / RPM_WINDOW_MS);
    const windowKey = `${input.tenantId}:${bucket}`;
    let count: number;
    let ttlMs: number;
    if (input.cache) {
      const scoped = scopedCache(input.cache, 'mistri:quota:rpm:');
      try {
        const res = await scoped.incr(windowKey, RPM_WINDOW_MS, cost);
        count = res.count;
        ttlMs = res.ttlMs;
      } catch (err) {
        if (err instanceof CacheUnavailable) {
          const retryAfterSeconds = 5;
          const error = 'Tenant request rate-limit backend is temporarily unavailable.';
          const headers = Object.freeze({
            ...SECURITY_HEADERS,
            'retry-after': String(retryAfterSeconds),
          });
          const body = Object.freeze({
            error,
            code: 'quota_exceeded' as const,
            limit: rpmLimit,
            current: rpmLimit,
            retryAfterSeconds,
          });
          if (input.res) writeJsonResponse(input.res, 429, body, headers);
          return Object.freeze({
            ok: false as const,
            status: 429 as const,
            code: 'quota_exceeded' as const,
            error,
            limit: rpmLimit,
            current: rpmLimit,
            retryAfterSeconds,
            headers,
            body,
          });
        }
        throw err;
      }
    } else {
      const res = incrementLocalRpm(windowKey, RPM_WINDOW_MS, cost, nowMs);
      count = res.count;
      ttlMs = res.ttlMs;
    }

    resetAtMs = nowMs + Math.max(0, ttlMs);
    if (count > rpmLimit) {
      const retryAfterSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
      const error = `This workspace has exceeded its API request quota (${rpmLimit.toLocaleString('en-US')} requests/minute).`;
      const headers = Object.freeze({
        ...SECURITY_HEADERS,
        'retry-after': String(retryAfterSeconds),
        'x-ratelimit-limit': String(rpmLimit),
        'x-ratelimit-remaining': '0',
      });
      const body = Object.freeze({
        error,
        code: 'quota_exceeded' as const,
        limit: rpmLimit,
        current: count,
        retryAfterSeconds,
      });
      if (input.res) writeJsonResponse(input.res, 429, body, headers);
      return Object.freeze({
        ok: false as const,
        status: 429 as const,
        code: 'quota_exceeded' as const,
        error,
        limit: rpmLimit,
        current: count,
        retryAfterSeconds,
        headers,
        body,
      });
    }
    rpmRemaining = Math.max(0, rpmLimit - count);
  }

  if (input.meter) {
    const meterDecision = await checkMeterQuota(
      input.policy,
      input.tenantId,
      input.meter.name,
      input.meter.currentUsage,
      input.meter.addingUsage ?? 1,
    );
    if (!meterDecision.ok) {
      const retryAfterSeconds = Math.max(1, Math.floor(input.meter.retryAfterSeconds ?? 60));
      const headers = Object.freeze({
        ...SECURITY_HEADERS,
        'retry-after': String(retryAfterSeconds),
      });
      const body = Object.freeze({
        error: meterDecision.error,
        code: 'quota_exceeded' as const,
        meter: input.meter.name,
        limit: meterDecision.limit,
        current: meterDecision.current,
        retryAfterSeconds,
      });
      if (input.res) writeJsonResponse(input.res, 429, body, headers);
      return Object.freeze({
        ok: false as const,
        status: 429 as const,
        code: 'quota_exceeded' as const,
        error: meterDecision.error,
        meter: input.meter.name,
        limit: meterDecision.limit,
        current: meterDecision.current,
        retryAfterSeconds,
        headers,
        body,
      });
    }
  }

  const headers = Object.freeze({
    ...(rpmLimit !== undefined ? { 'x-ratelimit-limit': String(rpmLimit) } : {}),
    ...(rpmRemaining !== undefined ? { 'x-ratelimit-remaining': String(rpmRemaining) } : {}),
  });
  return Object.freeze({
    ok: true as const,
    ...(rpmLimit !== undefined ? { limit: rpmLimit } : {}),
    ...(rpmRemaining !== undefined ? { remaining: rpmRemaining } : {}),
    ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    headers,
  });
}

export interface EnforceTenantUploadQuotaInput {
  readonly policy: TenantQuotaPolicy | undefined;
  readonly tenantId: string;
  /** Currently stored bytes attributed to `tenantId`. */
  readonly usedBytes: number;
  /** Byte size of the upload about to be committed. */
  readonly addingBytes: number;
  /** Optional `ServerResponse` to automatically write `413 storage_quota_exceeded` when denied. */
  readonly res?: ServerResponse;
}

export type TenantUploadQuotaDecision =
  | Readonly<{ ok: true; limit?: number; remaining?: number }>
  | Readonly<{
      ok: false;
      status: 413;
      code: 'storage_quota_exceeded';
      error: string;
      limit: number;
      current: number;
      addingBytes: number;
      headers: Readonly<Record<string, string>>;
      body: Readonly<{
        error: string;
        code: 'storage_quota_exceeded';
        limit: number;
        current: number;
        addingBytes: number;
      }>;
    }>;

/**
 * Enforce `maxStorageBytes` before committing an upload or presigning a bucket PUT.
 * Returns structured `413 storage_quota_exceeded` when the upload would exceed the tenant's ceiling.
 */
export async function enforceTenantUploadQuota(input: EnforceTenantUploadQuotaInput): Promise<TenantUploadQuotaDecision> {
  if (!Number.isSafeInteger(input.usedBytes) || input.usedBytes < 0) {
    throw new Error('usedBytes must be a non-negative whole number.');
  }
  if (!Number.isSafeInteger(input.addingBytes) || input.addingBytes < 0) {
    throw new Error('addingBytes must be a non-negative whole number.');
  }
  const decision = await checkStorageQuota(input.policy, input.tenantId, input.usedBytes, input.addingBytes);
  if (decision.ok) {
    return Object.freeze({
      ok: true as const,
      ...(decision.limit !== undefined ? { limit: decision.limit } : {}),
      ...(decision.remaining !== undefined ? { remaining: decision.remaining } : {}),
    });
  }
  const headers = Object.freeze({ ...SECURITY_HEADERS });
  const body = Object.freeze({
    error: decision.error,
    code: 'storage_quota_exceeded' as const,
    limit: decision.limit,
    current: decision.current,
    addingBytes: input.addingBytes,
  });
  if (input.res) writeJsonResponse(input.res, 413, body, headers);
  return Object.freeze({
    ok: false as const,
    status: 413 as const,
    code: 'storage_quota_exceeded' as const,
    error: decision.error,
    limit: decision.limit,
    current: decision.current,
    addingBytes: input.addingBytes,
    headers,
    body,
  });
}

export interface BillingWebhookHandlerOptions extends BillingQuotaSyncOptions {
  /** Header name carrying the HMAC signature (defaults to checking `x-mistri-signature` and `stripe-signature`). */
  readonly signatureHeader?: string;
  /** Optional distributed `CacheStore` for cross-pod webhook replay deduplication. */
  readonly replayCache?: CacheStore;
  /** Replay deduplication window in ms (default `max(toleranceSeconds * 1000, 300_000)`). */
  readonly replayWindowMs?: number;
  /** Maximum accepted request body bytes (default 256 KiB). */
  readonly maxBodyBytes?: number;
  /** Optional clock override in ms (default `Date.now()`). */
  readonly now?: () => number;
}

class WebhookReadError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new WebhookReadError(413, 'payload_too_large', `Billing webhook payload exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function verifySignaturePrecheck(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSeconds: number,
  nowMs: number,
): { ok: true } | { ok: false; code: 'missing_signature' | 'timestamp_out_of_range' | 'invalid_signature'; error: string } {
  const trimmed = signatureHeader?.trim();
  if (!trimmed || !secret) {
    return { ok: false, code: 'missing_signature', error: 'Billing webhook signature header is required.' };
  }
  let signedPayload = rawBody;
  let providedHex = '';
  if (trimmed.includes('t=') && trimmed.includes('v1=')) {
    const parts = Object.fromEntries(
      trimmed.split(',').map((segment) => {
        const idx = segment.indexOf('=');
        return idx === -1 ? [segment.trim(), ''] : [segment.slice(0, idx).trim(), segment.slice(idx + 1).trim()];
      }),
    );
    const ts = Number(parts.t);
    if (!Number.isFinite(ts) || Math.abs(Math.floor(nowMs / 1000) - ts) > toleranceSeconds) {
      return {
        ok: false,
        code: 'timestamp_out_of_range',
        error: 'Billing webhook timestamp is outside the allowed tolerance window.',
      };
    }
    signedPayload = `${parts.t}.${rawBody}`;
    providedHex = parts.v1 ?? '';
  } else {
    providedHex = trimmed.replace(/^sha256=/i, '');
  }
  if (!HEX_SHA256_RE.test(providedHex)) {
    return { ok: false, code: 'invalid_signature', error: 'Billing webhook signature verification failed.' };
  }
  const expectedHex = createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
  const a = Buffer.from(providedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, code: 'invalid_signature', error: 'Billing webhook signature verification failed.' };
  }
  return { ok: true };
}

/**
 * Wrap `createBillingQuotaSync` into a hardened HTTP webhook handler with
 * constant-time HMAC-SHA256 verification, timestamp & duplicate replay protection,
 * and immediate tenant quota cache invalidation.
 */
export function createBillingWebhookHandler(
  options: BillingWebhookHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const sync = createBillingQuotaSync(options);
  const toleranceSeconds = options.toleranceSeconds ?? 300;
  const replayWindowMs = options.replayWindowMs ?? Math.max(toleranceSeconds * 1000, 300_000);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_BILLING_MAX_BODY_BYTES;
  const now = options.now ?? (() => Date.now());
  const localReplay = new Map<string, number>();
  const inFlight = new Set<string>();
  const distributedReplay = options.replayCache ? scopedCache(options.replayCache, 'mistri:billing:replay:') : null;

  const isReplay = async (key: string, nowMs: number): Promise<boolean> => {
    if (inFlight.has(key)) return true;
    const localExp = localReplay.get(key);
    if (localExp !== undefined) {
      if (localExp > nowMs) return true;
      localReplay.delete(key);
    }
    if (distributedReplay) {
      try {
        const hit = await distributedReplay.get(key);
        if (hit !== undefined) return true;
      } catch {
        // Fall back to local replay set if distributed cache is transiently unreachable.
      }
    }
    return false;
  };

  const recordReplay = async (key: string, nowMs: number): Promise<void> => {
    if (localReplay.size >= MAX_LOCAL_REPLAY_ENTRIES) {
      for (const [k, exp] of localReplay) {
        if (exp <= nowMs) localReplay.delete(k);
        if (localReplay.size < MAX_LOCAL_REPLAY_ENTRIES) break;
      }
      while (localReplay.size >= MAX_LOCAL_REPLAY_ENTRIES) {
        const oldest = localReplay.keys().next().value;
        if (oldest === undefined) break;
        localReplay.delete(oldest);
      }
    }
    localReplay.set(key, nowMs + replayWindowMs);
    if (distributedReplay) {
      await distributedReplay.set(key, '1', replayWindowMs).catch(() => {});
    }
  };

  const readSignatureHeader = (req: IncomingMessage): string | undefined => {
    if (options.signatureHeader) {
      const value = req.headers[options.signatureHeader.toLowerCase()];
      return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined;
    }
    for (const candidate of ['x-mistri-signature', 'stripe-signature']) {
      const value = req.headers[candidate];
      if (typeof value === 'string' && value.trim()) return value;
      if (Array.isArray(value) && value[0]?.trim()) return value[0];
    }
    return undefined;
  };

  return async function handleBillingWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
      writeJsonResponse(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'POST' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRawBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof WebhookReadError) {
        writeJsonResponse(res, err.status, { error: err.message, code: err.code }, {});
        return;
      }
      writeJsonResponse(res, 400, { error: 'Failed to read request body.', code: 'invalid_request' }, {});
      return;
    }

    const nowMs = now();
    const signatureHeader = readSignatureHeader(req);
    const verified = verifySignaturePrecheck(rawBody, signatureHeader, options.secret, toleranceSeconds, nowMs);
    if (!verified.ok) {
      writeJsonResponse(res, 401, { error: verified.error, code: verified.code }, {});
      return;
    }

    let eventId: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      if (typeof parsed.id === 'string' && parsed.id.trim().length > 0) {
        eventId = parsed.id.trim();
      }
    } catch {
      writeJsonResponse(res, 400, { error: 'Billing webhook body is not valid JSON.', code: 'invalid_json' }, {});
      return;
    }

    const replayKey = createHash('sha256')
      .update(eventId ? `id:${eventId}` : `sig:${signatureHeader!}\0${rawBody}`)
      .digest('hex');

    if (await isReplay(replayKey, nowMs)) {
      writeJsonResponse(res, 409, { error: 'Duplicate billing webhook delivery rejected.', code: 'webhook_replay' }, {});
      return;
    }

    inFlight.add(replayKey);
    try {
      const applied: BillingQuotaEvent | null = await sync.handleWebhook(rawBody, signatureHeader, nowMs);
      await recordReplay(replayKey, nowMs);
      if (!applied) {
        writeJsonResponse(res, 200, { ok: true, applied: false }, {});
        return;
      }
      writeJsonResponse(
        res,
        200,
        {
          ok: true,
          applied: true,
          tenantId: applied.tenantId,
          plan: applied.plan,
          limits: applied.limits,
        },
        {},
      );
    } catch (err) {
      writeJsonResponse(
        res,
        500,
        { error: err instanceof Error ? err.message : 'Billing webhook processing failed.', code: 'billing_sync_failed' },
        {},
      );
    } finally {
      inFlight.delete(replayKey);
    }
  };
}
