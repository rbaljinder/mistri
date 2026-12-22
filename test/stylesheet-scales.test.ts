// test-package: shared — a check of every package's stylesheets (scripts/test-owners.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/* The database browser's own sheets (it wears no look, and is released from its own repository), the sheet carried from
   UI SDK (scripts/ui-sdk-css.mjs) and agent-ui, which stands without ui's tokens. */
const OWN = /workbench(?:Base|Look)?\.css$|\/sql\.css$|\/ui-sdk[^/]*\.css$|packages\/agent-ui\//;
const sheets = globSync('packages/*/src/**/*.css', { cwd: ROOT })
  .filter((file) => !OWN.test(file))
  .map((file) => ({
    file,
    css: readFileSync(`${ROOT}${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (words) => words.replace(/[^\n]/g, ' ')),
  }));

function found(pattern: RegExp, bad: (match: RegExpMatchArray) => boolean): string[] {
  return sheets.flatMap(({ file, css }) =>
    [...css.matchAll(pattern)].filter(bad).map((match) => `${file}:${css.slice(0, match.index).split('\n').length} ${match[0]}`),
  );
}

/** Numbers up to 1000 were picked file by file, each to beat the last one met. The order is said once, in tokens.css. */
test('what stands over the page names its layer', () => {
  assert.ok(sheets.length > 100, 'the stylesheets were found');
  assert.deepEqual(
    found(/z-index:\s*(\d+)/g, (match) => Number(match[1]) >= 20),
    [],
  );
});

/** A phone is 760px and under (docs/design.md, Three bands). Thirteen page-wide rules said 700, so a small tablet at 744px wore
    a phone's drawer and record bar under a desk's gutter, heading and figures. */
test('a client stylesheet names a band, or a fit the design names, and no width near a band', () => {
  const near = (width: number) => (width > 641 && width < 720) || (width > 721 && width < 760);
  assert.deepEqual(
    found(/@media[^{]*?width:\s*(\d+)px/g, (match) => near(Number(match[1]))),
    [],
  );
});
