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
 *          FK-topological batches, and the receipts of its new records with them
 *          (../receipts/movedInsertReceipts.ts),
 *      (c) verifies exact per-table row counts match between source and target,
 *      (d) atomically flips the shard directory placement to the target shard, and
 *      (e) rolls back cleanly (removing any copied target rows in reverse FK order and
 *          restoring the source directory mapping/status) if any step up to (d) fails.
 *      Once (d) is done the move stands: the tenant is written to on the target, and the
 *      source may be retired, so a failure after it is said and nothing is taken back.
 */
import { createHash } from 'node:crypto';
import { Refusal, type Adapter, type Filter } from '@mistriwork/engine/adapters/adapter.js';
import { primaryKey, tableNamed, type DatabaseSchema, type ForeignKey, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { isShardId } from '@mistriwork/engine/shared/sharding.js';
import { moveInsertReceipts } from '../receipts/movedInsertReceipts.js';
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
  readonly deltaRows?: number;
  readonly sourceChecksum?: string;
  readonly targetChecksum?: string;
}

export interface TenantShardMigrationResult {
  readonly dryRun: boolean;
  readonly mode: 'fenced' | 'online';
  readonly tenantId: string;
  readonly sourceShard: string;
  readonly targetShard: string;
  readonly batchSize: number;
  readonly tables: readonly TenantShardTablePlan[];
  readonly totalRows: number;
  readonly cutover: boolean;
  readonly verified: boolean;
  readonly checksumsVerified?: boolean;
  /** Receipts of new records sent offline, taken with the tenant; absent where it had none. */
  readonly insertReceipts?: number;
  readonly placement?: DirectoryTenantPlacement;
}

export interface TenantWriteFence {
  acquire(tenantId: string, sourceShardId: string): Promise<void>;
  release(tenantId: string, sourceShardId: string): Promise<void>;
}

interface TenantDualWriteHook {
  enable(tenantId: string, targetShardId: string): Promise<void>;
  disable(tenantId: string): Promise<void>;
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
  readonly mode?: 'fenced' | 'online';
  readonly verifyChecksums?: boolean;
  readonly dualWrite?: TenantDualWriteHook;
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

function canonicalRowString(row: Record<string, unknown>, columns: readonly string[]): string {
  const ordered: Record<string, unknown> = {};
  for (const col of [...columns].sort()) {
    const val = row[col];
    ordered[col] = val === undefined ? null : val instanceof Date ? val.toISOString() : val;
  }
  return JSON.stringify(ordered);
}

function rowIdentity(row: Record<string, unknown>, pkColumns: readonly string[], columns: readonly string[]): string {
  if (pkColumns.length) {
    return pkColumns.map((col) => JSON.stringify(row[col] ?? null)).join('\0');
  }
  return canonicalRowString(row, columns);
}

function tableChecksum(rows: readonly Record<string, unknown>[], spec: ResolvedTenantTable): string {
  const hash = createHash('sha256');
  const lines = rows.map((row) => `${rowIdentity(row, spec.pkColumns, spec.columns)}\t${canonicalRowString(row, spec.columns)}`);
  lines.sort();
  for (const line of lines) hash.update(`${line}\n`);
  return hash.digest('hex');
}

function rowValuesOf(row: Record<string, unknown>, columns: readonly string[]): Record<string, string | number | boolean | null> {
  const values: Record<string, string | number | boolean | null> = {};
  for (const col of columns) {
    if (row[col] !== undefined) values[col] = row[col] as string | number | boolean | null;
  }
  return values;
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
  const mode = options.mode ?? 'fenced';
  const verifyChecksums = options.verifyChecksums === true;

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
        mode,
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

    const receipts = moveInsertReceipts(sourceAdapter, targetAdapter, tenantId, targetShardId);
    await receipts.check();

    const originalStatus = currentPlacement.status;
    let statusMarkedMigrating = false;
    let migratingVersion: number | undefined;
    let fenceAcquired = false;
    let dualWriteEnabled = false;
    let targetCommitted = false;
    let moved: TenantShardMigrationResult;
    const targetSchema = await targetAdapter.introspect();
    const targetTableIdByName = new Map<string, string>();
    for (const table of targetSchema.tables) {
      if (!table.isView) targetTableIdByName.set(table.name, table.id);
    }
    const copiedEntries: Array<{
      spec: ResolvedTenantTable;
      targetTableId: string;
      rows: Record<string, unknown>[];
      deltaRows: number;
    }> = [];

    const acquireFence = async () => {
      const migrating = await directory.setTenantStatus(tenantId, 'migrating', currentPlacement.version);
      statusMarkedMigrating = true;
      migratingVersion = migrating?.version;
      if (options.writeFence) {
        await options.writeFence.acquire(tenantId, sourceShardId);
        fenceAcquired = true;
      }
    };

    try {
      if (mode === 'online') {
        if (options.dualWrite) {
          await options.dualWrite.enable(tenantId, targetShardId);
          dualWriteEnabled = true;
        }
      } else {
        // (a) Fenced mode: mark tenant `migrating` in shard directory and acquire write fence before copying.
        await acquireFence();
      }

      // Read all tenant rows per table from source (in FK-topological order).
      for (const spec of orderedTables) {
        const rows = await readAllTenantRows(sourceAdapter, spec, tenantId, batchSize);
        const targetTableId = targetTableIdByName.get(spec.table) ?? spec.tableId;
        copiedEntries.push({ spec, targetTableId, rows, deltaRows: 0 });
      }

      // (b) Copy all tenant rows into target shard transactionally in FK-topological batches.
      await targetAdapter.transaction(async (tx) => {
        for (const entry of copiedEntries) {
          for (let offset = 0; offset < entry.rows.length; offset += batchSize) {
            const chunk = entry.rows.slice(offset, offset + batchSize);
            for (const row of chunk) {
              await tx.insert({ table: entry.targetTableId, values: rowValuesOf(row, entry.spec.columns) });
            }
          }
          await options.onAfterCopyTable?.(entry.spec.table, entry.rows.length);
        }
      });
      targetCommitted = true;

      if (mode === 'online') {
        // Acquire brief cutover fence and apply delta catch-up for writes that landed during initial copy.
        await acquireFence();
        const deltaPlan: Array<{
          entry: (typeof copiedEntries)[number];
          latestSourceRows: Record<string, unknown>[];
          toInsert: Record<string, unknown>[];
          toUpdate: Record<string, unknown>[];
          toDelete: Record<string, unknown>[];
        }> = [];
        for (const entry of copiedEntries) {
          const latestSourceRows = await readAllTenantRows(sourceAdapter, entry.spec, tenantId, batchSize);
          const currentTargetRows = await readAllTenantRows(
            targetAdapter,
            { ...entry.spec, tableId: entry.targetTableId },
            tenantId,
            batchSize,
          );
          const targetById = new Map<string, Record<string, unknown>>();
          for (const r of currentTargetRows) targetById.set(rowIdentity(r, entry.spec.pkColumns, entry.spec.columns), r);
          const sourceById = new Map<string, Record<string, unknown>>();
          const toInsert: Record<string, unknown>[] = [];
          const toUpdate: Record<string, unknown>[] = [];
          for (const r of latestSourceRows) {
            const id = rowIdentity(r, entry.spec.pkColumns, entry.spec.columns);
            sourceById.set(id, r);
            const existing = targetById.get(id);
            if (!existing) toInsert.push(r);
            else if (canonicalRowString(existing, entry.spec.columns) !== canonicalRowString(r, entry.spec.columns)) {
              toUpdate.push(r);
            }
          }
          const toDelete: Record<string, unknown>[] = [];
          for (const [id, r] of targetById) {
            if (!sourceById.has(id)) toDelete.push(r);
          }
          entry.deltaRows = toInsert.length + toUpdate.length + toDelete.length;
          entry.rows = latestSourceRows;
          deltaPlan.push({ entry, latestSourceRows, toInsert, toUpdate, toDelete });
        }
        const hasDeltas = deltaPlan.some((d) => d.toInsert.length || d.toUpdate.length || d.toDelete.length);
        if (hasDeltas) {
          await targetAdapter.transaction(async (tx) => {
            // Inserts and updates in forward FK order
            for (const d of deltaPlan) {
              for (const row of d.toInsert) {
                await tx.insert({ table: d.entry.targetTableId, values: rowValuesOf(row, d.entry.spec.columns) });
              }
              for (const row of d.toUpdate) {
                const key = rowKeyOf(row, d.entry.spec.pkColumns, d.entry.spec.table);
                const values = rowValuesOf(row, d.entry.spec.columns);
                for (const pk of d.entry.spec.pkColumns) delete values[pk];
                await tx.update({ table: d.entry.targetTableId, key, values });
              }
            }
            // Deletes in reverse FK order
            for (const d of [...deltaPlan].reverse()) {
              const deletes = d.entry.spec.selfFkColumn ? [...d.toDelete].reverse() : d.toDelete;
              for (const row of deletes) {
                const key = rowKeyOf(row, d.entry.spec.pkColumns, d.entry.spec.table);
                await tx.remove({ table: d.entry.targetTableId, key });
              }
            }
          });
        }
      }

      // Before the rows are counted, so that a record saved since they were read stops the move rather than losing its receipt.
      const insertReceipts = await receipts.copy();

      // (c) Verify exact per-table row counts (and optional deterministic SHA-256 checksums) match between source and target.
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
        let sourceChecksum: string | undefined;
        let targetChecksum: string | undefined;
        if (verifyChecksums) {
          const sourceRows = await readAllTenantRows(sourceAdapter, entry.spec, tenantId, batchSize);
          const targetRows = await readAllTenantRows(targetAdapter, { ...entry.spec, tableId: entry.targetTableId }, tenantId, batchSize);
          sourceChecksum = tableChecksum(sourceRows, entry.spec);
          targetChecksum = tableChecksum(targetRows, entry.spec);
          if (sourceChecksum !== targetChecksum) {
            throw new Error(
              `Checksum verification failed for table "${entry.spec.table}": source=${sourceChecksum}, target=${targetChecksum}.`,
            );
          }
        }
        verifiedTables.push({
          table: entry.spec.table,
          tenantColumn: entry.spec.tenantColumn,
          rowCount: sourceCount,
          copiedRows: entry.rows.length,
          targetRowCount: targetCount,
          ...(mode === 'online' ? { deltaRows: entry.deltaRows } : {}),
          ...(sourceChecksum ? { sourceChecksum, targetChecksum } : {}),
        });
        verifiedTotal += targetCount;
      }

      await options.onBeforeCutover?.({
        tenantId,
        sourceShard: sourceShardId,
        targetShard: targetShardId,
        tables: verifiedTables,
      });

      // (d) Atomically update the shard directory mapping to the target shard (CAS fenced on migratingVersion).
      const nextStatus = originalStatus === 'suspended' ? 'suspended' : 'active';
      const placement = await directory.moveTenantPlacement(tenantId, targetShardId, nextStatus, migratingVersion);

      moved = Object.freeze({
        dryRun: false,
        mode,
        tenantId,
        sourceShard: sourceShardId,
        targetShard: targetShardId,
        batchSize,
        tables: Object.freeze(verifiedTables),
        totalRows: verifiedTotal,
        cutover: true,
        verified: true,
        ...(verifyChecksums ? { checksumsVerified: true } : {}),
        ...(insertReceipts ? { insertReceipts } : {}),
        placement,
      });
    } catch (error) {
      // (e) Clean rollback: remove copied target rows and restore source directory mapping/status.
      if (dualWriteEnabled) {
        await options.dualWrite!.disable(tenantId).catch(() => {});
      }
      if (targetCommitted && targetAdapter) {
        await deleteCopiedRows(
          targetAdapter,
          copiedEntries.map((entry) => ({
            spec: { ...entry.spec, tableId: entry.targetTableId },
            rows: entry.rows,
          })),
        ).catch(() => {});
      }
      await receipts.undo().catch(() => {});
      if (statusMarkedMigrating) {
        await directory.setTenantStatus(tenantId, originalStatus).catch(() => {});
      }
      if (fenceAcquired) {
        await options.writeFence!.release(tenantId, sourceShardId).catch(() => {});
      }
      throw error;
    }

    // The tenant is on the target from here. Each of these is tried whatever became of the one before it.
    const unfinished: unknown[] = [];
    const attempt = (step: Promise<void>) => step.catch((error: unknown) => void unfinished.push(error));
    if (dualWriteEnabled) await attempt(options.dualWrite!.disable(tenantId));
    if (options.retireSource && sourceAdapter.transaction) {
      await attempt(deleteCopiedRows(sourceAdapter, copiedEntries).then(() => receipts.retire()));
    }
    if (fenceAcquired) await attempt(options.writeFence!.release(tenantId, sourceShardId));
    if (unfinished.length) {
      throw new Error(
        `Tenant "${tenantId}" moved to "${targetShardId}" and is served there, but what follows the move did not finish: ${unfinished
          .map((error) => (error instanceof Error ? error.message : String(error)))
          .join('; ')}`,
        { cause: unfinished[0] },
      );
    }
    return moved;
  } finally {
    if (options.closeShard) {
      if (sourceAdapter) await options.closeShard(sourceShardId, sourceAdapter).catch(() => {});
      if (targetAdapter) await options.closeShard(targetShardId, targetAdapter).catch(() => {});
    }
  }
}
