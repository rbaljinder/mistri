/**
 * Track 4 ergonomics & reliability coverage:
 * - SQLite `TEXT as date` / `TEXT as datetime` in the App API value & row codecs
 * - Consistent `tenantId` in both `defineCommand` `lookup` and `handle` (keeping `tenant` untouched)
 * - Additive builder sugar: `field.int()` and object-form `field.choice` / `field.choices`
 * - Decoupling `targets: 'none'` commands in `api.commands` and `api.auto` from UI `commandForm` views
 * - Icon validation synonym suggestions (`Did you mean ...?`) and assistant agent icon routing
 * - CLI `--export=` stdout isolation and clean exit 0 on `EPIPE`
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { WriteTransaction } from '../packages/engine/src/adapters/adapter.js';
import { APP_ICONS, parseIcon } from '../packages/engine/src/shared/appIcons.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { CommandJournal, StoredCommandReceipt } from '../packages/mistri/src/adapters/commands/commandJournalTypes.js';
import { deriveAutoApi } from '../packages/mistri/src/server/api/apiAutoExposure.js';
import { checkApiCommandCatalog } from '../packages/mistri/src/server/api/apiCommandCatalog.js';
import { checkApiReadCatalog } from '../packages/mistri/src/server/api/apiReadCatalog.js';
import { createApiReadRowCodec } from '../packages/mistri/src/server/api/apiReadRowCodec.js';
import { apiValueCodec } from '../packages/mistri/src/server/api/apiValueCodec.js';
import type { AuthorizedBusinessCommand, BusinessCommandBinding } from '../packages/mistri/src/server/commands/businessCommandAccess.js';
import { executeBusinessCommand } from '../packages/mistri/src/server/commands/businessCommandExecution.js';
import { defineCommand, defineCommands, type BusinessCommandActor } from '../packages/mistri/src/server/commands/businessCommands.js';
import { commandCatalog } from '../packages/mistri/src/server/commands/commandDb.js';
import { field } from '../packages/mistri/src/server/commands/commandFields.js';
import { bool, shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { parseAppAssistant } from '../packages/mistri/src/shared/appAssistant.js';
import type { CommandInputOf } from '../packages/mistri/schema/command.js';
import { readCommandInput } from '../packages/mistri/src/shared/commandInput.js';
import { parseCommandInput } from '../packages/mistri/src/shared/commandInputParse.js';
import { withDeclaredDates } from '../packages/mistri/src/shared/declaredDates.js';
import { parseTestApi, parseTestApp } from './support/commandCatalog.js';

const ROOT = resolve(import.meta.dirname, '..');
const TSX_IMPORT = import.meta.resolve('tsx');

test('SQLite withDeclaredDates TEXT as date and datetime flow cleanly through App API catalog and row codec', () => {
  const baseSchema: DatabaseSchema = {
    dialect: 'sqlite',
    label: 'Tasks',
    readAt: '2026-01-01',
    foreignKeys: [],
    tables: [
      {
        id: 'task',
        name: 'task',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'due_on', type: 'TEXT', primaryKey: false, nullable: false },
          { name: 'recorded_at', type: 'TEXT', primaryKey: false, nullable: false },
        ],
      },
    ],
  };
  const schema = withDeclaredDates(baseSchema, [
    { table: 'task', column: 'due_on', as: 'date' },
    { table: 'task', column: 'recorded_at', as: 'datetime' },
  ]);
  assert.equal(schema.tables[0].columns[1].type, 'TEXT as date');
  assert.equal(schema.tables[0].columns[2].type, 'TEXT as datetime');

  const app = parseAppConfig(
    {
      name: 'Tasks',
      resources: { task: { types: { due_on: 'date', recorded_at: 'datetime' } } },
      auth: { roles: { reader: { read: true } } },
      views: { tasks: { kind: 'list', from: 'task' } },
      home: 'tasks',
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { task: { fields: ['id', 'due_on', 'recorded_at'], filters: ['due_on'], sorts: ['id', 'due_on'] } },
      },
    },
    'fixture',
  );
  const catalog = checkApiReadCatalog(app.api!, app, schema);
  const codec = createApiReadRowCodec(catalog.operations[0], schema, { integers: 'decimal-string' });
  const encoded = codec.encodeRow({ id: 7, due_on: '2026-05-01', recorded_at: '2026-05-01 14:30:00' });
  assert.deepEqual({ ...encoded }, { id: '7', due_on: '2026-05-01', recorded_at: '2026-05-01T14:30:00Z' });

  const ajv = new Ajv2020({ strict: true });
  ajv.addFormat('date-time', true);
  assert.equal(ajv.compile(codec.schema)(encoded), true);
  assert.throws(() => codec.encodeRow({ id: 7, due_on: '2026-02-29', recorded_at: '2026-05-01 14:30:00' }));
  assert.throws(() => codec.encodeRow({ id: 7, due_on: '2026-05-01', recorded_at: '2026-02-30 14:30:00' }));
  // Raw SQLite DATETIME DDL stays refused.
  assert.throws(() => apiValueCodec({ type: 'DATETIME' }, 'sqlite', 'decimal-string'));
});

test('defineCommand provides consistent tenantId in both lookup and handle while preserving tenant', async () => {
  const schema: DatabaseSchema = {
    dialect: 'sqlite',
    label: 'Logical',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'TEXT', nullable: false, primaryKey: true },
          { name: 'version', type: 'INTEGER', nullable: false, primaryKey: false },
        ],
      },
    ],
  };

  let seenLookup: { tenant: string | undefined; tenantId: string | undefined } | undefined;
  let seenHandle:
    | {
        tenant: Readonly<Record<string, unknown>> | undefined;
        tenantId: string | undefined;
        placementTenantId: string | undefined;
      }
    | undefined;
  let seq = 1;

  const command = defineCommand({
    source: 'business',
    target: 'item',
    input: {},
    output: shape({ ok: bool(), echoedTenantId: text() }),
    async lookup(ctx) {
      seenLookup = { tenant: ctx.tenant, tenantId: ctx.tenantId };
      return { fromLookup: ctx.tenantId ?? 'none' };
    },
    async handle(ctx) {
      seenHandle = {
        tenant: ctx.tenant,
        tenantId: ctx.tenantId,
        placementTenantId: ctx.placement?.tenantId,
      };
      return { ok: true, echoedTenantId: ctx.tenantId ?? 'none' };
    },
  });

  const runWith = async (opts: {
    actor: BusinessCommandActor;
    receiptOwner?: AuthorizedBusinessCommand['receiptOwner'];
    tenant?: AuthorizedBusinessCommand['tenant'];
    placement?: AuthorizedBusinessCommand['placement'];
    publicCommand?: boolean;
  }) => {
    seenLookup = undefined;
    seenHandle = undefined;
    const cmd = opts.publicCommand
      ? defineCommand({
          source: 'business',
          target: 'item',
          targets: 'none',
          public: true,
          input: {},
          output: shape({ ok: bool(), echoedTenantId: text() }),
          async handle(ctx) {
            seenHandle = {
              tenant: ctx.tenant,
              tenantId: ctx.tenantId,
              placementTenantId: ctx.placement?.tenantId,
            };
            return { ok: true, echoedTenantId: ctx.tenantId ?? 'none' };
          },
        })
      : command;
    let stored: StoredCommandReceipt | undefined;
    const records: WriteTransaction = {
      query: async () => ({
        columns: ['id', 'version'],
        rows: [{ id: 'one', version: 0 }],
        ms: 0,
        sql: { text: '', params: [] },
      }),
      count: async () => assert.fail('unexpected count'),
      insert: async () => assert.fail('unexpected insert'),
      remove: async () => assert.fail('unexpected remove'),
      update: async () => assert.fail('unexpected update'),
    };
    const journal: CommandJournal = {
      find: async () => stored,
      commit: async (receipt) => {
        stored = { ...receipt };
      },
    };
    const authorized: AuthorizedBusinessCommand = {
      command: cmd,
      actor: opts.actor,
      resource: 'item',
      keyColumns: opts.publicCommand ? [] : ['id'],
      ...(opts.publicCommand ? {} : { versionField: 'version' }),
      catalog: commandCatalog(schema, cmd.read, (local) => local)!,
      lookup: {
        catalogs: {},
        query: async () => ({ columns: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
        target: async () => ({ id: 'one', version: 0 }),
      },
      ...(opts.receiptOwner ? { receiptOwner: opts.receiptOwner } : {}),
      ...(opts.tenant ? { tenant: opts.tenant } : {}),
      ...(opts.placement ? { placement: opts.placement } : {}),
      transaction: async (run) => run(records),
      commandTransaction: async (run) => run(records, journal),
    };
    const binding: BusinessCommandBinding = { authorize: () => authorized };
    return executeBusinessCommand(binding, opts.actor, {
      command: 'touch',
      commandVersion: 1,
      key: opts.publicCommand ? {} : { id: 'one' },
      ...(opts.publicCommand ? {} : { expectedVersion: 0 }),
      input: {},
      idempotencyKey: `request-000000000${seq++}`,
    });
  };

  const member: BusinessCommandActor = { id: 'u1', appId: 'app', roles: ['operator'] };

  // 1. Signed-in tenant command: receiptOwner populates tenantId in both lookup and handle; tenant stays untouched.
  const tenantRes = await runWith({
    actor: member,
    receiptOwner: { storeId: 'store', sourceId: 'business', tenantId: 'north' },
    tenant: Object.freeze({ plan: 'pro' }),
  });
  assert.deepEqual(tenantRes.result, { ok: true, echoedTenantId: 'north' });
  assert.deepEqual(seenLookup, { tenant: 'north', tenantId: 'north' });
  assert.deepEqual(seenHandle, { tenant: { plan: 'pro' }, tenantId: 'north', placementTenantId: undefined });

  // 2. Placed public command: placement.tenantId populates handle.tenantId even when receiptOwner is absent.
  const publicActor: BusinessCommandActor = { id: 'public:intake', appId: 'app', roles: [], kind: 'public', form: 'intake' };
  const placedRes = await runWith({
    actor: publicActor,
    placement: { tenantId: 'south' },
    publicCommand: true,
  });
  assert.deepEqual(placedRes.result, { ok: true, echoedTenantId: 'south' });
  assert.deepEqual(seenHandle, { tenant: undefined, tenantId: 'south', placementTenantId: 'south' });

  // 3. Non-tenant command: tenantId is absent in both lookup and handle.
  const plainRes = await runWith({ actor: member });
  assert.deepEqual(plainRes.result, { ok: true, echoedTenantId: 'none' });
  assert.deepEqual(seenLookup, { tenant: undefined, tenantId: undefined });
  assert.deepEqual(seenHandle, { tenant: undefined, tenantId: undefined, placementTenantId: undefined });
});

test('field.int() and object-form field.choice / field.choices work at compile time and runtime', () => {
  const inputDef = {
    count: field.int({ min: 1, max: 100 }),
    optionalCount: field.int({ optional: true }),
    priority: field.choice({
      options: [
        { value: 'low', label: 'Low' },
        { value: 'high', label: 'High' },
      ],
      default: 'low',
    }),
    status: field.choice({
      options: ['wont_fix', 'OPEN'],
      label: 'Status',
    }),
    term: field.choice({
      options: [12, 24],
      each: (n) => `${n} months`,
      optional: true,
    }),
    tags: field.choices({
      options: [
        { value: 'urgent', label: 'Urgent' },
        { value: 'billing', label: 'Billing' },
      ],
      min: 1,
    }),
    category: field.choice({ from: 'category', labelColumn: 'name', optional: true }),
  };

  // Type-level check: CommandInputOf infers narrow literal unions and optionality accurately.
  type Parsed = CommandInputOf<typeof inputDef>;
  const sample: Parsed = {
    count: 5,
    priority: 'high',
    status: 'wont_fix',
    tags: ['urgent'],
  };
  assert.equal(sample.count, 5);

  assert.equal(inputDef.count.type, 'number');
  assert.equal(inputDef.count.integer, true);
  assert.equal(inputDef.count.min, 1);
  assert.equal(inputDef.count.max, 100);
  assert.equal(inputDef.optionalCount.integer, true);
  assert.equal(inputDef.optionalCount.optional, true);

  assert.deepEqual(inputDef.priority.options, [
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
  ]);
  assert.deepEqual(inputDef.status.options, [
    { value: 'wont_fix', label: 'Wont fix' },
    { value: 'OPEN', label: 'OPEN' },
  ]);
  assert.deepEqual(inputDef.term.options, [
    { value: 12, label: '12 months' },
    { value: 24, label: '24 months' },
  ]);
  assert.equal('each' in (inputDef.term as Record<string, unknown>), false);
  assert.equal(inputDef.category.from, 'category');
  assert.equal(inputDef.category.labelColumn, 'name');

  const parsedFields = parseCommandInput(
    {
      count: inputDef.count,
      priority: inputDef.priority,
      status: inputDef.status,
      tags: inputDef.tags,
    },
    'test',
  );
  const valid = readCommandInput(parsedFields, { count: 7, status: 'OPEN', tags: ['billing'] });
  assert.deepEqual(valid, { count: 7, priority: 'low', status: 'OPEN', tags: ['billing'] });
  // field.int() refuses non-integers.
  assert.throws(() => readCommandInput(parsedFields, { count: 2.5, status: 'OPEN', tags: ['billing'] }));
});

test('deriveAutoApi exposes targets: none commands untargeted without requiring a UI commandForm view', () => {
  const schema: DatabaseSchema = {
    dialect: 'sqlite',
    label: 'Logical',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'revision', type: 'INTEGER', nullable: false, primaryKey: false },
        ],
      },
    ],
  };
  const app = parseTestApp(
    {
      id: 'app',
      name: 'App',
      sources: { business: { connection: 'private' } },
      resources: { item: { access: 'write' } },
      auth: { roles: { operator: { read: true, commands: ['createItem', 'touchItem'] } } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      api: {
        version: 1,
        roles: ['operator'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        auto: { resources: false, views: false, commands: true, events: false },
      },
    },
    'fixture',
  );
  const registry = defineCommands({
    createItem: defineCommand({
      source: 'business',
      target: 'item',
      targets: 'none',
      input: { title: field.text() },
      output: shape({ ok: bool() }),
      handle: () => ({ ok: true }),
    }),
    touchItem: defineCommand({
      source: 'business',
      target: 'item',
      targets: 'one',
      input: {},
      output: shape({ ok: bool() }),
      handle: () => ({ ok: true }),
    }),
  });
  const evidence = { connectionFor: () => 'private', writableConnection: () => true, transactionalConnection: () => true };

  const derived = deriveAutoApi(app, schema, { commands: registry, evidence });
  const byId = new Map(derived.api.commands.map((entry) => [entry.command.id, entry.command]));
  assert.ok(byId.has('createItem'), `expected createItem in auto API, skipped: ${JSON.stringify(derived.skipped)}`);
  assert.equal('target' in byId.get('createItem')!, false);
  assert.ok(byId.has('touchItem'));
  assert.equal((byId.get('touchItem') as { target?: string }).target, 'item');

  const catalog = checkApiCommandCatalog(derived.api, app, schema, registry, evidence);
  assert.deepEqual(
    catalog.operations.map((op) => ({ command: op.command, targets: op.targets })),
    [
      { command: 'createItem', targets: 'none' },
      { command: 'touchItem', targets: 'one' },
    ],
  );

  // Public commands still require a public form.
  const pubRegistry = defineCommands({
    submitPublic: defineCommand({
      source: 'business',
      target: 'item',
      targets: 'none',
      public: true,
      input: { title: field.text() },
      output: shape({ ok: bool() }),
      handle: () => ({ ok: true }),
    }),
  });
  const pubApp = parseTestApp(
    {
      id: 'app',
      name: 'App',
      sources: { business: { connection: 'private' } },
      resources: { item: { access: 'write' } },
      auth: { roles: { operator: { read: true } } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
    },
    'fixture',
  );
  const pubApi = parseTestApi(
    {
      version: 1,
      roles: ['operator'],
      integers: 'decimal-string',
      requestsPerMinute: 600,
      commands: [{ id: 'submitPublic', version: 1, input: { title: { type: 'text' } } }],
    },
    ['operator'],
  )!;
  assert.throws(() => checkApiCommandCatalog(pubApi, pubApp, schema, pubRegistry, evidence), /through its public form; this one has none/);
});

test('icon validation suggests verified Phosphor synonyms for common Lucide/Feather names and routes assistant icons through parseIcon', () => {
  const known = new Set<string>(APP_ICONS);
  const cases: readonly [string, string][] = [
    ['activity', 'heartbeat'],
    ['alert-triangle', 'warning'],
    ['alert-circle', 'warning'],
    ['radio', 'cell-signal-high'],
    ['search', 'magnifying-glass'],
    ['settings', 'gear'],
    ['home', 'house'],
    ['edit', 'pencil-simple'],
    ['mail', 'envelope'],
    ['refresh', 'arrow-clockwise'],
    ['trash-2', 'trash'],
    ['loader', 'hourglass'],
    ['server', 'database'],
    ['webhook', 'plug'],
    ['shield-alert', 'shield-check'],
  ];
  for (const [authored, expected] of cases) {
    let message = '';
    assert.throws(
      () => parseIcon(authored, 'nav.item'),
      (error: unknown) => {
        message = error instanceof Error ? error.message : String(error);
        return true;
      },
    );
    const match = /Did you mean ([^?]+)\?/.exec(message);
    assert.ok(match, `expected Did you mean for "${authored}", got: ${message}`);
    const suggestions = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(suggestions.length >= 1 && suggestions.length <= 3, `${authored}: ${JSON.stringify(suggestions)}`);
    assert.equal(new Set(suggestions).size, suggestions.length, `duplicate suggestions for ${authored}`);
    assert.equal(suggestions[0], expected, `expected first suggestion "${expected}" for "${authored}", got ${JSON.stringify(suggestions)}`);
    for (const suggestion of suggestions) assert.ok(known.has(suggestion), `unknown suggestion "${suggestion}" for "${authored}"`);
  }

  // Assistant agent icon validation now routes through parseIcon and surfaces Did you mean suggestions.
  const assistantCtx = { roles: undefined, actions: {} };
  assert.throws(
    () =>
      parseAppAssistant(
        {
          agents: {
            triage: { name: 'Triage', icon: 'settings', instructions: 'Help triage requests.' },
          },
        },
        assistantCtx,
      ),
    /Did you mean "gear", "sliders"/,
  );
  const validAssistant = parseAppAssistant(
    {
      agents: {
        triage: { name: 'Triage', icon: 'gear', instructions: 'Help triage requests.' },
      },
    },
    assistantCtx,
  );
  assert.equal(validAssistant?.agents?.triage.icon, 'gear');
});

test('mistri --export=openapi keeps stdout pure JSON even when mistri.json profile banners are emitted', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-export-eq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'app'));
  const dbPath = join(dir, 'data.db');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO items VALUES(1, 'Alpha');");
  db.close();
  writeFileSync(
    join(dir, 'app', 'app.json'),
    JSON.stringify({
      id: 'items',
      name: 'Items',
      connection: 'main',
      resources: { item: { physical: 'items' } },
      auth: { roles: { reader: { read: true } } },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { item: { fields: ['id', 'name'], sorts: ['id'] } },
      },
    }),
  );
  writeFileSync(
    join(dir, 'mistri.json'),
    JSON.stringify({ app: { dir: './app' }, connections: [{ name: 'main', url: `sqlite:${dbPath}` }] }),
  );
  const mainMod = join(ROOT, 'packages/mistri/src/server/cli/mistriMain.ts');
  const runner = join(dir, 'run-export.mjs');
  writeFileSync(runner, `import { main } from ${JSON.stringify(mainMod)};\nawait main();\n`);

  const res = await new Promise<{ code: number; out: string; err: string }>((done) =>
    execFile(
      process.execPath,
      ['--import', TSX_IMPORT, runner, '--export=openapi'],
      { cwd: dir, timeout: 30_000, env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'xdg'), MISTRI_OPEN: '0' } },
      (error, out, err) => done({ code: Number(error?.code ?? 0), out, err }),
    ),
  );
  assert.equal(res.code, 0, res.err);
  const doc = JSON.parse(res.out) as { openapi?: string };
  assert.ok(doc.openapi, 'expected valid OpenAPI JSON on stdout');
  // Profile context lines go to stderr, never stdout.
  assert.match(res.err, /mistri\.json|App:/);
});

test('runBin exits cleanly with code 0 on stdout EPIPE and rethrows other stream errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-epipe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binMod = join(ROOT, 'packages/engine/src/server/cli/bin.ts');

  // 1. Real broken-pipe EPIPE on stdout exits cleanly with code 0 and no EPIPE stack trace.
  const epipeRunner = join(dir, 'run-epipe.mjs');
  writeFileSync(
    epipeRunner,
    `import { runBin } from ${JSON.stringify(binMod)};
runBin(import.meta.url, async () => ({ main: async () => {} }));
process.exitCode = 0;
const chunk = 'line '.repeat(4096) + '\\n';
const pump = () => {
  while (process.stdout.write(chunk)) {}
  process.stdout.once('drain', pump);
};
pump();
`,
  );
  const piped = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; err: string }>((done) => {
    const child = spawn(process.execPath, ['--import', TSX_IMPORT, epipeRunner], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MISTRI_OPEN: '0' },
    });
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    child.stdout.once('data', () => {
      child.stdout.destroy();
    });
    child.on('close', (code, signal) => done({ code, signal, err }));
  });
  assert.equal(
    piped.code,
    0,
    `expected exit 0 on EPIPE, got code=${String(piped.code)} signal=${String(piped.signal)} stderr=${piped.err}`,
  );
  assert.doesNotMatch(piped.err, /EPIPE/);

  // 2. Non-EPIPE errors on stdout are rethrown rather than swallowed.
  const otherRunner = join(dir, 'run-other-err.mjs');
  writeFileSync(
    otherRunner,
    `import { runBin } from ${JSON.stringify(binMod)};
runBin(import.meta.url, async () => ({ main: async () => {} }));
process.stdout.emit('error', Object.assign(new Error('boom-eio'), { code: 'EIO' }));
`,
  );
  const nonEpipe = await new Promise<{ code: number | null; err: string }>((done) =>
    execFile(process.execPath, ['--import', TSX_IMPORT, otherRunner], { timeout: 15_000 }, (error, _out, err) =>
      done({ code: error ? Number(error.code ?? 1) : 0, err }),
    ),
  );
  assert.notEqual(nonEpipe.code, 0);
  assert.match(nonEpipe.err, /boom-eio/);
});
