/**
 * A record action's command form: the modal that prepares the record — its
 * revision, and the starting values the command serves — draws the
 * command's inputs through CommandFields, and submits once under a request
 * key the operation store keeps, for one record or a queue's selection.
 */
import { commandRequest } from '../commandDelivery.js';
import { ownedBy } from '@mistriwork/kit/client/requestIdentity.js';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppCommandAction } from '../../shared/app.js';
import { interpolateConfirm } from '../../shared/appMachine.js';
import { api, go, rowView, state } from '@mistriwork/kit/client/core.js';
import { commandOperations, type CommandOperation, type CommandOwner } from '../commandState.js';
import { countedLabel, prepareBulkCommand, type PreparedTarget } from '@mistriwork/kit/client/bulkActions.js';
import { commandFieldsDeep, commandKeyText, recordColumnsIn } from '../../shared/commandRuntime.js';
import type { AppCommandField } from '../../shared/command.js';
import { sessionIdentity, subscribeSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import {
  CommandFields,
  filesStillGoing,
  asksDraftLogic,
  blankCommandValues,
  draftLogic,
  askedFields,
  servedWithheldOptions,
  commandInput,
  commandPathLabel,
  commandProblems,
  prefilledCommandValues,
  type CommandQuestions,
  type CommandValues,
} from './CommandFields.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import { ConfirmDialog } from '@mistriwork/kit/client/components/Prompt.js';
import { formFrame } from '@mistriwork/kit/client/components/newRecordModel.js';
import { headingOf } from '@mistriwork/engine/shared/appNoun.js';
import { COMMAND_ROUTES } from '../../shared/commandRoutes.js';
import { say } from '../copy/forms/components/CommandForm.js';
import { liveKeyText, registerEditing, releaseEditNotice, useEditNotice } from '@mistriwork/kit/client/liveState.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { CommandOutcome } from './CommandOutcome.js';
import { fieldWord, outcomeOfOperation } from './outcomeModel.js';
import { dismissLabel, recordNounOf, repeatsTitle, theRecord } from './verbDialog.js';
import { armUnloadGuard } from './formLeaveGuard.js';
import { refreshAfterWrites } from '../commandRefresh.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';

const LiveEditNotice = onDemand(() => import('@mistriwork/kit/client/components/LiveNotices.js'), 'LiveEditNotice', { quiet: true });

/** One record prepared: the revision the form submits, and its starting values when the command serves them. */
/* The pickers that read the record (`record.id` in their query), each waiting (null) until prepare binds it. */
const waitingPickers = (fields: readonly AppCommandField[]): Record<string, null> =>
  Object.fromEntries(
    [...commandFieldsDeep(fields)].flatMap(({ field, path }) =>
      field.type === 'reference' && field.query && recordColumnsIn(field.query).length ? [[path, null]] : [],
    ),
  );

interface PreparedRecord {
  expectedVersion: number;
  initial?: Record<string, unknown>;
  /** Pickers that read the record (`record.id` in their query), bound to it: by declared path, null for none. */
  choices?: Record<string, string | null>;
  /** The inputs this record is not asked: their `when` does not hold of it. */
  withheld?: string[];
  /** What is left of a record-reading `when` to judge over the draft, by input. */
  when?: Record<string, string>;
  /** The options of a choice the tenant's profile does not offer, by input: the form leaves them out. */
  withheldOptions?: Record<string, (string | number)[]>;
  /** The questions defined in rows this record is asked, by input name (`field.defined`). */
  questions?: CommandQuestions;
  /** The count of applied commands when this prepare was asked (commandOperations.appliedOn). */
  seen: number;
}
/* The same count for a group's prepare, whose answer is a Map. */
const groupSeen = new WeakMap<Map<string, PreparedTarget>, number>();

/** The table a command acts on, as live sync's notice names it (its noun, its history). */
const liveTable = (id: string): TableMeta =>
  (state.schema?.tables?.find((table: TableMeta) => table.id === id) as TableMeta | undefined) ??
  ({ id, name: id, columns: [] } as unknown as TableMeta);

/** One record of a group, as the host names it. */
interface CommandTarget {
  key: Record<string, unknown>;
  label: string;
}

/** The envelope the operation store sends, as far as a proposal's approval reads it. */
interface ProposalEnvelope {
  command: string;
  expectedVersion?: number;
  input: Record<string, unknown>;
}

/**
 * A proposal's submit, as the operation store sends it: execute is the approval, with the input only when the person
 * corrected it (the server then marks those fields theirs), and a status read asks under the proposal's id, which is
 * the run's idempotency key (server/commands/proposals.ts approveProposal).
 */
function proposalRequest(
  proposal: { id: string; input: Readonly<Record<string, unknown>> },
  path: string,
  envelope: ProposalEnvelope,
): ['/api/commands/status' | typeof COMMAND_ROUTES.approveProposal, Record<string, unknown>] {
  if (path === '/api/commands/status') return ['/api/commands/status', { ...envelope, idempotencyKey: proposal.id }];
  const edited = Object.keys(envelope.input).some((name) => JSON.stringify(envelope.input[name]) !== JSON.stringify(proposal.input[name]));
  return [
    COMMAND_ROUTES.approveProposal,
    {
      id: proposal.id,
      command: envelope.command,
      expectedVersion: envelope.expectedVersion ?? 0,
      ...(edited ? { input: envelope.input } : {}),
    },
  ];
}

export function CommandForm({
  action,
  owner,
  label,
  onClose,
  onDone,
  isCurrent,
  targets,
  onDeselect,
  onSubmitEach,
  finalFocus,
  noun,
  initial,
  headless,
  onApplied,
  aside,
  proposal,
  verbLabel,
  row,
}: {
  action: AppCommandAction;
  owner: CommandOwner;
  label: string;
  /** Caller-supplied button label overriding the verb's default title and submit label (e.g. `<CommandButton label="Decline">`). */
  verbLabel?: string;
  /** Target row values for `{column}` interpolation in `confirm.title` / `confirm.body`. */
  row?: Readonly<Record<string, unknown>>;
  /** Starting values a custom component handed over (useCommand's `open`), over the blank form and before the command's own. */
  initial?: Readonly<Record<string, unknown>>;
  /** Opened by a component's `open`, which holds this form and resolves it: the record's action bar must not draw its
      own copy over the same operation, and Done there would blank this one. */
  headless?: boolean;
  /** What a group's records are called, so its verb counts them: "Approve 2 timesheets". */
  noun?: { one: string; many: string };
  /** The form closed; a settled operation says how it ended (success or a definite refusal). */
  onClose: (settled?: CommandOperation) => void;
  onDone: () => void;
  /** The command landed: what to ask again. A record's bar asks its record (recordWriteRefresh.ts refreshAfterCommand);
      without it, every read the run's tables could show is asked again (commandRefresh.ts), as a group's or an
      assistant's form does. */
  onApplied?: (wrote?: readonly string[]) => void;
  /** Supplemental host lifetime; retirement never forgets an operation. */
  isCurrent?: () => boolean;
  /** A group owner's records, aligned with `owner.keys`. */
  targets?: CommandTarget[];
  /** Drop these records from the group. The host owns the selection, and the form follows it. */
  onDeselect?: (keys: Array<Record<string, unknown>>) => void;
  /** `bulk: 'each'` over a selection: the form asks once, then hands the validated input to run per record. */
  onSubmitEach?: (input: Record<string, unknown>) => void;
  /** Evidence beside the form: a second column from 900px up, folded under the form below that, and not drawn at all
      when absent. The form's own pipeline is untouched; whoever fills this slot only reads. */
  aside?: ReactNode;
  /** Where the host wants focus when the form closes — its report of the outcome. */
  finalFocus?: RefObject<HTMLElement | null>;
  /** A proposal this form decides (ProposalPanel.tsx): its input is `initial`, the verb approves it — with the input
      the person corrected, when they did — and Dismiss stands where Cancel does. Always the drawer. */
  proposal?: { id: string; input: Readonly<Record<string, unknown>>; onDismiss: () => Promise<unknown> };
}) {
  const each = onSubmitEach !== undefined;
  const many = owner.keys !== undefined;
  // A group is one request for several records: every one commits or none does.
  const group = many && !each;
  const [identity] = useState(sessionIdentity);
  const currentIdentity = useSyncExternalStore(subscribeSessionIdentity, sessionIdentity, sessionIdentity);
  useSyncExternalStore(commandOperations.subscribe, commandOperations.version, commandOperations.version);
  const operation = commandOperations.get(owner);
  const [values, setValues] = useState<CommandValues>(
    () =>
      (operation?.envelope.input as CommandValues | undefined) ??
      (initial ? prefilledCommandValues(action.command.input, initial) : blankCommandValues(action.command.input)),
  );
  /* The fields the person has changed since the form was (re)filled. The
     starting values arrive with `prepare`, which can answer after someone has
     already picked a code or typed a note: they fill every field but these,
     so neither the edits nor the starting values are lost (a box that starts
     checked stayed unchecked because one other field had been typed in). */
  const touched = useRef(new Set<string>());
  const [dirty, setDirty] = useState(false);
  const [problem, setProblem] = useState('');
  /* A refusal that names one of the drawn inputs — `refuse('Only $12.00 is left to refund', { field: 'amount' })` — is said
     beside that input, and the form lets go of the attempt so the answer can be changed and sent again: nothing ran. */
  const [beside, setBeside] = useState<Record<string, string> | undefined>(undefined);
  // Only the browser's own prompt (reload, closed tab): in-App Back and navigation stay free, and the guard drops
  // once the command has been sent (an operation exists) and when the form closes or starts over.
  useEffect(() => (dirty && !operation ? armUnloadGuard() : undefined), [dirty, operation]);
  // The selection the form opened with is what it prepares; deselecting
  // narrows the request without asking the server again.
  const [preparedKeys] = useState(() => owner.keys?.map((key) => ({ ...key })));
  const client = useQueryClient();
  const id = useId();
  const ownerText = JSON.stringify([owner.connection, owner.target, owner.command, owner.commandVersion, owner.key, owner.keys]);
  /* Live sync (liveInvalidate.ts): once something is typed, the records the form acts on are not read over it — their
     fields, its prepared starting values — and a change to one is said in the status line instead. Untouched, the
     form still follows the record. Let go when the form closes, with the notice it raised: the next form starts
     clean, unless the record's own draft is still open over the same record and still owns it. */
  const recordText = owner.keys ? '' : liveKeyText(owner.key);
  const changedElsewhere = useEditNotice(owner.target, recordText);
  useEffect(() => {
    const release = registerEditing(() => {
      if (!touched.current.size || commandOperations.get(owner)) return undefined;
      const keys = owner.keys ?? (Object.keys(owner.key).length ? [owner.key] : []);
      return keys.map((key) => ({ table: owner.target, key }));
    });
    return () => {
      release();
      for (const key of owner.keys ?? [owner.key]) releaseEditNotice(owner.target, liveKeyText(key));
    };
  }, [ownerText]);
  const lifetime = useMemo(() => ({}), [ownerText, isCurrent]);
  const activeLifetime = useRef(lifetime);
  activeLifetime.current = lifetime;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /* Closed, and only waiting to be taken down. A component's form (useCommand's `open`) is unmounted a microtask after
     it closes (mount.tsx), so it draws once more with its refused operation forgotten — which re-enabled its prepare,
     whose answer, arriving after the unmount, failed as "no longer current" and stood in the cache as the answer a
     form opened again at once was handed: "The record could not be prepared". */
  const closed = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [focusInvalidTick, setFocusInvalidTick] = useState(0);
  useLayoutEffect(() => {
    if (focusInvalidTick === 0) return;
    const formEl = formRef.current;
    if (!formEl) return;
    const invalid = formEl.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (!invalid) return;
    const focusable =
      'input:not(:disabled),select:not(:disabled),textarea:not(:disabled),button:not(:disabled),[tabindex]:not([tabindex="-1"])';
    (invalid.matches(focusable) ? invalid : (invalid.querySelector<HTMLElement>(focusable) ?? invalid)).focus();
  }, [focusInvalidTick]);
  /* A picker is a part fetched when a form first draws one, and may wait for prepare to say what it offers, so the dialog
     opened with the focus on the first answer after it: a check-out began on its filled-in date, under the empty "Who
     is taking it?". The focus the dialog placed goes to a control that arrives before it, until the person presses
     anything; then it is theirs. */
  const steered = useRef(false);
  useEffect(() => {
    const formEl = formRef.current;
    if (!formEl) return;
    const watch = new MutationObserver(() => {
      if (steered.current) return watch.disconnect();
      const first = formEl.querySelector<HTMLElement>(
        'fieldset :is(input:not([type="hidden"]), select, textarea, [contenteditable="true"]):not(:disabled)',
      );
      const at = (formEl.getRootNode() as Document | ShadowRoot).activeElement;
      if (first && at && formEl.contains(at) && first.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING)
        first.focus({ preventScroll: true });
    });
    watch.observe(formEl, { childList: true, subtree: true, attributeFilter: ['disabled'] });
    return () => watch.disconnect();
  }, []);
  /* Whose form this is, asked without whether it is there: a page kept hidden (`<Activity>`) takes this form's effects
     down and draws it again all the same, and a drawing that asked `mounted` was of nothing, and stayed so once the
     page was shown. */
  const owned = () => {
    try {
      return (
        activeLifetime.current === lifetime &&
        sessionIdentity() === identity &&
        identity.mode === 'authenticated' &&
        state.activeConnection === owner.connection &&
        (isCurrent === undefined || isCurrent() === true)
      );
    } catch {
      return false;
    }
  };
  const current = () => mounted.current && owned();
  const prepared = useQuery({
    queryKey: ['command-prepare', identity.epoch, many ? { ...owner, keys: preparedKeys, labels: undefined } : owner],
    retry: false,
    staleTime: 0,
    gcTime: 0,
    enabled: owned() && !operation && !closed.current,
    /* Reading the signal lets a read nobody waits for any more be cancelled back to what it was, rather than settle as
       an error the next form of this record would be handed. */
    queryFn: async ({ signal }): Promise<PreparedRecord | Map<string, PreparedTarget>> => {
      if (!current() || signal.aborted) throw new Error(say('common.thisCommandFormIsNoLonger'));
      const seen = commandOperations.appliedOn(owner.connection, owner.target, preparedKeys ?? [owner.key]);
      // The draft's logic travels beside prepare, so the form is drawn whole once prepare answers (CommandFields.tsx).
      const logic = asksDraftLogic(action.command.input, action.command.rules) ? draftLogic.ready() : undefined;
      if (each) {
        await logic;
        if (signal.aborted || !current()) throw new Error(say('theSessionChanged'));
        return { expectedVersion: 0, seen };
      }
      if (group) {
        const keys = (preparedKeys ?? []).map((key) =>
          Object.fromEntries(
            Object.entries(key).filter(
              (entry): entry is [string, string | number] => typeof entry[1] === 'string' || typeof entry[1] === 'number',
            ),
          ),
        );
        const result = await prepareBulkCommand(owner.connection, action, keys);
        if (signal.aborted || !current()) throw new Error(say('theSessionChanged'));
        const statuses = new Map(result.map((target) => [commandKeyText(target.key), target]));
        groupSeen.set(statuses, seen);
        return statuses;
      }
      const result = await api('/api/commands/prepare', {
        ...ownedBy(owner.connection),
        command: owner.command,
        commandVersion: owner.commandVersion,
        key: owner.key,
      });
      await logic;
      if (signal.aborted || !current()) throw new Error(say('theSessionChanged'));
      if (!Number.isSafeInteger(result.expectedVersion) || result.expectedVersion < 0)
        throw new Error(say('common.theRecordVersionIsUnavailable'));
      const initial =
        result.initial && typeof result.initial === 'object' && !Array.isArray(result.initial)
          ? (result.initial as Record<string, unknown>)
          : undefined;
      const choices = result.choices && typeof result.choices === 'object' ? (result.choices as Record<string, string | null>) : undefined;
      const withheld = Array.isArray(result.withheld) ? (result.withheld as unknown[]).filter((name) => typeof name === 'string') : [];
      const when =
        result.when && typeof result.when === 'object' && !Array.isArray(result.when)
          ? Object.fromEntries(Object.entries(result.when as Record<string, unknown>).filter(([, text]) => typeof text === 'string'))
          : undefined;
      const questions = result.defined && typeof result.defined === 'object' ? (result.defined as CommandQuestions) : undefined;
      const withheldOptions = servedWithheldOptions(result.withheldOptions);
      return {
        expectedVersion: result.expectedVersion as number,
        ...(initial ? { initial } : {}),
        ...(choices ? { choices } : {}),
        ...(withheld.length ? { withheld } : {}),
        ...(when && Object.keys(when).length ? { when: when as Record<string, string> } : {}),
        ...(withheldOptions ? { withheldOptions } : {}),
        ...(questions ? { questions } : {}),
        seen,
      };
    },
  });
  const record = prepared.data instanceof Map ? undefined : prepared.data;
  /* The inputs this record is asked: one asked only where its `when` holds waits for prepare to say,
     is left out where it does not, and is an ordinary field — required unless optional — where it does. */
  const fields = useMemo(() => askedFields(action.command.input, record), [action.command.input, record]);
  /* An action's `given` inputs are its page's to fill (useCommand(…).open(record, { step })): not drawn, still sent,
     since `fields` is what the submit reads. */
  /* An action that names what it `asks` draws those alone: the rest take their default or wait on their `when`, still
     in the draft and so still sent. */
  const drawn = useMemo(
    () => fields.filter((field) => !action.given?.includes(field.name) && (!action.asks || action.asks.includes(field.name))),
    [fields, action.given, action.asks],
  );
  const refusedField =
    operation?.phase === 'error' && operation.field && drawn.some((field) => field.name === operation.field!.split(/[.[]/)[0])
      ? operation.field
      : undefined;
  const invalidInputRefusal = operation?.phase === 'error' && !refusedField && operation.code === 'invalid_input';
  const refusedMessage = operation?.phase === 'error' ? operation.message : undefined;
  useEffect(() => {
    if (!operation || !current()) return;
    if (refusedField) {
      setBeside({ [refusedField]: operation.message });
      setProblem('');
      commandOperations.forget(owner);
      return;
    }
    if (invalidInputRefusal) {
      setBeside(undefined);
      setProblem(operation.message);
      commandOperations.forget(owner);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refusedField, invalidInputRefusal, refusedMessage]);
  /* Another command applied to this record after this form prepared it: the
     revision it holds is one it knows is old, and submitting it could only
     be refused as stale. The form prepares again and holds its submit until
     that answer is in, rather than wait for whoever applied it to refresh
     the page's queries (which a busy server answers late, if at all). */
  const seen = prepared.data instanceof Map ? groupSeen.get(prepared.data) : record?.seen;
  const outdated =
    !each &&
    !operation &&
    seen !== undefined &&
    commandOperations.appliedOn(owner.connection, owner.target, preparedKeys ?? [owner.key]) > seen;
  const refetchPrepared = prepared.refetch;
  useEffect(() => {
    if (outdated && !prepared.isFetching && !prepared.isError) void refetchPrepared();
  }, [outdated, prepared.isFetching, prepared.isError, refetchPrepared]);
  /* The command's starting values, read with the revision this form will
     submit: laid over the blank form once per prepare, unless the person has
     already typed. "Refresh and review" prepares again and fills again, so
     what is reviewed is the record as it is now. */
  /* Filled while rendering, not in an effect after it: an effect let one
     frame commit with the revision ready and the fields still blank, and a
     quick submit sent the blank form ("Amount is required"). React renders
     again at once, before anything is drawn. */
  const [filledFrom, setFilledFrom] = useState<PreparedRecord | undefined>(undefined);
  // A proposal's Dismiss in flight; declared before the stale-host return below, as every hook here must be.
  const [dismissing, setDismissing] = useState(false);
  const [askingDiscard, setAskingDiscard] = useState(false);
  if (record?.initial && !operation && filledFrom !== record) {
    setFilledFrom(record);
    // What a component handed over stands over the command's own starting values.
    const filled = prefilledCommandValues(action.command.input, { ...record.initial, ...initial });
    for (const name of touched.current) if (Object.hasOwn(values, name)) filled[name] = values[name];
    setValues(filled);
  }
  const success = operation?.phase === 'success';
  /* Done takes the focus the send button left, so the Enter that sent it is the Enter that puts it away: a counter working
     through thirty of these had to reach for the pointer after each. */
  useEffect(() => {
    if (success) formRef.current?.querySelector<HTMLElement>('.confirm-actions button:not(:disabled)')?.focus({ preventScroll: true });
  }, [success]);
  if (currentIdentity !== identity || !owned()) return null;
  const pending = operation?.phase === 'pending';
  const unknown = operation?.phase === 'unknown';
  /* An action that keeps no receipt has nothing to check a lost answer by:
     the record is what says whether it ran, so the form lets go of it. */
  const untracked = action.untracked === true;
  const locked = pending || (unknown && !untracked);
  const listed: CommandTarget[] = targets ?? (owner.keys ?? []).map((key) => ({ key, label: commandKeyText(key) }));
  const statuses = prepared.data instanceof Map ? prepared.data : undefined;
  const ineligible = statuses ? listed.filter((target) => !statuses.get(commandKeyText(target.key))?.eligible) : [];
  const versions = (owner.keys ?? []).map((key) => statuses?.get(commandKeyText(key))?.expectedVersion ?? null);
  const ready =
    !outdated &&
    (group
      ? Boolean(statuses) && listed.length > 0 && !ineligible.length && versions.every((version) => version !== null)
      : typeof record?.expectedVersion === 'number');
  const send = (submitted: NonNullable<typeof operation>, endpoint: 'execute' | 'status') => {
    void commandOperations.send(
      submitted,
      endpoint,
      (path, envelope) => {
        if (path !== '/api/commands/execute' && path !== '/api/commands/status') throw new Error(say('common.invalidCommandPath'));
        if (!current()) throw Object.assign(new Error(say('common.thisCommandFormIsNoLonger')), { outcome: 'not_applied' });
        if (proposal) {
          const [route, body] = proposalRequest(proposal, path, envelope as unknown as ProposalEnvelope);
          return commandRequest(route, { ...body, ...ownedBy(owner.connection) }, action.command.offline);
        }
        return commandRequest(path, { ...envelope, ...ownedBy(owner.connection) }, action.command.offline);
      },
      (wrote) => {
        /* Read again though this form has gone: the lists behind it show what the command wrote, and nothing else asks. */
        if (sessionIdentity() === identity && state.activeConnection === owner.connection)
          (onApplied ?? ((tables) => void refreshAfterWrites(client, tables)))(wrote);
      },
    );
  };
  const close = () => {
    // Read the real operation again: an old Cancel closure may predate dispatch.
    const live = commandOperations.get(owner);
    if (!current() || live !== operation || live?.phase === 'pending' || (live?.phase === 'unknown' && !untracked)) return;
    closed.current = true;
    setDirty(false);
    setAskingDiscard(false);
    commandOperations.forget(owner);
    onClose(live);
    if (success && current()) onDone();
  };
  const beforeClose = () => {
    const live = commandOperations.get(owner);
    if (locked || live?.phase === 'pending' || (live?.phase === 'unknown' && !untracked)) return false;
    if (dirty && !live) {
      setAskingDiscard(true);
      return false;
    }
    return true;
  };
  const requestClose = () => {
    if (beforeClose()) close();
  };
  const review = () => {
    const live = commandOperations.get(owner);
    if (
      !current() ||
      live !== operation ||
      live?.phase === 'pending' ||
      live?.phase === 'queued' ||
      (live?.phase === 'unknown' && !untracked)
    )
      return;
    commandOperations.forget(owner);
    setProblem('');
    touched.current = new Set();
    setDirty(false);
    void prepared.refetch();
    void client.invalidateQueries({ predicate: (query) => query.queryKey[0] !== 'command-prepare' });
  };
  const refused = operation?.refusedKey && listed.find((target) => commandKeyText(target.key) === commandKeyText(operation.refusedKey));
  const count = say('common.records2', { count: listed.length });
  /* The verb follows the selection as it narrows: a group of two says so. A label the App's messages count
     (useBulkSelection.tsx ActionLabel) is not counted as English counts; the form's count line says how many. */
  const baseLabel = verbLabel || action.label;
  const verb = many && noun && !(action as { counted?: unknown }).counted ? countedLabel(baseLabel, listed.length, noun) : baseLabel;
  const confirmCopy = typeof action.confirm === 'object' ? action.confirm : undefined;
  const dialogTitle = confirmCopy?.title ? interpolateConfirm(confirmCopy.title, row) : verb;
  const confirmBody = confirmCopy?.body
    ? interpolateConfirm(confirmCopy.body, row)
    : action.confirm && action.final
      ? say('finalConfirmBody')
      : undefined;
  const submitLabel = confirmCopy?.yes ?? (verbLabel || action.submitLabel || verb);
  const noticed = Boolean(changedElsewhere && !operation && !problem);
  /* The one record it changed, linked when the person is not already on it: a row's action from a list, say. On the
     record itself the page is what changed, and a link to it would lead nowhere. */
  const here = state.stack?.at(-1) as { table?: string; key?: Record<string, unknown> } | undefined;
  const single = !many && Object.keys(owner.key).length > 0;
  const elsewhere = single && !(here?.table === owner.target && here.key && commandKeyText(here.key) === commandKeyText(owner.key));
  /* A component's `open` hands the verb's own label as the record's: no subtitle repeats the title, and a link
     leads to the record by its noun ("Open the booking"), not to "Open Cancel". */
  const named = repeatsTitle(label, dialogTitle) || repeatsTitle(label, verb) || repeatsTitle(label, action.label) ? undefined : label;
  const recordWord = named ?? theRecord(owner.target);
  const openChanged = () => {
    close();
    go(rowView(owner.target, owner.key, named ?? headingOf(recordNounOf(owner.target))));
  };
  const refusedInput = operation?.field ? action.command.input.find((field) => field.name === operation.field) : undefined;
  const nestedFieldLabel = !refusedInput && operation?.field ? commandPathLabel(action.command.input, operation.field) : undefined;
  const fieldLabel = refusedInput
    ? fieldWord(refusedInput.label, refusedInput)
    : nestedFieldLabel
      ? fieldWord(nestedFieldLabel)
      : undefined;
  const outcome =
    operation &&
    outcomeOfOperation(
      refused && operation.phase === 'error' ? { ...operation, message: `${operation.message} (${refused.label})` } : operation,
      { ...(single ? { record: { label: recordWord } } : {}), untracked, ...(fieldLabel ? { fieldLabel } : {}) },
    );
  const judging = action.command.rules ? { rules: action.command.rules } : {};
  const hasFieldProblems = Boolean(beside && Object.keys(beside).length > 0);
  const formValid =
    ready &&
    !prepared.isFetching &&
    !hasFieldProblems &&
    !problem &&
    !operation &&
    Object.keys(commandProblems(fields, values, record?.questions, judging)).length === 0;
  const feedback =
    problem ||
    (unknown && untracked ? say('checkTheRecord') : '') ||
    (operation?.message && `${operation.message}${refused ? ` (${refused.label})` : ''}`) ||
    (prepared.isError
      ? say(many ? 'recordsCouldNotBePrepared' : 'recordCouldNotBePrepared')
      : prepared.isPending || outdated
        ? say(many ? 'readingTheCurrentVersions' : 'readingTheCurrentVersion')
        : group && ineligible.length
          ? say('deselectTheIneligibleRecords')
          : hasFieldProblems
            ? ''
            : formValid
              ? (confirmBody ?? (many ? say('readyToSubmit', { count }) : say('readyToSubmitOne')))
              : '');
  /* The frame follows New's rule (formFrame): a short form is the centered dialog, a long one a side drawer over the page.
     Counted from the command's whole input, not what prepare leaves asked, so the box does not change frame (and
     remount, losing what was typed) when a `when` answer arrives. A page's `given` inputs are not drawn, so not counted. */
  const asked = [...commandFieldsDeep(action.command.input)].filter(
    ({ field, path }) =>
      field.type !== 'group' && !action.given?.includes(path) && (!action.asks || action.asks.includes(path.split(/[.[]/)[0])),
  ).length;
  const drawer = proposal !== undefined || formFrame(undefined, asked) === 'page';
  const dismiss = async () => {
    if (!proposal || !current() || operation) return;
    setDismissing(true);
    try {
      await proposal.onDismiss();
      close();
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      if (mounted.current) setDismissing(false);
    }
  };
  const head = (
    <>
      <h2>{dialogTitle}</h2>
      {named && <p className="insert-lede">{named}</p>}
      {group && ineligible.length > 0 && !operation && (
        <div className="command-ineligible" role="alert">
          <p>{ineligible.length === 1 ? say('oneIneligible') : say('manyIneligible', { count: ineligible.length })}</p>
          <ul>
            {ineligible.map((target) => (
              <li key={commandKeyText(target.key)}>{target.label}</li>
            ))}
          </ul>
          {onDeselect && (
            <Button
              variant="secondary"
              onClick={() => {
                if (current()) onDeselect(ineligible.map((target) => target.key));
              }}
            >
              {say('deselectIneligible')}
            </Button>
          )}
        </div>
      )}
    </>
  );
  const drawnNames = new Set(drawn.map((field) => field.name));
  const form = (
    <form
      ref={formRef}
      noValidate
      onKeyDownCapture={() => {
        steered.current = true;
      }}
      onPointerDownCapture={() => {
        steered.current = true;
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!current() || operation || !ready || prepared.isFetching) return;
        // Run now, the command would take every file but the one on its way.
        const going = filesStillGoing(id);
        if (going) {
          setProblem(going);
          return;
        }
        const found = commandProblems(fields, values, record?.questions, judging);
        if (Object.keys(found).length > 0) {
          setBeside(found);
          /* Do not duplicate a drawn field-level error in the form footer; only surface undrawn field problems there. */
          const undrawnProblem = Object.entries(found).find(([path]) => !drawnNames.has(path.split(/[.[]/)[0] ?? ''))?.[1] ?? '';
          setProblem(undrawnProblem);
          setFocusInvalidTick((n) => n + 1);
          return;
        }
        try {
          const input = commandInput(fields, values, record?.questions, judging);
          setProblem('');
          setBeside(undefined);
          if (onSubmitEach) {
            closed.current = true;
            setDirty(false);
            onSubmitEach(input);
            return;
          }
          send(
            commandOperations.start(owner, group ? (versions as number[]) : record!.expectedVersion, input, action, headless),
            'execute',
          );
        } catch (error) {
          setProblem((error as Error).message);
        }
      }}
    >
      <fieldset className="command-fields" disabled={Boolean(operation)}>
        <CommandFields
          fields={drawn}
          values={values}
          idPrefix={id}
          disabled={Boolean(operation)}
          inputs={action.inputs}
          connection={owner.connection}
          held={{ command: owner.command, connection: owner.connection }}
          {...(!owner.keys && Object.keys(owner.key).length ? { record: { table: owner.target, key: owner.key } } : {})}
          identityEpoch={identity.epoch}
          isCurrent={current}
          {...(beside ? { problems: beside } : {})}
          bound={record ? (record.choices ?? {}) : waitingPickers(action.command.input)}
          {...(record?.questions ? { questions: record.questions } : {})}
          onChange={(next, path, lay) => {
            for (const field of action.command.input)
              if (JSON.stringify(next[field.name]) !== JSON.stringify(values[field.name])) touched.current.add(field.name);
            if (touched.current.size > 0 && !dirty) setDirty(true);
            if (problem) setProblem('');
            if (beside) {
              const before = commandProblems(fields, values, record?.questions, judging);
              const after = commandProblems(fields, next, record?.questions, judging);
              const remaining: Record<string, string> = {};
              for (const [key, msg] of Object.entries(beside)) {
                if (key === path) continue;
                if (Object.hasOwn(before, key)) {
                  if (Object.hasOwn(after, key)) remaining[key] = after[key]!;
                } else {
                  remaining[key] = msg;
                }
              }
              setBeside(Object.keys(remaining).length ? remaining : undefined);
            }
            setValues(lay);
          }}
        />
      </fieldset>
      <div
        className="command-feedback"
        data-phase={problem || hasFieldProblems ? 'error' : (operation?.phase ?? (prepared.isError ? 'error' : 'ready'))}
        /* Drawn while it holds a change from elsewhere: a ready line is otherwise said to a screen reader only, and
             Keep editing has to be seen and pressed. */
        {...(noticed ? { 'data-live': '' } : {})}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {noticed ? (
          <LiveEditNotice table={liveTable(owner.target)} recordKey={owner.key} place="inline" />
        ) : operation && !problem ? (
          /* How it ended, in the one outcome view a command and a public form share (outcomeModel.ts). */
          <CommandOutcome outcome={outcome!} {...(elsewhere ? { onOpen: openChanged } : {})} />
        ) : (
          feedback
        )}
      </div>
      <div className="confirm-actions">
        {proposal && !operation ? (
          <Button variant="secondary" loading={dismissing} onClick={() => void dismiss()}>
            {say('dismiss')}
          </Button>
        ) : (
          <Button variant="secondary" disabled={locked} onClick={requestClose}>
            {success ? say('common.done') : dismissLabel(dialogTitle, submitLabel)}
          </Button>
        )}
        {unknown && !untracked ? (
          <>
            <Button
              variant="secondary"
              onClick={() => {
                if (current()) send(operation!, 'status');
              }}
            >
              {say('checkResult')}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (current()) send(operation!, 'execute');
              }}
            >
              {say('retrySameSubmission')}
            </Button>
          </>
        ) : operation?.phase === 'error' || unknown || prepared.isError ? (
          <Button variant="primary" onClick={review}>
            {say('refreshAndReview')}
          </Button>
        ) : (
          !success &&
          operation?.phase !== 'queued' && (
            <Button variant="primary" type="submit" disabled={pending || !ready || prepared.isFetching}>
              {pending ? say('common.submitting') : submitLabel}
            </Button>
          )
        )}
      </div>
    </form>
  );
  return (
    <Modal
      className={`confirm command-form${drawer ? ' command-drawer' : ''}${drawer && aside ? ' command-drawer-wide' : ''}`}
      ariaLabel={dialogTitle}
      closeLabel={say('common.close')}
      beforeClose={beforeClose}
      onClose={close}
      closeDisabled={locked}
      finalFocus={finalFocus}
    >
      {head}
      {aside ? (
        <div className="command-body">
          {form}
          <aside className="command-aside">{aside}</aside>
        </div>
      ) : (
        form
      )}
      {askingDiscard && (
        <ConfirmDialog
          title={say('discardTitle')}
          body={say('discardBody')}
          confirmLabel={say('discardConfirm')}
          cancelLabel={say('keepEditing')}
          onDone={(confirmed) => {
            setAskingDiscard(false);
            if (confirmed) close();
          }}
        />
      )}
    </Modal>
  );
}
