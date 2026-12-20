/**
 * End-to-end verification suite for Mistri v1.20.1 (Epics 1.1–1.6):
 * - Epic 1.1: PostgreSQL bounded read-before-write row-policy triggers (EXISTS + aggregate SUM/COUNT)
 * - Epic 1.2: Declarative `assistant.budgets` DSL + durable SQLite/PostgreSQL cost ledgers
 * - Epic 1.3: `mistri acp --session-store sqlite:` + JSON-RPC `session/list`, `session/resume`, `session/fork`
 * - Epic 1.4: Live `mistri dev --studio` embedded `/__studio`, SSE trace stream, slow-query filtering & HTTP tap
 * - Epic 1.5: Typed App API SSE client (`AsyncIterable<AppStreamEvent>`) & TanStack Query hook codegen
 * - Epic 1.6: Lightweight `queryFragments.ts` (`andQuery`, `splitClauseTail`, `quoteQueryValue`)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createJsonRpcPeer } from '../packages/engine/src/server/jsonrpc.js';
import { andQuery, quoteQueryValue, splitClauseTail } from '../packages/engine/src/shared/queryFragments.js';
import { postgresTriggerAnalyzer, postgresTriggersByTable } from '../packages/engine/src/adapters/scoped/postgresTriggers.js';
import { postgresTriggerStatement } from '../packages/engine/src/adapters/scoped/postgresTriggerTree.js';
import { resolveTriggerEffects } from '../packages/engine/src/adapters/scoped/triggerEffects.js';
import { createTriggerProof } from '../packages/engine/src/adapters/scoped/triggerProof.js';
import { parseAppAssistant } from '../packages/mistri/src/shared/appAssistant.js';
import {
  createAssistantCostGuard,
  createPostgresAssistantCostLedger,
  createSqliteAssistantCostLedger,
} from '../packages/mistri/src/server/assistant/assistantCostBudget.js';
import { createMistriAcpAgentSession, createSqliteMistriAcpSessionStore } from '../packages/mistri/src/server/acp/acpAgentServer.js';
import { runAcpCommand } from '../packages/mistri/src/server/cli/acpCommand.js';
import { createDevStudio } from '../packages/mistri/src/server/http/devStudio.js';
import { prepareDev } from '../packages/mistri/src/server/cli/devMode.js';
import { renderApiClient } from '../packages/mistri/src/server/api/apiClientGen.js';
import { renderApiReactHooks } from '../packages/mistri/src/server/api/apiHooksGen.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';

const PG_URL = process.env.TABLEWALK_TEST_PG;

test('Epic 1.1: PostgreSQL bounded read-before-write triggers (EXISTS & aggregate SUM) parse, prove scope, and fail closed on live PG', async (t) => {
  if (!PG_URL) {
    t.skip('TABLEWALK_TEST_PG is not set');
    return;
  }
  const pgSpec = 'pg';
  const pgMod = (await import(pgSpec)) as {
    default: {
      Pool: new (opts: { connectionString: string }) => {
        connect(): Promise<{
          query<R = Record<string, unknown>>(
            sql: string | { text: string; values?: readonly unknown[]; queryMode?: string },
            values?: readonly unknown[],
          ): Promise<{ rows: R[]; fields: { name: string; dataTypeID?: number }[]; rowCount: number | null }>;
          release(): void;
        }>;
        end(): Promise<void>;
      };
    };
  };
  const pool = new pgMod.default.Pool({ connectionString: PG_URL });
  const schemaName = `v1201_trig_${Date.now()}`;
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`
      CREATE TABLE ${schemaName}.booking (
        id SERIAL PRIMARY KEY,
        org_id TEXT NOT NULL,
        room_id INT NOT NULL,
        start_ts INT NOT NULL,
        end_ts INT NOT NULL
      );
      CREATE TABLE ${schemaName}.expense (
        id SERIAL PRIMARY KEY,
        org_id TEXT NOT NULL,
        amount INT NOT NULL
      );
      CREATE FUNCTION ${schemaName}.check_overlap() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM ${schemaName}.booking
          WHERE org_id = NEW.org_id AND room_id = NEW.room_id AND start_ts < NEW.end_ts AND end_ts > NEW.start_ts
        ) THEN
          RAISE EXCEPTION 'double booking';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER no_overlap BEFORE INSERT ON ${schemaName}.booking
        FOR EACH ROW EXECUTE FUNCTION ${schemaName}.check_overlap();

      CREATE FUNCTION ${schemaName}.check_budget() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF COALESCE((SELECT SUM(amount) FROM ${schemaName}.expense WHERE org_id = NEW.org_id), 0) + NEW.amount > 1000 THEN
          RAISE EXCEPTION 'budget exceeded';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER enforce_budget BEFORE INSERT ON ${schemaName}.expense
        FOR EACH ROW EXECUTE FUNCTION ${schemaName}.check_budget();
    `);

    await client.query('BEGIN');
    const rowsRes = await client.query(postgresTriggerStatement(true), [
      [schemaName, schemaName],
      ['booking', 'expense'],
    ]);
    const byTable = await postgresTriggersByTable(rowsRes.rows, postgresTriggerAnalyzer(client));
    await client.query('ROLLBACK');

    const bookingTrig = byTable.get(`${schemaName}.booking`)?.triggers.find((tr) => tr.name === 'no_overlap');
    const expenseTrig = byTable.get(`${schemaName}.expense`)?.triggers.find((tr) => tr.name === 'enforce_budget');
    assert.ok(bookingTrig?.effects?.length === 1, `Expected bounded EXISTS effect, got: ${JSON.stringify(bookingTrig)}`);
    assert.equal(bookingTrig.effects![0]!.scan?.aggregate, 'exists');
    assert.equal(bookingTrig.unaccepted, undefined);

    assert.ok(expenseTrig?.effects?.length === 1, `Expected bounded SUM effect, got: ${JSON.stringify(expenseTrig)}`);
    assert.equal(expenseTrig.effects![0]!.scan?.aggregate, 'sum');
    assert.equal(expenseTrig.effects![0]!.scan?.column, 'amount');
    assert.equal(expenseTrig.unaccepted, undefined);

    const schema: DatabaseSchema = {
      label: 'pg-v1201',
      dialect: 'postgres',
      readAt: new Date().toISOString(),
      foreignKeys: [],
      tables: [
        {
          id: `${schemaName}.booking`,
          name: 'booking',
          schema: schemaName,
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'org_id', type: 'text', nullable: false, primaryKey: false },
            { name: 'room_id', type: 'integer', nullable: false, primaryKey: false },
            { name: 'start_ts', type: 'integer', nullable: false, primaryKey: false },
            { name: 'end_ts', type: 'integer', nullable: false, primaryKey: false },
          ],
        },
        {
          id: `${schemaName}.expense`,
          name: 'expense',
          schema: schemaName,
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'org_id', type: 'text', nullable: false, primaryKey: false },
            { name: 'amount', type: 'integer', nullable: false, primaryKey: false },
          ],
        },
      ],
    };

    const resolved = resolveTriggerEffects({
      schema,
      writable: new Set(schema.tables.map((tbl) => tbl.id)),
      triggered: new Map([
        [`${schemaName}.booking`, [bookingTrig]],
        [`${schemaName}.expense`, [expenseTrig]],
      ]),
      foldCase: false,
      keys: (table) => [table.columns.filter((c) => c.primaryKey).map((c) => c.name)],
      comparison: (table, col) => {
        const c = table.columns.find((x) => x.name === col);
        if (!c) return undefined;
        return { type: c.type.toUpperCase(), collation: 'default', exact: true, said: c.type, keyable: true, declared: c.type };
      },
    });
    const proof = createTriggerProof(
      {
        named: new Map([
          [`${schemaName}.booking`, new Map([['no_overlap', bookingTrig.digest!]])],
          [`${schemaName}.expense`, new Map([['enforce_budget', expenseTrig.digest!]])],
        ]),
      },
      {
        tables: schema.tables,
        foreignKeys: [],
        triggered: resolved,
        foldCase: true,
        scope: {
          [`${schemaName}.booking`]: { groups: [[{ column: 'org_id', op: '=', value: 'org-a' }]] },
          [`${schemaName}.expense`]: { groups: [[{ column: 'org_id', op: '=', value: 'org-a' }]] },
        },
        guards: () => ({
          query: async () => ({ columns: [], rows: [], total: 0, ms: 0, sql: { text: '', params: [] } }),
          count: async () => 1,
        }),
        lockedRead: async () => ({ rows: [] }),
        read: async () => ({ rows: [] }),
        parents: async () => {},
        parentsBefore: async () => {},
        refuse: (reason) => {
          throw new Error(`REFUSED: ${reason}`);
        },
      },
    );

    const bookingTable = schema.tables[0]!;
    await assert.doesNotReject(() =>
      proof.before(bookingTable, { kind: 'insert' }, { new: { org_id: 'org-a', room_id: 1, start_ts: 10, end_ts: 20 }, old: null }),
    );
    await assert.rejects(
      () => proof.before(bookingTable, { kind: 'insert' }, { new: { org_id: 'org-b', room_id: 1, start_ts: 10, end_ts: 20 }, old: null }),
      /REFUSED/,
    );
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    client.release();
    await pool.end();
  }
});

test('Epic 1.2: Declarative assistant.budgets DSL parsing and durable SQLite/PostgreSQL cost ledger survival across restarts', async () => {
  const parsed = parseAppAssistant(
    {
      budgets: {
        default: { maxTokensPerDay: 50_000, maxUsdPerDay: 5, softWarningRatio: 0.8 },
        tenants: { acme: { maxTokensPerDay: 10_000, maxUsdPerRun: 0.5 } },
        roles: { agent: { maxTokensPerDay: 2_000, softWarningRatio: 0.75 } },
      },
    },
    { roles: ['admin', 'agent'], actions: {} },
    'assistant',
  );
  assert.ok(parsed);
  assert.equal(parsed.budgets?.default?.maxTokensPerDay, 50_000);
  assert.equal(parsed.budgets?.tenants?.acme?.maxTokensPerDay, 10_000);
  assert.equal(parsed.budgets?.roles?.agent?.maxTokensPerDay, 2_000);

  assert.throws(
    () =>
      parseAppAssistant({ budgets: { roles: { nonexistent: { maxTokensPerDay: 100 } } } }, { roles: ['admin'], actions: {} }, 'assistant'),
    /not declared in auth\.roles/,
  );

  // Durable SQLite ledger survives process restart
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v1201-budget-'));
  try {
    const dbPath = join(dir, 'cost.db');
    const fixedNow = () => Date.UTC(2026, 11, 20, 10, 0, 0);
    const ledger1 = createSqliteAssistantCostLedger(dbPath);
    const guard1 = createAssistantCostGuard({ config: parsed.budgets!, now: fixedNow, ledger: ledger1 });
    const rec1 = guard1.record({ tenantId: 'acme', roles: ['agent'] }, 1_600, 0.12);
    assert.equal(rec1.allowed, true);
    assert.equal(rec1.warnings.length, 1);
    assert.equal(rec1.warnings[0]!.metric, 'tokens_day');
    ledger1.close?.();

    // Reopen fresh guard against same SQLite DB: usage must be hydrated!
    const ledger2 = createSqliteAssistantCostLedger(dbPath);
    const guard2 = createAssistantCostGuard({ config: parsed.budgets!, now: fixedNow, ledger: ledger2 });
    const blocked = guard2.check({ tenantId: 'acme', roles: ['agent'] }, 500, 0.05);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, 'budget_exceeded');
    assert.equal(blocked.snapshot.dayTokens, 1_600);
    ledger2.close?.();

    // PG ledger adapter contract check
    const rows = new Map<string, { tokens: number; usd: number }>();
    const pgLedger = await createPostgresAssistantCostLedger({
      async query(text, values = []) {
        if (text.includes('SELECT tokens, usd')) {
          const hit = rows.get(`${values[0]}|${values[1]}`);
          return { rows: hit ? [hit] : [] };
        }
        if (text.includes('INSERT INTO mistri_assistant_cost_day')) {
          const k = `${values[0]}|${values[1]}`;
          const prev = rows.get(k) ?? { tokens: 0, usd: 0 };
          rows.set(k, { tokens: prev.tokens + Number(values[2]), usd: prev.usd + Number(values[3]) });
        }
        return { rows: [] };
      },
    });
    const pgGuard1 = createAssistantCostGuard({ config: parsed.budgets!, now: fixedNow, ledger: pgLedger });
    pgGuard1.record({ tenantId: 'acme', roles: ['agent'] }, 1_900, 0.2);
    await new Promise((r) => setTimeout(r, 15));
    const pgGuard2 = createAssistantCostGuard({ config: parsed.budgets!, now: fixedNow, ledger: pgLedger });
    await pgGuard2.hydrate({ tenantId: 'acme', roles: ['agent'] });
    const pgDecision = pgGuard2.check({ tenantId: 'acme', roles: ['agent'] }, 200, 0.01);
    assert.equal(pgDecision.allowed, false);
    assert.equal(pgDecision.snapshot.dayTokens, 1_900);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 1.3: mistri acp --session-store sqlite: and JSON-RPC session/list, session/resume, session/fork', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v1201-acp-'));
  try {
    const dbPath = join(dir, 'acp.db');

    // 1. CLI --session-store sqlite: flag wiring
    let receivedStore = false;
    const code = await runAcpCommand(['--session-store', `sqlite:${dbPath}`], {
      createSession: (opts) => {
        receivedStore = Boolean(opts.sessionStore);
        return { closed: Promise.resolve(), close() {} };
      },
    });
    assert.equal(code, 0);
    assert.equal(receivedStore, true);

    // 2. Live JSON-RPC session/list, session/fork, restart, session/resume
    const store1 = createSqliteMistriAcpSessionStore(dbPath);
    await store1.saveSession({
      id: 'sess_root',
      cwd: dir,
      mode: 'ask',
      history: [
        { role: 'user', content: 'Turn 0 question' },
        { role: 'assistant', content: 'Turn 0 answer' },
        { role: 'user', content: 'Turn 1 question' },
        { role: 'assistant', content: 'Turn 1 answer' },
      ],
    });

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const server = createMistriAcpAgentSession({ input: clientToServer, output: serverToClient, sessionStore: store1 });
    const updates: unknown[] = [];
    const client = createJsonRpcPeer({
      input: serverToClient,
      output: clientToServer,
      onNotification: (_m, p) => {
        updates.push(p);
      },
    });

    const init = await client.request<{ agentCapabilities: Record<string, unknown> }>('initialize', { protocolVersion: 1 });
    assert.equal(init.agentCapabilities.sessionList, true);
    assert.equal(init.agentCapabilities.sessionResume, true);
    assert.equal(init.agentCapabilities.sessionFork, true);

    const listed = await client.request<{ sessions: Array<{ sessionId: string; messageCount: number }> }>('session/list', {});
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0]!.sessionId, 'sess_root');
    assert.equal(listed.sessions[0]!.messageCount, 4);

    // Fork up to turn index 0 (only first user + assistant messages = 2 messages)
    const forked = await client.request<{ sessionId: string; parentSessionId: string; forkedFromTurnIndex: number; messageCount: number }>(
      'session/fork',
      { sessionId: 'sess_root', upToTurnIndex: 0 },
    );
    assert.equal(forked.parentSessionId, 'sess_root');
    assert.equal(forked.forkedFromTurnIndex, 0);
    assert.equal(forked.messageCount, 2);

    // Close first server & reopen fresh server against same SQLite DB
    client.close();
    server.close();
    await store1.close?.();

    const store2 = createSqliteMistriAcpSessionStore(dbPath);
    const c2s2 = new PassThrough();
    const s2c2 = new PassThrough();
    const server2 = createMistriAcpAgentSession({ input: c2s2, output: s2c2, sessionStore: store2 });
    const client2 = createJsonRpcPeer({ input: s2c2, output: c2s2 });

    const resumed = await client2.request<{ sessionId: string; parentSessionId?: string; messageCount: number }>('session/resume', {
      sessionId: forked.sessionId,
    });
    assert.equal(resumed.sessionId, forked.sessionId);
    assert.equal(resumed.parentSessionId, 'sess_root');
    assert.equal(resumed.messageCount, 2);

    await assert.rejects(() => client2.request('session/resume', { sessionId: 'does_not_exist' }), /Unknown session/);

    client2.close();
    server2.close();
    await store2.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 1.4: Embedded mistri dev --studio, live SSE trace streaming, slow-query filtering, and HTTP tap', async () => {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'development' };
  const devDir = mkdtempSync(join(tmpdir(), 'mistri-v1201-dev-'));
  try {
    // Check prepareDev parses --studio cleanly (without failing on unknown flag)
    assert.throws(() => prepareDev(['--app', devDir, '--studio'], env), /mistri\.json|No App|app/i);
    assert.equal(env.MISTRI_DEV_STUDIO, '1');
  } finally {
    rmSync(devDir, { recursive: true, force: true });
  }

  const studio = createDevStudio({ embedded: true, app: { id: 'desk', name: 'Desk', resources: {}, views: {} } });
  const srv = createServer((req, res) => {
    void studio.handle(req, res).then((handled) => {
      if (handled) return;
      studio.tapHttpRequest(req, res, () => [{ wave: 1, sql: 'SELECT 1', durationMs: 1.5, rows: 1 }]);
      res.writeHead(200, { 'content-type': 'text/plain' }).end('app-root');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const addr = srv.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    // Embedded mode leaves `/` for the App and mounts Studio at `/__studio`
    const rootRes = await fetch(`${base}/`);
    assert.equal(await rootRes.text(), 'app-root');

    const studioRes = await fetch(`${base}/__studio`);
    assert.equal(studioRes.status, 200);
    assert.match(await studioRes.text(), /Mistri Studio — Desk/);

    // Live SSE stream receives new trace pushed via recordTrace
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/__studio/api/traces/stream`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    assert.match(decoder.decode(firstChunk.value), /: ok/);

    studio.recordTrace({
      id: 'tr_slow',
      method: 'GET',
      path: '/api/slow',
      status: 200,
      totalMs: 42.5,
      roundTrips: 3,
      statements: [{ wave: 1, sql: 'SELECT 1', durationMs: 10 }],
      at: new Date().toISOString(),
    });
    const sseChunk = await reader.read();
    const sseText = decoder.decode(sseChunk.value);
    assert.match(sseText, /event: trace/);
    assert.match(sseText, /"id":"tr_slow"/);
    ac.abort();
    reader.releaseLock();

    // Filtered GET /__studio/api/traces?minMs=20&minWaves=2 returns only matching trace
    const filtered = (await (await fetch(`${base}/__studio/api/traces?minMs=20&minWaves=2`)).json()) as {
      count: number;
      traces: Array<{ id: string }>;
    };
    assert.equal(filtered.count, 1);
    assert.equal(filtered.traces[0]!.id, 'tr_slow');
  } finally {
    studio.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('Epic 1.5 & 1.6: App API SSE client/hooks codegen and lightweight queryFragments helpers', async () => {
  const sseDoc = {
    openapi: '3.1.0',
    'x-mistri-document': 'app-api',
    info: { title: 'Desk', version: '1.0.0' },
    servers: [{ url: 'https://desk.example/api/apps/desk/v1' }],
    paths: {
      '/tickets': {
        get: {
          operationId: 'listTickets',
          summary: 'List tickets',
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } } },
          },
        },
      },
      '/events/stream': {
        get: {
          operationId: 'streamEvents',
          summary: 'Stream live App events',
          parameters: [{ name: 'topics', in: 'query', required: false, schema: { type: 'string' } }],
          responses: { '200': { description: 'SSE stream', content: { 'text/event-stream': { schema: { type: 'string' } } } } },
        },
      },
    },
  };

  const clientSrc = renderApiClient(sseDoc);
  assert.match(clientSrc, /export type AppStreamEvent/);
  assert.match(clientSrc, /function createStreamTransport/);
  assert.match(clientSrc, /streamEvents:[\s\S]*AsyncIterable<AppStreamEvent>/);
  assert.match(clientSrc, /Last-Event-ID/);

  const hooksSrc = renderApiReactHooks(sseDoc, { clientImport: './client.js' });
  assert.match(hooksSrc, /export function useListTickets/);
  assert.match(hooksSrc, /export function useStreamEvents/);
  assert.match(hooksSrc, /useQueryClient/);
  assert.match(hooksSrc, /invalidateQueries/);

  // Non-SSE spec omits SSE transport (backwards-compatible)
  const plainDoc = { ...sseDoc, paths: { '/tickets': sseDoc.paths['/tickets'] } };
  assert.doesNotMatch(renderApiClient(plainDoc), /createStreamTransport/);

  // Epic 1.6: lightweight queryFragments parity
  assert.equal(
    andQuery('status = open or status = pending', 'priority = 1 sort id desc'),
    '(status = open or status = pending) and priority = 1 sort id desc',
  );
  assert.deepEqual(splitClauseTail('where a = 1 sort b desc limit 10'), { head: 'a = 1', tail: 'sort b desc limit 10' });
  assert.equal(quoteQueryValue(42), '42');
  assert.equal(quoteQueryValue('select'), '"select"');
  assert.equal(quoteQueryValue('a "b" \\c'), '"a \\"b\\" \\\\c"');
});
