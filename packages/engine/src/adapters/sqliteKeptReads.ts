/**
 * What a read answered, kept until the file changes.
 *
 * A room asks the same statements again on every visit, and over a file
 * nobody has written since, SQLite works out the same rows. Its own
 * `data_version` says when that stops being so: on a handle that never
 * writes, it moves with every commit any other connection makes, this
 * process's writer included. So the version is read before each statement,
 * and one commit anywhere forgets everything kept.
 *
 * It is read *before* the rows are, never after: a commit that lands between
 * the two leaves newer rows under an older version, which the next look
 * throws away. The other order would keep old rows as new.
 *
 * Only a statement whose answer is the file's alone is kept. One that reads
 * the clock, chance or the connection says so in its text or in a value bound
 * to it, and a view or a virtual table may say it where this cannot see, so a
 * statement naming one is never kept. Rows are kept from the
 * second time they are asked for, so a statement nobody repeats — a request's
 * own instant is in it — costs a key.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isWitnessed, sayRead, sayUnkept, type ReadOwner } from './readWitness.js';

/** The look at the file's change counter before each read. It reads no row and no catalog, so no trace says it (telemetry/drivers.ts). */
export const CHANGE_LOOK = 'PRAGMA main.data_version';

type Row = Record<string, unknown>;
interface Kept {
  readonly rows?: Row[];
  readonly weight: number;
}

const ENTRIES = 512;
const WEIGHT_EACH = 512 * 1024;
const WEIGHT_ALL = 8 * 1024 * 1024;

/* Wide on purpose: a column called `changes` only costs its statement a place here. */
const OF_THE_MOMENT =
  /\b(?:random|randomblob|now|current_date|current_time|current_timestamp|localtime|utc|changes|total_changes|last_insert_rowid|load_extension|pragma_\w+|sqlite_\w+)\b|\b(?:date|time|datetime|julianday|unixepoch|timediff)\s*\(\s*\)|\bstrftime\s*\(\s*'[^']*'\s*\)/i;
const SAID_LATER = /^\s*(?:now|localtime|utc)\s*$/i;

/** The bytes a value holds, roughly: enough to keep a table of files from being held whole. */
const weightOf = (value: unknown): number =>
  typeof value === 'string' ? value.length * 2 : value instanceof Uint8Array ? value.byteLength : 16;

/** A key only equal values share: 1, '1' and 1n are three questions. */
function keyOf(text: string, params: readonly unknown[]): string | undefined {
  let key = text;
  for (const value of params) {
    if (value === null) key += '\0_';
    else if (typeof value === 'number') key += `\0n${Object.is(value, -0) ? '-0' : value}`;
    else if (typeof value === 'bigint') key += `\0i${value}`;
    else if (typeof value === 'string' && !SAID_LATER.test(value)) key += `\0s${value.length}:${value}`;
    else return undefined;
  }
  return key;
}

export class KeptReads implements ReadOwner {
  private version: unknown;
  /** What a witness is told a read saw: one object for as long as the version stands. */
  private state: object = {};
  private readonly kept = new Map<string, Kept>();
  private readonly lasting = new Map<string, boolean>();
  private weight = 0;
  private readonly look: StatementSync;
  private readonly shape: StatementSync;
  private schema: unknown;
  /** Whether the schema was looked at since the version last moved. */
  private shaped = false;
  private unseen?: readonly string[];

  /**
   * `db` is a handle nothing writes through. `speaker` is who a witness is told these reads are of, where the
   * handle is not to be looked at by whoever asks next: a tenant's source reads in turn, each read in a
   * transaction of its own, and a look between two of its statements would say that transaction's version.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly speaker?: ReadOwner,
  ) {
    this.look = db.prepare(CHANGE_LOOK);
    this.shape = db.prepare('SELECT schema_version FROM main.pragma_schema_version');
  }

  /** The rows `read` answers, or the ones it answered before if nothing has been committed since. They are shared: read only. */
  async through(text: string, params: readonly unknown[], read: () => Row[] | Promise<Row[]>): Promise<Row[]> {
    const version = this.now();
    const key = keyOf(text, params);
    if (key === undefined) {
      sayUnkept();
      return read();
    }
    const found = this.kept.get(key);
    if (found?.rows) {
      this.kept.delete(key);
      this.kept.set(key, found);
      sayRead(this.speaker ?? this, this.state);
      return found.rows;
    }
    const rows = await read();
    // A read in the statement process waits, and what it waited through may have forgotten this version.
    if (version !== this.version) {
      sayUnkept();
      return rows;
    }
    if (isWitnessed()) {
      if (this.isLasting(text)) sayRead(this.speaker ?? this, this.state);
      else sayUnkept();
    }
    /* Asked of a statement only once its rows would be kept: a read just after a commit pays for one look and no more. */
    if (!found) this.keep(key, undefined);
    else if (this.isLasting(text)) this.keep(key, rows);
    return rows;
  }

  /** Whether the file is as it was when a read said `state` of it. */
  stillStands(state: object): boolean {
    this.now();
    return state === this.state;
  }

  /** The file's version now; what was kept under another is forgotten. */
  private now(): unknown {
    const version = this.look.get()?.data_version;
    if (version !== this.version) {
      this.kept.clear();
      this.weight = 0;
      this.shaped = false;
      this.version = version;
      this.state = {};
    }
    return version;
  }

  private keep(key: string, rows: Row[] | undefined): void {
    let weight = key.length * 2;
    for (const row of rows ?? []) {
      for (const name in row) weight += weightOf(row[name]);
      if (weight > WEIGHT_EACH) return;
    }
    this.weight -= this.kept.get(key)?.weight ?? 0;
    this.kept.delete(key);
    this.kept.set(key, { rows, weight });
    this.weight += weight;
    while (this.kept.size > ENTRIES || this.weight > WEIGHT_ALL) {
      const [oldest, entry] = this.kept.entries().next().value!;
      this.kept.delete(oldest);
      this.weight -= entry.weight;
    }
  }

  /** Learn which relations are never kept, where the catalog is being read anyway: a warm request reads none of it. */
  learn(): void {
    // The version first, as a read takes it: a schema that moves between the two is looked at again.
    this.now();
    this.readShape();
  }

  private readShape(): void {
    if (this.shaped) return;
    const schema = this.shape.get()?.schema_version;
    /* What a name stands for changes only with the schema, and most commits are rows. */
    if (!this.unseen || schema !== this.schema) {
      this.lasting.clear();
      this.unseen = this.db
        .prepare(
          "SELECT lower(name) AS name FROM main.sqlite_schema WHERE type = 'view' OR (type = 'table' AND sql LIKE 'create virtual%')",
        )
        .all()
        .map((row) => String(row.name));
      this.schema = schema;
    }
    this.shaped = true;
  }

  private isLasting(text: string): boolean {
    this.readShape();
    let lasting = this.lasting.get(text);
    if (lasting === undefined) {
      const named = text.toLowerCase();
      lasting = !OF_THE_MOMENT.test(text) && !this.unseen!.some((name) => named.includes(name));
      if (this.lasting.size >= ENTRIES) this.lasting.clear();
      this.lasting.set(text, lasting);
    }
    return lasting;
  }
}
