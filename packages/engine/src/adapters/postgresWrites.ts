/**
 * Single-row write planning and execution for the Postgres adapter
 * (`updatePlan`, `updateNow`, `insertPlan`, `insertNow`, `removeNow`).
 * Kept beside `postgresBatchWrites.ts` so `postgres.ts` focuses on pool,
 * transaction lifecycle, and scoped read/write orchestration.
 */
import {
  POSTGRES_STYLE,
  Refusal,
  WriteConflict,
  buildWhere,
  isAtomicAdd,
  isConditionalExpected,
  refuseUpdateMatches,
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
import * as batchWrites from './postgresBatchWrites.js';
import { qualified, toJsonSafe } from './postgresValues.js';
import type { PgQuery } from './postgresPool.js';
import { supportsConcurrentQueries, type Located, type PgColumnRow } from './postgresCatalog.js';
import { RESERVED_SCHEMAS } from './reservedSql.js';

export interface PostgresWriteHost {
  assertTable(id: string, db?: PgQuery): Promise<Located>;
  columnsOf(schema: string, name: string, db?: PgQuery): Promise<PgColumnRow[]>;
  conn(): Promise<PgQuery>;
  count(table: string, filter: Filter): Promise<number>;
}

async function loadWriteTableMeta(
  host: PostgresWriteHost,
  table: string,
  read: PgQuery,
  viewRefusal: (id: string) => string,
  parallel: boolean,
): Promise<{ found: Located; id: string; meta: PgColumnRow[] }> {
  if (parallel) {
    const dot = table.indexOf('.');
    const schema = dot === -1 ? 'public' : table.slice(0, dot);
    const name = dot === -1 ? table : table.slice(dot + 1);
    if (RESERVED_SCHEMAS.includes(schema)) throw new Refusal('Reserved resources are runtime-only.');
    const [found, meta] = await Promise.all([host.assertTable(table, read), host.columnsOf(schema, name, read)]);
    const id = `${found.schema}.${found.name}`;
    if (found.isView) throw new Refusal(viewRefusal(id));
    return { found, id, meta };
  }
  const found = await host.assertTable(table, read);
  const id = `${found.schema}.${found.name}`;
  if (found.isView) throw new Refusal(viewRefusal(id));
  const meta = await host.columnsOf(found.schema, found.name, read);
  return { found, id, meta };
}

/** What `update` refuses before it writes, and the values it writes, coerced to their columns. */
export async function planPostgresUpdate(host: PostgresWriteHost, request: UpdateRequest, read: PgQuery, parallel = false) {
  /* Postgres updates through a simple view, and the update lands on the
     table underneath. Refused: what the editor showed and what changed are
     then two different objects. */
  const { found, id, meta } = await loadWriteTableMeta(
    host,
    request.table,
    read,
    (tableId) => `${tableId} is a view, so no single row can be identified.`,
    parallel,
  );
  const pk = meta.filter((c) => c.is_pk).map((c) => c.name);
  if (!pk.length) throw new Refusal(`${id} has no primary key, so no single row can be identified.`);

  const keyColumns = Object.keys(request.key);
  /* The key must be the whole primary key and nothing else. A partial key
     would let a two-column key match a whole group of rows, and extra
     columns would let the caller widen the match. */
  const same = keyColumns.length === pk.length && pk.every((c) => keyColumns.includes(c));
  if (!same) throw new Refusal(`Updating ${id} needs exactly its primary key (${pk.join(', ')}).`);

  const entries = Object.entries(request.values ?? {});
  if (!entries.length) throw new Refusal('Nothing to update.');

  const applied: Record<string, string | number | boolean | null> = {};
  const deltas: Record<string, number> = {};
  for (const [column, raw] of entries) {
    const declared = meta.find((c) => c.name === column);
    if (!declared) throw new Refusal(`${id} has no column called "${column}".`);
    if (pk.includes(column)) {
      // Editing a key in place silently repoints every row that referenced
      // it, or fails on the constraint. Neither belongs behind an editor.
      throw new Refusal(`"${column}" is part of the primary key and cannot be edited here.`);
    }
    if (isAtomicAdd(raw)) {
      const type = declared.written || declared.type || '';
      if (columnKind(type) !== 'number') {
        throw new Refusal(`Atomic add on "${column}" requires a numeric column (got ${type || 'untyped'}).`);
      }
      if (/int|serial/i.test(type) && !Number.isSafeInteger(raw.add)) {
        throw new Refusal(`Atomic add on integer column "${column}" requires a safe integer.`);
      }
      deltas[column] = raw.add;
      continue;
    }
    /* Coerced against the declared type, because everything typed into a
       text box arrives as a string — and Postgres, unlike SQLite, rejects
       "17901" for a numeric column rather than quietly taking it. */
    applied[column] = coerceForColumn(declared.written || declared.type || '', raw);
    if (applied[column] === null && declared.notnull) {
      throw new Refusal(`"${column}" is NOT NULL and cannot be emptied.`);
    }
  }

  return { found, meta, pk, applied, deltas };
}

export async function runPostgresUpdate(
  host: PostgresWriteHost,
  request: UpdateRequest,
  write: PgQuery,
  read?: PgQuery,
): Promise<UpdateResult> {
  const transactional = read !== undefined;
  read ??= await host.conn();
  const { found, meta, pk, applied, deltas } = await planPostgresUpdate(
    host,
    request,
    read,
    !transactional || supportsConcurrentQueries(read),
  );
  const id = `${found.schema}.${found.name}`;

  const filter: Filter = {
    groups: [pk.map((column) => ({ column, op: '=' as const, value: request.key[column] }))],
  };
  /* Outside a transaction the count runs first, on the read handle. Inside
     one the UPDATE's own row count is the check: the key is the whole
     primary key, so it matches one row or none, and a refusal rolls the
     transaction back. */
  const refuseMatches = (matches: number): never => refuseUpdateMatches(request, matches);
  const matches = transactional ? 1 : await host.count(id, filter);
  if (matches !== 1) refuseMatches(matches);

  /* The WHERE is built after the SET, so its placeholders continue the same
     numbering — `$1, $2` for the assignments, `$3…` for the key. Postgres
     numbers parameters rather than taking them in order, which is the one
     place this differs from the other two adapters. */
  const setParts: string[] = [];
  const setParams: unknown[] = [];
  for (const [c, v] of Object.entries(applied)) {
    setParams.push(v);
    setParts.push(`${POSTGRES_STYLE.quote(c)} = ${POSTGRES_STYLE.placeholder(setParams.length)}`);
  }
  const deltaCols = Object.keys(deltas);
  for (const c of deltaCols) {
    const q = POSTGRES_STYLE.quote(c);
    setParams.push(deltas[c]);
    setParts.push(`${q} = COALESCE(${q}, 0) + ${POSTGRES_STYLE.placeholder(setParams.length)}`);
  }
  const assignments = setParts.join(', ');
  const where = buildWhere(filter, POSTGRES_STYLE, setParams.length + 1);
  const guard = buildUpdateGuard(
    request,
    Object.fromEntries(meta.map((column) => [column.name, column.type])),
    POSTGRES_STYLE,
    'postgres',
    setParams.length + where.params.length + 1,
  );
  /* Inside a transaction the row comes back with the write, as insert's does: an App that validates the stored
     row after its save (appValidation.ts validateStoredPostImage) read it again, a round trip of its own between
     the UPDATE and the COMMIT. Outside one, return delta columns when atomic add is used so applied carries scalars. */
  const returning = transactional
    ? ` RETURNING ${batchWrites.returningColumns(meta)}`
    : deltaCols.length
      ? ` RETURNING ${deltaCols.map((c) => POSTGRES_STYLE.quote(c)).join(', ')}`
      : '';
  const text = `UPDATE ${qualified(found)} SET ${assignments}${where.text}${guard.text}${returning}`;
  const params = [...setParams, ...where.params, ...guard.params];

  const result = await write.query(text, params);
  const count = Number(result.rowCount ?? 0);
  if (count === 0 && isConditionalExpected(request.expected)) return { affected: 0, applied, sql: { text, params } };
  if (request.expected !== undefined && count === 0) throw new WriteConflict();
  if (transactional && count !== 1) refuseMatches(count);
  /* Postgres counts rows matched, not rows whose bytes changed, so saving a
     cell without changing its value still reports 1 — the editor would
     otherwise tell the user a successful write failed. */
  const returned = result.rows?.length === 1 ? (toJsonSafe(result.rows[0]) as Record<string, unknown>) : undefined;
  if (returned && deltaCols.length) {
    for (const c of deltaCols) {
      const val = returned[c];
      applied[c] = (val === undefined ? null : val) as string | number | boolean | null;
    }
  }
  const row = transactional ? returned : undefined;
  return { affected: count, applied, ...(row ? { row } : {}), sql: { text, params } };
}

/** What `insert` refuses before it writes, and the values it writes, coerced to their columns. */
export async function planPostgresInsert(host: PostgresWriteHost, request: InsertRequest, read: PgQuery, parallel = false) {
  const { found, id, meta } = await loadWriteTableMeta(
    host,
    request.table,
    read,
    (tableId) => `${tableId} is a view. Insert into the table underneath it.`,
    parallel,
  );
  const applied: Record<string, string | number | boolean | null> = {};
  for (const [column, raw] of Object.entries(request.values ?? {})) {
    const declared = meta.find((c) => c.name === column);
    if (!declared) throw new Refusal(`${id} has no column called "${column}".`);
    applied[column] = coerceForColumn(declared.written || declared.type || '', raw);
    if (applied[column] === null && declared.notnull) {
      throw new Refusal(`"${column}" is NOT NULL and cannot be null. Leave it out to use its default, if it has one.`);
    }
  }
  return { found, meta, applied };
}

export async function runPostgresInsert(
  host: PostgresWriteHost,
  request: InsertRequest,
  write: PgQuery,
  read?: PgQuery,
  scoped = false,
): Promise<InsertResult> {
  const transactional = read !== undefined;
  read ??= await host.conn();
  const { found, meta, applied } = await planPostgresInsert(host, request, read, !transactional || supportsConcurrentQueries(read));

  const columns = Object.keys(applied);
  const text =
    `INSERT INTO ${qualified(found)}` +
    (columns.length
      ? ` (${columns.map((c) => POSTGRES_STYLE.quote(c)).join(', ')}) VALUES (${columns.map((_, i) => POSTGRES_STYLE.placeholder(i + 1)).join(', ')})`
      : ' DEFAULT VALUES') +
    ` RETURNING ${batchWrites.returningColumns(meta)}`;
  const params = Object.values(applied);

  const result = await write.query(text, params);
  const row = result.rows[0] ? toJsonSafe(result.rows[0]) : undefined;

  const pk = meta.filter((c) => c.is_pk).map((c) => c.name);
  /* A scope re-reads the stored row by this key. A bytea key would come
     back as its "<n bytes>" label, which matches nothing and proves
     nothing; refuse rather than let a label stand in for the value. */
  if (
    scoped &&
    pk.some((column) => {
      const value = result.rows[0]?.[column];
      return !(typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)));
    })
  )
    throw new Refusal('The stored key cannot be checked in this row scope.');
  /* Read off the returned row rather than off what was sent: a key the
     database assigned is only knowable from what came back, and a key that
     was supplied comes back identical. */
  const key: Record<string, string | number> = {};
  if (row) for (const c of pk) key[c] = row[c] as string | number;

  return { key, row, applied, sql: { text, params } };
}

export async function runPostgresRemove(
  host: PostgresWriteHost,
  request: DeleteRequest,
  write: PgQuery,
  read?: PgQuery,
): Promise<DeleteResult> {
  const transactional = read !== undefined;
  read ??= await host.conn();
  const { found, id, meta } = await loadWriteTableMeta(
    host,
    request.table,
    read,
    (tableId) => `${tableId} is a view, so no single row can be identified.`,
    !transactional || supportsConcurrentQueries(read),
  );
  const pk = meta.filter((c) => c.is_pk).map((c) => c.name);
  if (!pk.length) throw new Refusal(`${id} has no primary key, so no single row can be identified.`);

  const keyColumns = Object.keys(request.key);
  const same = keyColumns.length === pk.length && pk.every((c) => keyColumns.includes(c));
  if (!same) throw new Refusal(`Deleting from ${id} needs exactly its primary key (${pk.join(', ')}).`);

  const filter: Filter = {
    groups: [pk.map((column) => ({ column, op: '=' as const, value: request.key[column] }))],
  };
  // As an update's: inside a transaction the DELETE's own count is the check.
  const refuseMatches = (matches: number): never => {
    throw new Refusal(
      `Refused: that key matches ${matches} rows, not 1. A delete is only allowed when it is certain which row it removes.`,
    );
  };
  const matches = transactional ? 1 : await host.count(id, filter);
  if (matches !== 1) refuseMatches(matches);

  const where = buildWhere(filter, POSTGRES_STYLE);
  const text = `DELETE FROM ${qualified(found)}${where.text}`;
  const result = await write.query(text, where.params);
  if (transactional && Number(result.rowCount ?? 0) !== 1) refuseMatches(Number(result.rowCount ?? 0));
  return { affected: Number(result.rowCount ?? 0), sql: { text, params: where.params } };
}
