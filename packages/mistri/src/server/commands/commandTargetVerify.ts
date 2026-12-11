/**
 * Target loading, precondition verification (frozen, revision/lazyRevision,
 * `when`, timer, machine verb `from`), and transactional conditional/reference
 * input checks for business command execution.
 */
import type { WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import { recordRefusalCause } from '@mistriwork/engine/server/evidence.js';
import type { QueryPerson } from '@mistriwork/engine/shared/query.js';
import type { BusinessCommandBinding } from './businessCommandAccess.js';
import { DraftRefusal, judgeDraft, type BusinessCommandRegistry } from './businessCommands.js';
import { canonicalKey, keyFilter, normalizeRow, type CommandCatalog, type UntypedRow } from './commandDb.js';
import { auditCommandRead, type CommandReadAudit } from '../readAudit.js';
import { compileWhen, failingCondition, recordPartHolds, type DerivedFailure, whenHolds, whenPerson } from './commandWhen.js';
import { whenRefusalSentence } from './commandSaying.js';
import { bindRecord, readsRecord, readsTarget, withheldAnswer, withheldOptions, type BoundCondition } from '../../shared/commandDraft.js';
import { mayReadTargetColumn } from './commandActorColumns.js';
import { rowRevision } from './commandRevision.js';
import { definedAnswerBreak, referenceQueryBreak, sourcedChoiceBreak } from './commandDefined.js';
import { memberBreak } from './commandMembers.js';
import { commandKeyText, type CommandKey } from './commandPayload.js';
import { BusinessCommandExecutionError } from './commandErrors.js';
import { rowFrozen } from './commandFrozen.js';
import type { CommandTrack } from './commandTrack.js';
import type { ExecutionOptions } from './businessCommandExecutionTypes.js';

type AuthorizedCommand = ReturnType<BusinessCommandBinding['authorize']>;
type RegisteredCommand = BusinessCommandRegistry[string];

interface TargetVerifyInput {
  readonly commandId: string;
  readonly command: RegisteredCommand;
  readonly authorized: AuthorizedCommand;
  readonly catalog: CommandCatalog;
  readonly table: CommandCatalog[string];
  readonly keys: readonly CommandKey[];
  readonly expectedVersions: readonly number[];
  readonly creating: boolean;
  readonly track: CommandTrack | undefined;
  readonly lazyRevision: boolean;
  readonly lookupAudited: ReadonlySet<string>;
  readonly lookupHeld: boolean;
  readonly timer: ExecutionOptions['timer'];
  readonly tx: WriteTransaction;
  readonly records: WriteTransaction;
  readonly heldAudit: CommandReadAudit | undefined;
  readonly now: () => Date;
  readonly checkCancelled: () => void;
  readonly rememberSnapshotRow: (tableId: string, row: Record<string, unknown>) => void;
  readonly markOwed: (keyText: string) => void;
}

/**
 * Load every target row inside the command transaction, checking existence,
 * frozen state, optimistic revision (or deferring under `appendOnly`),
 * read-audit recording, `when` eligibility, timer state, and machine verb `from`.
 */
export async function loadAndVerifyCommandTargets(ctx: TargetVerifyInput): Promise<{ targets: UntypedRow[]; me: QueryPerson | undefined }> {
  const {
    commandId,
    command,
    authorized,
    catalog,
    table,
    keys,
    expectedVersions,
    creating,
    track,
    lazyRevision,
    lookupAudited,
    lookupHeld,
    timer,
    tx,
    records,
    heldAudit,
    now,
    checkCancelled,
    rememberSnapshotRow,
    markOwed,
  } = ctx;

  /* The target is the one read of the executor's own that the read audit hears: the person acted on that
   record, so it is a line under this command whether or not a lookup or the handler reads it too. */
  const auditedTarget = authorized.audited?.tables.get(command.target);
  const targets: UntypedRow[] = [];
  /* `me` in the command's `when` and its inputs' is this actor (commandWhen.ts whenPerson), read once; it
   carries the tenant's profile, which an input's record part may compare with. */
  const person =
    command.targets !== 'none' && !creating
      ? await whenPerson(tx, authorized.actor, authorized.people, [
          command.when,
          authorized.machine?.frozenWhen?.get(command.target)?.text,
          ...command.fields.map((field) => (field.type === 'group' ? undefined : field.when)),
        ])
      : undefined;
  const me: QueryPerson | undefined = authorized.tenant
    ? { ...(person ?? { email: authorized.actor.email ?? null }), tenant: authorized.tenant }
    : person;

  if (command.targets !== 'none' && !creating) {
    for (const [index, key] of keys.entries()) {
      checkCancelled();
      const refused = (code: 'not_found' | 'stale_record' | 'ineligible_state') =>
        new BusinessCommandExecutionError(code, 'not_applied', undefined, key);
      const exact = canonicalKey(table, key);
      if (!exact) throw refused('not_found');
      /* The row as `when` admits it, in one read: the common case, an
       eligible target, is then one statement where it was a read and
       a count. Only a row it does not admit is read again by its key
       alone, to say which refusal it is — not found, moved, or not in
       the state `when` requires — in that order, as before. A `when`
       that reads a rollup or a computed column is judged once the row
       is read (commandWhen.ts), in this transaction all the same. */
      const when = command.when === undefined ? undefined : compileWhen(table, command.when, now(), me);
      const derives = Boolean(when?.derived.size);
      const [named] = keyFilter(exact).groups;
      let found =
        when && !when.none && !derives
          ? await tx.query({
              table: command.target,
              ...(authorized.versionField === undefined ? { binary: true as const } : {}),
              limit: 2,
              offset: 0,
              filter: { groups: when.filter.groups.length ? when.filter.groups.map((group) => [...named, ...group]) : [named] },
            })
          : undefined;
      let eligible = found?.rows.length === 1;
      if (!eligible)
        found = await tx.query({
          table: command.target,
          ...(authorized.versionField === undefined ? { binary: true as const } : {}),
          filter: keyFilter(exact),
          limit: 2,
          offset: 0,
        });
      if (!found!.rows.length) {
        // Hidden or absent: a hidden one is refused as the row scope refuses it.
        if (track !== undefined) await authorized.assertTarget?.(records, key);
        throw refused('not_found');
      }
      if (found!.rows.length !== 1) {
        throw recordRefusalCause(
          new BusinessCommandExecutionError('invalid_result'),
          `Command "${commandId}"'s target key matched ` +
            `${found!.rows.length} rows of ${command.target}; a target names exactly one row.`,
        );
      }
      /* A frozen row (`frozen`, appModel.ts) takes no command at all, one that only reads it included: judged
       of the row as stored, before the command's own `when`, so the refusal says what the record is. */
      const frozenRule = authorized.machine?.frozenWhen?.get(command.target);
      if (
        frozenRule &&
        (await rowFrozen(tx, authorized.catalog, command.target, exact, frozenRule, now(), me, normalizeRow(table, found!.rows[0])))
      )
        throw new BusinessCommandExecutionError('frozen', 'not_applied', undefined, key, frozenRule.said);
      /* The revision the request holds is the row's as read now: its
       version column, or the digest of the row (commandRevision.ts),
       taken before the row is normalized, as prepare takes it. A job
       names none: it acts on the row as it is. */
      let movedSince = false;
      if (authorized.actor.kind !== 'service' && authorized.actor.kind !== 'public') {
        const revision = rowRevision(found!.rows[0], authorized.versionField);
        if (revision === undefined) {
          throw recordRefusalCause(
            new BusinessCommandExecutionError('invalid_result'),
            `Command "${commandId}" could not take the revision of its ` +
              `${command.target} row${authorized.versionField === undefined ? '' : ` from its version column "${authorized.versionField}"`}.`,
          );
        }
        /* A command is refused here, before the handler, if the record moved since the request read it. One that
         declares `appendOnly` is adding child rows — a note, a comment, an attachment — and has nothing of the
         target's to overwrite; under churn on the record every retry was refused for a change it never touched.
         It is refused at its first write to the target instead (`guardTarget`), so a stale one that does write a
         target field still is. A verb of a machine, and a command whose form was prefilled from the record,
         depend on the record as the person saw it and keep the check up front. */
        if (!lazyRevision) {
          if (revision !== expectedVersions[index]) throw refused('stale_record');
        } else {
          movedSince = revision !== expectedVersions[index];
          if (movedSince) markOwed(commandKeyText(exact));
        }
      }
      const row = normalizeRow(table, found!.rows[0]) as UntypedRow;
      rememberSnapshotRow(command.target, found!.rows[0]);
      if (auditedTarget && !lookupAudited.has(commandKeyText(exact)))
        await auditCommandRead(heldAudit, commandId, {
          ...auditedTarget,
          keys: table.key,
          groups: keyFilter(exact).groups,
          rows: [row],
        });
      let derivedFailure: DerivedFailure | undefined;
      if (when !== undefined && derives)
        [eligible] = await whenHolds(tx, catalog, command.target, when, [row], now(), (_row, failure) => (derivedFailure = failure));
      /* A timer's run is its stay's: still in the state it waited in, at the instant it was swept for, and,
       for a resource's `at` (appAt.ts), still matching its when — judged in this transaction. */
      if (timer) {
        if ((timer.column !== undefined && String(row[timer.column]) !== timer.state) || String(row[timer.since]) !== timer.enteredAt)
          throw refused('ineligible_state');
        if (timer.when !== undefined) {
          const holds = compileWhen(table, timer.when, now());
          const still = holds.none
            ? 0
            : (
                await tx.query({
                  table: command.target,
                  limit: 2,
                  offset: 0,
                  filter: {
                    groups: holds.filter.groups.length ? holds.filter.groups.map((group) => [...named, ...group]) : [named],
                  },
                })
              ).rows.length;
          if (still !== 1) throw refused('ineligible_state');
        }
      }
      /* A record that moved and no longer qualifies is stale first, as the up-front check always said. */
      if (movedSince && when !== undefined && !eligible) throw refused('stale_record');
      if (when !== undefined && !eligible) {
        /* Say which part of the `when` the record fails, in the App's words for the column and only to a person
         who reads it; the generic sentence stays where it cannot be said. */
        const stored = failingCondition(table, when, row);
        /* A computed column is no column of the table: it may be said when everything it is computed from is
         the person's to read, and its value is the one the `when` was judged by. */
        const computed = derivedFailure && table.derived?.computed[derivedFailure.condition.column];
        const reads = typeof computed === 'object' ? computed.reads : undefined;
        const why = whenRefusalSentence(
          catalog[command.target].saying,
          stored ?? derivedFailure?.condition,
          row,
          (column) =>
            !stored && reads
              ? reads.every((read) => Object.hasOwn(table.kinds, read) && mayReadTargetColumn(authorized.actor, read))
              : mayReadTargetColumn(authorized.actor, column),
          stored ? undefined : derivedFailure,
        );
        throw why === undefined
          ? refused('ineligible_state')
          : new BusinessCommandExecutionError('ineligible_state', 'not_applied', undefined, key, why);
      }
      /* A verb of the target's machine runs only from a state that lists it: the graph is its precondition. */
      const graph = authorized.machine?.verb && authorized.machine.tables.get(command.target);
      if (graph && !authorized.machine!.verb!.from.has(String(row[graph.column]))) {
        const allowed = [...authorized.machine!.verb!.from];
        const cond =
          allowed.length === 1
            ? ({ column: graph.column, op: '=', value: allowed[0] } as const)
            : ({ column: graph.column, op: 'in', value: allowed } as const);
        const why = whenRefusalSentence(catalog[command.target].saying, cond, row, (col) => mayReadTargetColumn(authorized.actor, col));
        throw recordRefusalCause(
          why === undefined
            ? refused('ineligible_state')
            : new BusinessCommandExecutionError('ineligible_state', 'not_applied', undefined, key, why),
          `Command "${commandId}" is a verb of the machine of "${command.target}" ` +
            `from ${allowed.map((state) => `"${state}"`).join(', ')}, and the record is "${String(row[graph.column])}".`,
        );
      }
      targets.push(row);
    }
    if (lookupHeld) throw new BusinessCommandExecutionError('stale_record', 'not_applied', undefined, keys[0]);
  }
  return { targets, me };
}

interface ConditionalInputCheck {
  readonly command: RegisteredCommand;
  readonly authorized: AuthorizedCommand;
  readonly catalog: CommandCatalog;
  readonly targets: readonly UntypedRow[];
  readonly input: unknown;
  readonly me: QueryPerson | undefined;
  readonly tx: WriteTransaction;
  readonly now: () => Date;
  readonly checkCancelled: () => void;
}

/**
 * Re-verify conditional fields (`when` over target/tenant), withheld choices,
 * row-defined questions, sourced choices, tenant members, and reference queries
 * against live transactional state before running the handler.
 */
export async function verifyCommandConditionalInputs(ctx: ConditionalInputCheck): Promise<{ path: string; reason: string } | undefined> {
  const { command, authorized, catalog, targets, input, me, tx, now, checkCancelled } = ctx;
  /* An input asked only where its `when` holds, where that `when` reads the record or the tenant: each
   `record.<path>` part judged of the record in this transaction (following its references as the actor
   reads them), each `tenant.<column>` of the profile the request read, and the rest over the draft — the
   form's truths are judged again here, whatever it was told. A value for one the draft hides is refused,
   as is a required one left empty where it is shown; each names its field, as the form's own checks do. */
  const conditional = command.fields.filter(
    (field) =>
      field.type !== 'group' &&
      field.type !== 'lines' &&
      field.when !== undefined &&
      readsRecord(field.when) &&
      (targets.length === 1 || !readsTarget(field.when)),
  );
  if (conditional.length) {
    const bound: Record<string, BoundCondition> = {};
    for (const field of conditional) {
      bound[field.name] = await bindRecord(
        (field as { when: string }).when,
        `input "${field.name}"`,
        (comparison) =>
          targets.length === 1 ? recordPartHolds(tx, catalog, command.target, comparison, targets[0], now(), me) : Promise.resolve(false),
        now(),
        command.fields,
        authorized.tenant ?? {},
      );
    }
    try {
      judgeDraft(command, (input ?? {}) as Record<string, unknown>, bound, now());
    } catch (error) {
      if (error instanceof DraftRefusal)
        throw new BusinessCommandExecutionError('invalid_input', 'not_applied', error.path, undefined, error.said);
      throw error;
    }
    checkCancelled();
  }
  /* An option the tenant's profile does not offer (its `when`), refused as no choice whatever the form drew. */
  const withheldChoice = withheldAnswer(withheldOptions(command.fields, authorized.tenant ?? {}), (input ?? {}) as Record<string, unknown>);
  if (withheldChoice)
    throw new BusinessCommandExecutionError('invalid_input', 'not_applied', withheldChoice.path, undefined, withheldChoice.reason);
  /* Answers to questions defined in rows, judged against the rows as they stand in this
   transaction and in the reader's tenant, whatever the form drew. */
  const unanswered = await definedAnswerBreak(tx, catalog, command, input, targets.length === 1 ? targets[0] : undefined);
  if (unanswered) throw new BusinessCommandExecutionError('invalid_input', 'not_applied', unanswered.path, undefined, unanswered.reason);
  /* A pick from a table's rows names a row this reader reads here and now, and a member is one of this tenant's. */
  const unsourced = (await sourcedChoiceBreak(tx, command, input)) ?? (await memberBreak(command, input, authorized.members));
  if (unsourced) throw new BusinessCommandExecutionError('invalid_input', 'not_applied', unsourced.path, undefined, unsourced.reason);
  const refBroken = await referenceQueryBreak(tx, catalog, command, input, {
    targets,
    now: now(),
    me,
    actor: authorized.actor,
    people: authorized.people,
  });
  checkCancelled();
  return refBroken;
}
