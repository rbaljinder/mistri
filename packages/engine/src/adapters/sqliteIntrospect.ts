/**
 * SQLite catalog introspection and table profiling helpers extracted from
 * `sqlite.ts` (`SqliteAdapter.introspect` and `SqliteAdapter.profile`).
 */
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { ANSI_STYLE, type ColumnProfile, type ProfileLimits, type ProfileResult } from './adapter.js';
import { valueSafe } from './sqliteValues.js';
import { flagsFromDDL, vocabularyFromDDL } from '../shared/vocabulary.js';
import { columnKind, deleteRuleOf, type ColumnMeta, type DatabaseSchema, type ForeignKey, type TableMeta } from '../shared/schema.js';

interface SqliteTableRow {
  name: string;
  type: string;
  /** The original `CREATE TABLE`/`CREATE VIEW` text, kept verbatim. */
  sql: string | null;
}

interface SqliteColumnRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  /** `table_xinfo`'s: 0 a plain column, 1 a virtual table's hidden one, 2 and 3 generated (virtual, stored). */
  hidden: number;
}

/** A generated column, virtual (2) or stored (3): the database writes it from its expression. */
const generated = (column: SqliteColumnRow) => column.hidden === 2 || column.hidden === 3;

interface SqliteFkRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
  on_delete: string;
}

interface SqliteIndexRow {
  name: string;
  origin: string;
  unique?: number;
  partial?: number;
}

function indexesOf(db: DatabaseSync, table: string): SqliteIndexRow[] | undefined {
  try {
    return db.prepare(`PRAGMA index_list(${ANSI_STYLE.quote(table)})`).all() as unknown as SqliteIndexRow[];
  } catch {
    return undefined;
  }
}

function indexInfosOf(
  db: DatabaseSync,
  indexes: SqliteIndexRow[] | undefined,
): Map<string, Array<{ seqno: number; name: string | null }>> | undefined {
  if (!indexes?.length) return undefined;
  const infos = new Map<string, Array<{ seqno: number; name: string | null }>>();
  try {
    for (const index of indexes) {
      infos.set(
        index.name,
        db.prepare(`PRAGMA index_info(${ANSI_STYLE.quote(index.name)})`).all() as unknown as Array<{
          seqno: number;
          name: string | null;
        }>,
      );
    }
    return infos;
  } catch {
    return undefined;
  }
}

/**
 * The columns a unique index makes unique alone. `PRAGMA index_list`
 * reports UNIQUE constraints as the indexes SQLite made for them, so one
 * reading covers both; a partial index proves nothing about the rows it
 * leaves out, and an expression column has no name.
 */
function uniqueColumns(
  indexes: SqliteIndexRow[] | undefined,
  infos: Map<string, Array<{ seqno: number; name: string | null }>> | undefined,
): string[] {
  const unique = new Set<string>();
  if (!infos) return [];
  for (const index of indexes ?? []) {
    if (!index.unique || index.partial) continue;
    const info = infos.get(index.name);
    if (info && info.length === 1 && info[0].name) unique.add(info[0].name);
  }
  return [...unique];
}

/** The column pairs a unique index of exactly two named columns keeps
 * unique together, read as uniqueColumns reads one alone. */
function uniquePairs(
  indexes: SqliteIndexRow[] | undefined,
  infos: Map<string, Array<{ seqno: number; name: string | null }>> | undefined,
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  if (!infos) return pairs;
  for (const index of indexes ?? []) {
    if (!index.unique || index.partial) continue;
    const info = infos.get(index.name);
    if (info && info.length === 2 && info[0].name && info[1].name) pairs.push([info[0].name, info[1].name]);
  }
  return pairs;
}

/**
 * The columns an ORDER BY can lean on.
 *
 * `PRAGMA index_list` reports every index including the implicit ones
 * SQLite creates for UNIQUE and for a non-integer primary key; `index_info`
 * gives their columns in order and only the first of each is useful for
 * sorting.
 *
 * `INTEGER PRIMARY KEY` is special and has no index at all — it *is* the
 * rowid, so ordering by it is free — which is exactly the case a naive
 * index scan would report as unindexed and then refuse to sort by.
 */
function leadingIndexColumns(
  columns: ColumnMeta[],
  infos: Map<string, Array<{ seqno: number; name: string | null }>> | undefined,
): string[] {
  const leading = new Set<string>();

  const rowidAlias = columns.find((c) => c.identity);
  if (rowidAlias) leading.add(rowidAlias.name);

  if (infos) {
    for (const info of infos.values()) {
      const first = info.find((c) => c.seqno === 0)?.name;
      if (first) leading.add(first);
    }
  }

  return [...leading];
}

export function introspectSqliteDatabase(
  db: DatabaseSync,
  file: string,
  label: string,
  dialect: DatabaseSchema['dialect'],
): DatabaseSchema {
  const tableRows = db
    .prepare(
      `SELECT name, type, sql FROM sqlite_master
        WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'
        ORDER BY name`,
    )
    .all() as unknown as SqliteTableRow[];

  const tables: TableMeta[] = [];
  const foreignKeys: ForeignKey[] = [];

  /* Approximate rows, the way SQLite can afford them: sqlite_stat1 where
     ANALYZE has run — free, and as current as the last ANALYZE — and a
     COUNT(*) otherwise, which on a local file is a b-tree scan the once-
     per-open introspection can absorb. Views stay uncounted: counting one
     runs its query, and a view is allowed to be expensive. */
  const analyzed = new Map<string, number>();
  try {
    const stats = db.prepare('SELECT tbl, stat FROM sqlite_stat1 WHERE stat IS NOT NULL').all() as unknown as Array<{
      tbl: string;
      stat: string;
    }>;
    for (const s of stats) {
      // The first number of `stat` is the row estimate; a partial index
      // reports fewer, so the largest claim across indexes wins.
      const n = Number(String(s.stat).split(' ')[0]);
      if (Number.isFinite(n)) analyzed.set(s.tbl, Math.max(analyzed.get(s.tbl) ?? 0, n));
    }
  } catch {
    /* No sqlite_stat1 means no ANALYZE yet, not an error. */
  }
  /* A COUNT(*) per table is a full scan per table, on the synchronous
     driver, at connect and at every refresh: on a multi-gigabyte file that
     was seconds of the whole server frozen for a number the sidebar shows
     in grey. Above a quarter gigabyte the count is left unknown unless
     ANALYZE has run — sqlite_stat1 is read above and costs nothing. */
  let bigFile = false;
  try {
    bigFile = statSync(file).size > 256 * 1024 * 1024;
  } catch {
    /* An in-memory or unusual path: count as before. */
  }
  const approxRowsOf = (name: string, type: string): number | undefined => {
    if (type !== 'table') return undefined;
    const known = analyzed.get(name);
    if (known !== undefined) return known;
    if (bigFile) return undefined;
    try {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${ANSI_STYLE.quote(name)}`).get() as { n: number };
      return row.n;
    } catch {
      // A table the catalog lists can still refuse a scan (a broken
      // virtual table, say); no count beats no schema.
      return undefined;
    }
  };

  for (const t of tableRows) {
    /* table_xinfo, not table_info: table_info leaves out generated columns,
       so a table's computed figures were missing from every list and form.
       A virtual table's hidden columns (1) are its module's plumbing. */
    const cols = (db.prepare(`PRAGMA table_xinfo(${ANSI_STYLE.quote(t.name)})`).all() as unknown as SqliteColumnRow[]).filter(
      (c) => c.hidden !== 1,
    );
    const indexes = indexesOf(db, t.name);
    const pk = cols.filter((c) => c.pk > 0);
    // Rowid aliases have no primary-key index. This excludes WITHOUT ROWID
    // and the inline INTEGER PRIMARY KEY DESC exception without parsing DDL.
    const identity =
      t.type === 'table' && indexes && !indexes.some((i) => i.origin === 'pk') && pk.length === 1 && /^INTEGER$/i.test(pk[0].type.trim())
        ? pk[0].name
        : undefined;

    const fks = db.prepare(`PRAGMA foreign_key_list(${ANSI_STYLE.quote(t.name)})`).all() as unknown as SqliteFkRow[];

    /* PRAGMA returns one row per column of a composite key, grouped by `id`.
       Collapsing them here means the model never has to know that. */
    const byId = new Map<number, SqliteFkRow[]>();
    for (const fk of fks) {
      const list = byId.get(fk.id) ?? [];
      list.push(fk);
      byId.set(fk.id, list);
    }
    for (const [id, group] of byId) {
      const ordered = [...group].sort((a, b) => a.seq - b.seq);
      foreignKeys.push({
        name: `${t.name}_fk_${id}`,
        onDelete: deleteRuleOf(ordered[0].on_delete),
        from: { table: t.name, columns: ordered.map((f) => f.from) },
        // A null `to` means the FK targets the referenced table's primary
        // key implicitly, which SQLite allows and reports as null.
        to: {
          table: ordered[0].table,
          columns: ordered.map((f) => f.to ?? 'rowid'),
        },
      });
    }

    const refByColumn = new Map<string, { table: string; column: string }>();
    for (const [, group] of byId) {
      for (const f of group) {
        refByColumn.set(f.from, { table: f.table, column: f.to ?? 'rowid' });
      }
    }

    /* SQLite keeps the `CREATE TABLE` text it was given, checks and all, so
       the vocabulary is right there in the statement — no second query. */
    const vocabulary = t.sql
      ? vocabularyFromDDL(
          t.sql,
          cols.map((c) => c.name),
        )
      : new Map<string, string[]>();
    /* An integer a CHECK pins to 0 and 1 is SQLite's boolean. */
    const flags = t.sql
      ? flagsFromDDL(
          t.sql,
          cols.map((c) => c.name),
        )
      : new Set<string>();

    const untyped = t.type === 'view' ? '' : 'BLOB';
    const columns: ColumnMeta[] = cols.map((c) => ({
      name: c.name,
      type: c.type || untyped,
      nullable: c.notnull === 0 && c.name !== identity,
      primaryKey: c.pk > 0,
      references: refByColumn.get(c.name),
      default: c.dflt_value ?? undefined,
      identity: c.name === identity ? 'by-default' : undefined,
      // The database computes a generated column; nothing may write it.
      ...(generated(c) ? { writable: false } : {}),
      allowed: vocabulary.get(c.name),
      ...(flags.has(c.name) && columnKind(c.type) === 'number' ? { flag: true as const } : {}),
    }));

    const indexInfos = t.type === 'view' ? undefined : indexInfosOf(db, indexes);
    tables.push({
      name: t.name,
      schema: '',
      id: t.name,
      columns,
      approxRows: approxRowsOf(t.name, t.type),
      isView: t.type === 'view',
      /* AUTOINCREMENT is only in the statement: the catalog says nothing else about it. */
      ...(identity && !/\bAUTOINCREMENT\b/i.test(t.sql ?? '') ? { reusesKeys: true as const } : {}),
      indexed: t.type === 'view' ? [] : leadingIndexColumns(columns, indexInfos),
      ...(() => {
        const unique = t.type === 'view' ? [] : uniqueColumns(indexes, indexInfos);
        return unique.length ? { unique } : {};
      })(),
      ...(() => {
        const pairs = t.type === 'view' ? [] : uniquePairs(indexes, indexInfos);
        return pairs.length ? { uniquePairs: pairs } : {};
      })(),
    });
  }

  return {
    label,
    dialect,
    tables,
    foreignKeys,
    readAt: new Date().toISOString(),
  };
}

function compareSqliteValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  const rank = (v: unknown): number => {
    if (typeof v === 'number' || typeof v === 'bigint') return 1;
    if (typeof v === 'string') return 2;
    return 3;
  };
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) {
    if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : 1;
    const na = Number(a);
    const nb = Number(b);
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (ra === 2) return (a as string) < (b as string) ? -1 : 1;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function profileSqliteSampleSinglePass(db: DatabaseSync, from: string, meta: TableMeta): { basis: number; columns: ColumnProfile[] } {
  const q = (c: string) => ANSI_STYLE.quote(c);
  if (!meta.columns.length) {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${from}`).get() as { total?: number } | undefined;
    return { basis: Number(row?.total ?? 0), columns: [] };
  }

  const colNames = meta.columns.map((c) => c.name);
  const selectCols = colNames.map((name, i) => `${q(name)} AS c${i}`).join(', ');
  const stmt = db.prepare(`SELECT ${selectCols} FROM ${from}`);
  stmt.setReadBigInts(true);

  const states = meta.columns.map(() => ({
    nonNull: 0,
    min: undefined as unknown,
    max: undefined as unknown,
    counts: new Map<unknown, { value: unknown; count: number }>(),
  }));

  let basis = 0;
  for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
    basis += 1;
    for (let i = 0; i < states.length; i++) {
      const raw = row[`c${i}`];
      if (raw === null || raw === undefined) continue;
      const st = states[i]!;
      st.nonNull += 1;
      const val = valueSafe(raw);
      if (val === null || val === undefined) continue;
      if (st.min === undefined || compareSqliteValues(val, st.min) < 0) st.min = val;
      if (st.max === undefined || compareSqliteValues(val, st.max) > 0) st.max = val;
      const key =
        val instanceof Uint8Array
          ? `b:${Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64')}`
          : `${typeof val}:${String(val)}`;
      const entry = st.counts.get(key);
      if (entry) entry.count += 1;
      else st.counts.set(key, { value: val, count: 1 });
    }
  }

  const columns: ColumnProfile[] = meta.columns.map((c, i) => {
    const st = states[i]!;
    const distinct = st.counts.size;
    const profiled: ColumnProfile = {
      column: c.name,
      type: c.type,
      nullFrac: basis ? (basis - st.nonNull) / basis : 0,
      distinct,
      min: st.min,
      max: st.max,
    };
    if (st.nonNull > 0 && distinct < st.nonNull) {
      const top: Array<{ value: unknown; count: number }> = [];
      for (const entry of st.counts.values()) {
        if (top.length < 5) {
          top.push(entry);
          top.sort((a, b) => b.count - a.count || compareSqliteValues(a.value, b.value));
        } else {
          const worst = top[4]!;
          if (entry.count > worst.count || (entry.count === worst.count && compareSqliteValues(entry.value, worst.value) < 0)) {
            top[4] = entry;
            top.sort((a, b) => b.count - a.count || compareSqliteValues(a.value, b.value));
          }
        }
      }
      profiled.common = top.map((t) => ({ value: t.value, frac: t.count / basis }));
    }
    return profiled;
  });

  return { basis, columns };
}

export function profileSqliteTable(db: DatabaseSync, name: string, meta: TableMeta, limits?: ProfileLimits): ProfileResult {
  const q = (c: string) => ANSI_STYLE.quote(c);
  const scanAtMost = limits?.scanAtMost ?? 200_000;
  const sampleSize = limits?.sampleSize ?? 100_000;
  const started = performance.now();

  /* COUNT(*) walks an index, not the data pages — cheap enough to decide
     with, and the number the answer reports either way. */
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${q(name)}`).get() as { n: number }).n ?? 0);

  let from = q(name);
  let source: ProfileResult['source'] = 'scan';
  if (total > scanAtMost) {
    source = 'sample';
    const k = Math.max(2, Math.ceil(total / sampleSize));
    try {
      db.prepare(`SELECT rowid FROM ${q(name)} LIMIT 1`).get();
      /* Hashed, not bare `rowid % k`: data is allowed to be periodic —
         every tenth row null is a perfectly ordinary import — and a bare
         modulo resonates with exactly that, sampling only the pattern.
         Knuth's multiplicative constant scatters the rowids first, so the
         stride cannot alias with anything the rows themselves repeat. */
      from = `(SELECT * FROM ${q(name)} WHERE ((rowid * 2654435761) & 0x7fffffff) % ${k} = 0)`;
    } catch {
      from = `(SELECT * FROM ${q(name)} LIMIT ${sampleSize})`;
    }
    /* Materialize the sampled stream in one pass instead of re-scanning the
       full base table once for the summary plus once per non-unique column. */
    const { basis, columns } = profileSqliteSampleSinglePass(db, from, meta);
    return {
      table: name,
      rows: total,
      columns,
      source,
      sampled: basis,
      ms: Math.round(performance.now() - started),
    };
  }

  const aggs = meta.columns.map(
    (c, i) =>
      `COUNT(${q(c.name)}) AS n${i}, COUNT(DISTINCT ${q(c.name)}) AS d${i}, ` + `MIN(${q(c.name)}) AS mn${i}, MAX(${q(c.name)}) AS mx${i}`,
  );
  const profileStmt = db.prepare(`SELECT COUNT(*) AS total${aggs.length ? `, ${aggs.join(', ')}` : ''} FROM ${from}`);
  /* MIN/MAX over a 64-bit id column would throw on read without this;
     valueSafe normalises what comes back. */
  profileStmt.setReadBigInts(true);
  const row = profileStmt.get() as Record<string, unknown>;
  /* The denominator the fractions are honest against: the rows actually
     read, which is the whole table only when nothing was skipped. */
  const basis = Number(row.total ?? 0);

  const columns: ColumnProfile[] = meta.columns.map((c, i) => {
    const nonNull = Number(row[`n${i}`] ?? 0);
    const distinct = Number(row[`d${i}`] ?? 0);
    const profiled: ColumnProfile = {
      column: c.name,
      type: c.type,
      nullFrac: basis ? (basis - nonNull) / basis : 0,
      distinct,
      min: valueSafe(row[`mn${i}`]) ?? undefined,
      max: valueSafe(row[`mx${i}`]) ?? undefined,
    };
    // Only where a value provably repeats; a unique column's most common
    // value is noise.
    if (nonNull > 0 && distinct < nonNull) {
      const topStmt = db.prepare(
        `SELECT ${q(c.name)} AS v, COUNT(*) AS n FROM ${from} ` +
          `WHERE ${q(c.name)} IS NOT NULL GROUP BY ${q(c.name)} ORDER BY n DESC, v LIMIT 5`,
      );
      topStmt.setReadBigInts(true);
      const top = topStmt.all() as unknown as Array<{ v: unknown; n: number }>;
      profiled.common = top.map((t) => ({ value: valueSafe(t.v), frac: Number(t.n) / basis }));
    }
    return profiled;
  });

  return {
    table: name,
    rows: total,
    columns,
    source,
    ms: Math.round(performance.now() - started),
  };
}
