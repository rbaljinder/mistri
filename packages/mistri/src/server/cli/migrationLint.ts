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
import { dirname, join, resolve } from 'node:path';

type MigrationLintSeverity = 'error' | 'warning';

type MigrationLintDialect = 'postgres' | 'sqlite' | 'mysql' | 'mssql';

type MigrationLintRuleId =
  | 'not-null-without-default'
  | 'non-concurrent-index'
  | 'unsafe-drop'
  | 'volatile-lock-alter'
  | 'concurrent-in-transaction'
  | 'sqlite-nullable-primary-key';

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
  readonly dialect: MigrationLintDialect;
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

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * Find any SQLite `CREATE TABLE` column definitions declared `PRIMARY KEY` without explicit `NOT NULL`
 * (excluding `INTEGER PRIMARY KEY`, which is SQLite's non-null rowid alias).
 */
function findSqliteNullablePrimaryKeys(cleanStatement: string): string[] {
  const createMatch =
    /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[^\s(]+\s*\(([\s\S]+)\)\s*(?:WITHOUT\s+ROWID|STRICT|,\s*(?:WITHOUT\s+ROWID|STRICT))*\s*$/i.exec(
      cleanStatement,
    );
  if (!createMatch) return [];
  const defs = splitTopLevelCommas(createMatch[1]!);
  const columns = new Map<string, { raw: string; type: string; hasNotNull: boolean; inlinePk: boolean }>();
  const tablePkCols: string[] = [];

  for (const rawDef of defs) {
    const def = rawDef.trim();
    if (!def) continue;
    const tablePkMatch = /^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(def);
    if (tablePkMatch) {
      for (const colToken of tablePkMatch[1]!.split(',')) {
        const name = colToken
          .trim()
          .replace(/^["'`[]|["'`\]]$/g, '')
          .split(/\s+/)[0]!;
        if (name) tablePkCols.push(name.toLowerCase());
      }
      continue;
    }
    if (/^(?:CONSTRAINT|UNIQUE|CHECK|FOREIGN)\b/i.test(def)) continue;
    const colMatch = /^["'`[]?([a-zA-Z_][a-zA-Z0-9_$]*)["'`\]]?\s+([a-zA-Z0-9_]+)?/i.exec(def);
    if (!colMatch) continue;
    const colName = colMatch[1]!.toLowerCase();
    const colType = (colMatch[2] ?? '').toUpperCase();
    const hasNotNull = /\bNOT\s+NULL\b/i.test(def);
    const inlinePk = /\bPRIMARY\s+KEY\b/i.test(def);
    columns.set(colName, { raw: def, type: colType, hasNotNull, inlinePk });
  }

  const bad: string[] = [];
  for (const [name, col] of columns) {
    if (!col.inlinePk) continue;
    if (col.hasNotNull) continue;
    if (col.type === 'INTEGER') continue; // SQLite INTEGER PRIMARY KEY is an alias for non-null rowid
    bad.push(name);
  }
  for (const pkCol of tablePkCols) {
    const col = columns.get(pkCol);
    if (!col || col.hasNotNull) continue;
    if (tablePkCols.length === 1 && col.type === 'INTEGER') continue;
    if (!bad.includes(pkCol)) bad.push(pkCol);
  }
  return bad;
}

/**
 * Load an external migration lint ignore file so already-applied historical migrations
 * (whose checksums are frozen in production) can silence known warnings without editing SQL files.
 *
 * Accepts either:
 * - JSON: `{ "V1__init.sql": ["unsafe-drop"], "*": ["volatile-lock-alter"] }` or `["V1__init.sql:unsafe-drop"]`
 * - Plain text (one entry per line, `#` comments ignored): `V1__init.sql:unsafe-drop` or `V1__init.sql:*`
 */
function loadMigrationLintIgnores(ignoreFile: string): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, Set<string>>();
  const add = (file: string, rule: string) => {
    const f = file.trim();
    const r = rule.trim().toLowerCase();
    if (!f || !r) return;
    let set = map.get(f);
    if (!set) {
      set = new Set<string>();
      map.set(f, set);
    }
    set.add(r);
  };
  const raw = readFileSync(ignoreFile, 'utf8').trim();
  if (!raw) return map;
  if (raw.startsWith('{') || raw.startsWith('[')) {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (typeof entry !== 'string') continue;
        const idx = entry.lastIndexOf(':');
        if (idx > 0) add(entry.slice(0, idx), entry.slice(idx + 1));
        else add(entry, 'all');
      }
      return map;
    }
    if (parsed && typeof parsed === 'object') {
      for (const [file, rules] of Object.entries(parsed as Record<string, unknown>)) {
        if (Array.isArray(rules)) {
          for (const r of rules) if (typeof r === 'string') add(file, r);
        } else if (typeof rules === 'string') {
          add(file, rules);
        }
      }
      return map;
    }
  }
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, '').trim();
    if (!clean) continue;
    const idx = clean.lastIndexOf(':');
    if (idx > 0) add(clean.slice(0, idx), clean.slice(idx + 1));
    else add(clean, 'all');
  }
  return map;
}

/**
 * Infer SQL dialect (`sqlite` | `postgres` | `mysql` | `mssql`) from the nearest `mistri.json`
 * starting at `startDir` and walking up to 4 ancestor directories. Returns `undefined` when no config is found.
 */
export function inferMigrationDialect(startDir: string): MigrationLintDialect | undefined {
  let cursor = resolve(startDir);
  for (let depth = 0; depth < 5; depth += 1) {
    const configPath = join(cursor, 'mistri.json');
    if (existsSync(configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
          default?: string;
          connections?:
            | Record<string, { driver?: string; dialect?: string; url?: string; path?: string; file?: string }>
            | Array<{ id?: string; name?: string; driver?: string; dialect?: string; url?: string; path?: string; file?: string }>;
        };
        const list = Array.isArray(parsed.connections)
          ? parsed.connections
          : parsed.connections && typeof parsed.connections === 'object'
            ? Object.entries(parsed.connections).map(([name, c]) => ({ name, ...c }))
            : [];
        const primary =
          (parsed.default ? list.find((c) => c.name === parsed.default || (c as { id?: string }).id === parsed.default) : undefined) ??
          list[0];
        if (primary) {
          const hint = String(primary.driver ?? primary.dialect ?? '').toLowerCase();
          if (hint === 'sqlite' || hint === 'sqlite3' || hint === 'libsql') return 'sqlite';
          if (hint === 'postgres' || hint === 'postgresql' || hint === 'pg') return 'postgres';
          if (hint === 'mysql' || hint === 'mysql2' || hint === 'mariadb') return 'mysql';
          if (hint === 'mssql' || hint === 'sqlserver') return 'mssql';
          const url = String(primary.url ?? primary.path ?? primary.file ?? '').toLowerCase();
          if (
            url.startsWith('sqlite:') ||
            url.startsWith('file:') ||
            url.endsWith('.db') ||
            url.endsWith('.sqlite') ||
            url.endsWith('.sqlite3') ||
            url === ':memory:'
          )
            return 'sqlite';
          if (url.startsWith('postgres://') || url.startsWith('postgresql://')) return 'postgres';
          if (url.startsWith('mysql://')) return 'mysql';
          if (url.startsWith('mssql://') || url.startsWith('sqlserver://')) return 'mssql';
        }
      } catch {
        /* ignore unreadable mistri.json */
      }
      return undefined;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

/** Lint a single SQL migration script for destructive locks and unsafe operations. */
export function lintMigrationSql(
  sql: string,
  options?: {
    readonly file?: string;
    readonly dialect?: MigrationLintDialect;
    readonly ignoredRules?: ReadonlySet<string>;
  },
): readonly MigrationLintFinding[] {
  const file = options?.file ?? '<inline.sql>';
  const dialect = options?.dialect ?? 'postgres';
  const externalIgnored = options?.ignoredRules;
  const lines = sql.split(/\r?\n/);
  const findings: MigrationLintFinding[] = [];
  let inTransaction = false;

  const push = (lineIdx: number, rule: MigrationLintRuleId, severity: MigrationLintSeverity, message: string, snippet: string) => {
    if (externalIgnored && (externalIgnored.has(rule) || externalIgnored.has('*') || externalIgnored.has('all'))) return;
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

    // 1. ALTER TABLE ... ADD [COLUMN] ... NOT NULL without DEFAULT (excluding ADD CONSTRAINT ... CHECK (x IS NOT NULL))
    if (
      /\bALTER\s+TABLE\b[\s\S]*\bADD\s+(?:COLUMN\s+)?(?!CONSTRAINT\b)/i.test(clean) &&
      /(?<!\bIS\s)\bNOT\s+NULL\b/i.test(clean) &&
      !/\bDEFAULT\b/i.test(clean)
    ) {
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

    // 6. SQLite PRIMARY KEY missing NOT NULL (SQLite reports notnull = 0 for non-INTEGER PKs)
    if (dialect === 'sqlite' && /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.test(clean)) {
      const nullablePks = findSqliteNullablePrimaryKeys(clean);
      for (const col of nullablePks) {
        push(
          stmtStartLine,
          'sqlite-nullable-primary-key',
          'error',
          `SQLite PRIMARY KEY column "${col}" is missing explicit NOT NULL (SQLite allows NULL in non-INTEGER PRIMARY KEYs and reports notnull = 0 in PRAGMA table_info, which fails projection codecs at runtime). Declare "${col} ... PRIMARY KEY NOT NULL".`,
          raw,
        );
      }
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
  options?: {
    readonly dialect?: MigrationLintDialect;
    readonly ignoreFile?: string;
  },
): MigrationLintReport {
  const dialect = options?.dialect ?? inferMigrationDialect(dir) ?? 'postgres';
  if (!existsSync(dir)) {
    return Object.freeze({ ok: true, dialect, filesChecked: 0, errors: 0, warnings: 0, findings: Object.freeze([]) });
  }
  const ignoreMap = options?.ignoreFile && existsSync(options.ignoreFile) ? loadMigrationLintIgnores(options.ignoreFile) : undefined;
  const globalIgnores = ignoreMap?.get('*');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql') && !name.endsWith('.down.sql'))
    .sort();
  const findings: MigrationLintFinding[] = [];
  for (const name of files) {
    const fileIgnores = ignoreMap?.get(name);
    const mergedIgnores = fileIgnores || globalIgnores ? new Set<string>([...(globalIgnores ?? []), ...(fileIgnores ?? [])]) : undefined;
    const sql = readFileSync(join(dir, name), 'utf8');
    findings.push(...lintMigrationSql(sql, { file: name, dialect, ignoredRules: mergedIgnores }));
  }
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  return Object.freeze({
    ok: errors === 0,
    dialect,
    filesChecked: files.length,
    errors,
    warnings,
    findings: Object.freeze(findings),
  });
}
