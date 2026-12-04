/**
 * UI SDK's own stylesheet as @mistriwork/ui carries it, split along Mistri's first-paint seam from
 * node_modules/@ui-sdk/core/dist/web.css:
 *
 * - `packages/ui/src/styles/ui-sdk.css` holds the rules, selector arms, and icon tokens for the exact slots drawn by
 *   the core first-paint controls (`controls.css`).
 * - `packages/ui/src/styles/ui-sdk-surfaces.css` holds the rules, selector arms, and icon tokens drawn by the lazy
 *   surface bundles (`packages/ui/src/primitives/` and `packages/ui/src/views/`, loaded into `layer(ui-sdk-lazy)` under
 *   `base`) that are not already carried by `ui-sdk.css`.
 *
 * Neither takes UI SDK's sheet whole:
 *
 * - UI SDK's sheet dresses a few bare elements (a link, a rule, a code span). On a page of its own that is the
 *   page's look; here those elements are the kit's and an App's, and a rule for every `a` would dress theirs.
 * - Rules, comma-separated selector arms, and `:is(...)`/`:where(...)` arms for `[data-slot="..."]` parts nothing in
 *   that tier draws are omitted, and surface-only slots and `--ui-icon-*` SVG data URIs wait behind
 *   `ui-sdk-surfaces.css` so first paint never pays for composite views, editors or pickers it has not opened. Which
 *   slots each tier draws is read from `@ui-sdk/react/<family>` named imports and explicit `data-slot="..."`
 *   attributes, and `test/ui-sdk-css.test.ts` fails if either generated sheet drifts.
 * - Its own default colors are never read: packages/ui/src/styles/m-tokens.css says each of those names from the
 *   package's tokens. A default left here would be a color no theme can move, so each name that sheet says is
 *   taken out of UI SDK's.
 *
 *   node scripts/ui-sdk-css.mjs           writes ui-sdk.css and ui-sdk-surfaces.css
 *   node scripts/ui-sdk-css.mjs --check   fails if either file differs from what the installed UI SDK and imports give
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { argv, exit } from 'node:process';
import { fileURLToPath } from 'node:url';

const root = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const SOURCE = 'node_modules/@ui-sdk/core/dist/web.css';
const TARGET = 'packages/ui/src/styles/ui-sdk.css';
const SURFACES_TARGET = 'packages/ui/src/styles/ui-sdk-surfaces.css';

/** The selectors of the rules that dress an element by its tag alone. */
const BARE = new Set(['a', ':is(a, summary):focus-visible', 'hr', 'code', 'kbd']);

/** The sheet's one layer block with the bare-element rules taken out; everything else as it was written. */
export function withoutBareElements(css) {
  const open = css.indexOf('{');
  const close = css.lastIndexOf('}');
  const body = css.slice(open + 1, close);
  let kept = '';
  let depth = 0;
  let start = 0;
  let prelude = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') {
      if (depth === 0)
        prelude = body
          .slice(start, i)
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .trim()
          .replace(/\s+/g, ' ');
      depth++;
    } else if (body[i] === '}') {
      depth--;
      if (depth === 0) {
        if (!BARE.has(prelude)) kept += body.slice(start, i + 1);
        start = i + 1;
      }
    }
  }
  return `${css.slice(0, open + 1)}${kept}${body.slice(start)}${css.slice(close)}`;
}

/** Headless math/state modules in `@ui-sdk/react/*` that draw no `[data-slot]` elements of their own. */
const HEADLESS_MODULES = new Set([
  'agent',
  'async-options',
  'color',
  'date',
  'history',
  'preferences',
  'primitive',
  'shortcuts',
  'text-match',
]);

const LAZY_SURFACE_DIRS = new Set([root('packages/ui/src/primitives'), root('packages/ui/src/views')]);

/** Internal child slots rendered implicitly by a `@ui-sdk/react/*` component without a separate named import. */
const IMPLICIT_SLOTS = {
  CalendarWeeks: ['calendar-week'],
  DrawerContent: ['drawer-viewport'],
  MenuCheckboxItem: ['menu-item-indicator'],
  MenuRadioItem: ['menu-item-indicator'],
  SelectItem: ['select-item-icon'],
  SelectValue: ['select-value-icon'],
  ComboboxItem: ['combobox-item-icon'],
  AutocompleteItem: ['autocomplete-item-icon'],
};

/** Shared internal slots attached by `@ui-sdk/core` popup/form foundations. */
const CORE_SHARED_SLOTS = ['visually-hidden', 'popup', 'arrow', 'backdrop', 'form-input'];

const toKebab = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

function collectFromDir(dir, families, slots, skipDir = () => false) {
  if (!existsSync(dir) || skipDir(dir)) return;
  for (const one of readdirSync(dir, { withFileTypes: true })) {
    if (one.name === 'node_modules' || one.name === 'dist') continue;
    const at = `${dir}/${one.name}`;
    if (one.isDirectory()) collectFromDir(at, families, slots, skipDir);
    else if (/\.tsx?$/.test(one.name) && !/\.(test|stories)\./.test(one.name)) {
      const text = readFileSync(at, 'utf8');
      for (const found of text.matchAll(/import\s+(?:(type)\s+)?\{([^}]+)\}\s+from\s+['"]@ui-sdk\/react\/([a-z-]+)['"]/g)) {
        if (found[1] === 'type') continue;
        const family = found[3];
        if (HEADLESS_MODULES.has(family)) continue;
        families.add(family);
        for (const raw of found[2].split(',')) {
          const trimmed = raw.trim();
          if (!trimmed || /^type\s+/.test(trimmed)) continue;
          const imported = trimmed.split(/\s+as\s+/)[0].trim();
          if (!/^[A-Z]/.test(imported)) continue;
          slots.add(toKebab(imported));
          for (const extra of IMPLICIT_SLOTS[imported] ?? []) slots.add(extra);
        }
      }
      for (const found of text.matchAll(/data-slot=["']([a-z-]+)["']/g)) {
        slots.add(found[1]);
      }
    }
  }
}

/** Slots drawn over a photo or a color swatch, whose white must stay light whatever the page's scheme. */
const OVER_IMAGERY = /data-slot="(?:image-cropper-[a-z-]+|color-picker-(?:area|slider)-thumb)"/;

/**
 * UI SDK's white in the rules for parts that sit over imagery, said as the lightbox's ink before the general
 * substitution turns white into `--surface` and `--line`, which are near-black in a dark scheme.
 */
export function lightOverImagery(css) {
  return css.replace(/oklch\(1 0 0(?: \/ 0\.6)?\)/g, (white, at) => {
    const rule = Math.max(css.lastIndexOf('\n  [data-slot=', at), css.lastIndexOf('\n  :is(', at));
    if (rule < 0 || !OVER_IMAGERY.test(css.slice(rule, css.indexOf('{', rule)))) return white;
    return white.includes('/') ? 'color-mix(in srgb, var(--lightbox-ink) 60%, transparent)' : 'var(--lightbox-ink)';
  });
}

/** Replace hardcoded `oklch(...)` literals, unscaled `rem` font sizes, 4px outlines, off-scale radii, and unconstrained popup/segment widths in UI SDK's sheets with Mistri's house tokens. */
export function tokenizeSlotColors(css) {
  /* `calc(var(--ui-radius) * 999)` is UI SDK's word for a part that is round by nature (a switch, its thumb, a scroll
     thumb, a color slider): said as 999px, so a look whose corners are square or whose pill corner is small does not
     square it. */
  return lightOverImagery(css)
    .replaceAll('oklch(1 0 0 / 0.6)', 'var(--line)')
    .replaceAll('oklch(1 0 0)', 'var(--surface)')
    .replaceAll('oklch(0.145 0 0)', 'var(--ground)')
    .replaceAll('oklch(0 0 0 / 0.5)', 'var(--scrim)')
    .replaceAll('oklch(0 0 0 / 0.4)', 'var(--scrim)')
    .replaceAll('oklch(0 0 0 / 0.1)', 'var(--line)')
    .replaceAll('font-size: calc(var(--ui-font-size) - 0.0625rem);', 'font-size: var(--text-sm);')
    .replaceAll('font-size: calc(var(--ui-font-size) - 0.125rem);', 'font-size: var(--text-xs);')
    .replaceAll('font-size: calc(var(--ui-font-size) + 0.125rem);', 'font-size: var(--text-md);')
    .replaceAll('font-size: max(1rem, var(--ui-font-size));', 'font-size: max(calc(16px * var(--type-k, 1)), var(--text-base));')
    .replaceAll(
      'outline: 4px solid var(--ui-ring);\n    outline-offset: 0;',
      'outline: var(--focus-width, 2px) solid var(--focus, var(--ui-ring-border));\n    outline-offset: var(--focus-offset, 2px);',
    )
    .replaceAll(
      'border-color: var(--ui-ring-border);\n      outline: 4px solid var(--ui-ring);',
      'border-color: var(--focus, var(--ui-ring-border));\n      outline: var(--focus-width, 2px) solid var(--focus, var(--ui-ring-border));\n      outline-offset: -1px;',
    )
    .replaceAll('outline: 4px solid var(--ui-ring);', 'outline: var(--focus-width, 2px) solid var(--focus, var(--ui-ring-border));')
    .replaceAll(
      'outline-color: color-mix(in oklab, var(--ui-destructive) 20%, transparent);',
      'outline-color: var(--focus, var(--ui-ring-border));',
    )
    .replaceAll('border-radius: calc(var(--ui-radius) * 1.5);', 'border-radius: var(--radius-card, var(--ui-radius));')
    .replaceAll(
      'border-radius: max(0px, calc(var(--ui-radius) * 1.5 - var(--ui-spacing)));',
      'border-radius: var(--radius-item, max(0px, calc(var(--ui-radius) - 2px)));',
    )
    .replaceAll('calc(var(--ui-radius) * 999)', '999px')
    .replaceAll('width: calc(2ch + 4px);', 'width: auto;\n      min-width: 2.2ch;')
    .replaceAll('width: calc(4ch + 4px);', 'width: auto;\n      min-width: 4.2ch;')
    .replaceAll('width: calc(2.6ch + 4px);', 'width: auto;\n      min-width: 3ch;')
    .replace(
      /:is\(\s*\[data-slot="select-content"\],\s*\[data-slot="autocomplete-content"\]\s*\)\s*\{\s*min-width: var\(--anchor-width\);\s*\}/,
      `:is(\n    [data-slot="select-content"],\n    [data-slot="autocomplete-content"]\n  ) {\n    min-width: var(--anchor-width);\n    max-width: min(24rem, var(--available-width, calc(100vw - 1rem)));\n  }\n\n  [data-slot="select-content"] {\n    width: max(var(--anchor-width, 12rem), min(18rem, var(--available-width, calc(100vw - 1rem))));\n  }\n\n  [data-slot="select-item"] {\n    min-width: 0;\n    overflow: hidden;\n    text-overflow: ellipsis;\n  }\n\n  :is([data-slot="menu-content"], [data-slot="popover-content"]) {\n    max-width: min(26rem, var(--available-width, calc(100vw - 1rem)));\n  }`,
    )
    .replace(
      /:is\(\s*\[data-slot="combobox-content"\]\s*\)\s*\{\s*min-width: var\(--anchor-width\);\s*\}/,
      `:is(\n    [data-slot="combobox-content"]\n  ) {\n    min-width: var(--anchor-width);\n    max-width: min(26rem, var(--available-width, calc(100vw - 1rem)));\n  }`,
    );
}

/** The UI SDK families drawn on first paint: every `@ui-sdk/react/<family>` outside the lazy `primitives/` and `views/` bundles. */
export function familiesDrawn() {
  const families = new Set();
  const slots = new Set();
  for (const pkg of readdirSync(root('packages'))) {
    collectFromDir(root(`packages/${pkg}/src`), families, slots, (dir) => LAZY_SURFACE_DIRS.has(dir));
  }
  return families;
}

/** Exact `[data-slot]` names drawn on first paint outside the lazy `primitives/` and `views/` bundles. */
export function slotsDrawn() {
  const families = new Set();
  const slots = new Set(CORE_SHARED_SLOTS);
  for (const pkg of readdirSync(root('packages'))) {
    collectFromDir(root(`packages/${pkg}/src`), families, slots, (dir) => LAZY_SURFACE_DIRS.has(dir));
  }
  return slots;
}

/** The UI SDK families drawn exclusively by `@mistriwork/ui`'s lazy `primitives/` and `views/` bundles. */
export function surfacesFamiliesDrawn(coreFamilies = familiesDrawn()) {
  const families = new Set();
  const slots = new Set();
  for (const dir of LAZY_SURFACE_DIRS) collectFromDir(dir, families, slots);
  for (const core of coreFamilies) families.delete(core);
  return families;
}

/** Exact `[data-slot]` names drawn by `@mistriwork/ui`'s lazy `primitives/` and `views/` bundles that are not already in `coreSlots`. */
export function surfacesSlotsDrawn(coreSlots = slotsDrawn()) {
  const families = new Set();
  const slots = new Set();
  for (const dir of LAZY_SURFACE_DIRS) collectFromDir(dir, families, slots);
  /* Shared slots that surfaces may use when core doesn't draw them. */
  for (const shared of ['label', 'separator']) slots.add(shared);
  for (const core of coreSlots) slots.delete(core);
  return slots;
}

/** The top-level statements of a CSS block: `[text, prelude]` pairs, in order. */
function statements(body) {
  const out = [];
  let depth = 0;
  let start = 0;
  let prelude = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') {
      if (depth === 0) prelude = body.slice(start, i);
      depth++;
    } else if (body[i] === '}') {
      depth--;
      if (depth === 0) {
        out.push([
          body.slice(start, i + 1),
          prelude
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .trim()
            .replace(/\s+/g, ' '),
        ]);
        start = i + 1;
      }
    }
  }
  return [out, body.slice(start)];
}

/** Slots positively targeted by a selector prelude (ignoring `:not(...)` exclusions like `:not([data-slot="field"])`). */
function positiveSlots(prelude) {
  let stripped = prelude;
  let prev = '';
  while (stripped !== prev) {
    prev = stripped;
    stripped = stripped.replace(/:not\([^()]*\)/g, '');
  }
  return [...stripped.matchAll(/data-slot="([a-z-]+)"/g)].map((found) => found[1]);
}

/** Split a selector string on top-level commas (outside `(...)`, `[...]`, quotes, and comments). */
function splitTopLevelCommas(text) {
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === ',' && paren === 0 && bracket === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Find the closing `)` matching the `(` at `openIndex`. */
function matchingParen(text, openIndex) {
  let depth = 0;
  let quote = '';
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Prune `:is(...)` and `:where(...)` argument lists within one selector arm, returning null if any becomes empty. */
function trimFunctionalSelectors(arm, keepSlot) {
  let out = '';
  let i = 0;
  while (i < arm.length) {
    const match = /^:(is|where)\(/.exec(arm.slice(i));
    if (!match) {
      out += arm[i++];
      continue;
    }
    const open = i + match[0].length - 1;
    const close = matchingParen(arm, open);
    if (close < 0) {
      out += arm.slice(i);
      break;
    }
    const inner = arm.slice(open + 1, close);
    const subArms = splitTopLevelCommas(inner)
      .map((sub) => trimSingleArm(sub, keepSlot))
      .filter((sub) => sub !== null);
    if (!subArms.length) return null;
    const multiline = inner.includes('\n');
    const joined = multiline ? `\n    ${subArms.map((s) => s.trim()).join(',\n    ')}\n  ` : subArms.map((s) => s.trim()).join(', ');
    out += `:${match[1]}(${joined})`;
    i = close + 1;
  }
  return out;
}

/** Trim one comma-separated selector arm; returns null when every positive `[data-slot]` in the arm is excluded. */
function trimSingleArm(rawArm, keepSlot) {
  const trimmed = rawArm.trim();
  if (!trimmed) return null;
  const pruned = trimFunctionalSelectors(trimmed, keepSlot);
  if (pruned === null) return null;
  const slots = positiveSlots(pruned);
  if (slots.length && !slots.some(keepSlot)) return null;
  return pruned;
}

/**
 * Trim both top-level comma-separated selector arms and nested `:is(...)`/`:where(...)` arms in a rule prelude
 * so no undrawn `[data-slot="..."]` selector survives in either sheet.
 */
export function trimSelectorArms(ruleText, keepSlot) {
  const open = ruleText.indexOf('{');
  if (open < 0) return ruleText;
  const rawPrelude = ruleText.slice(0, open);
  // Preserve leading whitespace and block comments above the selector list.
  const leadMatch = /^((?:\s|\/\*[\s\S]*?\*\/)*)([\s\S]*)$/.exec(rawPrelude);
  const leading = leadMatch ? leadMatch[1] : '';
  const selectorPart = leadMatch ? leadMatch[2] : rawPrelude;
  const arms = splitTopLevelCommas(selectorPart)
    .map((arm) => trimSingleArm(arm, keepSlot))
    .filter((arm) => arm !== null);
  if (!arms.length) return '';
  const indent = leading.split('\n').at(-1) ?? '  ';
  return `${leading}${arms.join(`,\n${indent}`)} ${ruleText.slice(open)}`;
}

function filterAtBlock(text, transformRule) {
  const open = text.indexOf('{');
  const close = text.lastIndexOf('}');
  const [inner, rest] = statements(text.slice(open + 1, close));
  const kept = inner.map(([ruleText, rulePrelude]) => transformRule(ruleText, rulePrelude)).filter(Boolean);
  if (!kept.length) return '';
  return `${text.slice(0, open + 1)}${kept.join('')}${rest}${text.slice(close)}`;
}

/** Collect every `--ui-icon-*` custom property referenced via `var(--ui-icon-*)` in `css`. */
function referencedIcons(css) {
  return new Set([...css.matchAll(/var\((--ui-icon-[a-z-]+)\)/g)].map((found) => found[1]));
}

/** Extract all `--ui-icon-*` declarations from a `:where(:root, :host)` rule block. */
function extractIconDeclarations(rootBlock) {
  const map = new Map();
  for (const found of rootBlock.matchAll(/(--ui-icon-[a-z-]+):((?:[^;(]|\([^)]*\))*);/g)) {
    map.set(found[1], `${found[1]}:${found[2]};`);
  }
  return map;
}

/** Predicate accepting either a Set of exact slot names or (for backward compatibility in tests) a Set of family names. */
function makeSlotMatcher(target, mode = 'slots') {
  if (typeof target === 'function') return target;
  if (mode === 'families') {
    return (slot) => CORE_SHARED_SLOTS.includes(slot) || [...target].some((family) => slot === family || slot.startsWith(`${family}-`));
  }
  return (slot) => target.has(slot);
}

/** The first-paint sheet without rules or selector arms for parts no first-paint package draws, without `said` defaults, and without unused `--ui-icon-*` vars. */
export function onlyDrawn(css, slotsOrFamilies, said, mode = 'slots') {
  const open = css.indexOf('{');
  const close = css.lastIndexOf('}');
  const [all, rest] = statements(css.slice(open + 1, close));
  const drawn = makeSlotMatcher(slotsOrFamilies, mode);
  const transformRule = (ruleText, rulePrelude) => {
    const slots = positiveSlots(rulePrelude);
    if (!slots.length) return ruleText;
    if (!slots.some(drawn)) return '';
    return trimSelectorArms(ruleText, drawn);
  };
  let rootIndex = -1;
  const kept = all.map(([text, prelude], idx) => {
    if (/^:where\(:root, :host\)$/.test(prelude)) {
      rootIndex = idx;
      return text;
    }
    if (prelude.startsWith('@')) return filterAtBlock(text, transformRule);
    return transformRule(text, prelude);
  });
  if (rootIndex >= 0) {
    const bodyWithoutRoot = kept.filter((_, idx) => idx !== rootIndex).join('');
    const usedIcons = referencedIcons(bodyWithoutRoot);
    kept[rootIndex] = kept[rootIndex].replace(
      /(?:\s*\/\*(?:(?!\*\/)[\s\S])*\*\/)*\s*(--ui-[a-z-]+):(?:[^;(]|\([^)]*\))*;/g,
      (declaration, name) => {
        if (said.has(name)) return '';
        if (name.startsWith('--ui-icon-') && name !== '--ui-icon-size' && !usedIcons.has(name)) return '';
        return declaration;
      },
    );
  }
  return `${css.slice(0, open + 1)}${kept.join('')}${rest}${css.slice(close)}`;
}

/** The lazy-surface sheet holding rules, selector arms, and surface-only `--ui-icon-*` tokens drawn by `surfaceSlots` (loaded in `ui-sdk-lazy` under `base`). */
export function onlySurfacesDrawn(css, coreSlots, surfaceSlots, mode = 'slots') {
  const open = css.indexOf('{');
  const close = css.lastIndexOf('}');
  const [all, rest] = statements(css.slice(open + 1, close));
  const coreDrawn = makeSlotMatcher(coreSlots, mode);
  const surfaceDrawn = makeSlotMatcher(surfaceSlots, mode);
  const transformRule = (ruleText, rulePrelude) => {
    const slots = positiveSlots(rulePrelude);
    if (!slots.length || !slots.some(surfaceDrawn)) return '';
    const trimmed = trimSelectorArms(ruleText, surfaceDrawn);
    if (!trimmed) return '';
    const remaining = positiveSlots(trimmed.slice(0, trimmed.indexOf('{')));
    if (!remaining.some(surfaceDrawn) && slots.some(coreDrawn)) return '';
    return trimmed;
  };
  let rootBlock = '';
  const kept = all.map(([text, prelude]) => {
    if (/^:where\(:root, :host\)$/.test(prelude)) {
      rootBlock = text;
      return '';
    }
    if (prelude.startsWith('@')) return filterAtBlock(text, transformRule);
    return transformRule(text, prelude);
  });
  const rulesText = kept.join('');
  // Carry only the `--ui-icon-*` data URIs needed by surface rules that are not already declared in `ui-sdk.css`.
  const coreIcons = referencedIcons(onlyDrawn(css, coreSlots, new Set(), mode));
  const surfaceIcons = referencedIcons(rulesText);
  const iconDecls = extractIconDeclarations(rootBlock);
  const neededSurfaceIcons = [...surfaceIcons]
    .filter((name) => !coreIcons.has(name) && iconDecls.has(name))
    .map((name) => `    ${iconDecls.get(name)}`);
  const iconRoot = neededSurfaceIcons.length ? `\n  :where(:root, :host) {\n${neededSurfaceIcons.join('\n')}\n  }\n` : '';
  return `${css.slice(0, open + 1)}${iconRoot}${rulesText}${rest}${css.slice(close)}`;
}

function tokensSaid() {
  return new Set(
    [...readFileSync(root('packages/ui/src/styles/m-tokens.css'), 'utf8').matchAll(/^\s*(--ui-[a-z-]+):/gm)].map((found) => found[1]),
  );
}

/** What the first-paint UI SDK sheet (`styles/ui-sdk.css`) holds. */
export function carried() {
  const version = JSON.parse(readFileSync(root('node_modules/@ui-sdk/core/package.json'), 'utf8')).version;
  const families = familiesDrawn();
  const slots = slotsDrawn();
  const said = tokensSaid();
  const head = `/* UI SDK's stylesheet (@ui-sdk/core ${version}, dist/web.css; Apache-2.0, https://github.com/vercel-labs/ui), for the
   first-paint slots the packages draw (${[...families].sort().join(', ')}), without its rules for bare
   elements, undrawn slots, unused icon tokens, or the defaults styles/m-tokens.css says. Written by
   scripts/ui-sdk-css.mjs, which says why: edit that, not this. */\n`;
  return head + tokenizeSlotColors(onlyDrawn(withoutBareElements(readFileSync(root(SOURCE), 'utf8')), slots, said));
}

/** What the lazy-surfaces UI SDK sheet (`styles/ui-sdk-surfaces.css`) holds. */
export function carriedSurfaces() {
  const version = JSON.parse(readFileSync(root('node_modules/@ui-sdk/core/package.json'), 'utf8')).version;
  const coreFamilies = familiesDrawn();
  const surfaceFamilies = surfacesFamiliesDrawn(coreFamilies);
  const coreSlots = slotsDrawn();
  const surfaceSlots = surfacesSlotsDrawn(coreSlots);
  const head = `/* UI SDK's stylesheet (@ui-sdk/core ${version}, dist/web.css; Apache-2.0, https://github.com/vercel-labs/ui), for the
   lazy-surface parts (${[...surfaceFamilies].sort().join(', ')}) and surface-only slots not already carried in
   styles/ui-sdk.css. Written by scripts/ui-sdk-css.mjs: edit that, not this. */\n`;
  return head + tokenizeSlotColors(onlySurfacesDrawn(withoutBareElements(readFileSync(root(SOURCE), 'utf8')), coreSlots, surfaceSlots));
}

if (argv[1] === fileURLToPath(import.meta.url)) {
  const coreText = carried();
  const surfacesText = carriedSurfaces();
  if (argv.includes('--check')) {
    if (!existsSync(root(TARGET)) || readFileSync(root(TARGET), 'utf8') !== coreText) {
      console.error(`${TARGET} is not what ${SOURCE} gives now. Run \`node scripts/ui-sdk-css.mjs\` and read the difference.`);
      exit(1);
    }
    if (!existsSync(root(SURFACES_TARGET)) || readFileSync(root(SURFACES_TARGET), 'utf8') !== surfacesText) {
      console.error(`${SURFACES_TARGET} is not what ${SOURCE} gives now. Run \`node scripts/ui-sdk-css.mjs\` and read the difference.`);
      exit(1);
    }
  } else {
    writeFileSync(root(TARGET), coreText);
    writeFileSync(root(SURFACES_TARGET), surfacesText);
  }
}
