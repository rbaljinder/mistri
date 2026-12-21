/** Shared collaborative Y.Doc session hook for host suites spanning rich text, grids, toolbars, and slides. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { openDraft, type DraftExchange, type DraftSession, type DraftSessionHandle, type DraftState } from './richTextSession.js';

export interface UseDraftSessionOptions {
  /** Draft synchronization endpoint. Changing the endpoint closes the previous session and opens a fresh one. */
  endpoint: string;
  /** Optional custom transport (defaults to same-origin POST fetch). */
  exchange?: DraftExchange;
  /** Optional host-controlled read-only flag. Also flips to `true` automatically when the server revokes write access. */
  readOnly?: boolean;
  /** Y.XmlFragment name initialized on the Y.Doc (defaults to `'body'`). */
  field?: string;
}

const defaultExchange: DraftExchange = (endpoint, body, signal) =>
  fetch(endpoint, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal,
  });

/**
 * Open and share a single Yjs collaborative draft session (`{ doc, awareness, flush, readOnly, state, close }`)
 * across multiple editor surfaces (rich text, spreadsheet formula state, slide decks, toolbars, and history).
 */
export function useDraftSession(options: UseDraftSessionOptions): DraftSessionHandle {
  const { endpoint, exchange, readOnly = false, field = 'body' } = options;
  const exchangeRef = useRef(exchange);
  exchangeRef.current = exchange;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const key = `${endpoint}\0${field}`;
  const pair = useMemo(() => {
    const doc = new Y.Doc();
    doc.getXmlFragment(field);
    const awareness = new Awareness(doc);
    return { doc, awareness, active: false };
  }, [key]);

  const [state, setState] = useState<DraftState>({ status: 'connecting', peers: [], readOnly });
  const sessionRef = useRef<DraftSession | null>(null);

  useEffect(() => {
    pair.active = true;
    setState({ status: 'connecting', peers: [], readOnly: readOnlyRef.current });
    const session = openDraft(
      endpoint,
      (ep, body, signal) => (exchangeRef.current ?? defaultExchange)(ep, body, signal),
      (next) => setState(next),
      { field, readOnly: readOnlyRef.current, doc: pair.doc, awareness: pair.awareness },
    );
    sessionRef.current = session;
    return () => {
      pair.active = false;
      if (sessionRef.current === session) sessionRef.current = null;
      session.close();
      queueMicrotask(() => {
        if (!pair.active) pair.doc.destroy();
      });
    };
  }, [endpoint, field, pair]);

  const flush = useCallback(async () => {
    if (!sessionRef.current) return;
    await sessionRef.current.flush();
  }, []);

  const close = useCallback(() => {
    sessionRef.current?.close();
  }, []);

  const effectiveReadOnly = readOnly || state.readOnly === true || state.status === 'denied' || state.status === 'rejected';

  return useMemo<DraftSessionHandle>(
    () => ({
      doc: pair.doc,
      awareness: pair.awareness,
      flush,
      readOnly: effectiveReadOnly,
      state: { ...state, readOnly: effectiveReadOnly },
      close,
    }),
    [pair, flush, effectiveReadOnly, state, close],
  );
}
