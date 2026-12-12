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
