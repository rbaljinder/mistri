/**
 * Opt-in write operations (`insert`, `update`, `remove`, `transaction`) for
 * SQL Server (`mssql://`, `sqlserver://`) using `@p1..@pN` parameters,
 * `OUTPUT INSERTED.*`, optimistic `expected` concurrency guards, and atomic
 * `{ add: number }` numeric deltas.
 */
import {
  MSSQL_STYLE,
  Refusal,
  WriteConflict,
  isAtomicAdd,
  type DeleteRequest,
  type DeleteResult,
  type InsertRequest,
  type InsertResult,
  type UpdateRequest,
  type UpdateResult,
  type WriteTransaction,
} from './adapter.js';
import type { DatabaseSchema, TableMeta } from '../shared/schema.js';
import { findTable } from '../shared/schema.js';
import { mssqlRowSafe, qualifiedMssql } from './mssqlIntrospect.js';

type MssqlWriteExec = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

function requireTable(schema: DatabaseSchema, tableId: string): TableMeta {
  const table = findTable(schema, tableId);
  if (!table) throw new Refusal(`No table called "${tableId}" in this SQL Server database.`);
  if (table.isView) throw new Refusal(`Cannot write to SQL Server view "${tableId}".`);
  return table;
}

function assertColumn(table: TableMeta, col: string): string {
  if (!table.columns.some((c) => c.name === col)) {
    throw new Refusal(`Unknown column "${col}" on table "${table.id}".`);
  }
  return MSSQL_STYLE.quote(col);
}

function buildKeyWhere(table: TableMeta, key: Record<string, unknown>, startIndex: number): { sql: string; params: unknown[] } {
  const entries = Object.entries(key);
  if (!entries.length) throw new Refusal('A write requires a non-empty key.');
  const clauses: string[] = [];
  const params: unknown[] = [];
  let idx = startIndex;
  for (const [col, val] of entries) {
    const qcol = assertColumn(table, col);
    if (val === null || val === undefined) {
      clauses.push(`${qcol} IS NULL`);
    } else {
      clauses.push(`${qcol} = ${MSSQL_STYLE.placeholder(idx++)}`);
      params.push(val);
    }
  }
  return { sql: clauses.join(' AND '), params };
}

function pickKey(table: TableMeta, row: Record<string, unknown>): Record<string, string | number> {
  const pkCols = table.columns.filter((c) => c.primaryKey).map((c) => c.name);
  const keys = pkCols.length ? pkCols : Object.keys(row).slice(0, 1);
  const out: Record<string, string | number> = {};
  for (const k of keys) {
    const v = row[k];
    if (typeof v === 'number' || typeof v === 'string') out[k] = v;
    else if (v !== null && v !== undefined) out[k] = String(v);
  }
  return out;
}

function toApplied(values: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === null || v === undefined) out[k] = null;
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (isAtomicAdd(v)) out[k] = v.add;
    else out[k] = String(v);
  }
  return out;
}

export async function runMssqlInsert(schema: DatabaseSchema, request: InsertRequest, exec: MssqlWriteExec): Promise<InsertResult> {
  const table = requireTable(schema, request.table);
  const rel = qualifiedMssql({ schema: table.schema ?? 'dbo', name: table.name });
  const entries = Object.entries(request.values ?? {});
  let sql: string;
  const params: unknown[] = [];
  if (!entries.length) {
    sql = `INSERT INTO ${rel} OUTPUT INSERTED.* DEFAULT VALUES`;
  } else {
    const cols = entries.map(([col]) => assertColumn(table, col));
    const phs = entries.map(([, val], i) => {
      params.push(val);
      return MSSQL_STYLE.placeholder(i + 1);
    });
    sql = `INSERT INTO ${rel} (${cols.join(', ')}) OUTPUT INSERTED.* VALUES (${phs.join(', ')})`;
  }
  const res = await exec(sql, params);
  const row = res.rows[0] ? mssqlRowSafe(res.rows[0]) : {};
  return { row, key: pickKey(table, row), applied: toApplied(request.values ?? {}), sql: { text: sql, params } };
}

export async function runMssqlUpdate(schema: DatabaseSchema, request: UpdateRequest, exec: MssqlWriteExec): Promise<UpdateResult> {
  const table = requireTable(schema, request.table);
  const rel = qualifiedMssql({ schema: table.schema ?? 'dbo', name: table.name });
  const entries = Object.entries(request.values ?? {});
  if (!entries.length) throw new Refusal('Update requires at least one column value.');

  const setClauses: string[] = [];
  const params: unknown[] = [];
  let idx = 1;
  for (const [col, val] of entries) {
    const qcol = assertColumn(table, col);
    if (isAtomicAdd(val)) {
      setClauses.push(`${qcol} = ${qcol} + ${MSSQL_STYLE.placeholder(idx++)}`);
      params.push(val.add);
    } else {
      setClauses.push(`${qcol} = ${MSSQL_STYLE.placeholder(idx++)}`);
      params.push(val);
    }
  }

  const keyWhere = buildKeyWhere(table, request.key, idx);
  params.push(...keyWhere.params);
  idx += keyWhere.params.length;

  const whereParts = [keyWhere.sql];
  if (request.expected && Object.keys(request.expected).length) {
    for (const [col, exp] of Object.entries(request.expected)) {
      const qcol = assertColumn(table, col);
      if (exp === null || exp === undefined) {
        whereParts.push(`${qcol} IS NULL`);
      } else {
        whereParts.push(`${qcol} = ${MSSQL_STYLE.placeholder(idx++)}`);
        params.push(exp);
      }
    }
  }

  const sql = `UPDATE ${rel} SET ${setClauses.join(', ')} OUTPUT INSERTED.* WHERE ${whereParts.join(' AND ')}`;
  const res = await exec(sql, params);
  if (!res.rows.length) {
    throw new WriteConflict();
  }
  const row = mssqlRowSafe(res.rows[0]!);
  return { affected: res.rows.length, row, applied: toApplied(request.values ?? {}), sql: { text: sql, params } };
}

export async function runMssqlRemove(schema: DatabaseSchema, request: DeleteRequest, exec: MssqlWriteExec): Promise<DeleteResult> {
  const table = requireTable(schema, request.table);
  const rel = qualifiedMssql({ schema: table.schema ?? 'dbo', name: table.name });
  const keyWhere = buildKeyWhere(table, request.key, 1);
  const sql = `DELETE FROM ${rel} OUTPUT DELETED.* WHERE ${keyWhere.sql}`;
  const res = await exec(sql, keyWhere.params);
  if (!res.rows.length) throw new WriteConflict();
  return { affected: res.rows.length, sql: { text: sql, params: keyWhere.params } };
}

interface MssqlTransactionLifecycle {
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export async function executeMssqlTransaction<T>(
  schema: DatabaseSchema,
  exec: MssqlWriteExec,
  run: (tx: WriteTransaction) => Promise<T>,
  lifecycle?: MssqlTransactionLifecycle,
): Promise<T> {
  if (lifecycle) await lifecycle.begin();
  else await exec('BEGIN TRANSACTION');
  let finished = false;
  const tx: WriteTransaction = {
    insert: (req) => runMssqlInsert(schema, req, exec),
    insertMany: async (requests) => {
      const out: InsertResult[] = [];
      for (const req of requests) out.push(await runMssqlInsert(schema, req, exec));
      return out;
    },
    update: (req) => runMssqlUpdate(schema, req, exec),
    remove: (req) => runMssqlRemove(schema, req, exec),
    query: async (req) => {
      const table = requireTable(schema, req.table);
      const rel = qualifiedMssql({ schema: table.schema ?? 'dbo', name: table.name });
      const cols = req.columns?.length ? req.columns.map((c) => assertColumn(table, c)).join(', ') : '*';
      const lim = Math.max(1, Math.min(1000, req.limit ?? 100));
      const sql = `SELECT TOP (${lim}) ${cols} FROM ${rel}`;
      const res = await exec(sql);
      const rows = res.rows.map((r) => mssqlRowSafe(r));
      return {
        columns: req.columns?.length ? [...req.columns] : table.columns.map((c) => c.name),
        rows,
        ms: 0,
        sql: { text: sql, params: [] },
      };
    },
    count: async (tableId) => {
      const table = requireTable(schema, tableId);
      const rel = qualifiedMssql({ schema: table.schema ?? 'dbo', name: table.name });
      const res = await exec(`SELECT COUNT(*) AS n FROM ${rel}`);
      return Number(res.rows[0]?.n ?? 0);
    },
  };
  try {
    const result = await run(tx);
    if (lifecycle) await lifecycle.commit();
    else await exec('COMMIT TRANSACTION');
    finished = true;
    return result;
  } catch (error) {
    if (!finished) {
      try {
        if (lifecycle) await lifecycle.rollback();
        else await exec('ROLLBACK TRANSACTION');
      } catch {
        /* Ignore rollback failure on dead socket. */
      }
    }
    throw error;
  }
}
