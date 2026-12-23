/**
 * Self-serve verifiable tenant data portability & GDPR export Settings UI:
 * table inventory & row counts, table subset checkboxes, full and filtered
 * downloads via POST /api/tenant/export, receipt display (manifestSha256,
 * table/row counts, signed badge, one-line CLI verification command + copy),
 * and 403 / load / refusal error states.
 */
import { Activity } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';

const { fetchServer } = vi.hoisted(() => ({ fetchServer: vi.fn() }));
vi.mock('@mistriwork/kit/client/transport.js', () => ({
  fetchServer,
}));
vi.mock('@mistriwork/kit/client/sessionIdentity.js', () => ({
  captureSessionIdentity: () => ({ mode: 'authenticated', accountId: 'acct-admin', tenantRequired: true }),
  captureTenantLease: () => ({ tenantId: 'north' }),
}));

const { TenantDataExport } = await import('./TenantDataExport.js');

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
  });
}

beforeEach(() => {
  fetchServer.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('renders table inventory, supports subset selection, downloads verifiable archive, and displays SHA-256 + CLI verify command', async () => {
  const user = userEvent.setup();
  const createdBlobs: Blob[] = [];
  const clickedDownloads: string[] = [];
  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });

  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn((blob: Blob) => {
        createdBlobs.push(blob);
        return `blob:export/${createdBlobs.length}`;
      }),
      revokeObjectURL: vi.fn(),
    }),
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clickedDownloads.push(this.download);
  });

  const postBodies: Array<Record<string, unknown>> = [];
  const sha = 'a'.repeat(64);

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/export' && method === 'GET') {
      return jsonResponse({
        app: 'crm',
        tenantId: 'north',
        tables: [
          { name: 'contacts', tenantColumn: 'tenant_id', rowCount: 12 },
          { name: 'invoices', tenantColumn: 'tenant_id', rowCount: 5 },
        ],
        totalRows: 17,
        signed: true,
        keyId: 'k-2026',
      });
    }
    if (path === '/api/tenant/export' && method === 'POST') {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      postBodies.push(parsed);
      const selectedTables = Array.isArray(parsed.tables) ? parsed.tables : ['contacts', 'invoices'];
      const totalRows = selectedTables.includes('invoices') ? 17 : 12;
      return jsonResponse(
        {
          manifest: {
            version: 1,
            app: 'crm',
            tenant: 'north',
            exportedAt: '2026-12-12T00:00:00.000Z',
            tableCount: selectedTables.length,
            totalRows,
            tables: [],
            rootSha256: sha,
            signature: { algorithm: 'hmac-sha256', keyId: 'k-2026', value: 'b'.repeat(64) },
          },
          files: {},
        },
        200,
        {
          'content-disposition': 'attachment; filename="tenant-north-archive.json"',
          'x-mistri-archive-sha256': sha,
          'x-mistri-archive-signed': 'true',
        },
      );
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantDataExport />);

  // Initial table inventory & row counts
  expect(await screen.findByText('contacts')).toBeInTheDocument();
  expect(screen.getByText('invoices')).toBeInTheDocument();
  expect(screen.getByText('12 rows')).toBeInTheDocument();
  expect(screen.getByText('5 rows')).toBeInTheDocument();
  expect(screen.getByText('HMAC-SHA256 signed')).toBeInTheDocument();
  expect(screen.getByText('2 of 2 tables selected (17 rows)')).toBeInTheDocument();

  // Uncheck invoices to request a filtered subset export
  await user.click(screen.getByRole('checkbox', { name: 'invoices' }));
  expect(screen.getByText('1 of 2 tables selected (12 rows)')).toBeInTheDocument();

  // Trigger download
  await user.click(screen.getByRole('button', { name: 'Download verifiable archive' }));

  expect(await screen.findByText('Verifiable archive downloaded.')).toBeInTheDocument();
  expect(clickedDownloads).toEqual(['tenant-north-archive.json']);
  expect(postBodies).toEqual([{ tables: ['contacts'] }]);
  expect(screen.getByText(sha)).toBeInTheDocument();
  expect(screen.getByText('1 tables · 12 rows')).toBeInTheDocument();
  expect(
    screen.getByText('mistri tenant verify-archive tenant-north-archive.json --sign-key-env MISTRI_ARCHIVE_SIGNING_KEY'),
  ).toBeInTheDocument();

  // Copy CLI verification command
  await user.click(screen.getByRole('button', { name: 'Copy verification command' }));
  expect(clipboardWrite).toHaveBeenCalledWith(
    'mistri tenant verify-archive tenant-north-archive.json --sign-key-env MISTRI_ARCHIVE_SIGNING_KEY',
  );

  // Clear selection disables download; Select all restores full export
  await user.click(screen.getByRole('button', { name: 'Clear selection' }));
  expect(screen.getByRole('button', { name: 'Download verifiable archive' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Select all' }));
  expect(screen.getByRole('button', { name: 'Download verifiable archive' })).toBeEnabled();
});

test('shows admin-only empty state when server returns 403', async () => {
  fetchServer.mockResolvedValue(jsonResponse({ error: 'Tenant administrator role required.', code: 'forbidden' }, 403));
  render(<TenantDataExport />);
  expect(await screen.findByText('Administrator access required')).toBeInTheDocument();
  expect(screen.getByText("Only this organization's admins can export verifiable tenant archives.")).toBeInTheDocument();
});

test('surfaces refusal error alert when POST /api/tenant/export fails', async () => {
  const user = userEvent.setup();
  fetchServer.mockImplementation(async (_path: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
      return jsonResponse({
        app: 'crm',
        tenantId: 'north',
        tables: [{ name: 'contacts', tenantColumn: 'tenant_id', rowCount: 3 }],
        totalRows: 3,
        signed: false,
      });
    }
    return jsonResponse({ error: 'Tenant "north" archive exceeds the export row limit.', code: 'row_limit_exceeded' }, 413);
  });

  render(<TenantDataExport />);
  expect(await screen.findByText('contacts')).toBeInTheDocument();
  expect(screen.getByText('SHA-256 integrity')).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Download verifiable archive' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Tenant "north" archive exceeds the export row limit.');
});

test('shows retryable error state when initial load fails', async () => {
  const user = userEvent.setup();
  let calls = 0;
  fetchServer.mockImplementation(async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: 'Export service temporarily unavailable.' }, 503);
    return jsonResponse({
      app: 'crm',
      tenantId: 'north',
      tables: [],
      totalRows: 0,
      signed: false,
    });
  });

  render(<TenantDataExport />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Export service temporarily unavailable.');
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No exportable tables')).toBeInTheDocument();
});

test('the tables left out stay left out when the page is hidden and shown again', async () => {
  fetchServer.mockImplementation(async () =>
    jsonResponse({
      app: 'crm',
      tenantId: 'north',
      tables: [
        { name: 'contacts', tenantColumn: 'tenant_id', rowCount: 12 },
        { name: 'invoices', tenantColumn: 'tenant_id', rowCount: 5 },
      ],
      totalRows: 17,
      signed: false,
    }),
  );
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <TenantDataExport />
    </Activity>
  );
  const { rerender } = render(page('visible'));
  const box = await screen.findByRole('checkbox', { name: /invoices/ });
  await userEvent.click(box);
  expect(box).not.toBeChecked();
  await act(async () => rerender(page('hidden')));
  await act(async () => rerender(page('visible')));
  expect(screen.getByRole('checkbox', { name: /invoices/ })).not.toBeChecked();
});

test('a copy the browser refuses is said, and never as "Copied"', async () => {
  const user = userEvent.setup();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
  });
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:1', revokeObjectURL: () => {} }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fetchServer.mockImplementation(async (_path: string, init?: RequestInit) =>
    init?.method === 'POST'
      ? jsonResponse({ files: {} }, 200, { 'x-mistri-archive-sha256': 'a'.repeat(64) })
      : jsonResponse({
          app: 'crm',
          tenantId: 'north',
          tables: [{ name: 'contacts', tenantColumn: 'tenant_id', rowCount: 1 }],
          totalRows: 1,
          signed: false,
        }),
  );
  render(<TenantDataExport />);
  await user.click(await screen.findByRole('button', { name: 'Download verifiable archive' }));
  await user.click(await screen.findByRole('button', { name: 'Copy verification command' }));
  expect(await screen.findByText(/refused/i)).toBeInTheDocument();
  expect(screen.queryByText('Copied')).toBeNull();
});
