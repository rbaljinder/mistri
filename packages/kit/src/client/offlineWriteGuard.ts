/**
 * Pure write-eligibility guard for the PWA offline sync queue (`transport.ts`).
 *
 * Kept out of `transport.ts`'s export surface so the embedded transport seam
 * (`packages/mistri/src/embed/seams/transport.ts`) continues to mirror the exact
 * single-export `{ fetchServer }` contract.
 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const NEVER_QUEUE_API = /(?:^|\/)api\/(?:auth(?:\/|$)|session(?:\/|$)|whoami(?:\/|$)|[^/]*token[^/]*(?:\/|$))/i;
const QUEUEABLE_WRITE_API =
  /(?:^|\/)api\/(?:update|insert|commands\/(?:execute|draft|proposals\/(?:approve|dismiss)|provenance\/confirm)|forms\/[^/]+|record-flows\/start)(?:\/|$)/;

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
