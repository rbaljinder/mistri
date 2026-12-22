/**
 * RecordPresence pill component tests: empty when alone, single viewer, single
 * editor soft-lock highlight, multi-viewer summary, and live SSE + heartbeat
 * client hook updates.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { announcePresence, liveKeyText, resetLiveState, setRecordPresenceViewers, type LivePresenceViewer } from '../liveState.js';
import { establishSessionIdentity, lockSessionIdentity } from '../sessionIdentity.js';
import { RecordFieldLock, RecordPresence, RecordSoftLockBanner, RemoteMergeBanner } from './RecordPresence.js';

const viewer = (overrides: Partial<LivePresenceViewer> = {}): LivePresenceViewer => ({
  accountId: 'acc-alex',
  tabId: 'tab-alex',
  displayName: 'Alex',
  initials: 'A',
  mode: 'viewing',
  updatedAt: 1_000,
  expiresAt: 31_000,
  ...overrides,
});

afterEach(() => {
  cleanup();
  resetLiveState();
  lockSessionIdentity();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('RecordPresence', () => {
  test('renders nothing when no other viewers are present', () => {
    const { container } = render(<RecordPresence table="ticket" recordKey={{ id: 1 }} viewers={[]} />);
    expect(container.firstChild).toBeNull();
  });

  test('renders single viewer pill with initials and polite live region', () => {
    render(<RecordPresence table="ticket" recordKey={{ id: 1 }} viewers={[viewer({ displayName: 'Alex', initials: 'AL' })]} />);
    const pill = screen.getByRole('status');
    expect(pill).toHaveAttribute('aria-live', 'polite');
    expect(pill).toHaveAttribute('data-presence-mode', 'viewing');
    expect(pill).not.toHaveClass('is-editing');
    expect(pill).toHaveTextContent('Alex is viewing');
    expect(pill.querySelector('.record-presence-badge')?.textContent).toBe('AL');
  });

  test('renders single editor pill with soft-lock editing highlight', () => {
    render(
      <RecordPresence table="ticket" recordKey={{ id: 1 }} viewers={[viewer({ displayName: 'Alex', initials: 'AL', mode: 'editing' })]} />,
    );
    const pill = screen.getByRole('status');
    expect(pill).toHaveAttribute('data-presence-mode', 'editing');
    expect(pill).toHaveClass('is-editing');
    expect(pill).toHaveTextContent('Alex is editing');
  });

  test('renders multi-viewer summary and promotes active editor to lead', () => {
    const { rerender } = render(
      <RecordPresence
        table="ticket"
        recordKey={{ id: 1 }}
        viewers={[
          viewer({ accountId: 'acc-1', tabId: 't-1', displayName: 'Alex', initials: 'A', mode: 'viewing' }),
          viewer({ accountId: 'acc-2', tabId: 't-2', displayName: 'Ben', initials: 'B', mode: 'viewing' }),
          viewer({ accountId: 'acc-3', tabId: 't-3', displayName: 'Cara', initials: 'C', mode: 'viewing' }),
        ]}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Alex and 2 others viewing');
    expect(screen.getByRole('status')).toHaveAttribute('data-presence-mode', 'viewing');

    rerender(
      <RecordPresence
        table="ticket"
        recordKey={{ id: 1 }}
        viewers={[
          viewer({ accountId: 'acc-1', tabId: 't-1', displayName: 'Alex', initials: 'A', mode: 'viewing' }),
          viewer({ accountId: 'acc-2', tabId: 't-2', displayName: 'Ben', initials: 'B', mode: 'editing' }),
          viewer({ accountId: 'acc-3', tabId: 't-3', displayName: 'Cara', initials: 'C', mode: 'viewing' }),
        ]}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Ben and 2 others editing');
    expect(screen.getByRole('status')).toHaveAttribute('data-presence-mode', 'editing');
  });

  test('sends initial heartbeat, updates from SSE presence frames, and sends leave on unmount', async () => {
    establishSessionIdentity({ signedIn: true, accountId: 'acc-me', appId: 'desk' });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calls.push({ url: String(url), body });
        return new Response(
          JSON.stringify({
            viewers: body.mode === 'leave' ? [] : [viewer({ displayName: 'Alex', initials: 'AL', mode: 'viewing' })],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const { unmount } = render(<RecordPresence table="ticket" recordKey={{ id: 7 }} connection="desk" />);
    expect(await screen.findByText('Alex is viewing')).toBeInTheDocument();
    expect(calls[0].url).toContain('/api/live/presence');
    expect(calls[0].body.mode).toBe('viewing');

    act(() => {
      announcePresence({
        table: 'ticket',
        key: liveKeyText({ id: 7 }),
        viewers: [viewer({ displayName: 'Alex', initials: 'AL', mode: 'editing' })],
      });
    });
    expect(screen.getByRole('status')).toHaveTextContent('Alex is editing');

    unmount();
    expect(calls.some((call) => call.body.mode === 'leave')).toBe(true);
  });
});

describe('what this tab says of itself', () => {
  type Said = { body: { mode: string }; answer: (viewers: LivePresenceViewer[]) => void };
  const wire = () => {
    const said: Said[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((done, fail) => {
            init.signal?.addEventListener('abort', () => fail(new DOMException('Aborted', 'AbortError')));
            said.push({
              body: JSON.parse(String(init.body)) as Said['body'],
              answer: (viewers) =>
                done(
                  new Response(JSON.stringify({ viewers }), {
                    headers: { 'content-type': 'application/json', 'x-mistri-account': 'acc-me' },
                  }),
                ),
            });
          }),
      ),
    );
    return said;
  };
  const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));

  test('is said one at a time, the last thing meant sent last', async () => {
    establishSessionIdentity({ signedIn: true, accountId: 'acc-me', appId: 'desk' });
    const said = wire();
    const view = render(<RecordPresence table="ticket" recordKey={{ id: 1 }} mode="viewing" />);
    view.rerender(<RecordPresence table="ticket" recordKey={{ id: 1 }} mode="editing" />);
    view.rerender(<RecordPresence table="ticket" recordKey={{ id: 1 }} mode="viewing" />);
    view.rerender(<RecordPresence table="ticket" recordKey={{ id: 1 }} mode="editing" />);
    await settle();
    expect(said.map((each) => each.body.mode)).toEqual(['viewing']);
    said[0]!.answer([]);
    await settle();
    expect(said.map((each) => each.body.mode)).toEqual(['viewing', 'editing']);
  });

  test('an answer asked before a live frame came does not draw over it', async () => {
    establishSessionIdentity({ signedIn: true, accountId: 'acc-me', appId: 'desk' });
    const said = wire();
    render(<RecordPresence table="ticket" recordKey={{ id: 1 }} mode="viewing" />);
    await settle();
    act(() => announcePresence({ table: 'ticket', key: liveKeyText({ id: 1 }), viewers: [viewer({ mode: 'editing' })] }));
    expect(screen.getByRole('status')).toHaveTextContent('Alex is editing');
    said[0]!.answer([viewer({ mode: 'viewing' })]);
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent('Alex is editing');
  });
});

describe('RecordSoftLockBanner', () => {
  test('renders nothing when teammates are only viewing', () => {
    const { container } = render(
      <RecordSoftLockBanner table="ticket" recordKey={{ id: 1 }} viewers={[viewer({ displayName: 'Alice', mode: 'viewing' })]} />,
    );
    expect(container.firstChild).toBeNull();
  });

  test('renders soft-lock warning banner when one or more teammates are editing', () => {
    const { rerender } = render(
      <RecordSoftLockBanner table="ticket" recordKey={{ id: 1 }} viewers={[viewer({ displayName: 'Alice', mode: 'editing' })]} />,
    );
    const banner = screen.getByRole('status');
    expect(banner).toHaveAttribute('data-soft-lock', 'active');
    expect(banner).toHaveTextContent('Alice is currently editing this record. Saving may overwrite or conflict with their changes.');

    rerender(
      <RecordSoftLockBanner
        table="ticket"
        recordKey={{ id: 1 }}
        viewers={[
          viewer({ accountId: 'acc-1', tabId: 't-1', displayName: 'Alice', mode: 'editing' }),
          viewer({ accountId: 'acc-2', tabId: 't-2', displayName: 'Bob', mode: 'editing' }),
          viewer({ accountId: 'acc-3', tabId: 't-3', displayName: 'Cara', mode: 'viewing' }),
        ]}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'Alice and 1 other are currently editing this record. Saving may overwrite or conflict with their changes.',
    );
  });

  test('subscribes reactively to shared live presence viewers store', () => {
    const key = { id: 9 };
    const { container } = render(<RecordSoftLockBanner table="ticket" recordKey={key} />);
    expect(container.firstChild).toBeNull();

    act(() => {
      setRecordPresenceViewers('ticket', liveKeyText(key), [viewer({ displayName: 'Alice', mode: 'editing' })]);
    });
    expect(screen.getByRole('status')).toHaveAttribute('data-soft-lock', 'active');
    expect(screen.getByRole('status')).toHaveTextContent('Alice is currently editing this record.');

    act(() => {
      setRecordPresenceViewers('ticket', liveKeyText(key), []);
    });
    expect(container.firstChild).toBeNull();
  });

  test('lists active fields in soft-lock banner, renders RecordFieldLock pill, and renders RemoteMergeBanner', () => {
    const { rerender } = render(
      <RecordSoftLockBanner
        table="ticket"
        recordKey={{ id: 12 }}
        viewers={[viewer({ displayName: 'Alice', mode: 'editing', activeField: 'stage' })]}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Alice is currently editing stage on this record.');

    rerender(
      <RecordFieldLock
        table="ticket"
        recordKey={{ id: 12 }}
        field="stage"
        viewers={[viewer({ displayName: 'Alice', mode: 'editing', activeField: 'stage' })]}
      />,
    );
    expect(screen.getByRole('status')).toHaveAttribute('data-field-lock', 'active');
    expect(screen.getByRole('status')).toHaveTextContent('Alice is editing');

    const keepMine = vi.fn();
    const takeRemote = vi.fn();
    rerender(
      <RemoteMergeBanner
        appliedFields={['owner']}
        conflicts={[{ field: 'notes', baselineValue: 'old', localValue: 'mine', remoteValue: 'theirs' }]}
        onKeepMine={keepMine}
        onTakeRemote={takeRemote}
      />,
    );
    expect(screen.getByRole('status')).toHaveAttribute('data-remote-merge', 'conflict');
    expect(screen.getByRole('status')).toHaveTextContent('A teammate updated notes while you were editing. Your draft was kept.');
    screen.getByRole('button', { name: 'Keep mine' }).click();
    screen.getByRole('button', { name: 'Use theirs' }).click();
    expect(keepMine).toHaveBeenCalledTimes(1);
    expect(takeRemote).toHaveBeenCalledTimes(1);
  });

  test('tenant presence sends canonical x-mistri-lease-revision across join, mode change, and leave', async () => {
    const { establishTenantSelection, requireTenantSelection } = await import('../sessionIdentity.js');
    const { TENANT_HTTP_HEADERS } = await import('@mistriwork/engine/shared/sessionLease.js');
    establishSessionIdentity({ signedIn: true, accountId: 'acc-me', appId: 'desk' });
    requireTenantSelection();
    establishTenantSelection({
      appId: 'desk',
      accountId: 'acc-me',
      tenantId: 'north',
      tabId: 'tab-one',
      context: 'ctx-abc',
      revision: 7,
      expiresAt: Date.now() + 60_000,
    });
    const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        requests.push({ url: String(url), headers, body });
        return new Response(
          JSON.stringify({
            viewers: body.mode === 'leave' ? [] : [viewer({ displayName: 'Sam', initials: 'SM', mode: 'viewing' })],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const { rerender, unmount } = render(<RecordPresence table="ticket" recordKey={{ id: 42 }} mode="viewing" />);
    expect(await screen.findByText('Sam is viewing')).toBeInTheDocument();

    rerender(<RecordPresence table="ticket" recordKey={{ id: 42 }} mode="editing" activeField="priority" />);
    await act(async () => {
      await Promise.resolve();
    });
    unmount();

    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const req of requests) {
      expect(req.url).toBe('/api/live/presence?app=desk&tenant=north');
      expect(req.headers[TENANT_HTTP_HEADERS.app]).toBe('desk');
      expect(req.headers[TENANT_HTTP_HEADERS.account]).toBe('acc-me');
      expect(req.headers[TENANT_HTTP_HEADERS.tab]).toBe('tab-one');
      expect(req.headers[TENANT_HTTP_HEADERS.context]).toBe('ctx-abc');
      expect(req.headers[TENANT_HTTP_HEADERS.revision]).toBe('7');
      expect(req.headers['x-mistri-revision']).toBeUndefined();
    }
    expect(requests[0]?.body.mode).toBe('viewing');
    expect(requests.some((r) => r.body.mode === 'editing' && r.body.activeField === 'priority')).toBe(true);
    expect(requests.at(-1)?.body.mode).toBe('leave');
  });
});
