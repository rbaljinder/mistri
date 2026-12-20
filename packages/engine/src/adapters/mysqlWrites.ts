/**
 * Single-row and batch write planning/execution for MySQL 8 / MariaDB
 * (`insert`, `insertMany`, `update`, `updateMany`, `remove`, `lockRecord`).
 *
 * MySQL 8 lacks `INSERT/UPDATE ... RETURNING` (whereas MariaDB 10.5+ supports it),
 * so inserted and updated rows are read back deterministically via `LAST_INSERT_ID()`
 * or the supplied primary key on the same connection.
 */
import {
  MYSQL_STYLE,
  Refusal,
  WriteConflict,
  buildWhere,
  isAtomicAdd,
  isConditionalExpected,
  recordLockFilter,
  refuseUpdateMatches,
  sameTable,
  type DeleteRequest,
  type DeleteResult,
  type Filter,
  type InsertRequest,
  type InsertResult,
  type UpdateRequest,
  type UpdateResult,
} from './adapter.js';
import { coerceForColumn, columnKind } from '../shared/schema.js';
import { buildUpdateGuard } from './scoped/updateGuard.js';
import type { MysqlQuery } from './mysqlPool.js';
import type { MysqlColumnRow, MysqlLocated } from './mysqlIntrospect.js';
import { mysqlRowSafe, qualifiedMysql } from './mysqlValues.js';

export interface MysqlWriteHost {
  assertTable(id: string, db?: MysqlQuery): Promise<MysqlLocated>;
  columnsOf(schema: string, name: string, db?: MysqlQuery): Promise<MysqlColumnRow[]>;
  count(table: string, filter?: Filter, limit?: number): Promise<number>;
  /** True on MariaDB 10.5+, enabling single-round-trip `INSERT ... RETURNING *`. */
  readonly supportsReturning?: boolean;
}

function normalizeMysqlParam(type: string, value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (/^json\b/i.test(type) && value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

function keyFromRow(pk: readonly string[], row: Record<string, unknown>): Record<string, string | number> {
  const key: Record<string, string | number> = {};
  for (const col of pk) {
    const val = row[col];
    if (typeof val === 'string' || typeof val === 'number') key[col] = val;
    else if (typeof val === 'bigint') key[col] = val.toString();
    else if (val !== null && val !== undefined) key[col] = String(val);
  }
  return key;
}

async function readRowByKey(
  db: MysqlQuery,
  located: MysqlLocated,
  pk: readonly string[],
  key: Record<string, string | number>,
): Promise<Record<string, unknown> | undefined> {
  const filter: Filter = {
    groups: [pk.map((column) => ({ column, op: '=' as const, value: key[column] }))],
  };
  const where = buildWhere(filter, MYSQL_STYLE);
  const res = await db.query(`SELECT * FROM ${qualifiedMysql(located)}${where.text} LIMIT 1`, where.params);
  return res.rows.length === 1 ? mysqlRowSafe(res.rows[0]!) : undefined;
}

/** Acquire a row-level `FOR UPDATE` fence inside an active MySQL write transaction. */
export async function runMysqlLockRecord(host: MysqlWriteHost, request: DeleteRequest, tx: MysqlQuery): Promise<void> {
  const found = await host.assertTable(request.table, tx);
  const id = `${found.schema}.${found.name}`;
  if (found.isView) throw new Refusal(`${id} is a view, so no single row can be locked.`);
  const meta = await host.columnsOf(found.schema, found.name, tx);
  const pk = meta.filter((c) => c.is_pk).map((c) => c.column_name);
  const filter = recordLockFilter(request, pk);
  const where = buildWhere(filter, MYSQL_STYLE);
  await tx.query(`SELECT ${pk.map(MYSQL_STYLE.quote).join(', ')} FROM ${qualifiedMysql(found)}${where.text} FOR UPDATE`, where.params);
}

/** Validate and plan an update against MySQL catalog metadata. */
async function planMysqlUpdate(host: MysqlWriteHost, request: UpdateRequest, db: MysqlQuery) {
  const found = await host.assertTable(request.table, db);
  const id = `${found.schema}.${found.name}`;
  if (found.isView) throw new Refusal(`${id} is a view, so no single row can be identified.`);

  const meta = await host.columnsOf(found.schema, found.name, db);
  const pk = meta.filter((c) => c.is_pk).map((c) => c.column_name);
  if (!pk.length) throw new Refusal(`${id} has no primary key, so no single row can be identified.`);

  const keyColumns = Object.keys(request.key);
  const same = keyColumns.length === pk.length && pk.every((c) => keyColumns.includes(c));
  if (!same) throw new Refusal(`Updating ${id} needs exactly its primary key (${pk.join(', ')}).`);

  const entries = Object.entries(request.values ?? {});
  if (!entries.length) throw new Refusal('Nothing to update.');

  const applied: Record<string, string | number | boolean | null> = {};
  const deltas: Record<string, number> = {};
  for (const [column, raw] of entries) {
    const declared = meta.find((c) => c.column_name === column);
    if (!declared) throw new Refusal(`${id} has no column called "${column}".`);
    if (pk.includes(column)) throw new Refusal(`"${column}" is part of the primary key and cannot be edited here.`);
    if (/\bgenerated\b/i.test(declared.extra)) throw new Refusal(`"${column}" is a generated column and cannot be edited.`);

    const colType = declared.column_type || declared.data_type || '';
    if (isAtomicAdd(raw)) {
      if (columnKind(colType) !== 'number') {
        throw new Refusal(`Atomic add on "${column}" requires a numeric column (got ${colType || 'untyped'}).`);
      }
      if (/int|year/i.test(colType) && !Number.isSafeInteger(raw.add)) {
        throw new Refusal(`Atomic add on integer column "${column}" requires a safe integer.`);
      }
      deltas[column] = raw.add;
      continue;
    }
    const coerced = coerceForColumn(colType, raw);
    if (coerced === null && declared.is_nullable.toUpperCase() === 'NO') {
      throw new Refusal(`"${column}" is NOT NULL and cannot be emptied.`);
    }
    applied[column] = coerced;
  }

  return { found, meta, pk, applied, deltas };
}

export async function runMysqlUpdate(
  host: MysqlWriteHost,
  request: UpdateRequest,
  write: MysqlQuery,
  transactional: boolean,
): Promise<UpdateResult> {
  const { found, meta, pk, applied, deltas } = await planMysqlUpdate(host, request, write);
  const id = `${found.schema}.${found.name}`;
  const filter: Filter = {
    groups: [pk.map((column) => ({ column, op: '=' as const, value: request.key[column] }))],
  };

  if (!transactional) {
    const matches = await host.count(id, filter);
    if (matches !== 1) refuseUpdateMatches(request, matches);
  }

  const setParts: string[] = [];
  const setParams: unknown[] = [];
  for (const [col, val] of Object.entries(applied)) {
    const declared = meta.find((c) => c.column_name === col)!;
    setParams.push(normalizeMysqlParam(declared.column_type || declared.data_type, val));
    setParts.push(`${MYSQL_STYLE.quote(col)} = ?`);
  }
  const deltaCols = Object.keys(deltas);
  for (const col of deltaCols) {
    const q = MYSQL_STYLE.quote(col);
    setParams.push(deltas[col]);
    setParts.push(`${q} = COALESCE(${q}, 0) + ?`);
  }

  const where = buildWhere(filter, MYSQL_STYLE, setParams.length + 1);
  const guard = buildUpdateGuard(
    request,
    Object.fromEntries(meta.map((c) => [c.column_name, c.column_type || c.data_type])),
    MYSQL_STYLE,
    'mysql',
    setParams.length + where.params.length + 1,
  );

  const text = `UPDATE ${qualifiedMysql(found)} SET ${setParts.join(', ')}${where.text}${guard.text}`;
  const params = [...setParams, ...where.params, ...guard.params];
  const result = await write.query(text, params);
  const count = Number(result.affectedRows ?? 0);

  if (count === 0 && isConditionalExpected(request.expected)) {
    return { affected: 0, applied, sql: { text, params } };
  }
  if (request.expected !== undefined && count === 0) throw new WriteConflict();
  if (transactional && count !== 1) refuseUpdateMatches(request, count);

  const row = transactional || deltaCols.length ? await readRowByKey(write, found, pk, request.key) : undefined;
  const finalApplied: Record<string, string | number | boolean | null> = { ...applied };
  if (row && deltaCols.length) {
    for (const col of deltaCols) {
      const value = row[col];
      if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        finalApplied[col] = value;
      }
    }
  }

  return {
    affected: count,
    applied: finalApplied,
    ...(row ? { row } : {}),
    sql: { text, params },
  };
}

export async function runMysqlInsert(host: MysqlWriteHost, request: InsertRequest, write: MysqlQuery): Promise<InsertResult> {
  const found = await host.assertTable(request.table, write);
  const id = `${found.schema}.${found.name}`;
  if (found.isView) throw new Refusal(`${id} is a view and cannot accept inserts.`);

  const meta = await host.columnsOf(found.schema, found.name, write);
  const pk = meta.filter((c) => c.is_pk).map((c) => c.column_name);
  const entries = Object.entries(request.values ?? {});

  const applied: Record<string, string | number | boolean | null> = {};
  const cols: string[] = [];
  const params: unknown[] = [];

  for (const [column, raw] of entries) {
    const declared = meta.find((c) => c.column_name === column);
    if (!declared) throw new Refusal(`${id} has no column called "${column}".`);
    if (/\bgenerated\b/i.test(declared.extra)) throw new Refusal(`"${column}" is a generated column and cannot be inserted.`);
    const colType = declared.column_type || declared.data_type || '';
    const coerced = coerceForColumn(colType, raw);
    if (coerced === null && declared.is_nullable.toUpperCase() === 'NO') {
      throw new Refusal(`"${column}" is NOT NULL and cannot be emptied.`);
    }
    applied[column] = coerced;
    cols.push(MYSQL_STYLE.quote(column));
    params.push(normalizeMysqlParam(colType, coerced));
  }

  const returningClause = host.supportsReturning ? ' RETURNING *' : '';
  const text =
    (cols.length
      ? `INSERT INTO ${qualifiedMysql(found)} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
      : `INSERT INTO ${qualifiedMysql(found)} () VALUES ()`) + returningClause;

  const result = await write.query(text, params);

  // MariaDB 10.5+ returns the inserted row directly in one round trip.
  if (host.supportsReturning && result.rows.length > 0) {
    const row = mysqlRowSafe(result.rows[0]!);
    const key = keyFromRow(pk, row);
    return { key, row, applied, sql: { text, params } };
  }

  // Resolve primary key: explicit values first, or LAST_INSERT_ID() for single auto_increment PK.
  const key: Record<string, string | number> = {};
  const autoPk = pk.length === 1 ? meta.find((c) => c.column_name === pk[0] && /\bauto_increment\b/i.test(c.extra)) : undefined;
  let hasFullKey = pk.length > 0;
  for (const col of pk) {
    const val = applied[col];
    if (typeof val === 'string' || typeof val === 'number') {
      key[col] = val;
    } else if (autoPk && col === autoPk.column_name && result.insertId !== undefined && result.insertId !== 0 && result.insertId !== '0') {
      const idVal = result.insertId;
      key[col] = typeof idVal === 'bigint' ? idVal.toString() : idVal;
    } else {
      hasFullKey = false;
    }
  }

  let row: Record<string, unknown> | undefined;
  if (hasFullKey) {
    row = await readRowByKey(write, found, pk, key);
    if (row) Object.assign(key, keyFromRow(pk, row));
  }

  return {
    key,
    ...(row ? { row } : {}),
    applied,
    sql: { text, params },
  };
}

export async function runMysqlInsertMany(
  host: MysqlWriteHost,
  requests: readonly InsertRequest[],
  write: MysqlQuery,
): Promise<InsertResult[]> {
  if (!requests.length) return [];
  sameTable(requests.map((r) => r.table));
  if (requests.length >= 2) {
    const batched = await tryMysqlBatchInsert(host, requests, write);
    if (batched) return batched;
  }
  const results: InsertResult[] = [];
  for (const request of requests) {
    results.push(await runMysqlInsert(host, request, write));
  }
  return results;
}

async function tryMysqlBatchInsert(
  host: MysqlWriteHost,
  requests: readonly InsertRequest[],
  write: MysqlQuery,
): Promise<InsertResult[] | undefined> {
  const firstCols = Object.keys(requests[0]?.values ?? {});
  if (!firstCols.length) return undefined;
  for (let i = 1; i < requests.length; i++) {
    const keys = Object.keys(requests[i]?.values ?? {});
    if (keys.length !== firstCols.length) return undefined;
    for (let j = 0; j < firstCols.length; j++) {
      if (keys[j] !== firstCols[j]) return undefined;
    }
  }

  const found = await host.assertTable(requests[0]!.table, write);
  const id = `${found.schema}.${found.name}`;
  if (found.isView) throw new Refusal(`${id} is a view and cannot accept inserts.`);
  const meta = await host.columnsOf(found.schema, found.name, write);
  const pk = meta.filter((c) => c.is_pk).map((c) => c.column_name);
  const colMeta = firstCols.map((column) => {
    const declared = meta.find((c) => c.column_name === column);
    if (!declared) throw new Refusal(`${id} has no column called "${column}".`);
    if (/\bgenerated\b/i.test(declared.extra)) throw new Refusal(`"${column}" is a generated column and cannot be inserted.`);
    return declared;
  });

  // On MySQL 8 without RETURNING, only batch when all PK columns are explicitly provided
  // (or the table has no PK) so row keys are deterministic regardless of auto_increment_increment.
  const hasExplicitPk = pk.every((col) => firstCols.includes(col));
  if (!host.supportsReturning && !hasExplicitPk) return undefined;

  const prepared = requests.map((req) => {
    const applied: Record<string, string | number | boolean | null> = {};
    const values: unknown[] = [];
    for (let j = 0; j < firstCols.length; j++) {
      const col = firstCols[j]!;
      const declared = colMeta[j]!;
      const colType = declared.column_type || declared.data_type || '';
      const coerced = coerceForColumn(colType, req.values[col]);
      if (coerced === null && declared.is_nullable.toUpperCase() === 'NO') {
        throw new Refusal(`"${col}" is NOT NULL and cannot be emptied.`);
      }
      applied[col] = coerced;
      values.push(normalizeMysqlParam(colType, coerced));
    }
    return { applied, values };
  });

  const quotedCols = firstCols.map((c) => MYSQL_STYLE.quote(c)).join(', ');
  const rowPlaceholder = `(${firstCols.map(() => '?').join(', ')})`;
  const chunkSize = Math.max(1, Math.min(500, Math.floor(60_000 / firstCols.length)));
  const returningClause = host.supportsReturning ? ' RETURNING *' : '';
  const results: InsertResult[] = [];

  for (let start = 0; start < prepared.length; start += chunkSize) {
    const slice = prepared.slice(start, start + chunkSize);
    const params: unknown[] = [];
    const valueTuples: string[] = [];
    for (const item of slice) {
      valueTuples.push(rowPlaceholder);
      params.push(...item.values);
    }
    const text = `INSERT INTO ${qualifiedMysql(found)} (${quotedCols}) VALUES ${valueTuples.join(', ')}${returningClause}`;
    const res = await write.query(text, params);

    if (host.supportsReturning && res.rows.length === slice.length) {
      for (let i = 0; i < slice.length; i++) {
        const row = mysqlRowSafe(res.rows[i]!);
        results.push({ key: keyFromRow(pk, row), row, applied: slice[i]!.applied, sql: { text, params } });
      }
      continue;
    }

    // Read back inserted rows by explicit primary keys in a single batch query when single-column PK.
    const rowByKey = new Map<string, Record<string, unknown>>();
    if (pk.length === 1) {
      const pkCol = pk[0]!;
      const pkVals = slice.map((s) => s.applied[pkCol]).filter((v) => v !== null && v !== undefined);
      if (pkVals.length === slice.length) {
        const readRes = await write.query(
          `SELECT * FROM ${qualifiedMysql(found)} WHERE ${MYSQL_STYLE.quote(pkCol)} IN (${pkVals.map(() => '?').join(', ')})`,
          pkVals,
        );
        for (const r of readRes.rows) {
          const safe = mysqlRowSafe(r);
          rowByKey.set(String(safe[pkCol]), safe);
        }
      }
    }

    for (const item of slice) {
      const key = keyFromRow(pk, item.applied);
      const row =
        pk.length === 1
          ? rowByKey.get(String(item.applied[pk[0]!]))
          : pk.length > 1
            ? await readRowByKey(write, found, pk, key)
            : undefined;
      if (row) Object.assign(key, keyFromRow(pk, row));
      results.push({ key, ...(row ? { row } : {}), applied: item.applied, sql: { text, params } });
    }
  }
  return results;
}

export async function runMysqlUpdateMany(
  host: MysqlWriteHost,
  requests: readonly UpdateRequest[],
  write: MysqlQuery,
): Promise<UpdateResult[]> {
  if (!requests.length) return [];
  sameTable(requests.map((r) => r.table));
  const results: UpdateResult[] = [];
  for (const request of requests) {
    results.push(await runMysqlUpdate(host, request, write, true));
  }
  return results;
}

export async function runMysqlRemove(
  host: MysqlWriteHost,
  request: DeleteRequest,
  write: MysqlQuery,
  transactional: boolean,
): Promise<DeleteResult> {
  const found = await host.assertTable(request.table, write);
  const id = `${found.schema}.${found.name}`;
  if (found.isView) throw new Refusal(`${id} is a view and cannot have rows deleted.`);

  const meta = await host.columnsOf(found.schema, found.name, write);
  const pk = meta.filter((c) => c.is_pk).map((c) => c.column_name);
  if (!pk.length) throw new Refusal(`${id} has no primary key, so no single row can be identified.`);

  const keyColumns = Object.keys(request.key);
  const same = keyColumns.length === pk.length && pk.every((c) => keyColumns.includes(c));
  if (!same) throw new Refusal(`Deleting from ${id} needs exactly its primary key (${pk.join(', ')}).`);

  const filter: Filter = {
    groups: [pk.map((column) => ({ column, op: '=' as const, value: request.key[column] }))],
  };

  if (!transactional) {
    const matches = await host.count(id, filter);
    if (matches !== 1) {
      throw new Refusal(
        `Refused: that key matches ${matches} rows, not 1. A delete is only allowed when it is certain which row it removes.`,
      );
    }
  }

  const where = buildWhere(filter, MYSQL_STYLE);
  const text = `DELETE FROM ${qualifiedMysql(found)}${where.text}`;
  const result = await write.query(text, where.params);
  const affected = Number(result.affectedRows ?? 0);
  if (transactional && affected !== 1) {
    throw new Refusal(
      `Refused: that key matches ${affected} rows, not 1. A delete is only allowed when it is certain which row it removes.`,
    );
  }
  return { affected, sql: { text, params: where.params } };
}
