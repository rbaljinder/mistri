/* A command's form in a page the App hides (`<Activity>`), and one gone before its command was answered. */
import { Activity } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AppCommandAction } from '../../shared/app.js';
import { establishSessionIdentity } from '../../../../kit/src/client/sessionIdentity.js';
import { state } from '../../../../kit/src/client/core.js';
import type { CommandOwner } from '../commandState.js';
import { CommandForm } from './CommandForm.js';

const action: AppCommandAction = {
  id: 'assignReviewer',
  label: 'Assign reviewer',
  command: {
    id: 'assignReviewer',
    version: 1,
    target: 'loan_application',
    input: [{ name: 'reason', label: 'Reason', type: 'textarea', required: true, maxLength: 500 }],
  },
};
const owner = (id: number): CommandOwner => ({
  connection: 'loans',
  target: 'loan_application',
  command: 'assignReviewer',
  commandVersion: 1,
  key: { id },
});
let answer: (() => void) | undefined;
beforeEach(() => {
  answer = undefined;
  state.activeConnection = 'loans';
  establishSessionIdentity({ signedIn: true, accountId: 'manager', appId: 'loans' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const said = (body: unknown) =>
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'x-mistri-account': 'manager' } });
      if (String(url).includes('/api/commands/prepare')) return said({ expectedVersion: 3 });
      const { key } = JSON.parse(String(init?.body)) as { key: unknown };
      await new Promise<void>((done) => (answer = done));
      return said({
        status: 'applied',
        command: 'assignReviewer',
        commandVersion: 1,
        resource: 'loan_application',
        key,
        receiptId: 'receipt-1',
        replayed: false,
        result: { message: 'Assigned.' },
      });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  state.activeConnection = null;
});

function draw(id: number) {
  const applied = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (mode: 'visible' | 'hidden') => (
    <QueryClientProvider client={client}>
      <Activity mode={mode}>
        <CommandForm action={action} owner={owner(id)} label="Loan 1" onApplied={applied} onClose={() => {}} onDone={() => {}} />
      </Activity>
    </QueryClientProvider>
  );
  const view = render(tree('visible'));
  return { ...view, applied, show: (mode: 'visible' | 'hidden') => view.rerender(tree(mode)) };
}
async function send() {
  const user = userEvent.setup();
  const dialog = await screen.findByRole('dialog', { name: 'Assign reviewer' });
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Assign reviewer' })).toBeEnabled());
  await user.type(within(dialog).getByRole('textbox'), 'North desk');
  await user.click(within(dialog).getByRole('button', { name: 'Assign reviewer' }));
  await waitFor(() => expect(answer).toBeTypeOf('function'));
}

test('a command answered after its form has gone still has what it wrote read again', async () => {
  const drawn = draw(1);
  await send();
  drawn.unmount();
  await act(async () => answer!());
  await waitFor(() => expect(drawn.applied).toHaveBeenCalledTimes(1));
});

test('a command answered after the person signed out reads nothing', async () => {
  const drawn = draw(2);
  await send();
  drawn.unmount();
  establishSessionIdentity({ signedIn: true, accountId: 'other', appId: 'loans' });
  await act(async () => answer!());
  await act(async () => void (await new Promise((done) => setTimeout(done, 10))));
  expect(drawn.applied).not.toHaveBeenCalled();
});

test('a form whose command was answered while its page was hidden says so when it is shown', async () => {
  const drawn = draw(3);
  await send();
  drawn.show('hidden');
  await act(async () => answer!());
  drawn.show('hidden');
  drawn.show('visible');
  expect(await screen.findByRole('dialog')).toHaveTextContent('Assigned.');
  expect(drawn.applied).toHaveBeenCalledTimes(1);
});
