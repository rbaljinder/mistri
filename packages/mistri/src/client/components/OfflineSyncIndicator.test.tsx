// @vitest-environment happy-dom
/**
 * Component tests for the lazy OfflineSyncIndicator pill and conflict resolution sheet.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { establishSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { createMemoryOfflineStorage, createOfflineMutationQueue, type OfflineMutationResponse } from '../../shared/pwaOffline.js';
import {
  flushOfflineQueue,
  offlineSyncSnapshot,
  refreshOfflineSyncState,
  resetPwaOfflineBridge,
  startPwaOfflineBridge,
  type BrowserOfflineQueue,
} from '../pwaOfflineBridge.js';
import { OfflineSyncIndicator } from './OfflineSyncIndicator.js';

type HostGlobals = typeof globalThis & {
  __mistriPwaSetScope?: (scope: string | null) => void;
  __mistriPwaPurge?: (scope?: string) => void;
  __mistriOfflineQueue?: BrowserOfflineQueue;
};

let onlineFlag = true;
const originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');

function setOnline(next: boolean) {
  onlineFlag = next;
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => onlineFlag,
  });
}

function makeQueue(responder: () => Promise<OfflineMutationResponse>): BrowserOfflineQueue {
  const storage = createMemoryOfflineStorage();
  let scope: string | null = null;
  const qFor = (s: string) => createOfflineMutationQueue({ appId: 'desk', scopeKey: s, storage });
  const notify = () => window.dispatchEvent(new CustomEvent('mistri:offline-queue-change'));
  return {
    appId: 'desk',
    setScope(s) {
      scope = s;
      notify();
    },
    getScope: () => scope,
    async enqueue(input) {
      if (!scope) throw new Error('no scope');
      const item = await qFor(scope).enqueue(input);
      notify();
      return item;
    },
    async flush() {
      if (!scope) return { succeeded: [], conflicts: [], remaining: [], paused: false };
      const res = await qFor(scope).flush(async () => responder());
      notify();
      return res;
    },
    async purge(target) {
      const effective = target ?? scope;
      if (!effective) return;
      await qFor(effective).purge();
      notify();
    },
    async list() {
      return scope ? qFor(scope).list() : [];
    },
    async conflicts() {
      return scope ? qFor(scope).conflicts() : [];
    },
    async resolveConflict(id, action) {
      if (!scope) return false;
      const ok = await qFor(scope).resolveConflict(id, action);
      notify();
      return ok;
    },
  };
}

let stopBridge: (() => void) | undefined;

beforeEach(() => {
  resetPwaOfflineBridge();
  setOnline(true);
  establishSessionIdentity({ signedIn: true, accountId: 'acct-ui', appId: 'desk' });
});

afterEach(() => {
  cleanup();
  stopBridge?.();
  stopBridge = undefined;
  resetPwaOfflineBridge();
  const host = globalThis as HostGlobals;
  delete host.__mistriPwaSetScope;
  delete host.__mistriPwaPurge;
  delete host.__mistriOfflineQueue;
  if (originalOnLine) Object.defineProperty(navigator, 'onLine', originalOnLine);
});

test('stays hidden while online and synced, shows offline/pending pill, and resolves conflicts via Retry and Discard', async () => {
  const host = globalThis as HostGlobals;
  const responses: OfflineMutationResponse[] = [];
  const queue = makeQueue(async () => responses.shift() ?? { status: 200 });
  host.__mistriPwaSetScope = (s) => queue.setScope(s);
  host.__mistriPwaPurge = () => {};
  host.__mistriOfflineQueue = queue;

  const onSynced = vi.fn();
  stopBridge = startPwaOfflineBridge({ onSynced });
  await refreshOfflineSyncState();

  const { container } = render(<OfflineSyncIndicator />);
  expect(container.querySelector('.offline-sync-trigger')).toBeNull();

  // Go offline and enqueue two edits.
  setOnline(false);
  window.dispatchEvent(new Event('offline'));
  await queue.enqueue({ url: '/api/update', method: 'POST', body: { id: 1 }, label: 'ticket #1' });
  await queue.enqueue({ url: '/api/update', method: 'POST', body: { id: 2 }, label: 'ticket #2' });

  await waitFor(() => {
    expect(screen.getByRole('button', { name: /Offline · 2 pending/ })).toBeInTheDocument();
  });

  // Reconnect with two 409 conflicts so both Retry and Discard can be exercised.
  responses.push(
    { status: 409, body: { error: 'Ticket 1 modified elsewhere' } },
    { status: 422, body: { message: 'Invalid status on ticket 2' } },
  );
  setOnline(true);
  window.dispatchEvent(new Event('online'));

  await waitFor(() => {
    expect(screen.getByRole('button', { name: /2 sync conflicts/ })).toBeInTheDocument();
  });

  // Open the conflict resolution sheet.
  fireEvent.click(screen.getByRole('button', { name: /2 sync conflicts/ }));
  await waitFor(() => {
    expect(screen.getByText('Sync conflicts')).toBeInTheDocument();
  });
  expect(screen.getByText('ticket #1')).toBeInTheDocument();
  expect(screen.getByText('Ticket 1 modified elsewhere')).toBeInTheDocument();
  expect(screen.getByText('HTTP 409')).toBeInTheDocument();
  expect(screen.getByText('ticket #2')).toBeInTheDocument();
  expect(screen.getByText('HTTP 422')).toBeInTheDocument();

  // Retry the first conflict (returns 200).
  responses.push({ status: 200 });
  const retryButtons = screen.getAllByRole('button', { name: 'Retry' });
  fireEvent.click(retryButtons[0]!);

  await waitFor(() => {
    expect(screen.queryByText('ticket #1')).toBeNull();
  });
  expect(onSynced).toHaveBeenCalledTimes(1);

  // Discard the second conflict.
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await waitFor(() => {
    expect(screen.getByText('All changes are synced.')).toBeInTheDocument();
  });
});

test("someone who signs in while the last person's writes are still being cleared can queue their own", async () => {
  const queue = makeQueue(async () => ({ status: 200 }) as OfflineMutationResponse);
  const purge = queue.purge.bind(queue);
  let cleared!: () => void;
  const clearing = new Promise<void>((done) => (cleared = done));
  queue.purge = async (scope) => {
    // The queue takes its turns: a purge waits for the send already out.
    const whose = scope ?? queue.getScope!() ?? undefined;
    await clearing;
    await purge(whose);
  };
  (globalThis as HostGlobals).__mistriOfflineQueue = queue;
  stopBridge = startPwaOfflineBridge();
  await refreshOfflineSyncState();
  establishSessionIdentity({ signedIn: false, accountId: null, appId: 'desk' });
  establishSessionIdentity({ signedIn: true, accountId: 'acct-next', appId: 'desk' });
  cleared();
  await waitFor(() => expect(offlineSyncSnapshot().scope).toBe('account:acct-next'));
  await new Promise((done) => setTimeout(done, 0));
  expect(queue.getScope!()).toBe('account:acct-next');
  await queue.enqueue({ url: '/api/update', body: {} });
  await waitFor(() => expect(offlineSyncSnapshot().pending).toHaveLength(1));
});

test("writes asked to be sent while another person's are still going are sent after them", async () => {
  const sent: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  const queue = makeQueue(async () => {
    sent.push(queue.getScope!()!);
    if (sent.length === 1) await held;
    return { status: 200 } as OfflineMutationResponse;
  });
  (globalThis as HostGlobals).__mistriOfflineQueue = queue;
  stopBridge = startPwaOfflineBridge();
  await queue.enqueue({ url: '/api/update', body: {} });
  const first = flushOfflineQueue();
  await waitFor(() => expect(sent).toHaveLength(1));
  establishSessionIdentity({ signedIn: true, accountId: 'acct-next', appId: 'desk' });
  await waitFor(() => expect(queue.getScope!()).toBe('account:acct-next'));
  await queue.enqueue({ url: '/api/update', body: {} });
  const second = flushOfflineQueue();
  release();
  await Promise.all([first, second]);
  expect(sent).toEqual(['account:acct-ui', 'account:acct-next']);
});
