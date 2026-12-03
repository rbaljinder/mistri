/**
 * The schema-typed layer checks what the docs say it checks: a `show`, a
 * card's lines, a label and a related list's `whose` are the table's own
 * columns and label paths, walked hop by hop through the generated
 * `References`; and a helper — `listView()`, `action()`, `related()` —
 * keeps the author's literal names, so the outer `satisfies` judges them
 * name by name. Each `@ts-expect-error` is a mistake
 * that used to compile and fail only at `mistri check`, or not at all.
 *
 * The schema is typed by the real generator, so these also pin what it
 * writes: the hops a path may take, and the table each lands on.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandTypes, typesForSchema } from '../packages/mistri/src/server/typegen.js';
import type { ColumnMeta, DatabaseSchema, ForeignKey } from '../packages/engine/src/shared/schema.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const column = (name: string, type = 'text'): ColumnMeta => ({ name, type, nullable: name !== 'id', primaryKey: name === 'id' });
const table = (id: string, columns: string[]) => ({
  id,
  schema: 'main',
  name: id,
  isView: false,
  columns: columns.map((name) => column(name)),
});
const reference = (from: string, columns: string[], to: string, name = `${from}_${columns.join('_')}_fkey`): ForeignKey => ({
  name,
  from: { table: from, columns },
  to: { table: to, columns: columns.map(() => 'id') },
});

/* A help desk: a person is on a team and has a manager; a team has a lead;
   a ticket has an owner and a team; a reply belongs to a ticket and has an
   author. `audit` points twice at `ticket` over the same column, so that hop
   is only nameable by its constraints, and once through a composite key. */
const SCHEMA: DatabaseSchema = {
  label: 'helpdesk',
  dialect: 'sqlite',
  readAt: '2026-09-22',
  tables: [
    table('team', ['id', 'name', 'lead_id']),
    table('person', ['id', 'name', 'email', 'team_id', 'manager_id']),
    table('ticket', ['id', 'subject', 'status', 'priority', 'owner_id', 'team_id', 'closed_at', 'resolution']),
    table('reply', ['id', 'ticket_id', 'author_id', 'body', 'sent_at']),
    table('audit', ['id', 'ticket_id', 'team_id', 'note']),
  ],
  foreignKeys: [
    reference('team', ['lead_id'], 'person'),
    reference('person', ['team_id'], 'team'),
    reference('person', ['manager_id'], 'person'),
    reference('ticket', ['owner_id'], 'person'),
    reference('ticket', ['team_id'], 'team'),
    reference('reply', ['ticket_id'], 'ticket'),
    reference('reply', ['author_id'], 'person'),
    reference('audit', ['ticket_id'], 'ticket', 'audit_ticket_fkey'),
    reference('audit', ['ticket_id'], 'ticket', 'audit_ticket_again_fkey'),
    reference('audit', ['team_id', 'ticket_id'], 'ticket', 'audit_team_ticket_fkey'),
  ],
};

function compile(source: string, hidden: Record<string, string[]> = {}, files: Record<string, string> = {}, schema = SCHEMA) {
  const dir = mkdtempSync(join(ROOT, 'test', '.dsl-typing-'));
  try {
    writeFileSync(join(dir, 'mistri-schema.d.ts'), typesForSchema(schema, undefined, undefined, hidden));
    writeFileSync(join(dir, 'app.ts'), source);
    for (const [name, contents] of Object.entries(files)) writeFileSync(join(dir, name), contents);
    return spawnSync(
      process.execPath,
      [
        join(ROOT, 'node_modules/typescript/bin/tsc'),
        '--noEmit',
        '--ignoreConfig',
        '--strict',
        '--skipLibCheck',
        '--module',
        'nodenext',
        '--moduleResolution',
        'nodenext',
        '--allowImportingTsExtensions',
        // The page entry re-exports @mistriwork/ui's controls, which a checkout resolves to their TSX source; an
        // installed package answers from its built declarations, and a page file is TSX anyway.
        '--jsx',
        'react-jsx',
        // As an App's own tsconfig says: the generated types reach the commands entry, which a checkout reads as source.
        '--target',
        'es2023',
        '--pretty',
        'false',
        join(dir, 'app.ts'),
      ],
      { cwd: ROOT, encoding: 'utf8', timeout: 120_000 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the generator writes each hop a label path may take, and where it lands', () => {
  const types = typesForSchema(SCHEMA);
  assert.match(types, /^ {2}person: \{ manager_id: "person"; team_id: "team" \};$/m);
  assert.match(types, /^ {2}ticket: \{ owner_id: "person"; team_id: "team" \};$/m);
  assert.match(types, /^ {2}reply: \{ author_id: "person"; ticket_id: "ticket" \};$/m);
  // Two keys over one column are named by their constraints; a composite key by its columns joined with `+`.
  assert.match(
    types,
    /^ {2}audit: \{ audit_ticket_again_fkey: "ticket"; audit_ticket_fkey: "ticket"; "team_id\+ticket_id": "ticket" \};$/m,
  );
  assert.match(types, /^export type App = TypedAppConfig<Tables, References>;$/m);
  assert.match(types, /^export type Feature = TypedFeature<Tables, References>;$/m);
});

test('flag helpers, contributed IDs and generated value types retain the closed declaration contract', () => {
  const result = compile(`
    import { defineApp, defineFeature, flag, experiment, listView } from '@mistriwork/mistri/app';
    import type { AppConfig, FlagCapability, ExperimentDeclaration } from '@mistriwork/mistri/app';
    import type { Flags, FlagName } from './mistri-schema.js';
    import { useFlags } from '@mistriwork/mistri/ui';
    const epoch = experiment({ version: 'v1', unit: 'subject', control: 'a', startsAt: '2026-11-01T00:00:00.000Z',
      endsAt: '2026-11-15T00:00:00.000Z', conversionWindow: '48 hours', deliveryGrace: '24 hours',
      eligibility: { rollout: 100 }, allocation: [{ value: 'a', weight: 50 }, { value: 'b', weight: 50 }], primary: { conversion: 'submitted' } });
    const feature = defineFeature({ id: 'copy', flags: { heroCopy: flag.string('a', { owner: 'discovery', variants: ['a', 'b'], safeValue: 'a' }) },
      experiments: { heroCopy: epoch } });
    const app = defineApp({ name: 'Flags', resources: { ticket: {} }, home: 'tickets',
      views: { tickets: listView('Tickets', 'ticket') }, features: [feature],
      flags: { finder: flag.boolean(false, { owner: 'discovery' }) },
      auth: { roles: { release: { read: false, flags: [{ actions: ['manage'], environments: ['production'], owners: ['discovery'], ids: ['heroCopy', 'finder'] }],
        experiments: [{ actions: ['decide'], environments: ['production'], owners: ['discovery'], ids: ['heroCopy'] }] } } } });
    const name: FlagName<typeof app> = 'heroCopy';
    const values: Flags<typeof app> = { heroCopy: 'b', finder: true };
    const evaluated = useFlags<Flags<typeof app>>();
    const copyValue: 'a' | 'b' = evaluated.get('heroCopy');
    const enabledValue: boolean = evaluated.get('finder');
    // @ts-expect-error component SDK keys come from the composed manifest
    evaluated.get('missing');
    // @ts-expect-error a flag reader keeps the exact value type
    const notANumber: number = evaluated.get('finder');
    // @ts-expect-error unknown flag name
    const wrongName: FlagName<typeof app> = 'missing';
    // @ts-expect-error finite variant values are retained
    const wrongValue: Flags<typeof app>['heroCopy'] = 'c';
    // @ts-expect-error helper options are closed
    flag.string('a', { owner: 'discovery', typo: true });
    // @ts-expect-error boolean kills only return false
    flag.boolean(false, { owner: 'discovery', safeValue: true });
    // @ts-expect-error experiment declarations are closed
    experiment({ ...epoch, runtime: true });
    // @ts-expect-error eligibility cannot force a value
    experiment({ ...epoch, eligibility: { value: 'b' } });
    // @ts-expect-error metrics are closed
    experiment({ ...epoch, primary: { conversion: 'submitted', sql: 'select' } });
    // @ts-expect-error one malformed allocation arm cannot hide behind another valid arm
    experiment({ ...epoch, allocation: [{ value: 'a', weight: 50, typo: true }, { value: 'b', weight: 50 }] });
    // @ts-expect-error one malformed guardrail cannot hide behind another valid guardrail
    experiment({ ...epoch, guardrails: [{ conversion: 'withdrawn', maxIncrease: 0.02, sql: 'select' }, { conversion: 'abandoned', maxIncrease: 0.1 }] });
    const tooManyArms = [${Array.from({ length: 17 }, (_, i) => `{ value: '${i}', weight: 0 }`).join(', ')}] as const;
    const tooManyGuardrails = [${Array.from({ length: 17 }, (_, i) => `{ conversion: 'metric${i}', maxIncrease: 0.1 }`).join(', ')}] as const;
    // @ts-expect-error AN2 supports at most sixteen declared arms
    experiment({ ...epoch, allocation: tooManyArms });
    // @ts-expect-error AN2 supports at most sixteen declared guardrails
    experiment({ ...epoch, guardrails: tooManyGuardrails });
    // @ts-expect-error an experiment must have at least two arms
    experiment({ ...epoch, allocation: [{ value: 'a', weight: 100 }] });
    // @ts-expect-error management capabilities are separate vocabularies
    const cap: FlagCapability = { actions: ['decide'], environments: ['production'], owners: ['discovery'] };
    // @ts-expect-error a declared experiment key must name a flag
    defineApp({ name: 'Bad', home: 'items', views: { items: listView('Items', 'item') }, flags: { heroCopy: feature.flags.heroCopy }, experiments: { missing: epoch } });
    // @ts-expect-error a capability ID must name a contributed flag
    defineApp({ name: 'Bad', home: 'items', views: { items: listView('Items', 'item') }, flags: { heroCopy: feature.flags.heroCopy }, auth: { roles: { release: { read: false, flags: [{ actions: ['view'], environments: ['production'], owners: ['discovery'], ids: ['missing'] }] } } } });
    // @ts-expect-error raw definitions retain value kinds
    const bad: AppConfig['flags'] = { finder: { type: 'boolean', default: 'false', owner: 'discovery' } };
  `);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('appLink checks a type-only target manifest including feature contributions', () => {
  const result = compile(
    `
    import { appLink, defineApp, note, headline, page, dashboard } from '@mistriwork/mistri/app';
    import type targetManifest from './target.ts';
    type Target = typeof targetManifest;
    const home = appLink<Target>({ app: 'lender', kind: 'home' });
    const view = appLink<Target>({ app: 'lender', kind: 'view', view: 'overview' });
    const record = appLink<Target>({ app: 'lender', kind: 'record', resource: 'loan', key: { id: { column: 'id' } } });
    // @ts-expect-error wrong target App
    appLink<Target>({ app: 'leads', kind: 'home' });
    // @ts-expect-error missing view
    appLink<Target>({ app: 'lender', kind: 'view', view: 'missing' });
    // @ts-expect-error missing resource
    appLink<Target>({ app: 'lender', kind: 'record', resource: 'missing', key: { id: '1' } });
    // @ts-expect-error home cannot take a record key
    appLink<Target>({ app: 'lender', kind: 'home', key: { id: '1' } });
    defineApp({ id: 'leads', name: 'Leads', home: 'overview', resources: { application: {} },
      views: { overview: dashboard('Overview', [note('Continue', { action: { label: 'Lender', to: home } })]) },
      pages: { application: page('application', [
        note('Open record', { action: { label: 'Lender', to: record } }),
        headline('id', { links: [{ label: 'Lender', to: record }] }),
      ]) },
    });
  `,
    {},
    {
      'target.ts': `
    export default { id: 'lender', views: { applications: { kind: 'list' } }, resources: { application: {} },
      features: [{ id: 'extra', views: { overview: { kind: 'dashboard' } }, resources: { loan: {} } }] } as const;
  `,
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('show, paths, whose and helper literals are checked against the schema', () => {
  const compiled = compile(
    [
      'import { action, dashboard, fields, header, listView, metric, now, page, queue, related, rows, stream, timeline } from "@mistriwork/mistri/app";',
      'import type { App, Pages, Resources, Tables, Views } from "./mistri-schema.d.ts";',
      'import type { TypedAppConfig } from "@mistriwork/mistri/app";',
      '',
      "// What passes: columns, one- and two-hop paths, a caption, a longer path whose tail is the catalog's.",
      'const views = {',
      '  tickets: listView("Ticket", "ticket", { show: ["subject", "owner_id.name", "owner_id.team_id.name", "owner_id.team_id.lead_id.email"],',
      '    presentation: queue("subject", { lines: ["owner_id.name", "status"] }) }),',
      '  mine: listView("Mine", "ticket", { show: ["subject", "team_id.name"], filters: ["status"] }),',
      '  desk: dashboard("Desk", [rows("Recent", "ticket", { show: ["subject", "owner_id.name"] })]),',
      '} satisfies Views;',
      'const resources = {',
      '  ticket: { labels: { "owner_id.name": "Owner" }, recordLabel: "subject",',
      '    actions: { close: action("Close", { set: { status: "closed" }, reason: "resolution" }), reopen: action("Reopen", { set: { status: "open", closed_at: null } }) } },',
      '  person: { actions: { assign: action("Assign", { set: { name: "x" } }) } },',
      '  reply: { form: { defaults: { body: { from: "ticket_id.subject" }, sent_at: now } } },',
      '} satisfies Resources;',
      'const pages = {',
      '  ticket: page("ticket", [fields(["subject", "owner_id.name"]),',
      '    related("Replies", "reply", "ticket_id", { show: ["sent_at", { column: "author_id.name", label: "From" }] }),',
      '    // A list that only reads offers no Add; one that adds asks for its own columns.',
      '    related("Read only", "reply", "ticket_id", { create: false }),',
      '    related("Answer", "reply", "ticket_id", { create: { label: "Answer", show: ["body"], defaults: { sent_at: "now" } } }),',
      '    related("Their other tickets", "ticket", { same: ["owner_id"] }),',
      '    related("Like this", "ticket", { same: ["team_id"] }),',
      '    timeline("History", [stream("reply", "ticket_id", "sent_at", "body", { author: "author_id.name" })])]),',
      '  team: page("team", [metric("Replies to its tickets", "reply", { whose: "ticket_id.team_id" })]),',
      '  // A header that only names the verb to fill is the default head, told which.',
      '  person: page("person", [header({ primary: "assign" }), fields(["name"])]),',
      '} satisfies Pages;',
      'export default { name: "Helpdesk", resources, views, pages, home: "tickets" } satisfies App;',
      "// Without References, the first segment is still a column and the rest is the catalog's.",
      'export const open = { name: "Open", views: { t: listView("Ticket", "ticket", { show: ["owner_id.anything"] }) }, home: "t" } satisfies TypedAppConfig<Tables>;',
      '',
      '// @ts-expect-error A column the table does not have.',
      'export const typo = { t: listView("Ticket", "ticket", { show: ["statuz"] }) } satisfies Views;',
      '// @ts-expect-error The last name of a two-hop path is judged against the table it lands on.',
      'export const deep = { t: listView("Ticket", "ticket", { show: ["owner_id.team_id.nmae"] }) } satisfies Views;',
      '// @ts-expect-error A column that is not a reference cannot be followed.',
      'export const notHop = { t: listView("Ticket", "ticket", { show: ["subject.name"] }) } satisfies Views;',
      '// @ts-expect-error A queue says one hop at most.',
      'export const twoHopQueue = { t: listView("Ticket", "ticket", { presentation: queue("subject", { lines: ["owner_id.team_id.name"] }) }) } satisfies Views;',
      '// @ts-expect-error listView keeps its literals: a typo inside the helper fails where the view is checked.',
      'export const helperTypo = { t: listView("T", "ticket", { show: ["subjet"] }) } satisfies Views;',
      "// @ts-expect-error listView takes only a list view's keys.",
      'listView("T", "ticket", { shw: ["subject"] });',
      "// @ts-expect-error A dashboard list shows its own table's columns.",
      'export const dashTypo = { d: dashboard("D", [rows("Recent", "ticket", { show: ["subjet"] })]) } satisfies Views;',
      "// @ts-expect-error action() keeps its set's columns: one wrong beside a right one still fails.",
      'export const setTypo = { ticket: { actions: { close: action("Close", { set: { status: "closed", closed_att: null } }) } } } satisfies Resources;',
      '// @ts-expect-error The reason is a column too.',
      'export const reasonTypo = { ticket: { actions: { close: action("Close", { set: { status: "closed" }, reason: "resolutin" }) } } } satisfies Resources;',
      '// @ts-expect-error A label names a column or a label path.',
      'export const labelTypo = { ticket: { labels: { "owner_id.nmae": "Owner" } } } satisfies Resources;',
      "// @ts-expect-error A record page's fields are its base's.",
      'export const fieldsTypo = { t: page("ticket", [fields(["subjet"])]) } satisfies Pages;',
      "// @ts-expect-error A related list shows its own table's columns, through related().",
      'export const relatedShow = { t: page("ticket", [related("Replies", "reply", "ticket_id", { show: ["bdy"] })]) } satisfies Pages;',
      '// @ts-expect-error whose is a reference of the related table.',
      'export const whoseTypo = { t: page("ticket", [related("Replies", "reply", "tickt_id")]) } satisfies Pages;',
      "// @ts-expect-error A related list's New form asks for its own table's columns.",
      'export const createTypo = { t: page("ticket", [related("Replies", "reply", "ticket_id", { create: { label: "Add", show: ["bdy"] } })]) } satisfies Pages;',
      "// @ts-expect-error whose must lead back to the page's record, not to a table it cannot reach.",
      'export const whoseElsewhere = { t: page("team", [related("Replies", "reply", "ticket_id")]) } satisfies Pages;',
      "// @ts-expect-error A timeline stream walks back to the page's own record.",
      'export const streamElsewhere = { t: page("person", [timeline("History", [stream("reply", "ticket_id", "sent_at", "body")])]) } satisfies Pages;',
      "// @ts-expect-error A matched list names its own table's columns.",
      'export const similarTypo = { t: page("ticket", [related("Like this", "ticket", { same: ["tem_id"] })]) } satisfies Pages;',
      '// @ts-expect-error A value from a referenced record names a column of the table its reference lands on.',
      'export const fromTypo = { reply: { form: { defaults: { body: { from: "ticket_id.subjet" } } } } } satisfies Resources;',
      '// @ts-expect-error It takes one hop: a reference, then a column.',
      'export const fromDeep = { reply: { form: { defaults: { body: { from: "ticket_id.owner_id.name" } } } } } satisfies Resources;',
      '// @ts-expect-error A header says something: a status, facts, its primary or its destructive verbs.',
      'export const emptyHeader = { t: page("ticket", [header({})]) } satisfies Pages;',
    ].join('\n'),
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('a typo in show reads as the name and the table it was judged against', () => {
  const compiled = compile(
    [
      'import type { Views } from "./mistri-schema.d.ts";',
      'export const views = { t: { kind: "list", from: "ticket", show: ["subject", "statuz"] } } satisfies Views;',
    ].join('\n'),
  );
  assert.notEqual(compiled.status, 0);
  assert.match(
    compiled.stdout,
    /error TS2820: Type '"statuz"' is not assignable to type 'LabelPath<Tables, References, "ticket">'\. Did you mean '"status"'\?/,
  );
});

/* A column no reader is served stays the App's: its own `hidden` names it on
   the second check as on the first, the access rules may name it, and a
   command's row carries it. Only a place that shows a column refuses it. */
test('hidden columns are typed apart: hidden and access rules take them, nothing that shows a column does', () => {
  const hidden = { ticket: ['resolution'], person: ['email'] };
  const types = typesForSchema(SCHEMA, undefined, undefined, hidden);
  assert.match(types, /^export type Hidden = \{\n {2}person: "email";\n {2}ticket: "resolution";\n\};$/m);
  assert.match(types, /^ {2}ticket: "id" \| "subject" \| "status" \| "priority" \| "owner_id" \| "team_id" \| "closed_at";$/m);
  assert.match(types, /^ {2}ticket: \{ id: string; .*; resolution: string \| null \};$/m);
  assert.match(types, /^export type App = TypedAppConfig<Tables, References, string, Hidden>;$/m);
  assert.match(types, /^export type Feature = TypedFeature<Tables, References, Hidden>;$/m);
  const compiled = compile(
    [
      'import type { App, Resources, Views, Pages } from "./mistri-schema.d.ts";',
      'import { page, fields, listView } from "@mistriwork/mistri/app";',
      'export const resources = {',
      '  ticket: { access: "write", hidden: ["resolution"], fields: { read: ["id", "subject", "resolution"] }, audit: { redact: ["resolution"] } },',
      '  person: { hidden: ["email"] },',
      '} satisfies Resources;',
      'export default { name: "Helpdesk", resources, views: { t: listView("Ticket", "ticket") }, home: "t",',
      '  auth: { roles: { agent: { read: true, fields: { ticket: { read: ["id", "subject", "resolution"] } } } }, me: { from: "person", column: "email" } } } satisfies App;',
      '// @ts-expect-error A hidden column is never shown.',
      'export const shown = { t: listView("Ticket", "ticket", { show: ["resolution"] }) } satisfies Views;',
      '// @ts-expect-error Nor on a record page.',
      'export const onPage = { t: page("ticket", [fields(["subject", "resolution"])]) } satisfies Pages;',
      '// @ts-expect-error Nor sorted by.',
      'export const sorted = { t: listView("Ticket", "ticket", { sort: "resolution desc" }) } satisfies Views;',
      '// @ts-expect-error A column the table does not have is still refused in hidden.',
      'export const typo = { ticket: { hidden: ["resolutoin"] } } satisfies Resources;',
      "// @ts-expect-error A role narrows a table's own columns.",
      'export const grant = { name: "H", auth: { roles: { agent: { read: true, fields: { ticket: { read: ["subjet"] } } } } } } satisfies App;',
    ].join('\n'),
    hidden,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

/* A field report: a bucket's two columns are the server's alone, so an App hides them, and then its file rule could
   not name them (TS2322). `object` and `hash` are read by the server and served to nobody, as `hidden` says. */
test("a file rule's object and hash take a column no reader is served", () => {
  const compiled = compile(
    [
      'import type { Resources } from "./mistri-schema.d.ts";',
      'export const resources = {',
      '  ticket: { hidden: ["resolution", "closed_at"], file: { content: "subject", name: "status", object: "resolution", hash: "closed_at" } },',
      '} satisfies Resources;',
      '// @ts-expect-error A column the table does not have is still refused.',
      'export const typo = { ticket: { file: { content: "subject", name: "status", object: "resolutoin" } } } satisfies Resources;',
      "// @ts-expect-error The file's name is shown, so it is not one of them.",
      'export const named = { ticket: { file: { content: "subject", name: "resolution" } } } satisfies Resources;',
    ].join('\n'),
    { ticket: ['resolution', 'closed_at'] },
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("column names in a list's named orders, a board's sort, a search index and a dashboard's pick-filters are the schema's", () => {
  const compiled = compile(
    [
      'import type { Resources, Views } from "./mistri-schema.d.ts";',
      'import { board, dashboard, listView } from "@mistriwork/mistri/app";',
      'export const views = {',
      '  t: listView("Ticket", "ticket", { sort: [{ label: "Most urgent", sort: "priority desc" }, { label: "Subject", sort: "subject" }] }),',
      '  d: dashboard("Desk", [board("Board", "ticket", "status", { sort: "priority desc" })], { filters: ["team_id"] }),',
      '} satisfies Views;',
      'export const resources = { ticket: { search: { connection: "search", fields: ["subject"] }, address: "subject" } } satisfies Resources;',
      "// @ts-expect-error A named order sorts by its list's columns.",
      'export const named = { t: listView("Ticket", "ticket", { sort: [{ label: "Most urgent", sort: "priorty desc" }, { label: "Subject", sort: "subject" }] }) } satisfies Views;',
      "// @ts-expect-error A board sorts its cards by its table's columns.",
      'export const boardSort = { d: dashboard("Desk", [board("Board", "ticket", "status", { sort: "priorty" })]) } satisfies Views;',
      '// @ts-expect-error A pick-filter is a column of some table.',
      'export const pick = { d: dashboard("Desk", [], { filters: ["tem_id"] }) } satisfies Views;',
      "// @ts-expect-error A search index holds the resource's columns.",
      'export const index = { ticket: { search: { connection: "search", fields: ["subjet"] } } } satisfies Resources;',
      '// @ts-expect-error A natural key is one of its columns.',
      'export const address = { ticket: { address: "subjet" } } satisfies Resources;',
    ].join('\n'),
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('an App split into features typechecks without casts: find, navGroup placement, a computed map, a stylesheet', () => {
  /* Each line here needed a cast in a large tenant App on 0.8.7 (G55). */
  const result = compile(
    `
    import { dashboard, defineApp, defineFeature, fields, find, header, listView, navGroup, page, action } from '@mistriwork/mistri/app';
    import type { App, Feature } from './mistri-schema.js';
    import './widget.css';
    const tickets = defineFeature({ id: 'tickets', resources: { ticket: { actions: { close: action('Close', { set: { status: 'closed' } }) } } },
      views: { tickets: listView('Tickets', 'ticket') },
      pages: { ticket: page('ticket', [header({ status: 'status', primary: 'close' }), fields(['subject'])]) } } satisfies Feature);
    const people = defineFeature({ id: 'people', resources: { person: {} }, views: { people: listView('People', 'person'),
      // Names from two features: the type kept only the names every feature shares, here none.
      finder: dashboard('Find', [find('Find anything', ['ticket', 'person'])]) } } satisfies Feature);
    // A map built from a table list is typed any; it erased every feature's actions, so the header above was refused.
    const tables = ['team', 'reply'] as const;
    const resources = Object.fromEntries([...tables.map((table) => [table, { owner: 'tenant' }])].map(([table, block]) => [table, block]));
    export default defineApp({ name: 'Split', resources, features: [tickets, people], home: 'tickets',
      views: { teams: listView('Teams', 'team') },
      nav: ['tickets', 'people', 'finder', navGroup('admin', 'Admin', ['teams'], { placement: 'footer', icon: 'gear' })],
    } satisfies App);
    defineApp({ name: 'Typed', resources: { team: {} }, features: [tickets, people], home: 'tickets',
      // @ts-expect-error a name no contributor declares is still refused
      views: { teams: listView('Teams', 'team'), lost: dashboard('Lost', [find('Find', ['ticket', 'nothing'])]) } });
    // @ts-expect-error a group's placement is the foot of the sidebar or nothing
    navGroup('admin', 'Admin', ['teams'], { placement: 'header' });
  `,
    {},
    { 'widget.css': '.widget { color: inherit; }' },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

/* The catalog as the App's own types see it: the ticket's segments ride on its table (appSegments.ts). */
const SEGMENTED: DatabaseSchema = {
  ...SCHEMA,
  tables: SCHEMA.tables.map((t) =>
    t.id === 'ticket' ? { ...t, segments: { open: 'status = open', urgent: 'open and priority = high' } } : t,
  ),
};

test('a list tab names a segment, with its own order in `sort`', () => {
  const compiled = compile(
    [
      'import type { Views } from "./mistri-schema.d.ts";',
      'import { listView } from "@mistriwork/mistri/app";',
      'export const views = { t: listView("Tickets", "ticket", { tabs: ["open", { segment: "urgent", sort: "priority desc" }, { label: "All", sort: "priority" }] }) } satisfies Views;',
    ].join('\n'),
    {},
    {},
    SEGMENTED,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('a tab names a state, a group or a yes/no column, stored or computed, as the load reads it', () => {
  /* The ticket's status is a machine's column, with a group; `escalated` is stored yes/no and `breaching` computed. */
  const machined: DatabaseSchema = {
    ...SEGMENTED,
    tables: SEGMENTED.tables.map((t) =>
      t.id === 'ticket'
        ? {
            ...t,
            columns: [
              ...t.columns.map((c) =>
                c.name === 'status'
                  ? {
                      ...c,
                      allowed: ['open', 'won', 'lost'],
                      states: { open: ['open'], final: ['won', 'lost'], groups: { done: ['won', 'lost'] } },
                    }
                  : c,
              ),
              column('escalated', 'boolean'),
            ],
            computed: { breaching: { type: 'boolean', expr: { k: 'bool', value: true }, reads: [] } as never },
          }
        : t,
    ),
  };
  const compiled = compile(
    [
      'import type { Views } from "./mistri-schema.d.ts";',
      'import { listView } from "@mistriwork/mistri/app";',
      'export const views = {',
      '  t: listView("Tickets", "ticket", { tabs: ["open", "won", { segment: "done", sort: "priority" }, "escalated", "breaching"] }),',
      '  // @ts-expect-error — "subject" is a column, but not a yes/no one',
      '  u: listView("Tickets", "ticket", { tabs: ["subject"] }),',
      '  // @ts-expect-error — "wno" is no segment, state or yes/no column',
      '  v: listView("Tickets", "ticket", { tabs: [{ segment: "wno" }] }),',
      '} satisfies Views;',
    ].join('\n'),
    {},
    {},
    machined,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('a table with no segments takes a tab that is a state or a yes/no column, and no other word', () => {
  const machined: DatabaseSchema = {
    ...SCHEMA,
    tables: SCHEMA.tables.map((t) =>
      t.id === 'ticket'
        ? {
            ...t,
            columns: [
              ...t.columns.map((c) =>
                c.name === 'status' ? { ...c, allowed: ['open', 'won', 'lost'], states: { open: ['open'], final: ['won', 'lost'] } } : c,
              ),
              column('escalated', 'boolean'),
            ],
          }
        : t,
    ),
  };
  const compiled = compile(
    [
      'import type { Views } from "./mistri-schema.d.ts";',
      'import { listView } from "@mistriwork/mistri/app";',
      'export const views = {',
      '  t: listView("Tickets", "ticket", { tabs: ["open", { segment: "won" }, "escalated"] }),',
      '  // @ts-expect-error — no segment is declared, so a word that is no state or yes/no column is a slip',
      '  u: listView("Tickets", "ticket", { tabs: ["urgent"] }),',
      '  // @ts-expect-error — nor as a segment',
      '  v: listView("Tickets", "ticket", { tabs: [{ segment: "subject" }] }),',
      '} satisfies Views;',
    ].join('\n'),
    {},
    {},
    machined,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('a segment misspelled — as a source, an option, a tab or a word in a query — is a type error where it is written', () => {
  const types = typesForSchema(SEGMENTED);
  assert.match(types, /export type Segments = \{\n {2}ticket: "open" \| "urgent";\n\};/);
  assert.match(
    types,
    /interface Register \{ schema\(\): \{ columns: Columns; references: References; rows: Rows; keys: Keys; segments: Segments \} \}/,
  );
  const compiled = compile(
    [
      'import type { Views } from "./mistri-schema.d.ts";',
      'import { rollup, dashboard, listView, metric, rows } from "@mistriwork/mistri/app";',
      '// A rollup counts or sums the rows of a segment, as the segments doc says.',
      'export const urgent = rollup.count("ticket", { segment: "urgent" });',
      'export const openHigh = rollup.count("ticket", { segment: "open", query: "priority = high" });',
      '// @ts-expect-error — "urgnet" is not a segment of ticket',
      'export const typo = rollup.count("ticket", { segment: "urgnet" });',
      'export const views = {',
      '  d: dashboard("Home", [',
      '    metric("Urgent", "ticket.urgent"),',
      '    metric("Urgent, by name", "ticket", { segment: "urgent" }),',
      '    rows("Open and mine", "ticket", { query: "open and owner_id.name = sam" }),',
      '    // @ts-expect-error — "urgnet" is not a segment of ticket',
      '    metric("Typo", "ticket.urgnet"),',
      '    // @ts-expect-error — "nope" is not a segment of ticket',
      '    metric("Typo", "ticket", { segment: "nope" }),',
      '    // @ts-expect-error — a bare word is a segment, and "opne" is none',
      '    rows("Typo", "ticket", { query: "opne and priority = high" }),',
      '  ]),',
      '  // @ts-expect-error — a tab names a segment the ticket declares',
      '  t: listView("Tickets", "ticket", { tabs: ["opne"] }),',
      '} satisfies Views;',
    ].join('\n'),
    {},
    {},
    SEGMENTED,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('home may name a free-form page by its path, once the generated types name the pages', () => {
  const pages = commandTypes(undefined, 'Helpdesk', undefined, ['pick-walk']);
  const app = (home: string) =>
    [
      'import "./mistri-commands.d.ts";',
      'import { defineApp, listView } from "@mistriwork/mistri/app";',
      `export default defineApp({ name: "Helpdesk", resources: { ticket: {} }, views: { t: listView("Tickets", "ticket") }, home: ${home} });`,
    ].join('\n');
  for (const home of ['"pick-walk"', '[{ view: "pick-walk" }]', '"t"']) {
    const compiled = compile(app(home), {}, { 'mistri-commands.d.ts': pages });
    assert.equal(compiled.status, 0, `${home}: ${compiled.stdout}${compiled.stderr}`);
  }
  const typo = compile(app('"pick-wlak"'), {}, { 'mistri-commands.d.ts': pages });
  assert.notEqual(typo.status, 0, 'a path that is no page or view is a type error');
  assert.match(typo.stdout, /pick-wlak/);
});

test('a saved form step names a signed-in command in a signed-in form, with no cast (a field report)', () => {
  const types = commandTypes(
    {
      startApplication: { target: 'ticket', targets: 'none', input: ['subject'] },
      logCall: { target: 'ticket', targets: 'none', input: ['subject'], public: true },
    },
    'Helpdesk',
  );
  const source = [
    'import "./mistri-commands.d.ts";',
    'import { commandForm, step } from "@mistriwork/mistri/app";',
    'export const signedIn = commandForm("Apply", "startApplication", [step("About you", "startApplication")], {',
    '  resume: { token: "token", expires: "expires", progress: "progress" }, draft: { start: "subject" },',
    '});',
    'export const publicOne = step("Call", "logCall");',
  ].join('\n');
  const compiled = compile(source, {}, { 'mistri-commands.d.ts': types });
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("a page's blocks take their section's words, each column typed to the block's resource", () => {
  const page = (show: string) => `
    import type {} from './mistri-schema.js';
    import { Rows, Metric, Tree } from '@mistriwork/mistri/page';
    Rows({ title: 'Open', from: 'ticket', show: [${show}], sort: 'subject', width: 'half' });
    Metric({ title: 'Open', from: 'ticket', query: 'status = open', better: 'down' });
    Tree({ from: 'person', parent: 'manager_id', primary: 'name' });
  `;
  const fine = compile(page("'subject', 'owner_id.name'"));
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const typo = compile(page("'subjet'"));
  assert.notEqual(typo.status, 0, 'a column the resource does not have is a type error');
  assert.match(typo.stdout, /subjet/);
});

test("a page's controls are held to its params and reads, and layout is 'bare' or nothing", () => {
  const compiled = compile(`
    import type {} from './mistri-schema.js';
    import { Choose, definePage } from '@mistriwork/mistri/page';
    const page = definePage({ label: 'Board', reads: ['ticket', 'person'], layout: 'bare',
      params: { owner: 'id', view: ['list', 'board'], q: 'text', period: 'date-range' },
      component: () => null });
    export default page;
    // What passes: a param of the right kind, a read of the page, columns of that read.
    page.Choose({ param: 'owner', from: 'person', label: 'name', sort: 'name desc', where: { name: { startsWith: 'A' } } });
    page.Choose({ param: 'owner', from: 'ticket', value: 'id', label: (row) => row.subject });
    page.Choose({ param: 'view', all: 'Any view' });
    page.Search({ param: 'q', placeholder: 'Find' });
    page.DateRange({ param: 'period' });
    Choose({ param: 'anything', from: 'ticket', label: 'subject' });
    // @ts-expect-error The param is one the page declared.
    page.Choose({ param: 'nope', from: 'ticket' });
    // @ts-expect-error The read is one the page declared.
    page.Choose({ param: 'owner', from: 'reply' });
    // @ts-expect-error The label is a column of the read.
    page.Choose({ param: 'owner', from: 'ticket', label: 'subjet' });
    // @ts-expect-error The value is a column of the read.
    page.Choose({ param: 'owner', from: 'ticket', value: 'subjet' });
    // @ts-expect-error Without a read, the options are the param's words: a param of kind id has none.
    page.Choose({ param: 'owner' });
    // @ts-expect-error A search box is kept in a text param.
    page.Search({ param: 'owner' });
    // @ts-expect-error A date range is kept in a param of kind date-range.
    page.DateRange({ param: 'q' });
    // @ts-expect-error A free-form page's one layout is bare.
    definePage({ label: 'Wide', reads: ['ticket'], layout: 'wide', component: () => null });
  `);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("a RecordList's and a useRows read's rows carry the resource's key beside what show names", () => {
  const compiled = compile(`
    import type {} from './mistri-schema.js';
    import { definePage, RecordList } from '@mistriwork/mistri/page';
    const page = definePage({ label: 'Board', reads: ['ticket'], component: () => null });
    export default page;
    export function Rows() {
      const rows = page.useRows('ticket', { show: ['subject'] });
      const first = rows.data?.[0];
      if (first) {
        const id: unknown = first.id;
        const subject: string | null = first.subject;
        // @ts-expect-error A column neither shown nor the key is not there.
        first.status;
        return [id, subject];
      }
      return RecordList({
        from: 'ticket',
        show: ['subject'],
        children: (row) => {
          const id: unknown = row.id;
          // @ts-expect-error A column neither shown nor the key is not there.
          row.status;
          return String(id) + row.subject;
        },
      });
    }
  `);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("a page's label and description take msg(), as a view's caption does", () => {
  const compiled = compile(`
    import type {} from './mistri-schema.js';
    import { msg } from '@mistriwork/mistri/app';
    import { definePage } from '@mistriwork/mistri/page';
    export default definePage({ label: msg('page.help.label'), description: msg('page.help.description'),
      reads: ['ticket'], component: () => null });
  `);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('definePage accepts explicit path patterns and infers :param, *rest, and declarative rows', () => {
  const compiled = compile(`
    import type {} from './mistri-schema.js';
    import { definePage } from '@mistriwork/mistri/page';
    export const byCategory = definePage({
      path: '/category/:slug',
      label: 'Category',
      public: true,
      rows: {
        from: 'ticket',
        where: ({ params }) => {
          const slug: string = params.slug;
          // @ts-expect-error undeclared param is not on params
          const nope = params.other;
          void nope;
          return slug ? { subject: slug } : false;
        },
        show: ['subject'],
      },
      seo: ({ params, rows }) => {
        const slug: string = params.slug;
        const first: string | null | undefined = rows[0]?.subject;
        return { title: slug + (first ?? '') };
      },
      component: ({ params, rows }) => {
        const [hookSlug] = byCategory.useParam('slug');
        const slug: string = params.slug;
        const first: string | null | undefined = rows[0]?.subject;
        // @ts-expect-error undeclared param is not on useParam
        byCategory.useParam('other');
        // @ts-expect-error undeclared param is not on params
        const bad = params.other;
        void hookSlug; void slug; void first; void bad;
        return null;
      },
    });
    export const docs = definePage({
      path: '/docs/*slug',
      label: 'Docs',
      reads: ['ticket'],
      params: { section: ['intro', 'api'] },
      component: ({ params }) => {
        const [rest] = docs.useParam('slug');
        const [section] = docs.useParam('section');
        const pathRest: string = params.slug;
        const querySection: string | undefined = params.section;
        // @ts-expect-error undeclared param is not on useParam
        docs.useParam('missing');
        void rest; void section; void pathRest; void querySection;
        return null;
      },
    });
    export const hub = definePage({
      path: '/hub/:slug',
      label: 'Hub',
      public: true,
      rows: {
        tickets: {
          from: 'ticket',
          where: ({ params: { slug } }) => ({ subject: slug }),
          show: ['subject'],
        },
        people: {
          from: 'person',
          show: ['name'],
          limit: 5,
        },
      },
      seo: ({ params: { slug }, rows: { tickets, people } }) => {
        const t: string | null | undefined = tickets[0]?.subject;
        const p: string | null | undefined = people[0]?.name;
        return { title: slug + (t ?? '') + (p ?? '') };
      },
      component: ({ params: { slug }, rows: { tickets, people } }) => {
        const t: string | null | undefined = tickets[0]?.subject;
        const p: string | null | undefined = people[0]?.name;
        void slug; void t; void p;
        return null;
      },
    });
  `);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("a page's useAction takes only the actions it declared, and what it declares are the App's fixed actions", () => {
  const types = commandTypes(undefined, 'Helpdesk', undefined, ['board'], ['startVisit', 'finishJob']);
  const page = (declared: string, used: string) => `
    import './mistri-commands.d.ts';
    import type {} from './mistri-schema.js';
    import { definePage } from '@mistriwork/mistri/page';
    const page = definePage({ label: 'Board', reads: ['ticket'], actions: [${declared}],
      component: () => { ${used}; return null; } });
    export default page;
  `;
  const files = { 'mistri-commands.d.ts': types };
  const fine = compile(page("'startVisit'", "page.useAction('startVisit').run({ id: 1 })"), {}, files);
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  // The page's own hook is bound to its declaration: finishJob is the App's, but this page did not declare it.
  const undeclared = compile(page("'startVisit'", "page.useAction('finishJob')"), {}, files);
  assert.notEqual(undeclared.status, 0, 'an action the page did not declare is a type error');
  assert.match(undeclared.stdout, /finishJob/);
  // And a declaration is held to the App's fixed actions, once the types are generated.
  const stray = compile(page("'dance'", "page.useAction('dance')"), {}, files);
  assert.notEqual(stray.status, 0, 'an id that is no fixed action of the App is a type error');
  assert.match(stray.stdout, /dance/);
  // A page that declares none has no useAction to call.
  const none = compile(page('', "page.useAction('startVisit')"), {}, files);
  assert.notEqual(none.status, 0);
});

test("every caption a reader sees takes msg(): a dashboard's, its sections', a document's, an action's, a nav group's, a step's", () => {
  const compiled = compile(`
    import { action, dashboard, document, embed, fields, firstRun, listView, metric, msg, navGroup, note, page, related, rows, step } from '@mistriwork/mistri/app';
    import type { Pages, Resources, Views } from './mistri-schema.d.ts';
    export const views = {
      tickets: listView(msg('ticket.plural'), 'ticket', { show: ['subject'], empty: { title: msg('ticket.none') } }),
      desk: dashboard(msg('desk.label'), [
        metric(msg('desk.open'), 'ticket', { query: 'status = open' }),
        rows(msg('desk.recent'), 'ticket', { show: ['subject'] }),
        note(msg('desk.note'), { title: msg('desk.noteTitle') }),
        firstRun(msg('desk.welcome'), [{ label: msg('desk.first'), to: 'tickets' }]),
        embed('tickets', { title: msg('desk.list') }),
      ], { description: msg('desk.description'), heading: msg('desk.heading') }),
    } satisfies Views;
    export const resources = {
      ticket: { actions: { close: action(msg('ticket.close'), { set: { status: 'closed' } }) } },
    } satisfies Resources;
    export const pages = {
      ticket: page('ticket', [fields(['subject'], { title: msg('ticket.details') }),
        related(msg('ticket.replies'), 'reply', 'ticket_id', { create: msg('ticket.reply') })]),
      slip: document('ticket', [fields(['subject'])], { label: msg('ticket.slip') }),
    } satisfies Pages;
    export const nav = [navGroup('work', msg('nav.work'), ['tickets', 'desk'])];
    export const asked = step(msg('form.contact'), ['name']);
  `);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

/* A metric's typed query and a segment read a date phrase one way: `now` beside a timestamp is the
   instant, and beside a date the same, so either is accepted in both places or neither. */
const DATED: DatabaseSchema = {
  ...SCHEMA,
  tables: SCHEMA.tables.map((t) =>
    t.id === 'ticket'
      ? { ...t, columns: [...t.columns, { ...column('due_at'), type: 'timestamp with time zone' }, { ...column('due_on'), type: 'date' }] }
      : t,
  ),
};

test("a page's object where takes only the operators the server has, each on a column kind that has it", () => {
  /* A field report: `{ status: { in: [...] } }` compiled, the server refused the read (pageWhere.ts has no `in`: a
     list is the value itself), and a page that drew `rows.data ?? []` showed an empty table. */
  const compiled = compile(`
    import type {} from './mistri-schema.js';
    import { RecordList, definePage, useRows } from '@mistriwork/mistri/page';
    const page = definePage({ label: 'Board', reads: ['ticket'], component: () => null });
    export default page;
    export function Reads() {
      // What the server reads: a value, a list, null, and the operators, several at once.
      page.useRows('ticket', { where: { status: ['open', 'closed'], subject: { contains: 'door', not: null }, priority: { gt: 'a', lte: 'm' } } });
      page.useRows('ticket', { where: { subject: { not: ['a', 'b'] }, owner_id: undefined } });
      // @ts-expect-error — the object form has no "in": a list is written as the value
      page.useRows('ticket', { where: { status: { in: ['open', 'closed'] } } });
      // @ts-expect-error — nor "eq", beside one it does have
      page.useRows('ticket', { where: { subject: { contains: 'door', eq: 'x' } } });
      // Held in a variable, where no excess-property check runs: still refused, having no operator the form has.
      const held = { status: { in: ['open'] } };
      // @ts-expect-error — an object with none of the operators is not a condition
      page.useRows('ticket', { where: held });
      // @ts-expect-error — the same through the entry point's own hook
      useRows('ticket', { where: { status: { in: ['open'] } } });
      // @ts-expect-error — and through a block
      RecordList({ from: 'ticket', where: { status: { oneOf: ['open'] } }, children: () => null });
    }
  `);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("a page's useBreakdown groups by what a chart groups by: a column, a date in a period, several with commas", () => {
  const compiled = compile(
    [
      'import type {} from "./mistri-schema.js";',
      'import { definePage } from "@mistriwork/mistri/page";',
      'const page = definePage({ label: "Late", reads: ["ticket"], component: () => null });',
      'export default page;',
      'export function Reads() {',
      '  page.useBreakdown("ticket", { by: "status" });',
      '  page.useBreakdown("ticket", { by: "owner_id.name" });',
      '  page.useBreakdown("ticket", { by: "day due_at", measure: "count" });',
      '  page.useBreakdown("ticket", { by: "month due_on, status", optional: true });',
      '  // @ts-expect-error — not a column of ticket',
      '  page.useBreakdown("ticket", { by: "stauts" });',
      '  // @ts-expect-error — a fortnight is not a period',
      '  page.useBreakdown("ticket", { by: "fortnight due_at" });',
      '  // @ts-expect-error — status is not a date, so it has no day',
      '  page.useBreakdown("ticket", { by: "day status" });',
      '}',
    ].join('\n'),
    {},
    {},
    DATED,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("a breakdown's rows are typed, a counted Choose is held to the page's reads, and the kit's parts to their words", () => {
  const compiled = compile(
    [
      'import type {} from "./mistri-schema.js";',
      'import { Choose, DescriptionList, Icon, Person, Table, definePage, useBreakdown } from "@mistriwork/mistri/page";',
      'const page = definePage({ label: "Late", reads: ["ticket", "person"], params: { status: ["open", "closed"], owner: "id" }, component: () => null });',
      'export default page;',
      'export function Reads() {',
      '  // A row carries its groups under the keys the server names them by, the measure as value and the rows as count.',
      '  const rows = page.useBreakdown("ticket", { by: "day due_at, status", where: { status: "open" } }).data ?? [];',
      '  const value: number = rows[0]!.value;',
      '  const count: number = rows[0]!.count;',
      '  const day: unknown = rows[0]!["day(due_at)"];',
      '  const status: unknown = rows[0]!.status;',
      '  // @ts-expect-error — a count is a number, not a string',
      '  const said: string = rows[0]!.count;',
      '  // @ts-expect-error — where names columns of the read',
      '  page.useBreakdown("ticket", { by: "status", where: { stauts: "open" } });',
      '  const loose = useBreakdown("ticket", { by: "status" }).data ?? [];',
      '  const share: number = loose[0]!.value;',
      '  void [value, count, day, status, said, share];',
      '}',
      "// A counted Choose: the param's own column on the page's read, or another read by one of its columns.",
      'page.Choose({ param: "status", count: true, all: "All tickets" });',
      'page.Choose({ param: "owner", count: { of: "ticket", by: "owner_id", where: { status: "open" } } });',
      'page.Choose({ param: "owner", from: "person", label: "name", count: { of: "ticket", by: "owner_id" } });',
      'Choose({ param: "anything", count: true });',
      '// @ts-expect-error — by is a column of what is counted',
      'page.Choose({ param: "owner", count: { of: "ticket", by: "stauts" } });',
      "// @ts-expect-error — what is counted is one of the page's reads",
      'page.Choose({ param: "owner", count: { of: "reply", by: "id" } });',
      'Icon({ name: "users" });',
      '// @ts-expect-error — an icon is one of the curated names',
      'Icon({ name: "unicorn" });',
      'Person({ name: "Ada Stone", secondary: "Acme", href: "/people/7", size: "sm" });',
      '// @ts-expect-error — a person is sm, md or lg',
      'Person({ name: "Ada Stone", size: "xl" });',
      'DescriptionList({ resource: "ticket", row: {}, fields: ["status", { label: "Age", value: "3 days" }], columns: 2 });',
      '// @ts-expect-error — one, two or three columns',
      'DescriptionList({ resource: "ticket", row: {}, fields: ["status"], columns: 4 });',
      'Table({ ariaLabel: "People", rows: [{ name: "Ada", photo: "" }], columns: [{ key: "name", label: "Name", avatar: "photo" }] });',
      'Table({ ariaLabel: "People", rows: [{ name: "Ada" }], columns: [{ key: "name", label: "Name", avatar: (row) => ({ name: String(row.name) }) }] });',
    ].join('\n'),
    {},
    {},
    DATED,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('`now` and the date phrases read the same in a segment and in a metric query, on a timestamp and on a date (G180)', () => {
  const compiled = compile(
    [
      'import type { Views } from "./mistri-schema.d.ts";',
      'import { dashboard, defineFeature, metric } from "@mistriwork/mistri/app";',
      'export const feature = defineFeature({',
      '  id: "late",',
      '  resources: { ticket: { segments: { late: "due_at < now", lateDay: "due_on < now", soon: "due_at = next 2 hours", quarter: "due_on = this quarter" } } },',
      '});',
      'export const views = {',
      '  d: dashboard("Home", [',
      '    metric("Late", "ticket", { query: "due_at < now" }),',
      '    metric("Late, by day", "ticket", { query: "due_on < now" }),',
      '    metric("Due soon", "ticket", { query: "due_at >= now and due_at = next 2 hours" }),',
      '    metric("Due this quarter", "ticket", { query: "due_on = this quarter or due_on = next quarter or due_on = last quarter" }),',
      '    // @ts-expect-error — a date is not a word',
      '    metric("Typo", "ticket", { query: "due_at < later" }),',
      '  ]),',
      '} satisfies Views;',
      'export const bad = defineFeature({',
      '  id: "bad",',
      '  // @ts-expect-error — the same word refused as a segment, as in the metric',
      '  resources: { ticket: { segments: { typo: "due_at < later" } } },',
      '});',
    ].join('\n'),
    {},
    {},
    DATED,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('`today + 30 days` is one day in a segment and in a metric query, and a unit the language does not read is refused', () => {
  const compiled = compile(
    [
      'import type { Views } from "./mistri-schema.d.ts";',
      'import { dashboard, defineFeature, metric } from "@mistriwork/mistri/app";',
      'export const feature = defineFeature({',
      '  id: "due",',
      '  resources: { ticket: { segments: { fortnight: "due_on = today + 14 days", overdue: "due_on <= today - 1 week" } } },',
      '});',
      'export const views = {',
      '  d: dashboard("Home", [',
      '    metric("Due in a month", "ticket", { query: "due_on = today + 1 month" }),',
      '    metric("Stale", "ticket", { query: "due_at <= today - 2 years" }),',
      '    // @ts-expect-error — a fortnight is not a unit',
      '    metric("Typo", "ticket", { query: "due_on = today + 2 fortnights" }),',
      '  ]),',
      '} satisfies Views;',
    ].join('\n'),
    {},
    {},
    DATED,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test("a page's command run is typed by the command's declared output, and a form opens with its command's inputs", () => {
  const types = commandTypes(
    {
      assign: { target: 'ticket', targets: 'one', input: ['owner_id'], output: true },
      close: { target: 'ticket', targets: 'one', input: [], output: false },
      report: { target: 'ticket', targets: 'none', input: ['subject', 'priority'], public: true, output: true },
    },
    'Helpdesk',
    undefined,
    ['board'],
    [],
    [],
    { commandsFrom: './commands.ts', forms: { 'new-ticket': 'report' } },
  );
  /* The generated file names each command's output from the module's default export, so its declared type is here. */
  assert.match(
    types,
    /assign: \{ target: "ticket"; targets: "one"; input: "owner_id"; output: CommandOutput<CommandModule\["assign"\]> \};/,
  );
  assert.match(types, /close: \{ target: "ticket"; targets: "one"; input: never; output: undefined \};/);
  assert.match(types, /type CommandModule = typeof import\("\.\/commands\.ts"\)\.default;/);
  assert.match(types, /export type FormCommands = \{\n {2}"new-ticket": "report";\n\};/);
  assert.match(types, /interface Register \{ commands: Commands; pagePaths: PagePaths; pageLoaders: PageLoaders; forms: FormCommands \}/);
  /* Without the module, a declared output is unknown rather than a guess, and nothing is imported for it. */
  const unnamed = commandTypes({ assign: { target: 'ticket', targets: 'one', input: [], output: true } }, 'Helpdesk');
  assert.match(unnamed, /output: unknown/);
  assert.doesNotMatch(unnamed, /CommandModule|FormCommands/);

  const commands = `
    import type { BusinessCommand } from '@mistriwork/mistri/commands';
    declare const registry: {
      assign: BusinessCommand<{ owner_id: number }, { assigned: number; owner: string }>;
      close: BusinessCommand<Record<string, never>, unknown>;
      report: BusinessCommand<{ subject: string; priority: string }, { id: number }>;
    };
    export default registry;
  `;
  const page = (body: string) => `
    import './mistri-commands.d.ts';
    import type {} from './mistri-schema.js';
    import { definePage } from '@mistriwork/mistri/page';
    const page = definePage({ label: 'Board', reads: ['ticket'], commands: ['assign', 'close', 'report'], forms: ['new-ticket'],
      component: () => null });
    export default page;
    export async function use() { ${body} }
  `;
  const files = { 'mistri-commands.d.ts': types, 'commands.ts': commands };
  const fine = compile(
    page(`
      const assign = page.useCommand('assign');
      const done = await assign.run({ id: 1 }, { owner_id: 2 });
      // What the handler returns, with no cast.
      if (done.status === 'applied') { const n: number = done.output.assigned; const s: string = done.output.owner; void n; void s; }
      // A public command answers a public page with its receipt, whatever its handler returns.
      const sent = await page.useCommand('report').run({}, { subject: 'Hi' });
      if (sent.status === 'applied') { const r: string = sent.output.reference; void r; }
      // A review pins the run to what was shown; a stale one is refused with its code.
      const review = await assign.prepare({ id: 1 }, { owner_id: 3 });
      if ('token' in review) {
        const again = await assign.run({ id: 1 }, review.values, { review });
        if (again.status === 'refused' && again.code === 'stale') void assign.reviewFresh;
      }
      await page.useForm('new-ticket').open({ subject: 'Printer', priority: 'high' }, { at: 'details' });
    `),
    {},
    files,
  );
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const mistakes: Record<string, [string, RegExp]> = {
    'a command that declares no output has none to read': [
      `const done = await page.useCommand('close').run({ id: 1 });
       if (done.status === 'applied') void done.output.closed;`,
      /'done\.output' is possibly 'undefined'/,
    ],
    'a field the output does not have': [
      `const done = await page.useCommand('assign').run({ id: 1 });
       if (done.status === 'applied') void done.output.asigned;`,
      /'asigned' does not exist/,
    ],
    "a public command's output is its receipt, not the handler's": [
      `const sent = await page.useCommand('report').run({});
       if (sent.status === 'applied') void sent.output.id;`,
      /'id' does not exist on type 'PublicCommandReceipt'/,
    ],
    "an input the form's command does not declare": [
      `await page.useForm('new-ticket').open({ subjcet: 'Printer' });`,
      /'subjcet' does not exist/,
    ],
    'an input the command does not declare': [`await page.useCommand('assign').run({ id: 1 }, { owner: 2 });`, /'owner' does not exist/],
  };
  for (const [why, [body, error]] of Object.entries(mistakes)) {
    const compiled = compile(page(body), {}, files);
    assert.notEqual(compiled.status, 0, why);
    assert.match(compiled.stdout, error, why);
  }
});

test('useHref().record takes the tab words of its view, and signIn takes a then', () => {
  const schema = typesForSchema(SCHEMA, undefined, undefined, {}, { tickets: ['history', 'tasks'], notes: [] });
  assert.match(schema, /export type RecordTabs = \{\n {2}notes: never;\n {2}tickets: "history" \| "tasks";\n\};/);
  assert.match(schema, /\}; tabs: RecordTabs \}/);
  const commands = commandTypes(undefined, 'Desk', undefined, ['board'], [], [], { views: ['notes', 'overview', 'tickets'] });
  const files = { 'mistri-schema.d.ts': schema, 'mistri-commands.d.ts': commands };
  const page = (body: string) => `
    import './mistri-commands.d.ts';
    import type {} from './mistri-schema.js';
    import { useHref } from '@mistriwork/mistri/page';
    export function use() { const href = useHref(); ${body} }
  `;
  const fine = compile(
    page(
      `href.record('tickets', { id: 1 }); href.record('tickets', { id: 1 }, { tab: 'tasks' }); href.signIn({ then: '/tickets/1' }); href.signIn();`,
    ),
    {},
    files,
  );
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const mistakes: Record<string, [string, RegExp]> = {
    'a tab word the view does not have': [`href.record('tickets', { id: 1 }, { tab: 'taks' });`, /"taks"/],
    'a tab on a view whose records have none': [`href.record('notes', { id: 1 }, { tab: 'history' });`, /TS2322/],
    'a tab on a view that is no record list': [`href.record('overview', { id: 1 }, { tab: 'history' });`, /TS2322/],
  };
  for (const [why, [body, error]] of Object.entries(mistakes)) {
    const compiled = compile(page(body), {}, files);
    assert.notEqual(compiled.status, 0, why);
    assert.match(compiled.stdout, error, why);
  }
});

test('defineSurface is held to the App as definePage is: an undeclared resource or command does not compile', () => {
  const types = commandTypes({ assign: { target: 'ticket', targets: 'one', input: ['owner_id'], output: false } }, 'Helpdesk');
  const surface = (fields: string) => `
    import './mistri-commands.d.ts';
    import type {} from './mistri-schema.js';
    import { defineSurface } from '@mistriwork/mistri/page';
    const surface = defineSurface({ label: 'Front desk', ${fields} });
    export default surface;
    const reads: readonly ('ticket' | 'person')[] = surface.definition.reads;
    void reads;
  `;
  const files = { 'mistri-commands.d.ts': types };
  const fine = compile(surface(`reads: ['ticket', 'person'], commands: ['assign']`), {}, files);
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const mistakes: Record<string, [string, RegExp]> = {
    'a resource the App does not have': [`reads: ['tickets'], commands: ['assign']`, /"tickets"/],
    'a command the App does not have': [`reads: ['ticket'], commands: ['asign']`, /"asign"/],
    'a component, which only a page has': [`reads: ['ticket'], component: () => null`, /'component' does not exist/],
    'params, which only a page keeps': [`reads: ['ticket'], params: ['q']`, /'params' does not exist/],
  };
  for (const [why, [fields, error]] of Object.entries(mistakes)) {
    const compiled = compile(surface(fields), {}, files);
    assert.notEqual(compiled.status, 0, why);
    assert.match(compiled.stdout, error, why);
  }
});

test("PageProps is keyed by the page's path, so a loader may be named anything", () => {
  const types = commandTypes({}, 'Helpdesk', './commands.ts', ['pick-walk'], [], [], { pageLoaders: { 'pick-walk': 'pickWalk' } });
  assert.match(types, /export type PageLoaders = \{\n {2}"pick-walk": "pickWalk";\n\};/);
  assert.match(types, /pageLoaders: PageLoaders/);
  const commands = `
    export const loaders = { pickWalk: { load: async () => ({ stops: 3 }) } } as const;
    export default {};
  `;
  const files = { 'mistri-commands.d.ts': types, 'commands.ts': commands };
  const page = (body: string) => `
    import './mistri-commands.d.ts';
    import type { PageProps } from '@mistriwork/mistri/ui';
    export const walk = (p: PageProps<'pick-walk'>) => { ${body} };
  `;
  const fine = compile(page('const n: number = p.data.stops; return n;'), {}, files);
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const wrong = compile(page('return p.data.stopz;'), {}, files);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stdout, /'stopz' does not exist/);
  // The loader's name is not a key: only the page's path is.
  const named = compile(
    `
    import './mistri-commands.d.ts';
    import type { PageProps } from '@mistriwork/mistri/ui';
    export const walk = (p: PageProps<'pickWalk'>) => p.data;
  `,
    {},
    files,
  );
  assert.notEqual(named.status, 0);
});

test("a page's several loaders are named in loaders and read by name, each typed by what it returns", () => {
  const types = commandTypes({}, 'Helpdesk', './commands.ts', ['pick-walk'], [], [], { pageLoaders: { 'pick-walk': 'pickWalk' } });
  const commands = `
    export const loaders = {
      pickWalk: { load: async () => ({ stops: 3 }) },
      pickFigures: { load: async () => ({ waiting: 5 }) },
      elsewhere: { load: async () => ({ other: true }) },
    } as const;
    export default {};
  `;
  const files = { 'mistri-commands.d.ts': types, 'commands.ts': commands };
  const compiled = compile(
    `
    import './mistri-commands.d.ts';
    import { definePage } from '@mistriwork/mistri/page';
    const page = definePage({ label: 'Walk', reads: [], loader: 'pickWalk', loaders: ['pickFigures'], component: () => null });
    export default page;
    export const figure = () => {
      const waiting: number | undefined = page.useLoader('pickFigures').data?.waiting;
      const stops: number | undefined = page.useLoader('pickWalk').data?.stops;
      page.useLoader('pickFigures').refetch();
      // @ts-expect-error A loader's data is what its load returns.
      page.useLoader('pickFigures').data?.stops;
      // @ts-expect-error The page does not name this loader, though the App has it.
      page.useLoader('elsewhere');
      return [waiting, stops];
    };
  `,
    {},
    files,
  );
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('PageProps names a page that has no loader, its data null', () => {
  const types = commandTypes({}, 'Helpdesk', './commands.ts', ['pick-walk', 'about'], [], [], {
    pageLoaders: { 'pick-walk': 'pickWalk' },
  });
  assert.match(types, /about"?: null;/);
  const commands = `
    export const loaders = { pickWalk: { load: async () => ({ stops: 3 }) } } as const;
    export default {};
  `;
  const files = { 'mistri-commands.d.ts': types, 'commands.ts': commands };
  const page = (body: string) => `
    import './mistri-commands.d.ts';
    import type { PageProps } from '@mistriwork/mistri/ui';
    export const about = (p: PageProps<'about'>) => { ${body} };
  `;
  const fine = compile(page('const nothing: null = p.data; return nothing;'), {}, files);
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const typo = compile(page('return p.data;').replace("PageProps<'about'>", "PageProps<'abut'>"), {}, files);
  assert.notEqual(typo.status, 0);
  // With no commands module, the pages are still named: none of them has a loader to type data from.
  const bare = commandTypes(undefined, 'Helpdesk', undefined, ['about']);
  assert.match(bare, /pageLoaders: PageLoaders/);
  const plain = compile(page('const nothing: null = p.data; return nothing;'), {}, { 'mistri-commands.d.ts': bare });
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
});

test('a reference input is typed by the key it points at', () => {
  const source = `
    import './mistri-schema.d.ts';
    import type { CommandInputOf } from '../../packages/mistri/schema/command.js';
    type In = CommandInputOf<{ owner: { type: 'reference'; from: 'person'; by: 'id'; labelColumn: 'name' } }>;
    export const owner = (value: In['owner']): string => value;
  `;
  // The helpdesk's person key is text: it is read as text, not as the loose number-or-text a reference was.
  const fine = compile(source);
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const wrong = compile(source.replace('): string', '): number'));
  assert.notEqual(wrong.status, 0);
});

test('nav names views and free-form pages by their ids, and refuses an id it does not know', () => {
  const types = commandTypes({}, 'Helpdesk', undefined, ['book']);
  const app = (nav: string) => `
    import './mistri-commands.d.ts';
    import './mistri-schema.d.ts';
    import { defineApp, listView } from '@mistriwork/mistri/app';
    export default defineApp({ id: 'desk', name: 'Desk', connection: 'main', resources: { ticket: {} },
      auth: { roles: { staff: { read: true } } },
      views: { tickets: listView('Tickets', 'ticket') }, home: 'tickets', nav: [${nav}] });
  `;
  const files = { 'mistri-commands.d.ts': types };
  const fine = compile(app("'tickets'"), {}, files);
  assert.equal(fine.status, 0, fine.stdout + fine.stderr);
  const page = compile(app("'tickets', 'book'"), {}, files);
  assert.equal(page.status, 0, page.stdout + page.stderr);
  const unknown = compile(app("'tickets', 'nowhere'"), {}, files);
  assert.notEqual(unknown.status, 0, 'an id that is no view and no page compiles');
});

test('a record page section when clause accepts tenant.<column> predicates alongside table columns', () => {
  const source = `
    import './mistri-schema.d.ts';
    import { page, fields } from '@mistriwork/mistri/app';
    export const ticketPage = page('ticket', [
      fields(['subject', 'status'], { when: 'tenant.workflow_mode = full and status = open' }),
    ]);
  `;
  const compiled = compile(source);
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
});

test('defineCommand refused.writes rejects tables outside target and write instead of widening target', () => {
  const valid = compile(`
    import { defineCommand } from '@mistriwork/mistri/commands';
    export const ok = defineCommand({
      source: 'main',
      target: 'ticket',
      write: ['reply'],
      refused: { writes: ['ticket', 'reply'] },
      input: {},
      output: { parse: (v: unknown) => v },
      handle: () => ({}),
    });
  `);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  const invalid = compile(`
    import { defineCommand } from '@mistriwork/mistri/commands';
    export const bad = defineCommand({
      source: 'main',
      target: 'ticket',
      write: ['reply'],
      refused: { writes: ['audit', 'ticket'] },
      input: {},
      output: { parse: (v: unknown) => v },
      handle: () => ({}),
    });
  `);
  assert.notEqual(invalid.status, 0, 'refused.writes must reject tables not in target or write');
});

test('defineCommand lookup sources are typed from defineSource<Rows> without casts', () => {
  const valid = compile(`
    import type { Rows } from './mistri-schema.d.ts';
    import { defineCommand, defineSource } from '@mistriwork/mistri/commands';
    const main = defineSource<Rows>('main');
    export const ok = defineCommand({
      source: main,
      target: 'ticket',
      sources: { main: ['person'] },
      input: {},
      async lookup({ sources }) {
        const people = await sources.main.person.where();
        const firstName: string | null | undefined = people[0]?.name;
        return { firstName };
      },
      output: { parse: (v: unknown) => v },
      handle: ({ record }) => {
        const subject: string | null = record.subject;
        return { subject };
      },
    });
  `);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);

  const badLookupField = compile(`
    import type { Rows } from './mistri-schema.d.ts';
    import { defineCommand, defineSource } from '@mistriwork/mistri/commands';
    const main = defineSource<Rows>('main');
    export const bad = defineCommand({
      source: main,
      target: 'ticket',
      sources: { main: ['person'] },
      input: {},
      async lookup({ sources }) {
        const people = await sources.main.person.where();
        return { nope: people[0]?.nonexistent_column };
      },
      output: { parse: (v: unknown) => v },
      handle: () => ({}),
    });
  `);
  assert.notEqual(badLookupField.status, 0, 'typed lookup sources must reject unknown columns');
});
