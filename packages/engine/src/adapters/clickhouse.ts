/**
 * Zero-dependency ClickHouse HTTP read-only adapter (`clickhouse://`, `ch://`,
 * `clickhouse+https://`, `ch+https://`).
 *
 * Uses native `fetch()` with `readonly=1` and `output_format_json_quote_64bit_integers=1`
 * so ClickHouse enforces read-only execution server-side and quotes all 64-bit integers
 * as JSON strings before `JSON.parse` can round them.
 */
import {
  CLICKHOUSE_STYLE,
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
  type DialectCapabilities,
  type ExplainRequest,
  type ExplainResult,
  type Filter,
  type ProfileLimits,
  type ProfileResult,
  type QueryRequest,
  type QueryResult,
  type ScopedReads,
  type SqlRequest,
  type SqlResult,
  type ViewResult,
} from './adapter.js';
import type { PoolRoleStats } from './poolMetrics.js';
import { AdapterCatalogCache, ManagedLane } from './poolRuntime.js';
import { createDialectScopedReads, runDialectAggregate, runDialectCte } from './dialectAnalytics.js';
import { refuseReservedText } from './reservedSql.js';
import { STATEMENT_TIMEOUT_MS, StatementStopped, statementCap } from './statementControl.js';
import { observeStatement } from './telemetry/drivers.js';
import { CompiledQueryCache } from './viewCache.js';
import type { BreakdownDef } from '../shared/breakdown.js';
import type { RowScope } from '../shared/rowScope.js';
import { isRuntimeTable } from '../shared/runtimeTables.js';
import { columnKind, findTable, isJsonType, type ColumnMeta, type DatabaseSchema, type TableMeta } from '../shared/schema.js';
import { markFixedViewCatalog, type ViewDef } from '../shared/view.js';

export interface ParsedClickhouseUrl {
  readonly baseUrl: string;
  readonly database?: string;
  readonly username?: string;
  readonly password?: string;
}

const SYSTEM_DATABASES = new Set(['system', 'information_schema', 'INFORMATION_SCHEMA']);

/** Parse `clickhouse://`, `ch://`, `clickhouse+https://`, or `ch+https://` into HTTP endpoint options. */
export function parseClickhouseUrl(connectionString: string): ParsedClickhouseUrl {
  const https = /^(?:clickhouse|ch)\+https:\/\//i.test(connectionString) || /^https:\/\//i.test(connectionString);
  const normalized = connectionString.replace(/^(?:clickhouse|ch)(?:\+https?)?:\/\//i, https ? 'https://' : 'http://');
  const url = new URL(normalized);
  const protocol = https || url.port === '8443' || url.port === '443' ? 'https:' : 'http:';
  const port = url.port || (protocol === 'https:' ? '8443' : '8123');
  const database = url.pathname.replace(/^\/+/, '') || url.searchParams.get('database') || undefined;
  return {
    baseUrl: `${protocol}//${url.hostname}:${port}`,
    ...(database ? { database: decodeURIComponent(database) } : {}),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

function redactClickhouseUrl(connectionString: string): string {
  try {
    const parsed = parseClickhouseUrl(connectionString);
    return `${new URL(parsed.baseUrl).hostname}${parsed.database ? `/${parsed.database}` : ''}`;
  } catch {
    return 'clickhouse';
  }
}

/** Parse ClickHouse `Enum8('open' = 1, 'paid' = 2)` / `Enum16(...)` into allowed string values. */
export function clickhouseEnumVocabulary(type: string): string[] | undefined {
  const inner = type.replace(/^Nullable\((.*)\)$/i, '$1').replace(/^LowCardinality\((.*)\)$/i, '$1');
  const match = /^Enum(?:8|16)\s*\(([\s\S]*)\)$/i.exec(inner.trim());
  if (!match) return undefined;
  const values: string[] = [];
  const itemRe = /'((?:[^'\\]|\\.|'')*)'\s*=\s*-?\d+/g;
  for (const hit of match[1]!.matchAll(itemRe)) {
    values.push(hit[1]!.replace(/''/g, "'").replace(/\\'/g, "'"));
  }
  return values.length ? values : undefined;
}

/**
 * Rewrite positional `?` placeholders outside quotes into ClickHouse server-side
 * typed query parameters (`{p1:Int64}`, `{p2:String}`, …) plus `param_pN` query entries.
 */
export function bindClickhouseParams(sql: string, params: readonly unknown[]): { text: string; queryParams: Record<string, string> } {
  if (!params.length) return { text: sql, queryParams: {} };
  const queryParams: Record<string, string> = {};
  let paramIdx = 0;
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (quote) {
      out += ch;
      if (ch === '\\' && quote !== '`' && i + 1 < sql.length) {
        out += sql[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote && sql[i + 1] === quote) {
        out += quote;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '?' && paramIdx < params.length) {
      const value = params[paramIdx]!;
      paramIdx += 1;
      const name = `p${paramIdx}`;
      if (value === null || value === undefined) {
        out += 'NULL';
      } else if (typeof value === 'boolean') {
        queryParams[`param_${name}`] = value ? 'true' : 'false';
        out += `{${name}:Bool}`;
      } else if (typeof value === 'bigint') {
        queryParams[`param_${name}`] = value.toString();
        out += `{${name}:Int64}`;
      } else if (typeof value === 'number') {
        if (Number.isInteger(value)) {
          queryParams[`param_${name}`] = String(value);
          out += `{${name}:Int64}`;
        } else {
          queryParams[`param_${name}`] = String(value);
          out += `{${name}:Float64}`;
        }
      } else {
        queryParams[`param_${name}`] = String(value);
        out += `{${name}:String}`;
      }
      continue;
    }
    out += ch;
  }
  return { text: out, queryParams };
}

function qualifiedClickhouse(at: { schema?: string; name: string }): string {
  return at.schema ? `${CLICKHOUSE_STYLE.quote(at.schema)}.${CLICKHOUSE_STYLE.quote(at.name)}` : CLICKHOUSE_STYLE.quote(at.name);
}

interface ClickhouseJsonCompact {
  meta?: Array<{ name: string; type: string }>;
  data?: unknown[][];
}

export interface ClickhouseAdapterOptions {
  readonly label?: string;
  readonly schemas?: readonly string[];
  /** Maximum concurrent HTTP read queries (default 8, clamped 1..64). */
  readonly readers?: number;
  /** Statement timeout in milliseconds (default STATEMENT_TIMEOUT_MS). */
  readonly queryTimeoutMs?: number;
  /** Custom `fetch` implementation for tests or custom HTTP transports. */
  readonly fetch?: typeof globalThis.fetch;
}

const sharedClickhouseCatalogs = new AdapterCatalogCache(64, 5 * 60_000);

export class ClickhouseAdapter implements Adapter {
  readonly dialect = 'clickhouse' as const;
  private readonly parsed: ParsedClickhouseUrl;
  private readonly label: string;
  private readonly schemas: readonly string[];
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly defaultTimeoutMs: number;
  private readonly readLane: ManagedLane;
  private readonly compiledCache = new CompiledQueryCache(CLICKHOUSE_STYLE);
  private readonly catalogKey: string | null;
  private schemaCache: DatabaseSchema | null = null;
  private closed = false;

  constructor(connectionString: string, options: ClickhouseAdapterOptions = {}) {
    this.parsed = parseClickhouseUrl(connectionString);
    this.label = options.label ?? redactClickhouseUrl(connectionString);
    this.schemas = options.schemas ?? [];
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.defaultTimeoutMs = options.queryTimeoutMs ?? STATEMENT_TIMEOUT_MS;
    const readers =
      options.readers !== undefined && Number.isFinite(options.readers) ? Math.max(1, Math.min(64, Math.floor(options.readers))) : 8;
    this.readLane = new ManagedLane({ role: 'read', size: readers });
    /* Only share catalogs across adapters using the real HTTP transport (never across mock fetch tests). */
    this.catalogKey = options.fetch ? null : `${this.parsed.baseUrl}/${this.parsed.database ?? ''}|${[...this.schemas].sort().join(',')}`;
  }

  dialectCapabilities(): DialectCapabilities {
    return {
      supportsExplainJson: true,
      supportsReturning: false,
      supportsConcurrentIndex: false,
      supportsSsh: true,
      supportsWrites: false,
    };
  }

  poolStats(): readonly PoolRoleStats[] {
    return [this.readLane.stats()];
  }

  poolMetrics(): readonly PoolRoleStats[] {
    return this.poolStats();
  }

  private async executeCompact(
    sql: string,
    params: readonly unknown[] = [],
    timeoutMs: number = this.defaultTimeoutMs,
  ): Promise<{ columns: string[]; arrays: unknown[][]; rows: Record<string, unknown>[] }> {
    if (this.closed) throw new Error('ClickHouse adapter is closed.');
    return this.readLane.runSlot((callerSignal) =>
      observeStatement('clickhouse', sql, params, async () => {
        const bound = bindClickhouseParams(sql, params);
        const url = new URL('/', this.parsed.baseUrl);
        url.searchParams.set('readonly', '1');
        url.searchParams.set('enable_http_compression', '1');
        url.searchParams.set('output_format_json_quote_64bit_integers', '1');
        url.searchParams.set('output_format_json_quote_64bit_floats', '0');
        url.searchParams.set('cancel_http_readonly_queries_on_client_close', '1');
        url.searchParams.set('max_execution_time', String(Math.max(1, Math.ceil(timeoutMs / 1000))));
        if (this.parsed.database) url.searchParams.set('database', this.parsed.database);
        for (const [k, v] of Object.entries(bound.queryParams)) {
          url.searchParams.set(k, v);
        }

        const headers: Record<string, string> = {
          'content-type': 'text/plain; charset=utf-8',
          'Accept-Encoding': 'gzip',
        };
        if (this.parsed.username) headers['X-ClickHouse-User'] = this.parsed.username;
        if (this.parsed.password) headers['X-ClickHouse-Key'] = this.parsed.password;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new StatementStopped('timeout', timeoutMs)), timeoutMs);
        const onCallerAbort = () => controller.abort(new StatementStopped('cancelled'));
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

        try {
          const body = `${trimStatement(bound.text)}\nFORMAT JSONCompact`;
          const response = await this.fetchImpl(url.toString(), {
            method: 'POST',
            headers,
            body,
            signal: controller.signal,
          });
          if (!response.ok) {
            const message = (await response.text()).trim();
            throw new Error(`ClickHouse error (${response.status}): ${message || response.statusText}`);
          }
          const payload = (await response.json()) as ClickhouseJsonCompact;
          const columns = (payload.meta ?? []).map((m) => m.name);
          const arrays = payload.data ?? [];
          const rows = arrays.map((arr) => {
            const obj: Record<string, unknown> = {};
            for (let i = 0; i < columns.length; i += 1) {
              obj[columns[i]!] = arr[i] ?? null;
            }
            return obj;
          });
          return { columns, arrays, rows };
        } catch (error) {
          if (callerSignal?.aborted) throw new StatementStopped('cancelled', undefined, { cause: error });
          if (controller.signal.aborted && controller.signal.reason instanceof StatementStopped) {
            throw controller.signal.reason;
          }
          throw error;
        } finally {
          clearTimeout(timer);
          callerSignal?.removeEventListener('abort', onCallerAbort);
        }
      }),
    );
  }

  private async executeText(sql: string, params: readonly unknown[] = [], timeoutMs = this.defaultTimeoutMs): Promise<string> {
    if (this.closed) throw new Error('ClickHouse adapter is closed.');
    return this.readLane.runSlot((callerSignal) =>
      observeStatement('clickhouse', sql, params, async () => {
        const bound = bindClickhouseParams(sql, params);
        const url = new URL('/', this.parsed.baseUrl);
        url.searchParams.set('readonly', '1');
        url.searchParams.set('enable_http_compression', '1');
        url.searchParams.set('cancel_http_readonly_queries_on_client_close', '1');
        url.searchParams.set('max_execution_time', String(Math.max(1, Math.ceil(timeoutMs / 1000))));
        if (this.parsed.database) url.searchParams.set('database', this.parsed.database);
        for (const [k, v] of Object.entries(bound.queryParams)) {
          url.searchParams.set(k, v);
        }
        const headers: Record<string, string> = {
          'content-type': 'text/plain; charset=utf-8',
          'Accept-Encoding': 'gzip',
        };
        if (this.parsed.username) headers['X-ClickHouse-User'] = this.parsed.username;
        if (this.parsed.password) headers['X-ClickHouse-Key'] = this.parsed.password;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new StatementStopped('timeout', timeoutMs)), timeoutMs);
        const onCallerAbort = () => controller.abort(new StatementStopped('cancelled'));
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

        try {
          const response = await this.fetchImpl(url.toString(), {
            method: 'POST',
            headers,
            body: trimStatement(bound.text),
            signal: controller.signal,
          });
          if (!response.ok) {
            const message = (await response.text()).trim();
            throw new Error(`ClickHouse error (${response.status}): ${message || response.statusText}`);
          }
          return response.text();
        } catch (error) {
          if (callerSignal?.aborted) throw new StatementStopped('cancelled', undefined, { cause: error });
          if (controller.signal.aborted && controller.signal.reason instanceof StatementStopped) {
            throw controller.signal.reason;
          }
          throw error;
        } finally {
          clearTimeout(timer);
          callerSignal?.removeEventListener('abort', onCallerAbort);
        }
      }),
    );
  }

  async introspect(): Promise<DatabaseSchema> {
    const effectiveSchemas = this.schemas.length
      ? this.schemas.filter((s) => !SYSTEM_DATABASES.has(s))
      : this.parsed.database
        ? [this.parsed.database]
        : [];
    const filter = effectiveSchemas.length
      ? `database IN (${effectiveSchemas.map(() => '?').join(', ')})`
      : `database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')`;

    let version: string | null = null;
    if (this.catalogKey) {
      try {
        const stamp = (
          await this.executeText(
            `SELECT toString(max(metadata_modification_time)), toString(count()) FROM system.tables WHERE ${filter} AND is_temporary = 0 FORMAT TabSeparated`,
            effectiveSchemas,
          )
        ).trim();
        if (stamp) {
          version = stamp;
          const kept = sharedClickhouseCatalogs.get(this.catalogKey, version);
          if (kept) {
            this.schemaCache = kept;
            return kept;
          }
        }
      } catch {
        /* Fall back to full introspection when metadata_modification_time is unavailable. */
      }
    }

    const [tablesRes, colsRes] = await Promise.all([
      this.executeCompact(
        `SELECT database, name, engine, total_rows, comment, sorting_key
           FROM system.tables
          WHERE ${filter} AND is_temporary = 0
          ORDER BY database, name`,
        effectiveSchemas,
      ),
      this.executeCompact(
        `SELECT database, table, name, type, default_expression, is_in_primary_key, is_in_sorting_key, comment
           FROM system.columns
          WHERE ${filter}
          ORDER BY database, table, position`,
        effectiveSchemas,
      ),
    ]);

    const rawTables = tablesRes.rows.filter((r) => {
      const name = String(r.name ?? '');
      const db = String(r.database ?? '');
      return name && !SYSTEM_DATABASES.has(db) && !isRuntimeTable(name);
    });
    const distinctDbs = new Set(rawTables.map((r) => String(r.database ?? 'default')));
    const singleDb = distinctDbs.size <= 1;
    const idOf = (db: string, name: string) => (singleDb ? name : `${db}.${name}`);

    const colsByTable = new Map<string, Record<string, unknown>[]>();
    for (const c of colsRes.rows) {
      const key = `${String(c.database ?? '')}.${String(c.table ?? '')}`;
      let list = colsByTable.get(key);
      if (!list) colsByTable.set(key, (list = []));
      list.push(c);
    }

    const tables: TableMeta[] = rawTables.map((t) => {
      const db = String(t.database ?? 'default');
      const name = String(t.name ?? '');
      const engine = String(t.engine ?? '');
      const isView = /view/i.test(engine);
      const rawCols = colsByTable.get(`${db}.${name}`) ?? [];
      const leading = new Set<string>();
      const columns: ColumnMeta[] = rawCols.map((c) => {
        const colName = String(c.name ?? '');
        const colType = String(c.type ?? 'String');
        const primaryKey = Boolean(Number(c.is_in_primary_key ?? 0));
        if (primaryKey || Boolean(Number(c.is_in_sorting_key ?? 0))) leading.add(colName);
        const allowed = clickhouseEnumVocabulary(colType);
        const defExpr = c.default_expression ? String(c.default_expression) : undefined;
        return {
          name: colName,
          type: colType,
          nullable: /^Nullable\(/i.test(colType),
          primaryKey,
          ...(defExpr ? { default: defExpr, hasDefault: true } : {}),
          ...(allowed ? { allowed } : {}),
          ...(c.comment ? { comment: String(c.comment) } : {}),
        };
      });
      const approxRows = t.total_rows != null ? Number(t.total_rows) : undefined;
      return {
        id: idOf(db, name),
        name,
        schema: db,
        columns,
        ...(approxRows !== undefined && Number.isFinite(approxRows) && !isView ? { approxRows } : {}),
        ...(t.comment ? { comment: String(t.comment) } : {}),
        isView,
        ...(leading.size ? { indexed: [...leading] } : {}),
      };
    });

    const schema = markFixedViewCatalog({
      label: this.label,
      dialect: 'clickhouse',
      tables,
      foreignKeys: [],
      readAt: new Date().toISOString(),
    });
    this.schemaCache = schema;
    if (this.catalogKey && version) sharedClickhouseCatalogs.set(this.catalogKey, version, schema);
    return schema;
  }

  private async ensureSchema(): Promise<DatabaseSchema> {
    if (this.schemaCache) return this.schemaCache;
    return this.introspect();
  }

  private async resolveTable(tableId: string): Promise<TableMeta> {
    const schema = await this.ensureSchema();
    const found = findTable(schema, tableId);
    if (!found) throw new Error(`No table or view called "${tableId}" in this ClickHouse database.`);
    return found;
  }

  async query(request: QueryRequest): Promise<QueryResult> {
    const started = performance.now();
    const table = await this.resolveTable(request.table);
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
    const where = buildWhere(request.filter, CLICKHOUSE_STYLE, 1);
    const order = orderClause(request.orderBy, table, CLICKHOUSE_STYLE, where.params.length + 1);
    const rel = qualifiedClickhouse({ schema: table.schema, name: table.name });

    let text: string;
    let params: unknown[];
    if (request.lanes) {
      const lanesLimit = clampLimit(request.lanes.limit);
      const cols = chosen.map((c) => `${CLICKHOUSE_STYLE.quote('lanes')}.${CLICKHOUSE_STYLE.quote(c)}`).join(', ');
      text = lanesStatement(
        CLICKHOUSE_STYLE,
        {
          columns: cols,
          source: `${rel}${where.text}`,
          lane: CLICKHOUSE_STYLE.quote(request.lanes.by),
          order: order.text,
        },
        where.params.length + order.params.length,
      );
      params = [...where.params, ...order.params, lanesLimit, limit, offset];
    } else {
      const cols = chosen.map((c) => CLICKHOUSE_STYLE.quote(c)).join(', ');
      text = `SELECT ${cols} FROM ${rel}${where.text}${order.text} LIMIT ? OFFSET ?`;
      params = [...where.params, ...order.params, limit, offset];
    }

    const res = await this.executeCompact(text, params);
    return withoutLaneRow({
      columns: res.columns.length ? res.columns : [...chosen],
      rows: res.rows,
      ms: Math.round(performance.now() - started),
      sql: { text, params },
    });
  }

  async count(tableId: string, filter?: Filter, limit?: number): Promise<number> {
    const table = await this.resolveTable(tableId);
    const where = buildWhere(filter, CLICKHOUSE_STYLE, 1);
    const rel = qualifiedClickhouse({ schema: table.schema, name: table.name });
    const res = await this.executeCompact(countStatement(`${rel}${where.text}`, limit), where.params);
    return Number(res.rows[0]?.n ?? 0);
  }

  async countEach(items: readonly CountItem[], limit?: number): Promise<number[]> {
    const tables = await Promise.all(items.map((item) => this.resolveTable(item.table)));
    const together = countsTogether(this.schemaCache, items, limit);
    const statement = countEachStatement(
      items.map((item, i) => ({
        relation: qualifiedClickhouse({ schema: tables[i]!.schema, name: tables[i]!.name }),
        filter: item.filter,
      })),
      CLICKHOUSE_STYLE,
      { limit, together },
    );
    const res = await this.executeCompact(statement.text, statement.params);
    return countEachRows(res.rows, items.length);
  }

  async estimateCount(tableId: string): Promise<number | undefined> {
    const table = await this.resolveTable(tableId);
    if (table.isView) return undefined;
    const raw = (
      await this.executeText(`SELECT total_rows FROM system.tables WHERE database = ? AND name = ? FORMAT TabSeparated`, [
        table.schema ?? this.parsed.database ?? 'default',
        table.name,
      ])
    ).trim();
    if (!raw || raw === '\\N') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  async runView(view: ViewDef, offset = 0): Promise<ViewResult> {
    const started = performance.now();
    const schema = await this.ensureSchema();
    const { compiled, columnNames } = this.compiledCache.view(schema, view, offset);
    const res = await this.executeCompact(compiled.text, compiled.params);
    return {
      columns: [...columnNames],
      rows: res.rows,
      resolved: compiled.columns,
      joins: compiled.joins,
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params: compiled.params },
    };
  }

  async countView(view: ViewDef, limit?: number): Promise<number> {
    const schema = await this.ensureSchema();
    const compiled = this.compiledCache.viewCount(schema, view, limit);
    const res = await this.executeCompact(compiled.text, compiled.params);
    return Number(res.rows[0]?.n ?? 0);
  }

  async runBreakdown(breakdown: BreakdownDef, offset = 0): Promise<BreakdownResult> {
    const started = performance.now();
    const schema = await this.ensureSchema();
    const { compiled, columnNames } = this.compiledCache.breakdown(schema, breakdown, offset);
    const res = await this.executeCompact(compiled.text, compiled.params);
    return {
      columns: [...columnNames],
      rows: res.rows,
      resolved: compiled.columns,
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params: compiled.params },
    };
  }

  async countBreakdown(breakdown: BreakdownDef, limit?: number): Promise<number> {
    const schema = await this.ensureSchema();
    const compiled = this.compiledCache.breakdownCount(schema, breakdown, limit);
    const res = await this.executeCompact(compiled.text, compiled.params);
    return Number(res.rows[0]?.n ?? 0);
  }

  async aggregate(request: AggregateRequest): Promise<AggregateResult> {
    const schema = await this.ensureSchema();
    return runDialectAggregate(schema, request, CLICKHOUSE_STYLE, (sql, params) => this.executeCompact(sql, params));
  }

  async cte(request: CteRequest): Promise<CteResult> {
    const schema = await this.ensureSchema();
    return runDialectCte(schema, request, CLICKHOUSE_STYLE, (sql, params) => this.executeCompact(sql, params));
  }

  async scopeReads(scope: RowScope): Promise<ScopedReads> {
    const schema = await this.ensureSchema();
    return createDialectScopedReads(schema, scope, CLICKHOUSE_STYLE, (sql, params) => this.executeCompact(sql, params));
  }

  async runSql(request: SqlRequest): Promise<SqlResult> {
    const started = performance.now();
    if (request.write) throw new Refusal('ClickHouse connections are read-only.');
    const stacked = refuseStacked(request.text, 'clickhouse');
    if (stacked) throw new Refusal(stacked);
    if (request.refuseReserved) refuseReservedText(request.text, 'clickhouse');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');

    const limit = clampLimit(request.limit);
    const capMs = statementCap(request.timeoutMs);
    let bounded = false;
    let sqlText = clean;
    let res;
    if (looksWrappable(clean)) {
      const wrapped = boundStatement(clean, limit);
      try {
        res = await this.executeCompact(wrapped, [], capMs);
        bounded = true;
        sqlText = wrapped;
      } catch {
        res = await this.executeCompact(clean, [], capMs);
      }
    } else {
      res = await this.executeCompact(clean, [], capMs);
    }
    const columns = dedupe(res.columns);
    const truncated = res.arrays.length > limit;
    const rows = truncated ? res.arrays.slice(0, limit) : res.arrays;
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
    const stacked = refuseStacked(request.text, 'clickhouse');
    if (stacked) throw new Refusal(stacked);
    const analyze = refuseAnalyze(request.text);
    if (analyze) throw new Refusal(analyze);
    if (request.refuseReserved) refuseReservedText(request.text, 'clickhouse');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');

    const text = await this.executeText(`EXPLAIN json = 1 ${clean}`, request.params ?? []);
    return {
      plan: text.trim().split('\n'),
      ms: Math.round(performance.now() - started),
    };
  }

  async profile(tableId: string, limits: ProfileLimits = {}): Promise<ProfileResult> {
    const started = performance.now();
    const table = await this.resolveTable(tableId);
    const scanAtMost = limits.scanAtMost ?? 100_000;
    const sampleSize = limits.sampleSize ?? 10_000;
    const rel = qualifiedClickhouse({ schema: table.schema, name: table.name });

    const cntRes = await this.executeCompact(`SELECT count() AS n FROM ${rel}`);
    const totalRows = Number(cntRes.rows[0]?.n ?? 0);
    const sampling = totalRows > scanAtMost;
    const sourceRef = sampling ? `(SELECT * FROM ${rel} LIMIT ${sampleSize})` : rel;
    const denom = sampling ? Math.min(totalRows, sampleSize) : totalRows;

    const columns = [];
    for (const col of table.columns) {
      const q = CLICKHOUSE_STYLE.quote(col.name);
      const kind = columnKind(col.type);
      const canRange = kind !== 'other' && !isJsonType(col.type);
      const sql = canRange
        ? `SELECT countIf(isNull(${q})) AS nulls, uniq(${q}) AS dist, min(${q}) AS lo, max(${q}) AS hi FROM ${sourceRef}`
        : `SELECT countIf(isNull(${q})) AS nulls, uniq(${q}) AS dist FROM ${sourceRef}`;
      const agg = await this.executeCompact(sql);
      const row = agg.rows[0] ?? {};
      columns.push({
        column: col.name,
        type: col.type,
        nullFrac: denom > 0 ? Number(row.nulls ?? 0) / denom : 0,
        distinct: Number(row.dist ?? 0),
        ...(canRange && row.lo != null ? { min: row.lo } : {}),
        ...(canRange && row.hi != null ? { max: row.hi } : {}),
      });
    }

    return {
      table: table.id,
      rows: totalRows,
      columns,
      source: sampling ? 'sample' : 'scan',
      ...(sampling ? { sampled: denom } : {}),
      ms: Math.round(performance.now() - started),
    };
  }

  async ddl(tableId: string): Promise<string | undefined> {
    const table = await this.resolveTable(tableId);
    const rel = qualifiedClickhouse({ schema: table.schema, name: table.name });
    const text = await this.executeText(`SHOW CREATE TABLE ${rel}`);
    return text.trim() || undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.readLane.close();
    this.schemaCache = null;
  }
}
