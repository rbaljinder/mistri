// @vitest-environment happy-dom
/**
 * Component tests for the lazy OfflineSyncIndicator pill and conflict resolution sheet.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { establishSessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { createMemoryOfflineStorage, createOfflineMutationQueue, type OfflineMutationResponse } from '../../shared/pwaOffline.js';
import { refreshOfflineSyncState, resetPwaOfflineBridge, startPwaOfflineBridge, type BrowserOfflineQueue } from '../pwaOfflineBridge.js';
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
