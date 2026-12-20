/**
 * SQL migration safety linter (`mistri check --migrations` & `mistri migrate diff`, Epic 5.1).
 *
 * Flags destructive locks and unsafe schema transitions before deployment:
 * - `not-null-without-default`: `ALTER TABLE ... ADD COLUMN ... NOT NULL` without a `DEFAULT`.
 * - `non-concurrent-index`: PostgreSQL `CREATE [UNIQUE] INDEX` without `CONCURRENTLY`.
 * - `unsafe-drop`: `DROP TABLE`, `DROP COLUMN`, or `TRUNCATE`.
 * - `volatile-lock-alter`: `ALTER TABLE ... ALTER COLUMN ... TYPE` (full table rewrite lock).
 * - `concurrent-in-transaction`: `CREATE INDEX CONCURRENTLY` inside `BEGIN` / `COMMIT`.
 *
 * Operators can explicitly acknowledge a reviewed hazard with
 * `-- mistri-lint-ignore: <rule-id>` directly above or on the statement line.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type MigrationLintSeverity = 'error' | 'warning';

type MigrationLintRuleId =
  | 'not-null-without-default'
  | 'non-concurrent-index'
  | 'unsafe-drop'
  | 'volatile-lock-alter'
  | 'concurrent-in-transaction';

export interface MigrationLintFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: MigrationLintRuleId;
  readonly severity: MigrationLintSeverity;
  readonly message: string;
  readonly snippet: string;
}

interface MigrationLintReport {
  readonly ok: boolean;
  readonly filesChecked: number;
  readonly errors: number;
  readonly warnings: number;
  readonly findings: readonly MigrationLintFinding[];
}

function stripSqlStrings(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

function collectIgnoredRules(lines: readonly string[], lineIndex: number): Set<string> {
  const ignored = new Set<string>();
  for (let i = Math.max(0, lineIndex - 2); i <= lineIndex; i += 1) {
    const match = /--\s*mistri-lint-ignore:\s*([a-z0-9_,\s-]+)/i.exec(lines[i] ?? '');
    if (match) {
      for (const token of match[1]!.split(/[,\s]+/)) {
        const clean = token.trim().toLowerCase();
        if (clean) ignored.add(clean);
      }
    }
  }
  return ignored;
}

/** Lint a single SQL migration script for destructive locks and unsafe operations. */
export function lintMigrationSql(
  sql: string,
  options?: { readonly file?: string; readonly dialect?: 'postgres' | 'sqlite' | 'mysql' | 'mssql' },
): readonly MigrationLintFinding[] {
  const file = options?.file ?? '<inline.sql>';
  const dialect = options?.dialect ?? 'postgres';
  const lines = sql.split(/\r?\n/);
  const findings: MigrationLintFinding[] = [];
  let inTransaction = false;

  const push = (lineIdx: number, rule: MigrationLintRuleId, severity: MigrationLintSeverity, message: string, snippet: string) => {
    const ignored = collectIgnoredRules(lines, lineIdx);
    if (ignored.has(rule) || ignored.has('all')) return;
    findings.push(
      Object.freeze({
        file,
        line: lineIdx + 1,
        rule,
        severity,
        message,
        snippet: snippet.trim().slice(0, 140),
      }),
    );
  };

  // Accumulate statements while tracking the line each statement starts on.
  let stmt = '';
  let stmtStartLine = 0;

  const flushStatement = () => {
    const raw = stmt.trim();
    stmt = '';
    if (!raw) return;
    const clean = stripSqlStrings(raw).replace(/\s+/g, ' ');
    const upper = clean.toUpperCase();

    if (/^(?:BEGIN(?:\s+(?:TRANSACTION|IMMEDIATE|DEFERRED|EXCLUSIVE))?|START\s+TRANSACTION)\b/.test(upper)) {
      inTransaction = true;
      return;
    }
    if (/^(?:COMMIT|END(?:\s+TRANSACTION)?|ROLLBACK)\b/.test(upper)) {
      inTransaction = false;
      return;
    }

    // 1. ALTER TABLE ... ADD [COLUMN] ... NOT NULL without DEFAULT
    if (/\bALTER\s+TABLE\b[\s\S]*\bADD\s+(?:COLUMN\s+)?/i.test(clean) && /\bNOT\s+NULL\b/i.test(clean) && !/\bDEFAULT\b/i.test(clean)) {
      push(
        stmtStartLine,
        'not-null-without-default',
        'error',
        'ALTER TABLE ... ADD COLUMN ... NOT NULL without a DEFAULT fails on non-empty tables or acquires a table-rewrite lock. Add a DEFAULT or backfill before setting NOT NULL.',
        raw,
      );
    }

    // 2. Non-concurrent index creation on PostgreSQL
    if (dialect === 'postgres' && /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(clean) && !/\bCONCURRENTLY\b/i.test(clean)) {
      push(
        stmtStartLine,
        'non-concurrent-index',
        'error',
        'PostgreSQL CREATE INDEX without CONCURRENTLY takes a SHARE lock that blocks writes. Use CREATE [UNIQUE] INDEX CONCURRENTLY (outside a transaction).',
        raw,
      );
    }

    // 3. CONCURRENTLY inside explicit transaction
    if (inTransaction && /\bCONCURRENTLY\b/i.test(clean)) {
      push(
        stmtStartLine,
        'concurrent-in-transaction',
        'error',
        'CREATE/DROP INDEX CONCURRENTLY cannot execute inside a BEGIN ... COMMIT transaction block.',
        raw,
      );
    }

    // 4. Unsafe destructive drops / truncates
    if (/\bDROP\s+TABLE\b/i.test(clean) || /\bDROP\s+COLUMN\b/i.test(clean) || /\bTRUNCATE\s+(?:TABLE\s+)?\w/i.test(clean)) {
      push(
        stmtStartLine,
        'unsafe-drop',
        'warning',
        'Destructive DROP TABLE / DROP COLUMN / TRUNCATE can cause irreversible data loss or break rolling deploys. Add `-- mistri-lint-ignore: unsafe-drop` once reviewed.',
        raw,
      );
    }

    // 5. ALTER COLUMN ... TYPE full table rewrite
    if (/\bALTER\s+TABLE\b[\s\S]*\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(clean)) {
      push(
        stmtStartLine,
        'volatile-lock-alter',
        'warning',
        'ALTER COLUMN ... TYPE typically acquires an ACCESS EXCLUSIVE lock and rewrites the table. Prefer expand-and-contract migrations on live tables.',
        raw,
      );
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const withoutLineComment = lines[i]!.replace(/--.*$/, '');
    if (!stmt.trim() && withoutLineComment.trim()) stmtStartLine = i;
    const parts = withoutLineComment.split(';');
    for (let p = 0; p < parts.length; p += 1) {
      stmt += `${parts[p]}\n`;
      if (p < parts.length - 1) {
        flushStatement();
        stmtStartLine = i;
      }
    }
  }
  flushStatement();

  return Object.freeze(findings);
}

/** Lint all `.sql` migration files inside a directory in sorted order. */
export function lintMigrationsDirectory(
  dir: string,
  options?: { readonly dialect?: 'postgres' | 'sqlite' | 'mysql' | 'mssql' },
): MigrationLintReport {
  if (!existsSync(dir)) {
    return Object.freeze({ ok: true, filesChecked: 0, errors: 0, warnings: 0, findings: Object.freeze([]) });
  }
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql') && !name.endsWith('.down.sql'))
    .sort();
  const findings: MigrationLintFinding[] = [];
  for (const name of files) {
    const sql = readFileSync(join(dir, name), 'utf8');
    findings.push(...lintMigrationSql(sql, { file: name, dialect: options?.dialect }));
  }
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  return Object.freeze({
    ok: errors === 0,
    filesChecked: files.length,
    errors,
    warnings,
    findings: Object.freeze(findings),
  });
}
