/**
 * Server-side execution of bounded 1-to-many child includes on `/api/view/run`.
 *
 * Each declared child include runs through `readView` over the same scoped `adapter` and `schema`
 * as the parent query — preserving role grants, field projection, row policy, and tenant isolation —
 * in one batched `WHERE by IN (...parentKeys)` query per child relation within the same HTTP round trip.
 */
import type { Adapter } from '../adapters/adapter.js';
import { findTable, primaryKey, type DatabaseSchema } from '../shared/schema.js';
import { andQuery, type QueryPerson } from '../shared/query.js';
import { compileWhere } from '../shared/pageWhere.js';
import { parseViewQuery, type ViewDef } from '../shared/view.js';
import {
  CHILD_INCLUDE_DEFAULT_LIMIT,
  CHILD_INCLUDE_MAX,
  CHILD_INCLUDE_MAX_LIMIT,
  isChildIncludeEntry,
  type IncludedChildPayload,
} from '../shared/viewInclude.js';
import { readView } from './resourceReadOperations.js';

const CHILD_TOTAL_CAP = 1_000;
const SINGLE_PK_CHUNK = 500;
const COMPOSITE_MAX_GROUPS = 100;
const COMPOSITE_MAX_PARAMS = 200;

interface ValidatedChildInclude {
  readonly alias: string;
  readonly from: string;
  readonly by: readonly string[];
  readonly show?: readonly string[];
  readonly sort?: string;
  readonly limit: number;
  readonly where?: unknown;
  readonly query?: string;
}

/** Canonical lookup key for `rowsByParent`: bare string for 1-column PKs, `col=val,...` for composite PKs. */
function parentGroupKey(cols: readonly string[], values: readonly (string | number)[]): string {
  if (cols.length === 1) return String(values[0]);
  return cols.map((col, idx) => `${col}=${String(values[idx])}`).join(',');
}

/** Validates raw `body.include` on `/api/view/run`, returning either normalized specs or an error message. */
export function parseChildIncludes(raw: unknown): { ok: true; specs: readonly ValidatedChildInclude[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, specs: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'include must be an object mapping aliases to child include specs.' };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > CHILD_INCLUDE_MAX) {
    return { ok: false, error: `include allows at most ${CHILD_INCLUDE_MAX} child relations per request.` };
  }
  const specs: ValidatedChildInclude[] = [];
  for (const [alias, spec] of entries) {
    if (!alias || !isChildIncludeEntry(spec)) {
      return { ok: false, error: `include "${alias}" must specify a "by" foreign-key column.` };
    }
    const from = typeof spec.from === 'string' && spec.from ? spec.from : alias;
    const by = typeof spec.by === 'string' ? (spec.by ? [spec.by] : []) : [...spec.by];
    if (!by.length || by.some((col) => !col)) return { ok: false, error: `include "${alias}" must specify a non-empty "by" column.` };
    const limit = spec.limit === undefined ? CHILD_INCLUDE_DEFAULT_LIMIT : spec.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > CHILD_INCLUDE_MAX_LIMIT) {
      return { ok: false, error: `include "${alias}" limit must be a whole number from 1 to ${CHILD_INCLUDE_MAX_LIMIT}.` };
    }
    if (spec.show !== undefined && (!Array.isArray(spec.show) || spec.show.some((c) => typeof c !== 'string' || !c))) {
      return { ok: false, error: `include "${alias}" show must be a list of column paths.` };
    }
    if (spec.sort !== undefined && typeof spec.sort !== 'string') {
      return { ok: false, error: `include "${alias}" sort must be a string.` };
    }
    if (spec.query !== undefined && typeof spec.query !== 'string') {
      return { ok: false, error: `include "${alias}" query must be a string.` };
    }
    specs.push({
      alias,
      from,
      by,
      ...(spec.show?.length ? { show: spec.show } : {}),
      ...(spec.sort?.trim() ? { sort: spec.sort.trim() } : {}),
      limit,
      ...(spec.where !== undefined ? { where: spec.where } : {}),
      ...(spec.query?.trim() ? { query: spec.query.trim() } : {}),
    });
  }
  return { ok: true, specs };
}

/** Runs validated child includes for the rows returned by a parent `/api/view/run` query. */
export async function runChildIncludes(
  adapter: Adapter,
  schema: DatabaseSchema,
  baseId: string,
  parentView: ViewDef,
  parentColumns: readonly string[],
  parentRows: readonly Record<string, unknown>[],
  specs: readonly ValidatedChildInclude[],
  now: Date,
  person: { readonly me?: QueryPerson | null },
  lastWave?: () => void,
): Promise<{ ok: true; included: Record<string, IncludedChildPayload> } | { ok: false; error: string }> {
  if (!specs.length) return { ok: true, included: Object.create(null) };
  const baseTable = findTable(schema, baseId);
  if (!baseTable) return { ok: false, error: `Base table "${baseId}" not found for include.` };
  const pkCols = primaryKey(baseTable);
  if (!pkCols.length) {
    return { ok: false, error: `Child include requires "${baseTable.name}" to have a primary key.` };
  }
  const pkResultKeys = pkCols.map((pkCol) => {
    const pkIdx = parentView.columns.findIndex((c) => c.path === pkCol);
    return pkIdx >= 0 ? (parentColumns[pkIdx] ?? pkCol) : pkCol;
  });

  const parentTuples = new Map<string, (string | number)[]>();
  for (const row of parentRows) {
    const tuple: (string | number)[] = [];
    let valid = true;
    for (const key of pkResultKeys) {
      const val = row[key];
      if (typeof val !== 'string' && typeof val !== 'number') {
        valid = false;
        break;
      }
      tuple.push(val);
    }
    if (valid) parentTuples.set(parentGroupKey(pkCols, tuple), tuple);
  }
  const uniqueTuples = [...parentTuples.values()];

  const included: Record<string, IncludedChildPayload> = Object.create(null);
  if (!uniqueTuples.length) {
    for (const spec of specs) included[spec.alias] = { rowsByParent: Object.create(null) };
    return { ok: true, included };
  }

  type PreparedSpec = {
    readonly spec: (typeof specs)[number];
    readonly childTable: NonNullable<ReturnType<typeof findTable>>;
    readonly requestedPaths: readonly string[];
    readonly outPaths: readonly string[];
    readonly chunkPlans: ReadonlyArray<{
      readonly filterGroups: NonNullable<ViewDef['filter']>['groups'];
      readonly orderBy: ViewDef['orderBy'];
      readonly tupleCount: number;
    }>;
  };
  const preparedSpecs: PreparedSpec[] = [];

  for (let idx = 0; idx < specs.length; idx++) {
    const spec = specs[idx]!;
    const childTable = findTable(schema, spec.from);
    if (!childTable) {
      return { ok: false, error: `Included table "${spec.from}" was not found.` };
    }
    if (spec.by.length !== pkCols.length) {
      return {
        ok: false,
        error:
          pkCols.length === 1
            ? `Child include requires "${baseTable.name}" to have a single-column primary key.`
            : `Child include "${spec.alias}" must name ${pkCols.length} "by" columns matching "${baseTable.name}" primary key (${pkCols.join(', ')}).`,
      };
    }
    for (const col of spec.by) {
      if (!childTable.columns.some((c) => c.name === col)) {
        return { ok: false, error: `Included table "${childTable.name}" has no column "${col}".` };
      }
    }
    const childPk = primaryKey(childTable);
    const requestedPaths = spec.show?.length
      ? [...new Set([...spec.show, ...childPk, ...spec.by])]
      : [...new Set([...childTable.columns.map((c) => c.name), ...spec.by])];

    let extraText = '';
    if (spec.where !== undefined) {
      const extra = compileWhere(spec.where, childTable);
      if ('error' in extra) return { ok: false, error: extra.error };
      extraText = andQuery(extraText, extra.text);
    }
    if (spec.query) extraText = andQuery(extraText, spec.query);

    const outPaths = spec.show?.length ? [...new Set([...spec.show, ...childPk])] : childTable.columns.map((c) => c.name);

    type ChunkPlan = {
      filterGroups: NonNullable<ViewDef['filter']>['groups'];
      orderBy: ViewDef['orderBy'];
      tupleCount: number;
    };
    const chunkPlans: ChunkPlan[] = [];

    if (spec.by.length === 1) {
      for (let start = 0; start < uniqueTuples.length; start += SINGLE_PK_CHUNK) {
        const chunk = uniqueTuples.slice(start, start + SINGLE_PK_CHUNK);
        const parentKeys = chunk.map((tuple) => tuple[0]!);
        const byWhere = compileWhere({ [spec.by[0]!]: parentKeys }, childTable);
        if ('error' in byWhere) return { ok: false, error: byWhere.error };
        let queryText = andQuery(byWhere.text, extraText);
        if (spec.sort) queryText = queryText ? `${queryText} sort ${spec.sort}` : `sort ${spec.sort}`;
        const parsed = parseViewQuery(schema, childTable.id, queryText, now, person);
        if (parsed.errors.length) return { ok: false, error: parsed.errors[0]!.message };
        chunkPlans.push({ filterGroups: parsed.filter.groups, orderBy: parsed.orderBy, tupleCount: chunk.length });
      }
    } else {
      let queryText = extraText;
      if (spec.sort) queryText = queryText ? `${queryText} sort ${spec.sort}` : `sort ${spec.sort}`;
      const parsed = queryText
        ? parseViewQuery(schema, childTable.id, queryText, now, person)
        : { filter: { groups: [] }, orderBy: [], errors: [] };
      if (parsed.errors.length) return { ok: false, error: parsed.errors[0]!.message };
      const extraGroups = parsed.filter.groups.length;
      if (extraGroups > COMPOSITE_MAX_GROUPS) {
        return { ok: false, error: `Include "${spec.alias}" filter has too many OR groups for a composite primary key.` };
      }
      const groupsPerTuple = Math.max(1, extraGroups);
      const extraParamsPerTuple = parsed.filter.groups.reduce(
        (sum, group) => sum + group.reduce((gSum, cond) => gSum + (Array.isArray(cond.value) ? Math.max(1, cond.value.length) : 1), 0),
        0,
      );
      const paramsPerTuple = groupsPerTuple * spec.by.length + extraParamsPerTuple;
      const chunkSize = Math.max(
        1,
        Math.floor(Math.min(COMPOSITE_MAX_GROUPS / groupsPerTuple, COMPOSITE_MAX_PARAMS / Math.max(1, paramsPerTuple))),
      );
      for (let start = 0; start < uniqueTuples.length; start += chunkSize) {
        const chunk = uniqueTuples.slice(start, start + chunkSize);
        const tupleGroups = chunk.map((tuple) => spec.by.map((col, i) => ({ path: col, op: '=' as const, value: tuple[i]! })));
        const filterGroups = extraGroups
          ? tupleGroups.flatMap((tGroup) => parsed.filter.groups.map((eGroup) => [...tGroup, ...eGroup]))
          : tupleGroups;
        chunkPlans.push({ filterGroups, orderBy: parsed.orderBy, tupleCount: chunk.length });
      }
    }

    preparedSpecs.push({ spec, childTable, requestedPaths, outPaths, chunkPlans });
  }

  type ReadTask = {
    readonly specIndex: number;
    readonly view: ViewDef;
    readonly limit: number;
  };
  const tasks: ReadTask[] = [];
  preparedSpecs.forEach((prepared, specIndex) => {
    const { spec, childTable, requestedPaths, chunkPlans } = prepared;
    for (const plan of chunkPlans) {
      tasks.push({
        specIndex,
        view: {
          id: `include:${spec.alias}`,
          name: spec.alias,
          base: childTable.id,
          columns: requestedPaths.map((path) => ({ path })),
          ...(plan.filterGroups.length ? { filter: { groups: plan.filterGroups } } : {}),
          ...(plan.orderBy?.length ? { orderBy: plan.orderBy } : {}),
          lanes: { by: spec.by.length === 1 ? spec.by[0]! : spec.by, limit: spec.limit },
        },
        limit: Math.min(plan.tupleCount * spec.limit, CHILD_TOTAL_CAP),
      });
    }
  });

  const runTask = (task: ReadTask) => readView(adapter, schema, task.view, { limit: task.limit, offset: 0 }, 'none');
  type ReadResult = Awaited<ReturnType<typeof runTask>>;
  let taskResults: ReadResult[];
  if (!lastWave) {
    taskResults = await Promise.all(tasks.map(runTask));
  } else if (tasks.length === 0) {
    lastWave();
    taskResults = [];
  } else {
    const earlier = tasks.length > 1 ? await Promise.all(tasks.slice(0, -1).map(runTask)) : [];
    lastWave();
    const finalResult = await runTask(tasks[tasks.length - 1]!);
    taskResults = [...earlier, finalResult];
  }

  const resultsBySpec: ReadResult[][] = preparedSpecs.map(() => []);
  tasks.forEach((task, i) => {
    resultsBySpec[task.specIndex]!.push(taskResults[i]!);
  });

  for (let specIndex = 0; specIndex < preparedSpecs.length; specIndex++) {
    const prepared = preparedSpecs[specIndex]!;
    const chunkResults = resultsBySpec[specIndex]!;
    const { spec, outPaths } = prepared;
    const rowsByParent: Record<string, Record<string, unknown>[]> = Object.create(null);
    let totalCollected = 0;

    for (const { view: validatedChild, result: childResult } of chunkResults) {
      if (totalCollected >= CHILD_TOTAL_CAP) break;
      const pathToKey = new Map<string, string>();
      validatedChild.columns.forEach((col, i) => {
        if (childResult.columns[i] !== undefined && !pathToKey.has(col.path)) {
          pathToKey.set(col.path, childResult.columns[i]!);
        }
      });
      const byKeys = spec.by.map((col) => pathToKey.get(col) ?? col);

      for (const rawRow of childResult.rows) {
        if (totalCollected >= CHILD_TOTAL_CAP) break;
        const tuple: (string | number)[] = [];
        let valid = true;
        for (const byKey of byKeys) {
          const val = rawRow[byKey];
          if (typeof val !== 'string' && typeof val !== 'number') {
            valid = false;
            break;
          }
          tuple.push(val);
        }
        if (!valid) continue;
        const groupKey = parentGroupKey(pkCols, tuple);
        let bucket = rowsByParent[groupKey];
        if (!bucket) rowsByParent[groupKey] = bucket = [];
        if (bucket.length >= spec.limit) continue;
        const shaped: Record<string, unknown> = {};
        for (const path of outPaths) {
          const colKey = pathToKey.get(path) ?? path;
          if (path === '__proto__') {
            Object.defineProperty(shaped, path, { value: rawRow[colKey], enumerable: true, writable: true, configurable: true });
          } else {
            shaped[path] = rawRow[colKey];
          }
        }
        bucket.push(shaped);
        totalCollected += 1;
      }
    }
    included[spec.alias] = { rowsByParent };
  }

  return { ok: true, included };
}
