/** A headless App's request that names no surface, found where its App is resolved: answered 403 `{ code: 'surface' }` (server.ts). */
export class SurfaceRefused extends Error {
  readonly code = 'surface';
}
