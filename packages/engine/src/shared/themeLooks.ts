/**
 * The built-in looks as authored specs: each look's palettes, faces, shape,
 * density and recipe picks, written by purpose as an App's own theme is.
 * themePresets.ts compiles them into the presets the server and the browser
 * both wear; the builder and the checks are elsewhere, so they stay out of a
 * first paint that needs only the looks.
 */
import type { ThemeBase, ThemeColorsOver, ThemeSpec } from '../../schema/theme.js';
import { LOOK_PALETTES, infoApart, paletteAccent, paletteColors, rehued } from './lookPalettes.js';
import { familyRecipes, recipeParts } from './themeRecipeFamilies.js';
import { BARLOW, INTER, MANROPE } from './themeFaces.js';

/** The system's own interface face on every machine; nothing is fetched and
    nothing is bundled. A look's identity is its type roles: size, weight and tracking. */
const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
const HELVETICA = '"Helvetica Neue", Helvetica, Arial, ui-sans-serif, sans-serif';
/** Parlor's faces: Onest for interface and data, Gabarito for headings and figures, each shipped as a sheet of its
    own (onestFace.css, gabaritoFace.css) and fetched only by a page set in them, with Arial cut to each face's measure
    while it arrives. */
const ONEST = `Onest, "Onest Fallback", ${SANS}`;
const GABARITO = `Gabarito, "Gabarito Fallback", ${ONEST}`;
/** Signal's heading, figure, label and nav face: Geist Mono, shipped as a sheet of its own (geistmonoFace.css) and
    fetched only by a page set in it, with Liberation Mono / Menlo cut to its measure while it arrives. */
const GEIST_HEADING = `"Geist Mono", "Geist Mono Fallback", ${INTER}`;
const GEIST_CODE = `"Geist Mono", "Geist Mono Fallback", ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
const BARLOW_CONDENSED = `"Barlow Semi Condensed", "Barlow Semi Condensed Fallback", Barlow, "Arial Narrow", sans-serif`;
/** Ledger's figures: IBM Plex Mono, shipped with Ledger's sheet (ledgerLook.css) and fetched only by a page
    wearing it; the metric-matched fallback stands in until it arrives. */
const PLEX_MONO = `'IBM Plex Mono', 'IBM Plex Mono Fallback', ui-monospace, Menlo, monospace`;
/** A data column's figures in every built-in look (`fonts.figures`, drawn as `--figures`, themeFamilies.css): Plex Mono, with
    the fallback cut to its measure while it arrives. A theme that names a data face and no figures face draws its figures
    in that face, so each built-in that names a data face says this one, and its figures stay as they were. */
const FIGURES = `'IBM Plex Mono', 'IBM Plex Mono Fallback', ui-monospace, Menlo, monospace`;
/** Atelier's and Gallery's editorial titles: Newsreader, shipped as a sheet of its own (newsreaderFace.css) and
    fetched only by a page set in it, with Georgia / Liberation Serif cut to its measure while it arrives so headings
    keep true editorial strokes (including Gallery's 500) across macOS, Windows and Linux. */
const BOOK_SERIF = `Newsreader, "Newsreader Fallback", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif`;
/** Graphite's labels: the machine's monospace, as an instrument's engraving is whatever the maker cut. */
const SYSTEM_MONO = `ui-monospace, "SF Mono", Menlo, Consolas, monospace`;

/** A look as written here: its own grounds, neutrals and meaning colors, and the palette (lookPalettes.ts) it wears
    until a reader or the App picks another. The hue's roles are the palette's, so a look never names them. */
type HouseLook = Omit<Extract<ThemeSpec, { extends?: undefined; colors: { light: unknown } }>, 'colors' | 'id' | 'palettes'> & {
  id: ThemeBase;
  colors: { light: ThemeColorsOver; dark: ThemeColorsOver };
  defaultPalette: string;
  /** The look's page is a tint of its hue, so its neutrals turn with the palette worn (lookPalettes.ts `rehued`).
      The word is the palette the colours below are written in, which need not be the one the look wears by default:
      Bloom's are violet's, and it is worn grey until someone picks a hue. */
  tinted?: string;
};

/** A look written over a flagship, as an App's theme is over the look it `extends`: it names the flagship (`over`)
    and says only what differs. Its colours are the exception and are its own, whole: a look's colours go through the
    palettes (withPalettes), never over another look's. */
type VariantLook = Pick<HouseLook, 'id' | 'label' | 'colors' | 'defaultPalette'> &
  Partial<Omit<HouseLook, 'id' | 'label' | 'colors' | 'defaultPalette'>> & { over: ThemeBase };

/** The variant as a look of its own: where it says nothing the flagship's shape, type, pace and recipes stand, merged
    as themeBuild.ts merges a theme over its base (a corner, a face and a role's properties one by one; a family the
    variant says over the flagship's parts, a part it says over its own family). `extends` could not say Mono
    this way: a theme cannot say a base's type role or rule width back to the platform's, so each would wear its
    flagship's title, heading and section sizes. Ledger says every role it differs in, and so can. */
function variantOf(base: HouseLook, { over: _over, ...own }: VariantLook): HouseLook {
  const roles: Record<string, object> = { ...base.type?.roles };
  for (const [role, said] of Object.entries(own.type?.roles ?? {})) roles[role] = { ...roles[role], ...said };
  const face = (font: NonNullable<HouseLook['type']>['font']) =>
    typeof font === 'string' ? { ui: font, data: font, heading: font } : font;
  const shape = { ...base.shape, ...own.shape };
  for (const key of ['radius', 'border', 'height'] as const)
    if (base.shape?.[key] || own.shape?.[key]) Object.assign(shape, { [key]: { ...base.shape?.[key], ...own.shape?.[key] } });
  return {
    ...base,
    ...own,
    shape,
    type: { ...base.type, ...own.type, font: { ...face(base.type?.font), ...face(own.type?.font) }, roles },
    ...(base.surface || own.surface ? { surface: { ...base.surface, ...own.surface } } : {}),
    recipes: { ...familyRecipes(base.recipes), ...recipeParts(base.recipes), ...familyRecipes(own.recipes), ...recipeParts(own.recipes) },
  } as HouseLook;
}

/** Spec colors over spec colors: a group (`nav`, `status`, `rules`) role by role, a series whole. */
function overColors(base: ThemeColorsOver, top: ThemeColorsOver): ThemeColorsOver {
  return {
    ...base,
    ...top,
    ...(base.nav || top.nav ? { nav: { ...base.nav, ...top.nav } } : {}),
    ...(base.status || top.status ? { status: { ...base.status, ...top.status } } : {}),
    ...(base.rules || top.rules ? { rules: { ...base.rules, ...top.rules } } : {}),
  };
}

/** A look with every palette: its own colors are its default palette's, and each palette is the same hue as it is in
    every other look (scripts/theme-presets.mjs keeps only what a palette changes). */
function withPalettes({ tinted, ...look }: HouseLook): ThemeSpec {
  const series = (mode: 'light' | 'dark') => (look.colors[mode].chart ?? []).filter((color): color is string => typeof color === 'string');
  const named = (id: string) => LOOK_PALETTES.find((palette) => palette.id === id)!;
  /* A tinted look's colours are written in one palette's hue; under any other they turn to that one's. */
  const own = (id: string, mode: 'light' | 'dark') =>
    tinted && id !== tinted
      ? rehued(look.colors[mode], paletteAccent(look.id, named(id), mode), paletteAccent(look.id, named(tinted), mode))
      : look.colors[mode];
  /* What is merely so (`status.info`) is a hue of its own under every palette: a look's blue under Cobalt or Slate, or
     a look that wore the palette's own hue for it, was the accent said twice (infoApart). */
  const worn = (id: string, mode: 'light' | 'dark') =>
    infoApart(overColors(own(id, mode), paletteColors(look.id, named(id), mode, series(mode))), mode);
  return {
    ...look,
    colors: { light: worn(look.defaultPalette, 'light'), dark: worn(look.defaultPalette, 'dark') },
    palettes: LOOK_PALETTES.map((palette) => ({
      id: palette.id,
      label: palette.label,
      light: worn(palette.id, 'light'),
      dark: worn(palette.id, 'dark'),
    })),
  } as ThemeSpec;
}

/** The built-in looks: Workshop, the default an App wears, then Lumen, Mono, Ledger, Atelier, Graphite,
    Gallery, Parlor, Signal, Porcelain and Storefront.
    Each is written as an App would write its own (`defineTheme`,
    packages/engine/schema/theme.d.ts): colours by purpose, a shape, a type and a pick from the
    recipe menu (themeBuild.ts), and built by the same `buildTheme` an App's
    theme goes through once `compileTheme` has checked it. A look the menu
    could not say would extend the menu, never be special-cased. An App's
    theme `extends` one of them, or none (docs/theming.md shows a few that
    extend none). Every look draws its content on a white or near-white
    ground (Parlor's white panels on warm stone are the warm page) and keeps its
    colour for the bar, the accent and the current item; captions take an ink
    darker than the hairlines and still quieter than the text. `lineControl`
    is a form control's edge, at 3:1 on surface, ground and raised (WCAG
    1.4.11): the look's lineStrong where that already clears it, else one step
    toward the ink.

    The title weight (`type.roles.title.weight`) is never past 700: a heavier
    ask resolved a book face to its Black cut, a masthead where a title was
    meant, and broke the record's head. Mono titles at 700; Lumen's
    softer titles at 600; Workshop's condensed bold at 700.

    Each wears every palette in lookPalettes.ts; its own colors are its
    default palette's (Workshop's, Atelier's and Gallery's Safety orange,
    Lumen's and Porcelain's Cobalt, Mono's Ink, Ledger's Emerald, Graphite's
    Teal, Parlor's Rose, Signal's Violet, and Storefront's Fern). */
const WRITTEN: readonly (HouseLook | VariantLook)[] = [
  {
    // The desk as a workbench, ported from a field report's theme, and
    // refreshed in rc.18 so the work sits on white: the warm paper and its
    // grain frame it (the top bar, the menu and one band behind a page's
    // head: a list's title, tabs and filters, a record's trail, name and
    // facts), as a sheet is clipped to a board, and rows, fields and cards
    // stay white. Ink-black type and one restrained hue — Safety orange
    // unless a palette says another. The hue reaches only the marks a reader
    // takes for the brand color: the primary verb, filled, with the ink's
    // words on it as a hazard tag prints them (the look's one idea), links
    // and the current tab's rule, a 3px marker beside the menu's current
    // entry (like a tool's slot on a pegboard), the focus ring, a checked
    // box and the first chart series. The current entry is a soft tint of
    // the menu's ink, by day and by night: the brightest thing on a screen
    // is the orange verb, never the menu. Barlow's semi-condensed bold sets
    // the titles, in sentence case, the sections, a stat's figures and the
    // App's name, the one word in capitals (the brand's stamp); it is the
    // look's voice, so it is large where it speaks. Tabs, column heads and
    // labels are Barlow in sentence case, the labels in the muted ink.
    // Hairlines part the sections and close a table's heads, corners are
    // near-square and nothing floats (workshopLook.css; docs/design.md,
    // Workshop).
    id: 'workshop',
    label: 'Workshop',
    defaultPalette: 'safety',
    colors: {
      light: {
        // White to work on; the paper (#f2ede3) is the frame's: the menu, the bar and the band behind a page's head,
        // which is the raised ground (recipes.header 'band'), so a hovered row is the paper too.
        ground: '#fbfaf7',
        surface: '#ffffff',
        raised: '#f2ede3',
        ink: '#1b1813',
        inkMuted: '#4f483d',
        inkSubtle: '#5f574b',
        line: '#e6e1d8',
        lineStrong: '#8b8274',
        lineControl: '#7d7466',
        accentInk: '#1b1813',
        accentSoft: '#e7dfd0',
        primary: '#1b1813',
        link: '#1b1813',
        shadow: '#3a3020',
        status: { good: '#106b38', warning: '#934a06', critical: '#c52a2a', info: '#2f5578' },
        nav: {
          ground: '#f2ede3',
          ink: '#1b1813',
          muted: '#4f483d',
          line: '#d8cfbe',
          accent: '#1b1813',
          // The current entry: a crisp warm-paper card clipped to the pegboard with its orange slot kept (workshopLook.css).
          current: '#faf7f0',
          onCurrent: '#1b1813',
        },
        // Hairlines, not 2px of ink: a section and a table's heads stand on the rule a row does.
        rules: { section: '#e6e1d8', head: '#e6e1d8' },
        chart: ['#2b2620', '#9a6cf7', '#0e9a6c', '#d97706', '#e0428a', '#0e8fb0', '#a3510b', '#94a3b8'],
      },
      dark: {
        ground: '#121110',
        surface: '#1b1a17',
        raised: '#252320',
        ink: '#efe9de',
        inkMuted: '#c2b9aa',
        inkSubtle: '#a59c8d',
        line: '#2c2a26',
        lineStrong: '#6d6555',
        lineControl: '#7a7262',
        accentInk: '#efe9de',
        accentSoft: '#2a2723',
        primary: '#efe9de',
        link: '#efe9de',
        status: { good: '#4ade80', warning: '#fbbf24', critical: '#f87171', info: '#91a8ff' },
        nav: {
          ground: '#0f0e0d',
          ink: '#efe9de',
          muted: '#b3aa9b',
          line: '#24221f',
          accent: '#efe9de',
          // The ink at 10% over the menu's ground, not the inverted cream block, which was the brightest thing on a
          // screen at night.
          current: '#252422',
          onCurrent: '#efe9de',
        },
        rules: { section: '#2c2a26', head: '#2c2a26' },
        chart: ['#d9d0c0', '#9a78ec', '#12a678', '#c88317', '#e0559b', '#1597b9', '#d26b3b', '#6b7694'],
      },
    },
    shape: {
      radius: { control: '2px', field: '2px', pill: '2px', panel: '2px' },
      elevation: 'flat',
      border: { panel: '1px', rule: '1px' },
    },
    type: {
      font: { ui: BARLOW, data: BARLOW, heading: BARLOW_CONDENSED, figures: FIGURES },
      base: '14px',
      roles: {
        // A page still names itself in the workshop's voice, the condensed bold, in sentence case.
        title: { face: 'heading', size: '34px', weight: 700, case: 'none', tracking: '-0.005em', leading: 1.1 },
        heading: { face: 'heading', size: '28px', weight: 700, case: 'none', tracking: '0em' },
        section: { face: 'heading', size: '19px', weight: 700, case: 'none', tracking: '0.005em' },
        // A step under the base, in the semibold the look already ships: Barlow comes at 400 and 600 only, so a 500
        // drew at 400, as loud as the values under it. The muted ink (parts below) keeps the 600 quieter than a value.
        label: { face: 'ui', size: '12px', weight: 600, case: 'none', tracking: '0em' },
        data: { features: ['tnum'] },
        figure: { face: 'heading', size: '40px', weight: 700, features: ['tnum'] },
        nav: { weight: 500 },
      },
    },
    surface: { nav: { kind: 'grain' } },
    parts: {
      ground: { ground: 'ground' },
      'nav.group': { ink: 'nav.muted' },
    },
    // Compact, as the other looks: see Mono's density.
    density: 'compact',
    rhythm: 'house',
    recipes: {
      // Everything open on the white sheet: one divided strip of figures, not a 2px ink rule over each.
      blocks: 'open',
      // The current one is a block of the ink: the window filled, the menu's entry with its slot beside it, and a
      // record's tabs apart, on a rule in the hue.
      current: 'inverted',
      nav: 'slot',
      tabs: 'rule',
      bar: 'ruled',
      buttons: 'keyed',
      // Unapplied filters sit as quiet borderless inline triggers beside the search field.
      filters: 'quiet',
      rules: 'hairline',
      banner: 'plain',
      lanes: 'tag',
      // The paper under a page's head: the frame reaches the title, tabs and filters, and the rows start on white.
      header: 'band',
    },
  },
  {
    // Precision workspace: cool slate ground framing crisp white surface cards,
    // elevation on cards and floating layers, one confident cobalt accent for
    // primary actions, selection and lead series; separated stat tiles with
    // sparklines, framed data tables, semantic pill-dot statuses and smooth
    // gradient charts in Inter with lining tabular figures.
    id: 'lumen',
    label: 'Lumen',
    defaultPalette: 'cobalt',
    colors: {
      light: {
        ground: '#f8fafc',
        surface: '#ffffff',
        raised: '#f1f5f9',
        ink: '#0f172a',
        inkMuted: '#475569',
        inkSubtle: '#515e70',
        line: '#e2e8f0',
        lineStrong: '#7c899b',
        lineControl: '#7c899b',
        primary: '#0f172a',
        onPrimary: '#ffffff',
        status: {
          good: '#127a40',
          warning: '#a65308',
          critical: '#c52a2a',
          info: '#2d4fd6',
        },
        nav: {
          ground: '#f5f7fa',
          ink: '#0f172a',
          muted: '#475569',
          line: '#e2e8f0',
        },
        rules: {
          section: '#e2e8f0',
          head: '#e2e8f0',
        },
        chart: ['#2557e0', '#9a6cf7', '#0e9a6c', '#d97706', '#e0428a', '#0e8fb0', '#a3510b', '#94a3b8'],
      },
      dark: {
        ground: '#0b0e14',
        surface: '#111620',
        raised: '#181f2c',
        ink: '#edf2f7',
        inkMuted: '#aeb9cc',
        inkSubtle: '#94a1b6',
        line: '#222a38',
        lineStrong: '#647084',
        lineControl: '#717d92',
        primary: '#edf2f7',
        onPrimary: '#0b0e14',
        status: {
          good: '#4ade80',
          warning: '#fbbf24',
          critical: '#f87171',
          info: '#91a8ff',
        },
        nav: {
          ground: '#0d1118',
          ink: '#edf2f7',
          muted: '#a4b0c3',
          line: '#1e2532',
        },
        rules: {
          section: '#222a38',
          head: '#222a38',
        },
        chart: ['#3559e6', '#9a78ec', '#12a678', '#c88317', '#e0559b', '#1597b9', '#d26b3b', '#6b7694'],
      },
    },
    shape: {
      radius: { control: '6px', field: '6px', pill: 'round' },
      elevation: 'raised',
      border: { rule: '1px' },
    },
    type: {
      font: { ui: INTER, data: INTER, heading: INTER },
      roles: {
        title: { size: '26px', weight: 600, tracking: '-0.022em' },
        heading: { size: '21px', weight: 600, tracking: '-0.018em' },
        section: { size: '15px', weight: 600, tracking: '-0.01em' },
        body: { features: ['cv02', 'cv03', 'cv04', 'cv11'] },
        data: { features: ['tnum'] },
        figure: { size: '26px', weight: 600, tracking: '-0.025em', features: ['tnum'] },
      },
    },
    density: 'compact',
    recipes: {
      blocks: 'open',
      fields: 'rail',
      table: 'quiet',
      stat: 'divided',
      current: 'pill',
      tabs: 'underline',
      bar: 'airy',
      status: 'quiet',
      board: 'plain',
      chart: 'line',
      buttons: 'raised',
      filters: 'quiet',
      rules: 'hairline',
      avatar: 'round',
      banner: 'plain',
      steps: 'strip',
    },
  },
  {
    // Black and white, set like a Swiss poster. One face and nothing beside it: no monospace, no capitals, so size and
    // weight alone rank a page, a title and a figure large, bold and tight, and everything else plain. A 2px rule in
    // the ink closes a bar, a table's heads and the top of a figure or a lane, hairlines part the rest, and nothing is
    // boxed (`fields: 'rail'` with `rules: 'ink'`, themeFamilies.css's printed page). What is current is an inverted
    // block, a link is underlined because its ink is the text's, corners are square, and colour is left to status.
    id: 'mono',
    label: 'Mono',
    defaultPalette: 'ink',
    colors: {
      light: {
        ground: '#ffffff',
        surface: '#ffffff',
        raised: '#f2f2f2',
        ink: '#000000',
        inkMuted: '#333333',
        inkSubtle: '#555555',
        line: '#d4d4d4',
        lineStrong: '#000000',
        lineControl: '#000000',
        accentSoft: '#ebebeb',
        status: {
          good: '#0a6b3a',
          warning: '#7a5200',
          critical: '#b3261e',
          info: '#0a4fc2',
        },
        nav: {
          ground: '#ffffff',
          ink: '#000000',
          muted: '#333333',
          line: '#000000',
        },
        chart: ['#000000', '#6b6b6b', '#333333', '#8e8e8e', '#505050', '#a8a8a8', '#1c1c1c', '#c8c8c8'],
      },
      dark: {
        ground: '#000000',
        surface: '#0a0a0a',
        raised: '#161616',
        ink: '#ffffff',
        inkMuted: '#d0d0d0',
        inkSubtle: '#a8a8a8',
        line: '#3a3a3a',
        lineStrong: '#ffffff',
        lineControl: '#ffffff',
        accentSoft: '#262626',
        status: {
          good: '#6fdc9c',
          warning: '#f2c94c',
          critical: '#ff8a80',
          info: '#8fb8ff',
        },
        nav: {
          ground: '#000000',
          ink: '#ffffff',
          muted: '#bdbdbd',
          line: '#ffffff',
        },
        chart: ['#ffffff', '#8a8a8a', '#cccccc', '#6a6a6a', '#a8a8a8', '#4a4a4a', '#e6e6e6', '#333333'],
      },
    },
    shape: { radius: { control: '0px', field: '0px', pill: '0px' }, elevation: 'flat', border: { rule: '2px' } },
    /* Figures and the labels that make the look in the platform's monospace, the labels and the bar's entries in
       capitals: not data, which a reader who wants monospace picks in Preferences. */
    type: {
      font: { ui: HELVETICA, data: HELVETICA, heading: HELVETICA },
      roles: {
        title: { size: '36px', weight: 700, tracking: '-0.03em', leading: 1.05 },
        heading: { size: '28px', weight: 700, tracking: '-0.03em' },
        section: { size: '18px', weight: 700, tracking: '-0.015em' },
        label: { size: '12px', weight: 600, case: 'none', tracking: '0em' },
        data: { features: ['tnum'] },
        nav: { weight: 500 },
        figure: { face: 'heading', size: '40px', weight: 700, tracking: '-0.03em', features: ['tnum'] },
      },
    },
    /* Compact, as Lumen: these looks' comfortable cut zooms by 1.12, and a wide list (Lintel's rent roll at a 1280px
       desk) then overflowed sideways. A reader's own density still wins. */
    density: 'compact',
    /* Open, edge-to-edge stark paper, and the current one inverted wherever it is; a figure framed in the ink, and a
       breakdown's steps as the hairline cards the plain structure draws. */
    recipes: {
      blocks: 'ruled',
      table: 'open',
      current: 'inverted',
      bar: 'ruled',
      status: 'dot',
      links: 'underline',
      lanes: 'plain',
      banner: 'plain',
      filters: 'quiet',
      pane: 'edge',
    },
  },
  {
    // A bookkeeper's desk, ported from a field report's theme (it extended Lumen; here it stands alone). What makes it
    // a ledger is four things and no more: figures in a monospace (IBM Plex Mono) so they line up down a column, rows
    // on a band so an amount is followed across, a double rule under a column's heads and a page's figures as a ledger
    // closes a total (ledgerLook.css), and the book's cover, a deep green menu with a gilt mark for the current entry.
    // Everything read is Inter in sentence case: names, statuses, headings and heads. It had them all in the
    // monospace, over graph paper, in boxes ruled in the strong line, and a page of names was read as a printout.
    // By night the cover goes near-black green and the same green is lifted to a mint that reads on it. A palette
    // moves the hue the reader's marks are drawn in (accent, links, the ring, the rules, the first series) and leaves
    // the paper and the cover the book's own. Written over Lumen: its Inter, its headings, its hairline rule and its
    // compact cut stand, and the book says its corners, its figures, its paper and where its blocks differ.
    over: 'lumen',
    id: 'ledger',
    label: 'Ledger',
    defaultPalette: 'emerald',
    colors: {
      light: {
        ground: '#eef2ec',
        surface: '#fcfdfb',
        raised: '#eaf0ea',
        /* A step off the paper, not the raised ground: a stripe is a guide for the eye, not a thing. */
        band: '#f3f7f3',
        ink: '#0f1a14',
        inkMuted: '#44524a',
        inkSubtle: '#52605a',
        line: '#d3ddd5',
        lineStrong: '#7f8f85',
        lineControl: '#748479',
        onAccent: '#ffffff',
        accentInk: '#0f4d36',
        primary: '#0f4d36',
        status: { good: '#11753d', warning: '#9e4f08', critical: '#c52a2a', info: '#2d4fd6' },
        nav: {
          ground: '#103d2c',
          ink: '#e6efe9',
          muted: '#a9c2b4',
          line: '#1d4d3b',
          accent: '#e4cf8f',
          current: '#1c5640',
          onCurrent: '#ffffff',
        },
        rules: { section: '#0f4d36', head: '#0f4d36' },
        chart: ['#0f6b4a', '#9a6cf7', '#0e9a6c', '#d97706', '#e0428a', '#0e8fb0', '#a3510b', '#94a3b8'],
      },
      dark: {
        ground: '#0b1310',
        surface: '#111c17',
        raised: '#18251f',
        band: '#15211b',
        ink: '#e3ece6',
        inkMuted: '#afc0b6',
        inkSubtle: '#93a59a',
        line: '#1c2a23',
        lineStrong: '#587064',
        lineControl: '#66806f',
        onAccent: '#0b1310',
        accentInk: '#8fd1ae',
        primary: '#7cc4a0',
        status: { good: '#4ade80', warning: '#fbbf24', critical: '#f87171', info: '#91a8ff' },
        nav: {
          ground: '#08100c',
          ink: '#dfe9e3',
          muted: '#9fb3a7',
          line: '#18261f',
          accent: '#e0cd94',
          current: '#163a2b',
          onCurrent: '#ffffff',
        },
        rules: { section: '#6fb592', head: '#6fb592' },
        chart: ['#5fbf92', '#9a78ec', '#12a678', '#c88317', '#e0559b', '#1597b9', '#d26b3b', '#6b7694'],
      },
    },
    shape: {
      radius: { control: '2px', field: '0px', pill: '2px', panel: '0px' },
      elevation: 'flat',
      border: { panel: '1px' },
    },
    type: {
      font: { data: PLEX_MONO },
      roles: {
        title: { size: '26px', tracking: '-0.01em' },
        heading: { size: '20px', weight: 600 },
        // The monospace is for what is counted or filed: an amount, a date, an id. A name beside it is read in Inter.
        data: { reach: 'figures', features: ['tnum', 'zero'] },
        figure: { face: 'data', size: '28px', weight: 500, tracking: '-0.03em', features: ['tnum', 'zero'] },
        nav: { face: 'ui', weight: 400 },
      },
    },
    // Tight between its boxes: a bookkeeper's page holds more rows of figures to the screen than a reader's does.
    rhythm: 'tight',
    recipes: {
      // A page is ruled, not boxed: sections open under a rule, the figures one strip closed as a total is, and a
      // record's side groups captioned between hairlines.
      blocks: 'ruled',
      stat: 'divided',
      // A ledger's rows are banded, every other one on the raised ground, so an amount is followed across a wide page.
      table: 'banded',
      // The current one inverted, as a filled window is; the cover's entry on a wash of the gilt, tabs on a rule.
      current: 'inverted',
      nav: 'wash',
      tabs: 'rule',
      bar: 'dark',
      status: 'quiet',
      board: 'ruled',
      chart: 'plain',
      buttons: 'accent',
      rules: 'double',
      avatar: 'plain',
      lanes: 'plain',
      filters: 'solid',
    },
  },
  {
    // A printed page. Warm paper, and the machine's book serif for a page's name, its sections, its headings and a
    // figure; a column's heads and a label are quiet in sentence case. Nothing is a card and nothing floats: the menu
    // is the same sheet with a hairline beside it, a table is its rows under the one rule in the ink, a board is
    // columns of entries, and a form, a phone's list and the settings lie open. The one hue is a printer's second
    // colour, rust unless a palette says another, and it reaches links (underlined, as on paper), the current tab's
    // rule, the ring, the first series and the wash under what is chosen; the paper is the look's under every palette,
    // and the one primary button is the ink wherever it stands. For what is read more than it is worked: a client's
    // portal, a report, a catalogue. No face is shipped: the serif is whichever book face the machine has, and the page
    // and its tables are set in its interface face. The airy rhythm stands a page's blocks a quarter further apart, as
    // a printed page's do.
    id: 'atelier',
    label: 'Atelier',
    defaultPalette: 'safety',
    colors: {
      light: {
        ground: '#fbf8f1',
        surface: '#fffdf9',
        raised: '#f0ece4',
        ink: '#1d1a16',
        inkMuted: '#57514a',
        inkSubtle: '#6a6359',
        line: '#e4dfd4',
        lineStrong: '#aba391',
        lineControl: '#8a8372',
        primary: '#1d1a16',
        onPrimary: '#fffdf8',
        status: { good: '#2c6a46', warning: '#855600', critical: '#b3261e', info: '#2b5fa8' },
        /* The menu is the page's own margin: the paper, with no edge of its own colour. Its current entry is
           shaded, not coloured: the one hue is the links' and a figure's in trouble. */
        nav: { ground: '#fbf8f1', ink: '#1d1a16', muted: '#57514a', line: '#e4dfd4', current: '#e9e4da', onCurrent: '#1d1a16' },
        chart: ['#b4472a', '#2b5fa8', '#2c6a46', '#8a6d1f', '#7b4a8c', '#2f7f86', '#a3510b', '#8a8578'],
      },
      dark: {
        ground: '#141210',
        surface: '#1b1815',
        raised: '#25211d',
        ink: '#f1ece4',
        inkMuted: '#b8b0a4',
        inkSubtle: '#9a9286',
        line: '#2e2a25',
        lineStrong: '#5a544b',
        lineControl: '#7f786d',
        primary: '#f1ece4',
        onPrimary: '#141210',
        status: { good: '#6fc08f', warning: '#e0b055', critical: '#f08a80', info: '#86b4f0' },
        nav: { ground: '#141210', ink: '#f1ece4', muted: '#b8b0a4', line: '#2e2a25', current: '#25211d', onCurrent: '#f1ece4' },
        chart: ['#e2896b', '#86b4f0', '#6fc08f', '#d8b65c', '#c79ad6', '#6fc7cf', '#d99a5b', '#8c887f'],
      },
    },
    shape: { radius: { control: '4px', field: '4px', pill: '4px', panel: '6px' }, elevation: 'flat' },
    type: {
      /* No figures face: a date, a phone number and an amount in a table are set in the text's own face, their
         digits lining and a column wide (themeFamilies.css), as a printed table's are. The serif is the title's
         and the large figure's. */
      font: { ui: SANS, data: SANS, heading: BOOK_SERIF },
      roles: {
        title: { face: 'heading', size: '36px', weight: 400, tracking: '-0.015em', leading: 1.1 },
        // A list's name is a chapter's: the serif, a step under the page's own title.
        heading: { face: 'heading', size: '28px', weight: 400, tracking: '-0.01em' },
        // A section's name is a small tracked line over a rule, as a chapter's running head is.
        section: { face: 'heading', size: '20px', weight: 400, case: 'none', tracking: '-0.005em' },
        // A column's head and a figure's label are written as a sentence is, quiet: the section's line is the one
        // set in capitals, and a page of capital heads over capital labels read as a form, not a printed page.
        figure: { face: 'heading', size: '40px', weight: 400, tracking: '-0.015em', features: ['lnum'] },
      },
    },
    // Compact, as the other looks: see Mono's density. The rhythm is the page's air, not the rows'.
    density: 'compact',
    rhythm: 'airy',
    parts: {
      ground: { ground: 'ground' },
    },
    recipes: {
      // A printed page: blocks open under rules, a record's side groups captioned between hairlines. A figure is
      // open with no rule of its own (four ink rules over four figures were the heaviest thing on a list), and a
      // table is open on the paper, its head row over the one rule in the ink.
      blocks: 'ruled',
      stat: 'plain',
      table: 'open',
      // What is chosen sits on a tint; the menu's entry shaded in its ink, a record's tabs on a rule.
      current: 'tint',
      nav: 'quiet',
      tabs: 'rule',
      status: 'quiet',
      chart: 'line',
      // A row is opened by its name, underlined as an index's entry is; what it refers to reads as text.
      links: 'name',
      banner: 'plain',
      lanes: 'plain',
      // No band behind a page's head: a title large on the paper, as a dashboard's greeting already is.
      filters: 'quiet',
      pane: 'edge',
      required: 'optional-word',
      formStep: 'ruled',
    },
  },
  {
    // An instrument. White cards on a cool grey page beside a near-black menu, by day and by night, so what holds the
    // work is the lightest thing on the screen. One signal lamp, teal unless a palette says another, and nothing else
    // lit: it is a link, the current entry's marker, the current step, the focus ring and the first series, on the
    // page at the depth that reads as text and on the dark menu at its bright night depth. A status is a dot and its
    // word, a lane its name, a series a line. It had tinted pills, solid lane tags, a stripe on every card and a
    // gradient under every chart as well, and with five things lit none of them was a signal. Tight and compact, for
    // people who are in it all day: operations, finance, support. The machine's monospace is for engraved labels
    // alone (a column's head, a figure's name); titles, sections and figures are the sans, its digits a column wide.
    // Its greys are its own under every palette, and its one primary is the ink.
    id: 'graphite',
    label: 'Graphite',
    defaultPalette: 'teal',
    colors: {
      light: {
        ground: '#f1f3f5',
        surface: '#ffffff',
        raised: '#eceef1',
        ink: '#0f1216',
        inkMuted: '#474e58',
        inkSubtle: '#5c646f',
        line: '#e1e4e8',
        lineStrong: '#9aa1ab',
        lineControl: '#78808c',
        primary: '#0f1216',
        onPrimary: '#ffffff',
        status: { good: '#16714a', warning: '#8a5700', critical: '#bb2a2a', info: '#2459b8' },
        nav: { ground: '#0f1216', ink: '#e6e9ee', muted: '#a3abb7', line: '#232830', current: '#1c222b', onCurrent: '#ffffff' },
        /* Hairlines throughout, as Lumen: the cards carry the structure, not a rule in the ink. */
        rules: { section: '#e1e4e8', head: '#e1e4e8' },
        chart: ['#0e8fb0', '#9a6cf7', '#0e9a6c', '#d97706', '#e0428a', '#2557e0', '#a3510b', '#94a3b8'],
      },
      dark: {
        ground: '#0b0d10',
        surface: '#111418',
        raised: '#191d23',
        ink: '#eef1f5',
        inkMuted: '#aab2be',
        inkSubtle: '#8c95a2',
        line: '#232830',
        lineStrong: '#4a525e',
        lineControl: '#727b88',
        primary: '#eef1f5',
        onPrimary: '#0b0d10',
        status: { good: '#5fcf98', warning: '#e2b04e', critical: '#ff8a80', info: '#8ab4ff' },
        nav: { ground: '#07090b', ink: '#e6e9ee', muted: '#a3abb7', line: '#1c2128', current: '#171c23', onCurrent: '#ffffff' },
        rules: { section: '#232830', head: '#232830' },
        chart: ['#1597b9', '#9a78ec', '#12a678', '#c88317', '#e0559b', '#3559e6', '#d26b3b', '#6b7694'],
      },
    },
    shape: { radius: { control: '6px', field: '6px', pill: '4px', panel: '8px' }, elevation: 'hairline', border: { rule: '1px' } },
    type: {
      font: { ui: SANS, data: SANS, heading: SANS, code: SYSTEM_MONO },
      roles: {
        title: { weight: 600, tracking: '-0.015em' },
        section: { size: '14px', weight: 600, tracking: '-0.005em' },
        // Tracked a little, not much: a column's head is a label too, and at 0.06em seven of them took the room a
        // phone number needs to stay on one line.
        label: { face: 'code', size: '11px', weight: 500, case: 'upper', tracking: '0.06em' },
        data: { features: ['tnum'] },
        figure: { size: '26px', weight: 600, tracking: '-0.025em', features: ['tnum'] },
      },
    },
    // The pane is the page's own grey, so a card has something to stand on (partsLook.css).
    parts: { ground: { ground: 'ground' } },
    density: 'compact',
    rhythm: 'tight',
    recipes: {
      // Everything a hairline card: a figure like the sections under it (framed in the ink it outweighed them), a
      // list with its rows tinting under the pointer. A breakdown's steps apart, one strip of figures.
      blocks: 'card',
      steps: 'strip',
      // What is chosen is a key lifted out of its track, a tab and a window alike; the menu's entry is a slot.
      current: 'lifted',
      nav: 'slot',
      // The bar is the menu's ground, near-black by day: its search and its keys are drawn on it, not as the page's.
      bar: 'dark',
      status: 'dot',
      board: 'plain',
      chart: 'line',
      rules: 'hairline',
      workflow: 'markers',
      banner: 'plain',
      lanes: 'plain',
      filters: 'solid',
      formStep: 'ruled',
    },
  },
  {
    // A gallery's wall: white, with the work hung on it. A picture stands with no box round it and its caption under it,
    // as a label beside a print (`cards: 'open'`); what is said in words sits on a mount, a panel of warm linen with no
    // edge and no shadow. Names, headings and figures are in the book serif in sentence case, with no small capitals;
    // the rest is a clean sans. Round controls, and the App's own accent on the one thing to do next. Storefront is
    // the shop beside it: boxed, square, in capitals. Made for what is chosen by eye: marketplaces, collections,
    // property, hospitality, directories.
    id: 'gallery',
    label: 'Gallery',
    defaultPalette: 'safety',
    colors: {
      light: {
        ground: '#ffffff',
        surface: '#f7f3ed',
        field: '#ffffff',
        raised: '#efe9e0',
        ink: '#1c1917',
        inkMuted: '#5c554d',
        inkSubtle: '#6b6258',
        line: '#e6dfd4',
        lineStrong: '#b8afa2',
        lineControl: '#8c8377',
        status: { good: '#246642', warning: '#8a5800', critical: '#b82925', info: '#2b5ea8' },
        nav: { ground: '#f7f3ed', ink: '#1c1917', muted: '#5c554d', line: '#e6dfd4', current: '#ebe3d7', onCurrent: '#1c1917' },
        rules: { section: '#e6dfd4', head: '#e6dfd4' },
        chart: ['#a84423', '#2b5ea8', '#246642', '#9c6e18', '#7b4a8c', '#2a7f86', '#b85020', '#857d73'],
      },
      dark: {
        ground: '#13110f',
        surface: '#1c1916',
        field: '#1c1916',
        raised: '#26221e',
        ink: '#f3eee7',
        inkMuted: '#b7aea2',
        inkSubtle: '#998f83',
        line: '#302b25',
        lineStrong: '#5b5349',
        lineControl: '#82786c',
        status: { good: '#6ec493', warning: '#e5b558', critical: '#f28b82', info: '#88b6f2' },
        nav: { ground: '#1c1916', ink: '#f3eee7', muted: '#b7aea2', line: '#302b25', current: '#26221e', onCurrent: '#f3eee7' },
        rules: { section: '#302b25', head: '#302b25' },
        chart: ['#e08363', '#88b6f2', '#6ec493', '#ddb860', '#c79ad6', '#6fc7cf', '#db9558', '#90887e'],
      },
    },
    shape: {
      radius: { control: 'round', field: '10px', pill: 'round', panel: '16px' },
      elevation: 'flat',
      border: { rule: '1px', panel: '0px' },
    },
    type: {
      font: { ui: SANS, data: SANS, heading: BOOK_SERIF },
      roles: {
        title: { face: 'heading', size: '34px', weight: 500, tracking: '-0.02em' },
        heading: { face: 'heading', size: '26px', weight: 500, tracking: '-0.015em' },
        section: { face: 'heading', size: '19px', weight: 500, tracking: '-0.01em' },
        label: { face: 'ui', size: '13px', weight: 500, case: 'none', tracking: '0em' },
        figure: { face: 'heading', size: '34px', weight: 500, tracking: '-0.015em', features: ['lnum'] },
      },
    },
    density: 'compact',
    rhythm: 'airy',
    parts: {
      // The wall is the page's ground, a mount the surface: lanes are mounts, and a card on one is a white label.
      ground: { ground: 'ground' },
      bar: { ground: 'ground' },
      'table.head': { ground: 'ground' },
      'board.lane': { ground: 'surface', edge: 'surface' },
      'board.card': { ground: 'ground' },
      'button.secondary': { ground: 'ground' },
      kicker: { case: 'none' },
    },
    recipes: {
      blocks: 'panel',
      stat: 'plain',
      table: 'hairline',
      steps: 'strip',
      cards: 'open',
      current: 'pill',
      nav: 'quiet',
      tabs: 'rule',
      status: 'pill',
      chart: 'line',
      banner: 'plain',
      lanes: 'plain',
      rules: 'hairline',
      filters: 'quiet',
      required: 'optional-word',
      formStep: 'ruled',
    },
  },
  {
    // A warm front of house. The page is peach (#fdf2e9) and what stands on it is a white tile with generous corners
    // (12px controls, 20px panels) and a soft lift: the menu, off the window's edge, a dashboard's figures and a
    // record's, a list. White on a warm ground is the whole of its depth, so the tiles take the surface and the hue's
    // wash is left off (`pane: 'edge'`). Deep navy ink (#1b2444) and raspberry (#c2255c) for what to do next; by night
    // plum-black with soft rose (#ff8fb3). Gabarito, round and sure of itself, sets names, titles, sections and
    // figures; Onest carries the rest.
    id: 'parlor',
    label: 'Parlor',
    over: 'lumen',
    defaultPalette: 'rose',
    colors: {
      light: {
        ground: '#fdf2e9',
        surface: '#ffffff',
        raised: '#fbeadd',
        ink: '#1b2444',
        inkMuted: '#4d5676',
        inkSubtle: '#5a6381',
        line: '#f0dfd0',
        lineStrong: '#9e948a',
        lineControl: '#857d77',
        status: { good: '#177245', warning: '#8f5a00', critical: '#c0312b', info: '#2a55b8' },
        nav: { ground: '#ffffff', ink: '#1b2444', muted: '#565b78', line: '#f0dfd0' },
        rules: { section: '#f0dfd0', head: '#f0dfd0' },
        chart: ['#c2255c', '#2a55b8', '#177245', '#b06a00', '#7b3fa0', '#0e7c94', '#c04b2b', '#5a6381'],
      },
      dark: {
        ground: '#120e1a',
        surface: '#1c1728',
        raised: '#262035',
        ink: '#f3eef7',
        inkMuted: '#beb6cc',
        inkSubtle: '#a79fb8',
        line: '#352d45',
        lineStrong: '#5e5375',
        lineControl: '#8b82a0',
        status: { good: '#62d39a', warning: '#f3bb55', critical: '#ff8d84', info: '#9db8ff' },
        nav: { ground: '#1c1728', ink: '#f3eef7', muted: '#a79fb8', line: '#2a2338' },
        rules: { section: '#352d45', head: '#352d45' },
        chart: ['#ff8fb3', '#8fb4ff', '#62d39a', '#f3bb55', '#c89eff', '#5ecce0', '#ff9478', '#9ea6c2'],
      },
    },
    shape: { radius: { control: '12px', field: '12px', panel: '20px' }, elevation: 'soft' },
    rhythm: 'house',
    type: {
      base: '14px',
      font: { ui: ONEST, data: ONEST, heading: GABARITO, code: SYSTEM_MONO },
      roles: {
        title: { size: '36px', weight: 700, tracking: '-0.02em' },
        heading: { size: '26px', weight: 700, tracking: '-0.015em' },
        section: { face: 'heading', size: '19px', weight: 600 },
        figure: { face: 'heading', size: '40px', weight: 700 },
        label: { size: '12.5px', weight: 500 },
        data: { features: ['tnum'], reach: 'figures' },
        nav: { weight: 500 },
      },
    },
    parts: {
      ground: { ground: 'ground' },
      'nav.group': { ink: 'nav.muted', case: 'none', weight: 600 },
    },
    recipes: {
      nav: 'float',
      bar: 'plain',
      tabs: 'pill',
      windows: 'lifted',
      stat: 'bento',
      section: 'panel',
      fields: 'card',
      table: 'rows',
      status: 'pill',
      board: 'soft',
      chart: 'wash',
      buttons: 'accent',
      rules: 'hairline',
      workflow: 'pills',
      banner: 'tint',
      steps: 'tinted',
      lanes: 'tint',
      header: 'plain',
      pane: 'edge',
      required: 'optional-word',
      links: 'plain',
      avatar: 'round',
      formStep: 'ruled',
      actionBar: 'raised',
      filters: 'quiet',
    },
  },
  {
    // Swiss dot-matrix data journal and telemetry workspace: edge-to-edge blueprint pane (`pane: 'edge'`) dotted with
    // crisp drafting dots (`surface.ground: dots`), hairline 1px white panels with razor 0px controls / 2px panels, deep carbon
    // ink (#12151c) and inverted-ink primary actions (deep obsidian #0b0d11 with chalk ink #f4f6f9 in dark mode).
    // Calm regular-weight (400) oversized Geist Mono sets titles, headings and KPI figures, each figure on a panel
    // under a rule in the hue, beside tracked uppercase
    // micro-labels and recessed-slot nav; Inter carries body copy and tables. Quiet neutral frame paired with an
    // unclaimed electric Violet default accent and high-chroma telemetry charts.
    id: 'signal',
    label: 'Signal',
    defaultPalette: 'violet',
    colors: {
      light: {
        ground: '#f6f7f9',
        surface: '#ffffff',
        field: '#ffffff',
        raised: '#eceff3',
        ink: '#12151c',
        inkMuted: '#4c5362',
        inkSubtle: '#5c6475',
        line: '#dfe3ea',
        lineStrong: '#8b93a4',
        lineControl: '#6c7485',
        primary: '#12151c',
        onPrimary: '#ffffff',
        status: { good: '#137a46', warning: '#8f5900', critical: '#c42b38', info: '#0b6d8a' },
        nav: {
          ground: '#f6f7f9',
          ink: '#12151c',
          muted: '#4c5362',
          line: '#dfe3ea',
          current: '#ffffff',
          onCurrent: '#12151c',
        },
        rules: { section: '#12151c', head: '#12151c' },
        chart: ['#6534d8', '#d946a8', '#0d9468', '#e06b0a', '#3457e6', '#0891b2', '#d9384a', '#5c6475'],
      },
      dark: {
        ground: '#0b0d11',
        surface: '#131720',
        field: '#131720',
        raised: '#1c222e',
        ink: '#f4f6f9',
        inkMuted: '#aeb5c4',
        inkSubtle: '#9098aa',
        line: '#262d3c',
        lineStrong: '#566075',
        lineControl: '#717c94',
        primary: '#f4f6f9',
        onPrimary: '#0b0d11',
        status: { good: '#5ce09b', warning: '#f4bc54', critical: '#ff8a8a', info: '#5ad0e6' },
        nav: {
          ground: '#0b0d11',
          ink: '#f4f6f9',
          muted: '#aeb5c4',
          line: '#262d3c',
          current: '#171c26',
          onCurrent: '#f4f6f9',
        },
        rules: { section: '#566075', head: '#566075' },
        chart: ['#ad91ff', '#f472d0', '#4ade9c', '#fb923c', '#7396ff', '#38d3eb', '#ff7b89', '#9098aa'],
      },
    },
    surface: { ground: { kind: 'dots', strength: 2 } },
    parts: { ground: { ground: 'ground' } },
    shape: { radius: { control: '0px', field: '0px', pill: '2px', panel: '2px' }, elevation: 'hairline', border: { rule: '1px' } },
    density: 'compact',
    rhythm: 'house',
    type: {
      font: { ui: INTER, data: INTER, heading: GEIST_HEADING, code: GEIST_CODE },
      roles: {
        title: { face: 'heading', size: '34px', weight: 400, tracking: '-0.03em' },
        heading: { face: 'heading', size: '26px', weight: 400, tracking: '-0.025em' },
        section: { face: 'heading', size: '15px', weight: 500, tracking: '-0.01em' },
        body: { features: ['cv02', 'cv03', 'cv04', 'cv11'] },
        label: { face: 'code', size: '11.5px', weight: 500, case: 'upper', tracking: '0.06em' },
        figure: { face: 'heading', size: '40px', weight: 400, tracking: '-0.03em', features: ['tnum', 'zero'] },
        data: { features: ['tnum'] },
        nav: { face: 'code', weight: 400 },
      },
    },
    recipes: {
      nav: 'slot',
      bar: 'ruled',
      tabs: 'rule',
      windows: 'segmented',
      stat: 'topline',
      section: 'card',
      fields: 'card',
      table: 'card',
      status: 'dot',
      board: 'ruled',
      chart: 'line',
      buttons: 'accent',
      links: 'plain',
      rules: 'hairline',
      avatar: 'plain',
      workflow: 'segments',
      banner: 'plain',
      steps: 'strip',
      lanes: 'tag',
      header: 'plain',
      pane: 'edge',
      filters: 'solid',
    },
  },
  {
    // Blue-and-white china. The page is a white plate with one ink on it: names, words, rules and figures are drawn in
    // the same cobalt, deep for what is read and pale for a hairline, as a painter works one pigment from strong to
    // washed. Round the plate is the glaze, the menu in deep cobalt by day and by night, its current entry a white
    // tile. Nothing on the page is grey and nothing floats. Manrope, open and round, sets all of it. By night the
    // plate goes to the darkest of the same blue and the ink to its palest. A palette moves the accent (the button,
    // links, the ring, the first series); the glaze and the ink stay the china's own.
    id: 'porcelain',
    label: 'Porcelain',
    defaultPalette: 'cobalt',
    colors: {
      light: {
        ground: '#ffffff',
        surface: '#ffffff',
        field: '#ffffff',
        raised: '#eff4fe',
        ink: '#15234d',
        inkMuted: '#46557f',
        inkSubtle: '#56658f',
        line: '#d9e3f6',
        lineStrong: '#8fa1cf',
        lineControl: '#7487b8',
        status: { good: '#137a46', warning: '#935000', critical: '#c42b38', info: '#0b6d8a' },
        nav: {
          ground: '#172b66',
          ink: '#ffffff',
          muted: '#c6d3f5',
          line: '#2f468c',
          current: '#ffffff',
          onCurrent: '#172b66',
        },
        rules: { section: '#d9e3f6', head: '#8fa1cf' },
        chart: ['#3b4cca', '#d946a8', '#0d9468', '#e06b0a', '#6534d8', '#0891b2', '#d9384a', '#56658f'],
      },
      dark: {
        ground: '#0b1228',
        surface: '#111a36',
        field: '#111a36',
        raised: '#1a2649',
        ink: '#e8eefc',
        inkMuted: '#aebbe0',
        inkSubtle: '#93a1cb',
        line: '#24325e',
        lineStrong: '#5668a3',
        lineControl: '#7586bd',
        status: { good: '#4ade80', warning: '#fbbf24', critical: '#f87171', info: '#38bdf8' },
        nav: {
          ground: '#0d1738',
          ink: '#ffffff',
          muted: '#b9c8f2',
          line: '#22316a',
          current: '#253c86',
          onCurrent: '#ffffff',
        },
        rules: { section: '#24325e', head: '#5668a3' },
        chart: ['#818cf8', '#f472d0', '#4ade9c', '#fb923c', '#ad91ff', '#38d3eb', '#ff7b89', '#93a1cb'],
      },
    },
    shape: { radius: { control: '8px', field: '8px', pill: 'round', panel: '14px' }, elevation: 'hairline', border: { rule: '1px' } },
    density: 'compact',
    rhythm: 'house',
    type: {
      font: { ui: MANROPE, data: MANROPE, heading: MANROPE },
      roles: {
        title: { size: '32px', weight: 700, tracking: '-0.03em', leading: 1.12 },
        heading: { size: '26px', weight: 700, tracking: '-0.03em' },
        section: { size: '16px', weight: 700, tracking: '-0.015em' },
        label: { size: '12px', weight: 600, case: 'none', tracking: '0em' },
        figure: { size: '36px', weight: 700, tracking: '-0.03em', features: ['tnum'] },
        data: { features: ['tnum'] },
        nav: { weight: 500 },
      },
    },
    parts: { ground: { ground: 'ground' }, 'nav.group': { ink: 'nav.muted', weight: 600 } },
    recipes: {
      nav: 'pill',
      bar: 'plain',
      tabs: 'underline',
      windows: 'tint',
      stat: 'divided',
      section: 'open',
      fields: 'card',
      table: 'hairline',
      status: 'quiet',
      board: 'plain',
      chart: 'line',
      buttons: 'accent',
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
  },
  {
    // Architectural editorial commerce: pure white cards and warm alabaster/sand surface alternation (#faf9f7 / #ffffff /
    // #f2f0ec), crisp 2px architectural corners, flat hairline borders instead of heavy shadows, Newsreader editorial
    // serif headings and large figures over optical Inter body/UI with tracked uppercase labels, monochrome obsidian
    // primary actions (#111110 light / #f5f3ef dark), and muted botanical Fern default palette.
    id: 'storefront',
    label: 'Storefront',
    defaultPalette: 'fern',
    colors: {
      light: {
        ground: '#faf9f7',
        surface: '#ffffff',
        field: '#ffffff',
        raised: '#f2f0ec',
        ink: '#111110',
        inkMuted: '#4e4b45',
        inkSubtle: '#615d56',
        line: '#e6e3dd',
        lineStrong: '#a6a096',
        lineControl: '#7d776e',
        primary: '#111110',
        onPrimary: '#ffffff',
        status: { good: '#166b3c', warning: '#8a5200', critical: '#b82525', info: '#24549e' },
        nav: {
          ground: '#ffffff',
          ink: '#111110',
          muted: '#4e4b45',
          line: '#e6e3dd',
          current: '#f2f0ec',
          onCurrent: '#111110',
        },
        rules: { section: '#e6e3dd', head: '#e6e3dd' },
        chart: ['#445941', '#24549e', '#d97706', '#7b4a8c', '#0e7f8c', '#c42b38', '#9c6e18', '#615d56'],
      },
      dark: {
        ground: '#0e0e0d',
        surface: '#161614',
        field: '#161614',
        raised: '#201f1d',
        ink: '#f5f3ef',
        inkMuted: '#bab5ac',
        inkSubtle: '#9c968c',
        line: '#2a2825',
        lineStrong: '#5b564f',
        lineControl: '#7d776e',
        primary: '#f5f3ef',
        onPrimary: '#0e0e0d',
        status: { good: '#5cd18e', warning: '#f0b84a', critical: '#f5847e', info: '#86b4f5' },
        nav: {
          ground: '#141412',
          ink: '#f5f3ef',
          muted: '#bab5ac',
          line: '#2a2825',
          current: '#201f1d',
          onCurrent: '#f5f3ef',
        },
        rules: { section: '#2a2825', head: '#2a2825' },
        chart: ['#8fad8b', '#86b4f5', '#f0b84a', '#c79ad6', '#5ecce0', '#f5847e', '#e58a58', '#9c968c'],
      },
    },
    shape: {
      radius: { control: '2px', field: '2px', pill: '2px', panel: '4px' },
      elevation: 'flat',
      border: { rule: '1px' },
    },
    density: 'compact',
    rhythm: 'airy',
    type: {
      font: { ui: INTER, data: INTER, heading: BOOK_SERIF },
      roles: {
        title: { face: 'heading', size: '34px', weight: 400, tracking: '-0.02em' },
        heading: { face: 'heading', size: '26px', weight: 400, tracking: '-0.015em' },
        section: { face: 'ui', size: '12px', weight: 600, case: 'upper', tracking: '0.09em' },
        body: { features: ['cv02', 'cv03', 'cv04', 'cv11'] },
        label: { face: 'ui', size: '11px', weight: 500, case: 'upper', tracking: '0.07em' },
        data: { features: ['tnum'] },
        figure: { face: 'heading', size: '34px', weight: 400, tracking: '-0.015em', features: ['lnum'] },
        nav: { weight: 500 },
      },
    },
    recipes: {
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
  },
];

/** Each look whole: a variant over the flagship it names, which is written before it. */
const HOUSE: readonly HouseLook[] = WRITTEN.map((look) =>
  'over' in look ? variantOf(WRITTEN.find((flagship) => flagship.id === look.over) as HouseLook, look) : look,
);

export const LOOKS: readonly ThemeSpec[] = HOUSE.map(withPalettes);
