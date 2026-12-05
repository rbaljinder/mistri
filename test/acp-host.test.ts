/**
 * End-to-end tests for `@mistriwork/acp`:
 * - Safe child environment allowlisting (`buildSafeChildEnv`)
 * - Full ACP v1 client lifecycle over bidirectional streams (`initialize`, `authenticate`,
 *   `session/new` with scoped Mistri MCP bridge, `session/prompt`, `session/update` folding
 *   into Mistri `AgentEvent`s, `session/request_permission` routed through `PermissionBroker`,
 *   `fs/*` & `terminal/*` routed through `SandboxAdapter`, `session/set_mode`, `session/cancel`)
 * - `createAcpAgentRuntime` implementing Mistri's `ExternalAgentRuntime` seam
 * - `createStdioMcpClient` speaking MCP over a real managed child process (Node script)
 * - CLI presets (`claudeCodeAcp`, `codexAcp`, `geminiAcp`)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createJsonRpcPeer } from '@mistriwork/engine/server/jsonrpc.js';
import { createPermissionBroker, defineTool, type AgentEvent, type SandboxAdapter } from '@mistriwork/mistri/agents';
import { createMcpClient, createScopedMcpBridge } from '@mistriwork/mistri/mcp';
import {
  ACP_PROTOCOL_VERSION,
  buildSafeChildEnv,
  claudeCodeAcp,
  codexAcp,
  createAcpAgentRuntime,
  createAcpClient,
  createStdioMcpClient,
  geminiAcp,
} from '@mistriwork/acp';

test('buildSafeChildEnv strips Mistri secrets and nested CLI flags while preserving allowlisted vars', () => {
  const env = buildSafeChildEnv({
    sourceEnv: {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      LC_ALL: 'en_US.UTF-8',
      BETTER_AUTH_SECRET: 'super-secret',
      MISTRI_API_TOKEN: 'tok_secret',
      DATABASE_URL: 'postgres://secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      CLAUDECODE: '1',
      CUSTOM_OPT: 'yes',
    },
    passThroughEnv: ['CUSTOM_OPT'],
    extraEnv: { WORKTREE_ID: 'wt_42' },
  });

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/dev');
  assert.equal(env.LC_ALL, 'en_US.UTF-8');
  assert.equal(env.CUSTOM_OPT, 'yes');
  assert.equal(env.WORKTREE_ID, 'wt_42');
  assert.equal(env.NODE_NO_WARNINGS, '1');
  assert.equal(env.BETTER_AUTH_SECRET, undefined);
  assert.equal(env.MISTRI_API_TOKEN, undefined);
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDECODE, undefined);
});

test('createAcpAgentRuntime wires ACP v1, SandboxAdapter, PermissionBroker, and Mistri scoped MCP bridge end-to-end', async () => {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const files = new Map<string, string>([['app.ts', 'export const v = 1;\n']]);
  const sandbox: SandboxAdapter = {
    async readFile(path) {
      const text = files.get(path);
      if (text === undefined) throw new Error(`Missing ${path}`);
      return text;
    },
    async writeFile(path, content) {
      files.set(path, content);
    },
    async exec(command) {
      return { exitCode: 0, stdout: `ran:${command}`, stderr: '' };
    },
  };

  // Expose a Mistri domain tool over a scoped loopback MCP bridge to hand into ACP session/new.mcpServers!
  const postProgress = defineTool({
    name: 'post_progress',
    description: 'Post task progress to Herder.',
    authority: 'readOnly',
    annotations: { readOnlyHint: true },
    input: { note: { type: 'string', required: true } },
    async run(input, ctx) {
      return { summary: { saved: true, by: ctx.principal.accountId, note: input.note } };
    },
  });
  const bridge = await createScopedMcpBridge({
    name: 'herder',
    principal: { accountId: 'u_dev', roles: ['operator'] },
    tools: [postProgress],
  });

  const receivedMcpServers: unknown[] = [];
  let negotiatedMode = 'ask';

  // Fake ACP agent peer over the in-memory streams!
  const agentPeer = createJsonRpcPeer({
    input: clientToAgent,
    output: agentToClient,
    onRequest: async (method, params) => {
      if (method === 'initialize') {
        assert.equal(params.protocolVersion, ACP_PROTOCOL_VERSION);
        return {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
          authMethods: [{ id: 'cli', name: 'CLI login' }],
        };
      }
      if (method === 'authenticate') {
        return {};
      }
      if (method === 'session/new') {
        receivedMcpServers.push(...((params.mcpServers as unknown[]) ?? []));
        return {
          sessionId: 'acp_sess_1',
          modes: {
            currentModeId: 'ask',
            availableModes: [
              { id: 'plan', name: 'Plan' },
              { id: 'ask', name: 'Ask' },
              { id: 'auto', name: 'Auto' },
            ],
          },
        };
      }
      if (method === 'session/set_mode') {
        negotiatedMode = String(params.modeId);
        agentPeer.notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: negotiatedMode },
        });
        return {};
      }
      if (method === 'session/prompt') {
        const sid = String(params.sessionId);
        // 1. Emit thought + plan
        agentPeer.notify('session/update', {
          sessionId: sid,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting app.ts...' } },
        });
        agentPeer.notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'plan',
            entries: [
              { content: 'Read app.ts', status: 'completed', priority: 'high' },
              { content: 'Update app.ts', status: 'in_progress', priority: 'high' },
            ],
          },
        });
        // 2. Call client fs/read_text_file via SandboxAdapter
        const readRes = await agentPeer.request<{ content: string }>('fs/read_text_file', { sessionId: sid, path: 'app.ts' });
        assert.equal(readRes.content, 'export const v = 1;\n');

        // 3. Emit tool_call + request human permission via session/request_permission!
        agentPeer.notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_edit_1',
            title: 'Edit app.ts',
            kind: 'edit',
            status: 'pending',
            rawInput: { path: 'app.ts' },
          },
        });
        const permRes = await agentPeer.request<{ outcome: { outcome: string; optionId?: string } }>('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'tc_edit_1', title: 'Edit app.ts', kind: 'edit', rawInput: { path: 'app.ts' } },
          options: [
            { optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt_deny', name: 'Reject', kind: 'reject_once' },
          ],
        });
        assert.equal(permRes.outcome.outcome, 'selected');
        assert.equal(permRes.outcome.optionId, 'opt_allow');

        // 4. Write file + run terminal via SandboxAdapter
        await agentPeer.request('fs/write_text_file', { sessionId: sid, path: 'app.ts', content: 'export const v = 2;\n' });
        const term = await agentPeer.request<{ terminalId: string }>('terminal/create', {
          sessionId: sid,
          command: 'mistri',
          args: ['check'],
        });
        const exit = await agentPeer.request<{ exitCode: number }>('terminal/wait_for_exit', { terminalId: term.terminalId });
        assert.equal(exit.exitCode, 0);
        const out = await agentPeer.request<{ output: string }>('terminal/output', { terminalId: term.terminalId });
        assert.match(out.output, /ran:mistri check/);
        await agentPeer.request('terminal/release', { terminalId: term.terminalId });

        // 5. Call back into the injected Mistri Scoped MCP Bridge!
        const injected = receivedMcpServers[0] as { url: string; headers: Array<{ name: string; value: string }> };
        const mcp = createMcpClient({
          url: injected.url,
          headers: Object.fromEntries(injected.headers.map((h) => [h.name, h.value])),
        });
        const mcpRes = await mcp.callTool('post_progress', { note: 'Updated app.ts to v2' });
        assert.equal(mcpRes.isError, false);
        assert.deepEqual(mcpRes.structuredContent, { saved: true, by: 'u_dev', note: 'Updated app.ts to v2' });
        await mcp.close();

        // 6. Emit diff + tool_call_update + final message
        agentPeer.notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_edit_1',
            status: 'completed',
            content: [{ type: 'diff', path: 'app.ts', oldText: 'export const v = 1;\n', newText: 'export const v = 2;\n' }],
          },
        });
        agentPeer.notify('session/update', {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Updated app.ts to v2.' } },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  });

  const events: AgentEvent[] = [];
  const broker = createPermissionBroker({
    mode: 'ask',
    // Auto-approve fs/terminal sandbox callbacks in this test after the main edit prompt resolves:
    onRequest: async (req) => {
      if (req.toolName === 'fs/write_text_file' || req.toolName === 'terminal/create') {
        return { outcome: 'allow_once', decidedBy: 'u_dev' };
      }
      // Leave the ACP session/request_permission pending so we prove mid-turn suspend/resume!
      return undefined;
    },
  });

  const runtime = createAcpAgentRuntime({
    id: 'mock-coder',
    streams: { input: agentToClient, output: clientToAgent },
    mcpServers: [bridge.mcpServerConfig],
    authMethodId: 'cli',
  });

  try {
    const turnPromise = runtime.prompt('Bump v to 2', {
      principal: { accountId: 'u_dev', roles: ['operator'] },
      cwd: '/tmp/worktree',
      mode: 'ask',
      permissions: broker,
      sandbox,
      emit: (e) => events.push(e),
    });

    while (broker.listPending().length === 0) await new Promise((r) => setTimeout(r, 5));
    const pending = broker.listPending()[0]!;
    assert.equal(pending.title, 'Edit app.ts');
    broker.resolve(pending.id, { outcome: 'allow_once', decidedBy: 'u_dev' });

    const result = await turnPromise;
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(result.text, 'Updated app.ts to v2.');
    assert.equal(result.reasoning[0]?.text, 'Inspecting app.ts...');
    assert.equal(files.get('app.ts'), 'export const v = 2;\n');
    assert.equal(receivedMcpServers.length, 1);
    assert.ok(events.some((e) => e.event === 'plan'));
    assert.ok(events.some((e) => e.event === 'diff'));
    assert.ok(events.some((e) => e.event === 'permission_request'));
    assert.ok(events.some((e) => e.event === 'permission_resolved'));
    assert.ok(events.some((e) => e.event === 'tool_call'));
    assert.ok(events.some((e) => e.event === 'tool_call_update'));

    await runtime.setMode!('plan');
    assert.equal(negotiatedMode, 'plan');
  } finally {
    await runtime.close!();
    agentPeer.close();
    clientToAgent.end();
    agentToClient.end();
    await bridge.close();
  }
});

test('createStdioMcpClient speaks MCP over a real managed child subprocess', async () => {
  const script = `
    import { createInterface } from 'node:readline';
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      if (msg.method === 'server/discover') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2026-07-28', serverInfo: { name: 'stdio-echo', version: '1.0.0' }, capabilities: { tools: {} } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo text', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + msg.params.arguments.text }], isError: false } }) + '\\n');
      }
    });
  `;
  const client = createStdioMcpClient({
    command: process.execPath,
    args: ['--input-type=module', '-e', script],
  });
  try {
    const info = await client.connect();
    assert.equal(info.serverInfo?.name, 'stdio-echo');
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['echo'],
    );
    const call = await client.callTool('echo', { text: 'hello mistri' });
    assert.equal(call.text, 'echo:hello mistri');
  } finally {
    await client.close();
  }
});

test('ACP presets construct valid runtimes without spawning eagerly', async () => {
  const claude = claudeCodeAcp({ cwd: '/tmp' });
  const codex = codexAcp({ cwd: '/tmp', configOverrides: { model: 'o3' } });
  const gemini = geminiAcp({ cwd: '/tmp' });
  assert.equal(claude.id, 'claude-code');
  assert.equal(codex.id, 'codex');
  assert.equal(gemini.id, 'gemini');
  assert.equal(claude.kind, 'acp');
  assert.equal(claude.getClient(), undefined);
  await Promise.all([claude.close?.(), codex.close?.(), gemini.close?.()]);
});

test('createAcpClient refuses writes when no PermissionBroker is supplied', async () => {
  const a = new PassThrough();
  const b = new PassThrough();
  const client = createAcpClient({ streams: { input: b, output: a } });
  const agentPeer = createJsonRpcPeer({ input: a, output: b });
  try {
    const res = await agentPeer.request<{ outcome: { outcome: string; optionId?: string } }>('session/request_permission', {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc1', title: 'Delete all', kind: 'delete' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Deny', kind: 'reject_once' },
      ],
    });
    assert.equal(res.outcome.optionId, 'no');
  } finally {
    await client.close();
    agentPeer.close();
    a.end();
    b.end();
  }
});
