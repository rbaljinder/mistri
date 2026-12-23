/** A free-form page's changes to its own address, on the real walk: several in one handler, one of them a step Back returns from. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { DashboardDef } from '@mistriwork/kit/client/components/dashboardModel.js';
import type { PageEntry } from '@mistriwork/kit/client/components/pageModel.js';
import type { UiPageFrame } from './sdk/context.js';

const held = vi.hoisted(() => ({ frame: undefined as unknown }));
vi.mock('./sdk/CustomPage.js', () => ({
  CustomPageBody: ({ frame }: { frame: UiPageFrame }) => {
    held.frame = frame;
    return <p>the page</p>;
  },
}));
const { FreePage } = await import('./FreePage.js');
const { currentEntry, state } = (await import('@mistriwork/kit/client/core.js')) as unknown as {
  currentEntry: () => PageEntry;
  state: { stack: PageEntry[] };
};
const { pagePlace } = await import('@mistriwork/kit/client/components/dashboardModel.js');

const page = { reads: [], commands: [], params: ['list', 'line'] };
const dashboard = { id: 'walk', label: 'Pick walk', sections: [{ kind: 'custom' }], page } as unknown as DashboardDef;
const frame = () => held.frame as UiPageFrame;
const place = (entry: PageEntry) => pagePlace(dashboard, entry.rootBody);

beforeEach(() => {
  state.stack = [{ kind: 'page', pageId: 'dash:walk', label: 'Pick walk' } as unknown as PageEntry];
});
afterEach(() => {
  cleanup();
  state.stack = [];
});

test('a step and the change after it in one handler both land, and the place left keeps its address', async () => {
  const left = currentEntry();
  render(<FreePage entry={left} dashboard={dashboard} page={page} />);
  await screen.findByText('the page');
  act(() => {
    frame().set('line', '3');
  });
  act(() => {
    frame().set('list', '12', { push: true });
    frame().set('line', undefined);
  });
  expect(state.stack).toHaveLength(2);
  expect(place(currentEntry())).toEqual({ list: '12' });
  // Back's place is as it was left.
  expect(place(left)).toEqual({ line: '3' });
});

test('a frame whose page has been left changes nothing', async () => {
  const left = currentEntry();
  render(<FreePage entry={left} dashboard={dashboard} page={page} />);
  await screen.findByText('the page');
  const elsewhere = { kind: 'page', pageId: 'dash:other', label: 'Other' } as unknown as PageEntry;
  state.stack.push(elsewhere);
  act(() => frame().set('list', '12'));
  expect(elsewhere.rootBody).toBeUndefined();
  expect(left.rootBody).toBeUndefined();
});
