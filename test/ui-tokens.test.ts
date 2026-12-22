import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { nearestToken, UI_TOKENS } from '../packages/kit/src/shared/uiTokens.js';
import { FONT_TOKENS, PALETTE_TOKENS, RADIUS_TOKENS, THEME_BASES, shapeTokens } from '../packages/engine/src/shared/themeTokens.js';
import { effectiveThemeDefinition, themePreset } from '../packages/engine/src/shared/themePresets.js';
import { UI_EXPORTS } from '../packages/mistri/src/shared/uiSdk.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 4.5: the tokens were unlisted, so a component wrote var(--negative) and got nothing. */
test('every role, face and corner a theme wears is a token a component may read', () => {
  for (const token of [...Object.values(PALETTE_TOKENS), ...Object.values(FONT_TOKENS), ...Object.values(RADIUS_TOKENS)])
    assert.ok(UI_TOKENS.includes(token), token);
  assert.ok(UI_EXPORTS.includes('tokens'));
});

test('the published types list exactly the tokens', () => {
  const types = readFileSync(`${ROOT}packages/mistri/schema/ui.d.ts`, 'utf8');
  const union = /export type Token =\n([\s\S]*?);/.exec(types)![1]!;
  assert.deepEqual(
    [...union.matchAll(/'(--[a-z0-9-]+)'/g)].map((m) => m[1]),
    [...UI_TOKENS],
  );
});

/** A field report: the sheet defined --space-1h and check refused it, and --control-h was the kit's own height that a page's control could not read by name: two lists, one the sheet's and one check's. The sheet's scales and semantic steps are read off it. */
test('every step of the space and text scales and every semantic size the base sheet defines is a token a component may read', () => {
  const base = readFileSync(`${ROOT}packages/ui/src/tokens.css`, 'utf8');
  const defined = [
    ...base.matchAll(/^\s*(--(?:space-[0-9a-z]+|text-[a-z]+|control-h|section-seam|room-inset|row-h|page-[a-z-]+))\s*:/gm),
  ].map((match) => match[1]!);
  assert.ok(defined.length > 15, 'the scales were found');
  assert.deepEqual(
    defined.filter((token) => !UI_TOKENS.includes(token)),
    [],
  );
});

test('a borrowed or misspelt name is steered to the real token', () => {
  assert.equal(nearestToken('--negative'), '--status-critical');
  assert.equal(nearestToken('--ink-mutd'), '--ink-muted');
  assert.equal(nearestToken('--font-mono'), '--mono');
  assert.equal(nearestToken('--font-sans'), '--sans');
  assert.equal(nearestToken('--font-heading'), '--heading-font');
  assert.equal(nearestToken('--bg-surface'), '--surface');
  assert.equal(nearestToken('--radius-full'), '--pill-radius');
  assert.equal(nearestToken('--zzzzzzzzzz'), undefined);
  /* A word Object.prototype holds is not a borrowed name: no function's source as a token. */
  for (const word of ['--constructor', '--toString', '--valueOf', '--hasOwnProperty']) {
    assert.equal(nearestToken(word), undefined, word);
  }
});

/** Roles a look says only when it has its own idea of them: the sheets read them with a fallback (`var(--primary, var(--accent))`)
    or only under the attribute or look that sets them (`data-nav-current`, appTheme.js). */
const OPTIONAL = new Set([
  '--primary',
  '--on-primary',
  '--nav-current',
  '--nav-on-current',
  '--rules-section',
  '--rules-head',
  '--rules-weight',
  '--band',
  '--panel-radius',
]);

const sheets = () => ['packages/kit/src/client', 'packages/ui/src'].flatMap((dir) => globSync(`${ROOT}${dir}/**/*.css`));

/**
 * A field report: `--pill-radius` was a token a component may read and `mistri check` accepts, but no look gave it a
 * value, so a rule that read it drew square corners. A token is either the theme's to say, and then every built-in look
 * says it; or a sheet's, declared once for all of them; or optional (above). Anything else is a token a component reads to nothing, and the next one added cannot go missing quietly.
 */
test('every token a component may read has a value under every built-in look, light and dark', () => {
  const declared = new Set<string>();
  for (const file of sheets()) for (const match of readFileSync(file, 'utf8').matchAll(/(--[a-z0-9-]+)\s*:/g)) declared.add(match[1]!);
  // What the shell writes beside the theme's own tokens (appTheme.js, visualTheme.ts): the control's corner as --radius,
  // the data face as --mono, and the title weight.
  const written = new Set(['--radius', '--mono', '--heading-weight']);
  const missing: string[] = [];
  for (const base of THEME_BASES) {
    const definition = effectiveThemeDefinition(themePreset(base)!);
    for (const mode of ['light', 'dark'] as const) {
      const tokens = new Set<string>(written);
      for (const key of Object.keys(definition[mode])) tokens.add(PALETTE_TOKENS[key as keyof typeof PALETTE_TOKENS]);
      for (const key of Object.keys(definition.fonts ?? {})) tokens.add(FONT_TOKENS[key as keyof typeof FONT_TOKENS]);
      for (const token of Object.keys(shapeTokens(definition))) tokens.add(token);
      for (const token of UI_TOKENS)
        if (!tokens.has(token) && !declared.has(token) && !OPTIONAL.has(token)) missing.push(`${base} ${mode} ${token}`);
    }
  }
  assert.deepEqual(missing, []);
});

/** A field report: check accepts --pill-radius, and a look that never said `shape.radius.pill` gave a page that reads it no value. */
test('every built-in look says its pill corner, so var(--pill-radius) always has a value', async () => {
  const { LOOKS } = await import('../packages/engine/src/shared/themeLooks.js');
  assert.ok(LOOKS.length >= 7);
  for (const look of LOOKS) assert.ok(look.shape?.radius?.pill !== undefined, `${look.id}`);
});

/** A light island in a dark page kept the dark tokens: the nested stamp said only `color-scheme`. The block that moves them back is held to the dark blocks, so a token dark mode starts moving is moved back in the same change. */
test('a nested light island restates every token the dark blocks move, at the root light value', () => {
  const sheet = readFileSync(`${ROOT}packages/ui/src/tokens.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  /* The last block of a selector: the stamp's first is the one line that says `color-scheme`. */
  const block = (selector: string, last = false) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = [...sheet.matchAll(new RegExp(`${escaped}(?:,\\s*[^\\{]+)? \\{`, 'g'))];
    const match = last ? matches[matches.length - 1] : matches[0];
    assert.ok(match && match.index !== undefined, `tokens.css has a "${selector}" block`);
    const from = match.index + match[0].length;
    const body = sheet.slice(from, sheet.indexOf('}', from));
    return new Map([...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  };
  const root = block(':root');
  const bySystem = block('  :root:not([data-theme="light"])', true);
  const byStamp = block(':root[data-theme="dark"],\n[data-theme="dark"]', true);
  const island = block('[data-theme="light"]:not(:root)');
  assert.ok(byStamp.size > 20, 'the dark palette was found');
  assert.deepEqual([...bySystem], [...byStamp], 'dark by the system and dark by the stamp are one palette');
  assert.deepEqual([...island.keys()].sort(), [...byStamp.keys()].sort(), 'the island moves back exactly what dark moves');
  for (const [token, value] of island) {
    /* A token the root never says (its readers carry a fallback) is unset, so the fallback stands again. */
    assert.equal(value, root.get(token) ?? 'initial', token);
    assert.notEqual(value, byStamp.get(token), `${token} is moved by dark`);
  }
  /* What the root derives from the palette is derived again on any stamped island: a custom property is worked out
     where it is written, so the root's `--on-accent` would be inherited as the page's ground. */
  const derived = block('[data-theme]:not(:root)');
  for (const [token, value] of root) {
    if (/var\(--(?:ground|surface|accent|scrim-light)\)/.test(value)) assert.equal(derived.get(token), value, token);
  }
});
