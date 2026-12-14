import { afterEach, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Observer } from './Observer.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = '';
});

function mountObserver(fetchImpl: typeof fetch) {
  vi.stubGlobal('fetch', fetchImpl);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Observer />
    </QueryClientProvider>,
  );
}

test('Observer renders latency/error KPI strip, time-window selector, request list, and proportional waterfall with copyable trace ID', async () => {
  const now = Date.now();
  const traces = [
    {
      traceId: 'req_8f2c91a4',
      seq: 2,
      start: new Date(now - 2 * 60_000).toISOString(),
      durationMs: 42,
      name: 'POST /api/run/approve_discount',
      method: 'POST',
      path: '/api/run/approve_discount',
      status: 200,
      spans: 3,
      statements: 2,
      slowStatements: 0,
      nPlusOne: 0,
      commands: [],
      logs: 0,
    },
    {
      traceId: 'req_5e1a00b2',
      seq: 1,
      start: new Date(now - 30 * 60_000).toISOString(),
      durationMs: 312,
      name: 'POST /api/tickets/escalate',
      method: 'POST',
      path: '/api/tickets/escalate',
      status: 500,
      error: 'Internal error',
      spans: 1,
      statements: 0,
      slowStatements: 0,
      nPlusOne: 0,
      commands: [],
      logs: 0,
    },
  ];
  const traceDetail = {
    ...traces[0],
    truncated: false,
    droppedSpans: 0,
    spans: [
      {
        spanId: 'sp_1',
        name: 'auth.session_verify',
        kind: 'internal',
        offsetMs: 0,
        durationMs: 3,
        attributes: {},
        status: { code: 'ok' },
      },
      {
        spanId: 'sp_2',
        parentSpanId: 'sp_1',
        name: 'sql.select_deal',
        kind: 'client',
        offsetMs: 6,
        durationMs: 12,
        attributes: { 'db.system.name': 'sqlite', 'db.operation.name': 'SELECT' },
        status: { code: 'ok' },
        detail: { sql: 'SELECT * FROM deals WHERE id = $1', params: ['deal_1'], rows: 1 },
      },
    ],
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/errors?limit=1')) return new Response(JSON.stringify({ total: 1 }));
    if (url.includes('/traces/req_8f2c91a4')) return new Response(JSON.stringify(traceDetail));
    if (url.includes('/traces')) return new Response(JSON.stringify({ traces, total: traces.length, truncated: false }));
    return new Response(JSON.stringify({}));
  });

  mountObserver(fetchMock as unknown as typeof fetch);

  expect(await screen.findByText('/api/run/approve_discount')).toBeInTheDocument();
  expect(screen.getByText('/api/tickets/escalate')).toBeInTheDocument();

  // KPI strip displays request count, p50, p95, and error rate for the 1h window.
  expect(screen.getByText('Requests (1h)')).toBeInTheDocument();
  expect(screen.getByText('p50')).toBeInTheDocument();
  expect(screen.getByText('p95')).toBeInTheDocument();
  expect(screen.getByText('50.00%')).toBeInTheDocument();

  // Narrowing to 15m filters out the 30-minute-old 500 trace and drops error rate to 0.00%.
  const scope = screen.getByRole('radiogroup', { name: 'Scope' });
  fireEvent.click(within(scope).getByRole('radio', { name: '15m' }));
  await waitFor(() => expect(screen.queryByText('/api/tickets/escalate')).toBeNull());
  expect(screen.getByText('0.00%')).toBeInTheDocument();

  // Selecting a trace opens the proportional waterfall with copyable request ID.
  fireEvent.click(screen.getByRole('link', { name: /\/api\/run\/approve_discount/ }));
  const waterfall = await screen.findByRole('listbox', { name: 'Spans' });
  expect(within(waterfall).getByRole('option', { name: /auth\.session_verify/ })).toBeInTheDocument();
  expect(within(waterfall).getByRole('option', { name: /sql\.select_deal/ })).toBeInTheDocument();
  expect(screen.getByText('req_8f2c91a4')).toBeInTheDocument();
});

test('Observer waterfall renders inline gen_ai token counts and USD cost badge on LLM spans', async () => {
  const now = Date.now();
  const trace = {
    traceId: 'req_ai_trace_1',
    seq: 1,
    start: new Date(now - 10_000).toISOString(),
    durationMs: 420,
    name: 'POST /api/assistant',
    method: 'POST',
    path: '/api/assistant',
    status: 200,
    spans: 2,
    statements: 0,
    slowStatements: 0,
    nPlusOne: 0,
    commands: [],
    logs: 0,
  };
  const detail = {
    ...trace,
    truncated: false,
    droppedSpans: 0,
    spans: [
      {
        spanId: 'sp_chat',
        name: 'gen_ai.chat claude-sonnet-4-5',
        kind: 'client',
        offsetMs: 0,
        durationMs: 310,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': 'claude-sonnet-4-5',
          'gen_ai.usage.input_tokens': 1250,
          'gen_ai.usage.output_tokens': 340,
          'gen_ai.usage.cost_usd': 0.0089,
        },
        status: { code: 'ok' },
      },
      {
        spanId: 'sp_tool',
        parentSpanId: 'sp_chat',
        name: 'gen_ai.tool query',
        kind: 'internal',
        offsetMs: 320,
        durationMs: 45,
        attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'query' },
        status: { code: 'ok' },
      },
    ],
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/errors?limit=1')) return new Response(JSON.stringify({ total: 0 }));
    if (url.includes('/traces/req_ai_trace_1')) return new Response(JSON.stringify(detail));
    if (url.includes('/traces')) return new Response(JSON.stringify({ traces: [trace], total: 1, truncated: false }));
    return new Response(JSON.stringify({}));
  });

  mountObserver(fetchMock as unknown as typeof fetch);

  fireEvent.click(await screen.findByRole('link', { name: /\/api\/assistant/ }));
  const waterfall = await screen.findByRole('listbox', { name: 'Spans' });
  expect(within(waterfall).getByText(/1250→340 tok · \$0\.0089/)).toBeInTheDocument();
  expect(within(waterfall).getByRole('option', { name: /gen_ai\.tool query/ })).toBeInTheDocument();
});

test('Activity links a logged notification to the correct App, resource and role explanation', async () => {
  location.hash = 'activity';
  const now = Date.now();
  let access: URL | undefined;
  mountObserver(async (input) => {
    const url = new URL(String(input), location.href);
    const json = (data: unknown) => new Response(JSON.stringify(data));
    if (url.pathname.endsWith('/activity'))
      return json({
        workflows: [{ app: 'forum', workflow: 'review', state: 'waiting', currentStep: 'approval', wakeAt: null, updatedAt: now }],
        testMail: true,
        mail: [{ app: 'forum', resource: 'thread', declarations: ['post'], attempt: 1, state: 'sent', at: now }],
      });
    if (url.pathname.endsWith('/status'))
      return json({
        apps: [
          { id: 'other', name: 'Other', roles: [] },
          { id: 'forum', name: 'Forum', roles: ['reader'] },
        ],
      });
    if (url.pathname.endsWith('/access')) {
      access = url;
      return json({ because: 'Writing is denied by this role.' });
    }
    return json({ total: 0, traces: [] });
  });
  expect(await screen.findByText('review')).toBeTruthy();
  expect(screen.getByText(/resources.post.notify/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Check access' }));
  expect(await screen.findByText('auth.roles.reader')).toBeTruthy();
  expect(screen.getByText('resources.thread.access')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Explain' }));
  await waitFor(() => expect(screen.getAllByText(/Writing is denied/).length).toBeGreaterThan(0));
  expect(Object.fromEntries(access!.searchParams)).toMatchObject({ app: 'forum', role: 'reader', table: 'thread' });
});
