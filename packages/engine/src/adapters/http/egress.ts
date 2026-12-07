/**
 * The one place a request to an API leaves the process.
 *
 * Every HTTP connection's traffic goes through `request`, so the rules that
 * make it safe to point tablewalk at someone else's server live here once:
 *
 *   - the address a name resolves to is checked, and that exact address is
 *     the one connected to (the shared network policy, networkPolicy.ts);
 *   - a redirect is refused, not followed — following one is how a trusted
 *     name hands the request to an address nobody checked;
 *   - a response is JSON, arrives within a deadline, and is read under a byte
 *     cap — and a webhook's (`discard`) is not read at all: its status is the
 *     whole reply, and its body is drained unread;
 *   - a failure is an `HttpSourceError` carrying a reason, never the response
 *     body, a header or the credential.
 *
 * Private networks are reachable by default: internal APIs are the common
 * case, and an HTTP connection only ever comes from the operator's config,
 * never from a browser. Cloud metadata and link-local addresses are not,
 * unless the connection says so, because they hand out credentials to
 * whoever asks.
 */
import { errorCode, inSpan, injectTrace, tracing } from '../telemetry/trace.js';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { checkedLookup, refusedLiteral, type NetworkPolicy, type Resolver } from '../net/networkPolicy.js';
import { ERROR_CLAIM_HEADER, parseErrorClaim, parseRetryAfterMs, type ErrorClaim } from '../../shared/retry.js';

export type { Resolver } from '../net/networkPolicy.js';

export interface EgressPolicy extends NetworkPolicy {
  /** Plain `http:`; for an API on a trusted network or a test, never the default. */
  insecure: boolean;
  connectTimeoutMs: number;
  /** The whole request, from the first byte sent to the last one read. */
  timeoutMs: number;
  maxBytes: number;
  resolver?: Resolver;
}

export const DEFAULT_POLICY: EgressPolicy = Object.freeze({
  allowPrivate: true,
  allowLinkLocal: false,
  insecure: false,
  connectTimeoutMs: 5_000,
  timeoutMs: 15_000,
  maxBytes: 5 * 1024 * 1024,
});

/** Why a request failed, as a reason the App's error mapping can rely on; the message is for the operator. */
export class HttpSourceError extends Error {
  constructor(
    readonly reason: 'refused' | 'timeout' | 'redirect' | 'too_large' | 'not_json' | 'status' | 'shape' | 'network',
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
    readonly errorClaim?: ErrorClaim,
  ) {
    super(message);
    this.name = 'HttpSourceError';
  }
}

const refused = (host: string, addresses: string[]) =>
  new HttpSourceError('refused', `${host} resolves only to addresses this connection may not reach (${addresses.join(', ')}).`);

/* JSON with its big integers kept: a number past 2^53 comes back as the digits
   it arrived with, which every display path keeps whole, rather than as the
   nearest double. The reviver's third argument is the value's source text. */
function parseJson(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source) ? context.source : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

export interface EgressReply {
  status: number;
  json: unknown;
  /** Raw UTF-8 response body when `expectText: true` was requested. */
  text?: string;
  /** Parsed `Retry-After` pushback in ms when the downstream asked us to wait. */
  retryAfterMs?: number;
  /** Downstream error ownership (`claimed` | `unclaimed`) when carried by the response. */
  errorClaim?: ErrorClaim;
}

interface EgressRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers: Record<string, string>;
  /** Sent as JSON. A service's own client builds it; never anything a browser sent verbatim. */
  body?: unknown;
  /** Sent as it is, with its own media type, in place of a JSON body: a warehouse's NDJSON. */
  text?: { readonly type: string; readonly body: string };
  /** Read a plain-text / NDJSON 2xx response into `reply.text` (under the same byte cap) instead of parsing one JSON value. */
  expectText?: true;
  /** The answer's body is never read, whatever its status: the reply is the status alone. A webhook's POST. */
  discard?: true;
  /** What the call is, for its span: a webhook, an HTTP source, a search service. */
  kind?: 'webhook' | 'http' | 'search' | 'analytics';
  /** Caller cancellation signal: aborts and destroys the outbound socket instead of leaving zombie work running. */
  signal?: AbortSignal;
}

/**
 * One GET. A 2xx answers its parsed JSON; any other status answers the status
 * alone — its body is never read into anything a caller could forward.
 */
export function send(url: URL, headers: Record<string, string>, policy: EgressPolicy, signal?: AbortSignal): Promise<EgressReply> {
  return request(url, { method: 'GET', headers, ...(signal ? { signal } : {}) }, policy);
}

/**
 * One request of any method, under the same rules as a GET: a JSON body out,
 * a JSON body back from a 2xx and nothing read from anything else. For the
 * services a config names (search), which write as well as read.
 */
export function request(url: URL, asked: EgressRequest, policy: EgressPolicy): Promise<EgressReply> {
  if (!tracing()) return requestUntraced(url, asked, policy);
  /* An outbound call's span: its method, host and status travel, and the
     caller's trace goes with it as `traceparent`. The URL's path and query,
     the headers and the bodies stay local (adapters/telemetry/trace.ts). */
  return inSpan(
    asked.method,
    {
      kind: 'client',
      attributes: {
        'http.request.method': asked.method,
        'server.address': url.hostname,
        'server.port': url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
        'mistri.outbound.kind': asked.kind ?? 'http',
      },
    },
    async (span) => {
      span.detail(() => ({
        request: {
          method: asked.method,
          url: url.href,
          headers: asked.headers,
          ...(asked.text !== undefined ? { body: asked.text.body } : asked.body !== undefined ? { body: JSON.stringify(asked.body) } : {}),
        },
      }));
      const reply = await requestUntraced(url, { ...asked, headers: injectTrace(asked.headers) }, policy);
      span.setAttribute('http.response.status_code', reply.status);
      if (reply.status >= 400) span.fail(String(reply.status));
      span.detail(() => ({
        response: { status: reply.status, ...(reply.json !== undefined ? { body: JSON.stringify(reply.json).slice(0, 64 * 1024) } : {}) },
      }));
      return reply;
    },
    (error) => (error instanceof HttpSourceError ? error.reason : errorCode(error)),
  );
}

function requestUntraced(url: URL, asked: EgressRequest, policy: EgressPolicy): Promise<EgressReply> {
  const host = url.host;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && policy.insecure)) {
    return Promise.reject(
      new HttpSourceError(
        'refused',
        `${url.protocol}// is not allowed; use https, or set "insecure": true for an API on a trusted network.`,
      ),
    );
  }
  if (url.username || url.password) {
    return Promise.reject(new HttpSourceError('refused', 'A credential belongs in the connection\'s "auth", not in its URL.'));
  }
  // An address written into the URL is never looked up, so it is checked here, before any socket opens.
  const literal = refusedLiteral(url.hostname, policy);
  if (literal) return Promise.reject(refused(host, [literal]));
  const payload =
    asked.text !== undefined
      ? Buffer.from(asked.text.body, 'utf8')
      : asked.body === undefined
        ? undefined
        : Buffer.from(JSON.stringify(asked.body), 'utf8');
  const headers = payload
    ? { ...asked.headers, 'content-type': asked.text?.type ?? 'application/json', 'content-length': String(payload.byteLength) }
    : asked.headers;

  const signal = asked.signal;
  if (signal?.aborted) {
    return Promise.reject(new HttpSourceError('timeout', `${host} was cancelled before the request began.`));
  }

  return new Promise<EgressReply>((resolve, reject) => {
    let settled = false;
    const onAbort = () => finish(new HttpSourceError('timeout', `${host} was cancelled.`));
    const finish = (error: Error | null, reply?: EgressReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        outgoing.destroy();
        reject(error);
      } else resolve(reply!);
    };
    const deadline = setTimeout(
      () => finish(new HttpSourceError('timeout', `${host} did not answer within ${policy.timeoutMs / 1000} s.`)),
      policy.timeoutMs,
    );
    const open = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = open(
      url,
      {
        method: asked.method,
        headers,
        lookup: checkedLookup(policy, refused) as never,
        ...(policy.resolver ? { agent: false } : {}),
        timeout: policy.connectTimeoutMs,
      },
      (response: IncomingMessage) => {
        const status = response.statusCode ?? 0;
        const retryAfterMs = parseRetryAfterMs(response.headers['retry-after']);
        const errorClaim = parseErrorClaim(response.headers[ERROR_CLAIM_HEADER] ?? response.headers['x-uber-error-claim']);
        const meta = {
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(errorClaim !== undefined ? { errorClaim } : {}),
        };
        if (status >= 300 && status < 400) {
          return finish(
            new HttpSourceError(
              'redirect',
              `${host} redirected (${status}); redirects are not followed. Point the connection at the final address.`,
              status,
            ),
          );
        }
        if (asked.discard || status < 200 || status > 299) {
          response.resume();
          return finish(null, { status, json: undefined, ...meta });
        }
        const type = String(response.headers['content-type'] ?? '');
        const isJsonType = /^application\/([\w.+-]*\+)?json\b/i.test(type);
        const isTextType = /^(text\/plain|application\/(x-)?ndjson)\b/i.test(type) || isJsonType;
        if (asked.expectText ? !isTextType : !isJsonType) {
          return finish(
            new HttpSourceError(
              'not_json',
              `${host} answered ${type || 'without a content type'}, not ${asked.expectText ? 'text or JSON' : 'JSON'}.`,
            ),
          );
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > policy.maxBytes)
            return finish(new HttpSourceError('too_large', `${host} answered more than ${Math.round(policy.maxBytes / 1024 / 1024)} MB.`));
          chunks.push(chunk);
        });
        response.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          if (asked.expectText) {
            return finish(null, { status, json: undefined, text: rawText, ...meta });
          }
          try {
            finish(null, { status, json: parseJson(rawText), ...meta });
          } catch {
            finish(new HttpSourceError('not_json', `${host} answered text that is not JSON.`));
          }
        });
        response.on('aborted', () => finish(new HttpSourceError('network', `${host} closed the connection mid-answer.`)));
        response.on('close', () => {
          if (!response.complete) finish(new HttpSourceError('network', `${host} closed the connection mid-answer.`));
        });
        response.on('error', () => finish(new HttpSourceError('network', `${host} closed the connection mid-answer.`)));
      },
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    outgoing.on('timeout', () =>
      finish(new HttpSourceError('timeout', `${host} did not accept a connection within ${policy.connectTimeoutMs / 1000} s.`)),
    );
    outgoing.on('error', (error: NodeJS.ErrnoException) =>
      finish(
        error instanceof HttpSourceError ? error : new HttpSourceError('network', `${host}: ${error.code ?? 'the connection failed'}.`),
      ),
    );
    outgoing.end(payload);
  });
}

/** Allowlisted non-secret response headers forwarded by `requestRaw` (e.g. MCP Streamable HTTP session/version headers). */
const ALLOWED_RAW_HEADERS = new Set(['content-type', 'mcp-session-id', 'mcp-protocol-version', 'www-authenticate', 'retry-after', 'etag']);

export interface EgressRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly text: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly retryAfterMs?: number;
  readonly errorClaim?: ErrorClaim;
}

/**
 * One SSRF-protected request that returns raw UTF-8 text (e.g. `application/json`,
 * `text/event-stream`, or empty `202`/`204` bodies) and allowlisted protocol headers
 * while enforcing the exact same network, redirect, size, and timeout rules as `request`.
 */
export function requestRaw(url: URL, asked: EgressRequest, policy: EgressPolicy): Promise<EgressRawReply> {
  if (!tracing()) return requestRawUntraced(url, asked, policy);
  return inSpan(
    asked.method,
    {
      kind: 'client',
      attributes: {
        'http.request.method': asked.method,
        'server.address': url.hostname,
        'server.port': url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
        'mistri.outbound.kind': asked.kind ?? 'http',
      },
    },
    async (span) => {
      span.detail(() => ({
        request: {
          method: asked.method,
          url: url.href,
          headers: asked.headers,
          ...(asked.text !== undefined ? { body: asked.text.body } : asked.body !== undefined ? { body: JSON.stringify(asked.body) } : {}),
        },
      }));
      const reply = await requestRawUntraced(url, { ...asked, headers: injectTrace(asked.headers) }, policy);
      span.setAttribute('http.response.status_code', reply.status);
      if (reply.status >= 400) span.fail(String(reply.status));
      span.detail(() => ({
        response: { status: reply.status, ...(reply.text ? { body: reply.text.slice(0, 64 * 1024) } : {}) },
      }));
      return reply;
    },
    (error) => (error instanceof HttpSourceError ? error.reason : errorCode(error)),
  );
}

function requestRawUntraced(url: URL, asked: EgressRequest, policy: EgressPolicy): Promise<EgressRawReply> {
  const host = url.host;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && policy.insecure)) {
    return Promise.reject(
      new HttpSourceError(
        'refused',
        `${url.protocol}// is not allowed; use https, or set "insecure": true for an API on a trusted network.`,
      ),
    );
  }
  if (url.username || url.password) {
    return Promise.reject(new HttpSourceError('refused', 'A credential belongs in the connection\'s "auth", not in its URL.'));
  }
  const literal = refusedLiteral(url.hostname, policy);
  if (literal) return Promise.reject(refused(host, [literal]));
  const payload =
    asked.text !== undefined
      ? Buffer.from(asked.text.body, 'utf8')
      : asked.body === undefined
        ? undefined
        : Buffer.from(JSON.stringify(asked.body), 'utf8');
  const headers = payload
    ? { ...asked.headers, 'content-type': asked.text?.type ?? 'application/json', 'content-length': String(payload.byteLength) }
    : asked.headers;

  const signal = asked.signal;
  if (signal?.aborted) {
    return Promise.reject(new HttpSourceError('timeout', `${host} was cancelled before the request began.`));
  }

  return new Promise<EgressRawReply>((resolve, reject) => {
    let settled = false;
    const onAbort = () => finish(new HttpSourceError('timeout', `${host} was cancelled.`));
    const finish = (error: Error | null, reply?: EgressRawReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        outgoing.destroy();
        reject(error);
      } else resolve(reply!);
    };
    const deadline = setTimeout(
      () => finish(new HttpSourceError('timeout', `${host} did not answer within ${policy.timeoutMs / 1000} s.`)),
      policy.timeoutMs,
    );
    const open = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = open(
      url,
      {
        method: asked.method,
        headers,
        lookup: checkedLookup(policy, refused) as never,
        ...(policy.resolver ? { agent: false } : {}),
        timeout: policy.connectTimeoutMs,
      },
      (response: IncomingMessage) => {
        const status = response.statusCode ?? 0;
        const retryAfterMs = parseRetryAfterMs(response.headers['retry-after']);
        const errorClaim = parseErrorClaim(response.headers[ERROR_CLAIM_HEADER] ?? response.headers['x-uber-error-claim']);
        const picked: Record<string, string> = {};
        for (const [key, val] of Object.entries(response.headers)) {
          const lower = key.toLowerCase();
          if (!ALLOWED_RAW_HEADERS.has(lower) || val === undefined) continue;
          picked[lower] = Array.isArray(val) ? val.join(', ') : val;
        }
        const contentType = picked['content-type'] ?? '';
        const meta = {
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(errorClaim !== undefined ? { errorClaim } : {}),
        };
        if (status >= 300 && status < 400) {
          return finish(
            new HttpSourceError(
              'redirect',
              `${host} redirected (${status}); redirects are not followed. Point the connection at the final address.`,
              status,
            ),
          );
        }
        if (asked.discard || status < 200 || status > 299) {
          response.resume();
          return finish(null, { status, contentType, text: '', headers: Object.freeze(picked), ...meta });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > policy.maxBytes)
            return finish(new HttpSourceError('too_large', `${host} answered more than ${Math.round(policy.maxBytes / 1024 / 1024)} MB.`));
          chunks.push(chunk);
        });
        response.on('end', () => {
          finish(null, { status, contentType, text: Buffer.concat(chunks).toString('utf8'), headers: Object.freeze(picked), ...meta });
        });
        response.on('aborted', () => finish(new HttpSourceError('network', `${host} closed the connection mid-answer.`)));
        response.on('close', () => {
          if (!response.complete) finish(new HttpSourceError('network', `${host} closed the connection mid-answer.`));
        });
        response.on('error', () => finish(new HttpSourceError('network', `${host} closed the connection mid-answer.`)));
      },
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    outgoing.on('timeout', () =>
      finish(new HttpSourceError('timeout', `${host} did not accept a connection within ${policy.connectTimeoutMs / 1000} s.`)),
    );
    outgoing.on('error', (error: NodeJS.ErrnoException) =>
      finish(
        error instanceof HttpSourceError ? error : new HttpSourceError('network', `${host}: ${error.code ?? 'the connection failed'}.`),
      ),
    );
    outgoing.end(payload);
  });
}
