---
title: Workstation layout
description: Turn a single typed listView() into an opt-in 3-pane workstation with dense watchlist rows, inline AI provenance badges, a 1-of-N stepper, and a collapsible context pane.
keywords: [workstation, 3-pane, split view, watchlist, sparkline, aiFields, contextPane, density, typescript]
---

Turn a single typed `listView()` into an opt-in 3-pane workstation with dense watchlist rows, inline `[AI]` provenance badges, a `1 of N` record stepper, and a collapsible tabbed context pane — always system/light-first and lazy-loaded with zero first-paint overhead for ordinary Apps.

```ts title="app.ts"
import { assistant, dashboard, defineApp, listView, metric } from '@mistriwork/mistri/app';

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
  nav: ['coverage', 'sheet', 'overview'],
});
```

## What ~60 lines of TypeScript generate

- **Opt-in 3-pane Workstation (`workstation: { ... }`):** A slim `48px` icon rail (`rail: true`), a dense `36px` watchlist sidebar with tabular `metric` values, green/red `delta` pills, and inline mini sparklines (`sparkline`), a `55px` sticky inspector header with `1 of N` record stepping (`J`/`K`) and an inline **Ask AI Assistant** button (`askAi: true`), inline `[AI]` micro-badges for AI-synthesized columns (`aiFields`), and a collapsible right tabbed context pane (`contextPane`).
- **System / light-first everywhere:** Workstation never overrides Mistri's default layout or theme. Every surface, `1px` hairline, and status tone uses Mistri's semantic tokens so both light and dark modes stay legible and balanced.
- **Virtualized spreadsheet (`Table | Sheet`):** Any companion view with `editable` columns unlocks the lazy-loaded `SheetGrid` with rectangular selection, live Count / Sum / Avg totals, TSV/CSV copy-paste, drag-fill, undo/redo, and `If-Match` version checks.
- **Built-in agent operability:** The same TypeScript declaration powers typed commands, RBAC, row-level policies, audit history, and `/$mcp` tools that AI agents can safely operate.

## Options

| Key | What it does | Default |
| --- | --- | --- |
| `density: 'workstation'` | Tightens list rows to `36px` (`--row-h: 36px`) at 1× zoom for high-density inspection | `'comfortable'` |
| `workstation.rail` | Renders a `48px` slim left icon rail beside the watchlist sidebar | `false` |
| `workstation.row` | Controls each watchlist row (`primary`, `lines`, `badge`, `avatar`, `properties`) | grid rows |
| `workstation.metric`, `delta`, `sparkline` | Adds right-aligned tabular numerals, signed positive/negative delta pills, and inline mini sparklines to watchlist rows | none |
| `workstation.aiFields` | Marks AI-synthesized columns with compact `[AI]` provenance micro-badges in the inspector | none |
| `workstation.askAi` | Shows an inline **Ask AI Assistant** button in the inspector header scoped to the open record | `true` |
| `workstation.contextPane` | Declares 1–6 collapsible right-pane tabs (`kind: 'fields' | 'activity' | 'assistant'`) with `defaultTab` | none |

## Run the showcase locally

```sh
node examples/workstation/seed.mjs
npx mistri --config examples/workstation/mistri.json --app examples/workstation
```

## Related

- [App shells & layouts](/docs/layouts/): `ui.shell.layout` presets plus Docs, Inbox, Compare Matrix, and Live Deck views.
- [Lists & sheets](/docs/lists/): tabs, filters, splits, boards, and `Table | Sheet` spreadsheet editing.
- [Add an assistant](/docs/assistant/): record-scoped AI answers, proposals, and budgets.
- [Commands](/docs/commands/): typed, idempotent business actions with RBAC and audit logs.
