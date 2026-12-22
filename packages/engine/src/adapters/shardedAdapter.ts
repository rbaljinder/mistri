/**
 * Horizontal `ShardedAdapter`: routes reads, writes, transactions, and
 * scatter-gather queries across `N` physical shard adapters behind one unified
 * `Adapter` contract.
 *
 * Mirrors `createAppSourceAdapter` (vertical split by table name) on the
 * horizontal axis (split by shard key / virtual bucket):
 * - Single-shard reads & writes dispatch directly to one shard with zero
 *   coordinator overhead.
 * - Unsharded tables route to the optional `control` adapter.
 * - Replicated reference tables read from any active shard and refuse runtime
 *   writes (per Mistri's no-custom-fanout-replicator doctrine).
 * - Multi-shard / scatter reads enforce per-table `ScatterPolicy` fail-closed
 *   and delegate to `shardedScatter.ts` (k-way merge + 2-phase partial aggregates).
 * - Cross-shard writes and transactions are refused loudly; single-shard
 *   transactions run atomically via `forShard(shardId)` / `transactionFor(key)`.
 */
import {
  Refusal,
  type Adapter,
  type AggregateRequest,
  type CountItem,
  type CteRequest,
  type DeleteRequest,
  type InsertRequest,
  type QueryRequest,
  type UpdateRequest,
  type WriteTransaction,
} from './adapter.js';
import { findTable, type DatabaseSchema, type TableMeta } from '../shared/schema.js';
import { vbucketOf, type ShardRouter } from '../shared/sharding.js';
import {
  planInsertShard,
  planRecordShard,
  planShardRoute,
  planViewShardRoute,
  type ScatterPolicy,
  type TableShardPlacement,
} from '../shared/shardPlan.js';
import {
  assertScatterAllowed,
  scatterAggregate,
  scatterBreakdown,
  scatterCount,
  scatterQuery,
  scatterView,
  type ShardedTarget,
} from './shardedScatter.js';

import type { PoolRoleStats } from './poolMetrics.js';
import type { RowScope } from '../shared/rowScope.js';
import type { ScopedReads } from './adapter.js';

/** Minimal opt-in lookup directory contract needed by `ShardedAdapter` for `id: 'directory'` tables. */
interface ShardLookupResolver {
  getLookup(resource: string, lookupKey: string): Promise<Readonly<{ readonly shardId: string; readonly vbucket: number }> | undefined>;
  getLookups?(
    resource: string,
    lookupKeys: readonly string[],
  ): Promise<ReadonlyMap<string, Readonly<{ readonly shardId: string; readonly vbucket: number }>>>;
  putLookup?(
    entry: Readonly<{
      readonly resource: string;
      readonly lookupKey: string;
      readonly shardId: string;
      readonly vbucket: number;
      readonly tenantId?: string;
    }>,
  ): Promise<void>;
  removeLookup?(resource: string, lookupKey: string): Promise<boolean>;
}

interface ShardedAdapterOptions {
  readonly router: ShardRouter;
  /** Lazily open (or return) the underlying dialect `Adapter` for `shardId`. */
  readonly openShard: (shardId: string) => Promise<Adapter>;
  /** Optional close callback per opened shard adapter (default calls `adapter.close()`). */
  readonly closeShard?: (shardId: string, adapter: Adapter) => Promise<void>;
  /** Optional coordinator/control adapter hosting `placement: 'unsharded'` tables. */
  readonly control?: Adapter;
  /** Per-table placement declarations (`tableId -> TableShardPlacement`). Unlisted tables default to `unsharded`. */
  readonly placements: Readonly<Record<string, TableShardPlacement>>;
  /** Optional opt-in lookup directory for `id: 'directory'` sharded tables. */
  readonly lookup?: ShardLookupResolver;
  /** Optional hook invoked on `tenant_moved` errors to refresh the `ShardRouter` and invalidate stale lookup entries before a single retry. */
  readonly refreshRoute?: (tenantId?: string) => Promise<ShardRouter | void>;
  /** Default scatter-gather policy when a sharded table omits `scatter`. Defaults to `'refuse'`. */
  readonly defaultScatter?: ScatterPolicy;
  /** Maximum shard count allowed for `scatter: 'bounded'` queries. Defaults to 32. */
  readonly maxBoundedShards?: number;
}

export interface ShardedAdapter extends Adapter {
  readonly router: ShardRouter;
  /** Atomically swap the active `ShardRouter` snapshot (e.g. on control-plane topology change). */
  setRouter(nextRouter: ShardRouter): void;
  /** Lazily open and return the underlying `Adapter` for one physical shard. */
  forShard(shardId: string): Promise<Adapter>;
  /** Run an ACID single-shard transaction anchored to the shard owning `shardKey`. */
  transactionFor<T>(shardKey: string | number, run: (tx: WriteTransaction, shardId: string) => Promise<T>): Promise<T>;
  /** Run a row-scoped ACID single-shard transaction anchored to the shard owning `shardKey`. */
  scopeTransactionFor<T>(
    shardKey: string | number,
    scope: RowScope,
    run: (tx: WriteTransaction, catalog: DatabaseSchema, shardId: string) => Promise<T>,
  ): Promise<T>;
  /** Every shard ID whose adapter has been lazily opened in this process. */
  openedShards(): readonly string[];
}

function isTenantMovedError(error: unknown): error is Error & { readonly code: 'tenant_moved'; readonly tenantId?: string } {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'tenant_moved');
}

export function createShardedAdapter(options: ShardedAdapterOptions): ShardedAdapter {
  let router = options.router;
  const { placements, lookup, defaultScatter = 'refuse', maxBoundedShards } = options;
  const opened = new Map<string, Adapter>();
  const pending = new Map<string, Promise<Adapter>>();
  let cachedSchema: DatabaseSchema | undefined;
  let schemaPromise: Promise<DatabaseSchema> | undefined;
  let nextReadableShard = 0;
  let closed = false;

  const forShard = async (shardId: string): Promise<Adapter> => {
    if (closed) throw new Refusal('Sharded adapter is closed.');
    if (!router.node(shardId)) throw new Refusal(`Unknown shard "${shardId}".`);
    const existing = opened.get(shardId);
    if (existing) return existing;
    let inFlight = pending.get(shardId);
    if (!inFlight) {
      inFlight = (async () => {
        const adapter = await options.openShard(shardId);
        if (closed) {
          await (options.closeShard ? options.closeShard(shardId, adapter) : adapter.close());
          throw new Refusal('Sharded adapter closed while opening shard.');
        }
        opened.set(shardId, adapter);
        return adapter;
      })().finally(() => {
        pending.delete(shardId);
      });
      pending.set(shardId, inFlight);
    }
    return inFlight;
  };

  const controlAdapter = async (): Promise<Adapter> => {
    if (options.control) return options.control;
    const first = router.allShards()[0];
    if (!first) throw new Refusal('Sharded cluster has no configured shards.');
    return forShard(first);
  };

  const anyReadableShard = async (): Promise<Adapter> => {
    const shards = router.allShards();
    if (!shards.length) throw new Refusal('Sharded cluster has no configured shards.');
    const shardId = shards[nextReadableShard++ % shards.length]!;
    return forShard(shardId);
  };

  const ensureSchema = async (): Promise<DatabaseSchema> => {
    if (cachedSchema) return cachedSchema;
    if (!schemaPromise) {
      schemaPromise = (async () => {
        const base = await anyReadableShard();
        const shardSchema = await base.introspect();
        if (!options.control) {
          cachedSchema = shardSchema;
          return cachedSchema;
        }
        const controlSchema = await options.control.introspect();
        const seenTables = new Set(shardSchema.tables.map((t) => t.id));
        const extraTables = controlSchema.tables.filter((t) => !seenTables.has(t.id));
        if (!extraTables.length) {
          cachedSchema = shardSchema;
          return cachedSchema;
        }
        const extraIds = new Set(extraTables.map((t) => t.id));
        const extraFks = controlSchema.foreignKeys.filter((fk) => extraIds.has(fk.from.table) || extraIds.has(fk.to.table));
        cachedSchema = {
          ...shardSchema,
          tables: [...shardSchema.tables, ...extraTables],
          foreignKeys: [...shardSchema.foreignKeys, ...extraFks],
        };
        return cachedSchema;
      })().finally(() => {
        schemaPromise = undefined;
      });
    }
    return schemaPromise;
  };

  const tableOf = async (tableId: string): Promise<TableMeta> => {
    const schema = await ensureSchema();
    const found = findTable(schema, tableId);
    if (!found) throw new Refusal(`Unknown table "${tableId}".`);
    return found;
  };

  const placementOf = (table: TableMeta): TableShardPlacement | undefined => placements[table.id] ?? placements[table.name];

  const assertWritableShard = (shardId: string) => {
    const node = router.node(shardId);
    if (node?.status === 'read_only') {
      throw new Refusal(`Shard "${shardId}" is read-only and does not accept writes.`);
    }
  };

  const resolveTargets = async (table: TableMeta, plan: ReturnType<typeof planShardRoute>): Promise<readonly ShardedTarget[]> => {
    if (plan.kind === 'control') {
      return [{ shardId: '__control__', adapter: await controlAdapter() }];
    }
    if (plan.kind === 'any') {
      const shards = router.allShards();
      const shardId = shards[nextReadableShard++ % shards.length]!;
      return [{ shardId, adapter: await forShard(shardId) }];
    }
    if (plan.kind === 'single') {
      return [{ shardId: plan.shardId, adapter: await forShard(plan.shardId) }];
    }
    if (plan.kind === 'multi') {
      return Promise.all(plan.shardIds.map(async (shardId) => ({ shardId, adapter: await forShard(shardId) })));
    }
    if (plan.kind === 'lookup') {
      if (!lookup) {
        throw new Refusal(`Table "${table.name}" uses directory lookup sharding, but no lookup directory is configured.`);
      }
      const keys = plan.lookupKeys.map((k) => String(k));
      const shardIds = new Set<string>();
      if (keys.length > 1 && lookup.getLookups) {
        const found = await lookup.getLookups(table.id, keys);
        for (const entry of found.values()) shardIds.add(entry.shardId);
      } else {
        const entries = await Promise.all(keys.map((k) => lookup.getLookup(table.id, k)));
        for (const entry of entries) if (entry) shardIds.add(entry.shardId);
      }
      if (!shardIds.size) return [];
      return Promise.all([...shardIds].map(async (shardId) => ({ shardId, adapter: await forShard(shardId) })));
    }
    const placement = placementOf(table);
    const shardKey = placement?.kind === 'sharded' ? placement.key : 'shard_key';
    assertScatterAllowed(table.name, shardKey, plan.shardIds.length, plan.policy, maxBoundedShards);
    return Promise.all(plan.shardIds.map(async (shardId) => ({ shardId, adapter: await forShard(shardId) })));
  };

  const resolveWriteTarget = async (
    table: TableMeta,
    key: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly shardId: string; readonly adapter: Adapter }> => {
    const placement = placementOf(table);
    const plan = planRecordShard(table, placement, key, router);
    if (plan.kind === 'control') return { shardId: '__control__', adapter: await controlAdapter() };
    if (plan.kind === 'reference') {
      throw new Refusal(`Reference table "${table.name}" is read-only at runtime. Update it through migrations or declare it "unsharded".`);
    }
    if (plan.kind === 'single') {
      assertWritableShard(plan.shardId);
      return { shardId: plan.shardId, adapter: await forShard(plan.shardId) };
    }
    if (plan.kind === 'lookup') {
      if (!lookup) throw new Refusal(`Table "${table.name}" requires a lookup directory to route writes.`);
      const found = await lookup.getLookup(table.id, String(plan.lookupKey));
      if (!found) throw new Refusal(`No shard placement found for "${table.name}" key "${String(plan.lookupKey)}".`);
      assertWritableShard(found.shardId);
      return { shardId: found.shardId, adapter: await forShard(found.shardId) };
    }
    throw new Refusal(plan.reason);
  };

  return {
    dialect: 'postgres',
    get router() {
      return router;
    },
    setRouter(nextRouter: ShardRouter) {
      router = nextRouter;
      cachedSchema = undefined;
      for (const [shardId, adapter] of opened) {
        if (!nextRouter.node(shardId)) {
          opened.delete(shardId);
          void Promise.resolve(options.closeShard ? options.closeShard(shardId, adapter) : adapter.close()).catch(() => {});
        }
      }
    },
    forShard,
    openedShards: () => Object.freeze([...opened.keys()]),

    async introspect() {
      return ensureSchema();
    },

    async query(request: QueryRequest) {
      const attempt = async () => {
        const table = await tableOf(request.table);
        const plan = planShardRoute(table, placementOf(table), request.filter, router, defaultScatter);
        const targets = await resolveTargets(table, plan);
        if (!targets.length) {
          return { columns: request.columns ?? table.columns.map((c) => c.name), rows: [], ms: 0, sql: { text: '', params: [] } };
        }
        if (targets.length === 1) return targets[0]!.adapter.query(request);
        return scatterQuery(targets, request);
      };
      try {
        return await attempt();
      } catch (error) {
        if (isTenantMovedError(error) && options.refreshRoute) {
          const next = await options.refreshRoute(error.tenantId);
          if (next) this.setRouter(next);
          return attempt();
        }
        throw error;
      }
    },

    async count(tableId: string, filter?: QueryRequest['filter'], limit?: number) {
      const attempt = async () => {
        const table = await tableOf(tableId);
        const plan = planShardRoute(table, placementOf(table), filter, router, defaultScatter);
        const targets = await resolveTargets(table, plan);
        if (!targets.length) return 0;
        if (targets.length === 1) return targets[0]!.adapter.count(tableId, filter, limit);
        return scatterCount(targets, tableId, filter, limit);
      };
      try {
        return await attempt();
      } catch (error) {
        if (isTenantMovedError(error) && options.refreshRoute) {
          const next = await options.refreshRoute(error.tenantId);
          if (next) this.setRouter(next);
          return attempt();
        }
        throw error;
      }
    },

    async countEach(items: readonly CountItem[], limit?: number) {
      if (items.length <= 1) return Promise.all(items.map((item) => this.count(item.table, item.filter, limit)));
      const resolved = await Promise.all(
        items.map(async (item, index) => {
          const table = await tableOf(item.table);
          const plan = planShardRoute(table, placementOf(table), item.filter, router, defaultScatter);
          const targets = await resolveTargets(table, plan);
          return { index, item, targets };
        }),
      );
      const out = Array.from({ length: items.length }, () => 0);
      const byShard = new Map<string, { adapter: Adapter; indices: number[]; batch: CountItem[] }>();
      const scattered: Promise<void>[] = [];
      for (const entry of resolved) {
        if (!entry.targets.length) continue;
        if (entry.targets.length === 1) {
          const target = entry.targets[0]!;
          let group = byShard.get(target.shardId);
          if (!group) {
            group = { adapter: target.adapter, indices: [], batch: [] };
            byShard.set(target.shardId, group);
          }
          group.indices.push(entry.index);
          group.batch.push(entry.item);
        } else {
          scattered.push(
            scatterCount(entry.targets, entry.item.table, entry.item.filter, limit).then((n) => {
              out[entry.index] = n;
            }),
          );
        }
      }
      const grouped = [...byShard.values()].map(async (group) => {
        if (group.batch.length > 1 && group.adapter.countEach) {
          const counts = await group.adapter.countEach(group.batch, limit);
          group.indices.forEach((idx, i) => {
            out[idx] = counts[i] ?? 0;
          });
        } else {
          const counts = await Promise.all(group.batch.map((item) => group.adapter.count(item.table, item.filter, limit)));
          group.indices.forEach((idx, i) => {
            out[idx] = counts[i] ?? 0;
          });
        }
      });
      await Promise.all([...grouped, ...scattered]);
      return out;
    },

    async estimateCount(tableId: string) {
      const table = await tableOf(tableId);
      const placement = placementOf(table);
      if (!placement || placement.kind === 'unsharded') {
        return (await controlAdapter()).estimateCount?.(tableId);
      }
      if (placement.kind === 'reference') {
        return (await anyReadableShard()).estimateCount?.(tableId);
      }
      const all = router.allShards();
      const cap = maxBoundedShards ?? 32;
      if (all.length > cap) return undefined;
      const estimates = await Promise.all(all.map(async (shardId) => (await forShard(shardId)).estimateCount?.(tableId)));
      if (estimates.some((n) => n === undefined)) return undefined;
      return estimates.reduce<number>((sum, n) => sum + (n ?? 0), 0);
    },

    async runView(view, offset = 0) {
      const table = await tableOf(view.base);
      const plan = planViewShardRoute(table, placementOf(table), view.filter, router, defaultScatter);
      const targets = await resolveTargets(table, plan);
      if (!targets.length) {
        return { columns: [], resolved: [], joins: [], rows: [], ms: 0, sql: { text: '', params: [] } };
      }
      if (targets.length === 1) {
        const adapter = targets[0]!.adapter;
        if (!adapter.runView) throw new Refusal(`Shard "${targets[0]!.shardId}" does not support views.`);
        return adapter.runView(view, offset);
      }
      return scatterView(targets, view, offset);
    },

    async countView(view, limit) {
      const table = await tableOf(view.base);
      const plan = planViewShardRoute(table, placementOf(table), view.filter, router, defaultScatter);
      const targets = await resolveTargets(table, plan);
      if (!targets.length) return 0;
      if (targets.length === 1) {
        const adapter = targets[0]!.adapter;
        if (!adapter.countView) throw new Refusal(`Shard "${targets[0]!.shardId}" does not support view counts.`);
        return adapter.countView(view, limit);
      }
      const counts = await Promise.all(
        targets.map((target) => {
          if (!target.adapter.countView) throw new Refusal(`Shard "${target.shardId}" does not support view counts.`);
          return target.adapter.countView(view, limit);
        }),
      );
      let total = 0;
      for (const n of counts) {
        total += n;
        if (limit !== undefined && total > limit) return limit + 1;
      }
      return total;
    },

    async runBreakdown(breakdown, offset = 0) {
      const table = await tableOf(breakdown.base);
      const placement = placementOf(table);
      const plan = planViewShardRoute(table, placement, breakdown.filter, router, defaultScatter);
      const targets = await resolveTargets(table, plan);
      if (!targets.length) {
        return { columns: [], resolved: [], rows: [], ms: 0, sql: { text: '', params: [] } };
      }
      if (targets.length === 1) {
        const adapter = targets[0]!.adapter;
        if (!adapter.runBreakdown) throw new Refusal(`Shard "${targets[0]!.shardId}" does not support breakdowns.`);
        return adapter.runBreakdown(breakdown, offset);
      }
      return scatterBreakdown(targets, breakdown, offset, placement?.kind === 'sharded' ? placement.key : undefined);
    },

    async countBreakdown(breakdown, limit) {
      const table = await tableOf(breakdown.base);
      const placement = placementOf(table);
      const plan = planViewShardRoute(table, placement, breakdown.filter, router, defaultScatter);
      const targets = await resolveTargets(table, plan);
      if (!targets.length) return 0;
      if (targets.length === 1 && targets[0]!.adapter.countBreakdown) {
        return targets[0]!.adapter.countBreakdown(breakdown, limit);
      }
      const result = await this.runBreakdown!({ ...breakdown, limit: limit ?? 1_000 }, 0);
      return result.rows.length;
    },

    async aggregate(request: AggregateRequest) {
      const table = await tableOf(request.table);
      const placement = placementOf(table);
      const plan = planShardRoute(table, placement, request.filter, router, defaultScatter);
      const targets = await resolveTargets(table, plan);
      if (!targets.length) {
        return { rows: [] };
      }
      if (targets.length === 1) {
        const adapter = targets[0]!.adapter;
        if (!adapter.aggregate) throw new Refusal(`Shard "${targets[0]!.shardId}" does not support aggregates.`);
        return adapter.aggregate(request);
      }
      return scatterAggregate(targets, request, placement?.kind === 'sharded' ? placement.key : undefined);
    },

    async cte(request: CteRequest) {
      const table = await tableOf(request.query.from);
      const placement = placementOf(table);
      if (!placement || placement.kind === 'unsharded') {
        const control = await controlAdapter();
        if (!control.cte) throw new Refusal('Control shard does not support CTE queries.');
        return control.cte(request);
      }
      if (placement.kind === 'reference') {
        const shard = await anyReadableShard();
        if (!shard.cte) throw new Refusal('Shard does not support CTE queries.');
        return shard.cte(request);
      }
      throw new Refusal(
        `Unanchored CTE query on sharded table "${table.name}" cannot span shards. Anchor to one shard via forShard() or filter within one shard.`,
      );
    },

    async insert(request: InsertRequest) {
      const attempt = async () => {
        const table = await tableOf(request.table);
        const placement = placementOf(table);
        const plan = planInsertShard(table, placement, request.values, router);
        if (plan.kind === 'reference') {
          throw new Refusal(
            `Reference table "${table.name}" is read-only at runtime. Update it through migrations or declare it "unsharded".`,
          );
        }
        if (plan.kind === 'unroutable') throw new Refusal(plan.reason);
        if (plan.kind === 'control') {
          const control = await controlAdapter();
          if (!control.insert) throw new Refusal('Control shard is read-only.');
          return control.insert(request);
        }
        assertWritableShard(plan.shardId);
        const shard = await forShard(plan.shardId);
        if (!shard.insert) throw new Refusal(`Shard "${plan.shardId}" is read-only.`);
        const inserted = await shard.insert({ ...request, values: { ...plan.values } as InsertRequest['values'] });
        if (placement?.kind === 'sharded' && placement.id === 'directory' && lookup?.putLookup) {
          const keyValues = Object.values(inserted.key);
          if (keyValues.length === 1) {
            const tenantVal = plan.values[placement.key];
            try {
              await lookup.putLookup({
                resource: table.id,
                lookupKey: String(keyValues[0]),
                shardId: plan.shardId,
                vbucket: plan.vbucket,
                ...(typeof tenantVal === 'string' ? { tenantId: tenantVal } : {}),
              });
            } catch (lookupError) {
              // Compensate shard insert so directory lookup and shard rows stay consistent.
              if (shard.remove) {
                await shard.remove({ table: request.table, key: inserted.key }).catch(() => {});
              }
              throw lookupError;
            }
          }
        }
        return inserted;
      };
      try {
        return await attempt();
      } catch (error) {
        if (isTenantMovedError(error) && options.refreshRoute) {
          const next = await options.refreshRoute(error.tenantId);
          if (next) this.setRouter(next);
          return attempt();
        }
        throw error;
      }
    },

    async update(request: UpdateRequest) {
      const attempt = async () => {
        const table = await tableOf(request.table);
        const { shardId, adapter } = await resolveWriteTarget(table, request.key);
        if (!adapter.update) throw new Refusal(`Shard "${shardId}" is read-only.`);
        const placement = placementOf(table);
        if (placement?.kind === 'sharded' && Object.hasOwn(request.values, placement.key)) {
          const currentKey = request.key[placement.key];
          const proposed = request.values[placement.key];
          if (currentKey === undefined || proposed !== currentKey) {
            throw new Refusal(
              `Cannot change shard key "${placement.key}" on "${table.name}" in place: cross-shard row moves require an explicit workflow.`,
            );
          }
        }
        return adapter.update(request);
      };
      try {
        return await attempt();
      } catch (error) {
        if (isTenantMovedError(error) && options.refreshRoute) {
          const next = await options.refreshRoute(error.tenantId);
          if (next) this.setRouter(next);
          return attempt();
        }
        throw error;
      }
    },

    async remove(request: DeleteRequest) {
      const attempt = async () => {
        const table = await tableOf(request.table);
        const placement = placementOf(table);
        const { shardId, adapter } = await resolveWriteTarget(table, request.key);
        if (!adapter.remove) throw new Refusal(`Shard "${shardId}" is read-only.`);
        const deleted = await adapter.remove(request);
        if (placement?.kind === 'sharded' && placement.id === 'directory' && lookup?.removeLookup) {
          const keyValues = Object.values(request.key);
          if (keyValues.length === 1) {
            const lookupKey = String(keyValues[0]);
            try {
              await lookup.removeLookup(table.id, lookupKey);
            } catch {
              await lookup.removeLookup(table.id, lookupKey).catch(() => {});
            }
          }
        }
        return deleted;
      };
      try {
        return await attempt();
      } catch (error) {
        if (isTenantMovedError(error) && options.refreshRoute) {
          const next = await options.refreshRoute(error.tenantId);
          if (next) this.setRouter(next);
          return attempt();
        }
        throw error;
      }
    },

    async transaction() {
      throw new Refusal(
        'Cannot open an unanchored transaction on a sharded adapter. Use transactionFor(shardKey, run) or forShard(shardId) for single-shard ACID transactions.',
      );
    },

    async transactionFor<T>(shardKey: string | number, run: (tx: WriteTransaction, shardId: string) => Promise<T>): Promise<T> {
      const shardId = router.shardForKey(shardKey);
      assertWritableShard(shardId);
      const shard = await forShard(shardId);
      if (!shard.transaction) throw new Refusal(`Shard "${shardId}" does not support transactions.`);
      return shard.transaction((tx) => run(tx, shardId));
    },

    async scopeTransaction() {
      throw new Refusal(
        'Cannot open an unanchored row-scoped transaction on a sharded adapter. Use scopeTransactionFor(shardKey, scope, run) for single-shard scoped ACID transactions.',
      );
    },

    async scopeTransactionFor<T>(
      shardKey: string | number,
      scope: RowScope,
      run: (tx: WriteTransaction, catalog: DatabaseSchema, shardId: string) => Promise<T>,
    ): Promise<T> {
      const shardId = router.shardForKey(shardKey);
      assertWritableShard(shardId);
      const shard = await forShard(shardId);
      if (!shard.scopeTransaction) throw new Refusal(`Shard "${shardId}" does not support row-scoped transactions.`);
      return shard.scopeTransaction(scope, (tx, catalog) => run(tx, catalog, shardId));
    },

    async scopeReads(scope: RowScope): Promise<ScopedReads> {
      const scopedCache = new Map<string, Promise<ScopedReads>>();
      const scopedFor = (target: ShardedTarget): Promise<ScopedReads> => {
        let existing = scopedCache.get(target.shardId);
        if (!existing) {
          if (!target.adapter.scopeReads) {
            return Promise.reject(new Refusal(`Shard "${target.shardId}" does not support row-scoped reads.`));
          }
          const created = target.adapter.scopeReads(scope).catch((err) => {
            if (scopedCache.get(target.shardId) === created) scopedCache.delete(target.shardId);
            throw err;
          });
          scopedCache.set(target.shardId, created);
          existing = created;
        }
        return existing;
      };
      const scopedTargets = async (targets: readonly ShardedTarget[]): Promise<ShardedTarget[]> =>
        Promise.all(
          targets.map(async (target) => {
            const scoped = await scopedFor(target);
            const bridged: Adapter = {
              dialect: target.adapter.dialect,
              introspect: () => target.adapter.introspect(),
              query: (req) => scoped.query(req),
              count: (t, f, l) => scoped.count(t, f, l),
              runView: (v, o) => scoped.runView(v, o),
              countView: (v, l) => scoped.countView(v, l),
              runBreakdown: (b, o) => scoped.runBreakdown(b, o),
              countBreakdown: (b, l) => scoped.countBreakdown(b, l),
              ...(scoped.aggregate ? { aggregate: (req) => scoped.aggregate!(req) } : {}),
              ...(scoped.cte ? { cte: (req) => scoped.cte!(req) } : {}),
              ...(scoped.countEach ? { countEach: (items, l) => scoped.countEach!(items, l) } : {}),
              close: async () => undefined,
            };
            return { shardId: target.shardId, adapter: bridged };
          }),
        );

      return {
        async query(request) {
          const table = await tableOf(request.table);
          const plan = planShardRoute(table, placementOf(table), request.filter, router, defaultScatter);
          const targets = await scopedTargets(await resolveTargets(table, plan));
          if (!targets.length) {
            return { columns: request.columns ?? table.columns.map((c) => c.name), rows: [], ms: 0, sql: { text: '', params: [] } };
          }
          if (targets.length === 1) return targets[0]!.adapter.query(request);
          return scatterQuery(targets, request);
        },
        async count(tableId, filter, limit) {
          const table = await tableOf(tableId);
          const plan = planShardRoute(table, placementOf(table), filter, router, defaultScatter);
          const targets = await scopedTargets(await resolveTargets(table, plan));
          if (!targets.length) return 0;
          if (targets.length === 1) return targets[0]!.adapter.count(tableId, filter, limit);
          return scatterCount(targets, tableId, filter, limit);
        },
        async runView(view, offset = 0) {
          const table = await tableOf(view.base);
          const plan = planViewShardRoute(table, placementOf(table), view.filter, router, defaultScatter);
          const targets = await scopedTargets(await resolveTargets(table, plan));
          if (!targets.length) return { columns: [], resolved: [], joins: [], rows: [], ms: 0, sql: { text: '', params: [] } };
          if (targets.length === 1) return targets[0]!.adapter.runView!(view, offset);
          return scatterView(targets, view, offset);
        },
        async countView(view, limit) {
          const table = await tableOf(view.base);
          const plan = planViewShardRoute(table, placementOf(table), view.filter, router, defaultScatter);
          const targets = await scopedTargets(await resolveTargets(table, plan));
          if (!targets.length) return 0;
          if (targets.length === 1) return targets[0]!.adapter.countView!(view, limit);
          const counts = await Promise.all(targets.map((t) => t.adapter.countView!(view, limit)));
          let total = 0;
          for (const n of counts) {
            total += n;
            if (limit !== undefined && total > limit) return limit + 1;
          }
          return total;
        },
        async runBreakdown(breakdown, offset = 0) {
          const table = await tableOf(breakdown.base);
          const placement = placementOf(table);
          const plan = planViewShardRoute(table, placement, breakdown.filter, router, defaultScatter);
          const targets = await scopedTargets(await resolveTargets(table, plan));
          if (!targets.length) return { columns: [], resolved: [], rows: [], ms: 0, sql: { text: '', params: [] } };
          if (targets.length === 1) return targets[0]!.adapter.runBreakdown!(breakdown, offset);
          return scatterBreakdown(targets, breakdown, offset, placement?.kind === 'sharded' ? placement.key : undefined);
        },
        async countBreakdown(breakdown, limit) {
          const table = await tableOf(breakdown.base);
          const placement = placementOf(table);
          const plan = planViewShardRoute(table, placement, breakdown.filter, router, defaultScatter);
          const targets = await scopedTargets(await resolveTargets(table, plan));
          if (!targets.length) return 0;
          if (targets.length === 1) return targets[0]!.adapter.countBreakdown!(breakdown, limit);
          const result = await scatterBreakdown(
            targets,
            { ...breakdown, limit: limit ?? 1_000 },
            0,
            placement?.kind === 'sharded' ? placement.key : undefined,
          );
          return result.rows.length;
        },
        async aggregate(request) {
          const table = await tableOf(request.table);
          const placement = placementOf(table);
          const plan = planShardRoute(table, placement, request.filter, router, defaultScatter);
          const targets = await scopedTargets(await resolveTargets(table, plan));
          if (!targets.length) return { rows: [] };
          if (targets.length === 1) {
            if (!targets[0]!.adapter.aggregate) throw new Refusal(`Shard "${targets[0]!.shardId}" does not support scoped aggregates.`);
            return targets[0]!.adapter.aggregate(request);
          }
          return scatterAggregate(targets, request, placement?.kind === 'sharded' ? placement.key : undefined);
        },
      };
    },

    poolStats(): readonly PoolRoleStats[] {
      const stats: PoolRoleStats[] = [];
      if (options.control?.poolStats) stats.push(...options.control.poolStats());
      for (const adapter of opened.values()) {
        if (adapter.poolStats) stats.push(...adapter.poolStats());
      }
      return stats;
    },

    readPoolSaturated(): boolean {
      if (options.control?.readPoolSaturated?.()) return true;
      for (const adapter of opened.values()) {
        if (adapter.readPoolSaturated?.()) return true;
      }
      return false;
    },

    async close() {
      if (closed) return;
      closed = true;
      const entries = [...opened.entries()];
      opened.clear();
      await Promise.allSettled(
        entries.map(([shardId, adapter]) => (options.closeShard ? options.closeShard(shardId, adapter) : adapter.close())),
      );
    },
  };
}

export interface ReconcileShardLookupsResult {
  readonly scanned: number;
  readonly repaired: number;
  readonly shards: number;
}

/**
 * Scan every shard in `adapter.router` for `table` and repair missing or stale
 * directory lookup entries in `lookup`.
 */
export async function reconcileShardLookups(
  adapter: ShardedAdapter,
  options: {
    readonly table: string;
    readonly pkColumn: string;
    readonly shardKeyColumn: string;
    readonly lookup: ShardLookupResolver;
    readonly batchSize?: number;
  },
): Promise<ReconcileShardLookupsResult> {
  if (!options.lookup.putLookup) {
    throw new Refusal('Lookup resolver does not support putLookup() for reconciliation.');
  }
  const batchSize = Math.max(1, Math.min(5_000, Math.floor(options.batchSize ?? 500)));
  const shardIds = adapter.router.allShards();
  let scanned = 0;
  let repaired = 0;
  for (const shardId of shardIds) {
    const shard = await adapter.forShard(shardId);
    let offset = 0;
    for (;;) {
      const page = await shard.query({
        table: options.table,
        columns: [options.pkColumn, options.shardKeyColumn],
        orderBy: [{ column: options.pkColumn, direction: 'asc' }],
        limit: batchSize,
        offset,
      });
      if (!page.rows.length) break;
      const keys = page.rows
        .map((r) => r[options.pkColumn])
        .filter((v): v is string | number => v !== null && v !== undefined)
        .map((v) => String(v));
      const existing = options.lookup.getLookups
        ? await options.lookup.getLookups(options.table, keys)
        : new Map(
            (await Promise.all(keys.map(async (k) => [k, await options.lookup.getLookup(options.table, k)] as const))).filter(
              (pair): pair is readonly [string, { readonly shardId: string; readonly vbucket: number }] => Boolean(pair[1]),
            ),
          );
      for (const row of page.rows) {
        const pk = row[options.pkColumn];
        if (pk === null || pk === undefined) continue;
        scanned += 1;
        const lookupKey = String(pk);
        const shardKey = row[options.shardKeyColumn];
        const current = existing.get(lookupKey);
        if (!current || current.shardId !== shardId) {
          const vbucket = shardKey !== null && shardKey !== undefined ? vbucketOf(String(shardKey), adapter.router.buckets) : 0;
          await options.lookup.putLookup({
            resource: options.table,
            lookupKey,
            shardId,
            vbucket,
            ...(typeof shardKey === 'string' ? { tenantId: shardKey } : {}),
          });
          repaired += 1;
        }
      }
      if (page.rows.length < batchSize) break;
      offset += page.rows.length;
    }
  }
  return Object.freeze({ scanned, repaired, shards: shardIds.length });
}
