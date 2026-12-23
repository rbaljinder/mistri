/**
 * React hook for streaming live multi-agent DAG execution updates
 * (`dag.node_update`, `dag.checkpoint`, `dag.budget_exceeded`, `dag.complete`)
 * into `<AgentDagView>` and `<PatchReviewBar>`.
 *
 * Pure frame parsing and reduction helpers live in `./dagCore.js` (also exported as
 * `@mistriwork/agent-ui/dag-core` with zero React or CSS dependencies).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createInitialAgentDagState,
  parseAgentDagSseFrames,
  reduceAgentDagStreamState,
  type AgentDagStreamEvent,
  type AgentDagStreamEventType,
  type AgentDagStreamNodeSnapshot,
  type AgentDagStreamState,
} from './dagCore.js';

export {
  createInitialAgentDagState,
  parseAgentDagSseFrames,
  reduceAgentDagStreamState,
  type AgentDagStreamEvent,
  type AgentDagStreamEventType,
  type AgentDagStreamNodeSnapshot,
  type AgentDagStreamState,
};

export interface UseAgentDagStreamOptions {
  /** Optional SSE endpoint URL (connects via `EventSource` when provided). */
  readonly url?: string | null;
  readonly initialNodes?: readonly AgentDagStreamNodeSnapshot[];
  readonly withCredentials?: boolean;
}

export interface UseAgentDagStreamResult {
  readonly state: AgentDagStreamState;
  readonly connected: boolean;
  /** Feed raw SSE text frames directly (for fetch streams, ACP bridges, or tests). */
  readonly pushSseChunk: (chunk: string) => void;
  /** Feed a pre-parsed `AgentDagStreamEvent`. */
  readonly pushEvent: (event: AgentDagStreamEvent) => void;
  readonly reset: () => void;
}

/**
 * React hook maintaining live `<AgentDagView>` state from either an `EventSource` URL
 * or imperatively pushed SSE chunks (`formatAgentDagSseEvent`).
 */
export function useAgentDagStream(options: UseAgentDagStreamOptions = {}): UseAgentDagStreamResult {
  const [state, setState] = useState<AgentDagStreamState>(() => createInitialAgentDagState(options.initialNodes));
  const [connected, setConnected] = useState(false);
  const bufferRef = useRef('');

  const pushEvent = useCallback((event: AgentDagStreamEvent) => {
    setState((prev) => reduceAgentDagStreamState(prev, event));
  }, []);

  const pushSseChunk = useCallback((chunk: string) => {
    // Over the whole of what is held: a chunk may end between the two characters of a line's end.
    bufferRef.current = (bufferRef.current + chunk).replace(/\r\n/g, '\n');
    const lastBreak = bufferRef.current.lastIndexOf('\n\n');
    if (lastBreak === -1) return;
    const complete = bufferRef.current.slice(0, lastBreak + 2);
    bufferRef.current = bufferRef.current.slice(lastBreak + 2);
    const parsed = parseAgentDagSseFrames(complete);
    if (!parsed.length) return;
    setState((prev) => parsed.reduce(reduceAgentDagStreamState, prev));
  }, []);

  const reset = useCallback(() => {
    bufferRef.current = '';
    setState(createInitialAgentDagState(options.initialNodes));
  }, [options.initialNodes]);

  /* Another stream is another run: the one before must not lend it its nodes, its patches or its "completed". */
  const { url: streamUrl, initialNodes } = options;
  const [streamed, setStreamed] = useState(streamUrl);
  if (streamed !== streamUrl) {
    setStreamed(streamUrl);
    setState(createInitialAgentDagState(initialNodes));
  }

  useEffect(() => {
    const url = options.url;
    const EventSourceCtor = globalThis.EventSource;
    if (!url || typeof EventSourceCtor !== 'function') {
      setConnected(false);
      return;
    }
    const source = new EventSourceCtor(url, { withCredentials: options.withCredentials ?? true });
    const onOpen = () => setConnected(true);
    const onError = () => setConnected(false);
    const handleNamed = (eventType: AgentDagStreamEventType) => (ev: MessageEvent<string>) => {
      const frames = parseAgentDagSseFrames(`event: ${eventType}\ndata: ${ev.data}\n\n`);
      if (frames.length) setState((prev) => frames.reduce(reduceAgentDagStreamState, prev));
    };
    const handlers: Array<[AgentDagStreamEventType, EventListener]> = [
      ['dag.node_update', handleNamed('dag.node_update') as EventListener],
      ['dag.checkpoint', handleNamed('dag.checkpoint') as EventListener],
      ['dag.budget_exceeded', handleNamed('dag.budget_exceeded') as EventListener],
      ['dag.complete', handleNamed('dag.complete') as EventListener],
    ];
    source.addEventListener('open', onOpen);
    source.addEventListener('error', onError);
    for (const [name, fn] of handlers) source.addEventListener(name, fn);
    return () => {
      source.removeEventListener('open', onOpen);
      source.removeEventListener('error', onError);
      for (const [name, fn] of handlers) source.removeEventListener(name, fn);
      source.close();
      setConnected(false);
    };
  }, [options.url, options.withCredentials]);

  return { state, connected, pushSseChunk, pushEvent, reset };
}
