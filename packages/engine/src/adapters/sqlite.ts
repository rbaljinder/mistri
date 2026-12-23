/**
 * SQLite adapter, on Node's built-in `node:sqlite`.
 *
 * SQLite comes first because it needs no server, which means the tool has a
 * demo you can run in one command and a test target that does not depend on
 * anything being installed. It is also the dialect that proves the model is
 * general: its catalog is nothing like `information_schema`, so anything that
 * works for both is unlikely to be accidentally Postgres-shaped.
 */
import { statSync } from 'node:fs';
import {
  waitForLocks,
  assertIndependentWrite,
  inFileWrite,
  writeToFile,
  prepareGuarded,
  storeEpoch,
  cachedStatement,
} from './sqliteHandles.js';
/* The tenant sources keep their catalog and store-layout checks by these (tenantReadSource.ts, tenantStore.ts). */
export { cachedStatement, schemaFingerprint } from './sqliteHandles.js';
import { catalogCacheOf, frozen, refuseOutsideTheFile, sqliteParams, toJsonSafe, valueSafe, withBytes } from './sqliteValues.js';
export { sqliteParams, toJsonSafe, withBytes } from './sqliteValues.js';
import { inlineRows, inlineWithin } from '../shared/anyRows.js';
import { asksComputed, computedTable, readsCatalog, withComputedWhere } from '../shared/computedWhere.js';
import { qualifiedTable } from '../shared/sqlRelation.js';
import type { SqlFragment } from '../shared/filter.js';
import { DatabaseSync } from 'node:sqlite';
import { isProxy } from 'node:util/types';
import {
  ANSI_STYLE,
  buildWhere,
  type Adapter,
  type ScopedReads,
  type Filter,
  type QueryRequest,
  type QueryResult,
  clampLimit,
  clampOffset,
  boundStatement,
  looksWrappable,
  dedupe,
  refuseStacked,
  trimStatement,
  type SqlRequest,
  type SqlResult,
  type DeleteRequest,
  type DeleteResult,
  type UpdateRequest,
  type UpdateResult,
  type ViewResult,
  type BreakdownResult,
  Refusal,
  Serial,
  type TransactionOperations,
  type WriteTransaction,
  type InsertRequest,
  type InsertResult,
  type ExplainRequest,
  type ExplainResult,
  type ProfileLimits,
  type ProfileResult,
  refuseAnalyze,
  countStatement,
  countEachStatement,
  countEachRows,
  countsTogether,
  orderClause,
  lanesStatement,
  withoutLaneRow,
  type CountItem,
  type AggregateRequest,
  type AggregateResult,
  type CteRequest,
  type CteResult,
  type TableConstraint,
} from './adapter.js';
import { compileAggregate } from '../shared/aggregate.js';
import { compileCte, cteTables } from '../shared/cte.js';
import { readExactly, summed } from '../shared/decimals.js';
import { createScopedReads } from './scoped/scopedReads.js';
import type { TriggerAcceptance } from './scoped/triggerProof.js';
import { sqliteBlockedTables, sqliteKeyFacts, type SqliteScopeCatalog } from './scoped/sqliteScopeCatalog.js';
import { readSqliteTrigger } from './scoped/sqliteTriggers.js';
import type { ScopeTrigger } from './scoped/scopeTriggers.js';
import type { TriggerKeyFacts } from './scoped/triggerEffects.js';
import { EpochCache } from './epochCache.js';
import { KeptReads } from './sqliteKeptReads.js';
import { sayUnkept } from './readWitness.js';
import { captureRowScope, type RowScope } from '../shared/rowScope.js';
import { isRuntimeTable } from '../shared/runtimeTables.js';
import { capturesWrites, type CaptureSource } from './writeCapture.js';
import {
  lendStoreHost,
  type JournalRun,
  type JournalTransactionOptions,
  type SqliteTransactionJournal,
  type StoreMeta,
} from './storeHost.js';
import { cancellation, statementCap, throwIfCancelled } from './statementControl.js';
import { refuseReservedText, reservedRefusal } from './reservedSql.js';
import { runInStatementProcess } from './sqliteStatementProcess.js';
import { heavyRelations, readInProcess, stalls } from './sqliteCostlyReads.js';
import { sqliteAllBigInts } from './sqlitePrepared.js';
import { scaleArrays, scaleRows, scalesOf } from './sqliteDecimals.js';
import { introspectSqliteDatabase, profileSqliteTable } from './sqliteIntrospect.js';
import {
  sqliteInsertManyNow,
  sqliteInsertNow,
  sqliteLockRecordNow,
  sqliteRemoveNow,
  sqliteUpdateManyNow,
  sqliteUpdateNow,
  type SqliteColumnRow,
  type SqliteWriteHost,
} from './sqliteWrites.js';
import { executeSqliteTransaction, type SqliteTransactionHost } from './sqliteTransactions.js';
import { compileView, compileViewCount, markFixedViewCatalog, type ViewDef } from '../shared/view.js';
import { roundTrip } from './dbLatency.js';
import { compileBreakdown, compileBreakdownCount, type BreakdownDef } from '../shared/breakdown.js';
import type { DatabaseSchema } from '../shared/schema.js';

const verifiedCommandAdapters = new WeakSet<object>();
/** Identity-only native provenance; no caller can register a lookalike. */
export const isSqliteVerifiedCommandSource = (value: unknown): value is SqliteAdapter =>
  !!value && typeof value === 'object' && !isProxy(value) && verifiedCommandAdapters.has(value);

export class SqliteAdapter implements Adapter {
  readonly dialect = 'sqlite' as const;

  dialectCapabilities() {
    return {
      supportsExplainJson: false,
      supportsReturning: true,
      supportsConcurrentIndex: false,
      supportsSsh: false,
      supportsWrites: true,
    } as const;
  }

  private db: DatabaseSync;

  /** Opened lazily, only when an edit is actually applied. */
  private writeDb: DatabaseSync | null = null;
  private closed = false;
  private keptReads?: KeptReads;
  /* Every write on that handle, one at a time. See `Serial`. */
  private writes = new Serial();
  private readonly writeIdentity: string | symbol;
  private readonly introspectedVersions = new WeakMap<DatabaseSchema, number>();
  /* Catalog answers a write transaction trusts — the journal's layout, the
     scope catalog, a table's existence and its columns — kept under the
     schema epoch the transaction read (transactionEpoch), so a warm command
     asks the catalog nothing (epochCache.ts). Shared by every adapter on the file (catalogCacheOf). */
  private readonly catalogCache: EpochCache<unknown>;
  /** The epoch the open write transaction read, on the handle it read it on. */
  private txEpoch?: { handle: DatabaseSync; epoch: string };

  constructor(
    private file: string,
    private label = file,
  ) {
    // Read-only by intent as well as by API: this is a browsing tool, and a
    // browsing tool that can write is a browsing tool that can destroy.
    this.db = new DatabaseSync(file, { readOnly: true });
    try {
      // SQLite reports its resolved main filename; in-memory databases have
      // no file and must not share a global ':memory:' queue.
      const filename = this.db.prepare('PRAGMA database_list').get()?.file;
      if (typeof filename === 'string' && filename) {
        const info = statSync(filename, { bigint: true });
        this.writeIdentity = `${info.dev}:${info.ino}`;
        this.catalogCache = catalogCacheOf(info.birthtimeNs > 0n ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : undefined);
      } else {
        this.writeIdentity = Symbol('sqlite-memory');
        this.catalogCache = catalogCacheOf(undefined);
      }
      waitForLocks(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
    verifiedCommandAdapters.add(this);
    /* The App stores this file may hold read and write through these (stores/appStores.ts). */
    lendStoreHost(this, {
      dialect: 'sqlite',
      reader: () => this.db,
      queueWrite: (work) => this.queueWrite(async () => work(this.writeHandle())),
      attestedStore: (store, read, db) => this.attestedStore(store, read, db),
      file: () => this.file,
      closed: () => this.closed,
      assertWriteIdentity: () => this.assertWriteIdentity(),
      assertIndependentWrite: () => assertIndependentWrite(),
      journalTransaction: (journal, run, options) => this.journalTransaction(journal, run, options),
    });
  }

  private queueWrite<T>(work: () => Promise<T>): Promise<T> {
    // Check before even the handle-local queue: awaiting our own outer
    // transaction would otherwise deadlock rather than yield to a sibling.
    assertIndependentWrite();
    this.assertWriteIdentity();
    return this.writes.run(() =>
      writeToFile(this.writeIdentity, async () => {
        this.assertWriteIdentity();
        return work();
      }),
    );
  }

  private assertWriteIdentity(): void {
    if (typeof this.writeIdentity !== 'string') return;
    try {
      const info = statSync(this.file, { bigint: true });
      if (`${info.dev}:${info.ino}` === this.writeIdentity) return;
    } catch {
      /* Removed/replaced paths cannot silently acquire a new writer. */
    }
    throw new Refusal('The SQLite file changed. Reopen the connection before writing.');
  }

  private schemaVersion(): number {
    if (this.closed) throw new Refusal('This adapter is closed.');
    this.assertWriteIdentity();
    const version = cachedStatement(this.db, 'PRAGMA main.schema_version').get()?.schema_version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version > 2147483647) {
      throw new Refusal('The SQLite schema version is unavailable.');
    }
    return version;
  }

  /** Opt-in physical-schema lifetime fence. No logical clone or another
   * adapter's schema is accepted. Ordinary DDL invalidates it synchronously;
   * malicious manual schema_version resets are outside this contract. */
  captureSchemaLifetime(schema: DatabaseSchema): () => void {
    const version = this.introspectedVersions.get(schema);
    const current = () => {
      if (version === undefined || this.introspectedVersions.get(schema) !== version || this.schemaVersion() !== version) {
        throw new Refusal('The SQLite schema changed. Reopen the connection before reading.');
      }
    };
    current();
    return current;
  }

  /** Each table's triggers, read on the reader as a scoped write reads them on its writer (sqliteTriggers.ts). A TEMP
   * trigger is its own connection's, which this reader cannot see; the writer reads those too. */
  async triggers(): Promise<ReadonlyMap<string, readonly ScopeTrigger[]>> {
    const fold = (name: string) => name.replace(/[A-Z]/g, (char) => char.toLowerCase());
    const tables = new Map((await this.introspect()).tables.filter((table) => !table.isView).map((table) => [fold(table.name), table]));
    const found = new Map<string, ScopeTrigger[]>();
    const rows = this.db.prepare("SELECT tbl_name, name, sql FROM main.sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
    for (const row of rows) {
      const table = tables.get(fold(String(row.tbl_name)));
      if (!table) continue;
      const generated = this.db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)').all(table.name);
      const trigger = readSqliteTrigger(String(row.name), row.sql, new Set(generated.map((column) => fold(String(column.name)))));
      found.set(table.id, [...(found.get(table.id) ?? []), trigger]);
    }
    return found;
  }

  /**
   * Each table's constraints by the name a refused write can carry: a named CHECK (`CHECK constraint failed: <name>`)
   * and what a trigger raises (`RAISE(ABORT, '<name>')`). A unique index is listed too and marked unnamed: SQLite
   * reports it by its columns, never by its name. Read from the schema's own text, on the reader.
   */
  async constraints(): Promise<ReadonlyMap<string, readonly TableConstraint[]>> {
    const fold = (name: string) => name.replace(/[A-Z]/g, (char) => char.toLowerCase());
    const tables = new Map((await this.introspect()).tables.filter((table) => !table.isView).map((table) => [fold(table.name), table]));
    const found = new Map<string, TableConstraint[]>();
    const add = (table: unknown, constraint: TableConstraint) => {
      const meta = tables.get(fold(String(table)));
      if (meta && !found.get(meta.id)?.some((item) => item.name === constraint.name && item.kind === constraint.kind))
        found.set(meta.id, [...(found.get(meta.id) ?? []), constraint]);
    };
    const unquoted = (name: string) => name.replace(/^["`[]|["`\]]$/g, '');
    const rows = this.db
      .prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE type IN ('table', 'index', 'trigger') ORDER BY name")
      .all();
    for (const row of rows) {
      const sql = typeof row.sql === 'string' ? row.sql : '';
      if (row.type === 'table')
        for (const match of sql.matchAll(
          /\bCONSTRAINT\s+("[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)\s+(CHECK|UNIQUE|PRIMARY\s+KEY|FOREIGN\s+KEY|REFERENCES)\b/gi,
        )) {
          const word = match[2]!.toUpperCase();
          const kind = word === 'CHECK' ? 'check' : word === 'UNIQUE' || word.startsWith('PRIMARY') ? 'unique' : 'reference';
          add(row.name, {
            name: unquoted(match[1]!),
            kind,
            named: kind === 'check',
          });
        }
      else if (row.type === 'index' && /^\s*CREATE\s+UNIQUE\b/i.test(sql))
        add(row.tbl_name, {
          name: String(row.name),
          kind: 'unique',
          named: false,
        });
      else if (row.type === 'trigger')
        for (const match of sql.matchAll(/\bRAISE\s*\(\s*(?:ABORT|FAIL|ROLLBACK)\s*,\s*'((?:[^']|'')*)'\s*\)/gi))
          add(row.tbl_name, {
            name: match[1]!.replaceAll("''", "'"),
            kind: 'trigger',
            named: true,
          });
    }
    return found;
  }

  /** What a write reads to judge a trigger's effects (sqliteScopeCatalog.ts): every table's keys, the conflict clauses
   * its schema declares, and the tables a scoped write cannot target, on the reader. */
  async triggerKeys(): Promise<TriggerKeyFacts> {
    return { ...sqliteKeyFacts(this.db), blocked: sqliteBlockedTables(this.db) };
  }

  async introspect(): Promise<DatabaseSchema> {
    const version = this.schemaVersion();
    const schema = introspectSqliteDatabase(this.db, this.file, this.label, this.dialect);
    if (this.schemaVersion() !== version) throw new Refusal('The SQLite schema changed during introspection.');
    this.introspectedVersions.set(schema, version);
    /* The registry introspects on connect and keeps what it read; the view,
       breakdown and read paths below resolve against `cachedSchema`. Seeding
       it here is what stops the first of them from reading the whole catalog
       a second time — on a wide file that was a statement per table and
       index, on the synchronous driver, with the server frozen for it. */
    this.cachedSchema = markFixedViewCatalog(schema);
    this.kept()?.learn();
    return schema;
  }

  async query(request: QueryRequest): Promise<QueryResult> {
    const result = await this.queryOn(request, this.db, true);
    await this.turn();
    return result;
  }

  async scopeReads(input: RowScope): Promise<ScopedReads> {
    sayUnkept();
    const scope = captureRowScope(input);
    const schema = await this.schema();
    return createScopedReads(schema, scope, ANSI_STYLE, async (compiled, hint) => {
      await roundTrip();
      const started = performance.now();
      const { rows: raw, columns: described } = sqliteAllBigInts(this.db, compiled.text, sqliteParams(compiled.params));
      const rows = scaleRows(
        raw,
        described.map((c) => c.name),
        scalesOf(described),
      );
      return {
        columns: described.map((column) => column.name),
        rows: rows.map(hint?.binary ? withBytes : toJsonSafe),
        ms: Math.round(performance.now() - started),
        sql: { text: compiled.text, params: compiled.params },
      };
    });
  }

  /* A read's filter. Rows that point at the one read (`any`/`no`) are asked as an EXISTS over the child's own table, read
     as the parent is: no scope sits between, so the caller's declaration of what it may read is the only bound
     (commandDb.ts). The catalog is read only when the filter asks, and a filter that asks of a catalog this handle
     cannot read is refused, as one nothing resolves is. */
  private async whereOf(id: string, relation: string, filter: Filter | undefined): Promise<SqlFragment> {
    if (!readsCatalog(filter)) return buildWhere(filter, ANSI_STYLE);
    const schema = await this.schema().catch(() => undefined);
    const inline =
      schema && inlineRows(schema, id, ANSI_STYLE.quote(relation), ANSI_STYLE, (child) => qualifiedTable(schema, child.id, ANSI_STYLE));
    /* Another table's keys (`in`) are read as this table is, from its own relation: the same bound. */
    const within = schema && inlineWithin(schema, ANSI_STYLE, (other) => qualifiedTable(schema, other.id, ANSI_STYLE));
    /* A computed column is written as its expression over this table's own columns (computedWhere.ts). */
    const own = filter && asksComputed(filter) ? withComputedWhere(filter, computedTable(schema, id), ANSI_STYLE) : undefined;
    return buildWhere(
      own?.filter ?? filter,
      ANSI_STYLE,
      1,
      own?.column,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      false,
      inline,
      within,
    );
  }

  private async queryOn(request: QueryRequest, db: DatabaseSync, read = false): Promise<QueryResult> {
    const table = read ? this.readTable(request.table) : this.assertTable(request.table, db);
    const cols = request.columns?.length ? request.columns.map((c) => ANSI_STYLE.quote(c)).join(', ') : '*';
    /* Every read is bounded. There is no code path that reaches the database
       without a LIMIT, including one that forgot to ask for one. Limit and
       offset are read before the first await: a scoped transaction snapshots
       its operation input, and the schema wait below must not outlive it. */
    const limit = clampLimit(request.limit);
    const offset = clampOffset(request.offset);
    const where = readsCatalog(request.filter)
      ? await this.whereOf(request.table, table, request.filter)
      : buildWhere(request.filter, ANSI_STYLE);
    /* A sort by declared vocabulary needs the catalog, but an ordinary read must
       not depend on the whole catalog introspecting on this handle (a view over
       a function only the writer registered cannot be prepared here). Without
       it the column sorts by its value. */
    const orderBy = request.orderBy;
    const meta = orderBy?.length ? (await this.schema().catch(() => undefined))?.tables.find((t) => t.id === request.table) : undefined;
    const order = orderClause(orderBy, meta, ANSI_STYLE, 1);

    const lanes = request.lanes;
    const text = lanes
      ? lanesStatement(
          ANSI_STYLE,
          { columns: cols, source: `${ANSI_STYLE.quote(table)}${where.text}`, lane: ANSI_STYLE.quote(lanes.by), order: order.text },
          0,
        )
      : `SELECT ${cols} FROM ${ANSI_STYLE.quote(table)}${where.text}${order.text} LIMIT ? OFFSET ?`;
    const params = lanes
      ? [...order.params, ...where.params, clampLimit(lanes.limit), limit, offset]
      : [...where.params, ...order.params, limit, offset];

    const started = performance.now();
    /* Integers past 2^53 are read as BigInt rather than throwing; valueSafe
       turns the safe ones back into numbers and keeps the rest as strings. */
    const rows = await this.readRows(text, params, false, db);
    const ms = Math.round(performance.now() - started);

    const result = {
      columns: rows.length ? Object.keys(rows[0]) : (request.columns ?? []),
      rows: rows.map(request.binary ? withBytes : toJsonSafe),
      ms,
      sql: { text, params },
    };
    return lanes ? withoutLaneRow(result) : result;
  }

  /**
   * Run a compiled view.
   *
   * Everything hard happened in `compileView`: paths resolved against the
   * catalog, joins planned with collision-free aliases, values reduced to
   * bound parameters. What is left here is picking the dialect's style and
   * handing the statement to the driver — which is the point. An adapter that
   * built its own joins would be an adapter that could get LEFT wrong on its
   * own.
   */
  async runView(view: ViewDef, offset = 0): Promise<ViewResult> {
    const schema = await this.schema();
    /* Every read is bounded, views included: `compileView` runs the limit
       through `clampLimit` and emits LIMIT unconditionally, so there is no
       shape of ViewDef that reaches the database without one. */
    const compiled = compileView(schema, view, ANSI_STYLE, offset);

    const started = performance.now();
    const rows = await this.readRows(compiled.text, compiled.params);
    const ms = Math.round(performance.now() - started);
    await this.turn();

    return {
      // From the compiled column list, not the first row: an empty result
      // still has to render its headers rather than collapsing to nothing.
      columns: compiled.columns.map((c) => c.name),
      rows: rows.map(toJsonSafe),
      ms,
      sql: { text: compiled.text, params: compiled.params },
      resolved: compiled.columns,
      joins: compiled.joins,
    };
  }

  async runBreakdown(breakdown: BreakdownDef, offset = 0): Promise<BreakdownResult> {
    const schema = await this.schema();
    const compiled = compileBreakdown(schema, breakdown, ANSI_STYLE, offset);

    const started = performance.now();
    const { rows } = await readExactly(
      async () => ({ rows: await this.readRows(compiled.text, compiled.params, true) }),
      summed(breakdown.measures),
    );
    await this.turn();
    return {
      columns: compiled.columns.map((c) => c.name),
      rows: rows.map(toJsonSafe),
      ms: Math.round(performance.now() - started),
      sql: { text: compiled.text, params: compiled.params },
      resolved: compiled.columns,
    };
  }

  async countBreakdown(breakdown: BreakdownDef, limit?: number): Promise<number> {
    const compiled = compileBreakdownCount(await this.schema(), breakdown, ANSI_STYLE, undefined, limit);
    const [row] = await this.readRows(compiled.text, compiled.params, true);
    await this.turn();
    return Number(row?.n ?? 0);
  }

  async countView(view: ViewDef, limit?: number): Promise<number> {
    const compiled = compileViewCount(await this.schema(), view, ANSI_STYLE, undefined, limit);
    const [row] = await this.readRows(compiled.text, compiled.params, true);
    await this.turn();
    return Number(row?.n ?? 0);
  }

  /**
   * EXPLAIN QUERY PLAN, indented the way the tree nests.
   *
   * Prepared and read, never executed: the rows come from the EXPLAIN
   * statement itself, so even a write handed here is only ever planned — on
   * the read-only handle, at that.
   */
  async explainSql(request: ExplainRequest): Promise<ExplainResult> {
    sayUnkept();
    const stacked = refuseStacked(request.text, 'sqlite');
    if (stacked) throw new Error(stacked);
    const analyze = refuseAnalyze(request.text);
    if (analyze) throw new Error(analyze);
    if (request.refuseReserved) refuseReservedText(request.text, 'sqlite');
    const started = performance.now();
    const planned = `EXPLAIN QUERY PLAN ${trimStatement(request.text)}`;
    const rows = (request.refuseReserved ? prepareGuarded(this.db, planned) : this.db.prepare(planned)).all(
      ...sqliteParams(request.params ?? []),
    ) as unknown as Array<{ id: number; parent: number; detail: string }>;
    /* The driver hands back a flat list with parent pointers; the indentation
       is the tree, said in text. */
    const depth = new Map<number, number>();
    const plan = rows.map((r) => {
      const d = (depth.get(r.parent) ?? 0) + 1;
      depth.set(r.id, d);
      return `${'  '.repeat(d - 1)}${r.detail}`;
    });
    await this.turn();
    return { plan, ms: Math.round(performance.now() - started) };
  }

  /**
   * SQLite keeps no column statistics worth reading — sqlite_stat1 knows
   * index selectivity, not null shares — so this looks: one aggregate pass
   * for counts and edges, then one small GROUP BY per column that provably
   * repeats. `source` tells the caller what the look cost.
   *
   * Above `scanAtMost` rows it stops scanning and samples, because
   * node:sqlite is synchronous and a full pass over a ten-million-row table
   * holds the whole process for seconds. Every k-th rowid rather than the
   * first N: insertion order is not a sample, it is a history, and a min
   * taken from the first month of data would be presented as the table's.
   * A view — or a WITHOUT ROWID table, which refuses the arithmetic — falls
   * back to the first N with the same honest label, because running a view
   * twice to randomise it would cost what sampling exists to avoid.
   */
  async profile(table: string, limits?: ProfileLimits): Promise<ProfileResult> {
    sayUnkept();
    const name = this.readTable(table);
    const meta = (await this.schema()).tables.find((t) => t.id === name);
    if (!meta) throw new Error(`No table or view called "${name}" in this database.`);
    const result = profileSqliteTable(this.db, name, meta, limits);
    await this.turn();
    return result;
  }

  /**
   * After each statement a call runs: a turn of the event loop — a cancel
   * can only be read when there is one, and node:sqlite gives none while a
   * statement runs — then a stop if the call was cancelled, before its next
   * statement starts. After, not before, so a read takes its arguments as it
   * is called. A read nobody can cancel does not pay for it.
   */
  private async turn(): Promise<void> {
    const signal = cancellation();
    if (!signal) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    throwIfCancelled(signal);
  }

  /** Introspection is cheap here but not free; the view path re-uses it. */
  private cachedSchema: DatabaseSchema | null = null;

  private async schema(): Promise<DatabaseSchema> {
    if (!this.cachedSchema) this.cachedSchema = await this.introspect();
    return this.cachedSchema;
  }

  async count(table: string, filter?: Filter, limit?: number): Promise<number> {
    const counted = await this.countOn(table, filter, this.db, limit, true);
    await this.turn();
    return counted;
  }

  async aggregate(request: AggregateRequest): Promise<AggregateResult> {
    const answered = await this.aggregateOn(request, this.db);
    await this.turn();
    return answered;
  }

  async cte(request: CteRequest): Promise<CteResult> {
    const answered = await this.cteOn(request, this.db);
    await this.turn();
    return answered;
  }

  async countEach(items: readonly CountItem[], limit?: number): Promise<number[]> {
    const relations = items.map((item) => ({ relation: ANSI_STYLE.quote(this.readTable(item.table)), filter: item.filter }));
    const statement = countEachStatement(relations, ANSI_STYLE, { limit, together: countsTogether(this.cachedSchema, items, limit) });
    const rows = await this.readRows(statement.text, statement.params, true);
    await this.turn();
    return countEachRows(rows, items.length);
  }

  private async countOn(table: string, filter: Filter | undefined, db: DatabaseSync, limit?: number, read = false): Promise<number> {
    const name = read ? this.readTable(table) : this.assertTable(table, db);
    const where = readsCatalog(filter) ? await this.whereOf(table, name, filter) : buildWhere(filter, ANSI_STYLE);
    const text = countStatement(`${ANSI_STYLE.quote(name)}${where.text}`, limit);
    const [row] = await this.readRows(text, where.params, true, db);
    return Number(row?.n ?? 0);
  }

  /* A command's aggregate on its own transaction's handle (shared/aggregate.ts): one statement, its table's own
     columns, its integers past 2^53 kept as their digits. */
  private async aggregateOn(request: AggregateRequest, db: DatabaseSync): Promise<AggregateResult> {
    this.assertTable(request.table, db);
    const schema = await this.schema();
    const compiled = compileAggregate(schema, request, ANSI_STYLE);
    const { rows } = await readExactly(
      async () => ({ rows: await this.readRows(compiled.text, compiled.params, true, db) }),
      summed(request.measures),
    );
    return { rows: rows.map(toJsonSafe) };
  }

  private async cteOn(request: CteRequest, db: DatabaseSync): Promise<CteResult> {
    for (const table of cteTables(request)) this.assertTable(table, db);
    const schema = await this.schema();
    const compiled = compileCte(schema, request, ANSI_STYLE);
    const measures = [...request.with.flatMap((s) => s.measures ?? []), ...(request.query.measures ?? [])];
    const { rows } = await readExactly(
      async () => ({ rows: await this.readRows(compiled.text, compiled.params, true, db) }),
      summed(measures),
    );
    return { columns: compiled.columns, rows: rows.map(toJsonSafe) };
  }

  /**
   * One compiled read's rows, BigInts and all. A read that could hold the
   * server's one thread — a count, a filter or a sort over a large table —
   * runs in the statement process instead (sqliteCostlyReads.ts); one on the
   * write handle, inside a transaction, stays where its transaction is.
   */
  private async readRows(
    text: string,
    params: readonly unknown[],
    aggregate = false,
    db = this.db,
  ): Promise<Array<Record<string, unknown>>> {
    await roundTrip();
    const bound = sqliteParams(params);
    const read = () => {
      if (db === this.db && typeof this.writeIdentity === 'string' && stalls(db, text, bound, heavyRelations(this.cachedSchema), aggregate))
        return readInProcess(this.file, text, bound);
      const { rows, columns: described } = sqliteAllBigInts(db, text, bound);
      return scaleRows(
        rows,
        described.map((c) => c.name),
        scalesOf(described),
      );
    };
    /* Only the handle nothing writes through can tell that nothing was written. */
    const kept = db === this.db ? this.kept() : undefined;
    if (kept) return kept.through(text, bound, read);
    sayUnkept();
    return read();
  }

  /** Every read this adapter answers is told to a witness (readWitness.ts); a memory database's cannot be. */
  get saysItsReads(): boolean {
    return typeof this.writeIdentity === 'string';
  }

  /** What this file's reads answered, until it changes; a memory database keeps none. */
  private kept(): KeptReads | undefined {
    if (typeof this.writeIdentity !== 'string') return undefined;
    return (this.keptReads ??= new KeptReads(this.db));
  }

  /**
   * SQLite stores the original statement text, so this is the real thing —
   * whitespace, comments, check constraints and all — not a reconstruction.
   * Indexes are appended because they are separate statements in
   * `sqlite_master` and are usually the first thing you want after the shape.
   */
  async ddl(table: string): Promise<string | undefined> {
    const name = this.assertTable(table);
    const row = this.db.prepare(`SELECT sql FROM sqlite_master WHERE name = ? AND type IN ('table','view')`).get(name) as
      | { sql?: string }
      | undefined;
    if (!row?.sql) return undefined;

    const indexes = this.db
      .prepare(
        `SELECT sql FROM sqlite_master
          WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL
          ORDER BY name`,
      )
      .all(name) as unknown as Array<{ sql: string }>;

    const parts = [`${row.sql.trim()};`];
    if (indexes.length) parts.push('', ...indexes.map((i) => `${i.sql.trim()};`));
    return parts.join('\n');
  }

  /**
   * The write path, on its own handle.
   *
   * `this.db` is opened read-only and stays that way for the life of the
   * process, so browsing can never write no matter what the UI believes. A
   * second handle is opened the first time an edit is actually applied.
   */
  async update(request: UpdateRequest): Promise<UpdateResult> {
    // A table that keeps a history is written with its row, or not at all.
    if (this.recordsHistory(request)) return this.transaction((tx) => tx.update(request));
    return this.queueWrite(() => this.updateNow(request));
  }

  private writeHost(): SqliteWriteHost {
    return {
      readDb: this.db,
      writeHandle: () => this.writeHandle(),
      assertTable: (name, db) => this.assertTable(name, db),
      isView: (table, db) => this.isView(table, db),
      tableInfo: (table, db) => this.tableInfo(table, db),
      count: (table, filter, limit) => this.count(table, filter, limit),
    };
  }

  private async updateNow(request: UpdateRequest, read = this.db, scoped = false): Promise<UpdateResult> {
    return sqliteUpdateNow(this.writeHost(), request, read, scoped);
  }

  private updateManyNow(requests: readonly UpdateRequest[], handle: DatabaseSync): UpdateResult[] {
    return sqliteUpdateManyNow(this.writeHost(), requests, handle);
  }

  /**
   * Add one row.
   *
   * The guards are `update`'s where they apply — real columns, coerced
   * values, a NOT NULL that cannot be handed null — but the key rules
   * invert: a primary key may be supplied (currency.code is one somebody
   * types) or left for the database to assign. What is deliberately *not*
   * pre-checked is completeness: a missing NOT NULL column with no default
   * is the database's refusal to make, and its message names the column
   * better than a paraphrase would.
   *
   * `RETURNING *` rather than last_insert_rowid plus a re-read: one
   * statement returns the row as stored — defaults filled, the assigned key
   * included — with no window for another write to land in between.
   */
  async insert(request: InsertRequest): Promise<InsertResult> {
    if (this.recordsHistory(request)) return this.transaction((tx) => tx.insert(request));
    return this.queueWrite(() => this.insertNow(request));
  }

  private async insertNow(request: InsertRequest, read = this.db, scoped = false): Promise<InsertResult> {
    return sqliteInsertNow(this.writeHost(), request, read, scoped);
  }

  private insertManyNow(requests: readonly InsertRequest[], handle: DatabaseSync): InsertResult[] {
    return sqliteInsertManyNow(this.writeHost(), requests, handle);
  }

  /**
   * Run a statement the user wrote.
   *
   * The read handle is opened `readOnly: true` at the file level, which SQLite
   * enforces in the engine — there is no session setting for a statement to
   * reset, so unlike the other two adapters no transaction wrapper is needed
   * to make the guarantee real.
   *
   * What SQLite does not have is a statement timeout, and `node:sqlite` is
   * synchronous with no interrupt, so a pathological statement on this handle
   * blocks the whole process rather than one request. The LIMIT wrap covers
   * the ordinary case — a streaming SELECT stops once it has enough rows — but
   * not an aggregate over a cross join, which has to finish before it returns
   * anything. So a read whose caller can stop it — one run inside
   * `withCancellation`, as every MCP tool call is — runs in a process of its
   * own instead, which its cap or a cancel kills (sqliteStatementProcess.ts).
   * The browser's SQL editor runs its reads that way too (dataWriteRoutes.ts);
   * only an in-memory database, which has no second handle, and a caller with
   * no signal keep the in-process handle and its limit.
   */
  async runSql(request: SqlRequest): Promise<SqlResult> {
    const captured = { ...request };
    return captured.write ? this.queueWrite(() => this.runSqlNow(captured)) : this.runSqlNow(captured);
  }

  private async runSqlNow(request: SqlRequest): Promise<SqlResult> {
    await roundTrip();
    const stacked = refuseStacked(request.text, 'sqlite');
    if (stacked) throw new Error(stacked);
    if (!request.write) {
      const outside = refuseOutsideTheFile(request.text);
      if (outside) throw new Refusal(outside);
    }
    if (request.refuseReserved) refuseReservedText(request.text, 'sqlite');

    const limit = clampLimit(request.limit);
    const bounded = !request.write && looksWrappable(request.text);
    const text = bounded ? boundStatement(request.text, limit) : trimStatement(request.text);

    /* A file, that is: an in-memory database has no second handle to open. */
    const signal = cancellation();
    if (!request.write && signal && typeof this.writeIdentity === 'string') {
      const started = performance.now();
      const answer = await runInStatementProcess(
        {
          file: this.file,
          text,
          fallback: trimStatement(request.text),
          bounded,
          limit,
          refuseReserved: request.refuseReserved === true,
        },
        statementCap(request.timeoutMs),
        signal,
      );
      if (answer.reserved !== undefined) throw reservedRefusal(answer.reserved);
      const truncated = answer.rows.length > limit;
      return {
        columns: dedupe(answer.columns),
        rows: scaleArrays(truncated ? answer.rows.slice(0, limit) : answer.rows, scalesOf(answer.types.map((type) => ({ type })))).map(
          (row) => row.map(valueSafe),
        ),
        ms: Math.round(performance.now() - started),
        truncated,
        bounded: answer.wrapped,
        sql: { text: answer.wrapped ? text : trimStatement(request.text), params: [] },
      };
    }

    const db = request.write ? this.writeHandle() : this.db;
    const prepare = (sql: string) => (request.refuseReserved ? prepareGuarded(db, sql) : db.prepare(sql));
    const started = performance.now();

    /* The wrap is an optimisation that is allowed to fail. Not every legal
       statement survives being made a derived table, and rather than enumerate
       which, a statement that will not compile wrapped is run as written and
       reported as unbounded. Safe to prepare twice because this handle cannot
       write. */
    let wrapped = bounded;
    let statement;
    try {
      statement = prepare(text);
    } catch (err) {
      if (!bounded) throw err;
      wrapped = false;
      statement = prepare(trimStatement(request.text));
    }

    if (request.write) {
      const info = statement.run();
      return {
        columns: [],
        rows: [],
        ms: Math.round(performance.now() - started),
        truncated: false,
        bounded: false,
        affected: Number(info.changes ?? 0),
        sql: { text, params: [] },
      };
    }

    /* Arrays and a real column list, both from the driver.

       `columns()` reports every output column including two of the same name,
       and `setReturnArrays` makes the rows positional so both values survive —
       an object keyed by name can only hold one of them. Deriving names from
       the first row's keys, which is what `query()` does, loses the duplicate
       and returns nothing at all for an empty result. */
    statement.setReturnArrays(true);
    /* Same reason as the table reads: a raw `SELECT` can return a 64-bit id,
       and without this the driver throws on the first one past 2^53. */
    statement.setReadBigInts(true);
    const described = statement.columns();
    const columns = dedupe(described.map((c) => c.name ?? c.column ?? '?'));
    /* Stepped, and stopped one past the limit: a statement the wrap could not bound (one that starts with a
       parenthesis SQLite will not take as a derived table, or one the wrap made invalid) used to be read whole
       with all() and sliced after, every row in memory first. */
    const stepped: unknown[][] = [];
    for (const row of statement.iterate() as Iterable<unknown[]>) {
      stepped.push(row);
      if (stepped.length > limit) break;
    }
    const raw = scaleArrays(stepped, scalesOf(described));

    /* Capped whether or not the wrap applied. `bounded` says who did the
       limiting — the database, or us after it had already done the work — and
       the caller shows that difference. What it never means is that more rows
       than asked for reach the client. */
    const truncated = raw.length > limit;
    const kept = truncated ? raw.slice(0, limit) : raw;

    return {
      columns,
      rows: kept.map((row) => row.map(valueSafe)),
      ms: Math.round(performance.now() - started),
      truncated,
      bounded: wrapped,
      sql: { text: wrapped ? text : trimStatement(request.text), params: [] },
    };
  }

  /**
   * Delete one row.
   *
   * The guards are `update`'s, for the same reason they are `update`'s: the
   * danger in an editor is never injection, it is a statement whose WHERE is
   * broader than the author believed. A delete has the sharper version of that
   * problem, so nothing here is relaxed.
   *
   * Foreign keys are the database's business. `node:sqlite` enables
   * `foreign_keys` by default — checked, not assumed — so a RESTRICT fires and
   * a CASCADE cascades exactly as the schema says, and the error the user sees
   * is SQLite's own.
   */
  async remove(request: DeleteRequest): Promise<DeleteResult> {
    if (this.recordsHistory(request)) return this.transaction((tx) => tx.remove(request));
    return this.queueWrite(() => this.removeNow(request));
  }

  private recordsHistory(request: { table?: unknown }): boolean {
    return capturesWrites(this, request?.table);
  }

  /**
   * A store's layout attested once per schema epoch rather than on every
   * read: its three catalog reads were two of every room's statements in an
   * App that keeps notices. The epoch — the schema versions, and the store's
   * meta row, a data fact — is one statement read first; the layout is
   * described again whenever it has moved.
   */
  private attestedStore<T>(store: StoreMeta, read: (attested: boolean) => T, db = this.db): T {
    const epoch = storeEpoch(db, store);
    const attested = this.catalogCache.get(epoch, `store:${store.name}`) === true;
    const result = read(attested);
    // Unattested, `read` attested the layout itself, and threw if it was not this version's.
    if (!attested) this.catalogCache.set(epoch, `store:${store.name}`, true);
    return result;
  }

  /** A write capture's reads on a transaction's own handle (writeCapture.ts). */
  private captureSource(handle: DatabaseSync): CaptureSource {
    return {
      writer: { dialect: 'sqlite', db: handle },
      read: async (table, key, columns) => {
        const result = await this.queryOn(
          {
            table,
            ...(columns ? { columns } : {}),
            limit: 2,
            offset: 0,
            filter: { groups: [Object.entries(key).map(([column, value]) => ({ column, op: '=' as const, value }))] },
          },
          handle,
        );
        return result.rows.length === 1 ? result.rows[0] : undefined;
      },
      rows: async (table, where, columns, limit) =>
        (
          await this.queryOn(
            {
              table,
              columns,
              limit,
              offset: 0,
              filter: { groups: [Object.entries(where).map(([column, value]) => ({ column, op: '=' as const, value }))] },
            },
            handle,
          )
        ).rows,
    };
  }

  private async lockRecordNow(request: DeleteRequest, write: DatabaseSync): Promise<void> {
    return sqliteLockRecordNow(this.writeHost(), request, write);
  }

  private async removeNow(request: DeleteRequest, read = this.db): Promise<DeleteResult> {
    return sqliteRemoveNow(this.writeHost(), request, read);
  }

  private writeHandle(): DatabaseSync {
    if (this.closed) throw new Refusal('This adapter is closed.');
    this.assertWriteIdentity();
    if (!this.writeDb) {
      const write = new DatabaseSync(this.file);
      try {
        this.assertWriteIdentity();
        waitForLocks(write);
        this.writeDb = write;
      } catch (error) {
        write.close();
        throw error;
      }
    }
    return this.writeDb;
  }

  /**
   * Several writes as one, or none of them.
   *
   * `BEGIN IMMEDIATE` serializes writers across processes, not just this queue.
   * Reads and mutation preflights inside the callback share its write handle.
   * Ordinary browsing remains on the separate read-only handle.
   *
   * `node:sqlite` is synchronous, so nothing can interleave *within* one
   * statement; the queue is what stops another request's write interleaving
   * *between* two of these.
   */
  async transaction<T>(run: (tx: WriteTransaction) => Promise<T>): Promise<T> {
    return this.transact((tx) => run(tx), undefined);
  }

  /**
   * Records and a durable journal in one transaction, the journal lent by
   * the App framework (storeHost.ts TransactionJournal): the command journal,
   * or a public placement's. Lent through the store host, never on the
   * class, so the database browser has no journal path at all. A verified
   * ordinary transaction's check is trusted host code, never a
   * handler/request: it runs after BEGIN and journal attestation and after
   * the operations drain, before COMMIT, and infers no tenant namespace, row
   * scope or bearer authority.
   */
  private async journalTransaction<J, T>(
    journal: SqliteTransactionJournal<J>,
    run: JournalRun<J, T>,
    options: JournalTransactionOptions<(db: DatabaseSync, catalog: SqliteScopeCatalog) => void> = {},
  ): Promise<T> {
    const { scope, verify, ordinaryVerify, bound, triggers } = options;
    if (ordinaryVerify !== undefined) {
      if (!isSqliteVerifiedCommandSource(this)) throw new Refusal('This verified command transaction is unavailable.');
      if (typeof ordinaryVerify !== 'function' || isProxy(ordinaryVerify) || typeof run !== 'function' || isProxy(run) || this.closed)
        throw new Refusal('This verified command transaction is unavailable.');
    }
    return this.transact(
      run as JournalRun<J | undefined, T>,
      journal,
      scope,
      verify,
      undefined,
      ordinaryVerify as (() => void) | undefined,
      bound,
      triggers,
    );
  }

  async scopeTransaction<T>(
    input: RowScope,
    run: (tx: WriteTransaction, catalog: DatabaseSchema) => Promise<T>,
    triggers?: TriggerAcceptance,
  ): Promise<T> {
    const scope = captureRowScope(input);
    if (this.closed) throw new Refusal('This adapter is closed.');
    return this.transact(
      (tx, _journal, catalog) => run(tx, catalog!),
      undefined,
      scope,
      undefined,
      undefined,
      undefined,
      undefined,
      triggers,
    );
  }

  /** Private source-owner boundary, deliberately absent from Adapter. The
   * verifier is trusted host code, never a business callback or wire value.
   * It must be synchronous and may not retain the raw handle. */
  async scopeVerifiedTransaction<T>(
    input: RowScope,
    verify: (db: DatabaseSync, catalog: SqliteScopeCatalog) => void,
    run: (tx: WriteTransaction, catalog: DatabaseSchema) => Promise<T>,
  ): Promise<T> {
    const scope = captureRowScope(input);
    if (typeof verify !== 'function' || typeof run !== 'function' || this.closed || Object.keys(scope).some(isRuntimeTable))
      throw new Refusal('This verified transaction is unavailable.');
    return this.transact((tx, _journal, catalog) => run(tx, catalog!), undefined, scope, verify);
  }

  /** Internal runtime-owner composition, deliberately absent from Adapter.
   * Only trusted runtime code may create bounded maintenance facades here; raw
   * handles must never reach business handlers, policies or request callbacks.
   * Runtime edits share the ordinary writer queue, drain and outcome handling. */
  async runtimeMaintenanceTransaction<T>(
    verify: (db: DatabaseSync) => void,
    run: (db: DatabaseSync, operations: TransactionOperations, assertCurrent: () => void) => Promise<T>,
  ): Promise<T> {
    if (this.closed || typeof verify !== 'function' || typeof run !== 'function') throw new Refusal('Runtime maintenance is unavailable.');
    return this.transact<unknown, T>(
      async () => {
        throw new Refusal('Runtime maintenance is unavailable.');
      },
      undefined,
      {},
      verify,
      run,
    );
  }

  private transactionHost(): SqliteTransactionHost {
    return {
      adapter: this,
      catalogCache: this.catalogCache,
      isClosed: () => this.closed,
      writeHandle: () => this.writeHandle(),
      clearWriteHandle: (handle) => {
        if (this.writeDb === handle) this.writeDb = null;
      },
      setTxEpoch: (entry, matching) => {
        if (matching !== undefined) {
          if (this.txEpoch?.handle === matching) this.txEpoch = entry;
        } else {
          this.txEpoch = entry;
        }
      },
      queueWrite: (work) => this.queueWrite(work),
      captureSource: (handle) => this.captureSource(handle),
      queryOn: (r, db) => this.queryOn(r, db),
      countOn: (table, filter, db) => this.countOn(table, filter, db),
      aggregateOn: (r, db) => this.aggregateOn(r, db),
      cteOn: (r, db) => this.cteOn(r, db),
      readRows: (text, params, raw, db) => this.readRows(text, params, raw, db),
      insertNow: (r, handle, scoped) => this.insertNow(r, handle, scoped),
      removeNow: (r, handle) => this.removeNow(r, handle),
      updateNow: (r, handle, scoped) => this.updateNow(r, handle, scoped),
      insertManyNow: (rs, handle) => this.insertManyNow(rs, handle),
      updateManyNow: (rs, handle) => this.updateManyNow(rs, handle),
      lockRecordNow: (r, handle) => this.lockRecordNow(r, handle),
    };
  }

  private async transact<J, T>(
    run: JournalRun<J | undefined, T>,
    journal: SqliteTransactionJournal<J> | undefined,
    scope?: RowScope,
    verify?: (db: DatabaseSync, catalog: SqliteScopeCatalog) => void,
    maintenance?: (db: DatabaseSync, operations: TransactionOperations, assertCurrent: () => void) => Promise<T>,
    ordinaryVerify?: () => void,
    bound?: RowScope,
    triggers?: TriggerAcceptance,
  ): Promise<T> {
    return executeSqliteTransaction(this.transactionHost(), run, journal, scope, verify, maintenance, ordinaryVerify, bound, triggers);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!inFileWrite(this.writeIdentity)) await this.writes.run(async () => {}).catch(() => {});
    const write = this.writeDb;
    this.writeDb = null;
    try {
      if (this.db.isOpen) this.db.close();
    } finally {
      if (write?.isOpen) write.close();
    }
  }

  /**
   * Table names are the one identifier that cannot be a bound parameter, so
   * they are checked against the catalog rather than escaped and hoped for.
   * An unknown name is rejected before it reaches a statement.
   */
  /**
   * The same check for a read on the browsing handle, answered from the
   * catalog read on connect when it names the table: a name found there is
   * one the catalog gave, so the probe would only say so again, once per
   * statement. A name it does not hold — a table made since — still gets the
   * live probe, and so does every write (assertTable).
   */
  private readTable(name: string): string {
    if (this.cachedSchema?.tables.some((table) => table.id === name)) return name;
    return this.assertTable(name);
  }

  private assertTable(name: string, db = this.db): string {
    /* Inside a write transaction, every name at once, kept under its epoch:
       the first write of an epoch reads the list, and no later one asks. */
    const epoch = this.epochOf(db);
    if (epoch !== undefined) {
      const names = this.catalogCache.throughSync(epoch, 'tables', () =>
        frozen(
          new Set(
            (db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view')`).all() as Array<{ name: string }>).map(
              (row) => row.name,
            ),
          ),
        ),
      );
      if (!(names as Set<string>).has(name)) throw new Error(`No table or view called "${name}" in this database.`);
      return name;
    }
    const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?`).get(name);
    if (!exists) throw new Error(`No table or view called "${name}" in this database.`);
    return name;
  }

  /** A table's columns, as a write reads them: from the catalog, or inside a
   * write transaction from what was read under the epoch it holds. */
  private tableInfo(table: string, db: DatabaseSync): SqliteColumnRow[] {
    return this.catalogCache.throughSync(this.epochOf(db), `columns:${table}`, () =>
      frozen(
        (db.prepare(`PRAGMA main.table_xinfo(${ANSI_STYLE.quote(table)})`).all() as unknown as SqliteColumnRow[]).filter(
          (c) => c.hidden !== 1,
        ),
      ),
    ) as SqliteColumnRow[];
  }

  /** Whether a relation is a view, as a write reads it: kept under the epoch, as its columns are. */
  private isView(table: string, db: DatabaseSync): boolean {
    return this.catalogCache.throughSync(
      this.epochOf(db),
      `view:${table}`,
      () => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = ?`).get(table) !== undefined,
    ) as boolean;
  }

  /** The epoch the open write transaction holds, when `db` is its handle and it is still open. */
  private epochOf(db: DatabaseSync): string | undefined {
    return this.txEpoch?.handle === db && db.isTransaction ? this.txEpoch.epoch : undefined;
  }
}
