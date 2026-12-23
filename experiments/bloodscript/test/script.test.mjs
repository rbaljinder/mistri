/** Scripts, as a shell runs them: by their first line, with arguments and pipes, and told what is wrong by line. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { compiler } from '../bs.mjs';
import { ROOT, work } from './fixtures.mjs';

const dir = work('script');
symlinkSync(compiler(), join(dir, 'bs'));
const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, XDG_CACHE_HOME: join(dir, 'cache') };
const run = (file, args = [], input = '') => spawnSync(file, args, { encoding: 'utf8', env, input });
let made = 0;
const script = (source, args, input) => {
  const file = join(dir, `s${(made += 1)}.bs`);
  writeFileSync(file, source, { mode: 0o755 });
  const { status, stdout, stderr } = run('bs', [file, ...(args ?? [])], input);
  return { status, stdout, stderr: stderr.replaceAll(file, 'FILE') };
};

test('a script runs by its own first line, and is built once', () => {
  const hello = join(ROOT, 'examples/hello.bs');
  assert.match(run(hello, ['Ada', 'Grace Hopper']).stdout, /^Hello, Ada!\nHello, Grace Hopper!\n2 greeted on \w+\n$/);
  const before = readdirSync(join(dir, 'cache/bloodscript'));
  assert.match(run(hello).stdout, /^Hello, everyone!\n1 greeted/);
  assert.deepEqual(readdirSync(join(dir, 'cache/bloodscript')), before);
});

test('two first runs at once both run', async () => {
  const file = join(dir, 'twice.bs');
  writeFileSync(file, 'say("once")\n');
  const one = () =>
    new Promise((done) => {
      let out = '';
      const child = spawn('bs', [file], { env });
      child.stdout.on('data', (chunk) => (out += chunk));
      child.once('close', (code) => done(`${code} ${out}`));
    });
  assert.deepEqual(await Promise.all([one(), one()]), ['0 once\n', '0 once\n']);
});

test('a script pipes, fails and says how it ended', () => {
  assert.deepEqual(script('let t = input()?\nsay(t.trim().len())\nif t.len() > 3 { return 7 }\n', [], 'hello\n'), {
    status: 7,
    stdout: '5\n',
    stderr: '',
  });
  assert.deepEqual(script('say("a")\nsh"false".run()?\nsay("b")\n'), { status: 1, stdout: 'a\n', stderr: 'false ended with 1\n' });
  assert.deepEqual(script('say(read("/nope")?)\n'), { status: 1, stdout: '', stderr: '/nope: No such file or directory\n' });
  const own = script(
    'struct Odd { n: i64 }\nfn half(n: i64) -> i64 fails { Odd } {\n  if n % 2 == 1 { fail Odd { n } }\n  n / 2\n}\nsay(half(8)?)\nsay(half(3)?)\n',
  );
  assert.deepEqual([own.status, own.stdout], [1, '4\n']);
  assert.match(own.stderr, /n: 3/);
});

test('what a command is given is one argument, whatever is in it', () => {
  const { stdout } = script('for a in args { say(sh"printf [%s] $a".text()?) }\n', ['a b; echo c', '$(id)', '', '-n "x"']);
  assert.equal(stdout, '[a b; echo c]\n[$(id)]\n[]\n[-n "x"]\n');
  assert.match(script('sh"ls | wc".run()?\n').stderr, /this is not one command/);
});

test('declarations may follow what uses them, and braces in texts and comments are only text', () => {
  const { stdout, stderr } = script(`#!/usr/bin/env bs
say(shown(2))   // }
let c: u8 = '{'
say("\${"}"} \${c == '{'} {")

/// Doubled. {
@derive(Copy)
struct Two { n: i64 }
fn shown(n: i64) -> str {
    let t = Two { n: n * 2 } // {
    "\${t.n}}"
}
let after: Vec<i64> = [
    1,
    2,
]
say(after.len())
`);
  assert.equal(stderr, '');
  assert.equal(stdout, '4}\n} true {\n2\n');
});

test('a mistake is placed in the script', () => {
  assert.match(
    script('#!/usr/bin/env bs\nfn twice(n: i64) -> i64 { n * 2 }\n\nsay(twice("x"))\n').stderr,
    /expected `i64`, found `str`.* at FILE:4:11/,
  );
  assert.match(script('fn f() -> i64 {\n    let x: str = 4\n    1\n}\nsay(f())\n').stderr, / at FILE:2:18/);
  const first = script('let n: str = 3\nsay(n)\n').stderr;
  assert.match(first, / at FILE:1:14/);
  assert.match(first, /1 \| let n: str = 3\n/);
  assert.match(script('say("a")\nimport "gone.blood"\n').stderr, /^FILE:2:1: cannot read gone\.blood/);
});

test('a script imports Blood and a page, and draws it', () => {
  const file = join(dir, 'stock.json');
  writeFileSync(
    file,
    JSON.stringify([
      { id: 1, title: 'Leaf <S>', price: 9900, sold: false, tags: [] },
      { id: 2, title: 'Golf', price: 15000, sold: true, tags: [] },
    ]),
  );
  const { stdout, stderr } = run(join(ROOT, 'examples/stock.bs'), [file]);
  assert.equal(stderr, '');
  assert.match(stdout, /<h1>On the lot, \$9,900 in all<\/h1><p>1 for sale<\/p>.*<h3>Leaf &lt;S&gt;<\/h3>/);
  assert.match(run(join(ROOT, 'examples/outline.bs')).stdout, /^- Release\n {2}- Check\n {4}- types\n {4}- tests\n {2}- Tag /);
});
