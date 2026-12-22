/**
 * What a body is once it has been through JSON, without going through JSON.
 *
 * A page the server draws asks its own routes in memory (captured.ts), and
 * each answer must be what a fetch would have read: `JSON.parse` of
 * `JSON.stringify`. A body that already is that is handed over as it is. One
 * key left `undefined` was enough to send the whole body through text and
 * back, and every catalog, App and page definition has some, so each page
 * view wrote out and re-read all three — and handed on new objects each time,
 * so nothing kept by their identity (an App's address book) was ever found.
 *
 * `jsonPlain` drops those keys instead, copying only the branches that hold
 * one. The parts that outlive a request (`keepJson`: a served catalog, an
 * App's definition as a role is served it) are made plain once, detached and
 * frozen, and that one object is handed to every request, its text beside it.
 */

/** A value `jsonPlain` cannot say structurally: the caller goes through JSON text instead. */
export const NOT_PLAIN = Symbol('not plain');

const MAX_DEPTH = 12;

interface Kept {
  /** Met once already: a part made for one request is never worth detaching. */
  met: boolean;
  plain?: object;
}
const kept = new WeakMap<object, Kept>();
/* The plain forms made here, and the text of each once a page has carried it. */
const texts = new WeakMap<object, { text?: string }>();

/** Say that `value` is never changed once it is served, so its JSON is made once and kept as long as it lives. */
export function keepJson(value: unknown): void {
  if (value !== null && typeof value === 'object' && !kept.has(value)) kept.set(value, { met: false });
}

function freezeDeep(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const inner of Object.values(value)) freezeDeep(inner);
  Object.freeze(value);
}

/**
 * `value` as `JSON.parse(JSON.stringify(value))` would give it: itself where
 * it already is that, otherwise a copy of the branches that hold an
 * `undefined` key, sharing the rest. NOT_PLAIN for what only JSON's own rules
 * can say (a Date, a `toJSON`, a non-finite number, an `undefined` in a list)
 * and past a depth no answer reaches.
 */
export function jsonPlain(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NOT_PLAIN;
  if (typeof value !== 'object' || depth > MAX_DEPTH) return NOT_PLAIN;
  const held = kept.get(value);
  if (held?.plain) return held.plain;
  if (held?.met) {
    if (walk(value, depth) === NOT_PLAIN) return NOT_PLAIN;
    held.plain = JSON.parse(JSON.stringify(value)) as object;
    freezeDeep(held.plain);
    texts.set(held.plain, {});
    return held.plain;
  }
  if (held) held.met = true;
  return walk(value, depth);
}

function walk(value: object, depth: number): unknown {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const inner = jsonPlain(value[i], depth + 1);
      if (inner === NOT_PLAIN) return NOT_PLAIN;
      if (copy) copy.push(inner);
      else if (inner !== value[i]) copy = [...value.slice(0, i), inner];
    }
    return copy ?? value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return NOT_PLAIN;
  const record = value as Record<string, unknown>;
  if (typeof record.toJSON === 'function') return NOT_PLAIN;
  const keys = Object.keys(record);
  let copy: Record<string, unknown> | undefined;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const item = record[key];
    const inner = item === undefined ? undefined : jsonPlain(item, depth + 1);
    if (inner === NOT_PLAIN) return NOT_PLAIN;
    if (!copy && (item === undefined || inner !== item)) {
      copy = {};
      for (let before = 0; before < i; before++) {
        if (keys[before] === '__proto__') return NOT_PLAIN;
        copy[keys[before]!] = record[keys[before]!];
      }
    }
    if (copy && item !== undefined) {
      // Assigned, this name would set the copy's prototype rather than a key.
      if (key === '__proto__') return NOT_PLAIN;
      copy[key] = inner;
    }
  }
  return copy ?? value;
}

const keptTextIn = (value: unknown, depth: number): boolean =>
  value !== null &&
  typeof value === 'object' &&
  (texts.has(value) ||
    (depth > 0 &&
      (Array.isArray(value)
        ? keptTextIn(value[0], depth - 1)
        : Object.getPrototypeOf(value) === Object.prototype &&
          typeof (value as { toJSON?: unknown }).toJSON !== 'function' &&
          Object.values(value).some((inner) => keptTextIn(inner, depth - 1)))));

/** `JSON.stringify(value)`, with the text of each kept part near its top written once and used again. */
export function jsonText(value: unknown, depth = 4): string {
  if (!keptTextIn(value, depth)) return JSON.stringify(value);
  const own = texts.get(value as object);
  if (own) return (own.text ??= JSON.stringify(value));
  if (Array.isArray(value)) return `[${value.map((inner) => jsonText(inner, depth - 1) ?? 'null').join(',')}]`;
  let out = '';
  for (const [key, inner] of Object.entries(value as object)) {
    const text = jsonText(inner, depth - 1);
    if (text !== undefined) out += `${out ? ',' : ''}${JSON.stringify(key)}:${text}`;
  }
  return `{${out}}`;
}

/** `value` as its JSON says it, detached, frozen and with its text kept beside it, and the bytes that holds; none for what JSON cannot say. */
export function fixedJson(value: unknown): { value: object; weight: number } | undefined {
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  const plain = JSON.parse(text) as unknown;
  if (plain === null || typeof plain !== 'object') return undefined;
  freezeDeep(plain);
  kept.set(plain, { met: true, plain });
  texts.set(plain, { text });
  // The text and, roughly, the objects it was read into.
  return { value: plain, weight: text.length * 4 };
}
