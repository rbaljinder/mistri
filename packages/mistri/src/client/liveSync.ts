/**
 * The page follows changes other people make (DESIGN-LIVE-SYNC §3.3-3.4).
 *
 * `GET /api/live` is a server-sent event stream read with `fetch` rather than
 * `EventSource`, since the tenant's lease and an embed's bearer travel as
 * request headers. The stream says which records changed, never their values:
 * each event is a notification, merged for 150 ms and handed to
 * liveInvalidate.ts, which asks the affected queries again through their own
 * paths. Nothing is reloaded, re-walked or patched.
 *
 * It lives while the tab is shown. A tab hidden for 30 s lets the stream go
 * and keeps its cursor; coming back it reconnects from the cursor, and the
 * server answers with one summary of what was missed (or a `reset`), so each
 * affected query asks once. The first connection has no cursor: it says how long
 * ago the page began to read (shared/liveAge.ts), and is answered with what
 * changed since the same way. A server that answers 204 has live sync off
 * (`--no-live`, or no change store) and the page works as it did.
 */
import { readEvents } from './components/assistantStream.js';
import {
  captureSessionIdentity,
  captureTenantLease,
  subscribeSessionIdentity,
  subscribeTenantLease,
} from '@mistriwork/kit/client/sessionIdentity.js';
import { connectionGeneration, pageReadsAge } from '@mistriwork/kit/client/connectionTransition.js';
import { scopeApiRequest } from '@mistriwork/kit/client/requestIdentity.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { addChange, asksWaiting, emptyBatch, forgetLive, invalidateLive, type LiveBatch } from './liveInvalidate.js';
import { watchEngagement } from './liveEngagement.js';
import {
  announcePresence,
  liveDocumentId,
  liveTabId,
  resetLiveState,
  setLiveActive,
  setLiveOff,
  setLivePresence,
  type LivePresenceViewer,
} from '@mistriwork/kit/client/liveState.js';
import { equalJitter, retryAfterWithJitter } from '@mistriwork/engine/shared/retry.js';
import { addHostListener, removeHostListener } from '@mistriwork/kit/client/shellHost.js';
import { forgetOwnWrites, ownWritesAnswered, ownWritesOut } from '@mistriwork/kit/client/ownWrites.js';
import { LIVE_AGE } from '../shared/liveAge.js';
import { PLATFORM_TENANT_ID } from '../shared/tenantContext.js';

const MERGE_MS = 150;
/* Spread reconnect-reset refetches across tabs so a server restart or cursor reset does not trigger a read herd. */
const RESET_SPREAD_MS = 1_500;
const HIDDEN_MS = 30_000;
/* The server speaks every 25 s (a comment); a minute without a byte is a stream that is gone. */
const DEAD_MS = 60_000;
const BACKOFF = [2_000, 4_000, 8_000, 16_000, 30_000];

interface LiveOptions {
  /** The App the page is on now. */
  connection: () => string | null | undefined;
  /** A tenant host served the page (who-am-I said `tenant: true`): every stream it opens names a tenant. */
  tenant?: boolean;
}

interface Session {
  readonly identity: object;
  readonly generation: number;
  readonly connection: string | null | undefined;
  readonly tenant: string | undefined;
  cursor: string | undefined;
  stopped: boolean;
  controller?: AbortController;
  /** Wake a loop that is waiting for a lease, backoff, or stop. */
  wake?: () => void;
  /** Wake a loop that is waiting specifically because the tab was hidden. */
  wakeVisibility?: () => void;
}
type Cause = 'hidden' | 'dead' | 'lease' | 'stop';

let session: Session | undefined;
let options: LiveOptions | undefined;
let pausedOptions: LiveOptions | undefined;
/* What a session put away (the back/forward cache, a parked embed) had reached: the same page shown again asks for what
   followed it, and everything once where a change it was told had not reached its reads yet. */
interface Reached {
  readonly of: Session;
  readonly cursor: string | undefined;
  readonly behind: boolean;
}
let reached: Reached | undefined;
/** Changes handed over that still wait for this page's own write to be answered. */
let owed = 0;
let stopGeneration = 0;
let stopWatching: (() => void) | undefined;
let batch: LiveBatch | undefined;
let mergeTimer: ReturnType<typeof setTimeout> | undefined;
let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribe: Array<() => void> = [];

/* Whether the page is a tenant's is the host's, not the snapshot's: a locked session, or one the who-am-I check has
   just replaced, carries no `tenantRequired` until a tenant is chosen again. Read off the snapshot alone, a restart in
   that moment opened `/api/live` naming no tenant, which a tenant host can only refuse (400). '' is a tenant not known
   yet: the loop waits for its lease rather than asking without one. */
const tenantOf = (): string | undefined => {
  const snapshot = captureSessionIdentity();
  if (!snapshot.tenantRequired && !options?.tenant) return undefined;
  const lease = captureTenantLease(snapshot);
  if (!lease || lease.tenantId === PLATFORM_TENANT_ID || lease.realm !== undefined) return '';
  return lease.tenantId;
};
/* A locked session (signed out, another account, a denied context) has no stream to open: the server could only
   refuse it, and the identity that replaces it starts another (onIdentity). */
const locked = (): boolean => captureSessionIdentity().mode === 'locked';

/** Start following changes, or follow the App the page is on now when it moved. Idempotent. */
export function startLiveSync(next: LiveOptions): void {
  options = next;
  pausedOptions = undefined;
  if (locked()) {
    stopLiveSync();
    return;
  }
  const connection = next.connection();
  const identity = captureSessionIdentity();
  if (
    session &&
    !session.stopped &&
    session.identity === identity &&
    session.connection === connection &&
    session.generation === connectionGeneration()
  )
    return;
  // Only a page put away has a stopped session still here (onPageHide): any other start is a new one.
  const before = reached ?? (session?.stopped ? leaving(session) : undefined);
  stopLiveSync();
  options = next;
  const current: Session = {
    identity,
    generation: connectionGeneration(),
    connection,
    tenant: tenantOf(),
    cursor: undefined,
    stopped: false,
  };
  session = current;
  if (
    before &&
    before.of.identity === current.identity &&
    before.of.generation === current.generation &&
    before.of.connection === current.connection &&
    before.of.tenant === current.tenant
  ) {
    current.cursor = before.cursor;
    if (before.behind) queue(true, {});
  }
  stopWatching = watchEngagement();
  addHostListener(document, 'visibilitychange', onVisibility);
  addHostListener(window, 'pagehide', onPageHide);
  addHostListener(window, 'pageshow', onPageShow);
  unsubscribe = [subscribeSessionIdentity(onIdentity), subscribeTenantLease(onLease)];
  void follow(current);
}

/** Where the session a page is leaving had got to, read before stopping forgets it. */
const leaving = (from: Session): Reached => ({
  of: from,
  cursor: from.cursor,
  behind: batch !== undefined || owed > 0 || asksWaiting(),
});

/** Stop, forgetting the cursor and everything the page was told. */
export function stopLiveSync(): void {
  stopGeneration += 1;
  pausedOptions = undefined;
  reached = undefined;
  owed = 0;
  const ending = session;
  session = undefined;
  if (ending) {
    ending.stopped = true;
    ending.controller?.abort('stop' satisfies Cause);
    ending.wake?.();
    ending.wakeVisibility?.();
  }
  clearTimeout(mergeTimer);
  clearTimeout(hiddenTimer);
  mergeTimer = hiddenTimer = undefined;
  batch = undefined;
  removeHostListener(document, 'visibilitychange', onVisibility);
  removeHostListener(window, 'pagehide', onPageHide);
  removeHostListener(window, 'pageshow', onPageShow);
  for (const stop of unsubscribe) stop();
  unsubscribe = [];
  stopWatching?.();
  stopWatching = undefined;
  setLiveActive(false);
  resetLiveState();
  forgetLive();
  forgetOwnWrites();
}

/** Pause live sync while an embedded shell is parked, remembering its options to resume on re-attach. */
export function pauseLiveSync(): void {
  if (!session || session.stopped) return;
  const saved = options;
  const at = leaving(session);
  stopLiveSync();
  pausedOptions = saved;
  reached = at;
}

/** Resume a previously paused live sync session when an embedded shell re-attaches. */
export function resumeLiveSync(): void {
  if (!pausedOptions || session) return;
  const next = pausedOptions;
  pausedOptions = undefined;
  startLiveSync(next);
}

/* ---------- what moves the stream ---------- */

function onVisibility(): void {
  clearTimeout(hiddenTimer);
  hiddenTimer = undefined;
  if (document.hidden) hiddenTimer = setTimeout(() => session?.controller?.abort('hidden' satisfies Cause), HIDDEN_MS);
  else session?.wakeVisibility?.();
}

function onPageHide(): void {
  const current = session;
  if (!current) return;
  current.stopped = true;
  current.controller?.abort('stop' satisfies Cause);
  current.wake?.();
  current.wakeVisibility?.();
}

function onPageShow(event: PageTransitionEvent): void {
  if (!event.persisted || !options || locked()) return;
  if (session && !session.stopped) return;
  startLiveSync(options);
}

/* Another account or tenant is another stream; the page starts it again when it has an App to show. */
function restart(): void {
  const again = options;
  stopLiveSync();
  if (!again || locked()) return;
  const gen = stopGeneration;
  queueMicrotask(() => {
    if (stopGeneration === gen && !locked()) startLiveSync(again);
  });
}
function onIdentity(): void {
  if (session && session.identity !== captureSessionIdentity()) restart();
}

/* A renewed lease is the same tenant on a new revision: the stream the old one opened ends within 30 s, so reconnect now. */
function onLease(): void {
  if (!session) return;
  if (session.tenant !== undefined && tenantOf() !== session.tenant) return restart();
  session.controller?.abort('lease' satisfies Cause);
  session.wake?.();
}

/* ---------- the loop ---------- */

/** Wait `ms`, or until the session is woken by a lease/stop or stopped (never cancelled by tab visibility). */
function pause(current: Session, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      current.wake = undefined;
      resolve();
    };
    const timer = setTimeout(done, ms);
    current.wake = done;
  });
}
/** Wait until woken by a lease change or stop (never cancelled by tab visibility). */
function untilWoken(current: Session): Promise<void> {
  return new Promise((resolve) => {
    current.wake = () => {
      current.wake = undefined;
      resolve();
    };
  });
}
/** Wait until the tab becomes visible again (or the session is woken/stopped). */
function untilVisible(current: Session): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      current.wake = undefined;
      current.wakeVisibility = undefined;
      resolve();
    };
    current.wake = done;
    current.wakeVisibility = done;
  });
}

function open(current: Session, signal: AbortSignal): Promise<Response> {
  if (current.tenant !== undefined)
    return import('./tenantLive.js').then(({ tenantLiveRequest }) => tenantLiveRequest(current.cursor, pageReadsAge(), signal));
  const { url } = scopeApiRequest(
    `/api/live?${current.cursor ? `after=${encodeURIComponent(current.cursor)}` : `${LIVE_AGE.param}=${pageReadsAge()}`}`,
    undefined,
    current.connection,
  );
  const account = captureSessionIdentity();
  return fetchServer(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
    headers:
      account.mode === 'authenticated'
        ? { 'x-mistri-account': account.accountId!, 'x-mistri-tab': liveTabId(), 'x-mistri-document': liveDocumentId }
        : {},
  });
}

async function follow(current: Session): Promise<void> {
  let failures = 0;
  while (!current.stopped) {
    if (document.hidden || locked() || current.tenant === '') {
      if (document.hidden && !locked() && current.tenant !== '') await untilVisible(current);
      else await untilWoken(current);
      continue;
    }
    const controller = new AbortController();
    current.controller = controller;
    let dead: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(dead);
      dead = setTimeout(() => controller.abort('dead' satisfies Cause), DEAD_MS);
    };
    let ended: string | undefined;
    try {
      alive();
      let response: Response;
      const asked = current.cursor === undefined ? pageReadsAge() : undefined;
      try {
        response = await open(current, controller.signal);
      } catch (error) {
        if (current.stopped || controller.signal.aborted) throw error;
        // No lease yet (a tenant picking one) is not a failure: wait for it.
        if (current.tenant !== undefined && !captureTenantLease()) {
          clearTimeout(dead);
          await untilWoken(current);
          continue;
        }
        throw error;
      }
      if (response.status === 204 || response.status === 404) {
        // Off for this page load (204: --no-live, no store; 404: a realm with none); clean up all listeners and state.
        void response.body?.cancel();
        clearTimeout(dead);
        if (session === current) stopLiveSync();
        else {
          current.stopped = true;
          setLiveActive(false);
        }
        return;
      }
      if (response.status === 503) {
        void response.body?.cancel();
        clearTimeout(dead);
        const baseMs = Math.max(1, Number(response.headers.get('retry-after')) || 30) * 1000;
        await pause(current, retryAfterWithJitter(baseMs));
        continue;
      }
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        // Until the session or the lease changes (never woken by tab visibility).
        void response.body?.cancel();
        clearTimeout(dead);
        await untilWoken(current);
        continue;
      }
      if (!response.ok || !response.body) throw new Error(`live-${response.status}`);
      alive();
      const watched = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, out) {
            alive();
            out.enqueue(chunk);
          },
        }),
      );
      await readEvents(watched, ({ event, data }) => {
        if (current.stopped) return;
        if (event === 'hello') {
          failures = 0;
          current.cursor ??= typeof data.cursor === 'string' ? data.cursor : undefined;
          // Too long on its way for the server to have looked far enough back: read once the stream is open.
          if (asked !== undefined && pageReadsAge() - asked > LIVE_AGE.arriveMs) queue(true, {});
          setLiveOff(Array.isArray(data.off) ? data.off.filter((table: unknown): table is string => typeof table === 'string') : []);
          setLivePresence(data.presence === true);
          setLiveActive(true);
        } else if (event === 'presence') {
          if (typeof data.table === 'string' && typeof data.key === 'string' && Array.isArray(data.viewers)) {
            announcePresence({
              table: data.table,
              key: data.key,
              viewers: data.viewers as LivePresenceViewer[],
            });
          }
        } else if (event === 'change' || event === 'reset') {
          if (typeof data.cursor === 'string') current.cursor = data.cursor;
          queue(event === 'reset', data);
        } else if (event === 'end') ended = typeof data.reason === 'string' ? data.reason : 'stopping';
      });
    } catch {
      clearTimeout(dead);
      const cause = controller.signal.reason as Cause | undefined;
      if (current.stopped || cause === 'stop') return;
      // A tab put away, a lease renewed, a silent stream: reconnect without counting it a failure.
      if (cause === 'hidden' || cause === 'lease' || cause === 'dead') {
        continue;
      }
      await pause(current, equalJitter(BACKOFF[Math.min(failures++, BACKOFF.length - 1)]));
      continue;
    }
    clearTimeout(dead);
    if (current.stopped) return;
    // The server's ten minutes are normal: straight back. Anything else waits with jitter, so a server going down is not hit in lockstep.
    if (ended !== 'lifetime') await pause(current, equalJitter(BACKOFF[Math.min(failures++, BACKOFF.length - 1)]));
  }
}

/* ---------- what is told ---------- */

function queue(reset: boolean, data: Record<string, unknown>): void {
  batch ??= emptyBatch();
  if (reset) {
    batch.reset = true;
    batch.events++;
  } else addChange(batch, data as Parameters<typeof addChange>[1]);
  mergeTimer ??= setTimeout(flush, reset ? MERGE_MS + Math.round(Math.random() * RESET_SPREAD_MS) : MERGE_MS);
}

function flush(): void {
  mergeTimer = undefined;
  // A page put away as it was told keeps the change for when it is shown again (leaving).
  if (session?.stopped) return;
  const told = batch;
  batch = undefined;
  if (!told || !session) return;
  /* The reader's own write may be this change: it waits for that write's answer, so the write's refresh and its echo
     agree on which reads are fresh (ownWrites.ts). */
  if (!told.self || !ownWritesOut()) return invalidateLive(told);
  const current = session;
  owed++;
  void ownWritesAnswered().then(() => {
    // Still owed on a page put away meanwhile: it asks everything when it is shown again (leaving).
    if (session !== current || current.stopped) return;
    owed--;
    invalidateLive(told);
  });
}
