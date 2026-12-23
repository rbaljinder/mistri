/**
 * A command form, drawn: one form running one command. The same surface
 * draws a public form — the whole page, in the App's name and dress, for
 * anyone — and a signed-in form, a room of the App with its menu beside
 * it; what differs is who submits (the `submit` the host passes) and,
 * signed in, the reference inputs a directory may fill. With steps it is a
 * stepper, each step checked by the same rules before it is left — a step
 * may name a group, which is then a section of that step; without, one
 * page. Either way the whole is submitted once under a submission key held
 * in memory: a retry after a lost answer replays the same receipt, and
 * nothing typed is ever written to browser storage.
 */
import { say as outcomeWords } from '../copy/forms/components/outcomeModel.js';
import { personFacing } from '@mistriwork/kit/client/audience.js';
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AppCommandField } from '../../shared/command.js';
import { fileGoingFor } from '../heldFileNames.js';
import type { FormStep, FormStyle } from '../../shared/formRules.js';
import type { AppIconName } from '@mistriwork/engine/shared/appIcons.js';
import type { CommandInputValue } from '../commandState.js';
import type { DraftRule } from '../../shared/commandDraft.js';
import {
  CommandFields,
  filesStillGoing,
  goingWords,
  CommandLive,
  asksDraftLogic,
  builtInInputName,
  blankCommandValues,
  commandInput,
  commandPathLabel,
  commandProblems,
  draftHidden,
  draftLogic,
  prefilledCommandValues,
  type CommandQuestions,
  type CommandValues,
  type Lay,
} from './CommandFields.js';
import { commandFieldAt } from '../../shared/commandInput.js';
import { COMMAND_REFUSAL_MESSAGES, type CommandRefusalCode } from '../../shared/commandRefusals.js';
import { onDemand, useArrived } from '@mistriwork/kit/client/components/onDemand.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/kit/client/components/Icon.js';
import { armLeaveGuard } from './formLeaveGuard.js';
import { IntakeNote } from './IntakeNote.js';
import { answered, maskedLast4, sensitiveText, stepSaid, type NameOf } from './reviewValues.js';
import { knownReferenceName } from './referenceNames.js';
import './FormSurface.css';
import { CommandOutcome } from './CommandOutcome.js';
import { fieldWord, refusalNext, unknownNext, type FieldWord, type Outcome } from './outcomeModel.js';
import type { HeldTarget } from './HeldFiles.js';
import { ReviewValue, type ReviewSource } from './ReviewValue.js';
import { say } from '../copy/forms/components/FormSurface.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { shellById, shellQuery, shellRoot } from '@mistriwork/kit/client/shellHost.js';
import { appWord, holdAppWords } from '@mistriwork/kit/client/messages.js';
import { LanguageSwitch, type PublicLanguages } from './LanguageSwitch.js';
import type { ChallengeWidget, FormGuard, GuardHandle } from './PublicGuard.js';

/* The stepper, its parts and the intake style's sheets are a chunk fetched for a form with steps, never by a public
   page whose form has none (the landing, sign-in, a one-page form). A step's row of fields stands in Columns, which
   comes with the stepper, so a step is never drawn without it. Neither is imported here: what a part loaded on
   demand uses of a module the first page reaches is drawn into the first page's chunk. */
const stepping = () => import('@mistriwork/kit/client/components/MultiStepForm.js');
const Columns = onDemand(() => import('@mistriwork/ui/FormParts.js'), 'Columns');
/* A public form's guard — its decoy and, where the App names one, its human check (PublicGuard.tsx) — fetched only
   by a public form, so neither a signed-in page nor a first paint carries it. */
export const PublicGuard = onDemand(() => import('./PublicGuard.js'), 'PublicGuard', { quiet: true });
const MultiStepForm = onDemand(() => Promise.all([stepping(), Columns.ready()]).then(([module]) => module), 'MultiStepForm');

/**
 * Everything a form asks beyond the fields every form has, fetched before it is first drawn, so a public form's
 * first frame is whole: the stepper (and the intake style's sheets) for a form with steps, the draft's logic for a
 * `when` or a rule, the live lines for a number that has them. A form asking none of these fetches nothing.
 */
export async function formArrives(
  form: Pick<FormPresentation, 'input' | 'steps' | 'style' | 'rules' | 'challenge' | 'components' | 'messages' | 'words'>,
): Promise<void> {
  /* A public form has no App shell to hold the App's words for the platform's; an App's form keeps its shell's. */
  if (form.words) holdAppWords(form.words);
  const fields = form.input ?? [];
  const lives = (list: readonly AppCommandField[]): boolean =>
    list.some(
      (field) => ((field.type === 'number' || field.type === 'money') && !!field.live) || (field.type === 'group' && lives(field.fields)),
    );
  /* A field drawn as a column's format is (stars, a scan, a color) asks the platform's own input, from its own chunk. */
  const ownInputs = (list: readonly AppCommandField[]): boolean =>
    list.some((field) => builtInInputName(field) !== undefined || (field.type === 'group' && ownInputs(field.fields)));
  await Promise.all([
    form.steps
      ? MultiStepForm.ready().then(() => (form.style === 'intake' ? stepping().then((module) => module.loadIntakeStyle()) : undefined))
      : undefined,
    asksDraftLogic(fields, form.rules) ? draftLogic.ready() : undefined,
    lives(fields) ? CommandLive.ready() : undefined,
    form.challenge ? PublicGuard.ready() : undefined,
    // The App's own input components it draws: where they are served, for the kit's slot; their code comes as drawn.
    (form.components && Object.keys(form.components).length) || ownInputs(fields)
      ? import('./sdk/publicInputs.js').then(({ installPublicInputs }) => installPublicInputs(form.components ?? {}, form.messages))
      : undefined,
  ]).catch(() => {});
}

export type { CommandValues } from './CommandFields.js';

/** What the surface draws: a form's words, the inputs it asks, and its steps when it has them. */
export interface FormPresentation {
  id: string;
  label: string;
  description?: string;
  input: AppCommandField[];
  steps?: FormStep[];
  /** How the steps are drawn: the stepper (the default) or the intake style. */
  style?: FormStyle;
  /** Intake: the quiet line over the progress bar. */
  note?: { icon?: AppIconName; text: string };
  /** Intake: `false` leaves the review out; absent, the last page reviews every answer, editable. */
  review?: false;
  submitLabel?: string;
  /** The receipt's words; `reference: false` and `home: false` leave out the reference and the way back to the App. */
  done?: { title?: string; description?: string; reference?: false; home?: false };
  /** The inputs a link's address may start filled. */
  prefillable?: string[];
  /** The inputs the link supplies: read from the address like `prefillable`, never drawn, sent and judged by the command. */
  given?: string[];
  /** The inputs it asks, when it names them (`asks`): the rest are not drawn, and are sent with their default. */
  asks?: string[];
  /** The inputs drawn by the App's own input components, by the form (`inputs`); a field may name its own (`input`). */
  inputs?: Readonly<Record<string, { id: string }>>;
  /** A public form: where each input component it draws is served (http/formRoutes.ts), loaded as it is drawn. */
  components?: Readonly<Record<string, { href: string; css?: string }>>;
  /** Beside them, the App's catalog in the visitor's words, for their `useMessage` (commands/formHttp.ts publicFormParts). */
  messages?: Readonly<Record<string, readonly unknown[]>>;
  /** The platform's form words the App's catalog says in the visitor's language (`mistri.*`, kit `appWord`). */
  words?: Readonly<Record<string, string>>;
  /** A public form of an App with two catalogs or more: its languages, for the switch at the page's foot (LanguageSwitch.tsx). */
  languages?: PublicLanguages;
  /** Saved on every step (SavedFormSurface.tsx): the inputs the submit itself asks, on the review. */
  save?: { submit: string[] };
  /** The command's rules over the draft: each is said at its field on the step that asks the last field it names. */
  rules?: readonly DraftRule[];
  /** A public form's human check (`auth.challenge`): the provider's widget, drawn in its slot (PublicGuard.tsx). */
  challenge?: ChallengeWidget;
}
/** What a submission answers: the handler's reference when it gave one, and the receipt. */
export interface FormReceipt {
  reference?: string;
  /** What the command's own result said it did, where it said one: shown in place of the form's static description. */
  message?: string;
  receipt: { id: string; status: string };
}
type SubmitForm = (submission: string, input: CommandInputValue, guard?: FormGuard) => Promise<FormReceipt>;

export async function submitPublicForm(
  id: string,
  submission: string,
  input: CommandInputValue,
  via?: string,
  guard: FormGuard = {},
  locale?: string,
): Promise<FormReceipt> {
  // `via` is the intake address the page was published with (a tenant App's);
  // the server alone decides what it means, and an ordinary App ignores it.
  // `locale` is the visitor's pick of language, named as the form's read names it (publicForm.js `pickedLanguage`):
  // the command's `ctx.locale` is the language the form was said in.
  const query = [via && `via=${encodeURIComponent(via)}`, locale && `locale=${encodeURIComponent(locale)}`].filter(Boolean).join('&');
  let res: Response;
  try {
    res = await fetchServer(`/api/forms/${encodeURIComponent(id)}${query ? `?${query}` : ''}`, {
      method: 'POST',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', ...(guard.challenge ? { 'x-mistri-challenge': guard.challenge } : {}) },
      body: JSON.stringify({ input, submission, ...(guard.trap ? { trap: guard.trap } : {}) }),
    });
  } catch {
    // No answer at all: "Failed to fetch", or the timeout's abort, is the browser's sentence, not the visitor's.
    throw new Error(appWord('mistri.refusal.unreachable', say('couldNotReach')));
  }
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    /* the status is the answer */
  }
  if (res.ok && typeof data.reference === 'string') return data as unknown as FormReceipt;
  const retryAfter = Number(res.headers.get('retry-after') ?? data.retryAfter);
  throw Object.assign(
    new Error(
      String(
        data.message ||
          data.error ||
          appWord('mistri.refusal.failed', say('theFormCouldNotBeSubmitted', { status: res.status }), { status: res.status }),
      ),
    ),
    {
      status: res.status,
      code: typeof data.code === 'string' ? data.code : undefined,
      field: typeof data.field === 'string' ? data.field : undefined,
      retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    },
  );
}

export interface Failure {
  message: string;
  code?: string;
  field?: string;
  retryAfter?: number;
  status?: number;
}

/* The platform's fixed refusals, in a visitor's words. Those are written for
   an integrator reading the API ("The command input is invalid."); a form is
   read by the person filling it in. A code whose fixed words already read so
   (sign in, the account changed) keeps them; a handler's own reason is never
   replaced — it is the one sentence written for this reader. */
const REFUSED: Partial<Record<CommandRefusalCode, () => string>> = {
  invalid_input: () => appWord('mistri.refusal.invalidInput', say('refusedInvalidInput')),
  command_version_mismatch: () => appWord('mistri.refusal.version', say('refusedVersion')),
  not_found: () => appWord('mistri.refusal.notFound', say('refusedNotFound')),
  ineligible_state: () => appWord('mistri.refusal.ineligible', say('refusedIneligible')),
  forbidden: () => appWord('mistri.refusal.forbidden', say('refusedForbidden')),
  idempotency_conflict: () => appWord('mistri.refusal.keyReused', say('refusedKeyReused')),
  duplicate_record: () => appWord('mistri.refusal.duplicate', say('refusedDuplicate')),
  stale_record: () => appWord('mistri.refusal.stale', say('refusedStale')),
  cancelled: () => appWord('mistri.refusal.cancelled', say('refusedCancelled')),
  temporarily_unavailable: () => appWord('mistri.refusal.unavailable', say('refusedUnavailable')),
  row_locked: () => appWord('mistri.refusal.locked', say('refusedLocked')),
  invalid_result: () => appWord('mistri.refusal.unavailable', say('refusedUnavailable')),
};

/** What a refusal says, twice over: `beside` its field when there is one, and `alone` on the form's own line, naming where. */
interface FormRefusal {
  field?: string;
  beside: string;
  alone: string;
}

/**
 * What the person reads for a refusal. A field the server names is said as
 * the form's own rules say it, where they find the same problem — the server
 * read it by the same rules; where they do not (the handler's own check), a
 * box left unchecked is asked to be checked, and any other answer to be
 * looked at again. Away from its field the sentence says where the field is:
 * its label, its section and row. A wait is said as a wait, a dropped
 * connection as one, never the browser's words for it.
 */
export function formRefusal(failure: Failure, fields: readonly AppCommandField[], values: CommandValues = {}): FormRefusal {
  if (failure.status === 429) {
    const retryAfter = failure.retryAfter ?? 60;
    const said = appWord('mistri.refusal.tooMany', say('tooManySubmissionsFromThisAddress', { retryAfter }), { retryAfter });
    return { beside: said, alone: said };
  }
  const code = failure.code as CommandRefusalCode | undefined;
  const fixed = code !== undefined && Object.hasOwn(COMMAND_REFUSAL_MESSAGES, code) && failure.message === COMMAND_REFUSAL_MESSAGES[code];
  const where = failure.field ? commandPathLabel(fields, failure.field) : undefined;
  if (failure.field && where) {
    const names = new Set(fields.map((field) => field.name));
    const own = commandProblems(fields, Object.fromEntries(Object.entries(values).filter(([name]) => names.has(name))))[failure.field];
    const field = commandFieldAt(fields, failure.field);
    const unchecked = field?.type === 'boolean' && field.as !== 'buttons' && values[failure.field] !== true;
    const beside =
      own ??
      (!fixed
        ? failure.message
        : unchecked
          ? appWord('mistri.form.checkBox', say('checkThisBoxTo'))
          : appWord('mistri.form.notAccepted', say('thisAnswerWasNot')));
    // A sentence that already names its field is not prefixed with the name again.
    return { field: failure.field, beside, alone: field && beside.includes(field.label) ? beside : `${where}: ${beside}` };
  }
  const said = fixed ? (REFUSED[code]?.() ?? failure.message) : failure.message;
  return { beside: said, alone: said };
}

/**
 * A failed send as the outcome view reads it (outcomeModel.ts): no answer, or a server fault with no refusal code,
 * is unknown — the submission key makes a second send a read of what was kept, never a second record; anything
 * else is a refusal in its own words, with the way on by its code. A form that names no record (`submission`: a public
 * door, or a signed-in form over no record) has nothing to refresh, so its way on reads for the answers; a form over a
 * record keeps the record's wording.
 */
export function formFailureOutcome(failure: Failure, said: string, fieldLabel?: FieldWord, submission = false): Outcome {
  if (failure.status === undefined || (failure.status >= 500 && !failure.code)) return { state: 'unknown', said, next: unknownNext() };
  return { state: 'refused', said, next: refusalNext(failure.status === 429 ? 'rate_limited' : failure.code, fieldLabel, submission) };
}

/** The field a refusal names, as the sentence "Change … and send again" says it. */
const refusedWord = (fields: readonly AppCommandField[], path: string): FieldWord | undefined => {
  const label = commandPathLabel(fields, path);
  return label === undefined
    ? undefined
    : fieldWord(
        label,
        fields.find((field) => field.name === path.split(/[.[]/)[0]),
      );
};

/** The top-level names a set of fields draws: whether a refusal's field is on screen is whether its root is one. */
export const drawsField = (fields: readonly AppCommandField[], path: string | undefined): boolean =>
  path !== undefined && fields.some((field) => field.name === path.split(/[.[]/)[0]);

/**
 * Where a form starts: blank, or — from a link that fills some in, as a car's
 * page does (`?stock_ref=FC-1049`) — those inputs set. Only the inputs the
 * form names `prefillable` are read, and only as typed text: the command
 * checks them as it checks anything typed, and the reader sees them and may
 * change them. Anything else in the address is ignored, and a form that
 * names none starts blank whatever its address says.
 */
export function startingValues(
  fields: readonly AppCommandField[],
  allowed: readonly string[] = [],
  search = typeof window === 'undefined' ? '' : window.location.search,
  initial: Readonly<Record<string, unknown>> = {},
): CommandValues {
  const params = new URLSearchParams(search);
  // What the server prepared starts the form; the address's own words stand over it.
  const given: Record<string, unknown> = { ...initial };
  for (const field of fields) {
    if (!allowed.includes(field.name) || field.type === 'group' || field.type === 'boolean') continue;
    const value = params.get(field.name);
    if (value !== null && value.length <= 4000) given[field.name] = value;
  }
  return Object.keys(given).length ? prefilledCommandValues(fields, given) : blankCommandValues(fields);
}

/** The top-level field a path belongs to: `trade_ins[1].stock` is `trade_ins`'s. */
const rootOf = (path: string) => path.split(/[.[]/)[0];

const REVIEW = '#review';

/** A review lists what was answered, and what had to be: a question that could be left empty and was is left out. */
export const shownOnReview = (field: AppCommandField, value: unknown) => answered(value) || ('required' in field && !!field.required);

export function FormSurface({
  form,
  appName,
  submit,
  connection,
  visitor,
  held,
  identityEpoch = 0,
  again = false,
  prefill,
  initial,
  questions,
  onDismiss,
  homeHref,
  review = false,
  unsentLabel,
  attempt,
  inDialog = false,
  headingLevel = 1,
  checkStep,
  cursor,
  draft,
  recordless = false,
}: {
  form: FormPresentation;
  appName: string;
  submit: SubmitForm;
  /** Optional placed-operation owner, loaded only by a placed public form. */
  attempt?: {
    submission: string;
    values?: CommandValues;
    receipt?: FormReceipt;
    locked: boolean;
    recovery?: ReactNode;
    capture(values: CommandValues): void;
  };
  /** A public form with steps: a last step reviewing every answer from this page's memory, and leaving guarded until it is sent.
      An intake form decides this itself (its own `review`, on unless it says false), signed in or not. */
  review?: boolean;
  /** Localized reminder for an in-memory form. Omit when the host saves drafts. */
  unsentLabel?: string;
  /** Drawn in a dialog: the step's title is the dialog's heading and the actions stay at its foot. */
  inDialog?: boolean;
  /** Drawn inside a page that has its own h1 (a page's `<Steps>`): 2, and the step's title and the receipt's heading
      are h2s under it rather than a second h1. */
  headingLevel?: 1 | 2;
  /** The server's word on the steps so far, asked once the page's own check of a step passes: field path → what is
      wrong with it. A step with a problem marks its fields and does not go on. */
  checkStep?: (stepId: string, input: CommandInputValue, names: readonly string[]) => Promise<Record<string, string> | undefined>;
  /** A stepped form whose step its host holds (a page's `<Steps>`, in its address): the step drawn, and each move,
      which the host writes. A refusal about a field on another step moves there too, with the refusal's words, so
      the host can say which step holds it; the form's own line is left for what no step holds. */
  cursor?: { step: number; onStep(index: number, refusal?: string): void };
  /** What was typed, kept by the host while the form is away (a page's `<Steps>`, in memory): where the form starts,
      and each change as it is made. */
  draft?: { values?: CommandValues; keep(values: CommandValues): void };
  /** Signed in, its command names no record (a form's own page, a page's `<Steps>` over none): a refusal has no record
      to refresh to, so its way on reads for the answers, as a public form's does. */
  recordless?: boolean;
  /** Where the form starts, as a query string. The form's own page reads the
      address it was opened at; a form drawn over a record (FormDialog) is
      handed the same string instead, so both routes start the same way. */
  prefill?: string;
  /** A signed-in form's prepared starting values (`initial()`, `default: me`), under the address's own. */
  initial?: Readonly<Record<string, unknown>>;
  /** A signed-in form's questions defined in rows, as its prepare read them (`field.defined`). */
  questions?: CommandQuestions;
  /** Signed in: the connection a reference input's choices are read from. */
  connection?: string;
  /** A public form's App (and its intake address), where a reference input's choices are read signed out. */
  visitor?: { app: string; via?: string };
  /** Where a files or signature input's files are held as they are sent: the command's, or this public form's. */
  held?: HeldTarget;
  identityEpoch?: number;
  /** Offer the form again after a receipt: a signed-in desk's next entry, never a public applicant's second application. */
  again?: boolean;
  /** Drawn in a dialog over the page the reader came from: Cancel beside the submit, and Done once received, each back to it. */
  onDismiss?: () => void;
  /** A public page's way back once received: the App's home, said as a quiet "Back to <App>" under the receipt. A function
      is asked once the form is received, and a link is drawn only if it answers one (publicHomeLink.ts). */
  homeHref?: string | (() => Promise<string | undefined>);
}) {
  const id = useId();
  const fields = form.input;
  /* A rule is judged in the browser once the draft's logic is here (CommandFields.tsx); a `when` waits in CommandFields. */
  useArrived(draftLogic, !!form.rules?.length);
  const byName = useMemo(() => new Map(fields.map((field) => [field.name, field])), [fields]);
  const [values, setValues] = useState<CommandValues>(
    () =>
      attempt?.values ??
      draft?.values ??
      startingValues(fields, [...(form.prefillable ?? []), ...(form.given ?? [])], attempt?.locked ? '' : prefill, initial),
  );
  /* What the form asks: every input but those the link supplies, which are sent as they came and judged by the command
     alone. A link that left one out is refused on the form's own line, as no field on screen holds it. */
  const drawn = useMemo(
    () => fields.filter((field) => !form.given?.includes(field.name) && (!form.asks || form.asks.includes(field.name))),
    [fields, form.given, form.asks],
  );
  useEffect(() => draft?.keep(values), [values]);
  useEffect(() => {
    if (form.words) holdAppWords(form.words);
    const lang = form.languages?.locale;
    if (lang) {
      shellRoot().lang = lang;
      const skip = shellQuery('.skip-link');
      if (skip) skip.textContent = appWord('mistri.skipToContent', skip.textContent ?? '');
    }
  }, [form.languages?.locale, form.words]);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState('');
  /* How a send ended, when it ended in the form's own line: a check of the form before sending has no outcome. */
  const [outcome, setOutcome] = useState<Outcome | undefined>(undefined);
  /* A public form's guard (PublicGuard.tsx), held while it is drawn. */
  const guarded = useRef<GuardHandle | undefined>(undefined);
  /* The server asks the human check of a public file hold as of the submission (stagedFileHttp.ts), so each file takes
     a token from the same guard the submit does. */
  const heldBy = useMemo<HeldTarget | undefined>(() => {
    if (!held || !('form' in held) || !visitor || !form.challenge) return held;
    return {
      ...held,
      guard: {
        async take() {
          const taken = guarded.current?.take() ?? {};
          return (taken instanceof Promise ? await taken : taken).challenge;
        },
        reset: () => guarded.current?.reset(),
      },
    };
  }, [held, visitor, form.challenge]);
  const [pending, setPending] = useState(false);
  const [submittedReceipt, setReceipt] = useState<FormReceipt | null>(null);
  const [home, setHome] = useState<string | undefined>(typeof homeHref === 'string' ? homeHref : undefined);
  useEffect(() => {
    if (typeof homeHref !== 'function' || !submittedReceipt) return;
    let live = true;
    void homeHref().then((href) => live && setHome(href));
    return () => {
      live = false;
    };
  }, [submittedReceipt]);
  const receipt = attempt?.receipt ?? submittedReceipt;
  const surface = useRef<HTMLElement>(null);
  const focusIntent = useRef<'invalid' | 'first' | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const requestFocus = (intent: 'invalid' | 'first') => {
    focusIntent.current = intent;
    setFocusRequest((before) => before + 1);
  };
  useEffect(() => {
    if (pending) return;
    const root = surface.current;
    if (receipt) {
      root?.querySelector<HTMLElement>(`[id="${id}-done"]`)?.focus({ preventScroll: true });
      return;
    }
    const intent = attempt?.recovery ? 'invalid' : focusIntent.current;
    if (!intent) return;
    focusIntent.current = null;
    const controls = 'input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), select:not(:disabled), button:not(:disabled)';
    const invalid = root?.querySelector<HTMLElement>('[aria-invalid="true"]');
    const target =
      intent === 'first'
        ? root?.querySelector('.command-fields')?.querySelector<HTMLElement>(controls)
        : invalid?.matches(controls)
          ? invalid
          : invalid?.querySelector<HTMLElement>(controls);
    // Off-step server errors still have a reachable summary; the stepper owns its own validation focus.
    // Focus never moves the page on its inline axis (rule 10); an invalid field is then brought into view vertically only.
    const destination = target ?? root?.querySelector<HTMLElement>('.form-page-failure:not([hidden])');
    destination?.focus({ preventScroll: true });
    if (intent === 'invalid') destination?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [focusRequest, receipt, pending, Boolean(attempt?.recovery)]);
  /* One key for one filling-in. A second click after a lost answer carries
     the same key, so the server answers with the same receipt instead of a
     second submission. In memory only. */
  const submission = useRef(attempt?.submission ?? crypto.randomUUID());
  const stepFields = (step: FormStep): AppCommandField[] => step.fields.flatMap((name) => byName.get(name) ?? []);
  const intake = form.style === 'intake' && !!form.steps;
  // An intake form decides its review itself; the stepper's is the public host's to ask for.
  const reviewing = !!form.steps && (intake ? form.review !== false : review);
  const steps = useMemo(
    () =>
      form.steps && reviewing
        ? [
            ...form.steps,
            intake
              ? {
                  id: REVIEW,
                  label: appWord('mistri.form.review', say('review')),
                  fields: [],
                  title: appWord('mistri.form.reviewTitle', say('reviewTitle')),
                  lead: appWord('mistri.form.reviewLead', say('reviewLead')),
                }
              : { id: REVIEW, label: appWord('mistri.form.review', say('review')), fields: [] },
          ]
        : form.steps,
    [form.steps, reviewing, intake],
  );
  const [current, setCurrent] = useState(0);
  const blankGroupJson = useMemo(() => {
    const map = new Map<string, string>();
    for (const field of fields) {
      if (field.type === 'group') map.set(field.name, JSON.stringify(blankCommandValues([field])[field.name]));
    }
    return map;
  }, [fields]);
  /* Once anything is typed, leaving asks first, until the receipt: what was
     typed lives in this page alone, and a reload loses it. */
  const holds = (field: AppCommandField | undefined, value: unknown): boolean =>
    field?.type === 'group'
      ? JSON.stringify(value) !== blankGroupJson.get(field.name)
      : field?.type === 'lines'
        ? // A grid's blank line is where it starts; a line with anything in it is typed.
          Array.isArray(value) && value.some((row) => Object.values((row as { values?: object }).values ?? {}).some(Boolean))
        : value !== undefined && value !== null && value !== '' && value !== false && !(Array.isArray(value) && !value.length);
  const [touched, setTouched] = useState(false);
  const hasAnswers =
    (reviewing || !!unsentLabel) && !receipt && Object.entries(values).some(([name, value]) => holds(byName.get(name), value));
  const typed = reviewing && hasAnswers;
  /* A sensitive answer on the review shows its last four; Change asks for it again. The names asked for again. */
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  /* The review's steps opened by their Change, to be answered again in place. */
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => (typed ? armLeaveGuard(() => setValues(blankCommandValues(fields))) : undefined), [typed]);

  /** Mark every problem in these fields, groups and rows included, and clear what they no longer have. */
  const check = (checked: readonly AppCommandField[]): boolean => {
    const names = new Set(checked.map((field) => field.name));
    const found = commandProblems(checked, Object.fromEntries(Object.entries(values).filter(([name]) => names.has(name))), questions, {
      whole: { fields, values },
      ...(form.rules ? { rules: form.rules } : {}),
    });
    // A needed file that has not arrived yet is on its way, not missing.
    for (const path in found) if (fileGoingFor(id, path)) found[path] = goingWords();
    setProblems((before) => ({ ...Object.fromEntries(Object.entries(before).filter(([path]) => !names.has(rootOf(path)))), ...found }));
    if (!form.steps && Object.keys(found).length) requestFocus('invalid');
    return Object.keys(found).length === 0;
  };

  const change = (lay: Lay<CommandValues>, path: string) => {
    if (attempt?.locked) return;
    if (unsentLabel) setTouched(true);
    setValues(lay);
    // The file waited for is here.
    setFailure((before) => (before === goingWords() ? '' : before));
    // A changed field, or a group whose rows moved, drops what was said about it and everything under it.
    setProblems((before) => {
      const prefixDot = `${path}.`;
      const prefixBracket = `${path}[`;
      let hit = false;
      for (const problem in before) {
        if (problem === path || problem.startsWith(prefixDot) || problem.startsWith(prefixBracket)) {
          hit = true;
          break;
        }
      }
      if (!hit) return before;
      const kept: Record<string, string> = {};
      for (const problem in before) {
        if (problem !== path && !problem.startsWith(prefixDot) && !problem.startsWith(prefixBracket)) {
          kept[problem] = before[problem]!;
        }
      }
      return kept;
    });
  };

  const complete = async () => {
    if (pending || attempt?.locked) return;
    setFailure('');
    setOutcome(undefined);
    // What was sent now would go without the file on its way, and nobody would be told.
    const going = filesStillGoing(id);
    if (going) {
      setFailure(going);
      return;
    }
    let input: CommandInputValue;
    try {
      input = commandInput(fields, values, questions, form.rules ? { rules: form.rules } : {});
    } catch (error) {
      setFailure((error as Error).message);
      requestFocus('invalid');
      return;
    }
    setPending(true);
    attempt?.capture(values);
    try {
      /* Sent in the press's own turn unless a human check's token is still on its way (PublicGuard.tsx take): a form
         closed during its send has already sent. */
      const taken = guarded.current?.take() ?? {};
      const guard = taken instanceof Promise ? await taken : taken;
      setReceipt(await submit(submission.current, input, guard));
    } catch (error) {
      const refusal = formRefusal(error as Failure, fields, values);
      /* One place for each problem: beside its field when the field is on
         screen, else the form's own line, naming it. Kept on the field too,
         so a step opened to fix it shows it there. */
      const shown = drawsField(
        // An editable review draws every step's fields again, so a refusal is beside its field wherever the field is.
        steps && !(intake && reviewing) ? stepFields(steps[steps.length - 1]) : drawn,
        refusal.field,
      );
      if (refusal.field) setProblems((before) => ({ ...before, [refusal.field!]: refusal.beside }));
      // The step that asks for the refused field opens, where it is said beside it: the host's, when it holds the step.
      const holder = refusal.field ? (form.steps ?? []).findIndex((step) => step.fields.includes(rootOf(refusal.field!))) : -1;
      if (cursor && holder >= 0 && holder !== cursor.step) {
        cursor.onStep(holder, refusal.beside);
        return;
      }
      if (!cursor && holder >= 0 && !shown) {
        setCurrent(holder);
        requestFocus('invalid');
        return;
      }
      if (!shown) {
        setFailure(refusal.alone);
        setOutcome(
          formFailureOutcome(
            error as Failure,
            refusal.alone,
            refusal.field ? refusedWord(fields, refusal.field) : undefined,
            visitor !== undefined || recordless,
          ),
        );
      }
      requestFocus('invalid');
    } finally {
      // A token is spent once: the widget is asked for a fresh one for the next send.
      guarded.current?.reset();
      setPending(false);
    }
  };

  const startAgain = () => {
    submission.current = crypto.randomUUID();
    // The next entry starts as the first did, from what the server prepared, and not from the address.
    setValues(initial ? startingValues(fields, [], '', initial) : blankCommandValues(fields));
    setProblems({});
    setFailure('');
    setOutcome(undefined);
    setReceipt(null);
    setCurrent(0);
    requestFocus('first');
  };

  if (receipt) {
    const queued = receipt.receipt.status === 'queued';
    const DoneHeading = headingLevel === 1 ? 'h1' : 'h2';
    // A form that says `reference: false` keeps the reference off its screen, and the line that asks to keep it.
    const reference = form.done?.reference === false ? undefined : receipt.reference;
    const message =
      receipt.message ??
      form.done?.description ??
      (reference ? appWord('mistri.receipt.keepReference', say('keepThisReference')) : undefined);
    return (
      <section
        ref={surface}
        className="form-page form-page-done"
        data-presentation={inDialog ? 'dialog' : 'page'}
        aria-labelledby={`${id}-done`}
      >
        <div className="form-receipt-card">
          <span className="form-receipt-badge" aria-hidden="true">
            <Icon name={queued ? 'clock' : 'check'} size={18} weight="bold" />
          </span>
          {!intake && <p className="eyebrow">{appName}</p>}
          <DoneHeading id={`${id}-done`} tabIndex={-1}>
            {queued ? outcomeWords('queued') : (form.done?.title ?? appWord('mistri.receipt.received', say('received')))}
          </DoneHeading>
          {reference && (
            <>
              <p className="form-page-reference-label">{appWord('mistri.form.reference', say('yourReference'))}</p>
              <p className="form-page-reference">
                <strong>{reference}</strong>
              </p>
            </>
          )}
          {message && <p className="form-page-done-message">{message}</p>}
          {!queued && again && !attempt && form.input.length > 0 && (
            <p>
              <Button variant="secondary" onClick={startAgain}>
                {appWord('mistri.receipt.another', say('fillInAnother'))}
              </Button>
            </p>
          )}
          {onDismiss && (
            <div className="form-actions">
              <Button variant="primary" onClick={onDismiss}>
                {say('common.done')}
              </Button>
            </div>
          )}
          {/* A page has nowhere to be dismissed to: the receipt ends in a quiet way back, never a dead end. */}
          {!onDismiss && home && form.done?.home !== false && (
            <p className="form-page-done-home">
              <a href={home}>{appWord('mistri.receipt.backTo', say('backToApp', { name: appName }), { name: appName })}</a>
            </p>
          )}
        </div>
        {!onDismiss && <LanguageSwitch appId={visitor?.app} languages={form.languages} />}
      </section>
    );
  }

  /* What a refused step or submit got wrong, where it is two answers or more, said together over its fields, each a
     press from its answer (one is said beside its field alone): the line
     under a field says the same words, and is the one a screen reader is told (CommandFields.tsx), so this is a
     list to see and step through, not a second announcement. The intake style asks one question to a page and says
     its problem under it. */
  const wrongIn = (list: readonly AppCommandField[]) =>
    intake ? [] : Object.entries(problems).filter(([path, said]) => said && list.some((field) => field.name === rootOf(path)));
  const problemsOver = (list: readonly AppCommandField[]) =>
    wrongIn(list).length > 1 && (
      <div className="form-problems" data-slot="form-problems">
        {/* The office is told what to fix; a visitor's own form, and one the App's own public fills in signed in, asks
            more gently (kit audience.ts; a public form has no App shell to ask, so its `visitor` says it). */}
        <p>{say(visitor || personFacing() ? 'answersNeedALook' : 'fieldsNeedFixing', { count: wrongIn(list).length })}</p>
        <ul>
          {wrongIn(list).map(([path, said]) => {
            const label = byName.get(rootOf(path))?.label ?? rootOf(path);
            return (
              <li key={path}>
                <button
                  type="button"
                  onClick={() => {
                    const at = shellById(`${id}-field-${path.replace(/[^A-Za-z0-9_-]/g, '-')}`);
                    (at?.matches('input, select, textarea, button')
                      ? at
                      : at?.querySelector<HTMLElement>('input, select, textarea, button')
                    )?.focus();
                  }}
                >
                  {/* A message that names its field says it once, as a New form's list does (NewRecord.tsx). */}
                  {said.includes(label) ? said : `${label}: ${said}`}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );
  const controls = (list: readonly AppCommandField[]) => (
    <CommandFields
      fields={list}
      values={values}
      problems={problems}
      idPrefix={id}
      disabled={pending || attempt?.locked}
      identityEpoch={identityEpoch}
      isCurrent={() => true}
      onChange={(_, path, lay) => change(lay, path)}
      presentation={intake ? 'intake' : 'stepper'}
      whole={{ fields, values }}
      inputs={form.inputs}
      {...(connection === undefined ? {} : { connection })}
      {...(visitor === undefined ? {} : { visitor })}
      {...(heldBy === undefined ? {} : { held: heldBy })}
      {...(questions ? { questions } : {})}
    />
  );
  const submitLabel = form.submitLabel ?? appWord('mistri.form.submit', say('submit'));
  /* Where a reference's choices are read, and so its name: the reader's connection, or the visitor's signed-out read. */
  const source = connection !== undefined ? connection : visitor ? { visitor } : undefined;
  const from: ReviewSource | undefined = source === undefined ? undefined : { source, identityEpoch };
  /* The steps so far say a reference by the name its picker read for its key, never by the key. */
  const nameOf: NameOf = (field, value) => (source === undefined ? undefined : knownReferenceName(field, source, identityEpoch, value));
  /** A step's fields as it draws them: a row side by side, the rest one to a line. On the review, a sensitive answer
      is its last four and a way to ask for it again. */
  const body = (step: FormStep, onReview = false) =>
    (step.rows ?? step.fields.map((name) => [name])).map((row, index) => {
      const cells = row.map((name) => {
        const field = byName.get(name);
        if (!field) return null;
        if (onReview && sensitiveText(field) && holds(field, values[name]) && !asked.has(name))
          return (
            <div key={name} className="intake-masked">
              <span className="intake-masked-label">{field.label}</span>
              <span className="intake-masked-line">
                <span className="intake-masked-value">{maskedLast4(String(values[name]), field.mask)}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  ariaLabel={appWord('mistri.form.changeNamed', say('change', { label: field.label }), { label: field.label })}
                  onClick={() => {
                    change((now) => ({ ...now, [name]: '' }), name);
                    setAsked((before) => new Set(before).add(name));
                  }}
                >
                  {appWord('mistri.form.change', say('changeStep'))}
                </Button>
              </span>
            </div>
          );
        return <Fragment key={name}>{controls([field])}</Fragment>;
      });
      return cells.length > 1 ? <Columns key={index}>{cells}</Columns> : <Fragment key={index}>{cells}</Fragment>;
    });
  /** The intake style's review: every step's answers as a summary under its name, and a Change that opens that
      step's fields in place, live. A step holding a problem is open, so a refusal is drawn beside its field. */
  const editableReview = () => {
    const Heading = inDialog ? 'h3' : 'h2';
    const hiddenNow = draftHidden(fields, values);
    const troubled = (step: FormStep) =>
      stepFields(step).some((field) =>
        Object.keys(problems).some(
          (key) => problems[key] && (key === field.name || key.startsWith(`${field.name}.`) || key.startsWith(`${field.name}[`)),
        ),
      );
    return (
      <div className="intake-review">
        {(form.steps ?? []).map((step, index) => {
          const open = opened.has(step.id) || troubled(step);
          const shown = stepFields(step).filter((field) => !hiddenNow.has(field.name) && shownOnReview(field, values[field.name]));
          return (
            <section key={step.id} className="intake-review-section" aria-labelledby={`${id}-review-${index}`}>
              <div className="intake-review-head">
                <Heading id={`${id}-review-${index}`}>{step.label}</Heading>
                {!open && (
                  <Button
                    variant="ghost"
                    disabled={pending}
                    ariaLabel={appWord('mistri.form.changeNamed', say('change', { label: step.label }), { label: step.label })}
                    onClick={() => setOpened((before) => new Set(before).add(step.id))}
                  >
                    {appWord('mistri.form.change', say('changeStep'))}
                  </Button>
                )}
              </div>
              {open ? (
                <fieldset className="command-fields" disabled={pending}>
                  {body(step, true)}
                </fieldset>
              ) : !shown.length ? (
                <p>{noAnswers()}</p>
              ) : (
                <dl className="intake-summary">
                  {shown.map((field) => (
                    <div key={field.name}>
                      <dt>{field.label}</dt>
                      <dd>
                        <ReviewValue field={field} value={values[field.name]} {...(from ? { from } : {})} />
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </section>
          );
        })}
      </div>
    );
  };
  /* A section with no answers says so: a heading over nothing read as one that failed to load. */
  const noAnswers = () => appWord('mistri.form.noAnswers', say('noAnswers'));
  /** Whether a step holds nothing yet, so its primary may say "Skip". */
  const stepEmpty = (step: FormStep) => step.id !== REVIEW && stepFields(step).every((field) => !holds(field, values[field.name]));
  /** The review: every answer as this page holds it, step by step, with a way back to each. */
  const answers = () => {
    // A question the answers hide is not on the review: it is not sent.
    const hiddenNow = draftHidden(fields, values);
    let said: Record<string, unknown> = values;
    try {
      said = commandInput(fields, values);
    } catch {
      /* each step was checked on its way here */
    }
    return (
      <div className="form-review">
        {(form.steps ?? []).map((step, index) => {
          const shown = stepFields(step).filter((field) => !hiddenNow.has(field.name) && shownOnReview(field, said[field.name]));
          return (
            <section key={step.id} aria-labelledby={`${id}-review-${index}`}>
              <div className="form-review-head">
                <h3 id={`${id}-review-${index}`}>{step.label}</h3>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setCurrent(index)}
                  ariaLabel={appWord('mistri.form.changeNamed', say('change', { label: step.label }), { label: step.label })}
                >
                  {appWord('mistri.form.change', say('changeStep'))}
                </Button>
              </div>
              {!shown.length ? (
                <p>{noAnswers()}</p>
              ) : (
                <dl>
                  {shown.map((field) => (
                    <div key={field.name}>
                      <dt>{field.label}</dt>
                      <dd>
                        <ReviewValue field={field} value={said[field.name]} {...(from ? { from } : {})} />
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </section>
          );
        })}
      </div>
    );
  };
  /** A step is left when the page's own check of it passes and, where the host asks the server, the server's too. On the
      editable review every step's fields are judged again, wherever they were typed. */
  const validateStep = async (step: FormStep): Promise<boolean> => {
    if (step.id === REVIEW) return !intake || check(drawn);
    if (!check(stepFields(step))) return false;
    // A public form asks its own step check (formRoutes.ts) unless the host gives another way to ask.
    const ask =
      checkStep ??
      (visitor
        ? // A part of its own, fetched the first time a step is left: a form without steps never asks it.
          async (stepId: string, input: CommandInputValue) =>
            (await import('./formStepCheck.js')).checkPublicFormStep(form.id, stepId, input, visitor.via)
        : undefined);
    if (!ask) return true;
    const upTo = (form.steps ?? []).slice(0, (form.steps ?? []).findIndex((item) => item.id === step.id) + 1);
    const soFar = upTo.flatMap(stepFields);
    const found = await ask(
      step.id,
      commandInput(soFar, values, questions, { whole: { fields, values } }),
      soFar.map((field) => field.name),
    );
    if (!found || !Object.keys(found).length) return true;
    setProblems((before) => ({ ...before, ...found }));
    return false;
  };
  /* A public form's guard: the decoy a script fills and a person never meets, and the human check's slot. */
  const guard = visitor ? <PublicGuard handle={guarded} {...(form.challenge ? { widget: form.challenge } : {})} /> : null;
  /* The form's own line — what is not about a field on screen — above the
     actions, where the eye is before it presses, never under them. */
  const description = form.description ? <p className="form-page-description">{form.description}</p> : null;
  /* After a send, the one outcome view (CommandOutcome.tsx): the refusal's words and the way on, or a lost answer
     and a check that sends the same submission again, which the server answers from what it kept. */
  const said =
    failure && outcome ? (
      <CommandOutcome
        className="form-page-failure"
        tabIndex={-1}
        role="alert"
        aria-live="assertive"
        outcome={outcome}
        {...(outcome.state === 'unknown' ? { onCheck: () => void complete() } : {})}
      />
    ) : (
      <p className="form-page-failure" tabIndex={-1} role="alert" aria-live="assertive" hidden={!failure}>
        {failure}
      </p>
    );
  return (
    <section
      ref={surface}
      className="form-page"
      data-presentation={inDialog ? 'dialog' : 'page'}
      {...(intake ? { 'data-style': 'intake', 'aria-label': form.label } : { 'aria-labelledby': `${id}-title` })}
    >
      {/* An intake form has no heading of its own: the step's title is the room's h1 (the dialog's, in a dialog), the
          form's label is the trail's last step or the tab's title, and the App is the brand row's. */}
      {/* Whose form it is, for a visitor; a signed-in person reads it under the App's own name. */}
      {!intake && visitor && <p className="eyebrow">{appName}</p>}
      {!intake && <h1 id={`${id}-title`}>{form.label}</h1>}
      {/* Said once: over a one-page form, and on a stepped form's first step only, under its title — over the bar on
          every step it was the same paragraph read again at each, pushing each question down. */}
      {!steps && description}
      {unsentLabel && touched && !draft && !attempt?.recovery && hasAnswers && !pending && (
        <p className="form-unsent" role="status">
          {unsentLabel}
        </p>
      )}
      {attempt?.recovery ? (
        <>
          <fieldset className="command-fields" disabled>
            {controls(drawn)}
          </fieldset>
          {attempt.recovery}
        </>
      ) : (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending && !attempt?.locked && !form.steps && (filesStillGoing(id) || check(drawn))) void complete();
          }}
        >
          {steps ? (
            <MultiStepForm
              steps={steps}
              className="form-page-steps"
              completeLabel={submitLabel}
              said={said}
              onStepChange={(index: number) => {
                setFailure('');
                if (cursor) cursor.onStep(index);
                else setCurrent(index);
              }}
              step={cursor ? cursor.step : current}
              validateStep={validateStep}
              onComplete={complete}
              presentation={inDialog ? 'dialog' : 'page'}
              headingLevel={headingLevel}
              /* What each step said, beside a page's form; nothing on the review, which says it all. */
              summarize={(step: FormStep, active: FormStep) => {
                if (active.id === REVIEW) return undefined;
                // A question the answers hide is not asked, so it says nothing where the answers are read back.
                const hidden = draftHidden(fields, values);
                return stepSaid(
                  stepFields(step).filter((field) => !hidden.has(field.name)),
                  values,
                  nameOf,
                );
              }}
              {...(intake ? { style: 'intake' as const, note: <IntakeNote note={form.note} />, isStepEmpty: stepEmpty } : {})}
            >
              {(step, index) =>
                step.id === REVIEW ? (
                  intake ? (
                    editableReview()
                  ) : (
                    answers()
                  )
                ) : (
                  <>
                    {index === 0 && description}
                    <fieldset className="command-fields">
                      {problemsOver(stepFields(step))}
                      {body(step)}
                    </fieldset>
                  </>
                )
              }
            </MultiStepForm>
          ) : (
            <>
              <fieldset className="command-fields" disabled={pending}>
                {problemsOver(drawn)}
                {controls(drawn)}
              </fieldset>
              {guard}
              {said}
              <div className="form-actions">
                <Button variant="primary" type="submit" loading={pending || attempt?.locked} loadingLabel={say('common.submitting')}>
                  {submitLabel}
                </Button>
                {onDismiss && (
                  <Button variant="secondary" disabled={pending} onClick={onDismiss}>
                    {say('common.cancel')}
                  </Button>
                )}
              </div>
            </>
          )}
          {steps && guard}
        </form>
      )}
      {!onDismiss && <LanguageSwitch appId={visitor?.app} languages={form.languages} />}
    </section>
  );
}
