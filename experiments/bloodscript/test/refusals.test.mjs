/** What the compiler says about a page that is wrong: where, what, and the way out. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compiler } from '../bs.mjs';
import { work } from './fixtures.mjs';

const bs = compiler();
const file = join(work('refusals'), 'page.bs');
const say = (source) => {
  writeFileSync(file, source);
  const { stderr } = spawnSync(bs, ['check', file], { encoding: 'utf8' });
  return stderr.split('\n')[0].replace(`${file}:`, '');
};
const body = (nodes, takes = 't: text, m: text?, n: int, xs: [text], v: V, go: action?') =>
  say(`type V { id: int  note: text? }\ncomponent C(${takes}) {\n${nodes}\n}`);

const CASES = [
  ['= title', '3:3: there is no `title` here'],
  ['= v.nite', '3:5: V has no `nite`; did you mean note?'],
  ['= "{m}"', '3:5: a text holds a text or a number, and this is text?: say what stands in with `??`'],
  ['= v', '3:3: a page draws a text or a number, and this is V'],
  ['if t { }', '3:4: a condition is a bool or a value that may be missing, and this is text'],
  ['if m { = "{m}" }', ''],
  ['if v.note { = "{v.note}" }', ''],
  ['if v.note { } else { = "{v.note}" }', '3:26: a text holds a text or a number, and this is text?: say what stands in with `??`'],
  ['if v.note { each v in xs { = v.note } }', '3:32: text has no fields'],
  ['each x in t { }', '3:11: `each` goes through a list, and this is text'],
  ['p tabindex=1', '3:3: write this attribute `tabIndex`, as React does'],
  ['p style="color: red"', '3:3: a style is written a property at a time: `style.background-color=…`'],
  ['p style.backgroundColor=t', '3:3: write this property as CSS does, such as `style.background-color`'],
  ['p style.width=n', '3:15: `style.width` takes a text, and this is int'],
  ['p title.x=t', '3:3: `title.x` is not an attribute: only `style` has properties'],
  ['p onClick="go()"', '3:12: `onClick` takes an action, and this is text'],
  ['p onclick=go', '3:3: a handler is written with a capital, such as `onClick`'],
  ['p hidden="yes"', '3:11: `hidden` takes a bool, and this is text'],
  ['p dangerouslySetInnerHTML=t', "3:3: `dangerouslySetInnerHTML` is React's own and has no meaning in a page"],
  ['br { "x" }', '3:1: `br` holds nothing'],
  ['script { "x" }', '3:1: a page does not draw `script` yet'],
  ['D', '3:1: there is no component `D`; did you mean C?'],
  ['C t=t', '3:1: C needs `n`: int'],
  ['eahc x in xs { }', '3:1: there is no element `eahc`; did you mean each?'],
  ['= fixd(n, 1)', '3:3: there is no function `fixd`; did you mean fixed?'],
  ['= t + "x"', '3:3: texts are put together in one: "{a} {b}"'],
];

for (const [nodes, want] of CASES) {
  test(nodes, () => assert.ok(body(nodes).startsWith(want) && (want !== '' || body(nodes) === ''), `said: ${body(nodes)}`));
}

test('a type that holds itself, and a Blood name that is not one', () => {
  assert.match(say('type A { b: B? }\ntype B { a: A }'), /^1:6: `A` holds itself; put the inner one in a list/);
  assert.match(say('use f(a: int) -> int from "x; evil()"'), /^1:28: `x; evil\(\)` is not the name of something in Blood/);
});
