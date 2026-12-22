/**
 * Self-serve tenant custom domains Settings UI: adding a domain, viewing and
 * copying the DNS TXT record host & value, triggering DNS verification,
 * removing a domain, and showing the admin-only notice on 403.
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

const { TenantCustomDomains } = await import('./TenantCustomDomains.js');

interface DomainItem {
  domain: string;
  tenantId: string;
  status: 'pending' | 'verified';
  expectedHost: string;
  expectedValue: string;
  createdAt: string;
  verifiedAt: string | null;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  fetchServer.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('adds a custom domain, displays and copies TXT host & value, verifies DNS, and removes the domain', async () => {
  const user = userEvent.setup();
  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });

  let domains: DomainItem[] = [];
  let verifyAttempts = 0;

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/custom-domains' && method === 'GET') {
      return jsonResponse({ domains });
    }
    if (path === '/api/tenant/custom-domains' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { domain: string };
      const record: DomainItem = {
        domain: body.domain.toLowerCase(),
        tenantId: 'north',
        status: 'pending',
        expectedHost: `_mistri-verify.${body.domain.toLowerCase()}`,
        expectedValue: 'mistri-verify=tok123456',
        createdAt: '2026-12-11T10:00:00.000Z',
        verifiedAt: null,
      };
      domains = [...domains, record];
      return jsonResponse({ record, expectedHost: record.expectedHost, expectedValue: record.expectedValue }, 201);
    }
    if (path === '/api/tenant/custom-domains/portal.north.example/verify' && method === 'POST') {
      verifyAttempts += 1;
      const target = domains.find((d) => d.domain === 'portal.north.example')!;
      if (verifyAttempts === 1) {
        return jsonResponse({
          verified: false,
          record: target,
          expectedHost: target.expectedHost,
          expectedValue: target.expectedValue,
          reason: 'DNS TXT lookup failed (ENOTFOUND).',
        });
      }
      const verifiedRecord: DomainItem = {
        ...target,
        status: 'verified',
        verifiedAt: '2026-12-11T10:05:00.000Z',
      };
      domains = [verifiedRecord];
      return jsonResponse({
        verified: true,
        record: verifiedRecord,
        expectedHost: verifiedRecord.expectedHost,
        expectedValue: verifiedRecord.expectedValue,
      });
    }
    if (path === '/api/tenant/custom-domains/portal.north.example' && method === 'DELETE') {
      domains = domains.filter((d) => d.domain !== 'portal.north.example');
      return jsonResponse({ removed: true, domain: 'portal.north.example' });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantCustomDomains />);

  // Initial empty state
  expect(await screen.findByText('No custom domains registered yet.')).toBeInTheDocument();

  // Add a custom domain
  const input = screen.getByPlaceholderText('portal.acme.com');
  await user.type(input, 'portal.north.example');
  await user.click(screen.getByRole('button', { name: 'Add domain' }));

  // Domain renders as Pending with DNS TXT host & value
  expect(await screen.findByText('portal.north.example')).toBeInTheDocument();
  expect(screen.getByText(/Pending/)).toBeInTheDocument();
  expect(screen.getByText('_mistri-verify.portal.north.example')).toBeInTheDocument();
  expect(screen.getByText('mistri-verify=tok123456')).toBeInTheDocument();

  // Copy TXT host & value
  await user.click(screen.getByRole('button', { name: 'Copy TXT host' }));
  expect(clipboardWrite).toHaveBeenCalledWith('_mistri-verify.portal.north.example');

  await user.click(screen.getByRole('button', { name: 'Copy TXT value' }));
  expect(clipboardWrite).toHaveBeenCalledWith('mistri-verify=tok123456');

  // First Verify DNS shows clear failure reason
  await user.click(screen.getByRole('button', { name: 'Verify DNS' }));
  expect(await screen.findByRole('status')).toHaveTextContent('DNS TXT lookup failed (ENOTFOUND).');

  // Second Verify DNS succeeds and transitions status to Verified
  await user.click(screen.getByRole('button', { name: 'Verify DNS' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Custom domain verified.');
  expect(screen.getByText(/Verified/)).toBeInTheDocument();

  // Remove domain cleanly
  await user.click(screen.getByRole('button', { name: 'Remove' }));
  expect(await screen.findByText('No custom domains registered yet.')).toBeInTheDocument();
});

test('shows admin-only notice when server returns 403', async () => {
  fetchServer.mockResolvedValue(jsonResponse({ error: 'Tenant administrator role required.', code: 'forbidden' }, 403));
  render(<TenantCustomDomains />);
  expect(await screen.findByText("Only this organization's admins can manage custom domains.")).toBeInTheDocument();
});

test('a domain added stays on the page when the list cannot be read again', async () => {
  const user = userEvent.setup();
  let reads = 0;
  fetchServer.mockImplementation(async (_path: string, init?: { method?: string }) => {
    if (init?.method === 'POST') return jsonResponse({}, 201);
    reads += 1;
    return reads === 1 ? jsonResponse({ domains: [] }) : jsonResponse({ error: 'The server is busy.' }, 503);
  });
  render(<TenantCustomDomains />);
  await user.type(await screen.findByPlaceholderText('portal.acme.com'), 'portal.north.example');
  await user.click(screen.getByRole('button', { name: 'Add domain' }));
  expect(await screen.findByText('The server is busy.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add domain' })).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Custom domain registered.');
});
