# Meridian Research Desk — Workstation Showcase

A complete, system/light-first research workstation generated from ~70 lines of strongly-typed TypeScript (`app.ts`).

## What ~70 lines of TypeScript generate

- **Opt-in 3-pane Workstation (`workstation: { ... }`):** Slim icon rail, dense `36px` watchlist rows with right-aligned tabular prices, signed `%` delta pills, inline mini sparklines, `55px` sticky inspector header with `1 of N` record stepper (`J`/`K`), inline `[AI]` provenance micro-badges, `Ask AI Assistant` CTA, and collapsible right tabbed context pane (`Thesis & Risks`, `Activity`, `AI Assistant`).
- **Virtualized Spreadsheet (`Valuation Sheet`):** Editable columns unlock the lazy-loaded **`Table | Sheet`** switcher (`SheetGrid`) with rectangular range selection, live Count / Sum / Avg bar, TSV/CSV copy-paste, drag-fill, undo/redo, and `If-Match` saves.
- **Overview Dashboard & AI Assistant:** Live KPI summary strip and built-in AI assistant scoped to the open record.

## Run locally

```sh
node examples/workstation/seed.mjs
npx mistri migrate stores up --config examples/workstation/mistri.json --app examples/workstation   # where a record's history is kept
npx mistri --config examples/workstation/mistri.json --app examples/workstation
```
