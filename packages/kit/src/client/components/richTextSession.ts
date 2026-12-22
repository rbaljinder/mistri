/** A single editor lifetime. The provider exchanges Yjs updates and relative selections.
 * An acknowledgement covers only changes sent at the start of that exchange. */
import type { ComponentProps } from 'react';
import * as Y from 'yjs';
import { addHostListener } from '../shellHost.js';
import { Awareness } from 'y-protocols/awareness';
import type { RichTextEditor } from './RichTextEditor.js';

export type DraftStatus = 'connecting' | 'saving' | 'synced' | 'offline' | 'denied' | 'rejected';
export interface DraftParticipant {
  client: number;
  name: string;
  cursor?: unknown;
}
export interface DraftState {
  status: DraftStatus;
  name?: string;
  peers: DraftParticipant[];
  readOnly?: boolean;
}
export type DraftExchange = (endpoint: string, body: string, signal: AbortSignal) => Promise<Response>;

/** What a session that closed had not sent, and the room it was for: a room that has changed since refuses it. */
export interface DraftUnsent {
  readonly state: Uint8Array;
  readonly scope?: string;
}

export interface DraftSession {
  readonly doc: Y.Doc;
  readonly awareness: Awareness;
  readonly flush: () => Promise<void>;
  readonly readOnly: () => boolean;
  /** The document, while it holds changes the server has not acknowledged: what `resume` takes up again. */
  readonly unsent: () => DraftUnsent | undefined;
  readonly close: () => void;
}

export interface DraftSessionHandle {
  readonly doc: Y.Doc;
  readonly awareness: Awareness;
  readonly flush: () => Promise<void>;
  readonly readOnly: boolean;
  readonly state: DraftState;
  readonly close: () => void;
}

type EditorPassthroughProps = Pick<
  ComponentProps<typeof RichTextEditor>,
  | 'mentions'
  | 'pictures'
  | 'onProblem'
  | 'onKey'
  | 'onPopupChange'
  | 'review'
  | 'onAnchorComment'
  | 'bubbleMenu'
  | 'slashCommands'
  | 'showWordCount'
  | 'allowExport'
  | 'onExportMarkdown'
>;

export interface CollaborativeRichTextProps extends EditorPassthroughProps {
  endpoint?: string;
  /** Optional host-owned collaborative session from `useDraftSession`. When provided, this component shares its Y.Doc and never closes it on unmount. */
  session?: DraftSessionHandle;
  /** Optional Y.XmlFragment name bound to the Tiptap Collaboration extension (defaults to `'body'`). */
  field?: string;
  label: string;
  id?: string;
  placeholder?: string;
  describedBy?: string;
  className?: string;
  readOnly?: boolean;
  onValueChange?: (html: string) => void;
  onStatusChange?: (status: DraftStatus) => void;
  exchange?: DraftExchange;
}

function encode(update: Uint8Array) {
  let value = '';
  for (let i = 0; i < update.length; i += 16384) value += String.fromCharCode(...update.subarray(i, i + 16384));
  return btoa(value);
}

const send: DraftExchange = (endpoint, body, signal) =>
  fetch(endpoint, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal,
  });

export function openDraft(
  endpoint: string,
  exchange: DraftExchange = send,
  changed: (state: DraftState) => void = () => {},
  options: {
    field?: string;
    /** Asked each time when it is a function: a page's own lock, which it may lift again. */
    readOnly?: boolean | (() => boolean);
    doc?: Y.Doc;
    awareness?: Awareness;
    /** What an earlier session of the same document left unsent. */
    resume?: DraftUnsent;
  } = {},
): DraftSession {
  const ownsDoc = !options.doc;
  const doc = options.doc ?? new Y.Doc();
  doc.getXmlFragment(options.field ?? 'body');
  if (options.resume) Y.applyUpdate(doc, options.resume.state);
  const awareness = options.awareness ?? new Awareness(doc);
  const pending: Uint8Array[] = [];
  const controller = new AbortController();
  const remote = Symbol('remote');
  let status: DraftStatus = 'connecting';
  let version: string | undefined,
    scope = options.resume?.scope,
    name: string | undefined;
  let peers: DraftParticipant[] = [];
  // The server's word, or a caller's fixed one, stands; a page's lock is asked.
  let isReadOnly = options.readOnly === true;
  const locked = () => isReadOnly || (typeof options.readOnly === 'function' && options.readOnly());
  /* A document that arrives with something in it may hold what the server never had: its first answer says what. */
  let unsure = Y.encodeStateVector(doc).length > 1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let busy = false,
    stopped = false;

  let last: DraftState | undefined;
  function publish(next: DraftStatus) {
    if (last?.status === next && last.name === name && last.peers === peers && last.readOnly === isReadOnly) return;
    status = next;
    last = { status, name, peers, readOnly: isReadOnly };
    changed(last);
  }
  function presence(next: DraftParticipant[]) {
    const incoming = new Map(next.map((p) => (p.client ? [p.client, p] : [0, p])));
    incoming.delete(doc.clientID);
    const added: number[] = [],
      updated: number[] = [];
    for (const [client, peer] of incoming) {
      const prior = awareness.states.get(client);
      if (prior && prior.user.name === peer.name && JSON.stringify(prior.cursor) === JSON.stringify(peer.cursor)) continue;
      if (prior) updated.push(client);
      else added.push(client);
      awareness.states.set(client, { user: { name: peer.name }, cursor: peer.cursor });
    }
    const removed = peers.filter((p) => !incoming.has(p.client)).map((p) => p.client);
    if (!added.length && !updated.length && !removed.length) return;
    for (const client of removed) awareness.states.delete(client);
    peers = [...incoming.values()];
    awareness.emit('change', [{ added, updated, removed }, remote]);
  }
  function schedule(delay: number) {
    if (stopped || busy) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void runSync();
    }, delay);
  }
  const onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (stopped || origin === remote || locked()) return;
    pending.push(update);
    if (status !== 'saving' && status !== 'offline') {
      publish('saving');
      schedule(80);
    }
  };
  const onAwarenessChange = (_change: unknown, origin: unknown) => {
    if (origin !== remote && status === 'synced') schedule(100);
  };
  doc.on('update', onDocUpdate);
  awareness.on('change', onAwarenessChange);
  function stop(next: 'denied' | 'rejected') {
    stopped = true;
    isReadOnly = true;
    presence([]);
    publish(next);
  }
  async function sync() {
    if (stopped || busy) return;
    busy = true;
    clearTimeout(timer);
    // Until the server has named a version there is none to add to: it refuses the change, and the draft with it.
    const count = isReadOnly || !version ? 0 : pending.length;
    try {
      const payload = JSON.stringify({
        client: doc.clientID,
        scope,
        version,
        sv: version ? encode(Y.encodeStateVector(doc)) : undefined,
        cursor: awareness.getLocalState()?.cursor,
        delta: count ? encode(Y.mergeUpdates(pending.slice(0, count))) : undefined,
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
      if (result.readOnly === true || result.access === 'read') isReadOnly = true;
      const incoming = typeof result.diff === 'string' ? result.diff : result.state;
      if (incoming)
        Y.applyUpdate(
          doc,
          Uint8Array.from(atob(incoming), (c) => c.charCodeAt(0)),
          remote,
        );
      if (count) pending.splice(0, count);
      if (unsure && result.state) {
        const held = Y.encodeStateVectorFromUpdate(Uint8Array.from(atob(result.state), (c) => c.charCodeAt(0)));
        pending.push(Y.encodeStateAsUpdate(doc, held));
      }
      unsure = false;
      if (isReadOnly) pending.length = 0;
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
  function runSync(): Promise<void> {
    if (inFlight) return inFlight;
    const promise = sync().finally(() => {
      if (inFlight === promise) inFlight = undefined;
    });
    inFlight = promise;
    return promise;
  }
  async function flush(): Promise<void> {
    while (!stopped) {
      if (inFlight) {
        await inFlight;
        continue;
      }
      if (!pending.length) {
        if (status === 'connecting') {
          await runSync();
          continue;
        }
        return;
      }
      await runSync();
      if (status === 'offline' || status === 'denied' || status === 'rejected') break;
    }
    if (pending.length || status === 'denied' || status === 'rejected' || status === 'offline') {
      throw new Error(`draft_flush_${status}`);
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
  void runSync();
  return {
    doc,
    awareness,
    flush,
    readOnly: () => locked() || status === 'denied' || status === 'rejected',
    unsent: () => (pending.length || unsure ? { state: Y.encodeStateAsUpdate(doc), scope } : undefined),
    close() {
      const wasStopped = stopped;
      stopped = true;
      clearTimeout(timer);
      controller.abort();
      removeOnline();
      removeWarn();
      doc.off('update', onDocUpdate);
      awareness.off('change', onAwarenessChange);
      if (!wasStopped && scope)
        void exchange(endpoint, JSON.stringify({ client: doc.clientID, scope, leave: true }), AbortSignal.timeout(2000)).catch(() => {});
      if (ownsDoc) doc.destroy();
    },
  };
}
