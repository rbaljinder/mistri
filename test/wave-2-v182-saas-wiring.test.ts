import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { createAppAuth, type AppAuthRuntime } from '../packages/mistri/src/server/auth/auth.js';
import { oidcConnectionOf } from '../packages/mistri/src/server/auth/identityConfig.js';
import { scimConnectionOf } from '../packages/mistri/src/server/auth/scimConfig.js';
import { extractScimDisplayName } from '../packages/mistri/src/server/auth/scimDirectory.js';
import { resetSignInState } from '../packages/mistri/src/server/auth/signInState.js';
import { defineCommand, defineCommands, field, literal, shape, text } from '../packages/mistri/src/server/commands.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import type { Bucket } from '../packages/mistri/src/server/files/bucket.js';
import { commitDirectUpload, presignDirectUpload } from '../packages/mistri/src/server/files/presignedUpload.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { createTenantAuthenticatedHttpServer } from '../packages/mistri/src/server/tenant/tenantAuthenticatedHttp.js';
import { resetTenantRequestQuotaCounters } from '../packages/mistri/src/server/tenant/tenantQuotaEnforcement.js';
import { createTenantWebhookRegistry } from '../packages/mistri/src/server/tenant/tenantWebhookRegistry.js';
import {
  createSqliteTenantAdministration,
  provisionSqliteTenantStore,
  readSqliteMembershipDisplayName,
  TENANT_TABLES,
} from '../packages/mistri/src/server/tenant/tenantStore.js';
import { provisionSqliteTenantAdministrationJournal } from '../packages/mistri/src/server/tenant/tenantAdministrationJournal.js';
import { provisionSqliteTenantInvitations } from '../packages/mistri/src/server/tenant/tenantInvitationStore.js';
import { parseAppConfig, type AppFileRule } from '../packages/mistri/src/shared/app.js';
import { webhooksForm } from '../packages/mistri/src/shared/appViews.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';
import { refusalCause } from '../packages/engine/src/shared/refusal.js';
import { holdPort } from './support/heldPort.js';
import { startMockOidc } from './support/mockOidc.js';
import { tenantSupportFixture } from './support/tenantSupportFixture.js';

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
process.env.MISTRI_TEST_AUTH_LIMITS = 'off';

const PASSWORD = 'Disposable-local-password-123!';
const SCIM_TOKEN = 'scim-secret-token-for-wave2-v182-tests-123456';
const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCIM_PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

type Answer = { status: number; headers: Headers; body: Record<string, unknown>; text: string };

async function sendHttp(
  origin: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown; rawBody?: string } = {},
): Promise<Answer> {
  const method = init.method ?? (init.body !== undefined || init.rawBody !== undefined ? 'POST' : 'GET');
  const payload = init.rawBody !== undefined ? init.rawBody : init.body !== undefined ? JSON.stringify(init.body) : undefined;
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' && method !== 'HEAD' ? { origin } : {}),
      ...(init.headers ?? {}),
    },
    ...(payload !== undefined ? { body: payload } : {}),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = {};
  }
  return { status: res.status, headers: res.headers, body, text };
}

function cookieFrom(res: Answer): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

function signStripeLike(secret: string, rawBody: string, tsSec = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

interface TenantHarnessOptions {
  readonly quotas?: Parameters<typeof defineAppTenantPolicy>[0]['quotas'];
  readonly quotaMeter?: Parameters<typeof createTenantAuthenticatedHttpServer>[0]['quotaMeter'];
  readonly usedStorageBytes?: Parameters<typeof createTenantAuthenticatedHttpServer>[0]['usedStorageBytes'];
  readonly billing?: Parameters<typeof createTenantAuthenticatedHttpServer>[0]['billing'];
  readonly webhooks?: Parameters<typeof createTenantAuthenticatedHttpServer>[0]['webhooks'];
  readonly includeCommands?: boolean;
  readonly includeFiles?: boolean;
  readonly includeInvitations?: boolean;
  readonly includeAdministration?: boolean;
}

async function createTenantHarness(t: TestContext, opts: TenantHarnessOptions = {}) {
  resetSignInState();
  const appId = 'saas-wiring';
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v182-saas-'));
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const db = new DatabaseSync(businessPath);
  const held = await holdPort();
  const origin = `http://127.0.0.1:${held.port}`;

  let owner: Awaited<ReturnType<typeof createTenantAuthenticatedHttpServer>> | undefined;
  let auth: AppAuthRuntime | undefined;

  t.after(async () => {
    try {
      if (owner) {
        owner.server.closeAllConnections();
        await owner.retire();
      }
    } finally {
      auth?.close();
      await held.release();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE item (
      id TEXT NOT NULL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL
    );
    INSERT INTO item (id, tenant_id, name) VALUES ('n1', 'north', 'North Item'), ('s1', 'south', 'South Item');
    ${
      opts.includeFiles
        ? `CREATE TABLE doc (
      id TEXT NOT NULL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_type TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      file_content BLOB
    );`
        : ''
    }
  `);

  const binding = { appId, source: { id: 'business', connection: 'BUSINESS_DB' }, storeId: 'STORE_1' };
  provisionSqliteTenantStore(businessPath, binding);
  if (opts.includeCommands) {
    migrateSqliteCommandJournal(businessPath);
  }
  if (opts.includeAdministration || opts.includeInvitations) {
    provisionSqliteTenantAdministrationJournal(businessPath, binding);
  }
  if (opts.includeInvitations) {
    provisionSqliteTenantInvitations(businessPath, binding);
  }

  const runMaintenance = async (fn: (admin: ReturnType<typeof createSqliteTenantAdministration>) => Promise<void>) => {
    const ops = new TransactionOperations();
    db.exec('BEGIN IMMEDIATE');
    try {
      await fn(createSqliteTenantAdministration(db, ops, binding));
      await ops.finish();
      db.exec('COMMIT');
    } catch (err) {
      await ops.finish().catch(() => {});
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  };

  await runMaintenance(async (admin) => {
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putTenant({ tenantId: 'south', status: 'active', expectedVersion: null });
  });

  const actorLog: Array<{ name?: string; accountName?: string; accountId?: string }> = [];
  const commands = opts.includeCommands
    ? defineCommands({
        whoAmI: defineCommand({
          source: 'business',
          target: 'item',
          targets: 'none',
          read: ['item'],
          input: {},
          output: shape({ status: literal('ok') }),
          async handle({ actor }) {
            actorLog.push({
              ...(actor.name !== undefined ? { name: actor.name } : {}),
              ...(actor.accountName !== undefined ? { accountName: actor.accountName } : {}),
              ...(actor.id !== undefined ? { accountId: actor.id } : {}),
            });
            return { status: 'ok' as const };
          },
        }),
        ...(opts.includeFiles
          ? {
              attachFile: defineCommand({
                source: 'business',
                target: 'item',
                targets: 'none',
                write: ['doc'],
                input: {
                  attachment: field.files('doc', { max: 5 }),
                },
                output: shape({ count: text() }),
                async handle(_ctx, input) {
                  return { count: String((input.attachment as unknown[])?.length ?? 0) };
                },
              }),
            }
          : {}),
      })
    : undefined;

  const app = parseAppConfig(
    {
      id: appId,
      name: 'SaaS Wiring App',
      sources: { business: { connection: 'BUSINESS_DB' } },
      resources: {
        item: {
          physical: 'item',
          owner: 'tenant',
          access: 'write',
          fields: { read: ['id', 'name'], write: ['id', 'name'] },
        },
        ...(opts.includeFiles
          ? {
              doc: {
                physical: 'doc',
                owner: 'tenant',
                access: 'write',
                fields: {
                  read: ['id', 'file_name', 'file_type', 'file_size', 'file_content'],
                  write: ['id', 'file_name', 'file_type', 'file_size', 'file_content'],
                },
                file: {
                  content: 'file_content',
                  name: 'file_name',
                  type: 'file_type',
                  size: 'file_size',
                  maxBytes: 1024 * 1024,
                },
              },
            }
          : {}),
      },
      views: {
        items: { kind: 'list', label: 'Items', from: 'item' },
      },
      home: 'items',
      nav: ['items'],
      auth: {
        providers: ['email'],
        signUp: 'open',
        store: authPath,
        rows: 'tenant',
        roles: {
          admin: {
            read: true,
            write: true,
            ...(opts.includeCommands ? { commands: opts.includeFiles ? ['whoAmI', 'attachFile'] : ['whoAmI'] } : {}),
          },
          member: {
            read: true,
            write: true,
            ...(opts.includeCommands ? { commands: opts.includeFiles ? ['whoAmI', 'attachFile'] : ['whoAmI'] } : {}),
          },
        },
      },
    },
    'PRIVATE_APP_PATH',
  );

  const loaded: LoadedApp = {
    app,
    path: join(dir, 'app.mjs'),
    pages: [],
    sources: {},
    ...(commands ? { commands: { registry: commands, file: join(dir, 'commands.mjs') } } : {}),
  };

  const prevSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = 'synthetic-v182-saas-wiring-auth-secret-32-chars';
  try {
    auth = await createAppAuth(loaded, {
      baseURL: origin,
      trustedOrigins: [origin],
    });
  } finally {
    if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = prevSecret;
  }

  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId,
    storeId: binding.storeId,
    ownership: {
      item: { kind: 'tenant', column: 'tenant_id' },
      ...(opts.includeFiles ? { doc: { kind: 'tenant', column: 'tenant_id' } } : {}),
    },
    resolveMembershipRows: () => ({ item: true, ...(opts.includeFiles ? { doc: true } : {}) }),
    resolveRows: () => ({ item: true, ...(opts.includeFiles ? { doc: true } : {}) }),
    ...(opts.includeCommands
      ? {
          resultReferences: {
            whoAmI: () => [],
            ...(opts.includeFiles ? { attachFile: () => [] } : {}),
          },
        }
      : {}),
    ...(opts.quotas ? { quotas: opts.quotas } : {}),
    ...(opts.includeAdministration
      ? {
          administration: {
            id: 'admin-pol',
            version: '1',
            maxMembershipLifetimeMs: 60 * 24 * 60 * 60_000,
            operators: [],
            delegates: [
              {
                role: 'admin',
                operations: ['grantMembership', 'replaceMembership', 'revokeMembership'],
                roles: ['admin', 'member'],
              },
            ],
          },
        }
      : {}),
    ...(opts.includeInvitations
      ? {
          invitations: {
            id: 'inv-pol',
            version: '1',
            maxMembershipLifetimeMs: 60 * 24 * 60 * 60_000,
            maxRedemptionLifetimeMs: 7 * 24 * 60 * 60_000,
            maxPendingPerTenant: 100,
            operators: [],
            delegates: [
              {
                role: 'admin',
                operations: ['issueInvitation', 'reissueInvitation', 'revokeInvitation'],
                roles: ['admin', 'member'],
              },
            ],
          },
        }
      : {}),
  });

  try {
    owner = await createTenantAuthenticatedHttpServer({
      loaded,
      auth,
      enrollment: {
        policy,
        source: { id: 'business', connection: 'BUSINESS_DB', existingPath: businessPath },
        deployment: 'test-deployment',
        roles: ['admin', 'member'],
        maxLifetimeMs: 60_000,
        ...(commands ? { commands: { registry: commands } } : {}),
      },
      bound: { host: '127.0.0.1', port: held.port },
      ...(opts.webhooks ? { webhooks: opts.webhooks } : {}),
      ...(opts.quotaMeter ? { quotaMeter: opts.quotaMeter } : {}),
      ...(opts.usedStorageBytes ? { usedStorageBytes: opts.usedStorageBytes } : {}),
      ...(opts.billing ? { billing: opts.billing } : {}),
    });
  } catch (err) {
    const cause = refusalCause(err);
    throw new Error(`createTenantAuthenticatedHttpServer failed: ${cause ?? (err instanceof Error ? err.message : String(err))}`, {
      cause: err,
    });
  }

  await held.adopt(owner.server);

  const signUp = async (email: string, name: string) => {
    const res = await sendHttp(origin, '/api/auth/sign-up/email', {
      method: 'POST',
      body: { email, name, password: PASSWORD },
    });
    assert.equal(res.status, 200, `signUp failed: ${res.text}`);
    const accountId = String((res.body.user as Record<string, unknown>).id);
    const cookie = cookieFrom(res);
    return { accountId, cookie, email, name };
  };

  const adminUser = await signUp('admin@north.test', 'Admin Global');
  const memberUser = await signUp('member@north.test', 'Member Global');
  const southAdmin = await signUp('admin@south.test', 'South Admin');

  const validUntil = Date.now() + 30 * 24 * 60 * 60_000;
  await runMaintenance(async (admin) => {
    await admin.putMembership({
      membershipId: randomUUID(),
      tenantId: 'north',
      accountId: adminUser.accountId,
      status: 'active',
      roles: ['admin'],
      validUntil,
      expectedVersion: null,
    });
    await admin.putMembership({
      membershipId: randomUUID(),
      tenantId: 'north',
      accountId: memberUser.accountId,
      status: 'active',
      roles: ['member'],
      validUntil,
      expectedVersion: null,
    });
    await admin.putMembership({
      membershipId: randomUUID(),
      tenantId: 'south',
      accountId: southAdmin.accountId,
      status: 'active',
      roles: ['admin'],
      validUntil,
      expectedVersion: null,
    });
  });

  const openContext = async (user: { accountId: string; cookie: string }, tenantId: string) => {
    const res = await sendHttp(origin, `/api/tenant/context/open?app=${appId}&tenant=${tenantId}`, {
      method: 'POST',
      headers: {
        cookie: user.cookie,
        [TENANT_HTTP_HEADERS.account]: user.accountId,
        [TENANT_HTTP_HEADERS.app]: appId,
      },
      body: {},
    });
    assert.equal(res.status, 200, `open context failed: ${res.text}`);
    return {
      headers: {
        cookie: user.cookie,
        [TENANT_HTTP_HEADERS.account]: user.accountId,
        [TENANT_HTTP_HEADERS.app]: appId,
        [TENANT_HTTP_HEADERS.tab]: String(res.body.tabId),
        [TENANT_HTTP_HEADERS.context]: String(res.body.context),
        [TENANT_HTTP_HEADERS.revision]: String(res.body.revision),
      },
    };
  };

  return {
    appId,
    origin,
    db,
    binding,
    auth,
    owner,
    adminUser,
    memberUser,
    southAdmin,
    signUp,
    openContext,
    actorLog,
  };
}

// ============================================================================
// Goal 1: Auto-Mounted Self-Serve Tenant Webhooks + webhooksForm() DSL
// ============================================================================

test('Goal 1: auto-mounted /api/tenant/webhooks enforces auth, SSRF, CRUD, rotation, deliveries, replay, and tenant isolation', async (t) => {
  const deliveredPayloads: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  let failOnce = true;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) hdrs[k.toLowerCase()] = String(v);
    }
    deliveredPayloads.push({ url, headers: hdrs, body: String(init?.body ?? '') });
    if (failOnce) {
      failOnce = false;
      return new Response('boom', { status: 502 });
    }
    return new Response('ok', { status: 200 });
  };

  // Create a shared SQLite registry instance to trigger a delivery and verify replay through HTTP
  const registry = createTenantWebhookRegistry({ path: ':memory:', fetch: mockFetch });
  t.after(() => registry.close());

  const h = await createTenantHarness(t, {
    webhooks: { registry },
  });

  // 1. Unauthenticated -> 401 with security headers
  const unauth = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints');
  assert.equal(unauth.status, 401);
  assert.equal(unauth.body.code, 'unauthorized');
  assert.equal(unauth.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(unauth.headers.get('cache-control'), 'no-store');

  // 2. Non-admin member -> 403 forbidden
  const nonAdmin = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', {
    headers: {
      cookie: h.memberUser.cookie,
      [TENANT_HTTP_HEADERS.tenant]: 'north',
    },
  });
  assert.equal(nonAdmin.status, 403);
  assert.equal(nonAdmin.body.code, 'forbidden');

  // 3. Cross-tenant attempt by north admin targeting south -> 403 forbidden
  const crossTenant = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', {
    headers: {
      cookie: h.adminUser.cookie,
      [TENANT_HTTP_HEADERS.tenant]: 'south',
    },
  });
  assert.equal(crossTenant.status, 403);

  const adminHeaders = {
    cookie: h.adminUser.cookie,
    [TENANT_HTTP_HEADERS.tenant]: 'north',
  };

  // 4. SSRF blocked (loopback & link-local metadata)
  const ssrfLoopback = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', {
    method: 'POST',
    headers: adminHeaders,
    body: { url: 'http://127.0.0.1:9999/hook', events: ['order.created'] },
  });
  assert.equal(ssrfLoopback.status, 400);
  assert.equal(ssrfLoopback.body.code, 'invalid_webhook_url');

  const ssrfMeta = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', {
    method: 'POST',
    headers: adminHeaders,
    body: { url: 'https://169.254.169.254/latest/meta-data', events: ['order.created'] },
  });
  assert.equal(ssrfMeta.status, 400);
  assert.equal(ssrfMeta.body.code, 'invalid_webhook_url');

  // 5. Register valid HTTPS endpoint -> 201 + one-time whsec_ secret
  const created = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', {
    method: 'POST',
    headers: adminHeaders,
    body: { url: 'https://hooks.north.example/events', events: ['order.created', 'order.paid'], description: 'Primary ERP hook' },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(typeof created.body.secret, 'string');
  assert.ok((created.body.secret as string).startsWith('whsec_'));
  const endpoint = created.body.endpoint as Record<string, unknown>;
  const endpointId = String(endpoint.id);
  assert.equal(endpoint.tenantId, 'north');
  assert.equal(endpoint.active, true);

  // 6. List endpoints (north sees 1, south sees 0)
  const listNorth = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', { headers: adminHeaders });
  assert.equal(listNorth.status, 200);
  assert.equal((listNorth.body.endpoints as unknown[]).length, 1);

  const listSouth = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', {
    headers: { cookie: h.southAdmin.cookie, [TENANT_HTTP_HEADERS.tenant]: 'south' },
  });
  assert.equal(listSouth.status, 200);
  assert.equal((listSouth.body.endpoints as unknown[]).length, 0);

  // 7. PATCH update description & pause/resume
  const patched = await sendHttp(h.origin, `/api/tenant/webhooks/endpoints/${endpointId}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { active: false, description: 'Paused for maintenance' },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal((patched.body.endpoint as Record<string, unknown>).active, false);
  assert.equal((patched.body.endpoint as Record<string, unknown>).description, 'Paused for maintenance');

  await sendHttp(h.origin, `/api/tenant/webhooks/endpoints/${endpointId}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { active: true },
  });

  // 8. Secret rotation -> new secret + hasPreviousSecret: true
  const rotated = await sendHttp(h.origin, `/api/tenant/webhooks/endpoints/${endpointId}/rotate`, {
    method: 'POST',
    headers: adminHeaders,
    body: { gracePeriodMs: 60_000 },
  });
  assert.equal(rotated.status, 200, rotated.text);
  assert.notEqual(rotated.body.secret, created.body.secret);
  assert.equal((rotated.body.endpoint as Record<string, unknown>).hasPreviousSecret, true);

  // 9. Dispatch a failing delivery, inspect delivery log, and replay it through HTTP
  const [firstDelivery] = await registry.dispatch('north', 'order.created', { orderId: 'ord_42' });
  assert.equal(firstDelivery.status, 'failed');
  assert.equal(firstDelivery.httpStatus, 502);

  const deliveriesRes = await sendHttp(h.origin, `/api/tenant/webhooks/deliveries?endpointId=${endpointId}&limit=10`, {
    headers: adminHeaders,
  });
  assert.equal(deliveriesRes.status, 200);
  const deliveries = deliveriesRes.body.deliveries as Array<Record<string, unknown>>;
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].id, firstDelivery.id);

  const replayed = await sendHttp(h.origin, `/api/tenant/webhooks/deliveries/${firstDelivery.id}/replay`, {
    method: 'POST',
    headers: adminHeaders,
    body: {},
  });
  assert.equal(replayed.status, 200, replayed.text);
  const replayedDelivery = replayed.body.delivery as Record<string, unknown>;
  assert.equal(replayedDelivery.status, 'delivered');
  assert.equal(replayedDelivery.httpStatus, 200);
  assert.equal(replayedDelivery.attempt, 2);
  assert.equal(deliveredPayloads.length, 2);

  // 10. DELETE endpoint
  const deleted = await sendHttp(h.origin, `/api/tenant/webhooks/endpoints/${endpointId}`, {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);
});

test('Goal 1: auto-mounted /api/tenant/webhooks lazy-provisions SQLite registry automatically with zero glue', async (t) => {
  // No `webhooks` option passed at all — auto-mounted and lazy-provisioned against the tenant SQLite store!
  const h = await createTenantHarness(t);
  const adminHeaders = {
    cookie: h.adminUser.cookie,
    [TENANT_HTTP_HEADERS.tenant]: 'north',
  };
  const created = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', {
    method: 'POST',
    headers: adminHeaders,
    body: { url: 'https://hooks.zero-glue.example/v1', events: ['*'] },
  });
  assert.equal(created.status, 201, created.text);
  const list = await sendHttp(h.origin, '/api/tenant/webhooks/endpoints', { headers: adminHeaders });
  assert.equal(list.status, 200);
  assert.equal((list.body.endpoints as unknown[]).length, 1);
});

test('Goal 1: webhooksForm() DSL helper parses cleanly into a Settings dashboard section and rejects invalid keys', () => {
  const section = webhooksForm('Outbound Webhooks', { icon: 'plug', width: 'full' });
  assert.deepEqual(section, { kind: 'webhooks', title: 'Outbound Webhooks', icon: 'plug', width: 'full' });

  const parsed = parseAppConfig(
    {
      id: 'webhook-settings-app',
      name: 'Webhook Settings App',
      sources: { main: { connection: 'MAIN_DB' } },
      resources: { item: { physical: 'item' } },
      views: {
        settings: {
          kind: 'dashboard',
          label: 'Settings',
          sections: [webhooksForm('Webhooks', { width: 'half' })],
        },
      },
      home: 'settings',
      nav: ['settings'],
    },
    'webhook-settings-app',
  );
  const settingsView = parsed.views.settings;
  assert.ok(settingsView && 'sections' in settingsView);
  assert.equal(settingsView.sections[0]?.kind, 'webhooks');
  assert.equal(settingsView.sections[0]?.title, 'Webhooks');
  assert.equal(settingsView.sections[0]?.width, 'half');

  assert.throws(
    () =>
      parseAppConfig(
        {
          id: 'bad-webhooks-app',
          name: 'Bad Webhooks Section',
          sources: { main: { connection: 'MAIN_DB' } },
          resources: { item: { physical: 'item' } },
          views: {
            settings: {
              kind: 'dashboard',
              label: 'Settings',
              sections: [{ kind: 'webhooks', from: 'item' }],
            },
          },
          home: 'settings',
          nav: ['settings'],
        },
        'bad-webhooks-app',
      ),
    /"from"/,
  );
});

// ============================================================================
// Goal 2: Zero-Glue Tenant Quota & Billing Enforcement
// ============================================================================

test('Goal 2: request quota enforces apiRequestsPerMinute (429 + Retry-After), custom meters, and billing webhook HMAC + cache invalidation', async (t) => {
  resetTenantRequestQuotaCounters();
  const billingSecret = 'whsec_billing_test_secret_0123456789';
  const planLimits = new Map<string, { apiRequestsPerMinute: number; meters?: Record<string, number> }>([
    ['north', { apiRequestsPerMinute: 2, meters: { aiCalls: 5 } }],
    ['south', { apiRequestsPerMinute: 10 }],
  ]);
  let meterUsage = 0;

  const h = await createTenantHarness(t, {
    quotas: {
      resolve: async (tenantId) => planLimits.get(tenantId),
    },
    quotaMeter: (_req, tenantId) =>
      tenantId === 'north' && meterUsage > 0
        ? { name: 'aiCalls', currentUsage: meterUsage, addingUsage: 1, retryAfterSeconds: 45 }
        : undefined,
    billing: {
      secret: billingSecret,
      mapEvent: (payload) => {
        if (payload.type !== 'plan.updated') return null;
        return {
          tenantId: String(payload.tenantId),
          plan: String(payload.plan),
          limits: payload.limits as { apiRequestsPerMinute?: number },
        };
      },
      onUpdate: async (event) => {
        planLimits.set(event.tenantId, {
          apiRequestsPerMinute: event.limits.apiRequestsPerMinute ?? 10,
          ...(event.limits.meters ? { meters: { ...event.limits.meters } } : {}),
        });
      },
    },
  });

  const northCtx = await h.openContext(h.adminUser, 'north');
  const southCtx = await h.openContext(h.southAdmin, 'south');

  const queryNorth = () =>
    sendHttp(h.origin, `/api/query?app=${h.appId}&tenant=north`, {
      method: 'POST',
      headers: northCtx.headers,
      body: { table: 'item' },
    });

  // Requests 1 & 2 succeed with rate-limit headers
  const r1 = await queryNorth();
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.headers.get('x-ratelimit-limit'), '2');
  assert.equal(r1.headers.get('x-ratelimit-remaining'), '1');

  const r2 = await queryNorth();
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.headers.get('x-ratelimit-remaining'), '0');

  // Request 3 exceeds north's RPM quota -> 429 + Retry-After
  const r3 = await queryNorth();
  assert.equal(r3.status, 429, r3.text);
  assert.equal(r3.body.code, 'quota_exceeded');
  assert.ok(Number(r3.headers.get('retry-after')) >= 1);

  // South tenant is unaffected
  const southRes = await sendHttp(h.origin, `/api/query?app=${h.appId}&tenant=south`, {
    method: 'POST',
    headers: southCtx.headers,
    body: { table: 'item' },
  });
  assert.equal(southRes.status, 200, southRes.text);

  // Billing webhook: rejects bad signature (401)
  const upgradeBody = JSON.stringify({
    id: 'evt_upgrade_north_1',
    type: 'plan.updated',
    tenantId: 'north',
    plan: 'enterprise',
    limits: { apiRequestsPerMinute: 20, meters: { aiCalls: 5 } },
  });
  const badSig = await sendHttp(h.origin, '/api/billing/webhook', {
    method: 'POST',
    headers: { 'x-mistri-signature': signStripeLike('wrong-secret', upgradeBody) },
    rawBody: upgradeBody,
  });
  assert.equal(badSig.status, 401);

  // Billing webhook: valid HMAC upgrades north plan & immediately invalidates cached quota!
  const goodSigHeader = signStripeLike(billingSecret, upgradeBody);
  const goodWebhook = await sendHttp(h.origin, '/api/billing/webhook', {
    method: 'POST',
    headers: { 'x-mistri-signature': goodSigHeader },
    rawBody: upgradeBody,
  });
  assert.equal(goodWebhook.status, 200, goodWebhook.text);
  assert.equal(goodWebhook.body.ok, true);
  assert.equal(goodWebhook.body.tenantId, 'north');

  // Duplicate replay blocked (409)
  const replayWebhook = await sendHttp(h.origin, '/api/billing/webhook', {
    method: 'POST',
    headers: { 'x-mistri-signature': goodSigHeader },
    rawBody: upgradeBody,
  });
  assert.equal(replayWebhook.status, 409);
  assert.equal(replayWebhook.body.code, 'webhook_replay');

  // Immediately after webhook invalidation, north's request succeeds under the new 20 RPM limit!
  const r4 = await queryNorth();
  assert.equal(r4.status, 200, r4.text);
  assert.equal(r4.headers.get('x-ratelimit-limit'), '20');

  // Custom meter enforcement -> 429 quota_exceeded with meter name & Retry-After: 45
  meterUsage = 5;
  const rMeter = await queryNorth();
  assert.equal(rMeter.status, 429, rMeter.text);
  assert.equal(rMeter.body.code, 'quota_exceeded');
  assert.equal(rMeter.body.meter, 'aiCalls');
  assert.equal(rMeter.headers.get('retry-after'), '45');
});

test('Goal 2: storage quota enforces 413 storage_quota_exceeded across direct uploads, held-file uploads, and presigned presign/commit', async (t) => {
  resetTenantRequestQuotaCounters();
  const h = await createTenantHarness(t, {
    includeFiles: true,
    includeCommands: true,
    quotas: { maxStorageBytes: 100 },
  });

  const northCtx = await h.openContext(h.adminUser, 'north');

  // 1. Direct file upload (60 bytes <= 100) succeeds
  const smallData = Buffer.alloc(60, 0x61).toString('base64');
  const up1 = await sendHttp(h.origin, `/api/file/upload?app=${h.appId}&tenant=north`, {
    method: 'POST',
    headers: northCtx.headers,
    body: {
      table: 'doc',
      values: { id: 'doc-1' },
      file: { name: 'a.txt', type: 'text/plain', data: smallData },
    },
  });
  assert.equal(up1.status, 200, up1.text);

  // 2. Second direct file upload (60 bytes; 60 + 60 = 120 > 100) -> 413 storage_quota_exceeded (auto-measured!)
  const up2 = await sendHttp(h.origin, `/api/file/upload?app=${h.appId}&tenant=north`, {
    method: 'POST',
    headers: northCtx.headers,
    body: {
      table: 'doc',
      values: { id: 'doc-2' },
      file: { name: 'b.txt', type: 'text/plain', data: smallData },
    },
  });
  assert.equal(up2.status, 413, up2.text);
  assert.equal(up2.body.code, 'storage_quota_exceeded');
  assert.equal(up2.body.current, 60);
  assert.equal(up2.body.addingBytes, 60);
  assert.equal(up2.body.limit, 100);

  // 3. Held-file command upload (/api/commands/files) exceeding quota (60 + 50 = 110 > 100) -> 413 storage_quota_exceeded
  const heldData = Buffer.alloc(50, 0x62).toString('base64');
  const heldRes = await sendHttp(h.origin, `/api/commands/files?app=${h.appId}&tenant=north`, {
    method: 'POST',
    headers: northCtx.headers,
    body: {
      command: 'attachFile',
      field: 'attachment',
      file: { name: 'c.txt', type: 'text/plain', data: heldData },
    },
  });
  assert.equal(heldRes.status, 413, heldRes.text);
  assert.equal(heldRes.body.code, 'storage_quota_exceeded');

  // 4. presignedUpload.ts presignDirectUpload & commitDirectUpload enforce TenantQuotaPolicy
  const storedObjects = new Map<string, number>();
  const mockBucket = {
    async put(key: string, body: Uint8Array) {
      storedObjects.set(key, body.byteLength);
    },
    async get() {
      return undefined;
    },
    async delete(key: string) {
      storedObjects.delete(key);
    },
    async head(key: string) {
      const size = storedObjects.get(key);
      return size === undefined ? undefined : { size };
    },
    async list() {
      return { objects: [] };
    },
    async presignPut(key: string, _sec: number, opts?: { contentType?: string }) {
      return {
        url: `https://bucket.example/${key}`,
        method: 'PUT',
        headers: { 'content-type': opts?.contentType ?? 'application/octet-stream' },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
  } as unknown as Bucket;
  const bucketRule: AppFileRule = {
    table: 'doc',
    resource: 'doc',
    content: 'file_content',
    name: 'file_name',
    type: 'file_type',
    size: 'file_size',
    object: 'file_object',
    storage: 'bucket',
    bucket: { name: 'test-bucket', prefix: 'uploads', endpoint: 'https://bucket.example', region: 'us-east-1' },
    maxBytes: 10_000,
    public: false,
  };
  const quotaPolicy = { maxStorageBytes: 100 };

  // Presign rejected when used (80) + adding (30) > 100
  const presignRefused = await presignDirectUpload(
    bucketRule,
    { app: 'saas-wiring', tenant: 'north' },
    { name: 'large.bin', contentLength: 30 },
    { bucket: mockBucket, quotaPolicy, usedStorageBytes: 80 },
  );
  assert.ok('error' in presignRefused);
  assert.equal(presignRefused.status, 413);
  assert.equal(presignRefused.code, 'storage_quota_exceeded');

  // Presign allowed when used (50) + adding (40) <= 100, then concurrent upload raises used to 70 before commit -> commit rejects 413 and deletes bucket object!
  const grant = await presignDirectUpload(
    bucketRule,
    { app: 'saas-wiring', tenant: 'north' },
    { name: 'ok.bin', contentLength: 40 },
    { bucket: mockBucket, quotaPolicy, usedStorageBytes: 50 },
  );
  assert.ok(!('error' in grant));
  storedObjects.set(grant.objectKey, 40);

  const commitRefused = await commitDirectUpload(
    bucketRule,
    { app: 'saas-wiring', tenant: 'north' },
    { objectKey: grant.objectKey, name: 'ok.bin', expectedBytes: 40 },
    { bucket: mockBucket, quotaPolicy, usedStorageBytes: async () => 70 },
  );
  assert.ok('error' in commitRefused);
  assert.equal(commitRefused.status, 413);
  assert.equal(commitRefused.code, 'storage_quota_exceeded');
  assert.equal(storedObjects.has(grant.objectKey), false, 'bucket object must be cleaned up when commit exceeds storage quota');
});

// ============================================================================
// Goal 3: Tenant Membership displayName (actor.name) Auto-Sync
// ============================================================================

test('Goal 3: extractScimDisplayName prefers displayName, formattedName, then givenName+familyName without falling back to raw email', () => {
  assert.equal(extractScimDisplayName({ displayName: '  Ada Lovelace  ', primaryEmail: 'ada@acme.test' }), 'Ada Lovelace');
  assert.equal(
    extractScimDisplayName({ displayName: 'ada@acme.test', formattedName: 'Dr. Ada L.', primaryEmail: 'ada@acme.test' }),
    'Dr. Ada L.',
  );
  assert.equal(
    extractScimDisplayName({ name: { givenName: 'Grace', familyName: 'Hopper' }, primaryEmail: 'grace@acme.test' }),
    'Grace Hopper',
  );
  assert.equal(
    extractScimDisplayName({ displayName: 'raw@acme.test', formattedName: 'raw@acme.test', primaryEmail: 'raw@acme.test' }),
    undefined,
  );
});

test('Goal 3: SCIM 2.0 POST/PUT/PATCH syncs membership displayName while preserving global account name', async (t) => {
  resetSignInState();
  const north = await startMockOidc({ clientId: 'north-client-v182', path: '/north' });
  process.env.TEST_V182_NORTH_SECRET = north.clientSecret;
  process.env.TEST_V182_NORTH_SCIM = SCIM_TOKEN;
  t.after(async () => {
    await north.close();
    delete process.env.TEST_V182_NORTH_SECRET;
    delete process.env.TEST_V182_NORTH_SCIM;
  });
  const origLog = console.log;
  console.log = () => {};
  t.after(() => {
    console.log = origLog;
  });

  const f = await tenantSupportFixture(t, 'sqlite', {
    manifest: (raw) => {
      (raw.auth as Record<string, unknown>).providers = ['email', 'oidc:*'];
    },
    identity: [
      oidcConnectionOf(
        {
          name: 'north-sso',
          kind: 'oidc',
          issuer: north.issuer,
          clientId: north.clientId,
          clientSecret: '${TEST_V182_NORTH_SECRET}',
          tenant: 'north',
          domains: ['north.example'],
          insecure: true,
        },
        'test',
      ),
    ],
    scim: [
      scimConnectionOf(
        {
          name: 'north-dir',
          kind: 'scim',
          tokens: ['${TEST_V182_NORTH_SCIM}'],
          provider: 'north-sso',
          roles: { dealer_staff: ['North Staff'] },
        },
        'test',
      ),
    ],
    tenantPolicy: {
      administration: {
        id: 'scim-display-sync',
        version: 'v1',
        maxMembershipLifetimeMs: 3_600_000,
        operators: [{ accountId: 'nobody', tenants: ['north'], operations: ['setTenantStatus'], roles: [] }],
      },
    },
  });

  // Pre-create a verified global account for kim@north.example with its own global account name
  // so SCIM links it with profile: 'preserve' (global account name stays 'Kim Global Account')
  const existingRes = await sendHttp(f.origin, '/api/auth/sign-up/email', {
    method: 'POST',
    body: { email: 'kim@north.example', name: 'Kim Global Account', password: PASSWORD },
  });
  assert.equal(existingRes.status, 200, existingRes.text);
  const existingUserId = String((existingRes.body.user as Record<string, unknown>).id);
  f.authDb().prepare('UPDATE "user" SET "emailVerified" = 1 WHERE id = ?').run(existingUserId);

  const scimCall = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(`${f.origin}/api/auth/scim/v2${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        authorization: `Bearer ${SCIM_TOKEN}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/scim+json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
  };

  const readNorthDisplayName = async (accountId: string) => {
    const rows = await f.rows(
      `SELECT id FROM "${TENANT_TABLES.membership}" WHERE tenant_id = 'north' AND account_id = ? AND kind = 'member' AND status = 'active'`,
      [accountId],
    );
    assert.equal(rows.length, 1);
    const membershipId = String(rows[0].id);
    const settingRows = await f.rows(
      `SELECT value_json FROM "__mistri_app_setting" WHERE namespace = 'tenant_member_display' AND tenant = 'north' AND key = ?`,
      [membershipId],
    );
    return settingRows[0]?.value_json ? (JSON.parse(String(settingRows[0].value_json)) as { displayName?: string }).displayName : undefined;
  };

  // 1. SCIM POST /Users with displayName + POST /Groups -> membership gets displayName while global account name stays unchanged
  const created = await scimCall('/Users', {
    body: {
      schemas: [SCIM_USER_SCHEMA],
      externalId: 'ext-kim',
      userName: 'kim@north.example',
      displayName: 'Kim (North Desk)',
      active: true,
      emails: [{ primary: true, type: 'work', value: 'kim@north.example' }],
      name: { givenName: 'Kim', familyName: 'North' },
    },
  });
  assert.equal(created.status, 201, created.text);

  const group = await scimCall('/Groups', {
    body: {
      schemas: [SCIM_GROUP_SCHEMA],
      displayName: 'North Staff',
      members: [{ value: created.json.id }],
    },
  });
  assert.equal(group.status, 201, group.text);
  assert.equal(await readNorthDisplayName(existingUserId), 'Kim (North Desk)');
  assert.equal(
    (f.authDb().prepare('SELECT name FROM "user" WHERE id = ?').get(existingUserId) as { name: string }).name,
    'Kim Global Account',
  );

  // 2. SCIM PATCH /Users/:id updates displayName without changing roles -> membership displayName updates immediately
  const patched = await scimCall(`/Users/${created.json.id}`, {
    method: 'PATCH',
    body: {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'replace', path: 'displayName', value: 'Kim Patched' }],
    },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(await readNorthDisplayName(existingUserId), 'Kim Patched');
  assert.equal(
    (f.authDb().prepare('SELECT name FROM "user" WHERE id = ?').get(existingUserId) as { name: string }).name,
    'Kim Global Account',
  );

  // 3. SCIM PUT /Users/:id with name.formatted (and no displayName) -> membership displayName updates to formatted name
  const putRes = await scimCall(`/Users/${created.json.id}`, {
    method: 'PUT',
    body: {
      schemas: [SCIM_USER_SCHEMA],
      externalId: 'ext-kim',
      userName: 'kim@north.example',
      active: true,
      emails: [{ primary: true, type: 'work', value: 'kim@north.example' }],
      name: { formatted: 'Dr. Kim Put', givenName: 'Kim', familyName: 'Put' },
    },
  });
  assert.equal(putRes.status, 200, putRes.text);
  assert.equal(await readNorthDisplayName(existingUserId), 'Dr. Kim Put');
  assert.equal(
    (f.authDb().prepare('SELECT name FROM "user" WHERE id = ?').get(existingUserId) as { name: string }).name,
    'Kim Global Account',
  );
});

test('Goal 3: tenant invitation displayName syncs to membership and actor.name on acceptance & email claim, while admin updates preserve actor.accountName', async (t) => {
  const h = await createTenantHarness(t, {
    includeCommands: true,
    includeInvitations: true,
    includeAdministration: true,
  });

  const invitee = await h.signUp('jordan@example.test', 'Jordan Global');

  // Open issuer session for adminUser
  const openIssuer = await sendHttp(h.origin, `/api/tenant/invitations/open-issuer?app=${h.appId}`, {
    method: 'POST',
    headers: {
      cookie: h.adminUser.cookie,
      [TENANT_HTTP_HEADERS.account]: h.adminUser.accountId,
      [TENANT_HTTP_HEADERS.app]: h.appId,
    },
    body: {},
  });
  assert.equal(openIssuer.status, 200, openIssuer.text);
  const issuerCtx = String((openIssuer.body.session as Record<string, unknown>).context);

  const nowMs = Date.now();
  const redeemUntil = nowMs + 24 * 60 * 60_000;
  const validUntil = nowMs + 30 * 24 * 60 * 60_000;

  // 1. Issue account invitation carrying tenant-scoped displayName
  const issued = await sendHttp(h.origin, `/api/tenant/invitations/execute?app=${h.appId}`, {
    method: 'POST',
    headers: {
      cookie: h.adminUser.cookie,
      [TENANT_HTTP_HEADERS.account]: h.adminUser.accountId,
      [TENANT_HTTP_HEADERS.app]: h.appId,
      'x-mistri-invitation-context': issuerCtx,
    },
    body: {
      idempotencyKey: 'inv-jordan-1',
      intent: {
        operation: 'issueInvitation',
        tenantId: 'north',
        expectedTenantVersion: '1',
        accountId: invitee.accountId,
        roles: ['member'],
        redeemUntil,
        validUntil,
        displayName: 'Jordan (North Ops)',
      },
    },
  });
  assert.equal(issued.status, 200, issued.text);
  const token = String(issued.body.token);
  const afterIssue = ((issued.body.result as Record<string, unknown>).change as Record<string, unknown>).after as {
    invitation: { invitationId: string; version: string };
    membership: { membershipId: string; version: string };
  };

  // Accept invitation as Jordan
  const openRecipient = await sendHttp(h.origin, `/api/tenant/invitations/open-recipient?app=${h.appId}`, {
    method: 'POST',
    headers: {
      cookie: invitee.cookie,
      [TENANT_HTTP_HEADERS.account]: invitee.accountId,
      [TENANT_HTTP_HEADERS.app]: h.appId,
    },
    body: { invitationId: afterIssue.invitation.invitationId },
  });
  assert.equal(openRecipient.status, 200, openRecipient.text);
  const recipientCtx = String((openRecipient.body.session as Record<string, unknown>).context);

  const accepted = await sendHttp(h.origin, `/api/tenant/invitations/execute?app=${h.appId}`, {
    method: 'POST',
    headers: {
      cookie: invitee.cookie,
      [TENANT_HTTP_HEADERS.account]: invitee.accountId,
      [TENANT_HTTP_HEADERS.app]: h.appId,
      'x-mistri-invitation-context': recipientCtx,
    },
    body: {
      idempotencyKey: 'acc-jordan-1',
      token,
      intent: {
        operation: 'acceptInvitation',
        tenantId: 'north',
        expectedTenantVersion: '1',
        invitationId: afterIssue.invitation.invitationId,
        expectedInvitationVersion: afterIssue.invitation.version,
        membershipId: afterIssue.membership.membershipId,
        expectedMembershipVersion: afterIssue.membership.version,
      },
    },
  });
  assert.equal(accepted.status, 200, accepted.text);

  // Verify stored displayName on the active membership
  assert.equal(readSqliteMembershipDisplayName(h.db, h.binding, 'north', afterIssue.membership.membershipId), 'Jordan (North Ops)');

  // Execute business command as Jordan -> actor.name is 'Jordan (North Ops)', actor.accountName is 'Jordan Global'
  const jordanCtx = await h.openContext(invitee, 'north');
  const cmd1 = await sendHttp(h.origin, `/api/commands/execute?app=${h.appId}&tenant=north`, {
    method: 'POST',
    headers: jordanCtx.headers,
    body: { command: 'whoAmI', commandVersion: 1, key: {}, expectedVersion: 0, idempotencyKey: 'who-jordan-display-check-0001', input: {} },
  });
  assert.equal(cmd1.status, 200, cmd1.text);
  assert.deepEqual(h.actorLog[h.actorLog.length - 1], {
    name: 'Jordan (North Ops)',
    accountName: 'Jordan Global',
    accountId: invitee.accountId,
  });

  // 2. Admin updates Jordan's membership displayName via replaceMembership -> actor.name updates, actor.accountName stays 'Jordan Global'
  const openAdmin = await sendHttp(h.origin, `/api/tenant/administration/open?app=${h.appId}`, {
    method: 'POST',
    headers: {
      cookie: h.adminUser.cookie,
      [TENANT_HTTP_HEADERS.account]: h.adminUser.accountId,
      [TENANT_HTTP_HEADERS.app]: h.appId,
    },
    body: {},
  });
  assert.equal(openAdmin.status, 200, openAdmin.text);
  const adminCtx = String((openAdmin.body.session as Record<string, unknown>).context);

  const replaced = await sendHttp(h.origin, `/api/tenant/administration/execute?app=${h.appId}`, {
    method: 'POST',
    headers: {
      cookie: h.adminUser.cookie,
      [TENANT_HTTP_HEADERS.account]: h.adminUser.accountId,
      [TENANT_HTTP_HEADERS.app]: h.appId,
      'x-mistri-administration-context': adminCtx,
    },
    body: {
      idempotencyKey: 'replace-jordan-display-1',
      intent: {
        operation: 'replaceMembership',
        tenantId: 'north',
        expectedTenantVersion: '1',
        membershipId: afterIssue.membership.membershipId,
        expectedMembershipVersion: '2',
        roles: ['member'],
        validUntil,
        displayName: 'Jordan (North Lead)',
      },
    },
  });
  assert.equal(replaced.status, 200, replaced.text);

  const jordanCtx2 = await h.openContext(invitee, 'north');
  const cmd2 = await sendHttp(h.origin, `/api/commands/execute?app=${h.appId}&tenant=north`, {
    method: 'POST',
    headers: jordanCtx2.headers,
    body: { command: 'whoAmI', commandVersion: 1, key: {}, expectedVersion: 0, idempotencyKey: 'who-jordan-display-check-0002', input: {} },
  });
  assert.equal(cmd2.status, 200, cmd2.text);
  assert.deepEqual(h.actorLog[h.actorLog.length - 1], {
    name: 'Jordan (North Lead)',
    accountName: 'Jordan Global',
    accountId: invitee.accountId,
  });

  // 3. Issue email invitation with displayName -> signed-out claim transfers displayName onto new active membership
  const emailIssued = await sendHttp(h.origin, `/api/tenant/invitations/execute?app=${h.appId}`, {
    method: 'POST',
    headers: {
      cookie: h.adminUser.cookie,
      [TENANT_HTTP_HEADERS.account]: h.adminUser.accountId,
      [TENANT_HTTP_HEADERS.app]: h.appId,
      'x-mistri-invitation-context': issuerCtx,
    },
    body: {
      idempotencyKey: 'inv-alex-email-1',
      intent: {
        operation: 'issueInvitation',
        tenantId: 'north',
        expectedTenantVersion: '1',
        email: 'alex@example.test',
        roles: ['member'],
        redeemUntil,
        validUntil,
        displayName: 'Alex (North Alias)',
      },
    },
  });
  assert.equal(emailIssued.status, 200, emailIssued.text);
  const emailToken = String(emailIssued.body.token);

  const claimed = await sendHttp(h.origin, `/api/tenant/invitations/claim?app=${h.appId}`, {
    method: 'POST',
    body: { token: emailToken, name: 'Alex Global Name', password: PASSWORD },
  });
  assert.equal(claimed.status, 200, claimed.text);

  // Sign in as Alex and run command -> actor.name is 'Alex (North Alias)', actor.accountName is 'Alex Global Name'
  const signInRes = await sendHttp(h.origin, '/api/auth/sign-in/email', {
    method: 'POST',
    body: { email: 'alex@example.test', password: PASSWORD },
  });
  assert.equal(signInRes.status, 200, signInRes.text);
  const alexCookie = cookieFrom(signInRes);
  const alexAccountId = String((signInRes.body.user as Record<string, unknown>).id);
  const alexCtx = await h.openContext({ accountId: alexAccountId, cookie: alexCookie }, 'north');
  const cmd3 = await sendHttp(h.origin, `/api/commands/execute?app=${h.appId}&tenant=north`, {
    method: 'POST',
    headers: alexCtx.headers,
    body: { command: 'whoAmI', commandVersion: 1, key: {}, expectedVersion: 0, idempotencyKey: 'who-alex-display-check-0003', input: {} },
  });
  assert.equal(cmd3.status, 200, cmd3.text);
  assert.deepEqual(h.actorLog[h.actorLog.length - 1], {
    name: 'Alex (North Alias)',
    accountName: 'Alex Global Name',
    accountId: alexAccountId,
  });
});
