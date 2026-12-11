/**
 * Wave 2 (v1.10.0) — Self-serve tenant usage, quotas, and billing portal
 * HTTP handler (`GET /api/tenant/usage`) and `sanitizeBillingPortalUrl`.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { describe, test, type TestContext } from 'node:test';
import { MemoryCacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { usageForm } from '../packages/mistri/src/shared/appViews.js';
import type { VerifiedSessionInstance } from '../packages/mistri/src/server/auth/auth.js';
import {
  TENANT_USAGE_PATH,
  createTenantAuthUsageHandler,
  sanitizeBillingPortalUrl,
  type TenantUsageSnapshot,
} from '../packages/mistri/src/server/tenant/tenantAuthHttpUsage.js';
import { enforceTenantRequestQuota, resetTenantRequestQuotaCounters } from '../packages/mistri/src/server/tenant/tenantQuotaEnforcement.js';
import { captureQuotaPolicy } from '../packages/mistri/src/server/tenant/tenantQuotas.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';

interface HttpAnswer {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}

async function startUsageServer(
  t: TestContext,
  handler: NonNullable<ReturnType<typeof createTenantAuthUsageHandler>['usageHandler']>,
): Promise<string> {
  const server: Server = createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found', code: 'not_found' }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

async function send(origin: string, path: string, init: { method?: string; headers?: Record<string, string> } = {}): Promise<HttpAnswer> {
  const res = await fetch(`${origin}${path}`, {
    method: init.method ?? 'GET',
    headers: init.headers,
  });
  const text = await res.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  return { status: res.status, headers: res.headers, body };
}

function makeSession(accountId: string, expiresAt: number): VerifiedSessionInstance {
  return {
    identity: {
      id: accountId,
      who: `${accountId}@example.test`,
      emailVerified: true,
    },
    expiresAt,
  } as unknown as VerifiedSessionInstance;
}

describe('sanitizeBillingPortalUrl', () => {
  test('accepts clean https:// URLs and rejects unsafe schemes, plain remote http, and embedded credentials', () => {
    assert.equal(
      sanitizeBillingPortalUrl('https://billing.stripe.com/p/session/test_123?locale=en'),
      'https://billing.stripe.com/p/session/test_123?locale=en',
    );
    assert.equal(sanitizeBillingPortalUrl('  https://portal.example.com/billing  '), 'https://portal.example.com/billing');

    // Unsafe schemes refused
    assert.equal(sanitizeBillingPortalUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeBillingPortalUrl('JAVASCRIPT:alert(1)'), null);
    assert.equal(sanitizeBillingPortalUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(sanitizeBillingPortalUrl('vbscript:msgbox(1)'), null);
    assert.equal(sanitizeBillingPortalUrl('file:///etc/passwd'), null);

    // Non-HTTPS remote URLs refused even when allowLocalhost is true
    assert.equal(sanitizeBillingPortalUrl('http://evil.com/billing'), null);
    assert.equal(sanitizeBillingPortalUrl('http://evil.com/billing', true), null);

    // Loopback http:// refused by default, permitted only when explicitly allowed for local dev
    assert.equal(sanitizeBillingPortalUrl('http://127.0.0.1:4100/portal'), null);
    assert.equal(sanitizeBillingPortalUrl('http://localhost:4100/portal'), null);
    assert.equal(sanitizeBillingPortalUrl('http://127.0.0.1:4100/portal', true), 'http://127.0.0.1:4100/portal');
    assert.equal(sanitizeBillingPortalUrl('http://localhost:4100/portal', true), 'http://localhost:4100/portal');

    // Embedded credentials and empty userinfo `@` refused
    assert.equal(sanitizeBillingPortalUrl('https://user:secret@billing.example.com/portal'), null);
    assert.equal(sanitizeBillingPortalUrl('https://user@billing.example.com/portal'), null);
    assert.equal(sanitizeBillingPortalUrl('https://@billing.example.com/portal'), null);

    // Malformed / non-string / control characters refused
    assert.equal(sanitizeBillingPortalUrl(null), null);
    assert.equal(sanitizeBillingPortalUrl(undefined), null);
    assert.equal(sanitizeBillingPortalUrl(42), null);
    assert.equal(sanitizeBillingPortalUrl(''), null);
    assert.equal(sanitizeBillingPortalUrl('https://billing.example.com/\nheader'), null);
  });
});

describe('createTenantAuthUsageHandler', () => {
  test('enforces 401 anonymous, 403 non-admin, 403 cross-tenant header mismatch, and 405 non-GET with no-store & nosniff', async (t) => {
    const fixedNow = Date.UTC(2026, 11, 11, 17, 30, 15);
    const sessions = new Map<string, VerifiedSessionInstance>([
      ['admin-token', makeSession('acct-admin', fixedNow + 60_000)],
      ['member-token', makeSession('acct-member', fixedNow + 60_000)],
      ['expired-token', makeSession('acct-expired', fixedNow - 1_000)],
    ]);

    const { usagePath, usageHandler } = createTenantAuthUsageHandler({
      now: () => fixedNow,
      verify: async (req: IncomingMessage) => {
        const token = req.headers['x-test-session'];
        return typeof token === 'string' ? (sessions.get(token) ?? null) : null;
      },
      mappedHost: (req: IncomingMessage) => {
        const host = req.headers['x-test-mapped-tenant'];
        return typeof host === 'string' ? { host: `${host}.example.test`, app: 'usage-test', tenant: host } : undefined;
      },
      memberOf: async (accountId, tenantId) => {
        if (accountId === 'acct-admin' && tenantId === 'north') {
          return { tenantId: 'north', membershipId: 'm-admin', membershipVersion: '1', roles: ['admin'] };
        }
        if (accountId === 'acct-member' && tenantId === 'north') {
          return { tenantId: 'north', membershipId: 'm-member', membershipVersion: '1', roles: ['member'] };
        }
        return null;
      },
    });

    assert.equal(usagePath, TENANT_USAGE_PATH);
    assert(usageHandler);
    const origin = await startUsageServer(t, usageHandler);

    // 401 anonymous
    const anon = await send(origin, TENANT_USAGE_PATH);
    assert.equal(anon.status, 401);
    assert.equal(anon.body.code, 'unauthorized');
    assert.equal(anon.headers.get('cache-control'), 'no-store');
    assert.equal(anon.headers.get('x-content-type-options'), 'nosniff');

    // 401 expired session
    const expired = await send(origin, TENANT_USAGE_PATH, {
      headers: {
        'x-test-session': 'expired-token',
        [TENANT_HTTP_HEADERS.tenant]: 'north',
      },
    });
    assert.equal(expired.status, 401);
    assert.equal(expired.headers.get('cache-control'), 'no-store');
    assert.equal(expired.headers.get('x-content-type-options'), 'nosniff');

    // 403 non-admin
    const nonAdmin = await send(origin, TENANT_USAGE_PATH, {
      headers: {
        'x-test-session': 'member-token',
        [TENANT_HTTP_HEADERS.tenant]: 'north',
      },
    });
    assert.equal(nonAdmin.status, 403);
    assert.equal(nonAdmin.body.code, 'forbidden');
    assert.equal(nonAdmin.headers.get('cache-control'), 'no-store');
    assert.equal(nonAdmin.headers.get('x-content-type-options'), 'nosniff');

    // 403 cross-tenant x-mistri-tenant mismatch against active mapped tenant host
    const hostMismatch = await send(origin, TENANT_USAGE_PATH, {
      headers: {
        'x-test-session': 'admin-token',
        'x-test-mapped-tenant': 'north',
        [TENANT_HTTP_HEADERS.tenant]: 'south',
      },
    });
    assert.equal(hostMismatch.status, 403);
    assert.equal(hostMismatch.body.code, 'tenant_mismatch');
    assert.equal(hostMismatch.headers.get('cache-control'), 'no-store');
    assert.equal(hostMismatch.headers.get('x-content-type-options'), 'nosniff');

    // 403 cross-tenant x-mistri-tenant targeting a tenant where caller has no membership
    const crossTenant = await send(origin, TENANT_USAGE_PATH, {
      headers: {
        'x-test-session': 'admin-token',
        [TENANT_HTTP_HEADERS.tenant]: 'south',
      },
    });
    assert.equal(crossTenant.status, 403);
    assert.equal(crossTenant.body.code, 'tenant_mismatch');
    assert.equal(crossTenant.headers.get('cache-control'), 'no-store');
    assert.equal(crossTenant.headers.get('x-content-type-options'), 'nosniff');

    // 405 on POST
    const postRes = await send(origin, TENANT_USAGE_PATH, {
      method: 'POST',
      headers: {
        'x-test-session': 'admin-token',
        [TENANT_HTTP_HEADERS.tenant]: 'north',
      },
    });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.body.code, 'method_not_allowed');
    assert.equal(postRes.headers.get('allow'), 'GET');
    assert.equal(postRes.headers.get('cache-control'), 'no-store');
    assert.equal(postRes.headers.get('x-content-type-options'), 'nosniff');

    // Unrelated route falls through cleanly (404 from outer server)
    const other = await send(origin, '/api/tenant/other');
    assert.equal(other.status, 404);
  });

  test('returns 200 live tenant-admin snapshot reading quota counters, upload storage, custom meters, and sanitized billing portal URL', async (t) => {
    resetTenantRequestQuotaCounters();
    const fixedNow = Date.UTC(2026, 11, 11, 17, 30, 15);
    const quotaCache = new MemoryCacheStore(128, () => fixedNow);
    t.after(async () => {
      await quotaCache.close();
    });

    const policy = captureQuotaPolicy({
      apiRequestsPerMinute: 120,
      maxStorageBytes: 100_000_000,
      meters: {
        aiTokensPerMonth: 500_000,
        jobsPerDay: 1_000,
      },
    });

    // Increment live request quota counter via enforceTenantRequestQuota
    const req1 = await enforceTenantRequestQuota({
      policy,
      tenantId: 'north',
      cache: quotaCache,
      cost: 3,
      nowMs: fixedNow,
    });
    assert.equal(req1.ok, true);
    const req2 = await enforceTenantRequestQuota({
      policy,
      tenantId: 'north',
      cache: quotaCache,
      cost: 2,
      nowMs: fixedNow,
    });
    assert.equal(req2.ok, true);

    const { usageHandler } = createTenantAuthUsageHandler({
      now: () => fixedNow,
      effectiveQuotaPolicy: policy,
      quotaCache,
      usedStorageBytes: async (tenantId) => (tenantId === 'north' ? 42_000_000 : 0),
      verify: async () => makeSession('acct-admin', fixedNow + 60_000),
      memberOf: async (_acct, tenantId) =>
        tenantId === 'north' ? { tenantId: 'north', membershipId: 'm-1', membershipVersion: '1', roles: ['tenant_admin'] } : null,
      usageConfig: {
        plan: async (tenantId) => ({
          id: `pro-${tenantId}`,
          name: 'Pro Plan',
          status: 'active',
        }),
        billingPortalUrl: (tenantId) => `https://billing.example.com/portal/${tenantId}`,
        readMeters: async () => [
          {
            id: 'aiTokensPerMonth',
            label: 'AI Tokens',
            used: 125_000,
            unit: 'tokens',
            resetAt: '2027-01-01T00:00:00.000Z',
          },
        ],
      },
    });

    assert(usageHandler);
    const origin = await startUsageServer(t, usageHandler);

    const res = await send(origin, TENANT_USAGE_PATH, {
      headers: { [TENANT_HTTP_HEADERS.tenant]: 'north' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    const snapshot = res.body as unknown as TenantUsageSnapshot;
    assert.equal(snapshot.tenantId, 'north');
    assert.deepEqual(snapshot.plan, { id: 'pro-north', name: 'Pro Plan', status: 'active' });
    assert.equal(snapshot.billingPortalUrl, 'https://billing.example.com/portal/north');
    assert.equal(snapshot.observedAt, new Date(fixedNow).toISOString());

    // Live request quota read from quotaCache populated by enforceTenantRequestQuota
    assert.deepEqual(snapshot.quotas.requests, {
      used: 5,
      limit: 120,
      windowMs: 60_000,
      resetAt: new Date((Math.floor(fixedNow / 60_000) + 1) * 60_000).toISOString(),
    });

    // Live upload storage quota read from usedStorageBytes + policy.maxStorageBytes
    assert.deepEqual(snapshot.quotas.uploads, {
      usedBytes: 42_000_000,
      limitBytes: 100_000_000,
    });

    // Custom meters merge live reader values with policy.meters limits and include remaining policy meters
    assert.deepEqual(snapshot.meters, [
      {
        id: 'aiTokensPerMonth',
        label: 'AI Tokens',
        used: 125_000,
        limit: 500_000,
        unit: 'tokens',
        resetAt: '2027-01-01T00:00:00.000Z',
      },
      {
        id: 'jobsPerDay',
        label: 'Jobs Per Day',
        used: 0,
        limit: 1_000,
      },
    ]);
  });

  test('drops unsafe billingPortalUrl values to null and respects enabled: false', async (t) => {
    const fixedNow = Date.UTC(2026, 11, 11, 17, 30, 0);
    const disabled = createTenantAuthUsageHandler({
      verify: async () => null,
      memberOf: async () => null,
      usageConfig: { enabled: false },
    });
    assert.equal(disabled.usageHandler, undefined);

    const { usageHandler } = createTenantAuthUsageHandler({
      now: () => fixedNow,
      verify: async () => makeSession('acct-admin', fixedNow + 60_000),
      memberOf: async () => ({ tenantId: 'north', membershipId: 'm-1', membershipVersion: '1', roles: ['owner'] }),
      usageConfig: {
        billingPortalUrl: 'javascript:alert(document.cookie)',
      },
    });
    assert(usageHandler);
    const origin = await startUsageServer(t, usageHandler);
    const res = await send(origin, TENANT_USAGE_PATH, {
      headers: { [TENANT_HTTP_HEADERS.tenant]: 'north' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.billingPortalUrl, null);
  });

  test('usageForm() parses cleanly as a table-less dashboard Settings section', () => {
    const app = parseAppConfig(
      {
        name: 'Usage App',
        resources: { item: {} },
        views: {
          items: { kind: 'list', from: 'item' },
          settings: { kind: 'dashboard', label: 'Settings', sections: [usageForm('Usage & billing', { width: 'full' })] },
        },
        home: 'items',
        nav: ['items', 'settings'],
      },
      'usage.ts',
    );
    const settings = app.views.settings;
    assert.ok(settings && 'sections' in settings);
    assert.deepEqual(settings.sections[0], { kind: 'usage', title: 'Usage & billing', width: 'full' });
  });
});
