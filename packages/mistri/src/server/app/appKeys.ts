/* Every key a loaded App has, for startup and auth capture (evidence.ts tenantOptions). Held in a leaf module so
   runtime callers (auth.ts, etc.) do not statically import the source App loader/linter (apps.ts). */
import type { LoadedApp } from './apps.js';

export const LOADED_APP_KEYS = [
  'path',
  'dir',
  'app',
  'pages',
  'sources',
  'authority',
  'origins',
  'build',
  'components',
  'entry',
  'env',
  'presentation',
  'deploymentAuth',
  'commands',
  'loaders',
  'challenges',
  'pageFiles',
  'messageFiles',
  'fonts',
  'brand',
  'routes',
  'middleware',
  'modules',
  'refused',
] as const satisfies readonly (keyof LoadedApp)[];
/* A key added to LoadedApp and not above fails to compile here. */
const everyLoadedAppKey: Exclude<keyof LoadedApp, (typeof LOADED_APP_KEYS)[number]> extends never ? true : never = true;
void everyLoadedAppKey;
