/*
 * A business command's definition, the one place a command is declared: what
 * it acts on (`target`, `targets`), what it asks (`input`), what it may touch
 * (its source and footprint), what must hold of its target (`when`), what it
 * reads first (`sources`, `lookup`), what it does (`validate`, `initial`,
 * `handle`, `output`, `events`), and what it asks of other systems once it
 * commits (`effects`). The App names it by its registry key and never imports
 * it; the server sends the browser its input with the App.
 * Registration captures and freezes
 * the definition without running any of it; the executor
 * (businessCommandExecution.ts) runs it, and the authorizer binds it to one
 * App's grants.
 */
import { types } from 'node:util';
import { parseComputed } from '@mistriwork/engine/shared/computedParse.js';
import { appTime } from '@mistriwork/engine/server/http/clock.js';
import {
  commandFieldsDeep,
  hasProblem,
  saidIconProblem,
  type AppCommandField,
  type CommandInitialOf,
  type CommandInput,
  type CommandInputOf,
} from '../../shared/command.js';
import { parseCommandInput } from '../../shared/commandInputParse.js';
import { isMessageRef } from '@mistriwork/engine/shared/appMessages.js';
import { AUDIT_TARGET_ENTRIES_MOST } from '../../adapters/commands/commandJournalSchema.js';
import { COMMAND_FIELD_PATH } from '@mistriwork/engine/shared/commandFieldPath.js';
import { CommandInputRefusal, literalDefault, readCommandInput } from '../../shared/commandInput.js';
import {
  captureCommandEvents,
  type BusinessEventPick,
  type BusinessEventProjection,
  type CapturedCommandEvents,
} from './businessEvents.js';
import { captureCommandEffects, EFFECT_EVENT_PREFIX, type CapturedEffects } from './commandEffects.js';
import { sourceName } from './commandDb.js';
import type { IntegrationUses, IntegrationUsesGuard } from '../integrations/integrationModule.js';
import type { WhenGuard } from '../../../schema/query.js';
import { cutSensitive } from '../forms/formKey.js';
import {
  brokenRules,
  draftHolds,
  draftNames,
  readsRecord,
  readsTarget,
  type BoundCondition,
  type DraftRule,
} from '../../shared/commandDraft.js';
import { readRichTextInput } from '../richText.js';
import { NO_OUTPUT, describeShape, preserveShapeDescriptor, type Shape } from './commandShapes.js';
import { captureCommandFlagGate, type CommandFlagGate } from './commandFlags.js';
import { isBusinessCommandExecutionError } from './commandErrors.js';
import type {
  AnyBusinessCommand,
  BusinessCommand,
  BusinessCommandAudit,
  BusinessCommandAvailabilityContext,
  BusinessCommandContext,
  BusinessCommandInitialContext,
  BusinessCommandLookupContext,
  BusinessCommandRegistry,
  BusinessCommandValidationContext,
  CommandDefinition,
  CommandMiddleware,
  CommandMiddlewareInfo,
  DefineCommandsOptions,
  InitialSaysValues,
  StandardResult,
  Tables,
} from './businessCommandTypes.js';

export type {
  AnyBusinessCommand,
  BusinessCommand,
  BusinessCommandActor,
  BusinessCommandAudit,
  BusinessCommandAvailabilityContext,
  BusinessCommandContext,
  BusinessCommandInitialContext,
  BusinessCommandLookupContext,
  BusinessCommandRegistry,
  BusinessCommandValidationContext,
  CommandDefinition,
  CommandMiddleware,
  CommandMiddlewareInfo,
  CommandOutput,
  DefineCommandsOptions,
  StandardSchema,
} from './businessCommandTypes.js';
/** A file handed to a command run beside its input, or as a `field.files` value: its name, type, size and bytes. */
export type { CommandFile } from '../../../schema/command.js';

/** What a redacted value is written as in `__mistri_command_audit.changes_json`. */
export const AUDIT_REDACTED = '[redacted]';

/** What a definition says that the platform would say without it, kept for `check` (commandRestated.ts). */
const restatements = new WeakMap<object, readonly string[]>();
export const commandRestatements = (command: object): readonly string[] => restatements.get(command) ?? [];

export class BusinessCommandDefinitionError extends Error {
  readonly code = 'invalid-command-definition';
  constructor(message: string) {
    super(message);
    this.name = 'BusinessCommandDefinitionError';
  }
}

/** A lookup this App cannot run, refused with why and what is allowed: never behind a stage's generic refusal. */
export class CommandLookupRefusal extends BusinessCommandDefinitionError {
  constructor(message: string) {
    super(message);
    this.name = 'CommandLookupRefusal';
  }
}

const reserved = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const commandIdentifier = /^[A-Za-z][A-Za-z0-9_-]*$/;
const registered = new WeakSet<object>();
const commandEvents = new WeakMap<object, unknown>();
/* Every event slot a command's batch carries, its effects' included: what its fingerprint names. */
const commandSlots = new WeakMap<object, readonly string[]>();
const commandEffects = new WeakMap<object, CapturedEffects['targets']>();
const EMPTY_META: Readonly<Record<string, unknown>> = Object.freeze({});
interface CapturedCommandMiddleware {
  readonly info: CommandMiddlewareInfo;
  readonly middlewares: readonly CommandMiddleware[];
}
const commandMiddlewares = new WeakMap<object, CapturedCommandMiddleware>();
/* The tables its author named in `read` and in `write` both. `read` is the whole footprint, written tables
   included, so without this a table said twice reads as one only written (callerMustRead). It rides on the command
   itself, enumerable, so a registered command spread back into defineCommand (adoptCommand, or an author's
   `{ ...command, handle }`) keeps what its author said: from the spread `read` alone every written table would
   read as declared. It names the `read` it was said beside, so a spread that replaces `read` is read afresh.
   Symbol.for, so a second copy of this module reads the first's. */
const DECLARED_READS = Symbol.for('mistri.command.declaredReads');
/** Cross-realm origin tag stamped non-enumerably on defineCommand results so duplicate-install diagnostics can name both copies. */
const COMMAND_ORIGIN = Symbol.for('mistri.command.origin');
const THIS_COMMAND_MODULE = import.meta.url;
interface DeclaredReads {
  readonly beside: readonly string[];
  readonly tables: readonly string[];
}
const carriedReads = (command: object): DeclaredReads | undefined => {
  const carried = (command as Record<symbol, unknown>)[DECLARED_READS] as DeclaredReads | undefined;
  return carried && Array.isArray(carried.tables) ? carried : undefined;
};
/* The callbacks as registration captured them: replacing one on the
   caller's object afterwards changes nothing that runs. */
const commandRules = new WeakMap<
  object,
  {
    validate?: (...args: unknown[]) => unknown;
    initial?: (...args: unknown[]) => unknown;
    availability?: (...args: unknown[]) => unknown;
    lookup?: (...args: unknown[]) => unknown;
  }
>();
const definitionKeys = new Set([
  'source',
  'target',
  'read',
  'write',
  'appendOnly',
  'offline',
  'refused',
  'elevate',
  'input',
  'when',
  'rules',
  'validate',
  'initial',
  'output',
  'events',
  'effects',
  'sources',
  'integrations',
  'lookup',
  'prepare',
  'public',
  'targets',
  'audit',
  'track',
  'snapshot',
  'maxChanges',
  'realm',
  'tenant',
  'support',
  'approval',
  'handle',
  'availability',
  'enabledBy',
  'label',
  'meta',
]);
const fail = (message: string): never => {
  throw new BusinessCommandDefinitionError(message);
};

/*
 * `tenant: 'customer_id'`: the input field naming the one tenant a platform
 * command acts in. It is read from every run's request before the transaction
 * opens, so it is always there and always the value the form asked: a required
 * text or reference field at the top of the input, asked whatever the record
 * says, kept as itself rather than a hash.
 */
function tenantOption(value: unknown, fields: readonly AppCommandField[]): void {
  if (typeof value !== 'string' || !value) fail('Command tenant must name an input field.');
  const field = fields.find((candidate) => candidate.name === value);
  if (!field) fail(`Command tenant names "${String(value)}", which is not a field of its input.`);
  if (field!.type !== 'text' && field!.type !== 'reference')
    fail(`Command tenant names "${String(value)}", a ${field!.type} field; a tenant is named by a text or reference field.`);
  if (field!.required !== true || field!.when !== undefined)
    fail(
      `Command tenant names "${String(value)}", which a run may leave empty; the field naming the tenant is required, whatever the record says.`,
    );
  if (field!.type === 'text' && field!.sensitive)
    fail(`Command tenant names "${String(value)}", a sensitive field; the command reads the tenant itself, not what is kept of it.`);
}

/*
 * `rules: [{ must: 'confirm_email = email', message: 'The email addresses do not match.' }]`: conditions over the
 * draft, in the language a resource's validation speaks, naming this input's own fields and nothing it reads — no
 * record, no table, so a step's check can never be a lookup. Never a sensitive field: nothing reads its value.
 */
const RULES_MOST = 64;
function rulesOption(value: unknown, fields: readonly AppCommandField[]): readonly DraftRule[] {
  if (!Array.isArray(value) || value.length > RULES_MOST)
    return fail(`Command rules are a list of at most ${RULES_MOST} { must, message } (and when), each a condition over the input.`);
  const top = new Map(fields.map((field) => [field.name, field]));
  return Object.freeze(
    value.map((raw, index) => {
      const at = `Command rules ${index + 1}`;
      const rule = plainRecord(raw, at);
      for (const key of Object.keys(rule))
        if (!['must', 'when', 'message'].includes(key)) fail(`${at} has an unknown option: ${key}. It takes must, when and message.`);
      if (typeof rule.message !== 'string' || !rule.message.trim() || rule.message.length > 200)
        fail(`${at} needs a message of at most 200 characters: what the form says at the field.`);
      for (const key of ['must', 'when'] as const) {
        if (rule[key] === undefined) continue;
        if (typeof rule[key] !== 'string' || !rule[key].trim() || rule[key].length > 1000)
          fail(`${at} has a ${key} that is not a condition.`);
        let names: { fields: string[]; record: string[]; tenant: string[]; has: string[]; plain: string[] };
        try {
          names = draftNames(rule[key] as string, `${at}, ${key}`);
        } catch (error) {
          return fail((error as Error).message);
        }
        if (names.record.length) fail(`${at} reads record.${names.record[0]}; a rule reads the input alone.`);
        if (names.tenant.length) fail(`${at} reads tenant.${names.tenant[0]}; a rule reads the input alone.`);
        if (key === 'must' && !names.fields.length) fail(`${at} names no field in must; a rule is about the input.`);
        for (const name of names.fields) {
          const field = top.get(name);
          if (!field) fail(`${at} names "${name}", which is not a field of the input.`);
          if (field!.type === 'text' && field!.sensitive)
            fail(`${at} names "${name}", a sensitive field; nothing reads a sensitive value.`);
          if (['group', 'lines', 'richText', 'defined', 'files', 'signature'].includes(field!.type))
            fail(`${at} names "${name}", a ${field!.type} field a rule cannot compare.`);
          const listProblem = hasProblem(name, field!.type, names);
          if (listProblem) fail(`${at} names "${name}", ${listProblem}.`);
        }
      }
      if (rule.must === undefined) fail(`${at} needs must: the condition the input must meet.`);
      return Object.freeze({
        must: (rule.must as string).trim(),
        ...(rule.when === undefined ? {} : { when: (rule.when as string).trim() }),
        message: (rule.message as string).trim(),
      });
    }),
  );
}

/** Internal: the command's rules a parsed input breaks, at their fields. */
function registeredRuleBreaks(command: AnyBusinessCommand, input: unknown, now = appTime()): Array<{ field: string; message: string }> {
  if (!command.rules?.length || !input || typeof input !== 'object') return [];
  return brokenRules(command.rules, input as Record<string, unknown>, command.fields, now);
}

/*
 * `elevate: { read: [...] }`: tables of the read footprint the handler reads
 * under the command's authority. Each is named in `read` as well — the
 * handler's typed `db` is built from `read` — so `elevate` only says whose
 * authority a read is under, never a second footprint. Never the target:
 * whoever runs a command reads its target (it is shown to them). A table it
 * writes may be named, for a command that appends to a log and reads that
 * log's earlier lines: the role still only adds there (a change or removal of
 * those rows is refused), and the handler's read is the command's own.
 */
function elevateOption(
  value: unknown,
  target: string,
  reads: readonly string[],
  writes: readonly string[],
): { readonly read: readonly string[]; readonly bypassScope?: true } {
  const record = plainRecord(value, 'Command elevate');
  for (const key of Object.keys(record))
    if (key !== 'read' && key !== 'bypassScope')
      fail(`Command elevate has an unknown option: ${key}. It takes read and optional bypassScope.`);
  const tables = resources(record.read, 'Command elevate read');
  if (!tables.length)
    fail('Command elevate read names no table: name the tables of read the handler reads above the caller, or drop elevate.');
  const bypassScope = record.bypassScope === undefined ? false : record.bypassScope;
  if (typeof bypassScope !== 'boolean') fail('Command elevate bypassScope must be a boolean.');
  for (const table of tables) {
    if (table === target) fail(`Command elevate read names the target "${table}"; whoever runs a command reads its target.`);
    if (bypassScope && writes.includes(table))
      fail(`Command elevate with bypassScope: true cannot include written table "${table}"; scope bypass is strictly read-only.`);
    /* A table it writes beside its target may be named: whoever lacks a read grant there only adds rows (insertOnly), and
       elevating the read lets the handler see that log's earlier lines without opening the whole log to the role. */
    if (!reads.includes(table) && !writes.includes(table))
      fail(`Command elevate read names "${table}", which is not in its read footprint; add it to read.`);
  }
  return Object.freeze({ read: Object.freeze([...tables]), ...(bypassScope ? { bypassScope: true as const } : {}) });
}

/** The tables a command reads under its caller's authority: its footprint less what it elevates. */
export function callerRead(command: Pick<BusinessCommand<unknown, unknown>, 'read' | 'elevate'>): readonly string[] {
  const elevated = command.elevate?.read;
  return elevated?.length ? command.read.filter((table) => !elevated.includes(table)) : command.read;
}

/**
 * The tables a role must read to run a command: what its caller reads, less what it writes beside its target. A
 * written table the role cannot read does not refuse the run: the command may only add rows there (a log line, a
 * to-do for another team, a photo), and a read, change or removal of them is refused then
 * (businessCommandAuthorization.ts insertOnly). A write grant never implies a read grant; a table the author also
 * named in `read` is a read the caller must hold.
 */
export function callerMustRead(
  command: Pick<BusinessCommand<unknown, unknown>, 'read' | 'elevate' | 'write' | 'target'>,
): readonly string[] {
  const declared = carriedReads(command)?.tables ?? [];
  return callerRead(command).filter((table) => table === command.target || !command.write.includes(table) || declared.includes(table));
}

import { validatePlainRecord } from '../plainRecord.js';

function plainRecord(value: unknown, where: string, carried?: symbol): Record<string, unknown> {
  return validatePlainRecord(value, where, fail, carried === undefined ? undefined : { carried });
}

function logicalName(value: unknown, where: string): string {
  if (typeof value !== 'string' || !identifier.test(value) || reserved.has(value)) {
    return fail(`${where} must be an unqualified, non-reserved identifier.`);
  }
  return value;
}

/** What a refusal may still write (`refused: { writes }`): tables the command already writes, never more, so a
    `keep` reaches nothing the command's own footprint does not. */
function refusedOption(value: unknown, write: readonly string[]): { readonly writes: readonly string[] } {
  const where = 'Command refused';
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => key !== 'writes'))
    return fail(`${where} is { writes: [...] }, the tables a refusal's keep may write [refused-writes].`);
  const writes = resources((value as { writes?: unknown }).writes, `${where} writes`);
  if (!writes.length) return fail(`${where} writes names at least one table [refused-writes].`);
  const outside = writes.find((table) => !write.includes(table));
  if (outside !== undefined)
    return fail(`${where} writes "${outside}", which the command does not write: add it to write first [refused-writes].`);
  return Object.freeze({ writes: Object.freeze([...writes]) });
}

/** A list of distinct source-local tables; absent is none. */
function resources(value: unknown, where: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return fail(`${where} must be a list of source-local resources.`);
  const names: string[] = [];
  for (const item of value) {
    const name = logicalName(item, where);
    if (names.includes(name)) return fail(`${where} contains a duplicate resource.`);
    names.push(name);
  }
  return names;
}

function validator<T>(value: unknown, where: string): Shape<T> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(`${where} must be a shape: a synchronous parse function.`);
  const parse = (value as { parse?: unknown }).parse;
  if (typeof parse !== 'function') return fail(`${where} must be a shape: a synchronous parse function.`);
  // Do not invoke application validators during registration. Capture their method
  // so replacing it after registration cannot change the validated definition.
  return preserveShapeDescriptor(
    value,
    Object.freeze({
      parse(input: unknown): T {
        const result: unknown = Reflect.apply(parse, value, [input]);
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as { then?: unknown }).then === 'function'
        ) {
          // A mistaken async parser may already have rejected. Consume that
          // rejection while refusing its asynchronous result synchronously.
          void Promise.resolve(result).catch(() => {});
          return fail(`${where} must return synchronously, not a promise.`);
        }
        return result as T;
      },
    }),
  );
}

/* An audit option is data the executor reads on every write, so it is
   captured whole here: a plain object with one known key, and a list of
   distinct unqualified column names or the single word 'values'. */
function auditOption(value: unknown): BusinessCommandAudit {
  const audit = plainRecord(value, 'Command audit');
  for (const key of Object.keys(audit)) if (key !== 'redact') fail(`Command audit has an unknown option: ${key}.`);
  if (!Object.hasOwn(audit, 'redact')) return Object.freeze({});
  if (audit.redact === 'values') return Object.freeze({ redact: 'values' as const });
  if (!Array.isArray(audit.redact)) return fail('Command audit redact must be "values" or a list of column names.');
  const columns: string[] = [];
  for (const column of audit.redact as unknown[]) {
    if (typeof column !== 'string' || !identifier.test(column)) fail('Command audit redact must list unqualified column names.');
    if (columns.includes(column as string)) fail('Command audit redact contains a duplicate column.');
    columns.push(column as string);
  }
  return Object.freeze({ redact: Object.freeze(columns) });
}

/* `when` is the query language the executor compiles against the target on every run, and the App's buttons ask the browser. */
function whenOption(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000)
    fail("Command when must be nonempty query-language text, like 'status = open'.");
  return (value as string).trim();
}

/* `validate` as registration captures it: the function itself, or a
   Standard Schema's own validate, whose first issue refuses the input by the
   path it names (nothing else of it is kept or echoed). A schema that answers
   asynchronously is refused like an async function: validate runs before the
   transaction, synchronously. */
function validateOption(value: unknown): (...args: unknown[]) => unknown {
  if (typeof value === 'function') return value as (...args: unknown[]) => unknown;
  const standard =
    value && typeof value === 'object' ? (value as { '~standard'?: { version?: unknown; validate?: unknown } })['~standard'] : undefined;
  if (!standard || standard.version !== 1 || typeof standard.validate !== 'function') {
    return fail('Command validate must be a function or a Standard Schema.');
  }
  const check = standard.validate as (input: unknown) => unknown;
  return (input: unknown) => {
    const result = Reflect.apply(check, standard, [input]) as StandardResult<unknown> | PromiseLike<unknown>;
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') return result;
    const outcome = result as StandardResult<unknown>;
    if (!outcome.issues) return outcome.value;
    const path = (outcome.issues[0]?.path ?? [])
      .map((part) => (part && typeof part === 'object' ? part.key : part))
      .reduce<string>(
        (text, part) => (typeof part === 'number' ? `${text}[${part}]` : text ? `${text}.${String(part)}` : String(part)),
        '',
      );
    throw new CommandInputRefusal(COMMAND_FIELD_PATH.test(path) ? path : '', 'type');
  };
}

/* `integrations` names each integration a lookup calls, and the actions of it:
   `{ fakepay: ['charge'] }`. Whether they exist is the App's to say once its
   jobs module lists them (integrations/integrationChecks.ts). */
function integrationsOption(value: unknown): Readonly<Record<string, readonly string[]>> {
  const declared = plainRecord(value, 'Command integrations');
  const entries = Object.entries(declared);
  if (!entries.length || entries.length > 8) fail('Command integrations names from 1 to 8 integrations.');
  const out: Record<string, readonly string[]> = {};
  for (const [name, actions] of entries) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
      fail(`Command integrations "${name}" is not an integration's name: lowercase letters, digits and hyphens.`);
    if (
      !Array.isArray(actions) ||
      !actions.length ||
      actions.length > 16 ||
      actions.some((action) => typeof action !== 'string' || !identifier.test(action)) ||
      new Set(actions).size !== actions.length
    )
      fail(`Command integrations "${name}" lists the actions the lookup calls: ${name}: ['charge'].`);
    out[name] = Object.freeze([...(actions as string[])]);
  }
  return Object.freeze(out);
}

/* `sources` names App sources, and the resources of each a lookup reads:
   data the binding judges against the App, captured and frozen here. */
function sourcesOption(value: unknown): Readonly<Record<string, readonly string[]>> {
  const sources = plainRecord(value, 'Command sources');
  const entries = Object.entries(sources);
  if (!entries.length || entries.length > 8) fail('Command sources names from 1 to 8 sources.');
  const result: Record<string, readonly string[]> = {};
  for (const [source, tables] of entries) {
    logicalName(source, 'Command sources');
    const names = resources(tables, `Command sources "${source}"`);
    if (!names.length || names.length > 16) fail(`Command sources "${source}" names from 1 to 16 resources.`);
    result[source] = Object.freeze([...names]);
  }
  return Object.freeze(result);
}

const freezeDeep = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
};

/**
 * Validate and freeze a server definition without invoking its validators or handler.
 * This is a trusted-code API, not a sandbox or a resource-authorization boundary.
 * The input type is the declaration's (CommandInputOf), or what `validate` returns.
 */
export function defineCommand<
  const I extends CommandInput,
  Output,
  Input = CommandInputOf<I>,
  Src = string,
  const Target extends string = string,
  const Read extends readonly (keyof Tables<Src, Target> & string)[] = [],
  const Write extends readonly (keyof Tables<Src, Target> & string)[] = [],
  const Many extends 'one' | 'many' | 'none' | undefined = undefined,
  Lookup = undefined,
  Init extends CommandInitialOf<I> = CommandInitialOf<I>,
  const When extends string = string,
  const Pub extends true | undefined = undefined,
  const Uses extends IntegrationUses = {},
  const DeclaredSources extends Readonly<Record<string, readonly string[]>> = Readonly<Record<string, readonly string[]>>,
>(
  definition: CommandDefinition<I, Output, Input, Src, Target, Read, Write, Many, Lookup, Init, Pub, Uses, DeclaredSources> &
    InitialSaysValues<Init> &
    /* A registered integration's actions are named as its package declares them (integrationModule.ts). */
    NoInfer<IntegrationUsesGuard<Uses>> &
    /* `when` is read against the target's columns where the App's generated schema registers them (packages/mistri/schema/query.d.ts). */
    { readonly when?: When } & NoInfer<WhenGuard<Target, When>>,
): BusinessCommand<Input, Output, I> {
  const value = plainRecord(definition, 'Command', DECLARED_READS);
  for (const key of Object.keys(value)) {
    if (!definitionKeys.has(key)) fail(`Command has an unknown option: ${key}.`);
  }
  // Absent is the common slip (a docs example once left it out), and "not an identifier" did not say so.
  if (value.source === undefined) fail("Command has no source: name the App source it runs on, as `source: 'business'`.");
  const source = logicalName(sourceName(value.source), 'Command source');
  // A reference writes a secondary source's target qualified by that source.
  const written =
    typeof value.target === 'string' && value.target.startsWith(`${source}.`) ? value.target.slice(source.length + 1) : value.target;
  const target = logicalName(written, 'Command target');
  // The target is always read and written, and whatever is written is read:
  // naming either again is redundant, never a second footprint, so a
  // registered command's own footprint spreads back in unchanged.
  const writes = resources(value.write, 'Command write footprint').filter((table) => table !== target);
  const named = resources(value.read, 'Command read footprint');
  const reads = named.filter((table) => table !== target && !writes.includes(table));
  /* A registered command spread back with its own `read` says what its author declared; that `read` holds every written table. */
  const carried = carriedReads(value);
  const declared = carried && carried.beside === value.read ? carried.tables : named;
  const alsoWritten = declared.filter((table) => table !== target && writes.includes(table));
  const read = Object.freeze([target, ...reads, ...writes]),
    write = Object.freeze([target, ...writes]);
  const elevate = Object.hasOwn(value, 'elevate') ? elevateOption(value.elevate, target, reads, writes) : undefined;
  if (elevate && value.public === true) fail('A public command has no role to read above: drop its elevate.');
  if (typeof value.handle !== 'function') fail('Command handler must be a function.');
  if (Object.hasOwn(value, 'initial') && typeof value.initial !== 'function') fail('Command initial must be a function.');
  if (Object.hasOwn(value, 'availability') && typeof value.availability !== 'function') fail('Command availability must be a function.');
  const validate = Object.hasOwn(value, 'validate') ? validateOption(value.validate) : undefined;
  if (Object.hasOwn(value, 'targets') && !['one', 'many', 'none'].includes(value.targets as string))
    fail('Command targets must be "one", "many" or "none".');
  // A command names an existing record unless it says it names none: a form's command. A public one defaults to none,
  // and may say targets: 'one' to share a record transition (such as a state-machine verb) between public visitors and staff.
  if (value.public === true && value.targets === 'many')
    fail("A public command cannot target many records: leave targets out (defaults to 'none') or use 'one'.");
  const names = value.public === true ? value.targets === 'one' : value.targets !== 'none';
  if (Object.hasOwn(value, 'availability') && !names)
    fail("Command availability judges existing target records; a command with targets: 'none' names none.");
  if (Object.hasOwn(value, 'public') && value.public !== true) fail('Command public must be true when present.');
  if (value.targets === 'many' && Object.hasOwn(value, 'events'))
    fail('A command that targets many cannot emit events yet: an event batch belongs to one audited target.');
  if (Object.hasOwn(value, 'when') && !names)
    fail("Command when is a precondition on its record; a command with targets: 'none' names none.");
  if (Object.hasOwn(value, 'realm') && value.realm !== 'tenant' && value.realm !== 'platform')
    fail('Command realm must be "tenant" or "platform".');
  if (Object.hasOwn(value, 'offline') && value.offline !== 'reject') fail('Command offline must be "reject" when present.');
  if (Object.hasOwn(value, 'appendOnly') && value.appendOnly !== true) fail('Command appendOnly must be true when present.');
  if (value.appendOnly === true && (!names || write.length < 2))
    fail('Command appendOnly adds rows beside the record it acts on; it needs a target record and a table in write beyond it.');
  const refused = Object.hasOwn(value, 'refused') ? refusedOption(value.refused, write) : undefined;
  // One word, and only the withholding one: there is no "allow" to write,
  // because allowed is what a command already is under support.
  if (Object.hasOwn(value, 'support') && value.support !== 'refuse') fail('Command support must be "refuse" when present.');
  if (Object.hasOwn(value, 'approval') && value.approval !== 'ai') fail('Command approval must be "ai" when present.');
  // The platform realm's commands are refused under support for the whole
  // account already (tenantContexts.ts), so saying it again per command would
  // read as if the rule were this option's to grant.
  if (value.support === 'refuse' && value.realm === 'platform') {
    fail('A platform-realm command is already refused while its account is inside a dealer, so it takes no support option.');
  }
  // The platform realm's commands run from its signed-in context only and
  // emit no events: an event batch is a tenant's, read by that tenant's consumers.
  if (value.realm === 'platform' && (value.public === true || Object.hasOwn(value, 'events'))) {
    fail('A platform command is neither public nor event-emitting.');
  }
  if (Object.hasOwn(value, 'tenant') && value.realm !== 'platform')
    fail(
      "Command tenant names the tenant a platform command acts in; a tenant's own command acts in its own. Add realm: 'platform', or drop tenant.",
    );
  if (Object.hasOwn(value, 'initial') && (value.targets === 'many' || value.public === true)) {
    fail(
      "Command initial prefills a signed-in form, over one record or none (targets: 'none'); a selection's command and a public form's prepare none.",
    );
  }
  const sources = Object.hasOwn(value, 'sources') ? sourcesOption(value.sources) : undefined;
  const integrations = Object.hasOwn(value, 'integrations') ? integrationsOption(value.integrations) : undefined;
  if (Object.hasOwn(value, 'lookup') && typeof value.lookup !== 'function') fail('Command lookup must be a function.');
  if (Object.hasOwn(value, 'prepare') && typeof value.prepare !== 'function') fail('Command prepare must be a function.');
  if (Object.hasOwn(value, 'lookup') && Object.hasOwn(value, 'prepare')) {
    fail('Command cannot declare both lookup and prepare; use one pre-transaction hook.');
  }
  const hasPrePhase = Object.hasOwn(value, 'lookup') || Object.hasOwn(value, 'prepare');
  /* A lookup/prepare may read no source (it computes from the input, or calls an integration/LLM), so it needs none declared;
     a declared source or integration is read or called only from lookup/prepare, so those need one. */
  if ((sources !== undefined || integrations !== undefined) && !hasPrePhase) {
    fail(
      integrations !== undefined
        ? 'Command integrations are called from its lookup, before the transaction opens: declare a lookup beside them.'
        : 'Command sources are read from its lookup, before the transaction opens: declare a lookup beside them, or drop sources.',
    );
  }
  // A call is made once per request and recorded; the command's own transaction stays the database's alone.
  if (integrations !== undefined && value.targets === 'many')
    fail('A command that targets many cannot call integrations yet: a call is recorded once per request, for one record.');
  let effects: CapturedEffects | undefined;
  if (Object.hasOwn(value, 'effects')) {
    try {
      effects = captureCommandEffects(value.effects);
    } catch (error) {
      return fail(`Command ${(error as Error).message}`);
    }
    // An effect is recorded as an event, so it goes where events go.
    if (value.targets === 'many')
      fail('A command that targets many cannot have effects yet: an effect is an event, and an event batch belongs to one audited target.');
    if (value.realm === 'platform') fail('A platform command is neither public nor event-emitting, so it has no effects.');
  }
  let fields: readonly AppCommandField[], input: CommandInput;
  try {
    // A command that asks nothing leaves `input` out.
    fields = freezeDeep(parseCommandInput(value.input ?? {}, 'Command input', { publicForm: value.public === true }));
    input = freezeDeep(structuredClone((value.input ?? {}) as CommandInput));
  } catch (error) {
    return fail((error as Error).message);
  }
  /* A number's live lines read as the page reads them (CommandLive.tsx), so a line that cannot be worked out fails
     here, not blank there. Here rather than in the shared parser, which the first paint carries without the
     expression parser. */
  for (const each of fields) {
    if ((each.type !== 'number' && each.type !== 'money') || !each.live) continue;
    const numbers = new Set(fields.filter((other) => other.type === 'number' || other.type === 'money').map((other) => other.name));
    for (const [word, expression] of Object.entries(each.live)) {
      try {
        parseComputed(expression, (name) => numbers.has(name));
      } catch (error) {
        return fail(`Command input, input "${each.name}" live "${word}": ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  for (const { field, path } of commandFieldsDeep(fields)) {
    // An input asked by the record's state is one record's to ask; one asked by the draft is any command's.
    if (
      field.type !== 'group' &&
      field.type !== 'lines' &&
      field.when !== undefined &&
      (value.targets ?? 'one') !== 'one' &&
      readsTarget(field.when)
    )
      fail(
        `Command input "${path}" is asked "when: ${field.when}", which reads the record (record.<column>), and only a command that targets one record has one.`,
      );
    /* Questions defined in rows are read through the command's own reads, as its handler reads, and
       `whose` picks them by the one record a form asks about. */
    if (field.type === 'defined') {
      // The form shows the questions to whoever fills it in, so they are read as that reader reads, never elevated.
      if (!read.includes(field.from) || elevate?.read.includes(field.from))
        fail(`Command input "${path}" asks the questions in "${field.from}"; declare it among the command's read, not elevated.`);
      if (field.whose !== undefined && (value.targets ?? 'one') !== 'one')
        fail(
          `Command input "${path}" picks its questions by the record (whose: '${field.whose}'), which only a command that targets one record has.`,
        );
      continue;
    }
    /* A record's lines are rows the handler writes in its own transaction: the grant to write them is the
       command's footprint, so a role that may run it need not write the table. */
    if (field.type === 'lines') {
      if (!write.includes(field.from) || field.from === target)
        fail(`Command input "${path}" asks lines of "${field.from}"; declare it among the command's write, beside its target.`);
      continue;
    }
    /* Held files land in their file resource in the command's own transaction: the handler stores each one, under
       the command's footprint, so the resource is among its writes. That it holds files is the App's to say, and is
       judged where the command is bound to one (businessCommandAuthorization.ts). */
    if (field.type === 'files' || field.type === 'signature') {
      if (!write.includes(field.from))
        fail(
          `Command input "${path}" takes ${field.type === 'files' ? 'files' : 'a signature'} of "${field.from}"; declare it among the command's write.`,
        );
      continue;
    }
    if (field.type === 'group' || field.default === undefined) continue;
    const start = field.default;
    if (typeof start === 'object') {
      // The record is read when one record's form is prepared, and the reader when a signed-in form is (a
      // form's command prepares over no record); a batch has neither, a public form no reader.
      if ('record' in start && (value.targets ?? 'one') !== 'one')
        fail(`Command input "${path}" starts from the record, which only a command that targets one record reads.`);
      // A tenant's column is read with its profile, where a member prepares any form; a selection's command does not prepare.
      if ('tenant' in start && value.targets === 'many')
        fail(`Command input "${path}" starts from the tenant's profile, which a selection's command does not prepare.`);
      if ('auto' in start && start.auto === 'me' && value.targets === 'many')
        fail(`Command input "${path}" starts from the reader, which a selection's command does not prepare.`);
      continue;
    }
    // A literal must be an answer the field itself accepts.
    const { below: _below, above: _above, ...alone } = field as AppCommandField & { below?: string; above?: string };
    try {
      readCommandInput([alone as AppCommandField], { [field.name]: start }, { partial: true, wire: true });
    } catch {
      fail(`Command input "${path}" starts as ${JSON.stringify(start)}, which the field itself refuses.`);
    }
  }
  if (Object.hasOwn(value, 'tenant')) tenantOption(value.tenant, fields);
  const rules = Object.hasOwn(value, 'rules') ? rulesOption(value.rules, fields) : undefined;
  const audit = Object.hasOwn(value, 'audit') ? auditOption(value.audit) : undefined;
  if (Object.hasOwn(value, 'track') && !['none', 'receipts', 'audit'].includes(value.track as string))
    fail('Command track must be "none", "receipts" or "audit".');
  if (Object.hasOwn(value, 'snapshot') && value.snapshot !== true)
    fail('Command snapshot is true, or left out: a command reads one snapshot only when it asks to.');
  if (
    Object.hasOwn(value, 'maxChanges') &&
    !(Number.isInteger(value.maxChanges) && (value.maxChanges as number) >= 1 && (value.maxChanges as number) <= AUDIT_TARGET_ENTRIES_MOST)
  )
    fail(
      `Command maxChanges is a whole number from 1 to ${AUDIT_TARGET_ENTRIES_MOST.toLocaleString('en-US')}, the most rows one command may change for a target.`,
    );
  const when = Object.hasOwn(value, 'when') ? whenOption(value.when) : undefined;
  if (Object.hasOwn(value, 'label') && (typeof value.label !== 'string' || !value.label.trim() || value.label.length > 120))
    fail('Command label is text of 1 to 120 characters: what its form and button are called.');
  let enabledBy: CommandFlagGate | undefined;
  if (Object.hasOwn(value, 'enabledBy')) {
    try {
      enabledBy = captureCommandFlagGate(value.enabledBy);
    } catch (error) {
      return fail((error as Error).message);
    }
  }
  let events: BusinessCommand<Input, Output>['events'], capturedEvents: CapturedCommandEvents<Output> | undefined;
  let slots: readonly string[] | undefined;
  if (Object.hasOwn(value, 'events') || effects) {
    let refusal = 'Command events must be named typed event projections.';
    try {
      const declared = Object.hasOwn(value, 'events') ? (value.events as NonNullable<typeof events>) : undefined;
      // Checked as written first (data properties only), and never under a name effects are recorded under.
      let outputShape: ReturnType<typeof describeShape> | undefined;
      try {
        outputShape = describeShape(value.output ?? NO_OUTPUT);
      } catch {
        /* a hand-written output names no fields to check a pick against */
      }
      if (declared && captureCommandEvents(declared, outputShape).expectation.some((event) => event.name.startsWith(EFFECT_EVENT_PREFIX))) {
        refusal = 'Command events may not use "effect." names: "effect." is the platform\'s, for effects.';
        throw new Error();
      }
      const merged: Record<string, BusinessEventProjection<Output> | BusinessEventPick<Output>> = { ...declared };
      for (const [slot, projection] of Object.entries(effects?.slots ?? {})) {
        if (Object.hasOwn(merged, slot)) {
          refusal = `Command events slot "${slot}" is where an effect is recorded; name the event another way.`;
          throw new Error();
        }
        merged[slot] = projection as BusinessEventProjection<Output>;
      }
      capturedEvents = captureCommandEvents(merged, outputShape);
      // Capture the named surface too; callers retain their original declaration
      // object, while the private captured projector is never replaced.
      if (declared) events = Object.freeze({ ...declared });
      slots = Object.freeze(Object.keys(merged).sort());
    } catch {
      return fail(refusal);
    }
  }
  const meta =
    Object.hasOwn(value, 'meta') && value.meta !== undefined ? Object.freeze({ ...plainRecord(value.meta, 'Command meta') }) : undefined;
  const result = {
    version: 1,
    source,
    target,
    read,
    write,
    ...(elevate === undefined ? {} : { elevate }),
    input: input as I,
    ...(when === undefined ? {} : { when }),
    ...(rules === undefined ? {} : { rules }),
    ...(enabledBy === undefined ? {} : { enabledBy }),
    ...(typeof value.label === 'string' ? { label: value.label.trim() } : {}),
    ...(Object.hasOwn(value, 'validate') ? { validate: value.validate as BusinessCommand<Input, Output, I>['validate'] } : {}),
    ...(Object.hasOwn(value, 'initial') ? { initial: value.initial as BusinessCommand<Input, Output, I>['initial'] } : {}),
    ...(Object.hasOwn(value, 'availability')
      ? { availability: value.availability as BusinessCommand<Input, Output, I>['availability'] }
      : {}),
    output: value.output === undefined ? (NO_OUTPUT as Shape<Output>) : validator<Output>(value.output, 'Command output'),
    ...(events === undefined ? {} : { events }),
    ...(effects === undefined
      ? {}
      : { effects: Object.freeze({ ...(value.effects as NonNullable<BusinessCommand<Input, Output, I>['effects']>) }) }),
    ...(sources === undefined ? {} : { sources }),
    ...(integrations === undefined ? {} : { integrations }),
    ...(Object.hasOwn(value, 'lookup') ? { lookup: value.lookup as BusinessCommand<Input, Output, I>['lookup'] } : {}),
    ...(Object.hasOwn(value, 'prepare') ? { prepare: value.prepare as BusinessCommand<Input, Output, I>['prepare'] } : {}),
    ...(value.public === true ? { public: true as const } : {}),
    ...(value.public === true
      ? { targets: (value.targets ?? 'none') as 'one' | 'none' }
      : value.targets === undefined
        ? {}
        : { targets: value.targets as 'one' | 'many' | 'none' }),
    ...(value.realm === undefined ? {} : { realm: value.realm as 'tenant' | 'platform' }),
    ...(value.tenant === undefined ? {} : { tenant: value.tenant as keyof I & string }),
    ...(audit === undefined ? {} : { audit }),
    ...(value.track === undefined ? {} : { track: value.track as 'none' | 'receipts' | 'audit' }),
    ...(value.snapshot === true ? { snapshot: true as const } : {}),
    ...(value.maxChanges === undefined ? {} : { maxChanges: value.maxChanges as number }),
    ...(value.support === undefined ? {} : { support: value.support as 'refuse' }),
    ...(value.approval === 'ai' ? { approval: 'ai' as const } : {}),
    ...(value.offline === 'reject' ? { offline: 'reject' as const } : {}),
    ...(value.appendOnly === true ? { appendOnly: true as const } : {}),
    ...(refused === undefined ? {} : { refused }),
    ...(meta === undefined ? {} : { meta }),
    handle: value.handle as BusinessCommand<Input, Output, I>['handle'],
  } as BusinessCommand<Input, Output, I>;
  // Derived, so not spread: a registered command spreads back into defineCommand as its definition.
  Object.defineProperty(result, 'fields', { value: fields, enumerable: false });
  Object.defineProperty(result, COMMAND_ORIGIN, { value: THIS_COMMAND_MODULE, enumerable: false });
  Object.defineProperty(result, DECLARED_READS, {
    value: Object.freeze({ beside: read, tables: Object.freeze(alsoWritten) }),
    enumerable: true,
  });
  Object.freeze(result);
  registered.add(result);
  if (capturedEvents) commandEvents.set(result, capturedEvents);
  if (slots) commandSlots.set(result, slots);
  if (effects) commandEffects.set(result, effects.targets);
  const stated: string[] = [];
  if (value.public === true && value.targets === 'none') stated.push("targets: 'none' is implied by public: true. Delete it.");
  // The executor parses the handler's return against `output` already; parsing it again in the handler repeats that.
  if (typeof value.handle === 'function' && /\breturn\s+[A-Za-z_$][\w$]*\.parse\(\{/.test(String(value.handle))) {
    stated.push('the handler returns out.parse({ … }), which the executor already does against `output`. Return the object.');
  }
  if (stated.length) restatements.set(result, stated);
  const prePhase =
    typeof value.lookup === 'function'
      ? (value.lookup as (...args: unknown[]) => unknown)
      : typeof value.prepare === 'function'
        ? (value.prepare as (...args: unknown[]) => unknown)
        : undefined;
  commandRules.set(result, {
    ...(validate ? { validate } : {}),
    ...(typeof value.initial === 'function' ? { initial: value.initial as (...args: unknown[]) => unknown } : {}),
    ...(typeof value.availability === 'function' ? { availability: value.availability as (...args: unknown[]) => unknown } : {}),
    ...(prePhase ? { lookup: prePhase } : {}),
  });
  return result;
}

/**
 * Adopt a command registered by another copy of this module. An App loaded
 * outside the checkout can resolve @mistriwork/mistri to a second copy, so
 * its commands are well-formed but unknown to this copy's registry — the
 * out-of-tree trap, where identical files pass inside the checkout and fail
 * outside with "must be created with defineCommand". A registered command
 * spreads back into defineCommand as its definition (its derived `fields`
 * are non-enumerable and re-derived, its `version` is the registry's, not
 * the definition's), so re-registering it here adopts it: the captured
 * rules, events, slots and effects of the fresh registration are copied
 * onto the foreign object, which is then this copy's registered command.
 * Adoption failure is not silent: a plain object, or a command whose
 * captured options do not survive re-registration, still fails with the
 * original message, plus the adoption reason, instead of running unvetted.
 */
function adoptCommand(command: AnyBusinessCommand, id?: string): void {
  if (registered.has(command)) return;
  if (types.isProxy(command)) fail(`${id ? `Command "${id}"` : 'Command'} must be created with defineCommand.`);
  const foreignOrigin = (command as unknown as Record<symbol, unknown>)[COMMAND_ORIGIN];
  const { version: _version, ...definition } = command as unknown as Record<string, unknown>;
  let adopted: AnyBusinessCommand;
  try {
    adopted = defineCommand(definition as unknown as Parameters<typeof defineCommand>[0]);
  } catch (error) {
    const label = id ? `Command "${id}"` : 'Command';
    const originNote =
      typeof foreignOrigin === 'string' && foreignOrigin !== THIS_COMMAND_MODULE
        ? ` Duplicate @mistriwork/mistri installs detected (command from ${foreignOrigin}, CLI running from ${THIS_COMMAND_MODULE}); run the app-local CLI or deduplicate installs.`
        : ' A second copy of @mistriwork/mistri was loaded; run the app-local CLI or deduplicate installs.';
    return fail(
      `${label} was created by another copy of @mistriwork/mistri and could not be adopted (${error instanceof Error ? error.message : String(error)}).${originNote}`,
    );
  }
  registered.add(command);
  for (const map of [commandEvents, commandSlots, commandEffects, commandRules] as WeakMap<object, unknown>[]) {
    if (map.has(adopted)) map.set(command, map.get(adopted));
  }
  const stated = restatements.get(adopted);
  if (stated) restatements.set(command, stated);
}

/** A line's cell read against the catalog the command runs over (commandInput.ts `lineCell`). */
type ReadCellOption = NonNullable<Parameters<typeof readCommandInput>[2]>['cell'];

/**
 * Internal: a request's input read against the command's declaration, then
 * its own `validate`. Throws the declaration's CommandInputRefusal, or
 * whatever `validate` throws; the executor classifies both.
 */
export function parseRegisteredInput(
  command: AnyBusinessCommand,
  raw: unknown,
  context: BusinessCommandValidationContext,
  options: {
    publicForm: boolean;
    cell?: ReadCellOption;
    /** Each `keep: 'handler'` value, whole, for the executor's call to the handler and nothing else. */
    reveal?: (name: string, value: string) => void;
    /** The record-reading `when`s, bound to the target (commandDraft.ts); absent, those fields are judged later. */
    bound?: Readonly<Record<string, BoundCondition>>;
    now?: Date;
    /** The App's `ui.currency`, which a minor-unit amount without a currency of its own is typed in. */
    currency?: string;
  },
): unknown {
  if (!registered.has(command)) adoptCommand(command);
  const read = readCommandInput(command.fields, raw, {
    publicForm: options.publicForm,
    ...(options.currency ? { currency: options.currency } : {}),
    richText: (value, most) => readRichTextInput(value, {}, most),
    ...(options.cell ? { cell: options.cell } : {}),
  });
  /* A field asked only where its `when` holds, left out where it does hold, takes its literal default as any other
     field does: judged here, where the condition can be. One that reads the record waits for its binding. */
  for (const field of command.fields) {
    if (field.type === 'group' || field.type === 'lines' || field.when === undefined || Object.hasOwn(read, field.name)) continue;
    if (literalDefault(field) === undefined) continue;
    const condition = options.bound?.[field.name] ?? (readsRecord(field.when) ? undefined : field.when);
    if (condition === undefined || !draftHolds(condition, read, command.fields, options.now ?? appTime())) continue;
    const { when: _when, ...alone } = field;
    Object.assign(read, readCommandInput([alone as AppCommandField], {}, options.currency ? { currency: options.currency } : {}));
  }
  judgeDraft(command, read, options.bound, options.now);
  // A sensitive input is what it keeps from here on: validate, the handler, the fingerprint and the audit never hold the value.
  const parsed = cutSensitive(command.fields, read, context.actor.appId, options.reveal);
  const validate = commandRules.get(command)?.validate;
  if (!validate) return parsed;
  const result: unknown = Reflect.apply(validate, undefined, [parsed, context]);
  if (
    result !== null &&
    (typeof result === 'object' || typeof result === 'function') &&
    typeof (result as { then?: unknown }).then === 'function'
  ) {
    void Promise.resolve(result).catch(() => {});
    return fail('Command validate must return synchronously, not a promise.');
  }
  return result === undefined ? parsed : result;
}

/** A rule the draft breaks, or a field its conditions hide given or show missing: refused at that field. */
export class DraftRefusal extends Error {
  constructor(
    readonly path: string,
    readonly said?: string,
  ) {
    super('The command input is invalid.');
    this.name = 'DraftRefusal';
  }
}

/**
 * The draft's own conditions over a read input: a field its `when` hides must not be given, one it shows must be
 * unless optional; then the command's rules. A `when` that reads the record is judged only once bound (the run binds
 * it in its transaction, prepare where the form opens); unbound here, it waits.
 */
export function judgeDraft(
  command: AnyBusinessCommand,
  input: Readonly<Record<string, unknown>>,
  bound?: Readonly<Record<string, BoundCondition>>,
  now = appTime(),
): void {
  for (const field of command.fields) {
    if (field.type === 'group' || field.type === 'lines' || field.when === undefined) continue;
    const condition = bound?.[field.name] ?? (readsRecord(field.when) ? undefined : field.when);
    if (condition === undefined) continue;
    const shown = draftHolds(condition, input, command.fields, now);
    const given = Object.hasOwn(input, field.name);
    if (shown ? !given && field.required : given) throw new DraftRefusal(field.name);
  }
  const [broken] = registeredRuleBreaks(command, input, now);
  if (broken) throw new DraftRefusal(broken.field, broken.message);
}

/** Internal: the captured `initial`, when the command declares one. */
export function registeredInitial(command: AnyBusinessCommand): ((context: BusinessCommandInitialContext) => unknown) | undefined {
  if (!registered.has(command)) adoptCommand(command);
  const initial = commandRules.get(command)?.initial;
  return initial && ((context: BusinessCommandInitialContext) => Reflect.apply(initial, undefined, [context]));
}

/** Internal: capture only; callers still establish principal/record authority. */
export function registeredAvailability(
  command: AnyBusinessCommand,
): ((context: BusinessCommandAvailabilityContext) => unknown) | undefined {
  if (!registered.has(command)) adoptCommand(command);
  const availability = commandRules.get(command)?.availability;
  return availability && ((context: BusinessCommandAvailabilityContext) => Reflect.apply(availability, undefined, [context]));
}

/** Internal execution metadata; application code never receives a journal or
 * the ability to replace captured declarations after command registration. */
export function getCommandEvents<Input, Output>(command: BusinessCommand<Input, Output>): CapturedCommandEvents<Output> | undefined {
  if (!registered.has(command)) adoptCommand(command);
  return commandEvents.get(command) as CapturedCommandEvents<Output> | undefined;
}

/** Internal: every event slot the command's batch carries, its own and its effects', sorted: what its fingerprint names. */
export function commandEventSlots(command: AnyBusinessCommand): readonly string[] {
  if (!registered.has(command)) adoptCommand(command);
  return commandSlots.get(command) ?? [];
}

/** Internal: each effect's name and webhook, in declaration order, when the command has effects. */
export function getCommandEffects(command: AnyBusinessCommand): CapturedEffects['targets'] | undefined {
  if (!registered.has(command)) adoptCommand(command);
  return commandEffects.get(command);
}

/** Internal: the captured `lookup`, when the command declares one (wrapped with any registry middleware). */
export function registeredLookup(
  command: AnyBusinessCommand,
): ((context: BusinessCommandLookupContext, input: unknown) => unknown) | undefined {
  if (!registered.has(command)) adoptCommand(command);
  const lookup = commandRules.get(command)?.lookup;
  if (!lookup) return undefined;
  const wrapped = commandMiddlewares.get(command);
  if (!wrapped) return (context: BusinessCommandLookupContext, input: unknown) => Reflect.apply(lookup, undefined, [context, input]);
  return async (context: BusinessCommandLookupContext, input: unknown) => {
    try {
      for (const mw of wrapped.middlewares) {
        if (mw.beforeLookup) await mw.beforeLookup(context, input, wrapped.info);
      }
      return await Reflect.apply(lookup, undefined, [context, input]);
    } catch (error) {
      if (isBusinessCommandExecutionError(error)) {
        for (const mw of wrapped.middlewares) {
          if (mw.onRefuse) await mw.onRefuse(error, context, input, wrapped.info);
        }
      }
      throw error;
    }
  };
}

/** Internal: invoke the command's `handle`, applying any middleware registered via `defineCommands(registry, { wrap })`. */
export async function registeredHandle<Output>(
  command: AnyBusinessCommand,
  context: BusinessCommandContext,
  input: unknown,
): Promise<Output> {
  if (!registered.has(command)) adoptCommand(command);
  const wrapped = commandMiddlewares.get(command);
  if (!wrapped) return (await command.handle(context, input)) as Output;
  const { middlewares, info } = wrapped;
  const invoke = async (index: number): Promise<Output> => {
    for (let i = index; i < middlewares.length; i++) {
      const around = middlewares[i]?.aroundHandle;
      if (around) {
        return await around<Output>(context, input, () => invoke(i + 1), info);
      }
    }
    return (await command.handle(context, input)) as Output;
  };
  try {
    return await invoke(0);
  } catch (error) {
    if (isBusinessCommandExecutionError(error)) {
      for (const mw of middlewares) {
        if (mw.onRefuse) await mw.onRefuse(error, context, input, info);
      }
    }
    throw error;
  }
}

function normalizeMiddlewares(wrap: DefineCommandsOptions['wrap']): readonly CommandMiddleware[] {
  if (wrap === undefined) return [];
  const list = Array.isArray(wrap) ? wrap : [wrap];
  const captured: CommandMiddleware[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail('defineCommands wrap entries must be middleware objects with optional beforeLookup, aroundHandle, or onRefuse hooks.');
    }
    const mw = item as CommandMiddleware;
    for (const key of ['beforeLookup', 'aroundHandle', 'onRefuse'] as const) {
      if (mw[key] !== undefined && typeof mw[key] !== 'function') {
        fail(`defineCommands wrap.${key} must be a function.`);
      }
    }
    captured.push(
      Object.freeze({
        ...(mw.beforeLookup ? { beforeLookup: mw.beforeLookup } : {}),
        ...(mw.aroundHandle ? { aroundHandle: mw.aroundHandle } : {}),
        ...(mw.onRefuse ? { onRefuse: mw.onRefuse } : {}),
      }),
    );
  }
  return Object.freeze(captured);
}

/**
 * A command's name is its key here — how the App names it — and nothing
 * else. Keep this registry on the server, never in an App manifest or
 * browser bundle.
 */
export function defineCommands<const Commands extends Record<string, AnyBusinessCommand>>(
  commands: Commands,
  options?: DefineCommandsOptions,
): Readonly<Commands> {
  const value = plainRecord(commands, 'Command registry');
  const entries = Object.entries(value);
  const middlewares =
    options === undefined ? [] : normalizeMiddlewares(plainRecord(options, 'defineCommands options').wrap as DefineCommandsOptions['wrap']);
  const result: Record<string, AnyBusinessCommand> = Object.create(null);
  for (const [id, definition] of entries) {
    if (!commandIdentifier.test(id)) fail('Command IDs must start with a letter and contain only letters, digits, underscores or hyphens.');
    if (!definition || typeof definition !== 'object') {
      fail(`Command "${id}" must be created with defineCommand.`);
    }
    const candidate = definition as object;
    if (!registered.has(candidate)) {
      if (!types.isProxy(candidate) && (DECLARED_READS in candidate || COMMAND_ORIGIN in candidate)) {
        adoptCommand(candidate as unknown as AnyBusinessCommand, id);
      } else {
        fail(`Command "${id}" must be created with defineCommand.`);
      }
    }
    const command = candidate as AnyBusinessCommand;
    if (middlewares.length === 0) {
      result[id] = command;
      continue;
    }
    const copy = recommand(id, command, {});
    const existing = commandMiddlewares.get(command);
    const info: CommandMiddlewareInfo = Object.freeze({
      id,
      target: command.target,
      source: command.source,
      meta: command.meta ?? EMPTY_META,
      ...(command.public ? { public: true as const } : {}),
    });
    commandMiddlewares.set(
      copy,
      Object.freeze({
        info,
        middlewares: existing ? Object.freeze([...middlewares, ...existing.middlewares]) : middlewares,
      }),
    );
    result[id] = copy;
  }
  return Object.freeze(result) as Readonly<Commands>;
}

/**
 * Internal: the registry with each command at its contract's version, as
 * authority.lock records it (1 for a command the lock does not name). The
 * copies are registered as the originals were, with the same captured rules,
 * events and effects; a registry already at those versions comes back as it is.
 */
export function withCommandVersions(
  registry: BusinessCommandRegistry,
  versions: (id: string) => number | undefined,
): BusinessCommandRegistry {
  const entries = Object.entries(registry);
  if (entries.every(([id, command]) => command.version === (versions(id) ?? 1))) return registry;
  const result: Record<string, AnyBusinessCommand> = Object.create(null);
  for (const [id, command] of entries) {
    const version = versions(id) ?? 1;
    if (command.version === version) {
      result[id] = command;
      continue;
    }
    result[id] = recommand(id, command, { version });
  }
  return Object.freeze(result);
}

/* A registered command again, with these changes: registered as the original was, with its captured rules, events,
   effects and restatements carried over. */
function recommand(
  id: string,
  command: AnyBusinessCommand,
  changes: { version?: number; fields?: readonly AppCommandField[] },
): AnyBusinessCommand {
  if (!registered.has(command)) {
    if (!types.isProxy(command) && (DECLARED_READS in command || COMMAND_ORIGIN in command)) adoptCommand(command, id);
    else fail(`Command "${id}" must be created with defineCommand.`);
  }
  const copy = { ...command, ...(changes.version === undefined ? {} : { version: changes.version }) };
  Object.defineProperty(copy, 'fields', { value: changes.fields ?? command.fields, enumerable: false });
  Object.defineProperty(copy, COMMAND_ORIGIN, { value: THIS_COMMAND_MODULE, enumerable: false });
  Object.freeze(copy);
  registered.add(copy);
  for (const map of [commandEvents, commandSlots, commandEffects, commandRules, restatements, commandMiddlewares] as WeakMap<
    object,
    unknown
  >[]) {
    if (map.has(command)) map.set(copy, map.get(command));
  }
  return copy as AnyBusinessCommand;
}

/* Whether a `msg()` stands anywhere in a command's input: a label, a help, an option's words or icon. */
const holdsMessageRef = (value: unknown): boolean =>
  isMessageRef(value) || (value !== null && typeof value === 'object' && Object.values(value).some(holdsMessageRef));

/**
 * Internal: the registry with each input's `msg()` said in the App's own words, by `say` (the loader's
 * localizeDefinition over the source catalog, apps.ts). The handler's checks, the App API's description of an input
 * and MCP read these; a reader's form is drawn from the catalog, built from the registry before this and said in the
 * reader's language. A command whose input holds no `msg()` comes back as it is.
 */
export function withCommandWords(
  registry: BusinessCommandRegistry,
  say: (fields: readonly AppCommandField[], where: string) => readonly AppCommandField[],
): BusinessCommandRegistry {
  const entries = Object.entries(registry);
  if (!entries.some(([, command]) => holdsMessageRef(command.fields))) return registry;
  const result: Record<string, AnyBusinessCommand> = Object.create(null);
  for (const [id, command] of entries) {
    if (!holdsMessageRef(command.fields)) {
      result[id] = command;
      continue;
    }
    const where = `command "${id}" input`;
    const fields = say(command.fields, where);
    const problem = saidIconProblem(fields, where);
    if (problem) fail(problem);
    result[id] = recommand(id, command, { fields: freezeDeep(fields) });
  }
  return Object.freeze(result);
}
