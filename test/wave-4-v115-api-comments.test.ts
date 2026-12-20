/**
 * Wave 4 (v1.15.0): Enterprise App API unlocks (row-policy event feeds via `eventScope: 'policy'`,
 * bounded single-hop stitched cross-source read projections via `stitch: true`) and real-time
 * record comments, threads, and `@mentions`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { parseAppApi, apiCrossConnectionProblems } from '../packages/mistri/src/shared/appApi.js';
import { validateApiFilters } from '../packages/mistri/src/server/api/apiTypedFilters.js';
import { createApiFilterParameter } from '../packages/mistri/src/server/api/apiFilterParameter.js';
import { checkApiReadCatalog } from '../packages/mistri/src/server/api/apiReadCatalog.js';
import {
  apiEventProblems,
  eventFeedAudience,
  filterEventsByRowScope,
  readPolicySqliteEventFeed,
} from '../packages/mistri/src/server/api/apiEventFeed.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { COMMAND_EVENT_TABLES, provisionSqliteCommandEventStore } from '../packages/mistri/src/adapters/events/commandEventSchema.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { appCommandEventStore } from '../packages/mistri/src/server/commands/appCommandEvents.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { defineEvent, defineEventProjection } from '../packages/mistri/src/server/commands/businessEvents.js';
import { int, shape } from '../packages/mistri/src/server/commands/commandShapes.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { AppDef } from '../packages/mistri/src/shared/app.js';
import {
  RECORD_COMMENTS_TABLE,
  canonicalRecordKey,
  createSqliteRecordCommentsStore,
  dispatchRecordCommentsHttp,
  ensurePostgresRecordCommentsSchema,
  ensureSqliteRecordCommentsSchema,
  extractMentions,
  type RecordComment,
  type RecordCommentActor,
  type RecordCommentEventKind,
  type RecordCommentLiveEvent,
  type RecordCommentsHooks,
  type RecordCommentsStore,
} from '../packages/mistri/src/server/comments/recordComments.js';

describe('Wave 4 (v1.15.0): Enterprise App API unlocks', () => {
  test('api.eventScope: "policy" unlocks row-policy event feeds while default stays refused', async () => {
    const orderShipped = defineEvent('order.shipped', shape({ orderId: int(), total: int() }));
    const shipOrder = defineCommand({
      source: 'default',
      target: 'orders',
      input: {},
      output: shape({ orderId: int(), total: int() }),
      events: { shipped: defineEventProjection(orderShipped, (out: { orderId: number; total: number }) => out) },
      async handle() {
        return { orderId: 1, total: 50 };
      },
    });
    const registry = defineCommands({ shipOrder });

    const baseApp = {
      id: 'ops',
      name: 'Ops',
      auth: {
        rows: 'policy',
        roles: { member: { read: ['orders'] } },
      },
      resources: { orders: { table: 'orders' } },
      api: parseAppApi(
        {
          version: 1,
          roles: ['member'],
          integers: 'number',
          requestsPerMinute: 120,
          events: ['order.shipped'],
        },
        ['member'],
      ),
    } as unknown as AppDef;

    // Default still refuses with [policy-events-feed]
    const defaultProblems = apiEventProblems(baseApp, registry);
    assert.equal(defaultProblems.length, 1);
    assert.ok(defaultProblems[0]!.includes('[policy-events-feed]'));

    // Opt-in eventScope: 'policy' passes validation
    const policyApp: AppDef = {
      ...baseApp,
      api: parseAppApi(
        {
          version: 1,
          roles: ['member'],
          integers: 'number',
          requestsPerMinute: 120,
          events: ['order.shipped'],
          eventScope: 'policy',
        },
        ['member'],
      ),
    };
    assert.deepEqual(apiEventProblems(policyApp, registry), []);

    // End-to-end SQLite policy-scoped event feed only returns events whose target row is visible to the caller
    const dir = mkdtempSync(join(tmpdir(), 'mistri-policy-events-'));
    try {
      const dbPath = join(dir, 'ops.sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orders (id INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, total INTEGER NOT NULL);
        INSERT INTO orders (id, owner_id, total) VALUES (1, 'alice', 50), (2, 'bob', 99), (3, 'alice', 75);
      `);
      db.close();
      migrateSqliteCommandJournal(dbPath);
      provisionSqliteCommandEventStore(dbPath, appCommandEventStore('ops', 'default'));
      const db2 = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
      const insertEvent = db2.prepare(
        `INSERT INTO "${COMMAND_EVENT_TABLES.event}" (event_id, receipt_id, ordinal, envelope_json)
         VALUES (?, ?, ?, ?)`,
      );
      const mkEnv = (eventId: string, orderId: number, total: number) =>
        JSON.stringify({
          eventId,
          name: 'order.shipped',
          scope: 'app',
          appId: 'ops',
          storeId: 'app:ops',
          resource: 'orders',
          key: { id: orderId },
          occurredAt: '2026-06-01T00:00:00Z',
          payloadJson: JSON.stringify({ orderId, total }),
        });
      const id1 = '11111111-1111-4111-8111-111111111111';
      const id2 = '22222222-2222-4222-8222-222222222222';
      const id3 = '33333333-3333-4333-8333-333333333333';
      insertEvent.run(id1, 'r1', 0, mkEnv(id1, 1, 50));
      insertEvent.run(id2, 'r2', 0, mkEnv(id2, 2, 99));
      insertEvent.run(id3, 'r3', 0, mkEnv(id3, 3, 75));
      db2.close();

      const adapter = new SqliteAdapter(dbPath);
      const schema = await adapter.introspect();
      const aliceScoped = await adapter.scopeReads({
        orders: { groups: [[{ column: 'owner_id', op: '=', value: 'alice' }]] },
      });
      const admit = eventFeedAudience(policyApp, schema, {
        operations: ['event:order.shipped'],
        roles: ['member'],
      });
      const feed = await readPolicySqliteEventFeed(dbPath, policyApp, { limit: 10 }, admit, aliceScoped, schema, 'number', 'default');
      assert.deepEqual(
        feed.items.map((i) => i.id),
        [id1, id3],
        'Alice only receives events for rows 1 and 3, never Bob row 2',
      );
      assert.ok(feed.next, 'cursor advances past scanned rows');

      const directVisible = await filterEventsByRowScope(
        [
          {
            eventId: id1,
            name: 'order.shipped',
            scope: 'app',
            appId: 'ops',
            storeId: 'app:ops',
            resource: 'orders',
            key: { id: 1 },
            occurredAt: '2026-06-01T00:00:00Z',
            payloadJson: '{}',
          },
          {
            eventId: id2,
            name: 'order.shipped',
            scope: 'app',
            appId: 'ops',
            storeId: 'app:ops',
            resource: 'orders',
            key: { id: 2 },
            occurredAt: '2026-06-01T00:00:01Z',
            payloadJson: '{}',
          },
        ],
        aliceScoped,
        schema,
      );
      assert.deepEqual([...directVisible], [id1]);
      await adapter.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('api.resources.<name>.stitch: true allows single-hop projections, typed target filters, and bounded sorting while refusing unstitched or ungranted targets', () => {
    const sourcesApp = {
      views: {},
      sources: {
        ops: { connection: 'ops-db', default: true },
        catalog: { connection: 'cat-db', default: false },
      },
      resources: {
        orders: {
          source: 'ops',
          references: { product_id: { to: 'catalog.products' } },
        },
        'catalog.products': { source: 'catalog' },
      },
      api: parseAppApi(
        {
          version: 1,
          roles: ['reader'],
          integers: 'number',
          requestsPerMinute: 120,
          resources: {
            orders: {
              stitch: true,
              fields: ['id', 'product_id', 'product_id.name', 'product_id.id'],
              filters: ['id', 'product_id.id', 'product_id.name'],
              sorts: ['id', 'product_id.name'],
            },
          },
        },
        ['reader'],
      ),
    };
    assert.deepEqual(apiCrossConnectionProblems(sourcesApp), []);

    // Without stitch: true, cross-source projections/filters/sorts remain refused.
    const unstitchedApp = {
      ...sourcesApp,
      api: parseAppApi(
        {
          version: 1,
          roles: ['reader'],
          integers: 'number',
          requestsPerMinute: 120,
          resources: {
            orders: {
              fields: ['id', 'product_id', 'product_id.name'],
              filters: ['product_id.name'],
              sorts: ['id'],
            },
          },
        },
        ['reader'],
      ),
    };
    assert.ok(apiCrossConnectionProblems(unstitchedApp).some((msg) => msg.includes('[api-multi-source]')));

    // Checked read catalog permits single-hop stitched fields, non-PK filters, and sorts with stitch: true,
    // enforces the 50-value filter ceiling, and still refuses when target read grant is missing.
    const schema: DatabaseSchema = {
      dialect: 'sqlite',
      label: 'multi',
      readAt: '2026-01-01T00:00:00Z',
      tables: [
        {
          id: 'orders',
          schema: '',
          name: 'orders',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'product_id', type: 'integer', nullable: false, primaryKey: false },
          ],
        },
        {
          id: 'catalog.products',
          schema: '',
          name: 'products',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'name', type: 'text', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [
        {
          name: 'fk_orders_product',
          from: { table: 'orders', columns: ['product_id'] },
          to: { table: 'catalog.products', columns: ['id'] },
          stitched: true,
        },
      ],
    };
    const catalogApp = {
      id: 'multi-api',
      name: 'Multi',
      auth: { rows: 'all', roles: { reader: { read: ['orders', 'catalog.products'] } } },
      resources: {
        orders: { table: 'orders' },
        'catalog.products': { table: 'catalog.products' },
      },
      api: sourcesApp.api,
    } as unknown as AppDef;
    const checked = checkApiReadCatalog(sourcesApp.api!, catalogApp, schema);
    const op = checked.operations.find((op) => op.resource === 'orders' && op.kind === 'list')!;
    const field = 'product_id.id';
    const options = { integers: 'number' } as const;
    const shape = createApiFilterParameter(field, op, schema, options).schema;
    assert.ok(shape && typeof shape === 'object');
    const apply = (values: string[]) => validateApiFilters([{ field, value: { kind: 'values', values } }], op, schema, options);
    assert.doesNotThrow(() => apply(['1']));
    assert.doesNotThrow(() => apply(['1', '2']));
    assert.throws(() => apply(Array.from({ length: 51 }, (_, i) => String(i + 1))));
    assert.doesNotThrow(() => validateApiFilters([{ field, value: { kind: 'range', min: '1' } }], op, schema, options));
    assert.doesNotThrow(() =>
      validateApiFilters([{ field: 'product_id.name', value: { kind: 'contains', value: 'lamp' } }], op, schema, options),
    );
    const revoked = { ...catalogApp, auth: { rows: 'all', roles: { reader: { read: ['orders'] } } } } as unknown as AppDef;
    assert.throws(() => checkApiReadCatalog(sourcesApp.api!, revoked, schema));
  });
});

describe('Wave 4 (v1.15.0): Real-time record comments, threads, and @mentions', () => {
  test('extractMentions parses unique handles/emails and ignores inline and fenced code', () => {
    const text = 'Hey @alice and @ops-lead, cc @Alice and @bob@acme.com. Ignore `@not-a-mention` and ```\n@fenced\n```!';
    assert.deepEqual(extractMentions(text), ['alice', 'ops-lead', 'bob@acme.com']);
    assert.equal(canonicalRecordKey({ b: 2, a: 'x' }), '{"a":"x","b":2}');
    assert.equal(RECORD_COMMENTS_TABLE, '__mistri_record_comments');
  });

  test('SQLite comments store enforces threading, author/admin auth, tenant isolation, soft-delete, and live/mention hooks', async () => {
    const db = new DatabaseSync(':memory:');
    ensureSqliteRecordCommentsSchema(db);
    const events: RecordCommentLiveEvent[] = [];
    const mentions: Array<{ mention: string; id: string }> = [];
    const hooks: RecordCommentsHooks = {
      onEvent: (ev) => {
        events.push(ev);
      },
      onMention: ({ mention, comment }) => {
        mentions.push({ mention, id: comment.id });
      },
    };
    const store: RecordCommentsStore = createSqliteRecordCommentsStore(db, hooks);
    const alice: RecordCommentActor = { id: 'u-alice', name: 'Alice' };
    const bob: RecordCommentActor = { id: 'u-bob', name: 'Bob' };
    const admin: RecordCommentActor = { id: 'u-admin', name: 'Admin', isAdmin: true };

    const created = await dispatchRecordCommentsHttp({
      method: 'POST',
      appId: 'desk',
      tenantId: 't-1',
      actor: alice,
      store,
      body: { resource: 'ticket', recordKey: { id: 42 }, body: 'Please review @bob and @ops-team.' },
      canReadRecord: async () => true,
    });
    assert.equal(created.status, 201);
    const root = (created.body as { comment: RecordComment }).comment;
    assert.deepEqual(root.mentions, ['bob', 'ops-team']);
    assert.deepEqual(
      mentions.map((m) => m.mention),
      ['bob', 'ops-team'],
    );

    // Threaded reply works, nested reply to reply is refused
    const replyRes = await dispatchRecordCommentsHttp({
      method: 'POST',
      appId: 'desk',
      tenantId: 't-1',
      actor: bob,
      store,
      body: { resource: 'ticket', recordKey: root.recordKey, parentId: root.id, body: 'On it @alice!' },
      canReadRecord: async () => true,
    });
    assert.equal(replyRes.status, 201);
    const reply = (replyRes.body as { comment: RecordComment }).comment;

    const nestedRes = await dispatchRecordCommentsHttp({
      method: 'POST',
      appId: 'desk',
      tenantId: 't-1',
      actor: alice,
      store,
      body: { resource: 'ticket', recordKey: root.recordKey, parentId: reply.id, body: 'Too deep' },
      canReadRecord: async () => true,
    });
    assert.equal(nestedRes.status, 400);

    // Tenant isolation: tenant t-2 sees zero comments
    const otherTenant = await dispatchRecordCommentsHttp({
      method: 'GET',
      appId: 'desk',
      tenantId: 't-2',
      resource: 'ticket',
      recordKey: root.recordKey,
      actor: bob,
      store,
      canReadRecord: async () => true,
    });
    assert.equal(otherTenant.status, 200);
    assert.deepEqual((otherTenant.body as { comments: RecordComment[] }).comments, []);

    // Record read denial returns 403
    const denied = await dispatchRecordCommentsHttp({
      method: 'GET',
      appId: 'desk',
      tenantId: 't-1',
      resource: 'ticket',
      recordKey: root.recordKey,
      actor: bob,
      store,
      canReadRecord: async () => false,
    });
    assert.equal(denied.status, 403);

    // Non-author cannot edit Alice's comment, but can resolve thread
    const bobEdit = await dispatchRecordCommentsHttp({
      method: 'PATCH',
      commentId: root.id,
      appId: 'desk',
      tenantId: 't-1',
      actor: bob,
      store,
      body: { body: 'Hijacked' },
      canReadRecord: async () => true,
    });
    assert.equal(bobEdit.status, 400);

    const resolved = await dispatchRecordCommentsHttp({
      method: 'PATCH',
      commentId: root.id,
      appId: 'desk',
      tenantId: 't-1',
      actor: bob,
      store,
      body: { resolved: true },
      canReadRecord: async () => true,
    });
    assert.equal(resolved.status, 200);
    assert.ok((resolved.body as { comment: RecordComment }).comment.resolvedAt);

    // Admin can soft-delete root while preserving thread anchor
    const deleted = await dispatchRecordCommentsHttp({
      method: 'DELETE',
      commentId: root.id,
      appId: 'desk',
      tenantId: 't-1',
      actor: admin,
      store,
      canReadRecord: async () => true,
    });
    assert.equal(deleted.status, 200);
    assert.equal((deleted.body as { comment: RecordComment }).comment.body, '');
    assert.ok((deleted.body as { comment: RecordComment }).comment.deletedAt);

    const emittedKinds: RecordCommentEventKind[] = events.map((e) => e.kind);
    assert.deepEqual(emittedKinds, ['comment.created', 'comment.created', 'comment.resolved', 'comment.deleted']);

    // Postgres schema helper runs cleanly against PgQuery
    const pgSql: string[] = [];
    await ensurePostgresRecordCommentsSchema({
      query: async (sql: string) => {
        pgSql.push(sql);
        return { rows: [], fields: [], rowCount: 0 } as never;
      },
    } as never);
    assert.equal(pgSql.length, 2);
    assert.ok(pgSql[0]!.includes('CREATE TABLE IF NOT EXISTS'));
    db.close();
  });
});
