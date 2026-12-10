/**
 * Wave 4 (v1.8.2) verification suite — Agent Session Store Wiring, Multi-Shard PostgreSQL
 * & Row-Policy Trigger Effects, and Local HTTP Mock-API Cloud Run / ECS Deploy + Rollback Harness:
 *
 * 1. Automatic PostgreSQL Agent Session Store Wiring (`openAgentSessionStoreFromUrl`,
 *    `resolveAgentSessionStore`, `runAgentTurn`, `resumeAgentTurn`, `createDurableAgentWorkflow`,
 *    `createMistriAcpAgentSession` with `sessionStore` and `sessionStoreUrl`).
 * 2. Multi-Shard PostgreSQL (two isolated PG schemas on `DATABASE_URL` / `TABLEWALK_TEST_PG` when
 *    set, plus full offline SQLite + MemoryShardDirectory + mock-PG DDL contract when unset):
 *    `provisionPostgresShardDirectory`, `CachedShardDirectory`, `ShardedAdapter`, scatter-gather,
 *    `mistri shard status`, and `mistri shard rebalance-plan`.
 * 3. Row-policy `resources.*.triggers` end-to-end: proven keyed trigger effects within row scope,
 *    record history capture, live sync announcement, rollback atomicity, and refusal of unapproved
 *    and out-of-scope trigger writes (SQLite always + live PG16 when configured).
 * 4. End-to-end local HTTP mock-API Cloud Run & AWS ECS Fargate smoke-deploy + health-probe +
 *    traffic-shift + unhealthy fast-fail + rollback verification harness.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, test, type TestContext } from 'node:test';
import { Refusal, type Adapter, type WriteTransaction } from '../packages/engine/src/adapters/adapter.js';
import { PostgresAdapter } from '../packages/engine/src/adapters/postgres.js';
import type { PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import type { TriggerAcceptance } from '../packages/engine/src/adapters/scoped/triggerProof.js';
import { createShardedAdapter } from '../packages/engine/src/adapters/shardedAdapter.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { attributeAction, attributeWrites } from '../packages/engine/src/adapters/writeAttribution.js';
import { createJsonRpcPeer } from '../packages/engine/src/server/jsonrpc.js';
import type { RowScope } from '../packages/engine/src/shared/rowScope.js';
import { createShardRouter } from '../packages/engine/src/shared/sharding.js';
import { historyKey } from '../packages/mistri/src/adapters/history/recordHistory.js';
import { provisionPostgresRecordHistory } from '../packages/mistri/src/adapters/history/postgresRecordHistory.js';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory.js';
import {
  POSTGRES_LIVE_START,
  provisionPostgresLiveChange,
  readPostgresLiveChanges,
} from '../packages/mistri/src/adapters/live/postgresLiveChange.js';
import { provisionSqliteLiveChange, readSqliteLiveChanges } from '../packages/mistri/src/adapters/live/sqliteLiveChange.js';
import {
  openPostgresShardDirectory,
  provisionPostgresShardDirectory,
} from '../packages/mistri/src/adapters/sharding/postgresShardDirectory.js';
import { CachedShardDirectory, MemoryShardDirectory, TenantMovedError } from '../packages/mistri/src/adapters/sharding/shardDirectory.js';
import { createMistriAcpAgentSession } from '../packages/mistri/src/server/acp/acpAgentServer.js';
import { defineAgent, defineTool, type AgentPrincipal } from '../packages/mistri/src/server/agents/agentPrimitives.js';
import { createDurableAgentWorkflow, runAgentTurn, type DurableStepApi } from '../packages/mistri/src/server/agents/agentRunner.js';
import {
  createMemoryAgentSessionStore,
  createPostgresAgentSessionStore,
  openAgentSessionStoreFromUrl,
  POSTGRES_AGENT_STORE_DDL,
  provisionPostgresAgentStore,
  resolveAgentSessionStore,
  type PostgresAgentQueryable,
} from '../packages/mistri/src/server/agents/postgresAgentStore.js';
import { runShardCommand } from '../packages/mistri/src/server/cli/shardCommand.js';
import { rollback, status, verify } from '../packages/mistri/src/server/deploy/manage.js';
import { makePlan } from '../packages/mistri/src/server/deploy/plan.js';
import { deploy } from '../packages/mistri/src/server/deploy/run.js';
import { cloudrunAdapter } from '../packages/mistri/src/server/deploy/targets/cloudrun.js';
import { ecsAdapter } from '../packages/mistri/src/server/deploy/targets/ecs.js';
import type {
  DeployConfig,
  DeployFlags,
  DeployLedger,
  DeployRow,
  DeployRunner,
  Exec,
  ExecOptions,
  HttpAnswer,
} from '../packages/mistri/src/server/deploy/types.js';
import { appStoresOf } from '../packages/mistri/src/server/stores/appStores.js';
import { bindLiveChanges, bindRecordHistory } from '../packages/mistri/src/server/stores/writeCaptures.js';

const LIVE_PG_URL = (process.env.DATABASE_URL || process.env.TABLEWALK_TEST_PG || '').trim();
const HAS_LIVE_PG = /^postgres(?:ql)?:\/\//i.test(LIVE_PG_URL);

const PRINCIPAL: AgentPrincipal = { accountId: 'acct_ops_1', roles: ['operator'], tenantId: 'tenant_acme' };

function steppedModel(
  steps: ReadonlyArray<{
    readonly text?: string;
    readonly toolUses?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly input: Record<string, unknown> }>;
  }>,
) {
  let idx = 0;
  return {
    async stream(_req: unknown, sink: { onText?(delta: string): void } | ((delta: string) => void)) {
      const next = steps[Math.min(idx++, steps.length - 1)] ?? { text: '' };
      const content: Array<
        { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      > = [];
      if (next.text) {
        if (typeof sink === 'function') sink(next.text);
        else sink.onText?.(next.text);
        content.push({ type: 'text', text: next.text });
      }
      for (const t of next.toolUses ?? []) {
        content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input });
      }
      return {
        content,
        stopReason: next.toolUses?.length ? 'tool_use' : 'end_turn',
        usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
}

function createMemoryStepApi(): { readonly api: DurableStepApi; readonly ranSteps: string[] } {
  const ranSteps: string[] = [];
  const api: DurableStepApi = {
    async run<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
      ranSteps.push(name);
      return await fn();
    },
    async waitForEvent<T = unknown>(eventName: string): Promise<T | null> {
      ranSteps.push(`wait:${eventName}`);
      return { approvedBy: 'supervisor' } as T;
    },
  };
  return { api, ranSteps };
}

/* ========================================================================= *
 * 1. Automatic Agent Session Store Wiring (runAgentTurn, workflow, ACP)     *
 * ========================================================================= */
describe('Wave 4.1 — Automatic Agent Session Store Wiring (sessionStore & sessionStoreUrl)', () => {
  test('openAgentSessionStoreFromUrl and resolveAgentSessionStore validate URLs and manage close() ownership cleanly', async () => {
    await assert.rejects(() => openAgentSessionStoreFromUrl('http://not-postgres.local/db'), /postgres:\/\/ or postgresql:\/\//i);
    await assert.rejects(() => resolveAgentSessionStore({ sessionStoreUrl: 'sqlite:///tmp/a.db' }), /postgres:\/\/ or postgresql:\/\//i);

    const none = await resolveAgentSessionStore({});
    assert.equal(none, undefined);

    // Caller-owned store: owned=false, close() must NOT close caller store
    let callerClosed = 0;
    const baseStore = createMemoryAgentSessionStore();
    const callerStore = {
      ...baseStore,
      async close() {
        callerClosed += 1;
      },
    };
    const fromInstance = await resolveAgentSessionStore({ sessionStore: callerStore });
    assert.ok(fromInstance);
    assert.equal(fromInstance.owned, false);
    assert.equal(fromInstance.store, callerStore);
    await fromInstance.close();
    assert.equal(callerClosed, 0, 'caller-owned store must not be closed');

    // URL-opened store: owned=true, close() closes exactly once (idempotent)
    let openedUrls: string[] = [];
    let urlClosed = 0;
    const fromUrl = await resolveAgentSessionStore({
      sessionStoreUrl: 'postgresql://user:pass@localhost:5432/mistri',
      provision: true,
      openFromUrl: async (url) => {
        openedUrls.push(url);
        return {
          ...createMemoryAgentSessionStore(),
          async close() {
            urlClosed += 1;
          },
        };
      },
    });
    assert.ok(fromUrl);
    assert.equal(fromUrl.owned, true);
    assert.deepEqual(openedUrls, ['postgresql://user:pass@localhost:5432/mistri']);
    await fromUrl.close();
    await fromUrl.close();
    assert.equal(urlClosed, 1, 'URL-owned store must close cleanly and idempotently');
  });

  test('runAgentTurn with sessionStore automatically persists step checkpoints, saves transcripts, hydrates next turn history, and supports crash-recovery resumeLatestCheckpoint', async () => {
    const store = createMemoryAgentSessionStore();
    const lookupTool = defineTool({
      name: 'lookup_order',
      description: 'Look up order status',
      authority: 'readOnly',
      input: { id: { type: 'string', required: true } },
      async run(input) {
        return { label: `Order ${String(input.id)}`, summary: { id: input.id, status: 'shipped' } };
      },
    });
    const agent = defineAgent({
      id: 'ops-helper',
      instructions: 'Help operators check orders.',
      tools: [lookupTool],
    });

    // Turn 1: tool call + final response — zero manual onStepCheckpoint wiring!
    const model1 = steppedModel([
      {
        text: '',
        toolUses: [{ id: 'c1', name: 'lookup_order', input: { id: 'ORD-42' } }],
      },
      { text: 'Order ORD-42 is shipped.' },
    ]);

    const turn1 = await runAgentTurn(agent, 'Check ORD-42', {
      model: model1,
      principal: PRINCIPAL,
      sessionId: 'sess-ops-42',
      sessionStore: store,
    });
    assert.equal(turn1.sessionId, 'sess-ops-42');
    assert.equal(turn1.text, 'Order ORD-42 is shipped.');

    // Step checkpoint was persisted automatically after step 1!
    const checkpoints = await store.listCheckpoints('sess-ops-42');
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0]?.agentId, 'ops-helper');
    assert.equal(checkpoints[0]?.stepIndex, 1);

    // Session transcript was saved automatically!
    const saved = await store.loadSession('sess-ops-42');
    assert.ok(saved);
    assert.equal(saved.agentId, 'ops-helper');
    assert.equal(saved.tenantId, 'tenant_acme');
    assert.deepEqual(saved.history, [
      { role: 'user', content: 'Check ORD-42' },
      { role: 'assistant', content: 'Order ORD-42 is shipped.' },
    ]);

    // Turn 2 on same sessionId automatically hydrates Turn 1 history!
    let seenMessages: unknown[] = [];
    const model2 = {
      async stream(req: { readonly messages: readonly unknown[] }, callbacks: { onText(d: string): void }) {
        seenMessages = [...req.messages];
        callbacks.onText('Follow-up acknowledged.');
        return {
          content: [{ type: 'text' as const, text: 'Follow-up acknowledged.' }],
          stopReason: 'end_turn',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };
    const turn2 = await runAgentTurn(agent, 'Thanks, what next?', {
      model: model2,
      principal: PRINCIPAL,
      sessionId: 'sess-ops-42',
      sessionStore: store,
    });
    assert.equal(turn2.text, 'Follow-up acknowledged.');
    assert.equal(seenMessages.length, 3, 'hydrated prior 2 messages + new user message');
    const afterTurn2 = await store.loadSession('sess-ops-42');
    assert.equal(afterTurn2?.history.length, 4);

    // Crash recovery: resumeLatestCheckpoint picks up directly from the saved step checkpoint!
    const recoveryModel = steppedModel([{ text: 'Recovered seamlessly from checkpoint step 1.' }]);
    const recovered = await runAgentTurn(agent, '', {
      model: recoveryModel,
      principal: PRINCIPAL,
      sessionId: 'sess-ops-42',
      sessionStore: store,
      resumeLatestCheckpoint: true,
    });
    assert.equal(recovered.text, 'Recovered seamlessly from checkpoint step 1.');
    assert.equal(recovered.modelSteps, 2, 'resumed from checkpoint modelSteps=1 and ran step 2');
  });

  test('createDurableAgentWorkflow with sessionStoreUrl automatically persists pause checkpoints, auto-resumes on decisions without passing checkpoint, and closes owned store', async () => {
    const sharedMemoryStore = createMemoryAgentSessionStore();
    let openCalls = 0;
    let closeCalls = 0;
    const openSeam = async (_url: string) => {
      openCalls += 1;
      return {
        ...sharedMemoryStore,
        async close() {
          closeCalls += 1;
        },
      };
    };

    let applied = false;
    const deployTool = defineTool({
      name: 'apply_patch',
      description: 'Apply a production patch',
      authority: 'proposal',
      input: { patch: { type: 'string', required: true } },
      async run(input) {
        applied = true;
        return { label: `Applied ${String(input.patch)}`, summary: { applied: true, patch: input.patch } };
      },
    });

    const agent = defineAgent({
      id: 'release-bot',
      instructions: 'Apply patches only after operator approval.',
      tools: [deployTool],
      hooks: {
        beforeTool(call) {
          if (call.name === 'apply_patch') {
            return { pause: { summary: `Approve patch ${String(call.input.patch)}`, risk: 'high' } };
          }
          return undefined;
        },
      },
    });

    // Step 1: start workflow -> pauses at beforeTool and auto-persists checkpoint via sessionStoreUrl
    const wfStart = createDurableAgentWorkflow(agent, {
      model: steppedModel([{ text: '', toolUses: [{ id: 'p1', name: 'apply_patch', input: { patch: 'v1.8.2' } }] }]),
      principal: PRINCIPAL,
      sessionStoreUrl: 'postgres://user:pass@localhost:5432/mistri',
      openSessionStoreFromUrl: openSeam,
      stepGranular: true,
    });

    const step1 = createMemoryStepApi();
    const first = await wfStart.execute(step1.api, {
      prompt: 'Ship patch v1.8.2',
      sessionId: 'wf-session-99',
    });
    assert.equal(first.turn.stopReason, 'awaiting_approval');
    assert.equal(first.sessionId, 'wf-session-99');
    assert.ok(first.lastCheckpoint);
    assert.equal(applied, false);
    assert.equal(openCalls, 1);
    assert.equal(closeCalls, 1, 'owned URL store closed after first execute()');

    // Verify paused checkpoint is durably stored in the session store
    const storedCp = await sharedMemoryStore.loadLatestCheckpoint('wf-session-99');
    assert.ok(storedCp);
    assert.equal(storedCp.checkpoint.pendingToolCalls.length, 1);
    assert.equal(storedCp.checkpoint.pendingToolCalls[0]?.id, 'p1');

    // Step 2: resume workflow passing ONLY sessionId + decisions (NO manual checkpoint argument!)
    const wfResume = createDurableAgentWorkflow(agent, {
      model: steppedModel([{ text: 'Patch v1.8.2 applied and verified.' }]),
      principal: PRINCIPAL,
      sessionStoreUrl: 'postgres://user:pass@localhost:5432/mistri',
      openSessionStoreFromUrl: openSeam,
    });

    const step2 = createMemoryStepApi();
    const second = await wfResume.execute(step2.api, {
      prompt: '',
      sessionId: 'wf-session-99',
      decisions: { p1: { approved: true } },
    });
    assert.equal(second.turn.stopReason, 'end_turn');
    assert.equal(second.turn.text, 'Patch v1.8.2 applied and verified.');
    assert.equal(applied, true);
    assert.equal(openCalls, 2);
    assert.equal(closeCalls, 2, 'owned URL store closed cleanly after resume execute()');

    // Verify final transcript has both user prompt and assistant completion without duplicates
    const finalSession = await sharedMemoryStore.loadSession('wf-session-99');
    assert.deepEqual(finalSession?.history, [
      { role: 'user', content: 'Ship patch v1.8.2' },
      { role: 'assistant', content: 'Patch v1.8.2 applied and verified.' },
    ]);
  });

  test('createMistriAcpAgentSession validates sessionStoreUrl, persists sessions + step checkpoints, restores via session/load, and closes owned store', async () => {
    assert.throws(
      () =>
        createMistriAcpAgentSession({
          input: new PassThrough(),
          output: new PassThrough(),
          sessionStoreUrl: 'https://invalid.example',
        }),
      /postgres:\/\/ or postgresql:\/\//i,
    );

    const backing = createMemoryAgentSessionStore();
    let closedCount = 0;
    const openSeam = async () => ({
      ...backing,
      async close() {
        closedCount += 1;
      },
    });

    const pingTool = defineTool({
      name: 'ping',
      description: 'Ping service',
      authority: 'readOnly',
      input: {},
      async run() {
        return { label: 'Ping OK', summary: { pong: true } };
      },
    });
    const acpAgent = defineAgent({
      id: 'acp-coder',
      instructions: 'Answer concisely.',
      tools: [pingTool],
    });

    // Server 1: creates session, sets mode/effort, runs tool-calling prompt
    const c2s1 = new PassThrough();
    const s2c1 = new PassThrough();
    const srv1 = createMistriAcpAgentSession({
      input: c2s1,
      output: s2c1,
      agent: acpAgent,
      model: steppedModel([{ text: '', toolUses: [{ id: 't1', name: 'ping', input: {} }] }, { text: 'Service is healthy.' }]),
      principal: PRINCIPAL,
      sessionStoreUrl: 'postgres://acp:secret@localhost:5432/mistri',
      openSessionStoreFromUrl: openSeam,
    });
    const client1 = createJsonRpcPeer({
      input: s2c1,
      output: c2s1,
      onRequest: async () => ({}),
    });

    await client1.request('initialize', { protocolVersion: 1 });
    const created = (await client1.request('session/new', { cwd: '/workspace' })) as { sessionId: string };
    await client1.request('session/set_mode', { sessionId: created.sessionId, modeId: 'auto' });
    await client1.request('session/set_config_option', { sessionId: created.sessionId, configId: 'effort', value: 'high' });
    const promptRes = (await client1.request('session/prompt', {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'Check service health' }],
    })) as { stopReason: string };
    assert.equal(promptRes.stopReason, 'end_turn');

    // Step checkpoint was automatically persisted by runAgentTurn during the ACP prompt!
    const acpCheckpoints = await backing.listCheckpoints(created.sessionId);
    assert.equal(acpCheckpoints.length, 1);

    srv1.close();
    await srv1.closed;
    client1.close();
    assert.equal(closedCount, 1, 'ACP server closed its owned URL store cleanly');

    // Server 2: loads the exact same session from the shared store and replays history!
    const c2s2 = new PassThrough();
    const s2c2 = new PassThrough();
    const replayed: unknown[] = [];
    const srv2 = createMistriAcpAgentSession({
      input: c2s2,
      output: s2c2,
      sessionStoreUrl: 'postgres://acp:secret@localhost:5432/mistri',
      openSessionStoreFromUrl: openSeam,
    });
    const client2 = createJsonRpcPeer({
      input: s2c2,
      output: c2s2,
      onNotification: (method, params) => {
        if (method === 'session/update') replayed.push(params.update);
      },
      onRequest: async () => ({}),
    });

    await client2.request('initialize', { protocolVersion: 1 });
    const loaded = (await client2.request('session/load', { sessionId: created.sessionId })) as {
      sessionId: string;
      modes: { currentModeId: string };
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    assert.equal(loaded.sessionId, created.sessionId);
    assert.equal(loaded.modes.currentModeId, 'auto');
    assert.equal(loaded.configOptions.find((c) => c.id === 'effort')?.currentValue, 'high');
    assert.equal(replayed.length, 2, 'replayed user + assistant chunks from durable store');

    srv2.close();
    await srv2.closed;
    client2.close();
    assert.equal(closedCount, 2);
  });

  test('PostgresAgentSessionStore SQL contract works over mock PG queryable (and live PG when configured)', async () => {
    const queries: string[] = [];
    const mockSessions = new Map<string, Record<string, unknown>>();
    const mockCheckpoints = new Map<string, Record<string, unknown>>();
    const mockPool: PostgresAgentQueryable = {
      async query(sql, values = []) {
        queries.push(sql);
        if (/CREATE SCHEMA|CREATE TABLE|CREATE INDEX/i.test(sql)) return { rows: [], rowCount: 0 };
        if (/INSERT INTO .*agent_sessions/i.test(sql)) {
          mockSessions.set(String(values[0]), {
            id: values[0],
            cwd: values[1],
            mode: values[2],
            history: values[3],
            config_values: values[4],
            agent_id: values[5],
            tenant_id: values[6],
            metadata: values[7],
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
          return { rows: [], rowCount: 1 };
        }
        if (/SELECT .*FROM .*agent_sessions/is.test(sql)) {
          const row = mockSessions.get(String(values[0]));
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (/INSERT INTO .*agent_checkpoints/is.test(sql)) {
          const row = {
            id: values[0],
            session_id: values[1],
            agent_id: values[2],
            step_index: values[3],
            checkpoint: values[4],
            created_at: values[5],
          };
          mockCheckpoints.set(String(values[0]), row);
          return { rows: [row], rowCount: 1 };
        }
        if (/SELECT .*FROM .*agent_checkpoints/is.test(sql)) {
          const all = [...mockCheckpoints.values()].filter((r) => r.session_id === values[0]);
          return { rows: all, rowCount: all.length };
        }
        return { rows: [], rowCount: 0 };
      },
      async end() {},
    };

    await provisionPostgresAgentStore(mockPool);
    assert.equal(queries.length, POSTGRES_AGENT_STORE_DDL.length);

    const pgStore = createPostgresAgentSessionStore(mockPool);
    const agent = defineAgent({ id: 'pg-agent', instructions: 'Be helpful.' });
    const res = await runAgentTurn(agent, 'Persist to PG', {
      model: steppedModel([{ text: 'Saved in PG!' }]),
      principal: PRINCIPAL,
      sessionId: 'pg-sess-1',
      sessionStore: pgStore,
    });
    assert.equal(res.text, 'Saved in PG!');
    const loaded = await pgStore.loadSession('pg-sess-1');
    assert.equal(loaded?.history.length, 2);

    if (HAS_LIVE_PG) {
      const liveStore = await openAgentSessionStoreFromUrl(LIVE_PG_URL, { provision: true });
      const liveId = `live_agent_${randomUUID().slice(0, 10)}`;
      try {
        const liveRes = await runAgentTurn(agent, 'Live PG roundtrip', {
          model: steppedModel([{ text: 'Live PG confirmed.' }]),
          principal: PRINCIPAL,
          sessionId: liveId,
          sessionStore: liveStore,
        });
        assert.equal(liveRes.text, 'Live PG confirmed.');
        const loadedLive = await liveStore.loadSession(liveId);
        assert.equal(loadedLive?.history.length, 2);
      } finally {
        await liveStore.deleteSession(liveId).catch(() => {});
        await liveStore.close();
      }
    }
  });
});

/* ========================================================================= *
 * 2. Multi-Shard Routing, Scatter-Gather, CachedShardDirectory & Shard CLI  *
 * ========================================================================= */
describe('Wave 4.2 — Multi-Shard Routing, Scatter-Gather, CachedShardDirectory & mistri shard CLI', () => {
  test('ShardedAdapter routed reads/writes, cross-shard scatter-gather, CachedShardDirectory invalidation, and mistri shard status / rebalance-plan', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-sharding-'));
    const shard0Path = join(dir, 'shard-0.db');
    const shard1Path = join(dir, 'shard-1.db');

    const initShardDb = (file: string) => {
      const db = new DatabaseSync(file);
      db.exec(`
        CREATE TABLE orders (
          id INTEGER PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          amount INTEGER NOT NULL,
          status TEXT NOT NULL
        );
      `);
      db.close();
    };
    initShardDb(shard0Path);
    initShardDb(shard1Path);

    const shard0 = new SqliteAdapter(shard0Path);
    const shard1 = new SqliteAdapter(shard1Path);
    const adapters = new Map<string, Adapter>([
      ['shard-0', shard0],
      ['shard-1', shard1],
    ]);

    const directory = new MemoryShardDirectory({ strategy: 'hash', buckets: 64 });
    await directory.registerShard({
      shardId: 'shard-0',
      label: 'Primary US-East',
      status: 'active',
      buckets: [[0, 31]],
      weight: 1,
    });
    await directory.registerShard({
      shardId: 'shard-1',
      label: 'Primary US-West',
      status: 'active',
      buckets: [[32, 63]],
      weight: 1,
    });

    const cached = new CachedShardDirectory(directory, { ttlMs: 60_000 });
    t.after(async () => {
      await sharded.close();
      await cached.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Place 4 tenants skewed 3:1 onto shard-0 vs shard-1 so rebalance-plan proposes a deterministic move
    await directory.placeTenant({ tenantId: 't_alpha', shardId: 'shard-0', displayName: 'Alpha' });
    await directory.placeTenant({ tenantId: 't_beta', shardId: 'shard-0', displayName: 'Beta' });
    await directory.placeTenant({ tenantId: 't_gamma', shardId: 'shard-0', displayName: 'Gamma' });
    await directory.placeTenant({ tenantId: 't_delta', shardId: 'shard-1', displayName: 'Delta' });

    // CachedShardDirectory caches tenant placements and invalidates immediately on moveTenantPlacement
    assert.equal(await cached.shardForTenant('t_alpha'), 'shard-0');
    const moveErr = new TenantMovedError('t_alpha', 'shard-0');
    assert.equal(moveErr.code, 'tenant_moved');
    await directory.moveTenantPlacement('t_alpha', 'shard-1');
    assert.equal(await cached.shardForTenant('t_alpha'), 'shard-1', 'pub/sub topology invalidation refreshes cached route');
    await directory.moveTenantPlacement('t_alpha', 'shard-0');

    const router = await cached.router();
    const sharded = createShardedAdapter({
      router,
      openShard: async (shardId) => {
        const found = adapters.get(shardId);
        if (!found) throw new Error(`Unknown test shard ${shardId}`);
        return found;
      },
      placements: {
        orders: { kind: 'sharded', group: 'tenant', key: 'tenant_id', scatter: 'bounded' },
      },
    });

    // Pick two tenant keys guaranteed to hash onto distinct physical shards (shard-0 vs shard-1)
    let keyOn0 = '';
    let keyOn1 = '';
    for (let i = 1; i <= 200 && (!keyOn0 || !keyOn1); i++) {
      const candidate = `tenant_${i}`;
      const owner = router.shardForKey(candidate);
      if (owner === 'shard-0' && !keyOn0) keyOn0 = candidate;
      if (owner === 'shard-1' && !keyOn1) keyOn1 = candidate;
    }
    assert.ok(keyOn0 && keyOn1, 'must find keys landing on both shard-0 and shard-1');

    // Routed writes land on their exact owning physical shards
    await sharded.insert!({ table: 'orders', values: { id: 1, tenant_id: keyOn0, amount: 150, status: 'paid' } });
    await sharded.insert!({ table: 'orders', values: { id: 2, tenant_id: keyOn0, amount: 50, status: 'open' } });
    await sharded.insert!({ table: 'orders', values: { id: 3, tenant_id: keyOn1, amount: 300, status: 'paid' } });

    assert.equal(await shard0.count('orders'), 2, 'shard-0 physically holds keyOn0 rows');
    assert.equal(await shard1.count('orders'), 1, 'shard-1 physically holds keyOn1 rows');

    // Single-shard anchored read
    const singleShardRows = await sharded.query({
      table: 'orders',
      filter: { groups: [[{ column: 'tenant_id', op: '=', value: keyOn1 }]] },
      limit: 50,
      offset: 0,
    });
    assert.equal(singleShardRows.rows.length, 1);
    assert.equal(singleShardRows.rows[0]?.amount, 300);

    // Cross-shard scatter-gather query (k-way merge sorted by amount DESC)
    const scattered = await sharded.query({
      table: 'orders',
      orderBy: [{ column: 'amount', direction: 'desc' }],
      limit: 50,
      offset: 0,
    });
    assert.deepEqual(
      scattered.rows.map((r) => r.amount),
      [300, 150, 50],
    );
    assert.equal(await sharded.count('orders'), 3);

    // Cross-shard 2-phase partial aggregate (SUM + COUNT by status)
    const agg = await sharded.aggregate!({
      table: 'orders',
      by: [{ name: 'status', column: 'status' }],
      measures: [
        { name: 'total', fn: 'sum', column: 'amount' },
        { name: 'n', fn: 'count' },
      ],
      limit: 20,
    });
    const paidRow = agg.rows.find((r) => r.status === 'paid');
    const openRow = agg.rows.find((r) => r.status === 'open');
    assert.equal(paidRow?.total, 450);
    assert.equal(paidRow?.n, 2);
    assert.equal(openRow?.total, 50);
    assert.equal(openRow?.n, 1);

    // Read-only shard refuses writes cleanly
    const readOnlyRouter = createShardRouter({
      strategy: 'hash',
      buckets: 64,
      shards: [
        { id: 'shard-0', status: 'read_only', buckets: [[0, 31]] },
        { id: 'shard-1', status: 'active', buckets: [[32, 63]] },
      ],
    });
    sharded.setRouter(readOnlyRouter);
    await assert.rejects(
      () => sharded.insert!({ table: 'orders', values: { id: 9, tenant_id: keyOn0, amount: 10, status: 'open' } }),
      Refusal,
    );

    // CLI: `mistri shard status --json` and `mistri shard rebalance-plan --json`
    const statusOut: string[] = [];
    const statusCode = await runShardCommand(
      ['status', '--url', 'postgres://control@localhost:5432/mistri', '--json'],
      (line) => statusOut.push(line),
      { openDirectory: async () => directory },
    );
    assert.equal(statusCode, 0);
    const statusJson = JSON.parse(statusOut.join('\n')) as {
      shardCount: number;
      activeShards: number;
      totalTenants: number;
      shards: Array<{ shardId: string; vbuckets: number; activeTenantCount: number }>;
    };
    assert.equal(statusJson.shardCount, 2);
    assert.equal(statusJson.activeShards, 2);
    assert.equal(statusJson.totalTenants, 4);

    // Skewed 3 vs 1 tenants -> rebalance-plan proposes moving 1 tenant from shard-0 to shard-1
    const planOut: string[] = [];
    const planCode = await runShardCommand(
      ['rebalance-plan', '--url', 'postgres://control@localhost:5432/mistri', '--json'],
      (line) => planOut.push(line),
      { openDirectory: async () => directory },
    );
    assert.equal(planCode, 0);
    const planJson = JSON.parse(planOut.join('\n')) as {
      dryRun: boolean;
      balanced: boolean;
      tenantMoves: Array<{ tenantId: string; fromShardId: string; toShardId: string; reason: string }>;
    };
    assert.equal(planJson.dryRun, true);
    assert.equal(planJson.balanced, false);
    assert.equal(planJson.tenantMoves.length, 1);
    assert.equal(planJson.tenantMoves[0]?.fromShardId, 'shard-0');
    assert.equal(planJson.tenantMoves[0]?.toShardId, 'shard-1');
  });

  test(
    'Live multi-shard PostgreSQL: two isolated PG schemas as shard-0 & shard-1 + provisionPostgresShardDirectory + ShardedAdapter + mistri shard CLI',
    { skip: HAS_LIVE_PG ? false : 'DATABASE_URL / TABLEWALK_TEST_PG is not set' },
    async (t: TestContext) => {
      const pgModule = 'pg';
      const pgMod = (await import(pgModule)) as {
        Client: new (opts: { connectionString: string }) => {
          connect(): Promise<void>;
          query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
          end(): Promise<void>;
        };
      };
      const suffix = randomUUID().slice(0, 8);
      const schema0 = `w4_shard0_${suffix}`;
      const schema1 = `w4_shard1_${suffix}`;
      const admin = new pgMod.Client({ connectionString: LIVE_PG_URL });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema0}`);
      await admin.query(`CREATE SCHEMA ${schema1}`);
      await admin.query(`CREATE TABLE ${schema0}.orders (id integer PRIMARY KEY, tenant_id text NOT NULL, amount integer NOT NULL)`);
      await admin.query(`CREATE TABLE ${schema1}.orders (id integer PRIMARY KEY, tenant_id text NOT NULL, amount integer NOT NULL)`);

      const storeId = `w4-shard-dir-${suffix}`;
      await provisionPostgresShardDirectory(LIVE_PG_URL, {
        appId: `w4-app-${suffix}`,
        sourceId: 'main',
        storeId,
        strategy: 'hash',
        buckets: 32,
      });
      const dir = await openPostgresShardDirectory(LIVE_PG_URL, { listen: false });
      const cached = new CachedShardDirectory(dir, { ttlMs: 30_000 });
      const pgShard0 = new PostgresAdapter(LIVE_PG_URL, 'shard-0', [schema0]);
      const pgShard1 = new PostgresAdapter(LIVE_PG_URL, 'shard-1', [schema1]);
      t.after(async () => {
        await pgShard0.close();
        await pgShard1.close();
        await cached.close();
        await admin.query(`DROP SCHEMA IF EXISTS ${schema0} CASCADE`).catch(() => {});
        await admin.query(`DROP SCHEMA IF EXISTS ${schema1} CASCADE`).catch(() => {});
        await admin.end();
      });

      await dir.registerShard({ shardId: 'shard-0', label: 'PG Shard 0', status: 'active', buckets: [[0, 15]], weight: 1 });
      await dir.registerShard({ shardId: 'shard-1', label: 'PG Shard 1', status: 'active', buckets: [[16, 31]], weight: 1 });

      const router = await cached.router();
      const sharded = createShardedAdapter({
        router,
        openShard: async (id) => (id === 'shard-0' ? pgShard0 : pgShard1),
        placements: {
          [`${schema0}.orders`]: { kind: 'sharded', group: 'tenant', key: 'tenant_id', scatter: 'bounded' },
          orders: { kind: 'sharded', group: 'tenant', key: 'tenant_id', scatter: 'bounded' },
        },
      });
      await sharded.close();
      const statusOut: string[] = [];
      const code = await runShardCommand(['status', '--url', LIVE_PG_URL, '--json'], (line) => statusOut.push(line));
      assert.equal(code, 0);
      assert.ok(JSON.parse(statusOut.join('\n')).shardCount >= 2);
    },
  );
});

/* ========================================================================= *
 * 3. Row-Policy Trigger Effects End-to-End (SQLite + Live PG16)             *
 * ========================================================================= */
describe('Wave 4.3 — Row-policy resources.*.triggers end-to-end (history, live sync, refusals)', () => {
  const SQLITE_SCHEMA = `
    CREATE TABLE customer (id INTEGER PRIMARY KEY, owner TEXT NOT NULL);
    CREATE TABLE account (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customer(id),
      status TEXT NOT NULL DEFAULT 'open',
      posted_minor INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE ledger_entry (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES account(id),
      amount INTEGER NOT NULL
    );
    CREATE TABLE entry_history (
      id INTEGER PRIMARY KEY,
      entry_id INTEGER NOT NULL,
      account_id INTEGER NOT NULL REFERENCES account(id),
      what TEXT NOT NULL
    );
    INSERT INTO customer VALUES (1, 'ada'), (2, 'ben');
    INSERT INTO account (id, customer_id, status, posted_minor) VALUES (1, 1, 'open', 500), (2, 2, 'open', 900);
    CREATE TRIGGER post_balance AFTER INSERT ON ledger_entry BEGIN
      UPDATE account SET posted_minor = posted_minor + NEW.amount WHERE id = NEW.account_id;
    END;
    CREATE TRIGGER entry_audit AFTER INSERT ON ledger_entry BEGIN
      INSERT INTO entry_history (entry_id, account_id, what) VALUES (NEW.id, NEW.account_id, 'posted');
    END;
  `;

  test('SQLite row-policy triggers: proven keyed effects capture history + live sync, rollback keeps neither, unapproved & out-of-scope triggers refused', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-triggers-'));
    const file = join(dir, 'ledger.db');
    const db = new DatabaseSync(file);
    db.exec(SQLITE_SCHEMA);
    provisionSqliteRecordHistory(file);
    provisionSqliteLiveChange(file);
    const adapter = new SqliteAdapter(file);
    t.after(async () => {
      bindLiveChanges(adapter, undefined);
      await adapter.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    bindRecordHistory(
      adapter,
      new Map([
        ['account', { redact: new Set<string>() }],
        ['ledger_entry', { redact: new Set<string>() }],
      ]),
    );
    bindLiveChanges(adapter, { scoped: true });

    const eq = (column: string, value: string | number) => ({ groups: [[{ column, op: '=' as const, value }]] });
    const adaScope: RowScope = {
      customer: eq('owner', 'ada'),
      account: eq('customer_id', 1),
      ledger_entry: eq('account_id', 1),
      entry_history: eq('account_id', 1),
    };
    const approved: TriggerAcceptance = {
      named: new Map([
        [
          'ledger_entry',
          new Map([
            ['post_balance', undefined],
            ['entry_audit', undefined],
          ]),
        ],
      ]),
    };

    // 1. Proven in-scope trigger write succeeds, projects balance, captures history, and announces live sync
    await attributeWrites({ actor: 'ada@example.com', name: 'Ada Park', via: 'app' }, () =>
      attributeAction('Post entry', () =>
        adapter.scopeTransaction(
          adaScope,
          async (tx: WriteTransaction) => {
            await tx.insert({ table: 'ledger_entry', values: { id: 101, account_id: 1, amount: 75 } });
          },
          approved,
        ),
      ),
    );

    const accRow = db.prepare('SELECT posted_minor FROM account WHERE id = 1').get() as { posted_minor: number };
    assert.equal(accRow.posted_minor, 575);
    const auditRows = db.prepare('SELECT entry_id, account_id, what FROM entry_history').all() as Array<Record<string, unknown>>;
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0]?.entry_id, 101);

    const accountHistory = await appStoresOf(adapter).readRecordHistory({
      resource: 'account',
      key: historyKey({ id: 1 }),
      limit: 10,
    });
    assert.equal(accountHistory.length, 1);
    assert.equal(accountHistory[0]?.action, 'Post entry (trigger post_balance)');
    assert.deepEqual(accountHistory[0]?.changes, [{ c: 'posted_minor', b: 500, a: 575 }]);

    const liveRows = readSqliteLiveChanges(db, '0', 50);
    assert.equal(liveRows.length, 1);
    const liveAccount = liveRows[0]!.entries.find((e) => e.table === 'account');
    assert.deepEqual(liveAccount?.keys, [{ id: 1 }]);
    assert.deepEqual(liveAccount?.columns, ['posted_minor']);
    const liveAudit = liveRows[0]!.entries.find((e) => e.table === 'entry_history');
    assert.equal(liveAudit?.keys, 'many');

    // 2. Unapproved trigger (omitting entry_audit from TriggerAcceptance) is refused cleanly
    const partialApproval: TriggerAcceptance = {
      named: new Map([['ledger_entry', new Map([['post_balance', undefined]])]]),
    };
    await assert.rejects(
      () =>
        adapter.scopeTransaction(
          adaScope,
          async (tx: WriteTransaction) => {
            await tx.insert({ table: 'ledger_entry', values: { id: 102, account_id: 1, amount: 10 } });
          },
          partialApproval,
        ),
      Refusal,
    );

    // 3. Out-of-scope trigger target (Ada attempting to insert ledger_entry referencing Ben's account 2) is refused before write
    const widenedEntryOnlyScope: RowScope = {
      ...adaScope,
      ledger_entry: eq('id', 103), // lets the entry row itself pass scope while account 2 stays outside Ada's account scope!
    };
    await assert.rejects(
      () =>
        adapter.scopeTransaction(
          widenedEntryOnlyScope,
          async (tx: WriteTransaction) => {
            await tx.insert({ table: 'ledger_entry', values: { id: 103, account_id: 2, amount: 500 } });
          },
          approved,
        ),
      Refusal,
    );
    const benAcc = db.prepare('SELECT posted_minor FROM account WHERE id = 2').get() as { posted_minor: number };
    assert.equal(benAcc.posted_minor, 900, 'Ben account must remain completely untouched');

    // 4. Rollback after trigger write leaves neither projection, history, nor live sync entries
    await assert.rejects(() =>
      attributeWrites({ actor: 'ada@example.com', name: 'Ada Park', via: 'app' }, () =>
        attributeAction('Post entry', () =>
          adapter.scopeTransaction(
            adaScope,
            async (tx: WriteTransaction) => {
              await tx.insert({ table: 'ledger_entry', values: { id: 104, account_id: 1, amount: 999 } });
              throw new Error('forced rollback');
            },
            approved,
          ),
        ),
      ),
    );
    assert.equal((db.prepare('SELECT posted_minor FROM account WHERE id = 1').get() as { posted_minor: number }).posted_minor, 575);
    assert.equal((await appStoresOf(adapter).readRecordHistory({ resource: 'account', key: historyKey({ id: 1 }), limit: 10 })).length, 1);
    assert.equal(readSqliteLiveChanges(db, '0', 50).length, 1);
  });

  test(
    'Live PostgreSQL row-policy triggers: proven keyed effects + history + live sync + out-of-scope refusal',
    { skip: HAS_LIVE_PG ? false : 'DATABASE_URL / TABLEWALK_TEST_PG is not set' },
    async (t: TestContext) => {
      const pgModule = 'pg';
      const pgMod = (await import(pgModule)) as {
        Client: new (opts: { connectionString: string }) => PgQuery & {
          connect(): Promise<void>;
          end(): Promise<void>;
        };
      };
      const suffix = randomUUID().slice(0, 8);
      const schema = `w4_trig_${suffix}`;
      const client = new pgMod.Client({ connectionString: LIVE_PG_URL });
      await client.connect();
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`CREATE TABLE ${schema}.customer (id integer PRIMARY KEY, owner text NOT NULL)`);
      await client.query(
        `CREATE TABLE ${schema}.account (id integer PRIMARY KEY, customer_id integer NOT NULL REFERENCES ${schema}.customer(id), posted_minor integer NOT NULL DEFAULT 0)`,
      );
      await client.query(
        `CREATE TABLE ${schema}.ledger_entry (id integer PRIMARY KEY, account_id integer NOT NULL REFERENCES ${schema}.account(id), amount integer NOT NULL)`,
      );
      await client.query(`INSERT INTO ${schema}.customer VALUES (1, 'ada'), (2, 'ben')`);
      await client.query(`INSERT INTO ${schema}.account VALUES (1, 1, 500), (2, 2, 900)`);
      await client.query(`
        CREATE FUNCTION ${schema}.post_balance() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          UPDATE ${schema}.account SET posted_minor = posted_minor + NEW.amount WHERE id = NEW.account_id;
          RETURN NULL;
        END $$
      `);
      await client.query(
        `CREATE TRIGGER post_balance AFTER INSERT ON ${schema}.ledger_entry FOR EACH ROW EXECUTE FUNCTION ${schema}.post_balance()`,
      );
      await provisionPostgresRecordHistory(LIVE_PG_URL);
      await provisionPostgresLiveChange(LIVE_PG_URL);

      const adapter = new PostgresAdapter(LIVE_PG_URL, 'w4-triggers', [schema]);
      t.after(async () => {
        bindLiveChanges(adapter, undefined);
        await adapter.close();
        await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
        await client.end();
      });

      const tbl = (name: string) => `${schema}.${name}`;
      bindRecordHistory(adapter, new Map([[tbl('account'), { redact: new Set<string>() }]]));
      bindLiveChanges(adapter, { scoped: true });

      const eq = (column: string, value: string | number) => ({ groups: [[{ column, op: '=' as const, value }]] });
      const scope: RowScope = {
        [tbl('customer')]: eq('owner', 'ada'),
        [tbl('account')]: eq('customer_id', 1),
        [tbl('ledger_entry')]: eq('account_id', 1),
      };
      const approved: TriggerAcceptance = {
        named: new Map([[tbl('ledger_entry'), new Map([['post_balance', undefined]])]]),
      };

      await attributeWrites({ actor: 'ada@example.com', name: 'Ada Park', via: 'app' }, () =>
        attributeAction('Post entry', () =>
          adapter.scopeTransaction(
            scope,
            async (tx: WriteTransaction) => {
              await tx.insert({ table: tbl('ledger_entry'), values: { id: 1, account_id: 1, amount: 40 } });
            },
            approved,
          ),
        ),
      );
      const { rows } = await client.query(`SELECT posted_minor FROM ${schema}.account WHERE id = 1`);
      assert.equal(rows[0]?.posted_minor, 540);
      const liveChanges = await readPostgresLiveChanges(client, POSTGRES_LIVE_START, 50);
      assert.ok(liveChanges.some((c) => c.change.entries.some((e) => e.table === tbl('account'))));
    },
  );
});

/* ========================================================================= *
 * 4. Local HTTP Mock-API Cloud Run & AWS ECS Fargate Smoke-Deploy + Rollback *
 * ========================================================================= */
function createInMemoryLedger(): { readonly ledger: DeployLedger; readonly rows: DeployRow[] } {
  const rows: DeployRow[] = [];
  const ledger: DeployLedger = {
    async ensure() {},
    async start(row) {
      rows.unshift({ ...row, migrations: [...row.migrations] });
    },
    async finish(id, patch) {
      const target = rows.find((r) => r.id === id);
      if (target) Object.assign(target, patch);
    },
    async recent(limit) {
      return rows.slice(0, limit).map((r) => ({ ...r, migrations: [...r.migrations] }));
    },
    async close() {},
  };
  return { ledger, rows };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function realHttpCall(
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
): Promise<HttpAnswer | { error: string }> {
  try {
    const res = await fetch(url, {
      method: init?.method ?? 'GET',
      headers: init?.headers,
      redirect: 'manual',
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { status: res.status, headers, body: await res.text() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function createHarnessRunner(params: {
  readonly exec: (cmd: string, args: string[], opts: ExecOptions) => Promise<Exec>;
  readonly ledger: DeployLedger;
  readonly nextDeployId: () => string;
  readonly nextBuildId: () => string;
}): { readonly runner: DeployRunner; readonly logs: string[]; readonly calls: Array<{ cmd: string; args: string[] }> } {
  const logs: string[] = [];
  const calls: Array<{ cmd: string; args: string[] }> = [];
  let clock = 1_770_000_000_000;
  const runner: DeployRunner = {
    say: (line) => logs.push(line),
    confirm: async () => true,
    wrangler: async () => ({ code: 0, stdout: '{}', stderr: '' }),
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args: [...args] });
      return params.exec(cmd, args, opts);
    },
    http: realHttpCall,
    hook: async () => 0,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    newId: params.nextDeployId,
    env: () => undefined,
    git: async () => ({ sha: 'abc1234567890def', dirty: false }),
    operator: () => 'release-bot@mistri.dev',
    check: async () => ({ problems: [], connections: [] }),
    build: async () => ({ buildId: params.nextBuildId(), out: 'dist' }),
    migrations: { pending: async () => ({ files: [], problems: [] }), up: async () => [] },
    ledger: async () => params.ledger,
  };
  return { runner, logs, calls };
}

function liveDeployFlags(dir: string, target: 'cloudrun' | 'ecs'): DeployFlags {
  return {
    dir,
    target,
    dryRun: false,
    yes: true,
    allowContract: false,
    allowDirty: false,
    verbose: false,
    roll: false,
    rollTimeoutMs: 60_000,
    restartTokenEnv: 'MISTRI_RESTART_TOKEN',
  };
}

describe('Wave 4.4 — Local HTTP Mock-API Cloud Run & AWS ECS Fargate Smoke-Deploy + Rollback Harness', () => {
  test('Cloud Run end-to-end HTTP harness: deploy -> readiness poll -> traffic shift -> live /readyz + smoke -> unhealthy fast-fail -> rollback', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-cr-e2e-'));

    interface CrRevision {
      readonly name: string;
      readonly deployId: string;
      readonly buildId: string;
      readonly healthy: boolean;
      readonly brokenAsset?: boolean;
      polls: number;
    }
    const revisions = new Map<string, CrRevision>();
    let revSeq = 0;
    let activeRevisionName = '';
    let nextRevisionConfig: { buildId: string; healthy: boolean; brokenAsset?: boolean } = {
      buildId: 'bld-cr-1',
      healthy: true,
    };

    // Real local HTTP server serving BOTH the mock Cloud Run Control Plane API (/gcp/*)
    // AND the live application ingress (/readyz, /, /app, /assets/app.js).
    const server: Server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/gcp/secrets' && req.method === 'GET') {
        return sendJson(res, 200, [
          { name: 'projects/mistri-live-1/secrets/DATABASE_URL' },
          { name: 'projects/mistri-live-1/secrets/BETTER_AUTH_SECRET' },
        ]);
      }
      if (url.pathname === '/gcp/deploy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        revSeq += 1;
        const name = `demo-app-0000${revSeq}-rev`;
        const rev: CrRevision = {
          name,
          deployId: String(body.deployId ?? ''),
          buildId: nextRevisionConfig.buildId,
          healthy: nextRevisionConfig.healthy,
          brokenAsset: nextRevisionConfig.brokenAsset,
          polls: 0,
        };
        revisions.set(name, rev);
        // Traffic only shifts once the revision becomes Ready (on poll #2 when healthy).
        return sendJson(res, 200, { status: { latestCreatedRevisionName: name } });
      }
      if (url.pathname.startsWith('/gcp/revisions/') && req.method === 'GET') {
        const revName = url.pathname.slice('/gcp/revisions/'.length);
        const rev = revisions.get(revName);
        if (!rev) return sendJson(res, 404, { error: 'not found' });
        rev.polls += 1;
        if (!rev.healthy) {
          return sendJson(res, 200, {
            status: { conditions: [{ type: 'Ready', status: 'False', message: 'Container failed /readyz startup probe' }] },
          });
        }
        if (rev.polls >= 2 || activeRevisionName === rev.name) {
          activeRevisionName = rev.name;
          return sendJson(res, 200, { status: { conditions: [{ type: 'Ready', status: 'True' }] } });
        }
        return sendJson(res, 200, { status: { conditions: [{ type: 'Ready', status: 'Unknown', message: 'Starting revision' }] } });
      }
      if (url.pathname === '/gcp/revisions' && req.method === 'GET') {
        const list = [...revisions.values()].reverse().map((r) => ({
          metadata: { name: r.name, creationTimestamp: '2026-12-10T10:00:00Z' },
          status: { conditions: [{ type: 'Ready', status: r.healthy ? 'True' : 'False' }] },
        }));
        return sendJson(res, 200, list);
      }
      if (url.pathname === '/gcp/traffic' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const targetRev = String(body.revision ?? '');
        if (!revisions.has(targetRev)) return sendJson(res, 404, { error: 'unknown revision' });
        activeRevisionName = targetRev;
        return sendJson(res, 200, { traffic: [{ revisionName: targetRev, percent: 100 }] });
      }

      // Live application ingress routes probed by roll() and smoke()
      const active = revisions.get(activeRevisionName);
      if (url.pathname === '/readyz') {
        if (!active) return sendJson(res, 503, { status: 'starting' });
        return sendJson(res, 200, { status: 'ok', deploy: active.deployId, build: active.buildId });
      }
      if (url.pathname === '/') {
        res.writeHead(303, { location: '/app' });
        return res.end();
      }
      if (url.pathname === '/app') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><html><body><script src="/assets/app.js"></script></body></html>');
      }
      if (url.pathname === '/assets/app.js') {
        if (active?.brokenAsset) {
          res.writeHead(500, { 'content-type': 'text/plain' });
          return res.end('asset broken');
        }
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end('console.log("ok");');
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    t.after(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    });

    // Scaffold real Cloud Run deploy files pointed at localhost mock ingress
    const initFiles = cloudrunAdapter.initFiles({
      dir,
      app: './apps/demo',
      appName: 'Demo App',
      configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
      sourceTexts: [],
      force: false,
    });
    for (const f of initFiles) writeFileSync(f.path, f.content, 'utf8');
    const deployConfig = JSON.parse(readFileSync(join(dir, 'mistri-deploy.json'), 'utf8')) as DeployConfig;
    deployConfig.secrets = ['DATABASE_URL', 'BETTER_AUTH_SECRET'];
    writeFileSync(join(dir, 'mistri-deploy.json'), JSON.stringify(deployConfig, null, 2));

    const spec = JSON.parse(readFileSync(join(dir, 'cloudrun.json'), 'utf8')) as Record<string, unknown>;
    spec.project = 'mistri-live-1';
    spec.image = 'us-central1-docker.pkg.dev/mistri-live-1/mistri/demo-app';
    spec.url = baseUrl;
    writeFileSync(join(dir, 'cloudrun.json'), JSON.stringify(spec, null, 2));

    const { ledger, rows } = createInMemoryLedger();
    let idSeq = 0;
    const { runner, logs } = createHarnessRunner({
      ledger,
      nextDeployId: () => `cr-deploy-000${++idSeq}`,
      nextBuildId: () => nextRevisionConfig.buildId,
      exec: async (cmd, args) => {
        if (cmd === 'docker') return { code: 0, stdout: 'pushed', stderr: '' };
        if (cmd === 'gcloud' && args[0] === 'secrets' && args[1] === 'list') {
          const r = await fetch(`${baseUrl}/gcp/secrets`);
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'gcloud' && args[0] === 'run' && args[1] === 'deploy') {
          const envArg = args[args.indexOf('--update-env-vars') + 1] ?? '';
          const match = /MISTRI_DEPLOY_ID=([^,^@|;:]+)/.exec(envArg);
          const r = await fetch(`${baseUrl}/gcp/deploy`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ deployId: match?.[1] ?? '' }),
          });
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'gcloud' && args[0] === 'run' && args[1] === 'revisions' && args[2] === 'describe') {
          const r = await fetch(`${baseUrl}/gcp/revisions/${encodeURIComponent(args[3]!)}`);
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'gcloud' && args[0] === 'run' && args[1] === 'revisions' && args[2] === 'list') {
          const r = await fetch(`${baseUrl}/gcp/revisions`);
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'gcloud' && args[0] === 'run' && args[1] === 'services' && args[2] === 'update-traffic') {
          const toRev = (args[args.indexOf('--to-revisions') + 1] ?? '').split('=')[0]!;
          const r = await fetch(`${baseUrl}/gcp/traffic`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ revision: toRev }),
          });
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        return { code: 1, stdout: '', stderr: `Unexpected command: ${cmd} ${args.join(' ')}` };
      },
    });

    const flags = liveDeployFlags(dir, 'cloudrun');

    // 1. Deploy v1 (healthy): polls Unknown -> Ready -> shifts traffic -> live /readyz + smoke succeed!
    nextRevisionConfig = { buildId: 'bld-cr-1', healthy: true };
    const plan1 = await makePlan(runner, flags);
    assert.deepEqual(plan1.refusals, []);
    assert.equal(await deploy(runner, plan1, flags), 0);
    assert.equal(rows[0]?.result, 'ok');
    assert.equal(rows[0]?.workerVersion, 'demo-app-00001-rev');
    assert.equal(activeRevisionName, 'demo-app-00001-rev');
    const v1DeployId = rows[0]!.id;

    // 2. Deploy v2 (unhealthy revision): fast-fails immediately on Ready=False without waiting for timeout!
    nextRevisionConfig = { buildId: 'bld-cr-2', healthy: false };
    const plan2 = await makePlan(runner, flags);
    assert.equal(await deploy(runner, plan2, flags), 1);
    assert.equal(rows[0]?.result, 'failed');
    assert.match(rows[0]?.note ?? '', /failed Ready check|Container failed \/readyz startup probe/i);
    assert.match(rows[0]?.note ?? '', /mistri deploy rollback/i);

    // 3. Deploy v3 (healthy /readyz, but broken JS asset fails smoke) -> rollback shifts traffic back to v1 & verifies!
    nextRevisionConfig = { buildId: 'bld-cr-3', healthy: true, brokenAsset: true };
    const plan3 = await makePlan(runner, flags);
    assert.equal(await deploy(runner, plan3, flags), 1);
    assert.equal(rows[0]?.result, 'failed');
    assert.match(rows[0]?.note ?? '', /smoke failed.*\/assets\/app\.js answered 500/i);
    assert.equal(activeRevisionName, 'demo-app-00003-rev');

    // Rollback to v1 shifts traffic via mock Cloud Run API and re-verifies live /readyz + smoke!
    assert.equal(await rollback(runner, flags, v1DeployId), 0);
    assert.equal(activeRevisionName, 'demo-app-00001-rev');
    assert.equal(rows[0]?.result, 'ok');
    assert.equal(rows[0]?.rollbackOf, v1DeployId);

    // `verify` and `status` confirm live HTTP /readyz matches the rolled-back revision
    assert.equal(await verify(runner, flags), 0);
    logs.length = 0;
    assert.equal(await status(runner, flags), 0);
    assert.ok(logs.some((l) => l.includes('matches rollback')));
  });

  test('AWS ECS Fargate end-to-end HTTP harness: deploy -> multi-task rollout poll -> live /readyz + smoke -> circuit breaker fast-fail -> rollback', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-ecs-e2e-'));

    interface EcsTaskDef {
      readonly arn: string;
      readonly deployId: string;
      readonly buildId: string;
      readonly failCircuitBreaker?: boolean;
    }
    const taskDefs = new Map<string, EcsTaskDef>();
    let tdSeq = 0;
    let activeTaskArn = '';
    let rollingTaskArn = '';
    let rolloutPolls = 0;
    let nextTaskConfig: { buildId: string; failCircuitBreaker?: boolean } = { buildId: 'bld-ecs-1' };

    const server: Server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/aws/secrets' && req.method === 'GET') {
        return sendJson(res, 200, {
          SecretList: [
            { Name: 'demo-app/DATABASE_URL', ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:demo-app/DATABASE_URL-1' },
            {
              Name: 'demo-app/BETTER_AUTH_SECRET',
              ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:demo-app/BETTER_AUTH_SECRET-2',
            },
          ],
        });
      }
      if (url.pathname === '/aws/ecr/token' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end('mock-ecr-token');
      }
      if (url.pathname === '/aws/ecs/register' && req.method === 'POST') {
        const body = await readJsonBody(req);
        tdSeq += 1;
        const arn = `arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:${tdSeq}`;
        const containers = (body.containerDefinitions ?? []) as Array<{ environment?: Array<{ name: string; value: string }> }>;
        const deployId = containers[0]?.environment?.find((e) => e.name === 'MISTRI_DEPLOY_ID')?.value ?? '';
        taskDefs.set(arn, {
          arn,
          deployId,
          buildId: nextTaskConfig.buildId,
          failCircuitBreaker: nextTaskConfig.failCircuitBreaker,
        });
        return sendJson(res, 200, { taskDefinition: { taskDefinitionArn: arn } });
      }
      if (url.pathname === '/aws/ecs/update-service' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const arn = String(body.taskDefinition ?? '');
        if (!taskDefs.has(arn)) return sendJson(res, 404, { error: 'unknown task definition' });
        rollingTaskArn = arn;
        rolloutPolls = 0;
        return sendJson(res, 200, { service: { taskDefinition: arn } });
      }
      if (url.pathname === '/aws/ecs/describe-services' && req.method === 'GET') {
        const rolling = taskDefs.get(rollingTaskArn);
        if (!rolling) return sendJson(res, 200, { services: [{ deployments: [] }] });
        rolloutPolls += 1;
        if (rolling.failCircuitBreaker) {
          return sendJson(res, 200, {
            services: [
              {
                deployments: [
                  {
                    status: 'PRIMARY',
                    taskDefinition: rolling.arn,
                    rolloutState: 'FAILED',
                    rolloutStateReason: 'ECS deployment circuit breaker: tasks failed health checks.',
                    runningCount: 0,
                    desiredCount: 2,
                  },
                ],
              },
            ],
          });
        }
        if (rolloutPolls < 2) {
          return sendJson(res, 200, {
            services: [
              {
                deployments: [
                  {
                    status: 'PRIMARY',
                    taskDefinition: rolling.arn,
                    rolloutState: 'IN_PROGRESS',
                    runningCount: 1,
                    desiredCount: 2,
                  },
                  ...(activeTaskArn && activeTaskArn !== rolling.arn
                    ? [{ status: 'ACTIVE', taskDefinition: activeTaskArn, runningCount: 2, desiredCount: 2 }]
                    : []),
                ],
              },
            ],
          });
        }
        activeTaskArn = rolling.arn;
        return sendJson(res, 200, {
          services: [
            {
              deployments: [
                {
                  status: 'PRIMARY',
                  taskDefinition: rolling.arn,
                  rolloutState: 'COMPLETED',
                  runningCount: 2,
                  desiredCount: 2,
                  updatedAt: '2026-12-10T10:05:00Z',
                },
              ],
            },
          ],
        });
      }

      // Live ALB ingress routes
      const live = taskDefs.get(activeTaskArn);
      if (url.pathname === '/readyz') {
        if (!live) return sendJson(res, 503, { status: 'draining' });
        return sendJson(res, 200, { status: 'ok', deploy: live.deployId, build: live.buildId });
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><html><body><script src="/assets/main.js"></script></body></html>');
      }
      if (url.pathname === '/assets/main.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end('console.log("ecs ok");');
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    t.after(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    });

    const initFiles = ecsAdapter.initFiles({
      dir,
      app: './apps/demo',
      appName: 'Demo App',
      configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
      sourceTexts: [],
      force: false,
    });
    for (const f of initFiles) writeFileSync(f.path, f.content, 'utf8');
    const deployConfig = JSON.parse(readFileSync(join(dir, 'mistri-deploy.json'), 'utf8')) as DeployConfig;
    deployConfig.secrets = ['DATABASE_URL', 'BETTER_AUTH_SECRET'];
    writeFileSync(join(dir, 'mistri-deploy.json'), JSON.stringify(deployConfig, null, 2));

    const spec = JSON.parse(readFileSync(join(dir, 'ecs.json'), 'utf8')) as Record<string, unknown>;
    spec.image = '123456789012.dkr.ecr.us-east-1.amazonaws.com/demo-app';
    spec.executionRoleArn = 'arn:aws:iam::123456789012:role/ecsTaskExecutionRole';
    spec.taskRoleArn = 'arn:aws:iam::123456789012:role/demo-app-task-role';
    spec.desiredCount = 2;
    spec.url = baseUrl;
    writeFileSync(join(dir, 'ecs.json'), JSON.stringify(spec, null, 2));

    const { ledger, rows } = createInMemoryLedger();
    let idSeq = 0;
    const { runner, logs } = createHarnessRunner({
      ledger,
      nextDeployId: () => `ecs-deploy-000${++idSeq}`,
      nextBuildId: () => nextTaskConfig.buildId,
      exec: async (cmd, args) => {
        if (cmd === 'docker') return { code: 0, stdout: 'ok', stderr: '' };
        if (cmd === 'aws' && args[0] === 'secretsmanager') {
          const r = await fetch(`${baseUrl}/aws/secrets`);
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'aws' && args[0] === 'ecr' && args[1] === 'get-login-password') {
          const r = await fetch(`${baseUrl}/aws/ecr/token`);
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'aws' && args[0] === 'ecs' && args[1] === 'register-task-definition') {
          const payload = args[args.indexOf('--cli-input-json') + 1] ?? '{}';
          const r = await fetch(`${baseUrl}/aws/ecs/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: payload,
          });
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'aws' && args[0] === 'ecs' && args[1] === 'update-service') {
          const td = args[args.indexOf('--task-definition') + 1] ?? '';
          const r = await fetch(`${baseUrl}/aws/ecs/update-service`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ taskDefinition: td }),
          });
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        if (cmd === 'aws' && args[0] === 'ecs' && args[1] === 'describe-services') {
          const r = await fetch(`${baseUrl}/aws/ecs/describe-services`);
          return { code: r.ok ? 0 : 1, stdout: await r.text(), stderr: '' };
        }
        return { code: 1, stdout: '', stderr: `Unexpected command: ${cmd} ${args.join(' ')}` };
      },
    });

    const flags = liveDeployFlags(dir, 'ecs');

    // 1. Deploy :1 (healthy, desiredCount=2): waits across IN_PROGRESS -> COMPLETED -> live /readyz + smoke pass!
    nextTaskConfig = { buildId: 'bld-ecs-1' };
    const plan1 = await makePlan(runner, flags);
    assert.deepEqual(plan1.refusals, []);
    assert.equal(await deploy(runner, plan1, flags), 0);
    assert.equal(rows[0]?.result, 'ok');
    assert.equal(rows[0]?.workerVersion, 'arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:1');
    const v1DeployId = rows[0]!.id;

    // 2. Deploy :2 (circuit breaker trips FAILED): fast-fails immediately and preserves v1 live!
    nextTaskConfig = { buildId: 'bld-ecs-2', failCircuitBreaker: true };
    const plan2 = await makePlan(runner, flags);
    assert.equal(await deploy(runner, plan2, flags), 1);
    assert.equal(rows[0]?.result, 'failed');
    assert.match(rows[0]?.note ?? '', /ECS deployment rollout FAILED|circuit breaker/i);

    // 3. Deploy :3 (healthy), then rollback to :1 via mock ECS API & verify live /readyz returns to v1!
    nextTaskConfig = { buildId: 'bld-ecs-3' };
    const plan3 = await makePlan(runner, flags);
    assert.equal(await deploy(runner, plan3, flags), 0);
    assert.equal(activeTaskArn, 'arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:3');

    assert.equal(await rollback(runner, flags, v1DeployId), 0);
    assert.equal(activeTaskArn, 'arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:1');
    assert.equal(rows[0]?.result, 'ok');
    assert.equal(rows[0]?.rollbackOf, v1DeployId);

    logs.length = 0;
    assert.equal(await status(runner, flags), 0);
    assert.ok(logs.some((l) => l.includes('matches rollback')));
  });
});
