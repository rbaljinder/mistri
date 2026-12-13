/** A single editor lifetime. The provider exchanges Yjs updates and relative selections.
 * An acknowledgement covers only changes sent at the start of that exchange. */
import * as Y from 'yjs';
import { addHostListener } from '../shellHost.js';
import { Awareness } from 'y-protocols/awareness';

type DraftStatus = 'connecting' | 'saving' | 'synced' | 'offline' | 'denied' | 'rejected';
interface Participant {
  client: number;
  name: string;
  cursor?: unknown;
}
export interface DraftState {
  status: DraftStatus;
  name?: string;
  peers: Participant[];
}
type Exchange = (endpoint: string, body: string, signal: AbortSignal) => Promise<Response>;
export interface CollaborativeRichTextProps {
  endpoint: string;
  label: string;
  id?: string;
  placeholder?: string;
  describedBy?: string;
  className?: string;
  onValueChange?: (html: string) => void;
  onStatusChange?: (status: DraftStatus) => void;
  exchange?: Exchange;
}

function encode(update: Uint8Array) {
  let value = '';
  for (let i = 0; i < update.length; i += 16384) value += String.fromCharCode(...update.subarray(i, i + 16384));
  return btoa(value);
}

const send: Exchange = (endpoint, body, signal) =>
  fetch(endpoint, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal,
  });

export function openDraft(endpoint: string, exchange: Exchange = send, changed: (state: DraftState) => void) {
  const doc = new Y.Doc();
  doc.getXmlFragment('body');
  const awareness = new Awareness(doc);
  const pending: Uint8Array[] = [];
  const controller = new AbortController();
  const remote = Symbol('remote');
  let status: DraftStatus = 'connecting';
  let version: string | undefined, scope: string | undefined, name: string | undefined;
  let peers: Participant[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false,
    stopped = false;

  let last: DraftState | undefined;
  function publish(next: DraftStatus) {
    if (last?.status === next && last.name === name && last.peers === peers) return;
    status = next;
    last = { status, name, peers };
    changed(last);
  }
  function presence(next: Participant[]) {
    if (JSON.stringify(next) === JSON.stringify(peers)) return;
    const removed = peers.map((p) => p.client);
    for (const id of removed) awareness.states.delete(id);
    peers = next.filter((p) => p.client !== doc.clientID);
    for (const p of peers) awareness.states.set(p.client, { user: { name: p.name }, cursor: p.cursor });
    awareness.emit('change', [{ added: peers.map((p) => p.client), updated: [], removed }, remote]);
  }
  function schedule(delay: number) {
    if (stopped || busy) return;
    clearTimeout(timer);
    timer = setTimeout(sync, delay);
  }
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (stopped || origin === remote) return;
    pending.push(update);
    if (status !== 'saving' && status !== 'offline') {
      publish('saving');
      schedule(80);
    }
  });
  awareness.on('change', (_change: unknown, origin: unknown) => {
    if (origin !== remote && status === 'synced') schedule(100);
  });
  function stop(next: 'denied' | 'rejected') {
    stopped = true;
    presence([]);
    publish(next);
  }
  async function sync() {
    if (stopped || busy) return;
    busy = true;
    const count = pending.length;
    try {
      const payload = JSON.stringify({
        client: doc.clientID,
        scope,
        version,
        cursor: awareness.getLocalState()?.cursor,
        delta: count ? encode(Y.mergeUpdates(pending)) : undefined,
      });
      const response = await exchange(endpoint, payload, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
      if (stopped) return;
      if ([401, 403, 404].includes(response.status)) return stop('denied');
      if (response.status >= 500 || response.status === 429) throw Error();
      if (!response.ok) return stop('rejected');
      const result = await response.json();
      if (stopped) return;
      if (scope && result.scope !== scope) return stop('denied');
      if (!result.scope || !result.version || (!version && !result.state) || !Array.isArray(result.peers)) return stop('rejected');
      if (result.state)
        Y.applyUpdate(
          doc,
          Uint8Array.from(atob(result.state), (c) => c.charCodeAt(0)),
          remote,
        );
      pending.splice(0, count);
      scope = result.scope;
      version = result.version;
      name = result.name;
      presence(result.peers);
      publish(pending.length ? 'saving' : 'synced');
    } catch {
      if (stopped) return;
      presence([]);
      publish('offline');
    } finally {
      busy = false;
      schedule(status === 'offline' ? 2000 : pending.length ? 80 : 850);
    }
  }
  function online() {
    schedule(0);
  }
  function warn(event: BeforeUnloadEvent) {
    if (pending.length) {
      event.preventDefault();
      event.returnValue = true;
    }
  }
  const removeOnline = addHostListener(window, 'online', online);
  const removeWarn = addHostListener(window, 'beforeunload', warn);
  void sync();
  return {
    doc,
    awareness,
    close() {
      clearTimeout(timer);
      controller.abort();
      removeOnline();
      removeWarn();
      if (!stopped && scope)
        void exchange(endpoint, JSON.stringify({ client: doc.clientID, scope, leave: true }), AbortSignal.timeout(2000)).catch(() => {});
      stopped = true;
      doc.destroy();
    },
  };
}
