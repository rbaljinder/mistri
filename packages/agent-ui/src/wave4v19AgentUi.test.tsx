import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentThread, ApprovalQueue, BudgetMeter, DiffView, WorkbenchLayout, type DiffHunkRef } from './index.js';

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

const SAMPLE_DIFF = [
  'diff --git a/src/billing.ts b/src/billing.ts',
  '--- a/src/billing.ts',
  '+++ b/src/billing.ts',
  '@@ -1,3 +1,4 @@',
  ' export function tax(amount: number) {',
  '-  return amount * 0.1;',
  '+  return Math.round(amount * 0.1 * 100) / 100;',
  ' }',
  '@@ -10,2 +11,3 @@',
  ' export function currency() {',
  '+  return "USD";',
  ' }',
].join('\n');

describe('Wave 4.4 @mistriwork/agent-ui diff hunk review, permission batching & budget meter', () => {
  it('DiffView renders inline hunk status badges and calls onAcceptHunk / onRejectHunk with hunk metadata', () => {
    const accepted: DiffHunkRef[] = [];
    const rejected: DiffHunkRef[] = [];

    render(
      <DiffView
        diff={SAMPLE_DIFF}
        hunkStatuses={{ 'src/billing.ts#0': 'accepted', 'src/billing.ts#1': 'rejected' }}
        onAcceptHunk={(h) => accepted.push(h)}
        onRejectHunk={(h) => rejected.push(h)}
        labels={{
          acceptHunk: 'Accept hunk',
          rejectHunk: 'Reject hunk',
          hunkAccepted: 'Kept',
          hunkRejected: 'Discarded',
        }}
      />,
    );

    expect(screen.getByText('Kept')).toBeInTheDocument();
    expect(screen.getByText('Discarded')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Accept hunk hunk 1 of src/billing.ts' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reject hunk hunk 2 of src/billing.ts' }));

    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.hunkId).toBe('src/billing.ts#0');
    expect(accepted[0]?.hunkIndex).toBe(0);
    expect(accepted[0]?.file).toBe('src/billing.ts');

    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.hunkId).toBe('src/billing.ts#1');
    expect(rejected[0]?.hunkIndex).toBe(1);
  });

  it('AgentThread renders permission batching bar when multiple approvals exist, supports inline diff hunk review, and hides batching for 1 approval', () => {
    const onApproveAll = vi.fn();
    const onDenyAll = vi.fn();
    const onAcceptHunk = vi.fn();

    const { rerender } = render(
      <AgentThread
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            content: 'Proposed edits ready.',
            diffs: [{ path: 'src/app.ts', status: 'M', patch: '@@ -1,1 +1,1 @@\n-old\n+new' }],
            approvals: [
              { id: 'call-1', tool: 'write_file', risk: 'medium', summary: 'Write src/app.ts' },
              { id: 'call-2', tool: 'run_sql', risk: 'high', summary: 'Apply migration' },
            ],
          },
        ]}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
        onApproveAll={onApproveAll}
        onDenyAll={onDenyAll}
        onAcceptHunk={onAcceptHunk}
      />,
    );

    expect(screen.getByText('2 pending permission requests')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve all (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny all (2)' }));
    expect(onApproveAll).toHaveBeenCalledWith(['call-1', 'call-2']);
    expect(onDenyAll).toHaveBeenCalledWith(['call-1', 'call-2']);

    // Inline diff artifact inside message exposes hunk review controls
    fireEvent.click(screen.getByRole('button', { name: 'Accept hunk 1 of src/app.ts' }));
    expect(onAcceptHunk).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/app.ts', hunkId: 'src/app.ts#0', hunkIndex: 0 }));

    // Single pending approval must NOT render the batch bar
    rerender(
      <AgentThread
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            content: 'One pending approval.',
            approvals: [{ id: 'call-1', tool: 'write_file', risk: 'low', summary: 'Write README' }],
          },
        ]}
        onApproveAll={onApproveAll}
        onDenyAll={onDenyAll}
      />,
    );
    expect(screen.queryByRole('button', { name: /Approve all/ })).toBeNull();
  });

  it('ApprovalQueue renders batch Approve all / Deny all controls when multiple approvals exist', () => {
    const onApproveAll = vi.fn();
    const onDenyAll = vi.fn();

    render(
      <ApprovalQueue
        approvals={[
          { id: 'a1', tool: 'edit', risk: 'low', summary: 'Edit file A' },
          { id: 'a2', tool: 'exec', risk: 'high', summary: 'Run deploy' },
        ]}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
        onApproveAll={onApproveAll}
        onDenyAll={onDenyAll}
        labels={{
          approveAll: (n) => `Allow all (${n})`,
          denyAll: (n) => `Reject all (${n})`,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Allow all (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reject all (2)' }));
    expect(onApproveAll).toHaveBeenCalledWith(['a1', 'a2']);
    expect(onDenyAll).toHaveBeenCalledWith(['a1', 'a2']);
  });

  it('BudgetMeter renders accessible role="meter" with aria-valuenow, cached tokens, exceeded badge, and integrates into WorkbenchLayout & AgentThread headers', () => {
    render(
      <div>
        <BudgetMeter
          usage={{ inputTokens: 8_000, outputTokens: 2_000, cachedInputTokens: 4_000, costUsd: 0.42 }}
          budget={{ maxTokens: 10_000, maxCostUsd: 0.4 }}
          labels={{
            ariaLabel: 'Session budget',
            tokensLabel: 'tok',
            cachedLabel: 'from cache',
            costLabel: 'Cost',
            budgetExceeded: 'Over budget',
          }}
        />
        <WorkbenchLayout
          usage={{ inputTokens: 3_000, outputTokens: 1_000, costUsd: 0.1 }}
          budget={{ maxTokens: 10_000, maxCostUsd: 1 }}
          budgetLabels={{ ariaLabel: 'Workbench budget' }}
          main={<div>Editor</div>}
        />
        <AgentThread
          usage={{ inputTokens: 1_500, outputTokens: 500, costUsd: 0.05 }}
          budget={{ maxTokens: 4_000, maxCostUsd: 0.5 }}
          budgetLabels={{ ariaLabel: 'Thread budget' }}
          messages={[{ id: 'm1', role: 'assistant', content: 'Ready.' }]}
        />
      </div>,
    );

    const standalone = screen.getByRole('meter', { name: 'Session budget' });
    expect(standalone).toHaveAttribute('aria-valuenow', '100');
    expect(standalone).toHaveAttribute('aria-valuemin', '0');
    expect(standalone).toHaveAttribute('aria-valuemax', '100');
    expect(screen.getByText('4,000 from cache')).toBeInTheDocument();
    expect(screen.getByText('Over budget')).toBeInTheDocument();

    const wbMeter = screen.getByRole('meter', { name: 'Workbench budget' });
    expect(wbMeter).toHaveAttribute('aria-valuenow', '40');

    const threadMeter = screen.getByRole('meter', { name: 'Thread budget' });
    expect(threadMeter).toHaveAttribute('aria-valuenow', '50');
  });
});
