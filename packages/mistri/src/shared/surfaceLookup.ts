/** Lightweight runtime lookup for App surfaces, split from parseSurfaces so auth/serve never pulls appPageViews.ts. */
import type { AppDef, AppSurface } from './appModel.js';
import { opensTo } from './appViewRoles.js';

/** The header a headless front end names its surface in, on every request it makes (lowercase, as Node reads it). */
export const SURFACE_HEADER = 'x-mistri-surface';

/** A surface the reader may use by key, or undefined. */
export function surfaceFor(app: Pick<AppDef, 'surfaces' | 'auth'>, roles: readonly string[], key: string): AppSurface | undefined {
  const surface = app.surfaces && Object.hasOwn(app.surfaces, key) ? app.surfaces[key] : undefined;
  return surface && opensTo(surface, roles, app.auth) ? surface : undefined;
}
