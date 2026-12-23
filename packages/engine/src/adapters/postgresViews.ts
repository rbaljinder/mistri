/**
 * Compiled view and breakdown execution and parameter-template caching for
 * PostgreSQL (`PostgresAdapter.runView`, `countView`, `runBreakdown`,
 * `countBreakdown`).
 *
 * Extracted from `postgres.ts` as a leaf module so view SQL compilation caches
 * stay self-contained and invalidating them when the schema object changes is
 * owned in one place.
 */
import { POSTGRES_STYLE, type BreakdownResult, type ViewResult } from './adapter.js';
import type { PgQuery } from './postgresPool.js';
import { supportsArrayRowMode } from './postgresPrepared.js';
import { buildPgViewRows, toJsonSafe } from './postgresValues.js';
import { readsOf } from '../shared/query.js';
import type { DatabaseSchema } from '../shared/schema.js';
import { compileView, compileViewCount, type ViewDef } from '../shared/view.js';
import { compileBreakdown, compileBreakdownCount, type BreakdownDef } from '../shared/breakdown.js';

const PG_SIMPLE_VIEW_OPS = new Set(['=', '!=', '<', '<=', '>', '>=']);

function extractPgSimpleViewParams(view: ViewDef): { readonly masked: ViewDef; readonly values: unknown[] } | undefined {
  const filter = view.filter;
  if (
    !filter?.groups?.length ||
    view.computed !== undefined ||
    view.expressions !== undefined ||
    view.tagged !== undefined ||
    view.covered !== undefined ||
    view.aggregates !== undefined ||
    view.references !== undefined ||
    view.lanes !== undefined
  ) {
    return undefined;
  }
  const groups = filter.groups;
  const nonEmpty: number[] = [];
  for (let g = 0; g < groups.length; g++) {
    if (groups[g]!.length) nonEmpty.push(g);
  }
  if (!nonEmpty.length) return undefined;
  if (nonEmpty.length > 1) {
    const firstKeys = new Set<string>();
    for (const c of groups[nonEmpty[0]!]!) firstKeys.add(`${c.path}\0${c.op}`);
    for (let i = 1; i < nonEmpty.length && firstKeys.size; i++) {
      const present = new Set<string>();
      for (const c of groups[nonEmpty[i]!]!) present.add(`${c.path}\0${c.op}`);
      for (const k of firstKeys) if (!present.has(k)) firstKeys.delete(k);
    }
    if (firstKeys.size > 0) return undefined;
  }
  const values: unknown[] = [];
  const maskedGroups: NonNullable<ViewDef['filter']>['groups'] = [];
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!;
    if (!group.length) {
      maskedGroups.push([]);
      continue;
    }
    const maskedGroup = [];
    for (let i = 0; i < group.length; i++) {
      const c = group[i]!;
      const raw = c as unknown as Record<string, unknown>;
      if (
        raw.any !== undefined ||
        raw.within !== undefined ||
        raw.via !== undefined ||
        raw.other !== undefined ||
        raw.equality !== undefined
      ) {
        return undefined;
      }
      if (c.op === 'isNull' || c.op === 'isNotNull') {
        maskedGroup.push(c);
        continue;
      }
      if (
        !PG_SIMPLE_VIEW_OPS.has(c.op) ||
        typeof c.path !== 'string' ||
        c.path.includes('->') ||
        (typeof c.value !== 'string' && typeof c.value !== 'number' && typeof c.value !== 'boolean')
      ) {
        return undefined;
      }
      if (typeof c.value === 'string' && c.value.includes('\u0000')) {
        return undefined;
      }
      values.push(c.value);
      maskedGroup.push({ ...c, value: typeof c.value as unknown as typeof c.value });
    }
    maskedGroups.push(maskedGroup);
  }
  if (!values.length) return undefined;
  return { masked: { ...view, filter: { ...filter, groups: maskedGroups } }, values };
}

function pgParamsMatchPrefix(params: readonly unknown[], values: readonly unknown[]): boolean {
  if (params.length < values.length) return false;
  for (let i = 0; i < values.length; i++) {
    if (!Object.is(params[i], values[i])) return false;
  }
  return true;
}

/** Per-adapter compiled view & breakdown runner with schema-keyed SQL cache. */
export class PostgresViewRunner {
  private compiledViewSchema: DatabaseSchema | null = null;
  private readonly compiledViews = new Map<string, { compiled: ReturnType<typeof compileView>; columnNames: string[] }>();
  private readonly compiledViewCounts = new Map<string, ReturnType<typeof compileViewCount>>();
  private readonly compiledParamViews = new Map<
    string,
    { compiled: ReturnType<typeof compileView>; columnNames: string[]; tailParams: readonly unknown[] }
  >();
  private readonly compiledParamViewCounts = new Map<string, { text: string; tailParams: readonly unknown[] }>();
  private readonly compiledBreakdowns = new Map<string, { compiled: ReturnType<typeof compileBreakdown>; columnNames: string[] }>();
  private readonly compiledBreakdownCounts = new Map<string, ReturnType<typeof compileBreakdownCount>>();

  private ensureCache(schema: DatabaseSchema): void {
    if (this.compiledViewSchema !== schema) {
      this.compiledViews.clear();
      this.compiledViewCounts.clear();
      this.compiledParamViews.clear();
      this.compiledParamViewCounts.clear();
      this.compiledBreakdowns.clear();
      this.compiledBreakdownCounts.clear();
      this.compiledViewSchema = schema;
    }
  }

  async runView(db: PgQuery, schema: DatabaseSchema, view: ViewDef, offset = 0): Promise<ViewResult> {
    this.ensureCache(schema);
    let compiled: ReturnType<typeof compileView>;
    let columnNames: string[];
    let params: unknown[];

    const extracted = extractPgSimpleViewParams(view);
    if (extracted) {
      const pKey = `${offset}\u0000${JSON.stringify(extracted.masked)}`;
      const hit = this.compiledParamViews.get(pKey);
      if (hit) {
        compiled = hit.compiled;
        columnNames = hit.columnNames;
        params = hit.tailParams.length ? [...extracted.values, ...hit.tailParams] : extracted.values;
      } else {
        const read = readsOf(() => compileView(schema, view, POSTGRES_STYLE, offset));
        compiled = read.value;
        columnNames = compiled.columns.map((c) => c.name);
        params = [...compiled.params];
        if (read.clock === 0 && !read.reader && pgParamsMatchPrefix(compiled.params, extracted.values)) {
          if (this.compiledParamViews.size >= 256) this.compiledParamViews.delete(this.compiledParamViews.keys().next().value!);
          this.compiledParamViews.set(pKey, {
            compiled,
            columnNames,
            tailParams: compiled.params.slice(extracted.values.length),
          });
        }
      }
    } else {
      const key = `${offset}\u0000${JSON.stringify(view)}`;
      let entry = this.compiledViews.get(key);
      if (!entry) {
        const read = readsOf(() => compileView(schema, view, POSTGRES_STYLE, offset));
        entry = { compiled: read.value, columnNames: read.value.columns.map((c) => c.name) };
        if (read.clock === 0 && !read.reader) {
          if (this.compiledViews.size >= 256) this.compiledViews.delete(this.compiledViews.keys().next().value!);
          this.compiledViews.set(key, entry);
        }
      }
      compiled = entry.compiled;
      columnNames = entry.columnNames;
      params = [...compiled.params];
    }

    const started = performance.now();
    const result = await db.query({ text: compiled.text, values: params, rowMode: 'array' });
    const ms = Math.round(performance.now() - started);

    return {
      columns: columnNames,
      rows: buildPgViewRows(result.rows, columnNames, compiled.numericColumns),
      ms,
      sql: { text: compiled.text, params },
      resolved: compiled.columns,
      joins: compiled.joins,
    };
  }

  async runBreakdown(db: PgQuery, schema: DatabaseSchema, breakdown: BreakdownDef, offset = 0): Promise<BreakdownResult> {
    this.ensureCache(schema);
    const key = `${offset}\u0000${JSON.stringify(breakdown)}`;
    let entry = this.compiledBreakdowns.get(key);
    if (!entry) {
      const read = readsOf(() => compileBreakdown(schema, breakdown, POSTGRES_STYLE, offset));
      entry = { compiled: read.value, columnNames: read.value.columns.map((c) => c.name) };
      if (read.clock === 0 && !read.reader) {
        if (this.compiledBreakdowns.size >= 256) this.compiledBreakdowns.delete(this.compiledBreakdowns.keys().next().value!);
        this.compiledBreakdowns.set(key, entry);
      }
    }
    const { compiled, columnNames } = entry;
    const params = [...compiled.params];
    const started = performance.now();
    const rows = supportsArrayRowMode(db)
      ? buildPgViewRows((await db.query({ text: compiled.text, values: params, rowMode: 'array' })).rows, columnNames, undefined)
      : (await db.query(compiled.text, params)).rows.map(toJsonSafe);
    return {
      columns: columnNames,
      rows,
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params },
      resolved: compiled.columns,
    };
  }

  async countBreakdown(db: PgQuery, schema: DatabaseSchema, breakdown: BreakdownDef, limit?: number): Promise<number> {
    this.ensureCache(schema);
    const key = `${limit ?? ''}\u0000${JSON.stringify(breakdown)}`;
    let compiled = this.compiledBreakdownCounts.get(key);
    if (!compiled) {
      const read = readsOf(() => compileBreakdownCount(schema, breakdown, POSTGRES_STYLE, undefined, limit));
      compiled = read.value;
      if (read.clock === 0 && !read.reader) {
        if (this.compiledBreakdownCounts.size >= 256)
          this.compiledBreakdownCounts.delete(this.compiledBreakdownCounts.keys().next().value!);
        this.compiledBreakdownCounts.set(key, compiled);
      }
    }
    const params = [...compiled.params];
    if (supportsArrayRowMode(db)) {
      const result = await db.query({ text: compiled.text, values: params, rowMode: 'array' });
      const first = result.rows[0];
      return Number((Array.isArray(first) ? first[0] : (first as { n?: string })?.n) ?? 0);
    }
    const result = await db.query(compiled.text, params);
    return Number((result.rows[0] as { n?: string })?.n ?? 0);
  }

  async countView(db: PgQuery, schema: DatabaseSchema, view: ViewDef, limit?: number): Promise<number> {
    this.ensureCache(schema);
    let text: string;
    let params: unknown[];

    const extracted = extractPgSimpleViewParams(view);
    if (extracted) {
      const pKey = `${limit ?? ''}\u0000${JSON.stringify(extracted.masked)}`;
      const hit = this.compiledParamViewCounts.get(pKey);
      if (hit) {
        text = hit.text;
        params = hit.tailParams.length ? [...extracted.values, ...hit.tailParams] : extracted.values;
      } else {
        const read = readsOf(() => compileViewCount(schema, view, POSTGRES_STYLE, undefined, limit));
        text = read.value.text;
        params = [...read.value.params];
        if (read.clock === 0 && !read.reader && pgParamsMatchPrefix(read.value.params, extracted.values)) {
          if (this.compiledParamViewCounts.size >= 256)
            this.compiledParamViewCounts.delete(this.compiledParamViewCounts.keys().next().value!);
          this.compiledParamViewCounts.set(pKey, {
            text,
            tailParams: read.value.params.slice(extracted.values.length),
          });
        }
      }
    } else {
      const key = `${limit ?? ''}\u0000${JSON.stringify(view)}`;
      let compiled = this.compiledViewCounts.get(key);
      if (!compiled) {
        const read = readsOf(() => compileViewCount(schema, view, POSTGRES_STYLE, undefined, limit));
        compiled = read.value;
        if (read.clock === 0 && !read.reader) {
          if (this.compiledViewCounts.size >= 256) this.compiledViewCounts.delete(this.compiledViewCounts.keys().next().value!);
          this.compiledViewCounts.set(key, compiled);
        }
      }
      text = compiled.text;
      params = [...compiled.params];
    }
    const result = await db.query({ text, values: params, rowMode: 'array' });
    const first = result.rows[0];
    return Number((Array.isArray(first) ? first[0] : (first as { n?: string })?.n) ?? 0);
  }
}
