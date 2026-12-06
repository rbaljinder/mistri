/** The Worker's `fetch` and `scheduled`: every request to one named, always-on instance. */
import { instanceOf } from './instance.js';
import { DEFAULT_RESTART_TOKEN_ENV, WORKER_VERSION_HEADER } from './options.js';
import { isProbe } from './restart.js';

export interface MistriWorkerOptions {
  /** The Durable Object binding in wrangler.jsonc (`durable_objects.bindings[].name`). */
  binding: string;
  /** The instance's name. One instance: a second needs a shared cache and health-aware routing first. */
  instance: string;
  /** Where the instance runs, fixed the first time the name is used: `enam`, `wnam`, `weur`... Near the database. */
  location?: string;
  /** The secret holding the restart token, as the container's `restartTokenEnv`. Default MISTRI_RESTART_TOKEN. */
  restartTokenEnv?: string;
}

/**
 * `fetch` and `scheduled` for a Worker in front of one always-on mistri container.
 *
 *   fetch      every request goes to the instance as it is; a WebSocket or a streamed response passes through
 *   scheduled  once a minute: starts the instance if a host restart or a rollout stopped it, asking for nothing but
 *              the process (/readyz answers before any App code)
 *
 * The status probe and the tick carry this Worker's version id (the `version_metadata` binding), so a Durable Object
 * still on the previous version learns a newer one is live and resets itself (MistriContainer) instead of waiting out
 * the platform's rollout, which took about five minutes. The probe is stamped only when it carries the restart token,
 * so no visitor can make the object reset; the tick is the Worker's own. Every other request has a client's copy of
 * the header removed, so a stamp the object reads was always put there here.
 */
interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

function defaultEdgeCache(): EdgeCache | undefined {
  return (globalThis as unknown as { caches?: { default?: EdgeCache } }).caches?.default;
}

function isCacheablePublicResponse(response: Response): boolean {
  if (response.status !== 200 || response.headers.has('set-cookie')) return false;
  const cc = response.headers.get('cache-control');
  if (!cc) return false;
  const lower = cc.toLowerCase();
  return lower.includes('public') && !lower.includes('private') && !lower.includes('no-store') && !lower.includes('no-cache');
}

async function fetchWithEdgeCache(
  stub: { fetch(request: Request): Promise<Response> },
  cache: EdgeCache,
  request: Request,
  forwarded: Request,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Response> {
  const hit = await cache.match(request).catch(() => undefined);
  if (hit) return hit;
  const response = await stub.fetch(forwarded);
  if (isCacheablePublicResponse(response)) {
    const stored = cache.put(request, response.clone()).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(stored);
  }
  return response;
}

export function mistriWorker(options: MistriWorkerOptions) {
  const instance = (env: Record<string, unknown>) => instanceOf(env, options.binding, options.instance, options.location);
  return {
    fetch(request: Request, env: Record<string, unknown>, ctx?: { waitUntil?: (promise: Promise<unknown>) => void }): Promise<Response> {
      const stub = instance(env);
      const stamp = isProbe(request, env, options.restartTokenEnv ?? DEFAULT_RESTART_TOKEN_ENV);
      const forwarded = stamp || request.headers.has(WORKER_VERSION_HEADER) ? stamped(request, env, stamp) : request;
      if (isEventStreamRequest(request)) return proxyEventStream(stub, forwarded, request.signal);
      const cache =
        !stamp && request.method === 'GET' && !request.headers.has('authorization') && !request.headers.has('cookie')
          ? defaultEdgeCache()
          : undefined;
      if (!cache) return stub.fetch(forwarded);
      return fetchWithEdgeCache(stub, cache, request, forwarded, ctx);
    },
    async scheduled(_controller: unknown, env: Record<string, unknown>): Promise<void> {
      const base = (env.MISTRI_PUBLIC_URL as string | undefined) ?? 'http://container';
      const answer = await instance(env).fetch(stamped(new Request(new URL('/readyz', base)), env, true));
      if (!answer.ok) console.warn(`/readyz answered ${answer.status}`);
      await answer.body?.cancel().catch(() => {});
    },
  };
}

function isEventStreamRequest(request: Request): boolean {
  if (request.method !== 'GET') return false;
  const accept = request.headers.get('accept');
  if (accept && accept.toLowerCase().includes('text/event-stream')) return true;
  if (!request.url.includes('/api/live') && !request.url.includes('/api/agent-stream')) return false;
  try {
    const pathname = new URL(request.url).pathname;
    return pathname.endsWith('/api/live') || pathname.endsWith('/api/agent-stream');
  } catch {
    return false;
  }
}

/**
 * Forward an SSE request to the Durable Object while bridging edge disconnects:
 * Cloudflare Workers does not propagate `request.signal` across a DO stub RPC automatically,
 * so we tie both `signal` abort and downstream `ReadableStream.cancel()` to an upstream
 * `AbortController` and `reader.cancel()`.
 */
async function proxyEventStream(
  stub: { fetch(request: Request): Promise<Response> },
  request: Request,
  signal?: AbortSignal,
): Promise<Response> {
  const upstream = new AbortController();
  const onAbort = () => upstream.abort();
  if (signal?.aborted) upstream.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  let response: Response;
  try {
    response = await stub.fetch(new Request(request, { signal: upstream.signal }));
  } catch (error) {
    signal?.removeEventListener('abort', onAbort);
    if (upstream.signal.aborted) return new Response(null, { status: 499 });
    throw error;
  }
  if (!response.body) {
    signal?.removeEventListener('abort', onAbort);
    return response;
  }
  const reader = response.body.getReader();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', onAbort);
    signal?.removeEventListener('abort', close);
    upstream.abort();
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    close();
    return new Response(null, { status: 499 });
  }
  signal?.addEventListener('abort', close, { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) {
        controller.close();
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          close();
          controller.close();
          return;
        }
        if (value) controller.enqueue(value);
      } catch {
        close();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      close();
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** The request with this Worker's version id and upload time in WORKER_VERSION_HEADER when `stamp`, and with no such header otherwise. */
function stamped(request: Request, env: Record<string, unknown>, stamp: boolean): Request {
  const headers = new Headers(request.headers);
  const version = env.CF_VERSION_METADATA as { id?: string; timestamp?: string } | undefined;
  if (stamp && version?.id && version.timestamp) headers.set(WORKER_VERSION_HEADER, `${version.id} ${version.timestamp}`);
  else headers.delete(WORKER_VERSION_HEADER);
  return new Request(request, { headers });
}
