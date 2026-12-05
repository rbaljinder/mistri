/**
 * The read snapshot a trusted owner is lent (postgres.ts `readSnapshot`): one `REPEATABLE READ, READ ONLY` transaction
 * on a leased reader, with its prologue sent in the BEGIN's own message, an `ahead` form whose first statements leave
 * behind the BEGIN, a `whole` form that is a single round trip, and the `finish` that commits it and reads a fence in a
 * fresh snapshot. Apart from the adapter because it needs nothing of it but the reader pool and its introspection.
 */
import { Refusal, TransactionOutcomeUnknown, type QueryResult, type SqlFragment } from './adapter.js';
import { pipelinesAs, type PgConnectionManager, type PgQuery, type PgResult } from './postgresPool.js';
import { supportsArrayRowMode } from './postgresPrepared.js';
import { coercePgNumericRows, coercePgNumericValue, toJsonSafe, withBytes } from './postgresValues.js';
import { noteTrustedPlainData } from './scoped/scopedReads.js';
import type { DatabaseSchema } from '../shared/schema.js';

function freezeNested(
  value: unknown,
  depth: number,
): { val: unknown; nodes: number; chars: number; depth: number; keys: number } | undefined {
  if (depth > 22) return undefined;
  if (value === null || value === undefined || typeof value === 'boolean') return { val: value, nodes: 1, chars: 0, depth: 0, keys: 0 };
  if (typeof value === 'string') return { val: value, nodes: 1, chars: value.length, depth: 0, keys: 0 };
  if (typeof value === 'number') return Number.isFinite(value) ? { val: value, nodes: 1, chars: 0, depth: 0, keys: 0 } : undefined;
  if (typeof value === 'bigint') {
    const text = value.toString();
    return { val: text, nodes: 1, chars: text.length, depth: 0, keys: 0 };
  }
  if (value instanceof Uint8Array) {
    const text = `<${value.byteLength} bytes>`;
    return { val: text, nodes: 1, chars: text.length, depth: 0, keys: 0 };
  }
  if (value instanceof Date) {
    const text = value.toISOString();
    return { val: text, nodes: 1, chars: text.length, depth: 0, keys: 0 };
  }
  if (typeof value !== 'object') return undefined;
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (proto !== Array.prototype || value.length > 65_536) return undefined;
    const out: unknown[] = [];
    let n = 1,
      c = 0,
      d = value.length ? 1 : 0,
      mk = value.length;
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) return undefined;
      const inner = freezeNested(value[i], depth + 1);
      if (!inner) return undefined;
      out.push(inner.val);
      n += inner.nodes;
      c += inner.chars;
      if (inner.depth + 1 > d) d = inner.depth + 1;
      if (inner.keys > mk) mk = inner.keys;
      if (n > 262_144 || c > 16_777_216) return undefined;
    }
    Object.freeze(out);
    noteTrustedPlainData(out, { nodes: n, characters: c, depth: d, maxKeys: mk });
    return { val: out, nodes: n, chars: c, depth: d, keys: mk };
  }
  if (proto !== Object.prototype && proto !== null) return undefined;
  const keys = Object.keys(value);
  if (keys.length > 65_536) return undefined;
  const out: Record<string, unknown> = {};
  let n = 1,
    c = 0,
    d = keys.length ? 1 : 0,
    mk = keys.length;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    c += k.length;
    const inner = freezeNested((value as Record<string, unknown>)[k], depth + 1);
    if (!inner) return undefined;
    if (k === '__proto__') Object.defineProperty(out, k, { value: inner.val, enumerable: true, configurable: true, writable: true });
    else out[k] = inner.val;
    n += inner.nodes;
    c += inner.chars;
    if (inner.depth + 1 > d) d = inner.depth + 1;
    if (inner.keys > mk) mk = inner.keys;
    if (n > 262_144 || c > 16_777_216) return undefined;
  }
  Object.freeze(out);
  noteTrustedPlainData(out, { nodes: n, characters: c, depth: d, maxKeys: mk });
  return { val: out, nodes: n, chars: c, depth: d, keys: mk };
}

function freezeColumns(fields: ReadonlyArray<{ readonly name: string }>): { columns: string[]; colChars: number } | undefined {
  if (fields.length > 65_536) return undefined;
  let colChars = 0;
  const columns: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const name = fields[i]!.name;
    colChars += name.length;
    columns.push(name);
  }
  if (colChars > 16_777_216) return undefined;
  Object.freeze(columns);
  noteTrustedPlainData(columns, {
    nodes: 1 + columns.length,
    characters: colChars,
    depth: columns.length ? 1 : 0,
    maxKeys: columns.length,
  });
  return { columns, colChars };
}

/** Freeze freshly-built pg rows and columns in one pass so captureTenantData reuses them in O(1).
 * Fails closed: returns undefined on any non-plain value, non-finite number, or bound overflow so the
 * caller falls back to toJsonSafe + captureTenantData's full validator. */
function sealSnapshotResult(
  fields: ReadonlyArray<{ readonly name: string }>,
  rawRows: readonly Record<string, unknown>[],
  numericColumns?: ReadonlySet<string>,
): { columns: string[]; rows: Record<string, unknown>[] } | undefined {
  if (rawRows.length > 65_536) return undefined;
  const header = freezeColumns(fields);
  if (!header) return undefined;
  const { columns } = header;

  let totalNodes = 1;
  let totalChars = 0;
  let maxDepth = rawRows.length ? 1 : 0;
  let maxKeys = rawRows.length;

  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < rawRows.length; r++) {
    const raw = rawRows[r]!;
    const keys = Object.keys(raw);
    if (keys.length > 65_536) return undefined;
    const out: Record<string, unknown> = {};
    let rowNodes = 1;
    let rowChars = 0;
    let rowDepth = keys.length ? 1 : 0;
    let rowMaxKeys = keys.length;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      rowChars += k.length;
      const rawValue = raw[k];
      const v = numericColumns?.has(k) ? coercePgNumericValue(rawValue) : rawValue;
      let mapped: unknown;
      if (v === null || v === undefined || typeof v === 'boolean') {
        mapped = v;
        rowNodes++;
      } else if (typeof v === 'string') {
        mapped = v;
        rowNodes++;
        rowChars += v.length;
      } else if (typeof v === 'number') {
        if (!Number.isFinite(v)) return undefined;
        mapped = v;
        rowNodes++;
      } else if (typeof v === 'bigint') {
        const text = v.toString();
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else if (v instanceof Uint8Array) {
        const text = `<${v.byteLength} bytes>`;
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else if (v instanceof Date) {
        const text = v.toISOString();
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else {
        const inner = freezeNested(v, 3);
        if (!inner) return undefined;
        mapped = inner.val;
        rowNodes += inner.nodes;
        rowChars += inner.chars;
        if (inner.depth + 1 > rowDepth) rowDepth = inner.depth + 1;
        if (inner.keys > rowMaxKeys) rowMaxKeys = inner.keys;
      }
      if (k === '__proto__') Object.defineProperty(out, k, { value: mapped, enumerable: true, configurable: true, writable: true });
      else out[k] = mapped;
    }
    totalNodes += rowNodes;
    totalChars += rowChars;
    if (totalNodes > 262_144 || totalChars > 16_777_216) return undefined;
    if (rowDepth + 1 > maxDepth) maxDepth = rowDepth + 1;
    if (rowMaxKeys > maxKeys) maxKeys = rowMaxKeys;
    Object.freeze(out);
    rows.push(out);
  }
  Object.freeze(rows);
  noteTrustedPlainData(rows, { nodes: totalNodes, characters: totalChars, depth: maxDepth, maxKeys });
  trustedSnapshotRowColumns.set(rows, columns);
  return { columns, rows };
}

const trustedSnapshotRowColumns = new WeakMap<object, readonly string[]>();
const trustedSnapshotTupleColumns = new WeakMap<object, readonly string[]>();

/**
 * True only when `rows` was produced by `sealSnapshotResult` / `sealArraySnapshotResult`
 * (every element is a frozen plain Object.prototype record with exact own enumerable
 * data properties matching `fields`, no Proxies, no getters, finite numbers).
 */
export function isTrustedSnapshotRows(rows: unknown, fields: readonly string[]): boolean {
  if (!rows || typeof rows !== 'object') return false;
  const cols = trustedSnapshotRowColumns.get(rows);
  if (!cols || cols.length !== fields.length) return false;
  for (let i = 0; i < cols.length; i++) {
    if (cols[i] !== fields[i]) return false;
  }
  return true;
}

/**
 * True only when `rows` was produced by `sealArrayTuplesResult`
 * (every element is a validated cell tuple matching `fields` by position,
 * with no per-row JS object allocation or property hashing).
 */
export function isTrustedSnapshotTuples(rows: unknown, fields: readonly string[]): boolean {
  if (!rows || typeof rows !== 'object') return false;
  const cols = trustedSnapshotTupleColumns.get(rows);
  if (!cols || cols.length !== fields.length) return false;
  for (let i = 0; i < cols.length; i++) {
    if (cols[i] !== fields[i]) return false;
  }
  return true;
}

/**
 * Zero-object sealing directly from `node-postgres` `rowMode: 'array'` rows,
 * coercing cells in place into positional tuples without allocating or freezing
 * per-row JS objects. Used only on streaming/direct-serialization read paths.
 */
function sealArrayTuplesResult(
  fields: ReadonlyArray<{ readonly name: string }>,
  rawRows: readonly (readonly unknown[])[],
  numericColumns?: ReadonlySet<string>,
): { columns: string[]; rows: unknown[][] } | undefined {
  if (rawRows.length > 65_536) return undefined;
  const header = freezeColumns(fields);
  if (!header) return undefined;
  const { columns, colChars } = header;
  const colCount = columns.length;
  if (colCount > 1) {
    if (colCount <= 16) {
      for (let i = 0; i < colCount; i++) {
        const name = columns[i];
        for (let j = i + 1; j < colCount; j++) {
          if (columns[j] === name) return undefined;
        }
      }
    } else if (new Set(columns).size !== colCount) {
      return undefined;
    }
  }
  const numericFlags = numericColumns?.size ? columns.map((name) => numericColumns.has(name)) : undefined;
  let totalNodes = 1;
  let totalChars = 0;
  const rowCount = rawRows.length;
  const rows: unknown[][] = [];
  for (let r = 0; r < rowCount; r++) {
    const raw = rawRows[r]!;
    const out: unknown[] = [];
    let rowNodes = 1;
    let rowChars = colChars;
    for (let i = 0; i < colCount; i++) {
      const rawValue = raw[i];
      const v = numericFlags?.[i] ? coercePgNumericValue(rawValue) : rawValue;
      let mapped: unknown;
      if (v === null || v === undefined || typeof v === 'boolean') {
        mapped = v;
        rowNodes++;
      } else if (typeof v === 'string') {
        mapped = v;
        rowNodes++;
        rowChars += v.length;
      } else if (typeof v === 'number') {
        if (!Number.isFinite(v)) return undefined;
        mapped = v;
        rowNodes++;
      } else if (v instanceof Date) {
        const text = v.toISOString();
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else if (typeof v === 'bigint') {
        const text = v.toString();
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else if (v instanceof Uint8Array) {
        const text = `<${v.byteLength} bytes>`;
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else {
        const inner = freezeNested(v, 3);
        if (!inner) return undefined;
        mapped = inner.val;
        rowNodes += inner.nodes;
        rowChars += inner.chars;
      }
      out.push(mapped);
    }
    totalNodes += rowNodes;
    totalChars += rowChars;
    if (totalNodes > 262_144 || totalChars > 16_777_216) return undefined;
    rows.push(out);
  }
  trustedSnapshotTupleColumns.set(rows, columns);
  return { columns, rows };
}

/**
 * Single-pass row sealing directly from `node-postgres` `rowMode: 'array'` rows,
 * avoiding intermediate per-row JS objects and per-row `Object.keys()` allocations.
 */
export function sealArraySnapshotResult(
  fields: ReadonlyArray<{ readonly name: string }>,
  rawRows: readonly (readonly unknown[])[],
  numericColumns?: ReadonlySet<string>,
): { columns: string[]; rows: Record<string, unknown>[] } | undefined {
  if (rawRows.length > 65_536) return undefined;
  const header = freezeColumns(fields);
  if (!header) return undefined;
  const { columns, colChars } = header;
  const colCount = columns.length;
  // Duplicate output column names overwrite earlier keys; fall back to object mode accounting if any exist.
  if (colCount > 1) {
    if (colCount <= 16) {
      for (let i = 0; i < colCount; i++) {
        const name = columns[i];
        for (let j = i + 1; j < colCount; j++) {
          if (columns[j] === name) return undefined;
        }
      }
    } else if (new Set(columns).size !== colCount) {
      return undefined;
    }
  }
  const numericFlags = numericColumns?.size ? columns.map((name) => numericColumns.has(name)) : undefined;

  let totalNodes = 1;
  let totalChars = 0;
  let maxDepth = rawRows.length ? 1 : 0;
  let maxKeys = rawRows.length;

  const rowCount = rawRows.length;
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < rowCount; r++) {
    const raw = rawRows[r]!;
    const out: Record<string, unknown> = {};
    let rowNodes = 1;
    let rowChars = colChars;
    let rowDepth = colCount ? 1 : 0;
    let rowMaxKeys = colCount;
    for (let i = 0; i < colCount; i++) {
      const k = columns[i]!;
      const rawValue = raw[i];
      const v = numericFlags?.[i] ? coercePgNumericValue(rawValue) : rawValue;
      let mapped: unknown;
      if (v === null || v === undefined || typeof v === 'boolean') {
        mapped = v;
        rowNodes++;
      } else if (typeof v === 'string') {
        mapped = v;
        rowNodes++;
        rowChars += v.length;
      } else if (typeof v === 'number') {
        if (!Number.isFinite(v)) return undefined;
        mapped = v;
        rowNodes++;
      } else if (v instanceof Date) {
        const text = v.toISOString();
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else if (typeof v === 'bigint') {
        const text = v.toString();
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else if (v instanceof Uint8Array) {
        const text = `<${v.byteLength} bytes>`;
        mapped = text;
        rowNodes++;
        rowChars += text.length;
      } else {
        const inner = freezeNested(v, 3);
        if (!inner) return undefined;
        mapped = inner.val;
        rowNodes += inner.nodes;
        rowChars += inner.chars;
        if (inner.depth + 1 > rowDepth) rowDepth = inner.depth + 1;
        if (inner.keys > rowMaxKeys) rowMaxKeys = inner.keys;
      }
      if (k === '__proto__') Object.defineProperty(out, k, { value: mapped, enumerable: true, configurable: true, writable: true });
      else out[k] = mapped;
    }
    totalNodes += rowNodes;
    totalChars += rowChars;
    if (totalNodes > 262_144 || totalChars > 16_777_216) return undefined;
    if (rowDepth + 1 > maxDepth) maxDepth = rowDepth + 1;
    if (rowMaxKeys > maxKeys) maxKeys = rowMaxKeys;
    Object.freeze(out);
    rows.push(out);
  }
  Object.freeze(rows);
  noteTrustedPlainData(rows, { nodes: totalNodes, characters: totalChars, depth: maxDepth, maxKeys });
  trustedSnapshotRowColumns.set(rows, columns);
  return { columns, rows };
}

function arrayRowsToObjects(
  fields: ReadonlyArray<{ readonly name: string }>,
  rawRows: readonly (readonly unknown[])[],
): Record<string, unknown>[] {
  return rawRows.map((raw) => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < fields.length; i++) {
      const k = fields[i]!.name;
      if (k === '__proto__') Object.defineProperty(out, k, { value: raw[i], enumerable: true, configurable: true, writable: true });
      else out[k] = raw[i];
    }
    return out;
  });
}

/** What a trusted read-snapshot owner is lent: the leased reader inside its
 * transaction, the adapter's own introspection on it, and scoped-read
 * execution on it with the adapter's value mapping. Never retained. */
export interface PostgresReadSnapshot {
  readonly client: PgQuery;
  /** The results of the owner's prologue, in order, when it passed one. */
  readonly prologue?: readonly PgResult<Record<string, unknown>>[];
  /**
   * For an owner that asked `ahead`: the same results, still on their way.
   * The owner is handed the snapshot as soon as its BEGIN is sent, so what it
   * asks next leaves right behind it on a reader that pipelines; it must
   * await this, and stand on what it says, before it relies on anything it
   * read. A BEGIN that failed rejects it, and fails every statement behind.
   */
  readonly opened?: Promise<readonly PgResult<Record<string, unknown>>[]>;
  /** Present only for observed checkouts; native local lifetime, not a grant. */
  assertCurrent?(): void;
  /**
   * Commit this snapshot and read `next` — parameter-free statements — in a
   * fresh snapshot of its own, committed too, all in the one message: the
   * COMMIT and a question that must see what committed after this snapshot
   * began (a release fence) in one round trip where they were three. Its
   * answers are `next`'s, in order. Nothing is asked on the snapshot once it
   * is called. Absent from a whole snapshot and an observed checkout.
   */
  finish?(next: string): Promise<readonly PgResult<Record<string, unknown>>[]>;
  describe(): Promise<DatabaseSchema>;
  /** A file's read keeps its bytes (`hint.binary`); every other read gets the `<n bytes>` label. */
  execute(statement: SqlFragment, hint?: { binary?: true; numericColumns?: readonly string[] }): Promise<QueryResult>;
}

const BEGIN_SNAPSHOT = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';

/**
 * Run `run` in a snapshot on `connections`' reader. `describe` is the adapter's own introspection on the leased
 * client; `onCheckout` says it is a pinned owner's, whose introspection is the class's and not an instance's.
 */
export async function executeReadStatement(
  client: PgQuery,
  statement: SqlFragment,
  hint?: { binary?: true; numericColumns?: readonly string[]; tupleRows?: true },
  arrayModeClient: object = client,
): Promise<QueryResult> {
  const started = performance.now();
  const numericSet = hint?.numericColumns?.length ? new Set(hint.numericColumns) : undefined;
  if (!hint?.binary && supportsArrayRowMode(arrayModeClient)) {
    const result = await client.query({ text: statement.text, values: statement.params, rowMode: 'array' });
    if (hint?.tupleRows) {
      const sealedTuples = sealArrayTuplesResult(result.fields, result.rows, numericSet);
      if (sealedTuples) {
        return {
          columns: sealedTuples.columns,
          rows: sealedTuples.rows as unknown as Record<string, unknown>[],
          ms: Math.round(performance.now() - started),
          sql: { text: statement.text, params: statement.params },
        };
      }
    }
    const sealed = sealArraySnapshotResult(result.fields, result.rows, numericSet);
    return {
      columns: sealed ? sealed.columns : result.fields.map((field) => field.name),
      rows: sealed
        ? sealed.rows
        : coercePgNumericRows(arrayRowsToObjects(result.fields, result.rows).map(toJsonSafe), hint?.numericColumns),
      ms: Math.round(performance.now() - started),
      sql: { text: statement.text, params: statement.params },
    };
  }
  const result = await client.query(statement.text, statement.params);
  const sealed = hint?.binary ? undefined : sealSnapshotResult(result.fields, result.rows, numericSet);
  return {
    columns: sealed ? sealed.columns : result.fields.map((field) => field.name),
    rows: sealed ? sealed.rows : coercePgNumericRows(result.rows.map(hint?.binary ? withBytes : toJsonSafe), hint?.numericColumns),
    ms: Math.round(performance.now() - started),
    sql: { text: statement.text, params: statement.params },
  };
}

export async function readSnapshotOn<T>(
  connections: PgConnectionManager,
  describe: (db: PgQuery, checkout: boolean) => Promise<DatabaseSchema>,
  run: (snapshot: PostgresReadSnapshot) => Promise<T>,
  observeCheckout: boolean,
  prologue: string | undefined,
  ahead: boolean,
  whole: boolean,
  session = '',
): Promise<T> {
  if (
    typeof run !== 'function' ||
    (prologue !== undefined && (typeof prologue !== 'string' || !prologue.trim())) ||
    (ahead && (observeCheckout || prologue === undefined)) ||
    (whole && (observeCheckout || ahead || prologue === undefined)) ||
    typeof session !== 'string'
  ) {
    throw new Refusal('This read snapshot is unavailable.');
  }
  /* The answer is final once `run` returns: a read-only transaction's
       COMMIT changes nothing it showed. So the caller has it then, and the
       COMMIT finishes on the lease, which goes back to the pool (or is
       discarded, should the COMMIT fail) only after it. Against a server a
       round trip away that is one round trip off every snapshot. Not for an
       observed checkout: its owner hands its response off inside the
       snapshot (postgresReadCatalog.ts), so a COMMIT it never heard
       acknowledged is an uncertain outcome it must be told of. */
  /* The tenant a row policy reads (postgresTransactionOpening.ts tenantSession), set in every BEGIN this snapshot
     sends: its one answer is the engine's to drop, so an owner counts its own results as it did without one. */
  const set = session ? 1 : 0;
  let deliver!: (value: T) => void;
  const answered = new Promise<T>((resolve) => {
    deliver = resolve;
  });
  const work = async (client: PgQuery, checkout?: () => void) => {
    let out: T;
    let active = true;
    const current = () => {
      if (!active || !checkout) throw new Refusal('The read snapshot is unavailable.');
      checkout();
    };
    /* The owner's prologue rides with BEGIN in one simple-protocol
         message: statements without parameters (its LOCK, its first query),
         so the snapshot is still taken where the owner put its first query,
         and the owner is handed their results. A failure here, as of BEGIN
         alone, discards the client, and the server rolls back with it. */
    /* Asked ahead, the owner is handed the snapshot with its BEGIN in
         flight rather than answered, so its own first statements leave in
         the same flight on a reader that pipelines: one round trip where
         BEGIN and each of them were one each. The owner waits on the BEGIN's
         answer before it trusts anything; a BEGIN that failed fails what was
         sent behind it, and the owner hears the BEGIN's failure first. */
    const begun = (
      client.query(
        prologue === undefined ? `${BEGIN_SNAPSHOT}${session}` : `${BEGIN_SNAPSHOT}${session}; ${prologue}${whole ? '; COMMIT' : ''}`,
      ) as Promise<unknown>
    ).then((opened) =>
      Object.freeze(
        prologue === undefined
          ? []
          : ((Array.isArray(opened) ? opened : [opened]).slice(1 + set, whole ? -1 : undefined) as PgResult<Record<string, unknown>>[]),
      ),
    );
    let results: readonly PgResult<Record<string, unknown>>[] | undefined;
    if (ahead) void begun.catch(() => {});
    else results = await begun;
    /* Committed already (`whole`, `finish`): there is no snapshot left to ask of, and no COMMIT to send. */
    let ended = whole;
    /* The client otherwise, until the snapshot has ended: a statement asked after `finish` would run outside any
         transaction, on a connection the snapshot no longer holds. It pipelines where the client does (postgresPool.ts). */
    const asked: PgQuery = Object.freeze({
      query: ((...args: unknown[]) =>
        ended
          ? Promise.reject(new Refusal('The read snapshot is unavailable.'))
          : (client.query as (...values: unknown[]) => Promise<unknown>)(...args)) as unknown as PgQuery['query'],
    });
    pipelinesAs(asked, client);
    const finish = async (next: string): Promise<readonly PgResult<Record<string, unknown>>[]> => {
      if (ended || typeof next !== 'string' || !next.trim()) throw new Refusal('The read snapshot is unavailable.');
      ended = true;
      /* Sent at once, not after the BEGIN's answer: an owner may end the snapshot while its last reads are still in
         flight, and on a reader that pipelines the end then leaves behind them, in their flight. The server runs a
         connection's statements in order, so the fresh snapshot `next` reads in still begins after every read on
         this one has finished. A BEGIN that failed is heard first, as before. */
      const sent = client.query(`COMMIT; ${BEGIN_SNAPSHOT}${session}; ${next}; COMMIT`) as Promise<unknown>;
      const [opened, ending] = await Promise.allSettled([ahead ? begun : undefined, sent]);
      if (opened.status === 'rejected') throw opened.reason;
      if (ending.status === 'rejected') throw ending.reason;
      const closed = ending.value;
      return Object.freeze((Array.isArray(closed) ? closed : [closed]).slice(2 + set, -1) as PgResult<Record<string, unknown>>[]);
    };
    try {
      out = await run(
        Object.freeze({
          client: asked,
          ...(results === undefined ? {} : prologue === undefined ? {} : { prologue: results }),
          ...(ahead ? { opened: begun } : {}),
          ...(checkout ? { assertCurrent: current } : { ...(whole ? {} : { finish }) }),
          describe: () => describe(asked, checkout !== undefined),
          execute: async (statement: SqlFragment, hint?: { binary?: true }): Promise<QueryResult> => {
            if (ended) throw new Refusal('The read snapshot is unavailable.');
            return executeReadStatement(asked, statement, hint, client);
          },
        }),
      );
      // Never an answer from a snapshot whose BEGIN failed, whether or not its owner waited to hear.
      if (ahead) await begun;
      if (checkout) current();
    } catch (error) {
      active = false;
      /* A BEGIN that failed is the failure, as it is when awaited first: no
           transaction to roll back, and the client is discarded. */
      if (ahead) {
        const failed = await begun.then(
          () => undefined,
          (reason: unknown) => ({ reason }),
        );
        if (failed) throw failed.reason;
      }
      try {
        await client.query('ROLLBACK');
      } catch (rollback) {
        throw new TransactionOutcomeUnknown(rollback);
      }
      throw error;
    }
    active = false;
    if (!observeCheckout) deliver(out);
    if (!ended) await client.query('COMMIT');
    return out;
  };
  const leased = observeCheckout ? connections.withObservedReadClient(work) : connections.withReadClient(work, false, true);
  // Whichever settles first: the answer, or a failure before there was one.
  return Promise.race([answered, leased]);
}
