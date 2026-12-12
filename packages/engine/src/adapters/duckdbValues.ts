/**
 * DuckDB value conversion and 64-bit/128-bit integer & decimal safety.
 *
 * DuckDB returns `BIGINT`, `UBIGINT`, `HUGEINT`, and `UHUGEINT` as JS `bigint`
 * values and `DECIMAL`, `DATE`, `TIMESTAMP`, `TIME`, `BLOB`, `LIST`, and
 * `STRUCT` as `@duckdb/node-api` value objects. Values outside JavaScript's
 * safe IEEE-754 integer range (`±2^53 - 1`) are ALWAYS returned as strings so
 * callers never round IDs or high-precision decimals.
 */
import { DUCKDB_STYLE } from './adapter.js';

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Convert one DuckDB value to a JSON-safe scalar/structure without precision loss. */
export function duckdbValueSafe(value: unknown, preserveBinary = false): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value.toString();
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value) || !Number.isFinite(value)) return String(value);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (value instanceof Uint8Array) {
    return preserveBinary ? value : `<${value.byteLength} bytes>`;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => duckdbValueSafe(item, false));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    /* DuckDBBlobValue (`{ bytes: Uint8Array }`) */
    if (obj.bytes instanceof Uint8Array) {
      return preserveBinary ? obj.bytes : `<${obj.bytes.byteLength} bytes>`;
    }
    /* DuckDBDecimalValue (`{ value: bigint, width: number, scale: number }` or `toString()`). */
    if (typeof obj.scale === 'number' && typeof obj.value === 'bigint') {
      return formatScaledBigInt(obj.value, obj.scale);
    }
    /* DuckDBListValue / DuckDBArrayValue (`{ items: unknown[] }`). */
    if (Array.isArray(obj.items)) {
      return obj.items.map((item) => duckdbValueSafe(item, false));
    }
    /* DuckDBStructValue (`{ entries: Record<string, unknown> }`). */
    if (obj.entries && typeof obj.entries === 'object' && !Array.isArray(obj.entries)) {
      return Object.fromEntries(Object.entries(obj.entries as Record<string, unknown>).map(([k, v]) => [k, duckdbValueSafe(v, false)]));
    }
    /* DuckDBDateValue / DuckDBTimestampValue / DuckDBTimeValue / DuckDBIntervalValue / DuckDBUUIDValue:
       their custom `.toString()` formats clean ISO/canonical strings. */
    if (typeof obj.toString === 'function' && obj.toString !== Object.prototype.toString) {
      return obj.toString();
    }
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, duckdbValueSafe(v, false)]));
  }
  return String(value);
}

/** Format an unscaled integer `raw` with `scale` fractional digits without floating-point rounding. */
function formatScaledBigInt(raw: bigint, scale: number): string {
  const negative = raw < 0n;
  const digits = (negative ? -raw : raw).toString();
  if (scale <= 0) return `${negative ? '-' : ''}${digits}`;
  const padded = digits.padStart(scale + 1, '0');
  const split = padded.length - scale;
  return `${negative ? '-' : ''}${padded.slice(0, split)}.${padded.slice(split)}`;
}

/** Normalize one DuckDB row object into JSON-safe values. */
export function duckdbRowSafe(row: Record<string, unknown>, preserveBinary = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = duckdbValueSafe(v, preserveBinary);
  }
  return out;
}

/** Quote a DuckDB relation, optionally schema-qualified. */
export function qualifiedDuckdb(at: { schema?: string; name: string }): string {
  return at.schema && at.schema !== 'main'
    ? `${DUCKDB_STYLE.quote(at.schema)}.${DUCKDB_STYLE.quote(at.name)}`
    : DUCKDB_STYLE.quote(at.name);
}

/** Escape a local filesystem path for a SQL single-quoted string literal (`read_parquet('...')`). */
export function escapeSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
