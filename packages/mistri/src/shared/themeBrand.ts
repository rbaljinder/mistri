/**
 * A theme's `brand`: one colour, and every role a reader takes for the App's own in each mode. The accent, links,
 * the ring, the menu's mark and the first chart series are the colour itself (by night, lit until it reads on a dark
 * panel). Where the look it extends wears a tint (Lumen, Gallery, Parlor), the neutrals turn to its hue too — the raised
 * ground, the menu's ground, hairlines and the muted inks — each keeping how light it is, so a pair that read before
 * still reads; `mistri check` measures them as it measures any theme's. Two Apps on one look then differ in more
 * than their button. A look whose neutrals are its identity (Workshop's paper, Mono's and Graphite's greys, Ledger's
 * book, Atelier's page) keeps them, and takes the signal colour alone. What a colour means (`status`) is never
 * turned. A colour the theme names itself wins over the one worked out here (themeBuild.ts).
 *
 * One colour is all an App said, so what the look puts beside it gives way (`settled`): the menu's mark is lit or
 * deepened until it reads on that menu, the brand as a word is deepened until it reads on its own wash, and a look's
 * second series that would be taken for the brand goes further down the chart. Before, three brands in four failed
 * `mistri check` in some look for a colour their author never wrote.
 */
import { chartsApart, linear, oklab } from '@mistriwork/engine/shared/chartSeparation.js';
import { contrastRatio as contrast } from '@mistriwork/engine/shared/theme.js';
import type { ThemeDefinition, ThemePalette } from '@mistriwork/engine/schema/theme.js';

/** The looks whose neutrals take the brand's hue. */
const TINTED = new Set(['lumen', 'gallery', 'parlor']);

/** The neutrals that turn. The working surface and the ink stay the look's: a white page under black words is what
    the tint is seen against. */
const NEUTRALS = [
  'ground',
  'raised',
  'line',
  'lineStrong',
  'lineControl',
  'inkMuted',
  'inkSubtle',
  'navGround',
  'navLine',
  'navMuted',
  'rulesSection',
  'rulesHead',
] as const satisfies readonly (keyof ThemePalette)[];

/** OKLab back to a hex colour, clipped to what a screen draws (as lookPalettes.ts does for a palette's turn). */
function hexOf([L, a, b]: readonly [number, number, number]): string {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3,
    m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const channel = (value: number) => {
    const lit = Math.min(1, Math.max(0, value));
    const coded = lit <= 0.0031308 ? lit * 12.92 : 1.055 * lit ** (1 / 2.4) - 0.055;
    return Math.round(coded * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)}${channel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)}${channel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)}`;
}

const luminance = (hex: string) => {
  const [r, g, b] = linear(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const lab = (hex: string) => oklab(linear(hex)) as [number, number, number];

/** How much colour a neutral holds at its lightness: a wash on what is nearly white or nearly black, a little more
    on a line or a muted word, where a hue is seen in less area. */
function wash(L: number): number {
  return L > 0.9 ? 0.011 : L > 0.55 ? 0.016 : L > 0.3 ? 0.02 : 0.013;
}

/** A neutral in the brand's hue, as light as it was. A brand with next to no colour of its own turns nothing grey
    into a guess at a hue: the tint is taken out in proportion. */
function turned(hex: string, hue: number, hold: number): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const [L, a, b] = lab(hex);
  /* Pure white and pure black hold no colour on a screen: they are left as written. */
  if (L > 0.995 || L < 0.02) return hex;
  const chroma = Math.max(Math.hypot(a, b), wash(L)) * hold;
  const at = (depth: number) => hexOf([depth, chroma * Math.cos(hue), chroma * Math.sin(hue)]);
  /* Lightness as the eye reads it is not quite the luminance contrast is measured by: a ground turned to a hue came
     out a hair darker, and a pair that stood at 3:1 on it did not. A pale ground stays as pale, a dark one as dark. */
  let out = at(L);
  const was = luminance(hex);
  for (let step = 1; step <= 10; step++) {
    if (L > 0.9 ? luminance(out) >= was : L < 0.3 ? luminance(out) <= was : true) break;
    out = at(L + (L > 0.9 ? 0.002 : -0.002) * step);
  }
  return out;
}

/** The brand at a depth: as light as asked, with no more colour than reads calmly there. */
function atDepth(brand: string, depth: number, most: number): string {
  const [, a, b] = lab(brand);
  const chroma = Math.min(Math.hypot(a, b), most);
  const hue = Math.atan2(b, a);
  return hexOf([depth, chroma * Math.cos(hue), chroma * Math.sin(hue)]);
}

/** One mode's roles from a brand colour, over the look `base` (a theme that extends nothing has none to turn). */
export function brandRoles(brand: string, mode: 'light' | 'dark', base: ThemeDefinition | undefined): Partial<ThemePalette> {
  const [L, a, b] = lab(brand);
  /* By day the colour is the author's, as written; by night it is lit to where a dark panel shows it, and a link a
     step brighter, as the built-in palettes draw theirs. */
  const accent = mode === 'light' ? brand.toLowerCase() : atDepth(brand, Math.max(L, 0.78), 0.14);
  const link = mode === 'light' ? accent : atDepth(brand, Math.max(L, 0.84), 0.12);
  const roles: Partial<ThemePalette> = { accent, link, focus: accent, navAccent: link, chart1: accent };
  const look = base?.base ?? base?.id;
  if (!base || !look || !TINTED.has(look)) return roles;
  const hue = Math.atan2(b, a);
  const hold = Math.min(1, Math.hypot(a, b) / 0.08);
  const worn = base[mode];
  for (const role of NEUTRALS) {
    const was = worn[role];
    if (typeof was === 'string') roles[role] = turned(was, hue, hold);
  }
  return roles;
}

const HEX = /^#[0-9a-f]{6}$/i;
/** Text needs this much against what it is drawn on (WCAG 1.4.3), and a little over it for a tint's rounding. */
const TEXT = 4.55;

const blend = (a: string, b: string, weight: number): string =>
  `#${[1, 3, 5]
    .map((at) =>
      Math.round(parseInt(a.slice(at, at + 2), 16) * weight + parseInt(b.slice(at, at + 2), 16) * (1 - weight))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;

/** The colour as it is where it reads on every ground `grounds` gives for it, else the nearest depth of it that does. */
function readable(color: string, grounds: (color: string) => readonly string[]): string {
  const reads = (candidate: string) => grounds(candidate).every((ground) => contrast(candidate, ground) >= TEXT);
  if (reads(color)) return color;
  const [L] = lab(color);
  for (let step = 1; step <= 48; step++)
    for (const depth of [L - step * 0.02, L + step * 0.02]) {
      if (depth < 0.12 || depth > 0.98) continue;
      /* A light word of a strong colour glares, so it is held as the night's accent is. */
      const candidate = atDepth(color, depth, depth > 0.75 ? 0.14 : 0.4);
      if (reads(candidate)) return candidate;
    }
  return color;
}

/** The series in the order nearest the look's in which each stands apart from the one before it, the brand first. */
function apart(series: readonly string[]): readonly string[] | undefined {
  const [first, ...rest] = series;
  const place = (placed: string[], left: readonly string[]): string[] | undefined => {
    if (!left.length) return placed;
    for (const next of left) {
      if (!chartsApart(placed.at(-1)!, next)) continue;
      const found = place(
        [...placed, next],
        left.filter((other) => other !== next),
      );
      if (found) return found;
    }
    return undefined;
  };
  return first === undefined ? undefined : place([first], rest);
}

/** A branded mode with the colours the look put beside the brand moved out of its way. `named`: the author's own, kept.
    `pattern`: how much of the line colour the page's pattern is drawn in, since a word stands on that too. */
export function settled(worn: ThemePalette, named: Partial<ThemePalette>, pattern = 0): ThemePalette {
  const { accent, accentSoft, surface, ground, raised } = worn;
  /* A menu that names no colours of its own wears the page's. */
  const navGround = worn.navGround ?? surface;
  const navInk = worn.navInk ?? worn.ink;
  if (![accent, surface, navGround, navInk].every((color) => color && HEX.test(color))) return worn;
  const out: ThemePalette = { ...worn };
  const pages = [surface, ground, raised].filter((color): color is string => color !== undefined && HEX.test(color));
  if (pattern && ground && HEX.test(ground) && worn.line && HEX.test(worn.line)) pages.push(blend(worn.line, ground, pattern));
  if (named.accentInk === undefined) {
    const wash = accentSoft !== undefined && HEX.test(accentSoft) ? [accentSoft] : [];
    const ink = readable(accent, () => [...pages, ...wash]);
    if (ink !== accent) out.accentInk = ink;
  }
  if (named.navAccent === undefined) {
    /* The menu's own ground, a hovered entry's, and the mark's own tint behind it (theme.ts stateFindings). */
    const grounds = (color: string) => [
      navGround,
      blend(navInk, navGround, 0.05),
      blend(color, navGround, 0.14),
      blend(accent, navGround, 0.12),
    ];
    const mark = readable(worn.navAccent ?? accent, grounds);
    /* A mark written the same as the accent is drawn in the accent's word (themePresets.ts effectiveThemePalette):
       where that word was deepened for a white page and the menu is dark, the mark is a shade apart, to stay itself. */
    const followed = mark === accent ? (out.accentInk ?? accent) : mark;
    out.navAccent = readable(followed, grounds) === followed ? mark : atDepth(mark, lab(mark)[0] + 0.01, 0.4);
  }
  const keys = ([1, 2, 3, 4, 5, 6, 7, 8] as const).map((n) => `chart${n}` as const);
  const said = keys.some((key) => named[key] !== undefined);
  const series = keys.map((key) => worn[key]).filter((color): color is string => color !== undefined && HEX.test(color));
  if (!said && series.length > 1) {
    /* The first series is drawn in the accent's word where the two are one (as the mark above). */
    const [first, ...rest] = series;
    const order = apart([first === accent ? (out.accentInk ?? accent) : first!, ...rest]);
    order?.slice(1).forEach((color, index) => (out[keys[index + 1]!] = color));
  }
  return out;
}
