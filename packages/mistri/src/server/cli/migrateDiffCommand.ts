/**
 * `mistri migrate diff`: declarative `db/schema.sql` diff generator producing
 * reviewed forward (`upSql`) and rollback (`downSql`) SQL migrations with built-in
 * safety linting (`migrationLint.ts`, Epic 5.1).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lintMigrationSql, type MigrationLintFinding } from './migrationLint.js';

const USAGE = `mistri migrate diff (--from <old-schema.sql> | --from-db <url|path>) --to <new-schema.sql> [--dialect sqlite|postgres] [--name <slug>] [--dir <migrations>] [--write] [--json]`;

interface ParsedForeignKey {
  readonly name: string;
  readonly columns: readonly string[];
  readonly refTable: string;
  readonly refColumns: readonly string[];
  readonly onDelete?: string;
}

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
  readonly foreignKeys: ReadonlyMap<string, ParsedForeignKey>;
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
  readonly ddlUpSql: string;
  readonly ddlDownSql: string;
  readonly indexUpSql: string;
  readonly indexDownSql: string;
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

function fkSignature(fk: ParsedForeignKey): string {
  return `${fk.columns.map((c) => c.toLowerCase()).join(',')}->${fk.refTable.toLowerCase()}(${fk.refColumns.map((c) => c.toLowerCase()).join(',')})${fk.onDelete ? `:${fk.onDelete.toUpperCase()}` : ''}`;
}

function normalizeDefault(expr: string | undefined): string {
  if (!expr) return '';
  return expr.trim().replace(/\s+/g, ' ');
}

function defaultFkName(table: string, columns: readonly string[]): string {
  return `fk_${table}_${columns.join('_')}`.replace(/[^A-Za-z0-9_]+/g, '_');
}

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
      const fks = new Map<string, ParsedForeignKey>();
      for (const entry of splitTopLevelCommas(body)) {
        if (CONSTRAINT_START_RE.test(entry)) {
          const tableFkMatch =
            /^(?:CONSTRAINT\s+([\w"`[\]]+)\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+(?:[\w"`[\]]+\.)?([\w"`[\]]+)\s*\(([^)]+)\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?/i.exec(
              entry,
            );
          if (tableFkMatch) {
            const fkCols = tableFkMatch[2]!.split(',').map((c) => unquote(c));
            const refTable = unquote(tableFkMatch[3]!);
            const refCols = tableFkMatch[4]!.split(',').map((c) => unquote(c));
            const fkName = tableFkMatch[1] ? unquote(tableFkMatch[1]) : defaultFkName(tableName, fkCols);
            const onDelete = tableFkMatch[5]?.replace(/\s+/g, ' ').toUpperCase();
            const fk: ParsedForeignKey = {
              name: fkName,
              columns: fkCols,
              refTable,
              refColumns: refCols,
              ...(onDelete ? { onDelete } : {}),
            };
            fks.set(fkSignature(fk), fk);
          }
          continue;
        }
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
        const inlineFkMatch =
          /\bREFERENCES\s+(?:[\w"`[\]]+\.)?([\w"`[\]]+)\s*\(([^)]+)\)(?:\s+ON\s+DELETE\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))?/i.exec(
            rest,
          );
        if (inlineFkMatch) {
          const refTable = unquote(inlineFkMatch[1]!);
          const refCols = inlineFkMatch[2]!.split(',').map((c) => unquote(c));
          const onDelete = inlineFkMatch[3]?.replace(/\s+/g, ' ').toUpperCase();
          const fk: ParsedForeignKey = {
            name: defaultFkName(tableName, [colName]),
            columns: [colName],
            refTable,
            refColumns: refCols,
            ...(onDelete ? { onDelete } : {}),
          };
          fks.set(fkSignature(fk), fk);
        }
      }
      tables.set(tableName.toLowerCase(), {
        name: tableName,
        createSql: `${stmt};`,
        columns: cols,
        foreignKeys: fks,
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

/** Introspect a live SQLite file or PostgreSQL URL into declarative `CREATE TABLE` / `CREATE INDEX` SQL. */
async function introspectDatabaseToSql(
  target: string,
  dialect?: 'sqlite' | 'postgres',
): Promise<{
  readonly dialect: 'sqlite' | 'postgres';
  readonly sql: string;
}> {
  const isPg = /^postgres(?:ql)?:\/\//i.test(target);
  const resolvedDialect: 'sqlite' | 'postgres' = dialect ?? (isPg ? 'postgres' : 'sqlite');
  if (resolvedDialect === 'sqlite') {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT type, name, sql FROM sqlite_master
           WHERE sql IS NOT NULL
             AND name NOT LIKE 'sqlite_%'
             AND name NOT LIKE '__mistri_%'
             AND name NOT LIKE '_mistri_%'
             AND name NOT IN ('mistri_migrations', 'schema_migrations')
           ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`,
        )
        .all() as Array<{ type: string; name: string; sql: string }>;
      const sql = rows.map((r) => `${r.sql.trim().replace(/;$/, '')};`).join('\n\n');
      return { dialect: 'sqlite', sql };
    } finally {
      db.close();
    }
  }

  const { sharedPgConnections } = await import('@mistriwork/engine/adapters/postgresPool.js');
  const { SMALL_STORE_POOL } = await import('@mistriwork/engine/adapters/connectionBudget.js');
  const manager = sharedPgConnections(target, SMALL_STORE_POOL);
  try {
    return await manager.withReadClient(async (client) => {
      const colRes = await client.query(
        `SELECT table_name, column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name NOT LIKE '__mistri_%'
           AND table_name NOT LIKE '_mistri_%'
           AND table_name NOT IN ('mistri_migrations', 'schema_migrations')
         ORDER BY table_name, ordinal_position`,
      );
      const colRows = colRes.rows as Array<{
        table_name: string;
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>;
      const fkRes = await client.query(
        `SELECT tc.table_name, tc.constraint_name, kcu.column_name,
                ccu.table_name AS foreign_table_name, ccu.column_name AS foreign_column_name,
                rc.delete_rule
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema
         WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
         ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
      );
      const fkRows = fkRes.rows as Array<{
        table_name: string;
        constraint_name: string;
        column_name: string;
        foreign_table_name: string;
        foreign_column_name: string;
        delete_rule: string;
      }>;
      const idxRes = await client.query(
        `SELECT indexname, indexdef FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename NOT LIKE '__mistri_%'
           AND tablename NOT LIKE '_mistri_%'
           AND indexname NOT LIKE '%_pkey'
         ORDER BY indexname`,
      );
      const idxRows = idxRes.rows as Array<{ indexname: string; indexdef: string }>;

      const byTable = new Map<string, string[]>();
      for (const r of colRows) {
        let cols = byTable.get(r.table_name);
        if (!cols) {
          cols = [];
          byTable.set(r.table_name, cols);
        }
        const parts = [`${q(r.column_name)} ${r.data_type}`];
        if (r.is_nullable === 'NO') parts.push('NOT NULL');
        if (r.column_default !== null) parts.push(`DEFAULT ${r.column_default}`);
        cols.push(parts.join(' '));
      }
      for (const fk of fkRows) {
        const cols = byTable.get(fk.table_name);
        if (!cols) continue;
        const onDel = fk.delete_rule && fk.delete_rule !== 'NO ACTION' ? ` ON DELETE ${fk.delete_rule}` : '';
        cols.push(
          `CONSTRAINT ${q(fk.constraint_name)} FOREIGN KEY (${q(fk.column_name)}) REFERENCES ${q(fk.foreign_table_name)}(${q(fk.foreign_column_name)})${onDel}`,
        );
      }

      const statements: string[] = [];
      for (const [tableName, defs] of byTable) {
        statements.push(`CREATE TABLE ${q(tableName)} (\n  ${defs.join(',\n  ')}\n);`);
      }
      for (const idx of idxRows) {
        statements.push(`${idx.indexdef.trim().replace(/;$/, '')};`);
      }
      return { dialect: 'postgres', sql: statements.join('\n\n') };
    });
  } finally {
    await manager.close();
  }
}

/** Generate reviewed forward (`upSql`) and rollback (`downSql`) SQL from two declarative schemas. */
export function diffDeclarativeSchemas(fromSql: string, toSql: string, dialect: 'sqlite' | 'postgres' = 'postgres'): SchemaMigrationDiff {
  const from = parseDeclarativeSchemaSql(fromSql);
  const to = parseDeclarativeSchemaSql(toSql);
  const ddlUp: string[] = [];
  const ddlDown: string[] = [];
  const indexUp: string[] = [];
  const indexDown: string[] = [];
  const summary: string[] = [];

  // 1. Added tables
  for (const [key, table] of to.tables) {
    if (!from.tables.has(key)) {
      summary.push(`+ table ${table.name}`);
      ddlUp.push(table.createSql);
      ddlDown.unshift(`DROP TABLE IF EXISTS ${q(table.name)};`);
    }
  }

  // 2. Modified tables (added / dropped / altered columns, defaults, nullability, FKs)
  for (const [key, target] of to.tables) {
    const prev = from.tables.get(key);
    if (!prev) continue;
    for (const [colKey, col] of target.columns) {
      const oldCol = prev.columns.get(colKey);
      if (!oldCol) {
        summary.push(`+ column ${target.name}.${col.name} (${col.type})`);
        ddlUp.push(`ALTER TABLE ${q(target.name)} ADD COLUMN ${q(col.name)} ${col.definition};`);
        ddlDown.unshift(`ALTER TABLE ${q(target.name)} DROP COLUMN ${q(col.name)};`);
        continue;
      }
      if (oldCol.type.toLowerCase() !== col.type.toLowerCase()) {
        summary.push(`~ column ${target.name}.${col.name}: ${oldCol.type} -> ${col.type}`);
        if (dialect === 'postgres') {
          ddlUp.push(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} TYPE ${col.type};`);
          ddlDown.unshift(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} TYPE ${oldCol.type};`);
        } else {
          ddlUp.push(`-- SQLite column type change on ${target.name}.${col.name} (${oldCol.type} -> ${col.type}) requires table rebuild.`);
          ddlDown.unshift(`-- Rollback SQLite column type change on ${target.name}.${col.name}.`);
        }
      }
      const oldDef = normalizeDefault(oldCol.defaultExpr);
      const newDef = normalizeDefault(col.defaultExpr);
      if (oldDef !== newDef) {
        summary.push(`~ default ${target.name}.${col.name}: ${oldDef || 'NONE'} -> ${newDef || 'NONE'}`);
        if (dialect === 'postgres') {
          if (newDef) ddlUp.push(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} SET DEFAULT ${newDef};`);
          else ddlUp.push(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} DROP DEFAULT;`);
          if (oldDef) ddlDown.unshift(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} SET DEFAULT ${oldDef};`);
          else ddlDown.unshift(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} DROP DEFAULT;`);
        } else {
          ddlUp.push(`-- SQLite default change on ${target.name}.${col.name} requires table rebuild.`);
          ddlDown.unshift(`-- Rollback SQLite default change on ${target.name}.${col.name}.`);
        }
      }
      if (oldCol.notNull !== col.notNull) {
        summary.push(
          `~ nullability ${target.name}.${col.name}: ${oldCol.notNull ? 'NOT NULL' : 'NULL'} -> ${col.notNull ? 'NOT NULL' : 'NULL'}`,
        );
        if (dialect === 'postgres') {
          if (col.notNull) {
            const chk = `chk_${target.name}_${col.name}_not_null`.replace(/[^A-Za-z0-9_]+/g, '_');
            ddlUp.push(
              `ALTER TABLE ${q(target.name)} ADD CONSTRAINT ${q(chk)} CHECK (${q(col.name)} IS NOT NULL) NOT VALID;`,
              `ALTER TABLE ${q(target.name)} VALIDATE CONSTRAINT ${q(chk)};`,
              `ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} SET NOT NULL;`,
              `ALTER TABLE ${q(target.name)} DROP CONSTRAINT ${q(chk)};`,
            );
            ddlDown.unshift(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} DROP NOT NULL;`);
          } else {
            ddlUp.push(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} DROP NOT NULL;`);
            ddlDown.unshift(`ALTER TABLE ${q(target.name)} ALTER COLUMN ${q(col.name)} SET NOT NULL;`);
          }
        } else {
          ddlUp.push(`-- SQLite nullability change on ${target.name}.${col.name} requires table rebuild.`);
          ddlDown.unshift(`-- Rollback SQLite nullability change on ${target.name}.${col.name}.`);
        }
      }
    }
    for (const [colKey, oldCol] of prev.columns) {
      if (!target.columns.has(colKey)) {
        summary.push(`- column ${target.name}.${oldCol.name}`);
        ddlUp.push(`ALTER TABLE ${q(target.name)} DROP COLUMN ${q(oldCol.name)};`);
        ddlDown.unshift(`ALTER TABLE ${q(target.name)} ADD COLUMN ${q(oldCol.name)} ${oldCol.definition};`);
      }
    }

    // Foreign keys on existing columns
    for (const [sig, fk] of target.foreignKeys) {
      if (prev.foreignKeys.has(sig)) continue;
      const allColsExisted = fk.columns.every((c) => prev.columns.has(c.toLowerCase()));
      if (!allColsExisted) continue;
      summary.push(`+ fk ${target.name}.${fk.name} -> ${fk.refTable}(${fk.refColumns.join(', ')})`);
      if (dialect === 'postgres') {
        const onDelete = fk.onDelete ? ` ON DELETE ${fk.onDelete}` : '';
        ddlUp.push(
          `ALTER TABLE ${q(target.name)} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.columns.map(q).join(', ')}) REFERENCES ${q(fk.refTable)} (${fk.refColumns.map(q).join(', ')})${onDelete} NOT VALID;`,
          `ALTER TABLE ${q(target.name)} VALIDATE CONSTRAINT ${q(fk.name)};`,
        );
        ddlDown.unshift(`ALTER TABLE ${q(target.name)} DROP CONSTRAINT IF EXISTS ${q(fk.name)};`);
      } else {
        ddlUp.push(`-- SQLite foreign key addition (${fk.name} on ${target.name}) requires table rebuild.`);
        ddlDown.unshift(`-- Rollback SQLite foreign key addition (${fk.name} on ${target.name}).`);
      }
    }
    for (const [sig, oldFk] of prev.foreignKeys) {
      if (target.foreignKeys.has(sig)) continue;
      const allColsRemain = oldFk.columns.every((c) => target.columns.has(c.toLowerCase()));
      if (!allColsRemain) continue;
      summary.push(`- fk ${target.name}.${oldFk.name}`);
      if (dialect === 'postgres') {
        const onDelete = oldFk.onDelete ? ` ON DELETE ${oldFk.onDelete}` : '';
        ddlUp.push(`ALTER TABLE ${q(target.name)} DROP CONSTRAINT IF EXISTS ${q(oldFk.name)};`);
        ddlDown.unshift(
          `ALTER TABLE ${q(target.name)} ADD CONSTRAINT ${q(oldFk.name)} FOREIGN KEY (${oldFk.columns.map(q).join(', ')}) REFERENCES ${q(oldFk.refTable)} (${oldFk.refColumns.map(q).join(', ')})${onDelete} NOT VALID;`,
          `ALTER TABLE ${q(target.name)} VALIDATE CONSTRAINT ${q(oldFk.name)};`,
        );
      } else {
        ddlUp.push(`-- SQLite foreign key removal (${oldFk.name} on ${target.name}) requires table rebuild.`);
        ddlDown.unshift(`-- Rollback SQLite foreign key removal (${oldFk.name} on ${target.name}).`);
      }
    }
  }

  // 3. Dropped tables
  for (const [key, oldTable] of from.tables) {
    if (!to.tables.has(key)) {
      summary.push(`- table ${oldTable.name}`);
      ddlUp.push(`DROP TABLE ${q(oldTable.name)};`);
      ddlDown.unshift(oldTable.createSql);
    }
  }

  // 4. Added & dropped indexes (split Postgres CONCURRENTLY into non-transactional migration stream)
  for (const [key, idx] of to.indexes) {
    if (!from.indexes.has(key)) {
      summary.push(`+ index ${idx.name} on ${idx.table}`);
      if (dialect === 'postgres') {
        const sql = !/\bCONCURRENTLY\b/i.test(idx.createSql)
          ? idx.createSql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+/i, 'CREATE $1INDEX CONCURRENTLY ')
          : idx.createSql;
        indexUp.push(sql);
        indexDown.unshift(`DROP INDEX CONCURRENTLY IF EXISTS ${q(idx.name)};`);
      } else {
        ddlUp.push(idx.createSql);
        ddlDown.unshift(`DROP INDEX IF EXISTS ${q(idx.name)};`);
      }
    }
  }
  for (const [key, oldIdx] of from.indexes) {
    if (!to.indexes.has(key)) {
      summary.push(`- index ${oldIdx.name} on ${oldIdx.table}`);
      if (dialect === 'postgres') {
        indexUp.push(`DROP INDEX CONCURRENTLY IF EXISTS ${q(oldIdx.name)};`);
        const downCreate = !/\bCONCURRENTLY\b/i.test(oldIdx.createSql)
          ? oldIdx.createSql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+/i, 'CREATE $1INDEX CONCURRENTLY ')
          : oldIdx.createSql;
        indexDown.unshift(downCreate);
      } else {
        ddlUp.push(`DROP INDEX IF EXISTS ${q(oldIdx.name)};`);
        ddlDown.unshift(oldIdx.createSql);
      }
    }
  }

  const ddlUpSql = ddlUp.length ? `${ddlUp.join('\n')}\n` : '';
  const ddlDownSql = ddlDown.length ? `${ddlDown.join('\n')}\n` : '';
  const indexUpSql = indexUp.length ? `${indexUp.join('\n')}\n` : '';
  const indexDownSql = indexDown.length ? `${indexDown.join('\n')}\n` : '';
  const allUp = [...ddlUp, ...indexUp];
  const allDown = [...indexDown, ...ddlDown];
  const upSql = allUp.length ? `${allUp.join('\n')}\n` : '';
  const downSql = allDown.length ? `${allDown.join('\n')}\n` : '';
  const lintFindings = upSql ? lintMigrationSql(upSql, { file: 'generated.sql', dialect }) : [];

  return Object.freeze({
    dialect,
    hasChanges: allUp.length > 0,
    summary: Object.freeze(summary),
    upSql,
    downSql,
    ddlUpSql,
    ddlDownSql,
    indexUpSql,
    indexDownSql,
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
  let fromDb: string | undefined;
  let toPath: string | undefined;
  let dialectExplicit = false;
  let dialect: 'sqlite' | 'postgres' = 'postgres';
  let name = 'schema_diff';
  let dir = 'db/migrations';
  let writeFiles = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--from' && argv[i + 1]) fromPath = argv[++i];
    else if (arg === '--from-db' && argv[i + 1]) fromDb = argv[++i];
    else if (arg === '--to' && argv[i + 1]) toPath = argv[++i];
    else if (arg === '--dialect' && argv[i + 1]) {
      const d = argv[++i];
      if (d !== 'sqlite' && d !== 'postgres') {
        err('mistri migrate diff: --dialect must be sqlite or postgres.\n');
        return 2;
      }
      dialect = d;
      dialectExplicit = true;
    } else if (arg === '--name' && argv[i + 1]) name = argv[++i]!.replace(/[^A-Za-z0-9_]+/g, '_');
    else if (arg === '--dir' && argv[i + 1]) dir = argv[++i]!;
    else if (arg === '--write') writeFiles = true;
    else if (arg === '--json') json = true;
  }
  if ((!fromPath && !fromDb) || !toPath) {
    err(`mistri migrate diff: --from (or --from-db) and --to are required. Usage: ${USAGE}\n`);
    return 2;
  }
  if (fromPath && fromDb) {
    err('mistri migrate diff: specify either --from or --from-db, not both.\n');
    return 2;
  }
  if (!existsSync(resolve(toPath))) {
    err('mistri migrate diff: --to schema file does not exist.\n');
    return 1;
  }
  let fromSql = '';
  if (fromDb) {
    try {
      const introspected = await introspectDatabaseToSql(fromDb, dialectExplicit ? dialect : undefined);
      fromSql = introspected.sql;
      if (!dialectExplicit) dialect = introspected.dialect;
    } catch (error) {
      err(`mistri migrate diff: failed to introspect --from-db: ${(error as Error).message}\n`);
      return 1;
    }
  } else {
    if (!existsSync(resolve(fromPath!))) {
      err('mistri migrate diff: --from schema file does not exist.\n');
      return 1;
    }
    fromSql = readFileSync(resolve(fromPath!), 'utf8');
  }

  const diff = diffDeclarativeSchemas(fromSql, readFileSync(resolve(toPath), 'utf8'), dialect);
  let written:
    | {
        readonly upFile: string;
        readonly downFile: string;
        readonly confFile?: string;
        readonly indexUpFile?: string;
        readonly indexDownFile?: string;
        readonly indexConfFile?: string;
      }
    | undefined;
  if (writeFiles && diff.hasChanges) {
    const outDir = resolve(dir);
    mkdirSync(outDir, { recursive: true });
    let ver = nextMigrationVersion(outDir);
    if (diff.ddlUpSql && diff.indexUpSql) {
      const upFile = join(outDir, `V${ver}__${name}.sql`);
      const downFile = join(outDir, `V${ver}__${name}.down.sql`);
      writeFileSync(upFile, diff.ddlUpSql, 'utf8');
      writeFileSync(downFile, diff.ddlDownSql, 'utf8');
      ver += 1;
      const indexUpFile = join(outDir, `V${ver}__${name}_indexes.sql`);
      const indexDownFile = join(outDir, `V${ver}__${name}_indexes.down.sql`);
      const indexConfFile = join(outDir, `V${ver}__${name}_indexes.sql.conf`);
      writeFileSync(indexUpFile, diff.indexUpSql, 'utf8');
      writeFileSync(indexDownFile, diff.indexDownSql, 'utf8');
      writeFileSync(indexConfFile, 'executeInTransaction=false\n', 'utf8');
      written = { upFile, downFile, indexUpFile, indexDownFile, indexConfFile };
    } else if (diff.indexUpSql) {
      const upFile = join(outDir, `V${ver}__${name}.sql`);
      const downFile = join(outDir, `V${ver}__${name}.down.sql`);
      const confFile = join(outDir, `V${ver}__${name}.sql.conf`);
      writeFileSync(upFile, diff.indexUpSql, 'utf8');
      writeFileSync(downFile, diff.indexDownSql, 'utf8');
      writeFileSync(confFile, 'executeInTransaction=false\n', 'utf8');
      written = { upFile, downFile, confFile };
    } else {
      const upFile = join(outDir, `V${ver}__${name}.sql`);
      const downFile = join(outDir, `V${ver}__${name}.down.sql`);
      writeFileSync(upFile, diff.ddlUpSql, 'utf8');
      writeFileSync(downFile, diff.ddlDownSql, 'utf8');
      written = { upFile, downFile };
    }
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
      const extras = [written.confFile, written.indexUpFile, written.indexConfFile].filter(Boolean);
      write(`\nWrote ${written.upFile} and ${written.downFile}${extras.length ? ` (+ ${extras.join(', ')})` : ''}\n`);
    }
  }
  const hasErrors = diff.lintFindings.some((f) => f.severity === 'error');
  return hasErrors ? 1 : 0;
}
