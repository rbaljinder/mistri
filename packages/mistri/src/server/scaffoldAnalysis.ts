/**
 * Schema analysis and drafting heuristics for `--scaffold-app`: table
 * descriptions, record labels, recipe classification, auth/brief drafting,
 * navigation grouping, date inference, and New-form generation.
 */
import {
  columnKind,
  labelColumn as schemaLabelColumn,
  primaryKey,
  type ColumnMeta,
  type DatabaseSchema,
  type TableMeta,
} from '@mistriwork/engine/shared/schema.js';
import { autoKey, isRequired } from '@mistriwork/engine/shared/form.js';
import { nounTemplate } from '@mistriwork/engine/shared/recordLabel.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { isMoneyColumn } from '@mistriwork/engine/shared/displayDefaults.js';
import { DUE } from '@mistriwork/engine/shared/dueDate.js';
import { headingOf, pluralOf } from '@mistriwork/engine/shared/appNoun.js';
import { LANGUAGE_WORDS } from '../shared/appSegments.js';
import { draftMachine, machineWrites, type DraftedMachine } from '@mistriwork/engine/server/scaffoldMachine.js';
import { SHORT_NAME_MAX } from '../shared/app.js';
import { inferredFormDefaults } from '../shared/formRules.js';
import type { DeclaredDate } from '../shared/appModel.js';
import {
  SUMMED,
  DATE_PICK,
  VERSION,
  SECRET,
  LONG_TEXT,
  HOUSEKEEPING,
  OPAQUE,
  WORD,
  IRREGULAR_PLURAL,
  MASS,
  spoken,
  singularOf,
  pluralNoun,
  iconFor,
  keyFor,
} from './scaffoldWords.js';
import { call, filled, type Call } from './scaffoldPlan.js';

export interface TableInfo {
  table: TableMeta;
  /** The view key its list opens at. */
  key: string;
  /** What one row is called, mid-sentence; `noun` is written only when the table's name would not say it. */
  one: string;
  many: string;
  noun?: string | { one: string; many: string };
  label: string;
  icon: string;
  /** Single-column references, by column: the target and the column that names its rows. */
  refs: Map<string, { target: TableMeta; label?: string }>;
  /** The column the work divides by — a vocabulary named like a state — which becomes the list's tabs. */
  status?: ColumnMeta;
  /** The life the status vocabulary reads as, when it reads as one. */
  machine?: DraftedMachine;
  /** Any short vocabulary: what the Overview's breakdown falls back to. */
  vocab?: ColumnMeta;
  date?: ColumnMeta;
  show: string[];
}

export interface ScaffoldOptions {
  name?: string;
  /**
   * What a brief (cli/brief.ts) says beyond the schema, which the draft would otherwise infer or leave out: the look,
   * the mark, the roles (which replace the two a staff table gets, and sign-in with them), and the commands' buttons,
   * each an action on its resource that runs the command by id (its module is the caller's file).
   */
  brief?: {
    theme?: string;
    logo?: string;
    roles?: Array<{ id: string; label: string; read: true | string[]; write?: true | string[]; commands: string[] }>;
    commands?: Array<{ id: string; table: string; label: string; set: Record<string, string>; when?: string; refuse?: string[] }>;
  };
  /** The tables to draft a list view of, in nav order. Absent means every non-join, non-view table. */
  tables?: string[];
  /** The configured connection the App binds, when it has a name worth writing. */
  connection?: string;
  /** Every configured connection's name, for the generated `Connections` type. */
  connections?: readonly string[];
  /** How the project reaches its database: a config file its scripts name, or a SQLite file a `mistri.json`
      beside the App names — config paths are relative to the App; CLI SQLite paths are absolute, never a URL with a password. */
  database?: { config: string } | { sqlite: string };
  /** `table.column` pairs, by logical name, a sample of the rows found empty: never a record's name. */
  emptyColumns?: ReadonlySet<string>;
  /** Whether the connection takes writes: a first run that says "Add your first…" over a read-only one invites what it refuses. */
  writable?: boolean;
  /**
   * Several configured connections, drafted as one App with `sources`: the
   * first is the default, whose resources stay bare; the rest are named
   * `source.table`. When given, the schema argument is the first one's.
   */
  sources?: Array<{
    name: string;
    connection: string;
    schema: DatabaseSchema;
    writable?: boolean;
    /** The one schema of its connection this source sees, where one database is drafted as a source per schema. */
    scope?: string;
  }>;
}

/** A key a person would never read: a number or a uuid the database handed out, not a code someone typed. */
const surrogate = (table: TableMeta, column: ColumnMeta) =>
  column.primaryKey &&
  (columnKind(column.type ?? '') === 'number' || /^(id|uuid|guid)$/i.test(column.name) || /uuid/i.test(column.type ?? '')) &&
  table.columns.filter((c) => c.primaryKey).length === 1;

const isMoney = isMoneyColumn;

export const opaque = (column: ColumnMeta) => OPAQUE.test(column.type ?? '') || SECRET.test(column.name) || VERSION.test(column.name);

function dateColumn(table: TableMeta): ColumnMeta | undefined {
  const dated = table.columns.filter((c) => columnKind(c.type ?? '') === 'date' && !HOUSEKEEPING.test(c.name));
  /* A due date is when the work should end, not when it happened: a list sorted by it reads as a plan. */
  const happened = dated.filter((c) => !DUE.test(c.name) && !/(^|_)(due|scheduled|planned|expected|promised)(_|$)/i.test(c.name));
  for (const want of DATE_PICK) {
    const hit = happened.find((c) => want.test(c.name));
    if (hit) return hit;
  }
  return happened[0] ?? dated[0];
}

/** A short CHECK vocabulary of plain words: what a breakdown divides by, and — named like a state — a tab strip. */
export function vocabColumns(table: TableMeta): ColumnMeta[] {
  return table.columns.filter(
    (c) => (c.allowed?.length ?? 0) >= 2 && (c.allowed?.length ?? 0) <= 6 && c.allowed!.every((v) => WORD.test(v)),
  );
}

/* The column that names a table's rows, unless a sample of the rows says it
   is empty in all of them — a name nobody filled in names nothing. */
let emptyColumns: ReadonlySet<string> = new Set();

export function setEmptyColumns(columns: ReadonlySet<string>): void {
  emptyColumns = columns;
}

export function labelColumn(table: TableMeta): string | undefined {
  const name = schemaLabelColumn(table);
  return name && emptyColumns.has(`${table.name}.${name}`) ? primaryKey(table)[0] : name;
}

/* A secondary source's table is `source.table`: it is named by its own part. */
export const localName = (name: string) => name.slice(name.lastIndexOf('.') + 1);

export function describe(schema: DatabaseSchema, table: TableMeta, viewKeys: Set<string>, qualifier?: string): TableInfo {
  const local = localName(table.name);
  const said = spoken(humanName(local) || local);
  const lowered = /^[A-Z]{2}/.test(said) ? said : said.charAt(0).toLowerCase() + said.slice(1);
  const one = singularOf(lowered);
  const many = pluralNoun(one);
  /* recordNoun's default is the table's name as said: a table named in the
     plural ("orders") needs its noun written, or every New reads "New orders";
     so does one said with an acronym ("PO line"), or a word with no plural. */
  const plain = humanName(local) || local;
  const bare = plain.charAt(0).toLowerCase() + plain.slice(1);
  const last = one.split(' ').at(-1)!;
  const noun =
    IRREGULAR_PLURAL[last] || MASS.has(last.toLowerCase()) || many !== pluralOf(one) ? { one, many } : one === bare ? undefined : one;
  /* Two sources each with a `partner`: the list says whose. */
  const label = `${headingOf(many)}${qualifier ? ` (${humanName(qualifier)})` : ''}`;
  const refs = new Map<string, { target: TableMeta; label?: string }>();
  for (const fk of schema.foreignKeys) {
    if (fk.from.table !== table.id || fk.from.columns.length !== 1) continue;
    const target = schema.tables.find((tb) => tb.id === fk.to.table);
    if (!target) continue;
    const name = labelColumn(target);
    refs.set(fk.from.columns[0], {
      target,
      label:
        name &&
        !surrogate(
          target,
          target.columns.find((c) => c.name === name)!,
        )
          ? name
          : undefined,
    });
  }
  const vocab = vocabColumns(table);
  const status = vocab.find((c) => /status|state|stage|phase/i.test(c.name));
  /* A lifecycle may run longer than a tab strip's six: the machine reads up to ten states. */
  const lifecycle =
    status ??
    table.columns.find(
      (c) => /(^|_)(status|state|stage|phase)$/i.test(c.name) && (c.allowed?.length ?? 0) > 6 && c.allowed!.every((v) => WORD.test(v)),
    );
  const machine = lifecycle ? draftMachine(table, lifecycle) : undefined;
  const date = dateColumn(table);
  const title = labelColumn(table);
  /* A list says what a person scans a list for: the row's name, its state,
     who or what it belongs to (by name, never the id), its figures and its
     date — at most six. Keys the database handed out, versions, secrets,
     long text and housekeeping stamps stay on the record page or off it. */
  const candidates: string[] = [];
  const push = (entry: string | undefined) => {
    if (entry && !candidates.includes(entry)) candidates.push(entry);
  };
  const shown = (c: ColumnMeta) =>
    !surrogate(table, c) && !opaque(c) && !HOUSEKEEPING.test(c.name) && !(LONG_TEXT.test(c.name) && c.name !== title);
  if (title) push(table.columns.find((c) => c.name === title && shown(c))?.name);
  if (status) push(status.name);
  for (const c of vocab) if (shown(c)) push(c.name);
  for (const c of table.columns) {
    if (!shown(c)) continue;
    const ref = refs.get(c.name);
    if (ref) {
      if (ref.label) push(`${c.name}.${ref.label}`);
      continue;
    }
    /* A member of a composite reference is half a hop: a raw id, hidden. */
    if (c.references) continue;
    push(c.name);
  }
  return {
    table,
    key: keyFor(qualifier ? `${qualifier} ${many}` : many, viewKeys),
    one,
    many,
    noun,
    label,
    icon: iconFor(local),
    refs,
    status,
    ...(machine ? { machine } : {}),
    vocab: status ?? vocab[0],
    date,
    show: candidates.slice(0, 6),
  };
}

/* ---------- a record's name ---------- */

/* A name that is a code within its parent: unit "B103" is Maple Court's B103. */
const CODE_NAME = /^(label|code|number|num|no|unit|slot|position)$/i;

/** How a table's own name column reads: a name, a code within a parent, or no name at all. */
export function nameKind(table: TableMeta): 'strong' | 'code' | 'weak' {
  const name = schemaLabelColumn(table);
  const column = name ? table.columns.find((c) => c.name === name) : undefined;
  if (!column || column.primaryKey || column.nullable || emptyColumns.has(`${table.name}.${name}`) || LONG_TEXT.test(column.name))
    return 'weak';
  return CODE_NAME.test(column.name) ? 'code' : 'strong';
}

/* A count of what a line holds: an order line's quantity, a work order's parts. */
const QUANTITY = /^(qty|quantity)$|_(qty|quantity)$/i;

/**
 * The words that tell a record from its siblings, as template fields of its
 * own table: a required kind ("follow-up"), or its own required words (a
 * bike's make and model). Never a date, a code, a note or a contact.
 */
export function ownWords(info: TableInfo): string[] {
  const { table } = info;
  const kind = table.columns.find((c) => c !== info.status && !c.nullable && (c.allowed?.length ?? 0) >= 2 && !c.flag);
  if (kind) return [kind.name];
  return table.columns
    .filter(
      (c) =>
        !c.nullable &&
        !c.primaryKey &&
        !emptyColumns.has(`${table.name}.${c.name}`) &&
        !info.refs.has(c.name) &&
        !c.references &&
        !c.allowed?.length &&
        !opaque(c) &&
        columnKind(c.type ?? '') === 'text' &&
        !/_(at|on|date)$/i.test(c.name) &&
        !LONG_TEXT.test(c.name) &&
        !CONTACT.test(c.name) &&
        !CODE_NAME.test(c.name) &&
        !/(^|_)(sku|serial|code|ref|reference|number|no|slug|hash|key|token|uuid|guid)$/i.test(c.name) &&
        !HOUSEKEEPING.test(c.name),
    )
    .slice(0, 2)
    .map((c) => c.name);
}

/**
 * The record's name where its own column does not say it, read up its parent
 * chain: a unit is "Maple Court B103", a visit "Ada Park · follow-up", a bike
 * "Ada Park · Trek FX 3", a work order its customer and the bike's make and
 * model (two hops: the bike has no name either), and a line what it holds and
 * how many ("Brake pads × 2"). A row with none of these is said by its noun and
 * key ("Payment #12") rather than by an optional note or a payment method.
 * Only required references: a name with a hole in it reads as a bug.
 */
export function recordLabelFor(info: TableInfo, byId: Map<string, TableInfo>): string | undefined {
  const { table } = info;
  const own = nameKind(table);
  if (own === 'strong') return undefined;
  const position = (column: string) => table.columns.findIndex((c) => c.name === column);
  const required = [...info.refs]
    .filter(([column, ref]) => ref.label && table.columns.find((c) => c.name === column)?.nullable === false)
    .sort(([a], [b]) => position(a) - position(b));
  const strong = required.filter(([, ref]) => nameKind(ref.target) === 'strong');
  const parent = strong[0];
  const key = primaryKey(table);
  const name = schemaLabelColumn(table);
  const field = ([column, ref]: (typeof required)[number]) => `{${column}.${ref.label}}`;
  if (own === 'code') return parent ? `${field(parent)} {${name}}` : undefined;
  /* A line is what it holds, counted: of its named references, the thing with a price, else the last. */
  const quantity = table.columns.find((c) => QUANTITY.test(c.name) && !c.nullable && columnKind(c.type ?? '') === 'number');
  if (quantity && strong.length) {
    const held = strong.find(([, ref]) => ref.target.columns.some(isMoney)) ?? strong.at(-1)!;
    return `${field(held)} × {${quantity.name}}`;
  }
  const mine = ownWords(info);
  const kinded = mine.length === 1 && table.columns.find((c) => c.name === mine[0])?.allowed?.length;
  const sibling = strong.find((entry) => entry !== parent);
  /* A reference without a name of its own is said by its own words, one hop on: a work order's bike by its make and model. */
  const weak = [...info.refs]
    .filter(([column]) => table.columns.find((c) => c.name === column)?.nullable === false && !strong.some(([s]) => s === column))
    .sort(([a], [b]) => position(a) - position(b))
    .map(([column, ref]) => ({
      column,
      /* Its own name when every row has one (a unit's label); else the words every row has (a bike's make and model). */
      words:
        ref.label && ref.target.columns.find((c) => c.name === ref.label)?.nullable === false
          ? [ref.label]
          : byId.get(ref.target.id)
            ? ownWords(byId.get(ref.target.id)!)
            : [],
    }))
    .find((entry) => entry.words.length);
  const second = kinded
    ? `{${mine[0]}}`
    : sibling
      ? field(sibling)
      : mine.length
        ? mine.map((c) => `{${c}}`).join(' ')
        : weak
          ? weak.words.map((c) => `{${weak.column}.${c}}`).join(' ')
          : undefined;
  if (parent && second) return `${field(parent)} · ${second}`;
  if (second && mine.length && !kinded) return second;
  /* A weak name the catalog would still choose (an optional note) is written over; none at all is the App's default. */
  return name && key.length === 1 && !table.columns.find((c) => c.name === name)?.primaryKey
    ? nounTemplate(headingOf(info.one), key[0])
    : undefined;
}

/* ---------- what the schema says about the work ---------- */

/* The people who do the work and sign in to do it, by the table's head noun: never the customers it is done for. */
const STAFF =
  /^(staff|staffer|user|employee|mechanic|technician|tech|agent|rep|worker|driver|operator|engineer|nurse|doctor|physician|clinician|instructor|teacher|provider|dispatcher|manager|associate|team_member|crew|crew_member|courier|inspector|stylist|therapist|trainer|coach|consultant|accountant|attorney|lawyer|planner|developer|designer|librarian|volunteer)s?$/i;

/** A staff table's sign-in column: an email every row has, or one the database holds unique. */
export function staffTable(table: TableMeta): string | undefined {
  const local = localName(table.name).toLowerCase();
  if (!STAFF.test(local) && !STAFF.test(local.slice(local.lastIndexOf('_') + 1))) return undefined;
  const email = table.columns.find(
    (c) => /(^|_)e_?mail$/i.test(c.name) && columnKind(c.type ?? '') === 'text' && (!c.nullable || table.unique?.includes(c.name)),
  );
  return email?.name;
}

/* A line's price: what one of the things it counts costs, never the total it comes to. */
const UNIT_PRICE = /^(unit_price|price|unit_cost|cost|rate|unit_amount)$/i;

/** A line's total, worked out from its own quantity and price: `quantity * unit_price`, named where nothing else is. */
export function lineTotalOf(info: TableInfo): { name: string; expression: string } | undefined {
  const { table } = info;
  const quantity = table.columns.find((c) => QUANTITY.test(c.name) && columnKind(c.type ?? '') === 'number' && !c.flag && !c.primaryKey);
  const price = table.columns.find((c) => UNIT_PRICE.test(c.name) && isMoney(c));
  if (!quantity || !price) return undefined;
  if (table.columns.some((c) => SUMMED.test(c.name) && isMoney(c))) return undefined;
  const name = ['line_total', 'total', 'amount'].find((candidate) => !table.columns.some((c) => c.name === candidate));
  return name ? { name, expression: `${quantity.name} * ${price.name}` } : undefined;
}

/** The machine as written: each state's verbs in the graph's order (the forward one first, the stepper's path), the
    finals marked, and each verb said in full only where it writes a stamp, asks a reason or asks first. */
export function machineCall(machine: DraftedMachine): Call {
  const states = Object.fromEntries(
    machine.states.map((state) => {
      /* The path's end and the ways out are final, unless the brief has a step leave one (a return after delivery). */
      const leaves = machine.verbs.some((verb) => verb.from.includes(state));
      if (!leaves) return [state, { final: true }];
      const on = Object.fromEntries(
        machine.verbs
          .filter((verb) => verb.from.includes(state))
          .map((verb) => {
            const extra = {
              ...(verb.stamps.length ? { set: Object.fromEntries(verb.stamps.map((stamp) => [stamp, filled('now')])) } : {}),
              ...(verb.reason ? { reason: verb.reason } : {}),
              ...(verb.confirm ? { confirm: true } : {}),
            };
            return [verb.verb, Object.keys(extra).length ? { to: verb.to, ...extra } : verb.to];
          }),
      );
      return [state, { on }];
    }),
  );
  return call('machine', machine.column, states, ...(machine.since ? [{ since: machine.since }] : []));
}

/**
 * A segment's name on a table: the first of `words` the query language and the resource do not already read — a
 * column, a computed column, a state of its machine, a segment it declares — else that word and what the rows are
 * (`open_orders`), as a machine's states take the plain words first.
 */
export function segmentNameFor(info: TableInfo, resource: Record<string, unknown>, ...words: string[]): string {
  const slug = (said: string) => {
    const name = said
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return /^[a-z_]/.test(name) ? name : `segment_${name}`;
  };
  const free = (name: string) =>
    !LANGUAGE_WORDS.has(name) &&
    !info.table.columns.some((c) => c.name.toLowerCase() === name) &&
    !info.machine?.states.includes(name) &&
    !Object.hasOwn((resource.computed as object | undefined) ?? {}, name) &&
    !Object.hasOwn((resource.segments as object | undefined) ?? {}, name);
  const tried = words.map(slug);
  const base = tried.find(free) ?? `${tried[0]}_${slug(info.many)}`;
  let name = base;
  for (let n = 2; !free(name); n++) name = `${base}_${n}`;
  return name;
}

/** Declares a segment on the resource, its label written only where its name would say another. */
export function declareSegment(resource: Record<string, unknown>, name: string, query: string, label?: string): void {
  const segments = (resource.segments ??= {}) as Record<string, unknown>;
  segments[name] = label && label !== humanName(name) ? { query, label } : query;
}

/**
 * Sign-in for an App whose work is done by staff who have emails: `me` is their row, so "My work orders" is a query.
 * Two roles: the staff, who change the work but not who is on the staff, and an admin, who changes everything — the
 * account a first start makes (MISTRI_AUTH_ADMIN_EMAIL). Over a read-only connection both only read.
 */
/** Which first-shot recipe (skills/mistri/references/recipes.md) the draft is nearest, and the schema's reason. */
export interface Recipe {
  name: string;
  why: string;
}

const NAMED = (infos: TableInfo[], pattern: RegExp) => infos.filter((info) => pattern.test(localName(info.table.name)));
const listed = (infos: TableInfo[]) => infos.map((info) => info.label.toLowerCase()).join(', ');

/* The recipe is read off the tables' names and shapes, most particular first: a forum and a CRM name themselves; work
   moving through states toward the people who do it is a service desk, even beside a parts table with stock. */
export function recipeFor(described: TableInfo[], hero: TableInfo | undefined, people: TableInfo | undefined): Recipe {
  const forum = NAMED(described, /^(posts?|threads?|topics?|replies|reply|comments?|forums?|boards?)$/i);
  if (forum.length >= 2)
    return { name: 'Community or forum', why: `${listed(forum)} read as conversations, so the draft leads with reading.` };
  const crm = NAMED(described, /^(leads?|accounts?|contacts?|deals?|opportunit(y|ies)|pipelines?|prospects?)$/i);
  if (crm.length >= 2) return { name: 'CRM', why: `${listed(crm)} are a sales pipeline's tables.` };
  if (hero?.machine && people && [...hero.refs.values()].some((ref) => ref.target.id === people.table.id))
    return {
      name: 'Service desk or ticketing',
      why: `${hero.label.toLowerCase()} move through states (${hero.machine.path.join(' → ')}) and each is someone's among the ${people.label.toLowerCase()}, so the draft gives them a "My ${hero.label.toLowerCase()}" queue.`,
    };
  const stock = described.filter((info) =>
    info.table.columns.some((c) => /^(stock|on_hand|quantity_on_hand|qty_on_hand|in_stock)$/i.test(c.name)),
  );
  const moves = NAMED(described, /^(stock_)?(movements?|moves?|transfers?|receipts?|adjustments?|warehouses?|locations?|bins?)$/i);
  if (stock.length && moves.length)
    return { name: 'Inventory or warehouse', why: `${listed(stock)} hold stock that ${listed(moves)} move.` };
  const catalog = NAMED(described, /^(listings?|products?|items?|vehicles?|properties|property|catalog\w*)$/i).filter((info) =>
    info.table.columns.some((c) => isMoney(c)),
  );
  if (catalog.length && !hero?.machine) return { name: 'Marketplace or catalog', why: `${listed(catalog)} are priced things to browse.` };
  if (people) return { name: 'Internal admin tool', why: `${people.label.toLowerCase()} sign in to work the other tables.` };
  return { name: 'Anything else', why: 'no table names a kind of App, so the draft keeps the shared spine.' };
}

export function authFor(people: TableInfo, email: string, written: TableInfo[]): Record<string, unknown> {
  const said = keyFor(people.one, new Set()).replace(/-/g, '_');
  const role = /^[a-z][a-z0-9_]*$/.test(said) && said !== 'admin' ? said : 'staff';
  const work = written.filter((info) => info !== people).map((info) => info.table.name);
  return {
    providers: ['email'],
    me: { from: people.table.name, column: email },
    defaultRole: role,
    roles: {
      [role]: { label: headingOf(people.one), read: true, ...(work.length ? { write: work } : {}) },
      admin: { label: 'Admin', read: true, ...(written.length ? { write: true } : {}) },
    },
  };
}

/** The App's definition with the actions that run any of these commands left out (a copy; the draft keeps them). */
export function withoutCommandActions(app: Record<string, unknown>, commands: ReadonlySet<string>): Record<string, unknown> {
  type Resource = {
    actions?: Record<string, { command?: string }>;
    machine?: { states?: Record<string, { on?: Record<string, unknown> }> };
  };
  const copy = structuredClone(app) as { resources?: Record<string, Resource> };
  for (const resource of Object.values(copy.resources ?? {})) {
    for (const [id, action] of Object.entries(resource.actions ?? {}))
      if (action.command && commands.has(action.command)) delete resource.actions![id];
    for (const state of Object.values(resource.machine?.states ?? {}))
      /* A verb that names a command is renamed, not dropped: a state's step still has to be one. */
      for (const verb of Object.keys(state.on ?? {}))
        if (commands.has(verb)) {
          /* A one-word id (`enroll`) is its own snake case: renamed onto itself it was then deleted, and the state
             was left with no step at all. */
          const snake = verb.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
          const step = state.on![verb];
          delete state.on![verb];
          state.on![snake === verb ? `${verb}_step` : snake] = step;
        }
  }
  return copy as Record<string, unknown>;
}

/** The leading words of a name that fit a phone's bar, or undefined when even the first does not. */
export function shortNameOf(name: string): string | undefined {
  let short = '';
  for (const word of name.split(/\s+/)) {
    const next = short ? `${short} ${word}` : word;
    if (next.length > SHORT_NAME_MAX) break;
    short = next;
  }
  return short.replace(/\s*[&+-]$/, '') || undefined;
}

/**
 * The states a brief's condition names for a machine's column: `status = shipped or delivered`, `status is paid`,
 * `status in (a, b)`. Undefined where the condition says anything else, so the caller can say it was not drawn.
 */
export function statesNamed(when: string | undefined, column: string, states: readonly string[]): string[] | undefined {
  if (!when) return [];
  const bare = (state: string) => state.trim().replace(/^['"]|['"]$/g, '');
  const named: string[] = [];
  /* Each alternative is one clause on the column: `status = shipped or status = delivered` as well as the short form. */
  for (const clause of when.trim().split(/\s+or\s+/i)) {
    const said = clause.match(new RegExp(`^(?:${column}\\s*(?:=|is|in)\\s*)?\\(?\\s*(.+?)\\s*\\)?$`, 'i'));
    if (!said) return undefined;
    named.push(...said[1].split(/\s*,\s*/).map(bare));
  }
  return named.length && named.every((state) => states.includes(state)) ? named : undefined;
}

/** Sign-in with the roles a brief names: the first that is not an admin one is what a new account gets. */
export function authFromBrief(
  roles: NonNullable<NonNullable<ScaffoldOptions['brief']>['roles']>,
  people?: { table: string; column: string },
  commanded: ReadonlyMap<string, { columns: string[]; held: Set<string> }> = new Map(),
): Record<string, unknown> {
  const grant = (list: true | string[] | undefined) => (list === true ? true : list?.length ? list : undefined);
  /* A role that edits a table a command also writes names the columns it edits: all of them but the command's. */
  const fieldsOf = (write: true | string[] | undefined) => {
    const rules = [...commanded]
      .filter(([table]) => write === true || write?.includes(table))
      .map(([table, { columns, held }]) => [table, { write: columns.filter((column) => !held.has(column)) }] as const);
    return rules.length ? { fields: Object.fromEntries(rules) } : {};
  };
  /* The first account and every administrator hold `admin`: a brief that names none would sign them in to an App
     that shows them nothing (admin-grants-nothing), so the draft grants it everything. */
  const named = roles.some((role) => role.id === 'admin')
    ? roles
    : [
        ...roles,
        {
          id: 'admin',
          label: 'Administrator',
          read: true as const,
          write: true as const,
          commands: [...new Set(roles.flatMap((role) => role.commands))],
        },
      ];
  return {
    providers: ['email'],
    ...(people ? { me: { from: people.table, column: people.column } } : {}),
    defaultRole: (roles.find((role) => !/admin|owner/.test(role.id)) ?? roles[0]).id,
    roles: Object.fromEntries(
      named.map((role) => [
        role.id,
        {
          label: role.label,
          ...(grant(role.read) ? { read: grant(role.read) } : {}),
          ...(grant(role.write) ? { write: grant(role.write) } : {}),
          ...fieldsOf(role.write),
          ...(role.commands.length ? { commands: role.commands } : {}),
        },
      ]),
    ),
  };
}

/* A TEXT column named for a day or a moment: `due_on`, `start_date` a day; `ready_at` a moment. */
const TEXT_DAY = /(_on|_date|^date|(^|_)(birthday|dob|birth_date))$/i;
const TEXT_MOMENT = /_at$/i;

/** The SQLite text columns that hold dates, by their names, as the App's `types` declares them. */
export function textDates(schema: DatabaseSchema): DeclaredDate[] {
  if (schema.dialect !== 'sqlite') return [];
  return schema.tables
    .filter((table) => !table.isView)
    .flatMap((table) =>
      table.columns.flatMap((column): DeclaredDate[] => {
        if (column.primaryKey || column.references || column.allowed?.length || !/^(text|varchar.*|char.*|)$/i.test(column.type.trim()))
          return [];
        const as = TEXT_DAY.test(column.name) ? 'date' : TEXT_MOMENT.test(column.name) ? 'datetime' : undefined;
        return as ? [{ table: table.id, column: column.name, as }] : [];
      }),
    );
}

/* ---------- the shell ---------- */

/** The menu's folded part: the records in one group, the lookups in another; two groups of one are one group.
    The lookups are filed under rather than worked in, so their section starts folded in a side menu. */
export function navGroups(records: TableInfo[], lookups: TableInfo[]): unknown[] {
  const group = (id: string, label: string, members: TableInfo[], icon: string) =>
    call(
      'navGroup',
      id,
      label,
      members.map((info) => info.key),
      { icon },
    );
  if (records.length < 2 && lookups.length < 2)
    return records.length + lookups.length > 1
      ? [group('more', 'More', [...records, ...lookups], 'stack')]
      : [...records, ...lookups].map((info) => info.key);
  return [
    ...(records.length > 1 ? [group('records', 'Records', records, 'stack')] : records.map((info) => info.key)),
    ...(lookups.length > 1
      ? [
          call(
            'navGroup',
            'lookups',
            'Lookups',
            lookups.map((info) => info.key),
            { icon: 'tag', folded: true },
          ),
        ]
      : lookups.map((info) => info.key)),
  ];
}

/* ---------- a New form ---------- */

/* A date a new record is stamped with as it is entered: today, or now for a date and time. */
const STAMPED =
  /^(created|registered|reported|opened|submitted|posted|logged|recorded|joined|placed|ordered|prescribed|worked|entered|issued|raised|received)_(on|at|date)$/i;
const CONTACT =
  /^(email|e_mail|phone|mobile|telephone|fax|website|url|address|street|city|state|region|postcode|postal_code|zip|zip_code|country)$|_(email|phone|address)$/i;
const DATETIME = /time|timestamp/i;
/* A date a record is planned by, rather than stamped with: when it is due, starts, ends or is booked for. */
const PLANNED = /(^|_)(due|deadline|starts?|ends?|begins?|expires?|scheduled|planned|target|renew\w*|until|from|to)(_|$)/i;

/**
 * A New form in the samples' shape (Compass's lead, Depot's product): its
 * fields grouped under nouns — what the record is and whom it belongs to,
 * how to reach them, the rest, then its notes — required vocabularies and
 * entry stamps filled in, and a reference narrowed to the chosen parent's
 * records where one field's table belongs to another's (a task's milestone
 * to its project). Drafted for every table; it is drawn once a resource
 * takes writes.
 */
export function formFor(info: TableInfo, byId: Map<string, TableInfo>): Record<string, unknown> | undefined {
  const { table } = info;
  /* What a person types, and whatever the database will not fill in itself — a key it hands out no value for is asked.
     Never what the machine writes: a new record starts in its first state, and its stamps are written as it moves. */
  const assigned = autoKey(table);
  const moved = info.machine ? machineWrites(table, info.machine) : new Set<string>();
  for (const verb of info.machine?.verbs ?? []) if (verb.reason) moved.add(verb.reason);
  /* The machine's own column is asked only where the database gives no first state; then the form starts it there. */
  const column = info.machine && table.columns.find((c) => c.name === info.machine!.column);
  if (column && !column.hasDefault && column.default === undefined) moved.delete(column.name);
  const editable = table.columns.filter(
    (c) =>
      !moved.has(c.name) &&
      (isRequired(c, assigned) || (!surrogate(table, c) && !opaque(c) && !HOUSEKEEPING.test(c.name) && c.identity === undefined)),
  );
  if (editable.length < 3) return undefined;
  const name = schemaLabelColumn(table);
  const long = (c: ColumnMeta) => LONG_TEXT.test(c.name) && !CONTACT.test(c.name) && c.name !== name;
  const identity = editable.filter((c) => c.name === name || info.refs.has(c.name) || ((c.allowed?.length ?? 0) >= 2 && !c.flag));
  const contact = editable.filter((c) => !identity.includes(c) && CONTACT.test(c.name));
  const notes = editable.filter((c) => !identity.includes(c) && !contact.includes(c) && long(c));
  let rest = editable.filter((c) => !identity.includes(c) && !contact.includes(c) && !notes.includes(c));
  /* The rest is named by what it holds, never "Details": what it costs and
     runs for is its terms (a lease's rent, start and renewal), the dates it
     is planned by its schedule (a task's due date and estimate); anything
     else describes the record itself, and joins its first group. */
  const restLabel = rest.some(isMoney)
    ? 'Terms'
    : rest.some((c) => columnKind(c.type ?? '') === 'date' && !STAMPED.test(c.name) && PLANNED.test(c.name))
      ? 'Schedule'
      : undefined;
  if (!restLabel) {
    identity.push(...rest);
    rest = [];
  }
  /* The name first, then what it belongs to (required before optional), then how it stands. */
  const rank = (c: ColumnMeta) => (c.name === name ? 0 : info.refs.has(c.name) ? (c.nullable ? 2 : 1) : 3);
  identity.sort((a, b) => rank(a) - rank(b));
  const groups = [
    { label: headingOf(info.one), fields: identity },
    { label: 'Contact', fields: contact },
    { label: restLabel ?? '', fields: rest },
    { label: 'Notes', fields: notes },
  ].filter((group) => group.fields.length);
  const show = groups.flatMap((group) => group.fields.map((c) => c.name));

  const defaults: Record<string, unknown> = {};
  const fields: Record<string, Record<string, unknown>> = {};
  /* A vocabulary's schema DEFAULT is the form's start already (formRules.ts): written again it is a restatement. */
  const schemaDefaults = inferredFormDefaults(table);
  for (const c of editable) {
    if (c.allowed?.length && !c.flag && !c.nullable) {
      if (schemaDefaults[c.name] === undefined) defaults[c.name] = c.allowed[0];
    } else if (isMoney(c)) {
      /* A price copied from the record a reference chooses: a line's unit price is its part's price, as the part is
         picked, until the person writes their own. */
      const bare = c.name.replace(/^(unit|list|sale|base|retail)_/i, '');
      const source = [...info.refs]
        .filter(([column]) => table.columns.find((other) => other.name === column)?.nullable === false)
        .flatMap(([column, ref]) =>
          ref.target.columns
            .filter((other) => isMoney(other) && [c.name, bare, 'price'].includes(other.name))
            .map((other) => `${column}.${other.name}`),
        )[0];
      if (source) defaults[c.name] = { from: source };
    } else if (columnKind(c.type ?? '') === 'date' && STAMPED.test(c.name)) {
      defaults[c.name] = filled(DATETIME.test(c.type ?? '') ? 'now' : 'today');
      fields[c.name] = { help: `${DATETIME.test(c.type ?? '') ? 'Now' : 'Today'}, unless you are entering an older ${info.one}.` };
    }
  }
  /* A reference whose records each belong to a parent this form also asks for, and must, offers only the chosen
     parent's: a task's milestone is one of its project's. Asked earlier, the parent is chosen first. */
  const required = (of: TableMeta, column: string) => of.columns.find((c) => c.name === column)?.nullable === false;
  for (const [column, ref] of info.refs) {
    const target = byId.get(ref.target.id);
    if (!target || !show.includes(column)) continue;
    const parents = [...target.refs]
      .filter(([hop]) => required(target.table, hop))
      .flatMap(([hop, up]) => {
        const own = [...info.refs].find(
          ([other, mine]) =>
            other !== column && mine.target.id === up.target.id && required(table, other) && show.indexOf(other) < show.indexOf(column),
        );
        return own ? [{ hop, own: own[0], parent: up.target }] : [];
      })
      .sort((a, b) => show.indexOf(a.own) - show.indexOf(b.own));
    const [pick] = parents;
    if (!pick) continue;
    fields[column] = {
      ...fields[column],
      where: { [pick.hop]: pick.own },
      help: `Only the ${target.many} of the chosen ${byId.get(pick.parent.id)?.one ?? humanName(pick.own).toLowerCase()}.`,
    };
  }
  /* Groups for a form long enough to need them, and then they are what the form shows; a short one reads as one column. */
  const grouped = show.length >= 6 && groups.length > 1;
  return {
    ...(grouped ? {} : { show }),
    ...(Object.keys(defaults).length ? { defaults } : {}),
    ...(grouped ? { groups: groups.map((group) => ({ label: group.label, fields: group.fields.map((c) => c.name) })) } : {}),
    ...(Object.keys(fields).length ? { fields } : {}),
  };
}
