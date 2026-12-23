/**
 * Self-serve tenant webhooks Settings UI: listing endpoints, registering a new
 * endpoint and revealing its signing secret once, copying the secret, rotating
 * the signing secret, toggling active/paused status, filtering & inspecting
 * deliveries, replaying a delivery, deleting an endpoint, and showing the
 * admin-only notice on 403.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';

const { fetchServer } = vi.hoisted(() => ({ fetchServer: vi.fn() }));
vi.mock('@mistriwork/kit/client/transport.js', () => ({
  fetchServer,
}));
vi.mock('@mistriwork/kit/client/sessionIdentity.js', () => ({
  captureSessionIdentity: () => ({ mode: 'authenticated', accountId: 'acct-admin', tenantRequired: true }),
  captureTenantLease: () => ({ tenantId: 'north' }),
}));

const { TenantWebhooks } = await import('./TenantWebhooks.js');

interface WebhookEndpointItem {
  id: string;
  tenantId: string;
  url: string;
  events: string[];
  active: boolean;
  description?: string;
  secretPrefix: string;
  hasPreviousSecret: boolean;
  createdAt: string;
  updatedAt: string;
}

interface WebhookDeliveryItem {
  id: string;
  endpointId: string;
  tenantId: string;
  event: string;
  status: 'delivered' | 'failed';
  httpStatus: number | null;
  error: string | null;
  attempt: number;
  createdAt: string;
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

test('lists endpoints, creates an endpoint with one-time secret, rotates, toggles active/paused, inspects & replays deliveries, and deletes', async () => {
  const user = userEvent.setup();
  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });

  let endpoints: WebhookEndpointItem[] = [
    {
      id: 'ep-existing',
      tenantId: 'north',
      url: 'https://hooks.north.example/existing',
      events: ['order.created'],
      active: true,
      description: 'Existing hook',
      secretPrefix: 'whsec_init',
      hasPreviousSecret: false,
      createdAt: '2026-12-11T09:00:00.000Z',
      updatedAt: '2026-12-11T09:00:00.000Z',
    },
  ];
  let deliveries: WebhookDeliveryItem[] = [
    {
      id: 'del-1',
      endpointId: 'ep-existing',
      tenantId: 'north',
      event: 'order.created',
      status: 'failed',
      httpStatus: 502,
      error: 'Bad Gateway',
      attempt: 1,
      createdAt: '2026-12-11T09:30:00.000Z',
    },
    {
      id: 'del-2',
      endpointId: 'ep-created',
      tenantId: 'north',
      event: 'invoice.paid',
      status: 'delivered',
      httpStatus: 200,
      error: null,
      attempt: 1,
      createdAt: '2026-12-11T10:05:00.000Z',
    },
  ];

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/webhooks/endpoints' && method === 'GET') {
      return jsonResponse({ endpoints });
    }
    if (path.startsWith('/api/tenant/webhooks/deliveries') && method === 'GET') {
      const url = new URL(path, 'https://localhost');
      const endpointId = url.searchParams.get('endpointId');
      const filtered = endpointId ? deliveries.filter((d) => d.endpointId === endpointId) : deliveries;
      return jsonResponse({ deliveries: filtered });
    }
    if (path === '/api/tenant/webhooks/endpoints' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { url: string; events: string[]; description?: string };
      const created: WebhookEndpointItem = {
        id: 'ep-created',
        tenantId: 'north',
        url: body.url,
        events: body.events,
        active: true,
        ...(body.description ? { description: body.description } : {}),
        secretPrefix: 'whsec_new1',
        hasPreviousSecret: false,
        createdAt: '2026-12-11T10:00:00.000Z',
        updatedAt: '2026-12-11T10:00:00.000Z',
      };
      endpoints = [...endpoints, created];
      return jsonResponse({ endpoint: created, secret: 'whsec_new1_full_secret_value' }, 201);
    }
    if (path === '/api/tenant/webhooks/endpoints/ep-created/rotate' && method === 'POST') {
      endpoints = endpoints.map((ep) => (ep.id === 'ep-created' ? { ...ep, secretPrefix: 'whsec_rot2', hasPreviousSecret: true } : ep));
      const updated = endpoints.find((ep) => ep.id === 'ep-created')!;
      return jsonResponse({ endpoint: updated, secret: 'whsec_rot2_rotated_secret_value' });
    }
    if (path === '/api/tenant/webhooks/endpoints/ep-created' && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { active?: boolean };
      endpoints = endpoints.map((ep) => (ep.id === 'ep-created' ? { ...ep, active: Boolean(body.active) } : ep));
      const updated = endpoints.find((ep) => ep.id === 'ep-created')!;
      return jsonResponse({ endpoint: updated });
    }
    if (path === '/api/tenant/webhooks/endpoints/ep-created' && method === 'DELETE') {
      endpoints = endpoints.filter((ep) => ep.id !== 'ep-created');
      return jsonResponse({ removed: true, id: 'ep-created' });
    }
    if (path === '/api/tenant/webhooks/deliveries/del-1/replay' && method === 'POST') {
      deliveries = [
        ...deliveries,
        {
          id: 'del-1-replay',
          endpointId: 'ep-existing',
          tenantId: 'north',
          event: 'order.created',
          status: 'delivered',
          httpStatus: 200,
          error: null,
          attempt: 2,
          createdAt: '2026-12-11T10:15:00.000Z',
        },
      ];
      return jsonResponse({ replayed: true, id: 'del-1-replay' });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantWebhooks />);

  // Lists existing endpoint and deliveries
  expect(await screen.findByText('https://hooks.north.example/existing')).toBeInTheDocument();
  expect(screen.getByText(/whsec_init…/)).toBeInTheDocument();
  expect(screen.getByText(/Existing hook/)).toBeInTheDocument();
  expect(screen.getByText('502 Failed')).toBeInTheDocument();
  expect(screen.getAllByText('#1').length).toBeGreaterThanOrEqual(1);

  // Create a new endpoint and verify signing secret is revealed once and can be copied
  await user.type(screen.getByPlaceholderText('https://hooks.example.com/mistri'), 'https://hooks.north.example/billing');
  const eventsInput = screen.getByLabelText('Events');
  await user.clear(eventsInput);
  await user.type(eventsInput, 'invoice.paid, invoice.voided');
  await user.type(screen.getByLabelText('Description'), 'Billing sync');
  await user.click(screen.getByRole('button', { name: 'Add endpoint' }));

  const secretBanner = await screen.findByRole('status');
  expect(secretBanner).toHaveTextContent('Signing secret (shown once)');
  expect(secretBanner).toHaveTextContent('whsec_new1_full_secret_value');
  expect(await screen.findByText('https://hooks.north.example/billing')).toBeInTheDocument();
  expect(screen.getAllByText('invoice.paid').length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText('invoice.voided')).toBeInTheDocument();
  expect(screen.getByText(/Billing sync/)).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Copy' }));
  expect(clipboardWrite).toHaveBeenCalledWith('whsec_new1_full_secret_value');
  expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();

  // Rotate secret on the newly created endpoint (second endpoint card)
  const rotateButtons = screen.getAllByRole('button', { name: 'Rotate secret' });
  await user.click(rotateButtons[1]!);
  expect(await screen.findByText('Signing secret rotated.')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('whsec_rot2_rotated_secret_value');
  expect(screen.getByText(/whsec_rot2…/)).toBeInTheDocument();

  // Pause and then resume the newly created endpoint
  const pauseButtons = screen.getAllByRole('button', { name: 'Pause' });
  await user.click(pauseButtons[1]!);
  expect(await screen.findByText('Webhook endpoint updated.')).toBeInTheDocument();
  expect(screen.getByText('Paused')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Resume' }));
  expect(await screen.findByText('Webhook endpoint updated.')).toBeInTheDocument();
  expect(screen.queryByText('Paused')).not.toBeInTheDocument();

  // Inspect deliveries filtered to the existing endpoint, then replay failed delivery
  const deliveryButtons = screen.getAllByRole('button', { name: 'Deliveries' });
  await user.click(deliveryButtons[0]!);
  expect(await screen.findByText('502 Failed')).toBeInTheDocument();
  expect(screen.queryByText('200 Delivered')).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Replay' }));
  expect(await screen.findByText('Delivery replayed.')).toBeInTheDocument();
  expect(await screen.findByText('200 Delivered')).toBeInTheDocument();
  expect(screen.getByText('#2')).toBeInTheDocument();

  // Delete the newly created endpoint
  const deleteButtons = screen.getAllByRole('button', { name: 'Delete' });
  await user.click(deleteButtons[1]!);
  expect(await screen.findByText('https://hooks.north.example/existing')).toBeInTheDocument();
  expect(screen.queryByText('https://hooks.north.example/billing')).not.toBeInTheDocument();
});

test('shows empty states when no endpoints or deliveries exist', async () => {
  fetchServer.mockImplementation(async (path: string) => {
    if (path.endsWith('/endpoints')) return jsonResponse({ endpoints: [] });
    return jsonResponse({ deliveries: [] });
  });

  render(<TenantWebhooks />);

  expect(await screen.findByText('No webhook endpoints registered yet.')).toBeInTheDocument();
  expect(screen.getByText('No deliveries recorded yet.')).toBeInTheDocument();
});

test('shows admin-only notice when server returns 403', async () => {
  fetchServer.mockResolvedValue(jsonResponse({ error: 'Tenant administrator role required.', code: 'forbidden' }, 403));

  render(<TenantWebhooks />);

  expect(await screen.findByText("Only this organization's admins can manage webhooks.")).toBeInTheDocument();
});

const endpoint = (id: string): WebhookEndpointItem => ({
  id,
  tenantId: 'north',
  url: `https://hooks.north.example/${id}`,
  events: ['*'],
  active: true,
  secretPrefix: 'whsec_a',
  hasPreviousSecret: false,
  createdAt: '2026-12-11T09:00:00.000Z',
  updatedAt: '2026-12-11T09:00:00.000Z',
});
const delivery = (endpointId: string): WebhookDeliveryItem => ({
  id: `del-${endpointId}`,
  endpointId,
  tenantId: 'north',
  event: `event.${endpointId}`,
  status: 'delivered',
  httpStatus: 200,
  error: null,
  attempt: 1,
  createdAt: '2026-12-11T10:05:00.000Z',
});

test('deliveries answered late are never shown under the endpoint chosen after', async () => {
  let late!: (response: Response) => void;
  fetchServer.mockImplementation(async (path: string) => {
    if (path.endsWith('/endpoints')) return jsonResponse({ endpoints: [endpoint('one'), endpoint('two')] });
    if (path.endsWith('endpointId=one')) return new Promise<Response>((done) => (late = done));
    return jsonResponse({ deliveries: path.endsWith('endpointId=two') ? [delivery('two')] : [delivery('one'), delivery('two')] });
  });
  render(<TenantWebhooks />);
  const [one, two] = await screen.findAllByRole('button', { name: 'Deliveries' });
  fireEvent.click(one!);
  fireEvent.click(two!);
  await waitFor(() => expect(screen.queryByText('event.one')).toBeNull());
  await act(async () => late(jsonResponse({ deliveries: [delivery('one')] })));
  expect(screen.getByText('event.two')).toBeInTheDocument();
  expect(screen.queryByText('event.one')).toBeNull();
});

test('an endpoint removed while its deliveries are shown is not asked about again', async () => {
  let left = [endpoint('one'), endpoint('two')];
  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') left = [endpoint('two')];
    if (init?.method === 'DELETE') return jsonResponse({ removed: true });
    if (path.endsWith('/endpoints')) return jsonResponse({ endpoints: left });
    if (path.endsWith('endpointId=one') && left.length === 1) await new Promise((done) => setTimeout(done, 20));
    if (path.endsWith('endpointId=one'))
      return left.length === 2 ? jsonResponse({ deliveries: [delivery('one')] }) : jsonResponse({ error: 'No such endpoint.' }, 404);
    return jsonResponse({ deliveries: [delivery('two')] });
  });
  render(<TenantWebhooks />);
  fireEvent.click((await screen.findAllByRole('button', { name: 'Deliveries' }))[0]!);
  await screen.findByText('event.one');
  fireEvent.click(screen.getAllByRole('button', { name: /remove|delete/i })[0]!);
  expect(await screen.findByText('event.two')).toBeInTheDocument();
  await act(async () => new Promise((done) => setTimeout(done, 40)));
  expect(screen.queryByText('No such endpoint.')).toBeNull();
});

test('a new endpoint keeps its once-shown secret on the page when the list cannot be read again', async () => {
  const user = userEvent.setup();
  let made = false;
  fetchServer.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (init?.method === 'POST') return ((made = true), jsonResponse({ endpoint: { id: 'ep1' }, secret: 'whsec_once' }, 201));
    if (made) return jsonResponse({ error: 'The server is busy.' }, 503);
    return jsonResponse(path.includes('/deliveries') ? { deliveries: [] } : { endpoints: [] });
  });
  render(<TenantWebhooks />);
  await user.type(await screen.findByLabelText(/URL/), 'https://hooks.north.example/in');
  await user.click(screen.getByRole('button', { name: /^Add/ }));
  expect(await screen.findByText('The server is busy.')).toBeInTheDocument();
  expect(screen.getByText('whsec_once')).toBeInTheDocument();
});
