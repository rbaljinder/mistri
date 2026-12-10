/**
 * The app layer at startup: every `--app` and every directory the config's
 * "apps" names, loaded in order, their scopes checked against each other and
 * their searches against the configured services, and their pages merged
 * onto the config file's own.
 */
import { startupReport } from '@mistriwork/engine/shared/refusal.js';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isPublicCommandPage, isTenantApp } from '../../shared/appModel.js';
import { problemsOf } from '../../shared/appProblems.js';
import { ticketKeyStart } from '../forms/publicTicket.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import { faultFrames, refusalHeadline, refusalReasonsBelow } from '@mistriwork/engine/shared/refusal.js';
import type { LoadedApp } from '../app/apps.js';
import { assertAppScopes, mergeAppPages } from '../app/appScopes.js';
import { BUILD_ENTRY_KINDS, BUILD_MANIFEST, loadBuiltApp, type BuildEntryKind } from '../app/appBuild.js';
import { assertAppSearch } from '../app/appSearchRuntime.js';
import { configurePublicFormLimits } from '@mistriwork/engine/server/http/rateLimit.js';
import { configureSignInState } from '../auth/signInState.js';
import { configureSharedCache } from '../cache/sharedCache.js';
import { wireDistributedRuntimeStores } from '../cache/runtimeCacheWiring.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { assertNoBackstop } from '../tenant/backstopCheck.js';
import type { Options } from '@mistriwork/engine/server/cli/args.js';
import type { StartupConfig } from '@mistriwork/engine/server/cli/config.js';

/**
 * The variable a build's own `mistri check` child reads (build.ts): the App
 * directory the config lists that the `--app` build stands for, so the child
 * checks the build in its place instead of loading the source beside it.
 */
export const CHECK_BUILD_OF = 'MISTRI_CHECK_BUILD_OF';
import type { AppEnvName } from '../../shared/appAuthority.js';
import { parsePresentation } from '../app/appPresentation.js';
import { parseDeploymentAuth } from '../app/deploymentAuth.js';

/* A built App is started with the entries it was built with: the manifest's
   own where no flag names one (docs/bootstrap-plan.md D9), never a module
   found beside the App. A flag that names one must name the build's own
   bundle, so what runs is the code the build hashed and checked, and never
   TypeScript. A suite's App entry names them the same way (suiteCommand.ts). */
export function assertBuildEntries(opts: Partial<Record<BuildEntryKind, string>>, loadedApps: LoadedApp[]): void {
  for (const { build } of loadedApps) {
    if (!build) continue;
    for (const kind of BUILD_ENTRY_KINDS) {
      const given = opts[kind];
      if (given === undefined) continue;
      const own = build.entries[kind];
      if (!own)
        throw new Error(
          `${build.dir} was built without --${kind}, so it has no ${kind} entry. Rebuild it with mistri build --${kind} <file>.`,
        );
      if (resolve(given) !== own)
        throw new Error(`${build.dir} is a build: --${kind} must be its own ${relative(process.cwd(), own) || own}, not ${given}.`);
    }
  }
}

export interface StartupApps {
  loadedApps: LoadedApp[];
  /* The config file's own pages, before any app's join on. A reload
     re-merges against these — merging against the merged output would
     collide an app's pages with their own previous load. */
  pagesBeforeApp: PageDef[];
  /** Those pages with every app's merged on: what the server serves. */
  pages: PageDef[];
  loadOptions: { lock: 'report' | 'enforce' };
  /** Teardown hook restoring distributed cache wiring (Valkey/Redis) on server shutdown. */
  disposeDistributedStores?: () => void;
}

/**
 * The Apps a start loads: the config's "apps", then each --app. An --app
 * naming a directory the config already lists is that App, not a second
 * copy of it — the config is where its environment is written (`env`), and
 * `mistri check --app <dir>` beside it is the authoring loop. With one
 * App, --app-entry names its manifest. `builtFrom` is the listed directory a
 * build's own mistri check checks the build in place of (CHECK_BUILD_OF):
 * that entry is the --app build's, so the source is not loaded beside it.
 */
export function startupTargets(
  opts: Pick<Options, 'apps' | 'appEntry'>,
  config: Pick<StartupConfig, 'apps' | 'appEnv'>,
  builtFrom?: string,
): Array<{ target: string; env?: AppEnvName[]; entry?: string }> {
  const listed = builtFrom === undefined ? config.apps : config.apps.filter((dir) => resolve(dir) !== resolve(builtFrom));
  const targets: Array<{ target: string; env?: AppEnvName[]; entry?: string }> = listed.map((dir) => ({
    target: dir,
    ...(config.appEnv[dir] ? { env: config.appEnv[dir] } : {}),
  }));
  for (const dir of opts.apps ?? []) {
    if (!targets.some((listed) => resolve(listed.target) === resolve(dir))) targets.push({ target: dir });
  }
  if (opts.appEntry !== undefined) {
    if (opts.apps?.length !== 1 || targets.length !== 1) {
      throw new Error("--app-entry names the manifest of one App: give exactly one --app <dir>, the App's directory, beside it.");
    }
    targets[0].entry = opts.appEntry;
  }
  return targets;
}

/** The config's `"presentation"` as the loader takes it; undefined when the file has none. */
export function presentationOf(config: Pick<StartupConfig, 'presentation' | 'configPath'>): LoadedApp['presentation'] | undefined {
  if (config.presentation === undefined) return undefined;
  const file = config.configPath ?? 'the config file';
  return { ...(config.configPath === undefined ? {} : { file: config.configPath }), apps: parsePresentation(config.presentation, file) };
}

/** A presentation for an App this server does not serve is a typo or a stale config: said, with the Apps it does serve. */
export function assertPresentationNamesApps(presentation: LoadedApp['presentation'] | undefined, loadedApps: readonly LoadedApp[]): void {
  if (!presentation) return;
  const ids = loadedApps.map((loaded) => loaded.app.id);
  const stray = Object.keys(presentation.apps).filter((id) => !ids.includes(id));
  if (stray.length)
    throw new Error(
      `${presentation.file ?? 'the config file'}: "presentation.${stray[0]}" names no App this server serves (${ids.map((id) => `"${id}"`).join(', ') || 'none'}). Key each presentation by the App's id.`,
    );
}

/** The config's `"auth"` as the loader takes it; undefined when the file has none. */
export function deploymentAuthOf(config: Pick<StartupConfig, 'auth' | 'configPath'>): LoadedApp['deploymentAuth'] | undefined {
  if (config.auth === undefined) return undefined;
  const file = config.configPath ?? 'the config file';
  return { ...(config.configPath === undefined ? {} : { file: config.configPath }), apps: parseDeploymentAuth(config.auth, file) };
}

/** A sign-in store for an App this server does not serve is a typo or a stale config, as a stray presentation is. */
export function assertDeploymentAuthNamesApps(auth: LoadedApp['deploymentAuth'] | undefined, loadedApps: readonly LoadedApp[]): void {
  if (!auth) return;
  const ids = loadedApps.map((loaded) => loaded.app.id);
  const stray = Object.keys(auth.apps).filter((id) => !ids.includes(id));
  if (stray.length)
    throw new Error(
      `${auth.file ?? 'the config file'}: "auth.${stray[0]}" names no App this server serves (${ids.map((id) => `"${id}"`).join(', ') || 'none'}). Key each sign-in store by the App's id.`,
    );
}

/** Refuses a non-tenant App bound to a connection under the row-security backstop (tenantBackstopOwner.ts). */
export function assertAppsOffBackstop(loadedApps: readonly LoadedApp[], registry: Pick<Registry, 'configs' | 'list' | 'active'>): void {
  for (const loaded of loadedApps) {
    if (isTenantApp(loaded.app)) continue;
    const scope = loaded.app.connection;
    const bound = (scope ? registry.list().find((c) => c.id === scope || c.name === scope)?.id : undefined) ?? registry.active;
    if (bound) assertNoBackstop(registry, 'a non-tenant App', [bound]);
  }
}

export async function loadStartupApps(opts: Options, registry: Registry, config: StartupConfig): Promise<StartupApps> {
  /* The app layer. Loaded whether or not a config file was — `--app` is
     an explicit ask, and the config's "apps" list is the same ask written
     down. With more than one app, every app must name its connection and
     no two the same one (assertAppScopes) — connection switching is the
     app switcher, and a question with two answers is refused. Pages join
     the config pages in order; the manifests ride along for `/api/app`. */
  let appTargets: ReturnType<typeof startupTargets>;
  try {
    appTargets = startupTargets(opts, config, opts.checkApp ? process.env[CHECK_BUILD_OF] || undefined : undefined);
  } catch (err) {
    console.error(`App error: ${startupReport(err)}`);
    if (opts.embedded) throw err;
    process.exit(1);
  }
  /* The deployment's name, logo, theme and locale for its Apps (config "presentation"), checked before any App loads. */
  let presentation: LoadedApp['presentation'] | undefined;
  /* Where this deployment keeps its Apps' sign-ins (config "auth"), over each App's own auth.store: checked here too. */
  let deploymentAuth: LoadedApp['deploymentAuth'] | undefined;
  try {
    presentation = presentationOf(config);
    deploymentAuth = deploymentAuthOf(config);
  } catch (err) {
    console.error(`Config error: ${startupReport(err)}`);
    if (opts.embedded) throw err;
    process.exit(1);
  }
  const loadedApps: LoadedApp[] = [];
  const pagesBeforeApp = config.pages;
  let pages = config.pages;
  let disposeDistributedStores: (() => void) | undefined;
  /* mistri check loads an App whose authority differs from its lock, to name the difference; nothing else does. */
  const loadOptions = {
    lock: opts.checkApp ? ('report' as const) : ('enforce' as const),
    // Its components step says each finding, placed; a refused load would say them once, unplaced.
    componentLint: !opts.checkApp,
  };
  if (appTargets.length) {
    try {
      for (const { target, ...more } of appTargets) {
        /* --commands names the one --app's module; an App without it may keep commands.ts beside its manifest. */
        const own = opts.commands !== undefined && opts.apps?.length === 1 && resolve(opts.apps[0]) === resolve(target);
        const appOpts = {
          ...loadOptions,
          ...more,
          ...(presentation ? { presentation } : {}),
          ...(deploymentAuth ? { deploymentAuth } : {}),
          ...(own ? { commands: opts.commands } : {}),
        };
        const loaded =
          more.entry === undefined && existsSync(join(target, BUILD_MANIFEST))
            ? await loadBuiltApp(target, appOpts)
            : await (await import('../app/apps.js')).loadApp(target, appOpts);
        /* A build is served with the entries it was built with (decision D9 of docs/bootstrap-plan.md): the build is
           the hashed record of the authority someone chose, and `migrate stores up` already reads it. A flag still
           names the build's own bundle or is refused (assertBuildEntries); a tenant App's policy is the build's. */
        const built: string[] = [];
        if (loaded.build && appTargets.length === 1)
          for (const kind of BUILD_ENTRY_KINDS) {
            const recorded = loaded.build.entries[kind];
            if (opts[kind] === undefined && recorded) {
              opts[kind] = recorded;
              built.push(kind);
            }
          }
        if (isTenantApp(loaded.app) && !opts.policy)
          throw new Error('Tenant applications are not enabled without explicit --policy enrollment.');
        loadedApps.push(loaded);
        console.log(
          `mistri: app "${loaded.app.name}" from ${loaded.path}` +
            `${loaded.build ? ` — a build by mistri ${loaded.build.mistri}, served as built: no reload` : ''}` +
            `${built.length ? `; ${built.join(', ')} from: build` : ''}`,
        );
      }
      assertBuildEntries(opts, loadedApps);
      assertPresentationNamesApps(presentation, loadedApps);
      assertDeploymentAuthNamesApps(deploymentAuth, loadedApps);
      assertAppScopes(loadedApps, (scope) => registry.list().find((c) => c.id === scope || c.name === scope)?.id ?? scope);
      /* Only a tenant App reads through the row-security backstop; any other would see none of its tenant rows. */
      assertAppsOffBackstop(loadedApps, registry);
      // A search names a search connection the config has; said here, not at the first keystroke.
      assertAppSearch(
        loadedApps.map((loaded) => loaded.app),
        registry,
      );
      /* A bucket without credentials refuses the start, as a missing secrets key does; mistri check says it. */
      const hasFileResources = loadedApps.some((loaded) =>
        Object.values(loaded.app.resources ?? {}).some((resource) => Boolean(resource.file)),
      );
      if (hasFileResources) {
        const { bucketCredentialsProblem, probeBuckets } = await import('../files/fileStorage.js');
        const noBucket = bucketCredentialsProblem(loadedApps.map((loaded) => loaded.app));
        if (noBucket && !opts.checkApp) throw new Error(noBucket);
        if (noBucket) console.warn(`warning: ${noBucket}`);
        else if (!opts.checkApp) void probeBuckets(loadedApps.map((loaded) => loaded.app));
      }
      /* With a cache named, public forms count their windows there, so every
         instance of the deployment spends one budget; without one, in this
         process, as before. Sign-in state (a status check's lockouts, its
         step-up sessions, an identity provider's step-up evidence) follows
         the same switch, so every instance honours what one decided. */
      const sharedCache = registry.serviceConfigs().some((service) => service.kind === 'cache');
      /* A public page's tickets are signed with the deployment's form key: several processes without one refuse each
         other's, so a start that knows it is one of several refuses, and a production one warns (forms/publicTicket.ts). */
      const ticketKey = ticketKeyStart({
        doors: loadedApps.some((loaded) => Object.values(loaded.app.views).some((view) => isPublicCommandPage(view))),
        shared: sharedCache,
        production: process.env.NODE_ENV === 'production' || loadedApps.some((loaded) => loaded.build),
      });
      if (ticketKey && 'refuse' in ticketKey && !opts.checkApp) throw new Error(ticketKey.refuse);
      if (ticketKey) console.warn(`warning: ${'refuse' in ticketKey ? ticketKey.refuse : ticketKey.warn}`);
      const namespace = loadedApps.length === 1 ? loadedApps[0].app.id : 'deployment';
      if (sharedCache) {
        const shared = registry.cache();
        configurePublicFormLimits(shared, namespace);
        configureSignInState(shared, namespace);
        configureSharedCache({ store: shared, namespace });
        disposeDistributedStores = wireDistributedRuntimeStores(shared, { namespace }).dispose;
      } else {
        configureSharedCache(undefined);
        wireDistributedRuntimeStores(undefined);
        if ((await import('./workers.js')).workerIndex() !== undefined) {
          /* Without one, the workers of a `--workers` start count in their primary, so the start spends one budget, as
             one process would (primaryCounters.ts). */
          const { primaryCounters } = await import('./primaryCounters.js');
          configurePublicFormLimits(primaryCounters('forms'), namespace);
          configureSignInState(primaryCounters('signin'), namespace, primaryCounters('pending'));
        }
      }
      for (const loaded of loadedApps) {
        pages = mergeAppPages(pages, loaded, config.configPath);
      }
    } catch (err) {
      // Same contract as the config file: wrong is reported, never skipped.
      const problems = problemsOf(err);
      /* One refusal is said with its recorded cause, as a policy's is: "the commands module could not be loaded" alone
         sent the author (and a test host's error, which carries this log) to bisect a module the loader had read. */
      console.error(
        problems.length > 1
          ? `App error: ${problems.length} problems\n${problems.map((problem) => `  ${problem}`).join('\n')}`
          : `App error: ${refusalHeadline(err)}`,
      );
      if (problems.length === 1) for (const because of refusalReasonsBelow(err)) console.error(`  because: ${because}`);
      for (const frame of faultFrames(err)) console.error(`  ${frame}`);
      if (opts.embedded) throw err;
      process.exit(1);
    }
  }
  return {
    loadedApps,
    pagesBeforeApp,
    pages,
    loadOptions,
    ...(disposeDistributedStores ? { disposeDistributedStores } : {}),
  };
}
