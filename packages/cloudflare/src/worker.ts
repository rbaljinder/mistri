/** The Worker's `fetch` and `scheduled`: every request to one named, always-on instance. */
import { instanceOf } from './instance.js';
import { DEFAULT_RESTART_TOKEN_ENV, DRAINING_HEADER, WORKER_VERSION_HEADER } from './options.js';
import { isProbe } from './restart.js';

export interface MistriWorkerOptions {
  /** The Durable Object binding in wrangler.jsonc (`durable_objects.bindings[].name`). */
  binding: string;
  /** Single named instance (backwards-compatible default when `instances` is not set). */
  instance?: string;
  /** Multiple always-on HA instance names behind this Worker; enables affinity routing, failover, and rolling upgrades. */
  instances?: readonly string[];
  /** Optional header name used for deterministic instance affinity (for example `'x-mistri-tenant'` or `'cf-connecting-ip'`). */
  affinityHeader?: string;
  /** HTTP status codes that trigger failover to the next healthy instance (default `[502, 503, 504]`). */
  failoverStatuses?: readonly number[];
  /** Milliseconds an unhealthy or draining instance is cooled down before retrying it (default `15_000`). */
  unhealthyCooldownMs?: number;
  /** Probe instances sequentially in `scheduled()` so rolling upgrades drain one instance at a time (default `true` when multiple instances are configured). */
  rollingUpgrade?: boolean;
  /** Where the instance runs, fixed the first time the name is used: `enam`, `wnam`, `weur`... Near the database. */
  location?: string;
  /** The secret holding the restart token, as the container's `restartTokenEnv`. Default MISTRI_RESTART_TOKEN. */
  restartTokenEnv?: string;
}

/**
 * `fetch` and `scheduled` for a Worker in front of one or more always-on mistri containers.
 *
 *   fetch      routes to the chosen instance (with affinity + health-aware failover across `instances`);
 *              a WebSocket or a streamed response passes through
 *   scheduled  once a minute: starts instances if a host restart or a rollout stopped them, asking for nothing but
 *              the process (/readyz answers before any App code), sequentially when `rollingUpgrade` is enabled
 */
interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

const DEFAULT_FAILOVER_STATUSES: readonly number[] = [502, 503, 504];
const DEFAULT_COOLDOWN_MS = 15_000;
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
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
  send: () => Promise<Response>,
  cache: EdgeCache,
  request: Request,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Response> {
  const hit = await cache.match(request).catch(() => undefined);
  if (hit) return hit;
  const response = await send();
  if (isCacheablePublicResponse(response)) {
    const stored = cache.put(request, response.clone()).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(stored);
  }
  return response;
}

export function mistriWorker(options: MistriWorkerOptions) {
  const pool = options.instances?.length ? [...options.instances] : options.instance ? [options.instance] : [];
  if (!pool.length) throw new Error('mistriWorker requires `instance` or a non-empty `instances` array.');
  const failoverStatuses = new Set(options.failoverStatuses ?? DEFAULT_FAILOVER_STATUSES);
  const cooldownMs = Math.max(0, options.unhealthyCooldownMs ?? DEFAULT_COOLDOWN_MS);
  const rollingUpgrade = options.rollingUpgrade ?? pool.length > 1;
  const unhealthyUntil = new Map<string, number>();
  let rrCursor = 0;

  const stubFor = (env: Record<string, unknown>, name: string) => instanceOf(env, options.binding, name, options.location);

  const orderedCandidates = (request: Request): string[] => {
    if (pool.length === 1) return pool;
    const affinityKey = options.affinityHeader ? request.headers.get(options.affinityHeader) : null;
    const start = affinityKey ? fnv1a(affinityKey) % pool.length : rrCursor++ % pool.length;
    const rotated = [...pool.slice(start), ...pool.slice(0, start)];
    const now = Date.now();
    const healthy: string[] = [];
    const cooling: string[] = [];
    for (const name of rotated) {
      const until = unhealthyUntil.get(name) ?? 0;
      if (until > now) cooling.push(name);
      else healthy.push(name);
    }
    return healthy.length ? [...healthy, ...cooling] : rotated;
  };

  const forwardWithFailover = async (
    env: Record<string, unknown>,
    request: Request,
    forwarded: Request,
    candidates: readonly string[],
    firstStub: { fetch(request: Request): Promise<Response> },
  ): Promise<Response> => {
    if (candidates.length === 1) return firstStub.fetch(forwarded);
    const canRetryMethod = IDEMPOTENT_METHODS.has(request.method.toUpperCase());
    let lastResponse: Response | undefined;
    let lastError: unknown;
    for (let i = 0; i < candidates.length; i += 1) {
      const name = candidates[i]!;
      const hasMore = i + 1 < candidates.length;
      const attemptReq = hasMore && canRetryMethod ? forwarded.clone() : forwarded;
      const stub = i === 0 ? firstStub : stubFor(env, name);
      try {
        const res = await stub.fetch(attemptReq);
        const draining = res.headers.get(DRAINING_HEADER) === '1';
        if ((draining || failoverStatuses.has(res.status)) && hasMore && (draining || canRetryMethod)) {
          if (cooldownMs > 0) unhealthyUntil.set(name, Date.now() + cooldownMs);
          await res.body?.cancel().catch(() => {});
          lastResponse = res;
          continue;
        }
        unhealthyUntil.delete(name);
        return res;
      } catch (error) {
        if (cooldownMs > 0) unhealthyUntil.set(name, Date.now() + cooldownMs);
        lastError = error;
        if (!hasMore || !canRetryMethod) throw error;
      }
    }
    if (lastResponse) return lastResponse;
    throw lastError;
  };

  return {
    fetch(request: Request, env: Record<string, unknown>, ctx?: { waitUntil?: (promise: Promise<unknown>) => void }): Promise<Response> {
      const stamp = isProbe(request, env, options.restartTokenEnv ?? DEFAULT_RESTART_TOKEN_ENV);
      const forwarded = stamp || request.headers.has(WORKER_VERSION_HEADER) ? stamped(request, env, stamp) : request;
      const candidates = orderedCandidates(request);
      const firstStub = stubFor(env, candidates[0]!);
      if (isEventStreamRequest(request)) {
        return proxyEventStream(firstStub, forwarded, request.signal);
      }
      const cache =
        !stamp && request.method === 'GET' && !request.headers.has('authorization') && !request.headers.has('cookie')
          ? defaultEdgeCache()
          : undefined;
      const send = () => forwardWithFailover(env, request, forwarded, candidates, firstStub);
      if (!cache) return send();
      return fetchWithEdgeCache(send, cache, request, ctx);
    },
    async scheduled(_controller: unknown, env: Record<string, unknown>): Promise<void> {
      const base = (env.MISTRI_PUBLIC_URL as string | undefined) ?? 'http://container';
      const probeOne = async (name: string) => {
        const answer = await stubFor(env, name).fetch(stamped(new Request(new URL('/readyz', base)), env, true));
        if (!answer.ok) {
          console.warn(`/readyz on ${name} answered ${answer.status}`);
          if (cooldownMs > 0) unhealthyUntil.set(name, Date.now() + cooldownMs);
        } else {
          unhealthyUntil.delete(name);
        }
        await answer.body?.cancel().catch(() => {});
      };
      if (rollingUpgrade) {
        for (const name of pool) await probeOne(name);
      } else {
        await Promise.all(pool.map(probeOne));
      }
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
