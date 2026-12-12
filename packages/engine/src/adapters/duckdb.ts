/**
 * Read-only DuckDB & local Parquet adapter (`duckdb:`, `*.duckdb`, `*.parquet`,
 * and directories of Parquet files).
 *
 * `@duckdb/node-api` is loaded dynamically only when a DuckDB or Parquet target
 * is opened. `.duckdb` files open with `{ access_mode: 'READ_ONLY' }`; Parquet
 * files and directories mount as virtual views inside an in-memory instance.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import {
  DUCKDB_STYLE,
  Refusal,
  boundStatement,
  buildWhere,
  clampLimit,
  clampOffset,
  countEachRows,
  countEachStatement,
  countStatement,
  countsTogether,
  dedupe,
  lanesStatement,
  looksWrappable,
  orderClause,
  refuseAnalyze,
  refuseStacked,
  trimStatement,
  withoutLaneRow,
  type Adapter,
  type AggregateRequest,
  type AggregateResult,
  type BreakdownResult,
  type CountItem,
  type CteRequest,
  type CteResult,
  type DeleteRequest,
  type DeleteResult,
  type DialectCapabilities,
  type ExplainRequest,
  type ExplainResult,
  type Filter,
  type InsertRequest,
  type InsertResult,
  type ProfileResult,
  type QueryRequest,
  type QueryResult,
  type ScopedReads,
  type SqlRequest,
  type SqlResult,
  type UpdateRequest,
  type UpdateResult,
  type ViewResult,
  type WriteTransaction,
} from './adapter.js';
import type { PoolRoleStats } from './poolMetrics.js';
import { AdapterCatalogCache, ManagedLane } from './poolRuntime.js';
import { createDialectScopedReads, runDialectAggregate, runDialectCte } from './dialectAnalytics.js';
import { refuseReservedText } from './reservedSql.js';
import { throwIfCancelled } from './statementControl.js';
import { observeStatement } from './telemetry/drivers.js';
import { CompiledQueryCache } from './viewCache.js';
import { WriteLanes, keyedLane } from './writeLanes.js';
import type { BreakdownDef } from '../shared/breakdown.js';
import type { RowScope } from '../shared/rowScope.js';
import { findTable, type DatabaseSchema, type TableMeta } from '../shared/schema.js';
import { markFixedViewCatalog, type ViewDef } from '../shared/view.js';
import {
  introspectDuckdbCatalog,
  introspectParquetViews,
  profileDuckdbTable,
  type DuckdbQueryResult,
  type DuckdbRunner,
} from './duckdbIntrospect.js';
import { duckdbRowSafe, duckdbValueSafe, escapeSqlString, qualifiedDuckdb } from './duckdbValues.js';
import { executeDuckdbTransaction, runDuckdbInsert, runDuckdbRemove, runDuckdbUpdate } from './duckdbWrites.js';

interface RawDuckDBReader {
  columnNames(): string[];
  getRowObjects(): Record<string, unknown>[];
  getRows(): unknown[][];
}

interface RawDuckDBConnection {
  runAndReadAll(sql: string, values?: unknown): Promise<RawDuckDBReader>;
  interrupt?(): void;
  closeSync?(): void;
  disconnectSync?(): void;
}

interface RawDuckDBInstance {
  connect(): Promise<RawDuckDBConnection>;
  closeSync?(): void;
}

interface RawDuckDBModule {
  DuckDBInstance: {
    create(path?: string, options?: Record<string, string>): Promise<RawDuckDBInstance>;
  };
}

export interface DuckdbAdapterOptions {
  readonly label?: string;
  readonly schemas?: readonly string[];
  /** Maximum concurrent read queries (default 4, clamped 1..64). */
  readonly readers?: number;
  /** Opt-in write support for `.duckdb` / `:memory:` targets (ignored for Parquet/CSV/JSONL/Iceberg files). */
  readonly writable?: boolean;
  /** Optional custom runner for tests without loading `@duckdb/node-api`. */
  readonly runner?: DuckdbRunner & { close?(): Promise<void> | void };
}

const sharedDuckdbCatalogs = new AdapterCatalogCache(64, 5 * 60_000);

type LakehouseFormat = 'parquet' | 'csv' | 'json' | 'iceberg';

interface LakehouseEntry {
  readonly viewName: string;
  readonly filePath: string;
  readonly format: LakehouseFormat;
}

type TargetMode =
  | { readonly kind: 'duckdb'; readonly path: string; readonly readOnly: boolean }
  | { readonly kind: 'parquet'; readonly files: readonly LakehouseEntry[] };

function formatForExtension(ext: string): LakehouseFormat | undefined {
  if (ext === '.parquet' || ext === '.pq') return 'parquet';
  if (ext === '.csv' || ext === '.tsv') return 'csv';
  if (ext === '.jsonl' || ext === '.ndjson') return 'json';
  return undefined;
}

function isIcebergTableDir(dirPath: string): boolean {
  const metaDir = join(dirPath, 'metadata');
  if (!existsSync(metaDir)) return false;
  try {
    if (!statSync(metaDir).isDirectory()) return false;
    return readdirSync(metaDir).some((name) => name.toLowerCase().endsWith('.metadata.json'));
  } catch {
    return false;
  }
}

function sanitizeViewName(filename: string, used: Set<string>): string {
  const stem =
    basename(filename, extname(filename))
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'parquet_table';
  const base = /^\d/.test(stem) ? `t_${stem}` : stem;
  let candidate = base;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base}_${n}`;
    n += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function classifyTarget(rawTarget: string, writable = false): TargetMode {
  if (/^duckdb:/i.test(rawTarget)) {
    const stripped = rawTarget.replace(/^duckdb:(\/\/)?/i, '') || ':memory:';
    const isMemory = stripped === ':memory:' || stripped === '';
    return { kind: 'duckdb', path: isMemory ? ':memory:' : stripped, readOnly: !isMemory && !writable };
  }
  const resolved = resolve(rawTarget);
  const ext = extname(resolved).toLowerCase();
  const singleFormat = formatForExtension(ext);
  if (singleFormat) {
    const used = new Set<string>();
    return {
      kind: 'parquet',
      files: [{ viewName: sanitizeViewName(resolved, used), filePath: resolved, format: singleFormat }],
    };
  }
  if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    const used = new Set<string>();
    if (isIcebergTableDir(resolved)) {
      return {
        kind: 'parquet',
        files: [{ viewName: sanitizeViewName(resolved, used), filePath: resolved, format: 'iceberg' }],
      };
    }
    const entries: LakehouseEntry[] = [];
    for (const name of readdirSync(resolved).sort()) {
      const fmt = formatForExtension(extname(name).toLowerCase());
      if (fmt) entries.push({ viewName: sanitizeViewName(name, used), filePath: join(resolved, name), format: fmt });
    }
    if (!entries.length) throw new Error(`Directory "${rawTarget}" contains no .parquet, .csv, .jsonl, or Iceberg data files.`);
    return { kind: 'parquet', files: entries };
  }
  const isMemory = rawTarget === ':memory:';
  return { kind: 'duckdb', path: isMemory ? ':memory:' : resolved, readOnly: !isMemory && !writable };
}

function lakehouseReaderExpr(file: LakehouseEntry): string {
  const escaped = escapeSqlString(file.filePath);
  switch (file.format) {
    case 'parquet':
      return `read_parquet(${escaped})`;
    case 'csv':
      return `read_csv_auto(${escaped})`;
    case 'json':
      return `read_json_auto(${escaped})`;
    case 'iceberg':
      return `iceberg_scan(${escaped})`;
  }
}

function fileVersionStamp(mode: TargetMode): string | null {
  try {
    if (mode.kind === 'duckdb') {
      if (!mode.readOnly || mode.path === ':memory:') return null;
      const st = statSync(mode.path);
      return `${st.mtimeMs}:${st.size}`;
    }
    return mode.files
      .map((f) => {
        const st = statSync(f.filePath);
        return `${f.viewName}:${st.mtimeMs}:${st.size}`;
      })
      .join('|');
  } catch {
    return null;
  }
}

async function loadDuckdbModule(): Promise<RawDuckDBModule> {
  try {
    const pkg = '@duckdb/node-api';
    return (await import(pkg)) as RawDuckDBModule;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw new Error('Install @duckdb/node-api to connect to DuckDB or Parquet files.');
    }
    throw error;
  }
}

function closeRawConnection(conn: RawDuckDBConnection): void {
  try {
    conn.closeSync?.();
    conn.disconnectSync?.();
  } catch {
    /* Ignore close errors on already-closed connections. */
  }
}

function readerToResult(reader: RawDuckDBReader): DuckdbQueryResult {
  const columns = reader.columnNames();
  let rowsCache: Record<string, unknown>[] | undefined;
  let arraysCache: unknown[][] | undefined;
  return {
    columns,
    get rows(): Record<string, unknown>[] {
      return (rowsCache ??= reader.getRowObjects());
    },
    get arrays(): unknown[][] {
      return (arraysCache ??= reader.getRows());
    },
  };
}

export class DuckdbAdapter implements Adapter {
  readonly dialect = 'duckdb' as const;
  private readonly mode: TargetMode;
  private readonly canWrite: boolean;
  private readonly label: string;
  private readonly schemas: readonly string[];
  private readonly injectedRunner?: DuckdbRunner & { close?(): Promise<void> | void };
  private readonly readLane: ManagedLane;
  private readonly writes = new WriteLanes();
  private readonly compiledCache = new CompiledQueryCache(DUCKDB_STYLE);
  private readonly catalogKey: string | null;
  private instance: RawDuckDBInstance | null = null;
  private readonly idleConnections: RawDuckDBConnection[] = [];
  private readonly allConnections = new Set<RawDuckDBConnection>();
  private opening: Promise<DuckdbRunner> | null = null;
  private schemaCache: DatabaseSchema | null = null;
  private closed = false;

  constructor(target: string, options: DuckdbAdapterOptions = {}) {
    this.mode = classifyTarget(target, options.writable === true);
    this.canWrite = options.writable === true && this.mode.kind === 'duckdb';
    this.label = options.label ?? (basename(target.replace(/^duckdb:(\/\/)?/i, '')) || 'duckdb');
    this.schemas = options.schemas ?? [];
    this.injectedRunner = options.runner;
    const readers =
      options.readers !== undefined && Number.isFinite(options.readers) ? Math.max(1, Math.min(64, Math.floor(options.readers))) : 4;
    this.readLane = new ManagedLane({ role: 'read', size: readers });
    this.catalogKey = options.runner
      ? null
      : this.mode.kind === 'duckdb'
        ? this.mode.readOnly
          ? `duckdb:${this.mode.path}|${[...this.schemas].sort().join(',')}`
          : null
        : `parquet:${this.mode.files.map((f) => f.filePath).join(',')}`;
  }

  dialectCapabilities(): DialectCapabilities {
    return {
      supportsExplainJson: true,
      supportsReturning: this.canWrite,
      supportsConcurrentIndex: false,
      supportsSsh: false,
      supportsWrites: this.canWrite,
    };
  }

  poolStats(): readonly PoolRoleStats[] {
    return [this.readLane.stats()];
  }

  poolMetrics(): readonly PoolRoleStats[] {
    return this.poolStats();
  }

  private async acquireConnection(): Promise<RawDuckDBConnection> {
    if (this.closed || !this.instance) throw new Error('DuckDB adapter is closed.');
    const reused = this.idleConnections.pop();
    if (reused) return reused;
    const created = await this.instance.connect();
    this.allConnections.add(created);
    return created;
  }

  private releaseConnection(conn: RawDuckDBConnection, destroy: boolean): void {
    if (destroy || this.closed) {
      this.allConnections.delete(conn);
      closeRawConnection(conn);
      return;
    }
    this.idleConnections.push(conn);
  }

  private wrapInjectedRunner(inner: DuckdbRunner): DuckdbRunner {
    return {
      query: (sql: string, params?: readonly unknown[]): Promise<DuckdbQueryResult> =>
        this.readLane.runSlot(() => observeStatement('duckdb', sql, params, () => inner.query(sql, params))),
    };
  }

  private async ensureRunner(): Promise<DuckdbRunner> {
    if (this.closed) throw new Error('DuckDB adapter is closed.');
    if (this.injectedRunner) return this.wrapInjectedRunner(this.injectedRunner);
    if (this.opening) return this.opening;

    this.opening = (async () => {
      const mod = await loadDuckdbModule();
      const dbPath = this.mode.kind === 'duckdb' ? this.mode.path : ':memory:';
      const createOpts: Record<string, string> | undefined =
        this.mode.kind === 'duckdb' && this.mode.readOnly ? { access_mode: 'READ_ONLY' } : undefined;
      this.instance = await mod.DuckDBInstance.create(dbPath, createOpts);

      /* Open one bootstrap connection to mount database-scoped lakehouse views (visible to every pooled connection). */
      const bootstrap = await this.instance.connect();
      this.allConnections.add(bootstrap);
      if (this.mode.kind === 'parquet') {
        if (this.mode.files.some((f) => f.format === 'iceberg')) {
          try {
            await bootstrap.runAndReadAll('INSTALL iceberg; LOAD iceberg;');
          } catch {
            try {
              await bootstrap.runAndReadAll('LOAD iceberg;');
            } catch {
              /* Surface the actual DuckDB extension error when iceberg_scan executes. */
            }
          }
        }
        for (const file of this.mode.files) {
          await bootstrap.runAndReadAll(`CREATE VIEW ${DUCKDB_STYLE.quote(file.viewName)} AS SELECT * FROM ${lakehouseReaderExpr(file)}`);
        }
      }
      this.idleConnections.push(bootstrap);

      const pooledRunner: DuckdbRunner = {
        query: (sql: string, params?: readonly unknown[]): Promise<DuckdbQueryResult> =>
          this.readLane.run(
            {
              acquire: () => this.acquireConnection(),
              release: (conn, destroy) => this.releaseConnection(conn, destroy),
              cancel: (conn) => {
                try {
                  conn.interrupt?.();
                } catch {
                  /* Best-effort per-connection DuckDB interrupt. */
                }
              },
            },
            (conn) =>
              observeStatement('duckdb', sql, params, async () => {
                const bound = params && params.length ? Object.fromEntries(params.map((v, i) => [String(i + 1), v])) : undefined;
                const reader = bound ? await conn.runAndReadAll(sql, bound) : await conn.runAndReadAll(sql);
                return readerToResult(reader);
              }),
          ),
      };
      return pooledRunner;
    })().catch((error) => {
      this.opening = null;
      throw error;
    });

    return this.opening;
  }

  async introspect(): Promise<DatabaseSchema> {
    const db = await this.ensureRunner();
    const version = this.catalogKey ? fileVersionStamp(this.mode) : null;
    if (this.catalogKey && version) {
      const kept = sharedDuckdbCatalogs.get(this.catalogKey, version);
      if (kept) {
        this.schemaCache = kept;
        return kept;
      }
    }
    const schema = markFixedViewCatalog(
      this.mode.kind === 'parquet'
        ? await introspectParquetViews(
            db,
            this.label,
            this.mode.files.map((f) => f.viewName),
          )
        : await introspectDuckdbCatalog(db, this.label, this.schemas),
    );
    this.schemaCache = schema;
    if (this.catalogKey && version) sharedDuckdbCatalogs.set(this.catalogKey, version, schema);
    return schema;
  }

  private async ensureSchema(): Promise<DatabaseSchema> {
    if (this.schemaCache) return this.schemaCache;
    return this.introspect();
  }

  private async resolveTable(tableId: string): Promise<TableMeta> {
    const schema = await this.ensureSchema();
    const found = findTable(schema, tableId);
    if (!found) throw new Error(`No table or view called "${tableId}" in this DuckDB source.`);
    return found;
  }

  async query(request: QueryRequest): Promise<QueryResult> {
    const started = performance.now();
    throwIfCancelled();
    const db = await this.ensureRunner();
    const table = await this.resolveTable(request.table);
    const validCols = new Set(table.columns.map((c) => c.name));

    const chosen = request.columns?.length ? request.columns : table.columns.map((c) => c.name);
    for (const c of chosen) {
      if (!validCols.has(c)) throw new Refusal(`Table "${request.table}" has no column "${c}".`);
    }
    for (const group of request.filter?.groups ?? []) {
      for (const c of group) {
        if (!validCols.has(c.column)) throw new Refusal(`Table "${request.table}" has no column "${c.column}".`);
      }
    }
    for (const o of request.orderBy ?? []) {
      if (!validCols.has(o.column)) throw new Refusal(`Table "${request.table}" has no column "${o.column}".`);
    }
    if (request.lanes && !validCols.has(request.lanes.by)) {
      throw new Refusal(`Table "${request.table}" has no column "${request.lanes.by}".`);
    }

    const limit = clampLimit(request.limit);
    const offset = clampOffset(request.offset);
    const where = buildWhere(request.filter, DUCKDB_STYLE, 1);
    const order = orderClause(request.orderBy, table, DUCKDB_STYLE, where.params.length + 1);
    const rel = qualifiedDuckdb({ schema: table.schema, name: table.name });

    let text: string;
    let params: unknown[];
    if (request.lanes) {
      const lanesLimit = clampLimit(request.lanes.limit);
      const cols = chosen.map((c) => `${DUCKDB_STYLE.quote('lanes')}.${DUCKDB_STYLE.quote(c)}`).join(', ');
      text = lanesStatement(
        DUCKDB_STYLE,
        {
          columns: cols,
          source: `${rel}${where.text}`,
          lane: DUCKDB_STYLE.quote(request.lanes.by),
          order: order.text,
        },
        where.params.length + order.params.length,
      );
      params = [...where.params, ...order.params, lanesLimit, limit, offset];
    } else {
      const n = where.params.length + order.params.length;
      const cols = chosen.map((c) => DUCKDB_STYLE.quote(c)).join(', ');
      text = `SELECT ${cols} FROM ${rel}${where.text}${order.text} LIMIT ${DUCKDB_STYLE.placeholder(n + 1)} OFFSET ${DUCKDB_STYLE.placeholder(n + 2)}`;
      params = [...where.params, ...order.params, limit, offset];
    }

    const res = await db.query(text, params);
    const rows = res.rows.map((row) => duckdbRowSafe(row, Boolean(request.binary)));
    return withoutLaneRow({
      columns: res.columns.length ? [...res.columns] : [...chosen],
      rows,
      ms: Math.round(performance.now() - started),
      sql: { text, params },
    });
  }

  async count(tableId: string, filter?: Filter, limit?: number): Promise<number> {
    throwIfCancelled();
    const db = await this.ensureRunner();
    const table = await this.resolveTable(tableId);
    const where = buildWhere(filter, DUCKDB_STYLE, 1);
    const rel = qualifiedDuckdb({ schema: table.schema, name: table.name });
    const res = await db.query(countStatement(`${rel}${where.text}`, limit), where.params);
    return Number(duckdbValueSafe(res.rows[0]?.n) ?? 0);
  }

  async countEach(items: readonly CountItem[], limit?: number): Promise<number[]> {
    throwIfCancelled();
    const db = await this.ensureRunner();
    const tables = await Promise.all(items.map((item) => this.resolveTable(item.table)));
    const together = countsTogether(this.schemaCache, items, limit);
    const statement = countEachStatement(
      items.map((item, i) => ({
        relation: qualifiedDuckdb({ schema: tables[i]!.schema, name: tables[i]!.name }),
        filter: item.filter,
      })),
      DUCKDB_STYLE,
      { limit, together },
    );
    const res = await db.query(statement.text, statement.params);
    return countEachRows(
      res.rows.map((r) => duckdbRowSafe(r)),
      items.length,
    );
  }

  async estimateCount(tableId: string): Promise<number | undefined> {
    const table = await this.resolveTable(tableId);
    if (table.isView) return undefined;
    if (this.mode.kind === 'duckdb') {
      const db = await this.ensureRunner();
      const res = await db.query(`SELECT estimated_size FROM duckdb_tables() WHERE schema_name = $1 AND table_name = $2`, [
        table.schema || 'main',
        table.name,
      ]);
      const raw = res.rows[0]?.estimated_size;
      if (raw !== undefined && raw !== null) {
        const n = Number(duckdbValueSafe(raw));
        if (Number.isFinite(n)) return n;
      }
    }
    return table.approxRows;
  }

  async runView(view: ViewDef, offset = 0): Promise<ViewResult> {
    const started = performance.now();
    throwIfCancelled();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    const { compiled, columnNames } = this.compiledCache.view(schema, view, offset);
    const res = await db.query(compiled.text, compiled.params);
    return {
      columns: [...columnNames],
      rows: res.rows.map((r) => duckdbRowSafe(r)),
      resolved: compiled.columns,
      joins: compiled.joins,
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params: compiled.params },
    };
  }

  async countView(view: ViewDef, limit?: number): Promise<number> {
    throwIfCancelled();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    const compiled = this.compiledCache.viewCount(schema, view, limit);
    const res = await db.query(compiled.text, compiled.params);
    return Number(duckdbValueSafe(res.rows[0]?.n) ?? 0);
  }

  async runBreakdown(breakdown: BreakdownDef, offset = 0): Promise<BreakdownResult> {
    const started = performance.now();
    throwIfCancelled();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    const { compiled, columnNames } = this.compiledCache.breakdown(schema, breakdown, offset);
    const res = await db.query(compiled.text, compiled.params);
    return {
      columns: [...columnNames],
      rows: res.rows.map((r) => duckdbRowSafe(r)),
      resolved: compiled.columns,
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params: compiled.params },
    };
  }

  async countBreakdown(breakdown: BreakdownDef, limit?: number): Promise<number> {
    throwIfCancelled();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    const compiled = this.compiledCache.breakdownCount(schema, breakdown, limit);
    const res = await db.query(compiled.text, compiled.params);
    return Number(duckdbValueSafe(res.rows[0]?.n) ?? 0);
  }

  async runSql(request: SqlRequest): Promise<SqlResult> {
    const started = performance.now();
    throwIfCancelled();
    if (request.write) throw new Refusal('DuckDB / Parquet connections are read-only.');
    const stacked = refuseStacked(request.text, 'duckdb');
    if (stacked) throw new Refusal(stacked);
    if (request.refuseReserved) refuseReservedText(request.text, 'duckdb');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');
    const first = clean.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/g, '');
    if (/^(?:insert|update|delete|drop|alter|create|copy|attach|detach|install|load|export|import|pragma|call|set|reset)\b/i.test(first)) {
      throw new Refusal(
        'DuckDB / Parquet connections only permit read-only SELECT, WITH, DESCRIBE, SHOW, SUMMARIZE, and EXPLAIN statements.',
      );
    }

    const db = await this.ensureRunner();
    const limit = clampLimit(request.limit);
    let bounded = false;
    let sqlText = clean;
    let res: DuckdbQueryResult;
    if (looksWrappable(clean)) {
      const wrapped = boundStatement(clean, limit);
      try {
        res = await db.query(wrapped);
        bounded = true;
        sqlText = wrapped;
      } catch {
        res = await db.query(clean);
      }
    } else {
      res = await db.query(clean);
    }

    const columns = dedupe([...res.columns]);
    const truncated = res.arrays.length > limit;
    const rows = (truncated ? res.arrays.slice(0, limit) : res.arrays).map((row) => row.map((cell) => duckdbValueSafe(cell)));
    return {
      columns,
      rows,
      ms: Math.round(performance.now() - started),
      truncated,
      bounded,
      sql: { text: sqlText, params: [] },
    };
  }

  async explainSql(request: ExplainRequest): Promise<ExplainResult> {
    const started = performance.now();
    throwIfCancelled();
    const stacked = refuseStacked(request.text, 'duckdb');
    if (stacked) throw new Refusal(stacked);
    const analyze = refuseAnalyze(request.text);
    if (analyze) throw new Refusal(analyze);
    if (request.refuseReserved) refuseReservedText(request.text, 'duckdb');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');

    const db = await this.ensureRunner();
    const res = await db.query(`EXPLAIN (FORMAT JSON) ${clean}`, request.params ?? []);
    const lines: string[] = [];
    for (const row of res.rows) {
      const value = row.explain_value ?? Object.values(row).at(-1);
      if (value !== undefined && value !== null) {
        lines.push(...String(value).split('\n'));
      }
    }
    return {
      plan: lines,
      ms: Math.round(performance.now() - started),
    };
  }

  async profile(tableId: string): Promise<ProfileResult> {
    throwIfCancelled();
    const db = await this.ensureRunner();
    const table = await this.resolveTable(tableId);
    return profileDuckdbTable(db, table);
  }

  async aggregate(request: AggregateRequest): Promise<AggregateResult> {
    throwIfCancelled();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    return runDialectAggregate(schema, request, DUCKDB_STYLE, (sql, params) => db.query(sql, params), duckdbRowSafe);
  }

  async cte(request: CteRequest): Promise<CteResult> {
    throwIfCancelled();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    return runDialectCte(schema, request, DUCKDB_STYLE, (sql, params) => db.query(sql, params), duckdbRowSafe);
  }

  async scopeReads(scope: RowScope): Promise<ScopedReads> {
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    return createDialectScopedReads(schema, scope, DUCKDB_STYLE, (sql, params) => db.query(sql, params), duckdbRowSafe);
  }

  private assertWritable(): void {
    if (!this.canWrite) {
      throw new Refusal(
        this.mode.kind === 'duckdb'
          ? 'DuckDB connection is read-only; set "writable": true to permit writes.'
          : 'Parquet, CSV, JSONL, and Iceberg file connections are read-only.',
      );
    }
  }

  async insert(request: InsertRequest): Promise<InsertResult> {
    this.assertWritable();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    return this.writes.run([], () => runDuckdbInsert(schema, request, (sql, params) => db.query(sql, params ?? [])));
  }

  async update(request: UpdateRequest): Promise<UpdateResult> {
    this.assertWritable();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    return this.writes.run(keyedLane(request), () => runDuckdbUpdate(schema, request, (sql, params) => db.query(sql, params ?? [])));
  }

  async remove(request: DeleteRequest): Promise<DeleteResult> {
    this.assertWritable();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    return this.writes.run(keyedLane(request), () => runDuckdbRemove(schema, request, (sql, params) => db.query(sql, params ?? [])));
  }

  async transaction<T>(run: (tx: WriteTransaction) => Promise<T>): Promise<T> {
    this.assertWritable();
    const db = await this.ensureRunner();
    const schema = await this.ensureSchema();
    return this.writes.run([], () => executeDuckdbTransaction(schema, (sql, params) => db.query(sql, params ?? []), run));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.readLane.close();
    this.schemaCache = null;
    if (this.injectedRunner?.close) {
      await this.injectedRunner.close();
      return;
    }
    for (const conn of this.allConnections) {
      closeRawConnection(conn);
    }
    this.allConnections.clear();
    this.idleConnections.length = 0;
    try {
      this.instance?.closeSync?.();
    } catch {
      /* Ignore close errors on already-closed instances. */
    }
    this.instance = null;
    this.opening = null;
  }
}
