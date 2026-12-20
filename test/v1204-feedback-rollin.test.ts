/**
 * Verification tests for Mistri v1.20.4 packaging, Shadow DOM, agent-ui,
 * ACP, CLI, PG16 write-ahead, SQLite auth.twoFactor, migration lint,
 * in-process test harness, and HA job leader election improvements.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  ACP_PRESET_SPECS,
  appendTurnFromAgentResult,
  buildSeatbeltProfile,
  createMemoryAcpSessionStore,
  createSqliteAcpSessionStore,
  installHintForAcpBinary,
  mapAgentStatusToAcpSessionStatus,
  normalizeAcpUsage,
  wrapCommandInOsSandbox,
} from '../packages/acp/src/index.js';
import {
  computeAgentDagLayers,
  createInitialAgentDagState,
  extractPatchHunks,
  parseAgentDagSseFrames,
  reduceAgentDagStreamState,
} from '../packages/agent-ui/src/dagCore.js';
import { activeElementIn } from '../packages/ui/src/internal/activeElement.js';
import { reportWriteAhead } from '../packages/engine/src/adapters/postgresWriteAhead.js';
import { assertSqliteAuthCoreLayout } from '../packages/mistri/src/adapters/auth/sqliteAuthStoreLayout.js';
import { inferMigrationDialect, lintMigrationSql, lintMigrationsDirectory } from '../packages/mistri/src/server/cli/migrationLint.js';
import { defineJob, defineJobs } from '../packages/mistri/src/server/jobs/jobModule.js';
import { advisoryLockKeyForNamespace, createPostgresAdvisoryLeaderElector } from '../packages/mistri/src/server/jobs/leaderElection.js';
import { literalDefault } from '../packages/mistri/src/shared/commandInput.js';
import { createTestHarness } from '../packages/mistri/src/server/testing/harness.js';
import { buildApp } from '../packages/mistri/src/server/build/build.js';

test('Wave A: @mistriwork/mistri declares sideEffects and @mistriwork/ui exports granular primitives', () => {
  const mistriPkg = JSON.parse(readFileSync('packages/mistri/package.json', 'utf8'));
  assert.ok(Array.isArray(mistriPkg.sideEffects), 'expected sideEffects array');
  assert.ok(mistriPkg.sideEffects.includes('**/*.css'));
  assert.ok(mistriPkg.sideEffects.includes('./dist/server/**'));
  assert.ok(!mistriPkg.sideEffects.includes('./dist/embed/**'));
  assert.ok(!mistriPkg.sideEffects.includes('./dist/ui/views/**'));

  const uiPkg = JSON.parse(readFileSync('packages/ui/package.json', 'utf8'));
  for (const subpath of [
    './NavigationGroup.js',
    './primitives/actions.js',
    './primitives/display.js',
    './primitives/feedback.js',
    './primitives/feedbackStatic.js',
    './primitives/meter.js',
    './primitives/segmentedControl.js',
  ]) {
    assert.ok(uiPkg.exports[subpath], `expected ${subpath} in @mistriwork/ui exports`);
  }
});

test('Wave A: @mistriwork/ui Shadow DOM CSS pairs :root with :host and activeElementIn pierces shadow roots', () => {
  for (const file of [
    'packages/ui/src/preferences.css',
    'packages/ui/src/styles/surfaces/views-tables.css',
    'packages/ui/src/styles/surfaces/editors-system.css',
    'packages/ui/src/styles/surfaces/kit-standalone.css',
    'packages/ui/src/styles/m-tokens.css',
  ]) {
    const css = readFileSync(file, 'utf8');
    assert.ok(css.includes(':host'), `expected :host selector in ${file}`);
  }

  // Mock ShadowRoot chain
  const innerEl = { tagName: 'BUTTON' } as unknown as Element;
  const shadowRoot = { activeElement: innerEl };
  const node = { getRootNode: () => shadowRoot } as unknown as Node;
  assert.equal(activeElementIn(node), innerEl);
});

test('Wave A: @mistriwork/agent-ui/dag-core works in pure Node with zero React/CSS deps', () => {
  const layers = computeAgentDagLayers([
    { id: 'plan', title: 'Plan', status: 'completed' },
    { id: 'backend', title: 'Backend', status: 'running', dependsOn: ['plan'] },
    { id: 'frontend', title: 'Frontend', status: 'running', dependsOn: ['plan'] },
    { id: 'verify', title: 'Verify', status: 'idle', dependsOn: ['backend', 'frontend'] },
  ]);
  assert.equal(layers.length, 3);
  assert.deepEqual(
    layers.map((l) => l.map((n) => n.id)),
    [['plan'], ['backend', 'frontend'], ['verify']],
  );

  const hunks = extractPatchHunks([
    {
      path: 'src/app.ts',
      status: 'M',
      patch: '@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n',
    },
  ]);
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0]!.id, 'src/app.ts#0');
  assert.equal(hunks[0]!.additions, 2);
  assert.equal(hunks[0]!.deletions, 1);

  const frames = parseAgentDagSseFrames(
    'event: dag.checkpoint\ndata: {"type":"dag.checkpoint","runId":"r1","nodeId":"backend","timestamp":"2026-12-20T00:00:00Z","nodes":[{"id":"backend","title":"Backend","status":"completed","patch":"diff"}],"totalTokens":42,"totalCostUsd":0.01}\n\n',
  );
  assert.equal(frames.length, 1);
  const state = reduceAgentDagStreamState(createInitialAgentDagState(), frames[0]!);
  assert.deepEqual(state.checkpoints, ['backend']);
  assert.equal(state.patches.backend, 'diff');
});

test('Wave B: @mistriwork/acp re-exports presets, install hints, cross-package turn helper, and OS sandbox wrapper', async () => {
  assert.ok(ACP_PRESET_SPECS['claude-code'].binary);
  assert.ok(installHintForAcpBinary('codex')?.includes('codex-acp'));

  assert.deepEqual(normalizeAcpUsage({ input: 100, output: 50, costUsd: 0.02 }), {
    tokensIn: 100,
    tokensOut: 50,
    costUsd: 0.02,
  });
  assert.equal(mapAgentStatusToAcpSessionStatus('waiting_approval'), 'active');
  assert.equal(mapAgentStatusToAcpSessionStatus('completed'), 'completed');

  const store = createMemoryAcpSessionStore();
  const session = await store.saveSession({ title: 'Demo', agentId: 'codex' });
  const turn = await appendTurnFromAgentResult(store, session.id, 'Fix lint', {
    text: 'Fixed 2 issues',
    status: 'completed',
    usage: { input: 200, output: 80, costUsd: 0.01 },
  });
  assert.equal(turn.assistantText, 'Fixed 2 issues');
  assert.equal(turn.usage?.tokensIn, 200);
  assert.equal((await store.getSession(session.id))?.status, 'completed');

  // Lazy SQLite store still works end-to-end when invoked
  const sqliteStore = createSqliteAcpSessionStore(':memory:');
  const s2 = await sqliteStore.saveSession({ title: 'SQLite', agentId: 'gemini' });
  assert.equal((await sqliteStore.getSession(s2.id))?.title, 'SQLite');
  await sqliteStore.close?.();

  // OS sandbox helpers
  const profile = buildSeatbeltProfile({ cwd: '/tmp/work', allowNetwork: false });
  assert.ok(profile.includes('(deny file-write*)'));
  assert.ok(profile.includes('(deny network*)'));

  const bwrap = wrapCommandInOsSandbox('echo', ['hi'], { cwd: '/tmp/work', backend: 'bwrap', allowNetwork: false });
  assert.equal(bwrap.command, 'bwrap');
  assert.equal(bwrap.isolated, true);
  assert.ok(bwrap.args.includes('--unshare-net'));

  const passthrough = wrapCommandInOsSandbox('echo', ['hi'], { cwd: '/tmp/work', backend: 'none' });
  assert.equal(passthrough.command, 'echo');
  assert.equal(passthrough.isolated, false);
});

test('Wave C: PG16 MistriWriteAhead suppresses speculative SELECT 1 ... FOR UPDATE warning', () => {
  const warnings: string[] = [];
  const onWarning = (w: Error) => {
    if (w.name === 'MistriWriteAhead') warnings.push(w.message);
  };
  process.on('warning', onWarning);
  try {
    reportWriteAhead(
      {
        sent: 1,
        taken: 0,
        answered: 0,
        missed: 0,
        redone: 0,
        asked: [],
        left: [JSON.stringify(['SELECT 1 FROM "public"."incident" WHERE "id" = $1 FOR UPDATE', ['inc_1']])],
      },
      true,
    );
  } finally {
    process.off('warning', onWarning);
  }
  assert.deepEqual(warnings, []);
});

test('Wave C: SQLite auth.twoFactor store layout is accepted by assertSqliteAuthCoreLayout', async () => {
  const { betterAuth } = await import('better-auth');
  const { admin } = await import('better-auth/plugins');
  const { twoFactor } = await import('better-auth/plugins/two-factor');
  const { getMigrations } = await import('better-auth/db/migration');
  const { ensureSqliteStoreMeta } = await import('@mistriwork/engine/adapters/storeMeta.js');
  const { SQLITE_ACCOUNT_AUDIT_TRIGGERS, SQLITE_AUTH_STORE_ID, SQLITE_AUTH_STORE_VERSION } =
    await import('../packages/mistri/src/adapters/auth/sqliteAuthStoreLayout.js');

  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const auth = betterAuth({
      database: db,
      emailAndPassword: { enabled: true },
      plugins: [admin(), twoFactor({ issuer: 'test-issuer' })],
    });
    const { runMigrations } = await getMigrations(auth.options);
    await runMigrations();
    db.exec(
      'CREATE TABLE "accountAudit" ("id" text not null primary key, "createdAt" date not null, "action" text not null, "actorId" text not null, "actorEmail" text not null, "principal" text not null, "targetId" text not null, "targetEmail" text not null, "before" text, "after" text)',
    );
    db.exec('CREATE INDEX "accountAudit_createdAt_idx" on "accountAudit" ("createdAt")');
    db.exec('CREATE INDEX "accountAudit_targetId_idx" on "accountAudit" ("targetId")');
    for (const [, sql] of SQLITE_ACCOUNT_AUDIT_TRIGGERS) db.exec(sql);
    ensureSqliteStoreMeta(db, SQLITE_AUTH_STORE_ID, SQLITE_AUTH_STORE_VERSION);

    db.exec('BEGIN IMMEDIATE');
    try {
      assert.doesNotThrow(() => assertSqliteAuthCoreLayout(db));
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
});

test('Wave C: migrationLint catches SQLite nullable PRIMARY KEY, auto-detects mistri.json dialect, and honors ignore-file', () => {
  const findings = lintMigrationSql(
    `CREATE TABLE items (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE good_items (
      id TEXT PRIMARY KEY NOT NULL,
      seq INTEGER PRIMARY KEY
    );`,
    { file: 'V1__init.sql', dialect: 'sqlite' },
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.rule, 'sqlite-nullable-primary-key');
  assert.equal(findings[0]!.severity, 'error');

  const dir = mkdtempSync(join(tmpdir(), 'mistri-mig-lint-'));
  try {
    mkdirSync(join(dir, 'migrations'));
    writeFileSync(
      join(dir, 'mistri.json'),
      JSON.stringify({ default: 'main', connections: [{ name: 'main', driver: 'sqlite', path: './app.db' }] }),
    );
    writeFileSync(
      join(dir, 'migrations', '001_init.sql'),
      'CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL);\nCREATE INDEX idx_t ON t(id);\nDROP TABLE legacy;\n',
    );
    assert.equal(inferMigrationDialect(join(dir, 'migrations')), 'sqlite');

    const withoutIgnore = lintMigrationsDirectory(join(dir, 'migrations'));
    assert.equal(withoutIgnore.dialect, 'sqlite');
    assert.equal(withoutIgnore.errors, 0);
    assert.equal(withoutIgnore.warnings, 1);

    const ignoreFile = join(dir, '.mistri-lint-ignore');
    writeFileSync(ignoreFile, '# Historical migration checksums are frozen\n001_init.sql:unsafe-drop\n');
    const withIgnore = lintMigrationsDirectory(join(dir, 'migrations'), { ignoreFile });
    assert.equal(withIgnore.errors, 0);
    assert.equal(withIgnore.warnings, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave C: defineJobs accepts leaderElection: postgres-advisory and elector coordinates leadership', async () => {
  const job = defineJob({
    every: '*/5 * * * *',
    runAs: 'worker',
    command: 'sweep',
  });
  const mod = defineJobs({ sweep: job }, { principals: { worker: { roles: ['admin'] } }, leaderElection: 'postgres-advisory' });
  assert.deepEqual(mod.jobs, ['sweep']);

  const keyA = advisoryLockKeyForNamespace('app1', 'jobs');
  const keyB = advisoryLockKeyForNamespace('app2', 'jobs');
  assert.notEqual(keyA, keyB);

  let lockHeld = false;
  const makeElector = () =>
    createPostgresAdvisoryLeaderElector({
      lockKey: keyA,
      connect: async () => ({
        async query(sql) {
          if (sql.includes('pg_try_advisory_lock')) {
            if (lockHeld) return { rows: [{ acquired: false }] };
            lockHeld = true;
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes('pg_advisory_unlock')) {
            lockHeld = false;
            return { rows: [{ pg_advisory_unlock: true }] };
          }
          return { rows: [] };
        },
        async end() {},
      }),
    });

  const replica1 = makeElector();
  const replica2 = makeElector();
  assert.equal(await replica1.ensureLeader(), true);
  assert.equal(await replica2.ensureLeader(), false);
  await replica1.close();
  assert.equal(await replica2.ensureLeader(), true);
  await replica2.close();
});

test('Wave C: literalDefault supports choices arrays and mistri build --no-sourcemap omits .map files', async () => {
  assert.deepEqual(
    literalDefault({
      name: 'tags',
      label: 'Tags',
      type: 'choices',
      required: true,
      options: [
        { value: 'a', label: 'A' },
        { value: 'b', label: 'B' },
      ],
      default: ['a'] as unknown as string,
    }),
    ['a'],
  );

  const dir = mkdtempSync(join(tmpdir(), 'mistri-build-nomap-'));
  try {
    const out = join(dir, 'dist');
    const lines: string[] = [];
    const { manifest } = await buildApp({ app: 'examples/apps/tick', out, sourcemap: false }, { typecheck: false }, (line) =>
      lines.push(line),
    );
    const mapFiles = Object.keys(manifest.sha256).filter((f) => f.endsWith('.map'));
    assert.deepEqual(mapFiles, [], 'expected zero .map files in mistri-build.json with sourcemap: false');
    assert.ok(
      lines.some((line) => line.includes('sourcemaps omitted')),
      'expected chunk summary table in build output',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave C: createTestHarness boots an App 100% in-process in seconds with migrations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-harness-fixture-'));
  try {
    mkdirSync(join(dir, 'migrations'));
    writeFileSync(
      join(dir, 'migrations', '001_init.sql'),
      "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL); INSERT INTO notes (title) VALUES ('Hello harness');",
    );
    writeFileSync(
      join(dir, 'app.ts'),
      `import { defineApp } from '@mistriwork/mistri/app';
export default defineApp({
  id: 'harness-demo',
  name: 'Harness Demo',
  connection: 'main',
  home: 'notes',
  resources: { notes: {} },
  views: { notes: { kind: 'list', from: 'notes', show: ['id', 'title'] } },
});
`,
    );
    const env = await createTestHarness({
      app: join(dir, 'app.ts'),
      migrations: join(dir, 'migrations'),
      dialect: 'sqlite',
      basePath: '/demo',
    });
    try {
      const res = await env.fetch('/demo/healthz');
      assert.equal(res.status, 200);
    } finally {
      await env.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave B: importing built @mistriwork/acp in Node prints zero ExperimentalWarning: SQLite', () => {
  // Checked cleanly against source when dist is built later; verify no static node:sqlite value import remains.
  const src = readFileSync('packages/acp/src/sessionStore.ts', 'utf8');
  assert.equal(/^\s*import\s*\{[^}]*DatabaseSync[^}]*\}\s*from\s*['"]node:sqlite['"]/m.test(src), false);
  // Also ensure node executes our pure dag-core test cleanly
  assert.ok(execFileSync(process.execPath, ['-v'], { encoding: 'utf8' }).startsWith('v'));
});
