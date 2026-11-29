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

/** Suggest a `CREATE INDEX CONCURRENTLY` DDL hint for a slow `SELECT` statement, or `undefined` if not applicable. */
export function suggestIndexForSlowSql(sql: string): string | undefined {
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

  const eqCols: string[] = [];
  const orderCols: string[] = [];
  const rangeCols: string[] = [];
  const seen = new Set<string>();

  if (whereIdx >= 0) {
    const endCandidates = [groupIdx, orderIdx, limitIdx].filter((i) => i > whereIdx);
    const whereEnd = endCandidates.length ? Math.min(...endCandidates) : trimmed.length;
    const whereClause = trimmed.slice(whereIdx + 5, whereEnd);
    collectColumns(whereClause, EQ_PRED_RE, eqCols, seen, alias);
    collectColumns(whereClause, RANGE_PRED_RE, rangeCols, seen, alias);
  }

  if (orderIdx >= 0) {
    const orderEnd = limitIdx > orderIdx ? limitIdx : trimmed.length;
    const orderClause = trimmed.slice(orderIdx + 8, orderEnd);
    for (const part of orderClause.split(',')) {
      const cleaned = part.trim().replace(/\s+(?:ASC|DESC)(?:\s+NULLS\s+(?:FIRST|LAST))?$/i, '');
      const segments = cleaned.split('.');
      if (segments.length === 2 && segments[0]!.replace(/"/g, '').trim().toLowerCase() !== alias) continue;
      const identMatch = IDENT.exec(segments.at(-1)!.trim());
      const col = identMatch?.[1] ?? identMatch?.[2];
      if (!col) continue;
      const lower = col.toLowerCase();
      if (IGNORED_WORDS.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      orderCols.push(col);
    }
  }

  const columns = [...eqCols, ...orderCols, ...rangeCols].slice(0, 4);
  if (columns.length === 0) return undefined;
  if (columns.length === 1 && columns[0]!.toLowerCase() === 'id') return undefined;

  const relation = schema ? `${safeIdent(schema)}.${safeIdent(table)}` : safeIdent(table);
  const indexName = `idx_${table}_${columns.join('_')}`
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 63);
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${safeIdent(indexName)} ON ${relation} (${columns.map(safeIdent).join(', ')});`;
}
