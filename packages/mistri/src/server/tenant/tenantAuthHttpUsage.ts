/**
 * Configures the auto-mounted, admin-gated `GET /api/tenant/usage` HTTP
 * endpoint for `tenantAuthenticatedHttp.ts`, giving tenant administrators a
 * live self-serve view of their subscription plan/tier, API request and upload
 * storage quotas, custom usage meters, and a sanitized external billing portal
 * link.
 *
 * Security invariants:
 * - Requires an active authenticated session (`401` if signed out or expired).
 * - Enforces active tenant context and tenant-admin role (`403` for non-admins).
 * - Rejects cross-tenant `x-mistri-tenant` header mismatches (`403`).
 * - Always emits `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 * - Strictly validates `billingPortalUrl` (`https://` only, or loopback `http://`
 *   only when `allowLocalhost: true`), refusing `javascript:`, `data:`, and
 *   embedded credentials.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { scopedCache, type CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import { tenantHttpHeader } from './tenantHttp.js';
import { resolveTenantQuotas, type TenantQuotaPolicy } from './tenantQuotas.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

/** Default HTTP path for the self-serve tenant usage & billing endpoint. */
export const TENANT_USAGE_PATH = '/api/tenant/usage';

const RPM_WINDOW_MS = 60_000;
const RPM_CACHE_SCOPE = 'mistri:quota:rpm:';

const VALID_PLAN_STATUSES = new Set<TenantUsagePlanStatus>(['active', 'trialing', 'past_due', 'canceled']);

/** Subscription billing lifecycle state shown in the usage room. */
type TenantUsagePlanStatus = 'active' | 'trialing' | 'past_due' | 'canceled';

/** Subscription plan or tier descriptor returned by `/api/tenant/usage`. */
interface TenantUsagePlan {
  readonly id: string;
  readonly name: string;
  readonly status?: TenantUsagePlanStatus;
}

/** Live API request rate-limit window utilization. */
interface TenantUsageRequestQuota {
  readonly used: number;
  readonly limit: number;
  readonly windowMs?: number;
  readonly resetAt?: string;
}

/** Live upload/file storage utilization. */
interface TenantUsageUploadQuota {
  readonly usedBytes: number;
  readonly limitBytes: number;
  readonly count?: number;
}

/** Named custom usage meter reported alongside built-in request and upload quotas. */
interface TenantUsageMeter {
  readonly id: string;
  readonly label: string;
  readonly used: number;
  readonly limit?: number;
  readonly unit?: string;
  readonly resetAt?: string;
}

/** Daily AI USD budget utilization for a tenant when USD spend guardrails are configured. */
interface TenantUsageAiBudget {
  readonly spentUsdToday: number;
  readonly limitUsdPerDay: number;
  readonly percentUsed: number;
  readonly exceeded: boolean;
}

/** Structured JSON snapshot returned by `GET /api/tenant/usage`. */
export interface TenantUsageSnapshot {
  readonly tenantId: string;
  readonly plan: TenantUsagePlan;
  readonly quotas: {
    readonly requests?: TenantUsageRequestQuota;
    readonly uploads?: TenantUsageUploadQuota;
  };
  readonly aiBudget?: TenantUsageAiBudget;
  readonly meters: readonly TenantUsageMeter[];
  readonly billingPortalUrl: string | null;
  readonly observedAt: string;
}

/** Mount configuration for the self-serve `/api/tenant/usage` HTTP endpoint. */
export interface TenantUsageMountOptions {
  /** Mount the self-serve tenant usage & billing endpoint (default `true`). */
  readonly enabled?: boolean;
  /** Route path (default `'/api/tenant/usage'`). */
  readonly path?: string;
  /** Roles authorized to inspect tenant usage and billing details. */
  readonly adminRoles?: readonly string[];
  /** Static or per-tenant subscription plan/tier descriptor. */
  readonly plan?: TenantUsagePlan | ((tenantId: string) => TenantUsagePlan | Promise<TenantUsagePlan>);
  /** Optional external billing portal URL (`https://`, or loopback `http://` only when `allowLocalhost` is `true`). */
  readonly billingPortalUrl?: string | null | ((tenantId: string) => string | null | undefined | Promise<string | null | undefined>);
  /** Allow `http://localhost` / `http://127.0.0.1` billing portal URLs for local development/tests (default `false`). */
  readonly allowLocalhost?: boolean;
  /** Optional reader returning custom usage meters for `tenantId`. */
  readonly readMeters?: (tenantId: string) => readonly TenantUsageMeter[] | Promise<readonly TenantUsageMeter[]>;
  /** Optional override returning live API request quota usage for `tenantId`. */
  readonly readRequestUsage?: (
    tenantId: string,
    nowMs: number,
  ) =>
    | { readonly used: number; readonly limit?: number; readonly windowMs?: number; readonly resetAt?: string }
    | undefined
    | Promise<{ readonly used: number; readonly limit?: number; readonly windowMs?: number; readonly resetAt?: string } | undefined>;
  /** Optional override returning live file upload/storage usage for `tenantId`. */
  readonly readUploadUsage?: (
    tenantId: string,
  ) =>
    | number
    | { readonly usedBytes: number; readonly limitBytes?: number; readonly count?: number }
    | undefined
    | Promise<number | { readonly usedBytes: number; readonly limitBytes?: number; readonly count?: number } | undefined>;
  /** Optional reader returning today's AI USD spend and optional daily USD cap for `tenantId`. */
  readonly readAiBudget?: (
    tenantId: string,
    nowMs: number,
  ) =>
    | { readonly spentUsdToday: number; readonly limitUsdPerDay?: number }
    | undefined
    | Promise<{ readonly spentUsdToday: number; readonly limitUsdPerDay?: number } | undefined>;
  /** Optional default daily AI USD spend limit per tenant when `readAiBudget` omits `limitUsdPerDay`. */
  readonly aiUsdLimitPerDay?: number;
}

/** Dependencies injected into `createTenantAuthUsageHandler` by `tenantAuthenticatedHttp.ts` or tests. */
interface TenantAuthUsageDeps {
  readonly usageConfig?: TenantUsageMountOptions;
  readonly effectiveQuotaPolicy?: TenantQuotaPolicy;
  readonly quotaCache?: CacheStore;
  readonly usedStorageBytes?: (tenantId: string) => number | Promise<number>;
  readonly readAiBudget?: TenantUsageMountOptions['readAiBudget'];
  readonly aiUsdLimitPerDay?: number;
  readonly brandingEditors?: readonly string[];
  readonly domainEditors?: readonly string[];
  readonly enrollment?: Pick<TenantEnrollmentRuntime, 'discover'>;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly active?: () => void;
  readonly now?: () => number;
  readonly mappedHost?: (req: IncomingMessage) => TenantHostIntent | undefined;
  readonly resolveTenant?: (req: IncomingMessage, proof: VerifiedSessionInstance) => string | undefined | Promise<string | undefined>;
  readonly memberOf: (
    accountId: string,
    tenantId: string,
    environment: string,
  ) => Promise<Readonly<{ tenantId: string; membershipId: string; membershipVersion: string; roles: readonly string[] }> | null>;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strictly validate an external billing portal URL.
 * Accepts `https://` URLs without embedded credentials, and optionally permits
 * loopback `http://localhost` / `http://127.0.0.1` URLs when `allowLocalhost`
 * is explicitly enabled for local development. Rejects `javascript:`, `data:`,
 * plain `http://` remote hosts, control characters, and credentialed URLs.
 */
export function sanitizeBillingPortalUrl(raw: unknown, allowLocalhost = false): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrWhitespace(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (!parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;

  // Reject empty-userinfo `@` authorities such as `https://@billing.example.com`.
  const schemeSep = trimmed.indexOf('://');
  if (schemeSep === -1) return null;
  const authority = trimmed.slice(schemeSep + 3).split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('@')) return null;

  if (parsed.protocol === 'https:') {
    return parsed.href;
  }
  if (parsed.protocol === 'http:' && allowLocalhost === true && isLoopbackHost(parsed.hostname)) {
    return parsed.href;
  }
  return null;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function clampNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function humanizeMeterLabel(id: string): string {
  return id
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function normalizePlan(raw: TenantUsagePlan | undefined): TenantUsagePlan {
  if (!raw || typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.name !== 'string' || !raw.name.trim()) {
    return Object.freeze({ id: 'standard', name: 'Standard', status: 'active' as const });
  }
  const status = raw.status && VALID_PLAN_STATUSES.has(raw.status) ? raw.status : undefined;
  return Object.freeze({
    id: raw.id.trim(),
    name: raw.name.trim(),
    ...(status ? { status } : {}),
  });
}

type AuthOutcome =
  | { readonly kind: 'ok'; readonly tenantId: string; readonly actorId: string; readonly roles: readonly string[] }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'mismatch'; readonly error: string }
  | { readonly kind: 'forbidden'; readonly error: string };

/**
 * Create the admin-gated `GET /api/tenant/usage` HTTP handler following the
 * same wiring contract as `createTenantAuthCustomDomains`.
 */
export function createTenantAuthUsageHandler(deps: TenantAuthUsageDeps) {
  const { effectiveQuotaPolicy, quotaCache, usedStorageBytes, enrollment, verify, memberOf, resolveTenant } = deps;
  const active = deps.active ?? (() => {});
  const now = deps.now ?? (() => Date.now());
  const mappedHost = deps.mappedHost ?? (() => undefined);
  const usageConfig = deps.usageConfig ?? {};
  const enabled = usageConfig.enabled !== false;
  const path = (usageConfig.path ?? TENANT_USAGE_PATH).replace(/\/+$/, '') || TENANT_USAGE_PATH;
  const allowLocalhost = usageConfig.allowLocalhost === true;
  const adminRoles = new Set(
    usageConfig.adminRoles ?? [
      ...new Set(['admin', 'owner', 'tenant_admin', ...(deps.brandingEditors ?? []), ...(deps.domainEditors ?? [])]),
    ],
  );

  const authenticate = async (req: IncomingMessage, reqUrl: URL): Promise<AuthOutcome> => {
    const proof = await verify(req);
    active();
    if (!proof || proof.expiresAt <= now()) {
      return { kind: 'unauthorized' };
    }
    const expectedAccount = tenantHttpHeader(req, headers.account);
    if (expectedAccount !== undefined && expectedAccount !== proof.identity.id) {
      return { kind: 'unauthorized' };
    }

    const headerTenant = tenantHttpHeader(req, headers.tenant)?.trim() || undefined;
    const queryTenant = reqUrl.searchParams.get('tenantId')?.trim() || undefined;
    const hostTenant = mappedHost(req)?.tenant?.trim() || undefined;
    const resolvedActiveTenant = resolveTenant ? (await resolveTenant(req, proof))?.trim() || undefined : undefined;
    active();

    // Reject cross-tenant header / host / query / active-context mismatches fail-closed.
    if (headerTenant && hostTenant && headerTenant !== hostTenant) {
      return { kind: 'mismatch', error: 'Tenant header does not match the active tenant host.' };
    }
    if (headerTenant && queryTenant && headerTenant !== queryTenant) {
      return { kind: 'mismatch', error: 'Tenant header does not match the requested tenant.' };
    }
    if (queryTenant && hostTenant && queryTenant !== hostTenant) {
      return { kind: 'mismatch', error: 'Requested tenant does not match the active tenant host.' };
    }
    if (headerTenant && resolvedActiveTenant && headerTenant !== resolvedActiveTenant) {
      return { kind: 'mismatch', error: 'Tenant header does not match the active tenant context.' };
    }

    let tenantId = headerTenant ?? queryTenant ?? hostTenant ?? resolvedActiveTenant;
    if (tenantId === undefined && enrollment) {
      const found = await enrollment.discover(req);
      active();
      if (found.status !== 'ready' || found.memberships.length !== 1) {
        return { kind: 'unauthorized' };
      }
      tenantId = found.memberships[0]!.tenantId;
    }
    if (!tenantId) {
      return { kind: 'unauthorized' };
    }

    const member = await memberOf(proof.identity.id, tenantId, 'usage').catch(() => null);
    active();
    if (!member) {
      if (headerTenant) {
        return { kind: 'mismatch', error: 'Cross-tenant access denied.' };
      }
      return { kind: 'forbidden', error: 'Tenant administrator role required.' };
    }
    if (member.tenantId !== tenantId) {
      return { kind: 'mismatch', error: 'Tenant header does not match the active tenant membership.' };
    }
    return { kind: 'ok', tenantId: member.tenantId, actorId: proof.identity.id, roles: member.roles };
  };

  const handler = enabled
    ? async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
        if (pathname !== path) {
          return false;
        }

        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET' });
          return true;
        }

        let auth: AuthOutcome;
        try {
          auth = await authenticate(req, parsedUrl);
        } catch {
          sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
          return true;
        }

        if (auth.kind === 'unauthorized') {
          sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
          return true;
        }
        if (auth.kind === 'mismatch') {
          sendJson(res, 403, { error: auth.error, code: 'tenant_mismatch' });
          return true;
        }
        if (auth.kind === 'forbidden') {
          sendJson(res, 403, { error: auth.error, code: 'forbidden' });
          return true;
        }

        const isAdmin = Array.isArray(auth.roles) && auth.roles.some((role) => typeof role === 'string' && adminRoles.has(role));
        if (!isAdmin) {
          sendJson(res, 403, { error: 'Tenant administrator role required.', code: 'forbidden' });
          return true;
        }

        const tenantId = auth.tenantId;
        const nowMs = now();

        try {
          const limits = await resolveTenantQuotas(effectiveQuotaPolicy, tenantId);
          active();

          const rawPlan = typeof usageConfig.plan === 'function' ? await usageConfig.plan(tenantId) : usageConfig.plan;
          const plan = normalizePlan(rawPlan);

          // Request quota snapshot (live RPM cache counter or custom reader + policy ceiling).
          let requestsQuota: TenantUsageRequestQuota | undefined;
          const customRequestUsage = usageConfig.readRequestUsage ? await usageConfig.readRequestUsage(tenantId, nowMs) : undefined;
          if (customRequestUsage !== undefined) {
            const limit = customRequestUsage.limit ?? limits.apiRequestsPerMinute;
            if (limit !== undefined) {
              requestsQuota = Object.freeze({
                used: clampNonNegativeInt(customRequestUsage.used),
                limit: clampNonNegativeInt(limit),
                ...(customRequestUsage.windowMs !== undefined ? { windowMs: customRequestUsage.windowMs } : {}),
                ...(customRequestUsage.resetAt ? { resetAt: customRequestUsage.resetAt } : {}),
              });
            }
          } else if (limits.apiRequestsPerMinute !== undefined) {
            const bucket = Math.floor(nowMs / RPM_WINDOW_MS);
            const resetAt = new Date((bucket + 1) * RPM_WINDOW_MS).toISOString();
            let used = 0;
            if (quotaCache) {
              const rawCount = await scopedCache(quotaCache, RPM_CACHE_SCOPE)
                .get(`${tenantId}:${bucket}`)
                .catch(() => undefined);
              if (rawCount !== undefined) {
                used = clampNonNegativeInt(Number(rawCount));
              }
            }
            requestsQuota = Object.freeze({
              used,
              limit: limits.apiRequestsPerMinute,
              windowMs: RPM_WINDOW_MS,
              resetAt,
            });
          }

          // Upload / storage quota snapshot.
          let uploadsQuota: TenantUsageUploadQuota | undefined;
          const customUploadUsage = usageConfig.readUploadUsage ? await usageConfig.readUploadUsage(tenantId) : undefined;
          if (customUploadUsage !== undefined) {
            const isNumber = typeof customUploadUsage === 'number';
            const usedBytes = clampNonNegativeInt(isNumber ? customUploadUsage : customUploadUsage.usedBytes);
            const limitBytes = isNumber ? limits.maxStorageBytes : (customUploadUsage.limitBytes ?? limits.maxStorageBytes);
            const count = isNumber ? undefined : customUploadUsage.count;
            if (limitBytes !== undefined) {
              uploadsQuota = Object.freeze({
                usedBytes,
                limitBytes: clampNonNegativeInt(limitBytes),
                ...(count !== undefined ? { count: clampNonNegativeInt(count) } : {}),
              });
            }
          } else if (limits.maxStorageBytes !== undefined) {
            const rawUsed = usedStorageBytes ? await usedStorageBytes(tenantId) : 0;
            uploadsQuota = Object.freeze({
              usedBytes: clampNonNegativeInt(rawUsed),
              limitBytes: limits.maxStorageBytes,
            });
          }

          // Custom meters merged with policy.quotas.meters ceilings.
          const providedMeters = usageConfig.readMeters ? await usageConfig.readMeters(tenantId) : [];
          const seenMeterIds = new Set<string>();
          const meters: TenantUsageMeter[] = [];
          for (const meter of providedMeters) {
            if (!meter || typeof meter.id !== 'string' || !meter.id.trim()) continue;
            const id = meter.id.trim();
            seenMeterIds.add(id);
            const resolvedLimit = meter.limit ?? limits.meters?.[id];
            meters.push(
              Object.freeze({
                id,
                label: typeof meter.label === 'string' && meter.label.trim() ? meter.label.trim() : humanizeMeterLabel(id),
                used: clampNonNegativeInt(meter.used),
                ...(resolvedLimit !== undefined ? { limit: clampNonNegativeInt(resolvedLimit) } : {}),
                ...(typeof meter.unit === 'string' && meter.unit.trim() ? { unit: meter.unit.trim() } : {}),
                ...(typeof meter.resetAt === 'string' && meter.resetAt.trim() ? { resetAt: meter.resetAt.trim() } : {}),
              }),
            );
          }
          if (limits.meters) {
            for (const [meterId, meterLimit] of Object.entries(limits.meters)) {
              if (seenMeterIds.has(meterId)) continue;
              meters.push(
                Object.freeze({
                  id: meterId,
                  label: humanizeMeterLabel(meterId),
                  used: 0,
                  limit: meterLimit,
                }),
              );
            }
          }

          // Daily AI USD spend guardrail status when configured.
          let aiBudget: TenantUsageAiBudget | undefined;
          const aiReader = usageConfig.readAiBudget ?? deps.readAiBudget;
          const defaultAiLimit = usageConfig.aiUsdLimitPerDay ?? deps.aiUsdLimitPerDay;
          const rawAi = aiReader ? await aiReader(tenantId, nowMs) : undefined;
          const aiLimit = rawAi?.limitUsdPerDay ?? defaultAiLimit;
          if (typeof aiLimit === 'number' && Number.isFinite(aiLimit) && aiLimit > 0) {
            const rawSpent = rawAi?.spentUsdToday ?? 0;
            const spentUsdToday =
              typeof rawSpent === 'number' && Number.isFinite(rawSpent) && rawSpent > 0 ? Math.round(rawSpent * 1_000_000) / 1_000_000 : 0;
            const percentUsed = Math.min(100, Math.max(0, Math.round((spentUsdToday / aiLimit) * 100)));
            aiBudget = Object.freeze({
              spentUsdToday,
              limitUsdPerDay: Math.round(aiLimit * 1_000_000) / 1_000_000,
              percentUsed,
              exceeded: spentUsdToday >= aiLimit,
            });
          }

          const rawPortalUrl =
            typeof usageConfig.billingPortalUrl === 'function'
              ? await usageConfig.billingPortalUrl(tenantId)
              : usageConfig.billingPortalUrl;
          const billingPortalUrl = sanitizeBillingPortalUrl(rawPortalUrl, allowLocalhost);

          const snapshot: TenantUsageSnapshot = Object.freeze({
            tenantId,
            plan,
            quotas: Object.freeze({
              ...(requestsQuota ? { requests: requestsQuota } : {}),
              ...(uploadsQuota ? { uploads: uploadsQuota } : {}),
            }),
            ...(aiBudget ? { aiBudget } : {}),
            meters: Object.freeze(meters),
            billingPortalUrl,
            observedAt: new Date(nowMs).toISOString(),
          });

          sendJson(res, 200, snapshot);
          return true;
        } catch {
          sendJson(res, 500, { error: 'Unable to read tenant usage.', code: 'usage_unavailable' });
          return true;
        }
      }
    : undefined;

  return {
    usagePath: path,
    usageHandler: handler,
  };
}
