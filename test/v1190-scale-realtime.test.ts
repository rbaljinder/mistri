/**
 * Comprehensive verification suite for Mistri v1.19.0 epics:
 *  - Epic 2.5: PostgreSQL UNNEST bulk INSERT fast-path
 *  - Epic 2.6: MySQL/MariaDB & MSSQL batched insertMany fast-paths
 *  - Epic 3.2: Public App API SSE event stream (Last-Event-ID, topics, heartbeats, auth)
 *  - Epic 3.3: Direct webhook-to-workflow inbound triggers (start & signal)
 *  - Epic 3.5: Suite API beyond loopback (`suite.api.network`) & `/api/suite/discovery`
 *  - Epic 3.6: Tenant JSONL directory export & verify, platform experiment conversions, tenant webhook DLQ redrive
 *  - Epic 6.2: Automated compliance evidence generator (`mistri audit-report`)
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { insertPlanned } from '../packages/engine/src/adapters/postgresBatchWrites.js';
import { runMysqlInsertMany, type MysqlWriteHost } from '../packages/engine/src/adapters/mysqlWrites.js';
import { runMssqlInsertMany } from '../packages/engine/src/adapters/mssqlWrites.js';
import { parseApiEventStreamQuery, streamApiEvents } from '../packages/mistri/src/server/api/apiEventStream.js';
import { encodeEventCursor } from '../packages/mistri/src/server/api/apiEventFeed.js';
import { parseApiReadRoute } from '../packages/mistri/src/server/api/apiReadRoute.js';
import { capturedJobModule, defineInbound, defineJobs, hmac } from '../packages/mistri/src/server/jobs/jobModule.js';
import { createInboundHost, inboundEndpoint } from '../packages/mistri/src/server/jobs/inboundHost.js';
import { defineWorkflow, defineWorkflows } from '../packages/mistri/src/server/workflows/workflowModule.js';
import { defineEvent, defineEventProjection } from '../packages/mistri/src/server/commands/businessEvents.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { readSuiteConfiguration } from '../packages/mistri/src/server/cli/suiteConfig.js';
import { createSuite } from '../packages/mistri/src/server/http/suite.js';
import { runTenantExportCli, runTenantVerifyArchiveCli } from '../packages/mistri/src/server/cli/tenantExportCli.js';
import {
  createExperimentConversionRegistry,
  experimentDeliveryPolicy,
} from '../packages/mistri/src/server/experiments/conversionRegistry.js';
import { defineExperimentConversion } from '../packages/mistri/src/server/experiments/declarations.js';
import { createTenantWebhookRegistry } from '../packages/mistri/src/server/tenant/tenantWebhookRegistry.js';
import { createTenantWebhookHandler } from '../packages/mistri/src/server/tenant/tenantWebhookRoutes.js';
import {
  generateComplianceEvidence,
  renderComplianceMarkdown,
  runAuditReportCommand,
} from '../packages/mistri/src/server/cli/auditReportCommand.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Epic 2.5: PostgreSQL insertPlanned uses single-round-trip UNNEST bulk INSERT for homogeneous scalar batches', async () => {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const found = { schema: 'public', name: 'items', isView: false };
  const meta = [
    { name: 'id', type: 'integer', nullable: false, is_pk: true, has_default: true, generated: false, identity: 'a' },
    { name: 'sku', type: 'text', nullable: false, is_pk: false, has_default: false, generated: false, identity: '' },
    { name: 'qty', type: 'integer', nullable: false, is_pk: false, has_default: false, generated: false, identity: '' },
  ];
  const tx = {
    query: async (text: string, params: unknown[] = []) => {
      queries.push({ text, params });
      return {
        rows: [
          { id: 101, sku: 'A-1', qty: 5 },
          { id: 102, sku: 'B-2', qty: 12 },
          { id: 103, sku: 'C-3', qty: 7 },
        ],
        rowCount: 3,
        fields: [],
      };
    },
  };
  const results = await insertPlanned(
    [
      { found, meta, applied: { sku: 'A-1', qty: 5 } },
      { found, meta, applied: { sku: 'B-2', qty: 12 } },
      { found, meta, applied: { sku: 'C-3', qty: 7 } },
    ] as unknown as Parameters<typeof insertPlanned>[0],
    tx as unknown as Parameters<typeof insertPlanned>[1],
  );
  assert.equal(queries.length, 1, 'should execute in a single SQL round trip');
  assert.match(queries[0]!.text, /pg_catalog\.unnest\(\$1::text\[\]\)/i);
  assert.match(queries[0]!.text, /pg_catalog\.unnest\(\$2::integer\[\]\)/i);
  assert.deepEqual(queries[0]!.params, [
    ['A-1', 'B-2', 'C-3'],
    [5, 12, 7],
  ]);
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((r) => r.key.id),
    [101, 102, 103],
  );
});

test('Epic 2.6: MySQL/MariaDB and MSSQL insertMany batch homogeneous multi-row inserts into a single statement', async () => {
  const mysqlQueries: string[] = [];
  const mysqlHost: MysqlWriteHost = {
    supportsReturning: true,
    assertTable: async () => ({ schema: 'app', name: 'orders', isView: false }),
    columnsOf: async () => [
      {
        table_schema: 'app',
        table_name: 'orders',
        column_name: 'id',
        ordinal_position: 1,
        column_type: 'int',
        data_type: 'int',
        is_nullable: 'NO',
        column_default: null,
        extra: 'auto_increment',
        numeric_scale: 0,
        character_maximum_length: null,
        column_comment: null,
        is_pk: true,
      },
      {
        table_schema: 'app',
        table_name: 'orders',
        column_name: 'code',
        ordinal_position: 2,
        column_type: 'varchar(64)',
        data_type: 'varchar',
        is_nullable: 'NO',
        column_default: null,
        extra: '',
        numeric_scale: null,
        character_maximum_length: 64,
        column_comment: null,
        is_pk: false,
      },
    ],
    count: async () => 0,
  };
  const mysqlRes = await runMysqlInsertMany(
    mysqlHost,
    [
      { table: 'orders', values: { code: 'ORD-1' } },
      { table: 'orders', values: { code: 'ORD-2' } },
    ],
    {
      query: async (sql: string) => {
        mysqlQueries.push(sql);
        return {
          rows: [
            { id: 1, code: 'ORD-1' },
            { id: 2, code: 'ORD-2' },
          ],
          fields: [],
        };
      },
      queryRowsAsArray: async () => ({ rows: [], fields: [] }),
    },
  );
  assert.equal(mysqlQueries.length, 1);
  assert.match(mysqlQueries[0]!, /VALUES \(\?\), \(\?\) RETURNING \*/);
  assert.deepEqual(
    mysqlRes.map((r) => r.key.id),
    [1, 2],
  );

  const mssqlQueries: string[] = [];
  const mssqlSchema = {
    dialect: 'mssql' as const,
    tables: [
      {
        id: 'orders',
        schema: 'dbo',
        name: 'orders',
        isView: false,
        columns: [
          { name: 'id', type: 'int', nullable: false, primaryKey: true },
          { name: 'code', type: 'nvarchar(64)', nullable: false, primaryKey: false },
        ],
      },
    ],
    foreignKeys: [],
  };
  const mssqlRes = await runMssqlInsertMany(
    mssqlSchema as unknown as Parameters<typeof runMssqlInsertMany>[0],
    [
      { table: 'orders', values: { code: 'M-1' } },
      { table: 'orders', values: { code: 'M-2' } },
    ],
    async (sql) => {
      mssqlQueries.push(sql);
      return {
        rows: [
          { id: 10, code: 'M-1' },
          { id: 11, code: 'M-2' },
        ],
      };
    },
  );
  assert.equal(mssqlQueries.length, 1);
  assert.match(mssqlQueries[0]!, /OUTPUT INSERTED\.\* VALUES \(@p1\), \(@p2\)/);
  assert.deepEqual(
    mssqlRes.map((r) => r.key.id),
    [10, 11],
  );
});

test('Epic 3.2: Public App API SSE event stream parses Last-Event-ID, filters topics, emits keepalives, and returns pre-stream auth errors', async () => {
  const route = parseApiReadRoute('/api/apps/shop/v1/events/stream?topics=order.paid,order.shipped');
  assert.equal(route.operationId, '$events:stream');
  const cursor0 = encodeEventCursor('11111111-1111-1111-1111-111111111111');
  const parsed = parseApiEventStreamQuery('topics=order.paid', cursor0);
  assert.equal(parsed.after, cursor0);
  assert.equal(parsed.topics?.has('order.paid'), true);

  let callCount = 0;
  const id1 = '22222222-2222-2222-2222-222222222222';
  const id2 = '33333333-3333-3333-3333-333333333333';
  await withHttpServer(
    async (req, res) => {
      const ac = new AbortController();
      req.once('close', () => ac.abort());
      const query = (req.url ?? '').split('?')[1] ?? '';
      if (req.headers.authorization !== 'Bearer valid') {
        await streamApiEvents(req, res, {
          rawQuery: query,
          signal: ac.signal,
          readPage: async () => ({ status: 401, body: JSON.stringify({ error: { code: 'unauthenticated' } }) }),
          onNonOk: (page) => {
            res.writeHead(page.status, { 'content-type': 'application/json' });
            res.end(page.body);
          },
        });
        return;
      }
      await streamApiEvents(req, res, {
        rawQuery: query,
        signal: ac.signal,
        heartbeatMs: 40,
        pollMs: 25,
        maxPollMs: 50,
        readPage: async (feedQuery) => {
          callCount += 1;
          if (callCount === 1) {
            return {
              status: 200,
              body: JSON.stringify({
                items: [
                  {
                    id: id1,
                    name: 'order.paid',
                    occurredAt: '2026-01-01T00:00:00Z',
                    resource: 'order',
                    key: { id: 1 },
                    payload: { id: 1 },
                  },
                  {
                    id: id2,
                    name: 'order.ignored',
                    occurredAt: '2026-01-01T00:00:01Z',
                    resource: 'order',
                    key: { id: 2 },
                    payload: { id: 2 },
                  },
                ],
                next: encodeEventCursor(id2),
              }),
            };
          }
          assert.match(feedQuery, new RegExp(`after=${encodeEventCursor(id2)}`));
          return { status: 200, body: JSON.stringify({ items: [], next: encodeEventCursor(id2) }) };
        },
        onNonOk: () => {},
      });
    },
    async (baseUrl) => {
      // Unauthenticated fails BEFORE opening SSE headers with standard JSON 401.
      const unauth = await fetch(`${baseUrl}/api/apps/shop/v1/events/stream`);
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers.get('content-type') ?? '', /application\/json/);

      // Authorized stream delivers filtered topic + heartbeat and cleans up cleanly on abort.
      const ac = new AbortController();
      const res = await fetch(`${baseUrl}/api/apps/shop/v1/events/stream?topics=order.paid`, {
        headers: { authorization: 'Bearer valid', 'last-event-id': cursor0 },
        signal: ac.signal,
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
      const reader = res.body!.getReader();
      let buf = '';
      const decoder = new TextDecoder();
      while (!buf.includes(': keepalive')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
      }
      ac.abort();
      await reader.cancel().catch(() => {});
      assert.match(buf, /event: order\.paid/);
      assert.ok(!buf.includes('order.ignored'), 'topic filter must suppress unrequested events');
      assert.match(buf, /: keepalive/);
    },
  );
});

test('Epic 3.3: Direct webhook-to-workflow inbound triggers verify HMAC, resolve tenant, start and signal workflows directly', async () => {
  const startedEvent = defineEvent('onboarding.started', shape({ email: text() }));
  const paidEvent = defineEvent('payment.confirmed', shape({ invoiceId: text() }));
  const wf = defineWorkflow({
    start: { event: startedEvent, key: (e) => e.email },
    runAs: 'worker',
    listens: [paidEvent],
    run: async () => {},
  });
  const mod = capturedJobModule(
    defineJobs(
      {},
      {
        principals: { worker: { roles: ['svc'] } },
        workflows: defineWorkflows({ onboarding: wf }),
        inbound: {
          startOnboarding: defineInbound({
            verify: hmac({
              secret: 'TEST_WF_SECRET',
              signature: { header: 'x-sig' },
              timestamp: { header: 'x-ts', window: '5 minutes' },
            }),
            workflow: 'onboarding',
            key: (body) => body.deliveryId,
            input: (body) => ({ email: body.email }),
            tenant: (body) => body.tenantId,
          }),
          signalPayment: defineInbound({
            verify: hmac({
              secret: 'TEST_WF_SECRET',
              signature: { header: 'x-sig' },
              timestamp: { header: 'x-ts', window: '5 minutes' },
            }),
            signal: { workflow: 'onboarding', event: paidEvent.name, version: 1 },
            key: (body) => body.deliveryId,
            input: (body) => ({ invoiceId: body.invoiceId }),
            tenant: (body) => body.tenantId,
          }),
        },
      },
    ),
  );
  const env = { TEST_WF_SECRET: 'super-secret-key' };
  const startedCalls: unknown[] = [];
  const signalCalls: unknown[] = [];
  const seen = new Set<string>();
  const nowMs = 1_700_000_000_000;

  const host = createInboundHost({
    endpoints: [...mod.inbound.values()].map((ep) => inboundEndpoint(ep, env)),
    appId: 'acme',
    principals: mod.principals,
    tenants: true,
    active: async (t) => t === 'tenant-a',
    now: () => nowMs,
    bind: async () => {
      throw new Error('should not bind command for workflow trigger');
    },
    deliveries: {
      firstSeen: async (_app, key) => {
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      },
      forgetSeen: async (_app, key) => {
        seen.delete(key);
      },
    },
    workflows: {
      start: async (req) => {
        startedCalls.push(req);
      },
      signal: async (req) => {
        signalCalls.push(req);
      },
    },
  });

  await withHttpServer(
    async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const handled = await host.handle(req, res, url);
      if (!handled) res.writeHead(404).end();
    },
    async (baseUrl) => {
      const sign = (bodyText: string) => {
        const ts = String(Math.floor(nowMs / 1000));
        const sig = createHmac('sha256', env.TEST_WF_SECRET).update(`${ts}.${bodyText}`).digest('hex');
        return { 'x-ts': ts, 'x-sig': sig, 'content-type': 'application/json' };
      };
      const b1 = JSON.stringify({ deliveryId: 'del-1', tenantId: 'tenant-a', email: 'ada@acme.test' });
      const r1 = await fetch(`${baseUrl}/api/inbound/startOnboarding`, { method: 'POST', headers: sign(b1), body: b1 });
      assert.equal(r1.status, 204);
      assert.equal(startedCalls.length, 1);
      assert.deepEqual((startedCalls[0] as { workflow: string; tenantId: string; payload: unknown }).workflow, 'onboarding');
      assert.equal((startedCalls[0] as { tenantId: string }).tenantId, 'tenant-a');

      const b2 = JSON.stringify({ deliveryId: 'del-2', tenantId: 'tenant-a', invoiceId: 'inv-9' });
      const r2 = await fetch(`${baseUrl}/api/inbound/signalPayment`, { method: 'POST', headers: sign(b2), body: b2 });
      assert.equal(r2.status, 204);
      assert.equal(signalCalls.length, 1);
      assert.equal((signalCalls[0] as { event: string; tenantId: string }).event, 'payment.confirmed');
      assert.equal((signalCalls[0] as { tenantId: string }).tenantId, 'tenant-a');
    },
  );
});

test('Epic 3.5: suite.api.network config parses cleanly and GET /api/suite/discovery lists mounted App APIs', async () => {
  const dir = tmpDir('mistri-suite-cfg-');
  try {
    const suitePath = join(dir, 'suite.json');
    writeFileSync(
      suitePath,
      JSON.stringify({
        port: 4120,
        basePath: '/platform',
        api: {
          network: { allowedHosts: ['api.example.com'], trustedProxies: ['127.0.0.1/32'] },
          discovery: true,
        },
        apps: [{ id: 'orders', directory: './orders', config: './orders.json', mount: '/orders', api: true }],
      }),
    );
    const parsed = await readSuiteConfiguration(suitePath, {});
    assert.equal(parsed.api?.discovery, true);
    assert.deepEqual(parsed.api?.network?.allowedHosts, ['api.example.com']);
    assert.equal(parsed.api?.network?.trustedProxies.length, 1);

    const suite = await createSuite(
      [
        {
          id: 'orders',
          open: async () => ({
            server: createServer((_req, res) => res.writeHead(200).end('ok')),
            stop: async () => {},
            close: async () => {},
          }),
        },
      ],
      {
        base: '/platform',
        mounts: { orders: '/orders' },
        apiDiscovery: [
          {
            id: 'orders',
            name: 'Orders',
            mount: '/platform/orders',
            version: 1,
            network: true,
            endpoints: {
              base: '/platform/orders/api/apps/orders/v1',
              openapi: '/platform/orders/api/apps/orders/v1/$openapi',
              openapiYaml: '/platform/orders/api/apps/orders/v1/$openapi.yaml',
              whoami: '/platform/orders/api/apps/orders/v1/$whoami',
              events: '/platform/orders/api/apps/orders/v1/$events',
              eventsStream: '/platform/orders/api/apps/orders/v1/events/stream',
              mcp: '/platform/orders/api/apps/orders/mcp',
            },
          },
        ],
      },
    );
    await new Promise<void>((resolve) => suite.server.listen(0, '127.0.0.1', resolve));
    const port = (suite.server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/platform/api/suite/discovery`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { version: number; apps: Array<{ id: string; endpoints: { eventsStream: string } }> };
      assert.equal(body.version, 1);
      assert.equal(body.apps[0]?.id, 'orders');
      assert.equal(body.apps[0]?.endpoints.eventsStream, '/platform/orders/api/apps/orders/v1/events/stream');
      const postRes = await fetch(`http://127.0.0.1:${port}/platform/api/suite/discovery`, { method: 'POST' });
      assert.equal(postRes.status, 405);
    } finally {
      await suite.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 3.6: Tenant JSONL directory export & verify, platform experiment conversions, and tenant webhook DLQ redrive', async () => {
  // 1. JSONL directory export + offline verification + tamper detection
  const dir = tmpDir('mistri-tenant-export-');
  const dbPath = join(dir, 'app.db');
  const outDir = join(dir, 'export-acme');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE ticket (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, subject TEXT NOT NULL);
      INSERT INTO ticket VALUES (1, 'acme', 'First'), (2, 'acme', 'Second'), (3, 'other', 'Secret');
    `);
    db.close();

    process.env.MISTRI_TEST_EXPORT_KEY = 'archive-hmac-secret-123';
    const lines: string[] = [];
    const code = await runTenantExportCli({
      app: 'desk',
      tenantId: 'acme',
      ownership: { ticket: { kind: 'tenant', column: 'tenant_id' } },
      source: { path: dbPath },
      out: outDir,
      format: 'dir',
      signKeyEnv: 'MISTRI_TEST_EXPORT_KEY',
      json: true,
      write: (l) => lines.push(l),
      fail: () => 1,
    });
    assert.equal(code, 0);
    assert.ok(existsSync(join(outDir, 'manifest.json')));
    assert.ok(existsSync(join(outDir, 'tables', 'ticket.jsonl')));
    const jsonlRows = readFileSync(join(outDir, 'tables', 'ticket.jsonl'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(jsonlRows.length, 2, 'only acme tenant rows exported');

    const verifyLines: string[] = [];
    const vCode = runTenantVerifyArchiveCli({
      file: outDir,
      expectedApp: 'desk',
      expectedTenant: 'acme',
      signKeyEnv: 'MISTRI_TEST_EXPORT_KEY',
      json: true,
      write: (l) => verifyLines.push(l),
      fail: () => 1,
    });
    assert.equal(vCode, 0);
    assert.equal(JSON.parse(verifyLines[0]!).ok, true);

    // Tamper with a JSONL file -> verification must fail!
    writeFileSync(join(outDir, 'tables', 'ticket.jsonl'), '{"id":1,"tenant_id":"acme","subject":"Tampered"}\n');
    const tamperedCode = runTenantVerifyArchiveCli({
      file: outDir,
      signKeyEnv: 'MISTRI_TEST_EXPORT_KEY',
      json: true,
      write: () => {},
      fail: () => 1,
    });
    assert.equal(tamperedCode, 1);

    // 2. Platform-realm experiment conversions
    const platEvent = defineEvent('plan.upgraded', shape({ plan: text() }));
    const platCommands = defineCommands({
      upgradePlatform: defineCommand({
        source: 'main',
        target: 'account',
        realm: 'platform',
        input: {},
        output: shape({ plan: text() }),
        events: { upgraded: defineEventProjection(platEvent, (o: { plan: string }) => ({ plan: o.plan })) },
        async handle() {
          return { plan: 'enterprise' };
        },
      }),
    });
    const conv = defineExperimentConversion({
      id: 'platform_upgrade',
      on: platEvent,
      unit: { kind: 'subject', source: 'actor' },
    });
    const convReg = createExperimentConversionRegistry({
      conversions: [conv],
      commands: platCommands,
    });
    const platPolicy = experimentDeliveryPolicy(convReg, {
      epoch: {
        key: 'a'.repeat(64),
        fingerprint: 'b'.repeat(64),
      },
      source: { appId: 'desk', storeId: 'store', sourceId: 'main' },
      serviceId: 'exp-svc',
      commandIds: ['upgradePlatform'],
      evaluationTenantId: null,
      limits: { maxAttempts: 3, leaseMs: 30_000, timeoutMs: 10_000, backoffMs: 1000, maxBackoffMs: 10_000, maxRetained: 100, scanBatch: 4 },
    });
    assert.equal(platPolicy.routes[0]?.scope, 'tenant');
    assert.equal((platPolicy.routes[0] as { tenantId?: string }).tenantId, '@platform');
    // Cross-tenant use of a platform command must fail closed!
    assert.throws(() =>
      experimentDeliveryPolicy(convReg, {
        epoch: {
          key: 'c'.repeat(64),
          fingerprint: 'd'.repeat(64),
        },
        source: { appId: 'desk', storeId: 'store', sourceId: 'main' },
        serviceId: 'exp-svc',
        commandIds: ['upgradePlatform'],
        evaluationTenantId: 'acme',
        limits: {
          maxAttempts: 3,
          leaseMs: 30_000,
          timeoutMs: 10_000,
          backoffMs: 1000,
          maxBackoffMs: 10_000,
          maxRetained: 100,
          scanBatch: 4,
        },
      }),
    );

    // 3. Delegated tenant webhook DLQ filtering & batch redrive
    let failNext = true;
    await withHttpServer(
      (_req, res) => {
        if (failNext) {
          res.writeHead(500).end('err');
        } else {
          res.writeHead(200).end('ok');
        }
      },
      async (sinkUrl) => {
        const whDb = join(dir, 'webhooks.db');
        const registry = createTenantWebhookRegistry({ path: whDb, allowLocalhost: true });
        try {
          const { endpoint } = registry.register({ tenantId: 'acme', url: sinkUrl, events: ['*'] });
          await registry.dispatch('acme', 'order.created', { id: 1 });
          failNext = false;
          const whHandler = createTenantWebhookHandler({
            registry,
            basePath: '/api/tenant/webhooks',
            allowLocalhost: true,
            authenticate: () => ({ tenantId: 'acme', roles: ['admin'] }),
          });
          await withHttpServer(
            async (req, res) => {
              if (!(await whHandler(req, res))) res.writeHead(404).end();
            },
            async (adminUrl) => {
              const dlqRes = await fetch(`${adminUrl}/api/tenant/webhooks/deliveries?status=failed`);
              assert.equal(dlqRes.status, 200);
              const dlqBody = (await dlqRes.json()) as { deliveries: Array<{ id: string; status: string }> };
              assert.equal(dlqBody.deliveries.length, 1);
              assert.equal(dlqBody.deliveries[0]!.status, 'failed');

              const redriveRes = await fetch(`${adminUrl}/api/tenant/webhooks/deliveries/redrive`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ endpointId: endpoint.id, limit: 10 }),
              });
              assert.equal(redriveRes.status, 200);
              const redriveBody = (await redriveRes.json()) as { attempted: number; succeeded: number; failed: number };
              assert.equal(redriveBody.attempted, 1);
              assert.equal(redriveBody.succeeded, 1);
              assert.equal(redriveBody.failed, 0);
            },
          );
        } finally {
          registry.close();
        }
      },
    );
  } finally {
    delete process.env.MISTRI_TEST_EXPORT_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 6.2: mistri audit-report generates deterministic SHA-256 & HMAC-signed JSON and Markdown compliance evidence packs', async () => {
  const dir = tmpDir('mistri-audit-report-');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'authority.lock'), 'role admin: read=*, write=*\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'acme-app', version: '1.0.0', dependencies: { mistri: '^1.19.0' } }));
    const app = parseAppConfig(
      {
        id: 'acme-crm',
        name: 'Acme CRM',
        resources: {
          customer: {
            access: 'write',
            hidden: ['ssn'],
            audit: { reads: true },
            fields: { read: ['id', 'name', 'email', 'phone'], write: ['name', 'email'] },
          },
        },
        views: { customers: { kind: 'list', from: 'customer' } },
        home: 'customers',
        auth: {
          roles: {
            admin: { read: true, write: true },
            bot: { read: ['customer'], service: true },
          },
        },
      },
      'audit test',
    );

    const p1 = generateComplianceEvidence({
      app,
      appDir: dir,
      signingKey: 'audit-sign-key',
      keyId: 'k1',
      now: () => 1_700_000_000_000,
    });
    const p2 = generateComplianceEvidence({
      app,
      appDir: dir,
      signingKey: 'audit-sign-key',
      keyId: 'k1',
      now: () => 1_700_000_099_000,
    });
    assert.equal(p1.integrity.canonicalSha256, p2.integrity.canonicalSha256, 'evidence digest is deterministic across timestamps');
    assert.equal(p1.integrity.signature?.algorithm, 'hmac-sha256');
    assert.equal(p1.integrity.signature?.keyId, 'k1');
    assert.equal(p1.integrity.signature?.value, p2.integrity.signature?.value);
    assert.deepEqual(p1.securityPosture.readAuditResources, ['customer']);
    assert.equal(p1.accessMatrix.authorityLock.present, true);
    assert.ok(p1.dataClassification[0]?.piiSuspectedFields.includes('email'));
    assert.ok(p1.dataClassification[0]?.piiSuspectedFields.includes('ssn'));

    const md = renderComplianceMarkdown(p1);
    assert.match(md, /# Compliance Evidence Report — Acme CRM/);
    assert.match(md, /\| `customer` \| `write` \| Yes \|/);

    // Verify CLI help works cleanly.
    const helpLines: string[] = [];
    const helpCode = await runAuditReportCommand(['--help'], (l) => helpLines.push(l));
    assert.equal(helpCode, 0);
    assert.match(helpLines.join('\n'), /mistri audit-report/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
