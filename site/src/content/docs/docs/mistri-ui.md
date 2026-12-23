---
title: UI Kit, Views & Components
description: Build with Mistri's accessible primitives, 16 pickers, 13 SVG charts, granular /views/* subpaths, and collaborative workspace components — inside an App or standalone.
keywords: [ui, primitives, components, react, base ui, button, modal, field, standalone, charts, kanban, workspace]
---

Build with Mistri's accessible primitives, 16 pickers, 13 SVG charts, granular `/views/*` subpaths, and collaborative workspace components — inside an App or standalone. Browse every component live in all 11 looks in the interactive [Component library](/components/).

```tsx title="Invite.tsx"
import '@mistriwork/ui/style.css';
import { useState } from 'react';
import { Button, Field, Modal } from '@mistriwork/ui';

export function Invite() {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>Invite</Button>
      {open && (
        <Modal className="invite" ariaLabel="Invite a teammate" onClose={() => setOpen(false)}>
          <Field label="Email" hint="They get a link to sign in.">
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <Button variant="primary" onClick={() => setOpen(false)}>Send</Button>
        </Modal>
      )}
    </>
  );
}
```

```sh
npm install @mistriwork/ui react react-dom @ui-sdk/core @ui-sdk/react
```

A primitive reads no data, no address and no message catalog: its words, its icons and its answers are props. A name no one sees is `ariaLabel` on every primitive, and `label` is only text drawn on the page; the primitives that carry a few built-in words (Carousel, Resizable, Pagination, DateField) take a `words` object over English defaults. React, React DOM and UI SDK (`@ui-sdk/core`, `@ui-sdk/react`), which the controls are drawn over, are peers, so your project installs them. An App does not need this package: mistri brings it.

## What you'll see

- Tactile buttons, toggles, badges, avatars, and segmented controls dressed by the active look's semantic tokens — light or dark, with WCAG 1.4.11 verified control boundaries.
- Accessible fields with silky 3px accent focus halos, distinct muted `readOnly` surfaces, unified `FileField` input bars, and automatic `id` / `aria-describedby` / `aria-invalid` wiring.
- Composite product views (`DataTable`, `KanbanBoard`, `CalendarView`, `GanttView`, `SplitView`) and 13 responsive SVG charts that adopt all 11 themes automatically.

![Mistri UI buttons in Porcelain: primary, secondary, ghost and danger in three sizes, each at rest, loading as a ring in place of its words, and disabled, then two at full width.](../../../assets/guide/ui-actions-light.webp)

![Mistri UI form controls in Porcelain: text and number boxes with their icons inside, one refused with its reason, tags, a six-digit code, a file box, a switch, a slider, and radio and checkbox cards.](../../../assets/guide/ui-forms-light.webp)

![Mistri UI views in Porcelain: a filter bar over a sortable DataTable, CardGridView, KanbanBoard, a week in CalendarView, TreeView, GanttView, and WaterfallView.](../../../assets/guide/ui-views-light.webp)

## What it holds

| Export | What it is |
| --- | --- |
| `Button` | `variant` (`primary`, `secondary`, `soft`, `outline`, `ghost`, `danger`, `danger-soft`), `size` (`xs`, `sm`, `md`, `lg`), `loading` |
| `Field` | A label over one control, a `hint` under it, then a `problem`; `children` is the control, or a function of its wiring for a control of several parts |
| `Modal` | Open while mounted; `onClose` is told once, however it closed; `closeLabel` draws a cross in the top corner under that name, which steps aside while a button of your own says the same word |
| `DropMenu`, `DropItem`, `DropGroup`, `DropSeparator` | A menu on a button |
| `Dropdown` | A listbox: one choice from a list |
| `Typeahead` | A box with a list that narrows as you type |
| `DateField` | A date and its calendar, in the `words` it is given |
| `Icon`, `registerIcons` | Draws the glyphs you register, by name |
| `Badge`, `PhotoTiles`, `IconRows` | Status and hero badges (`tone`, `pill`, `onRemove`); two to four photos in one 4:3 mosaic; up to four rows of an icon and a line |
| `Switch` | One on/off choice as a switch (`checked`/`onCheckedChange`, or `defaultChecked`), with an optional `label` and `description`; `loading` refuses a press while keeping focus |
| `Tabs` | One panel at a time from a row (`tabs` of `value`, `label`, `children`); arrow keys walk the row, a disabled tab is skipped |
| `Drawer` | A sheet from an edge (`side` `left` or `right`, at most 420px, full width on a phone); controlled with `open`/`onOpenChange`, `closeDisabled` refuses a dismissal |
| `Popover` | A small layer anchored to a `trigger` element; Escape and a click outside dismiss it, focus returns on close |
| `Avatar` | A person's picture, or their initials where there is none (`name` → `AL`, `A`); sizes `xs`, `sm`, `md`, `lg`, `xl` |
| `Pagination` | The pages of a list as buttons (`page`, `pages`, `onPageChange`); the current page is `aria-current`, never a button to itself, steps disable at the ends, long runs shorten with an ellipsis |
| `Carousel` | One slide at a time from a row (`slides` of `label`, `children`); Previous/Next disable at the ends, dots jump to a slide, arrow keys move, Home/End go first/last |
| `Resizable` | Two or more panes on a handle (`panels` of `label`, `defaultSize`, `minSize`); the handle is a separator with `aria-valuenow` in percent, walked by arrows, Home/End, or dragged by pointer |
| `ScrollArea` | A region that scrolls inside itself (`ariaLabel`, `orientation`, `maxHeight`); the viewport is a labeled tab stop with its own thumb |
| `Tooltip` | A short supplementary note on a `trigger` element, said on hover and on focus alike; the note carries `role="tooltip"` and the trigger names it while open |

Every change callback (`onValueChange` and `onValueCommit`, `onCheckedChange`, `onPressedChange`, `onOpenChange`, `onPageChange`, `onIndexChange`, `onSizesChange`, `onText`) hears the new value, then its details, `{ reason, source, event? }`. `reason` is UI SDK's word where it gives one (`escape-key`, `outside-press`, `item-press`) and one short word otherwise (`toggle`, `select`, `input-change`); each callback's type lists the words it can hear. `source` is `pointer`, `keyboard`, or `program` when the page made the change, and then `event` is absent:

```tsx
<Drawer open={open} onOpenChange={(next, details) => {
  setOpen(next);
  if (!next && details.reason === 'escape-key') discardDraft();
}} />
```

`style.css` is the single stylesheet for `@mistriwork/ui`: the tokens, the primitives' rules and the composite surface styles in `mistri-ui` and `mistri-ui-surfaces` cascade layers, so any unlayered rule of your page's own wins. To place individual sheets in a layer of your own, import the files it joins: `@import '@mistriwork/ui/tokens.css' layer(base);` and `@mistriwork/ui/controls.css` the same way. Shadow DOM and micro-frontend hosts that want only specific surface CSS layers (omitting unused chart or view styles) can import any of the 22 modular stylesheets directly from `@mistriwork/ui/styles/surfaces/*.css` (such as `base.css`, `primitives.css`, `views.css`, `charts.css`, `views-tables.css`, and `views-schedule.css`). A control's parts are known by their `data-slot` (`[data-slot='button']`, `[data-slot='dialog-content']`), not by a class, so that is what a rule of your own selects.

What a reader moves, walks or edits in place is not a control but a behavior to build one on: `@mistriwork/ui/behaviors/index.js` holds `Sortable`, `Transfer`, `Days`, `Spans`, `Scrub`, `Pick`, `Turns`, `Widths` and `Editable`, with `behaviors.css` beside it. See [Build a component on the behaviors](/docs/behaviors/).

## App surface modules

Inside an App (or an embedded React host), composite views, SVG charts, collaborative workspace blocks, and agent surfaces share one lazy host module and stylesheet copy across the shell:

| Module | What it holds |
| --- | --- |
| `@mistriwork/mistri/views` | Full composite views barrel: `AppShell`, `Sidebar`, `TopBar`, `PageHeader`, `DataTable`, `KanbanBoard`, `CalendarView`, `GanttView`, `WaterfallView`, `SplitView`, `FilterBar`, `ActivityTimeline`, `TreeView`, `CardGridView`, `CsvImportWizard`, `ReviewQueueView`, `AccountSettingsView`, `AiAssistantPanel`, `AiPromptComposer`, `AiProposalCard`, `DecisionChip`, `SignInCard`, `InviteAcceptCard`, `OAuthConsentCard`, `FileLightbox`, `AttachmentList`, `PhotoMosaic`, `MediaGallery`, `OnboardingChecklist` and `SpotlightTour` |
| `@mistriwork/mistri/views/*` | Granular per-view subpaths (`kanban`, `data-table`, `calendar`, `gantt`, `tree`, `card-grid`, `split`, `review-queue`, `activity-timeline`, `ai-assistant`, `csv-import`) for minimal bundle weight — e.g., `@mistriwork/mistri/views/kanban` cuts raw JS closure by ~90% and `/views/data-table` by ~71% compared to the full `/views` barrel |
| `@mistriwork/mistri/charts` | Responsive SVG charts: `Sparkline`, `AreaChart`, `LineChart`, `BarChart`, `StackedBarChart`, `MiniBars`, `DonutChart`, `BreakdownList`, `FunnelChart`, `FunnelSteps`, `HeatmapMatrix`, `RadarChart` and `RadialGauge` |
| `@mistriwork/mistri/primitives` | Operational controls, 16 pickers (`Combobox`, `EntityPicker`, `TreeSelect`, `DatePicker`, `DateTimePicker`, `ColorPicker`, …), `CalendarGrid`, `StepHeader`, `CommandPalette`, layout and form primitives (`Grid`, `Stack`, `Row`, `Card`, `FormColumns`) and display primitives (`SegmentedControl`, `StatusDot`, `Badge`, `StatCard`, `EmptyState`, `DescriptionList`, `ItemList`, `ItemRow`, `FormattedValue`, `AiBadge`) |
| `@mistriwork/ui/workspace.js` | Collaborative workspace primitives: `RangeGrid` (spreadsheet selection, drag-fill, formulas), `Presence` (live participant avatars), and `Discussion` (threaded comments) — demonstrated in `examples/relay` |
| `@mistriwork/agent-ui` | Agent surfaces: `<AgentIde>`, `<AgentDagView>`, `<PatchReviewBar>`, `<ContextPicker>`, and `useAgentDagStream` for live multi-agent DAG & ACP workbenches ([Agents & ACP](/docs/agents/)) |

## Edit a shared draft

Use `CollaborativeRichText` from `@mistriwork/mistri/page` when several signed-in editors need to write together. Open the same route in two sessions to see each other's selections, cursors and changes. Undo applies to the current editor's own changes. Ordinary rich text fields keep their existing behavior.

```tsx
import { CollaborativeRichText } from '@mistriwork/mistri/page';

export function TeamNotes() {
  return <CollaborativeRichText label="Team notes" endpoint="/draft" placeholder="Add a note…" />;
}
```

Use the mounted URL of the app route. Changing `endpoint` opens a different session. The default transport sends same-origin JSON POST requests. For a custom client, supply `exchange(endpoint, body, signal)` and return a fetch `Response`.

### Authorize each request and store the draft

Use Mistri's built-in `createSqliteRichTextDraftStore` or `createPostgresRichTextDraftStore` factories beside `createRichTextSync` in `routes/draft.route.ts` — no hand-written SQLite/Postgres table boilerplate required:

```ts
import { createRichTextSync, createSqliteRichTextDraftStore, defineRoute } from '@mistriwork/mistri/commands';

const store = createSqliteRichTextDraftStore(process.env.DRAFT_DB!);
const sync = createRichTextSync(store);
const members = new Map([['account-1', 'Ada'], ['account-2', 'Sam']]);

export default defineRoute({
  methods: ['POST'],
  auth: 'signedIn',
  handle(ctx) {
    const name = ctx.actor.roles.includes('editor') && members.get(ctx.actor.account ?? '');
    return sync(ctx, name ? { room: 'team-a/notes/v1', name } : null);
  },
});
```

Create the sync handler once. Resolve access, room and public name on the server for every request, including retries. Include the tenant, document ID and generation in the room key. Change the generation when replacing or recreating a document so old tabs cannot replay edits into it. Return a null grant to deny access. All participants in the room can edit the whole draft. For multi-worker deployments, swap in `createPostgresRichTextDraftStore(pool)`.

Keep the binary Yjs state and opaque version together. The store must atomically insert if absent or update only the expected version. Return `false` on a conflict so the handler can reload and merge. Use a shared store across workers. Treat drafts as private data and apply your app's retention policy.

### Saving and reconnecting

- `onValueChange(html)` emits the initial HTML and subsequent local and remote changes. Publish through a separate command that checks permissions and sanitizes the HTML. Syncing a draft leaves application records untouched.
- `onStatusChange` reports `connecting`, `saving`, `synced`, `offline`, `denied` or `rejected`. Keep the editor mounted while changes are pending: one a hidden `<Activity>` keeps sends them when it is shown again. Offline edits live in the open tab and retry on reconnect. Losing access hides the editor. A rejected update leaves the draft available to copy.
- The editor polls about once per second while idle. Changes send sooner. Presence expires after 12 seconds without contact and is local to each server process. Route a room to one worker for a complete participant list.
- Each process tracks up to 1,024 active rooms and 50 sessions per room. Both the encoded document and each update have a 512 KiB limit. Shared drafts support rich text, lists and tables. Images and mentions remain available in ordinary fields.

## A full-page project board

Use a workspace frame when the screen belongs to one project. The standard card can carry an image and an activity summary while keeping its priority, labels and keyboard handle. Use `tabActions` for controls beside the tabs, outside the arrow-key navigation. The tab row disappears when `tabs` is empty or omitted. Put controls that should always be visible in `actions`.

```tsx
import { AppShell, KanbanBoard, PageHeader } from '@mistriwork/mistri/views';

export function Board({ filters, sidebar, issues, lanes, onMove, onCreate }) {
  const cards = issues.map(({ image, comments, ...card }) => ({
    ...card,
    cover: image ? <img src={image} alt="" /> : undefined,
    metadata: comments ? <span>{comments} comments</span> : undefined,
  }));
  return (
    <AppShell
      layout="workspace"
      sidebarProps={sidebar}
      header={
        <PageHeader
          title="Product"
          tabs={[{ id: 'work', label: 'Work' }, { id: 'history', label: 'History' }]}
          tabActions={filters}
        />
      }
    >
      <KanbanBoard
        columns={[{ id: 'ready', title: 'Ready' }, { id: 'done', title: 'Done' }]}
        cards={cards}
        value={lanes}
        onValueChange={onMove}
        onCreateRequest={onCreate}
        laneHeight="content"
        mobileLayout="scroll"
        cardLayout="detailed"
      />
    </AppShell>
  );
}
```

The workspace reads the active App theme. Use `recipes.board` to choose the lane style and `parts['board.lane']` and `parts['board.card']` to adjust surfaces. For navigation, use `colors.light.nav` and `colors.dark.nav` or the `nav.item` and `nav.current` parts. The same parts style declarative boards and the SDK views.

A tag such as `{ label: 'Design', series: 4 }` takes the fourth color in the active chart palette. Series numbers run from 1 to 8. A series takes precedence over a tone. Give a category the same slot in light and dark palettes and check text contrast against its tinted background. Keep semantic tags such as `{ label: 'Blocked', tone: 'critical' }` on status tones.

Use images from a trusted source. Give informative images a meaningful alt text. Leave decorative ones empty. A workspace option can supply a `logo` in place of its initials. For a complete custom card body use `renderCard`, which replaces both slots and the default handle. Supply a named `TransferHandle` from `@mistriwork/mistri/behaviors` in that case.

Use `onCreateRequest(columnId, title)` for a host that assigns IDs. Update the cards and lane map from the accepted response. Resolve on success, or reject or return `false` to retain the draft and display `words.createError`. The board allows one outstanding request and inserts no temporary card. This callback takes precedence over `onCreateCard`, which still reports local quick-adds with generated IDs.

The default frame stays embedded. Lanes stay capped and stack on small screens unless configured above. Content height lets the document scroll. The scroll option keeps a single row of lanes on phones. Existing cards use the compact layout by default.

## Browse a workspace

`LineChart` includes zero on its value axis. For a price or a rate whose movement matters more than its size, pass `valueAxis="fit"` and the axis runs over the readings alone. Bars and areas always keep zero, because their length and fill are read from it.

Use `CardGridView` with `gridHeight="content"` to let the page scroll through a portfolio. The default grid retains its own scroll area. Supply `item.footer` for a custom footer such as a progress bar and a team summary. It replaces the assignee and meta row. Buttons and links in a card act independently of `onCardClick`. A supplied toolbar stays visible when a filter returns zero items.

For a list with a reading pane, use the item form of `SplitView`. Pass `height` to size it to the available space. Without it the default height limits apply. Built-in search hides a filtered-out detail and restores it when the record reappears, unless the reader picked another result.

## Choose a picker

`@mistriwork/ui` and `@mistriwork/mistri/primitives` ship 16 selection and value pickers; pick the narrowest one that matches how the reader chooses:

| Picker | Entry point | Use this when… |
| --- | --- | --- |
| `Select` | `@mistriwork/ui`, `/ui`, `/page`, `/primitives` | One choice from a fixed list in a field frame (`label`, `hint`, `problem`), or standalone without a search box |
| `MultiSelect` | `@mistriwork/ui`, `/primitives` | Several choices from a fixed list in a field frame, keeping the menu open while items toggle on and off |
| `Dropdown` | `@mistriwork/ui`, `/ui`, `/primitives` | One choice on a bare trigger button (a toolbar filter or inline cell), with optional item tones, swatches and footer actions |
| `MultiDropdown` | `@mistriwork/ui`, `/primitives` | Several choices on a bare trigger button, with the same item tones, badges and non-selecting footer actions as `Dropdown` |
| `Combobox` | `@mistriwork/mistri/primitives` | Searching a large or grouped option list (`multiple` for removable chips, `creatable` / `onCreate` to add a new option in place) |
| `Autocomplete` | `@mistriwork/mistri/primitives` | Free text where any typed string is valid and the popup only suggests completions |
| `Typeahead` | `@mistriwork/ui`, `/primitives` | Your code owns fetching, ranking, row markup (`renderItem`) and input text (`text`/`onText`, `onPick`), such as `useOptions` in an App |
| `Listbox` | `@mistriwork/mistri/primitives` | An always-open inline option list inside a panel, popover or split pane (no trigger button), single or `multiple` |
| `EntityPicker` | `@mistriwork/mistri/primitives` | Picking one or several people or domain records (`code`, monogram `Avatar`, `subtitle`, status `badge`) with async `loadEntities` search |
| `TreeSelect` | `@mistriwork/mistri/primitives` | Picking one or several nodes from a nested hierarchy (folders, categories, org units) with branch expand/collapse and search |
| `DateField` | `@mistriwork/ui`, `/page`, `/primitives` | Typing an ISO date (`YYYY-MM-DD`, or `withTime` for wall-clock time) beside a calendar popover, keeping typed drafts as plain text |
| `DatePicker` | `@mistriwork/mistri/primitives` | Picking a single date (`mode="single"`) or a start-and-end span (`mode="range"`) with segmented input and quick presets (`CalendarGrid` draws the month inline) |
| `DateTimePicker` | `@mistriwork/mistri/primitives` | Picking a date, segmented wall-clock time (`TimeInput`) and optional IANA timezone (`showTimezone`) as one timestamp |
| `ColorPicker` | `@mistriwork/mistri/primitives` | Picking a color from a 2D canvas, hue/alpha sliders, swatches or eyedropper (`onValueChange` while dragging, `onValueCommit` on release) |
| `ChoiceCards` | `@mistriwork/ui`, `/ui`, `/primitives` | Two to six choices (`label` and optional `icon`) that should all stay visible as cards; radio group by default, or `multiple` with `exclusive` |
| `CheckCards` | `@mistriwork/ui`, `/page`, `/primitives` | Several independent cards (`key`, `label`, `help`, `icon`, `on`) toggled on and off as one arrow-walked checkbox group |

## Standalone host suites & workspace surfaces

Host applications bundling `@mistriwork/ui` and `@mistriwork/kit` without the full Mistri App server can import browser-safe modules directly with zero workspace aliases:

- **Command palette:** import `CommandPalette` (or `CommandBox`) from `@mistriwork/ui`, `@mistriwork/ui/CommandPalette.js`, or `@mistriwork/ui/primitives/menus.js`.
- **Shared rich-text editor & collaborative sessions:** import `RichTextEditor`, `CollaborativeRichText`, `openDraft`, and `useDraftSession` from `@mistriwork/kit/editor.js` (with `@mistriwork/kit/editor.css`). Pass the handle returned by `useDraftSession({ endpoint, exchange })` into `<CollaborativeRichText session={session} />` to share one `Y.Doc`, `awareness`, `readOnly` state, and `flush()` acknowledgement across toolbars, editors, grids, and slides before switching files.
- **Host-owned bulk action bars:** pass `selectionBar="none"` to both `DataTable` and `CardGridView` when rendering a single shared `BulkActionBar` above both views so only one `Clear selection` action appears. Client-side bulk actions automatically scope to currently visible rows when filters hide selected records.
- **Formula grids, threaded discussions, and decks:** import `RangeGrid`, `Discussion`, and `DeckStage` from `@mistriwork/ui/workspace.js` with `@mistriwork/ui/workspace.css`. On `GridColumn`, separate stored formulas from evaluated results with `editValue` and `displayValue`, and sync external formula bars with controlled `range` and `onRangeChange(range, rowIds)`. On `Discussion`, use `composerOnly`, `renderActions`, and `Message` `parentId` / `resolved` fields for multi-thread sidebars. Use `DeckStage` for controlled filmstrip + projected slide authoring with isolated speaker notes and focus restoration after delete.

`@mistriwork/ui/workspace.css` ships lowest-priority `@layer m-guest` defaults so standalone hosts render cleanly out of the box. Override these minimal CSS variables on `:root` to match your host palette:

```css
:root {
  --sans: system-ui, -apple-system, 'Segoe UI', sans-serif;
  --ink: #18181b;
  --ink-muted: #52525b;
  --surface: #ffffff;
  --raised: #f4f4f5;
  --line: #e4e4e7;
  --accent: #2563eb;
  --accent-ink: #1d4ed8;
  --accent-soft: #eff6ff;
  --on-accent: #ffffff;
  --focus: #2563eb;
  --radius: 0.5rem;
  --radius-card: 0.75rem;
}
```

## Common mistakes

- An icon draws nothing → register its glyph first with `registerIcons`; the package ships none.
- A dialog will not close from its own button → unmount it: a `Modal` is open for as long as it is rendered.
- A rule of your own loses to a primitive's → your stylesheet is in a cascade layer declared before `mistri-ui`; import the files into your layer instead of `style.css`.

## Related

- [Component library](/components/): every primitive and room, in each look, light and dark.
- [Custom components](/docs/custom-components/): the same primitives inside an App.
- [Themes](/docs/themes/): the tokens a look sets, and how to set your own.
