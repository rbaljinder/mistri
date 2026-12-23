/**
 * Self-serve tenant SSO (SAML 2.0 / OIDC) & SCIM 2.0 Settings UI:
 * rendering and copying SP details, saving SAML & OIDC configs, running
 * connection tests, rotating SCIM tokens with one-time display banner,
 * revoking SCIM tokens, and handling 403 / error states.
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

const { TenantSso } = await import('./TenantSso.js');

const SP = {
  acsUrl: 'https://app.example.com/api/auth/sso/saml2/sp/acs/north',
  entityId: 'https://app.example.com/api/auth/sso/saml2/sp/metadata?providerId=north',
  callbackUrl: 'https://app.example.com/api/auth/oauth2/callback/north',
};

const SCIM_ENDPOINT = 'https://app.example.com/api/auth/scim/v2';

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

test('renders SP metadata, copies URLs, saves SAML config, runs connection test, and removes provider', async () => {
  const user = userEvent.setup();
  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });

  let provider: Record<string, unknown> | null = null;

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/sso' && method === 'GET') {
      return jsonResponse({
        tenantId: 'north',
        sp: SP,
        provider,
        scim: {
          enabled: false,
          endpointUrl: SCIM_ENDPOINT,
          hasToken: false,
          tokenPrefix: null,
          rotatedAt: null,
          domains: provider ? (provider.domains as string[]) : [],
        },
      });
    }
    if (path === '/api/tenant/sso' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      provider = { ...body };
      return jsonResponse({
        tenantId: 'north',
        sp: SP,
        provider,
        scim: {
          enabled: false,
          endpointUrl: SCIM_ENDPOINT,
          hasToken: false,
          tokenPrefix: null,
          rotatedAt: null,
          domains: provider.domains as string[],
        },
      });
    }
    if (path === '/api/tenant/sso/test' && method === 'POST') {
      return jsonResponse({
        ok: true,
        checks: [
          { id: 'required_fields', label: 'Required SAML fields', ok: true, detail: 'All SAML fields valid.' },
          { id: 'certificate', label: 'Signing certificate', ok: true, detail: 'Valid X.509 certificate.' },
        ],
      });
    }
    if (path === '/api/tenant/sso' && method === 'DELETE') {
      provider = null;
      return jsonResponse({ removed: true, tenantId: 'north' });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantSso />);

  // Service Provider details rendered
  expect(await screen.findByText(SP.acsUrl)).toBeInTheDocument();
  expect(screen.getByText(SP.entityId)).toBeInTheDocument();
  expect(screen.getByText(SP.callbackUrl)).toBeInTheDocument();
  expect(screen.getAllByText(SCIM_ENDPOINT).length).toBeGreaterThanOrEqual(1);

  // Copy ACS URL & Entity ID
  await user.click(screen.getByRole('button', { name: 'Copy ACS URL' }));
  expect(clipboardWrite).toHaveBeenCalledWith(SP.acsUrl);
  await user.click(screen.getByRole('button', { name: 'Copy Entity ID' }));
  expect(clipboardWrite).toHaveBeenCalledWith(SP.entityId);

  // Fill SAML 2.0 configuration form
  await user.type(screen.getByPlaceholderText('Okta Workforce'), 'North Okta');
  await user.type(screen.getByPlaceholderText('acme.com'), 'north.example, corp.north.example');
  await user.type(screen.getByPlaceholderText('https://idp.acme.com/metadata'), 'https://idp.north.example/app/123');
  await user.type(screen.getByPlaceholderText('https://idp.acme.com/sso/saml'), 'https://idp.north.example/sso/saml');
  await user.type(
    screen.getByPlaceholderText('-----BEGIN CERTIFICATE-----'),
    '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----',
  );

  await user.click(screen.getByRole('button', { name: 'Save configuration' }));
  expect(await screen.findByText('SSO configuration saved.')).toBeInTheDocument();
  expect(screen.getByText('Enabled')).toBeInTheDocument();

  // Verify saved POST body normalized domains
  const saveCall = fetchServer.mock.calls.find(
    ([url, init]) => url === '/api/tenant/sso' && (init as RequestInit | undefined)?.method === 'POST',
  );
  expect(saveCall).toBeDefined();
  const savedPayload = JSON.parse(String((saveCall![1] as RequestInit).body)) as Record<string, unknown>;
  expect(savedPayload.kind).toBe('saml');
  expect(savedPayload.domains).toEqual(['north.example', 'corp.north.example']);

  // Run connection test
  await user.click(screen.getByRole('button', { name: 'Test connection' }));
  expect(await screen.findByText('Connection test passed.')).toBeInTheDocument();
  expect(screen.getByText('Required SAML fields')).toBeInTheDocument();
  expect(screen.getByText('Signing certificate')).toBeInTheDocument();

  // Remove configuration
  await user.click(screen.getByRole('button', { name: 'Remove' }));
  expect(await screen.findByText('SSO configuration removed.')).toBeInTheDocument();
  expect(screen.getByText('Not configured')).toBeInTheDocument();
});

test('switches to OIDC, saves configuration with client secret, and preserves stored secret indicator', async () => {
  const user = userEvent.setup();

  let provider: Record<string, unknown> | null = null;

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/sso' && method === 'GET') {
      return jsonResponse({
        tenantId: 'north',
        sp: SP,
        provider,
        scim: {
          enabled: false,
          endpointUrl: SCIM_ENDPOINT,
          hasToken: false,
          tokenPrefix: null,
          rotatedAt: null,
          domains: [],
        },
      });
    }
    if (path === '/api/tenant/sso' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      provider = {
        kind: 'oidc',
        displayName: body.displayName,
        enabled: body.enabled,
        domains: body.domains,
        issuer: body.issuer,
        clientId: body.clientId,
        hasClientSecret: Boolean(body.clientSecret),
      };
      return jsonResponse({
        tenantId: 'north',
        sp: SP,
        provider,
        scim: {
          enabled: false,
          endpointUrl: SCIM_ENDPOINT,
          hasToken: false,
          tokenPrefix: null,
          rotatedAt: null,
          domains: body.domains as string[],
        },
      });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantSso />);
  expect(await screen.findByText(SP.acsUrl)).toBeInTheDocument();

  // Switch protocol dropdown to OIDC
  const protocolTrigger = screen.getByRole('button', { name: /Protocol/i });
  await user.click(protocolTrigger);
  await user.click(await screen.findByRole('option', { name: 'OpenID Connect (OIDC)' }));

  await user.type(screen.getByPlaceholderText('Okta Workforce'), 'Entra OIDC');
  await user.type(screen.getByPlaceholderText('acme.com'), 'north.example');
  await user.type(screen.getByPlaceholderText('https://accounts.acme.com'), 'https://login.north.example/v2.0');
  await user.type(screen.getByPlaceholderText('0oa1234567890abcdef'), 'client-north-123');
  await user.type(screen.getByPlaceholderText('Enter client secret'), 'super-secret-value');

  await user.click(screen.getByRole('button', { name: 'Save configuration' }));
  expect(await screen.findByText('SSO configuration saved.')).toBeInTheDocument();
  expect(screen.getByText('A secret is already stored. Leave blank to keep it.')).toBeInTheDocument();
  // Password box is cleared after saving
  expect(screen.getByPlaceholderText('Enter client secret')).toHaveValue('');
});

test('rotates SCIM token showing one-time banner with copy button and revokes SCIM token', async () => {
  const user = userEvent.setup();
  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite },
  });

  const rawToken = 'mstri_scim_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const tokenPrefix = 'mstri_scim_012345';

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/sso' && method === 'GET') {
      return jsonResponse({
        tenantId: 'north',
        sp: SP,
        provider: null,
        scim: {
          enabled: false,
          endpointUrl: SCIM_ENDPOINT,
          hasToken: false,
          tokenPrefix: null,
          rotatedAt: null,
          domains: [],
        },
      });
    }
    if (path === '/api/tenant/scim/rotate-token' && method === 'POST') {
      return jsonResponse({
        token: rawToken,
        tokenPrefix,
        rotatedAt: '2026-12-11T22:00:00.000Z',
        endpointUrl: SCIM_ENDPOINT,
      });
    }
    if (path === '/api/tenant/scim/token' && method === 'DELETE') {
      return jsonResponse({ revoked: true, tenantId: 'north' });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantSso />);

  expect(await screen.findByText('No SCIM bearer token has been generated yet.')).toBeInTheDocument();

  // Generate SCIM token
  await user.click(screen.getByRole('button', { name: 'Generate SCIM token' }));

  // One-time banner shows raw token and copy button
  expect(await screen.findByText('Copy this SCIM bearer token now. For security, it will not be shown again.')).toBeInTheDocument();
  expect(screen.getByText(rawToken)).toBeInTheDocument();
  expect(screen.getByText(`Active token prefix: ${tokenPrefix}`)).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Copy SCIM token' }));
  expect(clipboardWrite).toHaveBeenCalledWith(rawToken);

  // Dismiss banner hides raw token while keeping active prefix
  await user.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText(rawToken)).not.toBeInTheDocument();
  expect(screen.getByText(`Active token prefix: ${tokenPrefix}`)).toBeInTheDocument();

  // Revoke token
  await user.click(screen.getByRole('button', { name: 'Revoke token' }));
  expect(await screen.findByText('SCIM bearer token revoked.')).toBeInTheDocument();
  expect(screen.getByText('No SCIM bearer token has been generated yet.')).toBeInTheDocument();
});

test('shows admin-only notice when server returns 403 and error alert with retry on 500', async () => {
  const user = userEvent.setup();
  fetchServer.mockResolvedValueOnce(jsonResponse({ error: 'Tenant administrator role required.', code: 'forbidden' }, 403));

  const { unmount } = render(<TenantSso />);
  expect(await screen.findByText("Only this organization's admins can configure SSO and SCIM.")).toBeInTheDocument();
  unmount();

  fetchServer.mockResolvedValueOnce(jsonResponse({ error: 'SSO backend unavailable.' }, 500)).mockResolvedValueOnce(
    jsonResponse({
      tenantId: 'north',
      sp: SP,
      provider: null,
      scim: {
        enabled: false,
        endpointUrl: SCIM_ENDPOINT,
        hasToken: false,
        tokenPrefix: null,
        rotatedAt: null,
        domains: [],
      },
    }),
  );

  render(<TenantSso />);
  expect(await screen.findByRole('alert')).toHaveTextContent('SSO backend unavailable.');
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(SP.acsUrl)).toBeInTheDocument();
});

test('a provider being typed is kept when the page is hidden and shown again', async () => {
  fetchServer.mockImplementation(async () =>
    jsonResponse({
      tenantId: 'north',
      sp: SP,
      provider: null,
      scim: { enabled: false, endpointUrl: SCIM_ENDPOINT, hasToken: false, tokenPrefix: null, rotatedAt: null, domains: [] },
    }),
  );
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <TenantSso />
    </Activity>
  );
  const { rerender } = render(page('visible'));
  await screen.findByText(SP.acsUrl);
  const box = screen.getAllByRole('textbox')[0]!;
  await userEvent.type(box, 'Northwind Okta');
  await act(async () => rerender(page('hidden')));
  await act(async () => rerender(page('visible')));
  expect(screen.getAllByRole('textbox')[0]).toHaveValue('Northwind Okta');
});

test('a copy the browser refuses is said, and never as "Copied"', async () => {
  const user = userEvent.setup();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
  });
  fetchServer.mockImplementation(async () =>
    jsonResponse({
      tenantId: 'north',
      sp: SP,
      provider: null,
      scim: { enabled: false, endpointUrl: SCIM_ENDPOINT, hasToken: false, tokenPrefix: null, rotatedAt: null, domains: [] },
    }),
  );
  render(<TenantSso />);
  await user.click((await screen.findAllByRole('button', { name: /^Copy/ }))[0]!);
  expect(await screen.findByText(/refused/i)).toBeInTheDocument();
  expect(screen.queryByText('Copied')).toBeNull();
});
