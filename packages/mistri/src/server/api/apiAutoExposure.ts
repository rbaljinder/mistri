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
import { homeSourceOf, isTenantApp, resolveAppAccess, type AppDef } from '../../shared/app.js';
import { apiTokenRoles, type ApiAutoDef, type ApiResourceExposure, type AppApiDef } from '../../shared/appApi.js';
import { primaryKey, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { RESERVED_NAMES } from '@mistriwork/engine/shared/model.js';
import { defineCommands, getCommandEvents, type BusinessCommandRegistry } from '../commands/businessCommands.js';
import { genericWriteOf } from '../commands/genericWriteBrand.js';
import type { ResourceAccess } from '../app/appAccess.js';
import { apiWriteProblems } from './apiGenericWrites.js';
import { checkApiCommandCatalog, scopedCommandCatalog } from './apiCommandCatalog.js';
import { scopedReadCatalog } from './apiReadCatalog.js';
import { apiDialectOf, apiFieldCodec } from './apiValueCodec.js';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const SQL_DIALECTS: ReadonlySet<string> = new Set(['sqlite', 'postgres']);

interface AutoExposureOptions {
  readonly commands?: BusinessCommandRegistry;
  readonly evidence?: Parameters<typeof checkApiCommandCatalog>[4];
  readonly accessFor?: (role: string) => ResourceAccess;
  readonly skipResource?: (tableId: string) => string | undefined;
  readonly managedOwnership?: Parameters<typeof scopedCommandCatalog>[4]['managedOwnership'];
}

interface AutoExposureSkip {
  readonly kind: 'resource' | 'view' | 'command';
  readonly name: string;
  readonly reason: string;
}

interface DerivedAutoApi {
  readonly api: AppApiDef;
  readonly skipped: readonly AutoExposureSkip[];
}

function defaultAuto(): ApiAutoDef {
  return { resources: true, writes: true, views: true, commands: true, events: true, exclude: [] };
}

function readableColumnsOf(access: ResourceAccess, tableId: string, allColumns: readonly string[]): Set<string> {
  if (!access.readable.has(tableId)) return new Set();
  const entry = access.fields?.get(tableId);
  if (!entry) return new Set(allColumns);
  return new Set(entry.read);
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
  const accessOf = options.accessFor ?? ((role: string) => resolveAppAccess(app, schema, [role]));
  const grants = roles.map((role) => [role, accessOf(role)] as const);

  const resources: Record<string, ApiResourceExposure> = { ...baseApi.resources };
  const skipped: AutoExposureSkip[] = [];
  const home = homeSourceOf(app);
  const canGenericWrite =
    auto.writes &&
    (app.auth?.rows ?? 'all') === 'all' &&
    !isTenantApp(app) &&
    Object.keys(app.sources ?? {}).length <= 1 &&
    home !== undefined;

  if (auto.resources) {
    for (const table of [...schema.tables].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      if (Object.hasOwn(resources, table.id)) continue;
      if (excluded.has(table.id)) {
        skipped.push({ kind: 'resource', name: table.id, reason: 'excluded by api.auto.exclude' });
        continue;
      }
      if (table.isView) {
        skipped.push({ kind: 'resource', name: table.id, reason: 'SQL view without concrete primary key' });
        continue;
      }
      if (table.id === 'views' || table.id === 'commands' || RESERVED_NAMES.has(table.id) || !IDENTIFIER.test(table.id)) {
        skipped.push({ kind: 'resource', name: table.id, reason: 'reserved or unsupported resource name' });
        continue;
      }
      const externalSkip = options.skipResource?.(table.id);
      if (externalSkip) {
        skipped.push({ kind: 'resource', name: table.id, reason: externalSkip });
        continue;
      }
      const dialect = apiDialectOf(schema, table.id);
      if (!SQL_DIALECTS.has(dialect)) {
        skipped.push({ kind: 'resource', name: table.id, reason: `dialect "${dialect}" is not served by the App API` });
        continue;
      }
      const pk = primaryKey(table);
      if (!pk.length) {
        skipped.push({ kind: 'resource', name: table.id, reason: 'table has no primary key' });
        continue;
      }
      const allCols = table.columns.map((c) => c.name);
      const hidden = new Set(app.resources?.[table.id]?.hidden ?? []);
      const fileCfg = app.resources?.[table.id]?.file;
      const serverFileCols = new Set([fileCfg?.object, fileCfg?.hash].filter((x): x is string => Boolean(x)));

      // Check PK representability, privacy & cursor-order compatibility (non-hidden, non-file, non-nullable, sortable).
      let pkBad: string | undefined;
      for (const pkColName of pk) {
        if (hidden.has(pkColName) || serverFileCols.has(pkColName)) {
          pkBad = `primary key column "${pkColName}" is hidden or a server file column`;
          break;
        }
        const col = table.columns.find((c) => c.name === pkColName);
        if (!col || col.nullable) {
          pkBad = `primary key column "${pkColName}" is nullable`;
          break;
        }
        try {
          const kind = apiFieldCodec({ type: col.type }, dialect, 'decimal-string').kind;
          if (kind === 'date' || kind === 'decimal' || kind === 'timestamp' || kind === 'json') {
            pkBad = `primary key column "${pkColName}" has unsortable API type "${col.type}"`;
            break;
          }
        } catch {
          pkBad = `primary key column "${pkColName}" has unsupported API type "${col.type}"`;
          break;
        }
      }
      if (pkBad) {
        skipped.push({ kind: 'resource', name: table.id, reason: pkBad });
        continue;
      }

      // Eligible API roles that can read this table and its complete primary key.
      const tableReaders = grants
        .map(([role, access]) => ({ role, cols: readableColumnsOf(access, table.id, allCols) }))
        .filter(({ cols }) => cols.size > 0 && pk.every((k) => cols.has(k)));
      if (!tableReaders.length) {
        skipped.push({ kind: 'resource', name: table.id, reason: 'no API role can read this table and its primary key' });
        continue;
      }

      // Intersect readable columns across all API roles that can read this table so every
      // such role remains eligible to call GET /<table> and GET /<table>/{key}.
      const fields: string[] = [];
      const filters: string[] = [];
      const sorts: string[] = [];
      for (const col of table.columns) {
        if (hidden.has(col.name)) continue;
        if (serverFileCols.has(col.name)) continue;
        if (!tableReaders.every(({ cols }) => cols.has(col.name))) continue;
        let kind: string;
        try {
          kind = apiFieldCodec({ type: col.type }, dialect, 'decimal-string').kind;
        } catch {
          continue;
        }
        fields.push(col.name);
        if (kind !== 'decimal' && kind !== 'timestamp' && kind !== 'json') {
          filters.push(col.name);
          if (kind !== 'date') sorts.push(col.name);
        }
      }
      if (!pk.every((k) => fields.includes(k))) {
        skipped.push({ kind: 'resource', name: table.id, reason: 'primary key columns could not all be projected' });
        continue;
      }

      const exposure: ApiResourceExposure = { fields, filters, sorts };
      if (canGenericWrite) {
        for (const verb of ['create', 'update', 'delete'] as const) {
          const probeApp: AppDef = {
            ...app,
            api: {
              ...baseApi,
              resources: { [table.id]: { ...exposure, [verb]: true } },
              views: [],
              commands: [],
              events: [],
            },
          };
          if (apiWriteProblems(probeApp, schema, options.commands).length === 0) {
            exposure[verb] = true;
          }
        }
      }
      resources[table.id] = exposure;
    }
  }

  // Views
  const views = [...baseApi.views];
  const seenViews = new Set(views.map((v) => v.view));
  if (auto.views) {
    for (const viewId of Object.keys(app.views ?? {}).sort()) {
      if (seenViews.has(viewId)) continue;
      if (excluded.has(viewId)) {
        skipped.push({ kind: 'view', name: viewId, reason: 'excluded by api.auto.exclude' });
        continue;
      }
      const view = app.views[viewId];
      if (!view || !('table' in view)) continue;
      if (!Object.hasOwn(resources, view.table)) {
        skipped.push({ kind: 'view', name: viewId, reason: `base resource "${view.table}" is not exposed` });
        continue;
      }
      if (view.totals?.length || view.sorts?.length) {
        skipped.push({ kind: 'view', name: viewId, reason: 'view declares totals or named sorts unsupported by the API' });
        continue;
      }
      const probeApi: AppApiDef = {
        ...baseApi,
        resources: { [view.table]: resources[view.table] },
        views: [{ view: viewId }],
        commands: [],
        events: [],
      };
      try {
        scopedReadCatalog(probeApi, app, schema, accessOf);
        views.push({ view: viewId });
        seenViews.add(viewId);
      } catch (error) {
        skipped.push({ kind: 'view', name: viewId, reason: error instanceof Error ? error.message : 'not eligible for API exposure' });
      }
    }
  }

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
