---
title: App shells & layouts
description: Choose a whole-app shell preset with ui.shell.layout and combine lazy-loaded Workstation, Inbox, Docs, Compare Matrix, and Live Deck layouts in one typed App.
keywords: [shell, layout, rail, focus, workstation, docs, inbox, compare, deck, slides, typescript]
---

Mistri's classic sidebar shell and table view remain the default for every App. When you are building a multi-pane productivity suite — collaborative docs, live sheets, executive slide decks, high-volume triage queues, or side-by-side comparison desks — opt in at two clean layers: a **whole-app shell preset** (`ui.shell.layout`) and **lazy-loaded view layouts** (`workstation`, `inbox`, `docs`, `compare()`, `deck()`).

```ts title="app.ts"
import { assistant, compare, deck, defineApp, listView } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'northstar-suite',
  name: 'Northstar Workspace',
  shortName: 'Northstar',
  ui: { shell: { layout: 'rail' } },
  resources: {
    doc: { access: 'write' },
    budget_line: { access: 'write' },
    slide: { access: 'write' },
    thread: { access: 'write' },
  },
  views: {
    docs: listView('Docs', 'doc', {
      icon: 'file-text',
      docs: {
        row: { primary: 'title', badge: 'status' },
        parent: 'parent_id',
        body: 'body',
        status: 'status',
        owner: 'owner',
        updatedAt: 'updated_at',
        drawer: ['outline', 'comments', 'assistant'],
      },
    }),
    sheets: listView('Planning Sheet', 'budget_line', {
      icon: 'table',
      show: ['department', 'category', 'owner', 'status', 'q1_actual', 'q2_forecast', 'annual_budget'],
      editable: ['status', 'q2_forecast', 'annual_budget'],
      totals: ['q1_actual', 'q2_forecast', 'annual_budget'],
    }),
    slides: listView('Board Deck', 'slide', {
      icon: 'monitor',
      presentation: deck('heading', {
        subtitle: 'eyebrow',
        body: 'body',
        notes: 'notes',
        order: 'position',
        metrics: ['arr', 'nrr', 'gross_margin'],
      }),
    }),
    inbox: listView('Inbox', 'thread', {
      icon: 'tray',
      inbox: {
        row: { primary: 'subject' },
        sender: 'sender',
        preview: 'preview',
        unread: 'unread',
        sla: 'sla',
        priority: 'priority',
        askAi: true,
        contextFields: ['status', 'owner', 'sla'],
      },
    }),
    compare: listView('Compare Plans', 'budget_line', {
      icon: 'scales',
      presentation: compare(
        [
          {
            label: 'Financials',
            fields: [
              { field: 'q1_actual', best: 'min' },
              { field: 'annual_budget', best: 'max' },
            ],
          },
          { label: 'Ownership', fields: ['department', 'owner', 'status'] },
        ],
        { primary: 'category', subtitle: 'department', maxPinned: 4, highlightDifferences: true, aiSummary: true },
      ),
    }),
  },
  assistant: assistant({
    instructions: 'Collaborative workspace assistant. Draft docs, summarize threads, and synthesize deck KPIs.',
    placement: ['panel', 'record'],
  }),
  home: 'docs',
  nav: ['docs', 'sheets', 'slides', 'inbox', 'compare'],
});
```

## Layer 1 — App Shell Presets (`ui.shell.layout`)

Set `ui.shell.layout` once on your App to fold or hide outer navigation chrome and unlock full-bleed edge-to-edge workspace framing without double-sidebars:

| Preset | Outer navigation | Content frame | Best for |
| --- | --- | --- | --- |
| `'default'` | Classic sidebar or top navigation | Standard centered reading width | Standard CRUD, back-office, and portal Apps (default when omitted) |
| `'rail'` | Folds sidebar to a `56px` icon rail | Full-bleed viewport (`data-width="full"`) | Multi-surface suites combining Docs, Sheets, Slides, and Inbox |
| `'focus'` | Hides global sidebar into a minimal top bar | Full-bleed edge-to-edge canvas | Single-surface document editors, decks, and immersive rooms |
| `'workstation'` | `56px` icon rail (suppresses inner duplicate rail) | Full-bleed 3-pane desk | High-density research, operations, and financial desks |
| `'docs'` | Minimal top bar + page tree in active view | Full-bleed editorial canvas | Collaborative wikis, specs, and team knowledge bases |
| `'inbox'` | `56px` icon rail + triage stream | Full-bleed 3-pane triage | Support queues, approvals, and customer messaging |

> Rail presets (`'rail'`, `'workstation'`, `'inbox'`) use the side rail and cannot be paired with `ui.shell.placement: 'top'`. Every preset stays strictly system/light-first and respects the reader's theme choice.

## Layer 2 — Lazy-Loaded View Layouts

All five workspace layouts load lazily on demand (`0 KB` added to first paint for Apps that do not use them) and share a single responsive `PaneLayout` engine (sticky `55px` header, collapsible right drawer, keyboard `Escape` handling, and mobile modal collapse):

### Collaborative Docs (`docs: { ... }`)

Turns a table of pages into a collapsible nested page tree (`parent`), a centered editorial reading and editing canvas (`body`), and a collapsible right drawer (`drawer: ['outline', 'comments', 'assistant']`) that live-extracts `H1`–`H3` headings from HTML or Markdown into a navigable outline.

### Keyboard-First Inbox (`inbox: { ... }`)

Turns a list of threads or tickets into a dense triage stream (`sender`, `preview`, `unread` dot, `sla`, `priority`) beside a split thread inspector, right properties rail (`contextFields`), `R` reply focus shortcut, and inline **Ask AI** hook (`askAi: true`).

### Side-by-Side Comparison Matrix (`presentation: compare(...)`)

Pins 2 to 8 records (`maxPinned`) as sticky columns against grouped attribute rows (`groups: [{ label, fields }]`). Mark numeric rows with `{ field, best: 'max' | 'min' }` to highlight row winners with crisp green badges, toggle **Highlight differences**, export RFC-4180 CSV, or trigger **Compare with AI**.

### Live Data Slide Deck (`presentation: deck(...)`)

Renders resource rows as a 16:9 live-data presentation with a numbered left thumbnail filmstrip, live KPI cards (`metrics`), collapsible presenter speaker notes (`notes`), keyboard stepping (`ArrowLeft` / `ArrowRight` / `Escape`), and fullscreen **Present** mode (`present: true`).

### 3-Pane Workstation (`workstation: { ... }`)

See the dedicated [Workstation layout](/docs/workstation/) guide for dense `36px` watchlists, inline mini sparklines, `[AI]` field provenance badges, and tabbed right context panes.

## Run the collaborative suite locally

```sh
node examples/suite/seed.mjs
npx mistri --config examples/suite/mistri.json --app examples/suite
```

## Related

- [Workstation layout](/docs/workstation/): 3-pane research and operations desk walkthrough.
- [Lists & sheets](/docs/lists/): tabs, filters, splits, boards, and virtualized `Table | Sheet` editing.
- [Themes](/docs/looks/): light-first semantic tokens and custom looks.
