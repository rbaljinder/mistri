/**
 * Draft an App from a schema: the engine behind `--scaffold-app` on the CLI.
 *
 * Draft, not decide. Real tables in, join tables out (they are the lines,
 * not the places). What comes out is a project in the house style — the one
 * the docs teach and Compass is written in: `app.ts` with `defineApp`, the
 * resources, views and dashboard in their own modules, a record page per
 * main table under `pages/`, built from the helpers (`listView`, `dashboard`,
 * `page`, `fields`, `related`, `header`…) rather than dumped as JSON, in a look
 * of its own with a grouped menu, and each resource's New form grouped and
 * filled in where the catalog says how (mistri docs compose-form), plus the
 * `tsconfig.json`, `package.json` and generated schema types that make it
 * typecheck on the first run of `mistri check`.
 *
 * The words are the framework's own: a view says its table's plural
 * ("Work orders"), a record its singular noun, a vocabulary word the way
 * its chip says it — `humanName`, `pluralOf`, `vocabularyWord`, never a
 * second opinion. A list hides what nobody reads in a list (surrogate keys,
 * `version`, raw reference ids, long text); a short CHECK vocabulary becomes
 * tones and a tab strip. The first 80% is this file; the taste stays the
 * author's.
 *
 * One plan, two readings: the plan is a tree of helper calls, rendered as
 * TypeScript for the files and evaluated, helper by helper, for the draft
 * object — which is validated before it leaves, so the files never teach a
 * spelling the parser refuses.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { columnKind, primaryKey, tableNamed, type DatabaseSchema, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import {
  appCoverRules,
  appFileRules,
  appRollupRules,
  appTagRules,
  appTransitionRules,
  parseAppConfig,
  parseAppPages,
  resolveDisplay,
  resolveResources,
  resolveViews,
  withRollups,
  SHORT_NAME_MAX,
} from '../shared/app.js';
import { humanName, vocabularyWord } from '@mistriwork/engine/shared/model.js';
import { isMoneyColumn, isPeople, UNITS, vocabularyTones } from '@mistriwork/engine/shared/displayDefaults.js';
import { DUE } from '@mistriwork/engine/shared/dueDate.js';
import { headingOf } from '@mistriwork/engine/shared/appNoun.js';
import { validatePage } from '@mistriwork/engine/shared/page.js';
import { anatomySections, recordAnatomy } from '@mistriwork/engine/shared/pageAnatomy.js';
import { describeSchema } from '@mistriwork/engine/shared/shape.js';
import { accessibleSchema } from './app/appAccess.js';
import { appResourceCatalog } from './app/appResources.js';
import { createAppSourceCatalog } from './app/appSourceCatalog.js';
import { withDeclaredDates } from '../shared/declaredDates.js';
import { moduleTypeProblem } from './cli/projectSetup.js';
import { recordTabWordsByView } from './app/recordTabWords.js';
import { CHECKOUT_NAMES, PROJECT_FILES, databaseName, packageScope, renderProjectFiles } from './scaffoldProjectFiles.js';
import { SUMMED, identifier, keyFor } from './scaffoldWords.js';
import { Call, Ref, call, evaluate, helpersIn, render, type Opts } from './scaffoldPlan.js';
import {
  authFor,
  authFromBrief,
  declareSegment,
  describe,
  formFor,
  labelColumn,
  lineTotalOf,
  localName,
  machineCall,
  nameKind,
  navGroups,
  opaque,
  ownWords,
  recipeFor,
  recordLabelFor,
  segmentNameFor,
  setEmptyColumns,
  shortNameOf,
  staffTable,
  statesNamed,
  textDates,
  vocabColumns,
  withoutCommandActions,
  type Recipe,
  type ScaffoldOptions,
  type TableInfo,
} from './scaffoldAnalysis.js';

export { SCAFFOLD_HELPERS } from './scaffoldPlan.js';

const isMoney = isMoneyColumn;

/* ---------- the draft ---------- */

/* A draft's colour when its brief names none: one of the look's own palettes, each already held to its contrast in
   every look, picked by the App's name so two drafts differ and the same name always draws the same. It is a start,
   written into app.ts to be changed (a palette, an accent, or a theme of the App's own with a `brand`). */
const DRAFT_PALETTES = ['cobalt', 'teal', 'emerald', 'violet', 'plum', 'crimson', 'amber', 'moss'];
function draftPalette(name: string): string {
  let sum = 0;
  for (const letter of name) sum = (sum * 31 + letter.charCodeAt(0)) >>> 0;
  return DRAFT_PALETTES[sum % DRAFT_PALETTES.length]!;
}

/* Bookkeeping a migration tool keeps beside the data (Liquibase, Flyway): no
   person opens it, and every schema a tool migrates has its own copy. */
const MIGRATION_TABLES = /^(databasechangelog|databasechangeloglock|flyway_schema_history)$/i;

/** The catalog a draft is written against: logical tables, and where each one physically is. */
interface DraftCatalog {
  schema: DatabaseSchema;
  /** The physical table behind a logical name, and the source that holds it (undefined without sources). */
  physical(logical: string): { id: string; name: string; source?: string };
  /** A table the caller named, by logical or physical name. */
  lookup(name: string): string | undefined;
}

function draftCatalog(physicalSchema: DatabaseSchema, opts: ScaffoldOptions): DraftCatalog {
  if (!opts.sources?.length) {
    const catalog = appResourceCatalog(physicalSchema);
    const byId = new Map(physicalSchema.tables.map((table) => [table.id, table]));
    return {
      schema: catalog.schema,
      physical: (logical) => {
        const id = catalog.toPhysical(logical);
        return { id, name: byId.get(id)?.name ?? id };
      },
      lookup: (name) => {
        if (catalog.schema.tables.some((table) => table.name === name)) return name;
        const table = tableNamed(physicalSchema, name);
        return table ? catalog.toLogical(table.id) : undefined;
      },
    };
  }
  const [first] = opts.sources;
  const merged = createAppSourceCatalog(
    Object.fromEntries(
      opts.sources.map((source) => [
        source.name,
        { schema: source.schema, group: source.connection, ...(source.scope ? { scope: source.scope } : {}) },
      ]),
    ),
    first.name,
  );
  const physicalOf = new Map(opts.sources.map((source) => [source.name, new Map(source.schema.tables.map((table) => [table.id, table]))]));
  return {
    schema: merged.schema,
    physical: (logical) => {
      const target = merged.resolve(logical);
      return {
        id: target.physicalTable,
        name: physicalOf.get(target.source)!.get(target.physicalTable)?.name ?? target.physicalTable,
        source: target.source,
      };
    },
    lookup: (name) => (merged.schema.tables.some((table) => table.name === name) ? name : undefined),
  };
}

interface Scaffolded {
  /** The draft as data: exactly what the files evaluate to, pages inline under `pages`. */
  app: Record<string, unknown>;
  /** The project, by path relative to the App directory. */
  files: Record<string, string>;
  /** Resolution errors the draft itself carries — a bug here, not a chore
      for the caller, and returned rather than thrown so the draft can
      still be inspected. */
  problems: string[];
  /** The first-shot recipe the draft is nearest, as the README says. */
  recipe: Recipe;
}

/**
 * A record page in the anatomy the samples share (shared/pageAnatomy.ts, the
 * rule the default page follows too): a header with the record's status and
 * a line of facts, a summary of its figures, the tables that point at it as
 * tabs of at most four columns, and beside them the card of the record it
 * belongs to, the child that is current (the next visit) and the rest of its
 * fields as a property rail named for the record, over its history. What only the draft knows rides in: which
 * columns it dresses as money, the name it found for each table, and which
 * tables it drafts at all.
 */
function recordPage(info: TableInfo, infos: TableInfo[], schema: DatabaseSchema, recordLabel?: string): Call {
  /* What the record's name already says (a visit's patient) is not said again under it. */
  const named = new Set([...(recordLabel ?? '').matchAll(/\{([^}.|]+)/g)].map((match) => match[1]));
  const byId = new Map(infos.map((other) => [other.table.id, other]));
  const anatomy = recordAnatomy(schema, info.table.id, {
    money: (_table, column) => isMoney(column),
    label: (table) => labelColumn(table),
    // A vocabulary the draft dresses in tones says how the record stands.
    status: (_table, column) => (column.allowed?.length && vocabularyTones(column.allowed) ? true : undefined),
    /* No history(): declaring one needs the record history store provisioned
       first (mistri docs pages), and a draft must start as it is written. */
    history: false,
    includes: (child) => byId.has(child.id),
    /* Two references from one table (raised by, assigned to), or one from the
       table to itself (manager), say which in the title. */
    title: (fk, child, ambiguous) => {
      const other = byId.get(child.id);
      if (!other) return undefined;
      return `${other.label}${ambiguous ? ` (${humanName(fk.from.columns[0].replace(/_id$/i, '')).toLowerCase()})` : ''}`;
    },
    noun: (table) => byId.get(table.id)?.one,
  });
  const sections: unknown[] = [];
  if (anatomy) {
    for (const section of anatomySections(anatomy)) {
      if (section.kind === 'fields' && section.presentation === 'header') {
        /* A count with no unit beside another fact reads as a code ("3 · 1", unitless-fact): the header says what
           carries its own meaning, and a bare number stays in the fields below, under its caption. */
        const bare = (path: string) => {
          const column = info.table.columns.find((candidate) => candidate.name === path);
          return (
            !!column &&
            !column.primaryKey &&
            !column.references &&
            !column.flag &&
            !column.allowed?.length &&
            /int|numeric|decimal|real|double|float/i.test(column.type) &&
            !isMoney(column) &&
            !UNITS.some(([test]) => test.test(column.name)) &&
            !/(^|_)year$/i.test(column.name)
          );
        };
        const facts = (section.paths ?? []).filter((path) => !named.has(path.split('.')[0]) && !bare(path));
        /* A header with nothing to say is the served default page's way of
           holding a name-only record's name (pageAnatomy.ts); written, a
           header says a status or facts, so the scaffold leaves it out. */
        if (!section.status && !facts.length) continue;
        sections.push(call('header', { ...(section.status ? { status: section.status } : {}), ...(facts.length ? { facts } : {}) }));
      } else if (section.kind === 'fields' && section.presentation === 'summary') {
        sections.push(call('fields', section.paths ?? []));
      } else if (section.kind === 'fields' && section.presentation === 'card') {
        const [reference, ...rest] = section.paths ?? [];
        sections.push(
          call(
            'card',
            section.title ?? '',
            reference,
            rest.map((p) => p.slice(reference.length + 1)),
          ),
        );
      } else if (section.kind === 'fields') {
        sections.push(
          call('fields', section.paths ?? [], {
            title: section.title,
            /* A rail in the aside and a summary in the main column are what fields() draws unasked. */
            ...(section.presentation === 'properties' && section.region === 'aside'
              ? {}
              : section.presentation
                ? { presentation: section.presentation }
                : { columns: section.columns }),
            ...(section.region ? { region: section.region } : {}),
          }),
        );
      } else if (section.kind === 'list' && section.presentation === 'card' && anatomy.current) {
        const now = anatomy.current;
        sections.push(
          call('current', now.title, now.from, now.whose, {
            ...(now.query ? { query: now.query } : {}),
            ...(now.sort ? { sort: now.sort } : {}),
            ...(now.show.length ? { show: now.show } : {}),
          }),
        );
      } else if (section.kind === 'list') {
        const pick = anatomy.related.find((list) => list.from === section.from && list.whose === section.path)!;
        sections.push(
          call('related', pick.title ?? byId.get(section.from)?.label ?? humanName(section.from), section.from, section.path, {
            ...(pick.show.length ? { show: pick.show } : {}),
            ...(pick.sort ? { sort: pick.sort } : {}),
          }),
        );
      } else if (section.kind === 'history') {
        /* Untitled it says "History" in the reader's language, and it stands in the aside, eight writes at first. */
        sections.push(section.region === 'aside' ? call('history') : call('history', undefined, { region: 'main' }));
      }
    }
  }
  return call('page', info.table.name, sections, { listTabs: true });
}

export function scaffoldApp(physicalSchema: DatabaseSchema, opts: ScaffoldOptions = {}): Scaffolded {
  const catalog = draftCatalog(opts.sources?.[0]?.schema ?? physicalSchema, opts);
  /* SQLite keeps a date as text: a column named for one is declared one (`types`), so the draft — and the App — read it
     as a date from the first run: windows, a trend by month, a due date said from today. */
  const dates = opts.sources?.length ? [] : textDates(catalog.schema);
  const schema = withDeclaredDates(catalog.schema, dates);
  type Shaped = { joins: Array<{ table: { id: string } }> };
  const joinIds = new Set((describeSchema(schema) as unknown as Shaped).joins.map((j) => j.table.id));
  const wanted = opts.tables?.length
    ? opts.tables.map((name) => catalog.lookup(String(name)) ?? String(name))
    : schema.tables
        .filter((tb) => !tb.isView && !joinIds.has(tb.id) && !MIGRATION_TABLES.test(catalog.physical(tb.name).name))
        .map((tb) => tb.name);
  const tables = wanted
    .map((want) => schema.tables.find((tb) => tb.name === want || tb.id === want))
    .filter((tb): tb is TableMeta => Boolean(tb));
  const viewKeys = new Set(['overview']);
  setEmptyColumns(opts.emptyColumns ?? new Set());
  /* A table whose own name another drafted source also has says whose it is. */
  const locals = new Map<string, number>();
  for (const table of tables) locals.set(localName(table.name), (locals.get(localName(table.name)) ?? 0) + 1);
  const qualifierOf = (table: TableMeta) => {
    const source = catalog.physical(table.name).source;
    return source && (locals.get(localName(table.name)) ?? 0) > 1 ? source : undefined;
  };
  const described = tables.map((table) => describe(schema, table, viewKeys, qualifierOf(table)));
  const writable = (info: TableInfo) => {
    const source = catalog.physical(info.table.name).source;
    return source ? opts.sources?.find((s) => s.name === source)?.writable === true : opts.writable === true;
  };
  /* A machine moves records, and nothing moves over a read-only connection: there the status is a tab strip. */
  for (const info of described) if (!writable(info)) info.machine = undefined;
  /* A table that only ever belongs to others — an order's lines, a product's
     stock in each warehouse — is read on its parent's page, not from the menu:
     nothing points at it, it must point at a parent, and it is named as a part
     (`_line`, `_item`) or is little more than the references that join it. A
     list the caller asked for by name is always drafted. */
  const pointedAt = (info: TableInfo) => described.some((other) => [...other.refs.values()].some((ref) => ref.target.id === info.table.id));
  const partOf = (info: TableInfo) => {
    if (opts.tables?.length || pointedAt(info)) return false;
    const required = [...info.refs.keys()].filter((column) => info.table.columns.find((c) => c.name === column)?.nullable === false);
    if (!required.length) return false;
    const own = info.table.columns.filter((c) => !c.primaryKey && !info.refs.has(c.name) && !opaque(c));
    return (
      /(^|_)(line|lines|item|items|entry|entries|detail|details|allocation|allocations)$/i.test(info.table.name) ||
      (required.length >= 2 && own.length <= 2)
    );
  };
  const parts = new Set(described.filter(partOf));
  const infos = described.filter((info) => !parts.has(info));

  /* The main tables — the ones a record page and a card on the Overview are
     for. The hero is the busiest dated table, the one the others exist to
     serve; the rest are those other tables point at — a record page is for
     the records pointing at it — less the lookups (a code and a name). */
  const incoming = (info: TableInfo) =>
    described.filter((other) => [...other.refs.values()].some((ref) => ref.target.id === info.table.id)).length;
  const lookup = (info: TableInfo) => info.table.columns.filter((c) => !c.primaryKey && !opaque(c)).length <= 2;
  /* A record page opens one row by its key: a table without a primary key has
     no row to open, so it is listed and never paged — nor the hero the
     Overview is about. */
  const keyed = (info: TableInfo) => primaryKey(info.table).length > 0;
  const bySize = [...infos]
    .filter(keyed)
    .sort((a, b) => (b.table.approxRows ?? 0) - (a.table.approxRows ?? 0) || incoming(b) - incoming(a));
  /* Work that moves through states is what the rest exist to serve: over an empty database, it leads. */
  const hero =
    bySize.find((info) => info.machine && info.date && !lookup(info) && info.table.approxRows === bySize[0].table.approxRows) ??
    bySize.find((info) => info.date && !lookup(info)) ??
    bySize.find((info) => info.machine && !lookup(info)) ??
    bySize.find((info) => !lookup(info)) ??
    bySize[0];
  const main = infos
    .filter(keyed)
    .filter((info) => info === hero || (!lookup(info) && incoming(info) > 0))
    .sort(
      (a, b) =>
        Number(b === hero) - Number(a === hero) ||
        incoming(b) + (b.status ? 1 : 0) - (incoming(a) + (a.status ? 1 : 0)) ||
        (b.table.approxRows ?? 0) - (a.table.approxRows ?? 0),
    )
    .slice(0, 4);

  /* Resources: the record's noun where the table's name would not say it,
     and display rules guessed from names, types and CHECK vocabularies —
     guesses an author deletes in a second and would have typed for an hour. */
  /* Who signs in: the staff table — mechanics, agents, employees — with an email to sign in by. Its rows are the people
     `me` names (auth.me), so a reference to it is someone's work, and that work is their "My …" queue. */
  const people = described.filter(keyed).find((info) => staffTable(info.table) !== undefined);
  const peopleEmail = people ? staffTable(people.table) : undefined;
  /* A brief's command that moves a status its table's machine already draws takes that verb over: the machine names the
     command (`confirmBooking: 'confirmed'`) instead of the draft offering a second button for the same step. */
  const verbs = new Set<string>();
  /* What the brief asked for that the draft does not do, said in the README: never dropped without a word. */
  const notDrafted: string[] = [];
  for (const command of opts.brief?.commands ?? []) {
    const machine = described.find((info) => info.table.name === command.table)?.machine;
    const to = machine ? command.set[machine.column] : undefined;
    const drawn = to === undefined ? undefined : machine!.verbs.find((candidate) => candidate.to === to);
    if (!drawn) {
      /* Back to where the work begins (a check-in: `on_loan` to `available`): no step leads into the first state, so the
         command had none, and its button was drawn and refused every time. It is a step of its own, from the states its
         condition names. */
      if (to === undefined || !machine!.states.includes(to)) continue;
      const back = statesNamed(command.when, machine!.column, machine!.states)?.filter((state) => state !== to);
      if (back?.length) {
        machine!.verbs.push({ verb: command.id, from: back, to, stamps: [] });
        verbs.add(command.id);
      } else
        notDrafted.push(
          `\`${command.id}\` moves ${machine!.column} to \`${to}\`, and the brief does not say from where: name the states it leaves in \`machine()\` (resources), or its button is refused.`,
        );
      continue;
    }
    /* A second command into the same state (`triage` and `assignSpecialist`, both to `triaged`) is a second verb beside
       the first, from the same states: renaming the one verb again left the first command with no step and no button. */
    let verb = drawn;
    if (verbs.has(drawn.verb)) {
      verb = { ...drawn, from: [] };
      machine!.verbs.splice(machine!.verbs.findLastIndex((candidate) => candidate.to === to) + 1, 0, verb);
    }
    verb.verb = command.id;
    /* A command asks what it needs through its own input and writes its own stamps: a fixed move's `reason` and
       `set` on the verb are refused beside one (appMachine.ts), so the draft leaves both to the handler. */
    if (verb.reason || verb.stamps.length)
      notDrafted.push(
        `\`${command.id}\` is a command, so the machine no longer ${[verb.reason ? `asks its reason (\`${verb.reason}\`)` : '', verb.stamps.length ? `stamps ${verb.stamps.map((stamp) => `\`${stamp}\``).join(', ')}` : ''].filter(Boolean).join(' or ')}: the handler in \`commands.ts\` does.`,
      );
    verb.reason = undefined;
    verb.stamps = [];
    /* Where the brief says the step starts (`status = shipped or delivered`), the verb leaves each of those states:
       the vocabulary's order alone drew one edge and dropped the other. */
    const from = statesNamed(command.when, machine!.column, machine!.states);
    if (from === undefined && command.when)
      notDrafted.push(`\`${command.id}\`: its condition "${command.when}" is on the command, not drawn as edges of the machine.`);
    /* Added to the edges the vocabulary's order drew, never taken from them: a state left with no step out would not
       be a machine, and the command's own `when` already keeps the step to where the brief put it. */
    for (const state of from ?? []) if (state !== to && !verb.from.includes(state)) verb.from.push(state);
    /* A second verb leaves the states its own condition names, since the first already leads out of the drawn ones;
       with no condition the draft can read, the same states as the first. */
    if (!verb.from.length) verb.from.push(...drawn.from);
    verbs.add(command.id);
  }
  for (const command of opts.brief?.commands ?? [])
    if (command.refuse?.length)
      notDrafted.push(
        `\`${command.id}\` refuses until its ${command.refuse.length === 1 ? 'rule is' : `${command.refuse.length} rules are`} written: each is a TODO line in \`commands.ts\`.`,
      );
  if (opts.brief?.commands?.length)
    notDrafted.push(
      'What a command asks the person (a carrier, a reason, a quantity): a brief names no inputs, so each stub runs at one click. Give it an `input` in `commands.ts`.',
    );
  /* The columns a brief's command writes on a table with no machine for it: a role that edits that table in place
     must say which columns it edits (command-and-edit), so the draft says every column but the command's. */
  const commanded = new Map<string, { columns: string[]; held: Set<string> }>();
  for (const command of opts.brief?.commands ?? []) {
    if (verbs.has(command.id)) continue;
    const info = described.find((candidate) => candidate.table.name === command.table);
    if (!info) continue;
    const entry = commanded.get(command.table) ?? {
      columns: info.table.columns.filter((column) => !column.primaryKey).map((column) => column.name),
      held: new Set<string>(),
    };
    for (const column of Object.keys(command.set)) entry.held.add(column);
    commanded.set(command.table, entry);
  }
  const resources: Record<string, Record<string, unknown>> = {};
  /* Each list's tabs, by the segments its resource declares for them. */
  const tabsOf = new Map<TableInfo, string[]>();
  /* The work still open on a table with a machine, declared once where the Overview first counts it. */
  const opened = new Map<TableInfo, string>();
  const openSegment = (info: TableInfo) => {
    let name = opened.get(info);
    if (name === undefined) {
      const resource = resources[info.table.name];
      name = segmentNameFor(info, resource, 'open', 'still_open');
      declareSegment(resource, name, `${info.machine!.column} is open`);
      opened.set(info, name);
    }
    return name;
  };
  const describedById = new Map(described.map((info) => [info.table.id, info]));
  const lineTotals = new Map(described.flatMap((info) => (lineTotalOf(info) ? [[info, lineTotalOf(info)!] as const] : [])));
  for (const info of described) {
    const display: Record<string, unknown> = {};
    const labels: Record<string, string> = {};
    /* Money, a percentage, a due date, a vocabulary's tones, a person's disc: the platform infers each at runtime
       (displayDefaults.ts), so the scaffold writes none of them. What it still writes is what a convention cannot
       say: the caption a unit leaves ("Duration", not "Duration minutes"), and a main table's mark. */
    for (const c of info.table.columns) {
      if (info.refs.has(c.name) || c.primaryKey || columnKind(c.type ?? '') !== 'number' || c.flag) continue;
      const unit = UNITS.find(([test]) => test.test(c.name));
      const rest = unit ? c.name.replace(unit[0], '') : '';
      if (rest) labels[c.name] = humanName(rest);
    }
    /* The name drawn as what it names: a main table's row led by its mark in a square tinted by its state — a list
       of things, not of rows. (A person's initials and email are the platform's convention.) */
    const title = labelColumn(info.table);
    const named = title !== undefined && nameKind(info.table) === 'strong' && !isPeople(info.table);
    const toned = info.status?.allowed?.length && vocabularyTones(info.status.allowed);
    if (named && toned && main.includes(info) && info.icon !== 'table' && info.icon !== 'users' && info.icon !== 'user') {
      display[title] = { icon: { mark: info.icon, toneOf: info.status!.name } };
    }
    /* A row with no name of its own is said by its noun and key ("Purchase
       order #3") — the App's default, written out where a sample found the
       would-be name empty, since the catalog alone would still choose it. */
    const recordLabel = recordLabelFor(info, describedById);
    const form = formFor(info, describedById);
    /* A name the catalog qualified (two schemas' `partner`) is pinned to its
       table, so it holds whatever else the database comes to hold. */
    const physical = catalog.physical(info.table.name);
    const pinned = physical.name !== localName(info.table.name);
    /* Edited where the connection takes writes — the person said so in its config. A resource reads by default and the
       validator refuses an 'access' of 'read', so a read-only table says nothing, with or without sign-in. */
    const access = writable(info) ? 'write' : undefined;
    const line = lineTotals.get(info);
    const types = Object.fromEntries(dates.filter((date) => date.table === info.table.id).map((date) => [date.column, date.as]));
    const computed = line ? { [line.name]: call('computed.number', line.expression) } : undefined;
    /* Where a short vocabulary says how the work divides, each of its words is a segment its list tabs by. */
    const segments: Record<string, unknown> = {};
    if (info.status?.allowed)
      tabsOf.set(
        info,
        info.status.allowed.map((v) => {
          const name = segmentNameFor(info, { computed, segments }, v);
          declareSegment({ segments }, name, `${info.status!.name} = ${v}`, vocabularyWord(v));
          return name;
        }),
      );
    resources[info.table.name] = {
      ...(pinned ? { physical: physical.id } : {}),
      ...(access ? { access } : {}),
      ...(info.noun ? { noun: info.noun } : {}),
      ...(recordLabel ? { recordLabel } : {}),
      ...(Object.keys(types).length ? { types } : {}),
      ...(Object.keys(labels).length ? { labels } : {}),
      ...(Object.keys(display).length ? { display } : {}),
      ...(computed ? { computed } : {}),
      ...(Object.keys(segments).length ? { segments } : {}),
      ...(info.machine ? { machine: machineCall(info.machine) } : {}),
      ...(form ? { form } : {}),
    };
  }

  /* A reference whose target's name may be empty (a bike's optional serial number) shows the target's own words
     instead (its model), so a list never has a column of blanks. */
  const byTable = new Map(described.map((info) => [info.table.id, info]));
  for (const info of described) {
    info.show = info.show.map((path) => {
      if (!path.includes('.')) return path;
      const column = path.slice(0, path.indexOf('.'));
      const ref = info.refs.get(column);
      const target = ref && byTable.get(ref.target.id);
      const named = ref && ref.target.columns.find((c) => c.name === path.slice(column.length + 1));
      const words = target ? ownWords(target) : [];
      return named?.nullable && words.length ? `${column}.${words.at(-1)}` : path;
    });
  }

  /* The list views: named, iconed, projected, filtered and — where a short
     vocabulary says how the work divides — tabbed, All last. */
  const lists: Record<string, Call> = {};
  for (const info of infos) {
    const { table } = info;
    const filters: string[] = [];
    for (const c of table.columns) if (c.allowed?.length && filters.length < 2) filters.push(c.name);
    for (const [column] of info.refs) if (filters.length < 3) filters.push(column);
    for (const c of table.columns) if (columnKind(c.type ?? '') === 'boolean' && filters.length < 4) filters.push(c.name);
    if (info.date && filters.length < 4) filters.push(info.date.name);
    /* The work's states in their order, then All, as every sample App's
       lists run: a list opens on its first state, the work to do now. */
    const named = tabsOf.get(info);
    const tabs = named ? [...named, { label: 'All' }] : undefined;
    lists[info.key] = call('listView', info.label, table.name, {
      icon: info.icon,
      ...(info.show.length ? { show: info.show } : {}),
      ...(filters.length ? { filters } : {}),
      ...(info.date ? { sort: `${info.date.name} desc` } : {}),
      ...(tabs ? { tabs, tabCounts: true } : {}),
      /* A quiet first status need not mean an empty table. Tabbed lists use the kit's per-status and All messages. */
      ...(!tabs && main.includes(info)
        ? { empty: { title: `No ${info.many} yet`, ...(writable(info) ? { description: `Add the first ${info.one} with New.` } : {}) } }
        : {}),
    });
  }

  /* The work that is the signed-in person's: the busiest table that names a staff member, narrowed to `me` — and, with
     a machine, to what is still open — first in the menu after the Overview. */
  let mine: { key: string; info: TableInfo } | undefined;
  if (people) {
    const ASSIGNED = /(assign|owner|handler|responsible|worker|staff|employee|technician|mechanic|agent|rep)/i;
    for (const info of [...(hero ? [hero] : []), ...main, ...infos]) {
      if (info === people || !keyed(info)) continue;
      const refs = [...info.refs].filter(([, ref]) => ref.target.id === people.table.id);
      if (!refs.length) continue;
      const [column] = refs.find(([name]) => ASSIGNED.test(name)) ?? refs[0];
      const open = info.machine ? ` and ${info.machine.column} is open` : '';
      const due = info.table.columns.find((c) => DUE.test(c.name));
      const key = keyFor(`my ${info.many}`, viewKeys);
      const resource = resources[info.table.name];
      const segment = segmentNameFor(info, resource, 'mine', `my_${info.many}`);
      declareSegment(resource, segment, `${column} = me${open}`);
      lists[key] = call('listView', `My ${info.many}`, info.table.name, {
        icon: info.icon,
        query: segment,
        show: info.show.filter((path) => path !== column && !path.startsWith(`${column}.`)),
        sort: due ? `${due.name} asc` : info.date ? `${info.date.name} desc` : undefined,
        empty: { title: `No ${open ? 'open ' : ''}${info.many} of yours` },
      });
      if (!due && !info.date) delete (lists[key].args[2] as Opts).sort;
      mine = { key, info };
      break;
    }
  }

  /* The Overview: a count per main table; how the work flows through its
     states, as steps in their order where a status has three to six; how it
     trends by month and divides into its kinds, as a pair of charts; and its
     newest rows — the screen an ops App opens on. Over an empty database
     it opens on its first run instead: add the first record of each main
     table, the ones others point at first, since a row needs its parent. */
  let overview: Call | undefined;
  if (main.length) {
    const width = main.length === 2 || main.length === 4 ? 'half' : 'third';
    const needs = (info: TableInfo) =>
      [...info.refs.values()].filter((ref) => main.some((other) => other !== info && other.table.id === ref.target.id)).length;
    const order = [...main].sort((a, b) => needs(a) - needs(b));
    /* The first run asks for records, so only where they can be added. */
    const addable = order.filter(writable);
    const sections: Call[] = [
      ...(addable.length
        ? [
            call(
              'firstRun',
              'Get started',
              addable.map((info, index) => {
                const earlier = addable
                  .slice(0, index)
                  .filter((parent) => [...info.refs.values()].some((ref) => ref.target.id === parent.table.id));
                return {
                  label: `Add your first ${info.one}`,
                  to: info.key,
                  ...(earlier.length ? { description: `Related lists: ${earlier.map((parent) => parent.label).join(', ')}` } : {}),
                };
              }),
            ),
          ]
        : []),
      /* A table with a machine counts the work still open: the done and the called-off are history. */
      ...main.map((info) =>
        info.machine
          ? call('metric', `Open ${info.many}`, `${info.table.name}.${openSegment(info)}`, { width })
          : call('metric', info.label, info.table.name, { width }),
      ),
    ];
    const divided = main.find((info) => info.status) ?? main.find((info) => info.vocab);
    const monthly = main.find((info) => info.date);
    const by = divided?.status ?? divided?.vocab;
    /* Steps draw every value of the vocabulary, five to a row at a desk beside the side menu; a longer one is bars. */
    /* Where two lists read one table (the rent roll and "My …"), a group is a link to the whole one: said, since check
       asks which when it is not (drill-ambiguous). */
    const opens = (info: TableInfo): Opts => (mine?.info === info ? { to: info.key } : {});
    const flows = divided?.status && by === divided.status && (by.allowed?.length ?? 0) >= 3 && (by.allowed?.length ?? 0) <= 5;
    /* Charts pair across a row: an odd one out takes the newest rows beside it. */
    const halves: Call[] = [];
    if (divided && by) {
      const title = `${divided.label} by ${humanName(by.name).toLowerCase()}`;
      if (flows) sections.push(call('breakdown', title, divided.table.name, by.name, { shape: 'steps', ...opens(divided) }));
      else halves.push(call('breakdown', title, divided.table.name, by.name, { width: 'half', ...opens(divided) }));
    }
    if (monthly) {
      halves.push(
        call('chart', `${monthly.label} by month`, monthly.table.name, `month ${monthly.date!.name}`, {
          curve: 'smooth',
          width: 'half',
          ...opens(monthly),
        }),
      );
    }
    /* A second vocabulary — a kind, a channel, a priority — as shares of the whole, never the one the flow already said. */
    const kinds = main
      .flatMap((info) => vocabColumns(info.table).map((column) => ({ info, column })))
      .find(({ info, column }) => !column.flag && !(info === divided && column === by) && (column.allowed?.length ?? 0) <= 6);
    if (kinds) {
      halves.push(
        call('chart', `${kinds.info.label} by ${humanName(kinds.column.name).toLowerCase()}`, kinds.info.table.name, kinds.column.name, {
          shape: 'donut',
          total: kinds.info.label.slice(0, 40),
          width: 'half',
          ...opens(kinds.info),
        }),
      );
    }
    const newest = Boolean(hero?.date && hero.show.length);
    /* With nothing to stand beside it, an odd chart takes the row. */
    if (halves.length % 2 === 1 && !newest) {
      const [last] = halves.splice(-1);
      halves.push(call(last.fn, ...last.args.slice(0, -1), { ...(last.args.at(-1) as Opts), width: 'full' }));
    }
    sections.push(...halves);
    if (hero?.date && hero.show.length) {
      const beside = halves.length % 2 === 1;
      sections.push(
        call('rows', `Newest ${hero.many}`, hero.table.name, {
          /* Half a row has room for three columns at a desk; the rest would be left out (design lint's dashboard-columns). */
          show: hero.show.slice(0, beside ? 3 : 4),
          sort: `${hero.date.name} desc`,
          limit: 6,
          width: beside ? 'half' : 'full',
        }),
      );
    }
    overview = call('dashboard', 'Overview', sections, { icon: 'gauge' });
  }

  /* What a record's summary counts: how many of each drafted table point at
     it, and what their money adds up to — through one single-column
     reference each, so there is no `whose` to guess, and never a name one of
     its columns already has. A composite key to the same table (a line keyed
     by its order and its tenant) is a second reference the rollup would find,
     so then the draft names the single one with `whose`. */
  const rolled = new Map<string, Record<string, Call>>();
  for (const info of main) {
    const found: Record<string, Call> = {};
    const free = (name: string) =>
      /^[a-z_][a-z0-9_]*$/.test(name) &&
      !info.table.columns.some((c) => c.name === name) &&
      !Object.hasOwn(found, name) &&
      !Object.hasOwn((resources[info.table.name].segments as object | undefined) ?? {}, name);
    for (const child of described) {
      if (child === info || Object.keys(found).length >= 4) continue;
      const single = [...child.refs].filter(([, ref]) => ref.target.id === info.table.id);
      if (single.length !== 1) continue;
      const pointing = schema.foreignKeys.filter((fk) => fk.from.table === child.table.id && fk.to.table === info.table.id).length;
      const whose = pointing > 1 ? [{ whose: single[0][0] }] : [];
      const counted = child.many
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      if (free(counted)) found[counted] = call('rollup.count', child.table.name, ...whose);
      /* What its lines come to: the sum of each line's quantity times its price, named for what the lines are. */
      const line = lineTotals.get(child);
      if (line) {
        const own = info.one.toLowerCase().replace(/[^a-z0-9]+/g, '_');
        const total = `${counted.startsWith(`${own}_`) ? counted.slice(own.length + 1) : counted}_total`;
        if (free(total)) found[total] = call('rollup.sum', child.table.name, line.name, ...whose);
        continue;
      }
      /* A sum only of what adds up: a line's amount, never its unit price, nor a 0/1 flag named like money ("paid"). */
      const money = child.table.columns.find(
        (c) => columnKind(c.type ?? '') === 'number' && SUMMED.test(c.name) && !c.flag && !c.primaryKey && !child.refs.has(c.name),
      );
      if (money && free(money.name)) found[money.name] = call('rollup.sum', child.table.name, money.name, ...whose);
    }
    if (!Object.keys(found).length) continue;
    rolled.set(info.table.name, found);
    const resource = resources[info.table.name];
    resource.rollups = found;
    // A sum of money is money at runtime (displayDefaults.ts): nothing to write.
  }
  /* The pages read the rollups as the served catalog will, by name. */
  const withDrafted: DatabaseSchema = {
    ...schema,
    tables: schema.tables.map((table) =>
      rolled.has(table.name)
        ? {
            ...table,
            rollups: Object.fromEntries(
              Object.keys(rolled.get(table.name)!).map((name) => [name, { fn: 'count' as const, via: '', type: 'integer' }]),
            ),
          }
        : table,
    ),
  };
  const pageKeys = new Set<string>();
  /* A page for every main table and every table others point at — a
     property with its units, not only the payments that are busiest. */
  const paged = [...main, ...infos.filter((info) => !main.includes(info) && keyed(info) && !lookup(info) && incoming(info) > 0)];
  const pages = paged.map((info) => ({
    key: keyFor(info.table.name, pageKeys),
    info,
    page: recordPage(info, described, withDrafted, resources[info.table.name].recordLabel as string | undefined),
  }));

  const name = opts.name?.trim() || headingOf(humanName(databaseName(schema.label)) || 'App');
  const id = keyFor(name, new Set()) || 'app';
  const viewsTree: Record<string, unknown> = {
    ...(overview ? { overview: new Ref('overview', overview) } : {}),
    ...(mine ? { [mine.key]: lists[mine.key] } : {}),
    ...lists,
  };
  /* The nav leads with the Overview and the main tables, the rest after in
     the schema's order — or exactly the order the caller chose. A menu longer
     than a glance folds the rest into groups: the records, then the lookups
     they are filed under. */
  const others = infos.filter((info) => !main.includes(info) && !paged.includes(info));
  const flat = opts.tables?.length
    ? Object.keys(viewsTree)
    : [...(overview ? ['overview'] : []), ...paged.map((info) => info.key), ...others.map((info) => info.key)];
  /* The top bar holds about seven: past that, the pages beyond the main
     tables fold in with the other records. */
  const grouped = (open: TableInfo[], folded: TableInfo[]) => [
    ...(overview ? ['overview'] : []),
    ...open.map((info) => info.key),
    ...navGroups([...folded, ...others.filter((info) => !lookup(info))], others.filter(lookup)),
  ];
  const roomy = grouped(paged, []);
  const nav: unknown[] =
    /* The "My …" list joins the bar below, so it is counted here: six rooms and it are seven, a flat menu too long. */
    opts.tables?.length || flat.length + (mine && !flat.includes(mine.key) ? 1 : 0) <= 6
      ? flat
      : /* Only where folding the rest made a group: every table with a page of its own leaves `roomy` as flat as it was. */
        roomy.length < flat.length && roomy.length <= 7
        ? roomy
        : grouped(
            main,
            paged.filter((info) => !main.includes(info)),
          );
  if (mine && !nav.includes(mine.key)) nav.splice(overview ? 1 : 0, 0, mine.key);
  /* Every table a main one with a page of its own: nothing above folded, and seven rooms in a row is the flat menu
     the design check names (default-shell). The first four stay on the bar and the rest fold behind them. */
  if (!opts.tables?.length && nav.length > 6 && nav.every((entry) => typeof entry === 'string')) {
    const keys = nav as string[];
    const kept = keys.slice(0, (overview ? 1 : 0) + (mine ? 1 : 0) + 3);
    const rest = keys.slice(kept.length).flatMap((key) => infos.filter((info) => info.key === key));
    const folded: unknown[] = [...kept, ...navGroups(rest, [])];
    (nav as unknown[]).splice(0, nav.length, ...folded);
  }
  /* Without an overview of its own, the App names no home and starts on the one inferred from its main table (appOverview.ts). */
  const home = overview ? 'overview' : undefined;
  /* The brief's commands: a button on the record that runs each by id. The resource is written to, or the verb
     would refuse in front of the person it was drawn for. */
  for (const command of opts.brief?.commands ?? []) {
    const resource = resources[command.table];
    if (!resource || verbs.has(command.id)) continue;
    (resource.actions ??= {} as Record<string, unknown>) as Record<string, unknown>;
    (resource.actions as Record<string, unknown>)[command.id] = call('action', command.label, { command: command.id });
  }
  /* A look, a mark and a shell of its own: an App left in the default look
     with a flat menu reads as unstyled. The top menu, not the side, even for
     many tables: a record page's anatomy is a summary of up to four figures
     and tabs of four columns beside the aside, and at 1280 the side menu
     leaves the main column 538px — three figures and four short columns, the
     fourth figure wrapping until about 1480px (docs/design.md, "The aside is
     a budget"). The menu is folded short above, so it fits a bar. */
  const ui = {
    logo: opts.brief?.logo ?? (hero ? (hero.icon === 'table' ? 'stack' : hero.icon) : 'stack'),
    /* Lumen is a new App's look, and one of its palettes over it, both written out so each is the author's to
       see and change: an App left in a look's own colour is every App on that look (`unbranded`, designLint.ts).
       The framework's built-in default stays Workshop for an App that names no look; only a draft starts here. */
    theme: { preset: opts.brief?.theme ?? 'lumen', palette: draftPalette(name) },
    shell: { placement: 'top' },
  };
  const pagesTree = Object.fromEntries(pages.map(({ key, page }) => [key, new Ref(identifier(key, 'Page'), page)]));
  const appTree: Record<string, unknown> = {
    id,
    name,
    /* A phone's bar and an installed icon cut a long name short (short-name): its first words that fit, the author's to change. */
    ...(name.length > SHORT_NAME_MAX && shortNameOf(name) ? { shortName: shortNameOf(name) } : {}),
    ...(opts.sources?.length
      ? {
          sources: Object.fromEntries(
            opts.sources.map((source, i) => [
              source.name,
              {
                connection: source.connection,
                ...(source.scope ? { schema: source.scope } : {}),
                ...(i === 0 && (opts.sources?.length ?? 0) > 1 ? { default: true } : {}),
              },
            ]),
          ),
        }
      : opts.connection
        ? { connection: opts.connection }
        : {}),
    ...(opts.brief?.roles?.length
      ? {
          auth: authFromBrief(
            opts.brief.roles,
            people && peopleEmail ? { table: people.table.name, column: peopleEmail } : undefined,
            commanded,
          ),
        }
      : people && peopleEmail
        ? { auth: authFor(people, peopleEmail, described.filter(writable)) }
        : {}),
    resources: new Ref('resources', resources),
    views: new Ref('views', viewsTree),
    ...(pages.length ? { pages: new Ref('pages', pagesTree) } : {}),
    ...(home ? { home } : {}),
    nav,
    ui,
  };
  const app = evaluate(appTree) as Record<string, unknown>;

  /* Eat the cooking: a draft the validator rejects is a bug here, not a
     chore for the caller. */
  const problems: string[] = [];
  let served = schema;
  /* The record tab words `mistri check` types (RecordTabs): read off the parsed App, or the first check rewrites the file. */
  let tabsOver: ((typed: DatabaseSchema) => Record<string, string[]>) | undefined;
  try {
    /* A brief's commands are written beside the App by the caller, which this check cannot load: it validates the
       App without their buttons, and `mistri check` validates them with the module. */
    const asked = new Set((opts.brief?.commands ?? []).map((command) => command.id));
    const parsed = parseAppConfig(asked.size ? withoutCommandActions(app, asked) : app, 'the scaffold');
    problems.push(...appRollupRules(parsed, schema).problems);
    served = withRollups(parsed, schema);
    for (const [key, view] of Object.entries(resolveViews(parsed, served))) if (view.error) problems.push(`view "${key}": ${view.error}`);
    problems.push(...resolveResources(parsed, schema).problems);
    problems.push(...appTransitionRules(parsed, schema).problems);
    problems.push(...appFileRules(parsed, schema, { strict: true }).problems);
    problems.push(...appTagRules(parsed, schema).problems);
    problems.push(...appCoverRules(parsed, schema).problems);
    problems.push(...resolveDisplay(parsed, served).warnings);
    const parsedPages = parseAppPages(app, 'the scaffold');
    for (const page of parsedPages) {
      const checked = validatePage(served, page);
      if (checked.error) problems.push(`page "${page.name}": ${checked.error}`);
    }
    tabsOver = (typed) => recordTabWordsByView(parsed, parsedPages, typed);
  } catch (err) {
    problems.push((err as Error).message);
  }

  /* The types are what the App serves, its declared resources, as
     `mistri check --app` writes them: a table declared later is typed at
     the next check, which loads the App before it typechecks it. */
  const declared = new Set(schema.tables.filter((table) => Object.hasOwn(resources, table.name)).map((table) => table.id));
  const typed = accessibleSchema(served, { readable: declared, writable: declared });
  const recipe = recipeFor(described, hero, people);
  return {
    app,
    problems,
    recipe,
    files: projectFiles({
      recipe,
      people: people && peopleEmail ? { label: people.label.toLowerCase(), email: peopleEmail } : undefined,
      appTree,
      viewsTree,
      overview,
      pages,
      resources,
      name,
      id,
      typed,
      connections: opts.connections,
      database: opts.database,
      tabs: tabsOver?.(typed),
      notDrafted,
    }),
  };
}

/* ---------- the files ---------- */

function projectFiles(args: Parameters<typeof renderProjectFiles>[0]): Record<string, string> {
  return renderProjectFiles(args, {
    render: (value, indent, lead = 0) => render(value, indent, lead),
    helpersIn,
    isRef: (v) => v instanceof Ref,
    makeRef: (name) => new Ref(name, undefined),
  });
}

/* ---------- on disk ---------- */

/** What --scaffold-app wrote, for the CLI's report. */
interface WrittenScaffold {
  dir: string;
  name: string;
  written: string[];
  /** Project files that already stood and were left as they were. */
  kept: string[];
  /** Why package.json was not written, when it was not. */
  packageNote?: string;
  navCount: number;
  pageCount: number;
  problems: string[];
  recipe: Recipe;
}

/**
 * Draft an App and put it on disk — the write half of --scaffold-app, kept
 * beside the drafting brain so the CLI block stays a front door. Refusals
 * throw with the fix named, before anything is written: an App file already
 * standing is someone's work, and the loader refuses a directory holding two
 * manifests, so the scaffold must never create that state.
 *
 * Inside a mistri checkout no package.json is written: a package of its
 * own would hide the workspace's packages, and `@mistriwork/mistri/app` would stop
 * resolving for the very examples-style App the docs describe.
 */
export async function writeScaffold(schema: DatabaseSchema, dir: string, opts: ScaffoldOptions = {}): Promise<WrittenScaffold> {
  const { app, files, problems, recipe } = scaffoldApp(schema, opts);
  const standing = [...Object.keys(files).filter((file) => !PROJECT_FILES.has(file)), 'app.json', 'app.mjs'].filter((file) =>
    existsSync(join(dir, file)),
  );
  if (standing.length) {
    throw new Error(
      `${standing.map((file) => join(dir, file)).join(', ')} already exist${standing.length === 1 ? 's' : ''} — ` +
        'scaffolding refuses to overwrite an App. Move it aside, or choose a new directory.',
    );
  }
  let packageNote: string | undefined;
  if (CHECKOUT_NAMES.has(packageScope(dir) ?? '')) {
    delete files['package.json'];
    delete files['.oxfmtrc.json'];
    packageNote = "inside the mistri checkout, where @mistriwork/mistri/app resolves to the workspace's own package, so no package.json";
  }
  const written: string[] = [];
  const kept: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    const path = join(dir, file);
    if (existsSync(path)) {
      kept.push(file);
      continue;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    written.push(file);
  }
  /* A package.json that stood is the project's, so it is not rewritten; one that reads the App as CommonJS is said, with the fix. */
  if (kept.includes('package.json')) packageNote = moduleTypeProblem(dir, shownPath) ?? packageNote;
  return {
    dir,
    name: String(app.name),
    written,
    kept,
    packageNote,
    navCount: (app.nav as unknown[]).flatMap((entry) => (typeof entry === 'string' ? [entry] : (entry as { children: unknown[] }).children))
      .length,
    pageCount: Object.keys((app.pages ?? {}) as object).length,
    problems,
    recipe,
  };
}

export const shownPath = (path: string) => {
  const near = relative(process.cwd(), path);
  return !near ? '.' : near.startsWith('..') ? path : near.startsWith('.') ? near : `./${near}`;
};
