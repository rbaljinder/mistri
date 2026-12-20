/**
 * Tests for `@mistriwork/agent-ui` v1.20.0 epics:
 * - Epic 4.1: Inline `@mention` (`ContextPicker` items) & `/` (`CommandPalette` items) in `<AgentComposer>`
 * - Epic 4.2: `<AgentDagView>` topological layers, token/cost attribution, steer/pause/resume/cancel & `<PatchReviewBar>` hunk decisions + ApprovalQueue pairing
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentComposer, type ComposerAttachment } from './composer.js';
import {
  AgentDagView,
  PatchReviewBar,
  computeAgentDagLayers,
  extractPatchHunks,
  type AgentDagNode,
  type PatchHunkDecision,
} from './agentDag.js';
import { diffTextsToFile } from './diffParser.js';
import type { ContextItem } from './contextPicker.js';
import type { CommandPaletteItem } from './shell.js';

afterEach(cleanup);

describe('Epic 4.1: AgentComposer inline @mention and / CommandPalette triggers', () => {
  const contextItems: ContextItem[] = [
    { id: 'f1', label: 'auth.ts', sourceLabel: 'packages/mistri/src/server/auth', tokens: 420, excerpt: 'export function verifySession()' },
    { id: 'f2', label: 'schema.sql', sourceLabel: 'db', tokens: 180, excerpt: 'CREATE TABLE orders ...' },
    { id: 'f3', label: 'disabled.ts', sourceLabel: 'ignored', disabled: true },
  ];

  const paletteItems: CommandPaletteItem[] = [
    { id: 'run-tests', label: 'Run Tests', group: 'Workspace', shortcut: '⌘T', keywords: ['vitest', 'check'] },
    { id: 'open-diff', label: 'Open Diff', group: 'Git', shortcut: '⌘D' },
  ];

  it('opens @mention listbox when typing @query, filters contextItems, and attaches context chip via keyboard Enter', () => {
    const onValueChange = vi.fn();
    const onAddAttachment = vi.fn<(att: ComposerAttachment) => void>();
    const onSelectContextItem = vi.fn();

    render(
      <AgentComposer
        value="Please inspect @au"
        onValueChange={onValueChange}
        onAddAttachment={onAddAttachment}
        onSelectContextItem={onSelectContextItem}
        contextItems={contextItems}
        onSubmit={() => {}}
      />,
    );

    const listbox = screen.getByRole('listbox', { name: 'Context mentions' });
    expect(listbox).toBeTruthy();
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]!.textContent).toContain('@auth.ts');
    expect(options[0]!.textContent).toContain('420 tok');

    const textarea = screen.getByRole('textbox');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(onSelectContextItem).toHaveBeenCalledWith(contextItems[0]);
    expect(onAddAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'f1', label: 'auth.ts', path: 'packages/mistri/src/server/auth' }),
    );
    expect(onValueChange).toHaveBeenCalledWith('Please inspect ');
  });

  it('merges CommandPalette items into / slash trigger menu and dismisses on Escape', () => {
    const onValueChange = vi.fn();
    const onSelectPalette = vi.fn();

    render(
      <AgentComposer
        value="/vitest"
        onValueChange={onValueChange}
        slashCommands={[{ name: 'clear', description: 'Clear history' }]}
        commandPaletteItems={paletteItems}
        onSelectCommandPaletteItem={onSelectPalette}
        onSubmit={() => {}}
      />,
    );

    const listbox = screen.getByRole('listbox', { name: 'Slash commands' });
    expect(listbox).toBeTruthy();
    const option = screen.getByRole('option');
    expect(option.textContent).toContain('Run Tests');
    expect(option.textContent).toContain('⌘T');

    fireEvent.click(option);
    expect(onSelectPalette).toHaveBeenCalledWith(paletteItems[0]);
    expect(onValueChange).toHaveBeenCalledWith('');
  });

  it('dismisses @mention popup on Escape', () => {
    render(<AgentComposer value="Check @" onValueChange={() => {}} contextItems={contextItems} onSubmit={() => {}} />);
    expect(screen.getByRole('listbox', { name: 'Context mentions' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: 'Context mentions' })).toBeNull();
  });
});

describe('Epic 4.2: AgentDagView & PatchReviewBar', () => {
  const dagNodes: AgentDagNode[] = [
    {
      id: 'plan',
      title: 'Planner',
      role: 'architect',
      model: 'claude-sonnet',
      status: 'completed',
      tokensIn: 1200,
      tokensOut: 400,
      costUsd: 0.012,
      durationMs: 1400,
    },
    {
      id: 'api',
      title: 'API Worker',
      parentId: 'plan',
      status: 'running',
      tokensIn: 3000,
      tokensOut: 900,
      costUsd: 0.025,
      durationMs: 2800,
    },
    {
      id: 'ui',
      title: 'UI Worker',
      parentId: 'plan',
      status: 'paused',
      tokensIn: 2000,
      tokensOut: 500,
      costUsd: 0.018,
      pendingApprovals: 1,
    },
    { id: 'verify', title: 'Verifier', dependsOn: ['api', 'ui'], status: 'idle' },
  ];

  it('computes topological DAG layers accurately (fan-out + fan-in join)', () => {
    const layers = computeAgentDagLayers(dagNodes);
    expect(layers).toHaveLength(3);
    expect(layers[0]!.map((n) => n.id)).toEqual(['plan']);
    expect(layers[1]!.map((n) => n.id)).toEqual(['api', 'ui']);
    expect(layers[2]!.map((n) => n.id)).toEqual(['verify']);
  });

  it('renders AgentDagView with token/cost rollups and invokes steer/pause/resume/cancel callbacks', () => {
    const onSteer = vi.fn();
    const onPause = vi.fn();
    const onResume = vi.fn();
    const onCancel = vi.fn();
    const onSelect = vi.fn();

    render(
      <AgentDagView
        nodes={dagNodes}
        selectedId="api"
        onSelect={onSelect}
        onSteer={onSteer}
        onPause={onPause}
        onResume={onResume}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText('4 agents')).toBeTruthy();
    expect(screen.getByText('1 active')).toBeTruthy();
    expect(screen.getByText('8.0k tok')).toBeTruthy();
    expect(screen.getByText('$0.06')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Steer' }));
    expect(onSteer).toHaveBeenCalledWith('api');

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(onPause).toHaveBeenCalledWith('api');

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onResume).toHaveBeenCalledWith('ui');

    const cancelButtons = screen.getAllByRole('button', { name: 'Cancel' });
    fireEvent.click(cancelButtons[0]!);
    expect(onCancel).toHaveBeenCalledWith('api');
  });

  it('extracts multi-file diff hunks and drives PatchReviewBar hunk decisions & paired ApprovalQueue checkpoint', () => {
    const fileA = diffTextsToFile({
      path: 'src/a.ts',
      oldText: 'const x = 1;\nconst y = 2;\n',
      newText: 'const x = 10;\nconst y = 2;\n',
    });
    const fileB = diffTextsToFile({
      path: 'src/b.ts',
      oldText: 'export const ok = false;\n',
      newText: 'export const ok = true;\n',
    });
    const hunks = extractPatchHunks([fileA, fileB]);
    expect(hunks).toHaveLength(2);

    const decisions: Record<string, PatchHunkDecision> = {
      [hunks[0]!.id]: 'accepted',
      [hunks[1]!.id]: 'rejected',
    };
    const onDecisionChange = vi.fn();
    const onApply = vi.fn();
    const onApproveItem = vi.fn();

    render(
      <PatchReviewBar
        files={[fileA, fileB]}
        decisions={decisions}
        onDecisionChange={onDecisionChange}
        onApply={onApply}
        approvalItem={{ id: 'apr_1', tool: 'apply_patch', summary: 'Modifies src/a.ts and src/b.ts' }}
        onApproveItem={onApproveItem}
      />,
    );

    expect(screen.getByText('2 files')).toBeTruthy();
    expect(screen.getByText('1 accepted')).toBeTruthy();
    expect(screen.getByText('1 rejected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply reviewed' }));
    expect(onApply).toHaveBeenCalledWith({ accepted: [hunks[0]!.id], rejected: [hunks[1]!.id] });

    fireEvent.click(screen.getByRole('button', { name: 'Approve checkpoint' }));
    expect(onApproveItem).toHaveBeenCalledWith('apr_1');
  });

  it('streams live dag.* SSE frames into AgentDagView state with checkpoints, patches, and budget hard-stop', async () => {
    const { parseAgentDagSseFrames, createInitialAgentDagState, reduceAgentDagStreamState } = await import('./agentDag.js');
    const ssePayload = [
      `event: dag.node_update\ndata: ${JSON.stringify({
        type: 'dag.node_update',
        runId: 'run-42',
        nodeId: 'r1',
        timestamp: '2026-12-20T10:00:00.000Z',
        nodes: [{ id: 'r1', title: 'Inspect schema', status: 'completed', tokensIn: 120, tokensOut: 40, costUsd: 0.002 }],
        totalTokens: 160,
        totalCostUsd: 0.002,
      })}\n\n`,
      `event: dag.checkpoint\ndata: ${JSON.stringify({
        type: 'dag.checkpoint',
        runId: 'run-42',
        nodeId: 'w1',
        timestamp: '2026-12-20T10:00:02.000Z',
        nodes: [
          { id: 'r1', title: 'Inspect schema', status: 'completed', tokensIn: 120, tokensOut: 40, costUsd: 0.002 },
          {
            id: 'w1',
            title: 'Write migration',
            dependsOn: ['r1'],
            status: 'completed',
            tokensIn: 200,
            tokensOut: 100,
            costUsd: 0.006,
            patch: '--- a/schema.sql\n+++ b/schema.sql\n@@ -1 +1 @@\n+CREATE INDEX idx_deals ON deals(id);',
          },
        ],
        totalTokens: 460,
        totalCostUsd: 0.008,
      })}\n\n`,
      `event: dag.complete\ndata: ${JSON.stringify({
        type: 'dag.complete',
        runId: 'run-42',
        timestamp: '2026-12-20T10:00:03.000Z',
        nodes: [
          { id: 'r1', title: 'Inspect schema', status: 'completed', tokensIn: 120, tokensOut: 40, costUsd: 0.002 },
          { id: 'w1', title: 'Write migration', dependsOn: ['r1'], status: 'completed', tokensIn: 200, tokensOut: 100, costUsd: 0.006 },
        ],
        totalTokens: 460,
        totalCostUsd: 0.008,
      })}\n\n`,
    ].join('');

    const frames = parseAgentDagSseFrames(ssePayload);
    expect(frames.length).toBe(3);

    const finalState = frames.reduce(reduceAgentDagStreamState, createInitialAgentDagState());
    expect(finalState.runId).toBe('run-42');
    expect(finalState.completed).toBe(true);
    expect(finalState.checkpoints).toEqual(['w1']);
    expect(finalState.patches.w1).toContain('CREATE INDEX idx_deals');
    expect(finalState.totalTokens).toBe(460);

    render(<AgentDagView nodes={finalState.nodes} />);
    expect(screen.getByText('Inspect schema')).toBeTruthy();
    expect(screen.getByText('Write migration')).toBeTruthy();
  });
});
