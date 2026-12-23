import { test } from 'node:test';
import assert from 'node:assert/strict';
import { THEME_PRESETS, effectiveThemePalette, themePreset } from '../packages/engine/src/shared/themePresets.js';
import { LOOKS } from '../packages/engine/src/shared/themeLooks.js';
import { changes, renderFiles } from '../scripts/theme-presets.mjs';
import { readFileSync } from 'node:fs';
import { DEFAULT_RECIPES, recipeAttributes } from '../packages/engine/src/shared/themeRecipes.js';
import { authoredRoles, checkTheme } from '../packages/mistri/src/shared/themeCheck.js';
import { compileAppTheme, compileTheme, rolesToColors, themeExtends } from '../packages/mistri/src/shared/themeSpec.js';
import { contrastRatio, parseThemes, themeShadowWarnings, themeShapeWarnings } from '../packages/engine/src/shared/theme.js';
import { promiseOf } from '../packages/mistri/src/server/build/themeContract.js';
import { validationCode } from '../packages/mistri/src/server/build/checkProblems.js';

/** What each built-in look wears, from its spec in themeLooks.ts: only the parts it differs from the plain structure in. */
const WORN: Record<string, Record<string, string>> = {
  workshop: {
    nav: 'slot',
    bar: 'ruled',
    tabs: 'rule',
    stat: 'divided',
    buttons: 'keyed',
    rules: 'hairline',
    banner: 'plain',
    steps: 'strip',
    lanes: 'tag',
    header: 'band',
    filters: 'quiet',
  },
  lumen: {
    nav: 'pill',
    bar: 'airy',
    tabs: 'underline',
    windows: 'lifted',
    stat: 'divided',
    section: 'open',
    fields: 'rail',
    table: 'quiet',
    status: 'quiet',
    board: 'plain',
    chart: 'line',
    buttons: 'raised',
    rules: 'hairline',
    avatar: 'round',
    workflow: 'markers',
    banner: 'plain',
    steps: 'strip',
    filters: 'quiet',
  },
  mono: {
    nav: 'inverted',
    bar: 'ruled',
    tabs: 'inverted',
    stat: 'ruled',
    fields: 'rail',
    links: 'underline',
    banner: 'plain',
    steps: 'strip',
    lanes: 'plain',
    pane: 'edge',
    filters: 'quiet',
  },
  ledger: {
    nav: 'wash',
    bar: 'dark',
    tabs: 'rule',
    windows: 'segmented',
    stat: 'divided',
    section: 'open',
    fields: 'rail',
    table: 'banded',
    status: 'quiet',
    board: 'ruled',
    chart: 'plain',
    rules: 'double',
    avatar: 'plain',
    banner: 'plain',
    steps: 'strip',
    lanes: 'plain',
    header: 'plain',
  },
  atelier: {
    nav: 'quiet',
    tabs: 'rule',
    windows: 'tint',
    fields: 'rail',
    status: 'quiet',
    chart: 'line',
    links: 'name',
    banner: 'plain',
    steps: 'strip',
    lanes: 'plain',
    pane: 'edge',
    filters: 'quiet',
    required: 'optional-word',
    formStep: 'ruled',
  },
  graphite: {
    nav: 'slot',
    bar: 'dark',
    tabs: 'lifted',
    windows: 'lifted',
    stat: 'panel',
    section: 'card',
    fields: 'card',
    table: 'card',
    status: 'dot',
    board: 'plain',
    chart: 'line',
    buttons: 'accent',
    links: 'plain',
    rules: 'hairline',
    avatar: 'plain',
    workflow: 'markers',
    banner: 'plain',
    steps: 'strip',
    lanes: 'plain',
    header: 'plain',
    filters: 'solid',
    formStep: 'ruled',
  },
  gallery: {
    nav: 'quiet',
    bar: 'plain',
    tabs: 'rule',
    windows: 'lifted',
    stat: 'plain',
    section: 'panel',
    fields: 'panel',
    table: 'hairline',
    status: 'pill',
    cards: 'open',
    board: 'ruled',
    chart: 'line',
    buttons: 'accent',
    links: 'plain',
    rules: 'hairline',
    avatar: 'plain',
    workflow: 'markers',
    banner: 'plain',
    steps: 'strip',
    lanes: 'plain',
    header: 'plain',
    filters: 'quiet',
    required: 'optional-word',
    formStep: 'ruled',
  },
  parlor: {
    nav: 'float',
    windows: 'lifted',
    stat: 'bento',
    section: 'panel',
    fields: 'card',
    table: 'rows',
    status: 'pill',
    board: 'soft',
    chart: 'wash',
    rules: 'hairline',
    avatar: 'round',
    workflow: 'pills',
    steps: 'tinted',
    pane: 'edge',
    filters: 'quiet',
    required: 'optional-word',
    formStep: 'ruled',
    actionBar: 'raised',
  },
  signal: {
    nav: 'slot',
    bar: 'ruled',
    tabs: 'rule',
    stat: 'topline',
    section: 'card',
    fields: 'card',
    table: 'card',
    chart: 'line',
    rules: 'hairline',
    workflow: 'segments',
    banner: 'plain',
    steps: 'strip',
    lanes: 'tag',
    pane: 'edge',
  },
  porcelain: {
    nav: 'pill',
    tabs: 'underline',
    windows: 'tint',
    stat: 'divided',
    fields: 'card',
    table: 'hairline',
    status: 'quiet',
    board: 'plain',
    chart: 'line',
    rules: 'hairline',
    avatar: 'round',
    banner: 'plain',
    steps: 'strip',
    lanes: 'plain',
    filters: 'quiet',
    required: 'optional-word',
    formStep: 'ruled',
  },
  storefront: {
    nav: 'quiet',
    bar: 'airy',
    tabs: 'underline',
    windows: 'tint',
    stat: 'divided',
    section: 'card',
    fields: 'card',
    table: 'hairline',
    status: 'pill',
    board: 'strip',
    chart: 'line',
    buttons: 'raised',
    links: 'plain',
    rules: 'hairline',
    avatar: 'round',
    workflow: 'markers',
    banner: 'plain',
    steps: 'strip',
    lanes: 'plain',
    header: 'plain',
    pane: 'inset',
    filters: 'quiet',
    required: 'optional-word',
    formStep: 'ruled',
  },
};
const SHAPE: Record<string, { elevation: string; title?: string }> = {
  workshop: { elevation: 'flat', title: '34px' },
  lumen: { elevation: 'raised', title: '26px' },
  mono: { elevation: 'flat', title: '36px' },
  ledger: { elevation: 'flat', title: '26px' },
  atelier: { elevation: 'flat', title: '36px' },
  graphite: { elevation: 'hairline' },
  gallery: { elevation: 'flat', title: '34px' },
  parlor: { elevation: 'soft', title: '36px' },
  signal: { elevation: 'hairline', title: '34px' },
  porcelain: { elevation: 'hairline', title: '32px' },
  storefront: { elevation: 'flat', title: '34px' },
};

const spec = (extra: Record<string, unknown> = {}) => ({
  kind: 'theme',
  id: 'probe',
  label: 'Probe',
  colors: {
    light: { ground: '#fafafa', surface: '#ffffff', ink: '#1a1a1a', accent: '#1d4ed8' },
    dark: { ground: '#101010', surface: '#171717', ink: '#f2f2f2', accent: '#93c5fd' },
  },
  ...extra,
});

test('every built-in compiles from its spec with the recipes it wears', () => {
  assert.deepEqual(
    THEME_PRESETS.map((preset) => preset.id),
    Object.keys(WORN),
  );
  for (const preset of THEME_PRESETS) {
    assert.deepEqual(preset.recipes, { ...DEFAULT_RECIPES, ...WORN[preset.id] }, `${preset.id} recipes`);
    assert.equal(preset.elevation, SHAPE[preset.id]!.elevation, `${preset.id} elevation`);
    assert.equal(preset.type?.roles?.title?.size, SHAPE[preset.id]!.title, `${preset.id} title size`);
  }
  assert.equal(themePreset('lumen')!.type?.roles?.title?.weight, 600);
  // Mono is one face: its words are ranked by size and weight, with no capitals and no monospace.
  assert.deepEqual(themePreset('mono')!.type?.roles?.label, { size: '12px', weight: 600, case: 'none', tracking: '0em' });
  assert.equal(themePreset('lumen')!.light.rulesWeight, '1px');
  assert.equal(themePreset('lumen')!.light.rulesSection, themePreset('lumen')!.light.line);
  const parlor = themePreset('parlor')!;
  assert.equal(parlor.rhythm, 'house');
  assert.equal(parlor.type?.base, '14px');
  assert.deepEqual(parlor.parts?.['nav.group'], { ink: 'nav.muted', case: 'none', weight: 600 });
  assert.equal(parlor.light.rulesSection, parlor.light.line);
  assert.equal(parlor.dark.rulesSection, parlor.dark.line);
  const signal = themePreset('signal')!;
  assert.deepEqual(signal.surface?.ground, { kind: 'dots', strength: 2 });
  assert.deepEqual(signal.parts?.ground, { ground: 'ground' });
  assert.equal(signal.defaultPalette, 'violet');
  assert.equal(signal.light.primary, signal.light.ink);
  assert.equal(signal.dark.primary, signal.dark.ink);
  for (const file of [
    'gabarito-latin.woff2',
    'Gabarito-OFL.txt',
    'onest-latin.woff2',
    'Onest-OFL.txt',
    'geist-mono-latin.woff2',
    'GeistMono-OFL.txt',
    'newsreader-latin.woff2',
    'Newsreader-OFL.txt',
  ])
    assert.ok(readFileSync(new URL(`../packages/kit/src/client/fonts/${file}`, import.meta.url)).byteLength > 0, file);
});

// The built-ins are built ahead of time and unchecked, so the browser carries neither builder nor validator
// at first paint; these are the checks.
test('the built-in looks the browser wears are what their specs build to', async () => {
  for (const [file, expected] of Object.entries(await renderFiles())) {
    assert.equal(readFileSync(file, 'utf8'), expected, `${file} is stale: run node --import tsx scripts/theme-presets.mjs`);
  }
});

// The built file writes a palette as what it changes from the look's own colors; the checked build says each whole.
test('every built-in passes the checks an App theme does, and checked is what the browser wears', () => {
  for (const look of LOOKS) {
    const checked = compileTheme(look, look.id, () => undefined);
    const packed = {
      ...checked,
      base: look.id,
      ...(checked.palettes
        ? {
            palettes: checked.palettes.map((variant) => ({
              ...variant,
              light: changes(variant.light, checked.light),
              dark: changes(variant.dark, checked.dark),
            })),
          }
        : {}),
    };
    assert.deepEqual(JSON.parse(JSON.stringify(packed)), themePreset(look.id), `${look.id} built unchecked differs from checked`);
  }
});

test("a compiled palette written back in the spec's words and compiled again is the same palette", () => {
  for (const preset of THEME_PRESETS)
    for (const mode of ['light', 'dark'] as const) {
      const again = compileAppTheme(
        {
          kind: 'theme',
          id: 'again',
          label: 'Again',
          colors: {
            [mode]: rolesToColors(preset[mode]),
            [mode === 'light' ? 'dark' : 'light']: rolesToColors(preset[mode === 'light' ? 'dark' : 'light']),
          },
          // The widths are shape, said once for both modes.
          shape: {
            border: {
              ...(preset[mode].rulesWeight ? { rule: preset[mode].rulesWeight } : {}),
              ...(preset[mode].rulesControl ? { control: preset[mode].rulesControl } : {}),
            },
          },
        },
        'again',
      );
      assert.deepEqual(again[mode], preset[mode], `${preset.id} ${mode}`);
    }
});

test('a theme the compiler refuses says where, and what the choices are', () => {
  const refuse = (raw: unknown, pattern: RegExp) => assert.throws(() => compileAppTheme(raw, 'ui.theme'), pattern);
  refuse(spec({ recipes: { sidebar: 'pill' } }), /ui\.theme\.recipes has no part "sidebar"\. The parts are: nav, bar/);
  refuse(
    spec({ recipes: { nav: 'sparkly' } }),
    /ui\.theme\.recipes\.nav is not on the menu: pick one of tint, inverted, wash, underline, pill, quiet/,
  );
  refuse(
    spec({ colors: { light: { ...spec().colors.light, status: { critical: 'red' } }, dark: spec().colors.dark } }),
    /ui\.theme\.colors\.light\.status\.critical must be a six-digit hex color/,
  );
  refuse(spec({ id: 'lumen' }), /ui\.theme\.id/);
  refuse(spec({ id: 'default' }), /ui\.theme\.id/);
  refuse(
    spec({ colors: { light: { ground: '#fafafa', surface: '#ffffff', accent: '#1d4ed8' }, dark: spec().colors.dark } }),
    /colors\.light\.ink is required/,
  );
  refuse(spec({ extends: 'nope' }), /ui\.theme\.extends must name a built-in look/);
  refuse(spec({ shape: { elevation: 'sky' } }), /shape\.elevation must be one of/);
  refuse(spec({ kind: 'preset' }), /kind must be "theme"/);
  refuse(spec({ palette: spec().colors }), /ui\.theme\.palette is now colors: \{ light, dark \}/);
});

test("a palette's wash is its own hue's where the theme's soft accent is its accent's wash; a soft accent the theme chose stays", () => {
  /* Atelier says no soft accent: the menu's current entry sat on the orange's tint under Emerald, a green word on peach. */
  const atelier = themePreset('atelier')!;
  const emerald = atelier.palettes!.find((palette) => palette.id === 'emerald')!;
  assert.notEqual(emerald.light.accentSoft, undefined);
  assert.notEqual(emerald.light.accentSoft, atelier.light.accentSoft);
  assert.notEqual(emerald.dark.accentSoft, atelier.dark.accentSoft);
  // The default palette is the look's own colours, and says nothing.
  assert.deepEqual(atelier.palettes!.find((palette) => palette.id === 'safety')!.light, {});
  // Mono's grey under what is chosen is a colour it chose: no palette moves it.
  for (const palette of themePreset('mono')!.palettes!) assert.equal(palette.light.accentSoft, undefined, palette.id);
  // An App's theme with palettes of its own is built the same way.
  const worn = compileAppTheme(
    spec({ palettes: [{ id: 'green', label: 'Green', light: { accent: '#0a6b3d' }, dark: { accent: '#7ad6a4' } }] }),
    'probe',
  );
  assert.match(String(worn.palettes![0]!.light.accentSoft), /^#[0-9a-f]{6}$/);
  assert.notEqual(worn.palettes![0]!.light.accentSoft, worn.light.accentSoft);
});

test('a theme that extends a built-in changes only what it says, and derives what follows from it', () => {
  const lumen = themePreset('lumen')!;
  const worn = compileAppTheme(
    { kind: 'theme', id: 'plum', label: 'Plum', extends: 'lumen', colors: { light: { accent: '#7a1fa2' } } },
    'plum',
  );
  assert.equal(worn.light.accent, '#7a1fa2');
  assert.notEqual(worn.light.accentSoft, lumen.light.accentSoft);
  assert.match(worn.light.accentSoft!, /^#[0-9a-f]{6}$/);
  for (const role of ['ground', 'surface', 'raised', 'ink', 'line', 'navGround'] as const)
    assert.equal(worn.light[role], lumen.light[role], role);
  assert.deepEqual(worn.dark, lumen.dark);
  assert.deepEqual(worn.recipes, lumen.recipes);
  assert.equal(worn.base, 'lumen');
  assert.equal(themeExtends(worn), lumen);
});

test("a form's primary action is the look's choice, follows the theme's own ink or accent, and is the author's to name", () => {
  const lumen = themePreset('lumen')!;
  // Lumen's is its ink; Mono's and Sage's leave it to their accent.
  for (const mode of ['light', 'dark'] as const) assert.equal(lumen[mode].primary, lumen[mode].ink, mode);
  for (const id of ['mono']) assert.equal(themePreset(id)!.light.primary, undefined, id);
  // An accent of the theme's own leaves Lumen's ink in place; an ink of its own is taken along, its words chosen again.
  const plum = compileAppTheme(
    { kind: 'theme', id: 'plum', label: 'Plum', extends: 'lumen', colors: { light: { accent: '#7a1fa2' } } },
    'plum',
  );
  assert.equal(plum.light.primary, lumen.light.ink);
  const slate = compileAppTheme(
    { kind: 'theme', id: 'slate', label: 'Slate', extends: 'lumen', colors: { light: { ink: '#1f2a44' } } },
    'slate',
  );
  assert.equal(slate.light.primary, '#1f2a44');
  assert.equal(slate.light.onPrimary, undefined);
  // Named, it is the theme's: here its accent, with the words on it derived to read at 4.5:1.
  const brand = compileAppTheme(
    {
      kind: 'theme',
      id: 'brand',
      label: 'Brand',
      extends: 'lumen',
      colors: { light: { primary: '#2d4fd6' }, dark: { primary: '#8aa1ff' } },
    },
    'brand',
  );
  assert.equal(brand.light.primary, '#2d4fd6');
  for (const mode of ['light', 'dark'] as const) {
    const worn = effectiveThemePalette(brand[mode], mode === 'dark');
    assert.ok(contrastRatio(worn.onPrimary!, worn.primary!) >= 4.5, `${mode}: ${worn.onPrimary} on ${worn.primary}`);
  }
  assert.throws(
    () =>
      compileAppTheme(
        { kind: 'theme', id: 'half', label: 'Half', extends: 'lumen', colors: { light: { onPrimary: '#ffffff' } } },
        'ui.theme',
      ),
    /ui\.theme\.colors\.light\.onPrimary is the words on ui\.theme\.colors\.light\.primary: name primary beside it\./,
  );
});

test('a theme that extends nothing derives every role from the four it names', () => {
  const theme = compileAppTheme(spec(), 'probe');
  assert.equal(themeExtends(theme), null);
  for (const mode of ['light', 'dark'] as const)
    for (const role of [
      'ground',
      'surface',
      'raised',
      'line',
      'lineStrong',
      'lineControl',
      'ink',
      'inkMuted',
      'inkSubtle',
      'accent',
      'accentSoft',
      'link',
      'focus',
      'statusGood',
      'statusWarning',
      'statusCritical',
      'statusInfo',
      'navGround',
      'navInk',
      'navMuted',
      'navLine',
      'navAccent',
      'chart1',
      'chart2',
      'chart3',
      'chart4',
      'chart5',
      'chart6',
      'chart7',
      'chart8',
    ] as const)
      assert.match(theme[mode][role] as string, /^#[0-9a-f]{6}$/, `${mode} ${role}`);
  assert.deepEqual(theme.recipes, DEFAULT_RECIPES);
  assert.equal(theme.light.chart1, '#1d4ed8');
});

test('contrast: a yellow accent drawn as text on white is named by its spec path', () => {
  const colors = (light: Record<string, unknown>) => ({
    light: { ...spec().colors.light, accent: '#ffcc00', ...light },
    dark: spec().colors.dark,
  });
  /* A yellow fill is fine: the text it is drawn as, and the words on it, are derived to read. */
  assert.equal(
    checkTheme(compileAppTheme(spec({ colors: colors({}) }), 'probe')).find(
      (problem) => problem.mode === 'light' && /accent|link/.test(problem.token),
    ),
    undefined,
  );
  const theme = compileAppTheme(spec({ colors: colors({ accentInk: '#ffcc00' }) }), 'probe');
  const problems = checkTheme(theme);
  const accent = problems.find((problem) => problem.token === 'accentInk' && problem.mode === 'light');
  assert.ok(accent, problems.map((problem) => problem.message).join('\n'));
  assert.match(accent.message, /accentInk/);
  assert.equal(accent.themeId, 'probe');
});

test('chart: adjacent series that a colour-blind reader cannot tell apart are named', () => {
  const light = { ...spec().colors.light, chart: [null, '#c2410c', '#3d5fa8', '#8a4c9e'] };
  const theme = compileAppTheme(spec({ extends: 'lumen', colors: { light, dark: spec().colors.dark } }), 'probe');
  const problems = checkTheme(theme, { authored: authoredRoles(theme, themeExtends(theme) ?? undefined) });
  const found = problems.filter((problem) => problem.token.startsWith('chart['));
  assert.ok(
    found.some((problem) => problem.token === 'chart[3]' && /protanopia/.test(problem.reason)),
    problems.map((p) => p.message).join('\n'),
  );
});

test("a built-in's own chart is not held against a theme that leaves it", () => {
  for (const preset of THEME_PRESETS) {
    const theme = compileAppTheme(
      { kind: 'theme', id: `on-${preset.id}`, label: 'On', extends: preset.id, colors: { light: { accent: '#7a1fa2' } } },
      'x',
    );
    const problems = checkTheme(theme, { authored: authoredRoles(theme, themeExtends(theme) ?? undefined) });
    assert.deepEqual(
      problems.filter((problem) => problem.token.startsWith('chart[') && problem.token !== 'chart[0]').map((problem) => problem.message),
      [],
      preset.id,
    );
  }
});

test("the sample Apps' themes have no problems", async () => {
  for (const app of [
    'test/fixtures/apps/commons',
    'test/fixtures/apps/crm',
    'test/fixtures/apps/keystone/marketplace',
    'test/fixtures/apps/payday',
    'test/fixtures/apps/forecourt',
  ]) {
    const module = (await import(`../${app}/theme.js`)) as Record<string, unknown>;
    for (const value of Object.values(module)) {
      if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'theme') continue;
      const theme = compileAppTheme(value, app);
      const problems = checkTheme(theme, { authored: authoredRoles(theme, themeExtends(theme) ?? undefined) });
      assert.deepEqual(
        problems.map((problem) => problem.message),
        [],
        `${app} ${theme.id}`,
      );
    }
  }
});

// The looks that left the built-ins live on as examples in the themes page; a
// reader copies them, so each must compile and pass the checks `mistri check` makes.
test('the themes page examples compile and have no problems', () => {
  const page = readFileSync('site/src/content/docs/docs/themes.md', 'utf8').split('## Three themes to start from')[1]!;
  const examples = [...page.matchAll(/export const (\w+) = defineTheme\((\{[\s\S]*?\n\})\);/g)];
  assert.ok(examples.length >= 3, 'the page shows at least three themes');
  for (const [, name, literal] of examples) {
    const spec = { ...(new Function(`return (${literal});`)() as object), kind: 'theme' };
    const theme = compileAppTheme(spec, `themes.md ${name}`);
    const problems = checkTheme(theme, { authored: authoredRoles(theme, themeExtends(theme) ?? undefined) });
    assert.deepEqual(
      problems.map((problem) => problem.message),
      [],
      name,
    );
  }
});

test('a color has one name: a palette name from before 0.9.2 is refused with the name that replaced it', () => {
  const spec = (light: Record<string, unknown>) => ({
    kind: 'theme',
    id: 'renamed',
    label: 'Renamed',
    extends: 'lumen',
    colors: { light },
  });
  assert.throws(
    () => compileAppTheme(spec({ background: '#ffffff' }), 'theme'),
    /theme\.colors\.light\.background is now theme\.colors\.light\.ground\./,
  );
  assert.throws(() => compileAppTheme(spec({ navSurface: '#000000' }), 'theme'), /navSurface is now theme\.colors\.light\.nav\.ground\./);
  assert.throws(() => compileAppTheme(spec({ negative: '#c81e1e' }), 'theme'), /negative is now theme\.colors\.light\.status\.critical\./);
  // The compiled palette, the sheets' custom properties and check's messages say the same name.
  const theme = compileAppTheme(spec({ nav: { ground: '#1d1f22', ink: '#1e1e1e' } }), 'theme');
  assert.equal(theme.light.navGround, '#1d1f22');
  assert.ok(checkTheme(theme).some((problem) => problem.token === 'nav.ink' && /nav\.ink on nav\.ground/.test(problem.reason)));
});

test("a section's capitals, a lane's value, a pill's corner and a control's edge are each one word of the spec", () => {
  const base = { kind: 'theme', id: 'stamped', label: 'Stamped', extends: 'lumen' };
  const theme = compileAppTheme(
    {
      ...base,
      type: { roles: { section: { case: 'upper', size: '12px' } } },
      recipes: { lanes: 'tag' },
      shape: { radius: { pill: '2px' }, border: { control: '2px' } },
    },
    'theme',
  );
  assert.deepEqual(theme.type?.roles?.section, { size: '12px', weight: 600, tracking: '-0.01em', case: 'upper' });
  assert.equal(theme.recipes?.lanes, 'tag');
  assert.equal(theme.radius?.pill, '2px');
  assert.equal(theme.light.rulesControl, '2px');
  assert.equal(theme.dark.rulesControl, '2px');
  const refuse = (raw: Record<string, unknown>, pattern: RegExp) =>
    assert.throws(() => compileAppTheme({ ...base, ...raw }, 'theme'), pattern);
  refuse(
    { type: { roles: { section: { case: 'shouting' } } } },
    /theme\.type\.roles\.section\.case must be one of none, upper, small-caps/,
  );
  refuse({ recipes: { lanes: 'neon' } }, /theme\.recipes\.lanes is not on the menu: pick one of tint, tag, plain/);
  refuse({ shape: { radius: { pill: '13px' } } }, /pill/);
  refuse(
    { shape: { radius: '6px' } },
    /theme\.shape\.radius is \{ control, field, pill, panel \}.*Write \{ control: '6px', field: '6px' \}/,
  );
  refuse({ shape: { border: { control: '3px' } } }, /theme\.shape\.border\.control must be 0px, 1px or 2px/);
});

test('a corner may be round and a panel its own, and a rule, an edge, a panel and the focus ring each take a width', () => {
  const base = { kind: 'theme', id: 'pebble', label: 'Pebble', extends: 'lumen' };
  const theme = compileAppTheme(
    {
      ...base,
      shape: {
        radius: { control: 'round', field: '12px', pill: 'round', panel: '20px' },
        border: { rule: '2px', control: '2px', panel: '0px', focus: '3px' },
      },
    },
    'theme',
  );
  // `round` is a pill's corner, a length no box reaches: the sheets keep every other box at its own.
  assert.deepEqual(theme.radius, { control: '999px', field: '12px', pill: '999px', panel: '20px' });
  for (const mode of ['light', 'dark'] as const) {
    assert.equal(theme[mode].rulesWeight, '2px');
    assert.equal(theme[mode].rulesControl, '2px');
  }
  assert.deepEqual(theme.border, { panel: '0px', focus: '3px' });
  // What the compile writes, the runtime check reads back as it is.
  assert.deepEqual(parseThemes([theme], 'app')![0]!.radius, theme.radius);
  assert.deepEqual(parseThemes([theme], 'app')![0]!.border, theme.border);
  const refuse = (raw: Record<string, unknown>, pattern: RegExp) =>
    assert.throws(() => compileAppTheme({ ...base, ...raw }, 'theme'), pattern);
  refuse({ shape: { radius: { control: '17px' } } }, /theme\.shape\.radius\.control must be a length from 0px to 16px, or 'round'/);
  refuse({ shape: { radius: { field: 'round' } } }, /theme\.shape\.radius\.field must be a length from 0px to 12px\./);
  refuse({ shape: { radius: { panel: '21px' } } }, /theme\.shape\.radius\.panel must be a length from 0px to 20px\./);
  refuse({ shape: { border: { focus: '1px' } } }, /theme\.shape\.border\.focus must be 2px or 3px/);
  refuse({ shape: { border: { panel: '3px' } } }, /theme\.shape\.border\.panel must be 0px, 1px or 2px/);
  refuse({ shape: { border: { rule: '4px' } } }, /theme\.shape\.border\.rule must be 1px, 2px or 3px/);
  // A width is shape, not a color: the old place is refused with the new one's name.
  refuse({ colors: { light: { rules: { weight: '2px' } } } }, /theme\.colors\.light\.rules\.weight is now shape\.border\.rule/);
  refuse({ colors: { dark: { rules: { control: '2px' } } } }, /theme\.colors\.dark\.rules\.control is now shape\.border\.control/);
  refuse(
    { palettes: [{ id: 'bold', label: 'Bold', light: { rules: { weight: '3px' } } }] },
    /theme\.palettes\[0\]\.light\.rules\.weight is now shape\.border\.rule/,
  );
  // The runtime check holds a compiled theme to the same menu.
  assert.throws(() => parseThemes([{ ...theme, radius: { control: '40px' } }], 'app'), /radius\.control/);
  assert.throws(() => parseThemes([{ ...theme, border: { focus: '5px' } }], 'app'), /border\.focus/);
});

test("a panel squarer than the controls it holds is said, a round control's pill excepted", () => {
  const theme = (radius: Record<string, string>) =>
    compileAppTheme({ kind: 'theme', id: 'nest', label: 'Nest', extends: 'lumen', shape: { radius } }, 'theme');
  assert.deepEqual(themeShapeWarnings([theme({ control: '8px', panel: '4px' })]), [
    'ui.customThemes[0] ("nest") shape.radius.panel 4px is squarer than shape.radius.control 8px: a panel holds controls, so give its corner at least theirs.',
  ]);
  // check says it as its own code, a warning: the theme still wears.
  assert.equal(validationCode(themeShapeWarnings([theme({ control: '8px', panel: '4px' })])[0]!), 'theme-radius');
  assert.deepEqual(themeShapeWarnings([theme({ control: '4px', panel: '12px' })]), []);
  assert.deepEqual(themeShapeWarnings([theme({ control: 'round', panel: '4px' })]), []);
  // A panel the theme does not say is its controls' larger step, never squarer.
  assert.deepEqual(themeShapeWarnings([theme({ control: '16px' })]), []);
});

test('a theme moves at a pace: house, brisk or still, worn as one attribute and kept by a theme that extends it', () => {
  const base = { kind: 'theme', id: 'pace', label: 'Pace', extends: 'mono' };
  const brisk = compileAppTheme({ ...base, motion: 'brisk' }, 'theme');
  assert.equal(brisk.motion, 'brisk');
  assert.equal(recipeAttributes(brisk).attributes['data-look-motion'], 'brisk');
  // Said by nobody, the platform's pace: the attribute is there, so a sheet never has to ask for its absence.
  assert.equal(recipeAttributes(compileAppTheme(base, 'theme')).attributes['data-look-motion'], 'house');
  for (const preset of THEME_PRESETS) assert.equal(recipeAttributes(preset).attributes['data-look-motion'], 'house', preset.id);
  assert.deepEqual(parseThemes([brisk], 'app')![0]!.motion, 'brisk');
  assert.throws(() => compileAppTheme({ ...base, motion: 'fast' }, 'theme'), /theme\.motion must be one of house, brisk, still/);
  assert.throws(() => parseThemes([{ ...brisk, motion: 'fast' }], 'app'), /motion/);
});

test('a theme stands things apart at a rhythm: tight, house or airy, worn as one attribute and kept by a theme that extends it', () => {
  const base = { kind: 'theme', id: 'rhythm', label: 'Rhythm', extends: 'lumen' };
  const airy = compileAppTheme({ ...base, rhythm: 'airy' }, 'theme');
  assert.equal(airy.rhythm, 'airy');
  assert.equal(recipeAttributes(airy).attributes['data-look-rhythm'], 'airy');
  assert.equal(recipeAttributes(compileAppTheme(base, 'theme')).attributes['data-look-rhythm'], 'house');
  // Each built-in at its own: the instrument tight, the printed page and the tiles airy, the rest the platform's.
  const worn: Record<string, string> = {
    graphite: 'tight',
    ledger: 'tight',
    atelier: 'airy',
    gallery: 'airy',
    storefront: 'airy',
  };
  for (const preset of THEME_PRESETS)
    assert.equal(recipeAttributes(preset).attributes['data-look-rhythm'], worn[preset.id] ?? 'house', preset.id);
  assert.deepEqual(parseThemes([airy], 'app')![0]!.rhythm, 'airy');
  assert.throws(() => compileAppTheme({ ...base, rhythm: 'loose' }, 'theme'), /theme\.rhythm must be one of house, tight, airy/);
  assert.throws(() => parseThemes([{ ...airy, rhythm: 'loose' }], 'app'), /rhythm/);
});

test('a shadow has a colour of its own and a lift a step for cards and one for what floats', () => {
  const base = { kind: 'theme', id: 'dusk', label: 'Dusk', extends: 'lumen' };
  const theme = compileAppTheme(
    { ...base, colors: { light: { shadow: '#1e293b' }, dark: { shadow: '#000000' } }, shape: { elevation: { float: 'mid' } } },
    'theme',
  );
  assert.equal(theme.light.shadow, '#1e293b');
  assert.equal(theme.dark.shadow, '#000000');
  // A step over the look's own drawing: Lumen's cards and popups' edges stay; only the float's fall is said.
  assert.equal(theme.elevation, 'raised');
  assert.deepEqual(theme.lifts, { float: 'mid' });
  const { attributes } = recipeAttributes(theme);
  assert.equal(attributes['data-look-elevation'], 'raised');
  assert.equal(attributes['data-look-float'], 'mid');
  assert.equal(attributes['data-look-card'], 'look');
  // Said by nobody, each lift is the look's own, and every built-in is as it was.
  for (const preset of THEME_PRESETS) {
    const worn = recipeAttributes(preset).attributes;
    assert.deepEqual([worn['data-look-card'], worn['data-look-float']], ['look', 'look'], preset.id);
    assert.equal(preset.lifts, undefined, preset.id);
  }
  // A shadow colour under the platform's hairline draws the platform's own popups in it: their low step.
  const plain = compileAppTheme({ ...spec(), colors: { ...spec().colors, light: { ...spec().colors.light, shadow: '#3b2f1e' } } }, 'theme');
  assert.equal(recipeAttributes(plain).attributes['data-look-float'], 'low');
  assert.equal(recipeAttributes(compileAppTheme(spec(), 'theme')).attributes['data-look-float'], 'look');
  // Both steps over a theme that extends nothing.
  assert.deepEqual(compileAppTheme(spec({ shape: { elevation: { card: 'low', float: 'high' } } }), 'theme').lifts, {
    card: 'low',
    float: 'high',
  });
  // The runtime check reads a compiled theme back as it is, and holds it to the menu.
  assert.deepEqual(parseThemes([theme], 'app')![0]!.lifts, theme.lifts);
  assert.equal(parseThemes([theme], 'app')![0]!.light.shadow, '#1e293b');
  assert.throws(() => parseThemes([{ ...theme, lifts: { card: 'huge' } }], 'app'), /lifts\.card/);
  const refuse = (raw: Record<string, unknown>, pattern: RegExp) =>
    assert.throws(() => compileAppTheme({ ...base, ...raw }, 'theme'), pattern);
  refuse({ shape: { elevation: { float: 'huge' } } }, /theme\.shape\.elevation\.float must be one of none, hairline, low, mid, high/);
  refuse({ shape: { elevation: { glow: 'low' } } }, /theme\.shape\.elevation has no "glow"/);
  refuse({ colors: { light: { shadow: 'black' } } }, /theme\.colors\.light\.shadow must be a six-digit hex color/);
});

test('a shadow lighter than its ground is said: a glow is not a lift (theme-shadow, C2)', () => {
  const theme = compileAppTheme(
    { kind: 'theme', id: 'glow', label: 'Glow', extends: 'mono', colors: { dark: { shadow: '#f0f0f0' }, light: { shadow: '#111111' } } },
    'theme',
  );
  const warnings = themeShadowWarnings([theme]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^ui\.customThemes\[0\] \("glow"\) colors\.dark\.shadow #f0f0f0 is lighter than its ground #\w{6}/);
  assert.equal(validationCode(warnings[0]!), 'theme-shadow');
  assert.equal(promiseOf('theme-shadow'), 'C2');
  assert.deepEqual(themeShadowWarnings(THEME_PRESETS), []);
});

test('the theme words renamed before 1.0 are refused with the new ones: recipes.header, nav.onCurrent', () => {
  const refused = (extra: Record<string, unknown>, pattern: RegExp) => assert.throws(() => compileAppTheme(spec(extra), 'theme'), pattern);
  // "head" is a table's column heads (rules.head); the record's and list's top is the header.
  refused({ recipes: { head: 'band' } }, /theme\.recipes\.head is now theme\.recipes\.header/);
  assert.equal(compileAppTheme(spec({ recipes: { header: 'band' } }), 'theme').recipes?.header, 'band');
  assert.equal(recipeAttributes(compileAppTheme(spec({ recipes: { header: 'hero' } }), 'theme')).attributes['data-look-header'], 'hero');
  // Words on a fill are on<Fill>, as onAccent; <color>Ink is a color used as text, as accentInk.
  const colors = spec().colors;
  refused(
    { colors: { ...colors, light: { ...colors.light, nav: { current: '#e6f2f2', currentInk: '#004b52' } } } },
    /nav\.currentInk is now theme\.colors\.light\.nav\.onCurrent/,
  );
  const named = compileAppTheme(
    spec({ colors: { ...colors, light: { ...colors.light, nav: { current: '#e6f2f2', onCurrent: '#004b52' } } } }),
    'theme',
  );
  assert.equal(named.light.navOnCurrent, '#004b52');
  refused({ parts: { 'nav.current': { ink: 'nav.currentInk' } } }, /names nav\.currentInk, which is now nav\.onCurrent/);
  // A compiled theme stored before the break (a tenant's saved branding) is refused the same way.
  const stored = { id: 'old', label: 'Old', base: 'atelier', light: { surface: '#ffffff', ink: '#111111', accent: '#1d4ed8' } };
  assert.throws(
    () => parseThemes([{ ...stored, dark: stored.light, recipes: { head: 'band' } }], 'branding'),
    /recipes\.head is now branding\.themes\[0\]\.recipes\.header/,
  );
  assert.throws(
    () => parseThemes([{ ...stored, dark: stored.light, light: { ...stored.light, navCurrentInk: '#000000' } }], 'branding'),
    /navCurrentInk is now branding\.themes\[0\]\.light\.navOnCurrent/,
  );
});

test("startedFrom is the platform's to set: an authored theme that names it is refused, the platform's own path keeps it", () => {
  const derived = {
    id: 'tenant',
    label: 'Acme',
    startedFrom: 'atelier',
    base: 'atelier',
    light: { surface: '#ffffff', ink: '#111111', accent: '#1d4ed8' },
  };
  const theme = { ...derived, dark: derived.light };
  assert.throws(() => parseThemes([theme], 'app'), /app\.themes\[0\]\.startedFrom is set by the platform/);
  assert.equal(parseThemes([theme], 'Request branding', 'themes', { platform: true })![0]!.startedFrom, 'atelier');
});

test('a theme that extends a look and names an accent but no chart wears the accent as its first series; its own chart wins; the look is untouched', () => {
  const plum = (colors: Record<string, unknown>) =>
    compileAppTheme({ kind: 'theme', id: 'plum', label: 'Plum', extends: 'mono', colors: { light: colors } } as never, 'probe');
  const mono = themePreset('mono')!;
  const worn = plum({ accent: '#7a1fa2' });
  assert.equal(worn.light.chart1, '#7a1fa2');
  assert.equal(worn.light.chart2, mono.light.chart2);
  assert.equal(plum({ accent: '#7a1fa2', chart: ['#0e8fb0'] }).light.chart1, '#0e8fb0');
  assert.equal(plum({ ink: '#101010' }).light.chart1, mono.light.chart1);
  assert.notEqual(mono.light.chart1, '#7a1fa2');
});

test('a brand is said once: the signal roles in every look, the neutrals’ hue where the look wears a tint, and what the theme names wins', () => {
  const branded = (base: string, more: Record<string, unknown> = {}) =>
    compileAppTheme({ kind: 'theme', id: 'own', label: 'Own', extends: base, brand: '#0B7A5C', ...more } as never, 'probe');
  const lumen = themePreset('lumen')!;
  const worn = branded('lumen');
  // The colour as written by day, and every role a reader takes for the App's.
  for (const role of ['accent', 'link', 'focus', 'chart1'] as const) assert.equal(worn.light[role], '#0b7a5c', role);
  // The menu's mark stands on its own tint of the menu's ground too, where this green was 4.3:1: a shade deeper, it reads.
  assert.notEqual(worn.light.navAccent, lumen.light.navAccent);
  assert.ok(contrastRatio(worn.light.navAccent!, worn.light.navGround!) > contrastRatio('#0b7a5c', worn.light.navGround!));
  // By night it is lit until a dark panel shows it.
  assert.notEqual(worn.dark.accent, '#0b7a5c');
  assert.ok(contrastRatio(worn.dark.accent, worn.dark.surface) >= 4.5, `${worn.dark.accent} on ${worn.dark.surface}`);
  // Lumen's neutrals take the hue and keep their lightness: what read on them still reads.
  for (const mode of ['light', 'dark'] as const) {
    assert.notEqual(worn[mode].raised, lumen[mode].raised, `${mode} raised`);
    assert.notEqual(worn[mode].navGround, lumen[mode].navGround, `${mode} menu ground`);
    assert.equal(worn[mode].surface, lumen[mode].surface, `${mode} surface`);
    assert.equal(worn[mode].ink, lumen[mode].ink, `${mode} ink`);
    for (const ink of ['ink', 'inkMuted', 'inkSubtle'] as const)
      for (const ground of ['surface', 'raised', 'navGround'] as const)
        assert.ok(contrastRatio(worn[mode][ink]!, worn[mode][ground]!) >= 4.5, `${mode}: ${ink} on ${ground}`);
    // What a colour means is never turned.
    assert.equal(worn[mode].statusGood, lumen[mode].statusGood);
  }
  // A look whose greys are its own keeps them, and takes the signal alone.
  const mono = themePreset('mono')!;
  const plain = branded('mono');
  assert.equal(plain.light.accent, '#0b7a5c');
  assert.equal(plain.light.raised, mono.light.raised);
  assert.equal(plain.light.navGround, mono.light.navGround);
  // A colour the theme names wins over the one worked out.
  const named = branded('lumen', { colors: { light: { raised: '#f0f0f0', link: '#084c3a' } } });
  assert.equal(named.light.raised, '#f0f0f0');
  assert.equal(named.light.link, '#084c3a');
  // A grey brand turns nothing into a guess at a hue.
  const grey = compileAppTheme({ kind: 'theme', id: 'grey', label: 'Grey', extends: 'lumen', brand: '#555555' } as never, 'probe');
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(grey.light.raised!.slice(at, at + 2), 16));
  assert.ok(Math.max(r!, g!, b!) - Math.min(r!, g!, b!) <= 2, grey.light.raised);
  // Worn over a look: a theme that extends nothing names its accent among its colours.
  assert.throws(
    () =>
      compileAppTheme({ kind: 'theme', id: 'bare', label: 'Bare', brand: '#0b7a5c', colors: { light: {}, dark: {} } } as never, 'probe'),
    /brand is worn over a look/,
  );
});

test('any one brand colour makes a theme that passes its own check, in every look', () => {
  /* Before: 143 of these 198 failed, for a colour the author never wrote — the brand on the look's dark menu, on its own
     wash, or beside the look's second series — and an App whose theme fails does not start. */
  const brands =
    '#0b7a5c #1f6b45 #3b4cca #0f766e #b91c1c #c2410c #a16207 #7c3aed #be185d #0369a1 #1d4ed8 #4d7c0f #111827 #f43f5e #f59e0b #22c55e #5b21b6 #334155';
  const failed: string[] = [];
  for (const { id } of THEME_PRESETS)
    for (const brand of brands.split(' ')) {
      const theme = compileAppTheme({ kind: 'theme', id: 'own', label: 'Own', extends: id, brand } as never, 'probe');
      for (const problem of checkTheme(theme, { authored: authoredRoles(theme, themePreset(id)!) }))
        failed.push(`${id} ${brand}: ${problem.message}`);
      assert.equal(theme.light.accent, brand, 'the accent is the colour as written');
    }
  assert.deepEqual(failed, []);
});
