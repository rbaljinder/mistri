/** The stream: what it parses, when it reconnects, what stops it. */
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { state } from '../../../kit/src/client/core.js';
import { useLiveActive } from '../../../kit/src/client/liveState.js';
import {
  captureSessionIdentity,
  establishSessionIdentity,
  establishTenantSelection,
  lockSessionIdentity,
  requireTenantSelection,
} from '../../../kit/src/client/sessionIdentity.js';
import { TENANT_HTTP_HEADERS as names, type TenantContextReply } from '../shared/tenantContext.js';
import { pauseLiveSync, resumeLiveSync, startLiveSync, stopLiveSync } from './liveSync.js';

const invalidated = vi.hoisted(() => vi.fn());
vi.mock('./liveInvalidate.js', async (original) => ({
  ...(await original<typeof import('./liveInvalidate.js')>()),
  invalidateLive: invalidated,
}));

interface Open {
  url: string;
  headers?: Record<string, string>;
  signal?: AbortSignal | null;
  send: (text: string) => void;
  close: () => void;
  error: (reason: unknown) => void;
}
let opened: Open[] = [];
let answers: Array<() => Response> = [];

/** A stream the test writes to. */
function stream(): { response: Response; at: Open } {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
  const at = {
    send: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    error: (reason: unknown) => controller.error(reason),
  } as Open;
  return { response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }), at };
}
const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

beforeEach(() => {
  vi.useFakeTimers();
  invalidated.mockReset();
  opened = [];
  answers = [];
  state.activeConnection = 'spoke';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const next = answers.shift();
      const made = next ? next() : undefined;
      const response = made ?? new Response(null, { status: 404 });
      const at = (response as Response & { at?: Open }).at ?? ({ send() {}, close() {} } as unknown as Open);
      at.url = String(url);
      at.headers = { ...(init?.headers as Record<string, string> | undefined) };
      at.signal = init?.signal;
      /* A real fetch fails its body when the request is aborted. */
      init?.signal?.addEventListener('abort', () => at.error?.(init.signal?.reason), { once: true });
      opened.push(at);
      return response;
    }),
  );
});
afterEach(() => {
  stopLiveSync();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});

function answerWithStream() {
  const { response, at } = stream();
  (response as Response & { at?: Open }).at = at;
  answers.push(() => response);
  return at;
}
const settle = () => vi.advanceTimersByTimeAsync(0);
const start = () => startLiveSync({ connection: () => 'spoke' });

test('hello then change: the change is merged for 150 ms and handed on once', async () => {
  const at = answerWithStream();
  start();
  await settle();
  expect(opened[0].url).toContain('/api/live');
  at.send(event('hello', { cursor: '1' }));
  at.send(event('change', { cursor: '2', tables: { job: { keys: [{ id: 1 }], kinds: ['update'] } } }));
  at.send(event('change', { cursor: '3', tables: { job: { keys: [{ id: 2 }], kinds: ['update'] } } }));
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidated).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidated).toHaveBeenCalledTimes(1);
  expect(invalidated.mock.calls[0][0].events).toBe(2);
});

test('its first stream says how long the page has been reading, and with no cursor yet it says so again', async () => {
  answerWithStream();
  const again = answerWithStream();
  answerWithStream();
  await vi.advanceTimersByTimeAsync(2_000);
  start();
  await settle();
  const age = (at: Open) => Number(new URL(at.url, 'http://x').searchParams.get('age'));
  expect(age(opened[0])).toBeGreaterThanOrEqual(2_000);
  expect(opened[0].url).not.toContain('after=');
  // A hello with a change still to come holds no cursor; the stream drops before the change.
  opened[0].send(event('hello', {}));
  opened[0].close();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(opened).toHaveLength(2);
  expect(age(opened[1])).toBeGreaterThan(age(opened[0]));
  expect(invalidated).not.toHaveBeenCalled();
  again.send(event('hello', {}));
  again.send(event('change', { cursor: '8', tables: { job: { keys: [{ id: 1 }], kinds: ['update'] } } }));
  again.close();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(invalidated).toHaveBeenCalledTimes(1);
  // From here it has a place of its own.
  expect(opened[2].url).toContain('after=8');
  expect(opened[2].url).not.toContain('age=');
});

test('a first stream that took too long to open reads everything once', async () => {
  let answer!: (response: Response) => void;
  vi.mocked(fetch).mockImplementationOnce(() => new Promise((done) => (answer = done)));
  start();
  await vi.advanceTimersByTimeAsync(4_000);
  const { response, at } = stream();
  answer(response);
  await settle();
  at.send(event('hello', { cursor: '4' }));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(invalidated).toHaveBeenCalledTimes(1);
  expect(invalidated.mock.calls[0][0].reset).toBe(true);
});

test('a table hello names as off is never followed, while the rest are', async () => {
  const at = answerWithStream();
  start();
  await settle();
  at.send(event('hello', { cursor: '1', off: ['audit_event'] }));
  await settle();
  expect(renderHook(() => useLiveActive('audit_event')).result.current).toBe(false);
  expect(renderHook(() => useLiveActive('job')).result.current).toBe(true);
  expect(renderHook(() => useLiveActive()).result.current).toBe(true);
});

test('a reset asks everything once', async () => {
  const at = answerWithStream();
  start();
  await settle();
  at.send(event('reset', { cursor: '9' }));
  // Reset invalidations are spread across [MERGE_MS, MERGE_MS + RESET_SPREAD_MS] so clients do not stampede together.
  await vi.advanceTimersByTimeAsync(1_700);
  expect(invalidated).toHaveBeenCalledTimes(1);
  expect(invalidated.mock.calls[0][0].reset).toBe(true);
});

test('a stream that ends reconnects with the cursor it reached', async () => {
  const first = answerWithStream();
  answerWithStream();
  start();
  await settle();
  first.send(event('hello', { cursor: '1' }));
  first.send(event('change', { cursor: '7', tables: { job: { keys: 'many', kinds: ['update'] } } }));
  first.send(event('end', { reason: 'lifetime' }));
  first.close();
  await vi.advanceTimersByTimeAsync(300);
  expect(opened).toHaveLength(2);
  expect(opened[1].url).toContain('after=7');
});

test('a server that answers 204 is off for the page load: nothing is asked again', async () => {
  answers.push(() => new Response(null, { status: 204 }));
  start();
  await settle();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(opened).toHaveLength(1);
});

test('a 503 waits its Retry-After before asking again', async () => {
  answers.push(() => new Response(null, { status: 503, headers: { 'retry-after': '5' } }));
  answerWithStream();
  start();
  await settle();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(opened).toHaveLength(1);
  // Honors the 5 s floor plus up to 25% additive jitter (max 6.25 s total).
  await vi.advanceTimersByTimeAsync(1_500);
  expect(opened).toHaveLength(2);
});

test('a refusal (401) waits for the session to change instead of retrying', async () => {
  answers.push(() => new Response(null, { status: 401 }));
  start();
  await settle();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(opened).toHaveLength(1);
});

test('a hidden tab lets the stream go after 30 s, and comes back from its cursor when shown', async () => {
  const first = answerWithStream();
  answerWithStream();
  start();
  await settle();
  first.send(event('hello', { cursor: '4' }));
  await vi.advanceTimersByTimeAsync(10);
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(29_000);
  expect(opened[0].signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(opened[0].signal?.aborted).toBe(true);
  expect(opened).toHaveLength(1);
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(10);
  expect(opened).toHaveLength(2);
  expect(opened[1].url).toContain('after=4');
});

test('a stream that says nothing for a minute is taken as gone and opened again', async () => {
  answerWithStream();
  answerWithStream();
  start();
  await settle();
  await vi.advanceTimersByTimeAsync(61_000);
  expect(opened).toHaveLength(2);
});

test('starting again for the same App is one stream', async () => {
  answerWithStream();
  start();
  start();
  await settle();
  expect(opened).toHaveLength(1);
});

/* ---------- a tenant App: never a stream that names no tenant ---------- */

let accounts = 0;
/** Signed in on a tenant host (a fresh account each time, so each test is its own identity), with no tenant yet. */
function tenantAccount(): { accountId: string } {
  const accountId = `account-${++accounts}`;
  establishSessionIdentity({ signedIn: true, accountId, appId: 'spoke' });
  requireTenantSelection();
  return { accountId };
}
function chooseTenant(accountId: string): TenantContextReply {
  const lease: TenantContextReply = {
    appId: 'spoke',
    accountId,
    tenantId: 'north',
    tabId: 'tab-1',
    context: `context-${accounts}`,
    revision: 1,
    expiresAt: Date.now() + 5 * 60_000,
  };
  establishTenantSelection(lease);
  return lease;
}
/** A stream the tenant host answers for this lease: its owner headers say whose it is, as tenantLive.ts checks. */
function answerTenantStream(lease: TenantContextReply) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
  const at = {
    send: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    error: (reason: unknown) => controller.error(reason),
  } as Open;
  const response = new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      [names.app]: lease.appId,
      [names.account]: lease.accountId,
      [names.tenant]: lease.tenantId,
      [names.tab]: lease.tabId,
      [names.context]: lease.context,
      [names.revision]: String(lease.revision),
    },
  });
  (response as Response & { at?: Open }).at = at;
  answers.push(() => response);
  return at;
}
/* The stream's tenant half is a part of its own (liveSync.ts open): loaded here, so the fake clock never waits on it. */
await import('./tenantLive.js');
const tenantStart = () => startLiveSync({ connection: () => 'spoke', tenant: true });
const untenanted = () => opened.filter((at) => !new URL(at.url, 'http://x').searchParams.has('tenant'));

test('a tenant page with no tenant chosen yet waits for its lease, then opens a stream that names the tenant', async () => {
  const { accountId } = tenantAccount();
  tenantStart();
  await settle();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(opened).toEqual([]);
  const lease = chooseTenant(accountId);
  const at = answerTenantStream(lease);
  await settle();
  expect(opened).toHaveLength(1);
  expect(new URL(opened[0].url, 'http://x').searchParams.get('tenant')).toBe('north');
  expect(opened[0].headers?.[names.context]).toBe(lease.context);
  at.send(event('hello', { cursor: '1' }));
  await settle();
  expect(renderHook(() => useLiveActive()).result.current).toBe(true);
});

test('a tenant page whose session locks under it never reopens as a bare /api/live', async () => {
  const { accountId } = tenantAccount();
  const lease = chooseTenant(accountId);
  answerTenantStream(lease);
  tenantStart();
  await settle();
  expect(opened).toHaveLength(1);
  /* A denied context locks the session (sessionLifecycle.ts): the stream is let go, and none is opened in its place. */
  lockSessionIdentity();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(opened[0].signal?.aborted).toBe(true);
  expect(opened).toHaveLength(1);
  expect(untenanted()).toEqual([]);
});

test('a tenant page whose identity is replaced without its tenant waits rather than asking untenanted', async () => {
  const { accountId } = tenantAccount();
  answerTenantStream(chooseTenant(accountId));
  tenantStart();
  await settle();
  /* Another account at the who-am-I check: an identity with no `tenantRequired` until a tenant is chosen again. */
  establishSessionIdentity({ signedIn: true, accountId: `${accountId}-next`, appId: 'spoke' });
  expect(captureSessionIdentity().tenantRequired).toBeUndefined();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(opened).toHaveLength(1);
  expect(untenanted()).toEqual([]);
});

test('a refused stream (400 tenant_context_unavailable) waits for a new lease and leaves the session as it was', async () => {
  const { accountId } = tenantAccount();
  chooseTenant(accountId);
  answers.push(
    () =>
      new Response(JSON.stringify({ error: 'The tenant context could not be verified.', code: 'tenant_context_unavailable' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  );
  tenantStart();
  await settle();
  const before = captureSessionIdentity();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(opened).toHaveLength(1);
  expect(captureSessionIdentity()).toBe(before);
  expect(captureSessionIdentity().mode).toBe('authenticated');
});

test('platform and support leases suppress /api/live until a member tenant lease is selected', async () => {
  const { accountId } = tenantAccount();
  establishTenantSelection({
    appId: 'spoke',
    accountId,
    tenantId: '@platform',
    realm: 'platform',
    tabId: 'tab-platform',
    context: 'context-platform',
    revision: 1,
    expiresAt: Date.now() + 5 * 60_000,
  });
  tenantStart();
  await settle();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(opened).toEqual([]);

  // Switching to a member tenant lease immediately connects /api/live for that tenant.
  const memberLease = chooseTenant(accountId);
  answerTenantStream(memberLease);
  await settle();
  expect(opened).toHaveLength(1);
  expect(new URL(opened[0].url, 'http://x').searchParams.get('tenant')).toBe('north');
});

test('reconnects on bfcache pageshow restore and removes pageshow listener on stopLiveSync', async () => {
  answerWithStream();
  start();
  await settle();
  expect(opened).toHaveLength(1);

  window.dispatchEvent(new Event('pagehide'));
  expect(opened[0].signal?.aborted).toBe(true);

  // Non-persisted pageshow does not reconnect.
  const nonPersisted = new Event('pageshow');
  Object.defineProperty(nonPersisted, 'persisted', { value: false });
  window.dispatchEvent(nonPersisted);
  await settle();
  expect(opened).toHaveLength(1);

  // Persisted bfcache restore reconnects.
  answerWithStream();
  const persisted = new Event('pageshow');
  Object.defineProperty(persisted, 'persisted', { value: true });
  window.dispatchEvent(persisted);
  await settle();
  expect(opened).toHaveLength(2);

  // After explicit stopLiveSync, persisted pageshow does not reconnect.
  stopLiveSync();
  window.dispatchEvent(persisted);
  await settle();
  expect(opened).toHaveLength(2);
});

/* A page put away and shown again as it was: the browser's back/forward cache, and an embed parked and attached again. */
const awayAndBack = {
  'the back/forward cache': [
    () => window.dispatchEvent(new Event('pagehide')),
    () => {
      const shown = new Event('pageshow');
      Object.defineProperty(shown, 'persisted', { value: true });
      window.dispatchEvent(shown);
    },
  ],
  'a parked embed': [pauseLiveSync, resumeLiveSync],
} as const;
describe.each(Object.entries(awayAndBack))('a page back from %s', (_name, [away, back]) => {
  test('asks for what it missed, from the cursor it reached', async () => {
    const first = answerWithStream();
    start();
    await settle();
    first.send(event('hello', { cursor: '1' }));
    first.send(event('change', { cursor: '7', tables: { job: { keys: 'many', kinds: ['update'] } } }));
    await vi.advanceTimersByTimeAsync(200);
    away();
    await vi.advanceTimersByTimeAsync(60_000);
    answerWithStream();
    back();
    await settle();
    expect(opened).toHaveLength(2);
    expect(opened[1].url).toContain('after=7');
  });

  test('is told of a change that arrived just before it went', async () => {
    const first = answerWithStream();
    start();
    await settle();
    first.send(event('hello', { cursor: '1' }));
    first.send(event('change', { cursor: '7', tables: { job: { keys: 'many', kinds: ['update'] } } }));
    await settle();
    away();
    // The timer that would have told it can still fire before the browser puts the page away.
    await vi.advanceTimersByTimeAsync(500);
    expect(invalidated).not.toHaveBeenCalled();
    answerWithStream();
    back();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(invalidated).toHaveBeenCalledTimes(1);
    expect(invalidated.mock.calls[0][0].reset).toBe(true);
  });

  test('that had not been given a cursor asks for everything since it began to read', async () => {
    answerWithStream();
    start();
    await settle();
    away();
    await vi.advanceTimersByTimeAsync(60_000);
    const again = answerWithStream();
    back();
    await settle();
    // The minute it was away is part of how long ago that was; the server says what changed in it, or to read it all.
    expect(Number(new URL(opened[1].url, 'http://x').searchParams.get('age'))).toBeGreaterThanOrEqual(60_000);
    again.send(event('hello', {}));
    again.send(event('reset', { cursor: '4' }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(invalidated).toHaveBeenCalledTimes(1);
    expect(invalidated.mock.calls[0][0].reset).toBe(true);
  });

  test('on another App starts over, with no cursor of the first', async () => {
    const first = answerWithStream();
    let on = 'spoke';
    startLiveSync({ connection: () => on });
    await settle();
    first.send(event('hello', { cursor: '7' }));
    await settle();
    away();
    on = 'other';
    answerWithStream();
    back();
    await settle();
    expect(opened).toHaveLength(2);
    expect(opened[1].url).not.toContain('after=');
  });
});
