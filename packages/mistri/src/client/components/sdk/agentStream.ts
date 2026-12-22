/**
 * Live SSE agent stream hook (`page.useAgentStream(sessionId)`) backed by
 * `GET /api/agent-stream?session=<id>` and `publishAgentEvent` on the server.
 *
 * Uses Mistri's `fetchServer` + `readEvents` so mount prefixes, cookies,
 * tenant leases, and embed bearer headers travel identically to `/api/live`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { readEvents } from '../assistantStream.js';
import { say } from '../../copy/components/components/sdk/agentStream.js';

export type AgentStreamStatus = 'idle' | 'connecting' | 'streaming' | 'done' | 'error';
export type AgentStreamConnectionStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error';
export type AgentStreamTurnStatus = 'idle' | 'streaming' | 'paused' | 'done' | 'error';

export interface AgentStreamEvent {
  readonly seq: number;
  readonly sessionId: string;
  readonly timestamp: number;
  readonly event: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface AgentStreamToolCall {
  readonly id: string;
  readonly name: string;
  readonly label?: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly input?: Readonly<Record<string, unknown>>;
  readonly output?: string;
}

export interface AgentStreamApproval {
  readonly id: string;
  readonly tool: string;
  readonly risk?: 'low' | 'medium' | 'high';
  readonly summary: string;
  readonly input?: Readonly<Record<string, unknown>>;
}

export interface AgentStreamDiff {
  readonly path: string;
  readonly patch: string;
  readonly oldText?: string;
  readonly newText?: string;
}

export interface AgentStreamPlanStep {
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
  readonly priority?: 'low' | 'medium' | 'high';
}

export interface UseAgentStreamOptions {
  /** Set `false` to pause subscribing without clearing accumulated state. Default `true`. */
  readonly enabled?: boolean;
  /** Reconnect automatically from the last received sequence number on lifetime rollover or transient drop. Default `true`. */
  readonly reconnect?: boolean;
  /** Maximum raw `AgentStreamEvent` envelopes retained in `events` (ring buffer). Accumulated `text`, `reasoning`, `toolCalls`, `pendingApprovals`, `diffs`, and `plan` are never dropped. Default `500`. */
  readonly maxEvents?: number;
  /** Optional callback fired for every arriving `AgentStreamEvent`. */
  readonly onEvent?: (event: AgentStreamEvent) => void;
}

export interface AgentStreamState {
  readonly status: AgentStreamStatus;
  /** SSE transport lifecycle (`'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error'`). */
  readonly connectionStatus: AgentStreamConnectionStatus;
  /** Agent turn execution lifecycle (`'idle' | 'streaming' | 'paused' | 'done' | 'error'`). */
  readonly turnStatus: AgentStreamTurnStatus;
  readonly events: readonly AgentStreamEvent[];
  readonly text: string;
  readonly reasoning: string;
  readonly toolCalls: readonly AgentStreamToolCall[];
  readonly pendingApprovals: readonly AgentStreamApproval[];
  readonly diffs: readonly AgentStreamDiff[];
  readonly plan: readonly AgentStreamPlanStep[];
  readonly mode: string | null;
  readonly error: string | null;
  readonly clear: () => void;
}

interface InternalState {
  status: AgentStreamStatus;
  connectionStatus: AgentStreamConnectionStatus;
  turnStatus: AgentStreamTurnStatus;
  events: AgentStreamEvent[];
  text: string;
  reasoning: string;
  toolCalls: AgentStreamToolCall[];
  pendingApprovals: AgentStreamApproval[];
  diffs: AgentStreamDiff[];
  plan: AgentStreamPlanStep[];
  mode: string | null;
  error: string | null;
}

const EMPTY_STATE: InternalState = {
  status: 'idle',
  connectionStatus: 'idle',
  turnStatus: 'idle',
  events: [],
  text: '',
  reasoning: '',
  toolCalls: [],
  pendingApprovals: [],
  diffs: [],
  plan: [],
  mode: null,
  error: null,
};

const DEFAULT_MAX_EVENTS = 500;
const RECONNECT_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000];

function synthesizeUnifiedPatch(path: string, oldText: string | undefined, newText: string | undefined): string {
  const before = oldText !== undefined ? oldText.split('\n') : [];
  const after = newText !== undefined ? newText.split('\n') : [];
  const fileLabel = path || 'file';
  const lines = [
    `--- ${oldText !== undefined ? `a/${fileLabel}` : '/dev/null'}`,
    `+++ ${newText !== undefined ? `b/${fileLabel}` : '/dev/null'}`,
    `@@ -${before.length > 0 ? 1 : 0},${before.length} +${after.length > 0 ? 1 : 0},${after.length} @@`,
    ...before.map((line) => `-${line}`),
    ...after.map((line) => `+${line}`),
  ];
  return lines.join('\n');
}

function serializeToolOutput(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

function reduceEnvelopes(prev: InternalState, batch: readonly AgentStreamEvent[], maxEvents: number): InternalState {
  if (batch.length === 0) return prev;
  const limit = Number.isFinite(maxEvents) && maxEvents > 0 ? Math.floor(maxEvents) : DEFAULT_MAX_EVENTS;
  const combinedLen = prev.events.length + batch.length;
  const nextEvents =
    combinedLen <= limit
      ? [...prev.events, ...batch]
      : batch.length >= limit
        ? batch.slice(batch.length - limit)
        : [...prev.events.slice(combinedLen - limit), ...batch];

  let { text, reasoning, status, connectionStatus, turnStatus, mode, error } = prev;
  let toolCalls = prev.toolCalls;
  let pendingApprovals = prev.pendingApprovals;
  let diffs = prev.diffs;
  let plan = prev.plan;
  const textPieces: string[] = [];
  const reasoningPieces: string[] = [];

  for (const envelope of batch) {
    const { event, data } = envelope;
    if (event === 'turn.start' || event === 'turn_start') {
      status = 'streaming';
      turnStatus = 'streaming';
      error = null;
      continue;
    }

    if (event !== 'done' && event !== 'error' && event !== 'permission_resolved') {
      if (status === 'connecting' || status === 'idle' || status === 'done') status = 'streaming';
      if (turnStatus === 'idle' || turnStatus === 'done') turnStatus = 'streaming';
    }

    if (event === 'text') {
      const piece = typeof data.delta === 'string' ? data.delta : typeof data.text === 'string' ? data.text : '';
      if (piece) textPieces.push(piece);
    } else if (event === 'reasoning') {
      const piece = typeof data.delta === 'string' ? data.delta : typeof data.text === 'string' ? data.text : '';
      if (piece) reasoningPieces.push(piece);
    } else if (event === 'tool_call' || event === 'running') {
      const id = typeof data.id === 'string' ? data.id : typeof data.callId === 'string' ? data.callId : `call-${envelope.seq}`;
      const name = typeof data.name === 'string' ? data.name : typeof data.tool === 'string' ? data.tool : id;
      const label = typeof data.label === 'string' ? data.label : typeof data.title === 'string' ? data.title : undefined;
      const input =
        data.input && typeof data.input === 'object' && !Array.isArray(data.input)
          ? (data.input as Readonly<Record<string, unknown>>)
          : undefined;
      const existing = toolCalls.findIndex((item) => item.id === id);
      const updated: AgentStreamToolCall = {
        id,
        name,
        ...(label ? { label } : {}),
        status: 'running',
        ...(input ? { input } : {}),
      };
      toolCalls =
        existing >= 0 ? toolCalls.map((item, idx) => (idx === existing ? { ...item, ...updated } : item)) : [...toolCalls, updated];
    } else if (event === 'tool_call_update' || event === 'step') {
      const id = typeof data.id === 'string' ? data.id : typeof data.callId === 'string' ? data.callId : undefined;
      const existing = id ? toolCalls.findIndex((item) => item.id === id) : -1;
      const prior = existing >= 0 ? toolCalls[existing] : undefined;
      const name =
        typeof data.name === 'string'
          ? data.name
          : typeof data.tool === 'string'
            ? data.tool
            : (prior?.name ?? id ?? `step-${envelope.seq}`);
      const failed = data.failed === true || data.status === 'failed' || data.status === 'error';
      const done = failed || data.status === 'completed' || data.status === 'done' || event === 'step';
      const output = serializeToolOutput(data.output);
      const label = typeof data.label === 'string' ? data.label : typeof data.title === 'string' ? data.title : prior?.label;
      const nextItem: AgentStreamToolCall = {
        ...(prior ?? {}),
        id: id ?? `step-${envelope.seq}`,
        name,
        ...(label ? { label } : {}),
        status: failed ? 'failed' : done ? 'completed' : 'running',
        ...(output !== undefined ? { output } : {}),
      };
      toolCalls =
        existing >= 0 ? toolCalls.map((item, idx) => (idx === existing ? { ...item, ...nextItem } : item)) : [...toolCalls, nextItem];
    } else if (event === 'permission_request') {
      const nested =
        data.request && typeof data.request === 'object' && !Array.isArray(data.request)
          ? (data.request as Readonly<Record<string, unknown>>)
          : undefined;
      const id = typeof data.id === 'string' ? data.id : typeof nested?.id === 'string' ? nested.id : `perm-${envelope.seq}`;
      const tool =
        typeof data.tool === 'string'
          ? data.tool
          : typeof data.name === 'string'
            ? data.name
            : typeof nested?.toolName === 'string'
              ? nested.toolName
              : typeof nested?.tool === 'string'
                ? nested.tool
                : typeof nested?.name === 'string'
                  ? nested.name
                  : id;
      const summary =
        typeof data.summary === 'string'
          ? data.summary
          : typeof nested?.summary === 'string'
            ? nested.summary
            : typeof nested?.title === 'string'
              ? nested.title
              : tool;
      const rawRisk = data.risk ?? nested?.risk;
      const risk =
        rawRisk === 'low' || rawRisk === 'medium' || rawRisk === 'high'
          ? rawRisk
          : nested?.destructive === true
            ? 'high'
            : nested?.readOnly === true
              ? 'low'
              : undefined;
      const rawInput = data.input ?? nested?.input;
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Readonly<Record<string, unknown>>) : undefined;
      if (!pendingApprovals.some((item) => item.id === id)) {
        pendingApprovals = [...pendingApprovals, { id, tool, summary, ...(risk ? { risk } : {}), ...(input ? { input } : {}) }];
      }
      turnStatus = 'paused';
    } else if (event === 'permission_resolved') {
      const id = typeof data.id === 'string' ? data.id : typeof data.requestId === 'string' ? data.requestId : undefined;
      if (id) pendingApprovals = pendingApprovals.filter((item) => item.id !== id);
      if (pendingApprovals.length === 0 && turnStatus === 'paused') turnStatus = 'streaming';
    } else if (event === 'diff') {
      const path = typeof data.path === 'string' ? data.path : '';
      const oldText = typeof data.oldText === 'string' ? data.oldText : undefined;
      const newText = typeof data.newText === 'string' ? data.newText : undefined;
      const explicitPatch = typeof data.patch === 'string' ? data.patch : typeof data.diff === 'string' ? data.diff : '';
      const patch = explicitPatch || (oldText !== undefined || newText !== undefined ? synthesizeUnifiedPatch(path, oldText, newText) : '');
      if (path || patch) {
        diffs = [
          ...diffs,
          {
            path,
            patch,
            ...(oldText !== undefined ? { oldText } : {}),
            ...(newText !== undefined ? { newText } : {}),
          },
        ];
      }
    } else if (event === 'plan') {
      const rawEntries = Array.isArray(data.entries) ? data.entries : Array.isArray(data.steps) ? data.steps : [];
      const parsed: AgentStreamPlanStep[] = [];
      for (const raw of rawEntries) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const entry = raw as Record<string, unknown>;
        const content = typeof entry.content === 'string' ? entry.content : typeof entry.title === 'string' ? entry.title : '';
        if (!content) continue;
        const st =
          entry.status === 'pending' || entry.status === 'in_progress' || entry.status === 'completed'
            ? entry.status
            : entry.status === 'done'
              ? 'completed'
              : entry.status === 'active' || entry.status === 'running'
                ? 'in_progress'
                : 'pending';
        const prio = entry.priority === 'low' || entry.priority === 'medium' || entry.priority === 'high' ? entry.priority : undefined;
        parsed.push({ content, status: st, ...(prio ? { priority: prio } : {}) });
      }
      plan = parsed;
    } else if (event === 'mode_changed') {
      if (typeof data.mode === 'string' && data.mode.trim()) {
        mode = data.mode.trim();
      }
    } else if (event === 'done') {
      status = 'done';
      turnStatus = 'done';
    } else if (event === 'error') {
      status = 'error';
      turnStatus = 'error';
      error = typeof data.message === 'string' ? data.message : typeof data.error === 'string' ? data.error : error;
    }
  }

  if (textPieces.length > 0) text = text + textPieces.join('');
  if (reasoningPieces.length > 0) reasoning = reasoning + reasoningPieces.join('');

  return {
    status,
    connectionStatus,
    turnStatus,
    events: nextEvents,
    text,
    reasoning,
    toolCalls,
    pendingApprovals,
    diffs,
    plan,
    mode,
    error,
  };
}

function scheduleBatchFlush(flush: () => void): () => void {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const id = globalThis.requestAnimationFrame(() => flush());
    return () => globalThis.cancelAnimationFrame?.(id);
  }
  const timer = setTimeout(flush, 0);
  return () => clearTimeout(timer);
}

/**
 * Subscribe a free-form page to live `AgentEvent` updates published for `sessionId`
 * via `publishAgentEvent` / `createAgentStreamBridge`.
 */
export function useAgentStream(sessionId: string | null | undefined, options?: UseAgentStreamOptions): AgentStreamState {
  const enabled = options?.enabled !== false;
  const shouldReconnect = options?.reconnect !== false;
  const maxEvents = options?.maxEvents ?? DEFAULT_MAX_EVENTS;
  const maxEventsRef = useRef(maxEvents);
  maxEventsRef.current = maxEvents;
  const onEventRef = useRef(options?.onEvent);
  onEventRef.current = options?.onEvent;
  const [state, setState] = useState<InternalState>(EMPTY_STATE);
  /* The session the state, the cursor and the events not yet drawn are of: a connection taken up again (`enabled`, a
     page shown again) goes on from them, and only another session starts over. */
  const heldRef = useRef('');
  const lastSeqRef = useRef(0);
  const pendingRef = useRef<AgentStreamEvent[]>([]);

  const clear = useCallback(() => {
    // The cursor stays: the next connection asks for what follows it, never for what was cleared.
    pendingRef.current = [];
    setState((prev) => ({
      ...EMPTY_STATE,
      connectionStatus: prev.connectionStatus === 'open' || prev.connectionStatus === 'reconnecting' ? prev.connectionStatus : 'idle',
    }));
  }, []);

  useEffect(() => {
    const trimmed = sessionId?.trim() ?? '';
    if (heldRef.current !== trimmed) {
      heldRef.current = trimmed;
      lastSeqRef.current = 0;
      pendingRef.current = [];
      setState(EMPTY_STATE);
    }
    if (!trimmed || !enabled) {
      setState((prev) => ({ ...prev, status: prev.status === 'connecting' ? 'idle' : prev.status, connectionStatus: 'idle' }));
      return;
    }

    const controller = new AbortController();
    setState((prev) => ({
      ...prev,
      status: prev.status === 'idle' || prev.status === 'error' ? 'connecting' : prev.status,
      connectionStatus: 'connecting',
      error: null,
    }));

    let active = true;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelFlush: (() => void) | undefined;

    const flushPending = () => {
      if (cancelFlush) {
        cancelFlush();
        cancelFlush = undefined;
      }
      // A connection that has closed leaves the events to the one after it.
      if (!active || controller.signal.aborted || pendingRef.current.length === 0) return;
      const batch = pendingRef.current;
      pendingRef.current = [];
      setState((prev) => reduceEnvelopes(prev, batch, maxEventsRef.current));
    };

    const enqueueEnvelope = (envelope: AgentStreamEvent) => {
      pendingRef.current.push(envelope);
      if (envelope.event === 'done' || envelope.event === 'error') {
        flushPending();
      } else if (!cancelFlush) {
        cancelFlush = scheduleBatchFlush(flushPending);
      }
    };

    const scheduleReconnect = (delayMs: number) => {
      if (!active || controller.signal.aborted || !shouldReconnect) return;
      setState((prev) => (prev.connectionStatus === 'reconnecting' ? prev : { ...prev, connectionStatus: 'reconnecting' }));
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (active && !controller.signal.aborted) void connect();
      }, delayMs);
    };

    const connect = async () => {
      let sawDone = false;
      let sawLifetimeEnd = false;
      try {
        const since = lastSeqRef.current;
        const query = since > 0 ? `?session=${encodeURIComponent(trimmed)}&since=${since}` : `?session=${encodeURIComponent(trimmed)}`;
        const response = await fetchServer(`/api/agent-stream${query}`, {
          method: 'GET',
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!active || controller.signal.aborted) return;
        if (!response.ok || !response.body) {
          const retryable = response.status >= 500 || response.status === 429;
          if (retryable && shouldReconnect && attempt < RECONNECT_BACKOFF_MS.length) {
            const delay = RECONNECT_BACKOFF_MS[attempt]!;
            attempt += 1;
            scheduleReconnect(delay);
            return;
          }
          setState((prev) => ({
            ...prev,
            status: 'error',
            connectionStatus: 'error',
            error: say('streamErrorStatus', { status: String(response.status) }),
          }));
          return;
        }
        attempt = 0;
        setState((prev) => ({
          ...prev,
          status: prev.status === 'connecting' ? 'idle' : prev.status,
          connectionStatus: 'open',
        }));
        await readEvents(response.body, (incoming) => {
          if (!active || controller.signal.aborted) return;
          if (incoming.event === 'end') {
            if (incoming.data.reason === 'lifetime') sawLifetimeEnd = true;
            return;
          }
          if (incoming.event !== 'agent') return;
          const payload = incoming.data;
          const seq = typeof payload.seq === 'number' ? payload.seq : (incoming.id ?? lastSeqRef.current + 1);
          if (seq <= lastSeqRef.current) return;
          lastSeqRef.current = seq;
          const eventName = typeof payload.event === 'string' ? payload.event : 'text';
          if (eventName === 'done') sawDone = true;
          const envelope: AgentStreamEvent = {
            seq,
            sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : trimmed,
            timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : Date.now(),
            event: eventName,
            data:
              payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
                ? (payload.data as Readonly<Record<string, unknown>>)
                : {},
          };
          enqueueEnvelope(envelope);
          onEventRef.current?.(envelope);
        });
        flushPending();
        if (!active || controller.signal.aborted) return;
        if (sawDone) {
          setState((prev) => ({ ...prev, connectionStatus: 'closed' }));
          return;
        }
        if (sawLifetimeEnd && shouldReconnect) {
          scheduleReconnect(0);
        } else {
          setState((prev) => ({ ...prev, connectionStatus: 'closed' }));
        }
      } catch (err) {
        flushPending();
        if (!active || controller.signal.aborted) return;
        if (shouldReconnect && attempt < RECONNECT_BACKOFF_MS.length) {
          const delay = RECONNECT_BACKOFF_MS[attempt]!;
          attempt += 1;
          scheduleReconnect(delay);
          return;
        }
        setState((prev) => ({
          ...prev,
          status: 'error',
          connectionStatus: 'error',
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    };

    void connect();
    return () => {
      // Read and not yet drawn: drawn now, since the next connection asks for what follows it.
      flushPending();
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      controller.abort();
    };
  }, [sessionId, enabled, shouldReconnect]);

  return {
    ...state,
    clear,
  };
}

export interface UseAgentStreamsOptions {
  /** Set `false` to pause subscribing without clearing accumulated state. Default `true`. */
  readonly enabled?: boolean;
  /** Reconnect automatically using per-session sequence cursors on lifetime rollover or transient drop. Default `true`. */
  readonly reconnect?: boolean;
  /** Maximum raw `AgentStreamEvent` envelopes retained per session in `events` (ring buffer). Default `500`. */
  readonly maxEvents?: number;
  /** Optional callback fired for every arriving `AgentStreamEvent` across all subscribed sessions. */
  readonly onEvent?: (event: AgentStreamEvent) => void;
}

export interface AgentStreamsState {
  /** Overall transport status across the multiplexed SSE connection. */
  readonly status: AgentStreamStatus;
  /** Multiplexed SSE transport lifecycle. */
  readonly connectionStatus: AgentStreamConnectionStatus;
  /** Per-session accumulated stream state keyed by `sessionId`. */
  readonly streams: Readonly<Record<string, AgentStreamState>>;
  /** Transport-level error (e.g. 401/503/network failure), if any. */
  readonly error: string | null;
  /** Clear accumulated state for one `sessionId`, or for all subscribed sessions when omitted. */
  readonly clear: (sessionId?: string) => void;
}

function normalizeSessionIds(ids: readonly (string | null | undefined)[] | null | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Subscribe a free-form page to multiple live agent sessions over a single
 * multiplexed SSE connection (`GET /api/agent-stream?sessions=<id1>,<id2>,...`)
 * with per-session cursor replay on reconnect or membership changes.
 */
export function useAgentStreams(
  sessionIds: readonly (string | null | undefined)[] | null | undefined,
  options?: UseAgentStreamsOptions,
): AgentStreamsState {
  const enabled = options?.enabled !== false;
  const shouldReconnect = options?.reconnect !== false;
  const maxEvents = options?.maxEvents ?? DEFAULT_MAX_EVENTS;
  const maxEventsRef = useRef(maxEvents);
  maxEventsRef.current = maxEvents;
  const onEventRef = useRef(options?.onEvent);
  onEventRef.current = options?.onEvent;

  const normalized = normalizeSessionIds(sessionIds);
  const sessionsKey = normalized.join('\0');

  const [status, setStatus] = useState<AgentStreamStatus>('idle');
  const [connectionStatus, setConnectionStatus] = useState<AgentStreamConnectionStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [bySession, setBySession] = useState<Record<string, InternalState>>({});
  const lastSeqBySessionRef = useRef<Map<string, number>>(new Map());
  const pendingRef = useRef<Map<string, AgentStreamEvent[]>>(new Map());

  const clear = useCallback((targetId?: string) => {
    // The cursors stay: the next connection asks for what follows them, never for what was cleared.
    if (targetId) {
      pendingRef.current.delete(targetId);
      setBySession((prev) => {
        if (!Object.hasOwn(prev, targetId)) return prev;
        const cur = prev[targetId]!;
        return {
          ...prev,
          [targetId]: {
            ...EMPTY_STATE,
            connectionStatus: cur.connectionStatus === 'open' || cur.connectionStatus === 'reconnecting' ? cur.connectionStatus : 'idle',
          },
        };
      });
      return;
    }
    pendingRef.current.clear();
    setBySession((prev) => {
      const next: Record<string, InternalState> = {};
      for (const [id, cur] of Object.entries(prev)) {
        next[id] = {
          ...EMPTY_STATE,
          connectionStatus: cur.connectionStatus === 'open' || cur.connectionStatus === 'reconnecting' ? cur.connectionStatus : 'idle',
        };
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const activeIds = sessionsKey ? sessionsKey.split('\0') : [];
    const activeSet = new Set(activeIds);

    for (const id of [...lastSeqBySessionRef.current.keys()]) {
      if (!activeSet.has(id)) lastSeqBySessionRef.current.delete(id);
    }

    if (activeIds.length === 0 || !enabled) {
      setStatus('idle');
      setConnectionStatus('idle');
      setError(null);
      if (activeIds.length === 0) setBySession({});
      return;
    }

    setBySession((prev) => {
      const next: Record<string, InternalState> = {};
      for (const id of activeIds) {
        next[id] = Object.hasOwn(prev, id) ? prev[id]! : { ...EMPTY_STATE, status: 'connecting', connectionStatus: 'connecting' };
      }
      return next;
    });
    setStatus('connecting');
    setConnectionStatus('connecting');
    setError(null);

    const controller = new AbortController();
    let active = true;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelFlush: (() => void) | undefined;

    const flushPending = () => {
      if (cancelFlush) {
        cancelFlush();
        cancelFlush = undefined;
      }
      // A connection that has closed leaves the events to the one after it.
      if (!active || controller.signal.aborted || pendingRef.current.size === 0) return;
      const batches = pendingRef.current;
      pendingRef.current = new Map();
      const limit = maxEventsRef.current;
      setBySession((prev) => {
        const next: Record<string, InternalState> = { ...prev };
        for (const [id, batch] of batches) {
          const current = next[id] ?? EMPTY_STATE;
          next[id] = reduceEnvelopes(current, batch, limit);
        }
        return next;
      });
    };

    const enqueueEnvelope = (targetSession: string, envelope: AgentStreamEvent) => {
      const list = pendingRef.current.get(targetSession);
      if (list) list.push(envelope);
      else pendingRef.current.set(targetSession, [envelope]);
      if (envelope.event === 'done' || envelope.event === 'error') {
        flushPending();
      } else if (!cancelFlush) {
        cancelFlush = scheduleBatchFlush(flushPending);
      }
    };

    const scheduleReconnect = (delayMs: number) => {
      if (!active || controller.signal.aborted || !shouldReconnect) return;
      setConnectionStatus('reconnecting');
      setBySession((prev) => {
        const next: Record<string, InternalState> = {};
        for (const [id, cur] of Object.entries(prev)) {
          next[id] = { ...cur, connectionStatus: 'reconnecting' };
        }
        return next;
      });
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (active && !controller.signal.aborted) void connect();
      }, delayMs);
    };

    const connect = async () => {
      let sawLifetimeEnd = false;
      try {
        const sinceParts: string[] = [];
        for (const id of activeIds) {
          const seq = lastSeqBySessionRef.current.get(id) ?? 0;
          if (seq > 0) sinceParts.push(`${id}:${seq}`);
        }
        const sessionsParam = `sessions=${activeIds.map(encodeURIComponent).join(',')}`;
        const sinceParam = sinceParts.length > 0 ? `&since=${sinceParts.map(encodeURIComponent).join(',')}` : '';
        const response = await fetchServer(`/api/agent-stream?${sessionsParam}${sinceParam}`, {
          method: 'GET',
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!active || controller.signal.aborted) return;
        if (!response.ok || !response.body) {
          const retryable = response.status >= 500 || response.status === 429;
          if (retryable && shouldReconnect && attempt < RECONNECT_BACKOFF_MS.length) {
            const delay = RECONNECT_BACKOFF_MS[attempt]!;
            attempt += 1;
            scheduleReconnect(delay);
            return;
          }
          const msg = say('streamErrorStatus', { status: String(response.status) });
          setStatus('error');
          setConnectionStatus('error');
          setError(msg);
          setBySession((prev) => {
            const next: Record<string, InternalState> = {};
            for (const id of activeIds) {
              const cur = prev[id] ?? EMPTY_STATE;
              next[id] =
                cur.status === 'done'
                  ? { ...cur, connectionStatus: 'error' }
                  : { ...cur, status: 'error', connectionStatus: 'error', error: msg };
            }
            return next;
          });
          return;
        }
        attempt = 0;
        setStatus('idle');
        setConnectionStatus('open');
        setError(null);
        setBySession((prev) => {
          let changed = false;
          const next: Record<string, InternalState> = { ...prev };
          for (const id of activeIds) {
            const cur = next[id] ?? EMPTY_STATE;
            if (cur.status === 'connecting' || cur.connectionStatus !== 'open') {
              next[id] = {
                ...cur,
                status: cur.status === 'connecting' ? 'idle' : cur.status,
                connectionStatus: 'open',
              };
              changed = true;
            }
          }
          return changed ? next : prev;
        });

        await readEvents(response.body, (incoming) => {
          if (!active || controller.signal.aborted) return;
          if (incoming.event === 'end') {
            if (incoming.data.reason === 'lifetime') sawLifetimeEnd = true;
            return;
          }
          if (incoming.event !== 'agent') return;
          const payload = incoming.data;
          const targetSession = typeof payload.sessionId === 'string' ? payload.sessionId : activeIds[0]!;
          if (!activeSet.has(targetSession)) return;
          const prevSeq = lastSeqBySessionRef.current.get(targetSession) ?? 0;
          const seq = typeof payload.seq === 'number' ? payload.seq : prevSeq + 1;
          if (seq <= prevSeq) return;
          lastSeqBySessionRef.current.set(targetSession, seq);
          const eventName = typeof payload.event === 'string' ? payload.event : 'text';
          const envelope: AgentStreamEvent = {
            seq,
            sessionId: targetSession,
            timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : Date.now(),
            event: eventName,
            data:
              payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
                ? (payload.data as Readonly<Record<string, unknown>>)
                : {},
          };
          enqueueEnvelope(targetSession, envelope);
          onEventRef.current?.(envelope);
        });
        flushPending();
        if (!active || controller.signal.aborted) return;
        if (sawLifetimeEnd && shouldReconnect) {
          scheduleReconnect(0);
        } else {
          setConnectionStatus('closed');
        }
      } catch (err) {
        flushPending();
        if (!active || controller.signal.aborted) return;
        if (shouldReconnect && attempt < RECONNECT_BACKOFF_MS.length) {
          const delay = RECONNECT_BACKOFF_MS[attempt]!;
          attempt += 1;
          scheduleReconnect(delay);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        setStatus('error');
        setConnectionStatus('error');
        setError(msg);
      }
    };

    void connect();
    return () => {
      /* The next connection asks for what follows the last event read, so one read and not yet drawn is drawn now: the
         server will not send it again. */
      flushPending();
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      controller.abort();
    };
  }, [sessionsKey, enabled, shouldReconnect]);

  const streams: Record<string, AgentStreamState> = {};
  for (const id of normalized) {
    const internal = bySession[id] ?? EMPTY_STATE;
    streams[id] = {
      ...internal,
      clear: () => clear(id),
    };
  }

  return {
    status,
    connectionStatus,
    streams,
    error,
    clear,
  };
}
