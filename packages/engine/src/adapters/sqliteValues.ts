/**
 * SQLite value conversion, parameter binding, read-only statement guard, and
 * per-file epoch catalog cache helpers extracted from `sqlite.ts`.
 */
import type { SQLInputValue } from 'node:sqlite';
import { trimStatement } from './adapter.js';
import { EpochCache } from './epochCache.js';

/* The catalog answers a write transaction trusts outlive the adapter that read them: a writer reopened, or a second
   one on the file, starts warm. Kept per file, by the identity of the file the handle opened (device, inode and birth
   time, so a new file at a reused inode is a new key) and never across files; a file with no birth time to tell it
   from its inode's next tenant, and an in-memory database, keep their own. Every entry is still served only under the
   epoch the reader holds (epochCache.ts), and frozen, since another adapter reads the same value. */
const sharedCatalogs = new Map<string, EpochCache<unknown>>();
export function catalogCacheOf(identity: string | undefined): EpochCache<unknown> {
  if (identity === undefined) return new EpochCache();
  const cache = sharedCatalogs.get(identity) ?? new EpochCache();
  sharedCatalogs.delete(identity);
  sharedCatalogs.set(identity, cache);
  while (sharedCatalogs.size > 32) sharedCatalogs.delete(sharedCatalogs.keys().next().value!);
  return cache;
}

export function frozen<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  if (value instanceof Map)
    for (const [key, each] of value) {
      frozen(key);
      frozen(each);
    }
  else if (value instanceof Set) for (const each of value) frozen(each);
  else for (const each of Object.values(value)) frozen(each);
  return Object.freeze(value);
}

/* What the scope catalog was resolved with is part of its key: a caller judging trigger effects reads another
   catalog than one that does not. */
const resolverIds = new WeakMap<object, number>();
let resolvers = 0;
export const resolverKey = (resolve: object | undefined) => {
  if (!resolve) return 'scope';
  if (!resolverIds.has(resolve)) resolverIds.set(resolve, ++resolvers);
  return `scope:${resolverIds.get(resolve)}`;
};

// SQL booleans remain portable in the compiler; node:sqlite binds them as 0/1.
export function sqliteParams(params: readonly unknown[]): SQLInputValue[] {
  return params.map((value) => (typeof value === 'boolean' ? Number(value) : (value as SQLInputValue)));
}

/**
 * The statements a read-only handle still runs that reach past its file.
 *
 * `readOnly: true` stops writes to this database, not to others: `VACUUM
 * INTO` writes a whole copy — runtime and sign-in tables included — to a path
 * the statement names, and `ATTACH` opens another file (and, on the shared
 * in-process handle, leaves it open for the next statement). SQLite's
 * authorizer is told about an ATTACH but not about a VACUUM, so all three are
 * refused here by their first keyword, the only place each can stand.
 */
export function refuseOutsideTheFile(text: string): string | null {
  const first = trimStatement(text).replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/g, '');
  const verb = /^(attach|detach|vacuum)\b/i.exec(first)?.[1];
  if (!verb) return null;
  return `${verb.toUpperCase()} reaches past this database file, so a read-only connection refuses it.`;
}

/**
 * One value from the database, made safe to send as JSON.
 *
 * Two things do not survive `JSON.stringify`, and one of them does not survive
 * being *read* by default. `node:sqlite` throws on any integer past 2^53
 * unless the statement is told to read big integers — so the data statements
 * ask for that (`setReadBigInts`), and everything comes back as `bigint`.
 *
 * A bigint inside the safe range is turned back into a plain number, because
 * the client formats numbers — thousands separators, right alignment — and a
 * string would lose all of that on the id column of every ordinary table. One
 * *past* the safe range is kept as a string, because that is the whole point:
 * a Postgres/Snowflake-style 64-bit id shown as `9007199254740992` when it is
 * really `...993` looks right and matches nothing when clicked. Passing it
 * through as a number would be the silent corruption this exists to prevent.
 *
 * Blobs become `<n bytes>`: the grid has no use for the bytes and every use
 * for the size.
 */
export function valueSafe(v: unknown): unknown {
  if (typeof v === 'bigint') {
    return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v.toString();
  }
  if (v instanceof Uint8Array) return `<${v.byteLength} bytes>`;
  return v;
}

function setSafe(out: Record<string, unknown>, k: string, v: unknown): void {
  if (k === '__proto__') Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  else out[k] = v;
}

/** As toJsonSafe, but a blob stays its bytes: a file download asked for them (`QueryRequest.binary`). */
export function withBytes(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in row) {
    const v = row[k];
    setSafe(out, k, v instanceof Uint8Array ? v : valueSafe(v));
  }
  return out;
}

export function toJsonSafe(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in row) setSafe(out, k, valueSafe(row[k]));
  return out;
}
