/**
 * End-to-end verification of the CodeWalk initial-release wave:
 * - `auth: { mode: 'local', defaultRole, roles }` zero-sign-in loopback mode
 *   (browser session + zero-token loopback `/$mcp` + fail-closed on non-loopback/production)
 * - Two-phase `defineCommand({ prepare(), handle({ prepared }) })` pre-transaction hook
 *   (runs outside DB write lock, passes frozen `prepared` into `handle`, skipped on idempotency replay)
 * - `display.*.unitPosition: 'prefix'` formatting (`+148`, `-24`, `USD 148`)
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMcpClient } from '@mistriwork/mistri/mcp';
import { withUnit } from '../packages/kit/src/client/components/valueModel.js';
import { defineCommand } from '@mistriwork/mistri/commands';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MISTRI_ENTRY = fileURLToPath(new URL('../packages/mistri/src/server/index.ts', import.meta.url));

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

test(
  'auth.mode: "local" + defineCommand prepare() run end-to-end on loopback without auth.db or bearer tokens and fail closed on 0.0.0.0 / production',
  { timeout: 90_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-local-mode-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const appDir = join(dir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'localbench', private: true, type: 'module' }), 'utf8');

    const dbPath = join(dir, 'localbench.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(
        'CREATE TABLE task (id INTEGER PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, added INTEGER NOT NULL DEFAULT 0, summary TEXT);' +
          "INSERT INTO task VALUES (1, 0, 'Wire local auth', 148, NULL);",
      );
    } finally {
      db.close();
    }

    const configPath = join(dir, 'mistri.json');
    writeFileSync(configPath, JSON.stringify({ connections: [{ id: 'main', name: 'main', url: dbPath, writable: true }] }), 'utf8');

    writeFileSync(
      join(appDir, 'app.ts'),
      `import { defineApp, listView } from '@mistriwork/mistri/app';
export default defineApp({
  id: 'localbench',
  name: 'Local Workbench',
  connection: 'main',
  auth: {
    mode: 'local',
    defaultRole: 'owner',
    roles: {
      owner: { read: true, commands: ['summarize'] },
    },
  },
  resources: {
    task: {
      access: 'write',
      display: {
        added: { format: 'number', unit: '+', unitPosition: 'prefix' },
      },
    },
  },
  views: {
    tasks: listView('Tasks', 'task', { show: ['title', 'added', 'summary'] }),
  },
  nav: ['tasks'],
  home: 'tasks',
  api: {
    version: 1,
    roles: ['owner'],
    integers: 'decimal-string',
    requestsPerMinute: 600,
    resources: {
      task: { fields: ['id', 'version', 'title', 'added', 'summary'], sorts: ['id'] },
    },
    views: ['tasks'],
    commands: ['summarize'],
  },
});
`,
      'utf8',
    );

    const prepareCounterPath = join(dir, 'prepare-count.txt');
    const commandsPath = join(appDir, 'commands.ts');
    writeFileSync(
      commandsPath,
      `import { appendFileSync } from 'node:fs';
import { createAgentStreamBridge } from '@mistriwork/mistri/agents';
import { defineCommand, defineCommands, defineSource, shape, text } from '@mistriwork/mistri/commands';
interface Rows { task: { id: number; version: number; title: string; added: number; summary: string | null } }
const main = defineSource<Rows>('main');
export const summarize = defineCommand({
  source: main,
  target: 'task',
  input: { note: { type: 'text', label: 'Note', min: 1, max: 200 } },
  output: shape({ summary: text({ max: 300 }) }),
  async prepare({ record }, input) {
    appendFileSync(${JSON.stringify(prepareCounterPath)}, '1\\n');
    const bridge = createAgentStreamBridge('local-stream-1');
    bridge.onEvent({ event: 'reasoning', data: { delta: 'Preparing summary...' } });
    const computed = \`\${record.title}: \${input.note}\`;
    bridge.onEvent({ event: 'text', data: { delta: computed } });
    bridge.onEvent({ event: 'done', data: { stopReason: 'end_turn' } });
    return { computed };
  },
  async handle({ db, record, prepared }) {
    await db.task.update(record, { summary: prepared.computed });
    return { summary: prepared.computed };
  },
});
export default defineCommands({ summarize });
`,
      'utf8',
    );

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      MISTRI_OPEN: '0',
      MISTRI_WORKERS: '1',
      MISTRI_API_READ_CACHE: '0',
    };
    delete baseEnv.BETTER_AUTH_SECRET;

    // Migrate command journal and lock authority (still zero auth.db or BETTER_AUTH_SECRET!).
    await execFileAsync(
      process.execPath,
      ['--import', 'tsx', MISTRI_ENTRY, 'migrate', 'stores', 'up', '--app', appDir, '--config', configPath, '--commands', commandsPath],
      { cwd: ROOT, env: baseEnv },
    );
    await execFileAsync(
      process.execPath,
      ['--import', 'tsx', MISTRI_ENTRY, 'check', '--app', appDir, '--config', configPath, '--commands', commandsPath, '--write-authority'],
      { cwd: ROOT, env: baseEnv },
    );

    // 1. Fail-closed check: non-loopback host 0.0.0.0 must be refused at startup!
    const failHostPort = await freePort();
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [
            '--import',
            'tsx',
            MISTRI_ENTRY,
            '--config',
            configPath,
            '--app',
            appDir,
            '--commands',
            commandsPath,
            '--host',
            '0.0.0.0',
            '--port',
            String(failHostPort),
          ],
          { cwd: ROOT, env: baseEnv },
        ),
      /loopback|refuses to bind/i,
    );

    // 2. Fail-closed check: NODE_ENV=production must be refused at startup!
    const failProdPort = await freePort();
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [
            '--import',
            'tsx',
            MISTRI_ENTRY,
            '--config',
            configPath,
            '--app',
            appDir,
            '--commands',
            commandsPath,
            '--host',
            '127.0.0.1',
            '--port',
            String(failProdPort),
          ],
          { cwd: ROOT, env: { ...baseEnv, NODE_ENV: 'production' } },
        ),
      /refused when NODE_ENV=production/i,
    );

    // 3. Boot on loopback with ZERO auth.db, ZERO BETTER_AUTH_SECRET, ZERO api-token provision!
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        MISTRI_ENTRY,
        '--config',
        configPath,
        '--app',
        appDir,
        '--commands',
        commandsPath,
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
      ],
      { cwd: ROOT, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          done();
        }, 5_000);
        child.once('close', () => {
          clearTimeout(timer);
          done();
        });
      });
    });

    let output = '';
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`Timeout waiting for local-mode server:\n${output}`)), 60_000);
      const onData = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-12_000);
        if (output.includes('Listening on http://')) {
          clearTimeout(timer);
          done();
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.once('close', (code) => {
        clearTimeout(timer);
        fail(new Error(`Server exited early (${code}):\n${output}`));
      });
    });

    // Loopback browser session endpoint answers immediately as local-operator (role: owner).
    const sessRes = await fetch(`http://127.0.0.1:${port}/api/auth/get-session`);
    assert.equal(sessRes.status, 200);
    const sessBody = (await sessRes.json()) as { user?: { id?: string; role?: string } };
    assert.equal(sessBody.user?.id, 'local-operator');
    assert.equal(sessBody.user?.role, 'owner');

    // Loopback /$mcp works with ZERO Authorization header and runs our two-phase prepare() -> handle() command!
    const mcp = createMcpClient({ url: `http://127.0.0.1:${port}/api/apps/localbench/v1/$mcp` });
    try {
      const tools = await mcp.listTools();
      const prepareTool = tools.find((tool) => /prepare_summarize/i.test(tool.name));
      const runTool = tools.find((tool) => /run_summarize/i.test(tool.name));
      assert.ok(prepareTool && runTool, `Expected summarize MCP tools, got ${tools.map((tool) => tool.name).join(', ')}`);

      const prep = await mcp.callTool(prepareTool.name, { key: { id: '1' } });
      const version = (prep.structuredContent as { version?: number })?.version ?? 0;

      const first = await mcp.callTool(runTool.name, {
        key: { id: '1' },
        version,
        idempotencyKey: 'local-prepare-key-1',
        input: { note: 'zero-login works' },
      });
      assert.equal(first.isError, false);
      assert.equal((first.structuredContent as { result?: { summary?: string } })?.result?.summary, 'Wire local auth: zero-login works');

      // Replay with the same idempotencyKey returns cached receipt.
      const replay = await mcp.callTool(runTool.name, {
        key: { id: '1' },
        version,
        idempotencyKey: 'local-prepare-key-1',
        input: { note: 'zero-login works' },
      });
      assert.equal(replay.isError, false);
      assert.equal((replay.structuredContent as { receipt?: { replayed?: boolean } })?.receipt?.replayed, true);
    } finally {
      await mcp.close();
    }

    // An explicit forged bearer header must still fail closed with 401 even in local mode.
    const badAuth = await fetch(`http://127.0.0.1:${port}/api/apps/localbench/v1/$mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer forged-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badAuth.status, 401);

    // Loopback GET /api/agent-stream replays live events published from prepare() over SSE.
    const sseAbort = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${port}/api/agent-stream?session=local-stream-1`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    while (!sseText.includes('"event":"done"')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    sseAbort.abort();
    assert.match(sseText, /event: hello/);
    assert.match(sseText, /Preparing summary\.\.\./);
    assert.match(sseText, /Wire local auth: zero-login works/);

    // The count starts from the clock, so a cursor is read off an event and never assumed.
    const first = Number(/^id: (\d+)$/m.exec(sseText)?.[1]);
    assert.ok(Number.isSafeInteger(first) && first > 0, sseText);

    // Multiplexed GET /api/agent-stream?sessions=...&since=s1:<seq>,s2:0 replays per-session cursors over one SSE stream.
    const multiAbort = new AbortController();
    const multiRes = await fetch(
      `http://127.0.0.1:${port}/api/agent-stream?sessions=local-stream-1,local-stream-2&since=local-stream-1:${first},local-stream-2:0`,
      { signal: multiAbort.signal },
    );
    assert.equal(multiRes.status, 200);
    const multiReader = multiRes.body!.getReader();
    let multiText = '';
    while (!multiText.includes('"event":"done"')) {
      const { value, done } = await multiReader.read();
      if (done) break;
      multiText += decoder.decode(value, { stream: true });
    }
    multiAbort.abort();
    assert.match(multiText, /"sessionIds":\["local-stream-1","local-stream-2"\]/);
    assert.ok(!multiText.includes(`id: local-stream-1:${first}\n`), multiText);
    assert.ok(multiText.includes(`id: local-stream-1:${first + 1}\n`), multiText);
    assert.match(multiText, /Wire local auth: zero-login works/);

    // Verify SQLite row was committed via prepare() -> handle().
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = check.prepare('SELECT summary FROM task WHERE id = 1').get() as { summary: string | null };
      assert.equal(row.summary, 'Wire local auth: zero-login works');
    } finally {
      check.close();
    }
  },
);

test('defineCommand rejects declaring both lookup and prepare on the same command', () => {
  assert.throws(
    () =>
      defineCommand({
        source: 'main',
        target: 'task',
        input: {},
        lookup: () => ({ a: 1 }),
        prepare: () => ({ b: 2 }),
        handle: () => undefined,
      } as never),
    /cannot declare both lookup and prepare/i,
  );
});

test('display unitPosition: "prefix" formats sign and word prefixes and validates manifest rules', () => {
  assert.equal(withUnit('148', '+', 'prefix'), '+148');
  assert.equal(withUnit('24', '-', 'prefix'), '-24');
  assert.equal(withUnit('148', 'USD', 'prefix'), 'USD 148');
  assert.equal(withUnit('148', 'ms', 'suffix'), '148 ms');

  const parsed = parseAppConfig(
    {
      id: 'u',
      name: 'U',
      connection: 'c',
      resources: { t: { display: { added: { format: 'number', unit: '+', unitPosition: 'prefix' } } } },
      views: { ts: { kind: 'list', from: 't' } },
      home: 'ts',
    },
    'test',
  );
  assert.equal(parsed.resources?.t?.display?.added?.unitPosition, 'prefix');

  assert.throws(
    () =>
      parseAppConfig(
        {
          id: 'u',
          name: 'U',
          connection: 'c',
          resources: { t: { display: { added: { format: 'number', unitPosition: 'prefix' } } } },
          views: { ts: { kind: 'list', from: 't' } },
          home: 'ts',
        },
        'test',
      ),
    /"unitPosition" without "unit"/,
  );
});

test('agentStream hub enforces owner isolation and sequence replay', async () => {
  const { publishAgentEvent, subscribeAgentStream, readAgentStreamHistory, closeAgentStream } =
    await import('../packages/mistri/src/server/agents.js');
  const sid = `iso-${Date.now()}`;
  const seenOwner: string[] = [];
  const seenOther: string[] = [];
  const unsubOwner = subscribeAgentStream(sid, (env) => seenOwner.push(String(env.data.delta ?? '')), { ownerId: 'alice' });
  const unsubOther = subscribeAgentStream(sid, (env) => seenOther.push(String(env.data.delta ?? '')), { ownerId: 'bob' });

  const e1 = publishAgentEvent(sid, { event: 'text', data: { delta: 'one' } }, { ownerId: 'alice' });
  publishAgentEvent(sid, { event: 'text', data: { delta: 'two' } }, { ownerId: 'alice' });

  unsubOwner();
  unsubOther();

  assert.deepEqual(seenOwner, ['one', 'two']);
  assert.deepEqual(seenOther, []);
  assert.equal(readAgentStreamHistory(sid, e1.seq, 'alice').length, 1);
  assert.equal(readAgentStreamHistory(sid, 0, 'bob').length, 0);
  closeAgentStream(sid);
});
