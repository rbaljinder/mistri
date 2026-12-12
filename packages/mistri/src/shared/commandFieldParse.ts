/**
 * Command input field declaration parser (`parseCommandFields`), separated from
 * command catalog/reference resolution and lightweight runtime helpers so each
 * module stays focused and client surfaces never pull in declaration parsing.
 */
import type { CommandChoiceMatch, CommandChoiceSource, CommandFieldPresentation } from '@mistriwork/engine/schema/model.js';
import type { AppCommandChoice, AppCommandField, CommandFieldDefault, CommandRichTextMentions } from '../../schema/command.js';
import { unknownKey } from '@mistriwork/engine/shared/suggest.js';
import { TEXT_RULE_MOST as TEXT_INPUT_MOST } from '@mistriwork/engine/shared/textRules.js';
import { RICH_TEXT_MOST } from '@mistriwork/engine/shared/richText.js';
import { mentionLabelColumns } from '@mistriwork/engine/shared/mentionLabel.js';
import { isMessageRef } from '@mistriwork/engine/shared/appMessages.js';
import { canonicalLocale } from '@mistriwork/engine/shared/appLocale.js';
import {
  COMMAND_INPUT_LIMITS,
  RECORD_HOPS,
  answerStart,
  choiceAnswers,
  commandFieldsDeep,
  fieldLabel,
  fieldPattern,
  isIsoDate,
  isIsoMonth,
  isIsoTime,
  isoInstant,
  recordColumnsIn,
} from './commandRuntime.js';

const reserved = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const fail = (where: string, reason: string): never => {
  throw new Error(`${where}: ${reason}.`);
};

function record(raw: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ![null, Object.prototype].includes(Object.getPrototypeOf(raw)))
    return fail(where, 'expected a plain data object');
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string') return fail(where, 'unknown command metadata property');
    if (!keys.includes(key)) throw new Error(`${where} ${unknownKey(key, keys)}.`);
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)!;
    if (!descriptor.enumerable || !('value' in descriptor)) return fail(where, 'expected enumerable data properties');
    result[key] = descriptor.value;
  }
  return result;
}

function text(raw: unknown, where: string, limit = 500): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > limit)
    return fail(where, `expected nonempty text of at most ${limit} characters`);
  return raw.trim();
}

/* An input's words: text, or a `msg()` kept as it is written. The loader says each in the App's own words for the
   server and in each reader's for the form (businessCommands.ts withCommandWords, apps.ts); the browser parses only
   what was said. */
function caption(raw: unknown, where: string, limit = 500): string {
  return isMessageRef(raw) ? (raw as unknown as string) : text(raw, where, limit);
}

/* A mention's label: a column, or a template of the people's own columns ('{first_name} {last_name}', mentionLabel.ts). */
function mentionLabel(raw: unknown, where: string): string {
  if (typeof raw !== 'string' || !raw.includes('{')) return name(raw, where);
  const read = mentionLabelColumns(raw);
  if ('problem' in read) return fail(where, `label ${read.problem}`);
  for (const column of read.columns) name(column, `${where}, label "${raw}"`);
  return raw;
}

function name(raw: unknown, where: string, qualified = false): string {
  if (typeof raw !== 'string' || raw.length > 128) return fail(where, 'expected a logical identifier');
  const parts = raw.split('.');
  if (parts.length > (qualified ? 2 : 1) || parts.some((part) => !identifier.test(part) || reserved.has(part))) {
    return fail(where, 'expected a non-reserved logical identifier');
  }
  return raw;
}

/* `labelColumn` on a reference or choice source takes one column name, not a `{first_name} {last_name}` template. */
function labelColumnName(raw: unknown, where: string, from?: unknown): string {
  if (typeof raw === 'string' && raw.includes('{')) {
    const ofTable = typeof from === 'string' && from ? ` of "${from}"` : '';
    return fail(
      where,
      `labelColumn takes a single column name${ofTable}, not a template like ${JSON.stringify(raw)} — pass one column name (or a generated/computed display column)`,
    );
  }
  return name(raw, where);
}

/** A media type `accept` takes: `image/*` or `application/pdf`, lower case. */
const MEDIA_PATTERN = /^[a-z0-9][a-z0-9.+-]{0,63}\/(?:\*|[a-z0-9][a-z0-9.+-]{0,63})$/;

/** Dense, plain list items, each a data property. */
function items(raw: unknown, where: string, what: string, max: number, noun: string): unknown[] {
  if (
    !Array.isArray(raw) ||
    Object.getPrototypeOf(raw) !== Array.prototype ||
    raw.length > max ||
    Reflect.ownKeys(raw).length !== raw.length + 1
  )
    return fail(where, `${what} must be a dense list of at most ${max} ${noun}`);
  const result: unknown[] = [];
  for (let index = 0; index < raw.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
    if (!descriptor?.enumerable || !('value' in descriptor)) return fail(where, `${what} must contain only enumerable data ${noun}`);
    result.push(descriptor.value);
  }
  return result;
}

/** The names a field's `when` reads — the input's fields, the record's columns or paths, the tenant's shared
 * profile columns — or a throw where it does not parse. */
type ConditionNames = (
  text: string,
  where: string,
) => { fields: string[]; record: string[]; tenant: string[]; has: string[]; plain: string[] };
/** A choice's `where` compiled (commandDraft.ts choiceWhere): a bare name on the right that is one of `fields` is
 * that field's answer; or a throw where it does not parse. */
type ChoiceWhere = (text: string, where: string, fields: ReadonlySet<string>) => CommandChoiceMatch;

interface FieldRules {
  depth: number;
  publicForm: boolean;
  count: { fields: number };
  /* The condition compiler's reading of a `when` (commandDraft.ts draftNames), handed in by parseCommandInput
     (commandInputParse.ts): this module is in every page's module graph, the browser never parses a declaration,
     and a static import here put the compiler on every public page's first paint. */
  names: ConditionNames;
  /* The same compiler's reading of a choice's `where`, handed in beside it. */
  choiceWhere: ChoiceWhere;
}

/** An App icon's name, as a choice's icon is: what a `msg()` icon must say too. */
const choiceIcon = (raw: unknown): boolean => typeof raw === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(raw);

/** A `msg()` icon said as something no App icon is named, in a command's input said in one language: refused as a
 * written one is. The loader asks it of the source words and of each reader's (apps.ts). */
export function saidIconProblem(fields: readonly AppCommandField[], where: string): string | undefined {
  for (const { field, path } of commandFieldsDeep(fields))
    for (const option of 'options' in field && Array.isArray(field.options) ? (field.options as AppCommandChoice[]) : [])
      if (option.icon !== undefined && !choiceIcon(option.icon))
        return `${where}: "${path}" says the icon "${String(option.icon)}"; a choice's icon is an App icon's name, such as 'shield-check'.`;
  return undefined;
}

function choiceOption(raw: unknown, where: string, rules: FieldRules): AppCommandChoice {
  const o = record(raw, ['value', 'label', 'icon', 'help', 'when', 'values'], where);
  const value = o.value;
  if (!(typeof value === 'string' && value.trim() && value.length <= 120) && !(typeof value === 'number' && Number.isFinite(value))) {
    return fail(where, 'a choice value must be nonempty text of at most 120 characters or a finite number');
  }
  if (o.icon !== undefined && !isMessageRef(o.icon) && !choiceIcon(o.icon))
    return fail(where, "a choice's icon is an App icon's name, such as 'shield-check'");
  return {
    value: value as string | number,
    label: caption(o.label, where, 120),
    ...(o.icon === undefined ? {} : { icon: o.icon as string }),
    ...(o.help === undefined ? {} : { help: caption(o.help, where, 200) }),
    ...(o.when === undefined ? {} : { when: optionWhen(o.when, `${where} (${JSON.stringify(value)})`, rules) }),
    ...(o.values === undefined ? {} : { values: optionValues(o.values, `${where} (${JSON.stringify(value)})`) }),
  };
}

/* What picking an option fills into other inputs: keys other inputs name in `default: { answer: '<input>.<key>' }`,
   each a scalar the input then judges as it judges anything typed. */
function optionValues(raw: unknown, where: string): Readonly<Record<string, string | number | boolean | null>> {
  const at = `${where}: values`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(at, 'is an object of keys and their values: { usual_fee: 120 }');
  const entries = Object.entries(raw);
  if (!entries.length || entries.length > 20) return fail(at, 'holds one to twenty keys');
  for (const [key, value] of entries) {
    name(key, `${at}, "${key}"`);
    if (
      !(value === null || typeof value === 'boolean') &&
      !(typeof value === 'string' && value.length <= 500) &&
      !(typeof value === 'number' && Number.isFinite(value))
    )
      return fail(at, `"${key}" is text of at most 500 characters, a finite number, true, false or null`);
  }
  return Object.freeze(Object.fromEntries(entries)) as Readonly<Record<string, string | number | boolean | null>>;
}

/* An option offered only where the placing tenant's profile holds a condition (`tenant.country = 'IN'`). It reads
   the tenant alone: it is judged once, as the form is prepared or a public form is served, and the run refuses a
   withheld value by the same reading; a draft field or the record would make the list change as the person types. */
function optionWhen(raw: unknown, where: string, rules: FieldRules): string {
  const at = `${where}: when`;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 1000)
    return fail(at, "is a condition over the tenant's profile, as text: tenant.<column> (tenant.country = 'IN')");
  if (rules.depth) return fail(at, 'offers an option of a field of the input itself, not one inside a group');
  let names: { fields: string[]; record: string[]; tenant: string[]; has: string[]; plain: string[] };
  try {
    names = rules.names(raw.trim(), at);
  } catch (error) {
    return fail(at, (error as Error).message.replace(/^.*?: /, '').replace(/\.$/, ''));
  }
  const other = names.fields[0] ?? (names.record[0] === undefined ? undefined : `record.${names.record[0]}`);
  if (other !== undefined || !names.tenant.length)
    return fail(at, `${other === undefined ? 'reads no tenant column' : `reads ${other}`}; an option's when reads only tenant.<column>`);
  return raw.trim();
}

const FORMATS = new Set(['email', 'url', 'phone', 'member']);

/** A rich text input's most characters of stored HTML, unless it says otherwise: room for a long note with a table in it. */
const RICH_TEXT_FIELD_DEFAULT = 65_536;

/* What a field starts as. A literal, today, now and the record's own value
   are the browser's or prepare's to fill in, so only the shape is judged
   here; whether a literal passes the field's own checks is the server's,
   where the command is defined (businessCommands.ts). */
const START_WORDS: Record<string, readonly string[]> = { today: ['date'], now: ['datetime'], me: ['text'] };
function fieldStart(raw: unknown, made: AppCommandField, where: string, rules: FieldRules): CommandFieldDefault {
  const at = `${where}: default`;
  if (made.type === 'group') return fail(where, 'a group starts as its fields do; give each of them its default');
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const start = raw as Record<string, unknown>;
    const word =
      Object.keys(start).length === 1
        ? (start.auto ??
          (typeof start.record === 'string'
            ? 'record'
            : typeof start.tenant === 'string'
              ? 'tenant'
              : typeof start.answer === 'string'
                ? 'answer'
                : undefined))
        : undefined;
    if (word === 'record' || word === 'me' || word === 'tenant') {
      if (rules.publicForm) return fail(at, 'a public form has no record, no reader and no member to start a field from');
      if (rules.depth)
        return fail(at, `${word === 'me' ? 'me' : `{ ${word as string} }`} fills a field of the input itself, not one inside a group`);
    }
    if (word === 'record') {
      // A column of the record, or one its references reach (`customer_id.default_rate`), judged against them where bound.
      const path = String(start.record).split('.');
      if (path.length > RECORD_HOPS + 1)
        return fail(at, `{ record: '${String(start.record)}' } follows more than ${RECORD_HOPS} references; read a nearer column`);
      for (const part of path) name(part, at);
      return { record: start.record as string };
    }
    if (word === 'tenant') return { tenant: name(start.tenant, at) };
    if (word === 'answer') {
      // Which input it is, and that it is a choice beside this one, is judged where the siblings are known (fieldList).
      const parts = String(start.answer).split('.');
      if (parts.length !== 2)
        return fail(at, "{ answer } names a choice input and a column or value key of its pick: { answer: 'treatment.usual_fee' }");
      for (const part of parts) name(part, at);
      return { answer: start.answer as string };
    }
    if (typeof word === 'string' && START_WORDS[word]?.includes(made.type)) return { auto: word as 'today' | 'now' | 'me' };
    return fail(
      at,
      'is a literal, today (a date field), now (a datetime field), me (a text field), { record: column }, { tenant: column } or { answer: choice.column }',
    );
  }
  if (typeof raw === 'string' || typeof raw === 'boolean' || (typeof raw === 'number' && Number.isFinite(raw))) return raw;
  return fail(
    at,
    'is a literal, today (a date field), now (a datetime field), me (a text field), { record: column }, { tenant: column } or { answer: choice.column }',
  );
}

/* An input asked only while a condition over the draft holds: a bare name is another field of this input, and
   `record.<column>` the target's own. Its words are read here;
   the names it reads are judged beside its siblings (fieldList) and, for the record's, against the target where
   the command is bound (businessCommandAuthorization.ts), rollups and computed columns included. */
function fieldWhen(f: Record<string, unknown>, where: string, rules: FieldRules): string {
  const at = `${where}: when`;
  if (typeof f.when !== 'string' || !f.when.trim() || f.when.length > 1000)
    return fail(at, "is a condition over the draft, as text: another field's name (trade_in = true) or record.<column>");
  if (f.type === 'group') return fail(at, "is a single field's: a group is asked whole");
  if (rules.depth) return fail(at, 'asks a field of the input itself, not one inside a group');
  let names: { fields: string[]; record: string[]; tenant: string[]; has: string[]; plain: string[] };
  try {
    names = rules.names(f.when.trim(), at);
  } catch (error) {
    return fail(at, (error as Error).message.replace(/^.*?: /, '').replace(/\.$/, ''));
  }
  if (names.record.length && rules.publicForm) return fail(at, `reads record.${names.record[0]}, and a public form has no record`);
  /* `tenant.<column>` is not refused: a tenant App's public form is placed with a tenant by its link's `?via=` or its
     mapped host, and the form is served with that tenant's truths bound (tenant/tenantPublicAsked.ts), as the
     submission is judged by them. A form placed with no tenant holds none of them. */
  return f.when.trim();
}

const MASK = /^[^\p{Cc}]{1,64}$/u;
/** How many characters a mask's places hold. */
const maskPlaces = (mask: string): number => [...mask].filter((c) => c === '0' || c === 'a' || c === '*').length;

const KEEPS = ['last4', 'hash', 'none', 'handler'] as const;
const PRESENTATIONS: Record<string, readonly string[]> = {
  number: ['slider', 'rating'],
  text: ['scan', 'color'],
  money: ['slider'],
  boolean: ['buttons'],
  choice: ['cards', 'buttons', 'select', 'radios'],
  choices: ['cards', 'select'],
};
const LIVE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const COMPONENT_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;

/** A rating's stars when it says none, and its bounds, as a column's rating takes them (appValidation's outOf). */
const RATING = { outOf: 5, least: 3, most: 10 } as const;

/* Choices read from a table: its rows by key, shown by a column, in the order of that column unless `sort` says one. */
function choiceSource(f: Record<string, unknown>, where: string): CommandChoiceSource {
  if (f.options !== undefined) return fail(where, 'names its options or a table to read them from (from), not both');
  if (f.labelColumn === undefined)
    return fail(
      where,
      `reads its choices from "${String(f.from)}" and needs labelColumn: the column each is shown by` +
        (typeof f.label === 'string' ? " (label is the field's own title, and no longer names that column)" : ''),
    );
  let sort: CommandChoiceSource['sort'];
  if (f.sort !== undefined) {
    const said = record(f.sort, ['column', 'direction'], `${where}, sort`);
    if (said.direction !== undefined && said.direction !== 'asc' && said.direction !== 'desc')
      return fail(where, "sort.direction is 'asc' or 'desc'");
    sort = { column: name(said.column, `${where}, sort.column`), direction: (said.direction as 'asc' | 'desc' | undefined) ?? 'asc' };
  }
  const labelColumns = f.labelColumns === undefined ? undefined : choiceLabelColumns(f.labelColumns, `${where}, labelColumns`);
  if (f.where !== undefined && (typeof f.where !== 'string' || !f.where.trim() || f.where.length > 1000))
    return fail(
      `${where}: where`,
      "is a condition over the rows of from, as text: a column compared with another field's answer (region = region)",
    );
  return {
    from: name(f.from, `${where}, from`, true),
    by: f.by === undefined ? 'id' : name(f.by, `${where}, by`),
    labelColumn: labelColumnName(f.labelColumn, `${where}, labelColumn`, f.from),
    ...(labelColumns ? { labelColumns } : {}),
    ...(sort ? { sort } : {}),
    ...(typeof f.where === 'string' ? { where: f.where.trim() } : {}),
  };
}

/* `labelColumns`: a column per locale tag, the tags kept as said once they are tags (`es`, `pt-BR`). Whether the App has a
   catalog for each is the load's to say (apps.ts commandsInWords), as it holds the catalogs. */
function choiceLabelColumns(raw: unknown, where: string): Readonly<Record<string, string>> {
  const said = record(raw, raw && typeof raw === 'object' ? Object.keys(raw) : [], where);
  const columns: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [locale, column] of Object.entries(said)) {
    const tag = canonicalLocale(locale);
    if (!tag || tag !== locale.trim()) return fail(where, `"${locale}" is not a locale tag, such as es or pt-BR`);
    if (seen.has(tag.toLowerCase())) return fail(where, `names "${locale}" twice`);
    seen.add(tag.toLowerCase());
    columns[tag] = name(column, `${where}.${locale}`);
  }
  if (!seen.size) return fail(where, "names a column per locale, such as { es: 'name_es' }");
  return Object.freeze(columns);
}

/* `as`: how the field is drawn, one its kind can be drawn as. */
function presentation(f: Record<string, unknown>, where: string): { as?: CommandFieldPresentation } {
  if (f.as === undefined) return {};
  const allowed = PRESENTATIONS[String(f.type)] ?? [];
  if (typeof f.as !== 'string' || !allowed.includes(f.as))
    return fail(
      where,
      allowed.length
        ? `as is how a ${String(f.type)} field is drawn: ${allowed.map((a) => `'${a}'`).join(', ')}`
        : `a ${String(f.type)} field is drawn one way; it takes no as`,
    );
  return { as: f.as as CommandFieldPresentation };
}

/* `input`: the App's own input component, by its name in `ui.inputs`. A public form's page draws it too: the code is
   served to a visitor like a public page's components, and the value is still the field's kind's to judge. */
function componentName(raw: unknown, where: string): string {
  if (typeof raw !== 'string' || !COMPONENT_NAME.test(raw))
    return fail(where, "input names one of the App's input components (ui.inputs) by its name");
  return raw;
}

/* `live`: lines said under a number as it is typed — expressions over the input's numbers, read where the siblings
   are known (fieldList), never sent. */
function liveLines(raw: unknown, where: string): Record<string, string> {
  const lines = record(raw, Object.keys(raw && typeof raw === 'object' ? raw : {}), `${where}, live`);
  const entries = Object.entries(lines);
  if (!entries.length || entries.length > 4) return fail(where, "live says one to four lines: { monthly: 'biweekly_gross * 26 / 12' }");
  for (const [word, expression] of entries) {
    if (!LIVE_NAME.test(word)) return fail(where, `live "${word}" is a short word, said after the figure`);
    if (typeof expression !== 'string' || !expression.trim() || expression.length > 500)
      return fail(where, `live "${word}" is an expression over this input's numbers, at most 500 characters`);
  }
  return Object.fromEntries(entries.map(([word, expression]) => [word, (expression as string).trim()]));
}

/** The input names a live line reads: the identifiers in its expression. */
const liveNames = (expression: string): string[] =>
  [...new Set(expression.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [])].filter((word) => !/^(?:and|or|not|true|false|null)$/.test(word));

function field(key: string, raw: unknown, where: string, rules: FieldRules): AppCommandField {
  const made = fieldShape(key, raw, where, rules);
  const start = (raw as { default?: unknown }).default;
  return start === undefined ? made : ({ ...made, default: fieldStart(start, made, where, rules) } as AppCommandField);
}

function fieldShape(key: string, raw: unknown, where: string, rules: FieldRules): AppCommandField {
  if (++rules.count.fields > COMMAND_INPUT_LIMITS.totalFields) {
    return fail(where, `a command declares at most ${COMMAND_INPUT_LIMITS.totalFields} fields, groups and their members included`);
  }
  /* A reference picker's words before 1.0, refused with the ones that replaced them. */
  for (const [old, now] of [
    ['resource', '"from": the resource the picker offers'],
    ['value', '"by": the key column a pick stores'],
  ] as const) {
    if (raw && typeof raw === 'object' && Object.hasOwn(raw, old)) throw new Error(`${where} has "${old}", which is now ${now}.`);
  }
  const f = record(
    raw,
    [
      'type',
      'label',
      'help',
      'placeholder',
      'optional',
      'min',
      'max',
      'format',
      'pattern',
      'message',
      'case',
      'integer',
      'step',
      'below',
      'above',
      'by',
      'labelColumn',
      'labelColumns',
      'sort',
      'where',
      'query',
      'options',
      'fields',
      'repeat',
      'keyed',
      'accept',
      'description',
      'mentions',
      'images',
      'default',
      'when',
      'from',
      'whose',
      'show',
      'copy',
      'mask',
      'sensitive',
      'live',
      'minor',
      'currency',
      'statement',
      'exclusive',
      'as',
      'input',
      'outOf',
      'tree',
    ],
    where,
  );
  if (f.keyed !== undefined)
    throw new Error(`${where} has "keyed", which is now sensitive: { keep: 'hash' }: one way to keep a value the App must not hold.`);
  if (f.optional !== undefined && typeof f.optional !== 'boolean') return fail(where, 'optional must be true or false');
  // Required unless it says otherwise: a form asks for what its command needs.
  // A group says its words as `description`, as a form's groups do; `help` stays under a single input.
  if (f.type === 'group' && f.help !== undefined)
    throw new Error(`${where} (a group field) ${unknownKey('help', ['type', 'label', 'optional', 'fields', 'repeat', 'description'])}.`);
  if (f.type === 'lines' && f.help !== undefined)
    throw new Error(
      `${where} (a lines field) ${unknownKey('help', ['type', 'label', 'from', 'show', 'copy', 'query', 'min', 'max', 'description'])}.`,
    );
  /* Example text inside an empty box: only a box has one, as a resource form's field takes it. */
  if (f.placeholder !== undefined) {
    if (!(['text', 'textarea', 'number', 'money'] as unknown[]).includes(f.type) || f.as === 'rating' || f.as === 'slider')
      return fail(
        where,
        `placeholder is example text inside an empty text, number or money box; a ${String(f.as ?? f.type)} field has none`,
      );
  }
  const base = {
    name: key,
    label: f.label === undefined ? fieldLabel(key) : caption(f.label, where, 120),
    ...(f.help === undefined ? {} : { help: caption(f.help, where) }),
    ...(f.placeholder === undefined ? {} : { placeholder: caption(f.placeholder, where, 256) }),
    ...((f.type === 'group' || f.type === 'lines') && f.description !== undefined ? { help: caption(f.description, where) } : {}),
    ...(f.optional === true ? {} : { required: true }),
    ...(f.when === undefined ? {} : { when: fieldWhen(f, where, rules) }),
    ...presentation(f, where),
    ...(f.input === undefined ? {} : { input: componentName(f.input, where) }),
  };
  const common = ['type', 'label', 'help', 'optional', 'default', 'when', 'as', 'input'];
  const extra = Object.keys(f).filter((key) => !common.includes(key));
  const only = (allowed: string[]) => {
    const stray = extra.find((key) => !allowed.includes(key));
    if (stray !== undefined) throw new Error(`${where} (a ${String(f.type)} field) ${unknownKey(stray, [...common, ...allowed])}.`);
  };
  const sibling = (key: 'below' | 'above') => (f[key] === undefined ? {} : { [key]: name(f[key], where) });
  if (f.type === 'text' || f.type === 'textarea') {
    only(['placeholder', 'min', 'max', 'format', 'pattern', 'message', 'case', 'mask', 'sensitive']);
    /* A code the camera reads is typed through no mask and never hidden: what was read is shown, to be corrected. A
       color is its own format, `#rrggbb`, which the picker writes and nothing else needs to say. */
    if (base.as === 'scan' && (f.mask !== undefined || f.sensitive !== undefined))
      return fail(where, "as: 'scan' shows the code it read, to be corrected by hand; it takes no mask and is not sensitive");
    if (base.as === 'color') {
      const stray = ['min', 'max', 'format', 'pattern', 'message', 'case', 'mask', 'sensitive'].find((key) => f[key] !== undefined);
      if (stray !== undefined) return fail(where, `as: 'color' is its own format, #rrggbb; it takes no ${stray}`);
    }
    if (f.mask !== undefined) {
      if (f.type !== 'text' || typeof f.mask !== 'string' || !MASK.test(f.mask) || !maskPlaces(f.mask))
        return fail(
          where,
          "mask is the shape a text's value is typed in: 0 a digit, a a letter, * either ('000-00-0000'), on a text field",
        );
      if (f.pattern !== undefined || f.format !== undefined)
        return fail(where, 'a mask is its own pattern; give a mask, a pattern or a format');
    }
    let sensitive: { keep: (typeof KEEPS)[number] } | undefined;
    if (f.sensitive !== undefined) {
      const said = record(f.sensitive, ['keep'], `${where}, sensitive`);
      if (f.type !== 'text' || !(KEEPS as readonly unknown[]).includes(said.keep))
        return fail(where, "sensitive is { keep: 'last4' | 'hash' | 'none' | 'handler' }, on a text field");
      if (f.default !== undefined) return fail(where, 'a sensitive field is never prefilled; it takes no default');
      if (said.keep === 'handler' && rules.depth)
        return fail(where, "keep: 'handler' is a field of the input itself, not one inside a group");
      sensitive = { keep: said.keep as (typeof KEEPS)[number] };
    }
    for (const bound of ['min', 'max'] as const) {
      if (f[bound] !== undefined && (!Number.isSafeInteger(f[bound]) || Number(f[bound]) < 1 || Number(f[bound]) > TEXT_INPUT_MOST)) {
        return fail(where, `${bound} must be a number of characters from 1 to ${TEXT_INPUT_MOST}`);
      }
    }
    if (f.min !== undefined && f.max !== undefined && Number(f.min) > Number(f.max)) return fail(where, 'min must not exceed max');
    if (f.format !== undefined && (f.type !== 'text' || !FORMATS.has(f.format as string)))
      return fail(where, 'format is "email", "url", "phone" or "member", on a text field');
    /* A member of the team (`field.member()`): an account id, picked from the team's names and judged by the server
       against the command's tenant where it runs. The team is the signed-in tenant's, so never a visitor's, and one
       value of the input itself, so the one place the server judges it holds every one. */
    if (f.format === 'member') {
      if (rules.publicForm) return fail(where, `input "${base.name}" names a member of the team; a public form has no team to name one of`);
      if (rules.depth) return fail(where, 'a member of the team is a field of the input itself, not one inside a group');
      const stray = ['min', 'pattern', 'case', 'mask', 'sensitive', 'placeholder'].find((key) => f[key] !== undefined);
      if (stray !== undefined) return fail(where, `a member of the team is picked from the team's names; it takes no ${stray}`);
      if (base.as !== undefined) return fail(where, "a member of the team is drawn as the team's names; it takes no as");
    }
    if (f.pattern !== undefined) {
      if (typeof f.pattern !== 'string' || !f.pattern || f.pattern.length > 500)
        return fail(where, "pattern must be a regular expression's source, at most 500 characters");
      try {
        fieldPattern(f.pattern);
      } catch {
        return fail(where, 'pattern is not a regular expression');
      }
    }
    // A mask is a pattern too, and its sentence is the author's to word ("Enter the 5 digits of your ZIP").
    if (f.message !== undefined && f.pattern === undefined && f.format === undefined && f.mask === undefined)
      return fail(where, 'message is what a pattern, format or mask says; give one');
    if (f.case !== undefined && f.case !== 'upper' && f.case !== 'lower') return fail(where, 'case is "upper" or "lower"');
    return {
      ...base,
      type: f.type,
      ...(f.min === undefined ? {} : { minLength: f.min as number }),
      ...(f.max === undefined ? {} : { maxLength: f.max as number }),
      ...(f.format === undefined ? {} : { format: f.format as 'email' | 'url' | 'phone' | 'member' }),
      ...(f.pattern === undefined ? {} : { pattern: f.pattern as string }),
      ...(f.message === undefined ? {} : { message: caption(f.message, where, 200) }),
      ...(f.case === undefined ? {} : { case: f.case as 'upper' | 'lower' }),
      ...(f.mask === undefined ? {} : { mask: f.mask as string }),
      ...(sensitive ? { sensitive } : {}),
    };
  }
  if (f.type === 'richText') {
    only(['min', 'max', 'mentions', 'images']);
    if (rules.publicForm && (f.mentions !== undefined || f.images !== undefined))
      return fail(where, `input "${base.name}" offers mentions or images; a public form may not read a directory or keep files`);
    if (f.max !== undefined && (!Number.isSafeInteger(f.max) || Number(f.max) < 1 || Number(f.max) > RICH_TEXT_MOST))
      return fail(where, `max must be a number of characters from 1 to ${RICH_TEXT_MOST}`);
    // The words a reader sees, not the markup kept: a body of 20 characters is 20 characters of text.
    if (f.min !== undefined && (!Number.isSafeInteger(f.min) || Number(f.min) < 1 || Number(f.min) > 16384))
      return fail(where, 'min must be a number of characters of text from 1 to 16384');
    let mentions: CommandRichTextMentions | undefined;
    if (f.mentions !== undefined) {
      for (const said of [f.mentions, (f.mentions as Record<string, unknown> | null)?.groups])
        if (said && typeof said === 'object' && Object.hasOwn(said, 'label'))
          throw new Error(`${where}, mentions has "label", which is now "labelColumn": the column a person is shown by.`);
      const m = record(f.mentions, ['from', 'by', 'labelColumn', 'groups'], `${where}, mentions`);
      /* The teams an @ names as well, as a display rule's `mentions.groups`: a command's
         reply or work note reached only people, though the conversation draws and tells a team. */
      const g =
        m.groups === undefined ? undefined : record(m.groups, ['from', 'by', 'labelColumn', 'through'], `${where}, mentions.groups`);
      mentions = {
        from: name(m.from, `${where}, mentions`, true),
        by: name(m.by, `${where}, mentions`),
        ...(m.labelColumn === undefined ? {} : { labelColumn: mentionLabel(m.labelColumn, `${where}, mentions`) }),
        ...(g
          ? {
              groups: {
                from: name(g.from, `${where}, mentions.groups`, true),
                by: name(g.by, `${where}, mentions.groups`),
                ...(g.labelColumn === undefined ? {} : { labelColumn: mentionLabel(g.labelColumn, `${where}, mentions.groups`) }),
                /* The link rows that put a person in a team, as a display rule's: a team no row
                   names has nobody to tell, so the editor does not offer it. */
                ...(g.through === undefined ? {} : { through: name(g.through, `${where}, mentions.groups`, true) }),
              },
            }
          : {}),
      };
    }
    return {
      ...base,
      type: 'richText',
      ...(f.min === undefined ? {} : { minLength: f.min as number }),
      maxLength: (f.max as number | undefined) ?? RICH_TEXT_FIELD_DEFAULT,
      ...(mentions ? { mentions } : {}),
      ...(f.images === undefined ? {} : { images: name(f.images, `${where}, images`, true) }),
    };
  }
  if (f.type === 'number' || f.type === 'money') {
    only(
      f.type === 'money'
        ? ['placeholder', 'min', 'max', 'step', 'minor', 'currency', 'below', 'above', 'live']
        : ['placeholder', 'min', 'max', 'integer', 'step', 'below', 'above', 'live', 'outOf'],
    );
    /* Stars: a whole number from one to the scale, which is its bounds, so it is said once (`outOf`) and the parser
       below holds it to them as it holds any integer field. */
    if (f.outOf !== undefined && base.as !== 'rating') return fail(where, "outOf is a rating's scale; give as: 'rating' too");
    if (base.as === 'rating') {
      const stray = ['min', 'max', 'step', 'integer', 'live'].find((key) => f[key] !== undefined);
      if (stray !== undefined) return fail(where, `a rating's bounds are its stars, 1 to outOf; it takes no ${stray}`);
      const outOf = f.outOf ?? RATING.outOf;
      if (!Number.isSafeInteger(outOf) || Number(outOf) < RATING.least || Number(outOf) > RATING.most)
        return fail(where, `outOf is a whole number of stars from ${RATING.least} to ${RATING.most}`);
      return {
        ...base,
        type: 'number',
        integer: true,
        min: 1,
        max: outOf as number,
        outOf: outOf as number,
        ...sibling('below'),
        ...sibling('above'),
      } as AppCommandField;
    }
    if (f.minor !== undefined && typeof f.minor !== 'boolean') return fail(where, 'minor must be boolean');
    if (f.currency !== undefined && (typeof f.currency !== 'string' || !/^[A-Z]{3}$/.test(f.currency)))
      return fail(where, "currency must be an ISO 4217 code such as 'EUR'");
    if (f.minor === true && f.step !== undefined)
      return fail(where, 'a minor-unit amount takes its precision from the currency, not a step');
    if (f.type === 'money' && f.step === undefined && f.minor !== true) f.step = 0.01;
    if (f.type === 'money' && f.min === undefined) f.min = 0;
    for (const key of ['min', 'max'] as const)
      if (f[key] !== undefined && (typeof f[key] !== 'number' || !Number.isFinite(f[key]))) fail(where, `${key} must be finite`);
    if (f.min !== undefined && f.max !== undefined && Number(f.min) > Number(f.max)) return fail(where, 'min must not exceed max');
    if (f.integer !== undefined && typeof f.integer !== 'boolean') return fail(where, 'integer must be boolean');
    if (
      f.step !== undefined &&
      (typeof f.step !== 'number' ||
        !Number.isFinite(f.step) ||
        f.step <= 0 ||
        f.step > 1e9 ||
        (f.integer === true && !Number.isSafeInteger(f.step)))
    )
      return fail(where, 'step must be a positive number, whole on an integer field');
    if (base.as === 'slider' && (f.min === undefined || f.max === undefined))
      return fail(where, "a slider runs between its ends: give min and max, or leave out as: 'slider'");
    return {
      ...base,
      type: f.type,
      ...(f.min === undefined ? {} : { min: f.min as number }),
      ...(f.max === undefined ? {} : { max: f.max as number }),
      ...(f.integer === undefined ? {} : { integer: f.integer as boolean }),
      ...(f.step === undefined ? {} : { step: f.step as number }),
      ...(f.minor === true ? { minor: true } : {}),
      ...(f.currency === undefined ? {} : { currency: f.currency as string }),
      ...sibling('below'),
      ...sibling('above'),
      ...(f.live === undefined ? {} : { live: liveLines(f.live, where) }),
    } as AppCommandField;
  }
  if (f.type === 'boolean') {
    only(['accept', 'statement']);
    if (f.accept !== undefined && f.accept !== true) return fail(where, 'accept must be true when it is given');
    // A box that must be checked is never left out: optional would make it a yes or a no again.
    if (f.accept === true && f.optional === true) return fail(where, 'a field that must be accepted cannot also be optional');
    // A statement is the words a checkbox stands beside, whether it must be checked or may be left: a consent to texts
    // is as long as the one to a credit check. A yes or a no drawn as two buttons has no box to stand beside.
    if (f.statement !== undefined && base.as === 'buttons')
      return fail(where, "statement is the words a checkbox stands beside; as: 'buttons' asks a yes or a no, and has none");
    if (f.accept === true && base.as === 'buttons')
      return fail(where, "a box that must be checked is a checkbox; as: 'buttons' asks a yes or a no");
    return {
      ...base,
      type: 'boolean',
      ...(f.accept === true ? { accept: true as const } : {}),
      ...(f.statement === undefined ? {} : { statement: caption(f.statement, `${where}, statement`, 2000) }),
    };
  }
  if (f.type === 'month') {
    only(['min', 'max', 'below', 'above']);
    for (const key of ['min', 'max'] as const)
      if (f[key] !== undefined && !isIsoMonth(f[key])) fail(where, `${key} must be a month, YYYY-MM`);
    if (f.min !== undefined && f.max !== undefined && String(f.min) > String(f.max)) return fail(where, 'min must not be after max');
    return {
      ...base,
      type: 'month',
      ...(f.min === undefined ? {} : { min: f.min as string }),
      ...(f.max === undefined ? {} : { max: f.max as string }),
      ...sibling('below'),
      ...sibling('above'),
    };
  }
  if (f.type === 'time') {
    only(['min', 'max', 'below', 'above']);
    for (const key of ['min', 'max'] as const)
      if (f[key] !== undefined && !isIsoTime(f[key])) fail(where, `${key} must be a time of day, HH:MM on a 24-hour clock`);
    if (f.min !== undefined && f.max !== undefined && String(f.min) > String(f.max)) return fail(where, 'min must not be after max');
    return {
      ...base,
      type: 'time',
      ...(f.min === undefined ? {} : { min: f.min as string }),
      ...(f.max === undefined ? {} : { max: f.max as string }),
      ...sibling('below'),
      ...sibling('above'),
    };
  }
  if (f.type === 'date') {
    only(['min', 'max', 'below', 'above']);
    for (const key of ['min', 'max'] as const)
      if (f[key] !== undefined && !isIsoDate(f[key])) fail(where, `${key} must be an ISO date, YYYY-MM-DD`);
    if (f.min !== undefined && f.max !== undefined && String(f.min) > String(f.max)) return fail(where, 'min must not be after max');
    return {
      ...base,
      type: 'date',
      ...(f.min === undefined ? {} : { min: f.min as string }),
      ...(f.max === undefined ? {} : { max: f.max as string }),
      ...sibling('below'),
      ...sibling('above'),
    };
  }
  /* A moment: what a person types as a date and a wall time, in the App's time zone, arrives as the UTC instant. */
  if (f.type === 'datetime') {
    only(['min', 'max', 'below', 'above']);
    const bound = (key: 'min' | 'max') => {
      if (f[key] === undefined) return {};
      const at = isoInstant(f[key]);
      return at === undefined || typeof f[key] !== 'string'
        ? fail(where, `${key} must be an ISO 8601 date and time with its zone, such as 2026-10-12T09:00:00Z`)
        : { [key]: at };
    };
    const min = bound('min'),
      max = bound('max');
    if (min.min !== undefined && max.max !== undefined && min.min > max.max) return fail(where, 'min must not be after max');
    return { ...base, type: 'datetime', ...min, ...max, ...sibling('below'), ...sibling('above') };
  }
  if (f.type === 'choice' || f.type === 'choices') {
    only(
      f.type === 'choices'
        ? ['options', 'from', 'by', 'labelColumn', 'labelColumns', 'sort', 'where', 'min', 'max', 'exclusive']
        : ['options', 'from', 'by', 'labelColumn', 'labelColumns', 'sort', 'where'],
    );
    const source = f.from === undefined ? undefined : choiceSource(f, where);
    if (
      !source &&
      (f.by !== undefined || f.labelColumn !== undefined || f.labelColumns !== undefined || f.sort !== undefined || f.where !== undefined)
    )
      return fail(where, 'by, labelColumn, labelColumns, sort and where read choices from a table: give from');
    const options = source
      ? []
      : items(f.options, where, 'options', COMMAND_INPUT_LIMITS.choiceOptions, 'options').map((option, index) =>
          choiceOption(option, `${where}, option ${index + 1}`, rules),
        );
    if (!source && !options.length) return fail(where, 'a choice needs at least one option');
    if (new Set(options.map((option) => `${typeof option.value}:${option.value}`)).size !== options.length)
      return fail(where, 'duplicate choice value');
    if (f.type === 'choice') return { ...base, type: 'choice', options, ...(source ? { source } : {}) };
    const cap = COMMAND_INPUT_LIMITS.choiceOptions;
    for (const bound of ['min', 'max'] as const)
      if (
        f[bound] !== undefined &&
        (!Number.isSafeInteger(f[bound]) || Number(f[bound]) < (bound === 'max' ? 1 : 0) || Number(f[bound]) > cap)
      )
        return fail(where, `${bound} must be a whole number of choices up to ${cap}`);
    if (f.min !== undefined && f.max !== undefined && Number(f.min) > Number(f.max)) return fail(where, 'min must not exceed max');
    if (f.min !== undefined && Number(f.min) > 0 && f.optional === true)
      return fail(where, 'a field that must have a choice (min) is not optional');
    let exclusive: (string | number)[] | undefined;
    if (f.exclusive !== undefined) {
      exclusive = items(f.exclusive, `${where}, exclusive`, 'exclusive', cap, 'values') as (string | number)[];
      if (!exclusive.length) return fail(where, 'exclusive names one or more of the options that stand alone');
      if (!source && exclusive.some((value) => !options.some((option) => option.value === value)))
        return fail(where, 'exclusive names a value that is not one of the options');
    }
    return {
      ...base,
      type: 'choices',
      options,
      ...(source ? { source } : {}),
      ...(f.min === undefined ? {} : { min: f.min as number }),
      ...(f.max === undefined ? {} : { max: f.max as number }),
      ...(exclusive ? { exclusive } : {}),
    };
  }
  /* On a public form too: its choices are what `auth.public` opens, read signed out, and the App's public grant is
     judged against it where both are known (forms/savedFormChecks.ts, [public-form-picker]). */
  if (f.type === 'reference') {
    only(['from', 'by', 'labelColumn', 'query', 'tree']);
    const by = name(f.by, `${where}, by`);
    const labelColumn = labelColumnName(f.labelColumn, `${where}, labelColumn`, f.from);
    const tree = f.tree === undefined ? undefined : name(f.tree, `${where}, tree`);
    /* The parent column names another row by its key: the key or the name itself would make every row its own parent. */
    if (tree !== undefined && (tree === by || tree === labelColumn))
      return fail(where, `tree names the column that holds each row's parent, not "${tree}", its ${tree === by ? 'key' : 'label'}`);
    return {
      ...base,
      type: 'reference',
      from: name(f.from, `${where}, from`, true),
      by,
      labelColumn,
      ...(f.query === undefined ? {} : { query: text(f.query, where, 2000) }),
      ...(tree === undefined ? {} : { tree }),
    };
  }
  /* Answers to questions that are rows: the rows of `from` an administrator edits while the App runs,
     those `whose` names the record by and those that name none. One object of answers, judged against those rows
     where the command runs; the form draws them once prepare has read them. A public form has no reader to read
     them for, and a group's rows would each ask the same questions again. */
  if (f.type === 'defined') {
    only(['from', 'whose']);
    if (rules.publicForm) return fail(where, `input "${base.name}" asks questions defined in rows; a public form may not read them`);
    if (rules.depth) return fail(where, 'questions defined in rows are a field of the input itself, not one inside a group');
    // Its rows say what each answer starts as and whether it is asked; the field itself is always one object.
    if (f.default !== undefined || f.when !== undefined)
      return fail(where, 'questions defined in rows take no default and no when; their rows say what is asked');
    return {
      ...base,
      type: 'defined',
      from: name(f.from, `${where}, from`, true),
      ...(f.whose === undefined ? {} : { whose: name(f.whose, `${where}, whose`) }),
    };
  }
  /* A record's lines, as the lines grid asks them (CommandLinesField): rows of a resource the command writes, each
     the columns it shows, read as their kinds where the command runs. The grid reads the catalog and offers pickers,
     which a public form has neither of; and a line is already a row, so it sits in no group. */
  if (f.type === 'lines') {
    only(['from', 'show', 'copy', 'query', 'min', 'max', 'description']);
    if (f.optional !== undefined || f.default !== undefined || f.when !== undefined)
      return fail(where, 'lines take no optional, default or when; a min of 0 lets the form send none');
    if (rules.publicForm) return fail(where, `input "${base.name}" asks lines; a public form may not read a directory`);
    if (rules.depth) return fail(where, 'lines are a field of the input itself, not one inside a group');
    const show = items(f.show, `${where}, show`, 'show', 12, 'columns').map((column) => name(column, `${where}, show`));
    if (!show.length || new Set(show).size !== show.length) return fail(where, "show names one to 12 of the row's columns, each once");
    let copy: Record<string, string> | undefined;
    if (f.copy !== undefined) {
      const c = f.copy;
      if (!c || typeof c !== 'object' || Array.isArray(c) || ![null, Object.prototype].includes(Object.getPrototypeOf(c)))
        return fail(where, "copy is an object of a line's column → the reference it is copied through and that record's column");
      const entries = Object.entries(c);
      if (!entries.length || entries.length > 8) return fail(where, 'copy fills one to 8 columns');
      copy = {};
      for (const [column, path] of entries) {
        name(column, `${where}, copy`);
        const [via, read, more] = typeof path === 'string' ? path.split('.') : [];
        if (more !== undefined || !via || !read || !identifier.test(via) || !identifier.test(read))
          return fail(
            `${where}, copy "${column}"`,
            "is a reference the line shows and the column of the record it names: 'variant_id.price_amount'",
          );
        if (!show.includes(via)) return fail(`${where}, copy "${column}"`, `is copied through "${via}", which the line does not show`);
        if (show.includes(column)) return fail(`${where}, copy "${column}"`, 'is asked in show; a copied column is filled, not typed');
        copy[column] = path as string;
      }
    }
    let query: Record<string, string> | undefined;
    if (f.query !== undefined) {
      const q = f.query;
      if (!q || typeof q !== 'object' || Array.isArray(q) || ![null, Object.prototype].includes(Object.getPrototypeOf(q)))
        return fail(where, "query is an object of a shown reference → the rows its picker offers: { variant_id: 'active = true' }");
      const entries = Object.entries(q);
      if (!entries.length) return fail(where, 'query narrows one or more of the shown references');
      query = {};
      for (const [column, condition] of entries) {
        if (!show.includes(column)) return fail(`${where}, query "${column}"`, 'names a column the line does not show');
        const said = text(condition, `${where}, query "${column}"`, 2000);
        /* A line has no one record to read: the form's lines are asked before there is one. */
        if (recordColumnsIn(said).length)
          return fail(`${where}, query "${column}"`, 'reads record.<column>; a line has no one record to read it from');
        query[column] = said;
      }
    }
    const cap = COMMAND_INPUT_LIMITS.repeatRows;
    for (const bound of ['min', 'max'] as const)
      if (
        f[bound] !== undefined &&
        (!Number.isSafeInteger(f[bound]) || Number(f[bound]) < (bound === 'max' ? 1 : 0) || Number(f[bound]) > cap)
      )
        return fail(where, `${bound} must be a whole number of lines up to ${cap}`);
    if (f.min !== undefined && f.max !== undefined && Number(f.min) > Number(f.max)) return fail(where, 'min must not exceed max');
    return {
      name: base.name,
      label: base.label,
      ...(base.help === undefined ? {} : { help: base.help }),
      type: 'lines',
      from: name(f.from, where, true),
      show,
      ...(copy ? { copy } : {}),
      ...(query ? { query } : {}),
      ...(f.min === undefined ? {} : { min: f.min as number }),
      max: (f.max as number | undefined) ?? cap,
    };
  }
  /* Files, sent as they are picked and held for the command (server/commands/stagedFiles.ts): the value is their ids,
     and the handler receives the files. A held file is the person's who sent it and this field's: in a group, the
     field's path, `attachments[].file` (heldFileFields), never a row's index, so adding, removing or reordering rows
     leaves every hold its field's. A signature is the signer's mark on the whole submission, so it stays a field of
     the input itself; and nothing starts as either. */
  if (f.type === 'files' || f.type === 'signature') {
    only(f.type === 'files' ? ['from', 'min', 'max', 'accept'] : ['from']);
    if (f.type === 'signature' && rules.depth) return fail(where, 'a signature is a field of the input itself, not one inside a group');
    const stray = (['default', 'as', 'input'] as const).find((key) => f[key] !== undefined);
    if (stray !== undefined) return fail(where, `${f.type === 'files' ? 'files take' : 'a signature takes'} no ${stray}`);
    const from = name(f.from, `${where}, from`, true);
    if (f.type === 'signature') return { ...base, type: 'signature', from };
    const cap = COMMAND_INPUT_LIMITS.files;
    for (const bound of ['min', 'max'] as const)
      if (f[bound] !== undefined && (!Number.isSafeInteger(f[bound]) || Number(f[bound]) < 1 || Number(f[bound]) > cap))
        return fail(where, `${bound} must be a whole number of files from 1 to ${cap}`);
    const max = (f.max as number | undefined) ?? Math.max(COMMAND_INPUT_LIMITS.filesDefault, (f.min as number | undefined) ?? 1);
    if (f.min !== undefined && Number(f.min) > max) return fail(where, 'min must not exceed max');
    let accept: string[] | undefined;
    if (f.accept !== undefined) {
      const said = typeof f.accept === 'string' ? [f.accept] : items(f.accept, `${where}, accept`, 'accept', 16, 'media types');
      accept = said.map((each) => (typeof each === 'string' ? each.trim().toLowerCase() : ''));
      if (!accept.length || accept.some((each) => !MEDIA_PATTERN.test(each)))
        return fail(where, "accept is a media type or a list of them: 'image/*', 'application/pdf'");
    }
    return {
      ...base,
      type: 'files',
      from,
      ...(f.min === undefined ? {} : { min: f.min as number }),
      max,
      ...(accept ? { accept: [...new Set(accept)] } : {}),
    };
  }
  if (f.type === 'group') {
    only(['fields', 'repeat', 'description']);
    // A group is always present — rows, or an object — so what may be absent is its members.
    if (f.optional !== undefined) return fail(where, 'a group is never optional; its fields are, or its repeat has no min');
    if (rules.depth >= COMMAND_INPUT_LIMITS.depth) return fail(where, `groups nest at most ${COMMAND_INPUT_LIMITS.depth} deep`);
    let repeat: { min?: number; max: number } | undefined;
    if (f.repeat !== undefined) {
      const r = record(f.repeat, ['min', 'max'], `${where}, repeat`);
      const cap = rules.publicForm ? COMMAND_INPUT_LIMITS.publicRepeatRows : COMMAND_INPUT_LIMITS.repeatRows;
      if (!Number.isSafeInteger(r.max) || Number(r.max) < 1 || Number(r.max) > cap) {
        return fail(where, `repeat max must be an integer from 1 to ${cap}${rules.publicForm ? ' on a public form' : ''}`);
      }
      if (r.min !== undefined && (!Number.isSafeInteger(r.min) || Number(r.min) < 0 || Number(r.min) > Number(r.max))) {
        return fail(where, 'repeat min must be an integer from 0 to its max');
      }
      repeat = { ...(r.min === undefined ? {} : { min: r.min as number }), max: r.max as number };
    }
    const fields = fieldList(f.fields, where, { ...rules, depth: rules.depth + 1 });
    if (!fields.length) return fail(where, 'a group needs at least one field');
    return {
      name: base.name,
      label: base.label,
      ...(base.help === undefined ? {} : { help: base.help }),
      type: 'group',
      fields,
      ...(repeat ? { repeat } : {}),
    };
  }
  return fail(where, 'unknown command input type');
}

/**
 * What is wrong with how a condition reads a field, where it is only the word `has` (`services has cleaning`): an
 * answer of several choices is a list, asked with `has` and compared no other way, and `has` asks nothing else. The
 * browser and the server judge the same draft, so the refusal is the declaration's, once, where it is parsed.
 */
export function hasProblem(named: string, type: string, asked: { has: readonly string[]; plain: readonly string[] }): string | undefined {
  if (type === 'choices')
    return asked.has.includes(named) && !asked.plain.includes(named)
      ? undefined
      : `a choices field is a list, which a condition asks with has (${named} has <value>), not by comparing it`;
  return asked.has.includes(named) ? `a ${type} field, and has asks the several answers of a choices field (${named} has …)` : undefined;
}

/* Fields keyed by name, in the order written: the object's own keys, each a
   plain data property. A field below or above another names a sibling of
   its own kind, beside it in this list. */
function fieldList(raw: unknown, where: string, rules: FieldRules): AppCommandField[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || ![null, Object.prototype].includes(Object.getPrototypeOf(raw))) {
    return fail(where, 'input must be an object of fields keyed by name');
  }
  const keys = Reflect.ownKeys(raw);
  if (keys.length > COMMAND_INPUT_LIMITS.listFields) return fail(where, `input holds at most ${COMMAND_INPUT_LIMITS.listFields} fields`);
  const list = keys.map((key) => {
    const descriptor = typeof key === 'string' ? Object.getOwnPropertyDescriptor(raw, key) : undefined;
    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor))
      return fail(where, 'input must contain only enumerable data fields');
    return field(name(key, where), descriptor.value, `${where}, input "${key}"`, rules);
  });
  const byName = new Map(list.map((item) => [item.name, item]));
  const sensitiveField = (named: string) => {
    const other = byName.get(named);
    return other?.type === 'text' && other.sensitive !== undefined;
  };
  for (const item of list) {
    if (item.type !== 'group' && item.type !== 'lines' && item.when !== undefined) {
      const asked = rules.names(item.when, where);
      for (const named of asked.fields) {
        const other = byName.get(named);
        if (other === item) return fail(where, `input "${item.name}" is asked when "${named}"…, which is itself`);
        if (!other) {
          /* Before rc.1 a bare name was the record's column; now it is a field of the input. Said with the rewrite. */
          const unknown = rules.names(item.when, where).fields.filter((word) => !byName.has(word));
          const rewrite = unknown.reduce(
            (text, word) => text.replace(new RegExp(`(?<![\\w.'"])${word}(?![\\w'"])`, 'g'), `record.${word}`),
            item.when,
          );
          return fail(
            where,
            `input "${item.name}" is asked when "${named}"…, which is not a field of this input. A bare name in a field's when is ` +
              `another field of the input; the record's own column is record.${named}: when: ${JSON.stringify(rewrite)}`,
          );
        }
        if (sensitiveField(named))
          return fail(where, `input "${item.name}" is asked when "${named}"…, a sensitive field; nothing reads a sensitive value`);
        if (
          other.type === 'group' ||
          other.type === 'lines' ||
          other.type === 'richText' ||
          other.type === 'defined' ||
          other.type === 'files' ||
          other.type === 'signature'
        )
          return fail(where, `input "${item.name}" is asked when "${named}"…, a ${other.type} field a condition cannot compare`);
        const listProblem = hasProblem(named, other.type, asked);
        if (listProblem) return fail(where, `input "${item.name}" is asked when "${named}"…, ${listProblem}`);
      }
    }
    if ((item.type === 'number' || item.type === 'money') && item.live) {
      for (const [word, expression] of Object.entries(item.live)) {
        for (const named of liveNames(expression)) {
          const other = byName.get(named);
          if (!other || (other.type !== 'number' && other.type !== 'money'))
            return fail(where, `input "${item.name}" live "${word}" reads "${named}", which is not a number field of this input`);
        }
      }
    }
    const filled = answerStart(item);
    if (filled) {
      const [named, key] = filled;
      const at = `input "${item.name}" default { answer: '${named}.${key}' }`;
      const other = byName.get(named);
      const nearby = rules.depth ? 'the same group or line' : 'this input';
      if (!other || other === item)
        return fail(where, `${at} names "${named}", which is not a choice beside it: a fill is from a choice of ${nearby}`);
      if (other.type !== 'choice')
        return fail(where, `${at} names "${named}", a ${other.type} field; only a choice, one pick, fills other inputs`);
      if (!other.source && !other.options.some((option) => option.values && Object.hasOwn(option.values, key)))
        return fail(where, `${at}: no option of "${named}" carries values.${key}`);
      if (answerStart(other))
        return fail(where, `${at} names "${named}", which is itself filled from another input; a fill does not chain`);
    }
    for (const rule of ['below', 'above'] as const) {
      const other = (item as { below?: string; above?: string })[rule];
      if (other === undefined) continue;
      const sibling = list.find((candidate) => candidate.name === other);
      if (
        !sibling ||
        sibling === item ||
        (sibling.type !== item.type && !(['number', 'money'].includes(sibling.type) && ['number', 'money'].includes(item.type)))
      ) {
        return fail(where, `input "${item.name}" is ${rule} "${other}", which must be another ${item.type} field beside it`);
      }
    }
  }
  return choicesNarrowed(list, where, rules, sensitiveField);
}

/* The fields a condition cannot compare: a value of several parts, or none it can read. */
const UNCOMPARED = new Set(['group', 'lines', 'richText', 'choices', 'defined', 'files', 'signature']);

/* Each choice's `where` compiled against its siblings: the answers it reads are fields beside it a condition can
   compare, and no chain of choices reads its own answer back. */
function choicesNarrowed(
  list: AppCommandField[],
  where: string,
  rules: FieldRules,
  sensitive: (name: string) => boolean,
): AppCommandField[] {
  const names = new Set(list.map((item) => item.name));
  const reads = new Map<string, string[]>();
  const narrowed = list.map((item) => {
    if ((item.type !== 'choice' && item.type !== 'choices') || item.source?.where === undefined) return item;
    const at = `${where}, input "${item.name}" where`;
    if (rules.depth) return fail(at, 'narrows a field of the input itself, not one inside a group');
    let match: CommandChoiceMatch;
    try {
      match = rules.choiceWhere(item.source.where, at, names);
    } catch (error) {
      return fail(at, (error as Error).message.replace(/^.*?: /, '').replace(/\.$/, ''));
    }
    const answers = choiceAnswers(match);
    for (const named of answers) {
      const other = list.find((candidate) => candidate.name === named)!;
      if (sensitive(named)) return fail(at, `reads "${named}", a sensitive field; nothing reads a sensitive value`);
      if (UNCOMPARED.has(other.type)) return fail(at, `reads "${named}", a ${other.type} field a condition cannot compare`);
    }
    reads.set(item.name, answers);
    return { ...item, source: { ...item.source, match } } as AppCommandField;
  });
  /* A choice that reads itself, or one that reads one that reads it back: no answer could be given first. */
  const seen = new Set<string>();
  const walk = (name: string, path: readonly string[]): void => {
    if (path.length === 1 && name === path[0]) return fail(where, `input "${name}" where reads "${name}", its own answer`);
    if (path.includes(name))
      return fail(
        where,
        `input "${path[0]}" where reads its own answer back (${[...path, name].join(' → ')}); one of them must not read the other`,
      );
    if (seen.has(name)) return;
    for (const next of reads.get(name) ?? []) walk(next, [...path, name]);
    if (!path.length) seen.add(name);
  };
  for (const name of reads.keys()) walk(name, []);
  return narrowed;
}

/** The field parser behind parseCommandInput (commandInputParse.ts), which hands it the condition compiler's reading. */
export function parseCommandFields(
  raw: unknown,
  where: string,
  options: { publicForm?: boolean; names: ConditionNames; choiceWhere: ChoiceWhere },
): AppCommandField[] {
  return fieldList(raw, where, {
    depth: 0,
    publicForm: options.publicForm === true,
    count: { fields: 0 },
    names: options.names,
    choiceWhere: options.choiceWhere,
  });
}
