/**
 * Generic dead-socket silence watchdog for any database driver whose client
 * exposes a Node stream (`net.Socket` / `tls.TLSSocket`) and a way to tell
 * whether a statement is currently waiting on the server.
 *
 * TCP keepalive detects a dead peer on a quiet socket, not one with unacked
 * bytes in flight (Linux TCP retransmit timeout is ~16 minutes). Watching
 * silence while a statement is in flight destroys the wedged socket with
 * `ETIMEDOUT` shortly after the server's statement cap expires, so the pool
 * dials a fresh connection instead of stalling for a quarter of an hour.
 */

/** Minimal Node socket surface required to watch for silent stalls. */
export interface SilenceStream {
  readonly bytesWritten?: number;
  readonly destroyed?: boolean;
  on?(event: 'data' | 'close', listener: () => void): unknown;
  destroy?(error?: Error): unknown;
}

/**
 * Watch `stream` for a server gone silent while `isWaiting()` is true.
 * Returns whether the watch was installed (false when the stream lacks `on` or
 * `destroy`, such as on an in-memory mock).
 */
export function watchSocketSilence(
  stream: SilenceStream | undefined,
  isWaiting: () => boolean,
  silenceMs: number,
  now: () => number = () => performance.now(),
): boolean {
  if (!stream || typeof stream.on !== 'function' || typeof stream.destroy !== 'function') return false;
  let heard = now();
  let written = stream.bytesWritten ?? 0;
  stream.on('data', () => {
    heard = now();
  });
  /* Checked a few times within the window, so the connection goes within a quarter of it past the limit. The timer
     never holds the process open, and ends with the socket. */
  const timer = setInterval(
    () => {
      if (stream.destroyed) return clearInterval(timer);
      const sent = stream.bytesWritten ?? 0;
      if (sent !== written || !isWaiting()) {
        written = sent;
        heard = now();
        return;
      }
      if (now() - heard < silenceMs) return;
      clearInterval(timer);
      stream.destroy!(
        Object.assign(
          new Error(`Connection terminated: the server said nothing for ${Math.round(silenceMs)} ms with a statement waiting on it.`),
          { code: 'ETIMEDOUT' },
        ),
      );
    },
    Math.max(50, Math.min(5_000, Math.floor(silenceMs / 4))),
  );
  timer.unref?.();
  stream.on('close', () => clearInterval(timer));
  return true;
}
