/**
 * App page-merge and multi-app connection scope checks, split out of apps.ts
 * so CLI startup validation does not eagerly load the full App loader graph.
 */
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import type { LoadedApp } from './apps.js';

/**
 * The app's pages joined onto the config file's. A shared id is refused
 * with both files named: two definitions under one id would mean the last
 * one loaded silently wins, and which that is would be a fact about load
 * order rather than about either file.
 */
export function mergeAppPages(configPages: PageDef[], loaded: LoadedApp, configPath?: string): PageDef[] {
  const have = new Set(configPages.map((p) => p.id));
  for (const p of loaded.pages) {
    if (have.has(p.id)) {
      throw new Error(`${loaded.path}: page id "${p.id}" is already defined in ${configPath ?? 'the config file'}.`);
    }
  }
  return [...configPages, ...loaded.pages];
}

/**
 * The rule that keeps "which app answers here" a lookup, not a guess:
 * with one app, its scope is its own business (unscoped means every
 * connection, as always); with more than one, every app must name its
 * connection and no two may name the same one. Refused at startup with
 * the apps and the fix named, because two apps both claiming a
 * connection is a question the server must not answer by ordering.
 */
export function assertAppScopes(apps: LoadedApp[], resolve: (scope: string) => string = (s) => s): void {
  const ids = new Set<string>();
  for (const { app } of apps) {
    if (ids.has(app.id)) throw new Error(`App ID "${app.id}" is duplicated. Every app on this server must have a unique ID.`);
    ids.add(app.id);
  }
  const unscoped = apps.filter((x) => !x.app.connection);
  if (apps.length > 1 && unscoped.length) {
    throw new Error(
      `With more than one app, every app must name its "connection" — ${unscoped.map((x) => `"${x.app.name}" (${x.path})`).join(', ')} name${unscoped.length === 1 ? 's' : ''} none.`,
    );
  }
  /* Compared as the registry knows them, not as spelled: one app naming a
     connection by id and another by its name were two spellings of one
     scope, and both passed. `resolve` maps either spelling to the id. */
  const seen = new Map<string, LoadedApp>();
  for (const x of apps) {
    const bindings = x.app.sources
      ? Object.values(x.app.sources).map((source) => [source.connection, source.schema] as const)
      : x.app.connection
        ? [[x.app.connection, undefined] as const]
        : [];
    /* One App's sources may share a connection when each is scoped to a
       schema of its own (appResourceBlocks.ts); two Apps may not share one. */
    const schemas = new Map<string, Array<string | undefined>>();
    for (const [binding, schema] of bindings) {
      const scope = resolve(binding);
      const other = seen.get(scope);
      if (other && other !== x) {
        throw new Error(`"${other.app.name}" and "${x.app.name}" both claim connection "${binding}" — one connection, one app source.`);
      }
      const beside = schemas.get(scope) ?? [];
      if (beside.length && (!schema || beside.includes(undefined) || beside.includes(schema))) {
        throw new Error(
          `"${x.app.name}" binds connection "${binding}" to several sources; sources that share a connection each need a schema of their own.`,
        );
      }
      schemas.set(scope, [...beside, schema]);
      seen.set(scope, x);
    }
  }
}
