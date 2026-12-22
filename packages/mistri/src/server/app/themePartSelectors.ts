/**
 * Which elements each published part names (themeParts.ts): the platform's half of the parts contract. A theme says
 * `stat` and `[data-part="stat"]`; the platform says where a stat is drawn. Kept as one map instead of a `data-part`
 * attribute on each component, so the hooks cost the page nothing and a part follows its markup when a component is
 * rewritten — test/theme-parts.test.ts holds partsLook.css to what it generates, and e2e/theme-expression.spec.ts holds that every
 * part still matches an element on a page that draws it, so a hook cannot vanish silently.
 *
 * Each selector is under `.app-mode`: parts dress an App, never the database browser's chrome.
 */
import type { ThemePart } from '@mistriwork/engine/schema/theme.js';
import { FIRST_PARTS } from '@mistriwork/engine/shared/themeRecipes.js';

const app = (...selectors: string[]) => selectors.map((selector) => `.app-mode ${selector}`).join(', ');

export const PART_SELECTORS: Record<ThemePart, string> = {
  ground: '.app-mode .content',
  bar: app('.topbar'),
  'bar.search': app('.tn-search'),
  nav: app('.sidebar', '.tn-wide', '.nx-sidebar'),
  /* A room in the menu is a button where it opens a view and a link where it leaves the App: both are the item. */
  'nav.item': app(
    '#table-list li:not(.nav-group) > :not([aria-current="true"])',
    '.tn-item:not([aria-current="true"])',
    '.nx-sidebar-item:not([data-active])',
  ),
  'nav.current': app('#table-list [aria-current="true"]', '.tn-item[aria-current="true"]', '.nx-sidebar-item[data-active]'),
  'nav.group': app('.sidebar .nav-group', '.tn-group'),
  logo: app('.brand-mark'),
  'page.title': app('.root-current', '.applist-title', '.nx-page-header-title'),
  tabs: app('.page-tabstrip'),
  'tab.current': app('.page-tab[aria-selected="true"]', '.nx-page-header-tab[data-active]'),
  section: app('.page-section'),
  'section.title': app('.page-section-title'),
  stat: app('.home-card'),
  'stat.figure': app('.home-card-value', '.page-headline-figure'),
  fields: app('.page-fields'),
  'field.label': app('.page-field > dt', '.applist-field-label', "[data-slot='field-label']"),
  table: app('.table-wrap'),
  'table.head': app('.table-wrap thead th'),
  'table.row': app('.table-wrap tbody tr'),
  /* The row's primary cell: a declarative list's first data cell (with or without a leading `.row-host` checkbox/expander
     cell), and an SDK Table's primary line. Written as three flat selectors because partsSheet() splits on `, `. */
  'table.primary': app(
    '.table-wrap tbody td:first-child:not(.row-host):not(.kit-cell)',
    '.table-wrap tbody td.row-host + td:not(.kit-cell)',
    '.table-wrap .kit-cell-primary-strong',
  ),
  status: app('.tone'),
  tag: app('.record-tag'),
  'button.primary': app("[data-slot='button'][data-variant='solid']"),
  'button.secondary': app("[data-slot='button']:not([data-variant])"),
  'button.quiet': app("[data-slot='button'][data-variant='quiet']"),
  link: app('.reflink', '.ref-jump', '.value-link'),
  'board.lane': app('.board-lane', '.nx-kanban-lane'),
  'board.card': app('.board-card', '.triage-card', '.nx-kanban-card'),
  'workflow.step': app('.workflow-steps > li'),
  banner: app('.dashboard-note'),
  'steps.step': app('.dash-step'),
  avatar: app('.page-record-avatar', '.account-avatar'),
  identityMark: app('.sidebar-identity-mark'),
  menu: app('.tn-pop', '.th-menu', '.page-actions-menu'),
  dialog: app("[data-slot='dialog-content'][data-kind='modal']"),
  chart: app('.chart-host'),
  // The small line over a heading: a form page's, the App's name, in sentence case unless a theme sets it otherwise, and
  // a custom page's `Eyebrow`, set as the theme sets its labels unless this part says otherwise.
  kicker: app('.form-page .eyebrow', '.nx-eyebrow'),
};

/** The selectors a part is drawn with. */
export const partSelector = (part: string): string => PART_SELECTORS[part as ThemePart];

/** Where a part's type — its face, weight and case — reaches past its box: the logo's to the App's name beside the mark,
    so a theme may set the name as it sets the mark (in capitals, as Workshop's slot menu draws it). Its ground, ink, edge,
    corner and lift stay the mark's: the name stands on the bar, and `check` measures it there. */
const TYPE_REACH: Partial<Record<ThemePart, string>> = { logo: app('.brand-mark', '.brand-name') };
const TYPE_WORDS: ReadonlySet<string> = new Set(['face', 'weight', 'case']);
/** Pending/busy buttons hide label text behind their spinner; part ink must not override that transparent color. */
const INK_REACH: Partial<Record<ThemePart, string>> = {
  'button.primary': app("[data-slot='button'][data-variant='solid']:not([data-pending]):not([data-busy])"),
  'button.secondary': app("[data-slot='button']:not([data-variant]):not([data-pending]):not([data-busy])"),
};

/** What each property a part style says is drawn as: the CSS properties, each reading its `--part-*` token. */
const DRAWN: Record<string, readonly (readonly [string, string])[]> = {
  ground: [['background', 'ground']],
  ink: [['color', 'ink']],
  edge: [['border-color', 'edge']],
  radius: [['border-radius', 'radius']],
  lift: [['box-shadow', 'lift']],
  face: [['font-family', 'face']],
  weight: [['font-weight', 'weight']],
  case: [
    ['text-transform', 'transform'],
    ['font-variant-caps', 'caps'],
    ['letter-spacing', 'tracking'],
  ],
};
/** The page's and the menu's grounds are a color under the theme's pattern (surface), never in place of it. */
const UNDER_PATTERN: ReadonlySet<string> = new Set(['ground', 'nav', 'bar']);
/** The parts a pointer lights: a hover is the part's ground a step toward its ink, so it still shows. */
const HOVERED: ReadonlySet<string> = new Set(['nav.item', 'button.primary', 'button.secondary', 'button.quiet', 'board.card', 'table.row']);

/**
 * partsLook.css, generated: one rule per part and property, on only while a worn theme's `data-parts` says that
 * word, in the `theme` layer. test/theme-parts.test.ts holds the committed file to this
 * (`node --import tsx scripts/theme-parts-css.mjs` writes it). `first` is partsFirst.css: the few parts in the first
 * stylesheet, which the other leaves out.
 */
export function partsSheet(first = false): string {
  const rules: string[] = [];
  for (const [part, selectors] of Object.entries(PART_SELECTORS)) {
    if (FIRST_PARTS.has(part as ThemePart) !== first) continue;
    const slug = part.replace(/\./g, '-');
    const on = (word: string, list = selectors) =>
      list
        .split(', ')
        .map((selector) => `:root[data-parts~="${part}:${word}"] ${selector}`)
        .join(',\n    ');
    for (const [word, drawn] of Object.entries(DRAWN)) {
      const declarations = drawn.map(([property, token]) => {
        const name = property === 'background' && UNDER_PATTERN.has(part) ? 'background-color' : property;
        return `${name}: var(--part-${slug}-${token});`;
      });
      const reach = TYPE_WORDS.has(word) ? TYPE_REACH[part as ThemePart] : word === 'ink' ? INK_REACH[part as ThemePart] : undefined;
      rules.push(`  ${on(word, reach ?? selectors)} {\n    ${declarations.join('\n    ')}\n  }`);
    }
    if (HOVERED.has(part)) {
      const hovered = selectors
        .split(', ')
        .map((selector) => `:root[data-parts~="${part}:ground"] ${selector}:hover`)
        .join(',\n      ');
      rules.push(
        `  @media (hover: hover) {\n    ${hovered} {\n      background: color-mix(in srgb, var(--part-${slug}-ground) 90%, var(--part-${slug}-ink, currentcolor));\n    }\n  }`,
      );
    }
  }
  return `/* Generated from packages/mistri/src/server/app/themePartSelectors.ts by scripts/theme-parts-css.mjs: do not edit. A theme's part
   styles (parts in a theme, docs/theming.md), each rule on only while the worn theme's data-parts names it${
     first
       ? `. These are
   in the first stylesheet, as nearly every built-in look says them (themeRecipes.ts FIRST_PARTS). */`
       : `, so
   a theme without parts fetches nothing and draws as its look does. */`
   }
@layer theme {
${rules.join('\n')}
}
`;
}
