/**
 * Self-serve tenant usage, quotas, and billing portal Settings UI:
 * rendering plan & status badge, request & upload quotas with progress bars,
 * custom usage meters, safe billing portal link, refresh action, and 403
 * admin-only notice.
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

const { TenantUsage } = await import('./TenantUsage.js');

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

test('renders plan, status badge, request & upload quotas, custom meters, safe billing link, and refreshes', async () => {
  const user = userEvent.setup();
  let calls = 0;

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    expect(path).toBe('/api/tenant/usage');
    expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
    calls += 1;
    return jsonResponse({
      tenantId: 'north',
      plan: { id: 'pro', name: 'Pro Plan', status: 'active' },
      quotas: {
        requests: {
          used: calls === 1 ? 60 : 96,
          limit: 120,
          windowMs: 60_000,
          resetAt: '2026-12-11T17:31:00.000Z',
        },
        uploads: {
          usedBytes: 50_000_000,
          limitBytes: 100_000_000,
          count: 14,
        },
      },
      meters: [
        {
          id: 'aiTokensPerMonth',
          label: 'AI Tokens',
          used: 125_000,
          limit: 500_000,
          unit: 'tokens',
          resetAt: '2027-01-01T00:00:00.000Z',
        },
        {
          id: 'exports',
          label: 'Scheduled Exports',
          used: 7,
        },
      ],
      billingPortalUrl: 'https://billing.example.com/portal/north',
      observedAt: '2026-12-11T17:30:15.000Z',
    });
  });

  render(<TenantUsage />);

  // Plan name & status badge
  expect(await screen.findByText('Pro Plan')).toBeInTheDocument();
  expect(screen.getByText('Active')).toBeInTheDocument();

  // Safe external billing portal link
  const portalLink = screen.getByRole('link', { name: 'Manage billing' });
  expect(portalLink).toHaveAttribute('href', 'https://billing.example.com/portal/north');
  expect(portalLink).toHaveAttribute('target', '_blank');
  expect(portalLink).toHaveAttribute('rel', 'noopener noreferrer');

  // Request & upload quota progress bars
  const reqBar = screen.getByRole('progressbar', { name: 'API request quota utilization' });
  expect(reqBar).toHaveAttribute('aria-valuenow', '50');
  const uploadBar = screen.getByRole('progressbar', { name: 'File storage quota utilization' });
  expect(uploadBar).toHaveAttribute('aria-valuenow', '50');
  expect(screen.getByText(/14 files stored/)).toBeInTheDocument();

  // Custom meters table
  expect(screen.getByText('AI Tokens')).toBeInTheDocument();
  expect(screen.getByText('125,000 tokens')).toBeInTheDocument();
  expect(screen.getByText('500,000 tokens')).toBeInTheDocument();
  expect(screen.getByText('Scheduled Exports')).toBeInTheDocument();
  expect(screen.getByText('Unlimited')).toBeInTheDocument();

  // Refresh fetches latest snapshot and updates utilization
  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByRole('progressbar', { name: 'API request quota utilization' })).toHaveAttribute('aria-valuenow', '80');
  expect(calls).toBe(2);
});

test('omits Manage billing link when billingPortalUrl is unsafe or null', async () => {
  fetchServer.mockResolvedValue(
    jsonResponse({
      tenantId: 'north',
      plan: { id: 'starter', name: 'Starter', status: 'trialing' },
      quotas: {},
      meters: [],
      billingPortalUrl: 'javascript:alert(1)',
      observedAt: '2026-12-11T17:30:15.000Z',
    }),
  );

  render(<TenantUsage />);

  expect(await screen.findByText('Starter')).toBeInTheDocument();
  expect(screen.getByText('Trialing')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Manage billing' })).not.toBeInTheDocument();
  expect(screen.getByText('No custom usage meters configured.')).toBeInTheDocument();
});

test('shows admin-only notice when server returns 403', async () => {
  fetchServer.mockResolvedValue(jsonResponse({ error: 'Tenant administrator role required.', code: 'forbidden' }, 403));

  render(<TenantUsage />);

  expect(await screen.findByText("Only this organization's admins can view usage and billing.")).toBeInTheDocument();
});

test('renders AI daily USD budget meter and exceeded badge when aiBudget is configured', async () => {
  fetchServer.mockResolvedValue(
    jsonResponse({
      tenantId: 'north',
      plan: { id: 'pro', name: 'Pro Plan', status: 'active' },
      quotas: {},
      aiBudget: {
        spentUsdToday: 10.5,
        limitUsdPerDay: 10,
        percentUsed: 100,
        exceeded: true,
      },
      meters: [],
      billingPortalUrl: null,
      observedAt: '2026-12-11T17:30:15.000Z',
    }),
  );

  render(<TenantUsage />);

  expect(await screen.findByText('AI daily spend')).toBeInTheDocument();
  expect(screen.getByText('$10.50 / $10.00')).toBeInTheDocument();
  expect(screen.getByText('Limit reached')).toBeInTheDocument();
  expect(screen.getByRole('progressbar', { name: 'AI daily spend budget utilization' })).toHaveAttribute('aria-valuenow', '100');
});
