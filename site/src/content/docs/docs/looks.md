---
title: Looks
description: Dress an App in one of eleven built-in looks, adjust its accent and corners, or register a look of your own.
keywords: [theme, look, style, colors, dark mode, branding, accent, font, palette, design]
---

Dress an App in one of eleven built-in looks, adjust its accent and corners, or register a look of your own.

```ts title="examples/apps/lintel/app.ts"
  ui: {
    logo: 'buildings',
    theme: { preset: 'lintel' },
    customThemes: [lintel, blueprint, hearth, tidelight],
    shell: {
      placement: 'side',
      rail: true,
```

See it in the sample (`examples/apps/lintel/app.ts:176`): Lintel names a look of its own (Lumen with one recipe changed, `theme.ts`), offers three more in the reader's picker ([Blueprint](/docs/themes/#a-look-of-your-own), Hearth, `hearth.ts`, and [Tidelight](/docs/themes/#a-brand-in-one-block)), and folds its side menu to a rail. `ui: { theme: { preset: 'sage' } }` picks another built-in look, `palette: 'cobalt'` one of the fourteen palettes every look offers; `theme: { accent: '#2258cf', radius: '8px' }` adjusts the accent and corners of the one it names.

![Lintel's leases in Lumen: a stone menu with the current room in a soft blue pill, the table on white, statuses as a dot and a word, the current tab underlined in blue.](../../../assets/looks/lumen.webp)

## What you'll see

- The same rooms, structure and type scale in every look, light and dark; a look changes color, face and corners, never what is shown or who may change it.
- Readers may pick another look, one of the fourteen palettes, and System, Light or Dark under Preferences, kept in their browser; the App's choice is the default.
- The accent dresses the selected tab, links, the filled button and the first series of every chart; the database browser and the Workbench keep their own look.

## The eleven, side by side

Lintel's leases in each look. Every component in every look is in the [component showcase](/components/).

<div class="tw-looks">
<figure>

<figcaption><strong>Workshop</strong> — the default. A shop floor's paper and ink, the paper on the frame: a grained paper bar and menu and a paper band behind each page's head, the work on white, Barlow with titles in its condensed bold in sentence case and the App's name in condensed capitals, square 2px corners, hairlines, and one restrained accent — the filled primary key, links, the current tab's rule, the menu's marker beside a soft tint, the focus ring and the first chart series; Safety orange unless a palette is named.</figcaption>
</figure>
<figure>

![Lintel's leases in Lumen: a stone menu with the current room in a soft blue pill, the table on white, statuses as a dot and a word, the current tab underlined in blue.](../../../assets/looks/lumen.webp)

<figcaption><strong>Lumen</strong> — a precision workspace set in Inter with lining tabular figures: white surface cards lifted on a cool slate ground, a navy primary, statuses as dotted tinted pills, stat cards with tinted marks and sparklines, framed data tables, gradient charts and boards headed by strip lanes; Cobalt unless a palette is named. Opt in with <code>preset: 'lumen'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Mono: black and white, the current tab and room inverted, monospace tabs and column heads, links underlined.](../../../assets/looks/mono.webp)

<figcaption><strong>Mono</strong> — black and white: square corners, monospace labels, the current tab inverted. Opt in with <code>preset: 'mono'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Sage: a warm ground with the menu on it, the list open on it under hairlines, the chosen tab in a soft tint, names in green and statuses as tinted pills.](../../../assets/looks/sage.webp)

<figcaption><strong>Sage</strong> — a soft workspace: a dashboard's panels in white on cream, tables open on the ground, sage-green charts, statuses as tinted pills. Opt in with <code>preset: 'sage'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Ledger: green-tinted paper on faint graph paper under a dark green menu, figures and column heads in a monospace, the column heads closed with a double rule.](../../../assets/looks/ledger.webp)

<figcaption><strong>Ledger</strong> — a bookkeeper's desk: green-tinted paper on faint graph paper, a dark green cover for the menu, figures, ids and labels in a monospace, field groups and sections as ruled boxes, a double rule under every table's column heads, and one deep ledger green. Opt in with <code>preset: 'ledger'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Atelier: warm paper with the menu on it, the list's name large in a serif, column heads in quiet sentence case over one rule in the ink, a row's name underlined, statuses as a dot and a word, links in rust.](../../../assets/looks/atelier.webp)

<figcaption><strong>Atelier</strong> — a printed page: warm paper, the machine's book serif for titles and large figures, sections named in small capitals, column heads in sentence case, a row opened by its underlined name, nothing boxed and nothing floating; the primary button in the ink and a rust second color unless a palette is named, on paper that stays warm under every one. For what is read more than it is worked. Opt in with <code>preset: 'atelier'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Graphite: a near-black menu beside a cool gray page, the tabs as keys in a sunken track with the current one lifted, the list a white card with column heads in monospace capitals on a band, statuses as dotted pills.](../../../assets/looks/graphite.webp)

<figcaption><strong>Graphite</strong> — an instrument: cool grays under a white page, a near-black menu by day and by night, labels in tracked monospace capitals, tabs as keys in a sunken track, a list's heads on a band over rows that tint under the pointer, figures as the cells of one card and statuses as dotted pills; one primary, the ink, and one cyan signal unless a palette is named. Tight and compact, for people in it all day. Opt in with <code>preset: 'graphite'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Bloom: a cool gray page, the menu a white card standing off the window's edge, the list one white tile with its rows ruled apart, the tabs and buttons as pills in slate.](../../../assets/looks/bloom.webp)

<figcaption><strong>Bloom</strong> — soft and round: a ground in the palette's faintest tint (gray under Slate, its default) with everything on it a white tile, the menu a card standing off the window's edge, a dashboard's figures as wells in the tint, a record's states as one segmented bar, a list as one tile with its rows ruled apart, buttons and tabs as pills and the primary one in the hue itself. Opt in with <code>preset: 'bloom'</code>.</figcaption>
</figure>
<figure>

<figcaption><strong>Gallery</strong> — editorial catalog and storefront: warm linen ground with lifted white tiles, book-serif display headlines, rounded controls and accent primary buttons, open tables and quiet nav, designed for public custom sites and visual catalogs (demonstrated in Foundry Market). Opt in with <code>preset: 'gallery'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Parlor: a peach menu with the current room in a blush pill, warm sand hero header, pill tabs and quiet filters, a white card table in Onest, and Gabarito bold headings in navy ink.](../../../assets/looks/parlor.webp)

<figcaption><strong>Parlor</strong> — warm and friendly front-of-house workspace: warm stone ground, a peach wash on the menu, deep navy ink, and confident raspberry for what to do next (deep plum-eggplant with soft rose in dark mode). Gabarito sets names, titles and figures; Onest carries the rest. Generous corners (12px controls, 20px panels), soft elevation, pill nav and tabs, and hero record heads. Opt in with <code>preset: 'parlor'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Signal: a cool mineral-chalk menu with a crisp white recessed active slot and electric Violet left rail, an edge-to-edge dot-matrix drafting canvas, regular-weight Geist Mono title and rule-underlined tabs, solid filters, and a crisp 1px white card table in Inter with dotted statuses.](../../../assets/looks/signal.webp)

<figcaption><strong>Signal</strong> — a Swiss dot-matrix data journal and telemetry workspace: an edge-to-edge blueprint pane (<code>pane: 'edge'</code>) dotted with drafting dots (deep obsidian in dark mode), crisp 1px white cards with razor 0px controls and 2px panels, calm regular-weight (400) oversized Geist Mono titles, headings and KPI figures beside tracked uppercase micro-labels and recessed-slot nav over Inter tables and prose, inverted-ink primary actions, segmented switches and telemetry workflow bar, dot statuses, electric Violet accent and high-chroma telemetry charts. Opt in with <code>preset: 'signal'</code>.</figcaption>
</figure>
</div>

## Recipes, look by look

Each part's treatment in each look, as `mistri theme show <look>` prints it. A theme that `extends` a look starts from its column; `mistri theme show . --diff lumen` says what yours changes.

| Part | Workshop | Lumen | Mono | Sage | Ledger | Atelier | Graphite | Bloom | Gallery | Parlor | Signal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `nav` | `slot` | `pill` | `inverted` | `quiet` | `wash` | `quiet` | `slot` | `float` | `quiet` | `pill` | `slot` |
| `bar` | `ruled` | `airy` | `ruled` | `soft` | `dark` | `plain` | `dark` | `soft` | `plain` | `soft` | `ruled` |
| `tabs` | `rule` | `underline` | `inverted` | `tint` | `rule` | `rule` | `lifted` | `pill` | `rule` | `pill` | `rule` |
| `windows` | `segmented` | `lifted` | `segmented` | `tint` | `segmented` | `tint` | `segmented` | `lifted` | `lifted` | `lifted` | `segmented` |
| `stat` | `divided` | `icon` | `framed` | `panel` | `divided` | `plain` | `panel` | `bento` | `plain` | `panel` | `divided` |
| `section` | `open` | `card` | `open` | `panel` | `panel` | `open` | `card` | `panel` | `panel` | `panel` | `card` |
| `fields` | `open` | `card` | `open` | `panel` | `panel` | `rail` | `card` | `panel` | `panel` | `card` | `card` |
| `table` | `open` | `card` | `open` | `hairline` | `banded` | `open` | `card` | `rows` | `open` | `card` | `card` |
| `status` | `dot` | `pill-dot` | `dot` | `pill` | `quiet` | `quiet` | `pill-dot` | `pill` | `pill` | `pill` | `dot` |
| `board` | `ruled` | `strip` | `ruled` | `soft` | `ruled` | `ruled` | `strip` | `soft` | `ruled` | `soft` | `ruled` |
| `chart` | `plain` | `gradient` | `plain` | `wash` | `plain` | `line` | `gradient` | `wash` | `line` | `wash` | `line` |
| `buttons` | `keyed` | `raised` | `accent` | `accent` | `accent` | `accent` | `accent` | `accent` | `accent` | `accent` | `accent` |
| `links` | `plain` | `plain` | `underline` | `plain` | `plain` | `name` | `plain` | `plain` | `name` | `plain` | `plain` |
| `rules` | `hairline` | `hairline` | `ink` | `hairline` | `double` | `ink` | `hairline` | `hairline` | `hairline` | `hairline` | `hairline` |
| `avatar` | `plain` | `round` | `plain` | `large` | `plain` | `plain` | `plain` | `round` | `plain` | `round` | `plain` |
| `workflow` | `markers` | `markers` | `markers` | `markers` | `markers` | `markers` | `pills` | `segments` | `markers` | `pills` | `segments` |
| `banner` | `plain` | `plain` | `tint` | `tint` | `plain` | `plain` | `plain` | `gradient` | `plain` | `tint` | `plain` |
| `steps` | `strip` | `strip` | `flat` | `flat` | `strip` | `strip` | `strip` | `tinted` | `tinted` | `tinted` | `strip` |
| `lanes` | `tag` | `tint` | `tint` | `tint` | `plain` | `plain` | `tag` | `tint` | `plain` | `tint` | `tag` |
| `header` | `band` | `plain` | `plain` | `band` | `plain` | `plain` | `plain` | `plain` | `plain` | `hero` | `plain` |
| `pane` | `inset` | `inset` | `inset` | `inset` | `inset` | `inset` | `inset` | `inset` | `inset` | `inset` | `edge` |
| `filters` | `solid` | `solid` | `solid` | `solid` | `solid` | `quiet` | `solid` | `solid` | `quiet` | `quiet` | `solid` |
| `required` | `star` | `star` | `star` | `star` | `star` | `optional-word` | `star` | `star` | `optional-word` | `optional-word` | `star` |
| `formStep` | `plain` | `plain` | `plain` | `plain` | `plain` | `ruled` | `ruled` | `plain` | `ruled` | `ruled` | `plain` |
| `actionBar` | `plain` | `plain` | `plain` | `plain` | `plain` | `plain` | `plain` | `raised` | `plain` | `raised` | `plain` |
| `choice` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` |

## Type, look by look

The type roles each look says (`type.roles`, [Theme recipes](/docs/theme-recipes/#type)); a role it leaves out is drawn as the platform draws it.

| Role | Workshop | Lumen | Mono | Sage | Ledger | Atelier | Graphite | Bloom | Gallery | Parlor | Signal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `title` | condensed, 28px, 700 | 26px, 600, -0.022em | 30px, 700 | 28px, 600, -0.02em | 26px, 600, -0.01em | serif, 30px, 400, -0.01em | 600, -0.015em | 30px, 700, -0.02em | serif, 34px, 500, -0.02em | Gabarito, 34px, 700, -0.02em | Geist Mono, 34px, 400, -0.03em |
| `heading` | condensed, 23px, 700 | 21px, 600, -0.018em | | 22px, 600, -0.015em | 20px, 600, -0.018em | serif, 26px, 400, -0.01em | | | serif, 26px, 500, -0.015em | Gabarito, 26px, 700, -0.015em | Geist Mono, 21px, 400, -0.025em |
| `section` | 15px, 600 | 15px, 600, -0.01em | | 16px, 600 | `data`, 12px, 500, `upper` | 12px, 600, `upper`, 0.09em | `mono`, 12px, 600, `upper` | 16px, 600, -0.01em | 12px, 600, `upper`, 0.08em | 17px, 600, -0.01em | Geist Mono, 14px, 500, -0.01em |
| `label` | 12px, 600 | | `mono`, `upper` | 500 | `data`, 500, `upper` | `small-caps`, 0.05em | `mono`, 11px, 500, `upper` | | | 12.5px, 500 | `code`, 11.5px, 500, `upper`, 0.06em |
| `figure` | condensed, 38px, 700, `tnum` | 26px, 600, -0.025em, `tnum` | `mono`, 700 | 28px, 600, -0.02em, `tnum` | `data`, 30px, 500, `tnum` | serif, 34px, 400, -0.01em, `lnum` | `mono`, 500, `tnum` | 32px, 700, -0.03em | serif, 34px, 500, -0.015em, `lnum` | Gabarito, 32px, 700, -0.025em, `tnum` | Geist Mono, 30px, 400, -0.03em, `tnum` |
| `nav` | 500 | | `mono`, `upper` | | 400 | | | | | 500 | `code`, 400 |

## When to use it, and when not

- Use a built-in look (`preset`) for almost every App: Workshop for operations and field work, Lumen for a polished workspace product, Mono for dense daily operations, Sage for a soft workspace, Ledger for books, figures and records kept in ruled columns, Atelier for what is read more than it is worked (a client's portal, a report), Graphite for a dense console people are in all day, Bloom for a friendly product people meet now and then, Gallery for editorial public sites, curated catalogs and storefronts, Parlor for warm, welcoming front-of-house practices, clinics and service workspaces, Signal for Swiss dot-matrix telemetry dashboards, rankings, and high-clarity data journals.
- Use `accent`, `radius` and `font` to carry a brand's color into a built-in look without leaving it.
- Use [`defineTheme`](/docs/themes/) when a brand needs its own grounds and inks or another look's treatments; [Themes and branding](/docs/themes/#three-themes-to-start-from) has three to copy.

## Options

| Key | What it does | Default | Status |
| --- | --- | --- | --- |
| `ui.theme.preset` | `workshop`, `lumen`, `mono`, `sage`, `ledger`, `atelier`, `graphite`, `bloom`, `gallery`, `parlor`, `signal`, or a registered look's id | `workshop` | Stable |
| `ui.theme.palette` | One of fourteen palettes every built-in look offers: `crimson`, `safety`, `amber`, `moss`, `fern`, `emerald`, `teal`, `sky`, `cobalt`, `violet`, `plum`, `rose`, `slate`, `ink` | Workshop, Atelier and Gallery `safety`, Lumen `cobalt`, Signal `violet`, Ledger `emerald`, Graphite `teal`, Bloom `slate`, Parlor `rose`, Mono and Sage `ink` | Stable |
| `ui.theme.accent` | One color, or `{ light, dark }`; one color is mixed toward white on dark | the look's | Stable |
| `ui.theme.radius`, `font` | Corners (Mono keeps its square ones) and the interface face | the look's | Stable |
| `ui.customThemes` | Up to 20 themes of the App's own from `defineTheme`, offered in the reader's picker; `ui.theme.preset` names one as the App's look | none | Stable |

`mistri check` refuses a color under 4.5:1 for text or 3:1 for a control, and chart series too close for color-blind readers. Every key: [ui reference](/docs/dsl-ui/#uitheme).

## Common mistakes

- A misspelled `preset` is a type error → use one of the eleven ids, or register a `defineTheme` result in `ui.customThemes` and name its id.
- A contrast failure in `mistri check` → change the color it names (`accent`, `lineControl`, `chart[2]`) until text reaches 4.5:1 and a control's edge 3:1.
- A font that never shows → `type.font` names installed faces only; mistri fetches none, so list a fallback stack.
- Grounds and inks set through `accent` → `accent` is one color; for grounds, register a look with `defineTheme`.

## Related

- [Navigation and the shell](/docs/nav-and-shell/): the menu and bar each look dresses.
- [Design checks](/docs/design-lint/): `mistri shot --theme all` and what the checks flag in each look.
- [Custom components](/docs/custom-components/): drawing with the looks' tokens, so every look dresses your component.
- [Component showcase](/components/): every block in every look, light and dark.
