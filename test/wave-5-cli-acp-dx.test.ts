import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createJsonRpcPeer } from '@mistriwork/engine/server/jsonrpc.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { runCompletionCommand } from '../packages/mistri/src/server/cli/completionCommand.js';
import { runTestCommand } from '../packages/mistri/src/server/cli/testInit.js';
import { compareSchemaParity, runMigrateCheckCommand } from '../packages/mistri/src/server/cli/migrateCheckCommand.js';
import { runPerfCommand } from '../packages/mistri/src/server/cli/perfCommand.js';
import { runAgent } from '../packages/mistri/src/server/cli/agentInit.js';
import { runMcpCommand } from '../packages/mistri/src/server/cli/mcpCommand.js';
import { createMistriAcpAgentSession } from '../packages/mistri/src/server/acp/acpAgentServer.js';
import { defineAgent } from '../packages/mistri/src/server/agents/agentPrimitives.js';
import type { AssistantModel } from '../packages/mistri/src/server/assistant/assistantModel.js';

describe('Wave 5 CLI, ACP, MCP, and DX upgrades', () => {
  it('mistri completion emits valid bash, zsh, and fish scripts and exits 2 on invalid shell', async () => {
    for (const shell of ['bash', 'zsh', 'fish'] as const) {
      let out = '';
      let err = '';
      const code = await runCompletionCommand(
        [shell],
        (t) => (out += t),
        (t) => (err += t),
      );
      assert.equal(code, 0, err);
      assert.match(out, /completion/);
      assert.match(out, /check/);
      assert.match(out, /migrate/);
    }
    let badErr = '';
    const badCode = await runCompletionCommand(
      ['tcsh'],
      () => {},
      (t) => (badErr += t),
    );
    assert.equal(badCode, 2);
    assert.match(badErr, /expected one of bash, zsh, fish/);
  });

  it('mistri test --filter that matches no test fails, and one that matches passes', async () => {
    // Node counts a file whose every test the pattern left out as one passing test: the run ended "pass 1", exit 0.
    const dir = mkdtempSync(join(tmpdir(), 'mistri-test-filter-'));
    try {
      mkdirSync(join(dir, 'tests'));
      writeFileSync(join(dir, 'tests', 'lending.test.ts'), "import { test } from 'node:test';\ntest('one loan', () => {});\n");
      const run = (filter: string) =>
        spawnSync(
          process.execPath,
          ['--import', 'tsx', 'packages/mistri/src/server/index.ts', 'test', 'run', '--app', dir, '--filter', filter],
          {
            encoding: 'utf8',
            /* Run from inside this suite, a child runner would report to it rather than run on its own. */
            env: { ...process.env, NODE_TEST_CONTEXT: undefined },
          },
        );
      const none = run('lending');
      assert.equal(none.status, 1, none.stdout + none.stderr);
      assert.match(none.stderr, /no test's name matches --filter "lending", so nothing ran/);
      const some = run('one');
      assert.equal(some.status, 0, some.stdout + some.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mistri test discovers app tests, wires env vars, forwards --filter and passthrough args', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-test-run-'));
    try {
      mkdirSync(join(dir, 'tests'));
      writeFileSync(join(dir, 'tests', 'smoke.test.ts'), 'export {};\n');
      writeFileSync(join(dir, 'mistri.json'), JSON.stringify({ connections: [] }));
      let captured: { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv } | undefined;
      const code = await runTestCommand(
        ['run', '--app', dir, '--config', join(dir, 'mistri.json'), '--filter', 'auth', '--', '--test-concurrency=1'],
        {
          runNodeTest: async (plan) => {
            captured = plan;
            return 0;
          },
        },
      );
      assert.equal(code, 0);
      assert.ok(captured);
      assert.equal(captured.cwd, dir);
      assert.equal(captured.env.MISTRI_TEST_APP, dir);
      assert.equal(captured.env.MISTRI_TEST_CONFIG, join(dir, 'mistri.json'));
      assert.ok(captured.args.includes('--test'));
      assert.ok(captured.args.includes('--test-name-pattern=auth'));
      assert.ok(captured.args.includes('--test-concurrency=1'));
      assert.ok(captured.args.some((a) => a.endsWith('smoke.test.ts')));

      const badCode = await runTestCommand(['--unknown-flag']);
      assert.equal(badCode, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compareSchemaParity checks cross-dialect types, nullability, PKs, FKs, and indexes', async () => {
    const sqliteSchema: DatabaseSchema = {
      dialect: 'sqlite',
      label: 'sqlite-primary',
      readAt: '2026-12-08T00:00:00Z',
      tables: [
        {
          id: 'orders',
          name: 'orders',
          schema: '',
          isView: false,
          indexed: ['id', 'customer_id'],
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'customer_id', type: 'INTEGER', nullable: false, primaryKey: false },
            { name: 'created_at', type: 'TEXT', nullable: false, primaryKey: false },
            { name: 'paid', type: 'INTEGER', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [
        {
          name: 'fk_orders_customer',
          from: { table: 'orders', columns: ['customer_id'] },
          to: { table: 'customers', columns: ['id'] },
        },
      ],
    };

    const compatiblePg: DatabaseSchema = {
      dialect: 'postgres',
      label: 'pg-compatible',
      readAt: '2026-12-08T00:00:00Z',
      tables: [
        {
          id: 'public.orders',
          name: 'orders',
          schema: 'public',
          isView: false,
          indexed: ['id', 'customer_id'],
          columns: [
            { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
            { name: 'customer_id', type: 'integer', nullable: false, primaryKey: false },
            { name: 'created_at', type: 'timestamptz', nullable: false, primaryKey: false },
            { name: 'paid', type: 'boolean', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [
        {
          name: 'orders_customer_id_fkey',
          from: { table: 'public.orders', columns: ['customer_id'] },
          to: { table: 'public.customers', columns: ['id'] },
        },
      ],
    };

    const okDiff = compareSchemaParity(sqliteSchema, compatiblePg);
    assert.equal(okDiff.ok, true);

    const driftedPg: DatabaseSchema = {
      dialect: 'postgres',
      label: 'pg-drifted',
      readAt: '2026-12-08T00:00:00Z',
      tables: [
        {
          id: 'public.orders',
          name: 'orders',
          schema: 'public',
          isView: false,
          indexed: ['id'],
          columns: [
            { name: 'id', type: 'bigint', nullable: false, primaryKey: false },
            { name: 'customer_id', type: 'text', nullable: true, primaryKey: false },
            { name: 'created_at', type: 'timestamptz', nullable: false, primaryKey: false },
            { name: 'paid', type: 'boolean', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };

    const badDiff = compareSchemaParity(sqliteSchema, driftedPg);
    assert.equal(badDiff.ok, false);
    assert.equal(badDiff.typeMismatches.length, 1);
    assert.equal(badDiff.nullabilityMismatches.length, 1);
    assert.equal(badDiff.primaryKeyMismatches.length, 1);
    assert.equal(badDiff.foreignKeyMismatches.length, 1);
    assert.equal(badDiff.indexMismatches.length, 1);

    // Invalid CLI args exit 2
    assert.equal(await runMigrateCheckCommand(['--bogus']), 2);
  });

  it('mistri perf exits 2 on invalid args and sends X-Mistri-As-Role when --as is set', async () => {
    assert.equal(await runPerfCommand(['--budget', 'abc', 'http://localhost:9999']), 2);
    assert.equal(await runPerfCommand(['--unknown']), 2);

    let seenHeader: string | undefined;
    const lines: string[] = [];
    const code = await runPerfCommand(
      ['--as', 'admin', '--budget', '2', 'http://localhost:9999/api/apps'],
      (l) => lines.push(l),
      async (_input, init) => {
        const hdrs = init?.headers as Record<string, string> | undefined;
        seenHeader = hdrs?.['x-mistri-as-role'];
        return new Response('[]', { status: 200, headers: { 'server-timing': 'db;dur=4;desc="flights=1"' } });
      },
    );
    assert.equal(code, 0);
    assert.equal(seenHeader, 'admin');
    assert.match(lines[0] ?? '', /^PASS/);
  });

  it('mistri agent init supports gemini/windsurf/zed and mistri agent status reports JSON status', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-agent-w5-'));
    try {
      let out = '';
      let err = '';
      const initCode = runAgent(
        ['init', '--dir', dir, '--tool', 'gemini,windsurf,zed'],
        (t) => (out += t),
        (t) => (err += t),
      );
      assert.equal(initCode, 0, err);
      assert.match(out, /\.gemini\/skills\/mistri \(gemini\): installed/);
      assert.match(out, /\.windsurf\/skills\/mistri \(windsurf\): installed/);
      assert.match(out, /\.agents\/skills\/mistri \(zed\): installed/);

      let statusOut = '';
      const statusCode = runAgent(
        ['status', '--dir', dir, '--json'],
        (t) => (statusOut += t),
        (t) => (err += t),
      );
      assert.equal(statusCode, 0, err);
      const parsed = JSON.parse(statusOut) as {
        agentsBlock: boolean;
        copies: Array<{ path: string; status: string }>;
      };
      assert.equal(parsed.agentsBlock, true);
      assert.equal(parsed.copies.find((c) => c.path === '.gemini/skills/mistri')?.status, 'current');
      assert.equal(parsed.copies.find((c) => c.path === '.windsurf/skills/mistri')?.status, 'current');
      assert.equal(parsed.copies.find((c) => c.path === '.claude/skills/mistri')?.status, 'not-installed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mistri mcp config supports codex TOML and cursor JSON formats', async () => {
    let codexOut = '';
    const codexCode = await runMcpCommand(['config', '--mode', 'app', '--client', 'codex', '--app', './my-app'], {
      stdout: { write: (c) => (codexOut += c) },
      stderr: { write: () => {} },
    });
    assert.equal(codexCode, 0);
    assert.match(codexOut, /\[mcp_servers\.mistri-app\]/);
    assert.match(codexOut, /command = "npx"/);
    assert.match(codexOut, /MISTRI_API_TOKEN/);

    let cursorOut = '';
    const cursorCode = await runMcpCommand(['config', '--mode', 'observe', '--client', 'cursor'], {
      stdout: { write: (c) => (cursorOut += c) },
      stderr: { write: () => {} },
    });
    assert.equal(cursorCode, 0);
    const parsed = JSON.parse(cursorOut) as { mcpServers: Record<string, { command: string }> };
    assert.equal(parsed.mcpServers['mistri-observe']?.command, 'npx');
  });

  it('ACP server supports sessionStoreDir persistence, session/set_config_option, and stdio MCP server tools', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'mistri-acp-store-'));
    try {
      // Tiny stdio MCP echo server script
      const mcpScript = join(storeDir, 'mock-mcp.mjs');
      writeFileSync(
        mcpScript,
        [
          "import { createInterface } from 'node:readline';",
          'const rl = createInterface({ input: process.stdin });',
          'rl.on("line", (line) => {',
          '  if (!line.trim()) return;',
          '  const msg = JSON.parse(line);',
          '  if (msg.method === "initialize") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-stdio", version: "1.0.0" } } }) + "\\n");',
          '  } else if (msg.method === "tools/list") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping tool", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] } }) + "\\n");',
          '  } else if (msg.method === "tools/call") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong-from-stdio" }] } }) + "\\n");',
          '  } else if (msg.id !== undefined) {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");',
          '  }',
          '});',
        ].join('\n'),
      );

      let calledStdioTool = false;
      let step = 0;
      const mockModel: AssistantModel = {
        async stream(req, sink) {
          step += 1;
          const hasPing = req.tools.some((t) => t.name === 'demo__ping');
          if (hasPing && step === 1) {
            return {
              content: [{ type: 'tool_use', id: 'c1', name: 'demo__ping', input: {} }],
              stopReason: 'tool_use',
              usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
            };
          }
          if (step > 1) calledStdioTool = true;
          const reply = step > 1 ? 'stdio-tool-worked' : 'hello-restored';
          if (typeof sink === 'function') sink(reply);
          else sink?.onText?.(reply);
          return {
            content: [{ type: 'text', text: reply }],
            stopReason: 'end_turn',
            usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
          };
        },
      };
      const agent = defineAgent({ id: 'test-acp', instructions: 'Test agent' });

      // Session 1: create, set config option, run prompt using stdio MCP tool
      const c2s1 = new PassThrough();
      const s2c1 = new PassThrough();
      const srv1 = createMistriAcpAgentSession({
        input: c2s1,
        output: s2c1,
        sessionStoreDir: storeDir,
        agent,
        model: mockModel,
      });
      const updates1: unknown[] = [];
      const cli1 = createJsonRpcPeer({
        input: s2c1,
        output: c2s1,
        onNotification: (_m, p) => {
          updates1.push(p);
        },
        onRequest: async () => ({}),
      });

      await cli1.request('initialize', { protocolVersion: 1 });
      const created = (await cli1.request('session/new', {
        cwd: storeDir,
        mcpServers: [{ name: 'demo', command: process.execPath, args: [mcpScript] }],
      })) as { sessionId: string; configOptions: Array<{ id: string; currentValue: string }> };
      assert.ok(created.sessionId);
      assert.equal(created.configOptions.find((o) => o.id === 'effort')?.currentValue, 'medium');

      const cfgRes = (await cli1.request('session/set_config_option', {
        sessionId: created.sessionId,
        configId: 'effort',
        value: 'high',
      })) as { configOptions: Array<{ id: string; currentValue: string }> };
      assert.equal(cfgRes.configOptions.find((o) => o.id === 'effort')?.currentValue, 'high');

      await cli1.request('session/set_config_option', {
        sessionId: created.sessionId,
        configId: 'mode',
        value: 'auto',
      });

      const promptRes = (await cli1.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'Ping the stdio MCP tool' }],
      })) as { stopReason: string };
      assert.equal(promptRes.stopReason, 'end_turn');
      assert.equal(calledStdioTool, true);

      cli1.close();
      srv1.close();
      await srv1.closed;

      // Session 2 (fresh server instance): session/load restores mode, effort, and history from disk!
      const c2s2 = new PassThrough();
      const s2c2 = new PassThrough();
      const srv2 = createMistriAcpAgentSession({
        input: c2s2,
        output: s2c2,
        sessionStoreDir: storeDir,
      });
      const replayedUpdates: Array<{ update?: { sessionUpdate?: string; content?: { text?: string } } }> = [];
      const cli2 = createJsonRpcPeer({
        input: s2c2,
        output: c2s2,
        onNotification: (_m, p) => {
          replayedUpdates.push(p as { update?: { sessionUpdate?: string; content?: { text?: string } } });
        },
        onRequest: async () => ({}),
      });

      await cli2.request('initialize', { protocolVersion: 1 });
      const loaded = (await cli2.request('session/load', { sessionId: created.sessionId, cwd: storeDir })) as {
        modes: { currentModeId: string };
        configOptions: Array<{ id: string; currentValue: string }>;
      };
      assert.equal(loaded.modes.currentModeId, 'auto');
      assert.equal(loaded.configOptions.find((o) => o.id === 'effort')?.currentValue, 'high');
      assert.ok(
        replayedUpdates.some((u) => u.update?.sessionUpdate === 'agent_message_chunk' && u.update.content?.text === 'stdio-tool-worked'),
      );

      cli2.close();
      srv2.close();
      await srv2.closed;
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }
  });
});
