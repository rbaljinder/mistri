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
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Registry, redact } from '@mistriwork/engine/server/connections.js';
import { deploymentAuthOf, presentationOf } from '../cli/apps.js';
import { appThemeProblems, besideCommands, loadApp, loadAppCommands, saidByMessage, type LoadedApp } from '../app/apps.js';
import { BUILD_MANIFEST } from '../app/appBuild.js';
import { authorityLockProblem } from '../app/authorityLock.js';
import { staleSkillWarning } from '../cli/agentInit.js';
import { httpSpecFindings } from './checkHttpSpec.js';
import { shardingFindings } from './checkSharding.js';
import { devScriptWarning } from './checkDevScript.js';
import { placementIn } from '../../shared/appUi.js';
import { fontBudgetProblem, fontSummary } from '../app/appFonts.js';
import { writtenAt, type FixedThemeProblem } from '../../shared/themeFix.js';
import { themePlace, themeSummary, writeThemeFix } from './themeSource.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { isTenantApp } from '../../shared/appModel.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { AppProblems, homeSourceOf, withRollups, type AppDef } from '../../shared/app.js';
import { parseArgs } from '@mistriwork/engine/server/cli/args.js';
import { readStartupConfig } from '@mistriwork/engine/server/cli/config.js';
import { moduleTypeProblem } from '../cli/projectSetup.js';
import { checkApp } from './build.js';
import { readAuditUnrecordable } from './checkReadAudit.js';
import { commandUnreadable, moneyUnitWarnings, publicCommandRemovals, rowPolicyFileInputProblems } from './checkCommands.js';
import { publicLinkCallProblems } from '../links/publicLink.js';
import { fixCommandLabels, fixRepeatedQueries, fixRestated } from './checkFix.js';
import { commandRestatedWarnings } from '../commands/commandRestated.js';
import { indexStep, problem, queryStep, shown, type Step } from './checkSteps.js';
import { SCHEMA_EPOCH_FIX, schemaEpochAdvice } from '../stores/schemaEpochAdvice.js';
import { previewFieldsUsed, previewKeysUsed } from '../../shared/preview.js';
import { whereTemplateWarnings } from '../app/appMachineChecks.js';
import { appPreviewImports, jobLeaseIntegrationWarnings, postgresSearchSchemaWarnings } from './checkExtras.js';
import { startupReport } from '@mistriwork/engine/shared/refusal.js';
import { appCommandOccurrences } from '../../shared/appCommandOccurrences.js';
import { hint, parseTsc, readableTypeErrors, shorten, typecheckApp } from './typecheck.js';
import {
  near,
  pathAt,
  pathOfMessage,
  placeOf,
  sourceLocator,
  validationCode,
  type CheckProblem,
  type CheckSeverity,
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
import { COMMAND_TYPES, TYPES, hiddenColumns, olderGeneratedTypes, partialApps, schemaColumns, schemaTypes } from './checkSchemaTypes.js';
export { schemaTypes } from './checkSchemaTypes.js';
import {
  AUTOMATION,
  CHECK_EXIT,
  CHECK_USAGE,
  ICON_LIST_TAIL,
  NARRATION,
  NO_DATABASE,
  ONE_CLICK,
  PREVIEW_FEATURE,
  READ_AUDIT,
  SCHEMA_EPOCH,
  VERDICT,
  backstopStep,
  briefLines,
  builtFrom,
  foundByFile,
  iconListLine,
  notLoadedFinding,
  splitWarnings,
  storesPendingStep,
  warningKind,
  warningSummary,
  type CheckReport,
  type ScratchCopy,
} from './checkReport.js';
import { checkSarif } from './checkSarif.js';
export { briefLines, splitWarnings, warningKind, warningSummary } from './checkReport.js';
import { parseCheckArgs, runCheckWatch } from './checkArgs.js';
import { runAuditAndBaselineSteps, runCatalogInspectionSteps, runComponentsCheckStep, runDeployCheckStep } from './checkAnalysisSteps.js';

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
  watchSignal?: AbortSignal,
): Promise<number> {
  const help = argv.includes('--help') || argv.includes('-h');
  const sarif = argv.includes('--sarif');
  if (sarif && !help && ['--watch', '--json', '--brief'].some((flag) => argv.includes(flag))) {
    console.error('mistri check: --sarif produces a single report and cannot be combined with --watch, --json or --brief.');
    return CHECK_EXIT.couldNotCheck;
  }
  if (argv.includes('--watch') && !help) {
    return runCheckWatch(argv, write, (passArgv) => runCheck(passArgv, write, tap), watchSignal);
  }
  if (
    !help &&
    argv.includes('--migrations') &&
    !argv.includes('--pending') &&
    !argv.includes('--deploy') &&
    !argv.includes('--history-table')
  ) {
    const { inferMigrationDialect, lintMigrationsDirectory } = await import('../cli/migrationLint.js');
    const idx = argv.indexOf('--migrations');
    const next = argv[idx + 1];
    const dir = next && !next.startsWith('-') ? resolve(next) : resolve('db/migrations');
    const dIdx = argv.indexOf('--dialect');
    const rawDialect = dIdx >= 0 ? argv[dIdx + 1] : undefined;
    const dialect =
      rawDialect === 'sqlite' || rawDialect === 'postgres' || rawDialect === 'mysql' || rawDialect === 'mssql'
        ? rawDialect
        : (inferMigrationDialect(dir) ?? inferMigrationDialect(process.cwd()) ?? 'postgres');
    const ignoreIdx = argv.indexOf('--ignore-file');
    const rawIgnore = ignoreIdx >= 0 ? argv[ignoreIdx + 1] : undefined;
    const ignoreFile = rawIgnore && !rawIgnore.startsWith('-') ? resolve(rawIgnore) : undefined;
    const report = lintMigrationsDirectory(dir, { dialect, ...(ignoreFile ? { ignoreFile } : {}) });
    if (argv.includes('--json')) {
      write(JSON.stringify(report, null, 2));
    } else if (report.findings.length === 0) {
      write(
        `Migration lint passed (${report.filesChecked} file${report.filesChecked === 1 ? '' : 's'} checked, ${report.dialect}, 0 findings).`,
      );
    } else {
      for (const f of report.findings) {
        write(`${f.file}:${f.line} [${f.severity.toUpperCase()}] ${f.rule}: ${f.message}`);
      }
      write(
        `Migration lint (${report.dialect}): ${report.errors} error(s), ${report.warnings} warning(s) across ${report.filesChecked} file(s).`,
      );
    }
    return report.ok ? CHECK_EXIT.passed : CHECK_EXIT.validation;
  }

  const brief = argv.includes('--brief');
  const args = argv.filter((arg) => arg !== '--json' && arg !== '--brief' && arg !== '--sarif');
  if (!(argv.includes('--json') || brief || sarif) || help) return runSteps(args, write);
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
      args,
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
  if (sarif) write(JSON.stringify(checkSarif(report), null, 2));
  else if (brief && !argv.includes('--json')) for (const line of briefLines(report, { all: argv.includes('--warnings') })) write(line);
  else write(JSON.stringify(printed, null, 2));
  return code;
}

async function runSteps(argv: string[], write: (line: string) => void, emit?: (report: CheckReport) => void): Promise<number> {
  const started = performance.now();
  const parsedArgs = parseCheckArgs(argv, write);
  if ('exit' in parsedArgs) return parsedArgs.exit;
  const {
    app,
    routes,
    design,
    fix,
    defaults,
    failOnDesignWarning,
    showWarnings,
    maxWarnings,
    baselineFile,
    updateBaseline,
    securityCheck,
    explicitIndexes,
    indexCheck,
    queryCheck,
    pending,
    pendingOn,
    schemaFile,
    devUrl,
    deploy,
    deployTarget,
    replicas,
    connectionLimit,
    cpus,
    migrations,
    strictMigrations,
    historyTable,
    workers,
  } = parsedArgs.parsed;
  let rest = parsedArgs.parsed.rest;
  let opts = parsedArgs.parsed.opts;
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
    let config: Awaited<ReturnType<typeof readStartupConfig>>;
    try {
      config = await readStartupConfig(opts, registry, CONFIG_SECTIONS, { throwOnError: true });
      if (config.search) {
        const { plugConfiguredSearch } = await import('../app/searchConfig.js');
        await plugConfiguredSearch(registry, config.search);
      }
    } catch (error) {
      console.error(`Config error: ${startupReport(error)}`);
      return CHECK_EXIT.couldNotCheck;
    }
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
    /* Its custom routes and scoped middleware (`routes/*.route.ts`, `middleware.ts`). */
    entries.push(...(loaded?.routes ?? []).map((entry) => join(appDir, entry.file)));
    if (loaded?.middleware) entries.push(resolve(loaded.middleware.file));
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
    const previewSchema = loaded ? (await catalogOf(loaded)).schema : undefined;
    const previewImports = loaded ? await appPreviewImports(loaded, appDir, [opts.commands, opts.jobs, opts.policy]) : [];
    const preview = loaded
      ? [...new Set([...previewKeysUsed(loaded.app, previewSchema), ...previewFieldsUsed(loaded.commands?.registry), ...previewImports])]
      : [];
    const previewFinding = preview.length
      ? problem(
          'validation',
          PREVIEW_FEATURE,
          `This App uses Preview features (${preview.join(', ')}). They work as documented and may change in any 1.x release.`,
          { file: shown(loaded!.path) },
          'info',
        )
      : undefined;
    /* A cost the database can be spared, never a fault of the App's: information. A scratch copy is not the database. */
    const epochAdvice = loaded && !copy ? await schemaEpochAdvice(registry, loaded, opts.commands !== undefined) : undefined;
    const epochFinding = epochAdvice ? problem('validation', SCHEMA_EPOCH, epochAdvice, { fix: SCHEMA_EPOCH_FIX }, 'info') : undefined;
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
    const auditRetentionWarning =
      audited.length && loaded!.app.retention?.reads === undefined
        ? problem(
            'validation',
            'read-audit-retention-unset',
            `Resources (${audited.join(', ')}) enable audit.reads, but retention.reads is not set; read-audit rows will grow without pruning.`,
            {
              file: shown(loaded!.path),
              path: 'retention.reads',
              fix: "Set retention.reads to a duration string (for example, retention: { reads: '90 days' } or '6 years') in app.ts.",
            },
            'warning',
          )
        : undefined;
    let policyAdminWarning: CheckProblem | undefined;
    if (loaded && isTenantApp(loaded.app) && opts.policy) {
      const { loadAppTenantPolicy } = await import('../policy/appTenantPolicy.js');
      const policy = await loadAppTenantPolicy(opts.policy).catch(() => undefined);
      if (policy && !policy.administration) {
        policyAdminWarning = problem(
          'validation',
          'policy-no-administration',
          'This policy has no administration part, which opening a tenant (mistri tenant init) needs.',
          {
            file: shown(opts.policy),
            path: 'administration',
            fix: 'Add an administration section to the tenant policy and run mistri migrate stores up.',
          },
          'warning',
        );
      }
    }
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
    const dedupePageNavProblems = (items: CheckProblem[]): CheckProblem[] => {
      const seen = new Set<string>();
      return items.filter((item) => {
        if (item.code !== 'page-nav') return true;
        if (seen.has(item.message)) return false;
        seen.add(item.message);
        return true;
      });
    };
    const dedupePageNavLines = (items: string[]): string[] => {
      const seen = new Set<string>();
      return items.filter((line) => {
        if (!line.includes('[page-nav]')) return true;
        const key = line.replace(/^\S+ {2}/, '').replace(/^warning: /, '');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const failure = refused
      ? dedupePageNavProblems(
          [...verdict.filter((_, i) => (head >= 0 ? i !== head : true)), ...stderr].flatMap((line) => found(line, true) ?? []),
        )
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
    const firstFailureError = failure.find((entry) => entry.severity === 'error' && entry.code !== 'theme-range')?.message;
    const failedDetail = head >= 0 ? verdict[head] : (firstFailureError ?? stderr[0] ?? verdict[0] ?? 'the App did not load');
    steps.push(
      tenantWaits
        ? {
            /* The authority lock is judged after enrollment, so it is judged here. */
            name: 'validation',
            status: lockFinding ? 'failed' : 'passed',
            detail: lockFinding
              ? lockFinding.message
              : 'judged up to its stores, which are attested as its tenants are enrolled and are not made yet',
            lines: [
              ...(lockFinding ? [lockFinding.message] : []),
              ...(auditRetentionWarning ? [`warning: ${auditRetentionWarning.message}`] : []),
              ...(policyAdminWarning ? [`warning: ${policyAdminWarning.message}`] : []),
            ],
            problems: [
              ...(lockFinding ? [lockFinding] : []),
              ...(previewFinding ? [previewFinding] : []),
              ...(auditFinding ? [auditFinding] : []),
              ...(auditRetentionWarning ? [auditRetentionWarning] : []),
              ...(policyAdminWarning ? [policyAdminWarning] : []),
              ...(oneClickFinding ? [oneClickFinding] : []),
              ...(epochFinding ? [epochFinding] : []),
            ],
          }
        : checked.code === 0
          ? {
              name: 'validation',
              status: 'passed',
              detail: verdict[said] ?? 'ok',
              lines: dedupePageNavLines([
                ...verdict.filter((_, i) => i !== said),
                ...notes,
                ...(auditRetentionWarning ? [`warning: ${auditRetentionWarning.message}`] : []),
                ...(policyAdminWarning ? [`warning: ${policyAdminWarning.message}`] : []),
              ]),
              problems: [
                ...dedupePageNavProblems([...verdict.filter((_, i) => i !== said), ...stderr].flatMap((line) => found(line, false) ?? [])),
                ...(previewFinding ? [previewFinding] : []),
                ...(auditFinding ? [auditFinding] : []),
                ...(auditRetentionWarning ? [auditRetentionWarning] : []),
                ...(policyAdminWarning ? [policyAdminWarning] : []),
                ...(oneClickFinding ? [oneClickFinding] : []),
                ...(epochFinding ? [epochFinding] : []),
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
                detail: failedDetail,
                lines: dedupePageNavLines([
                  ...verdict.filter((_, i) => (head >= 0 ? i !== head : verdict[i] !== failedDetail)).map(located),
                  ...notes.filter((line) => !ranged.some((found) => line.includes(found.message))),
                  ...(lockFinding ? [lockFinding.message] : []),
                  ...(auditRetentionWarning ? [`warning: ${auditRetentionWarning.message}`] : []),
                  ...(policyAdminWarning ? [`warning: ${policyAdminWarning.message}`] : []),
                ]),
                problems: [
                  ...failure.filter((found) => found.code !== 'theme-range'),
                  ...(lockFinding ? [lockFinding] : []),
                  ...(auditRetentionWarning ? [auditRetentionWarning] : []),
                  ...(policyAdminWarning ? [policyAdminWarning] : []),
                ],
              },
    );

    const markFailed = (step: Step, firstError: string) => {
      if (step.status !== 'failed') {
        step.status = 'failed';
        if (step.detail === 'ok' || VERDICT.test(step.detail)) step.detail = firstError;
      }
    };

    /* The agent skill a project copied in (`mistri agent init`) stamped by an older mistri: a warning so a package bump
       never breaks `mistri check` or `mistri migrate up`, while still pointing to the one-command update. */
    const staleSkill = staleSkillWarning(appDir);
    if (staleSkill) {
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged) {
        judged.lines = [...judged.lines, `warning: ${staleSkill}`];
        judged.problems = [
          ...(judged.problems ?? []),
          problem('validation', 'skill-stale', staleSkill, { fix: 'mistri agent init' }, 'warning'),
        ];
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

    /* A jobs module whose store.leaseMs yields an attempt timeout below the built-in integration call timeout. */
    const leaseWarnings = await jobLeaseIntegrationWarnings(opts.jobs);
    if (leaseWarnings.length) {
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged) {
        judged.lines = [...judged.lines, ...leaseWarnings.map((said) => `warning: ${said}`)];
        judged.problems = [
          ...(judged.problems ?? []),
          ...leaseWarnings.map((said) =>
            problem(
              'validation',
              'job-lease-below-integration-budget',
              said,
              opts.jobs ? { file: shown(opts.jobs) } : undefined,
              'warning',
            ),
          ),
        ];
      }
    }

    /* A Tenant App calling postgresSearch() without schema: 'mistri_search' risks sharing public with business tables. */
    const pgSearchWarnings = await postgresSearchSchemaWarnings(loaded, appDir);
    if (pgSearchWarnings.length) {
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged) {
        judged.lines = [...judged.lines, ...pgSearchWarnings.map(({ message }) => `warning: ${message}`)];
        judged.problems = [
          ...(judged.problems ?? []),
          ...pgSearchWarnings.map(({ file, message }) =>
            problem(
              'validation',
              'postgres-search-shared-schema',
              message,
              { file: shown(file), fix: "schema: 'mistri_search'" },
              'warning',
            ),
          ),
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
        markFailed(judged, unreadable[0]);
      }
      const moneyUnits = schema ? moneyUnitWarnings(loaded.app, loaded.commands.registry, schema) : [];
      if (judged && moneyUnits.length) {
        const found = moneyUnits.map((said) => problem('validation', 'money-unit-mismatch', said, undefined, 'warning'));
        judged.lines = [...judged.lines, ...moneyUnits.map((said) => `warning: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...found];
      }
      const whereBad = schema ? whereTemplateWarnings(loaded.app, schema, loaded.commands.registry) : [];
      if (judged && whereBad.length) {
        const found = whereBad.map((said) => problem('validation', 'command-where-invalid', said, undefined, 'warning'));
        judged.lines = [...judged.lines, ...whereBad.map((said) => `warning: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...found];
      }
    }

    /* A public command whose handler removes a row is refused on every run (businessCommandExecution.ts,
       tenantIntake.ts, tenantCommandTransaction.ts): said here, by command, when the handler's own text shows the removal. */
    if (loaded?.commands?.registry) {
      const removing = publicCommandRemovals(loaded.commands.registry, loaded.app);
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged && removing.length) {
        judged.lines = [...judged.lines, ...removing.map((said) => `error: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...removing.map((said) => problem('validation', 'public-command-remove', said))];
        markFailed(judged, removing[0]);
      }
    }

    if (loaded?.commands?.registry) {
      const badFiles = rowPolicyFileInputProblems(loaded.app, loaded.commands.registry);
      const judged = steps.findLast((step) => step.name === 'validation');
      if (judged && badFiles.length) {
        judged.lines = [...judged.lines, ...badFiles.map((said) => `error: ${said}`)];
        judged.problems = [...(judged.problems ?? []), ...badFiles.map((said) => problem('validation', 'row-policy-command-files', said))];
        markFailed(judged, badFiles[0]);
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
        markFailed(judged, unlinkable[0]);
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
        markFailed(judged, unrecordable[0]);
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
        const firstSpecError = specFindings.find((found) => found.severity === 'error');
        if (firstSpecError) markFailed(judged, firstSpecError.message);
      }
    }

    /* Horizontal sharding diagnostics: cross-shard foreign keys, sharded/global placement mismatches, and unique indexes omitting the shard key. */
    if (loaded) {
      const hasSharding =
        Object.values(loaded.app.sources ?? {}).some((source) => Boolean(source.sharding)) ||
        Object.values(loaded.app.resources ?? {}).some((resource) => Boolean(resource.placement));
      if (hasSharding) {
        const schema = previewSchema ?? (await catalogOf(loaded)).schema;
        const sharding = schema ? shardingFindings(loaded.app, schema) : [];
        const judged = steps.findLast((step) => step.name === 'validation');
        if (judged && sharding.length) {
          judged.lines = [...judged.lines, ...sharding.map((found) => `${found.severity}: ${found.message}`)];
          judged.problems = [
            ...(judged.problems ?? []),
            ...sharding.map((found) =>
              problem(
                'validation',
                found.code,
                found.message,
                { file: shown(loaded!.path), path: found.path, fix: found.fix },
                found.severity,
              ),
            ),
          ];
          const firstShardingError = sharding.find((found) => found.severity === 'error');
          if (firstShardingError) markFailed(judged, firstShardingError.message);
        }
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
    if (loaded?.components) steps.push(await runComponentsCheckStep(loaded, appDir, catalogOf));

    /* The addresses and the design lint, on request: both read the App over
       the catalog it is served with, rollups and soft keys included. */
    if ((routes || design || defaults) && loaded) {
      const inspected = await runCatalogInspectionSteps({
        loaded,
        routes,
        design,
        defaults,
        failOnDesignWarning,
        opts,
        config,
        catalogOf,
      });
      steps.push(...inspected.steps);
      if (inspected.routeTableSaid) routeTableSaid = inspected.routeTableSaid;
    }

    if (deploy) {
      steps.push(
        await runDeployCheckStep({
          loaded,
          registry,
          config,
          opts,
          appDir,
          deployTarget,
          replicas,
          workers,
          connectionLimit,
          cpus,
          migrations,
          historyTable,
          strictMigrations,
          copy,
        }),
      );
    }

    const auditedSteps = await runAuditAndBaselineSteps({
      appDir,
      loaded,
      registry,
      steps,
      securityCheck,
      explicitIndexes,
      baselineFile,
      updateBaseline,
    });
    if ('exit' in auditedSteps) return auditedSteps.exit;
    steps.push(...auditedSteps.steps);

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
    const epochless = steps.flatMap((step) => step.problems ?? []).find((found) => found.code === SCHEMA_EPOCH);
    if (epochless) write(`  schema epoch: ${epochless.message} ${epochless.fix}.`);
    /* What the App declares that this run did not load (a jobs module, a policy beside it): said, so a pass is never
       read as a pass of the parts nobody loaded. */
    const notLoaded = loaded ? notLoadedFinding(loaded, opts, appDir) : undefined;
    if (notLoaded) write(`  not loaded: ${notLoaded.message}`);
    /* A step that failed says the exit code; stores that are only pending say theirs when nothing failed. */
    const failed = steps.find((step) => step.status === 'failed') ?? steps.find((step) => step.status === 'pending');
    const warningCount = steps.flatMap((step) => step.problems ?? []).filter((entry) => entry.severity === 'warning').length;
    const tooManyWarnings = maxWarnings !== undefined && warningCount > maxWarnings;
    const maxWarningsFinding = tooManyWarnings
      ? problem(
          'validation',
          'max-warnings',
          `Check reported ${warningCount} warning${warningCount === 1 ? '' : 's'}, exceeding --max-warnings ${maxWarnings}.`,
          { fix: 'Resolve warnings or raise --max-warnings.' },
          'error',
        )
      : undefined;
    if (maxWarningsFinding) write(`  max-warnings: ${maxWarningsFinding.message}`);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const code = failed
      ? failed.name === 'stores'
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
                  : CHECK_EXIT.validation
      : tooManyWarnings
        ? CHECK_EXIT.validation
        : CHECK_EXIT.passed;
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
        : tooManyWarnings
          ? `max-warnings failed (${warningCount} > ${maxWarnings}) in ${seconds}s. Exit ${code}.`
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
      ...(maxWarningsFinding ? [maxWarningsFinding] : []),
      ...(notLoaded ? [notLoaded] : []),
    ];
    emit?.({
      version: 1,
      app: named ? { id: named.app.id, name: named.app.name } : null,
      dir: shown(appDir),
      ok: !failed && !tooManyWarnings,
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
