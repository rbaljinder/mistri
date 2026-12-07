/**
 * Focused unit tests for engine, PostgreSQL, tenancy, commands, jobs, and audit improvements.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { compileView, withViewComputed } from '../packages/engine/src/shared/view.js';
import { POSTGRES_STYLE, ANSI_STYLE } from '../packages/engine/src/shared/filter.js';
import { checkVocabulary } from '../packages/engine/src/shared/vocabulary.js';
import { compileComputed, computedKind } from '../packages/engine/src/shared/computed.js';
import { parseComputed } from '../packages/engine/src/shared/computedParse.js';
import { evaluateComputed } from '../packages/engine/src/shared/computedValue.js';
import { coercePgNumericRows, coercePgNumericValue } from '../packages/engine/src/adapters/postgresValues.js';
import { executeReadStatement, isTrustedSnapshotRows } from '../packages/engine/src/adapters/postgresReadSnapshot.js';
import { createScopedReads } from '../packages/engine/src/adapters/scoped/scopedReads.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { appComputedRules } from '../packages/mistri/src/shared/appComputed.js';
import { parseAppConfig, physicalBindings } from '../packages/mistri/src/shared/app.js';
import { appForRealm } from '../packages/mistri/src/shared/appTenancy.js';
import { appLook } from '../packages/mistri/src/shared/appUi.js';
import { typesForSchema } from '../packages/mistri/src/server/typegen.js';
import { dueTimersPlan } from '../packages/mistri/src/server/tenant/tenantDueTimers.js';
import { captureTenantOwnership } from '../packages/mistri/src/server/tenant/tenantOwnership.js';
import { tenantAuthoringProblems } from '../packages/mistri/src/server/tenant/tenantAuthoring.js';
import { appResourceCatalog } from '../packages/mistri/src/server/app/appResources.js';
import { defineJob, defineJobs, capturedJobModule } from '../packages/mistri/src/server/jobs/jobModule.js';
import { defaultAttemptTimeoutMs, jobDeployment } from '../packages/mistri/src/server/jobs/jobLoader.js';
import { defineJobHandler, defineJobHandlers } from '../packages/mistri/src/server/jobs/jobs.js';
import { createJobRunner } from '../packages/mistri/src/server/jobs/jobRunner.js';
import { captureJobPolicy, JobStoreUnavailable, sameJobStoreIdentity } from '../packages/mistri/src/adapters/jobs/jobStoreTypes.js';
import { provisionSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStoreSchema.js';
import { openSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStore.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { int, shape } from '../packages/mistri/src/server/commands/commandShapes.js';
import { defineEvent } from '../packages/mistri/src/server/commands/businessEvents.js';
import { BusinessCommandExecutionError, refuse } from '../packages/mistri/src/server/commands/commandErrors.js';
import { rethrowCommandFailure } from '../packages/mistri/src/server/commands/commandFailure.js';
import { businessCommandHttpError } from '../packages/mistri/src/server/commands/businessCommandHttp.js';
import { REFUSAL_STATUS } from '../packages/mistri/src/server/api/apiCommandResponse.js';
import { createCommandDb } from '../packages/mistri/src/server/commands/commandDb.js';
import {
  auditCommandRead,
  forgetReadAuditCoalescing,
  noteReadAuditCommitted,
  withReadRoute,
  type CommandReadAudit,
} from '../packages/mistri/src/server/readAudit.js';
import type { ReadAuditRow } from '../packages/mistri/src/adapters/readAudit/readAudit.js';
import { createBatchedNdjsonAuditSink, registerReadAuditStreamSink } from '../packages/mistri/src/server/maintenance.js';
import { answerAssistant } from '../packages/mistri/src/server/http/assistantRoutes.js';
import { sendWithEtag } from '../packages/mistri/src/server/tenant/tenantWire.js';
import { createSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { EVENT_DELIVERY_TABLES } from '../packages/mistri/src/adapters/events/eventDeliverySchema.js';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { canonicalCommandJson } from '../packages/mistri/src/server/commands/commandPayload.js';
import { readSqliteScopeCatalog } from '../packages/engine/src/adapters/scoped/sqliteScopeCatalog.js';
import { parseTestApp } from './support/commandCatalog.js';
import { eventDeliveryFixture, eventDeliveryPolicy } from './support/eventDeliveryFixture.js';
import { randomUUID } from 'node:crypto';

describe('PostgreSQL numeric coercion for view rollups and computed numbers', () => {
  test('coercePgNumericValue coerces safe bigint/numeric strings to JS numbers and preserves null & unsafe integers', () => {
    assert.equal(coercePgNumericValue('42'), 42);
    assert.equal(coercePgNumericValue('-7'), -7);
    assert.equal(coercePgNumericValue('123.45'), 123.45);
    assert.equal(coercePgNumericValue('1.5e2'), 150);
    assert.equal(coercePgNumericValue(42n), 42);
    assert.equal(coercePgNumericValue(null), null);
    assert.equal(coercePgNumericValue(undefined), undefined);
    // Beyond Number.MAX_SAFE_INTEGER: must stay string to avoid silent precision loss.
    assert.equal(coercePgNumericValue('9007199254740993'), '9007199254740993');
    assert.equal(coercePgNumericValue(9007199254740993n), '9007199254740993');
  });

  test('executeReadStatement and createScopedReads coerce PG rollup and computed number columns while preserving trusted snapshots', async () => {
    const schema: DatabaseSchema = {
      dialect: 'postgres',
      label: 'pg-test',
      readAt: '2026-01-01T00:00:00Z',
      tables: [
        {
          id: 'order',
          name: 'order',
          schema: 'public',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'unit_price', type: 'integer', nullable: false, primaryKey: false },
          ],
          rollups: {
            line_count: { via: 'order_line.order_id', fn: 'count', type: 'integer' },
            line_total: { via: 'order_line.order_id', fn: 'sum', column: 'amount', type: 'integer' },
          },
          computed: {
            doubled: {
              type: 'number',
              expr: parseComputed('unit_price * 2', (p) => p === 'unit_price'),
              reads: ['unit_price'],
            },
          },
        },
        {
          id: 'order_line',
          name: 'order_line',
          schema: 'public',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'order_id', type: 'integer', nullable: false, primaryKey: false },
            { name: 'amount', type: 'bigint', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [
        {
          name: 'order_line_order_id_fkey',
          from: { table: 'order_line', columns: ['order_id'] },
          to: { table: 'order', columns: ['id'] },
        },
      ],
    };
    const view = withViewComputed(schema, {
      id: 'orders',
      name: 'Orders',
      base: 'order',
      columns: [{ path: 'id' }, { path: 'line_count' }, { path: 'line_total' }, { path: 'doubled' }],
    });
    const compiled = compileView(schema, view, POSTGRES_STYLE);
    assert.deepEqual(compiled.numericColumns, ['line_count', 'line_total', 'doubled']);

    // Fake pg client returning stringified bigint/numeric values as node-postgres does.
    const fakeClient = {
      async query() {
        return {
          fields: [{ name: 'id' }, { name: 'line_count' }, { name: 'line_total' }, { name: 'doubled' }],
          rows: [
            { id: 1, line_count: '3', line_total: '450', doubled: '20' },
            { id: 2, line_count: '0', line_total: null, doubled: '12.5' },
          ],
        };
      },
    };
    const direct = await executeReadStatement(fakeClient as never, compiled, { numericColumns: compiled.numericColumns });
    assert.equal(isTrustedSnapshotRows(direct.rows, direct.columns), true);
    assert.deepEqual(direct.rows, [
      { id: 1, line_count: 3, line_total: 450, doubled: 20 },
      { id: 2, line_count: 0, line_total: null, doubled: 12.5 },
    ]);

    const scoped = createScopedReads(schema, { order: true, order_line: true }, POSTGRES_STYLE, (stmt, hint) =>
      executeReadStatement(fakeClient as never, stmt, hint),
    );
    const result = await scoped.runView(view);
    assert.deepEqual(result.rows, [
      { id: 1, line_count: 3, line_total: 450, doubled: 20 },
      { id: 2, line_count: 0, line_total: null, doubled: 12.5 },
    ]);
    // Already-numeric rows return the same array reference untouched.
    const untouched = coercePgNumericRows(result.rows, compiled.numericColumns);
    assert.equal(untouched, result.rows);
  });
});

describe('PostgreSQL single-value CHECK vocabulary', () => {
  test('checkVocabulary parses single-literal equality with optional parens and PG casts', () => {
    assert.deepEqual(checkVocabulary("((status)::text = 'only'::text)", 'status'), ['only']);
    assert.deepEqual(checkVocabulary("(status = 'only'::character varying)", 'status'), ['only']);
    assert.deepEqual(checkVocabulary("status = 'only'", 'status'), ['only']);
    assert.deepEqual(checkVocabulary("((status = 'it''s'::text))", 'status'), ["it's"]);
    assert.deepEqual(checkVocabulary("((status = 'a)b'::text))", 'status'), ['a)b']);
    assert.equal(checkVocabulary("((other)::text = 'only'::text)", 'status'), undefined);
    assert.equal(checkVocabulary("(status = 'a' AND total > 0)", 'status'), undefined);
  });
});

describe('Machine groups in cross-realm queries and typegen separation', () => {
  test('appForRealm carries read-only machine groups for platform queries and tenantAuthoringProblems accepts them', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
      CREATE TABLE booking (
        id TEXT PRIMARY KEY NOT NULL,
        tenant_id TEXT NOT NULL REFERENCES account(id),
        status TEXT NOT NULL CHECK (status IN ('draft', 'confirmed', 'checked_in', 'done'))
      );
    `);
    const app = parseTestApp(
      {
        id: 'bookings',
        name: 'Bookings',
        sources: { main: { connection: 'main-db' } },
        resources: {
          account: { owner: 'platform' },
          booking: {
            access: 'write',
            owner: 'tenant',
            machine: {
              column: 'status',
              groups: { upcoming: ['draft', 'confirmed'], active: ['confirmed', 'checked_in'] },
              states: {
                draft: { on: { confirm: 'confirmed' } },
                confirmed: { on: { checkIn: 'checked_in' } },
                checked_in: { on: { finish: 'done' } },
                done: { final: true },
              },
            },
            segments: { upcoming_list: 'status is upcoming' },
          },
        },
        auth: {
          rows: 'tenant',
          tenancy: { label: 'Account', profile: 'account', platform: { label: 'Operator' } },
          roles: {
            member: { realm: 'tenant', read: true, write: ['booking'] },
            operator: { realm: 'platform', read: true },
          },
        },
        views: {
          bookings: { kind: 'list', from: 'booking', realm: 'tenant', query: 'status is upcoming', show: ['id', 'status'] },
          'all-bookings': {
            kind: 'list',
            from: 'booking',
            realm: 'platform',
            query: 'status is upcoming',
            show: ['id', 'tenant_id', 'status'],
          },
        },
        home: 'bookings',
        nav: ['bookings', 'all-bookings'],
      },
      'bookings.ts',
    );
    const platformProjected = appForRealm(app, [], 'platform').app;
    assert.deepEqual(platformProjected.resources?.booking?.machine?.groups, {
      upcoming: ['draft', 'confirmed'],
      active: ['confirmed', 'checked_in'],
    });
    assert.deepEqual(platformProjected.resources?.booking?.machine?.edges, []);

    db.exec('BEGIN IMMEDIATE');
    const physical = readSqliteScopeCatalog(db).schema;
    db.exec('COMMIT');
    const catalog = appResourceCatalog(physical, physicalBindings(app, 'main'));
    const owned = captureTenantOwnership({
      appId: 'bookings',
      source: { id: 'main', connection: 'main-db' },
      physicalSchema: physical,
      schema: catalog.schema,
      resources: Object.fromEntries(catalog.schema.tables.map((table) => [table.id, catalog.toPhysical(table.id)])),
      ownership: { account: { kind: 'platform' }, booking: { kind: 'tenant', column: 'tenant_id' } },
      profile: 'account',
    });
    const loaded = { app, pages: [], dir: '.', path: 'app.json' };
    const problems = tenantAuthoringProblems(loaded as never, owned);
    assert.deepEqual(problems, []);
  });

  test('typesForSchema emits machine groups separately in Groups and keeps Columns strictly to literal values', () => {
    const schema: DatabaseSchema = {
      dialect: 'sqlite',
      label: 'test',
      readAt: '2026-01-01T00:00:00Z',
      tables: [
        {
          id: 'booking',
          name: 'booking',
          schema: 'main',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            {
              name: 'status',
              type: 'text',
              nullable: false,
              primaryKey: false,
              allowed: ['draft', 'confirmed', 'done'],
              states: {
                open: ['draft', 'confirmed'],
                final: ['done'],
                groups: { upcoming: ['draft', 'confirmed'] },
              },
            },
          ],
        },
      ],
      foreignKeys: [],
    };
    const dts = typesForSchema(schema, 'bookings');
    assert.match(dts, /status: \["draft", "confirmed", "done"\]/);
    assert.doesNotMatch(dts, /status: \["draft", "confirmed", "done", "upcoming"\]/);
    assert.match(dts, /export type Groups = \{\n  booking: \{ status: "upcoming" \};\n\};/);
    assert.match(dts, /; groups: Groups \}/);
  });
});

describe('Per-tenant timezone record timer subset planning', () => {
  test('dueTimersPlan supports tenants subset, intersects with active tenants, and rejects invalid combinations', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE account (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, tz TEXT);
      CREATE TABLE task (
        id INTEGER PRIMARY KEY NOT NULL,
        tenant_id TEXT NOT NULL REFERENCES account(id),
        status TEXT NOT NULL,
        due_on TEXT NOT NULL
      );
    `);
    const app = parseTestApp(
      {
        id: 'tz-app',
        name: 'TZ App',
        sources: { main: { connection: 'main-db' } },
        resources: {
          account: { owner: 'platform' },
          task: { owner: 'tenant' },
        },
        auth: {
          rows: 'tenant',
          tenancy: { label: 'Account', profile: 'account', platform: { label: 'Ops' } },
          roles: { member: { realm: 'tenant', read: true }, admin: { realm: 'platform', read: true } },
        },
        views: { tasks: { kind: 'list', from: 'task', realm: 'tenant' } },
        home: 'tasks',
        nav: ['tasks'],
      },
      'tz-app.ts',
    );
    db.exec('BEGIN IMMEDIATE');
    const physical = readSqliteScopeCatalog(db).schema;
    db.exec('COMMIT');
    const catalog = appResourceCatalog(physical, physicalBindings(app, 'main'));
    const owned = captureTenantOwnership({
      appId: 'tz-app',
      source: { id: 'main', connection: 'main-db' },
      physicalSchema: physical,
      schema: catalog.schema,
      resources: Object.fromEntries(catalog.schema.tables.map((table) => [table.id, catalog.toPhysical(table.id)])),
      ownership: { account: { kind: 'platform' }, task: { kind: 'tenant', column: 'tenant_id' } },
      profile: 'account',
    });
    const plan = dueTimersPlan(owned, {
      resource: 'task',
      column: 'status',
      state: 'open',
      since: 'due_on',
      cutoff: '2026-06-01',
      round: 0,
      offset: 0,
      tenants: ['east', 'west'],
    });
    const params = plan.params(['east', 'central']);
    // Only 'east' is in both active tenants and the subset.
    assert.ok(params.includes(JSON.stringify(['east'])));
    assert.throws(() =>
      dueTimersPlan(owned, {
        resource: 'task',
        column: 'status',
        state: 'open',
        since: 'due_on',
        cutoff: '2026-06-01',
        round: 0,
        offset: 0,
        tenant: 'east',
        tenants: ['east'],
      }),
    );
  });
});

describe('Job timeout headroom, per-job timing, and live store policy updates', () => {
  test('defaultAttemptTimeoutMs scales with leaseMs without a 15s cap and defineJob validates per-job leaseMs/timeoutMs', () => {
    assert.equal(defaultAttemptTimeoutMs(30_000), 25_000);
    assert.equal(defaultAttemptTimeoutMs(120_000), 115_000);
    assert.equal(defaultAttemptTimeoutMs(600_000), 595_000);
    assert.equal(defaultAttemptTimeoutMs(5_000), 4_000);

    const created = defineEvent('item.created', shape({ id: int() }));
    const commands = defineCommands({
      processItem: defineCommand({
        source: 'main',
        target: 'item',
        targets: 'none',
        read: ['item'],
        write: ['item'],
        input: {},
        output: { parse: (v) => v },
        handle: () => ({}),
      }),
    });
    const mod = defineJobs(
      {
        slow: defineJob({
          every: '@hourly',
          runAs: 'worker',
          command: 'processItem',
          leaseMs: 120_000,
          timeoutMs: 90_000,
        }),
      },
      { principals: { worker: { roles: ['worker'] } } },
    );
    const deployment = jobDeployment(capturedJobModule(mod), { appId: 'demo', commands });
    assert.equal(deployment.store.leaseMs, 120_000);
    assert.equal(deployment.attemptTimeoutMs, 115_000);

    assert.throws(
      () =>
        defineJob({
          on: { event: created, command: 'createItem' },
          runAs: 'worker',
          command: 'processItem',
          leaseMs: 10_000,
          timeoutMs: 10_000,
          schedule: (ev) => ({ key: { id: ev.id } }),
        }),
      /timeoutMs must be less than leaseMs/,
    );
  });

  test('SQLite job store accepts live updates to leaseMs, maxAttempts, backoffMs and enforces immutable identity', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-job-policy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'jobs.db');
    writeFileSync(file, '');

    const base = {
      namespace: 'demo',
      leaseMs: 30_000,
      maxAttempts: 5,
      backoffMs: { base: 1_000, cap: 10_000 },
      maxInputBytes: 4_096,
      maxInFlight: 1,
    };
    assert.deepEqual(provisionSqliteJobStore(file, base), { version: 1, provisioned: true });

    const tuned = { ...base, leaseMs: 120_000, maxAttempts: 10, backoffMs: { base: 2_000, cap: 60_000 } };
    assert.equal(sameJobStoreIdentity(canonicalCommandJson(captureJobPolicy(base)), captureJobPolicy(tuned)), true);
    assert.deepEqual(provisionSqliteJobStore(file, tuned), { version: 1, provisioned: false });
    const store = openSqliteJobStore(file, tuned);
    assert.equal(store.policy.leaseMs, 120_000);
    assert.equal(store.policy.maxAttempts, 10);

    // Runner honors per-job timeoutMs.
    let aborted = false;
    const runner = createJobRunner({
      store,
      registry: defineJobHandlers({
        quick: defineJobHandler({
          version: 1,
          input: { parse: (v) => v },
          timeoutMs: 40,
          handle: (ctx) =>
            new Promise((_resolve, reject) => {
              ctx.signal.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              });
            }),
        }),
      }),
      authorize: (req) => ({
        audience: 'mistri.jobs',
        job: req.job,
        version: req.version,
        appId: req.provenance.appId,
        expiresAt: Date.now() + 60_000,
      }),
      attemptTimeoutMs: 60_000,
    });
    await store.enqueue(
      {
        job: 'quick',
        version: 1,
        idempotencyKey: 'timeout-key-000001',
        input: {},
        provenance: { appId: 'demo', actorId: 'service:worker' },
      },
      Date.now(),
    );
    const tick = await runner.tick();
    assert.equal(tick.outcomes[0]?.code, 'timeout');
    assert.equal(aborted, true);
    store.close();

    // Immutable identity change is still rejected.
    assert.throws(() => provisionSqliteJobStore(file, { ...tuned, maxInputBytes: 8_192 }), JobStoreUnavailable);
    assert.throws(() => openSqliteJobStore(file, { ...tuned, maxInFlight: 2 }), JobStoreUnavailable);
  });
});

describe('Idle event delivery skipping & read-audit service/coalescing improvements', () => {
  test('eventDeliveryStore.discover skips zero-event receipts of subscribed commands', async (t) => {
    const policy = eventDeliveryPolicy(1, 'app');
    const fixture = eventDeliveryFixture(t, policy);
    const route = policy.routes[0]!;

    // Commit a receipt for the subscribed command that declared events but emitted 0 events (event_count = 0).
    const operations = new TransactionOperations();
    fixture.db.exec('BEGIN IMMEDIATE');
    try {
      await createSqliteCommandJournal(fixture.db, operations, { scope: 'app', ...policy.source }).commit(
        {
          id: randomUUID(),
          appId: policy.source.appId,
          actorId: 'service:sweeper',
          commandId: route.commandId,
          commandVersion: route.commandVersion,
          idempotencyKey: `zero-events-${randomUUID()}`,
          fingerprint: 'fp-zero-events',
          resultJson: '{}',
          requestId: 'req-zero-1',
          completedAt: '2026-09-08T12:00:00.000Z',
        },
        { target: 'effects', keyJson: '{"id":1}', changesJson: '[]' },
        [],
      );
      await operations.finish();
      fixture.db.exec('COMMIT');
    } catch (error) {
      await operations.finish().catch(() => {});
      if (fixture.db.isTransaction) fixture.db.exec('ROLLBACK');
      throw error;
    }

    const store = fixture.open();
    assert.deepEqual(await store.discover(), { scanned: 0, scheduled: 0, pressure: false });
    const count = fixture.db.prepare(`SELECT count(*) AS n FROM "${EVENT_DELIVERY_TABLES.delivery}"`).get() as { n: number };
    assert.equal(count.n, 0);
  });

  test('readAudit skips empty service-actor reads and coalesces committed held-sink command reads', async () => {
    forgetReadAuditCoalescing();
    const written: ReadAuditRow[] = [];
    const serviceAudit: CommandReadAudit = {
      sink: {
        app: 'demo',
        tenant: 't1',
        actor: 'service:sweeper',
        held: true,
        append: async (row) => {
          written.push(row);
        },
      },
      policies: new Map([['customer', { coalesceMs: 60_000, delivery: 'sync' }]]),
      connectionOf: () => 'main',
    };
    await auditCommandRead(serviceAudit, 'sweep', {
      table: 'customer',
      resource: 'customer',
      keys: ['id'],
      rows: [],
    });
    assert.equal(written.length, 0, 'empty service-actor read must not emit a read-audit row');

    // Non-empty held command read writes on first run, then folds after noteReadAuditCommitted.
    const humanAudit: CommandReadAudit = {
      sink: {
        app: 'demo',
        tenant: 't1',
        actor: 'user:ada',
        held: true,
        append: async (row) => {
          written.push(row);
        },
      },
      policies: new Map([['customer', { coalesceMs: 60_000, delivery: 'sync' }]]),
      connectionOf: () => 'main',
    };
    await auditCommandRead(humanAudit, 'inspect', {
      table: 'customer',
      resource: 'customer',
      keys: ['id'],
      rows: [{ id: 1 }],
    });
    assert.equal(written.length, 1);
    noteReadAuditCommitted(written, humanAudit.policies);
    await auditCommandRead(humanAudit, 'inspect', {
      table: 'customer',
      resource: 'customer',
      keys: ['id'],
      rows: [{ id: 1 }],
    });
    assert.equal(written.length, 1, 'repeat committed command read within coalesce window should fold');
    forgetReadAuditCoalescing();
  });
});

describe('Computed columns: column(name), bare-word validation, and concat with numbers/booleans', () => {
  test('column(name) parses reserved/keyword column names and bare-word validation refuses unknown enum values', () => {
    assert.deepEqual(
      parseComputed('column(today) = today', () => true),
      {
        k: 'op',
        op: '=',
        left: { k: 'path', path: 'today' },
        right: { k: 'today' },
      },
    );
    assert.deepEqual(
      parseComputed('column(status) = open', (p) => p === 'status'),
      {
        k: 'op',
        op: '=',
        left: { k: 'path', path: 'status' },
        right: { k: 'text', value: 'open', bare: true },
      },
    );

    const schema: DatabaseSchema = {
      dialect: 'sqlite',
      label: 'test',
      readAt: '2026-01-01T00:00:00Z',
      tables: [
        {
          id: 'ticket',
          name: 'ticket',
          schema: 'main',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'status', type: 'text', nullable: false, primaryKey: false, allowed: ['open', 'closed'] },
            { name: 'qty', type: 'integer', nullable: false, primaryKey: false },
            { name: 'urgent', type: 'boolean', nullable: false, primaryKey: false },
            { name: 'title', type: 'text', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const appBad = parseAppConfig(
      {
        name: 'Desk',
        resources: { ticket: { computed: { is_opne: { type: 'boolean', value: 'status = opne' } } } },
        views: { tickets: { kind: 'list', from: 'ticket' } },
        home: 'tickets',
      },
      'bad',
    );
    const badProblems = appComputedRules(appBad, schema).problems;
    assert.equal(badProblems.length, 1);
    assert.match(badProblems[0]!, /"opne" is not a column or an allowed value of "status"/);

    // Quoted literal and valid bare value are accepted; concat accepts numbers & booleans.
    const appGood = parseAppConfig(
      {
        name: 'Desk',
        resources: {
          ticket: {
            computed: {
              is_open: { type: 'boolean', value: 'status = open' },
              quoted_other: { type: 'boolean', value: "status = 'opne'" },
              summary: { type: 'text', value: "concat(title, ' #', qty, ' ', urgent)" },
            },
          },
        },
        views: { tickets: { kind: 'list', from: 'ticket' } },
        home: 'tickets',
      },
      'good',
    );
    const { rules, problems } = appComputedRules(appGood, schema);
    assert.deepEqual(problems, []);
    const summary = rules.get('ticket')!.summary!;
    const kindOf = (path: string) =>
      path === 'qty'
        ? { kind: 'number' as const }
        : path === 'urgent'
          ? { kind: 'boolean' as const, native: true }
          : { kind: 'text' as const };
    assert.equal(
      computedKind(summary.expr, (p) => kindOf(p).kind),
      'text',
    );
    const pgSql = compileComputed(summary, POSTGRES_STYLE, (p) => `"t"."${p}"`, kindOf);
    assert.match(pgSql, /CAST\("t"\."qty" AS TEXT\)/);
    const sqliteSql = compileComputed(summary, ANSI_STYLE, (p) => `"t"."${p}"`, kindOf);
    assert.match(sqliteSql, /CAST\("t"\."qty" AS TEXT\)/);
    assert.match(sqliteSql, /WHEN 'true'|THEN 'true' ELSE 'false'/);
    assert.equal(
      evaluateComputed(
        summary.expr,
        { today: '2026-06-01', now: new Date(), me: null },
        (p) => ({ title: 'Pump', qty: 4, urgent: true })[p] ?? null,
      ),
      'Pump #4 true',
    );
  });
});

describe('Transition handler refuse() returns 422 command_refused, not 409 ineligible_state', () => {
  test('rethrowCommandFailure remaps handler refuse() on transitions to command_refused (422) while preserving 409 ineligible_state for preconditions', () => {
    let handlerRefusal: unknown;
    try {
      refuse('Insufficient balance.');
    } catch (err) {
      handlerRefusal = err;
    }
    let caughtTransition: unknown;
    try {
      rethrowCommandFailure({
        error: handlerRefusal,
        cause: handlerRefusal,
        statusOnly: false,
        priorOutcomeUnknown: false,
        transactionStarted: true,
        scoped: false,
        snapshot: false,
        conflictKey: undefined,
        given: {},
        refusedKey: () => undefined,
        sayRefusal: () => undefined,
        transition: true,
      });
    } catch (err) {
      caughtTransition = err;
    }
    assert.ok(caughtTransition instanceof BusinessCommandExecutionError);
    assert.equal(caughtTransition.code, 'command_refused');
    assert.equal(caughtTransition.message, 'Insufficient balance.');
    assert.equal(businessCommandHttpError(caughtTransition).status, 422);
    assert.equal(REFUSAL_STATUS.command_refused, 422);

    // Explicit precondition / code refusal stays 409 ineligible_state even on a transition.
    const precondition = new BusinessCommandExecutionError('ineligible_state', 'not_applied');
    let caughtPrecondition: unknown;
    try {
      rethrowCommandFailure({
        error: precondition,
        cause: precondition,
        statusOnly: false,
        priorOutcomeUnknown: false,
        transactionStarted: true,
        scoped: false,
        snapshot: false,
        conflictKey: undefined,
        given: {},
        refusedKey: () => undefined,
        sayRefusal: () => undefined,
        transition: true,
      });
    } catch (err) {
      caughtPrecondition = err;
    }
    assert.ok(caughtPrecondition instanceof BusinessCommandExecutionError);
    assert.equal(caughtPrecondition.code, 'ineligible_state');
    assert.equal(businessCommandHttpError(caughtPrecondition).status, 409);
  });
});

describe('db.update incomplete row returns 400 invalid_input instead of 503', () => {
  test('update({ id }, changes) missing changed column throws BusinessCommandExecutionError invalid_input (400)', async () => {
    const db = createCommandDb({
      tx: {
        query: async () => ({ columns: [], rows: [], ms: 0, sql: { text: '', params: [] } }),
        count: async () => 0,
        insert: async () => {
          throw new Error('unused');
        },
        update: async () => {
          throw new Error('unused');
        },
        delete: async () => {
          throw new Error('unused');
        },
      } as never,
      catalog: {
        item: {
          name: 'item',
          meta: {
            id: 'item',
            name: 'item',
            schema: 'main',
            isView: false,
            columns: [
              { name: 'id', type: 'integer', nullable: false, primaryKey: true },
              { name: 'status', type: 'text', nullable: false, primaryKey: false },
            ],
          },
          key: ['id'],
          kinds: { id: 'number', status: 'text' },
        },
      },
      read: ['item'],
      write: ['item'],
      now: () => new Date(),
    });
    const itemTable = db.item as { update: (row: unknown, changes: Record<string, unknown>) => Promise<unknown> };
    await assert.rejects(
      async () => itemTable.update({ id: 1 }, { status: 'closed' }),
      (error: unknown) => {
        assert.ok(error instanceof BusinessCommandExecutionError);
        assert.equal(error.code, 'invalid_input');
        assert.equal(businessCommandHttpError(error).status, 400);
        return true;
      },
    );
  });
});

describe('Assistant ?app= fallback, public read-audit stream exports, appLook & ETag/304', () => {
  test('answerAssistant falls back to ?app= query param when POST body omits app', async () => {
    let receivedApp: unknown;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      void answerAssistant(req, res, url, url.pathname, async (appId) => {
        receivedApp = appId;
        throw new Error('stop-after-scope');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      await fetch(`http://127.0.0.1:${port}/api/assistant/turn?app=demo-app`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      });
      assert.equal(receivedApp, 'demo-app');
    } finally {
      server.close();
    }
  });

  test('registerReadAuditStreamSink and createBatchedNdjsonAuditSink are publicly exported from maintenance', async () => {
    const batches: string[] = [];
    const sink = createBatchedNdjsonAuditSink({
      flushIntervalMs: 0,
      maxBatchSize: 10,
      deliver: (ndjson) => {
        batches.push(ndjson);
      },
    });
    const unsubscribe = registerReadAuditStreamSink(sink.listener);
    try {
      forgetReadAuditCoalescing();
      await withReadRoute('page', () =>
        auditCommandRead(
          {
            sink: { app: 'demo', tenant: '', actor: 'user:ada', append: async () => {} },
            connectionOf: () => 'main',
          },
          'view',
          { table: 'item', resource: 'item', keys: ['id'], rows: [{ id: 1 }] },
        ),
      );
      await sink.flush();
      assert.equal(batches.length, 1);
      assert.equal(sink.stats().delivered, 1);
    } finally {
      unsubscribe();
      await sink.close();
      forgetReadAuditCoalescing();
    }
  });

  test('appLook omits unreferenced customThemes and sendWithEtag honors If-None-Match 304', async () => {
    const parsed = parseAppConfig(
      {
        name: 'Studio',
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
        ui: {
          customThemes: [
            { kind: 'theme', id: 'brand-a', label: 'Brand A', extends: 'atelier' },
            { kind: 'theme', id: 'brand-b', label: 'Brand B', extends: 'mono' },
          ],
          theme: { preset: 'workshop' },
        },
      },
      'app',
    );
    const builtInLook = appLook({ id: 'studio', name: 'Studio', ui: parsed.ui });
    assert.equal('customThemes' in builtInLook, false, 'built-in preset should not ship unused customThemes');

    const customOnly = parseAppConfig(
      {
        name: 'Studio',
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
        ui: {
          customThemes: [
            { kind: 'theme', id: 'brand-a', label: 'Brand A', extends: 'atelier' },
            { kind: 'theme', id: 'brand-b', label: 'Brand B', extends: 'mono' },
          ],
          theme: { preset: 'brand-a' },
        },
      },
      'app',
    );
    const activeLook = appLook({ id: 'studio', name: 'Studio', ui: customOnly.ui });
    assert.deepEqual(
      activeLook.customThemes?.map((t) => t.id),
      ['brand-a'],
    );

    // Verify sendWithEtag returns ETag on 200 and 304 on matching If-None-Match with no-store preserved.
    const server = createServer((req, res) => {
      sendWithEtag(req, res, 200, { ok: true, items: [1, 2] }, { 'x-mistri-tenant': 'north' });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const first = await fetch(`http://127.0.0.1:${port}/api/boot`, { method: 'POST' });
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('cache-control'), 'no-store');
      const etag = first.headers.get('etag');
      assert.ok(etag && etag.startsWith('"') && etag.endsWith('"'));
      assert.deepEqual(await first.json(), { ok: true, items: [1, 2] });

      const second = await fetch(`http://127.0.0.1:${port}/api/boot`, {
        method: 'POST',
        headers: { 'if-none-match': etag },
      });
      assert.equal(second.status, 304);
      assert.equal(second.headers.get('cache-control'), 'no-store');
      assert.equal(second.headers.get('etag'), etag);
      assert.equal(await second.text(), '');
    } finally {
      server.close();
    }
  });
});
