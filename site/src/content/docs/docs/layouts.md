---
title: App shells & layouts
description: Choose a whole-app shell preset with ui.shell.layout and combine lazy-loaded Workstation, Inbox, Docs, Compare Matrix, and Live Deck layouts in one typed App.
keywords: [shell, layout, rail, focus, workstation, docs, inbox, compare, deck, slides, suite, typescript]
---

Mistri's classic sidebar shell and table view remain the default for every App. When you are building a multi-surface productivity suite — collaborative docs, live sheets, executive slide decks, high-volume triage queues, or side-by-side comparison desks — opt in at two clean layers: a **whole-app shell preset** (`ui.shell.layout`) and **lazy-loaded view layouts** (`workstation`, `inbox`, `docs`, `compare()`, `deck()`).

![Northstar Collaborative Docs: collapsible nested page tree, editorial reading canvas, and live outline/comments/AI right drawer.](../../../assets/guide/docs-light.webp)

![Northstar Board Deck: 16:9 live-data slide canvas, numbered thumbnail filmstrip, KPI cards, presenter speaker notes, and fullscreen Present mode.](../../../assets/guide/deck-light.webp)

![Northstar Keyboard-First Inbox: dense triage stream with unread indicators, SLA and priority chips, thread inspector, and right properties rail.](../../../assets/guide/inbox-light.webp)

![Compare Matrix: pinned records side by side, grouped attributes, the best of a row in a green badge, and the rows that differ tinted.](../../../assets/guide/compare-light.webp)

## Watch the 60-second Code-to-App walkthrough

<figure style="margin:1.25rem 0;">
  <video controls playsinline preload="metadata" poster="/assets/mistri-showcase-poster.webp" style="width:100%;aspect-ratio:16/9;border-radius:12px;border:1px solid var(--sl-color-hairline);background:#0f172a;display:block;">
    <source src="/assets/mistri-showcase.mp4" type="video/mp4" />
  </video>
  <figcaption style="margin-top:0.5rem;font-size:0.875rem;color:var(--sl-color-gray-2);">One typed Mistri codebase generating Meridian Research Desk (Workstation light/dark, Compare Matrix, virtualized SheetGrid) and Northstar Workspace (Collaborative Docs, Live 16:9 Board Deck, and Keyboard-First Inbox).</figcaption>
</figure>

## Complete collaborative suite (`app.ts`)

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

## Backing SQL schema

Every surface reads and writes standard relational tables—so a figure edited in `Planning Sheet` is immediately live in `Compare Plans` and governed by the same RBAC policies:

```sql title="schema.sql"
CREATE TABLE doc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  parent_id INTEGER REFERENCES doc(id),
  status TEXT NOT NULL,
  owner TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  body TEXT NOT NULL
);

CREATE TABLE slide (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position INTEGER NOT NULL,
  eyebrow TEXT NOT NULL,
  heading TEXT NOT NULL,
  arr REAL,
  nrr REAL,
  gross_margin REAL,
  body TEXT NOT NULL,
  notes TEXT NOT NULL
);

CREATE TABLE thread (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  sender TEXT NOT NULL,
  preview TEXT NOT NULL,
  unread BOOLEAN NOT NULL,
  sla TEXT NOT NULL,
  priority TEXT NOT NULL,
  status TEXT NOT NULL,
  owner TEXT NOT NULL,
  body TEXT NOT NULL
);

CREATE TABLE budget_line (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department TEXT NOT NULL,
  category TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  q1_actual REAL NOT NULL,
  q2_forecast REAL NOT NULL,
  annual_budget REAL NOT NULL
);
```

## Layer 1 — App Shell Presets (`ui.shell.layout`)

Set `ui.shell.layout` once on your App to fold or hide outer navigation chrome and unlock full-bleed edge-to-edge workspace framing without double sidebars:

| Preset | Outer navigation | Content frame | Inner rail suppression | Best for |
| --- | --- | --- | --- | --- |
| `'default'` | Classic sidebar or top navigation | Standard centered reading width | Off | Standard CRUD, back-office, and portal Apps (default when omitted) |
| `'rail'` | Folds sidebar to a `56px` icon rail | Full-bleed viewport (`data-width="full"`) | Suppresses inner view rail | Multi-surface suites combining Docs, Sheets, Slides, and Inbox |
| `'focus'` | Hides global sidebar into a minimal top bar | Full-bleed edge-to-edge canvas | Off | Single-surface document editors, decks, and immersive rooms |
| `'workstation'` | `56px` icon rail | Full-bleed 3-pane desk | Suppresses inner view rail | High-density research, operations, and financial desks |
| `'docs'` | Minimal top bar + page tree in active view | Full-bleed editorial canvas | Off | Collaborative wikis, specs, and team knowledge bases |
| `'inbox'` | `56px` icon rail + triage stream | Full-bleed 3-pane triage | Suppresses inner view rail | Support queues, approvals, and customer messaging |
| `'storefront'` | Editorial top navigation bar + sticky footer | Centered commerce & catalog canvas | Off | Public storefronts, faceted SRP catalogs, and PDP/VDP sites ([Storefront guide](/docs/storefront/)) |

> Rail presets (`'rail'`, `'workstation'`, `'inbox'`) use the side rail and cannot be paired with `ui.shell.placement: 'top'`. Every preset stays strictly system/light-first and respects the reader's theme choice.

## Layer 2 — Lazy-Loaded View Layouts

All five workspace layouts load lazily on demand (`0 KB` added to first paint for Apps that do not use them) and share a single responsive `PaneLayout` engine (sticky `55px` header, collapsible right drawer, keyboard `Escape` handling, and mobile modal collapse).

### Collaborative Docs (`docs: { ... }`)

Turns a self-referencing table of pages into a collapsible nested page tree (`parent`), a centered `68ch` editorial reading and editing canvas (`body`), and a collapsible right drawer (`drawer`) that live-extracts `H1`–`H3` headings from HTML or Markdown into a clickable outline.

| Option | Purpose |
| --- | --- |
| `row` | `{ primary, badge? }` for each tree node label and status pill |
| `parent` | Self-referencing foreign-key column (e.g. `'parent_id'`) building arbitrary tree depth |
| `body` | HTML or Markdown column rendered inside the editorial canvas |
| `status`, `owner`, `updatedAt` | Metadata bar fields shown directly beneath the document title |
| `drawer` | Ordered right-drawer tabs from `'outline'`, `'comments'`, and `'assistant'`. `'comments'` keeps a discussion on each page, which needs the `record-comments` store (`mistri migrate stores up --app <dir>` makes it). It is left out of a tenant App |

### Keyboard-First Inbox (`inbox: { ... }`)

Turns a list of threads, approvals, or tickets into a dense triage stream beside a split thread inspector, right properties rail, `R` reply focus shortcut, and **Draft with AI** where an assistant is available.

| Option | Purpose |
| --- | --- |
| `row` | `{ primary }` for the thread subject line |
| `sender`, `preview` | Sender line and single-line body preview snippet |
| `unread` | Boolean column controlling the unread blue indicator dot |
| `sla`, `priority` | The deadline and the priority under each subject. A color is the column's own `display.tone`; none is guessed |
| `contextFields` | Editable or read-only metadata columns shown in the collapsible right rail |
| `askAi` | Shows **Draft with AI** under the reply box, which asks the App's assistant for a draft. Nothing is drawn where no assistant is available |

A reply is added to the thread's text: the first `detail` column that the reader may write. Mistri sends no message, and the reply box says so. To send one, give the table a [command](/docs/commands/) that does.

### Side-by-Side Comparison Matrix (`presentation: compare(groups, options)`)

Pins 2 to 8 records (`maxPinned`) as sticky columns against grouped attribute rows (`groups: [{ label, fields }]`). Mark numeric rows with `{ field, best: 'max' | 'min' }` to highlight row winners with crisp green badges, toggle **Highlight differences**, export CSV, or **Compare with AI**.

| Option | Purpose | Default |
| --- | --- | --- |
| `primary`, `subtitle` | Column header title and sub-label for each pinned record | inferred |
| `maxPinned` | Maximum pinned columns (`2`–`8`) | `5` |
| `highlightDifferences` | Starts with the rows whose records differ tinted; a toggle over the table turns it off and on | `true` |
| `aiSummary` | Shows **Compare with AI**, which asks the App's assistant about the pinned records by name. Nothing is drawn where no assistant is available | `false` |

### Live Data Slide Deck (`presentation: deck(titleField, options)`)

Renders a table's rows as 16:9 slides, read from the database as any list is, with a numbered left thumbnail filmstrip, KPI cards (`metrics`), collapsible presenter speaker notes (`notes`), keyboard stepping, and fullscreen **Present** mode.

| Option | Purpose |
| --- | --- |
| `titleField` (1st arg) | Primary slide headline column |
| `subtitle`, `body` | Eyebrow/subtitle label and main slide body column |
| `order` | Numeric column ordering slides in the filmstrip (`position`) |
| `metrics` | Numeric columns drawn as figures on the slide, in each column's own `display` format |
| `notes` | Collapsible presenter notes drawer (hidden automatically in fullscreen Present mode) |
| `present` | Enables the fullscreen **Present** toggle (`true` by default) |

### 3-Pane Workstation (`workstation: { ... }`)

See the dedicated [Workstation layout](/docs/workstation/) guide for dense `36px` watchlists, inline mini sparklines, `[AI]` field provenance badges, light/dark screenshots, and tabbed right context panes.

## Keyboard shortcuts across layouts

| Layout | Keys | Action |
| --- | --- | --- |
| **Docs / Inbox / Workstation** | `J` / `K` | Step to next / previous document, thread, or record |
| **Inbox** | `R` | Jump straight to the reply / action bar for the active thread |
| **Live Deck** | `ArrowLeft` / `ArrowRight` | Advance or rewind slides in editor and fullscreen Present mode |
| **All layouts** | `Escape` | Exit fullscreen Present mode or collapse the open right drawer |
| **Global shell** | `⌘K` / `Ctrl+K` | Jump across Docs, Sheets, Slides, Inbox, and Compare views |

## Combining with RBAC, Row Policies & Live Sync

Every layout executes through Mistri's standard view planner and authorization layer:

- **Role & column grants:** Read-only roles automatically see non-editable cells in `Planning Sheet` and read-only threads in `Inbox`; hidden columns never appear in `Compare Matrix` CSV exports or `Live Deck` KPIs.
- **Row-level tenancy (`defineAppRowPolicy`):** A tenant's docs tree, slide deck, and inbox stream filter strictly to that principal's row scope on the server.
- **Live updates (`live: true`):** Pair `live: true` with PostgreSQL `LISTEN/NOTIFY` or Valkey so deck KPIs, inbox unread counts, and planning sheets stay synchronized across editors.

## Run the collaborative suite locally

```sh title="Terminal"
node examples/suite/seed.mjs
npx @mistriwork/mistri migrate stores up --config examples/suite/mistri.json --app examples/suite
npx @mistriwork/mistri --config examples/suite/mistri.json --app examples/suite
```

The second command makes the table the Docs comments are kept in.

## Common mistakes

- **Mixing `'rail'` / `'workstation'` / `'inbox'` shell presets with `ui.shell.placement: 'top'`:** `mistri check` flags this combination immediately; omit `placement` (or use `'side'`) with rail presets.
- **Expecting a cycle in `docs.parent`:** Self-referencing `parent_id` chains should form a forest; orphaned or cyclic rows fall back to root level safely so the tree never loops.
- **Forgetting `editable` on companion sheet views:** Adding `editable: [...]` and `totals: [...]` to a standard `listView()` is what unlocks the `Table | Sheet` toggle and `SheetGrid` summary bar.

## Related

- [Workstation layout](/docs/workstation/): 3-pane research and operations desk walkthrough with light/dark screenshots.
- [Lists & sheets](/docs/lists/): tabs, filters, splits, boards, and virtualized `Table | Sheet` editing.
- [Themes](/docs/looks/): light-first semantic tokens and custom looks.
- [Row-level access](/docs/row-access/): enforce tenant and team visibility across every view layout.
