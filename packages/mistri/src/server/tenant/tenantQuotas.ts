/**
 * General declarative tenant quota hooks (`policy.quotas`), extending tenant
 * policy entitlements beyond AI token/decision caps to seats, file storage,
 * and per-tenant API rate tiers.
 *
 * Evaluated fail-closed: invalid quota values or throwing dynamic resolvers
 * never silently grant unlimited capacity.
 */
import { isProxy } from 'node:util/types';
import { captureTenantData, denyTenant, tenantRecord } from '@mistriwork/engine/server/evidence.js';

interface TenantQuotaLimits {
  /** Maximum active seats / memberships allowed in one tenant. */
  readonly maxSeats?: number;
  /** Maximum cumulative file storage bytes allowed in one tenant. */
  readonly maxStorageBytes?: number;
  /** Per-tenant API requests-per-minute ceiling passed into `ApiAdmission`. */
  readonly apiRequestsPerMinute?: number;
}

export interface TenantQuotaPolicy extends TenantQuotaLimits {
  /** Optional dynamic resolver returning per-tenant quota overrides (e.g. by subscription tier). */
  readonly resolve?: (tenantId: string) => TenantQuotaLimits | undefined | Promise<TenantQuotaLimits | undefined>;
}

const MAX_SEATS_CEILING = 1_000_000;
const MAX_STORAGE_CEILING = Number.MAX_SAFE_INTEGER;
const MAX_API_RPM_CEILING = 1_000_000;

function positiveInt(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    return denyTenant(new Error(`The tenant policy's quotas.${field} must be a whole number from 1 to ${max}.`));
  }
  return value;
}

/** Validate and freeze a `policy.quotas` section inside `defineAppTenantPolicy`. */
export function captureQuotaPolicy(input: unknown): TenantQuotaPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input) || isProxy(input)) {
    denyTenant(new Error("The tenant policy's quotas must be an object."));
  }
  const raw = input as Record<string, unknown>;
  const allowed = ['maxSeats', 'maxStorageBytes', 'apiRequestsPerMinute', 'resolve'];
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
  for (const key of ['maxSeats', 'maxStorageBytes', 'apiRequestsPerMinute']) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) staticPart[key] = raw[key];
  }
  const captured = captureTenantData(staticPart);
  tenantRecord(captured, ['maxSeats', 'maxStorageBytes', 'apiRequestsPerMinute']);
  const maxSeats = positiveInt(captured.maxSeats, 'maxSeats', MAX_SEATS_CEILING);
  const maxStorageBytes = positiveInt(captured.maxStorageBytes, 'maxStorageBytes', MAX_STORAGE_CEILING);
  const apiRequestsPerMinute = positiveInt(captured.apiRequestsPerMinute, 'apiRequestsPerMinute', MAX_API_RPM_CEILING);
  return Object.freeze({
    ...(maxSeats !== undefined ? { maxSeats } : {}),
    ...(maxStorageBytes !== undefined ? { maxStorageBytes } : {}),
    ...(apiRequestsPerMinute !== undefined ? { apiRequestsPerMinute } : {}),
    ...(resolveFn ? { resolve: resolveFn } : {}),
  });
}

const EMPTY_LIMITS: TenantQuotaLimits = Object.freeze({});
const STATIC_LIMITS_CACHE = new WeakMap<TenantQuotaPolicy, TenantQuotaLimits>();
const DYNAMIC_QUOTA_TTL_MS = 5_000;
const DYNAMIC_QUOTA_MAX_ENTRIES = 4_096;

interface DynamicQuotaCache {
  readonly values: Map<string, { readonly limits: TenantQuotaLimits; readonly expiresAt: number }>;
  readonly inFlight: Map<string, Promise<TenantQuotaLimits>>;
}

const DYNAMIC_QUOTA_CACHE = new WeakMap<TenantQuotaPolicy, DynamicQuotaCache>();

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
      };
    }
    const limits = Object.freeze({
      ...((dynamic?.maxSeats ?? policy.maxSeats !== undefined) ? { maxSeats: dynamic?.maxSeats ?? policy.maxSeats } : {}),
      ...((dynamic?.maxStorageBytes ?? policy.maxStorageBytes !== undefined)
        ? { maxStorageBytes: dynamic?.maxStorageBytes ?? policy.maxStorageBytes }
        : {}),
      ...((dynamic?.apiRequestsPerMinute ?? policy.apiRequestsPerMinute !== undefined)
        ? { apiRequestsPerMinute: dynamic?.apiRequestsPerMinute ?? policy.apiRequestsPerMinute }
        : {}),
    });
    if (cache.values.size >= DYNAMIC_QUOTA_MAX_ENTRIES) {
      const oldest = cache.values.keys().next().value;
      if (oldest !== undefined) cache.values.delete(oldest);
    }
    cache.values.set(tenantId, { limits, expiresAt: Date.now() + DYNAMIC_QUOTA_TTL_MS });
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
      status: 403 | 413;
      code: 'seat_quota_exceeded' | 'storage_quota_exceeded';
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

/** Resolve the per-minute API rate limit for a tenant, falling back to the App default. */
export async function tenantApiRateLimit(
  policy: TenantQuotaPolicy | undefined,
  tenantId: string,
  fallbackRequestsPerMinute: number,
): Promise<number> {
  const limits = await resolveTenantQuotas(policy, tenantId);
  return limits.apiRequestsPerMinute ?? fallbackRequestsPerMinute;
}
