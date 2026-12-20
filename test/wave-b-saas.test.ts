/**
 * Wave B (v1.6.0 — SaaS Production Power) end-to-end regression suite covering
 * all 7 work packages:
 *   B1: PostgreSQL concurrent job workers (`maxInFlight` up to 64 on PG, capped at 1 on SQLite)
 *   B2: Direct-to-bucket presigned PUT uploads (sign, head, commit, quota & scope refusals, tickets)
 *   B3: HTTP email adapters (Resend, Postmark, AWS SES v2 SigV4) + XSS-safe HTML templates
 *   B4: App API timestamp/decimal filters & sorts, bracket operators (`ne`, `contains`, `startsWith`, `isNull`),
 *       OpenAPI meta endpoints (`/$whoami`, `/$events`, `/$scope`), and Valkey distributed rate limiting + per-token tiers
 *   B5: Modern SaaS auth plugins (`twoFactor`, `magicLink`, `emailOtp`, `passkey`), self-service personal API keys,
 *       and OAuth 2.1 `grant_type=client_credentials`
 *   B6: Self-serve tenant onboarding, general quota hooks (`maxSeats`, `maxStorageBytes`, `apiRequestsPerMinute`),
 *       branded invitation email delivery, and O(1) readiness probe
 *   B7: Structured JSON stdout logging (`MISTRI_LOG_FORMAT=json`) with trace/span correlation and zero secret/detail leaks
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { jobStorePolicy, maxWritersForUrl, POSTGRES_SOURCE_WRITERS } from '../packages/mistri/src/server/jobs/jobLoader.js';
import { capturedJobModule, defineJob, defineJobs } from '../packages/mistri/src/server/jobs/jobModule.js';
import { Bucket } from '../packages/mistri/src/server/files/bucket.js';
import { commitDirectUpload, DirectUploadTicketStore, presignDirectUpload } from '../packages/mistri/src/server/files/presignedUpload.js';
import { composeMessage, renderPlatformEmailHtml } from '../packages/mistri/src/server/email/email.js';
import { parseHttpEmailUrl, sendHttpEmail } from '../packages/mistri/src/server/email/httpEmail.js';
import { checkApiReadCatalog } from '../packages/mistri/src/server/api/apiReadCatalog.js';
import { parseApiListParams } from '../packages/mistri/src/server/api/apiListParams.js';
import { validateApiFilters } from '../packages/mistri/src/server/api/apiTypedFilters.js';
import { apiMetaPaths, withApiMetaEndpoints } from '../packages/mistri/src/server/api/apiOpenApiDocument.js';
import { renderApiReadOpenApi } from '../packages/mistri/src/server/api/apiReadOpenApi.js';
import { apiAdmission, createValkeyRateLimiter } from '../packages/mistri/src/server/api/apiHttpAdmission.js';
import { buildModernAuthPlugins, hasModernAuthPlugins } from '../packages/mistri/src/server/auth/authModernPlugins.js';
import {
  createPersonalApiToken,
  createSelfServiceApiTokenHandler,
  listPersonalApiTokens,
  revokePersonalApiToken,
  type SelfServiceTokenStore,
  type StoredApiToken,
} from '../packages/mistri/src/server/auth/selfServiceApiTokens.js';
import {
  authenticateConfidentialClient,
  extractConfidentialCredentials,
  issueClientCredentialsToken,
} from '../packages/mistri/src/server/auth/oauthClientCredentials.js';
import { oauthConnectionOf } from '../packages/mistri/src/server/auth/identityConfig.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import {
  checkSeatQuota,
  checkStorageQuota,
  resolveTenantQuotas,
  tenantApiRateLimit,
} from '../packages/mistri/src/server/tenant/tenantQuotas.js';
import {
  createSelfServeTenantHandler,
  evaluateTenantHostReadiness,
  executeSelfServeTenantOnboarding,
  sendTenantInvitationEmail,
  slugifyTenantId,
} from '../packages/mistri/src/server/tenant/tenantSelfServe.js';
import { formatJsonLogLine, installJsonLogSink, jsonLogsRequested } from '../packages/engine/src/adapters/telemetry/jsonLogs.js';
import { inSpan, log } from '../packages/engine/src/adapters/telemetry/trace.js';

// ---------------------------------------------------------------------------
// B1 — PostgreSQL Concurrent Job Workers (maxInFlight 1..64)
// ---------------------------------------------------------------------------
test('B1: PostgreSQL job stores admit maxInFlight up to 64 while SQLite refuses > 1', () => {
  assert.equal(POSTGRES_SOURCE_WRITERS, 64);
  assert.equal(maxWritersForUrl('postgres://user:pass@db.example.com:5432/app'), 64);
  assert.equal(maxWritersForUrl('postgresql://localhost/app'), 64);
  assert.equal(maxWritersForUrl('/tmp/local.db'), 1);
  assert.equal(maxWritersForUrl(undefined), 1);

  const jobs = capturedJobModule(
    defineJobs(
      {
        syncInvoices: defineJob({
          every: '* * * * *',
          runAs: 'worker',
          command: 'sync',
        }),
      },
      {
        principals: { worker: { roles: ['worker'] } },
        store: { maxInFlight: 16 },
      },
    ),
  );

  // SQLite stays strictly fail-closed when maxInFlight > 1
  assert.throws(() => jobStorePolicy(jobs, 'billing', 1), /maxInFlight 16 is more than the source's 1 writer/);

  // PostgreSQL admits up to 64 concurrent workers (SKIP LOCKED)
  const pgPolicy = jobStorePolicy(jobs, 'billing', POSTGRES_SOURCE_WRITERS);
  assert.equal(pgPolicy.maxInFlight, 16);
});

// ---------------------------------------------------------------------------
// B2 — Direct-to-Bucket Presigned PUT Uploads + Commit Verification
// ---------------------------------------------------------------------------
test('B2: presignDirectUpload + Bucket.head + commitDirectUpload enforce scope, size, MIME, quota, and single-use tickets', async () => {
  const stored = new Map<string, Uint8Array>();
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const key = url.pathname.replace(/^\/uploads\//, '');
    const method = init?.method ?? 'GET';
    if (method === 'HEAD') {
      const bytes = stored.get(key);
      if (!bytes) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: { 'content-length': String(bytes.byteLength), 'content-type': 'application/octet-stream', etag: '"mock-etag"' },
      });
    }
    if (method === 'DELETE') {
      stored.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };

  const bucket = new Bucket(
    { name: 'uploads', region: 'us-east-1', endpoint: 'https://s3.mock.local', pathStyle: true },
    { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
    mockFetch,
  );
  const rule = {
    resource: 'attachment',
    table: 'attachment',
    content: 'content',
    name: 'name',
    type: 'mime_type',
    size: 'size_bytes',
    object: 'object_key',
    maxBytes: 1024,
    storage: 'bucket' as const,
    bucket: { name: 'uploads', region: 'us-east-1', endpoint: 'https://s3.mock.local', pathStyle: true },
  };
  const scope = { app: 'acme', tenant: 't-1' };

  // Non-bucket resource returns 404 bucket_not_configured for seamless fallback
  const nonBucket = await presignDirectUpload({ ...rule, storage: 'database' as const }, scope, {
    name: 'doc.pdf',
    contentType: 'application/pdf',
    contentLength: 100,
  });
  assert.ok('error' in nonBucket && nonBucket.status === 404 && nonBucket.code === 'bucket_not_configured');

  // MIME allowlist refusal
  const badMime = await presignDirectUpload(
    rule,
    scope,
    { name: 'script.js', contentType: 'application/javascript', contentLength: 64, accept: ['image/*', '.pdf'] },
    { bucket },
  );
  assert.ok('error' in badMime && badMime.status === 415);

  // Storage quota refusal (B6 integration)
  const overQuota = await presignDirectUpload(
    rule,
    scope,
    { name: 'photo.png', contentType: 'image/png', contentLength: 600 },
    { bucket, maxStorageBytes: 1000, usedStorageBytes: 500 },
  );
  assert.ok('error' in overQuota && overQuota.status === 413 && overQuota.code === 'storage_quota_exceeded');

  // Valid presign
  const grant = await presignDirectUpload(
    rule,
    scope,
    { name: 'report.pdf', contentType: 'application/pdf', contentLength: 11, accept: ['application/pdf'] },
    { bucket },
  );
  assert.ok(!('error' in grant));
  assert.equal(grant.method, 'PUT');
  assert.equal(grant.headers['content-length'], '11');
  assert.ok(grant.url.includes('X-Amz-Signature='));
  assert.ok(grant.objectKey.startsWith('acme/t-1/attachment/'));

  // Single-use ticket binding refuses cross-tenant/cross-actor and replay
  const tickets = new DirectUploadTicketStore();
  const ticket = tickets.issue({ app: 'acme', tenant: 't-1', resource: 'attachment', table: 'attachment', actorId: 'u-1', grant });
  const wrongTenant = tickets.consume(ticket, { app: 'acme', tenant: 't-2', table: 'attachment', actorId: 'u-1' });
  assert.ok('error' in wrongTenant && wrongTenant.status === 403);
  const consumed = tickets.consume(ticket, { app: 'acme', tenant: 't-1', table: 'attachment', actorId: 'u-1' });
  assert.ok(!('error' in consumed));
  const replay = tickets.consume(ticket, { app: 'acme', tenant: 't-1', table: 'attachment', actorId: 'u-1' });
  assert.ok('error' in replay && replay.status === 404);

  // Commit before upload fails 404
  const missing = await commitDirectUpload(
    rule,
    scope,
    { objectKey: grant.objectKey, name: grant.name, contentType: grant.contentType, expectedBytes: 11 },
    { bucket },
  );
  assert.ok('error' in missing && missing.status === 404);

  // Cross-tenant key fails 403
  const wrongScope = await commitDirectUpload(
    rule,
    { app: 'acme', tenant: 't-2' },
    { objectKey: grant.objectKey, name: grant.name, contentType: grant.contentType, expectedBytes: 11 },
    { bucket },
  );
  assert.ok('error' in wrongScope && wrongScope.status === 403);

  // Simulate S3 upload with mismatched size -> 400
  stored.set(grant.objectKey, Buffer.from('short'));
  const mismatch = await commitDirectUpload(
    rule,
    scope,
    { objectKey: grant.objectKey, name: grant.name, contentType: grant.contentType, expectedBytes: 11 },
    { bucket },
  );
  assert.ok('error' in mismatch && mismatch.status === 400 && mismatch.code === 'size_mismatch');

  // Simulate exact S3 upload -> commit succeeds with null content and object_key set
  stored.set(grant.objectKey, Buffer.from('hello world'));
  const committed = await commitDirectUpload(
    rule,
    scope,
    { objectKey: grant.objectKey, name: grant.name, contentType: grant.contentType, expectedBytes: 11, values: { ticket_id: 42 } },
    { bucket },
  );
  assert.ok(!('error' in committed));
  assert.equal(committed.size, 11);
  assert.equal(committed.values.content, null);
  assert.equal(committed.values.object_key, grant.objectKey);
  assert.equal(committed.values.ticket_id, 42);
});

// ---------------------------------------------------------------------------
// B3 — HTTP Email Adapters (Resend, Postmark, AWS SES v2) & HTML Templates
// ---------------------------------------------------------------------------
test('B3: HTTP email adapters parse URLs, send multipart HTML/text safely, and escape HTML templates', async () => {
  // URL parsing
  assert.equal(parseHttpEmailUrl(new URL('resend://api.resend.com'), 'test').provider, 'resend');
  assert.equal(parseHttpEmailUrl(new URL('postmark://api.postmarkapp.com'), 'test').provider, 'postmark');
  const ses = parseHttpEmailUrl(new URL('ses://us-west-2'), 'test');
  assert.equal(ses.provider, 'ses');
  assert.equal(ses.region, 'us-west-2');
  assert.equal(ses.host, 'email.us-west-2.amazonaws.com');

  // Branded HTML template escapes XSS payloads and refuses javascript: URLs
  const html = renderPlatformEmailHtml({
    brand: 'Acme <script>alert(1)</script>',
    heading: 'Welcome & Hello',
    text: 'Line 1\n<b>bold?</b>',
    actionLabel: 'Open',
    actionUrl: 'javascript:alert(1)',
    footer: 'Safe footer',
  });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes('Safe footer'));

  // Multipart MIME composition includes both text/plain and text/html
  const raw = composeMessage('noreply@example.com', {
    to: 'user@example.com',
    subject: 'Hi',
    text: 'Plain hello',
    html: '<p>HTML hello</p>',
  });
  assert.ok(raw.includes('multipart/alternative'));
  assert.ok(raw.includes('text/plain; charset=utf-8'));
  assert.ok(raw.includes('text/html; charset=utf-8'));

  // Local HTTP mock verifying Resend, Postmark, and SES v2 SigV4 payloads
  const received: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      received.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg-1', MessageID: 'pm-1', MessageId: 'ses-1' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const policy = {
      allowPrivate: true,
      allowLinkLocal: false,
      insecure: true,
      connectTimeoutMs: 5000,
      timeoutMs: 5000,
      maxBytes: 1_000_000,
    };
    const r1 = await sendHttpEmail(
      { kind: 'http', provider: 'resend', host: '127.0.0.1', port },
      { from: 'noreply@example.com', to: ['a@example.com'], subject: 'Hello', text: 'Body', html: '<p>Body</p>' },
      { credentials: { token: 're_test_123' }, policy, insecure: true },
    );
    assert.equal(r1.ok, true);
    assert.equal(received[0].url, '/emails');
    assert.equal(received[0].headers.authorization, 'Bearer re_test_123');
    assert.equal(JSON.parse(received[0].body).html, '<p>Body</p>');

    const r2 = await sendHttpEmail(
      { kind: 'http', provider: 'postmark', host: '127.0.0.1', port },
      { from: 'noreply@example.com', to: ['a@example.com'], subject: 'Hello', text: 'Body' },
      { credentials: { token: 'pm_token_456' }, policy, insecure: true },
    );
    assert.equal(r2.ok, true);
    assert.equal(received[1].url, '/email');
    assert.equal(received[1].headers['x-postmark-server-token'], 'pm_token_456');

    const r3 = await sendHttpEmail(
      { kind: 'http', provider: 'ses', host: '127.0.0.1', port, region: 'us-east-1' },
      { from: 'noreply@example.com', to: ['a@example.com'], subject: 'Hello', text: 'Body', html: '<p>Body</p>' },
      {
        credentials: { username: 'AKIAIOSFODNN7EXAMPLE', password: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
        policy,
        insecure: true,
      },
    );
    assert.equal(r3.ok, true);
    assert.equal(received[2].url, '/v2/email/outbound-emails');
    assert.match(
      String(received[2].headers.authorization),
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/ses\/aws4_request/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// B4 — App API Timestamp/Decimal, Bracket Filters, OpenAPI Meta & Valkey Rate Limiting
// ---------------------------------------------------------------------------
test('B4: App API supports timestamp/decimal filters & sorts, bracket operators, OpenAPI meta paths, and Valkey rate limiting', async () => {
  const schema: DatabaseSchema = {
    dialect: 'postgres',
    label: 'SaaS',
    readAt: '2026-01-01',
    foreignKeys: [],
    tables: [
      {
        id: 'invoice',
        name: 'invoice',
        schema: 'public',
        isView: false,
        columns: [
          { name: 'id', type: 'bigint', primaryKey: true, nullable: false },
          { name: 'customer', type: 'text', primaryKey: false, nullable: true },
          { name: 'total', type: 'numeric(12,2)', primaryKey: false, nullable: false },
          { name: 'created_at', type: 'timestamptz', primaryKey: false, nullable: false },
          { name: 'meta', type: 'jsonb', primaryKey: false, nullable: true },
        ],
      },
    ],
  };
  const app = parseAppConfig(
    {
      name: 'Billing',
      resources: { invoice: {} },
      auth: { roles: { reader: { read: true } } },
      views: { invoices: { kind: 'list', from: 'invoice' } },
      home: 'invoices',
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: {
          invoice: {
            fields: ['id', 'customer', 'total', 'created_at'],
            filters: ['customer', 'total', 'created_at'],
            sorts: ['id', 'total', 'created_at'],
          },
        },
      },
    },
    'fixture',
  );
  const catalog = checkApiReadCatalog(app.api!, app, schema);
  const listOp = catalog.operations.find((op) => op.id === 'list:invoice')!;

  // Timestamp range, decimal range, and bracket operators parse & compile cleanly
  const rawQuery = [
    'total=10.50..99.95',
    'created_at=2026-01-01T00:00:00Z..2026-12-31T23:59:59Z',
    'customer[contains]=acme',
    'customer[startsWith]=ac',
    'customer[ne]=blocked',
    'customer[isNull]=false',
    'sort=-created_at,total',
  ].join('&');
  const parsed = parseApiListParams(rawQuery, listOp);
  const compiled = validateApiFilters(parsed.filters, listOp, schema, { integers: 'decimal-string' }).predicates;
  assert.equal(compiled.length, 6);
  assert.equal(compiled.find((f) => f.field === 'total')?.kind, 'range');
  assert.equal(compiled.find((f) => f.field === 'created_at')?.kind, 'range');
  assert.ok(compiled.some((f) => f.kind === 'contains' && f.value === 'acme'));
  assert.ok(compiled.some((f) => f.kind === 'startsWith' && f.value === 'ac'));
  assert.ok(compiled.some((f) => f.kind === 'ne' && f.value === 'blocked'));
  assert.ok(compiled.some((f) => f.kind === 'isNull' && f.isNull === false));

  // Inverted decimal range is refused (exact arbitrary precision comparison)
  const badDec = parseApiListParams('total=100.00..99.99', listOp);
  assert.throws(() => validateApiFilters(badDec.filters, listOp, schema, { integers: 'decimal-string' }));

  // OpenAPI meta endpoints helper preserves default read doc while offering /$whoami, /$events, /$scope
  const baseDoc = renderApiReadOpenApi(app, schema, { integers: 'decimal-string' }).document;
  assert.equal(Object.hasOwn(baseDoc.paths, '/$whoami'), false);
  const fullDoc = withApiMetaEndpoints(baseDoc);
  assert.ok(Object.hasOwn(fullDoc.paths, '/$whoami'));
  assert.ok(Object.hasOwn(fullDoc.paths, '/$events'));
  assert.ok(Object.hasOwn(fullDoc.paths, '/$scope'));
  assert.deepEqual(Object.keys(apiMetaPaths()).sort(), ['/$events', '/$scope', '/$whoami', '/events/stream']);

  // Valkey-backed distributed rate limiting with per-token override & fail-safe fallback
  const counts = new Map<string, number>();
  let failCache = false;
  const mockValkey = {
    async incr(key: string, ttlMs: number) {
      if (failCache) throw new Error('valkey down');
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { count: next, ttlMs };
    },
  };
  const shared = createValkeyRateLimiter(mockValkey);
  const admissionA = apiAdmission(10, { sharedLimiter: shared });
  const admissionB = apiAdmission(10, { sharedLimiter: shared });
  // Shared Valkey state enforces per-token overrideLimit=2 across two separate Node processes
  assert.equal((await admissionA.spendAsync('twa1.tok.secret', 2)).ok, true);
  assert.equal((await admissionB.spendAsync('twa1.tok.secret', 2)).ok, true);
  const third = await admissionA.spendAsync('twa1.tok.secret', 2);
  assert.equal(third.ok, false);
  // Fail-safe fallback to process-local limiter when Valkey is unreachable
  failCache = true;
  assert.equal((await admissionA.spendAsync('twa1.fallback.secret', 1)).ok, true);
  assert.equal((await admissionA.spendAsync('twa1.fallback.secret', 1)).ok, false);
});

// ---------------------------------------------------------------------------
// B5 — Modern Auth Plugins, Self-Service Personal API Keys, OAuth client_credentials
// ---------------------------------------------------------------------------
test('B5: modern auth config parses, self-service API keys prevent escalation, and OAuth client_credentials issues M2M tokens', async () => {
  const app = parseAppConfig(
    {
      name: 'SaaS App',
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: {
        twoFactor: { issuer: 'SaaS App' },
        magicLink: { expiresIn: 600 },
        emailOtp: { otpLength: 6, expiresIn: 300 },
        roles: {
          viewer: { read: ['item'] },
          admin: { read: true, write: false },
        },
      },
      api: {
        version: 1,
        roles: ['viewer', 'admin'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id'] } },
      },
    },
    'fixture',
  );
  assert.equal(hasModernAuthPlugins(app.auth!), true);
  const plugins = await buildModernAuthPlugins({
    spec: app.auth!,
    appName: app.name,
    load: (name) => import(name) as Promise<Record<string, unknown>>,
    development: true,
  });
  assert.equal(plugins.length, 3);

  // Self-service personal API tokens (in-memory store)
  const storedTokens: StoredApiToken[] = [];
  const store: SelfServiceTokenStore = {
    async listByAccount(appId, accountId) {
      return storedTokens.filter((t) => t.record.appId === appId && t.record.subject.id === accountId);
    },
    async insert(stored) {
      storedTokens.push(stored);
    },
    async revoke(plan) {
      const idx = storedTokens.findIndex((t) => t.record.id === plan.where.tokenId && t.version === plan.where.version);
      if (idx < 0) return false;
      storedTokens[idx] = plan.next;
      return true;
    },
  };
  const catalog = { operations: [{ id: 'list:item', eligibleRoles: ['viewer', 'admin'] }] };
  const viewerCaller = { accountId: 'acct-1', roles: ['viewer'] };

  // Privilege escalation attempt (viewer requesting admin) is refused 403
  const escalated = await createPersonalApiToken({ app, catalog, store, caller: viewerCaller }, { label: 'Escalation', roles: ['admin'] });
  assert.ok('error' in escalated && escalated.status === 403 && escalated.code === 'role_not_held');

  // Legitimate self-service token mint, list, cross-account revoke refusal, and own revoke
  const created = await createPersonalApiToken(
    { app, catalog, store, caller: viewerCaller },
    { label: 'CLI Script', roles: ['viewer'], ttlSeconds: 3600 },
  );
  assert.ok(!('error' in created));
  assert.ok(created.token.startsWith('twa1.'));
  assert.equal(created.summary.label, 'CLI Script');
  const listed = await listPersonalApiTokens(store, app.id, viewerCaller);
  assert.equal(listed.length, 1);

  const crossRevoke = await revokePersonalApiToken(store, app.id, { accountId: 'acct-2', roles: ['admin'] }, created.summary.id);
  assert.ok('error' in crossRevoke && crossRevoke.status === 404);
  const ownRevoke = await revokePersonalApiToken(store, app.id, viewerCaller, created.summary.id);
  assert.ok(!('error' in ownRevoke) && ownRevoke.revoked === true);
  const tokenHttpHandler = createSelfServiceApiTokenHandler({
    app,
    catalog,
    store,
    trustedOrigins: ['https://saas.example.com'],
    caller: async () => viewerCaller,
  });
  assert.equal(typeof tokenHttpHandler, 'function');

  // OAuth 2.1 client_credentials parsing, auth, scope enforcement, and short-lived token issuance
  const oauthCfg = oauthConnectionOf(
    {
      name: 'm2m',
      kind: 'oauth',
      apps: [app.id],
      roles: ['viewer'],
      clients: [{ id: 'billing-worker', secretEnv: 'TEST_M2M_SECRET', roles: ['viewer'], ttlSeconds: 600 }],
    },
    'mistri.json',
  );
  const basicAuth = `Basic ${Buffer.from('billing-worker:super-secret-value').toString('base64')}`;
  const extracted = extractConfidentialCredentials(
    { headers: { authorization: basicAuth } } as never,
    new Map([['grant_type', 'client_credentials']]),
  );
  assert.ok(!('error' in extracted));
  const authed = authenticateConfidentialClient(oauthCfg.clients, extracted, { TEST_M2M_SECRET: 'super-secret-value' });
  assert.ok(!('error' in authed));

  // Bad secret fails 401
  const badSecret = authenticateConfidentialClient(oauthCfg.clients, extracted, { TEST_M2M_SECRET: 'wrong-secret' });
  assert.ok('error' in badSecret && badSecret.status === 401);

  // Scope outside ceiling fails invalid_scope
  const badGen = issueClientCredentialsToken({
    app,
    ceiling: ['viewer'],
    client: authed,
    requestedScope: 'admin',
    now: Date.now(),
  });
  const badScopeRes = badGen.next().value;
  assert.ok(badScopeRes && 'error' in badScopeRes && badScopeRes.error === 'invalid_scope');

  // Valid client_credentials flow emits short-lived twa1 token with no refresh_token
  const goodGen = issueClientCredentialsToken({
    app,
    ceiling: ['viewer'],
    client: authed,
    requestedScope: 'viewer',
    now: Date.now(),
  });
  const step1 = goodGen.next();
  assert.equal(step1.done, false);
  assert.equal((step1.value as { kind: string }).kind, 'insert');
  const step2 = goodGen.next(undefined);
  assert.equal(step2.done, true);
  const tokenRes = step2.value as { access_token: string; token_type: string; expires_in: number; scope: string; refresh_token?: string };
  assert.ok(tokenRes.access_token.startsWith('twa1.'));
  assert.equal(tokenRes.token_type, 'Bearer');
  assert.equal(tokenRes.expires_in, 600);
  assert.equal(tokenRes.scope, 'viewer');
  assert.equal(tokenRes.refresh_token, undefined);
});

// ---------------------------------------------------------------------------
// B6 — Self-Serve Tenant Onboarding, General Quota Hooks & Branded Invites
// ---------------------------------------------------------------------------
test('B6: tenant policy accepts quotas & selfServe, enforces seat/storage/rate quotas, and supports PLG onboarding + invites + readiness', async () => {
  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId: 'crm',
    storeId: 'store-1',
    ownership: { account: { kind: 'tenant', column: 'tenant_id' } },
    resolveMembershipRows: () => ({}),
    resolveRows: () => ({}),
    quotas: {
      maxSeats: 5,
      maxStorageBytes: 10_000,
      apiRequestsPerMinute: 120,
      resolve: async (tenantId) => (tenantId === 'enterprise' ? { maxSeats: 500, apiRequestsPerMinute: 2000 } : undefined),
    },
    selfServe: {
      enabled: true,
      founderRoles: ['owner'],
      maxTenantsPerAccount: 2,
      authorize: ({ email }) => Boolean(email?.endsWith('@company.com')),
    },
  });

  // Quotas: standard vs enterprise override
  assert.equal((await checkSeatQuota(policy.quotas, 'starter', 4, 1)).ok, true);
  const seatHit = await checkSeatQuota(policy.quotas, 'starter', 5, 1);
  assert.equal(seatHit.ok, false);
  if (!seatHit.ok) assert.equal(seatHit.code, 'seat_quota_exceeded');
  assert.equal((await checkSeatQuota(policy.quotas, 'enterprise', 50, 1)).ok, true);

  const storageHit = await checkStorageQuota(policy.quotas, 'starter', 9500, 1000);
  assert.equal(storageHit.ok, false);
  if (!storageHit.ok) assert.equal(storageHit.code, 'storage_quota_exceeded');

  assert.equal(await tenantApiRateLimit(policy.quotas, 'starter', 60), 120);
  assert.equal(await tenantApiRateLimit(policy.quotas, 'enterprise', 60), 2000);

  // Self-serve onboarding slugification & execution
  assert.equal(slugifyTenantId('Acme Corp!!'), 'acme-corp');
  assert.equal(slugifyTenantId('admin'), undefined);

  const tenants = new Set<string>();
  const denied = await executeSelfServeTenantOnboarding(
    {
      appId: 'crm',
      policy: policy.selfServe,
      countOwnedTenants: async () => 0,
      tenantExists: async (id) => tenants.has(id),
      createTenantAndFounder: async ({ tenantId }) => {
        tenants.add(tenantId);
        return { membershipId: `m-${tenantId}` };
      },
    },
    { accountId: 'u-1', email: 'intruder@gmail.com', name: 'Acme Workspace' },
  );
  assert.ok('error' in denied && denied.status === 403 && denied.code === 'self_serve_denied');

  const onboarded = await executeSelfServeTenantOnboarding(
    {
      appId: 'crm',
      policy: policy.selfServe,
      countOwnedTenants: async () => 0,
      tenantExists: async (id) => tenants.has(id),
      createTenantAndFounder: async ({ tenantId }) => {
        tenants.add(tenantId);
        return { membershipId: `m-${tenantId}` };
      },
    },
    { accountId: 'u-1', email: 'founder@company.com', name: 'Acme Workspace' },
  );
  assert.ok(!('error' in onboarded));
  assert.equal(onboarded.tenant.id, 'acme-workspace');
  assert.deepEqual(onboarded.tenant.roles, ['owner']);

  // Branded tenant invitation email
  let sentMail: { to: string; subject: string; text: string; html?: string } | undefined;
  await sendTenantInvitationEmail(
    {
      send: async (msg) => {
        sentMail = { to: Array.isArray(msg.to) ? msg.to[0] : msg.to, subject: msg.subject, text: msg.text, html: msg.html };
      },
    },
    {
      to: 'teammate@company.com',
      appName: 'CRM',
      tenantName: 'Acme Workspace',
      inviteUrl: 'https://crm.example.com/invite/tok123',
      inviterName: 'Alice',
      roles: ['member'],
      expiresHours: 72,
    },
  );
  assert.ok(sentMail?.html?.includes('Accept invitation'));
  assert.ok(sentMail?.text.includes('https://crm.example.com/invite/tok123'));

  // Resolved quotas & HTTP handler factories
  const entQuotas = await resolveTenantQuotas(policy.quotas, 'enterprise');
  assert.equal(entQuotas.maxSeats, 500);
  const selfServeHandler = createSelfServeTenantHandler({
    appId: 'crm',
    policy: policy.selfServe,
    countOwnedTenants: async () => 0,
    tenantExists: async (id) => tenants.has(id),
    createTenantAndFounder: async ({ tenantId }) => ({ membershipId: `m-${tenantId}` }),
    trustedOrigins: ['https://crm.example.com'],
    caller: async () => ({ accountId: 'u-1', email: 'founder@company.com' }),
  });
  assert.equal(typeof selfServeHandler, 'function');

  // O(1) readiness probe
  assert.equal(
    evaluateTenantHostReadiness([
      { name: 'writers', ok: true },
      { name: 'warmup', ok: true },
    ]).status,
    200,
  );
  assert.equal(evaluateTenantHostReadiness([{ name: 'writers', ok: false, detail: 'reopening' }]).status, 503);
});

// ---------------------------------------------------------------------------
// B7 — Structured JSON Stdout & OTLP Trace-Correlated Production Logging
// ---------------------------------------------------------------------------
test('B7: MISTRI_LOG_FORMAT=json emits trace-correlated NDJSON without leaking local or detail fields', () => {
  assert.equal(jsonLogsRequested({ MISTRI_LOG_FORMAT: 'json' }), true);
  assert.equal(jsonLogsRequested({ MISTRI_LOG_FORMAT: 'JSON' }), true);
  assert.equal(jsonLogsRequested({ MISTRI_LOG_FORMAT: 'text' }), false);
  assert.equal(jsonLogsRequested({}), false);

  const lines: string[] = [];
  const detach = installJsonLogSink({
    minLevel: 'info',
    write: (line) => lines.push(line),
  });
  try {
    inSpan('http.request', { attributes: { 'http.request.method': 'GET' } }, (span) => {
      // Debug record is filtered out by minLevel='info'
      log('debug', 'http', 'debug.noise', { attributes: { step: 1 } });
      // Local-only record is filtered out by non-local JSON sink
      log('info', 'auth', 'local.secret', { local: true, attributes: { hint: 'secret' } });
      // Info record carries trace/span correlation and strips detail secrets
      log('info', 'http', 'http.request.completed', {
        attributes: { 'app.id': 'crm', 'tenant.id': 'acme', 'http.response.status_code': 200 },
        detail: () => ({ secret: 'SECRET_TOKEN=xyz' }),
      });
      assert.equal(lines.length, 1);
      const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
      assert.equal(parsed.message, 'http.request.completed');
      assert.equal(parsed.source, 'http');
      assert.equal(parsed.level, 'info');
      assert.equal(parsed.traceId, span.traceId);
      assert.equal(parsed.spanId, span.spanId);
      assert.equal(parsed['app.id'], 'crm');
      assert.equal(parsed['tenant.id'], 'acme');
      assert.equal(parsed['http.response.status_code'], 200);
      assert.ok(!lines[0].includes('SECRET_TOKEN'));
    });
  } finally {
    detach();
  }

  // Standalone formatter sanity
  const formatted = JSON.parse(
    formatJsonLogLine({ time: Date.now(), level: 'warn', source: 'jobs', message: 'job.attempt', attributes: { 'job.id': 'sync' } }),
  ) as Record<string, unknown>;
  assert.equal(formatted.message, 'job.attempt');
  assert.equal(formatted.source, 'jobs');
  assert.equal(formatted.level, 'warn');
  assert.equal(formatted['job.id'], 'sync');
});
