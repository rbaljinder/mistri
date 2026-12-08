/**
 * Lightweight auth store path resolution (`appAuthStore`) decoupled from the
 * full Better Auth runtime (`auth.ts`), so CLI startup preflight and API-only
 * servers do not pull the entire auth/OAuth/SCIM graph just to resolve a store path.
 */
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { configLocations } from '@mistriwork/engine/server/config/locations.js';
import { expandEnvReferences } from '@mistriwork/engine/server/auth/credentials.js';
import type { LoadedApp } from '../app/apps.js';

function defaultStore(appId: string, env: NodeJS.ProcessEnv): string {
  const locations = configLocations(undefined, env);
  const home = dirname(locations[locations.length - 1]!);
  return join(home, 'auth', `${appId}.db`);
}

/** Resolve without opening: deployment preflight must be able to keep the
 * native session store separate from an existing application database.
 * A `postgres://` URL is returned as written, after `${NAME}` expansion so
 * the manifest can name the password (or the whole URL) by reference the
 * way a connection does. Only the braced form: a bare `$` in a store URL is
 * literal, since a password may contain one. A file path is never expanded. */
export function appAuthStore(loaded: LoadedApp, env: NodeJS.ProcessEnv = process.env): string {
  const store = loaded.app.auth?.store;
  if (!store) return defaultStore(loaded.app.id, env);
  const named = /^\$\{|^postgres(ql)?:\/\//i.test(store) ? expandEnvReferences(store, env) : store;
  if (/^postgres(?:ql)?:\/\//i.test(named)) return named;
  return isAbsolute(named) ? named : resolve(loaded.dir ?? dirname(loaded.path), named);
}
