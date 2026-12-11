/**
 * Self-serve tenant security & audit log Settings UI: filter submission & reset,
 * unified event table rendering, cursor pagination ("Load more"), one-click
 * CSV / NDJSON / Excel (.xlsx) exports preserving active filters, and 403
 * admin-only / empty / error states.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';

const { fetchServer } = vi.hoisted(() => ({ fetchServer: vi.fn() }));
vi.mock('@mistriwork/kit/client/transport.js', () => ({
  fetchServer,
}));
vi.mock('@mistriwork/kit/client/sessionIdentity.js', () => ({
  captureSessionIdentity: () => ({ mode: 'authenticated', accountId: 'acct-admin', tenantRequired: true }),
  captureTenantLease: () => ({ tenantId: 'north' }),
}));

const { TenantAuditLog } = await import('./TenantAuditLog.js');

interface EntryFixture {
  id: string;
  at: string;
  kind: 'read' | 'command' | 'support' | 'account' | 'admin';
  actor: string;
  roles?: string[];
  resource?: string;
  action: string;
  record?: string;
  summary: string;
  count?: number;
}

const ENTRY_1: EntryFixture = {
  id: 'evt-1',
  at: '2026-12-11T12:00:00.000Z',
  kind: 'admin',
  actor: 'alice@north.example',
  roles: ['admin'],
  resource: 'webhooks',
  action: 'rotate_secret',
  record: 'wh-1',
  summary: 'Rotated webhook signing secret',
};

const ENTRY_2: EntryFixture = {
  id: 'evt-2',
  at: '2026-12-11T11:00:00.000Z',
  kind: 'read',
  actor: 'bob@north.example',
  resource: 'orders',
  action: 'listed',
  summary: 'Listed orders via page',
  count: 25,
};

const ENTRY_3: EntryFixture = {
  id: 'evt-3',
  at: '2026-12-11T10:00:00.000Z',
  kind: 'support',
  actor: 'support:ops-2',
  resource: 'invoices',
  action: 'read:opened',
  record: 'inv-42',
  summary: 'Support session opened invoice inv-42',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fileResponse(body: BlobPart, contentType: string, filename: string): Response {
  return new Response(new Blob([body], { type: contentType }), {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-disposition': `attachment; filename="${filename}"`,
    },
  });
}

beforeEach(() => {
  fetchServer.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('renders events, submits and resets filters, paginates with Load more, and triggers CSV/NDJSON/XLSX exports', async () => {
  const user = userEvent.setup();
  const createdBlobs: Blob[] = [];
  const clickedDownloads: string[] = [];

  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn((blob: Blob) => {
        createdBlobs.push(blob);
        return `blob:audit/${createdBlobs.length}`;
      }),
      revokeObjectURL: vi.fn(),
    }),
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clickedDownloads.push(this.download);
  });

  fetchServer.mockImplementation(async (path: string) => {
    const parsed = new URL(path, 'http://127.0.0.1');
    if (parsed.pathname === '/api/tenant/audit-log/export') {
      const format = parsed.searchParams.get('format') ?? 'csv';
      if (format === 'csv') {
        return fileResponse('id,at\r\nevt-1,2026-12-11T12:00:00.000Z\r\n', 'text/csv; charset=utf-8', 'audit-log-north.csv');
      }
      if (format === 'ndjson') {
        return fileResponse(`${JSON.stringify(ENTRY_1)}\n`, 'application/x-ndjson; charset=utf-8', 'audit-log-north.ndjson');
      }
      if (format === 'xlsx') {
        return fileResponse(
          new Uint8Array([80, 75, 3, 4]),
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'audit-log-north.xlsx',
        );
      }
    }
    if (parsed.pathname === '/api/tenant/audit-log') {
      const cursor = parsed.searchParams.get('cursor');
      const actor = parsed.searchParams.get('actor');
      if (actor === 'alice') {
        return jsonResponse({ tenantId: 'north', entries: [ENTRY_1] });
      }
      if (cursor === 'cursor-page-2') {
        return jsonResponse({ tenantId: 'north', entries: [ENTRY_3] });
      }
      return jsonResponse({ tenantId: 'north', entries: [ENTRY_1, ENTRY_2], nextCursor: 'cursor-page-2' });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantAuditLog />);

  // Initial table render with first page
  expect(await screen.findByText('Rotated webhook signing secret')).toBeInTheDocument();
  expect(screen.getByText('Listed orders via page')).toBeInTheDocument();
  expect(screen.getByText('25 rows')).toBeInTheDocument();
  expect(screen.getByText('wh-1')).toBeInTheDocument();

  // Pagination ("Load more") appends older entries
  await user.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('Support session opened invoice inv-42')).toBeInTheDocument();
  expect(screen.getByText('Rotated webhook signing secret')).toBeInTheDocument();
  expect(fetchServer).toHaveBeenCalledWith('/api/tenant/audit-log?cursor=cursor-page-2', expect.objectContaining({ method: 'GET' }));

  // Filter submission sends actor, resource, kind, since, and until query params
  await user.type(screen.getByLabelText('Actor'), 'alice');
  await user.type(screen.getByLabelText('Resource'), 'webhooks');
  await user.selectOptions(screen.getByLabelText('Kind'), 'admin');
  await user.type(screen.getByLabelText('Since'), '2026-12-01');
  await user.type(screen.getByLabelText('Until'), '2026-12-11');
  await user.click(screen.getByRole('button', { name: 'Apply' }));

  await vi.waitFor(() => {
    const calls = fetchServer.mock.calls.map(([url]) => String(url));
    expect(
      calls.some(
        (url) =>
          url.startsWith('/api/tenant/audit-log?') &&
          url.includes('actor=alice') &&
          url.includes('resource=webhooks') &&
          url.includes('kind=admin') &&
          url.includes('since=2026-12-01T00%3A00%3A00.000Z') &&
          url.includes('until=2026-12-11T23%3A59%3A59.999Z'),
      ),
    ).toBe(true);
  });

  // Trigger CSV, NDJSON, and XLSX exports with active filters preserved
  await user.click(screen.getByRole('button', { name: 'Export CSV' }));
  await vi.waitFor(() => expect(clickedDownloads).toContain('audit-log-north.csv'));

  await user.click(screen.getByRole('button', { name: 'Export NDJSON' }));
  await vi.waitFor(() => expect(clickedDownloads).toContain('audit-log-north.ndjson'));

  await user.click(screen.getByRole('button', { name: 'Export Excel (.xlsx)' }));
  await vi.waitFor(() => expect(clickedDownloads).toContain('audit-log-north.xlsx'));

  const exportUrls = fetchServer.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/tenant/audit-log/export?'));
  expect(exportUrls).toHaveLength(3);
  expect(exportUrls[0]).toContain('format=csv');
  expect(exportUrls[0]).toContain('actor=alice');
  expect(exportUrls[1]).toContain('format=ndjson');
  expect(exportUrls[1]).toContain('resource=webhooks');
  expect(exportUrls[2]).toContain('format=xlsx');
  expect(exportUrls[2]).toContain('kind=admin');

  // Reset clears filters and reloads unfiltered feed
  await user.click(screen.getByRole('button', { name: 'Reset' }));
  expect(await screen.findByText('Listed orders via page')).toBeInTheDocument();
  expect((screen.getByLabelText('Actor') as HTMLInputElement).value).toBe('');
});

test('shows admin-only empty state when server returns 403', async () => {
  fetchServer.mockResolvedValue(jsonResponse({ error: 'Tenant administrator role required.', code: 'forbidden' }, 403));
  render(<TenantAuditLog />);
  expect(await screen.findByText('Administrator access required')).toBeInTheDocument();
  expect(screen.getByText("Only this organization's admins can view and export the security and audit log.")).toBeInTheDocument();
});

test('shows empty state when no events match', async () => {
  fetchServer.mockResolvedValue(jsonResponse({ tenantId: 'north', entries: [] }));
  render(<TenantAuditLog />);
  expect(await screen.findByText('No audit log entries')).toBeInTheDocument();
});
