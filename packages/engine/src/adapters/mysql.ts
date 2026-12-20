/**
 * MySQL 8 / MariaDB read+write adapter (`mysql://`, `mariadb://`).
 *
 * Browsing runs exclusively on the read pool (`SET SESSION TRANSACTION READ ONLY`,
 * `MAX_EXECUTION_TIME` / `max_statement_time`, `multipleStatements: false`,
 * `supportBigNumbers: true, bigNumberStrings: true`). Writes open a separate
 * write pool lazily and serialize through `Serial`.
 */
import {
  MYSQL_STYLE,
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
import type { PoolRoleStats } from './poolMetrics.js';
import { AdapterCatalogCache } from './poolRuntime.js';
import { createDialectScopedReads, runDialectAggregate, runDialectCte } from './dialectAnalytics.js';
import { databaseOf } from './connectionBudget.js';
import { noteWrite } from './replicas.js';
import { refuseReservedText } from './reservedSql.js';
import { statementCap, throwIfCancelled } from './statementControl.js';
import { WriteLanes, keyedLane } from './writeLanes.js';
import { MysqlPoolManager, type MysqlConnectionOptions, type MysqlQuery } from './mysqlPool.js';
import { introspectMysqlDatabase, profileMysqlTable, type MysqlColumnRow, type MysqlLocated } from './mysqlIntrospect.js';
import { runMysqlInsert, runMysqlRemove, runMysqlUpdate, type MysqlWriteHost } from './mysqlWrites.js';
import { executeMysqlTransaction } from './mysqlTransactions.js';
import {
  isMysqlRuntimeRelation,
  isMysqlSystemSchema,
  mysqlRowSafe,
  mysqlValueSafe,
  mysqlWithBytes,
  qualifiedMysql,
  redactMysqlUrl,
} from './mysqlValues.js';
import { CompiledQueryCache } from './viewCache.js';
import type { BreakdownDef } from '../shared/breakdown.js';
import type { RowScope } from '../shared/rowScope.js';
import { findTable, type DatabaseSchema } from '../shared/schema.js';
import { markFixedViewCatalog, type ViewDef } from '../shared/view.js';

const sharedMysqlCatalogs = new AdapterCatalogCache(128, 5 * 60_000);
const MYSQL_SCHEMA_MOVED_CODES = new Set(['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_BAD_DB_ERROR']);

interface CachedMysqlColumns {
  readonly rows: MysqlColumnRow[];
  readonly validCols: ReadonlySet<string>;
  readonly allCols: readonly string[];
  readonly allQuoted: string;
}

function mysqlSchemaMoved(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && MYSQL_SCHEMA_MOVED_CODES.has(code);
}

export class MysqlAdapter implements Adapter {
  readonly dialect = 'mysql' as const;
  private readonly pools: MysqlPoolManager;
  private readonly writes = new WriteLanes();
  private readonly compiledCache = new CompiledQueryCache(MYSQL_STYLE);
  private readonly catalogKey: string | null;
  private schemaCache: DatabaseSchema | null = null;
  private readonly columnCache = new Map<string, CachedMysqlColumns>();

  constructor(
    connectionString: string,
    private readonly label = redactMysqlUrl(connectionString),
    private readonly schemas: string[] = [],
    poolOptions?: MysqlConnectionOptions,
    pools?: MysqlPoolManager,
  ) {
    this.pools = pools ?? new MysqlPoolManager(connectionString, poolOptions);
    /* Only share across adapters when using a real network target (never across mock pools in tests). */
    this.catalogKey = poolOptions?.createPool || pools ? null : `${databaseOf(connectionString)}|${[...schemas].sort().join(',')}`;
  }

  private watched<T>(work: Promise<T>): Promise<T> {
    return work.catch((error) => {
      if (mysqlSchemaMoved(error)) {
        this.schemaCache = null;
        this.columnCache.clear();
        if (this.catalogKey) sharedMysqlCatalogs.forget(this.catalogKey);
      }
      throw error;
    });
  }

  /** Underlying pool manager for telemetry and server inspection (`@mistriwork/engine/adapters/mysqlPool.js`). */
  poolManager(): MysqlPoolManager {
    return this.pools;
  }

  dialectCapabilities(): DialectCapabilities {
    return {
      supportsExplainJson: true,
      supportsReturning: this.pools.flavor === 'mariadb',
      supportsConcurrentIndex: false,
      supportsSsh: true,
      supportsWrites: true,
    };
  }

  poolStats(): readonly PoolRoleStats[] {
    return this.pools.stats();
  }

  poolMetrics(): readonly PoolRoleStats[] {
    return this.pools.stats();
  }

  async introspect(): Promise<DatabaseSchema> {
    this.columnCache.clear();
    const schema = markFixedViewCatalog(
      await this.pools.withReader((client) => introspectMysqlDatabase(client, this.label, this.schemas, this.pools.defaultDatabase)),
    );
    this.schemaCache = schema;
    if (this.catalogKey) sharedMysqlCatalogs.set(this.catalogKey, 'ttl', schema);
    return schema;
  }

  private async ensureSchema(): Promise<DatabaseSchema> {
    if (this.schemaCache) return this.schemaCache;
    if (this.catalogKey) {
      const kept = sharedMysqlCatalogs.get(this.catalogKey, 'ttl');
      if (kept) {
        this.schemaCache = kept;
        return kept;
      }
    }
    return this.introspect();
  }

  private resolveTarget(id: string): { schema: string; name: string } {
    const cached = this.schemaCache ? findTable(this.schemaCache, id) : undefined;
    if (cached?.schema) return { schema: cached.schema, name: cached.name };
    const dot = id.indexOf('.');
    if (dot > 0) return { schema: id.slice(0, dot), name: id.slice(dot + 1) };
    const defaultDb = this.pools.defaultDatabase ?? this.schemas[0];
    if (!defaultDb) throw new Refusal(`Table "${id}" must be schema-qualified when no default database is selected.`);
    return { schema: defaultDb, name: id };
  }

  private findCachedTable(id: string, schema: string, name: string) {
    if (!this.schemaCache) return undefined;
    return findTable(this.schemaCache, id) ?? findTable(this.schemaCache, `${schema}.${name}`) ?? findTable(this.schemaCache, name);
  }

  private async assertTable(id: string, db?: MysqlQuery): Promise<MysqlLocated> {
    if (isMysqlRuntimeRelation(id)) throw new Refusal('Reserved resources are runtime-only.');
    const { schema, name } = this.resolveTarget(id);
    if (isMysqlSystemSchema(schema)) throw new Refusal('System schemas are not browsable here.');
    const cached = this.findCachedTable(id, schema, name);
    if (cached && cached.schema === schema && cached.name === name) return { schema, name, isView: cached.isView };
    const queryDb = db ?? this.pools;
    const res = await queryDb.query(
      `SELECT TABLE_TYPE AS table_type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')`,
      [schema, name],
    );
    if (!res.rows.length) throw new Error(`No table or view called "${id}" in this database.`);
    const type = String(res.rows[0]?.table_type ?? res.rows[0]?.TABLE_TYPE ?? '');
    return { schema, name, isView: type.toUpperCase() === 'VIEW' };
  }

  private async cachedColumnsOf(schema: string, name: string, db?: MysqlQuery): Promise<CachedMysqlColumns> {
    const cacheKey = `${schema}.${name}`;
    const kept = this.columnCache.get(cacheKey);
    if (kept) return kept;
    const queryDb = db ?? this.pools;
    const [colsRes, pkRes] = await Promise.all([
      queryDb.query(
        `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, COLUMN_NAME AS column_name,
                ORDINAL_POSITION AS ordinal_position, COLUMN_TYPE AS column_type, DATA_TYPE AS data_type,
                IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default, EXTRA AS extra,
                NUMERIC_SCALE AS numeric_scale, CHARACTER_MAXIMUM_LENGTH AS character_maximum_length,
                COLUMN_COMMENT AS column_comment
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
          ORDER BY ORDINAL_POSITION`,
        [schema, name],
      ),
      queryDb.query(
        `SELECT COLUMN_NAME AS column_name FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'
          ORDER BY ORDINAL_POSITION`,
        [schema, name],
      ),
    ]);
    const pkSet = new Set(pkRes.rows.map((r) => String(r.column_name ?? r.COLUMN_NAME ?? '')));
    const rows: MysqlColumnRow[] = colsRes.rows.map((r) => {
      const colName = String(r.column_name ?? r.COLUMN_NAME ?? '');
      return {
        table_schema: schema,
        table_name: name,
        column_name: colName,
        ordinal_position: Number(r.ordinal_position ?? r.ORDINAL_POSITION ?? 0),
        column_type: String(r.column_type ?? r.COLUMN_TYPE ?? ''),
        data_type: String(r.data_type ?? r.DATA_TYPE ?? ''),
        is_nullable: String(r.is_nullable ?? r.IS_NULLABLE ?? 'YES'),
        column_default: (r.column_default ?? r.COLUMN_DEFAULT ?? null) as string | null,
        extra: String(r.extra ?? r.EXTRA ?? ''),
        numeric_scale: r.numeric_scale != null ? Number(r.numeric_scale) : null,
        character_maximum_length: r.character_maximum_length != null ? Number(r.character_maximum_length) : null,
        column_comment: (r.column_comment ?? r.COLUMN_COMMENT ?? null) as string | null,
        is_pk: pkSet.has(colName),
      };
    });
    const allCols = rows.map((c) => c.column_name);
    const entry: CachedMysqlColumns = {
      rows,
      validCols: new Set(allCols),
      allCols,
      allQuoted: allCols.map((c) => MYSQL_STYLE.quote(c)).join(', '),
    };
    this.columnCache.set(cacheKey, entry);
    return entry;
  }

  private async columnsOf(schema: string, name: string, db?: MysqlQuery): Promise<MysqlColumnRow[]> {
    return (await this.cachedColumnsOf(schema, name, db)).rows;
  }

  private async queryOn(db: MysqlQuery, request: QueryRequest): Promise<QueryResult> {
    const started = performance.now();
    const located = await this.assertTable(request.table, db);
    const { validCols, allCols, allQuoted } = await this.cachedColumnsOf(located.schema, located.name, db);
    const tableMeta = this.findCachedTable(request.table, located.schema, located.name);

    const hasExplicitCols = Boolean(request.columns?.length);
    const chosen = hasExplicitCols ? request.columns! : allCols;
    if (hasExplicitCols) {
      for (const c of chosen) {
        if (!validCols.has(c)) throw new Refusal(`Table "${request.table}" has no column "${c}".`);
      }
    }
    if (request.filter?.groups) {
      for (const group of request.filter.groups) {
        for (const cond of group) {
          if (!validCols.has(cond.column)) throw new Refusal(`Table "${request.table}" has no column "${cond.column}".`);
        }
      }
    }
    if (request.orderBy) {
      for (const o of request.orderBy) {
        if (!validCols.has(o.column)) throw new Refusal(`Table "${request.table}" has no column "${o.column}".`);
      }
    }
    if (request.lanes && !validCols.has(request.lanes.by)) {
      throw new Refusal(`Table "${request.table}" has no column "${request.lanes.by}".`);
    }

    const limit = clampLimit(request.limit);
    const offset = clampOffset(request.offset);
    const where = buildWhere(request.filter, MYSQL_STYLE, 1);
    const order = orderClause(request.orderBy, tableMeta, MYSQL_STYLE, where.params.length + 1);
    const rel = qualifiedMysql(located);

    let text: string;
    let params: unknown[];
    if (request.lanes) {
      const lanesLimit = clampLimit(request.lanes.limit);
      const cols = chosen.map((c) => `${MYSQL_STYLE.quote('lanes')}.${MYSQL_STYLE.quote(c)}`).join(', ');
      text = lanesStatement(
        MYSQL_STYLE,
        {
          columns: cols,
          source: `${rel}${where.text}`,
          lane: MYSQL_STYLE.quote(request.lanes.by),
          order: order.text,
        },
        where.params.length + order.params.length,
      );
      params = [...where.params, ...order.params, lanesLimit, limit, offset];
    } else {
      const cols = hasExplicitCols ? chosen.map((c) => MYSQL_STYLE.quote(c)).join(', ') : allQuoted;
      text = `SELECT ${cols} FROM ${rel}${where.text}${order.text} LIMIT ? OFFSET ?`;
      params = [...where.params, ...order.params, limit, offset];
    }

    const result = await db.query(text, params);
    const format = request.binary ? mysqlWithBytes : mysqlRowSafe;
    const rows = result.rows.map(format);
    const columns = result.fields.length ? result.fields.map((f) => f.name) : [...chosen];
    return withoutLaneRow({
      columns,
      rows,
      ms: Math.round(performance.now() - started),
      sql: { text, params },
    });
  }

  async query(request: QueryRequest): Promise<QueryResult> {
    return this.watched(this.pools.withReader((client) => this.queryOn(client, request), { allowReplica: true }));
  }

  private async countOn(db: MysqlQuery, table: string, filter?: Filter, limit?: number): Promise<number> {
    const located = await this.assertTable(table, db);
    const where = buildWhere(filter, MYSQL_STYLE, 1);
    const text = countStatement(`${qualifiedMysql(located)}${where.text}`, limit);
    const result = await db.query(text, where.params);
    return Number(result.rows[0]?.n ?? result.rows[0]?.N ?? 0);
  }

  async count(table: string, filter?: Filter, limit?: number): Promise<number> {
    return this.watched(this.pools.withReader((client) => this.countOn(client, table, filter, limit), { allowReplica: true }));
  }

  async countEach(items: readonly CountItem[], limit?: number): Promise<number[]> {
    return this.watched(
      (async () => {
        const located = await Promise.all(items.map((item) => this.assertTable(item.table)));
        const together = countsTogether(this.schemaCache, items, limit);
        const statement = countEachStatement(
          items.map((item, i) => ({ relation: qualifiedMysql(located[i]!), filter: item.filter })),
          MYSQL_STYLE,
          { limit, together },
        );
        const result = await this.pools.query(statement.text, statement.params, { allowReplica: true });
        return countEachRows(result.rows, items.length);
      })(),
    );
  }

  async estimateCount(table: string): Promise<number | undefined> {
    const located = await this.assertTable(table);
    if (located.isView) return undefined;
    const res = await this.pools.query(
      `SELECT TABLE_ROWS AS approx_rows FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [located.schema, located.name],
      { allowReplica: true },
    );
    const raw = res.rows[0]?.approx_rows ?? res.rows[0]?.APPROX_ROWS;
    if (raw === null || raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  async runView(view: ViewDef, offset = 0): Promise<ViewResult> {
    return this.watched(
      (async () => {
        const started = performance.now();
        const schema = await this.ensureSchema();
        const { compiled, columnNames } = this.compiledCache.view(schema, view, offset);
        const result = await this.pools.query(compiled.text, compiled.params, { allowReplica: true });
        return {
          columns: [...columnNames],
          rows: result.rows.map(mysqlRowSafe),
          resolved: compiled.columns,
          joins: compiled.joins,
          ms: Math.round(performance.now() - started),
          sql: { text: compiled.text, params: compiled.params },
        };
      })(),
    );
  }

  async countView(view: ViewDef, limit?: number): Promise<number> {
    return this.watched(
      (async () => {
        const schema = await this.ensureSchema();
        const compiled = this.compiledCache.viewCount(schema, view, limit);
        const result = await this.pools.query(compiled.text, compiled.params, { allowReplica: true });
        return Number(result.rows[0]?.n ?? result.rows[0]?.N ?? 0);
      })(),
    );
  }

  async runBreakdown(breakdown: BreakdownDef, offset = 0): Promise<BreakdownResult> {
    return this.watched(
      (async () => {
        const started = performance.now();
        const schema = await this.ensureSchema();
        const { compiled, columnNames } = this.compiledCache.breakdown(schema, breakdown, offset);
        const result = await this.pools.query(compiled.text, compiled.params, { allowReplica: true });
        return {
          columns: [...columnNames],
          rows: result.rows.map(mysqlRowSafe),
          resolved: compiled.columns,
          ms: Math.round(performance.now() - started),
          sql: { text: compiled.text, params: compiled.params },
        };
      })(),
    );
  }

  async countBreakdown(breakdown: BreakdownDef, limit?: number): Promise<number> {
    return this.watched(
      (async () => {
        const schema = await this.ensureSchema();
        const compiled = this.compiledCache.breakdownCount(schema, breakdown, limit);
        const result = await this.pools.query(compiled.text, compiled.params, { allowReplica: true });
        return Number(result.rows[0]?.n ?? result.rows[0]?.N ?? 0);
      })(),
    );
  }

  async runSql(request: SqlRequest): Promise<SqlResult> {
    const started = performance.now();
    const stacked = refuseStacked(request.text, 'mysql');
    if (stacked) throw new Refusal(stacked);
    if (request.refuseReserved) refuseReservedText(request.text, 'mysql');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');
    const limit = clampLimit(request.limit);

    if (request.write) {
      return this.writes.run('all', () =>
        this.pools.withWriter(async (client) => {
          const result = await client.queryRowsAsArray(clean);
          const columns = dedupe(result.fields.map((f) => f.name));
          const truncated = result.rows.length > limit;
          const rows = (truncated ? result.rows.slice(0, limit) : result.rows).map((row) => row.map(mysqlValueSafe));
          return {
            columns,
            rows,
            ms: Math.round(performance.now() - started),
            truncated,
            bounded: false,
            ...(result.affectedRows !== undefined ? { affected: result.affectedRows } : {}),
            sql: { text: clean, params: [] },
          };
        }),
      );
    }

    const capMs = statementCap(request.timeoutMs);
    return this.pools.withReader(
      async (client) => {
        throwIfCancelled();
        await client.query('START TRANSACTION READ ONLY');
        try {
          let bounded = false;
          let sqlText = clean;
          let result;
          if (looksWrappable(clean)) {
            const wrapped = boundStatement(clean, limit);
            try {
              result = await client.queryRowsAsArray(wrapped);
              bounded = true;
              sqlText = wrapped;
            } catch {
              result = await client.queryRowsAsArray(clean);
            }
          } else {
            result = await client.queryRowsAsArray(clean);
          }
          const columns = dedupe(result.fields.map((f) => f.name));
          const truncated = result.rows.length > limit;
          const rows = (truncated ? result.rows.slice(0, limit) : result.rows).map((row) => row.map(mysqlValueSafe));
          return {
            columns,
            rows,
            ms: Math.round(performance.now() - started),
            truncated,
            bounded,
            sql: { text: sqlText, params: [] },
          };
        } finally {
          await client.query('ROLLBACK').catch(() => {});
        }
      },
      { timeoutMs: capMs },
    );
  }

  async explainSql(request: ExplainRequest): Promise<ExplainResult> {
    const started = performance.now();
    const stacked = refuseStacked(request.text, 'mysql');
    if (stacked) throw new Refusal(stacked);
    const analyze = refuseAnalyze(request.text);
    if (analyze) throw new Refusal(analyze);
    if (request.refuseReserved) refuseReservedText(request.text, 'mysql');
    const clean = trimStatement(request.text);
    if (!clean) throw new Refusal('Empty SQL statement.');

    return this.pools.withReader(async (client) => {
      await client.query('START TRANSACTION READ ONLY');
      try {
        try {
          const res = await client.queryRowsAsArray(`EXPLAIN FORMAT=JSON ${clean}`, request.params ?? []);
          const raw = res.rows[0]?.[0];
          const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {}, null, 2);
          return {
            plan: text.split('\n'),
            ms: Math.round(performance.now() - started),
          };
        } catch {
          const res = await client.query(`EXPLAIN ${clean}`, request.params ?? []);
          return {
            plan: res.rows.map((r) => JSON.stringify(mysqlRowSafe(r))),
            ms: Math.round(performance.now() - started),
          };
        }
      } finally {
        await client.query('ROLLBACK').catch(() => {});
      }
    });
  }

  async profile(table: string, limits?: ProfileLimits): Promise<ProfileResult> {
    await this.ensureSchema();
    const located = await this.assertTable(table);
    const meta = this.findCachedTable(table, located.schema, located.name);
    if (!meta) throw new Error(`No table or view called "${table}" in this database.`);
    return this.pools.withReader((client) => profileMysqlTable(client, meta, located, limits));
  }

  async ddl(table: string): Promise<string | undefined> {
    const located = await this.assertTable(table);
    const res = await this.pools.query(`SHOW CREATE TABLE ${qualifiedMysql(located)}`);
    const row = res.rows[0];
    if (!row) return undefined;
    const text = row['Create Table'] ?? row['Create View'];
    return typeof text === 'string' ? text : undefined;
  }

  private writeHost(): MysqlWriteHost {
    return {
      assertTable: (id, db) => this.assertTable(id, db),
      columnsOf: (schema, name, db) => this.columnsOf(schema, name, db),
      count: (table, filter, limit) => this.count(table, filter, limit),
      supportsReturning: this.pools.flavor === 'mariadb',
    };
  }

  async update(request: UpdateRequest): Promise<UpdateResult> {
    return this.writes.run(keyedLane(request), async () => {
      const result = await this.pools.withWriter((client) => runMysqlUpdate(this.writeHost(), request, client, false));
      noteWrite();
      return result;
    });
  }

  async insert(request: InsertRequest): Promise<InsertResult> {
    return this.writes.run([], async () => {
      const result = await this.pools.withWriter((client) => runMysqlInsert(this.writeHost(), request, client));
      noteWrite();
      return result;
    });
  }

  async remove(request: DeleteRequest): Promise<DeleteResult> {
    return this.writes.run(keyedLane(request), async () => {
      const result = await this.pools.withWriter((client) => runMysqlRemove(this.writeHost(), request, client, false));
      noteWrite();
      return result;
    });
  }

  async transaction<T>(run: (tx: WriteTransaction) => Promise<T>): Promise<T> {
    return this.writes.run([], () =>
      executeMysqlTransaction(
        this.pools,
        {
          ...this.writeHost(),
          queryOn: (client, req) => this.queryOn(client, req),
          countOn: (client, table, filter, limit) => this.countOn(client, table, filter, limit),
        },
        run,
      ),
    );
  }

  async aggregate(request: AggregateRequest): Promise<AggregateResult> {
    const schema = await this.ensureSchema();
    return this.watched(
      runDialectAggregate(
        schema,
        request,
        MYSQL_STYLE,
        (sql, params) =>
          this.pools.withReader(
            async (client) => {
              const res = await client.query(sql, params);
              return { columns: res.fields.map((f) => f.name), rows: res.rows };
            },
            { allowReplica: true },
          ),
        mysqlRowSafe,
      ),
    );
  }

  async cte(request: CteRequest): Promise<CteResult> {
    const schema = await this.ensureSchema();
    return this.watched(
      runDialectCte(
        schema,
        request,
        MYSQL_STYLE,
        (sql, params) =>
          this.pools.withReader(
            async (client) => {
              const res = await client.query(sql, params);
              return { columns: res.fields.map((f) => f.name), rows: res.rows };
            },
            { allowReplica: true },
          ),
        mysqlRowSafe,
      ),
    );
  }

  async scopeReads(scope: RowScope): Promise<ScopedReads> {
    const schema = await this.ensureSchema();
    return createDialectScopedReads(
      schema,
      scope,
      MYSQL_STYLE,
      (sql, params) =>
        this.watched(
          this.pools.withReader(
            async (client) => {
              const res = await client.query(sql, params);
              return { columns: res.fields.map((f) => f.name), rows: res.rows };
            },
            { allowReplica: true },
          ),
        ),
      mysqlRowSafe,
    );
  }

  async close(): Promise<void> {
    this.schemaCache = null;
    this.columnCache.clear();
    await this.pools.close();
  }
}
