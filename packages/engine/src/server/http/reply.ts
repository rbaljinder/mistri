/**
 * How a reply leaves: JSON with a status, a bounded body read, and the error
 * that already knows its status. Nothing here knows what a request means.
 */
import { currentSpan } from '../../adapters/telemetry/trace.js';
import { metrics } from '../../adapters/telemetry/metrics.js';
import { FILE_MAX_BYTES_CEILING } from '../../shared/fileBounds.js';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { brotliCompress, brotliCompressSync, constants as zlib, gzip, gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isCapturedTenantData } from '../evidence.js';
import { ResourceReadError } from '../resourceReadOperations.js';
import type { ResourceHttpPath, ResourceHttpReply } from '../../shared/resourceHttp.js';
import { ROW_LOCKED_MESSAGE, ROW_LOCKED_RETRY_AFTER_SECONDS } from '../../adapters/writeLanes.js';
import { POOL_BUSY_MESSAGE, poolBusyRetryAfterSeconds } from '../../adapters/poolMetrics.js';
import { ERROR_CLAIM_HEADER } from '../../shared/retry.js';
import { CapturedReply } from './captured.js';

// Policy callbacks may catch an operation failure, but the context still owns
// its outcome. Do not publish a partial success before that context settles.
export const policyResponses = new WeakMap<ServerResponse, { reply?: () => void }>();

interface FrozenReplyCache {
  readonly json: Buffer;
  tags?: Map<string, string>;
  br?: Buffer;
  gzip?: Buffer;
}

const MAX_TAGS_PER_BODY = 32;
/* Deeply frozen captured payloads (catalogs, projected Apps/pages, frozen read results) never mutate:
   cache their serialized UTF-8 buffer, per-principal ETags, and compressed bytes on the object itself so
   repeated requests skip JSON.stringify, SHA-256, and Brotli/gzip compression, and GC drops them on reload. */
const frozenReplies = new WeakMap<object, FrozenReplyCache>();

function frozenEntryOf(body: unknown): FrozenReplyCache | undefined {
  if (!isCapturedTenantData(body)) return undefined;
  const obj = body as object;
  let entry = frozenReplies.get(obj);
  if (entry) {
    metrics.cacheOps.record(1, { layer: 'http_reply', result: 'hit' });
    return entry;
  }
  metrics.cacheOps.record(1, { layer: 'http_reply', result: 'miss' });
  entry = { json: Buffer.from(JSON.stringify(body)) };
  frozenReplies.set(obj, entry);
  return entry;
}

export function sendResource<Path extends ResourceHttpPath>(
  res: ServerResponse,
  _route: Path,
  status: number,
  body: ResourceHttpReply<NoInfer<Path>>,
): void {
  send(res, status, body);
}

/**
 * A write that waited out another transaction's lock (writeLanes.ts,
 * `--lock-timeout`): its statement failed and its transaction rolled back,
 * so nothing landed, and the same request will very likely go through in a
 * moment. 503 with Retry-After, which is what an HTTP client retries; the
 * body is a write refusal's, with its own code. `extra` is the route's own
 * fields (`deleted: false`).
 */
export function sendRowLocked(res: ServerResponse, extra: Record<string, unknown> = {}): void {
  currentSpan()?.event('lock timeout', { 'mistri.write.refusal': 'row_locked' });
  if (!res.headersSent) {
    res.setHeader('retry-after', String(ROW_LOCKED_RETRY_AFTER_SECONDS));
    res.setHeader(ERROR_CLAIM_HEADER, 'claimed');
  }
  send(res, 503, {
    ...extra,
    error: ROW_LOCKED_MESSAGE,
    code: 'row_locked',
    errors: [{ code: 'row_locked', message: ROW_LOCKED_MESSAGE }],
    outcome: 'not_applied',
  });
}

/**
 * A request the pool refused (poolMetrics.ts, PoolBusy): every connection was
 * in use and the queue behind them was too long or had waited too long.
 * Nothing was leased, so nothing ran: 503 with Retry-After, which is what an
 * HTTP client retries, and for a write `outcome: 'not_applied'`, since it
 * never began and the same request may be sent again. `extra` is the route's
 * own fields (`deleted: false`); `write` is for a route that writes; `refusal` is the PoolBusy, which says how long to wait.
 */
const BUSY_READ_JSON = Buffer.from(JSON.stringify({ error: POOL_BUSY_MESSAGE, code: 'server_busy' }));

export function sendBusy(res: ServerResponse, extra: Record<string, unknown> = {}, write = false, refusal?: unknown): void {
  currentSpan()?.event('pool busy', { 'mistri.refusal': 'server_busy' });
  const retryAfter = String(poolBusyRetryAfterSeconds(refusal));
  if (!write && !traceLink && !policyResponses.has(res) && !(res instanceof CapturedReply)) {
    let hasExtra = false;
    for (const _ in extra) {
      hasExtra = true;
      break;
    }
    if (!hasExtra) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(503, {
        'retry-after': retryAfter,
        [ERROR_CLAIM_HEADER]: 'claimed',
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'content-length': BUSY_READ_JSON.length,
      });
      res.end(BUSY_READ_JSON);
      return;
    }
  }
  if (!res.headersSent) {
    res.setHeader('retry-after', retryAfter);
    res.setHeader(ERROR_CLAIM_HEADER, 'claimed');
  }
  send(res, 503, {
    ...extra,
    error: POOL_BUSY_MESSAGE,
    code: 'server_busy',
    ...(write ? { errors: [{ code: 'server_busy', message: POOL_BUSY_MESSAGE }], outcome: 'not_applied' } : {}),
  });
}

/**
 * Where a failure's trace can be read, while something serves traces (the App
 * framework's dev observer, observe/mount.ts, sets it when it runs): a refusal
 * then says where, beside its own words. None otherwise, which is every
 * production start and every database browser start.
 */
let traceLink: ((traceId: string | undefined, req: IncomingMessage) => string | undefined) | undefined;

/** Set (or, with none, clear) where a failure's trace is read. */
export function linkTraces(link: typeof traceLink): void {
  traceLink = link;
}

/** True when JSON.parse(JSON.stringify(value)) is identical to value (plain objects/arrays/primitives, no undefined/Date/NaN/Infinity/toJSON). */
function isJsonDirectSafe(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (value === null) return true;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return Number.isFinite(value);
  if (t !== 'object') return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isJsonDirectSafe(value[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.toJSON === 'function') return false;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (!isJsonDirectSafe(obj[k], depth + 1)) return false;
  }
  return true;
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const deferred = policyResponses.get(res);
  if (deferred) {
    deferred.reply = () => send(res, status, body);
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  /* A reply already under way — a streamed export whose policy context failed after its rows went
     (exportRoute.ts) — cannot become an error: it is cut, and the client sees a failed download. */
  if (res.headersSent) {
    res.destroy();
    return;
  }
  /* While the dev observer runs, a failure says where its trace is: the
     "Open in observer" link beside the refusal (observe/mount.ts). */
  const observe =
    traceLink && status >= 400 && body && typeof body === 'object' && !Array.isArray(body)
      ? traceLink(currentSpan()?.traceId, res.req)
      : undefined;
  if (res instanceof CapturedReply) {
    const captured = res as unknown as CapturedReply;
    if (!observe && (isCapturedTenantData(body) || isJsonDirectSafe(body))) {
      captured.captureFrozen(status, body, { 'content-type': 'application/json; charset=utf-8' });
      return;
    }
    captured.captureJsonText(status, JSON.stringify(observe ? { ...(body as object), observe } : body), {
      'content-type': 'application/json; charset=utf-8',
    });
    return;
  }
  if (!observe) {
    const frozen = frozenEntryOf(body);
    if (frozen) {
      writeJson(res, status, frozen.json, undefined, undefined, frozen);
      return;
    }
  }
  writeJsonText(res, status, JSON.stringify(observe ? { ...(body as object), observe } : body));
}

/**
 * A GET whose answer changes only when the catalog, the App or the principal
 * does — the schema, the App, its pages, the runtime — sent with a strong
 * ETag so a browser that has it asks again with If-None-Match and is told
 * 304 instead of being sent the same bytes: 349 KB of schema on a wide
 * catalog, on every load.
 *
 * The answer is still computed, authorized and compared on every request —
 * `no-cache` means the browser may keep it but never use it unasked — so a
 * revoked grant or a reload is seen at once. The tag is a digest of the body
 * together with `principal`, so one person's copy never validates for
 * another even where the bytes agree, and `private` with `Vary: Cookie`
 * keeps it out of any shared cache. A reply the request already marked
 * `no-store` — every row-policy and tenant reply (handler.ts) — keeps that:
 * it gets no tag and is not stored at all.
 */
export function sendRevalidated(res: ServerResponse, body: unknown, principal: string): void {
  const deferred = policyResponses.get(res);
  if (deferred) {
    deferred.reply = () => sendRevalidated(res, body, principal);
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  if (res instanceof CapturedReply) {
    const captured = res as unknown as CapturedReply;
    if (isCapturedTenantData(body) || isJsonDirectSafe(body)) {
      captured.captureFrozen(200, body, { 'content-type': 'application/json; charset=utf-8' });
      return;
    }
    captured.captureJsonText(200, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' });
    return;
  }
  const frozen = frozenEntryOf(body);
  const json = frozen ? frozen.json : Buffer.from(JSON.stringify(body));
  if (String(res.getHeader('cache-control') ?? '').includes('no-store')) {
    writeJson(res, 200, json, undefined, undefined, frozen);
    return;
  }
  let tag = frozen?.tags?.get(principal);
  if (tag === undefined) {
    tag = `"${createHash('sha256').update(principal).update('\0').update(json).digest('base64url').slice(0, 32)}"`;
    if (frozen) {
      frozen.tags ??= new Map();
      if (frozen.tags.size >= MAX_TAGS_PER_BODY) frozen.tags.delete(frozen.tags.keys().next().value!);
      frozen.tags.set(principal, tag);
    }
  }
  const headers = { 'cache-control': 'private, no-cache', etag: tag };
  addVary(res, 'Cookie');
  const asked = res.req?.headers['if-none-match'];
  if (typeof asked === 'string' && asked.split(',').some((one) => one.trim().replace(/^W\//, '') === tag)) {
    addVary(res, 'Accept-Encoding');
    res.writeHead(304, headers);
    res.end();
    return;
  }
  writeJson(res, 200, json, headers, tag, frozen);
}

/** JSON this size or larger is compressed when the request accepts it. Below
 * it the header costs more than the saving. */
const COMPRESS_FROM = 1024;
/** Past this a body is compressed off the event loop: brotli at quality 4 is
 * about 4 ms for a wide schema's 349 KB, and a 100,000-row read is far more;
 * 32 KB is roughly a millisecond, the most a request should hold the loop for. */
const COMPRESS_INLINE_BELOW = 32 * 1024;
/** Compressed metadata, by tag and encoding: a revisit that is not a 304 (a
 * new tab, a cleared cache) is sent the bytes compressed the first time. */
const compressed = new Map<string, Buffer>();
const COMPRESSED_KEPT = 64;

/**
 * Brotli at quality 4 or gzip at level 6, whichever the request weights
 * higher: 7–70 times fewer bytes than the JSON they carry, for a few
 * milliseconds. Brotli wins a tie, being the smaller. `q=0` excludes an
 * encoding, `*` weights the ones not named, and an `identity` the request
 * names above both means it would rather have the bytes plain. Static assets
 * are precompressed at build time (clientHttp.ts); a reply is compressed as
 * it is sent.
 */
export function acceptedEncoding(res: ServerResponse): 'br' | 'gzip' | undefined {
  const raw = res.req?.headers['accept-encoding'];
  if (!raw) return undefined;
  const header = typeof raw === 'string' ? raw : String(raw);
  // Fast paths for standard client headers (no q-weights, no Map/split allocations).
  if (header === 'identity') return undefined;
  if (header === 'gzip, deflate, br, zstd' || header === 'gzip, deflate, br' || header === 'br, gzip' || header === 'br') return 'br';
  if (header === 'gzip, deflate' || header === 'gzip') return 'gzip';
  const weights = new Map<string, number>();
  for (const part of header.toLowerCase().split(',')) {
    const [token, ...params] = part.trim().split(';');
    const name = token.trim();
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const weight = q ? Number(q.slice(2)) : 1;
    weights.set(name, Number.isFinite(weight) ? Math.min(weight, 1) : 0);
  }
  const weightOf = (name: string) => weights.get(name) ?? weights.get('*') ?? 0;
  const br = weightOf('br');
  const gzip = weightOf('gzip');
  const best = br >= gzip ? 'br' : 'gzip';
  const quality = Math.max(br, gzip);
  if (quality <= 0 || (weights.get('identity') ?? 0) > quality) return undefined;
  return best;
}

function addVary(res: ServerResponse, name: string): void {
  const raw = res.getHeader('vary');
  if (raw === undefined || raw === '') {
    res.setHeader('vary', name);
    return;
  }
  const current = String(raw);
  if (current.toLowerCase() === name.toLowerCase()) return;
  const names = current
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!names.some((part) => part.toLowerCase() === name.toLowerCase())) res.setHeader('vary', [...names, name].join(', '));
}

function writeJsonText(res: ServerResponse, status: number, text: string): void {
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength < COMPRESS_FROM) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'content-length': byteLength,
    });
    res.end(text);
    return;
  }
  const encoding = acceptedEncoding(res);
  if (!encoding) {
    addVary(res, 'Accept-Encoding');
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'content-length': byteLength,
    });
    res.end(text);
    return;
  }
  writeJson(res, status, Buffer.from(text));
}

function writeJson(
  res: ServerResponse,
  status: number,
  json: Buffer,
  extra?: OutgoingHttpHeaders,
  tag?: string,
  frozen?: FrozenReplyCache,
): void {
  if (json.length < COMPRESS_FROM && !extra) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'content-length': json.length,
    });
    res.end(json);
    return;
  }
  const encoding = json.length >= COMPRESS_FROM ? acceptedEncoding(res) : undefined;
  if (json.length >= COMPRESS_FROM) addVary(res, 'Accept-Encoding');
  if (!encoding) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(
      status,
      extra
        ? {
            'content-type': 'application/json; charset=utf-8',
            'x-content-type-options': 'nosniff',
            ...extra,
            'content-length': json.length,
          }
        : {
            'content-type': 'application/json; charset=utf-8',
            'x-content-type-options': 'nosniff',
            'content-length': json.length,
          },
    );
    res.end(json);
    return;
  }
  const headers: OutgoingHttpHeaders = {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...extra,
  };
  const finish = (bytes: Buffer, applied?: 'br' | 'gzip') => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { ...headers, ...(applied ? { 'content-encoding': applied } : {}), 'content-length': bytes.length });
    res.end(bytes);
  };
  const frozenKept = frozen ? (encoding === 'br' ? frozen.br : frozen.gzip) : undefined;
  if (frozenKept) return finish(frozenKept, encoding);
  const key = tag && `${tag}:${encoding}`;
  const kept = key ? compressed.get(key) : undefined;
  if (kept) return finish(kept, encoding);
  const keep = (bytes: Buffer) => {
    if (frozen) {
      if (encoding === 'br') frozen.br = bytes;
      else frozen.gzip = bytes;
    }
    if (!key) return;
    if (compressed.size >= COMPRESSED_KEPT) compressed.delete(compressed.keys().next().value!);
    compressed.set(key, bytes);
  };
  const cached = Boolean(frozen || key);
  const options =
    encoding === 'br'
      ? {
          params: {
            [zlib.BROTLI_PARAM_QUALITY]: cached ? 4 : 1,
            [zlib.BROTLI_PARAM_SIZE_HINT]: json.length,
            [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
          },
        }
      : { level: cached ? 6 : 1 };
  if (json.length < COMPRESS_INLINE_BELOW) {
    const bytes = encoding === 'br' ? brotliCompressSync(json, options) : gzipSync(json, options);
    keep(bytes);
    return finish(bytes, encoding);
  }
  const done = (error: Error | null, bytes: Buffer) => {
    if (error) return finish(json);
    keep(bytes);
    finish(bytes, encoding);
  };
  if (encoding === 'br') brotliCompress(json, options, done);
  else gzip(json, options, done);
}

/**
 * Send a pre-serialized text or JSON payload with the engine's standard Brotli/gzip compression
 * when it meets `COMPRESS_FROM`, preserving all caller headers and HEAD semantics.
 */
export function sendCompressed(
  req: Pick<IncomingMessage, 'method' | 'headers'>,
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  headers: OutgoingHttpHeaders,
): void {
  if (res.destroyed || res.writableEnded) return;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const head = req.method === 'HEAD';
  const encoding = buf.length >= COMPRESS_FROM ? acceptedEncoding({ req } as unknown as ServerResponse) : undefined;
  const vary = buf.length >= COMPRESS_FROM;
  const finish = (bytes: Buffer, applied?: 'br' | 'gzip') => {
    if (res.destroyed || res.writableEnded) return;
    const out: OutgoingHttpHeaders = { ...headers };
    if (vary) {
      const existingKey = Object.keys(out).find((k) => k.toLowerCase() === 'vary');
      const existing = existingKey !== undefined ? String(out[existingKey] ?? '') : String(res.getHeader?.('vary') ?? '');
      const names = existing
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (!names.some((part) => part.toLowerCase() === 'accept-encoding')) names.push('Accept-Encoding');
      if (existingKey !== undefined) delete out[existingKey];
      out.vary = names.join(', ');
    }
    if (applied) out['content-encoding'] = applied;
    out['content-length'] = bytes.length;
    res.writeHead(status, out);
    res.end(head ? undefined : applied ? bytes : body);
  };
  if (!encoding) return finish(buf);
  const options =
    encoding === 'br'
      ? {
          params: {
            [zlib.BROTLI_PARAM_QUALITY]: 4,
            [zlib.BROTLI_PARAM_SIZE_HINT]: buf.length,
            [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
          },
        }
      : { level: 6 };
  if (buf.length < COMPRESS_INLINE_BELOW) {
    const bytes = encoding === 'br' ? brotliCompressSync(buf, options) : gzipSync(buf, options);
    return finish(bytes, encoding);
  }
  const done = (error: Error | null, bytes: Buffer) => {
    if (error) return finish(buf);
    finish(bytes, encoding);
  };
  if (encoding === 'br') brotliCompress(buf, options, done);
  else gzip(buf, options, done);
}

/** Files obey the same settlement boundary as JSON. Even their headers wait:
 * a failed policy context must not publish file metadata or a partial body. */
export function sendBytes(
  res: ServerResponse,
  status: number,
  bytes: Uint8Array,
  headers: Record<string, string | number>,
  head = false,
): void {
  const deferred = policyResponses.get(res);
  if (deferred) {
    const body = Buffer.from(bytes);
    const capturedHeaders = { ...headers };
    deferred.reply = () => sendBytes(res, status, body, capturedHeaders, head);
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, headers);
  res.end(head ? undefined : bytes);
}

/**
 * Bytes that arrive as a stream (a file passed on from its bucket), sent as
 * they come. A reply a policy holds until its transaction ends cannot start
 * early, so there the stream is read whole first and sent like any other.
 */
export async function sendStream(
  res: ServerResponse,
  status: number,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string | number>,
  head = false,
): Promise<void> {
  if (head || res.destroyed || res.writableEnded) {
    await body.cancel().catch(() => {});
    sendBytes(res, status, new Uint8Array(0), headers, true);
    return;
  }
  if (policyResponses.get(res)) {
    sendBytes(res, status, new Uint8Array(await new Response(body).arrayBuffer()), headers);
    return;
  }
  res.writeHead(status, headers);
  await pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>), res).catch(() => res.destroy());
}

/**
 * A written record as its reply shows it: a file's bytes as the `<n bytes>` label every read gives a blob (adapters/
 * postgresValues.ts), never the bytes. An upload's reply otherwise echoed the file back as a JSON Buffer, three times
 * its size. Anything that is not a record passes as it is.
 */
export function bytesLabelled<T>(record: T): T {
  if (!record || typeof record !== 'object' || Array.isArray(record) || record instanceof Uint8Array) return record;
  const entries = Object.entries(record);
  if (!entries.some(([, value]) => value instanceof Uint8Array)) return record;
  return Object.fromEntries(
    entries.map(([column, value]) => [column, value instanceof Uint8Array ? `<${value.byteLength} bytes>` : value]),
  ) as T;
}

/** Bounded, because an unbounded request body is a denial of service. */
const MAX_BODY = 1024 * 256;
/** A file upload, the one body allowed past that: base64 of the largest file an App may accept, and room for the rest. */
export const FILE_UPLOAD_PATH = '/api/file/upload';
export const FILE_UPLOAD_BODY = Math.ceil(FILE_MAX_BYTES_CEILING / 3) * 4 + 64 * 1024;
/**
 * A tenant App's read of one file (tenant/tenantHttp.ts): the bytes come back
 * as base64 in JSON, on the lease, like every other tenant read — a tenant
 * page never addresses a file by URL, so no tenant's file is ever a link.
 */
export const FILE_READ_PATH = '/api/file/read';
/**
 * The most bytes a tenant App's upload carries, whatever the resource's own
 * cap: a tenant request is captured whole before it is judged (evidence.ts
 * `captureTenantData`, 16 MiB of text), and base64 of this fits in it.
 */
export const TENANT_FILE_MOST = 10 * 1024 * 1024;
export const TENANT_FILE_UPLOAD_BODY = Math.ceil(TENANT_FILE_MOST / 3) * 4 + 64 * 1024;

/** Only diagnostics emitted by the request service are public. Provider errors
 * are stripped of ResourceReadError inside that service; failures elsewhere in
 * auth/policy startup never pass through this conversion. */
export async function httpRead<R>(work: () => Promise<R>): Promise<R> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ResourceReadError) throw new HttpError(error.status, error.message);
    throw error;
  }
}

/**
 * An error that already knows what status it deserves.
 *
 * Without this everything that was not a `PathError` fell out of `createApp`'s
 * catch as a 500, so a body the caller sent malformed — or one they sent too
 * much of — was reported to them as an outage on this end. The status is the
 * only part of a failure most clients branch on; getting it wrong sends
 * people to look at the wrong machine.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * A refusal that answers to both names.
 *
 * The view endpoints report their failures as `errors: [{message}]`, because
 * a half-built view can be wrong in several places at once; every other
 * endpoint reports `error`. A client that branches on the status and then
 * reads `.error` showed a blank message on exactly the endpoints where the
 * message mattered most. Both are sent — the list stays the shape the view
 * editor reads, and `error` is the first of them.
 * @public the database browser's (scripts/boundary/entries.json, "host")
 */
export function refuse(res: ServerResponse, status: number, messages: string[]): void {
  send(res, status, {
    error: messages[0],
    errors: messages.map((message) => ({ message })),
  });
}

/** How much of a body past its limit is still read off the wire, to be dropped (readBounded). */
const OVERSIZE_DRAIN_MOST = 16 * 1024 * 1024;

/**
 * A request body, at most `limit` bytes; undefined when it is longer. The rest of a longer body is still read, to be
 * dropped: a reader that stopped at the limit left it on a keep-alive connection, where the server read the next
 * request out of its leftovers, and that request hung or was reset (a live load test). So the 413 goes out on a
 * connection that is clean. Not unboundedly: past OVERSIZE_DRAIN_MOST beyond the limit the connection is closed
 * instead, which is what a client sending that much to a bounded route gets.
 */
const EMPTY_BUFFER = Buffer.alloc(0);

export function readBounded(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const hasCustomAsyncIter =
    Object.hasOwn(req, Symbol.asyncIterator) ||
    (!(req instanceof Readable) && typeof (req as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function');
  if (typeof req.on !== 'function' || hasCustomAsyncIter) {
    return (async () => {
      const chunks: Buffer[] = [];
      let size = 0;
      let over = false;
      for await (const part of req) {
        const chunk = Buffer.isBuffer(part) ? part : typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part);
        size += chunk.length;
        if (size <= limit) chunks.push(chunk);
        else if (size > limit + OVERSIZE_DRAIN_MOST) {
          req.socket?.destroy();
          return undefined;
        } else {
          over = true;
          chunks.length = 0;
        }
      }
      if (over || size > limit) return undefined;
      return chunks.length === 1 ? chunks[0] : chunks.length === 0 ? EMPTY_BUFFER : Buffer.concat(chunks, size);
    })();
  }
  if (req.destroyed && !req.complete && !req.readableEnded) {
    return Promise.reject(new Error('Request aborted.'));
  }
  if (req.readableEnded) {
    return Promise.resolve(EMPTY_BUFFER);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };
    const done = (value: Buffer | undefined) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onData = (part: Buffer | Uint8Array | string) => {
      const chunk = Buffer.isBuffer(part) ? part : typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part);
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
      } else if (size > limit + OVERSIZE_DRAIN_MOST) {
        chunks.length = 0;
        req.socket?.destroy();
        done(undefined);
      } else {
        over = true;
        chunks.length = 0;
      }
    };
    const onEnd = () => {
      if (over || size > limit) return done(undefined);
      done(chunks.length === 1 ? chunks[0] : chunks.length === 0 ? EMPTY_BUFFER : Buffer.concat(chunks, size));
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAborted = () => {
      onError(new Error('Request aborted.'));
    };
    const onClose = () => {
      if (settled) return;
      if (req.complete || req.readableEnded) onEnd();
      else onError(new Error('Request aborted.'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

const loopbackBodies = new WeakMap<IncomingMessage, Record<string, unknown>>();

/** Attach a pre-parsed in-process loopback JSON body so readJson skips Buffer+JSON.parse while still enforcing key hygiene. */
export function attachLoopbackBody(req: IncomingMessage, body: Record<string, unknown>): void {
  loopbackBodies.set(req, body);
}

function findUnsafeKey(value: unknown, depth = 0): string | undefined {
  if (depth > 32 || !value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const bad = findUnsafeKey(value[i], depth + 1);
      if (bad) return bad;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') return k;
    const bad = findUnsafeKey(obj[k], depth + 1);
    if (bad) return bad;
  }
  return undefined;
}

export async function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  const direct = loopbackBodies.get(req);
  if (direct !== undefined) {
    loopbackBodies.delete(req);
    const bad = findUnsafeKey(direct);
    if (bad) throw new HttpError(400, `Request body property "${bad}" is not supported.`);
    if (limit < MAX_BODY && Buffer.byteLength(JSON.stringify(direct), 'utf8') > limit) {
      throw new HttpError(413, 'Request body too large.');
    }
    return direct;
  }
  const read = await readBounded(req, limit);
  if (!read) throw new HttpError(413, 'Request body too large.');
  if (!read.length) return {};
  try {
    /* JSON.parse itself preserves literal keys safely. Some downstream maps
       still use keyed assignment on ordinary objects, though, so admitting
       these names would not preserve their values end to end. Refuse the
       whole request rather than silently deleting an intended write. Literal
       column support needs those consumers hardened before this can relax. */
    const text = read.toString('utf8');
    const body: unknown =
      text.includes('__proto__') || text.includes('constructor') || text.includes('prototype') || text.includes('\\u')
        ? JSON.parse(text, (key, value: unknown) => {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
              throw new HttpError(400, `Request body property "${key}" is not supported.`);
            }
            return value;
          })
        : JSON.parse(text);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Request body must be a JSON object.');
    }
    return body as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Request body was not valid JSON.');
  }
}
