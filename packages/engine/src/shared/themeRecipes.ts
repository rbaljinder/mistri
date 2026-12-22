/**
 * The recipe menu: every part a theme may dress, the treatments it may pick,
 * and the `data-look-*` attributes a worn theme sets on the root. The browser
 * needs this at first paint and nothing else of the theme machinery, so it is
 * a module of its own: a module a first-paint file imports is in the first
 * paint whole.
 */
import type {
  ThemeDefinition,
  ThemeDensity,
  ThemeElevation,
  ThemeLift,
  ThemeMotion,
  ThemeRhythm,
  ThemePart,
  ThemePartStyle,
  ThemeRecipes,
  ThemeTypeDefinition,
  ThemeTypeRole,
  ThemeTypeRoleDefinition,
} from '../../schema/theme.js';
/**
 * Every part a theme may dress and the treatments it may pick, and the sheet
 * its rules live in: `null` is the first stylesheet (themeFamilies.css,
 * kit.css), a name is a sheet of its own, fetched when a worn theme picks the
 * value (visualTheme.ts): a built-in look's, or `brand`, the few treatments
 * no built-in wears that an App's own theme may (a bar in its colour, a
 * printed page's rules and small capitals; docs/theming.md). The first value
 * is the default and has no rules of its own. test/theme-recipes.test.ts
 * holds the sheets to this: every `data-look-*` value they answer is here, in
 * its sheet.
 */
export const RECIPE_MENU = {
  nav: { tint: null, inverted: null, wash: 'brand', underline: 'brand', pill: 'lumen', quiet: 'sage', slot: 'workshop', float: 'tiles' },
  bar: { plain: null, ruled: null, dark: 'brand', airy: 'lumen', soft: 'sage' },
  tabs: { pill: null, inverted: null, underline: 'lumen', rule: 'brand', tint: 'sage', lifted: 'tiles' },
  windows: { segmented: null, lifted: 'lumen', tint: 'sage' },
  stat: { plain: 'brand', framed: null, topline: 'brand', ruled: 'brand', icon: 'lumen', panel: 'sage', divided: 'lumen', bento: 'tiles' },
  section: { open: null, card: 'lumen', panel: 'sage' },
  fields: { open: null, panel: 'sage', card: 'lumen', rail: 'lumen' },
  table: { open: null, tinted: 'brand', hairline: 'sage', card: 'lumen', quiet: 'lumen', banded: 'brand', rows: 'tiles' },
  status: { dot: null, pill: 'sage', 'pill-dot': 'lumen', quiet: 'lumen' },
  /* A card led by a picture (CardsList, MediaCard): in its frame, or the picture alone with its caption under it. */
  cards: { framed: null, open: 'brand' },
  board: { ruled: null, soft: 'sage', strip: 'lumen', plain: 'lumen' },
  chart: { plain: null, wash: 'sage', gradient: 'lumen', line: 'lumen' },
  buttons: { accent: null, raised: 'lumen', keyed: 'workshop' },
  links: { plain: null, underline: null, name: null },
  rules: { ink: null, hairline: null, double: 'ledger' },
  avatar: { plain: null, large: 'sage', round: 'lumen' },
  /* `none` draws no strip: a record whose head already says its state on a chip need not say it twice, however many
     states its workflow has. It is the component's to leave out (WorkflowStatus.tsx), so it needs no sheet. */
  workflow: { markers: null, pills: 'lumen', segments: 'tiles', none: null },
  banner: { tint: null, gradient: 'lumen', plain: 'lumen' },
  steps: { flat: null, tinted: 'lumen', strip: 'lumen' },
  lanes: { tint: null, tag: 'brand', plain: 'brand' },
  header: { plain: null, band: null, hero: null },
  /* A side-placed App's room: a pane inset on the menu's ground, or running to the window's right and bottom edges.
     Both are roomOverlays.css's, beside the pane they dress. */
  pane: { inset: null, edge: null },
  /* A list's filter not yet asked for: its own part, so a theme may keep its keyed or raised buttons and still pick the
     adders' edge (Workshop keys them solid; Lumen's are quiet, as its raised buttons were). */
  /* `solid` first: it is the default, drawn by the filter bar's own sheet. A dashed edge read as a place left empty. */
  filters: { solid: null, dashed: null, quiet: 'lumen' },
  /* The three below are a form's: their rules are in @mistriwork/ui's controls.css, which arrives with the first
     control a page draws, so no first stylesheet carries them and the menu names no sheet of a look. */
  required: { star: null, 'optional-word': null },
  formStep: { plain: null, ruled: null },
  actionBar: { plain: null, raised: null },
  /* A picked choice (one of a yes-or-no pair, a row of words, a card): `tint` is the controls' own (forms.css); `filled`
     no look wears, so it is the brand sheet's and fetched only by a theme that picks it, and no first stylesheet
     carries it. */
  choice: { tint: null, filled: 'brand' },
} as const satisfies Record<keyof ThemeRecipes, Record<string, string | null>>;

/** Recipe parts renamed before 1.0, refused with the new name: "head" is a table's column heads (`rules.head`). */
export const RECIPES_RENAMED: Readonly<Record<string, string>> = { head: 'header' };

/** Recipe values renamed before 1.0, refused with the new one. One word for one drawing across the parts: what sits on
    a tint of the accent is `tint` wherever it is (the menu's entry always was), and a key lifted out of a track is
    `lifted` on a record's tabs as on a dashboard's windows. */
export const RECIPE_VALUES_RENAMED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  tabs: { chosen: 'tint', segment: 'lifted' },
  windows: { chosen: 'tint' },
};

/** Recipe parts taken off the menu before 1.0, refused with why. No rule has read `checkbox` since the controls moved
    to UI SDK, which draws the box itself: the part chose between two words and nothing else. */
export const RECIPES_REMOVED: Readonly<Record<string, string>> = {
  checkbox: 'it chose nothing: @mistriwork/ui draws a checkbox itself, filled in the accent when ticked. Delete the line',
};

/** Shape rides the same attributes (`data-look-elevation`); type rides its own (`data-type-<role>`, themeType.ts). */
export const ELEVATIONS = { hairline: null, flat: null, soft: 'sage', raised: 'lumen' } as const satisfies Record<
  ThemeElevation,
  string | null
>;
export const DENSITIES: readonly ThemeDensity[] = ['compact', 'comfortable', 'spacious'];
/** The lifts (`data-look-card`, `data-look-float`): `look` is the elevation's own drawing, then each step, drawn in
    the theme's shadow colour (themeFamilies.css). */
export const LIFTS = { look: null, none: null, hairline: null, low: null, mid: null, high: null } as const satisfies Record<
  'look' | ThemeLift,
  string | null
>;
/** The paces (`data-look-motion`): each is the house's five durations, quickened or silenced, in themeFamilies.css. */
export const MOTIONS = { house: null, brisk: null, still: null } as const satisfies Record<ThemeMotion, string | null>;
/** The rhythms (`data-look-rhythm`): the space scale's layout steps, closer or wider, in themeFamilies.css. */
export const RHYTHMS = { house: null, tight: null, airy: null } as const satisfies Record<ThemeRhythm, string | null>;
/** A part's root attribute: `data-look-nav`, and for a part of two words `data-look-form-step`, since an attribute
    name is read in lower case and `formStep` would not be found by `[data-look-formStep]` in every context. */
export const lookAttribute = (part: string) => `data-look-${part.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
export const RECIPE_PARTS = Object.keys(RECIPE_MENU) as (keyof ThemeRecipes)[];

export type ResolvedRecipes = { [K in keyof ThemeRecipes]-?: NonNullable<ThemeRecipes[K]> };

/** Every part at its first value: the plain structure a theme that extends nothing starts from. */
export const DEFAULT_RECIPES = Object.fromEntries(RECIPE_PARTS.map((part) => [part, Object.keys(RECIPE_MENU[part])[0]])) as ResolvedRecipes;

/** The sheet that declares each face the kit ships for an interface, by the family a stack begins with: a sheet of its
    own (interFace.css, barlowFace.css), apart from the look it was made for, so a theme set in the face fetches its
    declaration and not the whole of that look's rules. */
const KIT_FACE_SHEETS: Readonly<Record<string, string>> = {
  Inter: 'inter',
  Barlow: 'barlow',
  'Barlow Semi Condensed': 'barlow',
  Manrope: 'manrope',
  Gabarito: 'gabarito',
  Onest: 'onest',
  'Geist Mono': 'geistmono',
  Newsreader: 'newsreader',
};

/** The attributes a worn theme sets on the root, and the look sheets they need. */
export function recipeAttributes(theme: ThemeDefinition): { attributes: Record<string, string>; sheets: string[] } {
  const recipes = { ...DEFAULT_RECIPES, ...theme.recipes };
  const attributes: Record<string, string> = {};
  const sheets = new Set<string>();
  for (const part of RECIPE_PARTS) {
    const value = recipes[part];
    attributes[lookAttribute(part)] = value;
    const sheet = (RECIPE_MENU[part] as Record<string, string | null>)[value];
    if (sheet) sheets.add(sheet);
  }
  const elevation = theme.elevation ?? 'hairline';
  attributes['data-look-elevation'] = elevation;
  attributes['data-look-motion'] = theme.motion ?? 'house';
  attributes['data-look-rhythm'] = theme.rhythm ?? 'house';
  /* A shadow colour of the theme's own under the platform's hairline draws the platform's popups in it: its low step,
     the house geometry mixed from the theme's shadow rather than the house's black. */
  const ownShadow = Boolean(theme.light.shadow || theme.dark.shadow) && elevation === 'hairline';
  attributes['data-look-card'] = theme.lifts?.card ?? 'look';
  attributes['data-look-float'] = theme.lifts?.float ?? (ownShadow ? 'low' : 'look');
  const lifted = ELEVATIONS[elevation];
  if (lifted) sheets.add(lifted);
  /* A face the kit ships is declared by a sheet of its own (interFace.css, barlowFace.css), brought by the stacks that
     begin with it: Lumen's and Workshop's own are set in Inter and Barlow, so they bring theirs, and so does a theme
     that sets its interface in one — a tenant's pick, or an App's stack that names it — which else would draw its
     first line in the fallback and never receive the face. */
  for (const stack of [theme.fonts?.ui, theme.fonts?.heading, theme.fonts?.data, theme.fonts?.code, theme.fonts?.figures]) {
    const face =
      KIT_FACE_SHEETS[
        stack
          ?.split(',')[0]
          ?.trim()
          .replace(/^["']|["']$/g, '') ?? ''
      ];
    if (face) sheets.add(face);
  }

  Object.assign(attributes, typeAttributes(theme.type));
  const side = sideNavWords(theme.type);
  if (side.length) attributes['data-type-nav-side'] = side.join(' ');
  const bar = barGround(theme, recipes.bar);
  if (bar) attributes['data-bar-ground'] = bar;
  /* What a theme says beyond the menu (themeParts.ts): each an attribute only where it is said, and its sheet. */
  const parts = partAttribute(theme.parts);
  if (parts) {
    attributes['data-parts'] = parts;
    if (THEME_PARTS.some((part) => theme.parts?.[part] && !FIRST_PARTS.has(part))) sheets.add('parts');
  }
  for (const place of ['ground', 'nav'] as const) {
    const pattern = theme.surface?.[place];
    if (!pattern) continue;
    attributes[`data-surface-${place}`] = `${pattern.kind} ${pattern.strength ?? 1}`;
    sheets.add('surfaces');
  }
  if (theme.icons && theme.icons !== 'regular') attributes['data-icons'] = theme.icons;
  return { attributes, sheets: [...sheets] };
}

/** Whether a color is dark: nearer black than white for text drawn on it (WCAG's luminance, its even point). */
function dark(hex: string | undefined): boolean | undefined {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return undefined;
  const [r, g, b] = [1, 3, 5].map((start) => {
    const value = parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! < 0.179;
}

/**
 * The bar's ground against the reader's mode, where they disagree: `light:dark` a dark bar by day, `dark:light` a
 * light one by night. The logo is drawn on the bar, so its picture is chosen by the bar's ground (appBrand.css): a
 * light-mode App with an inverted bar wears the night picture there. Undefined where each mode's bar is its mode's.
 */
function barGround(theme: ThemeDefinition, bar: string): string | undefined {
  /* A soft bar is drawn on the page's surface (sageLook.css); every other on the navigation's ground. */
  const ground = (mode: 'light' | 'dark') => dark(bar === 'soft' ? theme[mode].surface : (theme[mode].navGround ?? theme[mode].surface));
  const words = [...(ground('light') ? ['light:dark'] : []), ...(ground('dark') === false ? ['dark:light'] : [])];
  return words.length ? words.join(' ') : undefined;
}

/** The type roles in their attribute order (themeType.ts holds what each takes; test/theme-type.test.ts holds the two
    lists to one). */
const TYPE_ROLE_ORDER: readonly ThemeTypeRole[] = ['display', 'title', 'heading', 'section', 'body', 'label', 'data', 'figure', 'nav'];
/** The features `font-variant-numeric` says, worn as a role's `numeric`; the rest are its `features`. */
const NUMERIC_FEATURES: ReadonlySet<string> = new Set(['lnum', 'onum', 'tnum', 'zero']);
export const TYPE_ATTRIBUTES = [...TYPE_ROLE_ORDER.map((name) => `data-type-${name}`), 'data-type-nav-side'];

/** Each role's `data-type-<role>` attribute: the properties it says, and its capitals. A role that says nothing has
    none, so no rule of its turns on. A title's weight is `--heading-weight`, which every heading reads, so it is no
    word here. */
export function typeAttributes(type: ThemeTypeDefinition | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of TYPE_ROLE_ORDER) {
    const words = roleWords(name, type?.roles?.[name]);
    if (words.length) out[`data-type-${name}`] = words.join(' ');
  }
  return out;
}

function roleWords(name: ThemeTypeRole, role: ThemeTypeRoleDefinition | undefined): string[] {
  const words: string[] = [];
  if (!role) return words;
  for (const property of ['face', 'size', 'leading', 'tracking', 'weight'] as const)
    if (role[property] !== undefined && !(property === 'weight' && name === 'title')) words.push(property);
  if (role.features?.some((feature) => NUMERIC_FEATURES.has(feature))) words.push('numeric');
  if (role.features?.some((feature) => !NUMERIC_FEATURES.has(feature))) words.push('features');
  if (role.case && role.case !== 'none') words.push(role.case);
  if (role.reach === 'figures') words.push('figures');
  return words;
}

/**
 * `data-type-nav-side`: the nav role down the side menu. The menu's entries are one thing wherever the menu stands, so
 * the side wears what the bar does, a look's own role included (Mono's mono capitals). It was the theme's own words
 * alone, from when the role first reached the side and a look's menu was to stay as it had been; a look then read one
 * way under a top menu and another beside a side one.
 */
function sideNavWords(type: ThemeTypeDefinition | undefined): string[] {
  const role = type?.roles?.nav;
  return role ? roleWords('nav', role) : [];
}

/**
 * The published parts a theme may dress one by one (themeParts.ts says what each may take and how it is worn). Here,
 * with the words the root wears for them, because the first paint sets `data-parts` as it sets the recipes'.
 */
export const THEME_PARTS = [
  'ground',
  'bar',
  'bar.search',
  'nav',
  'nav.item',
  'nav.current',
  'nav.group',
  'logo',
  'page.title',
  'tabs',
  'tab.current',
  'section',
  'section.title',
  'stat',
  'stat.figure',
  'fields',
  'field.label',
  'table',
  'table.head',
  'table.row',
  'table.primary',
  'status',
  'tag',
  'button.primary',
  'button.secondary',
  'button.quiet',
  'link',
  'board.lane',
  'board.card',
  'workflow.step',
  'banner',
  'steps.step',
  'avatar',
  'identityMark',
  'menu',
  'dialog',
  'chart',
  'kicker',
] as const satisfies readonly ThemePart[];

/**
 * The parts whose rules are in the first stylesheet (partsFirst.css): the two the built-in looks say on every page. A
 * look that says only these fetches no sheet of parts, which was 4.9 KB of a sign-in screen for the page's ground.
 */
export const FIRST_PARTS: ReadonlySet<ThemePart> = new Set<ThemePart>(['ground', 'nav.group']);

/** What a part style may say, in the order its words are written. */
export const PART_PROPERTIES = ['ground', 'ink', 'edge', 'radius', 'lift', 'face', 'weight', 'case'] as const;

/** The root's `data-parts`: one word per property a part says (`stat:ground button.primary:case`); undefined when none. */
export function partAttribute(parts: Partial<Record<ThemePart, ThemePartStyle>> | undefined): string | undefined {
  const words: string[] = [];
  for (const part of THEME_PARTS) {
    const style = parts?.[part];
    if (!style) continue;
    for (const property of PART_PROPERTIES) if (style[property] !== undefined) words.push(`${part}:${property}`);
  }
  return words.length ? words.join(' ') : undefined;
}
