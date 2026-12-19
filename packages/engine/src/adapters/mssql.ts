/**
 * Read-only SQL Server / Azure SQL adapter (`mssql://`, `sqlserver://`).
 *
 * Uses optional `mssql` driver (loaded lazily on first query), connects with
 * `readOnlyIntent: true` and `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`,
 * quotes identifiers with brackets (`[schema].[table]`), binds parameters as
 * `@p1`, `@p2`, …, and pages with `OFFSET … ROWS FETCH NEXT … ROWS ONLY`.
 */
import {
  MSSQL_STYLE,
  Refusal,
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
  type ProfileLimits,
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
import { holdConnections } from './connectionBudget.js';
import { createDialectScopedReads, runDialectAggregate, runDialectCte } from './dialectAnalytics.js';
import type { PoolRoleStats } from './poolMetrics.js';
import { ManagedLane } from './poolRuntime.js';
import { refuseReservedText } from './reservedSql.js';
import { STATEMENT_TIMEOUT_MS, statementCap } from './statementControl.js';
import { observeStatement } from './telemetry/drivers.js';
import { CompiledQueryCache } from './viewCache.js';
import { WriteLanes, keyedLane } from './writeLanes.js';
import type { BreakdownDef } from '../shared/breakdown.js';
import type { RowScope } from '../shared/rowScope.js';
import { findTable, type DatabaseSchema } from '../shared/schema.js';
import { markFixedViewCatalog, type ViewDef } from '../shared/view.js';
import {
  introspectMssqlDatabase,
  mssqlRowSafe,
  mssqlValueSafe,
  profileMssqlTable,
  qualifiedMssql,
  type MssqlQueryResult,
  type MssqlRunner,
} from './mssqlIntrospect.js';
import { executeMssqlTransaction, runMssqlInsert, runMssqlRemove, runMssqlUpdate } from './mssqlWrites.js';

export { mssqlValueSafe };

export interface ParsedMssqlUrl {
  readonly server: string;
  readonly port: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
  readonly encrypt: boolean;
  readonly trustServerCertificate: boolean;
}

/** Parse a `mssql://` or `sqlserver://` connection URL into driver options. */
export function parseMssqlUrl(connectionString: string): ParsedMssqlUrl {
  const normalized = connectionString.replace(/^(?:mssql|sqlserver):\/\//i, 'http://');
  const url = new URL(normalized);
  const database = url.pathname.replace(/^\/+/, '') || url.searchParams.get('database') || undefined;
  const encryptParam = (url.searchParams.get('encrypt') ?? 'true').toLowerCase();
  const trustParam = (
    url.searchParams.get('trustServerCertificate') ??
    url.searchParams.get('trustservercertificate') ??
    'false'
  ).toLowerCase();
  return {
    server: url.hostname || 'localhost',
    port: url.port ? Number(url.port) : 1433,
    ...(url.username ? { user: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(database ? { database: decodeURIComponent(database) } : {}),
    encrypt: encryptParam !== 'false' && encryptParam !== '0',
    trustServerCertificate: trustParam === 'true' || trustParam === '1',
  };
}

function redactMssqlUrl(connectionString: string): string {
  try {
    const parsed = parseMssqlUrl(connectionString);
    return `${parsed.server}${parsed.database ? `/${parsed.database}` : ''}`;
  } catch {
    return 'mssql';
  }
}

interface RawMssqlRequest {
  arrayRowMode?: boolean;
  cancel?(): void;
  input(name: string, value: unknown): RawMssqlRequest;
  query(sql: string): Promise<{
    recordset?: Array<Record<string, unknown>> & { columns?: Record<string, { name?: string }> };
  }>;
}

interface RawMssqlTransaction {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  request(): RawMssqlRequest;
}

interface RawMssqlPool {
  connect(): Promise<RawMssqlPool>;
  request(): RawMssqlRequest;
  transaction(): RawMssqlTransaction;
  close(): Promise<void>;
}

interface RawMssqlModule {
  ConnectionPool: new (config: Record<string, unknown>) => RawMssqlPool;
}

export interface MssqlAdapterOptions {
  readonly label?: string;
  readonly schemas?: readonly string[];
  readonly readers?: number;
  readonly idleSeconds?: number;
  readonly connectTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
  /** Opt-in write support (`insert`, `update`, `remove`, `transaction`). Defaults to false (read-only). */
  readonly writable?: boolean;
  readonly runner?: MssqlRunner & { close?(): Promise<void> | void };
}

export class MssqlAdapter implements Adapter {
  readonly dialect = 'mssql' as const;
  private readonly parsed: ParsedMssqlUrl;
  private readonly label: string;
  private readonly schemas: readonly string[];
  private readonly readerLimit: number;
  private readonly idleSeconds: number;
  private readonly connectTimeoutMs: number;
  private readonly queryTimeoutMs: number;
  private readonly writable: boolean;
  private readonly injectedRunner?: MssqlRunner & { close?(): Promise<void> | void };
  private readonly readLane: ManagedLane;
  private readonly writes = new WriteLanes();
  private readonly compiledCache = new CompiledQueryCache(MSSQL_STYLE);
  private readonly releaseBudget: () => void;
  private poolPromise: Promise<RawMssqlPool> | null = null;
  private schemaCache: DatabaseSchema | null = null;
  private closed = false;

  constructor(connectionString: string, options: MssqlAdapterOptions = {}) {
    this.parsed = parseMssqlUrl(connectionString);
    this.label = options.label ?? redactMssqlUrl(connectionString);
    this.schemas = options.schemas ?? [];
    this.readerLimit =
      options.readers !== undefined && Number.isFinite(options.readers) ? Math.max(1, Math.min(64, Math.floor(options.readers))) : 4;
    this.idleSeconds = options.idleSeconds ?? 300;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.queryTimeoutMs = options.queryTimeoutMs ?? STATEMENT_TIMEOUT_MS;
    this.writable = options.writable === true;
    this.injectedRunner = options.runner;
    this.readLane = new ManagedLane({ role: 'read', size: this.readerLimit });
    this.releaseBudget = holdConnections(connectionString, this.readerLimit);
  }

  dialectCapabilities(): DialectCapabilities {
    return {
      supportsExplainJson: false,
      supportsReturning: this.writable,
      supportsConcurrentIndex: false,
      supportsSsh: true,
      supportsWrites: this.writable,
    };
  }

  poolStats(): readonly PoolRoleStats[] {
    return [this.readLane.stats()];
  }

  poolMetrics(): readonly PoolRoleStats[] {
    return this.poolStats();
  }

  private async ensurePool(): Promise<RawMssqlPool> {
    if (this.closed) throw new Error('SQL Server adapter is closed.');
    if (this.poolPromise) return this.poolPromise;
    this.poolPromise = (async () => {
      let mod: RawMssqlModule;
      try {
        const pkg = 'mssql';
        const imported = (await import(pkg)) as { default?: RawMssqlModule } & Partial<RawMssqlModule>;
        mod = (imported.ConnectionPool ? imported : imported.default) as RawMssqlModule;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
          throw new Error('Install mssql to connect to SQL Server.');
        }
        throw error;
      }
      const pool = new mod.ConnectionPool({
        server: this.parsed.server,
        port: this.parsed.port,
        ...(this.parsed.user !== undefined ? { user: this.parsed.user } : {}),
        ...(this.parsed.password !== undefined ? { password: this.parsed.password } : {}),
        ...(this.parsed.database !== undefined ? { database: this.parsed.database } : {}),
        connectionTimeout: this.connectTimeoutMs,
        requestTimeout: this.queryTimeoutMs,
        pool: { max: this.readerLimit, min: 0, idleTimeoutMillis: this.idleSeconds * 1000 },
        options: {
          encrypt: this.parsed.encrypt,
          trustServerCertificate: this.parsed.trustServerCertificate,
          readOnlyIntent: !this.writable,
        },
      });
      await pool.connect();
      await pool.request().query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      return pool;
    })().catch((error) => {
      this.poolPromise = null;
      throw error;
    });
    return this.poolPromise;
  }

  private async runQuery(
    sql: string,
    params: readonly unknown[] = [],
    options: { arrayRowMode?: boolean } = {},
  ): Promise<MssqlQueryResult> {
    if (this.injectedRunner) {
      return this.readLane.runSlot(() => observeStatement('mssql', sql, params, () => this.injectedRunner!.query(sql, params, options)));
    }
    let activeReq: RawMssqlRequest | null = null;
    return this.readLane.run<RawMssqlPool, MssqlQueryResult>(
      {
        acquire: () => this.ensurePool(),
        cancel: () => {
          try {
            activeReq?.cancel?.();
          } catch {
            /* Best-effort TDS attention cancel. */
          }
        },
        release: () => {
          activeReq = null;
        },
      },
      (pool) =>
        observeStatement('mssql', sql, params, async () => {
          const req = pool.request();
          activeReq = req;
          if (options.arrayRowMode) req.arrayRowMode = true;
          for (let i = 0; i < params.length; i += 1) {
            req.input(`p${i + 1}`, params[i]);
          }
          const res = await req.query(sql);
          const recordset = res.recordset ?? [];
          const colMeta = recordset.columns ?? {};
          if (options.arrayRowMode) {
            const columns = Object.values(colMeta).map((c) => c.name ?? '');
            const arrays = recordset as unknown as unknown[][];
            return { rows: [], columns, arrays };
          }
          const columns = Object.keys(colMeta).length ? Object.keys(colMeta) : recordset[0] ? Object.keys(recordset[0]) : [];
          return { rows: [...recordset], columns };
        }),
    );
  }

  private runner(): MssqlRunner {
    return { query: (sql, params, options) => this.runQuery(sql, params, options) };
  }

  async introspect(): Promise<DatabaseSchema> {
    const schema = markFixedViewCatalog(await introspectMssqlDatabase(this.runner(), this.label, this.schemas));
    this.schemaCache = schema;
    return schema;
  }

  private async ensureSchema(): Promise<DatabaseSchema> {
    if (this.schemaCache) return this.schemaCache;
    return this.introspect();
  }

  private async resolveLocated(tableId: string): Promise<{ schema: string; name: string }> {
    const schema = await this.ensureSchema();
    const found = findTable(schema, tableId);
    if (!found) throw new Error(`No table or view called "${tableId}" in this SQL Server database.`);
    return { schema: found.schema ?? 'dbo', name: found.name };
  }

  async query(request: QueryRequest): Promise<QueryResult> {
    const started = performance.now();
    const schema = await this.ensureSchema();
    const table = findTable(schema, request.table);
    if (!table) throw new Error(`No table or view called "${request.table}" in this SQL Server database.`);
    const validCols = new Set(table.columns.map((c) => c.name));
    const chosen = request.columns?.length ? request.columns : table.columns.map((c) => c.name);
    for (const c of chosen) if (!validCols.has(c)) throw new Refusal(`Table "${request.table}" has no column "${c}".`);
    for (const g of request.filter?.groups ?? []) {
      for (const c of g) if (!validCols.has(c.column)) throw new Refusal(`Table "${request.table}" has no column "${c.column}".`);
    }
    for (const o of request.orderBy ?? [])
      if (!validCols.has(o.column)) throw new Refusal(`Table "${request.table}" has no column "${o.column}".`);
    if (request.lanes && !validCols.has(request.lanes.by))
      throw new Refusal(`Table "${request.table}" has no column "${request.lanes.by}".`);

    const limit = clampLimit(request.limit);
    const offset = clampOffset(request.offset);
    const where = buildWhere(request.filter, MSSQL_STYLE, 1);
    const order = orderClause(request.orderBy, table, MSSQL_STYLE, where.params.length + 1);
    const rel = qualifiedMssql({ schema: table.schema ?? 'dbo', name: table.name });

    let text: string;
    let params: unknown[];
    if (request.lanes) {
      const lanesLimit = clampLimit(request.lanes.limit);
      const cols = chosen.map((c) => `${MSSQL_STYLE.quote('lanes')}.${MSSQL_STYLE.quote(c)}`).join(', ');
      text = lanesStatement(
        MSSQL_STYLE,
        {
          columns: cols,
          source: `${rel}${where.text}`,
          lane: MSSQL_STYLE.quote(request.lanes.by),
          order: order.text || ' ORDER BY (SELECT NULL)',
        },
        where.params.length + order.params.length,
      );
      params = [...where.params, ...order.params, lanesLimit, limit, offset];
    } else {
      const n = where.params.length + order.params.length;
      const cols = chosen.map((c) => MSSQL_STYLE.quote(c)).join(', ');
      const orderSql = order.text || ' ORDER BY (SELECT NULL)';
      const page = MSSQL_STYLE.pageClause!(MSSQL_STYLE.placeholder(n + 1), MSSQL_STYLE.placeholder(n + 2));
      text = `SELECT ${cols} FROM ${rel}${where.text}${orderSql}${page}`;
      params = [...where.params, ...order.params, limit, offset];
    }

    const res = await this.runQuery(text, params);
    const rows = res.rows.map((r) => mssqlRowSafe(r, Boolean(request.binary)));
    return withoutLaneRow({
      columns: res.columns.length ? res.columns : [...chosen],
      rows,
      ms: Math.round(performance.now() - started),
      sql: { text, params },
    });
  }

  async count(tableId: string, filter?: Filter, limit?: number): Promise<number> {
    const located = await this.resolveLocated(tableId);
    const where = buildWhere(filter, MSSQL_STYLE, 1);
    const rel = qualifiedMssql(located);
    const sql = countStatement(`${rel}${where.text}`, limit === undefined ? undefined : clampLimit(limit), MSSQL_STYLE);
    const res = await this.runQuery(sql, where.params);
    return Number(res.rows[0]?.n ?? 0);
  }

  async countEach(items: readonly CountItem[], limit?: number): Promise<number[]> {
    const located = await Promise.all(items.map((item) => this.resolveLocated(item.table)));
    const together = countsTogether(this.schemaCache, items, limit);
    const statement = countEachStatement(
      items.map((item, i) => ({ relation: qualifiedMssql(located[i]!), filter: item.filter })),
      MSSQL_STYLE,
      { limit: limit === undefined ? undefined : clampLimit(limit), together },
    );
    const res = await this.runQuery(statement.text, statement.params);
    return countEachRows(res.rows, items.length);
  }

  async estimateCount(tableId: string): Promise<number | undefined> {
    const schema = await this.ensureSchema();
    const table = findTable(schema, tableId);
    if (!table || table.isView) return undefined;
    const res = await this.runQuery(
      `SELECT SUM(p.row_count) AS approx_rows
         FROM sys.dm_db_partition_stats p
         JOIN sys.tables t ON t.object_id = p.object_id
         JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = @p1 AND t.name = @p2 AND p.index_id IN (0, 1)`,
      [table.schema || 'dbo', table.name],
    );
    const raw = res.rows[0]?.approx_rows;
    if (raw === null || raw === undefined) return table.approxRows;
    const n = Number(raw);
    return Number.isFinite(n) ? n : table.approxRows;
  }

  async runView(view: ViewDef, offset = 0): Promise<ViewResult> {
    const started = performance.now();
    const schema = await this.ensureSchema();
    const { compiled, columnNames } = this.compiledCache.view(schema, view, offset);
    const res = await this.runQuery(compiled.text, compiled.params);
    return {
      columns: [...columnNames],
      rows: res.rows.map((r) => mssqlRowSafe(r)),
      resolved: compiled.columns,
      joins: compiled.joins,
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params: compiled.params },
    };
  }

  async countView(view: ViewDef, limit?: number): Promise<number> {
    const schema = await this.ensureSchema();
    const compiled = this.compiledCache.viewCount(schema, view, undefined);
    const sql =
      limit === undefined
        ? compiled.text
        : `SELECT COUNT(*) AS n FROM (SELECT TOP (${clampLimit(limit)}) 1 AS one FROM (${compiled.text.replace(/^SELECT COUNT\(\*\) AS n FROM /, '')}) AS inner_v) AS bounded`;
    const res = await this.runQuery(limit === undefined ? compiled.text : sql, compiled.params);
    return Number(res.rows[0]?.n ?? 0);
  }

  async runBreakdown(breakdown: BreakdownDef, offset = 0): Promise<BreakdownResult> {
    const started = performance.now();
    const schema = await this.ensureSchema();
    const { compiled, columnNames } = this.compiledCache.breakdown(schema, breakdown, offset);
    const res = await this.runQuery(compiled.text, compiled.params);
    return {
      columns: [...columnNames],
      rows: res.rows.map((r) => mssqlRowSafe(r)),
      resolved: compiled.columns,
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params: compiled.params },
    };
  }

  async countBreakdown(breakdown: BreakdownDef, limit?: number): Promise<number> {
    const schema = await this.ensureSchema();
    const compiled = this.compiledCache.breakdownCount(schema, breakdown, undefined);
    const res = await this.runQuery(compiled.text, compiled.params);
    const total = Number(res.rows[0]?.n ?? 0);
    return limit !== undefined ? Math.min(total, clampLimit(limit)) : total;
  }

  async runSql(request: SqlRequest): Promise<SqlResult> {
    const started = performance.now();
    if (request.write) throw new Refusal('SQL Server connections are read-only.');
    const stacked = refuseStacked(request.text, 'mssql');
    if (stacked) throw new Refusal(stacked);
    if (request.refuseReserved) refuseReservedText(request.text, 'mssql');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');
    const first = clean.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/g, '');
    if (/^(?:insert|update|delete|merge|drop|alter|create|exec|execute|truncate|grant|revoke|deny|bulk)\b/i.test(first)) {
      throw new Refusal('SQL Server connections only permit read-only SELECT / WITH statements.');
    }
    void statementCap(request.timeoutMs);

    const limit = clampLimit(request.limit);
    let bounded = false;
    let sqlText = clean;
    let res: MssqlQueryResult;
    if (looksWrappable(clean)) {
      const wrapped = `SELECT TOP (${limit + 1}) * FROM (\n${clean}\n) AS mistri_bounded`;
      try {
        res = await this.runQuery(wrapped, [], { arrayRowMode: true });
        bounded = true;
        sqlText = wrapped;
      } catch {
        res = await this.runQuery(clean, [], { arrayRowMode: true });
      }
    } else {
      res = await this.runQuery(clean, [], { arrayRowMode: true });
    }

    const columns = dedupe(res.columns);
    const rawArrays = res.arrays ?? res.rows.map((r) => res.columns.map((c) => r[c]));
    const truncated = rawArrays.length > limit;
    const rows = (truncated ? rawArrays.slice(0, limit) : rawArrays).map((row) => row.map((v) => mssqlValueSafe(v)));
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
    const stacked = refuseStacked(request.text, 'mssql');
    if (stacked) throw new Refusal(stacked);
    const analyze = refuseAnalyze(request.text);
    if (analyze) throw new Refusal(analyze);
    if (request.refuseReserved) refuseReservedText(request.text, 'mssql');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');

    const res = await this.runQuery(`SET SHOWPLAN_TEXT ON;\n${clean}`, request.params ?? []);
    const plan = res.rows.map((r) => String(Object.values(r)[0] ?? ''));
    return { plan, ms: Math.round(performance.now() - started) };
  }

  async profile(tableId: string, limits?: ProfileLimits): Promise<ProfileResult> {
    const schema = await this.ensureSchema();
    const table = findTable(schema, tableId);
    if (!table) throw new Error(`No table or view called "${tableId}" in this SQL Server database.`);
    return profileMssqlTable(this.runner(), table, { schema: table.schema ?? 'dbo', name: table.name }, limits);
  }

  async aggregate(request: AggregateRequest): Promise<AggregateResult> {
    const schema = await this.ensureSchema();
    return runDialectAggregate(schema, request, MSSQL_STYLE, (sql, params) => this.runQuery(sql, params), mssqlRowSafe);
  }

  async cte(request: CteRequest): Promise<CteResult> {
    const schema = await this.ensureSchema();
    return runDialectCte(schema, request, MSSQL_STYLE, (sql, params) => this.runQuery(sql, params), mssqlRowSafe);
  }

  async scopeReads(scope: RowScope): Promise<ScopedReads> {
    const schema = await this.ensureSchema();
    return createDialectScopedReads(schema, scope, MSSQL_STYLE, (sql, params) => this.runQuery(sql, params), mssqlRowSafe);
  }

  private assertWritable(): void {
    if (!this.writable) throw new Refusal('SQL Server connection is read-only; set "writable": true to permit writes.');
  }

  async insert(request: InsertRequest): Promise<InsertResult> {
    this.assertWritable();
    const schema = await this.ensureSchema();
    return this.writes.run([], () => runMssqlInsert(schema, request, (sql, params) => this.runQuery(sql, params ?? [])));
  }

  async update(request: UpdateRequest): Promise<UpdateResult> {
    this.assertWritable();
    const schema = await this.ensureSchema();
    return this.writes.run(keyedLane(request), () => runMssqlUpdate(schema, request, (sql, params) => this.runQuery(sql, params ?? [])));
  }

  async remove(request: DeleteRequest): Promise<DeleteResult> {
    this.assertWritable();
    const schema = await this.ensureSchema();
    return this.writes.run(keyedLane(request), () => runMssqlRemove(schema, request, (sql, params) => this.runQuery(sql, params ?? [])));
  }

  async transaction<T>(run: (tx: WriteTransaction) => Promise<T>): Promise<T> {
    this.assertWritable();
    const schema = await this.ensureSchema();
    if (this.injectedRunner) {
      return this.writes.run([], () => executeMssqlTransaction(schema, (sql, params) => this.runQuery(sql, params ?? []), run));
    }
    return this.writes.run([], async () => {
      const pool = await this.ensurePool();
      const mssqlTx = pool.transaction();
      const exec = (sql: string, params: readonly unknown[] = []): Promise<MssqlQueryResult> =>
        observeStatement('mssql', sql, params, async () => {
          const req = mssqlTx.request();
          for (let i = 0; i < params.length; i += 1) {
            req.input(`p${i + 1}`, params[i]);
          }
          const res = await req.query(sql);
          const recordset = res.recordset ?? [];
          const colMeta = recordset.columns ?? {};
          const columns = Object.keys(colMeta).length ? Object.keys(colMeta) : recordset[0] ? Object.keys(recordset[0]) : [];
          return { rows: [...recordset], columns };
        });
      return executeMssqlTransaction(schema, exec, run, {
        begin: () => mssqlTx.begin(),
        commit: () => mssqlTx.commit(),
        rollback: () => mssqlTx.rollback(),
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.readLane.close();
    this.releaseBudget();
    this.schemaCache = null;
    if (this.injectedRunner?.close) {
      await this.injectedRunner.close();
      return;
    }
    if (this.poolPromise) {
      const pending = this.poolPromise;
      this.poolPromise = null;
      try {
        const pool = await pending;
        await pool.close();
      } catch {
        /* Ignore close errors. */
      }
    }
  }
}
