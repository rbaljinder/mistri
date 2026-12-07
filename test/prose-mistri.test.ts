/**
 * The App framework's README, held to `mistri`'s USAGE and to what its package ships (test/support/productProse.ts).
 *
 * test-package: mistri
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { THEME_BASES } from '../packages/engine/src/shared/themeTokens.js';
import { productProse } from './support/productProse.js';

productProse('mistri');

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('skills/mistri, README.md, and status.md stay aligned with THEME_BASES (no removed looks)', () => {
  const retired = ['sage', 'bloom'] as const;
  const targets = [
    'README.md',
    'site/src/content/docs/index.mdx',
    'site/src/content/docs/docs/status.md',
    'skills/mistri/references/interview.md',
    'skills/mistri/references/design-language.md',
    'skills/mistri/references/recipes.md',
    'skills/mistri/references/rubric.md',
  ];
  for (const file of targets) {
    const content = read(file);
    for (const id of retired) {
      assert.equal(new RegExp(`\\b${id}\\b`, 'i').test(content), false, `${file} still references retired built-in look "${id}"`);
    }
  }
  const interview = read('skills/mistri/references/interview.md');
  for (const id of THEME_BASES) {
    assert.ok(interview.includes(`\`${id}\``), `skills/mistri/references/interview.md is missing built-in look \`${id}\``);
  }
});

test('status.md lists every workspace package in root package.json', () => {
  const root = JSON.parse(read('package.json')) as { workspaces: string[] };
  const status = read('site/src/content/docs/docs/status.md');
  for (const ws of root.workspaces) {
    const pkg = JSON.parse(read(`${ws}/package.json`)) as { name: string };
    assert.ok(status.includes(`\`${pkg.name}\``), `site/src/content/docs/docs/status.md omits workspace package \`${pkg.name}\``);
  }
});
