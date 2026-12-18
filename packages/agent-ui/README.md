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
