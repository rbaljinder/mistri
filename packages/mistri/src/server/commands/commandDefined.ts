/**
 * Questions defined in rows, as a command asks them (`field.defined`): the rows of `from` with the columns a row-defined field's have
 * (shared/definedFields.ts), those `whose` names the command's record by and
 * those that name none. Prepare reads them for the form to draw, and the
 * command's own transaction reads them again where it runs, so the answers
 * are judged against the questions as they stand when they are written —
 * not as the form saw them — and in the reader's tenant, through the same
 * scoped reads as the handler's.
 */
import type { WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import type { QueryPerson } from '@mistriwork/engine/shared/query.js';
import { boundChoiceMatch, boundRecordQuery, recordColumnsIn, type AppCommandField } from '../../shared/command.js';
import type { CommandChoiceMatch } from '@mistriwork/engine/schema/model.js';
import type { Condition } from '@mistriwork/engine/shared/filter.js';
import { DEFINITIONS_MOST, type DefinedField } from '@mistriwork/engine/shared/definedFields.js';
import {
  DEFINED_REASONS,
  definedBreaks,
  definitionColumns,
  definitionFilter,
  readDefinitions,
} from '@mistriwork/engine/shared/definedValues.js';
import type { AnyBusinessCommand, BusinessCommandActor } from './businessCommands.js';
import type { CommandCatalog, UntypedRow } from './commandDb.js';
import { compileWhen, whenHolds, whenPerson, type CommandPeople } from './commandWhen.js';

type DefinedInput = Extract<AppCommandField, { type: 'defined' }>;

/** The command's inputs whose questions are rows. */
export const definedInputs = (command: AnyBusinessCommand): DefinedInput[] =>
  command.fields.filter((field): field is DefinedInput => field.type === 'defined');

/** Each defined input's questions, by input name, for this record (none for a command that names no record). */
export async function readCommandDefinitions(
  reader: Pick<WriteTransaction, 'query'>,
  catalog: CommandCatalog,
  command: AnyBusinessCommand,
  record?: Readonly<UntypedRow>,
): Promise<Record<string, DefinedField[]>> {
  const read: Record<string, DefinedField[]> = {};
  for (const field of definedInputs(command)) {
    const from = catalog[field.from];
    // The footprint holds every table the command reads, by the definition check (businessCommands.ts).
    if (!from) throw new Error(`Command input "${field.name}" asks the questions in "${field.from}", which its footprint does not hold.`);
    // The record's own key is what `whose` holds: one column, by the catalog check (shared/command.ts).
    const key = field.whose === undefined ? undefined : catalog[command.target]?.key;
    const value = key?.length === 1 && record ? record[key[0]] : undefined;
    const filter = definitionFilter(field.whose, value);
    const rows = await reader.query({
      table: field.from,
      columns: definitionColumns(from.meta, field.whose),
      ...(filter ? { filter } : {}),
      limit: DEFINITIONS_MOST,
      offset: 0,
    });
    read[field.name] = readDefinitions(rows.rows, field.whose);
  }
  return read;
}

/**
 * The answers judged against the questions read in the command's own
 * transaction: a required one left empty, a value of the wrong kind, a choice
 * outside the list, or a key no question asks. The first break, by its path
 * (`answers.os`) and the fixed sentence the record page says it with, which
 * the executor refuses as invalid input; undefined when every answer holds.
 */
export async function definedAnswerBreak(
  reader: Pick<WriteTransaction, 'query'>,
  catalog: CommandCatalog,
  command: AnyBusinessCommand,
  input: unknown,
  record?: Readonly<UntypedRow>,
): Promise<{ path: string; reason: string } | undefined> {
  if (!definedInputs(command).length) return undefined;
  const given = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const questions = await readCommandDefinitions(reader, catalog, command, record);
  for (const [name, fields] of Object.entries(questions)) {
    const answers = given[name] && typeof given[name] === 'object' ? (given[name] as Record<string, unknown>) : {};
    const [broken] = definedBreaks(fields, answers, { extras: true });
    if (broken) return { path: `${name}.${broken.key}`, reason: DEFINED_REASONS[broken.reason] };
  }
  return undefined;
}

type SourcedInput = Extract<AppCommandField, { type: 'choice' | 'choices' }> & {
  source: NonNullable<Extract<AppCommandField, { type: 'choice' }>['source']>;
};

/** The command's choices offered from a table's rows (`field.choice({ from, label })`), at the input's top level. */
const sourcedInputs = (command: AnyBusinessCommand): SourcedInput[] =>
  command.fields.filter(
    (field): field is SourcedInput => (field.type === 'choice' || field.type === 'choices') && field.source !== undefined,
  );

/**
 * A choice from a table judged in the command's own transaction: each key given must name a row of `from` the
 * reader may read there (the same scoped read the handler's are), so a key the form never offered — another
 * tenant's, a row the policy hides, one deleted since — is refused at its field, as a choice outside a list is.
 * Always read here, by the key column, never answered from the form's cache (forms/choiceCache.ts): that cache draws
 * the form; it does not admit a submission.
 */
export async function sourcedChoiceBreak(
  reader: Pick<WriteTransaction, 'query'>,
  command: AnyBusinessCommand,
  input: unknown,
): Promise<{ path: string; reason: string } | undefined> {
  const given = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  for (const field of sourcedInputs(command)) {
    const value = given[field.name];
    const keys = (Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value]).filter(
      (key): key is string | number => typeof key === 'string' || typeof key === 'number',
    );
    if (!keys.length) continue;
    const unique = [...new Set(keys)];
    const picked: Condition = { column: field.source.by, op: 'in', value: unique };
    /* A `where` over the other answers is bound here, in the same read: a pick the form would not have offered beside
       the answers sent (a forged pair) is refused as any other key outside the choices is. */
    const bound = field.source.match ? boundChoiceMatch(field.source.match, given) : undefined;
    if (field.source.match && !bound) return { path: field.name, reason: 'This is not one of the choices.' };
    const rows = await reader.query({
      table: field.source.from,
      columns: [field.source.by],
      filter: { groups: bound ? choiceConditions(bound).map((group) => [picked, ...group]) : [[picked]] },
      limit: unique.length + 1,
      offset: 0,
    });
    const found = new Set(rows.rows.map((row) => String(row[field.source.by])));
    if (unique.some((key) => !found.has(String(key)))) return { path: field.name, reason: 'This is not one of the choices.' };
  }
  return undefined;
}

const CHOICE_OPERATOR = { eq: '=', ne: '!=', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;

/** A bound `where` (or its tests that read no answer, forms/choiceCache.ts `choiceNarrowing`) as the engine's filter:
    its groups either-or, each group's tests all at once. */
export const choiceConditions = (bound: CommandChoiceMatch): Condition[][] =>
  bound.map((group) =>
    group.map((test): Condition => {
      if (test.values.length === 1 && test.values[0] === null)
        return { column: test.column, op: test.operator === 'ne' ? 'isNotNull' : 'isNull' };
      /* Bound, so every operand is a value (boundChoiceMatch); a list never holds a null (the grammar's `in` takes none). */
      const values = test.values as readonly (string | number | boolean)[];
      /* A boolean stays a boolean, as it does in a single `=`: PostgreSQL compares a boolean column with `true`, not with 1.
         `Condition`'s list type names no boolean, but buildWhere binds each element as it binds a single value. */
      if (values.length > 1 && test.operator === 'eq') return { column: test.column, op: 'in', value: [...values] as (string | number)[] };
      return { column: test.column, op: CHOICE_OPERATOR[test.operator], value: values[0] };
    }),
  );

type ReferenceField = Extract<AppCommandField, { type: 'reference' }> & { query: string };

interface SubmittedReference {
  readonly path: string;
  readonly field: ReferenceField;
  readonly value: string | number;
}

/** Collect every submitted non-empty reference input that declares a `query` (top-level or inside groups). */
function submittedQueriedReferences(fields: readonly AppCommandField[], values: unknown, prefix = ''): SubmittedReference[] {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  const bag = values as Record<string, unknown>;
  const out: SubmittedReference[] = [];
  for (const field of fields) {
    const path = prefix ? `${prefix}.${field.name}` : field.name;
    const value = bag[field.name];
    if (field.type === 'group') {
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          out.push(...submittedQueriedReferences(field.fields, item, `${path}[${index}]`));
        });
      } else if (value && typeof value === 'object') {
        out.push(...submittedQueriedReferences(field.fields, value, path));
      }
      continue;
    }
    if (field.type !== 'reference' || !field.query) continue;
    if ((typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isFinite(value))) {
      out.push({ path, field: field as ReferenceField, value });
    }
  }
  return out;
}

/**
 * Re-check every `field.reference(..., { query })` server-side in the command's own transaction so a caller cannot
 * submit a reference ID the picker's query excludes (e.g. an on-leave driver or an unavailable vehicle).
 */
export async function referenceQueryBreak(
  reader: Pick<WriteTransaction, 'query' | 'count' | 'aggregate'>,
  catalog: CommandCatalog,
  command: AnyBusinessCommand,
  input: unknown,
  options: {
    readonly targets: readonly UntypedRow[];
    readonly now: Date;
    readonly me?: QueryPerson;
    readonly actor?: BusinessCommandActor;
    readonly people?: CommandPeople;
  },
): Promise<{ path: string; reason: string } | undefined> {
  const submitted = submittedQueriedReferences(command.fields, input);
  if (!submitted.length) return undefined;
  let resolvedMe = options.me;
  let lookedUpMe = resolvedMe !== undefined;

  for (const entry of submitted) {
    const tableKey = Object.hasOwn(catalog, entry.field.from)
      ? entry.field.from
      : Object.keys(catalog).find((key) => catalog[key].meta.id === entry.field.from || catalog[key].meta.name === entry.field.from);
    if (!tableKey) continue;
    const table = catalog[tableKey];
    const queryTexts: string[] = [];
    if (recordColumnsIn(entry.field.query).length > 0) {
      if (!options.targets.length) continue;
      for (const target of options.targets) {
        const bound = boundRecordQuery(entry.field.query, target);
        if (bound === null) return { path: entry.path, reason: 'This is not one of the choices.' };
        queryTexts.push(bound);
      }
    } else {
      queryTexts.push(entry.field.query);
    }

    for (const queryText of queryTexts) {
      if (!lookedUpMe && options.actor) {
        const person = await whenPerson(reader, options.actor, options.people, [queryText]);
        if (person !== undefined) {
          resolvedMe = person;
          lookedUpMe = true;
        }
      }
      let compiled: ReturnType<typeof compileWhen>;
      try {
        compiled = compileWhen(table, queryText, options.now, resolvedMe);
      } catch {
        /* A query that walks a join path outside single-table transaction filters cannot be compiled here; skip rather
           than refusing a valid command. */
        continue;
      }
      if (compiled.none) return { path: entry.path, reason: 'This is not one of the choices.' };
      const picked: Condition = { column: entry.field.by, op: '=', value: entry.value };
      if (!compiled.derived.size) {
        const groups = compiled.filter.groups.length ? compiled.filter.groups.map((group) => [picked, ...group]) : [[picked]];
        const found = await reader.query({
          table: tableKey,
          columns: [entry.field.by],
          filter: { groups },
          limit: 1,
          offset: 0,
        });
        if (!found.rows.length) return { path: entry.path, reason: 'This is not one of the choices.' };
      } else {
        const found = await reader.query({
          table: tableKey,
          filter: { groups: [[picked]] },
          limit: 2,
          offset: 0,
        });
        if (!found.rows.length) return { path: entry.path, reason: 'This is not one of the choices.' };
        const held = await whenHolds(reader, catalog, tableKey, compiled, found.rows, options.now);
        if (!held.some(Boolean)) return { path: entry.path, reason: 'This is not one of the choices.' };
      }
    }
  }
  return undefined;
}
