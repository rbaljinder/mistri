import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { ConfirmEmail } from './ConfirmEmail.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const draw = (answer: () => Promise<Response>) => {
  const asked = vi.fn(answer);
  vi.stubGlobal('fetch', asked);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConfirmEmail email="hannah@example.test" owner={sessionIdentity()} />
    </QueryClientProvider>,
  );
  return asked;
};

test('an unconfirmed address is named, and the link is sent again once asked', async () => {
  const asked = draw(async () => new Response('{"status":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
  expect(screen.getByRole('region', { name: 'Confirm your email' })).toHaveTextContent('the link we sent to hannah@example.test');
  await userEvent.click(screen.getByRole('button', { name: 'Send it again' }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent. Look for a new message to hannah@example.test.'));
  expect(screen.queryByRole('button')).toBeNull();
  expect(asked).toHaveBeenCalledTimes(1);
  expect(String(asked.mock.calls[0]![0 as never])).toContain('/api/auth/send-verification-email');
});

test('a link that was not sent says so and can be asked for again', async () => {
  draw(async () => new Response('{}', { status: 429 }));
  await userEvent.click(screen.getByRole('button', { name: 'Send it again' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The link was not sent.'));
  expect(screen.getByRole('button', { name: 'Send it again' })).toBeEnabled();
});
