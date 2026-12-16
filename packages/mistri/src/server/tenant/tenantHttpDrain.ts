import type { IncomingMessage, Server } from 'node:http';
import { closeTenantServices } from './tenantRetirement.js';

/** An HTTP host owns accepted requests through the handler's finally block,
 * even if the socket has gone away. Only shutdown needs a promise to wait on. */
export class TenantHttpRequests {
  private readonly active = new Set<IncomingMessage>();
  private drained?: () => void;

  accept(request: IncomingMessage): void {
    this.active.add(request);
  }

  finish(request: IncomingMessage): void {
    this.active.delete(request);
    if (!this.active.size) this.drained?.();
  }

  /** Capture the listener before callers receive the server. tenantRetirement
   * invokes this drain once, alongside the other admission stops. */
  drain(
    server: Server,
    options: {
      endStreams?: () => void;
      interrupt?: () => Error;
      afterRequests?: () => Promise<void>;
      graceMs?: number;
    } = {},
  ) {
    const close = server.close.bind(server);
    return async () => {
      const stopped = new Promise<void>((resolve, reject) =>
        close((error) => {
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        }),
      );
      void stopped.catch(() => {});
      await closeTenantServices([
        options.endStreams,
        async () => {
          for (const request of this.active) if (!request.complete) request.destroy(options.interrupt?.());
          if (this.active.size)
            await new Promise<void>((resolve) => {
              this.drained = resolve;
            });
        },
        options.afterRequests,
        async () => {
          if (options.graceMs === undefined) return stopped;
          server.closeIdleConnections();
          const grace = setTimeout(() => server.closeAllConnections(), options.graceMs);
          try {
            await stopped;
          } finally {
            clearTimeout(grace);
          }
        },
      ]);
    };
  }
}
