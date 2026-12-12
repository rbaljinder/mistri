/**
 * MySQL 8 / MariaDB catalog introspection and column profiling.
 *
 * Reads `information_schema.TABLES`, `COLUMNS`, `KEY_COLUMN_USAGE`,
 * `REFERENTIAL_CONSTRAINTS`, `STATISTICS`, and `CHECK_CONSTRAINTS` in one
 * parallel batched wave so connecting over a remote link pays a single
 * round-trip latency budget.
 */
import { MYSQL_STYLE, type ColumnProfile, type ProfileLimits, type ProfileResult } from './adapter.js';
import type { MysqlQuery } from './mysqlPool.js';
import { isMysqlSystemSchema, mysqlValueSafe, qualifiedMysql } from './mysqlValues.js';
import { isRuntimeTable } from '../shared/runtimeTables.js';
import {
  chooseColumnReference,
  columnKind,
  deleteRuleOf,
  isJsonType,
  type ColumnMeta,
  type ColumnReferenceCandidate,
  type DatabaseSchema,
  type ForeignKey,
  type TableMeta,
} from '../shared/schema.js';
import { checkFlag, checkVocabulary, mysqlEnumVocabulary } from '../shared/vocabulary.js';

export interface MysqlLocated {
  readonly schema: string;
  readonly name: string;
  readonly isView: boolean;
}

export interface MysqlColumnRow {
  readonly table_schema: string;
  readonly table_name: string;
  readonly column_name: string;
  readonly ordinal_position: number;
  readonly column_type: string;
  readonly data_type: string;
  readonly is_nullable: string;
  readonly column_default: string | null;
  readonly extra: string;
  readonly numeric_scale: number | null;
  readonly character_maximum_length: number | null;
  readonly column_comment: string | null;
  readonly is_pk?: boolean;
}

interface RawTableRow {
  table_schema: string;
  table_name: string;
  table_type: string;
  table_rows: number | string | null;
  table_comment: string | null;
}

interface RawPkRow {
  table_schema: string;
  table_name: string;
  column_name: string;
  ordinal_position: number | string;
}

interface RawFkRow {
  constraint_schema: string;
  constraint_name: string;
  table_name: string;
  column_name: string;
  ordinal_position: number | string;
  referenced_table_schema: string;
  referenced_table_name: string;
  referenced_column_name: string;
  delete_rule: string | null;
}

interface RawStatRow {
  table_schema: string;
  table_name: string;
  index_name: string;
  non_unique: number | string;
  seq_in_index: number | string;
  column_name: string | null;
}

interface RawCheckRow {
  table_schema: string;
  table_name: string;
  constraint_name: string;
  check_clause: string;
}

const DEFAULT_SCAN_AT_MOST = 100_000;
const DEFAULT_SAMPLE_SIZE = 10_000;

function field(row: Record<string, unknown>, key: string): unknown {
  if (key in row) return row[key];
  const upper = key.toUpperCase();
  if (upper in row) return row[upper];
  const lower = key.toLowerCase();
  return row[lower];
}

function asString(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function schemaClause(schemas: readonly string[], column: string): { sql: string; params: string[] } {
  if (schemas.length) {
    return {
      sql: `${column} IN (${schemas.map(() => '?').join(', ')})`,
      params: [...schemas],
    };
  }
  return {
    sql: `${column} NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys', 'mistri')`,
    params: [],
  };
}

function isAutoIncrement(extra: string): boolean {
  return /\bauto_increment\b/i.test(extra);
}

function isGeneratedColumn(extra: string): boolean {
  return /\bgenerated\b/i.test(extra);
}

/** Introspect MySQL/MariaDB catalog metadata across the selected schemas in one batched wave. */
export async function introspectMysqlDatabase(
  db: MysqlQuery,
  label: string,
  requestedSchemas: readonly string[],
  defaultDatabase?: string,
): Promise<DatabaseSchema> {
  const effectiveSchemas = requestedSchemas.length
    ? requestedSchemas.filter((s) => !isMysqlSystemSchema(s))
    : defaultDatabase && !isMysqlSystemSchema(defaultDatabase)
      ? [defaultDatabase]
      : [];

  const tClause = schemaClause(effectiveSchemas, 'TABLE_SCHEMA');
  const kClause = schemaClause(effectiveSchemas, 'k.TABLE_SCHEMA');
  const tcClause = schemaClause(effectiveSchemas, 'tc.TABLE_SCHEMA');

  const [tablesRes, columnsRes, pkRes, fkRes, statsRes, checksRes] = await Promise.all([
    db.query(
      `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, TABLE_TYPE AS table_type, TABLE_ROWS AS table_rows, TABLE_COMMENT AS table_comment
         FROM information_schema.TABLES
        WHERE ${tClause.sql}
          AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
        ORDER BY TABLE_SCHEMA, TABLE_NAME`,
      tClause.params,
    ),
    db.query(
      `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, COLUMN_NAME AS column_name, ORDINAL_POSITION AS ordinal_position,
              COLUMN_TYPE AS column_type, DATA_TYPE AS data_type, IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default,
              EXTRA AS extra, NUMERIC_SCALE AS numeric_scale, CHARACTER_MAXIMUM_LENGTH AS character_maximum_length, COLUMN_COMMENT AS column_comment
         FROM information_schema.COLUMNS
        WHERE ${tClause.sql}
        ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
      tClause.params,
    ),
    db.query(
      `SELECT k.TABLE_SCHEMA AS table_schema, k.TABLE_NAME AS table_name, k.COLUMN_NAME AS column_name, k.ORDINAL_POSITION AS ordinal_position
         FROM information_schema.KEY_COLUMN_USAGE k
        WHERE ${kClause.sql}
          AND k.CONSTRAINT_NAME = 'PRIMARY'
        ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.ORDINAL_POSITION`,
      kClause.params,
    ),
    db.query(
      `SELECT k.CONSTRAINT_SCHEMA AS constraint_schema, k.CONSTRAINT_NAME AS constraint_name,
              k.TABLE_NAME AS table_name, k.COLUMN_NAME AS column_name, k.ORDINAL_POSITION AS ordinal_position,
              k.REFERENCED_TABLE_SCHEMA AS referenced_table_schema, k.REFERENCED_TABLE_NAME AS referenced_table_name,
              k.REFERENCED_COLUMN_NAME AS referenced_column_name, rc.DELETE_RULE AS delete_rule
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
           ON rc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
          AND rc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          AND rc.TABLE_NAME = k.TABLE_NAME
        WHERE ${kClause.sql}
          AND k.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY k.CONSTRAINT_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      kClause.params,
    ),
    db.query(
      `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, INDEX_NAME AS index_name,
              NON_UNIQUE AS non_unique, SEQ_IN_INDEX AS seq_in_index, COLUMN_NAME AS column_name
         FROM information_schema.STATISTICS
        WHERE ${tClause.sql}
        ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      tClause.params,
    ),
    db
      .query(
        `SELECT tc.TABLE_SCHEMA AS table_schema, tc.TABLE_NAME AS table_name,
                tc.CONSTRAINT_NAME AS constraint_name, cc.CHECK_CLAUSE AS check_clause
           FROM information_schema.TABLE_CONSTRAINTS tc
           JOIN information_schema.CHECK_CONSTRAINTS cc
             ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
            AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
          WHERE ${tcClause.sql}
            AND tc.CONSTRAINT_TYPE = 'CHECK'`,
        tcClause.params,
      )
      .catch(() => ({ rows: [], fields: [] })),
  ]);

  const tableRows: RawTableRow[] = tablesRes.rows
    .map((r) => ({
      table_schema: asString(field(r, 'table_schema')),
      table_name: asString(field(r, 'table_name')),
      table_type: asString(field(r, 'table_type')),
      table_rows: field(r, 'table_rows') as number | string | null,
      table_comment: asNullableString(field(r, 'table_comment')),
    }))
    .filter((r) => r.table_name && !isMysqlSystemSchema(r.table_schema) && !isRuntimeTable(r.table_name));

  const distinctSchemas = new Set(tableRows.map((t) => t.table_schema));
  const singleSchema = distinctSchemas.size <= 1;
  const tableIdOf = (schema: string, name: string): string => (singleSchema ? name : `${schema}.${name}`);
  const knownTables = new Set(tableRows.map((t) => `${t.table_schema}.${t.table_name}`));

  const pkByTable = new Map<string, string[]>();
  for (const raw of pkRes.rows) {
    const r: RawPkRow = {
      table_schema: asString(field(raw, 'table_schema')),
      table_name: asString(field(raw, 'table_name')),
      column_name: asString(field(raw, 'column_name')),
      ordinal_position: Number(field(raw, 'ordinal_position') ?? 0),
    };
    const key = `${r.table_schema}.${r.table_name}`;
    let list = pkByTable.get(key);
    if (!list) pkByTable.set(key, (list = []));
    list.push(r.column_name);
  }

  // Group foreign key columns by constraint, preserving ORDINAL_POSITION.
  const fkGrouped = new Map<
    string,
    {
      name: string;
      fromSchema: string;
      fromTable: string;
      toSchema: string;
      toTable: string;
      fromCols: string[];
      toCols: string[];
      onDelete?: ReturnType<typeof deleteRuleOf>;
    }
  >();
  for (const raw of fkRes.rows) {
    const r: RawFkRow = {
      constraint_schema: asString(field(raw, 'constraint_schema')),
      constraint_name: asString(field(raw, 'constraint_name')),
      table_name: asString(field(raw, 'table_name')),
      column_name: asString(field(raw, 'column_name')),
      ordinal_position: Number(field(raw, 'ordinal_position') ?? 0),
      referenced_table_schema: asString(field(raw, 'referenced_table_schema')),
      referenced_table_name: asString(field(raw, 'referenced_table_name')),
      referenced_column_name: asString(field(raw, 'referenced_column_name')),
      delete_rule: asNullableString(field(raw, 'delete_rule')),
    };
    const fromKey = `${r.constraint_schema}.${r.table_name}`;
    const toKey = `${r.referenced_table_schema}.${r.referenced_table_name}`;
    if (!knownTables.has(fromKey) || !knownTables.has(toKey)) continue;
    const fkKey = `${fromKey}:${r.constraint_name}`;
    let entry = fkGrouped.get(fkKey);
    if (!entry) {
      entry = {
        name: r.constraint_name,
        fromSchema: r.constraint_schema,
        fromTable: r.table_name,
        toSchema: r.referenced_table_schema,
        toTable: r.referenced_table_name,
        fromCols: [],
        toCols: [],
        onDelete: deleteRuleOf(r.delete_rule),
      };
      fkGrouped.set(fkKey, entry);
    }
    entry.fromCols.push(r.column_name);
    entry.toCols.push(r.referenced_column_name);
  }

  const foreignKeys: ForeignKey[] = [];
  const refCandidates = new Map<string, ColumnReferenceCandidate[]>();
  for (const entry of fkGrouped.values()) {
    const fromId = tableIdOf(entry.fromSchema, entry.fromTable);
    const toId = tableIdOf(entry.toSchema, entry.toTable);
    foreignKeys.push({
      name: entry.name,
      from: { table: fromId, columns: entry.fromCols },
      to: { table: toId, columns: entry.toCols },
      ...(entry.onDelete ? { onDelete: entry.onDelete } : {}),
    });
    const composite = entry.fromCols.length > 1;
    for (let i = 0; i < entry.fromCols.length; i += 1) {
      const colKey = `${entry.fromSchema}.${entry.fromTable}.${entry.fromCols[i]}`;
      let list = refCandidates.get(colKey);
      if (!list) refCandidates.set(colKey, (list = []));
      list.push({ reference: { table: toId, column: entry.toCols[i]! }, composite });
    }
  }

  // Group secondary indexes by table and index name.
  const indexesByTable = new Map<string, Map<string, { unique: boolean; columns: Array<string | null> }>>();
  for (const raw of statsRes.rows) {
    const r: RawStatRow = {
      table_schema: asString(field(raw, 'table_schema')),
      table_name: asString(field(raw, 'table_name')),
      index_name: asString(field(raw, 'index_name')),
      non_unique: Number(field(raw, 'non_unique') ?? 1),
      seq_in_index: Number(field(raw, 'seq_in_index') ?? 1),
      column_name: asNullableString(field(raw, 'column_name')),
    };
    const tKey = `${r.table_schema}.${r.table_name}`;
    let byIndex = indexesByTable.get(tKey);
    if (!byIndex) indexesByTable.set(tKey, (byIndex = new Map()));
    let idx = byIndex.get(r.index_name);
    if (!idx) byIndex.set(r.index_name, (idx = { unique: r.non_unique === 0, columns: [] }));
    idx.columns.push(r.column_name);
  }

  // Group CHECK constraint clauses by table.
  const checksByTable = new Map<string, string[]>();
  for (const raw of checksRes.rows) {
    const r: RawCheckRow = {
      table_schema: asString(field(raw, 'table_schema')),
      table_name: asString(field(raw, 'table_name')),
      constraint_name: asString(field(raw, 'constraint_name')),
      check_clause: asString(field(raw, 'check_clause')),
    };
    const tKey = `${r.table_schema}.${r.table_name}`;
    let list = checksByTable.get(tKey);
    if (!list) checksByTable.set(tKey, (list = []));
    if (r.check_clause) list.push(r.check_clause);
  }

  // Group columns by table.
  const columnsByTable = new Map<string, MysqlColumnRow[]>();
  for (const raw of columnsRes.rows) {
    const row: MysqlColumnRow = {
      table_schema: asString(field(raw, 'table_schema')),
      table_name: asString(field(raw, 'table_name')),
      column_name: asString(field(raw, 'column_name')),
      ordinal_position: Number(field(raw, 'ordinal_position') ?? 0),
      column_type: asString(field(raw, 'column_type')),
      data_type: asString(field(raw, 'data_type')),
      is_nullable: asString(field(raw, 'is_nullable')),
      column_default: asNullableString(field(raw, 'column_default')),
      extra: asString(field(raw, 'extra')),
      numeric_scale: asNullableNumber(field(raw, 'numeric_scale')),
      character_maximum_length: asNullableNumber(field(raw, 'character_maximum_length')),
      column_comment: asNullableString(field(raw, 'column_comment')),
    };
    const tKey = `${row.table_schema}.${row.table_name}`;
    let list = columnsByTable.get(tKey);
    if (!list) columnsByTable.set(tKey, (list = []));
    list.push(row);
  }

  const tables: TableMeta[] = tableRows.map((t) => {
    const tKey = `${t.table_schema}.${t.table_name}`;
    const isView = t.table_type.toUpperCase() === 'VIEW';
    const pkCols = pkByTable.get(tKey) ?? [];
    const pkSet = new Set(pkCols);
    const checks = checksByTable.get(tKey) ?? [];
    const rawCols = columnsByTable.get(tKey) ?? [];

    let fillsKey = false;
    const columns: ColumnMeta[] = rawCols.map((c) => {
      const primaryKey = pkSet.has(c.column_name);
      const autoInc = isAutoIncrement(c.extra);
      const generated = isGeneratedColumn(c.extra);
      if (primaryKey && autoInc) fillsKey = true;

      const colType = c.column_type || c.data_type;
      const enumAllowed = mysqlEnumVocabulary(colType);
      let checkAllowed: string[] | undefined;
      let isFlag = false;
      for (const clause of checks) {
        if (!checkAllowed) checkAllowed = checkVocabulary(clause, c.column_name);
        if (!isFlag && checkFlag(clause, c.column_name)) isFlag = true;
      }
      const allowed = enumAllowed ?? checkAllowed;
      const refChoice = chooseColumnReference(refCandidates.get(`${tKey}.${c.column_name}`) ?? []);
      const isDecimal = /^(?:decimal|numeric)\b/i.test(c.data_type);
      const isText = /^(?:varchar|char|tinytext|text|mediumtext|longtext)\b/i.test(c.data_type);

      return {
        name: c.column_name,
        type: colType,
        nullable: c.is_nullable.toUpperCase() === 'YES',
        primaryKey,
        ...(generated ? { writable: false } : {}),
        ...(refChoice.kind === 'one' ? { references: refChoice.reference } : {}),
        ...(c.column_default !== null ? { default: c.column_default } : {}),
        ...(c.column_default !== null || autoInc || generated ? { hasDefault: true } : {}),
        ...(autoInc ? { identity: 'by-default' as const } : {}),
        ...(isDecimal && c.numeric_scale !== null ? { scale: c.numeric_scale } : {}),
        ...(allowed ? { allowed } : {}),
        ...(isFlag ? { flag: true as const } : {}),
        ...(isText && c.character_maximum_length !== null && c.character_maximum_length <= 65_535
          ? { text: { max: c.character_maximum_length } }
          : {}),
        ...(c.column_comment ? { comment: c.column_comment } : {}),
      };
    });

    // Order primary key columns by ORDINAL_POSITION is preserved via pkCols; keep table column order in `columns`.
    const idxMap = indexesByTable.get(tKey);
    const leading = new Set<string>();
    const uniqueSingle = new Set<string>();
    const uniquePairList: Array<[string, string]> = [];
    if (idxMap) {
      for (const idx of idxMap.values()) {
        const first = idx.columns[0];
        if (first) leading.add(first);
        if (idx.unique && idx.columns.every((col): col is string => col !== null)) {
          if (idx.columns.length === 1) uniqueSingle.add(idx.columns[0]!);
          else if (idx.columns.length === 2) uniquePairList.push([idx.columns[0]!, idx.columns[1]!]);
        }
      }
    }
    if (pkCols.length) leading.add(pkCols[0]!);

    const approxRows = asNullableNumber(t.table_rows);
    return {
      id: tableIdOf(t.table_schema, t.table_name),
      name: t.table_name,
      schema: t.table_schema,
      columns,
      ...(approxRows !== null && !isView ? { approxRows } : {}),
      ...(t.table_comment && !isView ? { comment: t.table_comment } : {}),
      ...(fillsKey ? { fillsKey: true as const } : {}),
      isView,
      ...(idxMap ? { indexed: [...leading] } : {}),
      ...(uniqueSingle.size ? { unique: [...uniqueSingle] } : {}),
      ...(uniquePairList.length ? { uniquePairs: uniquePairList } : {}),
    };
  });

  return {
    label,
    dialect: 'mysql',
    tables,
    foreignKeys,
    readAt: new Date().toISOString(),
  };
}

/** Profile a MySQL/MariaDB table's columns (null fraction, distinct count, min/max, top common values). */
export async function profileMysqlTable(
  db: MysqlQuery,
  table: TableMeta,
  located: MysqlLocated,
  limits: ProfileLimits = {},
): Promise<ProfileResult> {
  const started = performance.now();
  const scanAtMost = limits.scanAtMost ?? DEFAULT_SCAN_AT_MOST;
  const sampleSize = limits.sampleSize ?? DEFAULT_SAMPLE_SIZE;
  const rel = qualifiedMysql(located);

  const countRes = await db.query(`SELECT COUNT(*) AS n FROM ${rel}`);
  const totalRows = Number(field(countRes.rows[0] ?? {}, 'n') ?? 0);
  const sampling = totalRows > scanAtMost;
  const sourceRef = sampling ? `(SELECT * FROM ${rel} LIMIT ${sampleSize}) AS mistri_sample` : rel;
  const denominator = sampling ? Math.min(totalRows, sampleSize) : totalRows;

  const profiles: ColumnProfile[] = [];
  for (const col of table.columns) {
    const q = MYSQL_STYLE.quote(col.name);
    const kind = columnKind(col.type);
    const canRange = kind !== 'other' && !isJsonType(col.type);
    const aggSql = canRange
      ? `SELECT SUM(CASE WHEN ${q} IS NULL THEN 1 ELSE 0 END) AS nulls, COUNT(DISTINCT ${q}) AS dist, MIN(${q}) AS lo, MAX(${q}) AS hi FROM ${sourceRef}`
      : `SELECT SUM(CASE WHEN ${q} IS NULL THEN 1 ELSE 0 END) AS nulls, COUNT(DISTINCT ${q}) AS dist FROM ${sourceRef}`;
    const aggRes = await db.query(aggSql);
    const row = aggRes.rows[0] ?? {};
    const nulls = Number(field(row, 'nulls') ?? 0);
    const distinct = Number(field(row, 'dist') ?? 0);
    const nullFrac = denominator > 0 ? nulls / denominator : 0;

    let common: Array<{ value: unknown; frac: number }> | undefined;
    if (denominator > 0 && distinct > 0 && distinct < denominator && canRange) {
      const topRes = await db.query(
        `SELECT ${q} AS val, COUNT(*) AS cnt FROM ${sourceRef} WHERE ${q} IS NOT NULL GROUP BY ${q} HAVING COUNT(*) > 1 ORDER BY cnt DESC LIMIT 5`,
      );
      if (topRes.rows.length) {
        common = topRes.rows.map((r) => ({
          value: mysqlValueSafe(field(r, 'val')),
          frac: Number(field(r, 'cnt') ?? 0) / denominator,
        }));
      }
    }

    profiles.push({
      column: col.name,
      type: col.type,
      nullFrac,
      distinct,
      ...(canRange && field(row, 'lo') !== null && field(row, 'lo') !== undefined ? { min: mysqlValueSafe(field(row, 'lo')) } : {}),
      ...(canRange && field(row, 'hi') !== null && field(row, 'hi') !== undefined ? { max: mysqlValueSafe(field(row, 'hi')) } : {}),
      ...(common ? { common } : {}),
    });
  }

  return {
    table: table.id,
    rows: totalRows,
    columns: profiles,
    source: sampling ? 'sample' : 'scan',
    ...(sampling ? { sampled: denominator } : {}),
    ms: Math.round(performance.now() - started),
  };
}
