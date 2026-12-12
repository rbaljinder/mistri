/** PostgreSQL identifiers, connection labels, and JSON-safe result values. */
import { POSTGRES_STYLE } from '../shared/filter.js';
import { isRuntimeRelation as inRuntimeSchema, isRuntimeTable } from '../shared/runtimeTables.js';

/** Runtime state, by an adapter id that may carry the schema: anything in the runtime schema, and a
 * reserved name anywhere (an App table may not take one, so it is refused as runtime state too). */
export const isRuntimeRelation = (id: string): boolean => {
  const dot = id.indexOf('.');
  return (
    isRuntimeTable(id) || isRuntimeTable(id.slice(dot + 1)) || (dot > 0 && inRuntimeSchema('postgres', id.slice(0, dot), id.slice(dot + 1)))
  );
};

/** `schema.table`, both halves quoted. */
export function qualified(at: { schema: string; name: string }): string {
  return `${POSTGRES_STYLE.quote(at.schema)}.${POSTGRES_STYLE.quote(at.name)}`;
}

/** Keep the password out of the label, the logs and the UI. */
export function redact(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return 'postgres';
  }
}

/**
 * The `pg` options for a connection URL. libpq's `sslrootcert=system` means
 * "verify against the system's CAs", which PlanetScale's own strings carry;
 * pg-connection-string reads every `sslrootcert` as a file path and fails on
 * `system`. Strip it and ask for a verified connection: Node checks the
 * certificate chain and the host name against its default roots, which is
 * verify-full. A string's own `sslmode` still wins, as it does for pg; none of
 * its values weakens this, because `disable` is the operator's word.
 *
 * Every socket asks for TCP keepalive: a hosted database or its pooler drops a silent connection without a word,
 * and a warm pooled one found dead costs an error and the reconnect it was kept to avoid. The first probe leaves
 * after KEEPALIVE_IDLE_MS of quiet: asked for with no delay of its own, a socket waits the operating system's
 * (two hours on Linux), which no request outlives. A probe is answered by the peer's kernel, so a statement that
 * runs for minutes on a live server is never cut by it.
 */
export const KEEPALIVE_IDLE_MS = 10_000;
export function pgConnectionOptions(connectionString: string): {
  connectionString: string;
  keepAlive: true;
  keepAliveInitialDelayMillis: number;
  ssl?: { rejectUnauthorized: true };
} {
  const keepAlive = { keepAlive: true as const, keepAliveInitialDelayMillis: KEEPALIVE_IDLE_MS };
  const at = connectionString.indexOf('?');
  if (at < 0 || !/(^|[?&])sslrootcert=system(&|$)/i.test(connectionString.slice(at))) return { connectionString, ...keepAlive };
  const query = connectionString
    .slice(at + 1)
    .split('&')
    .filter((pair) => !/^sslrootcert=system$/i.test(pair))
    .join('&');
  const stripped = connectionString.slice(0, at) + (query ? `?${query}` : '');
  // `disable` is the operator's word: the root is dropped but no TLS is asked for.
  if (/(^|&)sslmode=disable(&|$)/i.test(query)) return { connectionString: stripped, ...keepAlive };
  return { connectionString: stripped, ...keepAlive, ssl: { rejectUnauthorized: true } };
}

/** One value, made safe to send as JSON. See `toJsonSafe` for the row form. */
export function valueSafe(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return `<${v.byteLength} bytes>`;
  if (v instanceof Date) return v.toISOString();
  return v;
}

/** As toJsonSafe, but a blob stays its bytes: a file download asked for them (`QueryRequest.binary`). */
export function withBytes(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? value : valueSafe(value)]));
}

export function toJsonSafe(row: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const k in row) {
    const v = row[k];
    if (typeof v === 'bigint') {
      out ??= { ...row };
      out[k] = v.toString();
    } else if (v instanceof Uint8Array) {
      out ??= { ...row };
      out[k] = `<${v.byteLength} bytes>`;
    } else if (v instanceof Date) {
      out ??= { ...row };
      out[k] = v.toISOString();
    }
  }
  return out ?? row;
}

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const PG_INTEGER_TEXT = /^-?\d+$/;
const PG_DECIMAL_TEXT = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function significantDigits(decimalText: string): string {
  const mantissa = decimalText.split(/[eE]/, 1)[0]!.replace(/^-/, '');
  const dot = mantissa.indexOf('.');
  const intPart = dot >= 0 ? mantissa.slice(0, dot) : mantissa;
  const fracPart = dot >= 0 ? mantissa.slice(dot + 1).replace(/0+$/, '') : '';
  return (intPart + fracPart).replace(/^0+/, '');
}

/**
 * Coerce a PostgreSQL bigint or numeric value for a view numeric rollup or
 * computed number column into a finite JavaScript number, preserving null and
 * leaving integers outside the safe IEEE-754 range or decimals over 15
 * significant digits as text rather than rounding.
 */
export function coercePgNumericValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value;
  if (typeof value === 'bigint') {
    return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value.toString();
  }
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (PG_INTEGER_TEXT.test(trimmed)) {
    const whole = BigInt(trimmed);
    if (whole >= MIN_SAFE_BIGINT && whole <= MAX_SAFE_BIGINT) {
      const parsed = Number(trimmed);
      return parsed === 0 ? 0 : parsed;
    }
    return value;
  }
  if (PG_DECIMAL_TEXT.test(trimmed)) {
    const sig = significantDigits(trimmed);
    if (sig.length <= 15) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && (parsed !== 0 || sig.length === 0)) {
        return parsed === 0 ? 0 : parsed;
      }
    }
    return value;
  }
  return value;
}

/**
 * Coerce numeric rollup and computed number columns in PostgreSQL view rows.
 * Returns the original array untouched when no row needs coercion so sealed
 * snapshot row arrays keep their trusted metadata.
 */
export function coercePgNumericRows(
  rows: Record<string, unknown>[],
  numericColumns: readonly string[] | undefined,
): Record<string, unknown>[] {
  if (!numericColumns?.length || !rows.length) return rows;
  let changed: Record<string, unknown>[] | undefined;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    let nextRow: Record<string, unknown> | undefined;
    for (let i = 0; i < numericColumns.length; i++) {
      const col = numericColumns[i]!;
      if (!Object.hasOwn(row, col)) continue;
      const before = row[col];
      if (typeof before !== 'string' && typeof before !== 'bigint') continue;
      const after = coercePgNumericValue(before);
      if (after === before) continue;
      nextRow ??= { ...row };
      nextRow[col] = after;
    }
    if (nextRow) {
      changed ??= rows.slice(0, r);
      changed.push(nextRow);
    } else if (changed) {
      changed.push(row);
    }
  }
  return changed ?? rows;
}

/**
 * Convert PostgreSQL `rowMode: 'array'` rows directly into JSON-safe, numeric-coerced
 * record objects in a single pass (skipping `pg`'s per-row object builder, `toJsonSafe`'s
 * second object copy, and `coercePgNumericRows`'s third pass). Falls back seamlessly when
 * a mock driver returns pre-built row objects instead of value arrays.
 */
export function buildPgViewRows(
  rawRows: readonly unknown[],
  columnNames: readonly string[],
  numericColumns: readonly string[] | undefined,
): Record<string, unknown>[] {
  const rowCount = rawRows.length;
  if (rowCount === 0) return [];
  if (!Array.isArray(rawRows[0])) {
    return coercePgNumericRows((rawRows as Record<string, unknown>[]).map(toJsonSafe), numericColumns);
  }
  const colCount = columnNames.length;
  let numMask: boolean[] | undefined;
  if (numericColumns?.length) {
    const numSet = new Set(numericColumns);
    numMask = columnNames.map((name) => numSet.has(name));
  }
  const out: Record<string, unknown>[] = [];
  for (let r = 0; r < rowCount; r++) {
    const vals = rawRows[r] as readonly unknown[];
    const row: Record<string, unknown> = {};
    for (let c = 0; c < colCount; c++) {
      let v = vals[c];
      if (numMask?.[c] && (typeof v === 'string' || typeof v === 'bigint')) {
        v = coercePgNumericValue(v);
      } else if (typeof v === 'bigint') {
        v = v.toString();
      } else if (v instanceof Date) {
        v = v.toISOString();
      } else if (v instanceof Uint8Array) {
        v = `<${v.byteLength} bytes>`;
      }
      row[columnNames[c]!] = v;
    }
    out.push(row);
  }
  return out;
}

/**
 * Convert PostgreSQL `rowMode: 'array'` rows directly into JSON-safe record
 * objects in a single pass (skipping `pg`'s per-row object builder and
 * `toJsonSafe`'s second pass). Preserves `Uint8Array` when `binary` is true,
 * and falls back seamlessly when a mock driver returns pre-built row objects.
 */
export function buildPgRows(rawRows: readonly unknown[], columnNames: readonly string[], binary = false): Record<string, unknown>[] {
  const rowCount = rawRows.length;
  if (rowCount === 0) return [];
  if (!Array.isArray(rawRows[0])) {
    return (rawRows as Record<string, unknown>[]).map(binary ? withBytes : toJsonSafe);
  }
  const colCount = columnNames.length;
  const out: Record<string, unknown>[] = [];
  for (let r = 0; r < rowCount; r++) {
    const vals = rawRows[r] as readonly unknown[];
    const row: Record<string, unknown> = {};
    for (let c = 0; c < colCount; c++) {
      let v = vals[c];
      if (typeof v === 'bigint') {
        v = v.toString();
      } else if (v instanceof Date) {
        v = v.toISOString();
      } else if (!binary && v instanceof Uint8Array) {
        v = `<${v.byteLength} bytes>`;
      }
      row[columnNames[c]!] = v;
    }
    out.push(row);
  }
  return out;
}
