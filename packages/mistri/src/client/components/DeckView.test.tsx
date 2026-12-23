/**
 * A deck's slide edited where it stands: the words typed belong to the slide they were typed on, whatever the arrows
 * do or whoever else reorders the deck meanwhile, and a save leaves the deck on the slide it saved.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';

const api = vi.hoisted(() => vi.fn());
const paint = vi.hoisted(() => vi.fn());
const openRecord = vi.hoisted(() => vi.fn());
vi.mock('@mistriwork/kit/client/core.js', async (original) => ({ ...(await original<object>()), api, openRecord, render: paint }));
const { queryClient } = await import('@mistriwork/kit/client/components/mount.js');
const { DeckView } = await import('./DeckView.js');

const column = (name: string, more: object = {}) => ({ name, type: 'TEXT', nullable: true, primaryKey: false, ...more });
const table = {
  id: 'slide',
  name: 'slide',
  schema: 'main',
  isView: false,
  columns: [column('id', { type: 'INTEGER', primaryKey: true }), column('heading'), column('position', { type: 'INTEGER' })],
} as unknown as TableMeta;
const spec = { kind: 'deck', title: 'heading', order: 'position' } as never;
const slide = (id: number, heading: string, position: number) => ({ id, heading, position });
const three = [slide(1, 'One', 1), slide(2, 'Two', 2), slide(3, 'Three', 3)];
const deck = (rows: Array<Record<string, unknown>>) => <DeckView table={table} rows={rows} spec={spec} />;
const edit = () => fireEvent.click(screen.getByRole('button', { name: 'Edit slide' }));
const title = () => document.querySelector<HTMLInputElement>('.deck-edit-title')!;
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save slide' }));
const shown = () => document.querySelector('.deck-stage-wrap .deck-slide-heading')?.textContent;

beforeEach(() => {
  api.mockReset().mockResolvedValue({});
  paint.mockReset();
  openRecord.mockReset();
});
afterEach(cleanup);

test('an arrow pressed off the boxes does not carry the draft to the next slide', async () => {
  render(deck(three));
  edit();
  fireEvent.change(title(), { target: { value: 'One, revised' } });
  fireEvent.keyDown(window, { key: 'ArrowRight' });
  save();
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  expect(api.mock.calls[0]![1]).toMatchObject({ key: { id: 1 }, values: { heading: 'One, revised' } });
});

test('a slide someone else puts first does not take the draft of the one being edited', async () => {
  const view = render(deck(three));
  edit();
  fireEvent.change(title(), { target: { value: 'One, revised' } });
  view.rerender(deck([slide(9, 'Cover', 0), ...three]));
  expect(title()).toHaveValue('One, revised');
  save();
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  expect(api.mock.calls[0]![1]).toMatchObject({ key: { id: 1 } });
});

test('a slide taken away while it is edited is not written over by its neighbour’s draft', async () => {
  const view = render(deck(three));
  edit();
  fireEvent.change(title(), { target: { value: 'One, revised' } });
  view.rerender(deck(three.slice(1)));
  expect(shown()).toBe('Two');
  expect(title()).toBeNull();
});

test('a save reads the deck again where it stands, on the slide it saved', async () => {
  const again = vi.spyOn(queryClient, 'invalidateQueries');
  render(deck(three));
  fireEvent.keyDown(window, { key: 'ArrowRight' });
  edit();
  fireEvent.change(title(), { target: { value: 'Two, revised' } });
  await act(async () => save());
  expect(again).toHaveBeenCalled();
  // Painting starts the room over, at its first slide.
  expect(paint).not.toHaveBeenCalled();
  expect(shown()).toBe('Two');
});

test('a slide moved keeps the deck on it once the rows come back in their new order', async () => {
  const view = render(deck(three));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Move slide down' })));
  expect(api).toHaveBeenCalledTimes(2);
  view.rerender(deck([slide(1, 'One', 2), slide(2, 'Two', 1), three[2]!]));
  expect(shown()).toBe('One');
});

test('a save sends what was changed of the slide as it stood, and leaves what someone else changed since', async () => {
  const wordy = { ...table, columns: [...table.columns, column('notes')] } as TableMeta;
  const noted = { ...(spec as object), notes: 'notes' } as never;
  const draw = (notes: string) => <DeckView table={wordy} rows={[{ ...three[0], notes }]} spec={noted} />;
  const view = render(draw('Before'));
  edit();
  fireEvent.change(title(), { target: { value: 'One, revised' } });
  view.rerender(draw('Written by someone else'));
  save();
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  expect(api.mock.calls[0]![1]).toMatchObject({ values: { heading: 'One, revised' }, expected: { heading: 'One' } });
  expect((api.mock.calls[0]![1] as { values: object }).values).not.toHaveProperty('notes');
});

test('editing a slide here and opening its record are two buttons with two names', () => {
  render(deck(three));
  fireEvent.click(screen.getByRole('button', { name: 'Open record' }));
  expect(openRecord).toHaveBeenCalledTimes(1);
  expect(openRecord.mock.calls[0]!.slice(0, 2)).toEqual(['slide', { id: 1 }]);
  expect(title()).toBeNull();
  edit();
  expect(title()).toHaveValue('One');
});

test('Space on a button of the presenting bar presses the button; on the one that started it, it shows the next slide', async () => {
  render(deck(three));
  const present = screen.getByRole('button', { name: 'Present' });
  present.focus();
  fireEvent.click(present);
  fireEvent.keyDown(present, { key: ' ' });
  expect(shown()).toBe('Two');
  const back = screen.getByRole('button', { name: 'Previous slide' });
  back.focus();
  // Not taken by the deck: the browser presses the button.
  expect(fireEvent.keyDown(back, { key: ' ' })).toBe(true);
  expect(shown()).toBe('Two');
});

test('a move whose second half is refused puts the first back, so no two slides share a place', async () => {
  api.mockImplementation(async (_path: string, body: { key: { id: number } }) => {
    if (body.key.id === 2) throw new Error('Changed by someone else.');
    return {};
  });
  render(deck(three));
  fireEvent.click(screen.getByRole('button', { name: 'Move slide down' }));
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
  expect(api.mock.calls.map(([, body]) => [body.key.id, body.values.position, body.expected.position])).toEqual([
    [1, 2, 1],
    [2, 1, 2],
    [1, 1, 2],
  ]);
});
