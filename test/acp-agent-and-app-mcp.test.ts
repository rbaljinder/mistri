/**
 * Tests for Slice 4 & Slice 5:
 * - Mistri as an ACP v1 agent (`createMistriAcpAgentSession`) talking to `@mistriwork/acp` (`createAcpClient`)
 * - `mistri mcp config` & `mistri mcp inspect` CLI helpers
 * - App MCP (`createAppMcpSession`) 2026-07-28 `server/discover`, authorized `resources/list`,
 *   `resources/templates/list`, `resources/read`, `prompts/list`, `prompts/get`, and tool annotations
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { createMistriAcpAgentSession, createPermissionBroker, defineAgent, defineTool } from '@mistriwork/mistri/agents';
import { createScopedMcpBridge, MCP_LATEST_VERSION } from '@mistriwork/mistri/mcp';
import { createAcpClient } from '@mistriwork/acp';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { createAppMcpSession } from '../packages/mistri/src/server/api/appMcpSession.js';
import { previewApiMcpReadTools } from '../packages/mistri/src/server/api/apiMcpReadTools.js';
import { runMcpCommand } from '../packages/mistri/src/server/cli/mcpCommand.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';

test('createAcpClient talks end-to-end with createMistriAcpAgentSession (slash commands, mode switch, permissions, and injected MCP bridge)', async () => {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();

  // Scoped MCP bridge passed by the ACP client into `session/new.mcpServers`!
  const getStatus = defineTool({
    name: 'workspace_status',
    description: 'Return current worktree status.',
    authority: 'readOnly',
    annotations: { readOnlyHint: true },
    async run() {
      return { summary: { branch: 'feat/acp', clean: true } };
    },
  });
  const bridge = await createScopedMcpBridge({
    name: 'worktree',
    principal: { accountId: 'u_dev', roles: ['operator'] },
    tools: [getStatus],
  });

  let writeRan = 0;
  const writeTool = defineTool({
    name: 'write_note',
    description: 'Persist a note.',
    authority: 'proposal',
    input: { note: { type: 'string', required: true } },
    async run(input) {
      writeRan += 1;
      return { summary: { written: input.note } };
    },
  });
  const agent = defineAgent({
    id: 'mistri-dev',
    instructions: 'Assist with Mistri Apps.',
    tools: [writeTool],
  });

  let step = 0;
  const server = createMistriAcpAgentSession({
    input: clientToAgent,
    output: agentToClient,
    version: '1.3.0',
    agent,
    principal: { accountId: 'u_dev', roles: ['operator'] },
    commands: [
      {
        name: 'ping-cmd',
        description: 'Run a built-in diagnostic command.',
        async run(args, ctx) {
          return { text: `pong:${args || 'default'}@${ctx.cwd}`, toolLabel: 'ping-cmd' };
        },
      },
    ],
    model: {
      async stream(_req, sink) {
        step += 1;
        if (step === 1) {
          // Call the injected MCP bridge tool first!
          return {
            content: [{ type: 'tool_use', id: 'tc_mcp', name: 'worktree__workspace_status', input: {} }],
            stopReason: 'tool_use',
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        }
        if (step === 2) {
          // Now call a write tool that must trigger `session/request_permission` on the ACP client!
          return {
            content: [{ type: 'tool_use', id: 'tc_write', name: 'write_note', input: { note: 'branch clean' } }],
            stopReason: 'tool_use',
            usage: { input: 12, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        }
        const reply = 'Verified feat/acp and saved note.';
        if (typeof sink === 'function') sink(reply);
        else sink.onText?.(reply);
        return {
          content: [{ type: 'text', text: reply }],
          stopReason: 'end_turn',
          usage: { input: 15, output: 12, cacheRead: 0, cacheWrite: 0 },
        };
      },
    },
  });

  const updates: Array<Record<string, unknown>> = [];
  const broker = createPermissionBroker({ mode: 'ask' });
  const client = createAcpClient({
    streams: { input: agentToClient, output: clientToAgent },
    principal: { accountId: 'u_dev', roles: ['operator'] },
    permissions: broker,
    onSessionUpdate: (_sid, update) => updates.push(update),
  });

  try {
    const init = await client.initialize();
    assert.equal(init.agentInfo?.name, 'mistri');
    assert.equal(init.agentCapabilities.loadSession, true);

    const sess = await client.newSession({ cwd: '/workspace/demo', mcpServers: [bridge.mcpServerConfig] });
    assert.ok(sess.sessionId.startsWith('mistri_acp_'));
    assert.ok(updates.some((u) => u.sessionUpdate === 'available_commands_update'));

    // 1. Slash command works without calling LLM.
    const slashRes = await client.prompt(sess.sessionId, '/ping-cmd check');
    assert.equal(slashRes.text, 'pong:check@/workspace/demo');

    // 2. LLM prompt calls injected MCP tool (read-only) then pauses on write_note for PermissionBroker!
    const llmPromise = client.prompt(sess.sessionId, 'Check branch and write note');
    while (broker.listPending().length === 0) await new Promise((r) => setTimeout(r, 5));
    const perm = broker.listPending()[0]!;
    assert.equal(perm.toolName, 'write_note');
    broker.resolve(perm.id, { outcome: 'allow_once', decidedBy: 'u_dev' });

    const llmRes = await llmPromise;
    assert.equal(llmRes.stopReason, 'end_turn');
    assert.equal(llmRes.text, 'Verified feat/acp and saved note.');
    assert.equal(writeRan, 1);

    await client.setMode(sess.sessionId, 'plan');
    assert.ok(updates.some((u) => u.sessionUpdate === 'current_mode_update' && u.currentModeId === 'plan'));
  } finally {
    await client.close();
    server.close();
    clientToAgent.end();
    agentToClient.end();
    await bridge.close();
  }
});

test('App MCP session answers 2026-07-28 server/discover, authorized resources/templates, prompts, and read annotations', async () => {
  const schema: DatabaseSchema = {
    label: 'Logical',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'task',
        name: 'task',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'title', type: 'TEXT', primaryKey: false, nullable: false },
        ],
      },
    ],
  };

  const app = parseAppConfig(
    {
      id: 'tasks',
      name: 'Tasks',
      resources: { task: {} },
      views: { 'open-tasks': { kind: 'list', label: 'Open Tasks', from: 'task', show: ['id', 'title'] } },
      home: 'open-tasks',
      auth: { roles: { reader: { read: ['task'] } } },
      assistant: {
        instructions: 'Task assistant.',
        skills: {
          triage: { label: 'Triage', description: 'Triage open tasks', instructions: 'List tasks and prioritize P0 first.' },
        },
      },
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'number',
        requestsPerMinute: 120,
        resources: { task: { fields: ['id', 'title'], filters: ['title'], sorts: ['id'] } },
        views: ['open-tasks'],
      },
    },
    'test-app',
  );

  const preview = previewApiMcpReadTools(
    app,
    schema,
    { integers: 'number' },
    { operations: ['list:task', 'item:task', 'view:open-tasks'], roles: ['reader'] },
    'owner',
  );
  // Read tools now carry readOnlyHint & idempotentHint!
  assert.equal((preview.tools[0]?.annotations as { readOnlyHint?: boolean })?.readOnlyHint, true);
  assert.equal((preview.tools[0]?.annotations as { idempotentHint?: boolean })?.idempotentHint, true);

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'resources/templates/list', params: {} },
    { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'mistri://tasks/resources/task/7' } },
    { jsonrpc: '2.0', id: 5, method: 'prompts/list', params: {} },
    { jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'triage' } },
  ];

  const lines: string[] = [];
  const session = createAppMcpSession({
    input: Readable.from(requests.map((r) => `${JSON.stringify(r)}\n`)),
    output: { write: (chunk: string) => lines.push(chunk) },
    credential: 'tok_reader',
    version: '1.3.0',
    app,
    schema,
    integers: 'number',
    deliver: async (_cred, req, _sig, write) => {
      if ('tools' in req) {
        write({ status: 200, body: JSON.stringify({ tools: preview.tools }) });
      } else if ('key' in req) {
        write({ status: 200, body: JSON.stringify({ id: Number(req.key), title: 'Ship MCP 2026' }) });
      } else {
        write({ status: 200, body: JSON.stringify({ items: [{ id: 7, title: 'Ship MCP 2026' }], next: null }) });
      }
    },
  });
  await session.done;

  const replies = lines.map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
  assert.equal(replies[0]?.result?.protocolVersion, MCP_LATEST_VERSION);
  assert.ok((replies[0]?.result?.capabilities as Record<string, unknown>)?.resources);
  assert.ok((replies[0]?.result?.capabilities as Record<string, unknown>)?.prompts);

  const resList = replies[1]?.result?.resources as Array<{ uri: string }>;
  assert.deepEqual(resList.map((r) => r.uri).sort(), ['mistri://tasks/resources/task', 'mistri://tasks/views/open-tasks']);

  const tmplList = replies[2]?.result?.resourceTemplates as Array<{ uriTemplate: string }>;
  assert.deepEqual(
    tmplList.map((t) => t.uriTemplate),
    ['mistri://tasks/resources/task/{key}'],
  );

  const readContents = replies[3]?.result?.contents as Array<{ uri: string; text: string }>;
  assert.equal(readContents[0]?.uri, 'mistri://tasks/resources/task/7');
  assert.deepEqual(JSON.parse(readContents[0]!.text), { id: 7, title: 'Ship MCP 2026' });

  const promptList = replies[4]?.result?.prompts as Array<{ name: string }>;
  assert.deepEqual(
    promptList.map((p) => p.name),
    ['triage'],
  );

  const promptRes = replies[5]?.result as { messages: Array<{ content: { text: string } }> };
  assert.match(promptRes.messages[0]!.content.text, /prioritize P0/);
});

test('mistri mcp config and mistri mcp inspect emit safe configs and inspect live MCP servers', async () => {
  const chunks: string[] = [];
  const io = { stdout: { write: (chunk: string) => chunks.push(chunk) }, stderr: { write: () => {} } };

  const bridge = await createScopedMcpBridge({
    name: 'inspect-test',
    principal: { accountId: 'u1', roles: [] },
    tools: [
      defineTool({
        name: 'hello',
        description: 'Say hello',
        authority: 'readOnly',
        annotations: { readOnlyHint: true },
        run: () => ({ summary: { ok: true } }),
      }),
    ],
  });

  try {
    assert.equal(await runMcpCommand(['config', '--mode', 'app', '--client', 'zed', '--app', './my-app'], io), 0);
    const zedCfg = JSON.parse(chunks.join('')) as { context_servers: Record<string, unknown> };
    assert.ok(zedCfg.context_servers['mistri-app']);

    chunks.length = 0;
    assert.equal(await runMcpCommand(['inspect', bridge.url, '--header', `Authorization: Bearer ${bridge.token}`, '--json'], io), 0);
    const report = JSON.parse(chunks.join('')) as { protocolVersion: string; tools: Array<{ name: string }> };
    assert.equal(report.protocolVersion, MCP_LATEST_VERSION);
    assert.deepEqual(
      report.tools.map((t) => t.name),
      ['hello'],
    );
  } finally {
    await bridge.close();
  }
});
