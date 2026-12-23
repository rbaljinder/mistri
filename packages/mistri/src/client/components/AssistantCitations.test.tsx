/** An answer's sources: a number pressed in the words brings up its own answer's source, and a list folded by hand stays folded. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { CitationsCard, citedCard } from './AssistantCitations.js';
import { turnCitations } from './AssistantPanelBlocks.js';
import type { Citation, CitationsItem, PanelItem } from './assistantStream.js';

const source = (ref: number): Citation => ({
  ref,
  source: 'playbooks',
  sourceLabel: 'Playbooks',
  resource: 'playbook',
  title: `Source ${ref}`,
  snippet: `Words of ${ref}`,
});
const list = (id: string, count: number): CitationsItem => ({
  type: 'citations',
  id,
  query: 'q',
  items: Array.from({ length: count }, (_, i) => source(i + 1)),
});
const scrolled = vi.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = scrolled;
});
afterEach(() => {
  cleanup();
  scrolled.mockReset();
});

test('a list unfolds for the source pressed, once: folded again by hand, it stays folded', async () => {
  const user = userEvent.setup();
  const item = list('a', 6);
  const view = render(<CitationsCard item={item} onFollow={() => {}} />);
  expect(screen.queryByText('Source 6')).toBeNull();
  view.rerender(<CitationsCard item={item} cited={{ ref: 6 }} onFollow={() => {}} />);
  expect(screen.getByText('Source 6')).toBeInTheDocument();
  expect(scrolled).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: '−' }));
  expect(screen.queryByText('Source 6')).toBeNull();
  // The same number pressed again is asked for again.
  view.rerender(<CitationsCard item={item} cited={{ ref: 6 }} onFollow={() => {}} />);
  expect(screen.getByText('Source 6')).toBeInTheDocument();
  expect(scrolled).toHaveBeenCalledTimes(2);
});

test("a number names its own answer's source: every answer numbers from 1", () => {
  const items = [
    { type: 'person', text: 'one' },
    { type: 'text', text: 'See [1].' },
    list('first', 2),
    { type: 'person', text: 'two' },
    { type: 'text', text: 'See [1].' },
    list('second', 1),
  ] as unknown as PanelItem[];
  const card = (at: number, ref: number) => citedCard(items, turnCitations(items, at)?.get(ref));
  expect(card(1, 1)).toBe('first');
  expect(card(4, 1)).toBe('second');
  expect(card(4, 2)).toBeUndefined();
});
