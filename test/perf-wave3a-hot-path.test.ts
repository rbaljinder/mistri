/**
 * Wave 3A hot-path performance regressions:
 * - SqliteAdapter.introspect marks schema as fixed view catalog for parametric compileView/compileViewCount cache
 * - postgresPrepared admits 0-param queries with explicit values array while excluding epoch/digest probes
 * - withRollups memoizes by (schema, app, zone, day/reader) so WeakMap caches hit across requests while respecting clock/reader changes
 * - choiceCache attaches tenant-scoped LiveTap with precomputed immutable LiveAuthority
 * - workflowStoreCore.stepsByInstances + flowRunsAccess batch record-page workflow step lookups into 1 query
 * - eventPublisher.tick({ skipDiscover: true }) drains without redundant discover() and falls back when queue empties
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { ANSI_STYLE } from '../packages/engine/src/adapters/adapter.js';
import type { PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import { compileView, compileViewCount } from '../packages/engine/src/shared/view.js';
import { preparedClient, preparedClientStats } from '../packages/engine/src/adapters/postgresPrepared.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { parseAppConfig, withRollups } from '../packages/mistri/src/shared/app.js';
import { computed } from '@mistriwork/mistri/app';
import { tenantChoices } from '../packages/mistri/src/server/forms/choiceCache.js';
import type { LiveHub, LiveTap } from '../packages/mistri/src/server/live/liveHub.js';
import { openSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStore.js';
import { provisionSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreSchema.js';
import { flowRunsAccess } from '../packages/mistri/src/server/workflows/flowRuns.js';
import type { WorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreContract.js';
import { createEventPublisher } from '../packages/mistri/src/server/events/eventPublisher.js';
import type { EventDeliveryStore } from '../packages/mistri/src/adapters/events/eventDeliveryContract.js';
import type { EventDeliveryClaim } from '../packages/mistri/src/adapters/events/eventDeliveryTypes.js';
import { encodeCommandEventBinding } from '../packages/mistri/src/adapters/events/commandEventSchema.js';
import { appCommandEventStore } from '../packages/mistri/src/server/commands/appCommandEvents.js';
import { readPostgresEventFeed } from '../packages/mistri/src/server/api/apiEventFeed.js';
import { layoutTrust } from '../packages/mistri/src/adapters/commands/postgresRelations.js';

test('SqliteAdapter.introspect marks schema for parametric compileView/compileViewCount caching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-w3a-sqlite-'));
  try {
    const file = join(dir, 'test.sqlite');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, status TEXT NOT NULL, amount INTEGER NOT NULL)');
    db.close();

    const adapter = new SqliteAdapter(file, 'test');
    const schema = await adapter.introspect();
    const first = compileView(
      schema,
      {
        id: 'v1',
        name: 'Items',
        base: 'items',
        columns: [{ path: 'id' }, { path: 'status' }],
        filter: { groups: [[{ path: 'status', op: '=', value: 'open' }]] },
      },
      ANSI_STYLE,
      0,
    );
    const second = compileView(
      schema,
      {
        id: 'v1',
        name: 'Items',
        base: 'items',
        columns: [{ path: 'id' }, { path: 'status' }],
        filter: { groups: [[{ path: 'status', op: '=', value: 'closed' }]] },
      },
      ANSI_STYLE,
      0,
    );
    assert.equal(first.text, second.text, 'parametric cache reuses identical SQL text across filter values');
    assert.deepEqual(first.params, ['open', 20, 0]);
    assert.deepEqual(second.params, ['closed', 20, 0]);

    const c1 = compileViewCount(
      schema,
      {
        id: 'v1',
        name: 'Items',
        base: 'items',
        columns: [{ path: 'id' }],
        filter: { groups: [[{ path: 'status', op: '=', value: 'open' }]] },
      },
      ANSI_STYLE,
    );
    const c2 = compileViewCount(
      schema,
      {
        id: 'v1',
        name: 'Items',
        base: 'items',
        columns: [{ path: 'id' }],
        filter: { groups: [[{ path: 'status', op: '=', value: 'closed' }]] },
      },
      ANSI_STYLE,
    );
    assert.equal(c1.text, c2.text);
    assert.deepEqual(c1.params, ['open']);
    assert.deepEqual(c2.params, ['closed']);
    await adapter.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('postgresPrepared prepares 0-param queries with explicit values array while keeping epoch/digest probes unnamed', async () => {
  const calls: Array<{ text: string; name?: string }> = [];
  const raw = {
    connection: { parsedStatements: {} as Record<string, unknown> },
    async query(req: string | { text: string; values?: unknown[]; name?: string }) {
      const text = typeof req === 'string' ? req : req.text;
      const name = typeof req === 'string' ? undefined : req.name;
      calls.push({ text, name });
      return { rows: [], fields: [], rowCount: 0 };
    },
  };
  const wrapped = preparedClient(raw as unknown as PgQuery);
  const countSql = 'SELECT COUNT(*) AS n FROM (SELECT 1 FROM "public"."chirps" LIMIT 10001) AS "_c"';
  await wrapped.query(countSql, []);
  await wrapped.query(countSql, []);
  await wrapped.query(countSql, []);
  assert.equal(calls[0]!.name, undefined);
  assert.equal(typeof calls[1]!.name, 'string');
  assert.equal(calls[2]!.name, calls[1]!.name);
  assert.equal(preparedClientStats(raw).prepared, 1);

  // Epoch/digest probes must stay unnamed even if an empty values array is passed.
  await wrapped.query('SELECT md5(1::text) AS epoch', []);
  await wrapped.query('SELECT md5(1::text) AS epoch', []);
  assert.equal(calls[3]!.name, undefined);
  assert.equal(calls[4]!.name, undefined);
  assert.equal(preparedClientStats(raw).prepared, 1);
});

test('withRollups memoizes stable catalogs by identity while respecting day, reader, and instant dependencies', () => {
  const baseSchema: DatabaseSchema = {
    label: 'shop',
    dialect: 'postgres',
    tables: [
      {
        id: 'orders',
        name: 'orders',
        schema: 'public',
        isView: false,
        columns: [
          { name: 'id', type: 'integer', nullable: false, primaryKey: true },
          { name: 'total', type: 'integer', nullable: false, primaryKey: false },
          { name: 'owner_email', type: 'text', nullable: true, primaryKey: false },
          { name: 'due_on', type: 'date', nullable: true, primaryKey: false },
          { name: 'created_at', type: 'timestamptz', nullable: false, primaryKey: false },
        ],
      },
    ],
    foreignKeys: [],
    readAt: '2026-01-01T00:00:00Z',
  };

  // Pure static app: identical catalog object returned across requests with different timestamps/users.
  const staticApp = parseAppConfig(
    {
      id: 'shop',
      name: 'Shop',
      resources: { orders: { physical: 'orders', computed: { doubled: computed.number('total * 2') } } },
      views: { orders: { kind: 'list', from: 'orders' } },
      home: 'orders',
    },
    'test',
  );
  const s1 = withRollups(staticApp, baseSchema, new Date('2026-01-01T10:00:00Z'), 'a@example.com');
  const s2 = withRollups(staticApp, baseSchema, new Date('2026-01-02T10:00:00Z'), 'b@example.com');
  assert.equal(s1, s2, 'clock-free, reader-free app returns identical cached DatabaseSchema');

  // Reader-dependent computed column: same user hits, different user gets distinct catalog.
  const readerApp = parseAppConfig(
    {
      id: 'shop-me',
      name: 'Shop Me',
      resources: { orders: { physical: 'orders', computed: { mine: computed.boolean('owner_email = me') } } },
      views: { orders: { kind: 'list', from: 'orders' } },
      home: 'orders',
    },
    'test',
  );
  const r1 = withRollups(readerApp, baseSchema, new Date('2026-01-01T10:00:00Z'), 'alice@example.com');
  const r2 = withRollups(readerApp, baseSchema, new Date('2026-01-01T12:00:00Z'), 'alice@example.com');
  const r3 = withRollups(readerApp, baseSchema, new Date('2026-01-01T12:00:00Z'), 'bob@example.com');
  assert.equal(r1, r2, 'same reader hits cache');
  assert.notEqual(r1, r3, 'different reader gets isolated catalog');

  // Instant-dependent (`now`): never cached across distinct instants.
  const nowApp = parseAppConfig(
    {
      id: 'shop-now',
      name: 'Shop Now',
      resources: { orders: { physical: 'orders', computed: { overdue: computed.boolean('created_at < now') } } },
      views: { orders: { kind: 'list', from: 'orders' } },
      home: 'orders',
    },
    'test',
  );
  const n1 = withRollups(nowApp, baseSchema, new Date('2026-01-01T10:00:00Z'), null);
  const n2 = withRollups(nowApp, baseSchema, new Date('2026-01-01T10:00:05Z'), null);
  assert.notEqual(n1, n2, 'instant-dependent catalog is never cached');
});

test('choiceCache attaches tenant-scoped LiveTap with cached immutable LiveAuthority', async () => {
  const attached: LiveTap[] = [];
  const fakeHub = {
    async attach(tap: LiveTap) {
      attached.push(tap);
    },
    detach(tap: LiveTap) {
      const idx = attached.indexOf(tap);
      if (idx >= 0) attached.splice(idx, 1);
    },
  } as unknown as LiveHub;

  const result = await tenantChoices({
    hub: fakeHub,
    appId: 'crm',
    tenant: 'tenant-42',
    tables: new Set(['categories']),
    source: { resource: 'categories', physical: 'categories', by: 'id', labelColumn: 'name' },
    read: async () => [{ id: 1, name: 'VIP' }],
  });
  assert.deepEqual(result.options, [{ value: 1, label: 'VIP' }]);
  assert.equal(attached.length, 1);
  assert.equal(attached[0]!.tenant, 'tenant-42', 'LiveTap must declare immutable tenant to avoid LiveHub.unscoped fanout');
  const a1 = await attached[0]!.authority();
  const a2 = await attached[0]!.authority();
  assert.equal(a1, a2, 'LiveAuthority is precomputed and reused across wakes');
  assert.equal(a1.tenant, 'tenant-42');
});

test('workflowStoreCore.stepsByInstances batches multiple instances into one query and flowRunsAccess uses it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-w3a-wf-'));
  try {
    const file = join(dir, 'wf.sqlite');
    const seed = new DatabaseSync(file);
    seed.close();
    provisionSqliteWorkflowStore(file);
    const store = openSqliteWorkflowStore(file);

    const a = await store.start({ workflow: 'order_flow', version: 1, key: 'rec-1|approve', eventId: 'ev-1', startJson: '{}' }, 100);
    const b = await store.start({ workflow: 'order_flow', version: 1, key: 'rec-1|notify', eventId: 'ev-2', startJson: '{}' }, 200);
    assert.ok(a && b);

    const runA = await store.begin(a.id, 110);
    assert.ok(runA);
    await store.step(
      a.id,
      runA.instance.epoch,
      {
        name: 'validate',
        kind: 'run',
        hash: 'a'.repeat(64),
        status: 'completed',
        attempts: 1,
        wakeAt: null,
        resultJson: '{}',
        eventId: null,
        errorCode: null,
      },
      120,
    );
    const runB = await store.begin(b.id, 210);
    assert.ok(runB);
    await store.step(
      b.id,
      runB.instance.epoch,
      {
        name: 'email',
        kind: 'run',
        hash: 'b'.repeat(64),
        status: 'completed',
        attempts: 1,
        wakeAt: null,
        resultJson: '{}',
        eventId: null,
        errorCode: null,
      },
      220,
    );

    const batched = await store.stepsByInstances!([a.id, b.id, a.id]);
    assert.equal(batched.size, 2);
    assert.deepEqual(
      batched.get(a.id)?.map((s) => s.name),
      ['validate'],
    );
    assert.deepEqual(
      batched.get(b.id)?.map((s) => s.name),
      ['email'],
    );

    // Verify flowRunsAccess uses stepsByInstances once and never calls single-instance steps().
    let singleStepCalls = 0;
    let batchStepCalls = 0;
    const spied: WorkflowStore = {
      ...store,
      steps: async (id) => {
        singleStepCalls += 1;
        return store.steps(id);
      },
      stepsByInstances: async (ids) => {
        batchStepCalls += 1;
        return store.stepsByInstances!(ids);
      },
    };
    const runs = flowRunsAccess({
      workflows: spied,
      jobs: {} as never,
      appId: 'shop',
      runners: new Map([['orders', { workflow: 'order_flow', runAs: 'system' }]]),
      now: () => 300,
      wake: () => {},
    });
    const list = await runs.of('orders', 'rec-1');
    assert.equal(list.length, 2);
    assert.equal(batchStepCalls, 1);
    assert.equal(singleStepCalls, 0);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('eventPublisher.tick({ skipDiscover: true }) drains queued events without redundant discover() and falls back when empty', async () => {
  let discoverCalls = 0;
  let claimCalls = 0;
  const makeClaim = (id: string): EventDeliveryClaim => ({
    destinationId: 'dest-1',
    eventId: id,
    token: 'tok-1',
    attempt: 1,
    deadline: 60_000,
    envelope: {
      eventId: id,
      name: 'order.created',
      version: 1,
      occurredAt: '2026-01-01T00:00:00Z',
      appId: 'shop',
      sourceId: 'main',
      storeId: 'main',
      receiptId: 'r-1',
      commandId: 'create_order',
      commandVersion: 1,
      ordinal: 0,
      target: { resource: 'orders', key: '1' },
      payload: {},
    } as unknown as EventDeliveryClaim['envelope'],
  });
  const queue: EventDeliveryClaim[] = [makeClaim('e1'), makeClaim('e2')];
  const fakeStore = {
    policy: {
      destinationId: 'dest-1',
      serviceId: 'svc-1',
      limits: { leaseMs: 30_000, timeoutMs: 5_000, maxAttempts: 5, scanBatch: 20, maxRetained: 1000 },
    },
    async discover() {
      discoverCalls += 1;
      return { scanned: 0, scheduled: 0, pressure: false };
    },
    async claim() {
      claimCalls += 1;
      return queue.shift();
    },
    async complete() {
      return true;
    },
    async close() {},
  } as unknown as EventDeliveryStore;

  let now = 1000;
  const publisher = createEventPublisher(
    fakeStore,
    async () => 'accepted',
    () => (now += 10),
  );

  // Tick 1: normal (discovers + claims e1).
  const t1 = await publisher.tick();
  assert.equal(t1.status, 'accepted');
  assert.equal(discoverCalls, 1);
  assert.equal(claimCalls, 1);

  // Tick 2: skipDiscover (claims e2 directly without calling discover).
  const t2 = await publisher.tick({ skipDiscover: true });
  assert.equal(t2.status, 'accepted');
  assert.equal(discoverCalls, 1, 'skipDiscover avoids redundant discover() while queue has work');
  assert.equal(claimCalls, 2);

  // Tick 3: skipDiscover when queue is empty falls back to discover() + claim() so new receipts are never missed.
  const t3 = await publisher.tick({ skipDiscover: true });
  assert.equal(t3.status, 'idle');
  assert.equal(discoverCalls, 2, 'empty claim under skipDiscover falls back to discover()');
  assert.equal(claimCalls, 4);
  await publisher.stop();
});

test('readPostgresEventFeed uses single CTE query without extra horizon/cursor round-trips', async () => {
  const sqls: string[] = [];
  const fakeClient = {
    async query(req: string | { text: string }) {
      const sql = typeof req === 'string' ? req : req.text;
      sqls.push(sql);
      if (sql.includes('store_meta')) {
        return {
          rows: [
            {
              version: 1,
              binding_json: encodeCommandEventBinding(appCommandEventStore('shop', 'business')),
            },
          ],
          fields: [],
          rowCount: 1,
        };
      }
      return { rows: [], fields: [], rowCount: 0 };
    },
  } as unknown as PgQuery;
  // Pre-seed LayoutTrust so assertPostgresCommandEventStore skips pg_catalog describe and runs only the CTE query.
  const trust = layoutTrust();
  await trust.through('__mistri_command_', async () => {});
  await trust.through('event_', async () => {});
  const app = parseAppConfig(
    {
      id: 'shop',
      name: 'Shop',
      resources: { orders: { physical: 'orders' } },
      views: { orders: { kind: 'list', from: 'orders' } },
      home: 'orders',
    },
    'test',
  );
  const page = await readPostgresEventFeed(fakeClient, app, { limit: 10 }, () => true, 'number', 'business', trust);
  assert.deepEqual(page.items, []);
  const feedSqls = sqls.filter((s) => s.includes('envelope_json') || s.includes('pg_snapshot_xmin'));
  assert.equal(feedSqls.length, 1, 'horizon + page scan must collapse into 1 CTE query');

  // Cursor-resumed path also runs 1 single CTE query (and returns invalid_request when cursor row is absent).
  const beforeCursorCount = sqls.length;
  await assert.rejects(
    () => readPostgresEventFeed(fakeClient, app, { after: 'ev-missing', limit: 10 }, () => true, 'number', 'business', trust),
    (err: unknown) => (err as { code?: string })?.code === 'invalid_request',
  );
  const cursorFeedSqls = sqls.slice(beforeCursorCount).filter((s) => s.includes('envelope_json') || s.includes('pg_snapshot_xmin'));
  assert.equal(cursorFeedSqls.length, 1, 'horizon + cursor lookup + page scan must collapse into 1 CTE query');
});
