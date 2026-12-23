---
title: Workstation layout
description: Turn a single typed listView() into an opt-in 3-pane workstation with dense watchlist rows, inline AI provenance badges, a 1-of-N stepper, and a collapsible context pane.
keywords: [workstation, 3-pane, split view, watchlist, sparkline, aiFields, contextPane, density, sheet, typescript]
---

Turn a single typed `listView()` into an opt-in **3-pane workstation** with a `56px` icon rail, dense `36px` watchlist rows with tabular metrics, signed deltas, and inline sparklines, a `55px` sticky inspector header with `1 of N` record stepping, inline `[AI]` provenance badges, and a collapsible right tabbed context pane — always system/light-first and lazy-loaded with `0 KB` first-paint overhead for ordinary Apps.

![Meridian Research Desk 3-pane workstation in light mode: slim icon rail, dense watchlist with prices, deltas, and sparklines, center inspector with AI provenance badges, and right tabbed context pane.](../../../assets/guide/workstation-light.webp)

![Meridian Research Desk 3-pane workstation in stepped dark mode: balanced semantic surfaces and crisp 1px hairlines.](../../../assets/guide/workstation-dark.webp)

![Meridian Valuation Sheet: companion Table | Sheet virtualized spreadsheet over the same company table with inline cell edits and column totals.](../../../assets/guide/sheet-light.webp)

## Watch the 60-second Code-to-App walkthrough

<figure style="margin:1.25rem 0;">
  <video controls playsinline preload="metadata" poster="/assets/mistri-showcase-poster.webp" style="width:100%;aspect-ratio:16/9;border-radius:12px;border:1px solid var(--sl-color-hairline);background:#0f172a;display:block;">
    <source src="/assets/mistri-showcase.mp4" type="video/mp4" />
  </video>
  <figcaption style="margin-top:0.5rem;font-size:0.875rem;color:var(--sl-color-gray-2);">~70 lines of typed Mistri TypeScript generating the live Workstation (light &amp; dark), Compare Matrix, virtualized SheetGrid, Collaborative Docs, Live 16:9 Deck, and Keyboard-First Inbox.</figcaption>
</figure>

## Complete TypeScript declaration (`app.ts`)

```ts title="app.ts"
import { assistant, compare, dashboard, defineApp, listView, metric } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'meridian-desk',
  name: 'Meridian Research Desk',
  shortName: 'Meridian',
  ui: { shell: { layout: 'workstation' } },
  resources: {
    company: {
      access: 'write',
      segments: {
        focus: { label: 'Focus list', query: 'conviction = high' },
        review: { label: 'Needs review', query: 'rating = review' },
      },
      display: {
        market_cap: { format: 'money', whole: true },
        rating: { tone: { outperform: 'good', hold: 'neutral', review: 'warn', underperform: 'bad' } },
      },
    },
  },
  views: {
    coverage: listView('Coverage', 'company', {
      icon: 'briefcase',
      density: 'workstation',
      tabs: ['focus', 'review', { label: 'All' }],
      filters: ['sector', 'rating', 'conviction'],
      show: ['name', 'ticker', 'sector', 'rating', 'price', 'change_pct'],
      workstation: {
        rail: true,
        askAi: true,
        metric: 'price',
        delta: 'change_pct',
        sparkline: 'price_trend',
        aiFields: ['ai_thesis', 'risk_summary'],
        row: { primary: 'name', lines: ['ticker', 'sector'], badge: 'rating' },
        detail: ['ticker', 'sector', 'rating', 'price', 'target_price', 'market_cap'],
        contextPane: {
          defaultTab: 'thesis',
          tabs: [
            { id: 'thesis', label: 'Thesis & Risks', kind: 'fields', fields: ['ai_thesis', 'risk_summary'] },
            { id: 'activity', label: 'Activity', kind: 'activity' },
            { id: 'assistant', label: 'AI Assistant', kind: 'assistant' },
          ],
        },
      },
    }),
    compare: listView('Compare Peers', 'company', {
      icon: 'scales',
      presentation: compare(
        [
          { label: 'Valuation', fields: [{ field: 'price', best: 'min' }, { field: 'target_price', best: 'max' }, { field: 'market_cap', best: 'max' }] },
          { label: 'Coverage', fields: ['sector', 'rating', 'conviction'] },
        ],
        { primary: 'name', subtitle: 'ticker', maxPinned: 4, highlightDifferences: true, aiSummary: true },
      ),
    }),
    sheet: listView('Valuation Sheet', 'company', {
      icon: 'table',
      show: ['ticker', 'name', 'sector', 'rating', 'price', 'target_price', 'market_cap'],
      editable: ['rating', 'target_price'],
      totals: ['market_cap'],
    }),
    overview: dashboard(
      'Overview',
      [
        metric('Covered companies', 'company'),
        metric('Focus list', 'company', { query: 'conviction = high' }),
      ],
      { icon: 'chart-bar' },
    ),
  },
  assistant: assistant({
    instructions: 'Equity research desk assistant. Summarize coverage theses and compare valuation targets.',
    starters: ['Which focus companies trade farthest below target?'],
    placement: ['panel', 'record'],
  }),
  home: 'coverage',
  nav: ['coverage', 'compare', 'sheet', 'overview'],
});
```

## Backing SQL schema

A workstation view reads directly from any ordinary SQL table—no custom JSON API or sync glue required. A sparkline column holds a comma-separated series (`'168,171,170,175,179,181,184.4'`), a JSON array of numbers, or a JSON array of dated readings (`[{"date":"2026-07-17","value":181},{"date":"2026-07-24","value":184.4}]`). Dated readings give the inspector's chart a date axis and a chooser of ranges (1W to 1Y, and only those shorter than the series); a series without dates is drawn without either:

```sql title="schema.sql"
CREATE TABLE company (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticker TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  sector TEXT NOT NULL,
  rating TEXT NOT NULL,
  conviction TEXT NOT NULL,
  price REAL NOT NULL,
  target_price REAL NOT NULL,
  change_pct REAL NOT NULL,
  market_cap REAL NOT NULL,
  price_trend TEXT NOT NULL,
  ai_thesis TEXT NOT NULL,
  risk_summary TEXT NOT NULL,
  analyst_notes TEXT NOT NULL
);
```

## Complete options reference

| Key | Type / Values | What it does | Default |
| --- | --- | --- | --- |
| `ui.shell.layout` | `'workstation'` | Folds the outer App sidebar to a clean `56px` icon rail, removes duplicate inner rails, and expands the workspace to full viewport width | `'default'` |
| `density` | `'workstation' \| 'compact' \| 'comfortable'` | Tightens watchlist row height to `36px` (`--row-h: 36px`) at 1× zoom for high-density scanning | `'comfortable'` |
| `workstation.rail` | `boolean` | Shows a `48px` slim left icon rail when the view runs inside the `'default'` shell (automatically suppressed when `ui.shell.layout: 'workstation'` already provides the outer rail) | `false` |
| `workstation.row` | `{ primary, lines?, badge?, avatar?, properties? }` | Defines primary title, secondary metadata lines, and status pill on each watchlist row | inferred from `show` |
| `workstation.metric` | `string` (column name) | Renders a right-aligned tabular figure (`font-variant-numeric: tabular-nums`) on every row | none |
| `workstation.delta` | `string` (column name) | Renders the change, signed, in a pill beside the metric. Its unit is the column's own (`display: { change_pct: { unit: '%' } }`), never guessed from the name | none |
| `workstation.sparkline` | `string` (column name) | Draws a small line on each row and, for the open record, a chart headed by the column's label | none |
| `workstation.detail` | `string[]` | Orders the structured attributes displayed in the center inspector's `DescriptionList` | visible columns |
| `workstation.aiFields` | `string[]` | Marks AI-synthesized columns with compact `[AI]` provenance micro-badges in the inspector and context pane | `[]` |
| `workstation.askAi` | `boolean` | Places an inline **Ask AI Assistant** trigger in the `55px` sticky inspector header scoped to the open record | `true` |
| `workstation.contextPane` | `{ defaultTab?, tabs: Tab[] }` | Declares 1–6 collapsible right-pane tabs (`kind: 'fields' \| 'activity' \| 'assistant'`). An `activity` tab is the record's own history: put `history()` on the table's page and provision its store. An `assistant` tab says so where no assistant is available | none |

## Keyboard navigation & responsive collapse

| Shortcut / Breakpoint | Behavior |
| --- | --- |
| `J` / `K` | Step to the next or previous record in the filtered watchlist without moving your hands from the keyboard |
| `Escape` | Close an open right context drawer or return focus to the watchlist |
| `⌘K` / `Ctrl+K` | Open global command & view switcher across Workstation, Compare Matrix, Sheet, and Dashboards |
| A narrow pane | The right context pane moves under the list and the record |
| A phone (up to `760px`) | The list fills the screen; a record opens over it, with the context pane's tabs under its details |

## Pairing Workstation with SheetGrid, RBAC & `/$mcp`

- **One schema, multiple surfaces:** Pair a `workstation` view with a companion `listView` declaring `editable` columns and `totals` to unlock Mistri's lazy-loaded `SheetGrid` (`Table | Sheet` toggle) with rectangular range selection, live Count / Sum / Avg status bar, TSV/CSV copy-paste, drag-fill, undo/redo, and `If-Match` version checks.
- **Same server authority everywhere:** Role grants, column-level write rules, hidden-column stripping, and `defineAppRowPolicy()` row scopes apply identically across the watchlist, inspector, `contextPane` assistant tab, `SheetGrid`, and `/$mcp` agent tools.
- **System / light-first everywhere:** Workstation never overrides Mistri's default layout or theme. Every surface, `1px` hairline, and status tone reads from Mistri's semantic tokens so both light and dark modes pass WCAG contrast checks automatically.

## Run the showcase locally

```sh title="Terminal"
node examples/workstation/seed.mjs
npx @mistriwork/mistri migrate stores up --config examples/workstation/mistri.json --app examples/workstation
npx @mistriwork/mistri --config examples/workstation/mistri.json --app examples/workstation
```

The second command makes the table the record history is kept in, which the Activity tab reads.

## Common mistakes

- **Setting `workstation.rail: true` with `ui.shell.placement: 'top'`:** The `'workstation'` shell preset expects a side rail. Keep default side placement when using `ui.shell.layout: 'workstation'`.
- **Passing unparsed text to `workstation.sparkline`:** Sparkline columns must hold comma-separated numbers (e.g. `'12,14,13,17'`), a JSON array of numbers, or a JSON array of `{ date, value }`; anything else draws no chart.
- **Putting every table column into `workstation.detail`:** Keep the center inspector scannable (6–10 core fields) and move long-form AI theses, notes, and audit trails into `workstation.contextPane.tabs`.

## Related

- [App shells & layouts](/docs/layouts/): `ui.shell.layout` presets plus Docs, Inbox, Compare Matrix, and Live Deck views.
- [Lists & sheets](/docs/lists/): tabs, filters, splits, boards, and virtualized `Table | Sheet` editing.
- [Add an assistant](/docs/assistant/): record-scoped AI answers, proposals, and budgets.
- [Commands](/docs/commands/): typed, idempotent business actions with RBAC and audit logs.
