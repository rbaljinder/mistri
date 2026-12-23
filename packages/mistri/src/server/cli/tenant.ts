/**
 * Serving a tenant App. It has a dedicated owner, never the ordinary registry
 * adapter or createApp's fallback: one explicit --app with --policy and a
 * connection-only config, and every other mode refused before any data is
 * acquired. The deployment's files are watched from before validation, so a
 * change during startup is a restart rather than a half-read deployment.
 */
import { setBuildIdSource } from '@mistriwork/engine/server/http/probes.js';
import { HttpError } from '@mistriwork/engine/server/http/reply.js';
import { authoringApp } from '@mistriwork/engine/server/http/refusalReport.js';
import { readFile } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import { createAppAuth } from '../auth/auth.js';
import { loadConfig, type Registry } from '@mistriwork/engine/server/connections.js';
import { checkAuthorityLock } from '../app/authorityLock.js';
import { openBrowser } from '@mistriwork/engine/server/cli/browser.js';
import { DEFAULT_SHUTDOWN_TIMINGS, shutdownTimings, type Options } from '@mistriwork/engine/server/cli/args.js';
import type { StartupConfig } from '@mistriwork/engine/server/cli/config.js';
import type { StartupApps } from './apps.js';
import { apiReadStartupOptions, apiServingLine } from '@mistriwork/engine/server/cli/startupOptions.js';
import { refusalHeadline, refusalReasonsBelow } from '@mistriwork/engine/server/evidence.js';
import { appHome, parseBasePath, publicRoot, settingsMount, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { MountedServing } from './serve.js';
import { sayEpochless } from './serveLifecycle.js';
import { unsweptBuckets } from '../files/fileStorage.js';
import { embedIssuersOf, identityProvidersOf, oauthServerOf, scimDirectoriesOf } from '../serviceConnections.js';
import { CONFIG_SECTIONS } from '../serviceConnections.js';
import { testControlFrom } from '../http/testControl.js';
import { DEV_CHANGED_EXIT, DEV_SUPERVISED_ENV, isDevIgnoredPath, listenForDev, releaseForDev } from './devSupervisor.js';

export async function serveTenantApp(
  opts: Options,
  registry: Registry,
  config: StartupConfig,
  apps: StartupApps,
  nonPolicyMode: boolean,
): Promise<void> {
  await startTenantServing(opts, registry, config, apps, nonPolicyMode);
}

/**
 * Everything `serveTenantApp` does short of a port, as `startServing` is for
 * the ordinary server (cli/serve.ts): with `opts.embedded` the tenant host
 * comes back unlistened for a mounted handler to dispatch to, its jobs
 * started, and a change to the deployment's files retires it rather than
 * exiting a process that is the host's.
 */
export async function startTenantServing(
  opts: Options,
  registry: Registry,
  config: StartupConfig,
  apps: StartupApps,
  nonPolicyMode: boolean,
): Promise<MountedServing | undefined> {
  const { loadedApps, pagesBeforeApp, loadOptions } = apps;
  const { configPath, loadedConfigSignature, loadedConfigText } = config;
  let stopWatching: (() => void) | undefined;
  let observer: import('../observe/observer.js').Observer | undefined;
  let hostRouter: ReturnType<typeof import('../http/tenantHosts.js').createTenantHostRouter> | undefined;
  try {
    if (
      !opts.policy ||
      opts.apps?.length !== 1 ||
      loadedApps.length !== 1 ||
      config.apps.length ||
      nonPolicyMode ||
      opts.demo ||
      opts.target ||
      opts.schemas.length ||
      opts.authProxyHeader ||
      opts.authProxyFrom.length ||
      config.views.length ||
      config.queries.length ||
      pagesBeforeApp.length ||
      config.layouts.length
    ) {
      throw new Error(
        'Tenant startup requires --policy and one explicit --app with connection-only config; alternate modes, proxy identity and global authored resources are not supported.',
      );
    }
    const { prepareTenantStartup, watchTenantStartup } = await import('../tenant/tenantStartup.js');
    const { devChangeKind, lookOnlyChange } = await import('../tenant/tenantLook.js');
    const loaded = loadedApps[0];
    /* The build being served is what /readyz fingerprints (engine http/probes.ts), as in cli/serve.ts. */
    setBuildIdSource(() => loaded.build?.id ?? null);
    // Its author, signed in on this machine, is told what a command's refusal was, as cli/serve.ts tells them.
    if (!loaded.build) authoringApp(loaded.path);
    /* One App, so at the root unless --mount says otherwise, and under
       --base-path as every server is (shared/mount.ts): the rule the
       ordinary App server reads its addresses by. */
    const mount: AddressMount = settingsMount([loaded.app.id], opts, config);
    const rawApiBase = opts.embedded?.apiBasePath ?? opts.apiBasePath ?? config.apiBasePath;
    const apiBase =
      rawApiBase !== undefined ? parseBasePath(rawApiBase, opts.apiBasePath !== undefined ? '--api-base-path' : 'apiBasePath') : mount.base;
    let changed = false;
    let changedFiles: readonly string[] | undefined;
    /* Which file moved, where the watcher knows: a restart that names none leaves its author to guess which of their
       saves, or which tool's write, it was (a field report). */
    const which = (touched?: readonly string[]) => {
      if (!touched?.length) return '';
      const root = loaded.dir ?? dirname(loaded.path);
      const names = touched.map((file) => relative(root, file));
      return ` (${names.slice(0, 3).join(', ')}${names.length > 3 ? `, and ${names.length - 3} more` : ''})`;
    };
    let retireOnChange: ((touched?: readonly string[]) => void) | undefined;
    /* Set once the host serves: before then a save of any kind is a restart, as a half-read deployment would be. */
    let restyle: ((touched: string[]) => Promise<boolean>) | undefined;
    // A build is served as built and watches nothing; a source App restarts on change, but for its look (tenantLook.ts).
    stopWatching = loaded.build
      ? () => {}
      : watchTenantStartup(
          {
            loaded,
            policyFile: opts.policy,
            ...(opts.commands ? { commandsFile: opts.commands } : {}),
            ...(opts.jobs ? { jobsFile: opts.jobs } : {}),
            ...(configPath ? { configPath } : {}),
            look: (touched) => restyle?.(touched) ?? Promise.resolve(false),
          },
          (touched) => {
            const root = loaded.dir ?? dirname(loaded.path);
            if (touched?.length && touched.every((file) => isDevIgnoredPath(relative(root, file)))) return;
            changed = true;
            changedFiles = touched;
            retireOnChange?.(touched);
          },
        );
    // Close the load→watch gap. The original normalized definition and the
    // one read under observation must agree before importing server policy.
    // A build has no gap to close: it watches nothing, and its load checked every file against its manifest.
    if (!loaded.build) {
      const { loadApp } = await import('../app/apps.js');
      const observed = await loadApp(opts.apps[0], {
        ...loadOptions,
        ...(loaded.entry ? { entry: loaded.entry } : {}),
        ...(loaded.presentation ? { presentation: loaded.presentation } : {}),
        ...(loaded.deploymentAuth ? { deploymentAuth: loaded.deploymentAuth } : {}),
        ...(opts.commands ? { commands: opts.commands } : {}),
      });
      if (changed || JSON.stringify(observed) !== JSON.stringify(loaded))
        throw new Error('The tenant App changed during startup; restart.');
    }
    if (
      configPath &&
      (JSON.stringify(await loadConfig(configPath, CONFIG_SECTIONS)) !== loadedConfigSignature ||
        (await readFile(configPath, 'utf8')) !== loadedConfigText)
    ) {
      throw new Error('The tenant connection configuration changed during startup; restart.');
    }
    const startup = {
      loaded,
      connections: registry.configs(),
      policyFile: opts.policy,
      ...(opts.commands ? { commandsFile: opts.commands } : {}),
      ...(opts.jobs ? { jobsFile: opts.jobs } : {}),
    };
    /* A production build trusts what its build checked, and the validation record says what an earlier start of it
       checked against this database (tenantValidationRecord.ts). `--dev` and `mistri check` always check in full. */
    const { buildFingerprints, ValidationRecordFallback } = await import('../tenant/tenantValidationRecord.js');
    const record = await buildFingerprints(
      loaded,
      { policy: opts.policy, ...(opts.commands ? { commands: opts.commands } : {}), ...(opts.jobs ? { jobs: opts.jobs } : {}) },
      registry.configs(),
      { dev: Boolean(opts.dev), check: Boolean(opts.checkApp) },
    );
    let prepared: Awaited<ReturnType<typeof prepareTenantStartup>>;
    try {
      prepared = await prepareTenantStartup(startup, process.env, { ...(record ? { record } : {}), checking: Boolean(opts.checkApp) });
    } catch (error) {
      if (!(error instanceof ValidationRecordFallback)) throw error;
      console.error(`mistri: validation record: ${error.check} reads the catalog the record let this start skip; checking in full.`);
      prepared = await prepareTenantStartup(startup, process.env, { checking: Boolean(opts.checkApp) });
    }
    const { enrollment, authStoreExclusion, jobLines, adviceLines, validation } = prepared;
    if (validation) console.error(`mistri: validation record: ${validation.say}.`);
    if (changed) throw new Error(`Tenant deployment files changed during validation${which(changedFiles)}; restart.`);
    if (opts.checkApp) {
      stopWatching();
      const lock = await checkAuthorityLock(loaded.authority, opts.writeAuthority);
      if (lock.wrote) console.error(`mistri: wrote ${lock.wrote}`);
      process.stdout.write(
        (lock.problem ? `${loaded.app.name}: 1 problem\n  ${lock.problem}\n` : `${loaded.app.name}: ok\n`) +
          adviceLines.map((line) => `  warning: ${line}\n`).join(''),
      );
      // The effective automation, one line a job, as an ordinary App's mistri check prints it.
      for (const line of jobLines) process.stdout.write(`${line}\n`);
      if (lock.problem) process.exitCode = 1;
      await registry.closeAll();
      return undefined;
    }
    const apiOff = process.env.MISTRI_API === 'off';
    const embeddedApiOff = opts.embedded?.api === false;
    /* The OAuth authorization server issues tokens for the App's network API: served only beside that API, never
       as a door to nothing (cli/serve.ts says the same of a single App). */
    const oauthServer = apiOff || embeddedApiOff ? undefined : oauthServerOf(registry);
    if (oauthServer?.apps.includes(loaded.app.id) && !loaded.app.api) {
      throw new Error(
        `the config file's OAuth authorization server "${oauthServer.name}" issues tokens for "${loaded.app.id}"'s API, which declares no api block. Declare api in the App, or take "${loaded.app.id}" off its "apps".`,
      );
    }
    // With the base path or without it, as cli/serve.ts reads it (shared/mount.ts publicRoot).
    const publicURL = publicRoot(
      opts.embedded?.publicURL ??
        (process.env.MISTRI_PUBLIC_URL?.trim() ||
          (opts.allowedHosts[0] ? `https://${opts.allowedHosts[0]}` : `http://localhost:${opts.port}`)),
      mount.base,
    );
    // Standalone tenant host routing (subdomains / custom domains / static mappings) without requiring `mistri suite`.
    const hostConfig = opts.embedded?.hosts;
    const rawDomain =
      hostConfig?.domain !== undefined
        ? hostConfig.reserved?.length
          ? { domain: hostConfig.domain, reserved: hostConfig.reserved }
          : hostConfig.domain
        : config.tenantDomain;
    const rawStaticMappings = hostConfig?.mappings ?? (Array.isArray(config.hosts) ? config.hosts : undefined);
    const hasCustomDomains = Boolean(hostConfig?.customDomains);
    let tenantDomain: import('../http/tenantHosts.js').TenantDomain | undefined;
    let hostMappings: readonly import('../http/tenantHosts.js').TenantHostIntent[] = [];
    let tableHosts = false;
    if (rawDomain !== undefined || rawStaticMappings !== undefined || hasCustomDomains) {
      const { createTenantHostRouter, normalizeSuitePublicOrigin, validateTenantDomain, validateTenantHosts } =
        await import('../http/tenantHosts.js');
      const origin = normalizeSuitePublicOrigin(publicURL);
      tenantDomain = rawDomain !== undefined ? validateTenantDomain(rawDomain, origin) : undefined;
      const normalizedMappings = (rawStaticMappings ?? []).map((entry: unknown) => {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const item = entry as Record<string, unknown>;
          return { host: item.host, app: item.app ?? loaded.app.id, tenant: item.tenant };
        }
        return entry;
      });
      hostMappings = validateTenantHosts(normalizedMappings, [loaded.app.id], origin);
      tableHosts = Boolean(tenantDomain || hasCustomDomains);
      hostRouter = createTenantHostRouter(hostMappings, origin, tenantDomain ? { tenantDomain } : {});
    }
    // A SQLite business file is excluded from a file auth store by path and
    // inode; a postgres:// store is kept apart from every configured
    // connection, by URL and by asking each server who it is.
    const auth = await createAppAuth(loaded, {
      baseURL: `${publicURL}${mount.base}`,
      ...(authStoreExclusion ? { excludeStore: authStoreExclusion } : {}),
      excludeConnections: registry.configs(),
      identity: identityProvidersOf(registry),
      embed: embedIssuersOf(registry),
      scim: scimDirectoriesOf(registry),
      ...(opts.trustedProxies ? { trustedProxies: opts.trustedProxies } : {}),
      listenHost: opts.host,
      /* A tenant App's tokens are each bound to one membership (auth/oauthServer.ts), read through this host. The
         consent page is the App's own sign-in, under its mount as under its base (`--mount desk=/desk`): the root's /sign-in is no App's, and its whoami refused the request. */
      ...(oauthServer ? { oauth: { config: oauthServer, home: appHome(mount, loaded.app.id).replace(/\/$/, '') } } : {}),
      trustedOrigins: [
        ...new Set([
          publicURL,
          ...opts.allowedHosts.map((host) => `https://${host}`),
          `http://localhost:${opts.port}`,
          `http://127.0.0.1:${opts.port}`,
        ]),
      ],
    });
    const { createTenantAuthenticatedHttpServer } = await import('../tenant/tenantAuthenticatedHttp.js');
    // App API beside the browser — beyond loopback only when the App declares network: true.
    let api = apiOff || embeddedApiOff ? undefined : apiReadStartupOptions(opts, loaded.app.api);
    if (api && opts.embedded && opts.embedded.api === undefined && api.network && loaded.app.api?.network !== true) {
      console.error(
        `mistri: warning: "${loaded.app.name}" declares api, which is loopback-only (api.network is not true), ` +
          'while publicOrigin is beyond loopback; the App API is disabled. Set api.network: true in the App to serve it, or pass api: false to silence this warning.',
      );
      api = undefined;
    } else if (!api && loaded.app.api) {
      const reason = apiOff
        ? 'MISTRI_API=off is set'
        : embeddedApiOff
          ? 'api: false was passed to createHandler'
          : 'the App API is disabled';
      console.error(`mistri: warning: "${loaded.app.name}" declares an api block, but the App API is disabled (${reason}).`);
    }
    /* `--dev`'s observer, as the ordinary server starts it (cli/serve.ts):
       on a loopback listener only, masking by the same rules, and before the
       host is made, so its requests are traced from the first. */
    if (opts.dev) {
      if (opts.host !== '127.0.0.1' && opts.host !== 'localhost' && opts.host !== '::1') {
        console.error(`mistri: --dev serves the observer on a loopback listener only; ${opts.host} is not one, so it is off.`);
      } else {
        const { startObserver } = await import('../observe/observer.js');
        const hosts = [{ app: loaded, pages: loaded.pages }];
        observer = startObserver(
          { registry, apps: () => hosts },
          { slowMs: Number(process.env.MISTRI_OBSERVE_SLOW_MS) > 0 ? Number(process.env.MISTRI_OBSERVE_SLOW_MS) : undefined },
        );
      }
    }
    let owner: Awaited<ReturnType<typeof createTenantAuthenticatedHttpServer>>;
    let made:
      | {
          readonly jobs?: Pick<import('../jobs/jobHost.js').JobHost, 'runNow'> & {
            readonly service?: NonNullable<Parameters<typeof testControlFrom>[1]['service']>;
          };
          readonly readAudit: NonNullable<Parameters<typeof testControlFrom>[1]['tenantReadAudit']>;
        }
      | undefined;
    const withTestControl = (jobs: () => Pick<import('../jobs/jobHost.js').JobHost, 'runNow'> | undefined) => {
      const testControl = testControlFrom(process.env, {
        registry,
        apps: () => [{ app: loaded, auth, pages: loaded.pages }],
        policy: opts.policy,
        /* Read on the deployment's database once the host is made; a test only asks after it serves. */
        tenantReadAudit: async (tenant, query) => {
          if (!made) throw new Error('The tenant host is not serving yet.');
          return made.readAudit(tenant, query);
        },
        /* A tenant App's service actor rides on its jobs: without --jobs there is no principal to act as. */
        service: async (request) => {
          const service = made?.jobs?.service;
          if (!service) throw new HttpError(400, 'This server runs no jobs: start the App with --jobs to act as a service.');
          return service(request);
        },
        get jobs() {
          return jobs();
        },
      });
      return testControl ? { testControl } : {};
    };
    const testHost = withTestControl(() => made?.jobs);
    if ((testHost.testControl || opts.dev) && api && !/^postgres(?:ql)?:\/\//i.test(auth.store)) {
      const { DatabaseSync } = await import('node:sqlite');
      const { randomUUID } = await import('node:crypto');
      const { SQLITE_API_TOKEN_TABLES } = await import('../../adapters/auth/sqliteApiTokenLayout.js');
      const { provisionSqliteApiTokenStore } = await import('../auth/provisionSqliteApiTokenStore.js');
      const { captureAuthStoreExclusion } = await import('../auth/sqliteStoreIdentity.js');
      const probe = new DatabaseSync(auth.store, { readOnly: true });
      const provisioned = Boolean(
        probe.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ? COLLATE BINARY').get(SQLITE_API_TOKEN_TABLES.token),
      );
      probe.close();
      if (!provisioned) {
        const exclusions = [
          ...(authStoreExclusion ? [authStoreExclusion] : []),
          ...registry
            .configs()
            .filter((c) => !/^(?:postgres(?:ql)?|mysql|https?):\/\//i.test(c.url))
            .map((c) => captureAuthStoreExclusion(c.url)),
        ];
        provisionSqliteApiTokenStore(auth.store, { appId: loaded.app.id, storeId: randomUUID(), exclusions });
      }
    }
    const timings = shutdownTimings(opts);
    const shutdown = typeof timings === 'string' ? DEFAULT_SHUTDOWN_TIMINGS : timings;
    const activeHostRouter = hostRouter;
    const boundAllowedHosts = activeHostRouter
      ? [...new Set([...opts.allowedHosts, ...activeHostRouter.listedHosts(loaded.app.id)])]
      : opts.allowedHosts;
    try {
      owner = await createTenantAuthenticatedHttpServer({
        loaded,
        auth,
        enrollment,
        browser: true,
        bound: {
          host: opts.host,
          port: opts.port,
          allowedHosts: boundAllowedHosts,
          ...(activeHostRouter && tableHosts ? { allowsHost: (host: string) => activeHostRouter.allows(loaded.app.id, host) } : {}),
        },
        shutdown,
        /* The public forms' and reads' per-client budgets, and the address the human check is told, are the visitor's
           behind a proxy `--trust-proxy` names, as the App API's are. */
        ...(opts.trustedProxies?.length ? { trustedProxies: opts.trustedProxies } : {}),
        ...(opts.embedded?.jobsMode ? { jobsMode: opts.embedded.jobsMode } : {}),
        ...(activeHostRouter
          ? {
              hosts: hostMappings,
              ...(tableHosts ? { primaryHost: (tenant: string) => activeHostRouter.primaryHost(loaded.app.id, tenant) } : {}),
              hostIntent: (app: string, host: string) => activeHostRouter.intentFor(app, host),
              platformHost: (host: string) => activeHostRouter.platformHost(host),
              acceptHost: (req) => activeHostRouter.accept(req),
            }
          : {}),
        mount,
        registry,
        publicURL,
        /* A test host's setup (http/testControl.ts): none unless startTestApp started this process. Its jobs are the
           host's, made with it, so they are read when a test runs one. */
        ...testHost,
        ...(api
          ? {
              api: {
                ...api,
                basePath: apiBase,
                ...(opts.trustedProxies?.length ? { trustedProxies: opts.trustedProxies } : {}),
              },
            }
          : {}),
      });
      made = owner;
      if (activeHostRouter) {
        if (tableHosts) await activeHostRouter.register(loaded.app.id, { list: owner.readHosts });
        activeHostRouter.start();
        if (tenantDomain) {
          const { tenantDomainAdvisory } = await import('../http/tenantHosts.js');
          console.log(`mistri: ${tenantDomainAdvisory(tenantDomain)}`);
        }
      }
      /* Kept once the host has enrolled, so a record never names a start that did not serve; in the background, since
         nothing waits on it, and a failure is said once: the next start checks in full, as this one would have. */
      validation?.commit().catch((error: unknown) => {
        const code = (error as { code?: unknown } | undefined)?.code;
        console.error(
          `mistri: validation record: not kept (${typeof code === 'string' ? `PostgreSQL ${code}` : 'no answer'}); the next start checks in full.`,
        );
      });
    } catch (error) {
      auth.close();
      throw error;
    }
    let stopping: Promise<void> | undefined;
    const stop = (code: number) => {
      stopWatching?.();
      hostRouter?.close();
      // Under a parent that holds the port, it stops handing this host connections before it closes.
      return (stopping ??= (releaseForDev() ?? Promise.resolve())
        .then(() => owner.retire())
        .catch(() => {
          if (code !== DEV_CHANGED_EXIT) code = 1;
        })
        .then(async () => {
          await registry.closeAll();
          observer?.stop();
          // A mounted handler's process is its host's: shut down, never exit.
          if (!opts.embedded) process.exit(code);
        }));
    };
    /* A save whose whole difference is the look is worn in place (G175): the App is loaded again as startup loaded
       it, and only a look-alone difference is taken. Anything else, or a load that fails, is the restart below. */
    let current = loaded;
    restyle = async (touched) => {
      const { loadApp } = await import('../app/apps.js');
      const next = await loadApp(opts.apps![0], {
        ...loadOptions,
        ...(loaded.entry ? { entry: loaded.entry } : {}),
        ...(loaded.presentation ? { presentation: loaded.presentation } : {}),
        ...(loaded.deploymentAuth ? { deploymentAuth: loaded.deploymentAuth } : {}),
        ...(opts.commands ? { commands: opts.commands } : {}),
      });
      const look = lookOnlyChange(current, next, touched);
      if (!look || stopping) return false;
      owner.restyle(look);
      current = next;
      console.error(`mistri: ${loaded.app.name}'s look changed; reloaded in place.`);
      return true;
    };
    retireOnChange = (touched) => {
      /* Under `mistri dev` this process is a child (devSupervisor.ts): it retires and says so by its exit code, and the
         parent starts it again, so a page, a component or a policy is worn with the whole startup's checks. */
      if (opts.dev && process.env[DEV_SUPERVISED_ENV] === '1') {
        void stop(DEV_CHANGED_EXIT);
        return;
      }
      /* Under dev without a parent (a mounted host), a save that only drew something is told apart from one that moved
         authority: the host captured both kinds by value at startup, so each still ends in a restart, but the author is
         told which and that nothing they granted moved. */
      const drew =
        opts.dev && touched?.length
          ? devChangeKind(loaded, touched, [opts.policy, opts.commands, opts.jobs, configPath]) === 'reload'
          : false;
      console.error(
        drew
          ? `Tenant deployment files changed${which(touched)}: a page, component or look file, nothing that grants or runs. Requests are unavailable; restart \`mistri dev\` to wear it.`
          : `Tenant deployment files changed${which(touched)}. Requests are unavailable; restart with the new configuration.`,
      );
      void stop(0);
    };
    if (changed) {
      await owner.retire();
      throw new Error(`Tenant deployment files changed during authentication startup${which(changedFiles)}; restart.`);
    }
    /* MISTRI_JOBS=off or jobsMode: 'disabled' / 'manual': scheduled jobs and timers are held back. */
    const jobsMode = opts.embedded?.jobsMode;
    const startJobs = (): void => {
      if (!owner.jobs) return;
      if (jobsMode === 'disabled') {
        console.log('mistri: jobs and effects are off (jobsMode: "disabled"): nothing is scheduled.');
        return;
      }
      const jobsOff = process.env.MISTRI_JOBS === 'off';
      if (jobsOff) {
        console.log('mistri: jobs and effects are off (MISTRI_JOBS=off): nothing is scheduled.');
      } else if (jobsMode === 'manual') {
        console.log('mistri: jobs are in manual mode: scheduled jobs and timers wait for handler.runJob().');
      } else {
        for (const line of jobLines) console.log(`mistri: ${line}`);
      }
      owner.jobs.start({ scheduled: !jobsOff });
    };
    if (opts.embedded) {
      if (api) console.log(apiServingLine(loaded.app, api, true, apiBase));
      for (const line of unsweptBuckets([loaded.app], owner.filesSwept)) console.log(`mistri: ${line}`);
      startJobs();
      console.log(`  ${loaded.app.name}: mounted at ${appHome(mount, loaded.app.id)} (tenant membership isolation enabled)`);
      return {
        server: owner.server,
        mount,
        apiBasePath: apiBase,
        oauthWellKnown: Boolean(api && oauthServer?.apps.includes(loaded.app.id)),
        ...(owner.jobs
          ? {
              runJob: (name: string, runOptions?: { tenantId?: string; timeoutMs?: number }) =>
                owner.jobs!.runNow(name, runOptions?.timeoutMs, runOptions?.tenantId),
            }
          : {}),
        notifyChange: owner.notifyChange,
        resolveCustomDomain: owner.resolveCustomDomain,
        close: () => stop(0),
      };
    }
    owner.server.on('error', (error: NodeJS.ErrnoException) => {
      console.error(
        error.code === 'EADDRINUSE'
          ? `mistri: port ${opts.port} is already in use. Pick another with --port <n>.`
          : 'mistri: the tenant HTTP listener could not start.',
      );
      // Native auth/cookie origins are fixed at acquisition. Never silently
      // roll the listener onto another port beneath those bindings.
      void stop(1);
    });
    owner.server.on('listening', () => {
      const shown = opts.host === '127.0.0.1' ? 'localhost' : opts.host;
      console.log(`Listening on http://${shown}:${opts.port}${mount.base}`);
      observer?.listening(`http://${shown}:${opts.port}${mount.base}`);
      console.log(
        'mistri: tenant membership isolation enabled; explicit selection required. Contexts currently expire after at most five minutes.',
      );
      if (api) console.log(apiServingLine(loaded.app, api, true, apiBase));
      for (const line of unsweptBuckets([loaded.app], owner.filesSwept)) console.log(`mistri: ${line}`);
      // One job host, after enrollment: it starts once the listener is up.
      startJobs();
      void sayEpochless(registry, [loaded], opts);
      const open = process.env.MISTRI_OPEN;
      if (open === undefined ? opts.open : !['', '0', 'false'].includes(open.toLowerCase())) {
        void openBrowser(`http://${shown}:${opts.port}${appHome(mount, loaded.app.id)}`);
      }
    });
    process.on('SIGINT', () => {
      void stop(0);
    });
    process.on('SIGTERM', () => {
      void stop(0);
    });
    listenForDev(owner.server, opts.port, opts.host);
    return undefined;
  } catch (error) {
    stopWatching?.();
    hostRouter?.close();
    observer?.stop();
    const headline = refusalHeadline(error);
    /* A save that landed while a supervised child was starting is not a failure: close cleanly and exit with
       DEV_CHANGED_EXIT (75) so devSupervisor starts it again immediately. */
    if (!opts.embedded && opts.dev && process.env[DEV_SUPERVISED_ENV] === '1' && /changed during/.test(headline)) {
      console.error(`mistri dev: ${headline.replace(/; restart\.$/, '; restarting…')}`);
      await registry.closeAll().catch(() => {});
      process.exitCode = DEV_CHANGED_EXIT;
      return undefined;
    }
    // Startup attaches the reason it refused to `cause` for the operator who
    // started this deployment (tenantStartup.ts), and a stage message alone
    // does not say which store, module or copy refused — so print the chain.
    // Messages only: a cause may hold a driver error whose object carries
    // connection detail that does not belong on a console.
    console.error(`Tenant startup error: ${headline}`);
    // A tenant refusal records why it denied under a private symbol rather
    // than on `cause`, so that the reason cannot travel with the error
    // everywhere it is inspected or serialized; this is the trusted reader.
    for (const because of refusalReasonsBelow(error)) console.error(`  because: ${because}`);
    // A store behind its layout is the one refusal with a command to say, as it is for every other App (cli/commandHost.ts).
    const { storesBehind, storesUpCommand } = await import('../stores/storesCli.js');
    const behind = await storesBehind({ registry, config: {} as never, schemas: opts.schemas });
    if (behind.length)
      console.error(`Stores behind their layout: ${behind.join('; ')}.\nBring them forward with: ${storesUpCommand(opts)}`);
    // Startup never creates a tenant App's stores: the ones its database lacks (tenantStartup.ts), and the command that makes them.
    const absent = (error as { absentStores?: readonly string[] } | undefined)?.absentStores ?? [];
    if (absent.length) console.error(`Stores this App needs are absent: ${absent.join(', ')}.\nMake them with: ${storesUpCommand(opts)}`);
    await registry.closeAll();
    if (opts.embedded) throw error;
    process.exitCode = 1;
    return undefined;
  }
}
