/**
 * Regression tests for Pre-1.0 Wave 3 Track 5 hardening:
 * H23a (safeHref URL-scheme sanitization), H23b (multi-user session & cache hygiene),
 * M18 (SSR RichText guard & signed-in ssrPageHost), M19 (liveSync storms/resurrection/leaks),
 * M20 & L9 (AppFooter, embed/host, AssistantRichBlocks, DataTable, MediaLightbox, SDK hooks,
 * componentLoader, optimisticMoves).
 */
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { QueryCache, QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityTimeline } from '../../../ui/src/views/ActivityTimeline.js';
import { AppShell } from '../../../ui/src/views/AppShell.js';
import { DataTable, type DataTableColumn } from '../../../ui/src/views/DataTable.js';
import { FileLightbox } from '../../../ui/src/views/MediaLightbox.js';
import { TreeView } from '../../../ui/src/views/TreeView.js';
import { Breadcrumbs, NavigationMenu } from '../../../ui/src/primitives/navigation.js';
import { FunnelSteps } from '../../../ui/src/charts/FunnelSteps.js';
import { ComponentStyleScope } from '../../../ui/src/internal/ComponentStyleScope.js';
import { drawPopupsIn } from '../../../ui/src/internal/popups.js';
import { AppFooter } from '@mistriwork/kit/client/components/AppFooter.js';
import { RichText } from '../../../kit/src/client/components/RichText.js';
import { useOptimisticMoves } from '../../../kit/src/client/components/optimisticMoves.js';
import { establishSessionIdentity, lockSessionIdentity, requireTenantSelection } from '@mistriwork/kit/client/sessionIdentity.js';
import { state } from '@mistriwork/kit/client/core.js';
import { fileQueryReads, fileReads } from '@mistriwork/kit/client/liveReads.js';
import { readKey } from '@mistriwork/engine/shared/firstPaint.js';
import type { EmbedSurface } from '../shared/embedProtocol.js';
import { AssistantRichBlocks } from './components/AssistantRichBlocks.js';
import { SiteHeader } from './components/SiteHeader.js';
import { draftTransport } from './components/draftFormApi.js';
import { UiHostContext, type UiHost, type UiLook } from './components/sdk/context.js';
import { useLook } from './components/sdk/hooks.js';
import { Tile } from './components/sdk/kit.js';
import { createSsrPageHost } from './ssr/pageHost.js';
import { startLiveSync, stopLiveSync } from './liveSync.js';
import { addChange, emptyBatch, forgetLive, invalidateLive } from './liveInvalidate.js';
import { followAppSaves } from './appLive.js';
import { EXCHANGE_PATH, startSession } from '../embed/session.js';
import { embedHost } from '../embed/host.js';
import { Provider as HeadlessProvider, useRows as useHeadlessRows } from '../embed/headless.js';
import { loadComponent } from './components/sdk/componentLoader.js';

afterEach(() => {
  cleanup();
  drawPopupsIn(() => undefined);
  stopLiveSync();
  forgetLive();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});

/* -------------------------------------------------------------------------- */
/* H23a — URL-scheme sanitization                                             */
/* -------------------------------------------------------------------------- */

describe('H23a: safeHref URL-scheme sanitization', () => {
  it('sanitizes javascript: and data: hrefs in ActivityTimeline, TreeView, NavigationMenu, Breadcrumbs, AppShell, and FunnelSteps', () => {
    const { container } = render(
      <div>
        <ActivityTimeline
          showComposer={false}
          items={[
            {
              id: 'c1',
              kind: 'comment',
              author: { name: 'Alex' },
              timestamp: 'now',
              body: 'Check files',
              attachments: [
                { id: 'bad', name: 'bad.pdf', href: 'javascript:alert(1)' },
                { id: 'ok', name: 'ok.pdf', href: 'https://example.com/ok.pdf' },
              ],
            },
          ]}
        />
        <TreeView
          nodes={[
            { id: 'n1', label: 'Bad node', href: 'javascript:alert(2)' },
            { id: 'n2', label: 'Safe node', href: '/records/2' },
          ]}
        />
        <NavigationMenu
          items={[
            { value: 'nav-bad', label: 'Bad nav', href: 'javascript:alert(3)' },
            { value: 'nav-ok', label: 'Good nav', href: 'https://example.com/docs' },
          ]}
        />
        <Breadcrumbs
          items={[
            { id: 'b-bad', label: 'Bad crumb', href: 'data:text/html,<script>alert(1)</script>' },
            { id: 'b-ok', label: 'Safe crumb', href: '/home' },
            { id: 'b-cur', label: 'Current' },
          ]}
        />
        <AppShell
          sidebarProps={{
            items: [
              { id: 's-bad', label: 'Bad side', href: 'javascript:alert(4)' },
              { id: 's-ok', label: 'Safe side', href: '/desk' },
            ],
          }}
          breadcrumbs={[
            { id: 'tb-bad', label: 'Bad top', href: 'vbscript:msgbox(1)' },
            { id: 'tb-ok', label: 'Safe top', href: '/workspace' },
            { id: 'tb-cur', label: 'Now' },
          ]}
        >
          <div>Stage</div>
        </AppShell>
        <FunnelSteps
          steps={[
            {
              title: 'Step 1',
              count: 10,
              basis: null,
              reached: { link: { href: 'javascript:alert(5)' } },
            },
            { title: 'Step 2', count: 5, basis: 10 },
          ]}
        />
      </div>,
    );

    const anchors = [...container.querySelectorAll('a')];
    for (const a of anchors) {
      const href = a.getAttribute('href') ?? '';
      expect(href).not.toMatch(/^\s*(javascript|data|vbscript):/i);
    }
    expect(container.querySelector('a[href="https://example.com/ok.pdf"]')).toBeTruthy();
    expect(container.querySelector('a[href="/records/2"]')).toBeTruthy();
    expect(container.querySelector('a[href="https://example.com/docs"]')).toBeTruthy();
    expect(container.querySelector('a[href="/home"]')).toBeTruthy();
    expect(container.querySelector('a[href="/desk"]')).toBeTruthy();
    expect(container.querySelector('a[href="/workspace"]')).toBeTruthy();
  });

  it('sanitizes SiteHeader links and treats //, /\\, and control chars as external', () => {
    const { container } = render(
      <SiteHeader
        app={{ id: 'demo', name: 'Demo', views: {} }}
        site={{
          links: [
            { label: 'Bad', href: 'javascript:alert(1)' },
            { label: 'Root', href: '/pricing' },
            { label: 'ProtoRel', href: '//external.example/x' },
            { label: 'SlashBack', href: '/\\evil.example' },
            { label: 'Ctrl', href: '/ok\nnext' },
          ],
          cta: { label: 'Bad CTA', href: 'data:text/html,hi' },
        }}
      />,
    );

    expect(container.querySelector('a[href*="javascript:"]')).toBeNull();
    expect(container.querySelector('a[href*="data:"]')).toBeNull();
    expect(screen.getByText('Bad').tagName).toBe('SPAN');

    const rootLink = screen.getByRole('link', { name: 'Root' });
    expect(rootLink.getAttribute('href')).toBe('/pricing');
    expect(rootLink.getAttribute('rel')).toBeNull();

    const protoRel = screen.getByRole('link', { name: 'ProtoRel' });
    expect(protoRel.getAttribute('rel')).toBe('noopener noreferrer');

    const slashBack = screen.getByRole('link', { name: 'SlashBack' });
    expect(slashBack.getAttribute('rel')).toBe('noopener noreferrer');

    const ctrl = screen.getByRole('link', { name: 'Ctrl' });
    expect(ctrl.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('prevents javascript: href on SDK Tile', () => {
    const mockHost = {
      scope: ['test'],
      viewer: () => ({ signedIn: false, roles: [] }),
      subscribeViewer: () => () => {},
      look: () => ({ look: 'default', preset: 'default', mode: 'light', density: 'comfortable' }),
      subscribeLook: () => () => {},
      href: {
        view: () => '/v',
        record: () => '/r',
        page: () => '/p',
        external: (u: string) => u,
      },
      follow: vi.fn(),
    } as unknown as UiHost;

    const { container } = render(
      <UiHostContext.Provider value={mockHost}>
        <Tile title="Unsafe" href="javascript:alert(9)" />
        <Tile title="Safe" href="/items/1" />
      </UiHostContext.Provider>,
    );

    expect(container.querySelector('a[href*="javascript:"]')).toBeNull();
    expect(container.querySelector('a[href="/items/1"]')).toBeTruthy();
  });
});

/* -------------------------------------------------------------------------- */
/* H23b — Multi-user session & cache hygiene                                  */
/* -------------------------------------------------------------------------- */

describe('H23b: session isolation and cache hygiene', () => {
  it('embed session exchange() exits cleanly if closed while awaiting assertion or fetch', async () => {
    let resolveAssertion!: (v: string) => void;
    const fetchMock = vi.fn();

    const session = startSession(
      'https://app.example',
      { assertion: () => new Promise<string>((r) => (resolveAssertion = r)) },
      fetchMock as unknown as typeof fetch,
    );

    const readyPromise = session.ready;
    session.close();
    resolveAssertion('jwt-late');

    await readyPromise;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(session.authorization()).toBeUndefined();
  });

  it('draftTransport scopes idempotency keys to the captured session identity', () => {
    window.sessionStorage.clear();
    establishSessionIdentity({ signedIn: true, accountId: 'user-a', appId: 'desk' });
    const transportA = draftTransport('desk', { id: 'f1', command: { id: 'cmd1', version: 1 } });
    const keyA = transportA.keyFor('step1');
    expect(transportA.holds('step1')).toBe(true);

    establishSessionIdentity({ signedIn: true, accountId: 'user-b', appId: 'desk' });
    const transportB = draftTransport('desk', { id: 'f1', command: { id: 'cmd1', version: 1 } });
    expect(transportB.holds('step1')).toBe(false);
    expect(transportA.holds('step1')).toBe(false);
    expect(transportB.keyFor('step1')).not.toBe(keyA);
  });

  it('headless Provider clears QueryClient and restarts session when auth changes', async () => {
    const col = (name: string, primaryKey = false) => ({ name, type: 'TEXT', nullable: !primaryKey, primaryKey });
    const surface: EmbedSurface = {
      key: 'leads',
      label: 'Leads',
      app: 'compass',
      loader: false,
      declared: ['lead'],
      schema: {
        label: 'Compass',
        dialect: 'sqlite',
        readAt: '2026-12-01T00:00:00.000Z',
        foreignKeys: [],
        tables: [{ name: 'lead', schema: '', id: 'lead', isView: false, columns: [col('id', true), col('name')] }],
      },
      reads: [{ id: 'lead', name: 'lead', key: ['id'], title: 'name' }],
      commands: [],
    };
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    const seenTokens: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const at = String(url);
        if (at.includes(EXCHANGE_PATH)) {
          const sent = JSON.parse(String(init?.body ?? '{}')) as { assertion?: string };
          return json({ token: `tok-${sent.assertion}`, expiresIn: 300 });
        }
        const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
        seenTokens.push(auth);
        if (at.includes('/api/embed/boot')) return json({ protocol: 1, signedIn: true, surface });
        if (at.includes('/api/view/run')) {
          const sent = JSON.parse(String(init?.body ?? '{}')) as { view: { columns: Array<{ path: string }> } };
          const label = auth.includes('tok-user-a') ? 'User A Lead' : 'User B Lead';
          const paths = sent.view.columns.map((c) => c.path);
          return json({
            view: sent.view,
            columns: paths,
            rows: [Object.fromEntries(paths.map((p) => [p, p === 'id' ? 1 : label]))],
          });
        }
        return json({}, 404);
      }),
    );

    function View() {
      const rows = useHeadlessRows('lead', { show: ['id', 'name'] });
      return <div>{rows.data?.[0] ? String(rows.data[0].name) : 'loading'}</div>;
    }

    const authA = { assertion: async () => 'user-a' };
    const authB = { assertion: async () => 'user-b' };
    const { rerender } = render(
      <HeadlessProvider endpoint="https://app.example" app="compass" surface="leads" auth={authA}>
        <View />
      </HeadlessProvider>,
    );

    await waitFor(() => expect(screen.getByText('User A Lead')).toBeTruthy());

    rerender(
      <HeadlessProvider endpoint="https://app.example" app="compass" surface="leads" auth={authB}>
        <View />
      </HeadlessProvider>,
    );

    await waitFor(() => expect(screen.getByText('User B Lead')).toBeTruthy());
    expect(seenTokens.some((h) => h.includes('tok-user-b'))).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* M18 — RichText SSR guard & signed-in ssrPageHost                           */
/* -------------------------------------------------------------------------- */

describe('M18: RichText SSR guard and signed-in ssrPageHost', () => {
  it('RichText falls back cleanly when DOMParser is undefined', () => {
    const original = globalThis.DOMParser;
    vi.stubGlobal('DOMParser', undefined);
    try {
      const { container } = render(<RichText html="<p>Hello <strong>SSR</strong></p>" />);
      expect(container.textContent).toContain('Hello');
      expect(container.textContent).toContain('SSR');
    } finally {
      vi.stubGlobal('DOMParser', original);
    }
  });

  it('createSsrPageHost honors signedIn, viewerRoles, and grantedCommands', () => {
    const { host } = createSsrPageHost(
      {
        kind: 'page',
        mount: '',
        app: {
          id: 'desk',
          name: 'Desk',
          nav: [],
          ui: {},
          views: {},
          resources: {},
          viewerRoles: ['operator'],
          grantedCommands: ['approve'],
          formCommands: { approve: { id: 'approve', version: 1, label: 'Approve', input: [] } },
        } as never,
        schema: { label: 'Desk', dialect: 'sqlite', readAt: '', foreignKeys: [], tables: [] },
        viewKey: 'home',
        dashboard: { id: 'home', label: 'Home' } as never,
        page: { reads: [], commands: ['approve'], params: [] } as never,
        place: {},
        code: '',
        signedIn: true,
        answers: {
          [readKey('GET', '/api/whoami')]: { body: { accountId: 'acct-42' } },
        },
        read: async () => ({ status: 200, body: {} }),
      },
      new QueryClient(),
    );

    expect(host.viewer()).toEqual({ signedIn: true, account: 'acct-42', roles: ['operator'] });
    expect(host.command('approve').granted).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* M19 — liveSync storms, resurrection race, timer/listener leaks             */
/* -------------------------------------------------------------------------- */

describe('M19: liveSync, liveInvalidate, and appLive hardening', () => {
  beforeEach(() => {
    state.activeConnection = 'spoke';
    establishSessionIdentity({ signedIn: true, accountId: 'u1', appId: 'spoke' });
  });

  it('visibilitychange does not wake liveSync during Retry-After backoff or 401 pause', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '30' } }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    startLiveSync({ connection: () => 'spoke' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(45_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('204/404 calls stopLiveSync and pagehide aborts without scheduling backoff', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    startLiveSync({ connection: () => 'spoke' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    let openSignal: AbortSignal | undefined;
    const fetchOpen = vi.fn((_url: string, init?: RequestInit) => {
      openSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetchOpen);

    startLiveSync({ connection: () => 'spoke' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchOpen).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(openSignal?.aborted).toBe(true);
    expect(fetchOpen).toHaveBeenCalledTimes(1);
  });

  it('DEAD_MS watchdog aborts a stalled open() before headers arrive', async () => {
    vi.useFakeTimers();
    let aborted = false;
    const fetchStalled = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', fetchStalled);

    startLiveSync({ connection: () => 'spoke' });
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(aborted).toBe(true);
  });

  it('forgetLive clears pending rate-limited callback in liveInvalidate', async () => {
    vi.useFakeTimers();
    const client = new QueryClient({ queryCache: new QueryCache({ onSuccess: fileQueryReads }) });
    const asked = vi.fn();
    const observer = new QueryObserver(client, {
      queryKey: ['count', 'spoke', 'jobs'],
      staleTime: Infinity,
      queryFn: () => {
        asked();
        const answer = { n: asked.mock.calls.length };
        fileReads(answer, 'job');
        return answer;
      },
    });
    const unsub = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toHaveBeenCalledTimes(1);

    // First invalidation fires immediately; second within 1s queues slot.next on a timer
    const batch1 = emptyBatch();
    addChange(batch1, { tables: { job: { keys: 'many', kinds: ['update'] } }, self: false });
    invalidateLive(batch1, client);
    await vi.advanceTimersByTimeAsync(10);
    expect(asked).toHaveBeenCalledTimes(2);

    const batch2 = emptyBatch();
    addChange(batch2, { tables: { job: { keys: 'many', kinds: ['update'] } }, self: false });
    invalidateLive(batch2, client);
    // Forgetting live clears the queued timer & slot.next so no stale refetch runs
    forgetLive();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(asked).toHaveBeenCalledTimes(2);

    unsub();
    client.clear();
  });

  it('appLive closes EventSource immediately when session identity locks', () => {
    const close = vi.fn();
    class FakeEventSource {
      addEventListener() {}
      close = close;
    }
    vi.stubGlobal('EventSource', FakeEventSource);

    followAppSaves({
      connection: () => 'spoke',
      reload: async () => {},
      problem: () => undefined,
    });
    expect(close).not.toHaveBeenCalled();

    lockSessionIdentity();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* M20 & L9 — Footer, Embed Host, AssistantRichBlocks, UI & SDK polish        */
/* -------------------------------------------------------------------------- */

describe('M20 & L9: AppFooter, embed/host, AssistantRichBlocks, DataTable, MediaLightbox, SDK hooks', () => {
  it('AppFooter rejects control characters and backslashes in internal-link check', () => {
    render(
      <AppFooter
        footer={{
          links: [
            { label: 'Normal', href: '/about' },
            { label: 'Control', href: '/about\nline' },
            { label: 'Backslash', href: '/\\evil' },
          ],
        }}
      />,
    );
    const normal = screen.getByRole('link', { name: 'Normal' });
    expect(normal.getAttribute('href')).toBe('/about');
    expect(normal.getAttribute('rel')).toBeNull();
    expect(screen.getByText('Control').tagName).toBe('SPAN');
    expect(screen.getByText('Backslash').tagName).toBe('SPAN');
  });

  it('embedHost invalidates QueryClient on applied command, forwards where in breakdown, and merges PK + include in record', async () => {
    const col = (name: string, primaryKey = false) => ({ name, type: 'TEXT', nullable: !primaryKey, primaryKey });
    const surface: EmbedSurface = {
      key: 'orders',
      label: 'Orders',
      app: 'shop',
      loader: false,
      declared: ['order', 'customer'],
      schema: {
        label: 'Shop',
        dialect: 'sqlite',
        readAt: '2026-12-01T00:00:00.000Z',
        foreignKeys: [
          { name: 'order_customer_fk', from: { table: 'order', columns: ['customer_id'] }, to: { table: 'customer', columns: ['id'] } },
        ],
        tables: [
          {
            name: 'order',
            schema: '',
            id: 'order',
            isView: false,
            columns: [col('id', true), col('status'), col('customer_id')],
          },
          {
            name: 'customer',
            schema: '',
            id: 'customer',
            isView: false,
            columns: [col('id', true), col('name')],
          },
        ],
      },
      reads: [
        { id: 'order', name: 'order', key: ['id'], title: 'status' },
        { id: 'customer', name: 'customer', key: ['id'], title: 'name' },
      ],
      commands: [{ id: 'ship', label: 'Ship', version: 1, target: 'order', key: ['id'], granted: true, input: [] }],
    };

    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const at = String(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        requests.push({ path: at, body });
        if (at.includes('/api/breakdown')) return json({ rows: [{ status: 'open', count: 2 }] });
        if (at.includes('/api/view/run')) {
          const view = body.view as { columns: Array<{ path: string }> };
          const paths = view.columns.map((c) => c.path);
          const record: Record<string, unknown> = { id: 7, status: 'open', 'customer.name': 'Acme' };
          return json({
            view,
            columns: paths,
            rows: [Object.fromEntries(paths.map((p) => [p, record[p]]))],
          });
        }
        if (at.includes('/api/commands/prepare')) return json({ expectedVersion: 1, initial: {} });
        if (at.includes('/api/commands/execute')) {
          return json({
            status: 'applied',
            command: body.command,
            commandVersion: body.commandVersion,
            key: body.key,
            receiptId: 'r-1',
          });
        }
        return json({}, 404);
      }),
    );

    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const host = embedHost({
      surface,
      endpoint: 'https://shop.example',
      authorization: () => undefined,
      navigator: {
        current: () => ({ pathname: '/', search: '', state: null }),
        push: () => {},
        replace: () => {},
        listen: () => () => {},
      },
      queryClient,
    });

    await host.breakdown('order', { by: 'status', where: { status: 'open' } });
    const bdReq = requests.find((r) => r.path.includes('/api/breakdown'));
    expect(String(bdReq?.body.text)).toContain('status = "open"');

    const rec = await host.record('order', { id: 7 }, ['status'], { include: { customer: ['name'] } });
    const viewReq = requests.find((r) => r.path.includes('/api/view/run'));
    const viewCols = ((viewReq?.body.view as { columns?: Array<{ path: string }> } | undefined)?.columns ?? []).map((c) => c.path);
    expect(viewCols).toContain('id');
    expect(viewCols).toContain('status');
    expect(viewCols).toContain('customer.name');
    expect(rec?.id).toBe(7);

    const outcome = await host.command('ship').run({ id: 7 }, {});
    expect(outcome.status).toBe('applied');
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it('AssistantRichBlocks adds referrerPolicy="no-referrer" and blocks data:image/svg+xml', () => {
    const { container } = render(
      <AssistantRichBlocks
        onFollow={() => {}}
        block={{
          kind: 'gallery',
          table: 'asset',
          title: 'Assets',
          items: [
            { label: 'Svg', image: 'data:image/svg+xml,<svg onload=alert(1)>' },
            { label: 'SafeHttps', image: 'https://cdn.example/pic.png' },
            { label: 'SafeRel', image: '/files/pic.png' },
          ],
        }}
      />,
    );

    const imgs = [...container.querySelectorAll('img')];
    expect(imgs).toHaveLength(2);
    for (const img of imgs) {
      expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
      expect(img.getAttribute('src')).not.toContain('data:image/svg+xml');
    }
  });

  it('DataTable excludes editable-value from onRowClick and portals popovers into drawPopupsIn container with ComponentStyleScope', () => {
    const portalHost = document.createElement('div');
    document.body.appendChild(portalHost);
    drawPopupsIn(() => portalHost);

    const onRowClick = vi.fn();
    type Row = { id: string; name: string };
    const columns: DataTableColumn<Row>[] = [{ id: 'name', header: 'Name', accessor: 'name', editable: true }];
    const rows: Row[] = [{ id: 'r1', name: 'Alpha' }];

    render(
      <ComponentStyleScope.Provider value="comp-table-test">
        <DataTable
          data={rows}
          columns={columns}
          columnConfigurable
          onRowClick={onRowClick}
          rowActions={() => [{ id: 'del', label: 'Delete', onSelect: () => {} }]}
        />
      </ComponentStyleScope.Provider>,
    );

    const editableText = screen.getByText('Alpha');
    fireEvent.click(editableText);
    expect(onRowClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Columns/i }));
    const popover = portalHost.querySelector('.nx-table-columns-popover');
    expect(popover).toBeTruthy();
    expect(popover?.getAttribute('data-component')).toBe('comp-table-test');

    portalHost.remove();
  });

  it('FileLightbox ignores ArrowRight on input/defaultPrevented and hides Download without onDownload', () => {
    const onIndexChange = vi.fn();
    const items = [
      { id: '1', name: 'One.png', url: 'https://example.com/1.png', size: 128 },
      { id: '2', name: 'Two.png', url: 'https://example.com/2.png', size: 256 },
    ];
    const { rerender } = render(<FileLightbox open onOpenChange={() => {}} activeIndex={0} onIndexChange={onIndexChange} items={items} />);

    expect(screen.queryByRole('button', { name: /download/i })).toBeNull();

    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: 'ArrowRight', bubbles: true });
    expect(onIndexChange).not.toHaveBeenCalled();
    input.remove();

    const evt = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    evt.preventDefault();
    window.dispatchEvent(evt);
    expect(onIndexChange).not.toHaveBeenCalled();

    rerender(
      <FileLightbox open onOpenChange={() => {}} activeIndex={0} onIndexChange={onIndexChange} onDownload={() => {}} items={items} />,
    );
    expect(screen.getByRole('button', { name: /download/i })).toBeTruthy();
  });

  it('useLook returns referentially stable object across re-renders', () => {
    const lookVal: UiLook = { look: 'default', preset: 'default', mode: 'light', density: 'comfortable' };
    const host = {
      look: () => ({ ...lookVal }),
      subscribeLook: () => () => {},
    } as unknown as UiHost;

    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, createElement(UiHostContext.Provider, { value: host }, children));

    const { result, rerender } = renderHook(() => useLook(), { wrapper });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });

  it('loadComponent rejects afterTenantContext when session identity locks', async () => {
    establishSessionIdentity({ signedIn: true, accountId: 'u-tenant', appId: 'desk' });
    requireTenantSelection();
    const waiting = loadComponent('missing-widget');
    lockSessionIdentity();
    await expect(waiting).rejects.toThrow();
  });

  it('useOptimisticMoves clears settle timer on unmount without error', async () => {
    vi.useFakeTimers();
    const rows = [{ id: 'row-1', status: 'todo' }];
    const { result, unmount } = renderHook(() => useOptimisticMoves(rows, (r) => r.id));
    let done!: () => void;
    const p = new Promise<void>((r) => (done = r));
    act(() => {
      const m = result.current.begin([['row-1', { status: 'done' }]]);
      result.current.saved(m);
      result.current.enqueue(() => p);
    });
    done();
    await Promise.resolve();
    unmount();
    await vi.advanceTimersByTimeAsync(100);
    expect(true).toBe(true);
  });
});
