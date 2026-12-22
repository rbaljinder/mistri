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

See it in the sample (`examples/apps/lintel/app.ts:176`): Lintel names a look of its own (Lumen in its own blue, `theme.ts`), offers three more in the reader's picker ([Blueprint](/docs/themes/#a-look-of-your-own), Hearth, `hearth.ts`, and [Tidelight](/docs/themes/#a-brand-in-one-block)), and folds its side menu to a rail. `ui: { theme: { preset: 'atelier' } }` picks another built-in look, `palette: 'cobalt'` one of the fourteen palettes every look offers; `theme: { accent: '#2258cf', radius: '8px' }` adjusts the accent and corners of the one it names.

![Lintel's leases in Lumen: a pale menu with the current room in a soft blue pill, the table on white, statuses as a dot and a word, the current tab underlined in blue.](../../../assets/looks/lumen.webp)

## What you'll see

- The same rooms, structure and type scale in every look, light and dark; a look changes color, face and corners, never what is shown or who may change it.
- Readers may pick another look, one of the fourteen palettes, and System, Light or Dark under Preferences, kept in their browser; the App's choice is the default.
- The accent dresses the selected tab, links, the filled button and the first series of every chart; the database browser and the Workbench keep their own look.

## The eleven, side by side

Lintel's leases in each look. Every component in every look is in the [component showcase](/components/).

<div class="tw-looks">
<figure>

![Lintel's leases in Workshop: warm grained stone frame with Barlow condensed headings, square 2px corners, safety-orange primary button and active rule, and hairline table rows on pure white.](../../../assets/looks/workshop.webp)

<figcaption><strong>Workshop</strong> — the default. A shop floor's paper and ink, the paper on the frame: a grained paper bar and menu and a paper band behind each page's head, the work on white, Barlow with titles in its condensed bold in sentence case and the App's name in condensed capitals, square 2px corners, hairlines, and one restrained accent — the filled primary key, links, the current tab's rule, the menu's marker beside a soft tint, the focus ring and the first chart series; Safety orange unless a palette is named.</figcaption>
</figure>
<figure>

![Lintel's leases in Lumen: a pale menu with the current room in a soft blue pill, the table on white, statuses as a dot and a word, the current tab underlined in blue.](../../../assets/looks/lumen.webp)

<figcaption><strong>Lumen</strong> — a calm workspace set in Inter with lining tabular figures: one white sheet beside a cool slate menu, a navy primary, lists, records and forms open under hairlines with only the figures and a board's cards boxed, statuses as a dot and a word, and line charts; Cobalt unless a palette is named. Opt in with <code>preset: 'lumen'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Mono: black and white, the current tab and room inverted, the menu and the column heads in monospace capitals, links underlined.](../../../assets/looks/mono.webp)

<figcaption><strong>Mono</strong> — black and white: square corners, monospace labels, the current tab inverted. Opt in with <code>preset: 'mono'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Ledger: green-tinted paper under a dark green menu, names in a sans and dates and amounts in a monospace, every other row on a faint band, the column heads closed with a double rule.](../../../assets/looks/ledger.webp)

<figcaption><strong>Ledger</strong> — a bookkeeper's desk: green-tinted paper, a dark green cover for the menu, amounts, dates and ids in a monospace with everything read in a sans, rows on a faint band, sections open on the page, a double rule under a table's column heads and a dashboard's figures, and one deep ledger green. Opt in with <code>preset: 'ledger'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Atelier: warm paper with the menu on it, the list's name large in a serif, column heads in quiet sentence case over one rule in the ink, a row's name underlined, statuses as a dot and a word, links in rust.](../../../assets/looks/atelier.webp)

<figcaption><strong>Atelier</strong> — a printed page: warm paper, the machine's book serif for titles and large figures, sections named in small capitals, column heads in sentence case, a row opened by its underlined name, nothing boxed and nothing floating; the primary button in the ink and a rust second color unless a palette is named, on paper that stays warm under every one. For what is read more than it is worked. Opt in with <code>preset: 'atelier'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Graphite: a near-black menu beside a cool gray page, the tabs as keys in a sunken track with the current one lifted, the list a white card with column heads in monospace capitals on a band, statuses as a dot and a word.](../../../assets/looks/graphite.webp)

<figcaption><strong>Graphite</strong> — an instrument: white cards on a cool gray page, a near-black menu by day and by night, column heads and figure names in tracked monospace capitals and everything else in a sans, tabs as keys in a sunken track, a list's heads on a band over rows that tint under the pointer, figures as the cells of one card and statuses as a dot and a word; one primary, the ink, and one teal signal unless a palette is named, with nothing else lit. Tight and compact, for people in it all day. Opt in with <code>preset: 'graphite'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Gallery: a white page beside a warm linen menu, a book-serif title, an open table under hairlines and pill status marks.](../../../assets/looks/gallery.webp)

<figcaption><strong>Gallery</strong> — a gallery wall: a white page, pictures hung on it with no box and their words under them, and what is written down on warm linen mounts with no edge; titles, sections and figures in a book serif, in sentence case, round controls, and the accent kept for the one primary button, links and the current tab. For public sites and catalogs that are led by their photographs (Foundry Market wears it). Opt in with <code>preset: 'gallery'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Parlor: a peach menu with the current room in a blush pill, warm sand hero header, pill tabs and quiet filters, a white card table in Onest, and Gabarito bold headings in navy ink.](../../../assets/looks/parlor.webp)

<figcaption><strong>Parlor</strong> — warm and friendly front-of-house workspace: warm stone ground, a peach wash on the menu, deep navy ink, and confident raspberry for what to do next (deep plum-eggplant with soft rose in dark mode). Gabarito sets names, titles and figures; Onest carries the rest. Generous corners (12px controls, 20px panels), soft elevation, pill nav and tabs, and hero record heads. Opt in with <code>preset: 'parlor'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Signal: a cool mineral-chalk menu with a crisp white recessed active slot and electric Violet left rail, an edge-to-edge dot-matrix drafting canvas, regular-weight Geist Mono title and rule-underlined tabs, solid filters, and a crisp 1px white card table in Inter with dotted statuses.](../../../assets/looks/signal.webp)

<figcaption><strong>Signal</strong> — a Swiss dot-matrix data journal and telemetry workspace: an edge-to-edge blueprint pane (<code>pane: 'edge'</code>) dotted with drafting dots (deep obsidian in dark mode), crisp 1px white cards with razor 0px controls and 2px panels, calm regular-weight (400) oversized Geist Mono titles, headings and KPI figures beside tracked uppercase micro-labels and recessed-slot nav over Inter tables and prose, inverted-ink primary actions, segmented switches and telemetry workflow bar, dot statuses, electric Violet accent and high-chroma telemetry charts. Opt in with <code>preset: 'signal'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Porcelain: a warm alabaster sidebar with a crisp floating white active slot beside an edge-to-edge pure porcelain-white canvas, unboxed tabular row count, mineral-indigo underlined active tab, borderless inline ghost filters, hairline table rows, and quiet dot statuses in optical Inter.](../../../assets/looks/porcelain.webp)

<figcaption><strong>Porcelain</strong> — quiet neo-minimalist workspace by day and atmospheric Obsidian dark studio by night: warm alabaster sidebar with a floating white active slot beside an edge-to-edge porcelain-white sheet parted by whisper hairlines (layered obsidian-slate with subtle top-edge sheen and ice-indigo micro-accents in dark mode), optical Inter typography, borderless inline ghost filters, unboxed tabular counts, open divided KPI strips, and quiet dot statuses. Opt in with <code>preset: 'porcelain'</code>.</figcaption>
</figure>
<figure>

![Lintel's leases in Storefront: warm alabaster frame, crisp 2px architectural corners, Newsreader serif title over optical Inter hairline rows, obsidian primary CTA, and botanical Fern accents.](../../../assets/looks/storefront.webp)

<figcaption><strong>Storefront</strong> — architectural editorial commerce: pure white cards and warm alabaster/sand surface alternation, crisp 2px architectural corners (4px panels) with flat hairline borders, Newsreader editorial serif headings and prices over optical Inter UI with tracked uppercase micro-labels, monochrome obsidian primary CTA, airy rhythm, and muted botanical Fern default palette. Pairs cleanly with <code>ui.shell.layout: 'storefront'</code> (<a href="/docs/storefront/">Storefront guide</a>). Opt in with <code>preset: 'storefront'</code>.</figcaption>
</figure>
</div>

## Recipes, look by look

Each part's treatment in each look, as `mistri theme show <look>` prints it. A theme that `extends` a look starts from its column; `mistri theme show . --diff lumen` says what yours changes.

| Part | Workshop | Lumen | Mono | Ledger | Atelier | Graphite | Gallery | Parlor | Signal | Porcelain | Storefront |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `nav` | `slot` | `pill` | `inverted` | `wash` | `quiet` | `slot` | `quiet` | `pill` | `slot` | `slot` | `quiet` |
| `bar` | `ruled` | `airy` | `ruled` | `dark` | `plain` | `dark` | `plain` | `soft` | `ruled` | `plain` | `airy` |
| `tabs` | `rule` | `underline` | `inverted` | `rule` | `rule` | `lifted` | `rule` | `pill` | `rule` | `underline` | `underline` |
| `windows` | `segmented` | `lifted` | `segmented` | `segmented` | `tint` | `lifted` | `lifted` | `lifted` | `segmented` | `tint` | `tint` |
| `stat` | `divided` | `divided` | `framed` | `divided` | `plain` | `panel` | `plain` | `panel` | `divided` | `divided` | `divided` |
| `section` | `open` | `open` | `open` | `open` | `open` | `card` | `panel` | `panel` | `card` | `open` | `card` |
| `fields` | `open` | `rail` | `open` | `rail` | `rail` | `card` | `panel` | `card` | `card` | `card` | `card` |
| `table` | `open` | `quiet` | `open` | `banded` | `open` | `card` | `hairline` | `card` | `card` | `hairline` | `hairline` |
| `status` | `dot` | `quiet` | `dot` | `quiet` | `quiet` | `dot` | `pill` | `pill` | `dot` | `quiet` | `pill` |
| `cards` | `framed` | `framed` | `framed` | `framed` | `framed` | `framed` | `open` | `framed` | `framed` | `framed` | `framed` |
| `board` | `ruled` | `plain` | `ruled` | `ruled` | `ruled` | `plain` | `ruled` | `soft` | `ruled` | `strip` | `strip` |
| `chart` | `plain` | `line` | `plain` | `plain` | `line` | `line` | `line` | `wash` | `line` | `line` | `line` |
| `buttons` | `keyed` | `raised` | `accent` | `accent` | `accent` | `accent` | `accent` | `accent` | `accent` | `accent` | `raised` |
| `links` | `plain` | `plain` | `underline` | `plain` | `name` | `plain` | `plain` | `plain` | `plain` | `plain` | `plain` |
| `rules` | `hairline` | `hairline` | `ink` | `double` | `ink` | `hairline` | `hairline` | `hairline` | `hairline` | `hairline` | `hairline` |
| `avatar` | `plain` | `round` | `plain` | `plain` | `plain` | `plain` | `plain` | `round` | `plain` | `round` | `round` |
| `workflow` | `markers` | `markers` | `markers` | `markers` | `markers` | `markers` | `markers` | `pills` | `segments` | `markers` | `markers` |
| `banner` | `plain` | `plain` | `tint` | `plain` | `plain` | `plain` | `plain` | `tint` | `plain` | `plain` | `plain` |
| `steps` | `strip` | `strip` | `flat` | `strip` | `strip` | `strip` | `strip` | `tinted` | `strip` | `strip` | `strip` |
| `lanes` | `tag` | `tint` | `tint` | `plain` | `plain` | `plain` | `plain` | `tint` | `tag` | `plain` | `plain` |
| `header` | `band` | `plain` | `plain` | `plain` | `plain` | `plain` | `plain` | `hero` | `plain` | `plain` | `plain` |
| `pane` | `inset` | `inset` | `edge` | `inset` | `inset` | `inset` | `inset` | `inset` | `edge` | `edge` | `inset` |
| `filters` | `quiet` | `quiet` | `solid` | `solid` | `quiet` | `solid` | `quiet` | `quiet` | `solid` | `quiet` | `quiet` |
| `required` | `star` | `star` | `star` | `star` | `optional-word` | `star` | `optional-word` | `optional-word` | `star` | `optional-word` | `optional-word` |
| `formStep` | `plain` | `plain` | `plain` | `plain` | `ruled` | `ruled` | `ruled` | `ruled` | `plain` | `ruled` | `ruled` |
| `actionBar` | `plain` | `plain` | `plain` | `plain` | `plain` | `plain` | `plain` | `raised` | `plain` | `plain` | `plain` |
| `choice` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` | `tint` |

## Type, look by look

The type roles each look says (`type.roles`, [Theme recipes](/docs/theme-recipes/#type)); a role it leaves out is drawn as the platform draws it.

| Role | Workshop | Lumen | Mono | Ledger | Atelier | Graphite | Gallery | Parlor | Signal | Porcelain | Storefront |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `title` | condensed, 28px, 700 | 26px, 600, -0.022em | 30px, 700 | 26px, 600, -0.01em | serif, 30px, 400, -0.01em | 600, -0.015em | serif, 34px, 500, -0.02em | Gabarito, 34px, 700, -0.02em | Geist Mono, 34px, 400, -0.03em | 28px, 600, -0.025em | serif, 34px, 400, -0.02em |
| `heading` | condensed, 23px, 700 | 21px, 600, -0.018em | | 20px, 600, -0.018em | serif, 26px, 400, -0.01em | | serif, 26px, 500, -0.015em | Gabarito, 26px, 700, -0.015em | Geist Mono, 21px, 400, -0.025em | 20px, 600, -0.02em | serif, 26px, 400, -0.015em |
| `section` | 15px, 600 | 15px, 600, -0.01em | | 15px, 600, -0.01em | 12px, 600, `upper`, 0.09em | 14px, 600 | `panel` | 17px, 600, -0.01em | Geist Mono, 14px, 500, -0.01em | 14px, 600, -0.01em | 12px, 600, `upper`, 0.09em |
| `label` | 12px, 600 | | `mono`, `upper` | | `small-caps`, 0.05em | `mono`, 11px, 500, `upper` | 13px, 500 | 12.5px, 500 | `code`, 11.5px, 500, `upper`, 0.06em | 11px, 500, `upper`, 0.05em | 11px, 500, `upper`, 0.07em |
| `figure` | condensed, 38px, 700, `tnum` | 26px, 600, -0.025em, `tnum` | `mono`, 700 | `data`, 28px, 500, -0.03em, `tnum` | serif, 34px, 400, -0.01em, `lnum` | 26px, 600, -0.025em, `tnum` | serif, 34px, 500, -0.015em, `lnum` | Gabarito, 32px, 700, -0.025em, `tnum` | Geist Mono, 30px, 400, -0.03em, `tnum` | 28px, 600, -0.025em, `tnum` | serif, 34px, 400, -0.015em, `lnum` |
| `nav` | 500 | | `mono`, `upper` | 400 | | | | 500 | `code`, 400 | 500 | 500 |

## When to use it, and when not

- Use a built-in look (`preset`) for almost every App: Workshop for operations and field work, Lumen for a polished workspace product, Mono for dense daily operations, Ledger for books, figures and records kept in ruled columns, Atelier for what is read more than it is worked (a client's portal, a report), Graphite for a dense console people are in all day, Gallery for public sites and curated catalogs led by their photographs, Parlor for warm, welcoming front-of-house practices, clinics and service workspaces, Signal for Swiss dot-matrix telemetry dashboards, rankings, and high-clarity data journals, Porcelain for quiet neo-minimalist workspaces (and atmospheric Obsidian dark studios) with zero chrome clutter, Storefront for architectural editorial commerce, SRP catalog grids, and split PDP detail pages.
- Use `accent`, `radius` and `font` to carry a brand's color into a built-in look without leaving it.
- Use [`defineTheme`](/docs/themes/) when a brand needs its own grounds and inks or another look's treatments; [Themes and branding](/docs/themes/#three-themes-to-start-from) has three to copy.

## Options

| Key | What it does | Default | Status |
| --- | --- | --- | --- |
| `ui.theme.preset` | `workshop`, `lumen`, `mono`, `ledger`, `atelier`, `graphite`, `gallery`, `parlor`, `signal`, `porcelain`, `storefront`, or a registered look's id | `workshop` | Stable |
| `ui.theme.palette` | One of fourteen palettes every built-in look offers: `crimson`, `safety`, `amber`, `moss`, `fern`, `emerald`, `teal`, `sky`, `cobalt`, `violet`, `plum`, `rose`, `slate`, `ink` | Workshop, Atelier and Gallery `safety`, Lumen and Porcelain `cobalt`, Signal `violet`, Ledger `emerald`, Graphite `teal`, Parlor `rose`, Storefront `fern`, Mono `ink` | Stable |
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
