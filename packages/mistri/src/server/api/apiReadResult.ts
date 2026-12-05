/** Pure result materialization. The checked-view input is trusted program data,
 * not proof of execution, authorization, count bounds or transaction ownership. */
import { isProxy } from 'node:util/types';
import { isTrustedSnapshotRows, isTrustedSnapshotTuples } from '@mistriwork/engine/adapters/postgresReadCatalog.js';
import type { createApiReadView } from './apiReadView.js';
import { rowCodecFieldsOf } from './apiReadRowCodec.js';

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
    const rowCount = rawRows.length;
    if (rowCount > maxRows) return refuse();
    const budget = { bytes: 8 * 1024 * 1024 };
    const encoders = rowCodecFieldsOf(plan.response);
    const nativeBytes = Buffer.byteLength === NATIVE_BUFFER_BYTE_LENGTH;
    const trustedTuples = nativeBytes && isTrustedSnapshotTuples(rawRows, fields);
    const trustedSnapshot = !trustedTuples && nativeBytes && isTrustedSnapshotRows(rawRows, fields);

    if (plan.stage === 'item-read-request-plan') {
      if (boundedCount !== undefined || rowCount > 1) return refuse();
      if (rowCount === 0) {
        return Object.freeze({
          stage: 'item-read-result' as const,
          authorization: 'pending' as const,
          status: 'not-found' as const,
        });
      }
      if ((trustedTuples || trustedSnapshot) && encoders && encoders.length === fields.length) {
        const tuple = trustedTuples ? (rawRows[0] as readonly unknown[]) : undefined;
        const row = trustedTuples ? undefined : (rawRows[0] as Record<string, unknown>);
        const encoded: Record<string, unknown> = Object.create(null);
        for (let j = 0; j < fields.length; j++) {
          const field = fields[j]!;
          const val = captureSafeValue(tuple ? tuple[j] : row![field], budget, 1);
          const enc = encoders[j]!;
          if (enc.name !== field) return refuse();
          encoded[field] = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
        }
        return Object.freeze({
          stage: 'item-read-result' as const,
          authorization: 'pending' as const,
          status: 'found' as const,
          item: Object.freeze(encoded) as ReturnType<typeof plan.response.encodeRow>,
        });
      }
      if (trustedTuples) {
        const tuple = rawRows[0] as readonly unknown[];
        const clean: Record<string, unknown> = Object.create(null);
        for (let j = 0; j < fields.length; j++) {
          clean[fields[j]!] = captureSafeValue(tuple[j], budget, 1);
        }
        return Object.freeze({
          stage: 'item-read-result' as const,
          authorization: 'pending' as const,
          status: 'found' as const,
          item: plan.response.encodeRow(clean),
        });
      }
      const rowDesc = Object.getOwnPropertyDescriptor(rawRows, 0);
      if (!rowDesc?.enumerable || !Object.hasOwn(rowDesc, 'value')) return refuse();
      const row = rowDesc.value;
      if (!row || typeof row !== 'object' || Array.isArray(row) || isProxy(row)) return refuse();
      const proto = Object.getPrototypeOf(row);
      if (proto !== Object.prototype && proto !== null) return refuse();
      if (Reflect.ownKeys(row).length !== fields.length) return refuse();
      if (encoders && encoders.length === fields.length) {
        const encoded: Record<string, unknown> = Object.create(null);
        for (let j = 0; j < fields.length; j++) {
          const field = fields[j]!;
          const desc = Object.getOwnPropertyDescriptor(row, field);
          if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
          const val = captureSafeValue(desc.value, budget, 1);
          const enc = encoders[j]!;
          if (enc.name !== field) return refuse();
          encoded[field] = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
        }
        return Object.freeze({
          stage: 'item-read-result' as const,
          authorization: 'pending' as const,
          status: 'found' as const,
          item: Object.freeze(encoded) as ReturnType<typeof plan.response.encodeRow>,
        });
      }
      const clean: Record<string, unknown> = Object.create(null);
      for (let j = 0; j < fields.length; j++) {
        const field = fields[j]!;
        const desc = Object.getOwnPropertyDescriptor(row, field);
        if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
        clean[field] = captureSafeValue(desc.value, budget, 1);
      }
      return Object.freeze({
        stage: 'item-read-result' as const,
        authorization: 'pending' as const,
        status: 'found' as const,
        item: plan.response.encodeRow(clean),
      });
    }

    if (plan.count ? boundedCount === undefined : boundedCount !== undefined) return refuse();
    let count: Readonly<{ value: number; exact: true; capped: boolean }> | undefined;
    if (boundedCount !== undefined) {
      if (!Number.isSafeInteger(boundedCount) || boundedCount < 0 || boundedCount > 10001 || boundedCount < rowCount) return refuse();
      count = Object.freeze({ value: Math.min(boundedCount, 10000), exact: true, capped: boundedCount > 10000 });
    }
    const more = rowCount > plan.limit;
    const pageLen = more ? plan.limit : rowCount;
    if (count && !count.capped && count.value < pageLen) return refuse();

    // Check if encoders align 1-to-1 with fetchFields (common case when sort key is in responseFields).
    let directAligned = encoders !== undefined && encoders.length === fields.length;
    if (directAligned) {
      for (let j = 0; j < fields.length; j++) {
        if (encoders![j]!.name !== fields[j]) {
          directAligned = false;
          break;
        }
      }
    }

    const items = Array.from<ReturnType<typeof plan.response.encodeRow>>({ length: pageLen });
    let boundaryRow: Record<string, unknown> | undefined;

    if ((trustedTuples || trustedSnapshot) && directAligned) {
      for (let i = 0; i < rowCount; i++) {
        const tuple = trustedTuples ? (rawRows[i] as readonly unknown[]) : undefined;
        const row = trustedTuples ? undefined : (rawRows[i] as Record<string, unknown>);
        if (i >= pageLen) {
          for (let j = 0; j < fields.length; j++) captureSafeValue(tuple ? tuple[j] : row![fields[j]!], budget, 1);
          continue;
        }
        const encoded: Record<string, unknown> = Object.create(null);
        const needBoundary = more && i === pageLen - 1;
        const rawBoundary: Record<string, unknown> | undefined = needBoundary ? Object.create(null) : undefined;
        for (let j = 0; j < fields.length; j++) {
          const field = fields[j]!;
          const val = captureSafeValue(tuple ? tuple[j] : row![field], budget, 1);
          if (rawBoundary) rawBoundary[field] = val;
          const enc = encoders![j]!;
          encoded[field] = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
        }
        items[i] = Object.freeze(encoded) as ReturnType<typeof plan.response.encodeRow>;
        if (rawBoundary) boundaryRow = rawBoundary;
      }
    } else if (trustedTuples) {
      for (let i = 0; i < rowCount; i++) {
        const tuple = rawRows[i] as readonly unknown[];
        if (i >= pageLen) {
          for (let j = 0; j < fields.length; j++) captureSafeValue(tuple[j], budget, 1);
          continue;
        }
        const clean: Record<string, unknown> = Object.create(null);
        for (let j = 0; j < fields.length; j++) {
          clean[fields[j]!] = captureSafeValue(tuple[j], budget, 1);
        }
        if (encoders) {
          const encoded: Record<string, unknown> = Object.create(null);
          for (let j = 0; j < encoders.length; j++) {
            const enc = encoders[j]!;
            if (!Object.hasOwn(clean, enc.name)) return refuse();
            const val = clean[enc.name];
            encoded[enc.name] = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
          }
          items[i] = Object.freeze(encoded) as ReturnType<typeof plan.response.encodeRow>;
        } else {
          items[i] = plan.response.encodeRow(clean);
        }
        if (more && i === pageLen - 1) boundaryRow = clean;
      }
    } else {
      for (let i = 0; i < rowCount; i++) {
        const rowDesc = Object.getOwnPropertyDescriptor(rawRows, i);
        if (!rowDesc?.enumerable || !Object.hasOwn(rowDesc, 'value')) return refuse();
        const row = rowDesc.value;
        if (!row || typeof row !== 'object' || Array.isArray(row) || isProxy(row)) return refuse();
        const proto = Object.getPrototypeOf(row);
        if (proto !== Object.prototype && proto !== null) return refuse();
        if (Reflect.ownKeys(row).length !== fields.length) return refuse();

        if (i >= pageLen) {
          // Lookahead row: still validate every cell & budget so malformed/hostile rows fail closed.
          for (let j = 0; j < fields.length; j++) {
            const desc = Object.getOwnPropertyDescriptor(row, fields[j]!);
            if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
            captureSafeValue(desc.value, budget, 1);
          }
          continue;
        }

        if (directAligned) {
          const encoded: Record<string, unknown> = Object.create(null);
          const needBoundary = more && i === pageLen - 1;
          const rawBoundary: Record<string, unknown> | undefined = needBoundary ? Object.create(null) : undefined;
          for (let j = 0; j < fields.length; j++) {
            const field = fields[j]!;
            const desc = Object.getOwnPropertyDescriptor(row, field);
            if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
            const val = captureSafeValue(desc.value, budget, 1);
            if (rawBoundary) rawBoundary[field] = val;
            const enc = encoders![j]!;
            encoded[field] = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
          }
          items[i] = Object.freeze(encoded) as ReturnType<typeof plan.response.encodeRow>;
          if (rawBoundary) boundaryRow = rawBoundary;
        } else {
          const clean: Record<string, unknown> = Object.create(null);
          for (let j = 0; j < fields.length; j++) {
            const field = fields[j]!;
            const desc = Object.getOwnPropertyDescriptor(row, field);
            if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
            clean[field] = captureSafeValue(desc.value, budget, 1);
          }
          if (encoders) {
            const encoded: Record<string, unknown> = Object.create(null);
            for (let j = 0; j < encoders.length; j++) {
              const enc = encoders[j]!;
              if (!Object.hasOwn(clean, enc.name)) return refuse();
              const val = clean[enc.name];
              encoded[enc.name] = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
            }
            items[i] = Object.freeze(encoded) as ReturnType<typeof plan.response.encodeRow>;
          } else {
            items[i] = plan.response.encodeRow(clean);
          }
          if (more && i === pageLen - 1) boundaryRow = clean;
        }
      }
    }

    const boundary = more ? plan.boundary.encode(boundaryRow) : undefined;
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

const NOT_FOUND_BODY = JSON.stringify({ error: { code: 'not_found', message: 'The API request could not be completed.' } });
const keyPrefixCache = new WeakMap<object, readonly string[]>();

function keyPrefixesOf(codec: object, encoders: readonly { readonly name: string }[]): readonly string[] {
  let prefixes = keyPrefixCache.get(codec);
  if (!prefixes) {
    prefixes = encoders.map((enc, i) => (i === 0 ? '{' : ',') + JSON.stringify(enc.name) + ':');
    keyPrefixCache.set(codec, prefixes);
  }
  return prefixes;
}

function encodeJsonString(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 32 || c === 34 || c === 92 || c >= 0xd800) return JSON.stringify(value);
  }
  return '"' + value + '"';
}

function encodeJsonWireValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return encodeJsonString(value);
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return JSON.stringify(value);
}

/**
 * Direct JSON serialization equivalent to `materializeApiReadResult` + `JSON.stringify`,
 * avoiding intermediate per-row `Object.create(null)` + `Object.freeze()` allocations on
 * the HTTP transport hot path while enforcing identical validation, budget, and codec rules.
 */
export function serializeApiReadResult(
  checked: ReturnType<typeof createApiReadView>,
  raw: unknown,
  boundedCount: number | undefined,
  sealNext?: (boundary: unknown) => string,
): Readonly<{ status: 200 | 404; body: string }> {
  try {
    const plan = checked.plan;
    const encoders = rowCodecFieldsOf(plan.response);
    if (!encoders) {
      const wire = materializeApiReadResult(checked, raw, boundedCount);
      if (wire.stage === 'item-read-result') {
        return wire.status === 'not-found'
          ? Object.freeze({ status: 404 as const, body: NOT_FOUND_BODY })
          : Object.freeze({ status: 200 as const, body: JSON.stringify(wire.item) });
      }
      return Object.freeze({
        status: 200 as const,
        body: JSON.stringify({
          items: wire.items,
          next: wire.more ? sealNext!(wire.boundary) : null,
          ...(wire.count ? { count: wire.count } : {}),
        }),
      });
    }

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
    const rowCount = rawRows.length;
    if (rowCount > maxRows) return refuse();
    const budget = { bytes: 8 * 1024 * 1024 };
    const nativeBytes = Buffer.byteLength === NATIVE_BUFFER_BYTE_LENGTH;
    const trustedTuples = nativeBytes && isTrustedSnapshotTuples(rawRows, fields);
    const trustedSnapshot = !trustedTuples && nativeBytes && isTrustedSnapshotRows(rawRows, fields);
    const prefixes = keyPrefixesOf(plan.response, encoders);

    if (plan.stage === 'item-read-request-plan') {
      if (boundedCount !== undefined || rowCount > 1) return refuse();
      if (rowCount === 0) return Object.freeze({ status: 404 as const, body: NOT_FOUND_BODY });
      if (encoders.length !== fields.length) {
        const wire = materializeApiReadResult(checked, raw, boundedCount);
        return wire.stage === 'item-read-result' && wire.status === 'found'
          ? Object.freeze({ status: 200 as const, body: JSON.stringify(wire.item) })
          : Object.freeze({ status: 404 as const, body: NOT_FOUND_BODY });
      }
      if (trustedTuples) {
        const tuple = rawRows[0] as readonly unknown[];
        let json = '';
        for (let j = 0; j < fields.length; j++) {
          const field = fields[j]!;
          const val = captureSafeValue(tuple[j], budget, 1);
          const enc = encoders[j]!;
          if (enc.name !== field) return refuse();
          const wireVal = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
          json += prefixes[j]! + encodeJsonWireValue(wireVal);
        }
        json += '}';
        return Object.freeze({ status: 200 as const, body: json });
      }
      let row: Record<string, unknown>;
      if (trustedSnapshot) {
        row = rawRows[0] as Record<string, unknown>;
      } else {
        const rowDesc = Object.getOwnPropertyDescriptor(rawRows, 0);
        if (!rowDesc?.enumerable || !Object.hasOwn(rowDesc, 'value')) return refuse();
        const candidate = rowDesc.value;
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || isProxy(candidate)) return refuse();
        const proto = Object.getPrototypeOf(candidate);
        if (proto !== Object.prototype && proto !== null) return refuse();
        if (Reflect.ownKeys(candidate).length !== fields.length) return refuse();
        row = candidate as Record<string, unknown>;
      }
      let json = '';
      for (let j = 0; j < fields.length; j++) {
        const field = fields[j]!;
        let rawVal: unknown;
        if (trustedSnapshot) {
          rawVal = row[field];
        } else {
          const desc = Object.getOwnPropertyDescriptor(row, field);
          if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
          rawVal = desc.value;
        }
        const val = captureSafeValue(rawVal, budget, 1);
        const enc = encoders[j]!;
        if (enc.name !== field) return refuse();
        const wireVal = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
        json += prefixes[j]! + encodeJsonWireValue(wireVal);
      }
      json += '}';
      return Object.freeze({ status: 200 as const, body: json });
    }

    if (plan.count ? boundedCount === undefined : boundedCount !== undefined) return refuse();
    let count: Readonly<{ value: number; exact: true; capped: boolean }> | undefined;
    if (boundedCount !== undefined) {
      if (!Number.isSafeInteger(boundedCount) || boundedCount < 0 || boundedCount > 10001 || boundedCount < rowCount) return refuse();
      count = Object.freeze({ value: Math.min(boundedCount, 10000), exact: true, capped: boundedCount > 10000 });
    }
    const more = rowCount > plan.limit;
    const pageLen = more ? plan.limit : rowCount;
    if (count && !count.capped && count.value < pageLen) return refuse();

    let directAligned = encoders.length === fields.length;
    if (directAligned) {
      for (let j = 0; j < fields.length; j++) {
        if (encoders[j]!.name !== fields[j]) {
          directAligned = false;
          break;
        }
      }
    }
    if (!directAligned) {
      const wire = materializeApiReadResult(checked, raw, boundedCount);
      if (wire.stage !== 'list-read-result') return refuse();
      return Object.freeze({
        status: 200 as const,
        body: JSON.stringify({
          items: wire.items,
          next: wire.more ? sealNext!(wire.boundary) : null,
          ...(wire.count ? { count: wire.count } : {}),
        }),
      });
    }

    let body = '{"items":[';
    let boundaryRow: Record<string, unknown> | undefined;

    if (trustedTuples || trustedSnapshot) {
      let budgetBytes = budget.bytes;
      for (let i = 0; i < rowCount; i++) {
        const tuple = trustedTuples ? (rawRows[i] as readonly unknown[]) : undefined;
        const row = trustedTuples ? undefined : (rawRows[i] as Record<string, unknown>);
        if (i >= pageLen) {
          budget.bytes = budgetBytes;
          for (let j = 0; j < fields.length; j++) {
            captureSafeValue(tuple ? tuple[j] : row![fields[j]!], budget, 1);
          }
          budgetBytes = budget.bytes;
          continue;
        }
        if (i > 0) body += ',';
        const needBoundary = more && i === pageLen - 1;
        const rawBoundary: Record<string, unknown> | undefined = needBoundary ? Object.create(null) : undefined;
        for (let j = 0; j < fields.length; j++) {
          const field = fields[j]!;
          const rawVal = tuple ? tuple[j] : row![field];
          const enc = encoders[j]!;
          if (typeof rawVal === 'string') {
            const len = rawVal.length;
            let ascii = true;
            let needsEscape = false;
            for (let k = 0; k < len; k++) {
              const c = rawVal.charCodeAt(k);
              if (c >= 0x80) {
                ascii = false;
                if (c >= 0xd800) needsEscape = true;
                break;
              }
              if (c < 32 || c === 34 || c === 92) needsEscape = true;
            }
            if (ascii) {
              budgetBytes -= len + 2;
            } else {
              if (LONE_SURROGATE.test(rawVal)) return refuse();
              budgetBytes -= Buffer.byteLength(rawVal, 'utf8') + 2;
            }
            if (budgetBytes < 0) return refuse();
            if (rawBoundary) rawBoundary[field] = rawVal;
            const wireVal = enc.encode(rawVal);
            if (wireVal === rawVal) {
              body += prefixes[j]! + (ascii && !needsEscape ? '"' + rawVal + '"' : encodeJsonString(rawVal));
            } else {
              body += prefixes[j]! + encodeJsonWireValue(wireVal);
            }
          } else if (typeof rawVal === 'number') {
            if (!Number.isFinite(rawVal)) return refuse();
            budgetBytes -= 24;
            if (budgetBytes < 0) return refuse();
            const val = Object.is(rawVal, -0) ? 0 : rawVal;
            if (rawBoundary) rawBoundary[field] = val;
            const wireVal = enc.encode(val);
            body += prefixes[j]! + (typeof wireVal === 'number' ? String(wireVal) : encodeJsonWireValue(wireVal));
          } else if (rawVal === null || typeof rawVal === 'boolean') {
            budgetBytes -= 5;
            if (budgetBytes < 0) return refuse();
            if (rawBoundary) rawBoundary[field] = rawVal;
            const wireVal = rawVal === null ? (enc.nullable ? null : refuse()) : enc.encode(rawVal);
            body += prefixes[j]! + encodeJsonWireValue(wireVal);
          } else {
            budget.bytes = budgetBytes;
            const val = captureSafeValue(rawVal, budget, 1);
            budgetBytes = budget.bytes;
            if (rawBoundary) rawBoundary[field] = val;
            const wireVal = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
            body += prefixes[j]! + encodeJsonWireValue(wireVal);
          }
        }
        body += '}';
        if (rawBoundary) boundaryRow = rawBoundary;
      }
      budget.bytes = budgetBytes;
    } else {
      for (let i = 0; i < rowCount; i++) {
        const rowDesc = Object.getOwnPropertyDescriptor(rawRows, i);
        if (!rowDesc?.enumerable || !Object.hasOwn(rowDesc, 'value')) return refuse();
        const row = rowDesc.value;
        if (!row || typeof row !== 'object' || Array.isArray(row) || isProxy(row)) return refuse();
        const proto = Object.getPrototypeOf(row);
        if (proto !== Object.prototype && proto !== null) return refuse();
        if (Reflect.ownKeys(row).length !== fields.length) return refuse();
        if (i >= pageLen) {
          for (let j = 0; j < fields.length; j++) {
            const desc = Object.getOwnPropertyDescriptor(row, fields[j]!);
            if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
            captureSafeValue(desc.value, budget, 1);
          }
          continue;
        }
        if (i > 0) body += ',';
        const needBoundary = more && i === pageLen - 1;
        const rawBoundary: Record<string, unknown> | undefined = needBoundary ? Object.create(null) : undefined;
        for (let j = 0; j < fields.length; j++) {
          const field = fields[j]!;
          const desc = Object.getOwnPropertyDescriptor(row, field);
          if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
          const val = captureSafeValue(desc.value, budget, 1);
          if (rawBoundary) rawBoundary[field] = val;
          const enc = encoders[j]!;
          const wireVal = val === null ? (enc.nullable ? null : refuse()) : enc.encode(val);
          body += prefixes[j]! + encodeJsonWireValue(wireVal);
        }
        body += '}';
        if (rawBoundary) boundaryRow = rawBoundary;
      }
    }

    const next = more ? sealNext!(plan.boundary.encode(boundaryRow)) : null;
    body += '],"next":' + (next === null ? 'null' : encodeJsonString(next));
    if (count) {
      body += `,"count":{"value":${count.value},"exact":true,"capped":${count.capped}}`;
    }
    body += '}';
    return Object.freeze({ status: 200 as const, body });
  } catch {
    return refuse();
  }
}
