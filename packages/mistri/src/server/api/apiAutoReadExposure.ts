/**
 * Leaf read/view/generic-write automatic API exposure (`api.auto`).
 *
 * Kept separate from `apiAutoExposure.ts` (which also probes business commands
 * via `apiCommandCatalog.ts`) so `appRuntimeResources.ts` can resolve read and
 * generic-write auto-exposure without introducing a runtime import cycle.
 */
import { homeSourceOf, isTenantApp, resolveAppAccess, type AppDef } from '../../shared/app.js';
import { apiTokenRoles, type ApiAutoDef, type ApiResourceExposure, type AppApiDef } from '../../shared/appApi.js';
import { primaryKey, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { RESERVED_NAMES } from '@mistriwork/engine/shared/model.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import type { ResourceAccess } from '../app/appAccess.js';
import { apiWriteProblems } from './apiGenericWrites.js';
import { scopedReadCatalog } from './apiReadCatalog.js';
import { apiDialectOf, apiFieldCodec } from './apiValueCodec.js';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;
const SQL_DIALECTS: ReadonlySet<string> = new Set(['sqlite', 'postgres']);

export interface AutoExposureSkip {
  readonly kind: 'resource' | 'view' | 'command';
  readonly name: string;
  readonly reason: string;
}

interface AutoReadExposureOptions {
  readonly commands?: BusinessCommandRegistry;
  readonly accessFor?: (role: string) => ResourceAccess;
  readonly skipResource?: (tableId: string) => string | undefined;
  readonly writableResource?: (tableId: string) => boolean;
}

export function defaultAuto(): ApiAutoDef {
  return { resources: true, writes: true, views: true, commands: true, events: true, exclude: [] };
}

function readableColumnsOf(access: ResourceAccess, tableId: string, allColumns: readonly string[]): Set<string> {
  if (!access.readable.has(tableId)) return new Set();
  const entry = access.fields?.get(tableId);
  if (!entry) return new Set(allColumns);
  return new Set(entry.read);
}

/**
 * Derive concrete `resources` (including eligible generic writes) and `views`
 * from an App and its logical schema. Explicit entries on `app.api` always win.
 */
export function deriveAutoReadExposure(
  app: AppDef,
  schema: DatabaseSchema,
  options: AutoReadExposureOptions = {},
  autoOverride?: ApiAutoDef,
): Readonly<{
  resources: Record<string, ApiResourceExposure>;
  views: AppApiDef['views'];
  skipped: AutoExposureSkip[];
}> {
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
      const probeReadApi: AppApiDef = {
        ...baseApi,
        resources: { [table.id]: exposure },
        views: [],
        commands: [],
        events: [],
      };
      try {
        scopedReadCatalog(probeReadApi, app, schema, accessOf);
      } catch (error) {
        skipped.push({
          kind: 'resource',
          name: table.id,
          reason: error instanceof Error ? error.message : 'not eligible for API exposure',
        });
        continue;
      }
      if (canGenericWrite && (!options.writableResource || options.writableResource(table.id))) {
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

  return { resources, views, skipped };
}

const resolvedReadCache = new WeakMap<AppDef, WeakMap<DatabaseSchema, AppDef>>();

/** Expand read, view, and generic-write `api.auto` declarations without importing command-catalog modules. */
export function resolveAutoReadApi(app: AppDef, schema: DatabaseSchema): AppDef {
  if (!app.api?.auto) return app;
  const hit = resolvedReadCache.get(app)?.get(schema);
  if (hit) return hit;
  const { resources, views } = deriveAutoReadExposure(app, schema);
  const resolved: AppDef = { ...app, api: { ...app.api, resources, views } };
  let bySchema = resolvedReadCache.get(app);
  if (!bySchema) {
    bySchema = new WeakMap();
    resolvedReadCache.set(app, bySchema);
  }
  bySchema.set(schema, resolved);
  return resolved;
}
