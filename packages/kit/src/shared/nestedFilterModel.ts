/**
 * Pure nested boolean filter group model, Mistri query compiler, and broken
 * saved-view column detector/repairer.
 *
 * Kept pure (zero React/DOM dependencies) so it can be unit-tested directly
 * and shared across lazy UI builders, saved-view repair flows, and host tools.
 */

export type FilterCombinator = 'all' | 'any';

export type FilterOperator = 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'between' | 'empty' | 'not_empty' | 'relative_date';

export interface FilterRule {
  readonly kind: 'rule';
  readonly id: string;
  readonly column: string;
  readonly op: FilterOperator;
  readonly value?: string;
  readonly valueTo?: string;
}

export interface FilterGroup {
  readonly kind: 'group';
  readonly id: string;
  readonly combinator: FilterCombinator;
  readonly items: readonly (FilterRule | FilterGroup)[];
}

export interface FilterColumnOption {
  readonly name: string;
  readonly label: string;
  readonly type: 'text' | 'number' | 'date' | 'boolean';
  readonly allowed?: readonly string[];
}

function quoteValue(raw: string, type?: FilterColumnOption['type']): string {
  const trimmed = raw.trim();
  if (type === 'number' && /^-?\d+(?:\.\d+)?$/.test(trimmed)) return trimmed;
  if (type === 'boolean' && (trimmed === 'true' || trimmed === 'false')) return trimmed;
  return `"${trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function resolveRelativeDateRange(preset: string, now = new Date()): { from: string; to?: string } {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (preset === 'today') return { from: iso(end) };
  if (preset === 'last_7_days') {
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 6);
    return { from: iso(start), to: iso(end) };
  }
  if (preset === 'last_30_days') {
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 29);
    return { from: iso(start), to: iso(end) };
  }
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { from: iso(monthStart), to: iso(end) };
}

function compileRule(rule: FilterRule, types: ReadonlyMap<string, FilterColumnOption['type']>, now?: Date): string | null {
  const col = rule.column.trim();
  if (!col) return null;
  const colType = types.get(col);
  const val = (rule.value ?? '').trim();
  switch (rule.op) {
    case 'empty':
      return `${col} is empty`;
    case 'not_empty':
      return `${col} is not empty`;
    case 'eq':
      return val ? `${col} = ${quoteValue(val, colType)}` : null;
    case 'neq':
      return val ? `${col} != ${quoteValue(val, colType)}` : null;
    case 'contains':
      return val ? `${col} contains ${quoteValue(val, 'text')}` : null;
    case 'gt':
      return val ? `${col} > ${quoteValue(val, colType)}` : null;
    case 'gte':
      return val ? `${col} >= ${quoteValue(val, colType)}` : null;
    case 'lt':
      return val ? `${col} < ${quoteValue(val, colType)}` : null;
    case 'lte':
      return val ? `${col} <= ${quoteValue(val, colType)}` : null;
    case 'between': {
      const to = (rule.valueTo ?? '').trim();
      if (val && to) return `(${col} >= ${quoteValue(val, colType)} and ${col} <= ${quoteValue(to, colType)})`;
      if (val) return `${col} >= ${quoteValue(val, colType)}`;
      if (to) return `${col} <= ${quoteValue(to, colType)}`;
      return null;
    }
    case 'relative_date': {
      if (!val) return null;
      const range = resolveRelativeDateRange(val, now);
      return range.to
        ? `(${col} >= ${quoteValue(range.from, 'date')} and ${col} <= ${quoteValue(range.to, 'date')})`
        : `${col} = ${quoteValue(range.from, 'date')}`;
    }
  }
}

/**
 * Compile a nested boolean `FilterGroup` into Mistri's human-readable query grammar.
 */
export function compileNestedFilterToQuery(group: FilterGroup, columns: readonly FilterColumnOption[] = [], now?: Date): string {
  const types = new Map(columns.map((c) => [c.name, c.type]));
  const joiner = group.combinator === 'any' ? ' or ' : ' and ';
  const parts: string[] = [];
  for (const item of group.items) {
    if (item.kind === 'rule') {
      const expr = compileRule(item, types, now);
      if (expr) parts.push(expr);
    } else {
      const nested = compileNestedFilterToQuery(item, columns, now);
      if (nested) parts.push(`(${nested})`);
    }
  }
  return parts.join(joiner);
}

const CLAUSE_COLUMN_RE = /(?:^|[\s(])([A-Za-z_][A-Za-z0-9_.]*)\s*(?:=|!=|>=|<=|>|<|\bcontains\b|\bis\s+(?:not\s+)?empty\b|\bin\b)/gi;
const RESERVED_WORDS = new Set(['and', 'or', 'not', 'where', 'sort', 'show', 'limit', 'asc', 'desc', 'true', 'false', 'null']);

/**
 * Detect column identifiers referenced in a saved-view query that are no longer
 * present in the table's schema (for Saved View Repair UX).
 */
export function findBrokenViewColumns(query: string, validColumns: ReadonlySet<string>): string[] {
  if (!query.trim() || !validColumns.size) return [];
  const broken = new Set<string>();
  const body = query.replace(/\bsort\b[\s\S]*$/i, '').replace(/\bshow\b[\s\S]*$/i, '');
  for (const match of body.matchAll(CLAUSE_COLUMN_RE)) {
    const col = match[1];
    if (!col) continue;
    const base = col.split('.')[0]!;
    if (RESERVED_WORDS.has(base.toLowerCase())) continue;
    if (!validColumns.has(col) && !validColumns.has(base)) broken.add(col);
  }
  return [...broken];
}

/**
 * Strip clauses referencing broken/removed columns from a saved-view query while
 * preserving remaining valid clauses and trailing sort/show directives.
 */
export function stripBrokenViewColumns(query: string, brokenColumns: Iterable<string>): string {
  const broken = brokenColumns instanceof Set ? brokenColumns : new Set(brokenColumns);
  if (!broken.size) return query.trim();
  const sortMatch = /\s+(sort\b[\s\S]*)$/i.exec(query);
  const sortTail = sortMatch ? ` ${sortMatch[1]!.trim()}` : '';
  const wherePart = sortMatch ? query.slice(0, sortMatch.index) : query;
  const segments = wherePart.split(/\s+\b(?:and|or)\b\s+/i);
  const kept = segments.filter((seg) => {
    const m = /^\(*\s*([A-Za-z_][A-Za-z0-9_.]*)\b/.exec(seg.trim());
    return !m || !broken.has(m[1]!);
  });
  return `${kept
    .join(' and ')
    .replace(/\(\s*\)/g, '')
    .trim()}${sortTail}`.trim();
}
