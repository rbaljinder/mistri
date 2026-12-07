import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { defineService, startService } from '@mistriwork/mistri/testing';
import {
  createAgentRetriever,
  createDurableAgentWorkflow,
  defineAgent,
  defineAgentEval,
  defineTool,
  resumeAgentTurn,
  runAgentEval,
  runAgentTurn,
  type AgentTurnCheckpoint,
} from '../packages/mistri/src/server/agents.js';
import type { AssistantModel } from '../packages/mistri/src/server/assistant/assistantModel.js';
import { createShardRouter } from '../packages/engine/src/shared/sharding.js';
import { createShardedAdapter } from '../packages/engine/src/adapters/shardedAdapter.js';
import { scatterBreakdown, scatterQuery } from '../packages/engine/src/adapters/shardedScatter.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { createFlagSnapshotCache } from '../packages/mistri/src/server/flags/flagSnapshotCache.js';
import { inAudience } from '../packages/mistri/src/server/flags/audience.js';
import { normalizeFlagCatalog, type FlagEvaluation } from '../packages/mistri/src/shared/appFlags.js';
import { createCommandFlags, executeWithCommandFlags } from '../packages/mistri/src/server/commands/commandFlags.js';
import { createOpenFeatureProvider } from '../packages/mistri/src/server/openfeature.js';
import { analyticsTotals } from '../packages/mistri/src/server/analytics/report.js';
import { openAnalyticsHost } from '../packages/mistri/src/server/analytics/host.js';
import { openAnalyticsStore, provisionAnalyticsStore } from '../packages/mistri/src/server/analytics/store.js';
import { openWebhook } from '../packages/mistri/src/server/webhooks.js';
import { SqliteFtsIndex } from '../packages/search-sqlite/src/sqliteFts.js';
import { parseTestApp } from './support/commandCatalog.js';
import { scratch } from './support/storeLayouts.js';

function emitStreamText(callbacks: ((delta: string) => void) | { onText?: (delta: string) => void }, text: string): void {
  if (typeof callbacks === 'function') callbacks(text);
  else callbacks.onText?.(text);
}

function scriptedModel(
  replies: Array<{
    text?: string;
    toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
    usage?: { input: number; output: number };
  }>,
): AssistantModel {
  let idx = 0;
  return {
    async stream(_req, callbacks) {
      const next = replies[Math.min(idx++, replies.length - 1)]!;
      const content: Array<Record<string, unknown>> = [];
      if (next.text) {
        emitStreamText(callbacks, next.text);
        content.push({ type: 'text', text: next.text });
      }
      for (const call of next.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
      }
      return {
        content: content as never,
        stopReason: next.toolCalls?.length ? 'tool_use' : 'end_turn',
        usage: {
          input: next.usage?.input ?? 100,
          output: next.usage?.output ?? 50,
          cacheRead: 0,
          cacheWrite: 0,
        },
      };
    },
  };
}

test('D1: onStepCheckpoint + resumeAgentTurn resumes cleanly without re-executing committed tools', async () => {
  let toolExecutions = 0;
  const agent = defineAgent({
    id: 'resumable',
    instructions: 'Check status then summarize.',
    tools: [
      defineTool({
        name: 'fetch_status',
        description: 'Fetch current status',
        async run() {
          toolExecutions += 1;
          return { summary: 'status=healthy', data: { healthy: true } };
        },
      }),
    ],
  });

  const checkpoints: AgentTurnCheckpoint[] = [];
  const step1Model = scriptedModel([{ toolCalls: [{ id: 'tc1', name: 'fetch_status', input: {} }] }, { text: 'All systems healthy.' }]);

  const first = await runAgentTurn(agent, 'Check health', {
    model: step1Model,
    principal: { accountId: 'acct-1', roles: ['operator'] },
    onStepCheckpoint(cp) {
      checkpoints.push(JSON.parse(JSON.stringify(cp)) as AgentTurnCheckpoint);
    },
  });

  assert.equal(first.text, 'All systems healthy.');
  assert.equal(toolExecutions, 1);
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0]!.modelSteps, 1);

  // Resume from the JSON-serialized step-1 checkpoint on a fresh model — tool must NOT re-execute.
  const resumed = await resumeAgentTurn(
    agent,
    checkpoints[0]!,
    {},
    {
      model: scriptedModel([{ text: 'Resumed answer: healthy.' }]),
      principal: { accountId: 'acct-1', roles: ['operator'] },
    },
  );
  assert.equal(resumed.text, 'Resumed answer: healthy.');
  assert.equal(toolExecutions, 1, 'committed tool call was not re-executed on resume');
  assert.equal(resumed.steps.length, 1);
});

test('D1: USD budget ceiling stops agent turn with budget_exceeded and stepGranular durable workflow checkpoints', async () => {
  const agent = defineAgent({
    id: 'budgeted',
    instructions: 'Run tools.',
    tools: [
      defineTool({
        name: 'ping',
        description: 'Ping',
        async run() {
          return { summary: 'pong' };
        },
      }),
    ],
  });

  const turn = await runAgentTurn(agent, 'Loop', {
    model: scriptedModel([
      { toolCalls: [{ id: 'c1', name: 'ping', input: {} }], usage: { input: 500_000, output: 100_000 } },
      { text: 'Should never reach step 2' },
    ]),
    principal: { accountId: 'acct-1', roles: ['operator'] },
    budget: { maxCostUsd: 1.0, inputCostPerMillion: 3, outputCostPerMillion: 15 },
  });
  assert.equal(turn.stopReason, 'budget_exceeded');
  assert.equal(turn.modelSteps, 1);

  const recordedSteps: string[] = [];
  const workflow = createDurableAgentWorkflow(agent, {
    model: scriptedModel([{ toolCalls: [{ id: 'c1', name: 'ping', input: {} }] }, { text: 'Done cleanly.' }]),
    principal: { accountId: 'acct-1', roles: ['operator'] },
    stepGranular: true,
  });
  const wfResult = await workflow.execute(
    {
      async run(name, fn) {
        recordedSteps.push(name);
        return fn();
      },
    },
    { prompt: 'Ping once' },
  );
  assert.equal(wfResult.turn.text, 'Done cleanly.');
  assert.ok(recordedSteps.includes('agent:budgeted:turn'));
  assert.ok(recordedSteps.includes('agent:budgeted:step:1'));
  assert.ok(wfResult.lastCheckpoint);
});

test('D1: createAgentRetriever merges lexical search + pgvector hits with tenant scope and eval pass@k + concurrency + cost', async () => {
  const db = new DatabaseSync(':memory:');
  const fts = new SqliteFtsIndex(db, 'test');
  await fts.ensureCollection('test_docs', ['title']);
  await fts.upsert('test_docs', { id: 'doc-1', title: 'Billing SLA policy', mistri_tenant: 't1' });
  await fts.upsert('test_docs', { id: 'doc-2', title: 'Billing SLA policy', mistri_tenant: 't2' });

  const retriever = createAgentRetriever({
    search: fts,
    defaultCollection: 'test_docs',
    defaultFields: ['title'],
    embed: async () => [0.25, 0.75],
    pgvector: {
      async searchVector(opts) {
        assert.equal(opts.tenantId, 't1');
        return [{ id: 'vec-9', title: 'Vector Match', text: 'Semantic match', score: 0.92 }];
      },
    },
  });

  const hits = await retriever.retrieve('billing SLA', {
    principal: { accountId: 'u1', roles: ['operator'], tenantId: 't1' },
    limit: 5,
  });
  assert.deepEqual(hits.map((h) => h.id).sort(), ['doc-1', 'vec-9']);
  assert.ok(retriever.formatContext(hits).includes('doc-1'));
  db.close();

  // Eval pass@k, concurrency, and maxCostUsd
  const agent = defineAgent({ id: 'eval-a', instructions: 'Answer.' });
  const suite = defineAgentEval({
    name: 'wave-d-eval',
    agent,
    defaultPrincipal: { accountId: 'u1', roles: ['operator'] },
    cases: [
      { name: 'flaky-case', prompt: 'hi', expect: { answerMatches: 'OK', maxCostUsd: 0.05 } },
      { name: 'expensive-case', prompt: 'hi', expect: { answerMatches: 'OK', maxCostUsd: 0.0001 } },
    ],
  });
  let maxActive = 0;
  let active = 0;
  const report = await runAgentEval(suite, {
    trials: 3,
    passK: 2,
    concurrency: 2,
    model(tc, trial = 0) {
      return {
        async stream(_req, cb) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 10));
          active -= 1;
          const text = tc.name === 'flaky-case' && trial === 0 ? 'NOPE' : 'OK';
          emitStreamText(cb, text);
          return {
            content: [{ type: 'text', text }] as never,
            stopReason: 'end_turn',
            usage: { input: tc.name === 'expensive-case' ? 100_000 : 100, output: 50, cacheRead: 0, cacheWrite: 0 },
          };
        },
      };
    },
  });
  assert.equal(maxActive, 2, 'ran cases concurrently');
  const flaky = report.cases.find((c) => c.name === 'flaky-case')!;
  assert.equal(flaky.trials, 3);
  assert.equal(flaky.passedTrials, 2);
  assert.equal(flaky.passAtK, 1);
  const expensive = report.cases.find((c) => c.name === 'expensive-case')!;
  assert.equal(expensive.passed, false);
  assert.ok(expensive.failures.some((f) => f.includes('maxCostUsd')));
});

test('D3: ShardedAdapter removes directory lookup on delete, aggregates poolStats/saturation, and scatter honors nulls:last + lanes + BigInt sums', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave-d-'));
  const p1 = join(dir, 's1.sqlite');
  const p2 = join(dir, 's2.sqlite');
  for (const [file, rows] of [
    [
      p1,
      [
        ['1', 'open', 10, '9007199254740993'],
        ['2', 'open', null, '1'],
      ],
    ],
    [
      p2,
      [
        ['3', 'open', 30, '9007199254740993'],
        ['4', 'open', 20, '2'],
      ],
    ],
  ] as const) {
    const seed = new DatabaseSync(file);
    seed.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, lane TEXT, score INTEGER, big_amount TEXT)`);
    const ins = seed.prepare(`INSERT INTO items (id, lane, score, big_amount) VALUES (?, ?, ?, ?)`);
    for (const [id, lane, score, bigAmount] of rows) ins.run(id, lane, score, bigAmount);
    seed.close();
  }
  const s1 = new SqliteAdapter(p1, 's1');
  const s2 = new SqliteAdapter(p2, 's2');
  t.after(async () => {
    await Promise.all([s1.close(), s2.close()]);
    rmSync(dir, { recursive: true, force: true });
  });

  // Test scatterQuery with nulls: 'last' in DESC order and lanes re-limiting
  const scattered = await scatterQuery(
    [
      { shardId: 's1', adapter: s1 },
      { shardId: 's2', adapter: s2 },
    ],
    {
      table: 'items',
      orderBy: [{ column: 'score', direction: 'desc', nulls: 'last' }],
      limit: 10,
      offset: 0,
    },
  );
  assert.deepEqual(
    scattered.rows.map((r) => r.score),
    [30, 20, 10, null],
  );

  const laned = await scatterQuery(
    [
      { shardId: 's1', adapter: s1 },
      { shardId: 's2', adapter: s2 },
    ],
    {
      table: 'items',
      orderBy: [{ column: 'score', direction: 'desc', nulls: 'last' }],
      lanes: { by: 'lane', limit: 2 },
      limit: 10,
      offset: 0,
    },
  );
  assert.equal(laned.rows.length, 2, 're-limited lane rows across shards');
  assert.deepEqual(
    laned.rows.map((r) => r.score),
    [30, 20],
  );

  // Test scatterBreakdown exact BigInt sum
  const bd = await scatterBreakdown(
    [
      {
        shardId: 's1',
        adapter: {
          ...s1,
          async runBreakdown() {
            return {
              columns: ['lane', '__mistri_m_0'],
              resolved: [
                { name: 'lane', kind: 'key', type: 'text' },
                { name: '__mistri_m_0', kind: 'measure', fn: 'sum', type: 'numeric' },
              ],
              rows: [{ lane: 'open', __mistri_m_0: '9007199254740993' }],
              ms: 1,
              sql: { text: '', params: [] },
            };
          },
        } as never,
      },
      {
        shardId: 's2',
        adapter: {
          ...s2,
          async runBreakdown() {
            return {
              columns: ['lane', '__mistri_m_0'],
              resolved: [
                { name: 'lane', kind: 'key', type: 'text' },
                { name: '__mistri_m_0', kind: 'measure', fn: 'sum', type: 'numeric' },
              ],
              rows: [{ lane: 'open', __mistri_m_0: '9007199254740993' }],
              ms: 1,
              sql: { text: '', params: [] },
            };
          },
        } as never,
      },
    ],
    {
      base: 'items',
      by: [{ path: 'lane' }],
      measures: [{ fn: 'sum', path: 'big_amount', alias: 'total' }],
      limit: 10,
    },
  );
  assert.equal(bd.rows[0]!.total, '18014398509481986');

  // Test ShardedAdapter removeLookup, poolStats, readPoolSaturated, and setRouter
  const lookups = new Map<string, { shardId: string; vbucket: number }>([['1', { shardId: 's1', vbucket: 0 }]]);
  const removedLookups: string[] = [];
  const router1 = createShardRouter({
    strategy: 'hash',
    buckets: 4,
    shards: [
      { id: 's1', buckets: [[0, 1]] },
      { id: 's2', buckets: [[2, 3]] },
    ],
  });
  const sharded = createShardedAdapter({
    router: router1,
    placements: { items: { kind: 'sharded', group: 'default', key: 'lane', id: 'directory', scatter: 'allow' } },
    lookup: {
      async getLookup(_res, key) {
        return lookups.get(key);
      },
      async removeLookup(_res, key) {
        removedLookups.push(key);
        return lookups.delete(key);
      },
    },
    async openShard(shardId) {
      const base = shardId === 's1' ? s1 : s2;
      return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        poolStats: () => [
          {
            role: 'read',
            pool: shardId,
            inUse: 1,
            queued: 0,
            checkouts: 5,
            waitMs: { p50: 0, p95: 0, max: 0 },
            holdMs: { p50: 0, p95: 0, max: 0 },
          },
        ],
        readPoolSaturated: () => shardId === 's2',
      });
    },
  });
  await sharded.forShard('s1');
  assert.equal(sharded.poolStats!().length, 1);
  assert.equal(sharded.readPoolSaturated!(), false);
  await sharded.forShard('s2');
  assert.equal(sharded.readPoolSaturated!(), true);
  await sharded.remove!({ table: 'items', key: { id: '1' } });
  assert.deepEqual(removedLookups, ['1']);
  const router2 = createShardRouter({ strategy: 'hash', buckets: 4, shards: [{ id: 's1', buckets: [[0, 3]] }] });
  sharded.setRouter(router2);
  assert.deepEqual(sharded.router.allShards(), ['s1']);
});

test('D4: standalone L1 flag cache, region/locale audiences, OpenFeature variant/fallback, grouped analyticsTotals & 4xx poison-pill recovery', async (t) => {
  // 1. Standalone L1 flag cache without Valkey
  const cache = createFlagSnapshotCache({ cache: () => undefined, localL1TtlMs: 30_000 });
  t.after(() => cache.close());
  let loads = 0;
  const scope = { appId: 'app', environment: 'prod', tenantId: null } as const;
  const load = async () => {
    loads += 1;
    return { global: { appId: 'app', environment: 'prod', tenantId: null, revision: loads, overrides: {} }, tenant: null };
  };
  await cache.read(scope, load);
  await cache.read(scope, load);
  assert.equal(loads, 1, 'second read hit standalone L1');
  cache.invalidate(scope);
  await cache.read(scope, load);
  assert.equal(loads, 2, 'invalidate evicted standalone L1');

  // 2. Audience region & locale attributes
  const catalog = normalizeFlagCatalog({
    flags: { checkout: { type: 'string', default: 'a', variants: ['a', 'b'], owner: 'team' } },
    roles: ['staff'],
    audiences: {
      eu_fr: { attributes: { region: ['eu-west'], locale: ['fr-fr'] } },
    },
  });
  assert.equal(
    inAudience('eu_fr', catalog.audiences.eu_fr!, {
      appId: 'app',
      environment: 'prod',
      tenantId: null,
      context: { attributes: { region: 'eu-west', locale: 'fr-fr' } },
    }),
    true,
  );
  assert.equal(
    inAudience('eu_fr', catalog.audiences.eu_fr!, {
      appId: 'app',
      environment: 'prod',
      tenantId: null,
      context: { attributes: { region: 'us-east', locale: 'fr-fr' } },
    }),
    false,
  );

  // 3. OpenFeature variant propagation + fallback resolver outside command attempt
  const reader = createCommandFlags(catalog, {
    evaluate: (): FlagEvaluation => ({ value: 'b', reason: 'experiment', revision: 1, diagnostics: [], variant: 1 }),
  });
  const provider = createOpenFeatureProvider({
    resolveOutsideCommand: (key) =>
      key === 'checkout' ? { status: 'ok', type: 'string', value: 'b', reason: 'target', variant: 'v-outside' } : { status: 'unknown' },
  });
  await executeWithCommandFlags(reader, undefined, async () => {
    const res = await provider.resolveStringEvaluation('checkout', 'a');
    assert.deepEqual(res, { value: 'b', reason: 'SPLIT', variant: '1' });
  });
  const outside = await provider.resolveStringEvaluation('checkout', 'a');
  assert.deepEqual(outside, { value: 'b', reason: 'TARGETING_MATCH', variant: 'v-outside' });

  // 4. Grouped analyticsTotals + 4xx poison-pill recovery
  const where = await scratch('sqlite', 'wave-d-analytics');
  t.after(() => where.drop());
  const app = parseTestApp(
    {
      name: 'Shop',
      auth: { roles: { operator: { read: true } } },
      resources: { item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      nav: ['items'],
      analytics: { collect: ['views'] },
    },
    'wave-d-analytics',
  );
  await provisionAnalyticsStore({ url: where.url, binding: { appId: app.id, deploymentId: 'd1' } });
  const store = await openAnalyticsStore({ url: where.url, binding: { appId: app.id, deploymentId: 'd1' } });
  const now = Date.now();
  await store.append([
    {
      occurredAt: now - 1000,
      environment: 'prod',
      tenantId: null,
      kind: 'view',
      name: 'items',
      step: null,
      unitKind: 'visitor',
      unitId: 'v1',
      fields: {},
    },
    {
      occurredAt: now - 500,
      environment: 'prod',
      tenantId: null,
      kind: 'view',
      name: 'items',
      step: null,
      unitKind: 'visitor',
      unitId: 'v2',
      fields: {},
    },
  ]);
  const totals = await analyticsTotals(store, { fromMs: now - 5000, toMs: now + 5000 }, [
    { kind: 'view', name: 'items' },
    { kind: 'view', name: 'missing' },
  ]);
  assert.equal(totals.tracked, 2);
  assert.deepEqual(totals.names, [
    { kind: 'view', name: 'items', events: 2 },
    { kind: 'view', name: 'missing', events: 0 },
  ]);
  await store.close();

  // Poison-pill 4xx test: first batch returns 400 (rejected), second batch returns 200 (accepted)
  let calls = 0;
  const rejectedInfos: Array<{ fromId: number; toId: number; count: number }> = [];
  await using receiver = await startService(
    defineService({
      name: 'poison-sink',
      state: {},
      routes: [
        {
          id: 'hook',
          match: { method: 'POST', path: '/hook' },
          reply: () => ({ status: ++calls === 1 ? 400 : 200 }),
        },
      ],
    }),
  );
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const host = await openAnalyticsHost({
    configuration: { store: where.url, deploymentId: 'd1', sinks: [{ id: 'wh', kind: 'http', connection: 'hook', batch: 2 }] },
    app: { app, pages: [] },
    environment: 'prod',
    mount: '',
    bound: { host: '127.0.0.1', port },
    sinkIntervalMs: 15,
    settleMs: 0,
    subject: async () => null,
    webhook: (name) => (name === 'hook' ? openWebhook({ kind: 'webhook', name, url: `${receiver.url}/hook` }) : undefined),
    onSinkRejected: (_sink, info) => rejectedInfos.push(info),
  });
  host.start();
  try {
    for (let i = 0; i < 60 && rejectedInfos.length === 0; i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(rejectedInfos.length, 1);
    assert.equal(rejectedInfos[0]!.count, 2);
    // Append a new valid event and confirm it is delivered cleanly instead of stalling behind the 400 batch
    await host.store.append([
      {
        occurredAt: Date.now(),
        environment: 'prod',
        tenantId: null,
        kind: 'view',
        name: 'items',
        step: null,
        unitKind: 'visitor',
        unitId: 'v3',
        fields: {},
      },
    ]);
    for (let i = 0; i < 60 && calls < 2; i++) await new Promise((r) => setTimeout(r, 15));
    assert.ok(calls >= 2, 'subsequent batch delivered after 4xx poison pill was skipped');
  } finally {
    await host.close();
  }
});

test('D5: SqliteFtsIndex searchRanked returns scores/snippets/total and pruneOrphans removes stale entries', async () => {
  const db = new DatabaseSync(':memory:');
  const fts = new SqliteFtsIndex(db, 'test');
  await fts.upsertBatch('test_kb', [
    { id: '1', title: 'Stone countertop care', body: 'Clean quartz and granite stone daily' },
    { id: '2', title: 'Stone stone stone guide', body: 'Stone countertop sealing' },
    { id: '3', title: 'Wood flooring', body: 'Oak and maple' },
  ]);

  const ranked = await fts.searchRanked('test_kb', 'stone countertop', ['title', 'body'], 10);
  assert.equal(ranked.total, 2);
  assert.equal(ranked.hits.length, 2);
  assert.ok(ranked.hits[0]!.score > 0);
  assert.ok(ranked.hits.some((h) => h.snippet?.includes('<mark>')));

  const pruned = await fts.pruneOrphans('test_kb', new Set(['1', '3']));
  assert.equal(pruned, 1);
  const after = await fts.searchRanked('test_kb', 'stone', ['title', 'body'], 10);
  assert.deepEqual(
    after.hits.map((h) => h.id),
    ['1'],
  );
  db.close();
});
