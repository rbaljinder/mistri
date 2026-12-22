/**
 * `mistri shard`: PostgreSQL control-plane sharding operator CLI.
 *
 * Subcommands:
 *   - `provision`      — idempotently create `mistri.shard_node`, `mistri.shard_route`, and `store_meta`
 *   - `status`         — inspect registered shards, vbucket ownership, and tenant placements
 *   - `rebalance-plan` — compute a deterministic, non-destructive vbucket & tenant rebalance plan
 *   - `move`           — online tenant shard migration with write fencing, verification, and rollback
 *
 * Zero runtime import cycles: loads the PostgreSQL sharding adapter on demand so
 * CLI argument validation and unit tests with injected directories stay lightweight.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import {
  DEFAULT_SHARD_BUCKETS,
  isBucketCount,
  isShardId,
  type ShardBucketRange,
  type ShardStatus,
  type ShardStrategy,
} from '@mistriwork/engine/shared/sharding.js';
import type {
  DirectoryShardNode,
  DirectoryTenantPlacement,
  ShardDirectory,
  ShardDirectoryBinding,
} from '../../adapters/sharding/shardDirectory.js';
import {
  moveTenantShard,
  type MoveTenantShardOptions,
  type TenantShardMigrationResult,
} from '../../adapters/sharding/tenantShardMigration.js';
import type { AppDef } from '../../shared/appModel.js';

export const SHARD_USAGE = [
  'mistri shard provision --url <postgres-url> [--app-id <id>] [--source-id <id>] [--store-id <id>] [--strategy <directory|hash|range|list>] [--buckets <1..4096>] [--json]',
  'mistri shard status --url <postgres-url> [--json]',
  'mistri shard rebalance-plan --url <postgres-url> [--target-shard <id>] [--json]',
  'mistri shard move --tenant <id> --to <shard> [--url <postgres-url>] [--config <file>] [--from-url <url>] [--to-url <url>] [--tenant-column <col>] [--batch-size <n>] [--mode fenced|online] [--verify-checksums] [--retire-source] [--dry-run] [--json]',
].join('\n');

const HELP = `${SHARD_USAGE}

  Manage and inspect a PostgreSQL shard routing directory.

  Subcommands:
    provision       Idempotently provision shard_node, shard_route, and store_meta
    status          List registered shards, virtual-bucket counts, and tenant placements
    rebalance-plan  Compute a deterministic, non-destructive rebalance plan (no mutations)
    move            Online tenant shard migration (write fence, FK-ordered copy, count/checksum verification, atomic cutover)

  Options:
    --url <postgres-url>  PostgreSQL control-plane connection URL (postgres:// or postgresql://)
    --app-id <id>         Application id for directory binding (provision, default: "default")
    --source-id <id>      Source id for directory binding (provision, default: "control")
    --store-id <id>       Store id for directory binding (provision, default: "shard-directory")
    --strategy <name>     Routing strategy: directory, hash, range, list (provision, default: directory)
    --buckets <1..4096>   Virtual bucket count (provision, default: ${DEFAULT_SHARD_BUCKETS})
    --target-shard <id>   Focus proposed moves toward this active shard (rebalance-plan)
    --tenant <id>         Tenant id to migrate (move)
    --to <shard>          Active target shard id (move)
    --mode <fenced|online> Migration cutover mode: fenced (default) or online delta catch-up (move)
    --verify-checksums    Verify deterministic per-table SHA-256 row checksums before cutover (move)
    --retire-source       Delete migrated tenant rows from source shard after verified cutover (move)
    --dry-run             Compute migration plan and row counts without mutating data (move)
    --batch-size <n>      Rows copied per batch, 1..5000 (move, default: 500)
    --config <file>       mistri.json containing shard node connection URLs (move)
    --from-url <url>      Explicit source shard connection URL (move)
    --to-url <url>        Explicit target shard connection URL (move)
    --tenant-column <col> Tenant ownership column name when not using App metadata (move, default: tenant_id)
    --json                Emit machine-readable JSON output

Exit codes: 0 ok, 1 runtime error, 2 invalid arguments.`;

const STRATEGIES = new Set<ShardStrategy>(['directory', 'hash', 'range', 'list']);
const isPostgresUrl = (value: string): boolean => /^postgres(?:ql)?:\/\/\S+/i.test(value);

export interface ShardCommandDeps {
  readonly provisionDirectory?: (
    url: string,
    binding: ShardDirectoryBinding,
  ) => Promise<Readonly<{ version: number; provisioned: boolean }>>;
  readonly openDirectory?: (url: string) => Promise<ShardDirectory>;
  readonly openShard?: (shardId: string) => Promise<Adapter>;
  readonly closeShard?: (shardId: string, adapter: Adapter) => Promise<void>;
  readonly app?: Pick<AppDef, 'resources'>;
  readonly writeFence?: MoveTenantShardOptions['writeFence'];
  readonly onBeforeCutover?: MoveTenantShardOptions['onBeforeCutover'];
  readonly writeError?: (line: string) => void;
}

interface ShardStatusEntry {
  readonly shardId: string;
  readonly label: string;
  readonly status: ShardStatus;
  readonly weight: number;
  readonly vbuckets: number;
  readonly bucketRanges: readonly ShardBucketRange[];
  readonly tenantCount: number;
  readonly activeTenantCount: number;
  readonly tenants: readonly {
    readonly tenantId: string;
    readonly status: DirectoryTenantPlacement['status'];
    readonly displayName: string | null;
    readonly version: number;
  }[];
}

interface ShardStatusReport {
  readonly command: 'status';
  readonly strategy: ShardStrategy;
  readonly totalBuckets: number;
  readonly shardCount: number;
  readonly activeShards: number;
  readonly totalTenants: number;
  readonly activeTenants: number;
  readonly shards: readonly ShardStatusEntry[];
}

interface SkewMetrics {
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly spread: number;
  readonly ratio: number | null;
}

interface ProposedTenantMove {
  readonly tenantId: string;
  readonly fromShardId: string;
  readonly toShardId: string;
  readonly reason: 'drain' | 'rebalance' | 'target-shard';
}

interface ProposedVbucketMove {
  readonly range: ShardBucketRange;
  readonly count: number;
  readonly fromShardId: string;
  readonly toShardId: string;
  readonly reason: 'drain' | 'rebalance' | 'target-shard';
}

interface ShardRebalancePlan {
  readonly command: 'rebalance-plan';
  readonly dryRun: true;
  readonly strategy: ShardStrategy;
  readonly totalBuckets: number;
  readonly targetShard: string | null;
  readonly tenantSkew: SkewMetrics;
  readonly vbucketSkew: SkewMetrics;
  readonly balanced: boolean;
  readonly shards: readonly {
    readonly shardId: string;
    readonly status: ShardStatus;
    readonly weight: number;
    readonly currentTenants: number;
    readonly targetTenants: number;
    readonly currentVbuckets: number;
    readonly targetVbuckets: number;
  }[];
  readonly tenantMoves: readonly ProposedTenantMove[];
  readonly vbucketMoves: readonly ProposedVbucketMove[];
}

function countRanges(ranges: readonly ShardBucketRange[]): number {
  let total = 0;
  for (const [start, end] of ranges) total += end - start + 1;
  return total;
}

function rangesFromRouter(
  shardIds: readonly string[],
  buckets: number,
  shardForBucket: (b: number) => string,
): Map<string, ShardBucketRange[]> {
  const byShard = new Map<string, ShardBucketRange[]>();
  for (const id of shardIds) byShard.set(id, []);
  let runShard: string | undefined;
  let runStart = 0;
  for (let b = 0; b < buckets; b++) {
    let owner: string | undefined;
    try {
      owner = shardForBucket(b);
    } catch {
      owner = undefined;
    }
    if (owner !== runShard) {
      if (runShard !== undefined) byShard.get(runShard)?.push([runStart, b - 1]);
      runShard = owner;
      runStart = b;
    }
  }
  if (runShard !== undefined) byShard.get(runShard)?.push([runStart, buckets - 1]);
  return byShard;
}

function computeSkew(values: readonly number[]): SkewMetrics {
  if (!values.length) return { min: 0, max: 0, mean: 0, spread: 0, ratio: 1 };
  let min = values[0]!;
  let max = values[0]!;
  let sum = 0;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  const mean = Number((sum / values.length).toFixed(2));
  const spread = max - min;
  const ratio = max === 0 ? 1 : min === 0 ? null : Number((max / min).toFixed(2));
  return { min, max, mean, spread, ratio };
}

/**
 * Deterministic largest-remainder (Hamilton) apportionment across eligible shards
 * weighted by `weight`, summing exactly to `total`. Ties break by ascending `shardId`.
 */
function apportionWeighted(shards: readonly DirectoryShardNode[], total: number): Map<string, number> {
  const targets = new Map<string, number>();
  const eligible = shards.filter((s) => s.status === 'active' && s.weight > 0).sort((a, b) => a.shardId.localeCompare(b.shardId));
  for (const s of shards) targets.set(s.shardId, 0);
  if (!eligible.length || total <= 0) return targets;

  const weightSum = eligible.reduce((acc, s) => acc + s.weight, 0);
  const quotas = eligible.map((s) => {
    const exact = (total * s.weight) / weightSum;
    const floor = Math.floor(exact);
    return { shardId: s.shardId, floor, remainder: exact - floor };
  });

  let assigned = 0;
  for (const q of quotas) {
    targets.set(q.shardId, q.floor);
    assigned += q.floor;
  }
  const leftover = total - assigned;
  quotas.sort((a, b) => b.remainder - a.remainder || a.shardId.localeCompare(b.shardId));
  for (let i = 0; i < leftover; i++) {
    const pick = quotas[i]!;
    targets.set(pick.shardId, targets.get(pick.shardId)! + 1);
  }
  return targets;
}

async function buildStatusReport(directory: ShardDirectory): Promise<ShardStatusReport> {
  const shards = [...(await directory.listShards())].sort((a, b) => a.shardId.localeCompare(b.shardId));
  const tenants = directory.listTenants ? [...(await directory.listTenants())] : [];
  tenants.sort((a, b) => a.tenantId.localeCompare(b.tenantId));

  let strategy: ShardStrategy = 'directory';
  let totalBuckets = DEFAULT_SHARD_BUCKETS;
  let derivedRanges = new Map<string, ShardBucketRange[]>();

  if (shards.length > 0) {
    try {
      const router = await directory.router();
      strategy = router.strategy;
      totalBuckets = router.buckets;
      if (strategy === 'hash' || strategy === 'directory') {
        derivedRanges = rangesFromRouter(
          shards.map((s) => s.shardId),
          router.buckets,
          (b) => router.shardForBucket(b),
        );
      }
    } catch {
      /* Partial or non-bucket topology: fall back to declared bucket ranges on nodes. */
    }
  }

  const tenantsByShard = new Map<string, DirectoryTenantPlacement[]>();
  for (const s of shards) tenantsByShard.set(s.shardId, []);
  for (const t of tenants) {
    const list = tenantsByShard.get(t.shardId);
    if (list) list.push(t);
    else tenantsByShard.set(t.shardId, [t]);
  }

  const entries: ShardStatusEntry[] = shards.map((node) => {
    const bucketRanges = node.buckets ? [...node.buckets] : (derivedRanges.get(node.shardId) ?? []);
    const assigned = tenantsByShard.get(node.shardId) ?? [];
    const active = assigned.filter((t) => t.status !== 'closed');
    return {
      shardId: node.shardId,
      label: node.label,
      status: node.status,
      weight: node.weight,
      vbuckets: countRanges(bucketRanges),
      bucketRanges,
      tenantCount: assigned.length,
      activeTenantCount: active.length,
      tenants: assigned.map((t) => ({
        tenantId: t.tenantId,
        status: t.status,
        displayName: t.displayName,
        version: t.version,
      })),
    };
  });

  const activeTenants = tenants.filter((t) => t.status !== 'closed').length;
  return {
    command: 'status',
    strategy,
    totalBuckets,
    shardCount: shards.length,
    activeShards: shards.filter((s) => s.status === 'active').length,
    totalTenants: tenants.length,
    activeTenants,
    shards: entries,
  };
}

function takeTailBuckets(ranges: ShardBucketRange[], count: number): ShardBucketRange[] {
  const taken: ShardBucketRange[] = [];
  let remaining = count;
  while (remaining > 0 && ranges.length > 0) {
    const last = ranges[ranges.length - 1]!;
    const span = last[1] - last[0] + 1;
    if (span <= remaining) {
      taken.push([last[0], last[1]]);
      ranges.pop();
      remaining -= span;
    } else {
      const splitStart = last[1] - remaining + 1;
      taken.push([splitStart, last[1]]);
      ranges[ranges.length - 1] = [last[0], splitStart - 1];
      remaining = 0;
    }
  }
  return taken.reverse();
}

async function buildRebalancePlan(directory: ShardDirectory, targetShardId?: string): Promise<ShardRebalancePlan> {
  const status = await buildStatusReport(directory);
  const rawShards = [...(await directory.listShards())].sort((a, b) => a.shardId.localeCompare(b.shardId));
  const rawTenants = (directory.listTenants ? [...(await directory.listTenants())] : [])
    .filter((t) => t.status !== 'closed')
    .sort((a, b) => a.tenantId.localeCompare(b.tenantId));

  const targetTenantsMap = apportionWeighted(rawShards, rawTenants.length);
  const totalAssignedVbuckets = status.shards.reduce((acc, s) => acc + s.vbuckets, 0);
  const targetVbucketsMap = apportionWeighted(rawShards, totalAssignedVbuckets);

  const activeReceivers = rawShards
    .filter((s) => s.status === 'active' && s.weight > 0)
    .map((s) => s.shardId)
    .sort();
  const allowedReceivers = targetShardId ? activeReceivers.filter((id) => id === targetShardId) : activeReceivers;

  /* ---- 1. Deterministic tenant placement moves (non-destructive) ---- */
  const shardTenants = new Map<string, string[]>();
  const statusByShard = new Map<string, ShardStatus>();
  for (const s of rawShards) {
    shardTenants.set(s.shardId, []);
    statusByShard.set(s.shardId, s.status);
  }
  for (const t of rawTenants) {
    shardTenants.get(t.shardId)?.push(t.tenantId);
  }

  const tenantMoves: ProposedTenantMove[] = [];
  const workingTenantCounts = new Map<string, number>();
  for (const s of rawShards) workingTenantCounts.set(s.shardId, shardTenants.get(s.shardId)!.length);

  // Move tenants off draining shards first, then off overloaded active/read_only shards.
  const donorOrder = (): string[] =>
    rawShards
      .filter((s) => {
        const cur = workingTenantCounts.get(s.shardId)!;
        const tgt = targetTenantsMap.get(s.shardId)!;
        return cur > tgt && s.shardId !== targetShardId;
      })
      .sort((a, b) => {
        const aDrain = a.status === 'draining' ? 0 : 1;
        const bDrain = b.status === 'draining' ? 0 : 1;
        if (aDrain !== bDrain) return aDrain - bDrain;
        const aSurplus = workingTenantCounts.get(a.shardId)! - targetTenantsMap.get(a.shardId)!;
        const bSurplus = workingTenantCounts.get(b.shardId)! - targetTenantsMap.get(b.shardId)!;
        return bSurplus - aSurplus || a.shardId.localeCompare(b.shardId);
      })
      .map((s) => s.shardId);

  const pickReceiver = (): string | undefined => {
    const deficits = allowedReceivers
      .map((id) => ({ id, deficit: targetTenantsMap.get(id)! - workingTenantCounts.get(id)! }))
      .filter((r) => r.deficit > 0)
      .sort((a, b) => b.deficit - a.deficit || a.id.localeCompare(b.id));
    return deficits[0]?.id;
  };

  for (;;) {
    const receiver = pickReceiver();
    if (!receiver) break;
    const donors = donorOrder();
    if (!donors.length) break;
    const donor = donors[0]!;
    const donorQueue = shardTenants.get(donor)!;
    const tenantId = donorQueue.shift();
    if (!tenantId) break;
    workingTenantCounts.set(donor, workingTenantCounts.get(donor)! - 1);
    workingTenantCounts.set(receiver, workingTenantCounts.get(receiver)! + 1);
    const reason: ProposedTenantMove['reason'] =
      statusByShard.get(donor) === 'draining' ? 'drain' : targetShardId ? 'target-shard' : 'rebalance';
    tenantMoves.push({ tenantId, fromShardId: donor, toShardId: receiver, reason });
  }

  /* ---- 2. Deterministic vbucket range moves (non-destructive) ---- */
  const workingRanges = new Map<string, ShardBucketRange[]>();
  const workingVbucketCounts = new Map<string, number>();
  for (const s of status.shards) {
    workingRanges.set(
      s.shardId,
      s.bucketRanges.map(([a, b]) => [a, b] as ShardBucketRange),
    );
    workingVbucketCounts.set(s.shardId, s.vbuckets);
  }

  const vbucketMoves: ProposedVbucketMove[] = [];
  for (;;) {
    const receiver = allowedReceivers
      .map((id) => ({ id, deficit: targetVbucketsMap.get(id)! - (workingVbucketCounts.get(id) ?? 0) }))
      .filter((r) => r.deficit > 0)
      .sort((a, b) => b.deficit - a.deficit || a.id.localeCompare(b.id))[0];
    if (!receiver) break;

    const donor = rawShards
      .map((s) => ({
        id: s.shardId,
        draining: s.status === 'draining' ? 0 : 1,
        surplus: (workingVbucketCounts.get(s.shardId) ?? 0) - targetVbucketsMap.get(s.shardId)!,
      }))
      .filter((d) => d.surplus > 0 && d.id !== targetShardId)
      .sort((a, b) => a.draining - b.draining || b.surplus - a.surplus || a.id.localeCompare(b.id))[0];
    if (!donor) break;

    const moveCount = Math.min(donor.surplus, receiver.deficit);
    const movedRanges = takeTailBuckets(workingRanges.get(donor.id)!, moveCount);
    if (!movedRanges.length) break;
    const actualMoved = countRanges(movedRanges);
    workingVbucketCounts.set(donor.id, workingVbucketCounts.get(donor.id)! - actualMoved);
    workingVbucketCounts.set(receiver.id, workingVbucketCounts.get(receiver.id)! + actualMoved);
    const reason: ProposedVbucketMove['reason'] =
      statusByShard.get(donor.id) === 'draining' ? 'drain' : targetShardId ? 'target-shard' : 'rebalance';
    for (const range of movedRanges) {
      vbucketMoves.push({
        range,
        count: range[1] - range[0] + 1,
        fromShardId: donor.id,
        toShardId: receiver.id,
        reason,
      });
    }
  }

  const activeShardEntries = status.shards.filter((s) => s.status === 'active');
  const tenantSkew = computeSkew(activeShardEntries.map((s) => s.activeTenantCount));
  const vbucketSkew = computeSkew(activeShardEntries.map((s) => s.vbuckets));

  return {
    command: 'rebalance-plan',
    dryRun: true,
    strategy: status.strategy,
    totalBuckets: status.totalBuckets,
    targetShard: targetShardId ?? null,
    tenantSkew,
    vbucketSkew,
    balanced: tenantMoves.length === 0 && vbucketMoves.length === 0,
    shards: status.shards.map((s) => ({
      shardId: s.shardId,
      status: s.status,
      weight: s.weight,
      currentTenants: s.activeTenantCount,
      targetTenants: targetTenantsMap.get(s.shardId) ?? 0,
      currentVbuckets: s.vbuckets,
      targetVbuckets: targetVbucketsMap.get(s.shardId) ?? 0,
    })),
    tenantMoves,
    vbucketMoves,
  };
}

function formatStatus(report: ShardStatusReport): string {
  const lines = [
    `Shard directory (${report.strategy}, ${report.totalBuckets} vbuckets): ${report.shardCount} shards (${report.activeShards} active), ${report.activeTenants}/${report.totalTenants} active tenants`,
  ];
  if (!report.shards.length) {
    lines.push('  (no shards registered)');
    return lines.join('\n');
  }
  for (const s of report.shards) {
    const ranges = s.bucketRanges.length ? s.bucketRanges.map(([a, b]) => `${a}..${b}`).join(',') : 'none';
    const tenantIds = s.tenants.length ? ` [${s.tenants.map((t) => `${t.tenantId}:${t.status}`).join(', ')}]` : '';
    lines.push(
      `  ${s.shardId} (${s.status}, weight=${s.weight}, label="${s.label}"): vbuckets=${s.vbuckets} (${ranges}), tenants=${s.activeTenantCount}/${s.tenantCount}${tenantIds}`,
    );
  }
  return lines.join('\n');
}

function formatRebalancePlan(plan: ShardRebalancePlan): string {
  const targetNote = plan.targetShard ? `, target-shard=${plan.targetShard}` : '';
  const lines = [
    `Rebalance plan (dry-run, ${plan.strategy}${targetNote}): ${plan.balanced ? 'already balanced' : `${plan.tenantMoves.length} tenant moves, ${plan.vbucketMoves.length} vbucket moves`}`,
    `  Tenant skew:  min=${plan.tenantSkew.min} max=${plan.tenantSkew.max} mean=${plan.tenantSkew.mean} spread=${plan.tenantSkew.spread} ratio=${plan.tenantSkew.ratio ?? 'inf'}`,
    `  Vbucket skew: min=${plan.vbucketSkew.min} max=${plan.vbucketSkew.max} mean=${plan.vbucketSkew.mean} spread=${plan.vbucketSkew.spread} ratio=${plan.vbucketSkew.ratio ?? 'inf'}`,
  ];
  for (const s of plan.shards) {
    lines.push(
      `  shard ${s.shardId} (${s.status}, weight=${s.weight}): tenants ${s.currentTenants} -> ${s.targetTenants}, vbuckets ${s.currentVbuckets} -> ${s.targetVbuckets}`,
    );
  }
  if (plan.tenantMoves.length) {
    lines.push('  Proposed tenant moves:');
    for (const m of plan.tenantMoves) {
      lines.push(`    move tenant ${m.tenantId}: ${m.fromShardId} -> ${m.toShardId} (${m.reason})`);
    }
  }
  if (plan.vbucketMoves.length) {
    lines.push('  Proposed vbucket moves:');
    for (const m of plan.vbucketMoves) {
      lines.push(`    move vbuckets [${m.range[0]}..${m.range[1]}] (${m.count}): ${m.fromShardId} -> ${m.toShardId} (${m.reason})`);
    }
  }
  return lines.join('\n');
}

function formatMoveResult(result: TenantShardMigrationResult): string {
  const mode = result.dryRun ? 'dry-run plan' : result.cutover ? 'completed' : 'aborted';
  const lines = [
    `Tenant shard move (${mode}): tenant "${result.tenantId}" ${result.sourceShard} -> ${result.targetShard} (batch-size=${result.batchSize}, total-rows=${result.totalRows})`,
  ];
  if (!result.tables.length) {
    lines.push('  (no tenant-scoped tables found)');
  } else {
    for (const t of result.tables) {
      const detail =
        result.dryRun || t.targetRowCount === undefined
          ? `${t.rowCount} row${t.rowCount === 1 ? '' : 's'}`
          : `${t.copiedRows ?? t.rowCount} copied, ${t.targetRowCount} verified`;
      lines.push(`  ${t.table} (${t.tenantColumn}): ${detail}`);
    }
  }
  if (result.insertReceipts) {
    lines.push(`  ${result.insertReceipts} receipt${result.insertReceipts === 1 ? '' : 's'} of a new record sent offline: copied`);
  }
  if (!result.dryRun && result.cutover) {
    lines.push(`  directory cutover: ${result.tenantId} -> ${result.targetShard} (verified=${result.verified})`);
  }
  return lines.join('\n');
}

export async function runShardCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  deps: ShardCommandDeps = {},
): Promise<number> {
  const writeError = deps.writeError ?? ((line: string) => console.error(line));
  const fail = (why: string, code = 1): number => {
    writeError(`mistri shard: ${why}`);
    return code;
  };

  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    write(HELP);
    return argv.length ? 0 : 2;
  }

  const rawSubcommand = argv[0]!;
  const subcommand = rawSubcommand === 'move-tenant' ? 'move' : rawSubcommand;
  if (subcommand !== 'provision' && subcommand !== 'status' && subcommand !== 'rebalance-plan' && subcommand !== 'move') {
    return fail(`"${rawSubcommand}" is not a shard command.\n${SHARD_USAGE}`, 2);
  }

  const flags = new Map<string, string>();
  let json = false;
  let dryRun = false;
  let verifyChecksums = false;
  let retireSource = false;
  const valueFlags = new Set(
    subcommand === 'provision'
      ? ['--url', '--app-id', '--source-id', '--store-id', '--strategy', '--buckets']
      : subcommand === 'rebalance-plan'
        ? ['--url', '--target-shard']
        : subcommand === 'move'
          ? ['--url', '--tenant', '--from', '--to', '--batch-size', '--config', '--from-url', '--to-url', '--tenant-column', '--mode']
          : ['--url'],
  );

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      write(HELP);
      return 0;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--dry-run' && subcommand === 'move') {
      dryRun = true;
      continue;
    }
    if (arg === '--verify-checksums' && subcommand === 'move') {
      verifyChecksums = true;
      continue;
    }
    if (arg === '--retire-source' && subcommand === 'move') {
      retireSource = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        return fail(`${arg} requires a value.\n${SHARD_USAGE}`, 2);
      }
      if (flags.has(arg)) {
        return fail(`${arg} may be supplied only once.`, 2);
      }
      flags.set(arg, value);
      i++;
      continue;
    }
    return fail(`unknown option "${arg}" for "mistri shard ${rawSubcommand}".\n${SHARD_USAGE}`, 2);
  }

  if (subcommand === 'move') {
    const tenantId = flags.get('--tenant');
    const fromShardId = flags.get('--from');
    const targetShardId = flags.get('--to');
    if (!tenantId) {
      return fail(`--tenant <id> is required for "mistri shard ${rawSubcommand}".\n${SHARD_USAGE}`, 2);
    }
    if (fromShardId !== undefined && !isShardId(fromShardId)) {
      return fail(`invalid --from shard id "${fromShardId}".`, 2);
    }
    if (!targetShardId) {
      return fail(`--to <shard> is required for "mistri shard ${rawSubcommand}".\n${SHARD_USAGE}`, 2);
    }
    if (!isShardId(targetShardId)) {
      return fail(`invalid --to shard id "${targetShardId}".`, 2);
    }
    if (fromShardId && fromShardId === targetShardId) {
      return fail(`--from and --to must name different shards (both were "${fromShardId}").`, 2);
    }

    const modeRaw = flags.get('--mode') ?? 'fenced';
    if (modeRaw !== 'fenced' && modeRaw !== 'online') {
      return fail(`--mode must be "fenced" or "online"; got "${modeRaw}".`, 2);
    }

    let batchSize = 500;
    if (flags.has('--batch-size')) {
      const rawBatch = flags.get('--batch-size')!;
      const parsed = Number(rawBatch);
      if (!/^\d+$/.test(rawBatch) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 5_000) {
        return fail(`--batch-size must be a whole number from 1 to 5000; got "${rawBatch}".`, 2);
      }
      batchSize = parsed;
    }

    const tenantColumn = flags.get('--tenant-column');
    if (tenantColumn !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tenantColumn)) {
      return fail(`invalid --tenant-column "${tenantColumn}".`, 2);
    }

    let url = flags.get('--url');
    const configPath = flags.get('--config');
    const fromUrl = flags.get('--from-url');
    const toUrl = flags.get('--to-url');
    const shardUrls = new Map<string, string>();
    let schemas: string[] = [];

    if (configPath) {
      try {
        const [{ loadConfig }, { resolveConnection }, { CONFIG_SECTIONS }] = await Promise.all([
          import('@mistriwork/engine/server/connections.js'),
          import('@mistriwork/engine/server/auth/credentials.js'),
          import('../serviceConnections.js'),
        ]);
        const loaded = await loadConfig(configPath, CONFIG_SECTIONS);
        const shardedConn = loaded?.connections.find((c) => Boolean(c.shards));
        if (!shardedConn?.shards) {
          return fail(`"${configPath}" does not declare a connection with "shards".`, 2);
        }
        schemas = shardedConn.schemas ?? [];
        if (!url && shardedConn.shards.directory) {
          const resolvedDir = await resolveConnection(`${shardedConn.name}:directory`, shardedConn.shards.directory, {
            secrets: true,
          });
          url = resolvedDir.url;
        }
        for (const node of shardedConn.shards.nodes) {
          const resolvedNode = await resolveConnection(`${shardedConn.name}:${node.id}`, node.url, { secrets: true });
          shardUrls.set(node.id, resolvedNode.url);
        }
      } catch (error) {
        return fail((error as Error).message, 1);
      }
    }

    if (!url && !deps.openDirectory) {
      return fail(`--url <postgres-url> (or --config with shards.directory) is required.\n${SHARD_USAGE}`, 2);
    }
    if (url && !isPostgresUrl(url)) {
      return fail(`--url must be a postgres:// or postgresql:// connection URL.`, 2);
    }

    const openDirectory =
      deps.openDirectory ??
      (async (pgUrl: string) => {
        const { openPostgresShardDirectory } = await import('../../adapters/sharding/postgresShardDirectory.js');
        return openPostgresShardDirectory(pgUrl, { listen: false });
      });

    let directory: ShardDirectory | undefined;
    try {
      directory = await openDirectory(url ?? 'postgres://injected@localhost/directory');
      const placement = await directory.getTenant(tenantId);
      if (fromShardId && (!placement || placement.shardId !== fromShardId)) {
        return fail(`tenant "${tenantId}" is currently placed on "${placement?.shardId ?? 'none'}", not --from "${fromShardId}".`, 1);
      }
      if (placement && fromUrl) shardUrls.set(placement.shardId, fromUrl);
      if (toUrl) shardUrls.set(targetShardId, toUrl);

      let ownedAdapters = false;
      const openShard =
        deps.openShard ??
        (async (shardId: string) => {
          const targetUrl = shardUrls.get(shardId);
          if (!targetUrl) {
            throw new Error(`No connection URL for shard "${shardId}". Pass --config <mistri.json> or --from-url / --to-url.`);
          }
          ownedAdapters = true;
          const { connect } = await import('@mistriwork/engine/adapters/connect.js');
          return connect(targetUrl, { schemas, label: `shard:${shardId}` });
        });

      const closeShard =
        deps.closeShard ??
        (async (_shardId: string, adapter: Adapter) => {
          if (ownedAdapters) await adapter.close();
        });

      const result = await moveTenantShard({
        directory,
        tenantId,
        targetShardId,
        openShard,
        closeShard,
        dryRun,
        mode: modeRaw,
        verifyChecksums,
        retireSource,
        batchSize,
        ...(tenantColumn ? { defaultTenantColumn: tenantColumn } : {}),
        ...(deps.app ? { app: deps.app } : {}),
        ...(deps.writeFence ? { writeFence: deps.writeFence } : {}),
        ...(deps.onBeforeCutover ? { onBeforeCutover: deps.onBeforeCutover } : {}),
      });
      write(json ? JSON.stringify({ command: 'move', ...result }) : formatMoveResult(result));
      return 0;
    } catch (error) {
      return fail((error as Error).message, 1);
    } finally {
      await directory?.close().catch(() => {});
    }
  }

  const url = flags.get('--url');
  if (!url) {
    return fail(`--url <postgres-url> is required.\n${SHARD_USAGE}`, 2);
  }
  if (!isPostgresUrl(url)) {
    return fail(`--url must be a postgres:// or postgresql:// connection URL.`, 2);
  }

  if (subcommand === 'provision') {
    const strategyRaw = flags.get('--strategy') ?? 'directory';
    if (!STRATEGIES.has(strategyRaw as ShardStrategy)) {
      return fail(`--strategy must be one of directory, hash, range, list; got "${strategyRaw}".`, 2);
    }
    let buckets = DEFAULT_SHARD_BUCKETS;
    if (flags.has('--buckets')) {
      const rawBuckets = flags.get('--buckets')!;
      const parsed = Number(rawBuckets);
      if (!/^\d+$/.test(rawBuckets) || !isBucketCount(parsed)) {
        return fail(`--buckets must be a whole number from 1 to 4096; got "${rawBuckets}".`, 2);
      }
      buckets = parsed;
    }

    const binding: ShardDirectoryBinding = {
      appId: flags.get('--app-id') ?? 'default',
      sourceId: flags.get('--source-id') ?? 'control',
      storeId: flags.get('--store-id') ?? 'shard-directory',
      strategy: strategyRaw as ShardStrategy,
      buckets,
    };

    try {
      const provision =
        deps.provisionDirectory ?? (await import('../../adapters/sharding/postgresShardDirectory.js')).provisionPostgresShardDirectory;
      const result = await provision(url, binding);
      if (json) {
        write(JSON.stringify({ command: 'provision', version: result.version, provisioned: result.provisioned, binding }));
      } else {
        const state = result.provisioned ? 'provisioned' : 'already provisioned';
        write(
          `Shard directory ${state} (version ${result.version}, store="${binding.storeId}", strategy=${binding.strategy}, buckets=${binding.buckets}).`,
        );
      }
      return 0;
    } catch (error) {
      return fail((error as Error).message, 1);
    }
  }

  const targetShard = flags.get('--target-shard');
  if (targetShard !== undefined && !isShardId(targetShard)) {
    return fail(`invalid --target-shard "${targetShard}".`, 2);
  }

  const openDirectory =
    deps.openDirectory ??
    (async (pgUrl: string) => {
      const { openPostgresShardDirectory } = await import('../../adapters/sharding/postgresShardDirectory.js');
      return openPostgresShardDirectory(pgUrl, { listen: false });
    });

  let directory: ShardDirectory | undefined;
  try {
    directory = await openDirectory(url);
    if (subcommand === 'status') {
      const report = await buildStatusReport(directory);
      write(json ? JSON.stringify(report) : formatStatus(report));
      return 0;
    }

    if (targetShard !== undefined) {
      const shards = await directory.listShards();
      const target = shards.find((s) => s.shardId === targetShard);
      if (!target) {
        return fail(`target shard "${targetShard}" is not registered in the directory.`, 2);
      }
      if (target.status !== 'active' || target.weight <= 0) {
        return fail(
          `target shard "${targetShard}" must be active with positive weight (status=${target.status}, weight=${target.weight}).`,
          2,
        );
      }
    }

    const plan = await buildRebalancePlan(directory, targetShard);
    write(json ? JSON.stringify(plan) : formatRebalancePlan(plan));
    return 0;
  } catch (error) {
    return fail((error as Error).message, 1);
  } finally {
    await directory?.close().catch(() => {});
  }
}
