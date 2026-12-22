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
import { PLATFORM_TENANT_ID, TENANT_HTTP_HEADERS } from '@mistriwork/engine/shared/sessionLease.js';
import {
  liveKeyText,
  liveDocumentId,
  liveTabId,
  setRecordPresenceViewers,
  subscribePresenceFrames,
  type LivePresenceViewer,
} from './liveState.js';
import { scopeApiRequest } from './requestIdentity.js';
import { captureSessionIdentity, captureTenantLease } from './sessionIdentity.js';
import { addHostListener, removeHostListener } from './shellHost.js';
import { fetchServer } from './transport.js';

export type RecordPresenceMode = 'viewing' | 'editing';

const DEFAULT_HEARTBEAT_MS = 15_000;
const PRESENCE_PATH = '/api/live/presence';

interface PresenceRequestOptions {
  readonly table: string;
  readonly key: string;
  readonly mode: RecordPresenceMode | 'leave';
  readonly tabId: string;
  readonly activeField?: string | null;
  readonly surface?: 'record' | 'board';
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
        'x-mistri-document': liveDocumentId,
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
      [TENANT_HTTP_HEADERS.account]: account.accountId,
      [TENANT_HTTP_HEADERS.tab]: options.tabId,
      'x-mistri-document': liveDocumentId,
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
        ...(options.activeField ? { activeField: options.activeField } : {}),
        ...(options.surface ? { surface: options.surface } : {}),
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
  readonly initialActiveField?: string | null;
  readonly surface?: 'record' | 'board';
  readonly connection?: string | null;
  readonly heartbeatMs?: number;
  readonly onViewers: (viewers: LivePresenceViewer[]) => void;
}

interface RecordPresenceSession {
  setMode(next: RecordPresenceMode): void;
  setActiveField(next: string | null | undefined): void;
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
  let activeField: string | null | undefined = options.initialActiveField;
  let stopped = false;
  let leftSent = false;
  let telling: AbortController | null = null;
  let tellAgain = false;
  let frames = 0;

  const publish = (viewers: LivePresenceViewer[]) => {
    setRecordPresenceViewers(options.table, options.key, viewers);
    options.onViewers(viewers);
  };

  /* One word at a time, and the last thing meant last: two on the way at once may arrive in either order, and a
     "viewing" that landed after the "editing" sent behind it left the record saying nobody was editing it until the
     next beat. */
  const beat = async () => {
    if (stopped) return;
    leftSent = false;
    if (telling) {
      tellAgain = true;
      return;
    }
    do {
      tellAgain = false;
      const request = new AbortController();
      telling = request;
      // An answer that never comes must not hold what is said next.
      const giveUp = setTimeout(() => request.abort(), heartbeatMs);
      const asked = frames;
      const viewers = await postRecordPresence({
        table: options.table,
        key: options.key,
        mode,
        tabId,
        activeField: mode === 'editing' ? activeField : null,
        surface: options.surface,
        connection: options.connection,
        signal: request.signal,
      });
      clearTimeout(giveUp);
      // A frame that came meanwhile may be newer than this answer; if it was not, the next one or the next beat is.
      if (!stopped && viewers !== undefined && frames === asked) publish(viewers);
    } while (tellAgain && !stopped);
    telling = null;
  };

  const leave = () => {
    if (leftSent) return;
    leftSent = true;
    tellAgain = false;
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
    void beat();
  };

  const unframe = subscribePresenceFrames((frame) => {
    if (stopped) return;
    if (frame.table !== options.table || frame.key !== options.key) return;
    frames++;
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
      void beat();
    },
    setActiveField(next: string | null | undefined) {
      const normalized = next ?? null;
      if (stopped || (activeField ?? null) === normalized) return;
      activeField = normalized;
      void beat();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      telling?.abort();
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
  readonly activeField?: string | null;
  readonly surface?: 'record' | 'board';
  readonly enabled?: boolean;
  readonly connection?: string | null;
  readonly heartbeatMs?: number;
}

/**
 * React hook subscribing to live teammates viewing or editing a record.
 * Automatically transitions `'viewing'` ↔ `'editing'`, broadcasts `activeField` soft locks, and leaves on unmount.
 */
export function useRecordPresence({
  table,
  recordKey,
  mode = 'viewing',
  activeField,
  surface,
  enabled = true,
  connection,
  heartbeatMs,
}: UseRecordPresenceOptions): readonly LivePresenceViewer[] {
  const keyText = liveKeyText(recordKey);
  const [viewers, setViewers] = useState<LivePresenceViewer[]>([]);
  const sessionRef = useRef<RecordPresenceSession | null>(null);
  const modeRef = useRef<RecordPresenceMode>(mode);
  const fieldRef = useRef<string | null | undefined>(activeField);
  modeRef.current = mode;
  fieldRef.current = activeField;

  useEffect(() => {
    if (!enabled || !table || !keyText) {
      setViewers([]);
      return;
    }
    const session = createRecordPresenceSession({
      table,
      key: keyText,
      initialMode: modeRef.current,
      initialActiveField: fieldRef.current,
      surface,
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
  }, [enabled, table, keyText, surface, connection, heartbeatMs]);

  useEffect(() => {
    sessionRef.current?.setMode(mode);
  }, [mode]);

  useEffect(() => {
    sessionRef.current?.setActiveField(activeField);
  }, [activeField]);

  return viewers;
}
