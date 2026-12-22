/**
 * The palettes every built-in look offers: one registry, so Cobalt is the same
 * blue in Workshop, Lumen, Mono, Sage, Ledger, Atelier, Graphite and Bloom, and a reader who picks it keeps it
 * when they pick another look. A palette is a color identity only — its hue at
 * the depths a look draws it, light and dark, and the chart series that starts
 * from it. Everything else stays the look's: its grounds and neutrals
 * (Workshop's paper, Lumen's stone, Mono's grays, Sage's cream, Ledger's green-tinted paper and cover), its type,
 * shape and recipes, and which roles it lets the hue reach (`paletteColors`).
 * Workshop keeps one restrained accent under any palette: the hue reaches the
 * few marks a reader takes for the brand color — the primary verb, links and
 * the current tab, the menu's marker, the ring, a checked box, the first
 * series — and never a tint; its fills and rules stay the ink.
 *
 * test/contrast.test.ts measures every palette in every look, light and dark:
 * the hue as text and as a fill's words at 4.5:1, the ring at 3:1, adjacent
 * chart series apart for color-blind readers.
 */
import type { ThemeBase, ThemeColorsOver } from '../../schema/theme.js';
import { chartPairFailure, linear, oklab } from './chartSeparation.js';

/** One mode of a palette: the hue at each depth a look draws it. */
interface PaletteMode {
  /** The hue as text and as a fill under the page's words: a link, a current tab's word, a button (Lumen, Mono, Sage). */
  accent: string;
  /** A link a step brighter than the accent, by night; omitted, the accent. */
  link?: string;
  /** The hue's pale (by night, deep) tint under a selected item: Lumen's. */
  soft: string;
  /** The focus ring: a mid-tone of the hue, 3:1 on every look's grounds. */
  focus: string;
  /** The hue as a signal fill — Workshop's primary verb, as a hazard tag prints it — and the words on it. */
  signal: string;
  onSignal: string;
  /** The first chart series. */
  chart: string;
  /** Ledger's rules by night, where the ring's mid-tone is not the rung it draws them at; omitted, the ring. */
  rule?: string;
  /** A menu accent apart from `link` where a look's menu ground needs its own depth (Parlor's peach menu); omitted, `link`. */
  navAccent?: string;
  /** The words on a primary fill when a look picks its own tinted ink (Parlor's dark raspberry); omitted, computed. */
  onPrimary?: string;
}

interface LookPalette {
  id: string;
  label: string;
  light: PaletteMode;
  dark: PaletteMode;
  /** Where one look draws the hue at another depth: the ink is each look's own ink, Workshop's orange its own, and a
      link a step deeper where Workshop's paper and its menu's hover would otherwise hold it under 4.5:1. */
  looks?: Partial<Record<ThemeBase, { light?: Partial<PaletteMode>; dark?: Partial<PaletteMode> }>>;
}

/* Around the wheel, then the two neutrals, so twelve hues read apart at a glance in the picker. Lumen's five
   (Violet, Teal, Emerald, Rose, Amber) keep their ids and their Lumen colors; Amber moved toward gold so that it and
   Safety orange are two hues, not one. Cobalt is Lumen's own blue. */
export const LOOK_PALETTES: readonly LookPalette[] = [
  {
    id: 'crimson',
    label: 'Crimson',
    light: { accent: '#b42318', soft: '#fdecea', focus: '#d9534a', signal: '#cf2a1e', onSignal: '#faf8f3', chart: '#d63a32' },
    dark: {
      accent: '#ff8f85',
      link: '#ffaca5',
      soft: '#3d1715',
      focus: '#e06158',
      signal: '#ff6b5e',
      onSignal: '#15130f',
      chart: '#e5534b',
    },
  },
  {
    id: 'safety',
    label: 'Safety orange',
    light: { accent: '#b33d0b', soft: '#fdeee4', focus: '#d4612a', signal: '#f26a1b', onSignal: '#1b1813', chart: '#e8691f' },
    dark: {
      accent: '#ff9d66',
      link: '#ffb88f',
      soft: '#3b2112',
      focus: '#d8743a',
      signal: '#ff7a2e',
      onSignal: '#15130f',
      chart: '#f07a32',
    },
    /* Workshop's ring is its own deeper orange (a field report's theme, where the look began). Lumen's pill menu
       writes its current entry in the link on the hue's tint, 4.48:1 at the accent: its link is Workshop's. */
    looks: {
      workshop: { light: { accent: '#c9530b', link: '#aa3600' }, dark: { accent: '#e8742c' } },
      lumen: { light: { link: '#aa3600' } },
      // Gallery draws a chart on linen, where the hue's own lead was under 3:1.
      gallery: { light: { chart: '#dd6119' } },
      parlor: { light: { link: '#aa3600' } },
    },
  },
  {
    id: 'amber',
    label: 'Amber',
    light: { accent: '#875a00', soft: '#fbf2dc', focus: '#b57a33', signal: '#f2a516', onSignal: '#1b1813', chart: '#d97706' },
    dark: {
      accent: '#f4b24a',
      link: '#fbcf86',
      soft: '#3a2a10',
      focus: '#b07d2d',
      signal: '#ffb52e',
      onSignal: '#15130f',
      chart: '#c88317',
    },
    looks: {
      workshop: { light: { link: '#825600' } },
      lumen: { light: { link: '#7e5300' } },
      gallery: { light: { chart: '#cd6f05' } },
      parlor: { light: { link: '#7b5000' } },
    },
  },
  {
    id: 'moss',
    label: 'Moss',
    light: { accent: '#436e10', soft: '#eef4e2', focus: '#638f2a', signal: '#86b828', onSignal: '#1b1813', chart: '#6b9e1f' },
    dark: {
      accent: '#a6d468',
      link: '#bfe28f',
      soft: '#232f15',
      focus: '#7aa743',
      signal: '#a3d65c',
      onSignal: '#15130f',
      chart: '#8cbf45',
    },
    looks: {
      workshop: { light: { link: '#3f6a08' } },
      gallery: { light: { chart: '#64951c' } },
      parlor: { light: { link: '#386006' } },
    },
  },
  {
    /* Muted botanical green — the calm green counterpart to Slate, from Volkan's OKLCH sage ramp. */
    id: 'fern',
    label: 'Fern',
    light: { accent: '#445941', soft: '#def2db', focus: '#6e8a6a', signal: '#445941', onSignal: '#f3f1ec', chart: '#5b7457' },
    dark: {
      accent: '#aec5ab',
      link: '#cadfc6',
      soft: '#1a2818',
      focus: '#90aa8d',
      signal: '#90aa8d',
      onSignal: '#15130f',
      chart: '#7fa17c',
    },
  },
  {
    id: 'emerald',
    label: 'Emerald',
    light: { accent: '#08734f', soft: '#e4f6ed', focus: '#36966f', signal: '#12a26f', onSignal: '#1b1813', chart: '#0e9a6c' },
    dark: {
      accent: '#4ad6a0',
      link: '#7ee6bd',
      soft: '#0f3529',
      focus: '#279771',
      signal: '#34d399',
      onSignal: '#15130f',
      chart: '#12a678',
    },
    /* Ledger's own green is Emerald as the book draws it: a deeper, greyer hue than the shared one, so its marks read
       on its tinted paper and the cover's green sits beside them. */
    looks: {
      workshop: { light: { link: '#006d4a' } },
      lumen: { light: { link: '#006d4a' } },
      parlor: { light: { link: '#006d4a' } },
      ledger: {
        light: { accent: '#0f4d36', link: '#0f5a3f', soft: '#e0ece4', focus: '#3f8a6c', chart: '#0f6b4a' },
        dark: { accent: '#7cc4a0', link: '#8fd1ae', soft: '#183026', focus: '#5fa585', chart: '#5fbf92', rule: '#6fb592' },
      },
    },
  },
  {
    id: 'teal',
    label: 'Teal',
    light: { accent: '#0b6f86', soft: '#e3f5f8', focus: '#3c90a4', signal: '#17a9c4', onSignal: '#1b1813', chart: '#0e8fb0' },
    dark: {
      accent: '#4cc6db',
      link: '#79d6e6',
      soft: '#0f3540',
      focus: '#2a8a9c',
      signal: '#3ccbe0',
      onSignal: '#15130f',
      chart: '#0c8ab0',
    },
    /* A step deeper on Workshop's paper and on Atelier's, whose menu's hover is the warm ground a shade down, and on
       Lumen's and Parlor's, whose pill menu writes its current entry in the link on the hue's tint (4.43:1 at the accent). */
    looks: {
      workshop: { light: { link: '#00687e' } },
      atelier: { light: { link: '#00687e' } },
      lumen: { light: { link: '#00687e' } },
      parlor: { light: { link: '#00687e' } },
    },
  },
  {
    /* Crisp mid-blue sitting cleanly between Teal and Cobalt, from Volkan's OKLCH sky ramp. */
    id: 'sky',
    label: 'Sky',
    light: { accent: '#286492', soft: '#e8f4fe', focus: '#3f84ba', signal: '#286492', onSignal: '#f3f1ec', chart: '#4c93c9' },
    dark: {
      accent: '#8ec4f1',
      link: '#b5ddff',
      soft: '#01263f',
      focus: '#6ba8d9',
      signal: '#8ec4f1',
      onSignal: '#15130f',
      chart: '#6ba8d9',
    },
    looks: {
      parlor: { light: { link: '#245c88' } },
    },
  },
  {
    id: 'cobalt',
    label: 'Cobalt',
    light: { accent: '#2d4fd6', soft: '#eef1fd', focus: '#6880e0', signal: '#2f5ce8', onSignal: '#faf8f3', chart: '#2557e0' },
    dark: {
      accent: '#8aa1ff',
      link: '#91a8ff',
      soft: '#1d2547',
      focus: '#5a73d6',
      signal: '#7f9cff',
      onSignal: '#15130f',
      chart: '#4369f0',
    },
    /* Signal's cobalt palette wears its electric telemetry blue (#3457e6 light, #7396ff dark); Porcelain wears mineral
       indigo by day (#3b4cca) and atmospheric ice-indigo by night (#818cf8). */
    looks: {
      signal: {
        light: { accent: '#3457e6', link: '#2a49cc', soft: '#eaefff', focus: '#5c79f2', chart: '#3457e6' },
        dark: { accent: '#7396ff', link: '#8dabff', soft: '#182347', focus: '#5272e6', chart: '#7396ff' },
      },
      porcelain: {
        light: { accent: '#3b4cca', link: '#3342b8', soft: '#eef0fd', focus: '#6675e0', chart: '#3b4cca' },
        dark: { accent: '#818cf8', link: '#98a2ff', soft: '#1c2142', focus: '#636ee0', chart: '#818cf8' },
      },
    },
  },
  {
    id: 'violet',
    label: 'Violet',
    light: { accent: '#6534d8', soft: '#f1ecff', focus: '#8a6ee6', signal: '#7445e8', onSignal: '#faf8f3', chart: '#9a6cf7' },
    dark: {
      accent: '#ad91ff',
      link: '#bea8ff',
      soft: '#2a2154',
      focus: '#7c63cf',
      signal: '#a98cff',
      onSignal: '#15130f',
      chart: '#9a78ec',
    },
    looks: {
      signal: {
        light: { chart: '#6534d8' },
        dark: { chart: '#ad91ff' },
      },
    },
  },
  {
    id: 'plum',
    label: 'Plum',
    light: { accent: '#8a1f8f', soft: '#f8eaf8', focus: '#b65bbb', signal: '#a3289f', onSignal: '#faf8f3', chart: '#b847c0' },
    dark: {
      accent: '#e28cea',
      link: '#edaef2',
      soft: '#3a1840',
      focus: '#b366bb',
      signal: '#e083ea',
      onSignal: '#15130f',
      chart: '#d062d8',
    },
  },
  {
    id: 'rose',
    label: 'Rose',
    light: { accent: '#b4185a', soft: '#fdebf2', focus: '#d0608f', signal: '#c92265', onSignal: '#faf8f3', chart: '#e0428a' },
    dark: {
      accent: '#f57ab9',
      link: '#f9a6cf',
      soft: '#3e1631',
      focus: '#bd5a8f',
      signal: '#ff70aa',
      onSignal: '#15130f',
      chart: '#e0559b',
    },
    /* Parlor's default rose wears its raspberry depth (#c2255c, link #a81d4e, peach-menu accent #a11a49, blush #f8e5eb)
       and by night soft rose (#ff8fb3 on deep raspberry #3a0a1d, link #ff9dbc, menu accent #ffa3c1). */
    looks: {
      parlor: {
        light: {
          accent: '#c2255c',
          link: '#a81d4e',
          soft: '#f8e5eb',
          navAccent: '#a11a49',
          onPrimary: '#ffffff',
          chart: '#c2255c',
        },
        dark: {
          accent: '#ff8fb3',
          link: '#ff9dbc',
          soft: '#39273a',
          navAccent: '#ffa3c1',
          onPrimary: '#3a0a1d',
          chart: '#ff8fb3',
        },
      },
    },
  },
  {
    id: 'slate',
    label: 'Slate',
    light: { accent: '#3f5670', soft: '#ebeff4', focus: '#6e8399', signal: '#4c6584', onSignal: '#faf8f3', chart: '#5f7690' },
    dark: {
      accent: '#a8bbd2',
      link: '#c2d0e1',
      soft: '#1f2733',
      focus: '#6f86a3',
      signal: '#9fb4cf',
      onSignal: '#15130f',
      chart: '#8a9fba',
    },
  },
  {
    /* No hue: the look's own ink is the accent. Mono's and Sage's original colors are this palette as they draw it. */
    id: 'ink',
    label: 'Ink',
    light: { accent: '#1c1a17', soft: '#eeedeb', focus: '#726c64', signal: '#1c1a17', onSignal: '#ffffff', chart: '#2b2620' },
    dark: { accent: '#eeece8', soft: '#2a2826', focus: '#9f9a92', signal: '#eeece8', onSignal: '#121110', chart: '#d9d0c0' },
    looks: {
      workshop: {
        light: { accent: '#5f574b', signal: '#1b1813', onSignal: '#faf8f3' },
        dark: { accent: '#a59c8d', signal: '#efe9de', onSignal: '#15130f' },
      },
      mono: {
        light: { accent: '#000000', focus: '#000000', chart: '#000000' },
        dark: { accent: '#ffffff', focus: '#ffffff', chart: '#ffffff' },
      },
    },
  },
];

/** How far apart two series are to the reader who tells them apart least (OKLab ΔE ×100), and whether every reader
    does (chartSeparation.ts). */
function apart(a: string, b: string): boolean {
  return !chartPairFailure(a, b);
}
function nearness(a: string, b: string): number {
  const x = oklab(linear(a)),
    y = oklab(linear(b));
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/**
 * A look's series led by a palette's hue. The lead takes the first place and the look's series follow in their own
 * order, less the lead where it is one of them, else less the one nearest it, so a chart never shows two of a hue.
 * Where a neighbor would sit too close to the one before it for a color-blind reader, the next that reads apart takes
 * its place: the first order, in the look's own, in which every neighbor does. Where none does without the nearest,
 * the next nearest is left out instead; a look whose series cannot be set apart at all keeps its own order.
 */
function ledSeries(series: readonly string[], lead: string): string[] {
  const own = series.findIndex((color) => color.toLowerCase() === lead.toLowerCase());
  const leaving =
    own >= 0 ? [own] : series.map((_, index) => index).sort((a, b) => nearness(series[a]!, lead) - nearness(series[b]!, lead));
  for (const left of leaving) {
    const rest = series.filter((_, index) => index !== left);
    const order: string[] = [];
    const used = new Set<number>();
    const place = (before: string): boolean => {
      if (order.length === rest.length) return true;
      for (let index = 0; index < rest.length; index++) {
        if (used.has(index) || !apart(before, rest[index]!)) continue;
        used.add(index);
        order.push(rest[index]!);
        if (place(rest[index]!)) return true;
        order.pop();
        used.delete(index);
      }
      return false;
    };
    if (place(lead)) return [lead, ...order];
  }
  return [lead, ...series.filter((_, index) => index !== leaving[0])];
}

/**
 * One palette as a look draws it, in one mode: the roles the look lets the hue reach, as spec colors.
 *
 * - Workshop: the hue is the primary verb's fill and its words, links and the current tab's rule, the marker beside
 *   the menu's ink block, the ring, a checked box and the first chart series; fills, rules and selection stay the
 *   ink, on paper, with no tint.
 * - Lumen: the accent and its pale tint, links, the ring, the menu's mark and the first chart series.
 * - Mono and Sage: the same, on their own neutral tint for what is chosen (Mono's gray, Sage's warm cream).
 * - Atelier: Mono's reach, on paper: links, the current tab, the ring, the first series, and the hue's wash under what
 *   is chosen; its primary stays the ink.
 * - Graphite: Lumen's reach, and the dark menu's marker in the hue's night depth by day as by night.
 * - Bloom: Lumen's reach and the primary verb's fill.
 * - Ledger: Lumen's reach and the primary verb's fill, and the hue's ink and the rules (the double rule under a table's heads and a dashboard's figures) in it;
 *   the paper and the cover stay the book's own green, with the gilt mark for the current entry.
 */
/** OKLab back to a hex colour, clipped to what a screen draws. */
function hexOf([L, a, b]: readonly number[]): string {
  const l = (L! + 0.3963377774 * a! + 0.2158037573 * b!) ** 3,
    m = (L! - 0.1055613458 * a! - 0.0638541728 * b!) ** 3,
    s = (L! - 0.0894841775 * a! - 1.291485548 * b!) ** 3;
  const channel = (value: number) => {
    const lit = Math.min(1, Math.max(0, value));
    const coded = lit <= 0.0031308 ? lit * 12.92 : 1.055 * lit ** (1 / 2.4) - 0.055;
    return Math.round(coded * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${channel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)}${channel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)}${channel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)}`;
}

/** A palette's hue as one look draws it. */
export function paletteAccent(look: ThemeBase, palette: LookPalette, mode: 'light' | 'dark'): string {
  return { ...palette[mode], ...palette.looks?.[look]?.[mode] }.accent;
}

/** How far apart two colours' hues are on OKLab's wheel, in degrees; 180 where one has no hue at all (a grey reads as
    nothing the other could be taken for). */
export function hueGap(a: string, b: string): number {
  const [, aA, aB] = oklab(linear(a));
  const [, bA, bB] = oklab(linear(b));
  if (Math.hypot(aA, aB) < 0.03 || Math.hypot(bA, bB) < 0.03) return 180;
  const turn = Math.abs(Math.atan2(aB, aA) - Math.atan2(bB, bA));
  return (Math.min(turn, 2 * Math.PI - turn) * 180) / Math.PI;
}

/** The least hue gap between `info` and the accent that reads as another color, and not as the accent's own. */
export const INFO_APART = 50;

const chromaOf = (hex: string) => {
  const [, a, b] = oklab(linear(hex));
  return Math.hypot(a, b);
};
const relativeLuminance = (hex: string) => {
  const [r, g, b] = linear(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrastOf = (a: string, b: string) => {
  const x = relativeLuminance(a);
  const y = relativeLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const hexMix = (a: string, b: string, weight: number) =>
  `#${[1, 3, 5]
    .map((at) =>
      Math.round(parseInt(a.slice(at, at + 2), 16) * weight + parseInt(b.slice(at, at + 2), 16) * (1 - weight))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;

/**
 * `info` is what is merely so (a new step, a note, a key): its own hue, never the accent's. A look's blue under a
 * Cobalt or Slate palette, or a look that wore the palette's hue for it (Bloom), was the accent said twice, so a
 * tab, a link and a "new" chip read as one thing. Where the hue is within INFO_APART degrees of the accent's, it
 * turns to the first of blue, cyan, violet and teal that stands clear of the accent, at the lightness that keeps the
 * 4.5:1 the status colors owe the grounds it is read on (the page, a panel and a raised row), and as much colour as
 * the screen holds at that hue (about what the look's own had). A hue already apart, and a look with no accent hue to be taken for, keep what they wrote.
 */
export function infoApart(colors: ThemeColorsOver, mode: 'light' | 'dark'): ThemeColorsOver {
  const info = colors.status?.info;
  const accent = colors.accent;
  const hex = /^#[0-9a-f]{6}$/i;
  if (!info || !accent || !hex.test(info) || !hex.test(accent) || hueGap(info, accent) >= INFO_APART) return colors;
  const grounds = [colors.ground, colors.surface].filter((ground): ground is string => !!ground && hex.test(ground));
  if (colors.ink && colors.surface && hex.test(colors.ink) && hex.test(colors.surface))
    grounds.push(hexMix(colors.ink, colors.surface, 0.04));
  const [L, a, b] = oklab(linear(info));
  const [, accentA, accentB] = oklab(linear(accent));
  const accentHue = (Math.atan2(accentB, accentA) * 180) / Math.PI;
  const gap = (hue: number) => {
    const turn = Math.abs(((((hue - accentHue) % 360) + 540) % 360) - 180);
    return turn;
  };
  /* Blue first, then cyan, violet and teal: the first that stands INFO_APART away, else the furthest. */
  const hues = [255, 215, 295, 185];
  const chosen = hues.find((hue) => gap(hue) >= INFO_APART) ?? [...hues].sort((x, y) => gap(y) - gap(x))[0]!;
  const radians = (chosen * Math.PI) / 180;
  const chroma = Math.min(Math.max(Math.hypot(a, b), 0.09), 0.13);
  for (const keep of [1, 0.8, 0.6, 0.45]) {
    for (let step = 0; step <= 40; step++) {
      const lightness = mode === 'light' ? L - step * 0.01 : L + step * 0.01;
      const worn = hexOf([lightness, chroma * keep * Math.cos(radians), chroma * keep * Math.sin(radians)]);
      if (hueGap(worn, accent) >= INFO_APART && chromaOf(worn) >= 0.06 && grounds.every((ground) => contrastOf(worn, ground) >= 4.9))
        return { ...colors, status: { ...colors.status, info: worn } };
    }
  }
  return colors;
}

/**
 * A look's own colours turned to another hue: every neutral keeps how light it is and how much colour it holds, and
 * takes the hue of `like` in place of the hue of `was` (the look's default palette's accent). A look whose page is a
 * tint of its hue (Bloom's lavender ground under violet) is that look in another palette only if the page turns with
 * it: an emerald button on a lavender page is two looks at once. A palette with next to no colour of its own (Slate,
 * Ink) takes the tint out in proportion, so the page under it is grey and not a guess at a hue. What a colour means
 * (`status`) and a chart's series are not neutrals and stay as written.
 */
export function rehued(colors: ThemeColorsOver, like: string, was: string): ThemeColorsOver {
  const [, likeA, likeB] = oklab(linear(like));
  const [, wasA, wasB] = oklab(linear(was));
  const turn = Math.atan2(likeB, likeA) - Math.atan2(wasB, wasA);
  const hold = Math.min(1, Math.hypot(likeA, likeB) / Math.max(Math.hypot(wasA, wasB), 1e-6));
  const one = (hex: string) => {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
    const [L, a, b] = oklab(linear(hex));
    const chroma = Math.hypot(a, b) * hold;
    const hue = Math.atan2(b, a) + turn;
    return hexOf([L, chroma * Math.cos(hue), chroma * Math.sin(hue)]);
  };
  const walk = (value: unknown, key: string): unknown =>
    key === 'status' || key === 'chart'
      ? value
      : typeof value === 'string'
        ? one(value)
        : value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, walk(inner, name)]))
          : value;
  return walk(colors, '') as ThemeColorsOver;
}

export function paletteColors(look: ThemeBase, palette: LookPalette, mode: 'light' | 'dark', series: readonly string[]): ThemeColorsOver {
  const tone: PaletteMode = { ...palette[mode], ...palette.looks?.[look]?.[mode] };
  const link = tone.link ?? tone.accent;
  switch (look) {
    case 'workshop':
      /* The few marks a reader takes for the brand color, and no tint: the primary verb's fill and its words, links
         and the current tab's rule, the menu's marker beside its ink block, the ring, a checked box and the first
         chart series. Fills, rules, selection and the menu's block stay the ink, on paper. */
      return {
        accent: tone.signal,
        onAccent: tone.onSignal,
        primary: tone.signal,
        onPrimary: tone.onSignal,
        link,
        focus: tone.accent,
        nav: { accent: link },
        chart: ledSeries(series, tone.chart),
      };
    case 'lumen':
      return {
        accent: tone.accent,
        accentSoft: tone.soft,
        link,
        focus: tone.focus,
        nav: { accent: link },
        chart: ledSeries(series, tone.chart),
      };
    case 'mono':
      return { accent: tone.accent, link, focus: tone.focus, nav: { accent: link }, chart: ledSeries(series, tone.chart) };
    case 'ledger': {
      /* The rules stand in the hue by day, and by night in its mid-tone, a rung under the link so a 3px double rule
         is a line and not a glare on the dark paper. */
      const rule = mode === 'light' ? tone.accent : (tone.rule ?? tone.focus);
      /* The book has one green for its cover's marks, its primary button and its links: a form's primary verb fills
         in the hue like a record's, never in the ink. */
      return {
        accent: tone.accent,
        primary: tone.accent,
        accentSoft: tone.soft,
        accentInk: mode === 'light' ? tone.accent : link,
        link,
        focus: tone.focus,
        rules: { section: rule, head: rule },
        chart: ledSeries(series, tone.chart),
      };
    }
    case 'atelier':
      /* A second colour on a printed page: links, the current tab's rule, the ring and the first series. The primary
         stays the ink and the paper its own. It says no soft accent: what is chosen sits on the hue's wash over the
         paper, which the builder works out for each palette (themeBuild.ts). */
      return { accent: tone.accent, link, focus: tone.focus, nav: { accent: link }, chart: ledSeries(series, tone.chart) };
    case 'graphite': {
      /* The menu is near-black by day too, so its marker is the hue at its night depth, which reads on it; the page
         wears the day's. */
      const night: PaletteMode = { ...palette.dark, ...palette.looks?.[look]?.dark };
      return {
        accent: tone.accent,
        accentSoft: tone.soft,
        link,
        focus: tone.focus,
        nav: { accent: night.link ?? night.accent },
        chart: ledSeries(series, tone.chart),
      };
    }
    case 'gallery':
      /* The hue is the look: the primary button is filled in it, what is chosen sits on its tint. What is merely so
         (a step that is new or under way, a note) keeps the look's own blue, moved off the hue only where the palette
         is itself a blue (infoApart): the accent said twice read as one thing. What a colour warns of or confirms
         keeps its own. */
      return {
        accent: tone.accent,
        primary: tone.accent,
        accentSoft: tone.soft,
        link,
        focus: tone.focus,
        nav: { accent: link },
        chart: ledSeries(series, tone.chart),
      };
    case 'parlor':
      return {
        accent: tone.accent,
        primary: tone.accent,
        ...(tone.onPrimary ? { onPrimary: tone.onPrimary } : {}),
        accentSoft: tone.soft,
        link,
        focus: tone.focus,
        nav: { accent: tone.navAccent ?? link },
        chart: ledSeries(series, tone.chart),
      };
    case 'signal':
      /* Quiet dot-matrix frame with inverted-ink primary actions: the palette reaches the accent, tint, links,
         focus ring, slot marker and lead chart series while the primary button stays stark carbon ink / chalk. */
      return {
        accent: tone.accent,
        accentSoft: tone.soft,
        link,
        focus: tone.focus,
        nav: { accent: tone.navAccent ?? link },
        chart: ledSeries(series, tone.chart),
      };
    case 'porcelain':
      /* Quiet neo-minimalist by day, atmospheric obsidian studio by night: the palette colors the accent, soft wash,
         light-mode primary CTA, links, focus ring, sidebar tick and lead chart series while dark mode keeps crisp
         monochrome white primary actions over neutral obsidian surfaces. */
      return {
        accent: tone.accent,
        ...(mode === 'light' ? { primary: tone.accent, ...(tone.onPrimary ? { onPrimary: tone.onPrimary } : {}) } : {}),
        accentSoft: tone.soft,
        link,
        focus: tone.focus,
        nav: { accent: tone.navAccent ?? link },
        chart: ledSeries(series, tone.chart),
      };
    case 'storefront':
      /* Architectural editorial commerce: monochrome obsidian / chalk primary actions over pure white and warm
         alabaster surfaces, while the palette colors the accent, soft wash, links, focus ring, nav accent and
         lead chart series. */
      return {
        accent: tone.accent,
        accentSoft: tone.soft,
        link,
        focus: tone.focus,
        nav: { accent: tone.navAccent ?? link },
        chart: ledSeries(series, tone.chart),
      };
  }
}
