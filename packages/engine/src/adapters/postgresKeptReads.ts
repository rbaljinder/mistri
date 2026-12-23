/**
 * What a single read answered, kept until anyone commits.
 *
 * PostgreSQL has no file to watch, but it has a snapshot: which transactions
 * a statement sees. `pg_current_snapshot()` moves whenever a transaction that
 * wrote anything ends, in any session and any database on the server, so two
 * reads under one snapshot see the same rows. It says that at the price of a
 * round trip, where SQLite's counter (sqliteKeptReads.ts) is a function call.
 * So a read looks only when rows are kept that could answer it, and one look
 * answers for every read that was waiting when it was sent. A read never uses
 * a look sent before it was asked: that one may not have seen the commit its
 * caller just made.
 *
 * A read nothing is kept for goes straight to the server, and its rows are
 * filed under the last look there was, however long ago. That is the safe
 * side: a commit since then leaves newer rows under an older snapshot, which
 * the next look throws away.
 *
 * Where someone is always writing the look is a round trip for nothing, so
 * after a run of them that found no kept row the reads go straight to the
 * server for a while, as they did before this was here.
 *
 * What the snapshot does not say:
 * - What a statement reads besides rows. Only one whose every function is
 *   known to depend on its arguments alone is kept (`PLAIN`), and none that
 *   names a view, a foreign table, a sequence, a table under row security or
 *   one that is not PostgreSQL's own storage.
 * - What another server sees. A standby lists its transactions elsewhere, and
 *   Citus and YugabyteDB commit where this counter does not, so nothing is
 *   kept there; nor with replicas, whose rows lag the snapshot read here.
 * - A crash. Commits not yet on disk are lost with their numbers, which are
 *   then given again. No session outlives one, so the pool forgets when it
 *   hears a session fail or holds none (postgresPool.ts). Behind a
 *   transaction-mode pooler it would not hear, and nothing is kept.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { sayRead, sayUnkept, type ReadOwner } from './readWitness.js';
import { cancellation, onCancel, StatementStopped } from './statementControl.js';

const SNAPSHOT = `CASE WHEN pg_is_in_recovery() THEN NULL ELSE pg_current_snapshot()::text || ' ' || pg_postmaster_start_time()::text END AS snapshot`;
export const LOOK = `SELECT ${SNAPSHOT}`;

const ELSEWHERE = `WITH RECURSIVE elsewhere(oid) AS (
    SELECT oid FROM pg_class WHERE relkind = 'f'
    UNION SELECT i.inhparent FROM pg_inherits i JOIN elsewhere e ON i.inhrelid = e.oid)`;
const OWN = `version() ~ '^PostgreSQL [0-9.]+(devel|beta[0-9]+|rc[0-9]+)? ' AND NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus')`;
const RELATIONS = `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_am a ON a.oid = c.relam
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`;
const UNSEEN = `(c.relkind IN ('v', 'S') OR (c.relkind IN ('r', 'm') AND a.amname <> 'heap') OR c.oid IN (SELECT oid FROM elsewhere))`;

/* A look that also says which names no kept statement may say: what a name stands for changes by a commit too, so once a snapshot. */
const LOOK_AT_NAMES = `${ELSEWHERE}
  SELECT ${SNAPSHOT}, ${OWN} AS own,
    ARRAY(SELECT DISTINCT lower(c.relname::text) ${RELATIONS} AND (c.relrowsecurity OR ${UNSEEN})) AS unseen`;

/**
 * The same names, for an owner that attests its own catalog and so asks once for each (tenantKeptAnswers.ts): the
 * tables under row security apart and qualified, since it knows whose policy is on them. Safe on any server and
 * inside any transaction, as a look is not: one without the function would fail everything else on it.
 */
export const NAMES = `${ELSEWHERE}
  SELECT ${OWN} AND NOT pg_is_in_recovery() AND to_regprocedure('pg_catalog.pg_current_snapshot()') IS NOT NULL AS own,
    ARRAY(SELECT DISTINCT lower(c.relname::text) ${RELATIONS} AND ${UNSEEN}) AS unseen,
    ARRAY(SELECT n.nspname || '.' || c.relname ${RELATIONS} AND c.relrowsecurity) AS secured`;

const ENTRIES = 512;
const WEIGHT_EACH = 512 * 1024;
const WEIGHT_ALL = 8 * 1024 * 1024;

/* Looks in a row that answered nothing before the reads stop looking, those tried after a rest, and how long one is: doubling. */
const FRUITLESS_MOST = 6;
const TRIED_AGAIN = 2;
const REST_MS = 250;
const REST_MOST_MS = 8_000;

/* Functions whose answer is their arguments' alone (and the session's own time zone and locale, one for a pool). */
const PLAIN = new Set(
  (
    'abs avg bool_and bool_or btrim cast ceil ceiling char_length coalesce concat concat_ws count date_part date_trunc dense_rank every ' +
    'extract first_value floor greatest lag last_value lead least left length lower lpad ltrim make_date max min mod ntile nullif ' +
    'numeric octet_length percentile_cont percentile_disc position power rank regexp_replace replace right round row_number rpad rtrim ' +
    'sign split_part sqrt starts_with string_agg strpos substr substring sum to_char to_date translate trim trunc unnest upper ' +
    'varchar char decimal array_agg array_length array_position cardinality json_agg json_build_array json_build_object jsonb_agg ' +
    'jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_array jsonb_build_object jsonb_typeof to_json to_jsonb'
  ).split(' '),
);
/* The words of the language that a parenthesis may follow. */
const WORDS = new Set(
  (
    'all and any array as between by case distinct else end except exists filter from group having ilike in intersect is join lateral ' +
    'like limit materialized not offset on operator or order over partition row rows select similar some then union using values when where with within'
  ).split(' '),
);
/* A constant that is the moment it is read at, a value cast to one, or anything of the server's own. */
const OF_THE_MOMENT =
  /\b(?:now|today|tomorrow|yesterday|current_\w+|localtime|localtimestamp|session_user|system_user|user|tablesample|share|update|information_schema|pg_\w+)\b/i;

interface Result {
  readonly rows: readonly unknown[];
}
interface Asked {
  readonly text: string;
  readonly values?: readonly unknown[];
  readonly rowMode?: string;
}

/** A read that says nothing but its text and values, or undefined for one that says more. */
function askedOf(text: unknown, params: unknown): Asked | undefined {
  if (typeof text === 'string') return params === undefined || Array.isArray(params) ? { text, values: params } : undefined;
  if (text === null || typeof text !== 'object' || params !== undefined) return undefined;
  for (const name in text) if (name !== 'text' && name !== 'values' && name !== 'rowMode') return undefined;
  const asked = text as Asked;
  return typeof asked.text === 'string' && (asked.values === undefined || Array.isArray(asked.values)) ? asked : undefined;
}

/** A value as only its equals are written, or undefined for one that is not plain or says a moment. */
function said(value: unknown): string | undefined {
  if (value === null || value === undefined) return '_';
  if (typeof value === 'string') return OF_THE_MOMENT.test(value) ? undefined : `s${value.length}:${value}`;
  if (typeof value === 'number') return `n${Object.is(value, -0) ? '-0' : value}`;
  if (typeof value === 'boolean' || typeof value === 'bigint') return `${typeof value}${value}`;
  if (!Array.isArray(value)) return undefined;
  let all = `[${value.length}`;
  for (const item of value) {
    const one = said(item);
    if (one === undefined) return undefined;
    all += `,${one}`;
  }
  return all;
}

function keyOf({ text, values, rowMode }: Asked): string | undefined {
  let key = `${rowMode ?? ''}\0${text}`;
  for (const value of values ?? []) {
    const one = said(value);
    if (one === undefined) return undefined;
    key += `\0${one}`;
  }
  return key;
}

/** Whether a statement reads rows and nothing else, as far as its text can say. */
export function readsRowsAlone(text: string): boolean {
  if (!/^\s*(?:select|with)\b/i.test(text) || !/\bfrom\b/i.test(text)) return false;
  // A comment, an escape string or a dollar quote could hide where a literal ends.
  if (/--|\/\*|;|\\|\$[a-z_]*\$/i.test(text)) return false;
  const unquoted = text.replace(/"(?:[^"]|"")*"/g, '"');
  /* `pg_catalog.` before an operator, a type or a function says the server's own, which is what is wanted; its tables still say `pg_`. */
  const own = unquoted.replace(/\bpg_catalog\./gi, '');
  if (OF_THE_MOMENT.test(own) || /\boperator\s*\(\s*[a-z_"]/i.test(own)) return false;
  const bare = own.replace(/'(?:[^']|'')*'/g, "'");
  if (/"\s*\(/.test(bare.replace(/\bas\s+"\s*\(/gi, ''))) return false;
  for (const [, qualified, name] of bare.matchAll(/(\.\s*)?([a-z_]\w*)\s*\(/gi)) {
    const word = name!.toLowerCase();
    if (qualified || (!PLAIN.has(word) && !WORDS.has(word))) return false;
  }
  return true;
}

/** Every name a statement says, quoted or bare; more than its tables, never fewer. */
const namesIn = (text: string): string[] =>
  (text.toLowerCase().match(/"(?:[^"]|"")*"|[\p{L}\p{N}_$]+/gu) ?? []).map((name) =>
    name[0] === '"' ? name.slice(1, -1).replaceAll('""', '"') : name,
  );

/** Whether a statement reads rows and nothing else, none of them under a name in `unseen`. */
export const readsRowsBut = (text: string, unseen: ReadonlySet<string>): boolean =>
  readsRowsAlone(text) && !(unseen.size && namesIn(text).some((name) => unseen.has(name)));
/** Whether every one of a statement's values is plain and says no moment. */
export const valuesAreSaid = (values: readonly unknown[]): boolean => values.every((value) => said(value) !== undefined);

/** The bytes a value holds, roughly; past any bound for one a reader could change under another (a parsed `jsonb`). */
function weightOf(value: unknown): number {
  if (typeof value === 'string') return value.length * 2;
  if (value === null || typeof value !== 'object' || value instanceof Date) return 16;
  return value instanceof Uint8Array ? value.byteLength : Infinity;
}

/* The look is nobody's: one reader hanging up must not take the others' away, nor one trace claim it. */
const forNobody = AsyncLocalStorage.snapshot();

export class PostgresKeptReads implements ReadOwner {
  private snapshot: string | undefined;
  /** What a witness is told a read saw: one object for as long as the snapshot stands. */
  private state: object = {};
  /** The names no kept statement may say, true of `snapshot`. */
  private unseen: ReadonlySet<string> | undefined;
  private readonly kept = new Map<string, { result: Result; weight: number }>();
  private readonly alone = new Map<string, boolean>();
  private weight = 0;
  private next?: Promise<string | undefined>;
  private fruitless = 0;
  private rest = REST_MS;
  private restUntil = 0;
  private off = false;

  /** `ask` runs one statement on the pool the reads run on. */
  constructor(private readonly ask: (text: string) => Promise<{ rows: readonly unknown[] }>) {}

  /** The result `read` answers, or the one it answered before if nothing has been committed since. */
  async through<R>(text: unknown, params: unknown, read: () => Promise<R>): Promise<R> {
    if (this.off || performance.now() < this.restUntil) {
      sayUnkept();
      return read();
    }
    const asked = askedOf(text, params);
    const key = asked && this.readsAlone(asked.text) ? keyOf(asked) : undefined;
    if (key === undefined) {
      sayUnkept();
      return read();
    }
    // The first read of all waits for a look too, or there would be none to file anything under.
    if (this.kept.has(key) || this.snapshot === undefined) {
      const snapshot = await unlessCancelled(this.current());
      // Another look may have answered since: what is kept is kept under that one.
      const found = snapshot !== undefined && snapshot === this.snapshot ? this.kept.get(key) : undefined;
      if (found && this.allowed(asked!.text)) {
        this.answered();
        this.kept.delete(key);
        this.kept.set(key, found);
        sayRead(this, this.state);
        return handed(found.result) as R;
      }
    }
    const before = this.snapshot;
    const result = (await read()) as R & Result;
    if (before !== undefined && before === this.snapshot && Array.isArray(result?.rows)) {
      this.keep(key, asked!.text, result);
      // Filed as the row is: under the last look, so a commit since is found by the next.
      if (this.allowed(asked!.text)) sayRead(this, this.state);
      else sayUnkept();
    } else sayUnkept();
    return result;
  }

  /** Whether nothing has been committed since a read said `state`, by a look sent after this was asked. */
  async stillStands(state: object): Promise<boolean> {
    if (state !== this.state || this.off || this.snapshot === undefined || performance.now() < this.restUntil) return false;
    const snapshot = await unlessCancelled(this.current());
    if (snapshot === undefined || snapshot !== this.snapshot || state !== this.state) return false;
    this.answered();
    return true;
  }

  /** A look found something kept: it was worth its round trip. */
  private answered(): void {
    this.fruitless = 0;
    this.rest = REST_MS;
  }

  /** Forget everything: a session failed, and what the snapshot counted may be counted again. */
  forget(): void {
    this.kept.clear();
    this.weight = 0;
    this.unseen = undefined;
    this.snapshot = undefined;
    this.state = {};
  }

  private readsAlone(text: string): boolean {
    let alone = this.alone.get(text);
    if (alone === undefined) {
      alone = readsRowsAlone(text);
      if (this.alone.size >= ENTRIES) this.alone.clear();
      this.alone.set(text, alone);
    }
    return alone;
  }

  /** Whether no name in a statement is one of those a snapshot does not speak for. */
  private allowed(text: string): boolean {
    const { unseen } = this;
    return unseen !== undefined && !(unseen.size && namesIn(text).some((name) => unseen.has(name)));
  }

  /**
   * The snapshot now, by a look sent after this was asked: with everything else asked this turn, and never behind one
   * that is out, so a read waits one round trip as it would for its rows. Looks may answer out of order. One that says
   * an older snapshot than the last only forgets: rows are filed under a look that had already answered, so they are
   * never older than what they are filed under.
   */
  private current(): Promise<string | undefined> {
    this.next ??= forNobody(
      () =>
        new Promise((resolve) => {
          setImmediate(() => {
            this.next = undefined;
            resolve(this.look());
          });
        }),
    );
    return this.next;
  }

  private async look(): Promise<string | undefined> {
    let said: { snapshot?: unknown; own?: unknown; unseen?: unknown } | undefined;
    try {
      said = (await this.ask(this.unseen ? LOOK : LOOK_AT_NAMES)).rows[0] as typeof said;
    } catch (error) {
      this.forget();
      // A server without the function never has it; anything else is the read's own to say.
      if ((error as { code?: unknown } | null)?.code === '42883') this.off = true;
      return undefined;
    }
    const snapshot = said?.snapshot;
    if (typeof snapshot !== 'string' || said?.own === false) {
      this.forget();
      this.off = true;
      return undefined;
    }
    if (snapshot !== this.snapshot) {
      this.forget();
      this.snapshot = snapshot;
    }
    if (Array.isArray(said?.unseen)) this.unseen = new Set(said.unseen as string[]);
    if (++this.fruitless > FRUITLESS_MOST) {
      this.restUntil = performance.now() + this.rest;
      this.rest = Math.min(REST_MOST_MS, this.rest * 2);
      this.fruitless = FRUITLESS_MOST - TRIED_AGAIN;
    }
    return snapshot;
  }

  private keep(key: string, text: string, result: Result): void {
    // Where the names are not known yet they are before a kept row is used (`through`).
    if (this.kept.has(key) || (this.unseen && !this.allowed(text))) return;
    let weight = key.length * 2;
    for (const row of result.rows) {
      for (const name in row as object) weight += weightOf((row as Record<string, unknown>)[name]);
      if (weight > WEIGHT_EACH) return;
    }
    this.kept.set(key, { result: { ...result, rows: handedRows(result.rows) }, weight });
    this.weight += weight;
    while (this.kept.size > ENTRIES || this.weight > WEIGHT_ALL) {
      const [oldest, entry] = this.kept.entries().next().value!;
      this.kept.delete(oldest);
      this.weight -= entry.weight;
    }
  }
}

/** Wait for `look`, unless the caller hangs up first: the look goes on for the others. */
function unlessCancelled<T>(look: Promise<T>): Promise<T> {
  const signal = cancellation();
  if (!signal) return look;
  return new Promise<T>((resolve, reject) => {
    const disarm = onCancel(signal, () => reject(new StatementStopped('cancelled')));
    void look.then(resolve, reject).finally(disarm);
  });
}

/* A row read by name may be the caller's to write on (toJsonSafe hands it through); one read by place is built into another. */
const handedRows = (rows: readonly unknown[]): readonly unknown[] =>
  Array.isArray(rows[0]) ? rows : rows.map((row) => ({ ...(row as object) }));
const handed = (result: Result): Result => ({ ...result, rows: handedRows(result.rows) });
