/**
 * The app's own verbs for a record.
 *
 * Fixed edits use /api/update. Authored commands open their own form and
 * never enter the generic update or Undo path.
 * A verb with a `when` is shown only while the record satisfies it, which
 * is a question for the server; until it answers, the button is not
 * there, because a button that appears and then vanishes is worse than
 * one that arrives late.
 */
import { ownedBy } from '@mistriwork/kit/client/requestIdentity.js';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useId,
  type ReactNode,
  type RefObject,
} from 'react';
import { Modal } from '@mistriwork/ui/Modal.js';
import { dismissLabel } from './verbDialog.js';
import { RecordKeys } from '@mistriwork/kit/client/components/recordKeys.js';
import { takesSingleKeys } from '@mistriwork/kit/client/components/RecordTrailNav.js';
import { Button } from '@mistriwork/ui/Button.js';
import { useMutation, useQuery, useQueryClient, useQueries } from '@tanstack/react-query';
import { refreshAfterCommand } from '@mistriwork/kit/client/recordWriteRefresh.js';
import { DropItem, DropMenu } from '@mistriwork/ui/DropMenu.js';
import { api, columnLabel, findTable, humanName, state, toast } from '@mistriwork/kit/client/core.js';
import { recordKey as checkedRecordKey } from '@mistriwork/kit/client/resourceRequests.js';
import { updateAttempts, updateOwnerKey, type UpdateOwner } from '@mistriwork/kit/client/updateAttempts.js';
import type { AppAction, AppCommandAction, AppUpdateAction } from '../../shared/app.js';
import { interpolateConfirm } from '../../shared/appMachine.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { commandOperations, type CommandOperation, type CommandOwner } from '../commandState.js';
import { offlineQueueActive, readyCommand, sendCommand } from '../commandSend.js';
import { commandFieldsDeep } from '../../shared/commandRuntime.js';
import { sessionIdentity, subscribeSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { useCommandAnswers } from '../commandAvailability.js';
import { pageBridge } from '@mistriwork/kit/client/uiBridge.js';
import type { ActionBarProps, RecordActions } from '@mistriwork/kit/client/components/pageContext.js';
import { orderActions } from './actionOrder.js';
import { toastDone } from './commandResult.js';
import { say } from '@mistriwork/kit/client/copy/record/components/Actions.js';
import { addHostListener, removeHostListener } from '@mistriwork/kit/client/shellHost.js';

/* A command's form is a dialog opened by a click: its chunk is fetched then, not with the first page. */
const CommandForm = onDemand(() => import('./CommandForm.js'), 'CommandForm', { quiet: true });
/* Live record presence pill and soft-lock banner: fetched on demand only on record pages where live presence is active. */
export const LazyRecordPresence = onDemand(() => import('@mistriwork/kit/client/components/RecordPresence.js'), 'RecordPresence', {
  quiet: true,
});
export const LazyRecordSoftLockBanner = onDemand(
  () => import('@mistriwork/kit/client/components/RecordPresence.js'),
  'RecordSoftLockBanner',
  { quiet: true },
);
/* 3-way conflict resolution modal: fetched on demand only when a record save hits a 409 conflict. */
export const LazyRecordConflictDialog = onDemand(
  () => import('@mistriwork/kit/client/components/RecordConflictDialog.js'),
  'RecordConflictDialog',
  { quiet: true },
);

export type { ActionBarProps } from '@mistriwork/kit/client/components/pageContext.js';

/** What became of a verb the person ran: applied, or refused with the server's sentence. */
export type ActionOutcome = { status: 'done' | 'failed'; detail?: string };
/**
 * Who else is told when a verb drawn below this point has run, besides the
 * toast: the assistant's conversation, whose cards and tables draw the
 * record's own bar (AssistantPanel.tsx). The person's click, reported after
 * the fact; nothing here runs a verb.
 */
export const ActionOutcomes = createContext<
  ((report: { tableId: string; key: Record<string, unknown>; label: string; action: AppAction; outcome: ActionOutcome }) => void) | null
>(null);

/** How many verbs stay buttons on a wide screen before the rest fold into More. */
const INLINE = 3;

const said = (v: unknown, empty: string) => (v === null ? empty : String(v));
/** One key per condition on one record, shared by a button and the bar that decides whether to fold. */
const whenKey = (tableId: string, recordKey: Record<string, unknown>, when: string | undefined, queryScope?: number) => [
  'when',
  tableId,
  state.activeConnection,
  sessionIdentity().epoch,
  recordKey,
  when,
  ...(queryScope === undefined ? [] : [queryScope]),
];
const isCommand = (action: AppAction): action is AppCommandAction => action.command !== undefined;

/**
 * The values the record's own fixed edits can give `column` now: an edit
 * whose `set` is exactly that column, once its `when` holds — the board's
 * rule for a lane. It asks the bar's own questions under the bar's keys, so
 * nothing is asked twice. A command says nothing here: where it moves a
 * record is its code's to decide, not something the App declares.
 */
export function useReachable(
  tableId: string,
  recordKey: Record<string, unknown>,
  column: string | undefined,
  actions: RecordActions | undefined,
): ReadonlySet<string> {
  const moves =
    column && actions
      ? actions.list.filter(
          (action): action is AppUpdateAction =>
            !isCommand(action) &&
            Object.keys(action.set).length === 1 &&
            column in action.set &&
            (actions.canUpdate !== false || Boolean(actions.grantedActions?.includes(action.id))),
        )
      : [];
  const asked = [...new Set(moves.flatMap((action) => (action.when ? [action.when] : [])))];
  const answers = useQueries({
    queries: asked.map((when) => ({
      queryKey: whenKey(tableId, recordKey, when, actions?.queryScope),
      queryFn: () => actions!.matches(when),
    })),
  });
  const answered = new Map(asked.map((when, i) => [when, answers[i]?.data]));
  return new Set(moves.filter((action) => !action.when || answered.get(action.when) === true).map((action) => String(action.set[column!])));
}

/**
 * Where a record's command form leaves the focus. Its own button, which the dialog goes back to, may be one the command
 * has just used up; the dialog then looked for the nearest control left, and a record whose first one is a link had
 * that link's card opened over it. The record's name takes it instead: what was acted on, and nothing it can set off.
 * `null` leaves the choice to the dialog.
 */
function useFocusAfterForm(open: boolean): RefObject<HTMLElement | null> {
  const from = useRef<{ button: Element; head: Element } | null>(null);
  const was = useRef(false);
  if (open !== was.current) {
    was.current = open;
    const button = open ? document.activeElement : null;
    const head = button?.closest('.page-head');
    if (open) from.current = button && head ? { button, head } : null;
  }
  return useMemo(
    () => ({
      get current() {
        const { button, head } = from.current ?? {};
        if (!button || button.isConnected) return null;
        const name = head?.querySelector<HTMLElement>('.root-current') ?? null;
        if (name) name.tabIndex = -1;
        return name;
      },
    }),
    [],
  );
}

export function ActionBar({
  tableId,
  actions,
  recordKey,
  row,
  label,
  matches,
  queryScope,
  onDone,
  canUpdate = true,
  grantedCommands = [],
  grantedActions = [],
  isCurrent: hostIsCurrent,
  compact = false,
  menuTail,
  revokesLinks = false,
  menuOnly,
  destructive,
  primary,
  only,
  quiet = false,
}: ActionBarProps) {
  type Submission = {
    action: AppUpdateAction;
    owner: UpdateOwner;
    values: AppUpdateAction['set'];
    current: () => boolean;
    done: () => void;
  };
  const [asking, setAsking] = useState<Submission | null>(null);
  const [reasoning, setReasoning] = useState<Submission | null>(null);
  const [sending, setSending] = useState(false);
  const [commandForm, setCommandForm] = useState<{ action: AppCommandAction; owner: CommandOwner; epoch: number } | null>(null);
  const afterForm = useFocusAfterForm(commandForm !== null);
  const identity = useSyncExternalStore(subscribeSessionIdentity, sessionIdentity, sessionIdentity);
  useSyncExternalStore(commandOperations.subscribe, commandOperations.version, commandOperations.version);
  useSyncExternalStore(updateAttempts.subscribe, updateAttempts.version, updateAttempts.version);
  const owner: UpdateOwner = { connection: state.activeConnection ?? null, table: tableId, key: recordKey };
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  const ownerText = updateOwnerKey(owner);
  const lifetime = useMemo(() => ({ identity, hostIsCurrent }), [identity, hostIsCurrent, ownerText, queryScope]);
  const activeLifetime = useRef(lifetime);
  activeLifetime.current = lifetime;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrent = (submitted: UpdateOwner) => {
    try {
      return (
        mounted.current &&
        activeLifetime.current === lifetime &&
        identity === sessionIdentity() &&
        identity.mode !== 'locked' &&
        identity.mode !== 'unknown' &&
        submitted.connection === (state.activeConnection ?? null) &&
        updateOwnerKey(submitted) === updateOwnerKey(currentOwner.current) &&
        (hostIsCurrent === undefined || hostIsCurrent() === true)
      );
    } catch {
      return false;
    }
  };
  /* The same person still in the same App, whether or not these buttons are still drawn: a row may be scrolled out of
     its list, or the record left, while its action is out, and what it changed is old wherever it is shown next. */
  const sameSession = () => identity === sessionIdentity() && owner.connection === (state.activeConnection ?? null);
  const client = useQueryClient();
  const revoking = useRevokeLinks(tableId, owner, label, revokesLinks && !menuOnly, () => isCurrent(owner));
  const tell = useContext(ActionOutcomes);
  const told = (action: AppAction, key: Record<string, unknown>, outcome: ActionOutcome) =>
    tell?.({ tableId, key: { ...key }, label, action, outcome });
  const write = useMutation({
    retry: false,
    mutationFn: async ({ action, owner: submitted, values, current, done }: Submission) => {
      if (!current()) return undefined;
      const key = checkedRecordKey(submitted.key);
      const outcome = await updateAttempts.run(submitted, values, () => {
        if (!current()) throw Object.assign(new Error(say('thisActionBelongsToAPrevious')), { outcome: 'not_applied' });
        return api('/api/update', { ...ownedBy(submitted.connection), table: submitted.table, key, values });
      });
      return { action, submitted, outcome, current, done };
    },
    onSuccess: (result) => {
      if (!result) return;
      const { action, outcome, done } = result;
      if (!result.current()) {
        if (outcome.kind === 'applied' && sameSession()) refreshCommanded();
        return;
      }
      if (outcome.kind !== 'applied') {
        if (outcome.kind !== 'uncertain') {
          toast(outcome.message, 'error');
          told(action, result.submitted.key, { status: 'failed', detail: outcome.message });
        }
        return;
      }
      told(action, result.submitted.key, { status: 'done' });
      toast(say('actionDone', { label: action.label }), 'ok');
      void client.invalidateQueries({ queryKey: ['when', tableId] });
      try {
        if (result.current()) done();
      } catch {
        toast(say('wasAppliedButTheRecord', { label: action.label }), 'error');
      }
    },
    onError: (err: Error, submitted) => {
      if (!submitted.current()) return;
      toast(err.message, 'error');
      told(submitted.action, submitted.owner.key, { status: 'failed', detail: err.message });
    },
  });

  const commandOwner = (action: AppCommandAction): CommandOwner => ({
    connection: state.activeConnection ?? '',
    target: action.command.target,
    command: action.command.id,
    commandVersion: action.command.version,
    key: { ...recordKey },
  });
  const allowedCommand = (action: AppCommandAction) =>
    identity.mode === 'authenticated' &&
    identity.appId === state.activeConnection &&
    grantedCommands.includes(action.command.id) &&
    action.command.target === tableId &&
    Boolean(findTable(tableId)) &&
    // Every type the form draws; a reference, at any depth, only over a resource this person reads.
    [...commandFieldsDeep(action.command.input)].every(({ field }) => field.type !== 'reference' || Boolean(findTable(field.from)));
  /* A fixed action is offered where the reader writes the table, or where a
     role of theirs runs this one without write (the server judges it again). */
  const allowedUpdate = (action: AppUpdateAction) => canUpdate || grantedActions.includes(action.id);
  const visible = actions.filter((action) => (isCommand(action) ? allowedCommand(action) : allowedUpdate(action)));
  /* `header: false` is an action the App runs from its own place: not drawn here, nor asked about, and still
     resumed below when its form was left open, since it is still the record's. */
  const drawable = visible.filter((action) => action.header !== false);
  const checkedCommands = drawable.filter(isCommand);
  const { available: availability, asking: askingCommands } = useCommandAnswers(
    checkedCommands.map((action) => ({ command: action.command.id, commandVersion: action.command.version, key: recordKey })),
    isCurrent(owner),
    lifetime,
  );
  // By id, not identity: a verb said in its state's words (below) is a copy of the one asked about.
  const availableCommand = (action: AppCommandAction) =>
    availability[checkedCommands.findIndex((checked) => checked.id === action.id)] === true;
  // Navigation can unmount a page; reopening the same record resumes its exact operation. One a component sent through
  // `run` is its caller's to resolve, and opens its own form if its answer never arrives.
  const resumable = (action: AppCommandAction) => {
    const operation = commandOperations.get(commandOwner(action));
    return Boolean(operation && !operation.headless);
  };
  const resumed = visible.find((action): action is AppCommandAction => isCommand(action) && resumable(action));
  const form =
    commandForm?.epoch === identity.epoch &&
    commandForm.owner.connection === state.activeConnection &&
    updateOwnerKey({ connection: commandForm.owner.connection, table: commandForm.owner.target, key: commandForm.owner.key }) ===
      updateOwnerKey(owner)
      ? commandForm
      : resumed
        ? { action: resumed, owner: commandOwner(resumed), epoch: identity.epoch }
        : null;
  const operation = form && commandOperations.get(form.owner);
  /* What a command on this record changed, asked again once its receipt lands (recordWriteRefresh.ts, G173). */
  const refreshCommanded = () =>
    refreshAfterCommand(client, {
      connection: owner.connection ?? '',
      table: tableId,
      key: recordKey,
      ...(queryScope === undefined ? {} : { queryScope }),
    });
  /* A command that asks nothing runs on one click, as a fixed verb does, and a notice says it ran: a
     dialog with only a submit in it asked a question nobody had. `confirm` asks first, in its form. An answer that
     never arrived opens the form, which says so and offers to check, as after its own submit. */
  const runAtOnce = async (action: AppCommandAction) => {
    const submitted = commandOwner(action);
    const surface = { ...owner, key: { ...owner.key } };
    setSending(true);
    const sent = await sendCommand(
      action,
      submitted,
      {},
      {
        headless: true,
        current: () => isCurrent(surface),
        refresh: () => {
          if (sameSession()) refreshCommanded();
        },
      },
    );
    if (mounted.current) setSending(false);
    if ('refused' in sent) {
      toast(sent.refused, 'error');
      told(action, submitted.key, { status: 'failed', detail: sent.refused });
      return;
    }
    const { operation } = sent;
    if (operation.phase === 'queued') {
      commandOperations.forget(submitted);
      toast(operation.message, 'info');
      return;
    }
    if (operation.phase === 'success' || operation.phase === 'error') {
      commandOperations.forget(submitted);
      if (operation.phase === 'error') {
        /* The words are fetched when a press is refused: they are the form's, which a page's first paint leaves out. */
        const detail = await import('./outcomeModel.js').then(
          ({ refusedAtOnce }) => refusedAtOnce(operation),
          () => operation.message,
        );
        toast(detail, 'error');
        told(action, submitted.key, { status: 'failed', detail });
        return;
      }
      // The command's own words when it said any ("Order #2461 is packed at SEC"), as its form would have said them.
      toastDone(operation.said ?? say('actionDone', { label: action.label }), operation.output);
      told(action, submitted.key, { status: 'done' });
      if (isCurrent(surface)) onDone();
      return;
    }
    if (isCurrent(surface)) setCommandForm({ action, owner: submitted, epoch: identity.epoch });
  };
  /* A command that runs on one click has its revision asked as the pointer or focus comes to its button, so the click
     sends only the execute (commandSend.ts readyCommand). */
  const atOnce = (action: AppAction): action is AppCommandAction =>
    isCommand(action) &&
    !action.command.input.length &&
    !action.confirm &&
    allowedCommand(action) &&
    availableCommand(action) &&
    !commandOperations.get(commandOwner(action));
  const ready = (action: AppAction) => {
    if (isCurrent(owner) && !busy && atOnce(action)) readyCommand(commandOwner(action));
  };
  const prewarmKey = checkedCommands
    .filter((action) => action.command.offline !== 'reject' && atOnce(action))
    .map((action) => `${action.id}:${action.command.version}`)
    .join(',');
  useEffect(() => {
    if (!offlineQueueActive() || !prewarmKey || !isCurrent(owner)) return;
    for (const action of checkedCommands) {
      if (action.command.offline !== 'reject' && atOnce(action)) {
        readyCommand(commandOwner(action));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prewarmKey, recordKey]);
  const run = (action: AppAction) => {
    if (!isCurrent(owner)) return;
    if (isCommand(action)) {
      if (!allowedCommand(action) || !availableCommand(action)) return;
      if (atOnce(action)) void runAtOnce(action);
      else setCommandForm({ action, owner: commandOwner(action), epoch: identity.epoch });
      return;
    }
    if (!allowedUpdate(action)) return;
    if (updateAttempts.get(owner)) return;
    const submitted = { ...owner, key: { ...owner.key } };
    const submission = { action, owner: submitted, values: action.set, current: () => isCurrent(submitted), done: onDone };
    /* A reason is data, and a confirmation a promise to the author: both asked in every mode. An App has no Undo
       (its writes go through the writer pool), so a confirmed verb that wrote on one click could not be taken back. */
    if (action.reason) setReasoning(submission);
    else if (action.confirm) setAsking(submission);
    else write.mutate(submission);
  };

  /* Which actions are shown, asked once here with the same keys each button
     asks with, so a phone's menu knows before it draws whether it has one
     item or several, and nothing is asked twice: one question per distinct
     condition. An action without one asks nothing — a disabled placeholder
     for each shared one key, which React Query reported as duplicates. */
  /* A machine's verb that says itself differently by state ("Move to Proposal") asks which state the record is in
     the same way: one condition per label, answered with the rest. A command action with a `when` of its own asks
     that part alone, also with the rest. */
  /* A record its resource freezes (`frozen`, a condition) takes no fixed update: the server refuses it, so the verb is
     not drawn. Asked as any condition of a verb is, of this record, in the same batch. */
  const frozenText = (pageBridge.activeApp() as { resources?: Record<string, { frozen?: string }> } | null)?.resources?.[tableId]?.frozen;
  const asked = [
    ...new Set([
      ...(frozenText !== undefined && drawable.some((action) => !isCommand(action)) ? [frozenText] : []),
      ...drawable.flatMap((action) =>
        isCommand(action)
          ? [...(action.offered ? [action.offered] : []), ...(action.labels ?? []).map((said) => said.when)]
          : action.when
            ? [action.when]
            : [],
      ),
    ]),
  ];
  const conditions = useQueries({
    queries: asked.map((when) => ({
      queryKey: whenKey(tableId, recordKey, when, queryScope),
      queryFn: () => matches(when),
    })),
  });
  const answered = new Map(asked.map((when, i) => [when, conditions[i]?.data]));
  // Command availability already checks its current target and the
  // command's own when on the server; do not ask that again here. Only an
  // action's own `when` (`offered`) is asked, in the batch above.
  /* A verb with per-state labels waits for its label, so it never arrives in one set of words and changes to another. */
  const said = (action: AppAction): AppAction => {
    if (!isCommand(action) || !action.labels) return action;
    const label = action.labels.find((candidate) => answered.get(candidate.when) === true)?.label;
    return label === undefined || label === action.label ? action : { ...action, label };
  };
  const available = drawable
    .filter((action) =>
      isCommand(action)
        ? availableCommand(action) &&
          (!action.offered || answered.get(action.offered) === true) &&
          (action.labels ?? []).every((candidate) => answered.get(candidate.when) !== undefined)
        : (!action.when || answered.get(action.when) === true) && (frozenText === undefined || answered.get(frozenText) === false),
    )
    .map(said);
  /* One filled verb, the forward one; the destructive last and quiet (actionOrder.ts). Without a
     reading of what is destructive — a list's row menu — the author's order, the first filled. */
  const arranged = destructive
    ? orderActions(available, destructive, primary)
    : available.map((action, i) => ({ action, intent: i === 0 ? ('primary' as const) : ('secondary' as const) }));
  /* A header's `actions` lead in the order the author named them, the filled one first; whatever it does not name
     follows, and is More's however few there are. */
  const leading = (only ? arranged.filter(({ action }) => only.includes(action.id)) : []).sort(
    (a, b) => only!.indexOf(a.action.id) - only!.indexOf(b.action.id),
  );
  /* Someone offered none of the named verbs has the usual order: their one next step was alone behind More. */
  const named = leading.length ? leading : undefined;
  const ordered = named
    ? [
        ...(() => {
          const lead = named.find(({ intent }) => intent === 'primary');
          if (lead) return [lead, ...named.filter((entry) => entry !== lead)];
          /* The verb the record most needs next is not among the ones named: the first of those named that
             takes nothing away is filled, so a header with verbs always has its one filled button. */
          const first = named.find(({ intent }) => intent !== 'quiet');
          return first ? [{ ...first, intent: 'primary' as const }, ...named.filter((entry) => entry !== first)] : named;
        })(),
        ...arranged.filter((entry) => !named.includes(entry)),
      ]
    : arranged;
  const shown = ordered.map(({ action }) => action);
  const intentOf = new Map(ordered.map(({ action, intent }) => [action, quiet ? ('secondary' as const) : intent]));
  const busy = write.isPending || Boolean(updateAttempts.get(owner)) || sending;
  /* A split view's keys: shown beside the verb they run, and run through this bar as a click is. */
  const keys = useContext(RecordKeys);
  const keyOf = (action: AppAction) => Object.entries(keys).find(([, id]) => id === action.id)?.[0];
  const pressed = useRef<(key: string) => void>(() => {});
  pressed.current = (key) => {
    const action = shown.find((candidate) => keys[key] === candidate.id);
    if (action && !busy) run(action);
  };
  useEffect(() => {
    if (!Object.keys(keys).length) return;
    const onKey = (event: KeyboardEvent) => {
      if (!Object.hasOwn(keys, event.key) || !takesSingleKeys(event)) return;
      event.preventDefault();
      pressed.current(event.key);
    };
    addHostListener(document, 'keydown', onKey);
    return () => removeHostListener(document, 'keydown', onKey);
  }, [keys]);
  /* The usual next step is filled and first; a few more stay one tap away
     as quiet buttons, and the rest — Delete always last — are one menu. A
     phone keeps one button, so the bar never wraps under the name; where the record has only two verbs it shows
     both: "More" over a single entry hid the one other thing a person came to do (cancel a visit). */
  const inline = menuOnly ? [] : shown.slice(0, compact ? (shown.length === 2 ? 2 : 1) : named ? named.length : INLINE);
  const folded = shown.slice(inline.length);
  /* While the record's verbs are still being asked about, the first one's
     place is held, unseen: on a phone the bar is a row of its own under the
     name, and its arriving pushed every section down a line
     (test/built-client-vitals.mjs). */
  const unanswered = askingCommands || conditions.some((condition) => condition.isPending);
  const hold = !menuOnly && !inline.length && unanswered && drawable.length > 0;

  return (
    <>
      {hold && (
        <Button className="page-action" aria-hidden="true" tabIndex={-1} style={{ visibility: 'hidden' }}>
          {drawable[0].label}
        </Button>
      )}
      {inline.map((action) => (
        <ActionButton
          key={action.label}
          action={action}
          intent={intentOf.get(action) ?? 'secondary'}
          busy={busy}
          hint={keyOf(action)}
          onReady={() => ready(action)}
          onClick={() => run(action)}
        />
      ))}
      {menuOnly && (
        <DropMenu
          className="row-actions-menu"
          triggerClassName="ghost row-actions-trigger"
          triggerTitle={say('common.actions', { label: menuOnly.label })}
          triggerLabel={say('common.actions', { label: menuOnly.label })}
          label="⋯"
          popupClassName="page-actions-popup"
          align="end"
          open={menuOnly.open}
          onOpenChange={menuOnly.onOpenChange}
        >
          {folded.map((action) => (
            <DropItem
              key={action.label}
              className={destructive?.(action) ? 'page-actions-item is-danger' : 'page-actions-item'}
              disabled={busy}
              onClick={() => run(action)}
            >
              {action.label}
            </DropItem>
          ))}
          {/* Conditions still being asked, or none that hold: said, not an empty box. */}
          {!folded.length && (
            <DropItem className="page-actions-item" disabled onClick={() => {}}>
              {conditions.some((condition) => condition.isPending) ? say('common.checking') : say('nothingToDoForThisRecord')}
            </DropItem>
          )}
        </DropMenu>
      )}
      {!menuOnly && (folded.length > 0 || menuTail || revoking.item) && (
        <DropMenu
          className="page-actions-menu"
          triggerClassName="ghost page-action"
          triggerTitle={say('moreActionsForThisRecord')}
          // "More" alone is the app menu's name; this one says whose it is.
          triggerLabel={say('moreActions')}
          label={say('common.more')}
          popupClassName="page-actions-popup"
          align="end"
        >
          {folded.map((action) => (
            <DropItem
              key={action.label}
              className={destructive?.(action) ? 'page-actions-item is-danger' : 'page-actions-item'}
              disabled={busy}
              onClick={() => run(action)}
            >
              {action.label}
              {keyOf(action) && <kbd className="key-hint">{keyOf(action)!.toUpperCase()}</kbd>}
            </DropItem>
          ))}
          {revoking.item}
          {menuTail}
        </DropMenu>
      )}
      {revoking.dialog}
      {form && (
        <CommandForm
          key={`${form.epoch}:${form.owner.command}:${JSON.stringify(form.owner.key)}`}
          action={operation?.action ?? form.action}
          owner={operation?.owner ?? form.owner}
          label={label}
          row={row}
          isCurrent={hostIsCurrent}
          onApplied={refreshCommanded}
          finalFocus={afterForm}
          onClose={(closed?: CommandOperation) => {
            if (!isCurrent(owner)) return;
            setCommandForm(null);
            if (closed?.phase === 'error') told(form.action, form.owner.key, { status: 'failed', detail: closed.message });
          }}
          onDone={() => {
            if (!isCurrent(owner)) return;
            told(form.action, form.owner.key, { status: 'done' });
            onDone();
          }}
        />
      )}
      {asking && (
        <Confirm
          tableId={tableId}
          action={asking.action}
          label={label}
          row={row}
          onAnswer={(yes) => {
            setAsking(null);
            if (yes && asking.current()) write.mutate(asking);
          }}
        />
      )}
      {reasoning && (
        <ReasonForm
          action={reasoning.action}
          label={label}
          onAnswer={(reason) => {
            setReasoning(null);
            if (reason !== null && reasoning.current() && reasoning.action.reason) {
              write.mutate({ ...reasoning, values: { ...reasoning.action.set, [reasoning.action.reason]: reason } });
            }
          }}
        />
      )}
    </>
  );
}

/**
 * "Revoke links", in a record page's More: every capability link to the record that still opens stops opening
 * (server/http/recordLinkRoutes.ts). Offered where the server says this reader may, from the first paint: the item
 * stands in the head row as the payload says, so nothing arrives late and moves it. How many are live is asked
 * when the dialog opens, and the dialog says so when there are none. Before Delete: it changes no field.
 */
function useRevokeLinks(
  tableId: string,
  owner: UpdateOwner,
  label: string,
  offered: boolean,
  current: () => boolean,
): { item: ReactNode; dialog: ReactNode } {
  const client = useQueryClient();
  const [asking, setAsking] = useState(false);
  const revoke = useMutation({
    retry: false,
    mutationFn: async (_expected: number) =>
      (await api('/api/record-links/revoke', { ...ownedBy(owner.connection), table: tableId, key: checkedRecordKey(owner.key) })) as {
        revoked?: unknown;
      },
    onSuccess: (answer, expected) => {
      if (!current()) return;
      toast(say('linksRevoked', { count: typeof answer.revoked === 'number' ? answer.revoked : expected }), 'ok');
      // The record's history notes the revoke where it keeps one.
      void client.invalidateQueries({ queryKey: ['record-links', tableId] });
      void client.invalidateQueries({ queryKey: ['page-history', tableId] });
    },
    onError: (err: Error) => {
      if (current()) toast(err.message || say('linksWereNotRevoked'), 'error');
    },
  });
  if (!offered) return { item: null, dialog: null };
  return {
    item: (
      <DropItem className="page-actions-item is-danger" disabled={revoke.isPending} onClick={() => setAsking(true)}>
        {say('revokeLinks')}
      </DropItem>
    ),
    dialog: asking ? (
      <RevokeLinksConfirm
        tableId={tableId}
        owner={owner}
        label={label}
        onAnswer={(yes, live) => {
          setAsking(false);
          if (yes && current()) revoke.mutate(live);
        }}
      />
    ) : null,
  };
}

/** Ask before revoking, in the page's own dialog, as a verb's confirmation does. The count is read here, as it opens. */
function RevokeLinksConfirm({
  tableId,
  owner,
  label,
  onAnswer,
}: {
  tableId: string;
  owner: UpdateOwner;
  label: string;
  onAnswer: (yes: boolean, live: number) => void;
}) {
  // Keyed as the record's other section reads are, so a command that mints a link recounts (recordWriteRefresh.ts).
  const links = useQuery({
    queryKey: ['record-links', tableId, owner.key],
    queryFn: async () =>
      (await api('/api/record-links', { ...ownedBy(owner.connection), table: tableId, key: checkedRecordKey(owner.key) })) as {
        live?: unknown;
      },
    retry: false,
    // A count left from an earlier opening is not shown as this one's.
    gcTime: 0,
  });
  const live = typeof links.data?.live === 'number' ? links.data.live : undefined;
  const checking = links.isFetching;
  const answered = useRef(false);
  const answer = (yes: boolean) => {
    if (answered.current) return;
    answered.current = true;
    onAnswer(yes, live ?? 0);
  };
  return (
    <Modal className="confirm action-confirm" ariaLabel={say('revokeLinksQuestion')} onClose={() => answer(false)}>
      <h2>{say('revokeLinksQuestion')}</h2>
      <p>
        {checking
          ? say('common.checking')
          : links.isError
            ? links.error.message || say('linksWereNotRevoked')
            : live
              ? say('linksStopOpening', { count: live, label })
              : say('noOpenLinks', { label })}
      </p>
      <div className="confirm-actions">
        <Button variant="secondary" onClick={() => answer(false)}>
          {live && !checking ? say('linksAreKept') : say('common.close')}
        </Button>
        {live && !checking ? (
          <Button variant="primary" onClick={() => answer(true)}>
            {say('revokeLinks')}
          </Button>
        ) : null}
      </div>
    </Modal>
  );
}

/** A verb as a button: whether it is shown was asked once, by the bar. */
function ActionButton({
  action,
  intent,
  busy,
  hint,
  onReady,
  onClick,
}: {
  action: AppAction;
  intent: 'primary' | 'secondary' | 'quiet';
  busy: boolean;
  hint?: string;
  onReady?: () => void;
  onClick: () => void;
}) {
  return (
    <Button
      variant={intent === 'quiet' ? 'ghost' : intent}
      className="page-action"
      disabled={busy}
      title={
        action.command
          ? action.label
          : Object.entries(action.set)
              .map(([c, v]) => `${c} → ${said(typeof v === 'string' && v.startsWith('=') ? v.slice(1) : v, 'null')}`)
              .join(', ')
      }
      onClick={onClick}
      onPointerEnter={onReady}
      onFocus={onReady}
      {...(hint ? { 'aria-keyshortcuts': hint.toUpperCase() } : {})}
    >
      {action.label}
      {hint && <kbd className="key-hint">{hint.toUpperCase()}</kbd>}
    </Button>
  );
}

/** Ask before writing, in the page's own dialog. */
function Confirm({
  tableId,
  action,
  label,
  row,
  onAnswer,
}: {
  tableId: string;
  action: AppUpdateAction;
  label: string;
  row?: Readonly<Record<string, unknown>>;
  onAnswer: (yes: boolean) => void;
}) {
  const table = findTable(tableId) as TableMeta | undefined;
  const answered = useRef(false);
  const answer = (yes: boolean) => {
    if (answered.current) return;
    answered.current = true;
    onAnswer(yes);
  };
  const confirmCopy = typeof action.confirm === 'object' ? action.confirm : undefined;
  const title = confirmCopy?.title ? interpolateConfirm(confirmCopy.title, row) : `${action.label}?`;
  const body = confirmCopy?.body ? interpolateConfirm(confirmCopy.body, row) : action.final ? say('finalConfirmBody') : undefined;
  const yes = confirmCopy?.yes ?? action.submitLabel ?? action.label;
  return (
    <Modal className="confirm action-confirm" ariaLabel={title} onClose={() => answer(false)}>
      <h2>{title}</h2>
      {label && <p>{label}</p>}
      {body && <p>{body}</p>}
      <table className="confirm-diff">
        <tbody>
          {Object.entries(action.set).map(([column, value]) => (
            <tr key={column}>
              <th scope="row" title={column}>
                {columnLabel(tableId, column) ?? humanName(column)}
              </th>
              {/* An expression the server works out as it writes ('=today + 14 days') is said as written. */}
              <td>
                {typeof value === 'string' && value.startsWith('=') ? (
                  value.slice(1)
                ) : (
                  <Value
                    tableId={tableId}
                    col={
                      table?.columns.find((col) => col.name === column) ?? { name: column, type: 'TEXT', nullable: true, primaryKey: false }
                    }
                    value={value}
                    compact
                  />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="confirm-actions">
        <Button variant="secondary" onClick={() => answer(false)}>
          {dismissLabel(action.label, yes)}
        </Button>
        <Button variant="primary" onClick={() => answer(true)}>
          {yes}
        </Button>
      </div>
    </Modal>
  );
}

/**
 * An action that moves a record for a reason asks for it first, in the page's
 * own dialog. The note is written with the change, in the same update, so the
 * server can hold the move to it (appTransitions).
 */
export function ReasonForm({
  action,
  label,
  onAnswer,
}: {
  action: AppUpdateAction;
  label: string;
  onAnswer: (reason: string | null) => void;
}) {
  const [text, setText] = useState('');
  const answered = useRef(false);
  const field = useId();
  const answer = (reason: string | null) => {
    if (answered.current) return;
    answered.current = true;
    onAnswer(reason);
  };
  return (
    <Modal
      className="confirm action-confirm action-reason"
      ariaLabel={say('labelReason', { label: action.label })}
      onClose={() => answer(null)}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) answer(text.trim());
        }}
      >
        <h2>{action.label}</h2>
        <p>
          {label ? say('sayWhyFor', { label }) : say('sayWhy')}
          {say('theReasonIsKept')}
        </p>
        <label className="action-reason-label" htmlFor={field}>
          {say('reason')}
        </label>
        <textarea
          id={field}
          className="action-reason-text"
          value={text}
          required
          rows={3}
          autoFocus
          onChange={(event) => setText(event.target.value)}
        />
        <div className="confirm-actions">
          <Button variant="secondary" onClick={() => answer(null)}>
            {dismissLabel(action.label)}
          </Button>
          <Button variant="primary" type="submit" disabled={!text.trim()}>
            {action.submitLabel ?? action.label}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
