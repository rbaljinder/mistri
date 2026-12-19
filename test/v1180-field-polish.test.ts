/**
 * v1.18.0 field polish tests (Epics 1.1, 1.3, 1.4, 1.5):
 * - 1.1: Role-safe `mine` tabs & unreadable list filters degrade cleanly without breaking shared list views
 * - 1.3: Declarative top-level `"search"` configuration in `mistri.json` loads search packs without custom server code
 * - 1.4: `mistri seed` state-machine weighting puts trouble/exit states (`void`, `cancelled`, bad/warn tones) in `exits` (~10%) instead of `path` (~35%)
 * - 1.5: Sandbox-to-live import writes (`insert`, `update`, `delete`) are recorded in `__mistri_history_change` in the same transaction
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Registry, loadConfig } from '@mistriwork/engine/server/connections.js';
import type { DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { parseMachine } from '../packages/mistri/src/shared/appMachine.js';
import { fieldAccessibleApp } from '../packages/mistri/src/server/app/appFieldProjection.js';
import { appRoleReach } from '../packages/mistri/src/server/app/appRoleChecks.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { parseSearchConfiguration, plugConfiguredSearch } from '../packages/mistri/src/server/app/searchConfig.js';
import { searchProviderOf } from '../packages/mistri/src/server/app/searchProvider.js';
import { CONFIG_SECTIONS } from '../packages/mistri/src/server/serviceConnections.js';
import { lifeOfMachine } from '../packages/mistri/src/server/cli/appTargets.js';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory.js';
import { RECORD_HISTORY_TABLES } from '../packages/mistri/src/adapters/history/recordHistory.js';
import {
  provisionSqliteTenantSandboxes,
  sandboxRows,
  sqliteSandboxSession,
} from '../packages/mistri/src/server/tenant/tenantSandboxStore.js';
import { copyTenant, planImport } from '../packages/mistri/src/server/tenant/tenantCloneEngine.js';
import { tenantClonePlan } from '../packages/mistri/src/server/tenant/tenantClonePlan.js';
import type { TenantOwnershipSnapshot } from '../packages/mistri/src/server/tenant/tenantOwnership.js';

const FREIGHT_SCHEMA: DatabaseSchema = {
  label: 'freight',
  dialect: 'sqlite',
  readAt: '2026-12-19T00:00:00Z',
  tables: [
    {
      id: 'driver',
      name: 'driver',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'name', type: 'TEXT', primaryKey: false, nullable: false },
        { name: 'email', type: 'TEXT', primaryKey: false, nullable: false },
      ],
    },
    {
      id: 'shipment',
      name: 'shipment',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'reference', type: 'TEXT', primaryKey: false, nullable: false },
        { name: 'status', type: 'TEXT', primaryKey: false, nullable: false },
        { name: 'secret_margin', type: 'INTEGER', primaryKey: false, nullable: true },
        {
          name: 'driver_id',
          type: 'INTEGER',
          primaryKey: false,
          nullable: true,
          references: { table: 'driver', column: 'id' },
        },
      ],
    },
  ],
  foreignKeys: [
    { name: 'fk_shipment_driver', from: { table: 'shipment', columns: ['driver_id'] }, to: { table: 'driver', columns: ['id'] } },
  ],
};

describe('v1.18.0 field polish (Epics 1.1, 1.3, 1.4, 1.5)', () => {
  it('1.1: omits unreadable `mine` tabs & filters for roles lacking auth.me.from without flagging the whole view as refused', () => {
    const app = parseAppConfig(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        auth: {
          providers: ['email'],
          me: { from: 'driver', column: 'email' },
          roles: {
            admin: { read: true, write: true },
            driver: { read: ['shipment', 'driver'] },
            warehouse: { read: ['shipment'], fields: { shipment: { read: ['id', 'reference', 'status', 'driver_id'] } } },
          },
        },
        resources: {
          driver: {},
          shipment: {
            segments: {
              open: 'status = open',
              mine: 'driver_id = me',
            },
          },
        },
        views: {
          shipments: {
            kind: 'list',
            from: 'shipment',
            show: ['reference', 'status'],
            filters: ['status', 'secret_margin'],
            tabs: ['open', 'mine'],
          },
        },
        home: 'shipments',
        nav: ['shipments'],
      },
      'app.ts',
    );

    // Warehouse schema: cannot read driver (FK stripped) and cannot read secret_margin.
    const warehouseSchema: DatabaseSchema = {
      label: 'freight',
      dialect: 'sqlite',
      readAt: '2026-12-19T00:00:00Z',
      tables: [
        {
          id: 'shipment',
          name: 'shipment',
          schema: 'main',
          isView: false,
          segments: { open: 'status = open', mine: 'driver_id = me' },
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
            { name: 'reference', type: 'TEXT', primaryKey: false, nullable: false },
            { name: 'status', type: 'TEXT', primaryKey: false, nullable: false },
            { name: 'driver_id', type: 'INTEGER', primaryKey: false, nullable: true },
          ],
        },
      ],
      foreignKeys: [],
    };

    const projected = fieldAccessibleApp(app, warehouseSchema);
    const listView = projected.views.shipments;
    assert.ok('table' in listView && !('command' in listView));
    assert.deepEqual(
      listView.tabs?.map((t) => t.segment),
      ['open'],
      'mine tab should be cleanly omitted when role cannot read auth.me.from',
    );
    assert.deepEqual(listView.filters, ['status'], 'unreadable filter column should be stripped cleanly');
    assert.equal(projected.resources?.shipment?.segments?.mine, undefined, 'unusable me segment omitted from projected resource');
    assert.ok(projected.resources?.shipment?.segments?.open, 'readable segment preserved');

    const loaded = { app, path: '/tmp/freight/app.ts', dir: '/tmp/freight', pages: [], sources: {} } as unknown as LoadedApp;
    const { warnings } = appRoleReach(loaded, FREIGHT_SCHEMA);
    assert.equal(
      warnings.some((w) => w.includes('shipments') && w.includes('not served')),
      false,
      `optional mine tab must not warn that shipments view is refused: ${warnings.join('\n')}`,
    );
  });

  it('1.3: parses top-level `"search"` config in mistri.json and plugs @mistriwork/search-sqlite automatically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-search-cfg-'));
    try {
      const cfgPath = join(dir, 'mistri.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          connections: [{ name: 'main', url: `sqlite:${join(dir, 'app.db')}` }],
          search: {
            fts: { provider: 'sqlite', file: ':memory:', collectionPrefix: 'acme' },
          },
        }),
      );
      const loaded = await loadConfig(cfgPath, CONFIG_SECTIONS);
      assert.ok(loaded?.search);
      assert.equal(loaded.search.length, 1);
      assert.equal(loaded.search[0]?.provider, 'sqlite');
      assert.equal(loaded.search[0]?.name, 'fts');

      const registry = new Registry();
      await plugConfiguredSearch(registry, loaded.search);
      const provider = searchProviderOf(registry);
      assert.ok(provider, 'sqlite search provider should be plugged into registry');
      const idx = provider.index('fts');
      assert.ok(idx, 'index("fts") should resolve');
      assert.equal(idx.collectionPrefix, 'acme');
      await idx.ensureCollection('acme_app_items', ['title']);
      await idx.upsert('acme_app_items', { id: '1', title: 'Hydraulic Valve' });
      const hits = await idx.search('acme_app_items', 'Hydraulic', ['title'], 10);
      assert.deepEqual(hits, ['1']);
      await registry.closeServices();

      // Reject invalid provider names
      assert.throws(
        () => parseSearchConfiguration({ bad: { provider: 'elastic', url: 'https://x' } }, 'mistri.json: search', cfgPath),
        /unknown "provider"/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1.4: lifeOfMachine routes trouble/exit final states (void, bad/warn tone) into exits instead of the forward path', () => {
    const invoiceMachine = parseMachine(
      {
        column: 'status',
        states: {
          draft: { on: { send: 'sent', void: 'void' } },
          sent: { on: { pay: 'paid', markOverdue: 'overdue', void: 'void' } },
          overdue: { on: { void: 'void', pay: 'paid' } },
          paid: { final: true },
          void: { final: true },
        },
      },
      'invoice',
      () => false,
    );
    const table: TableMeta = {
      id: 'invoice',
      name: 'invoice',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'status', type: 'TEXT', primaryKey: false, nullable: false },
      ],
    };
    const life = lifeOfMachine(table, invoiceMachine);
    assert.equal(life.path[life.path.length - 1], 'paid', `forward path should end at paid, got ${life.path.join(' -> ')}`);
    assert.ok(life.exits.includes('void'), `void should be in exits, got ${life.exits.join(', ')}`);
    assert.equal(life.path.includes('void'), false, 'void must not be on forward path');

    // Case 2: only final state is trouble ("returned" with tone: bad)
    const orderMachine = parseMachine(
      {
        column: 'status',
        states: {
          placed: { on: { ship: 'shipped' } },
          shipped: { on: { deliver: 'delivered' } },
          delivered: { on: { returnOrder: 'returned' } },
          returned: { final: true },
        },
      },
      'order',
      () => false,
    );
    const orderLife = lifeOfMachine(table, orderMachine, { returned: 'bad' });
    assert.equal(orderLife.path[orderLife.path.length - 1], 'delivered', 'forward path should stop at delivered');
    assert.ok(orderLife.exits.includes('returned'), 'returned should move into exits');
  });

  it('1.5: records sandbox-to-live import inserts, updates, and deletes in record history inside the same transaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-sbx-hist-'));
    const dbPath = join(dir, 'app.db');
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE config_item (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          name TEXT NOT NULL,
          rate INTEGER NOT NULL
        );
      `);
      db.close();
      db = undefined;
      provisionSqliteRecordHistory(dbPath);
      provisionSqliteTenantSandboxes(dbPath);
      db = new DatabaseSync(dbPath);

      db.prepare(`INSERT INTO config_item (id, tenant_id, name, rate) VALUES (?, ?, ?, ?)`).run('item-1', 'live-t', 'Standard', 100);
      db.prepare(`INSERT INTO config_item (id, tenant_id, name, rate) VALUES (?, ?, ?, ?)`).run('item-2', 'live-t', 'Legacy', 50);

      const app = parseAppConfig(
        {
          id: 'billing',
          name: 'Billing',
          sources: { main: { connection: 'main', default: true } },
          auth: {
            providers: ['email'],
            rows: 'tenant',
            roles: { owner: { read: true, write: true } },
          },
          resources: {
            config_item: { owner: 'tenant', clone: 'config' },
          },
          views: {
            items: { kind: 'list', from: 'config_item', show: ['name', 'rate'] },
          },
          home: 'items',
          nav: ['items'],
        },
        'app.ts',
      );
      const ownership: TenantOwnershipSnapshot = {
        schema: {
          label: 'main',
          dialect: 'sqlite',
          readAt: '2026-12-19T00:00:00Z',
          tables: [
            {
              id: 'config_item',
              name: 'config_item',
              schema: 'main',
              isView: false,
              columns: [
                { name: 'id', type: 'TEXT', primaryKey: true, nullable: false },
                { name: 'tenant_id', type: 'TEXT', primaryKey: false, nullable: false },
                { name: 'name', type: 'TEXT', primaryKey: false, nullable: false },
                { name: 'rate', type: 'INTEGER', primaryKey: false, nullable: false },
              ],
            },
          ],
          foreignKeys: [],
        },
        resources: { config_item: 'config_item' },
        ownership: { config_item: { kind: 'tenant', column: 'tenant_id' } },
      } as unknown as TenantOwnershipSnapshot;

      const plan = tenantClonePlan(app, ownership)!;
      const session = sqliteSandboxSession(db);
      const sandboxes = sandboxRows(session, 'billing');

      await copyTenant(session, plan, sandboxes, { sourceTenantId: 'live-t', tenantId: 'sbx-t', samples: false });

      // Mutate sandbox: update item-1's clone, delete item-2's clone, insert a brand new config item.
      const sbxRows = db.prepare(`SELECT id, name FROM config_item WHERE tenant_id = 'sbx-t' ORDER BY name`).all() as Array<{
        id: string;
        name: string;
      }>;
      const legacyId = sbxRows.find((r) => r.name === 'Legacy')!.id;
      const stdId = sbxRows.find((r) => r.name === 'Standard')!.id;
      db.prepare(`UPDATE config_item SET rate = 125 WHERE id = ?`).run(stdId);
      db.prepare(`DELETE FROM config_item WHERE id = ?`).run(legacyId);
      db.prepare(`INSERT INTO config_item (id, tenant_id, name, rate) VALUES (?, ?, ?, ?)`).run('sbx-new', 'sbx-t', 'Pro', 250);

      const planned = await planImport(
        session,
        plan,
        sandboxes,
        { tenantId: 'live-t', sandboxTenantId: 'sbx-t' },
        { actor: 'acct-owner-1', actorName: 'Ada Owner', via: 'app', action: 'Sandbox import' },
      );
      assert.equal(planned.summary.inserted, 1);
      assert.equal(planned.summary.updated, 1);
      assert.equal(planned.summary.deleted, 1);
      await planned.apply();

      const historyRows = db
        .prepare(
          `SELECT resource, kind, changes_json, actor, actor_name, via, action, write_id FROM "${RECORD_HISTORY_TABLES.change}" ORDER BY id`,
        )
        .all() as Array<{
        resource: string;
        kind: string;
        changes_json: string;
        actor: string;
        actor_name: string;
        via: string;
        action: string;
        write_id: string;
      }>;
      assert.equal(historyRows.length, 3, 'expected 3 history rows (insert, update, delete)');
      assert.deepEqual(
        historyRows.map((r) => r.kind),
        ['insert', 'update', 'delete'],
      );
      assert.equal(new Set(historyRows.map((r) => r.write_id)).size, 1, 'all changes share one write_id');
      for (const row of historyRows) {
        assert.equal(row.resource, 'config_item');
        assert.equal(row.actor, 'acct-owner-1');
        assert.equal(row.actor_name, 'Ada Owner');
        assert.equal(row.via, 'app');
        assert.equal(row.action, 'Sandbox import');
      }
      const updateChanges = JSON.parse(historyRows[1]!.changes_json) as Array<{ c: string; b: unknown; a: unknown }>;
      assert.deepEqual(updateChanges, [{ c: 'rate', b: '100', a: '125' }]);
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1.2: @mistriwork/agent-ui/stream-bridge, ./diff-parser, and ./streaming-markdown tree-shake to < 15 KB with zero React or CSS', async () => {
    const { build } = await import('vite');
    const dir = mkdtempSync(join(tmpdir(), 'mistri-agent-ui-diet-'));
    try {
      const entry = join(dir, 'entry.ts');
      writeFileSync(
        entry,
        [
          `import { streamStateToThreadMessage, streamStateToDiffFiles } from '${join(process.cwd(), 'packages/agent-ui/src/streamBridge.ts')}';`,
          `import { parseUnifiedDiff } from '${join(process.cwd(), 'packages/agent-ui/src/diffParser.ts')}';`,
          `import { parseStreamingMarkdownSegments } from '${join(process.cwd(), 'packages/agent-ui/src/streamingMarkdown.ts')}';`,
          `export { streamStateToThreadMessage, streamStateToDiffFiles, parseUnifiedDiff, parseStreamingMarkdownSegments };`,
        ].join('\n'),
      );
      const result = await build({
        logLevel: 'silent',
        configFile: false,
        build: {
          write: false,
          minify: true,
          lib: { entry, formats: ['es'] },
          rollupOptions: {
            external: (id) => id === 'react' || id.startsWith('react/') || id === 'react-dom' || id.startsWith('@mistriwork/ui'),
          },
        },
      });
      const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => ('output' in r ? r.output : []));
      const cssAssets = outputs.filter((o) => o.type === 'asset' && o.fileName.endsWith('.css'));
      assert.equal(cssAssets.length, 0, `expected zero CSS assets, got ${cssAssets.map((c) => c.fileName).join(', ')}`);
      const jsChunks = outputs.filter((o) => o.type === 'chunk');
      assert.equal(jsChunks.length, 1);
      const chunk = jsChunks[0]!;
      assert.deepEqual(chunk.imports, [], `expected zero external imports (no React / @mistriwork/ui), got ${chunk.imports.join(', ')}`);
      const bytes = Buffer.byteLength(chunk.code, 'utf8');
      assert.ok(bytes < 15_000, `expected < 15,000 raw bytes, got ${bytes}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
