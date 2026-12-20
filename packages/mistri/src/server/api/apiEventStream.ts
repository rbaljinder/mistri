/**
 * Public App API Server-Sent Events stream (`GET /api/apps/{app}/v{n}/events/stream`).
 *
 * Streams committed domain events in real time using the exact same bearer-token
 * authorization, scope enforcement, field/table grants, and row-policy checks as
 * `GET /api/apps/{app}/v{n}/$events`: every batch is fetched through the host's
 * `readEvents` owner path, so a revoked or expired token terminates the stream
 * cleanly and no unauthorized row or payload field can ever cross the wire.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { encodeEventCursor } from './apiEventFeed.js';
import { ApiReadFailure } from './apiReadFailure.js';

interface EventStreamPage {
  readonly status: number;
  readonly body: string;
}

interface ParsedEventItem {
  readonly id: string;
  readonly name: string;
  readonly occurredAt: string;
  readonly resource: string;
  readonly key: Readonly<Record<string, string | number>>;
  readonly payload: unknown;
}

interface ParsedEventFeedBody {
  readonly items?: readonly ParsedEventItem[];
  readonly next?: string | null;
}

const TOPIC_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Parse `after`, `topics`, `limit`, plus the standard `Last-Event-ID` reconnect header. */
export function parseApiEventStreamQuery(
  rawQuery: string,
  lastEventIdHeader?: string | string[],
): Readonly<{ after?: string; topics?: ReadonlySet<string>; limit: number }> {
  let after: string | undefined;
  let topics: Set<string> | undefined;
  let limit = 50;
  const seen = new Set<string>();
  for (const part of rawQuery ? rawQuery.split('&') : []) {
    const equals = part.indexOf('=');
    const name = equals < 0 ? part : part.slice(0, equals);
    const rawValue = equals < 0 ? '' : part.slice(equals + 1);
    if (seen.has(name)) throw new ApiReadFailure('invalid_request');
    seen.add(name);
    if (name === 'after') {
      if (!rawValue) throw new ApiReadFailure('invalid_request');
      after = rawValue;
    } else if (name === 'limit') {
      if (!/^[1-9][0-9]{0,2}$/.test(rawValue) || Number(rawValue) > 200) throw new ApiReadFailure('invalid_request');
      limit = Number(rawValue);
    } else if (name === 'topics') {
      const decoded = decodeURIComponent(rawValue.replace(/\+/g, ' '));
      const parts = decoded.split(',').filter(Boolean);
      if (!parts.length || parts.length > 64 || parts.some((t) => !TOPIC_RE.test(t))) {
        throw new ApiReadFailure('invalid_request');
      }
      topics = new Set(parts);
    } else {
      throw new ApiReadFailure('invalid_request');
    }
  }
  if (after === undefined) {
    const headerVal = Array.isArray(lastEventIdHeader) ? lastEventIdHeader[0] : lastEventIdHeader;
    const trimmed = headerVal?.trim();
    if (trimmed) after = trimmed;
  }
  return Object.freeze({
    ...(after === undefined ? {} : { after }),
    ...(topics ? { topics } : {}),
    limit,
  });
}

function buildFeedQuery(after: string | undefined, limit: number): string {
  return after === undefined ? `limit=${limit}` : `after=${after}&limit=${limit}`;
}

function formatSseEvent(item: ParsedEventItem): string {
  const cursor = encodeEventCursor(item.id);
  const safeEvent = item.name.replace(/[\r\n]/g, '');
  return `id: ${cursor}\nevent: ${safeEvent}\ndata: ${JSON.stringify(item)}\n\n`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Serves a live SSE stream backed by the App API's authorized event feed.
 * Performs the initial authorized read BEFORE writing `200 text/event-stream`
 * so invalid credentials, bad cursors, or missing event feeds fail with exact
 * standard JSON error statuses.
 */
export async function streamApiEvents(
  req: IncomingMessage,
  res: ServerResponse,
  options: Readonly<{
    rawQuery: string;
    signal: AbortSignal;
    readPage: (feedQuery: string, signal: AbortSignal) => Promise<EventStreamPage>;
    onNonOk: (page: EventStreamPage) => void;
    heartbeatMs?: number;
    pollMs?: number;
    maxPollMs?: number;
  }>,
): Promise<void> {
  const parsed = parseApiEventStreamQuery(options.rawQuery, req.headers['last-event-id']);
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const basePollMs = options.pollMs ?? 250;
  const maxPollMs = options.maxPollMs ?? 1_500;

  let cursor = parsed.after;
  const first = await options.readPage(buildFeedQuery(cursor, parsed.limit), options.signal);
  if (options.signal.aborted || res.destroyed || res.writableEnded) return;
  if (first.status !== 200) {
    options.onNonOk(first);
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  const writeBatch = (bodyText: string): number => {
    const data = JSON.parse(bodyText) as ParsedEventFeedBody;
    const items = data.items ?? [];
    let emitted = 0;
    for (const item of items) {
      if (!parsed.topics || parsed.topics.has(item.name)) {
        if (!res.destroyed && !res.writableEnded) {
          res.write(formatSseEvent(item));
          emitted += 1;
        }
      }
    }
    if (typeof data.next === 'string' && data.next) {
      cursor = data.next;
    }
    return emitted;
  };

  writeBatch(first.body);

  const heartbeat = setInterval(() => {
    if (!options.signal.aborted && !res.destroyed && !res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  let currentPollMs = basePollMs;
  try {
    while (!options.signal.aborted && !res.destroyed && !res.writableEnded) {
      await sleep(currentPollMs, options.signal);
      if (options.signal.aborted || res.destroyed || res.writableEnded) break;
      let nextPage: EventStreamPage;
      try {
        nextPage = await options.readPage(buildFeedQuery(cursor, parsed.limit), options.signal);
      } catch (error) {
        if (options.signal.aborted || res.destroyed || res.writableEnded) break;
        const code = error instanceof ApiReadFailure ? error.code : 'temporarily_unavailable';
        res.write(`event: error\ndata: ${JSON.stringify({ code })}\n\n`);
        break;
      }
      if (options.signal.aborted || res.destroyed || res.writableEnded) break;
      if (nextPage.status !== 200) {
        res.write(`event: error\ndata: ${nextPage.body || JSON.stringify({ status: nextPage.status })}\n\n`);
        break;
      }
      const count = writeBatch(nextPage.body);
      currentPollMs = count > 0 ? basePollMs : Math.min(maxPollMs, Math.round(currentPollMs * 1.5));
    }
  } finally {
    clearInterval(heartbeat);
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}
