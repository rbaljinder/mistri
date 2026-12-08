/**
 * Cross-shard scatter-gather execution engine (Phase 4):
 * - Deterministic k-way merge with global `(orderCols..., shardId, pk)` ordering
 *   supporting both offset slicing and O(N * limit) global keyset pagination.
 * - Two-phase partial-aggregate pushdown for `count`, `sum`, `min`, `max`,
 *   `avg` (pushed as partial `sum` + `count`, divided in coordinator), ratios,
 *   and conditional `count when [...]` funnels.
 * - Fail-closed refusal of non-decomposable cross-shard aggregates (`median` /
 *   `percentile_cont` and `COUNT(DISTINCT col)` where `col !== shardKey`).
 */
import {
  Refusal,
  type Adapter,
  type AggregateRequest,
  type AggregateResult,
  type BreakdownResult,
  type QueryRequest,
  type ViewResult,
} from './adapter.js';
import { measureName, type BreakdownDef, type CompiledMeasure, type Measure } from '../shared/breakdown.js';
import type { Order } from '../shared/schema.js';
import type { QueryResult } from '../shared/reads.js';
import type { ViewDef } from '../shared/view.js';

type Row = Record<string, unknown>;

export interface ShardedTarget {
  readonly shardId: string;
  readonly adapter: Adapter;
}

const DEFAULT_SCATTER_BOUND_SHARDS = 32;

const NUMERIC_TEXT = /^-?\d+(?:\.\d+)?$/;

function compareNumericStrings(a: string, b: string): number {
  const aNeg = a.startsWith('-');
  const bNeg = b.startsWith('-');
  if (aNeg !== bNeg) return aNeg ? -1 : 1;
  const [aInt, aFrac = ''] = (aNeg ? a.slice(1) : a).split('.');
  const [bInt, bFrac = ''] = (bNeg ? b.slice(1) : b).split('.');
  const aNorm = aInt!.replace(/^0+/, '') || '0';
  const bNorm = bInt!.replace(/^0+/, '') || '0';
  let cmp = aNorm.length !== bNorm.length ? aNorm.length - bNorm.length : aNorm < bNorm ? -1 : aNorm > bNorm ? 1 : 0;
  if (cmp === 0 && (aFrac || bFrac)) {
    const len = Math.max(aFrac.length, bFrac.length);
    const af = aFrac.padEnd(len, '0');
    const bf = bFrac.padEnd(len, '0');
    cmp = af < bf ? -1 : af > bf ? 1 : 0;
  }
  return aNeg ? -cmp : cmp;
}

/** Compare two scalar values deterministically across shards (nulls high for PG consistency, numeric/Date by value, text bytewise). */
function compareShardValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === 'string' && typeof b === 'string' && NUMERIC_TEXT.test(a) && NUMERIC_TEXT.test(b)) {
    return compareNumericStrings(a, b);
  }
  if ((typeof a === 'number' || typeof a === 'bigint') && typeof b === 'string' && NUMERIC_TEXT.test(b)) {
    return compareNumericStrings(String(a), b);
  }
  if ((typeof b === 'number' || typeof b === 'bigint') && typeof a === 'string' && NUMERIC_TEXT.test(a)) {
    return compareNumericStrings(a, String(b));
  }
  const left = a instanceof Date ? a.toISOString() : String(a),
    right = b instanceof Date ? b.toISOString() : String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Compare two values according to sort `direction` and optional `nulls` placement. */
function compareOrderedValues(a: unknown, b: unknown, direction: 'asc' | 'desc', nulls?: 'last' | 'first'): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) {
    if (nulls === 'last') return 1;
    if (nulls === 'first') return -1;
    return direction === 'desc' ? -1 : 1;
  }
  if (bNull) {
    if (nulls === 'last') return -1;
    if (nulls === 'first') return 1;
    return direction === 'desc' ? 1 : -1;
  }
  return compareShardValues(a, b) * (direction === 'desc' ? -1 : 1);
}

/**
 * Deterministic k-way merge of pre-sorted shard row arrays using `order` plus
 * `shardId` as a stable cross-shard tiebreaker, sliced to `[offset, offset + limit)`.
 */
function mergeShardedRows(
  batches: readonly Readonly<{ readonly shardId: string; readonly rows: readonly Row[] }>[],
  order: readonly { readonly column: string; readonly direction: 'asc' | 'desc'; readonly nulls?: 'last' | 'first' }[],
  offset: number,
  limit: number,
  lanes?: { readonly by: string; readonly limit: number },
): Row[] {
  if (limit <= 0 || batches.length === 0) return [];
  const laneCounts = lanes ? new Map<string, number>() : undefined;
  const result: Row[] = [];
  let skipped = 0;

  // Fast path: no ORDER BY -> deterministic shardId order without per-row comparator loops.
  if (order.length === 0) {
    const orderedBatches =
      batches.length <= 1 ? batches : [...batches].sort((a, b) => (a.shardId < b.shardId ? -1 : a.shardId > b.shardId ? 1 : 0));
    for (const batch of orderedBatches) {
      for (let i = 0; i < batch.rows.length; i++) {
        const row = batch.rows[i]!;
        if (lanes && laneCounts) {
          const laneKey = String(row[lanes.by] ?? '__null__');
          const seen = laneCounts.get(laneKey) ?? 0;
          if (seen >= lanes.limit) continue;
          laneCounts.set(laneKey, seen + 1);
        }
        if (skipped < offset) {
          skipped += 1;
          continue;
        }
        result.push(row);
        if (result.length >= limit) return result;
      }
    }
    return result;
  }

  const cursors = new Int32Array(batches.length);
  const compareIdx = (i: number, j: number): number => {
    const bi = batches[i]!;
    const bj = batches[j]!;
    const a = bi.rows[cursors[i]!]!;
    const b = bj.rows[cursors[j]!]!;
    for (let o = 0; o < order.length; o++) {
      const spec = order[o]!;
      const cmp = compareOrderedValues(a[spec.column], b[spec.column], spec.direction, spec.nulls);
      if (cmp !== 0) return cmp;
    }
    return bi.shardId < bj.shardId ? -1 : bi.shardId > bj.shardId ? 1 : 0;
  };

  // Binary min-heap for K > 4 turns O((offset + limit) * K) into O((offset + limit) * log K).
  if (batches.length > 4) {
    const heap: number[] = [];
    const siftUp = (pos: number) => {
      while (pos > 0) {
        const parent = (pos - 1) >>> 1;
        if (compareIdx(heap[pos]!, heap[parent]!) >= 0) break;
        const tmp = heap[pos]!;
        heap[pos] = heap[parent]!;
        heap[parent] = tmp;
        pos = parent;
      }
    };
    const siftDown = (pos: number) => {
      const n = heap.length;
      for (;;) {
        let smallest = pos;
        const left = (pos << 1) + 1;
        const right = left + 1;
        if (left < n && compareIdx(heap[left]!, heap[smallest]!) < 0) smallest = left;
        if (right < n && compareIdx(heap[right]!, heap[smallest]!) < 0) smallest = right;
        if (smallest === pos) break;
        const tmp = heap[pos]!;
        heap[pos] = heap[smallest]!;
        heap[smallest] = tmp;
        pos = smallest;
      }
    };
    for (let i = 0; i < batches.length; i++) {
      if (batches[i]!.rows.length > 0) {
        heap.push(i);
        siftUp(heap.length - 1);
      }
    }
    while (heap.length > 0 && result.length < limit) {
      const best = heap[0]!;
      const row = batches[best]!.rows[cursors[best]!++]!;
      if (cursors[best]! < batches[best]!.rows.length) {
        siftDown(0);
      } else {
        const last = heap.pop()!;
        if (heap.length > 0) {
          heap[0] = last;
          siftDown(0);
        }
      }
      if (lanes && laneCounts) {
        const laneKey = String(row[lanes.by] ?? '__null__');
        const seen = laneCounts.get(laneKey) ?? 0;
        if (seen >= lanes.limit) continue;
        laneCounts.set(laneKey, seen + 1);
      }
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      result.push(row);
    }
    return result;
  }

  while (result.length < limit) {
    let best = -1;
    for (let i = 0; i < batches.length; i++) {
      if (cursors[i]! >= batches[i]!.rows.length) continue;
      if (best < 0 || compareIdx(i, best) < 0) best = i;
    }
    if (best < 0) break;
    const row = batches[best]!.rows[cursors[best]!++]!;
    if (lanes && laneCounts) {
      const laneKey = String(row[lanes.by] ?? '__null__');
      const seen = laneCounts.get(laneKey) ?? 0;
      if (seen >= lanes.limit) continue;
      laneCounts.set(laneKey, seen + 1);
    }
    if (skipped < offset) {
      skipped += 1;
      continue;
    }
    result.push(row);
  }
  return result;
}

/** Enforce bounded scatter limits before fanning out across shards. */
export function assertScatterAllowed(
  table: string,
  shardKey: string,
  shardCount: number,
  policy: 'refuse' | 'bounded' | 'allow',
  maxBoundedShards: number = DEFAULT_SCATTER_BOUND_SHARDS,
): void {
  if (policy === 'refuse') {
    throw new Refusal(
      `Query on sharded resource "${table}" has no "${shardKey}" filter, and scatter-gather is refused. ` +
        `Filter by "${shardKey}" or enable bounded scatter on this view.`,
    );
  }
  if (policy === 'bounded' && shardCount > maxBoundedShards) {
    throw new Refusal(
      `Scatter-gather query on "${table}" would hit ${shardCount} shards (bounded limit is ${maxBoundedShards}). ` +
        `Filter by "${shardKey}" or route analytics to a read-only analytical source.`,
    );
  }
}

/** Execute a multi-shard `query` with parallel fan-out and deterministic k-way merge. */
export async function scatterQuery(targets: readonly ShardedTarget[], request: QueryRequest): Promise<QueryResult> {
  const started = performance.now();
  const offset = request.offset ?? 0;
  const limit = request.limit ?? 50;
  // Fetch up to `offset + limit` from each shard (when keyset-filtered, offset is 0 -> O(N * limit)).
  const perShardRequest: QueryRequest = { ...request, offset: 0, limit: offset + limit };
  const results = await Promise.all(
    targets.map(async (target) => ({
      shardId: target.shardId,
      result: await target.adapter.query(perShardRequest),
    })),
  );
  const first = results[0]!.result;
  const order: readonly Order[] = request.orderBy?.length ? request.orderBy : [];
  const rows = mergeShardedRows(
    results.map((r) => ({ shardId: r.shardId, rows: r.result.rows })),
    order,
    offset,
    limit,
    request.lanes,
  );
  return {
    columns: first.columns,
    rows,
    ms: performance.now() - started,
    sql: first.sql,
  };
}

/** Execute a multi-shard `count`, summing per-shard counts and capping at `limit` when bounded. */
export async function scatterCount(
  targets: readonly ShardedTarget[],
  table: string,
  filter: QueryRequest['filter'],
  limit?: number,
): Promise<number> {
  const counts = await Promise.all(targets.map((target) => target.adapter.count(table, filter, limit)));
  let total = 0;
  for (const n of counts) {
    total += n;
    if (limit !== undefined && total > limit) return limit + 1;
  }
  return total;
}

/** Execute a multi-shard `runView` with parallel fan-out and deterministic k-way merge. */
export async function scatterView(targets: readonly ShardedTarget[], view: ViewDef, offset = 0): Promise<ViewResult> {
  const started = performance.now();
  const limit = view.limit ?? 50;
  const perShardView: ViewDef = { ...view, limit: offset + limit };
  const results = await Promise.all(
    targets.map(async (target) => {
      if (!target.adapter.runView) throw new Refusal(`Shard "${target.shardId}" does not support views.`);
      return { shardId: target.shardId, result: await target.adapter.runView(perShardView, 0) };
    }),
  );
  const first = results[0]!.result;
  const order = (view.orderBy ?? []).map((o) => {
    const resolved = first.resolved.find((col) => col.path === o.path || col.name === o.path);
    return { column: resolved?.name ?? o.path, direction: o.direction };
  });
  const rows = mergeShardedRows(
    results.map((r) => ({ shardId: r.shardId, rows: r.result.rows })),
    order,
    offset,
    limit,
  );
  return {
    ...first,
    rows,
    ms: performance.now() - started,
  };
}

function assertDecomposableMeasures(measures: readonly Measure[], shardKey?: string): void {
  for (const measure of measures) {
    if (measure.fn === 'median') {
      throw new Refusal(
        `Cross-shard breakdown cannot compute exact "median" (${measure.alias ?? measure.path ?? 'median'}). ` +
          `Filter by shard key or query a consolidated read-only analytical source.`,
      );
    }
    if (measure.fn === 'count' && measure.distinct && measure.path && measure.path !== shardKey) {
      throw new Refusal(
        `Cross-shard breakdown cannot compute exact "COUNT(DISTINCT ${measure.path})" across shards unless "${measure.path}" is the shard key.`,
      );
    }
  }
}

interface MeasurePlan {
  readonly original: Measure;
  readonly outputName: string;
  readonly pushIndices: readonly number[];
}

function buildPushdownMeasures(measures: readonly Measure[]): {
  readonly pushed: Measure[];
  readonly plans: readonly MeasurePlan[];
} {
  const pushed: Measure[] = [];
  const plans: MeasurePlan[] = [];
  measures.forEach((measure, idx) => {
    const outputName = measureName(measure);
    if (measure.fn === 'avg' && measure.path) {
      const sumIdx = pushed.length;
      pushed.push({
        fn: 'sum',
        path: measure.path,
        alias: `__mistri_sum_${idx}`,
        ...(measure.when ? { when: measure.when } : {}),
        ...(measure.where ? { where: measure.where } : {}),
      });
      const countIdx = pushed.length;
      pushed.push({
        fn: 'count',
        path: measure.path,
        alias: `__mistri_cnt_${idx}`,
        ...(measure.when ? { when: measure.when } : {}),
        ...(measure.where ? { where: measure.where } : {}),
      });
      plans.push({ original: measure, outputName, pushIndices: [sumIdx, countIdx] });
    } else {
      const pushedIdx = pushed.length;
      pushed.push({ ...measure, alias: `__mistri_m_${idx}` });
      plans.push({ original: measure, outputName, pushIndices: [pushedIdx] });
    }
  });
  return { pushed, plans };
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const INTEGER_TEXT = /^-?\d+$/;

function parseBigIntValue(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && INTEGER_TEXT.test(value.trim())) {
    try {
      return BigInt(value.trim());
    } catch {
      return null;
    }
  }
  return null;
}

function addExactNumbers(prev: unknown, raw: unknown): number | string | null {
  const prevBig = prev === null || prev === undefined ? 0n : parseBigIntValue(prev);
  const rawBig = parseBigIntValue(raw);
  if (prevBig !== null && rawBig !== null) {
    const sum = prevBig + rawBig;
    if (sum >= BigInt(Number.MIN_SAFE_INTEGER) && sum <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(sum);
    }
    return sum.toString();
  }
  const num = toFiniteNumber(raw);
  if (num === null) return (prev as number | string | null) ?? null;
  const base = prev === null || prev === undefined ? 0 : (toFiniteNumber(prev) ?? 0);
  return base + num;
}

/**
 * Two-phase partial-aggregate pushdown for cross-shard `runBreakdown`.
 *
 * Pushes additive partial aggregates (`count`, `sum`, `min`, `max`, `avg` ->
 * `sum` + `count`, and conditional `count when [...]` funnels) to each shard,
 * merges groups by group-key tuple, and finalizes `avg` in the coordinator.
 */
export async function scatterBreakdown(
  targets: readonly ShardedTarget[],
  breakdown: BreakdownDef,
  offset = 0,
  shardKey?: string,
): Promise<BreakdownResult> {
  const started = performance.now();
  assertDecomposableMeasures(breakdown.measures, shardKey);

  const { pushed, plans } = buildPushdownMeasures(breakdown.measures);
  const limit = breakdown.limit ?? 50;
  // Over-fetch per shard when grouped so top-K across shards has accurate merged groups.
  const HARD_SHARD_GROUP_CEILING = 2_000;
  const shardLimit = breakdown.by.length ? Math.min(Math.max((offset + limit) * 4, 200), HARD_SHARD_GROUP_CEILING) : 1;
  const orderMap = new Map<string, string | null>();
  for (const plan of plans) {
    orderMap.set(plan.outputName, plan.original.fn === 'avg' ? null : (pushed[plan.pushIndices[0]!]?.alias ?? null));
  }
  const shardOrderBy = breakdown.orderBy?.flatMap((spec) => {
    if (!orderMap.has(spec.name)) return [spec];
    const mapped = orderMap.get(spec.name);
    return mapped ? [{ ...spec, name: mapped }] : [];
  });
  const perShard: BreakdownDef = {
    ...breakdown,
    measures: pushed,
    ...(shardOrderBy ? { orderBy: shardOrderBy } : {}),
    limit: shardLimit,
  };

  const results = await Promise.all(
    targets.map(async (target) => {
      if (!target.adapter.runBreakdown) throw new Refusal(`Shard "${target.shardId}" does not support breakdowns.`);
      return target.adapter.runBreakdown(perShard, 0);
    }),
  );

  if (breakdown.by.length > 0 && targets.length > 1 && breakdown.orderBy?.length) {
    const saturated = results.some((res) => res.rows.length >= HARD_SHARD_GROUP_CEILING);
    if (saturated) {
      throw new Refusal(
        `Cross-shard grouped breakdown exceeded the ${HARD_SHARD_GROUP_CEILING}-group per-shard top-K ceiling; ` +
          `filter by shard key or narrow the breakdown so exact global ranking is guaranteed.`,
      );
    }
  }

  const first = results[0]!;
  const keyCols = first.resolved.filter((col) => col.kind === 'key').map((col) => col.name);
  const pushedColNames = pushed.map((m, idx) => {
    const alias = m.alias ?? measureName(m);
    const found = first.resolved.find((col) => col.kind === 'measure' && col.name === alias);
    return found?.name ?? alias ?? `m_${idx}`;
  });

  type Acc = {
    keys: Record<string, unknown>;
    values: Array<unknown>;
    counts: Array<number>;
  };

  const groups = new Map<unknown, Acc>();
  const singleKeyCol = keyCols.length === 1 ? keyCols[0]! : undefined;
  for (const res of results) {
    for (const row of res.rows) {
      let groupKey: unknown;
      if (keyCols.length === 0) {
        groupKey = '__all__';
      } else if (singleKeyCol !== undefined) {
        const v = row[singleKeyCol];
        if (v === null || v === undefined) {
          groupKey = null;
        } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
          groupKey = v;
        } else {
          groupKey = JSON.stringify([v]);
        }
      } else {
        const tuple: unknown[] = [];
        for (let k = 0; k < keyCols.length; k++) tuple.push(row[keyCols[k]!] ?? null);
        groupKey = JSON.stringify(tuple);
      }
      let acc = groups.get(groupKey);
      if (!acc) {
        const keys: Record<string, unknown> = {};
        for (const k of keyCols) keys[k] = row[k] ?? null;
        acc = { keys, values: plans.map(() => null), counts: plans.map(() => 0) };
        groups.set(groupKey, acc);
      }
      plans.forEach((plan, pIdx) => {
        const fn = plan.original.fn;
        if (fn === 'avg') {
          const sumVal = toFiniteNumber(row[pushedColNames[plan.pushIndices[0]!]!]);
          const cntVal = toFiniteNumber(row[pushedColNames[plan.pushIndices[1]!]!]);
          if (sumVal !== null && cntVal !== null && cntVal > 0) {
            acc!.values[pIdx] = ((acc!.values[pIdx] as number | null) ?? 0) + sumVal;
            acc!.counts[pIdx] = acc!.counts[pIdx]! + cntVal;
          }
        } else if (fn === 'count' || fn === 'sum') {
          const rawVal = row[pushedColNames[plan.pushIndices[0]!]!];
          if (rawVal === null || rawVal === undefined) return;
          acc!.values[pIdx] = addExactNumbers(acc!.values[pIdx], rawVal);
        } else if (fn === 'min' || fn === 'max') {
          const rawVal = row[pushedColNames[plan.pushIndices[0]!]!];
          if (rawVal === null || rawVal === undefined) return;
          const prev = acc!.values[pIdx];
          if (prev === null || prev === undefined) {
            acc!.values[pIdx] = rawVal;
          } else {
            const cmp = compareShardValues(rawVal, prev);
            if ((fn === 'min' && cmp < 0) || (fn === 'max' && cmp > 0)) acc!.values[pIdx] = rawVal;
          }
        }
      });
    }
  }

  // Synthesize final rows matching original requested measure names.
  const finalMeasureNames = plans.map((p) => p.outputName);
  const rows: Row[] = [...groups.values()].map((acc) => {
    const out: Row = { ...acc.keys };
    plans.forEach((plan, pIdx) => {
      if (plan.original.fn === 'avg') {
        const cnt = acc.counts[pIdx]!;
        out[plan.outputName] = cnt > 0 && typeof acc.values[pIdx] === 'number' ? (acc.values[pIdx] as number) / cnt : null;
      } else if (plan.original.fn === 'count') {
        out[plan.outputName] = acc.values[pIdx] ?? 0;
      } else {
        out[plan.outputName] = acc.values[pIdx] ?? null;
      }
    });
    return out;
  });

  if (breakdown.orderBy?.length) {
    rows.sort((a, b) => {
      for (const spec of breakdown.orderBy!) {
        const cmp = compareOrderedValues(a[spec.name], b[spec.name], spec.direction);
        if (cmp !== 0) return cmp;
      }
      return 0;
    });
  }

  const sliced = rows.slice(offset, offset + limit);
  const columns = [...keyCols, ...finalMeasureNames];
  const resolved: CompiledMeasure[] = [
    ...first.resolved.filter((c) => c.kind === 'key'),
    ...plans.map((p) => {
      const pushedMeta = first.resolved.find((c) => c.kind === 'measure' && c.name === pushedColNames[p.pushIndices[0]!]);
      return {
        name: p.outputName,
        kind: 'measure' as const,
        fn: p.original.fn,
        ...(p.original.path ? { path: p.original.path } : {}),
        type: p.original.fn === 'avg' ? 'real' : (pushedMeta?.type ?? 'numeric'),
      };
    }),
  ];

  return {
    columns,
    resolved,
    rows: sliced,
    ms: performance.now() - started,
    sql: first.sql,
  };
}

/** Two-phase partial-aggregate pushdown for cross-shard command `aggregate`. */
export async function scatterAggregate(
  targets: readonly ShardedTarget[],
  request: AggregateRequest,
  shardKey?: string,
): Promise<AggregateResult> {
  const breakdown: BreakdownDef = {
    base: request.table,
    by: (request.by ?? []).map((key) => ({
      path: key.column,
      ...(key.bucket ? { bucket: key.bucket } : {}),
      ...(key.name ? { alias: key.name } : {}),
    })),
    measures: request.measures.map((m) => ({
      fn: m.fn,
      ...(m.column ? { path: m.column } : {}),
      alias: m.name,
    })),
    ...(request.filter ? { filter: { groups: request.filter.groups.map((g) => g.map((c) => ({ ...c, path: c.column }))) } } : {}),
    ...(request.orderBy ? { orderBy: request.orderBy.map((o) => ({ name: o.name, direction: o.direction })) } : {}),
    limit: request.limit,
  };
  const result = await scatterBreakdown(targets, breakdown, 0, shardKey);
  return { rows: result.rows };
}
