/**
 * The HTTP server every product's dispatcher listens on: a `node:http`
 * server with the request's span, the baseline headers, the address read
 * through the mounts, the orchestrator's probes, and the error-to-status
 * mapping the tests pin — and, in the middle, the product's own answer
 * (`Answering`). The database browser's server (browserServer.ts) and the
 * App framework's (server.ts) are each this, with what their product adds.
 *
 * Kept whole rather than rebuilt per product, for the reason `createApp`
 * was pulled out of `main` in the first place: a wiring a product wrote for
 * itself would be the one its tests prove, and the shared parts — what a
 * malformed target is answered with, what an error's status is, which
 * requests a close waits for — would agree only by convention.
 */
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { SOURCE_CLIENT, attachDevClient } from '../devclient.js';
import { applyServerTimeouts } from '../serverTimeouts.js';
import { Refusal, WriteConflict } from '../../adapters/adapter.js';
import { HttpSourceError } from '../../adapters/http/egress.js';
import { isPoolBusy } from '../../adapters/poolMetrics.js';
import { AppAccessDenied } from '../columnGrants.js';
import { wrongTypeValue } from '../constraints.js';
import type { RequestDiagnostics } from '../operations/diagnostics.js';
import { PathError } from '../../shared/view.js';
import { inward, type AddressMount } from '../../shared/mount.js';
import { ERROR_CLAIM_HEADER } from '../../shared/retry.js';
import { arrivedUrls } from './context.js';
import { probe, type ReadyAnswer } from './probes.js';
import { reportRefusal } from './refusalReport.js';
import { HttpError, send, sendBusy } from './reply.js';
import { routedPath, servedApp, traceRequest } from './traceRequest.js';
import { tracing } from '../../adapters/telemetry/trace.js';
import { frontDoor } from './frontDoor.js';
import type { Bound } from './trust.js';
import { timeRequests } from '../../adapters/telemetry/serverTiming.js';

/** True for clean normalized origin-form paths (no query, hash, percent-encoding, dot-segments, or non-ASCII)
 *  where WHATWG `new URL(raw, 'http://localhost').pathname` is guaranteed to equal `raw` unchanged. */
function isSimpleOriginPath(raw: string): boolean {
  const len = raw.length;
  if (len === 0 || raw.charCodeAt(0) !== 47 /* '/' */) return false;
  let prevSlash = true;
  for (let i = 1; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c === 47 /* '/' */) {
      if (prevSlash) return false; // '//'
      prevSlash = true;
      continue;
    }
    if (c === 46 /* '.' */ && prevSlash) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : 47;
      if (next === 47) return false; // '/./' or trailing '/.'
      if (next === 46 && (i + 2 >= len || raw.charCodeAt(i + 2) === 47)) return false; // '/../' or trailing '/..'
    }
    prevSlash = false;
    // Reject control chars, spaces, '?', '#', '%', '\', '"', '<', '>', '`', '{', '|', '}', '^', non-ASCII
    if (
      c <= 0x20 ||
      c >= 0x7f ||
      c === 63 /* '?' */ ||
      c === 35 /* '#' */ ||
      c === 37 /* '%' */ ||
      c === 92 /* '\\' */ ||
      c === 34 /* '"' */ ||
      c === 60 /* '<' */ ||
      c === 62 /* '>' */ ||
      c === 94 /* '^' */ ||
      c === 96 /* '`' */ ||
      c === 123 /* '{' */ ||
      c === 124 /* '|' */ ||
      c === 125 /* '}' */
    ) {
      return false;
    }
  }
  return true;
}

/* From source, Vite's modules are addressed from the root whatever the base
   (devclient.ts): its own paths and the client's files, never a page, the
   API or the host modules. */
const devModule = (path: string) =>
  !/^\/(?:api|_mistri)(?:\/|$)/.test(path) && (/^\/(?:@|node_modules\/)/.test(path) || /\.[A-Za-z0-9]+$/.test(path));

/**
 * The request read through the server's mounts (shared/mount.ts): the base
 * path taken off `req.url`, which the static files, the App API and Better
 * Auth read, and the address turned to its inside form on `url`, which every
 * route reads. False when it was answered: an address outside the base, or
 * an App's id where it is mounted under another name, names nothing.
 */
export function routeAddress(req: IncomingMessage, res: ServerResponse, url: URL, mount: AddressMount): boolean {
  if (mount.base) {
    const under = url.pathname === mount.base || url.pathname.startsWith(`${mount.base}/`);
    if (!under) {
      if (SOURCE_CLIENT && devModule(url.pathname)) return true;
      res
        .writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        .end(`Not found: this server is served under ${mount.base}.\n`);
      return false;
    }
    arrivedUrls.set(req, req.url ?? '/');
    req.url = (url.pathname.slice(mount.base.length) || '/') + url.search;
  }
  const inside = inward(mount, url.pathname);
  if (inside === undefined) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('Not found.\n');
    return false;
  }
  url.pathname = inside;
  return true;
}

/** The requests a server is still answering that its close waits for (`Answering.drains`). */
export const commandOperations = new WeakMap<Server, Set<Promise<void>>>();

/** What every server is given, whatever its product: where it listens, and the operator's meters. */
export interface Listening {
  /**
   * Read on every request instead of copied, so a caller listening on port 0
   * can fill the port in once the kernel has chosen one. That matters because
   * `doorRefusal` compares the `Host` header against it, and a bound record
   * that disagrees with the socket refuses every write.
   */
  readonly bound: Bound;
  readonly diagnostics?: RequestDiagnostics;
  /** Whether the server should take traffic now: false while it starts, reloads its policy or shuts down (`/readyz`). */
  readonly ready?: () => ReadyAnswer;
  /** A suite owns the source client and HMR at its shared listener. */
  readonly sourceClient?: false;
  /** A suite must drain even disconnected form submissions before closing its App registry. */
  readonly drainRequests?: true;
}

/** A product's part of the server: its addresses, its answer, and the failures it says in its own words. */
export interface Answering {
  /** Where requests are served (shared/mount.ts), read per request. */
  mount(): AddressMount;
  /** Before the base path is read: a document whose address follows the origin, not the base. True when answered. */
  outside?(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  /** Which App the request is for, as far as its address says, for its span. */
  served?(url: URL): string | undefined;
  /** Zero-URL fast path for clean origin-form paths (no query/base) after probes. True or Promise when answered. */
  aheadFast?(req: IncomingMessage, res: ServerResponse, pathname: string, mount: AddressMount): boolean | Promise<void>;
  /** After the probes and before any door: what no product's door holds. True or Promise when answered. */
  ahead?(req: IncomingMessage, res: ServerResponse, url: URL, mount: AddressMount): boolean | Promise<void>;
  /** The request itself. */
  answer(req: IncomingMessage, res: ServerResponse, url: URL, mount: AddressMount): Promise<void>;
  /** A failure the product answers in a shape of its own (a command's outcome). True when answered; asked first. */
  failed?(error: Error, req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  /** The status of a failure the engine has no status for, where the product has one. */
  status?(error: Error): number | undefined;
  /** A failure's body in the product's own words (an App's, which never says a driver's). True when answered. */
  said?(error: Error, req: IncomingMessage, res: ServerResponse, status: number): boolean;
  /** Whether a close waits for this request's answer. */
  drains?(url: URL): boolean;
}

/**
 * A failure's status. A path that does not resolve is the caller's mistake,
 * not the server's, and a 500 would have the client report it as an outage
 * rather than as the typo it is. Same for anything that named its own status
 * on the way up.
 */
function statusOf(err: Error, answering: Answering): number {
  if (err instanceof HttpError) return err.status;
  if (err instanceof AppAccessDenied) return 403;
  const own = answering.status?.(err);
  if (own !== undefined) return own;
  if (err instanceof WriteConflict) return 409;
  /* A path that does not resolve, an adapter that will not carry out the
     request and a value its column cannot hold (words searched in a number)
     are all the caller's mistake, and a 500 tells them to go and look at the
     server. */
  if (err instanceof PathError || err instanceof Refusal || wrongTypeValue(err)) return 400;
  // An API behind an HTTP connection failed; this server did not.
  if (err instanceof HttpSourceError) return 502;
  return 500;
}

/** The server, wired but not listening. */
export function listen(options: Listening, answering: Answering): Server {
  const pending = new Set<Promise<void>>();
  const track = (op: Promise<void>) => {
    pending.add(op);
    void op.finally(() => pending.delete(op));
  };
  /* The span of each request (traceRequest.ts) names its route from the
     address after routeAddress has read it inward, never as the browser
     spelled it: under a base path or a root mount it is the same route. */
  const server = frontDoor(
    {
      /* Its pool checkouts wait in line as its client's until its session names the account
         (adapters/poolAdmission.ts, http/door.ts). */
      trustedProxies: () => options.bound.trustedProxies,
      diagnostics: options.diagnostics,
      around: (req, res, run) => traceRequest(req, res, run),
    },
    (req, res) => {
      const rawUrl = req.url ?? '/';
      const mount = answering.mount();
      // Zero-URL fast path for clean origin-form paths (no base path, no query, no tracing, not /.well-known/)
      // answering probes and synchronous aheadFast handlers without allocating a WHATWG URL object.
      if (!mount.base && !tracing() && isSimpleOriginPath(rawUrl) && !rawUrl.startsWith('/.well-known/')) {
        if (probe(req, res, rawUrl, options.ready)) return;
        const inside = inward(mount, rawUrl);
        if (inside !== undefined) {
          if (inside !== rawUrl && probe(req, res, inside, options.ready)) return;
          const fast = answering.aheadFast?.(req, res, inside, mount);
          if (fast) {
            if (fast !== true) track(fast);
            return;
          }
        }
      }

      // Node accepts request targets that URL cannot parse. Refuse them before
      // dispatch, and reuse this parse in error mapping and drain tracking too.
      let url: URL;
      try {
        url = new URL(rawUrl, 'http://localhost');
      } catch {
        return void send(res, 400, { error: 'Invalid request target.' });
      }
      if (answering.outside?.(req, res, url)) {
        if (tracing()) routedPath(req, url.pathname);
        return;
      }
      // An address outside the base, or an App's id where it is not mounted, names no route: its span says so.
      if (!routeAddress(req, res, url, mount)) {
        if (tracing()) routedPath(req, undefined);
        return;
      }
      if (tracing()) {
        routedPath(req, url.pathname);
        if (answering.served) servedApp(req, answering.served(url));
      }
      // The orchestrator's probes, before any door: they are no product's.
      if (probe(req, res, url.pathname, options.ready)) return;
      const ahead = answering.ahead?.(req, res, url, mount);
      if (ahead) {
        if (ahead !== true) track(ahead);
        return;
      }
      const operation = answering.answer(req, res, url, mount).catch((err: Error) => {
        if (answering.failed?.(err, req, res, url)) return;
        /* The client left: its request was cut off mid-body, or it closed the
         socket before the answer, and what failed was the read it no longer
         waits for. Nobody can be answered and nothing went wrong on this
         side, so it is not a 500 on the operator's terminal: the request's
         span still says it was aborted (traceRequest.ts). */
        if (clientLeft(req, res, err)) {
          res.destroy();
          return;
        }
        /* The pool had no connection to give within its budget: the server is
         busy, which is neither the caller's mistake nor a failure, and a 500
         after ten seconds said both. Answered now, with when to come back. */
        if (isPoolBusy(err) && !res.headersSent) {
          reportRefusal(req, 503, 'server_busy', err.message, err);
          return sendBusy(res, {}, false, err);
        }
        const status = statusOf(err, answering);
        if (err instanceof HttpSourceError && !res.headersSent) {
          // A downstream HTTP source failed, not this server: unclaim so upstream callers do not amplify retries.
          res.setHeader(ERROR_CLAIM_HEADER, 'unclaimed');
          if (err.retryAfterMs !== undefined && err.retryAfterMs > 0) {
            res.setHeader('retry-after', String(Math.max(1, Math.ceil(err.retryAfterMs / 1_000))));
          }
        }
        if (answering.said?.(err, req, res, status)) return;
        reportRefusal(req, status, undefined, err.message, err);
        send(res, status, { error: err.message });
      });
      if (options.drainRequests || answering.drains?.(url)) {
        pending.add(operation);
        void operation.finally(() => pending.delete(operation));
      }
    },
  );
  commandOperations.set(server, pending);
  if (SOURCE_CLIENT && options.sourceClient !== false) attachDevClient(server);
  /* Explicit, rather than Node's defaults; serverTimeouts.ts says why. */
  /* Outermost, so a request's timing covers every listener above (serverTiming.ts); nothing when off. */
  timeRequests(server);
  applyServerTimeouts(server);
  return server;
}

/** Whether a request failed only because its client went away. */
function clientLeft(req: IncomingMessage, res: ServerResponse, error: unknown): boolean {
  if (res.headersSent) return false;
  const gone = req.destroyed || res.destroyed || res.writableEnded;
  const code = (error as { code?: unknown } | null)?.code;
  const stopped =
    error instanceof Error &&
    (error.name === 'StatementStopped' || error.name === 'AbortError' || (error.message === 'aborted' && code === 'ECONNRESET'));
  return gone && (stopped || code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE');
}
