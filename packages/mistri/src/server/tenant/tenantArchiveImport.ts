/**
 * Verified online tenant archive import (`mistri tenant import --dir <export-dir> --target <db>`, Epic 3.5):
 * - Loads either a JSONL directory archive (`--format dir`) or single JSON archive file
 * - Verifies SHA-256 per-table digests, root manifest SHA-256, and optional HMAC-SHA256 signature BEFORE writes
 * - Computes deterministic topological FK insert ordering across tables
 * - Restores the receipts of new records with them (../../adapters/receipts/archivedInsertReceipts.ts)
 * - Executes an atomic transactional restore (`BEGIN ... COMMIT`, full `ROLLBACK` on error) that never writes over a
 *   row of the target: one that has a key of the archive's and is not that very row refuses the whole import, since it
 *   may be another tenant's. A row restored before is found as it is, so an import may be run again
 * - Emits a SHA-256 attestation of the archive's rows, and that the target holds at least as many
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ARCHIVED_VIEWS, restorePostgresViews, restoreSqliteViews } from '../../adapters/savedViews/tenantSavedViewRows.js';
import { ARCHIVED_RECEIPTS, restorePostgresReceipts, restoreSqliteReceipts } from '../../adapters/receipts/archivedInsertReceipts.js';
import { canonicalJson, verifyTenantArchive, type TenantArchive } from './tenantArchive.js';

interface ForeignKeyEdge {
  readonly fromTable: string;
  readonly toTable: string;
}

interface TenantImportTableAttestation {
  readonly table: string;
  readonly expectedRows: number;
  readonly importedRows: number;
  readonly verifiedRows: number;
  readonly expectedSha256: string;
  readonly actualSha256: string;
  readonly matched: boolean;
}

interface TenantArchiveImportResult {
  readonly ok: boolean;
  readonly app: string;
  readonly tenant: string;
  readonly tableOrder: readonly string[];
  readonly totalImportedRows: number;
  readonly rootSha256: string;
  readonly attestationSha256: string;
  readonly tables: readonly TenantImportTableAttestation[];
  /** Receipts of new records sent offline, restored with the rows; absent where the archive had none to keep. */
  readonly insertReceipts?: number;
  /** Lists of members' saved views restored, and those left out because the target database keeps none. */
  readonly savedViews?: number;
  readonly savedViewsLeftOut?: number;
  readonly error?: string;
}

/** Load a `TenantArchive` from either a single JSON file or a `--format dir` JSONL export directory. */
export function loadTenantArchiveFromPath(archivePath: string): TenantArchive {
  const abs = resolve(archivePath);
  if (!existsSync(abs)) throw new Error(`Tenant archive path does not exist: ${abs}`);
  const stat = statSync(abs);
  if (!stat.isDirectory()) {
    return JSON.parse(readFileSync(abs, 'utf8')) as TenantArchive;
  }
  const manifestFile = join(abs, 'manifest.json');
  if (!existsSync(manifestFile)) throw new Error(`Export directory "${abs}" is missing manifest.json.`);
  const rawManifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as TenantArchive['manifest'] & { format?: string };
  const { format: _ignoredFormat, ...manifest } = rawManifest;
  const files: Record<string, string> = {};
  for (const table of manifest.tables) {
    const safeName = table.name.replace(/[^A-Za-z0-9._-]/g, '_');
    const jsonlPath = join(abs, 'tables', `${safeName}.jsonl`);
    if (!existsSync(jsonlPath)) throw new Error(`Export directory "${abs}" is missing table file "${jsonlPath}".`);
    files[table.name] = readFileSync(jsonlPath, 'utf8');
  }
  return { manifest, files };
}

/**
 * Compute deterministic topological insert order so parent tables are inserted
 * before child tables referencing them via foreign keys.
 */
export function topologicalTableOrder(tables: readonly string[], foreignKeys: readonly ForeignKeyEdge[]): readonly string[] {
  const tableSet = new Set(tables);
  const deps = new Map<string, Set<string>>();
  for (const t of tables) deps.set(t, new Set());
  for (const fk of foreignKeys) {
    if (fk.fromTable === fk.toTable) continue;
    if (tableSet.has(fk.fromTable) && tableSet.has(fk.toTable)) {
      deps.get(fk.fromTable)!.add(fk.toTable);
    }
  }
  const ordered: string[] = [];
  const remaining = new Set(tables);
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((t) => {
        for (const dep of deps.get(t)!) if (remaining.has(dep)) return false;
        return true;
      })
      .sort();
    if (!ready.length) {
      // Break cycles deterministically in alphabetical order
      const next = [...remaining].sort()[0]!;
      ordered.push(next);
      remaining.delete(next);
      continue;
    }
    for (const t of ready) {
      ordered.push(t);
      remaining.delete(t);
    }
  }
  return Object.freeze(ordered);
}

const archivedRows = (archive: TenantArchive, table: string): Record<string, unknown>[] =>
  (archive.files[table] ?? '')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/* The App's own tables: receipts and saved views go to the stores that keep them, not to a table of this name. */
const businessTables = (archive: TenantArchive): string[] =>
  archive.manifest.tables.map((t) => t.name).filter((name) => name !== ARCHIVED_RECEIPTS && name !== ARCHIVED_VIEWS);

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/* An archive says bytes as base64 (tenantArchive.ts): a column of bytes gets them back as they were. */
function bytesOf(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const bytes = Buffer.from(value, 'base64');
  return bytes.toString('base64') === value ? bytes : value;
}

/** Whether the row found is the archive's, in every column the archive has of it. */
const sameRow = (row: Record<string, unknown>, found: Record<string, unknown> | undefined): boolean =>
  found !== undefined && canonicalJson(Object.fromEntries(Object.keys(row).map((col) => [col, found[col]]))) === canonicalJson(row);

/** Another row has this one's key, or a value only one row may have. Whose it is, an archive cannot tell. */
function taken(table: string, keys: readonly string[], row: Record<string, unknown>): Error {
  const key = keys.map((col) => `${col} ${JSON.stringify(row[col] ?? null)}`).join(', ');
  return new Error(
    `Table "${table}" already has a row in the way of one in the archive${key ? ` (${key})` : ''}, and it is not the same row: ` +
      "it may be another tenant's, or this tenant's, changed since the export. Nothing was imported. " +
      "Import into a database without it, or erase this tenant's rows there first (mistri tenant erase).",
  );
}

function canonicalRowLine(row: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) sorted[key] = row[key];
  return JSON.stringify(sorted);
}

/**
 * Verify a tenant archive (SHA-256 manifest + optional HMAC) and restore it atomically
 * in topological FK order into a SQLite target database with post-import checksum attestation.
 */
export function importTenantArchiveToSqlite(options: {
  readonly archivePath: string;
  readonly targetDbPath: string;
  readonly signingKey?: string;
  readonly previousSigningKey?: string;
  readonly expectedTenant?: string;
  readonly expectedApp?: string;
  readonly foreignKeys?: readonly ForeignKeyEdge[];
}): TenantArchiveImportResult {
  const archive = loadTenantArchiveFromPath(options.archivePath);
  const secrets = [options.signingKey, options.previousSigningKey].filter((s): s is string => Boolean(s));
  const verified = verifyTenantArchive(archive, {
    ...(secrets.length ? { signingSecrets: secrets, requireSignature: true } : {}),
  });
  const errors: string[] = [];
  if (!verified.ok) errors.push(verified.reason);
  if (options.expectedTenant && archive.manifest.tenant !== options.expectedTenant) {
    errors.push(`Expected tenant "${options.expectedTenant}", got "${archive.manifest.tenant}".`);
  }
  if (options.expectedApp && archive.manifest.app !== options.expectedApp) {
    errors.push(`Expected app "${options.expectedApp}", got "${archive.manifest.app}".`);
  }
  if (errors.length) {
    return Object.freeze({
      ok: false,
      app: archive.manifest.app,
      tenant: archive.manifest.tenant,
      tableOrder: Object.freeze([]),
      totalImportedRows: 0,
      rootSha256: archive.manifest.rootSha256,
      attestationSha256: '',
      tables: Object.freeze([]),
      error: `Archive verification failed: ${errors.join('; ')}`,
    });
  }

  const db = new DatabaseSync(options.targetDbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const tableNames = businessTables(archive);
    const fks: ForeignKeyEdge[] = [...(options.foreignKeys ?? [])];
    if (!fks.length) {
      for (const t of tableNames) {
        if (!SAFE_IDENT.test(t)) continue;
        const fkRows = db.prepare(`PRAGMA foreign_key_list("${t}")`).all() as Array<{ table: string }>;
        for (const fk of fkRows) {
          if (fk.table && tableNames.includes(fk.table)) fks.push({ fromTable: t, toTable: fk.table });
        }
      }
    }

    const order = topologicalTableOrder(tableNames, fks);
    const metaByName = new Map(archive.manifest.tables.map((t) => [t.name, t]));
    const parsedByTable = new Map<string, Record<string, unknown>[]>();
    for (const table of order) {
      if (!SAFE_IDENT.test(table)) throw new Error(`Unsafe table identifier "${table}" in tenant archive.`);
      parsedByTable.set(table, archivedRows(archive, table));
    }
    const receiptRows = archivedRows(archive, ARCHIVED_RECEIPTS);
    const receipts = restoreSqliteReceipts(db, receiptRows, archive.manifest.app, archive.manifest.tenant);
    const views = restoreSqliteViews(db, archivedRows(archive, ARCHIVED_VIEWS), archive.manifest.app, archive.manifest.tenant);

    let totalImportedRows = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of order) {
        const rows = parsedByTable.get(table) ?? [];
        if (!rows.length) continue;
        const firstCols = Object.keys(rows[0]!);
        for (const col of firstCols) {
          if (!SAFE_IDENT.test(col)) throw new Error(`Unsafe column identifier "${col}" in table "${table}".`);
        }
        const quotedCols = firstCols.map((c) => `"${c}"`).join(', ');
        const placeholders = firstCols.map(() => '?').join(', ');
        const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; type: string; pk: number }>;
        const binary = new Set(columns.filter((column) => /blob/i.test(column.type)).map((column) => column.name));
        const keyed = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
        const keys = keyed.map((column) => column.name);
        const bound = (row: Record<string, unknown>, col: string) =>
          (row[col] === undefined ? null : binary.has(col) ? bytesOf(row[col]) : row[col]) as SQLInputValue;
        const insertStmt = db.prepare(`INSERT INTO "${table}" (${quotedCols}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`);
        const found = (row: Record<string, unknown>): Record<string, unknown> | undefined => {
          if (!keys.length) return undefined;
          const where = keys.map((key) => `"${key}" = ?`).join(' AND ');
          const read = db.prepare(`SELECT ${quotedCols} FROM "${table}" WHERE ${where}`);
          read.setReadBigInts(true);
          const there = read.get(...keys.map((key) => bound(row, key)));
          if (!there) return undefined;
          // As the export reads it (tenantArchiveCollector.ts): a safe integer is a number.
          for (const [col, value] of Object.entries(there)) {
            if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) there[col] = Number(value);
          }
          return there;
        };
        for (const row of rows) {
          const { changes } = insertStmt.run(...firstCols.map((col) => bound(row, col)));
          if (!changes && !sameRow(row, found(row))) throw taken(table, keys, row);
          totalImportedRows += 1;
        }
      }
      receipts.write();
      views.write();
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* rollback best effort */
      }
      throw error;
    }

    // Post-import checksum attestation
    const attestations: TenantImportTableAttestation[] = [];
    const rootAttestHash = createHash('sha256');
    for (const table of order) {
      const meta = metaByName.get(table)!;
      const expectedRows = parsedByTable.get(table) ?? [];
      const actualContent = expectedRows.length ? `${expectedRows.map(canonicalRowLine).join('\n')}\n` : '';
      const actualSha256 = createHash('sha256').update(actualContent, 'utf8').digest('hex');
      const countRow = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number };
      const verifiedRows = Number(countRow.n ?? 0);
      const matched = actualSha256 === meta.sha256 && verifiedRows >= expectedRows.length;
      rootAttestHash.update(`${table}:${actualSha256}:${verifiedRows}\n`);
      attestations.push(
        Object.freeze({
          table,
          expectedRows: meta.rowCount,
          importedRows: expectedRows.length,
          verifiedRows,
          expectedSha256: meta.sha256,
          actualSha256,
          matched,
        }),
      );
    }

    return Object.freeze({
      ok: attestations.every((a) => a.matched),
      app: archive.manifest.app,
      tenant: archive.manifest.tenant,
      tableOrder: order,
      totalImportedRows,
      rootSha256: archive.manifest.rootSha256,
      attestationSha256: rootAttestHash.digest('hex'),
      tables: Object.freeze(attestations),
      ...(receipts.count ? { insertReceipts: receipts.count } : {}),
      ...(views.count ? { savedViews: views.count } : {}),
      ...(views.leftOut ? { savedViewsLeftOut: views.leftOut } : {}),
    });
  } catch (error) {
    return Object.freeze({
      ok: false,
      app: archive.manifest.app,
      tenant: archive.manifest.tenant,
      tableOrder: Object.freeze([]),
      totalImportedRows: 0,
      rootSha256: archive.manifest.rootSha256,
      attestationSha256: '',
      tables: Object.freeze([]),
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    db.close();
  }
}

/**
 * Verify a tenant archive (SHA-256 manifest + optional HMAC) and restore it atomically
 * in topological FK order into a PostgreSQL target database with post-import checksum attestation.
 */
export async function importTenantArchiveToPostgres(options: {
  readonly archivePath: string;
  readonly targetUrl: string;
  readonly schema?: string;
  readonly signingKey?: string;
  readonly previousSigningKey?: string;
  readonly expectedTenant?: string;
  readonly expectedApp?: string;
  readonly foreignKeys?: readonly ForeignKeyEdge[];
}): Promise<TenantArchiveImportResult> {
  const archive = loadTenantArchiveFromPath(options.archivePath);
  const secrets = [options.signingKey, options.previousSigningKey].filter((s): s is string => Boolean(s));
  const verified = verifyTenantArchive(archive, {
    ...(secrets.length ? { signingSecrets: secrets, requireSignature: true } : {}),
  });
  const errors: string[] = [];
  if (!verified.ok) errors.push(verified.reason);
  if (options.expectedTenant && archive.manifest.tenant !== options.expectedTenant) {
    errors.push(`Expected tenant "${options.expectedTenant}", got "${archive.manifest.tenant}".`);
  }
  if (options.expectedApp && archive.manifest.app !== options.expectedApp) {
    errors.push(`Expected app "${options.expectedApp}", got "${archive.manifest.app}".`);
  }
  if (errors.length) {
    return Object.freeze({
      ok: false,
      app: archive.manifest.app,
      tenant: archive.manifest.tenant,
      tableOrder: Object.freeze([]),
      totalImportedRows: 0,
      rootSha256: archive.manifest.rootSha256,
      attestationSha256: '',
      tables: Object.freeze([]),
      error: `Archive verification failed: ${errors.join('; ')}`,
    });
  }

  const schema = options.schema ?? 'public';
  if (!SAFE_IDENT.test(schema)) {
    return Object.freeze({
      ok: false,
      app: archive.manifest.app,
      tenant: archive.manifest.tenant,
      tableOrder: Object.freeze([]),
      totalImportedRows: 0,
      rootSha256: archive.manifest.rootSha256,
      attestationSha256: '',
      tables: Object.freeze([]),
      error: `Unsafe PostgreSQL schema identifier "${schema}".`,
    });
  }

  const { sharedPgConnections } = await import('@mistriwork/engine/adapters/postgresPool.js');
  const { SMALL_STORE_POOL } = await import('@mistriwork/engine/adapters/connectionBudget.js');
  const manager = sharedPgConnections(options.targetUrl, SMALL_STORE_POOL);
  try {
    return await manager.withWriteClient(async (client) => {
      const tableNames = businessTables(archive);
      const fks: ForeignKeyEdge[] = [...(options.foreignKeys ?? [])];
      if (!fks.length && tableNames.length) {
        const fkRes = await client.query(
          `SELECT tc.table_name AS from_table, ccu.table_name AS to_table
           FROM information_schema.table_constraints tc
           JOIN information_schema.constraint_column_usage ccu
             ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
           WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`,
          [schema],
        );
        for (const row of fkRes.rows as Array<{ from_table: string; to_table: string }>) {
          if (tableNames.includes(row.from_table) && tableNames.includes(row.to_table)) {
            fks.push({ fromTable: row.from_table, toTable: row.to_table });
          }
        }
      }

      const order = topologicalTableOrder(tableNames, fks);
      const metaByName = new Map(archive.manifest.tables.map((t) => [t.name, t]));
      const parsedByTable = new Map<string, Record<string, unknown>[]>();
      for (const table of order) {
        if (!SAFE_IDENT.test(table)) throw new Error(`Unsafe table identifier "${table}" in tenant archive.`);
        parsedByTable.set(table, archivedRows(archive, table));
      }
      const receiptRows = archivedRows(archive, ARCHIVED_RECEIPTS);
      const receipts = await restorePostgresReceipts(client, receiptRows, archive.manifest.app, archive.manifest.tenant);
      const views = await restorePostgresViews(
        client,
        archivedRows(archive, ARCHIVED_VIEWS),
        archive.manifest.app,
        archive.manifest.tenant,
      );

      let totalImportedRows = 0;
      await client.query('BEGIN');
      try {
        for (const table of order) {
          const rows = parsedByTable.get(table) ?? [];
          if (!rows.length) continue;
          const cols = Object.keys(rows[0]!);
          for (const col of cols) {
            if (!SAFE_IDENT.test(col)) throw new Error(`Unsafe column identifier "${col}" in table "${table}".`);
          }
          const quotedCols = cols.map((c) => `"${c}"`).join(', ');
          const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
          const sql = `INSERT INTO "${schema}"."${table}" (${quotedCols}) VALUES (${placeholders}) ON CONFLICT DO NOTHING RETURNING 1`;
          const described = await client.query(
            `SELECT a.attname AS name, a.atttypid = 'bytea'::regtype AS bytes,
                    a.atttypid IN ('json'::regtype, 'jsonb'::regtype) AS json, pg_get_serial_sequence($1, a.attname) AS counter,
                    array_position(i.indkey::int2[], a.attnum) AS key
             FROM pg_attribute a LEFT JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary
             WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY key`,
            [`"${schema}"."${table}"`],
          );
          const columns = described.rows as Array<{
            name: string;
            bytes: boolean;
            json: boolean;
            counter: string | null;
            key: number | null;
          }>;
          const binary = new Set(columns.filter((column) => column.bytes).map((column) => column.name));
          const json = new Set(columns.filter((column) => column.json).map((column) => column.name));
          const keys = columns.filter((column) => column.key !== null).map((column) => column.name);
          const bound = (row: Record<string, unknown>, col: string) => {
            if (row[col] === undefined) return null;
            // The driver sends a list as an SQL array, which a JSON column refuses.
            if (json.has(col) && Array.isArray(row[col])) return JSON.stringify(row[col]);
            return binary.has(col) ? bytesOf(row[col]) : row[col];
          };
          const found = async (row: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
            if (!keys.length) return undefined;
            const where = keys.map((key, at) => `"${key}" = $${at + 1}`).join(' AND ');
            const read = `SELECT ${quotedCols} FROM "${schema}"."${table}" WHERE ${where}`;
            const there = await client.query(
              read,
              keys.map((key) => bound(row, key)),
            );
            return there.rows[0] as Record<string, unknown> | undefined;
          };
          for (const row of rows) {
            const written = await client.query(
              sql,
              cols.map((col) => bound(row, col)),
            );
            if (!written.rows.length && !sameRow(row, await found(row))) throw taken(table, keys, row);
            totalImportedRows += 1;
          }
          // The keys came with the rows: move a column's counter past them, or the next new record is given one of them.
          for (const { name, counter } of columns) {
            if (!counter || !cols.includes(name)) continue;
            await client.query(
              `SELECT setval($1::regclass, kept.top) FROM (SELECT max("${name}") AS top FROM "${schema}"."${table}") kept
               WHERE kept.top > COALESCE((SELECT last_value FROM pg_sequences WHERE format('%I.%I', schemaname, sequencename)::regclass = $1::regclass), 0)`,
              [counter],
            );
          }
        }
        await receipts.write();
        await views.write();
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }

      const attestations: TenantImportTableAttestation[] = [];
      const rootAttestHash = createHash('sha256');
      for (const table of order) {
        const meta = metaByName.get(table)!;
        const expectedRows = parsedByTable.get(table) ?? [];
        const actualContent = expectedRows.length ? `${expectedRows.map(canonicalRowLine).join('\n')}\n` : '';
        const actualSha256 = createHash('sha256').update(actualContent, 'utf8').digest('hex');
        const countRes = await client.query(`SELECT COUNT(*)::int AS n FROM "${schema}"."${table}"`);
        const countRow = countRes.rows[0] as { n?: string | number } | undefined;
        const verifiedRows = Number(countRow?.n ?? 0);
        const matched = actualSha256 === meta.sha256 && verifiedRows >= expectedRows.length;
        rootAttestHash.update(`${table}:${actualSha256}:${verifiedRows}\n`);
        attestations.push(
          Object.freeze({
            table,
            expectedRows: meta.rowCount,
            importedRows: expectedRows.length,
            verifiedRows,
            expectedSha256: meta.sha256,
            actualSha256,
            matched,
          }),
        );
      }

      return Object.freeze({
        ok: attestations.every((a) => a.matched),
        app: archive.manifest.app,
        tenant: archive.manifest.tenant,
        tableOrder: order,
        totalImportedRows,
        rootSha256: archive.manifest.rootSha256,
        attestationSha256: rootAttestHash.digest('hex'),
        tables: Object.freeze(attestations),
        ...(receipts.count ? { insertReceipts: receipts.count } : {}),
        ...(views.count ? { savedViews: views.count } : {}),
        ...(views.leftOut ? { savedViewsLeftOut: views.leftOut } : {}),
      });
    });
  } catch (error) {
    return Object.freeze({
      ok: false,
      app: archive.manifest.app,
      tenant: archive.manifest.tenant,
      tableOrder: Object.freeze([]),
      totalImportedRows: 0,
      rootSha256: archive.manifest.rootSha256,
      attestationSha256: '',
      tables: Object.freeze([]),
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await manager.close();
  }
}
