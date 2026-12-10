import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { createJsonRpcPeer } from '@mistriwork/engine/server/jsonrpc.js';
import {
  createGoogleCachedContent,
  googleBody,
  googleModel,
  readGoogleStream,
  validateGoogleEndpoint,
} from '../packages/mistri/src/server/assistant/assistantGoogle.js';
import { resolveAssistantModel, structuredModelUsage, type ModelRequest } from '../packages/mistri/src/server/assistant/assistantModel.js';
import { openaiBody, openaiModel, readOpenAIStream } from '../packages/mistri/src/server/assistant/assistantOpenAI.js';
import { requestKey, type Cassette } from '../packages/mistri/src/server/assistant/assistantCassette.js';
import { defineAgent, defineTool } from '../packages/mistri/src/server/agents/agentPrimitives.js';
import { createDurableAgentWorkflow } from '../packages/mistri/src/server/agents/agentRunner.js';
import {
  createPostgresAgentSessionStore,
  openPostgresAgentSessionStore,
  POSTGRES_AGENT_STORE_DDL,
  provisionPostgresAgentStore,
  type PostgresAgentQueryable,
  type PostgresAgentQueryResult,
} from '../packages/mistri/src/server/agents/postgresAgentStore.js';
import { createMistriAcpAgentSession } from '../packages/mistri/src/server/acp/acpAgentServer.js';
import { runAcpCommand } from '../packages/mistri/src/server/cli/acpCommand.js';
import { runTestCommand } from '../packages/mistri/src/server/cli/testInit.js';
import { liveSkip } from './live.js';

const LIVE_PG = process.env.TABLEWALK_TEST_PG;

function sseStream(events: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(events.join('\n\n') + '\n\n'));
      controller.close();
    },
  });
}

function createMockPgClient(): {
  readonly client: PostgresAgentQueryable;
  readonly executedSql: string[];
  readonly sessions: Map<string, Record<string, unknown>>;
  readonly checkpoints: Map<string, Record<string, unknown>>;
} {
  const executedSql: string[] = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const checkpoints = new Map<string, Record<string, unknown>>();

  const client: PostgresAgentQueryable = {
    async query(sql: string, values: readonly unknown[] = []): Promise<PostgresAgentQueryResult> {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      executedSql.push(normalized);

      if (/^(CREATE SCHEMA|CREATE TABLE|CREATE INDEX|BEGIN|COMMIT|ROLLBACK)/i.test(normalized)) {
        return { rows: [], rowCount: 0 };
      }

      if (/^INSERT INTO mistri\.agent_sessions/i.test(normalized)) {
        const [id, cwd, mode, history, configValues, agentId, tenantId, metadata] = values;
        const now = new Date().toISOString();
        const existing = sessions.get(String(id));
        const row: Record<string, unknown> = {
          id: String(id),
          cwd: String(cwd),
          mode: String(mode),
          history: JSON.parse(String(history)),
          config_values: JSON.parse(String(configValues)),
          agent_id: agentId ?? existing?.agent_id ?? null,
          tenant_id: tenantId ?? existing?.tenant_id ?? null,
          metadata: JSON.parse(String(metadata)),
          created_at: existing?.created_at ?? now,
          updated_at: now,
        };
        sessions.set(String(id), row);
        return { rows: [row], rowCount: 1 };
      }

      if (/^SELECT .* FROM mistri\.agent_sessions WHERE id = \$1/i.test(normalized)) {
        const found = sessions.get(String(values[0]));
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }

      if (/^SELECT .* FROM mistri\.agent_sessions/i.test(normalized)) {
        let rows = [...sessions.values()];
        let idx = 0;
        if (normalized.includes('tenant_id = $')) {
          const tenantId = values[idx++];
          rows = rows.filter((r) => r.tenant_id === tenantId);
        }
        if (normalized.includes('agent_id = $')) {
          const agentId = values[idx++];
          rows = rows.filter((r) => r.agent_id === agentId);
        }
        const limit = Number(values[idx++] ?? 50);
        const offset = Number(values[idx++] ?? 0);
        rows.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        const sliced = rows.slice(offset, offset + limit);
        return { rows: sliced, rowCount: sliced.length };
      }

      if (/^DELETE FROM mistri\.agent_sessions WHERE id = \$1/i.test(normalized)) {
        const existed = sessions.delete(String(values[0]));
        return { rows: [], rowCount: existed ? 1 : 0 };
      }

      if (/^INSERT INTO mistri\.agent_checkpoints/i.test(normalized)) {
        const [id, sessionId, agentId, stepIndex, checkpoint, createdAt] = values;
        const row: Record<string, unknown> = {
          id: String(id),
          session_id: String(sessionId),
          agent_id: String(agentId),
          step_index: Number(stepIndex),
          checkpoint: JSON.parse(String(checkpoint)),
          created_at: String(createdAt),
        };
        checkpoints.set(String(id), row);
        return { rows: [row], rowCount: 1 };
      }

      if (/^SELECT .* FROM mistri\.agent_checkpoints WHERE session_id = \$1 ORDER BY step_index DESC/i.test(normalized)) {
        const sessionId = String(values[0]);
        const rows = [...checkpoints.values()]
          .filter((r) => r.session_id === sessionId)
          .sort((a, b) => Number(b.step_index) - Number(a.step_index) || String(b.created_at).localeCompare(String(a.created_at)))
          .slice(0, 1);
        return { rows, rowCount: rows.length };
      }

      if (/^SELECT .* FROM mistri\.agent_checkpoints WHERE session_id = \$1 ORDER BY step_index ASC/i.test(normalized)) {
        const sessionId = String(values[0]);
        const limit = Number(values[1] ?? 100);
        const rows = [...checkpoints.values()]
          .filter((r) => r.session_id === sessionId)
          .sort((a, b) => Number(a.step_index) - Number(b.step_index) || String(a.created_at).localeCompare(String(b.created_at)))
          .slice(0, limit);
        return { rows, rowCount: rows.length };
      }

      if (/^DELETE FROM mistri\.agent_checkpoints WHERE session_id = \$1/i.test(normalized)) {
        const sessionId = String(values[0]);
        let removed = 0;
        for (const [id, row] of checkpoints.entries()) {
          if (row.session_id === sessionId) {
            checkpoints.delete(id);
            removed += 1;
          }
        }
        return { rows: [], rowCount: removed };
      }

      throw new Error(`Unexpected SQL in mock PG client: ${normalized}`);
    },
    async end() {
      return undefined;
    },
  };

  return { client, executedSql, sessions, checkpoints };
}

/* ============================================================================
 * 4.1 — Multi-provider streaming & prompt caching (Google Gemini + OpenAI)
 * ========================================================================== */

describe('Wave 4.1 — Google Gemini & OpenAI streaming + prompt caching', () => {
  const sampleRequest: ModelRequest = {
    model: 'gemini-2.5-flash',
    system: 'You are a terse domain assistant.',
    tools: [
      {
        name: 'lookup_order',
        description: 'Look up an order by id.',
        input_schema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
      },
    ],
    messages: [{ role: 'user', content: 'Check order ORD-42.' }],
    maxTokens: 512,
    effort: 'medium',
  };

  test('Google Gemini SSE streaming parses thoughts, text, tool calls, tool deltas, and cached usage metrics', async () => {
    const stream = sseStream([
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ thought: true, text: 'Need to look up ORD-42.' }] } }],
      })}`,
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Checking ' }, { text: 'order now.' }] } }],
      })}`,
      `data: ${JSON.stringify({
        candidates: [
          {
            content: { parts: [{ functionCall: { id: 'gcall_1', name: 'lookup_order', args: { orderId: 'ORD-42' } } }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 1200,
          candidatesTokenCount: 85,
          cachedContentTokenCount: 950,
        },
      })}`,
    ]);

    const texts: string[] = [];
    const thoughts: string[] = [];
    const toolDeltas: Array<{ id: string; name: string; inputJson: string }> = [];
    const reply = await readGoogleStream(stream, {
      onText: (d) => texts.push(d),
      onReasoning: (ev) => {
        if (ev.delta) thoughts.push(ev.delta);
      },
      onToolDelta: (ev) => toolDeltas.push(ev),
    });

    assert.equal(texts.join(''), 'Checking order now.');
    assert.equal(thoughts.join(''), 'Need to look up ORD-42.');
    assert.equal(toolDeltas.length, 1);
    assert.equal(toolDeltas[0]?.name, 'lookup_order');
    assert.equal(reply.stopReason, 'tool_use');
    assert.equal(reply.content[0]?.type, 'thinking');
    assert.equal(reply.content[1]?.type, 'text');
    assert.equal(reply.content[2]?.type, 'tool_use');
    assert.deepEqual((reply.content[2] as { input?: unknown }).input, { orderId: 'ORD-42' });

    assert.equal(reply.usage.input, 1200);
    assert.equal(reply.usage.output, 85);
    assert.equal(reply.usage.cacheRead, 950);
    assert.equal(reply.usage.inputTokens, 1200);
    assert.equal(reply.usage.outputTokens, 85);
    assert.equal(reply.usage.cachedInputTokens, 950);
    assert.deepEqual(structuredModelUsage(reply.usage), {
      inputTokens: 1200,
      outputTokens: 85,
      cachedInputTokens: 950,
      cacheWriteTokens: 0,
    });
  });

  test('Google Gemini prompt caching wires cachedContent resource, createGoogleCachedContent, and SSRF protection', async () => {
    const cachedBody = googleBody({ ...sampleRequest, cachedContent: 'cachedContents/abc123' });
    assert.equal(cachedBody.cachedContent, 'cachedContents/abc123');
    assert.equal(cachedBody.systemInstruction, undefined);
    assert.equal(cachedBody.tools, undefined);

    const viaKey = googleBody({ ...sampleRequest, promptCacheKey: 'cachedContents/from-key' });
    assert.equal(viaKey.cachedContent, 'cachedContents/from-key');

    // SSRF policy refuses cloud metadata / link-local addresses and non-HTTPS by default
    assert.throws(() => validateGoogleEndpoint('https://169.254.169.254/v1beta/models'), /egress policy/i);
    assert.throws(() => validateGoogleEndpoint('http://generativelanguage.googleapis.com/v1beta/models'), /HTTPS/i);

    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (capturedUrl.includes('cachedContents')) {
        return new Response(
          JSON.stringify({
            name: 'cachedContents/new-cache-99',
            expireTime: '2026-12-10T02:00:00Z',
            usageMetadata: { totalTokenCount: 2048 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        sseStream([
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Cached answer' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 20, cachedContentTokenCount: 420 },
          })}`,
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const created = await createGoogleCachedContent(
      'goog-test-key',
      { model: 'gemini-2.5-flash', system: sampleRequest.system, tools: sampleRequest.tools, ttlSeconds: 600 },
      mockFetch,
    );
    assert.equal(created.name, 'cachedContents/new-cache-99');
    assert.equal(created.cachedTokenCount, 2048);

    const model = googleModel('goog-test-key', mockFetch, 10_000, { cachedContent: created.name });
    const reply = await model.stream(sampleRequest, () => undefined, new AbortController().signal);
    assert.ok(capturedUrl.includes('gemini-2.5-flash:streamGenerateContent?alt=sse'));
    assert.equal(capturedHeaders['x-goog-api-key'], 'goog-test-key');
    assert.equal(capturedBody.cachedContent, 'cachedContents/new-cache-99');
    assert.equal(reply.usage.cachedInputTokens, 420);
  });

  test('resolveAssistantModel wires provider: "google" cleanly from GEMINI_API_KEY / GOOGLE_API_KEY', () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogle = process.env.GOOGLE_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      process.env.GOOGLE_API_KEY = 'google-env-test-key';
      const resolved = resolveAssistantModel({ provider: 'google', model: 'gemini-2.5-pro' });
      assert.ok(resolved);
      assert.equal(typeof resolved.stream, 'function');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogle;
    }
  });

  test('OpenAI adapter supports promptCacheKey and captures prompt_tokens_details.cached_tokens and cached_input_tokens', async () => {
    const body = openaiBody({ ...sampleRequest, model: 'gpt-4.1-mini', promptCacheKey: 'tenant-1:orders-v1' });
    assert.equal(body.prompt_cache_key, 'tenant-1:orders-v1');

    // Shape 1: Chat Completions prompt_tokens_details.cached_tokens on trailing usage chunk
    const reply1 = await readOpenAIStream(
      sseStream([
        'data: {"id":"1","choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}',
        'data: {"id":"1","usage":{"prompt_tokens":800,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":640}}}',
        'data: [DONE]',
      ]),
      () => undefined,
    );
    assert.equal(reply1.usage.input, 800);
    assert.equal(reply1.usage.output, 40);
    assert.equal(reply1.usage.cacheRead, 640);
    assert.equal(reply1.usage.inputTokens, 800);
    assert.equal(reply1.usage.outputTokens, 40);
    assert.equal(reply1.usage.cachedInputTokens, 640);

    // Shape 2: cached_input_tokens delivered alongside final choice chunk
    let sentBody: Record<string, unknown> = {};
    const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        sseStream([
          'data: {"id":"2","choices":[{"delta":{"content":"Cached"},"finish_reason":"stop"}],"usage":{"prompt_tokens":300,"completion_tokens":15,"cached_input_tokens":250}}',
          'data: [DONE]',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const model = openaiModel('sk-test', mockFetch, 10_000, { promptCacheKey: 'default-cache-key' });
    const reply2 = await model.stream({ ...sampleRequest, model: 'gpt-4.1-mini' }, () => undefined, new AbortController().signal);
    assert.equal(sentBody.prompt_cache_key, 'default-cache-key');
    assert.equal(reply2.usage.cachedInputTokens, 250);
    assert.equal(reply2.usage.cacheRead, 250);
  });
});

/* ============================================================================
 * 4.2 — PostgreSQL durable agent session & checkpoint store + ACP wiring
 * ========================================================================== */

describe('Wave 4.2 — PostgreSQL durable agent session & checkpoint store', () => {
  test('provisionPostgresAgentStore and createPostgresAgentSessionStore round-trip sessions, checkpoints, and durable workflow steps', async () => {
    const mock = createMockPgClient();
    await provisionPostgresAgentStore(mock.client);
    assert.equal(mock.executedSql.length, POSTGRES_AGENT_STORE_DDL.length);
    assert.ok(mock.executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS mistri.agent_sessions')));
    assert.ok(mock.executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS mistri.agent_checkpoints')));

    const store = createPostgresAgentSessionStore(mock.client);
    await store.saveSession({
      id: 'sess-alpha',
      cwd: '/workspace/app',
      mode: 'plan',
      history: [{ role: 'user', content: 'Inspect schema' }],
      configValues: { effort: 'high' },
      agentId: 'ops-agent',
      tenantId: 'tenant-a',
      metadata: { source: 'acp' },
    });
    await store.saveSession({
      id: 'sess-beta',
      cwd: '/workspace/other',
      mode: 'auto',
      history: [],
      agentId: 'other-agent',
      tenantId: 'tenant-b',
    });

    const loaded = await store.loadSession('sess-alpha');
    assert.ok(loaded);
    assert.equal(loaded.mode, 'plan');
    assert.equal(loaded.configValues?.effort, 'high');
    assert.equal(loaded.history.length, 1);
    assert.equal(loaded.tenantId, 'tenant-a');

    const tenantASessions = await store.listSessions({ tenantId: 'tenant-a' });
    assert.equal(tenantASessions.length, 1);
    assert.equal(tenantASessions[0]?.id, 'sess-alpha');

    // Integrate with createDurableAgentWorkflow onStepCheckpoint
    let stepCall = 0;
    const pingTool = defineTool({
      name: 'ping',
      description: 'Return pong.',
      authority: 'readOnly',
      run: () => ({ summary: { ok: true } }),
    });
    const agent = defineAgent({
      id: 'durable-ops',
      instructions: 'Call ping then answer.',
      tools: [pingTool],
    });
    const wf = createDurableAgentWorkflow(agent, {
      model: {
        async stream(_req, sink) {
          const onText = typeof sink === 'function' ? sink : sink.onText;
          stepCall += 1;
          if (stepCall === 1) {
            return {
              stopReason: 'tool_use',
              usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
              content: [{ type: 'tool_use', id: 'c1', name: 'ping', input: {} }],
            };
          }
          onText('All systems healthy.');
          return {
            stopReason: 'end_turn',
            usage: { input: 30, output: 12, cacheRead: 0, cacheWrite: 0 },
            content: [{ type: 'text', text: 'All systems healthy.' }],
          };
        },
      },
      principal: { accountId: 'u1', roles: [] },
      onStepCheckpoint: store.stepCheckpointHandler('sess-alpha'),
    });

    const run = await wf.execute({ run: async (_name, fn) => fn() }, { prompt: 'Check health' });
    assert.equal(run.turn.text, 'All systems healthy.');

    const latest = await store.loadLatestCheckpoint('sess-alpha');
    assert.ok(latest);
    assert.equal(latest.agentId, 'durable-ops');
    assert.equal(latest.stepIndex, 1);
    assert.equal(latest.checkpoint.steps.length, 1);

    const checkpoints = await store.listCheckpoints('sess-alpha');
    assert.equal(checkpoints.length, 1);

    // Deleting a session also cleans up its checkpoints
    const deleted = await store.deleteSession('sess-alpha');
    assert.equal(deleted, true);
    assert.equal(await store.loadSession('sess-alpha'), undefined);
    assert.equal(await store.loadLatestCheckpoint('sess-alpha'), undefined);
  });

  test('ACP server persists and restores sessions via sessionStore and CLI wires --session-store-url / MISTRI_ACP_SESSION_STORE_URL', async () => {
    const mock = createMockPgClient();
    const store = createPostgresAgentSessionStore(mock.client);

    // Server 1: create session and switch mode to auto
    const c2s1 = new PassThrough();
    const s2c1 = new PassThrough();
    const srv1 = createMistriAcpAgentSession({ input: c2s1, output: s2c1, sessionStore: store });
    const cli1 = createJsonRpcPeer({
      input: s2c1,
      output: c2s1,
      onRequest: async () => ({}),
    });
    await cli1.request('initialize', { protocolVersion: 1 });
    const created = await cli1.request<{ sessionId: string }>('session/new', { cwd: '/tmp/work' });
    await cli1.request('session/set_mode', { sessionId: created.sessionId, modeId: 'auto' });
    await cli1.request('session/set_config_option', { sessionId: created.sessionId, configId: 'effort', value: 'high' });
    cli1.close();
    c2s1.end();
    await srv1.closed;

    // Server 2 (fresh instance): session/load restores persisted mode and effort from Postgres store
    const c2s2 = new PassThrough();
    const s2c2 = new PassThrough();
    const srv2 = createMistriAcpAgentSession({ input: c2s2, output: s2c2, sessionStore: store });
    const cli2 = createJsonRpcPeer({
      input: s2c2,
      output: c2s2,
      onRequest: async () => ({}),
    });
    await cli2.request('initialize', { protocolVersion: 1 });
    const restored = await cli2.request<{
      sessionId: string;
      modes: { currentModeId: string };
      configOptions: Array<{ id: string; currentValue: string }>;
    }>('session/load', { sessionId: created.sessionId, cwd: '/tmp/other' });
    assert.equal(restored.modes.currentModeId, 'auto');
    assert.equal(restored.configOptions.find((c) => c.id === 'effort')?.currentValue, 'high');
    cli2.close();
    c2s2.end();
    await srv2.closed;

    // CLI flag --session-store-url and env MISTRI_ACP_SESSION_STORE_URL wiring
    let openedUrl = '';
    let receivedStore = false;
    let storeClosed = false;
    const code1 = await runAcpCommand(['--session-store-url', 'postgres://user:pass@localhost:5432/mistri'], {
      env: {},
      openSessionStore: async (url) => {
        openedUrl = url;
        return {
          ...store,
          close: async () => {
            storeClosed = true;
          },
        };
      },
      createSession: (opts) => {
        receivedStore = Boolean(opts.sessionStore);
        return { closed: Promise.resolve(), close: () => undefined };
      },
    });
    assert.equal(code1, 0);
    assert.equal(openedUrl, 'postgres://user:pass@localhost:5432/mistri');
    assert.equal(receivedStore, true);
    assert.equal(storeClosed, true);

    let envOpenedUrl = '';
    const code2 = await runAcpCommand([], {
      env: { MISTRI_ACP_SESSION_STORE_URL: 'postgresql://localhost:5432/acp_env' },
      openSessionStore: async (url) => {
        envOpenedUrl = url;
        return store;
      },
      createSession: () => ({ closed: Promise.resolve(), close: () => undefined }),
    });
    assert.equal(code2, 0);
    assert.equal(envOpenedUrl, 'postgresql://localhost:5432/acp_env');

    // Invalid non-postgres URL returns exit code 2
    const badCode = await runAcpCommand(['--session-store-url', 'sqlite://local.db'], { env: {} });
    assert.equal(badCode, 2);
  });

  test('live PostgreSQL agent store round-trip', { skip: liveSkip('postgres', LIVE_PG) }, async () => {
    const store = await openPostgresAgentSessionStore(LIVE_PG!, { provision: true });
    const sessionId = `live_wave4_${Date.now()}`;
    try {
      await store.saveSession({
        id: sessionId,
        cwd: '/tmp/live-wave4',
        mode: 'ask',
        history: [{ role: 'user', content: 'Live PG check' }],
        configValues: { effort: 'low' },
      });
      const loaded = await store.loadSession(sessionId);
      assert.ok(loaded);
      assert.equal(loaded.cwd, '/tmp/live-wave4');
      await store.saveCheckpoint(sessionId, {
        version: 1,
        agentId: 'live-agent',
        messages: [{ role: 'user', content: 'hello' }],
        completedToolResults: [],
        pendingToolCalls: [],
        remainingToolCalls: [],
        activeSkills: [],
        steps: [],
        reasoning: [],
        blocks: [],
        artifacts: [],
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
        modelSteps: 1,
      });
      const cp = await store.loadLatestCheckpoint(sessionId);
      assert.ok(cp);
      assert.equal(cp.stepIndex, 1);
    } finally {
      await store.deleteSession(sessionId);
      await store.close();
    }
  });
});

/* ============================================================================
 * 4.3 — Eval regression gate (`mistri test --evals`)
 * ========================================================================== */

describe('Wave 4.3 — mistri test --evals regression gate', () => {
  test('passes with JSON and JUnit XML reporting, and replays cassettes offline', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave4-evals-pass-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cassetteFile = join(dir, 'support.cassette.json');
    const evalFile = join(dir, 'support.eval.mjs');
    const junitFile = join(dir, 'reports', 'evals-junit.xml');

    const instructions = 'Answer support questions concisely.';
    const key = requestKey({
      model: 'claude-sonnet-5-5',
      system: instructions,
      tools: [
        {
          name: 'read_artifact',
          description: 'Read a slice of an offloaded tool output artifact by id.',
          input_schema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              offset: { type: 'integer' },
              length: { type: 'integer' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
      ],
      messages: [{ role: 'user', content: 'What is our SLA?' }],
      maxTokens: 4096,
    });
    const cassette: Cassette = {
      version: 1,
      entries: [
        {
          key,
          said: 'What is our SLA?',
          request: { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'What is our SLA?' }] },
          reply: {
            content: [{ type: 'text', text: 'Our SLA is 99.9% uptime.' }],
            stopReason: 'end_turn',
            usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ],
    };
    writeFileSync(cassetteFile, `${JSON.stringify(cassette, null, 2)}\n`);

    writeFileSync(
      evalFile,
      `export default {
        kind: 'agent-eval',
        name: 'support-sla-eval',
        agent: {
          kind: 'agent',
          id: 'support-bot',
          model: 'claude-sonnet-5-5',
          instructions: ${JSON.stringify(instructions)},
        },
        defaultPrincipal: { accountId: 'eval-user', roles: ['member'] },
        cases: [
          {
            name: 'reports 99.9% SLA from offline cassette',
            prompt: 'What is our SLA?',
            expect: { answerMatches: '99.9%', maxCostUsd: 0.05 },
          },
        ],
      };\n`,
    );

    let out = '';
    let err = '';
    const exitCode = await runTestCommand(
      ['--app', dir, '--evals', evalFile, '--cassette', cassetteFile, '--trials', '2', '--pass-k', '1', '--json', '--junit', junitFile],
      {
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: (chunk) => {
          err += chunk;
        },
      },
    );

    assert.equal(exitCode, 0, `expected pass, stderr: ${err}`);
    const parsed = JSON.parse(out) as {
      ok: boolean;
      passedCases: number;
      failedCases: number;
      passAtK: number;
      totalCostUsd: number;
      suites: Array<{ suite: string }>;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.passedCases, 1);
    assert.equal(parsed.failedCases, 0);
    assert.equal(parsed.passAtK, 1);
    assert.ok(parsed.totalCostUsd > 0 && parsed.totalCostUsd < 0.05);
    assert.equal(parsed.suites[0]?.suite, 'support-sla-eval');

    const xml = readFileSync(junitFile, 'utf8');
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(xml.includes('<testsuite name="support-sla-eval" tests="1" failures="0"'));
    assert.ok(xml.includes('<testcase classname="support-sla-eval" name="reports 99.9% SLA from offline cassette"/>'));
  });

  test('returns exit code 1 on answer regression or maxCostUsd ceiling breach and writes JUnit failure', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave4-evals-fail-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const evalFile = join(dir, 'regression.eval.mjs');
    const junitFile = join(dir, 'regression-junit.xml');

    writeFileSync(
      evalFile,
      `export const model = {
        async stream(_req, sink) {
          const onText = typeof sink === 'function' ? sink : sink.onText;
          onText('Unexpected answer');
          return {
            stopReason: 'end_turn',
            usage: { input: 500000, output: 100000, cacheRead: 0, cacheWrite: 0 },
            content: [{ type: 'text', text: 'Unexpected answer' }],
          };
        },
      };
      export const regressionSuite = {
        kind: 'agent-eval',
        name: 'billing-regression-eval',
        agent: {
          kind: 'agent',
          id: 'billing-bot',
          model: 'claude-sonnet-5-5',
          instructions: 'Check invoices.',
        },
        defaultPrincipal: { accountId: 'eval-user', roles: [] },
        cases: [
          {
            name: 'must match expected invoice status',
            prompt: 'Status of INV-1?',
            expect: { answerMatches: 'PAID', maxCostUsd: 0.01 },
          },
        ],
      };\n`,
    );

    let out = '';
    const exitCode = await runTestCommand(['--app', dir, '--evals', evalFile, '--max-cost-usd', '0.01', '--json', '--junit', junitFile], {
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => undefined,
    });

    assert.equal(exitCode, 1);
    const parsed = JSON.parse(out) as { ok: boolean; failedCases: number; regressions: string[] };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.failedCases, 1);
    assert.ok(parsed.regressions.some((r) => r.includes('maxCostUsd')));

    const xml = readFileSync(junitFile, 'utf8');
    assert.ok(xml.includes('failures="1"'));
    assert.ok(xml.includes('<failure message='));
  });
});
