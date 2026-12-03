/**
 * `mistri api init --app <dir> [--config <file>] [--commands <file>] [--role <role>...] [--no-writes] [--public-spec] [--explorer]`
 *
 * Inspects an App, its database schema, its role grants and its commands module,
 * then prints a ready-to-paste TypeScript `api: { ... }` block using explicit
 * `expose(...)` calls (or notes any skipped resources/views/commands on stderr).
 */
import { resolve } from 'node:path';
import { loadConfig, Registry } from '@mistriwork/engine/server/connections.js';
import { findConfig } from '@mistriwork/engine/server/config/profile.js';
import { CONFIG_SECTIONS } from '../serviceConnections.js';
import { loadApp } from '../app/apps.js';
import { appResourceCatalog } from '../app/appResources.js';
import { appSourceConnections, loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import {
  declaredDates,
  declaredReferences,
  homeSourceOf,
  isTenantApp,
  physicalBindings,
  tenantBusinessApp,
  type AppDef,
} from '../../shared/app.js';
import type { ApiAutoDef, AppApiDef } from '../../shared/appApi.js';
import { deriveAutoApi, formatApiInitSnippet } from '../api/apiAutoExposure.js';
import { resolveTenantAutoApi } from '../tenant/tenantAutoApi.js';
import { loadBusinessCommands } from '../commands/businessCommandLoader.js';
import { loadAppTenantPolicy } from '../policy/appTenantPolicy.js';
import { captureTenantOwnership } from '../tenant/tenantOwnership.js';
import { commandsOf } from '../stores/commandStores.js';

const USAGE =
  'mistri api init --app <dir> [--config <file>] [--commands <file>] [--policy <file>] [--role <role>...] [--no-writes] [--public-spec] [--explorer]';

export async function runApiInit(argv: string[]): Promise<number> {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    console.log(
      `${USAGE}\nInspect an App and its database schema and print a ready-to-paste TypeScript \`api\` declaration using \`expose(...)\`.`,
    );
    return 0;
  }
  let appDir: string | undefined;
  let configPath: string | undefined;
  let commandsFile: string | undefined;
  let policyFile: string | undefined;
  const roles: string[] = [];
  let writes = true;
  let publicSpec = false;
  let explorer = false;
  const nextValue = (i: number): string | undefined => {
    const val = argv[i];
    if (val === undefined || val === '' || val.startsWith('-')) return undefined;
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--app') {
      appDir = nextValue(++i);
      if (!appDir) return refuse(`--app requires a directory: ${USAGE}`);
    } else if (arg.startsWith('--app=')) {
      appDir = arg.slice(6);
      if (!appDir) return refuse(`--app requires a directory: ${USAGE}`);
    } else if (arg === '--config') {
      configPath = nextValue(++i);
      if (!configPath) return refuse(`--config requires a file path: ${USAGE}`);
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice(9);
      if (!configPath) return refuse(`--config requires a file path: ${USAGE}`);
    } else if (arg === '--commands') {
      commandsFile = nextValue(++i);
      if (!commandsFile) return refuse(`--commands requires a file path: ${USAGE}`);
    } else if (arg.startsWith('--commands=')) {
      commandsFile = arg.slice(11);
      if (!commandsFile) return refuse(`--commands requires a file path: ${USAGE}`);
    } else if (arg === '--policy') {
      policyFile = nextValue(++i);
      if (!policyFile) return refuse(`--policy requires a file path: ${USAGE}`);
    } else if (arg.startsWith('--policy=')) {
      policyFile = arg.slice(9);
      if (!policyFile) return refuse(`--policy requires a file path: ${USAGE}`);
    } else if (arg === '--role') {
      const role = nextValue(++i);
      if (!role) return refuse(`--role requires a role name: ${USAGE}`);
      roles.push(role);
    } else if (arg.startsWith('--role=')) {
      const role = arg.slice(7);
      if (!role) return refuse(`--role requires a role name: ${USAGE}`);
      roles.push(role);
    } else if (arg === '--no-writes') writes = false;
    else if (arg === '--public-spec') publicSpec = true;
    else if (arg === '--explorer') explorer = true;
    else return refuse(`unknown option "${arg}"; expected ${USAGE}`);
  }
  if (!appDir) return refuse(`--app is required: ${USAGE}`);
  const resolvedApp = resolve(appDir);
  const registry = new Registry();
  try {
    const loaded = await loadApp(resolvedApp, { lock: 'report' });
    const foundConfig = configPath ? resolve(configPath) : findConfig({ app: resolvedApp })?.path;
    if (!foundConfig) return refuse(`no mistri.json found for ${appDir}; pass --config <file>.`);
    const config = await loadConfig(foundConfig, CONFIG_SECTIONS);
    if (!config) return refuse(`could not read config ${foundConfig}.`);
    for (const connection of config.connections) {
      registry.add({ ...connection, source: 'config' });
    }
    const declaredRoles = Object.keys(loaded.app.auth?.roles ?? {});
    if (!declaredRoles.length) return refuse(`App "${loaded.app.name}" declares no auth.roles; API tokens require roles.`);
    const selectedRoles = [...new Set(roles.length ? roles : loaded.app.api?.roles.length ? loaded.app.api.roles : declaredRoles)];
    for (const role of selectedRoles) {
      if (!declaredRoles.includes(role)) return refuse(`role "${role}" is not declared in auth.roles.`);
    }
    const commands = commandsFile ? await loadBusinessCommands(resolve(commandsFile)) : loaded.commands?.registry;
    const seedApi: AppApiDef = {
      version: loaded.app.api?.version ?? 1,
      roles: selectedRoles,
      integers: loaded.app.api?.integers ?? 'decimal-string',
      requestsPerMinute: loaded.app.api?.requestsPerMinute ?? 120,
      publicSpec: publicSpec || loaded.app.api?.publicSpec === true,
      ...(explorer || loaded.app.api?.explorer ? { explorer: true as const } : {}),
      ...(loaded.app.api?.network ? { network: true as const } : {}),
      resources: {},
      views: [],
      commands: [],
      events: [],
    };
    const auto: ApiAutoDef = { resources: true, writes, views: true, commands: true, events: true, exclude: [] };
    if (isTenantApp(loaded.app)) {
      if (!policyFile) return refuse(`tenant App "${loaded.app.name}" requires --policy <file>: ${USAGE}`);
      const source = homeSourceOf(loaded.app);
      if (!source || !loaded.app.sources) return refuse(`tenant App "${loaded.app.name}" has no default source.`);
      const policy = await loadAppTenantPolicy(resolve(policyFile));
      const entry = appSourceConnections(registry, tenantBusinessApp(loaded.app)).get(source);
      if (!entry) return refuse(`App "${loaded.app.name}" has no matching connection in ${foundConfig}.`);
      const { schema: physical } = await registry.open(entry);
      const catalog = appResourceCatalog(
        physical,
        physicalBindings(loaded.app, source),
        declaredReferences(loaded.app, source),
        declaredDates(loaded.app, source),
      );
      const owned = captureTenantOwnership({
        appId: loaded.app.id,
        source: { id: source, connection: loaded.app.sources[source].connection },
        physicalSchema: physical,
        schema: catalog.schema,
        resources: Object.fromEntries(catalog.schema.tables.map((table) => [table.id, catalog.toPhysical(table.id)])),
        ownership: policy.ownership,
        ...(loaded.app.auth?.tenancy?.profile === undefined ? {} : { profile: loaded.app.auth.tenancy.profile }),
      });
      const probeApp: AppDef = { ...loaded.app, api: { ...seedApi, auto } };
      const resolved = resolveTenantAutoApi(probeApp, owned, commands);
      process.stdout.write(`${formatApiInitSnippet(resolved.api!)}\n`);
      return 0;
    }
    const scope = loaded.app.connection;
    const matches = scope ? registry.list().filter((c) => c.id === scope || c.name === scope) : [];
    const entry = loaded.app.sources
      ? appSourceConnections(registry, loaded.app).get(homeSourceOf(loaded.app)!)!
      : (matches[0]?.id ?? registry.active);
    if (!entry) return refuse(`App "${loaded.app.name}" has no matching connection in ${foundConfig}.`);
    const runtime = await loadAppRuntimeResources(registry, loaded.app, entry, undefined, { deferApiCheck: true });
    const evidence = {
      connectionFor: runtime.connectionFor,
      writableConnection: (id: string) => registry.configOf(id)?.writable === true,
      transactionalConnection: (id: string) => !!commandsOf(runtime.forConnection(id)).commandTransaction,
    };
    const probeApp: AppDef = { ...loaded.app, api: seedApi };
    const { api, skipped } = deriveAutoApi(probeApp, runtime.schema, { ...(commands ? { commands } : {}), evidence }, auto);
    process.stdout.write(`${formatApiInitSnippet(api)}\n`);
    if (skipped.length) {
      process.stderr.write(`# Skipped (${skipped.length}):\n`);
      for (const item of skipped) {
        process.stderr.write(`#   ${item.kind} ${item.name}: ${item.reason}\n`);
      }
    }
    return 0;
  } catch (error) {
    return refuse(error instanceof Error ? error.message : 'could not derive API declaration.');
  } finally {
    await registry.closeAll();
  }
}

function refuse(message: string): number {
  console.error(`mistri: ${message}`);
  return 1;
}
