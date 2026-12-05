/**
 * Multi-agent & orchestrator primitives for `@mistriwork/agent-ui`:
 * - `<SessionTree>`: hierarchical tree of agent runs, sub-agents, and worktrees
 * - `<RaceCompare>`: side-by-side comparison of parallel agent / model runs
 * - `<ApprovalQueue>`: cross-agent permission & checkpoint approval inbox
 * - `<PlanView>`: structured agent execution plan with progress meter
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Badge, Button, EmptyState, Meter, SegmentedControl, StatusDot, type Tone } from '@mistriwork/mistri/ui';
import type { ApprovalQueueItem } from './streamBridge.js';
import './workbench.css';

/* ============================================================================
 * 1. <SessionTree>
 * ========================================================================== */

export type AgentSessionStatus = 'idle' | 'running' | 'paused' | 'waiting_approval' | 'completed' | 'failed';

export interface AgentSessionNode {
  readonly id: string;
  readonly title: string;
  readonly status: AgentSessionStatus;
  readonly model?: string;
  readonly branch?: string;
  readonly durationLabel?: string;
  readonly tokensLabel?: string;
  readonly pendingApprovals?: number;
  readonly children?: readonly AgentSessionNode[];
}

export interface SessionTreeProps {
  readonly sessions: readonly AgentSessionNode[];
  readonly selectedId?: string;
  readonly onSelect: (id: string) => void;
  readonly onCancel?: (id: string) => void;
  readonly onFork?: (id: string) => void;
  readonly filterable?: boolean;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function sessionTone(status: AgentSessionStatus): Tone {
  if (status === 'completed') return 'good';
  if (status === 'failed') return 'critical';
  if (status === 'waiting_approval' || status === 'paused') return 'warning';
  if (status === 'running') return 'info';
  return 'neutral';
}

function sessionLabel(status: AgentSessionStatus): string {
  if (status === 'waiting_approval') return 'Needs approval';
  if (status === 'running') return 'Running';
  if (status === 'paused') return 'Paused';
  if (status === 'completed') return 'Done';
  if (status === 'failed') return 'Failed';
  return 'Idle';
}

type SessionFilter = 'all' | 'active' | 'waiting' | 'failed';

function matchesFilter(node: AgentSessionNode, filter: SessionFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'active') return node.status === 'running' || node.status === 'waiting_approval' || node.status === 'paused';
  if (filter === 'waiting') return node.status === 'waiting_approval' || (node.pendingApprovals ?? 0) > 0;
  return node.status === 'failed';
}

function filterTree(nodes: readonly AgentSessionNode[], filter: SessionFilter): AgentSessionNode[] {
  if (filter === 'all') return [...nodes];
  const out: AgentSessionNode[] = [];
  for (const node of nodes) {
    const kids = node.children ? filterTree(node.children, filter) : [];
    if (matchesFilter(node, filter) || kids.length > 0) {
      out.push({ ...node, ...(kids.length > 0 ? { children: kids } : {}) });
    }
  }
  return out;
}

export function SessionTree({ sessions, selectedId, onSelect, onCancel, onFork, filterable = false, empty, className }: SessionTreeProps) {
  const [filter, setFilter] = useState<SessionFilter>('all');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());

  const visible = useMemo(() => filterTree(sessions, filter), [sessions, filter]);

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderNode = (node: AgentSessionNode) => {
    const hasKids = Boolean(node.children && node.children.length > 0);
    const isCollapsed = collapsed.has(node.id);
    const selected = node.id === selectedId;
    return (
      <li key={node.id}>
        <div className="aui-session-row" data-selected={selected ? 'true' : undefined}>
          <div className="aui-session-row-head">
            {hasKids ? (
              <Button
                size="sm"
                variant="ghost"
                ariaLabel={isCollapsed ? `Expand ${node.title}` : `Collapse ${node.title}`}
                onClick={() => toggleCollapse(node.id)}
              >
                {isCollapsed ? '▸' : '▾'}
              </Button>
            ) : null}
            <StatusDot tone={sessionTone(node.status)} pulse={node.status === 'running'} />
            <button type="button" className="aui-session-title" onClick={() => onSelect(node.id)}>
              {node.title}
            </button>
            <Badge tone={sessionTone(node.status)}>{sessionLabel(node.status)}</Badge>
          </div>
          <div className="aui-session-meta">
            {node.model ? <span>{node.model}</span> : null}
            {node.branch ? <span>{node.branch}</span> : null}
            {node.durationLabel ? <span>{node.durationLabel}</span> : null}
            {node.tokensLabel ? <span>{node.tokensLabel}</span> : null}
            {node.pendingApprovals && node.pendingApprovals > 0 ? (
              <Badge tone="warning">{`${node.pendingApprovals} approval${node.pendingApprovals === 1 ? '' : 's'}`}</Badge>
            ) : null}
            {onFork ? (
              <Button size="sm" variant="ghost" onClick={() => onFork(node.id)}>
                Fork
              </Button>
            ) : null}
            {onCancel && (node.status === 'running' || node.status === 'paused') ? (
              <Button size="sm" variant="ghost" onClick={() => onCancel(node.id)}>
                Stop
              </Button>
            ) : null}
          </div>
        </div>
        {hasKids && !isCollapsed ? <ul className="aui-session-list aui-session-children">{node.children!.map(renderNode)}</ul> : null}
      </li>
    );
  };

  return (
    <div className={className ? `aui-session-tree ${className}` : 'aui-session-tree'}>
      {filterable ? (
        <div className="aui-session-filters">
          <SegmentedControl<SessionFilter>
            ariaLabel="Filter agent sessions"
            size="sm"
            value={filter}
            onValueChange={(next) => setFilter(next)}
            options={[
              { value: 'all', label: 'All' },
              { value: 'active', label: 'Active' },
              { value: 'waiting', label: 'Approvals' },
              { value: 'failed', label: 'Failed' },
            ]}
          />
        </div>
      ) : null}
      {visible.length === 0 ? (
        (empty ?? <EmptyState compact title="No agent sessions" />)
      ) : (
        <ul className="aui-session-list" role="tree" aria-label="Agent sessions">
          {visible.map(renderNode)}
        </ul>
      )}
    </div>
  );
}

/* ============================================================================
 * 2. <RaceCompare>
 * ========================================================================== */

export interface RaceCheck {
  readonly label: string;
  readonly passed: boolean;
}

export interface RaceCandidate {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly status: AgentSessionStatus;
  readonly summary?: string;
  readonly durationLabel?: string;
  readonly costLabel?: string;
  readonly filesChanged?: number;
  readonly additions?: number;
  readonly deletions?: number;
  readonly checks?: readonly RaceCheck[];
  readonly diff?: string;
}

export interface RaceCompareProps {
  readonly candidates: readonly RaceCandidate[];
  readonly winnerId?: string;
  readonly onPickWinner?: (id: string) => void;
  readonly onInspect?: (id: string) => void;
  readonly renderDiff?: (candidate: RaceCandidate) => ReactNode;
  readonly empty?: ReactNode;
  readonly className?: string;
}

export function RaceCompare({ candidates, winnerId, onPickWinner, onInspect, renderDiff, empty, className }: RaceCompareProps) {
  if (candidates.length === 0) {
    return empty ? <div className={className}>{empty}</div> : <EmptyState compact title="No race candidates" />;
  }

  return (
    <div className={className ? `aui-race-grid ${className}` : 'aui-race-grid'} role="region" aria-label="Agent race comparison">
      {candidates.map((candidate) => {
        const isWinner = winnerId === candidate.id;
        return (
          <article key={candidate.id} className="aui-race-card" data-winner={isWinner ? 'true' : undefined}>
            <header className="aui-race-head">
              <span className="aui-race-title">
                <StatusDot tone={sessionTone(candidate.status)} pulse={candidate.status === 'running'} />
                <span>{candidate.label}</span>
              </span>
              <Badge tone={isWinner ? 'good' : 'neutral'}>{isWinner ? 'Winner' : candidate.model}</Badge>
            </header>
            <div className="aui-race-metrics">
              {candidate.durationLabel ? <span>{candidate.durationLabel}</span> : null}
              {candidate.costLabel ? <span>{candidate.costLabel}</span> : null}
              {candidate.filesChanged !== undefined ? (
                <span>{`${candidate.filesChanged} file${candidate.filesChanged === 1 ? '' : 's'}`}</span>
              ) : null}
              {candidate.additions !== undefined ? <span className="kit-diff-stat-add">{`+${candidate.additions}`}</span> : null}
              {candidate.deletions !== undefined ? <span className="kit-diff-stat-del">{`-${candidate.deletions}`}</span> : null}
            </div>
            {candidate.checks && candidate.checks.length > 0 ? (
              <div className="aui-race-checks">
                {candidate.checks.map((check) => (
                  <Badge key={check.label} tone={check.passed ? 'good' : 'critical'}>
                    {`${check.passed ? '✓' : '✗'} ${check.label}`}
                  </Badge>
                ))}
              </div>
            ) : null}
            {candidate.summary ? <p className="aui-race-summary">{candidate.summary}</p> : null}
            {renderDiff && candidate.diff ? renderDiff(candidate) : null}
            <div className="aui-race-actions">
              {onPickWinner ? (
                <Button
                  size="sm"
                  variant={isWinner ? 'secondary' : 'primary'}
                  disabled={candidate.status === 'running' || candidate.status === 'failed'}
                  onClick={() => onPickWinner(candidate.id)}
                >
                  {isWinner ? 'Selected winner' : 'Pick winner'}
                </Button>
              ) : null}
              {onInspect ? (
                <Button size="sm" variant="secondary" onClick={() => onInspect(candidate.id)}>
                  Inspect diff
                </Button>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}

/* ============================================================================
 * 3. <ApprovalQueue>
 * ========================================================================== */

export interface ApprovalQueueProps {
  readonly approvals: readonly ApprovalQueueItem[];
  readonly onApprove: (id: string) => void;
  readonly onDeny: (id: string) => void;
  readonly onAlwaysAllow?: (approval: ApprovalQueueItem) => void;
  readonly onApproveAllLowRisk?: (ids: readonly string[]) => void;
  readonly title?: string;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function approvalRiskTone(risk: ApprovalQueueItem['risk']): Tone {
  if (risk === 'high') return 'critical';
  if (risk === 'low') return 'neutral';
  return 'warning';
}

export function ApprovalQueue({
  approvals,
  onApprove,
  onDeny,
  onAlwaysAllow,
  onApproveAllLowRisk,
  title = 'Pending approvals',
  empty,
  className,
}: ApprovalQueueProps) {
  const lowRiskIds = useMemo(() => approvals.filter((a) => a.risk === 'low').map((a) => a.id), [approvals]);

  if (approvals.length === 0) {
    return empty ? <div className={className}>{empty}</div> : <EmptyState compact title="No pending approvals" />;
  }

  return (
    <section className={className ? `aui-approval-queue ${className}` : 'aui-approval-queue'} aria-label={title}>
      <header className="aui-approval-queue-head">
        <span className="aui-approval-queue-title">
          <span>{title}</span>
          <Badge tone="warning">{String(approvals.length)}</Badge>
        </span>
        {onApproveAllLowRisk && lowRiskIds.length > 0 ? (
          <Button size="sm" variant="secondary" onClick={() => onApproveAllLowRisk(lowRiskIds)}>
            {`Approve all low-risk (${lowRiskIds.length})`}
          </Button>
        ) : null}
      </header>
      {approvals.map((approval) => (
        <article key={approval.id} className="kit-agent-approval">
          <div className="kit-agent-approval-head">
            <Badge tone={approvalRiskTone(approval.risk)}>{approval.risk ?? 'medium'}</Badge>
            <code>{approval.tool}</code>
            {approval.agentLabel ? <Badge tone="neutral">{approval.agentLabel}</Badge> : null}
            {approval.createdAt ? <span className="kit-agent-msg-meta">{approval.createdAt}</span> : null}
          </div>
          <p className="kit-agent-approval-summary">{approval.summary}</p>
          {approval.input ? (
            <pre className="kit-agent-code">
              <code>{JSON.stringify(approval.input, null, 2)}</code>
            </pre>
          ) : null}
          <div className="kit-agent-approval-actions">
            <Button size="sm" variant="primary" onClick={() => onApprove(approval.id)}>
              Approve
            </Button>
            <Button size="sm" variant="secondary" onClick={() => onDeny(approval.id)}>
              Deny
            </Button>
            {onAlwaysAllow ? (
              <Button size="sm" variant="ghost" onClick={() => onAlwaysAllow(approval)}>
                Always allow
              </Button>
            ) : null}
          </div>
        </article>
      ))}
    </section>
  );
}

/* ============================================================================
 * 4. <PlanView>
 * ========================================================================== */

export type PlanStepStatus = 'pending' | 'in_progress' | 'completed' | 'blocked' | 'skipped';

export interface PlanStep {
  readonly id: string;
  readonly title: string;
  readonly status: PlanStepStatus;
  readonly detail?: string;
}

export interface PlanViewProps {
  readonly steps: readonly PlanStep[];
  readonly title?: string;
  readonly summary?: string;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function stepTone(status: PlanStepStatus): Tone {
  if (status === 'completed') return 'good';
  if (status === 'in_progress') return 'info';
  if (status === 'blocked') return 'critical';
  return 'neutral';
}

function stepLabel(status: PlanStepStatus): string {
  if (status === 'in_progress') return 'In progress';
  if (status === 'completed') return 'Done';
  if (status === 'blocked') return 'Blocked';
  if (status === 'skipped') return 'Skipped';
  return 'Pending';
}

export function PlanView({ steps, title = 'Execution plan', summary, empty, className }: PlanViewProps) {
  if (steps.length === 0) {
    return empty ? <div className={className}>{empty}</div> : <EmptyState compact title="No plan steps" />;
  }

  const doneCount = steps.filter((step) => step.status === 'completed' || step.status === 'skipped').length;

  return (
    <section className={className ? `aui-plan ${className}` : 'aui-plan'} aria-label={title}>
      <header className="aui-plan-head">
        <span className="aui-plan-title">{title}</span>
        <Badge tone={doneCount === steps.length ? 'good' : 'info'}>{`${doneCount}/${steps.length}`}</Badge>
      </header>
      {summary ? <p className="aui-plan-step-detail">{summary}</p> : null}
      <Meter
        value={doneCount}
        min={0}
        max={steps.length}
        ariaLabel={`${title} progress`}
        tone={doneCount === steps.length ? 'good' : 'info'}
        size="sm"
        fluid
      />
      <ol className="aui-plan-steps">
        {steps.map((step) => (
          <li key={step.id} className="aui-plan-step" data-status={step.status}>
            <div className="aui-plan-step-head">
              <StatusDot tone={stepTone(step.status)} pulse={step.status === 'in_progress'} />
              <span className="aui-plan-step-title">{step.title}</span>
              <Badge tone={stepTone(step.status)}>{stepLabel(step.status)}</Badge>
            </div>
            {step.detail ? <p className="aui-plan-step-detail">{step.detail}</p> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}
