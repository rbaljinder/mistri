/**
 * The account screen a saved form's done screen leads to
 * (`/{app}/form/{key}/claim`): "Add application APP-… to this account?"
 *
 * The claim the submit left in this browser is spent here and nowhere else —
 * never by a sign-in on its own, because the next person at a shared
 * computer must not inherit it (server/forms/formLink.ts). Signed out, the
 * page is the App's sign-in (or its sign-up, from "Create an account"), and
 * comes back here once there is a session. Yes adds it; No burns the claim.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { answerClaim, readClaim, type SavedFormFailure } from './savedFormApi.js';
import './FormSurface.css';
import { say } from '../copy/public/components/FormClaimSurface.js';

type Phase =
  | { kind: 'asking' }
  | { kind: 'question'; reference: string }
  | { kind: 'none' }
  /** Nothing was heard: whether there is an application is not known. */
  | { kind: 'unheard' }
  | { kind: 'added'; reference: string }
  | { kind: 'declined' };

export function FormClaimSurface({
  form,
  appName,
  statusHref,
  onSignIn,
}: {
  form: { id: string; label: string };
  appName: string;
  /** The form's status check page, when it has one: where an added application is followed. */
  statusHref?: string;
  /** Nobody is signed in: draw the App's sign-in here instead. Rejects with why it could not. */
  onSignIn: () => Promise<void>;
}) {
  const id = useId();
  const [phase, setPhase] = useState<Phase>({ kind: 'asking' });
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);
  const [asks, setAsks] = useState(0);

  useEffect(() => {
    let live = true;
    const ask = async () => {
      const found = await readClaim(form.id);
      if (!live) return;
      if (!found.signedIn) return onSignIn();
      setPhase(found.reference ? { kind: 'question', reference: found.reference } : { kind: 'none' });
    };
    ask().catch((error) => {
      if (!live) return;
      setFailure((error as Error).message);
      setPhase({ kind: 'unheard' });
    });
    return () => {
      live = false;
    };
  }, [form.id, onSignIn, asks]);

  const askAgain = () => {
    setFailure('');
    setPhase({ kind: 'asking' });
    setAsks((n) => n + 1);
  };

  const answer = async (said: 'yes' | 'no') => {
    if (pending || phase.kind !== 'question') return;
    setPending(true);
    setFailure('');
    try {
      const reference = await answerClaim(form.id, said);
      setPhase(said === 'yes' ? { kind: 'added', reference: reference ?? phase.reference } : { kind: 'declined' });
    } catch (error) {
      setFailure((error as SavedFormFailure).message);
      // Only the server says the claim is gone. A request that got no answer spent nothing, and is the person's to send again.
      if ((error as SavedFormFailure).gone) setPhase({ kind: 'none' });
    } finally {
      setPending(false);
    }
  };

  /* The focus follows what the page says next, and never a repaint: it left the button that had just been pressed. */
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (phase.kind !== 'asking') heading.current?.focus();
  }, [phase.kind]);

  const title =
    phase.kind === 'added'
      ? say('addedToYourAccountTitle')
      : phase.kind === 'declined'
        ? say('notAdded')
        : phase.kind === 'question'
          ? say('addItToYourAccount')
          : phase.kind === 'none'
            ? say('nothingToAdd')
            : form.label;
  return (
    <section className="form-page form-page-done" aria-labelledby={`${id}-title`}>
      <div className="form-receipt-card">
        <p className="eyebrow">{appName}</p>
        <h1 id={`${id}-title`} tabIndex={-1} ref={heading}>
          {title}
        </h1>
        {phase.kind === 'asking' && (
          <p className="form-page-description" role="status">
            {say('lookingForTheApplication')}
          </p>
        )}
        {phase.kind === 'question' && (
          <>
            <p className="form-page-done-message">
              {say('addApplication')} <strong>{phase.reference}</strong> {say('toTheAccountYouAreSigned')}
            </p>
            <div className="form-claim-actions">
              <Button variant="primary" onClick={() => void answer('yes')} loading={pending}>
                {say('yesAdd')}
              </Button>
              <Button variant="secondary" onClick={() => void answer('no')} disabled={pending}>
                {say('common.no')}
              </Button>
            </div>
          </>
        )}
        {phase.kind === 'added' && (
          <p className="form-page-done-message" role="status">
            {say('isInYourAccount', { reference: phase.reference })}
            {statusHref && (
              <>
                {' '}
                <a href={statusHref}>{say('seeItsStatus')}</a>.
              </>
            )}
          </p>
        )}
        {phase.kind === 'declined' && (
          <p className="form-page-done-message" role="status">
            {say('itWasNotAdded')}
          </p>
        )}
        {phase.kind === 'none' && !failure && <p className="form-page-done-message">{say('thereIsNoApplication')}</p>}
        <p className="form-page-failure" role="alert" aria-live="assertive" hidden={!failure}>
          {failure}
        </p>
        {phase.kind === 'unheard' && (
          <div className="form-claim-actions">
            <Button variant="secondary" onClick={askAgain}>
              {say('tryAgain')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
