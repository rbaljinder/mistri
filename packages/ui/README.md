<img src="mark.svg" alt="mistri" width="48" height="48" />

# @mistriwork/ui

The standalone React primitives both shells, mistri's and tablewalk's, are
drawn with: Modal, DropMenu, Dropdown, Typeahead, Button, Field, Icon and
DateField over [UI SDK](https://ui-sdk.dev), the tokens and stylesheet they
are drawn with, and the zoom-aware ruler a page measures by.

The form controls are built on them: `TextField`, `TextArea`, `MaskedField`,
`MoneyField`, `SensitiveField`, `FileField`, `Select`, `MultiSelect`, `YesNo`, `ChoiceCards`, `Checkbox`, `Consent`, `Slider`,
`HelpTip`, `ProgressBar`, `StepHeader`, `ActionBar`, `FormColumns` and `ReviewList`, with named masks (`phone`, `date`,
`month`, `ssn`, `zip`, `digits`, `money`, `grouped`) or custom `Mask` pairs. Each takes a value and an `onValueChange`
(or `onCheckedChange`) and draws what it is told. A typed MM/DD/YYYY date is `MaskedField` with `mask="date"`; the
calendar field is `DateField`.
The landing hero's blocks ship beside them: `Badge` (a few words and an optional icon in a pill), `PhotoTiles`
(two to four photos in a mosaic, sized before they arrive) and `IconRows` (up to four rows of an icon and a line);
the icons, the words and the image addresses are props.

A control is a Field, so its label, hint and problem are wired into it, and its problem's line is kept in the flow so
saying it moves nothing. A theme restyles them all together through the palette, the faces, `--field-radius` and
`--field-edge`, and a field label's weight is the theme's label role.

No class names a control. Each part carries a `data-slot` (`button`, `input`, `select-trigger`, `dialog-content`,
`calendar-day`, …) and says its state in attributes (`data-variant`, `data-size`, `data-checked`, `data-invalid`,
`data-open`), and that is what a stylesheet and a test select by. A caller's own `className` lands on the part it
always did and is the caller's to dress.

Every component here is also a slot of the control kit seam (`defineUiKit`): an App can draw any of them itself, or
dress the default with `dress('Button', (Button, props) => …)`.

A primitive reads no data, address or message catalog: its words, its icons,
its answers and its hooks are props, and it renders with no server behind it.
React, React DOM and UI SDK (`@ui-sdk/core`, `@ui-sdk/react`, pinned to the
version this release was tested with) are peers: a project drawing with these
installs them.

```tsx
import '@mistriwork/ui/style.css';
import { Button, Modal } from '@mistriwork/ui';
```

For a standalone page, import `@mistriwork/ui/style.css` as above. It includes
the kit styles for controls and charts. The split sheets under `styles/surfaces/`
are workspace-only entries for the hosted SDK, which loads its kit styles once
before loading individual views. The published package omits those entries.

`style.css` is the single stylesheet for `@mistriwork/ui`: the tokens (`tokens.css`),
what the controls wear (`controls.css` and `behaviors.css`), the answers to the
reader's contrast and transparency settings (`preferences.css`) in a `mistri-ui`
cascade layer, and the composite surface rules (`styles/surfaces.css`) in
`mistri-ui-surfaces`, so any unlayered rule of the page's own wins over them. A
page with a layered stylesheet of its own can take the files into a layer it
names instead (`@import '@mistriwork/ui/tokens.css' layer(base);`). `controls.css`
nests layers of its own inside whichever layer takes it, so every rule beside it
in that layer stands over a control's default dress. An Icon draws the glyphs
registered with `registerIcons`; a DateField says the `words` it is given, as do
Carousel, Resizable and Pagination (a `words` object over English defaults). One
rule names the rest: a name no one sees is `ariaLabel` (Modal, Tabs, Popover,
Carousel, Resizable, ScrollArea, Pagination, Drawer), and `label` is only ever
text drawn on the page. A Field's `optional` is the word drawn beside the label
of a field that is not required.

For a right-to-left carousel, set `dir="rtl"` on the page or a parent element.
The chevrons and arrow keys follow the reading direction. Home and End always
select the first and last slides. At viewport widths of 30rem or less, use the
slide indicators below the content. They wrap to keep each target reachable.

For a paginated `DataTable`, use `words.range(first, last, total)` to format
the visible row count and `words.pageStatus(page, pages)` to format the page
number. The table announces the range as the reader changes pages. Row and
page numbers start at 1. An empty table passes three zeros to `range`.
In cards up to 26rem wide, the counts share a row above the page buttons.

At panel widths of 640px or less, `DataTable` switches to labeled cards and
`KanbanBoard` stacks its lanes. Set `mobileLayout="scroll"` on either to keep
the horizontal layout. For usage data, choose a full-width primary field and
two or three fields per line. Unlisted visible columns follow in table order.
The host computes the footer for the desired scope, such as all filtered rows.
Sorting and pagination only move the body rows.

```tsx
<DataTable columns={columns} data={agents} getRowId={row => row.id}
  cardLayout={{ primary: 'agent', columns: 3, order: ['spend', 'rate', 'context'] }}
  summary={{ agent: 'Total', spend: totalSpend, input: totalTokens }} />
```

For a wide diagram, give `ScrollArea` a ref to the current node. Horizontal
overflow reveals paging buttons, progress and a shortcut to that node.

```tsx
<ScrollArea orientation="horizontal" ariaLabel="Dependencies"
  navigation={{ previousLabel: 'Back', nextLabel: 'Next',
    selected: { label: 'Show task', ref: selectedTask } }}>
  {diagram}
</ScrollArea>
```

## The behaviors

`@mistriwork/ui/behaviors/index.js` is what a component of your own is built on
where a reader moves, walks or edits something in place: a list whose order is
the reader's (`Sortable`), things carried between lists (`Transfer`), a month a
keyboard walks (`Days`), stretches along tracks (`Spans`), a position read
along a line (`Scrub`), one of a list shown beside it (`Pick`), a list worked
one at a time (`Turns`), column widths (`Widths`) and values edited where they
stand (`Editable`). Each is a UI SDK primitive with React parts: roles, keys,
announcements and `data-*` on elements you dress, and nothing drawn. A root's
change callback hears the value and then the reason, the hand and the event, as
every control's does, with `cancel()` to refuse the change. The primitives
themselves (`sortable`, `transfer`, …) and `createParts` are exported beside
the parts, for parts on elements of your choosing.

`behaviors.css` gives the slots only what a behavior needs to work wherever it
stands, and a plain grip. In an App, a component imports them from
`@mistriwork/mistri/behaviors`
([guide](https://mistriwork.dev/docs/behaviors/)).

## App surface modules

Charts, composite views and operational controls built on these primitives ship
in `@mistriwork/mistri` as lazy host modules (Preview), all dressed by the
shared surface stylesheet:

- `@mistriwork/mistri/views` — composite product views (`AppShell`, `DataTable`, `KanbanBoard`, `CardGridView`, `SplitView`, `CalendarView`, `GanttView`, `WaterfallView`, `TreeView`, `ActivityTimeline`, `ReviewQueueView`, `CsvImportWizard`, `AccountSettingsView`, `AiAssistantPanel`, `AiPromptComposer`, `AiProposalCard`, `DecisionChip`, `SignInCard`, `InviteAcceptCard`, `OAuthConsentCard`, `FilterBar`, `FileLightbox`, `AttachmentList`, `PhotoMosaic`, `MediaGallery`, `OnboardingChecklist`, `SpotlightTour`).
- `@mistriwork/mistri/charts` — pure-SVG responsive chart components (`Sparkline`, `AreaChart`, `LineChart`, `BarChart`, `StackedBarChart`, `MiniBars`, `DonutChart`, `BreakdownList`, `FunnelChart`, `FunnelSteps`, `HeatmapMatrix`, `RadarChart`, `RadialGauge`).
- `@mistriwork/mistri/primitives` — operational controls, pickers, `CommandPalette`, overlays, menus, layout primitives (`Grid`, `Stack`, `Row`, `Card`, `FormColumns`) and display primitives (`SegmentedControl`, `StatusDot`, `Badge`, `StatCard`, `EmptyState`, `DescriptionList`, `ItemList`, `ItemRow`, `FormattedValue`, `AiBadge`).

## Building an overview

Use `PageHead` for the page title and put the time range or primary action in
`actions`. The subtitle explains the scope of the page. Short facts such as
the reporting date can go in `meta`.

Group related figures in a single `KpiStrip`. The strip owns their frame,
and its available width determines how many fit on a row. A four-column
strip reflows into pairs and then single figures inside a narrow panel.
Standalone `StatCard` components keep their own frame.

Use `Card variant="elevated"` to emphasize a chart beside a regular card.
The theme controls the depth. Flat themes use a solid edge and soft or
raised themes use layered shadows. The **Receivables → Workspace** story
combines these cards with `AppShell`. Open a customer from the dashboard
or invoice list and press Escape to return to the same row.

```tsx
import { EmptyState, KpiStrip, PageHead, StatCard, Stack } from '@mistriwork/ui/primitives.js';

<Stack gap="lg">
  <PageHead title="Receivables" eyebrow="Finance" meta="June 2026" />
  <KpiStrip ariaLabel="Invoice balances" columns={2}>
    <StatCard label="Collected" value="$48,200" trend={[31500, 46100, 40800, 48200]} />
    <StatCard label="Outstanding" value="$8,640" hint="3 open invoices" />
  </KpiStrip>
  <EmptyState compact headingLevel={2} title="No overdue invoices" description="The next payment is due July 2." />
</Stack>
```

Use the centered `EmptyState` for an entire page and `compact` for an inline
answer beside a chart or below a section heading. Choose `headingLevel` to fit
the page outline (2, 3 or 4, default 3). When a filter hides the rows, use
`action` for a way to clear it and move focus to the results as they appear.
The **Receivables** stories demonstrate both layouts.

## Exports

Its exports are its public API, and nothing else is: `@mistriwork/ui` (every
core primitive and the zoom-aware ruler), each primitive module by its path
(`@mistriwork/ui/Button.js`, `@mistriwork/ui/behaviors/index.js`, …), and the
stylesheets (`style.css`, `tokens.css`, `controls.css`, `behaviors.css`,
`preferences.css`).

Part of [mistri](https://mistriwork.dev);
[source](https://github.com/rbaljinder/mistri/tree/main/packages/ui).

## Read-only boards

Set `readOnly` on `KanbanBoard` when the host owns all changes. Pass the current lane map as `value`. Cards have no drag handle, pickup behavior or quick-add action. Lane collapse still works. With `onCardClick`, use Enter or Space to open a card and Up, Down, Home or End to move within a lane.

Use `renderPriority`, `renderOwner` and `renderDueDate` to customize individual fields while retaining the default card. Supply `overdue` on the card when the host's calendar and workflow mark a deadline as missed. The card keeps a visible text label alongside the due date, localized through `words.overdue`. Use a text tag such as “Blocked” for workflow states that need to remain legible in either theme.

Give the primary action an accessible name through `cardActionLabel={card => 'Open ticket ' + card.code}`. A button inside `metadata` keeps its own action. Do not give the nested button a second handler for opening the same ticket.

### Actions in narrow alerts

An `Alert` with an action puts the action below its message when the available content width is 22rem or less. This follows the alert’s container even inside a wide desktop viewport. A dismiss button stays beside the message.

### Dense project boards

Set `laneLayout="wrap"` to keep every lane inside a tablet or split panel. Above 640 CSS pixels, lanes wrap at the minimum width for the card layout. Set `minLaneWidth={220}` to use a different floor in CSS pixels. Narrower panels still honor `mobileLayout`. Omit `laneLayout` to retain horizontal scrolling.

Use `cardLayout="dense"` for the detailed hierarchy with tighter gutters, a stronger title and the owner's name alongside the avatar. Keep short labels in `tags` and put activity counts or independent ticket actions in `metadata`. On small screens lanes stack by default. Choose `mobileLayout="scroll"` when comparing adjacent lanes matters more. Use `laneHeight="content"` to avoid a second vertical scroll area.

```tsx
import { KanbanBoard } from '@mistriwork/ui/views.js';

<KanbanBoard
  columns={columns}
  cards={tickets}
  cardLayout="dense"
  laneHeight="content"
  value={lanes}
  onValueChange={setLanes}
  accepts={canMove}
  onTitleChangeRequest={async (card, title) => {
    const updated = await saveTitle(card.id, title);
    if (!updated) return false;
    setTickets(rows => rows.map(row => row.id === card.id ? updated : row));
  }}
/>
```

The edit button appears when the host supplies `onTitleChangeRequest` on a writable board with standard cards. Enter saves, Escape cancels, and a rejection or `false` keeps the draft available to retry. The host owns the saved title, authorization and transition rules. With a custom `renderCard`, supply your own editor. To move a ticket by keyboard, focus its grip, press Space, use arrow keys, then press Space to drop or Escape to cancel.

## Tabs inside a panel

On a panel with 20px padding, use `<Tabs variant="underline" listInset="20px" hideIconsOnNarrow items={items} ariaLabel="Detail views" />`. The underline reaches both edges while the labels stay inset. Below 28rem of available panel width, decorative icons disappear. Counts and text remain visible. The list, icons and counts expose the parts `tab-list`, `tab-icon` and `tab-count`, including for shadow hosts. Keep the selection in `value` and `onValueChange` when changing panels.

## Dashboard entry

Use a dedicated module for a dashboard. Put the leading icon in the label, the secondary number in `secondaryValue`, the rate in `caption` and the host's chart in `sparkline`.

```tsx
import { StatCard } from '@mistriwork/ui';

export function UsageCard() {
  return (
    <StatCard
      label={<><span aria-hidden="true">◉</span> Active agents</>}
      value="4"
      secondaryValue="/ 6"
      caption="$0.56 per minute"
      sparkline={
        <svg viewBox="0 0 64 22" width="64" height="22" aria-hidden="true">
          <path d="M0 20H12V12H24V16H36V8H48V10H56V2H64" stroke="currentColor" fill="none" />
        </svg>
      }
    />
  );
}
```

Load `@mistriwork/ui/style.css` once in the host. This entry only needs the card import. The production check in `scripts/agent-ui-smoke.mjs --built` bundles the example with esbuild, automatic JSX, minification and ESM output. The measured JS was 51,142 bytes and 20,292 bytes gzipped, excluding React, React DOM and styles. The host's fonts, data and other panels are outside that measurement.

## Project navigation and health

Keep a named navigation landmark for each independent row. Use links for destinations so people can copy a URL or open it in a new tab. Use `NavigationGroup` from `@mistriwork/ui` for Left, Right, Home and End within a row. Arrows follow the reading direction and skip unavailable buttons. Tab and normal link activation still work. Keep global shortcuts and recent destinations in the host.

```tsx
<NavigationGroup ariaLabel="Project views">
  {views.map(view => <ButtonLink key={view.href} href={view.href}
    aria-current={view.href === current ? 'page' : undefined}>{view.title}</ButtonLink>)}
</NavigationGroup>
```

Use a wrapping header so status and links stay together on a phone. When no tasks are scheduled, show the empty state in words and omit the progress bar. For a local action, the native button in the card uses its label as the name and its figure and caption as the description. Enter and Space work without extra keyboard handlers. Avoid nesting controls in an actionable card. A valid `href` takes precedence over `onActivate`.

```tsx
<ProgressSummary
  status={<Badge tone={blocked ? 'warning' : 'good'} dot>{blocked ? 'Blocked' : 'Clear'}</Badge>}
  value={done} max={total} label={`${done} of ${total} complete`} empty="No tasks scheduled"
  actions={<><ButtonLink href="./blocked">Blocked work</ButtonLink><ButtonLink href="./review">Review</ButtonLink></>}
/>
<StatCard label="Blocked" value={blocked} caption="Open dependencies"
  valueFirst onActivate={() => showPanel('dependencies')} />
<Badge className="ticket-state" dot tone="info">{localizedState}</Badge>
```

Omit `valueFirst` for label-first order. The parts `stat-label`, `stat-figure` and `stat-caption` accept local typography. Use `--m-badge-gap` for chip icon and dot spacing. In a fixed-layout table, allow the label to wrap while the icon keeps its width. Shadow hosts can use `::part(badge-label)` and `::part(badge-icon)`.

```css
.ticket-state { --m-badge-gap: .25rem; max-width: 100%; height: auto; min-height: 1.375rem; }
.ticket-state [part="badge-icon"] { flex: none; }
.ticket-state [part="badge-label"] { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
```

## Collaborative workspaces

Use the opt-in React entry with your existing Mistri styles. The [Relay example](https://github.com/rbaljinder/mistri/tree/main/examples/relay) connects these components to a headless Mistri App.

```tsx
import '@mistriwork/ui/style.css';
import '@mistriwork/ui/workspace.css';
import { RangeGrid, useDataViews, ViewSwitcher } from '@mistriwork/ui/workspace.js';

type Item = { id: string; title: string; estimate: number };
function Estimates({ rows, save }: { rows: Item[]; save: (patch: { id: string; estimate: number }[]) => Promise<void> }) {
  const state = useDataViews({ rows, getId: row => row.id, searchText: row => row.title, initialView: 'grid' });
  return <>
    <input type="search" aria-label="Find work" value={state.query} onChange={e => state.update({ query: e.target.value })} />
    <ViewSwitcher label="Work" views={[{id:'grid',label:'Grid'},{id:'list',label:'List'}]}
      value={state.view} onChange={view => state.update({view})}>
      {state.view === 'list' ? <ul>{state.visible.map(row => <li key={row.id}>{row.title}</li>)}</ul> :
        <RangeGrid label="Estimates" rows={state.visible} getId={row => row.id}
          columns={[
            { id: 'title', label: 'Task', value: row => row.title },
            { id: 'estimate', label: 'Points', value: row => row.estimate, parse: text => {
              if (!/^\d+$/.test(text)) throw Error('Enter a whole number.');
              return Number(text);
            } },
          ]}
          onCommit={edits => save(edits.map(({ row, value }) => ({ id: row.id, estimate: Number(value) })))}
        />}
    </ViewSwitcher>
  </>;
}
```

- Keep IDs unique and stable across views. Pass `visibleSelection` and `selectVisible` to a controlled table or card grid. Use the visible selection for bulk actions and resolve the inspector through `activeRow`.
- `RangeGrid` windows fixed-height rows. Omit a column's parser for read-only cells. Set `frozen` to the number of leading columns and `groupBy` to a group label function. Paste accepts rectangular TSV up to 10,000 cells. Validate again and authorize every target on the server. Commit the full batch in a transaction and update the controlled rows on success.
- `usePresence`, `activePeers`, `Presence` and `Discussion` work with your transport. Only pass authorized identities and messages. The host handles notifications and expiry. Presence is advisory.
- Key `DraftWizard` by record and account. Pass a revision for conflict detection. Enable optional session storage only for non-sensitive drafts, using a key scoped by app, tenant, account, form version and record.
- Key `PlanReview` by immutable proposal ID. Pass immutable steps from a rule or assistant. Persist receipts through `onReceipt` and supply trusted history to resume. Enforce permissions, revisions and idempotency in the host for every approval.
- `WorkspaceSplit` stacks the inspector in narrow containers. Mount `useWorkspacePreferences` per account, supply a scoped storage key and resolve recent IDs against the current permitted rows.
