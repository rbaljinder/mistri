/**
 * Tests for conditional home-rule role checks, end-to-end optionalReads include
 * degradation against a real SQLite /api/view/run handler, and populated-row
 * selection in devPeople.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { accessibleSchema } from '@mistriwork/engine/server/columnGrants.js';
import { dispatchResourceReadHttp } from '@mistriwork/engine/server/resourceReadHttp.js';
import { primaryKey, tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { parentIncludePaths, shapeIncludedRows, splitInclude, type IncludedChildPayload } from '@mistriwork/engine/shared/viewInclude.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { uiViewRunBody } from '../packages/mistri/src/shared/uiSdk.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { appRoleReach } from '../packages/mistri/src/server/app/appRoleChecks.js';
import { devPeople } from '../packages/mistri/src/server/cli/devMode.js';
import { pruneOptionalIncludes } from '../packages/mistri/src/client/components/sdk/optionalIncludes.js';
import { rowsByPath } from '../packages/mistri/src/client/components/sdk/rows.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';

describe('conditional home rules in appRoleReach', () => {
  const schema: DatabaseSchema = {
    label: 'ops',
    dialect: 'sqlite',
    readAt: '2026-11-30T00:00:00Z',
    tables: [
      {
        id: 'worker',
        name: 'worker',
        schema: 'main',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'name', type: 'TEXT', primaryKey: false, nullable: false },
          { name: 'email', type: 'TEXT', primaryKey: false, nullable: false },
        ],
      },
      {
        id: 'order',
        name: 'order',
        schema: 'main',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'reference', type: 'TEXT', primaryKey: false, nullable: false },
          { name: 'status', type: 'TEXT', primaryKey: false, nullable: false },
          { name: 'worker_id', type: 'INTEGER', primaryKey: false, nullable: true, references: { table: 'worker', column: 'id' } },
        ],
      },
    ],
    foreignKeys: [{ name: 'fk_order_worker', from: { table: 'order', columns: ['worker_id'] }, to: { table: 'worker', columns: ['id'] } }],
  };

  it('uses first-match-wins home resolution and does not warn on catch-all fallback views for roles matched by earlier rules', () => {
    const app = parseAppConfig(
      {
        id: 'ops',
        name: 'Ops',
        auth: {
          me: { from: 'worker', column: 'email' },
          roles: {
            admin: { read: true, write: true },
            coordinator: { read: ['order', 'worker'] },
            driver: { read: ['order', 'worker'] },
            warehouse: { read: ['order'] },
            customer: { read: ['order'] },
          },
        },
        resources: {
          worker: {},
          order: {},
        },
        home: [
          { view: 'overview', roles: ['admin', 'coordinator'] },
          { view: 'my-orders', roles: ['driver'] },
          { view: 'orders-board', roles: ['warehouse'] },
          { view: 'orders' },
        ],
        views: {
          overview: {
            kind: 'dashboard',
            label: 'Overview',
            roles: ['admin', 'coordinator'],
            sections: [{ kind: 'metric', from: 'order', measure: 'count' }],
          },
          'my-orders': {
            kind: 'list',
            from: 'order',
            label: 'My orders',
            roles: ['driver'],
            show: ['reference', 'status'],
          },
          'orders-board': {
            kind: 'list',
            from: 'order',
            label: 'Order board',
            roles: ['warehouse'],
            show: ['reference', 'status'],
          },
          orders: {
            kind: 'list',
            from: 'order',
            label: 'Orders',
            roles: ['admin', 'coordinator', 'customer'],
            show: ['reference', 'status'],
          },
        },
      },
      'app.ts',
    );
    const loaded = { app, path: '/tmp/ops/app.ts', dir: '/tmp/ops', pages: [], sources: {} } as unknown as LoadedApp;
    const { warnings } = appRoleReach(loaded, schema);
    assert.deepEqual(
      warnings.filter((w) => w.includes('home view')),
      [],
      `Expected no false-positive home view warnings, got: ${warnings.join('; ')}`,
    );
  });

  it('still warns when a role resolves to a home view it cannot open', () => {
    const app = parseAppConfig(
      {
        id: 'ops',
        name: 'Ops',
        auth: {
          roles: {
            admin: { read: true, write: true },
            guest: { read: ['order'] },
          },
        },
        resources: {
          worker: {},
          order: {},
        },
        home: [{ view: 'orders', roles: ['admin'] }, { view: 'workers' }],
        views: {
          orders: { kind: 'list', from: 'order', label: 'Orders', show: ['reference'] },
          workers: { kind: 'list', from: 'worker', label: 'Workers', roles: ['admin'], show: ['name'] },
        },
      },
      'app.ts',
    );
    const loaded = { app, path: '/tmp/ops/app.ts', dir: '/tmp/ops', pages: [], sources: {} } as unknown as LoadedApp;
    const { warnings } = appRoleReach(loaded, schema);
    assert.ok(
      warnings.some((w) => w.includes('home view "workers"') && w.includes('guest')),
      `Expected home view warning for guest on workers, got: ${warnings.join('; ')}`,
    );
  });
});

describe('optionalReads include degradation end-to-end against SQLite /api/view/run', () => {
  async function runIncludedView(
    adapter: SqliteAdapter,
    schema: DatabaseSchema,
    options: {
      show?: readonly string[];
      include: Parameters<typeof splitInclude>[0];
      optionalReads: readonly string[];
    },
  ) {
    const table = tableNamed(schema, 'order_item')!;
    const { parents, children } = splitInclude(options.include);
    const basePaths = options.show?.length ? [...options.show] : table.columns.map((c) => c.name);
    const { readableBasePaths, readableParents, readableChildren, droppedChildAliases } = pruneOptionalIncludes(
      schema,
      table,
      basePaths,
      parents,
      children,
      new Set(options.optionalReads),
    );
    const parentPaths = parentIncludePaths(readableParents);
    const paths = [...new Set([...readableBasePaths, ...parentPaths])];
    const body = {
      ...uiViewRunBody(table.id, table.name, paths, 'id = 1', 1),
      ...(Object.keys(readableChildren).length ? { include: readableChildren } : {}),
    };
    const reply = await dispatchResourceReadHttp('/api/view/run', body, adapter, schema, {
      app: undefined,
      now: () => new Date('2026-11-30T00:00:00Z'),
    });
    assert.ok(reply, 'Expected a response from /api/view/run');
    assert.equal(reply.status, 200, `Expected 200 from /api/view/run, got ${reply.status}: ${JSON.stringify(reply.body)}`);
    const payload = reply.body as Parameters<typeof rowsByPath>[1] & {
      errors?: Array<{ message: string }>;
      included?: Readonly<Record<string, IncludedChildPayload>>;
    };
    assert.deepEqual(payload.errors ?? [], []);
    const rawRows = rowsByPath(paths, payload, 'failed', { schema, base: table.id });
    const pkCol = primaryKey(table)[0];
    const rows = shapeIncludedRows(rawRows, parents, payload.included, pkCol, options.show?.length ? readableBasePaths : undefined);
    for (const row of rows) for (const alias of droppedChildAliases) row[alias] = [];
    return rows;
  }

  it('degrades unreadable optional parent/child includes and dotted paths to null/[] across FK, aliased, shorthand, and column-ceiling schemas', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-opt-inc-'));
    const dbPath = join(dir, 'test.db');
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE client (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE worker (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE tier (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
        CREATE TABLE order_item (
          id INTEGER PRIMARY KEY,
          reference TEXT NOT NULL,
          client_id INTEGER REFERENCES client(id),
          worker_id INTEGER REFERENCES worker(id),
          tier_id INTEGER REFERENCES tier(id)
        );
        CREATE TABLE checkpoint (
          id INTEGER PRIMARY KEY,
          order_item_id INTEGER NOT NULL REFERENCES order_item(id),
          note TEXT NOT NULL
        );
        CREATE TABLE billing_line (
          id INTEGER PRIMARY KEY,
          order_item_id INTEGER NOT NULL REFERENCES order_item(id),
          sku TEXT NOT NULL
        );
        INSERT INTO client VALUES (10, 'Acme Corp');
        INSERT INTO worker VALUES (20, 'Jordan Lee');
        INSERT INTO tier VALUES (30, 'Express');
        INSERT INTO order_item VALUES (1, 'ORD-101', 10, 20, 30);
        INSERT INTO checkpoint VALUES (1, 1, 'Picked up'), (2, 1, 'In transit');
        INSERT INTO billing_line VALUES (1, 1, 'SKU-A');
      `);
      db.close();

      const adapter = new SqliteAdapter(dbPath);
      try {
        const fullSchema = await adapter.introspect();
        const optionalReads = ['client', 'worker', 'tier', 'billing_line'];

        // Role with full access sees all parent includes and both child arrays.
        const fullRows = await runIncludedView(adapter, fullSchema, {
          show: ['id', 'reference'],
          include: {
            client_id: ['name'],
            assigned: { via: 'worker_id', show: ['name'] },
            tier: { via: 'tier_id', show: ['label'] },
            checkpoints: { from: 'checkpoint', by: 'order_item_id', show: ['note'] },
            lines: { from: 'billing_line', by: 'order_item_id', show: ['sku'] },
          },
          optionalReads,
        });
        assert.equal(fullRows.length, 1);
        assert.deepEqual(fullRows[0]!.client_id, { name: 'Acme Corp' });
        assert.deepEqual(fullRows[0]!.assigned, { name: 'Jordan Lee' });
        assert.deepEqual(fullRows[0]!.tier, { label: 'Express' });
        assert.equal((fullRows[0]!.checkpoints as unknown[]).length, 2);
        assert.equal((fullRows[0]!.lines as unknown[]).length, 1);

        // Restricted role: reads order_item, worker, checkpoint — NOT client, tier, billing_line.
        const limitedSchema = accessibleSchema(fullSchema, {
          readable: new Set(['order_item', 'worker', 'checkpoint']),
          writable: new Set(),
        });
        const limitedRows = await runIncludedView(adapter, limitedSchema, {
          show: ['id', 'reference', 'client_id.name', 'worker_id.name'],
          include: {
            client_id: ['name'],
            assigned: { via: 'worker_id', show: ['name'] },
            tier: ['label'],
            checkpoints: { from: 'checkpoint', by: 'order_item_id', show: ['note'] },
            lines: { from: 'billing_line', by: 'order_item_id', show: ['sku'] },
          },
          optionalReads,
        });
        assert.equal(limitedRows.length, 1);
        assert.equal(limitedRows[0]!.reference, 'ORD-101');
        assert.equal(limitedRows[0]!.client_id, null);
        assert.deepEqual(limitedRows[0]!.assigned, { name: 'Jordan Lee' });
        assert.equal(limitedRows[0]!.tier, null);
        assert.equal((limitedRows[0]!.checkpoints as unknown[]).length, 2);
        assert.deepEqual(limitedRows[0]!.lines, []);

        // Restricted role WITH a column ceiling hiding client_id on order_item itself.
        const ceilingSchema = accessibleSchema(fullSchema, {
          readable: new Set(['order_item', 'worker', 'checkpoint']),
          writable: new Set(),
          fields: new Map([['order_item', { read: new Set(['id', 'reference', 'worker_id']), write: new Set() }]]),
        });
        const ceilingRows = await runIncludedView(adapter, ceilingSchema, {
          include: {
            client_id: ['name'],
            worker_id: ['name'],
            lines: { from: 'billing_line', by: 'order_item_id', show: ['sku'] },
          },
          optionalReads,
        });
        assert.equal(ceilingRows.length, 1);
        assert.equal(ceilingRows[0]!.reference, 'ORD-101');
        assert.equal(ceilingRows[0]!.client_id, null);
        assert.deepEqual(ceilingRows[0]!.worker_id, { name: 'Jordan Lee' });
        assert.deepEqual(ceilingRows[0]!.lines, []);
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('devPeople prefers populated rows in role-readable tables', () => {
  it('picks a contact whose parent account has records in the role readable tables over an earlier empty contact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-dev-people-'));
    const dbPath = join(dir, 'test.db');
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE staff (id INTEGER PRIMARY KEY, name TEXT, email TEXT);
        CREATE TABLE client (id INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE client_contact (
          id INTEGER PRIMARY KEY,
          client_id INTEGER NOT NULL REFERENCES client(id),
          name TEXT,
          email TEXT
        );
        CREATE TABLE shipment (
          id INTEGER PRIMARY KEY,
          client_id INTEGER NOT NULL REFERENCES client(id),
          reference TEXT
        );
        CREATE TABLE invoice (
          id INTEGER PRIMARY KEY,
          client_id INTEGER NOT NULL REFERENCES client(id),
          total REAL
        );
        INSERT INTO staff VALUES (1, 'Ops Lead', 'ops@example.com');
        INSERT INTO client VALUES (1, 'Empty Co'), (2, 'Partial Co'), (3, 'Active Co');
        INSERT INTO client_contact VALUES
          (1, 1, 'Empty Contact', 'empty@example.com'),
          (2, 2, 'Partial Contact', 'partial@example.com'),
          (3, 3, 'Active Contact', 'active@example.com');
        INSERT INTO shipment VALUES (1, 2, 'S-200'), (2, 2, 'S-201'), (3, 3, 'S-300');
        INSERT INTO invoice VALUES (1, 3, 150.00);
      `);
      db.close();

      const adapter = new SqliteAdapter(dbPath);
      try {
        const schema = await adapter.introspect();
        const registry = {
          list: () => [{ id: 'main', name: 'main' }],
          open: async () => ({ schema, adapter }),
        } as unknown as Registry;
        const loaded = {
          app: {
            connection: 'main',
            auth: {
              me: { from: 'staff', column: 'email' },
              roles: {
                customer: { read: ['client_contact', 'shipment', 'invoice'] },
              },
            },
          },
        } as unknown as LoadedApp;

        const people = await devPeople(loaded, ['customer'], registry);
        assert.deepEqual(people.get('customer'), {
          email: 'active@example.com',
          name: 'Active Contact',
          from: 'client_contact',
        });
      } finally {
        await adapter.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
