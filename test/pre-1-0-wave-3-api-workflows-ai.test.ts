/**
 * Pre-1.0 Wave 3 Track 4 regression tests covering:
 * - App API (`api.auto`, `$docs` explorer CSP & curl escaping, `apiYaml`, `apiCommandHttp`)
 * - Business commands `keepRefused` freeze/audit/elevate guards & proposal execution idempotency
 * - Assistant auto-approval, MCP discovery cache isolation, webhook replay/timestamp/bucket guards,
 *   App MCP HTTP session retry, and agent runner / provider fallback
 * - Durable workflow overdue sweep salting, SQL overdue filtering, early back-off wakes, and long-tenant partitions
 * - Integration inbound pre-body signature check and channel worker CAS + email send timeout
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { defineIntegration, shape, text } from '@mistriwork/mistri/integration';
import { Registry } from '../packages/engine/src/server/connections.js';
import {
  openIntegrationStore,
  provisionSqliteIntegrations,
  QUEUED,
} from '../packages/mistri/src/adapters/integrations/integrationStore.js';
import { openSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStore.js';
import { provisionSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreSchema.js';
import { runAgentTurn } from '../packages/mistri/src/server/agents/agentRunner.js';
import { withModelFallback } from '../packages/mistri/src/server/agents/providers.js';
import { createApiCommandHttp } from '../packages/mistri/src/server/api/apiCommandHttp.js';
import { renderApiExplorerHtml, sendApiExplorer } from '../packages/mistri/src/server/api/apiExplorer.js';
import { ApiAdmission } from '../packages/mistri/src/server/api/apiHttpAdmission.js';
import { renderOpenApiYaml } from '../packages/mistri/src/server/api/apiYaml.js';
import { createAppMcpHttp } from '../packages/mistri/src/server/api/appMcpHttp.js';
import { mintApiTokenSecret } from '../packages/mistri/src/server/api/apiTokenSecret.js';
import {
  recordWebhookDelivery,
  resolveExternalToolsWithMcp,
  verifyWebhookSignature,
} from '../packages/mistri/src/server/assistant/assistantExternal.js';
import type { AssistantModel } from '../packages/mistri/src/server/assistant/assistantModel.js';
import { ModelUnavailable, streamCallbacks, type ModelStreamSink } from '../packages/mistri/src/server/assistant/assistantModelRefusal.js';
import { loadAppRuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { bindBusinessCommands } from '../packages/mistri/src/server/commands/businessCommandAccess.js';
import {
  executeBusinessCommand,
  isBusinessCommandExecutionError,
  refuse,
} from '../packages/mistri/src/server/commands/businessCommandExecution.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { field } from '../packages/mistri/src/server/commands/commandFields.js';
import { number, shape as commandShape } from '../packages/mistri/src/server/commands/commandShapes.js';
import { createProposal, runProposalRoute } from '../packages/mistri/src/server/commands/proposals.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { assistantWebhookRoute } from '../packages/mistri/src/server/http/assistantRoutes.js';
import { channelSender, emailChannelSender } from '../packages/mistri/src/server/integrations/integrationChannels.js';
import { captureIntegrations } from '../packages/mistri/src/server/integrations/integrationDeclaration.js';
import { integrationEndpoints } from '../packages/mistri/src/server/integrations/integrationInbound.js';
import { createIntegrationRuntime, saveIntegrationSettings } from '../packages/mistri/src/server/integrations/integrationRuntime.js';
import { createInboundHost } from '../packages/mistri/src/server/jobs/inboundHost.js';
import { advance } from '../packages/mistri/src/server/workflows/workflowEngine.js';
import { sweepOverdueWorkflows } from '../packages/mistri/src/server/workflows/workflowHost.js';
import { tenantOfPartition, wakeKey, workflowPartition } from '../packages/mistri/src/server/workflows/workflowKeys.js';
import { capturedWorkflows, defineWorkflow, defineWorkflows } from '../packages/mistri/src/server/workflows/workflowModule.js';
import { defineEvent } from '../packages/mistri/src/server/commands/businessEvents.js';
import { apiAuthorityFacts } from '../packages/mistri/src/shared/apiAuthority.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { isAutoApprovedCommand, resolveAgentAssistant } from '../packages/mistri/src/shared/appAssistant.js';
import type { JobStore } from '../packages/mistri/src/adapters/jobs/jobStoreContract.js';
import type { WorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreContract.js';

process.env.MISTRI_SECRETS_KEY ??= 'a-secrets-key-for-wave-3-regression-tests-012345';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function mockRes(): {
  res: ServerResponse;
  state: { status: number; headers: Record<string, string | string[]>; body: string };
} {
  const state: { status: number; headers: Record<string, string | string[]>; body: string } = {
    status: 200,
    headers: {},
    body: '',
  };
  const emitter = new EventEmitter();
  const inner = Object.assign(emitter, {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    setHeader(name: string, value: string | string[]) {
      state.headers[name.toLowerCase()] = value;
      return inner;
    },
    getHeader(name: string) {
      return state.headers[name.toLowerCase()];
    },
    writeHead(status: number, headers?: Record<string, string | string[]>) {
      state.status = status;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) state.headers[k.toLowerCase()] = v;
      }
      inner.headersSent = true;
      return inner;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) state.body += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      inner.writableEnded = true;
      inner.headersSent = true;
      return inner;
    },
  });
  const res = inner as unknown as ServerResponse;
  return { res, state };
}

/* ============================================================================
 * Area 1: App API, $docs Explorer, apiYaml, apiAuthority & apiCommandHttp
 * ========================================================================== */

test('Area 1: api.auto.exclude accepts hyphenated view/command ids and sorts deterministically in authority facts', () => {
  const app = parseAppConfig(
    {
      id: 'orders',
      name: 'Orders',
      sources: { main: { connection: 'db' } },
      resources: { order: { physical: 'orders', access: 'write' } },
      auth: { roles: { api: { read: true } } },
      views: { 'open-orders': { kind: 'list', from: 'order' } },
      home: 'open-orders',
      api: {
        version: 1,
        integers: 'number',
        requestsPerMinute: 60,
        roles: ['api'],
        auto: { resources: true, views: true, exclude: ['open-orders', 'archive-order', 'order.bulk-cancel'] },
      },
    },
    'wave3 api.auto.exclude',
  );
  assert.deepEqual(app.api?.auto?.exclude, ['open-orders', 'archive-order', 'order.bulk-cancel']);
  const facts = apiAuthorityFacts(app.api, app.views);
  const autoFact = facts.find((f) => f.fact.startsWith('api auto '));
  assert.ok(autoFact);
  assert.ok(
    autoFact.fact.includes(JSON.stringify(['archive-order', 'open-orders', 'order.bulk-cancel'])),
    `expected sorted exclude list in authority fact, got: ${autoFact.fact}`,
  );
});

test('Area 1: renderOpenApiYaml quotes YAML 1.1/1.2 numbers, sexagesimals, ISO dates and escapes C1/BOM/line-sep chars', () => {
  const yaml = renderOpenApiYaml({
    openapi: '3.1.0',
    examples: {
      leadingZero: '00',
      octalLike: '0123',
      leadingDot: '.5',
      trailingDot: '1.',
      sciDot: '1.e2',
      underscored: '1_000',
      sexagesimal: '12:30',
      isoDate: '2026-01-15',
      isoDateTime: '2026-01-15T10:30:00Z',
      c1: 'a\u0085b',
      lsep: 'c\u2028d\u2029e',
      bom: '\ufeffhello',
    },
  });
  // Semver 3.1.0 stays unquoted
  assert.match(yaml, /^openapi: 3\.1\.0$/m);
  for (const val of ['"00"', '"0123"', '".5"', '"1."', '"1.e2"', '"1_000"', '"12:30"', '"2026-01-15"', '"2026-01-15T10:30:00Z"']) {
    assert.ok(yaml.includes(`: ${val}`), `expected ${val} to be quoted in YAML:\n${yaml}`);
  }
  assert.ok(yaml.includes('\\u0085'), 'expected C1 NEL escaped');
  assert.ok(yaml.includes('\\u2028'), 'expected U+2028 escaped');
  assert.ok(yaml.includes('\\u2029'), 'expected U+2029 escaped');
  assert.ok(yaml.includes('\\ufeff'), 'expected BOM escaped');
});

test('Area 1: $docs explorer emits strict CSP, respects basePath, and uses POSIX single-quote curl escaping', () => {
  const html = renderApiExplorerHtml({
    appId: 'orders',
    appName: 'Orders',
    version: 1,
    publicSpec: false,
    basePath: '/tenant/acme',
  });
  assert.ok(html.includes('"/tenant/acme/api/apps/orders/v1"'), 'basePath must prefix apiBase');
  assert.ok(html.includes('function shQuote('), 'curlSnippet must use POSIX single-quote helper');
  assert.ok(html.includes('JSON.stringify(JSON.parse('), 'curlSnippet must compact JSON cleanly instead of regex collapsing spaces');
  assert.ok(!html.includes(".replace(/\\s+/g, ' ')"), 'curlSnippet must not corrupt JSON strings via whitespace regex');

  const { res, state } = mockRes();
  const req = { method: 'GET', headers: {} } as IncomingMessage;
  sendApiExplorer(req, res, { appId: 'orders', appName: 'Orders', version: 1, publicSpec: false, basePath: '/tenant/acme' });
  assert.equal(state.status, 200);
  const csp = String(state.headers['content-security-policy'] ?? '');
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("img-src 'none'"));
  assert.ok(csp.includes("font-src 'none'"));
  assert.ok(csp.includes("connect-src 'self'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
});

test('Area 1: apiCommandHttp refuses GET-with-body before $docs, includes HEAD in Allow on POST /$docs, and defers 404 on non-public $openapi until after auth', async () => {
  const app = parseAppConfig(
    {
      id: 'orders',
      name: 'Orders',
      sources: { main: { connection: 'db' } },
      resources: { order: { physical: 'orders', access: 'write' } },
      auth: { roles: { api: { read: true } } },
      views: { orders: { kind: 'list', from: 'order' } },
      home: 'orders',
      api: {
        version: 1,
        integers: 'number',
        requestsPerMinute: 60,
        roles: ['api'],
        explorer: true,
        publicSpec: false,
        auto: { commands: true },
      },
    },
    'wave3 command http',
  );
  const admission = new ApiAdmission(60);
  const host = { app: { app }, auth: undefined } as unknown as Parameters<typeof createApiCommandHttp>[0];
  const http = createApiCommandHttp(
    host,
    {
      integers: 'number',
      requestsPerMinute: 60,
      bound: { host: '127.0.0.1', port: 3000 },
      admission,
    },
    {
      acquire: async () => ({
        map: () => undefined,
        retire: async () => {},
      }),
      deliver: async (_owner, _kind, _cred, _env, _sig, write) => {
        write({ status: 401, headers: {}, body: JSON.stringify({ code: 'unauthorized' }) });
      },
    },
  );

  const makeReq = (method: string, url: string, headers: Record<string, string>) => {
    const rawHeaders: string[] = [];
    for (const [k, v] of Object.entries(headers)) rawHeaders.push(k, v);
    return Object.assign(new EventEmitter(), {
      method,
      url,
      headers,
      rawHeaders,
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as IncomingMessage;
  };

  // 1. GET with Content-Length > 0 on /$docs must be refused with 400 before serving explorer HTML
  {
    const { res, state } = mockRes();
    const req = makeReq('GET', '/api/apps/orders/v1/$docs', { host: '127.0.0.1:3000', 'content-length': '12' });
    const handled = await http.handle(req, res, '/app');
    assert.equal(handled, true);
    assert.equal(state.status, 400, state.body);
  }

  // 2. POST /$docs must return 405 with Allow: GET, HEAD
  {
    const { res, state } = mockRes();
    const req = makeReq('POST', '/api/apps/orders/v1/$docs', { host: '127.0.0.1:3000' });
    const handled = await http.handle(req, res, '/app');
    assert.equal(handled, true);
    assert.equal(state.status, 405, state.body);
    assert.equal(state.headers.allow, 'GET, HEAD');
  }

  // 3. GET /$docs forwards basePath into rendered HTML
  {
    const { res, state } = mockRes();
    const req = makeReq('GET', '/api/apps/orders/v1/$docs', { host: '127.0.0.1:3000' });
    const handled = await http.handle(req, res, '/mounted');
    assert.equal(handled, true);
    assert.equal(state.status, 200, state.body);
    assert.ok(state.body.includes('"/mounted/api/apps/orders/v1"'));
  }

  // 4. Non-public /$openapi without bearer returns 401 (never leaks 404 before auth even when spec is unavailable)
  {
    const { res, state } = mockRes();
    const req = makeReq('GET', '/api/apps/orders/v1/$openapi', { host: '127.0.0.1:3000' });
    const handled = await http.handle(req, res);
    assert.equal(handled, true);
    assert.equal(state.status, 401, state.body);
  }
});

/* ============================================================================
 * Area 2: Business commands keepRefused & proposal execution idempotency
 * ========================================================================== */

test('Area 2: keepRefused blocks frozen target updates/lookups, audits tx.query reads, and proposal approval uses namespaced idempotency key', async () => {
  const dir = makeTempDir('mistri-wave3-cmd-');
  const dbPath = join(dir, 'app.db');
  const registry = new Registry();
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE records (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        version INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE refuse_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id INTEGER NOT NULL,
        seen_count INTEGER NOT NULL
      );
      INSERT INTO records (id, status, attempts, note, version) VALUES (1, 'frozen', 0, 'locked', 0);
      INSERT INTO records (id, status, attempts, note, version) VALUES (2, 'open', 0, 'editable', 0);
    `);
    db.close();
    migrateSqliteCommandJournal(dbPath);
    registry.add({ id: 'main-db', name: 'Main', url: dbPath, writable: true, source: 'config' });

    const app = parseAppConfig(
      {
        id: 'desk',
        name: 'Desk',
        sources: { main: { connection: 'main-db' } },
        resources: {
          record: {
            physical: 'records',
            access: 'write',
            frozen: 'status = frozen',
          },
          refuseLog: { physical: 'refuse_log', access: 'write' },
        },
        auth: {
          roles: {
            staff: { read: true, commands: ['bump', 'touchFrozen'] },
          },
        },
        views: { records: { kind: 'list', from: 'record' } },
        home: 'records',
      },
      'wave3 keepRefused',
    );

    let keepRefusedRan = false;
    const touchFrozen = defineCommand({
      source: 'main',
      target: 'record',
      write: ['refuseLog'],
      refused: { writes: ['record', 'refuseLog'] },
      input: {},
      output: commandShape({ ok: number() }),
      async handle({ record }) {
        refuse('rejected', {
          keep: async (kept) => {
            keepRefusedRan = true;
            const frozen = (await kept.record.get({ id: 1 }))!;
            await kept.refuseLog.insert({ record_id: Number((record as { id: number }).id), seen_count: frozen ? 1 : 0 });
            // Attempt to mutate a frozen row inside keepRefused must be blocked by assertWriteNotFrozen
            await kept.record.update(frozen, { attempts: 99 });
          },
        });
      },
    });

    const bump = defineCommand({
      source: 'main',
      target: 'record',
      input: { delta: field.number() },
      output: commandShape({ attempts: number() }),
      async handle({ db: tx, record }, input) {
        const current = record as { id: number; attempts: number };
        const next = Number(current.attempts) + input.delta;
        await tx.record.update(current, { attempts: next });
        return { attempts: next };
      },
    });

    const commands = defineCommands({ touchFrozen, bump });
    const resources = await loadAppRuntimeResources(registry, app, 'main-db');
    const binding = bindBusinessCommands({ app, registry: commands, resources, writableConnection: () => true });
    const actor = {
      id: 'user-1',
      appId: 'desk',
      roles: ['staff'],
    };

    // 1. Executing touchFrozen on frozen target id=1 refuses on freeze BEFORE keepRefused runs
    await assert.rejects(
      () =>
        executeBusinessCommand(binding, actor, {
          command: 'touchFrozen',
          commandVersion: 1,
          key: { id: 1 },
          expectedVersion: 0,
          idempotencyKey: 'keep-frozen-target-0001',
          input: {},
        }),
      (err) => isBusinessCommandExecutionError(err) && err.code === 'frozen',
    );
    assert.equal(keepRefusedRan, false, 'keepRefused must not run when target itself is frozen');

    // 2. Executing touchFrozen on open target id=2 runs keepRefused, whose tx.update on frozen id=1 is blocked
    await assert.rejects(
      () =>
        executeBusinessCommand(binding, actor, {
          command: 'touchFrozen',
          commandVersion: 1,
          key: { id: 2 },
          expectedVersion: 0,
          idempotencyKey: 'keep-open-writes-frozen-0002',
          input: {},
        }),
      (err) => isBusinessCommandExecutionError(err) && err.code === 'frozen',
    );
    assert.equal(keepRefusedRan, true, 'keepRefused should run for non-frozen target before failing on frozen tx.update');
    const verifyDb = new DatabaseSync(dbPath);
    const frozenRow = verifyDb.prepare('SELECT attempts FROM records WHERE id = 1').get() as { attempts: number };
    assert.equal(frozenRow.attempts, 0, 'keepRefused tx.update must not mutate frozen rows');
    verifyDb.close();

    // 3. Proposal approval namespaced idempotency key does NOT collide with a prior direct execution using proposal.id
    const sharedId = 'propCollisionTest12345';
    const direct = await executeBusinessCommand(binding, actor, {
      command: 'bump',
      commandVersion: 1,
      key: { id: 2 },
      expectedVersion: 0,
      idempotencyKey: sharedId,
      input: { delta: 1 },
    });
    assert.equal((direct.result as { attempts: number }).attempts, 1);

    const proposal = await createProposal(binding, actor, {
      id: sharedId,
      command: 'bump',
      key: { id: 2 },
      input: { delta: 5 },
      maker: 'assistant',
      makerActor: 'user-1',
      evidence: [],
      reason: 'Approve a separate increment',
    });
    const approved = (await runProposalRoute({
      path: '/api/commands/proposals/approve',
      body: { id: proposal.id, command: 'bump', expectedVersion: 1 },
      binding,
      actor,
      offered: new Set(['bump']),
      unoffered: () => new Error('unoffered'),
      execute: (envelope) =>
        executeBusinessCommand(binding, actor, {
          command: String(envelope.command),
          commandVersion: Number(envelope.commandVersion),
          key: (envelope.key ?? {}) as Record<string, string | number>,
          expectedVersion: Number(envelope.expectedVersion ?? 0),
          idempotencyKey: String(envelope.idempotencyKey),
          input: envelope.input,
        }),
    })) as { receiptId: string };
    assert.notEqual(approved.receiptId, direct.receiptId, 'proposal approval must not replay prior direct execution receipt');
    const afterDb = new DatabaseSync(dbPath);
    const openRow = afterDb.prepare('SELECT attempts FROM records WHERE id = 2').get() as { attempts: number };
    assert.equal(openRow.attempts, 6, 'proposal approval must execute fresh increment (1 + 5 = 6)');
    afterDb.close();
  } finally {
    await registry.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ============================================================================
 * Area 3: Assistant, Webhooks, MCP, App MCP HTTP & Agents/Providers
 * ========================================================================== */

test('Area 3: isAutoApprovedCommand requires qualified id and resolveAgentAssistant strips write external/MCP tools without run', () => {
  assert.equal(isAutoApprovedCommand({ autoApproveCommands: ['orders.cancel'] }, 'orders', 'cancel', 'orders.cancel'), true);
  assert.equal(
    isAutoApprovedCommand({ autoApproveCommands: ['cancel'] }, 'orders', 'cancel', 'orders.cancel'),
    false,
    'bare actionId must not auto-approve',
  );
  assert.equal(isAutoApprovedCommand({ autoApproveCommands: ['orders.cancel'] }, 'orders', 'cancel', 'otherCmd'), true);

  const assistant = {
    tools: ['query', 'read', 'run'] as const,
    exclude: [] as const,
    limits: { tokensPerTurn: 1000, tokensPerDay: 10000, turnsPerDay: 100 },
    externalTools: {
      lookup: {
        id: 'lookup',
        label: 'Lookup',
        description: 'Lookup',
        kind: 'http' as const,
        url: 'https://example.test/r',
        method: 'GET' as const,
        access: 'read' as const,
      },
      mutate: {
        id: 'mutate',
        label: 'Mutate',
        description: 'Mutate',
        kind: 'http' as const,
        url: 'https://example.test/w',
        method: 'POST' as const,
        access: 'write' as const,
      },
    },
    mcpServers: {
      ro: { id: 'ro', label: 'RO', url: 'https://example.test/mcp-ro', defaultAccess: 'read' as const },
      rw: { id: 'rw', label: 'RW', url: 'https://example.test/mcp-rw', defaultAccess: 'write' as const },
    },
    agents: {
      reader: {
        id: 'reader',
        label: 'Reader',
        tools: ['query', 'read'] as const,
      },
    },
  };
  const resolved = resolveAgentAssistant(assistant as unknown as Parameters<typeof resolveAgentAssistant>[0], 'reader', ['staff']);
  assert.deepEqual(Object.keys(resolved.assistant.externalTools ?? {}), ['lookup']);
  assert.deepEqual(Object.keys(resolved.assistant.mcpServers ?? {}), ['ro']);
});

test('Area 3: assistant webhook signature checks timestamp skew, dedupes replays, and rejects unknown webhooks before bucket insertion', async () => {
  const secret = 'webhook-secret-for-wave3-0123456789';
  const body = Buffer.from(JSON.stringify({ event: 'ping' }));
  const now = 1_700_000_000_000;
  const tsSec = String(Math.floor(now / 1000));
  const goodTsSig = `sha256=${createHmac('sha256', secret).update(`${tsSec}.`).update(body).digest('hex')}`;
  assert.equal(verifyWebhookSignature(body, secret, goodTsSig, { timestampHeader: tsSec, nowMs: now }), true);

  const staleTsSec = String(Math.floor((now - 10 * 60_000) / 1000));
  const staleTsSig = `sha256=${createHmac('sha256', secret).update(`${staleTsSec}.`).update(body).digest('hex')}`;
  assert.equal(
    verifyWebhookSignature(body, secret, staleTsSig, { timestampHeader: staleTsSec, nowMs: now }),
    false,
    'stale timestamp must fail',
  );

  assert.equal(recordWebhookDelivery('app1\0hook1', body, goodTsSig, now), true);
  assert.equal(recordWebhookDelivery('app1\0hook1', body, goodTsSig, now + 1000), false, 'duplicate delivery must be rejected');

  // Unknown webhook returns 404 immediately
  const { res, state } = mockRes();
  const req = {
    method: 'POST',
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;
  const handled = await assistantWebhookRoute({
    req,
    res,
    path: '/api/assistant/webhooks/no-such-app/no-such-hook',
    registry: new Registry(),
    appHosts: [],
    bgLoop: () => {
      throw new Error('should not run');
    },
  });
  assert.equal(handled, true);
  assert.equal(state.status, 404);
});

test('Area 3: MCP discovery cache isolates credentials and roles across callers', async () => {
  process.env.WAVE3_MCP_TOKEN_A = 'secret-token-A';
  process.env.WAVE3_MCP_TOKEN_B = 'secret-token-B';
  let hits = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* drain request body */
    }
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const url = `http://127.0.0.1:${port}/mcp`;
    const first = await resolveExternalToolsWithMcp(undefined, {
      svc: {
        id: 'svc',
        label: 'Service',
        url,
        defaultAccess: 'read',
        authHeader: 'x-api-key',
        authValue: '${WAVE3_MCP_TOKEN_A}',
        roles: ['admin'],
      },
    });
    const second = await resolveExternalToolsWithMcp(undefined, {
      svc: {
        id: 'svc',
        label: 'Service',
        url,
        defaultAccess: 'read',
        authHeader: 'x-api-key',
        authValue: '${WAVE3_MCP_TOKEN_B}',
        roles: ['viewer'],
      },
    });
    // Same URL with different authValue must not share cached credentials or roles
    assert.equal(first?.svc__ping?.authValue, '${WAVE3_MCP_TOKEN_A}');
    assert.deepEqual(first?.svc__ping?.roles, ['admin']);
    assert.equal(second?.svc__ping?.authValue, '${WAVE3_MCP_TOKEN_B}');
    assert.deepEqual(second?.svc__ping?.roles, ['viewer']);
    assert.equal(hits, 2, 'different auth tokens must not share discovery cache entry');
  } finally {
    delete process.env.WAVE3_MCP_TOKEN_A;
    delete process.env.WAVE3_MCP_TOKEN_B;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Area 3: createAppMcpHttp clears failed session factory cache so next request retries', async () => {
  const mcpApp = parseAppConfig(
    {
      id: 'orders',
      name: 'Orders',
      sources: { main: { connection: 'db' } },
      resources: { order: { access: 'write' } },
      auth: { roles: { api: { read: true } } },
      views: { orders: { kind: 'list', from: 'order' } },
      home: 'orders',
      api: { version: 1, integers: 'number', requestsPerMinute: 60, roles: ['api'], resources: { order: { fields: ['id'] } } },
    },
    'wave3 mcp http',
  );
  let attempts = 0;
  const mcpHttp = createAppMcpHttp({
    appId: 'orders',
    version: 1,
    bound: { host: '127.0.0.1', port: 3000 },
    admission: new ApiAdmission(60),
    app: mcpApp,
    session: async () => {
      attempts++;
      if (attempts === 1) throw new Error('transient startup error');
      return {
        app: mcpApp,
        integers: 'number' as const,
        schema: {
          dialect: 'sqlite',
          foreignKeys: [],
          tables: [
            {
              id: 'order',
              name: 'order',
              primaryKey: ['id'],
              columns: [{ name: 'id', type: 'integer', primaryKey: true, nullable: false }],
              foreignKeys: [],
            },
          ],
        },
        deliver: async (_cred: string, _req: unknown, _sig: AbortSignal, write: (a: unknown) => void) => {
          write({ status: 401, code: 'unauthenticated' });
        },
      } as unknown as Parameters<typeof createAppMcpHttp>[0]['session'] extends infer S
        ? S extends () => Promise<infer R>
          ? R
          : never
        : never;
    },
  });

  const validToken = mintApiTokenSecret('orders', randomUUID()).token;
  const makePost = () => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/api/apps/orders/v1/$mcp',
      rawHeaders: ['Host', '127.0.0.1:3000', 'Authorization', `Bearer ${validToken}`, 'Content-Type', 'application/json'],
      headers: {
        host: '127.0.0.1:3000',
        authorization: `Bearer ${validToken}`,
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '127.0.0.1' },
      destroy() {},
    }) as unknown as IncomingMessage;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    (req as unknown as { [Symbol.asyncIterator]: () => AsyncGenerator<Buffer> })[Symbol.asyncIterator] = async function* () {
      yield payload;
    };
    return req;
  };

  const r1 = mockRes();
  const h1 = await mcpHttp.handle(makePost(), r1.res);
  assert.equal(h1, true);
  assert.equal(r1.state.status, 503);
  assert.equal(attempts, 1);

  const r2 = mockRes();
  const h2 = await mcpHttp.handle(makePost(), r2.res);
  assert.equal(h2, true);
  assert.equal(attempts, 2, 'second request must retry session factory after first rejection');
  assert.equal(r2.state.status, 401);
});

test('Area 3: withModelFallback does not fall back after streaming chunks and preserves partial usage', async () => {
  let fallbackCalled = false;
  const primary: AssistantModel = {
    async stream(_req, sink: ModelStreamSink) {
      streamCallbacks(sink).onText('partial ');
      throw Object.assign(new ModelUnavailable('primary interrupted', 'stream_cut'), {
        usage: { input: 120, output: 15, cacheRead: 0, cacheWrite: 0 },
      });
    },
  };
  const backup: AssistantModel = {
    async stream() {
      fallbackCalled = true;
      return {
        content: [{ type: 'text', text: 'backup' }],
        stopReason: 'end_turn',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };

  const wrapped = withModelFallback(primary, [{ model: 'backup-1', provider: backup }]);
  const chunks: string[] = [];
  await assert.rejects(
    () =>
      wrapped.stream(
        { model: 'primary-1', system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [], maxTokens: 100 },
        (delta) => chunks.push(delta),
        new AbortController().signal,
      ),
    (err) => {
      assert.ok(err instanceof ModelUnavailable);
      const usage = (err as { usage?: { input: number; output: number } }).usage;
      assert.equal(usage?.input, 120);
      assert.equal(usage?.output, 15);
      return true;
    },
  );
  assert.deepEqual(chunks, ['partial ']);
  assert.equal(fallbackCalled, false, 'must not switch to fallback after emitting chunks to sink');
});

test('Area 3: runAgentTurn enforces role access on load_skill unlocks and passes remaining maxTokens to subagents', async () => {
  let childObservedMaxTokens: number | undefined;
  let step = 0;
  const model: AssistantModel = {
    async stream(req, sink) {
      step++;
      if (req.system.startsWith('You are child')) {
        childObservedMaxTokens = req.maxTokens;
        streamCallbacks(sink).onText('child done');
        return {
          content: [{ type: 'text', text: 'child done' }],
          stopReason: 'end_turn',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        };
      }
      if (step === 1) {
        return {
          content: [{ type: 'tool_use', id: 'tu1', name: 'load_skill', input: { name: 'ops' } }],
          stopReason: 'tool_use',
          usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0 },
        };
      }
      if (step === 2) {
        // Verify admin-only tool was NOT unlocked for viewer role
        const names = req.tools.map((t) => t.name);
        assert.ok(names.includes('safe_tool'), 'unrestricted unlocked tool should be visible');
        assert.ok(!names.includes('admin_tool'), 'admin-only unlocked tool must be filtered out');
        return {
          content: [{ type: 'tool_use', id: 'tu2', name: 'delegate', input: { agent: 'helper', task: 'check' } }],
          stopReason: 'tool_use',
          usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0 },
        };
      }
      streamCallbacks(sink).onText('all done');
      return {
        content: [{ type: 'text', text: 'all done' }],
        stopReason: 'end_turn',
        usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };

  const result = await runAgentTurn(
    {
      kind: 'agent',
      id: 'parent',
      instructions: 'You are parent',
      limits: { maxTokens: 1000, maxSteps: 5 },
      skills: [
        {
          kind: 'agent-skill',
          name: 'ops',
          description: 'Ops skill',
          instructions: 'Use tools carefully',
          tools: [
            {
              kind: 'agent-tool',
              name: 'safe_tool',
              description: 'Safe',
              input: {},
              run: async () => ({ summary: 'ok' }),
            },
            {
              kind: 'agent-tool',
              name: 'admin_tool',
              description: 'Admin only',
              roles: ['admin'],
              input: {},
              run: async () => ({ summary: 'secret' }),
            },
          ],
        },
      ],
      subagents: [
        {
          kind: 'agent',
          id: 'helper',
          description: 'Helper subagent',
          instructions: 'You are child',
          limits: { maxTokens: 5000, maxSteps: 2 },
        },
      ],
    },
    'go',
    {
      model,
      principal: { accountId: 'u1', roles: ['viewer'] },
    },
  );
  assert.equal(result.text, 'all done');
  assert.ok(
    childObservedMaxTokens !== undefined && childObservedMaxTokens <= 250,
    `expected bounded child maxTokens <= 250, got ${childObservedMaxTokens}`,
  );
});

/* ============================================================================
 * Area 4: Durable Workflows (H21)
 * ========================================================================== */

test('Area 4: sweepOverdueWorkflows salts wake keys, avoids >=64 waiting starvation via SQL filter, and resolves hashed long-tenant partitions', async () => {
  const dir = makeTempDir('mistri-wave3-wf-');
  const dbPath = join(dir, 'wf.db');
  try {
    new DatabaseSync(dbPath).close();
    provisionSqliteWorkflowStore(dbPath);
    const store = openSqliteWorkflowStore(dbPath);
    const now = 10_000_000;
    const longTenant = `tenant-${'x'.repeat(120)}`;
    const hashedPartition = workflowPartition('long_workflow_name', longTenant);
    assert.ok(hashedPartition.includes('~#'), 'expected long tenant partition to be hashed');
    assert.equal(tenantOfPartition(hashedPartition), longTenant);

    // Insert 70 non-overdue waiting workflows (far future wakeAt) plus 1 overdue waiting workflow for longTenant
    for (let i = 0; i < 70; i++) {
      const started = await store.start(
        {
          workflow: workflowPartition('long_workflow_name', `short-${i}`),
          version: 1,
          key: `k-${i}`,
          eventId: `evt-${i}`,
          startJson: '{"ok":true}',
        },
        now,
      );
      assert.ok(started);
      const begun = await store.begin(started.id, now);
      assert.ok(begun);
      await store.suspend(started.id, begun.instance.epoch, { step: 'wait', wakeAt: now + 3_600_000, seenSeq: 0 }, now);
    }

    const overdue = await store.start(
      {
        workflow: hashedPartition,
        version: 1,
        key: 'k-overdue',
        eventId: 'evt-overdue',
        startJson: '{"ok":true}',
      },
      now - 120_000,
    );
    assert.ok(overdue);
    const overdueBegun = await store.begin(overdue.id, now - 120_000);
    assert.ok(overdueBegun);
    await store.suspend(overdue.id, overdueBegun.instance.epoch, { step: 'wait', wakeAt: now - 30_000, seenSeq: 0 }, now - 120_000);

    const enqueued: Array<{ key: string; instance: string; tenantId?: string }> = [];
    const jobs = {
      enqueue: async (req: { idempotencyKey: string; input: { instance: string }; provenance: { tenantId?: string } }) => {
        enqueued.push({ key: req.idempotencyKey, instance: req.input.instance, tenantId: req.provenance.tenantId });
        return { id: randomUUID(), replayed: false };
      },
    } as unknown as JobStore;
    const module = {
      workflows: new Map([['long_workflow_name', { name: 'long_workflow_name', version: 1, runAs: 'worker' }]]),
    } as unknown as Parameters<typeof sweepOverdueWorkflows>[0]['module'];

    // First sweep at `now`: must find the 1 overdue instance despite 70 non-overdue instances AND resolve longTenant!
    const woken1 = await sweepOverdueWorkflows(
      { module, appId: 'demo', workflows: store, jobs, now: () => now, attemptTimeoutMs: 30_000, tenancy: true },
      now,
    );
    assert.equal(woken1, 1);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].instance, overdue.id);
    assert.equal(enqueued[0].tenantId, longTenant);
    assert.notEqual(
      enqueued[0].key,
      wakeKey('timer', overdue.id, 'wait', now - 30_000),
      'sweep wake key must be salted so it never collides with a spent original timer key',
    );

    // Next sweep bucket (now + 60_000) produces a new wake key if still stranded
    const woken2 = await sweepOverdueWorkflows(
      { module, appId: 'demo', workflows: store, jobs, now: () => now + 60_000, attemptTimeoutMs: 30_000, tenancy: true },
      now + 60_000,
    );
    assert.equal(woken2, 1);
    assert.notEqual(enqueued[1].key, enqueued[0].key, 'subsequent sweep bucket must salt a fresh key');
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Area 4: advance() returns suspension epoch and enforces retry back-off wakeAt on early wakes', async () => {
  const dir = makeTempDir('mistri-wave3-eng-');
  const dbPath = join(dir, 'eng.db');
  try {
    new DatabaseSync(dbPath).close();
    provisionSqliteWorkflowStore(dbPath);
    const store = openSqliteWorkflowStore(dbPath);
    const StartEvent = defineEvent('loan.started', commandShape({ id: number() }));
    const wf = capturedWorkflows(
      defineWorkflows({
        backoff_wf: defineWorkflow({
          version: 1,
          runAs: 'worker',
          start: { event: StartEvent, key: (p) => String(p.id) },
          async run(w) {
            return w.call('hit', 'ext', { path: '/go' }, { retry: { attempts: 3, backoff: '10 seconds', max: '10 seconds' } });
          },
        }),
      }),
    )[0]!;
    const clock = { now: 1_000_000 };
    const started = await store.start({ workflow: 'backoff_wf', version: 1, key: '1', eventId: 'e1', startJson: '{"id":1}' }, clock.now);
    assert.ok(started);
    let calls = 0;
    const runOnce = () =>
      advance(
        {
          store: store as WorkflowStore,
          workflow: wf,
          now: () => clock.now,
          random: () => 0.5,
          runCommand: async () => null,
          call: async () => {
            calls++;
            throw new Error('transient');
          },
        },
        started.id,
      );

    const r1 = await runOnce();
    assert.equal(r1.status, 'waiting');
    assert.equal(calls, 1);
    assert.ok(typeof r1.epoch === 'number' && r1.epoch > 0);
    assert.ok(r1.wakeAt !== null && r1.wakeAt > clock.now);

    // Wake early (before wakeAt): must NOT re-call the external endpoint and must yield a strictly newer epoch
    clock.now += 1000;
    const r2 = await runOnce();
    assert.equal(r2.status, 'waiting');
    assert.equal(calls, 1, 'early wake during retry back-off must suspend without re-running step');
    assert.ok(r2.epoch > r1.epoch, 're-suspension must advance epoch so timer wakeKey never collides');
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ============================================================================
 * Area 5: Integrations (H22 pre-body signed check & M16 channel CAS + email timeout)
 * ========================================================================== */

test('Area 5: integrationEndpoints.signed rejects unsigned or stale large multipart callbacks before buffering body', async () => {
  const dir = makeTempDir('mistri-wave3-int-');
  const dbPath = join(dir, 'int.db');
  let server: ReturnType<typeof createServer> | undefined;
  try {
    new DatabaseSync(dbPath).close();
    provisionSqliteIntegrations(dbPath);
    const store = await openIntegrationStore({ sqlite: dbPath });
    let verifyCalled = 0;
    const docs = defineIntegration({
      name: 'docs',
      secrets: ['webhookSecret'],
      client: () => ({}),
      actions: {},
      webhooks: {
        signing: 'webhookSecret',
        verify() {
          verifyCalled++;
          return null;
        },
        events: { received: { type: 'doc.received', payload: shape({ ref: text() }) } },
      },
    });
    const app = parseAppConfig(
      {
        id: 'lab',
        name: 'Lab',
        sources: { lab: { connection: 'db' } },
        resources: {
          scan: {
            physical: 'scans',
            access: 'write',
            file: { content: 'data', name: 'file_name', type: 'content_type', size: 'byte_size', maxBytes: 512 * 1024 },
          },
        },
        auth: { roles: { integration: { read: true, service: true } } },
        views: { scans: { kind: 'list', from: 'scan' } },
        home: 'scans',
      },
      'wave3 signed',
    );
    const principals = new Map([['sender', ['integration'] as readonly string[]]]);
    const declared = captureIntegrations(
      { use: [docs], webhooks: { docs: { runAs: 'sender', events: { received: 'intake' } } } },
      principals,
      (msg) => {
        throw new Error(msg);
      },
    );
    const now = Date.parse('2026-11-18T12:00:00Z');
    const runtime = createIntegrationRuntime({ appId: 'lab', declared, store, now: () => now });
    await saveIntegrationSettings(runtime, '', 'owner', {
      integration: 'docs',
      secrets: { webhookSecret: 'docs-secret-0123456789abcdef0123456789' },
    });
    const endpoints = integrationEndpoints(runtime, { intake: { version: 1 } }, app);
    assert.equal(typeof endpoints[0]?.signed, 'function');
    assert.equal(endpoints[0].signed!({ 'content-type': 'multipart/form-data; boundary=abc' }, now), false);
    assert.equal(endpoints[0].signed!({ 'x-docs-signature': `t=${Math.floor((now - 600_000) / 1000)},v1=${'a'.repeat(64)}` }, now), false);
    assert.equal(endpoints[0].signed!({ 'x-docs-signature': `t=${Math.floor(now / 1000)},v1=${'a'.repeat(64)}` }, now), true);

    const host = createInboundHost({
      endpoints,
      appId: 'lab',
      principals,
      bind: async () => {
        throw new Error('should not bind');
      },
      deliveries: store,
      now: () => now,
      warn: () => {},
    });
    server = createServer((req, res) => {
      void host.handle(req, res, new URL(req.url!, 'http://127.0.0.1'));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/inbound/docs`;
    // Unsigned >256 KiB multipart request must be rejected pre-body with 401 and never invoke verify()
    const bigUnsigned = Buffer.concat([
      Buffer.from('------b\r\nContent-Disposition: form-data; name="f"; filename="a.bin"\r\n\r\n'),
      Buffer.alloc(300 * 1024, 0x41),
      Buffer.from('\r\n------b--\r\n'),
    ]);
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=----b' },
      body: new Uint8Array(bigUnsigned),
    });
    assert.equal(resp.status, 401);
    assert.equal(verifyCalled, 0, 'unsigned large multipart request must be rejected before verify()');
    await store.close();
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Area 5: channel CAS prevents stale/failing workers from reverting sent or withdrawn rows, and emailChannelSender bounds hanging sends', async () => {
  const dir = makeTempDir('mistri-wave3-cas-');
  const dbPath = join(dir, 'cas.db');
  try {
    new DatabaseSync(dbPath).close();
    provisionSqliteIntegrations(dbPath);
    const store = await openIntegrationStore({ sqlite: dbPath });
    const now = 5_000_000;

    // 1. Channel CAS: while worker A is sending, message is withdrawn -> worker A failure must NOT revert state to held
    let releaseSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let failSend!: (err: Error) => void;
    const sendPromise = new Promise<{ id: string }>((_, reject) => {
      failSend = reject;
    });
    const sms = defineIntegration({
      name: 'sms-mock',
      secrets: ['apiKey'],
      client: () => ({}),
      actions: {},
      channel: {
        name: 'sms',
        send: async () => {
          releaseSend();
          return sendPromise;
        },
      },
    });
    const declared = captureIntegrations({ use: [sms] }, new Map(), (msg) => {
      throw new Error(msg);
    });
    const runtime = createIntegrationRuntime({ appId: 'desk', declared, store, now: () => now });
    await saveIntegrationSettings(runtime, '', 'owner', {
      integration: 'sms-mock',
      secrets: { apiKey: 'sk-test-0123456789abcdef0123456789' },
    });
    await store.putMessage({
      app: 'desk',
      key: 'msg-1',
      tenant: '',
      channel: 'sms',
      recipient: '+15550001111',
      text: 'Hello',
      state: 'held',
      reason: QUEUED,
      providerId: null,
      dueAt: now - 1000,
      consent: true,
      reference: 'ref-1',
      attempts: 0,
      at: now - 1000,
    });

    const sender = channelSender(runtime, 'sms');
    const workerRun = sender.sendDue();
    await sendStarted;
    // Withdraw the held message while worker is in flight
    const withdrawn = await store.withdrawHeld('desk', '', 'sms', 'ref-1', now + 500);
    assert.equal(withdrawn, 1);
    // Now worker's provider call fails -> catch block tries to reschedule to held, CAS must block it!
    failSend(new Error('network blip'));
    await workerRun;
    const afterSms = await store.message('desk', 'msg-1');
    assert.equal(afterSms?.state, 'suppressed', 'stale failing worker must not revert withdrawn row back to held');
    assert.equal(afterSms?.reason, 'withdrawn');

    // 2. emailChannelSender bounded timeout: hanging transport.send times out quickly instead of hanging forever
    await store.putMessage({
      app: 'desk',
      key: 'email-1',
      tenant: '',
      channel: 'email',
      recipient: 'ada@example.test',
      text: 'Subject\nBody',
      state: 'held',
      reason: QUEUED,
      providerId: null,
      dueAt: now - 1000,
      consent: true,
      actorKind: 'account',
      attempts: 0,
      at: now - 1000,
    });
    const emailSender = emailChannelSender({
      appId: 'desk',
      store,
      transport: {
        name: 'hanging',
        send: () => new Promise<void>(() => {}),
      },
      unsubscribe: () => 'https://example.test/unsub',
      now: () => now,
      sendTimeoutMs: 50,
    });
    const t0 = Date.now();
    await emailSender.sendDue();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `email sendDue should time out quickly, took ${elapsed}ms`);
    const afterEmail = await store.message('desk', 'email-1');
    assert.equal(afterEmail?.state, 'held');
    assert.equal(afterEmail?.attempts, 1);
    assert.equal(afterEmail?.dueAt, now + 60_000);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
