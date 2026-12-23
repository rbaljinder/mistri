/**
 * A saved form's two pages of its own, under its address: the status check and the account question. Loaded when one
 * is shown (publicForm.js), with the way into the App's own sign-in from either: every other public page, the sign-in
 * page itself among them, downloads none of it.
 */
import { useCallback, type ComponentProps } from 'react';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { showSignIn } from '../signin.js';
import { FormClaimSurface } from './FormClaimSurface.js';
import { FormStatusSurface } from './FormStatusSurface.js';
import { say } from '../copy/public/components/SavedFormPage.js';

/**
 * The App's own sign-in, drawn where a saved form's page stands; once there is a session the page reloads to itself
 * (SignIn.tsx), so the check or the question it was on comes back signed in. The door's shape is who-am-I's.
 * `back` is the address the door leads back to. Rejects with the sentence to show where the door cannot be drawn.
 */
async function signInHere(back: string, opening: { start?: 'up'; lead: string }): Promise<void> {
  let me: { signIn?: Parameters<typeof showSignIn>[0] } | undefined;
  try {
    const res = await fetchServer('/api/whoami', { credentials: 'same-origin', signal: AbortSignal.timeout(15_000) });
    me = await res.json();
  } catch {
    /* No answer, or a gateway's page: said below, where the press was. */
  }
  if (!me?.signIn) throw new Error(say('signInCouldNotBeOpened'));
  showSignIn(me.signIn, { href: back }, opening);
}

export function SavedFormPage({
  page,
  form,
  appId,
  appName,
  base,
}: {
  page: 'status' | 'claim';
  form: ComponentProps<typeof FormStatusSurface>['form'];
  appId: string;
  appName: string;
  /** The form's own address, as the browser shows it. */
  base: string;
}) {
  const status = `${base}/status`;
  const signIn = useCallback(() => {
    if (page === 'status') return signInHere(status, { lead: say('signInToAddYourApplication') });
    const start = new URLSearchParams(window.location.search).get('account') === 'new' ? 'up' : undefined;
    return signInHere(base, { ...(start ? { start } : {}), lead: say('signInToAddTheApplication') });
  }, [page, base, status]);
  return page === 'status' ? (
    <FormStatusSurface form={form} appName={appName} appId={appId} onSignIn={signIn} />
  ) : (
    <FormClaimSurface form={form} appName={appName} {...(form.save?.statusCheck ? { statusHref: status } : {})} onSignIn={signIn} />
  );
}
