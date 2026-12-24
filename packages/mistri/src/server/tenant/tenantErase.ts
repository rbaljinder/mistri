/**
 * Auditable GDPR tenant erasure (`mistri tenant erase <tenant>`):
 * - Enforces tenant lifecycle safety (`suspended` or `closed`, unless `--force`)
 * - Computes reverse-FK topological deletion order (children before parents)
 * - Supports `--dry-run` preview without mutating any data
 * - Requires explicit confirmation (`confirm === tenantId`) before live deletion
 * - Deletes tenant-owned rows transactionally, and the receipts of its new records
 *   (../../adapters/receipts/insertReceipt.ts) and its members' saved views with them (+ optional comments & attachments)
 * - Emits a deterministic SHA-256 (and optional HMAC-SHA256 signed) erasure receipt
 */
import { createHash, createHmac } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sharedPgConnections } from '@mistriwork/engine/adapters/postgresPool.js';
import { SMALL_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { erasePostgresViews, eraseSqliteViews } from '../../adapters/savedViews/tenantSavedViewRows.js';
import { erasePostgresReceipts, eraseSqliteReceipts } from '../../adapters/receipts/storedInsertReceipts.js';
import type { ResourceOwnership } from './tenantOwnership.js';
import { TENANT_TABLES } from './tenantStoreContract.js';
import { topologicalTableOrder } from './tenantArchiveImport.js';

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

interface TenantEraseTableSummary {
  readonly table: string;
  readonly tenantColumn: string;
  readonly rowsMatched: number;
  readonly rowsDeleted: number;
}

interface TenantEraseReceipt {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly app: string;
  readonly tenant: string;
  readonly erasedAt: string;
  readonly statusChecked: string | null;
  readonly tableOrder: readonly string[];
  readonly tables: readonly TenantEraseTableSummary[];
  readonly commentsDeleted: number;
  readonly attachmentsDeleted: number;
  readonly totalRowsDeleted: number;
  /** Receipts of new records sent offline, erased with the rows (in a dry run, how many would be); absent where there were none. */
  readonly insertReceiptsDeleted?: number;
  /** Lists of saved views its members kept, erased with the rows; absent where there were none. */
  readonly savedViewsDeleted?: number;
  readonly receiptSha256: string;
  readonly signature?: {
    readonly algorithm: 'hmac-sha256';
    readonly keyId?: string;
    readonly value: string;
  };
  readonly error?: string;
}

interface EraseTenantOptions {
  readonly app: string;
  readonly tenantId: string;
  readonly ownership: Readonly<Record<string, ResourceOwnership>>;
  readonly resources?: Readonly<Record<string, string>>;
  readonly target: string;
  readonly schema?: string;
  readonly dryRun?: boolean;
  readonly confirm?: string;
  readonly force?: boolean;
  readonly includeComments?: boolean;
  readonly attachmentsDir?: string;
  readonly signingSecret?: string;
  readonly keyId?: string;
  readonly erasedAt?: Date | string;
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function computeReceiptHash(parts: {
  readonly app: string;
  readonly tenant: string;
  readonly erasedAt: string;
  readonly dryRun: boolean;
  readonly tables: readonly TenantEraseTableSummary[];
  readonly commentsDeleted: number;
  readonly attachmentsDeleted: number;
  readonly insertReceiptsDeleted?: number;
  readonly savedViewsDeleted?: number;
}): string {
  return createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
}

function signReceipt(receiptSha256: string, signingSecret?: string, keyId?: string) {
  if (!signingSecret) return undefined;
  return {
    algorithm: 'hmac-sha256' as const,
    ...(keyId ? { keyId } : {}),
    value: createHmac('sha256', signingSecret).update(receiptSha256, 'utf8').digest('hex'),
  };
}

function resolveTenantTables(
  ownership: Readonly<Record<string, ResourceOwnership>>,
  resources?: Readonly<Record<string, string>>,
): Array<{ readonly logical: string; readonly physical: string; readonly tenantColumn: string }> {
  const out: Array<{ readonly logical: string; readonly physical: string; readonly tenantColumn: string }> = [];
  for (const [logical, rule] of Object.entries(ownership)) {
    if (!rule || rule.kind !== 'tenant') continue;
    const physical = (resources?.[logical] ?? logical).split('.').pop()!;
    if (!SAFE_IDENT.test(physical) || !SAFE_IDENT.test(rule.column)) {
      throw new Error(`Unsafe SQL identifier for table "${physical}" or column "${rule.column}".`);
    }
    if (physical.toLowerCase().startsWith('__mistri_')) continue;
    out.push({ logical, physical, tenantColumn: rule.column });
  }
  return out;
}

function countAndDeleteAttachments(dir: string, tenantId: string, dryRun: boolean): number {
  const tenantDir = join(resolve(dir), tenantId);
  if (!existsSync(tenantDir) || !statSync(tenantDir).isDirectory()) return 0;
  let count = 0;
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else count += 1;
    }
  };
  walk(tenantDir);
  if (!dryRun) rmSync(tenantDir, { recursive: true, force: true });
  return count;
}

/**
 * Erase all tenant-owned data for `tenantId` in reverse-FK order on SQLite or PostgreSQL,
 * emitting a deterministic SHA-256 (and optional HMAC-signed) erasure receipt.
 */
export async function eraseTenantData(options: EraseTenantOptions): Promise<TenantEraseReceipt> {
  const dryRun = options.dryRun === true;
  const erasedAt =
    options.erasedAt instanceof Date
      ? options.erasedAt.toISOString()
      : typeof options.erasedAt === 'string'
        ? options.erasedAt
        : new Date().toISOString();

  if (!dryRun && options.confirm !== options.tenantId) {
    throw new Error(`Refusing to erase tenant "${options.tenantId}" without --confirm ${options.tenantId}.`);
  }

  const targets = resolveTenantTables(options.ownership, options.resources);
  const byPhysical = new Map(targets.map((t) => [t.physical, t]));
  const isPg = /^postgres(?:ql)?:\/\//i.test(options.target);

  if (!isPg) {
    const db = new DatabaseSync(options.target);
    try {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      let statusChecked: string | null = null;
      const tenantTableExists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(TENANT_TABLES.tenant);
      if (tenantTableExists) {
        const row = db.prepare(`SELECT status FROM ${runtimeTable('sqlite', TENANT_TABLES.tenant)} WHERE id = ?`).get(options.tenantId) as
          | { status?: string }
          | undefined;
        statusChecked = row?.status ?? null;
        if (statusChecked && statusChecked !== 'suspended' && statusChecked !== 'closed' && !options.force) {
          throw new Error(
            `Tenant "${options.tenantId}" has status "${statusChecked}". Suspend or close the tenant before erasing (or pass --force).`,
          );
        }
      }

      const fks: Array<{ fromTable: string; toTable: string }> = [];
      const physicalNames = targets.map((t) => t.physical);
      for (const t of physicalNames) {
        const rows = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(t)})`).all() as Array<{ table: string }>;
        for (const fk of rows) {
          if (fk.table && physicalNames.includes(fk.table)) fks.push({ fromTable: t, toTable: fk.table });
        }
      }
      // Reverse topological order: children deleted before parents.
      const deleteOrder = [...topologicalTableOrder(physicalNames, fks)].reverse();

      const summaries: TenantEraseTableSummary[] = [];
      let commentsDeleted = 0;
      let insertReceiptsDeleted = 0;
      let savedViewsDeleted = 0;
      const hasCommentsTable = Boolean(
        options.includeComments &&
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__mistri_record_comments'`).get(),
      );

      if (dryRun) {
        for (const physical of deleteOrder) {
          const spec = byPhysical.get(physical)!;
          const row = db
            .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(physical)} WHERE ${quoteIdent(spec.tenantColumn)} = ?`)
            .get(options.tenantId) as { n?: number } | undefined;
          summaries.push(
            Object.freeze({
              table: spec.logical,
              tenantColumn: spec.tenantColumn,
              rowsMatched: Number(row?.n ?? 0),
              rowsDeleted: 0,
            }),
          );
        }
        if (hasCommentsTable) {
          const c = db.prepare(`SELECT COUNT(*) AS n FROM "__mistri_record_comments" WHERE tenant_id = ?`).get(options.tenantId) as
            | { n?: number }
            | undefined;
          commentsDeleted = Number(c?.n ?? 0);
        }
        insertReceiptsDeleted = eraseSqliteReceipts(db, options.tenantId, true);
        savedViewsDeleted = eraseSqliteViews(db, options.tenantId, true);
      } else {
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const physical of deleteOrder) {
            const spec = byPhysical.get(physical)!;
            const countRow = db
              .prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(physical)} WHERE ${quoteIdent(spec.tenantColumn)} = ?`)
              .get(options.tenantId) as { n?: number } | undefined;
            const matched = Number(countRow?.n ?? 0);
            const info = db.prepare(`DELETE FROM ${quoteIdent(physical)} WHERE ${quoteIdent(spec.tenantColumn)} = ?`).run(options.tenantId);
            summaries.push(
              Object.freeze({
                table: spec.logical,
                tenantColumn: spec.tenantColumn,
                rowsMatched: matched,
                rowsDeleted: Number(info.changes ?? 0),
              }),
            );
          }
          if (hasCommentsTable) {
            const info = db.prepare(`DELETE FROM "__mistri_record_comments" WHERE tenant_id = ?`).run(options.tenantId);
            commentsDeleted = Number(info.changes ?? 0);
          }
          insertReceiptsDeleted = eraseSqliteReceipts(db, options.tenantId, false);
          savedViewsDeleted = eraseSqliteViews(db, options.tenantId, false);
          db.exec('COMMIT');
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            /* best effort */
          }
          throw error;
        }
      }

      const attachmentsDeleted = options.attachmentsDir ? countAndDeleteAttachments(options.attachmentsDir, options.tenantId, dryRun) : 0;
      const totalRowsDeleted = summaries.reduce((s, t) => s + t.rowsDeleted, 0);
      const receiptSha256 = computeReceiptHash({
        app: options.app,
        tenant: options.tenantId,
        erasedAt,
        dryRun,
        tables: summaries,
        commentsDeleted,
        attachmentsDeleted,
        ...(insertReceiptsDeleted ? { insertReceiptsDeleted } : {}),
        ...(savedViewsDeleted ? { savedViewsDeleted } : {}),
      });
      const signature = signReceipt(receiptSha256, options.signingSecret, options.keyId);
      return Object.freeze({
        ok: true,
        dryRun,
        app: options.app,
        tenant: options.tenantId,
        erasedAt,
        statusChecked,
        tableOrder: Object.freeze(deleteOrder.map((p) => byPhysical.get(p)!.logical)),
        tables: Object.freeze(summaries),
        commentsDeleted,
        attachmentsDeleted,
        totalRowsDeleted,
        ...(insertReceiptsDeleted ? { insertReceiptsDeleted } : {}),
        ...(savedViewsDeleted ? { savedViewsDeleted } : {}),
        receiptSha256,
        ...(signature ? { signature } : {}),
      });
    } finally {
      db.close();
    }
  }

  const schema = options.schema ?? 'public';
  if (!SAFE_IDENT.test(schema)) throw new Error(`Unsafe PostgreSQL schema identifier "${schema}".`);
  const manager = sharedPgConnections(options.target, SMALL_STORE_POOL);
  try {
    return await manager.withWriteClient(async (client) => {
      let statusChecked: string | null = null;
      const tenantTable = runtimeTable('postgres', TENANT_TABLES.tenant);
      // Asked for first, so a status that cannot be read stops the erasure instead of passing for a database with no tenant store.
      const tenantTableExists = (await client.query(`SELECT to_regclass($1) IS NOT NULL AS here`, [tenantTable])).rows[0]?.here === true;
      const statusRow = tenantTableExists
        ? ((await client.query(`SELECT status FROM ${tenantTable} WHERE id = $1`, [options.tenantId])).rows[0] as
            | { status?: string }
            | undefined)
        : undefined;
      if (statusRow?.status) {
        statusChecked = statusRow.status;
        if (statusChecked !== 'suspended' && statusChecked !== 'closed' && !options.force) {
          throw new Error(
            `Tenant "${options.tenantId}" has status "${statusChecked}". Suspend or close the tenant before erasing (or pass --force).`,
          );
        }
      }

      const physicalNames = targets.map((t) => t.physical);
      const fks: Array<{ fromTable: string; toTable: string }> = [];
      if (physicalNames.length) {
        const fkRes = await client.query(
          `SELECT tc.table_name AS from_table, ccu.table_name AS to_table
           FROM information_schema.table_constraints tc
           JOIN information_schema.constraint_column_usage ccu
             ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
           WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`,
          [schema],
        );
        for (const r of fkRes.rows as Array<{ from_table: string; to_table: string }>) {
          if (physicalNames.includes(r.from_table) && physicalNames.includes(r.to_table)) {
            fks.push({ fromTable: r.from_table, toTable: r.to_table });
          }
        }
      }
      const deleteOrder = [...topologicalTableOrder(physicalNames, fks)].reverse();
      const summaries: TenantEraseTableSummary[] = [];
      let commentsDeleted = 0;
      let insertReceiptsDeleted = 0;
      let savedViewsDeleted = 0;

      if (dryRun) {
        for (const physical of deleteOrder) {
          const spec = byPhysical.get(physical)!;
          const res = await client.query(
            `SELECT COUNT(*)::int AS n FROM ${quoteIdent(schema)}.${quoteIdent(physical)} WHERE ${quoteIdent(spec.tenantColumn)} = $1`,
            [options.tenantId],
          );
          const countRow = res.rows[0] as { n?: number | string } | undefined;
          summaries.push(
            Object.freeze({
              table: spec.logical,
              tenantColumn: spec.tenantColumn,
              rowsMatched: Number(countRow?.n ?? 0),
              rowsDeleted: 0,
            }),
          );
        }
        insertReceiptsDeleted = await erasePostgresReceipts(client, options.tenantId, true);
        savedViewsDeleted = await erasePostgresViews(client, options.tenantId, true);
      } else {
        await client.query('BEGIN');
        try {
          for (const physical of deleteOrder) {
            const spec = byPhysical.get(physical)!;
            const res = await client.query(
              `DELETE FROM ${quoteIdent(schema)}.${quoteIdent(physical)} WHERE ${quoteIdent(spec.tenantColumn)} = $1`,
              [options.tenantId],
            );
            const count = Number(res.rowCount ?? 0);
            summaries.push(
              Object.freeze({
                table: spec.logical,
                tenantColumn: spec.tenantColumn,
                rowsMatched: count,
                rowsDeleted: count,
              }),
            );
          }
          // Asked for first: a statement that fails here takes the transaction with it, and its COMMIT would erase nothing unsaid.
          if (
            options.includeComments &&
            (await client.query(`SELECT to_regclass('mistri.record_comments') IS NOT NULL AS here`)).rows[0]?.here === true
          ) {
            const cRes = await client.query(`DELETE FROM mistri.record_comments WHERE tenant_id = $1`, [options.tenantId]);
            commentsDeleted = Number(cRes.rowCount ?? 0);
          }
          insertReceiptsDeleted = await erasePostgresReceipts(client, options.tenantId, false);
          savedViewsDeleted = await erasePostgresViews(client, options.tenantId, false);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      }

      const attachmentsDeleted = options.attachmentsDir ? countAndDeleteAttachments(options.attachmentsDir, options.tenantId, dryRun) : 0;
      const totalRowsDeleted = summaries.reduce((s, t) => s + t.rowsDeleted, 0);
      const receiptSha256 = computeReceiptHash({
        app: options.app,
        tenant: options.tenantId,
        erasedAt,
        dryRun,
        tables: summaries,
        commentsDeleted,
        attachmentsDeleted,
        ...(insertReceiptsDeleted ? { insertReceiptsDeleted } : {}),
        ...(savedViewsDeleted ? { savedViewsDeleted } : {}),
      });
      const signature = signReceipt(receiptSha256, options.signingSecret, options.keyId);
      return Object.freeze({
        ok: true,
        dryRun,
        app: options.app,
        tenant: options.tenantId,
        erasedAt,
        statusChecked,
        tableOrder: Object.freeze(deleteOrder.map((p) => byPhysical.get(p)!.logical)),
        tables: Object.freeze(summaries),
        commentsDeleted,
        attachmentsDeleted,
        totalRowsDeleted,
        ...(insertReceiptsDeleted ? { insertReceiptsDeleted } : {}),
        ...(savedViewsDeleted ? { savedViewsDeleted } : {}),
        receiptSha256,
        ...(signature ? { signature } : {}),
      });
    });
  } finally {
    await manager.close();
  }
}
