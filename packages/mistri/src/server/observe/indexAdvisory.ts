/**
 * Lightweight missing-index advisory generator for slow SELECT queries observed
 * in `observe/store.ts`.
 *
 * Extracts the primary `FROM` relation, equality/range/IN `WHERE` columns, and
 * `ORDER BY` columns to recommend a composite B-tree index ordered by
 * Equality → Order → Range. Pure string analysis; never executes SQL or touches
 * parameter values.
 */
const IDENT = /(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/;
const FROM_RE =
  /\bFROM\s+(?:(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/i;
const RESERVED_ALIAS = new Set([
  'where',
  'join',
  'left',
  'right',
  'inner',
  'outer',
  'cross',
  'order',
  'group',
  'limit',
  'offset',
  'on',
  'having',
  'union',
  'set',
]);
const EQ_PRED_RE =
  /(?:(?:"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"([A-Za-z_][A-Za-z0-9_]*)"|\b([A-Za-z_][A-Za-z0-9_]*))\s*(?:=|IN\s*\(|IS\s+(?:NOT\s+)?NULL\b)/gi;
const RANGE_PRED_RE =
  /(?:(?:"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"([A-Za-z_][A-Za-z0-9_]*)"|\b([A-Za-z_][A-Za-z0-9_]*))\s*(?:>=|<=|<>|!=|>|<|\bBETWEEN\b|\bLIKE\b|\bILIKE\b)/gi;
const IGNORED_WORDS = new Set([
  'and',
  'or',
  'not',
  'true',
  'false',
  'null',
  'case',
  'when',
  'then',
  'else',
  'end',
  'exists',
  'any',
  'all',
  'select',
]);

function safeIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function collectColumns(clause: string, regex: RegExp, target: string[], seen: Set<string>, tableAlias?: string): void {
  regex.lastIndex = 0;
  for (let match = regex.exec(clause); match; match = regex.exec(clause)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (IGNORED_WORDS.has(lower) || seen.has(lower)) continue;
    // Skip references to other joined aliases when the primary table has an explicit alias.
    const prefix = match[0].split('.')[0]?.replace(/"/g, '').trim().toLowerCase();
    if (match[0].includes('.') && tableAlias && prefix && prefix !== tableAlias) continue;
    seen.add(lower);
    target.push(raw);
  }
}

export type AdvisoryDialect = 'postgres' | 'sqlite' | 'mysql' | 'mssql';

interface SlowSqlIndexAdvisory {
  readonly dialect: AdvisoryDialect;
  readonly table: string;
  readonly schema?: string;
  readonly indexName: string;
  readonly columns: readonly string[];
  readonly method: 'btree' | 'gin';
  readonly partialWhere?: string;
  readonly ddl: string;
}

const JSONB_PRED_RE =
  /(?:(?:"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"([A-Za-z_][A-Za-z0-9_]*)"|\b([A-Za-z_][A-Za-z0-9_]*))\s*(?:@>|\?\||\?&|\?\s*['$])/gi;
const SOFT_DELETE_NULL_RE =
  /(?:(?:"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"(deleted_at|archived_at)"|\b(deleted_at|archived_at))\s+IS\s+NULL\b/i;

/** Analyze a slow `SELECT` query and return a structured dialect-aware index advisory, or `undefined` when not applicable. */
export function analyzeSlowSqlForIndex(
  sql: string,
  options: Readonly<{ dialect?: AdvisoryDialect; includeSortDirection?: boolean }> = {},
): SlowSqlIndexAdvisory | undefined {
  const dialect: AdvisoryDialect = options.dialect ?? 'postgres';
  const trimmed = sql.trim();
  if (!/^SELECT\b/i.test(trimmed)) return undefined;
  const fromMatch = FROM_RE.exec(trimmed);
  if (!fromMatch) return undefined;
  const schema = fromMatch[1] ?? fromMatch[2];
  const table = fromMatch[3] ?? fromMatch[4];
  if (!table || table.startsWith('__mistri_') || schema === 'pg_catalog' || schema === 'information_schema') return undefined;
  const rawAlias = fromMatch[5]?.toLowerCase();
  const alias = rawAlias && !RESERVED_ALIAS.has(rawAlias) ? rawAlias : table.toLowerCase();

  const whereIdx = trimmed.search(/\bWHERE\b/i);
  const groupIdx = trimmed.search(/\bGROUP\s+BY\b/i);
  const orderIdx = trimmed.search(/\bORDER\s+BY\b/i);
  const limitIdx = trimmed.search(/\bLIMIT\b/i);

  const relation = schema ? `${safeIdent(schema)}.${safeIdent(table)}` : safeIdent(table);

  let whereClause = '';
  let partialWhere: string | undefined;
  let softDeleteCol: string | undefined;
  if (whereIdx >= 0) {
    const endCandidates = [groupIdx, orderIdx, limitIdx].filter((i) => i > whereIdx);
    const whereEnd = endCandidates.length ? Math.min(...endCandidates) : trimmed.length;
    whereClause = trimmed.slice(whereIdx + 5, whereEnd);

    // Detect PostgreSQL JSONB containment/key-exists predicates -> GIN index
    if (dialect === 'postgres') {
      JSONB_PRED_RE.lastIndex = 0;
      const ginMatch = JSONB_PRED_RE.exec(whereClause);
      const ginCol = ginMatch?.[1] ?? ginMatch?.[2];
      if (ginCol && !IGNORED_WORDS.has(ginCol.toLowerCase())) {
        const indexName = `idx_${table}_${ginCol}_gin`
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, '_')
          .slice(0, 63);
        const ddl = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${safeIdent(indexName)} ON ${relation} USING GIN (${safeIdent(ginCol)});`;
        return Object.freeze({
          dialect,
          table,
          ...(schema ? { schema } : {}),
          indexName,
          columns: Object.freeze([ginCol]),
          method: 'gin' as const,
          ddl,
        });
      }
    }

    const softMatch = SOFT_DELETE_NULL_RE.exec(whereClause);
    softDeleteCol = softMatch?.[1] ?? softMatch?.[2];
    if (softDeleteCol && (dialect === 'postgres' || dialect === 'sqlite')) {
      partialWhere = `${safeIdent(softDeleteCol)} IS NULL`;
    }
  }

  const eqCols: string[] = [];
  const groupCols: string[] = [];
  const orderSpecs: Array<{ col: string; expr: string }> = [];
  const rangeCols: string[] = [];
  const seen = new Set<string>();
  if (softDeleteCol && partialWhere) {
    // Represented via partial WHERE predicate rather than consuming an index column slot
    seen.add(softDeleteCol.toLowerCase());
  }

  if (whereClause) {
    collectColumns(whereClause, EQ_PRED_RE, eqCols, seen, alias);
    collectColumns(whereClause, RANGE_PRED_RE, rangeCols, seen, alias);
  }

  if (groupIdx >= 0) {
    const groupEndCandidates = [orderIdx, limitIdx].filter((i) => i > groupIdx);
    const groupEnd = groupEndCandidates.length ? Math.min(...groupEndCandidates) : trimmed.length;
    const groupClause = trimmed.slice(groupIdx + 8, groupEnd).replace(/\bHAVING\b[\s\S]*$/i, '');
    for (const part of groupClause.split(',')) {
      const segments = part.trim().split('.');
      if (segments.length === 2 && segments[0]!.replace(/"/g, '').trim().toLowerCase() !== alias) continue;
      const identMatch = IDENT.exec(segments.at(-1)!.trim());
      const col = identMatch?.[1] ?? identMatch?.[2];
      if (!col) continue;
      const lower = col.toLowerCase();
      if (IGNORED_WORDS.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      groupCols.push(col);
    }
  }

  if (orderIdx >= 0) {
    const includeSortDirection = options?.includeSortDirection ?? options?.dialect !== undefined;
    const orderEnd = limitIdx > orderIdx ? limitIdx : trimmed.length;
    const orderClause = trimmed.slice(orderIdx + 8, orderEnd);
    for (const part of orderClause.split(',')) {
      const isDesc = includeSortDirection && /\bDESC\b/i.test(part);
      const cleaned = part.trim().replace(/\s+(?:ASC|DESC)(?:\s+NULLS\s+(?:FIRST|LAST))?$/i, '');
      const segments = cleaned.split('.');
      if (segments.length === 2 && segments[0]!.replace(/"/g, '').trim().toLowerCase() !== alias) continue;
      const identMatch = IDENT.exec(segments.at(-1)!.trim());
      const col = identMatch?.[1] ?? identMatch?.[2];
      if (!col) continue;
      const lower = col.toLowerCase();
      if (IGNORED_WORDS.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      orderSpecs.push({ col, expr: isDesc ? `${safeIdent(col)} DESC` : safeIdent(col) });
    }
  }

  const orderedEntries: Array<{ col: string; expr: string }> = [
    ...eqCols.map((col) => ({ col, expr: safeIdent(col) })),
    ...groupCols.map((col) => ({ col, expr: safeIdent(col) })),
    ...orderSpecs,
    ...rangeCols.map((col) => ({ col, expr: safeIdent(col) })),
  ].slice(0, 4);

  if (orderedEntries.length === 0) return undefined;
  if (orderedEntries.length === 1 && orderedEntries[0]!.col.toLowerCase() === 'id' && !partialWhere) return undefined;

  const columns = orderedEntries.map((e) => e.col);
  const indexName = `idx_${table}_${columns.join('_')}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 63);
  const colList = orderedEntries.map((e) => e.expr).join(', ');
  const whereSuffix = partialWhere ? ` WHERE ${partialWhere}` : '';
  const ddl =
    dialect === 'postgres'
      ? `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${safeIdent(indexName)} ON ${relation} (${colList})${whereSuffix};`
      : dialect === 'sqlite'
        ? `CREATE INDEX IF NOT EXISTS ${safeIdent(indexName)} ON ${relation} (${colList})${whereSuffix};`
        : `CREATE INDEX ${safeIdent(indexName)} ON ${relation} (${colList});`;

  return Object.freeze({
    dialect,
    table,
    ...(schema ? { schema } : {}),
    indexName,
    columns: Object.freeze(columns),
    method: 'btree' as const,
    ...(partialWhere ? { partialWhere } : {}),
    ddl,
  });
}

/** Suggest a dialect-aware `CREATE INDEX` DDL hint for a slow `SELECT` statement, or `undefined` if not applicable. */
export function suggestIndexForSlowSql(
  sql: string,
  options?: Readonly<{ dialect?: AdvisoryDialect; includeSortDirection?: boolean }>,
): string | undefined {
  return analyzeSlowSqlForIndex(sql, options)?.ddl;
}
