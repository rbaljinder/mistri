// test-package: mistri
/**
 * Comprehensive verification for Track 1 pre-1.0.0 hardening and delegated OIDC
 * bearer forwarding:
 *  - Finding #1: MISTRI_API_READ_CACHE / AuthStoreReads invalidation on tenant token revoke
 *  - Finding #2: Assistant inbound webhook HMAC canonicalization + replay dedupe + bound doorRefusal
 *  - Finding #3 & #21: PublicPageCache locale-cookie bypass + bounded LRU tagEpochs + close() cleanup
 *  - Findings #4, #17, #23: customRouteDispatch auth-header public-cache exclusion, streaming reader
 *    cancel on close, middlewareMatches try/catch, and HTTP header validation
 *  - Track F: Opt-in delegated OIDC bearer token forwarding (encrypted storage, refresh rotation,
 *    defineIntegration userToken, kind: "http" forwardUserBearer with cache bypass & 401 refusal,
 *    defineRoute userToken)
 */
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { MemoryCacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import {
  HttpAdapter,
  HttpBearerAuthError,
  parseForwardUserBearer,
  withHttpUserBearer,
} from '../packages/engine/src/adapters/http/httpAdapter.js';
import { DEFAULT_POLICY } from '../packages/engine/src/adapters/http/egress.js';
import { DESCRIPTION_FORMAT, type HttpDescription } from '../packages/engine/src/adapters/http/httpDescription.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import type { RequestContext } from '../packages/engine/src/server/http/context.js';
import { HttpError } from '../packages/engine/src/server/http/reply.js';
import type { Bound } from '../packages/engine/src/server/http/trust.js';
import { NO_MOUNT } from '../packages/engine/src/shared/mount.js';
import type { RenderedHtmlPage } from '../packages/engine/src/server/clientHttp.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { defineMiddleware, isValidHttpHeader } from '../packages/mistri/src/server/app/appMiddleware.js';
import { defineRoute } from '../packages/mistri/src/server/app/appRoutes.js';
import {
  canonicalizeWebhookSignature,
  recordWebhookDelivery,
  verifyWebhookSignature,
} from '../packages/mistri/src/server/assistant/assistantExternal.js';
import { assistantWebhookRoute } from '../packages/mistri/src/server/http/assistantRoutes.js';
import { customRouteDispatch, runAppMiddleware } from '../packages/mistri/src/server/http/customRouteDispatch.js';
import {
  hasLocaleCookie,
  PublicPageCache,
  resolvePublicCachePlan,
  type PublicCachePlan,
} from '../packages/mistri/src/server/http/publicPageCache.js';
import { resolveSource } from '../packages/mistri/src/server/http/source.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { createAuthStoreReads, invalidateAuthStoreReads } from '../packages/mistri/src/server/auth/authStoreReads.js';
import {
  assertDelegatedTokenKey,
  createDelegatedTokenStore,
  withCommandUserToken,
  type DelegatedTokenAdapter,
} from '../packages/mistri/src/server/auth/delegatedTokens.js';
import { oidcConnectionOf, samlConnectionOf } from '../packages/mistri/src/server/auth/identityConfig.js';
import { oidcProvider, type Jose, type SignInEvidence } from '../packages/mistri/src/server/auth/identityProviders.js';
import { SecretsKeyMissing } from '../packages/mistri/src/server/integrations/integrationSecrets.js';
import { defineIntegration } from '../packages/mistri/src/server/integrations/integrationModule.js';
import { captureIntegrations } from '../packages/mistri/src/server/integrations/integrationDeclaration.js';
import {
  createIntegrationRuntime,
  integrationCalls,
  registerIntegrationRuntime,
} from '../packages/mistri/src/server/integrations/integrationRuntime.js';
import { openIntegrationStore, provisionSqliteIntegrations } from '../packages/mistri/src/adapters/integrations/integrationStore.js';
import { defineCommand } from '../packages/mistri/src/server/commands/businessCommands.js';
import { appCommandCatalog } from '../packages/mistri/src/server/commands/commandContracts.js';
import { executeBusinessCommand } from '../packages/mistri/src/server/commands/businessCommandExecution.js';
import { bindHttpBusinessCommands } from '../packages/mistri/src/server/commands/businessCommandLoader.js';
import { loadAppRuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { literal, shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { publicReference, publicReferencePattern } from '../packages/mistri/src/server/forms/publicReference.js';
import { createTenantTokenService } from '../packages/mistri/src/server/tenant/tenantTokenService.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import { publicActorId } from '../packages/mistri/src/shared/publicActor.js';
import { subscribe } from '../packages/mistri/src/server/processBus.js';
import type { SharedCacheHandle } from '../packages/mistri/src/server/cache/sharedCache.js';

/* ---------- Mock HTTP req/res helpers ---------- */

function mockReq(options: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  remoteAddress?: string;
}): IncomingMessage {
  const body = options.body !== undefined ? (Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body)) : undefined;
  const stream = Readable.from(body ? [body] : []) as unknown as IncomingMessage;
  stream.method = options.method ?? 'GET';
  stream.url = options.url ?? '/';
  stream.headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  (stream as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' };
  return stream;
}

class MockRes extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  readonly headers = new Map<string, string | string[]>();
  readonly chunks: Buffer[] = [];

  setHeader(name: string, value: string | string[]) {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }
  getHeader(name: string) {
    return this.headers.get(name.toLowerCase());
  }
  removeHeader(name: string) {
    this.headers.delete(name.toLowerCase());
  }
  writeHead(status: number, headers?: Record<string, string | string[]>) {
    this.statusCode = status;
    this.headersSent = true;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) this.headers.set(k.toLowerCase(), v);
    }
    return this;
  }
  write(chunk: Buffer | Uint8Array | string) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }
  end(chunk?: Buffer | Uint8Array | string) {
    if (chunk !== undefined) this.write(chunk);
    this.writableEnded = true;
    this.headersSent = true;
    this.emit('finish');
    return this;
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
    return this;
  }
  bodyText() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
  bodyJson<T = Record<string, unknown>>() {
    return JSON.parse(this.bodyText()) as T;
  }
}

/* ---------- Finding #1: MISTRI_API_READ_CACHE / AuthStoreReads invalidation ---------- */

test('Finding #1: AuthStoreReads.invalidate() and invalidateAuthStoreReads() clear L1, bump writeEpoch, set L2 marker, and publish auth.evict + session.evict', async () => {
  const markers = new Map<string, string>();
  const publishedL2: Array<{ channel: string; payload: unknown }> = [];
  const l2: SharedCacheHandle = {
    kind: 'memory',
    namespace: 'test',
    origin: 'test',
    canSeal: false,
    hashKey: (k) => k,
    mgetRaw: async () => [],
    getSealed: async () => undefined,
    setSealed: async () => {},
    openSealed: () => undefined,
    deleteKey: async () => {},
    setMarker: async (k, v) => {
      markers.set(k, v);
    },
    publish: async (channel, payload) => {
      publishedL2.push({ channel, payload });
    },
    subscribe: () => () => {},
  };

  let now = 1_000_000;
  const storeUrl = `postgres://user:pass@localhost:5432/auth_finding1_${Date.now()}`;
  const reads = createAuthStoreReads(storeUrl, 60_000, () => now, l2);

  let loadCount = 0;
  const v1 = await reads.read('tok:1', async () => ({ ok: ++loadCount }));
  assert.equal(v1.ok, 1);
  // Warm L1 hit
  const v1Hit = await reads.read('tok:1', async () => ({ ok: ++loadCount }));
  assert.equal(v1Hit.ok, 1);
  assert.equal(loadCount, 1);

  const epochBefore = reads.writeEpoch!();
  reads.invalidate!();
  assert.ok(reads.writeEpoch!() > epochBefore, 'invalidate() must bump writeEpoch for MISTRI_API_READ_CACHE');
  assert.equal(markers.size, 1, 'invalidate() must write L2 global rev marker');
  assert.equal(publishedL2.length, 1);
  assert.equal(publishedL2[0]!.channel, 'auth.evict');

  // Next read misses L1 and reloads
  const v2 = await reads.read('tok:1', async () => ({ ok: ++loadCount }));
  assert.equal(v2.ok, 2);

  // Also test process-wide invalidateAuthStoreReads(storeUrl) + session.evict bus
  const sharedUrl = `postgres://user:pass@localhost:5432/auth_finding1_shared_${Date.now()}`;
  const sharedReads = createAuthStoreReads(sharedUrl, 60_000, () => now);
  let sharedLoads = 0;
  await sharedReads.read('sess:a', async () => ({ n: ++sharedLoads }));
  assert.equal(sharedLoads, 1);
  const sharedEpochBefore = sharedReads.writeEpoch!();

  const busEvents: unknown[] = [];
  const unsub = subscribe('session.evict', (payload) => busEvents.push(payload));
  try {
    invalidateAuthStoreReads(sharedUrl, () => now);
  } finally {
    unsub();
  }
  assert.ok(sharedReads.writeEpoch!() > sharedEpochBefore, 'invalidateAuthStoreReads must bump shared.seq');
  assert.ok(busEvents.length >= 1, 'invalidateAuthStoreReads must publish session.evict on process bus');
  const reloaded = await sharedReads.read('sess:a', async () => ({ n: ++sharedLoads }));
  assert.equal(reloaded.n, 2, 'L1 cache must miss immediately after invalidateAuthStoreReads');
});

test('Finding #1: createTenantTokenService invokes onTokenRevoked immediately after token revocation commits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-finding1-tok-'));
  let runtime: Awaited<ReturnType<typeof createAppAuth>> | undefined;
  try {
    const authDbPath = join(dir, 'auth.db');
    const app = parseAppConfig(
      {
        id: 'desk',
        name: 'Desk',
        sources: { main: { connection: 'deskdb' } },
        home: 'items',
        auth: {
          store: authDbPath,
          rows: 'tenant',
          providers: ['email'],
          roles: { member: { read: ['item'], write: [] } },
        },
        api: { version: 1, roles: ['member'], integers: 'decimal-string', requestsPerMinute: 600, resources: { item: { fields: ['id'] } } },
        resources: { item: { owner: 'tenant' } },
        views: { items: { kind: 'list', from: 'item', label: 'Items', show: ['id'] } },
      },
      'test',
    );
    const loaded = { app, path: join(dir, 'app.json'), dir, pages: [], sources: {} } as never;
    runtime = await createAppAuth(loaded, {
      baseURL: 'http://127.0.0.1:1',
      trustedOrigins: ['http://127.0.0.1:1'],
      environment: { BETTER_AUTH_SECRET: randomBytes(32).toString('hex') },
    });
    assert.equal(await runtime.userAccessToken?.('u-1'), undefined);
    const sqlite = new DatabaseSync(authDbPath);
    sqlite
      .prepare('INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES (?,?,?,1,?,?,?,0)')
      .run('u-1', 'Alex', 'alex@example.com', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'member');
    sqlite.close();
    provisionSqliteApiTokenStore(authDbPath, { appId: app.id, storeId: randomUUID(), exclusions: [] });

    let revokedHooks = 0;
    const service = createTenantTokenService({
      loaded,
      catalog: { operations: [{ id: 'read:item', eligibleRoles: ['member'] }] },
      now: () => 2_000_000,
      onTokenRevoked: () => {
        revokedHooks++;
      },
    });

    const principal = {
      appId: app.id,
      tenantId: 't-1',
      tenantVersion: '1',
      source: { id: 'main', connection: 'deskdb' },
      deployment: 'test',
      membershipId: 'm-1',
      membershipVersion: '1',
      accountId: 'u-1',
      roles: ['member'],
      verifiedAt: 2_000_000,
      validUntil: 3_000_000,
    };
    const issued = await service.issue(principal, { label: 'CI reader', days: 7 });
    assert.equal(revokedHooks, 0);
    await service.revoke(principal, issued.id);
    assert.equal(revokedHooks, 1, 'onTokenRevoked must fire once immediately after revoke commits');
    // Second revoke is a no-op (already revoked) and must not re-fire
    await service.revoke(principal, issued.id);
    assert.equal(revokedHooks, 1);
  } finally {
    runtime?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- Finding #2: Assistant webhook HMAC canonicalization + bound doorRefusal ---------- */

test('Finding #2: canonicalizeWebhookSignature deduplicates replays across sha256=/case/whitespace variants and assistantWebhookRoute enforces bound doorRefusal', async () => {
  const secret = 'webhook-secret-test-value-32-bytes-long!';
  const body = Buffer.from(JSON.stringify({ event: 'ping' }), 'utf8');
  const rawHex = createHmac('sha256', secret).update(body).digest('hex');

  assert.equal(canonicalizeWebhookSignature(`sha256=${rawHex.toUpperCase()}`), rawHex);
  assert.equal(canonicalizeWebhookSignature(`  SHA256= ${rawHex}  `), rawHex);
  assert.equal(canonicalizeWebhookSignature(rawHex.toUpperCase()), rawHex);
  assert.equal(canonicalizeWebhookSignature('sha256=not-hex'), undefined);
  assert.equal(canonicalizeWebhookSignature(undefined), undefined);

  assert.equal(verifyWebhookSignature(body, secret, `sha256=${rawHex}`), true);
  assert.equal(verifyWebhookSignature(body, secret, rawHex.toUpperCase()), true);

  const key = `app-f2\0hook-${Date.now()}`;
  const now = Date.now();
  assert.equal(recordWebhookDelivery(key, body, `sha256=${rawHex}`, now), true, 'first delivery accepted');
  assert.equal(recordWebhookDelivery(key, body, rawHex.toUpperCase(), now + 100), false, 'raw uppercase replay rejected');
  assert.equal(
    recordWebhookDelivery(key, body, `SHA256= ${rawHex.toUpperCase()} `, now + 200),
    false,
    'prefixed mixed-case replay rejected',
  );

  // Test assistantWebhookRoute with bound doorRefusal (Host mismatch -> 403)
  const bound: Bound = {
    host: '127.0.0.1',
    port: 3000,
    allowedHosts: ['hooks.example.com'],
    trustedProxies: [],
  };
  const badHostReq = mockReq({
    method: 'POST',
    url: '/api/assistant/webhooks/demo/gh',
    headers: { host: 'evil.example.net' },
    body: '{}',
  });
  const badHostRes = new MockRes();
  const handled = await assistantWebhookRoute({
    req: badHostReq,
    res: badHostRes as unknown as ServerResponse,
    path: '/api/assistant/webhooks/demo/gh',
    registry: new Registry(),
    appHosts: [],
    bgLoop: () => async () => ({ status: 200, body: {}, carriable: false }),
    bound,
  });
  assert.equal(handled, true);
  assert.equal(badHostRes.statusCode, 403, 'mismatched Host must be refused with 403 via doorRefusal');
});

/* ---------- Findings #3 & #21: PublicPageCache locale-cookie bypass + bounded tagEpochs ---------- */

test('Finding #3: resolvePublicCachePlan bypasses caching on multi-locale apps when mistri-locale-<app> cookie is present', () => {
  const app = parseAppConfig(
    {
      id: 'portal',
      name: 'Portal',
      home: 'posts',
      auth: {
        providers: ['email'],
        public: { read: ['post'], cache: { fresh: '1 minute', stale: '5 minutes' } },
        roles: { viewer: { read: ['post'] } },
      },
      resources: { post: {} },
      views: { posts: { kind: 'list', from: 'post', label: 'Posts', show: ['id'] } },
    },
    'test',
  );

  const cleanReq = mockReq({ method: 'GET', headers: { 'accept-language': 'en-US' } });
  const planClean = resolvePublicCachePlan({
    req: cleanReq,
    served: app,
    identityId: undefined,
    privateBranding: false,
    placedFormPage: false,
    framed: false,
    consenting: false,
    multiLocale: true,
  });
  assert.ok(planClean, 'multi-locale anonymous request without locale cookie is cacheable');
  assert.equal(planClean.varyLanguage, true);

  const localeCookieReq = mockReq({
    method: 'GET',
    headers: { cookie: 'theme=dark; mistri-locale-portal=fr', 'accept-language': 'en-US' },
  });
  assert.equal(hasLocaleCookie(localeCookieReq.headers.cookie, 'portal'), true);
  assert.equal(hasLocaleCookie(localeCookieReq.headers.cookie, 'other'), false);

  const planWithCookie = resolvePublicCachePlan({
    req: localeCookieReq,
    served: app,
    identityId: undefined,
    privateBranding: false,
    placedFormPage: false,
    framed: false,
    consenting: false,
    multiLocale: true,
  });
  assert.equal(planWithCookie, undefined, 'locale override cookie must bypass shared ISR/CDN cache on multi-locale apps');

  // Non-multiLocale app ignores locale cookie
  const planSingleLocale = resolvePublicCachePlan({
    req: localeCookieReq,
    served: app,
    identityId: undefined,
    privateBranding: false,
    placedFormPage: false,
    framed: false,
    consenting: false,
    multiLocale: false,
  });
  assert.ok(planSingleLocale, 'single-locale app still caches normally');
});

test('Finding #21: PublicPageCache caps tagEpochs with LRU, bumps appEpochs on eviction, and clears all epoch maps on close()', async () => {
  let clock = 10_000;
  const cache = new PublicPageCache({ maxEntries: 32, maxTagEpochs: 3, now: () => clock });
  const renderPage = (label: string): RenderedHtmlPage => ({
    html: `<html>${label}</html>`,
    policy: "default-src 'self'",
    permissions: {},
    supportsCompression: true,
    complete: true,
  });
  const planA: PublicCachePlan = {
    policy: { fresh: '5 minutes' },
    tables: ['item'],
    tags: ['mistri:appA', 'mistri:appA:item', 'mistri:appA:tag:tag-1'],
    customTags: ['tag-1'],
    varyLanguage: false,
  };

  let renders = 0;
  const first = await cache.getOrRender({
    key: 'appA:/home',
    appId: 'appA',
    plan: planA,
    render: async () => renderPage(`v${++renders}`),
  });
  assert.equal(first?.status, 'MISS');
  assert.equal(renders, 1);

  // Confirm HIT before eviction
  const hit = await cache.getOrRender({
    key: 'appA:/home',
    appId: 'appA',
    plan: planA,
    render: async () => renderPage(`v${++renders}`),
  });
  assert.equal(hit?.status, 'HIT');
  assert.equal(renders, 1);

  // Fill tagEpochs beyond maxTagEpochs=3 so appA's oldest tag gets evicted
  cache.invalidateTags('appA', ['tag-old']);
  cache.invalidateTags('appB', ['t1', 't2', 't3']);
  assert.equal(cache.tagEpochSize, 3, 'tagEpochs must stay bounded at maxTagEpochs');

  // Evicting appA's tag must have bumped appA's appEpoch, invalidating appA:/home
  const afterEvict = await cache.getOrRender({
    key: 'appA:/home',
    appId: 'appA',
    plan: planA,
    render: async () => renderPage(`v${++renders}`),
  });
  assert.equal(afterEvict?.status, 'MISS', 'evicted tag must bump appEpoch so stale cached page re-renders');
  assert.equal(renders, 2);

  // close() must clear entries and all epoch maps
  cache.close();
  assert.equal(cache.size, 0);
  assert.equal(cache.tagEpochSize, 0);
});

/* ---------- Findings #4, #17, #23 & Track F(d): customRouteDispatch + appMiddleware ---------- */

function makeRouteCtx(options: {
  path: string;
  method?: string;
  headers?: Record<string, string>;
  identity?: { id?: string; who?: string; role?: string };
  bound?: Bound;
  routes?: ReturnType<typeof defineRoute>[];
  middleware?: ReturnType<typeof defineMiddleware>;
  userAccessToken?: (accountId: string, opts?: { provider?: string }) => Promise<string | undefined>;
}) {
  const req = mockReq({ method: options.method ?? 'GET', url: options.path, headers: options.headers });
  const res = new MockRes();
  const app = parseAppConfig(
    {
      id: 'demo',
      name: 'Demo',
      home: 'notes',
      auth: { providers: ['email'], public: { read: ['note'] }, roles: { member: { read: ['note'] } } },
      resources: { note: {} },
      views: { notes: { kind: 'list', from: 'note', label: 'Notes', show: ['id'] } },
    },
    'test',
  );
  const loadedRoutes = (options.routes ?? []).map((route, i) => ({
    file: `routes/r${i}.route.ts`,
    pattern: '/test',
    segments: [{ kind: 'static' as const, value: 'test' }],
    route,
  }));
  const host = {
    app: {
      app,
      pages: [],
      routes: loadedRoutes,
      ...(options.middleware ? { middleware: { file: 'middleware.ts', middleware: options.middleware } } : {}),
    },
    ...(options.userAccessToken ? { auth: { userAccessToken: options.userAccessToken } } : {}),
  };
  const ctx = {
    req,
    res: res as unknown as ServerResponse,
    path: options.path,
    url: new URL(`http://localhost${options.path}`),
    registry: new Registry(),
    bound: options.bound ?? { host: '127.0.0.1', port: 3000, allowedHosts: ['localhost'], trustedProxies: [] },
    mount: NO_MOUNT,
    identity: options.identity ?? {},
    appHosts: [host],
    signedIn: host,
    configViews: [],
    configQueries: [],
    configPages: [],
    configLayouts: [],
    policyUnavailable: false,
    trusted: true,
    appConfigured: true,
    commandRequest: false,
    commandRefusal: () => {},
  } as unknown as RequestContext;
  return { ctx, req, res };
}

test('Finding #4: customRouteDispatch excludes responses from Cache-Control: public when Authorization or authProxyHeader is present', async () => {
  const route = defineRoute({
    methods: ['GET'],
    auth: 'public',
    cache: { fresh: '1 minute', stale: '5 minutes', tags: ['news'] },
    handle: ({ json }) => json({ ok: true }),
  });

  // Clean anonymous request -> public Cache-Control
  const clean = makeRouteCtx({ path: '/demo/test', routes: [route] });
  assert.equal(await customRouteDispatch(clean.ctx), true);
  assert.equal(clean.res.statusCode, 200);
  assert.match(String(clean.res.getHeader('cache-control')), /^public,/);

  // Request with Authorization header -> must NOT get public Cache-Control
  const withAuth = makeRouteCtx({
    path: '/demo/test',
    headers: { authorization: 'Bearer some-token' },
    routes: [route],
  });
  assert.equal(await customRouteDispatch(withAuth.ctx), true);
  assert.equal(withAuth.res.statusCode, 200);
  assert.equal(withAuth.res.getHeader('cache-control'), 'private, no-store');

  // Request with configured authProxyHeader -> must NOT get public Cache-Control
  const withProxy = makeRouteCtx({
    path: '/demo/test',
    headers: { 'x-forwarded-user': 'alice@example.com' },
    bound: {
      host: '127.0.0.1',
      port: 3000,
      allowedHosts: ['localhost'],
      trustedProxies: [],
      identityHeader: 'X-Forwarded-User',
    },
    routes: [route],
  });
  assert.equal(await customRouteDispatch(withProxy.ctx), true);
  assert.equal(withProxy.res.statusCode, 200);
  assert.equal(withProxy.res.getHeader('cache-control'), 'private, no-store');
});

test('Finding #17: writeWebResponse cancels streaming ReadableStream reader immediately on res close', async () => {
  let cancelled = false;
  let releasePull: (() => void) | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: hello\n\n'));
    },
    pull() {
      return new Promise<void>((resolve) => {
        releasePull = resolve;
      });
    },
    cancel() {
      cancelled = true;
      releasePull?.();
    },
  });

  const route = defineRoute({
    methods: ['GET'],
    auth: 'public',
    handle: ({ sse }) => sse(stream),
  });
  const { ctx, res } = makeRouteCtx({ path: '/demo/test', routes: [route] });
  const dispatchPromise = customRouteDispatch(ctx);

  // Wait briefly for first chunk to flush and reader.read() to park on pull()
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cancelled, false);
  res.destroy();
  await dispatchPromise;
  assert.equal(cancelled, true, 'stream reader must be cancelled on response close');
});

test('Finding #23: throwing middlewareMatches predicate and invalid ctx.header() return clean 500 JSON instead of unhandled throw', async () => {
  assert.equal(isValidHttpHeader('x-custom', 'ok-value'), true);
  assert.equal(isValidHttpHeader('x-custom', 'bad\r\nInjected: 1'), false);
  assert.equal(isValidHttpHeader('bad name', 'ok'), false);
  assert.equal(isValidHttpHeader('', 'ok'), false);

  // Throwing match predicate
  const throwingMatch = defineMiddleware({
    match: () => {
      throw new Error('boom in match');
    },
    handle: () => {},
  });
  const m1 = makeRouteCtx({ path: '/demo/page', middleware: throwingMatch });
  const out1 = await runAppMiddleware(m1.ctx);
  assert.equal(out1.kind, 'handled');
  assert.equal(m1.res.statusCode, 500);
  assert.deepEqual(m1.res.bodyJson(), { error: 'Middleware error.' });

  // Malformed header value with CR/LF inside ctx.header()
  const badHeaderMw = defineMiddleware({
    handle: (ctx) => {
      ctx.header('x-trace', 'safe\r\nSet-Cookie: evil=1');
    },
  });
  const m2 = makeRouteCtx({ path: '/demo/page', middleware: badHeaderMw });
  const out2 = await runAppMiddleware(m2.ctx);
  assert.equal(out2.kind, 'handled');
  assert.equal(m2.res.statusCode, 500);
  assert.deepEqual(m2.res.bodyJson(), { error: 'Middleware error.' });
  assert.equal(m2.res.getHeader('x-trace'), undefined);
});

test('Track F(d): defineRoute exposes userToken(provider?) for signed-in callers and returns undefined for anonymous callers', async () => {
  const seenCalls: Array<{ accountId: string; provider?: string }> = [];
  const route = defineRoute({
    methods: ['GET'],
    auth: 'public',
    handle: async ({ json, userToken }) => {
      const def = await userToken();
      const named = await userToken('entra');
      return json({ def: def ?? null, named: named ?? null });
    },
  });

  // Anonymous caller -> undefined
  const anon = makeRouteCtx({
    path: '/demo/test',
    routes: [route],
    userAccessToken: async () => 'should-never-be-called',
  });
  await customRouteDispatch(anon.ctx);
  assert.deepEqual(anon.res.bodyJson(), { def: null, named: null });

  // Signed-in caller -> resolves via AppAuthRuntime.userAccessToken
  const authed = makeRouteCtx({
    path: '/demo/test',
    routes: [route],
    identity: { id: 'acct-42', who: 'ada@example.com', role: 'member' },
    userAccessToken: async (accountId, opts) => {
      seenCalls.push({ accountId, ...(opts?.provider ? { provider: opts.provider } : {}) });
      return opts?.provider === 'entra' ? 'tok-entra-42' : 'tok-default-42';
    },
  });
  await customRouteDispatch(authed.ctx);
  assert.deepEqual(authed.res.bodyJson(), { def: 'tok-default-42', named: 'tok-entra-42' });
  assert.deepEqual(seenCalls, [{ accountId: 'acct-42' }, { accountId: 'acct-42', provider: 'entra' }]);
});

/* ---------- Track F(a): OIDC config, encrypted delegated token storage, refresh rotation ---------- */

test('Track F(a): oidcConnectionOf validates forwardTokens and rejects it on SAML; production requires MISTRI_SECRETS_KEY', () => {
  const oidcOn = oidcConnectionOf(
    {
      name: 'entra',
      kind: 'oidc',
      issuer: 'https://login.example.com/v2.0',
      clientId: 'client-1',
      scopes: ['api://orders/read', 'offline_access'],
      forwardTokens: true,
    },
    'mistri.json',
  );
  assert.equal(oidcOn.forwardTokens, true);
  assert.deepEqual(oidcOn.scopes, ['api://orders/read', 'offline_access']);

  const oidcOff = oidcConnectionOf(
    { name: 'basic', kind: 'oidc', issuer: 'https://login.example.com/v2.0', clientId: 'client-1', forwardTokens: false },
    'mistri.json',
  );
  assert.equal(oidcOff.forwardTokens, undefined);

  assert.throws(
    () =>
      oidcConnectionOf(
        { name: 'bad', kind: 'oidc', issuer: 'https://login.example.com/v2.0', clientId: 'client-1', forwardTokens: 'yes' },
        'mistri.json',
      ),
    /forwardTokens/,
  );

  assert.throws(
    () =>
      samlConnectionOf(
        {
          name: 'corp',
          kind: 'saml',
          entityId: 'urn:corp',
          ssoUrl: 'https://idp.example.com/sso',
          certificates: ['x'],
          forwardTokens: true,
        },
        'mistri.json',
      ),
    /takes no "forwardTokens"/,
  );

  // Production refuses missing MISTRI_SECRETS_KEY; dev allows ephemeral key
  const emptyEnv: NodeJS.ProcessEnv = { NODE_ENV: 'production' };
  const prevKey = process.env.MISTRI_SECRETS_KEY;
  delete process.env.MISTRI_SECRETS_KEY;
  try {
    assert.throws(() => assertDelegatedTokenKey('app-prod', emptyEnv, false), SecretsKeyMissing);
    assert.throws(() => assertDelegatedTokenKey('app-prod', emptyEnv, true), SecretsKeyMissing);
    assert.doesNotThrow(() => assertDelegatedTokenKey('app-dev', { NODE_ENV: 'development' }, true));
  } finally {
    if (prevKey !== undefined) process.env.MISTRI_SECRETS_KEY = prevKey;
  }
});

test('Track F(a): OIDC provider captures delegated tokens when forwardTokens=true, seals at rest with AES-256-GCM, and refreshes/rotates expired tokens', async () => {
  // Spin up a local mock OIDC provider with discovery, token exchange, and refresh_token rotation
  const refreshCalls: Array<{ refreshToken: string }> = [];
  let tokenIssueCount = 0;
  let failRefresh = false;

  const idpServer = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/.well-known/openid-configuration') {
      const origin = `http://${req.headers.host}`;
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          jwks_uri: `${origin}/jwks`,
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        }),
      );
      return;
    }
    if (u.pathname === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [] }));
      return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const grant = params.get('grant_type');
        if (grant === 'authorization_code') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              id_token: 'mock-id-token-1',
              access_token: 'initial-access-secret-xyz',
              refresh_token: 'initial-refresh-secret-abc',
              expires_in: 300,
              scope: 'openid profile email api://orders/read offline_access',
              token_type: 'Bearer',
            }),
          );
          return;
        }
        if (grant === 'refresh_token') {
          refreshCalls.push({ refreshToken: params.get('refresh_token') ?? '' });
          if (failRefresh) {
            res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          tokenIssueCount++;
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              access_token: `rotated-access-${tokenIssueCount}`,
              refresh_token: `rotated-refresh-${tokenIssueCount}`,
              expires_in: 3600,
              scope: 'openid profile email api://orders/read offline_access',
            }),
          );
          return;
        }
        res.writeHead(400).end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  idpServer.listen(0, '127.0.0.1');
  await once(idpServer, 'listening');
  const port = (idpServer.address() as { port: number }).port;
  const issuerUrl = `http://127.0.0.1:${port}`;

  try {
    const reqCtx = {};
    const evidence = new WeakMap<object, SignInEvidence>();
    const jose: Jose = {
      createLocalJWKSet: () => async () => ({}),
      createRemoteJWKSet: () => ({}),
      jwtVerify: async () => ({
        payload: {
          sub: 'sub-user-1',
          email: 'ada@example.com',
          email_verified: true,
          nonce: 'nonce-123',
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 300,
        },
      }),
    };

    const provider = oidcProvider(
      {
        kind: 'oidc',
        name: 'entra',
        issuer: issuerUrl,
        clientId: 'client-1',
        scopes: ['api://orders/read', 'offline_access'],
        forwardTokens: true,
        insecure: true,
      },
      {
        jose,
        where: 'test',
        current: () => reqCtx,
        evidence,
        signUp: () => true,
      },
    );

    // 1. Authorization URL merges default scopes + configured scopes
    const authUrl = await provider.createAuthorizationURL({
      state: 'st-1',
      codeVerifier: 'verifier-1234567890',
      idTokenNonce: 'nonce-123',
      redirectURI: 'http://localhost/callback/entra',
    });
    assert.equal(authUrl.searchParams.get('scope'), 'openid profile email api://orders/read offline_access');

    // 2. Code exchange returns ONLY idToken/tokenType to Better Auth (never plaintext access/refresh token)
    const exchanged = await provider.validateAuthorizationCode({
      code: 'code-1',
      codeVerifier: 'verifier-1234567890',
      redirectURI: 'http://localhost/callback/entra',
    });
    assert.equal(exchanged.idToken, 'mock-id-token-1');
    assert.equal('accessToken' in exchanged, false, 'Better Auth must never receive plaintext accessToken');
    assert.equal('refreshToken' in exchanged, false, 'Better Auth must never receive plaintext refreshToken');

    // 3. getUserInfo attaches delegatedToken to SignInEvidence
    const userInfo = await provider.getUserInfo({ idToken: 'mock-id-token-1', expectedIdTokenNonce: 'nonce-123' });
    assert.ok(userInfo);
    const recordedEvidence = evidence.get(reqCtx);
    assert.ok(recordedEvidence?.delegatedToken);
    assert.equal(recordedEvidence.delegatedToken.accessToken, 'initial-access-secret-xyz');
    assert.equal(recordedEvidence.delegatedToken.refreshToken, 'initial-refresh-secret-abc');
    assert.equal(recordedEvidence.delegatedToken.providerId, 'entra');

    // 4. Encrypted persistence + refresh rotation + concurrency coalescing
    const rows = new Map<string, Record<string, unknown>>();
    const adapter: DelegatedTokenAdapter = {
      async create({ data }) {
        rows.set(String(data.id), { ...data });
        return data;
      },
      async findOne({ where }) {
        const id = where.find((w) => w.field === 'id')?.value;
        return (id !== undefined ? (rows.get(String(id)) ?? null) : null) as never;
      },
      async findMany({ where }) {
        const identifier = where.find((w) => w.field === 'identifier')?.value;
        return [...rows.values()].filter((r) => r.identifier === identifier) as never;
      },
      async delete({ where }) {
        const id = where.find((w) => w.field === 'id')?.value;
        if (id !== undefined) rows.delete(String(id));
      },
      async deleteMany() {
        return 0;
      },
    };

    const secretsKey = randomBytes(32).toString('hex');
    let nowMs = Date.now();
    const store = createDelegatedTokenStore({
      appId: 'orders',
      adapter: async () => adapter,
      providers: new Map([[provider.id, provider]]),
      environment: { MISTRI_SECRETS_KEY: secretsKey, NODE_ENV: 'production' },
      development: false,
      now: () => nowMs,
    });

    await store.save('acct-1', {
      ...recordedEvidence.delegatedToken,
      accessTokenExpiresAt: nowMs + 120_000,
    });

    // Verify ciphertext at rest contains ZERO plaintext token material
    assert.equal(rows.size, 1);
    const storedRow = [...rows.values()][0]!;
    const rawSealed = String(storedRow.value);
    assert.match(rawSealed, /^v1\./);
    assert.equal(rawSealed.includes('initial-access-secret-xyz'), false);
    assert.equal(rawSealed.includes('initial-refresh-secret-abc'), false);

    // Unexpired (> 60s remaining) returns stored token without hitting refresh endpoint
    assert.equal(await store.userAccessToken('acct-1'), 'initial-access-secret-xyz');
    assert.equal(await store.userAccessToken('acct-1', { provider: 'entra' }), 'initial-access-secret-xyz');
    assert.equal(await store.userAccessToken('acct-1', { provider: 'other' }), undefined);
    assert.equal(refreshCalls.length, 0);

    // Advance clock to within 60s of expiry -> triggers refresh + coalesces concurrent calls
    nowMs += 70_000;
    const [r1, r2] = await Promise.all([store.userAccessToken('acct-1'), store.userAccessToken('acct-1')]);
    assert.equal(r1, 'rotated-access-1');
    assert.equal(r2, 'rotated-access-1');
    assert.equal(refreshCalls.length, 1, 'concurrent refreshes must coalesce into one IdP call');
    assert.equal(refreshCalls[0]!.refreshToken, 'initial-refresh-secret-abc');

    // Verify rotated refresh token was persisted and used on next refresh
    nowMs += 3_600_000;
    const r3 = await store.userAccessToken('acct-1');
    assert.equal(r3, 'rotated-access-2');
    assert.equal(refreshCalls.length, 2);
    assert.equal(refreshCalls[1]!.refreshToken, 'rotated-refresh-1');

    // When refresh fails, returns undefined cleanly
    failRefresh = true;
    nowMs += 3_600_000;
    assert.equal(await store.userAccessToken('acct-1'), undefined);

    // Tampered ciphertext returns undefined cleanly (AAD/auth tag verification)
    const rowId = String(storedRow.id);
    rows.set(rowId, { ...storedRow, value: rawSealed.slice(0, -4) + 'AAAA' });
    assert.equal(await store.userAccessToken('acct-1'), undefined);
  } finally {
    idpServer.close();
  }
});

/* ---------- Track F(b): defineIntegration actions userToken ---------- */

test('Track F(b): defineIntegration action receives userToken for signed-in command lookups and omits it for jobs/webhooks/anonymous', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-trackf-int-'));
  const prevSecrets = process.env.MISTRI_SECRETS_KEY;
  process.env.MISTRI_SECRETS_KEY = randomBytes(32).toString('hex');
  try {
    const dbPath = join(dir, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`CREATE TABLE task (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);`);
    sqlite.close();
    migrateSqliteCommandJournal(dbPath);

    const observedTokens: Array<{ label: string; hasFn: boolean; value: string | undefined }> = [];
    const customIntegration = defineIntegration({
      name: 'downstream',
      secrets: [],
      client: () => ({ ok: true }),
      actions: {
        sync: {
          input: shape({ label: text() }),
          output: shape({ echoed: text() }),
          run: async (_client, input: { label: string }, { userToken }) => {
            const val = userToken ? await userToken('entra') : undefined;
            observedTokens.push({ label: input.label, hasFn: typeof userToken === 'function', value: val });
            return { echoed: val ?? 'none' };
          },
        },
      },
    });

    const syncTask = defineCommand({
      source: 'main',
      target: 'task',
      targets: 'none',
      integrations: { downstream: ['sync'] },
      input: { label: { type: 'text' } },
      output: shape({ synced: text() }),
      lookup: async ({ integrations }, input) => {
        const out = await integrations.downstream.sync({ label: input.label });
        return { synced: out.echoed };
      },
      handle: async ({ lookup }) => ({ synced: (lookup as { synced: string }).synced }),
    });
    const syncTaskPublic = defineCommand({
      source: 'main',
      target: 'task',
      targets: 'none',
      public: true,
      integrations: { downstream: ['sync'] },
      input: { label: { type: 'text' } },
      output: shape({ reference: text({ pattern: publicReferencePattern('INT') }), message: literal('received') }),
      lookup: async ({ integrations }, input) => {
        const out = await integrations.downstream.sync({ label: input.label });
        return { synced: out.echoed };
      },
      handle: async () => ({ reference: publicReference('INT'), message: 'received' as const }),
    });
    const commands = { syncTask, syncTaskPublic };
    const catalog = appCommandCatalog(commands, { sources: { main: { connection: 'workdb', default: true } } });

    const app = parseAppConfig(
      {
        id: 'work',
        name: 'Work',
        sources: { main: { connection: 'workdb' } },
        home: 'tasks',
        auth: {
          providers: ['email'],
          public: { read: ['task'] },
          roles: {
            member: { read: ['task'], write: false, commands: ['syncTask'] },
            svc: { service: true, read: ['task'], write: false, commands: ['syncTask'] },
          },
        },
        resources: { task: { access: 'write' } },
        views: {
          tasks: { kind: 'list', from: 'task', label: 'Tasks', show: ['id'] },
          intake: { kind: 'form', command: 'syncTaskPublic', public: true, label: 'Intake' },
        },
      },
      'test',
      { commands: catalog },
    );

    provisionSqliteIntegrations(dbPath);
    const intStore = await openIntegrationStore({ sqlite: dbPath });
    const intRuntime = createIntegrationRuntime({
      appId: app.id,
      declared: captureIntegrations({ use: [customIntegration] }, new Map(), (msg) => {
        throw new Error(msg);
      }),
      store: intStore,
    });
    const unregister = registerIntegrationRuntime(intRuntime);

    try {
      // Direct integrationCalls test
      const callsWith = integrationCalls({
        appId: app.id,
        tenant: '',
        commandId: 'c1',
        actorId: 'u-1',
        idempotencyKey: 'k-direct-1',
        signal: new AbortController().signal,
        declared: { downstream: ['sync'] },
        userToken: async (p) => `bearer-${p ?? 'default'}`,
      });
      const resDirect = await callsWith.downstream.sync({ label: 'direct' });
      assert.equal(resDirect.echoed, 'bearer-entra');

      // Full command execution via executeBusinessCommand
      const registry = new Registry();
      registry.add({ id: 'workdb', name: 'WorkDb', url: dbPath, source: 'config', writable: true });
      const resources = await loadAppRuntimeResources(registry, app, 'workdb');
      const { binding } = bindHttpBusinessCommands(app, commands, resources, () => true);

      // 1. Signed-in command via withCommandUserToken -> receives userToken
      const signedInRes = await withCommandUserToken(
        async (provider) => `user-tok-${provider ?? 'any'}`,
        () =>
          executeBusinessCommand(
            binding,
            { id: 'u-1', appId: app.id, roles: ['member'] },
            {
              command: 'syncTask',
              commandVersion: 1,
              key: {},
              expectedVersion: 0,
              input: { label: 'signed-in' },
              idempotencyKey: randomUUID(),
            },
          ),
      );
      assert.deepEqual(signedInRes.result, { synced: 'user-tok-entra' });

      // 2. Background job (door: 'job') -> userToken MUST be omitted even if ALS has one
      const jobRes = await withCommandUserToken(
        async () => 'should-not-leak',
        () =>
          executeBusinessCommand(
            binding,
            { id: 'u-1', appId: app.id, roles: ['member'] },
            { command: 'syncTask', commandVersion: 1, key: {}, expectedVersion: 0, input: { label: 'job' }, idempotencyKey: randomUUID() },
            { door: 'job' },
          ),
      );
      assert.deepEqual(jobRes.result, { synced: 'none' });

      // 3. Service / webhook actor -> userToken MUST be omitted
      const svcRes = await executeBusinessCommand(
        binding,
        { id: 'service:webhook-sync', appId: app.id, roles: ['svc'], kind: 'service' },
        { command: 'syncTask', commandVersion: 1, key: {}, expectedVersion: 0, input: { label: 'webhook' }, idempotencyKey: randomUUID() },
        { userToken: async () => 'should-not-leak' },
      );
      assert.deepEqual(svcRes.result, { synced: 'none' });

      // 4. Anonymous / public actor -> userToken MUST be omitted
      const pubRes = await executeBusinessCommand(
        binding,
        { id: publicActorId('intake'), appId: app.id, roles: [], kind: 'public', form: 'intake' },
        {
          command: 'syncTaskPublic',
          commandVersion: 1,
          key: {},
          expectedVersion: 0,
          input: { label: 'anon' },
          idempotencyKey: randomUUID(),
        },
        { userToken: async () => 'should-not-leak' },
      );
      assert.equal((pubRes.result as { message?: string }).message, 'received');

      const byLabel = new Map(observedTokens.map((x) => [x.label, x]));
      assert.equal(byLabel.get('signed-in')?.hasFn, true);
      assert.equal(byLabel.get('signed-in')?.value, 'user-tok-entra');
      assert.equal(byLabel.get('job')?.hasFn, false);
      assert.equal(byLabel.get('webhook')?.hasFn, false);
      assert.equal(byLabel.get('anon')?.hasFn, false);
    } finally {
      unregister();
      intStore.close();
    }
  } finally {
    if (prevSecrets === undefined) delete process.env.MISTRI_SECRETS_KEY;
    else process.env.MISTRI_SECRETS_KEY = prevSecrets;
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- Track F(c): "kind": "http" external OpenAPI forwardUserBearer ---------- */

test('Track F(c): HttpAdapter with forwardUserBearer attaches caller Bearer token, bypasses shared cache, and refuses anonymous/tokenless callers with 401', async () => {
  assert.equal(parseForwardUserBearer(undefined, 'conn'), undefined);
  assert.equal(parseForwardUserBearer(false, 'conn'), undefined);
  assert.equal(parseForwardUserBearer(true, 'conn'), true);
  assert.equal(parseForwardUserBearer('entra', 'conn'), 'entra');
  assert.throws(() => parseForwardUserBearer('INVALID PROVIDER', 'conn'), /forwardUserBearer/);

  const seenAuthHeaders: string[] = [];
  const apiServer = createServer((req, res) => {
    const auth = String(req.headers.authorization ?? '');
    seenAuthHeaders.push(auth);
    if (auth === 'Bearer alice-token') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ id: 1, owner: 'alice' }]));
      return;
    }
    if (auth === 'Bearer bob-token') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ id: 2, owner: 'bob' }]));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
  });
  apiServer.listen(0, '127.0.0.1');
  await once(apiServer, 'listening');
  const port = (apiServer.address() as { port: number }).port;

  try {
    const description: HttpDescription = {
      format: DESCRIPTION_FORMAT,
      title: 'OrdersApi',
      version: '1',
      resources: [
        {
          name: 'records',
          list: '/records',
          item: '/records/{id}',
          key: 'id',
          rows: '',
          paging: { kind: 'none' },
          filters: {},
          columns: [
            { name: 'id', type: 'integer', nullable: false, readOnly: false },
            { name: 'owner', type: 'string', nullable: false, readOnly: false },
          ],
          guesses: [],
        },
      ],
    };

    const cacheStore = new MemoryCacheStore();
    let cacheGets = 0;
    let cacheSets = 0;
    const spyingCache = {
      kind: 'memory' as const,
      async get(k: string) {
        cacheGets++;
        return cacheStore.get(k);
      },
      async set(k: string, v: string, ttlMs: number) {
        cacheSets++;
        return cacheStore.set(k, v, ttlMs);
      },
      async delete(k: string) {
        return cacheStore.delete(k);
      },
      async incr(k: string, ttlMs: number) {
        return cacheStore.incr(k, ttlMs);
      },
      async close() {},
    };

    const adapter = new HttpAdapter({
      base: new URL(`http://127.0.0.1:${port}/`),
      description,
      label: 'OrdersApi',
      auth: { header: 'authorization', value: 'Bearer static-fallback-must-not-be-used' },
      forwardUserBearer: 'entra',
      policy: { ...DEFAULT_POLICY, insecure: true, allowPrivate: true },
      cache: { store: spyingCache, ttlMs: 60_000 },
    });

    // 1. Anonymous / no scope -> refuses with HttpBearerAuthError (status 401), never sends HTTP request
    await assert.rejects(
      () => adapter.query({ table: 'records', columns: ['id', 'owner'], limit: 10, offset: 0 }),
      (err: unknown) => err instanceof HttpBearerAuthError && err.status === 401,
    );
    assert.equal(seenAuthHeaders.length, 0, 'anonymous call must be refused before reaching upstream API');

    // 2. Scope returning undefined (tokenless caller) -> refuses with 401
    await assert.rejects(
      () =>
        withHttpUserBearer(
          async () => undefined,
          () => adapter.query({ table: 'records', columns: ['id', 'owner'], limit: 10, offset: 0 }),
        ),
      (err: unknown) => err instanceof HttpBearerAuthError && err.status === 401,
    );
    assert.equal(seenAuthHeaders.length, 0);

    // 3. Alice's call forwards Alice's token (passing provider='entra') and bypasses shared cache
    const requestedProviders: Array<string | undefined> = [];
    const aliceResult = await withHttpUserBearer(
      async (provider) => {
        requestedProviders.push(provider);
        return 'alice-token';
      },
      () => adapter.query({ table: 'records', columns: ['id', 'owner'], limit: 10, offset: 0 }),
    );
    assert.deepEqual(aliceResult.rows, [{ id: 1, owner: 'alice' }]);
    assert.deepEqual(requestedProviders, ['entra']);

    // 4. Bob's call gets Bob's data (never Alice's cached response!)
    const bobResult = await withHttpUserBearer(
      async () => 'bob-token',
      () => adapter.query({ table: 'records', columns: ['id', 'owner'], limit: 10, offset: 0 }),
    );
    assert.deepEqual(bobResult.rows, [{ id: 2, owner: 'bob' }]);
    assert.deepEqual(seenAuthHeaders, ['Bearer alice-token', 'Bearer bob-token']);
    assert.equal(cacheGets, 0, 'shared response cache must be bypassed for forwardUserBearer reads');
    assert.equal(cacheSets, 0, 'shared response cache must never store forwardUserBearer responses');

    // 5. End-to-end through resolveSource: translates HttpBearerAuthError -> HttpError(401) for anonymous and forwards for signed-in
    const registry = new Registry();
    registry.add({
      id: 'orders-api',
      name: 'OrdersApi',
      url: `http://127.0.0.1:${port}/`,
      source: 'config',
      http: { description, insecure: true },
      forwardUserBearer: 'entra',
    } as never);
    // Stub open() on registry to return our adapter directly with allowPrivate
    const origOpen = registry.open.bind(registry);
    const schema = await adapter.introspect();
    registry.open = async (id: string) => (id === 'orders-api' ? { adapter, schema, config: registry.configOf(id)! } : origOpen(id));

    const app = parseAppConfig(
      {
        id: 'extapp',
        name: 'ExtApp',
        connection: 'orders-api',
        home: 'records',
        auth: { providers: ['email'], public: { read: ['records'] }, roles: { member: { read: ['records'] } } },
        resources: { records: {} },
        views: { records: { kind: 'list', from: 'records', label: 'Records', show: ['id', 'owner'] } },
      },
      'test',
    );
    const makeSourceCtx = (identity: { id?: string; who?: string; role?: string }) =>
      ({
        req: mockReq({ method: 'GET', url: '/api/query' }),
        res: new MockRes() as unknown as ServerResponse,
        path: '/api/query',
        url: new URL('http://localhost/api/query'),
        registry,
        bound: { host: '127.0.0.1', port: 3000, allowedHosts: ['localhost'], trustedProxies: [] },
        mount: NO_MOUNT,
        identity,
        appHosts: [
          {
            app: { app, pages: [] },
            auth: {
              userAccessToken: async (accountId: string, opts?: { provider?: string }) =>
                accountId === 'acct-alice' && opts?.provider === 'entra' ? 'alice-token' : undefined,
            },
          },
        ],
        configViews: [],
        configQueries: [],
        configPages: [],
        configLayouts: [],
        policyUnavailable: false,
        trusted: true,
        appConfigured: true,
        commandRequest: false,
        commandRefusal: () => {},
      }) as unknown as RequestContext;

    const anonSrc = await resolveSource(makeSourceCtx({}), 'extapp');
    await assert.rejects(
      () => anonSrc.adapter.query({ table: 'records', columns: ['id', 'owner'], limit: 10, offset: 0 }),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );

    const aliceSrc = await resolveSource(makeSourceCtx({ id: 'acct-alice', who: 'alice@example.com', role: 'member' }), 'extapp');
    const resolvedRows = await aliceSrc.adapter.query({ table: 'records', columns: ['id', 'owner'], limit: 10, offset: 0 });
    assert.deepEqual(resolvedRows.rows, [{ id: 1, owner: 'alice' }]);
  } finally {
    apiServer.close();
  }
});
