/** The Container class a mistri App runs in on Cloudflare (MistriContainer). */
import { Container } from '@cloudflare/containers';
import { containerEnv } from './env.js';
import {
  DEFAULT_RESTART_TOKEN_ENV,
  DEFAULT_STARTUP_MS,
  DEFAULT_PORT,
  DRAINING_HEADER,
  WORKER_VERSION_HEADER,
  type MistriContainerOptions,
} from './options.js';
import { isProbe, isRestart } from './restart.js';

/** The runtime's handle on the container, as far as the pin reads it. */
interface Runtime {
  images?: Record<string, unknown>;
  running?: boolean;
  /* `image` is empty while the container starts or after the Durable Object was restored; read, never compared to decide. */
  inspect?(): Promise<{ image?: string }>;
  start(options: Record<string, unknown>): unknown;
  getTcpPort?(port: number): { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
}

interface Storage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

interface State {
  container?: Runtime;
  storage?: Storage;
  abort?(reason?: string): void;
}

/** What the container was started with: the Durable Object records it, since a running container keeps its startup image and env. */
interface Started {
  image: string | null;
  deployId: string | null;
  instanceType: string | null;
  at: string;
}

const STARTED_KEY = 'mistri:started';
const RESET_KEY = 'mistri:reset-at';
/** The least between two self-resets: an object the platform starts again on its old version is not reset in a loop. */
const RESET_GAP_MS = 30_000;
/** The least between two replacements: a start that does not take is retried by the next tick, not in a loop. */
const REPLACE_GAP_MS = 60_000;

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
 * The Container class a mistri App runs in, with what a field deployment learned the hard way:
 *
 * - always on: the instance never sleeps on inactivity (jobs, effects, mail and live sync run between requests);
 * - patient startup: mistri listens only after its startup checks, and the class waits 20 s for the port by default,
 *   which turned every request during a start into a 500;
 * - an optional pin of the image and instance type at each start, for an account whose container applications are
 *   created by the Durable Object;
 * - a self-upgrade: under the `durable_object` scheduling policy `wrangler deploy` rolls nothing out and a running
 *   container keeps its startup image and env, so the Durable Object records what it started the container with and, on
 *   a request or the Worker's tick, replaces a healthy container whose image, deploy id or instance type is not what
 *   this Worker version wants (at most one replacement per minute; a container still starting is left alone);
 * - a self-reset: the platform moves a running Durable Object onto a new Worker version eventually (about five minutes
 *   here), so when the Worker's probe or tick names a newer version than this object's own, the object aborts (at most
 *   once per 30 seconds) and the platform starts it again on the version that is live;
 * - a token-gated status probe (isProbe) and restart (isRestart), the manual fallback;
 * - the Worker's named vars and secrets handed to the container, and its start, stop and error logged.
 *
 * Configure by overriding the static `options`:
 *
 *   export class App extends MistriContainer {
 *     static override options = { vars: ['MISTRI_PUBLIC_URL'], secrets: ['BETTER_AUTH_SECRET'] };
 *   }
 */
export class MistriContainer extends Container<Record<string, unknown>> {
  static options: MistriContainerOptions = {};

  defaultPort = DEFAULT_PORT;
  sleepAfter = '5m';
  /* PostgreSQL, SMTP and a model API are outbound. */
  enableInternet = true;
  /* Startup only waits for the port to answer; /healthz opens no database. */
  pingEndpoint = 'localhost/healthz';

  private readonly settings: MistriContainerOptions;
  private readonly workerEnv: Record<string, unknown>;
  private readonly runtime: Runtime | undefined;
  private readonly storage: Storage | undefined;
  private readonly object: State;
  private recorded: Started | null | undefined;
  private replacing = false;
  private draining = false;
  private versionMatched = false;
  private lastReplace = Number.NEGATIVE_INFINITY;
  private activeRequests = 0;
  private activeStreams = 0;
  private readonly activeStreamControllers = new Set<AbortController>();

  constructor(ctx: State, env: Record<string, unknown>) {
    super(ctx as never, env);
    const settings = (new.target as typeof MistriContainer).options;
    this.settings = settings;
    this.workerEnv = env;
    this.runtime = ctx.container;
    this.storage = ctx.storage;
    this.object = ctx;
    this.defaultPort = settings.port ?? DEFAULT_PORT;
    if (settings.sleepAfter) this.sleepAfter = settings.sleepAfter;
    const runtime = ctx.container;
    if (runtime && settings.image && settings.instanceType) {
      const { image, instanceType } = settings;
      /* `container` is the class's own handle on ctx.container; every use but start passes through unchanged. */
      (this as unknown as { container: Runtime }).container = new Proxy(runtime, {
        get(target, key) {
          if (key === 'start')
            return (options: Record<string, unknown>) =>
              target.start({ ...options, image: target.images?.[image], instance: instanceType });
          const value: unknown = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    this.envVars = containerEnv(settings, env);
  }

  override async onActivityExpired(): Promise<void> {
    if (this.settings.alwaysOn === false) await super.onActivityExpired();
  }

  /** What this Worker version wants the container to be started with. */
  private desired(): Omit<Started, 'at'> {
    const image = this.settings.image ? this.runtime?.images?.[this.settings.image] : undefined;
    const deployId = this.workerEnv.MISTRI_DEPLOY_ID;
    return {
      image: image == null ? null : String(image),
      deployId: typeof deployId === 'string' && deployId !== '' ? deployId : null,
      instanceType: this.settings.instanceType ?? null,
    };
  }

  private async startedWith(): Promise<Started | null> {
    if (this.recorded === undefined) this.recorded = ((await this.storage?.get(STARTED_KEY)) as Started | undefined) ?? null;
    return this.recorded;
  }

  private async waitForDrain(maxMs: number): Promise<void> {
    if (maxMs <= 0 || this.activeRequests <= 0) return;
    const deadline = Date.now() + maxMs;
    while (this.activeRequests > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
    }
  }

  /**
   * Replace a healthy container that was started with something else than this Worker version wants. The container is
   * not restarted here: after the stop, the request in hand (or the next one) starts it with this version's image and
   * env. A container with no record was started before the Durable Object kept one, so it is replaced once.
   */
  private async upgrade(): Promise<void> {
    if (
      (this.versionMatched && this.recorded !== undefined) ||
      this.replacing ||
      !this.runtime?.running ||
      Date.now() - this.lastReplace < REPLACE_GAP_MS
    )
      return;
    const want = this.desired();
    if (want.image === null && want.deployId === null) {
      this.versionMatched = true;
      return;
    }
    this.replacing = true;
    try {
      const had = await this.startedWith();
      const differs =
        had === null ||
        (want.deployId !== null && had.deployId !== want.deployId) ||
        (want.image !== null && had.image !== want.image) ||
        (want.instanceType !== null && had.instanceType !== want.instanceType);
      if (!differs) {
        this.versionMatched = true;
        return;
      }
      if ((await this.getState()).status !== 'healthy') return;
      this.draining = true;
      const drainMs = this.settings.upgradeDrainMs ?? 0;
      if (drainMs > 0) await this.waitForDrain(drainMs);
      for (const controller of [...this.activeStreamControllers]) {
        try {
          controller.abort();
        } catch {
          /* ignore already-aborted stream controller */
        }
      }
      this.activeStreamControllers.clear();
      this.lastReplace = Date.now();
      this.versionMatched = false;
      console.log(`mistri container replaced: started with ${had?.deployId ?? 'unrecorded'}, wanted ${want.deployId ?? want.image}`);
      await this.destroy();
    } finally {
      this.draining = false;
      this.replacing = false;
    }
  }

  private async report(request?: Request): Promise<Response> {
    const running = this.runtime?.running === true;
    let image: string | null = null;
    try {
      image = (await this.runtime?.inspect?.())?.image || null;
    } catch {
      /* A runtime without inspect, or one that refuses while the container starts, reports no image. */
    }
    const had = await this.startedWith();
    const { image: wantImage, deployId } = this.desired();
    const version = (this.workerEnv.CF_VERSION_METADATA as { id?: string } | undefined)?.id;
    const includeDetail =
      this.draining ||
      this.activeRequests > 0 ||
      this.activeStreams > 0 ||
      (request ? new URL(request.url).searchParams.get('detail') === '1' : false);
    const body = {
      workerVersion: version ?? null,
      desired: { image: wantImage, deployId },
      startedWith: had ? { image: had.image, deployId: had.deployId, at: had.at } : null,
      container: { running, image },
      ...(includeDetail
        ? {
            activeRequests: this.activeRequests,
            activeStreams: this.activeStreams,
            draining: this.draining,
          }
        : {}),
    };
    return Response.json(body, {
      headers: {
        'x-mistri-active-requests': String(this.activeRequests),
        'x-mistri-active-streams': String(this.activeStreams),
        ...(this.draining ? { [DRAINING_HEADER]: '1' } : {}),
      },
    });
  }

  /**
   * Abort this Durable Object when the Worker in front of it runs a newer version: the next request finds it started
   * again on the live version, whose upgrade() then replaces the container. The time of the reset is stored first, so
   * an object the platform starts again on its old version is reset at most once per RESET_GAP_MS.
   */
  private async resetIfBehind(request: Request): Promise<void> {
    const [live, liveAt] = (request.headers.get(WORKER_VERSION_HEADER) ?? '').split(' ');
    const own = this.workerEnv.CF_VERSION_METADATA as { id?: string; timestamp?: string } | undefined;
    if (!live || !liveAt || !own?.id || !own.timestamp || live === own.id || typeof this.object.abort !== 'function') return;
    /* Only a newer Worker: during a split rollout an older one also stamps, and must not reset the newer object. */
    if (!(Date.parse(liveAt) > Date.parse(own.timestamp))) return;
    const last = Number((await this.storage?.get(RESET_KEY)) ?? 0);
    if (Date.now() - last < RESET_GAP_MS) return;
    await this.storage?.put(RESET_KEY, Date.now());
    console.log(`mistri durable object reset: running Worker version ${own.id}, the Worker in front runs ${live}`);
    this.object.abort(`Worker version ${live} is live`);
  }

  override async fetch(request: Request): Promise<Response> {
    await this.resetIfBehind(request);
    const tokenEnv = this.settings.restartTokenEnv ?? DEFAULT_RESTART_TOKEN_ENV;
    if (isRestart(request, this.workerEnv, tokenEnv)) {
      this.versionMatched = false;
      await this.destroy();
      return new Response('stopped; the next request starts it again\n');
    }
    const probe = isProbe(request, this.workerEnv, tokenEnv);
    if (this.draining && !probe) {
      return new Response('container draining; retry on another instance\n', {
        status: 503,
        headers: { [DRAINING_HEADER]: '1', 'retry-after': '1' },
      });
    }
    try {
      await this.upgrade();
    } catch (error) {
      console.error('mistri container upgrade failed', error);
    }
    if (probe) return this.report(request);
    const maxActive = this.settings.maxActiveRequests;
    if (maxActive !== undefined && maxActive > 0 && this.activeRequests >= maxActive) {
      return new Response('container busy; retry later\n', {
        status: 503,
        headers: { 'retry-after': '1' },
      });
    }
    if (isEventStreamRequest(request) && typeof this.runtime?.getTcpPort === 'function') {
      return this.proxyEventStreamToContainer(request);
    }
    this.activeRequests += 1;
    try {
      return await super.fetch(request);
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    }
  }

  /**
   * Proxy an SSE request directly to the container TCP port with an `AbortController`
   * tied to both `request.signal` and downstream `ReadableStream.cancel()`.
   * `@cloudflare/containers`'s default `containerFetch()` pipes `res.body` through an
   * `IdentityTransformStream` without aborting `tcpPort.fetch()`, leaving idle SSE
   * sockets open in the container after the browser navigates away.
   */
  private async proxyEventStreamToContainer(request: Request): Promise<Response> {
    if (this.runtime?.running !== true || (await this.getState()).status !== 'healthy') {
      await this.startAndWaitForPorts(this.defaultPort);
    }
    const tcpPort = this.runtime!.getTcpPort!(this.defaultPort);
    const upstream = new AbortController();
    const signal = request.signal;
    const onAbort = () => upstream.abort();
    if (signal?.aborted) {
      upstream.abort();
      return new Response(null, { status: 499 });
    }
    this.activeStreams += 1;
    this.activeStreamControllers.add(upstream);
    let released = false;
    const releaseStream = () => {
      if (released) return;
      released = true;
      this.activeStreamControllers.delete(upstream);
      this.activeStreams = Math.max(0, this.activeStreams - 1);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const headers = new Headers(request.headers);
    headers.set('connection', 'close');
    const containerUrl = request.url.replace(/^https:/, 'http:');
    if (typeof (this as unknown as { renewActivityTimeout?: () => void }).renewActivityTimeout === 'function') {
      (this as unknown as { renewActivityTimeout: () => void }).renewActivityTimeout();
    }
    let res: Response;
    try {
      res = await tcpPort.fetch(containerUrl, new Request(request, { headers, signal: upstream.signal }));
    } catch (error) {
      signal?.removeEventListener('abort', onAbort);
      releaseStream();
      if (upstream.signal.aborted) return new Response(null, { status: 499 });
      throw error;
    }
    if (!res.body) {
      signal?.removeEventListener('abort', onAbort);
      releaseStream();
      return res;
    }
    const reader = res.body.getReader();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', close);
      releaseStream();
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
    return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  override startAndWaitForPorts(...args: Parameters<Container['startAndWaitForPorts']>): Promise<void> {
    const [portsOrArgs, cancellation, start] = args;
    const patient = { instanceGetTimeoutMS: 60_000, portReadyTimeoutMS: this.settings.startupTimeoutMs ?? DEFAULT_STARTUP_MS };
    if (portsOrArgs !== undefined && typeof portsOrArgs === 'object' && !Array.isArray(portsOrArgs))
      return super.startAndWaitForPorts({ ...portsOrArgs, cancellationOptions: { ...patient, ...portsOrArgs.cancellationOptions } });
    return super.startAndWaitForPorts(portsOrArgs, { ...patient, ...cancellation }, start);
  }

  override async onStart(): Promise<void> {
    console.log('mistri container started');
    const want = this.desired();
    this.recorded = { ...want, at: new Date().toISOString() };
    this.versionMatched = true;
    await this.storage?.put(STARTED_KEY, this.recorded);
  }

  override onStop(params: { exitCode?: number; reason?: string }): void {
    this.versionMatched = false;
    console.warn(`mistri container stopped: exit ${params.exitCode ?? '?'} (${params.reason ?? 'no reason'})`);
  }

  override onError(error: unknown): unknown {
    console.error('mistri container error', error);
    throw error;
  }
}
