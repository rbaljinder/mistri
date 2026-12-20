/**
 * End-to-end verification suite for Mistri v1.20.2 (Epics 2.1–2.5):
 * - Epic 2.1: Hybrid lexical + vector search (SQLite Float32 cosine + Postgres pgvector/array + RRF + Assistant Knowledge RAG)
 * - Epic 2.2: Cron-scheduled workflows with DB-leased exactly-once firing, `w.runChild` sub-workflows, and `mistri flows dlq`
 * - Epic 2.3: Atomic App API `$batch` (commit, rollback, Idempotency-Key replay, OpenAPI client codegen) + dual-secret webhook rotation
 * - Epic 2.4: MySQL 8 / MariaDB 11 / SQL Server 2022 preferences stores, replica health probes & `mistri check --deploy` parity
 * - Epic 2.5: Multi-turn AI evals, toolOrder/maxToolCalls/DB-state assertions, cassette-cached rubric grader & CI baseline regression gates
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  cosineSimilarity,
  createEmbeddingProvider,
  decodeFloat32Vector,
  encodeFloat32Vector,
  fuseReciprocalRank,
  type SearchEmbedder,
} from '../packages/mistri/src/server/app/hybridSearch.js';
import { SqliteFtsIndex, sqliteSearch } from '../packages/search-sqlite/src/index.js';
import { PostgresTsvectorIndex, postgresSearch } from '../packages/search-postgres/src/index.js';
import { createSqliteKnowledgeStore } from '../packages/mistri/src/server/assistant/knowledgeStore.js';
import { createHybridKnowledgeStore } from '../packages/mistri/src/server/assistant/knowledgeHybridRag.js';
import { defineEvent } from '../packages/mistri/src/server/commands/businessEvents.js';
import { shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { capturedWorkflows, defineWorkflow, defineWorkflows } from '../packages/mistri/src/server/workflows/workflowModule.js';
import { advance } from '../packages/mistri/src/server/workflows/workflowEngine.js';
import { openSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStore.js';
import { provisionSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreSchema.js';
import {
  createPostgresWorkflowCronLeaseStore,
  createSqliteWorkflowCronLeaseStore,
  createSqliteWorkflowDlqStore,
  createWorkflowCronScheduler,
} from '../packages/mistri/src/server/workflows/workflowCronLease.js';
import { runFlowsCommand } from '../packages/mistri/src/server/cli/flowsCommand.js';
import {
  ApiBatchStepError,
  apiBatchOpenApiPath,
  createMemoryBatchReceiptStore,
  executeApiBatch,
  handleApiBatchHttp,
  parseApiBatchBody,
} from '../packages/mistri/src/server/api/apiBatchHttp.js';
import { renderApiClient } from '../packages/mistri/src/server/api/apiClientGen.js';
import { capturedJobModule, defineInbound, defineJobs, hmac } from '../packages/mistri/src/server/jobs/jobModule.js';
import { inboundEndpoint } from '../packages/mistri/src/server/jobs/inboundHost.js';
import { signTenantWebhookPayload, verifyTenantWebhookSignature } from '../packages/mistri/src/server/tenant/tenantWebhookRegistry.js';
import {
  detectNetworkSqlDialect,
  dialectReplicaHealthProbeSql,
  openMssqlPreferences,
  openMysqlPreferences,
  probeDialectReplicaHealth,
} from '../packages/mistri/src/adapters/preferences/dialectPreferences.js';
import { deployFindings } from '../packages/mistri/src/server/build/checkDeploy.js';
import {
  compareEvalBaseline,
  defineEvalSuite,
  renderEvalMarkdown,
  rubricCacheKey,
  runEvalCommand,
  runEvalSuite,
} from '../packages/mistri/src/server/cli/evalCommand.js';

const PG_URL = process.env.TABLEWALK_TEST_PG;

const semanticEmbedder: SearchEmbedder = async (texts) =>
  texts.map((raw) => {
    const t = raw.toLowerCase();
    // 4-dim semantic basis: [billing/invoice, outage/incident, onboarding/hr, shipping/logistics]
    const v = [
      /(invoice|billing|payment|refund|charge)/.test(t) ? 1 : 0,
      /(outage|incident|latency|crash|downtime)/.test(t) ? 1 : 0,
      /(onboard|laptop|badge|payroll|employee)/.test(t) ? 1 : 0,
      /(shipment|freight|customs|delivery|warehouse)/.test(t) ? 1 : 0,
    ];
    return v.some((x) => x > 0) ? v : [0.1, 0.1, 0.1, 0.1];
  });

test('Epic 2.1: SQLite hybrid lexical + vector RRF search, Float32 codec, tenant isolation & Assistant hybrid RAG', async () => {
  const vec = [0.5, -0.25, 0.75, 0.125];
  const roundTripped = decodeFloat32Vector(encodeFloat32Vector(vec));
  assert.equal(roundTripped.length, 4);
  assert.ok(cosineSimilarity(vec, roundTripped) > 0.99999);

  const fused = fuseReciprocalRank(
    [
      { id: 'doc-a', score: 10 },
      { id: 'doc-b', score: 5 },
    ],
    [
      { id: 'doc-b', score: 0.95 },
      { id: 'doc-c', score: 0.8 },
    ],
    { limit: 3 },
  );
  assert.equal(fused[0]!.id, 'doc-b');

  const provider = sqliteSearch([
    {
      name: 'hybrid',
      file: ':memory:',
      mode: 'hybrid',
      embeddings: createEmbeddingProvider({ provider: 'custom', embed: semanticEmbedder }),
    },
  ]);
  const index = provider.index('hybrid') as SqliteFtsIndex;
  assert.ok(index);
  await index.ensureCollection('tickets', ['title', 'body']);
  await index.upsertBatch('tickets', [
    { id: '1', title: 'Monthly statement', body: 'Customer asked about refund for card charge', mistri_tenant: 'acme' },
    { id: '2', title: 'Server slowdown', body: 'High latency observed in eu-west cluster', mistri_tenant: 'acme' },
    { id: '3', title: 'Billing refund', body: 'Cross-tenant invoice dispute', mistri_tenant: 'beta' },
  ]);

  // Purely semantic query ("invoice payment") finds doc 1 inside tenant acme without leaking beta's doc 3
  const acmeHits = await index.searchHybrid('tickets', 'invoice payment', ['title', 'body'], 5, {
    field: 'mistri_tenant',
    value: 'acme',
  });
  assert.equal(acmeHits.hits[0]?.id, '1');
  assert.ok(!acmeHits.hits.some((h) => h.id === '3'), 'cross-tenant vector leak must be impossible');

  // Auto-hybrid through standard SearchIndex.search()
  const ids = await index.search('tickets', 'downtime crash', ['title', 'body'], 5, { field: 'mistri_tenant', value: 'acme' });
  assert.equal(ids[0], '2');

  await index.remove('tickets', '2', { field: 'mistri_tenant', value: 'acme' });
  const afterRemove = await index.searchHybrid('tickets', 'downtime crash', ['title', 'body'], 5, {
    field: 'mistri_tenant',
    value: 'acme',
  });
  assert.ok(!afterRemove.hits.some((h) => h.id === '2'));
  provider.close();

  // Assistant Knowledge Hybrid RAG
  const baseKnowledge = createSqliteKnowledgeStore({ path: ':memory:' });
  const hybridKnowledge = createHybridKnowledgeStore(baseKnowledge, { embedder: semanticEmbedder });
  await hybridKnowledge.upsert(
    { appId: 'desk', tenantId: 'acme' },
    { title: 'Refund SOP', content: 'Always verify card charge before issuing a customer refund.' },
  );
  await hybridKnowledge.upsert(
    { appId: 'desk', tenantId: 'beta' },
    { title: 'Beta Billing Policy', content: 'Invoice billing rules for beta only.' },
  );
  const ragHits = await hybridKnowledge.search({ appId: 'desk', tenantId: 'acme' }, 'invoice billing', 3);
  assert.equal(ragHits.length, 1);
  assert.equal(ragHits[0]!.title, 'Refund SOP');
  await hybridKnowledge.close?.();
});

test('Epic 2.1 (live PG): Postgres hybrid search with pgvector or double precision[] fallback + tenant isolation', async (t) => {
  if (!PG_URL) {
    t.skip('TABLEWALK_TEST_PG is not set');
    return;
  }
  const schema = `v1202_search_${Date.now()}`;
  const provider = postgresSearch([
    {
      name: 'pg_hybrid',
      url: PG_URL,
      schema,
      mode: 'hybrid',
      embeddings: semanticEmbedder,
    },
  ]);
  const index = provider.index('pg_hybrid') as PostgresTsvectorIndex;
  try {
    await index.ensureCollection('articles', ['title', 'body']);
    await index.upsertBatch('articles', [
      { id: 'p1', title: 'Freight guide', body: 'Customs clearance and warehouse delivery steps', mistri_tenant: 'acme' },
      { id: 'p2', title: 'Badge setup', body: 'New employee laptop provisioning', mistri_tenant: 'acme' },
      { id: 'p3', title: 'Shipment notice', body: 'Secret shipment for beta tenant', mistri_tenant: 'beta' },
    ]);
    const res = await index.searchHybrid('articles', 'shipment', ['title', 'body'], 5, { field: 'mistri_tenant', value: 'acme' });
    assert.equal(res.hits[0]?.id, 'p1');
    assert.ok(!res.hits.some((h) => h.id === 'p3'));
  } finally {
    await provider.close();
  }
});

test('Epic 2.2: Cron workflow DB-leased exactly-once firing, w.runChild memoization & mistri flows dlq CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v1202-wf-'));
  try {
    const startEv = defineEvent('digest.tick', shape({ slot: text() }));
    const wfs = defineWorkflows({
      nightlyDigest: defineWorkflow({
        start: { event: startEv, key: (e) => e.slot },
        schedule: { cron: '*/5 * * * *', timezone: 'UTC' },
        runAs: 'scheduler',
        async run(w, input) {
          const child = await w.runChild<{ rows: number }>('run_sub', 'childDigest', { slot: input.slot });
          return { slot: input.slot, rows: child.rows };
        },
      }),
    });
    const captured = capturedWorkflows(wfs);
    assert.equal(captured[0]!.schedule?.cron, '*/5 * * * *');

    // Two concurrent replicas sharing one SQLite lease store must fire each slot exactly once
    const leasePath = join(dir, 'cron.sqlite');
    const leaseA = createSqliteWorkflowCronLeaseStore(leasePath);
    const leaseB = createSqliteWorkflowCronLeaseStore(leasePath);
    const fired: string[] = [];
    const fixedNow = Date.UTC(2026, 5, 1, 12, 10, 5);
    const schedA = createWorkflowCronScheduler({
      workflows: captured,
      leaseStore: leaseA,
      ownerId: 'replica-a',
      now: () => fixedNow,
      startWorkflow: async (f) => {
        fired.push(`A:${f.key}`);
      },
    });
    const schedB = createWorkflowCronScheduler({
      workflows: captured,
      leaseStore: leaseB,
      ownerId: 'replica-b',
      now: () => fixedNow,
      startWorkflow: async (f) => {
        fired.push(`B:${f.key}`);
      },
    });
    await Promise.all([schedA.tick(fixedNow), schedB.tick(fixedNow)]);
    assert.equal(fired.length, 1, 'Exactly one replica may claim and fire a cron slot');
    leaseA.close?.();
    leaseB.close?.();

    const pgSlots = new Set<string>();
    const pgLease = createPostgresWorkflowCronLeaseStore({
      async query(sql, values = []) {
        if (sql.startsWith('INSERT INTO')) {
          const k = `${String(values[0])}:${String(values[1])}`;
          if (pgSlots.has(k)) return { rows: [], rowCount: 0 };
          pgSlots.add(k);
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT MAX')) {
          return { rows: [{ slot_ms: null }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    });
    assert.equal(await pgLease.claimSlot('nightlyDigest', fixedNow, 'pg-1', fixedNow), true);
    assert.equal(await pgLease.claimSlot('nightlyDigest', fixedNow, 'pg-2', fixedNow), false);

    // Durable w.runChild execution and replay memoization
    const wfPath = join(dir, 'wf.sqlite');
    new DatabaseSync(wfPath).close();
    provisionSqliteWorkflowStore(wfPath);
    const wfStore = openSqliteWorkflowStore(wfPath);
    const started = await wfStore.start(
      {
        workflow: 'nightlyDigest',
        key: 'slot-1',
        version: 1,
        eventId: 'ev-1',
        startJson: JSON.stringify({ slot: 'slot-1' }),
      },
      fixedNow,
    );
    assert.ok(started);
    let childCalls = 0;
    const adv = await advance(
      {
        store: wfStore,
        workflow: captured[0]!,
        now: () => fixedNow,
        runCommand: async () => ({}),
        call: async () => ({}),
        runChild: async (req) => {
          childCalls += 1;
          assert.equal(req.workflow, 'childDigest');
          assert.equal(req.parentWorkflow, 'nightlyDigest');
          return { rows: 42 };
        },
      },
      started.id,
    );
    assert.equal(adv.status, 'completed');
    assert.equal(childCalls, 1);
    const inspected = await wfStore.inspect({ workflow: 'nightlyDigest' });
    assert.equal(inspected.find((i) => i.id === started.id)?.state, 'completed');
    await wfStore.close();

    // mistri flows dlq list | inspect | replay | purge CLI
    const dlqPath = join(dir, 'dlq.sqlite');
    const dlq = createSqliteWorkflowDlqStore(dlqPath);
    const rec = dlq.record({
      workflow: 'nightlyDigest',
      instanceId: 'wf-failed-1',
      state: 'failed',
      problem: 'step_refused',
      problemStep: 'run_sub',
      startJson: '{"slot":"slot-1"}',
      failedAt: '2026-12-20T00:00:00.000Z',
    });
    dlq.close();

    const out: string[] = [];
    assert.equal(await runFlowsCommand(['dlq', 'list', '--store', dlqPath, '--json'], (l) => out.push(l)), 0);
    assert.equal((JSON.parse(out.join('\n')) as { entries: unknown[] }).entries.length, 1);
    out.length = 0;
    assert.equal(await runFlowsCommand(['dlq', 'inspect', rec.id, '--store', dlqPath], (l) => out.push(l)), 0);
    assert.equal((JSON.parse(out.join('\n')) as { instanceId: string }).instanceId, 'wf-failed-1');
    out.length = 0;
    assert.equal(await runFlowsCommand(['dlq', 'replay', rec.id, '--store', dlqPath, '--json'], (l) => out.push(l)), 0);
    assert.equal((JSON.parse(out.join('\n')) as { replayed: { replayedCount: number } }).replayed.replayedCount, 1);
    out.length = 0;
    assert.equal(
      await runFlowsCommand(['dlq', 'purge', '--workflow', 'nightlyDigest', '--store', dlqPath, '--json'], (l) => out.push(l)),
      0,
    );
    assert.equal((JSON.parse(out.join('\n')) as { purged: number }).purged, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 2.3: Atomic App API $batch (commit, rollback, Idempotency-Key replay, OpenAPI client) & dual-secret webhook rotation', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL)');
  const receipts = createMemoryBatchReceiptStore();

  const runTx = async <T>(work: (tx: DatabaseSync) => Promise<T>): Promise<T> => {
    db.exec('BEGIN');
    try {
      const res = await work(db);
      db.exec('COMMIT');
      return res;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  // Atomic rollback on second operation failure
  const opsFail = parseApiBatchBody({
    operations: [
      { id: 'c1', op: 'create', resource: 'items', input: { id: 'a', name: 'Alpha' } },
      { id: 'c2', op: 'update', resource: 'items', target: { id: 'missing' }, input: { name: 'Nope' } },
    ],
  });
  assert.ok(Array.isArray(opsFail));
  const failRes = await executeApiBatch({
    operations: opsFail,
    inTransaction: runTx,
    executeOp: async (tx, op) => {
      if (op.op === 'create') {
        tx.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(String(op.input!.id), String(op.input!.name));
        return { status: 201, data: op.input };
      }
      throw new ApiBatchStepError(404, 'not_found', 'Record missing');
    },
  });
  assert.equal(failRes.ok, false);
  if (!failRes.ok) {
    assert.equal(failRes.failedIndex, 1);
    assert.equal(failRes.failedId, 'c2');
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 0, 'Failed batch must roll back completely');

  // Atomic commit + Idempotency-Key replay
  const opsOk = parseApiBatchBody({
    operations: [
      { id: 'c1', op: 'create', resource: 'items', input: { id: 'a', name: 'Alpha' } },
      { id: 'c2', op: 'create', resource: 'items', input: { id: 'b', name: 'Beta' } },
    ],
  });
  assert.ok(Array.isArray(opsOk));
  let execCount = 0;
  const ok1 = await executeApiBatch({
    operations: opsOk,
    idempotencyKey: 'batch-idem-1',
    receipts,
    inTransaction: runTx,
    executeOp: async (tx, op) => {
      execCount += 1;
      tx.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(String(op.input!.id), String(op.input!.name));
      return { status: 201, data: op.input };
    },
  });
  assert.equal(ok1.ok, true);
  const ok2 = await executeApiBatch({
    operations: opsOk,
    idempotencyKey: 'batch-idem-1',
    receipts,
    inTransaction: runTx,
    executeOp: async () => {
      execCount += 1;
      return { status: 201 };
    },
  });
  assert.equal(ok2.ok, true);
  if (ok2.ok) assert.equal(ok2.replayed, true);
  assert.equal(execCount, 2, 'Idempotent replay must not re-execute batch operations');
  db.close();

  // Loopback HTTP POST /$batch via handleApiBatchHttp
  const batchServer = createServer((req, res) => {
    void handleApiBatchHttp(req, res, {
      receipts,
      inTransaction: async (work) => work(null),
      executeOp: async (_tx, op) => ({ status: 201, data: { resource: op.resource, echoed: op.input } }),
    });
  });
  await new Promise<void>((resolve) => batchServer.listen(0, '127.0.0.1', resolve));
  try {
    const addr = batchServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const httpRes = await fetch(`http://127.0.0.1:${port}/api/apps/batch-app/v1/$batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'http-batch-1' },
      body: JSON.stringify({ operations: [{ id: 'h1', op: 'create', resource: 'items', input: { name: 'HTTP' } }] }),
    });
    assert.equal(httpRes.status, 200);
    const bodyJson = (await httpRes.json()) as { ok: boolean; results: Array<{ id: string }> };
    assert.equal(bodyJson.ok, true);
    assert.equal(bodyJson.results[0]?.id, 'h1');
  } finally {
    await new Promise<void>((resolve) => batchServer.close(() => resolve()));
  }

  // OpenAPI $batch client codegen
  const clientSrc = renderApiClient({
    openapi: '3.1.0',
    'x-mistri-document': 'app-api',
    info: { title: 'Batch App', version: '1' },
    servers: [{ url: '/api/apps/batch-app/v1' }],
    paths: { '/$batch': apiBatchOpenApiPath() },
  });
  assert.match(clientSrc, /batch:\s*\(/);
  assert.match(clientSrc, /\\\$batch/);

  // Dual-secret webhook key rotation (inbound defineInbound + outbound verifyTenantWebhookSignature)
  const mod = defineJobs(
    {},
    {
      principals: { hook: { roles: ['admin'] } },
      inbound: {
        stripe: defineInbound({
          verify: hmac({
            secrets: ['STRIPE_SECRET_NEW', 'STRIPE_SECRET_OLD'],
            signature: { header: 'x-sig', prefix: 'v1=' },
            timestamp: { header: 'x-ts', window: '5 minutes' },
          }),
          runAs: 'hook',
          command: 'syncPayment',
          key: (b) => String(b.id),
          input: (b) => b,
        }),
      },
    },
  );
  const capInbound = capturedJobModule(mod).inbound.get('stripe')!;
  const ep = inboundEndpoint(capInbound, { STRIPE_SECRET_NEW: 'new-key-123', STRIPE_SECRET_OLD: 'old-key-456' });
  const secrets = (await ep.secrets(''))!;
  const body = Buffer.from(JSON.stringify({ id: 'evt_1' }));
  const ts = String(Math.floor(Date.now() / 1000));
  const sigOld = `v1=${createHmac('sha256', 'old-key-456')
    .update(`${ts}.${body.toString('utf8')}`)
    .digest('hex')}`;
  const sigNew = `v1=${createHmac('sha256', 'new-key-123')
    .update(`${ts}.${body.toString('utf8')}`)
    .digest('hex')}`;
  const sigBad = `v1=${createHmac('sha256', 'wrong-key')
    .update(`${ts}.${body.toString('utf8')}`)
    .digest('hex')}`;
  assert.ok(ep.verify({ headers: { 'x-ts': ts, 'x-sig': sigOld }, body }, secrets, Date.now()));
  assert.ok(ep.verify({ headers: { 'x-ts': ts, 'x-sig': sigNew }, body }, secrets, Date.now()));
  assert.equal(ep.verify({ headers: { 'x-ts': ts, 'x-sig': sigBad }, body }, secrets, Date.now()), undefined);

  const outboundHeader = signTenantWebhookPayload('{"ok":true}', 'whsec_new', Number(ts), 'whsec_old');
  assert.equal(verifyTenantWebhookSignature('{"ok":true}', outboundHeader, ['whsec_old'], { nowSeconds: Number(ts) }), true);
  assert.equal(verifyTenantWebhookSignature('{"ok":true}', outboundHeader, ['whsec_new'], { nowSeconds: Number(ts) }), true);
  assert.equal(verifyTenantWebhookSignature('{"ok":true}', outboundHeader, ['whsec_bad'], { nowSeconds: Number(ts) }), false);
});

test('Epic 2.4: MySQL/MariaDB/MSSQL preferences parity, replica health probes & mistri check --deploy dialect readiness', async () => {
  assert.equal(detectNetworkSqlDialect('mysql://u:p@host/db'), 'mysql');
  assert.equal(detectNetworkSqlDialect('mariadb://u:p@host/db'), 'mariadb');
  assert.equal(detectNetworkSqlDialect('mssql://u:p@host/db'), 'mssql');
  assert.match(dialectReplicaHealthProbeSql('mysql'), /@@read_only/);
  assert.match(dialectReplicaHealthProbeSql('mssql'), /Updateability/);

  const health = await probeDialectReplicaHealth('mysql', async () => [{ is_replica: 1, lag_ms: 12 }]);
  assert.equal(health.healthy, true);
  assert.equal(health.isReplica, true);
  assert.equal(health.lagMs, 12);

  // Mocked MySQL & MSSQL preferences store round-trip
  const mysqlRows = new Map<string, string>();
  const mysqlStore = await openMysqlPreferences('mysql://test/db', async () => ({
    async execute(sql, params = []) {
      if (sql.startsWith('INSERT')) {
        mysqlRows.set(`${params[0]}:${params[1]}:${params[2]}:${params[3]}`, String(params[4]));
      } else if (sql.startsWith('DELETE')) {
        mysqlRows.delete(`${params[0]}:${params[1]}:${params[2]}:${params[3]}`);
      } else if (sql.startsWith('SELECT')) {
        const prefix = `${params[0]}:${params[1]}:${params[2]}:`;
        const out = [...mysqlRows.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ k: k.slice(prefix.length), v }));
        return [out, []];
      }
      return [[], []];
    },
    async end() {},
  }));
  await mysqlStore.set({ app: 'shop', subject: 'u1', scope: '' }, 'choose.region', 'us-west');
  assert.deepEqual(await mysqlStore.read({ app: 'shop', subject: 'u1', scope: '' }), { 'choose.region': 'us-west' });
  await mysqlStore.close();

  const mssqlRows = new Map<string, string>();
  const mssqlStore = await openMssqlPreferences('mssql://test/db', async () => ({
    request() {
      const inputs: Record<string, unknown> = {};
      return {
        input(name, value) {
          inputs[name] = value;
          return this;
        },
        async query(sql) {
          if (sql.startsWith('MERGE')) {
            mssqlRows.set(`${inputs.app}:${inputs.subject}:${inputs.scope}:${inputs.k}`, String(inputs.v));
          } else if (sql.startsWith('SELECT')) {
            const prefix = `${inputs.app}:${inputs.subject}:${inputs.scope}:`;
            return {
              recordset: [...mssqlRows.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ k: k.slice(prefix.length), v })),
            };
          }
          return {};
        },
      };
    },
    async close() {},
  }));
  await mssqlStore.set({ app: 'erp', subject: 'u2', scope: 't1' }, 'choose.plant', 'p-7');
  assert.deepEqual(await mssqlStore.read({ app: 'erp', subject: 'u2', scope: 't1' }), { 'choose.plant': 'p-7' });
  await mssqlStore.close();

  // mistri check --deploy recognizes mysql:// and warns when TLS is explicitly disabled
  const findingsMysqlOk = deployFindings({
    app: { id: 'shop', connection: 'main' },
    connections: [{ id: 'main', name: 'main', url: 'mysql://user:pass@db.example.com:3306/shop?ssl=true' }],
    cache: true,
    env: {},
  });
  assert.ok(!findingsMysqlOk.some((f) => f.code === 'deploy-sqlite-source'));
  assert.ok(!findingsMysqlOk.some((f) => f.code === 'deploy-dialect-tls-disabled'));

  const findingsMssqlNoTls = deployFindings({
    app: { id: 'erp', connection: 'main' },
    connections: [{ id: 'main', name: 'main', url: 'mssql://user:pass@db.example.com:1433/erp?encrypt=false' }],
    cache: true,
    env: {},
  });
  assert.ok(!findingsMssqlNoTls.some((f) => f.code === 'deploy-sqlite-source'));
  assert.ok(findingsMssqlNoTls.some((f) => f.code === 'deploy-dialect-tls-disabled'));
});

test('Epic 2.5: Multi-turn AI evals, toolOrder/DB state assertions, cached rubric judge & baseline regression gates', async () => {
  const answer = 'Refund #42 approved and ledger updated.';
  const criteria = 'Must confirm refund ID and ledger update clearly.';
  const cacheKey = rubricCacheKey('multi-turn-refund', answer, criteria);

  let judgeCalls = 0;
  const suite = defineEvalSuite({
    name: 'v1202-multi-turn-suite',
    cases: [
      {
        id: 'multi-turn-refund',
        prompt: 'Process refund #42',
        seedSql: "CREATE TABLE refunds (id INTEGER PRIMARY KEY, status TEXT); INSERT INTO refunds VALUES (42, 'pending');",
        turns: [
          { prompt: 'Look up refund #42', mustContain: ['pending'], expectedTools: ['get_refund'] },
          { prompt: 'Approve refund #42', mustContain: ['approved'], expectedTools: ['approve_refund'] },
        ],
        toolOrder: ['get_refund', 'approve_refund'],
        maxToolCalls: 2,
        rubric: {
          criteria,
          minScore: 0.8,
          cache: { [cacheKey]: { score: 0.95, reason: 'Clear confirmation with refund ID.', cached: true } },
          judge: () => {
            judgeCalls += 1;
            return { score: 0.95, reason: 'Live judge' };
          },
        },
        run: ({ db }) => {
          db!.exec("UPDATE refunds SET status = 'approved' WHERE id = 42");
          return {
            answer,
            toolsCalled: ['get_refund', 'approve_refund'],
            tokensIn: 120,
            tokensOut: 40,
            latencyMs: 25,
            costUsd: 0.001,
            turns: [
              { prompt: 'Look up refund #42', answer: 'Refund #42 is pending.', toolsCalled: ['get_refund'] },
              { prompt: 'Approve refund #42', answer, toolsCalled: ['approve_refund'] },
            ],
          };
        },
        assertState: ({ db }) => {
          const row = db.prepare('SELECT status FROM refunds WHERE id = 42').get() as { status: string };
          assert.equal(row.status, 'approved');
        },
      },
    ],
  });

  const report = await runEvalSuite(suite);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(judgeCalls, 0, 'Cached rubric grade must replay deterministically without calling live judge');
  assert.equal(report.cases[0]!.rubricScore, 0.95);

  const regPass = compareEvalBaseline(report, { passRate: 1, totalLatencyMs: 25, totalCostUsd: 0.001 });
  assert.equal(regPass.passed, true);

  const regFail = compareEvalBaseline(
    { ...report, passRate: 0.5, totalLatencyMs: 80, totalCostUsd: 0.005 },
    { passRate: 1, totalLatencyMs: 25, totalCostUsd: 0.001 },
  );
  assert.equal(regFail.passed, false);
  assert.equal(regFail.regressions.length, 3);

  const md = renderEvalMarkdown(report, regPass);
  assert.match(md, /## Mistri Eval: v1202-multi-turn-suite/);
  assert.match(md, /Baseline Regression Gate: PASSED/);

  // CLI --baseline + --fail-on-regression + --format markdown
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v1202-eval-'));
  try {
    const suiteFile = join(dir, 'suite.mjs');
    const baselineFile = join(dir, 'baseline.json');
    writeFileSync(
      suiteFile,
      `export default {
        name: 'cli-reg-suite',
        cases: [{
          id: 'c1',
          prompt: 'hi',
          run: () => ({ answer: 'ok', toolsCalled: [], tokensIn: 10, tokensOut: 10, latencyMs: 100, costUsd: 0.05 })
        }]
      };\n`,
    );
    writeFileSync(baselineFile, JSON.stringify({ passRate: 1, totalLatencyMs: 20, totalCostUsd: 0.005 }));
    let stdout = '';
    const exitCode = await runEvalCommand(
      ['run', '--suite', suiteFile, '--baseline', baselineFile, '--fail-on-regression', '--format', 'markdown'],
      { write: (s) => (stdout += s), err: () => {} },
    );
    assert.equal(exitCode, 1, '--fail-on-regression must exit non-zero on latency/cost regression');
    assert.match(stdout, /Baseline Regression Gate: FAILED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
