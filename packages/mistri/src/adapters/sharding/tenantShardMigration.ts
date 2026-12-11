/**
 * Online tenant shard migration protocol (`moveTenantShard` and `mistri shard move`).
 *
 * Moves a single tenant's data from its current shard to an active target shard
 * with zero silent data loss:
 *   1. Validates source != target shard and target shard is active in the directory.
 *   2. Discovers tenant-scoped tables (from explicit specs, App resource ownership /
 *      sharded placement, or introspected schema) and orders them FK-topologically
 *      (parents before children, self-FKs ordered parent-before-child).
 *   3. In `--dry-run` mode, returns the deterministic migration plan (ordered tables,
 *      per-table row counts, sourceShard, targetShard) without mutating any state.
 *   4. In live mode:
 *      (a) marks tenant `migrating` in `ShardDirectory` and acquires the optional write fence,
 *      (b) copies all tenant rows into the target shard inside a single transaction in
 *          FK-topological batches,
 *      (c) verifies exact per-table row counts match between source and target,
 *      (d) atomically flips the shard directory placement to the target shard, and
 *      (e) rolls back cleanly (removing any copied target rows in reverse FK order and
 *          restoring the source directory mapping/status) if any step fails.
 */
import { Refusal, type Adapter, type Filter } from '@mistriwork/engine/adapters/adapter.js';
import { primaryKey, tableNamed, type DatabaseSchema, type ForeignKey, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { isShardId } from '@mistriwork/engine/shared/sharding.js';
import type { AppDef } from '../../shared/appModel.js';
import { TenantMovedError, type DirectoryTenantPlacement, type ShardDirectory } from './shardDirectory.js';

const INTERNAL_TABLE_RE = /^(?:__mistri_|_mistri_|sqlite_|mistri_migrations|schema_migrations)/i;
const DEFAULT_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 5_000;

export interface TenantTableSpec {
  readonly table: string;
  readonly tenantColumn: string;
  readonly columns?: readonly string[];
  readonly pkColumns?: readonly string[];
  readonly selfFkColumn?: string;
}

export interface TenantShardTablePlan {
  readonly table: string;
  readonly tenantColumn: string;
  readonly rowCount: number;
  readonly copiedRows?: number;
  readonly targetRowCount?: number;
}

export interface TenantShardMigrationResult {
  readonly dryRun: boolean;
  readonly tenantId: string;
  readonly sourceShard: string;
  readonly targetShard: string;
  readonly batchSize: number;
  readonly tables: readonly TenantShardTablePlan[];
  readonly totalRows: number;
  readonly cutover: boolean;
  readonly verified: boolean;
  readonly placement?: DirectoryTenantPlacement;
}

export interface TenantWriteFence {
  acquire(tenantId: string, sourceShardId: string): Promise<void>;
  release(tenantId: string, sourceShardId: string): Promise<void>;
}

export interface MoveTenantShardOptions {
  readonly directory: ShardDirectory;
  readonly tenantId: string;
  readonly targetShardId: string;
  readonly openShard: (shardId: string) => Promise<Adapter>;
  readonly closeShard?: (shardId: string, adapter: Adapter) => Promise<void>;
  readonly app?: Pick<AppDef, 'resources'>;
  readonly schema?: DatabaseSchema;
  readonly tables?: readonly TenantTableSpec[];
  readonly defaultTenantColumn?: string;
  readonly dryRun?: boolean;
  readonly batchSize?: number;
  readonly retireSource?: boolean;
  readonly writeFence?: TenantWriteFence;
  readonly onBeforeCutover?: (ctx: {
    readonly tenantId: string;
    readonly sourceShard: string;
    readonly targetShard: string;
    readonly tables: readonly TenantShardTablePlan[];
  }) => Promise<void>;
  readonly onAfterCopyTable?: (table: string, copiedRows: number) => Promise<void>;
}

interface ResolvedTenantTable {
  readonly table: string;
  readonly tableId: string;
  readonly tenantColumn: string;
  readonly columns: readonly string[];
  readonly pkColumns: readonly string[];
  readonly selfFkColumn?: string;
}

/**
 * Guard a shard write path against concurrent writes while a tenant is migrating.
 * Rejects cleanly with `TenantMovedError` when the directory marks the tenant
 * `migrating`, or `Refusal` when `closed` or `suspended`.
 */
export async function assertTenantAcceptsWrites(directory: ShardDirectory, tenantId: string): Promise<DirectoryTenantPlacement> {
  const placement = await directory.getTenant(tenantId);
  if (!placement) throw new Refusal(`Unknown tenant "${tenantId}".`);
  if (placement.status === 'migrating') {
    throw new TenantMovedError(
      tenantId,
      placement.shardId,
      `Tenant "${tenantId}" is currently migrating from shard "${placement.shardId}"; concurrent writes are fenced until cutover completes.`,
    );
  }
  if (placement.status !== 'active') {
    throw new Refusal(`Tenant "${tenantId}" is "${placement.status}" and cannot accept writes.`);
  }
  return placement;
}

function tenantFilter(column: string, tenantId: string): Filter {
  return { groups: [[{ column, op: '=', value: tenantId }]] };
}

function topologicalOrder(tableIds: readonly string[], foreignKeys: readonly ForeignKey[]): string[] {
  const idSet = new Set(tableIds);
  const inDegree = new Map<string, number>();
  const children = new Map<string, Set<string>>();
  for (const id of tableIds) {
    inDegree.set(id, 0);
    children.set(id, new Set());
  }

  for (const fk of foreignKeys) {
    if (fk.from.table === fk.to.table) continue;
    if (!idSet.has(fk.from.table) || !idSet.has(fk.to.table)) continue;
    const kids = children.get(fk.to.table)!;
    if (!kids.has(fk.from.table)) {
      kids.add(fk.from.table);
      inDegree.set(fk.from.table, (inDegree.get(fk.from.table) ?? 0) + 1);
    }
  }

  const queue = [...tableIds].filter((id) => (inDegree.get(id) ?? 0) === 0).sort();
  const ordered: string[] = [];
  while (queue.length > 0) {
    const next = queue.shift()!;
    ordered.push(next);
    const kids = [...(children.get(next) ?? [])].sort();
    for (const child of kids) {
      const deg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, deg);
      if (deg === 0) queue.push(child);
    }
    queue.sort();
  }

  for (const id of [...tableIds].sort()) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}

function orderSelfReferencingRows<R extends Record<string, unknown>>(rows: readonly R[], pkColumn: string, selfFkColumn: string): R[] {
  const byPk = new Map<string, R>();
  for (const row of rows) {
    const key = row[pkColumn];
    if (key !== null && key !== undefined) byPk.set(String(key), row);
  }
  const placed = new Set<R>();
  const ordered: R[] = [];
  let remaining = [...rows];
  while (remaining.length > 0) {
    const nextRemaining: R[] = [];
    let progress = false;
    for (const row of remaining) {
      const parentVal = row[selfFkColumn];
      const parentKey = parentVal === null || parentVal === undefined ? null : String(parentVal);
      const selfKey = row[pkColumn] === null || row[pkColumn] === undefined ? null : String(row[pkColumn]);
      const parentRow = parentKey !== null && parentKey !== selfKey ? byPk.get(parentKey) : undefined;
      if (!parentRow || placed.has(parentRow)) {
        placed.add(row);
        ordered.push(row);
        progress = true;
      } else {
        nextRemaining.push(row);
      }
    }
    if (!progress) {
      for (const row of nextRemaining) ordered.push(row);
      break;
    }
    remaining = nextRemaining;
  }
  return ordered;
}

function selfFkForTable(table: TableMeta, foreignKeys: readonly ForeignKey[]): string | undefined {
  for (const fk of foreignKeys) {
    if (fk.from.table === table.id && fk.to.table === table.id && fk.from.columns.length === 1) {
      return fk.from.columns[0];
    }
  }
  for (const col of table.columns) {
    if (col.references && (col.references.table === table.id || col.references.table === table.name)) {
      return col.name;
    }
  }
  return undefined;
}

/**
 * Discover tenant-scoped tables and order them FK-topologically (parents before children).
 */
export function resolveTenantScopedTables(
  schema: DatabaseSchema,
  options: {
    readonly app?: Pick<AppDef, 'resources'>;
    readonly tables?: readonly TenantTableSpec[];
    readonly defaultTenantColumn?: string;
  } = {},
): readonly ResolvedTenantTable[] {
  const defaultTenantColumn = options.defaultTenantColumn ?? 'tenant_id';
  const selected = new Map<string, ResolvedTenantTable>();

  const registerTable = (table: TableMeta, tenantColumn: string, override?: TenantTableSpec) => {
    const colNames = override?.columns?.length ? [...override.columns] : table.columns.map((c) => c.name);
    if (!colNames.includes(tenantColumn)) {
      throw new Error(`Tenant-scoped table "${table.name}" does not have tenant column "${tenantColumn}".`);
    }
    const pkCols = override?.pkColumns?.length ? [...override.pkColumns] : primaryKey(table);
    const selfFk = override?.selfFkColumn ?? selfFkForTable(table, schema.foreignKeys);
    selected.set(table.id, {
      table: table.name,
      tableId: table.id,
      tenantColumn,
      columns: colNames,
      pkColumns: pkCols,
      ...(selfFk ? { selfFkColumn: selfFk } : {}),
    });
  };

  if (options.tables?.length) {
    for (const spec of options.tables) {
      const table = tableNamed(schema, spec.table);
      if (!table) throw new Error(`Unknown table "${spec.table}" in tenant migration spec.`);
      if (table.isView) continue;
      registerTable(table, spec.tenantColumn, spec);
    }
  } else if (options.app?.resources && Object.keys(options.app.resources).length > 0) {
    for (const [resourceName, resource] of Object.entries(options.app.resources)) {
      const placement = resource.placement;
      const isTenantOwned = resource.owner === 'tenant';
      const isSharded = placement?.kind === 'sharded';
      if (!isTenantOwned && !isSharded) continue;
      const physical = resource.physical ?? (resourceName.includes('.') ? resourceName.slice(resourceName.indexOf('.') + 1) : resourceName);
      const table = tableNamed(schema, physical) ?? tableNamed(schema, resourceName);
      if (!table || table.isView) continue;
      const tenantColumn = isSharded ? placement.key : defaultTenantColumn;
      if (!table.columns.some((c) => c.name === tenantColumn)) continue;
      if (!selected.has(table.id)) registerTable(table, tenantColumn);
    }
  } else {
    for (const table of schema.tables) {
      if (table.isView || INTERNAL_TABLE_RE.test(table.name)) continue;
      if (!table.columns.some((c) => c.name === defaultTenantColumn)) continue;
      registerTable(table, defaultTenantColumn);
    }
  }

  const orderedIds = topologicalOrder([...selected.keys()], schema.foreignKeys);
  return Object.freeze(orderedIds.map((id) => selected.get(id)!));
}

async function readAllTenantRows(
  adapter: Adapter,
  spec: ResolvedTenantTable,
  tenantId: string,
  batchSize: number,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const orderBy = spec.pkColumns.length
    ? spec.pkColumns.map((column) => ({ column, direction: 'asc' as const }))
    : [{ column: spec.tenantColumn, direction: 'asc' as const }];
  const filter = tenantFilter(spec.tenantColumn, tenantId);
  let offset = 0;
  for (;;) {
    const page = await adapter.query({
      table: spec.tableId,
      columns: [...spec.columns],
      filter,
      orderBy,
      limit: batchSize,
      offset,
    });
    if (!page.rows.length) break;
    rows.push(...page.rows);
    if (page.rows.length < batchSize) break;
    offset += page.rows.length;
  }
  if (spec.selfFkColumn && spec.pkColumns.length === 1 && rows.length > 1) {
    return orderSelfReferencingRows(rows, spec.pkColumns[0]!, spec.selfFkColumn);
  }
  return rows;
}

function rowKeyOf(row: Record<string, unknown>, pkColumns: readonly string[], tableName: string): Record<string, string | number> {
  if (!pkColumns.length) {
    throw new Error(`Cannot identify primary key on table "${tableName}" for rollback/cleanup.`);
  }
  const key: Record<string, string | number> = {};
  for (const col of pkColumns) {
    const val = row[col];
    if (typeof val !== 'string' && typeof val !== 'number') {
      throw new Error(`Row on "${tableName}" has non-scalar primary key value for "${col}".`);
    }
    key[col] = val;
  }
  return key;
}

async function deleteCopiedRows(
  adapter: Adapter,
  copied: ReadonlyArray<{ readonly spec: ResolvedTenantTable; readonly rows: readonly Record<string, unknown>[] }>,
): Promise<void> {
  if (!copied.some((entry) => entry.rows.length > 0)) return;
  if (!adapter.transaction) {
    throw new Error('Target shard adapter does not support transactions for rollback cleanup.');
  }
  await adapter.transaction(async (tx) => {
    for (const entry of [...copied].reverse()) {
      const orderedDeletes = entry.spec.selfFkColumn ? [...entry.rows].reverse() : entry.rows;
      for (const row of orderedDeletes) {
        const key = rowKeyOf(row, entry.spec.pkColumns, entry.spec.table);
        await tx.remove({ table: entry.spec.tableId, key });
      }
    }
  });
}

/**
 * Move `tenantId` from its current shard to `targetShardId` using a verified,
 * transactional cutover protocol with automatic rollback on failure.
 */
export async function moveTenantShard(options: MoveTenantShardOptions): Promise<TenantShardMigrationResult> {
  const { directory, tenantId, targetShardId } = options;
  if (!tenantId.trim()) throw new RangeError('tenantId must be a non-empty string.');
  if (!isShardId(targetShardId)) throw new RangeError(`Invalid target shard id "${targetShardId}".`);

  const batchSize = Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE)));
  const dryRun = options.dryRun === true;

  const currentPlacement = await directory.getTenant(tenantId);
  if (!currentPlacement) {
    throw new Error(`Unknown tenant "${tenantId}" in shard directory.`);
  }
  if (currentPlacement.status === 'migrating') {
    throw new Error(`Tenant "${tenantId}" is already marked "migrating".`);
  }
  if (currentPlacement.status === 'closed') {
    throw new Error(`Tenant "${tenantId}" is closed and cannot be migrated.`);
  }

  const sourceShardId = currentPlacement.shardId;
  if (sourceShardId === targetShardId) {
    throw new Error(`Tenant "${tenantId}" is already placed on shard "${targetShardId}" (source and target shards must differ).`);
  }

  const shards = await directory.listShards();
  const targetShardNode = shards.find((s) => s.shardId === targetShardId);
  if (!targetShardNode) {
    throw new Error(`Target shard "${targetShardId}" is not registered in the shard directory.`);
  }
  if (targetShardNode.status !== 'active') {
    throw new Error(`Target shard "${targetShardId}" must be active (current status: "${targetShardNode.status}").`);
  }

  let sourceAdapter: Adapter | undefined;
  let targetAdapter: Adapter | undefined;

  try {
    sourceAdapter = await options.openShard(sourceShardId);
    const schema = options.schema ?? (await sourceAdapter.introspect());
    const orderedTables = resolveTenantScopedTables(schema, {
      ...(options.app ? { app: options.app } : {}),
      ...(options.tables ? { tables: options.tables } : {}),
      ...(options.defaultTenantColumn ? { defaultTenantColumn: options.defaultTenantColumn } : {}),
    });

    // Compute pre-move row counts on source shard.
    const plannedTables: TenantShardTablePlan[] = [];
    let totalRows = 0;
    for (const spec of orderedTables) {
      const rowCount = await sourceAdapter.count(spec.tableId, tenantFilter(spec.tenantColumn, tenantId));
      plannedTables.push({ table: spec.table, tenantColumn: spec.tenantColumn, rowCount });
      totalRows += rowCount;
    }

    if (dryRun) {
      return Object.freeze({
        dryRun: true,
        tenantId,
        sourceShard: sourceShardId,
        targetShard: targetShardId,
        batchSize,
        tables: Object.freeze(plannedTables),
        totalRows,
        cutover: false,
        verified: false,
      });
    }

    targetAdapter = await options.openShard(targetShardId);
    if (!targetAdapter.transaction) {
      throw new Error(`Target shard "${targetShardId}" does not support transactions.`);
    }

    const originalStatus = currentPlacement.status;
    let statusMarkedMigrating = false;
    let fenceAcquired = false;
    let targetCommitted = false;
    let directoryFlipped = false;
    const targetSchema = await targetAdapter.introspect();
    const targetTableIdByName = new Map<string, string>();
    for (const table of targetSchema.tables) {
      if (!table.isView) targetTableIdByName.set(table.name, table.id);
    }
    const copiedEntries: Array<{ spec: ResolvedTenantTable; targetTableId: string; rows: Record<string, unknown>[] }> = [];

    try {
      // (a) Mark tenant `migrating` in shard directory and acquire write fence.
      await directory.setTenantStatus(tenantId, 'migrating');
      statusMarkedMigrating = true;
      if (options.writeFence) {
        await options.writeFence.acquire(tenantId, sourceShardId);
        fenceAcquired = true;
      }

      // Read all tenant rows per table from source (in FK-topological order).
      for (const spec of orderedTables) {
        const rows = await readAllTenantRows(sourceAdapter, spec, tenantId, batchSize);
        const targetTableId = targetTableIdByName.get(spec.table) ?? spec.tableId;
        copiedEntries.push({ spec, targetTableId, rows });
      }

      // (b) Copy all tenant rows into target shard transactionally in FK-topological batches.
      await targetAdapter.transaction(async (tx) => {
        for (const entry of copiedEntries) {
          for (let offset = 0; offset < entry.rows.length; offset += batchSize) {
            const chunk = entry.rows.slice(offset, offset + batchSize);
            for (const row of chunk) {
              const values: Record<string, string | number | boolean | null> = {};
              for (const col of entry.spec.columns) {
                if (row[col] !== undefined) values[col] = row[col] as string | number | boolean | null;
              }
              await tx.insert({ table: entry.targetTableId, values });
            }
          }
          await options.onAfterCopyTable?.(entry.spec.table, entry.rows.length);
        }
      });
      targetCommitted = true;

      // (c) Verify exact per-table row counts match between source and target.
      const verifiedTables: TenantShardTablePlan[] = [];
      let verifiedTotal = 0;
      for (const entry of copiedEntries) {
        const filter = tenantFilter(entry.spec.tenantColumn, tenantId);
        const sourceCount = await sourceAdapter.count(entry.spec.tableId, filter);
        const targetCount = await targetAdapter.count(entry.targetTableId, filter);
        if (targetCount !== sourceCount || targetCount !== entry.rows.length) {
          throw new Error(
            `Row count verification failed for table "${entry.spec.table}": source=${sourceCount}, copied=${entry.rows.length}, target=${targetCount}.`,
          );
        }
        verifiedTables.push({
          table: entry.spec.table,
          tenantColumn: entry.spec.tenantColumn,
          rowCount: sourceCount,
          copiedRows: entry.rows.length,
          targetRowCount: targetCount,
        });
        verifiedTotal += targetCount;
      }

      await options.onBeforeCutover?.({
        tenantId,
        sourceShard: sourceShardId,
        targetShard: targetShardId,
        tables: verifiedTables,
      });

      // (d) Atomically update the shard directory mapping to the target shard.
      const nextStatus = originalStatus === 'suspended' ? 'suspended' : 'active';
      const placement = await directory.moveTenantPlacement(tenantId, targetShardId, nextStatus);
      directoryFlipped = true;

      // Optional source retirement once cutover is committed.
      if (options.retireSource && sourceAdapter.transaction) {
        await deleteCopiedRows(sourceAdapter, copiedEntries);
      }

      if (fenceAcquired) {
        await options.writeFence!.release(tenantId, sourceShardId);
        fenceAcquired = false;
      }

      return Object.freeze({
        dryRun: false,
        tenantId,
        sourceShard: sourceShardId,
        targetShard: targetShardId,
        batchSize,
        tables: Object.freeze(verifiedTables),
        totalRows: verifiedTotal,
        cutover: true,
        verified: true,
        placement,
      });
    } catch (error) {
      // (e) Clean rollback: remove copied target rows and restore source directory mapping/status.
      if (targetCommitted && targetAdapter) {
        await deleteCopiedRows(
          targetAdapter,
          copiedEntries.map((entry) => ({
            spec: { ...entry.spec, tableId: entry.targetTableId },
            rows: entry.rows,
          })),
        ).catch(() => {});
      }
      if (directoryFlipped) {
        await directory.moveTenantPlacement(tenantId, sourceShardId, originalStatus).catch(() => {});
      } else if (statusMarkedMigrating) {
        await directory.setTenantStatus(tenantId, originalStatus).catch(() => {});
      }
      if (fenceAcquired) {
        await options.writeFence!.release(tenantId, sourceShardId).catch(() => {});
      }
      throw error;
    }
  } finally {
    if (options.closeShard) {
      if (sourceAdapter) await options.closeShard(sourceShardId, sourceAdapter).catch(() => {});
      if (targetAdapter) await options.closeShard(targetShardId, targetAdapter).catch(() => {});
    }
  }
}
