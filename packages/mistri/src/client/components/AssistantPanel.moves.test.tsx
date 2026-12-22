/* The panel is the conversation it shows: what a turn, a delete or a proposal left behind answers does not reach the one
   opened since. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bridgeShell } from '../../../../../test/shellBridge.js';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AssistantPanel } from './AssistantPanel.js';
import { establishSessionIdentity } from '../../../../kit/src/client/sessionIdentity.js';
import { configureSessionLifecycle } from '../../../../kit/src/client/sessionLifecycle.js';
import { setAppRequestScope } from '../../../../kit/src/client/requestIdentity.js';
import { state } from '../../../../kit/src/client/core.js';
import { installShell } from '../../../../kit/src/client/shellMode.js';

const mocks = vi.hoisted(() => ({ app: null as unknown }));
vi.mock('../appState.js', async (original) => ({ ...(await original<typeof import('../appState.js')>()), activeApp: () => mocks.app }));
beforeEach(bridgeShell);

const headers = { 'x-mistri-account': 'ada', 'content-type': 'application/json' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
const held = <T,>() => {
  let give!: (value: T) => void;
  const answer = new Promise<T>((done) => (give = done));
  return { answer, give };
};
/** A turn's stream the test writes to; a request the panel gives up on ends it, as the browser does. */
function turn(signal: AbortSignal | null | undefined) {
  let to!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => void (to = controller) });
  signal?.addEventListener('abort', () => to.error(new DOMException('Aborted', 'AbortError')));
  return {
    answer: new Response(body, { headers: { ...headers, 'content-type': 'text/event-stream' } }),
    say: (event: string, data: unknown) => to.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
    end: () => (to.enqueue(new TextEncoder().encode('event: done\ndata: {"state":"idle"}\n\n')), to.close()),
  };
}
const proposal = {
  id: 'p1',
  kind: 'set',
  resource: 'lead',
  action: 'startWorking',
  label: 'Start working',
  record: 'Margot Fontaine',
  key: { id: 1 },
  values: {},
  why: 'You asked.',
};
const items: Record<string, unknown[]> = {};
let turns: Array<ReturnType<typeof turn> & { path: string; body: Record<string, unknown> }>;
let routes: Record<string, (id: string) => Response | Promise<Response>>;
let client: QueryClient;

beforeEach(() => {
  configureSessionLifecycle({ onLock: () => {} });
  establishSessionIdentity({ signedIn: true, accountId: 'ada', appId: 'compass' });
  setAppRequestScope(true);
  state.activeConnection = 'compass';
  items.a = [
    { type: 'person', seq: 1, text: 'About A' },
    { type: 'text', text: 'Answer A.' },
  ];
  items.b = [
    { type: 'person', seq: 1, text: 'About B' },
    { type: 'text', text: 'Answer B.' },
  ];
  turns = [];
  routes = {};
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mocks.app = {
    id: 'compass',
    name: 'Compass',
    resources: { lead: { actions: [{ id: 'startWorking', label: 'Start working', set: { status: 'working' } }] } },
    views: {},
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const at = new URL(String(url), 'http://app.test');
      const path = at.pathname.replace('/api/', '').replace('assistant/', '');
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const id = at.searchParams.get('id') ?? (body.conversation as string | undefined) ?? '';
      if (routes[path]) return routes[path](id);
      if (path === 'assistant')
        return json({
          conversations: [
            { id: 'a', title: 'Talk A', updatedAt: '2026-11-27T10:00:00Z' },
            { id: 'b', title: 'Talk B', updatedAt: '2026-11-27T10:00:00Z' },
          ],
          ready: true,
        });
      if (path === 'conversation') return json({ conversation: { id }, items: items[id] });
      if (path === 'turn' || path === 'resolve') {
        const each = { ...turn(init?.signal), path, body };
        turns.push(each);
        return each.answer;
      }
      return json({}, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  state.activeConnection = null;
  mocks.app = null;
  installShell({ writeScope: () => true });
  localStorage.clear();
});

const draw = () => {
  const view = render(
    <QueryClientProvider client={client}>
      <AssistantPanel app="compass" record={false} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return { ...view, user: userEvent.setup() };
};
type User = ReturnType<typeof userEvent.setup>;
/** What is said in the thread, without its buttons. */
const thread = () => {
  const body = document.querySelector('.assistant-body')?.cloneNode(true) as HTMLElement | undefined;
  for (const button of body?.querySelectorAll('button') ?? []) button.remove();
  return body?.textContent ?? '';
};
const list = (user: User) => user.click(screen.getByRole('button', { name: 'Conversations' }));
const open = async (user: User, name: 'A' | 'B') => {
  await list(user);
  await user.click(await screen.findByRole('button', { name: new RegExp(`^Talk ${name}`) }));
};
const read = (name: 'A' | 'B') => screen.findByText(`Answer ${name}.`);
const ask = async (user: User, words: string) => {
  await user.type(screen.getByRole('textbox', { name: 'Message the assistant' }), `${words}{Enter}`);
  await waitFor(() => expect(turns.at(-1)?.body.text).toBe(words));
};
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));

test('a conversation opened while a turn runs is drawn as its own, with nothing of the turn left', async () => {
  const { user } = draw();
  await open(user, 'A');
  await read('A');
  await open(user, 'B');
  await read('B');
  await ask(user, 'More of B');
  await act(async () => turns[0]!.say('text', { delta: 'Half of B' }));
  await open(user, 'A');
  await read('A');
  await settle();
  expect(thread()).toBe('About AAnswer A.');
  expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
});

test('a new conversation started while a turn runs is empty', async () => {
  const { user } = draw();
  await open(user, 'A');
  await read('A');
  await ask(user, 'More of A');
  await user.click(screen.getByRole('button', { name: 'New conversation' }));
  await settle();
  expect(thread()).not.toContain('Stopped');
  expect(thread()).not.toContain('About A');
});

test('the conversation running, opened again from the list, runs on', async () => {
  const { user } = draw();
  await open(user, 'A');
  await read('A');
  await ask(user, 'More of A');
  await open(user, 'A');
  await act(async () => {
    turns[0]!.say('text', { delta: 'All of it.' });
    turns[0]!.end();
  });
  expect(await screen.findByText('All of it.')).toBeInTheDocument();
  expect(thread()).not.toContain('Stopped');
});

test('a delete answered after the person opened another conversation leaves that one open', async () => {
  const deleted = held<Response>();
  routes.delete = () => deleted.answer;
  const { user } = draw();
  await open(user, 'A');
  await read('A');
  await list(user);
  await user.click(await screen.findByRole('button', { name: 'Actions for “Talk A”' }));
  await user.click(await screen.findByRole('menuitem', { name: /Delete/ }));
  const dialog = await screen.findByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name: /Delete/ }));
  await user.click(await screen.findByRole('button', { name: /^Talk B/ }));
  await read('B');
  await act(async () => deleted.give(json({ deleted: true })));
  await settle();
  expect(thread()).toBe('About BAnswer B.');
});

test('an edit begun in one conversation is not sent as an edit of another', async () => {
  const { user } = draw();
  await open(user, 'A');
  await read('A');
  await user.type(screen.getByRole('textbox', { name: 'Message the assistant' }), '{ArrowUp}');
  expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toHaveValue('About A');
  await open(user, 'B');
  await read('B');
  await user.clear(screen.getByRole('textbox', { name: 'Message the assistant' }));
  await ask(user, 'New words');
  expect(turns[0]!.body).toMatchObject({ conversation: 'b', text: 'New words' });
  expect(turns[0]!.body).not.toHaveProperty('edit');
});

test('a proposal confirmed, then left, is told to its own conversation and drawn nowhere else', async () => {
  items.a = [
    { type: 'person', seq: 1, text: 'About A' },
    { type: 'text', text: 'Answer A.' },
    { type: 'proposal', id: 'p1', proposal },
  ];
  const written = held<Response>();
  routes.update = () => written.answer;
  const { user } = draw();
  await open(user, 'A');
  await read('A');
  await user.click(await screen.findByRole('button', { name: 'Confirm' }));
  await open(user, 'B');
  await read('B');
  await act(async () => written.give(json({ ok: true })));
  await waitFor(() => expect(turns.map((each) => [each.path, each.body.conversation])).toEqual([['resolve', 'a']]));
  await act(async () => {
    turns[0]!.say('text', { delta: 'Done with A.' });
    turns[0]!.end();
  });
  await settle();
  expect(thread()).toBe('About BAnswer B.');
  expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
});

test('words sent before a conversation is read wait for it, so its history is there', async () => {
  const slow = held<Response>();
  routes.conversation = async () => (await slow.answer).clone();
  const { user } = draw();
  await open(user, 'A');
  await user.type(screen.getByRole('textbox', { name: 'Message the assistant' }), 'Early{Enter}');
  expect(turns).toEqual([]);
  expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toHaveValue('Early');
  await act(async () => slow.give(json({ items: items.a })));
  await read('A');
  await user.type(screen.getByRole('textbox', { name: 'Message the assistant' }), '{Enter}');
  await waitFor(() => expect(turns).toHaveLength(1));
  expect(thread()).toContain('Answer A.');
});

test('a panel closed and opened again shows what was said since the conversation was first read', async () => {
  const { user, unmount } = draw();
  await open(user, 'A');
  await read('A');
  await ask(user, 'More of A');
  items.a = [...items.a!, { type: 'person', seq: 3, text: 'More of A' }, { type: 'text', text: 'The rest.' }];
  await act(async () => {
    turns[0]!.say('text', { delta: 'The rest.' });
    turns[0]!.end();
  });
  await settle();
  unmount();
  draw();
  expect(await screen.findByText('The rest.')).toBeInTheDocument();
});
