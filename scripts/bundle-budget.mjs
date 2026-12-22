#!/usr/bin/env node
/**
 * The client's size, held to a ceiling. Run by `npm run build`, after Vite.
 *
 * What a first visit must download before anything paints is the page's
 * entry script, the surface chunk the page preloads, everything that script imports statically, and its
 * stylesheet; parts loaded on demand (components/onDemand.tsx) come later and
 * are not counted. That weight only ever grew: it reached 3.4 MB unminified
 * before anyone looked, and was still 1.4 MB minified when a review measured
 * it again. `test/built-client-browser.mjs` measured and asserted nothing.
 *
 * The targets are round numbers about 3% above what ships, so an ordinary
 * change passes and a new dependency pulled into the entry does not. A target
 * moves only in a release's budget commit, with its reason beside it (see
 * BUDGET), and comes down when a release measures more than 5% under it;
 * moving new weight behind `onDemand` is usually the better answer.
 *
 * What the page then does with those bytes — how late its largest paint is,
 * whether anything moves under the reader, how long a click takes to answer —
 * has budgets of its own beside these, in test/built-client-vitals.mjs.
 *
 * @mistriwork/mistri/react (dist/embed) has ceilings of its own, `EMBED_BUDGET` below,
 * and must hold no require() at all (`embedRequires`): it is ES modules a
 * host's bundler or browser takes in, where a CommonJS call has nothing to
 * call. One left by a bundled dependency stopped the built embed starting.
 *
 *   node scripts/bundle-budget.mjs          check the kit's dist/client and mistri's dist/embed
 *   node scripts/bundle-budget.mjs --print  say the sizes, check nothing
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** The binary's built client (config/vite.mistri.config.ts), held to its own ceilings. The database browser's
    Workbench and its ceilings live in its own repository (https://github.com/rbaljinder/tablewalk). */
export const CLIENTS = {
  mistri: join(ROOT, 'packages/mistri/dist/client'),
};
const EMBED = join(ROOT, 'packages/mistri/dist/embed/react');

/* Targets, in bytes, per first page. Brotli is what a browser is sent (the server prefers the `.br` beside each
   file) and is the figure that matters; raw is what it parses and compiles, held as a guard.

   THE RULE. A target is a deliberate number, not the last measurement plus the room a feature happened to need.
   Each is a round figure about 3% above what the build measured when it was set. A target moves only in a
   release's budget commit, with its reason written beside it (below) and a CHANGELOG line; never in a feature's
   commit. A feature that would cross its target pays the bytes back (move the weight behind components/onDemand.tsx,
   or remove something) or waits for that commit. When a release measures more than 5% under a target, the target
   comes down to the measurement plus about 3%. The build prints each figure's headroom (the --print output).

   Each surface is its own first page (vite.config.ts `surfaces`): the entry, the chunks its page preloads and what
   those import statically. The stylesheet is one for every surface.

   HISTORY, condensed. At 0.8.0, before the split, every page was one 1,416,155 raw / 352,764 br script and one
   285,932 / 40,465 stylesheet; the split into surfaces took the public script to 647,899 / 176,299 and the App's to
   1,204,892 / 322,970, and the App manifest parser leaving first paint (test/repo/structure.test.ts) brought them
   down again. Each opt-in look's own rules left the first stylesheet (they are fetched where worn) and left what every
   look shares plus the default. Since then the first paint has grown only by named work, each time with its ceiling
   moved by the amount measured: the shared list work, forms' review step, the inbox bell, the built-in looks and their
   palettes (rc.2, rc.3: +12,367 raw / +1,416 br on the public script, +5,892 / +968 for Ledger), the one-request tenant
   entry (rc2), the live-refresh client (rc/storm: a write's refresh files the tables it read), the clean break's
   renamed keys (brotli packs the new spellings 100 to 150 bytes worse), the phone drawer's rules, the primary-action
   color, rc.11's money, documents and review fixes, and rc.15's inputs (time, rating, scan, color, files, signature),
   reactions, copy cells, week and day calendar, grouped grid and tree picker. The Workbench left for its own
   repository, and its ceilings with it. rc.16's plumbing replaced the old ceilings, each about 250 bytes above the
   measure, with the targets below.

   Set at rc.16, measured on that build (raw / br): public script 680,330 / 189,816, style 395,803 / 53,137; App script
   1,415,725 / 388,229, style 395,684 / 53,108. rc.17 to rc.22 grew inside them. rc.23 moved the App script and both
   stylesheets: free-form pages as record tabs and in workspaces (their addresses in appModel and appAddress), Steps,
   the list presentations as page blocks, and saved form drafts in the shell's forms. Measured: App script 1,468,279 /
   402,006, style 408,234 / 54,814; public style 408,120 / 54,758. The public script kept its target. rc.24 to rc.39
   grew inside them. rc.40 moved the public script: the UI seam, which every public form's controls now draw through
   (each primitive asks the installed kit for its slot; the kit itself is a module fetched only when an App names one).
   Measured: public script 700,146 / 195,250.

   Moved when the controls left Base UI for UI SDK (@mistriwork/ui drawn over @ui-sdk/core and @ui-sdk/react), every
   target at once, because the change is the dependency under every control and no part of it can wait behind
   onDemand: a first page draws a button, a field, a listbox and a date. What it costs, measured against the build
   before it (raw / br): the public script 710,800 -> 755,253 / 198,000 -> 211,726, the App script 1,502,000 ->
   1,543,400 / 411,200 -> 424,364, the stylesheet 411,700 -> 498,348 / 55,100 -> 64,377. In the script, UI SDK's
   core is about 45 KB heavier than Base UI and Floating UI were for the same controls (its popup, list and platform
   foundations are shared by every part, so the first control pays for them). It was 22 KB more on a public page
   until the splitter stopped following UI SDK's barrel (the kit's vite.ts, BARRELS). In the stylesheet, UI SDK's own
   sheet is carried for the parts drawn (42 KB), the controls' dress over it is 50 KB where the old four sheets were
   about 40 KB, and naming a part by `[data-slot='button']` where a class was four letters is the rest; brotli takes most
   of the last back. Both follow-ups have since landed: the calendar lives behind onDemand (~21 KB off both initial
   bundles), and scripts/ui-sdk-css.mjs prunes carried UI SDK sheets to the exact slots drawn plus only referenced icons.

   rc.63 moved the public script's raw target: a field report's form fixes, all drawn on a public form's first page
   (the accept checkbox beside its label, the tenant chooser's foot, one locale date format with a month control, and
   the record picker's search and recent records). Measured 778,547 raw, 500 bytes over 778,000; set about 3% above.
   Its brotli stayed inside its target.

   rc.65 moved the public script's brotli target: the form surface became a chunk of its own (the kit's vite.ts,
   `parts`), preloaded beside the public chunk, so an App's shell can fetch it on demand without fetching the whole
   public surface. The same code, compressed as two files instead of one, measured 213.2 KB, 0.3 KB over 212.9 KB;
   set about 3% above. The App's first paint lost the form surface in the same change.

   rc.66 moved the stylesheet's targets: one drawing for every two-or-three-way switch (a Segmented, a list's Rows and
   Board, the phone's Records and Table, Tree and Raw) in every look, with its three recipes for the chosen one, the
   toolbar controls' one height and the round controls' popup corner (themeFamilies.css), about 68 lines. Measured
   505.5 KB raw and 65.3 KB in brotli on the App's, over 502.0 and 65.1; set to the next round steps.

   rc.76 moved the App's stylesheet raw target alone: the kit parts' rules (bars, person, details, the counted filter and
   parts that know they are in a Card: kit.css and DashboardBlocks.css, about 180 lines) measured 508.0 KB raw on the
   App's, 0.2 KB over 507.8; set to the next round step. The brotli targets and the public surface's held.

   Moved for the dependency refresh (@ui-sdk/core and @ui-sdk/react 0.1.0-beta.2 -> 0.1.0-beta.23, adding CSS anchor
   positioning, IME composition, iframe focus guards, and pre-hydration text capture, alongside React 19.3 and TanStack
   Query 5.108): public script measured 862,748 / 239,609 and App script 1,651,172 / 450,652; set ~3% above. Both
   first-paint stylesheets held.

   Moved for 1.1.0 UI/UX polish & Wave A–C: first-paint reader preference overrides (`@mistriwork/ui/preferences.css`
   with high-contrast nav tokens), token-only dark-mode elevation shadows (`themeFamilies.css`), container-query
   sparkline drop on narrow stat cards, `@mistriwork/ui` slot dress, `SiteHeader` surface rules (`navAlign`, `showName`,
   `maxWidth`), and splitting `parts.sdk` out of `shell` (like rc.65's `parts.guest`) so cold public custom pages never
   download the 662 KB staff `shell` chunk. Measured: site style 66.1 KB br, app style 66.4 KB br, app script 456.5 KB
   br (+3.4 KB over 453.1 KB from compressing `sdk` and `shell` as separate files); set ~3% above. Public and site
   script targets held (site script has 3.9% room).

   Lowered for 1.2.0 CSS slimdown: extracted 1,103 lines of strictly Workbench-only rules from `style.css` into
   `workbenchBase.css` and removed `/sql.css` from App first-paint `index.html` (both now imported by
   `workbenchLook.css`). Measured: public style 461.6 KB / 60.8 KB br, site style 465.3 KB / 61.6 KB br, app style
   466.0 KB / 61.9 KB br; lowered ~3% above.

   Lowered for 1.3.1: `site` script measured 896.3 KB raw / 249.9 KB br (>5% under 978 KB / 272 KB after lazy-loading
   `tenantTransport.ts`); lowered to ~3% above (946,000 raw / 264,000 br).

   Lowered for 1.8.2 CSS slimdown: extracted non-SSR room, workbench, and lazy-component CSS into `roomParts.css`
   (awaited via `visualTheme.ts`) and lazy component sheets. Measured: public style 423.9 KB / 55.4 KB br, site style
   428.0 KB / 56.3 KB br, app style 428.7 KB / 56.6 KB br; lowered to ~4% above.

   Lowered for 1.12.0 Wave 1 script slimdown: split lightweight `commandRuntime.ts` out of `command.ts`, fixed the
   `Dropdown` barrel import, and moved `CommandFields`, `PageTimeline`, `PageMetrics`, and `RecordPicker` behind
   `onDemand()`. Measured: site script 865.2 KB / 241.9 KB br, app script 1,585.4 KB / 441.5 KB br (-58.1 KB raw);
   lowered the >5%-under ceilings (`site.script`, `app.script.br`, `embed.provider`, `embed.shell.br`) to ~3.5% above.

   Lowered for 1.18.0 CSS slimdown: extracted non-first-paint command palette, cell editor, pending edits, insert
   dialog, preferences, grid bulk-selection/totals/menus, pointer drag, rich-text prose, Workbench home, and print
   rules into `roomEditing.css` (imported via `roomParts.css`). Measured: public style 415.6 KB / 53.7 KB br, site
   style 420.8 KB / 54.8 KB br, app style 422.8 KB / 55.5 KB br (-20.5 KB raw / -2.8 KB br across all three); lowered
   the six >5%-under first-paint style ceilings to ~3.5% above.

   Raised `public.script.raw` and `site.script.raw` for 1.22.2: added the 11th built-in `storefront` theme preset
   (with 14 light/dark palettes in `builtInThemesExtended.ts`, zero `parts`) and `ui.shell.layout: 'storefront'`.
   Measured: public script 870.1 KB raw (over 868.2 KB) / 240.3 KB br (held), site script 893.9 KB raw (over 893.6 KB)
   Raised `public.script.br` and `site.script.br` by ~2% for 1.23.2 (247,000 → 252,000 and 256,000 → 261,000) to match
   the ~2.7% raw headroom after `CommandBox`/`CommandPalette` UiKit slots (1.23.1) and `SplitRecordRoom` inbox reply wiring
   left `site.script.br` at 250.1 KB vs 250.0 KB (0.0% room). */
export const BUDGET = {
  mistri: {
    public: { script: { raw: 918_000, br: 252_000 }, style: { raw: 441_000, br: 57_000 } },
    site: { script: { raw: 943_000, br: 261_000 }, style: { raw: 446_000, br: 58_100 } },
    app: { script: { raw: 1_701_000, br: 468_000 }, style: { raw: 448_000, br: 58_900 } },
  },
};

/* @mistriwork/mistri/react, measured without React and the routers (the host's) and in brotli as this script compresses it:
   the package's files are a host bundler's input, not served as they are, so they carry no .br of their own.
   `provider` is what a host's page pays for importing @mistriwork/mistri/react at all — the entry, its Provider and
   elements, the navigator, the session and the protocol check — and is held small on purpose: the shell is a chunk
   of its own, loaded by an effect the first time an element is on screen. `adapter` is the largest router adapter
   with what it imports (the navigator). `shell` is that chunk with its static imports: the served client's shell,
   built once more with the embed's seams and its stylesheets as scoped text (config/vite.embed.config.ts). It is library
   output, whose whitespace Vite leaves for the host's minifier, so its raw size is larger than the served
   client's for the same code; what loads after it is the same split into parts loaded on demand as when served.
   The rule is the first paint's (see BUDGET): round targets about 3% above the measure, moved only in a release's budget
   commit. The first measure, when @mistriwork/mistri/react arrived: provider 13,112 / 4,678, adapter 3,452 / 1,332,
   shell 514,833 / 80,881. Its shell has since taken the served shell's growth (the Lumen refresh, theme waves, the
   states and phone passes, rc.11's fixes) and rc.15's scoping class, `.mistri-root` named twice in every rule
   (scripts/embed-css.mjs: about 31 KB raw, 368 bytes in brotli, raw text a host's bundler compresses).
   Set at rc.16, measured: provider 14,413 / 5,157, adapter 3,475 / 1,368, shell 629,214 / 88,746.
   Reset at rc.38 to about 3% above the measure (the shell's growth since rc.16 is the field-report passes; headless
   measured about 128,400 / 34,100 and its ceiling comes down to within 5%): headless 134,000 / 35,500, shell 670,000 / 94,000.
   `headless` is @mistriwork/mistri/react/headless, built apart (`--mode headless`) and imported only by a front end
   that draws its own pages: its Provider, the SDK's hooks, TanStack Query and the host they read through. */
export const EMBED_BUDGET = {
  provider: { raw: 14_300, br: 5_100 },
  /* The headless embed entry, new in rc.25: measured 127,890 / 33,995, its ceiling about 10% above.
     Raised at rc.50 (measured about 134,550 / 35,430): the SDK's form hooks now carry the visitor's language on
     each saved step and submit, and the per-answer choice narrowing the server serves.
     Raised at rc.76 (measured about 139,980 / 37,070, 2026-11-20): the kit parts a custom page reaches for without
     drawing them — Bars, a figure's `delta.against`, and the chart's bucket fill (bucketFill, windowed()) in the SDK.
     A front end that draws its own pages imports them statically, so they belong in this entry, not on demand.
     Raised at rc.89 (measured about 144,130 / 38,300): `useAssistant()` from rc.88 plus `useFormat().column` / `round`,
     `cover` photo hydration in `useRows`/`useRecord`, and `open: { page, param? }` target routing in the headless SDK.
     Raised for 1.6.0 (measured 149,100 / 39,750): full headless hook suite (`useInfiniteRows`, `useViewer`, `useFlags`,
     `useFormat`, `useLoader`, `useAnalytics`) plus `queryClient`, `dehydratedState`, and `initialSurface` SSR hydration props.
     Lowered for 1.20.1 (measured 114.5 KB raw / 30.4 KB br, -32.9 KB raw / -8.9 KB br): fixed `SURFACE_HEADER` import
     in `embed/host.ts` to read from `surfaceLookup.js` and extracted lightweight `queryFragments.ts` out of `query.ts`
     so the headless entry no longer carries server-side App DSL or full query parser modules; set ~3.5% above. */
  headless: { raw: 122_000, br: 32_500 },
  adapter: { raw: 3_600, br: 1_400 },
  /* Moved with the first paint's, for the same reason (see BUDGET): the controls are drawn over UI SDK, and the
     shell carries their script and their sheets as scoped text. Measured 762,581 / 102,604, from 657,900 / 93,000.
     Raised at rc.78 (measured 103.5 KB in brotli, over 103.2): the shell's App-wide choice (`choose`: the chooser in the
     top bar, the list's chip, the New form's default from it) and a frozen row's read-only record page, all drawn by the
     served shell this chunk is. The brotli target is set about 3% above; the raw one held.
     Raised at rc.82 (measured about 785,000 raw, at its target): a free-form page's reads batched into one request
     (the sdk host's read queue) and a refused read named on its own section, both drawn by the served shell. Raw is
     whitespace a host's minifier removes; the brotli target held. Set about 3% above.
     Lowered with the dependency refresh (Vite 8.4 / Rolldown 1.3): measured 769,121 raw (over 5% under 810,000); reset
     about 3% above.
     Lowered for 1.2.0 CSS slimdown (Workbench CSS extracted out of index.html): measured 710.8 KB / 99.8 KB br; set
     ~3% above.
     Lowered for 1.8.2 CSS slimdown (`roomParts.css` + lazy component sheets extracted): measured 659.8 KB / 95.9 KB br;
     set ~4% above.
     Lowered for 1.12.0 Wave 1 script slimdown: measured 659.4 KB / 94.7 KB br; brotli lowered to ~3.5% above.
     Lowered raw for 1.15.0 Wave 1 overlay CSS & RecordPicker cleanup: measured 651.3 KB (5.3% under); set ~3% above.
     Lowered for 1.18.0 first-paint CSS diet (`roomEditing.css` extracted to `roomParts.css`): measured 633.8 KB / 92.1 KB br; set ~3.5% above. */
  shell: { raw: 672_000, br: 97_600 },
};

/* The chrome's words in a language besides English (vite.config.ts LOCALE_GROUP, src/client/copy/<lang>.ts), one chunk
   each, which only a reader of that language fetches — preloaded beside the entry (clientSurface.ts localePreloads).
   English stays in the entry, so these are no surface's first paint; each is held on its own instead, so a language
   cannot grow into a second catalog unnoticed. First measure, partial Spanish (~45% of shared keys): 2,453 / 881; rc.16
   measured 2,711 / 958. Raised for 1.8.0 after completing 100% key parity across es/fr/de/pt/ja/ar (largest measured:
   ar 6.5 KB raw, de/ja 2.1 KB br); set ~3% above. */
export const LOCALE_BUDGET = { raw: 6_800, br: 2_250 };

/** Each language's words chunk in one binary's client, raw and in brotli. */
export function localeSizes(client = CLIENTS.mistri) {
  const sizes = {};
  for (const file of readdirSync(join(client, 'assets'))) {
    const language = /^copy\.([a-z]{2,3})-[\w-]+\.js$/.exec(file)?.[1];
    if (!language) continue;
    const bytes = readFileSync(join(client, 'assets', file));
    sizes[language] = { raw: bytes.length, br: brotliCompressSync(bytes).length };
  }
  return sizes;
}

/* What a free-form page fetches in stylesheets the first time it imports one of the on-demand entries
   (`@mistriwork/mistri/charts`, `/primitives`, `/views`: packages/mistri/src/client/components/sdk), which is no
   surface's first paint and was not held until rc.85. Until then every entry brought one sheet, all of it: 376,221
   raw / 36,953 br for a page that drew one chart. rc.85 split it by entry (a chart's page loads the base and the
   charts' sheet; a primitive's adds the primitives'; a view's adds the views'), and these are the first ceilings,
   set on that build about 3% above the measure (raw / br): charts 28,311 / 4,420, primitives 204,133 / 23,354,
   views 376,801 / 40,927. Each is the sum of the files that entry links, so the views' figure is the whole of it
   and is 3,974 bytes heavier in brotli than the one sheet was: three files compress apart. The rule is BUDGET's.
   Raised in the same release, on purpose: the entries' parts now wear the look's recipes (a `DataTable` the `table`
   recipe, a `StatCard` `stat`, a `KanbanBoard` `board` and `lanes`, `Tabs`, a status badge, the charts), and those
   rules travel in these sheets so the first stylesheet carries none (components/sdk/surfaces-*.css, `@layer look`).
   That measured charts 31,278 / 4,882 (the base holds the type roles and the status recipe every entry reads),
   primitives 212,501 / 24,538 and views 392,274 / 43,208: about 3,000 raw and 460 brotli for the charts, 8,400 and
   1,180 for the primitives, 15,500 and 2,280 for the whole. Each ceiling is that measure and the same 3%.
   Raised for @ui-sdk/core 0.1.0-beta.23's updated surface stylesheet plus @ui-sdk/react/segmented-control: primitives
   measured 223,691 / 25,377 and views 409,074 / 44,860; set about 3% above. Charts held.
   Raised for 1.1.0 storefront controls (`RangeSlider`, `Slider editable`, `Chip`, `SplitLayout`, `shape="pill"`,
   reserved field error slots): primitives measured 230,900 / 26,200; set ~3% above. Charts and views held.
   Raised for 1.7.0 on-demand composite views (`RecordQuickView`, `ResourceScheduleBoard`, `ProvenanceBar`, enriched
   `ReviewQueueView`, `FileLightbox`, `CsvImportWizard`) and ergonomics primitives (`PageHead`, `Waiting`, `WhyNot`,
   `ToneMark`, `CountedLabel`, `LinkEndedCard`, `GhostTrigger`, `ScopeChoice`): views measured 421,900 / 46,900;
   set ~3% above. First-paint, embed, charts, and primitives targets held.
   Raised for 1.13.0 `@mistriwork/ui` primitives (`CopyField`, `StatCard`/`KpiStrip`, `Stepper`, `FileDropzone`,
   calendar/toast/timeline/skeleton polish): primitives measured 230.8 KB raw / 26.5 KB br; brotli ceiling set ~2.5% above.
   Lowered charts style for 1.16.2 budget audit: measured 27.6 KB raw / 4.5 KB br (>5% under 31.4 KB / 4.9 KB); set ~3% above.
   Raised views style brotli for 1.17.0 (`KanbanBoard` controlled `selectedCardId` styles + `:host` Shadow DOM token rules):
   measured 409.5 KB raw / 47.2 KB br (over 48,300 B); set ~3% above (49,800 B). */
export const ON_DEMAND_STYLE_BUDGET = {
  charts: { raw: 29_200, br: 4_750 },
  primitives: { raw: 238_000, br: 27_800 },
  views: { raw: 434_500, br: 49_800 },
};

/* A selector only one of the four surface sheets holds, in the order the sheets stand in the cascade. They tie on
   specificity across files, so the order they are linked in is which rule wins (sdk/sheetCharts.ts). */
const SURFACE_SHEET_MARKS = ['.nx-root{', '.nx-heatmap{', '.nx-dialog-content', '.nx-kanban'];

/**
 * Each on-demand entry's stylesheets as the page links them (the build's preload list for that import, in order),
 * their size, and whether they stand in the cascade's order.
 */
export function onDemandStyles(client = CLIENTS.mistri) {
  const assets = join(client, 'assets');
  const firstPaints = new Set(Object.keys(SURFACES).flatMap((surface) => firstPaint(surface, client).styles));
  for (const file of readdirSync(assets).filter((name) => name.endsWith('.js'))) {
    const text = readFileSync(join(assets, file), 'utf8');
    if (!text.includes('@mistriwork/mistri/charts')) continue;
    const table = /\.f=(\[[^\]]*\])/.exec(text);
    if (!table) continue;
    const deps = JSON.parse(table[1]);
    const found = {};
    for (const [, entry, list] of text.matchAll(
      /import\([`"']\.\/(charts|primitives|views)-[\w-]{8}\.js[`"']\),__vite__mapDeps\(\[([\d,]*)\]\)/g,
    )) {
      const files = list
        .split(',')
        .map((at) => join(assets, deps[Number(at)]))
        .filter((path) => path.endsWith('.css') && !firstPaints.has(path));
      const marks = files.map((path) => SURFACE_SHEET_MARKS.findIndex((mark) => readFileSync(path, 'utf8').includes(mark)));
      found[entry] = {
        files,
        raw: files.reduce((sum, path) => sum + statSync(path).size, 0),
        br: files.reduce((sum, path) => sum + (existsSync(`${path}.br`) ? statSync(`${path}.br`) : statSync(path)).size, 0),
        ordered: marks[0] === 0 && marks.every((mark, at) => mark >= 0 && (at === 0 || mark > marks[at - 1])),
      };
    }
    if (Object.keys(ON_DEMAND_STYLE_BUDGET).every((entry) => found[entry])) return found;
  }
  throw new Error('The build names no on-demand charts, primitives and views entries with their stylesheets.');
}

/** A file and everything it imports statically, as the library build writes imports (`from "./x.js"`). */
function staticClosure(roots) {
  const files = new Set();
  const pending = [...roots];
  while (pending.length) {
    const file = pending.pop();
    if (files.has(file)) continue;
    files.add(file);
    for (const [, path] of readFileSync(file, 'utf8').matchAll(/(?:\bfrom|\bimport)\s*"(\.\.?\/[^"]+\.js)"/g)) {
      pending.push(join(dirname(file), path));
    }
  }
  return [...files];
}

/** @mistriwork/mistri/react's four measures, raw and in brotli. */
export function embedSizes(embed = EMBED) {
  const measure = (files) =>
    files.reduce(
      (sum, file) => {
        const bytes = readFileSync(file);
        return { raw: sum.raw + bytes.length, br: sum.br + brotliCompressSync(bytes).length };
      },
      { raw: 0, br: 0 },
    );
  const shell = readdirSync(join(embed, 'chunks')).find((file) => /^shell-[\w-]{8}\.js$/.test(file));
  if (!shell) throw new Error('The embed build has no shell chunk.');
  const adapters = ['next', 'react-router', 'tanstack-router'].map((name) => measure(staticClosure([join(embed, `${name}.js`)])));
  return {
    provider: measure(staticClosure([join(embed, 'index.js')])),
    headless: measure(staticClosure([join(embed, 'headless.js')])),
    adapter: adapters.reduce((largest, next) => (next.br > largest.br ? next : largest)),
    shell: measure(staticClosure([join(embed, 'chunks', shell)])),
  };
}

/**
 * The files under dist/embed that still call require(), each with the first
 * call in it. config/vite.embed.config.ts says why there must be none, and how there
 * came to be one: a CommonJS dependency's `require("react")` that
 * esmExternalRequirePlugin did not rewrite, left to rolldown's runtime shim
 * (`typeof require` and its "doesn't expose the `require` function" throw).
 */
export function embedRequires(embed = dirname(EMBED)) {
  const call = /(?<![\w$.])require\s*\(|typeof require\b/;
  /** @type {Array<{ file: string, excerpt: string }>} */
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.m?js$/.test(name)) {
        const text = readFileSync(path, 'utf8');
        const at = text.search(call);
        if (at >= 0) found.push({ file: path.slice(ROOT.length + 1), excerpt: text.slice(Math.max(0, at - 40), at + 40) });
      }
    }
  };
  walk(embed);
  return found;
}

/** Each surface's first page, the binary whose client it is, and the chunks past it that it loads at once. Each
    page names its own (vite.config.ts PAGES): an App's preloads the shell with the App's chrome. */
export const SURFACES = {
  public: { bin: 'mistri', page: 'index.public.html', chunks: [] },
  site: { bin: 'mistri', page: 'index.site.html', chunks: [] },
  app: { bin: 'mistri', page: 'index.html', chunks: [] },
};
/** A surface's ceilings: its binary's. */
export const ceilingOf = (surface) => BUDGET[SURFACES[surface].bin][surface];

/**
 * A first visit's files: the page's entry, the chunks it preloads and any
 * named here, what they import statically, and the page's stylesheets.
 * @param {keyof typeof SURFACES} surface
 */
export function firstPaint(surface = 'app', client = CLIENTS[SURFACES[surface].bin]) {
  const { page, chunks } = SURFACES[surface];
  const html = readFileSync(join(client, page), 'utf8');
  const local = (path) => join(client, path.replace(/^\//, ''));
  const scripts = new Set();
  const pending = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((match) => local(match[1]));
  pending.push(...[...html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)].map((match) => local(match[1])));
  const assets = readdirSync(join(client, 'assets'));
  for (const name of chunks) {
    const file = assets.find((file) => new RegExp(`^${name}-[\\w-]{8}\\.js$`).test(file));
    if (!file) throw new Error(`The build has no ${name} chunk.`);
    pending.push(join(client, 'assets', file));
  }
  while (pending.length) {
    const file = pending.pop();
    if (scripts.has(file)) continue;
    scripts.add(file);
    /* Static imports only, as the minifier writes them (`from"./x.js"`,
       `import"./x.js"`); `import("./x.js")` is a part loaded on demand. */
    for (const [, path] of readFileSync(file, 'utf8').matchAll(/(?:\bfrom|\bimport)\s*"(\.\/[^"]+\.js)"/g)) {
      pending.push(join(dirname(file), path));
    }
  }
  const styles = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((match) => local(match[1]));
  const measure = (files) =>
    files.reduce(
      (sum, file) => ({
        raw: sum.raw + statSync(file).size,
        br: sum.br + (existsSync(`${file}.br`) ? statSync(`${file}.br`) : statSync(file)).size,
      }),
      { raw: 0, br: 0 },
    );
  return { scripts: [...scripts], styles, script: measure([...scripts]), style: measure(styles) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [bin, client] of Object.entries(CLIENTS))
    if (!existsSync(join(client, 'index.html'))) {
      console.error(`Build the client first: npm run build (${bin}'s is missing).`);
      process.exit(1);
    }
  const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
  /* What is left of a target, and a word when the release measures more than 5% under it: the rule (see BUDGET)
     brings such a target down in that release's budget commit. */
  const room = (size, target) =>
    `${(((target - size) / target) * 100).toFixed(1)}% room${size < target / 1.05 ? ', over 5% under: lower it' : ''}`;
  const over = [];
  for (const surface of /** @type {Array<keyof typeof SURFACES>} */ (Object.keys(SURFACES))) {
    const shipped = firstPaint(surface);
    for (const kind of ['script', 'style']) {
      for (const measure of ['raw', 'br']) {
        const size = shipped[kind][measure],
          ceiling = ceilingOf(surface)[kind][measure];
        console.log(`${SURFACES[surface].bin} ${surface} ${kind} ${measure}: ${kb(size)} of ${kb(ceiling)} (${room(size, ceiling)})`);
        if (size > ceiling)
          over.push(
            `the ${surface} first paint's ${kind} is ${kb(size)} ${measure === 'br' ? 'in brotli' : 'raw'}, over its ${kb(ceiling)} target`,
          );
      }
    }
  }
  for (const [bin, client] of Object.entries(CLIENTS))
    for (const [language, sizes] of Object.entries(localeSizes(client))) {
      for (const measure of /** @type {const} */ (['raw', 'br'])) {
        console.log(`${bin} words ${language} ${measure}: ${kb(sizes[measure])} of ${kb(LOCALE_BUDGET[measure])}`);
        if (sizes[measure] > LOCALE_BUDGET[measure])
          over.push(
            `${bin}'s ${language} words are ${kb(sizes[measure])} ${measure === 'br' ? 'in brotli' : 'raw'}, over their ${kb(LOCALE_BUDGET[measure])} target`,
          );
      }
    }
  const onDemand = onDemandStyles();
  for (const entry of /** @type {Array<keyof typeof ON_DEMAND_STYLE_BUDGET>} */ (Object.keys(ON_DEMAND_STYLE_BUDGET))) {
    for (const measure of /** @type {const} */ (['raw', 'br'])) {
      const size = onDemand[entry][measure],
        ceiling = ON_DEMAND_STYLE_BUDGET[entry][measure];
      console.log(`mistri on-demand ${entry} style ${measure}: ${kb(size)} of ${kb(ceiling)} (${room(size, ceiling)})`);
      if (size > ceiling)
        over.push(
          `the ${entry} entry's stylesheets are ${kb(size)} ${measure === 'br' ? 'in brotli' : 'raw'}, over their ${kb(ceiling)} target`,
        );
    }
    if (!onDemand[entry].ordered) {
      console.error(
        `The ${entry} entry links its stylesheets out of the cascade's order (${onDemand[entry].files.map((file) => file.slice(ROOT.length + 1)).join(', ')}): base and charts, then primitives, then views. They tie on specificity across files, so another order changes which rule wins (packages/mistri/src/client/components/sdk/sheetCharts.ts).`,
      );
      process.exitCode = 1;
    }
  }
  if (!existsSync(join(EMBED, 'index.js'))) {
    console.error('Build @mistriwork/mistri/react first: npm run build.');
    process.exit(1);
  }
  const embedded = embedSizes();
  for (const part of /** @type {Array<keyof typeof EMBED_BUDGET>} */ (Object.keys(EMBED_BUDGET))) {
    for (const measure of /** @type {const} */ (['raw', 'br'])) {
      const size = embedded[part][measure],
        ceiling = EMBED_BUDGET[part][measure];
      console.log(`@mistriwork/mistri/react ${part} ${measure}: ${kb(size)} of ${kb(ceiling)} (${room(size, ceiling)})`);
      if (size > ceiling)
        over.push(
          `@mistriwork/mistri/react's ${part} is ${kb(size)} ${measure === 'br' ? 'in brotli' : 'raw'}, over its ${kb(ceiling)} target`,
        );
    }
  }
  const requires = embedRequires();
  for (const { file, excerpt } of requires) console.error(`${file} calls require(): …${excerpt.replace(/\s+/g, ' ')}…`);
  if (requires.length) {
    console.error(
      '@mistriwork/mistri/react must hold no require(): no browser or ESM host provides one. A CommonJS dependency reaching React is rewritten by esmExternalRequirePlugin in config/vite.embed.config.ts, which must be the only place those specifiers are made external.',
    );
    process.exitCode = 1;
  }
  if (over.length && !process.argv.includes('--print')) {
    console.error(
      `Bundle budget: ${over.join('; ')}. Move the new weight behind components/onDemand.tsx, or wait for the release's budget commit (the rule is in scripts/bundle-budget.mjs).`,
    );
    process.exitCode = 1;
  }
}
