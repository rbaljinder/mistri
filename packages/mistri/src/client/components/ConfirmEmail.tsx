/**
 * The line over an App for someone who signed up and has not followed the link in their mail. Until they do the App
 * matches them to nobody (appStamps.ts), rightly, since anyone may type an address: but a member with a loan overdue was
 * greeted by name and told "Nothing out", and nothing on the screen said why. It goes with the next page once the
 * address is proved.
 */
import { useMutation } from '@tanstack/react-query';
import { served } from '@mistriwork/kit/client/addressMount.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { assertSessionCurrent, type SessionIdentitySnapshot } from '@mistriwork/kit/client/sessionIdentity.js';
import { Button } from '@mistriwork/ui/Button.js';
import { say } from '../copy/account/components/ConfirmEmail.js';
import './ConfirmEmail.css';

export function ConfirmEmail({ email, owner }: { email: string; owner: SessionIdentitySnapshot }) {
  const again = useMutation({
    mutationFn: async () => {
      assertSessionCurrent(owner);
      const response = await fetchServer('/api/auth/send-verification-email', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, callbackURL: served('/') }),
      });
      if (!response.ok) throw new Error(say('notSent'));
    },
  });
  return (
    <section className="confirm-email" aria-label={say('confirmYourEmail')}>
      <p>
        <strong>{say('confirmYourEmail')}</strong>{' '}
        <span role={again.isError ? 'alert' : 'status'}>
          {again.isError ? say('notSent') : again.isSuccess ? say('sentAgain', { email }) : say('weSentALink', { email })}
        </span>
      </p>
      {!again.isSuccess && (
        <Button variant="secondary" size="sm" loading={again.isPending} loadingLabel={say('sending')} onClick={() => again.mutate()}>
          {say('sendItAgain')}
        </Button>
      )}
    </section>
  );
}
