/**
 * An action confirmed by its host, on a page that may be kept hidden (`<Activity>`) while the answer is on its way,
 * and one let go of (`reset`) before it has answered.
 */
import { Activity } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useConfirmedAction } from '../workspace.js';

afterEach(cleanup);

const later = <T,>() => {
  let done!: (value: T) => void, fail!: (error: unknown) => void;
  const until = new Promise<T>((yes, no) => ((done = yes), (fail = no)));
  return { until, done, fail };
};
function Save({ run }: { run: (input: string) => Promise<string> }) {
  const action = useConfirmedAction({ run });
  return (
    <>
      <button disabled={action.pending} onClick={() => void action.run('x')}>
        Save
      </button>
      <button onClick={action.reset}>Reset</button>
      <output>{action.status}</output>
      {action.error && <p role="alert">{action.error.message}</p>}
    </>
  );
}
const page = (run: (input: string) => Promise<string>, shown = true) => (
  <Activity mode={shown ? 'visible' : 'hidden'}>
    <Save run={run} />
  </Activity>
);
const status = () => document.querySelector('output')!.textContent;

it('says how a run ended while its page was hidden, once the page is shown again', async () => {
  const answer = later<string>();
  const view = render(page(() => answer.until));
  fireEvent.click(screen.getByText('Save'));
  expect(status()).toBe('pending');
  view.rerender(page(() => answer.until, false));
  await act(async () => answer.fail({ status: 422, message: 'Too long.' }));
  view.rerender(page(() => answer.until));
  await act(async () => {});
  expect(status()).toBe('error');
  expect(screen.getByRole('alert').textContent).toBe('Too long.');
});

it('a reset lets go of the run that is out: the next one is sent, and the old answer is not drawn', async () => {
  const answers = [later<string>(), later<string>()];
  const run = vi.fn(() => answers[run.mock.calls.length - 1].until);
  render(page(run));
  fireEvent.click(screen.getByText('Save'));
  fireEvent.click(screen.getByText('Reset'));
  expect(status()).toBe('idle');
  fireEvent.click(screen.getByText('Save'));
  expect(run).toHaveBeenCalledTimes(2);
  await act(async () => answers[0].fail(new Error('The old one failed.')));
  expect(status()).toBe('pending');
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => answers[1].done('ok'));
  expect(status()).toBe('confirmed');
});

it('a reset is not drawn over by the run it let go of', async () => {
  const answer = later<string>();
  render(page(() => answer.until));
  fireEvent.click(screen.getByText('Save'));
  fireEvent.click(screen.getByText('Reset'));
  await act(async () => answer.done('ok'));
  expect(status()).toBe('idle');
});
