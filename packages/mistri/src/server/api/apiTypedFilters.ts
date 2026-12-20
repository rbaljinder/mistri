/** Typed data only, not SQL or principal/row-scope authorization. */
import { snapshot } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { resolvePath } from '@mistriwork/engine/shared/view.js';
import { STITCHED_LOOKUP_MAX } from '../app/appStitchedReads.js';
import { apiDialectOf, apiIntegerRepresentation, apiValueCodec } from './apiValueCodec.js';
import type { checkApiReadCatalog } from './apiReadCatalog.js';
import type { parseApiListParams } from './apiListParams.js';

type Value = string | number | boolean;
type Predicate =
  | { readonly field: string; readonly kind: 'equals'; readonly value: Value }
  | { readonly field: string; readonly kind: 'in'; readonly values: readonly Value[] }
  | { readonly field: string; readonly kind: 'range'; readonly min?: Value; readonly max?: Value }
  | { readonly field: string; readonly kind: 'ne'; readonly value: Value }
  | { readonly field: string; readonly kind: 'contains'; readonly value: string }
  | { readonly field: string; readonly kind: 'startsWith'; readonly value: string }
  | { readonly field: string; readonly kind: 'isNull'; readonly isNull: boolean }
  | { readonly field: string; readonly kind: 'gt' | 'gte' | 'lt' | 'lte'; readonly value: Value };
const fail = (): never => {
  throw new TypeError('API filter value is unsupported or invalid for its exposed field.');
};

/** Exact sign-aware decimal string comparison without IEEE-754 precision loss. */
function compareDecimalStrings(a: string, b: string): number {
  const parse = (s: string) => {
    const neg = s.startsWith('-');
    const body = neg ? s.slice(1) : s;
    const dot = body.indexOf('.');
    const intPart = (dot === -1 ? body : body.slice(0, dot)).replace(/^0+(?=\d)/, '');
    const fracPart = (dot === -1 ? '' : body.slice(dot + 1)).replace(/0+$/, '');
    const isZero = intPart === '0' && fracPart === '';
    return { neg: isZero ? false : neg, intPart, fracPart };
  };
  const left = parse(a);
  const right = parse(b);
  if (left.neg !== right.neg) return left.neg ? -1 : 1;
  const sign = left.neg ? -1 : 1;
  if (left.intPart.length !== right.intPart.length) {
    return (left.intPart.length < right.intPart.length ? -1 : 1) * sign;
  }
  if (left.intPart !== right.intPart) return (left.intPart < right.intPart ? -1 : 1) * sign;
  if (left.fracPart !== right.fracPart) return (left.fracPart < right.fracPart ? -1 : 1) * sign;
  return 0;
}

export function validateApiFilters(
  input: ReturnType<typeof parseApiListParams>['filters'],
  operation: ReturnType<typeof checkApiReadCatalog>['operations'][number],
  schema: DatabaseSchema,
  options: { integers: 'decimal-string' | 'number' },
) {
  const integers = apiIntegerRepresentation(options);
  // The lexical stage bounds input too; capture again so mutable/accessor
  // input cannot change a typed predicate or run code while it is inspected.
  const filters = snapshot(input, 16_384).value as unknown as typeof input;
  if (!Array.isArray(filters) || filters.length > 64) return fail();
  const allowed = new Set(operation.filters),
    fields = new Set(operation.fields),
    seen = new Set<string>();
  if ([...allowed].some((field) => !fields.has(field))) return fail();
  const predicates: Predicate[] = filters.map((filter) => {
    if (
      !filter ||
      Object.keys(filter).length !== 2 ||
      !Object.hasOwn(filter, 'field') ||
      !Object.hasOwn(filter, 'value') ||
      typeof filter.field !== 'string' ||
      !allowed.has(filter.field)
    )
      return fail();
    const value = filter.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
    const dedupeKey = `${filter.field}:${String(value.kind === 'values' || value.kind === 'range' ? 'base' : value.kind)}`;
    if (seen.has(dedupeKey)) return fail();
    seen.add(dedupeKey);
    const resolved = resolvePath(schema, operation.resource, filter.field);
    if (
      resolved.hops.some((hop) => hop.stitched) &&
      value.kind === 'values' &&
      (!Array.isArray(value.values) || value.values.length < 1 || value.values.length > STITCHED_LOOKUP_MAX)
    )
      return fail();
    const codec = apiValueCodec(resolved.column, apiDialectOf(schema, resolved.table.id), integers);
    const lexeme = (raw: unknown): Value => {
      if (typeof raw !== 'string' || !raw.length) return fail();
      if (codec.kind === 'boolean') return codec.encode(raw === 'true' ? true : raw === 'false' ? false : fail());
      if (codec.kind === 'number') {
        if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$(?![\s\S])/.test(raw)) return fail();
        const number = Number(raw);
        if (number === 0 && /[1-9]/.test(raw)) return fail(); // Do not underflow a nonzero boundary into zero.
        return codec.encode(number);
      }
      // Integers, decimals, dates, timestamps, and text go through their shared scalar codec.
      return codec.encode(raw);
    };
    if (value.kind === 'values') {
      if (Object.keys(value).length !== 2 || !Array.isArray(value.values) || !value.values.length || value.values.length > 100)
        return fail();
      const values = Object.freeze([...new Set(value.values.map(lexeme))]);
      return values.length === 1
        ? Object.freeze({ field: filter.field, kind: 'equals' as const, value: values[0] })
        : Object.freeze({ field: filter.field, kind: 'in' as const, values });
    }
    if (value.kind === 'ne') {
      if (Object.keys(value).length !== 2) return fail();
      return Object.freeze({ field: filter.field, kind: 'ne' as const, value: lexeme(value.value) });
    }
    if (value.kind === 'contains' || value.kind === 'startsWith') {
      if (Object.keys(value).length !== 2 || codec.kind !== 'text' || typeof value.value !== 'string' || !value.value.length) return fail();
      return Object.freeze({ field: filter.field, kind: value.kind, value: String(codec.encode(value.value)) });
    }
    if (value.kind === 'isNull') {
      if (Object.keys(value).length !== 2 || (value.value !== 'true' && value.value !== 'false')) return fail();
      return Object.freeze({ field: filter.field, kind: 'isNull' as const, isNull: value.value === 'true' });
    }
    if (value.kind === 'gt' || value.kind === 'gte' || value.kind === 'lt' || value.kind === 'lte') {
      if (Object.keys(value).length !== 2 || !['integer', 'number', 'decimal', 'date', 'timestamp'].includes(codec.kind)) return fail();
      return Object.freeze({ field: filter.field, kind: value.kind, value: lexeme(value.value) });
    }
    if (
      value.kind !== 'range' ||
      Object.keys(value).some((key) => !['kind', 'min', 'max'].includes(key)) ||
      (!Object.hasOwn(value, 'min') && !Object.hasOwn(value, 'max')) ||
      !['integer', 'number', 'decimal', 'date', 'timestamp'].includes(codec.kind)
    )
      return fail();
    const min = Object.hasOwn(value, 'min') ? lexeme(value.min) : undefined;
    const max = Object.hasOwn(value, 'max') ? lexeme(value.max) : undefined;
    if (
      min !== undefined &&
      max !== undefined &&
      (codec.kind === 'integer'
        ? BigInt(String(min)) > BigInt(String(max))
        : codec.kind === 'decimal'
          ? compareDecimalStrings(String(min), String(max)) > 0
          : codec.kind === 'date'
            ? String(min) > String(max)
            : codec.kind === 'timestamp'
              ? Date.parse(String(min)) > Date.parse(String(max))
              : Number(min) > Number(max))
    )
      return fail();
    return Object.freeze({
      field: filter.field,
      kind: 'range' as const,
      ...(min === undefined ? {} : { min }),
      ...(max === undefined ? {} : { max }),
    });
  });
  return Object.freeze({ stage: 'typed-read-filters' as const, authorization: 'pending' as const, predicates: Object.freeze(predicates) });
}
