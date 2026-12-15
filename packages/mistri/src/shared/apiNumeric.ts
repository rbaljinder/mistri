/** Draft wire building blocks, not a selected API or adapter policy.
 * Encoders take normalized adapter values (number|string), never attempt to
 * recover precision from an unsafe number, and publish the schema they obey.
 * Decimal/money and database-specific range selection are separate concerns. */

interface NumericCodec<T> {
  readonly schema: Readonly<
    | { type: 'integer' | 'number'; minimum: number; maximum: number }
    | { type: 'string'; pattern: string; minLength: number; maxLength: number }
  >;
  readonly encode: (value: unknown) => T;
}

const MIN_INT64 = '-9223372036854775808',
  MAX_INT64 = '9223372036854775807';
const CANONICAL_INTEGER = /^(?:0|[1-9][0-9]*|-[1-9][0-9]*)$(?![\s\S])/;
const invalidInteger = (): never => {
  throw new TypeError('Expected an exact signed 64-bit integer in the selected representation.');
};

/** Fast exact parser for canonical decimal integer strings that fit in JS safe integer range (<= 15 digits). */
function fastSafeDecimalString(value: string): number | undefined {
  const len = value.length;
  if (len === 0 || len > 15) return undefined;
  let start = 0;
  if (value.charCodeAt(0) === 45) {
    // '-'
    if (len === 1) return undefined;
    start = 1;
  }
  const first = value.charCodeAt(start);
  if (first === 48) {
    // '0': only legal as bare "0" (never "-0" or "01")
    return len === 1 ? 0 : undefined;
  }
  if (first < 49 || first > 57) return undefined;
  let acc = first - 48;
  for (let i = start + 1; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
    acc = acc * 10 + (c - 48);
  }
  return start === 1 ? -acc : acc;
}

/** Positive canonical decimal integers up to one fixed positive bound.
 * Prefix alternatives encode the bound itself, not just a digit-count cap. */
function positivePattern(maximum: string): string {
  const alternatives: string[] = [];
  if (maximum.length > 1) alternatives.push(`[1-9][0-9]{0,${maximum.length - 2}}`);
  for (let i = 0; i < maximum.length; i++) {
    const low = i === 0 ? 1 : 0,
      high = Number(maximum[i]) - 1;
    if (high < low) continue;
    const digit = low === high ? String(low) : `[${low}-${high}]`;
    const remaining = maximum.length - i - 1;
    alternatives.push(`${maximum.slice(0, i)}${digit}${remaining ? `[0-9]{${remaining}}` : ''}`);
  }
  alternatives.push(maximum);
  return `(?:${alternatives.join('|')})`;
}

// JavaScript `$` alone also matches before a final newline; require actual EOF.
const INT64_PATTERN = `^(?:0|${positivePattern(MAX_INT64)}|-${positivePattern(MIN_INT64.slice(1))})$(?![\\s\\S])`;

// After checking spelling, equal-length decimal strings sort by magnitude.
// The extra unit of magnitude at the negative bound is valid only with '-'.
function int64Text(value: string): boolean {
  if (!CANONICAL_INTEGER.test(value)) return false;
  const bound = value[0] === '-' ? MIN_INT64 : MAX_INT64;
  return value.length < bound.length || (value.length === bound.length && value <= bound);
}

/** Explicit strategy only: no default dialect or public wire decision.
 * The number strategy refuses int64 values outside JavaScript's safe range.
 * Decimal-string supports the full signed-int64 range with no rounding. */
export function int64Codec(representation: 'number'): NumericCodec<number>;
export function int64Codec(representation: 'decimal-string'): NumericCodec<string>;
export function int64Codec(representation: 'number' | 'decimal-string'): NumericCodec<number | string> {
  if (representation !== 'number' && representation !== 'decimal-string') throw new TypeError('Choose an explicit integer representation.');
  if (representation === 'decimal-string')
    return Object.freeze({
      schema: Object.freeze({ type: 'string' as const, pattern: INT64_PATTERN, minLength: 1, maxLength: 20 }),
      encode(value: unknown) {
        if (typeof value === 'number') {
          if (!Number.isSafeInteger(value)) return invalidInteger();
          return value === 0 ? '0' : String(value);
        }
        if (typeof value !== 'string' || value.length > 20) return invalidInteger();
        const valid = value.length <= 15 ? fastSafeDecimalString(value) !== undefined : int64Text(value);
        return valid ? value : invalidInteger();
      },
    });
  return Object.freeze({
    schema: Object.freeze({ type: 'integer' as const, minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
    encode(value: unknown) {
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value)) return invalidInteger();
        return value === 0 ? 0 : value;
      }
      if (typeof value !== 'string') return invalidInteger();
      const fast = fastSafeDecimalString(value);
      if (fast !== undefined) return fast;
      if (value.length > 17 || !CANONICAL_INTEGER.test(value)) return invalidInteger();
      // Every integer beyond the safe range rounds to at least 2^53 in magnitude.
      const integer = Number(value);
      return Number.isSafeInteger(integer) ? integer : invalidInteger();
    },
  });
}

/** Existing finite JS numbers only. This makes no exact-decimal or money
 * promise, and will not interpret a decimal string as a floating-point value. */
export function finiteNumberCodec(): NumericCodec<number> {
  return Object.freeze({
    schema: Object.freeze({ type: 'number' as const, minimum: -Number.MAX_VALUE, maximum: Number.MAX_VALUE }),
    encode(value: unknown) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('Expected a finite number.');
      return value;
    },
  });
}
