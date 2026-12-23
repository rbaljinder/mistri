/**
 * A saved form's status check, as a page of its own (`/{app}/form/{key}/status`):
 * the receipt and the details that confirm it, and the state it answers.
 *
 * The server answers every wrong detail with one sentence in one time
 * (server/forms/statusCheck.ts); the page keeps it that way. It never says
 * which detail was wrong — no field turns red for a refusal, nothing typed
 * is cleared or kept selectively, and the only per-field word is "enter it"
 * for one left blank, which knows nothing of the application. What it shows
 * back is the state, never an input: the details stay in the fields they
 * were typed in, and in this page's memory while an "Add to my account"
 * may need them again.
 *
 * Signed in, a form that allows it adds the application to the account
 * (formLinkHttp.ts), and the account's own applications are listed above.
 * Where the form links by email, the applications that captured the
 * account's verified address are offered — each added only by its own Yes.
 * A step-up (statusStepUp.ts) opens more than the state: a code to the email
 * on the application, then the details the form declares.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Field } from '@mistriwork/ui/Field.js';
import type { FormPresentation } from './FormSurface.js';
import {
  addByStatus,
  askStepUpCode,
  checkStatus,
  claimFound,
  foundByEmail,
  myApplications,
  openStepUp,
  type ApplicationStatus,
  type SavedFormFailure,
} from './savedFormApi.js';
import './FormSurface.css';
import { appWord } from '@mistriwork/kit/client/messages.js';
import { LanguageSwitch } from './LanguageSwitch.js';
import { say } from '../copy/public/components/FormStatusSurface.js';

/** A form with a status check: the details it asks, and whether a signed-in check may add the application to the account. */
export type StatusFormPresentation = FormPresentation & {
  save: {
    statusCheck: {
      confirm: Array<{ name: string; label: string }>;
      /** The channel the step-up's code goes on: `email`, or an integration's (`sms`) to a phone number. */
      stepUp?: string;
    };
    link?: { sameDevice?: true; statusCheck?: true; email?: { prove?: string } };
  };
};

const RECEIPT = 'receipt';
const said = (name: string) => name.replace(/_/g, ' ').replace(/^./, (first) => first.toUpperCase());

/** The state, as the check answered it: each shown column in the author's words. */
function Status({ status }: { status: ApplicationStatus }) {
  return (
    <dl className="form-status">
      {Object.entries(status).map(([name, words]) => (
        <div key={name}>
          <dt>{said(name)}</dt>
          <dd>{words ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The details an application is found by. */
type StatusDetails = { receipt: string; confirm: Record<string, string> };

/** More than the state: a code to the address or number on the application, then the details the form declares. Its words
    name the channel the code goes on, and are the App's own where its catalog says them (`mistri.status.*`). */
function StepUp({ form, channel, details }: { form: string; channel: string; details: StatusDetails }) {
  const byEmail = channel === 'email';
  const id = useId();
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const [shown, setShown] = useState<ApplicationStatus | null>(null);
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);
  const run = async (work: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setFailure('');
    try {
      await work();
    } catch (error) {
      setFailure((error as SavedFormFailure).message);
    } finally {
      setPending(false);
    }
  };
  const ask = () =>
    run(async () => {
      await askStepUpCode(form, details);
      setSent(true);
      setCode('');
    });
  const open = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      setShown((await openStepUp(form, details, code.trim())).details);
    });
  };
  return (
    <section aria-labelledby={`${id}-more`} className="form-status-more">
      <h2 id={`${id}-more`}>{appWord('mistri.status.moreDetails', say('moreDetails'))}</h2>
      {shown ? (
        <Status status={shown} />
      ) : !sent ? (
        <>
          <p className="form-page-done-message">
            {byEmail
              ? appWord('mistri.status.offerEmail', say('weCanEmailACode'))
              : appWord('mistri.status.offerText', say('weCanSendACode'))}
          </p>
          <div>
            <Button variant="secondary" onClick={() => void ask()} loading={pending}>
              {byEmail ? appWord('mistri.status.askEmail', say('emailMeACode')) : appWord('mistri.status.askText', say('sendMeACode'))}
            </Button>
          </div>
        </>
      ) : (
        <form noValidate onSubmit={open} className="command-fields">
          <p className="form-page-done-message" role="status">
            {byEmail
              ? appWord('mistri.status.sentEmail', say('weSentACodeToYourEmail'))
              : appWord('mistri.status.sentText', say('weSentACodeByText'))}
          </p>
          <Field
            label={
              byEmail
                ? appWord('mistri.status.codeEmail', say('codeFromTheEmail'))
                : appWord('mistri.status.codeText', say('codeFromTheMessage'))
            }
            required
          >
            <input
              data-slot="input"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(event) => setCode(event.currentTarget.value)}
            />
          </Field>
          <div className="form-claim-actions">
            <Button variant="primary" type="submit" loading={pending}>
              {appWord('mistri.status.showDetails', say('showDetails'))}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void ask()}>
              {appWord('mistri.status.sendAnother', say('sendAnotherCode'))}
            </Button>
          </div>
        </form>
      )}
      <p className="form-page-failure" role="alert" hidden={!failure}>
        {failure}
      </p>
    </section>
  );
}

/** Signed in: the applications that captured the account's verified email, each added only by its own Yes. */
function FoundByEmail({ form, onAdded }: { form: string; onAdded: () => void }) {
  const id = useId();
  const [found, setFound] = useState<{ linked: string[]; found: string[]; verify: boolean } | null>(null);
  const [declined, setDeclined] = useState<string[]>([]);
  const [failure, setFailure] = useState('');
  /* Each on its own: one answered does not free another still being added. */
  const [pending, setPending] = useState<readonly string[]>([]);
  useEffect(() => {
    let live = true;
    foundByEmail(form).then(
      (answer) => {
        if (!live) return;
        setFound(answer);
        if (answer?.linked.length) onAdded();
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [form]);
  if (!found) return null;
  if (found.verify)
    return <p className="form-page-done-message">{appWord('mistri.status.confirmAccountEmail', say('confirmYourAccountsEmail'))}</p>;
  const open = found.found.filter((reference) => !declined.includes(reference));
  const yes = async (reference: string) => {
    if (pending.includes(reference)) return;
    setPending((before) => [...before, reference]);
    setFailure('');
    try {
      await claimFound(form, reference);
      setFound(
        (before) =>
          before && { ...before, linked: [...before.linked, reference], found: before.found.filter((item) => item !== reference) },
      );
      onAdded();
    } catch (error) {
      setFailure((error as SavedFormFailure).message);
    } finally {
      setPending((before) => before.filter((item) => item !== reference));
    }
  };
  return (
    <>
      {found.linked.length > 0 && (
        <p className="form-page-done-message" role="status">
          {appWord('mistri.status.added', say('addedToYourAccount', { linked: found.linked.join(', ') }), {
            linked: found.linked.join(', '),
          })}
        </p>
      )}
      {open.length > 0 && (
        <section className="form-account" aria-labelledby={`${id}-found`}>
          <h2 id={`${id}-found`}>
            {open.length === 1
              ? appWord('mistri.status.foundOne', say('weFound1Application'))
              : appWord('mistri.status.foundMany', say('weFoundApplicationsSubmitted', { openCount: open.length }), {
                  openCount: open.length,
                })}
          </h2>
          <p className="form-page-done-message">{appWord('mistri.status.sayYesToOne', say('sayYesOnlyToOne'))}</p>
          <ul>
            {open.map((reference) => (
              <li key={reference}>
                <strong>{reference}</strong>
                <span className="form-claim-actions">
                  <Button variant="secondary" size="sm" loading={pending.includes(reference)} onClick={() => void yes(reference)}>
                    {appWord('mistri.status.mine', say('yesItsMine'))}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setDeclined((before) => [...before, reference])}>
                    {say('common.no')}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="form-page-failure" role="alert" hidden={!failure}>
        {failure}
      </p>
    </>
  );
}

export function FormStatusSurface({
  form,
  appName,
  onSignIn,
  appId,
}: {
  form: StatusFormPresentation;
  appName: string;
  /** The page's App, for the language switch at its foot (LanguageSwitch.tsx). */
  appId?: string;
  /** Draw the App's sign-in here; after it the page comes back to this check. Rejects with why it could not. */
  onSignIn?: () => Promise<void>;
}) {
  const id = useId();
  const asked = [{ name: RECEIPT, label: appWord('mistri.status.reference', say('reference')) }, ...form.save.statusCheck.confirm];
  const [values, setValues] = useState<Record<string, string>>({});
  const [blank, setBlank] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState('');
  /* The state beside the details it was asked with: the boxes stay open to typing under an answer, and what is added to
     the account or opened with a code is the application on screen, not the one being typed. */
  const [answer, setAnswer] = useState<{ status: ApplicationStatus; details: StatusDetails } | null>(null);
  const [pending, setPending] = useState(false);
  const [added, setAdded] = useState('');
  /** The account's own applications: undefined until asked, null when nobody is signed in. */
  const [mine, setMine] = useState<Array<{ reference: string; status: ApplicationStatus }> | null | undefined>(
    form.save.link ? undefined : null,
  );
  const linkable = Boolean(form.save.link?.statusCheck);
  // Already the account's own: nothing to add.
  const owned = (reference: string) => Boolean(mine?.some((item) => item.reference === reference));

  /* Read as the page opens and again after each one added: only the latest read is drawn, so the first, answered late,
     does not take away an application just added. A read that fails leaves the list as it was. */
  const reads = useRef(0);
  const readMine = async () => {
    const read = ++reads.current;
    const list = await myApplications(form.id).catch(() => undefined);
    if (read === reads.current) setMine((before) => (list === undefined ? (before ?? null) : list));
  };
  useEffect(() => {
    if (form.save.link) void readMine();
  }, [form.id, form.save.link]);

  const details = (): StatusDetails => ({
    receipt: (values[RECEIPT] ?? '').trim(),
    confirm: Object.fromEntries(form.save.statusCheck.confirm.map((item) => [item.name, (values[item.name] ?? '').trim()])),
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const missing = Object.fromEntries(
      asked
        .filter((item) => !(values[item.name] ?? '').trim())
        .map((item) => [
          item.name,
          appWord('mistri.status.enter', say('enter', { label: item.label.toLowerCase() }), { label: item.label.toLowerCase() }),
        ]),
    );
    setBlank(missing);
    if (Object.keys(missing).length) return;
    setPending(true);
    setFailure('');
    setAnswer(null);
    setAdded('');
    try {
      const given = details();
      setAnswer({ status: await checkStatus(form.id, given), details: given });
    }
    // The server's one sentence, whichever detail it was: never a field of its own.
    catch (error) {
      setFailure((error as SavedFormFailure).message);
    } finally {
      setPending(false);
    }
  };

  const add = async () => {
    if (pending || !answer) return;
    setPending(true);
    setFailure('');
    try {
      const reference = await addByStatus(form.id, answer.details);
      setAdded(appWord('mistri.status.nowInAccount', say('isNowInYourAccount', { reference }), { reference }));
      await readMine();
    } catch (error) {
      setFailure((error as SavedFormFailure).message);
    } finally {
      setPending(false);
    }
  };

  const signIn = async () => {
    if (pending || !onSignIn) return;
    setPending(true);
    setFailure('');
    try {
      await onSignIn();
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="form-page" aria-labelledby={`${id}-title`}>
      <p className="eyebrow">{appName}</p>
      <h1 id={`${id}-title`}>{appWord('mistri.status.title', say('checkYourApplication'))}</h1>
      <p className="form-page-description">
        {appWord('mistri.status.lead', say('enterTheReferenceYouWereGiven', { label: form.label }), { label: form.label })}
      </p>
      {form.save.link?.email && mine !== null && <FoundByEmail form={form.id} onAdded={() => void readMine()} />}
      {mine && mine.length > 0 && (
        <section className="form-account" aria-labelledby={`${id}-mine`}>
          <h2 id={`${id}-mine`}>{appWord('mistri.status.yours', say('yourApplications'))}</h2>
          <ul>
            {mine.map((item) => (
              <li key={item.reference}>
                <strong>{item.reference}</strong>
                <Status status={item.status} />
              </li>
            ))}
          </ul>
        </section>
      )}
      <form noValidate onSubmit={submit} className="command-fields">
        {asked.map((item) => (
          <Field key={item.name} label={item.label} problem={blank[item.name]} required>
            <input
              data-slot="input"
              name={item.name}
              autoComplete="off"
              spellCheck={false}
              value={values[item.name] ?? ''}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setValues((before) => ({ ...before, [item.name]: value }));
                setBlank((before) => {
                  const { [item.name]: _gone, ...rest } = before;
                  return rest;
                });
              }}
            />
          </Field>
        ))}
        <div>
          <Button variant="primary" type="submit" loading={pending && !answer}>
            {appWord('mistri.status.check', say('checkStatus'))}
          </Button>
        </div>
      </form>
      <p className="form-page-failure" role="alert" aria-live="assertive" hidden={!failure}>
        {failure}
      </p>
      {answer && (
        <section aria-labelledby={`${id}-answer`} className="form-status-answer">
          <div className="form-status-head">
            <span className="form-status-dot" aria-hidden="true" />
            <h2 id={`${id}-answer`}>{say('common.status')}</h2>
          </div>
          <Status status={answer.status} />
          {linkable &&
            !added &&
            !owned(answer.details.receipt) &&
            (mine === null
              ? onSignIn && (
                  <p className="form-page-done-message">
                    {appWord('mistri.status.signInToFollow', say('signInToAdd'))}{' '}
                    <Button variant="ghost" size="sm" onClick={signIn} loading={pending}>
                      {appWord('mistri.status.signIn', say('signIn'))}
                    </Button>
                  </p>
                )
              : mine !== undefined && (
                  <div>
                    <Button variant="secondary" onClick={add} loading={pending}>
                      {appWord('mistri.status.addToAccount', say('addToMyAccount'))}
                    </Button>
                  </div>
                ))}
          {added && (
            <p className="form-page-done-message" role="status">
              {added}
            </p>
          )}
        </section>
      )}
      {answer && form.save.statusCheck.stepUp && <StepUp form={form.id} channel={form.save.statusCheck.stepUp} details={answer.details} />}
      <LanguageSwitch appId={appId} languages={form.languages} />
    </section>
  );
}
