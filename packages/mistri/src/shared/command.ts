import type { AppCommandField, AppCommandReference, AppFormCommandReference } from '../../schema/command.js';
import { columnKind, tableNamed, type DatabaseSchema, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { ANYONE, parseQuery } from '@mistriwork/engine/shared/query.js';
import { parseViewQuery } from '@mistriwork/engine/shared/view.js';
import { unknownKey } from '@mistriwork/engine/shared/suggest.js';
import { normalizeAppFlagGate } from './appFlagGates.js';
import type { FlagCatalog } from './appFlags.js';
import type { DraftRule } from './commandDraft.js';
import { answerStart, boundRecordQuery, commandFieldsDeep, recordColumnsIn } from './commandRuntime.js';

export {
  BULK_LIMIT,
  COMMAND_INPUT_LIMITS,
  STAGED_FILE_ID,
  acceptsMedia,
  boundChoiceMatch,
  boundRecordQuery,
  choiceAnswers,
  choiceFillColumns,
  choiceFillColumnsDeep,
  choiceFills,
  choiceLabelColumn,
  choiceOptions,
  choiceRowHolds,
  choiceWhereColumns,
  commandFieldsDeep,
  commandKeyText,
  commandTargets,
  fieldLabel,
  isIsoDate,
  recordColumnsIn,
  type ChoiceLabel,
} from './commandRuntime.js';
export { hasProblem, parseCommandFields, saidIconProblem } from './commandFieldParse.js';

export type {
  Action,
  AppAction,
  AppUpdateAction,
  AppCommandAction,
  AppCommandChoice,
  AppCommandField,
  AppCommandGroup,
  AppCommandLines,
  AppCommandReference,
  AppFormCommandReference,
  AppFlagGate,
  CommandAction,
  CommandField,
  CommandInput,
  CommandInputOf,
  CommandInitialOf,
} from '../../schema/command.js';

const fail = (where: string, reason: string): never => {
  throw new Error(`${where}: ${reason}.`);
};

/**
 * What the server knows of a command, for an App that names it: its
 * registration's contract, as the browser is served it. The App writes the
 * name alone (`command: 'assignReviewer'`); the definition lives in the
 * server-only commands module, and loading the App fills each name in from
 * here — so an input is declared once, where the handler reads it.
 */
export interface CommandCatalogEntry {
  readonly offline?: 'reject';
  readonly enabledBy?: import('../../schema/command.js').AppFlagGate;
  /** The contract's version: authority.lock's, 1 until a breaking change is bumped. */
  readonly version: number;
  /** The logical resource it acts on, or inserts into when it names no record. */
  readonly target: string;
  /** How many existing records a request names: one, a selection, or none (a form's command). */
  readonly targets: 'one' | 'many' | 'none';
  readonly realm?: 'tenant' | 'platform';
  /** Run by a public form, and by nothing else. */
  readonly public?: true;
  /** What must hold of the record, in the query language: the command's own `when`, which its actions carry. */
  readonly when?: string;
  readonly input: readonly AppCommandField[];
  /** Its rules over the draft (`rules`), which a form checks step by step and the server again as it runs. */
  readonly rules?: readonly DraftRule[];
  /** A form's command whose form prepares its starting values (`initial`, or `default: me`). */
  readonly prepares?: true;
  /** A one-record command whose form prepares `initial()` from that record. */
  readonly hasInitial?: true;
  /** What the command's form and button are called (`defineCommand({ label })`); left out, its name said as words. */
  readonly label?: string;
}
export type CommandCatalog = ReadonlyMap<string, CommandCatalogEntry>;

/* The catalog the App being parsed names its commands from. Parsing is
   synchronous and one App at a time, so the loader sets it around the parse
   (withCommandCatalog) rather than threading it through every block's parser. */
let catalog: CommandCatalog | undefined;

/** Whether a word names one of the App's commands, in the catalog the App is being parsed with. */
export const isRegisteredCommand = (name: string): boolean => Boolean(catalog?.has(name));

/** A registered command's catalog entry, or undefined for a name the catalog lacks. */
export const registeredCommand = (name: string): CommandCatalogEntry | undefined => catalog?.get(name);

/** Check every registered command, including commands not drawn in this App. */
export function checkCommandCatalogFlagGates(flags: FlagCatalog): void {
  for (const entry of catalog?.values() ?? []) {
    const gate = commandGate(entry);
    if (gate.enabledBy) normalizeAppFlagGate(gate.enabledBy, flags);
  }
}

function commandGate(entry: CommandCatalogEntry): Pick<AppCommandReference, 'enabledBy'> {
  if (!entry || typeof entry !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(entry)))
    throw new Error('Command catalog entries require plain data.');
  const descriptor = Object.getOwnPropertyDescriptor(entry, 'enabledBy');
  if (!descriptor) return {};
  if (!descriptor.enumerable || !('value' in descriptor)) throw new Error('Command enabledBy must be an own data property.');
  return { enabledBy: normalizeAppFlagGate(descriptor.value) };
}

/** Run `parse` with the App's commands to resolve names from; a name met with none loaded is refused, naming the flag. */
export function withCommandCatalog<T>(commands: CommandCatalog | undefined, parse: () => T): T {
  const before = catalog;
  catalog = commands;
  try {
    return parse();
  } finally {
    catalog = before;
  }
}

/** The catalog entry an authored name stands for, or the refusal that says why there is none. */
function registered(raw: unknown, where: string): [string, CommandCatalogEntry] {
  if (typeof raw !== 'string') {
    return fail(where, "names its command by name, as the commands module registers it: command: 'assignReviewer'");
  }
  if (!catalog) {
    return fail(
      where,
      `names the command "${raw}", and no commands module is loaded. Give the App its commands module with --commands <file>, ` +
        "or keep it as commands.ts beside the App's manifest",
    );
  }
  const entry = catalog.get(raw);
  if (!entry) {
    const known = [...catalog.keys()];
    return fail(
      where,
      `names the command "${raw}", which the commands module does not register${known.length ? ` (${unknownKey(raw, known).replace(/^has no "[^"]*"\.\s*/, '')})` : ''}`,
    );
  }
  return [raw, entry];
}

const served = (input: readonly AppCommandField[]): AppCommandField[] => structuredClone(input) as AppCommandField[];

/** A command an action or an import runs on an existing record: its name, resolved to what the browser is served. */
export function parseCommandReference(raw: unknown, where: string): AppCommandReference {
  const [id, entry] = registered(raw, where);
  if (entry.targets === 'none')
    return fail(where, `names "${id}", which names no existing record (it is a form's command); run it from commandForm`);
  return {
    id,
    version: entry.version,
    target: entry.target,
    ...(entry.targets === 'many' ? { targets: 'many' as const } : {}),
    ...(entry.realm === undefined ? {} : { realm: entry.realm }),
    ...(entry.offline ? { offline: entry.offline } : {}),
    ...commandGate(entry),
    input: served(entry.input),
    ...(entry.rules?.length ? { rules: structuredClone(entry.rules) as DraftRule[] } : {}),
  };
}

/**
 * The command an import runs, by name: one on the record `match` finds, or a signed-in command that creates
 * (`targets: 'none'`), run where `match` is absent or finds nothing. A public command runs only from its public form.
 */
export function parseImportCommandReference(
  raw: unknown,
  where: string,
): AppCommandReference | (Omit<AppCommandReference, 'targets'> & { targets: 'none' }) {
  const [id, entry] = registered(raw, where);
  if (entry.targets !== 'none') return parseCommandReference(raw, where);
  if (entry.public === true)
    return fail(where, `names "${id}", which is registered with public: true. A public command runs only from a public form`);
  return {
    id,
    version: entry.version,
    target: entry.target,
    targets: 'none' as const,
    ...(entry.realm === undefined ? {} : { realm: entry.realm }),
    ...(entry.offline ? { offline: entry.offline } : {}),
    ...commandGate(entry),
    input: served(entry.input),
    ...(entry.rules?.length ? { rules: structuredClone(entry.rules) as DraftRule[] } : {}),
  };
}

/** A command an API exposes, by name: one on a record, or a form's, as its registration says. A public one is its
    public form's verb; the server's catalog checks that form exists (api/apiCommandCatalog.ts). */
export function parseExposedCommandReference(raw: unknown, where: string): AppCommandReference | AppFormCommandReference {
  const [, entry] = registered(raw, where);
  return entry.targets === 'none' ? parseFormCommandReference(raw, where, entry.public === true) : parseCommandReference(raw, where);
}

/**
 * The command a form runs, by name: one that names no existing record. A
 * public form's must be registered `public: true`, and a signed-in form's
 * must not: a public command runs only for whoever submits a public form.
 */
export function parseFormCommandReference(raw: unknown, where: string, publicForm: boolean): AppFormCommandReference {
  const [id, entry] = registered(raw, where);
  const publicRecordTarget = publicForm && entry.public === true && entry.targets === 'one';
  if (entry.targets !== 'none' && !publicRecordTarget)
    return fail(
      where,
      `names "${id}", which acts on an existing record; a form's command creates records and names none (targets: 'none')`,
    );
  if (publicForm && entry.public !== true) return fail(where, `is public and names "${id}", which is not registered with public: true`);
  if (!publicForm && entry.public === true) {
    return fail(
      where,
      `is signed in and names "${id}", which is registered with public: true. A public command runs only from a public form (public: true)`,
    );
  }
  return {
    id,
    version: entry.version,
    ...(publicRecordTarget ? { recordTarget: entry.target, targets: 'one' as const } : {}),
    ...(entry.offline ? { offline: entry.offline } : {}),
    ...commandGate(entry),
    input: served(entry.input),
    ...(entry.rules?.length ? { rules: structuredClone(entry.rules) as DraftRule[] } : {}),
    ...(entry.prepares ? { prepares: true } : {}),
  };
}

/** Schema authoring checks; command registration and permission checks are server-owned. */
export function commandReferenceProblem(command: AppCommandReference, owner: string, schema: DatabaseSchema): string | undefined {
  const target = tableNamed(schema, command.target);
  if (!target || target.id !== owner) return 'Command target must match the action’s owning resource.';
  if (target.isView || !target.columns.some((column) => column.primaryKey)) return 'Command target must be a table with a primary key.';
  return commandInputProblem(command.input, schema, { table: target, many: command.targets === 'many' });
}

/* A value of the column's kind, so a query that names the record is judged as it will read once bound. */
const SAMPLE = { number: 1, boolean: true, date: '2000-01-01', text: 'x', other: 'x' } as const;

/* Questions defined in rows: rows with the columns a row-defined field's have, and `whose` a column of
   them that holds the record's one key. */
function definedInputProblem(
  f: Extract<AppCommandField, { type: 'defined' }>,
  schema: DatabaseSchema,
  target: { table: TableMeta; many: boolean } | undefined,
): string | undefined {
  const from = tableNamed(schema, f.from);
  if (!from) return `Command input "${f.name}" asks the questions in "${f.from}", which is not a resource the command reads.`;
  const missing = ['key', 'label', 'type'].filter((name) => !from.columns.some((column) => column.name === name));
  if (missing.length)
    return `Command input "${f.name}": "${f.from}" has no ${missing.map((name) => `"${name}"`).join(', ')}; a question row has key, label and type (and may have options, required, help and position).`;
  if (f.whose === undefined) return undefined;
  if (!from.columns.some((column) => column.name === f.whose))
    return `Command input "${f.name}": "${f.from}" has no column "${f.whose}" for whose.`;
  if (!target || target.many) return `Command input "${f.name}" picks its questions by the record (whose), and a form's command has none.`;
  if (target.table.columns.filter((column) => column.primaryKey).length !== 1)
    return `Command input "${f.name}" picks its questions by the record's key, and ${target.table.id} has no single-column key.`;
  return undefined;
}

/* A record's lines: rows of a resource in this catalog, each column one a form writes, and each copy through a
   reference the line shows to a column of the record it names. */
function linesInputProblem(f: Extract<AppCommandField, { type: 'lines' }>, schema: DatabaseSchema): string | undefined {
  const from = tableNamed(schema, f.from);
  if (!from) return `Command input "${f.name}" asks lines of "${f.from}", which is not a resource the command writes.`;
  for (const column of [...f.show, ...Object.keys(f.copy ?? {})]) {
    if (!from.columns.some((c) => c.name === column)) return `Command input "${f.name}": "${column}" is not a column of ${from.id}.`;
    /* Not the column's `writable`: a reader's catalog says that of a table this reader may not write, and the
       lines are written under the command's grant, not the reader's. Only what the App works out is never asked. */
    if (f.show.includes(column) && (from.computed?.[column] || from.rollups?.[column]))
      return `Command input "${f.name}": "${column}" is worked out, not written by a form.`;
  }
  for (const [column, path] of Object.entries(f.copy ?? {})) {
    const [via, read] = path.split('.');
    const target = from.columns.find((c) => c.name === via)?.references;
    const record = target && tableNamed(schema, target.table);
    if (!record) return `Command input "${f.name}" copies "${column}" through "${via}", which is not a reference of ${from.id}.`;
    if (!record.columns.some((c) => c.name === read))
      return `Command input "${f.name}" copies "${column}" from "${read}", which is not a column of ${record.id}.`;
  }
  for (const [column, condition] of Object.entries(f.query ?? {})) {
    const target = from.columns.find((c) => c.name === column)?.references;
    const record = target && tableNamed(schema, target.table);
    if (!record) return `Command input "${f.name}" narrows "${column}", which is not a reference of ${from.id}.`;
    /* Read as the picker reads it: a plain query, else a view (a path or a rollup), as a reference's query is. */
    const plain = parseQuery(`${record.id} ${condition}`, { schema, me: ANYONE });
    const view = plain.errors.length ? parseViewQuery(schema, record.id, condition, undefined, { me: ANYONE }) : undefined;
    if (view?.errors.length) return `Command input "${f.name}" query "${column}": ${view.errors[0].message}`;
  }
  return undefined;
}

/* Each column an input starts from the pick of a choice from a table (`default: { answer }`) is a column of that table. */
function fillColumnProblem(list: readonly AppCommandField[], schema: DatabaseSchema): string | undefined {
  for (const item of list) {
    if (item.type === 'group') {
      const problem = fillColumnProblem(item.fields, schema);
      if (problem) return problem;
    }
    const asked = answerStart(item);
    const source = asked && list.find((other) => other.name === asked[0]);
    if (!asked || !source || source.type !== 'choice' || !source.source) continue;
    const from = tableNamed(schema, source.source.from);
    if (from && !from.columns.some((c) => c.name === asked[1]))
      return `Command input "${item.name}" starts from "${asked[0]}.${asked[1]}", and "${source.source.from}" has no column "${asked[1]}".`;
  }
  return undefined;
}

/** The reference inputs a command asks, against the catalog: a form's command has only these to check. */
export function commandInputProblem(
  input: readonly AppCommandField[],
  schema: DatabaseSchema,
  target?: { table: TableMeta; many: boolean },
): string | undefined {
  const filling = fillColumnProblem(input, schema);
  if (filling) return filling;
  for (const { field: f } of commandFieldsDeep(input)) {
    const start = f.type === 'group' ? undefined : f.default;
    // A path's first step is the record's own column; the hops past it are judged where the command is bound.
    if (
      start &&
      typeof start === 'object' &&
      'record' in start &&
      target &&
      !target.table.columns.some((c) => c.name === start.record.split('.')[0])
    )
      return `Command input "${f.name}" starts from record.${start.record}, which is not a column of ${target.table.id}.`;
    if (f.type === 'defined') {
      const problem = definedInputProblem(f, schema, target);
      if (problem) return problem;
      continue;
    }
    if (f.type === 'lines') {
      const problem = linesInputProblem(f, schema);
      if (problem) return problem;
      continue;
    }
    if ((f.type === 'choice' || f.type === 'choices') && f.source) {
      const from = tableNamed(schema, f.source.from);
      if (!from)
        return `Command input "${f.name}" offers the rows of "${f.source.from}", which is not a resource the command reads: add it to \`read\`.`;
      for (const column of [
        f.source.by,
        f.source.labelColumn,
        ...Object.values(f.source.labelColumns ?? {}),
        ...(f.source.sort ? [f.source.sort.column] : []),
      ])
        if (!from.columns.some((c) => c.name === column)) return `Command input "${f.name}": "${f.source.from}" has no column "${column}".`;
      for (const test of f.source.match?.flat() ?? []) {
        if (!from.columns.some((c) => c.name === test.column))
          return `Command input "${f.name}" where compares "${test.column}", which is not a column of "${f.source.from}".`;
        /* `location = location` has one reading; `location = region`, where `from` has a column "region" too, reads
           as either the answer or that column, so the input is renamed rather than one of them guessed. */
        for (const value of test.values)
          if (
            value !== null &&
            typeof value === 'object' &&
            value.answer !== test.column &&
            from.columns.some((c) => c.name === value.answer)
          )
            return `Command input "${f.name}" where compares ${test.column} with "${value.answer}", which is both an input of the form and a column of "${f.source.from}": rename the input so the where says one of them.`;
      }
      continue;
    }
    if (f.type !== 'reference') continue;
    const resource = tableNamed(schema, f.from);
    if (!resource || !resource.columns.some((column) => column.name === f.labelColumn))
      return (
        `Command input "${f.name}" has an unresolved reference resource or label column. ` +
        (resource
          ? `"${f.from}" has no column "${f.labelColumn}": name one it has.`
          : `Most likely "${f.from}" is not in the command's \`read\` (a picker reads only the tables the command reads): add "${f.from}" to \`read\`, or check the name.`)
      );
    const keys = resource.columns.filter((column) => column.primaryKey);
    if (keys.length !== 1 || keys[0].name !== f.by) return `Command input "${f.name}" must select a single primary key.`;
    if (f.tree) {
      const parent = resource.columns.find((column) => column.name === f.tree);
      if (!parent)
        return `Command input "${f.name}": tree names "${f.tree}", which is not a column of "${f.from}": name the column that holds each row's parent.`;
      /* The hierarchy is the column's own: it must refer to the rows the picker offers, or a branch would open onto another table's keys. */
      const to =
        parent.references?.table ??
        schema.foreignKeys.find((key) => key.from.table === resource.id && key.from.columns.length === 1 && key.from.columns[0] === f.tree)
          ?.to.table;
      if (to !== resource.id)
        return `Command input "${f.name}": tree "${f.tree}" ${to ? `refers to "${to}"` : 'refers to nothing'}; a tree's column names a parent row of "${f.from}" itself.`;
    }
    if (f.query) {
      const named = recordColumnsIn(f.query);
      if (named.length && (!target || target.many))
        return `Command input "${f.name}" query names record.${named[0]}, but ${target ? "a command that acts on many records (targets: 'many')" : "a form's command"} has no one record to read it from.`;
      const columns = named.map((name) => target!.table.columns.find((column) => column.name === name));
      const unknown = named.find((_, i) => !columns[i]);
      if (unknown) return `Command input "${f.name}" query names record.${unknown}, which is not a column of ${target!.table.id}.`;
      const asked = named.length
        ? boundRecordQuery(f.query, Object.fromEntries(columns.map((column) => [column!.name, SAMPLE[columnKind(column!.type)]])))!
        : f.query;
      /* The picker's read takes the query as a view where it is not a plain
         one (the /api/run fall-through), so a path or a rollup — "released
         = 0" on an order — is judged as that read will judge it. */
      // Judged before any request: the picker's read asks it as the reader, so `me` here is anyone's.
      const query = parseQuery(`${resource.id} ${asked}`, { schema, me: ANYONE });
      const view = query.errors.length ? parseViewQuery(schema, resource.id, asked, undefined, { me: ANYONE }) : undefined;
      if (view?.errors.length) return `Command input "${f.name}" query: ${view.errors[0].message}`;
    }
  }
  return undefined;
}

/**
 * The inputs an action's or a form view's form asks (`asks: ['transcript']`) [command-asks]: those alone are drawn; the
 * rest are a page's to send (`useCommand(…).run`), or take their default, or wait on their `when`. One the command
 * requires with no default and no `when` could be sent by no one through this form, so it is refused here rather than
 * at the first send. `given` inputs are another's to fill (the page's, the address's), and never also asked.
 */
export function parseAsks(
  raw: unknown,
  input: readonly AppCommandField[],
  given: readonly string[] | undefined,
  here: string,
): string[] | undefined {
  if (raw === undefined) return undefined;
  const names = input.map((field) => field.name);
  if (!Array.isArray(raw) || !raw.length || raw.some((name) => typeof name !== 'string' || !name))
    throw new Error(`${here} has an "asks" that is not a list of the command's input names, like asks: ['note'] [command-asks].`);
  const asks = raw as string[];
  const twice = asks.find((name, index) => asks.indexOf(name) !== index);
  if (twice) throw new Error(`${here} asks "${twice}" twice [command-asks].`);
  for (const name of asks) {
    if (!names.includes(name))
      throw new Error(
        `${here} asks "${name}", which is not one of the command's inputs (${names.join(', ') || 'it has none'}) [command-asks].`,
      );
    if (given?.includes(name)) throw new Error(`${here} both asks and is given "${name}"; it is one or the other [command-asks].`);
  }
  for (const field of input) {
    if (asks.includes(field.name) || given?.includes(field.name)) continue;
    if (field.required !== true || field.default !== undefined || field.when !== undefined) continue;
    throw new Error(
      `${here} asks ${asks.map((name) => `"${name}"`).join(', ')} and leaves out "${field.name}", which the command requires with no default ` +
        `and no "when": ask it, give it a default, or make it optional [command-asks].`,
    );
  }
  return asks;
}
