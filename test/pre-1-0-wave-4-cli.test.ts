import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { AppDef } from '../packages/mistri/src/shared/app.js';
import { referenceReadWarnings, whereTemplateWarnings } from '../packages/mistri/src/server/app/appMachineChecks.js';
import { lintComponents } from '../packages/mistri/src/server/app/componentLint.js';
import { previewImportsUsed, previewKeysUsed } from '../packages/mistri/src/shared/preview.js';
import { runAgent } from '../packages/mistri/src/server/cli/agentInit.js';
import { runExplain } from '../packages/mistri/src/server/build/explain.js';
import { runCheck } from '../packages/mistri/src/server/build/check.js';
import { jobLeaseIntegrationWarnings } from '../packages/mistri/src/server/build/checkExtras.js';
import { prepareShotSqliteCopy } from '../packages/mistri/src/server/build/shotCopy.js';
import { runShot } from '../packages/mistri/src/server/build/shot.js';
import { appMcpStartupOptions } from '../packages/engine/src/server/cli/startupOptions.js';
import { parseArgs } from '../packages/engine/src/server/cli/args.js';
import { contextLines } from '../packages/engine/src/server/config/profile.js';
import { appThemeWarnings } from '../packages/engine/src/shared/theme.js';
import { PERMISSIONS_POLICY } from '../packages/engine/src/server/http/baselineHeaders.js';
import { isDevIgnoredPath } from '../packages/mistri/src/server/cli/devSupervisor.js';
import { movesApp } from '../packages/mistri/src/server/app/appWatch.js';
import { configLocations } from '../packages/engine/src/server/config/locations.js';
import { appAuthStore, localAuthStore } from '../packages/mistri/src/server/auth/auth.js';
import { plan, readRows } from '../packages/engine/src/server/migrate/history.js';
import { runApiTokenMaintenance } from '../packages/mistri/src/server/cli/apiTokenMaintenance.js';
import { TEST_CONTROL_PATHS } from '../packages/mistri/src/server/testing/control.js';
import { createTestClient } from '../packages/mistri/src/server/testing/client.js';
import { parseAppConfig, resolveResources } from '../packages/mistri/src/shared/app.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { defineCommand } from '../packages/mistri/src/server/commands/businessCommands.js';
import { field } from '../packages/mistri/src/server/commands/commandFields.js';

const defineApp = (raw: unknown) => parseAppConfig(raw, 'app.ts');
const ROOT = resolve(import.meta.dirname, '..');
const TSX_IMPORT = import.meta.resolve('tsx');

function makeOrdersSchema(): DatabaseSchema {
  return {
    dialect: 'sqlite',
    label: 'orders',
    readAt: '2026-01-01T00:00:00Z',
    tables: [
      {
        id: 'orders',
        name: 'orders',
        schema: 'main',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'status', type: 'TEXT', primaryKey: false, nullable: false },
          {
            name: 'customer_id',
            type: 'INTEGER',
            primaryKey: false,
            nullable: false,
            references: { table: 'customers', column: 'id' },
          },
          { name: 'meta', type: 'JSON', primaryKey: false, nullable: true },
          { name: 'first_name', type: 'TEXT', primaryKey: false, nullable: true },
          { name: 'last_name', type: 'TEXT', primaryKey: false, nullable: true },
        ],
      },
      {
        id: 'customers',
        name: 'customers',
        schema: 'main',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'name', type: 'TEXT', primaryKey: false, nullable: false },
        ],
      },
    ],
    foreignKeys: [
      { name: 'fk_orders_customer', from: { table: 'orders', columns: ['customer_id'] }, to: { table: 'customers', columns: ['id'] } },
    ],
  };
}

describe('static command checks (where templates and local binding reference reads)', () => {
  test('whereTemplateWarnings catches unknown columns and bad vocabulary values without false positives on interpolations', () => {
    const schema = makeOrdersSchema();
    const app = defineApp({
      id: 'shop',
      name: 'Shop',
      connection: 'main',
      resources: {
        orders: {
          access: 'write',
          machine: {
            column: 'status',
            states: {
              open: {},
              closed: { final: true },
            },
          },
        },
      },
      views: { all: { kind: 'list', from: 'orders' } },
      home: 'all',
    });

    const badCol = defineCommand({
      source: 'main',
      target: 'orders',
      read: ['orders'],
      input: {},
      handle: async ({ db }) => {
        const rows = await (db as unknown as { orders: { where: (s: TemplateStringsArray) => Promise<unknown> } }).orders
          .where`missing_col = 'open'`;
        return { rows };
      },
    });
    const badVocab = defineCommand({
      source: 'main',
      target: 'orders',
      read: ['orders'],
      input: {},
      handle: async ({ db }) => {
        const rows = await (db as unknown as { orders: { where: (s: TemplateStringsArray) => Promise<unknown> } }).orders
          .where`status = 'archived'`;
        return { rows };
      },
    });
    const goodDynamic = defineCommand({
      source: 'main',
      target: 'orders',
      read: ['orders'],
      input: { st: field.text() },
      handle: async ({ db }, input) => {
        const st = input.st;
        const rows = await (db as unknown as { orders: { where: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> } }).orders
          .where`status = ${st} and id > 0`;
        return { rows };
      },
    });

    const warnings = whereTemplateWarnings(app, schema, { badCol, badVocab, goodDynamic });
    assert.ok(warnings.some((w) => w.includes('badCol') && w.includes('missing_col')));
    assert.ok(warnings.some((w) => w.includes('badVocab') && w.includes('archived')));
    assert.ok(!warnings.some((w) => w.includes('goodDynamic')));
  });

  test('referenceReadWarnings follows local const object bindings into db.<table>.insert(row)', () => {
    const schema = makeOrdersSchema();
    const app = defineApp({
      id: 'shop',
      name: 'Shop',
      connection: 'main',
      resources: { orders: {}, customers: {} },
      views: { all: { kind: 'list', from: 'orders' } },
      home: 'all',
    });

    const cmd = defineCommand({
      source: 'main',
      target: 'orders',
      write: ['orders'],
      input: { customerId: field.number() },
      handle: async ({ db }, input) => {
        const row = {
          customer_id: input.customerId,
          status: 'open',
        };
        await (db as unknown as { orders: { insert: (r: Record<string, unknown>) => Promise<unknown> } }).orders.insert(row);
        return { ok: true };
      },
    });

    const warnings = referenceReadWarnings(app, schema, { createOrder: cmd });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /createOrder/);
    assert.match(warnings[0], /customer_id/);
    assert.match(warnings[0], /customers/);
  });
});

describe('generic createTestClient and test-control resetLimits path', () => {
  test('createTestClient accepts optional TRows and TCommands type parameters and preserves runtime API', () => {
    type Rows = { orders: { id: number; status: string } };
    type Commands = { close: { input: { id: number }; result: { closed: boolean } } };
    const client = createTestClient<Rows, Commands>('http://127.0.0.1:1', { app: 'shop' });
    assert.equal(typeof client.rows, 'function');
    assert.equal(typeof client.command, 'function');
    assert.equal(TEST_CONTROL_PATHS.resetLimits, '/api/test/reset-limits');
  });
});

describe('preview report accuracy and agentInit markers', () => {
  test('previewKeysUsed ignores defaulted assistant keys and narrows computed text to JSON-member expressions', () => {
    const schema = makeOrdersSchema();
    const app = defineApp({
      id: 'shop',
      name: 'Shop',
      connection: 'main',
      assistant: { instructions: 'Assist with orders.' },
      resources: {
        orders: {
          computed: {
            full_name: { value: "first_name || ' ' || last_name", type: 'text' },
          },
        },
      },
      views: { all: { kind: 'list', from: 'orders' } },
      home: 'all',
    });
    // Simulate a cloned app object where authored WeakMap identity is absent.
    const cloned = JSON.parse(JSON.stringify(app)) as AppDef;
    const keys = previewKeysUsed(cloned, schema);
    assert.ok(!keys.includes('assistant.reasoning'));
    assert.ok(!keys.includes('assistant.presentations'));
    assert.ok(!keys.includes('assistant.defaultPresentation'));
    assert.ok(!keys.includes('resources.*.computed.*[type=text]'));

    const jsonApp = defineApp({
      id: 'shop2',
      name: 'Shop 2',
      connection: 'main',
      resources: {
        orders: {
          computed: {
            meta_tag: { value: 'meta.tag', type: 'text' },
          },
        },
      },
      views: { all: { kind: 'list', from: 'orders' } },
      home: 'all',
    });
    const jsonKeys = previewKeysUsed(jsonApp, schema);
    assert.ok(!jsonKeys.includes('resources.*.computed.*[type=text]'));
  });

  test('previewImportsUsed finds preview subpath imports and omits graduated UI/OpenFeature subpaths', () => {
    const found = previewImportsUsed([
      `import { defineApp } from '@mistriwork/mistri/app';`,
      `import { Chart } from '@mistriwork/mistri/charts';`,
      `import { useBehavior } from '@mistriwork/mistri/behaviors';`,
      `import { createOpenFeatureProvider } from '@mistriwork/mistri/openfeature';`,
      `import { defineAgent } from '@mistriwork/mistri/agents';`,
    ]);
    assert.deepEqual(found, ['@mistriwork/mistri/agents']);
  });

  test('agentInit marks Preview entry points and adds concise operational hints in AGENTS.md', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-agent-init-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const code = await runAgent(
      ['init', '--dir', dir],
      () => {},
      () => {},
    );
    assert.equal(code, 0);
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    assert.match(text, /\/agents` \(Preview\)/);
    assert.doesNotMatch(text, /\/behaviors` \(Preview\)/);
    assert.doesNotMatch(text, /\/charts` \(Preview\)/);
    assert.doesNotMatch(text, /\/openfeature` \(Preview\)/);
    assert.match(text, /Node\.js 24\+/);
    assert.match(text, /tsc --noEmit/);
    assert.match(text, /--live/);
  });
});

describe('component-native-control detects multi-line JSX identically to single-line JSX', () => {
  test('multi-line input and select produce findings at exact opening line', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-multiline-jsx-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = 'pages/filter.page.tsx';
    mkdirSync(join(dir, 'pages'), { recursive: true });
    writeFileSync(
      join(dir, file),
      [
        'export default function FilterBar() {',
        '  return (',
        '    <div>',
        '      <input',
        '        type="text"',
        '        name="q"',
        '      />',
        '      <select',
        '        name="status"',
        '      >',
        '        <option value="a">A</option>',
        '      </select>',
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
    );
    const compiled: Parameters<typeof lintComponents>[1] = {
      entries: {
        FilterBar: { kind: 'page', js: '', css: '', sources: [file] },
      },
      files: {},
    };
    const pages = new Map([
      [
        'FilterBar',
        {
          key: 'filter',
          path: 'filter',
          title: 'Filter',
          resources: [] as string[],
          commands: [] as string[],
          actions: [] as string[],
          loaders: [] as string[],
        },
      ],
    ]);
    const result = await lintComponents(dir, compiled, pages as never);
    const nativeWarnings = result.warnings.filter((w) => w.text.includes('[component-native-control]'));
    assert.equal(nativeWarnings.length, 2);
    assert.equal(nativeWarnings[0].line, 4);
    assert.match(nativeWarnings[0].text, /<input>/);
    assert.equal(nativeWarnings[1].line, 8);
    assert.match(nativeWarnings[1].text, /<select>/);
  });
});

describe('check polish, explain runtime codes, --max-warnings, config errors under --brief, and job lease warning', () => {
  test('contextLines prints the actual --config path rather than hardcoded mistri.json', () => {
    const lines = contextLines({
      config: { path: resolve(ROOT, 'custom/app-config.json'), from: 'flag' },
      app: { path: resolve(ROOT, 'app'), from: 'profile' },
      entries: {},
      over: {},
    });
    assert.ok(lines.some((line) => line.includes('app-config.json')));
    assert.ok(!lines.some((line) => line.includes('mistri.json')));
  });

  test('mistri explain handles runtime refusal codes', () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runExplain(
      ['invalid_result'],
      (l) => out.push(l),
      (l) => err.push(l),
    );
    assert.equal(code, 0);
    assert.equal(err.length, 0);
    assert.match(out.join('\n'), /invalid_result/);
    assert.match(out.join('\n'), /runtime refusal/i);

    const out2: string[] = [];
    assert.equal(
      runExplain(
        ['tenant_context_unavailable'],
        (l) => out2.push(l),
        () => {},
      ),
      0,
    );
    assert.match(out2.join('\n'), /tenant_context_unavailable/);

    const out3: string[] = [];
    assert.equal(
      runExplain(
        ['no_such_form'],
        (l) => out3.push(l),
        () => {},
      ),
      0,
    );
    assert.match(out3.join('\n'), /no_such_form/);
  });

  test('mistri check --brief prints config error to stderr instead of exiting silently', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-brief-config-err-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const badConfig = join(dir, 'bad.json');
    writeFileSync(badConfig, '{ not valid json');
    writeFileSync(
      join(dir, 'app.json'),
      JSON.stringify({
        id: 'tiny',
        name: 'Tiny',
        connection: 'main',
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
      }),
    );
    const out: string[] = [];
    const code = await runCheck(['--brief', '--app', dir, '--config', badConfig], (l) => out.push(l));
    assert.notEqual(code, 0);
    assert.ok(out.join('\n').length > 0, 'expected config error message under --brief');
  });

  test('mistri check --max-warnings rejects when warnings exceed limit and emits [read-audit-retention-unset]', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-max-warnings-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'data.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);');
    db.close();
    writeFileSync(
      join(dir, 'app.json'),
      JSON.stringify({
        id: 'auditapp',
        name: 'Audit App',
        connection: 'main',
        resources: {
          items: {
            audit: { reads: true },
          },
        },
        views: {
          items: { kind: 'list', from: 'items' },
        },
        home: 'items',
      }),
    );
    const configPath = join(dir, 'mistri.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        connections: [{ name: 'main', url: `sqlite:${dbPath}`, writable: true }],
      }),
    );
    const jsonOut: string[] = [];
    const codeFail = await runCheck(
      ['--json', '--max-warnings', '0', '--app', dir, '--config', configPath],
      (l) => jsonOut.push(l),
      () => {},
    );
    assert.notEqual(codeFail, 0);
    const report = JSON.parse(jsonOut.join('\n')) as { ok: boolean; problems: Array<{ code: string; severity: string }> };
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((p) => p.code === 'read-audit-retention-unset' && p.severity === 'warning'));
    assert.ok(report.problems.some((p) => p.code === 'max-warnings' && p.severity === 'error'));
  });

  test('jobLeaseIntegrationWarnings warns when store.leaseMs yields attempt timeout below 12s budget', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-lease-warn-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { pathToFileURL } = await import('node:url');
    const jobsModUrl = pathToFileURL(join(ROOT, 'packages/mistri/src/server/jobs.ts')).href;
    const fakepayUrl = pathToFileURL(join(ROOT, 'test/fixtures/integrations/fakepay/index.ts')).href;
    const jobsFile = join(dir, 'jobs.mts');
    writeFileSync(
      jobsFile,
      [
        `import { defineJobs, defineJob } from ${JSON.stringify(jobsModUrl)};`,
        `import { fakepay } from ${JSON.stringify(fakepayUrl)};`,
        'export default defineJobs(',
        '  {',
        '    sync: defineJob({ runAs: "worker", every: "0 * * * *", command: "ping" }),',
        '  },',
        '  {',
        '    store: { leaseMs: 10000 },',
        '    principals: { worker: { roles: ["admin"] } },',
        '    integrations: { use: [fakepay()] },',
        '  },',
        ');',
      ].join('\n'),
    );
    const warnings = await jobLeaseIntegrationWarnings(jobsFile);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /job-lease-below-integration-budget/);
  });

  test('app.ts does not emit contradictory TEXT column date error when column is TEXT', () => {
    const schema = makeOrdersSchema();
    const app = defineApp({
      id: 'dates',
      name: 'Dates',
      connection: 'main',
      resources: { orders: { types: { status: 'date' } } },
      views: { all: { kind: 'list', from: 'orders' } },
      home: 'all',
    });
    const res = resolveResources(app, schema);
    assert.ok(
      res.problems.every((p) => !/is TEXT; only a TEXT column is declared a date/.test(p)),
      `contradictory message should not appear: ${res.problems.join('; ')}`,
    );
  });
});

describe('packaged samples, --export stdout cleanliness, and --app-mcp with --jobs', () => {
  test('Ladle theme preset passes contrast checks with zero warnings', () => {
    const warnings = appThemeWarnings([], { accent: '#9a3412' });
    assert.deepEqual(warnings, []);
  });

  test('packages/mistri/package.json packages Lintel carrier tracking files', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'packages/mistri/package.json'), 'utf8')) as { files: string[] };
    assert.ok(pkg.files.some((f) => f.includes('examples/databases/lintel/carrier/')));
    assert.ok(existsSync(join(ROOT, 'examples/databases/lintel/carrier/tracking.mjs')));
  });

  test('appMcpStartupOptions allows --app-mcp combined with --jobs', () => {
    const opts = parseArgs(['--app-mcp', '--app', './app', '--jobs', './jobs.ts']);
    assert.deepEqual(appMcpStartupOptions(opts), { enabled: true });
  });

  test('--export openapi writes Context lines to stderr so stdout is pure valid JSON', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-export-clean-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'data.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);');
    db.close();
    const appDir = join(dir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        id: 'apiapp',
        name: 'API App',
        connection: 'main',
        auth: { roles: { reader: { read: ['items'] } } },
        api: {
          version: 1,
          integers: 'number',
          requestsPerMinute: 60,
          roles: ['reader'],
          resources: { items: { fields: ['id', 'title'] } },
          views: ['items'],
        },
        resources: { items: {} },
        views: { items: { kind: 'list', from: 'items' } },
        home: 'items',
      }),
    );
    writeFileSync(
      join(dir, 'mistri.json'),
      JSON.stringify({
        app: { dir: './app' },
        connections: [{ name: 'main', url: `sqlite:${dbPath}` }],
      }),
    );
    const mainMod = join(ROOT, 'packages/mistri/src/server/cli/mistriMain.ts');
    const runner = join(dir, 'run-export.mjs');
    writeFileSync(runner, `import { main } from ${JSON.stringify(mainMod)};\nawait main();\n`);
    const stdout = execFileSync(process.execPath, ['--import', TSX_IMPORT, runner, '--export', 'openapi'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(stdout) as { openapi?: string };
    assert.ok(typeof parsed.openapi === 'string', 'expected pure OpenAPI JSON on stdout');
  });
});

describe('mistri shot SQLite throwaway copy and --live flag', () => {
  test('prepareShotSqliteCopy copies SQLite file + wal/shm sidecars and rewrites config/args', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-shot-copy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'app.db');
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('orig');");
    db.close();
    writeFileSync(`${dbPath}-wal`, 'wal-marker');
    writeFileSync(`${dbPath}-shm`, 'shm-marker');

    const configPath = join(dir, 'mistri.json');
    writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'main', url: 'sqlite:./app.db', writable: true }] }));

    const copyDir = join(dir, 'copy');
    const copied = prepareShotSqliteCopy(['--config', configPath], copyDir, dir);
    assert.equal(copied.copied.length, 1);
    assert.equal(copied.copied[0], dbPath);
    const rewrittenIdx = copied.rest.indexOf('--config');
    assert.ok(rewrittenIdx >= 0);
    const rewrittenCfg = JSON.parse(readFileSync(copied.rest[rewrittenIdx + 1], 'utf8')) as {
      connections: Array<{ url: string }>;
    };
    const copiedDbPath = rewrittenCfg.connections[0].url.replace(/^sqlite:/, '');
    assert.notEqual(copiedDbPath, dbPath);
    assert.ok(existsSync(copiedDbPath));
    assert.ok(existsSync(`${copiedDbPath}-wal`));
    assert.ok(existsSync(`${copiedDbPath}-shm`));

    // Mutate copied DB and verify original DB is untouched.
    const cdb = new DatabaseSync(copiedDbPath);
    cdb.exec("INSERT INTO notes (body) VALUES ('mutated');");
    cdb.close();
    const odb = new DatabaseSync(dbPath);
    const count = (odb.prepare('SELECT COUNT(*) AS n FROM notes').get() as { n: number }).n;
    odb.close();
    assert.equal(count, 1);
  });

  test('mistri shot --help documents --live', async () => {
    const out: string[] = [];
    const code = await runShot(
      ['--help'],
      (l) => out.push(l),
      () => {},
    );
    assert.equal(code, 0);
    assert.match(out.join('\n'), /--live/);
  });
});

describe('dev watchers ignore tests, Permissions-Policy drops bluetooth, HOME/XDG override', () => {
  test('devSupervisor and appWatch ignore test directories and *.test.* / *.spec.* files', () => {
    assert.equal(isDevIgnoredPath('tests/api.ts'), true);
    assert.equal(isDevIgnoredPath('src/__tests__/helper.ts'), true);
    assert.equal(isDevIgnoredPath('commands.test.ts'), true);
    assert.equal(isDevIgnoredPath('views.spec.tsx'), true);
    assert.equal(isDevIgnoredPath('app.ts'), false);

    const root = '/tmp/sample-app';
    assert.equal(movesApp('/tmp/sample-app/tests/flow.ts', root, undefined), false);
    assert.equal(movesApp('/tmp/sample-app/app.test.ts', root, undefined), false);
    assert.equal(movesApp('/tmp/sample-app/app.ts', root, undefined), true);
  });

  test('Permissions-Policy header omits unrecognized bluetooth=()', () => {
    assert.ok(!PERMISSIONS_POLICY.includes('bluetooth'));
    assert.ok(PERMISSIONS_POLICY.includes('camera=()'));
  });

  test('configLocations and localAuthStore respect explicit HOME and XDG_CONFIG_HOME overrides', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-home-override-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const appDir = join(dir, 'app');
    mkdirSync(join(appDir, '.mistri'), { recursive: true });
    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        id: 'homeapp',
        name: 'Home App',
        connection: 'main',
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
      }),
    );
    writeFileSync(join(appDir, '.mistri', 'dev.json'), JSON.stringify({ pid: 12345 }));
    const loaded = await loadApp(appDir);

    const customHome = join(dir, 'custom-home');
    const locs = configLocations(undefined, { HOME: customHome });
    assert.ok(locs[locs.length - 1].startsWith(join(customHome, '.config')));

    const byHome = localAuthStore(loaded, { HOME: customHome, NODE_ENV: 'development' });
    assert.equal(byHome.kept, 'start');
    assert.equal(byHome.store, appAuthStore(loaded, { HOME: customHome }));

    const customXdg = join(dir, 'custom-xdg');
    const xdgLocs = configLocations(undefined, { XDG_CONFIG_HOME: customXdg });
    assert.ok(xdgLocs[xdgLocs.length - 1].startsWith(customXdg));
  });
});

describe('migration version gap warning', () => {
  test('plan() emits a warning note when pending migrations skip an integer version', () => {
    const history = readRows([
      {
        installed_rank: 1,
        version: '6',
        description: 'sixth',
        type: 'SQL',
        script: 'V6__sixth.sql',
        checksum: 111,
        installed_by: 'test',
        installed_on: '2026-01-01T00:00:00Z',
        execution_time: 1,
        success: true,
      },
    ]);
    const result = plan(
      [
        {
          kind: 'versioned',
          version: '6',
          description: 'sixth',
          script: 'V6__sixth.sql',
          path: '/tmp/V6__sixth.sql',
          sql: 'SELECT 1;',
          checksum: 111,
          transactional: true,
        },
        {
          kind: 'versioned',
          version: '8',
          description: 'eighth',
          script: 'V8__eighth.sql',
          path: '/tmp/V8__eighth.sql',
          sql: 'SELECT 2;',
          checksum: 222,
          transactional: true,
        },
      ],
      history,
    );
    assert.equal(result.problems.length, 0);
    assert.ok(result.notes.some((n) => n.includes('V7') && n.includes('V8') && n.includes('rejected')));
  });
});

describe('wording fixes and api-token role validation', () => {
  test('mistriMain.ts and build-and-deploy.md no longer mention PostgreSQL or MySQL', () => {
    const cliSrc = readFileSync(join(ROOT, 'packages/mistri/src/server/cli/mistriMain.ts'), 'utf8');
    const docSrc = readFileSync(join(ROOT, 'site/src/content/docs/docs/build-and-deploy.md'), 'utf8');
    assert.ok(!cliSrc.includes('PostgreSQL or MySQL'));
    assert.ok(!docSrc.includes('PostgreSQL or MySQL'));
  });

  test('api-token issue refuses a role outside api.roles before touching the token store', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-api-role-check-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'app.json'),
      JSON.stringify({
        id: 'apiroles',
        name: 'API Roles',
        connection: 'main',
        auth: {
          roles: {
            reader: { read: ['items'] },
            internal: { read: ['items'] },
          },
        },
        api: { version: 1, integers: 'number', requestsPerMinute: 60, roles: ['reader'], views: ['items'] },
        resources: { items: {} },
        views: { items: { kind: 'list', from: 'items' } },
        home: 'items',
      }),
    );
    const cfg = join(dir, 'mistri.json');
    writeFileSync(cfg, JSON.stringify({ connections: [{ name: 'main', url: 'sqlite:./missing.db' }] }));
    await assert.rejects(
      runApiTokenMaintenance([
        'issue',
        '--app',
        dir,
        '--config',
        cfg,
        '--store-id',
        '00000000-0000-4000-8000-000000000001',
        '--subject',
        'u1',
        '--actor',
        'admin',
        '--role',
        'internal',
        '--label',
        'test',
        '--expires-at',
        '2030-01-01T00:00:00Z',
      ]),
      /not in this App's api\.roles/,
    );
  });
});
