/**
 * A move drawn before the server has it (optimisticMoves.ts): drawn at once, taken back on a refusal, kept after it
 * applies until the rows read say the same, run one after another, and read again once when the last is done.
 */
import { Activity } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useOptimisticMoves } from './optimisticMoves.js';

type Row = { id: string; lane: string };
let hook: ReturnType<typeof useOptimisticMoves<Row>>;
function Host({ rows, idle }: { rows: Row[]; idle?: () => Promise<unknown> }) {
  hook = useOptimisticMoves(rows, (row) => row.id, idle);
  return (
    <ol>
      {hook.rows.map((row) => (
        <li key={row.id}>{`${row.id}:${row.lane}${hook.pending(row.id) ? `:${hook.pending(row.id)}` : ''}`}</li>
      ))}
    </ol>
  );
}
const drawn = () => [...document.querySelectorAll('li')].map((item) => item.textContent);
const rows: Row[] = [
  { id: 'a', lane: 'new' },
  { id: 'b', lane: 'new' },
];
afterEach(cleanup);

test('a move is drawn at once, a refused one goes back, and an applied one stays until the rows agree', async () => {
  const view = render(<Host rows={rows} />);
  let move = 0;
  act(() => void (move = hook.begin([['a', { lane: 'done' }]])));
  expect(drawn()).toEqual(['a:done:saving', 'b:new']);
  act(() => hook.undo(move));
  expect(drawn()).toEqual(['a:new', 'b:new']);
  act(() => void (move = hook.begin([['b', { lane: 'done' }]], 'asking')));
  expect(drawn()).toEqual(['a:new', 'b:done:asking']);
  act(() => hook.saving(move));
  act(() => hook.saved(move));
  // Applied, and the rows still say the old lane: drawn where it was moved, no longer pending.
  expect(drawn()).toEqual(['a:new', 'b:done']);
  view.rerender(<Host rows={[rows[0], { id: 'b', lane: 'done' }]} />);
  expect(drawn()).toEqual(['a:new', 'b:done']);
});

test('moves run one after another, and the rows are read again once, after the last', async () => {
  const idle = vi.fn(async () => undefined);
  render(<Host rows={rows} idle={idle} />);
  const order: string[] = [];
  let first!: () => void;
  act(() => {
    hook.enqueue(() => new Promise<void>((resolve) => (first = () => (order.push('first'), resolve()))));
    hook.enqueue(async () => void order.push('second'));
  });
  expect(hook.busy()).toBe(true);
  await vi.waitFor(() => expect(first).toBeTypeOf('function'));
  expect(order).toEqual([]);
  await act(async () => first());
  await vi.waitFor(() => expect(idle).toHaveBeenCalledTimes(1));
  expect(order).toEqual(['first', 'second']);
  expect(hook.busy()).toBe(false);
});

/** A read again that ends when the test says so. */
const reads = () => {
  const open: Array<{ done: () => void; fail: (error: Error) => void }> = [];
  return { open, idle: () => new Promise<void>((done, fail) => void open.push({ done, fail })) };
};
const tick = (ms = 0) => act(async () => void (await new Promise((done) => setTimeout(done, ms))));
const move = (id: string, lane: string, task: (token: number) => Promise<void> | void) => {
  act(() => {
    const token = hook.begin([[id, { lane }]]);
    hook.enqueue(async () => void (await task(token)));
  });
};

test('a move saved while the one before it is being let go stays drawn until its own read', async () => {
  const { open, idle } = reads();
  const view = render(<Host rows={rows} idle={idle} />);
  move('a', 'done', (token) => hook.saved(token));
  await vi.waitFor(() => expect(open).toHaveLength(1));
  view.rerender(<Host rows={[{ id: 'a', lane: 'done' }, rows[1]]} idle={idle} />);
  await act(async () => open[0].done());
  // Inside the frame before the first is let go: a second move, saved at once, whose read is still out.
  move('b', 'done', (token) => hook.saved(token));
  await vi.waitFor(() => expect(open).toHaveLength(2));
  await tick(60);
  expect(drawn()).toEqual(['a:done', 'b:done']);
  await act(async () => open[1].done());
  await tick(60);
  // The read says otherwise, so the move is let go: what is stored is the truth.
  expect(drawn()).toEqual(['a:done', 'b:new']);
});

test('a read again that fails keeps a saved move drawn, and the next move is still written', async () => {
  const { open, idle } = reads();
  const view = render(<Host rows={rows} idle={idle} />);
  move('a', 'done', (token) => hook.saved(token));
  await vi.waitFor(() => expect(open).toHaveLength(1));
  await act(async () => open[0].fail(new Error('offline')));
  await tick(60);
  // It is saved: the rows held are only older than it.
  expect(drawn()).toEqual(['a:done', 'b:new']);
  const wrote = vi.fn();
  move('b', 'done', (token) => (wrote(), hook.saved(token)));
  await vi.waitFor(() => expect(wrote).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(open).toHaveLength(2));
  view.rerender(<Host rows={rows.map((row) => ({ ...row, lane: 'done' }))} idle={idle} />);
  await act(async () => open[1].done());
  await tick(60);
  expect(drawn()).toEqual(['a:done', 'b:done']);
});

test('a move answered while its list is hidden is settled when the list is shown again', async () => {
  const idle = vi.fn(async () => undefined);
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Host rows={rows} idle={idle} />
    </Activity>
  );
  const view = render(page('visible'));
  let refuse!: () => void;
  move('a', 'done', (token) => new Promise<void>((done) => (refuse = () => (hook.undo(token), done()))));
  await vi.waitFor(() => expect(refuse).toBeTypeOf('function'));
  view.rerender(page('hidden'));
  await act(async () => refuse());
  await tick(60);
  // Hidden, there is nothing on screen to read: what it held is marked old, and is read once it is shown.
  expect(idle).toHaveBeenCalledTimes(1);
  view.rerender(page('visible'));
  expect(drawn()).toEqual(['a:new', 'b:new']);
  await tick();
  expect(idle).toHaveBeenCalledTimes(2);
});

test('a list left a moment after its read leaves nothing running, and one hidden then still lets go once shown', async () => {
  const hidden = (shown: boolean) => (
    <Activity mode={shown ? 'visible' : 'hidden'}>
      <Host rows={rows} idle={async () => undefined} />
    </Activity>
  );
  const settle = async () => {
    move('a', 'done', (token) => hook.saved(token));
    // The read has answered and the frame after it has not come.
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(drawn()[0]).toBe('a:done');
  };
  vi.useFakeTimers();
  try {
    const view = render(hidden(true));
    await settle();
    view.rerender(hidden(false));
    await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
    view.rerender(hidden(true));
    await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
    expect(drawn()[0]).toBe('a:new');
    await settle();
    const before = vi.getTimerCount();
    view.unmount();
    expect(vi.getTimerCount()).toBeLessThan(before);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
