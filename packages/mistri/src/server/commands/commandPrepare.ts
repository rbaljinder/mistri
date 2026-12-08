/**
 * One record's prepare: the revision (commandRevision.ts) a form will submit as `expectedVersion`
 * and, when the command declares `initial`, the form's starting values —
 * read in the same transaction as that revision, so what the form opens
 * with is that revision's, and a change after it is refused on submit as a
 * stale record, as always. `initial` reads through the transaction the
 * caller authorized for this command: its footprint, under the same grant
 * and row ceilings as execution, and only reads. Nothing is written and no
 * receipt is kept.
 */
import { bindRecord, boundText, withheldOptions } from '../../shared/commandDraft.js';
import { appTime } from '@mistriwork/engine/server/http/clock.js';
import type { WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import { readCommandInput } from '../../shared/commandInput.js';
import { BULK_LIMIT, boundRecordQuery, type AppCommandField } from '../../shared/command.js';
import { BusinessCommandExecutionError } from './businessCommandExecution.js';
import {
  callerRead,
  registeredInitial,
  registeredAvailability,
  type AnyBusinessCommand,
  type BusinessCommandActor,
} from './businessCommands.js';
import { evaluateCommandAvailability } from './commandAvailability.js';
import { mayReadColumn, visibleTargetRow } from './commandActorColumns.js';
import { canonicalKey, createCommandDb, keyFilter, normalizeRow, type CommandCatalog, type UntypedRow } from './commandDb.js';
import { compileWhen, recordPartHolds, recordPathEnd, recordPathValue, whenHolds, whenPerson, type CommandPeople } from './commandWhen.js';
import { canonicalCommandJson, commandKeyText, type CommandKey } from './commandPayload.js';
import type { PreparedCommandTarget } from './commandTargets.js';
import { revisionColumns, rowRevision, versionColumn } from './commandRevision.js';
import { commandFlagEnabled, commandFlagsReader, type CommandFlags } from './commandFlags.js';
import { definedInputs, readCommandDefinitions } from './commandDefined.js';
import { askedWhen, optionWhens, preparedStarts, preparesInitial, recordPickers } from './commandPrepareNeeds.js';
import type { DefinedField } from '@mistriwork/engine/shared/definedFields.js';
import type { TenantValue } from '@mistriwork/engine/shared/queryOperands.js';
import { withWriteAhead } from '@mistriwork/engine/adapters/writeAhead.js';

export interface PreparedCommand {
  expectedVersion: number;
  /** Input-shaped starting values, checked against the declaration. Present when the command declares `initial`. */
  initial?: Record<string, unknown>;
  /** A reference input's picker query with the record's values bound, by declared path (`lines.line`); null offers nothing. */
  choices?: Record<string, string | null>;
  /** The inputs this record is not asked (their `when` does not hold of it): the form leaves them out. */
  withheld?: string[];
  /** The inputs whose `when` reads both this record and the draft: the draft's part, the record's judged here
      (commandDraft.ts boundText), which the form judges as it is typed. */
  when?: Record<string, string>;
  /** The options of a choice input that the tenant's profile does not offer (their `when` does not hold of it), by
      input name: the form leaves them out. Absent when none is withheld. */
  withheldOptions?: Record<string, (string | number)[]>;
  /** Each `field.defined` input's questions, by input name, as the rows say them now: the form draws one field each. */
  defined?: Record<string, DefinedField[]>;
}

/** Add business eligibility to an already visibility/state-filtered bulk
 * prepare. One target read and one hook invocation, not one staff query per row. */
export async function readPreparedTargetAvailability(
  reader: Pick<WriteTransaction, 'query' | 'count' | 'aggregate'>,
  options: {
    command: AnyBusinessCommand;
    commandId: string;
    actor: BusinessCommandActor;
    targets: readonly PreparedCommandTarget[];
    catalog: CommandCatalog;
    /** Where the command reads the people table: `me` in a `when` is the actor's row there (whenPerson). */
    people?: CommandPeople;
    /** The tenant's shared profile columns, for `tenant.<column>` in `when`. */
    tenant?: Readonly<Record<string, import('@mistriwork/engine/shared/queryOperands.js').TenantValue>>;
    signal?: AbortSignal;
    requestId?: string;
    now?: () => Date;
    flags?: CommandFlags;
    assertTarget?: (key: CommandKey) => Promise<void>;
  },
): Promise<PreparedCommandTarget[]> {
  const { command, catalog } = options;
  const flags = commandFlagsReader(options.flags);
  if (options.targets.length > BULK_LIMIT) throw new BusinessCommandExecutionError('invalid_input');
  if (options.signal?.aborted) throw new BusinessCommandExecutionError('cancelled');
  if (!commandFlagEnabled(command, flags)) return options.targets.map((target) => ({ ...target, eligible: false }));
  if (!registeredAvailability(command)) return [...options.targets];
  const signal = options.signal ?? new AbortController().signal,
    now = options.now ?? (() => appTime());
  const checkCancelled = () => {
    if (signal.aborted) throw new BusinessCommandExecutionError('cancelled');
  };
  checkCancelled();
  const selected = options.targets.filter((target) => target.eligible);
  if (!selected.length) return options.targets.map((target) => ({ ...target, eligible: false }));
  const table = catalog[command.target];
  if (!table || command.targets === 'none') throw new BusinessCommandExecutionError('invalid_result');
  const versionField = versionColumn(table.meta.columns);
  const keys = selected.map((target) => canonicalKey(table, target.key));
  if (keys.some((key) => !key)) throw new BusinessCommandExecutionError('invalid_input');
  let groups = keys.map((key) => keyFilter(key!).groups[0]);
  // A `when` over a rollup or a computed column is judged of each row once read (commandWhen.ts).
  const person = await whenPerson(reader, options.actor, options.people, [command.when]);
  const me = options.tenant ? { ...(person ?? { email: options.actor.email ?? null }), tenant: options.tenant } : person;
  const when = command.when === undefined ? undefined : compileWhen(table, command.when, now(), me);
  if (when?.none) return options.targets.map((target) => ({ ...target, eligible: false }));
  if (when && !when.derived.size && when.filter.groups.length)
    groups = groups.flatMap((group) => when.filter.groups.map((condition) => [...group, ...condition]));
  for (const key of keys) {
    await options.assertTarget?.(key!);
    checkCancelled();
  }
  const found = await reader.query({
    table: command.target,
    ...(versionField === undefined ? { binary: true as const } : {}),
    filter: { groups },
    offset: 0,
    limit: selected.length + 1,
  });
  checkCancelled();
  const rows = new Map<string, UntypedRow>();
  const expected = new Map(selected.map((target) => [commandKeyText(target.key), target.expectedVersion]));
  for (const row of found.rows) {
    const key = canonicalKey(table, row);
    if (!key) throw new BusinessCommandExecutionError('invalid_result');
    const text = commandKeyText(key);
    if (!expected.has(text) || rows.has(text)) throw new BusinessCommandExecutionError('invalid_result');
    if (rowRevision(row, versionField) === expected.get(text)) rows.set(text, normalizeRow(table, row) as UntypedRow);
  }
  if (when?.derived.size) {
    const held = await whenHolds(reader, catalog, command.target, when, [...rows.values()], now());
    [...rows.keys()].forEach((text, at) => held[at] || rows.delete(text));
    checkCancelled();
  }
  const entries = [...rows];
  const available = await evaluateCommandAvailability({
    command,
    commandId: options.commandId,
    actor: options.actor,
    records: entries.map(([, row]) => row),
    catalog,
    reader,
    signal,
    now,
    requestId: options.requestId ?? 'prepare',
    flags,
  });
  const decisions = new Map(entries.map(([key], index) => [key, available[index]]));
  return options.targets.map((target) => ({ ...target, eligible: target.eligible && decisions.get(commandKeyText(target.key)) === true }));
}

/**
 * Run a preparation's transaction with the record it reads told ahead (writeAhead.ts): the row leaves behind the BEGIN
 * and answers the target check and the revision read from it, so preparing a command on PostgreSQL is the BEGIN's
 * flight and the COMMIT's. Read only: no lock is sent with it, as preparation never took one.
 */
export function withPreparedAhead<T>(command: AnyBusinessCommand, catalog: CommandCatalog | undefined, key: CommandKey, work: () => T): T {
  // The table as the transaction names it (the catalog's id), not the command's local name for it.
  const table = catalog?.[command.target]?.meta.id;
  if (command.targets === 'none' || !table) return work();
  return withWriteAhead({ targets: [{ table, key }], writes: false, readOnly: true }, work);
}

/* `initial` reads as its caller does, and only reads: a table the command may only add to for this actor is not in
   its db at all, as a handler's read of it is refused. */
function preparedRead(command: AnyBusinessCommand, insertOnly: ReadonlyMap<string, string> | undefined): readonly string[] {
  return insertOnly?.size ? callerRead(command).filter((table) => !insertOnly.has(table)) : callerRead(command);
}

export async function readPreparedRecord(
  records: WriteTransaction,
  options: {
    command: AnyBusinessCommand;
    commandId: string;
    actor: BusinessCommandActor;
    key: CommandKey;
    catalog: CommandCatalog;
    /** Where the command reads the people table: `me` in a `when` is the actor's row there (whenPerson). */
    people?: CommandPeople;
    signal?: AbortSignal;
    requestId?: string;
    now?: () => Date;
    flags?: CommandFlags;
    /** After the revision is read and before `initial`: a caller's target check. The revision
     *  is read first, so a record outside the caller's rows is not found, as without `initial`. */
    beforeInitial?: () => Promise<void>;
    /** The tenant's shared profile columns (`auth.tenancy.shared`), where a tenant member prepares: what
     *  `tenant.<column>` reads in an input's `when` and `default: { tenant }`. */
    tenant?: Readonly<Record<string, TenantValue>>;
    /** The tables it writes that the actor may only add to (businessCommandAuthorization.ts insertOnly). */
    insertOnly?: ReadonlyMap<string, string>;
    /** The App's `ui.currency`, forwarded to `readCommandInput` for minor-unit money fields without their own currency. */
    currency?: string;
  },
): Promise<PreparedCommand> {
  const { command, key, catalog } = options;
  const flags = commandFlagsReader(options.flags);
  const signal = options.signal ?? new AbortController().signal;
  const now = options.now ?? (() => appTime());
  const checkCancelled = () => {
    if (signal.aborted) throw new BusinessCommandExecutionError('cancelled');
  };
  if (command.targets === 'none') return readPreparedStart(records, { ...options, flags, signal, now });
  const versionField = versionColumn(catalog[command.target]?.meta.columns);
  const columns = revisionColumns(versionField);
  const found = await records.query({
    table: command.target,
    ...(columns ? { columns } : { binary: true as const }),
    limit: 2,
    offset: 0,
    filter: { groups: [Object.entries(key).map(([column, value]) => ({ column, op: '=' as const, value }))] },
  });
  checkCancelled();
  if (!found.rows.length) throw new BusinessCommandExecutionError('not_found');
  const expectedVersion = found.rows.length === 1 ? rowRevision(found.rows[0], versionField) : undefined;
  if (expectedVersion === undefined) throw new BusinessCommandExecutionError('invalid_result');
  const initial = registeredInitial(command);
  if (!preparesInitial(command)) return { expectedVersion };
  await options.beforeInitial?.();
  checkCancelled();
  if (!commandFlagEnabled(command, flags)) throw new BusinessCommandExecutionError('forbidden');
  const pickers = recordPickers(command);
  const starts = preparedStarts(command);
  const conditional = askedWhen(command);
  const questions = definedInputs(command).length > 0;
  const offered = optionWhens(command);
  if (
    !initial &&
    !registeredAvailability(command) &&
    !pickers.length &&
    !starts.length &&
    !conditional.length &&
    !questions &&
    !offered.length
  )
    return { expectedVersion };
  // Reads only: the handler's writes are not the prefill's to make.
  const tx = Object.freeze<Pick<WriteTransaction, 'query' | 'count' | 'aggregate' | 'cte'>>({
    query: (request) => records.query(request),
    count: (table, filter) => records.count(table, filter),
    ...(records.aggregate ? { aggregate: (request) => records.aggregate!(request) } : {}),
    ...(records.cte ? { cte: (request) => records.cte!(request) } : {}),
  });
  const table = catalog[command.target];
  const exact = table && canonicalKey(table, key);
  if (!exact) throw new BusinessCommandExecutionError('not_found');
  const rows = await tx.query({
    table: command.target,
    ...(versionField === undefined ? { binary: true as const } : {}),
    filter: keyFilter(exact),
    limit: 2,
    offset: 0,
  });
  checkCancelled();
  if (rows.rows.length !== 1 || rowRevision(rows.rows[0], versionField) !== expectedVersion)
    throw new BusinessCommandExecutionError('invalid_result');
  const record = normalizeRow(table, rows.rows[0]) as UntypedRow;
  /* `me` in the command's `when` and its inputs' is this actor (commandWhen.ts whenPerson), read once; it carries
     the tenant's profile, which a record's part may compare with (`record.rate = tenant.default_rate`). */
  const person = await whenPerson(tx, options.actor, options.people, [
    command.when,
    ...conditional.map((field) => (field.type === 'group' ? undefined : field.when)),
  ]);
  const me = options.tenant ? { ...(person ?? { email: options.actor.email ?? null }), tenant: options.tenant } : person;
  if (registeredAvailability(command) && command.when !== undefined) {
    const when = compileWhen(table, command.when, now(), me);
    const [named] = keyFilter(exact).groups;
    const groups = when.filter.groups.length ? when.filter.groups.map((group) => [...named, ...group]) : [named];
    const holds = when.derived.size
      ? (await whenHolds(tx, catalog, command.target, when, [record], now()))[0]
      : !when.none && (await tx.count(command.target, { groups })) > 0;
    if (!holds) throw new BusinessCommandExecutionError('ineligible_state');
    checkCancelled();
  }
  const available = await evaluateCommandAvailability({
    command,
    commandId: options.commandId,
    actor: options.actor,
    records: [record],
    catalog,
    reader: tx,
    signal,
    now,
    requestId: options.requestId ?? 'prepare',
    flags,
  });
  if (!available[0]) throw new BusinessCommandExecutionError('forbidden');
  const withheld: string[] = [];
  const said: Record<string, string> = {};
  for (const field of conditional) {
    const bound = await bindRecord(
      field.when,
      `input "${field.name}"`,
      // A part may follow references (`record.customer_id.vip`), each hop read as the actor reads it.
      (comparison) => recordPartHolds(tx, catalog, command.target, comparison, record, now(), me),
      now(),
      command.fields,
      options.tenant,
    );
    const text = boundText(bound);
    if (text === false) withheld.push(field.name);
    else if (text !== true) said[field.name] = text;
  }
  checkCancelled();
  const withheldChoices = withheldOptions(offered, options.tenant ?? {});
  const asked = {
    ...(withheld.length ? { withheld } : {}),
    ...(Object.keys(said).length ? { when: said } : {}),
    ...(Object.keys(withheldChoices).length ? { withheldOptions: withheldChoices } : {}),
    // The questions the record is asked, read as the reader reads them (only a table they read, never one elevated).
    ...(questions ? { defined: await readCommandDefinitions(tx, catalog, command, record) } : {}),
  };
  checkCancelled();
  // Bound to the record as the actor reads it: a column they cannot see narrows to nothing.
  const visible = visibleTargetRow(options.actor, record);
  const choices = pickers.length ? { choices: Object.fromEntries(pickers.map((p) => [p.path, boundRecordQuery(p.query, visible)])) } : {};
  const started = await startingValues(
    starts.filter((field) => !withheld.includes(field.name)),
    options.actor,
    { reader: tx, catalog, target: command.target, record, visible },
    options.tenant,
    options.currency,
  );
  if (!initial) return { expectedVersion, ...choices, ...asked, ...(Object.keys(started).length ? { initial: started } : {}) };
  const value = await initial(
    Object.freeze({
      actor: options.actor,
      requestId: options.requestId ?? 'prepare',
      commandId: options.commandId,
      version: command.version,
      // The record as the actor reads it: a prefill is shown to them, so it reads
      // only what the caller reads, never a table the command elevates.
      source: command.source,
      signal,
      now,
      flags,
      tx,
      record: visible,
      db: createCommandDb({ tx, catalog, read: preparedRead(command, options.insertOnly), write: [], now }),
    }),
  );
  checkCancelled();
  if (value !== null && value !== undefined && (typeof value !== 'object' || Array.isArray(value))) {
    throw new BusinessCommandExecutionError('invalid_result');
  }
  const given: Record<string, unknown> = { ...started, ...(value ?? {}) };
  // A field this record is not asked starts as nothing, whatever `initial` says of it.
  for (const name of withheld) delete given[name];
  return { expectedVersion, initial: servedInitial(command, options.commandId, given, options.currency), ...choices, ...asked };
}

/* Whether each column a path names past the target's own is one the actor reads: the next hop's reference and
   the column it ends on, each on the table it reaches. */
function pathReadable(actor: BusinessCommandActor, catalog: CommandCatalog, target: string, path: string): boolean {
  const segments = path.split('.');
  const { crossed } = recordPathEnd(catalog, target, path);
  return crossed.every((table, index) => mayReadColumn(actor, table, segments[index + 1]));
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));

const isSensitiveField = (field: AppCommandField): boolean => field.type === 'text' && Boolean(field.sensitive);

/* Recursively drop `undefined` object keys and array entries so canonicalCommandJson never fails on optional gaps. */
function stripUndefined(value: unknown, depth = 0): unknown {
  if (depth > 32) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (item !== undefined) out.push(stripUndefined(item, depth + 1));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = stripUndefined(entry, depth + 1);
    }
    return out;
  }
  return value;
}

/* Second-pass sibling `below`/`above` check across kept siblings: drops only the violating field rather than returning
   an invalid pair or discarding an entire group. */
function recheckSiblingBounds(
  fields: readonly AppCommandField[],
  kept: Record<string, unknown>,
  onDrop?: (name: string, reason: string) => void,
): void {
  for (const field of fields) {
    if (
      (field.type !== 'number' &&
        field.type !== 'money' &&
        field.type !== 'date' &&
        field.type !== 'month' &&
        field.type !== 'time' &&
        field.type !== 'datetime') ||
      !Object.hasOwn(kept, field.name)
    )
      continue;
    const compared = (name: string) => (field.type === 'money' ? Number(kept[name]) : (kept[name] as number | string));
    const mine = compared(field.name);
    if (field.below !== undefined && Object.hasOwn(kept, field.below) && !(mine < compared(field.below))) {
      delete kept[field.name];
      onDrop?.(field.name, `must be below "${field.below}"`);
      continue;
    }
    if (field.above !== undefined && Object.hasOwn(kept, field.above) && !(mine > compared(field.above))) {
      delete kept[field.name];
      onDrop?.(field.name, `must be above "${field.above}"`);
    }
  }
}

/* Each starting value on its own: one the field would refuse (a column grown past its max) is left for the
   reader to fill, rather than failing the whole form. A path (`customer_id.default_rate`) starts from the column
   the record's own reference names, its first step a column the actor reads and each hop read under their grants:
   a hop they cannot read starts nothing. A tenant's column starts from its profile, where a member prepares. */
async function startingValues(
  starts: ReadonlyArray<Exclude<AppCommandField, { type: 'group' }>>,
  actor: BusinessCommandActor,
  over:
    | {
        reader: Pick<WriteTransaction, 'query' | 'count'>;
        catalog: CommandCatalog;
        target: string;
        record: Readonly<Record<string, unknown>>;
        visible: Readonly<Record<string, unknown>>;
      }
    | undefined,
  tenant: Readonly<Record<string, TenantValue>> | undefined,
  currency?: string,
): Promise<Record<string, unknown>> {
  const started: Record<string, unknown> = {};
  const readOptions = { partial: true as const, wire: true as const, ...(currency ? { currency } : {}) };
  for (const field of starts) {
    if (isSensitiveField(field)) continue;
    const start = field.default as { record?: string; tenant?: string };
    let value: unknown;
    if (start.tenant !== undefined) value = tenant?.[start.tenant];
    else if (start.record === undefined) value = actor.email;
    else if (!over) value = undefined;
    else if (!start.record.includes('.')) value = over.visible[start.record];
    else if (Object.hasOwn(over.visible, start.record.split('.')[0]) && pathReadable(actor, over.catalog, over.target, start.record))
      value = await recordPathValue(over.reader, over.catalog, over.target, over.record, start.record).catch(() => undefined);
    if (field.type === 'number' && typeof value === 'string' && value.trim() !== '') value = Number(value);
    if (value === null || value === undefined) continue;
    try {
      // Alone, so a bound beside a sibling (`below`) is not judged against a sibling that is not there.
      const { below: _below, above: _above, ...alone } = field as typeof field & { below?: string; above?: string };
      Object.assign(started, readCommandInput([alone as typeof field], { [field.name]: value }, readOptions));
    } catch {
      /* left empty */
    }
  }
  recheckSiblingBounds(starts, started);
  return started;
}

function validateInitialFields(
  fields: readonly AppCommandField[],
  commandId: string,
  given: Record<string, unknown>,
  currency: string | undefined,
  prefix: string,
): Record<string, unknown> {
  const fieldsByName = new Map(fields.map((field) => [field.name, field]));
  const kept: Record<string, unknown> = {};
  const readOptions = { partial: true as const, wire: true as const, ...(currency ? { currency } : {}) };
  const pathOf = (name: string) => (prefix ? `${prefix}.${name}` : name);
  const warnInvalid = (path: string, reason: string) => {
    console.warn(`[mistri] initial() for command "${commandId}" returned invalid value for field "${path}" (${reason}); dropping it.`);
  };
  for (const [name, raw] of Object.entries(given)) {
    if (raw === undefined) continue;
    const path = pathOf(name);
    const field = fieldsByName.get(name);
    if (!field) {
      console.warn(`[mistri] initial() for command "${commandId}" returned undeclared field "${path}"; dropping it.`);
      continue;
    }
    if (isSensitiveField(field)) {
      console.warn(`[mistri] initial() for command "${commandId}" returned sensitive field "${path}"; dropping it.`);
      continue;
    }
    if ((field.type === 'group' || field.type === 'lines') && raw === null) continue;
    if (field.type === 'group' && !field.repeat) {
      if (!isPlainObject(raw)) {
        warnInvalid(path, 'expected object');
        continue;
      }
      const hadEntries = Object.values(raw).some((entry) => entry !== undefined);
      const sub = validateInitialFields(field.fields, commandId, raw, currency, path);
      if (!hadEntries || Object.keys(sub).length > 0) kept[name] = sub;
      continue;
    }
    if (field.type === 'group' && field.repeat) {
      if (!Array.isArray(raw)) {
        warnInvalid(path, 'expected array');
        continue;
      }
      const present = raw.filter((row) => row !== undefined);
      if (present.length > field.repeat.max) {
        warnInvalid(path, `at most ${field.repeat.max} rows`);
        continue;
      }
      const rows: Record<string, unknown>[] = [];
      for (let i = 0; i < present.length; i++) {
        const row = present[i];
        const rowPath = `${path}[${i}]`;
        if (!isPlainObject(row)) {
          warnInvalid(rowPath, 'expected object');
          continue;
        }
        const hadEntries = Object.values(row).some((entry) => entry !== undefined);
        const sub = validateInitialFields(field.fields, commandId, row, currency, rowPath);
        if (!hadEntries || Object.keys(sub).length > 0) rows.push(sub);
      }
      kept[name] = rows;
      continue;
    }
    if (field.type === 'lines') {
      if (!Array.isArray(raw)) {
        warnInvalid(path, 'expected array');
        continue;
      }
      const present = raw.filter((row) => row !== undefined);
      if (present.length > field.max) {
        warnInvalid(path, `at most ${field.max} rows`);
        continue;
      }
      const rows: Record<string, unknown>[] = [];
      for (let i = 0; i < present.length; i++) {
        const row = present[i];
        const rowPath = `${path}[${i}]`;
        if (!isPlainObject(row)) {
          warnInvalid(rowPath, 'expected object');
          continue;
        }
        const hadEntries = Object.values(row).some((entry) => entry !== undefined);
        const rowKept: Record<string, unknown> = {};
        for (const [col, cellRaw] of Object.entries(row)) {
          if (cellRaw === undefined) continue;
          const cellPath = `${rowPath}.${col}`;
          if (!field.show.includes(col)) {
            console.warn(`[mistri] initial() for command "${commandId}" returned undeclared field "${cellPath}"; dropping it.`);
            continue;
          }
          try {
            const detached = JSON.parse(canonicalCommandJson({ [name]: [{ [col]: stripUndefined(cellRaw) }] })) as unknown;
            const validated = readCommandInput([field], detached, readOptions);
            const first = (validated[name] as Record<string, unknown>[] | undefined)?.[0];
            if (first && Object.hasOwn(first, col)) rowKept[col] = first[col];
          } catch (error) {
            const reason = error instanceof Error && error.message ? error.message : 'value failed field validation';
            warnInvalid(cellPath, reason);
          }
        }
        if (!hadEntries || Object.keys(rowKept).length > 0) rows.push(rowKept);
      }
      kept[name] = rows;
      continue;
    }
    try {
      const detached = JSON.parse(canonicalCommandJson({ [name]: stripUndefined(raw) })) as unknown;
      const { below: _below, above: _above, ...alone } = field as typeof field & { below?: string; above?: string };
      const validated = readCommandInput([alone as typeof field], detached, readOptions);
      Object.assign(kept, validated);
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : 'value failed field validation';
      warnInvalid(path, reason);
    }
  }
  recheckSiblingBounds(fields, kept, (fieldName, reason) => warnInvalid(pathOf(fieldName), reason));
  return kept;
}

/* Each field from initial() validated on its own: invalid or undeclared fields are dropped with a warning so the form
   still opens with valid prefills rather than failing 500 invalid_result. */
function servedInitial(
  command: AnyBusinessCommand,
  commandId: string,
  given: Record<string, unknown>,
  currency?: string,
): Record<string, unknown> {
  if (!given || typeof given !== 'object' || Array.isArray(given)) {
    throw new BusinessCommandExecutionError('invalid_result');
  }
  const kept = validateInitialFields(command.fields, commandId, given, currency, '');
  try {
    return JSON.parse(canonicalCommandJson(kept));
  } catch {
    throw new BusinessCommandExecutionError('invalid_result');
  }
}

/**
 * A signed-in form's prepare (`targets: 'none'`): no record and so
 * no revision (`expectedVersion` 0, what its submission sends), only its
 * starting values: `default: me`, and `initial` read through the same
 * authorized transaction, reads only, with no `record`.
 */
async function readPreparedStart(
  records: WriteTransaction,
  options: {
    command: AnyBusinessCommand;
    commandId: string;
    actor: BusinessCommandActor;
    key: CommandKey;
    catalog: CommandCatalog;
    signal: AbortSignal;
    now: () => Date;
    flags: ReturnType<typeof commandFlagsReader>;
    requestId?: string;
    tenant?: Readonly<Record<string, TenantValue>>;
    insertOnly?: ReadonlyMap<string, string>;
    currency?: string;
  },
): Promise<PreparedCommand> {
  const { command, catalog, signal, now, flags } = options;
  // Its envelope names no record, and a prepare is no way to name one.
  if (Object.keys(options.key).length) throw new BusinessCommandExecutionError('invalid_input', 'not_applied', 'key');
  if (!preparesInitial(command)) return { expectedVersion: 0 };
  if (!commandFlagEnabled(command, flags)) throw new BusinessCommandExecutionError('forbidden');
  const started = await startingValues(preparedStarts(command), options.actor, undefined, options.tenant, options.currency);
  const initial = registeredInitial(command);
  const tx = Object.freeze<Pick<WriteTransaction, 'query' | 'count' | 'aggregate' | 'cte'>>({
    query: (request) => records.query(request),
    count: (table, filter) => records.count(table, filter),
    ...(records.aggregate ? { aggregate: (request) => records.aggregate!(request) } : {}),
    ...(records.cte ? { cte: (request) => records.cte!(request) } : {}),
  });
  /* An input asked by the tenant's profile alone (`when: 'tenant.country = "US"'`): judged here, as no record is,
     so the form is told which it is not asked and what is left of the rest over the draft. */
  const withheld: string[] = [];
  const said: Record<string, string> = {};
  for (const field of askedWhen(command)) {
    const bound = await bindRecord(field.when, `input "${field.name}"`, async () => false, now(), command.fields, options.tenant ?? {});
    const text = boundText(bound);
    if (text === false) withheld.push(field.name);
    else if (text !== true) said[field.name] = text;
  }
  for (const name of withheld) delete started[name];
  // The options the tenant's profile does not offer, judged as the inputs it does not ask are.
  const offered = withheldOptions(optionWhens(command), options.tenant ?? {});
  // Its questions, where it asks some: those that name no record, as no record is named.
  const asked = {
    ...(withheld.length ? { withheld } : {}),
    ...(Object.keys(said).length ? { when: said } : {}),
    ...(Object.keys(offered).length ? { withheldOptions: offered } : {}),
    ...(definedInputs(command).length ? { defined: await readCommandDefinitions(tx, catalog, command) } : {}),
  };
  if (signal.aborted) throw new BusinessCommandExecutionError('cancelled');
  if (!initial) return { expectedVersion: 0, ...(Object.keys(started).length ? { initial: started } : {}), ...asked };
  const value = await initial(
    Object.freeze({
      actor: options.actor,
      requestId: options.requestId ?? 'prepare',
      commandId: options.commandId,
      version: command.version,
      source: command.source,
      signal,
      now,
      flags,
      tx,
      db: createCommandDb({ tx, catalog, read: preparedRead(command, options.insertOnly), write: [], now }),
    }),
  );
  if (signal.aborted) throw new BusinessCommandExecutionError('cancelled');
  if (value !== null && value !== undefined && (typeof value !== 'object' || Array.isArray(value))) {
    throw new BusinessCommandExecutionError('invalid_result');
  }
  const given: Record<string, unknown> = { ...started, ...(value ?? {}) };
  for (const name of withheld) delete given[name];
  return { expectedVersion: 0, initial: servedInitial(command, options.commandId, given, options.currency), ...asked };
}
