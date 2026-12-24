/**
 * `mistri check` names what a role meets only when it signs in. Each
 * case is a mistake a Keystone App was built with and found at runtime: a
 * rollup over the bureau score some roles may not read cost them the queue's
 * presentation; a record name over it read "(row)"; a page naming a column one role may not
 * read opened on the default anatomy for that role; a command granted to a
 * role that cannot read its footprint lost its buttons; a write grant whose
 * columns cannot make a row offered a New that always failed; a resource with
 * no `access` granted nothing while the refusal blamed the role; and a public
 * form whose command answered no reference failed every submission.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appDestinationWarnings,
  appFormDefaultReveals,
  appRoleFormDefaultProblems,
  appRoleReach,
  appRoleWarnings,
  sectionReads,
} from '../packages/mistri/src/server/app/appRoleChecks.js';
import { accessibleSchema } from '../packages/mistri/src/server/app/appAccess.js';
import { publicFormProblems } from '../packages/mistri/src/server/forms/savedFormChecks.js';
import { defineCommand, defineCommands, type BusinessCommandRegistry } from '../packages/mistri/src/server/commands/businessCommands.js';
import { literal, shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { orderAppPages, parseAppPages, resolveAppAccess } from '../packages/mistri/src/shared/app.js';
import { parsePagesConfig } from '../packages/engine/src/shared/pageConfig.js';
import type { ColumnMeta, DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { PageSection } from '../packages/engine/src/shared/pageModel.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { parseTestApp } from './support/commandCatalog.js';

const column = (name: string, type = 'TEXT', more: Partial<ColumnMeta> = {}): ColumnMeta => ({
  name,
  type,
  nullable: true,
  primaryKey: false,
  ...more,
});
const id = column('id', 'INTEGER', { primaryKey: true, nullable: false, identity: 'by-default' });
const schema = {
  label: 'lender',
  dialect: 'sqlite',
  readAt: '2026-09-26T00:00:00Z',
  tables: [
    { id: 'application', name: 'application', schema: 'main', columns: [id, column('reference'), column('status')] },
    {
      id: 'file',
      name: 'file',
      schema: 'main',
      columns: [
        id,
        column('application_id', 'INTEGER', { references: { table: 'application', column: 'id' } }),
        column('score', 'INTEGER'),
        column('bureau'),
      ],
    },
    { id: 'dealer', name: 'dealer', schema: 'main', columns: [id, column('name'), column('intake_address')] },
    {
      id: 'vehicle',
      name: 'vehicle',
      schema: 'main',
      columns: [
        id,
        column('stock_number', 'TEXT', { nullable: false }),
        column('price', 'INTEGER'),
        column('featured', 'INTEGER', { nullable: false, default: '0' }),
        // A vehicle listed under another (a trim under its model), for a picker drawn as that hierarchy.
        column('parent_id', 'INTEGER', { references: { table: 'vehicle', column: 'id' } }),
      ],
    },
    {
      id: 'saved',
      name: 'saved',
      schema: 'main',
      columns: [id, column('vehicle_id', 'INTEGER', { references: { table: 'vehicle', column: 'id' } })],
    },
  ],
  foreignKeys: [
    { name: 'file_application', from: { table: 'file', columns: ['application_id'] }, to: { table: 'application', columns: ['id'] } },
    { name: 'saved_vehicle', from: { table: 'saved', columns: ['vehicle_id'] }, to: { table: 'vehicle', columns: ['id'] } },
  ],
} as DatabaseSchema;

const WITHOUT_BUREAU = ['id', 'application_id'];
function lender(
  options: {
    admin?: Record<string, unknown>;
    resources?: Record<string, unknown>;
    pages?: unknown[];
    roles?: Record<string, unknown>;
    views?: Record<string, unknown>;
    public?: Record<string, unknown>;
  } = {},
) {
  const app = parseTestApp(
    {
      id: 'lender',
      name: 'Lender',
      sources: { main: { connection: 'db', default: true } },
      resources: {
        application: { access: 'write', rollups: { best_score: { fn: 'max', from: 'file', column: 'score' } } },
        file: { access: 'write', recordLabel: 'File {score}' },
        dealer: {},
        vehicle: { access: 'write' },
        saved: { access: 'write' },
        ...options.resources,
      },
      auth: {
        roles: {
          underwriter: { read: true },
          admin: options.admin ?? { read: true, fields: { file: { read: WITHOUT_BUREAU } } },
          funder: { read: true, fields: { file: { read: WITHOUT_BUREAU } } },
          ...options.roles,
        },
        ...(options.public ? { public: options.public } : {}),
      },
      views: { applications: { kind: 'list', from: 'application' }, ...options.views },
      home: 'applications',
      nav: ['applications'],
    },
    'lender fixture',
  );
  const pages = parsePagesConfig({ pages: options.pages ?? [] }, 'pages');
  return { app, path: '/apps/lender/app.ts', pages, sources: {} } as unknown as LoadedApp;
}

describe('a rollup, a record name or a page a role cannot read', () => {
  test('a record name over a column some roles cannot read is refused, the roles and the column named once', () => {
    const { problems } = appRoleReach(lender(), schema);
    assert.deepEqual(problems, [
      'app.ts: resources "file", recordLabel [role-cannot-read]: roles "admin" and "funder" cannot read "file.score", ' +
        'so its records have no name there and read "(row)". Add "score" to fields.file.read in each role\'s grant, or name the record by columns every role reads.',
    ]);
  });

  test('a list showing a rollup over a column a role cannot read is said: dropped, or drawn without its presentation', () => {
    const shows = (view: Record<string, unknown>) =>
      appRoleReach(
        lender({
          roles: { funder: { read: true } },
          resources: { file: { access: 'write' } },
          views: { best: { kind: 'list', from: 'application', ...view } },
        }),
        schema,
      ).warnings;
    assert.deepEqual(shows({ show: ['reference', 'best_score'] }), [
      'app.ts: view "best" [role-cannot-read]: it names the rollup "application.best_score", ' +
        'which reads "file.score", which role "admin" cannot read, so the view is not served to that role. Add "score" to roles.admin.fields.file.read, or leave it out of the view.',
    ]);
    assert.match(
      shows({ presentation: { kind: 'queue', primary: 'reference', properties: ['best_score'] } }).join('\n'),
      /view "best" \[role-cannot-read\]: its presentation names the rollup "application\.best_score", [\s\S]*so the view is drawn as a plain grid for that role\./,
    );
    // A rollup nothing shows is nobody's loss.
    assert.deepEqual(shows({ show: ['reference'] }), []);
  });

  test('a role only the API or a job principal holds is told nothing, unless a person signs in with it too', () => {
    const named = (reach: { problems: string[] }) => reach.problems.join('\n');
    // A job principal's role: no one opens a list or a page under it.
    assert.match(named(appRoleReach(lender(), schema, new Set(['funder']))), /role "admin" cannot read "file\.score"/);
    assert.doesNotMatch(named(appRoleReach(lender(), schema, new Set(['funder']))), /funder/);
    // The API's role, the same; and a home rule naming it makes it a person's again.
    const api = (loaded: LoadedApp, home?: unknown) =>
      ({ ...loaded, app: { ...loaded.app, api: { roles: ['funder'] }, ...(home ? { home } : {}) } }) as unknown as LoadedApp;
    assert.doesNotMatch(named(appRoleReach(api(lender()), schema)), /funder/);
    assert.match(
      named(appRoleReach(api(lender(), [{ view: 'applications', roles: ['funder'] }, { view: 'applications' }]), schema)),
      /roles "admin" and "funder"/,
    );
  });

  test('one role is told by its own grant; a role that reads every column is told nothing', () => {
    const one = appRoleReach(lender({ roles: { funder: { read: true } } }), schema).problems;
    assert.match(one[0], /role "admin" cannot read "file\.score"[\s\S]*Add "score" to roles\.admin\.fields\.file\.read/);
    assert.deepEqual(appRoleReach(lender({ admin: { read: true }, roles: { funder: { read: true } } }), schema), {
      problems: [],
      warnings: [],
    });
  });

  test('a page naming a column a role cannot read is a warning that the page leaves that section out, naming the section and the column', () => {
    const { warnings } = appRoleReach(
      lender({
        admin: { read: true, fields: { dealer: { read: ['id', 'name'] } } },
        roles: { funder: { read: true } },
        pages: [
          {
            id: 'dealer',
            label: 'Dealer',
            base: 'dealer',
            sections: [
              { kind: 'header', facts: ['name'] },
              { kind: 'fields', title: 'Dealership', show: ['name', 'intake_address'] },
            ],
          },
        ],
      }),
      schema,
    );
    assert.deepEqual(warnings, [
      'app.ts: page "Dealer" [role-cannot-read]: its section "Dealership" names "dealer.intake_address", which role "admin" cannot read, ' +
        'so the page leaves it out for that role. Add "intake_address" to roles.admin.fields.dealer.read, or leave it out of the page.',
    ]);
  });

  test("a header fact a role cannot read is named as the header's", () => {
    const { warnings } = appRoleReach(
      lender({
        roles: { funder: { read: true } },
        resources: { file: { access: 'write' } },
        pages: [{ id: 'file', label: 'File', base: 'file', sections: [{ kind: 'header', facts: ['application_id', 'bureau'] }] }],
      }),
      schema,
    );
    assert.match(warnings.join('\n'), /page "File" \[role-cannot-read\]: its header names "file\.bureau", which role "admin" cannot read/);
  });
  test('a related list a role reads but cannot add to keeps the section, without its New, and is not a warning', () => {
    const files = { kind: 'list', title: 'Files', from: 'file', whose: 'application_id', show: ['application_id'], create: 'Add file' };
    const { warnings } = appRoleReach(
      // Admin and funder read files (not the bureau) and write none of them.
      lender({
        pages: [
          {
            id: 'application',
            label: 'Application',
            base: 'application',
            sections: [{ kind: 'fields', title: 'Summary', show: ['reference'] }, files],
          },
          // A headline's earlier figure is the same: a role that cannot read it sees the figure alone.
          {
            id: 'file',
            label: 'File',
            base: 'file',
            sections: [{ kind: 'headline', show: ['application_id'], was: 'score' }],
          },
        ],
      }),
      schema,
    );
    assert.deepEqual(warnings, []);
  });

  test("a headline's second figure on a derived column a role's grant leaves out is said; on a base column it is not", () => {
    const withScore = { read: true, fields: { file: { read: ['id', 'application_id', 'score'] } } };
    const headline = (subfigure: string) =>
      appRoleReach(
        lender({
          admin: withScore,
          roles: { funder: withScore, auditor: { read: true, fields: { file: { read: ['id', 'application_id', 'score', 'doubled'] } } } },
          resources: { file: { access: 'write', computed: { doubled: { type: 'number', value: 'score * 2' } } } },
          pages: [
            { id: 'file', label: 'File', base: 'file', sections: [{ kind: 'headline', show: ['score'], subfigure, subtitle: 'bureau' }] },
          ],
        }),
        schema,
      ).warnings;
    // Admin and funder read the score it is made of, and not the doubled score: forgotten more often than meant.
    assert.deepEqual(headline('doubled'), [
      'app.ts: page "File" [role-cannot-read]: its headline\'s second figure names "file.doubled", which roles "admin" and "funder" cannot read, ' +
        'so the headline goes without it for them. Add "doubled" to fields.file.read in each role\'s grant, or leave it out of the headline.',
    ]);
    // The bureau beside it, a base column the same roles do not read, is a grant meant as it is.
    assert.deepEqual(headline('score'), []);
  });

  test("a headline's second figure the public grant leaves out is said for the signed-out visitor", () => {
    const every = { read: true, fields: { file: { read: ['id', 'application_id', 'score', 'bureau', 'doubled'] } } };
    const visited = (read: string[]) =>
      appRoleReach(
        lender({
          admin: every,
          roles: { funder: every },
          public: { read: ['file'], fields: { file: { read } } },
          resources: { file: { access: 'write', computed: { doubled: { type: 'number', value: 'score * 2' } } } },
          pages: [{ id: 'file', label: 'File', base: 'file', sections: [{ kind: 'headline', show: ['score'], subfigure: 'doubled' }] }],
        }),
        schema,
      ).warnings;
    assert.deepEqual(visited(['id', 'application_id', 'score']), [
      'app.ts: page "File" [role-cannot-read]: its headline\'s second figure names "file.doubled", which the public grant cannot read, ' +
        'so the headline goes without it for a signed-out visitor. Add "doubled" to auth.public.fields.file.read, or leave it out of the headline.',
    ]);
    assert.deepEqual(visited(['id', 'application_id', 'score', 'doubled']), []);
  });
});

describe('grants that do less than they say', () => {
  const save = defineCommand({
    targets: 'none',
    source: 'main',
    target: 'saved',
    read: ['vehicle'],
    input: {},
    output: shape({}),
    async handle() {
      return {};
    },
  });
  const registry = { save } as unknown as BusinessCommandRegistry;

  test('a command granted to a role that cannot read its footprint is said, naming the table', () => {
    const loaded = lender({ roles: { customer: { read: ['saved'], commands: ['save'] } } });
    const said = appRoleWarnings(loaded, schema, registry).filter((line) => line.includes('[command-unreadable]'));
    assert.deepEqual(said, [
      'app.ts: role "customer" [command-unreadable]: it is granted command "save", which reads "vehicle"; the role does not read it, ' +
        "so the command's actions and form are never offered to it. Add it to roles.customer.read, or take the command from the role.",
    ]);
    const reads = lender({ roles: { customer: { read: ['saved', 'vehicle'], commands: ['save'] } } });
    assert.deepEqual(
      appRoleWarnings(reads, schema, registry).filter((line) => line.includes('[command-unreadable]')),
      [],
    );
  });

  test('a write grant whose columns cannot make a row offers no New, and is said where the App asks for one', () => {
    const manager = {
      read: true,
      write: ['vehicle'],
      fields: { vehicle: { read: ['id', 'stock_number', 'price', 'featured'], write: ['price', 'featured'] } },
    };
    const withForm = lender({ roles: { manager }, resources: { vehicle: { access: 'write', form: { show: ['price', 'featured'] } } } });
    assert.deepEqual(
      appRoleWarnings(withForm, schema).filter((line) => line.includes('[new-cannot-form]')),
      [
        'app.ts: role "manager" [new-cannot-form]: it writes "vehicle" but not "stock_number", which a new row needs, so it can edit vehicle rows and New is never offered to it. ' +
          'Add it to roles.manager.fields.vehicle.write, make the rows with a command, or say the role edits and never creates them (roles.manager.create).',
      ],
    );
    // Edit-only on purpose: nothing asks for a New, so nothing is said.
    assert.deepEqual(
      appRoleWarnings(lender({ roles: { manager } }), schema).filter((line) => line.includes('[new-cannot-form]')),
      [],
    );
    // Or said by the role: it edits vehicles and never makes one.
    const editsOnly = lender({
      roles: { manager: { ...manager, create: false as const } },
      resources: { vehicle: { access: 'write', form: { show: ['price', 'featured'] } } },
    });
    assert.deepEqual(
      appRoleWarnings(editsOnly, schema).filter((line) => line.includes('[new-cannot-form]')),
      [],
    );
    assert.equal(
      accessibleSchema(schema, resolveAppAccess(editsOnly.app, schema, ['manager'])).tables.find((table) => table.id === 'vehicle')!
        .insertable,
      false,
    );
    // And the catalog that role is served says so: its rows can be edited, never made.
    const served = accessibleSchema(schema, resolveAppAccess(withForm.app, schema, ['manager']));
    assert.equal(served.tables.find((table) => table.id === 'vehicle')!.insertable, false);
    const whole = accessibleSchema(schema, resolveAppAccess(withForm.app, schema, ['manager', 'underwriter']));
    assert.equal(whole.tables.find((table) => table.id === 'application')!.insertable, undefined);
  });

  /* customer: a borrower edits their profile, whose applicant_id points at a
     table the App never declares; only a write that sets it is refused. */
  test('a written column that references a table the role cannot read is said, and the rest of the row is not', () => {
    const said = (roles: Record<string, unknown>) =>
      appRoleWarnings(lender({ roles }), schema).filter((line) => line.includes('[write-unreadable-parent]'));
    assert.deepEqual(said({ clerk: { read: ['saved'], write: ['saved'] } }), [
      'app.ts: role "clerk" [write-unreadable-parent]: it writes "saved".vehicle_id, which references "vehicle", and the role does not read it: ' +
        'a write that sets it is refused, while the rest of the row edits. Let the role read "vehicle", or leave the column out of roles.clerk.fields.saved.write.',
    ]);
    assert.deepEqual(said({ clerk: { read: ['saved', 'vehicle'], write: ['saved'] } }), []);
    assert.deepEqual(
      said({ clerk: { read: ['saved'], write: ['saved'], fields: { saved: { read: ['id', 'vehicle_id'], write: ['id'] } } } }),
      [],
    );
  });

  /* A field report: one role's fields.write left out a column the New form defaults, and that role was served
     no form at all, its description and help with it, while check passed. Served without the default, and said. */
  test('a New form default on a column a role makes rows without writing is refused, naming the role', () => {
    const manager = {
      read: true,
      write: ['vehicle'],
      fields: { vehicle: { read: ['id', 'stock_number', 'price', 'featured'], write: ['stock_number', 'price'] } },
    };
    const form = { show: ['stock_number', 'price'], defaults: { featured: 1, price: 0 } };
    const loaded = lender({ roles: { manager, clerk: manager }, resources: { vehicle: { access: 'write', form } } });
    assert.deepEqual(appRoleFormDefaultProblems(loaded, schema), [
      'app.ts: resources "vehicle", form [form-default-unwritable]: its defaults name "featured", which roles "manager" and "clerk" ' +
        'make rows with and do not write, so they are served the form without that default and the database fills it. ' +
        "Add it to fields.vehicle.write in each role's grant, or take the default out of the form.",
    ]);
    // A role that edits and never makes vehicles is never served the New form: nothing to say.
    const editsOnly = lender({
      roles: { manager: { ...manager, create: false as const } },
      resources: { vehicle: { access: 'write', form } },
    });
    assert.deepEqual(appRoleFormDefaultProblems(editsOnly, schema), []);
    // Nor for a role whose grant writes every column.
    assert.deepEqual(appRoleFormDefaultProblems(lender({ resources: { vehicle: { access: 'write', form } } }), schema), []);
  });

  /* The server fills a default from the referenced record whoever saves, so a role that reads where it lands and not
     where it comes from is told a value its grant hides. */
  test('a New form default taken from a column a role does not read, into one it does, is said', () => {
    const priced = {
      ...schema,
      tables: schema.tables.map((table) =>
        table.id === 'saved' ? { ...table, columns: [...table.columns, column('price', 'INTEGER'), column('list', 'REAL')] } : table,
      ),
    } as DatabaseSchema;
    const role = (saved: string[], vehicle: string[], more: Record<string, unknown> = {}) => ({
      read: ['saved', 'vehicle', 'application'],
      write: ['saved'],
      fields: {
        saved: { read: ['id', 'vehicle_id', ...saved], write: ['vehicle_id', ...saved] },
        vehicle: { read: ['id', 'stock_number', ...vehicle] },
      },
      ...more,
    });
    const said = (roles: Record<string, unknown>, defaults: Record<string, unknown> = { price: { from: 'vehicle_id.price' } }) =>
      appFormDefaultReveals(
        lender({
          roles,
          resources: {
            vehicle: { access: 'write', computed: { doubled: { type: 'number', value: 'price * 2' } } },
            saved: { access: 'write', form: { show: ['vehicle_id'], defaults } },
          },
        }),
        priced,
      );
    assert.deepEqual(said({ clerk: role(['price'], []) }), [
      'app.ts: resources "saved", form [form-default-reveals]: its default "price" is taken from "vehicle_id.price", and role "clerk" reads ' +
        '"saved".price and not "vehicle".price, so adding a row tells it the value. Leave "price" out of roles.clerk.fields.saved.read, ' +
        'or let it read "price" too (roles.clerk.fields.vehicle.read).',
    ]);
    const both = said({ clerk: role(['price'], []), temp: role(['price'], []), manager: role(['price'], ['price']) });
    assert.equal(both.length, 1);
    assert.match(both[0], /roles "clerk" and "temp" read "saved"\.price/);
    // A computed column is read where all it reads is.
    const worked = { list: { from: 'vehicle_id.doubled' } };
    assert.match(
      said({ clerk: role(['list'], []) }, worked)[0],
      /not "vehicle"\.doubled, .* read every column "doubled" is worked out of too/,
    );
    assert.deepEqual(said({ clerk: role(['list'], ['price']) }, worked), []);
    // Nothing is told to a role that is not shown where it lands, that adds no rows, or that reads both.
    assert.deepEqual(said({ clerk: role([], []) }), []);
    assert.deepEqual(said({ clerk: role(['price'], [], { create: false }) }), []);
    assert.deepEqual(said({ clerk: role(['price'], ['price']) }), []);
    // A table the role does not read is refused as the reference, and tells nothing.
    assert.deepEqual(
      said({
        clerk: {
          ...role(['price'], []),
          read: ['saved', 'application'],
          fields: { saved: { read: ['id', 'vehicle_id', 'price'] } },
        },
      }),
      [],
    );
  });

  test('a role writing a resource that is only read is told the resource is why', () => {
    assert.throws(
      () => lender({ admin: { read: true, write: ['dealer'] } }),
      /"write" names "dealer", and resources "dealer" is not written \(it has no access 'write'\) \[outside-ceiling\][\s\S]*resources\.dealer\.access: 'write' \(a command's target needs it too\)/,
    );
  });
});

describe('a public form answers a reference', () => {
  const form = {
    kind: 'form',
    label: 'Ask',
    public: true,
    done: { title: 'Sent' },
    command: { id: 'ask', version: 1, input: { note: { label: 'Note', type: 'text' } } },
    steps: [{ id: 'one', label: 'One', fields: ['note'] }],
  };
  const app = parseTestApp(
    {
      id: 'ask',
      name: 'Ask',
      sources: { main: { connection: 'db', default: true } },
      resources: { saved: { access: 'write' } },
      auth: { roles: { user: { read: true } } },
      views: { saved: { kind: 'list', from: 'saved' }, ask: form },
      home: 'saved',
      nav: ['saved'],
    },
    'public form fixture',
  );
  const command = (output: ReturnType<typeof shape>) =>
    defineCommands({
      ask: defineCommand({
        targets: 'none',
        source: 'main',
        target: 'saved',
        public: true,
        input: { note: { label: 'Note', type: 'text' } },
        output,
        async handle() {
          return {};
        },
      }),
    });

  test('an output without a reference is refused at load, not on every submission', () => {
    assert.match(
      publicFormProblems(app, command(shape({ message: literal('Sent.') })), schema) ?? '',
      /Form "ask": Command "ask" answers a public form \[public-form-reference\], and its output has no reference: every submission would be refused after it ran\./,
    );
    assert.equal(publicFormProblems(app, command(shape({ reference: text(), message: literal('Sent.') })), schema), undefined);
    assert.equal(publicFormProblems(app, command(shape({ reference: text() })), schema), undefined);
  });
});

describe('a public form picks only from what auth.public opens', () => {
  const vehicle = { type: 'reference', from: 'vehicle', by: 'id', labelColumn: 'stock_number', label: 'Vehicle' } as const;
  const app = (publicGrant?: object) =>
    parseTestApp(
      {
        id: 'ask',
        name: 'Ask',
        sources: { main: { connection: 'db', default: true } },
        resources: { saved: { access: 'write' }, vehicle: {} },
        auth: { roles: { user: { read: true } }, ...(publicGrant ? { public: publicGrant } : {}) },
        views: {
          saved: { kind: 'list', from: 'saved' },
          ask: {
            kind: 'form',
            label: 'Ask',
            public: true,
            done: { title: 'Sent' },
            command: { id: 'ask', version: 1, input: { vehicle } },
            steps: [{ id: 'one', label: 'One', fields: ['vehicle'] }],
          },
        },
        home: 'saved',
        nav: ['saved'],
      },
      'public picker fixture',
    );
  const registry = defineCommands({
    ask: defineCommand({
      targets: 'none',
      source: 'main',
      target: 'saved',
      public: true,
      read: ['vehicle'],
      input: { vehicle },
      output: shape({ reference: text() }),
      async handle() {
        return { reference: 'A-1' };
      },
    }),
  });

  test('a resource the public does not read, or a label column it may not, is refused by name; one it reads is served', () => {
    assert.match(
      publicFormProblems(app(), registry, schema) ?? '',
      /Form "ask": Command "ask" input "vehicle" \[public-form-picker\] is a picker over "vehicle" on a public form, and "auth.public" does not open "vehicle"/,
    );
    assert.match(
      publicFormProblems(app({ read: ['saved'] }), registry, schema) ?? '',
      /\[public-form-picker\][^\n]*does not open "vehicle"/,
    );
    assert.match(
      publicFormProblems(app({ read: ['vehicle'], fields: { vehicle: { read: ['id', 'price'] } } }), registry, schema) ?? '',
      /\[public-form-picker\][^\n]*a visitor may not read its column "stock_number"/,
    );
    assert.equal(publicFormProblems(app({ read: ['vehicle'] }), registry, schema), undefined);
    // The key stays readable however the fields narrow it, as a public read keeps it.
    assert.equal(
      publicFormProblems(app({ read: ['vehicle'], fields: { vehicle: { read: ['stock_number'] } } }), registry, schema),
      undefined,
    );
  });

  test("a tree picker's visitor reads each row's parent too, so the public must open that column as well", () => {
    const trees = defineCommands({
      ask: defineCommand({
        targets: 'none',
        source: 'main',
        target: 'saved',
        public: true,
        read: ['vehicle'],
        input: { vehicle: { ...vehicle, tree: 'parent_id' } },
        output: shape({ reference: text() }),
        async handle() {
          return { reference: 'A-1' };
        },
      }),
    });
    assert.match(
      publicFormProblems(app({ read: ['vehicle'], fields: { vehicle: { read: ['id', 'stock_number'] } } }), trees, schema) ?? '',
      /\[public-form-picker\][^\n]*a visitor may not read its column "parent_id"/,
    );
    assert.equal(
      publicFormProblems(app({ read: ['vehicle'], fields: { vehicle: { read: ['stock_number', 'parent_id'] } } }), trees, schema),
      undefined,
    );
  });

  test("a public page's public command offers rows by the same read, and is refused by name the same way", () => {
    const choice = { type: 'choice', from: 'vehicle', labelColumn: 'stock_number', label: 'Vehicle' } as const;
    const paged = (publicGrant: object) =>
      parseTestApp(
        {
          id: 'ask',
          name: 'Ask',
          sources: { main: { connection: 'db', default: true } },
          resources: { saved: { access: 'write' }, vehicle: {} },
          auth: { roles: { user: { read: true } }, public: publicGrant },
          views: {
            saved: { kind: 'list', from: 'saved' },
            lobby: {
              kind: 'page',
              label: 'Lobby',
              component: { id: 'page-lobby', module: './pages/lobby.page.tsx', kind: 'page' },
              reads: ['saved'],
              commands: ['ask'],
              public: true,
            },
          },
          home: [{ view: 'lobby', signedOut: true }, { view: 'saved' }],
          nav: ['saved'],
        },
        'public page picker fixture',
        { ask: { public: true, input: { vehicle: choice } } },
      );
    const commands = defineCommands({
      ask: defineCommand({
        targets: 'none',
        source: 'main',
        target: 'saved',
        public: true,
        read: ['vehicle'],
        input: { vehicle: choice },
        output: shape({ reference: text() }),
        async handle() {
          return { reference: 'A-1' };
        },
      }),
    });
    assert.match(
      publicFormProblems(paged({ read: ['saved'] }), commands, schema) ?? '',
      /Page "lobby": Command "ask" input "vehicle" \[public-form-picker\] offers the rows over "vehicle" on a public page, and "auth.public" does not open "vehicle"/,
    );
    assert.match(
      publicFormProblems(paged({ read: ['saved', 'vehicle'], fields: { vehicle: { read: ['id', 'price'] } } }), commands, schema) ?? '',
      /Page "lobby": [^\n]*a visitor may not read its column "stock_number"/,
    );
    assert.equal(publicFormProblems(paged({ read: ['saved', 'vehicle'] }), commands, schema), undefined);
  });
});

describe('every page section kind is judged for a role', () => {
  /* The switch once ended in `default: return []`, so a kind it did not know named nothing a role could not read. */
  test('a section kind the check does not know is refused, not passed', () => {
    const unknown = { kind: 'gallery', from: 'file', path: 'application_id' } as unknown as PageSection;
    assert.throws(() => sectionReads(schema, 'application', unknown), /Unknown page section kind: "gallery"/);
  });

  test('the kinds that read nothing of their own name nothing', () => {
    for (const kind of ['note', 'history', 'flows', 'diagram'])
      assert.deepEqual(sectionReads(schema, 'application', { kind } as unknown as PageSection), [], kind);
  });

  test('a related list names what it reads, on the table it reads it from', () => {
    const list = { kind: 'list', from: 'file', path: 'application_id', columns: ['score'] } as unknown as PageSection;
    assert.deepEqual(sectionReads(schema, 'application', list), [
      { from: 'file', path: 'application_id' },
      { from: 'file', path: 'score' },
    ]);
  });
});

/* A field report: a customer's dashboard banner opened a form for a command only staff were granted. Every surface
   that opens a room by its key draws its action only for a reader served that room, so the banner was simply not
   there for a customer; the check says so once, naming the roles and why (appDestinationWarnings). */
describe('an action some role sees and cannot follow', () => {
  const raw = {
    id: 'lender',
    name: 'Lender',
    sources: { main: { connection: 'db', default: true } },
    resources: { vehicle: { access: 'write' }, saved: { access: 'write' } },
    auth: {
      roles: {
        customer: { read: ['vehicle', 'saved'] },
        clerk: { read: true, commands: ['save'] },
        admin: { read: true, commands: ['save'] },
      },
    },
    views: {
      start: {
        kind: 'dashboard',
        label: 'Start',
        roles: ['customer', 'clerk'],
        sections: [
          {
            kind: 'banner',
            title: 'Found one?',
            text: 'Keep it for later.',
            action: { label: 'Save a car', to: 'save-car' },
          },
        ],
      },
      garage: {
        kind: 'list',
        from: 'saved',
        roles: ['customer'],
        empty: { title: 'Nothing saved', action: { label: 'Browse stock', to: 'stock' } },
      },
      stock: { kind: 'list', from: 'vehicle', roles: ['clerk', 'admin'] },
      'save-car': {
        kind: 'form',
        label: 'Save a car',
        command: { id: 'save', version: 1, input: { note: { label: 'Note', type: 'text' } } },
      },
    },
    home: 'start',
    nav: ['start', 'garage', 'stock'],
    pages: { vehicle: { base: 'vehicle', sections: [{ kind: 'note', text: 'Like it?', action: { label: 'Save it', to: 'save-car' } }] } },
  };
  const loadedOf = (app: Record<string, unknown>) => {
    const parsed = parseTestApp(app, 'lender fixture');
    const pages = orderAppPages(parsed, parseAppPages(app, 'lender fixture'), 'lender fixture');
    return { app: parsed, path: '/apps/lender/app.ts', pages, sources: {} } as unknown as LoadedApp;
  };

  test('names the roles, the action and why, whichever surface the action is on', () => {
    assert.deepEqual(appDestinationWarnings(loadedOf(raw), schema), [
      'app.ts: views "start", section 1, note action "Save a car" [destination-unreachable]: it opens "save-car", which role "customer" cannot open: ' +
        'it is not granted command "save". The action is not drawn for that role; open "save-car" to it, or point the action at a room it opens.',
      'app.ts: views "garage", empty action "Browse stock" [destination-unreachable]: it opens "stock", which role "customer" cannot open: ' +
        'its "roles" leave it out. The action is not drawn for that role; open "stock" to it, or point the action at a room it opens.',
      'app.ts: pages "vehicle", section 1, note action "Save it" [destination-unreachable]: it opens "save-car", which role "customer" cannot open: ' +
        'it is not granted command "save". The action is not drawn for that role; open "save-car" to it, or point the action at a room it opens.',
    ]);
  });

  // A tab's own empty opens a room as the list's does, and was not looked at.
  test("a tab's empty action is judged as the list's", () => {
    const { empty: _listEmpty, ...garage } = raw.views.garage;
    const views = {
      ...raw.views,
      garage: { ...garage, tabs: [{ label: 'All', empty: { title: 'Nothing saved', action: { label: 'Look around', to: 'stock' } } }] },
    };
    const said = appDestinationWarnings(loadedOf({ ...raw, views, pages: {} }), schema);
    assert.ok(
      said.some((line) => line.startsWith('app.ts: views "garage", tab 1, empty action "Look around" [destination-unreachable]')),
      said.join('\n'),
    );
  });

  test('says nothing where every role that sees the action can follow it', () => {
    const roles = {
      customer: { read: ['vehicle', 'saved'], commands: ['save'] },
      clerk: { read: true, commands: ['save'] },
      admin: { read: true, commands: ['save'] },
    };
    const views = { ...raw.views, stock: { ...raw.views.stock, roles: ['customer', 'clerk', 'admin'] } };
    assert.deepEqual(appDestinationWarnings(loadedOf({ ...raw, auth: { roles }, views }), schema), []);
    // A table the role does not read is said as that.
    const unread = { ...roles, customer: { read: ['saved'], commands: ['save'] } };
    assert.deepEqual(appDestinationWarnings(loadedOf({ ...raw, auth: { roles: unread }, views, pages: {} }), schema), [
      'app.ts: views "garage", empty action "Browse stock" [destination-unreachable]: it opens "stock", which role "customer" cannot open: ' +
        'it does not read "vehicle". The action is not drawn for that role; open "stock" to it, or point the action at a room it opens.',
    ]);
  });
});
