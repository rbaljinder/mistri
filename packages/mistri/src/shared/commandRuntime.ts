/**
 * Lightweight command runtime helpers shared by client surfaces, server execution,
 * and command manifest parsers: input limits, format/date/mask predicates, choice
 * filtering/filling, and `record.<column>` query binding. Kept free of manifest
 * parsing so client bundles never pull in command definition parsers.
 */
import type { CommandChoiceMatch, CommandChoiceTest } from '@mistriwork/engine/schema/model.js';
import type { AppCommandField } from '../../schema/command.js';
import { quoteValue } from '@mistriwork/engine/shared/query.js';
import { maskQuoted } from '@mistriwork/engine/shared/maskQuoted.js';
import { isIsoDate } from '@mistriwork/engine/shared/commandWire.js';

export { BULK_LIMIT, commandFieldsDeep, commandKeyText, isIsoDate } from '@mistriwork/engine/shared/commandWire.js';

/** A served reference without `targets` names one record. */
export const commandTargets = (reference: { targets?: 'one' | 'many' }): 'one' | 'many' => reference.targets ?? 'one';

/**
 * The caps a command's input declaration and its values live under. A list
 * of fields (the command's own, or a group's) holds at most `listFields`; the
 * whole declaration, groups and their members at every depth, at most
 * `totalFields`; a group may hold a group, and no deeper (`depth`). A
 * repeating group admits at most `repeatRows` rows, and on a public form at
 * most `publicRepeatRows`; a public submission's input is at most
 * `publicInputBytes` of JSON, inside the envelope bound every command has.
 */
export const COMMAND_INPUT_LIMITS = Object.freeze({
  listFields: 32,
  totalFields: 128,
  depth: 2,
  repeatRows: 50,
  publicRepeatRows: 10,
  choiceOptions: 100,
  publicInputBytes: 32_768,
  /** The most files one `field.files` takes, and its `max` where it says none. */
  files: 20,
  filesDefault: 10,
});

/** A held file's id as a form sends it: 32 random bytes, base64url (server/commands/stagedFiles.ts). Only its hash is kept. */
export const STAGED_FILE_ID = /^[A-Za-z0-9_-]{43}$/;

/** Whether a file's media type is one an `accept` list takes; an absent list takes every type. */
export function acceptsMedia(accept: readonly string[] | undefined, type: string): boolean {
  if (!accept?.length) return true;
  const media = type.toLowerCase();
  return accept.some((pattern) => (pattern.endsWith('/*') ? media.startsWith(pattern.slice(0, -1)) : media === pattern));
}

/* A moment, as ISO 8601 says one: a date, a time to the minute or finer, and a zone — `Z` or an offset. The
   separator may be the `T` or a space, as Postgres writes a timestamptz (`2026-10-12 19:16:00-04`). */
const INSTANT = /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?(Z|[+-](?:0\d|1[0-4])(?::?[0-5]\d)?)$/;

/**
 * A moment as one spelling: the UTC instant `YYYY-MM-DDTHH:MM:SS.sssZ` it names, or undefined. A value with no zone
 * is not one — the same wall time is a different moment in every zone — and a `Date` is read as the moment it holds.
 * Beyond milliseconds a fraction is dropped, as a JavaScript date keeps it.
 */
export function isoInstant(value: unknown): string | undefined {
  let time: number;
  if (value instanceof Date) time = Date.prototype.getTime.call(value);
  else {
    if (typeof value !== 'string' || value.length > 40) return undefined;
    const match = INSTANT.exec(value);
    if (!match || !isIsoDate(match[1])) return undefined;
    const [, date, hour, minute, seconds = '00', fraction = '', zone] = match;
    const digits = zone.replace(':', '');
    const offset = zone === 'Z' ? 0 : (zone[0] === '-' ? -1 : 1) * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5) || 0));
    time = Date.parse(`${date}T${hour}:${minute}:${seconds}.${fraction.padEnd(3, '0').slice(0, 3)}Z`) - offset * 60_000;
  }
  if (!Number.isFinite(time)) return undefined;
  const at = new Date(time);
  return at.getUTCFullYear() >= 0 && at.getUTCFullYear() <= 9999 ? at.toISOString() : undefined;
}

/** The most references a `record.<path>` follows from the target (`record.customer_id.region_id.code` is two):
 * each hop is a read, and a longer chain is the handler's to walk. */
export const RECORD_HOPS = 2;

/** A field's label when it gives none, read from its key: `applicant_email` is "Applicant email", `reviewerId` "Reviewer id". */
export function fieldLabel(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A declared pattern, matched whole: what the browser and the server both test a value against. */
export const fieldPattern = (source: string): RegExp => new RegExp(`^(?:${source})$`);

/* A mask: `0` a digit, `a` a letter, `*` either, anything else a character drawn as written. It is the value's
   pattern too, over what its places hold. */
export function maskPattern(mask: string): string {
  return [...mask].map((c) => (c === '0' ? '\\d' : c === 'a' ? '[A-Za-z]' : c === '*' ? '[A-Za-z0-9]' : '')).join('');
}

/* A month, `YYYY-MM`. */
export const isIsoMonth = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
/* A time of day, `HH:MM` on a 24-hour clock: one spelling, so bounds and siblings compare as text. */
export const isIsoTime = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
/** A color as a text field asks it (`as: 'color'`): `#` and six hex digits, as a column's color format keeps one. */
export const isHexColor = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

/** The locale whose column a reader sees a table's choices by, and that column. */
export interface ChoiceLabel {
  readonly locale: string;
  readonly column: string;
}

/** The `labelColumns` entry for a reader in `locale`: theirs, else its language's (`es-MX` → `es`); none where neither is named. */
export function choiceLabelColumn(
  source: { readonly labelColumns?: Readonly<Record<string, string>> },
  locale: string | undefined,
): ChoiceLabel | undefined {
  if (!source.labelColumns || !locale) return undefined;
  const named = Object.entries(source.labelColumns);
  for (let tag = locale.toLowerCase(); tag; tag = tag.includes('-') ? tag.slice(0, tag.lastIndexOf('-')) : '') {
    const hit = named.find(([key]) => key.toLowerCase() === tag);
    if (hit) return { locale: hit[0], column: hit[1] };
  }
  return undefined;
}

/** A table's rows as choices: each by its reader's column where it says one, else by `labelColumn`. Read in `labelColumn`'s
    order, they are put in the reader's when a localized column shows them and no `sort` is said: collated here, not by the
    database, so both engines agree and a row shown by its fallback sits among the rest. */
export function choiceOptions(
  rows: readonly Record<string, unknown>[],
  source: { readonly by: string; readonly labelColumn: string; readonly sort?: unknown },
  local?: ChoiceLabel,
): { value: string | number; label: string }[] {
  const options = rows.map((row) => {
    const value = row[source.by] as string | number;
    const localized = local ? row[local.column] : undefined;
    const label = localized != null && String(localized).trim() ? String(localized) : String(row[source.labelColumn] ?? value);
    return { value, label };
  });
  if (local && !source.sort) {
    const collator = new Intl.Collator(local.locale);
    options.sort((a, b) => collator.compare(a.label, b.label));
  }
  return options;
}

/* A field that starts from another input's pick: the input and the column or key it names. */
export const answerStart = (item: AppCommandField): [string, string] | undefined => {
  const start = item.type === 'group' || item.type === 'lines' ? undefined : item.default;
  return start && typeof start === 'object' && 'answer' in start ? (start.answer.split('.') as [string, string]) : undefined;
};

/** The inputs of `list` that start from the pick of the choice `named` beside them: each input and the column or key
    of the pick it takes. A line's choice is judged among its own line's inputs, so it fills that line only. */
export function choiceFills(list: readonly AppCommandField[], named: string): Record<string, string> {
  const fills: Record<string, string> = {};
  for (const item of list) {
    const asked = answerStart(item);
    if (asked && asked[0] === named) fills[item.name] = asked[1];
  }
  return fills;
}

/** The columns of a table choice's rows its siblings start from, in name order: what a served row carries besides its
    `where` columns, and what the form reads beside the key and the label. */
export const choiceFillColumns = (list: readonly AppCommandField[], named: string): string[] =>
  [...new Set(Object.values(choiceFills(list, named)))].sort();

/** `choiceFillColumns` for every choice of a list and of the groups in it, by the choice itself. */
export function choiceFillColumnsDeep(
  list: readonly AppCommandField[],
  into = new Map<AppCommandField, string[]>(),
): Map<AppCommandField, string[]> {
  for (const item of list) {
    if (item.type === 'group') choiceFillColumnsDeep(item.fields, into);
    else if (item.type === 'choice') into.set(item, choiceFillColumns(list, item.name));
  }
  return into;
}

/** The fields of the input a choice's `where` reads the answers of. */
export const choiceAnswers = (match: CommandChoiceMatch): string[] => [
  ...new Set(
    match.flat().flatMap((test) => test.values.flatMap((value) => (value !== null && typeof value === 'object' ? [value.answer] : []))),
  ),
];

/** The columns of `from` a choice's `where` compares, in name order: what a served row carries. */
export const choiceWhereColumns = (match: CommandChoiceMatch | undefined): string[] =>
  match ? [...new Set(match.flat().map((test) => test.column))].sort() : [];

/* An answer not given: absent, null, an empty box, or no picks. */
const unanswered = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length);

/** A choice's `where` with each answer it reads said as its value, or undefined while one is not given (nothing is
    offered until it is). An answer of several values is not one a `where` reads. */
export function boundChoiceMatch(match: CommandChoiceMatch, answers: Readonly<Record<string, unknown>>): CommandChoiceMatch | undefined {
  const bound: CommandChoiceTest[][] = [];
  for (const group of match) {
    const tests: CommandChoiceTest[] = [];
    for (const test of group) {
      const values: Array<string | number | boolean | null> = [];
      for (const value of test.values) {
        if (value === null || typeof value !== 'object') {
          values.push(value as string | number | boolean | null);
          continue;
        }
        const given = Object.hasOwn(answers, value.answer) ? answers[value.answer] : undefined;
        if (unanswered(given) || (typeof given !== 'string' && typeof given !== 'number' && typeof given !== 'boolean')) return undefined;
        values.push(given);
      }
      tests.push({ column: test.column, operator: test.operator, values });
    }
    bound.push(tests);
  }
  return bound;
}

/* A value as a comparison reads it: a flag as 1 or 0 (SQLite keeps it so), a number written as text as that number. */
const comparable = (value: unknown): string | number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  const text = String(value);
  return /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : text;
};

/** Whether a served row's `where` columns (`option.row`) meet a bound `where`: as the database would answer it, a
    null meeting nothing but `is empty`. */
export function choiceRowHolds(bound: CommandChoiceMatch, row: Readonly<Record<string, unknown>> | undefined): boolean {
  const test = (t: CommandChoiceTest): boolean => {
    const value = comparable(row && Object.hasOwn(row, t.column) ? row[t.column] : null);
    if (t.values.length === 1 && t.values[0] === null) return (value === null) === (t.operator === 'eq');
    if (value === null) return false;
    return t.values.some((operand) => {
      const other = comparable(operand);
      if (other === null || typeof other !== typeof value) return t.operator === 'ne' && other !== null;
      switch (t.operator) {
        case 'eq':
          return value === other;
        case 'ne':
          return value !== other;
        case 'lt':
          return value < other;
        case 'lte':
          return value <= other;
        case 'gt':
          return value > other;
        case 'gte':
          return value >= other;
      }
    });
  };
  return bound.some((group) => group.every(test));
}

const SAID_OPERATOR = { eq: '=', ne: '!=', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;
/* A literal as the query language reads it whatever it holds: text quoted, so a word is never a column. */
const saidLiteral = (value: unknown): string =>
  typeof value === 'string' ? `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : String(value);

/** A bound `where` said in the query language, for a read of its own (`/api/run`). */
export const choiceMatchText = (bound: CommandChoiceMatch): string =>
  bound
    .map((group) =>
      group
        .map((t) =>
          t.values.length === 1 && t.values[0] === null
            ? `${t.column} ${t.operator === 'ne' ? 'is not empty' : 'is empty'}`
            : t.values.length > 1
              ? `${t.column} in (${t.values.map(saidLiteral).join(', ')})`
              : `${t.column} ${SAID_OPERATOR[t.operator]} ${saidLiteral(t.values[0])}`,
        )
        .join(' and '),
    )
    .join(' or ');

/* `record.<column>` in a picker's query: the column of the record the command
   acts on, the word a timeline's `side` already reads it by. */
const RECORD_WORD = /(?<![\w$.])record\.([A-Za-z_]\w*)/g;

/** The record's columns a reference input's query names (`sales_order_id = record.id`). */
export const recordColumnsIn = (query: string): string[] => [...maskQuoted(query).matchAll(RECORD_WORD)].map((m) => m[1]);

/**
 * A picker's query with the record's values in place of its `record.<column>`
 * words, as prepare serves it: null when one of them is empty (or not the
 * reader's to see), which offers nothing rather than every row.
 */
export function boundRecordQuery(query: string, row: Readonly<Record<string, unknown>>): string | null {
  let out = query;
  for (const m of [...maskQuoted(query).matchAll(RECORD_WORD)].reverse()) {
    const value = row[m[1]];
    if (value === null || value === undefined) return null;
    out = `${out.slice(0, m.index)}${quoteValue(value)}${out.slice(m.index + m[0].length)}`;
  }
  return out;
}
