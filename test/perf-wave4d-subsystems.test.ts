/**
 * Wave 4 Track 4D regression tests: v1.6-v1.7 subsystem performance & DoS hardening
 * (SSR hydration serialization, guardrails edit distance & cycle guard, RESP framing &
 * subscriber idle teardown, SQLite single-pass sampling, realtime pass store & encrypted
 * spool scaling, sharded adapter/scatter fixes, AI usage tracker, and tenant quota coalescing).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { profileSqliteTable } from '../packages/engine/src/adapters/sqliteIntrospect.js';
import { scatterBreakdown, scatterQuery, type ShardedTarget } from '../packages/engine/src/adapters/shardedScatter.js';
import { createShardedAdapter } from '../packages/engine/src/adapters/shardedAdapter.js';
import { createShardRouter } from '../packages/engine/src/shared/sharding.js';
import { createAiUsageTracker, estimateModelCost } from '../packages/mistri/src/server/agents/aiUsage.js';
import { closeJsonSchema, computeEditDistance } from '../packages/mistri/src/server/agents/guardrails.js';
import { createEncryptedSpool, createMemoryRealtimePassStore } from '../packages/mistri/src/server/agents/realtimeTicket.js';
import { resolveTenantQuotas } from '../packages/mistri/src/server/tenant/tenantQuotas.js';
import { parseSsrHydration, serializeSsrHydration } from '../packages/mistri/src/shared/ssrHydration.js';

test('4D: serializeSsrHydration truncates O(Q) under maxBytes and escapes script tags', () => {
  const queries = Array.from({ length: 1_500 }, (_, i) => ({
    queryKey: ['ssr', 'demo', `q-${i}`],
    data: { i, html: `</script><!--${i}-->`, payload: 'x'.repeat(80) },
  }));
  const started = performance.now();
  const serialized = serializeSsrHydration('demo', 'home', queries, 4_096);
  const elapsedMs = performance.now() - started;

  assert.ok(serialized, 'expected serialized hydration payload');
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= 4_096, 'serialized payload must obey maxBytes');
  assert.ok(!serialized.includes('</script>'), 'script close tags must be escaped');
  assert.ok(elapsedMs < 250, `expected linear serialization (<250ms), took ${elapsedMs.toFixed(1)}ms`);

  const parsed = parseSsrHydration(serialized, 'demo');
  assert.ok(parsed);
  assert.equal(parsed.appId, 'demo');
  assert.ok(parsed.queries.length > 0 && parsed.queries.length < 1_500);
});

test('4D: guardrails closeJsonSchema tolerates cyclic schemas and computeEditDistance stays bounded', () => {
  const cyclic: Record<string, unknown> = { type: 'object', properties: {} };
  (cyclic.properties as Record<string, unknown>).self = cyclic;
  const closed = closeJsonSchema(cyclic);
  assert.equal(closed.additionalProperties, false);

  assert.equal(computeEditDistance('hello world', 'hello world').distance, 0);
  assert.equal(computeEditDistance('prefix-abc-suffix', 'prefix-axc-suffix').distance, 1);

  // Two large strings exceeding MAX_DP_CELLS must finish promptly without freezing the event loop.
  const a = 'word '.repeat(2_000);
  const b = `${'word '.repeat(1_000)}changed ${'word '.repeat(999)}`;
  const started = performance.now();
  const res = computeEditDistance(a, b);
  const elapsedMs = performance.now() - started;
  assert.ok(res.distance > 0);
  assert.ok(elapsedMs < 200, `large edit distance should stay fast (<200ms), took ${elapsedMs.toFixed(1)}ms`);
});

test('4D: profileSqliteTable single-pass sampled profiling produces accurate stats', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, status TEXT, amount INTEGER)');
    const insert = db.prepare('INSERT INTO items (id, status, amount) VALUES (?, ?, ?)');
    for (let i = 1; i <= 600; i++) {
      const status = i % 10 === 0 ? null : i % 3 === 0 ? 'closed' : 'open';
      insert.run(i, status, i * 10);
    }
    const result = profileSqliteTable(
      db,
      'items',
      {
        name: 'items',
        schema: '',
        id: 'items',
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'status', type: 'TEXT', nullable: true, primaryKey: false },
          { name: 'amount', type: 'INTEGER', nullable: false, primaryKey: false },
        ],
        approxRows: 600,
        isView: false,
        indexed: [],
      },
      { scanAtMost: 100, sampleSize: 200 },
    );
    assert.equal(result.source, 'sample');
    assert.equal(result.rows, 600);
    assert.ok((result.sampled ?? 0) > 50);
    const statusCol = result.columns.find((c) => c.column === 'status');
    assert.ok(statusCol);
    assert.equal(statusCol.distinct, 2);
    assert.ok((statusCol.nullFrac ?? 0) > 0 && (statusCol.nullFrac ?? 0) < 0.3);
    assert.ok(statusCol.common && statusCol.common[0]?.value === 'open');
  } finally {
    db.close();
  }
});

test('4D: memory realtime pass store caps entries and encrypted spool scales without O(N^2) readdirSync', async () => {
  const passStore = createMemoryRealtimePassStore({ maxEntries: 32 });
  const future = Date.now() + 60_000;
  for (let i = 0; i < 64; i++) {
    assert.equal(passStore.consumeOnce(`p-${i}`, future), true);
  }
  assert.equal(passStore.consumeOnce('p-63', future), false, 'recent pass must remain rejected as replay');

  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave4d-spool-'));
  try {
    const spool = createEncryptedSpool<{ n: number }>({ dir, key: 'super-secret-wave4d-spool-key-12345' });
    const first = spool.enqueue('dup-key', { n: 1 });
    const dup = spool.enqueue('dup-key', { n: 999 });
    assert.equal(dup.id, first.id);
    assert.equal(dup.payload.n, 1);

    for (let i = 0; i < 120; i++) {
      spool.enqueue(`k-${i}`, { n: i });
    }
    const seen: number[] = [];
    const replayed = await spool.replay((entry) => {
      seen.push(entry.payload.n);
    });
    assert.equal(replayed.replayed, 121);
    assert.equal(replayed.failed, 0);
    assert.equal(seen.length, 121);
    assert.equal(spool.list().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4D: sharded scatter min-heap k-way merge and single-column breakdown grouping match exact order', async () => {
  const targets: ShardedTarget[] = Array.from({ length: 8 }, (_, s) => ({
    shardId: `s${s}`,
    adapter: {
      dialect: 'postgres',
      introspect: async () => ({ label: 's', dialect: 'postgres', tables: [], foreignKeys: [], readAt: '' }),
      query: async () => ({
        columns: ['id', 'score'],
        rows: [
          { id: `${s}-a`, score: s + 10 },
          { id: `${s}-b`, score: s + 1 },
        ],
        ms: 0,
        sql: { text: '', params: [] },
      }),
      count: async () => 2,
      runBreakdown: async () => ({
        columns: ['status', '__mistri_m_0'],
        resolved: [
          { kind: 'key', name: 'status', path: 'status', type: 'text' },
          { kind: 'measure', name: '__mistri_m_0', fn: 'count', type: 'number' },
        ],
        rows: [
          { status: 'open', __mistri_m_0: s + 1 },
          { status: 'closed', __mistri_m_0: 2 },
        ],
        ms: 0,
        sql: { text: '', params: [] },
      }),
      close: async () => undefined,
    } as never,
  }));

  const merged = await scatterQuery(targets, {
    table: 'items',
    orderBy: [{ column: 'score', direction: 'desc' }],
    offset: 2,
    limit: 4,
  });
  assert.deepEqual(
    merged.rows.map((r) => r.score),
    [15, 14, 13, 12],
  );

  const breakdown = await scatterBreakdown(targets, {
    base: 'items',
    by: [{ path: 'status' }],
    measures: [{ fn: 'count', alias: 'n' }],
    orderBy: [{ name: 'n', direction: 'desc' }],
  });
  assert.deepEqual(breakdown.rows, [
    { status: 'open', n: 36 },
    { status: 'closed', n: 16 },
  ]);
});

test('4D: shardedAdapter setRouter closes evicted shards and scopedCache does not poison rejected promises', async () => {
  const closedShards: string[] = [];
  let scopeAttempts = 0;
  const router1 = createShardRouter({
    strategy: 'hash',
    buckets: 4,
    shards: [
      { id: 's0', status: 'active', buckets: [[0, 1]] },
      { id: 's1', status: 'active', buckets: [[2, 3]] },
    ],
  });
  const router2 = createShardRouter({
    strategy: 'hash',
    buckets: 4,
    shards: [{ id: 's0', status: 'active', buckets: [[0, 3]] }],
  });
  const sharded = createShardedAdapter({
    router: router1,
    placements: { orders: { kind: 'sharded', group: 'core', key: 'org_id', scatter: 'allow' } },
    openShard: async (shardId) =>
      ({
        dialect: 'postgres',
        introspect: async () => ({
          label: shardId,
          dialect: 'postgres',
          tables: [
            {
              name: 'orders',
              schema: 'public',
              id: 'orders',
              columns: [{ name: 'org_id', type: 'text', nullable: false, primaryKey: true }],
              approxRows: 1,
              isView: false,
              indexed: [],
            },
          ],
          foreignKeys: [],
          readAt: '',
        }),
        query: async () => ({ columns: ['org_id'], rows: [], ms: 0, sql: { text: '', params: [] } }),
        count: async () => 0,
        scopeReads: async () => {
          scopeAttempts += 1;
          if (scopeAttempts === 1) throw new Error('transient scope error');
          return {
            query: async () => ({ columns: ['org_id'], rows: [{ org_id: 'o1' }], ms: 0, sql: { text: '', params: [] } }),
            count: async () => 1,
            runView: async () => ({ columns: [], resolved: [], joins: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
            countView: async () => 0,
            runBreakdown: async () => ({ columns: [], resolved: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
            countBreakdown: async () => 0,
          };
        },
        close: async () => {
          closedShards.push(shardId);
        },
      }) as never,
  });

  await sharded.forShard('s0');
  await sharded.forShard('s1');
  sharded.setRouter(router2);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(closedShards, ['s1']);
  assert.deepEqual(sharded.openedShards(), ['s0']);

  const scoped = await sharded.scopeReads!({ orders: true });
  const filter = { groups: [[{ column: 'org_id', op: '=' as const, value: 'o1' }]] };
  await assert.rejects(() => scoped.count('orders', filter), /transient scope error/);
  assert.equal(await scoped.count('orders', filter), 1);
  await sharded.close();
});

test('4D: aiUsage tracker maintains exact incremental summary with bounded records and tenantQuotas coalesces concurrent calls', async () => {
  const tracker = createAiUsageTracker({ maxEntries: 3 });
  for (let i = 0; i < 5; i++) {
    tracker.record({ provider: 'openai', model: 'gpt-4o-mini-2025', inputTokens: 100, outputTokens: 50, latencyMs: 10 });
  }
  assert.equal(tracker.records().length, 3);
  const sum = tracker.summary();
  assert.equal(sum.calls, 5);
  assert.equal(sum.inputTokens, 500);
  assert.equal(sum.outputTokens, 250);
  assert.equal(sum.totalLatencyMs, 50);
  assert.equal(estimateModelCost('gpt-4o-mini-2025', { inputTokens: 1_000_000, outputTokens: 1_000_000 }), Number((0.15 + 0.6).toFixed(6)));

  let calls = 0;
  const policy = {
    maxSeats: 5,
    resolve: async (tenantId: string) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return tenantId === 'ent' ? { maxSeats: 100 } : undefined;
    },
  };
  const [a, b, c] = await Promise.all([
    resolveTenantQuotas(policy, 'ent'),
    resolveTenantQuotas(policy, 'ent'),
    resolveTenantQuotas(policy, 'ent'),
  ]);
  assert.equal(calls, 1, 'concurrent dynamic quota resolutions must coalesce');
  assert.equal(a.maxSeats, 100);
  assert.equal(b.maxSeats, 100);
  assert.equal(c.maxSeats, 100);
});
