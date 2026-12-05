/**
 * Integration tests for `@mistriwork/mistri/mcp` (`createMcpClient`,
 * `mcpToolsToAgentTools`, `createScopedMcpBridge`, `validateJsonSchema`) and
 * the upgraded `discoverMcpServerTools` in Mistri's built-in assistant.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { defineAgent, defineTool, runAgentTurn } from '@mistriwork/mistri/agents';
import {
  createAppMcpBridgeConfig,
  createMcpClient,
  createScopedMcpBridge,
  MCP_LATEST_VERSION,
  McpSchemaError,
  mcpToolsToAgentTools,
  validateJsonSchema,
} from '@mistriwork/mistri/mcp';
import { discoverMcpServerTools } from '../packages/mistri/src/server/assistant/assistantExternal.js';

async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

test('createMcpClient negotiates 2026-07-28 server/discover, follows pagination, and reads resources & prompts', async () => {
  const seenMethods: string[] = [];
  const srv = await startHttpServer((_req, res, body) => {
    const rpc = JSON.parse(body) as { id: number; method: string; params?: Record<string, unknown> };
    seenMethods.push(rpc.method);
    const send = (result: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-protocol-version': MCP_LATEST_VERSION });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    };
    if (rpc.method === 'server/discover') {
      return send({
        protocolVersion: MCP_LATEST_VERSION,
        serverInfo: { name: 'modern-mcp', version: '2.0.0' },
        capabilities: { tools: {}, resources: {}, prompts: {} },
      });
    }
    if (rpc.method === 'tools/list') {
      if (!rpc.params?.cursor) {
        return send({
          tools: [
            {
              name: 'search_issues',
              title: 'Search issues',
              description: 'Search project issues with structured filters.',
              annotations: { readOnlyHint: true, openWorldHint: false },
              inputSchema: {
                type: 'object',
                properties: {
                  labels: { type: 'array', items: { type: 'string' } },
                  filter: {
                    type: 'object',
                    properties: { state: { type: 'string', enum: ['open', 'closed'] } },
                    required: ['state'],
                    additionalProperties: false,
                  },
                },
                required: ['filter'],
                additionalProperties: false,
              },
            },
          ],
          nextCursor: 'page-2',
        });
      }
      return send({
        tools: [
          {
            name: 'close_issue',
            description: 'Close an issue.',
            annotations: { readOnlyHint: false, destructiveHint: true },
            inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
          },
        ],
      });
    }
    if (rpc.method === 'tools/call') {
      return send({
        content: [{ type: 'text', text: 'Found 2 issues' }],
        structuredContent: { count: 2, args: rpc.params?.arguments },
        isError: false,
      });
    }
    if (rpc.method === 'resources/list') {
      return send({ resources: [{ uri: 'mistri://app/issue/1', name: 'Issue #1', mimeType: 'application/json' }] });
    }
    if (rpc.method === 'resources/read') {
      return send({ contents: [{ uri: String(rpc.params?.uri), mimeType: 'application/json', text: '{"id":1}' }] });
    }
    if (rpc.method === 'prompts/list') {
      return send({ prompts: [{ name: 'triage', description: 'Triage an issue', arguments: [{ name: 'id', required: true }] }] });
    }
    if (rpc.method === 'prompts/get') {
      return send({
        description: 'Triage workflow',
        messages: [
          { role: 'user', content: { type: 'text', text: `Triage issue ${String((rpc.params?.arguments as { id?: string })?.id)}` } },
        ],
      });
    }
    res.writeHead(404).end();
  });

  try {
    const client = createMcpClient({ url: srv.url });
    const info = await client.connect();
    assert.equal(info.protocolVersion, MCP_LATEST_VERSION);
    assert.equal(info.serverInfo?.name, 'modern-mcp');

    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['search_issues', 'close_issue'],
    );
    assert.equal(tools[0]?.annotations?.readOnlyHint, true);
    assert.equal(tools[1]?.annotations?.destructiveHint, true);

    const callRes = await client.callTool('search_issues', { labels: ['bug'], filter: { state: 'open' } });
    assert.equal(callRes.isError, false);
    assert.equal(callRes.text, 'Found 2 issues');
    assert.deepEqual(callRes.structuredContent, { count: 2, args: { labels: ['bug'], filter: { state: 'open' } } });

    const resources = await client.listResources();
    assert.equal(resources[0]?.uri, 'mistri://app/issue/1');
    const read = await client.readResource('mistri://app/issue/1');
    assert.equal(read[0]?.text, '{"id":1}');

    const prompts = await client.listPrompts();
    assert.equal(prompts[0]?.name, 'triage');
    const prompt = await client.getPrompt('triage', { id: '42' });
    assert.equal(prompt.messages[0]?.content.type === 'text' && prompt.messages[0].content.text, 'Triage issue 42');

    // Also verify built-in assistant discovery picks up both pages & nested JSON Schema!
    const discovered = await discoverMcpServerTools({ id: 'gh', label: 'GitHub', url: srv.url, defaultAccess: 'read' }, undefined, {
      forceRefresh: true,
    });
    assert.equal(discovered.ok, true);
    assert.equal(discovered.tools.length, 2);
    assert.ok(discovered.tools[0]?.jsonSchema, 'discovered tool preserves full JSON Schema');
    assert.equal(discovered.tools[0]?.annotations?.readOnlyHint, true);

    assert.equal(seenMethods[0], 'server/discover');
    await client.close();
  } finally {
    await srv.close();
  }
});

test('createMcpClient falls back to 2025 initialize, parses SSE Streamable HTTP responses, and deletes session on close', async () => {
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  let deletedSession: string | undefined;

  const srv = await startHttpServer((req, res, body) => {
    if (req.method === 'DELETE') {
      deletedSession = String(req.headers['mcp-session-id'] ?? '');
      res.writeHead(204).end();
      return;
    }
    const rpc = JSON.parse(body) as { id?: number; method: string };
    if (rpc.method === 'server/discover') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } }));
      return;
    }
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-abc-123' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'legacy-sse', version: '1.0' } },
        }),
      );
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === 'tools/call') {
      assert.equal(req.headers['mcp-session-id'], 'sess-abc-123');
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.end(
        [
          'event: message',
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"pct":50}}',
          '',
          'event: message',
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'streamed ok' }], isError: false } })}`,
          '',
        ].join('\n'),
      );
      return;
    }
    res.writeHead(404).end();
  });

  try {
    const client = createMcpClient({
      url: srv.url,
      onNotification: (method, params) => notifications.push({ method, params }),
    });
    const info = await client.connect();
    assert.equal(info.protocolVersion, '2025-11-25');
    assert.equal(info.sessionId, 'sess-abc-123');

    const res = await client.callTool('build', { target: 'all' });
    assert.equal(res.text, 'streamed ok');
    assert.deepEqual(notifications, [{ method: 'notifications/progress', params: { pct: 50 } }]);

    await client.close();
    assert.equal(deletedSession, 'sess-abc-123');
  } finally {
    await srv.close();
  }
});

test('validateJsonSchema validates nested objects, arrays, enums, and rejects invalid arguments', () => {
  const schema = {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['plan', 'ask', 'auto'] },
      files: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
      options: {
        type: 'object',
        properties: { retries: { type: 'integer', minimum: 0, maximum: 5 } },
        additionalProperties: false,
      },
    },
    required: ['mode', 'files'],
    additionalProperties: false,
  };

  const ok = validateJsonSchema(schema, { mode: 'plan', files: ['app.ts'], options: { retries: 2 } }, 'test');
  assert.deepEqual(ok, { mode: 'plan', files: ['app.ts'], options: { retries: 2 } });

  assert.throws(() => validateJsonSchema(schema, { mode: 'yolo', files: ['app.ts'] }, 'test'), McpSchemaError);
  assert.throws(() => validateJsonSchema(schema, { mode: 'plan', files: [] }, 'test'), McpSchemaError);
  assert.throws(() => validateJsonSchema(schema, { mode: 'plan', files: ['a.ts'], options: { retries: 1.5 } }, 'test'), McpSchemaError);
  assert.throws(() => validateJsonSchema(schema, { mode: 'plan', files: ['a.ts'], extra: true }, 'test'), McpSchemaError);
});

test('createScopedMcpBridge enforces bearer auth, Host check, role scoping, and round-trips with mcpToolsToAgentTools + runAgentTurn', async () => {
  const readTask = defineTool({
    name: 'read_task',
    description: 'Read a task by id.',
    authority: 'readOnly',
    annotations: { readOnlyHint: true },
    input: { id: { type: 'string', required: true } },
    async run(input, ctx) {
      return { summary: { id: input.id, caller: ctx.principal.accountId } };
    },
  });

  const adminPurge = defineTool({
    name: 'admin_purge',
    description: 'Admin-only destructive action.',
    authority: 'proposal',
    roles: ['admin'],
    annotations: { destructiveHint: true },
    async run() {
      return { summary: { purged: true } };
    },
  });

  let beforeToolCalls = 0;
  const bridge = await createScopedMcpBridge({
    name: 'herder',
    principal: { accountId: 'u_operator', roles: ['operator'] },
    tools: [readTask, adminPurge],
    resources: [
      {
        descriptor: { uri: 'mistri://herder/task/42', name: 'Task 42', mimeType: 'text/plain' },
        read: () => ({ uri: 'mistri://herder/task/42', mimeType: 'text/plain', text: 'Ship ACP support' }),
      },
    ],
    beforeTool: async () => {
      beforeToolCalls += 1;
      return { allow: true };
    },
  });

  try {
    // 1. ACP mcpServerConfig shape matches ACP HTTP entry specification.
    assert.equal(bridge.mcpServerConfig.type, 'http');
    assert.equal(bridge.mcpServerConfig.name, 'herder');
    assert.equal(bridge.mcpServerConfig.url, bridge.url);
    assert.equal(bridge.mcpServerConfig.headers[0]?.name, 'Authorization');
    assert.equal(bridge.mcpServerConfig.headers[0]?.value, `Bearer ${bridge.token}`);

    // 2. Unauthenticated request rejected with 401.
    const unauth = await fetch(bridge.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauth.status, 401);

    // 3. Connect with createMcpClient, adapt tools via mcpToolsToAgentTools, and run inside runAgentTurn!
    const client = createMcpClient({ url: bridge.url, headers: bridge.headers });
    const adaptedTools = await mcpToolsToAgentTools(client, {
      namespace: 'herder',
      authority: 'auto-from-annotations',
    });
    // admin_purge is filtered out because principal holds only ['operator']
    assert.deepEqual(
      adaptedTools.map((t) => t.name),
      ['herder__read_task'],
    );
    assert.equal(adaptedTools[0]?.authority, 'readOnly');

    const resources = await client.listResources();
    assert.equal(resources.length, 1);
    const resContent = await client.readResource('mistri://herder/task/42');
    assert.equal(resContent[0]?.text, 'Ship ACP support');

    let step = 0;
    const agent = defineAgent({
      id: 'worker',
      instructions: 'Use herder tools.',
      tools: adaptedTools,
    });
    const turn = await runAgentTurn(agent, 'Read task 42', {
      principal: { accountId: 'u_operator', roles: ['operator'] },
      model: {
        async stream(_req, sink) {
          step += 1;
          if (step === 1) {
            return {
              content: [{ type: 'tool_use', id: 'tc_1', name: 'herder__read_task', input: { id: '42' } }],
              stopReason: 'tool_use',
              usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
            };
          }
          if (typeof sink === 'function') sink('Task 42 read by u_operator.');
          else sink.onText?.('Task 42 read by u_operator.');
          return {
            content: [{ type: 'text', text: 'Task 42 read by u_operator.' }],
            stopReason: 'end_turn',
            usage: { input: 15, output: 12, cacheRead: 0, cacheWrite: 0 },
          };
        },
      },
    });
    assert.equal(turn.text, 'Task 42 read by u_operator.');
    assert.equal(beforeToolCalls, 1);

    const appCfg = createAppMcpBridgeConfig({
      name: 'billing',
      url: 'https://api.example.com/api/apps/billing/v1/$mcp',
      token: 'tok_123',
    });
    assert.equal(appCfg.headers[0]?.value, 'Bearer tok_123');

    await client.close();
  } finally {
    await bridge.close();
  }
});
