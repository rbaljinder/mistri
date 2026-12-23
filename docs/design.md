# The mistri design system

The official record of how this product looks, moves, and refuses to
look. It was practice before it was law: everything here is extracted
from decisions already in the stylesheets, plus doctrine adopted from
two outside sources — Emil Kowalski's animation teaching
(emilkowal.ski — purposeful motion, and what *not* to animate) and
impeccable.style's anti-pattern catalogue (the "AI slop" tells). Where
this file and the stylesheets disagree, fix one of them in the same
commit; a design doc that drifts is worse than none.

## The rules at a glance

The body of this file is the law; these are the rules most often needed, each
a pointer into it.

1. **Operate, don't persuade.** Quiet, square, dense, full width. Hierarchy
   comes from type and the 40px section seam, not from boxes (Voice; the
   refusal list).
2. **Rules, not boxes.** A section is announced by one rule; a table is its
   rows under a 2px rule in the ink; no card in a card (Standing layout
   rules). Lumen's hairline in place of the 2px rule is its own recorded
   exception, which Workshop takes too (Lumen's exceptions, Workshop's
   exceptions).
3. **Tokens only.** Every colour, radius, face, duration, space and text
   size is a custom property; a literal outside the tokens (`tokens.css`) and the looks'
   presets is a bug (Tokens; Space and text). Eleven looks dress Apps; the database browser wears none of them, only its own (Two dresses). Workshop is
   the default, and draws paper on its frame only: its working surfaces are white, and capitals are for the
   brand, not for headings and labels (Workshop's exceptions). Fourteen palettes are the same fourteen in every look
   (Palettes).
4. **The cascade is layered.** A later layer wins by order, never by
   specificity; layout no look may move lives in `structure.css` (The cascade).
5. **One action is primary.** A record's first verb and a list's New are
   filled; the rest are quiet; Delete is never a button. Every primary a look
   draws — page, list and record headers, dialogs, forms, drawers, a
   landing's search — fills in one color, the theme's primary-action color
   (`--primary`), which may be the ink rather than the accent (Standing
   layout rules).
6. **Meaning is a dot and its word.** Tones are earned through the display
   map; a neutral value is a grey dot and its word where the look says
   status with a dot, plain text where it says it with a pill (the refusal
   list; Lumen's exceptions). In a grid's cell and a record's
   field the word is the ink at weight 400 and only the dot carries the tone,
   so a column of statuses reads as words, not as colour; a warning or a
   critical word keeps its tone, since those are the ones to be seen. The dot
   and its word belong to a vocabulary, never to a figure: a toned amount or
   count is set in its tone's ink alone (no tint, no dot), and a neutral one
   is no tone at all, so a column of figures keeps the edge its label stands on.
7. **Motion is information or absent.** Enter with ease-out, leave at once,
   hover is 120ms of colour, a navigation swaps finished screens, reduced
   motion silences all of it (Motion).
8. **AA everywhere, the house ring on every focus.** Text 4.5:1, a field's edge
   3:1 (a command form's field is a clean outline at rest, and the ring
   replaces it), targets 24px (44px where asked), focus never dropped (Access).
9. **Public pages are a storefront.** A signed-out reader gets no kind label,
   no Back, no folds, no editing panels (Standing layout rules).
10. **Nothing scrolls sideways but its own box**, and a label never breaks
    inside its control (Standing layout rules).

## Voice

Quiet, square, spaced. Legibility problems are fixed with colour and
spacing before weight. The endorsed model is the classic record form:
dense, full-width, label-over-value, everything scannable. This is an
**operate**-mode product (a tool people complete tasks in), never a
persuade-mode one: nothing on a working screen exists to win attention.

## The cascade

Every stylesheet stands in a declared layer, named once at the top of
`style.css`: `base` (the tool's own rules, the component sheets
`features.css` imports, and ahead of both @mistriwork/ui's tokens and what its
controls wear, `packages/ui/src/tokens.css` and `controls.css`, the second in layers of
its own nested in `base` so every rule here stands over a control's own dress), `components` (a sheet a component brings with it),
`kit` (the dress under every look, and custom themes' token machinery), `look`
(each look), `app` (the stylesheets an App's own components and control kit bring, after the kit's control recipes and the looks so a `<button>` card the App draws keeps the corner it gives it), `theme` (what an App's own theme says past the recipe menu: its
parts' styles in `partsLook.css` (the page's ground and the menu's headings, which
nearly every look says, in the first stylesheet: `partsFirst.css`), its patterns in `surfacesLook.css` and its
own stylesheet as the server reads and scopes it, each fetched only when a worn
theme says one), `structure` (`structure.css`, and `roomOverlays.css` for a signed-in shell's pane: layout no look may move, such as
the list head in the crumb bar, a thumb's 44px menu rows and a dashboard layout's grid) and `print`. (A page
drawn with @mistriwork/ui alone takes the same tokens and primitives from its `style.css`, in a `mistri-ui` layer of
their own; the kit takes them into `base` instead, where a layer under base would let an element rule beat a
primitive's class.) A
theme's rules stand over its look's so a part it dresses is dressed whatever
the look said, and under `structure` so nothing it says moves a box.
What every look shares, and Mono's rules, are in `themeFamilies.css`;
Workshop's, Lumen's and Ledger's own rules stand in `look` from a sheet of their own
(`workshopLook.css`, `lumenLook.css`, `ledgerLook.css`), as do the recipes for soft panels
(`sageLook.css`), the four that draw a thing as a tile (`tilesLook.css`: a floating menu, tabs in a track, tiled figures, a list as one tile) and the few recipes no
built-in but Workshop picks (`brandLook.css`: a dark bar, a washed or underlined
menu, a ruled stat, a tinted table, small capitals and book figures), fetched when
worn and waited for before the page is revealed, so a look's own rules add
nothing to the first stylesheet
(the move was proven by the same computed-style snapshot: no difference in
any look, light or dark, at a desk or on a phone); a chart's rules
travel the same way with the chunk that draws it (`components/Chart.css`).
The on-demand entries (`@mistriwork/mistri/charts`, `/primitives`, `/views`) draw `.nx-*` parts no kit rule
names, so the recipes are answered again for them, once per recipe value and in tokens, in `look` blocks of the
entries' own sheets (`components/sdk/surfaces-*.css`): mostly properties the part reads (`--nx-…`), so a part's
states keep their word, and only ever on an `.nx-*` part, because the sheet stays loaded when a reader walks on to
a list (docs/theming.md lists which part wears which recipe; `test/sdk-look-recipes.test.ts` holds it).
A later layer wins whatever its specificity, so no rule wins by out-specifying
(`:root body …`) or out-loading another. A look rule that would reach a
component it should not dress is scoped, not outranked. The layer change was
proven to leave every computed style unchanged across the sample Apps' pages
and all stories in every look (a before/after snapshot of every element's
computed style), apart from three fixes it made on purpose: the calendar's own cell padding and
rules, a look's bold current sidebar room, and the pager's page box at the
field radius.

An App's own component (a custom section, a value renderer, an input, a
list's rows or a whole room) is held to the same rules as the tool's. Its stylesheet is served inside `app` and
under `@scope` of the component's own element, so it stands over the kit's control recipes and the looks (a `<button>` card keeps its own corner under a round-control look),
`structure` still wins over it and nothing it writes leaks out. It draws with
the public kit (`@mistriwork/mistri/ui`: `Card`, `Stack`, `Button`, `Value`, `StatusDot`, `Badge`,
`Meter`, `EmptyState`, `Icon`, `SegmentedControl`, `StatCard`, `Columns`, `Table` (the look's table, so its head and hairlines are the platform's), whose own sheet `components/sdk/kit.css` is in the
same layer) and with tokens only. `mistri check` warns on what these rules
refuse — a literal colour or radius (a pill's `999px` and a circle's `50%`
excepted), motion past 200ms or outside a
reduced-motion guard, a shadow, a class outside `c-<id>-`, a popup placed by
`getBoundingClientRect` — the way the theme diagnostics warn.

### Which one: SegmentedControl, Tabs or Select

| Control | Use it to | Size of the set |
| --- | --- | --- |
| `SegmentedControl` | Pick a value or filter within one view; the content below it is the same view, narrowed | 2 to 5 options |
| `Tabs` | Switch between sibling panels of content, such as a record's related lists or sections | A handful of panels, each its own content |
| `Select` | Choose from a big or open-ended set | Many options, or a list that grows |

A record page with sibling panels uses `Tabs` (or `listTabs`), never `SegmentedControl`.
A page's `<Choose count>` is the exception to SegmentedControl's five: it draws up to eight counted options as the list's tab row at a desk, because a count per option is what the list's own tabs are, the listbox past that, and the phone's own picker.

## Tokens (packages/ui/src/tokens.css — the only source)

Every colour, radius, face, duration, space and text size is a custom property on
`:root`, overridden per theme (dark), per app (the theme whitelist),
and never bypassed. A hex value outside tokens.css and the looks'
definitions (`packages/engine/src/shared/themePresets.ts`, whose palettes carry each look)
is a bug.

**Two dresses, one rule each.** The database browser — `npx tablewalk
<db>`, and an App's Workbench — wears its own look over these tokens:
Instrument in the Fog and moss palette (`packages/kit/src/client/workbenchLook.css`).
Near-monochrome neutral grey with one low-chroma moss for what a reader can
follow (a reference, the current table, focus) and for Run; words in Inter, in
sentence case at three weights; everything counted, compared or keyed in IBM
Plex Mono, so figures line up to the digit; a hairline measuring grid whose
column heads stand on a tinted band; NULL in small capitals; the schema on a
dot graticule. Dark is the same instrument by night. Both faces are the kit's
own (`fonts/faces.css`), fetched only where drawn. Every rule of it keys on a
root with no kit look (`:root:not([data-visual-theme])`) and it stands in
`look`; the Workbench's own chunk imports it
(`@mistriwork/kit/client/workbenchLook.css`), so it is in the browser's first
stylesheet and in no App's. It replaced the old native dress (warm paper, the
green accent, the code face in chrome and data alike, tracked capitals on
labels), which the reader of a database found louder than the values it
named. The eleven looks (Workshop, the default an App wears when neither it nor
its reader names one, then Lumen, Mono, Ledger, Atelier, Graphite, Gallery, Parlor, Signal, Porcelain and Storefront, which an App opts into; an App
may also define its own with `defineTheme`; `visualThemes.css`,
`themeFamilies.css`) dress Apps only: every one of
their rules keys on `data-visual-theme`, which the browser carries only
where its reader picks one of them. A host product may offer looks of its own
beside its native default (`registerHostLooks`, docs/boundary.md): worn over
these tokens under `data-host-look`, never over a kit look. A reader's built-in pick is kept for
the next App they open; custom choices belong to the stable App ID that offers
them, so matching theme names in unrelated Apps do not share preferences.
Every look draws its content on a white or
near-white ground (Atelier's paper and Parlor's peach are the warm
pages) and keeps its colour
for the top bar, the accent and the current item; its captions take an
ink darker than its hairlines and still quieter than its text.

- **Ground and ink**: `--ground`, `--surface`, `--raised`, `--line`,
  `--line-strong`, `--line-control` (a form control's edge), `--ink`,
  `--ink-muted`, `--ink-subtle`.
- **Meaning**: `--accent` (a fill; `--on-accent` is the words on it and
  `--accent-ink` the accent as text and links, each the page's colour and the
  accent itself until a theme names them or the accent would fail without —
  then the one that reads is derived) (+ `--accent-soft`, derived when an App gives
  one colour, and the first chart series, so a brand's charts are the brand's
  colour), `--link`, `--status-warning`, `--status-critical`, `--status-info` (identifiers /
  info — a hue of its own in every look, palette and mode, at least 50 degrees
  of OKLab's wheel from that palette's accent: a look's blue under Cobalt
  was the accent said twice, so a tab, a
  link and a "new" chip read as one thing; `infoApart` in `lookPalettes.ts`
  turns it to the first of blue, cyan, violet and teal that stands clear, and
  `test/contrast.test.ts` holds the gap), `--status-good` (success — deliberately *not* the accent, so an
  indigo-themed app still says "paid" in green) and `--ai`, the mark of what an
  AI made (a generated draft's badge, a suggestion's edge, the assistant's
  avatar): a fuchsia no status colour wears, 3:1 as a mark on every ground,
  light and dark. A theme may say its own (`colors.ai`, checked at 3:1 where it
  is read); unsaid, the platform's stands, as the browser's tokens say it.
- **The navigation**: `--nav-ground`, `--nav-ink`, `--nav-muted`,
  `--nav-line`, `--nav-accent`, `--nav-current`, `--nav-on-current` — the
  bar and the side menu, whichever the shell draws, under every bar recipe:
  inside the menu the page's inks are the nav's, so a rule drawn in `--ink`
  or `--ink-muted` there draws in `--nav-ink` or `--nav-muted`. The search
  field and a soft bar beside a side menu are the page's; and the rules,
  `--rules-section`, `--rules-head`, `--rules-weight`; and the series,
  `--chart-1` to `--chart-8`.
  The menu's ground is the menu's alone, worn with the menu's ink. A pane, a head
  or a tray in the page stands on `--raised` or a mix of it: a look may have a
  dark menu beside a white page, and the page's ink on that ground is unreadable
  (`e2e/work-layouts.spec.ts`).
- **One name per color.** A color token is its `defineTheme` path,
  hyphenated (`ink` is `--ink`, `nav.ground` is `--nav-ground`,
  `status.critical` is `--status-critical`), and the compiled theme, `check`'s
  messages and `theme show` say the same name. There is no second vocabulary
  to translate through.
- **Every color drawn is a token.** `npm run test:tokens` serves the sample
  Apps under canary themes and fails on a color an element draws that is not
  a role, or a mix of roles, before and after the roles move
  (docs/theming.md, Validation). A part with no role for what it needs asks
  for one.
- **The photo stage**: `--lightbox-ground`, `--lightbox-ink`,
  `--lightbox-line` — the lightbox's deep ground and its ink, the same in
  both themes, because a photograph is judged against dark.
- **Faces**: `--mono` (the data face; an App may re-point it, the
  reader's typography preference still wins; outside an App it is
  `--data-face` where a host's look sets one, the grid's short values
  included, and the reader's explicit Mono or Sans wins over that too), `--sans` (prose),
  `--code` (never themed). In an App the interface is sans: `--mono`
  points at `--sans` unless the App or its preset names a face, and what
  is read character by character — code, the query language, and in
  Mono a grid's short values (ids, dates, codes) — keeps `--code`. A column may ask for a face (`display: { vin: { face: 'code' } }`); unasked, an App sets only keys, references and codes in the data face.
  **One figure system to a look.** A look names the face its figures are in once (`font.figures`, or its data face),
  figures that stand in a column or beside each other are tabular in every look, and a stat's hero figure is the one
  place a look may set proportional numerals. `test/theme-type.test.ts` holds it.
  **A record's figures are IBM Plex Mono** (`--figures`) in the looks that name it, and in nothing else: the figures,
  dates and keys of a record's fields. **A record header's facts keep the head's face**, their digits tabular: a
  start date and a rent beside the name are a sentence about the record, read once, and the data face is for where
  values stand in a column. **Under `reach: 'figures'` the figures face stands in a table's cells and nowhere
  else**: a single value beside words (a field of a record, a fact on a side card, a phone row, a worklist's amount)
  is in the text face with tabular digits, since a lone figure in a second face read as "two fonts" to three cold
  readers. **A table's cells are set in the data face with the rest of
  their row**, their digits tabular (`td.mono`): a column of codes and dates in a second face read as a second table
  inside the first. Body type, headings, names, statuses and a stat's hero figure keep their look's faces. The face is the kit's own, with
  its OFL text beside it and a metric-matched fallback (`IBM Plex Mono Fallback`), declared in `themeFamilies.css`;
  a browser fetches it only when a cell is drawn in it, so a page with no data column asks for nothing. A theme
  whose data face reaches figures (`type.data.reach: 'figures'`) names its own and wins. Workshop, Atelier and
  Graphite name no figures face, so theirs follow their text face, digits a column wide: a printed table is set in its text, and Graphite's monospace is for its labels alone, so its figures and a row of its table are read in one face.
  A look's sans is the system's own, and its identity comes from scale,
  weight and tracking — except the looks that ship a face. Workshop is set in
  Barlow, its labels in the semibold, and its titles, sections, a stat's figures and the
  App's name in Barlow Semi Condensed's bold (the name in capitals, the only
  capitals it sets): the regular, the semibold and the condensed bold ship with
  a sheet of its own (`barlowFace.css`, about 65 KB together, SIL Open Font
  License) and the regular and the condensed bold are preloaded beside it,
  so only a page wearing Workshop fetches them; until they arrive Workshop
  draws Arial cut to each face's measure, as Lumen does. Lumen is set in Inter,
  its interface, headings, labels and figures alike, which ships
  as a sheet of its own (`interFace.css`, the variable face's Latin subset, 48
  KB) and is preloaded beside it, so only a page wearing Lumen fetches it and
  no first-paint bundle carries it. Named and not shipped, Inter drew only
  where it was installed, and a Lumen screen was set in a different face on
  every machine. Until it arrives Lumen draws Arial cut to Inter's measure
  (`size-adjust` and the ascent, descent and line-gap overrides), so the swap
  neither rewraps a line nor moves a baseline. `manropeFace.css` (Manrope's
  variable Latin subset, 25 KB) is Porcelain's one face, with its own
  metric-matched Arial fallback, fetched and preloaded only by a page wearing it
  or a theme that names it. No other face is fetched or
  bundled.
- **Type**: three steps of heading — `--type-list-title` (20px, a list
  naming itself), `--type-record-title` (26px, a record or a dashboard;
  Mono and Atelier take 36px) and `--type-display` (32 to 44px with the
  window, the landing's headline) — each in the look's `--heading-font`
  at its `--heading-weight` (the title role's weight), which each look sets in themeLooks.ts and
  none takes past 700 (a heavier ask resolved Iowan Old Style to its Black
  cut). Tracking by size, the only letter-spacing a look sets:
  `--track-display` (−0.022em, 24px and up), `--track-title` (−0.012em,
  17 to 23px) and `--track-caps` (+0.05em, capitals and small caps at a
  label's size).
  **A small label is the theme's to set.** A group's name in a menu, a
  caption over a value, an eyebrow, a tag: each is drawn with `--label-face`,
  `--label-size`, `--label-case` and `--label-track`, never with capitals of
  its own. In an App those are the theme's `label` role: sentence case at 12px
  unless the role says capitals, which 11px carries and words do not. The
  database browser keeps tracked capitals. A box filled with the surface on a
  panel's corner takes its edge from `--panel-border-width` for the same
  reason. `test/check-client-dress.mjs` holds both, and lists what is excused
  (a popup, a control, a card inside a panel, a printed document).
  Every size is written over the theme's base, `calc(<n>px * var(--type-k))`
  (`--type-k` is `type.base` / 13px, 1 unless a theme says a base), so one
  setting grows the whole scale; `test/check-client-type.mjs` refuses a bare
  pixel size. A theme's type roles (`type.roles`, docs/theming.md) are worn
  as `--type-<role>-<property>` and a `data-type-<role>` attribute, and say
  only what differs from the look.
  Navigation uses the shared `--type-ui` (13px) and `--icon-ui` (18px) roles.
  A comfortable sidebar increases row spacing and hit areas, not type size;
  navigation must not compete with content headings.
  App headers use a 50px minimum with 4px vertical padding; account controls
  keep their hit area without adding a second band of padding. List panels,
  titles and filter rows share the same 14px horizontal inset.
- **Shape**: `--radius` — one radius, themable — and its one larger step,
  `--radius-lg` (1.5×, for a panel, the palette and a stat card), derived
  so an App's or a look's radius moves both and Mono stays square — an App's
  authored radius included, which Mono does not take (a theme built on Mono
  that names its own radius keeps it). One rule on one screen: Compass's 8px
  once rounded its window switch and pickers beside Mono's square cards. No
  per-corner creativity and no other literal corner in the looks; pills
  are `999px` (a tab, a count, a label's chip) and that is the entire
  exception.

  Shape is the look's, by role. Every surface names its role's token and
  never a corner or a lift of its own — `.th-menu` once said 8px and a soft
  20px shadow, so in Mono the column menu and the settings menu came out
  round and floating beside square fields:

  | Token | What wears it | Database browser | Every look |
  | --- | --- | --- | --- |
  | `--radius` | a control: an input, a button, a chip that is not a pill, a day in the calendar | 6px | the look's control radius (Mono and Signal 0, Workshop, Ledger and Storefront 2, Atelier 4, Lumen and Graphite 6, Porcelain 8, Parlor 12, Gallery a pill; an App theme's own, 0 to 8), or the App's |
  | `--radius-item` | a row inside a popup (a menu item, an option), a small button in a bar | 5px | `min(--radius, 5px)` |
  | `--radius-pop` | a menu, a listbox, a typeahead's list, a popover, a hover card, the date picker | 8px | `--radius` |
  | `--radius-panel` | a box on the page: a card, a code or result panel | 8px | `--radius-lg`; a board's card keeps `--radius` unless the theme names its panel corner (`shape.radius.panel`, worn as `--panel-radius`) |
  | `--radius-dialog` | a dialog, the palette, the page editor | 10px | `--radius-lg` |
  | `--shadow-pop` | a popup and a toast | 0 1px 2px + 0 8px 24px, soft (by night a 1px edge + 0 10px 28px) | the look's (Mono none) |
  | `--shadow-panel` | a hover card, a drawer | 0 1px 2px + 0 12px 32px | the look's (Mono none) |
  | `--shadow-modal` | a dialog, the palette | 0 2px 6px + 0 24px 64px | the look's (Mono none) |
  | `--shadow-control` | a field's, a quiet button's and the pressed window's hairline lift | — | 0 1px 2px at 4% (Mono none) |
  | `--shadow-card` | a card a recipe boxes (a section, a field group, a stat) | — | the look's (Lumen's and Parlor's), or a theme's `card` step |
  | `--shadow-ink` | the ink every lift above is mixed from | — | the look's (its ink by day, its ground by night), or a theme's `shadow` |
  | `--focus-width`, `--focus-offset` | the house ring (Access) | 2px, 2px | the same |
  | `--focus` | the house ring's ink, and the border a focused field shares with it | the look's `focus`: a softer, mid-tone tint of its accent, at least 3:1 on `surface`, `background` and `subtle` in light and dark | the accent, where a palette sets no `focus` |

  A small mark (a bar, a swatch, a tag) is `min(3px, var(--radius))`: at most
  its own size, never rounder than the look. The role tokens stand on `body`,
  beside `--radius-lg`, because that is where appnav writes an App's or a
  look's `--radius`; the looks point them at it in `visualThemes.css`, and
  Mono's lifts are `none` in `themeFamilies.css` — square and hairline, a
  popup stands on its edge in the ink. A theme's `shape.elevation: { card, float }`
  steps over its look's drawing: `none`, `hairline`, then `low` (these
  popups' fall), `mid` (Parlor's) and `high` (Lumen's), each mixed from
  `--shadow-ink`, so a theme picks a lift and a colour and never draws a
  shadow of its own geometry. The database
  browser's popups, toasts and palette take the scale's lifts, which its own
  look sets as soft two-step shadows (`workbenchLook.css`); where a lift is still
  a literal of a surface's own, a rule under
  `:where(:root:not([data-visual-theme]))` right after the surface's keeps it
  at the same specificity. `test/check-client-shape.mjs` refuses any other
  literal corner (0, `999px` and `50%` aside) or lift (a blurless stroke in a
  token's colour, such as a drop marker, aside) in the client's stylesheets.
- **Motion**: `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`,
  `--ease-in-out`, and `--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)` for a
  drawer or sheet that slides from an edge (Motion doctrine 14); `--t-hover: 120ms`, `--t-press: 140ms`,
  `--t-popover: 160ms`, `--t-panel: 200ms`, and `--t-changed: 1200ms`, the
  one fade of a row another person changed (rule 11). There is no slower token
  on purpose: chrome never earns more than 200ms, and a fade that says
  something happened elsewhere is not chrome. A theme's `motion` picks a
  pace over these five and nothing else: `house` (these), `brisk` (each a
  quarter quicker) or `still` (0ms, and a navigation's enter skipped, as
  reduced motion draws it), so a pace can quicken or silence the house's
  motion and never add to it. A transition written in the house's own
  durations reads the token, so a pace reaches it.
- **Space and text.** Two scales, on `:root` beside the colours:

  | Token | px | | Token | px |
  | --- | --- | --- | --- | --- |
  | `--space-1` | 2 | | `--text-xs` | 11 |
  | `--space-2` | 4 | | `--text-sm` | 12 |
  | `--space-3` | 8 | | `--text-base` | 13 |
  | `--space-4` | 12 | | `--text-md` | 14 |
  | `--space-5` | 16 | | `--text-lg` | 16 |
  | `--space-6` | 24 | | `--text-xl` | 20 |
  | `--space-7` | 32 | | | |
  | `--space-8` | 48 | | | |

  Between the control steps sit four halves, `--space-1h` (3px), `--space-2h` (6px), `--space-3h`
  (10px) and `--space-4h` (14px): a button's, a field's and a chip's own
  padding, which no rhythm moves; the smallest is also a caption's
  gap over its value. Every padding, margin and gap is a step, a
  half, or a semantic token over the scale: `--room-inset` (14px, a room's one
  content edge), `--page-top` (24px, 16px on a phone: the top bar to a page's first heading), `--section-seam` (40px, between a record's sections and a dashboard's rows), `--field-gap`
  (20px, between a form's fields and a record's field columns) and `--row-h`
  (an App list's row, drawn 40px at compact and at comfortable, 44px at
  spacious and under a finger, whatever the density's zoom; a view that is a
  ledger says `density: 'compact'` for the tighter row). Every text size
  is a step over `--type-k`, or a heading's role (`--type-list-title` and
  the rest). A theme's `rhythm` moves the layout steps (`--space-5` up) and
  the seam a quarter closer (`tight`) or wider (`airy`), never a control's
  own padding. `test/check-client-space.mjs` refuses a new literal; what was
  off the scale when it arrived is counted in `test/client-space.allow.json`
  and only shrinks, and a value off it on purpose says why beside it
  (`/* off-scale: … */`).

Apps may theme exactly what `defineTheme` says, and nothing else: colours by
purpose for light and dark (ground, surface, ink, accent, the meaning
colours, the chart series, the bar, the shadow's ink), a corner and an
elevation (a preset, or a step of the platform's lifts for cards and for
what floats), a face and a
title scale, a starting density, and one treatment per part from a closed
recipe menu (`packages/mistri/src/shared/themeSpec.ts`). Every recipe is one a built-in look
already wears — the built-ins are written in `defineTheme` themselves — so an
App theme can only ask for what this system already draws; a look the menu
cannot say extends the menu, it is never special-cased. Apps write no CSS. Every look
starts an App compact; comfortable zooms the page by 1.12 and spacious
by 1.24, which a 1280px desk cannot hold a wide list in (Lintel's rent roll
scrolled 213px sideways in Mono at comfortable). A person's own saved density
choice wins over any look's start. A
built-in by name with the App's `accent` (one colour, or `{ light, dark }`),
`radius` and `font` remains the short spelling for "this look, my colour".
One validator (`packages/mistri/src/shared/themeCheck.ts`) holds every theme at `mistri
check`, at `build` and at a tenant's save: text at 4.5:1 and controls at 3:1
on their effective grounds in light and dark and every palette, and adjacent
chart series at least 8 apart (OKLab ΔE×100) for protanopia and
deuteranopia and 10 to normal vision. A failure names the colour by its name
in the theme and the reason. A themed app that cannot be read is the
product's failure.

A tenant may change less than an App: its name, a logo, an accent, one of
the App's palettes or themes, a corner and a density, each only where the App
allows it (`branding.allow`). Grounds, ink and recipes are never a tenant's.

Theme, palette and color mode are separate choices. A theme owns structure,
typography and radii; its optional named palettes override colors only, each
with light and dark values. The existing light/dark pair is its Default
palette. Preferences offers Palette only when that theme has alternatives,
and remembers the choice per App and theme. An App that names its own `accent`
offers none and wears no earlier pick: its accent stays over every look's, so a
palette would recolor the main button and leave the links in the App's color.
The accent leads the charts too, and a built-in look's own series make room for
it (`chartSeparation.ts`, `seriesUnder`): never two lines of one hue.
Color mode remains Light, Dark or
System. Workbench never inherits an App palette. Palette variants must pass
the same effective-color checks as the original pair.

## Motion doctrine (after Emil Kowalski)

1. **Motion is information or it is absent.** An animation must say
   something a still frame cannot: where a popover came from, that a
   press landed, that content replaced content. Decoration — pulsing
   dots, attention-seeking loops, hover theatrics — is refused.
2. **Frequency buys subtlety.** The more often a gesture runs, the less
   it may move: keyboard navigation animates *nothing*; hover feedback
   gets 120ms of colour only; a popover, opened occasionally, may enter
   with 160ms of fade-and-settle; a panel, rarer still, 200ms. A drag is
   the one frequent gesture that moves things, because there the movement
   *is* the information: where the item will land is a gap opening
   between its neighbors (they slide by transform, `--t-press` and
   `--ease-out`), and a drop settles the copy into that gap in no more
   than 150ms. A rule drawn over unmoving rows said "here" less well, and
   a copy that vanished on release left the eye to find the item again.
   Under reduced motion the gap is there at once and the copy goes.
3. **Enter with ease-out; leave instantly.** Arriving UI decelerates
   into place (`--ease-out`); departing UI just goes — an exit
   animation makes the interface feel slower exactly when someone has
   decided to move on.
4. **Animate transform and opacity, nothing that reflows.** The one
   sanctioned exception is the tour ring, which animates position to
   *carry the eye* between stops — that is the information.
5. **Origin-aware.** A popover grows from its trigger
   (`transform-origin` at the anchor edge), because spatial continuity
   is the message.
6. **`prefers-reduced-motion: reduce` silences all of it.** Enter
   effects are declared inside `no-preference` blocks (the
   `@starting-style` pattern the peek card uses), so reduction is the
   default, not a patch.
7. **Never gate input on motion.** Nothing waits for an animation; a
   click during an enter lands on the finished state.
8. **Data does not dance.** Grids, charts and numbers paint complete.
   A live refresh swaps a finished screen for a finished screen —
   the reader sees values change, never a loading performance. A bar
   chart says the period in hand without being asked, as the plot's
   headline in the corner over its levels; a pill stands over a bar only
   while the pointer names it, since one left there at rest read as a
   tooltip that had not gone away.
9. **A navigation swaps finished screens.** Opening a record, following
   a reference, Back and Forward: the screen being left stays, as a still
   copy where it stood, while the room that replaces it is laid out
   beneath and asks for what it needs; when nothing it asked is still
   out, the copy goes and the room is there complete
   (`packages/kit/src/client/navigationHold.ts`). No empty pane, no skeleton under the
   hold, no section pushing the next one down. Past 300ms the copy is dimmed,
   still, so the wait is said without motion; past 1.5s the room is shown
   as it stands — a record page that is still arriving then keeps its
   place, out of sight, and is shown whole once complete
   (`PageRoom.tsx`, `Revealed`; after the startup veil's second too). A
   record whose row has not answered by then draws its page's anatomy in
   placeholders — the head's name and facts, the main column's and the
   aside's sections in their own shapes, from the page's definition
   (`PageSkeleton`) — inside the height it holds, and is replaced whole, so
   nothing under it moves; an empty pane read as a page that had failed. Any
   press, key or wheel ends the hold at once (rule 7).
   A step to a new place starts at its top; Back returns to where the
   reader was on that screen; a refinement keeps its scroll. A step to a
   new place taken with the pointer may enter with 160ms of opacity (from
   0.6, never from nothing) and 4px of settle, once complete; keys, Back
   and refinements animate nothing (rule 2), and reduced motion silences
   it (rule 6). There is no exit. `e2e/navigation-hold.spec.ts` reads
   every frame of list → record → related record → Back → Back at a desk
   and on a phone, and holds it to no unfinished frame and no layout shift.
10. **Five durations and one curve.** Every transition takes its time from
   `--t-hover`, `--t-press`, `--t-popover`, `--t-panel` or `--t-changed` and its curve from
   `--ease-out` (`--ease-drawer` for a drawer); none says `ease` or a number of milliseconds of its own,
   and each is declared where reduced motion silences it. The two loops
   are waits, not decoration: a placeholder's sweep and the Workbench's
   reading-a-schema dot.
11. **A change from elsewhere is said once, quietly.** A row another person
   changed (a grid's row, a card, a queue's row, a board's card) is tinted
   with `--changed-hue`, a warm amber that is no look's accent (Mono's is black,
   which tinted like a selected row), `--changed-mix` of it over
   the surface (more on a dark ground), held a moment and faded over `--t-changed` (1.2 s); a record says who
   changed it in one line; nothing moves, nothing toasts, and a list the
   reader is working in holds still behind an "N updates · Show" pill. The
   pill (`position: fixed`) and the notice over a draft (hung from the
   record's head, `position: absolute`) are out of flow: they never push
   content. While a draft is open the notice speaks for the record, and the
   "Updated" line under its head is not drawn. Reduced motion: no tint.

12. **A press lands.** A button or row answers pointer-down with `:active`
   `transform: scale(0.97)` over 100–160ms (`--t-press`) and lets go the same
   way; a keyboard activation does not animate (rule 2). Nothing presses below
   0.95, and nothing ever scales from 0: an element that appears starts from
   0.95 and opacity, never from nothing.
13. **Tooltips: the first waits, the rest are instant.** The first tooltip
   after a pause is delayed so a pointer crossing the screen does not set them
   off; while one has just been seen, the next opens at once and with no
   animation, so moving along a toolbar reads as one continuous label.
14. **Reversible state transitions; one-way entrances keyframe.** A thing that
   can be undone mid-flight (a hover tint, a toggle, a disclosure, a drawer) is
   a `transition`, which reverses from where it is; a `@keyframes` is for what
   only runs forward. A drawer or sheet slides on `--ease-drawer`, on transform
   alone. Dialogs are exempt from origin-aware motion (rule 5): they are
   modal, centred and belong to no trigger, so they fade and settle in place.
15. **Performance bans.** No `transition: all` (name the properties); no
   animated `box-shadow` (fade a pseudo-element's opacity instead); blur at
   most 20px, in a backdrop or a shadow; `will-change` only where a trace
   showed a dropped frame, and removed when the motion ends.
   `test/check-client-motion.mjs` holds the checkable half: `transition: all`,
   `ease-in`, `scale(0)`, a literal duration over 300ms and a `:hover` rule
   outside `@media (hover: hover)` fail `npm test` (a reason beside an
   exception: `/* motion-ok: … */`; the `:hover` rules older than the check
   are counted per file and only shrink).
16. **Staggered entrances are refused.** Rows, cards and tiles that arrive
   one after another, each a beat behind the last, are a performance of
   loading; data does not dance (rule 8). Everything in a screen arrives
   together.

## Mobile

A phone is a first-class room, not a squeezed desk (`e2e` runs every spec at
a desk and at 390px).

- **Three bands.** A phone is 760px and under, a tablet 761–1100px, a desk
  1101px and over, declared once beside the zoom-aware ruler
  (`packages/ui/src/internal/ruler.ts`: `PHONE_QUERY`, `TABLET_QUERY`,
  `DESK_QUERY`) and named the same in every stylesheet. A tablet is a desk
  with a thumb: an App's side menu folds to the icon rail rather than the
  phone's drawer, a record keeps its side column at 280px, a list folds its
  columns by the hide order rather than scrolling sideways, and a dashboard's
  sections stand two to a row. The other widths a stylesheet still names
  (600, 640, 720, 900px) are a component's own fits, not bands. 700px is
  neither: page-wide rules that said it left a small tablet at 744px with a
  phone's drawer under a desk's gutter, heading and figures
  (`test/stylesheet-scales.test.ts` refuses a width beside a band).

- **What stands over what** is a named level (`packages/ui/src/tokens.css`),
  in order: `--layer-sticky` (a bar rows scroll under), `--layer-float`,
  `--layer-dock` (the unsaved-changes bar), `--layer-panel` (the assistant, the
  tour), `--layer-drawer`, `--layer-dialog` (the command dialog),
  `--layer-toast` and `--layer-top` (the lightbox, a dragged row). A menu, a
  listbox and a dialog are in the browser's top layer and need none. Under 20 a
  number is a part's own order inside its box and stays a number.

- **Safe areas.** Anything fixed to an edge (a bottom bar, a sheet, a toast)
  pads by `env(safe-area-inset-*)` on that edge, and the page declares
  `viewport-fit=cover` so the insets exist.
- **Hover is gated.** Every `:hover` rule sits inside
  `@media (hover: hover) and (pointer: fine)`; a touch screen keeps a hover
  after a tap, and a tint that sticks reads as a selection. Nothing depends
  on hover to be reachable: what hover reveals is also reachable by focus and
  by a long press or a visible control on a coarse pointer.
- **16px inputs on coarse pointers.** A text field is at least 16px under
  `@media (pointer: coarse)`, because iOS zooms the page into anything
  smaller and does not zoom back (not yet verified on WebKit).
- **`touch-action`.** A control that is only pressed says
  `touch-action: manipulation` (no double-tap zoom delay) and a transparent
  tap highlight, and its press is our own `:active` (scale 0.97 unless motion
  is reduced, rule 12; a link dims); a surface that pans or draws takes
  `pan-x`/`pan-y`/`none` on purpose.
- **The keyboard resizes the page.** Every served page says
  `viewport-fit=cover` and `interactive-widget=resizes-content`: the layout
  runs under the notch and shrinks to the visible area when the keyboard opens.
- **The browser wears the theme.** The head carries `color-scheme` and a
  `theme-color` per mode from the worn theme, so the address bar and
  overscroll wear its ground. It follows the reader's system setting, not the
  in-App toggle.
- **A person's setting outranks a theme.** `prefers-contrast: more` darkens
  the muted inks, the hairlines and the focus ring;
  `prefers-reduced-transparency: reduce` makes scrims opaque. Both are in
  `packages/ui/src/preferences.css` and use `!important` on purpose: theme
  tokens are inline on the root.
- **A list row is its title and one line of values.** In an App, a record's
  row on a phone is its title, then the first three or four shown values on
  one wrapping line with no caption beside them: a status is its dot and
  word, a person their avatar and name, a date short, an amount whole. The
  captions stay in the document as each value's accessible name, visually
  hidden as a grid's header is, and the list's sheet names each field once,
  in its Filters. A row is two lines of values at most: what does not fit is
  left off whole, never cut and never scrolled, and the Table beside the
  Records says it. An empty value is not drawn (a mark with no caption says
  nothing) and the values after it close up. The Workbench keeps its captions.
- Targets are 44px on a coarse pointer (rule 8), at a tablet as on a phone:
  a row's box, a column's sort and filter, a chip's ×, a file's name — every
  visible control in a list and a record but a link inside prose
  (`e2e/touch-targets.spec.ts`). Sideways scroll is a defect (rule 10).

## Truncation

Text is cut only by this policy. **Identifying text wraps**: a record's name,
a title, a label that says which thing this is, everywhere but in a table's
row, which is one line (Standing layout rules): there the name keeps its
column and is the last to be cut. **Secondary metadata
end-truncates** with an ellipsis and carries the whole value in a `title`.
**File names, paths and ids truncate in the middle**, so the extension and
the distinguishing tail survive. **A number set in groups is a number**: a telephone number or a code of
digits stored as text is never cut and never broken at its spaces, and its
column is as wide as its widest value. **Numbers, amounts and dates are never
truncated**: the column or the figure gets the room it needs, or the layout
changes — a grid's total is a figure too, so its column is sized from the
total's words (set heavier than the rows) as well as from the rows, and its
footer cell never clips. **A list of chips shows whole chips**: the ones that
fit, then "+N" for the rest; a chip is never cut, except the one chip that is
wider than its cell, which is the only thing there to read. **In a form
nothing typed or chosen is cut short**: a label, a choice, an answer and a
review value are the reader's own words, so they wrap (`overflow-wrap:
anywhere`), and the smoke's `reflow-320` variant (320px, 2x) holds every App
page to no sideways scroll. **A column's head gives way before a value does**: where a
table's columns fit and a value is still a few pixels short, the heads wider
than their own values lend it the difference, the last first, and are cut to
their first letters with the whole label in their title. What a head lent it
does not ask back when the room is shared, and a head is sized by the padding
and the sort's arrow its look draws, so a short head ("Code") is never cut
under its own arrow (`gridSizing.ts`).

## The refusal list (after impeccable.style, kept where it applies)

The list binds the built-in looks and what the platform draws. An App's own
theme is bounded instead by its token menu and the theme contract, C1 to C13
(site `theme-contract.md`, `packages/mistri/src/server/build/themeContract.ts`): it may be
round, warm or loud where this list refuses it, so long as every promise holds,
and `check` and `grade` hold them.

Tells that read as template output, refused on sight: beige "AI"
palettes and italic serif display type; cards nested in cards (one
box, hairlines inside); everything-equal spacing (hierarchy comes from
the 40px section seam vs the 20px field gap, not from more boxes);
status chip soup (tones are earned through the display map, and an
all-info tone map says nothing — the platform infers none; in
a look a tone that carries meaning is a dot and its word, with no
container, and the rest of a vocabulary a grey dot and its word, so a
column of statuses scans as one); over-rounding
(one `--radius` and its one larger step); ghost cards; hard offset
shadows; pulsing anything; image-on-hover motion; vague headlines (a
section is titled by what it shows). Side-tab borders are refused: a
current item is a tint and the accent's ink, an underline or a fill,
never a bar down its side (the `strip` board's stripe says a card's
meaning, not that it is current: Lumen's exceptions; so does the 2px edge
in its tone on a conversation's tinted message, an internal note).

**Workshop's exceptions.** Workshop is the desk as a workbench, ported
from a field report's theme the maintainer chose as the default, and since
1.0.0-rc.18 it frames the work rather than printing it: warm paper around
white working surfaces, ink-black type and one hue that means "act on
this". It takes three departures from this list for itself alone. Warm
paper (where the list refuses beige palettes), on its frame only: the top
bar, the menu and one band behind a page's head (`header: 'band'`: a
list's title, tabs and filters, a record's trail, name and facts), so a
room reads as a sheet clipped to a board; the ground under the work is
near-white and rows, fields and cards are white. A faint grain behind the
menu (the `grain` pattern, the one built-in pattern). And a condensed bold
for titles, in sentence case, a page's sections, a stat's figures, with tabular digits,
and for the App's name, the one word it sets in capitals (the brand's
stamp, over the menu it heads). It is the look's voice, so it is large where it
speaks: a title at 34px, a figure at 40px, a section at 19px. Tabs, column heads and labels are Barlow
in sentence case, the labels a step under the base in the semibold and the
muted ink, so a value is the darkest word in a table or a record. It stands
on hairlines and one divided strip of figures (`rules: 'hairline'`,
`stat: 'divided'`). Everything else holds: fills and
selection are the ink, and nothing is tinted but the menu's current entry.
The hue is one restrained accent that reaches only the marks a reader takes
for the brand color: the primary verb's fill (its words the ink, as a
hazard tag prints them, edged in the ink, `buttons: 'keyed'`; the look's
one idea), links and the current tab's rule, a 3px marker beside the menu's
current entry (`nav: 'slot'`: the entry is a soft tint of the menu's ink,
by day and by night, and the marker stands beside it on the menu's ground,
like a tool's slot on a pegboard, never as a fill), the focus ring, a
checked box and a chart's first series. A filter not yet asked for is a key
on a solid edge (`filters: 'solid'`), not a dashed place; corners are 2px;
nothing floats. Its palettes keep this rule: a palette's hue takes the
orange's place on those marks and nothing else. (Workshop first drew links,
the current tab and the menu's mark in the ink too, so that the primary
verb was a page's only color; on most screens that hid the palette
altogether, and fourteen palettes a reader could not see were not a choice.
The maintainer chose to let the palette show, 2026-10-27. Until rc.18 the
paper lay under the work as well, titles, section heads, tabs and column
heads were condensed capitals under 2px ink rules, and the current entry
was an ink block, a cream block by night and the brightest thing on a dark
screen; a design review read it as a print template rather than a work
tool, and the maintainer moved the paper to the frame and the capitals to
the brand, 2026-11-06.)

**How the looks lay a page out.** Beyond their dress, the looks differ in how a page is held: Workshop is one ruled strip on
an open page, Lumen one open sheet where only what is picked or moved is boxed, Mono a poster of one face under ink rules, Ledger a tight open sheet whose
rows are banded and whose figures close with a double rule, Atelier one sheet of paper with no boxes, Graphite tight white cards on a grey
pane, Gallery linen mounts on a white wall, Parlor white tiles on a peach page, its menu one of them, Signal hairline cards on a dotted pane, Porcelain a white
plate on a cobalt glaze, Storefront square cards on a hairline. A look's
`rhythm` and its `blocks` say it; `test/theme-spec.test.ts` holds each look to its own.

**A printed page** (`fields: 'rail'` with `rules: 'ink'`, `themeFamilies.css`; Mono and Atelier). These two said they
drew no boxes and then boxed whatever the shared structure did: a board's lanes and cards, a New form, a phone's list,
the reader's settings, Mono's workflow. The rule is now one block of one sheet: what would be a box is a run of entries
under a rule in the ink, parted by hairlines, at every width. A control keeps its edge (WCAG 1.4.11), and a card that is
dragged is still outlined where it lands. The two differ in what is printed: Mono is one sans, bold and tight, in black;
Atelier a book serif on warm paper with one second ink.

**Parlor's and Porcelain's exceptions.** Parlor is a page of tiles: the ground is peach and each thing on it is white,
so a tile takes the panel's surface where a tile elsewhere is a well in the tint (`pane: 'edge'`, `--tile-ground`), the
hue's wash at the head of the page is left off (blue over peach is grey), and its menu stands off the window's edge as a
tile does. Porcelain takes its colour in the frame and the ink, where the list asks for neutrals: a deep cobalt menu
round a white plate, and one blue for words, hairlines and washes in place of grey. Its menu is darker by night, so that
it is never the brightest thing on the screen, and a palette leaves both alone.

**Blocks as panels** (`section: 'panel'`, `sageLook.css`, which keeps the name of the retired look it was drawn for). A
record's editing group is one panel when it has its row to itself: sections sharing a row are dressed alike. Summaries,
headlines, facts and the supporting rail stay on the ground, with fine rules between related facts, and so do a dashboard's
supporting lists. A table is never one: a list, a related tab and a dashboard's list are rows on their ground, because boxed,
a record page was a stack of cards.

**Ledger's exceptions.** Ledger is a bookkeeper's desk, ported from a field
report's theme (it began as a Lumen with a stylesheet). Four things make it a
ledger, and it has no others. *Figures in a monospace*: an amount, a date and an
id in a column, and a stat's figure, are IBM Plex Mono (shipped with the look's
own sheet) so they line up down a page; a name, a status, a heading, a column's
head and a phrase beside a figure ("8 in all") are Inter in sentence case.
*Rows on a band*: every other row stands on `band`, a step off the paper and
fainter than the raised ground, so an amount is followed across, and no hairline
is drawn under it as well. *A double rule* (`rules: 'double'`, the one recipe
Ledger adds: `rules.head` at 3px, in `ledgerLook.css`) under a table's heads,
under its totals and under a dashboard's figures, which stand in one open strip
parted by hairlines, the first on the page's edge: as a ledger closes a total,
so nothing that is not one wears it. *The book's cover*: a dark green menu with a
gilt mark for the current entry. In a side-placed App the pane's bar is that
cover too: it is given the menu's ground and ink under the page's own role names
(`brandLook.css`), so the trail, the search's well and the keys follow without a
rule each. The paper is tinted green (where the list refuses beige palettes) and
plain. Sections lie open under a rule and a record's side groups are captioned
between hairlines (`blocks: 'ruled'`), corners are 0 and 2px, and nothing floats.
It had graph paper under everything, names, labels and headings in the monospace
and a box in the strong line round every section, and a page of names read as a
printout. One hue — a deep ledger green, the **Emerald** palette as the book
draws it — is the accent's fill and its words, links, the ring, the rules and the
first series; by night the cover goes near-black green and the hue a mint that
reads on it. A palette moves that hue and leaves the paper and the cover the
book's own. Nothing here is open to another look or to an App's tokens.

**Gallery's exceptions.** Gallery is a gallery wall, and everything in it is
either a picture on the wall or a mount for words. The wall is white. A picture
hangs on it with no box, no rule and no lift, its corner its own and its words
under its left edge as a label stands under a print (`cards: 'open'`); the space
between two pictures does the work a box did, so their gaps are a step wider
than a boxed card's. What is written down (a section, a record's facts, a
board's lane, the menu) is on warm linen with no edge (`shape.border.panel:
'0px'`): the fill is the edge, and a line round it was the same thing said
twice. A card on a linen lane is white, so the thing picked up is the lightest.
Words are the book serif where they name something and the sans everywhere else,
in sentence case throughout: there are no capitals, so a caption never competes
with the picture over it. The accent is the one primary button's, a link's and
the current tab's. Storefront is its opposite on purpose, a shop and not a wall:
square boxes on a hairline, tracked capitals, a monochrome primary.

**Atelier's and Graphite's exceptions.** Two looks that differ in
what things are, not only in colour, each the menu's values and nothing else.
Atelier is a printed page: warm paper (a ground the list refuses), the machine's book serif for a page's name, its sections, its headings and a
figure (no face is shipped: the serif is the reader's own, and a title in
Georgia is still that page), a column's heads and a figure's label quiet in sentence case
(capitals over capitals read as a form, not a page), a table's head
row over the one rule in the ink, a list's row opened by its underlined name
while what it refers to reads as text (`links: 'name'`), the menu's current
entry shaded in the ink (`nav.current`, a colour it names), the pane's bar on a hairline, a page's name large on the paper with no band
behind it (`header: 'plain'`, a list's name at its `heading` role's 28px), and
nothing boxed. Its one primary button is the ink wherever it stands; a
dashboard's figures and a record's are the serif, open with no box and no rule
(`stat: 'plain'`: four ink rules over four figures were the heaviest thing on a
list); and a date, a
telephone number and an amount in a table are the text's own face with their
digits a column wide, since it names no figures face.
A palette is the page's second ink: the paper stays warm under every one, and
what is chosen sits on that hue's wash over it. Graphite is an instrument: white cards on a cool-grey pane
(`parts.ground`, the page's own ground) beside a near-black menu, by day and by
night, so what holds the work is the lightest thing on the screen. It has one
signal lamp, the hue, and a thing is lit only when it is that lamp: a link, the
current entry's marker, the current step of a workflow, the focus ring, the first
series. A status is a dot and its word, a lane its name on a faint tray, a chart a
line; tinted pills, solid lane tags, a stripe on every card and a gradient under
every series were five more lights, and none of them was a signal. The machine's
monospace is for what an instrument engraves, in tracked capitals: a column's
head, a figure's label, a card's field names. A title, a section's name and every
figure are the sans, digits a column wide. What is chosen is a key lifted out of
its sunken track, a record's tab and a dashboard's window alike (`current:
'lifted'`), and says what it opens in sentence case; rows tint under the pointer.
A list's heads stand on a band a step off the card, a row's height; a strip of
figures is one card ruled into cells, and so are the figures a record leads with,
at a desk and on a phone; a queue and a phone's summaries are the list's card too.
Its one primary is the ink, on the page and in a dialog; the bar is the menu's
ground (`bar: 'dark'`), so its trail, its search and its keys are drawn on that
ground. Its greys are its own under every palette.

**Things as tiles** (`tilesLook.css`, fetched where a theme picks one). Four values draw a thing as a tile of its own:
a menu standing off the window's edge (`nav: 'float'`), tabs in a sunken track (`tabs: 'lifted'`, which Graphite wears), a
figure as a well in the page's tint (`stat: 'bento'`) and a list as one soft tile with its rows ruled apart by hairlines
(`table: 'rows'`). The last is the one place a table is boxed, so only a list room's own grid, a queue and a phone's
summaries are that tile; a record's own lists are few rows and each row is a tile under plain head words, and a dashboard's
table, in a panel already, stays open. No built-in wears the other three: they are an App theme's to pick, like any other
value on the menu.

**Lumen's signature.** A flat look in one ink reads as nobody's, so the accent has a few fixed places beside the
primary verb, the current tab and a link, and nowhere else: the App's mark (in the menu and on the door), the count
beside a list's title (the accent's ink on its wash), the meter. The pane stands a hair off the
shell on a hairline and the control's shadow; a strip's figure is the heaviest thing in its tile (tightened);
titles are tightened a step; and the sign-in form is a panel on the shell's ground, so a brand's tint is the first
thing seen (lumenLook.css). With a theme's `brand` the shell's neutrals lean to the same hue (docs/theming.md).

**Lumen's exceptions.** Lumen is calm and crisp: one white sheet beside a cool,
faintly tinted menu, one confident accent, and nothing lifted but what floats.
Its page holds one thought per screen. *One sheet.* A section, a list, a record's
fields and a page's form lie open on the page, parted by space and by one hairline
(the look's 1px, not the ink's 2px rule), and what stands on "the ground" inside
the page stands on that sheet: `--ground` is the surface there. A box is kept for
what is picked or moved, and there are three: a dashboard's figure, which opens
its list; a record's row of figures, the one panel on it; a board's card. Each is a
hairline with a control's fall under it; a menu, a popover, a drawer and a
dialog carry the deeper layered shadow (`--shadow-pop`, `--shadow-panel`, never a
hard offset). It was a page of cards until 1.24: every section, field group,
table and figure in a frame of its own under one shadow, with an icon in a
coloured circle on each figure in the order they came, so nothing on a page came
first. *Colour is a meaning.* A status is a dot in its tone and its word in the ink;
a word takes its tone only when it asks for something (a warning, a danger). A
worklist's mark is its glyph in its tone, with no tile behind it. A board's lane is
a faint tray with no edge, headed by its mark, its name and its count, and a card
says its category as a dot and its word; no card has a bar. By night the
tray sinks under the page and the card is the lighter thing. A chart is its lines on a
fine grid. *A record* reads down: its facts in columns of caption over value with no
bar beside them, its workflow a line across the page, its figures, its lists; the
side column is groups under a hairline, a caption at the left of each row and
its value at the right, and the way to another record is a link. *The menu*
marks the current room with one soft pill of the accent's tint, and parts its
groups by space, their names small and quiet. *A phone* gets the page and not a
column of cards: a list is rows from edge to edge under hairlines, the search leads
its row, and a figure's label takes only the lines it needs. *Radius 6*: a
control's and a field's corner, with the panel's one larger step. Everything
else holds: one primary action filled in the ink, Lumen's primary-action color,
on every surface that draws one (Standing layout rules), the accent (a confident
blue) kept for tabs underlined in it and the current room, Inter shipped with the
look's own sheet (Faces), no motion beyond the house's. Lumen's blue is the
**Cobalt** palette; every other palette (Palettes) changes only the accent's
family (the tab underline, the link and current room, the soft tint, the focus
ring and the lead chart hue), each checked for contrast and chart separation
light and dark like Cobalt.

*What Lumen used to wear stays on the menu.* `section`, `fields` and `table:
'card'` are Graphite's; `stat: 'icon'`, `status: 'pill-dot'`, `chart: 'gradient'` and
`board: 'strip'` are any App theme's to pick; each is one value,
so the departure travels as a whole or not at all. Under them a section and a
field group stand in a bordered card, a figure is led by its icon in a tinted
circle, a toned status is its dot and its word on a tint of its tone, and a series is a line
with a gradient of its own hue fading under it. *The strip board's stripe*:
a lane is headed by a strip in its state's tint (grey for a value that says
nothing), and a card with a category says its colour as a dot before its
word on the card's line, so the colour never stands without a key, and
carries a bar at its left in that colour: a rounded bar inset from the
card's edge, never the edge itself, and a mark of what the card is, never of
what is current. A card with no category has no bar: its lane's tone is said
once, on the strip.

The references' other markup is the App's to ask for, each a block of its own that
every look draws plainly, and Lumen dresses only through its recipes.
*The banner* (`banner: 'gradient'`): a note an App marks `variant:
'banner'` stands on a soft wash from the accent toward the second
series, no rule round it, its eyebrow a small tinted tag, and its one
action filled in the ink rather than the accent — on a tinted ground an
accent button reads as one more tint. *Step cards* (`steps: 'tinted'`):
a breakdown's steps each stand on a 5% tint of their tone (the accent's
where none is said) with a deeper edge and a tinted rounded mark. The
avatar stacks, a donut's total, a board card's category and footer facts
and the nav dot are drawn alike in every look
(tokens only), so they are not exceptions. One thing is the same
everywhere and on purpose: a QR code is near-black on white with its
quiet zone, in every look and by night, because an inverted code is
one many scanners refuse (its colors are a scanning requirement, so they
live in the kit and no look may change them). It fits its container
between 128 and 208 pixels and prints nothing under it: the value is its
accessible name and tooltip. A signature pad is the same: dark ink on white paper in
every look, so the picture it keeps reads on whatever page shows it.

## Standing layout rules

- **One column discipline**: every room runs full width with the list
  view's gutters; navigation never jumps the content edge.
- **Full rooms, capped measures**: field grids stop at 100rem,
  breakdown bars and donut legends at 46rem, prose at 70rem — the room
  keeps its width, the content keeps its shape.
  Dashboard guidance paragraphs use a tighter 70ch measure so short explanatory
  notes remain easy to read on wide screens; so does a field's hint, which
  under a field in a wide room stood as one line of 150 characters.
- **Gutters are symmetric** (the grid stops 14px short of both edges),
  and the top-bar shell adds 22px of pane air where the sidebar used
  to soften the left.
- **A room has one content edge**, `--room-inset` inside the pane's gutter:
  the crumbs' words, a list's controls and rows, a board's first lane, a
  calendar and a record start on it (the app smoke run measures it). On a
  phone every App's pane keeps the same 4px gutter, whichever menu it wears,
  so the gutter and the inset never stack.
- **A page's head is one of three forms** (`DashHead.tsx`): the full head
  (title, star, intro), `head: 'compact'` (the title at a list's size on one
  line with its verbs, no intro) and `head: false` (the page draws its own,
  as an h2 or smaller). Whichever, the room has exactly one h1 and it is the
  label the crumbs, the document title and the palette say.
- **A command ends in one outcome view** (`CommandOutcome.tsx`): a dot and
  its word in the state's tone (done good, pending info, refused critical,
  unknown warning; sending and checking muted), the App's words in the ink,
  never tinted, and the way on in muted ink. A refusal always says what to
  do next; a lost answer always offers a check that reads the receipt
  before anything is sent twice.
- **Two choices of one name get a second line** (`referenceSubline.ts`):
  under the name in muted ink at `--text-sm`, drawn only where names
  collide unless the App's display asked for it; a chip says it after a
  middle dot. One rule for pickers, chips and aside cards.
- **A menu past a dozen places ends in "All pages"**, the Directory: one
  measure (48rem), a filter box that keeps focus, the menu's groups as
  small-caps headings, each place a row of its mark, its name and its kind
  in muted ink. The lit row is the palette's tint; arrows and Enter work
  from the box. A menu of twelve or fewer gets none.
- **Nothing moves once it is drawn.** A first page is revealed finished,
  as a navigation is (Motion, rule 9): boot keeps the startup veil up until
  the room is quiet — nothing asked still out, no read running, nothing
  being drawn — a second at most (`startupHold.ts`), and a tenant's chosen
  workspace is revealed the same way. What still arrives late holds its
  place: a count keeps two digits' room, Export its button's width beside
  New, a metric its figure's height (a bar at the figure's size, never "…"), a
  chart its plot's room, a breakdown a row per group it expects, a record's
  facts their line and its verbs their row. A place says empty, refused and
  broken in one block (`Notes.tsx`): a mark, one sentence, at most one action
  under it; a list's tab with nothing under it says so by its noun and the
  tab's word, and only a search or filter past the tab is "No matches" with
  Clear. An App's list keeps its room through a sort or a page
  turn, as the Workbench's table does. Motion never hides a shift.
  `test/built-client-vitals.mjs` measures CLS, LCP and INP on the build and
  holds each to a budget tighter than Google's "good".
- The page never scrolls sideways, and neither does a card, a section, a
  related list or a dashboard's table. **A row is one line and so is a head:
  nothing in a table wraps.** A table is fitted in this order, each
  step taken only where the one before still runs past its room
  (`gridSizing.ts`): everything whole on one line; a head wider than what
  its column draws cut to its values' width ("Listed online" over a tick is
  the head to cut, not a name three columns away), the last first, its whole
  label in its sort's title; the secondary text given
  way to a floor of about ten characters, the last column first, cut with an
  ellipsis and its whole value on hover, while a figure, a date, a chip and
  the row's name keep their width; then the columns that still do not fit
  folded, muted and a size down, under the row's name (or the widest text
  column where the name is a short key) as a detail line (an App's list): a
  folded row is two lines, so the name over the fold wraps whole rather than
  being cut. An
  embedded grid leaves a column out before it cuts one. A
  dashboard's matrix folds each row into labelled cells, and a strip of
  windows or a board's groups wraps. A row whose job is to scroll — a
  board's lanes, a phone's workflow steps, a heat map past its cells' floor —
  says so with `data-scrolls`; the smoke run
  (`scripts/visual-matrix.mjs --smoke`) fails on any other box that scrolls.
- **An App's command palette is a list in groups, not a flat one.** Its rows
  stand under quiet 11px headings — Recent, Pages, Create, Records, with the
  menu's few commands between Create and Records — and each row is the mark
  its room, line or table wears in the menu, its name, and a line that says
  what it opens ("Page · Leasing"); the kind is words, never an all-caps
  badge. Recent is where the reader just was in this session, held in memory
  and forgotten with the session (a reload forgets it too: a record's name is
  the reader's data); it shows before they type and gives way to
  ranked groups once they do. Pages are the menu whole while it is eight or
  fewer, a first five past that so Create stays on the first screen. A create
  row says the verb its menu says: "New
  lease" for a list, the command's own words ("Post this month's rent") for
  a form; where the App declares no New menu, each table its lists show
  offers its "New visit", once, where the reader may add to it. A 28px footer names the keys (↑↓ ↵ esc). The list is one height
  whatever it holds, so typing never resizes the box. The Workbench keeps its
  flat list and its badges.
- **A strip of tabs fits its row; it never scrolls.** A record's tabs and a
  list's tabs (with its saved views) stay one row of whole, nonshrinking
  labels with an inset focus ring, and the tabs past the row's end go under
  a More at its end, as a record's verbs do (`useTabFold.ts`). The chosen tab
  is always drawn in the row, in its order, the ones before it giving way; a
  tab reached by the keyboard is drawn before it is focused. The fold is
  decided before the first paint and again before the paint after any size
  changes, so no tab is seen in one place and then another. A strip that
  scrolled hid that there was more: A tenant App's ran 648px in a 627px room at a
  desk, and past a phone's edge.
- **The App's own panes draw no scroll bar.** The content pane, the list's
  control strip, every dialog, the navigation rail and a
  record's feeds and side panel hide theirs; popups and listboxes keep theirs. CSS cannot ask
  for "only while scrolling" — whether a bar fades or stands there is the
  operating system's setting, and a mouse attached to a Mac makes it
  permanent — so the choice is a bar that is always drawn or none, and a
  track standing between two panes at all times reads as a divider that means
  nothing. The window's own bar stays the platform's, so a page that scrolls
  as a whole still says so. The cost, stated plainly: on a desk where bars are
  permanent, these panes no longer advertise that there is more below.
- **One scroll container per room.** The content pane is the room's scroll
  container; lists paginate rather than growing a second one, and drawers
  and modals scroll inside themselves with focus trapped. Never two
  same-axis scrollbars in one room: a room with two vertical scroll
  containers fails grade as `double-scroll`. A list pane whose job is to
  scroll is the deliberate exception, and says so with `data-scrolls`, as a
  board's lanes and a heat map past its cells' floor do.
- **A table wider than its room fades at the edge that has more.** A list is
  sized to its room first (`gridSizing.ts` measures the heads as they are
  drawn, and the menu caret reserves nothing). An App's head may wrap to two
  lines, at its words and never inside one, before its column widens: where
  the heads set whole would run past the room their floor is the label's
  two-line width, the head and its row grow by a line, and a table whose
  heads fit whole keeps them on one. Where the columns still
  cannot fit, the wrap draws a 24px mask-fade over the side with columns past
  it (`data-more`, `useStickyHead.ts`). With no scroll bar this is mandatory,
  not a flourish: a column must never be cut off without saying so. It is a
  mask, so it moves nothing and takes no room.
- **A head stands on its values' edge, and a row's words on one line.** Left or
  right, in every look: a head's inset is its cell's, said once, and a status
  or a coloured figure in a row sits on the row's baseline; only a pill is
  centred (`e2e/row-alignment.spec.ts`).
- **A table on a band stands in from it.** A record's table whose look gives it
  a surface or stripes its rows (`table: 'card'`, `'banded'`) insets its first
  and last cells by 14px, as the list's room does; an open one starts flush:
- **A table starts on its section's heading.** Inside a page or dashboard
  section the first cell has no leading padding, so its text and the rules
  under the rows both begin on the heading's line, as a room's own grid
  does; a section that is a box keeps the inset the box gives. The wrap
  used to reach 14px past the content edge instead, which put the text on
  the line and every rule left of it.
- Apps may opt into a centered `shell.width` (`wide` or `narrow`) and symmetric
  `shell.gutter` spacing. Omitted settings preserve the full-room default.
  Optional `shell.headerWidth: 'content'` aligns the brand and header controls
  with that width and gutter on desktop and phones. The header's background
  and border stay full width; omitted/`full` preserves existing header spacing.
  Menu, search, the trail and visible page headings may be suppressed by
  the App shell; headings retain their accessible name. A list may hide its
  filter form independently of its view tabs and active-query chips.
- A dashboard's `aside` holds supporting sections in an independent column.
  Main work does not wait for a taller context panel before continuing. Both
  columns use the ordinary section components, with the same access rules;
  on narrow screens the supporting content follows the main work.
- A list may draw its filters as a rail beside the rows (`filterBar: 'rail'`):
  a column of at most 15rem behind one hairline, facets divided by hairlines,
  never boxed; counts in the faint ink with tabular figures, blank until known.
  It stands beside the rows as they scroll while it fits the room, and scrolls
  with them where it is taller: it has no scroll of its own, which was a
  second scroller in the room whose last facet sat under the window's edge.
  On a phone the rail is a sheet over the list that applies on one button.
  Beside the rows the chips that say the selection head the results, with the
  Sort and one Clear all; the rail carries no second one.
- Otherwise a list's filters are controls, not a form: one search box on the
  name column — the only field in the row, so the only 3:1 edge — then a quiet
  "Status" per filter the view declares, its name before a drawn caret (every
  menu's, never a typed ▾, which is a triangle in some faces) on a quiet
  solid edge, opening the rail's picker for that column in a popover (a
  checklist, Min/Max, date presets; a reference is a typeahead). A + before
  the name on a dashed edge read as "add a building", or as a place left
  empty, to people meeting a list for the first time (two cold reviews), so
  no look draws either. What is applied is said as chips in the same row,
  each in its filter's place and under its filter's label: "Building: Alder
  Court ×", the × in the box the caret stood in, so setting a filter adds the
  value's width and moves nothing before it; several values are the first
  and a count ("Building: Alder Court +2"), a range or a date the phrase
  ("Rent: up to $1,500"), a flag "Listed: Yes". The label is never cut; the
  value is cut at 22ch, and the whole phrase is the chip's title and its
  accessible name. A filter never changes place, set or not. A row too
  narrow folds its last filters, set ones too, behind "More filters", which
  counts the set ones it holds; the row never takes a second line, so the
  table does not move. A chip opens its picker again, its × or Backspace
  removes it, and two or more earn one Clear all. A picker edits
  a draft and applies on one button that says what it will show; a flag's "+"
  is one gesture. On a phone the pickers are the rail's sheet behind one
  Filters button with the active count. The bar is one row under the tabs' row
  and neither scrolls; selecting a longer value never pushes the results down
  a second row. On a
  desk the "+" filters not yet asked for give way from the end, before the row
  would run past the room, into one "+ Filter" that opens every picker in the
  sheet; a chip never gives way.
- An App says a condition in words wherever it shows one — a chip, a facet's
  note, the column menu's Clear filter, the empty list, a saved view's first
  name: the column's label, the display rule's word for a value, the
  catalog's connectives ("Status is not Done", "Rent from $1,000", "Owner is
  Dana Ward or Sam Reyes"). Never the query language, a physical column name
  or an operator symbol; a masked value is the mask, and a column the reader
  is not served is "Another condition". The address and the Workbench keep
  the language (`components/conditionWords.ts`).
- An App list's column menu has at most five entries and no query language:
  the two sorts worded by what the column holds (A → Z, Low → high, Oldest
  first; a flag, and a vocabulary its database orders as declared (an enum
  type), names its ends — No → Yes, New → Lost; a vocabulary over text says
  A → Z, which is the order it gets; a reference sorts by the name it is
  drawn by), an entry that repeats
  the current order dropped; one "Filter…" that opens the rail's facet for the
  column in a popover, or, beside a rail that shows the column, moves the
  focus to that facet; "Clear filter" while the column is narrowed; "Pin
  column" last, set apart, in the dimmer ink. Every facet, in the rail and in
  a popover, keeps its rarer conditions (starts with, a pattern, empty, not
  empty) behind one quiet "More conditions". The Workbench keeps its power
  menu: every condition, sampled values, the language beside each entry.
- The sidebar menu filter is opt-in in Apps (`shell.menuSearch: true`),
  independent of global search; Workbench keeps its table filter.
- Menu icons are marks, not decoration: one Phosphor outline per entry
  (15px in compact navigation, the 18px UI icon role in comfortable navigation),
  in the dim ink until the entry is current, drawn only where an App declares
  one — never a color per entry, never an icon an App did not ask for. A
  popup menu is all icons or none: where one line has a mark, a line without
  keeps an empty slot of the mark's width, so every label starts on one line
  (the More menu's tick column is the same rule). The
  icon rail (default when an App side menu folds; `shell.rail: false` opts out)
  is 56px wide: marks alone,
  an initial in a hairline square for an entry without one, group headings as
  hairlines. In Apps the fold button lives in the sidebar footer, centered in
  the folded rail; Workbench keeps its sidebar control. The words stay each entry's
  accessible name and appear on hover. At a tablet (761–1100px) an App's side
  menu starts folded to the rail; its fold button opens the full menu for the
  visit and is not remembered as a desk's preference.
- Every sidebar group folds through its heading button, the top level's too. A
  footer group's heading stays at the foot, under its rows, so it opens upward
  and the heading a reader pressed does not move. Groups start open and remember a reader's choice per App and
  connection using their authored IDs. The active destination's ancestors,
  matching menu-filter results and the icon rail always reveal their entries.
  Folding updates the keyboard's row model as well as the rendered list; it
  never leaves invisible destinations in the arrow order. Groups open and close
  immediately, without height animation.
- Apps with sidebar navigation use a modal left drawer on phones (760px and under). The menu
  trigger shares the main header row; the drawer carries navigation and workspace
  identity, dismisses on selection, Escape or backdrop click, and returns focus
  to its trigger. Under the rooms it ends with the reader's own two rows, Settings
  and "Account and sign out", each a press of the bar's own control: on a phone the
  bar's gear and initials are marks with no words, and the way out is looked for
  in the menu. Desktop sidebar collapse preferences remain independent.
- *The default (`shell.header: 'sidebar'`, rc.18):* **a side-placed App
  draws no bar across the window; the room is a pane with a bar of its own.**
  At a desk the sidebar runs the window's full height, 240px: its head a row
  of the App's mark (an icon in a 24px tile of the menu's ink) and name with
  New as a 28px quiet plus; the groups as above, their headings in sentence
  case; its foot the workspace identity alone. A room's row is 32px with a
  16px mark and 2px between rooms in every look: a look says how the current
  room is marked, never how tall a room is (the roomier menu an App asks for
  keeps 46px). **The room is a pane on
  the menu's ground**: inset 8px from the window's edge on the three sides the
  menu is not, a hairline round it and corners four pixels rounder than a
  control's, so the menu reads as the frame and the room as the thing that
  changes; the menu draws no edge of its own beside the pane's. A theme whose
  room should meet the window says `recipes.pane: 'edge'`: the room runs to the
  right and bottom edges, square and unlifted, one hairline between it and the
  menu. **The pane's
  bar** is its head, 52px over a rule (in the ink where the look rules in
  ink): the menu's toggle first (a 32px key, its mark on the room's left
  edge; ⌘B does the same, and the menu's foot has no Collapse row), then
  where the reader is (the menu's group, then the room, said to the eye
  only), then what is the same in every room at its far end: a 32px search
  field showing ⌘K, the bell with its unread count as a badge on its corner
  (like the settings key beside it, no box until it is pointed at: one of two
  neighbours boxed reads as another kind of control),
  a key to the settings page, and the account as its disc. The settings key
  is a link to a page, not a second menu beside the account's. They stood in
  the sidebar, at its head and its foot, and the menu was three things. Each room's own head
  row (the trail, or the title, then the verbs) is the pane's first line, at
  least 52px. The bar's recipe (`recipes.bar`: ruled, dark) dresses the
  sidebar's head. Folding leaves the rail with the mark and New still in it,
  so `'sidebar'` refuses `rail: false` (an App that says `rail: false` and no
  header keeps the bar); the top placement, a phone, public pages and sign-in
  keep the bar, and `header: 'bar'` is the opt-out.
  The parts are moved, never drawn twice (`sidebarShell.js`), and nothing
  moves within a session.
- A record's layout answers to the room it is drawn in, not the window: a
  peek, a side panel or a split detail is a container, and its record stacks
  as a narrow screen would.
- The trail is drawn where it says something (`shell.breadcrumbs`). A room
  opened from the menu (a list, a dashboard, a form, a page) has no bar over
  it by default: the menu already says where the reader is, and a bar reading
  "⌂ › Leads" over a list headed Leads was chrome. The bar appears once the
  walk goes deeper (a record, a related list, a record's tab) and starts at
  the first room's name, with no house: the logo and the menu are the way
  home. Whether it is drawn is read from the walk in the render that draws the
  room, never after the paint. An App that wants the whole trail says `true`.
- Under a sidebar shell the steps stand in the pane's own bar, where the
  room's name stood ("Leasing / Leases"), each a way back; the room draws no
  second bar. A row under it that said "Leases" again, a few pixels in, was
  the first thing on every record. The record's verbs then stand on its
  title's line, level with the name they act on, and once that line has
  scrolled away the name and the verbs come back on one bar at the top of the
  pane, which takes no height of its own. An App that asks for the whole
  trail, and the top placement, keep the bar over the room.
- A record has one way back. Under a trail the trail is it: at a desk the bar
  draws no Back (its first room is a step away, and so is the browser's), and
  the head's kind label is not drawn over the name, since the trail already
  says what the room is and "Booking" over "Avery Brooks" under "Bookings ›
  Avery Brooks" said it three times; the label stays for a screen reader. On
  a phone the bar is one button, first in the row, a thumb tall, named for the
  room it goes to ("‹ Leases"): the steps beside a Back said that room twice. Both are decided in the render (a class, a media query), so nothing
  moves when the bar fills.
- An App list names itself in one row: title, match count and star, then its
  verbs at the row's end, one family in one order: Views (the saved views,
  Save view and Rename view, where the list keeps them), Export, Import, then
  New, the primary one, last. The first three are a mark and a word. Under
  it the tabs take a row of their own on a rule, and under them the bar that
  refines the rows: the search first, the filters as chips after it, and the
  list's own controls (Columns, the layout) at its end. Columns is the
  reader's choice of which of the view's columns to draw, kept in their
  browser per view and never in the address: the first column, which a row is
  known by, always stays. Under a
  bar that row is the bar (the title after the trail); with no bar it is the
  list's own heading row, holding the same things in the same order. A band
  of heading over a table is space a reader scrolls past on every visit. An
  embedded list keeps its plain heading row. The bar is one height in every
  room, a control's. On a phone the tools are marks (Import is its upload
  arrow, still named Import), so the title, New and ⋯ keep the one line rather
  than pushing the tools under it.
- App record pages show the selected layout name without a layout switcher or
  Copy layout action. Layout authoring stays in Workbench; business tabs, fields
  and commands keep their existing behavior.
- A queue’s optional facts keep compact captions visible beside their values:
  a pay date, an employee count and an end date should not require guessing.
  They wrap within the row, omit empty values and use ordinary column display
  rules; they add no boxes or independent color meanings. A queue row is
  compact: the title and its badge share one line, the lines and facts run on
  one wrapping line under it — a fact wraps whole, never its caption from its
  value — and the action waits at the row's end, dropping under the row (left-aligned)
  on a phone and wherever the queue itself is narrower than 22rem. A queue fits half a dashboard.
- A calendar's range is one bar across the days it spans, in the first day's
  cell, reaching over the rest above them and continued on the next week's
  row; it is square where it runs on and rounded where it starts or ends. Each
  week lays its records in lanes, and every card of a calendar is one of two
  heights, so a bar keeps its lane across days whose cards say less. A status
  on a card is a dot and its word; a date under the title carries its caption,
  because a bare date on a calendar reads as the record's own day. The
  month's dates are in the text's ink; the days of the months either side
  stand a step back, on a ground with a trace of the ink in it and in the
  muted ink, and the first of a month names it ("Oct 1"), so the trailing
  days say whose they are.
- A calendar's backdrop is a tint of the day cells a span covers — its tone
  at 9% over the surface, never a bar of its own — so it adds no height and
  the cards stay in front of it. Its label sits in the date's line, beside the
  day number, where it starts and on a week's first day; it is a link only
  where its record can open, and plain words elsewhere.
- A conversation's other side (`side`) is a message set against the far
  edge on the second surface, at most four fifths of the width, square like
  every message, its avatar on its own edge. No tails and no bubble colours:
  the side and the surface say who spoke. An author's run says the name once;
  the time stays on every row. On a phone every row takes the width.
- In a dashboard's aside a list is names, not a table: the name whole and
  wrapping, a quiet line under it, a value at the row's end, rows parted by
  hairlines, the row the record's link. A grid there cut its names short.
  In the main column a plain `rows` of one to three named columns that
  lead with the record's own name is the same names as a worklist: the
  section's mark in a soft tile before each row, the value in the text's
  ink (and its own tone) at the end, and a caret that says the row opens.
  The tile wears the row's alarm — the strongest `bad` or `warn` any of the
  record's toned columns says for it, in that tone's ink on a wash of it —
  and is the quiet neutral otherwise; it is never the accent, which would
  speak for the colour (fine under a green brand, a warning under an orange).
  A worklist's `relative` day is said from today however far it is ("5
  months ago"), its date the title: a column of dates falls back to dates
  together, but a row of work waiting says how long it has waited.
  A record's head facts say both, the date first and the day from today
  quiet beside it ("Nov 8, 2026 · 7 days ago"): a record is where the exact
  day is read.
  More columns than three, columns that lead with a date, an amount or a
  reference, an embedded view, a section that works as its room or offers
  row actions stays a table: a table is for comparing columns, and a name,
  a line and a value are not compared.
- A figure on a record's page has a caption, not a heading: the label face in
  the muted ink, 4px over the figure. A section title over one number was the
  loudest thing on the page.
- A metric that opens a list says so with an arrow after its label; the whole
  card is the link, and its hover is the look's, colour only.
- A related list that has nothing may be left out (`empty: 'hide'`) or said in
  one line (`'collapse'`), or the page may say which for every list that says
  nothing (`page(…, { empty })`): no heading and no rule where a manager's
  reports would be. Empty lists side by side are one quiet sentence, "No
  charges, payments or notes yet", each name followed by its Add. A list that
  offers an Add or `actions` is collapsed, never hidden: a door is not taken
  away. A tab always keeps at least one list, and inside a `listTabs` strip a
  list is a tab that follows the same answers: its `when` unmet, or `hide` with no rows and no door, leaves
  it no tab; `collapse` keeps the tab, which says it is empty.
- A related list read as groups (`group`) is a header for each record its rows
  share, over that group's own table: the record's name as the link (accent ink),
  its facts after it in the muted ink, the count at the far end in the mono
  figure. Groups are parted by space, not a rule, so the table is what the eye
  follows; "Show all" is a quiet button that keeps focus, and a page of groups
  turned holds the box's height until the next page is in. On a phone the
  header's link is a 44px target and its facts wrap under the name.
- A run of figures parts them with a hairline in the gap between two on one
  line, never on a figure's own edge: the one that wraps starts its line flush,
  with no rule and no indent before it.
- A related list offers its Add where the reader may add a row, as a list
  offers New: the child's own form, bound to the record (`create: false`
  offers none). The record's verbs that act on the list (`actions`) stand in
  its head, quiet, and leave the record's. A row's ⋯ has its own column at the
  row's end, so it never sits over the last chip.
- Modal task details use the shared focus-owning dialog, filling the viewport
  on phones and retaining a bounded panel on desktop. Resizing never remounts
  the content or drops focus ownership.
- **Two primitives draw every form** (`packages/ui/src/Button.tsx`,
  `packages/ui/src/Field.tsx`): sign-in, a command form, a prompt, a confirmation,
  the account profile. A Button has an intent — primary (the one filled
  action; it fills in the theme's primary-action color,
  `colors.primary`, which Lumen sets to the ink so the button says "next" by
  weight, not hue, and Mono leaves as its accent; the same on
  a header, a list, a dialog, a drawer and a landing's search), secondary
  (outlined), quiet (a word in the link ink) and danger —
  and a size: 28px compact, 34px, 40px large; busy is `aria-disabled` with
  its own words, never disabled. A Field is its label over the control (13px
  in the text ink; in a form that runs a command or makes a record, 13px at
  600, so a form is scanned by its questions and a label is not mistaken for
  what was typed under it, its help 12px in the muted ink; in a form the answers that may be left empty say
  "(optional)" beside it, and elsewhere a required one wears a star that is
  not part of the name), a hint and then its problem under it, wired into the
  control's description and `aria-invalid`. Every control in a form is one
  field, 36px tall with 14px words (30px compact), so a text box, a date and
  a Select stand level; a picker is one field too — its box holds the chips
  and the words, and the words draw no second edge. Each look dresses the
  classes the primitives render, never a form's own.
- **The door is the App's mark, its name and the fields.** No strip, tint or
  gradient behind the name: the card is the only shape on that screen.
- **A step is told by its mark.** Ahead: an empty ring. Here: a ring and a dot.
  Done: a disc filled with the accent, its check in the accent's own ink, so
  the check is seen by day and by night whatever the accent.
- **Whose words come first on a form.** Over a public form the App's name
  stands as an eyebrow where no bar over the page says it (an embedded form);
  under a brand row, or signed in, the form starts with its title. The title's rule and the form's box are one width. A command
  dialog's subject (the record it runs on) stands 4px under its title, as one
  heading. A review's section with no answers says "Nothing filled in."
- **A command form is quiet until touched.** In every form that runs a
  command or makes a record — a command dialog, a form page in the shell or
  on its own, a public form, a resource's New form, the stepper and the
  intake style — a field at rest is a clean outline and no fill: the
  lightest edge that still reads at 3:1 (WCAG 1.4.11), `--field-edge`.
  Where the look's control edge is already quiet (Lumen) it is that
  edge, the one a record's inline edit draws; where it is near the ink
  (Mono, a theme with a near-black `lineControl`) it is mixed toward the
  surface to about 3.5:1 (`fieldEdge`, `themeColor.ts`). A soft well with no
  edge was tried first and read as disabled: a fill a twentieth of the ink
  is what a greyed-out box looks like, and it stood under 3:1 on its own
  ground. Hover takes the edge one step toward the ink; the field the reader
  is in wears the house ring with the border cleared under it so it never
  draws two lines; the field that is wrong takes the danger edge over a
  faint wash of it, and its sentence; a disabled field a dashed faint edge
  and dim words, so it is never mistaken for one at rest. A theme that names
  its own `field` keeps its fill and its control edge. The one action to
  press is the only fill. Each surface keeps its own
  density: a dialog's fields stay 36px, the intake's are 44px and larger
  type. Digits in a field are tabular. A sensitive field's Show stands over
  the box's inline end, in room the box keeps for it, still its own Tab stop.
  Back is a quiet word. A record's inline edit, a grid cell, a filter, the
  query bar and the Workbench keep the 3:1 edge (Access).
- **A form is sized by its answers.** A control is as wide as what goes in
  it, not as wide as the column: a number at most 160px, an amount 200px, a
  date 240px, a date with a time 280px (`max-inline-size` on the control, from
  the field's `data-kind`, so the label, the help and the problem keep the
  column's measure and a text box still fills it). In a field group — a form's
  section, a command's fields — consecutive short answers share a row, an
  auto-fill grid with a 200px minimum: two or three stand abreast at a desk
  and wrap to one column as the form narrows (the 320px reflow check holds).
  Any other field, and a row the author wrote (`[['email', 'phone']]`), takes
  a whole row of its own. A choice of up to five words with no description,
  declared as cards, is one row of inline picks, a mark and a word each; five
  stacked cards took 270px to say five words. A card that carries a
  description keeps its card (the intake's choice cards stay as they are), as
  does a choice of more than five. A New drawer's and an App dialog's title is
  the list-title size (`--type-list-title`), the weight of the page it opens
  over, not a 13px label.
- An App's New form is dressed as a command form: each label over its
  control (6px apart), a help sentence under it, 20px between fields, and a
  section as a hairline, a 14px heading and an optional dim line set close
  under it — more room above a section's rule than under its heading, so a
  heading belongs to the fields it names. The last field keeps that 20px from
  the drawer's foot, which is a band from the drawer's edge to its edge, a
  step off the surface, standing at the foot of the drawer however few the
  fields. At a desk a drawer stands 8px off the window's edge in the look's
  larger corner, a sheet over the page as a dialog is; a phone's fills the
  screen. A dialog that asks for fields (a record's New, a command, a field
  set over many) ends the same way at a desk: its verbs in a band across
  its foot, ruled off and standing while the fields scroll, and a cross in
  its top corner (the box's last control, so the first Tab is the question)
  that steps aside while the form's own button says "Close"; a confirmation
  has neither. After a submit refused in the browser, two or more wrong
  answers are also said together at the form's head, the critical tone's
  wash and edge, each field's name a press that moves the focus to it; one
  wrong answer is said under its field alone, where the focus lands. The
  list is not a live region: the line under a field is the one a screen
  reader is told. It says no generic
  lede ("leave a field empty…"); the author's `description` or nothing. A
  short form (up to 8 fields, no steps) is a drawer beside the list; a
  longer or stepped one is a page of its own in the content pane (the count
  is of the fields it asks, after what the platform writes is left out), one 40rem
  measure under its title, as a command form is; the App's name is the bar's
  already and is not said again over the title. The input comes from
  the column: radios for up to four words that must be answered, a listbox
  past that or where empty is an answer, a switch for a flag answered either
  way (never a yes/no listbox), money with its currency inside the box (a command form's amount too, the sign in the muted ink at the box's size),
  several lines for long or prose-named text. A picker narrowed by an
  earlier field is disabled until that field is filled and its help says so;
  where the App says nothing, a picker whose table points at an earlier
  required pick's table by one column is narrowed by it (a job's site among
  the chosen customer's), and a declared `where` wins. A form the App leaves
  to the schema does not ask what the platform writes — a stamp the database
  defaults, a sequence's number, a state's own `completed_at` — and starts a
  required `opened_at`-style stamp at now, still asked; each stays editable
  on the record. A date field's placeholder is its hint's order (MM/DD/YYYY
  in en-US), the order it reads, and it reads ISO too.
  Fields the author puts in one row (`show`, a group's or a step's fields:
  `[['email', 'phone'], 'company']`, at most three) stand side by side, the
  intake's row rule: every box one height and level with its neighbor's, the
  row aligned at its top so a help line or an error stays under its own box
  and moves nothing beside it. The row is measured on the form, not the
  window: under 30rem — a phone's drawer, never a desk's — it is one column.
  A related create is always the drawer: it keeps its record in sight. On a
  phone a drawer takes the whole width — a sliver of the list beside it was
  not context, only a target too thin to press — and its actions stand at
  its foot while its fields scroll.
- A form's actions stand 24px under its last field, the primary last at the
  right; at 760px and under they take the form's width, 44px tall, the
  primary on top. A guided form's footer follows its step's fields, with no
  floor between them, and Back is not drawn on the first step; on a phone
  the steps ahead and behind are their numbers and the current one keeps its
  name. A dialog that fills a phone keeps its actions at its foot, the same
  44px and full width, standing while its question scrolls.
- A form says each problem once. A problem with a field on screen is said
  beside that field and only there; the form's own line, in the danger ink
  at 13px, is for what no field on screen holds (a field on another step,
  named by its label; a refusal about the whole), and stands above the
  actions — 18px under the fields, 24px over the buttons — where the eye is
  before it presses. Every sentence is the reader's: the platform's fixed
  refusals, written for an integrator, are said in a visitor's words, and a
  handler's own reason is said as written. A checkbox is drawn with its label
  beside it, the label checking it; a box that must be checked (`accept:
  true`) says "Check this box to continue." before anything is sent.
- An anonymous public form is write-only, and its screens say so rather
  than hide it. With steps, its last step is **Review**: each
  step's answers as a quiet list, drawn from the page's memory and never
  fetched back. It is one type size (14px): the label in the dim ink, its
  value in the ink, side by side above a phone (the label's column 38% of
  the width, at most 208px; rows 6px apart) and stacked on one (2px between
  label and value, 12px between answers). A section is its step's name in
  the semibold with **Change** beside it as a quiet underlined link in the
  accent's ink, so the focus goes heading, Change, the next section; 24px
  above and below each, a hairline between. A question left unanswered and
  not required is not on the review at all: a dash there read as a gap to
  fill. A value is said as its field displays it (a date in words, money in
  the App's currency, a choice by its label). A form saved
  on every step says before its first step, in one bordered line of dim
  text, that details are not shown back and the tab should stay open. After
  a reload, a step the page no longer holds reads "Saved — not shown for
  your privacy" in the dim ink, with no alarm colour, since nothing is
  wrong. The done screen is the reference and the author's words, never an
  answer. Leaving mid-application goes through the platform's own exit guard
  and the browser's generic prompt, never a custom dialog of the form's.
  A status check is a page of its own, the receipt and its details as plain
  fields: a refusal is the form's one sentence and marks no field, since
  saying which detail was wrong is the leak; what it answers is the state as
  a quiet list, never an input. A form whose applications may join an
  account offers it under the reference, primary "Create an account to track
  this" beside a secondary "Sign in to add it", and a quiet "This is a shared
  device"; the account screen asks one question with Yes and No, never
  answered by a sign-in alone. A public form served as the App's home, to
  someone signed out of an App that signs people in, carries a quiet
  **Sign in** at the top bar's end (`.account-sign-in`, as a public App's
  is): staff reach their door without typing its address.
- Sign-in is one column and no box: 22rem at a desk, a little above the
  screen's middle, and the window's width less its gutter on a phone (760px
  and under). The App's mark heads it on the column's own edge (a glyph or an
  initial as one tile in the ink, a tenant's picture as the picture), then
  the heading at 28px, then the ways in: another account's buttons first and
  the App's own form under an "or" on a rule, where both are offered. The
  staff door of an App with public pages leads back to them ("← Payday"). A
  problem with one field is said beside it; a refusal that must not say which
  field (a wrong email or password) is the form's one sentence, on a line
  held inside the gap over the button, so it arrives without moving anything
  and its empty place is not a hole in the form.
- The public landing (`LandingSurface`) is the one signed-out screen that is a
  page rather than a form or a tool, and it still does not persuade by
  decoration: one 68rem column (growing on a desk past 1440px to 80rem at
  1920, so a wide window is not half ground), prose held to 65ch, hierarchy from a 48px
  section seam and the type scale (a headline at the display step, in the
  look's heading face, and 22px section titles), hairlines instead of
  cards, no imagery of its own, hover as 120ms of colour only. Calls to
  action are links dressed as the accent button, at least 44px tall, and go
  full width on phones. In an App the public reads, the landing may show a
  list's cards (the records' own photos) and one search panel, the page's
  one box, and its hero may carry one photo from the App's own files:
  beside the words, or behind them under the photo stage's scrim, in a box
  sized before the photo arrives and by the words, so a longer headline
  grows the photo rather than leaving it. Over the photo the primary call is
  the stage's own — its light ink as the fill, its dark ground as the words —
  in every look, since the accent is chosen for the page, not the scrim. The facts under the headline wrap
  with no dot opening a line. In place of the one photo the hero may carry
  two to four tiles from the same files, the photo's 4:3 box cut into a
  mosaic (sized before any arrives); over the headline, a badge — a few
  words in a chip of the accent's quiet tint, at the look's corner, never a
  button; and in place of the facts, up to four icon rows — an icon in the
  accent and a line in the muted ink. A hero with icon rows and no photo
  sets them where the photo would stand at a desk (1024px and wider): a
  column opposite the words behind a hairline, at 14px with 16px between
  rows, so they read as reasons rather than fine print trailing the button.
  On a phone they follow the actions, as they always did. No parallax, no
  carousel.
- **A public reader's pages are the storefront, not the tool.** A signed-out
  visitor in an App that opens resources to the public (`auth.public`; the
  root carries `body.public-visitor`) reads a record without the operator's
  furniture: no kind label over the name, no Back beside the trail, a trail
  that ends at the list (the heading names the record), no folds, no record
  history (`history()` is the operator's, and its read is behind sign-in), and
  under `section: 'panel'` no editing-group panels, since there is nothing to edit. Its lists show no
  star and no page-size choice, keep the count beside the title (how many homes
  there are is the storefront's own fact), and a Sort whose default
  is one of its choices names it ("Newest listings", never "Default order").
  Staff, signed in, keep all of it. The shell is the public site's too: a
  signed-out visitor gets either the App's own site chrome (`ui.site`:
  brand, public navigation links, optional search, CTA, optional site footer,
  and Sign in placed in the header, footer, or omitted — with the desk's `nav`
  nowhere on it) or, without one, the top bar (brand, the public entries as
  links, Sign in), never the staff sidebar with its menu emptied. Shell
  selection only; the look is the App's own.
- **A place that has nothing to show says so one way.** An empty list, a
  refused room and a failed read share one block (`Empty`, `Refused`,
  `Problem` in Notes.tsx): a mark, one 14px line in the muted ink, an optional
  second line, at most one action. A refusal names the right noun (list,
  record, page). Where the block is all its room has to say (a page the
  reader may not see, a record that is gone: the block's `room`), the same
  parts stand in the room's middle, the mark on a tile of the raised ground
  and the sentence at 16px in the text ink: one grey line on the edge of an
  empty page read as a page that had not loaded. A date is written as the reader's locale writes it and kept
  as ISO. In an App every stored day and moment, in a grid and on a record,
  is said from today within two weeks ("2 days ago", "yesterday, 2:05 PM")
  and as the date past them (`sayNearDay`), the full day and time on hover;
  the Workbench shows the data as written. A due date that
  has passed on a row still open (its machine's state not final, or a
  `completed`-like flag that is no) is in the warning ink. Required is
  said once — by the star on a record, and in a form by the optional word on
  the others — and the word stays in the control's name, hidden.
- A side column is read after the record, and nothing in it is louder than its
  facts, in every look. A card's captions share one column as wide as the
  longest of them, so its values start on one edge and an address keeps its
  line; the way on ("View home") is a link at the card's foot, never a filled
  bar the card's width; and an empty list there is a line under its heading,
  without the mark.
- A board's lane is named in one weight whatever its value's tone, and its mark
  is always seen: on a solid tag (`lanes: 'tag'`) it is in the tag's own ink.
- On a phone a list's search leads its bar, then Filters, then the list's own
  controls (Columns), with what is applied on a row under them; its records
  stand on the page's own edge, under the title. A tab's Add stands on the
  tabs' line wherever it fits beside every tab, and takes the row under them
  where it does not.
- A reference in a record's fields is a link in the link ink, not a pill. The
  pill is the Workbench's, where a bare key needs its table said beside it.
  Where the link ink is the text's (Mono), a reference — in a record's
  fields, a grid's reference column, a card's "View dealer" — is underlined,
  1px and 3px under the letters, since the colour cannot say it. A list's row is
  opened by its name, so that line is in the ink and its other references' are
  a third of it until hovered: two columns ruled alike read as noise. In a grid a
  reference is the row's ink until it is hovered or focused (a column of link
  colour out-shouted the row's own name); a record's reference keeps the link
  ink. A boolean in an App's grid says yes as a tick in the ink and no as an
  empty cell, named "No" for assistive tech; the Workbench keeps its cross.
- A `card()` section is the record a reference names, as one box beside
  the offer card: its caption the section's title as a quiet label (12px at
  600 in the muted ink, never a second title over the name), its title the
  named record (a link), its facts a list of rows, each caption in a column of
  its own so the values start on one edge, and "View dealer" at the foot in
  the link ink. Beside a record in an App the aside is a rail, and every
  section's head in it is such a label, in the text face and sentence case
  whatever the look's section role says.
  Two boxes in the aside stand 20px apart, not the 40px section seam. On a
  phone the headline and a `current()` card come up after the first main
  section, ahead of the related lists they explain; this card, the
  reference's, is context and stays under the lists with the rail, the
  history and the notes.
- On a phone, an App that shows no search keeps its menu beside the brand,
  as the list mark (named "Menu"); the brand's name is not what gives way.
- Related-list tabs share the height of their visited panels, with a small
  loading-height floor. Switching to fewer or no records must not collapse
  the page and pull its scroll position. Unopened lists remain lazy; inactive
  panels contribute layout only, not focus or accessibility-tree content.
- A record's name and its toolbar share one row: exactly one action is
  filled — the verb the record most needs next, the header's `primary` where
  it names one shown now, else the first the record offers that takes
  nothing away — the next two are quiet, the rest go under More, and on a
  phone the toolbar keeps one button and More on a row of its own. The head
  is two columns, so a long name wraps inside its own and the toolbar keeps
  its row at every desktop width. Delete is
  never a button: when a resource allows it, it is the last item in More,
  in the danger colour and ruled off from the record's own verbs.
- A record header (`header()`) is the head, not a section under it: the
  status is its tone's own dress (a dot and its word) beside the name, in a
  small ruled pill at a label's size where the look says status with a dot
  (a look that says it with a pill draws its own), so it reads as a label on
  the name and not a second word in the title's line; the
  facts one line under the name in the name's column, quieter than the name
  and at the facts line's weight, in the head's own face with tabular
  digits (never the figures face: they are read once, not down a column);
  the summary's figures in the stat figure's hand (`type.roles.figure`, else
  the interface face), a toned one with them, and their names under the
  label role where it says capitals,
  a reference in them a link as in the
  fields; on a phone the facts stay under the name and the toolbar takes the
  row after. Where the name's column has a second line (its display
  `subtitle`, an email under a guest's name), the inferred page's head says
  it under the name, before the facts, in the muted ink at the body's size;
  its line is held while the row is read, as the facts' is. A fact's own word follows its value ("3 beds"), or leads it
  where the value is a date or a name that needs its caption said first
  ("Born Apr 24, 2017", "Ends in 3 months"). A destructive verb is never
  the filled one: it goes last, and where it stands as a button it is
  quiet; a record whose only verbs are destructive has no filled button,
  since the one it would fill would end it. A person whose
  name's avatar is their photo wears it in the head as in every list.
- A head is dressed by one recipe, `header`, a record's and a list's alike, and
  the recipe paints the boxes the page placed: it never moves a region into
  or out of the head, adds to what it holds or changes its reading order.
  `plain` is the head on the page's ground under the trail's hairline. `band`
  is one strip of the raised ground from the pane's edge to its edge, from
  the top of the trail (with the record's verbs, which stand there on a
  desk) through the eyebrow, name, status and facts, or a list's heading
  row (its name and its verbs; its tabs and filters stand under the band, on
  the page's ground, with the rows they refine), closed by a hairline, as
  an object page leads with its object; the contents keep their edge, and a
  band under the facts keeps 20px of its own before the body's margin. What
  stands raised in it steps 7% into the ink to stand apart from it. It is
  drawn as a border image
  whose outset reaches the pane's edges, which is ink overflow: it adds no
  scroll, clips nothing (a phone's verbs fixed at the foot of the screen
  are the head's) and needs nothing measured, so it stands from the first
  paint. `hero` is the band with the record's avatar large beside the head's
  words, 64px, and over the eyebrow on a phone (56px); its room is kept
  wherever the resource gives its records an avatar, before the name it is
  drawn from arrives, and a record without one, and a list, draw the band.
  Workshop wears `band` and the rest `plain` (`hero` is an App's own to pick); the head's geometry is the
  head's, apart from the page body under it, so a page's own arrangement
  reuses it.
- A current card (`current()`) is the one related row that matters now, drawn
  as the reference card is — its caption the section's title, the row's name
  its title and link (said without the page record's name, as a child list
  says it: "Telehealth" on the patient's page, not "Noah Fischer ·
  telehealth"), the columns its `show` names the facts, "View lease" at its foot —
  and with no such row it says so inside the same box, never an empty table.
- Stars are opt-in (`favorite: true` on a resource or a view): a star on
  everything is chrome nobody asked for. Favorites list first in the menu.
- Table building blocks come from display rules and list options, never from
  one-off styling, so every theme dresses the same markup:
  - an avatar is an initials disc whose ink is one of eight slots fixed by
    the name — the first seven chart series and, for the eighth, the mean of
    the second and third, since the palette's eighth is its neutral grey and a
    grey disc read as a disabled person. One person keeps one colour on every
    screen, and the colours follow the theme and dark mode. The disc is tinted
    on a ground 7% into the text ink, so it stands off its card (1.25:1 at the
    least) in every look;
  - a second line is another column of the same record, said quietly under
    the value, never a second value competing with it;
  - a meter is a number against its max; a tone colours the bar instead of
    turning the value into a pill;
  - a grid's selection is the queue's (the same keys, limit and per-record
    writes), drawn only for a reader offered a bulk action. Select all is the
    checkbox in the header row, level with the rows' boxes, with no label and
    no count: checked when every loaded row is chosen, mixed when some are,
    and named for assistive tech by what it takes ("Select all issues"). A
    presentation with no header row to hold it says "Select all", still
    without the count;
  - a grid's columns are arranged by their reader (Grid.tsx, gridArrange.ts): move buttons in each head, one step
    at a time, and a resizer on the head's trailing edge, a strip of its own that the head's sort never runs
    under (its column's floor counts it, and a reference's arrow), dragged with a pointer or stepped with arrow keys and
    restored with a double-click or Alt+Backspace; Alt+arrows move a column from any control in its head. The
    arrangement lives only in that grid — a refetch never moves a placed column — and a scrolled grid takes a
    fixed layout only once a width is dragged, so a grid never arranged draws as it did;
  - totals are over everything the list's conditions match, not the page,
    and sit in one ruled footer row, never cut: the column is sized from the
    total as well (at its heavier weight) and the footer's cell does not clip;
  - a row's own menu is hidden, not dimmed, until its row is hovered or it
    has focus (always there on touch), and asks nothing until it is opened —
    twenty rows are not twenty ⋯ nor sixty reads;
  - a fit grid gives its spare width first to the columns still cut short,
    the shortest first, each to its words (a title up to 360px), and only then
    evenly to every column; a relative date and a number's chip are as wide as
    their words, not their longest possible form. The row's name
    (the App's `recordLabel` where it says one, not the table's `number`)
    keeps 240px (its avatar's disc counted) before any other text column keeps
    more than 120px, so when a table is tight the secondary columns are cut
    first (a text title gives up the 240px to its own words where they are
    shorter, and may wrap to a second line in an App, rather than hold a floor
    wider than what it says); a tone chip is never cut. A grid drawn inside
    another room (a dashboard's list, a record's related list beside its aside) leaves out,
    from the end, the columns past its width rather than scrolling to them or
    cutting them at its edge — its first column, its name and its status
    always stay — and on a phone says its rows as summaries;
  - an App's list that fits one page draws no pager. Past one it says its
    range ("21–40 of 312") with Previous and Next; First, Last and the page
    box are the Workbench's. Cards, a queue and a checklist page as the grid
    does;
  - `density: 'compact'` tightens a ledger's rows — 4px above and below a
    cell's 12px words (about 26px rows, some 33 to a 1080p screen), under the row height (`--row-h`) every other list
    stands at — in every look (structure.css); the reader's zoom still
    applies on top.
- A JSON document is laid out by its shape, never printed as braces
  (`JsonView.tsx`, decisions in `jsonModel.ts`): quiet labels beside values —
  the record form at a document's scale — like records as a table, words as
  chips, and nested levels indented by a hairline rather than boxed. Two
  levels open, deeper ones fold behind a count (`{3 keys}`, `[12 items]`),
  long arrays are paged, and each caret has a gutter of its own so every key
  at a level starts on one line. Values wear quiet type tints, each a status
  ink mixed back toward the text's own and never saturated: strings, numbers
  and `true`/`false` each their own, `null` the faint ink in the code face,
  prose in the plain ink; a hex color carries a swatch of itself, a uuid and
  an email are set in `--code`. The same tints dress the Raw text, numbered
  in a gutter that is generated content (never selected, never copied), on
  one line until Wrap. It is a `role="tree"` with one Tab stop and the APG
  tree keys; a node's Copy value and Copy path are hidden, not dimmed, until
  its line is hovered or it is current. Past a dozen nodes the bar offers a
  filter: matches marked in `--changed-hue`, whatever holds one opened, the
  rest folded. In a grid it is one quiet `--code` line that opens the
  document in the confirm dialog's box, whose head is the viewer's bar. In a
  record it takes the field grid's whole width, with no cap of its own.
  Read-only: a document is not a line of text, so no field editor is offered
  one.
- Cards, galleries and accordions are presentations, not styling. A card is
  one box with hairlines inside. When an image is configured, its picture
  stays at a fixed 4:3 so nothing moves as photos load; without an image,
  the card starts with its text and reserves no photo space. An authored
  avatar uses a fixed circular portrait beside the name, with the same initials
  and palette as other person values when no image is available. The portrait
  is decorative: the name remains the accessible record target. The whole card
  is one target wearing the house focus ring;
  the columns follow the room, one to four. A dashboard's supporting
  aside lists stay unboxed where sections are panels; guidance notes retain a panel, so primary tasks and
  secondary context have distinct visual weight. A gallery's lead photo opens the
  lightbox, whose box enters with the popover's fade and whose steps swap a
  finished photo for a finished photo. An accordion opens and closes at once;
  its chevron is the one thing that turns. A headline in the side panel is
  the offer card: one box, the figure first, the facts in two columns, the
  call to action across its foot; it stays in view as the details scroll,
  and in one column it follows the photos.
- A label never breaks over lines inside its control: tabs, window pills and
  the phone's current crumb stay on one line, and the row scrolls or the crumb
  ends in an ellipsis instead. A list turns its rows into record summaries
  only at phone widths (760px and under); a tablet keeps the grid. Ordinary
  App related lists use the same summaries, preserving the record's name and
  hidden navigation keys. A summary is two lines: the name, then its facts on
  one wrapping line, each caption beside its value, and a column the list's
  question holds to one value (a tab's `status = new`) is left out of every
  summary, which sits on its section's own edge with no inset of its own.
  Records/Table keeps comparison available on a phone, as one control in the
  look's tab dress, at the end of the list's tab row rather than on a row of
  its own; the tabs scroll beside it under a fade in the strip's own ground,
  which says there is more without a scrollbar;
  its selected state remains visible in every look. The title is the keyboard
  target and carries one focus ring; nested controls keep their own targets.
- A list's tabs take one grammar per look: an inverted block (Mono), an underline in the
  accent (Lumen, Porcelain, Storefront), a rule in the ink (Workshop, Ledger, Atelier, Gallery, Signal), a key in a sunken
  track (Graphite) or a pill (Parlor); an App's own theme may pick a tint of the accent.
- Mono says "current" one way everywhere: the bar's current group or item,
  the sidebar's current room (the phone's menu too) and the selected tab are
  all inverted blocks, in the text face. A sidebar's group headings are one style, a nested
  group's fold included, and a nested room is indented inside its row, so
  every current fill starts on the list's one edge.
- The top bar's items are blocks of their own height, centred in the bar, and
  the current one is marked once: the look's fill, or an underline. A
  menu longer than its pane fades out at its foot while there is more below.
- The browser tab names the room, then the App ("Purchase orders ·
  Inventory"), with no vendor suffix; signing in is "Sign in · Inventory".
  An App that names no logo is its initial in a square of the navigation's
  accent, never mistri's own mark, and the tab's icon is the App's mark.
  The workspace mark in a sidebar's foot says its name's words' initials in
  the sidebar's own ink.
- The header's controls say what they are: in an App the search is a box — a
  magnifier, "Search…" and ⌘K — and the reader's settings (Preferences, the
  dark mode, the Workbench) are behind a gear named "Settings". Signed in,
  they are the account menu's, between the account's own items and Sign out,
  and the gear is not drawn: one menu at the bar's end, not two side by side.
  Signed in to an App, Preferences and the profile are not dialogs: both
  menu entries open the settings page, `/{app}/settings` (SettingsRoom.tsx),
  at their section. The page is sections under one title, each saying what it
  is about on one side (a title, a sentence in the muted ink) with its rows
  or fields on the other, a hairline between sections and one column on a
  phone; a preference still applies as it is chosen, so the page has no Save
  of its own. An App with a view called `settings` keeps the word, and the
  menu still opens the page. A signed-out visitor, the Workbench and the
  database browser keep Preferences as a dialog: there is no such page there.
  Where the App keeps its reader an inbox (`notify`), a bell stands just
  before the account: an icon button like the gear, its unread count a pill
  in the accent beside the mark ("99+" past 99), said in its name too
  ("Notifications, 3 unread"); nothing moves when the count changes. Its menu
  is the latest notices — unread ones a dot in the accent and words in the
  text's ink, read ones the dim ink — and "See all notifications".
  Where the App lists ways to make something (`ui.shell.new`), one
  ghost button, "+ New" — the words a list's own New says — stands before the
  assistant and the bell, and opens a menu of nouns, each with its mark in the
  dim ink: what to make, never where to go, which is the side menu's. A long
  menu reads by its groups (`{ label, children }`): each a small dim heading in
  capitals over its nouns, a hairline between runs — no box round a group, and
  the arrows walk the nouns straight through. A reader
  with nothing they may make has no button, never an empty menu; a tenant's
  bell is the inbox of the tenant the person is working in.
  The Workbench keeps its bare key and its "···" of tools ("More"). An App's
  settings records (`settings: 'Company profile'`) are that menu's Settings
  items, and an administrator's **Manage accounts** is one dialog from it: the
  accounts as rows under the 2px rule, each name the row's one target, which
  stack to two lines on a phone, where the dialog fills the screen. Its
  History is the same rows — when, the change, by whom — with no target in
  them: a record is read, not opened.
- Between a phone and a desk (601-768px) the App bar wraps rather than
  overflowing: a long name beside the tenant's control and the account ran
  the page sideways at 768px. What does not fit stands on a second line at the
  right, and the name gives way first, to an ellipsis. A bar that fits is one
  row as it was.
- At a desk a top bar's tenant control gives way before its tabs: a long
  tenant name is cut to an ellipsis at a width that grows with the window
  (16-24rem), its whole in the button's title and name, so a workspace's tabs
  stand in the bar rather than folding into its menu (`e2e/tenant-shell-fit.spec.ts`).
- A phone's App bar is one row in every App, whichever shell it has on a
  desk: the menu's mark, the brand, then search as its magnifier, the
  settings, the bell where there is an inbox, and the account. The list's own search is the one box on a
  phone's screen, and a list's New says "New" beside a long title. The bar's
  New is its plus and the account its avatar, marks like search's, and the
  brand gives way to its mark when its name has no room. A tenant App's
  context control leaves the bar on a phone: it is the account menu's first
  item ("Dealer: Demo North Motors"; its profile record's name, never its id),
  set off by a rule, and opens the context dialog; at 320-430px the bar could
  not hold it beside search, New, the bell and the account without cutting the
  last at the edge. What the bar offers beside the control at a desk (entering
  a tenant for support, its support visits) is the context dialog's on a phone.
- A list's New is its one primary action and is filled, in the primary-action color, as a record's first action is; Export beside it stays quiet.
- Money is said to its currency's minor digits wherever it is read to act on
  — a cell, a card, a record, a stat card, a document, a CSV: "$24,495.00",
  "$0.00", "-$12.50", never "$24,495" beside "$5,917.40". A figure is read
  by its digits, so one past 2^53 is not the double `Number()` makes of it.
  A stat card says its figure exact by default: a balance read as "≈ $28K"
  is no balance (a field report). Exact is to the cent where there are
  cents and whole where there are none: a headline reads "$56,130", and
  "$56,130.00" beside "$40.4K" in one strip read as two formats (a cold
  review); a table's cell keeps its cents. A change larger than the figure
  it stands under is said as a share of what was there ("↓ 85% vs prior 90
  days"), never as an amount that reads as money lost, and a trend is drawn
  where two of its points or more have something to show: one bar in an
  empty window read as a mark left on the card. A card glanced at beside its trend, where
  the size is the news, says `figure: 'compact'` — from a thousand up
  ("$27.3K", "$414.1K"), as its axis and its change do, the exact figure
  its title and what a screen reader hears. Each card measures alone, so a
  rule over its neighbours ("compact where one of them must be") could only
  be kept after all had answered, by a figure changing form under the
  reader. A table or a breakdown on a dashboard says figures exact to a
  hundred thousand and compact past it: there they are read against each
  other. A chart's axis, and a filter's bound ("Price up to $15,000"), are
  a scale and a question, not amounts, and stay round. A listing where
  cents are noise (a car's price) says `whole: true` on its money rule:
  an amount with no cents is "$24,495", one with cents is still "$24,495.50".
  It drops zeros and never money, so it holds on every screen, a document and
  the server-drawn page, and a CSV stays exact.
- A dashboard's `areas` places sections in the named areas of a grid of equal columns (`structure.css`; a look dresses the sections in an area and never moves an area). Areas in one template row stand as tall as the tallest, the sections in an area stack, and the last of them takes the height that is left, so a boxed look's panels end on one line. A section with nothing to list is the exception, there and in a row of halves: it is as tall as saying so, since half a dashboard as an empty box said less. The DOM is in the order the template reads, which is the one a narrow screen stacks in: below 13rem a column, asked of the grid's own room, not the window's. Metrics and pairs are made per area (nothing pairs in one). An area whose every section leaves out (`empty: 'hide'`) hands its cells to its left neighbour, and that is settled once for each pick the reader makes, when every tile has answered, never on a refresh.
- A stat card is as tall as what it says: its label over its figure, and a
  trend beside the figure, never under it, so a card with a trend is no
  taller than one without and the figures of a row stand on one line (at
  most 112px of trend; on a phone, where half a row has no room beside a
  figure, it is under it at the card's width, a step below the figure and a
  step above its change). One treatment places a
  card's parts itself: `icon`. A dashboard's sections stand
  24px apart and its boxed figures 16, and a section's title starts it,
  with no margin of its own over it. A trend is drawn
  only from four points, and as a line only where four of them are above zero:
  a run with fewer is thin bars one to a period over a baseline, no wider than
  160px (a line that is flat but for a spike read as a fall to nothing and a
  climb back), and one of nothing draws none; the change beside the figure is
  its news either way. A change names what it is measured against ("↓
  $785.1K vs prior 90 days"). A metric over a clock (`over`) is compared with
  the equal period before the window unasked, and its trend is the window's
  own — days over a month, weeks over a quarter, months over a year, the
  empty periods of a count or a sum drawn at zero — read in the paint's one
  batch beside its figure. Both slots stand from the first paint: the
  change's line and the trend's height are held while they are read, so
  neither arrives by pushing the card taller; a window under four periods
  ("today") asks no trend and holds none. Once the reader has picked a window, a
  card it does not move says "Fixed window" (under All time nothing is
  narrowed, and the note was noise on a card never about time). On a phone the figures sit two to a row, a compact 24px figure that never breaks, an odd run's first taking the row as its lead, the rest in pairs (a lone last one read as an afterthought); one per row made eight figures a column three screens tall. At a desk, `stat: 'icon'` cards stand in equal columns, four to a row, and fold into pairs by the same rule where four do not fit: wrapped as they came, four stood three over one at 1280-1440px. A card's mark sits at its right, level with the label, in every look: standing over the label it set that card's figure 25-50px below its neighbour's, and on a phone each label keeps two lines so a wrapped one moves no figure. In a look on one sheet (Lumen) the label takes only the lines it has: with no icon circle to line up with, the kept line read as a hole. A record's figures under its name sit two to a row on a phone too, an odd run's first taking the row as its lead there as well, and in Lumen a tablet gives each figure at least 160px, so a strip that asks for three beside a side column stands two to a row there: three broke a name in the middle of a word. A row's own head in a table's body (a matrix's
  "Closed won") is a value: it takes the row's hairline and the body's face,
  never the header's rule or a look's label dress.
- A value axis includes zero: a bar and an area are read as lengths from it.
  The one exception is a line whose movement is the news and whose size is
  said beside it, a price or a rate (`LineChart`'s `valueAxis="fit"`, the
  workstation's trend): from $0, $168 to $184 was a flat line. It has no
  fill, which would be an amount from a zero that is not there.
- A card's summary is one line, ending in an ellipsis where it runs out, so
  the facts under it stand level across a row of cards.
- A line of facts — a headline's, a card's summary — never opens a line with
  its dot: the dot rides in the gap before its fact and is clipped where a
  fact starts a line. A breakdown's bar is a quantity, a solid fill in the
  first chart series, never a pale fill with an accent cap at its end; it is
  a share of the largest group, so the biggest reaches the end of the track.
  Groups read in their column's vocabulary order (a pipeline's stages), else
  biggest first — never the alphabet. Stat cards and their trends take no
  colour by position: one edge colour for every card (the first series)
  and every trend in the first series, as the refusal list asks. The one
  figure that wears green or red is the change, where the metric says which
  way is good news (`better`): a trend is its shape, never a verdict, so it
  stays neutral beside it (`stat: 'icon'`, alone, colours its cards by their
  place: Lumen's exceptions).
- Bars (`shape: 'bar'`) are one series: a bar per group, the quiet ones a
  tint of the first series and one current bar in the
  series itself — the last, the period in hand, until the
  pointer names another. Its value is said in a pill over it and a dashed
  guide runs from it across the levels, always drawn, since it is
  information rather than a hover effect; nothing moves. Periods keep the
  calendar's order with their empty buckets at zero, categories go as a
  breakdown's do, the levels stand on the left as a line's, and every bar is a
  row of a hidden table.
- Stacked bars over a run of periods (a quarter's weeks, a year's months) are
  columns, time going left to right, drawn by the bar chart's own SVG and
  axis at one height (180px) whatever the number of series: a stack of rows
  over dates reads as a list of bars, not as time. The legend stands above them
  as it does over rows, each column is a door into the records of its period, and
  an empty period is a gap, as in bars. Stacks over categories stay rows, one
  to a group.
- A dashboard section may carry a mark (`icon`), one of the curated App
  icons, in its heading row: leading the title, in the title's quieter ink.
  Like a menu
  mark it is drawn only where the author asked for one.
- A section may pick its own period (`windows`): a quiet picker at the end of
  its heading row, apart from the dashboard's window,
  which it does not follow; a figure's card with one keeps the picker in its
  label row and its label is the way in, since a button cannot hold another
  control. An embedded list that opted in (`interactive`) is its room's list
  under the section's heading: its search, filters and selection, no heading,
  saved views or rail of its own.
- An activity feed is rows under hairlines: its resource's mark in a hairline
  square beside each change (as the icon rail draws a mark), what the change
  was over its record — a link in the text's ink, underlined — and its first
  field from what to what, who under it and the time at the row's end. Its
  periods are a segmented row, the chosen one filled in the accent (the ink in
  Mono); its search is the section's one field.
- A value may wear a mark (`icons`): one of the App icons before its word, where
  a tone's dot would stand, in the tone's colour — never both a dot and a mark
  — and in the caption's ink where it has no tone. The word stays, so the value
  is still said. A person's avatar may be their photo, cropped to the disc,
  with the initials where there is none or it will not load.
- A dashboard's heading may greet its reader (`heading: 'Hello, {me.name}'`),
  the name said by the server from the verified session; where there is no
  name the label stands instead, never a greeting to nobody.
- A line chart's words are set at their own size at every width (its viewBox
  is the width it is drawn at), its levels on the left in a gutter the line
  cannot cross, its months as many as fit, and every point is a row of a
  table assistive technology reads. A donut's legend is held to 24rem.
- An App's table anchors each row on the record's name — its first column
  in the ink at 500, the rest in the second ink — and its head, in the
  faint ink at 12px/500, sticks under the trail where the table fits its
  width, taking a soft ground once stuck. A table wider than its pane
  keeps its sideways scroll and its head scrolls with it. Placeholder rows
  are the real rows' height, and a tab's badge keeps its count while the
  next one is on the way.
- A workflow strip is drawn from three states up: with one or two, the head's chip
  already says where the record stands. Where its steps are an order
  (`ordered`) it is a way travelled: a numbered mark for each step and a 2px
  rule to the next, the label under its mark; a step walked is the ink, its
  number a check and its rule the ink, the current one the accent on its
  soft ground with its label in the ink at 600, a step the record's actions
  can reach now ringed in the accent, a step ahead hollow. A set of states
  with no order is a track of thin segments, one per step, with no numbers
  and no joining rule, since a 1, 2, 3 would claim an order: the current one
  the accent, one that can be reached an outlined segment, the rest the
  rule's grey. Neither has a box around it; on a
  phone it is one row that scrolls sideways. A step's label is never cut: it
  takes up to two lines under its mark, in every theme.
- In an App an email address, a phone number and a web address are links
  (`format: 'email' | 'phone' | 'url'`, or a column named like one), in the
  link ink as a named reference is; a web page opens beside the App. Never
  inside another target (a card, a row that opens), and never in the
  Workbench, which shows the data exactly.
- On a phone a list's row is its title and the first facts on a line, each said once. A status, a name and money
  say what they are and drop their caption; a date, a count and a disc of initials do not, so each keeps its
  caption, quiet before it ("Reported Aug 28 · Visit Sep 2"): two bare dates read "reported? visit?" and "SW" read
  "who?" to a renter on a phone (a cold review). Caption and value wrap as one, so a lone disc never takes a line.
  A person there is their disc and their name ("Technician SW Sam Walker" never "SW" alone).
- On a phone a property rail keeps each caption beside its value: a 7.5rem
  caption column and the value after it, one row per fact, the last with no
  rule under it. A wide field (prose, an address) puts its caption over it.
  Stacked, every fact took two lines and a record's eight facts a screen. A record's
  aside, stacked under it, is more sections: its first takes the section
  rule, not a hairline of its own. Stacked, the aside follows the main work;
  only a headline (the figure and its actions) and a `current()` card (the one
  row in force) come up, after the first main section, so the key facts and
  the verbs stay near the top while a reference's `card()`, the properties,
  the history and the notes wait under the lists.
- A section's note ("Nothing to count yet.") starts on the section's edge, in
  the reader's words: an App never shows a table's name where its reader
  expects a sentence. There is one empty block and one problem block
  (`Notes.tsx`), both at body size: an empty place says what belongs there
  and, at most, the one thing to do next — never a heading louder than its
  section, and a board with no cards says so once, not in every lane; a
  place that could not be shown says why with a warn mark and Try again,
  offline said as offline, and the same failure is said in full once per
  screen. A list's "View all" is not offered over nothing, and is a quiet
  link — muted, weight 500, no underline, a trailing arrow ("View all →"), the
  ink and the underline on hover — so a column of sections is not a column of
  blue underlines. A grid in a dashboard section or a page's card that has no
  rows says it in the section's words ("No leases ending soon"), not as an
  empty table or the engine's "No rows match"; a calendar there with no event
  in its month is its head and one line, not a month of empty cells (the
  calendar's own room keeps its grid, where the empty days are the place
  to click). A breakdown's cards stand for the road: the states a thing ends
  in (a column's `states.final`) are one muted line after them, counted as
  they are, and a step with nothing in it is a figure in the muted ink. A
  reference that is not set is said as such ("No account is set, so there are no invoices
  to show"), with no header row over nothing, and a footer that sums more
  rows than it shows says so ("Total · all 12 invoices").
- Rules are not doubled: a section draws one rule above its heading, so
  nothing above it (a summary band, a head) draws one below itself. In a
  look the rule is 2px in the ink, and sections that share a row share one
  rule, carried across the gap between them — and the first row, like the
  first section, draws none; everything else is a hairline. A record's tabs
  are tabs: they wear the look's tab dress, as a list's do.
  A dialog's head says the kind of record; the name is the page's heading
  under it.
- Rules, not boxes, on the screens people work in: a table is its rows under
  a 2px rule in the ink, with no panel round it; a board's lanes stand under
  the same rule, and a board of rows keeps it on its lane heads, its cells
  places rather than boxes. When the lanes run past the window the board's
  far edge fades until the last is in view.
- A board is one board wherever it is drawn: a dashboard's and a list's lanes
  say a toned value as its dot and word, with the lane's count as a chip, and
  a card its title over its quieter, dressed lines. **A list's card is read
  in three steps.** Its name; then one quiet line of what it is and where —
  its category as a word in its series colour, its line and its facts, a
  middle dot between them, wrapping between facts and never inside one, a
  toned value there a dot and its word and never a pill; then its foot, the
  card's next step as a button at one end and who has it (the avatars) at
  the other. **The next step** is the first verb, in the order the resource
  says them, that moves the card from its state to one other lane and takes
  nothing away, ahead of a step aside (one whose state leads straight back,
  as Put on hold does); a step into a final state is offered only where it
  is the card's one way on. It is outlined, and filled where a value on the
  card is toned bad: one filled button in a lane is the card that will not
  wait. Every other move stays in the ⋯ and in the drag. A machine's fixed
  verb is such a move though it also stamps when the state was entered. In
  the `soft` board a lane is a quiet tray that holds its head and its cards;
  in `strip` a tinted strip heads loose cards; otherwise a rule in the ink. A lane starts at 15.5rem
  and shares a wide room up to 320px: a card's quiet line (three facts joined)
  is read on one line at that width. Where every lane fits the room at 12rem
  the lanes give way together down to that, so none stands behind the fade;
  a board with more lanes than fit even so keeps its lanes at 15.5rem, since
  it scrolls whatever their width. More lanes than fit scroll, with a fade at the edge, and an
  final state of the column's machine (Won, Closed, Cancelled) is a folded strip (its name, count and sum, opened with a click and remembered), not a full lane, known from the machine and so from the first paint (counts that land after the cards never fold a lane on the page already drawn, which moved every lane to its right). A lane with nothing in it says "Nothing here" quietly. Its head counts the lane over the whole
  list, never the page drawn, and its limit is met by that count; its cards
  are read a page at a time, with "Show 20 more" at its foot. Records with no
  value have a lane of their own, and what the lanes leave out is said under
  the board, naming the cap where it was the cap. On a phone the lanes snap
  one at a time under a picker that names the lane in view ("Ready 2 of 5").
- A split list marks the record beside it as a current item is marked: a tint
  and the accent's ink. Before a record is picked the pane says so in a
  sentence at the body's size where the record will start.
- A calendar's days of the months either side take the page's ground; a
  checklist the reader cannot change draws its checks in the text's ink, not
  the browser's disabled grey; a queue reads 14px names over 13px lines
  wherever it is drawn.
- The Workbench's instruments (a query's milliseconds, a column head's "key")
  stay in the Workbench.
- A drag is never the only way. Whatever a pointer can drag — a card to a
  lane or a place, a record to a day, a row to its place in a list kept in
  hand order — Alt and an arrow key does too, and the item's own menu
  offers it by name. A mouse or a pen lifts what it presses once it has
  moved a few pixels; a finger holds it still for a moment first, so a
  swipe still scrolls, and a held finger is told by the item pressing to
  0.97 over `--t-press` (motion rule 12; none under reduced motion). The item's copy follows the pointer
  and the item stays where it was, faded. Where the items keep an order
  (a board's lanes with an `order`, a list in hand order, a ranked
  group), the place it will take opens as a gap the copy's height; where
  they keep none, nothing slides and no place is drawn, since there is no
  place to choose, and only the lane or group to enter is marked, by
  color. A lane or group the item may not enter is shut while it is
  carried, and an item let go over one says why it stayed. Escape puts
  it back. A move is drawn the moment it is let go and saved behind it,
  the item quiet until the write is answered; a refusal puts it back
  with the server's sentence, and a move that asks first (a confirmation,
  a reason, a command's form) holds the item faded in its new place
  until it is answered. After a move the focus stays on the moved item
  and a polite live region says where it went. On a phone a lane strip
  stops snapping while an item is carried and steps a lane at a time
  near its edge.
- A record's lines (`form.lines`) read as a ledger
  until they are touched: each box is a table's cell, its edge in
  `--line-control` shown where its row is under the pointer (always, on a
  touch screen) and the house ring where it has the focus — said in the
  `structure` layer, since every look dresses a form's inputs as fields.
  Columns are as wide as their kind: what the line is takes the rest,
  numbers and money narrow, right-aligned, tabular; money reads in its
  currency at rest and as typed under the focus; an amount worked out of
  the line is read-only beside them. A reference with a `subtitle` or an
  `avatar` on its naming column shows them in the cell and its list. The
  handle and a `⋯` menu replace arrow buttons; the summary sits under the
  amounts, parts in the dim ink and the total last over a hairline.
  Narrower than 34rem the lines stack as cards.
- On paper a record or a list is its content (`@media print`, style.css):
  nothing that operates the screen — the bars, the menu, a record's toolbar,
  the pending dock, a list's controls and pager, a field's edit mark — ink
  on white in every look and mode, the page let out of the fixed-height
  shell, and no row, field or section split across a sheet. The breadcrumb
  and record trails are screen navigation and stay off; a list keeps its
  title. A record prints the tab it is on. `test/repo/print.test.ts` holds it.
- A document (`document()`, components/Document.tsx) is paper on screen
  too: the sheet at its paper's width, ink on white in every look and mode
  (the system's Canvas and CanvasText, mixed for its quieter inks), its
  margins as padding. The sheet is its own token context: it says the
  screen's tokens again as paper's (`--ink`, `--ink-muted`, `--ink-subtle`,
  the grounds, the rules, the link and the status inks), so a value drawn
  inside it, a custom value component's too, inks for white whatever the
  look and mode outside. Every word on it, a caption and a column's head
  included, reads at 4.5:1 (`e2e/documents.spec.ts` reads every look,
  light and dark, on screen and in print). Its hierarchy is the platform's, never the author's:
  a letterhead (the App's mark and name, the sender's lines) across from
  the document's name and number under one hairline; captions in small
  capitals; lines as rows under a 2px rule in the ink with hairlines
  between, figures right-aligned in tabular numerals and money to the
  cent; the totals with the sum owed last and heaviest, under a rule in
  the ink. No shadow, no band, no box but the headline's quiet ground. A
  date the screen says from today is its day on paper, and a moment its
  day, time and zone, the same words for any reader on any day
  (`sayAbsolute`; `format: 'date'` and `'datetime'` say it so on screen). A look's table dress
  is said away again in the look layer, and the room around the sheet in
  the print layer, so no look moves paper. Printed, it is the sheet alone:
  the skip link, the bars and every App navigation are said away in print.

### The kicker over a form's heading

A form's page with no brand row over it opens with the App's name in a small line over its h1, said in
sentence case (`--text-sm`, `--ink-muted`, the UI face), never as a capitalized
tag. It is the published part `kicker`: a theme sets its ground, ink, face,
weight and case like any part (`kicker: { case: 'upper' }` brings the tag
back for a theme whose voice is capitals). A public form's brand row draws the
App's own logo, an icon or a picture, wherever the form is served, a tenant's
host included; the lettered square stands only for an App that has none.

### The intake style of a form with steps

`style: 'intake'` is for a long application, not a wizard. It draws no form
heading and no eyebrow (its page's brand row keeps the App's mark and name,
the name giving way first where room runs out): the step's own title is the h1 (h2 in a dialog), set
tight at a display size (28px on a phone, 32px at a desk, leading 1.05) so a
two-line question reads as one, under a thin bar that says "Step n of m: label" with "Step n of m"
beside it in tabular figures. The step's help and a section's words under
the title are one size (`--text-lg`) and one color (`--ink-muted`), in the
regular weight, with no rule under the section; a checkbox's words are an
answer in the regular weight, and only a question's label stays medium. A
review section is headed by its step's whole title, which wraps in its own
column with Change beside its first line. The actions sit in a bar at the foot of a page
(`.intake-actions`, safe-area aware, no rule over it, 44px targets on a coarse
pointer): on a phone it is the screen's foot and the primary fills the width
beside Back; at a desk the primary is weighted right at its words' width. In a
dialog they stay in the flow. Back is a quiet word, absent on the first step;
the primary says the step's `next` word, `skip` while the step is empty, and
the form's completing word on the last, filled in the theme's primary-action
color. A row of up to three fields stands side by side and stacks under the
container's narrow width. A choice drawn as cards — one answer or several —
is a full-width card a choice: an icon on the left, its words, and a square
at its end that fills in the primary-action color when chosen. At rest a card
wears the field's outline and no fill (`--choice-edge`, `--choice-well`); a
chosen card takes its edge in the primary-action color, and the card in hand
the house ring.
One answer's cards that carry a round mark stand two across at a phone's
width (one where even that is too narrow), so a card's words are not set one
to a line; the mark is the card's `::before`, because UI SDK takes a radio
label's `::after` for its touch target.
Several cards are one group to the keyboard as one answer's radios are: one
Tab stop, the arrows between them, Space to turn one on or off, each saying
`aria-checked`. The form's description is said once, on the first step under
its title, never over the bar on every step. The review is every step's
answers as a summary under its name, a group's answers a short list each by
its label ("Urgent: Yes"), a date said in words, with a quiet Change that opens that
step's fields in place (a step holding a problem opens itself), and holds the
submit until valid; a sensitive value is masked to its last four in tabular
figures with a Change that asks for it again.

Every stepped form says where the reader is one way, the stepper style's and
the intake's, on a page or in a dialog: the thin bar (4px, the primary-action
color on a 9% ink track) with "Step n of m" beside it in tabular figures, the
bar's own name ("Step n of m: label") said to assistive technology and the
count hidden from it. The stepper's row of numbered tabs is gone: it said the
same thing a second way, and ran off a phone at three names. The stepper
keeps the step's name as its h2 under the bar, its primary says Continue (the
step's `next` word when it has one), Back is the same quiet word, its review
the same summaries, and on a phone page its actions pinned to the foot the
same way.

At a desk (1024px and wider, where the page's container has 56rem), a
stepped form drawn as a page — a public form, a signed-in command page, a
stepped New page — sets its steps beside it: the form keeps its 40rem
column and a 300px column to its right lists every step behind a hairline,
sticky as the step scrolls. A step done is a way back to it, its mark filled
in the primary-action color with a check, its name in the ink and under it
what it said in a line or two of small dim text (a yes-or-no says its label
when yes, nothing when no; a sensitive answer its last four). The step in
hand has a ring and the semibold and says `aria-current="step"`; a step ahead
is its name, quiet, and no Tab stop. On the review the list is the names
alone, since the review says every answer. A dialog and a phone draw no
list. The list is in the first frame at any width and shown by the
container, so nothing moves when it appears; its layout is in
`structure.css`, where no look can move it. Cards whose words are short
stand side by side in that column: a label of up to 14 characters alone,
three to a row; a label up to 24 and a line up to 40, two (four of either two
by two); a phone and a dialog keep one card a row. Focus after a step moves with
`preventScroll`, then the page scrolls only when the heading is out of view,
so the page never moves sideways. Enter in a typed answer presses the
primary. The intake's own size, type and page are its on-demand file
(`MultiStepForm.css`), never in the first paint; the outline, ring, optional
word, Show and primary are every quiet form's (`formDress.css`). Its labels, choices, answers and review values wrap, by the
truncation policy.

## Who a screen is for

An App has two readers: the office, and the App's own public (a signed-out visitor, a customer, a patient, a
resident whose role says `portal: true`). One rule says which the reader is (`appAudience.ts` on the server,
`audience.ts` in the client), and every part that is an office tool asks it before it draws. The public is drawn no
search across every table, no settings gear before sign-in, no look picker, no list view switch, column chooser or
record pager; their settings keep their profile and language; a form asks them more gently ("answers need another
look") where the office is told what to fix ("fields need fixing"). Their bell is drawn once a notice has reached
them and not before: who a notice tells is named by the record, not by role, so only their inbox knows. A portal is
never the office's App with the menu taken away. Someone holding an office role beside a portal one is the office.

A moment is said with its time: one still to come keeps it however near, a far one reads by its weekday without this
year, and the zone's name is left off for a reader whose own clock is that zone. Moments drawn together that are all
of today say their time alone. A date and a time is asked with the calendar and a clock beside the text, never by a
typed pattern alone. A list read as records titles each row by the view's `primary` where it names one (a
dashboard's rows and a related list take it too), so a person's own list does not repeat their name on every row.

## Access

Every look, in light and dark, at a desk and on a phone, is held to WCAG
2.2 AA. The rules below are where it was
found not to hold.

- **Focus is the house ring.** Every focusable wears 2px of `--focus`, 2px off
  the edge: the look's own softer tint of its accent where the accent is a
  colour, and in Mono, whose accent is the ink, a ring that is not
  grey: the ink itself (black by day, white by night). 3:1 or better on the grounds a
  ring crosses in both modes (`focus` in the palette; `themeWarnings` checks
  it, and an App that authors only an accent gets the ring in that accent). A
  field in a look shows focus with the ring, never with a border colour
  alone: a look draws its fields' borders itself, and in Mono the border
  already is the accent. The ring stands flush on the field's edge, which
  takes the ring's ink, so the two are one band in every look — a pixel of
  ground between them drew a second box round the first. A Select's button
  and a picker are fields and wear the same ring. In a list the keyboard's place wears the ring
  inset — on the option, where options take focus (a menu, a Select), and
  on the lit option, where the box keeps it (the palette, a picker, the
  query's completions) — never a tint alone, which was 1.04:1 on white.
  A ring drawn inside a filled current item takes that item's ink. The
  ring's corners are the control's own, so a square look's ring is square.
  In an App, anything the keyboard reaches that names no ring of its own
  still wears the house ring, never the browser's blue, and a popup that
  holds its menu's focus draws none round itself: the lit item says where
  the keyboard is. A shape in a chart takes no outline, so a donut's slice
  that drills wears the ring as the outline of its own arc, 2px off it
  (`Chart.tsx`): a widened stroke was cut by the drawing's edge and, on a
  pale slice, could not be told from the slice.
- **Text reads at 4.5:1 on what it sits on**, hover and tints included.
  Placeholders are `--ink-subtle`, not the browser's grey. A loading bar
  stands a tenth into the text ink, at the look's corner (square in Mono):
  on `--raised` it was 1.1:1, a page that looked empty rather than loading. A word on the
  accent takes the ground's ink (`--ground`), never a fixed white: by night the
  accent is light. A status word takes a fifth of the text ink, which held
  it past 4.5:1 on the tint it once sat on; in a look it sits on the row's
  own ground, and a label's chip keeps a lighter tint. An avatar's initials
  take the text ink at 55%, so its slot is a hue, not a contrast. A column
  head is never clipped: a look's heads fit the width the grid sizes them
  for. A control's mark
  (a pencil, a ×) is dimmed by the faint ink, never by opacity. A calendar
  week is not a list row: the looks' row-hover tint stays off it, where it
  took an outside day's faint date to 4.42:1.
- Date-only command fields, filter ranges, value prompts and an App record's
  inline date edits share a themed calendar popover and editable ISO
  (`YYYY-MM-DD`) text. Arrow keys move by day/week, Home/End by week edge,
  Page Up/Down by month; Escape closes the calendar before its enclosing
  dialog. Moving focus inside the composite never commits a filter or an
  autosaving field; leaving it commits valid drafts before a following
  submit. Date-only values never pass through an instant conversion. A date
  and a wall-clock time (a prompt over a timestamp, a tenant's local expiry)
  is the same calendar with the time kept in its text (`YYYY-MM-DD HH:MM`):
  the calendar writes only the date part, and a value with an offset or `Z`
  is refused, because an instant is not a wall time. A stored timestamp
  edited in place on a record keeps its text box.
- **A calendar list's month is one Tab stop**, not a stop per record: the
  grid pattern, its day last visited holding the stop and wearing the ring
  inset. Arrows move by day and week, Home/End to the week's edges, Page
  Up/Down by month (the month turns with the focus); Enter goes into a day —
  its first record, or its "+N more" when all are folded — where Up/Down
  step and Escape comes back to the day. Alt and an arrow still move a
  record. A phone's agenda is a list, and its records stay plain Tab stops.
- **A month in its own room fills the room.** Every week is one height, the
  room the pane has under the grid shared between them, never under the
  day's least (116px) nor over twice it, and a day shows as many records as
  that height holds — never fewer than three — before its "+N more". The
  height is measured before the paint, so nothing moves after it. A month in
  a dashboard or a page section keeps its set height and three a day.
- **A grouped list that can be chosen from chooses by group too**: each
  group's head holds a box for every row of the group loaded here,
  mixed while some are chosen, named "Select all in" and the group.
- **Native controls follow the mode.** The root declares `color-scheme`
  with the theme, so a checkbox, a radio, a date's calendar and the window's
  scroll bar are drawn dark on a dark ground rather than as white squares.
- **A stamp inside the page is an island of the other scheme.**
  `data-theme="light"` on anything but the root (a preview, a printed sheet
  in a dark page) moves every token dark mode moves back to its light value
  and says `color-scheme: light`, whether the page is dark by its own stamp
  or by the system's preference; `data-theme="dark"` does the reverse. The
  names worked out from the palette (`--on-accent`, `--focus`, the field's
  fill, the controls' `--m-*` and `--ui-*`) are worked out again on the
  island, since a custom property is settled where it is written and an
  island would otherwise inherit the page's answer. An island wears the base
  palette, not the look's: a look writes its colours on the root for the
  page's own scheme, and what only a look says (its bar, its rules, its
  chart hues) stays the page's. `test/ui-tokens.test.ts` holds the light
  island to every token the dark blocks move.
- **Forced colours keep every cue.** Under a system contrast theme
  (`forced-colors: active`) backgrounds and shadows are not drawn, so what a
  fill said is said by an outline, which changes no size. A status pill
  wears a 1px edge in the text's colour where the look draws a pill, and its
  dot is the text's colour; what is current, selected, pressed or checked
  (`aria-current`, `aria-selected`, `aria-pressed`, `aria-checked`, a
  control's `data-checked` or `data-selected`: the current menu entry, a
  split's picked row, the chosen tab or segment, a checked choice card)
  wears a 2px inset ring in the text's colour; focus is the ring in the
  system's `Highlight`, 4px on what is chosen, so current, focused and both
  are three rings; a composite field wears it on its box, as it does the
  house ring. The block is unlayered and last in the kit's stylesheet, so
  no look undoes it.
- **A field's edge reads at 3:1** on the field and on what it sits on (WCAG
  1.4.11). Every form control — a text box, a textarea, a Select's button, a
  picker, the query bar, a list's search box and the rail's boxes — outside a
  command form (whose lighter outline the next rule measures) draws its edge
  in `--line-control`, which each look, light and dark, and the database
  browser set beside their hairlines; a Select's hover takes the edge toward
  the ink, never back to a hairline. Only fields wear it: section, card, table
  and divider rules stay `--line`, so the looks stay quiet. Checkboxes and
  radios are the browser's own, whose frame already clears it. Startup warns
  when a custom theme's `lineControl` is under 3:1 on its `surface` or
  `ground`, as it does for text, and for the meaning colors on either.
- **A filled field may drop its edge.** A theme that sets `colors.<mode>.field`
  and `shape.border.control: '0px'` draws the control as a well, no line. That
  is allowed only when the fill stands off both the ground and the surface by
  1.08:1 in light and in dark, which `check` measures (`EDGELESS_FIELD_DELTA`).
  1.08 is the faintest well that still reads on a warm paper ground (Lintel's
  Hearth sits at 1.085 on the ground and 1.17 on white); WCAG 1.4.11 asks for
  3:1 of a control's boundary only where nothing else shows it, and the label
  over the field and a 2px focus edge do. The ink on the fill still clears
  4.5:1. Without the fill delta, `0px` is refused. A command form's fields
  (Standing layout rules) are a clean outline at rest by default, no fill:
  `--field-edge`, the look's `--line-control` where that already stands
  between 3:1 and 4.5:1 on the surface and the ground, else that edge mixed
  toward the surface until it is the lightest at 3.5:1 or more — derived for
  every look, palette and mode and for a `defineTheme` theme alike, never
  authored, and held by `test/field-edge.test.ts`. The edgeless 5% well it
  replaced cleared 1.08:1 and still read as a disabled box. A theme's own
  `field` keeps its fill and the edge its `shape.border.control` says. In
  either the focus ring is the one edge: the field's border is cleared under
  it, because a 1px border inside a 2px ring of one ink drew two lines with a
  seam between them. An empty Select asks in the placeholder's ink ("Choose
  source"), never a dash, and its caret is the chrome's caret-down at 16px in
  the muted ink, drawn as the date's calendar is.
- **Controls stand level.** A field, a select and a button take their height
  from `--control-h` (`shape.height.control`, 32px to 56px, whole pixels). On a
  touch screen (`pointer: coarse`) none is shorter than 44px, whatever the
  theme says, and the density zoom is divided out so the floor is real pixels.
  There are two sizes and no third, by where a control stands. In a form, a
  dialog and a page's head it is the control's own height (`--control-h`; a
  form's is `--form-control-h`, two pixels more for its larger text, and its
  picks and buttons take it with its fields). In a bar or a toolbar (a list's
  search, filters and boxed tabs, a record's actions in the crumb bar, a
  dashboard's windows) it is the compact one (`--control-h-sm`, four pixels
  under). Controls that share a row are one size: no sheet writes a control's
  height as a number, so a theme that makes its fields taller makes its
  toolbars taller with them.
- **A part its caller dresses is the caller's.** A trigger given classes by
  the kit (a filter chip, a tab that opens a menu, an icon button) says
  `data-own` and wears none of the control's own dress: its height, edge and
  padding are the class's alone. Without it the two were added together, and a
  chip stood two pixels over the search box beside it.
- **One popup.** A menu, a listbox, a picker's list, a popover and the
  calendar are the same box: the look's popup corner (`--radius-pop`), the
  stronger line for an edge (a popup lies on the page, and a look without a
  shadow has only the edge to set it off), the same inset, and rows at the
  text's own size on the row's corner (`--radius-item`), never rounder than
  the box. A dialog is a panel and takes the panel's corner.
- **A listbox's trigger is a field.** It holds a value, so it keeps the
  field's edge (3:1) and corner, not a button's softer one; while its list is
  open it wears the focus edge. A button or a menu's trigger whose popup is
  open stands on the raised ground until it closes.
- **A page's blocks agree.** Where a look holds a dashboard's sections in
  panels or cards (`blocks: 'panel'`, `'tile'`, `'card'`), a record's related
  lists and its history are held the same way, beside the side column's
  cards, and those cards take the panel's corner. Where every block is a tile
  (`stat: 'bento'`) one gap separates them all, whichever section holds them:
  a row of four figures in two blocks is four tiles, evenly spaced. Figures
  that share a row are one height, the tallest's.
- **A tab drawn as a box is a toolbar control.** Pill, tint and inverted tabs
  are the compact height and the control's corner, so they stand level with
  the filters beside them and are pills where the look's buttons are; the
  lifted tabs' track is that height.
- **The optional word.** A long form — every command form and New form —
  marks the answers that may be left empty with "(optional)" beside the
  label, and never the required ones with a star: in an application nearly
  every answer is needed, so a star on each was noise. Elsewhere a theme may
  say `recipes.required: 'optional-word'` for the same. Pick one rule per
  form; a mix of both is noise. `aria-required` is said either way.
- **A picked choice.** One of a yes-or-no pair, a row of words or a card
  says it is picked by its edge and an accent tint, and in a pair or a row by
  its words' weight too. Where a look's tint sits close to the field's fill a
  theme says `recipes.choice: 'filled'`: the accent fill with its words in
  the accent's own ink. No look wears it, so it is the brand sheet's
  (`brandLook.css`), fetched only by a theme that picks it: no first
  stylesheet carries it.
- **A drawn checkbox.** The controls draw a checkbox in every theme: a box in
  the field fill and edge, its corner capped at 5px, the accent with a check
  when ticked. It keeps focus, disabled and forced-colors states. It was a
  recipe (`recipes.checkbox`) while a theme chose between that and the
  browser's own box; no theme can ask for the browser's now, so the part is
  off the menu.

- **A chart's first four series read at 3:1** on the card they sit on, in
  every look, light and dark; past four, a chart is a legend's job. Mono's
  greys alternate dark and mid so neighbouring slices differ as well, and
  startup warns when a custom theme's `chart[0]`–`chart[3]` fall short. A
  look's first four are four hues, never two greens (a donut with two read five
  sources as three), and its dark series are the same hues in the same order,
  so a series keeps its color across modes. Up to three lines are named where
  they end, in the muted ink beside a dot of their color, and the key above
  them goes; past three, or where the names would take more than a quarter of
  the width, the key says them. A legend that carries totals (stacked bars,
  columns, a donut) stays.
- **The contrast check measures the grounds a page draws**, not only the
  palette's own pairs (`themeWarnings`, packages/engine/src/shared/theme.ts): muted and
  faint text on the row and hover ground (`--raised`), a tone chip's ink
  (78% of the meaning colour in the text) on its 12% tint, the danger colour
  on its own banner, the focus ring at 3:1 on the page and the row
  ground, and the ink on a matrix's heaviest cell. That tint stops at the
  palette's heat top (`heatTop`): at most 62% of the accent, and no stronger
  than the ink reads on at 4.5:1, so Mono's black or a dark mode's pale
  accent ends its scale early instead of fading its figures. Every
  built-in look and sample App theme passes it.
- **A live region is on the page before its words.** A status that enters
  the accessibility tree already holding its message is not heard: the
  toast speaks through `#toast-live`, emptied and refilled so a repeat is
  said again. An error speaks through `#toast-alert`, assertively, and does
  not time out: it stays, with its ×, until it is dismissed or replaced. Moves (a card, a row, a day) and saves are said there or in
  the board's and list's own polite regions.
- **Dialogs own focus and give it back.** A modal holds Tab and hands focus
  back on close (`Modal.tsx`); the palette is a named modal whose one Tab
  stop is its box. The New form's drawer keeps the list in sight but, like
  a pointer on its scrim, lets nothing past it: it holds Tab, the page behind
  it is inert while it is open (out of the accessibility tree and under no
  finger, as its `aria-modal` says), and when it goes focus returns to the
  button that opened it. The glance (`open:
  'drawer'`) covers the list's right side too, so it is a modal: it takes the
  focus when it opens — on its title, where J, K and Tab start, and which
  wears no ring of its own since the glance's box says where the focus is —
  Tab and Shift+Tab stay in it, and Escape gives the focus back to the row
  it was opened from.
- **The focus is never dropped on the page.** A button that is busy says
  so (`aria-disabled`, its handler refusing a second press) instead of going
  disabled, which drops the focus it holds. A moved item is focused where it
  is drawn, again if it is drawn anew after the move is told.
- **A form says what it needs, not only how it looks.** A required field
  carries `aria-required` beside its star (or its neighbors' optional word),
  a field holding a problem carries
  `aria-invalid` beside the problem it describes, and a step that will not
  go on sends the focus to the field to fix.
  Command-field feedback stays below its input in the same column; showing a
  problem must not narrow or move the control. Invalid controls use the danger
  border alongside the written explanation, while retaining the focus ring.
- **One `<main>`, and a way to it.** The pane a room is drawn in is the
  page's `<main>`; the sidebar is navigation beside it, not inside it. The
  first Tab stop is "Skip to content", which lands on that pane and sits
  inside the top bar's banner landmark (a link outside every landmark is
  skipped by a landmark list). The menu is one Tab stop — its filter, or,
  where an App hides the filter, the current row — and the arrows move from
  there. A menu row's accessible name is its label and then its count
  ("People 48"), so the name holds the words shown (WCAG 2.5.3).
- **Targets are 24px square at least** where they sit among others (a
  card's ⋯, a step of the breadcrumb trail), and 44px where this file asks (the landing's calls to action).
  A line of text is 19px, so a value that is a link (an address, a number, a named record in a record's fields or a
  card's) takes the rest as padding and gives it back as margin: the target grows and the line does not move.
  On a coarse pointer a row's own small controls — the grip, a checklist's
  box, a card's ⋯, a chip's × — take a 44px hit area without growing what
  they draw (structure.css), and so do the chrome's: the trail's steps, a
  Select's button, a list's Export, + filter and Filters, a record's title, a lane's
  +, a dashboard's windows, a folding section's heading and a gantt's bars,
  a date's calendar button and a New sheet's Close. A field cannot take one, so on a phone it is drawn at a target's
  height: a list's search row (the search, and the Filters and sort beside it) at 44px, the sign-in card's fields
  at its submit's 44px, and on a touch screen an App form's fields (a New
  form's, a record's in edit, a command's) at the 44px of the form's own
  actions — a reference's picker fills its box edge to edge, a switch's row
  and a command's choices are 44px rows. Two controls never share a box: a card's ⋯ stands
  in its own column beside the button that opens the card, the
  password's Show beside its field, and a gallery's previous and next beside
  the button that opens the photo, which stops at their columns. A board is a group of lanes, and a
  lane's cards are its list; a record's fields are a `<dl>`.
- **The browser gate reads every room with axe** (`e2e/accessibility.spec.ts`):
  the smoke rooms and the sample Apps' pages, in the App's own look and
  every built-in one, light and dark, failing on a serious or critical
  finding. A finding it lets stand is in its allowlist with the reason.
- **Headings step in order.** A room has one h1 — the record's name, the
  dashboard's, the list's, the table's; on the Workbench's landing, which
  draws no title, a named one that is not drawn. Its sections are h2 and
  what a section holds is h3. A heading's size is its class's, never its
  tag's, so a level can change and the page not.

## What every look shares

Every look carries the same structure (`themeFamilies.css`,
`visualThemes.css`, `themePresets.ts`): a section's 2px rule, one per row;
a table unboxed under its rule; board lanes under a rule; a status said as
its word; a list titled at the list title's step in the look's heading
face; captions and column heads in a darker ink that stays AA and quieter
than the text, crisper hairlines, and each look's tightened corners (Mono
square). A look sets a border's colour and width, never whether it is
there: a room that draws no rule still draws none, and a lane keeps its
border's width, so the drop mark (its edge in the accent) moves nothing.

**Palettes.** A palette is a colour identity, apart from the look: one
registry (`packages/engine/src/shared/lookPalettes.ts`) of fourteen —
Crimson, Safety orange, Amber, Moss, Fern, Emerald, Teal, Sky, Cobalt, Violet, Plum,
Rose, Slate and Ink — each its hue at the depths a look draws it (the
accent as text and fill, a brighter link by night, the pale tint, the
focus ring, a signal fill and the words on it, the lead chart series),
light and dark. Every look offers all fourteen and wears one by default
(Workshop Safety orange, Lumen Cobalt, Mono Ink, its own, Ledger Emerald, in the book's own deeper green, Atelier Safety orange at its rust depth,
Graphite Teal, Gallery Safety orange, Parlor Rose, Signal Violet, Porcelain Cobalt and Storefront Fern); the look keeps its grounds, neutrals, type, shape and
recipes, and decides which roles the hue reaches: Workshop the primary
verb, links, the current tab's rule, the menu's marker, the ring and the
first series, with no tint; Lumen the accent, its tint, links, the ring, the menu's
mark and the first series; Mono the same on its own neutral
tint for what is chosen; Ledger Lumen's reach, and the rules (the double
rule under a table's heads and a page's figures) in the hue, the cover staying the book's green; Atelier Mono's reach with the
primary left the ink and what is chosen on the hue's own wash over its paper; Graphite Lumen's, with the dark menu's marker at the hue's night depth; Gallery and Parlor Lumen's and
the primary's fill. Where a look needs a palette at another depth
(Workshop's own deeper orange ring, each look's own ink for Ink) the
palette says so for that look rather than forking. A palette's lead
series takes the place of the look's nearest hue and the rest are ordered
so every neighbour stays apart for a colour-blind reader.
`test/contrast.test.ts` measures every palette in every look, light and
dark: text and links at 4.5:1, the words on a fill at 4.5:1, the ring at
3:1, adjacent series apart. A reader picks one under Palette in
Preferences; an App with `ui.theme.palette`.

## Composition

The tokens and layout rules make each part look right; what makes a page look
designed is how the parts are chosen and arranged. A design audit of three
Apps built by agents from the docs alone found dashboards and lists came out
well, because their grammar makes the layout decisions itself (metrics share
a strip, charts size themselves), while record pages, forms and pages that
compose related tables came out as database dumps, because nothing said what
they are made of. The site's composition guides (`mistri docs
compose-record-page`, `compose-form`, `compose-overview`, `compose-list`,
`compose-dashboard`, `compose-shell`) say it as "when X, use Y", each rule
pointing at one sample page that already does it; the reasons live here.

- **One skeleton per archetype.** The good record pages in the samples share
  one: a head of name, state and facts; a summary of figures; children as
  tabs; an aside of the parent's card, the current child, the property rail
  and the history. A page built any other way made the reader assemble the
  record. `packages/engine/src/shared/pageAnatomy.ts` is the rule, so the default page and
  the scaffold's are the same page. Three kinds of record read badly in it,
  and each is a word the author chooses, `page(…, { layout })`
  (`packages/engine/src/shared/pageLayouts.ts`): a `conversation` (a repair, a ticket) keeps
  its one timeline last in the main column at a reading measure, so the
  composer ends the thread and lists above it cannot push it down (the
  composer is one field: its words, an editor's toolbar and Send share a clean
  outline at the form edge, Send at its bottom-right, the ring replacing the
  edge, never a box inside a box); a
  `showcase` (a home, a vehicle) puts its photos beside a panel of one to
  three sections and the rest under both at full width, because in the record
  skeleton a phone drew the asking rent and its call to action after every
  list; an `article` (a task, a policy) is one column at `--page-measure`,
  70ch of the body face, because a full-width column of words has no measure.
  A record nobody wrote a page for that a list open to every reader draws
  as a card with a figure and a picture is a showcase of that card: its
  pictures, its figure beside them, its facts under the name — a visitor
  reads a product, not an office's record (`pageAnatomy.ts`, `showcaseOf`).
  A page that names none is given the one its sections already make
  (`chooseLayout`): each archetype is chosen by the section it is named for,
  the photos first, the thread last, the record's own long text with no more
  facts than a rail holds and nothing else, and only where the layout's own
  rule takes the page as written, so the platform never draws what an author
  could not have written. The choice is made when the App is read, from its
  declarations and never from a row, because a page that changed shape
  between records, or once its rows arrived, would be a layout shift every
  time. A written word still matters: it holds the page to the shape and
  refuses a section that breaks it, where a chosen one falls back; `'record'`
  keeps the skeleton on a page that would be chosen as another.
  A layout moves regions and sets the DOM order; it never sets a colour, a
  rule or a type size, which stay the looks' recipes, and no CSS `order` is
  used, so what is read is what is seen. The measure is a structure token no
  look moves. A page's `layout` names a shape from that fixed set, where a
  dashboard's `areas` draws its own grid.
- **The inferred record.** Most records are read on the page nobody wrote: a
  coding agent leaves it undeclared or thin. So an App resource with no page
  is given a whole one (`inferredSections` in `pageAnatomy.ts`), chosen from
  the catalog and the App's declarations, never from a row. The head: the
  name, its column's second line, the status as its dot and word, and at most
  four facts by one rule — what it belongs to, what it is worth, when, how
  many, its second reference; then its rollups while under four; then its own
  figures and short words while under three. A record with a start and an
  end (`starts_at` and `ends_at`, `start_date` and `end_date`) says its when
  as one range, "When: Sep 13, 2026, 2:00 – 4:00 PM", the end never repeating
  the start's day (`spanOf`, `formatSpan`); both ends stay in the form. A
  fact may be a field too: the
  head is the glance, the form is where a value is read whole and set. Under
  it the classic form: a fields section per group the App's form declares,
  titled by the group's label, after an untitled one of what no group holds,
  and one untitled section where none is declared, so no heading repeats the
  record's kind. At a desk a caption sits on an 8rem track beside its value
  (30% of a narrow column), right-aligned so every value in a column starts
  on one line, no rule under a row; two columns where each has 18rem, which
  the side menu's main column beside the aside gives at 1280, else one; a
  value wraps and is never cut, an empty one is kept in its place, quiet; a
  phone keeps the rail's rows. The form leaves out the name, keys, a status a
  machine moves (its verbs set it, the head says it), a reference its card
  says whole, and a value it cannot set that the name already says (a labor
  line named "Labor" does not say Kind: Labor under it); stamps then long text
  come last. Every table that points at
  the record and that the reader's catalog holds is a tab, in the order the
  schema declares them, each with its count — the strip's counts are one read,
  and each tab keeps two figures' room from the first paint — and the history
  is the last tab where the App keeps one, read when it is opened. A list
  alone says its count beside its heading. Beside them, a card for each
  reference whose record has two things to say (three at most) and the
  current child; under the stacking width they follow the form, on a phone
  inline. A page the App declares is drawn as written.
- **The inferred list.** Most lists are the ones nobody arranged: a
  `listView(label, table)` and nothing else. A list that names its columns
  or a presentation was arranged, and is left as declared. Each part the
  unarranged list leaves out is
  chosen (`listInference.ts`) from the catalog and the App's declarations,
  never from a row, so the first question is known before anything is read.
  Columns: the name, with a unique code as its second line, then the state,
  what it belongs to by name, one date (due, else start, else created), the
  money, then short words and figures, seven at most; never the key beside a
  name, a column the schema pins to one value (the vocabulary says so; a
  distinct read per column would cost a statement each), long text, a value
  said twice, a second date or an address past its first part. Order:
  soonest due first where a state and a date say there is work to do,
  newest first otherwise, by name with neither, never by key. Tabs: Open,
  each open state while two to five, Done, All. Filters: vocabularies,
  references to fifty records or fewer, the one date. A declared part is
  drawn as written and the rest are still inferred.
- **The inferred board.** A machine of three to seven open states is a board
  as well as rows: a List | Board switch at the end of the filter bar, the
  reader's choice kept in their browser, since it is how they read and not
  what they ask. Lanes in the machine's order, the final states together in
  one folded Done lane that is absent where the tab cannot hold a finished
  record (a lane saying 0 of what the tab left out is noise); a card is the
  name, its owner, the date and the priority toned. A drop runs the one verb
  between the two states or is refused with the reason.
- **The inferred overview.** An App with no home starts on its main table's
  overview: the state strip, overdue or due today, the reader's own, the
  newest — each only where the table can answer it, four statements at most
  (a list under it says no total), composed into the first document. The
  reader's own says it is empty rather than leaving: a section that comes
  and goes by the reader moves the page under them. The head is the house head, titled
  Overview; nothing is written about the App that the App did not say.
- **The aside is a budget.** It is a third of the record, 256px to 320px
  (16rem to 20rem): two columns of text, a card or a rail. A ratio rather than
  a fixed column, because the menu takes its share of the pane first: fixed at
  320px it left the main column 487px beside the side menu at 1280, three
  figures a pixel short of a row and a related list a column short. As a
  third it keeps 320px in the top menu's shell, where the main column is
  715px and holds four figures and four columns, and gives the side menu's
  main column 538px — three figures and four short columns — growing back to
  320px by about 1450px. The floor holds a rail's 5.5rem caption beside
  an editable value and its pencil. Beside it metric cards wrap, which is why
  the head's figures are a summary, not cards. The scaffold still draws the
  top menu, folded to a bar's seven entries, even for an App with many
  tables: the anatomy's summary is up to four figures, which need 660px, so
  beside the side menu they wrap until about 1480px, and one page for the
  default and the scaffold is worth more than the menu. An author who chooses
  the side menu (Depot) keeps a summary to three. `check --design` judges a
  page at the width its shell leaves, a column by what it holds (a moment
  176px, a day 112, a number 88, words 120).
- **Groups are nouns.** A form or a page grouped by type (Dates, Links,
  Address) is a catalog read aloud; grouped by what the reader is doing
  (Person, Lead, Contact) it is a form.
- **A record is named in words.** "Visit #12" and a bare "B103" say where a
  row is stored, not what it is; the parent's name and a word that tells
  siblings apart ("Maple Court B103", "Ada Park · follow-up") say it. On
  the parent's own page its children's names say only the word ("follow-up"),
  and the column that points back at the parent is left out: both hold one
  value there, the record the page is already about.
- **A rail is caption beside value.** A property rail of one field keeps its
  caption; a lone date under the rail's title reads as a stray value.
- **The shell is chosen.** The look, the mark and a grouped menu carry more
  of an App's character than any section, and the default look with a flat
  menu of table icons reads as unstyled; the scaffold chooses all three so
  that no App starts there.
- **A worked example beats a description.** An agent matches a picture
  better than it follows prose, so each guide shows its sample page, and the
  agent's acceptance is its own screenshot graded against a short rubric
  (the agent guide), not a claim that the page "follows the rules".

## Enforcement

`test/prose.test.ts` keeps counts honest; `check-client-geometry.mjs`
keeps measurement zoom-aware; `check-client-motion.mjs` keeps motion inside the doctrine; `check-client-shape.mjs` keeps every corner
and lift on the look's tokens; `check-client-copy.mjs` keeps every word the
platform says in the catalog; the e2e crash tripwire keeps every walk
honest, and fails as well on a section its error boundary caught
(`[data-section-error]`) and on any Content-Security-Policy violation;
`test/repo/reduced-motion.test.ts` keeps motion rule 6 true of
every stylesheet the client ships; `test/repo/type-weight.test.ts` keeps
every stylesheet at or under weight 700;
`e2e/theme-families.spec.ts` measures AA, the type scale, quiet status
words and unclipped column heads in every look. When a new rule here is cheap to make executable, make it
executable — a manual ritual is a rule that fails silently on the day
it matters.

What cannot be made executable is made visible: `scripts/visual-matrix.mjs`
holds each page in every look, and `scripts/surface-atlas.mjs` holds every
*kind* of surface beside the others (`.visual/atlas.html`), so a dialog's
field, a New form's and a public form's are read in one row. Drift between
kinds (a label's size, an optional word, a button's order or color, an empty
sentence) is fixed toward the rule here, or the rule is amended.

## Interface language

Framework words belong to the typed message catalog: the words every room
shares in `packages/kit/src/client/messages.ts`, and each module's own in a table beside it
under `src/client/copy/<room>/`, keyed by what it means, with `{name}` holes
the key's text types and `{ one, other }` forms chosen by count. A module's
table travels with the module, so copy loaded on demand stays on demand;
the build shortens its keys, so a key is always written as a string where
it is said.
`test/check-client-copy.mjs` fails on a text literal in JSX or a sentence in a
client module outside the catalog. English is the fallback, and full framework
catalogs ship for `es`, `fr`, `de`, `pt`, `ja`, and `ar` with key-parity checks.
Preferences selects a language
per App in the browser; subscribing controls update without remounting forms or
changing drafts. Formatting remains governed by `ui.locale`, currency and timezone.
Never translate identifiers, queries, permissions or stored values. An App's
own words are its `messages/<locale>.ts` catalogs (ICU MessageFormat), named
where a caption goes with `msg(key, args?)`; the server says every caption in
the reader's language (their row's tag, their tenant's, the browser's on a
public page, the App's) before the payload leaves it, so the browser draws
plain strings and never holds another language's. Addresses stay in the App's
own words: a tab's slug and a section's window key are the source's in every
language.
