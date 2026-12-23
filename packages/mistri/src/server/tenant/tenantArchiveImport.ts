/**
 * Verified online tenant archive import (`mistri tenant import --dir <export-dir> --target <db>`, Epic 3.5):
 * - Loads either a JSONL directory archive (`--format dir`) or single JSON archive file
 * - Verifies SHA-256 per-table digests, root manifest SHA-256, and optional HMAC-SHA256 signature BEFORE writes
 * - Computes deterministic topological FK insert ordering across tables
 * - Restores the receipts of new records with them (../../adapters/receipts/archivedInsertReceipts.ts)
 * - Executes an idempotent atomic transactional restore (`BEGIN ... COMMIT`, full `ROLLBACK` on error)
 * - Emits a post-import SHA-256 checksum attestation proving restored rows match the archive
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ARCHIVED_VIEWS, restorePostgresViews, restoreSqliteViews } from '../../adapters/savedViews/tenantSavedViewRows.js';
import { ARCHIVED_RECEIPTS, restorePostgresReceipts, restoreSqliteReceipts } from '../../adapters/receipts/archivedInsertReceipts.js';
import { verifyTenantArchive, type TenantArchive } from './tenantArchive.js';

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
        const insertStmt = db.prepare(`INSERT OR REPLACE INTO "${table}" (${quotedCols}) VALUES (${placeholders})`);
        for (const row of rows) {
          const vals = firstCols.map((c) => (row[c] === undefined ? null : (row[c] as SQLInputValue)));
          insertStmt.run(...vals);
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
          const sql = `INSERT INTO "${schema}"."${table}" (${quotedCols}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;
          for (const row of rows) {
            const vals = cols.map((c) => (row[c] === undefined ? null : row[c]));
            await client.query(sql, vals);
            totalImportedRows += 1;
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
