---
title: Lists
description: Show a table's rows the way the work divides, by tab, filter and sort, as a grid, cards, a board, a queue or a calendar.
keywords: [list view, table, grid, tabs, filters, sort, board, kanban, queue, calendar, cards, bulk]
---

Show a table's rows the way the work divides, by tab, filter and sort, as a grid, cards, a board, a queue or a calendar.

```ts title="examples/apps/lintel/views.ts"
  repairs: listView('Repairs', 'maintenance_request', {
    icon: 'wrench',
    roles: [...OFFICE, 'technician'],
    show: ['title', 'unit_id', 'category', 'priority', 'status', 'assigned_to', 'reported_on', 'scheduled_on'],
    filters: ['status', 'category', 'priority', 'assigned_to', 'unit_id.property_id'],
    // …
    split: { row: { primary: 'title', lines: ['unit_id'], badge: 'status' } },
    tabs: [
      { segment: 'to_triage', sort: 'reported_on' },
      // …
      { label: 'All', sort: 'reported_on desc' },
    ],
  }),
```

See it in the sample (`examples/apps/lintel/views.ts:150`) (some tabs left out); each tab names a segment, a condition declared once on the repair resource in `resources.ts`. [Sample Apps](/docs/examples/) says how to run Lintel.

![Lintel's Repairs as a split: counted tabs from To review to All, the rows beside the picked repair, its conversation and a Reply / Internal note composer.](../../../assets/guide/lists.webp)

## What you'll see

- A tab per slice of the work, each counted; the open tab is in the address (`/repairs?tab=urgent`), and so is every filter and sort (`?priority=urgent&sort=-reported_on`).
- A bar of filters over the rows (`filterBar: 'rail'` turns it into a rail of counted facets, as the public listings do); `unit_id.property_id` filters by the building a repair's home is in.
- The repair picked opens beside the list (`split`), its conversation drawn whole with its verbs in its head; on the Ledger each row carries its own verbs in a ⋯ instead (`rowActions`). A column named in `editable`, as on the Rent roll, edits in place (Enter or F2).

## Spreadsheet mode (`Table | Sheet`)

Any list table with editable columns offers a **Table | Sheet** switcher in its toolbar. Switching to **Sheet** lazy-loads the virtualized spreadsheet grid (`SheetGrid`) on demand with zero first-paint bundle cost:

- **High-throughput virtualization:** Powered by `@tanstack/react-virtual` row and wide-column windowing with surgical row memoization so 10,000+ rows stay responsive.
- **Spreadsheet ergonomics:** Click-and-drag rectangular range selection with a live **Count / Sum / Avg** status bar, Excel & Google Sheets TSV/CSV copy and paste, drag-fill progression, type-to-edit, `Delete` bulk clear, `Ctrl/Cmd+Z` undo/redo, and column resizing.
- **Authority & safety built in:** Read-only columns and columns outside the reader's field write grants are skipped automatically, invalid cells highlight inline before save, active teammate field locks appear beside cells, and **Save** commits pending edits optimistically with `If-Match` version checks.

## When to use it, and when not

- Use a list when people find, compare and work many records of one table; pick its `presentation` from [Choose a building block](/docs/choose/#show-rows): a grid to compare, `cards` to look at, `board` for stages, `queue` for an inbox, `split` to read one after another, `calendar` for dates.
- Use a [record page](/docs/pages/) instead for one record and everything around it, and a [dashboard](/docs/dashboards/) for figures across tables.
- Use a [command](/docs/commands/) with `targets: 'many'` instead of a bulk action when many records must change in one transaction; a one-record command with `bulk: 'each'` opens its form once when it asks inputs (none that read a single record, prepare from the tenant or reader, or spend held files) and runs once per picked record, each in its own transaction, reporting how each went.

## Options

| Key | What it does | Default | Status |
| --- | --- | --- | --- |
| `show` | Columns and label paths, 4–7, the name first | the table's columns | Stable |
| `tabs` | `'segment'`, `{ segment, sort? }` or `{ label: 'All', sort? }`, the first opens; the conditions are the resource's `segments`, and a word no segment declares names a state or group of its machine, or a yes/no column, stored or computed | none | Stable |
| `query` | Standing conditions every tab narrows further | none | Stable |
| `sort` | `'created_on desc'`, or named orders `[{ label, sort }]` as a Sort menu | the key | Stable |
| `filters`, `filterBar`, `suggest` | Filter boxes; `filterBar: 'rail'` draws counted facets; a path filters by a parent's column (`'account_id.industry_id'`), `{ has: 'opportunity', filter: 'stage' }` by the rows that point at the record, counted as records; `suggest: { title: ['make', 'model'] }` has a text filter offer up to eight values of those columns as the person types, read through their grants | none; a bar | Stable |
| `presentation` | `queue()`, `calendar()`, `cards()`, `checklist()`, `customList()`; `tree('parent_account_id', 'name')` folds records under their parent, `gantt('starts_on', 'ends_on', 'name', { by: 'kind' })` draws spans between two dates; a card may reach one hop through a reference (`cards('vehicle_id.title', { image: { about: 'vehicle_id', from: 'vehicle_photo', whose: 'vehicle_id' } })`) | a grid | Stable |
| `board` | `{ by, primary, … }`: lanes of cards by one column; `category` puts a colored tag on each card, `footer: [{ column: 'close_date', icon: 'calendar' }, 'team']` a row of up to four facts under it; a line or a footer fact may read one column through a reference, one hop, `footer: ['owner_id.name']`, resolved and granted as `show` is | no board | Stable |
| `split` | `{ detail, limit, row }`: the list beside the picked record; `row: { primary, lines, properties, badge, avatar }` says how a row reads, and the view's `shortcuts: { s: 'startWork' }` binds single keys to the picked record's actions (shown beside each verb, off while an input has focus) | no split | Stable |
| `editable`, `totals`, `rowActions` | Cells edited in place, sums over the whole tab, a row's own actions | off | Stable |
| `summary` | `summary: [metric('Vacant', { query: 'available' }), metric('Overdue', 'charge', { segment: 'overdue', measure: 'sum amount as owed' })]`: up to four figures in one strip between the list's name and its tabs, each a dashboard's [`metric`](/docs/dashboards/) in a dashboard's own words (`measure`, `query`, `target`, `figure`, `better`). A metric that names no resource counts the list's own; no `over`, since a list has no window to pick | none | Stable |
| `group` | `group: 'stage'`: the grid's rows under a head for each value, saying how many it holds and each of `totals` summed under its column, over the whole tab; a head folds its group. A grid only, not beside `order` | none | Stable |
| `open`, `order`, `import` | `'drawer'` or `'modal'`; a column people drag rows by; Import from CSV, or `{ command, group }` [through a command](/docs/commands/#import-a-file-through-a-command) | page; none; off | Stable |
| `opens` | a reference column: a row opens the record it names, so a list of `ticket_watcher` opens each ticket; a grid only | the row | Stable |
| `empty` | `{ title, description?, action? }`: what the list says while it has no row, as it opens; a tab says its own with `{ segment, empty }` | "No work orders yet." | Stable |
| `link` | `link: { label: 'Plan the week', to: 'planner' }`: a link in the list's head to another view (or `{ view, tab }`), drawn with or without rows; a reader who cannot open the target does not see it | none | Stable |

A tab's `query` is the [query language](/docs/query/) without the table name: `status = open and due_on < today`, `close_date = next 90 days`, `account_id.rating = hot`. With the generated `mistri-schema.d.ts` beside the App, every query string is typed: `` `amout` is not a column of opportunity `` is a type error at the string. That needs exactly one App's schema in the TypeScript project; with none or two, the types stand down and `check` judges the strings ([the limit](/docs/app-dsl/#typed-query-strings)). Every key: [views reference](/docs/dsl-views/#viewskindlisttabs). Each presentation is pictured in the [blocks gallery](/docs/blocks/). The search box is the list's name column among its `filters`: a list whose `filters` hold no column of text it can search has no box. `resources.*.search` is not a list of columns to search: it plugs in a search provider (`{ connection, fields }`, [Search](/docs/services/)) whose index the box, the pickers and the palette then ask. The box searches what records are called: a record named through a reference (`recordLabel: '{patient_id.name} · {kind}'`) is found by its patient's name too.

An empty list says one of three things. A search or filter past the tab that found nothing says No matches, with Clear. Otherwise a tab with an `empty` of its own says it (`{ segment: 'overdue', empty: { title: 'No overdue jobs' } }`); the first tab, where the list opens, says the list's `empty`; and any other tab names itself ("No work orders in Overdue right now."). An `empty.action` opens a view by key, or a list on one of its tabs by the tab's address word: `{ label: 'See overdue', to: { view: 'work-orders', tab: 'overdue' } }`, or a [free-form page](/docs/custom-components/#free-form-pages) by its key, `{ label: 'Plan the week', to: 'planner' }`; a reader the page is not served to sees the empty state without it. A headline link and a note's action take the same `to`.

## Common mistakes

- `[query-grammar]` on a tab that says `status = open sort due_on` → move the order to the tab's own `sort: 'due_on'`; `query` holds conditions.
- A column of keys (`owner_id` shows 7) → show the label path `owner_id.name`, or give the resource a `recordLabel`.
- `[unknown-column]` in `show` or `filters` → the catalog lists the table's columns; `mistri schema --brief` prints them one table to a line.

## Related

- [Design a list](/docs/compose-list/): which columns, how many tabs, where the filters go.
- [Query language](/docs/query/): every operator and date phrase a tab can say.
- [Display rules](/docs/vocabularies/): the tones, words, money and units every cell is drawn with.
- [Segments](/docs/segments/): name a query once and use it as a tab, a metric or a word.
