import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormClaimSurface } from './FormClaimSurface.js';

const fetchMock = vi.fn();
const answer = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  json: async () => body,
});
const GONE = 'There is no application waiting to be added here. It may have been added already, declined, or timed out.';
/** The claim route as the server answers it: signed out, a claim naming a receipt, or none. */
function server(state: 'signed-out' | 'claim' | 'none') {
  fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { answer?: string };
    if (body.answer === 'no') return answer(200, { claim: null });
    if (state === 'signed-out') return answer(401, { code: 'unauthenticated', message: 'Sign in to add an application to your account.' });
    if (body.answer === 'yes')
      return state === 'claim'
        ? answer(200, { linked: { reference: 'APP-7K2M-QX4T-9BRD' } })
        : answer(404, { code: 'not_found', message: GONE });
    return answer(200, { claim: state === 'claim' ? { reference: 'APP-7K2M-QX4T-9BRD' } : null });
  });
}
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const form = { id: 'apply', label: 'Apply for financing' };
const answers = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

test('signed out, the page is the sign-in: nothing is asked or spent', async () => {
  server('signed-out');
  const onSignIn = vi.fn();
  render(<FormClaimSurface form={form} appName="Ignition" onSignIn={onSignIn} />);
  await waitFor(() => expect(onSignIn).toHaveBeenCalledOnce());
  expect(answers()).toEqual([{}]);
});

test('signed in, the question names the application; Yes adds it and says where to follow it', async () => {
  server('claim');
  render(<FormClaimSurface form={form} appName="Ignition" statusHref="/ignition/form/apply/status" onSignIn={vi.fn()} />);
  expect(await screen.findByRole('heading', { name: 'Add it to your account?' })).toBeInTheDocument();
  expect(screen.getByText('APP-7K2M-QX4T-9BRD')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Yes, add it' }));
  expect(await screen.findByRole('heading', { name: 'Added to your account' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'See its status' })).toHaveAttribute('href', '/ignition/form/apply/status');
  expect(answers()).toEqual([{}, { answer: 'yes' }]);
});

test('No burns the claim; a claim that names nothing is said so, and offers no Yes', async () => {
  server('claim');
  render(<FormClaimSurface form={form} appName="Ignition" onSignIn={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'No' }));
  expect(await screen.findByRole('heading', { name: 'Not added' })).toBeInTheDocument();
  expect(answers()).toEqual([{}, { answer: 'no' }]);
  cleanup();
  server('none');
  render(<FormClaimSurface form={form} appName="Ignition" onSignIn={vi.fn()} />);
  expect(await screen.findByRole('heading', { name: 'Nothing to add' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Yes, add it' })).toBeNull();
});

test('an answer the network dropped leaves the question standing, to be sent again', async () => {
  server('claim');
  render(<FormClaimSurface form={form} appName="Ignition" onSignIn={vi.fn()} />);
  const yes = await screen.findByRole('button', { name: 'Yes, add it' });
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  yes.focus();
  fireEvent.click(yes);
  await waitFor(() => expect(screen.getByRole('alert')).not.toBeEmptyDOMElement());
  expect(screen.getByRole('heading', { name: 'Add it to your account?' })).toBeInTheDocument();
  expect(yes).toHaveFocus();
  fireEvent.click(yes);
  const added = await screen.findByRole('heading', { name: 'Added to your account' });
  // The focus follows in an effect after the draw.
  await waitFor(() => expect(added).toHaveFocus());
});

test('no answer is not "nothing to add": it is said, and asked again', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  render(<FormClaimSurface form={form} appName="Ignition" onSignIn={vi.fn()} />);
  expect((await screen.findByRole('alert')).textContent).not.toBe('');
  expect(screen.queryByRole('heading', { name: 'Nothing to add' })).toBeNull();
  server('claim');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('heading', { name: 'Add it to your account?' })).toBeInTheDocument();
});

test('signed out with no sign-in to draw, the page says so rather than look for ever', async () => {
  server('signed-out');
  const onSignIn = vi.fn().mockRejectedValueOnce(new Error('Sign-in could not be opened.')).mockResolvedValue(undefined);
  render(<FormClaimSurface form={form} appName="Ignition" onSignIn={onSignIn} />);
  expect(await screen.findByText('Sign-in could not be opened.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(onSignIn).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Sign-in could not be opened.')).toBeNull();
});
