/**
 * The tenant-scoped, read-only `db` a tenant App's `resolveRows` reads through
 * (`TenantRowsContext.db`): the tenant counterpart of `policyDb.ts`, kept apart
 * because a tenant policy's reads must stay fenced to the admitted tenant,
 * membership scope, and resolution window.
 *
 * Every handle covers only non-platform tables (`rule.kind !== 'platform'`),
 * read-only (`write: []`), and binds lazily on its first query through the
 * caller's `bindReads` (or `bindSupportReads` for support sessions) under
 * `resolveMembershipRows`. Policies that never touch `db` trigger no read or
 * binding. Once `resolveRows` settles, the lifecycle guard flips off in
 * `finally` so any stashed handle refuses further calls.
 */
import { isPromise } from 'node:util/types';
import type { AggregateRequest, CteRequest, Filter, QueryRequest, ScopedReads } from '@mistriwork/engine/adapters/adapter.js';
import { startSpan, withSpan } from '@mistriwork/engine/adapters/telemetry/trace.js';
import { appTime } from '@mistriwork/engine/server/http/clock.js';
import { captureTenantData, denyTenant, denyTenantFor, TenantContextError } from '@mistriwork/engine/server/evidence.js';
import { cteTables } from '@mistriwork/engine/shared/cte.js';
import type { TenantValue } from '@mistriwork/engine/shared/queryOperands.js';
import type { RowScope } from '@mistriwork/engine/shared/rowScope.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { AppDef } from '../../shared/app.js';
import { withMachineStates } from '../../shared/appRollups.js';
import { appZone, readerZone, zoneColumn } from '../../shared/appZone.js';
import { commandCatalog, createCommandDb, zonedCatalog, type CommandCatalog } from '../commands/commandDb.js';
import { inZone } from '../commands/currentZone.js';
import type { TenantRowsContext } from './appTenantPolicy.js';
import type { PolicyDb } from './policyDb.js';

interface TenantPolicyOwnershipView {
  readonly schema: DatabaseSchema;
  readonly ownership: Readonly<Record<string, { readonly kind: 'tenant' | 'global' | 'platform' }>>;
}

interface CachedCatalog {
  readonly names: readonly string[];
  readonly allowed: ReadonlySet<string>;
  readonly plain: CommandCatalog;
  readonly byZone: Map<string, CommandCatalog>;
}

const catalogCache = new WeakMap<TenantPolicyOwnershipView, WeakMap<AppDef, CachedCatalog>>();

function policyCatalogFor(
  ownership: TenantPolicyOwnershipView,
  app: AppDef,
  zone: string | undefined,
): {
  readonly names: readonly string[];
  readonly allowed: ReadonlySet<string>;
  readonly catalog: CommandCatalog;
} {
  let byApp = catalogCache.get(ownership);
  if (!byApp) {
    byApp = new WeakMap();
    catalogCache.set(ownership, byApp);
  }
  let entry = byApp.get(app);
  if (!entry) {
    const schema = withMachineStates(app, ownership.schema);
    const names = Object.freeze(
      schema.tables
        .map((table) => table.id)
        .filter((id) => Object.hasOwn(ownership.ownership, id) && ownership.ownership[id].kind !== 'platform'),
    );
    const plain = commandCatalog(schema, names, (name) => name);
    if (!plain) throw new Error("The tenant row policy's catalog could not be built.");
    entry = { names, allowed: new Set(names), plain, byZone: new Map() };
    byApp.set(app, entry);
  }
  const zoneKey = zone ?? '';
  let catalog = entry.byZone.get(zoneKey);
  if (!catalog) {
    catalog = zonedCatalog(entry.plain, zone);
    if (entry.byZone.size >= 64) entry.byZone.clear();
    entry.byZone.set(zoneKey, catalog);
  }
  return { names: entry.names, allowed: entry.allowed, catalog };
}

interface TenantPolicyDbHandle {
  readonly db: PolicyDb;
  /** True once at least one read was started through `db`. */
  readonly touched: boolean;
  /** Closes the lifecycle guard and drains any in-flight policy reads. */
  close(): Promise<void>;
}

/**
 * Builds a lazy, request-fenced read-only `PolicyDb` for one `resolveRows` call.
 * Only non-platform tables are exposed; the underlying `ScopedReads` is bound on
 * first query via `bind()` so untouched policies pay zero read/bind cost.
 */
export function createTenantPolicyDb(options: {
  readonly app: AppDef;
  readonly ownership: TenantPolicyOwnershipView;
  readonly bind: () => Promise<ScopedReads>;
  readonly zone?: string;
  readonly now?: () => number;
  readonly assertActive?: () => void;
}): TenantPolicyDbHandle {
  const { names, allowed, catalog } = policyCatalogFor(options.ownership, options.app, options.zone);
  let resolving = true;
  let touched = false;
  let bound: Promise<ScopedReads> | undefined;
  const pending = new Set<Promise<unknown>>();

  const assertResolving = (): void => {
    if (!resolving) denyTenant();
    options.assertActive?.();
  };

  const run = <R>(op: (reads: ScopedReads) => Promise<R>): Promise<R> => {
    if (!resolving) return Promise.reject(new TenantContextError());
    try {
      options.assertActive?.();
    } catch (error) {
      return Promise.reject(error);
    }
    touched = true;
    const work = (async () => {
      assertResolving();
      const reads = await (bound ??= options.bind());
      assertResolving();
      const result = await op(reads);
      assertResolving();
      return result;
    })();
    pending.add(work);
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    );
    return work;
  };

  const reader = Object.freeze({
    query: (request: QueryRequest) => {
      if (!allowed.has(request.table)) return Promise.reject(new TenantContextError());
      return run((reads) => reads.query(request));
    },
    count: (table: string, filter?: Filter) => {
      if (!allowed.has(table)) return Promise.reject(new TenantContextError());
      return run((reads) => reads.count(table, filter));
    },
    aggregate: (request: AggregateRequest) => {
      if (!allowed.has(request.table)) return Promise.reject(new TenantContextError());
      return run((reads) => {
        if (!reads.aggregate) return Promise.reject(new Error('Aggregate reads are not supported on this source.'));
        return reads.aggregate(request);
      });
    },
    cte: (request: CteRequest) => {
      const tables = cteTables(request);
      if (!tables.length || tables.some((table) => !allowed.has(table))) return Promise.reject(new TenantContextError());
      return run((reads) => {
        if (!reads.cte) return Promise.reject(new Error('CTE reads are not supported on this source.'));
        return reads.cte(request);
      });
    },
  });

  const db = createCommandDb({
    tx: reader,
    catalog,
    read: names,
    write: [],
    now: () => appTime(options.now ? options.now() : undefined),
  }) as PolicyDb;

  return {
    db,
    get touched() {
      return touched;
    },
    async close() {
      resolving = false;
      if (pending.size) await Promise.allSettled([...pending]);
    },
  };
}

/**
 * Invokes a tenant policy's `resolveRows` inside a `mistri.policy.rows` child span
 * and the tenant/App zone, supplying `{ tenant, db }` and closing the lazy `db`
 * guard as soon as `resolveRows` settles.
 */
export async function resolveTenantPolicyRows<P>(options: {
  readonly app: AppDef;
  readonly ownership: TenantPolicyOwnershipView;
  readonly principal: P;
  readonly tenant: Readonly<Record<string, TenantValue>>;
  readonly bind: () => Promise<ScopedReads>;
  readonly resolveRows: (principal: P, context: TenantRowsContext) => RowScope | Promise<RowScope>;
  readonly now?: () => number;
  readonly assertActive?: () => void;
}): Promise<Readonly<{ rows: RowScope; touched: boolean }>> {
  const named = zoneColumn(options.app.ui);
  const zone = (named?.resource === 'tenant' ? readerZone(options.tenant[named.column]) : undefined) ?? appZone(options.app.ui);
  const handle = createTenantPolicyDb({
    app: options.app,
    ownership: options.ownership,
    bind: options.bind,
    zone,
    ...(options.now ? { now: options.now } : {}),
    ...(options.assertActive ? { assertActive: options.assertActive } : {}),
  });
  const span = startSpan('mistri.policy.rows', { childOnly: true });
  try {
    const returned = withSpan(span, () =>
      inZone(zone, () => options.resolveRows(options.principal, Object.freeze({ tenant: options.tenant, db: handle.db }))),
    );
    // Keep synchronous transfer synchronous: capture plain data before any microtask runs.
    const rows = isPromise(returned)
      ? await (Promise.prototype.then.call(
          returned,
          (result: RowScope) => captureTenantData(result),
          (error: unknown) => denyTenantFor(error),
        ) as Promise<RowScope>)
      : captureTenantData(returned);
    return { rows, touched: handle.touched };
  } finally {
    span.end();
    await handle.close();
  }
}
