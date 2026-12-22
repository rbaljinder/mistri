/**
 * Wave 3 (v1.9.1) tests for zero-glue PWA offline client wiring:
 * - Session/tenant scope synchronization (`__mistriPwaSetScope`) and sign-out/expiry purge (`mistri:sign-out`, `__mistriPwaPurge`, `__mistriOfflineQueue.purge`).
 * - Automatic offline write capture in `fetchServer` (`transport.ts`) and queued settlement in `updateAttempts.ts`, strictly refusing auth endpoints and reads.
 * - Automatic flush on browser `online` events, conflict quarantine (409/412/422), and Retry/Discard resolution.
 * - Race-free scope propagation between `pwaRegisterScript` and `pwaOfflineScript`.
 */
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  establishSessionIdentity,
  establishTenantSelection,
  lockSessionIdentity,
  requireTenantSelection,
} from '../packages/kit/src/client/sessionIdentity.js';
import { fetchServer } from '../packages/kit/src/client/transport.js';
import { isQueueableOfflineWrite } from '../packages/kit/src/client/offlineWriteGuard.js';
import { pwaOfflineScript, pwaRegisterScript, pwaUrls } from '../packages/mistri/src/server/app/appPwa.js';
import {
  createMemoryOfflineStorage,
  createOfflineMutationQueue,
  type OfflineFlushResult,
  type OfflineMutationConflict,
  type OfflineMutationItem,
  type OfflineMutationResponse,
} from '../packages/mistri/src/shared/pwaOffline.js';
import {
  flushOfflineQueue,
  hasPwaOfflineHost,
  offlineSyncSnapshot,
  purgePwaOfflineData,
  pwaScopeFor,
  refreshOfflineSyncState,
  resetPwaOfflineBridge,
  resolveOfflineConflict,
  startPwaOfflineBridge,
  subscribeOfflineSync,
  type BrowserOfflineQueue,
} from '../packages/mistri/src/client/pwaOfflineBridge.js';

type HostGlobals = typeof globalThis & {
  window?: EventTarget & Record<string, unknown>;
  navigator?: { onLine?: boolean };
  __mistriPwaSetScope?: (scope: string | null) => void;
  __mistriPwaPurge?: (scope?: string) => void;
  __mistriOfflineQueue?: BrowserOfflineQueue;
};

const originals = {
  window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
  navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  fetch: globalThis.fetch,
};

function setOnline(online: boolean): void {
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: online },
    configurable: true,
    writable: true,
  });
}

function createFakeBrowserQueue(
  appId: string,
  fetcherRef: {
    current: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<OfflineMutationResponse>;
  },
): BrowserOfflineQueue & {
  getScope(): string | null;
  purgedScopes: Array<string | undefined>;
  scopeHistory: Array<string | null>;
} {
  const storage = createMemoryOfflineStorage();
  let scope: string | null = null;
  const purgedScopes: Array<string | undefined> = [];
  const scopeHistory: Array<string | null> = [];
  const queueFor = (s: string) => createOfflineMutationQueue({ appId, scopeKey: s, storage });
  const emitChange = () => {
    const win = (globalThis as HostGlobals).window;
    if (win && typeof CustomEvent === 'function') win.dispatchEvent(new CustomEvent('mistri:offline-queue-change'));
  };

  return {
    appId,
    purgedScopes,
    scopeHistory,
    setScope(next) {
      scope = typeof next === 'string' && next.trim() ? next.trim() : null;
      scopeHistory.push(scope);
      emitChange();
    },
    getScope() {
      return scope;
    },
    async enqueue(input) {
      if (!scope) throw new Error('No active scope');
      const item = await queueFor(scope).enqueue(input);
      emitChange();
      return item;
    },
    async flush(customFetcher) {
      if (!scope) return { succeeded: [], conflicts: [], remaining: [], paused: false };
      const result: OfflineFlushResult = await queueFor(scope).flush((url, init) =>
        customFetcher ? customFetcher(url, init) : fetcherRef.current(url, init),
      );
      emitChange();
      return result;
    },
    async purge(targetScope) {
      purgedScopes.push(targetScope);
      const effective = targetScope ?? scope;
      if (!effective) return;
      await queueFor(effective).purge();
      emitChange();
    },
    async list(): Promise<OfflineMutationItem[]> {
      if (!scope) return [];
      return queueFor(scope).list();
    },
    async conflicts(): Promise<OfflineMutationConflict[]> {
      if (!scope) return [];
      return queueFor(scope).conflicts();
    },
    async resolveConflict(id, action) {
      if (!scope) return false;
      const ok = await queueFor(scope).resolveConflict(id, action);
      emitChange();
      return ok;
    },
  };
}

function installHostWindow(): EventTarget & Record<string, unknown> {
  const win = new EventTarget() as EventTarget & Record<string, unknown>;
  Object.defineProperty(globalThis, 'window', {
    value: win,
    configurable: true,
    writable: true,
  });
  return win;
}

function restoreHostGlobals(): void {
  const host = globalThis as HostGlobals;
  delete host.__mistriPwaSetScope;
  delete host.__mistriPwaPurge;
  delete host.__mistriOfflineQueue;
  if (originals.window) Object.defineProperty(globalThis, 'window', originals.window);
  else delete (globalThis as Record<string, unknown>).window;
  if (originals.navigator) Object.defineProperty(globalThis, 'navigator', originals.navigator);
  else delete (globalThis as Record<string, unknown>).navigator;
  globalThis.fetch = originals.fetch;
}

beforeEach(() => {
  resetPwaOfflineBridge();
  establishSessionIdentity({ signedIn: false, accountId: null, appId: null });
  installHostWindow();
  setOnline(true);
});

afterEach(() => {
  resetPwaOfflineBridge();
  restoreHostGlobals();
});

describe('Wave 3: zero-glue PWA session/tenant scope & sign-out purge', () => {
  test('updates __mistriPwaSetScope on sign-in and tenant switch, and purges caches + queue on sign-out / expiry / account replacement', async () => {
    const host = globalThis as HostGlobals;
    const win = host.window!;
    const setScopeCalls: Array<string | null> = [];
    const purgeCalls: Array<string | undefined> = [];
    let signOutEvents = 0;
    win.addEventListener('mistri:sign-out', () => {
      signOutEvents += 1;
    });

    const fetcherRef = { current: async () => ({ status: 200 }) };
    const queue = createFakeBrowserQueue('field', fetcherRef);
    host.__mistriPwaSetScope = (scope) => {
      setScopeCalls.push(scope);
      queue.setScope(scope);
    };
    host.__mistriPwaPurge = (scope) => {
      purgeCalls.push(scope);
    };
    host.__mistriOfflineQueue = queue;

    assert.equal(hasPwaOfflineHost(), true);
    const stop = startPwaOfflineBridge();
    try {
      // Anonymous session stays unscoped.
      assert.equal(offlineSyncSnapshot().scope, null);
      assert.equal(queue.getScope(), null);

      // 1. Sign in -> sets account:<id>.
      establishSessionIdentity({ signedIn: true, accountId: 'acct-alice', appId: 'field' });
      assert.equal(setScopeCalls.at(-1), 'account:acct-alice');
      assert.equal(queue.getScope(), 'account:acct-alice');
      assert.equal(offlineSyncSnapshot().scope, 'account:acct-alice');

      // 2. Require tenant selection -> drops scope until a tenant lease is established.
      const pendingTenant = requireTenantSelection();
      assert.equal(pwaScopeFor(pendingTenant), null);
      assert.equal(setScopeCalls.at(-1), null);
      assert.equal(queue.getScope(), null);

      // 3. Establish tenant A -> sets tenant:tenant-a:account:acct-alice.
      const tenantA = establishTenantSelection(
        {
          appId: 'field',
          accountId: 'acct-alice',
          tenantId: 'tenant-a',
          tabId: 'tab-1',
          context: 'ctx-1',
          revision: 1,
          expiresAt: Date.now() + 60_000,
        },
        pendingTenant,
      );
      assert.equal(pwaScopeFor(tenantA), 'tenant:tenant-a:account:acct-alice');
      assert.equal(setScopeCalls.at(-1), 'tenant:tenant-a:account:acct-alice');
      assert.equal(queue.getScope(), 'tenant:tenant-a:account:acct-alice');

      await queue.enqueue({ url: '/api/update', method: 'POST', body: { table: 'ticket', key: { id: 1 } } });
      await refreshOfflineSyncState();
      assert.equal(offlineSyncSnapshot().pending.length, 1);

      // 4. Switch to tenant B -> switches scope without leaking tenant A's queued items.
      const switching = requireTenantSelection();
      establishTenantSelection(
        {
          appId: 'field',
          accountId: 'acct-alice',
          tenantId: 'tenant-b',
          tabId: 'tab-1',
          context: 'ctx-2',
          revision: 1,
          expiresAt: Date.now() + 60_000,
        },
        switching,
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(setScopeCalls.at(-1), 'tenant:tenant-b:account:acct-alice');
      assert.equal(offlineSyncSnapshot().pending.length, 0);

      // Enqueue an item on tenant B, then lock session (simulating expiry / sign-out).
      await queue.enqueue({ url: '/api/update', method: 'POST', body: { table: 'ticket', key: { id: 2 } } });
      await refreshOfflineSyncState();
      assert.equal(offlineSyncSnapshot().pending.length, 1);

      lockSessionIdentity();
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(signOutEvents >= 1, 'dispatches mistri:sign-out when session locks');
      assert.ok(purgeCalls.length >= 1, 'invokes __mistriPwaPurge on session lock');
      assert.equal(queue.getScope(), null);
      assert.equal(offlineSyncSnapshot().pending.length, 0);

      // 5. Explicit account replacement purges previous account before scoping new account.
      establishSessionIdentity({ signedIn: true, accountId: 'acct-bob', appId: 'field' });
      await queue.enqueue({ url: '/api/update', method: 'POST', body: { table: 'ticket', key: { id: 3 } } });
      const purgesBeforeReplace = purgeCalls.length;
      establishSessionIdentity({ signedIn: true, accountId: 'acct-carol', appId: 'field' });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(purgeCalls.length > purgesBeforeReplace, 'account replacement purges previous caches');
      assert.equal(setScopeCalls.at(-1), 'account:acct-carol');
      assert.equal(queue.getScope(), 'account:acct-carol');
      assert.equal((await queue.list()).length, 0);

      // 6. Explicit purgePwaOfflineData() (called by AccountControl on sign-out).
      await queue.enqueue({ url: '/api/update', method: 'POST', body: { table: 'ticket', key: { id: 4 } } });
      assert.equal((await queue.list()).length, 1);
      const signOutsBefore = signOutEvents;
      await purgePwaOfflineData();
      assert.equal(signOutEvents, signOutsBefore + 1);
      assert.equal(queue.getScope(), null);
      assert.equal(offlineSyncSnapshot().pending.length, 0);
    } finally {
      stop();
    }
  });
});

describe('Wave 3: automatic offline write queue capture & transport guards', () => {
  test('isQueueableOfflineWrite allows writes and strictly refuses auth endpoints, reads, and unconfirmed deletes', () => {
    assert.equal(isQueueableOfflineWrite('/api/update', 'POST', { table: 'ticket', key: { id: 1 } }), true);
    assert.equal(isQueueableOfflineWrite('/api/update?app=crm', 'POST', { table: 'ticket' }), true);
    assert.equal(isQueueableOfflineWrite('/api/insert', 'POST', { table: 'ticket' }), true);
    assert.equal(isQueueableOfflineWrite('/api/delete', 'POST', { table: 'ticket', confirm: true }), true);
    assert.equal(isQueueableOfflineWrite('/api/commands/execute', 'POST', { command: 'closeTicket' }), true);
    assert.equal(isQueueableOfflineWrite('/api/commands/draft', 'POST', { op: 'save' }), true);
    assert.equal(isQueueableOfflineWrite('/api/run', 'POST', { command: 'approve' }), true);

    // Must NEVER queue auth, session, token, read, or dry-run endpoints.
    assert.equal(isQueueableOfflineWrite('/api/auth/sign-in/email', 'POST', {}), false);
    assert.equal(isQueueableOfflineWrite('/api/auth/sign-out', 'POST', {}), false);
    assert.equal(isQueueableOfflineWrite('/api/session', 'POST', {}), false);
    assert.equal(isQueueableOfflineWrite('/api/whoami', 'GET'), false);
    assert.equal(isQueueableOfflineWrite('/api/tokens/issue', 'POST', {}), false);
    assert.equal(isQueueableOfflineWrite('/_mistri/sign-out', 'POST', {}), false);
    assert.equal(isQueueableOfflineWrite('/api/rows', 'GET'), false);
    assert.equal(isQueueableOfflineWrite('/api/update', 'GET'), false);
    assert.equal(isQueueableOfflineWrite('/api/run', 'POST', { q: 'ticket limit 20' }), false);
    assert.equal(isQueueableOfflineWrite('/api/commands/prepare', 'POST', { command: 'closeTicket' }), false);
    assert.equal(isQueueableOfflineWrite('/api/commands/status', 'POST', { command: 'closeTicket' }), false);
    assert.equal(isQueueableOfflineWrite('/api/delete', 'POST', { table: 'ticket' }), false);
  });

  test('only replayable commands request a receipt on the first send and keep that key after a lost reply', async () => {
    const host = globalThis as HostGlobals;
    const queue = createFakeBrowserQueue('field', { current: async () => ({ status: 200 }) });
    host.__mistriOfflineQueue = queue;
    const attempts: (string | null)[] = [];
    globalThis.fetch = async (_url, init) => {
      attempts.push(new Headers(init?.headers).get('idempotency-key'));
      throw new TypeError('Lost response');
    };
    const headers = new Headers({ 'content-type': 'application/json' });
    const send = (path: string, body: unknown) =>
      fetchServer('/api/commands/' + path + '?app=field', { method: 'POST', headers, body: JSON.stringify(body) });

    await assert.rejects(send('execute', { idempotencyKey: 'no-active-account' }), TypeError);
    queue.setScope('account:acct-1');
    headers.set('x-mistri-online-only', '1');
    await assert.rejects(send('execute', { idempotencyKey: 'online-only-command' }), TypeError);
    headers.delete('x-mistri-online-only');
    await send('execute', { idempotencyKey: 'execute-command-01' });
    await send('draft', { request: { idempotencyKey: 'draft-command-001' } });
    await send('proposals/approve', { id: 'approval-command-01' });
    const keys = ['execute-command-01', 'draft-command-001', 'approval-command-01'];
    assert.deepEqual(attempts, [null, null, ...keys]);
    assert.deepEqual(
      (await queue.list()).map((item) => item.requestKey),
      keys,
    );
    assert.equal(headers.has('idempotency-key'), false);
  });

  test('a new record is named on its first attempt, and queued under the same name', async () => {
    const queue = createFakeBrowserQueue('field', { current: async () => ({ status: 200 }) });
    queue.setScope('account:acct-1');
    (globalThis as HostGlobals).__mistriOfflineQueue = queue;
    const attempts: Array<string | null> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      attempts.push(new Headers(init?.headers).get('idempotency-key'));
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const send = () =>
      fetchServer('/api/insert?app=field', { method: 'POST', body: JSON.stringify({ table: 'ticket', values: { name: 'Same words' } }) });
    await send();
    await send();
    const keys = (await queue.list()).map((item) => item.requestKey);
    assert.ok(attempts[0]);
    assert.deepEqual(attempts, keys);
    assert.notEqual(keys[0], keys[1], 'two records alike are two records');
  });

  test('fetchServer enqueues offline /api/update and /api/commands/execute on network error and echoes ownership headers, while refusing auth', async () => {
    const host = globalThis as HostGlobals;
    const fetcherRef = { current: async () => ({ status: 200 }) };
    const queue = createFakeBrowserQueue('field', fetcherRef);
    queue.setScope('account:acct-1');
    host.__mistriOfflineQueue = queue;

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    // 1. Network TypeError while online -> enqueues /api/update and returns 202 structured queued response.
    const updateRes = await fetchServer('/api/update?app=field', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mistri-account': 'acct-1',
      },
      body: JSON.stringify({ table: 'ticket', key: { id: 42 }, values: { name: 'Saved offline' } }),
    });
    assert.equal(fetchCalls, 1);
    assert.equal(updateRes.status, 202);
    assert.equal(updateRes.headers.get('x-mistri-offline-queued'), '1');
    assert.equal(updateRes.headers.get('x-mistri-account'), 'acct-1');
    const updateBody = (await updateRes.json()) as { queued: boolean; outcome: string; queueId: string; requestKey: string };
    assert.equal(updateBody.queued, true);
    assert.equal(updateBody.outcome, 'queued');
    assert.ok(updateBody.queueId);
    assert.ok(updateBody.requestKey);

    await assert.rejects(
      fetchServer('/api/commands/execute?app=field', {
        method: 'POST',
        headers: { 'x-mistri-online-only': '1' },
        body: JSON.stringify({ command: 'stop' }),
      }),
      TypeError,
    );
    assert.equal((await queue.list()).length, 1);
    // 2. While navigator.onLine === false -> enqueues /api/commands/execute without even calling fetch.
    setOnline(false);
    const cmdRes = await fetchServer('/api/commands/execute?app=field', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mistri-account': 'acct-1' },
      body: JSON.stringify({ command: 'closeTicket', key: { id: 42 }, input: { reason: 'done' } }),
    });
    assert.equal(fetchCalls, 2, 'short-circuits straight to queue when navigator.onLine is false');
    assert.equal(cmdRes.status, 202);

    const queued = await queue.list();
    assert.equal(queued.length, 2);
    assert.equal(queued[0]!.label, 'ticket #42');
    assert.equal(queued[1]!.label, 'closeTicket');
    assert.equal(queued[0]!.headers?.['x-mistri-account'], 'acct-1');

    // 3. Auth endpoint MUST NOT be queued even when offline.
    await assert.rejects(
      () =>
        fetchServer('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      TypeError,
    );
    assert.equal((await queue.list()).length, 2);

    // 4. updateAttempts.run settles queued replies cleanly instead of locking as uncertain.
    const { createUpdateAttempts } = await import('../packages/kit/src/client/updateAttempts.js');
    const attempts = createUpdateAttempts(() => false);
    const outcome = await attempts.run(
      { connection: 'field', table: 'ticket', key: { id: 42 } },
      { name: 'Saved offline' },
      async () => updateBody,
    );
    assert.equal(outcome.kind, 'applied');
    assert.equal(outcome.queued, true);
    assert.equal(attempts.hasUnresolved(), false);
  });
});

describe('Wave 3: online auto-flush, conflict quarantine, Retry/Discard & script race safety', () => {
  test('flushes on browser online event, notifies subscribers, quarantines 409/412/422, and resolves via Retry & Discard', async () => {
    const host = globalThis as HostGlobals;
    const win = host.window!;
    let nextStatuses: Array<OfflineMutationResponse> = [];
    const fetcherRef = {
      current: async () => nextStatuses.shift() ?? { status: 200 },
    };
    const queue = createFakeBrowserQueue('field', fetcherRef);
    host.__mistriPwaSetScope = (scope) => queue.setScope(scope);
    host.__mistriPwaPurge = () => {};
    host.__mistriOfflineQueue = queue;

    let syncedCalls = 0;
    const observedSnapshots: number[] = [];
    const unsub = subscribeOfflineSync(() => {
      observedSnapshots.push(offlineSyncSnapshot().pending.length);
    });
    const stop = startPwaOfflineBridge({
      onSynced: () => {
        syncedCalls += 1;
      },
    });
    try {
      establishSessionIdentity({ signedIn: true, accountId: 'acct-sync', appId: 'field' });
      setOnline(false);
      win.dispatchEvent(new Event('offline'));
      assert.equal(offlineSyncSnapshot().online, false);

      await queue.enqueue({ url: '/api/update', method: 'POST', body: { id: 1 }, label: 'ticket #1' });
      await queue.enqueue({ url: '/api/update', method: 'POST', body: { id: 2 }, label: 'ticket #2' });
      await queue.enqueue({ url: '/api/update', method: 'POST', body: { id: 3 }, label: 'ticket #3' });
      await refreshOfflineSyncState();
      assert.equal(offlineSyncSnapshot().pending.length, 3);
      assert.ok(observedSnapshots.includes(3));

      // Reconnect: #1 -> 409 conflict, #2 -> 412 conflict, #3 -> 200 success.
      nextStatuses = [
        { status: 409, body: { error: 'Version conflict' } },
        { status: 412, body: { message: 'Precondition failed' } },
        { status: 200 },
      ];
      setOnline(true);
      win.dispatchEvent(new Event('online'));
      await new Promise((r) => setTimeout(r, 25));

      const afterFlush = offlineSyncSnapshot();
      assert.equal(afterFlush.online, true);
      assert.equal(afterFlush.syncing, false);
      assert.equal(afterFlush.pending.length, 0);
      assert.equal(afterFlush.conflicts.length, 2);
      assert.equal(afterFlush.conflicts[0]!.status, 409);
      assert.equal(afterFlush.conflicts[0]!.detail, 'Version conflict');
      assert.equal(afterFlush.conflicts[1]!.status, 412);
      assert.equal(afterFlush.conflicts[1]!.detail, 'Precondition failed');
      assert.equal(syncedCalls, 1);

      // Discard the 412 conflict.
      assert.equal(await resolveOfflineConflict(afterFlush.conflicts[1]!.id, 'discard'), true);
      assert.equal(offlineSyncSnapshot().conflicts.length, 1);

      // Retry the 409 conflict while online -> re-enqueues and flushes immediately to 200.
      nextStatuses = [{ status: 200 }];
      assert.equal(await resolveOfflineConflict(afterFlush.conflicts[0]!.id, 'retry'), true);
      assert.equal(offlineSyncSnapshot().conflicts.length, 0);
      assert.equal(offlineSyncSnapshot().pending.length, 0);
      assert.equal(syncedCalls, 2);

      // Manual flushOfflineQueue when empty resolves cleanly.
      const emptyFlush = await flushOfflineQueue();
      assert.deepEqual(emptyFlush?.succeeded, []);
    } finally {
      unsub();
      stop();
    }
  });

  test('pwaRegisterScript retains scope when set before deferred pwaOfflineScript loads and extracts conflict details', async () => {
    const urls = pwaUrls({ base: '', apps: {} }, 'field');
    const regCode = pwaRegisterScript(urls, { offline: { reads: true, queue: true } });
    const offlineCode = pwaOfflineScript({ id: 'field' });

    const appended: Array<{ src: string; defer: boolean; onload?: () => void }> = [];
    const windowObj = new EventTarget() as EventTarget & Record<string, unknown>;
    const sandbox: Record<string, unknown> = {
      window: windowObj,
      CustomEvent,
      Event,
      navigator: {
        serviceWorker: {
          controller: { postMessage: () => {} },
          register: async () => {},
        },
      },
      document: {
        head: {
          appendChild: (el: { src: string; defer: boolean; onload?: () => void }) => appended.push(el),
        },
        createElement: () => ({ src: '', defer: false }),
      },
      fetch: async () => ({
        status: 409,
        statusText: 'Conflict',
        text: async () => JSON.stringify({ error: 'Row changed remotely' }),
      }),
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(regCode, ctx);

    // Scope is set BEFORE offline.js executes!
    (windowObj.__mistriPwaSetScope as (s: string) => void)('account:early-user');
    assert.equal(windowObj.__mistriPwaScope, 'account:early-user');

    // Now deferred offline.js loads.
    vm.runInContext(offlineCode, ctx);
    appended[0]?.onload?.();

    const queue = windowObj.__mistriOfflineQueue as BrowserOfflineQueue;
    assert.equal(queue.getScope?.(), 'account:early-user');

    const item = await queue.enqueue({ url: '/api/update', method: 'POST', body: { id: 9 }, label: 'ticket #9' });
    assert.equal(item.label, 'ticket #9');

    const flushed = await queue.flush();
    assert.equal(flushed.conflicts.length, 1);
    assert.equal(flushed.conflicts[0]!.status, 409);
    assert.equal(flushed.conflicts[0]!.detail, 'Row changed remotely');
    assert.equal(flushed.conflicts[0]!.item.label, 'ticket #9');
  });
});

test('browser queue reports cancellation, expiry and a single replay with the original key', async () => {
  const win = new EventTarget() as EventTarget & Record<string, unknown>;
  win.__mistriPwaScope = 'account:one';
  const events: unknown[] = [];
  win.addEventListener('mistri:offline-write', (e) => events.push((e as CustomEvent).detail));
  let now = 0;
  vm.runInNewContext(pwaOfflineScript({ id: 'field', ui: { pwa: { offline: { queue: true, queueMaxAgeMs: 100 } } } }), {
    window: win,
    CustomEvent,
    Date: { now: () => now },
  });
  const queue = win.__mistriOfflineQueue as BrowserOfflineQueue;
  const url = '/api/commands/execute';
  const dropped = await queue.enqueue({ url });
  assert.equal(await queue.cancel?.(dropped.id), true);
  await queue.enqueue({ url });
  now = 101;
  const note = await queue.enqueue({ url, requestKey: 'original' });
  const keys: string[] = [];
  const replay = async (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get('idempotency-key')!);
    return new Response('{}');
  };
  await Promise.all([queue.flush(replay), queue.flush(replay)]);
  assert.deepEqual(keys, ['original']);
  assert.deepEqual(
    events.map((e) => (e as { state: string }).state),
    ['queued', 'cancelled', 'queued', 'queued', 'expired', 'replayed'],
  );
  assert.deepEqual({ ...(events.at(-1) as object) }, { state: 'replayed', queueId: note.id, requestKey: 'original' });
  const stale = queue.enqueue({ url });
  queue.setScope('account:two');
  await assert.rejects(stale, /scope changed/);
  assert.equal((await queue.list()).length, 0);
});

test('a shared flush pauses once and a later enqueue gets its own pass', async () => {
  const win = new EventTarget() as EventTarget & Record<string, unknown>;
  win.__mistriPwaScope = 'account:one';
  vm.runInNewContext(pwaOfflineScript({ id: 'field', ui: { pwa: { offline: { queue: true } } } }), { window: win, CustomEvent });
  const queue = win.__mistriOfflineQueue as BrowserOfflineQueue;
  const url = '/api/update';
  await queue.enqueue({ url, requestKey: 'first' });
  const keys: string[] = [];
  const replay = async (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get('idempotency-key')!);
    return new Response('{}', { status: keys.length === 1 ? 503 : 200 });
  };
  const pass = queue.flush(replay);
  const duplicate = queue.flush(replay);
  const added = queue.enqueue({ url, requestKey: 'second' });
  const retry = queue.flush(replay);
  assert.equal((await pass).paused, true);
  assert.equal((await duplicate).paused, true);
  await added;
  assert.equal((await retry).succeeded.length, 2);
  assert.deepEqual(keys, ['first', 'first', 'second']);
});
