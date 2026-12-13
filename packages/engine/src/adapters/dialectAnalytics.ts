/**
 * Shared dialect-agnostic execution helpers for `aggregate()`, `cte()`, and
 * `scopeReads()` across MySQL, DuckDB, SQL Server, and ClickHouse adapters.
 */
import type { DatabaseSchema } from '../shared/schema.js';
import type { RowScope } from '../shared/rowScope.js';
import { compileAggregate, type AggregateRequest, type AggregateResult } from '../shared/aggregate.js';
import { compileCte, type CteRequest, type CteResult } from '../shared/cte.js';
import type { QueryResult, ScopedReads, SqlFragment, SqlStyle } from './adapter.js';
import { createScopedReads } from './scoped/scopedReads.js';

type DialectQueryExecutor = (
  sql: string,
  params: unknown[],
) => Promise<{ columns: readonly string[]; rows: readonly Record<string, unknown>[] }>;

export async function runDialectAggregate(
  schema: DatabaseSchema,
  request: AggregateRequest,
  style: SqlStyle,
  execute: DialectQueryExecutor,
  normalizeRow: (row: Record<string, unknown>) => Record<string, unknown> = (row) => row,
): Promise<AggregateResult> {
  const compiled = compileAggregate(schema, request, style);
  const res = await execute(compiled.text, compiled.params);
  return { rows: res.rows.map(normalizeRow) };
}

export async function runDialectCte(
  schema: DatabaseSchema,
  request: CteRequest,
  style: SqlStyle,
  execute: DialectQueryExecutor,
  normalizeRow: (row: Record<string, unknown>) => Record<string, unknown> = (row) => row,
): Promise<CteResult> {
  const compiled = compileCte(schema, request, style);
  const res = await execute(compiled.text, compiled.params);
  return { columns: compiled.columns, rows: res.rows.map(normalizeRow) };
}

export function createDialectScopedReads(
  schema: DatabaseSchema,
  scope: RowScope,
  style: SqlStyle,
  execute: DialectQueryExecutor,
  normalizeRow: (row: Record<string, unknown>) => Record<string, unknown> = (row) => row,
): ScopedReads {
  return createScopedReads(schema, scope, style, async (statement: SqlFragment): Promise<QueryResult> => {
    const started = performance.now();
    const res = await execute(statement.text, statement.params);
    return {
      columns: [...res.columns],
      rows: res.rows.map(normalizeRow),
      ms: Math.round(performance.now() - started),
      sql: { text: statement.text, params: statement.params },
    };
  });
}
