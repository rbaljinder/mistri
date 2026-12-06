/**
 * `GET /api/agent-stream?session=<id>`: SSE endpoint streaming live `AgentEvent`
 * envelopes published via `publishAgentEvent` / `createAgentStreamBridge`.
 *
 * Uses the same session gate as other App routes (signed-in account when the App
 * declares `auth`, including loopback `auth.mode: 'local'`), enforces per-account
 * and global connection limits, replays buffered events after `since` / `Last-Event-ID`,
 * and cleans up cleanly on disconnect or server shutdown.
 */
import type { ServerResponse } from 'node:http';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { send } from '@mistriwork/engine/server/http/reply.js';
import { forwardedClient } from '@mistriwork/engine/server/http/trust.js';
import { subscribeAgentStream, type AgentStreamEnvelope } from '../agents/agentStream.js';

const AGENT_STREAM_PATH = '/api/agent-stream';

const MAX_AGENT_STREAMS = 512;
const MAX_AGENT_STREAMS_PER_ACCOUNT = 8;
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

function parseSince(raw: string | null | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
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
  const sessionId = ctx.url.searchParams.get('session')?.trim() ?? '';
  if (!SESSION_ID_RE.test(sessionId)) {
    send(ctx.res, 400, { error: 'A valid ?session=<id> query parameter is required.' });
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

  const since = Math.max(
    parseSince(ctx.url.searchParams.get('since')),
    parseSince(typeof ctx.req.headers['last-event-id'] === 'string' ? ctx.req.headers['last-event-id'] : undefined),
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
  let unsubscribe = () => {};
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  let stalledSince: number | undefined;

  const entry: OpenStream = {
    res,
    account,
    writeHeartbeat: () => writeChunk(': ping\n\n'),
    close: () => {
      if (closed) return;
      closed = true;
      unsubscribe();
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

  writeChunk(`retry: 1500\n\nevent: hello\ndata: ${JSON.stringify({ sessionId })}\n\n`);

  const onEnvelope = (envelope: AgentStreamEnvelope) => {
    writeChunk(`id: ${envelope.seq}\nevent: agent\ndata: ${JSON.stringify(envelope)}\n\n`);
  };
  unsubscribe = subscribeAgentStream(sessionId, onEnvelope, {
    since,
    ...(ownerId ? { ownerId } : {}),
  });

  lifetimeTimer = setTimeout(() => {
    writeChunk(`event: end\ndata: ${JSON.stringify({ reason: 'lifetime' })}\n\n`);
    entry.close();
  }, LIFETIME_MS);
  lifetimeTimer.unref?.();

  return true;
}
