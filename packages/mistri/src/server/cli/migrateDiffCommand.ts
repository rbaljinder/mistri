/**
 * `mistri migrate diff`: declarative `db/schema.sql` diff generator producing
 * reviewed forward (`upSql`) and rollback (`downSql`) SQL migrations with built-in
 * safety linting (`migrationLint.ts`, Epic 5.1).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lintMigrationSql, type MigrationLintFinding } from './migrationLint.js';

const USAGE = `mistri migrate diff --from <old-schema.sql> --to <new-schema.sql> [--dialect sqlite|postgres] [--name <slug>] [--dir <migrations>] [--write] [--json]`;

interface ParsedColumn {
  readonly name: string;
  readonly definition: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly defaultExpr?: string;
}

interface ParsedTable {
  readonly name: string;
  readonly createSql: string;
  readonly columns: ReadonlyMap<string, ParsedColumn>;
}

interface ParsedIndex {
  readonly name: string;
  readonly table: string;
  readonly unique: boolean;
  readonly createSql: string;
}

interface DeclarativeSchemaSnapshot {
  readonly tables: ReadonlyMap<string, ParsedTable>;
  readonly indexes: ReadonlyMap<string, ParsedIndex>;
}

interface SchemaMigrationDiff {
  readonly dialect: 'sqlite' | 'postgres';
  readonly hasChanges: boolean;
  readonly summary: readonly string[];
  readonly upSql: string;
  readonly downSql: string;
  readonly lintFindings: readonly MigrationLintFinding[];
}

function unquote(ident: string): string {
  const s = ident.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('`') && s.endsWith('`'))) return s.slice(1, -1);
  if (s.startsWith('[') && s.endsWith(']')) return s.slice(1, -1);
  return s;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
    } else if (!inSingle && !inDouble) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        if (current.trim()) parts.push(current.trim());
        current = '';
        continue;
      }
      current += ch;
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const CONSTRAINT_START_RE = /^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/i;

/** Parse declarative `CREATE TABLE` and `CREATE [UNIQUE] INDEX` statements from SQL text. */
function parseDeclarativeSchemaSql(sql: string): DeclarativeSchemaSnapshot {
  const tables = new Map<string, ParsedTable>();
  const indexes = new Map<string, ParsedIndex>();
  const cleaned = sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
  const statements = cleaned
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const stmt of statements) {
    const tableMatch = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[\w"`[\]]+\.)?([\w"`[\]]+)\s*\(([\s\S]+)\)$/i.exec(stmt);
    if (tableMatch) {
      const tableName = unquote(tableMatch[1]!);
      const body = tableMatch[2]!;
      const cols = new Map<string, ParsedColumn>();
      for (const entry of splitTopLevelCommas(body)) {
        if (CONSTRAINT_START_RE.test(entry)) continue;
        const colMatch = /^([\w"`[\]]+)\s+([\s\S]+)$/.exec(entry);
        if (!colMatch) continue;
        const colName = unquote(colMatch[1]!);
        const rest = colMatch[2]!.trim().replace(/\s+/g, ' ');
        const typeMatch = /^([A-Za-z][A-Za-z0-9_ ]*(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?)/.exec(rest);
        const rawType = (typeMatch?.[1] ?? rest.split(/\s+/)[0] ?? 'TEXT')
          .replace(/\s+(?:NOT|NULL|PRIMARY|UNIQUE|DEFAULT|REFERENCES|CHECK|GENERATED)\b[\s\S]*$/i, '')
          .trim();
        const defaultMatch = /\bDEFAULT\s+((?:'(?:''|[^'])*'|\([^)]+\)|\S+))/i.exec(rest);
        cols.set(colName.toLowerCase(), {
          name: colName,
          definition: rest,
          type: rawType,
          notNull: /\bNOT\s+NULL\b/i.test(rest),
          ...(defaultMatch ? { defaultExpr: defaultMatch[1]! } : {}),
        });
      }
      tables.set(tableName.toLowerCase(), {
        name: tableName,
        createSql: `${stmt};`,
        columns: cols,
      });
      continue;
    }

    const idxMatch =
      /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([\w"`[\]]+)\s+ON\s+(?:[\w"`[\]]+\.)?([\w"`[\]]+)\s*([\s\S]+)$/i.exec(
        stmt,
      );
    if (idxMatch) {
      const unique = Boolean(idxMatch[1]);
      const idxName = unquote(idxMatch[2]!);
      const tblName = unquote(idxMatch[3]!);
      indexes.set(idxName.toLowerCase(), {
        name: idxName,
        table: tblName,
        unique,
        createSql: `${stmt};`,
      });
    }
  }

  return { tables, indexes };
}

function q(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Generate reviewed forward (`upSql`) and rollback (`downSql`) SQL from two declarative schemas. */
export function diffDeclarativeSchemas(fromSql: string, toSql: string, dialect: 'sqlite' | 'postgres' = 'postgres'): SchemaMigrationDiff {
  const from = parseDeclarativeSchemaSql(fromSql);
  const to = parseDeclarativeSchemaSql(toSql);
  const up: string[] = [];
  const down: string[] = [];
  const summary: string[] = [];

  // 1. Added tables
  for (const [key, table] of to.tables) {
    if (!from.tables.has(key)) {
      summary.push(`+ table ${table.name}`);
      up.push(table.createSql);
      down.unshift(`DROP TABLE IF EXISTS ${q(table.name)};`);
    }
  }

  // 2. Modified tables (added / dropped / altered columns)
  for (const [key, target] of to.tables) {
    const prev = from.tables.get(key);
    if (!prev) continue;
    for (const [colKey, col] of target.columns) {
      const oldCol = prev.columns.get(colKey);
      if (!oldCol) {
        summary.push(`+ column ${target.name}.${col.name} (${col.type})`);
        up.push(`ALTER TABLE ${q(target.name)} ADD COLUMN ${q(col.name)} ${col.definition};`);
        down.unshift(`ALTER TABLE ${q(target.name)} DROP COLUMN ${q(col.name)};`);
      } else if (oldCol.type.toLowerCase() !== col.type.toLowerCase()) {
        summary.push(`~ column ${target.name}.${col.name}: ${oldCol.type} -> ${col.type}`);
        if (dialect === 'postgres') {
          up.push(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} TYPE ${col.type};`);
          down.unshift(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} TYPE ${oldCol.type};`);
        } else {
          up.push(`-- SQLite column type change on ${target.name}.${col.name} (${oldCol.type} -> ${col.type}) requires table rebuild.`);
          down.unshift(`-- Rollback SQLite column type change on ${target.name}.${col.name}.`);
        }
      }
    }
    for (const [colKey, oldCol] of prev.columns) {
      if (!target.columns.has(colKey)) {
        summary.push(`- column ${target.name}.${oldCol.name}`);
        up.push(`ALTER TABLE ${q(target.name)} DROP COLUMN ${q(oldCol.name)};`);
        down.unshift(`ALTER TABLE ${q(target.name)} ADD COLUMN ${q(oldCol.name)} ${oldCol.definition};`);
      }
    }
  }

  // 3. Dropped tables
  for (const [key, oldTable] of from.tables) {
    if (!to.tables.has(key)) {
      summary.push(`- table ${oldTable.name}`);
      up.push(`DROP TABLE ${q(oldTable.name)};`);
      down.unshift(oldTable.createSql);
    }
  }

  // 4. Added & dropped indexes
  for (const [key, idx] of to.indexes) {
    if (!from.indexes.has(key)) {
      summary.push(`+ index ${idx.name} on ${idx.table}`);
      const sql =
        dialect === 'postgres' && !/\bCONCURRENTLY\b/i.test(idx.createSql)
          ? idx.createSql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+/i, 'CREATE $1INDEX CONCURRENTLY ')
          : idx.createSql;
      up.push(sql);
      down.unshift(dialect === 'postgres' ? `DROP INDEX CONCURRENTLY IF EXISTS ${q(idx.name)};` : `DROP INDEX IF EXISTS ${q(idx.name)};`);
    }
  }
  for (const [key, oldIdx] of from.indexes) {
    if (!to.indexes.has(key)) {
      summary.push(`- index ${oldIdx.name} on ${oldIdx.table}`);
      up.push(dialect === 'postgres' ? `DROP INDEX CONCURRENTLY IF EXISTS ${q(oldIdx.name)};` : `DROP INDEX IF EXISTS ${q(oldIdx.name)};`);
      down.unshift(oldIdx.createSql);
    }
  }

  const upSql = up.length ? `${up.join('\n')}\n` : '';
  const downSql = down.length ? `${down.join('\n')}\n` : '';
  const lintFindings = upSql ? lintMigrationSql(upSql, { file: 'generated.sql', dialect }) : [];

  return Object.freeze({
    dialect,
    hasChanges: up.length > 0,
    summary: Object.freeze(summary),
    upSql,
    downSql,
    lintFindings,
  });
}

function nextMigrationVersion(dir: string): number {
  if (!existsSync(dir)) return 1;
  let max = 0;
  for (const name of readdirSync(dir)) {
    const m = /^V(\d+)__/i.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

export async function runMigrateDiffCommand(
  argv: string[],
  io?: { readonly write?: (s: string) => void; readonly err?: (s: string) => void },
): Promise<number> {
  const write = io?.write ?? ((s: string) => process.stdout.write(s));
  const err = io?.err ?? ((s: string) => process.stderr.write(s));
  if (argv.includes('--help') || argv.includes('-h')) {
    write(`${USAGE}\n`);
    return 0;
  }
  let fromPath: string | undefined;
  let toPath: string | undefined;
  let dialect: 'sqlite' | 'postgres' = 'postgres';
  let name = 'schema_diff';
  let dir = 'db/migrations';
  let writeFiles = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--from' && argv[i + 1]) fromPath = argv[++i];
    else if (arg === '--to' && argv[i + 1]) toPath = argv[++i];
    else if (arg === '--dialect' && argv[i + 1]) {
      const d = argv[++i];
      if (d !== 'sqlite' && d !== 'postgres') {
        err('mistri migrate diff: --dialect must be sqlite or postgres.\n');
        return 2;
      }
      dialect = d;
    } else if (arg === '--name' && argv[i + 1]) name = argv[++i]!.replace(/[^A-Za-z0-9_]+/g, '_');
    else if (arg === '--dir' && argv[i + 1]) dir = argv[++i]!;
    else if (arg === '--write') writeFiles = true;
    else if (arg === '--json') json = true;
  }
  if (!fromPath || !toPath) {
    err(`mistri migrate diff: --from and --to are required. Usage: ${USAGE}\n`);
    return 2;
  }
  if (!existsSync(resolve(fromPath)) || !existsSync(resolve(toPath))) {
    err('mistri migrate diff: --from or --to schema file does not exist.\n');
    return 1;
  }
  const diff = diffDeclarativeSchemas(readFileSync(resolve(fromPath), 'utf8'), readFileSync(resolve(toPath), 'utf8'), dialect);
  let written: { readonly upFile: string; readonly downFile: string } | undefined;
  if (writeFiles && diff.hasChanges) {
    const outDir = resolve(dir);
    mkdirSync(outDir, { recursive: true });
    const ver = nextMigrationVersion(outDir);
    const upFile = join(outDir, `V${ver}__${name}.sql`);
    const downFile = join(outDir, `V${ver}__${name}.down.sql`);
    writeFileSync(upFile, diff.upSql, 'utf8');
    writeFileSync(downFile, diff.downSql, 'utf8');
    written = { upFile, downFile };
  }
  if (json) {
    write(`${JSON.stringify({ ...diff, ...(written ? { written } : {}) }, null, 2)}\n`);
  } else if (!diff.hasChanges) {
    write('No schema changes detected.\n');
  } else {
    write(
      `-- Summary (${diff.dialect}):\n${diff.summary.map((s) => `--   ${s}`).join('\n')}\n\n-- UP\n${diff.upSql}\n-- DOWN\n${diff.downSql}`,
    );
    if (diff.lintFindings.length) {
      write(`\n-- Lint findings (${diff.lintFindings.length}):\n`);
      for (const f of diff.lintFindings) {
        write(`--   [${f.severity.toUpperCase()}] ${f.rule} (line ${f.line}): ${f.message}\n`);
      }
    }
    if (written) {
      write(`\nWrote ${written.upFile} and ${written.downFile}\n`);
    }
  }
  const hasErrors = diff.lintFindings.some((f) => f.severity === 'error');
  return hasErrors ? 1 : 0;
}
