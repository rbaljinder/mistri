/**
 * `mistri check`: the one command of the authoring loop.
 *
 * Authoring an App used to be two commands with different flags — `tsc` with
 * a line of options, then the server's `mistri check` — and a third, easily
 * forgotten, to regenerate the schema types after a migration. This runs the
 * three in the order they depend on each other, against the App's database,
 * and says each one's verdict on its own line:
 *
 *   1. schema types — `mistri-schema.d.ts` regenerated from the database,
 *      so the typecheck judges the App against the schema as it is now;
 *   2. typecheck    — the App's tsconfig.json, or the explicit flags the agent
 *      guide documents, with tsc's structural dumps cut down to where, what,
 *      and for the common DSL mistakes a hint;
 *   3. validation   — the real `mistri check`, run as a child exactly as CI
 *      runs it, its problems and its warnings shown;
 *   4. components   — an App's custom components, compiled by the load above
 *      and read for what may never ship (markup from text, code from text,
 *      the server's environment: fails) and what a look cannot dress
 *      (literal colors and radii, long or unguarded motion: warns).
 *
 * Every step runs even after one fails — an agent fixing an App wants every
 * finding from one pass — and the exit code names the first step that
 * failed, so CI can still say which. Warnings never fail it. It writes one
 * file, and only the generated one: `mistri build` without the bundle.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Registry, redact } from '@mistriwork/engine/server/connections.js';
import { deploymentAuthOf, presentationOf } from '../cli/apps.js';
import { appRoutes, appThemeProblems, besideCommands, loadApp, loadAppCommands, saidByMessage, type LoadedApp } from '../app/apps.js';
import { BUILD_MANIFEST } from '../app/appBuild.js';
import { authorityLockProblem } from '../app/authorityLock.js';
import { staleSkillWarning } from '../cli/agentInit.js';
import { httpSpecFindings } from './checkHttpSpec.js';
import { devScriptWarning } from './checkDevScript.js';
import { placementIn } from '../../shared/appUi.js';
import { fontBudgetProblem, fontSummary } from '../app/appFonts.js';
import { writtenAt, type FixedThemeProblem } from '../../shared/themeFix.js';
import { themePlace, themeSummary, writeThemeFix } from './themeSource.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { mountClashes } from '../../shared/appAddress.js';
import { redirectProblems } from '../../shared/appRedirects.js';
import { appHome, segmentsTakenFrom, settingsMount, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import { isTenantApp } from '../../shared/appModel.js';
import { tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { getCommandEvents } from '../commands/businessCommands.js';
import { NO_OUTPUT } from '../commands/commandShapes.js';
import { AppProblems, homeSourceOf, isFormView, logicalResource, withRollups, type AppDef } from '../../shared/app.js';
import { availableCores, parseArgs, postgresPoolFlags, workerCount, type Options } from '@mistriwork/engine/server/cli/args.js';
import { sayBudget } from '@mistriwork/engine/adapters/connectionBudget.js';
import { readStartupConfig } from '@mistriwork/engine/server/cli/config.js';
import { moduleTypeProblem } from '../cli/projectSetup.js';
import { appTypes } from '../cli/oneShot.js';
import { commandTypes, sameTypes, typesFileText, typesForSchema } from '../typegen.js';
import { componentTypes } from '../typegenComponents.js';
import { checkApp } from './build.js';
import { documentedFix } from './checkCodes.js';
import { connectionBudgets, deployFindings } from './checkDeploy.js';
import { schemaChanges } from './schemaChanges.js';
import { readAuditUnrecordable } from './checkReadAudit.js';
import {
  commandElevations,
  commandUnreadable,
  loaderElevations,
  moneyUnitWarnings,
  publicCommandRemovals,
  rowPolicyFileInputProblems,
} from './checkCommands.js';
import { publicLinkCallProblems } from '../links/publicLink.js';
import { asDeployFinding, migrationsToJudge } from './deployMigrations.js';
import { migrationFindings } from './migrationSafety.js';
import { lintComponents, pageManifestsOf } from '../app/componentLint.js';
import { appCatalogs } from '../app/appMessages.js';
import { designLint, sayDesignFinding } from '../app/designLint.js';
import { segmentCost } from '../../shared/appSegments.js';
import { inferredReport } from '@mistriwork/engine/shared/displayDefaults.js';
import { chooseLayout } from '@mistriwork/engine/shared/pageLayouts.js';
import { defaultAsidePaths } from '@mistriwork/engine/shared/pageAnatomy.js';
import { inferredFormDefaults } from '../../shared/formRules.js';
import { fixCommandLabels, fixRepeatedQueries, fixRestated } from './checkFix.js';
import { commandRestatedWarnings } from '../commands/commandRestated.js';
import { checkedRoutes, indexStep, problem, queryStep, servedFactsOf, shown, type Status, type Step } from './checkSteps.js';
import { previewFieldsUsed, previewKeysUsed } from '../../shared/preview.js';
import { appCommandOccurrences } from '../../shared/appCommandOccurrences.js';
import { unpreparedCommands } from '../app/appCommandOfferChecks.js';
import { hint, parseTsc, readableTypeErrors, shorten, typecheckApp } from './typecheck.js';
import {
  componentCode,
  near,
  pathAt,
  pathOfMessage,
  placeOf,
  sourceLocator,
  validationCode,
  type CheckProblem,
  type CheckSeverity,
  type CheckStep,
} from './checkProblems.js';
import { CONFIG_SECTIONS } from '../serviceConnections.js';
import {
  appEntries,
  claimContext,
  contextJson,
  contextLines,
  fromProfile,
  projectContext,
} from '@mistriwork/engine/server/config/profile.js';
import { APP_ICONS } from '@mistriwork/engine/shared/appIcons.js';

/** What an unknown-icon refusal ends with: the whole list, which a run says once rather than after each of them. */
const ICON_LIST_TAIL = / The icons: [a-z0-9, -]+\.$/;
const iconListLine = () => `The icons: ${APP_ICONS.join(', ')}. (mistri docs icons lists them too.)`;

/** A line a step said that is advice, not an error: `warning: …`, or the same placed (`file:line  warning: …`). */
const WARNING_LINE = /^(?:\S+ {2})?warning: /;

/** A step's lines, the errors and the warnings, each in the order it was said. */
export function splitWarnings(lines: readonly string[]): { errors: string[]; warnings: string[] } {
  return { errors: lines.filter((line) => !WARNING_LINE.test(line)), warnings: lines.filter((line) => WARNING_LINE.test(line)) };
}

/** What kind of warning a line is: the code it carries (`[restated]`), else the one its words name. */
export function warningKind(line: string): string {
  return validationCode(line.replace(WARNING_LINE, ''));
}

/** The warnings of a run, one line: `45 warnings (restated 40, index-missing 5); --warnings lists them`. */
export function warningSummary(kinds: ReadonlyMap<string, number>): string {
  const total = [...kinds.values()].reduce((sum, n) => sum + n, 0);
  const by = [...kinds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([kind, n]) => `${kind} ${n}`);
  return `${total} warning${total === 1 ? '' : 's'} (${by.join(', ')}); --warnings lists them.`;
}

/** The exit codes: the first step that failed says which. */
const CHECK_EXIT = {
  passed: 0,
  couldNotCheck: 1,
  types: 2,
  typecheck: 3,
  validation: 4,
  components: 5,
  pending: 6,
  deploy: 7,
  /* The App's stores are not in its database yet: the migrate step's to make, not the App's to fix (store-pending). */
  stores: 8,
} as const;

const CHECK_USAGE =
  'mistri check [--app <dir>] [--app-entry <file>] [<db> | --db <target> | --config <path>] [--commands <file>] [--jobs <file>] [--policy <file>] [--bump <command>] [--routes [--mount <app>=<path>] [--base-path <path>]] [--design] [--fix] [--fail-on-design-warning] [--defaults] [--no-index-check] [--no-query-check] [--warnings] [--pending [--pending-on <url>] [--migrations <dir>] [--history-table <name>]] [--schema-file [<schema.sql>] [--dev-url <url>]] [--deploy [--replicas <n>] [--workers <n|auto>] [--connection-limit <n>] [--cpus <n>] [--strict-migrations]] [--json | --brief]';

/** The one JSON document `--json` prints (schema/check.schema.json). */
interface CheckReport {
  version: 1;
  app: { id: string; name: string } | null;
  dir: string;
  ok: boolean;
  exit: number;
  seconds: number;
  /** `lines` is a step's text output, kept for an in-process caller (`runCheck`'s `tap`) and never printed as JSON. */
  steps: Array<{ step: CheckStep; status: Status; detail: string; lines?: string[] }>;
  problems: CheckProblem[];
  routes?: Array<{ path: string; what: string }>;
  /** What the run resolved (docs/bootstrap-plan.md, Part B): the config file, the App, and each entry with where it came from. */
  context?: ReturnType<typeof contextJson>;
}

const TYPES = 'mistri-schema.d.ts';
/** The App's commands by name, from its commands module (typegen.ts commandTypes). */
const COMMAND_TYPES = 'mistri-commands.d.ts';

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

/** Apps read for their data half only, their views refused (`partial` in the check run): their views are not known. */
const partialApps = new WeakSet<LoadedApp>();
/** What a generated file registers: `commands`, `pagePaths`, `views`… */
const registered = (text: string): string[] =>
  [...(/interface Register \{([^}]*)\}/.exec(text)?.[1] ?? '').matchAll(/(\w+):/g)].map((match) => match[1]);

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
/** Each declared component's props type, generated from its declaration (typegenComponents.ts). */
const COMPONENT_TYPES = 'mistri-components.d.ts';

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

/* What the App's directory holds that no file lists: record pages (pages/<key>.ts or .json), free-form pages
   (pages/<path>.page.tsx), surfaces (surfaces/<key>.surface.ts) and catalogs (messages/<locale>.ts), each beside what it became. Said so an author who
   adds a file sees it was read, and one who forgot a default export sees it was not. */
function foundByFile(loaded: LoadedApp, appDir: string): string[] {
  const pagesDir = join(resolve(appDir), 'pages');
  const records = Object.entries(loaded.sources)
    .filter(([, file]) => resolve(file).startsWith(pagesDir))
    .map(([id, file]) => [relative(appDir, file), `record page "${id}"`] as const);
  const free = (loaded.pageFiles ?? [])
    .map((file) => [file, /^pages\/(.+)\.page\.[jt]sx$/.exec(file)?.[1]] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== undefined)
    .map(([file, path]) => {
      const tab = /^([^/]+)\/\[id\]\/([^/]+)$/.exec(path);
      return [file, tab ? `record tab "${tab[2]}" of "${tab[1]}"` : `page "${path}"`] as const;
    });
  const surfaces = (loaded.pageFiles ?? [])
    .map((file) => [file, /^surfaces\/(.+)\.surface\.[jt]s$/.exec(file)?.[1]] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== undefined)
    .map(([file, key]) => [file, `surface "${key}"`] as const);
  const catalogs = (loaded.messageFiles ?? []).map((file) => [file, `catalog "${basename(file).replace(/\.[^.]+$/, '')}"`] as const);
  const found = [...records, ...free, ...surfaces, ...catalogs].sort(([a], [b]) => a.localeCompare(b));
  const width = Math.max(0, ...found.map(([file]) => file.length));
  return found.map(([file, what]) => `${file.padEnd(width)}  ${what}`);
}

/** The source a build was likely made from, where `mistri build` put it by default: `build/<name>` beside the
 * source's parent, or `<name>-build` beside the source. Undefined where neither holds an App source. */
function builtFrom(buildDir: string): string | undefined {
  const name = basename(buildDir);
  const parent = dirname(buildDir);
  const candidates = [
    ...(name.endsWith('-build') ? [join(parent, name.slice(0, -'-build'.length))] : []),
    ...(basename(parent) === 'build' ? [join(dirname(parent), name)] : []),
  ];
  return candidates.find(
    (dir) =>
      dir !== buildDir &&
      !existsSync(join(dir, BUILD_MANIFEST)) &&
      ['app.ts', 'app.mts', 'app.mjs', 'app.json'].some((file) => existsSync(join(dir, file))),
  );
}

/* Flags that start a mode of their own. `check` is the loop's one mode; each
   of these would be a second answer to "what does this command do". */
const MODES: Array<[keyof Options, string]> = [
  ['mcp', '--mcp'],
  ['appMcp', '--app-mcp'],
  ['export', '--export'],
  ['lint', '--lint'],
  ['diff', '--diff'],
  ['scaffoldApp', '--scaffold-app'],
  ['reindex', '--reindex'],
  ['demo', '--demo'],
  ['fromOpenapi', '--from-openapi'],
  ['openapi', '--openapi'],
  ['apiReads', '--api-reads'],
  ['help', '--help'],
  ['version', '--version'],
];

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
async function schemaColumns(dir: string): Promise<Set<string>> {
  const text = await readFile(join(dir, TYPES), 'utf8').catch(() => '');
  return new Set([...tableLines(text).values()].flatMap((columns) => [...columns.matchAll(/"([^"]+)"/g)].map((match) => match[1])));
}

/** Each table's columns no reader is served (the generated `Hidden`): what lets a hint say why one is refused where it is shown. */
async function hiddenColumns(dir: string): Promise<Map<string, Set<string>>> {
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
const olderGeneratedTypes = (text: string): boolean =>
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

/** A scratch database the steps read in the database's place: `--pending`'s copy, or `--schema-file`'s (schemaFile.ts). */
interface ScratchCopy {
  readonly args: string[];
  readonly status: 'passed' | 'failed';
  readonly detail: string;
  readonly lines: string[];
  readonly name?: CheckStep;
  cleanup(): Promise<void>;
}

/* The lines mistri check sends to stderr that are only its startup narration. */
/**
 * The backstop step: a tenant App whose connection declares the row-security backstop (docs/postgresql.md) judged
 * against the plan `mistri migrate backstop` writes — a policy missing, changed or extra, row security off or forced, a
 * grant gone or one the plan does not make. Undefined where the connection declares none, and under --pending: the copy's
 * roles and grants are the database's, not what the pending migrations would make them. Failed, never pending: a database that drifted from the
 * fence is a fault to fix, and the fix is the migration the finding names.
 */
async function backstopStep(registry: Registry, loaded: LoadedApp, opts: Options, appDir: string): Promise<Step | undefined> {
  if (loaded.build) return undefined;
  const { backstopFinding } = await import('../cli/backstopCli.js');
  const found = await backstopFinding(registry, loaded, opts, appDir);
  if (!found) return undefined;
  if ('skipped' in found) return { name: 'backstop', status: 'skipped', detail: found.skipped, lines: [] };
  if ('unread' in found)
    return {
      name: 'backstop',
      status: 'failed',
      detail: `could not be read: ${found.unread}`,
      lines: [],
      problems: [problem('backstop', 'backstop-drift', `The row-security backstop could not be judged: ${found.unread}`)],
    };
  if (!found.drift.length)
    return { name: 'backstop', status: 'passed', detail: `the database matches the plan for "${found.runtime}"`, lines: [] };
  return {
    name: 'backstop',
    status: 'failed',
    detail: `${found.drift.length} difference${found.drift.length === 1 ? '' : 's'} from the plan for "${found.runtime}"`,
    lines: [...found.drift.map((line) => `  ${line}`), `made by: ${found.fix}`],
    problems: found.drift.map((line) => problem('backstop', 'backstop-drift', `${line}.`, { fix: found.fix })),
  };
}

/**
 * The stores step: the stores the App uses that its database lacks (stores/storesCli.ts appStoresPlan, the plan
 * `mistri migrate status --app` prints), or undefined when every one is there. Pending, never failed: the fix is
 * the migrate step, with this run's own entries, and nothing in the App.
 */
async function storesPendingStep(registry: Registry, loaded: LoadedApp, opts: Options, appDir: string): Promise<Step | undefined> {
  /* A build's stores are its deployment's, provisioned from the build's own entries (cli/appTargets.ts). */
  if (loaded.build) return undefined;
  const { appStoresPlan, migrateUpCommand, plannedStoreWords } = await import('../stores/storesCli.js');
  const plan = await appStoresPlan({
    registry,
    loaded,
    ...(opts.jobs !== undefined ? { jobs: opts.jobs } : {}),
    ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
  });
  /* Live sync and the preferences are the stores a start does without (live/liveBinding.ts says live sync off, and pages
     refresh on focus; picks stay in the browser): the plan makes them, and their absence fails nothing here. */
  const missing = plan.stores.filter((store) => store.state !== 'present' && store.id !== 'live-change' && store.id !== 'preferences');
  if (!missing.length) return undefined;
  const byConnection = new Map<string, string[]>();
  for (const store of missing)
    byConnection.set(store.connection, [...(byConnection.get(store.connection) ?? []), plannedStoreWords(store)]);
  const said = [...byConnection].map(([connection, stores]) => `${connection}: ${stores.join(', ')}`).join('; ');
  const fix = migrateUpCommand({
    app: shown(appDir),
    ...(opts.config !== undefined ? { config: opts.config } : {}),
    ...(opts.target && !opts.targetFromEnvironment ? { target: opts.target } : {}),
    ...(opts.commands !== undefined ? { commands: opts.commands } : {}),
    ...(opts.jobs !== undefined ? { jobs: opts.jobs } : {}),
    ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
  });
  /* A store that is there, holding a delivery destination made for another producer version, is its own finding: the
     cause a start would otherwise hide behind "could not be opened and attested". */
  const changed = missing.filter((store) => store.state === 'changed');
  const absent = missing.filter((store) => store.state !== 'changed');
  const saidAbsent = [
    ...absent.reduce(
      (by, store) => by.set(store.connection, [...(by.get(store.connection) ?? []), plannedStoreWords(store)]),
      new Map<string, string[]>(),
    ),
  ]
    .map(([connection, stores]) => `${connection}: ${stores.join(', ')}`)
    .join('; ');
  return {
    name: 'stores',
    status: 'pending',
    detail: said,
    lines: [`made by: ${fix}`],
    problems: [
      ...(absent.length
        ? [
            problem(
              'stores',
              'store-pending',
              `The App uses stores its database does not have yet (${saidAbsent}). The migrate step makes them; nothing in the App is wrong.`,
              { fix },
            ),
          ]
        : []),
      ...changed.map((store) =>
        problem(
          'stores',
          'store-destination-changed',
          `${store.connection}: a delivery destination was made for another version of the command that produces its events ` +
            `(${store.changed!.join('; ')}), so a start refuses it. Bump the version of the job or workflow that owns it, which makes a new destination ` +
            'beside the old one, or run the migrate step with the server stopped, which replaces it once nothing in it is undelivered.',
          { fix },
        ),
      ),
    ],
  };
}

/**
 * What this run did not load that the App's directory or its commands say exists: a jobs module where commands
 * record events (a check without it passed, and said nothing of the jobs it never read), a jobs or policy module
 * beside the App that nothing named. An `info` finding: a check is judged on what it loaded, and says what it did not.
 */
function notLoadedFinding(loaded: LoadedApp, opts: Options, appDir: string): CheckProblem | undefined {
  if (loaded.build) return undefined;
  const beside = (stem: string) => [`${stem}.ts`, `${stem}.mjs`, `${stem}.js`].find((name) => existsSync(join(loaded.dir ?? appDir, name)));
  const parts: string[] = [];
  if (opts.jobs === undefined) {
    const recording = Object.entries(loaded.commands?.registry ?? {})
      .filter(([, command]) => getCommandEvents(command))
      .map(([id]) => id);
    const file = beside('jobs');
    if (recording.length || file)
      parts.push(
        `jobs: ${recording.length ? `command${recording.length === 1 ? '' : 's'} ${recording.join(', ')} record${recording.length === 1 ? 's' : ''} events, and nothing that acts on them was checked` : 'nothing that runs on a schedule or an event was checked'}${file ? `; ${file} beside the App was not read` : ''}. Give --jobs ${file ?? '<file>'}, or name it once in mistri.json ("app": { "jobs": "${file ?? '<file>'}" })`,
      );
  }
  if (opts.policy === undefined) {
    const file = beside('policy');
    if (file)
      parts.push(
        `policy: ${file} beside the App was not read. Give --policy ${file}, or name it once in mistri.json ("app": { "policy": "${file}" })`,
      );
  }
  if (!parts.length) return undefined;
  return problem('validation', NOT_LOADED, `${parts.join('. ')}.`, {}, 'info');
}

function profiledJson(context: NonNullable<CheckReport['context']>): boolean {
  return (
    context.config?.from === 'app' ||
    context.app?.from === 'profile' ||
    Object.values(context.entries).some((entry) => entry?.from === 'profile' || entry?.over !== undefined)
  );
}

/** The context on one line, for `--brief`: `context: mistri.json · app . (mistri.json) · jobs jobs.ts (mistri.json) …`. */
function contextLine(context: NonNullable<CheckReport['context']>): string {
  const at = (path: string) => shown(path);
  const parts = [context.config ? at(context.config.path) : 'no config file'];
  if (context.app) parts.push(`app ${at(context.app.path)} (${context.app.from === 'profile' ? 'mistri.json' : context.app.from})`);
  for (const [key, entry] of Object.entries(context.entries))
    if (entry)
      parts.push(
        `${key} ${at(entry.path)} (${entry.from === 'profile' ? 'mistri.json' : entry.from}${entry.over ? `, over ${at(entry.over)}` : ''})`,
      );
  return `context: ${parts.join(' · ')}`;
}

/** The App's verdict as `mistri check` prints it (oneShot.ts checkApps): its name, then ok or its count of problems. */
const VERDICT = /^[^:]+: (?:ok|\d+ problems?)$/;
/* What a run says about itself before it says anything about the App. The Workbench's undo journal is told here too:
   a connection that holds no undo-journal store keeps Undo in memory (journalStore.ts), which is the Workbench's
   feature and an App has no Undo; the stores an App does use are judged by the stores step. So it is not a problem
   with the App, and was an `invalid-app` error on every writable connection that never provisioned the journal. */
const NARRATION =
  /^mistri: (app ".*" from |\d+ connection\(s\)|.+ \((sqlite|postgres|http)\) — |"[^"]*": Undo history is kept in memory for this run)/;

/**
 * `mistri check …`, as the command line runs it. Returns the exit code.
 * With `--json` the same steps run and the output is one JSON document
 * (schema/check.schema.json) instead of the lines: every finding with its
 * code, place and fix, a refusal to check included, and the exit code unchanged.
 */
export async function runCheck(
  argv: string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  /** Handed the report before it is printed, with the deploy step's lines (the connection math) that the JSON leaves out. */
  tap?: (report: { steps: Array<{ step: string; lines?: string[] }> }) => void,
): Promise<number> {
  const brief = argv.includes('--brief');
  if (!(argv.includes('--json') || brief) || argv.includes('--help') || argv.includes('-h'))
    return runSteps(
      argv.filter((arg) => arg !== '--json' && arg !== '--brief'),
      write,
    );
  const started = performance.now();
  /* A refusal to check is said on stderr; as JSON it is the one problem. */
  const refused: string[] = [];
  const error = console.error;
  console.error = (...said: unknown[]) => {
    refused.push(said.map(String).join(' '));
  };
  let report: CheckReport | undefined;
  let code: number;
  try {
    code = await runSteps(
      argv.filter((arg) => arg !== '--json' && arg !== '--brief'),
      () => {},
      (made) => {
        report = made;
      },
    );
  } finally {
    console.error = error;
  }
  const given = argv[argv.indexOf('--app') + 1];
  report ??= {
    version: 1,
    app: null,
    dir: argv.includes('--app') && given ? near(resolve(given)) : '.',
    ok: false,
    exit: code,
    seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
    steps: [],
    problems: (refused.length ? refused : ['the App could not be checked']).map((message) =>
      problem(
        'check',
        NO_DATABASE.test(message) ? 'catalog-missing' : 'could-not-check',
        message.replace(/^mistri check: /, '').replace(new RegExp(` ${CHECK_USAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), ''),
      ),
    ),
  };
  tap?.(report);
  const printed = { ...report, steps: report.steps.map(({ lines: _lines, ...step }) => step) };
  if (brief && !argv.includes('--json')) for (const line of briefLines(report, { all: argv.includes('--warnings') })) write(line);
  else write(JSON.stringify(printed, null, 2));
  return code;
}

/**
 * `--brief`: a problem per line, `code file:line message — fix: …`, for the context of the agent
 * that fixes them. A finding the check gave no fix for borrows the documented one, else has no fix
 * part (a pointer to the message is filler); a warning says so; info is not a problem. Nothing
 * else is printed, so a clean App prints `ok`.
 */
/** The one information finding the text outputs say (briefLines and the step lines): which Preview features the App uses. */
const PREVIEW_FEATURE = 'preview-feature';
/** A line of the automation listing (jobLoader.ts describeJobs), information under `--json`: a job, workflow, inbound
    endpoint, integration or decision the App runs. Its own code, so a tool that sorts on codes never reads it as the
    refused load `invalid-app` names. */
const AUTOMATION = 'automation';
const NOT_LOADED = 'not-loaded';
/** The resources whose reads the App writes down (`audit: { reads: true }`), said as information: the store it needs is the stores step's. */
const READ_AUDIT = 'read-audit';
/** The actions whose command asks nothing and that do not say `confirm`, said as information: they run at one click. */
const ONE_CLICK = 'one-click';
/** The refusal to check with no database and no --schema-file named (runSteps), coded `catalog-missing`. */
const NO_DATABASE = /^(?:mistri check: )?no database to check the App against/;

/* Where the documentation's fix points at the message ("the nearest"), the shortest hint that stands alone. */
const BRIEF_HINTS: Record<string, string> = {
  'unknown-column': 'use a column the table has (the message names the nearest; mistri schema --brief lists them)',
  'unknown-key': 'use one of the keys the message lists',
};

/** The resource a finding is about, where its path says one (`resources.lead.actions…`), to group repeats by. */
function tableOf(found: CheckProblem): string {
  return /^resources\.([^.[]+)/.exec(found.path ?? '')?.[1] ?? '';
}

/**
 * `all` lists every warning as its own line (`check --brief --warnings`). Otherwise warnings that repeat — the same
 * code on the same table, the same advice once per role — are one line a group with its count and one example, and a
 * last line points at `--warnings`: a green run of a big App printed 43k characters of them. Errors are never grouped.
 */
export function briefLines(report: { problems: CheckProblem[]; context?: CheckReport['context'] }, opts: { all?: boolean } = {}): string[] {
  const place = (found: CheckProblem) =>
    found.file
      ? ` ${isAbsolute(found.file) ? relative(process.cwd(), found.file) || found.file : found.file}${found.line ? `:${found.line}` : ''}`
      : '';
  const said = (found: CheckProblem, tag: string) => {
    const fix = found.fix ?? BRIEF_HINTS[found.code] ?? documentedFix(found.code);
    return `${found.code}${tag}${place(found)} ${found.message.replace(/\s*\n\s*/g, ' ').replace(ICON_LIST_TAIL, '')}${fix ? ` — fix: ${fix}` : ''}`;
  };
  const lines: string[] = [];
  const groups = new Map<string, CheckProblem[]>();
  for (const found of report.problems) {
    if (found.severity === 'info') continue;
    if (found.severity !== 'warning' || opts.all) {
      lines.push(said(found, found.severity === 'warning' ? ' (warning)' : ''));
      continue;
    }
    const key = `${found.code}\u0000${tableOf(found)}`;
    groups.set(key, [...(groups.get(key) ?? []), found]);
  }
  let collapsed = 0;
  let kinds = 0;
  for (const [key, group] of groups) {
    if (group.length === 1) {
      lines.push(said(group[0]!, ' (warning)'));
      continue;
    }
    collapsed += group.length;
    kinds++;
    const table = key.split('\u0000')[1];
    lines.push(said(group[0]!, ` (warning ×${group.length}${table ? ` on ${table}` : ''}, first shown)`));
  }
  if (collapsed) lines.push(`${collapsed} warnings in ${kinds} groups, one example each; --warnings lists every one`);
  if (report.problems.some((found) => found.severity !== 'info' && ICON_LIST_TAIL.test(found.message.replace(/\s*\n\s*/g, ' '))))
    lines.push(iconListLine());
  /* Info is not a problem, but an author should hear once which Preview features the App leans on: the one info
     finding said, after `ok` or the problems, with no fix, since there is nothing to fix. */
  const preview = report.problems.find((found) => found.code === PREVIEW_FEATURE);
  /* And which declared parts it did not load (`not-loaded`), so an `ok` is never read as a pass of the jobs nobody read. */
  const unread = report.problems.find((found) => found.code === NOT_LOADED);
  /* The context on one line, where a profile decided any of it. */
  const context = report.context && profiledJson(report.context) ? [contextLine(report.context)] : [];
  return [
    ...context,
    ...(lines.length ? lines : ['ok']),
    ...[preview, unread].flatMap((found) => (found ? [`${found.code} (info)${place(found)} ${found.message}`] : [])),
  ];
}

async function runSteps(argv: string[], write: (line: string) => void, emit?: (report: CheckReport) => void): Promise<number> {
  const started = performance.now();
  let app: string | undefined;
  let routes = false;
  let design = false;
  let fix = false;
  let defaults = false;
  let failOnDesignWarning = false;
  let showWarnings = false;
  let indexCheck = true;
  let queryCheck = true;
  let pending = false;
  let pendingOn: string | undefined;
  let schemaFile: string | true | undefined;
  let devUrl: string | undefined;
  let deploy = false;
  let replicas: number | undefined;
  let connectionLimit: number | undefined;
  let cpus: number | undefined;
  let migrations: string | undefined;
  let strictMigrations = false;
  let historyTable: string | undefined;
  let rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help' || argv[i] === '-h') {
      write(
        `${CHECK_USAGE}\n\nRegenerate the App's schema types, typecheck it and validate it against its database,\n` +
          'one line per step, and lint its custom components. Exit codes: 1 could not check, 2 schema types, 3 typecheck, 4 validation, 5 components, 6 pending, 7 deploy, 8 stores pending.\n' +
          'A store the App uses that its database lacks is store-pending (exit 8, unless a step above failed): mistri migrate up --app makes it, and validation goes on beside it.\n' +
          '--routes also prints every address the App answers to, and what each one opens.\n' +
          '--design also reads its pages, forms and shell for the compositions that come out basic, each a warning with its fix (mistri docs design).\n' +
          "--fix writes into each App theme's source the color or chart order its contrast and color-blind failures say passes, and checks it again;\n" +
          '  with --design it also deletes each rule the `restated` warnings name: one the platform infers anyway, and names each query the `repeated-query` warnings find as a segment, first, so every step after it says what is left.\n' +
          '--fail-on-design-warning includes design checks and fails with exit 4 when they report warnings.\n' +
          '--warnings lists every warning in full; without it they are one line a kind after the errors (a failing App was buried under ~60 of them).\n' +
          "--defaults prints every rule the platform infers for each resource (mistri docs conventions), the layout each page is drawn in and what its default aside draws, and whether the App's own wins.\n" +
          '--no-index-check skips the indexes step: on PostgreSQL, the foreign keys, default sorts, fixed filters, ownership columns and searches the App reads by that no index leads with (index-missing, with the CREATE INDEX that adds it; tables under 10,000 rows are counted in one line, and --warnings lists those too).\n' +
          "--no-query-check skips the queries step: the database EXPLAINs each read the App's pages would make (lists, related and grouped lists, timelines, breakdowns, figures, rollups) and says the ones it refuses (query-invalid, with the page:section); nothing is run, and PostgreSQL plans them in a READ ONLY transaction.\n" +
          '--bump <command> moves a command whose contract changed to its next version in authority.lock (its API route, receipts and jobs follow).\n' +
          "--pending judges the App against the schema as it will be after the pending migrations (mistri migrate), applied to a scratch copy, or with --pending-on <url> to the scratch database that URL names (a branch of the database, never the App's own). Exit 6: one failed there. The backstop step is not judged on a copy: check without --pending once they are applied.\n" +
          "--deploy judges whether the App survives a container being replaced (mistri docs build-and-deploy): it refuses a source or auth.store on a SQLite file, the default auth.store, and a missing BETTER_AUTH_SECRET or ${NAME} the environment lacks, and with --replicas <n> (or --workers <n|auto>, each replica's processes) above one process it warns about per-process rate limits and counts every process's pools. It also reads the migrations not yet applied and warns about a statement that breaks the code still running (a dropped or renamed column or table, a type change, SET NOT NULL, a NOT NULL column without a default), as expand/contract steps; mark a deliberate one with a '-- mistri: contract' comment on the line before it, and add --strict-migrations to fail on the rest. Run it with the deployment's environment. Exit 7.\n" +
          '--json prints one JSON document instead (schema/check.schema.json): every finding with its code, file, line, column, path and fix.\n' +
          '--brief prints one line per problem, `code file:line message — fix: …`, and nothing else (ok when there is none): errors each in full, warnings a group by code and resource with its count and one example (--warnings lists every one). Exit codes are the same. mistri explain <code> says more.',
      );
      return CHECK_EXIT.passed;
    }
    // This command's own: the route table is a reading of the App, not a mode of the server.
    if (argv[i] === '--routes') {
      routes = true;
      continue;
    }
    if (argv[i] === '--design') {
      design = true;
      continue;
    }
    if (argv[i] === '--fix') {
      fix = true;
      continue;
    }
    if (argv[i] === '--defaults') {
      defaults = true;
      continue;
    }
    if (argv[i] === '--warnings') {
      showWarnings = true;
      continue;
    }
    if (argv[i] === '--no-index-check') {
      indexCheck = false;
      continue;
    }
    if (argv[i] === '--no-query-check') {
      queryCheck = false;
      continue;
    }
    if (argv[i] === '--fail-on-design-warning') {
      design = true;
      failOnDesignWarning = true;
      continue;
    }
    if (argv[i] === '--pending') {
      pending = true;
      continue;
    }
    if (argv[i] === '--pending-on') {
      const given = argv[++i];
      if (given === undefined || given.startsWith('-')) {
        console.error(`mistri check: --pending-on needs the URL of a scratch database. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      pending = true;
      pendingOn = given;
      continue;
    }
    if (argv[i] === '--schema-file') {
      // A file named, or the App's own schema.sql: a database to check beside is never a .sql.
      schemaFile = argv[i + 1] !== undefined && /\.sql$/i.test(argv[i + 1]) ? argv[++i] : true;
      continue;
    }
    if (argv[i] === '--dev-url') {
      const given = argv[++i];
      if (given === undefined || given.startsWith('-')) {
        console.error(`mistri check: --dev-url needs the URL of a PostgreSQL server where scratch databases may be made. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      devUrl = given;
      continue;
    }
    if (argv[i] === '--strict-migrations') {
      strictMigrations = true;
      continue;
    }
    if (argv[i] === '--deploy') {
      deploy = true;
      continue;
    }
    if (argv[i] === '--replicas') {
      const given = argv[++i];
      if (given === undefined || !/^[1-9]\d{0,3}$/.test(given)) {
        console.error(`mistri check: --replicas takes the number of instances you will run, like 3. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      replicas = Number(given);
      continue;
    }
    if (argv[i] === '--connection-limit') {
      const given = argv[++i];
      if (given === undefined || !/^[1-9]\d{0,5}$/.test(given)) {
        console.error(`mistri check: --connection-limit takes the connections the database allows this role, like 100. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      connectionLimit = Number(given);
      continue;
    }
    if (argv[i] === '--cpus') {
      const given = argv[++i];
      if (given === undefined || !/^[1-9]\d{0,3}$/.test(given)) {
        console.error(`mistri check: --cpus takes the cores the deployment has, like 1 or 4. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      cpus = Number(given);
      continue;
    }
    if (argv[i] === '--migrations' || argv[i] === '--history-table') {
      const given = argv[++i];
      if (given === undefined || given.startsWith('-')) {
        console.error(`mistri check: ${argv[i - 1]} needs a value. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      if (argv[i - 1] === '--migrations') migrations = given;
      else historyTable = given;
      continue;
    }
    if (argv[i] === '--app') {
      if (app !== undefined) {
        console.error(`mistri check: --app may be supplied only once. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      app = argv[++i];
      if (app === undefined || app.startsWith('-')) {
        console.error(`mistri check: --app needs a directory. ${CHECK_USAGE}`);
        return CHECK_EXIT.couldNotCheck;
      }
      continue;
    }
    rest.push(argv[i]);
  }
  if (!app) {
    console.error(`mistri check: --app <dir> names the App to check, or run it in the App's directory. ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  if (replicas !== undefined && !deploy) {
    console.error(`mistri check: --replicas says how many instances --deploy judges for. ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  if ((connectionLimit !== undefined || cpus !== undefined) && !deploy) {
    console.error(
      `mistri check: --connection-limit says what --deploy holds the pools to, and --cpus the cores it sizes them for. ${CHECK_USAGE}`,
    );
    return CHECK_EXIT.couldNotCheck;
  }
  if ((migrations !== undefined || historyTable !== undefined) && !pending && !deploy) {
    console.error(`mistri check: --migrations and --history-table say where --pending and --deploy find the migrations. ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  if (devUrl !== undefined && schemaFile === undefined) {
    console.error(`mistri check: --dev-url is the server --schema-file loads its scratch database on. ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  if (schemaFile !== undefined && (pending || deploy)) {
    console.error(
      `mistri check: --schema-file checks the App against a scratch database made from schema.sql; --pending and --deploy judge the migrations against a real one. ${CHECK_USAGE}`,
    );
    return CHECK_EXIT.couldNotCheck;
  }
  if (strictMigrations && !deploy) {
    console.error(`mistri check: --strict-migrations makes --deploy fail on a migration that breaks the running code. ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  let opts = parseArgs(rest);
  /* --workers is the start's flag, read by parseArgs as the start reads it (and MISTRI_WORKERS with it, the
     deployment's environment being what --deploy is run with): here it multiplies the processes --deploy counts. */
  if (rest.includes('--workers') && !deploy) {
    console.error(`mistri check: --workers says how many processes each instance runs, for --deploy to count. ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  /* The count a start here would run (`auto` unless asked: the cores, narrowed by a container's limits), or the
     cores --cpus names. */
  const workers = deploy ? workerCount(opts, cpus ?? availableCores().cores) : 1;
  if (typeof workers === 'string') {
    console.error(`mistri check: ${workers} ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  const mode = MODES.find(([key]) => opts[key] !== undefined && opts[key] !== false);
  const refusal = opts.unknown
    ? `unknown option "${opts.unknown}"`
    : mode
      ? `${mode[1]} is a mode of its own; mistri check takes the App's database and its server entries`
      : undefined;
  if (refusal) {
    console.error(`mistri check: ${refusal}. ${CHECK_USAGE}`);
    return CHECK_EXIT.couldNotCheck;
  }
  const appDir = resolve(app);
  const info = await stat(appDir).catch(() => undefined);
  if (!info?.isDirectory()) {
    console.error(`mistri check: ${app} is not a directory. Check an App's directory: its manifest, pages/ and types travel together.`);
    return CHECK_EXIT.couldNotCheck;
  }
  /* A build is checked once, when `mistri build` makes it (its typecheck, validation and database steps), and is
     served as it is. Checked again it crashed on the commands module it no longer has as a source (an external
     assessment met "Cannot read properties of undefined"); it is refused by name, with the two things to do instead. */
  if (existsSync(join(appDir, BUILD_MANIFEST))) {
    const source = builtFrom(appDir);
    console.error(
      `mistri check: ${app} is a build output (it holds ${BUILD_MANIFEST}); check reads an App's source. ` +
        `Check the source App${source ? ` at ${shown(source)}` : ' it was built from'} (mistri check --app ${source ? shown(source) : '<source>'}), ` +
        `or serve the build as it is (mistri --app ${app}): mistri build checked it when it was made.`,
    );
    return CHECK_EXIT.couldNotCheck;
  }
  /* Read as CommonJS, every import in the App is an error of its own (TS1295) and the load fails
     with "Cannot use import statement outside a module": one line with the fix says it instead. */
  const commonJs = moduleTypeProblem(appDir, shown);
  if (commonJs) {
    console.error(`mistri check: ${commonJs}`);
    return CHECK_EXIT.couldNotCheck;
  }

  /* With --pending, the database is a scratch copy with the pending
     migrations applied (build/pending.ts), and every step below reads it. */
  let copy: ScratchCopy | undefined;
  if (pending) {
    const { pendingCopy } = await import('./pending.js');
    try {
      copy = await pendingCopy(
        appDir,
        rest,
        {
          ...(migrations !== undefined ? { migrations } : {}),
          ...(historyTable !== undefined ? { table: historyTable } : {}),
          ...(pendingOn !== undefined ? { on: pendingOn } : {}),
        },
        // The sections the rest of check reads the file with: the copy's reading must accept what check and serve do.
        CONFIG_SECTIONS,
      );
    } catch (error) {
      console.error(`mistri check: --pending could not make its copy: ${(error as Error).message}`);
      return CHECK_EXIT.couldNotCheck;
    }
    if (copy.status === 'failed') {
      write(`Checking in ${shown(appDir)}`);
      write(`  pending  failed  ${copy.detail}`);
      for (const line of copy.lines) write(`                   ${line}`);
      write(`pending failed: the App was not judged. Exit ${CHECK_EXIT.pending}.`);
      emit?.({
        version: 1,
        app: null,
        dir: shown(appDir),
        ok: false,
        exit: CHECK_EXIT.pending,
        seconds: Number(((performance.now() - started) / 1000).toFixed(1)),
        steps: [{ step: 'pending', status: 'failed', detail: copy.detail }],
        problems: [problem('pending', 'pending-migration', [copy.detail, ...copy.lines].join('\n'))],
      });
      return CHECK_EXIT.pending;
    }
    rest = copy.args;
    opts = parseArgs(rest);
  }

  /* With --schema-file, the database is a scratch one made from schema.sql (build/schemaFile.ts): the App's own is
     never reached, and every step below reads the scratch. */
  if (schemaFile !== undefined) {
    const { schemaFileCopy } = await import('./schemaFile.js');
    try {
      const made = await schemaFileCopy(
        appDir,
        rest,
        { ...(typeof schemaFile === 'string' ? { file: schemaFile } : {}), ...(devUrl !== undefined ? { devUrl } : {}) },
        CONFIG_SECTIONS,
      );
      copy = { ...made, status: 'passed', name: 'schema file' };
    } catch (error) {
      console.error(`mistri check: --schema-file could not make its scratch database: ${(error as Error).message}`);
      return CHECK_EXIT.couldNotCheck;
    }
    rest = copy.args;
    opts = parseArgs(rest);
  }

  /* The database, as a start would reach it. Its narration is not this
     command's to print: stdout is the three verdicts. */
  const registry = new Registry();
  const log = console.log;
  console.log = () => {};
  try {
    const config = await readStartupConfig(opts, registry, CONFIG_SECTIONS);
    /* A config beside the App may list it — that is where its environment is
       written (`apps[].env`) — but not another App, which would be checked
       beside this one. */
    const others = config.apps.filter((dir) => resolve(dir) !== appDir);
    if (others.length) {
      console.error(
        `mistri check: ${config.configPath} lists "apps" other than ${shown(appDir)}, which would check a second App beside this one. ` +
          'Give it a config that lists only this App, or connections only.',
      );
      return CHECK_EXIT.couldNotCheck;
    }
    const env = config.appEnv[appDir];
    if (opts.target) {
      const added = registry.add({ name: redact(opts.target), url: opts.target, schemas: opts.schemas, source: 'argument' });
      registry.setActive(added.id);
    }
    if (!registry.list().length) {
      console.error(
        'mistri check: no database to check the App against. Name it — a SQLite file, --db <url>, or --config <file> — ' +
          'or keep a mistri.json beside where you run it; or, with none, check against the schema the App declares: ' +
          '--schema-file [<schema.sql>] (--dev-url <server> on PostgreSQL).',
      );
      return CHECK_EXIT.couldNotCheck;
    }

    let loaded: LoadedApp | undefined;
    /* An App whose views or pages are refused still has its data half —
       connections, resources, grants — and that is all the schema types
       read. Typechecking against last week's types instead turned one
       refusal into a screen of "not a column" errors for columns that exist. */
    let partial: LoadedApp | undefined;
    const manifest =
      opts.appEntry !== undefined
        ? resolve(opts.appEntry)
        : ['app.ts', 'app.mjs', 'app.json'].map((name) => join(appDir, name)).find((file) => existsSync(file));
    /* The config's "presentation", laid over the App as a start lays it, so the name, theme and fonts judged here are
       the ones served. A presentation the server would refuse is said once, in the server's words, by the validation
       step, which runs the real start; here the App is read without it. */
    let presentation: ReturnType<typeof presentationOf>;
    try {
      presentation = presentationOf(config);
    } catch {
      presentation = undefined;
    }
    // The deployment's sign-in store, likewise: `--deploy` judges the store this deployment opens, not the App's fallback.
    let deploymentAuth: ReturnType<typeof deploymentAuthOf>;
    try {
      deploymentAuth = deploymentAuthOf(config);
    } catch {
      deploymentAuth = undefined;
    }
    const load = async () => {
      loaded = partial = undefined;
      try {
        loaded = await loadApp(appDir, {
          lock: 'report',
          ...(presentation ? { presentation } : {}),
          ...(deploymentAuth ? { deploymentAuth } : {}),
          // Its own components step names each finding, coded and placed; a refused load would say them once, unplaced.
          componentLint: false,
          ...(opts.appEntry !== undefined ? { entry: opts.appEntry } : {}),
          ...(env ? { env } : {}),
          ...(opts.commands !== undefined ? { commands: opts.commands } : {}),
        });
      } catch (error) {
        // Said once, by the validation step, in mistri check's own words.
        if (error instanceof AppProblems && error.partial && manifest) {
          partial = { path: manifest, dir: appDir, app: error.partial as AppDef, pages: [], sources: {} };
          partialApps.add(partial);
          /* The commands module is its own file, read whether or not the definition parses: an unrelated refusal
             (a page, a nav entry) must not leave mistri-commands.d.ts stale and turn the next typecheck into a
             screen of errors about commands that exist. */
          try {
            const given = opts.commands ?? besideCommands(appDir);
            const read = await loadAppCommands(given, appDir);
            if (read) partial.commands = { file: read.file, registry: read.registry };
          } catch {
            // A commands module that does not load is the validation step's to say.
          }
        }
      }
    };
    await load();
    /* The catalog the App is served with, rollups and soft keys included: what the fix, the addresses and the
       design lint read it over. */
    const catalogOf = async (app: LoadedApp): Promise<{ schema?: DatabaseSchema; why: string }> => {
      try {
        const bound = app.app.connection ?? (app.app.sources ? app.app.sources[homeSourceOf(app.app)!]?.connection : undefined);
        const connection = bound
          ? registry.list().find((c) => c.id === bound || c.name === bound)
          : registry.list().find((c) => c.id === registry.active);
        if (!connection) throw new Error(`the App names connection "${bound}", which is not configured`);
        return {
          schema: (await loadAppRuntimeResources(registry, app.app, connection.id, undefined, { deferApiCheck: true })).schema,
          why: '',
        };
      } catch (error) {
        return { why: `could not read the App's catalog: ${(error as Error).message}` };
      }
    };
    /* The fix runs first and the App is read again after it, so every step below — the validation's warnings, the
       design lint — says what is left rather than what the fix just deleted. */
    let fixStep: Step | undefined;
    if (design && fix && loaded) {
      const { schema, why } = await catalogOf(loaded);
      if (!schema) fixStep = { name: 'fix', status: 'skipped', detail: why, lines: [] };
      else {
        const before: LoadedApp = loaded;
        const { fixed, left } = fixRestated(before.app, withRollups(before.app, schema), appDir, (warning) =>
          saidByMessage(before, warning),
        );
        // A query said in several places becomes a segment said once (appSegments.ts repeatedQueries).
        const lifted = fixRepeatedQueries(before.app, withRollups(before.app, schema), appDir);
        // A command's input label that is its key made words goes the same way, from the commands module.
        const relabeled = fixCommandLabels(commandRestatedWarnings(before.commands?.registry), before.commands?.file);
        fixed.push(...relabeled.fixed);
        left.push(...relabeled.left);
        fixStep = {
          name: 'fix',
          status: 'passed',
          detail:
            [
              fixed.length ? `${fixed.length} restated rule${fixed.length === 1 ? '' : 's'} deleted` : '',
              lifted.fixed.length ? `${lifted.fixed.length} repeated quer${lifted.fixed.length === 1 ? 'y' : 'ies'} named as segments` : '',
            ]
              .filter(Boolean)
              .join(', ') || 'nothing restated',
          lines: [...fixed, ...lifted.fixed, ...[...left, ...lifted.left].map((line) => `left: ${line}`)],
        };
        if (fixed.length || lifted.fixed.length) await load();
      }
    }
    /* The App's own themes are fixed in the same pass, --design or not: each failure's passing color is written into
       the theme's source and the App read again, until none is left that can be written — a fix moves one color, and
       a color beside it may then want its own. Three rounds is more than a theme takes. */
    if (fix && loaded) {
      /* A color written in one round and moved again in the next is said once, as it was left. */
      const written = new Map<string, string>();
      const left: string[] = [];
      let now: LoadedApp | undefined = loaded;
      let found = appThemeProblems(now.app);
      for (let round = 0; round < 3 && now && found.some((problem) => problem.fix); round++) {
        const seen = new Set<string>();
        let wrote = false;
        for (const failure of found) {
          if (!failure.fix || seen.has(`${failure.themeId} ${failure.fix.path}`)) continue;
          seen.add(`${failure.themeId} ${failure.fix.path}`);
          const theme = now.app.ui.customThemes?.find((item) => item.id === failure.themeId);
          const result = writeThemeFix(appDir, failure.themeId, failure.fix, theme ? writtenAt(theme, failure.fix.path) : undefined);
          if ('done' in result) {
            written.delete(`${failure.themeId} ${failure.fix.path}`);
            written.set(`${failure.themeId} ${failure.fix.path}`, result.done.replace(`${appDir}/`, ''));
            wrote = true;
          } else left.push(result.left);
        }
        if (!wrote) break;
        await load();
        now = loaded as LoadedApp | undefined;
        found = now ? appThemeProblems(now.app) : [];
      }
      if (written.size || left.length) {
        const detail = `${written.size} theme color${written.size === 1 ? '' : 's'} written`;
        const lines = [...written.values(), ...[...new Set(left)].map((line) => `left: ${line}`)];
        fixStep =
          fixStep?.status === 'passed'
            ? { ...fixStep, detail: `${detail}, ${fixStep.detail}`, lines: [...lines, ...fixStep.lines] }
            : { name: 'fix', status: 'passed', detail: fixStep ? `${detail}; ${fixStep.detail}` : detail, lines };
      }
    }
    const named = loaded ?? partial;
    write(`Checking ${named ? `"${named.app.name}" ` : ''}in ${shown(appDir)}`);
    /* What the run resolved, said where the profile or the App's own mistri.json decided any of it: a run that
       named everything by flag reads as it always did, and --json carries the context either way. */
    const context = projectContext();
    const conventions = named ? appEntries(named, opts) : {};
    if (fromProfile(context) && claimContext()) for (const line of contextLines(context, conventions)) write(`  ${line}`);
    if (config.environmentTargetNote) write(`  note: ${config.environmentTargetNote}`);
    const presented = loaded && presentation?.apps[loaded.app.id];
    if (loaded && presentation && presented)
      write(`  presentation: ${Object.keys(presented).join(', ')} from ${shown(presentation.file ?? 'the config file')}`);
    // Where it came from, never the store itself: a URL carries a password.
    if (loaded && deploymentAuth?.apps[loaded.app.id]) write(`  auth.store: from ${shown(deploymentAuth.file ?? 'the config file')}`);
    let routeTableSaid: Array<{ path: string; what: string }> | undefined;
    const steps: Step[] = copy ? [{ name: copy.name ?? 'pending', status: copy.status, detail: copy.detail, lines: copy.lines }] : [];
    if (fixStep) steps.push(fixStep);
    /* A page is named by its label in a sentence and by its key in the definition. */
    const pageIds = new Map((named?.pages ?? []).map((page) => [page.name, page.id] as const));

    /* The App's own themes, judged first: each failure with the color that passes (shared/themeFix.ts). */
    const themeProblems: FixedThemeProblem[] = named ? appThemeProblems(named.app) : [];
    const themed = loaded ?? named;
    if (themed?.app.ui.customThemes?.length) {
      /* The theme the App wears may suggest where the menu goes; where the App says so itself, its word wins, said once. */
      const wornTheme = themed.app.ui.customThemes.find((theme) => theme.id === themed.app.ui.theme?.preset);
      const overridden = placementIn(themed.app.ui, wornTheme).overridden;
      steps.push({
        name: 'themes',
        status: themeProblems.length ? 'failed' : 'passed',
        detail: themeSummary(themed.app.ui.customThemes, themeProblems),
        lines: overridden ? [`note: ${overridden}`] : [],
      });
    }
    const faces = loaded ? fontSummary(loaded.app, loaded.fonts) : undefined;
    /* The budget fails check, not a warning beside it: past it, the faces move every page's text as they land. */
    const overBudget = loaded ? fontBudgetProblem(loaded.app, loaded.fonts) : undefined;
    if (faces)
      steps.push({
        name: 'fonts',
        status: overBudget ? 'failed' : 'passed',
        detail: faces,
        lines: overBudget ? [overBudget] : [],
        /* The theme contract's C11: the budget's own code and its sentence, not the step's summary of the faces. */
        ...(overBudget
          ? { problems: [problem('fonts', 'theme-budget', overBudget, { fix: 'Ship fewer weights, or a variable file cut to Latin.' })] }
          : {}),
      });
    const byFile = loaded ? foundByFile(loaded, appDir) : [];
    if (byFile.length)
      steps.push({
        name: 'files',
        status: 'passed',
        detail: `${byFile.length} found by ${byFile.length === 1 ? 'its file' : 'their files'}`,
        lines: byFile,
      });
    /* A theme's failure is said by validation in the words it was found with; it is placed at the key that says the color. */
    const themeSaid = new Map(themeProblems.map((found) => [found.message, found] as const));

    // 1. The schema types, before the typecheck that reads them.
    steps.push(await schemaTypes(registry, named, appDir));
    /* The server entries, the commands module the App was loaded with among them, and the command types it generated. */
    const generated = existsSync(join(appDir, COMMAND_TYPES)) ? [join(appDir, COMMAND_TYPES)] : [];
    const entries = [
      ...new Set(
        [opts.commands, loaded?.commands?.file || undefined, opts.jobs, opts.policy]
          .filter((file): file is string => Boolean(file))
          .map((file) => resolve(file)),
      ),
    ];
    entries.push(...generated);
    /* Its free-form pages too: each is checked against the reads, commands and loaders it declares (packages/mistri/schema/page.d.ts). */
    entries.push(...(loaded?.pageFiles ?? []).map((file) => join(appDir, file)));
    /* Its catalogs: a translation is typed against the source catalog's keys (packages/mistri/schema/app.d.ts defineMessages). */
    entries.push(...(loaded?.messageFiles ?? []).map((file) => join(appDir, file)));
    const typed = await typecheckApp(appDir, [...((loaded?.path ?? manifest) ? [loaded?.path ?? manifest!] : []), ...entries]);
    const columns = await schemaColumns(appDir);
    const hidden = await hiddenColumns(appDir);
    /* Types an older version wrote, left as they were: the errors below are likely theirs, so the cause leads. */
    const olderTypes = typed.status === 'failed' && olderGeneratedTypes(await readFile(join(appDir, TYPES), 'utf8').catch(() => ''));
    const olderSaid = 'schema types are from an older version; run mistri check to regenerate';
    const typecheckStep: Step =
      typed.status === 'failed'
        ? {
            name: 'typecheck',
            status: 'failed',
            detail: olderTypes ? `${olderSaid}. ${typed.detail}` : typed.detail,
            lines: [...(olderTypes ? [olderSaid] : []), ...readableTypeErrors(typed.output ?? '', 20, columns, !named, hidden, appDir)],
            /* Each of tsc's errors at its own file, line and column, with the definition path the position is inside. */
            problems: await Promise.all(
              parseTsc(typed.output ?? '').map(async (error) => {
                const file = error.file === undefined ? undefined : resolve(appDir, error.file);
                const inner = error.detail.at(-1);
                const fix = hint(error, columns, hidden, appDir);
                const path = file && error.line ? await pathAt(file, error.line, error.column ?? 1, appDir) : undefined;
                return problem(
                  'typecheck',
                  error.code,
                  shorten(inner && inner !== error.message ? `${error.message} ${inner}` : error.message),
                  {
                    ...(file ? { file: near(file), line: error.line, column: error.column } : {}),
                    ...(path ? { path } : {}),
                    ...(fix ? { fix } : {}),
                  },
                );
              }),
            ),
          }
        : { name: 'typecheck', status: typed.status === 'none' ? 'skipped' : typed.status, detail: typed.detail, lines: [] };
    /* An App that did not load at all had its schema types left as they were, so its typecheck reads stale types: one
       misplaced key became a screen of "not a column" for every rollup and new column, printed before the one real
       problem. The load's problem is said first, and the typecheck waits for it. */
    const unloaded = !named;
    if (!unloaded) steps.push(typecheckStep);

    /* 2b. The indexes the App's reads lean on (checkIndexes.ts), read before validation: on PostgreSQL they say
       what the older, leading-column advice in validation's warnings said, and say it with the fix. */
    const ran = indexCheck && loaded ? await indexStep(registry, loaded, opts.policy, showWarnings) : undefined;
    const indexed = ran?.step;
    /* 2c. What the database says of the reads the App's pages make (checkQueries.ts): planned, never run. */
    const queried = queryCheck && loaded ? await queryStep(registry, loaded) : undefined;
    const OLD_INDEX_ADVICE = /leads no index|has no trigram index/;

    // 3. Validation: the real mistri check, as CI runs it.
    /* The stores the App uses, read as `mistri migrate status --app` reads them (docs/bootstrap-plan.md). One absent
       is the migrate step's to make, not a fault in the App: exit 8 and `store-pending`, whose fix is the migrate
       command, and validation goes on with their attestations set aside, so a real fault shows in the same run
       instead of hiding behind the first absent store. A tenant App's stores are attested where its tenants are
       enrolled, which cannot be set aside; but enrollment is the last thing its startup does, after every check that
       reads only the App and the schema (tenantStartup.ts). A refusal that names the absent stores is that last step's,
       so everything before it passed: validation was skipped whole here, and a field report heard of eleven segment
       names clashing with a column only once `migrate up` had made the stores. */
    const storesStep = loaded && !copy ? await storesPendingStep(registry, loaded, opts, appDir) : undefined;
    const validated = await checkApp([...rest, '--app', appDir], undefined, storesStep !== undefined);
    const tenantWaits =
      storesStep !== undefined &&
      loaded !== undefined &&
      isTenantApp(loaded.app) &&
      validated.code !== 0 &&
      /^Stores this App needs are absent: /m.test(validated.stderr);
    const checked = tenantWaits ? { code: 0, output: '', stdout: '', stderr: '' } : validated;
    // Placed only in the modules the App was loaded from, and what they import: never a copy kept beside them.
    const locator = await sourceLocator(appDir, [...(loaded?.path ? [loaded.path] : manifest ? [manifest] : []), ...entries]);
    const verdict = checked.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => indexed === undefined || !OLD_INDEX_ADVICE.test(line));
    /* A finding's own lines under it (indented past the finding's two spaces): a changed authority lock's diff, one
       granted fact a line. They are the finding's, not findings of their own: each was an `invalid-app` error that
       said "Correct the declaration" over a change the author made on purpose and accepts with --write-authority. */
    const under = new Map<string, string[]>();
    const continued = new Set<string>();
    let lead: string | undefined;
    for (const raw of checked.stdout.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (lead !== undefined && /^ {4,}/.test(raw)) {
        under.set(lead, [...(under.get(lead) ?? []), line]);
        continued.add(line);
      } else lead = line;
    }
    const stderr = checked.stderr.split('\n').filter((line) => line.trim() && !NARRATION.test(line));
    /* Each line's place, once, for the text and the JSON alike: the definition path walked in the module that
       defines the App where the sentence says one, else the sentence's own words found in the App's modules. */
    const places = new Map<string, { file: string; line: number } | undefined>();
    /* A view or page a feature declares is written in the feature, not in defineApp's object: its path is walked
       through `features`, so the place is the feature's own module rather than wherever its words also appear. */
    const origins = named?.origins;
    const written = (path: string | undefined) => {
      const declared = path && /^(views|pages)\.("(?:[^"\\]|\\.)*"|[A-Za-z_$][\w$]*)/.exec(path);
      if (!declared || !origins) return path;
      const key = declared[2].startsWith('"') ? (JSON.parse(declared[2]) as string) : declared[2];
      const feature = (declared[1] === 'views' ? origins.views : origins.pages)[key];
      return feature ? `features.${/^[A-Za-z_$][\w$]*$/.test(feature) ? feature : JSON.stringify(feature)}.${path}` : path;
    };
    for (const line of [...verdict, ...stderr]) {
      const text = line.replace(/^warning: /, '');
      const own = /^([^\s:]+\.(?:m?ts|mjs|js|json)): /.exec(text);
      const theme = themeSaid.get(own ? text.slice(own[0].length) : text);
      if (theme) {
        const place = themePlace(appDir, theme.themeId, theme.at);
        places.set(line, place ? { file: near(place.file), line: place.line } : locator.at(text));
        continue;
      }
      const path = written(pathOfMessage(own ? text.slice(own[0].length) : text, pageIds));
      const walked = path && !/\.(m?[tj]s|json):\d+/.test(text) ? await placeOf(locator.files, path, text, appDir) : undefined;
      places.set(line, walked ? { file: near(walked.file), line: walked.line } : locator.at(text));
    }
    /* One path a line: the place, and the sentence without the file its load prefixed it with. */
    const located = (line: string) => {
      const place = places.get(line);
      return place ? `${place.file}:${place.line}  ${line.replace(/^(warning: )?[^\s:]+\.(?:m?ts|mjs|js|json): /, '$1')}` : line;
    };
    const notes = stderr.map(located);
    /* The App's verdict, "<name>: ok" or "<name>: 2 problems": what comes before it is the listing of the automation
       the App was checked with (jobLoader.ts describeJobs: a line a job, workflow, endpoint and integration), which
       says what runs and is never a problem, however the App fared (TR12). Without one, the load itself failed. */
    const head = verdict.findIndex((line) => VERDICT.test(line));
    const listing = new Set(head > 0 ? verdict.slice(0, head) : []);
    /* The verdict is the last line that is not advice: the warnings follow it. */
    const said = verdict.findLastIndex((line) => !line.startsWith('warning:') && !continued.has(line));
    /* One finding per line the validation said, beside its verdict: a warning or a problem. */
    const found = (line: string, failed: boolean): CheckProblem | undefined => {
      if (continued.has(line)) return undefined;
      const severity: CheckSeverity = line.startsWith('warning: ') ? 'warning' : failed && !listing.has(line) ? 'error' : 'info';
      const text = line.replace(/^warning: /, '');
      /* A sentence starts with the file the load names ("app.ts: …"), which the place below says better. */
      const own = /^([^\s:]+\.(?:m?ts|mjs|js|json)): /.exec(text);
      const message = own ? text.slice(own[0].length) : text;
      if (VERDICT.test(message)) return undefined;
      const place = places.get(line);
      const theme = themeSaid.get(message);
      const path = theme ? `ui.customThemes.${theme.themeId}.${theme.at}` : pathOfMessage(message, pageIds);
      const code = listing.has(line) ? AUTOMATION : validationCode(message);
      return problem(
        'validation',
        code,
        under.has(line) ? `${message} ${under.get(line)!.join('; ')}` : message,
        {
          ...(place ? { file: place.file, line: place.line } : own ? { file: near(resolve(appDir, own[1])) } : {}),
          ...(path ? { path } : {}),
          ...(theme?.fix ? { fix: `${theme.fix.said} (mistri check --fix writes it)` } : {}),
        },
        severity,
      );
    };
    /* The Preview features the App uses (packages/mistri/src/shared/preview.ts): said once, as information; the check still passes. */
    const preview = loaded ? [...previewKeysUsed(loaded.app), ...previewFieldsUsed(loaded.commands?.registry)] : [];
    const previewFinding = preview.length
      ? problem(
          'validation',
          PREVIEW_FEATURE,
          `This App uses Preview features (${preview.join(', ')}). They work as documented and may change in any 1.x release.`,
          { file: shown(loaded!.path) },
          'info',
        )
      : undefined;
    /* The resources whose every read is written to the read audit: information, since it costs each of their reads a statement. */
    const audited = loaded
      ? Object.entries(loaded.app.resources ?? {}).flatMap(([name, resource]) => (resource.audit?.reads !== undefined ? [name] : []))
      : [];
    const auditFinding = audited.length
      ? problem(
          'validation',
          READ_AUDIT,
          `Reads of ${audited.join(', ')} are written to the read audit: one row a request, before its rows leave the server (mistri audit reads lists them).`,
          { file: shown(loaded!.path) },
          'info',
        )
      : undefined;
    /* The verbs that run at one click: a command that asks nothing ran behind a dialog before 1.0, and an upgrader
       heard it from no one (a field report). Information, since one click is what such a verb is for. */
    const oneClick = loaded
      ? appCommandOccurrences(loaded.app).flatMap((at) =>
          at.surface === 'action' && !at.action.command.input.length && !at.action.confirm ? [`${at.resource}.${at.action.id}`] : [],
        )
      : [];
    const oneClickFinding = oneClick.length
      ? problem(
          'validation',
          ONE_CLICK,
          `${oneClick.length} command action${oneClick.length === 1 ? ' asks' : 's ask'} nothing and run${oneClick.length === 1 ? 's' : ''} at one click, with no dialog: ${oneClick.join(', ')}. Give one confirm: true to ask first.`,
          { file: shown(loaded!.path) },
          'info',
        )
      : undefined;
    /* A theme's value past its range refuses the load as the definition is read, so the App did not load and the
       sentence arrives as the load's: it is the themes step's finding, in its own words and place, not an `invalid-app`. */
    const refused = checked.code !== 0 && !tenantWaits;
    const failure = refused
      ? [...verdict.filter((_, i) => i !== Math.max(head, 0)), ...stderr].flatMap((line) => found(line, true) ?? [])
      : [];
    const ranged = failure.filter((found) => found.code === 'theme-range');
    const rangeProblems = ranged.map((found) => {
      const said = found.message.replace(/^App error: (?:\S+\.(?:m?ts|mjs|js|json): )?/, '');
      const path = /(ui\.customThemes\[\d+\]\S*?)(?: \(|\s+must)/.exec(said)?.[1];
      return problem(
        'themes',
        'theme-range',
        said,
        {
          ...(found.file ? { file: found.file, ...(found.line ? { line: found.line } : {}) } : manifest ? { file: near(manifest) } : {}),
          ...(path ? { path } : {}),
          fix: 'Write a value inside the range the message gives.',
        },
        'error',
      );
    });
    /* The authority lock's difference, when the App loaded here and the check's own load did not: the lock is judged
       after a load, so a second, unrelated refusal would otherwise hide the change and the one command that accepts it. */
    const lockSaid =
      loaded?.authority && ((head < 0 && refused) || tenantWaits) ? authorityLockProblem(loaded.authority, 'lines') : undefined;
    const lockFinding = lockSaid
      ? problem('validation', 'authority-lock', lockSaid.replace(/\n\s+/g, '; '), {
          file: near(loaded!.authority!.lockPath),
        })
      : undefined;
    if (rangeProblems.length) {
      const index = steps.findIndex((step) => step.name === 'schema types');
      steps.splice(index < 0 ? steps.length : index, 0, {
        name: 'themes',
        status: 'failed',
        detail: `${rangeProblems.length} theme value${rangeProblems.length === 1 ? '' : 's'} out of range`,
        lines: rangeProblems.map((found) => found.message),
        problems: rangeProblems,
      });
    }
    steps.push(
      tenantWaits
        ? {
            /* The authority lock is judged after enrollment, so it is judged here. */
            name: 'validation',
            status: lockFinding ? 'failed' : 'passed',
            detail: 'judged up to its stores, which are attested as its tenants are enrolled and are not made yet',
            lines: lockFinding ? [lockFinding.message] : [],
            problems: [
              ...(lockFinding ? [lockFinding] : []),
              ...(previewFinding ? [previewFinding] : []),
              ...(auditFinding ? [auditFinding] : []),
              ...(oneClickFinding ? [oneClickFinding] : []),
            ],
          }
        : checked.code === 0
          ? {
              name: 'validation',
              status: 'passed',
              detail: verdict[said] ?? 'ok',
              lines: [...verdict.filter((_, i) => i !== said), ...notes],
              problems: [
                ...[...verdict.filter((_, i) => i !== said), ...stderr].flatMap((line) => found(line, false) ?? []),
                ...(previewFinding ? [previewFinding] : []),
                ...(auditFinding ? [auditFinding] : []),
                ...(oneClickFinding ? [oneClickFinding] : []),
              ],
            }
          : rangeProblems.length && rangeProblems.length === failure.length
            ? {
                name: 'validation',
                status: 'skipped',
                detail: 'not judged: a theme value is out of range, so the App did not load; the themes step says which',
                lines: [],
              }
            : {
                name: 'validation',
                status: 'failed',
                detail: verdict[Math.max(head, 0)] ?? 'the App did not load',
                lines: [
                  ...verdict.filter((_, i) => i !== Math.max(head, 0)).map(located),
                  ...notes.filter((line) => !ranged.some((found) => line.includes(found.message))),
                  ...(lockFinding ? [lockFinding.message] : []),
                ],
                problems: [...failure.filter((found) => found.code !== 'theme-range'), ...(lockFinding ? [lockFinding] : [])],
              },
    );

    /* The agent skill a project copied in (`mistri agent init`) stamped by an older mistri: a failure, since an agent
       reading it writes keys and commands that have since moved, and the fix is one command. */
    const staleSkill = staleSkillWarning(appDir);
    if (staleSkill) {
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged) {
        judged.lines = [...judged.lines, `error: ${staleSkill}`];
        judged.problems = [...(judged.problems ?? []), problem('validation', 'skill-stale', staleSkill)];
        judged.status = 'failed';
      }
    }

    /* A dev script that serves the source without `mistri dev`: a warning, since serving it so is allowed, but a save
       is then not followed and a restart drops the port. */
    const devScript = devScriptWarning(appDir);
    if (devScript) {
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged) {
        judged.lines = [...judged.lines, `warning: ${devScript}`];
        judged.problems = [
          ...(judged.problems ?? []),
          problem('validation', 'dev-script-not-dev', devScript, { fix: 'mistri dev --app <dir>' }, 'warning'),
        ];
      }
    }

    /* A failed validation while migrations wait: the App may be written for the schema they make (a grant or a view
       naming a column a pending migration adds), and --pending judges it against that, on a scratch copy. Said
       only then: a field report built that copy by hand, not knowing the flag was there. */
    if (!pending && schemaFile === undefined) {
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged?.status === 'failed') {
        const { pendingScripts } = await import('./pending.js');
        const waiting = await pendingScripts(
          appDir,
          rest,
          { ...(migrations !== undefined ? { migrations } : {}), ...(historyTable !== undefined ? { table: historyTable } : {}) },
          CONFIG_SECTIONS,
        );
        if (waiting.length)
          judged.lines = [
            ...judged.lines,
            `note: ${waiting.length} migration${waiting.length === 1 ? ' is' : 's are'} pending (${waiting.slice(0, 3).join(', ')}${waiting.length > 3 ? ', …' : ''}). ` +
              'mistri check --pending judges the App against the schema as it will be once applied, on a scratch copy of the database.',
          ];
      }
    }

    /* A role granted a command whose `read` names a table that role cannot read is refused on every run, as "not
       available to this account" (businessCommandAuthorization.ts), while everything above passed: said here, naming
       each role, command and table. Judged against the App's own catalog, so a database that cannot be read leaves it
       to the run. */
    if (loaded?.commands?.registry && Object.keys(loaded.commands.registry).length) {
      const { schema } = await catalogOf(loaded);
      const unreadable = schema ? commandUnreadable(loaded.app, loaded.commands.registry, schema) : [];
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged && unreadable.length) {
        const found = unreadable.map((said) => problem('validation', 'command-reads-unreadable', said));
        judged.lines = [...judged.lines, ...unreadable.map((said) => `error: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...found];
        judged.status = 'failed';
      }
      const moneyUnits = schema ? moneyUnitWarnings(loaded.app, loaded.commands.registry, schema) : [];
      if (judged && moneyUnits.length) {
        const found = moneyUnits.map((said) => problem('validation', 'money-unit-mismatch', said, undefined, 'warning'));
        judged.lines = [...judged.lines, ...moneyUnits.map((said) => `warning: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...found];
      }
    }

    /* A tenant App's public command whose handler removes a row is refused on every run (tenantIntake.ts,
       tenantCommandTransaction.ts): said here, by command, when the handler's own text shows the removal. */
    if (loaded?.commands?.registry && loaded.app.auth?.rows === 'tenant') {
      const removing = publicCommandRemovals(loaded.commands.registry);
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged && removing.length) {
        judged.lines = [...judged.lines, ...removing.map((said) => `error: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...removing.map((said) => problem('validation', 'public-command-remove', said))];
        judged.status = 'failed';
      }
    }

    if (loaded?.commands?.registry) {
      const badFiles = rowPolicyFileInputProblems(loaded.app, loaded.commands.registry);
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged && badFiles.length) {
        judged.lines = [...judged.lines, ...badFiles.map((said) => `error: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...badFiles.map((said) => problem('validation', 'row-policy-command-files', said))];
        judged.status = 'failed';
      }
    }

    /* A handler's publicLink('view') whose literal view no signed-out visitor opens throws on every run that reaches it
       (links/publicLink.ts): said here, by command and view; App load refuses it as well. */
    if (loaded?.commands?.registry) {
      const unlinkable = publicLinkCallProblems(loaded.app, loaded.commands.registry);
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged && unlinkable.length) {
        judged.lines = [...judged.lines, ...unlinkable.map((said) => `error: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...unlinkable.map((said) => problem('validation', 'public-link-not-public', said))];
        judged.status = 'failed';
      }
    }

    /* A query over a resource whose reads are audited, which the audit could not record, refuses every read through
       it (checkReadAudit.ts): said here, by view and tab. */
    if (audited.length) {
      const { schema } = await catalogOf(loaded!);
      const unrecordable = schema ? readAuditUnrecordable(loaded!.app, schema) : [];
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged && unrecordable.length) {
        judged.lines = [...judged.lines, ...unrecordable.map((said) => `error: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...unrecordable.map((said) => problem('validation', 'read-audit-query', said))];
        judged.status = 'failed';
      }
    }

    /* An HTTP connection's description against the spec it pins: the adapter reads the description alone, so a spec that
       moved on is said here. A warning (a spec file that is gone) does not fail. */
    const specFindings = await httpSpecFindings(registry.configs());
    if (specFindings.length) {
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged) {
        judged.lines = [...judged.lines, ...specFindings.map((found) => `${found.severity}: ${found.message}`)];
        judged.problems = [
          ...(judged.problems ?? []),
          ...specFindings.map((found) => problem('validation', found.code, found.message, { fix: found.fix }, found.severity)),
        ];
        if (specFindings.some((found) => found.severity === 'error')) judged.status = 'failed';
      }
    }

    if (storesStep) steps.push(storesStep);
    const fenceStep = loaded && !copy ? await backstopStep(registry, loaded, opts, appDir) : undefined;
    if (fenceStep) steps.push(fenceStep);
    if (indexed) steps.push(indexed);
    if (queried?.step) steps.push(queried.step);

    if (unloaded)
      steps.push(
        typecheckStep.status === 'failed'
          ? {
              name: 'typecheck',
              status: 'skipped',
              detail: `not judged: the App did not load, so its schema types are as they were. Fix what validation says, then check again`,
              lines: [],
            }
          : typecheckStep,
      );

    // 4. Custom components, when it declares any: their sources, as compiled.
    if (loaded?.components) {
      // A free-form page's sources are held to what it declares, and its literal paths to its reads as the server holds them.
      const pages = pageManifestsOf(loaded.app);
      const rawSchema = pages.size ? (await catalogOf(loaded)).schema : undefined;
      const schema = rawSchema ? withRollups(loaded.app, rawSchema) : undefined;
      /* A component's useMessage key the source catalog lacks is said as the key itself, by design (sdk/appMessage.ts),
         so serving never fails on one: check is where it fails. */
      const catalogs = appCatalogs(loaded.app);
      const messages = catalogs
        ? { keys: new Set(Object.keys(catalogs.locales[catalogs.source] ?? {})), file: catalogs.files[catalogs.source] }
        : { keys: new Set<string>() };
      // A section's literal command that nothing offers is refused in the browser: held to the App's offers.
      const lint = await lintComponents(
        appDir,
        loaded.components,
        pages,
        schema,
        messages,
        unpreparedCommands(loaded.app, loaded.commands?.registry),
        loaded.app.assistant ? { placement: loaded.app.assistant.placement } : null,
        Object.values(loaded.app.resources ?? {}).some((resource) => resource.audit?.reads !== undefined),
      );
      const said = (finding: { file: string; line: number; text: string }) =>
        `${shown(join(appDir, finding.file))}:${finding.line}  ${finding.text}`;
      const count = Object.keys(loaded.components.entries).length;
      const findings = [
        ...lint.problems.map((finding) => [finding, 'error'] as const),
        ...lint.warnings.map((finding) => [finding, 'warning'] as const),
      ].map(([finding, severity]) =>
        problem(
          'components',
          componentCode(finding.text),
          finding.text,
          { file: shown(join(appDir, finding.file)), line: finding.line, path: `components.${finding.component}` },
          severity,
        ),
      );
      steps.push(
        lint.problems.length
          ? {
              name: 'components',
              status: 'failed',
              detail: `${lint.problems.length} problem${lint.problems.length === 1 ? '' : 's'} in ${count} component${count === 1 ? '' : 's'}`,
              lines: [...lint.problems.map(said), ...lint.warnings.map((finding) => `warning: ${said(finding)}`)],
              problems: findings,
            }
          : {
              name: 'components',
              status: 'passed',
              detail: `${count} compiled${lint.warnings.length ? `, ${lint.warnings.length} warning${lint.warnings.length === 1 ? '' : 's'}` : ''}`,
              lines: lint.warnings.map((finding) => `warning: ${said(finding)}`),
              problems: findings,
            },
      );
    }

    /* The addresses and the design lint, on request: both read the App over
       the catalog it is served with, rollups and soft keys included. */
    if ((routes || design || defaults) && loaded) {
      const catalog = await catalogOf(loaded);
      const schema = catalog.schema;
      let why = catalog.why;
      if (routes) {
        if (!schema) steps.push({ name: 'routes', status: 'skipped', detail: why, lines: [] });
        else {
          /* Where the App is served, as a server started with these flags
             and this config would serve it (shared/mount.ts): the Apps the
             mounts name are its neighbours, and at the root it may not
             route to one of theirs. */
          let mount: AddressMount | undefined;
          try {
            mount = settingsMount([...new Set([loaded.app.id, ...Object.keys({ ...config.mount, ...opts.mounts })])], opts, config);
          } catch (error) {
            why = (error as Error).message;
          }
          if (!mount) steps.push({ name: 'routes', status: 'failed', detail: why, lines: [], problems: [problem('routes', 'mount', why)] });
          else {
            const moved = loaded.app.ui?.redirects;
            const table = [
              ...checkedRoutes(loaded, schema, mount),
              /* A moved address is one the App answers to too: said with where it goes (ui.redirects). */
              ...Object.entries(moved ?? {}).map(([source, target]) => ({
                path: `${appHome(mount, loaded!.app.id).replace(/\/$/, '')}${source}`,
                what: `moved to ${target} (308, query kept)`,
              })),
            ];
            const clashes = [
              ...mountClashes(appRoutes(loaded, schema), segmentsTakenFrom(mount, loaded.app.id)),
              ...redirectProblems(moved, appRoutes(loaded, schema)),
            ];
            const width = Math.max(...table.map((row) => row.path.length));
            routeTableSaid = table;
            steps.push(
              clashes.length
                ? {
                    name: 'routes',
                    status: 'failed',
                    detail: `${clashes.length} address${clashes.length === 1 ? '' : 'es'} another App holds`,
                    lines: clashes,
                    problems: clashes.map((clash) => problem('routes', 'route-clash', clash, { file: shown(loaded!.path) })),
                  }
                : {
                    name: 'routes',
                    status: 'passed',
                    detail: `${table.length} addresses`,
                    lines: table.map((row) => `${row.path.padEnd(width)}  ${row.what}`),
                  },
            );
          }
        }
      }
      /* Every read a command makes under its own authority rather than its
         caller's (`elevate`), for review: which tables, and which granted
         roles would not read them otherwise. Listed, never a warning — an
         elevation is a decision, and this is where it is seen. */
      if (design) {
        const byCommands = commandElevations(loaded.app, loaded.commands?.registry ?? {}, schema);
        // A page's loader that elevates is listed with them: the same decision, made for a read.
        const byLoaders = loaderElevations(loaded.app, loaded.loaders, schema);
        const lines = [...byCommands, ...byLoaders];
        const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
        // An App that elevates nothing has nothing to review: no step.
        if (lines.length)
          steps.push({
            name: 'elevations',
            status: 'passed',
            detail: byLoaders.length
              ? `${counted(byCommands.length, 'command')} and ${counted(byLoaders.length, 'loader')} read above the caller`
              : `${lines.length} command${lines.length === 1 ? '' : 's'} read${lines.length === 1 ? 's' : ''} above the caller`,
            lines,
          });
      }
      /* Each segment and what it costs where it is named: its own columns, a join per reference it reads
         through, or a subquery per row for a rollup. Listed, never a warning: the cost is the query's. */
      if (design && schema) {
        const stated = withRollups(loaded.app, schema);
        const lines = Object.entries(loaded.app.resources ?? {}).flatMap(([resource, block]) => {
          const table = tableNamed(stated, block.physical ?? resource);
          return Object.entries(block.segments ?? {}).map(
            ([name, segment]) =>
              `${`${resource}.${name}`.padEnd(28)}  ${(table ? (segmentCost(stated, table.id, name) ?? 'unread') : 'unread').padEnd(8)}  ${segment.query}`,
          );
        });
        if (lines.length)
          steps.push({
            name: 'segments',
            status: 'passed',
            detail: `${lines.length} segment${lines.length === 1 ? '' : 's'}`,
            lines,
          });
      }
      /* Every convention the platform applies, per resource: what `restated` measures against, made visible. */
      if (defaults) {
        if (!schema) steps.push({ name: 'defaults', status: 'skipped', detail: why, lines: [] });
        else {
          const stated = withRollups(loaded.app, schema);
          const rows = inferredReport(loaded.app, stated);
          const forms = Object.entries(loaded.app.resources ?? {}).flatMap(([resource]) => {
            const table = tableNamed(stated, resource);
            return Object.entries(table ? inferredFormDefaults(table) : {}).map(([column, value]) => ({ resource, column, value }));
          });
          /* Each screen page's layout: the one its sections make where it names none (pageLayouts.ts), and why. */
          const layouts = loaded.pages
            .filter((page) => !page.document)
            .map((page) => {
              const written = page.layout !== undefined && page.layoutWhy === undefined;
              const chosen = written ? undefined : page.layout ? { layout: page.layout, why: page.layoutWhy! } : chooseLayout(page);
              return { name: `page ${page.id}`, layout: page.layout ?? chosen!.layout, why: chosen?.why, written };
            });
          /* Each record page's default aside (pageAnatomy.ts): which fields it draws, or why none — a field report
             could not tell when the rail appears. Judged on the whole catalog; a reader who cannot read a column is
             not offered it. */
          const asides = loaded.pages
            .filter((page) => !page.document)
            .map((page) => {
              const paths = defaultAsidePaths(stated, page);
              return {
                name: `page ${page.id}`,
                said:
                  typeof paths === 'string'
                    ? `aside ${paths}`
                    : `aside the remaining fields (${paths.join(', ')}); aside: false leaves it out`,
              };
            });
          const chosen = layouts.filter((row) => !row.written).length;
          const width = Math.max(
            0,
            ...rows.map((row) => `${row.resource}.${row.column}`.length),
            ...forms.map((row) => `${row.resource}.${row.column}`.length),
            ...layouts.map((row) => row.name.length),
          );
          steps.push({
            name: 'defaults',
            status: 'passed',
            detail: `${rows.length} display rule${rows.length === 1 ? '' : 's'}, ${forms.length} form default${forms.length === 1 ? '' : 's'} and ${chosen} page layout${chosen === 1 ? '' : 's'} inferred`,
            lines: [
              ...rows.map(
                (row) =>
                  `${`${row.resource}.${row.column}`.padEnd(width)}  ${JSON.stringify(row.rule)}  ${row.why}${row.overridden ? ' (the App says its own)' : ''}`,
              ),
              ...forms.map(
                (row) =>
                  `${`${row.resource}.${row.column}`.padEnd(width)}  form default ${JSON.stringify(row.value)}  the schema's DEFAULT`,
              ),
              ...layouts.map(
                (row) => `${row.name.padEnd(width)}  layout '${row.layout}'  ${row.written ? 'the App says its own' : row.why}`,
              ),
              ...asides.map((row) => `${row.name.padEnd(width)}  ${row.said}`),
            ],
          });
        }
      }
      if (design) {
        if (!schema) steps.push({ name: 'design', status: 'skipped', detail: why, lines: [] });
        else {
          const findings = designLint(loaded.app, loaded.pages, schema, loaded.commands?.registry);
          const where = (at: string): string | undefined => {
            const m = /^(page|view|resource) "([^"]+)"/.exec(at);
            return m
              ? `${{ page: 'pages', view: 'views', resource: 'resources' }[m[1] as 'page']}.${m[2]}`
              : at === 'the shell'
                ? 'ui.shell'
                : undefined;
          };
          const warned = findings.map((finding) => {
            const file = finding.page ? loaded!.sources[finding.page] : undefined;
            const path = where(finding.at);
            const [said, fix] = finding.text.split(' → ');
            return problem(
              'design',
              finding.code,
              said,
              { file: shown(file ?? loaded!.path), ...(path ? { path } : {}), ...(fix ? { fix } : {}) },
              'warning',
            );
          });
          steps.push({
            name: 'design',
            status: failOnDesignWarning && findings.length ? 'failed' : 'passed',
            detail: findings.length ? `${findings.length} warning${findings.length === 1 ? '' : 's'}` : 'nothing to say',
            problems: warned,
            /* A page's findings name the file that defines it; the words
               alone would send the locator to whichever line shares most of them. */
            lines: findings.map((finding) => {
              // The manifest is every imported module's "source"; only a pages/ file is a place.
              const file = finding.page ? loaded!.sources[finding.page] : undefined;
              if (file === loaded!.path) return `warning: ${sayDesignFinding(finding)}`;
              return `${file ? `${shown(file)}  ` : ''}warning: ${sayDesignFinding(finding)}`;
            }),
          });
        }
      }
    }

    if (deploy) {
      if (!loaded)
        steps.push({ name: 'deploy', status: 'skipped', detail: 'the App did not load, so there is nothing to judge', lines: [] });
      else {
        const pools = postgresPoolFlags(opts);
        const deployInput = {
          app: loaded.app,
          connections: registry.configs(),
          activeId: registry.active ?? undefined,
          cache: registry.serviceConfigs().some((service) => service.kind === 'cache'),
          ...(replicas !== undefined ? { replicas } : {}),
          ...(workers > 1 ? { workers } : {}),
          ...(connectionLimit !== undefined ? { connectionLimit } : {}),
          ...(cpus !== undefined ? { cpus } : {}),
          served: await servedFactsOf(loaded.app, loaded.commands?.registry, opts.jobs),
          ...(typeof pools === 'string' ? {} : { pools: { readers: pools.readers, writers: pools.writers } }),
          env: process.env,
        };
        const budget = connectionBudgets(deployInput);
        const migrationsRead = await migrationsToJudge(registry, config, opts, appDir, loaded.app, {
          dir: migrations,
          table: historyTable,
          scratch: copy !== undefined,
        });
        const unsafe = migrationsRead.files.flatMap((file) => migrationFindings(file.script, file.sql, { strict: strictMigrations }));
        const findings = [...deployFindings(deployInput), ...budget.findings, ...unsafe.map(asDeployFinding)];
        const errors = findings.filter((finding) => finding.severity === 'error');
        steps.push({
          name: 'deploy',
          status: errors.length ? 'failed' : 'passed',
          detail: errors.length
            ? `${errors.length} thing${errors.length === 1 ? '' : 's'} that would not survive a replaced container`
            : 'every store is a network database and the secrets are set',
          lines: [
            ...budget.rows.map((row) => `connections ${sayBudget(row)}`),
            ...(migrationsRead.said ? [`migrations ${migrationsRead.said}`] : []),
            ...findings.map(
              (finding) =>
                `${finding.severity === 'warning' ? 'warning: ' : finding.severity === 'info' ? 'note: ' : ''}${finding.message} Fix: ${finding.fix}`,
            ),
          ],
          problems: findings.map((finding) =>
            problem('deploy', finding.code, finding.message, { fix: finding.fix, file: shown(loaded!.path) }, finding.severity),
          ),
        });
      }
    }

    const width = Math.max(...steps.map((step) => step.name.length));
    /* Errors first, warnings after them: a failing App printed its two real problems among ~60 warnings, most of
       them the same sentence about a rule the platform infers anyway. A step's errors stay under its verdict; the
       warnings are a summary line a kind unless --warnings asks for them, and then follow the errors. */
    const warned = new Map<string, number>();
    let iconsNamed = false;
    for (const step of steps) {
      write(`  ${step.name.padEnd(width)}  ${step.status.padEnd(7)} ${step.detail}`);
      const { errors, warnings } = splitWarnings(step.lines);
      for (const line of errors) {
        if (ICON_LIST_TAIL.test(line)) iconsNamed = true;
        write(`  ${' '.repeat(width)}  ${' '.repeat(7)} ${line.replace(ICON_LIST_TAIL, '')}`);
      }
      for (const line of warnings) {
        if (ICON_LIST_TAIL.test(line)) iconsNamed = true;
        if (showWarnings) write(`  ${' '.repeat(width)}  ${' '.repeat(7)} ${line.replace(ICON_LIST_TAIL, '')}`);
        else warned.set(warningKind(line), (warned.get(warningKind(line)) ?? 0) + 1);
      }
    }
    if (iconsNamed) write(`  ${iconListLine()}`);
    if (warned.size) write(`  ${warningSummary(warned)}`);
    /* An indexes step that could not run is one note, not a step: a step would change every SQLite App's count of them. */
    if (ran?.note) write(`  indexes: ${ran.note}`);
    if (queried?.note) write(`  queries: ${queried.note}`);
    /* The Preview features the App uses: one line, not a step's, since it fails nothing (the finding is info). */
    const previewed = steps.flatMap((step) => step.problems ?? []).find((found) => found.code === PREVIEW_FEATURE);
    if (previewed) write(`  preview: ${previewed.message}`);
    const auditing = steps.flatMap((step) => step.problems ?? []).find((found) => found.code === READ_AUDIT);
    if (auditing) write(`  read audit: ${auditing.message}`);
    const clicked = steps.flatMap((step) => step.problems ?? []).find((found) => found.code === ONE_CLICK);
    if (clicked) write(`  one click: ${clicked.message}`);
    /* What the App declares that this run did not load (a jobs module, a policy beside it): said, so a pass is never
       read as a pass of the parts nobody loaded. */
    const notLoaded = loaded ? notLoadedFinding(loaded, opts, appDir) : undefined;
    if (notLoaded) write(`  not loaded: ${notLoaded.message}`);
    /* A step that failed says the exit code; stores that are only pending say theirs when nothing failed. */
    const failed = steps.find((step) => step.status === 'failed') ?? steps.find((step) => step.status === 'pending');
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const code = !failed
      ? CHECK_EXIT.passed
      : failed.name === 'stores'
        ? CHECK_EXIT.stores
        : failed.name === 'pending'
          ? CHECK_EXIT.pending
          : failed.name === 'schema types'
            ? CHECK_EXIT.types
            : failed.name === 'typecheck'
              ? CHECK_EXIT.typecheck
              : failed.name === 'components'
                ? CHECK_EXIT.components
                : failed.name === 'deploy'
                  ? CHECK_EXIT.deploy
                  : CHECK_EXIT.validation;
    const passed = steps.filter((step) => step.status === 'passed').length;
    write(
      failed
        ? `${steps
            .filter((step) => step.status === 'failed')
            .map((step) => step.name)
            .join(' and ')}${steps.some((step) => step.status === 'failed') ? ' failed' : ''}${
            steps.some((step) => step.status === 'pending')
              ? `${steps.some((step) => step.status === 'failed') ? ', and ' : ''}stores pending`
              : ''
          } (${passed} of ${steps.length} passed) in ${seconds}s. Exit ${code}.`
        : `Checked in ${seconds}s: ${passed} of ${steps.length} steps passed${passed < steps.length ? ', the rest skipped as said' : ''}.`,
    );
    /* A failed step that found nothing it could place still fails with one problem: its verdict. */
    const problems = [
      ...steps.flatMap((step) =>
        step.problems?.length || step.status !== 'failed' || step.name === 'themes'
          ? (step.problems ?? [])
          : [
              problem(
                step.name,
                step.name === 'validation' ? 'invalid-app' : step.name === 'typecheck' ? 'typecheck' : step.name.replace(' ', '-'),
                step.detail,
              ),
            ],
      ),
      ...(notLoaded ? [notLoaded] : []),
    ];
    emit?.({
      version: 1,
      app: named ? { id: named.app.id, name: named.app.name } : null,
      dir: shown(appDir),
      ok: !failed,
      exit: code,
      seconds: Number(seconds),
      steps: steps.map((step) => ({
        step: step.name,
        status: step.status,
        detail: step.detail,
        ...(step.name === 'deploy' ? { lines: step.lines } : {}),
      })),
      problems,
      ...(routeTableSaid ? { routes: routeTableSaid } : {}),
      context: contextJson(context, conventions),
    });
    return code;
  } finally {
    console.log = log;
    await registry.closeAll();
    await copy?.cleanup();
  }
}
