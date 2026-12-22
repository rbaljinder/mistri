/**
 * In-process live event hub for streaming `@mistriwork/mistri/agents` turns over SSE.
 *
 * A `defineCommand` `prepare()` hook, background job, or route calls
 * `publishAgentEvent(sessionId, event)` (or passes `createAgentStreamBridge(sessionId).onEvent`
 * directly to `runAgentTurn` / `resumeAgentTurn`). Connected browser tabs subscribed via
 * `GET /api/agent-stream?session=<id>` (`page.useAgentStream(sessionId)`) receive live
 * reasoning, text, tool-call, diff, and permission events with bounded replay on reconnect.
 */
import { randomUUID } from 'node:crypto';
import type { AgentEvent, AgentEventKind } from './agentRunner.js';

const MAX_SESSIONS = 512;
const MAX_BUFFER_PER_SESSION = 256;
const SESSION_IDLE_MS = 10 * 60_000;
const INSTANCE_ID = randomUUID();

export interface AgentStreamEnvelope {
  readonly seq: number;
  readonly sessionId: string;
  readonly timestamp: number;
  readonly event: AgentEventKind;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface AgentStreamPublishOptions {
  /** Optional account/principal ID that owns this session; mismatched subscribers are refused. */
  readonly ownerId?: string;
}

export interface AgentStreamSubscribeOptions {
  /** Replay buffered events whose `seq` is strictly greater than `since`. */
  readonly since?: number;
  /** Optional caller principal ID checked against the session's `ownerId` when set. */
  readonly ownerId?: string;
}

export interface AgentStreamBridge {
  readonly sessionId: string;
  readonly onEvent: (event: AgentEvent) => void;
  readonly close: () => void;
}

/** Optional cross-process Pub/Sub transport for multi-replica live agent stream fanout. */
export interface AgentStreamTransport {
  /** Broadcast a published envelope to peer instances. */
  publish(message: {
    readonly origin: string;
    readonly sessionId: string;
    readonly ownerId?: string;
    readonly envelope: AgentStreamEnvelope;
  }): void | Promise<void>;
  /** Subscribe to envelopes published by peer instances; returns an unsubscribe callback. */
  subscribe(
    onMessage: (message: {
      readonly origin: string;
      readonly sessionId: string;
      readonly ownerId?: string;
      readonly envelope: AgentStreamEnvelope;
    }) => void,
  ): () => void;
}

type StreamListener = (envelope: AgentStreamEnvelope) => void;

interface SessionBucket {
  readonly sessionId: string;
  ownerId?: string;
  seq: number;
  updatedAt: number;
  closed: boolean;
  readonly buffer: AgentStreamEnvelope[];
  readonly listeners: Set<{ fn: StreamListener; ownerId?: string }>;
}

const sessions = new Map<string, SessionBucket>();
let activeTransport: AgentStreamTransport | null = null;
let transportUnsubscribe: (() => void) | null = null;

function pruneIdleSessions(now: number): void {
  for (const [id, bucket] of sessions) {
    if (bucket.listeners.size === 0 && now - bucket.updatedAt > SESSION_IDLE_MS) {
      sessions.delete(id);
    }
  }
  if (sessions.size <= MAX_SESSIONS) return;
  const idle = [...sessions.values()].filter((b) => b.listeners.size === 0).sort((a, b) => a.updatedAt - b.updatedAt);
  for (const bucket of idle) {
    sessions.delete(bucket.sessionId);
    if (sessions.size <= MAX_SESSIONS) break;
  }
}

function getOrCreateBucket(sessionId: string, ownerId?: string): SessionBucket {
  const now = Date.now();
  let bucket = sessions.get(sessionId);
  if (!bucket) {
    pruneIdleSessions(now);
    bucket = {
      sessionId,
      ...(ownerId ? { ownerId } : {}),
      /* From the clock rather than from 0. A session is forgotten when it idles or the server restarts, and a page
         still open asks for, and takes, only what follows the last event it saw: counting from 1 again, everything
         new would come before that. */
      seq: now,
      updatedAt: now,
      closed: false,
      buffer: [],
      listeners: new Set(),
    };
    sessions.set(sessionId, bucket);
  } else {
    bucket.updatedAt = now;
    if (ownerId && !bucket.ownerId) bucket.ownerId = ownerId;
  }
  return bucket;
}

function deliverToLocalBucket(bucket: SessionBucket, envelope: AgentStreamEnvelope): void {
  bucket.buffer.push(envelope);
  if (bucket.buffer.length > MAX_BUFFER_PER_SESSION) {
    bucket.buffer.splice(0, bucket.buffer.length - MAX_BUFFER_PER_SESSION);
  }
  for (const entry of [...bucket.listeners]) {
    if (bucket.ownerId && entry.ownerId && entry.ownerId !== bucket.ownerId) continue;
    try {
      entry.fn(envelope);
    } catch {
      // A single listener failure must never interrupt other subscribers or the agent turn.
    }
  }
}

/**
 * Configure an optional cross-instance Pub/Sub transport (for example over Valkey/Redis)
 * so `publishAgentEvent` fans out to SSE subscribers connected to peer processes.
 * Pass `null` to restore purely in-process delivery.
 */
export function configureAgentStreamTransport(transport: AgentStreamTransport | null): () => void {
  if (transportUnsubscribe) {
    try {
      transportUnsubscribe();
    } catch {
      // Ignore cleanup failures from replaced transports.
    }
    transportUnsubscribe = null;
  }
  activeTransport = transport;
  if (!transport) return () => {};
  const unsub = transport.subscribe((msg) => {
    if (!msg || msg.origin === INSTANCE_ID) return;
    const bucket = getOrCreateBucket(msg.sessionId, msg.ownerId);
    bucket.closed = false;
    bucket.seq = Math.max(bucket.seq, msg.envelope.seq);
    deliverToLocalBucket(bucket, Object.freeze({ ...msg.envelope }));
  });
  transportUnsubscribe = unsub;
  return () => {
    if (activeTransport === transport) {
      activeTransport = null;
      transportUnsubscribe = null;
    }
    unsub();
  };
}

/** Publish one `AgentEvent` to all live subscribers for `sessionId` and record it in the replay ring buffer. */
export function publishAgentEvent(sessionId: string, event: AgentEvent, options?: AgentStreamPublishOptions): AgentStreamEnvelope {
  const bucket = getOrCreateBucket(sessionId, options?.ownerId);
  bucket.closed = false;
  bucket.seq += 1;
  const envelope: AgentStreamEnvelope = Object.freeze({
    seq: bucket.seq,
    sessionId,
    timestamp: Date.now(),
    event: event.event,
    data: Object.freeze({ ...event.data }),
  });
  deliverToLocalBucket(bucket, envelope);
  if (activeTransport) {
    try {
      const result = activeTransport.publish({
        origin: INSTANCE_ID,
        sessionId,
        ...(bucket.ownerId ? { ownerId: bucket.ownerId } : {}),
        envelope,
      });
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {});
      }
    } catch {
      // Transport fanout failures must never interrupt local SSE delivery.
    }
  }
  return envelope;
}

/** Read buffered events for `sessionId`, optionally after `since` sequence number. */
export function readAgentStreamHistory(sessionId: string, since = 0, ownerId?: string): readonly AgentStreamEnvelope[] {
  const bucket = sessions.get(sessionId);
  if (!bucket) return [];
  if (bucket.ownerId && ownerId && bucket.ownerId !== ownerId) return [];
  if (since <= 0) return [...bucket.buffer];
  return bucket.buffer.filter((item) => item.seq > since);
}

/** Subscribe to live (and optionally replayed) events for `sessionId`. Returns an unsubscribe callback. */
export function subscribeAgentStream(sessionId: string, listener: StreamListener, options?: AgentStreamSubscribeOptions): () => void {
  const bucket = getOrCreateBucket(sessionId);
  const callerOwner = options?.ownerId;
  const entry = { fn: listener, ...(callerOwner ? { ownerId: callerOwner } : {}) };
  bucket.listeners.add(entry);
  const since = options?.since ?? 0;
  if (!bucket.ownerId || !callerOwner || bucket.ownerId === callerOwner) {
    for (const item of bucket.buffer) {
      if (item.seq > since) {
        try {
          listener(item);
        } catch {
          // Ignore subscriber error during replay.
        }
      }
    }
  }
  return () => {
    bucket.listeners.delete(entry);
    bucket.updatedAt = Date.now();
  };
}

/** Mark `sessionId` closed and clear its active listener set (buffered history expires naturally). */
export function closeAgentStream(sessionId: string): void {
  const bucket = sessions.get(sessionId);
  if (!bucket) return;
  bucket.closed = true;
  bucket.listeners.clear();
  bucket.updatedAt = Date.now();
}

/** Convenience bridge for `runAgentTurn(..., { onEvent: bridge.onEvent })` / `resumeAgentTurn`. */
export function createAgentStreamBridge(sessionId: string, options?: AgentStreamPublishOptions): AgentStreamBridge {
  return Object.freeze({
    sessionId,
    onEvent: (event: AgentEvent) => {
      publishAgentEvent(sessionId, event, options);
    },
    close: () => {
      closeAgentStream(sessionId);
    },
  });
}
