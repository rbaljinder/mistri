/**
 * Multi-agent DAG orchestration and hunk-level patch review primitives for `@mistriwork/agent-ui`:
 * - `<AgentDagView>`: visualizes parallel sub-agent execution layers, dependency edges,
 *   per-agent token & cost attribution, and individual steer / pause / resume / cancel controls.
 * - `<PatchReviewBar>`: multi-file hunk-level accept/reject review bar paired with `ApprovalQueue`.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge, type BadgeTone as Tone } from '@mistriwork/ui/HeroBlocks.js';
import { StatusDot } from '@mistriwork/ui/primitives/display.js';
import { EmptyState } from '@mistriwork/ui/primitives/feedbackStatic.js';
import { Meter } from '@mistriwork/ui/primitives/meter.js';
import { SegmentedControl } from '@mistriwork/ui/primitives/segmentedControl.js';
import type { DiffFile } from './diffParser.js';
import type { AgentSessionStatus } from './orchestrator.js';
import type { ApprovalQueueItem } from './streamBridge.js';
import { computeAgentDagLayers, extractPatchHunks, type AgentDagNode, type PatchHunkDecision, type PatchReviewHunk } from './dagCore.js';

export { computeAgentDagLayers, extractPatchHunks, type AgentDagNode, type PatchHunkDecision, type PatchReviewHunk };

export {
  createInitialAgentDagState,
  parseAgentDagSseFrames,
  reduceAgentDagStreamState,
  useAgentDagStream,
  type AgentDagStreamEvent,
  type AgentDagStreamEventType,
  type AgentDagStreamNodeSnapshot,
  type AgentDagStreamState,
  type UseAgentDagStreamOptions,
  type UseAgentDagStreamResult,
} from './agentDagStream.js';

/* ============================================================================
 * 1. <AgentDagView>
 * ========================================================================== */

export interface AgentDagViewLabels {
  readonly title?: string;
  readonly emptyTitle?: string;
  readonly all?: string;
  readonly running?: string;
  readonly waiting?: string;
  readonly failed?: string;
  readonly steer?: string;
  readonly pause?: string;
  readonly resume?: string;
  readonly cancel?: string;
  readonly inspect?: string;
  readonly layerPrefix?: string;
}

export interface AgentDagViewProps {
  readonly nodes: readonly AgentDagNode[];
  readonly selectedId?: string;
  readonly onSelect?: (id: string) => void;
  readonly onSteer?: (id: string) => void;
  readonly onPause?: (id: string) => void;
  readonly onResume?: (id: string) => void;
  readonly onCancel?: (id: string) => void;
  readonly renderNodeFooter?: (node: AgentDagNode) => ReactNode;
  readonly labels?: AgentDagViewLabels;
  readonly className?: string;
}

type DagStatusFilter = 'all' | 'running' | 'waiting' | 'failed';

function dagStatusTone(status: AgentSessionStatus): Tone {
  if (status === 'completed') return 'good';
  if (status === 'failed') return 'critical';
  if (status === 'waiting_approval' || status === 'paused') return 'warning';
  if (status === 'running') return 'info';
  return 'neutral';
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatUsd(usd: number): string {
  if (usd < 0.01 && usd > 0) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function AgentDagView({
  nodes,
  selectedId,
  onSelect,
  onSteer,
  onPause,
  onResume,
  onCancel,
  renderNodeFooter,
  labels,
  className,
}: AgentDagViewProps) {
  const [filter, setFilter] = useState<DagStatusFilter>('all');

  const totals = useMemo(() => {
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;
    for (const node of nodes) {
      tokensIn += node.tokensIn ?? 0;
      tokensOut += node.tokensOut ?? 0;
      costUsd += node.costUsd ?? 0;
      if (node.status === 'running') running += 1;
      else if (node.status === 'completed') completed += 1;
      else if (node.status === 'failed') failed += 1;
    }
    return { tokensIn, tokensOut, totalTokens: tokensIn + tokensOut, costUsd, running, completed, failed };
  }, [nodes]);

  const visibleNodes = useMemo(() => {
    if (filter === 'all') return nodes;
    if (filter === 'running') return nodes.filter((n) => n.status === 'running');
    if (filter === 'waiting') return nodes.filter((n) => n.status === 'waiting_approval' || n.status === 'paused');
    return nodes.filter((n) => n.status === 'failed');
  }, [nodes, filter]);

  const layers = useMemo(() => computeAgentDagLayers(visibleNodes), [visibleNodes]);
  const nodeTitles = useMemo(() => new Map(nodes.map((n) => [n.id, n.title])), [nodes]);

  return (
    <section
      part="agent-dag"
      aria-label={labels?.title ?? 'Agent orchestration DAG'}
      className={className ? `aui-dag ${className}` : 'aui-dag'}
    >
      <header className="aui-dag-head">
        <div className="aui-dag-summary">
          <strong>{labels?.title ?? 'Sub-agent DAG'}</strong>
          <Badge tone="neutral">{`${nodes.length} agents`}</Badge>
          {totals.running > 0 ? <Badge tone="info">{`${totals.running} active`}</Badge> : null}
          {totals.failed > 0 ? <Badge tone="critical">{`${totals.failed} failed`}</Badge> : null}
          {totals.totalTokens > 0 ? <Badge tone="neutral">{`${formatTokens(totals.totalTokens)} tok`}</Badge> : null}
          {totals.costUsd > 0 ? <Badge tone="neutral">{formatUsd(totals.costUsd)}</Badge> : null}
        </div>
        <SegmentedControl<DagStatusFilter>
          size="sm"
          ariaLabel="Filter agents"
          value={filter}
          onValueChange={(next) => setFilter(next)}
          options={[
            { value: 'all', label: labels?.all ?? 'All' },
            { value: 'running', label: labels?.running ?? 'Running' },
            { value: 'waiting', label: labels?.waiting ?? 'Waiting' },
            { value: 'failed', label: labels?.failed ?? 'Failed' },
          ]}
        />
      </header>
      {nodes.length > 0 ? (
        <Meter
          ariaLabel="Agent completion"
          min={0}
          value={totals.completed}
          max={nodes.length}
          tone={totals.failed > 0 ? 'critical' : totals.completed === nodes.length ? 'good' : 'info'}
          size="sm"
          fluid
        />
      ) : null}
      {layers.length === 0 ? (
        <EmptyState title={labels?.emptyTitle ?? 'No sub-agents match this filter'} />
      ) : (
        <div className="aui-dag-layers" role="list">
          {layers.map((layer, layerIndex) => (
            <div key={layerIndex} className="aui-dag-layer" role="listitem" data-layer={layerIndex}>
              <div className="aui-dag-layer-label">{`${labels?.layerPrefix ?? 'Stage'} ${layerIndex + 1}`}</div>
              <div className="aui-dag-layer-nodes">
                {layer.map((node) => {
                  const deps = [...(node.parentId ? [node.parentId] : []), ...(node.dependsOn ?? []).filter((d) => d !== node.parentId)];
                  const nodeTokens = (node.tokensIn ?? 0) + (node.tokensOut ?? 0);
                  const isSelected = selectedId === node.id;
                  return (
                    <article
                      key={node.id}
                      part="agent-dag-node"
                      data-status={node.status}
                      data-selected={isSelected ? 'true' : undefined}
                      className="aui-dag-node"
                    >
                      <div className="aui-dag-node-top">
                        <StatusDot tone={dagStatusTone(node.status)} />
                        <span className="aui-dag-node-title">{node.title}</span>
                        {node.role ? <Badge tone="neutral">{node.role}</Badge> : null}
                        {node.model ? <Badge tone="neutral">{node.model}</Badge> : null}
                        {node.pendingApprovals ? <Badge tone="warning">{`${node.pendingApprovals} pending`}</Badge> : null}
                      </div>
                      {deps.length > 0 ? (
                        <div className="aui-dag-node-deps">
                          {deps.map((depId) => (
                            <Badge key={depId} tone="neutral">
                              {`← ${nodeTitles.get(depId) ?? depId}`}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                      {node.summary ? <p className="aui-dag-node-summary">{node.summary}</p> : null}
                      <div className="aui-dag-node-metrics">
                        {nodeTokens > 0 ? <span>{`${formatTokens(nodeTokens)} tok`}</span> : null}
                        {node.costUsd !== undefined ? <span>{formatUsd(node.costUsd)}</span> : null}
                        {node.durationMs !== undefined ? <span>{formatDuration(node.durationMs)}</span> : null}
                      </div>
                      <div className="aui-dag-node-actions">
                        {onSelect ? (
                          <Button type="button" size="sm" variant={isSelected ? 'primary' : 'ghost'} onClick={() => onSelect(node.id)}>
                            {labels?.inspect ?? 'Inspect'}
                          </Button>
                        ) : null}
                        {onSteer && node.status === 'running' ? (
                          <Button type="button" size="sm" variant="secondary" onClick={() => onSteer(node.id)}>
                            {labels?.steer ?? 'Steer'}
                          </Button>
                        ) : null}
                        {onPause && node.status === 'running' ? (
                          <Button type="button" size="sm" variant="secondary" onClick={() => onPause(node.id)}>
                            {labels?.pause ?? 'Pause'}
                          </Button>
                        ) : null}
                        {onResume && (node.status === 'paused' || node.status === 'waiting_approval') ? (
                          <Button type="button" size="sm" variant="secondary" onClick={() => onResume(node.id)}>
                            {labels?.resume ?? 'Resume'}
                          </Button>
                        ) : null}
                        {onCancel && (node.status === 'running' || node.status === 'paused' || node.status === 'waiting_approval') ? (
                          <Button type="button" size="sm" variant="danger" onClick={() => onCancel(node.id)}>
                            {labels?.cancel ?? 'Cancel'}
                          </Button>
                        ) : null}
                      </div>
                      {renderNodeFooter ? renderNodeFooter(node) : null}
                    </article>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* ============================================================================
 * 2. <PatchReviewBar>
 * ========================================================================== */

export interface PatchReviewBarLabels {
  readonly title?: string;
  readonly acceptHunk?: string;
  readonly rejectHunk?: string;
  readonly resetHunk?: string;
  readonly acceptAll?: string;
  readonly rejectAll?: string;
  readonly applyReviewed?: string;
  readonly approveGate?: string;
  readonly denyGate?: string;
}

export interface PatchReviewBarProps {
  /** Parsed diff files (`parseUnifiedDiff` or `diffTextsToFile`). */
  readonly files: readonly DiffFile[];
  /** Controlled per-hunk decision map keyed by `${filePath}#${hunkIndex}` (or `hunk.id`). */
  readonly decisions: Readonly<Record<string, PatchHunkDecision>>;
  readonly onDecisionChange: (hunkId: string, decision: PatchHunkDecision) => void;
  readonly onBulkDecision?: (decision: 'accepted' | 'rejected') => void;
  readonly onApply?: (summary: { readonly accepted: readonly string[]; readonly rejected: readonly string[] }) => void;
  /** Optional paired `ApprovalQueue` checkpoint item resolved alongside the patch review. */
  readonly approvalItem?: ApprovalQueueItem;
  readonly onApproveItem?: (approvalId: string) => void;
  readonly onDenyItem?: (approvalId: string) => void;
  /** Layout density: `'compact'` collapses single-hunk bars into a single-row bulk action bar for narrow panes. */
  readonly density?: 'default' | 'compact';
  readonly labels?: PatchReviewBarLabels;
  readonly className?: string;
}

export function PatchReviewBar({
  files,
  decisions,
  onDecisionChange,
  onBulkDecision,
  onApply,
  approvalItem,
  onApproveItem,
  onDenyItem,
  density = 'default',
  labels,
  className,
}: PatchReviewBarProps) {
  const hunks = useMemo(() => extractPatchHunks(files), [files]);

  const counts = useMemo(() => {
    let accepted = 0;
    let rejected = 0;
    for (const h of hunks) {
      const state = decisions[h.id] ?? 'pending';
      if (state === 'accepted') accepted += 1;
      else if (state === 'rejected') rejected += 1;
    }
    return {
      total: hunks.length,
      accepted,
      rejected,
      decided: accepted + rejected,
      pending: hunks.length - accepted - rejected,
    };
  }, [hunks, decisions]);

  const handleBulk = (decision: 'accepted' | 'rejected') => {
    if (onBulkDecision) {
      onBulkDecision(decision);
      return;
    }
    for (const h of hunks) onDecisionChange(h.id, decision);
  };

  const compactSingleRow = density === 'compact' && hunks.length <= 1;

  return (
    <section
      part="patch-review-bar"
      data-density={density}
      aria-label={labels?.title ?? 'Patch review'}
      className={className ? `aui-patch-review ${className}` : 'aui-patch-review'}
    >
      <header className="aui-patch-review-head">
        <div className="aui-patch-review-meta">
          <strong>{labels?.title ?? 'Patch review'}</strong>
          <Badge tone="neutral">{`${files.length} files`}</Badge>
          <Badge tone="good">{`${counts.accepted} accepted`}</Badge>
          {counts.rejected > 0 ? <Badge tone="critical">{`${counts.rejected} rejected`}</Badge> : null}
          {counts.pending > 0 ? <Badge tone="warning">{`${counts.pending} pending`}</Badge> : null}
        </div>
        <div className="aui-patch-review-actions">
          <Button type="button" size="sm" variant="secondary" disabled={hunks.length === 0} onClick={() => handleBulk('accepted')}>
            {labels?.acceptAll ?? 'Accept all'}
          </Button>
          <Button type="button" size="sm" variant="secondary" disabled={hunks.length === 0} onClick={() => handleBulk('rejected')}>
            {labels?.rejectAll ?? 'Reject all'}
          </Button>
          {onApply ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={counts.decided === 0}
              onClick={() => {
                const accepted = hunks.filter((h) => decisions[h.id] === 'accepted').map((h) => h.id);
                const rejected = hunks.filter((h) => decisions[h.id] === 'rejected').map((h) => h.id);
                onApply({ accepted, rejected });
              }}
            >
              {labels?.applyReviewed ?? 'Apply reviewed'}
            </Button>
          ) : null}
        </div>
      </header>
      {!compactSingleRow && hunks.length > 0 ? (
        <Meter
          ariaLabel="Hunks reviewed"
          min={0}
          value={counts.decided}
          max={counts.total}
          tone={counts.pending === 0 ? 'good' : 'info'}
          size="sm"
          fluid
        />
      ) : null}
      {approvalItem ? (
        <div className="aui-patch-review-approval" role="region" aria-label="Paired approval checkpoint">
          <Badge tone="warning">{approvalItem.tool}</Badge>
          {approvalItem.summary ? <span>{approvalItem.summary}</span> : null}
          <div className="aui-patch-review-actions">
            {onApproveItem ? (
              <Button type="button" size="sm" variant="primary" onClick={() => onApproveItem(approvalItem.id)}>
                {labels?.approveGate ?? 'Approve checkpoint'}
              </Button>
            ) : null}
            {onDenyItem ? (
              <Button type="button" size="sm" variant="danger" onClick={() => onDenyItem(approvalItem.id)}>
                {labels?.denyGate ?? 'Deny'}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {!compactSingleRow ? (
        <div className="aui-patch-review-hunks" role="list">
          {hunks.map((hunk) => {
            const state = decisions[hunk.id] ?? 'pending';
            return (
              <div key={hunk.id} role="listitem" className="aui-patch-review-hunk" data-decision={state}>
                <div className="aui-patch-review-hunk-info">
                  <code>{hunk.filePath}</code>
                  <span className="aui-palette-item-desc">{hunk.header}</span>
                  <Badge tone="good">{`+${hunk.additions}`}</Badge>
                  <Badge tone="critical">{`-${hunk.deletions}`}</Badge>
                </div>
                <div className="aui-patch-review-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant={state === 'accepted' ? 'primary' : 'secondary'}
                    onClick={() => onDecisionChange(hunk.id, state === 'accepted' ? 'pending' : 'accepted')}
                  >
                    {labels?.acceptHunk ?? 'Accept'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={state === 'rejected' ? 'danger' : 'secondary'}
                    onClick={() => onDecisionChange(hunk.id, state === 'rejected' ? 'pending' : 'rejected')}
                  >
                    {labels?.rejectHunk ?? 'Reject'}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
