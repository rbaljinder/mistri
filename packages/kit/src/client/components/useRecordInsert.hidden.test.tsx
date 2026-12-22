/**
 * One creation at a time (useRecordInsert.ts), in a page its host hides while the server still has it: the answer, or
 * the wait running out, is what the form says when it is shown again, and a record added meanwhile is handed on then.
 */
import { Activity } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { bridgeShell } from '../../../../../test/shellBridge.js';
import { useRecordInsert, type InsertResponse } from './useRecordInsert.js';

let settle: { done: (result: InsertResponse) => void; fail: (error: Error) => void };
const insert = vi.fn(() => new Promise<InsertResponse>((done, fail) => (settle = { done, fail })));
const added = vi.fn();
const pending = vi.fn();
let form: ReturnType<typeof useRecordInsert>;
function Form() {
  form = useRecordInsert(insert, added, pending);
  return <p role="status">{`${form.phase} ${form.problem}`.trim()}</p>;
}
const page = (mode: 'visible' | 'hidden') => (
  <Activity mode={mode}>
    <Form />
  </Activity>
);
const said = () => screen.getByRole('status').textContent;
beforeEach(() => {
  bridgeShell();
  insert.mockClear();
  added.mockClear();
  pending.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Sent, then hidden before the server answered. */
async function sentAndHidden() {
  const view = render(page('visible'));
  act(() => void form.submit({ name: 'Ada' }));
  expect(said()).toBe('pending');
  view.rerender(page('hidden'));
  return view;
}

test('a refusal that arrives while hidden is said when shown, and the form can be sent again', async () => {
  const view = await sentAndHidden();
  await act(async () => settle.fail(Object.assign(new Error('Name is taken.'), { status: 409 })));
  await act(async () => view.rerender(page('visible')));
  expect(said()).toBe('idle Name is taken.');
  expect(pending.mock.calls).toEqual([[true], [false]]);
  act(() => void form.submit({ name: 'Grace' }));
  expect(insert).toHaveBeenCalledTimes(2);
});

test('a record added while hidden is handed on once, when shown', async () => {
  const view = await sentAndHidden();
  await act(async () => settle.done({ key: { id: 7 }, outcome: 'applied' }));
  // Handing it on may open the record: nothing moves the page a person is not on.
  expect(added).not.toHaveBeenCalled();
  await act(async () => view.rerender(page('visible')));
  expect(said()).toBe('succeeded');
  expect(added.mock.calls).toEqual([[{ key: { id: 7 }, outcome: 'applied' }]]);
});

test('no answer at all is said as unconfirmed when shown, not left sending', async () => {
  vi.useFakeTimers();
  const view = await sentAndHidden();
  await act(async () => vi.advanceTimersByTime(30_000));
  await act(async () => view.rerender(page('visible')));
  await act(async () => vi.advanceTimersByTime(0));
  expect(said()).toMatch(/^uncertain /);
  expect(pending).toHaveBeenLastCalledWith(false);
});

test('a form that has gone for good hands nothing on', async () => {
  const view = await sentAndHidden();
  view.unmount();
  await act(async () => settle.done({ key: { id: 7 }, outcome: 'applied' }));
  expect(added).not.toHaveBeenCalled();
});
