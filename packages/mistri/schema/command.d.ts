import type { ColumnValue } from './query.js';
import type {
  AppCommandChoice, AppMessageRef, AppUpdateAction, CommandActionBase, CommandFieldDefault, CommandFieldPresentation, CommandLiveLines,
  CommandRichTextMentions, CommandSensitive, CommandTextFormat,
} from '@mistriwork/engine/schema/model.js';
/* The served shapes of an action and its command are the engine's too (model.d.ts); they are named from here as before. */
export type {
  ActionConfirm, AppAction, AppCommandAction, AppCommandChoice, AppCommandField, AppCommandGroup, AppCommandLines, AppCommandReference, AppFlagGate,
  AppFormCommandReference, AppUpdateAction, CommandChoiceSource, CommandFieldDefault, CommandFieldPresentation, CommandLiveLines,
  CommandRichTextMentions, CommandSensitive, CommandTextFormat,
} from '@mistriwork/engine/schema/model.js';

/**
 * A command's input, declared once, in its `defineCommand` on the server; the
 * server sends the parsed field list to the browser with the App, so a form
 * draws what the handler reads. It is an object keyed by field name, in the
 * order the form asks, each field required unless it says `optional: true`;
 * `field.*` from @mistriwork/mistri/commands writes one concisely. The rules it states
 * — lengths, formats, patterns, case, bounds, steps, a field below or above
 * another — run in the browser, before anything is sent, and again on the
 * server, by one parser. The command adds only its business rules
 * (`validate`, and `handle`).
 */
interface FieldBase {
  /** The field's label; omitted, it is read from the key: `applicant_email` is "Applicant email". A `msg()` is said in
      the reader's language, and in the App's own to the App API and MCP. */
  label?: string | AppMessageRef;
  help?: string | AppMessageRef;
  /** A field is required unless it says `optional: true`; an optional field left empty is absent. */
  optional?: boolean;
  /** What the field starts as; see CommandFieldDefault. An `initial()` value for the field stands over it.
      A literal default also answers for a caller that leaves the field out: an input sent without it (a row's button,
      a page's `run`, a test, a job, the App API) takes the default instead of being refused as required. A box a
      person emptied on the form is still asked for, unless the field is `optional`. */
  default?: CommandFieldDefault;
  /**
   * Asked only while this condition holds, judged over the draft as it is typed: a bare name is another field of this
   * input (`when: 'trade_in = true'`), and on a command that targets one record `record.<column>` is the target's own
   * value, its rollups and computed columns included (`when: 'record.open_children > 0'`). The browser hides the
   * field while it does not hold; the server refuses a value for a hidden field, and requires a shown one unless it
   * says `optional: true`. The handler's input has it optional. A field of the input itself, never one in a group,
   * and never naming a sensitive field.
   */
  when?: string;
  /** How the field is drawn, over its kind's default: `'slider'` (a number or an amount with `min` and `max`),
      `'cards'` (a choice, one or several), `'buttons'` (a yes or a no; a choice's few), `'select'`, `'radios'`;
      `'rating'` (a number as stars, `outOf` of them), `'scan'` (a text box beside a Scan button where the browser
      reads codes with the camera), `'color'` (a text as `#rrggbb`, picked with the system's color picker). */
  as?: CommandFieldPresentation;
  /** The App's own input component that draws this field in every form that asks it, by its name in `ui.inputs`.
      What the value must be is still the field's kind's to judge, on the server. */
  input?: string;
}

export interface CommandTextField extends FieldBase {
  type: 'text' | 'textarea';
  /** Example text inside the empty box: `placeholder: 'e.g. 2018 Honda Civic'`. At most 256 characters. */
  placeholder?: string | AppMessageRef;
  /** Fewest characters, after trimming. */
  min?: number;
  /** Most characters, after trimming: at most 65536. */
  max?: number;
  /** An email address, a web address (http or https), or a phone number. Not with `as: 'color'`, which is its own format.
      `'member'` is `field.member()`'s: an account id of an active member of the command's tenant. */
  format?: CommandTextFormat;
  /** A regular expression the whole value must match, as its source text: `field.text({ pattern: /[A-Z]+/ })` stores it so. */
  pattern?: string;
  /** What the form says when the format, pattern or mask is not met; `msg()` says it in the reader's language. */
  message?: string | AppMessageRef;
  /** Upper or lower case, applied before any rule is checked. */
  case?: 'upper' | 'lower';
  /** A mask the value is typed through: `0` a digit, `a` a letter, `*` either, anything else drawn as written
      (`mask: '000-00-0000'`). The value is what the mask's places hold (`123456789`); the mask is its pattern. */
  mask?: string;
  /**
   * A value the App must not hold in the clear — an SSN, an account number. Its own rules (the mask, the pattern) read
   * the whole value; then the server keeps only what `keep` says before `validate`, the rules, the handler, the
   * idempotency fingerprint, the journal, the audit, events, flags or a log see it: `'last4'` its last four
   * characters, `'hash'` a keyed hash under `MISTRI_FORM_KEY` (one a status check can confirm), `'none'` nothing,
   * and `'handler'` the whole value for the handler alone, once, in memory (the rest still hold its hash). Drawn
   * masked, with Show beside it; never prefilled, never in an address, never in a `when`, a `live` or a rule. Text only.
   */
  sensitive?: CommandSensitive;
}
export interface CommandNumberField extends FieldBase {
  type: 'number';
  /** Example text inside the empty box: `placeholder: 'e.g. 2018 Honda Civic'`. At most 256 characters. */
  placeholder?: string | AppMessageRef;
  min?: number;
  max?: number;
  /** A whole number, or refused. */
  integer?: boolean;
  /** Rounded to this step: `0.01` keeps cents. */
  step?: number;
  /** Strictly less than this sibling number field, when both are given. */
  below?: string;
  /** Strictly more than this sibling number field, when both are given. */
  above?: string;
  /** Lines said under the field as it is typed, each an expression over this input's numbers in the field's
      format: `live: { monthly: 'biweekly_gross * 26 / 12' }` reads "$5,417 monthly". Display only, never sent. */
  live?: CommandLiveLines;
  /** With `as: 'rating'`: the stars of its scale, 3 to 10 (5 when unsaid), as a column's rating says it. The value is a
      whole number from 1 to it, picked by a star: `field.number({ as: 'rating', outOf: 5 })`. A rating takes no `min`,
      `max`, `step`, `integer` or `live`; its scale is its bounds. */
  outOf?: number;
}
/** An amount in the App's currency (`ui.currency`), or the field's own `currency`: typed as `$2,500`, received as a number
    on its `step` (cents).
    With `minor: true` the reader still types the major amount, at the currency's own precision (two places in USD, none in
    JPY, three in KWD; a finer fraction is refused, never rounded), but the handler receives the exact whole number of minor
    units - 19.99 is 1999 - as a number, or as a string past 2^53, as an id is. `min` and `max` stay in the typed (major)
    unit, and `step` is not taken: the currency sets the precision.
    Only the handler holds minor units. Every caller gives the major amount, as the form does: a page's
    `run(record, { amount: 19.99 })` and `open`, a `CommandButton`'s `values`, a test's `client.command`, the App API
    and the field's own `default`. A caller that sends 1999 has said $1,999.00. */
export interface CommandMoneyField extends FieldBase {
  type: 'money';
  /** Example text inside the empty box: `placeholder: 'e.g. 2018 Honda Civic'`. At most 256 characters. */
  placeholder?: string | AppMessageRef;
  /** The least amount, in the currency's major unit whether or not the field is `minor`: `min: 0.5` is fifty cents,
      and with `minor: true` the handler's least is 50. Zero where unsaid. */
  min?: number;
  /** The most, in the currency's major unit whether or not the field is `minor`: `max: 50_000` is $50,000.00 (the
      handler's 5000000 with `minor: true`), never 50,000 cents. */
  max?: number;
  step?: number;
  /** Received as the exact whole number of minor units (cents, paise, yen) the typed amount is. `min`, `max` and
      `default` stay in the major unit. Set `minor: true` ONLY when storing integer minor units (e.g. `INTEGER` cents);
      omit it for major-unit (`REAL`/`NUMERIC`/`DECIMAL`) ledgers so $500 arrives as `500`, not `50000`. */
  minor?: boolean;
  /** ISO 4217 code this amount is in, where the App's `ui.currency` is not (`'EUR'`). */
  currency?: string;
  below?: string;
  above?: string;
  live?: CommandLiveLines;
}
/** A month and its year, `YYYY-MM`, typed `MM/YYYY` in en-US: `min` and `max` are months too. */
export interface CommandMonthField extends FieldBase {
  type: 'month';
  min?: string;
  max?: string;
  below?: string;
  above?: string;
}
export interface CommandBooleanField extends FieldBase {
  type: 'boolean';
  /**
   * A box that must be checked to send: consent, terms, "I have read the
   * rules". Drawn as a checkbox with its label beside it; left unchecked, the
   * form says "Check this box to continue." before anything is sent, and the
   * server refuses it before the command runs, so the handler receives `true`.
   * Without it a boolean is a yes or a no, and either is an answer.
   */
  accept?: true;
  /** The words a checkbox stands beside when they are longer than a label: a consent's whole paragraph, at most 2,000
      characters, on a box that must be checked (`accept`) or one that may be left. The label stays the short name (the
      review's), and `msg()` says it in the reader's language. Not with `as: 'buttons'`, which has no box. */
  statement?: string | AppMessageRef;
}
/** An ISO calendar date, `YYYY-MM-DD`; `min` and `max` are dates too. */
export interface CommandDateField extends FieldBase {
  type: 'date';
  min?: string;
  max?: string;
  /** Before this sibling date field, when both are given. */
  below?: string;
  /** After this sibling date field, when both are given. */
  above?: string;
}
/** A time of day, `HH:MM` on a 24-hour clock (`'14:30'`), asked with the browser's own time picker; `min` and `max` are
    times too. A time names no day and no zone: a moment is `field.datetime()`. */
export interface CommandTimeField extends FieldBase {
  type: 'time';
  min?: string;
  max?: string;
  /** Before this sibling time field, when both are given. */
  below?: string;
  /** After this sibling time field, when both are given. */
  above?: string;
}
/**
 * A moment: a date and a time of day together. The form asks for them as a wall time in the App's `ui.timezone`
 * (the zone its times are shown in) and sends the UTC instant; the handler receives ISO 8601, always
 * `YYYY-MM-DDTHH:MM:SS.sssZ`. An agent or the API sends ISO 8601 with its zone (`Z` or an offset such as
 * `-04:00`); a time with no zone is refused, since it names a different moment in every zone. `min` and `max`
 * are instants too.
 */
export interface CommandDateTimeField extends FieldBase {
  type: 'datetime';
  min?: string;
  max?: string;
  /** Before this sibling datetime field, when both are given. */
  below?: string;
  /** After this sibling datetime field, when both are given. */
  above?: string;
}
/**
 * Rich text: an editor with bold, italic and strike, headings, bullet, numbered
 * and task lists, links, a quote, code, simple tables, @-mentions and pictures,
 * stored as sanitized HTML (shared/richText.ts holds the allowlist). An agent
 * or the API may send Markdown instead: a string that does not start with a
 * tag is read as Markdown, and `{ format: 'markdown' | 'html', text }` says
 * which. The handler receives the sanitized HTML.
 */
export interface CommandRichTextField extends FieldBase {
  type: 'richText';
  /** Fewest characters of text, the words a reader sees (markup and pictures are not counted): at most 16384. */
  min?: number;
  /** Most characters of the stored HTML: at most 200000, and 65536 when unsaid. */
  max?: number;
  /** @-mentions: typing `@` offers the records of `from` (the people), by their handle column `by`, shown by
      `labelColumn` where it is given. The value keeps `@handle`, which a `notify` rule's `mentions` finds. */
  mentions?: CommandRichTextMentions;
  /** Pictures pasted, dropped or picked in the editor: kept as rows of this file resource (`file` on the resource),
      attached to the record the editor is on through its reference to that record's table, and drawn from there
      under each reader's grants. Without a record to attach to (a New form), the editor takes no pictures. */
  images?: string;
}
/** One of the options, drawn as radios when there are a few and a select otherwise. At most 100. Or, with `from`,
    one of a table's rows by its key (`by`, the primary key; `id` unless said), shown by `labelColumn`: read under
    the reader's grants (a public form's, what `auth.public` opens) and checked against the table where it runs. The rows
    are in the order of `labelColumn` unless `sort` names a column of `from` and a direction. `label` is the field's own title.
    `labelColumns` names, per locale the App has a catalog for, the column a reader in that locale sees each row by
    (`{ es: 'name_es' }`; a reader in `es-MX` sees `es`'s): the names are the tenant's data, and a row with none there is
    shown by `labelColumn`. `where` narrows the rows by other answers of the form (`'region = region and active = true'`):
    a name on the right of a comparison that is a field of the form is that field's answer, any other name a column of
    `from`. Nothing is offered until every answer it reads is given, and a pick the answers no longer match is cleared. */
export interface CommandChoiceField extends FieldBase {
  type: 'choice';
  options?: readonly CommandChoiceOption[];
  from?: string;
  by?: string;
  labelColumn?: string;
  labelColumns?: Readonly<Record<string, string>>;
  sort?: CommandChoiceSort;
  where?: string;
}

/** An option as `defineCommand` writes it: AppCommandChoice, whose words and icon may each be a `msg()`. */
export interface CommandChoiceOption extends Omit<AppCommandChoice, 'label' | 'icon' | 'help'> {
  label: string | AppMessageRef;
  icon?: string | AppMessageRef;
  help?: string | AppMessageRef;
}
/** The order a choice read from a table is offered in. */
export interface CommandChoiceSort {
  column: string;
  direction?: 'asc' | 'desc';
}
/** Several of the options (or of a table's rows, `from`): at least `min` (0 unless said) and at most `max`; an
    `exclusive` option (`'none'`) is chosen alone. Drawn as checks for a few and a select with checks past six. */
export interface CommandChoicesField extends FieldBase {
  type: 'choices';
  options?: readonly CommandChoiceOption[];
  from?: string;
  by?: string;
  labelColumn?: string;
  labelColumns?: Readonly<Record<string, string>>;
  sort?: CommandChoiceSort;
  where?: string;
  min?: number;
  max?: number;
  exclusive?: readonly (string | number)[];
}
/** A picker over a resource: its key column and the column it is shown by. Never on a public form.
    `query` narrows the rows offered AND is re-checked server-side in the command's transaction; `record.<column>` in it is the target record's value (`'sales_order_id = record.id'`). */
export interface CommandReferenceField extends FieldBase {
  type: 'reference';
  from: string;
  by: string;
  labelColumn: string;
  query?: string;
  /** The column of `from` that names each row's parent row, by `by` (`tree: 'parent_id'`): the picker opens as that
      hierarchy — the rows with no parent first, each branch's children read as it is opened — and says the chosen
      row's path (Hardware › Laptops › Batteries). Typing searches every level and says each match's path. The
      column refers to `from` itself; on a public form `auth.public` opens it, as it opens `by` and `labelColumn`. */
  tree?: string;
}
/**
 * Answers to questions that are rows of `from`, which an administrator adds and
 * edits while the App runs (`field.defined('item_variable', { whose: 'item_id' })`).
 * The rows have the columns a row-defined field's do (`key`, `label`, `type`,
 * and `options`, `required`, `help`, `position` where the table has them). On a
 * command over one record, `whose` names the column of `from` that holds the
 * record's key: the record is asked the rows that name it and those that name
 * none. The rows are read through the command's own reads, in the reader's
 * tenant, when the form is prepared, and again where the command runs, which
 * refuses an answer that breaks one (`answers.os`). The handler receives one
 * object, keyed by each row's `key`. Never on a public form, nor in a group.
 */
export interface CommandDefinedField extends FieldBase {
  type: 'defined';
  /** The resource whose rows are the questions; the command declares it among its `read`. */
  from: string;
  /** The column of `from` that names the command's record; absent, every row is asked. */
  whose?: string;
}
/**
 * A section of the form: its fields are asked together, under its label.
 * Its value is an object of its fields; with `repeat`, a list of such rows
 * people add and remove, from `min` (default 0) to `max`. A group may hold a
 * group, and no deeper, and is never optional: its fields are.
 */
export interface CommandGroupField {
  type: 'group';
  label?: string | AppMessageRef;
  /** A line under the group's label, as a form's groups say theirs. */
  description?: string | AppMessageRef;
  fields: CommandInput;
  /** At most 50 rows; at most 10 on a public form. */
  repeat?: { min?: number; max: number };
}
/**
 * A record's lines — an order's items, a pay run's lines — asked as the lines
 * grid a New form's `form.lines` draws: `field.lines('order_line', { show:
 * ['variant_id', 'quantity'], min: 1 })`. Each line is the columns `show` names
 * of a row of `from`, drawn as the column is (a reference with its photo and
 * second line, money in its currency, a count), with the line's computed
 * columns worked out beside it and the money ones added up under the grid.
 * The handler receives the lines in their order, each column read as its kind
 * (a number, text, a day, yes or no) and every one given; it writes the rows
 * itself, so `from` is among the command's `write`, and the grant to write them
 * is the command's, not the table's. `copy` fills a column of the line from the
 * record a reference names as it is picked (`{ unit_price_amount:
 * 'variant_id.price_amount' }`): shown, never sent, since the handler reads that
 * record itself. Never on a public form, nor in a group.
 */
export interface CommandLinesField {
  type: 'lines';
  label?: string | AppMessageRef;
  /** A line under the label, as a group's says it. */
  description?: string | AppMessageRef;
  /** The resource of the rows; the command declares it among its `write`. */
  from: string;
  /** The row's columns asked, in order: one to 12. */
  show: readonly string[];
  /** A column of the line → the reference it is copied through and that record's column, one hop: `'variant_id.price_amount'`. */
  copy?: Readonly<Record<string, string>>;
  /** A shown reference → the rows its picker offers, as `field.reference`'s `query` (`{ variant_id: 'active = true' }`).
      It narrows what is offered; the handler still judges what is sent. */
  query?: Readonly<Record<string, string>>;
  /** At least this many lines (default 0). */
  min?: number;
  /** At most 50 lines (the default). */
  max?: number;
}

/** A file a command's handler receives: its name, its type (a picture's read from its bytes, never the sender's word
    for it), its size in bytes and the bytes. A `field.files` or `field.signature` value, an inbound email's
    attachment or an inbound endpoint's file, and what `db.<file resource>.readFile(row)` reads back. Store one with
    `db.<file resource>.insertFile(file, values)`. */
export interface CommandFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly data: Uint8Array;
}
/**
 * Files a person attaches to the form: `field.files('repair_photo', { max: 5, accept: 'image/*' })`. `from` is a file
 * resource the command writes (it is among its `write`, and has a `file`), whose cap each file meets. A file is sent
 * as it is picked, dropped or pasted, and held by the server — under the grant that runs the command, for the
 * person who sent it, for a day — until the command runs: the handler receives the files and stores each with
 * `db.<from>.insertFile(file, values)`, in the command's own transaction. A command refused stores nothing, and the
 * files stay held for the next try; one that runs and leaves a file unstored is refused. In a group, a row's files are
 * that row's: `field.group({ file: field.files('attachment', { max: 1 }), label: field.text() }, { repeat: { max: 10 } })`
 * hands the handler each row with its files in place (`row.file`), stored as a top-level field's are.
 */
export interface CommandFilesField {
  type: 'files';
  label?: string | AppMessageRef;
  help?: string | AppMessageRef;
  /** Required unless it says `optional: true`; an optional field left empty is absent. */
  optional?: boolean;
  /** As FieldBase's `when`: asked only while it holds. */
  when?: string;
  /** The file resource the files land in. */
  from: string;
  /** At least this many files where any are given: 1 unless said. */
  min?: number;
  /** At most this many: 1 to 20, 10 unless said. */
  max?: number;
  /** The media types taken: `'image/*'`, `'application/pdf'`, or a list of them. A picture's type is read from its
      bytes, so a file named `.png` that is not one is refused where `image/*` is asked. Absent, any type. */
  accept?: string | readonly string[];
}
/**
 * A signature drawn on a pad (or typed, where drawing is not possible), kept as a PNG file of `from`, a file resource
 * the command writes: `field.signature('signature_file')`. Held and committed as `field.files`'s are; the handler
 * receives one file, image/png, and stores it with `db.<from>.insertFile(file, values)`. Never in a group.
 */
export interface CommandSignatureField {
  type: 'signature';
  label?: string | AppMessageRef;
  help?: string | AppMessageRef;
  optional?: boolean;
  when?: string;
  /** The file resource the picture lands in. */
  from: string;
}

/** One field as it is authored. */
export type CommandField = CommandTextField | CommandRichTextField | CommandNumberField | CommandMoneyField | CommandBooleanField
  | CommandDateField | CommandMonthField | CommandDateTimeField | CommandTimeField | CommandChoiceField | CommandChoicesField | CommandReferenceField
  | CommandDefinedField | CommandGroupField | CommandLinesField | CommandFilesField | CommandSignatureField;

/** A rule over the whole draft, as a resource's validation says one: the input must meet `must` wherever `when`
    holds, and `message` is said at the first field `must` names. Pure conditions over this input's own fields
    (with `today` and `now`), no reads: a form checks each one before leaving the step that asks its last field. */
export interface CommandRule { must: string; when?: string; message: string }
/** A command's input: its fields keyed by name, in the order the form asks them. */
export type CommandInput = { readonly [name: string]: CommandField };

/** What a reference input is as the handler gets it: the referenced table's key column typed as that column is (a
    number for an integer key, text for a text one), or either where no schema is registered. */
type ReferenceKey<R extends string, B extends string> = [Extract<ColumnValue<R, B>, string | number>] extends [never]
  ? string | number : Extract<ColumnValue<R, B>, string | number>;

type FieldValue<F> =
  F extends { type: 'lines'; from: infer R extends string; show: readonly (infer C extends string)[] } ? { [K in C]: ColumnValue<R, K> }[]
  : F extends { type: 'group'; fields: infer G extends CommandInput; repeat: object } ? CommandInputOf<G>[]
  : F extends { type: 'group'; fields: infer G extends CommandInput } ? CommandInputOf<G>
  : F extends { type: 'text' | 'textarea' | 'richText' | 'date' | 'month' | 'datetime' | 'time' } ? string
  : F extends { type: 'money'; minor: true } ? number | string
  : F extends { type: 'number' | 'money' } ? number
  : F extends { type: 'boolean'; accept: true } ? true
  : F extends { type: 'boolean' } ? boolean
  : F extends { type: 'choice'; options: readonly (infer O)[] } ? (O extends { value: infer V } ? V : never)
  : F extends { type: 'choice' } ? string | number
  : F extends { type: 'choices'; options: readonly (infer O)[] } ? (O extends { value: infer V } ? V : never)[]
  : F extends { type: 'choices' } ? (string | number)[]
  : F extends { type: 'reference'; from: infer R extends string; by: infer B extends string } ? ReferenceKey<R, B>
  : F extends { type: 'reference' } ? string | number
  : F extends { type: 'defined' } ? Record<string, string | number | boolean | string[]>
  : F extends { type: 'files' } ? CommandFile[]
  : F extends { type: 'signature' } ? CommandFile
  : never;
/* A field asked only where its `when` holds may be absent, as an optional one may. */
type Optional<F> = F extends { optional: true } ? true : F extends { when: string } ? true
  : F extends { sensitive: { keep: 'none' } } ? true : false;
type Flat<T> = { [K in keyof T]: T[K] } & {};

/**
 * The value a declaration's parser hands a command: each required field and
 * every group present, an optional field that was left empty absent. Text
 * arrives trimmed and in its declared case, a number on its step.
 */
export type CommandInputOf<I extends CommandInput> = string extends keyof I
  // A declaration whose names are not known (typed wide, not written out) says nothing about its value.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ? Record<string, any>
  : Flat<{ [K in keyof I & string as Optional<I[K]> extends true ? never : K]: FieldValue<I[K]> }
    & { [K in keyof I & string as Optional<I[K]> extends true ? K : never]?: FieldValue<I[K]> }>;

/** What `initial` may return: any part of the input, shaped as the input is. */
export type CommandInitialOf<I extends CommandInput> = string extends keyof I
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ? Record<string, any> : {
  [K in keyof I & string]?: I[K] extends { type: 'group'; fields: infer G extends CommandInput; repeat: object } ? CommandInitialOf<G>[]
    : I[K] extends { type: 'group'; fields: infer G extends CommandInput } ? CommandInitialOf<G>
    : FieldValue<I[K]>;
};


/**
 * A value a fixed action's `set` writes: a literal, or a value the server
 * works out inside the write. The constants from `@mistriwork/mistri/app` (`{ auto:
 * 'now' }` in JSON): `now` is the moment, written to a DATE column as the day
 * in `ui.timezone` (UTC without one), to a column that holds no zone
 * (TIMESTAMP, DATETIME, SQLite's text) as the wall-clock time in that zone,
 * and to a zoned one (`timestamptz`) as the instant; `today` is that day, to
 * a DATE column; `me` is the
 * signed-in account's email, written to a text column of an App with `auth`.
 * Or a constant expression in the computed-column grammar —
 * `computed.date('today + 14 days')`, `computed.date('now + 1 week')`,
 * `computed.number('3 * 7')` — worked out as the write runs; it reads no
 * column (a value from the record is a command handler's) and its type fits
 * the column's. On a column that cannot hold the value, the App refuses to
 * load; a literal text "now", "today" or "me", or text starting with "=", is
 * refused too, since it would read as one. The generated schema types name
 * columns, not their kinds, so which column may hold which is the load
 * check's to judge.
 */
export type ActionSetValue = string | number | boolean | null | { readonly auto: 'now' | 'today' | 'me' }
  | { readonly type: 'date' | 'number' | 'boolean'; readonly value: string };

/** A command action as it is authored: the command by its name, which the generated mistri-commands.d.ts types. */
export interface CommandAction<Name extends string = string, Label extends string | AppMessageRef = string | AppMessageRef> extends CommandActionBase<Label> {
  command: Name;
  /** Where this button is offered, in the query language with paths, as a section's `when` is: on top of the command's
      own `when`, which still decides where it may run. Visibility only — say a rule the command must keep in
      `defineCommand`, which the server judges on every run. */
  when?: string;
}

/** A resource action as it is authored. A fixed action's `set` also takes a column held `undefined`, which is
    how TypeScript reads a list of them: `[{ set: { status: 'resolved', resolved_on: now } }, { set: { status: 'open' } }]`
    becomes one type in which the second leaves `resolved_on?: undefined`. Refused, that surfaced as "Property
    'command' is missing", the other kind of action, when nothing was wrong. */
export type Action<Name extends string = string, Label extends string | AppMessageRef = string | AppMessageRef> =
  | (Omit<AppUpdateAction<Label>, 'set' | 'id'> & { set: { readonly [column: string]: ActionSetValue | undefined } })
  | CommandAction<Name, Label>;
