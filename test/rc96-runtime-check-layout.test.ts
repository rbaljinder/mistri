/**
 * Regression tests for runtime, check, and layout fixes:
 * - #5: `rowPolicyFileInputProblems` refuses `field.files` / `field.signature` on row-policy Apps at check time.
 * - #1 + check gap: `pageManifestsOf` treats `open: { page }` destinations as placed (no false `[page-unlinked]`),
 *   and `appRoleReach` warns when a home dashboard or free-form page is refused to a declared role.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { field } from '../packages/mistri/src/server/commands/commandFields.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { rowPolicyFileInputProblems } from '../packages/mistri/src/server/build/checkCommands.js';
import { pageManifestsOf } from '../packages/mistri/src/server/app/componentLint.js';
import { appRoleReach } from '../packages/mistri/src/server/app/appRoleChecks.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { catalogOf } from './support/commandCatalog.js';

const SCHEMA: DatabaseSchema = {
  label: 'freight',
  dialect: 'sqlite',
  readAt: '',
  tables: [
    {
      id: 'shipment',
      name: 'shipment',
      schema: '',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'reference', type: 'TEXT', nullable: false, primaryKey: false },
        { name: 'status', type: 'TEXT', nullable: false, primaryKey: false },
      ],
    },
    {
      id: 'client',
      name: 'client',
      schema: '',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
      ],
    },
  ],
  foreignKeys: [],
};

describe('rowPolicyFileInputProblems (#5)', () => {
  const commands = defineCommands({
    deliver: defineCommand({
      source: 'main',
      target: 'shipment',
      read: ['shipment'],
      write: ['shipment', 'file'],
      input: {
        photos: field.files('file', { max: 3 }),
        signed: field.signature('file'),
      },
      async handle() {},
    }),
  });

  test('refuses field.files and field.signature on a row-policy App', () => {
    const app = parseAppConfig(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        auth: {
          providers: ['email'],
          rows: 'policy',
          roles: { driver: { read: ['shipment'], commands: ['deliver'] } },
        },
        resources: { shipment: { access: 'write' } },
        views: { shipments: { kind: 'list', from: 'shipment' } },
        home: 'shipments',
        nav: ['shipments'],
      },
      'app.ts',
    );
    const problems = rowPolicyFileInputProblems(app, commands);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /\[row-policy-command-files\]/);
    assert.match(problems[0], /field\.files \("photos"\)/);
    assert.match(problems[1], /field\.signature \("signed"\)/);
  });

  test('allows field.files on a non-row-policy App and on a tenant App', () => {
    const plain = parseAppConfig(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        auth: {
          providers: ['email'],
          roles: { driver: { read: ['shipment'], commands: ['deliver'] } },
        },
        resources: { shipment: { access: 'write' } },
        views: { shipments: { kind: 'list', from: 'shipment' } },
        home: 'shipments',
        nav: ['shipments'],
      },
      'app.ts',
    );
    assert.deepEqual(rowPolicyFileInputProblems(plain, commands), []);

    const tenant = parseAppConfig(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        auth: {
          providers: ['email'],
          rows: 'tenant',
          roles: { driver: { read: ['shipment'], commands: ['deliver'] } },
        },
        resources: { shipment: { access: 'write', owner: 'tenant' } },
        views: { shipments: { kind: 'list', from: 'shipment' } },
        home: 'shipments',
        nav: ['shipments'],
      },
      'app.ts',
    );
    assert.deepEqual(rowPolicyFileInputProblems(tenant, commands), []);
  });
});

describe('open: { page } placement and dashboard/page role reach (#1)', () => {
  const statusComponent = { id: 'page-shipment-status', module: './pages/shipment-status.page.tsx', kind: 'page' as const };

  test('pageManifestsOf marks a canonical record page targeted by open: { page } as placed', () => {
    const app = parseAppConfig(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        resources: { shipment: {} },
        views: {
          shipments: { kind: 'list', from: 'shipment', open: { page: 'shipment-status', param: 'id' } },
          'shipment-status': {
            kind: 'page',
            label: 'Shipment status',
            component: statusComponent,
            reads: ['shipment'],
            commands: [],
          },
        },
        home: 'shipments',
        nav: ['shipments'],
      },
      'app.ts',
    );
    const manifests = pageManifestsOf(app);
    const entry = manifests.get('page-shipment-status');
    assert.ok(entry, 'expected manifest for page-shipment-status');
    assert.equal(entry.unplaced, undefined, 'open: { page } destination should not be marked unplaced');
  });

  test('appRoleReach warns when a home dashboard or free-form page is refused to a declared role', () => {
    const commandCatalog = catalogOf({ dispatch: { target: 'shipment' } });
    const raw = parseAppConfig(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        auth: {
          providers: ['email'],
          roles: {
            admin: { read: true, commands: ['dispatch'] },
            driver: { read: ['shipment'] },
          },
        },
        resources: {
          shipment: {},
          client: {},
        },
        views: {
          overview: {
            kind: 'dashboard',
            label: 'Overview',
            sections: [
              { kind: 'metric', title: 'Shipments', from: 'shipment' },
              { kind: 'metric', title: 'Clients', from: 'client' },
            ],
          },
          shipments: { kind: 'list', from: 'shipment', open: { page: 'shipment-status' } },
          'shipment-status': {
            kind: 'page',
            label: 'Shipment status',
            component: statusComponent,
            reads: ['shipment'],
            commands: ['dispatch'],
          },
        },
        home: 'overview',
        nav: ['overview', 'shipments'],
      },
      'app.ts',
      { commands: commandCatalog },
    );
    const loaded = {
      app: raw,
      path: 'app.ts',
      dir: '.',
      pages: [],
      sources: {},
    } as unknown as LoadedApp;
    const { warnings } = appRoleReach(loaded, SCHEMA);
    assert.ok(
      warnings.some((w) => w.includes('home dashboard "overview"') && w.includes('"client"') && w.includes('role "driver"')),
      `expected home dashboard warning for driver, got:\n${warnings.join('\n')}`,
    );
    // Ungranted page.commands simply omit their CommandButton at runtime and do NOT refuse the page (N2).
    assert.equal(
      warnings.some((w) => w.includes('page "shipment-status"') && w.includes('command "dispatch"') && w.includes('refused')),
      false,
      `should not emit false page refusal warning for ungranted command, got:\n${warnings.join('\n')}`,
    );

    // Gating both to admin eliminates the warnings cleanly.
    const gated = parseAppConfig(
      {
        id: 'freight',
        name: 'Freight',
        sources: { main: { connection: 'main', default: true } },
        auth: {
          providers: ['email'],
          roles: {
            admin: { read: true, commands: ['dispatch'] },
            driver: { read: ['shipment'] },
          },
        },
        resources: {
          shipment: {},
          client: {},
        },
        views: {
          overview: {
            kind: 'dashboard',
            label: 'Overview',
            roles: ['admin'],
            sections: [
              { kind: 'metric', title: 'Shipments', from: 'shipment' },
              { kind: 'metric', title: 'Clients', from: 'client' },
            ],
          },
          shipments: { kind: 'list', from: 'shipment', open: { page: 'shipment-status' } },
          'shipment-status': {
            kind: 'page',
            label: 'Shipment status',
            roles: ['admin'],
            component: statusComponent,
            reads: ['shipment'],
            commands: ['dispatch'],
          },
        },
        home: [{ view: 'overview', roles: ['admin'] }, { view: 'shipments' }],
        nav: ['overview', 'shipments'],
      },
      'app.ts',
      { commands: commandCatalog },
    );
    const gatedResult = appRoleReach({ ...loaded, app: gated } as unknown as LoadedApp, SCHEMA);
    assert.deepEqual(gatedResult.warnings, []);
  });
});
