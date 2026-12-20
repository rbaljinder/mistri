/** Pure predicate composition. Boundary data is NOT a verified cursor,
 * authorization or a checked execution plan. No SQL or transport admission. */
import { isProxy } from 'node:util/types';
import { snapshot } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { OPS } from '@mistriwork/engine/shared/filter.js';
import type { ViewDef, ViewCondition } from '@mistriwork/engine/shared/viewPaths.js';

type Term =
  | Readonly<{ field: string; operator: '=' | '>' | '<' | 'in'; value: string | number | boolean | readonly string[] }>
  | Readonly<{ field: string; operator: 'isNull'; value?: undefined }>;
const refuse = (): never => {
  throw new Error('API read continuation is invalid or exceeds its bounds.');
};
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse();
  return value as Record<string, unknown>;
};
const scalar = (value: unknown) =>
  typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
const LONE_SURROGATE = /\p{Cs}/u;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/;
const STITCHED_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?(?![\s\S])/;
const verifiedFrozenViews = new WeakSet<object>();

function isSafeFrozenPlain(value: unknown, depth: number, budget: { bytes: number }): boolean {
  if (depth > 24 || budget.bytes < 0) return false;
  if (value === null || typeof value === 'boolean') {
    budget.bytes -= 5;
    return budget.bytes >= 0;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) return false;
    budget.bytes -= 24;
    return budget.bytes >= 0;
  }
  if (typeof value === 'string') {
    if (LONE_SURROGATE.test(value)) return false;
    budget.bytes -= value.length * 3 + 2;
    return budget.bytes >= 0;
  }
  if (typeof value !== 'object' || isProxy(value) || !Object.isFrozen(value)) return false;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== value.length + 1) return false;
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return false;
      if (!isSafeFrozenPlain(desc.value, depth + 1, budget)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || LONE_SURROGATE.test(key)) return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return false;
    budget.bytes -= key.length * 3 + 3;
    if (!isSafeFrozenPlain(desc.value, depth + 1, budget)) return false;
  }
  return true;
}

function captureFrozenView(view: ViewDef): Record<string, unknown> {
  if (view && typeof view === 'object') {
    if (verifiedFrozenViews.has(view)) return view as unknown as Record<string, unknown>;
    if (Object.isFrozen(view) && !Array.isArray(view) && !isProxy(view)) {
      const budget = { bytes: 1_048_576 };
      if (isSafeFrozenPlain(view, 0, budget)) {
        verifiedFrozenViews.add(view);
        return view as unknown as Record<string, unknown>;
      }
    }
  }
  return object(snapshot(view, 1048576).value);
}

function groups(raw: unknown): unknown[][] {
  if (!Array.isArray(raw) || raw.length > 128) return refuse();
  let total = 0;
  for (const group of raw) {
    if (!Array.isArray(group) || group.length > 128 || (total += group.length) > 2048) return refuse();
  }
  return raw;
}

function parseBranchTerm(raw: unknown, allowStitched = false): ViewCondition {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || isProxy(raw)) return refuse();
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return refuse();
  const keys = Reflect.ownKeys(raw);
  let field: unknown;
  let operator: unknown;
  let value: unknown;
  let hasValue = false;
  let collation: unknown;
  let hasCollation = false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k !== 'string') return refuse();
    const desc = Object.getOwnPropertyDescriptor(raw, k);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
    if (k === 'field') field = desc.value;
    else if (k === 'operator') operator = desc.value;
    else if (k === 'value') {
      value = desc.value;
      hasValue = true;
    } else if (k === 'collation') {
      collation = desc.value;
      hasCollation = true;
    } else return refuse();
  }
  const fieldPattern = allowStitched ? STITCHED_FIELD_RE : FIELD_RE;
  if (typeof field !== 'string' || !fieldPattern.test(field)) return refuse();
  // A nullable sort's step: at its null, or past a value into its nulls (apiReadBoundary).
  if (operator === 'isNull' && !hasValue && !hasCollation && keys.length === 2) {
    return Object.freeze({ path: field, op: 'isNull' as const });
  }
  if (!hasValue) return refuse();
  if (hasCollation && collation !== 'binary') return refuse();
  if (keys.length !== (hasCollation ? 4 : 3)) return refuse();
  // A vocabulary's step past a value: the values after it, named (apiReadBoundary).
  if (operator === 'in') {
    if (hasCollation || !Array.isArray(value) || !value.length || value.length > 256 || isProxy(value)) return refuse();
    const copied: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const d = Object.getOwnPropertyDescriptor(value, i);
      if (!d?.enumerable || !Object.hasOwn(d, 'value') || typeof d.value !== 'string' || LONE_SURROGATE.test(d.value)) return refuse();
      copied.push(d.value);
    }
    return Object.freeze({ path: field, op: 'in' as const, value: Object.freeze(copied) as unknown as string[] });
  }
  if (operator !== '=' && operator !== '>' && operator !== '<') return refuse();
  if (!scalar(value)) return refuse();
  if (typeof value === 'string' && LONE_SURROGATE.test(value)) return refuse();
  const normVal = typeof value === 'number' && Object.is(value, -0) ? 0 : (value as string | number | boolean);
  return Object.freeze({
    path: field,
    op: operator,
    value: normVal,
    ...(hasCollation ? { collation: 'binary' as const } : {}),
  });
}

/** Trusted structural ViewDef only: authored text would supersede the filter.
 * `count` retains the complete original definition, including its limit; the
 * count executor owns its existing independent cap. Neither definition admits
 * execution. Snapshots reject accessors/proxies/undefined/non-JSON metadata. */
export function composeApiReadContinuation(view: ViewDef, branches: readonly (readonly Term[])[]) {
  try {
    const captured = captureFrozenView(view);
    if (
      typeof captured.id !== 'string' ||
      typeof captured.name !== 'string' ||
      typeof captured.base !== 'string' ||
      !Array.isArray(captured.columns) ||
      Object.hasOwn(captured, 'text')
    )
      return refuse();
    const allowStitched = Boolean(
      captured.stitched && typeof captured.stitched === 'object' && (captured.stitched as { allowSort?: unknown }).allowSort === true,
    );
    const baseline = captured.filter === undefined ? [] : groups(object(captured.filter).groups);
    for (const group of baseline)
      for (const raw of group) {
        const term = object(raw);
        if (
          typeof term.path !== 'string' ||
          !term.path ||
          typeof term.op !== 'string' ||
          !OPS.has(term.op) ||
          Object.keys(term).some((key) => key !== 'path' && key !== 'op' && key !== 'value') ||
          (term.value !== undefined &&
            !scalar(term.value) &&
            !(
              Array.isArray(term.value) &&
              term.value.every((value) => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
            ))
        )
          return refuse();
      }
    if (
      !Array.isArray(branches) ||
      isProxy(branches) ||
      Object.getPrototypeOf(branches) !== Array.prototype ||
      !branches.length ||
      branches.length > 128
    )
      return refuse();
    let branchTotal = 0;
    const suffix: ViewCondition[][] = [];
    for (let b = 0; b < branches.length; b++) {
      const bDesc = Object.getOwnPropertyDescriptor(branches, b);
      if (!bDesc?.enumerable || !Object.hasOwn(bDesc, 'value')) return refuse();
      const group = bDesc.value;
      if (
        !Array.isArray(group) ||
        isProxy(group) ||
        Object.getPrototypeOf(group) !== Array.prototype ||
        !group.length ||
        group.length > 128 ||
        (branchTotal += group.length) > 2048
      )
        return refuse();
      const outGroup: ViewCondition[] = [];
      for (let t = 0; t < group.length; t++) {
        const tDesc = Object.getOwnPropertyDescriptor(group, t);
        if (!tDesc?.enumerable || !Object.hasOwn(tDesc, 'value')) return refuse();
        outGroup.push(parseBranchTerm(tDesc.value, allowStitched));
      }
      suffix.push(outGroup);
    }
    // Match buildWhere's empty-group convention: it ignores empty groups;
    // when none remain, the whole original filter is unrestricted.
    const nonempty = baseline.filter((group) => group.length);
    const starting = nonempty.length ? nonempty : [[]];
    if (starting.length * suffix.length > 128) return refuse();
    let total = 0;
    for (const group of starting)
      for (const tail of suffix) {
        const size = group.length + tail.length;
        if (size > 128 || (total += size) > 2048) return refuse();
      }
    const continued: unknown[][] = [];
    for (let s = 0; s < starting.length; s++) {
      const baseGroup = starting[s]!;
      for (let t = 0; t < suffix.length; t++) {
        continued.push(Object.freeze([...baseGroup, ...suffix[t]!]) as unknown[]);
      }
    }
    const rows = Object.freeze({
      ...captured,
      filter: Object.freeze({ ...(captured.filter as object), groups: Object.freeze(continued) }),
    });
    return Object.freeze({
      stage: 'read-continuation-composition' as const,
      authorization: 'pending' as const,
      cursorVerification: 'pending' as const,
      rows: rows as unknown as ViewDef,
      count: captured as unknown as ViewDef,
    });
  } catch {
    return refuse();
  }
}
