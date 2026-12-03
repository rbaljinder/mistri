/**
 * First-class automatic API exposure (`api.auto` and `mistri api init`).
 *
 * Derives concrete `resources`, `views`, `commands` and `events` from the App's
 * own schema, role grants, views and commands module — while keeping every
 * single Mistri security and contract guarantee intact:
 * - Every call still goes through bearer authentication, role grants, row
 *   policies and tenant isolation.
 * - Only columns readable by the API roles (and representable by the wire
 *   codec, excluding `hidden` and internal file columns) are projected.
 * - Explicit `api.resources`, `api.views`, `api.commands` and `api.events`
 *   entries always override or extend what `auto` derives.
 */
import { isTenantApp, type AppDef } from '../../shared/app.js';
import { apiTokenRoles, type ApiAutoDef, type AppApiDef } from '../../shared/appApi.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { defineCommands, getCommandEvents, type BusinessCommandRegistry } from '../commands/businessCommands.js';
import { genericWriteOf } from '../commands/genericWriteBrand.js';
import type { ResourceAccess } from '../app/appAccess.js';
import { checkApiCommandCatalog, scopedCommandCatalog } from './apiCommandCatalog.js';
import { defaultAuto, deriveAutoReadExposure, type AutoExposureSkip } from './apiAutoReadExposure.js';

interface AutoExposureOptions {
  readonly commands?: BusinessCommandRegistry;
  readonly evidence?: Parameters<typeof checkApiCommandCatalog>[4];
  readonly accessFor?: (role: string) => ResourceAccess;
  readonly skipResource?: (tableId: string) => string | undefined;
  readonly managedOwnership?: Parameters<typeof scopedCommandCatalog>[4]['managedOwnership'];
}

interface DerivedAutoApi {
  readonly api: AppApiDef;
  readonly skipped: readonly AutoExposureSkip[];
}

/**
 * Derive concrete API exposure from an App, its logical schema, and optional
 * commands registry. Explicit entries on `app.api` always win over derived ones.
 */
export function deriveAutoApi(
  app: AppDef,
  schema: DatabaseSchema,
  options: AutoExposureOptions = {},
  autoOverride?: ApiAutoDef,
): DerivedAutoApi {
  const baseApi = app.api;
  if (!baseApi) throw new Error('Automatic API exposure requires an api declaration.');
  const auto = autoOverride ?? baseApi.auto ?? defaultAuto();
  const excluded = new Set(auto.exclude);
  const roles = apiTokenRoles(baseApi);

  const { resources, views, skipped } = deriveAutoReadExposure(app, schema, options, auto);

  // Commands
  const commands = [...baseApi.commands];
  const seenCommands = new Set(commands.map((c) => c.command.id));
  const registry = options.commands ? defineCommands(options.commands) : undefined;
  if (auto.commands && registry) {
    const roleGrants = roles.map((role) => app.auth?.roles?.[role]).filter((g): g is NonNullable<typeof g> => Boolean(g));
    for (const cmdId of Object.keys(registry).sort()) {
      if (seenCommands.has(cmdId)) continue;
      if (excluded.has(cmdId)) {
        skipped.push({ kind: 'command', name: cmdId, reason: 'excluded by api.auto.exclude' });
        continue;
      }
      const cmd = registry[cmdId];
      if (genericWriteOf(cmd)) continue;
      const ref =
        cmd.target !== undefined
          ? {
              id: cmdId,
              version: cmd.version,
              target: cmd.target,
              ...(cmd.targets === 'many' ? { targets: 'many' as const } : {}),
              input: structuredClone(cmd.fields) as never,
            }
          : {
              id: cmdId,
              version: cmd.version,
              input: structuredClone(cmd.fields) as never,
            };
      if (options.evidence) {
        const probeApi: AppApiDef = {
          ...baseApi,
          resources,
          views,
          commands: [{ command: ref }],
          events: [],
        };
        try {
          const authority = {
            ...options.evidence,
            ...(options.managedOwnership ? { managedOwnership: options.managedOwnership } : {}),
          };
          scopedCommandCatalog(probeApi, app, schema, registry, authority);
          commands.push({ command: ref });
          seenCommands.add(cmdId);
        } catch (error) {
          skipped.push({
            kind: 'command',
            name: cmdId,
            reason: error instanceof Error ? error.message : 'not eligible for API exposure',
          });
        }
      } else {
        // Without live connection evidence (e.g. offline `mistri api init`), include commands granted to an API role.
        const granted = roleGrants.some((g) => g.commands?.includes(cmdId));
        if (granted) {
          commands.push({ command: ref });
          seenCommands.add(cmdId);
        } else {
          skipped.push({ kind: 'command', name: cmdId, reason: 'no API role is granted this command' });
        }
      }
    }
  }

  // Events
  const events = [...baseApi.events];
  const seenEvents = new Set(events);
  if (auto.events && (app.auth?.rows ?? 'all') === 'all' && !isTenantApp(app) && registry) {
    for (const cmd of commands) {
      const commandDef = registry[cmd.command.id];
      if (!commandDef) continue;
      for (const ev of getCommandEvents(commandDef)?.expectation ?? []) {
        if (!ev.name.startsWith('effect.') && !seenEvents.has(ev.name)) {
          events.push(ev.name);
          seenEvents.add(ev.name);
        }
      }
    }
    events.sort();
  }

  return {
    api: {
      ...baseApi,
      resources,
      views,
      commands,
      events,
    },
    skipped,
  };
}

const resolvedCache = new WeakMap<AppDef, WeakMap<DatabaseSchema, AppDef>>();

/**
 * Expand `app.api.auto` (if set) against `schema` and optional `commands`.
 * Returns `app` unchanged when `api.auto` is not set; idempotent when called
 * multiple times on the same `(app, schema)` pair.
 */
export function resolveAutoApi(app: AppDef, schema: DatabaseSchema, options: AutoExposureOptions = {}): AppDef {
  if (!app.api?.auto) return app;
  const cacheable = !options.commands && !options.evidence && !options.accessFor && !options.skipResource && !options.managedOwnership;
  if (cacheable) {
    const hit = resolvedCache.get(app)?.get(schema);
    if (hit) return hit;
  }
  const { api } = deriveAutoApi(app, schema, options);
  const resolved: AppDef = { ...app, api };
  if (cacheable) {
    let bySchema = resolvedCache.get(app);
    if (!bySchema) {
      bySchema = new WeakMap();
      resolvedCache.set(app, bySchema);
    }
    bySchema.set(schema, resolved);
  }
  return resolved;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const propKey = (name: string) => (IDENT.test(name) ? name : JSON.stringify(name));
const quoteList = (items: readonly string[]) =>
  `[${items.map((item) => `'${item.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`).join(', ')}]`;

/** Format a derived API exposure as an idiomatic, copy-pasteable TypeScript `api` block using `expose(...)`. */
export function formatApiInitSnippet(derived: AppApiDef): string {
  const lines: string[] = ['api: {'];
  lines.push(`  version: ${derived.version},`);
  lines.push(`  roles: ${quoteList(derived.roles)},`);
  lines.push(`  integers: '${derived.integers}',`);
  lines.push(`  requestsPerMinute: ${derived.requestsPerMinute},`);
  if (derived.publicSpec) lines.push('  publicSpec: true,');
  if (derived.explorer) lines.push('  explorer: true,');
  if (derived.network) lines.push('  network: true,');
  const resourceNames = Object.keys(derived.resources).sort();
  if (resourceNames.length) {
    lines.push('  resources: {');
    for (const name of resourceNames) {
      const exp = derived.resources[name];
      const opts: string[] = [];
      if (exp.filters.length) opts.push(`filters: ${quoteList(exp.filters)}`);
      if (exp.sorts.length) opts.push(`sorts: ${quoteList(exp.sorts)}`);
      if (exp.create) opts.push('create: true');
      if (exp.update) opts.push('update: true');
      if (exp.delete) opts.push('delete: true');
      const optsStr = opts.length ? `, { ${opts.join(', ')} }` : '';
      lines.push(`    ${propKey(name)}: expose(${quoteList(exp.fields)}${optsStr}),`);
    }
    lines.push('  },');
  }
  if (derived.views.length) {
    lines.push(`  views: ${quoteList(derived.views.map((v) => v.view))},`);
  }
  if (derived.commands.length) {
    lines.push(`  commands: ${quoteList(derived.commands.map((c) => c.command.id))},`);
  }
  if (derived.events.length) {
    lines.push(`  events: ${quoteList(derived.events)},`);
  }
  lines.push('},');
  return lines.join('\n');
}
