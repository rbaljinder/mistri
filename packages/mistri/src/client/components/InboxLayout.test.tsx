/** A reply sent from the inbox while its reader goes on to another thread: neither thread's words are the other's. */
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const { toast, api, paint } = vi.hoisted(() => ({ toast: vi.fn(), api: vi.fn(), paint: vi.fn() }));
const table = {
  id: 'thread',
  name: 'thread',
  columns: [
    { name: 'id', primaryKey: true },
    { name: 'notes', primaryKey: false },
  ],
};
vi.mock('@mistriwork/kit/client/core.js', async (original) => ({
  ...(await original<object>()),
  toast,
  api,
  render: paint,
  findTable: () => table,
}));
const { InboxLayout } = await import('./InboxLayout.js');

afterEach(() => {
  cleanup();
  toast.mockReset();
});

const thread = (id: number, onReply: (text: string) => Promise<void>) => (
  <InboxLayout
    key="inbox"
    list={<div />}
    detail={<div />}
    record={{ id, sender: `Sender ${id}` }}
    recordRef={{ table: 'thread', id, label: `Thread ${id}` }}
    detailTitle={`Thread ${id}`}
    inbox={{ sender: 'sender' }}
    onReply={onReply}
    selected
  />
);
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const send = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: /(send|add) reply/i }));
};
const later = () => {
  let done!: () => void, fail!: (error: Error) => void;
  const until = new Promise<void>((yes, no) => ((done = yes), (fail = no)));
  return { until, done, fail };
};

test('a reply taken late does not empty the box of the thread opened since, which can be written in meanwhile', async () => {
  const one = later();
  const view = render(thread(1, () => one.until));
  send('To the first');
  view.rerender(thread(2, () => one.until));
  expect(box()).toBeEnabled();
  fireEvent.change(box(), { target: { value: 'To the second' } });
  await act(async () => one.done());
  expect(box().value).toBe('To the second');
});

test('a reply refused after the reader went on is said, not put on the wrong thread, and is there on going back', async () => {
  const one = later();
  const view = render(thread(1, () => one.until));
  send('To the first');
  view.rerender(thread(2, () => one.until));
  await act(async () => one.fail(new Error('Offline.')));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(box().value).toBe('');
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Offline.'), 'error');
  view.rerender(thread(1, () => one.until));
  expect(box().value).toBe('To the first');
});

test('a reply refused once its reader is back on its thread puts the words back in the box', async () => {
  const one = later();
  const view = render(thread(7, () => one.until));
  send('To the seventh');
  view.rerender(thread(2, () => one.until));
  view.rerender(thread(7, () => one.until));
  await act(async () => one.fail(new Error('Offline.')));
  expect(screen.getByRole('alert')).toHaveTextContent('Offline.');
  expect(box().value).toBe('To the seventh');
});

test('a reply refused once the room has started over is there when its thread is opened again', async () => {
  const one = later();
  const view = render(thread(1, () => one.until));
  send('To the first');
  view.unmount();
  await act(async () => one.fail(new Error('Offline.')));
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Offline.'), 'error');
  const again = render(thread(1, async () => {}));
  expect(box().value).toBe('To the first');
  fireEvent.click(screen.getByRole('button', { name: /(send|add) reply/i }));
  await vi.waitFor(() => expect(box().value).toBe(''));
  again.unmount();
  // Sent now: the thread starts blank again.
  render(thread(1, async () => {}));
  expect(box().value).toBe('');
});

test('a reply saved on the record asks for its rows again, and never starts the room over under the thread opened since', async () => {
  const saved = later();
  api.mockReturnValueOnce(saved.until);
  const record = (id: number) => (
    <InboxLayout
      list={<div />}
      record={{ id, notes: null }}
      recordRef={{ table: 'thread', id }}
      inbox={{ sender: 'sender' }}
      replyColumn="notes"
      onRecordUpdated={updated}
      selected
    />
  );
  const updated = vi.fn();
  const view = render(record(1));
  send('To the first');
  await vi.waitFor(() => expect(api).toHaveBeenCalled());
  view.rerender(record(2));
  await act(async () => saved.done());
  expect(updated).not.toHaveBeenCalled();
  expect(paint).not.toHaveBeenCalled();
});

test('a reply kept on the record is not called sent, says where it is kept, and is offered only where it may be', () => {
  const kept = (column: string) => (
    <InboxLayout
      list={<div />}
      record={{ id: 1, notes: null }}
      recordRef={{ table: 'thread', id: 1 }}
      inbox={{ sender: 'sender' }}
      replyColumn={column}
      selected
    />
  );
  const view = render(kept('notes'));
  expect(screen.queryByRole('button', { name: /send/i })).toBeNull();
  expect(screen.getByRole('button', { name: 'Add reply' })).toBeTruthy();
  expect(screen.getByText('Added to Notes. No message is sent.')).toBeTruthy();
  // The key is no field to write into.
  view.rerender(kept('id'));
  expect(screen.queryByRole('textbox')).toBeNull();
});
