import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { AccountSecurityPanel } from './AccountSecurityPanel.js';

function jsonReply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('AccountSecurityPanel', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/auth/list-sessions') {
          return jsonReply([
            {
              id: 'sess-current',
              token: 'tok-current',
              userAgent: 'Firefox 130',
              ipAddress: '127.0.0.1',
              expiresAt: '2027-01-01T00:00:00.000Z',
            },
            {
              id: 'sess-other',
              token: 'tok-other',
              userAgent: 'Safari on iPhone',
              ipAddress: '10.0.0.5',
              expiresAt: '2027-01-02T00:00:00.000Z',
            },
          ]);
        }
        if (url === '/api/auth/get-session') {
          return jsonReply({ session: { id: 'sess-current', token: 'tok-current' } });
        }
        if (url === '/api/auth/passkey/list-user-passkeys') {
          return jsonReply([{ id: 'pk-1', name: 'MacBook Touch ID', deviceType: 'multiDevice', createdAt: '2026-10-01T00:00:00.000Z' }]);
        }
        return jsonReply({ status: true });
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('lists active sessions, marks current session, revokes individual session and other sessions', async () => {
    const user = userEvent.setup();
    const fetcher = vi.mocked(fetch);
    render(<AccountSecurityPanel />);

    expect(screen.queryByRole('heading', { name: 'Two-factor authentication' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Passkeys' })).toBeNull();

    expect(await screen.findByText('Firefox 130')).toBeInTheDocument();
    expect(screen.getByText('Current session')).toBeInTheDocument();
    expect(screen.getByText('Safari on iPhone')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.queryByText('Safari on iPhone')).toBeNull());
    expect(
      fetcher.mock.calls.some(
        ([url, init]) => url === '/api/auth/revoke-session' && init?.method === 'POST' && init.body === '{"token":"tok-other"}',
      ),
    ).toBe(true);
  });

  test('revokes all other sessions via POST /api/auth/revoke-other-sessions', async () => {
    const user = userEvent.setup();
    const fetcher = vi.mocked(fetch);
    render(<AccountSecurityPanel />);

    await screen.findByText('Safari on iPhone');
    await user.click(screen.getByRole('button', { name: 'Sign out other sessions' }));
    expect(await screen.findByText('All other sessions were signed out.')).toBeInTheDocument();
    expect(fetcher.mock.calls.some(([url, init]) => url === '/api/auth/revoke-other-sessions' && init?.method === 'POST')).toBe(true);
  });

  test('enables 2FA with password, displays TOTP URI/secret + backup codes, verifies code, and disables with password', async () => {
    const fetcher = vi.mocked(fetch);
    fetcher.mockImplementation(async (url) => {
      if (url === '/api/auth/list-sessions') return jsonReply([]);
      if (url === '/api/auth/get-session') return jsonReply({ session: null });
      if (url === '/api/auth/two-factor/enable') {
        return jsonReply({
          totpURI: 'otpauth://totp/Mistri:ada@example.test?secret=JBSWY3DPEHPK3PXP&issuer=Mistri',
          backupCodes: ['ABCD-1234', 'EFGH-5678'],
        });
      }
      if (url === '/api/auth/two-factor/verify-totp') return jsonReply({ status: true });
      if (url === '/api/auth/two-factor/disable') return jsonReply({ status: true });
      return jsonReply({});
    });

    render(<AccountSecurityPanel twoFactor />);
    expect(screen.getByText('Not enabled')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'MySecretPass123!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enable two-factor authentication' }));

    expect(
      await screen.findByDisplayValue('otpauth://totp/Mistri:ada@example.test?secret=JBSWY3DPEHPK3PXP&issuer=Mistri'),
    ).toBeInTheDocument();
    expect(screen.getByDisplayValue('JBSWY3DPEHPK3PXP')).toBeInTheDocument();
    expect(screen.getByText('ABCD-1234')).toBeInTheDocument();
    expect(screen.getByText('EFGH-5678')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Verification code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify and enable' }));

    expect(await screen.findByText('Two-factor authentication is now enabled.')).toBeInTheDocument();
    expect(screen.getByText('Enabled')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'MySecretPass123!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disable two-factor authentication' }));

    expect(await screen.findByText('Two-factor authentication has been disabled.')).toBeInTheDocument();
    expect(screen.getByText('Not enabled')).toBeInTheDocument();
  });

  test('lists, registers, and deletes passkeys when passkey capability is enabled', async () => {
    const fetcher = vi.mocked(fetch);
    let passkeyList = [{ id: 'pk-1', name: 'MacBook Touch ID', deviceType: 'multiDevice', createdAt: '2026-10-01T00:00:00.000Z' }];

    fetcher.mockImplementation(async (url, init) => {
      if (url === '/api/auth/list-sessions') return jsonReply([]);
      if (url === '/api/auth/get-session') return jsonReply({ session: null });
      if (url === '/api/auth/passkey/list-user-passkeys') return jsonReply(passkeyList);
      if (typeof url === 'string' && url.startsWith('/api/auth/passkey/generate-register-options')) {
        return jsonReply({
          challenge: 'AQIDBA',
          rp: { name: 'Support Desk', id: 'app.test' },
          user: { id: 'dXNlci0x', name: 'ada@example.test', displayName: 'Ada' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        });
      }
      if (url === '/api/auth/passkey/verify-registration') {
        passkeyList = [...passkeyList, { id: 'pk-2', name: 'YubiKey', deviceType: 'singleDevice', createdAt: '2026-12-01T00:00:00.000Z' }];
        return jsonReply({ verified: true });
      }
      if (url === '/api/auth/passkey/delete-passkey') {
        const { id } = JSON.parse(String(init?.body)) as { id: string };
        passkeyList = passkeyList.filter((item) => item.id !== id);
        return jsonReply({ status: true });
      }
      return jsonReply({});
    });

    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        create: vi.fn(async () => ({
          id: 'cred-2',
          rawId: new Uint8Array([1, 2, 3]).buffer,
          type: 'public-key',
          response: {
            attestationObject: new Uint8Array([4, 5]).buffer,
            clientDataJSON: new Uint8Array([6, 7]).buffer,
            getTransports: () => ['usb'],
          },
          getClientExtensionResults: () => ({}),
        })),
      },
    });

    render(<AccountSecurityPanel passkey />);
    expect(await screen.findByText('MacBook Touch ID')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Passkey name (optional)'), { target: { value: 'YubiKey' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add passkey' }));

    expect(await screen.findByText('Passkey added.')).toBeInTheDocument();
    expect(await screen.findByText('YubiKey')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove passkey MacBook Touch ID' }));
    expect(await screen.findByText('Passkey removed.')).toBeInTheDocument();
    expect(screen.queryByText('MacBook Touch ID')).toBeNull();
  });

  test('a first read of the passkeys that answers late does not draw over the list read after one was added', async () => {
    const before = [{ id: 'pk-1', name: 'MacBook Touch ID' }];
    const after = [...before, { id: 'pk-2', name: 'YubiKey' }];
    let late!: () => void;
    let reads = 0;
    vi.doMock('./webAuthnHelper.js', () => ({ registerPasskey: vi.fn(async () => {}) }));
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (url === '/api/auth/list-sessions') return jsonReply([]);
      if (url !== '/api/auth/passkey/list-user-passkeys') return jsonReply({});
      if (++reads > 1) return jsonReply(after);
      return new Promise<Response>((done) => (late = () => done(jsonReply(before))));
    });
    render(<AccountSecurityPanel passkey />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add passkey' }));
    expect(await screen.findByText('YubiKey')).toBeInTheDocument();
    await act(async () => late());
    expect(screen.getByText('YubiKey')).toBeInTheDocument();
    vi.doUnmock('./webAuthnHelper.js');
  });
});
