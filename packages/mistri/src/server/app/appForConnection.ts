/**
 * Pure connection-to-App matching leaf: extracted from `apps.ts` so startup
 * modules (`appSearchRuntime.ts`, `cli/apps.ts`) do not pull the full source
 * App loader graph into `serve-core`.
 */
import type { LoadedApp } from './apps.js';

/**
 * Which app answers for this connection: the one naming it (by id or
 * name), or the single unscoped app that answers for everyone. Pure, so
 * the picking rule is a test rather than a request.
 */
export function appForConnection<T extends { app: LoadedApp }>(
  hosts: T[],
  connectionId: string,
  connectionName: string | undefined,
): T | undefined {
  return hosts.find((h) => {
    const scope = h.app.app.connection;
    if (!scope) return hosts.length === 1;
    return scope === connectionId || scope === connectionName;
  });
}
