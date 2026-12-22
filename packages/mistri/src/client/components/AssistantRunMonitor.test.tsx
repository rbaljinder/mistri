/* What is drawn, and so what Cancel and Resume act on, is the run that is open: however late another run's read, stream
   or answer comes. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { establishSessionIdentity } from '../../../../kit/src/client/sessionIdentity.js';
import { configureSessionLifecycle } from '../../../../kit/src/client/sessionLifecycle.js';
import { setAppRequestScope } from '../../../../kit/src/client/requestIdentity.js';
import { state } from '../../../../kit/src/client/core.js';
import { AssistantRunMonitor } from './AssistantRunMonitor.js';

const headers = { 'x-mistri-account': 'ada', 'content-type': 'application/json' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
const run = (id: string, status = 'completed') => ({
  id,
  conversation: `c_${id}`,
  title: `Audit ${id}`,
  prompt: `Look into ${id}`,
  agent: '',
  status,
  steps: 1,
  tokens: 10,
  summary: '',
  createdAt: '2026-11-27T10:00:00Z',
  updatedAt: '2026-11-27T10:05:00Z',
  finishedAt: '',
  live: status === 'running',
});
/** A stream the test writes to, and may cut. */
function wire() {
  let to!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => void (to = controller) });
  return {
    answer: () => new Response(body, { headers: { ...headers, 'content-type': 'text/event-stream' } }),
    say: (event: string, data: unknown) => to.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
    cut: () => to.error(new TypeError('network')),
  };
}
const held = <T,>() => {
  let give!: (value: T) => void;
  const answer = new Promise<T>((done) => (give = done));
  return { answer, give };
};

let runs: ReturnType<typeof run>[];
let routes: Record<string, (id: string) => Response | Promise<Response>>;
const words = (id: string) => [{ type: 'text', text: `Findings of ${id}.` }];
const detail = (id: string) => json({ run: runs.find((each) => each.id === id), items: words(id) });

beforeEach(() => {
  configureSessionLifecycle({ onLock: () => {} });
  establishSessionIdentity({ signedIn: true, accountId: 'ada', appId: 'compass' });
  setAppRequestScope(true);
  state.activeConnection = 'compass';
  runs = [run('one'), run('two')];
  routes = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const at = new URL(String(url), 'http://app.test');
      const path = at.pathname.replace('/api/assistant/', '');
      const id = at.searchParams.get('id') ?? (init?.body ? (JSON.parse(String(init.body)) as { id?: string }).id : undefined) ?? '';
      if (routes[path]) return routes[path](id);
      if (path === 'runs') return json({ runs, ready: true });
      if (path === 'runs/detail') return detail(id);
      return json({}, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  state.activeConnection = null;
});

function draw() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AssistantRunMonitor
        app="compass"
        config={{ maxConcurrent: 2, maxSteps: 12, presets: [] } as never}
        assistant={{} as never}
        agents={[]}
        initialRunId={null}
        onClose={() => {}}
        onOpenConversation={() => {}}
        onFollow={() => {}}
      />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}
type User = ReturnType<typeof userEvent.setup>;
const inspect = async (user: User, id: string) => {
  const card = (await screen.findByText(`Audit ${id}`)).closest('li') as HTMLElement;
  await user.click(within(card).getByRole('button', { name: 'Inspect' }));
};
const back = (user: User) => user.click(screen.getByRole('button', { name: '← All runs' }));

test('a run read late is not drawn under the one opened since', async () => {
  const slow = held<Response>();
  routes['runs/detail'] = (id) => (id === 'one' ? slow.answer : detail(id));
  const user = draw();
  await inspect(user, 'one');
  await back(user);
  await inspect(user, 'two');
  expect(await screen.findByText('Findings of two.')).toBeInTheDocument();
  await act(async () => slow.give(detail('one')));
  expect(screen.getByText('Findings of two.')).toBeInTheDocument();
  expect(screen.queryByText('Findings of one.')).not.toBeInTheDocument();
  expect(screen.getByText('Audit two')).toBeInTheDocument();
});

test('a run resumed, then left for another, takes nothing from the one open now', async () => {
  runs = [run('one', 'failed'), run('two', 'running')];
  const [resumed, first, second] = [held<Response>(), wire(), wire()];
  const followed: string[] = [];
  routes['runs/resume'] = () => resumed.answer;
  routes['runs/stream'] = (id) => {
    followed.push(id);
    return (id === 'one' ? first : second).answer();
  };
  const user = draw();
  await inspect(user, 'one');
  await user.click(await screen.findByRole('button', { name: 'Resume' }));
  await back(user);
  await inspect(user, 'two');
  await waitFor(() => expect(followed).toEqual(['two']));
  await act(async () => resumed.give(json({ run: run('one', 'running') }, 202)));
  await act(async () => second.say('text', { delta: 'And one more.' }));
  expect(await screen.findByText('And one more.')).toBeInTheDocument();
  expect(screen.getByText('Audit two')).toBeInTheDocument();
  expect(followed).toEqual(['two']);
});

test('a run cancelled from the list, then opened, says it was cancelled', async () => {
  runs = [run('one', 'running')];
  const cancelled = held<Response>();
  routes['runs/cancel'] = () => cancelled.answer;
  routes['runs/stream'] = () => wire().answer();
  const user = draw();
  await user.click(await screen.findByRole('button', { name: 'Cancel' }));
  await inspect(user, 'one');
  await screen.findByText('Findings of one.');
  runs = [run('one', 'cancelled')];
  await act(async () => cancelled.give(json({ run: run('one', 'cancelled') })));
  expect(await screen.findByRole('button', { name: 'Resume' })).toBeInTheDocument();
});

test('a run deleted from the list, then opened, closes once it is gone', async () => {
  const deleted = held<Response>();
  routes['runs/delete'] = () => deleted.answer;
  const user = draw();
  await user.click((await screen.findAllByRole('button', { name: 'Delete' }))[0]!);
  await inspect(user, 'one');
  await screen.findByText('Findings of one.');
  runs = [run('two')];
  await act(async () => deleted.give(json({ deleted: true })));
  expect(screen.queryByText('Findings of one.')).not.toBeInTheDocument();
  expect(await screen.findByText('Audit two')).toBeInTheDocument();
});

test('a run whose stream drops is read again, and says it is over once it is', async () => {
  runs = [run('one', 'running')];
  const lost = wire();
  routes['runs/stream'] = () => lost.answer();
  const user = draw();
  await inspect(user, 'one');
  expect(await screen.findByText('Findings of one.')).toBeInTheDocument();
  await act(async () => lost.say('text', { delta: 'Half a sen' }));
  runs = [run('one', 'completed')];
  await act(async () => lost.cut());
  await waitFor(() => expect(screen.queryByText('Half a sen')).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
});

test('a run still going after its stream dropped is followed again', async () => {
  runs = [run('one', 'running')];
  const streams = [wire(), wire()];
  let followed = 0;
  routes['runs/stream'] = () => streams[followed++]!.answer();
  const user = draw();
  await inspect(user, 'one');
  await waitFor(() => expect(followed).toBe(1));
  await act(async () => streams[0]!.cut());
  await waitFor(() => expect(followed).toBe(2), { timeout: 4000 });
  await act(async () => streams[1]!.say('text', { delta: 'Back again.' }));
  expect(await screen.findByText('Back again.')).toBeInTheDocument();
});

test('a run started from the list does not take the person out of the one they opened meanwhile', async () => {
  const started = held<Response>();
  const list = vi.fn(() => json({ runs, ready: true }));
  let asked = 0;
  routes.runs = () => (vi.mocked(fetch).mock.calls.at(-1)?.[1]?.method === 'POST' ? (asked++, started.answer) : list());
  const user = draw();
  await screen.findByText('Audit two');
  await user.type(screen.getByRole('textbox'), 'Audit three');
  await user.click(screen.getByRole('button', { name: 'Run in background' }));
  expect(asked).toBe(1);
  await inspect(user, 'two');
  await screen.findByText('Findings of two.');
  runs = [...runs, run('three')];
  await act(async () => started.give(json({ run: run('three') }, 202)));
  expect(screen.getByText('Findings of two.')).toBeInTheDocument();
});
