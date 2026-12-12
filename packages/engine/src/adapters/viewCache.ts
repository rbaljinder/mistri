/**
 * Schema-keyed compiled SQL cache for `compileView`, `compileViewCount`,
 * `compileBreakdown`, and `compileBreakdownCount`, shared across multi-dialect
 * adapters (MySQL, DuckDB, MSSQL, ClickHouse).
 *
 * Invalidates automatically when the `DatabaseSchema` identity changes and
 * skips caching any definition whose compilation depended on wall-clock time
 * (`readsOf().clock > 0`) or reader context (`readsOf().reader`).
 */
import type { SqlStyle } from '../shared/filter.js';
import { readsOf } from '../shared/query.js';
import type { DatabaseSchema } from '../shared/schema.js';
import { compileView, compileViewCount, type ViewDef } from '../shared/view.js';
import { compileBreakdown, compileBreakdownCount, type BreakdownDef } from '../shared/breakdown.js';

const DEFAULT_MAX_ENTRIES = 256;

interface CachedViewEntry {
  readonly compiled: ReturnType<typeof compileView>;
  readonly columnNames: readonly string[];
}

interface CachedBreakdownEntry {
  readonly compiled: ReturnType<typeof compileBreakdown>;
  readonly columnNames: readonly string[];
}

/** Bounded schema-keyed SQL compilation cache for view and breakdown queries. */
export class CompiledQueryCache {
  private cachedSchema: DatabaseSchema | null = null;
  private readonly views = new Map<string, CachedViewEntry>();
  private readonly viewCounts = new Map<string, ReturnType<typeof compileViewCount>>();
  private readonly breakdowns = new Map<string, CachedBreakdownEntry>();
  private readonly breakdownCounts = new Map<string, ReturnType<typeof compileBreakdownCount>>();

  constructor(
    private readonly style: SqlStyle,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
  ) {}

  private ensureSchema(schema: DatabaseSchema): void {
    if (this.cachedSchema !== schema) {
      this.views.clear();
      this.viewCounts.clear();
      this.breakdowns.clear();
      this.breakdownCounts.clear();
      this.cachedSchema = schema;
    }
  }

  /** Compile (or return cached) view SQL and precomputed column names. */
  view(schema: DatabaseSchema, def: ViewDef, offset = 0): CachedViewEntry {
    this.ensureSchema(schema);
    const key = `${offset}\u0000${JSON.stringify(def)}`;
    let entry = this.views.get(key);
    if (!entry) {
      const read = readsOf(() => compileView(schema, def, this.style, offset));
      entry = { compiled: read.value, columnNames: read.value.columns.map((c) => c.name) };
      if (read.clock === 0 && !read.reader) {
        if (this.views.size >= this.maxEntries) this.views.delete(this.views.keys().next().value!);
        this.views.set(key, entry);
      }
    }
    return entry;
  }

  /** Compile (or return cached) view count SQL. */
  viewCount(schema: DatabaseSchema, def: ViewDef, limit?: number): ReturnType<typeof compileViewCount> {
    this.ensureSchema(schema);
    const key = `${limit ?? ''}\u0000${JSON.stringify(def)}`;
    let compiled = this.viewCounts.get(key);
    if (!compiled) {
      const read = readsOf(() => compileViewCount(schema, def, this.style, undefined, limit));
      compiled = read.value;
      if (read.clock === 0 && !read.reader) {
        if (this.viewCounts.size >= this.maxEntries) this.viewCounts.delete(this.viewCounts.keys().next().value!);
        this.viewCounts.set(key, compiled);
      }
    }
    return compiled;
  }

  /** Compile (or return cached) breakdown SQL and precomputed column names. */
  breakdown(schema: DatabaseSchema, def: BreakdownDef, offset = 0): CachedBreakdownEntry {
    this.ensureSchema(schema);
    const key = `${offset}\u0000${JSON.stringify(def)}`;
    let entry = this.breakdowns.get(key);
    if (!entry) {
      const read = readsOf(() => compileBreakdown(schema, def, this.style, offset));
      entry = { compiled: read.value, columnNames: read.value.columns.map((c) => c.name) };
      if (read.clock === 0 && !read.reader) {
        if (this.breakdowns.size >= this.maxEntries) this.breakdowns.delete(this.breakdowns.keys().next().value!);
        this.breakdowns.set(key, entry);
      }
    }
    return entry;
  }

  /** Compile (or return cached) breakdown count SQL. */
  breakdownCount(schema: DatabaseSchema, def: BreakdownDef, limit?: number): ReturnType<typeof compileBreakdownCount> {
    this.ensureSchema(schema);
    const key = `${limit ?? ''}\u0000${JSON.stringify(def)}`;
    let compiled = this.breakdownCounts.get(key);
    if (!compiled) {
      const read = readsOf(() => compileBreakdownCount(schema, def, this.style, undefined, limit));
      compiled = read.value;
      if (read.clock === 0 && !read.reader) {
        if (this.breakdownCounts.size >= this.maxEntries) this.breakdownCounts.delete(this.breakdownCounts.keys().next().value!);
        this.breakdownCounts.set(key, compiled);
      }
    }
    return compiled;
  }
}
