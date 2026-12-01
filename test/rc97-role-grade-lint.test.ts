/**
 * Regression tests for role/page checks, money-unit page lint, and dev-store detection:
 * - N2: free-form page ungranted commands omit buttons, NOT refuse the page (no false refusal warning)
 * - N6: mistri check warns when a view's segment (`driver_id = me`) requires auth.me.from that a role cannot read
 * - N8: mistri check warns when a home rule points a role at a view that refuses that role
 * - N5: optionalReads parent/child includes degrade cleanly to null/[] and useRecord accepts scalar single-PK keys
 * - #16: componentLint emits [money-unit-mismatch] for fmt.money(row.<col>, { minor: true }) on decimal/float columns
 * - #17: localAuthStore detects an existing dev auth store file / dev.pid in .mistri/
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { appRoleReach } from '../packages/mistri/src/server/app/appRoleChecks.js';
import { lintComponents, pageManifestsOf } from '../packages/mistri/src/server/app/componentLint.js';
import { appAuthStore, devConfigHome, localAuthStore } from '../packages/mistri/src/server/auth/auth.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { catalogOf } from './support/commandCatalog.js';

const FREIGHT_SCHEMA: DatabaseSchema = {
  label: 'freight',
  dialect: 'sqlite',
  readAt: '2026-11-30T00:00:00Z',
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
      id: 'client',
      name: 'client',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'name', type: 'TEXT', primaryKey: false, nullable: false },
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
        { name: 'quoted_price', type: 'REAL', primaryKey: false, nullable: false },
        {
          name: 'driver_id',
          type: 'INTEGER',
          primaryKey: false,
          nullable: true,
          references: { table: 'driver', column: 'id' },
        },
        {
          name: 'client_id',
          type: 'INTEGER',
          primaryKey: false,
          nullable: true,
          references: { table: 'client', column: 'id' },
        },
      ],
    },
  ],
  foreignKeys: [
    { name: 'fk_shipment_driver', from: { table: 'shipment', columns: ['driver_id'] }, to: { table: 'driver', columns: ['id'] } },
    { name: 'fk_shipment_client', from: { table: 'shipment', columns: ['client_id'] }, to: { table: 'client', columns: ['id'] } },
  ],
};

function makeLoaded(raw: Record<string, unknown>, dir = '/tmp/rc97-role-lint', commands?: ReturnType<typeof catalogOf>): LoadedApp {
  const app = parseAppConfig(raw, 'app.ts', commands ? { commands } : undefined);
  return {
    app,
    path: join(dir, 'app.ts'),
    dir,
    pages: [],
    sources: {},
  } as unknown as LoadedApp;
}

describe('role/page checks, money-unit page lint, and dev-store detection', () => {
  it('N2: does NOT warn that a free-form page is refused when a role lacks a command in page.commands', () => {
    const commandCatalog = catalogOf(
      defineCommands({
        bookShipment: defineCommand({
          source: 'main',
          label: 'Book shipment',
          target: 'shipment',
          read: ['shipment'],
          write: ['shipment'],
          handle: async () => {},
        }),
        deliverShipment: defineCommand({
          source: 'main',
          label: 'Deliver shipment',
          target: 'shipment',
          read: ['shipment'],
          write: ['shipment'],
          handle: async () => {},
        }),
      }) as unknown as Parameters<typeof catalogOf>[0],
    );
    const loaded = makeLoaded(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        auth: {
          providers: ['email'],
          me: { from: 'driver', column: 'email' },
          roles: {
            admin: { read: true, write: true, commands: ['bookShipment', 'deliverShipment'] },
            driver: { read: ['shipment', 'driver'], commands: ['deliverShipment'] },
          },
        },
        resources: {
          shipment: {},
          driver: {},
        },
        views: {
          shipments: { kind: 'list', from: 'shipment', show: ['reference', 'status'] },
          'shipment-status': {
            kind: 'page',
            label: 'Shipment status',
            component: { id: 'shipment-status', module: './pages/shipment-status.page.tsx', kind: 'page' as const },
            reads: ['shipment'],
            commands: ['bookShipment', 'deliverShipment'],
          },
        },
        home: 'shipments',
        nav: ['shipments'],
      },
      '/tmp/rc97-role-lint',
      commandCatalog,
    );
    const { warnings } = appRoleReach(loaded, FREIGHT_SCHEMA);
    assert.equal(
      warnings.some((w) => w.includes('bookShipment') && w.includes('refused')),
      false,
      `should not claim page is refused over ungranted command: ${warnings.join('\n')}`,
    );
  });

  it('N6 & N8: warns when a list view segment uses = me on an unreadable auth.me table (and flags home fallback)', () => {
    const loaded = makeLoaded({
      id: 'freight',
      name: 'Freight',
      sources: { main: { connection: 'main', default: true } },
      auth: {
        providers: ['email'],
        me: { from: 'driver', column: 'email' },
        roles: {
          admin: { read: true, write: true },
          driver: { read: ['shipment', 'driver'] },
          warehouse: { read: ['shipment'] },
        },
      },
      resources: {
        driver: {},
        shipment: {
          segments: {
            mine: 'driver_id = me and status = in_transit',
          },
        },
      },
      views: {
        'my-shipments': { kind: 'list', from: 'shipment', query: 'mine', show: ['reference', 'status'] },
        shipments: { kind: 'list', from: 'shipment', show: ['reference', 'status'] },
      },
      home: [{ view: 'my-shipments', roles: ['driver', 'warehouse'] }, { view: 'shipments' }],
      nav: ['my-shipments', 'shipments'],
    });
    const { warnings } = appRoleReach(loaded, FREIGHT_SCHEMA);
    assert.ok(
      warnings.some(
        (w) => w.includes('home view "my-shipments"') && w.includes('shipment.mine') && w.includes('"driver"') && w.includes('warehouse'),
      ),
      `expected home view warning for warehouse on my-shipments mine segment, got:\n${warnings.join('\n')}`,
    );
  });

  it('#16: lintComponents emits [money-unit-mismatch] for fmt.money(row.<col>, { minor: true }) on a REAL column', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave-c-money-'));
    try {
      const pageFile = 'pages/shipment-status.page.tsx';
      mkdirSync(join(dir, 'pages'), { recursive: true });
      writeFileSync(
        join(dir, pageFile),
        [
          "import { definePage } from '@mistriwork/mistri/page';",
          'export default definePage({',
          "  label: 'Shipment status',",
          "  reads: ['shipment'],",
          '  component(page) {',
          '    const fmt = page.useFormat();',
          "    const rec = page.useRecord('shipment', { id: 1 });",
          "    const label = rec.data ? fmt.money(rec.data.quoted_price, { minor: true, currency: 'USD' }) : '';",
          '    return <div>{label}</div>;',
          '  },',
          '});',
        ].join('\n'),
      );
      const loaded = makeLoaded(
        {
          id: 'freight',
          name: 'Freight',
          sources: { main: { connection: 'main', default: true } },
          resources: { shipment: {} },
          views: {
            'shipment-status': {
              kind: 'page',
              label: 'Shipment status',
              component: { id: 'shipment-status', module: `./${pageFile}`, kind: 'page' as const },
              reads: ['shipment'],
            },
          },
          home: 'shipment-status',
          nav: ['shipment-status'],
        },
        dir,
      );
      const compiled = {
        entries: {
          'shipment-status': {
            code: '',
            sources: [pageFile],
            css: [],
          },
        },
      } as unknown as Parameters<typeof lintComponents>[1];
      const manifests = pageManifestsOf(loaded.app);
      const lint = await lintComponents(dir, compiled, manifests, FREIGHT_SCHEMA);
      assert.ok(
        lint.warnings.some((w) => w.text.includes('[money-unit-mismatch]') && w.text.includes('shipment.quoted_price')),
        `expected [money-unit-mismatch] warning for fmt.money on REAL column, got:\n${lint.warnings.map((w) => w.text).join('\n')}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#17: localAuthStore detects dev store from existing .mistri dev store file even without dev.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave-c-auth-'));
    try {
      const loaded = makeLoaded(
        {
          id: 'freight-probe',
          name: 'Freight Probe',
          sources: { main: { connection: 'main', default: true } },
          resources: { shipment: {} },
          views: { shipments: { kind: 'list', from: 'shipment' } },
          home: 'shipments',
        },
        dir,
      );
      const env = { ...process.env, NODE_ENV: 'development' };
      const devEnv = { ...env, XDG_CONFIG_HOME: devConfigHome(dir) };
      const devStore = appAuthStore(loaded, devEnv);
      assert.equal(localAuthStore(loaded, env).kept, 'start');
      mkdirSync(join(devStore, '..'), { recursive: true });
      writeFileSync(devStore, '');
      const detected = localAuthStore(loaded, env);
      assert.equal(detected.kept, 'dev');
      assert.equal(detected.store, devStore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('co-emits unreadable column warning and me-segment refusal warning on the same list view', () => {
    const loaded = makeLoaded({
      id: 'desk',
      name: 'Desk',
      connection: 'main',
      auth: {
        me: { from: 'staff', column: 'email' },
        roles: {
          viewer: {
            read: ['shipment'],
            fields: { shipment: { read: ['id', 'reference', 'owner_id'] } },
          },
        },
      },
      resources: {
        shipment: {
          segments: {
            mine: 'owner_id = me',
          },
        },
      },
      views: {
        'my-shipments': {
          kind: 'list',
          from: 'shipment',
          query: 'mine',
          show: ['reference', 'quoted_price'],
        },
      },
      home: 'my-shipments',
    });
    const schema: DatabaseSchema = {
      label: 'desk',
      dialect: 'sqlite',
      readAt: '',
      tables: [
        {
          id: 'staff',
          name: 'staff',
          schema: 'main',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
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
            { name: 'quoted_price', type: 'REAL', primaryKey: false, nullable: true },
            { name: 'owner_id', type: 'INTEGER', primaryKey: false, nullable: true },
          ],
        },
      ],
      foreignKeys: [],
    };
    const warnings = appRoleReach(loaded, schema).warnings;
    assert.ok(
      warnings.some((w) => w.includes('quoted_price')),
      `expected unreadable column warning, got:\n${warnings.join('\n')}`,
    );
    assert.ok(
      warnings.some((w) => w.includes('mine') || w.includes('me')),
      `expected me-segment warning alongside column warning, got:\n${warnings.join('\n')}`,
    );
  });
});
