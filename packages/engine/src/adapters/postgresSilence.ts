/**
 * A PostgreSQL connection whose server has stopped answering, noticed by this process instead of by the kernel.
 *
 * TCP keepalive (postgresValues.ts) finds a dead peer on a socket that is quiet. It does nothing for one that still
 * has bytes of its own unacknowledged: the statement just sent to a peer the network dropped without a reset is
 * retransmitted until the operating system gives up, about 16 minutes on Linux, and the command that sent it waits
 * the whole of it (a field report: two such stalls in one seed, which cancelled a deploy). Node cannot set the
 * socket's own limit (TCP_USER_TIMEOUT), so the wait is watched here.
 *
 * What is watched is silence, not a statement's age: with a statement outstanding, nothing read from the server and
 * nothing new written to it for `silenceMs`. A server that is running a statement answers within the statement cap
 * the pool set on it, and a pipelined batch is answered statement by statement, so a live server is never silent
 * past the cap however long the batch; a statement's own time is the server's to cap (statement_timeout), which
 * says what happened to it. Past the silence the socket is destroyed with the error the kernel would have raised
 * much later (ETIMEDOUT): every statement on it fails as a lost connection does, a write among them with its
 * outcome unknown, and the pool dials another.
 */
import type { PgQuery } from './postgresPool.js';
import { watchSocketSilence, type SilenceStream } from './socketSilence.js';

/** What of a node-postgres client this reads: its socket, and whether a statement is waiting on the server. */
interface Watched {
  connection?: {
    stream?: SilenceStream;
  };
  _getActiveQuery?(): unknown;
  _activeQuery?: unknown;
}

/**
 * Watch `client` for a server gone silent. Nothing is installed on a client that does not show its socket and its
 * active statement as node-postgres does (a test's fake, another driver): it keeps the kernel's wait, as before.
 * Returns whether the watch was installed.
 */
export function watchSilence(client: PgQuery, silenceMs: number, now: () => number = () => performance.now()): boolean {
  const watched = client as unknown as Watched;
  const asks = typeof watched._getActiveQuery === 'function' || '_activeQuery' in watched;
  if (!asks) return false;
  const waiting = () => Boolean(typeof watched._getActiveQuery === 'function' ? watched._getActiveQuery() : watched._activeQuery);
  return watchSocketSilence(watched.connection?.stream, waiting, silenceMs, now);
}
