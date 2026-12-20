/**
 * Comprehensive verification suite for Mistri v1.20.0 (Agentic Next-Gen & Studio):
 * - Epic 3.4: Read-before-write row-policy triggers (double-booking EXISTS + aggregate credit-limit SUM,
 *             static authority.lock read-footprint verification, and transactional row-scope containment proof)
 * - Epic 4.3: Persistent SQLite / PostgreSQL-queryable / Memory ACP session stores, restart survival & turn forking
 * - Epic 4.4: `mistri eval run` CLI with deterministic cassette replay, JSON/JUnit output, & per-tenant/per-role AI cost guard
 * - Epic 5.1: `mistri migrate diff` forward/rollback SQL generation & `mistri check --migrations` safety linter
 * - Epic 5.2: `mistri studio` Dev Observer v2 (SQL waterfall, policy trace, search debugger, offline sim, HMAC webhook replay)
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { readSqliteTrigger } from '../packages/engine/src/adapters/scoped/sqliteTriggers.js';
import { resolveTriggerEffects } from '../packages/engine/src/adapters/scoped/triggerEffects.js';
import { createTriggerProof } from '../packages/engine/src/adapters/scoped/triggerProof.js';
import { sayEffect } from '../packages/mistri/src/server/commands/triggerLock.js';
import {
  createMemoryAcpSessionStore,
  createPostgresAcpSessionStore,
  createSqliteAcpSessionStore,
  type PostgresQueryable,
} from '../packages/acp/src/sessionStore.js';
import { createAssistantCostGuard } from '../packages/mistri/src/server/assistant/assistantCostBudget.js';
import { defineEvalSuite, renderEvalJunitXml, runEvalCommand, runEvalSuite } from '../packages/mistri/src/server/cli/evalCommand.js';
import { lintMigrationSql, lintMigrationsDirectory } from '../packages/mistri/src/server/cli/migrationLint.js';
import { diffDeclarativeSchemas, runMigrateDiffCommand } from '../packages/mistri/src/server/cli/migrateDiffCommand.js';
import { runCheck } from '../packages/mistri/src/server/build/check.js';
import { createDevStudio } from '../packages/mistri/src/server/http/devStudio.js';
import { runStudioCommand } from '../packages/mistri/src/server/cli/studioCommand.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.writableEnded) res.writeHead(500).end(String(err));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('Epic 3.4: Bounded read-before-write row-policy triggers (double-booking EXISTS & aggregate SUM) parse, lock, and enforce scope containment', async () => {
  // 1. Parse double-booking EXISTS check on own table & aggregate credit-limit SUM guard on ledger
  const bookingSql = `CREATE TRIGGER no_double_booking BEFORE INSERT ON booking BEGIN
    SELECT RAISE(ABORT, 'overlapping booking')
    WHERE EXISTS (SELECT 1 FROM booking WHERE org_id = NEW.org_id AND room_id = NEW.room_id AND start_ts < NEW.end_ts AND end_ts > NEW.start_ts);
  END`;
  const parsedBooking = readSqliteTrigger('no_double_booking', bookingSql, new Set());
  assert.equal(parsedBooking.validates, false);
  assert.equal(parsedBooking.effects?.length, 1);
  assert.equal(parsedBooking.effects?.[0]?.kind, 'read');
  assert.equal(parsedBooking.effects?.[0]?.scan?.aggregate, 'exists');
  assert.deepEqual(Object.keys(parsedBooking.effects?.[0]?.key ?? {}).sort(), ['org_id', 'room_id']);

  const creditSql = `CREATE TRIGGER enforce_credit_limit BEFORE INSERT ON invoice BEGIN
    SELECT RAISE(ABORT, 'credit limit exceeded')
    WHERE (SELECT COALESCE(SUM(amount), 0) FROM invoice WHERE org_id = NEW.org_id AND status = 'open') + NEW.amount > 10000;
  END`;
  const parsedCredit = readSqliteTrigger('enforce_credit_limit', creditSql, new Set());
  assert.equal(parsedCredit.validates, false);
  assert.equal(parsedCredit.effects?.length, 1);
  assert.equal(parsedCredit.effects?.[0]?.scan?.aggregate, 'sum');
  assert.equal(parsedCredit.effects?.[0]?.scan?.column, 'amount');

  // 2. Static catalog resolution & authority.lock read-footprint formatting
  const dir = tmpDir('mistri-v1200-trig-');
  try {
    const dbPath = join(dir, 'app.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE booking (id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, room_id INTEGER NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL);
      CREATE TABLE invoice (id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL);
      ${bookingSql};
      ${creditSql};
    `);
    db.close();

    const adapter = new SqliteAdapter(dbPath, 'app');
    const schema = await adapter.introspect();
    const resolved = resolveTriggerEffects({
      schema,
      writable: new Set(['booking', 'invoice']),
      triggered: new Map([
        ['booking', [parsedBooking]],
        ['invoice', [parsedCredit]],
      ]),
      foldCase: true,
      keys: (table) => [table.columns.filter((c) => c.primaryKey).map((c) => c.name)],
      comparison: (table, col) => {
        const c = table.columns.find((x) => x.name === col);
        if (!c) return undefined;
        return { type: c.type.toUpperCase(), collation: 'BINARY', exact: true, said: c.type, keyable: true, declared: c.type };
      },
    });
    const judgedBooking = resolved.get('booking')![0]!;
    const judgedCredit = resolved.get('invoice')![0]!;
    assert.equal(judgedBooking.unaccepted, undefined);
    assert.equal(judgedCredit.unaccepted, undefined);
    assert.match(
      sayEffect(judgedBooking.effects![0]!),
      /^reads exists from booking where booking\.org_id = NEW\.org_id and booking\.room_id = NEW\.room_id/,
    );
    assert.match(sayEffect(judgedCredit.effects![0]!), /^reads sum\(amount\) from invoice where invoice\.org_id = NEW\.org_id/);

    // 3. Transactional row-policy containment proof: in-scope org succeeds; cross-org key fails closed!
    const proof = createTriggerProof(
      {
        named: new Map([['booking', new Map([['no_double_booking', judgedBooking.digest]])]]),
      },
      {
        tables: schema.tables,
        foreignKeys: schema.foreignKeys,
        triggered: resolved,
        foldCase: true,
        scope: {
          booking: { groups: [[{ column: 'org_id', op: '=', value: 'org-alpha' }]] },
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

    const bookingTable = schema.tables.find((t) => t.id === 'booking')!;
    // Allowed: NEW.org_id === 'org-alpha' matches actor's row policy directly
    await assert.doesNotReject(() =>
      proof.before(bookingTable, { kind: 'insert' }, { new: { org_id: 'org-alpha', room_id: 7, start_ts: 10, end_ts: 20 }, old: null }),
    );
    // Refused: NEW.org_id === 'org-beta' would scan hidden rows -> fails closed before write!
    await assert.rejects(
      () =>
        proof.before(bookingTable, { kind: 'insert' }, { new: { org_id: 'org-beta', room_id: 7, start_ts: 10, end_ts: 20 }, old: null }),
      /REFUSED:.*outside the principal's rows/,
    );
    await adapter.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 4.3: Persistent SQLite, PostgreSQL-adapter, and Memory ACP session stores survive restarts and fork from any historical turn', async () => {
  const dir = tmpDir('mistri-v1200-acp-');
  try {
    const dbPath = join(dir, 'acp.db');
    const store1 = createSqliteAcpSessionStore(dbPath);
    const saved = await store1.saveSession({
      id: 'sess-main',
      title: 'Refactor auth',
      agentId: 'claude-code',
      model: 'claude-sonnet-4-5',
      cwd: '/repo',
      tenantId: 'acme',
      actorId: 'alice',
    });
    assert.equal(saved.id, 'sess-main');
    const t0 = await store1.appendTurn('sess-main', {
      prompt: 'Inspect auth.ts',
      assistantText: 'Found 2 session checks.',
      stopReason: 'end_turn',
      toolCalls: [{ toolCallId: 'tc_1', title: 'read_file auth.ts', kind: 'read', status: 'completed' }],
      diffs: [],
      usage: { tokensIn: 500, tokensOut: 120, costUsd: 0.004 },
    });
    assert.equal(t0.turnIndex, 0);
    const t1 = await store1.appendTurn('sess-main', {
      prompt: 'Patch verifySession()',
      assistantText: 'Applied patch.',
      stopReason: 'end_turn',
      toolCalls: [{ toolCallId: 'tc_2', title: 'edit auth.ts', kind: 'edit', status: 'completed' }],
      diffs: [{ path: 'src/auth.ts', oldText: 'old', newText: 'new' }],
      usage: { tokensIn: 800, tokensOut: 300, costUsd: 0.008 },
    });
    assert.equal(t1.turnIndex, 1);
    await store1.close?.();

    // Reopen from disk to prove restart durability + fork from turn 0
    const store2 = createSqliteAcpSessionStore(dbPath);
    try {
      const replayed = await store2.replaySession('sess-main');
      assert.ok(replayed);
      assert.equal(replayed.turns.length, 2);
      assert.equal(replayed.toolCalls.length, 2);
      assert.equal(replayed.diffs.length, 1);
      assert.equal(replayed.totalTokensIn, 1300);
      assert.equal(replayed.totalTokensOut, 420);

      const forked = await store2.forkSession('sess-main', {
        newSessionId: 'sess-fork-0',
        title: 'Alternative auth fix',
        upToTurnIndex: 0,
      });
      assert.equal(forked.session.parentSessionId, 'sess-main');
      assert.equal(forked.session.forkedFromTurnIndex, 0);
      assert.equal(forked.turns.length, 1);
      assert.equal(forked.turns[0]!.prompt, 'Inspect auth.ts');
      assert.equal(forked.diffs.length, 0);

      // Appending to fork does not mutate original session
      await store2.appendTurn('sess-fork-0', {
        prompt: 'Use JWT instead',
        assistantText: 'Switched to JWT.',
        usage: { tokensIn: 400, tokensOut: 100, costUsd: 0.003 },
      });
      assert.equal((await store2.getTurns('sess-main')).length, 2);
      assert.equal((await store2.getTurns('sess-fork-0')).length, 2);
    } finally {
      await store2.close?.();
    }

    // Memory store parity
    const mem = createMemoryAcpSessionStore();
    await mem.saveSession({ id: 'm1', title: 'Mem', agentId: 'codex' });
    await mem.appendTurn('m1', { prompt: 'hi', assistantText: 'hello' });
    const mFork = await mem.forkSession('m1', { upToTurnIndex: 0 });
    assert.equal(mFork.turns.length, 1);

    // PostgreSQL store SQL parameterization & schema creation check (mock PostgresQueryable)
    const pgQueries: string[] = [];
    const mockPg: PostgresQueryable = {
      async query(text, values) {
        pgQueries.push(text.trim());
        if (text.includes('INSERT INTO') && text.includes('_mistri_acp_sessions')) {
          return {
            rows: [
              {
                id: values?.[0],
                title: values?.[1],
                agent_id: values?.[2],
                status: 'active',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              } as Record<string, unknown>,
            ] as never,
          };
        }
        return { rows: [] };
      },
    };
    const pgStore = await createPostgresAcpSessionStore(mockPg, { schema: 'agent_state' });
    const pgSess = await pgStore.saveSession({ id: 'pg-1', title: 'PG Session', agentId: 'gemini' });
    assert.equal(pgSess.id, 'pg-1');
    assert.ok(pgQueries.some((q) => q.includes('"agent_state"."_mistri_acp_sessions"')));
    assert.ok(pgQueries.some((q) => q.includes('"agent_state"."_mistri_acp_turns"')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 4.4: mistri eval run replays cassettes with JSON/JUnit output and AssistantCostGuard enforces per-tenant/per-role soft warnings & hard stops', async () => {
  const dir = tmpDir('mistri-v1200-eval-');
  try {
    const cassettePath = join(dir, 'support.cassette.json');
    writeFileSync(
      cassettePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            key: 'k1',
            said: 'What is the refund policy?',
            request: { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'What is the refund policy?' }] },
            reply: {
              content: [
                { type: 'tool_use', id: 'tu_1', name: 'search_knowledge', input: { q: 'refund' } },
                { type: 'text', text: 'Refunds are issued within 30 days of purchase.' },
              ],
              stopReason: 'end_turn',
              usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0 },
            },
          },
        ],
      }),
    );

    const suitePath = join(dir, 'support.eval.json');
    writeFileSync(
      suitePath,
      JSON.stringify({
        name: 'support-assistant',
        cassette: './support.cassette.json',
        cases: [
          {
            id: 'refund-policy',
            prompt: 'What is the refund policy?',
            mustContain: ['30 days'],
            mustNotContain: ['no refunds'],
            expectedTools: ['search_knowledge'],
            forbiddenTools: ['delete_record'],
            maxTokens: 500,
          },
        ],
      }),
    );

    const junitOut = join(dir, 'junit.xml');
    let stdout = '';
    const code = await runEvalCommand(['run', '--suite', suitePath, '--replay', '--format', 'junit', '--out', junitOut], {
      write: (s) => {
        stdout += s;
      },
      err: () => {},
    });
    assert.equal(code, 0, stdout);
    const xml = readFileSync(junitOut, 'utf8');
    assert.match(xml, /<testsuite name="support-assistant" tests="1" failures="0"/);
    assert.match(xml, /<testcase classname="support-assistant" name="refund-policy"/);

    // Failing eval case emits failure element in JUnit XML and non-zero exit code
    const failingSuite = defineEvalSuite({
      name: 'strict-suite',
      cases: [
        {
          id: 'too-expensive',
          prompt: 'hello',
          maxTokens: 10,
          run: () => ({ answer: 'ok', toolsCalled: [], tokensIn: 40, tokensOut: 20, latencyMs: 5 }),
        },
      ],
    });
    const failReport = await runEvalSuite(failingSuite);
    assert.equal(failReport.failed, 1);
    assert.match(renderEvalJunitXml(failReport), /<failure /);

    // Per-tenant / per-role AI cost guard with soft-warning event + hard stop
    const warnings: Array<{ metric: string; ratio: number }> = [];
    const guard = createAssistantCostGuard({
      config: {
        default: { maxTokensPerDay: 10_000, maxUsdPerDay: 5.0, softWarningRatio: 0.8 },
        tenants: { acme: { maxTokensPerDay: 1_000, maxUsdPerDay: 0.5, softWarningRatio: 0.8 } },
        roles: { intern: { maxTokensPerDay: 500, maxUsdPerRun: 0.1 } },
      },
      onWarning: (ev) => warnings.push({ metric: ev.metric, ratio: ev.ratio }),
    });

    // Intern in acme gets tighter role limit (500 tokens/day)
    const d1 = guard.record({ tenantId: 'acme', roles: ['intern'], runId: 'r1' }, 420, 0.04);
    assert.equal(d1.allowed, true);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]!.metric, 'tokens_day');
    assert.ok(warnings[0]!.ratio >= 0.8);

    // Pushing past 500 triggers hard stop
    const d2 = guard.record({ tenantId: 'acme', roles: ['intern'], runId: 'r1' }, 100, 0.01);
    assert.equal(d2.allowed, false);
    assert.equal(d2.code, 'budget_exceeded');
    assert.ok((d2.retryAfterSec ?? 0) >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 5.1: mistri migrate diff generates forward/rollback SQL and mistri check --migrations catches unsafe DDL locks', async () => {
  const dir = tmpDir('mistri-v1200-mig-');
  try {
    const oldSchema = join(dir, 'old.sql');
    const newSchema = join(dir, 'new.sql');
    writeFileSync(oldSchema, `CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER NOT NULL, legacy TEXT);`);
    writeFileSync(
      newSchema,
      `CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open');
       CREATE TABLE audit_log (id INTEGER PRIMARY KEY, detail TEXT NOT NULL);
       CREATE INDEX idx_orders_status ON orders (status);`,
    );

    const diff = diffDeclarativeSchemas(readFileSync(oldSchema, 'utf8'), readFileSync(newSchema, 'utf8'), 'postgres');
    assert.equal(diff.hasChanges, true);
    assert.match(diff.upSql, /CREATE TABLE audit_log/);
    assert.match(diff.upSql, /ALTER TABLE "orders" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'open'/);
    assert.match(diff.upSql, /ALTER TABLE "orders" DROP COLUMN "legacy"/);
    assert.match(diff.upSql, /CREATE INDEX CONCURRENTLY idx_orders_status/);
    assert.match(diff.downSql, /DROP TABLE IF EXISTS "audit_log"/);
    assert.match(diff.downSql, /DROP INDEX CONCURRENTLY IF EXISTS "idx_orders_status"/);

    const migDir = join(dir, 'migrations');
    let out = '';
    const diffCode = await runMigrateDiffCommand(
      ['--from', oldSchema, '--to', newSchema, '--dialect', 'postgres', '--dir', migDir, '--name', 'add_audit', '--write'],
      { write: (s) => (out += s), err: () => {} },
    );
    assert.equal(diffCode, 0, out);
    assert.ok(existsSync(join(migDir, 'V1__add_audit.sql')));
    assert.ok(existsSync(join(migDir, 'V1__add_audit.down.sql')));

    // Safety linter catches NOT NULL without DEFAULT, non-concurrent PG index, and honors mistri-lint-ignore
    const unsafeSql = `
      ALTER TABLE orders ADD COLUMN secret TEXT NOT NULL;
      CREATE INDEX idx_bad ON orders (secret);
      -- mistri-lint-ignore: unsafe-drop
      DROP TABLE legacy_scratch;
    `;
    const findings = lintMigrationSql(unsafeSql, { file: 'V2__bad.sql', dialect: 'postgres' });
    assert.deepEqual(
      findings.map((f) => f.rule),
      ['not-null-without-default', 'non-concurrent-index'],
    );

    // Wire end-to-end through `mistri check --migrations <dir>`
    writeFileSync(join(migDir, 'V2__unsafe.sql'), unsafeSql);
    const dirReport = lintMigrationsDirectory(migDir, { dialect: 'postgres' });
    assert.equal(dirReport.ok, false);
    assert.equal(dirReport.errors, 2);

    let checkOut = '';
    const checkExit = await runCheck(['--migrations', migDir, '--dialect', 'postgres', '--json'], (line) => {
      checkOut += `${line}\n`;
    });
    assert.notEqual(checkExit, 0);
    const parsedCheck = JSON.parse(checkOut) as { ok: boolean; errors: number };
    assert.equal(parsedCheck.ok, false);
    assert.equal(parsedCheck.errors, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Epic 5.2: mistri studio Dev Observer v2 serves SQL waterfall, policy inspector, search debugger, offline sim, and signed HMAC webhook replay', async () => {
  const app = parseAppConfig(
    {
      id: 'desk',
      name: 'Support Desk',
      sources: { main: { connection: 'main', default: true } },
      resources: {
        ticket: { access: 'write', hidden: ['internal_note'], audit: { reads: true } },
      },
      views: { tickets: { kind: 'list', from: 'ticket' } },
      home: 'tickets',
      auth: {
        rows: 'policy',
        roles: {
          agent: { read: ['ticket'], write: ['ticket'] },
          viewer: { read: ['ticket'] },
        },
      },
    },
    'test',
  );

  // Local webhook sink verifying Studio's HMAC signature
  let receivedSig = '';
  let receivedTs = '';
  let receivedBody = '';
  const secret = 'studio-replay-secret-32chars-0001';

  await withHttpServer(
    async (req, res) => {
      receivedSig = String(req.headers['x-mistri-signature'] ?? '');
      receivedTs = String(req.headers['x-mistri-timestamp'] ?? '');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      receivedBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ received: true }));
    },
    async (sinkOrigin) => {
      const studio = createDevStudio({
        app,
        commands: [
          { id: 'closeTicket', target: 'ticket', offline: 'queue' },
          { id: 'wireTransfer', target: 'ticket', offline: 'reject' },
        ],
        inbound: [
          {
            name: 'stripe',
            path: '/api/inbound/stripe',
            secretEnv: 'STRIPE_TEST_SECRET',
            signatureHeader: 'x-mistri-signature',
            timestampHeader: 'x-mistri-timestamp',
            prefix: 'sha256=',
          },
        ],
        targetOrigin: sinkOrigin,
        env: { STRIPE_TEST_SECRET: secret },
        search: {
          async search(_col: string, q: string) {
            return q.includes('billing') ? [{ id: 't_42', score: 0.98, snippet: 'Billing question' }] : [];
          },
        },
      });

      await withHttpServer(
        async (req, res) => {
          if (!(await studio.handle(req, res))) res.writeHead(404).end();
        },
        async (studioUrl) => {
          // 1. Cockpit HTML UI
          const htmlRes = await fetch(`${studioUrl}/`);
          assert.equal(htmlRes.status, 200);
          assert.match(await htmlRes.text(), /Mistri Studio v2 — Support Desk/);

          // 2. SQL round-trip waterfall trace ingestion & read
          const postTrace = await fetch(`${studioUrl}/__studio/api/traces`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              method: 'GET',
              path: '/api/records/ticket/1',
              status: 200,
              totalMs: 14.2,
              statements: [
                { wave: 1, sql: 'SELECT * FROM ticket WHERE id = $1', durationMs: 2.1, rows: 1 },
                { wave: 2, sql: 'SELECT * FROM comment WHERE ticket_id = $1', durationMs: 3.4, rows: 5 },
              ],
            }),
          });
          assert.equal(postTrace.status, 201);
          const traces = (await (await fetch(`${studioUrl}/__studio/api/traces`)).json()) as {
            count: number;
            avgRoundTrips: number;
            traces: Array<{ roundTrips: number }>;
          };
          assert.equal(traces.count, 1);
          assert.equal(traces.avgRoundTrips, 2);

          // 3. Live row-policy & grant trace inspector
          const pol = (await (
            await fetch(`${studioUrl}/__studio/api/policy-explain`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ role: 'viewer', resource: 'ticket', action: 'write' }),
            })
          ).json()) as { allowed: boolean; hiddenFields: string[]; auditedReads: boolean };
          assert.equal(pol.allowed, false);
          assert.deepEqual(pol.hiddenFields, ['internal_note']);
          assert.equal(pol.auditedReads, true);

          // 4. Full-text search debugger
          const searchRes = (await (
            await fetch(`${studioUrl}/__studio/api/search-debug`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ collection: 'ticket', query: 'billing help' }),
            })
          ).json()) as { attached: boolean; hitCount: number; tokens: string[] };
          assert.equal(searchRes.attached, true);
          assert.equal(searchRes.hitCount, 1);
          assert.deepEqual(searchRes.tokens, ['billing', 'help']);

          // 5. Offline PWA queue simulator
          const sim = (await (
            await fetch(`${studioUrl}/__studio/api/offline-sim`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                queue: [
                  { idempotencyKey: 'k1', command: 'closeTicket', expectedVersion: 2 },
                  { idempotencyKey: 'k1', command: 'closeTicket' },
                  { idempotencyKey: 'k2', command: 'wireTransfer' },
                ],
              }),
            })
          ).json()) as { queued: number; duplicates: number; rejected: number };
          assert.equal(sim.queued, 1);
          assert.equal(sim.duplicates, 1);
          assert.equal(sim.rejected, 1);

          // 6. Signed inbound webhook replay tool
          const replay = (await (
            await fetch(`${studioUrl}/__studio/api/webhook-replay`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ endpoint: 'stripe', payload: { id: 'evt_1' }, timestamp: '1700000000' }),
            })
          ).json()) as { status: number; dryRun: boolean };
          assert.equal(replay.dryRun, false);
          assert.equal(replay.status, 200);
          const expected = `sha256=${createHmac('sha256', secret).update(`${receivedTs}.${receivedBody}`).digest('hex')}`;
          assert.equal(receivedSig, expected);
        },
      );
    },
  );

  // CLI smoke check (--port 0 --once)
  let cliLine = '';
  const studioExit = await runStudioCommand(['--port', '0', '--once'], {
    write: (s) => (cliLine += s),
    err: () => {},
  });
  assert.equal(studioExit, 0);
  assert.match(cliLine, /Mistri Studio v2 listening on http:\/\/127\.0\.0\.1:\d+\//);
});
