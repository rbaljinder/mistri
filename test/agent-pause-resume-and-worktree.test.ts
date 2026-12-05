/**
 * Tests for CodeWalk-driven Tier 1 agent & ACP improvements:
 * 1. Serializable `beforeTool` `{ pause }` checkpoints + `resumeAgentTurn` (approved & denied)
 * 2. `withModelFallback(..., { onFallback })` telemetry + re-exported model constructors
 * 3. `runAgentEval` forwarding `sandbox`, `artifacts`, and `permissions`
 * 4. `@mistriwork/acp` `createWorktreeSandbox` (real Git worktree isolation, diff, status, traversal guard, cleanup)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkspaceSandbox, createWorktreeSandbox } from '@mistriwork/acp';
import {
  anthropicModel,
  createMemoryArtifactStore,
  createPermissionBroker,
  defineAgent,
  defineAgentEval,
  defineTool,
  openaiModel,
  resolveAssistantModel,
  resumeAgentTurn,
  runAgentEval,
  runAgentTurn,
  scriptedModel,
  withModelFallback,
  type AssistantModel,
  type ModelBlock,
  type ModelFallbackEvent,
} from '@mistriwork/mistri/agents';

test('beforeTool pause returns JSON-serializable checkpoint and resumeAgentTurn settles approved and denied decisions', async () => {
  const executed: string[] = [];
  const agent = defineAgent({
    id: 'deployer',
    instructions: 'Deploy safely.',
    tools: [
      defineTool({
        name: 'deploy_release',
        description: 'Deploy a release tag.',
        input: { tag: { type: 'string', required: true } },
        run(input) {
          executed.push(String(input.tag));
          return { label: `Deployed ${String(input.tag)}`, summary: { deployed: true, tag: String(input.tag) } };
        },
      }),
    ],
    hooks: {
      beforeTool(call) {
        if (call.name === 'deploy_release') {
          return {
            pause: {
              risk: 'high',
              summary: `Approve deploy of ${String(call.input.tag)}`,
              payload: { tag: call.input.tag },
            },
          };
        }
      },
    },
  });

  const model: AssistantModel = {
    async stream(request, sink) {
      const onText = typeof sink === 'function' ? sink : (sink.onText ?? (() => undefined));
      const toolResults = request.messages.flatMap((m) =>
        Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result') : [],
      );
      if (toolResults.length === 0) {
        return {
          content: [{ type: 'tool_use', id: 'tc_deploy', name: 'deploy_release', input: { tag: 'v2.0.0' } }],
          stopReason: 'tool_use',
          usage: { input: 10, output: 8, cacheRead: 0, cacheWrite: 0 },
        };
      }
      const text = `Result: ${String(toolResults[0]!.content)}`;
      onText(text);
      return {
        content: [{ type: 'text', text }] as ModelBlock[],
        stopReason: 'end_turn',
        usage: { input: 12, output: 10, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };

  const principal = { accountId: 'ops-1', roles: ['owner'] };
  const paused = await runAgentTurn(agent, 'Ship v2.0.0', { model, principal });
  assert.equal(paused.stopReason, 'awaiting_approval');
  assert.equal(executed.length, 0);
  assert.equal(paused.pendingToolCalls?.length, 1);
  assert.equal(paused.pendingToolCalls?.[0]?.risk, 'high');
  assert.ok(paused.checkpoint);

  // Round-trip checkpoint through JSON (as if persisted to SQLite and loaded in another HTTP request).
  const serialized = JSON.parse(JSON.stringify(paused.checkpoint));

  // Branch A: Deny the paused tool call.
  const denied = await resumeAgentTurn(
    agent,
    serialized,
    { tc_deploy: { approved: false, reason: 'Freeze window active' } },
    { model, principal },
  );
  assert.equal(denied.stopReason, 'end_turn');
  assert.equal(executed.length, 0);
  assert.match(denied.text, /Freeze window active/);

  // Branch B: Approve with modified input.
  const approved = await resumeAgentTurn(
    agent,
    serialized,
    { tc_deploy: { approved: true, input: { tag: 'v2.0.1-rc1' } } },
    { model, principal },
  );
  assert.equal(approved.stopReason, 'end_turn');
  assert.deepEqual(executed, ['v2.0.1-rc1']);
  assert.match(approved.text, /v2\.0\.1-rc1/);
});

test('withModelFallback invokes onFallback callback and @mistriwork/mistri/agents re-exports model constructors', async () => {
  assert.equal(typeof anthropicModel, 'function');
  assert.equal(typeof openaiModel, 'function');
  assert.equal(typeof resolveAssistantModel, 'function');
  assert.equal(typeof scriptedModel, 'function');

  const events: ModelFallbackEvent[] = [];
  const failingPrimary: AssistantModel = {
    async stream() {
      throw Object.assign(new Error('429 rate limited'), { name: 'ModelUnavailable' });
    },
  };
  const backup: AssistantModel = {
    async stream(_req, sink) {
      const onText = typeof sink === 'function' ? sink : (sink.onText ?? (() => undefined));
      onText('fallback-ok');
      return {
        content: [{ type: 'text', text: 'fallback-ok' }],
        stopReason: 'end_turn',
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };

  const wrapped = withModelFallback(failingPrimary, [{ model: 'gpt-fallback', provider: backup }], {
    onFallback: (ev) => events.push(ev),
  });
  const reply = await wrapped.stream(
    { model: 'claude-primary', system: 'sys', tools: [], messages: [{ role: 'user', content: 'hi' }], maxTokens: 64 },
    () => undefined,
    new AbortController().signal,
  );
  assert.equal(reply.content[0]?.text, 'fallback-ok');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.from, 'claude-primary');
  assert.equal(events[0]?.to, 'gpt-fallback');
  assert.equal(events[0]?.attemptIndex, 1);
});

test('runAgentEval forwards sandbox, artifacts, and permissions into agent turns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-eval-sandbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'hello.txt'), 'world-from-sandbox', 'utf8');

  const agent = defineAgent({
    id: 'fs-eval',
    instructions: 'Read files from sandbox.',
    tools: [
      defineTool({
        name: 'read_hello',
        description: 'Read hello.txt from sandbox',
        authority: 'readOnly',
        async run(_input, ctx) {
          const text = await ctx.sandbox!.readFile('hello.txt');
          return { summary: { text } };
        },
      }),
    ],
  });

  const model: AssistantModel = {
    async stream(req, sink) {
      const onText = typeof sink === 'function' ? sink : (sink.onText ?? (() => undefined));
      const results = req.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result') : []));
      if (results.length === 0) {
        return {
          content: [{ type: 'tool_use', id: 'r1', name: 'read_hello', input: {} }],
          stopReason: 'tool_use',
          usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
        };
      }
      const text = `Saw ${String(results[0]!.content)}`;
      onText(text);
      return {
        content: [{ type: 'text', text }],
        stopReason: 'end_turn',
        usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };

  const suite = defineAgentEval({
    name: 'sandbox-eval',
    agent,
    defaultPrincipal: { accountId: 'u1', roles: [] },
    cases: [
      {
        name: 'reads sandbox file',
        prompt: 'read hello',
        expect: { answerMatches: 'world-from-sandbox', expectedTools: ['read_hello'] },
      },
    ],
  });

  const report = await runAgentEval(suite, {
    model,
    sandbox: createWorkspaceSandbox({ rootDir: dir }),
    artifacts: createMemoryArtifactStore(),
    permissions: createPermissionBroker({ mode: 'plan' }),
  });
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
});

test('createWorktreeSandbox isolates git worktree edits, reports diff/status, blocks traversal, and cleans up', async (t) => {
  const repoDir = mkdtempSync(join(tmpdir(), 'mistri-worktree-repo-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mistri.dev'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Mistri Test'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'app.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', 'app.txt'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const wt = await createWorktreeSandbox({ repoDir, branch: 'feat/agent-task' });
  try {
    assert.equal(await wt.readFile('app.txt'), 'v1\n');
    await wt.writeFile('app.txt', 'v2\n');
    // Main repo remains untouched!
    assert.equal(readFileSync(join(repoDir, 'app.txt'), 'utf8'), 'v1\n');
    const diff = await wt.diff();
    assert.match(diff, /-v1/);
    assert.match(diff, /\+v2/);
    const status = await wt.status();
    assert.ok(status.some((line) => line.includes('app.txt')));

    // Path traversal outside worktree root must be rejected.
    await assert.rejects(() => wt.readFile('../../etc/passwd'), /escapes workspace root/);
    const execRes = await wt.exec('git rev-parse --abbrev-ref HEAD');
    assert.equal(execRes.exitCode, 0);
    assert.equal(execRes.stdout.trim(), 'feat/agent-task');
  } finally {
    await wt.cleanup({ deleteBranch: true });
  }
});

test('createCliAgentAdapter probes availability, strips host secrets, enforces timeouts, and bridges as AssistantModel', async (t) => {
  const { createCliAgentAdapter } = await import('@mistriwork/acp');
  const dir = mkdtempSync(join(tmpdir(), 'mistri-cli-adapter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const script = join(dir, 'mock-cli.mjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--hang')) {
  setTimeout(() => {}, 60_000);
} else {
  const leaked = process.env.BETTER_AUTH_SECRET ? 'LEAKED' : 'CLEAN';
  const passed = process.env.MISTRI_CLI_CUSTOM ?? 'NONE';
  process.stdout.write(\`echo:\${args[args.length - 1]}|env:\${leaked}|custom:\${passed}\`);
}
`,
    { encoding: 'utf8', mode: 0o755 },
  );

  const prevSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = 'super-secret-do-not-leak';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = prevSecret;
  });

  const adapter = createCliAgentAdapter({
    kind: 'custom',
    command: script,
    cwd: dir,
    extraEnv: { MISTRI_CLI_CUSTOM: 'ok' },
  });
  assert.equal(await adapter.isAvailable(), true);

  const runRes = await adapter.run('hello-cli');
  assert.equal(runRes.exitCode, 0);
  assert.equal(runRes.timedOut, false);
  assert.equal(runRes.stdout, 'echo:hello-cli|env:CLEAN|custom:ok');

  // Timeout terminates the subprocess cleanly.
  const hanging = createCliAgentAdapter({ kind: 'custom', command: script, args: ['--hang'], timeoutMs: 120 });
  const timed = await hanging.run('slow');
  assert.equal(timed.timedOut, true);

  // Plugs directly into runAgentTurn via .asModel().
  const agent = defineAgent({ id: 'cli-backed', description: 'CLI-backed agent', instructions: 'Answer concisely.' });
  const turn = await runAgentTurn(agent, 'ping', {
    model: adapter.asModel(),
    principal: { accountId: 'u1', roles: [] },
  });
  assert.match(turn.text, /echo:.*ping.*\|env:CLEAN\|custom:ok/s);
});
