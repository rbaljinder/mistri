/**
 * Lightweight, dependency-free query fragment helpers (`andQuery`, `splitClauseTail`,
 * `quoteQueryValue`) split out of `query.ts` so browser/headless bundles can compose
 * query text without pulling in the full server-side query parser, filter compiler,
 * and schema traversal modules.
 */
import { maskQuoted } from './maskQuoted.js';

/**
 * What makes a clause word a column name instead: an operator right after it.
 * A table with a column called `filter`, `sort` or `limit` is not unusual, and
 * eating the word as a clause turns `limit is empty` into a nonsense query.
 */
export const FOLLOWED_BY_OPERATOR =
  /^\s*(?:=|!=|>=|<=|>|<|\bis\s+not\s+empty\b|\bis\s+empty\b|\bis\b|\bcontains\b|\bstartswith\b|\bendswith\b|\blike\b|\bnot\s+in\b|\bin\b|\bhas\b)/i;

/* The start of a condition about the rows that point at a record (`any opportunity via account_id`), up to where its own `where` would stand. */
const ANY_BEFORE = /(?:^|[\s(])(?:any|no)\s+[A-Za-z_$][\w$.]*(?:\s+via\s+[A-Za-z_$][\w$+]*)?\s*$/i;

/**
 * Whether the text carries an `or` at depth zero — the one case where
 * appending `and …` textually would regroup its meaning, since `or`
 * binds loosest.
 */
function hasTopLevelOr(text: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  const lower = text.toLowerCase();
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && lower.startsWith('or', i) && (i === 0 || /[\s)]/.test(text[i - 1])) && /[\s(]/.test(text[i + 2] ?? ' '))
      return true;
  }
  return false;
}

/**
 * A fragment's conditions, and the clauses that follow them: `a = 1 sort b
 * limit 5` is head `a = 1`, tail `sort b limit 5`. A leading `filter`/`where`
 * is dropped from the head, since the composition supplies its own.
 */
export function splitClauseTail(text: string): { head: string; tail: string } {
  const masked = maskQuoted(text);
  const re = /\b(filter|where|show|select|sort|order\s+by|limit)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    if (FOLLOWED_BY_OPERATOR.test(masked.slice(re.lastIndex))) continue;
    /* `any opportunity where stage = won` is one condition: its `where` opens the child rows' conditions, not a clause. */
    if (/^(filter|where)$/i.test(m[1]) && ANY_BEFORE.test(masked.slice(0, m.index))) continue;
    if (m.index === 0 && /^(filter|where)$/i.test(m[1])) {
      const rest = text.slice(re.lastIndex);
      const inner = splitClauseTail(rest);
      return { head: inner.head, tail: inner.tail };
    }
    return { head: text.slice(0, m.index).trim(), tail: text.slice(m.index).trim() };
  }
  return { head: text.trim(), tail: '' };
}

/**
 * Join query fragments with `and`, parenthesizing any fragment whose
 * top-level `or` would otherwise regroup: `a or b` composed with `c`
 * must mean `(a or b) and c`, never `a or (b and c)`.
 */
export function andQuery(...parts: Array<string | false | null | undefined>): string {
  const heads: string[] = [];
  const tails: string[] = [];
  for (const raw of parts) {
    const p = typeof raw === 'string' ? raw.trim() : '';
    if (!p) continue;
    const { head, tail } = splitClauseTail(p);
    if (head) heads.push(hasTopLevelOr(head) ? `(${head})` : head);
    if (tail) tails.push(tail);
  }
  return [heads.join(' and '), ...tails].filter(Boolean).join(' ');
}

/**
 * Conservative parser-free quoting for client/headless query text: leaves only
 * plain numbers bare and double-quotes everything else so reserved words,
 * clause keywords, or symbols can never be misread as syntax.
 */
export function quoteQueryValue(value: unknown): string {
  const text = String(value);
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
