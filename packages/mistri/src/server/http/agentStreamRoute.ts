/**
 * `GET /api/agent-stream?session=<id>` (or `?sessions=<id1>,<id2>,...`):
 * SSE endpoint streaming live `AgentEvent` envelopes published via
 * `publishAgentEvent` / `createAgentStreamBridge`.
 *
 * Supports both single-session subscriptions and multiplexed multi-session
 * subscriptions over one SSE connection (with per-session `since=<id>:<seq>,...`
 * cursors), using the same session gate as other App routes (signed-in account
 * when the App declares `auth`, including loopback `auth.mode: 'local'`).
 */
import type { ServerResponse } from 'node:http';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { send } from '@mistriwork/engine/server/http/reply.js';
import { forwardedClient } from '@mistriwork/engine/server/http/trust.js';
import { subscribeAgentStream, type AgentStreamEnvelope } from '../agents/agentStream.js';

const AGENT_STREAM_PATH = '/api/agent-stream';

const MAX_AGENT_STREAMS = 512;
const MAX_AGENT_STREAMS_PER_ACCOUNT = 8;
const MAX_SESSIONS_PER_STREAM = 32;
const HEARTBEAT_MS = 25_000;
const LIFETIME_MS = 10 * 60_000;
const MAX_BACKLOG_BYTES = 64 * 1024;
const STALLED_MS = 10_000;
const SESSION_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

interface OpenStream {
  readonly res: ServerResponse;
  readonly account: string;
  readonly writeHeartbeat: () => void;
  readonly close: () => void;
}

const openStreams = new Set<OpenStream>();
const streamsByAccount = new Map<string, number>();
let sharedHeartbeat: ReturnType<typeof setInterval> | undefined;

/** End every open `/api/agent-stream` SSE connection during server shutdown. */
export function closeAgentStreams(): void {
  for (const stream of [...openStreams]) stream.close();
}

function parseSeq(raw: string | null | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function parseRequestedSessions(searchParams: URLSearchParams): { sessions: string[]; multiplexed: boolean; invalid: boolean } {
  const seen = new Set<string>();
  const sessions: string[] = [];
  const multiParam = searchParams.getAll('sessions');
  const singleParams = searchParams.getAll('session');
  const multiplexed = multiParam.length > 0 || singleParams.length > 1;

  const pushId = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!SESSION_ID_RE.test(trimmed)) return false;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      sessions.push(trimmed);
    }
    return true;
  };

  for (const raw of singleParams) {
    if (!pushId(raw)) return { sessions: [], multiplexed, invalid: true };
  }
  for (const group of multiParam) {
    const parts = group
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (parts.length === 0) return { sessions: [], multiplexed: true, invalid: true };
    for (const part of parts) {
      if (!pushId(part)) return { sessions: [], multiplexed: true, invalid: true };
    }
  }
  if (sessions.length === 0 || sessions.length > MAX_SESSIONS_PER_STREAM) {
    return { sessions: [], multiplexed, invalid: true };
  }
  return { sessions, multiplexed, invalid: false };
}

function parseSinceCursors(rawSince: string | null, lastEventId: string | undefined, sessions: readonly string[]): Map<string, number> {
  const cursors = new Map<string, number>();
  const applyScalar = (n: number) => {
    if (n <= 0) return;
    for (const id of sessions) {
      cursors.set(id, Math.max(cursors.get(id) ?? 0, n));
    }
  };
  const applyEntry = (token: string) => {
    const trimmed = token.trim();
    if (!trimmed) return;
    if (/^\d+$/.test(trimmed)) {
      applyScalar(parseSeq(trimmed));
      return;
    }
    const splitAt = trimmed.lastIndexOf(':');
    if (splitAt <= 0) return;
    const id = trimmed.slice(0, splitAt).trim();
    const seq = parseSeq(trimmed.slice(splitAt + 1));
    if (seq > 0 && sessions.includes(id)) {
      cursors.set(id, Math.max(cursors.get(id) ?? 0, seq));
    }
  };

  if (rawSince) {
    for (const part of rawSince.split(',')) applyEntry(part);
  }
  if (lastEventId) {
    applyEntry(lastEventId);
  }
  return cursors;
}

export async function agentStreamRoute(ctx: RequestContext): Promise<boolean> {
  if (ctx.path !== AGENT_STREAM_PATH) return false;
  if (ctx.req.method !== 'GET') {
    send(ctx.res, 405, { error: 'Use GET to subscribe to /api/agent-stream.' });
    return true;
  }
  const hasAuth = Boolean(ctx.appHosts?.some((host) => host.auth));
  if (hasAuth && !ctx.signedIn) {
    send(ctx.res, 401, { error: 'Sign in to subscribe to agent streams.' });
    return true;
  }
  const { sessions, multiplexed, invalid } = parseRequestedSessions(ctx.url.searchParams);
  if (invalid) {
    send(ctx.res, 400, {
      error: `A valid ?session=<id> or ?sessions=<id1>,<id2> (1–${MAX_SESSIONS_PER_STREAM} sessions) query parameter is required.`,
    });
    return true;
  }
  const ownerId = ctx.signedIn ? ctx.identity.who : undefined;
  const account = ownerId ?? forwardedClient(ctx.req, ctx.bound.trustedProxies) ?? 'anonymous';
  const currentForAccount = streamsByAccount.get(account) ?? 0;
  if (openStreams.size >= MAX_AGENT_STREAMS || currentForAccount >= MAX_AGENT_STREAMS_PER_ACCOUNT) {
    ctx.res.writeHead(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '10',
    });
    ctx.res.end(JSON.stringify({ error: 'Too many open agent streams.' }));
    return true;
  }

  const sinceBySession = parseSinceCursors(
    ctx.url.searchParams.get('since'),
    typeof ctx.req.headers['last-event-id'] === 'string' ? ctx.req.headers['last-event-id'] : undefined,
    sessions,
  );

  const { req, res } = ctx;
  req.socket?.setNoDelay?.(true);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
    'x-accel-buffering': 'no',
  });

  let closed = false;
  const unsubscribers: Array<() => void> = [];
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  let stalledSince: number | undefined;

  const entry: OpenStream = {
    res,
    account,
    writeHeartbeat: () => writeChunk(': ping\n\n'),
    close: () => {
      if (closed) return;
      closed = true;
      for (const unsub of unsubscribers) unsub();
      unsubscribers.length = 0;
      if (lifetimeTimer) clearTimeout(lifetimeTimer);
      openStreams.delete(entry);
      if (!openStreams.size && sharedHeartbeat) {
        clearInterval(sharedHeartbeat);
        sharedHeartbeat = undefined;
      }
      const next = (streamsByAccount.get(account) ?? 1) - 1;
      if (next <= 0) streamsByAccount.delete(account);
      else streamsByAccount.set(account, next);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore write errors on closing sockets.
        }
      }
    },
  };

  const writeChunk = (chunk: string) => {
    if (closed || req.destroyed || res.destroyed || res.writableEnded) {
      entry.close();
      return;
    }
    if (res.writableLength > MAX_BACKLOG_BYTES) {
      const now = Date.now();
      stalledSince ??= now;
      if (now - stalledSince > STALLED_MS) {
        entry.close();
        res.destroy();
      }
      return;
    }
    stalledSince = undefined;
    try {
      res.write(chunk);
    } catch {
      entry.close();
    }
  };

  openStreams.add(entry);
  streamsByAccount.set(account, currentForAccount + 1);
  if (!sharedHeartbeat) {
    sharedHeartbeat = setInterval(() => {
      for (const stream of [...openStreams]) stream.writeHeartbeat();
    }, HEARTBEAT_MS);
    sharedHeartbeat.unref?.();
  }

  req.once('close', entry.close);
  req.once('aborted', entry.close);
  res.once('close', entry.close);
  res.once('error', entry.close);

  const helloPayload = multiplexed ? { sessionIds: sessions } : { sessionId: sessions[0]! };
  writeChunk(`retry: 1500\n\nevent: hello\ndata: ${JSON.stringify(helloPayload)}\n\n`);

  const onEnvelope = (envelope: AgentStreamEnvelope) => {
    const frameId = multiplexed ? `${envelope.sessionId}:${envelope.seq}` : String(envelope.seq);
    writeChunk(`id: ${frameId}\nevent: agent\ndata: ${JSON.stringify(envelope)}\n\n`);
  };
  for (const sessionId of sessions) {
    unsubscribers.push(
      subscribeAgentStream(sessionId, onEnvelope, {
        since: sinceBySession.get(sessionId) ?? 0,
        ...(ownerId ? { ownerId } : {}),
      }),
    );
  }

  lifetimeTimer = setTimeout(() => {
    writeChunk(`event: end\ndata: ${JSON.stringify({ reason: 'lifetime' })}\n\n`);
    entry.close();
  }, LIFETIME_MS);
  lifetimeTimer.unref?.();

  return true;
}
