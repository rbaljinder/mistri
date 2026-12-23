/**
 * What a page composed on the server reads from its own routes is what a
 * fetch would have read (engine server/http/keptJson.ts): the structural form
 * agrees with JSON's text and back on every shape, says so where it cannot,
 * and a part that outlives its request is one frozen object with one text.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOT_PLAIN, jsonPlain, jsonText, keepJson } from '../packages/engine/src/server/http/keptJson.js';

const roundTrip = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test('a body is what JSON would have made of it', () => {
  const bodies: unknown[] = [
    null,
    '',
    'x',
    0,
    false,
    [],
    {},
    { a: undefined },
    { a: 1, b: undefined, c: { d: undefined, e: [{ f: undefined, g: 2 }] } },
    { '10': 'ten', '9': 'nine', b: undefined, a: [null, true, 'x'] },
    [{ a: undefined }, { a: 1 }, [false, { b: undefined }]],
    Object.assign(Object.create(null) as object, { a: undefined, b: 1 }),
  ];
  for (const body of bodies) {
    const plain = jsonPlain(body);
    assert.notEqual(plain, NOT_PLAIN);
    assert.equal(JSON.stringify(plain), JSON.stringify(body));
    if (Object.getPrototypeOf(body ?? {}) !== null) assert.deepStrictEqual(plain, roundTrip(body));
  }
});

test('a branch with nothing to drop is shared, and the body handed in is never written to', () => {
  const whole = { rows: [{ id: 1 }], n: 1 };
  assert.equal(jsonPlain(whole), whole);
  const body = { rows: whole.rows, gone: undefined };
  const plain = jsonPlain(body) as typeof body;
  assert.equal(plain.rows, whole.rows);
  assert.deepEqual(Object.keys(plain), ['rows']);
  assert.deepEqual(Object.keys(body), ['rows', 'gone']);
});

test('what only the rules of JSON can say is left to JSON', () => {
  let deep: unknown = 1;
  for (let i = 0; i < 20; i++) deep = { deep };
  const refused: unknown[] = [
    new Date(0),
    { at: new Date(0) },
    { toJSON: () => 1 },
    NaN,
    { n: Infinity },
    [undefined],
    { of: new Map() },
    { run: () => 1 },
    1n,
    deep,
  ];
  for (const [i, value] of refused.entries()) {
    assert.equal(jsonPlain(value), NOT_PLAIN, `#${i}`);
    assert.equal(jsonPlain({ gone: undefined, value }), NOT_PLAIN, `#${i}, inside a body`);
  }
  /* Copied by assignment, this name would set a prototype instead of a key. */
  const named = JSON.parse('{"__proto__":{"polluted":true},"x":1}') as Record<string, unknown>;
  named.gone = undefined;
  assert.equal(jsonPlain(named), NOT_PLAIN);
});

test('a part kept for good becomes one frozen object, detached from the one it was made from', () => {
  const part = { views: { a: { title: 'A', note: undefined } } };
  keepJson(part);
  jsonPlain({ part });
  const second = (jsonPlain({ part }) as { part: typeof part }).part;
  const third = (jsonPlain({ part, more: 1 }) as { part: typeof part }).part;
  assert.equal(second, third);
  assert.notEqual(second, part);
  assert.deepStrictEqual(second, roundTrip(part));
  assert.ok(Object.isFrozen(second) && Object.isFrozen(second.views.a));
  assert.ok(!Object.isFrozen(part), 'the server’s own object is left as it was');
});

test('a part JSON alone can say is never kept', () => {
  const part = { at: new Date(0) };
  keepJson(part);
  for (let i = 0; i < 3; i++) assert.equal(jsonPlain({ part }), NOT_PLAIN);
});

test('text with a kept part in it is the text JSON.stringify writes', () => {
  const part = { 'é"\u2028': '</script>', list: [1, { a: undefined, b: null }] };
  keepJson(part);
  for (let i = 0; i < 4; i++) {
    const body = {
      n: i,
      gone: undefined,
      run: () => 1,
      parts: [jsonPlain(part), undefined, 2],
      at: { at: new Date(0), inner: jsonPlain(part) },
    };
    assert.equal(jsonText(body), JSON.stringify(body));
  }
  for (const value of [undefined, null, 1, 'x', [], {}, [undefined], { toJSON: () => 'said' }])
    assert.equal(jsonText(value), JSON.stringify(value));
});
