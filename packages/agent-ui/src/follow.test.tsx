/** What an agent writes is followed as it arrives: the terminal, the thread, an artifact's versions and a run's stream. */
import { afterEach, expect, test } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { scroller } from '../../../test/scroller.js';
import { AgentThread, ArtifactViewer, TerminalOutput } from './index.js';
import { useAgentDagStream } from './agentDagStream.js';

afterEach(cleanup);

const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`);

test('a terminal goes on following a stream that outruns its own scroll, and stops for a reader who scrolls up', () => {
  const at = (count: number) => <TerminalOutput lines={lines(count)} />;
  const view = render(at(10));
  const body = view.container.querySelector('.aui-terminal-body')!;
  const box = scroller(body, 200, 1000);
  view.rerender(at(20));
  expect(body.scrollTop).toBe(800);
  // More lines are in the page before the browser tells of that scroll.
  box.grow(2000);
  fireEvent.scroll(body);
  expect(screen.queryByRole('button', { name: 'Follow tail' })).toBeNull();
  view.rerender(at(30));
  expect(body.scrollTop).toBe(1800);
  body.scrollTop = 900;
  fireEvent.scroll(body);
  fireEvent.click(screen.getByRole('button', { name: 'Follow tail' }));
  expect(body.scrollTop).toBe(1800);
});

test('a thread does the same', () => {
  const at = (words: string) => <AgentThread stickyScroll messages={[{ id: 'm1', role: 'assistant', content: words }]} />;
  const view = render(at('one'));
  const thread = view.container.querySelector('.kit-agent-thread')!;
  const box = scroller(thread, 200, 1000);
  view.rerender(at('one two'));
  box.grow(2000);
  fireEvent.scroll(thread);
  view.rerender(at('one two three'));
  expect(thread.scrollTop).toBe(1800);
  thread.scrollTop = 900;
  fireEvent.scroll(thread);
  box.grow(3000);
  view.rerender(at('one two three four'));
  expect(thread.scrollTop).toBe(900);
  expect(screen.getByRole('button', { name: /Jump to latest/ })).toBeInTheDocument();
});

test("an artifact's newest version is shown as it arrives, until one is picked, and a pick is that artifact's alone", () => {
  const versions = [1, 2, 3].map((n) => ({ id: `v${n}`, label: `v${n}`, content: `words of ${n}` }));
  const at = (id: string, count: number) => (
    <ArtifactViewer artifact={{ id, title: id, kind: 'code', content: '', versions: versions.slice(0, count) as never }} />
  );
  const view = render(at('plan', 1));
  view.rerender(at('plan', 2));
  expect(screen.getByText('words of 2')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Artifact version'), { target: { value: 'v1' } });
  view.rerender(at('plan', 3));
  expect(screen.getByText('words of 1')).toBeInTheDocument();
  view.rerender(at('notes', 3));
  expect(screen.getByText('words of 3')).toBeInTheDocument();
});

const told = (type: string, runId: string) =>
  `event: ${type}\r\ndata: ${JSON.stringify({ type, runId, nodes: [{ id: runId, title: runId, status: 'running' }] })}\r\n\r\n`;

test("a run's frames are read wherever its chunks are cut, and another stream starts afresh", () => {
  const { result, rerender } = renderHook(({ url }: { url: string }) => useAgentDagStream({ url }), { initialProps: { url: '/one' } });
  const whole = told('dag.node_update', 'one');
  act(() => result.current.pushSseChunk(whole.slice(0, -1)));
  act(() => result.current.pushSseChunk(whole.slice(-1)));
  expect(result.current.state.nodes.map((node) => node.id)).toEqual(['one']);
  act(() => result.current.pushSseChunk(told('dag.complete', 'one')));
  expect(result.current.state.completed).toBe(true);
  rerender({ url: '/two' });
  expect(result.current.state).toMatchObject({ runId: null, nodes: [], completed: false });
});
