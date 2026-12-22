/** The assistant's memory drawer: what is typed while a save is out is kept, and a scope is a choice, not another read. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const assistantApi = vi.hoisted(() => vi.fn());
vi.mock('./assistantRequest.js', async (original) => ({ ...(await original<object>()), assistantApi }));
const { AssistantMemoryDrawer } = await import('./AssistantMemoryDrawer.js');

const memory = (id: string, content: string) => ({
  id,
  scope: 'person',
  agent: 'desk',
  content,
  source: 'person',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
});
let stored = [memory('one', 'Prefers email'), memory('two', 'Works Mondays')];
let answer: Promise<void> | undefined;
beforeEach(() => {
  stored = [memory('one', 'Prefers email'), memory('two', 'Works Mondays')];
  answer = undefined;
  assistantApi.mockReset();
  assistantApi.mockImplementation(async (_path: string, body?: { id?: string; content?: string }) => {
    if (!body) return { memories: stored, scopes: ['person', 'app'], maxItems: 50, canWriteShared: true };
    await answer;
    stored = stored.map((each) => (each.id === body.id ? { ...each, content: body.content! } : each));
    return {};
  });
});
afterEach(cleanup);

test('words typed while a memory is being saved are kept', async () => {
  render(<AssistantMemoryDrawer app="desk" onClose={() => {}} />);
  await screen.findByText('Prefers email');
  const box = screen.getAllByRole('textbox').find((each) => each.tagName === 'TEXTAREA')!;
  let saved!: () => void;
  answer = new Promise((done) => (saved = done));
  fireEvent.change(box, { target: { value: 'Likes short replies' } });
  fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
  fireEvent.change(box, { target: { value: 'Likes short replies. Never calls' } });
  await act(async () => saved());
  expect(box).toHaveValue('Likes short replies. Never calls');
});

test('a memory opened for editing while another is being saved stays open', async () => {
  render(<AssistantMemoryDrawer app="desk" onClose={() => {}} />);
  await screen.findByText('Prefers email');
  const edits = () => screen.getAllByRole('button', { name: /edit/i });
  fireEvent.click(edits()[0]!);
  let saved!: () => void;
  answer = new Promise((done) => (saved = done));
  fireEvent.change(screen.getByDisplayValue('Prefers email'), { target: { value: 'Prefers a call' } });
  fireEvent.keyDown(screen.getByDisplayValue('Prefers a call'), { key: 'Enter', ctrlKey: true });
  fireEvent.click(edits()[0]!);
  fireEvent.change(screen.getByDisplayValue('Works Mondays'), { target: { value: 'Works Tuesdays' } });
  await act(async () => saved());
  expect(await screen.findByText('Prefers a call')).toBeInTheDocument();
  expect(screen.getByDisplayValue('Works Tuesdays')).toBeInTheDocument();
});

test('choosing who a memory is for reads nothing again', async () => {
  render(<AssistantMemoryDrawer app="desk" onClose={() => {}} />);
  await screen.findByText('Prefers email');
  const reads = assistantApi.mock.calls.length;
  fireEvent.click(document.querySelector('.assistant-memory-drawer [data-slot="select-trigger"], form [aria-haspopup="listbox"]')!);
  fireEvent.click(screen.getAllByRole('option')[1]!);
  await act(async () => {});
  expect(assistantApi).toHaveBeenCalledTimes(reads);
});
