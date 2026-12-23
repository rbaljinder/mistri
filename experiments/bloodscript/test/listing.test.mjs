/** The example, end to end: served by WebAssembly and by a native binary, and taken over by React. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { build } from '../bs.mjs';
import { loadPage, PropsRefused } from '../host.mjs';
import { ROOT, listing, work } from './fixtures.mjs';

let dir;
let page;
let html;

before(async () => {
  dir = work('listing');
  build(join(ROOT, 'examples/listing.page.bs'), { withFiles: [join(ROOT, 'examples/shop.blood')], out: dir, native: true });
  page = await loadPage(readFileSync(join(dir, 'listing.wasm')), JSON.parse(readFileSync(join(dir, 'listing.json'), 'utf8')));
  html = page.draw('Listing', listing);
});

test('the page says what it was given, escaped', () => {
  assert.match(html, /<h1>2024 Corolla LE &lt;hybrid&gt;<\/h1>/);
  // Written by `shop.money`, in Blood.
  assert.match(html, /<p class="price">\$12,345<span class="badge badge-good">/);
});

test('the native binary draws the same page', () => {
  assert.equal(execFileSync(join(dir, 'listing'), ['Listing'], { input: JSON.stringify(listing), encoding: 'utf8' }), html);
  assert.equal(spawnSync(join(dir, 'listing'), ['Nothing'], { input: '{}' }).status, 2);
});

test('React takes the page over without redrawing it, and it answers a click', async () => {
  const { Window } = await import('happy-dom');
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { act, createElement, useState } = await import('react');
  const { hydrateRoot } = await import('react-dom/client');
  const { Listing, connect } = await import(join(dir, 'listing.js'));
  connect(page);
  const App = () => {
    const [saved, setSaved] = useState(false);
    return createElement(Listing, { ...listing, saved, onSave: () => setSaved(true) });
  };
  const root = window.document.createElement('div');
  window.document.body.append(root);
  // The preload links are React's own to hoist into the head; the root holds what follows them.
  root.innerHTML = html.replace(/^(<link[^>]*>)+/, '');
  const button = root.querySelector('button');
  const problems = [];
  const said = console.error;
  console.error = (...all) => problems.push(all.join(' '));
  try {
    await act(async () => void hydrateRoot(root, createElement(App), { onRecoverableError: (error) => problems.push(String(error)) }));
    assert.deepEqual(problems, []);
    assert.equal(root.querySelector('button'), button, 'the button the server drew is the one React uses');
    await act(async () => button.click());
    assert.equal(button.textContent, 'Saved');
    assert.equal(button.getAttribute('aria-pressed'), 'true');
  } finally {
    console.error = said;
  }
});

test('props that do not fit are refused, and the page still serves', () => {
  assert.throws(() => page.draw('Listing', { vehicle: { ...listing.vehicle, year: 'soon' }, saved: true }), PropsRefused);
  assert.throws(() => page.draw('Listing', { saved: true }), PropsRefused);
  assert.throws(() => page.draw('Lisitng', listing), /no component Lisitng/);
  assert.equal(page.draw('Listing', listing), html);
});

test('a page longer than the room it was given comes back whole', () => {
  const note = 'long '.repeat(40_000);
  assert.ok(page.draw('Listing', { ...listing, vehicle: { ...listing.vehicle, note } }).includes(note));
  assert.equal(page.draw('Listing', listing), html);
});

test('a trap costs one drawing, not the page', async () => {
  const at = work('sum');
  writeFileSync(join(at, 'sum.bs'), 'component Product(a: int, b: int) { p { = a * b } }');
  build(join(at, 'sum.bs'), { out: at });
  const sum = await loadPage(readFileSync(join(at, 'sum.wasm')), JSON.parse(readFileSync(join(at, 'sum.json'), 'utf8')));
  assert.throws(() => sum.draw('Product', { a: Number.MAX_SAFE_INTEGER, b: 4096 }), WebAssembly.RuntimeError);
  assert.equal(sum.draw('Product', { a: 6, b: 7 }), '<p>42</p>');
});

test('Blood calls a component as it calls anything else', () => {
  // The page's folder is a Blood package, so a program names it as it names any other.
  cpSync(join(ROOT, 'examples/brochure'), join(dir, 'brochure'), { recursive: true });
  writeFileSync(join(dir, 'workspace.blood'), 'Workspace { members: ["blood", "brochure"] }\n');
  const bin = join(dir, 'stock');
  const made = spawnSync(process.env.BLOOD ?? join(process.env.HOME, '.blood/bin/blood'), ['build', 'brochure.main', '-o', bin], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  assert.match(
    execFileSync(bin, { encoding: 'utf8' }),
    /^<!doctype html><title>Stock<\/title><article class="listing" id="v-1"><h1>2021 Leaf<\/h1><p class="price">€9,900/,
  );
});

test('the types written for React hold a caller to the props', () => {
  const use = (props) => {
    const file = join(dir, 'use.ts');
    writeFileSync(
      file,
      `import { Listing } from './listing.js';\nimport { createElement } from 'react';\nexport const page = createElement(Listing, ${props});\n`,
    );
    return spawnSync(
      join(ROOT, '../../node_modules/.bin/tsc'),
      ['--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2022', '--ignoreConfig', file],
      { cwd: dir, encoding: 'utf8' },
    );
  };
  const right = use(JSON.stringify(listing));
  assert.equal(right.status, 0, right.stdout);
  assert.match(use(JSON.stringify({ ...listing, saved: 'no' })).stdout, /'string' is not assignable to type 'boolean'/);
});
