/**
 * The page is the same page: what Blood draws is, byte for byte, what `react-dom/server` draws from the
 * React component written beside it. Over random pages and props, so the cases are not only ones
 * someone thought of. `BS_SEED` and `BS_PAGES` widen the search.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { build } from '../bs.mjs';
import { loadPage } from '../host.mjs';
import { page, props, random } from './random.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const seed = Number(process.env.BS_SEED ?? 1);
const PAGES = Number(process.env.BS_PAGES ?? 80);

test('random pages draw what React draws', async () => {
  // Beside the repository's node_modules, where the React written here finds its runtime.
  mkdirSync(join(HERE, '..', 'dist'), { recursive: true });
  const work = mkdtempSync(join(HERE, '..', 'dist', 'parity-'));
  const source = join(work, 'random.bs');
  writeFileSync(source, page(seed, PAGES));
  build(source, { out: work });
  const drawn = await loadPage(readFileSync(join(work, 'random.wasm')), JSON.parse(readFileSync(join(work, 'random.json'), 'utf8')));
  const react = await import(join(work, 'random.js'));
  const quiet = console.error;
  console.error = () => {};
  const r = random(seed + 7);
  let compared = 0;
  let characters = 0;
  try {
    for (let i = 0; i < PAGES; i += 1) {
      for (let k = 0; k < 40; k += 1) {
        const given = props(r);
        const want = renderToString(createElement(react[`C${i}`], given));
        const got = drawn.draw(`C${i}`, given);
        assert.equal(got, want, `C${i} of ${source} with ${JSON.stringify(given)}`);
        compared += 1;
        characters += want.length;
      }
    }
  } finally {
    console.error = quiet;
  }
  console.log(`  ${compared} drawings, ${characters} characters, the same`);
});
