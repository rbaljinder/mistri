/**
 * Client-side record presence controller and React hook over `/api/live/presence`
 * and `/api/live` SSE `presence` frames.
 *
 * Sends an initial heartbeat on mount, refreshes every 15 s while visible,
 * reports `'viewing'` ↔ `'editing'` transitions immediately without tearing
 * down the session, sends `'leave'` on unmount or `pagehide`, and stays in sync
 * via both SSE `presence` frames (from `liveSync.ts`) and heartbeat replies
 * when SSE is disconnected.
 *
 * Every global listener goes strictly through `shellHost.ts` (`addHostListener`
 * / `removeHostListener`) so embedded hosts remain isolated.
 */
import { useEffect, useRef, useState } from 'react';
import {
  liveKeyText,
  liveTabId,
  setRecordPresenceViewers,
  subscribePresenceFrames,
  type LivePresenceViewer,
} from '@mistriwork/kit/client/liveState.js';
import { scopeApiRequest } from '@mistriwork/kit/client/requestIdentity.js';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { addHostListener, removeHostListener } from '@mistriwork/kit/client/shellHost.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { PLATFORM_TENANT_ID, TENANT_HTTP_HEADERS } from '../shared/tenantContext.js';

export type RecordPresenceMode = 'viewing' | 'editing';

const DEFAULT_HEARTBEAT_MS = 15_000;
const PRESENCE_PATH = '/api/live/presence';

interface PresenceRequestOptions {
  readonly table: string;
  readonly key: string;
  readonly mode: RecordPresenceMode | 'leave';
  readonly tabId: string;
  readonly connection?: string | null;
  readonly keepalive?: boolean;
  readonly signal?: AbortSignal;
}

function buildPresenceRequest(options: PresenceRequestOptions): { url: string; headers: Record<string, string> } | undefined {
  const account = captureSessionIdentity();
  if (account.mode !== 'authenticated' || !account.accountId) return undefined;
  const lease = captureTenantLease(account);
  if (lease) {
    if (lease.tenantId === PLATFORM_TENANT_ID || lease.realm !== undefined) return undefined;
    const query = new URLSearchParams({ app: lease.appId, tenant: lease.tenantId });
    return {
      url: `${PRESENCE_PATH}?${query.toString()}`,
      headers: {
        'content-type': 'application/json',
        [TENANT_HTTP_HEADERS.account]: account.accountId,
        [TENANT_HTTP_HEADERS.app]: lease.appId,
        [TENANT_HTTP_HEADERS.tab]: lease.tabId,
        [TENANT_HTTP_HEADERS.context]: lease.context,
        [TENANT_HTTP_HEADERS.revision]: String(lease.revision),
      },
    };
  }
  const { url } = scopeApiRequest(PRESENCE_PATH, undefined, options.connection);
  return {
    url,
    headers: {
      'content-type': 'application/json',
      'x-mistri-account': account.accountId,
      'x-mistri-tab': options.tabId,
    },
  };
}

function filterOwnTab(viewers: readonly LivePresenceViewer[], tabId: string): LivePresenceViewer[] {
  return viewers.filter((viewer) => viewer.tabId !== tabId);
}

/** Send one presence heartbeat or leave to `POST /api/live/presence`. */
async function postRecordPresence(options: PresenceRequestOptions): Promise<LivePresenceViewer[] | undefined> {
  const prepared = buildPresenceRequest(options);
  if (!prepared) return undefined;
  try {
    const response = await fetchServer(prepared.url, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: prepared.headers,
      body: JSON.stringify({
        table: options.table,
        key: options.key,
        mode: options.mode,
        tabId: options.tabId,
      }),
      ...(options.keepalive ? { keepalive: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok || response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const payload = (await response.json()) as { viewers?: unknown };
    if (!Array.isArray(payload.viewers)) return undefined;
    return filterOwnTab(payload.viewers as LivePresenceViewer[], options.tabId);
  } catch {
    return undefined;
  }
}

interface RecordPresenceSessionOptions {
  readonly table: string;
  readonly key: string;
  readonly initialMode: RecordPresenceMode;
  readonly connection?: string | null;
  readonly heartbeatMs?: number;
  readonly onViewers: (viewers: LivePresenceViewer[]) => void;
}

interface RecordPresenceSession {
  setMode(next: RecordPresenceMode): void;
  stop(): void;
}

/**
 * Imperative presence session for one open record.
 * Maintains the 15 s heartbeat loop, SSE frame subscription, `pagehide` /
 * `visibilitychange` host listeners, and clean `'leave'` on stop.
 */
function createRecordPresenceSession(options: RecordPresenceSessionOptions): RecordPresenceSession {
  const heartbeatMs = Math.max(1_000, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
  const lease = captureTenantLease(captureSessionIdentity());
  const tabId = lease?.tabId ?? liveTabId();
  let mode: RecordPresenceMode = options.initialMode;
  let stopped = false;
  let leftSent = false;
  let controller = new AbortController();

  const publish = (viewers: LivePresenceViewer[]) => {
    setRecordPresenceViewers(options.table, options.key, viewers);
    options.onViewers(viewers);
  };

  const beat = async (overrideMode?: RecordPresenceMode) => {
    if (stopped) return;
    const activeMode = overrideMode ?? mode;
    const viewers = await postRecordPresence({
      table: options.table,
      key: options.key,
      mode: activeMode,
      tabId,
      connection: options.connection,
      signal: controller.signal,
    });
    if (!stopped && viewers !== undefined) publish(viewers);
  };

  const leave = () => {
    if (leftSent) return;
    leftSent = true;
    void postRecordPresence({
      table: options.table,
      key: options.key,
      mode: 'leave',
      tabId,
      connection: options.connection,
      keepalive: true,
    });
  };

  const onPageHide = () => {
    leave();
  };

  const onVisibilityChange = () => {
    if (stopped || document.hidden) return;
    leftSent = false;
    void beat();
  };

  const unframe = subscribePresenceFrames((frame) => {
    if (stopped) return;
    if (frame.table !== options.table || frame.key !== options.key) return;
    publish(filterOwnTab(frame.viewers, tabId));
  });

  addHostListener(window, 'pagehide', onPageHide);
  addHostListener(document, 'visibilitychange', onVisibilityChange);

  const timer = setInterval(() => {
    if (!stopped && !document.hidden) void beat();
  }, heartbeatMs);

  void beat();

  return {
    setMode(next: RecordPresenceMode) {
      if (stopped || next === mode) return;
      mode = next;
      leftSent = false;
      void beat(next);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      controller.abort();
      unframe();
      removeHostListener(window, 'pagehide', onPageHide);
      removeHostListener(document, 'visibilitychange', onVisibilityChange);
      setRecordPresenceViewers(options.table, options.key, []);
      leave();
    },
  };
}

interface UseRecordPresenceOptions {
  readonly table: string;
  readonly recordKey: Readonly<Record<string, unknown>>;
  readonly mode?: RecordPresenceMode;
  readonly enabled?: boolean;
  readonly connection?: string | null;
  readonly heartbeatMs?: number;
}

/**
 * React hook subscribing to live teammates viewing or editing a record.
 * Automatically transitions `'viewing'` ↔ `'editing'` and leaves on unmount.
 */
export function useRecordPresence({
  table,
  recordKey,
  mode = 'viewing',
  enabled = true,
  connection,
  heartbeatMs,
}: UseRecordPresenceOptions): readonly LivePresenceViewer[] {
  const keyText = liveKeyText(recordKey);
  const [viewers, setViewers] = useState<LivePresenceViewer[]>([]);
  const sessionRef = useRef<RecordPresenceSession | null>(null);
  const modeRef = useRef<RecordPresenceMode>(mode);
  modeRef.current = mode;

  useEffect(() => {
    if (!enabled || !table || !keyText) {
      setViewers([]);
      return;
    }
    const session = createRecordPresenceSession({
      table,
      key: keyText,
      initialMode: modeRef.current,
      connection,
      heartbeatMs,
      onViewers: setViewers,
    });
    sessionRef.current = session;
    return () => {
      session.stop();
      if (sessionRef.current === session) sessionRef.current = null;
      setViewers([]);
    };
  }, [enabled, table, keyText, connection, heartbeatMs]);

  useEffect(() => {
    sessionRef.current?.setMode(mode);
  }, [mode]);

  return viewers;
}
