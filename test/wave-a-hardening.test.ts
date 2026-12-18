/**
 * Wave A (1.5.3) regression tests covering security, search, engine, caching,
 * AI/MCP, PWA, and SSR locale isolation fixes.
 *
 * test-package: mistri
 */
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  AcpBinaryNotFoundError,
  checkAcpPresetAvailability,
  createAcpClient,
  createStdioMcpTransport,
  createWorkspaceSandbox,
} from '@mistriwork/acp';
import { TypesenseClient } from '@mistriwork/search-typesense';
import { DEFAULT_POLICY } from '../packages/engine/src/adapters/http/egress.js';
import { readOpenApi } from '../packages/engine/src/adapters/http/openapi.js';
import { RespSubscriber } from '../packages/engine/src/adapters/cache/resp.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { runMigrate } from '../packages/engine/src/server/migrate/cli.js';
import { runChildIncludes } from '../packages/engine/src/server/viewIncludeExec.js';
import { compileCte } from '../packages/engine/src/shared/cte.js';
import { ANSI_STYLE } from '../packages/engine/src/shared/filter.js';
import { decodeVbucketInt64, encodeVbucketInt64, VBUCKET_INT64_EPOCH_MS } from '../packages/engine/src/shared/sharding.js';
import { installLanguageReader, message, preloadMessageLanguage } from '../packages/kit/src/client/messages.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { pwaManifest, pwaServiceWorker, pwaUrls } from '../packages/mistri/src/server/app/appPwa.js';
import { searchAwareAdapter } from '../packages/mistri/src/server/app/appSearchRuntime.js';
import { plugSearch } from '../packages/mistri/src/server/app/searchProvider.js';
import { invokeExternalTool } from '../packages/mistri/src/server/assistant/assistantExternal.js';
import { openaiBody } from '../packages/mistri/src/server/assistant/assistantOpenAI.js';
import { MIGRATE_APPS } from '../packages/mistri/src/server/cli/appTargets.js';
import { parsePageView } from '../packages/mistri/src/shared/appPageViews.js';
import { NO_MOUNT } from '@mistriwork/engine/shared/mount.js';

test('A1: createWorkspaceSandbox blocks symlink target overwrites, symlink ancestor mkdir escapes, and host secret leaks', async () => {
  const base = await mkdtemp(join(tmpdir(), 'mistri-wave-a-acp-'));
  const workspace = join(base, 'ws');
  const outside = join(base, 'outside');
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.txt'), 'original', 'utf8');

  const prevDb = process.env.DATABASE_URL;
  const prevSecret = process.env.MISTRI_SECRETS_KEY;
  process.env.DATABASE_URL = 'postgres://secret-host/secret-db';
  process.env.MISTRI_SECRETS_KEY = 'super-secret-key-value';

  try {
    // 1. Existing symlink pointing outside root cannot be overwritten via writeFile.
    await symlink(join(outside, 'secret.txt'), join(workspace, 'link.txt'));
    // 2. Directory symlink pointing outside root cannot be traversed by mkdir during writeFile.
    await symlink(outside, join(workspace, 'escape-dir'));

    const sandbox = createWorkspaceSandbox({ rootDir: workspace, extraEnv: { ALLOWED_MARKER: 'ok-123' } });

    await assert.rejects(() => sandbox.writeFile('link.txt', 'pwned'), /symbolic link|escapes/i);
    assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'original');

    await assert.rejects(() => sandbox.writeFile('escape-dir/nested/pwn.txt', 'pwned'), /escapes/i);
    await assert.rejects(() => readFile(join(outside, 'nested/pwn.txt'), 'utf8'), /ENOENT/);

    // 3. Normal write inside workspace still works.
    await sandbox.writeFile('sub/hello.txt', 'world');
    assert.equal(await sandbox.readFile('sub/hello.txt'), 'world');

    // 4. exec() sanitizes process.env (no Mistri secrets leaked; extraEnv passed).
    const res = await sandbox.exec('printf "%s|%s|%s" "${DATABASE_URL:-}" "${MISTRI_SECRETS_KEY:-}" "${ALLOWED_MARKER:-}"');
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '||ok-123');
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevSecret === undefined) delete process.env.MISTRI_SECRETS_KEY;
    else process.env.MISTRI_SECRETS_KEY = prevSecret;
    await rm(base, { recursive: true, force: true });
  }
});

test('A1: createAcpClient and createStdioMcpTransport reject cleanly on ENOENT instead of crashing Node', async () => {
  let exitError: Error | undefined;
  const acp = createAcpClient({
    command: '/nonexistent/mistri-wave-a-missing-binary',
    controlTimeoutMs: 2_000,
    onExit(info) {
      exitError = info.error;
    },
  });
  await assert.rejects(
    () => acp.initialize(),
    (err: unknown) => err instanceof AcpBinaryNotFoundError && err.code === 'ENOENT',
  );
  await acp.close();
  assert.ok(exitError, 'expected onExit to observe spawn error');

  const mcpTransport = createStdioMcpTransport({
    command: '/nonexistent/mistri-wave-a-missing-mcp',
    timeoutMs: 2_000,
  });
  await assert.rejects(() => mcpTransport.request('tools/list', {}), /subprocess|closed|ENOENT/i);
  await mcpTransport.close?.();
});

test('A2: TypesenseClient handles text/plain JSONL upsertBatch and isolates colliding multi-tenant document IDs', async () => {
  const docs = new Map<string, Record<string, string>>();
  let failBatch = false;
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');

    if (req.method === 'POST' && url.pathname.endsWith('/documents/import')) {
      const lines = bodyText.split('\n').filter(Boolean);
      const replies = lines.map((line, idx) => {
        if (failBatch && idx === 1) return JSON.stringify({ success: false, error: 'invalid field' });
        const doc = JSON.parse(line) as Record<string, string>;
        docs.set(doc.id, doc);
        return JSON.stringify({ success: true });
      });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(replies.join('\n'));
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/documents/search')) {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const filter = /^(\w+):=`([^`]*)`$/.exec(url.searchParams.get('filter_by') ?? '');
      const hits = [...docs.values()]
        .filter((d) => (!filter || d[filter[1]!] === filter[2]) && (d.title ?? '').toLowerCase().includes(q))
        .map((d) => ({ document: { id: d.id } }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hits }));
      return;
    }
    if (req.method === 'DELETE' && url.pathname.endsWith('/documents')) {
      const clauses = (url.searchParams.get('filter_by') ?? '').split(' && ').map((c) => /^(\w+):=`([^`]*)`$/.exec(c));
      for (const [id, d] of docs) {
        if (clauses.every((c) => c && d[c[1]!] === c[2])) docs.delete(id);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ num_deleted: 1 }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  try {
    const client = new TypesenseClient({
      base: new URL(`http://127.0.0.1:${port}/`),
      label: 'search',
      policy: { ...DEFAULT_POLICY, insecure: true },
    });

    // Two tenants index identical PK id="1" via JSONL batch import without overwriting each other.
    await client.upsertBatch('items', [
      { id: '1', title: 'Alpha Ledger', mistri_tenant: 'north' },
      { id: '1', title: 'Beta Ledger', mistri_tenant: 'south' },
    ]);
    assert.equal(docs.size, 2, 'tenant documents must occupy distinct Typesense IDs');
    assert.deepEqual(await client.search('items', 'alpha', ['title'], 10, { field: 'mistri_tenant', value: 'north' }), ['1']);
    assert.deepEqual(await client.search('items', 'beta', ['title'], 10, { field: 'mistri_tenant', value: 'south' }), ['1']);
    assert.deepEqual(await client.search('items', 'beta', ['title'], 10, { field: 'mistri_tenant', value: 'north' }), []);

    // Removing north's id="1" leaves south's id="1" intact.
    await client.remove('items', '1', { field: 'mistri_tenant', value: 'north' });
    assert.deepEqual(await client.search('items', 'alpha', ['title'], 10, { field: 'mistri_tenant', value: 'north' }), []);
    assert.deepEqual(await client.search('items', 'beta', ['title'], 10, { field: 'mistri_tenant', value: 'south' }), ['1']);

    // Partial JSONL import failure surfaces SearchUnavailable naming the error.
    failBatch = true;
    await assert.rejects(
      () =>
        client.upsertBatch('items', [
          { id: '2', title: 'Good' },
          { id: '3', title: 'Bad' },
        ]),
      /invalid field/,
    );
  } finally {
    server.close();
  }
});

test('A2: searchAwareAdapter intercepts runView and countView through the configured search index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-wave-a-search-view-'));
  const dbPath = join(dir, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table item (id integer primary key, title text not null);
    insert into item (id, title) values (1, 'Harbour Crane'), (2, 'Mountain Bike');
  `);
  db.close();
  const adapter = new SqliteAdapter(dbPath);
  const asked: Array<{ collection: string; phrase: string; fields: readonly string[] }> = [];
  const registry = new Registry();
  registry.onWarning = () => {};
  try {
    const schema = await adapter.introspect();
    registry.add({ id: 'main', name: 'main', url: dbPath, writable: false, source: 'config' });
    plugSearch(registry, {
      index(name) {
        if (name !== 'custom') return undefined;
        return {
          label: 'custom',
          collectionPrefix: 'mistri',
          async ensureCollection() {},
          async upsert() {},
          async remove() {},
          async search(collection, phrase, fields) {
            asked.push({ collection, phrase, fields });
            // Return id='1' for synonym 'docks' that SQL LIKE '%docks%' would never match, proving runView/countView hit search!
            return phrase === 'docks' ? ['1'] : [];
          },
          async health() {
            return true;
          },
        };
      },
    });

    const app = {
      id: 'demo',
      name: 'Demo',
      connection: 'main',
      resources: {
        item: {
          search: { fields: ['title'], connection: 'custom' },
        },
      },
    } as never;

    const wrapped = searchAwareAdapter(adapter, {
      registry,
      appHosts: [{ app: { path: '/demo/app.ts', app, pages: { pages: [] }, sources: {} }, pages: [] } as never],
      connection: 'main',
      schema,
      onFallback: () => {},
    });
    const viewRes = await wrapped.runView!({
      id: 'items',
      name: 'Items',
      base: 'item',
      columns: [{ path: 'id' }, { path: 'title' }],
      filter: { groups: [[{ path: 'title', op: 'contains', value: 'docks' }]] },
      limit: 10,
    });
    assert.deepEqual(
      viewRes.rows.map((r) => r.id),
      [1],
    );
    const countRes = await wrapped.countView!({
      id: 'items',
      name: 'Items',
      base: 'item',
      columns: [{ path: 'id' }],
      filter: { groups: [[{ path: 'title', op: 'contains', value: 'docks' }]] },
    });
    assert.equal(countRes, 1);
    assert.equal(asked.length, 1, 'identical request search is coalesced across runView + countView');
    assert.equal(asked[0]?.phrase, 'docks');
  } finally {
    await registry.closeAll();
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('A3: runChildIncludes uses per-parent ROW_NUMBER partitioning so prolific parents cannot starve sibling parents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-wave-a-include-'));
  const dbPath = join(dir, 'inc.db');
  const db = new DatabaseSync(dbPath);
  const values: string[] = [];
  for (let i = 1; i <= 40; i++) values.push(`(${i}, 1, 'busy-${i}')`);
  values.push(`(41, 2, 'quiet-1')`, `(42, 2, 'quiet-2')`);
  db.exec(`
    create table project (id integer primary key, name text not null);
    create table note (id integer primary key, project_id integer not null references project(id), body text not null);
    insert into project (id, name) values (1, 'Busy'), (2, 'Quiet');
    insert into note (id, project_id, body) values ${values.join(', ')};
  `);
  db.close();
  const adapter = new SqliteAdapter(dbPath);
  try {
    const schema = await adapter.introspect();
    const projectTable = schema.tables.find((t) => t.name === 'project')!;
    const parentView = {
      id: 'projects',
      name: 'Projects',
      base: projectTable.id,
      columns: [{ path: 'id' }, { path: 'name' }],
    };
    const res = await runChildIncludes(
      adapter,
      schema,
      projectTable.id,
      parentView,
      ['id', 'name'],
      [
        { id: 1, name: 'Busy' },
        { id: 2, name: 'Quiet' },
      ],
      [
        {
          alias: 'notes',
          from: 'note',
          by: ['project_id'],
          show: ['id', 'body'],
          sort: 'id asc',
          limit: 3,
        },
      ],
      new Date(),
      {},
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.included.notes!.rowsByParent['1']?.length, 3);
    assert.deepEqual(
      res.included.notes!.rowsByParent['2']?.map((r) => r.body),
      ['quiet-1', 'quiet-2'],
    );
  } finally {
    await adapter.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('A3: compileCte enforces a bounded LIMIT on the outer query when omitted', () => {
  const schema = {
    dialect: 'sqlite' as const,
    label: 'test',
    foreignKeys: [],
    readAt: new Date().toISOString(),
    tables: [
      {
        id: 'orders',
        schema: 'main',
        name: 'orders',
        isView: false,
        columns: [
          { name: 'id', type: 'integer', nullable: false, primaryKey: true },
          { name: 'total', type: 'integer', nullable: false, primaryKey: false },
        ],
        primaryKey: ['id'],
        foreignKeys: [],
        indexes: [],
      },
    ],
  };
  const compiled = compileCte(
    schema,
    {
      with: [{ name: 'recent', from: 'orders', select: [{ column: 'id' }, { column: 'total' }] }],
      query: { from: 'recent', select: [{ column: 'id' }, { column: 'total' }] },
    },
    ANSI_STYLE,
  );
  assert.match(compiled.text, /LIMIT 2000$/);
  // Inner CTE step remains unconstrained when it omits limit.
  assert.doesNotMatch(compiled.text, /AS \(SELECT .* LIMIT /);
});

test('A3: encodeVbucketInt64 avoids cross-worker collisions in the same ms while keeping wire compatibility', () => {
  const ts = VBUCKET_INT64_EPOCH_MS + 123_456;
  const podA = encodeVbucketInt64(42, ts, undefined, 1);
  const podB = encodeVbucketInt64(42, ts, undefined, 2);
  assert.notEqual(podA, podB);
  assert.equal(decodeVbucketInt64(podA), 42);
  assert.equal(decodeVbucketInt64(podB), 42);
  // Explicit 10-bit sequence stays backwards-compatible.
  const explicit = encodeVbucketInt64(4095, ts, 1023);
  assert.equal(decodeVbucketInt64(explicit), 4095);
});

test('A3: RespSubscriber sends PING heartbeats and drops + reconnects with onReconnect flush when silent', async () => {
  let connections = 0;
  let sawPing = false;
  const server = createNetServer((socket) => {
    connections += 1;
    const connNum = connections;
    socket.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (text.includes('PING')) {
        sawPing = true;
        // On connection 1, simulate a half-open LB blackhole by NOT answering PING.
        // On connection 2, answer PONG normally.
        if (connNum > 1) socket.write('*2\r\n$4\r\npong\r\n$0\r\n\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  let reconnectFlushes = 0;
  const sub = new RespSubscriber({
    host: '127.0.0.1',
    port,
    tls: false,
    policy: { allowPrivate: true, allowLinkLocal: false },
    heartbeatMs: 80,
    commandTimeoutMs: 80,
    retryAfterMs: 50,
  });
  try {
    sub.subscribe('ch:invalidation', () => {}, {
      onReconnect: () => {
        reconnectFlushes += 1;
      },
    });
    const deadline = Date.now() + 2_000;
    while (reconnectFlushes === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(sawPing, true, 'expected RespSubscriber to send periodic PING heartbeat');
    assert.ok(connections >= 2, `expected reconnect after missed PING, saw ${connections} connections`);
    assert.ok(reconnectFlushes >= 1, 'expected onReconnect L1 flush after heartbeat drop');
  } finally {
    await sub.close();
    server.close();
  }
});

test('A3: openapi path-limit error interpolates numeric limit', () => {
  const paths: Record<string, unknown> = {};
  for (let i = 0; i < 2001; i++) paths[`/r${i}`] = {};
  assert.throws(() => readOpenApi({ openapi: '3.0.3', paths }), /at most 2000 are read\./);
});

test('A4: openaiBody enables streaming token usage and uses max_completion_tokens for reasoning/gpt-5 models', () => {
  const gpt4 = openaiBody({
    model: 'gpt-4o',
    system: 'Be helpful.',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 512,
  });
  assert.deepEqual(gpt4.stream_options, { include_usage: true });
  assert.equal(gpt4.max_tokens, 512);
  assert.equal('max_completion_tokens' in gpt4, false);

  const o3 = openaiBody({
    model: 'o3-mini',
    system: 'Be helpful.',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 1024,
  });
  assert.deepEqual(o3.stream_options, { include_usage: true });
  assert.equal(o3.max_completion_tokens, 1024);
  assert.equal('max_tokens' in o3, false);

  const gpt5 = openaiBody({
    model: 'gpt-5',
    system: 'Be helpful.',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 2048,
  });
  assert.equal(gpt5.max_completion_tokens, 2048);
});

test('A4: invokeExternalTool performs initialize + Mcp-Session-Id handshake against stateful MCP servers', async () => {
  let initialized = false;
  let closedSession = false;
  const SESSION = 'sess-stateful-42';
  const server = createHttpServer(async (req, res) => {
    if (req.method === 'DELETE') {
      closedSession = req.headers['mcp-session-id'] === SESSION;
      res.writeHead(200);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawText = Buffer.concat(chunks).toString('utf8');
    const body = rawText ? (JSON.parse(rawText) as { id?: number; method?: string; params?: Record<string, unknown> }) : {};
    if (body.method === 'initialize') {
      initialized = true;
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': SESSION });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'stateful', version: '1.0.0' } },
        }),
      );
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/call') {
      if (req.headers['mcp-session-id'] !== SESSION) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'Session required' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': SESSION });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: `echo:${String((body.params?.arguments as { q?: string })?.q ?? '')}` }] },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Not found' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  try {
    const out = await invokeExternalTool(
      {
        id: 'lookup',
        label: 'Lookup',
        description: 'Look up a record over stateful MCP.',
        kind: 'mcp',
        method: 'POST',
        access: 'read',
        url: `http://127.0.0.1:${port}/mcp`,
        mcpTool: 'lookup',
        input: { q: { type: 'string', required: true } },
      },
      { q: 'hello' },
    );
    assert.equal(initialized, true);
    assert.equal(closedSession, true);
    assert.equal(out.ok, true);
    assert.equal(out.output, 'echo:hello');
  } finally {
    server.close();
  }
});

test('A5: pwaServiceWorker caches same-origin immutable /assets/* bundles even when mounted under /{app}/ scope', () => {
  const urls = pwaUrls({ ...NO_MOUNT, apps: { billing: '/billing', ops: '/ops' } }, 'billing');
  const sw = pwaServiceWorker({ name: 'Billing' }, { light: '#fff', dark: '#111' }, urls);
  const scopeIdx = sw.indexOf('self.registration.scope');
  const navIdx = sw.indexOf("request.mode === 'navigate'");
  assert.ok(
    navIdx > 0 && scopeIdx > navIdx,
    'scope restriction should guard navigations so immutable /assets/* subresources stay cacheable',
  );
});

test('A5: messages.ts installLanguageReader isolates concurrent SSR locales via AsyncLocalStorage', async () => {
  const als = new AsyncLocalStorage<string>();
  installLanguageReader(() => als.getStore());
  try {
    await preloadMessageLanguage('es-MX');
    const [enResult, esResult] = await Promise.all([
      als.run('en-US', async () => {
        await new Promise((r) => setTimeout(r, 15));
        return message('navigation.search');
      }),
      als.run('es-MX', async () => {
        await new Promise((r) => setTimeout(r, 5));
        return message('navigation.search');
      }),
    ]);
    assert.equal(enResult, 'Search');
    assert.equal(esResult, 'Buscar');
  } finally {
    installLanguageReader(undefined);
  }
});

test('A7: ACP ENOENT rejects with typed AcpBinaryNotFoundError + installHint and checkAcpPresetAvailability resolves PATH', async () => {
  const client = createAcpClient({ command: 'claude-agent-acp', extraEnv: { PATH: '' } });
  let caught: unknown;
  try {
    await client.initialize();
  } catch (err) {
    caught = err;
  } finally {
    await client.close();
  }
  assert.ok(caught instanceof AcpBinaryNotFoundError, `expected AcpBinaryNotFoundError, got ${String(caught)}`);
  assert.equal(caught.code, 'ENOENT');
  assert.equal(caught.binary, 'claude-agent-acp');
  assert.match(caught.installHint ?? '', /@agentclientprotocol\/claude-agent-acp/);

  const missing = checkAcpPresetAvailability('claude-code', { env: { PATH: '' } });
  assert.equal(missing.preset, 'claude-code');
  assert.equal(missing.binary, 'claude-agent-acp');
  assert.equal(missing.available, false);
  assert.equal(missing.resolvedPath, null);
  assert.match(missing.installHint, /claude-agent-acp/);

  const codex = checkAcpPresetAvailability('codex', { env: { PATH: '' } });
  assert.equal(codex.binary, 'codex-acp');
  assert.match(codex.installHint, /@agentclientprotocol\/codex-acp/);

  const binDir = await mkdtemp(join(tmpdir(), 'mistri-acp-bin-'));
  try {
    const fakeBin = join(binDir, 'codex-acp');
    await writeFile(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(fakeBin, 0o755);
    const found = checkAcpPresetAvailability('codex', { env: { PATH: binDir } });
    assert.equal(found.preset, 'codex');
    assert.equal(found.binary, 'codex-acp');
    assert.equal(found.available, true);
    assert.equal(found.resolvedPath, fakeBin);
  } finally {
    await rm(binDir, { recursive: true, force: true });
  }
});

test('A7: definePage viewport: fixed parses cleanly and rejects unknown values', () => {
  const ctx = {
    tables: new Set<string>(),
    views: new Map(),
    resources: {},
    commands: new Set<string>(),
    actions: new Map(),
  };
  const parsed = parsePageView(
    {
      kind: 'page',
      label: 'Workbench',
      reads: [],
      layout: 'bare',
      viewport: 'fixed',
      component: { id: 'page-workbench', module: './pages/workbench.page.tsx', kind: 'page' },
    },
    'workbench',
    'views.workbench',
    ctx as never,
    new Map(),
  );
  assert.equal(parsed.view.layout, 'bare');
  assert.equal(parsed.view.viewport, 'fixed');

  assert.throws(
    () =>
      parsePageView(
        {
          kind: 'page',
          label: 'Bad',
          reads: [],
          viewport: 'fluid',
          component: { id: 'page-bad', module: './pages/bad.page.tsx', kind: 'page' },
        },
        'bad',
        'views.bad',
        ctx as never,
        new Map(),
      ),
    /viewport/,
  );
});

test('A7: mistri migrate up --no-check applies migrations and skips check phase; status --no-check is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-nocheck-'));
  try {
    await mkdir(join(dir, 'migrations'), { recursive: true });
    await writeFile(join(dir, 'migrations', 'V1__init.sql'), 'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT);\n', 'utf8');
    await writeFile(
      join(dir, 'app.json'),
      JSON.stringify({
        id: 'studio',
        name: 'Studio',
        data: { connection: 'main' },
        ui: { pwa: true },
        views: { items: { kind: 'list', from: 'item' } },
      }),
      'utf8',
    );
    await writeFile(
      join(dir, 'mistri.json'),
      JSON.stringify({ connections: [{ name: 'main', url: `sqlite:${join(dir, 'app.db')}` }] }),
      'utf8',
    );

    const statusLines: string[] = [];
    const badCode = await runMigrate(['status', '--no-check', '--app', dir, '--config', join(dir, 'mistri.json')], (line) =>
      statusLines.push(line),
    );
    assert.equal(badCode, 1);

    const lines: string[] = [];
    const code = await runMigrate(
      ['up', '--no-check', '--json', '--app', dir, '--config', join(dir, 'mistri.json')],
      (line) => lines.push(line),
      undefined,
      MIGRATE_APPS,
    );
    assert.equal(code, 0);
    const plan = JSON.parse(lines.join('\n')) as { phases: Array<{ phase: string; status: string; detail: string }> };
    const mig = plan.phases.find((p) => p.phase === 'migrations');
    const check = plan.phases.find((p) => p.phase === 'check');
    assert.equal(mig?.status, 'applied');
    assert.equal(check?.status, 'skipped');
    assert.match(check?.detail ?? '', /--no-check/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('A7: single-App root-mounted PWA manifest uses root start_url/scope and standalone display', () => {
  const urls = pwaUrls({ base: '', apps: { studio: '' } }, 'studio');
  assert.equal(urls.manifest, '/manifest.webmanifest');
  assert.equal(urls.start, '/');
  assert.equal(urls.scope, '/');
  const manifest = JSON.parse(pwaManifest({ name: 'Studio' }, { light: '#f8f9fa', dark: '#111827' }, urls)) as Record<string, unknown>;
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
});
