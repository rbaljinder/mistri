/**
 * Schema, command, and component typegen step (`schemaTypes`) extracted from `check.ts`.
 */
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { LoadedApp } from '../app/apps.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { NO_OUTPUT } from '../commands/commandShapes.js';
import { homeSourceOf, isFormView, logicalResource, withRollups } from '../../shared/app.js';
import { appTypes } from '../cli/oneShot.js';
import { commandTypes, sameTypes, typesFileText, typesForSchema } from '../typegen.js';
import { componentTypes } from '../typegenComponents.js';
import { schemaChanges } from './schemaChanges.js';
import { problem, type Status, type Step } from './checkSteps.js';
import { near } from './checkProblems.js';

export const TYPES = 'mistri-schema.d.ts';
/** The App's commands by name, from its commands module (typegen.ts commandTypes). */
export const COMMAND_TYPES = 'mistri-commands.d.ts';
/** Each declared component's props type, generated from its declaration (typegenComponents.ts). */
const COMPONENT_TYPES = 'mistri-components.d.ts';

/** Apps read for their data half only, their views refused (`partial` in the check run): their views are not known. */
export const partialApps = new WeakSet<LoadedApp>();
/** What a generated file registers: `commands`, `pagePaths`, `views`… */
const registered = (text: string): string[] =>
  [...(/interface Register \{([^}]*)\}/.exec(text)?.[1] ?? '').matchAll(/(\w+):/g)].map((match) => match[1]);

/** mistri-commands.d.ts as the App's commands module and its pages say it now, or undefined for an App with neither. */
function appCommandTypes(loaded: LoadedApp, appDir: string): string | undefined {
  const registry = loaded.commands?.registry;
  const pages = Object.entries(loaded.app.views).flatMap(([key, view]) => ('sections' in view && view.page ? [key] : []));
  if (!registry && !pages.length) return undefined;
  /* From beside the generated file, so a module that is not commands.ts beside the manifest is still found. */
  const file = loaded.commands?.file;
  const from = file ? relative(appDir, file).split('\\').join('/') : undefined;
  const commandsFrom = from && (from.startsWith('../') ? from : `./${from}`);
  return commandTypes(
    registry &&
      Object.fromEntries(
        Object.entries(registry).map(([id, command]) => [
          id,
          {
            target: logicalResource(loaded.app, command.source, command.target),
            targets: command.targets ?? 'one',
            input: command.fields.map((field) => field.name),
            ...(command.public ? { public: true as const } : {}),
            output: command.output !== NO_OUTPUT,
          },
        ]),
      ),
    loaded.app.name,
    loaded.loaders && commandsFrom ? commandsFrom : undefined,
    pages,
    [
      ...new Set(
        Object.values(loaded.app.resources ?? {}).flatMap((resource) =>
          (resource.actions ?? []).filter((action) => !action.command).map((action) => action.id),
        ),
      ),
    ],
    Object.entries(loaded.app.views).flatMap(([key, view]) => ('sections' in view && view.page?.record ? [key] : [])),
    {
      commandsFrom,
      forms: Object.fromEntries(
        Object.entries(loaded.app.views).flatMap(([key, view]) => (isFormView(view) ? [[key, view.command.id]] : [])),
      ),
      views: Object.entries(loaded.app.views).flatMap(([key, view]) => ('sections' in view && view.page ? [] : [key])),
      pageLoaders: Object.fromEntries(
        Object.entries(loaded.app.views).flatMap(([key, view]) =>
          'sections' in view && view.page?.loader ? [[key, view.page.loader]] : [],
        ),
      ),
    },
  );
}

/** The commands half of step 1: mistri-commands.d.ts rewritten when the commands module says otherwise. */
async function commandTypesFile(loaded: LoadedApp | undefined, appDir: string, write: boolean): Promise<string | undefined> {
  const types = loaded && appCommandTypes(loaded, appDir);
  if (!types) return undefined;
  const file = join(appDir, COMMAND_TYPES);
  const existing = await readFile(file, 'utf8').catch(() => undefined);
  if (existing === types) return `${COMMAND_TYPES} matches the commands module`;
  /* An App whose views were refused is read without them, so its pages, views and forms are not known: what the
     file says of them stands until the App loads, rather than being written away with the commands refreshed. */
  if (existing !== undefined && partialApps.has(loaded)) {
    const kept = new Set(registered(types));
    if (registered(existing).some((name) => !kept.has(name))) return `${COMMAND_TYPES} is left as it is until the App's views load`;
  }
  if (!write) return existing === undefined ? `the App has no ${COMMAND_TYPES} yet` : `${COMMAND_TYPES} is older than the commands module`;
  await writeFile(file, types);
  return existing === undefined
    ? `wrote ${COMMAND_TYPES} from the commands module`
    : `updated ${COMMAND_TYPES} to match the commands module`;
}

/**
 * The components half of step 1: mistri-components.d.ts rewritten when a declaration says otherwise, and removed
 * when the App declares no component any more, so a stale type never outlives the component it described. An App
 * that keeps its types inline has no generated rows to import; its props types read rows loosely.
 */
async function componentTypesFile(loaded: LoadedApp | undefined, appDir: string, write: boolean): Promise<string | undefined> {
  if (!loaded) return undefined;
  const file = join(appDir, COMPONENT_TYPES);
  const existing = await readFile(file, 'utf8').catch(() => undefined);
  const rows = await readFile(join(appDir, TYPES), 'utf8').then(
    () => true,
    () => false,
  );
  const types = componentTypes(loaded.app, loaded.pages, loaded.app.name, rows);
  if (types === undefined) {
    /* Only a file this tool wrote is its to remove. */
    if (existing === undefined || !ownedTypes(existing)) return undefined;
    if (write) await rm(file);
    return write
      ? `removed ${COMPONENT_TYPES}: the App declares no component`
      : `${COMPONENT_TYPES} describes components the App no longer declares`;
  }
  if (existing === types) return `${COMPONENT_TYPES} matches the component declarations`;
  if (existing !== undefined && !ownedTypes(existing)) return `${COMPONENT_TYPES} was not generated by mistri, so it is left as it is`;
  if (!write)
    return existing === undefined ? `the App has no ${COMPONENT_TYPES} yet` : `${COMPONENT_TYPES} is older than the component declarations`;
  await writeFile(file, types);
  return existing === undefined
    ? `wrote ${COMPONENT_TYPES} from the component declarations`
    : `updated ${COMPONENT_TYPES} to match the component declarations`;
}

/** The Tables block of a generated file, one line per table: what drift is reported in. */
function tableLines(text: string, type = 'Tables'): Map<string, string> {
  const block = new RegExp(`export type ${type} = \\{\\n([\\s\\S]*?)\\n\\};`).exec(text)?.[1] ?? '';
  return new Map(
    block
      .split('\n')
      .map((line) => /^\s+("?[^:"]+"?): (.*);$/.exec(line))
      .filter(Boolean)
      .map((m) => [m![1].replace(/"/g, ''), m![2]]),
  );
}

function drift(before: string, after: string): string {
  const was = tableLines(before);
  const now = tableLines(after);
  const said: string[] = [];
  for (const [table, columns] of now)
    if (!was.has(table)) said.push(`${table} (new)`);
    else if (was.get(table) !== columns) said.push(`${table} (columns changed)`);
  for (const table of was.keys()) if (!now.has(table)) said.push(`${table} (gone)`);
  return said.length ? said.join(', ') : 'its row types or connections';
}

/** Every column name the App's generated types list: what lets a typecheck hint tell a column from a typo. */
export async function schemaColumns(dir: string): Promise<Set<string>> {
  const text = await readFile(join(dir, TYPES), 'utf8').catch(() => '');
  return new Set([...tableLines(text).values()].flatMap((columns) => [...columns.matchAll(/"([^"]+)"/g)].map((match) => match[1])));
}

/** Each table's columns no reader is served (the generated `Hidden`): what lets a hint say why one is refused where it is shown. */
export async function hiddenColumns(dir: string): Promise<Map<string, Set<string>>> {
  const text = await readFile(join(dir, TYPES), 'utf8').catch(() => '');
  return new Map(
    [...tableLines(text, 'Hidden')].map(([table, columns]) => [
      table,
      new Set([...columns.matchAll(/"([^"]+)"/g)].map((match) => match[1])),
    ]),
  );
}

/** Whether any authored module imports the generated file: an App that types itself inline has no use for one. */
async function importsGeneratedTypes(dir: string): Promise<boolean> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(m?ts|mjs|js)$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    const path = join(entry.parentPath, entry.name);
    if (path.split(/[\\/]/).includes('node_modules')) continue;
    if ((await readFile(path, 'utf8')).includes(TYPES.replace(/\.d\.ts$/, ''))) return true;
  }
  return false;
}

/* Every header mistri has ever put on this file (typegen.ts), under the wording it had then: the file is mistri's
   whichever version wrote it, and `check` regenerates it. A header only the generator's current words match would
   leave an older App's types to go stale, with a typecheck that never says why. */
const OWNED_TYPES = /^\/\/ Generated by `mistri[ `]/;
const ownedTypes = (text: string): boolean => OWNED_TYPES.test(text);
/** Written by an older mistri: owned, but not under either header the generator writes now. */
export const olderGeneratedTypes = (text: string): boolean =>
  ownedTypes(text) && !/^\/\/ Generated by `mistri (?:check --app <app>|--export types)` from the /.test(text);

/** Step 1: the generated schema types, rewritten when the database says otherwise. `migrate status` asks with `write` false, and hears a stale file as a failure. */
export async function schemaTypes(registry: Registry, loaded: LoadedApp | undefined, appDir: string, write = true): Promise<Step> {
  const generated = [await commandTypesFile(loaded, appDir, write), await componentTypesFile(loaded, appDir, write)].filter(
    (line): line is string => line !== undefined,
  );
  const step = (status: Status, detail: string, lines: string[] = []): Step => ({
    name: 'schema types',
    status,
    detail,
    lines: [...generated, ...lines],
    ...(status === 'failed'
      ? {
          problems: [
            problem(
              'schema types',
              /is not configured/.test(detail)
                ? 'unknown-connection'
                : /could not be opened/.test(detail)
                  ? 'database-unreachable'
                  : /older than the database|has no mistri-schema/.test(detail)
                    ? 'schema-types-stale'
                    : 'schema-types',
              detail,
              { file: near(join(appDir, TYPES)) },
            ),
          ],
        }
      : {}),
  });
  if (!loaded) return step('skipped', 'the App did not load; the validation step says why');
  const file = join(appDir, TYPES);
  const existing = await readFile(file, 'utf8').catch(() => undefined);
  if (existing === undefined && !(await importsGeneratedTypes(appDir))) {
    return step('skipped', `the App keeps its types inline; it imports no ${TYPES}`);
  }
  /* Two generated spellings: the App's resources (--app --export types) and a
     whole connection (--export types), which an App may keep on purpose.
     Each is regenerated as what it is; a file mistri did not write is
     someone's, and left alone. */
  const connectionLevel = existing !== undefined && ownedTypes(existing) && /\sconnection\.$/.test(existing.split('\n', 1)[0]!);
  if (existing !== undefined && !ownedTypes(existing)) {
    return step('skipped', `${TYPES} was not generated by mistri, so it is left as it is`);
  }
  const app = loaded.app;
  const bound = app.connection ?? (app.sources ? app.sources[homeSourceOf(app)!]?.connection : undefined);
  const connection = bound
    ? registry.list().find((c) => c.id === bound || c.name === bound)
    : registry.list().find((c) => c.id === registry.active);
  if (!connection)
    return step(
      'failed',
      `the App names connection "${bound}", which is not configured. Known: ${
        registry
          .list()
          .map((c) => c.name)
          .join(', ') || 'none'
      }.`,
    );
  let types: string;
  try {
    // The connection first, on its own: an unreachable database is said as that, never as the driver's text, which can carry a host and a user.
    const { schema } = await registry.open(connection.id).catch(() => {
      // A SQLite file is named as the path tried, absolute: a relative one is the config file's folder's.
      const file = registry.sqliteFile(connection.id);
      throw new Error(
        `the database of connection "${connection.name}" could not be opened${file ? ` (tried the SQLite file ${file})` : ''}`,
      );
    });
    /* A connection-level file is the whole connection, and still the App's:
       its rollups read like columns wherever a column is shown (typegen.ts),
       and a declared reference is a hop a label path takes. Written from the
       raw catalog, a check dropped every rollup the App's pages name. */
    types = !connectionLevel
      ? await appTypes(registry, loaded)
      : // Several sources: the connection's catalog alone. One (a root `connection` is one too): its rollups with it.
        Object.keys(app.sources ?? {}).length > 1
        ? typesForSchema(schema)
        : typesForSchema({
            ...withRollups(app, (await loadAppRuntimeResources(registry, app, connection.id, undefined, { deferApiCheck: true })).schema),
            label: schema.label,
          });
  } catch (error) {
    return step('failed', (error as Error).message);
  }
  if (existing !== undefined && sameTypes(existing, types)) {
    return step('passed', `${TYPES} matches the database`);
  }
  /* What the new file lacks that the old one had: the columns a migration took, said where the author is looking. */
  const lost = existing === undefined ? [] : schemaChanges(existing, types).map((change) => `  ${change}`);
  if (!write)
    return step(
      'failed',
      existing === undefined ? `the App has no ${TYPES} yet` : `${TYPES} is older than the database — ${drift(existing, types)}`,
      lost,
    );
  await writeFile(file, typesFileText(types));
  return existing === undefined
    ? step('passed', `wrote ${TYPES} from the database`)
    : /* Said as what changed, not why: an App that binds a resource, adds a
       rollup or narrows a role changes the file as surely as a migration. */
      step('passed', `updated ${TYPES} to match the database and the App's resources — ${drift(existing, types)}`, lost);
}
