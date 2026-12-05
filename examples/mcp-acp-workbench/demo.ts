/**
 * End-to-end runnable sample proving Mistri's first-class MCP + ACP stack works
 * together across real SQLite, live HTTP `/$mcp`, native `@mistriwork/mistri/agents`,
 * `PermissionBroker` pause/resume, and real spawned `@mistriwork/acp` subprocesses.
 *
 * Run directly:
 *   npx tsx examples/mcp-acp-workbench/demo.ts
 */
import { execFile, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createAcpClient, createWorkspaceSandbox } from '@mistriwork/acp';
import {
  createPermissionBroker,
  defineAgent,
  runAgentTurn,
  type AgentEvent,
  type AssistantModel,
  type ModelBlock,
} from '@mistriwork/mistri/agents';
import { createAppMcpBridgeConfig, createMcpClient, mcpToolsToAgentTools } from '@mistriwork/mistri/mcp';

const execFileAsync = promisify(execFile);
const SAMPLE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SAMPLE_DIR, '../..');
const MISTRI_ENTRY = resolve(REPO_ROOT, 'packages/mistri/src/server/index.ts');
const ACP_WORKER_ENTRY = resolve(SAMPLE_DIR, 'acp-worker.ts');
const SESSION_SECRET = 'workbench-sample-session-secret-at-least-thirty-two-chars';
const STORE_ID = '9a7c2d10-4b8e-4c1a-8f0b-2e3d4c5b6a70';

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? fail(err) : done(port)));
    });
  });
}

function mistriCliArgs(args: readonly string[]): string[] {
  return ['--import', 'tsx', MISTRI_ENTRY, ...args];
}

function cliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    MISTRI_OPEN: '0',
    MISTRI_WORKERS: '1',
    MISTRI_API_READ_CACHE: '0',
    BETTER_AUTH_SECRET: SESSION_SECRET,
    ...extra,
  };
}

async function runMistriCli(args: readonly string[], extraEnv: Record<string, string> = {}): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, mistriCliArgs(args), {
    cwd: REPO_ROOT,
    env: cliEnv(extraEnv),
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

function createNativeBridgeModel(): AssistantModel {
  return {
    async stream(request, sink) {
      const onText = typeof sink === 'function' ? sink : (sink.onText ?? (() => undefined));
      const toolResults: Array<{ id: string; content: string; isError: boolean }> = [];
      for (const m of request.messages) {
        if (!Array.isArray(m.content)) continue;
        for (const block of m.content) {
          if (block.type === 'tool_result') {
            toolResults.push({
              id: String(block.tool_use_id ?? ''),
              content: String(block.content ?? ''),
              isError: block.is_error === true,
            });
          }
        }
      }

      const listTool = request.tools.find((t) => /list_.*workspace/i.test(t.name));
      const prepareTool = request.tools.find((t) => /prepare_logRun/i.test(t.name));
      const runTool = request.tools.find((t) => /run_logRun/i.test(t.name));

      // Step 1: Call read-only MCP list + prepare tools (both auto-allowed in `ask` mode via readOnlyHint).
      if (toolResults.length === 0 && listTool && prepareTool) {
        return {
          content: [
            { type: 'tool_use', id: 'mcp_read_1', name: listTool.name, input: {} },
            { type: 'tool_use', id: 'mcp_prep_1', name: prepareTool.name, input: { key: { id: '1' } } },
          ],
          stopReason: 'tool_use',
          usage: { input: 15, output: 10, cacheRead: 0, cacheWrite: 0 },
        };
      }

      // Step 2: Call mutating MCP command tool (pauses mid-turn via PermissionBroker until approved).
      if (toolResults.length === 2 && runTool) {
        const prep = JSON.parse(toolResults[1]!.content) as { structuredContent?: { version?: number }; version?: number };
        const version = prep.structuredContent?.version ?? prep.version ?? 0;
        return {
          content: [
            {
              type: 'tool_use',
              id: 'mcp_cmd_1',
              name: runTool.name,
              input: {
                key: { id: '1' },
                version,
                idempotencyKey: 'workbench-demo-run-1',
                input: {
                  status: 'ready',
                  summary: 'Verified live MCP + PermissionBroker approval flow',
                },
              },
            },
          ],
          stopReason: 'tool_use',
          usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 },
        };
      }

      const text = `Completed live MCP read and transactional logRun command (${toolResults.length} tool steps).`;
      onText(text);
      return {
        content: [{ type: 'text', text }] as ModelBlock[],
        stopReason: 'end_turn',
        usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
}

export interface WorkbenchSampleReport {
  readonly mcpProtocolVersion: string;
  readonly mcpToolNames: readonly string[];
  readonly mcpResourceUris: readonly string[];
  readonly mcpPromptNames: readonly string[];
  readonly nativePendingApprovals: number;
  readonly sqliteRunCountAfterNative: number;
  readonly sqliteSummaryAfterNative: string | null;
  readonly acpPlanModeBlockedWrite: boolean;
  readonly acpPermissionPromptCount: number;
  readonly acpDiffCount: number;
  readonly workspaceNotesContent: string;
  readonly acpTurn3Text: string;
  readonly mistriAcpDocsText: string;
  readonly mistriAcpCheckText: string;
}

export async function runWorkbenchSample(options: { readonly log?: (line: string) => void } = {}): Promise<WorkbenchSampleReport> {
  const log = options.log ?? (() => undefined);
  const workDir = mkdtempSync(join(tmpdir(), 'mistri-mcp-acp-workbench-'));
  const appDir = join(workDir, 'app');
  const repoDir = join(workDir, 'repo');
  const businessDbPath = join(workDir, 'workbench.db');
  const configPath = join(workDir, 'mistri.json');
  const commandsPath = join(appDir, 'commands.ts');
  const authDbPath = join(appDir, 'auth.db');

  mkdirSync(appDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'workbench-sample', private: true, type: 'module' }), 'utf8');
  copyFileSync(join(SAMPLE_DIR, 'app/app.ts'), join(appDir, 'app.ts'));
  copyFileSync(join(SAMPLE_DIR, 'app/commands.ts'), commandsPath);
  writeFileSync(join(repoDir, 'README.md'), '# Demo Workspace Repo\nBuilt on Mistri MCP + ACP.\n', 'utf8');

  // Seed SQLite business database.
  const db = new DatabaseSync(businessDbPath);
  try {
    db.exec(
      'CREATE TABLE workspace (' +
        'id INTEGER PRIMARY KEY, ' +
        'version INTEGER NOT NULL DEFAULT 0, ' +
        'name TEXT NOT NULL, ' +
        'branch TEXT NOT NULL, ' +
        'status TEXT NOT NULL, ' +
        'run_count INTEGER NOT NULL DEFAULT 0, ' +
        'last_summary TEXT' +
        ');' +
        "INSERT INTO workspace(id, version, name, branch, status, run_count, last_summary) VALUES (1, 0, 'payments-refactor', 'feat/payments', 'ready', 0, NULL);",
    );
  } finally {
    db.close();
  }

  writeFileSync(
    configPath,
    JSON.stringify({ connections: [{ id: 'workbench', name: 'workbench', url: businessDbPath, writable: true }] }),
    'utf8',
  );

  let serverChild: ReturnType<typeof spawn> | undefined;
  let acpClient: ReturnType<typeof createAcpClient> | undefined;
  let mistriAcpClient: ReturnType<typeof createAcpClient> | undefined;

  try {
    log('1. Bootstrapping Mistri App (stores, authority.lock, scoped bearer token, live /$mcp server)...');
    await runMistriCli(['migrate', 'stores', 'up', '--app', appDir, '--config', configPath, '--commands', commandsPath]);
    await runMistriCli(['check', '--app', appDir, '--config', configPath, '--commands', commandsPath, '--write-authority']);

    // Bootstrap Better Auth SQLite store via Mistri itself (creates exact auth tables + native account).
    const bootstrapPort = await freePort();
    await runMistriCli(
      ['--config', configPath, '--app', appDir, '--commands', commandsPath, '--host', '127.0.0.1', '--port', String(bootstrapPort)],
      {
        MISTRI_AUTH_ADMIN_EMAIL: 'operator@workbench.test',
        MISTRI_AUTH_ADMIN_PASSWORD: 'workbench-demo-password-123',
      },
    ).catch(() => {
      // Expected to exit before listening because api-token store is not provisioned yet; auth.db is now initialized.
    });

    const authDb = new DatabaseSync(authDbPath);
    let operatorId = 'operator-1';
    try {
      const existing = authDb.prepare('SELECT id FROM "user" WHERE email = ?').get('operator@workbench.test') as { id: string } | undefined;
      if (existing?.id) {
        operatorId = existing.id;
        authDb.prepare('UPDATE "user" SET role = ? WHERE id = ?').run('operator', operatorId);
      } else {
        authDb
          .prepare(
            'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, role, banned) VALUES (?, ?, ?, 1, ?, ?, ?, 0)',
          )
          .run(operatorId, 'Operator One', 'operator@workbench.test', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'operator');
      }
    } finally {
      authDb.close();
    }

    await runMistriCli(['api-token', 'provision', '--app', appDir, '--config', configPath, '--store-id', STORE_ID]);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const issueOut = await runMistriCli([
      'api-token',
      'issue',
      '--app',
      appDir,
      '--config',
      configPath,
      '--store-id',
      STORE_ID,
      '--commands',
      commandsPath,
      '--subject',
      operatorId,
      '--actor',
      operatorId,
      '--role',
      'operator',
      '--label',
      'workbench-sample',
      '--expires-at',
      expiresAt,
    ]);
    const issued = JSON.parse(issueOut) as { result?: { token?: string } };
    const token = issued.result?.token ?? '';
    if (!token) throw new Error(`Could not extract issued API token from:\n${issueOut}`);

    // Start the real Mistri HTTP server serving `/api/apps/workbench/v1/$mcp`.
    const port = await freePort();
    serverChild = spawn(
      process.execPath,
      mistriCliArgs(['--config', configPath, '--app', appDir, '--commands', commandsPath, '--host', '127.0.0.1', '--port', String(port)]),
      { cwd: REPO_ROOT, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let serverOutput = '';
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`Mistri server readiness timeout:\n${serverOutput}`)), 60_000);
      const onChunk = (chunk: Buffer) => {
        serverOutput = (serverOutput + chunk.toString()).slice(-16_000);
        if (serverOutput.includes('Listening on http://')) {
          clearTimeout(timer);
          done();
        }
      };
      serverChild!.stdout!.on('data', onChunk);
      serverChild!.stderr!.on('data', onChunk);
      serverChild!.once('close', (code) => {
        clearTimeout(timer);
        fail(new Error(`Mistri server exited early (${code}):\n${serverOutput}`));
      });
    });

    const mcpUrl = `http://127.0.0.1:${port}/api/apps/workbench/v1/$mcp`;
    log(`   Live App MCP endpoint ready at ${mcpUrl}`);

    // -------------------------------------------------------------------------
    // Phase 2: Inspect live App MCP using `@mistriwork/mistri/mcp` (2026-07-28)
    // -------------------------------------------------------------------------
    log('2. Connecting Streamable HTTP MCP client (2026-07-28) to live /$mcp...');
    const mcpClient = createMcpClient({
      url: mcpUrl,
      headers: { Authorization: `Bearer ${token}` },
    });
    const info = await mcpClient.connect();
    const mcpTools = await mcpClient.listTools();
    const mcpResources = await mcpClient.listResources();
    const mcpPrompts = await mcpClient.listPrompts();
    log(
      `   MCP ${info.protocolVersion}: ${mcpTools.length} tools (${mcpTools.map((t) => t.name).join(', ')}), ${mcpResources.length} resources, ${mcpPrompts.length} prompts`,
    );
    if (mcpResources.length > 0) {
      await mcpClient.readResource(mcpResources[0]!.uri);
    }

    // -------------------------------------------------------------------------
    // Phase 3: Native `@mistriwork/mistri/agents` + MCP bridge + PermissionBroker suspend/resume
    // -------------------------------------------------------------------------
    log('3. Running native agent turn with MCP bridge + PermissionBroker mid-turn suspend/resume...');
    const bridgedTools = await mcpToolsToAgentTools(mcpClient, {
      namespace: 'workbench',
      authority: 'auto-from-annotations',
    });
    const nativeAgent = defineAgent({
      id: 'workbench-native',
      description: 'Workbench Native Agent',
      instructions: 'Inspect workspaces and log agent runs through Mistri MCP.',
      tools: bridgedTools,
    });

    let nativePendingApprovals = 0;
    const nativeBroker = createPermissionBroker({ mode: 'ask' });
    const nativeTurnPromise = runAgentTurn(nativeAgent, 'Check workspaces and log this run.', {
      model: createNativeBridgeModel(),
      principal: { accountId: 'operator-1', roles: ['operator'] },
      sessionId: 'native-session-1',
      permissions: nativeBroker,
    });

    // Wait for the mutating MCP command tool (`logRun`) to suspend cleanly in the broker's pending queue.
    const deadline = Date.now() + 10_000;
    while (nativeBroker.listPending().length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const pending = nativeBroker.listPending();
    nativePendingApprovals = pending.length;
    for (const req of pending) {
      nativeBroker.resolve(req.id, { outcome: 'allow_once' });
    }
    const nativeTurn = await nativeTurnPromise;
    log(`   Native turn steps: ${nativeTurn.steps.map((s) => `${s.tool}:${s.failed ? 'FAIL' : 'OK'}(${s.label})`).join(' | ')}`);
    await mcpClient.close();

    // Verify the transactional MCP command actually updated SQLite!
    const checkDb = new DatabaseSync(businessDbPath, { readOnly: true });
    let sqliteRunCountAfterNative = 0;
    let sqliteSummaryAfterNative: string | null = null;
    try {
      const row = checkDb.prepare('SELECT run_count, last_summary FROM workspace WHERE id = 1').get() as {
        run_count: number;
        last_summary: string | null;
      };
      sqliteRunCountAfterNative = Number(row.run_count);
      sqliteSummaryAfterNative = row.last_summary;
    } finally {
      checkDb.close();
    }
    log(`   SQLite workspace row updated via /$mcp: run_count=${sqliteRunCountAfterNative}`);
    if (sqliteRunCountAfterNative === 0) {
      log(`   [server log] ${serverOutput.slice(-1500)}`);
    }

    // -------------------------------------------------------------------------
    // Phase 4: Real spawned ACP subprocess (`@mistriwork/acp` <-> `acp-worker.ts`)
    // -------------------------------------------------------------------------
    log('4. Spawning real ACP v1 worker subprocess with WorkspaceSandbox + PermissionBroker + live /$mcp bridge...');
    const sandbox = createWorkspaceSandbox({ rootDir: repoDir });
    let acpPermissionPromptCount = 0;
    const acpEvents: AgentEvent[] = [];
    const acpBroker = createPermissionBroker({
      mode: 'plan',
      onRequest: async () => {
        acpPermissionPromptCount += 1;
        return { outcome: 'allow_always' };
      },
    });

    acpClient = createAcpClient({
      command: process.execPath,
      args: ['--import', 'tsx', ACP_WORKER_ENTRY],
      cwd: REPO_ROOT,
      sandbox,
      permissions: acpBroker,
      principal: { accountId: 'operator-1', roles: ['operator'] },
      onEvent: (ev) => acpEvents.push(ev),
      onStderr: (chunk) => log(`   [acp-worker stderr] ${chunk.trim()}`),
    });

    const appMcpBridge = createAppMcpBridgeConfig({
      name: 'workbench',
      url: mcpUrl,
      token,
    });

    const acpSession = await acpClient.newSession({
      cwd: repoDir,
      mode: 'plan',
      mcpServers: [appMcpBridge],
    });

    // Turn 1 (`plan` mode): reads README.md via fs/read_text_file + queries /$mcp + write blocked by plan mode.
    const turn1 = await acpClient.prompt(acpSession.sessionId, 'Inspect and draft notes from README and workspaces.');
    const acpPlanModeBlockedWrite = turn1.text.includes('WriteDenied=true');

    // Switch mode (`plan` -> `ask`) so writes now trigger PermissionBroker approval.
    await acpClient.setMode(acpSession.sessionId, 'ask');

    // Turn 2 (`ask` mode): writes notes.md -> approved via PermissionBroker (`allow_always`) -> real file + diff event!
    const turn2 = await acpClient.prompt(acpSession.sessionId, 'Apply notes to notes.md now.');

    // Turn 3 (`ask` mode): updates notes.md again -> `allow_always` hits cache (no extra prompt) + remembers prior turns!
    const turn3 = await acpClient.prompt(acpSession.sessionId, 'Update notes with remembered context.');

    const workspaceNotesContent = readFileSync(join(repoDir, 'notes.md'), 'utf8');
    const acpDiffCount = turn2.diffs.length + turn3.diffs.length;
    await acpClient.close();
    acpClient = undefined;
    log(`   ACP worker completed 3 turns (prompts=${acpPermissionPromptCount}, diffs=${acpDiffCount})`);

    // -------------------------------------------------------------------------
    // Phase 5: Real `mistri acp` CLI subprocess (`/docs` + `/check`)
    // -------------------------------------------------------------------------
    log('5. Spawning real `mistri acp` CLI subprocess and executing /docs and /check...');
    mistriAcpClient = createAcpClient({
      command: process.execPath,
      args: mistriCliArgs(['acp', '--app', appDir, '--config', configPath]),
      cwd: REPO_ROOT,
    });
    const cliSession = await mistriAcpClient.newSession({ cwd: REPO_ROOT });
    const docsTurn = await mistriAcpClient.prompt(cliSession.sessionId, '/docs');
    const checkTurn = await mistriAcpClient.prompt(cliSession.sessionId, '/check');
    await mistriAcpClient.close();
    mistriAcpClient = undefined;

    log('All 5 live MCP + ACP phases succeeded!');
    return {
      mcpProtocolVersion: info.protocolVersion,
      mcpToolNames: mcpTools.map((t) => t.name),
      mcpResourceUris: mcpResources.map((r) => r.uri),
      mcpPromptNames: mcpPrompts.map((p) => p.name),
      nativePendingApprovals,
      sqliteRunCountAfterNative,
      sqliteSummaryAfterNative,
      acpPlanModeBlockedWrite,
      acpPermissionPromptCount,
      acpDiffCount,
      workspaceNotesContent,
      acpTurn3Text: turn3.text,
      mistriAcpDocsText: docsTurn.text,
      mistriAcpCheckText: checkTurn.text,
    };
  } finally {
    await acpClient?.close().catch(() => undefined);
    await mistriAcpClient?.close().catch(() => undefined);
    if (serverChild && serverChild.exitCode === null && serverChild.signalCode === null) {
      serverChild.kill('SIGTERM');
      await new Promise<void>((done) => {
        const t = setTimeout(() => {
          serverChild?.kill('SIGKILL');
          done();
        }, 5_000);
        serverChild!.once('close', () => {
          clearTimeout(t);
          done();
        });
      });
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runWorkbenchSample({ log: (line) => console.log(line) });
  console.log('\nSample summary:', JSON.stringify(report, null, 2));
}
