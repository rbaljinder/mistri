/**
 * SQL Server catalog introspection (`sys.tables`, `sys.views`, `sys.columns`,
 * `sys.foreign_keys`, `sys.indexes`, `sys.check_constraints`) and profiling.
 */
import { MSSQL_STYLE, type ColumnProfile, type ProfileLimits, type ProfileResult } from './adapter.js';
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
import { checkFlag, checkVocabulary } from '../shared/vocabulary.js';

export interface MssqlQueryResult {
  readonly rows: Record<string, unknown>[];
  readonly columns: string[];
  readonly arrays?: unknown[][];
}

export interface MssqlRunner {
  query(sql: string, params?: readonly unknown[], options?: { arrayRowMode?: boolean }): Promise<MssqlQueryResult>;
}

const SYSTEM_SCHEMAS = new Set([
  'sys',
  'information_schema',
  'guest',
  'db_owner',
  'db_accessadmin',
  'db_securityadmin',
  'db_ddladmin',
  'db_backupoperator',
  'db_datareader',
  'db_datawriter',
  'db_denydatareader',
  'db_denydatawriter',
]);

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Normalize one SQL Server value for JSON transport without rounding 64-bit integers. */
export function mssqlValueSafe(value: unknown, preserveBinary = false): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value.toString();
  }
  if (value instanceof Uint8Array) {
    return preserveBinary ? value : `<${value.byteLength} bytes>`;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return value;
}

/** Normalize one SQL Server row object. */
export function mssqlRowSafe(row: Record<string, unknown>, preserveBinary = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = mssqlValueSafe(v, preserveBinary);
  }
  return out;
}

/** Bracket-quote `[schema].[table]`. */
export function qualifiedMssql(at: { schema: string; name: string }): string {
  return `${MSSQL_STYLE.quote(at.schema)}.${MSSQL_STYLE.quote(at.name)}`;
}

/** Introspect SQL Server catalog metadata in one parallel wave against `sys.*` views. */
export async function introspectMssqlDatabase(
  db: MssqlRunner,
  label: string,
  requestedSchemas: readonly string[] = [],
): Promise<DatabaseSchema> {
  const [objectsRes, colsRes, fkRes, idxRes, checksRes] = await Promise.all([
    db.query(
      `SELECT s.name AS schema_name, o.name AS table_name, o.type AS object_type,
              SUM(CASE WHEN p.index_id IN (0, 1) THEN p.rows ELSE 0 END) AS approx_rows
         FROM sys.objects o
         JOIN sys.schemas s ON s.schema_id = o.schema_id
         LEFT JOIN sys.partitions p ON p.object_id = o.object_id AND p.index_id IN (0, 1)
        WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
        GROUP BY s.name, o.name, o.type
        ORDER BY s.name, o.name`,
    ),
    db.query(
      `SELECT s.name AS schema_name, o.name AS table_name, c.name AS column_name, c.column_id AS ordinal_position,
              t.name AS data_type, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, c.is_computed,
              dc.definition AS default_definition
         FROM sys.columns c
         JOIN sys.objects o ON o.object_id = c.object_id
         JOIN sys.schemas s ON s.schema_id = o.schema_id
         JOIN sys.types t ON t.user_type_id = c.user_type_id
         LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
        WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
        ORDER BY s.name, o.name, c.column_id`,
    ),
    db.query(
      `SELECT fk.name AS constraint_name,
              ps.name AS from_schema, pt.name AS from_table, pc.name AS from_column,
              rs.name AS to_schema, rt.name AS to_table, rc.name AS to_column,
              fkc.constraint_column_id AS ordinal_position,
              fk.delete_referential_action_desc AS delete_rule
         FROM sys.foreign_keys fk
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         JOIN sys.objects pt ON pt.object_id = fk.parent_object_id
         JOIN sys.schemas ps ON ps.schema_id = pt.schema_id
         JOIN sys.columns pc ON pc.object_id = pt.object_id AND pc.column_id = fkc.parent_column_id
         JOIN sys.objects rt ON rt.object_id = fk.referenced_object_id
         JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
         JOIN sys.columns rc ON rc.object_id = rt.object_id AND rc.column_id = fkc.referenced_column_id
        ORDER BY ps.name, pt.name, fk.name, fkc.constraint_column_id`,
    ),
    db.query(
      `SELECT s.name AS schema_name, o.name AS table_name, i.name AS index_name,
              i.is_primary_key, i.is_unique, i.has_filter, ic.key_ordinal, c.name AS column_name
         FROM sys.indexes i
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         JOIN sys.objects o ON o.object_id = i.object_id
         JOIN sys.schemas s ON s.schema_id = o.schema_id
        WHERE o.type = 'U' AND o.is_ms_shipped = 0 AND i.name IS NOT NULL
        ORDER BY s.name, o.name, i.name, ic.key_ordinal`,
    ),
    db
      .query(
        `SELECT s.name AS schema_name, o.name AS table_name, cc.definition AS check_clause
           FROM sys.check_constraints cc
           JOIN sys.objects o ON o.object_id = cc.parent_object_id
           JOIN sys.schemas s ON s.schema_id = o.schema_id
          WHERE o.is_ms_shipped = 0`,
      )
      .catch(() => ({ rows: [], columns: [] })),
  ]);

  const wanted = requestedSchemas.length ? new Set(requestedSchemas.map((s) => s.toLowerCase())) : undefined;
  const keepSchema = (schema: string) => !SYSTEM_SCHEMAS.has(schema.toLowerCase()) && (!wanted || wanted.has(schema.toLowerCase()));

  const relations = objectsRes.rows
    .map((r) => ({
      schema: String(r.schema_name ?? 'dbo'),
      name: String(r.table_name ?? ''),
      isView:
        String(r.object_type ?? '')
          .trim()
          .toUpperCase() === 'V',
      approxRows: r.approx_rows != null ? Number(r.approx_rows) : undefined,
    }))
    .filter((r) => r.name && keepSchema(r.schema) && !isRuntimeTable(r.name));

  const distinctSchemas = new Set(relations.map((r) => r.schema));
  const singleDbo = distinctSchemas.size <= 1 && (!distinctSchemas.size || distinctSchemas.has('dbo'));
  const tableIdOf = (schema: string, name: string) => (singleDbo ? name : `${schema}.${name}`);
  const known = new Set(relations.map((r) => `${r.schema}.${r.name}`));

  const pkByTable = new Map<string, string[]>();
  const indexesByTable = new Map<string, Map<string, { unique: boolean; filtered: boolean; columns: string[] }>>();
  for (const r of idxRes.rows) {
    const schema = String(r.schema_name ?? 'dbo');
    const table = String(r.table_name ?? '');
    const tKey = `${schema}.${table}`;
    if (!known.has(tKey)) continue;
    const idxName = String(r.index_name ?? '');
    const colName = String(r.column_name ?? '');
    if (r.is_primary_key) {
      let pks = pkByTable.get(tKey);
      if (!pks) pkByTable.set(tKey, (pks = []));
      pks.push(colName);
    }
    let byIndex = indexesByTable.get(tKey);
    if (!byIndex) indexesByTable.set(tKey, (byIndex = new Map()));
    let idx = byIndex.get(idxName);
    if (!idx) {
      idx = { unique: Boolean(r.is_unique), filtered: Boolean(r.has_filter), columns: [] };
      byIndex.set(idxName, idx);
    }
    idx.columns.push(colName);
  }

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
  for (const r of fkRes.rows) {
    const fromSchema = String(r.from_schema ?? 'dbo');
    const fromTable = String(r.from_table ?? '');
    const toSchema = String(r.to_schema ?? 'dbo');
    const toTable = String(r.to_table ?? '');
    const fromKey = `${fromSchema}.${fromTable}`;
    const toKey = `${toSchema}.${toTable}`;
    if (!known.has(fromKey) || !known.has(toKey)) continue;
    const name = String(r.constraint_name ?? '');
    const fkKey = `${fromKey}:${name}`;
    let entry = fkGrouped.get(fkKey);
    if (!entry) {
      entry = {
        name,
        fromSchema,
        fromTable,
        toSchema,
        toTable,
        fromCols: [],
        toCols: [],
        onDelete: deleteRuleOf(String(r.delete_rule ?? '').replace(/_/g, ' ')),
      };
      fkGrouped.set(fkKey, entry);
    }
    entry.fromCols.push(String(r.from_column ?? ''));
    entry.toCols.push(String(r.to_column ?? ''));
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

  const checksByTable = new Map<string, string[]>();
  for (const r of checksRes.rows) {
    const tKey = `${String(r.schema_name ?? 'dbo')}.${String(r.table_name ?? '')}`;
    if (!known.has(tKey)) continue;
    const clause = String(r.check_clause ?? '');
    if (!clause) continue;
    let list = checksByTable.get(tKey);
    if (!list) checksByTable.set(tKey, (list = []));
    list.push(clause);
  }

  const colsByTable = new Map<string, Record<string, unknown>[]>();
  for (const r of colsRes.rows) {
    const tKey = `${String(r.schema_name ?? 'dbo')}.${String(r.table_name ?? '')}`;
    if (!known.has(tKey)) continue;
    let list = colsByTable.get(tKey);
    if (!list) colsByTable.set(tKey, (list = []));
    list.push(r);
  }

  const tables: TableMeta[] = relations.map((rel) => {
    const tKey = `${rel.schema}.${rel.name}`;
    const pkSet = new Set(pkByTable.get(tKey) ?? []);
    const checks = checksByTable.get(tKey) ?? [];
    const rawCols = colsByTable.get(tKey) ?? [];
    let fillsKey = false;

    const columns: ColumnMeta[] = rawCols.map((c) => {
      const name = String(c.column_name ?? '');
      const dataType = String(c.data_type ?? 'nvarchar');
      const primaryKey = pkSet.has(name);
      const isIdentity = Boolean(c.is_identity);
      const isComputed = Boolean(c.is_computed);
      if (primaryKey && isIdentity) fillsKey = true;

      const scale = c.scale != null ? Number(c.scale) : undefined;
      const isDecimal = /^(?:decimal|numeric|money|smallmoney)$/i.test(dataType);
      const maxLen = c.max_length != null ? Number(c.max_length) : undefined;
      const charMax =
        maxLen !== undefined && maxLen > 0
          ? /^n(?:var)?char$/i.test(dataType)
            ? Math.floor(maxLen / 2)
            : /^(?:var)?char$/i.test(dataType)
              ? maxLen
              : undefined
          : undefined;

      let allowed: string[] | undefined;
      let flag = false;
      for (const clause of checks) {
        if (!allowed) allowed = checkVocabulary(clause, name);
        if (!flag && checkFlag(clause, name)) flag = true;
      }

      const refChoice = chooseColumnReference(refCandidates.get(`${tKey}.${name}`) ?? []);
      const defaultDef = c.default_definition != null ? String(c.default_definition) : undefined;

      return {
        name,
        type: dataType,
        nullable: Boolean(c.is_nullable),
        primaryKey,
        ...(isComputed ? { writable: false } : {}),
        ...(refChoice.kind === 'one' ? { references: refChoice.reference } : {}),
        ...(defaultDef !== undefined ? { default: defaultDef, hasDefault: true } : isIdentity || isComputed ? { hasDefault: true } : {}),
        ...(isIdentity ? { identity: 'by-default' as const } : {}),
        ...(isDecimal && scale !== undefined ? { scale } : {}),
        ...(allowed ? { allowed } : {}),
        ...(flag ? { flag: true as const } : {}),
        ...(charMax !== undefined ? { text: { max: charMax } } : {}),
      };
    });

    const idxMap = indexesByTable.get(tKey);
    const leading = new Set<string>();
    const uniqueSingle = new Set<string>();
    const uniquePairs: Array<[string, string]> = [];
    if (idxMap) {
      for (const idx of idxMap.values()) {
        if (idx.columns[0]) leading.add(idx.columns[0]);
        if (idx.unique && !idx.filtered) {
          if (idx.columns.length === 1) uniqueSingle.add(idx.columns[0]!);
          else if (idx.columns.length === 2) uniquePairs.push([idx.columns[0]!, idx.columns[1]!]);
        }
      }
    }

    return {
      id: tableIdOf(rel.schema, rel.name),
      name: rel.name,
      schema: rel.schema,
      columns,
      ...(rel.approxRows !== undefined && !rel.isView ? { approxRows: rel.approxRows } : {}),
      ...(fillsKey ? { fillsKey: true as const } : {}),
      isView: rel.isView,
      ...(idxMap ? { indexed: [...leading] } : {}),
      ...(uniqueSingle.size ? { unique: [...uniqueSingle] } : {}),
      ...(uniquePairs.length ? { uniquePairs } : {}),
    };
  });

  return {
    label,
    dialect: 'mssql',
    tables,
    foreignKeys,
    readAt: new Date().toISOString(),
  };
}

/** Profile a SQL Server table's columns. */
export async function profileMssqlTable(
  db: MssqlRunner,
  table: TableMeta,
  located: { schema: string; name: string },
  limits: ProfileLimits = {},
): Promise<ProfileResult> {
  const started = performance.now();
  const scanAtMost = limits.scanAtMost ?? 100_000;
  const sampleSize = limits.sampleSize ?? 10_000;
  const rel = qualifiedMssql(located);

  const countRes = await db.query(`SELECT COUNT(*) AS n FROM ${rel}`);
  const totalRows = Number(countRes.rows[0]?.n ?? 0);
  const sampling = totalRows > scanAtMost;
  const sourceRef = sampling ? `(SELECT TOP (${sampleSize}) * FROM ${rel}) AS mistri_sample` : rel;
  const denom = sampling ? Math.min(totalRows, sampleSize) : totalRows;

  const profiles: ColumnProfile[] = [];
  for (const col of table.columns) {
    const q = MSSQL_STYLE.quote(col.name);
    const kind = columnKind(col.type);
    const canRange = kind !== 'other' && !isJsonType(col.type);
    const sql = canRange
      ? `SELECT SUM(CASE WHEN ${q} IS NULL THEN 1 ELSE 0 END) AS nulls, COUNT(DISTINCT ${q}) AS dist, MIN(${q}) AS lo, MAX(${q}) AS hi FROM ${sourceRef}`
      : `SELECT SUM(CASE WHEN ${q} IS NULL THEN 1 ELSE 0 END) AS nulls, COUNT(DISTINCT ${q}) AS dist FROM ${sourceRef}`;
    const agg = await db.query(sql);
    const row = agg.rows[0] ?? {};
    const nulls = Number(row.nulls ?? 0);
    const distinct = Number(row.dist ?? 0);
    profiles.push({
      column: col.name,
      type: col.type,
      nullFrac: denom > 0 ? nulls / denom : 0,
      distinct,
      ...(canRange && row.lo != null ? { min: mssqlValueSafe(row.lo) } : {}),
      ...(canRange && row.hi != null ? { max: mssqlValueSafe(row.hi) } : {}),
    });
  }

  return {
    table: table.id,
    rows: totalRows,
    columns: profiles,
    source: sampling ? 'sample' : 'scan',
    ...(sampling ? { sampled: denom } : {}),
    ms: Math.round(performance.now() - started),
  };
}
