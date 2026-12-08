/**
 * `mistri data copy --from <sqlite> --to <pg>`: FK-topological batched data copier
 * with self-FK parent-first row ordering, PostgreSQL sequence sync, and trailing `ANALYZE`.
 */
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

interface PgClientLike {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<{ rows?: unknown[] }>;
  end(): Promise<void>;
}

const require = createRequire(import.meta.url);
function createPgClient(connectionString: string): PgClientLike {
  const mod = require('pg') as { Client: new (options: { connectionString: string }) => PgClientLike };
  return new mod.Client({ connectionString });
}

const USAGE = `mistri data copy --from <sqlite-path> --to <postgres-url|sqlite-path> [--batch-size <n>] [--truncate] [--json]`;

interface ForeignKeyEdge {
  readonly fromTable: string;
  readonly toTable: string;
  readonly fromColumn: string;
  readonly toColumn: string;
}

/**
 * Compute a parent-before-child topological ordering of tables given their FK edges.
 * Self-referencing FKs (`fromTable === toTable`) are ignored here and handled per-row by `orderSelfReferencingRows`.
 */
export function topologicalTableOrder(tables: readonly string[], foreignKeys: readonly ForeignKeyEdge[]): string[] {
  const tableSet = new Set(tables);
  const inDegree = new Map<string, number>();
  const children = new Map<string, Set<string>>();
  for (const t of tables) {
    inDegree.set(t, 0);
    children.set(t, new Set());
  }

  for (const fk of foreignKeys) {
    if (fk.fromTable === fk.toTable) continue;
    if (!tableSet.has(fk.fromTable) || !tableSet.has(fk.toTable)) continue;
    const kids = children.get(fk.toTable)!;
    if (!kids.has(fk.fromTable)) {
      kids.add(fk.fromTable);
      inDegree.set(fk.fromTable, (inDegree.get(fk.fromTable) ?? 0) + 1);
    }
  }

  const queue = [...tables].filter((t) => (inDegree.get(t) ?? 0) === 0).sort();
  const ordered: string[] = [];
  while (queue.length) {
    const next = queue.shift()!;
    ordered.push(next);
    const kids = [...(children.get(next) ?? [])].sort();
    for (const child of kids) {
      const deg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, deg);
      if (deg === 0) queue.push(child);
    }
    queue.sort();
  }

  /* Append any cyclic tables deterministically so copying still proceeds cleanly. */
  for (const t of tables) {
    if (!ordered.includes(t)) ordered.push(t);
  }
  return ordered;
}

/**
 * Order rows in a self-referencing table so parent rows are always inserted before child rows.
 */
export function orderSelfReferencingRows<R extends Record<string, unknown>>(
  rows: readonly R[],
  pkColumn: string,
  selfFkColumn: string,
): R[] {
  const byPk = new Map<string, R>();
  for (const row of rows) {
    const key = row[pkColumn];
    if (key !== null && key !== undefined) byPk.set(String(key), row);
  }

  const placed = new Set<R>();
  const ordered: R[] = [];
  let remaining = [...rows];

  /* Iteratively emit rows whose parent is null, outside the batch, or already placed. */
  while (remaining.length > 0) {
    const nextRemaining: R[] = [];
    let progress = false;
    for (const row of remaining) {
      const parentVal = row[selfFkColumn];
      const parentKey = parentVal === null || parentVal === undefined ? null : String(parentVal);
      const selfKey = row[pkColumn] === null || row[pkColumn] === undefined ? null : String(row[pkColumn]);
      const parentRow = parentKey !== null && parentKey !== selfKey ? byPk.get(parentKey) : undefined;
      if (!parentRow || placed.has(parentRow)) {
        placed.add(row);
        ordered.push(row);
        progress = true;
      } else {
        nextRemaining.push(row);
      }
    }
    if (!progress) {
      /* Break any cycle deterministically. */
      for (const row of nextRemaining) ordered.push(row);
      break;
    }
    remaining = nextRemaining;
  }
  return ordered;
}

const INTERNAL_SQLITE_TABLE = /^(?:sqlite_|_mistri_|mistri_migrations|schema_migrations)/i;

function qIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function readSqliteTopology(db: DatabaseSync) {
  const tables = (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{
      name: string;
    }>
  )
    .map((r) => r.name)
    .filter((name) => !INTERNAL_SQLITE_TABLE.test(name));

  const foreignKeys: ForeignKeyEdge[] = [];
  const pkByTable = new Map<string, string>();
  const selfFkByTable = new Map<string, string>();
  const colsByTable = new Map<string, string[]>();

  for (const table of tables) {
    const info = db.prepare(`PRAGMA table_info(${qIdent(table)})`).all() as Array<{ name: string; pk: number }>;
    colsByTable.set(
      table,
      info.map((c) => c.name),
    );
    const pk = info.find((c) => c.pk === 1)?.name;
    if (pk) pkByTable.set(table, pk);

    const fks = db.prepare(`PRAGMA foreign_key_list(${qIdent(table)})`).all() as Array<{
      table: string;
      from: string;
      to: string;
    }>;
    for (const fk of fks) {
      foreignKeys.push({ fromTable: table, toTable: fk.table, fromColumn: fk.from, toColumn: fk.to });
      if (fk.table === table && !selfFkByTable.has(table)) {
        selfFkByTable.set(table, fk.from);
      }
    }
  }

  return {
    orderedTables: topologicalTableOrder(tables, foreignKeys),
    pkByTable,
    selfFkByTable,
    colsByTable,
  };
}

interface DataCopySummary {
  readonly tablesCopied: readonly { readonly table: string; readonly rows: number }[];
  readonly totalRows: number;
  readonly analyzed: boolean;
}

/** Copy data from a SQLite file to a PostgreSQL URL (or SQLite destination file) in FK-topological batched order. */
export async function copySqliteData(options: {
  readonly from: string;
  readonly to: string;
  readonly batchSize?: number;
  readonly truncate?: boolean;
}): Promise<DataCopySummary> {
  const batchSize = Math.max(1, Math.min(5_000, Math.floor(options.batchSize ?? 500)));
  const srcPath = options.from.replace(/^(?:sqlite|file):(\/\/)?/i, '');
  const src = new DatabaseSync(srcPath, { readOnly: true });

  try {
    const { orderedTables, pkByTable, selfFkByTable, colsByTable } = readSqliteTopology(src);
    const isPg = /^postgres(?:ql)?:\/\//i.test(options.to);
    const tablesCopied: { table: string; rows: number }[] = [];
    let totalRows = 0;

    if (isPg) {
      const pg = createPgClient(options.to);
      await pg.connect();
      try {
        await pg.query('BEGIN');
        if (options.truncate && orderedTables.length) {
          const reversed = [...orderedTables].reverse().map(qIdent).join(', ');
          await pg.query(`TRUNCATE TABLE ${reversed} RESTART IDENTITY CASCADE`);
        }

        for (const table of orderedTables) {
          const cols = colsByTable.get(table) ?? [];
          if (!cols.length) continue;
          let rows = src.prepare(`SELECT * FROM ${qIdent(table)}`).all() as Array<Record<string, unknown>>;
          const pk = pkByTable.get(table);
          const selfFk = selfFkByTable.get(table);
          if (pk && selfFk && rows.length > 1) {
            rows = orderSelfReferencingRows(rows, pk, selfFk);
          }

          for (let offset = 0; offset < rows.length; offset += batchSize) {
            const slice = rows.slice(offset, offset + batchSize);
            const params: unknown[] = [];
            const tuples: string[] = [];
            for (const row of slice) {
              const placeholders: string[] = [];
              for (const col of cols) {
                params.push(row[col] ?? null);
                placeholders.push(`$${params.length}`);
              }
              tuples.push(`(${placeholders.join(', ')})`);
            }
            const colList = cols.map(qIdent).join(', ');
            await pg.query(`INSERT INTO ${qIdent(table)} (${colList}) VALUES ${tuples.join(', ')}`, params);
          }

          if (pk && rows.length > 0) {
            // Sync PostgreSQL serial/identity sequence when applicable.
            await pg
              .query(
                `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${qIdent(pk)}) FROM ${qIdent(table)}), 1), true)`,
                [table, pk],
              )
              .catch(() => {});
          }

          tablesCopied.push({ table, rows: rows.length });
          totalRows += rows.length;
        }

        await pg.query('COMMIT');
        await pg.query('ANALYZE');
        return { tablesCopied, totalRows, analyzed: true };
      } catch (err) {
        await pg.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        await pg.end();
      }
    }

    // SQLite -> SQLite target (useful for local migrations and deterministic tests)
    const dstPath = options.to.replace(/^(?:sqlite|file):(\/\/)?/i, '');
    const dst = new DatabaseSync(dstPath);
    try {
      dst.exec('PRAGMA foreign_keys = ON');
      dst.exec('BEGIN');
      if (options.truncate) {
        for (const table of [...orderedTables].reverse()) {
          dst.exec(`DELETE FROM ${qIdent(table)}`);
        }
      }
      for (const table of orderedTables) {
        const cols = colsByTable.get(table) ?? [];
        if (!cols.length) continue;
        let rows = src.prepare(`SELECT * FROM ${qIdent(table)}`).all() as Array<Record<string, unknown>>;
        const pk = pkByTable.get(table);
        const selfFk = selfFkByTable.get(table);
        if (pk && selfFk && rows.length > 1) {
          rows = orderSelfReferencingRows(rows, pk, selfFk);
        }
        const colList = cols.map(qIdent).join(', ');
        const placeholders = cols.map(() => '?').join(', ');
        const insert = dst.prepare(`INSERT INTO ${qIdent(table)} (${colList}) VALUES (${placeholders})`);
        for (const row of rows) {
          insert.run(...cols.map((c) => (row[c] ?? null) as never));
        }
        tablesCopied.push({ table, rows: rows.length });
        totalRows += rows.length;
      }
      dst.exec('COMMIT');
      dst.exec('ANALYZE');
      return { tablesCopied, totalRows, analyzed: true };
    } catch (err) {
      try {
        dst.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    } finally {
      dst.close();
    }
  } finally {
    src.close();
  }
}

export async function runDataCopyCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Promise<number> {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || (argv[0] === 'copy' && argv.includes('--help'))) {
    write(
      `${USAGE}\n\nCopy rows from a SQLite database into PostgreSQL (or SQLite) in FK-topological batches, ordering self-referencing rows parents-first and running ANALYZE.\n` +
        '  --from <path>       source SQLite database file\n' +
        '  --to <url|path>     destination PostgreSQL URL or SQLite database file\n' +
        '  --batch-size <n>    rows per batch (default: 500)\n' +
        '  --truncate          clear destination tables before copying\n' +
        '  --json              print JSON copy summary\n' +
        'Exit codes: 0 copied, 1 failed.',
    );
    return argv.length ? 0 : 1;
  }

  if (argv[0] !== 'copy') {
    console.error(`mistri data: unknown subcommand "${argv[0]}".\n${USAGE}`);
    return 1;
  }

  let from: string | undefined;
  let to: string | undefined;
  let batchSize = 500;
  let truncate = false;
  let json = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--truncate') {
      truncate = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--from' || arg === '--to' || arg === '--batch-size') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri data copy: ${arg} requires a value.\n${USAGE}`);
        return 1;
      }
      if (arg === '--from') from = val;
      else if (arg === '--to') to = val;
      else {
        batchSize = Number(val);
        if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
          console.error(`mistri data copy: --batch-size must be a positive integer.`);
          return 1;
        }
      }
      continue;
    }
    console.error(`mistri data copy: unknown option "${arg}".\n${USAGE}`);
    return 1;
  }

  if (!from || !to) {
    console.error(`mistri data copy: both --from and --to are required.\n${USAGE}`);
    return 1;
  }

  try {
    const summary = await copySqliteData({ from, to, batchSize, truncate });
    if (json) {
      write(JSON.stringify(summary, null, 2));
    } else {
      for (const entry of summary.tablesCopied) {
        write(`  ${entry.table}: ${entry.rows} row${entry.rows === 1 ? '' : 's'}`);
      }
      write(`Copied ${summary.totalRows} rows across ${summary.tablesCopied.length} tables and ran ANALYZE.`);
    }
    return 0;
  } catch (err) {
    console.error(`mistri data copy: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
