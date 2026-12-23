import { queuedCommand } from '../commandState.js';
import { commandRequest } from '../commandDelivery.js';
/**
 * A signed-in command form as a room of the App: the form the payload
 * served under its view key — served only to a role granted its command —
 * drawn in the content pane with the App's menu beside it, and submitted
 * through the signed-in command route under the visitor's own session and
 * grant, never as the public. The envelope names no record: a form's
 * command creates its rows, so the key is empty and the revision zero.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, currentEntry, renderCrumbs, state } from '@mistriwork/kit/client/core.js';
import { activeApp } from '../appState.js';
import { ownedBy } from '@mistriwork/kit/client/requestIdentity.js';
import { sessionIdentity, subscribeSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import type { CommandInputValue } from '../commandState.js';
import { formAt, type ServedForm as RoomForm } from '@mistriwork/kit/client/components/appRooms.js';
import type { AppPayloadApp } from '../../shared/appPayload.js';

/** A signed-in form as the App serves it: the whole form, which the kit's room type reads only part of. */
type ServedForm = RoomForm<AppPayloadApp>;
import { FormSurface, type FormPresentation, type FormReceipt } from './FormSurface.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { draftTransport } from './draftFormApi.js';
import { checkCommandStep } from './commandStepCheck.js';
import type { SavedFormPresentation } from './SavedFormSurface.js';
import { askedFields, servedWithheldOptions, type CommandQuestions } from './CommandFields.js';
import type { PageEntry } from '@mistriwork/kit/client/components/pageModel.js';
import { say } from '../copy/forms/components/FormRoom.js';
import type { UiCommandOutcome } from './sdk/context.js';

/** How a submission this form sent ended, for the component that opened it: never `closed`, which is the caller's word for nothing sent. */
export type FormOutcome = Exclude<UiCommandOutcome, { status: 'closed' }>;

/* The saved form is a part of its own, fetched when a form that saves each step is drawn: no first paint needs it. */
const SavedFormSurface = onDemand(() => import('./SavedFormSurface.js'), 'SavedFormSurface');

/** A signed-in form saved on every step: its draft belongs to the person (`save.owner`). */
const savesDraft = (form: ServedForm) => (form as { save?: { owner?: string } }).save?.owner !== undefined;

/** A saved form asks each step's command's inputs on its step and the submit's own on the review (formHttp.ts presentForm does the same for a public one). */
function savedPresentation(form: ServedForm): SavedFormPresentation {
  const steps = (form.steps ?? []) as unknown as Array<{ command?: { input?: FormPresentation['input'] } }>;
  return {
    ...formPresentation(form),
    input: [...steps.flatMap((step) => step.command?.input ?? []), ...form.command.input],
    steps: form.steps ?? [],
    save: { submit: form.command.input.map((field) => field.name) },
  };
}

/** The signed-in submission: the ordinary command envelope, naming no record. */
async function submitSignedInForm(
  connection: string | null | undefined,
  form: Pick<ServedForm, 'command'>,
  submission: string,
  input: CommandInputValue,
): Promise<{ receipt: FormReceipt; result: unknown } | { queued: Extract<FormOutcome, { status: 'queued' }> }> {
  const answer = (await commandRequest(
    '/api/commands/execute',
    {
      command: form.command.id,
      commandVersion: form.command.version,
      key: {},
      expectedVersion: 0,
      idempotencyKey: submission,
      input,
      ...ownedBy(connection),
    },
    form.command.offline,
  )) as { receiptId: string; status: string; result?: unknown };
  const queued = queuedCommand(answer);
  if (queued) return { queued };
  if (answer?.status !== 'applied' || !answer.receiptId) throw new Error();
  const reference = answer.result && typeof answer.result === 'object' ? (answer.result as { reference?: unknown }).reference : undefined;
  /* What the handler said it did ("Posted 55 rent charges for October 2026."): the page is the only place a person who
     ran it learns whether it did anything, and "Received" alone cannot tell a run that posted from one that found nothing to. */
  const said = answer.result && typeof answer.result === 'object' ? (answer.result as { message?: unknown }).message : undefined;
  return {
    result: answer.result,
    receipt: {
      ...(typeof reference === 'string' && reference.trim() ? { reference } : {}),
      ...(typeof said === 'string' && said.trim() ? { message: said.trim() } : {}),
      receipt: { id: answer.receiptId, status: answer.status },
    },
  };
}

/** What the surface draws of a served form: its words, inputs and steps. */
export function formPresentation(form: ServedForm): FormPresentation {
  return {
    id: form.id,
    label: form.label,
    input: form.command.input,
    ...(form.description === undefined ? {} : { description: form.description }),
    ...(form.steps === undefined ? {} : { steps: form.steps }),
    ...(form.style === undefined ? {} : { style: form.style }),
    ...(form.note === undefined ? {} : { note: form.note }),
    ...(form.review === false ? { review: false as const } : {}),
    ...(form.submitLabel === undefined ? {} : { submitLabel: form.submitLabel }),
    ...(form.done === undefined ? {} : { done: form.done }),
    // What an address (or `openForm(view, prefill)`) may start filled: without it a signed-in form starts blank whatever it is given.
    ...((form as { prefillable?: string[] }).prefillable ? { prefillable: (form as { prefillable?: string[] }).prefillable } : {}),
    ...((form as { given?: string[] }).given ? { given: (form as { given?: string[] }).given } : {}),
    ...((form as { asks?: string[] }).asks ? { asks: (form as { asks?: string[] }).asks } : {}),
    ...((form as { inputs?: FormPresentation['inputs'] }).inputs
      ? { inputs: (form as { inputs?: FormPresentation['inputs'] }).inputs }
      : {}),
  };
}

export function FormRoom({ entry }: { entry: PageEntry }) {
  const app = activeApp();
  const form = app ? formAt(app, entry.pageId) : undefined;
  useEffect(() => {
    /* A form reached by pasted link painted its crumb before this room
       could say its name. Same correction the dashboard makes. */
    if (form && currentEntry() === entry && entry.label !== form.label) {
      entry.label = form.label;
      renderCrumbs();
    }
  }, [form, entry]);
  if (!app || !form) return <p className="note">{say('noFormCalledInThisApp', { pageId: entry.pageId })}</p>;
  return <FormBody form={form} appName={app.name} />;
}

/** The form itself, for its room, for a home that names it, and over the page a component opened it from (FormDialog.tsx). */
export function FormBody({
  form,
  appName,
  prefill,
  initial,
  onDismiss,
  onOutcome,
  onReceipt,
  at,
}: {
  form: ServedForm;
  appName: string;
  /** A saved form's step to open at, as a page asked (`useForm(...).goTo`). */
  at?: string;
  /** A saved form's receipt as it landed: its reference and status, which a page's `useForm` resolves with. */
  onReceipt?: (receipt: FormReceipt) => void;
  /** Where it starts, as a query string, when it is not drawn at its own address. */
  prefill?: string;
  /** Where it starts, as a component gave it: every input, over what the command prepared. */
  initial?: Readonly<Record<string, unknown>>;
  /** Drawn over a page: back to it, from Cancel or from Done once received. */
  onDismiss?: () => void;
  /** Told how each submission ended, so a component that opened the form can resolve with it once the form closes. */
  onOutcome?: (outcome: FormOutcome) => void;
}) {
  const identity = useSyncExternalStore(subscribeSessionIdentity, sessionIdentity, sessionIdentity);
  const client = useQueryClient();
  const connection = state.activeConnection as string | null;
  /* A command that starts its form (`initial()`, `default: me`) is prepared as the form opens, over no
     record: the key is empty, as its submission's is, and one that asks questions defined in rows
     reads them (G40). The form waits for it, so nothing the reader types is overwritten when it lands. */
  const prepares = !form.error && form.command.prepares === true;
  const prepared = useQuery({
    queryKey: ['form-prepare', identity.epoch, connection, form.command.id, form.command.version],
    retry: false,
    staleTime: 0,
    gcTime: 0,
    enabled: prepares,
    queryFn: async (): Promise<{
      initial: Record<string, unknown>;
      questions?: CommandQuestions;
      withheld?: string[];
      when?: Record<string, string>;
      withheldOptions?: Record<string, (string | number)[]>;
    }> => {
      const result = await api('/api/commands/prepare', {
        ...ownedBy(connection),
        command: form.command.id,
        commandVersion: form.command.version,
        key: {},
      });
      const initial = result?.initial && typeof result.initial === 'object' && !Array.isArray(result.initial) ? result.initial : {};
      // Its questions defined in rows, as the server read them for this reader.
      const questions = result?.defined && typeof result.defined === 'object' ? (result.defined as CommandQuestions) : undefined;
      // The inputs the tenant's profile does not ask, and what is left of the rest to judge over the draft.
      const withheld = Array.isArray(result?.withheld) ? (result.withheld as unknown[]).filter((name) => typeof name === 'string') : [];
      const when = result?.when && typeof result.when === 'object' ? (result.when as Record<string, string>) : undefined;
      // The options the tenant's profile does not offer.
      const withheldOptions = servedWithheldOptions(result?.withheldOptions);
      return {
        initial,
        ...(questions ? { questions } : {}),
        ...(withheld.length ? { withheld } : {}),
        ...(when ? { when } : {}),
        ...(withheldOptions ? { withheldOptions } : {}),
      };
    },
  });
  const draft = useMemo(() => {
    if (!savesDraft(form)) return undefined;
    const transport = draftTransport(connection, form as unknown as Parameters<typeof draftTransport>[1], onOutcome);
    return {
      ...transport,
      async submit(key: string, input: CommandInputValue, version: string) {
        const receipt = await transport.submit(key, input, version);
        if (receipt.receipt.status === 'queued') return receipt;
        // What the form created shows in every list that reads it.
        void client.invalidateQueries();
        onOutcome?.({ status: 'applied' });
        onReceipt?.(receipt);
        return receipt;
      },
    };
    // `onOutcome` and `onReceipt` are the opener's callbacks and is read when the submit lands, not a reason to read the draft again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, connection, client]);
  if (form.error) return <p className="note">{form.error}</p>;
  if (draft) {
    return (
      <SavedFormSurface
        key={form.id}
        form={savedPresentation(form)}
        appName={appName}
        draft={draft}
        {...(at === undefined ? {} : { at })}
        {...(onDismiss ? { onDismiss } : {})}
      />
    );
  }
  /* Only a form that never opened is replaced by the refusal. It is asked again after any write and as a dropped network
     returns, and one of those failing took the open form with it, the answers typed so far or the receipt just given. */
  if (prepares && prepared.error && !prepared.data) return <p className="note">{prepared.error.message}</p>;
  if (prepares && !prepared.data) return <p className="note" aria-busy="true" />;
  const presented = formPresentation(form);
  return (
    <FormSurface
      key={form.id}
      form={prepares ? { ...presented, input: [...askedFields(presented.input, prepared.data)] } : presented}
      appName={appName}
      again={!onDismiss}
      inDialog={Boolean(onDismiss)}
      connection={connection ?? undefined}
      held={{ command: form.command.id, ...(connection ? { connection } : {}) }}
      identityEpoch={identity.epoch}
      // Its submission names no record (submitSignedInForm), so a refusal reads for the answers.
      recordless
      {...(prepared.data || initial ? { initial: { ...prepared.data?.initial, ...initial } } : {})}
      {...(prepared.data?.questions ? { questions: prepared.data.questions } : {})}
      {...(prefill === undefined ? {} : { prefill })}
      {...(onDismiss ? { onDismiss } : {})}
      checkStep={(_step, input, names) => checkCommandStep(connection, form.command, names, input)}
      submit={async (submission, input) => {
        /* Said once per send. An answer that never said whether it ran is `unknown`, and its `check` sends the same
           submission again: the server answers a run it already has with its receipt, so it never runs twice. */
        const attempt = async (): Promise<{ outcome: FormOutcome; receipt?: FormReceipt; error?: unknown }> => {
          try {
            const sent = await submitSignedInForm(connection, form, submission, input);
            if ('queued' in sent)
              return {
                outcome: sent.queued,
                receipt: { receipt: { id: sent.queued.queueId, status: 'queued' }, message: sent.queued.message },
              };
            // What the form created shows in every list that reads it.
            void client.invalidateQueries();
            return {
              receipt: sent.receipt,
              outcome: { status: 'applied', ...(sent.result !== undefined ? { output: sent.result } : {}) },
            };
          } catch (error) {
            const failure = error as Error & { outcome?: unknown };
            if (failure.outcome === 'not_applied') return { error, outcome: { status: 'refused', message: failure.message } };
            const check = async () => (await attempt()).outcome;
            return { error, outcome: { status: 'unknown', message: say('notConfirmed', { label: form.label }), check } };
          }
        };
        const sent = await attempt();
        onOutcome?.(sent.outcome);
        if (sent.receipt) return sent.receipt;
        throw sent.error;
      }}
    />
  );
}
