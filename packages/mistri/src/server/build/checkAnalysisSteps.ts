/**
 * Post-validation analysis steps for `mistri check`: custom components lint,
 * routes/elevations/segments/defaults/design inspection, deploy readiness,
 * static hygiene, security audit, index plan audit, and warning baseline.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, type Registry } from '@mistriwork/engine/server/connections.js';
import { postgresPoolFlags, type parseArgs } from '@mistriwork/engine/server/cli/args.js';
import { sayBudget } from '@mistriwork/engine/adapters/connectionBudget.js';
import type { readStartupConfig } from '@mistriwork/engine/server/cli/config.js';
import { inferredReport } from '@mistriwork/engine/shared/displayDefaults.js';
import { appHome, segmentsTakenFrom, settingsMount, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import { defaultAsidePaths } from '@mistriwork/engine/shared/pageAnatomy.js';
import { chooseLayout } from '@mistriwork/engine/shared/pageLayouts.js';
import { tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { withRollups } from '../../shared/app.js';
import { mountClashes } from '../../shared/appAddress.js';
import { isTenantApp } from '../../shared/appModel.js';
import { redirectProblems, rewriteProblems } from '../../shared/appRedirects.js';
import { segmentCost } from '../../shared/appSegments.js';
import { inferredFormDefaults } from '../../shared/formRules.js';
import { unpreparedCommands } from '../app/appCommandOfferChecks.js';
import { appCatalogs } from '../app/appMessages.js';
import { appRoutes, type LoadedApp } from '../app/apps.js';
import { lintComponents, pageManifestsOf } from '../app/componentLint.js';
import { designLint, sayDesignFinding } from '../app/designLint.js';
import { CONFIG_SECTIONS } from '../serviceConnections.js';
import { commandElevations, loaderElevations } from './checkCommands.js';
import { connectionBudgets, deployFindings, type DeployTarget } from './checkDeploy.js';
import { componentCode } from './checkProblems.js';
import { CHECK_EXIT, CHECK_USAGE, type ScratchCopy } from './checkReport.js';
import {
  buildWarningBaseline,
  compareWarningBaseline,
  readWarningBaseline,
  runIndexPlanAudit,
  runSecurityAudit,
  scanAppStaticRules,
  writeWarningBaseline,
} from './checkStaticRules.js';
import { checkedRoutes, problem, servedFactsOf, shown, type Step } from './checkSteps.js';
import { asDeployFinding, migrationsToJudge } from './deployMigrations.js';
import { migrationFindings } from './migrationSafety.js';

type CatalogReader = (app: LoadedApp) => Promise<{ schema?: DatabaseSchema; why: string }>;
type ParsedCliOpts = ReturnType<typeof parseArgs>;
type StartupConfig = Awaited<ReturnType<typeof readStartupConfig>>;

export async function runComponentsCheckStep(loaded: LoadedApp, appDir: string, catalogOf: CatalogReader): Promise<Step> {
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
    loaded.components!,
    pages,
    schema,
    messages,
    unpreparedCommands(loaded.app, loaded.commands?.registry),
    loaded.app.assistant ? { placement: loaded.app.assistant.placement } : null,
    Object.values(loaded.app.resources ?? {}).some((resource) => resource.audit?.reads !== undefined),
  );
  const said = (finding: { file: string; line: number; text: string }) =>
    `${shown(join(appDir, finding.file))}:${finding.line}  ${finding.text}`;
  const count = Object.keys(loaded.components!.entries).length;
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
  return lint.problems.length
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
      };
}

export async function runCatalogInspectionSteps(deps: {
  readonly loaded: LoadedApp;
  readonly routes: boolean;
  readonly design: boolean;
  readonly defaults: boolean;
  readonly failOnDesignWarning: boolean;
  readonly opts: ParsedCliOpts;
  readonly config: StartupConfig;
  readonly catalogOf: CatalogReader;
}): Promise<{ readonly steps: Step[]; readonly routeTableSaid?: Array<{ path: string; what: string }> }> {
  const { loaded, routes, design, defaults, failOnDesignWarning, opts, config, catalogOf } = deps;
  const steps: Step[] = [];
  let routeTableSaid: Array<{ path: string; what: string }> | undefined;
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
        const rewrites = loaded.app.ui?.rewrites;
        const table = [
          ...checkedRoutes(loaded, schema, mount),
          /* A moved address is one the App answers to too: said with where it goes (ui.redirects). */
          ...Object.entries(moved ?? {}).map(([source, entry]) => {
            const to = typeof entry === 'string' ? entry : entry.to;
            const status = typeof entry === 'string' ? 308 : (entry.status ?? 308);
            return {
              path: `${appHome(mount, loaded.app.id).replace(/\/$/, '')}${source}`,
              what: `moved to ${to} (${status}, query kept)`,
            };
          }),
          ...Object.entries(rewrites ?? {}).map(([source, target]) => ({
            path: `${appHome(mount, loaded.app.id).replace(/\/$/, '')}${source}`,
            what: `rewrites to ${target} (internal)`,
          })),
          ...(loaded.routes ?? []).map((entry) => ({
            path: `${appHome(mount, loaded.app.id).replace(/\/$/, '')}${entry.pattern}`,
            what: `custom route (${entry.route.methods.join(', ')}, ${
              entry.route.auth === 'public'
                ? 'public'
                : entry.route.auth === 'signedIn'
                  ? 'signedIn'
                  : `roles: ${entry.route.auth.roles.join(', ')}`
            })`,
          })),
        ];
        const book = appRoutes(loaded, schema);
        const routeBook = loaded.routes?.length
          ? (() => {
              const routeMap = new Map(book.routes);
              for (const entry of loaded.routes) {
                const first = entry.segments[0];
                if (first?.kind === 'static' && !routeMap.has(first.value)) {
                  routeMap.set(first.value, { kind: 'dashboard', view: entry.pattern });
                }
              }
              return { ...book, routes: routeMap };
            })()
          : book;
        const clashes = [
          ...mountClashes(book, segmentsTakenFrom(mount, loaded.app.id)),
          ...redirectProblems(moved, routeBook),
          ...rewriteProblems(rewrites, routeBook),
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
                problems: clashes.map((clash) => problem('routes', 'route-clash', clash, { file: shown(loaded.path) })),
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
              typeof paths === 'string' ? `aside ${paths}` : `aside the remaining fields (${paths.join(', ')}); aside: false leaves it out`,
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
            (row) => `${`${row.resource}.${row.column}`.padEnd(width)}  form default ${JSON.stringify(row.value)}  the schema's DEFAULT`,
          ),
          ...layouts.map((row) => `${row.name.padEnd(width)}  layout '${row.layout}'  ${row.written ? 'the App says its own' : row.why}`),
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
        const file = finding.page ? loaded.sources[finding.page] : undefined;
        const path = where(finding.at);
        const [said, fix] = finding.text.split(' → ');
        return problem(
          'design',
          finding.code,
          said,
          { file: shown(file ?? loaded.path), ...(path ? { path } : {}), ...(fix ? { fix } : {}) },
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
          const file = finding.page ? loaded.sources[finding.page] : undefined;
          if (file === loaded.path) return `warning: ${sayDesignFinding(finding)}`;
          return `${file ? `${shown(file)}  ` : ''}warning: ${sayDesignFinding(finding)}`;
        }),
      });
    }
  }
  return { steps, ...(routeTableSaid ? { routeTableSaid } : {}) };
}

export async function runDeployCheckStep(deps: {
  readonly loaded: LoadedApp | undefined;
  readonly registry: Registry;
  readonly config: StartupConfig;
  readonly opts: ParsedCliOpts;
  readonly appDir: string;
  readonly deployTarget: DeployTarget | undefined;
  readonly replicas: number | undefined;
  readonly workers: number;
  readonly connectionLimit: number | undefined;
  readonly cpus: number | undefined;
  readonly migrations: string | undefined;
  readonly historyTable: string | undefined;
  readonly strictMigrations: boolean;
  readonly copy: ScratchCopy | undefined;
}): Promise<Step> {
  const {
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
  } = deps;
  if (!loaded) return { name: 'deploy', status: 'skipped', detail: 'the App did not load, so there is nothing to judge', lines: [] };
  const pools = postgresPoolFlags(opts);
  const services = registry.serviceConfigs() as unknown as ReadonlyArray<Record<string, unknown> & { kind: string; name?: string }>;
  const analyticsConfig = config.configPath
    ? (await loadConfig(config.configPath, CONFIG_SECTIONS).catch(() => undefined))?.analytics
    : undefined;
  let tenantSupport = false;
  if (isTenantApp(loaded.app) && opts.policy) {
    const { loadAppTenantPolicy } = await import('../policy/appTenantPolicy.js');
    const policy = await loadAppTenantPolicy(opts.policy).catch(() => undefined);
    tenantSupport = Boolean(policy?.support);
  }
  const fileBuckets = Object.values(loaded.app.resources ?? {}).some((resource) => resource.file?.storage === 'bucket');
  const oidcForwardTokens = services.some((service) => service.kind === 'oidc' && service.forwardTokens === true);
  const deployInput = {
    app: loaded.app,
    connections: registry.configs(),
    activeId: registry.active ?? undefined,
    cache: services.some((service) => service.kind === 'cache'),
    ...(deployTarget !== undefined ? { target: deployTarget } : {}),
    ...(analyticsConfig ? { analytics: analyticsConfig } : {}),
    ...(services.length ? { services } : {}),
    ...(fileBuckets ? { fileBuckets: true } : {}),
    ...(tenantSupport ? { tenantSupport: true } : {}),
    ...(oidcForwardTokens ? { oidcForwardTokens: true } : {}),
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
  return {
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
      problem('deploy', finding.code, finding.message, { fix: finding.fix, file: shown(loaded.path) }, finding.severity),
    ),
  };
}

export async function runAuditAndBaselineSteps(deps: {
  readonly appDir: string;
  readonly loaded: LoadedApp | undefined;
  readonly registry: Registry;
  readonly steps: readonly Step[];
  readonly securityCheck: boolean;
  readonly explicitIndexes: boolean;
  readonly baselineFile: string | undefined;
  readonly updateBaseline: boolean;
}): Promise<{ readonly exit: number } | { readonly steps: Step[] }> {
  const { appDir, loaded, registry, steps: existingSteps, securityCheck, explicitIndexes, baselineFile, updateBaseline } = deps;
  const added: Step[] = [];

  /* Static hygiene checks on custom client/component code (client/server imports, XSS sinks, _blank rel, untokenized CSS colors). */
  const staticFindings = scanAppStaticRules(appDir);
  if (staticFindings.length) {
    const staticErrors = staticFindings.filter((f) => f.severity === 'error');
    added.push({
      name: 'hygiene',
      status: staticErrors.length ? 'failed' : 'passed',
      detail: staticErrors.length
        ? `${staticErrors.length} static hygiene error${staticErrors.length === 1 ? '' : 's'}`
        : `${staticFindings.length} static hygiene warning${staticFindings.length === 1 ? '' : 's'}`,
      lines: staticFindings.map((f) => `${f.severity === 'warning' ? 'warning: ' : ''}${f.message}${f.fix ? ` Fix: ${f.fix}` : ''}`),
      problems: staticFindings,
    });
  }

  if (securityCheck && loaded) {
    const secFindings = runSecurityAudit(loaded, appDir);
    const secErrors = secFindings.filter((f) => f.severity === 'error');
    added.push({
      name: 'security',
      status: secErrors.length ? 'failed' : 'passed',
      detail: secErrors.length
        ? `${secErrors.length} security error${secErrors.length === 1 ? '' : 's'}`
        : secFindings.length
          ? `${secFindings.length} security warning${secFindings.length === 1 ? '' : 's'}`
          : 'write grants and machine checks look solid',
      lines: secFindings.map((f) => `${f.severity === 'warning' ? 'warning: ' : ''}${f.message}${f.fix ? ` Fix: ${f.fix}` : ''}`),
      problems: secFindings,
    });
  }

  if (explicitIndexes && loaded) {
    const planFindings = await runIndexPlanAudit(loaded, registry);
    added.push({
      name: 'index plans',
      status: 'passed',
      detail: planFindings.length
        ? `${planFindings.length} query plan warning${planFindings.length === 1 ? '' : 's'}`
        : 'no full table scans on declared list queries',
      lines: planFindings.map((f) => `warning: ${f.message}${f.fix ? ` Fix: ${f.fix}` : ''}`),
      problems: planFindings,
    });
  }

  const allStepProblems = [...existingSteps, ...added].flatMap((step) => step.problems ?? []);
  if (updateBaseline && !baselineFile) {
    console.error(`mistri check: --update-baseline requires --baseline <file>. ${CHECK_USAGE}`);
    return { exit: CHECK_EXIT.couldNotCheck };
  }
  if (baselineFile) {
    const baselinePath = resolve(baselineFile);
    const currentBaseline = buildWarningBaseline(allStepProblems);
    if (updateBaseline) {
      writeWarningBaseline(baselinePath, currentBaseline);
      added.push({
        name: 'baseline',
        status: 'passed',
        detail: `updated ${shown(baselinePath)} (${Object.values(currentBaseline.warnings).reduce((a, b) => a + b, 0)} warnings)`,
        lines: [],
      });
    } else if (!existsSync(baselinePath)) {
      const baselineFinding = problem(
        'baseline',
        'baseline-missing',
        `Baseline file ${shown(baselinePath)} does not exist.`,
        { fix: `Create it with --baseline ${baselineFile} --update-baseline.` },
        'error',
      );
      added.push({
        name: 'baseline',
        status: 'failed',
        detail: 'baseline file missing',
        lines: [baselineFinding.message],
        problems: [baselineFinding],
      });
    } else {
      const stored = readWarningBaseline(baselinePath);
      const diff = compareWarningBaseline(stored, currentBaseline);
      if (!diff.ok) {
        const lines = diff.regressions.map((r) => `${r.key}: ${r.current} warnings (baseline ${r.baseline})`);
        const baselineFinding = problem(
          'baseline',
          'baseline-regression',
          `Warning baseline regressed in ${diff.regressions.length} (file, code) bucket${diff.regressions.length === 1 ? '' : 's'}: ${lines.join('; ')}.`,
          { fix: 'Resolve the new warnings or update the baseline intentionally with --update-baseline.' },
          'error',
        );
        added.push({
          name: 'baseline',
          status: 'failed',
          detail: `${diff.regressions.length} new warning bucket(s)`,
          lines,
          problems: [baselineFinding],
        });
      } else {
        added.push({
          name: 'baseline',
          status: 'passed',
          detail: diff.resolved.length
            ? `within baseline (${diff.resolved.length} bucket${diff.resolved.length === 1 ? '' : 's'} improved)`
            : 'within baseline',
          lines: [],
        });
      }
    }
  }

  return { steps: added };
}
