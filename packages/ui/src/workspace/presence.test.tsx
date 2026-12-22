/** What a reader is doing, told to a host that may take its words in either order: one at a time, the last meant last. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePresence } from '../workspace.js';

afterEach(cleanup);

it('says the last thing meant last, however slowly the word before it is taken', async () => {
  const heard: string[] = [];
  const waiting: Array<() => void> = [];
  const publish = vi.fn(
    (record: string, editing: boolean) =>
      new Promise<void>((done) =>
        waiting.push(() => {
          heard.push(`${record} ${editing ? 'editing' : 'viewing'}`);
          done();
        }),
      ),
  );
  const take = (at: number) => act(async () => waiting.splice(at, 1)[0]?.());
  const view = renderHook(({ record, editing }: { record: string; editing: boolean }) => usePresence(record, editing, publish), {
    initialProps: { record: 'a', editing: false },
  });
  view.rerender({ record: 'a', editing: true });
  view.rerender({ record: 'b', editing: true });
  // The host takes the last word it was sent first.
  while (waiting.length) await take(waiting.length - 1);
  expect(heard.at(-1)).toBe('b editing');
});

it('says nothing more once it is gone, though a word was waiting its turn', async () => {
  const waiting: Array<() => void> = [];
  const publish = vi.fn(() => new Promise<void>((done) => waiting.push(done)));
  const view = renderHook(({ editing }: { editing: boolean }) => usePresence('a', editing, publish), { initialProps: { editing: false } });
  view.rerender({ editing: true });
  view.unmount();
  await act(async () => waiting.forEach((done) => done()));
  const calls = publish.mock.calls.length;
  await act(async () => {});
  expect(publish).toHaveBeenCalledTimes(calls);
  expect(calls).toBeLessThanOrEqual(2);
});
