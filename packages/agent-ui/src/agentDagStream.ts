/**
 * Live SSE frame parser, deterministic state reducer, and React hook for streaming
 * multi-agent DAG execution updates (`dag.node_update`, `dag.checkpoint`,
 * `dag.budget_exceeded`, `dag.complete`) into `<AgentDagView>` and `<PatchReviewBar>`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentDagNode } from './agentDag.js';
import type { AgentSessionStatus } from './orchestrator.js';

export type AgentDagStreamEventType = 'dag.node_update' | 'dag.checkpoint' | 'dag.budget_exceeded' | 'dag.complete';

export interface AgentDagStreamNodeSnapshot extends AgentDagNode {
  readonly mode?: 'readonly' | 'writer';
  readonly patch?: string;
  readonly error?: string;
}

export interface AgentDagStreamEvent {
  readonly type: AgentDagStreamEventType;
  readonly runId: string;
  readonly nodeId?: string;
  readonly timestamp: string;
  readonly nodes: readonly AgentDagStreamNodeSnapshot[];
  readonly totalTokens: number;
  readonly totalCostUsd: number;
}

export interface AgentDagStreamState {
  readonly runId: string | null;
  readonly nodes: readonly AgentDagStreamNodeSnapshot[];
  readonly checkpoints: readonly string[];
  readonly patches: Readonly<Record<string, string>>;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly budgetExceeded: boolean;
  readonly completed: boolean;
  readonly lastEventAt: string | null;
}

export function createInitialAgentDagState(initialNodes: readonly AgentDagStreamNodeSnapshot[] = []): AgentDagStreamState {
  return Object.freeze({
    runId: null,
    nodes: Object.freeze([...initialNodes]),
    checkpoints: Object.freeze([]),
    patches: Object.freeze({}),
    totalTokens: initialNodes.reduce((sum, n) => sum + (n.tokensIn ?? 0) + (n.tokensOut ?? 0), 0),
    totalCostUsd: initialNodes.reduce((sum, n) => sum + (n.costUsd ?? 0), 0),
    budgetExceeded: false,
    completed: false,
    lastEventAt: null,
  });
}

const VALID_TYPES = new Set<AgentDagStreamEventType>(['dag.node_update', 'dag.checkpoint', 'dag.budget_exceeded', 'dag.complete']);

const VALID_STATUSES = new Set<AgentSessionStatus>(['idle', 'running', 'waiting_approval', 'paused', 'completed', 'failed']);

/** Parse one or more `event: dag.*\ndata: {...}\n\n` SSE frames emitted by `formatAgentDagSseEvent`. */
export function parseAgentDagSseFrames(raw: string): readonly AgentDagStreamEvent[] {
  if (!raw) return [];
  const blocks = raw.replace(/\r\n/g, '\n').split('\n\n');
  const events: AgentDagStreamEvent[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as Partial<AgentDagStreamEvent>;
      const type = (parsed.type ?? eventName) as AgentDagStreamEventType;
      if (!VALID_TYPES.has(type) || typeof parsed.runId !== 'string' || !Array.isArray(parsed.nodes)) continue;
      const nodes: AgentDagStreamNodeSnapshot[] = [];
      for (const n of parsed.nodes) {
        if (!n || typeof n.id !== 'string' || typeof n.title !== 'string') continue;
        const status = VALID_STATUSES.has(n.status) ? n.status : 'idle';
        nodes.push(Object.freeze({ ...n, status }));
      }
      events.push(
        Object.freeze({
          type,
          runId: parsed.runId,
          ...(typeof parsed.nodeId === 'string' ? { nodeId: parsed.nodeId } : {}),
          timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date().toISOString(),
          nodes: Object.freeze(nodes),
          totalTokens: typeof parsed.totalTokens === 'number' && Number.isFinite(parsed.totalTokens) ? parsed.totalTokens : 0,
          totalCostUsd: typeof parsed.totalCostUsd === 'number' && Number.isFinite(parsed.totalCostUsd) ? parsed.totalCostUsd : 0,
        }),
      );
    } catch {
      /* ignore malformed or incomplete SSE frame */
    }
  }
  return Object.freeze(events);
}

/** Pure reducer folding a live `AgentDagStreamEvent` into the current DAG snapshot, checkpoints, and collected patches. */
export function reduceAgentDagStreamState(prev: AgentDagStreamState, event: AgentDagStreamEvent): AgentDagStreamState {
  const patches: Record<string, string> = { ...prev.patches };
  for (const node of event.nodes) {
    if (typeof node.patch === 'string' && node.patch.trim().length > 0) {
      patches[node.id] = node.patch;
    }
  }
  const checkpoints =
    event.type === 'dag.checkpoint' && event.nodeId && !prev.checkpoints.includes(event.nodeId)
      ? [...prev.checkpoints, event.nodeId]
      : prev.checkpoints;

  return Object.freeze({
    runId: event.runId,
    nodes: event.nodes,
    checkpoints: Object.freeze([...checkpoints]),
    patches: Object.freeze(patches),
    totalTokens: event.totalTokens,
    totalCostUsd: event.totalCostUsd,
    budgetExceeded: prev.budgetExceeded || event.type === 'dag.budget_exceeded',
    completed: prev.completed || event.type === 'dag.complete',
    lastEventAt: event.timestamp,
  });
}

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
    bufferRef.current += chunk.replace(/\r\n/g, '\n');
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
