/**
 * Report formatting, warning grouping, brief output, and auxiliary check step
 * helpers extracted from `check.ts`.
 */
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { Options } from '@mistriwork/engine/server/cli/args.js';
import type { contextJson } from '@mistriwork/engine/server/config/profile.js';
import { APP_ICONS } from '@mistriwork/engine/shared/appIcons.js';
import type { LoadedApp } from '../app/apps.js';
import { BUILD_MANIFEST } from '../app/appBuild.js';
import { getCommandEvents } from '../commands/businessCommands.js';
import { documentedFix } from './checkCodes.js';
import { problem, shown, type Status, type Step } from './checkSteps.js';
import { validationCode, type CheckProblem, type CheckStep } from './checkProblems.js';

/** What an unknown-icon refusal ends with: the whole list, which a run says once rather than after each of them. */
export const ICON_LIST_TAIL = / The icons: [a-z0-9, -]+\.$/;
export const iconListLine = () => `The icons: ${APP_ICONS.join(', ')}. (mistri docs icons lists them too.)`;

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
export const CHECK_EXIT = {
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

export const CHECK_USAGE =
  'mistri check [--app <dir>] [--app-entry <file>] [<db> | --db <target> | --config <path>] [--commands <file>] [--jobs <file>] [--policy <file>] [--bump <command>] [--routes [--mount <app>=<path>] [--base-path <path>]] [--design] [--fix] [--fail-on-design-warning] [--defaults] [--no-index-check] [--no-query-check] [--warnings] [--max-warnings <n>] [--pending [--pending-on <url>] [--migrations <dir>] [--history-table <name>]] [--schema-file [<schema.sql>] [--dev-url <url>]] [--deploy [--target <cloudflare|cloudrun|ecs>] [--replicas <n>] [--workers <n|auto>] [--connection-limit <n>] [--cpus <n>] [--strict-migrations]] [--watch] [--json | --brief | --sarif]';

/** The one JSON document `--json` prints (schema/check.schema.json). */
export interface CheckReport {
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

/** What the App's directory holds that no file lists: record pages, free-form pages, surfaces, routes, and catalogs. */
export function foundByFile(loaded: LoadedApp, appDir: string): string[] {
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
  const layouts = (loaded.pageFiles ?? [])
    .map((file) => [file, /^pages\/(?:(.+)\/)?_layout\.[jt]sx$/.exec(file)] as const)
    .filter((entry): entry is readonly [string, RegExpExecArray] => entry[1] !== null)
    .map(([file, match]) => [file, match[1] ? `layout "${match[1]}"` : 'root layout'] as const);
  const surfaces = (loaded.pageFiles ?? [])
    .map((file) => [file, /^surfaces\/(.+)\.surface\.[jt]s$/.exec(file)?.[1]] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== undefined)
    .map(([file, key]) => [file, `surface "${key}"`] as const);
  const routes = (loaded.routes ?? []).map(
    (entry) =>
      [
        entry.file,
        entry.route.kind === 'webhook'
          ? `webhook "${entry.pattern}" (POST)`
          : `route "${entry.pattern}" (${entry.route.methods.join(', ')})`,
      ] as const,
  );
  const middleware = loaded.middleware ? [[relative(appDir, loaded.middleware.file), 'request middleware'] as const] : [];
  const catalogs = (loaded.messageFiles ?? []).map((file) => [file, `catalog "${basename(file).replace(/\.[^.]+$/, '')}"`] as const);
  const found = [...records, ...free, ...layouts, ...surfaces, ...routes, ...middleware, ...catalogs].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const width = Math.max(0, ...found.map(([file]) => file.length));
  return found.map(([file, what]) => `${file.padEnd(width)}  ${what}`);
}

/** The source a build was likely made from, where `mistri build` put it by default. */
export function builtFrom(buildDir: string): string | undefined {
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
export const MODES: Array<[keyof Options, string]> = [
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
  ['help', '--help'],
  ['version', '--version'],
];

/** A scratch database the steps read in the database's place: `--pending`'s copy, or `--schema-file`'s (schemaFile.ts). */
export interface ScratchCopy {
  readonly args: string[];
  readonly status: 'passed' | 'failed';
  readonly detail: string;
  readonly lines: string[];
  readonly name?: CheckStep;
  cleanup(): Promise<void>;
}

/** The backstop step: judges a tenant App's row-security backstop against `mistri migrate backstop`. */
export async function backstopStep(registry: Registry, loaded: LoadedApp, opts: Options, appDir: string): Promise<Step | undefined> {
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

/* An App without one of these is served as it was before the store existed. */
const UNREQUIRED: ReadonlySet<string> = new Set(['live-change', 'preferences', 'insert-receipts']);

/** The stores step: reports stores the App uses that its database lacks yet. */
export async function storesPendingStep(registry: Registry, loaded: LoadedApp, opts: Options, appDir: string): Promise<Step | undefined> {
  if (loaded.build) return undefined;
  const { appStoresPlan, migrateUpCommand, plannedStoreWords } = await import('../stores/storesCli.js');
  const plan = await appStoresPlan({
    registry,
    loaded,
    ...(opts.jobs !== undefined ? { jobs: opts.jobs } : {}),
    ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
  });
  const missing = plan.stores.filter((store) => store.state !== 'present' && !UNREQUIRED.has(store.id));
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

export const PREVIEW_FEATURE = 'preview-feature';
export const AUTOMATION = 'automation';
const NOT_LOADED = 'not-loaded';
export const READ_AUDIT = 'read-audit';
export const ONE_CLICK = 'one-click';
export const SCHEMA_EPOCH = 'schema-epoch-missing';
export const NO_DATABASE = /^(?:mistri check: )?no database to check the App against/;
export const VERDICT = /^[^:]+: (?:ok|\d+ problems?)$/;
export const NARRATION =
  /^mistri: (app ".*" from |\d+ connection\(s\)|.+ \((sqlite|postgres|http)\) — |"[^"]*": Undo history is kept in memory for this run)/;

/** Info finding listing declared App companions (jobs, policy) not loaded in this check run. */
export function notLoadedFinding(loaded: LoadedApp, opts: Options, appDir: string): CheckProblem | undefined {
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
  const configName = context.config ? at(context.config.path) : 'mistri.json';
  const parts = [context.config ? configName : 'no config file'];
  if (context.app) parts.push(`app ${at(context.app.path)} (${context.app.from === 'profile' ? configName : context.app.from})`);
  for (const [key, entry] of Object.entries(context.entries))
    if (entry)
      parts.push(
        `${key} ${at(entry.path)} (${entry.from === 'profile' ? configName : entry.from}${entry.over ? `, over ${at(entry.over)}` : ''})`,
      );
  return `context: ${parts.join(' · ')}`;
}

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
 * last line points at `--warnings`. Errors are never grouped.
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
  let singles = 0;
  for (const [key, group] of groups) {
    if (group.length === 1) {
      singles++;
      lines.push(said(group[0]!, ' (warning)'));
      continue;
    }
    collapsed += group.length;
    kinds++;
    const table = key.split('\u0000')[1];
    lines.push(said(group[0]!, ` (warning ×${group.length}${table ? ` on ${table}` : ''}, first shown)`));
  }
  if (collapsed) {
    const groupWord = kinds === 1 ? 'group' : 'groups';
    if (singles > 0) {
      lines.push(
        `${collapsed + singles} warnings (${collapsed} in ${kinds} ${groupWord}, one example each, plus ${singles} shown individually); --warnings lists every one`,
      );
    } else {
      lines.push(`${collapsed} warnings in ${kinds} ${groupWord}, one example each; --warnings lists every one`);
    }
  }
  if (report.problems.some((found) => found.severity !== 'info' && ICON_LIST_TAIL.test(found.message.replace(/\s*\n\s*/g, ' '))))
    lines.push(iconListLine());
  const preview = report.problems.find((found) => found.code === PREVIEW_FEATURE);
  const unread = report.problems.find((found) => found.code === NOT_LOADED);
  const context = report.context && profiledJson(report.context) ? [contextLine(report.context)] : [];
  return [
    ...context,
    ...(lines.length ? lines : ['ok']),
    ...[preview, unread].flatMap((found) => (found ? [`${found.code} (info)${place(found)} ${found.message}`] : [])),
  ];
}
