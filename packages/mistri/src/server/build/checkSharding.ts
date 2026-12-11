/**
 * `mistri check` sharding topology diagnostics: cross-shard foreign keys,
 * sharded/global placement boundary mismatches, and unique indexes omitting
 * the shard key (tenant column).
 *
 * Complements `validateAppSharding` (runtime structural checks) with static
 * schema-level checks wired into `check.ts`:
 *   - `sharding-cross-shard-fk`          (error)   — FK between sharded resources in different shard groups
 *   - `sharding-fk-missing-shard-key`    (warning) — FK between co-located sharded resources omitting the shard key
 *   - `sharding-placement-fk-mismatch`   (error)   — FK crossing a sharded <-> unsharded/global boundary
 *   - `sharding-unique-without-shard-key`(warning) — unique index on a sharded resource omitting its shard key
 */
import { primaryKey, tableNamed, type DatabaseSchema, type ForeignKey, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { TableShardPlacement } from '@mistriwork/engine/shared/shardPlan.js';
import type { AppDef } from '../../shared/appModel.js';

export type ShardingCheckCode =
  | 'sharding-cross-shard-fk'
  | 'sharding-fk-missing-shard-key'
  | 'sharding-placement-fk-mismatch'
  | 'sharding-unique-without-shard-key';

export interface ShardingCheckFinding {
  readonly code: ShardingCheckCode;
  readonly severity: 'error' | 'warning';
  readonly path: string;
  readonly message: string;
  readonly fix: string;
}

export interface ShardingUniqueIndexMeta {
  readonly table: string;
  readonly name?: string;
  readonly columns: readonly string[];
}

type NormalizedPlacement =
  | { readonly kind: 'sharded'; readonly group: string; readonly key: string; readonly id?: string; readonly owner?: string }
  | { readonly kind: 'reference'; readonly owner?: string }
  | { readonly kind: 'global'; readonly owner?: string };

interface ResourceEntry {
  readonly resourceName: string;
  readonly table: TableMeta;
  readonly placement: NormalizedPlacement;
}

function normalizePlacement(
  placement: TableShardPlacement | string | undefined,
  owner: string | undefined,
): NormalizedPlacement | undefined {
  if (typeof placement === 'string') {
    if (placement === 'sharded') return { kind: 'sharded', group: 'default', key: 'tenant_id', owner };
    if (placement === 'reference') return { kind: 'reference', owner };
    if (placement === 'global' || placement === 'unsharded') return { kind: 'global', owner };
    return undefined;
  }
  if (placement) {
    if (placement.kind === 'sharded') {
      return {
        kind: 'sharded',
        group: placement.group,
        key: placement.key,
        ...(placement.id ? { id: placement.id } : {}),
        ...(owner ? { owner } : {}),
      };
    }
    if (placement.kind === 'reference') return { kind: 'reference', ...(owner ? { owner } : {}) };
    if (placement.kind === 'unsharded') return { kind: 'global', ...(owner ? { owner } : {}) };
  }
  if (owner === 'global' || owner === 'platform') return { kind: 'global', owner };
  return undefined;
}

function resolveTableForResource(schema: DatabaseSchema, resourceName: string, physical?: string): TableMeta | undefined {
  if (physical) {
    const byPhysical = tableNamed(schema, physical);
    if (byPhysical) return byPhysical;
  }
  const exact = tableNamed(schema, resourceName);
  if (exact) return exact;
  const dot = resourceName.indexOf('.');
  if (dot >= 0) return tableNamed(schema, resourceName.slice(dot + 1));
  return undefined;
}

function collectForeignKeys(schema: DatabaseSchema): ForeignKey[] {
  const fks: ForeignKey[] = [...schema.foreignKeys];
  const seen = new Set(fks.map((fk) => `${fk.from.table}:${fk.from.columns.join(',')}->${fk.to.table}:${fk.to.columns.join(',')}`));
  for (const table of schema.tables) {
    for (const col of table.columns) {
      if (!col.references) continue;
      const targetTable = tableNamed(schema, col.references.table);
      const toTableId = targetTable?.id ?? col.references.table;
      const sig = `${table.id}:${col.name}->${toTableId}:${col.references.column}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      fks.push({
        name: `${table.name}_${col.name}_fkey`,
        from: { table: table.id, columns: [col.name] },
        to: { table: toTableId, columns: [col.references.column] },
        onDelete: 'no action',
      });
    }
  }
  return fks;
}

function describePlacement(p: NormalizedPlacement): string {
  if (p.kind === 'sharded') return `sharded (group "${p.group}", key "${p.key}")`;
  if (p.kind === 'reference') return 'reference';
  return p.owner === 'global' || p.owner === 'platform' ? `global/unsharded (owner "${p.owner}")` : 'unsharded/global';
}

/**
 * Inspect an App's resource placements and database schema for cross-shard
 * foreign key violations and unique indexes that omit the shard key.
 */
export function shardingFindings(
  app: Pick<AppDef, 'sources' | 'resources'>,
  schema: DatabaseSchema,
  options: { readonly uniqueIndexes?: readonly ShardingUniqueIndexMeta[] } = {},
): ShardingCheckFinding[] {
  const findings: ShardingCheckFinding[] = [];
  const resources = app.resources ?? {};
  const entriesByTableId = new Map<string, ResourceEntry>();
  const entriesByTableName = new Map<string, ResourceEntry>();

  let hasAnySharded = false;
  for (const [resourceName, def] of Object.entries(resources)) {
    const placement = normalizePlacement(def.placement as TableShardPlacement | string | undefined, def.owner);
    if (!placement) continue;
    if (placement.kind === 'sharded') hasAnySharded = true;
    const table = resolveTableForResource(schema, resourceName, def.physical);
    if (!table) continue;
    const entry: ResourceEntry = { resourceName, table, placement };
    entriesByTableId.set(table.id, entry);
    entriesByTableName.set(table.name, entry);
  }

  if (!hasAnySharded) return findings;

  const lookupEntry = (tableRef: string): ResourceEntry | undefined => {
    const direct = entriesByTableId.get(tableRef) ?? entriesByTableName.get(tableRef);
    if (direct) return direct;
    const table = tableNamed(schema, tableRef);
    return table ? (entriesByTableId.get(table.id) ?? entriesByTableName.get(table.name)) : undefined;
  };

  /* ---- 1. Foreign-key placement & co-location diagnostics ---- */
  const foreignKeys = collectForeignKeys(schema);
  for (const fk of foreignKeys) {
    const fromEntry = lookupEntry(fk.from.table);
    const toEntry = lookupEntry(fk.to.table);
    if (!fromEntry || !toEntry) continue;
    if (fromEntry.table.id === toEntry.table.id) continue;

    const fromP = fromEntry.placement;
    const toP = toEntry.placement;
    const fkLabel = `${fromEntry.table.name}(${fk.from.columns.join(', ')}) -> ${toEntry.table.name}(${fk.to.columns.join(', ')})`;

    // Sharded -> Sharded
    if (fromP.kind === 'sharded' && toP.kind === 'sharded') {
      const sameGroup = fromP.group === toP.group;
      const ownerMismatch = Boolean(fromP.owner && toP.owner && fromP.owner !== toP.owner);
      if (!sameGroup || ownerMismatch) {
        findings.push({
          code: 'sharding-cross-shard-fk',
          severity: 'error',
          path: `resources.${fromEntry.resourceName}.placement`,
          message:
            `resources "${fromEntry.resourceName}": foreign key ${fkLabel} references sharded resource "${toEntry.resourceName}" ` +
            `with incompatible sharding (${describePlacement(fromP)} -> ${describePlacement(toP)}).`,
          fix:
            `Co-locate "${fromEntry.resourceName}" and "${toEntry.resourceName}" in the same shard group with a matching shard key, ` +
            `or remove the cross-shard foreign key and enforce referential integrity in a command.`,
        });
        continue;
      }

      // Same group: verify FK carries matching shard key (composite FK or direct shard-key reference).
      const fromHasKey = fk.from.columns.includes(fromP.key);
      const toHasKey = fk.to.columns.includes(toP.key);
      if (!fromHasKey || !toHasKey) {
        findings.push({
          code: 'sharding-fk-missing-shard-key',
          severity: 'warning',
          path: `resources.${fromEntry.resourceName}.placement`,
          message:
            `resources "${fromEntry.resourceName}": foreign key ${fkLabel} between co-located sharded resources omits ` +
            `shard key "${fromP.key}" -> "${toP.key}", which allows cross-tenant references on the same shard and complicates online shard moves.`,
          fix:
            `Use a composite foreign key (${fromP.key}, ${fk.from.columns.join(', ')}) REFERENCES ${toEntry.table.name}(${toP.key}, ${fk.to.columns.join(', ')}) ` +
            `so referential integrity stays bound to one shard key.`,
        });
      }
      continue;
    }

    // Sharded -> Reference is valid (reference tables are replicated onto every shard).
    if (fromP.kind === 'sharded' && toP.kind === 'reference') continue;

    // Sharded <-> Global/Unsharded mismatch across shard boundaries.
    if ((fromP.kind === 'sharded' && toP.kind === 'global') || (fromP.kind === 'global' && toP.kind === 'sharded')) {
      findings.push({
        code: 'sharding-placement-fk-mismatch',
        severity: 'error',
        path: `resources.${fromEntry.resourceName}.placement`,
        message:
          `resources "${fromEntry.resourceName}": foreign key ${fkLabel} crosses shard boundaries ` +
          `(${describePlacement(fromP)} -> ${describePlacement(toP)}).`,
        fix:
          fromP.kind === 'sharded'
            ? `Declare "${toEntry.resourceName}" as placement.kind "reference" (replicated read-only lookup) or co-locate it in group "${fromP.group}", or drop the foreign key.`
            : `Remove the foreign key from global/unsharded "${fromEntry.resourceName}" to sharded "${toEntry.resourceName}", or move "${fromEntry.resourceName}" into shard group "${toP.kind === 'sharded' ? toP.group : 'default'}".`,
      });
    }
  }

  /* ---- 2. Unique indexes omitting shard key on sharded resources ---- */
  const reportedUnique = new Set<string>();
  const recordUniqueFinding = (entry: ResourceEntry, columns: readonly string[], indexName?: string) => {
    if (entry.placement.kind !== 'sharded') return;
    const shardKey = entry.placement.key;
    if (columns.includes(shardKey)) return;
    if (entry.placement.id === 'directory') return;

    const pk = primaryKey(entry.table);
    const selfRoutingPk =
      pk.length === 1 && (entry.placement.id === 'vbucket-int64' || entry.placement.id === 'vbucket-ulid') ? pk[0] : undefined;
    if (columns.length === 1 && columns[0] === selfRoutingPk) return;

    const sig = `${entry.table.id}:${columns.join(',')}`;
    if (reportedUnique.has(sig)) return;
    reportedUnique.add(sig);

    const idxLabel = indexName ? `unique index "${indexName}" on (${columns.join(', ')})` : `unique index on (${columns.join(', ')})`;
    findings.push({
      code: 'sharding-unique-without-shard-key',
      severity: 'warning',
      path: `resources.${entry.resourceName}.placement`,
      message:
        `resources "${entry.resourceName}": ${idxLabel} on sharded table "${entry.table.name}" does not include shard key "${shardKey}"; ` +
        `cross-shard uniqueness cannot be enforced by a single shard.`,
      fix: `Include "${shardKey}" in the unique index — UNIQUE (${shardKey}, ${columns.join(', ')}) — or configure a control-plane lookup directory (id: "directory").`,
    });
  };

  for (const entry of entriesByTableId.values()) {
    if (entry.placement.kind !== 'sharded') continue;
    for (const uniqueCol of entry.table.unique ?? []) {
      recordUniqueFinding(entry, [uniqueCol]);
    }
    for (const pair of entry.table.uniquePairs ?? []) {
      recordUniqueFinding(entry, pair);
    }
  }

  for (const idx of options.uniqueIndexes ?? []) {
    const entry = lookupEntry(idx.table);
    if (!entry) continue;
    recordUniqueFinding(entry, idx.columns, idx.name);
  }

  return findings;
}
