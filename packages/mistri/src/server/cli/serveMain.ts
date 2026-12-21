/**
 * Slim production HTTP server main: serves Mistri Apps without importing CLI-only subcommands
 * (`mistriCommands.ts`, `oneShot.ts`, `devMode.ts`, `devSupervisor.ts`, `appMcpMode.ts`, `build/`,
 * `deploy/`, `usage.ts`).
 *
 * Keeps startup validation, authority-lock enforcement, multi-worker supervision, multi-instance
 * safety guards, tenant serving, row-policy guards, and API catalog checks identical to `mistriMain.ts`.
 */
import { availableCores, coreSourceSaid, parseArgs, replicaCount, workerCount, type Options } from '@mistriwork/engine/server/cli/args.js';
import { readStartupConfig } from '@mistriwork/engine/server/cli/config.js';
import { configureProcess, type Main } from '@mistriwork/engine/server/cli/startup.js';
import { apiReadStartupOptions } from '@mistriwork/engine/server/cli/startupOptions.js';
import { Registry, redact } from '@mistriwork/engine/server/connections.js';
import { setProduct } from '@mistriwork/engine/server/product.js';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import { configureWriteOrder } from '@mistriwork/engine/adapters/writeLanes.js';
import { homeSourceOf, isRowPolicyApp, isTenantApp } from '../../shared/appModel.js';
import { resolveMistriFromCheckout } from '../app/buildResolution.js';
import { CONFIG_SECTIONS } from '../serviceConnections.js';
import { loadStartupApps, type StartupApps } from './apps.js';
import { hostCommands } from './commandHost.js';
import { serveHttp } from './serve.js';

const SERVE_USAGE = `mistri-serve — slim production HTTP server for built Mistri Apps

Usage:
  mistri-serve [--host <addr>] [--port <n>] [--config <path>]
               --app <dir> [--commands <file>] [--jobs <file>] [--policy <file>]
               [--workers <n|auto>] [--replicas <n>] [--base-path <path>]

For authoring, checks, builds, and migrations, use the full \`mistri\` CLI.`;

export const main: Main = async (argv = process.argv.slice(2)) => {
  setProduct('mistri');
  resolveMistriFromCheckout();

  const opts: Options = parseArgs(argv);
  if (opts.version) {
    console.log(runtimeVersion());
    return;
  }
  if (opts.help) {
    console.log(SERVE_USAGE);
    return;
  }
  if (opts.unknown) {
    console.error(`mistri-serve: unknown option "${opts.unknown}". Run with --help for usage.`);
    process.exitCode = 2;
    return;
  }
  if (opts.retired) {
    console.error(`mistri-serve: ${opts.retired}`);
    process.exitCode = 2;
    return;
  }
  if (opts.target && /^[a-z][a-z-]*$/.test(opts.target)) {
    console.error(
      `mistri-serve: "${opts.target}" is a CLI subcommand; this binary serves HTTP Apps. Run \`mistri ${opts.target}\` instead.`,
    );
    process.exitCode = 2;
    return;
  }
  if (opts.mcp || opts.lint || opts.diff || opts.export || opts.scaffoldApp || opts.checkApp || opts.reindex !== undefined || opts.appMcp) {
    console.error('mistri-serve: this binary only serves HTTP Apps. Run the full `mistri` CLI for one-shot, check, or MCP modes.');
    process.exitCode = 2;
    return;
  }

  const workers = await import('./workers.js');
  const asWorker = workers.workerIndex() !== undefined;
  let workerTotal = 1;
  let workerReason: string | undefined;
  const workersDefaulted = opts.workers === undefined;
  if (asWorker) {
    Object.assign(opts, { port: workers.workerPort(), portGiven: true });
    workers.quietUntilServing();
    await import('../processKey.js');
    const [{ configureLocalCache, MemoryCacheStore }, { balancedPoolSize }, { appReaders }] = await Promise.all([
      import('@mistriwork/engine/adapters/cache/cacheStore.js'),
      import('@mistriwork/engine/adapters/writeLanes.js'),
      import('@mistriwork/engine/adapters/postgresPool.js'),
    ]);
    configureLocalCache(() => workers.busEvictingCache(new MemoryCacheStore()));
    const share = Math.ceil(availableCores().cpus / workers.workerTotal());
    if (opts.writePool === undefined) opts.writePool = String(balancedPoolSize(share));
    if (opts.readPool === undefined) opts.readPool = String(appReaders(Number(opts.writePool), share));
  } else {
    const cores = availableCores();
    const counted = workerCount(opts, cores.cores);
    if (typeof counted === 'string') {
      console.error(`mistri: ${counted}`);
      process.exitCode = 2;
      return;
    }
    workerTotal = counted;
    workerReason = opts.workers === undefined || opts.workers === 'auto' ? coreSourceSaid(cores) : 'as asked';
  }

  const countedReplicas = replicaCount(opts);
  if (typeof countedReplicas === 'string') {
    console.error(`mistri: ${countedReplicas}`);
    process.exitCode = 2;
    return;
  }
  const declaredReplicas = countedReplicas;

  if (workerTotal > 1 && !opts.embedded) {
    const supervised = await workers.superviseWorkers({
      count: workerTotal,
      port: opts.port,
      host: opts.host,
      portGiven: opts.portGiven,
      reason: workerReason,
      defaulted: workersDefaulted,
    });
    if (typeof supervised === 'number') process.exit(supervised);
    if (supervised.alone) console.log(supervised.alone);
    workerTotal = 1;
  }

  configureProcess(opts, 'mistri');
  if (process.env.MISTRI_PUBLIC_URL) {
    const [{ httpsAddress }, { configureServerSettings }] = await Promise.all([
      import('@mistriwork/engine/server/http/trust.js'),
      import('@mistriwork/engine/adapters/serverSettings.js'),
    ]);
    if (httpsAddress(process.env.MISTRI_PUBLIC_URL)) configureServerSettings({ httpsFront: true });
  }

  const registry = new Registry();
  const config = await readStartupConfig(opts, registry, async () => CONFIG_SECTIONS);
  if (!config.apps.length && !opts.apps?.length && opts.appEntry === undefined) {
    await registry.closeAll();
    console.error('mistri-serve: --app <dir> is required (or list apps in mistri.json).');
    process.exitCode = 2;
    return;
  }

  if (opts.noLive) (await import('../live/liveBinding.js')).setLiveSync(false);
  const latency = await import('@mistriwork/engine/adapters/dbLatency.js');
  try {
    latency.configureDbLatency(opts.dbLatency);
    (await import('../app/moduleLoadTimeout.js')).moduleLoadTimeout();
  } catch (error) {
    console.error(`mistri: ${(error as Error).message}`);
    process.exitCode = 2;
    return;
  }

  configureWriteOrder('keyed');
  const apps: StartupApps = await loadStartupApps(opts, registry, config);
  const { loadedApps } = apps;

  const refuseSqliteWorkers = async (): Promise<void> => {
    if (!asWorker || workers.workerTotal() <= 1) return;
    const { deployFindings } = await import('../build/checkDeploy.js');
    const sqlite = new Set(['deploy-sqlite-source', 'deploy-sqlite-auth-store', 'deploy-default-auth-store']);
    const onSqlite = loadedApps.some((loaded) =>
      deployFindings({
        app: loaded.app,
        connections: registry.configs(),
        activeId: registry.active ?? undefined,
        cache: false,
        env: process.env,
      }).some((finding) => sqlite.has(finding.code)),
    );
    if (!onSqlite) return;
    await registry.closeAll();
    if (workers.workersDefaulted()) {
      await workers.serveAlone(
        "mistri: one process: SQLite has one writer; workers need the App's data on PostgreSQL and auth.store on PostgreSQL.",
      );
    }
    console.error(
      "mistri: --workers needs a network database; SQLite has one writer. Point the App's connections at postgres:// URLs and auth.store at a postgres:// URL, or run one process.",
    );
    process.exit(2);
  };

  const refuseUnsafeMultiInstance = async (): Promise<void> => {
    if (opts.embedded || declaredReplicas <= 1) return;
    const [{ multiInstanceStartupRefusals }, { loadConfig }] = await Promise.all([
      import('../build/checkDeploy.js'),
      import('@mistriwork/engine/server/connections.js'),
    ]);
    const hasCache = registry.cache()?.kind === 'valkey';
    const analytics = config.configPath
      ? (await loadConfig(config.configPath, CONFIG_SECTIONS).catch(() => undefined))?.analytics
      : undefined;
    const refusals = loadedApps.flatMap((loaded) =>
      multiInstanceStartupRefusals({
        app: loaded.app,
        connections: registry.configs(),
        activeId: registry.active ?? undefined,
        cache: hasCache,
        replicas: declaredReplicas,
        ...(analytics ? { analytics } : {}),
        env: process.env,
      }).map((finding) => ({ app: loaded.app.id, finding })),
    );
    if (!refusals.length) return;
    await registry.closeAll();
    console.error(`mistri: refusing to start with ${declaredReplicas} replicas (unsafe multi-instance configuration):`);
    for (const { app, finding } of refusals) {
      console.error(`  [${finding.code}] (${app}) ${finding.message}`);
      console.error(`    fix: ${finding.fix}`);
    }
    process.exit(2);
  };

  try {
    if (loadedApps.some((loaded) => loaded.build)) latency.refuseForBuild();
    const { appZone } = await import('../../shared/appZone.js');
    const zones = new Set(loadedApps.map((loaded) => appZone(loaded.app.ui)));
    (await import('@mistriwork/engine/server/http/clock.js')).configureAsOf(opts.asOf, {
      dev: false,
      build: loadedApps.some((loaded) => loaded.build),
      zone: zones.size === 1 ? [...zones][0] : undefined,
    });
  } catch (error) {
    console.error(`mistri: ${(error as Error).message}`);
    await registry.closeAll();
    process.exitCode = 2;
    return;
  }

  const hasCommands = opts.commands !== undefined || loadedApps.some((loaded) => loaded.commands);
  const apiOff = process.env.MISTRI_API === 'off';
  const servingApi = !apiOff && loadedApps.some((loaded) => loaded.app.api);
  if (servingApi) {
    const tenantMissingConnection =
      loadedApps.length === 1 && isTenantApp(loadedApps[0].app) && opts.policy !== undefined && registry.configs().length === 0;
    if (!tenantMissingConnection) {
      const { assertApiReadStartupComposition } = await import('./api-read-startup-options.js');
      try {
        const apiOptions = loadedApps.length === 1 ? apiReadStartupOptions(opts, loadedApps[0].app.api) : undefined;
        assertApiReadStartupComposition(
          loadedApps,
          registry.configs(),
          hasCommands,
          opts.policy !== undefined,
          apiOptions?.network === true,
        );
      } catch (error) {
        console.error(`API startup error: ${(error as Error).message}`);
        await registry.closeAll();
        process.exit(1);
      }
    }
  }

  if (loadedApps.some((loaded) => isTenantApp(loaded.app))) {
    const { serveTenantApp } = await import('./tenant.js');
    await refuseSqliteWorkers();
    await refuseUnsafeMultiInstance();
    await serveTenantApp(opts, registry, config, apps, false);
    return;
  }

  if (opts.policy !== undefined || loadedApps.some((loaded) => isRowPolicyApp(loaded.app))) {
    try {
      if (!opts.policy || opts.apps?.length !== 1 || loadedApps.length !== 1) {
        throw new Error('Row policies require --policy <file> and exactly one explicit --app in the HTTP runtime.');
      }
      const { assertHttpRowPolicyApp } = await import('../policy/appPolicyHttp.js');
      assertHttpRowPolicyApp(loadedApps[0].app, hasCommands);
    } catch (error) {
      console.error(`Policy startup error: ${(error as Error).message}`);
      await registry.closeAll();
      process.exit(1);
    }
  }

  if (opts.target) {
    const bound = new Set(
      loadedApps.flatMap((loaded) => {
        const sources = Object.values(loaded.app.sources ?? {});
        return loaded.app.connection
          ? [loaded.app.connection]
          : sources.length === 1 && sources[0].connection
            ? [sources[0].connection]
            : [];
      }),
    );
    const owner = loadedApps.length === 1 && bound.size === 1 ? [...bound][0] : undefined;
    const added = registry.add({
      name: owner && !registry.list().some((c) => c.id === owner || c.name === owner) ? owner : redact(opts.target),
      url: opts.target,
      schemas: opts.schemas,
      source: 'argument',
    });
    registry.setActive(added.id);
  }

  const nothingToOpen = !registry.list().length;
  let activeOpenPromise: Promise<void> | undefined;
  if (!nothingToOpen && !servingApi) {
    const activeId = registry.active!;
    const openActive = async () => {
      try {
        const { schema } = await registry.open(activeId);
        console.log(
          `mistri: ${schema.label} (${schema.dialect}) — ${schema.tables.length} tables, ${schema.foreignKeys.length} foreign keys`,
        );
      } catch (err) {
        console.error('Could not open the active connection:');
        console.error(`  ${(err as Error).message}`);
        process.exit(1);
      }
    };
    const coldPostgres =
      !registry.configOf(activeId)?.pool?.prewarmReaders &&
      registry.list().some((connection) => connection.id === activeId && connection.dialect === 'postgres' && !connection.connected);
    if (!coldPostgres) activeOpenPromise = openActive();
    else await openActive();
  }

  let apiValidatePromise: Promise<void> | undefined;
  if (!apiOff && loadedApps.some((loaded) => loaded.app.api)) {
    const validateApiResources = async () => {
      const { loadAppRuntimeResources } = await import('../app/appRuntimeResources.js');
      try {
        for (const loaded of loadedApps.filter((loaded) => loaded.app.api)) {
          if (servingApi) {
            const app = loaded.app;
            const reference = app.sources ? app.sources[homeSourceOf(app)!]?.connection : app.connection;
            const matches = registry
              .list()
              .filter((connection) => reference === undefined || connection.id === reference || connection.name === reference);
            if (matches.length !== 1) throw new Error('API application entry connection is unavailable or ambiguous.');
            await loadAppRuntimeResources(registry, app, matches[0].id);
            continue;
          }
          const scoped = loaded.app.connection;
          const match = registry.list().find((connection) => connection.id === scoped || connection.name === scoped);
          if (scoped && !match) throw new Error('API application entry connection is unavailable.');
          await loadAppRuntimeResources(registry, loaded.app, match?.id ?? registry.active!);
        }
      } catch (error) {
        console.error(`API startup error: ${(error as Error).message}`);
        await registry.closeAll();
        process.exit(1);
      }
    };
    apiValidatePromise = validateApiResources();
  }

  await refuseSqliteWorkers();
  await refuseUnsafeMultiInstance();
  const hosted = await hostCommands(opts, registry, loadedApps);
  const earlyWork =
    activeOpenPromise || apiValidatePromise ? Promise.all([activeOpenPromise, apiValidatePromise]).then(() => undefined) : undefined;
  await serveHttp(opts, registry, config, apps, hosted, nothingToOpen, earlyWork);
};
