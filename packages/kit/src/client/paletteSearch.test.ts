/**
 * Live Cmd+K record search (`paletteSearch.ts`): debounce, AbortController
 * cancellation, stale-response drop, error resilience, and item formatting.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { establishSessionIdentity } from './sessionIdentity.js';
import { configureSessionLifecycle } from './sessionLifecycle.js';
import {
  buildSearchUrl,
  createPaletteSearcher,
  flattenSearchGroups,
  formatSearchDetail,
  PALETTE_SEARCH_DEBOUNCE_MS,
  type PaletteSearchFetcher,
  type PaletteSearchState,
} from './paletteSearch.js';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('paletteSearch formatting helpers', () => {
  test('buildSearchUrl encodes q, limit, and optional app id', () => {
    expect(buildSearchUrl('acme & co', 20)).toBe('/api/search?q=acme+%26+co&limit=20');
    expect(buildSearchUrl('invoice', 15, 'crm')).toBe('/api/search?q=invoice&limit=15&app=crm');
    expect(buildSearchUrl('invoice', 15, '   ')).toBe('/api/search?q=invoice&limit=15');
  });

  test('formatSearchDetail joins resource badge with subtitle or snippet cleanly', () => {
    expect(formatSearchDetail('Customers', 'acme@example.com', 'ignored snippet')).toBe('Customers · acme@example.com');
    expect(formatSearchDetail('Tickets', undefined, 'Boiler valve leak')).toBe('Tickets · Boiler valve leak');
    expect(formatSearchDetail('Sites')).toBe('Sites');
  });

  test('flattenSearchGroups validates, formats, and deduplicates groups', () => {
    const entries = flattenSearchGroups({
      query: 'acme',
      truncated: false,
      groups: [
        {
          resource: 'customer',
          label: 'Customers',
          items: [
            { key: '1', title: 'Acme Corp', subtitle: 'Enterprise', path: '/customers/1' },
            // Duplicate key+path ignored
            { key: '1', title: 'Acme Corp', subtitle: 'Enterprise', path: '/customers/1' },
            // Malformed item skipped safely
            { key: 99, title: null } as unknown as { key: string; title: string; path: string },
          ],
        },
        {
          resource: 'ticket',
          label: 'Tickets',
          items: [{ key: '42', title: 'Urgent outage', snippet: 'Acme gateway down', path: '/tickets/42' }],
        },
      ],
    });

    expect(entries).toEqual([
      {
        kind: 'record',
        resource: 'customer',
        resourceLabel: 'Customers',
        key: '1',
        label: 'Acme Corp',
        detail: 'Customers · Enterprise',
        path: '/customers/1',
      },
      {
        kind: 'record',
        resource: 'ticket',
        resourceLabel: 'Tickets',
        key: '42',
        label: 'Urgent outage',
        detail: 'Tickets · Acme gateway down',
        snippet: 'Acme gateway down',
        path: '/tickets/42',
      },
    ]);
    expect(flattenSearchGroups(null)).toEqual([]);
    expect(flattenSearchGroups({ groups: 'bad' })).toEqual([]);
  });
});

describe('createPaletteSearcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    establishSessionIdentity({ signedIn: false });
    configureSessionLifecycle({ onLock: () => {} });
  });

  afterEach(() => {
    establishSessionIdentity({ signedIn: false });
    configureSessionLifecycle({ onLock: () => {} });
    vi.useRealTimers();
  });

  test('debounces rapid keystrokes (180ms) and skips queries shorter than 2 chars', async () => {
    const calls: string[] = [];
    const states: PaletteSearchState[] = [];
    const fetcher: PaletteSearchFetcher = vi.fn(async (url) => {
      calls.push(url);
      return jsonResponse({
        query: 'acme',
        truncated: false,
        groups: [{ resource: 'customer', label: 'Customers', items: [{ key: '1', title: 'Acme', path: '/customers/1' }] }],
      });
    });

    const searcher = createPaletteSearcher({
      fetcher,
      appId: () => 'crm',
      onState: (s) => states.push(s),
    });

    // Under min length: no request scheduled
    searcher.search('a');
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual([]);
    expect(states[states.length - 1]).toMatchObject({ query: 'a', pending: false, items: [], available: true });

    // Rapid typing coalesces into a single request after 180ms
    searcher.search('ac');
    await vi.advanceTimersByTimeAsync(100);
    searcher.search('acm');
    await vi.advanceTimersByTimeAsync(100);
    searcher.search('acme');
    expect(calls).toEqual([]);
    expect(states[states.length - 1]).toMatchObject({ query: 'acme', pending: true });

    await vi.advanceTimersByTimeAsync(PALETTE_SEARCH_DEBOUNCE_MS);
    expect(calls).toEqual(['/api/search?q=acme&limit=20&app=crm']);
    expect(states[states.length - 1]).toMatchObject({
      query: 'acme',
      pending: false,
      available: true,
      truncated: false,
      items: [{ key: '1', label: 'Acme', resource: 'customer', path: '/customers/1' }],
    });
  });

  test('aborts in-flight requests on new keystrokes and on cancel()', async () => {
    const signals: AbortSignal[] = [];
    const fetcher: PaletteSearchFetcher = vi.fn(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          signals.push(init.signal);
          init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    const searcher = createPaletteSearcher({
      fetcher,
      onState: () => {},
    });

    searcher.search('alpha');
    await vi.advanceTimersByTimeAsync(PALETTE_SEARCH_DEBOUNCE_MS);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    // Next keystroke aborts the in-flight request immediately
    searcher.search('alpha beta');
    expect(signals[0]!.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(PALETTE_SEARCH_DEBOUNCE_MS);
    expect(signals).toHaveLength(2);
    expect(signals[1]!.aborted).toBe(false);

    // Palette close cancels the active request
    searcher.cancel();
    expect(signals[1]!.aborted).toBe(true);
  });

  test('drops stale out-of-order responses even if fetcher ignores AbortSignal', async () => {
    const pending: Array<{ url: string; resolve: (res: Response) => void }> = [];
    const states: PaletteSearchState[] = [];
    const fetcher: PaletteSearchFetcher = vi.fn(
      (url) =>
        new Promise<Response>((resolve) => {
          pending.push({ url, resolve });
        }),
    );

    const searcher = createPaletteSearcher({
      debounceMs: 50,
      fetcher,
      onState: (s) => states.push(s),
    });

    searcher.search('first');
    await vi.advanceTimersByTimeAsync(50);
    expect(pending).toHaveLength(1);

    searcher.search('second');
    await vi.advanceTimersByTimeAsync(50);
    expect(pending).toHaveLength(2);

    // Second request resolves first
    pending[1]!.resolve(
      jsonResponse({
        query: 'second',
        truncated: false,
        groups: [{ resource: 'ticket', label: 'Tickets', items: [{ key: '2', title: 'Second Hit', path: '/tickets/2' }] }],
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(states[states.length - 1]).toMatchObject({
      query: 'second',
      pending: false,
      items: [{ label: 'Second Hit' }],
    });

    const countAfterSecond = states.length;

    // Stale first request resolves late — MUST be ignored completely
    pending[0]!.resolve(
      jsonResponse({
        query: 'first',
        truncated: false,
        groups: [{ resource: 'ticket', label: 'Tickets', items: [{ key: '1', title: 'Stale Hit', path: '/tickets/1' }] }],
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toHaveLength(countAfterSecond);
    expect(states[states.length - 1]!.items[0]!.label).toBe('Second Hit');
  });

  test('fails silently and gracefully on 404, 401, invalid JSON, and offline errors', async () => {
    const runCase = async (fetcher: PaletteSearchFetcher) => {
      const states: PaletteSearchState[] = [];
      const searcher = createPaletteSearcher({
        debounceMs: 10,
        fetcher,
        onState: (s) => states.push(s),
      });
      searcher.search('acme');
      await vi.advanceTimersByTimeAsync(10);
      return states[states.length - 1]!;
    };

    const notFound = await runCase(async () => jsonResponse({ error: 'Not found' }, 404));
    expect(notFound).toMatchObject({ query: 'acme', pending: false, items: [], available: false, failure: 'unavailable' });

    const unauthorized = await runCase(async () => jsonResponse({ error: 'Sign in' }, 401));
    expect(unauthorized).toMatchObject({ query: 'acme', pending: false, items: [], available: false, failure: 'unauthorized' });

    const invalidJson = await runCase(async () => new Response('<html>502</html>', { status: 200 }));
    expect(invalidJson).toMatchObject({ query: 'acme', pending: false, items: [], available: false, failure: 'unavailable' });

    const offline = await runCase(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(offline).toMatchObject({ query: 'acme', pending: false, items: [], available: false, failure: 'unavailable' });
  });

  test('invalidates authenticated session on 401 or mismatched x-mistri-account header', async () => {
    const reasons: string[] = [];
    configureSessionLifecycle({ onLock: (reason) => reasons.push(reason) });
    establishSessionIdentity({ signedIn: true, accountId: 'acct-alice', appId: 'crm' });

    const sentHeaders: Array<Record<string, string> | undefined> = [];
    const expiredSearcher = createPaletteSearcher({
      debounceMs: 10,
      fetcher: async (_url, init) => {
        sentHeaders.push(init.headers);
        return jsonResponse({ error: 'Sign in' }, 401);
      },
      onState: () => {},
    });
    expiredSearcher.search('Another');
    await vi.advanceTimersByTimeAsync(10);
    expect(sentHeaders[0]?.['x-mistri-account']).toBe('acct-alice');
    expect(reasons).toEqual(['expired']);

    // Re-establish session and verify account-changed header mismatch locks the session too.
    reasons.length = 0;
    establishSessionIdentity({ signedIn: true, accountId: 'acct-alice', appId: 'crm' });
    const swappedSearcher = createPaletteSearcher({
      debounceMs: 10,
      fetcher: async () => jsonResponse({ query: 'acme', truncated: false, groups: [] }, 200, { 'x-mistri-account': 'acct-bob' }),
      onState: () => {},
    });
    swappedSearcher.search('acme');
    await vi.advanceTimersByTimeAsync(10);
    expect(reasons).toEqual(['account-changed']);
  });
});
