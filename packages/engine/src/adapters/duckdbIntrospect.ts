/**
 * DuckDB and Parquet catalog introspection, virtual foreign-key inference,
 * and `SUMMARIZE`-backed column profiling.
 */
import { DUCKDB_STYLE, type ColumnProfile, type ProfileResult } from './adapter.js';
import { isRuntimeTable } from '../shared/runtimeTables.js';
import {
  chooseColumnReference,
  type ColumnMeta,
  type ColumnReferenceCandidate,
  type DatabaseSchema,
  type ForeignKey,
  type TableMeta,
} from '../shared/schema.js';
import { duckdbValueSafe, qualifiedDuckdb } from './duckdbValues.js';

export interface DuckdbQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly arrays: readonly unknown[][];
}

export interface DuckdbRunner {
  query(sql: string, params?: readonly unknown[]): Promise<DuckdbQueryResult>;
}

const INTERNAL_SCHEMAS = new Set(['information_schema', 'pg_catalog', 'system', 'temp']);

function parseForeignKeyText(constraintText: string): { fromCols: string[]; toTable: string; toCols: string[] } | undefined {
  const match = /FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([^(]+?)\s*\(([^)]+)\)/i.exec(constraintText);
  if (!match) return undefined;
  const unquote = (raw: string) =>
    raw
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .replace(/""/g, '"');
  const fromCols = match[1]!.split(',').map(unquote).filter(Boolean);
  const toTable = unquote(match[2]!.trim());
  const toCols = match[3]!.split(',').map(unquote).filter(Boolean);
  if (!fromCols.length || fromCols.length !== toCols.length || !toTable) return undefined;
  return { fromCols, toTable, toCols };
}

function toStringArray(value: unknown): string[] {
  const safe = duckdbValueSafe(value);
  if (Array.isArray(safe)) return safe.map((item) => String(item));
  return [];
}

/** Introspect a `.duckdb` database using DuckDB's built-in catalog table functions. */
export async function introspectDuckdbCatalog(
  db: DuckdbRunner,
  label: string,
  requestedSchemas: readonly string[] = [],
): Promise<DatabaseSchema> {
  const [tablesRes, viewsRes, colsRes, constraintsRes] = await Promise.all([
    db.query(
      `SELECT schema_name, table_name, estimated_size, comment
         FROM duckdb_tables()
        WHERE NOT internal
        ORDER BY schema_name, table_name`,
    ),
    db.query(
      `SELECT schema_name, view_name AS table_name, comment
         FROM duckdb_views()
        WHERE NOT internal
        ORDER BY schema_name, view_name`,
    ),
    db.query(
      `SELECT schema_name, table_name, column_name, data_type, is_nullable, column_default, column_index, comment
         FROM duckdb_columns()
        WHERE NOT internal
        ORDER BY schema_name, table_name, column_index`,
    ),
    db
      .query(
        `SELECT schema_name, table_name, constraint_type, constraint_text, constraint_column_names
           FROM duckdb_constraints()`,
      )
      .catch(() => ({ columns: [], rows: [], arrays: [] })),
  ]);

  const wanted = requestedSchemas.length ? new Set(requestedSchemas) : undefined;
  const keepSchema = (schema: string) => !INTERNAL_SCHEMAS.has(schema.toLowerCase()) && (!wanted || wanted.has(schema));

  interface RawRel {
    schema: string;
    name: string;
    isView: boolean;
    approxRows?: number;
    comment?: string;
  }

  const relations: RawRel[] = [];
  for (const r of tablesRes.rows) {
    const schema = String(r.schema_name ?? 'main');
    const name = String(r.table_name ?? '');
    if (!name || !keepSchema(schema) || isRuntimeTable(name)) continue;
    const est = r.estimated_size != null ? Number(duckdbValueSafe(r.estimated_size)) : undefined;
    relations.push({
      schema,
      name,
      isView: false,
      ...(est !== undefined && Number.isFinite(est) ? { approxRows: est } : {}),
      ...(r.comment ? { comment: String(r.comment) } : {}),
    });
  }
  for (const r of viewsRes.rows) {
    const schema = String(r.schema_name ?? 'main');
    const name = String(r.table_name ?? '');
    if (!name || !keepSchema(schema) || isRuntimeTable(name)) continue;
    relations.push({
      schema,
      name,
      isView: true,
      ...(r.comment ? { comment: String(r.comment) } : {}),
    });
  }

  const distinctSchemas = new Set(relations.map((r) => r.schema));
  const singleSchema = distinctSchemas.size <= 1;
  const idOf = (schema: string, name: string) => (singleSchema ? name : `${schema}.${name}`);
  const relBySchemaAndName = new Map(relations.map((r) => [`${r.schema}.${r.name}`, r]));

  const pkByTable = new Map<string, Set<string>>();
  const uniqueByTable = new Map<string, Set<string>>();
  const foreignKeys: ForeignKey[] = [];
  const refCandidates = new Map<string, ColumnReferenceCandidate[]>();

  let fkCounter = 0;
  for (const c of constraintsRes.rows) {
    const schema = String(c.schema_name ?? 'main');
    const table = String(c.table_name ?? '');
    const tKey = `${schema}.${table}`;
    if (!relBySchemaAndName.has(tKey)) continue;
    const type = String(c.constraint_type ?? '').toUpperCase();
    const cols = toStringArray(c.constraint_column_names);

    if (type === 'PRIMARY KEY') {
      let set = pkByTable.get(tKey);
      if (!set) pkByTable.set(tKey, (set = new Set()));
      for (const col of cols) set.add(col);
    } else if (type === 'UNIQUE' && cols.length === 1) {
      let set = uniqueByTable.get(tKey);
      if (!set) uniqueByTable.set(tKey, (set = new Set()));
      set.add(cols[0]!);
    } else if (type === 'FOREIGN KEY') {
      const parsed = parseForeignKeyText(String(c.constraint_text ?? ''));
      if (!parsed) continue;
      const targetKey = parsed.toTable.includes('.') ? parsed.toTable : `${schema}.${parsed.toTable}`;
      const targetRel = relBySchemaAndName.get(targetKey);
      if (!targetRel) continue;
      const fromId = idOf(schema, table);
      const toId = idOf(targetRel.schema, targetRel.name);
      fkCounter += 1;
      foreignKeys.push({
        name: `fk_${table}_${fkCounter}`,
        from: { table: fromId, columns: parsed.fromCols },
        to: { table: toId, columns: parsed.toCols },
      });
      const composite = parsed.fromCols.length > 1;
      for (let i = 0; i < parsed.fromCols.length; i += 1) {
        const colKey = `${tKey}.${parsed.fromCols[i]}`;
        let list = refCandidates.get(colKey);
        if (!list) refCandidates.set(colKey, (list = []));
        list.push({ reference: { table: toId, column: parsed.toCols[i]! }, composite });
      }
    }
  }

  const colsByTable = new Map<string, Record<string, unknown>[]>();
  for (const col of colsRes.rows) {
    const schema = String(col.schema_name ?? 'main');
    const table = String(col.table_name ?? '');
    const tKey = `${schema}.${table}`;
    if (!relBySchemaAndName.has(tKey)) continue;
    let list = colsByTable.get(tKey);
    if (!list) colsByTable.set(tKey, (list = []));
    list.push(col);
  }

  const tables: TableMeta[] = relations.map((rel) => {
    const tKey = `${rel.schema}.${rel.name}`;
    const pkSet = pkByTable.get(tKey) ?? new Set<string>();
    const rawCols = colsByTable.get(tKey) ?? [];
    const columns: ColumnMeta[] = rawCols.map((c) => {
      const name = String(c.column_name ?? '');
      const refChoice = chooseColumnReference(refCandidates.get(`${tKey}.${name}`) ?? []);
      return {
        name,
        type: String(c.data_type ?? 'VARCHAR'),
        nullable: Boolean(c.is_nullable ?? true),
        primaryKey: pkSet.has(name),
        ...(refChoice.kind === 'one' ? { references: refChoice.reference } : {}),
        ...(c.column_default !== null && c.column_default !== undefined ? { default: String(c.column_default), hasDefault: true } : {}),
        ...(c.comment ? { comment: String(c.comment) } : {}),
      };
    });
    const unique = [...(uniqueByTable.get(tKey) ?? [])];
    const leading = [...new Set([...pkSet, ...unique])];
    return {
      id: idOf(rel.schema, rel.name),
      name: rel.name,
      schema: rel.schema,
      columns,
      ...(rel.approxRows !== undefined ? { approxRows: rel.approxRows } : {}),
      ...(rel.comment ? { comment: rel.comment } : {}),
      isView: rel.isView,
      ...(leading.length ? { indexed: leading } : {}),
      ...(unique.length ? { unique } : {}),
    };
  });

  return {
    label,
    dialect: 'duckdb',
    tables,
    foreignKeys,
    readAt: new Date().toISOString(),
  };
}

/**
 * Introspect virtual Parquet views mounted in an in-memory DuckDB instance via
 * `DESCRIBE` and infer `<parent>_id` virtual foreign keys by referential check.
 */
export async function introspectParquetViews(db: DuckdbRunner, label: string, viewNames: readonly string[]): Promise<DatabaseSchema> {
  const tables: TableMeta[] = [];
  for (const name of viewNames) {
    const q = DUCKDB_STYLE.quote(name);
    const [desc, cnt] = await Promise.all([db.query(`DESCRIBE ${q}`), db.query(`SELECT COUNT(*) AS n FROM ${q}`)]);
    const columns: ColumnMeta[] = desc.rows.map((r) => ({
      name: String(r.column_name ?? ''),
      type: String(r.column_type ?? 'VARCHAR'),
      nullable: String(r.null ?? 'YES').toUpperCase() !== 'NO',
      primaryKey: String(r.column_name ?? '').toLowerCase() === 'id',
    }));
    const approxRows = Number(duckdbValueSafe(cnt.rows[0]?.n) ?? 0);
    tables.push({
      id: name,
      name,
      schema: '',
      columns,
      approxRows,
      isView: true,
    });
  }

  // Infer `<parent>_id` virtual foreign keys where another view has an `id` column and values overlap.
  const foreignKeys: ForeignKey[] = [];
  const tableByNormalized = new Map<string, TableMeta>();
  for (const t of tables) {
    if (!t.columns.some((c) => c.name.toLowerCase() === 'id')) continue;
    const lower = t.name.toLowerCase();
    tableByNormalized.set(lower, t);
    if (lower.endsWith('ies')) tableByNormalized.set(`${lower.slice(0, -3)}y`, t);
    else if (lower.endsWith('s') && lower.length > 1) tableByNormalized.set(lower.slice(0, -1), t);
  }

  for (const table of tables) {
    for (const col of table.columns) {
      const match = /^(.+)_id$/i.exec(col.name);
      if (!match) continue;
      const target = tableByNormalized.get(match[1]!.toLowerCase());
      if (!target || target.id === table.id) continue;
      const targetPk = target.columns.find((c) => c.name.toLowerCase() === 'id');
      if (!targetPk) continue;
      try {
        const check = await db.query(
          `SELECT COUNT(*) AS hits FROM (SELECT DISTINCT ${DUCKDB_STYLE.quote(col.name)} AS v FROM ${DUCKDB_STYLE.quote(table.name)} WHERE ${DUCKDB_STYLE.quote(col.name)} IS NOT NULL LIMIT 20) s JOIN ${DUCKDB_STYLE.quote(target.name)} t ON CAST(t.${DUCKDB_STYLE.quote(targetPk.name)} AS VARCHAR) = CAST(s.v AS VARCHAR)`,
        );
        const hits = Number(duckdbValueSafe(check.rows[0]?.hits) ?? 0);
        if (hits > 0) {
          col.references = { table: target.id, column: targetPk.name };
          foreignKeys.push({
            name: `inferred_${table.name}_${col.name}`,
            from: { table: table.id, columns: [col.name] },
            to: { table: target.id, columns: [targetPk.name] },
            declared: true,
          });
        }
      } catch {
        /* Skip if types cannot be compared cleanly. */
      }
    }
  }

  return {
    label,
    dialect: 'duckdb',
    tables,
    foreignKeys,
    readAt: new Date().toISOString(),
  };
}

/** Profile a DuckDB table/view using DuckDB's built-in vectorized `SUMMARIZE` command. */
export async function profileDuckdbTable(db: DuckdbRunner, table: TableMeta): Promise<ProfileResult> {
  const started = performance.now();
  const rel = qualifiedDuckdb({ schema: table.schema, name: table.name });
  const res = await db.query(`SUMMARIZE ${rel}`);

  let totalRows: number | undefined;
  const columns: ColumnProfile[] = res.rows.map((r) => {
    const countVal = Number(duckdbValueSafe(r.count) ?? 0);
    if (totalRows === undefined && Number.isFinite(countVal)) totalRows = countVal;
    const rawPct = String(duckdbValueSafe(r.null_percentage) ?? '0')
      .replace(/%$/, '')
      .trim();
    const pct = Number(rawPct);
    const nullFrac = Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : undefined;
    const distinctRaw = duckdbValueSafe(r.approx_unique);
    const distinct = distinctRaw !== null && distinctRaw !== undefined ? Number(distinctRaw) : undefined;
    const min = duckdbValueSafe(r.min);
    const max = duckdbValueSafe(r.max);
    return {
      column: String(r.column_name ?? ''),
      type: String(r.column_type ?? ''),
      ...(nullFrac !== undefined ? { nullFrac } : {}),
      ...(distinct !== undefined && Number.isFinite(distinct) ? { distinct } : {}),
      ...(min !== null && min !== undefined ? { min } : {}),
      ...(max !== null && max !== undefined ? { max } : {}),
    };
  });

  return {
    table: table.id,
    ...(totalRows !== undefined ? { rows: totalRows } : {}),
    columns,
    source: 'scan',
    ms: Math.round(performance.now() - started),
  };
}
