/**
 * Index-plan regression assertions for SQLite queries (`@mistriwork/mistri/testing`).
 *
 * Runs `EXPLAIN QUERY PLAN` (with optional `ANALYZE` / `sqlite_stat1` verification)
 * to assert that a critical query uses an expected index rather than degrading into a full table scan.
 */
import type { DatabaseSync } from 'node:sqlite';

export interface QueryPlanRow {
  readonly id: number;
  readonly parent: number;
  readonly notused: number;
  readonly detail: string;
}

export interface AssertQueryUsesIndexOptions {
  /** Positional or named parameters bound to the query when running `EXPLAIN QUERY PLAN`. */
  readonly params?: readonly unknown[];
  /** Run `ANALYZE` before planning so `sqlite_stat1` statistics are populated (default `false`). */
  readonly analyze?: boolean;
  /** Require `sqlite_stat1` to contain an entry for `expectedIndex` (default `false`). */
  readonly requireStats?: boolean;
  /** Fail if any step of the plan performs a full table `SCAN` (default `true`). */
  readonly forbidTableScan?: boolean;
}

export interface IndexCheckResult {
  readonly expectedIndex: string;
  readonly plan: readonly QueryPlanRow[];
  readonly details: readonly string[];
  readonly covering: boolean;
  readonly hasStat1: boolean;
}

function queryStat1(db: DatabaseSync, expectedIndex: string): boolean {
  try {
    const tableExists = db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'`).get() as
      | { ok?: number }
      | undefined;
    if (!tableExists) return false;
    const hit = db.prepare(`SELECT 1 AS ok FROM sqlite_stat1 WHERE idx = ?`).get(expectedIndex) as { ok?: number } | undefined;
    return Boolean(hit);
  } catch {
    return false;
  }
}

/**
 * Assert that a SQLite query's `EXPLAIN QUERY PLAN` uses `expectedIndex` (and does not fall back to a full table scan).
 * Throws an `Error` containing the full query plan when the expectation is violated.
 */
export function assertQueryUsesIndex(
  db: DatabaseSync,
  sql: string,
  expectedIndex: string,
  options: AssertQueryUsesIndexOptions = {},
): IndexCheckResult {
  if (!expectedIndex?.trim()) throw new Error('assertQueryUsesIndex: expectedIndex is required.');
  if (options.analyze) {
    db.exec('ANALYZE');
  }
  const stmt = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const rows = (options.params ? stmt.all(...(options.params as never[])) : stmt.all()) as unknown as QueryPlanRow[];
  const details = rows.map((r) => String(r.detail ?? ''));

  const indexPattern = new RegExp(`USING (?:COVERING )?INDEX ${expectedIndex.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  const matchedLine = details.find((d) => indexPattern.test(d));
  const covering = Boolean(matchedLine && /USING COVERING INDEX/i.test(matchedLine));
  const hasStat1 = queryStat1(db, expectedIndex);

  if (!matchedLine) {
    throw new Error(
      `Expected query to use index "${expectedIndex}", but EXPLAIN QUERY PLAN produced:\n  ${details.join('\n  ') || '(empty plan)'}\nSQL: ${sql}`,
    );
  }

  if (options.forbidTableScan !== false) {
    const scanLine = details.find((d) => /\bSCAN\b/i.test(d) && !indexPattern.test(d));
    if (scanLine) {
      throw new Error(
        `Query used index "${expectedIndex}" but also performed a table SCAN (${scanLine}):\n  ${details.join('\n  ')}\nSQL: ${sql}`,
      );
    }
  }

  if (options.requireStats && !hasStat1) {
    throw new Error(
      `Expected sqlite_stat1 statistics for index "${expectedIndex}", but none were found. Run ANALYZE or pass { analyze: true }.`,
    );
  }

  return {
    expectedIndex,
    plan: rows,
    details,
    covering,
    hasStat1,
  };
}
