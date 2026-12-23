import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { AccountApiTokensPanel } from './AccountApiTokensPanel.js';

function jsonReply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('AccountApiTokensPanel', () => {
  let tokens: Array<{
    id: string;
    label: string;
    roles: string[];
    createdAt: string;
    expiresAt: string;
    revokedAt?: string;
  }>;

  beforeEach(() => {
    tokens = [
      {
        id: 'tok-existing',
        label: 'Nightly sync',
        roles: ['viewer'],
        createdAt: '2026-11-01T00:00:00.000Z',
        expiresAt: '2027-11-01T00:00:00.000Z',
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/auth/api-tokens' && (!init?.method || init.method === 'GET')) {
          return jsonReply({ tokens, eligibleRoles: ['viewer', 'editor'] });
        }
        if (url === '/api/auth/api-tokens' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { label: string; roles: string[]; ttlSeconds: number };
          const summary = {
            id: 'tok-new',
            label: body.label,
            roles: body.roles,
            createdAt: '2026-12-12T00:00:00.000Z',
            expiresAt: '2027-01-11T00:00:00.000Z',
          };
          tokens = [summary, ...tokens];
          return jsonReply({ token: 'twa1.tok-new.secret-value-once', summary }, 201);
        }
        if (typeof url === 'string' && url.startsWith('/api/auth/api-tokens/') && init?.method === 'DELETE') {
          const id = decodeURIComponent(url.slice('/api/auth/api-tokens/'.length));
          tokens = tokens.map((t) => (t.id === id ? { ...t, revokedAt: '2026-12-12T01:00:00.000Z' } : t));
          return jsonReply({ revoked: true, tokenId: id });
        }
        return jsonReply({ error: 'Not found' }, 404);
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('lists tokens, creates a new role-scoped key, reveals secret once with copy, and revokes via DELETE /:id', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const fetcher = vi.mocked(fetch);

    render(<AccountApiTokensPanel eligibleRoles={['viewer', 'editor']} />);
    expect(await screen.findByText('Nightly sync')).toBeInTheDocument();
    expect(document.querySelector('.account-api-tokens-prefix')?.textContent).toBe('tok-existing');

    // Narrow role subset by unchecking "editor"
    await user.click(screen.getByRole('checkbox', { name: 'editor' }));
    await user.type(screen.getByLabelText('Key label'), 'CI script');
    await user.selectOptions(screen.getByLabelText('Expiration'), String(90 * 24 * 3600));
    await user.click(screen.getByRole('button', { name: 'Create API key' }));

    // One-time reveal banner with raw secret and copy button
    const revealInput = await screen.findByLabelText('New personal API key');
    expect(revealInput).toHaveValue('twa1.tok-new.secret-value-once');
    expect(screen.getByText(/will not be shown again/i)).toBeInTheDocument();

    // Verify POST payload sent narrowed role subset and 90-day TTL
    const postCall = fetcher.mock.calls.find(([u, i]) => u === '/api/auth/api-tokens' && i?.method === 'POST');
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual({
      label: 'CI script',
      ttlSeconds: 90 * 24 * 3600,
      roles: ['viewer'],
    });

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('twa1.tok-new.secret-value-once');
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();

    // Dismissing hides the one-time raw secret
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByLabelText('New personal API key')).toBeNull();

    // Revoke existing key via DELETE /api/auth/api-tokens/:id
    await user.click(screen.getByRole('button', { name: 'Revoke key Nightly sync' }));
    expect(await screen.findByText('API key revoked.')).toBeInTheDocument();
    expect(fetcher.mock.calls.some(([u, i]) => u === '/api/auth/api-tokens/tok-existing' && i?.method === 'DELETE')).toBe(true);
    expect(screen.getByText('Revoked')).toBeInTheDocument();
  });

  test('the list read as the panel opened, answered after a key was made, does not take the key off', async () => {
    const answered = vi.mocked(fetch).getMockImplementation()!;
    let first: ((value: Response) => void) | undefined;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((resolve) => (first = resolve)));
    const before = [...tokens];
    render(<AccountApiTokensPanel eligibleRoles={['viewer']} />);
    vi.mocked(fetch).mockImplementation(answered);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Key label'), 'CI script');
    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    expect(await screen.findByText('CI script')).toBeInTheDocument();
    await act(async () => first!(jsonReply({ tokens: before })));
    expect(screen.getByText('CI script')).toBeInTheDocument();
  });
});
