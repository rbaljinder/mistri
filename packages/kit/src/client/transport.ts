/**
 * How the client reaches its server: one request, to a server path
 * (`/api/…`), sent where this page's server answers it (addressMount.js
 * `served`).
 *
 * Every API call the shell makes goes through here rather than `fetch`
 * directly, so that where the server is, and how a request proves who sent
 * it, is decided in one place. Served, that is the page's own origin with
 * its cookie, which is what `fetch` does without being told.
 */
import { served } from './addressMount.js';

interface OfflineQueueHost {
  getScope?: () => string | null;
  enqueue: (input: {
    method: string;
    url: string;
    body?: unknown;
    headers?: Record<string, string>;
    label?: string;
  }) => Promise<{ id: string; requestKey: string }>;
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const NEVER_QUEUE_API = /(?:^|\/)api\/(?:auth(?:\/|$)|session(?:\/|$)|whoami(?:\/|$)|[^/]*token[^/]*(?:\/|$))/i;
const QUEUEABLE_WRITE_API =
  /(?:^|\/)api\/(?:update|insert|commands\/(?:execute|draft|proposals\/(?:approve|dismiss)|provenance\/confirm)|forms\/[^/]+|record-flows\/start)(?:\/|$)/;

const hostOfflineQueue = (): OfflineQueueHost | undefined => {
  const candidate = (globalThis as { __mistriOfflineQueue?: unknown }).__mistriOfflineQueue;
  if (!candidate || typeof candidate !== 'object') return undefined;
  return typeof (candidate as OfflineQueueHost).enqueue === 'function' ? (candidate as OfflineQueueHost) : undefined;
};

const isBrowserOffline = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false;

function parseBody(body: BodyInit | null | undefined): unknown {
  if (typeof body !== 'string') return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** Whether a request targets a write endpoint eligible for offline sync queueing (never reads or auth). */
export function isQueueableOfflineWrite(path: string, method = 'GET', body?: unknown): boolean {
  const upper = method.trim().toUpperCase();
  if (!WRITE_METHODS.has(upper)) return false;
  const pathname = (path.split('?')[0] ?? path).trim();
  if (!pathname || NEVER_QUEUE_API.test(pathname) || pathname.startsWith('/_mistri/')) return false;
  if (/(?:^|\/)api\/delete(?:\/|$)/.test(pathname)) {
    return Boolean(body && typeof body === 'object' && !Array.isArray(body) && (body as { confirm?: unknown }).confirm === true);
  }
  if (/(?:^|\/)api\/run(?:\/|$)/.test(pathname)) {
    return Boolean(
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      typeof (body as { command?: unknown }).command === 'string' &&
      !('q' in body),
    );
  }
  return QUEUEABLE_WRITE_API.test(pathname);
}

function extractHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value;
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function writeLabel(pathname: string, body: unknown): string {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    if (typeof record.command === 'string' && record.command.trim()) return record.command.trim();
    if (typeof record.table === 'string' && record.table.trim()) {
      const table = record.table.trim();
      const key = record.key;
      if (key && typeof key === 'object' && !Array.isArray(key)) {
        const first = Object.values(key as Record<string, unknown>)[0];
        if (first !== undefined && first !== null && String(first).trim()) return `${table} #${String(first).trim()}`;
      }
      return table;
    }
  }
  return pathname;
}

function notifyOfflineQueueChanged(): void {
  const target = typeof window !== 'undefined' ? window : globalThis;
  if (typeof CustomEvent !== 'function' || typeof target.dispatchEvent !== 'function') return;
  try {
    target.dispatchEvent(new CustomEvent('mistri:offline-queue-change'));
  } catch {
    /* Non-browser host. */
  }
}

async function enqueueOfflineWrite(
  queue: OfflineQueueHost,
  method: string,
  targetUrl: string,
  pathname: string,
  parsedBody: unknown,
  rawBody: BodyInit | null | undefined,
  headersInit: HeadersInit | undefined,
): Promise<Response> {
  const headers = extractHeaders(headersInit);
  const label = writeLabel(pathname, parsedBody);
  const body = parsedBody !== undefined ? parsedBody : typeof rawBody === 'string' ? rawBody : undefined;
  const item = await queue.enqueue({
    method,
    url: targetUrl,
    ...(body === undefined ? {} : { body }),
    headers,
    label,
  });
  notifyOfflineQueueChanged();
  const responseHeaders = new Headers({
    'content-type': 'application/json',
    'x-mistri-offline-queued': '1',
  });
  // Echo session and tenant ownership headers so core.js / tenantTransport.ts keep session authority intact.
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-mistri-')) responseHeaders.set(lower, value);
  }
  return new Response(
    JSON.stringify({
      queued: true,
      outcome: 'queued',
      queueId: item.id,
      requestKey: item.requestKey,
    }),
    { status: 202, headers: responseHeaders },
  );
}

/** A request to a server path. `fetch` is read when called, so a test's stub of it still answers. */
export async function fetchServer(path: string, init?: RequestInit): Promise<Response> {
  const target = served(path);
  const queue = hostOfflineQueue();
  if (!queue || init?.signal?.aborted) return fetch(target, init);
  const method = (init?.method ?? 'GET').trim().toUpperCase();
  const pathname = (path.split('?')[0] ?? path).trim();
  const parsedBody = parseBody(init?.body);
  const hasScope = typeof queue.getScope === 'function' ? Boolean(queue.getScope()) : true;
  if (!hasScope || !isQueueableOfflineWrite(pathname, method, parsedBody)) {
    return fetch(target, init);
  }
  if (isBrowserOffline()) {
    try {
      return await enqueueOfflineWrite(queue, method, target, pathname, parsedBody, init?.body, init?.headers);
    } catch {
      /* Fall through to fetch so the caller receives the ordinary network error. */
    }
  }
  try {
    return await fetch(target, init);
  } catch (error) {
    if (!init?.signal?.aborted && (isBrowserOffline() || error instanceof TypeError)) {
      try {
        return await enqueueOfflineWrite(queue, method, target, pathname, parsedBody, init?.body, init?.headers);
      } catch {
        /* Rethrow original network failure when queueing is unavailable. */
      }
    }
    throw error;
  }
}
