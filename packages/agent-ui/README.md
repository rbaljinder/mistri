# `@mistriwork/agent-ui`

Opt-in React workbench, orchestrator, and AI IDE primitives for Mistri Apps, built on `@mistriwork/ui` controls and design tokens.

## Primitives

- **Workbench shell:** `<WorkbenchLayout>`, `<TabStrip>`, `<StatusBar>`, `<CommandPalette>`
- **Orchestrator:** `<SessionTree>`, `<RaceCompare>`, `<ApprovalQueue>`, `<PlanView>`
- **Agent interaction & tooling:** `<AgentThread>`, `<AgentComposer>` (with attachment chips & slash commands), `<ToolCallInspector>`, `<TerminalOutput>` (safe ANSI SGR parser), `<ModeSwitcher>`, `<ModelPicker>`
- **Stream bridges:** `streamStateToThreadMessage`, `mergeStreamingTurn`, `streamStateToToolCalls`, `streamStateToApprovals`, `streamStateToDiffFiles`
- **Pluggable surfaces (zero-dep fallbacks built in):** `<AgentUiProvider>`, `<CodeSurface>`, `<DiffSurface>`, `<DiffView>`, `parseUnifiedDiff`, `<FileTree>`, `buildFileTreeNodes`
- **Optional Pierre adapter (`@mistriwork/agent-ui/pierre`):** `createPierreSurfaces`, `<PierreCodeSurface>`, `<PierreDiffSurface>`, `<PierreFileTree>`

## Standalone workspaces

Load the published `@mistriwork/agent-ui/style.css` in the same root as the components. In a shadow tree, install the sheet inside that shadow root. Place the components inside a `data-agent-ui` container. Each workspace can set `data-theme="light"` or `data-theme="dark"`, or omit it to follow the system. The stylesheet uses CSS `@scope` and includes its own tokens, controls, status markers and meter tracks.

```tsx
import '@mistriwork/agent-ui/style.css';
import { AgentComposer, type AgentSessionCapabilities } from '@mistriwork/agent-ui';

const controls: AgentSessionCapabilities = { queue: true, cancel: true };

<section data-agent-ui="" data-theme="dark">
  <AgentComposer capabilities={controls} running={running} value={draft}
    onValueChange={setDraft} onIntent={submit} onStop={cancel} />
</section>
```

Pass `capabilities` to each session node, thread and composer. With a map, an omitted action is unavailable. An empty map suits an observed log. Omit the whole map to retain the original callback behavior. Use `onResume` with a resumable node. While running, Enter queues and Ctrl or Command plus Enter steers when allowed. A stopped run can accept a new message through `reply`. Set `pendingDecision` on the composer during review and set the thread message’s `turnState` to `pending_decision` or `stopped` when appropriate. Hosts remain responsible for authorizing each operation.

Approval cards take `details` as label and value rows. Supply `rawInput` only to reviewers authorized to see the original text. A collapsed disclosure still puts the text in the DOM. Omit sensitive fields and raw input for other audiences.

## Compact session workspace

Import the public stylesheet once in the same root as the workspace. A minimal Vite or esbuild entry can import the following alongside React. With esbuild, use `esbuild workspace.tsx --bundle --jsx=automatic --outdir=dist` and load both `workspace.css` and `workspace.js`. In a shadow root install the CSS there. The sheet requires CSS `@scope` support.

```tsx
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@mistriwork/agent-ui/style.css';
import { SessionTree, type AgentSessionNode } from '@mistriwork/agent-ui';

const sessions: AgentSessionNode[] = [{
  id: 'a', title: 'Check billing', status: 'running', model: 'Local',
  repositories: [{ id: 'api-a', name: 'api', path: '/checkout/a/api' }],
  children: [{ id: 'b', title: 'Review totals', status: 'waiting_approval' }]
}];
function Rail() {
  const [id, select] = useState('a');
  const [expanded, expand] = useState<readonly string[]>([]);
  const [query, search] = useState('');
  return <aside data-agent-ui="" data-theme="light" data-density="compact">
    <SessionTree sessions={sessions} selectedId={id} onSelect={select}
      density="compact" expandedIds={expanded} onExpandedIdsChange={expand}
      revealSelected query={query} onQueryChange={search} searchable
      slots={{
        leading: node => <span aria-hidden="true">{node.title[0]}</span>,
        secondary: node => node.model,
        trailing: node => <><span>{node.status}</span><span>{node.id === 'a' ? '$0.00' : '—'}</span></>
      }}/>
  </aside>;
}
createRoot(document.getElementById('root')!).render(<Rail/>);
```

Use stable, unique session IDs. Use `defaultCollapsed` for an uncontrolled tree. The regular tree stays expanded by default. `revealSelected` opens the parent path on selection changes, without unlocking a filter or repeatedly reopening a manually closed branch. Arrow keys move and expand, Enter or Space selects. Interactive descendants and actions stay independent. Mark custom action containers with `data-session-action`. Use `slots.primary` for a custom title or `slots.body` for the entire compact row body. Give status a text label even with a custom visual. The controlled `filter`, `onFilterChange`, `query` and `onQueryChange` work with an external toolbar even when the inline controls are closed. Matching descendants appear even when their ancestors were collapsed. Search and filter expansion is temporary. Clearing search restores prior expansion and scroll, and with `revealSelected` a newly selected child stays visible. Keep search text and drafts in host state.

### Styling the container

An explicit `data-theme` wins over the OS preference. Set `data-density="compact"` on the container for smaller controls and gaps. Choose compact tree or thread markup separately with `density="compact"`. Set custom properties directly on the workspace element. The stable styling hooks include the following.

- Use `--surface`, `--raised`, `--line`, `--ink`, `--ink-muted`, `--accent`, `--status-info`, `--status-good`, `--status-warning` and `--status-critical` for colors.
- Set `--sans`, `--mono`, `--type-k`, `--control-h`, `--radius`, `--radius-card`, `--agent-row-gap` and `--agent-row-shadow` for typography and spacing.
- Use `--agent-selected-bg`, `--agent-selected-edge`, `--agent-focus-ring` (a complete outline) and `--agent-footer-bg`. Shadow hosts can style named parts including `session-row`, `session-leading`, `session-primary`, `session-secondary`, `session-trailing`, `session-header`, `activity-row`, `thread`, `composer`, `composer-toolbar` and `composer-footer`.

### Session detail

Keep a single selected ID and a draft per ID above the tabs. Pass `SessionHeader` an avatar, title, model, folder, branch, status, elapsed time and replay button through `actions`. Use `usage={usage == null ? 'Usage unavailable' : <BudgetMeter usage={usage} />}` to distinguish missing counters from real zeros. Pass a controlled `TabStrip` through `tabs`. Render the selected panel below it and keep the composer mounted outside it.

- For Activity, pass chronological events to `AgentActivity`. Give each a stable ID, an icon, title, status and timestamp. Put a command or `<DiffView diff={patch} />` in `detail` for a disclosure, or supply `renderEvent`. Use `child` and `onSelectSession` to navigate. Set `--agent-activity-height` to bound the scroll area. With `follow`, scrolling away from the end pauses following. Save `onAnchorChange` by session and restore through `initialAnchor` when switching panels. Key the activity by session.
- For Subagents, Files and Diff, reuse the same selection with a child `SessionTree`, `FileTree` or `DiffView`. For conversation use `AgentThread` with `stickyScroll`, `renderRole` and the same anchor strategy. Supply each tab's content and choose which view opens in your host.
- `AgentComposer` accepts `variant="integrated"` or `"borderless"`, `toolbar`, `footer`, `draftStatus` and `error`. Choose `action="review"` or `"resume"` with `onSubmit` and the matching capability. Use `action="readOnly"` for observation. Leave action unset for send, queue and steer. Toolbar buttons should explicitly set `type="button"`.
- For scoped approvals, pass the checkout, scope, exact patch and `once` containing only supported actions such as `['deny']`. An empty array is inspect-only. Scoped items never enter bulk or persistent actions. Map allow and deny to validated, matching one-use IDs in the host. Never infer a grant from a UI state.

## Quick Start (Zero Extra Dependencies)

```tsx
import { useState } from 'react';
import {
  AgentComposer,
  AgentThread,
  DiffSurface,
  FileTree,
  StatusBar,
  WorkbenchLayout,
  mergeStreamingTurn,
} from '@mistriwork/agent-ui';
import { useAgentStream } from '@mistriwork/mistri/page';

export function CodingWorkbench({ sessionId }: { sessionId: string }) {
  const [prompt, setPrompt] = useState('');
  const [selectedFile, setSelectedFile] = useState('src/index.ts');
  const stream = useAgentStream(sessionId);
  const messages = mergeStreamingTurn([], stream, { model: 'claude-sonnet' });

  return (
    <WorkbenchLayout
      sidebar={<FileTree paths={['src/index.ts', 'src/parser.ts']} selectedPath={selectedFile} onSelect={setSelectedFile} searchable />}
      main={<DiffSurface patch={stream.diffs[0]?.patch} />}
      inspector={
        <>
          <AgentThread messages={messages} />
          <AgentComposer value={prompt} onValueChange={setPrompt} onSubmit={() => {}} />
        </>
      }
      statusBar={<StatusBar items={[{ id: 'status', label: 'Agent', value: stream.status, tone: 'info' }]} />}
    />
  );
}
```

## Upgrading Code, Diff & File Tree Surfaces with Pierre

Install `@pierre/diffs` (and optionally `@pierre/trees`) in your app, then wrap your workbench with `<AgentUiProvider>`:

```tsx
import * as pierreDiffs from '@pierre/diffs/react';
import * as pierreTrees from '@pierre/trees/react';
import { AgentUiProvider, CodeSurface, DiffSurface, FileTree } from '@mistriwork/agent-ui';
import { createPierreSurfaces } from '@mistriwork/agent-ui/pierre';
import { useLook } from '@mistriwork/mistri/ui';

export function PierreWorkbench({ children }: { children: React.ReactNode }) {
  const { mode } = useLook();
  const surfaces = createPierreSurfaces({
    diffs: pierreDiffs,
    trees: pierreTrees,
    themeMode: mode,
    diffStyle: 'split',
  });
  return <AgentUiProvider surfaces={surfaces}>{children}</AgentUiProvider>;
}
```

Every `<CodeSurface>`, `<DiffSurface>`, and `<FileTree>` inside the provider upgrades automatically to Pierre's Shiki viewer, virtualized split/unified diff, lazy `@pierre/diffs/edit` editor (`editable`), "Add to chat" selection action (`onAddToChat`), and `@pierre/trees` explorer.

## Search and navigate a workspace

Give each command a stable, unique `id`. Results group by first appearance, keeping input order inside each group. Up and Down wrap in display order, skip disabled rows and keep the highlighted result in view. Enter chooses that result unless text composition is in progress. The search input keeps focus and exposes the selected option through `aria-activedescendant`. If an async refresh inserts rows, the palette keeps the active ID while it remains eligible.

The default filter matches a substring. Set `filterMode="words"` to match every word across the label, description, group and keywords. For example, `agents handoffs` finds `{ id: 'discovery', label: 'Discovery', group: 'Agents', keywords: ['harnesses', 'handoffs'] }`.

Pass `scopes={[{ id: '', label: 'All' }, { id: 'Agents', label: 'Agents' }]}` to
filter by the item's `scope` or, by default, its `group`. The empty ID includes
every item. The first scope starts selected. Supply `scope` and `onScopeChange`
to control selection. Switching scopes leaves search text intact. In manual
mode the host supplies the results for the selected scope and query.

For project scopes, aliases, exact title ranking and recent destinations, let the host compute the results. Disable grouping to keep that order. Selection calls `onQueryChange('')` and asks the host to close the palette. The host can also clear the query on dismissal.

```tsx
<CommandPalette
  open={open}
  onOpenChange={setOpen}
  query={query}
  onQueryChange={setQuery}
  items={rankViews(project, query, recent)}
  filterMode="manual"
  grouped={false}
  onSelect={item => navigate(item.id)}
/>
```

When embedding multiple roots, give only the current workspace the global shortcut or handle it at the shell. For server-rendered roots supply a distinct React `identifierPrefix` per root and reuse it during hydration.
