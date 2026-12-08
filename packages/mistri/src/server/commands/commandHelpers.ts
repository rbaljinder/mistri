/**
 * Ergonomic server helpers for command handlers and batch operations (`@mistriwork/mistri/commands`):
 * - `readAll`: drains keyset-paginated queries without silently truncating at a default page size.
 * - `chunked`: splits arrays into bounded batches (default 200) for SQLite/PostgreSQL `IN (...)` limits.
 */
import type { Boundary, Page } from './commandDbTypes.js';

export interface ReadAllOptions {
  /** Maximum pages to fetch before throwing a guard error (default 1_000). */
  readonly maxPages?: number;
  /** Maximum total rows to collect before throwing a guard error (default 100_000). */
  readonly maxRows?: number;
}

/**
 * Drain a keyset-paginated read into a single array without silently truncating at a page limit.
 * Accepts either a `(after) => table.where(...).page({ after, size })` callback or any query with `.page()`.
 */
export async function readAll<Row>(
  source:
    | ((after: Boundary | undefined) => Promise<Page<Row>>)
    | { page(options: { readonly after?: Boundary | undefined; readonly size: number }): Promise<Page<Row>> },
  options: ReadAllOptions & { readonly pageSize?: number } = {},
): Promise<Row[]> {
  const maxPages = options.maxPages ?? 1_000;
  const maxRows = options.maxRows ?? 100_000;
  const pageSize = options.pageSize ?? 500;
  const fetchPage = typeof source === 'function' ? source : (after: Boundary | undefined) => source.page({ after, size: pageSize });

  const out: Row[] = [];
  let cursor: Boundary | undefined = undefined;
  let pages = 0;

  for (;;) {
    if (pages >= maxPages) {
      throw new Error(`readAll exceeded maxPages (${maxPages}); narrow the query or raise maxPages.`);
    }
    const page = await fetchPage(cursor);
    pages++;
    for (const row of page.rows) {
      out.push(row);
      if (out.length > maxRows) {
        throw new Error(`readAll exceeded maxRows (${maxRows}); narrow the query or raise maxRows.`);
      }
    }
    if (!page.next) break;
    cursor = page.next;
  }
  return out;
}

/** Split an array into deterministic slices of at most `size` items (default 200) to avoid SQL parameter limits. */
export function chunked<T>(items: readonly T[], size = 200): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`chunked() requires a positive integer size, received ${String(size)}.`);
  if (!items.length) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
