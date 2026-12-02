/** Pure result materialization. The checked-view input is trusted program data,
 * not proof of execution, authorization, count bounds or transaction ownership. */
import { isProxy } from 'node:util/types';
import type { createApiReadView } from './apiReadView.js';
import { encodeValidatedRow } from './apiReadRowCodec.js';

const LONE_SURROGATE = /\p{Cs}/u;

const refuse = (): never => {
  throw new Error('API read result is unavailable.');
};
function own(raw: unknown, key: string): unknown {
  if (!raw || typeof raw !== 'object' || isProxy(raw)) return refuse();
  const descriptor = Object.getOwnPropertyDescriptor(raw, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return refuse();
  return descriptor.value;
}
const NATIVE_BUFFER_BYTE_LENGTH = Buffer.byteLength;
function safeStringBytes(value: string): number {
  let ascii = true;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii && Buffer.byteLength === NATIVE_BUFFER_BYTE_LENGTH) return value.length;
  if (!ascii && LONE_SURROGATE.test(value)) return refuse();
  return Buffer.byteLength(value, 'utf8');
}
function captureSafeValue(value: unknown, budget: { bytes: number }, depth: number): unknown {
  if (depth > 32) return refuse();
  if (value === null || typeof value === 'boolean') {
    budget.bytes -= 5;
    if (budget.bytes < 0) return refuse();
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return refuse();
    budget.bytes -= 24;
    if (budget.bytes < 0) return refuse();
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    budget.bytes -= safeStringBytes(value) + 2;
    if (budget.bytes < 0) return refuse();
    return value;
  }
  if (typeof value !== 'object' || isProxy(value)) return refuse();
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
      out.push(captureSafeValue(desc.value, budget, depth + 1));
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return refuse();
  const keys = Reflect.ownKeys(value);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== 'string' || key === '__proto__') return refuse();
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
    budget.bytes -= safeStringBytes(key) + 3;
    if (budget.bytes < 0) return refuse();
    out[key] = captureSafeValue(desc.value, budget, depth + 1);
  }
  return out;
}

/** boundedCount is an actual count execution explicitly capped at 10001 by the
 * caller, NOT a count inferred from ViewDef.limit. This returns no `next` field:
 * a caller must authenticate/mint continuation when more=true before handoff. */
export function materializeApiReadResult(checked: ReturnType<typeof createApiReadView>, raw: unknown, boundedCount?: number) {
  try {
    const plan = checked.plan;
    const rawCols = own(raw, 'columns');
    const rawRows = own(raw, 'rows');
    const fields = plan.stage === 'item-read-request-plan' ? plan.responseFields : plan.fetchFields;
    if (!Array.isArray(rawCols) || isProxy(rawCols) || rawCols.length !== fields.length || !Array.isArray(rawRows) || isProxy(rawRows))
      return refuse();
    for (let i = 0; i < fields.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(rawCols, i);
      if (!desc?.enumerable || !Object.hasOwn(desc, 'value') || desc.value !== fields[i]) return refuse();
    }
    const maxRows = plan.stage === 'item-read-request-plan' ? 2 : plan.limit + 1;
    if (rawRows.length > maxRows) return refuse();
    const budget = { bytes: 8 * 1024 * 1024 };
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < rawRows.length; i++) {
      const rowDesc = Object.getOwnPropertyDescriptor(rawRows, i);
      if (!rowDesc?.enumerable || !Object.hasOwn(rowDesc, 'value')) return refuse();
      const row = rowDesc.value;
      if (!row || typeof row !== 'object' || Array.isArray(row) || isProxy(row)) return refuse();
      const proto = Object.getPrototypeOf(row);
      if (proto !== Object.prototype && proto !== null) return refuse();
      const keys = Reflect.ownKeys(row);
      if (keys.length !== fields.length) return refuse();
      const clean: Record<string, unknown> = Object.create(null);
      for (let j = 0; j < fields.length; j++) {
        const field = fields[j]!;
        const desc = Object.getOwnPropertyDescriptor(row, field);
        if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
        clean[field] = captureSafeValue(desc.value, budget, 1);
      }
      rows.push(clean);
    }
    if (plan.stage === 'item-read-request-plan') {
      if (boundedCount !== undefined || rows.length > 1) return refuse();
      return Object.freeze({
        stage: 'item-read-result' as const,
        authorization: 'pending' as const,
        ...(rows.length === 0
          ? { status: 'not-found' as const }
          : { status: 'found' as const, item: encodeValidatedRow(plan.response, rows[0]!) }),
      });
    }
    if (plan.count ? boundedCount === undefined : boundedCount !== undefined) return refuse();
    let count: Readonly<{ value: number; exact: true; capped: boolean }> | undefined;
    if (boundedCount !== undefined) {
      if (!Number.isSafeInteger(boundedCount) || boundedCount < 0 || boundedCount > 10001 || boundedCount < rows.length) return refuse();
      count = Object.freeze({ value: Math.min(boundedCount, 10000), exact: true, capped: boundedCount > 10000 });
    }
    const more = rows.length > plan.limit;
    const pageLen = more ? plan.limit : rows.length;
    if (count && !count.capped && count.value < pageLen) return refuse();
    const items = Array.from<ReturnType<typeof encodeValidatedRow>>({ length: pageLen });
    for (let i = 0; i < pageLen; i++) items[i] = encodeValidatedRow(plan.response, rows[i]!);
    const boundary = more ? plan.boundary.encode(rows[pageLen - 1]) : undefined;
    return Object.freeze({
      stage: 'list-read-result' as const,
      authorization: 'pending' as const,
      items: Object.freeze(items),
      more,
      ...(boundary ? { boundary } : {}),
      ...(count ? { count } : {}),
    });
  } catch {
    return refuse();
  }
}
