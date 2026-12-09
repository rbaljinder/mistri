/**
 * General declarative tenant quota hooks (`policy.quotas`), extending tenant
 * policy entitlements beyond AI token/decision caps to seats, file storage,
 * and per-tenant API rate tiers.
 *
 * Evaluated fail-closed: invalid quota values or throwing dynamic resolvers
 * never silently grant unlimited capacity.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { captureTenantData, denyTenant, tenantRecord } from '@mistriwork/engine/server/evidence.js';

export interface TenantQuotaLimits {
  /** Maximum active seats / memberships allowed in one tenant. */
  readonly maxSeats?: number;
  /** Maximum cumulative file storage bytes allowed in one tenant. */
  readonly maxStorageBytes?: number;
  /** Per-tenant API requests-per-minute ceiling passed into `ApiAdmission`. */
  readonly apiRequestsPerMinute?: number;
  /** Optional named usage-meter ceilings (for example `{ aiTokensPerMonth: 500_000, jobsPerDay: 1_000 }`). */
  readonly meters?: Readonly<Record<string, number>>;
}

export interface TenantQuotaPolicy extends TenantQuotaLimits {
  /** Optional dynamic resolver returning per-tenant quota overrides (e.g. by subscription tier). */
  readonly resolve?: (tenantId: string) => TenantQuotaLimits | undefined | Promise<TenantQuotaLimits | undefined>;
}

/** Optional distributed cache seam (compatible with Mistri `SharedCache` / Valkey) for cross-pod quota sync. */
export interface TenantQuotaCacheBackend {
  get(key: string): Promise<string | null | undefined>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  delete?(key: string): Promise<void>;
}

const MAX_SEATS_CEILING = 1_000_000;
const MAX_STORAGE_CEILING = Number.MAX_SAFE_INTEGER;
const MAX_API_RPM_CEILING = 1_000_000;
const METER_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

function positiveInt(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    return denyTenant(new Error(`The tenant policy's quotas.${field} must be a whole number from 1 to ${max}.`));
  }
  return value;
}

function captureMeters(raw: unknown): Readonly<Record<string, number>> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || isProxy(raw)) {
    return denyTenant(new Error("The tenant policy's quotas.meters must be an object mapping meter names to positive integers."));
  }
  const out: Record<string, number> = {};
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || !METER_NAME_RE.test(key)) {
      return denyTenant(new Error(`The tenant policy's quotas.meters has invalid meter name "${String(key)}".`));
    }
    const val = (raw as Record<string, unknown>)[key];
    const limit = positiveInt(val, `meters.${key}`, Number.MAX_SAFE_INTEGER);
    if (limit !== undefined) out[key] = limit;
  }
  return Object.freeze(out);
}

/** Validate and freeze a `policy.quotas` section inside `defineAppTenantPolicy`. */
export function captureQuotaPolicy(input: unknown): TenantQuotaPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input) || isProxy(input)) {
    denyTenant(new Error("The tenant policy's quotas must be an object."));
  }
  const raw = input as Record<string, unknown>;
  const allowed = ['maxSeats', 'maxStorageBytes', 'apiRequestsPerMinute', 'meters', 'resolve'];
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      denyTenant(new Error(`The tenant policy's quotas takes no "${String(key)}".`));
    }
  }
  let resolveFn: TenantQuotaPolicy['resolve'];
  if (Object.hasOwn(raw, 'resolve') && raw.resolve !== undefined) {
    if (typeof raw.resolve !== 'function' || isProxy(raw.resolve)) {
      denyTenant(new Error("The tenant policy's quotas.resolve must be a function."));
    }
    resolveFn = raw.resolve as TenantQuotaPolicy['resolve'];
  }
  const staticPart: Record<string, unknown> = {};
  for (const key of ['maxSeats', 'maxStorageBytes', 'apiRequestsPerMinute', 'meters']) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) staticPart[key] = raw[key];
  }
  const captured = captureTenantData(staticPart);
  tenantRecord(captured, ['maxSeats', 'maxStorageBytes', 'apiRequestsPerMinute', 'meters']);
  const maxSeats = positiveInt(captured.maxSeats, 'maxSeats', MAX_SEATS_CEILING);
  const maxStorageBytes = positiveInt(captured.maxStorageBytes, 'maxStorageBytes', MAX_STORAGE_CEILING);
  const apiRequestsPerMinute = positiveInt(captured.apiRequestsPerMinute, 'apiRequestsPerMinute', MAX_API_RPM_CEILING);
  const meters = captureMeters(captured.meters);
  return Object.freeze({
    ...(maxSeats !== undefined ? { maxSeats } : {}),
    ...(maxStorageBytes !== undefined ? { maxStorageBytes } : {}),
    ...(apiRequestsPerMinute !== undefined ? { apiRequestsPerMinute } : {}),
    ...(meters !== undefined ? { meters } : {}),
    ...(resolveFn ? { resolve: resolveFn } : {}),
  });
}

const EMPTY_LIMITS: TenantQuotaLimits = Object.freeze({});
const STATIC_LIMITS_CACHE = new WeakMap<TenantQuotaPolicy, TenantQuotaLimits>();
const DYNAMIC_QUOTA_TTL_MS = 5_000;
const DYNAMIC_QUOTA_MAX_ENTRIES = 4_096;
const DISTRIBUTED_KEY_PREFIX = 'mistri:tenant:quotas:';

interface DynamicQuotaCache {
  readonly values: Map<string, { readonly limits: TenantQuotaLimits; readonly expiresAt: number }>;
  readonly inFlight: Map<string, Promise<TenantQuotaLimits>>;
}

const DYNAMIC_QUOTA_CACHE = new WeakMap<TenantQuotaPolicy, DynamicQuotaCache>();
let distributedCache: TenantQuotaCacheBackend | null = null;

/** Attach an optional distributed cache (such as Valkey `SharedCache`) for cross-replica quota caching and invalidation. */
export function configureTenantQuotaCache(backend: TenantQuotaCacheBackend | null): void {
  distributedCache = backend;
}

/** Immediately evict cached dynamic quota limits for `tenantId` (local L1 and optional distributed L2). */
export async function invalidateTenantQuotas(policy: TenantQuotaPolicy | undefined, tenantId: string): Promise<void> {
  if (policy) {
    DYNAMIC_QUOTA_CACHE.get(policy)?.values.delete(tenantId);
  }
  if (distributedCache?.delete) {
    await distributedCache.delete(`${DISTRIBUTED_KEY_PREFIX}${tenantId}`).catch(() => {});
  }
}

function quotaCacheFor(policy: TenantQuotaPolicy): DynamicQuotaCache {
  let cache = DYNAMIC_QUOTA_CACHE.get(policy);
  if (!cache) {
    cache = { values: new Map(), inFlight: new Map() };
    DYNAMIC_QUOTA_CACHE.set(policy, cache);
  }
  return cache;
}

/** Resolve effective quota limits for a tenant (static defaults overridden by optional `resolve(tenantId)`). */
export async function resolveTenantQuotas(policy: TenantQuotaPolicy | undefined, tenantId: string): Promise<TenantQuotaLimits> {
  if (!policy) return EMPTY_LIMITS;
  if (!policy.resolve) {
    let cached = STATIC_LIMITS_CACHE.get(policy);
    if (!cached) {
      cached = Object.freeze({
        ...(policy.maxSeats !== undefined ? { maxSeats: policy.maxSeats } : {}),
        ...(policy.maxStorageBytes !== undefined ? { maxStorageBytes: policy.maxStorageBytes } : {}),
        ...(policy.apiRequestsPerMinute !== undefined ? { apiRequestsPerMinute: policy.apiRequestsPerMinute } : {}),
        ...(policy.meters !== undefined ? { meters: policy.meters } : {}),
      });
      STATIC_LIMITS_CACHE.set(policy, cached);
    }
    return cached;
  }

  const cache = quotaCacheFor(policy);
  const now = Date.now();
  const hit = cache.values.get(tenantId);
  if (hit && hit.expiresAt > now) return hit.limits;
  if (hit) cache.values.delete(tenantId);

  const pending = cache.inFlight.get(tenantId);
  if (pending) return pending;

  const resolveFn = policy.resolve;
  const run = (async (): Promise<TenantQuotaLimits> => {
    if (distributedCache) {
      try {
        const raw = await distributedCache.get(`${DISTRIBUTED_KEY_PREFIX}${tenantId}`);
        if (typeof raw === 'string' && raw.length > 0) {
          const parsed = JSON.parse(raw) as TenantQuotaLimits;
          const limits = Object.freeze({
            ...(parsed.maxSeats !== undefined ? { maxSeats: parsed.maxSeats } : {}),
            ...(parsed.maxStorageBytes !== undefined ? { maxStorageBytes: parsed.maxStorageBytes } : {}),
            ...(parsed.apiRequestsPerMinute !== undefined ? { apiRequestsPerMinute: parsed.apiRequestsPerMinute } : {}),
            ...(parsed.meters !== undefined ? { meters: Object.freeze({ ...parsed.meters }) } : {}),
          });
          cache.values.set(tenantId, { limits, expiresAt: Date.now() + DYNAMIC_QUOTA_TTL_MS });
          return limits;
        }
      } catch {
        // Fall through to live resolver on cache deserialization or transport failure.
      }
    }

    let dynamic: TenantQuotaLimits | undefined;
    const resolved = await resolveFn(tenantId);
    if (resolved !== undefined) {
      if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved) || isProxy(resolved)) {
        throw new Error('Tenant quota resolver returned an invalid limits object.');
      }
      dynamic = {
        ...(resolved.maxSeats !== undefined ? { maxSeats: positiveInt(resolved.maxSeats, 'maxSeats', MAX_SEATS_CEILING) } : {}),
        ...(resolved.maxStorageBytes !== undefined
          ? { maxStorageBytes: positiveInt(resolved.maxStorageBytes, 'maxStorageBytes', MAX_STORAGE_CEILING) }
          : {}),
        ...(resolved.apiRequestsPerMinute !== undefined
          ? { apiRequestsPerMinute: positiveInt(resolved.apiRequestsPerMinute, 'apiRequestsPerMinute', MAX_API_RPM_CEILING) }
          : {}),
        ...(resolved.meters !== undefined ? { meters: captureMeters(resolved.meters) } : {}),
      };
    }
    const mergedMeters =
      policy.meters || dynamic?.meters ? Object.freeze({ ...(policy.meters ?? {}), ...(dynamic?.meters ?? {}) }) : undefined;
    const limits = Object.freeze({
      ...((dynamic?.maxSeats ?? policy.maxSeats !== undefined) ? { maxSeats: dynamic?.maxSeats ?? policy.maxSeats } : {}),
      ...((dynamic?.maxStorageBytes ?? policy.maxStorageBytes !== undefined)
        ? { maxStorageBytes: dynamic?.maxStorageBytes ?? policy.maxStorageBytes }
        : {}),
      ...((dynamic?.apiRequestsPerMinute ?? policy.apiRequestsPerMinute !== undefined)
        ? { apiRequestsPerMinute: dynamic?.apiRequestsPerMinute ?? policy.apiRequestsPerMinute }
        : {}),
      ...(mergedMeters ? { meters: mergedMeters } : {}),
    });
    if (cache.values.size >= DYNAMIC_QUOTA_MAX_ENTRIES) {
      const oldest = cache.values.keys().next().value;
      if (oldest !== undefined) cache.values.delete(oldest);
    }
    cache.values.set(tenantId, { limits, expiresAt: Date.now() + DYNAMIC_QUOTA_TTL_MS });
    if (distributedCache) {
      await distributedCache.set(`${DISTRIBUTED_KEY_PREFIX}${tenantId}`, JSON.stringify(limits), DYNAMIC_QUOTA_TTL_MS).catch(() => {});
    }
    return limits;
  })().finally(() => {
    if (cache.inFlight.get(tenantId) === run) cache.inFlight.delete(tenantId);
  });

  cache.inFlight.set(tenantId, run);
  return run;
}

type QuotaDecision =
  | Readonly<{ ok: true; limit?: number; remaining?: number }>
  | Readonly<{
      ok: false;
      status: 403 | 413 | 429;
      code: 'seat_quota_exceeded' | 'storage_quota_exceeded' | 'meter_quota_exceeded';
      error: string;
      limit: number;
      current: number;
    }>;

/** Enforce `maxSeats` before issuing a tenant invitation or granting a new membership. */
export async function checkSeatQuota(
  policy: TenantQuotaPolicy | undefined,
  tenantId: string,
  currentSeats: number,
  addingSeats = 1,
): Promise<QuotaDecision> {
  const limits = await resolveTenantQuotas(policy, tenantId);
  if (limits.maxSeats === undefined) return Object.freeze({ ok: true });
  if (currentSeats + addingSeats > limits.maxSeats) {
    return Object.freeze({
      ok: false as const,
      status: 403 as const,
      code: 'seat_quota_exceeded' as const,
      error: `This workspace has reached its seat limit (${limits.maxSeats}).`,
      limit: limits.maxSeats,
      current: currentSeats,
    });
  }
  return Object.freeze({ ok: true, limit: limits.maxSeats, remaining: limits.maxSeats - (currentSeats + addingSeats) });
}

/** Enforce `maxStorageBytes` before accepting a file upload or presigning a direct bucket PUT. */
export async function checkStorageQuota(
  policy: TenantQuotaPolicy | undefined,
  tenantId: string,
  usedBytes: number,
  addingBytes: number,
): Promise<QuotaDecision> {
  const limits = await resolveTenantQuotas(policy, tenantId);
  if (limits.maxStorageBytes === undefined) return Object.freeze({ ok: true });
  if (usedBytes + addingBytes > limits.maxStorageBytes) {
    return Object.freeze({
      ok: false as const,
      status: 413 as const,
      code: 'storage_quota_exceeded' as const,
      error: `This upload exceeds the workspace storage quota (${limits.maxStorageBytes.toLocaleString('en-US')} bytes).`,
      limit: limits.maxStorageBytes,
      current: usedBytes,
    });
  }
  return Object.freeze({
    ok: true,
    limit: limits.maxStorageBytes,
    remaining: limits.maxStorageBytes - (usedBytes + addingBytes),
  });
}

/** Enforce a named custom usage meter (such as `aiTokensPerMonth` or `jobsPerDay`) for a tenant. */
export async function checkMeterQuota(
  policy: TenantQuotaPolicy | undefined,
  tenantId: string,
  meter: string,
  currentUsage: number,
  addingUsage = 1,
): Promise<QuotaDecision> {
  const limits = await resolveTenantQuotas(policy, tenantId);
  const limit = limits.meters?.[meter];
  if (limit === undefined) return Object.freeze({ ok: true });
  if (currentUsage + addingUsage > limit) {
    return Object.freeze({
      ok: false as const,
      status: 429 as const,
      code: 'meter_quota_exceeded' as const,
      error: `This workspace has reached its "${meter}" quota (${limit.toLocaleString('en-US')}).`,
      limit,
      current: currentUsage,
    });
  }
  return Object.freeze({ ok: true, limit, remaining: limit - (currentUsage + addingUsage) });
}

/** Resolve the per-minute API rate limit for a tenant, falling back to the App default. */
export async function tenantApiRateLimit(
  policy: TenantQuotaPolicy | undefined,
  tenantId: string,
  fallbackRequestsPerMinute: number,
): Promise<number> {
  const limits = await resolveTenantQuotas(policy, tenantId);
  return limits.apiRequestsPerMinute ?? fallbackRequestsPerMinute;
}

export interface BillingQuotaEvent {
  readonly tenantId: string;
  readonly plan: string;
  readonly limits: TenantQuotaLimits;
  readonly rawEvent: Readonly<Record<string, unknown>>;
}

export interface BillingQuotaSyncOptions {
  /** Shared HMAC-SHA256 webhook signing secret (Stripe `whsec_...` or generic HMAC secret). */
  readonly secret: string;
  /** Map a verified billing provider event JSON into `{ tenantId, plan, limits }`, or return `null` to ignore unrelated events. */
  readonly mapEvent: (payload: Readonly<Record<string, unknown>>) => { tenantId: string; plan: string; limits: TenantQuotaLimits } | null;
  /** Callback persisting the updated tenant plan/limits (e.g. into your subscription table). */
  readonly onUpdate: (event: BillingQuotaEvent) => Promise<void>;
  /** Optional `TenantQuotaPolicy` whose cached limits will be invalidated immediately after `onUpdate`. */
  readonly policy?: TenantQuotaPolicy;
  /** Max allowed signature timestamp skew in seconds (default 300s). */
  readonly toleranceSeconds?: number;
}

/**
 * Verify Stripe-style (`t=...,v1=...`) or hex HMAC-SHA256 billing webhook signatures, apply plan/quota updates,
 * and invalidate cached tenant quotas across replicas immediately.
 */
export function createBillingQuotaSync(options: BillingQuotaSyncOptions) {
  const toleranceSeconds = options.toleranceSeconds ?? 300;
  return Object.freeze({
    async handleWebhook(
      rawBody: string,
      signatureHeader: string | null | undefined,
      nowMs = Date.now(),
    ): Promise<BillingQuotaEvent | null> {
      if (!signatureHeader || !options.secret) {
        throw new Error('Billing webhook signature header and secret are required.');
      }
      const trimmed = signatureHeader.trim();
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
          throw new Error('Billing webhook timestamp is outside the allowed tolerance window.');
        }
        signedPayload = `${parts.t}.${rawBody}`;
        providedHex = parts.v1 ?? '';
      } else {
        providedHex = trimmed.replace(/^sha256=/i, '');
      }
      const expectedHex = createHmac('sha256', options.secret).update(signedPayload, 'utf8').digest('hex');
      const a = Buffer.from(providedHex, 'hex');
      const b = Buffer.from(expectedHex, 'hex');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new Error('Billing webhook signature verification failed.');
      }
      const payload = JSON.parse(rawBody) as Record<string, unknown>;
      const mapped = options.mapEvent(payload);
      if (!mapped) return null;
      const event: BillingQuotaEvent = Object.freeze({
        tenantId: mapped.tenantId,
        plan: mapped.plan,
        limits: Object.freeze({ ...mapped.limits }),
        rawEvent: Object.freeze(payload),
      });
      await options.onUpdate(event);
      await invalidateTenantQuotas(options.policy, mapped.tenantId);
      return event;
    },
  });
}
