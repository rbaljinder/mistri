/**
 * Multi-agent & orchestrator primitives for `@mistriwork/agent-ui`:
 * - `<SessionTree>`: hierarchical tree of agent runs, sub-agents, and worktrees
 * - `<RaceCompare>`: side-by-side comparison of parallel agent / model runs
 * - `<ApprovalQueue>`: cross-agent permission & checkpoint approval inbox
 * - `<PlanView>`: structured agent execution plan with progress meter
 */
import { memo, useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Badge, Button, EmptyState, Meter, SegmentedControl, StatusDot, TextField, type Tone } from '@mistriwork/ui';
import { PermissionReview, type AgentSessionCapabilities } from './sessionControls.js';
import type { ApprovalQueueItem } from './streamBridge.js';
import './workbench.css';

/* ============================================================================
 * 1. <SessionTree>
 * ========================================================================== */

export type AgentSessionStatus = 'idle' | 'running' | 'paused' | 'waiting_approval' | 'completed' | 'failed';

export interface AgentSessionNode {
  readonly capabilities?: AgentSessionCapabilities;
  readonly id: string;
  readonly title: string;
  readonly status: AgentSessionStatus;
  readonly model?: string;
  readonly branch?: string;
  /** Optional multi-repo labels rendered as compact pill badges (e.g. `['api', 'web']`). */
  readonly repos?: readonly string[];
  /** Whether this session is currently observed/watched in a multi-session view. */
  readonly watched?: boolean;
  /** Whether this session is pinned to the top of its sibling list. */
  readonly pinned?: boolean;
  /** Whether this session is archived. */
  readonly archived?: boolean;
  readonly durationLabel?: string;
  readonly tokensLabel?: string;
  readonly pendingApprovals?: number;
  readonly children?: readonly AgentSessionNode[];
}

export interface SessionTreeLabels {
  readonly searchPlaceholder?: string;
  readonly searchAriaLabel?: string;
  readonly filterAriaLabel?: string;
  readonly treeAriaLabel?: string;
  readonly emptyTitle?: string;
  readonly all?: string;
  readonly active?: string;
  readonly approvals?: string;
  readonly failed?: string;
  readonly archived?: string;
  readonly statusIdle?: string;
  readonly statusRunning?: string;
  readonly statusPaused?: string;
  readonly statusWaitingApproval?: string;
  readonly statusCompleted?: string;
  readonly statusFailed?: string;
  readonly pinned?: string;
  readonly watching?: string;
  readonly save?: string;
  readonly cancel?: string;
  readonly watch?: string;
  readonly unwatch?: string;
  readonly pin?: string;
  readonly unpin?: string;
  readonly rename?: string;
  readonly fork?: string;
  readonly stop?: string;
  readonly resume?: string;
  readonly archive?: string;
  readonly restore?: string;
}

export interface SessionTreeProps {
  readonly sessions: readonly AgentSessionNode[];
  readonly selectedId?: string;
  readonly onSelect: (id: string) => void;
  readonly onCancel?: (id: string) => void;
  readonly onResume?: (id: string) => void;
  readonly onFork?: (id: string) => void;
  /** Inline rename callback invoked when the user confirms a new session title. */
  readonly onRename?: (id: string, nextTitle: string) => void;
  /** Toggle watch/observe state for a session (`nextWatched = !node.watched`). */
  readonly onWatch?: (id: string, nextWatched: boolean) => void;
  /** Toggle pin state for a session (`nextPinned = !node.pinned`). */
  readonly onPin?: (id: string, nextPinned: boolean) => void;
  /** Toggle archive state for a session (`nextArchived = !node.archived`). */
  readonly onArchive?: (id: string, nextArchived: boolean) => void;
  /** Optional custom inline action slot rendered at the end of each session row. */
  readonly renderNodeActions?: (node: AgentSessionNode) => ReactNode;
  /** Optional custom badge/meta slot rendered inside each session row's metadata bar. */
  readonly renderNodeBadges?: (node: AgentSessionNode) => ReactNode;
  /** Include archived sessions in the default non-archived view. Default `false`. */
  readonly showArchived?: boolean;
  /** Show an inline search input to filter large session lists by title, branch, model, or repo. */
  readonly searchable?: boolean;
  readonly filterable?: boolean;
  readonly labels?: SessionTreeLabels;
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

function sessionLabel(status: AgentSessionStatus, labels?: SessionTreeLabels): string {
  if (status === 'waiting_approval') return labels?.statusWaitingApproval ?? 'Needs approval';
  if (status === 'running') return labels?.statusRunning ?? 'Running';
  if (status === 'paused') return labels?.statusPaused ?? 'Paused';
  if (status === 'completed') return labels?.statusCompleted ?? 'Done';
  if (status === 'failed') return labels?.statusFailed ?? 'Failed';
  return labels?.statusIdle ?? 'Idle';
}

type SessionFilter = 'all' | 'active' | 'waiting' | 'failed' | 'archived';

function hasAnyArchived(nodes: readonly AgentSessionNode[]): boolean {
  for (const node of nodes) {
    if (node.archived) return true;
    if (node.children && hasAnyArchived(node.children)) return true;
  }
  return false;
}

function matchesFilter(node: AgentSessionNode, filter: SessionFilter, showArchived: boolean, query: string): boolean {
  if (filter === 'archived') {
    if (!node.archived) return false;
  } else if (node.archived && !showArchived) {
    return false;
  }
  if (filter === 'active' && node.status !== 'running' && node.status !== 'waiting_approval' && node.status !== 'paused') {
    return false;
  }
  if (filter === 'waiting' && node.status !== 'waiting_approval' && (node.pendingApprovals ?? 0) === 0) {
    return false;
  }
  if (filter === 'failed' && node.status !== 'failed') {
    return false;
  }
  if (query) {
    const haystack = [node.title, node.model, node.branch, ...(node.repos ?? [])].filter(Boolean).join(' ').toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  return true;
}

function sortPinnedFirst(nodes: readonly AgentSessionNode[]): AgentSessionNode[] {
  const pinned: AgentSessionNode[] = [];
  const rest: AgentSessionNode[] = [];
  for (const node of nodes) {
    if (node.pinned) pinned.push(node);
    else rest.push(node);
  }
  return [...pinned, ...rest];
}

function filterTree(nodes: readonly AgentSessionNode[], filter: SessionFilter, showArchived: boolean, query: string): AgentSessionNode[] {
  const ordered = sortPinnedFirst(nodes);
  const out: AgentSessionNode[] = [];
  for (const node of ordered) {
    const kids = node.children ? filterTree(node.children, filter, showArchived, query) : [];
    if (matchesFilter(node, filter, showArchived, query) || kids.length > 0) {
      out.push({ ...node, ...(kids.length > 0 ? { children: kids } : { children: undefined }) });
    }
  }
  return out;
}

interface SessionRowProps {
  readonly node: AgentSessionNode;
  readonly selectedId?: string;
  readonly collapsed: ReadonlySet<string>;
  readonly editingId: string | null;
  readonly draftTitle: string;
  readonly labels?: SessionTreeLabels;
  readonly onDraftTitleChange: (next: string) => void;
  readonly onStartRename: (node: AgentSessionNode) => void;
  readonly onCommitRename: () => void;
  readonly onCancelRename: () => void;
  readonly onToggleCollapse: (id: string) => void;
  readonly onSelect: (id: string) => void;
  readonly onCancel?: (id: string) => void;
  readonly onResume?: (id: string) => void;
  readonly onFork?: (id: string) => void;
  readonly onRename?: (id: string, nextTitle: string) => void;
  readonly onWatch?: (id: string, nextWatched: boolean) => void;
  readonly onPin?: (id: string, nextPinned: boolean) => void;
  readonly onArchive?: (id: string, nextArchived: boolean) => void;
  readonly renderNodeActions?: (node: AgentSessionNode) => ReactNode;
  readonly renderNodeBadges?: (node: AgentSessionNode) => ReactNode;
}

const SessionRow = memo(function SessionRow({
  node,
  selectedId,
  collapsed,
  editingId,
  draftTitle,
  labels,
  onDraftTitleChange,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onToggleCollapse,
  onSelect,
  onCancel,
  onResume,
  onFork,
  onRename,
  onWatch,
  onPin,
  onArchive,
  renderNodeActions,
  renderNodeBadges,
}: SessionRowProps) {
  const hasKids = Boolean(node.children && node.children.length > 0);
  const isCollapsed = collapsed.has(node.id);
  const selected = node.id === selectedId;
  const isEditing = editingId === node.id;

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      onCommitRename();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onCancelRename();
    }
  };

  return (
    <li role="treeitem" aria-selected={selected} aria-expanded={hasKids ? !isCollapsed : undefined}>
      <div
        className="aui-session-row"
        data-selected={selected ? 'true' : undefined}
        data-pinned={node.pinned ? 'true' : undefined}
        data-watched={node.watched ? 'true' : undefined}
        data-archived={node.archived ? 'true' : undefined}
      >
        <div className="aui-session-row-head">
          {hasKids ? (
            <Button
              size="sm"
              variant="ghost"
              ariaLabel={isCollapsed ? `Expand ${node.title}` : `Collapse ${node.title}`}
              onClick={() => onToggleCollapse(node.id)}
            >
              {isCollapsed ? '▸' : '▾'}
            </Button>
          ) : null}
          <StatusDot tone={sessionTone(node.status)} pulse={node.status === 'running'} />
          {isEditing ? (
            <div className="aui-session-rename" onKeyDown={handleRenameKeyDown}>
              <TextField label={`Rename ${node.title}`} labelHidden reserve={false} value={draftTitle} onValueChange={onDraftTitleChange} />
              <Button size="sm" variant="primary" onClick={onCommitRename}>
                {labels?.save ?? 'Save'}
              </Button>
              <Button size="sm" variant="ghost" onClick={onCancelRename}>
                {labels?.cancel ?? 'Cancel'}
              </Button>
            </div>
          ) : (
            <button type="button" className="aui-session-title" onClick={() => onSelect(node.id)}>
              {node.title}
            </button>
          )}
          <Badge tone={sessionTone(node.status)}>{sessionLabel(node.status, labels)}</Badge>
        </div>
        {node.repos && node.repos.length > 0 ? (
          <div className="aui-session-repos" aria-label="Repositories">
            {node.repos.map((repo) => (
              <Badge key={repo} tone="neutral">
                {repo}
              </Badge>
            ))}
          </div>
        ) : null}
        <div className="aui-session-meta">
          {node.pinned ? <Badge tone="neutral">{labels?.pinned ?? 'Pinned'}</Badge> : null}
          {node.watched ? <Badge tone="info">{labels?.watching ?? 'Watching'}</Badge> : null}
          {node.archived ? <Badge tone="neutral">{labels?.archived ?? 'Archived'}</Badge> : null}
          {node.model ? <span>{node.model}</span> : null}
          {node.branch ? <span>{node.branch}</span> : null}
          {node.durationLabel ? <span>{node.durationLabel}</span> : null}
          {node.tokensLabel ? <span>{node.tokensLabel}</span> : null}
          {node.pendingApprovals && node.pendingApprovals > 0 ? (
            <Badge tone="warning">{`${node.pendingApprovals} approval${node.pendingApprovals === 1 ? '' : 's'}`}</Badge>
          ) : null}
          {renderNodeBadges ? renderNodeBadges(node) : null}
          <span className="aui-session-actions">
            {onWatch ? (
              <Button
                size="sm"
                variant={node.watched ? 'secondary' : 'ghost'}
                ariaLabel={node.watched ? `Unwatch ${node.title}` : `Watch ${node.title}`}
                onClick={() => onWatch(node.id, !node.watched)}
              >
                {node.watched ? (labels?.unwatch ?? 'Unwatch') : (labels?.watch ?? 'Watch')}
              </Button>
            ) : null}
            {onPin ? (
              <Button
                size="sm"
                variant="ghost"
                ariaLabel={node.pinned ? `Unpin ${node.title}` : `Pin ${node.title}`}
                onClick={() => onPin(node.id, !node.pinned)}
              >
                {node.pinned ? (labels?.unpin ?? 'Unpin') : (labels?.pin ?? 'Pin')}
              </Button>
            ) : null}
            {onRename && !isEditing ? (
              <Button size="sm" variant="ghost" ariaLabel={`Rename ${node.title}`} onClick={() => onStartRename(node)}>
                {labels?.rename ?? 'Rename'}
              </Button>
            ) : null}
            {onFork ? (
              <Button size="sm" variant="ghost" onClick={() => onFork(node.id)}>
                {labels?.fork ?? 'Fork'}
              </Button>
            ) : null}
            {onResume && node.capabilities?.resume && node.status !== 'running' && node.status !== 'waiting_approval' ? (
              <Button size="sm" variant="ghost" onClick={() => onResume(node.id)}>
                {labels?.resume ?? 'Resume'}
              </Button>
            ) : null}
            {onCancel &&
            (!node.capabilities || node.capabilities.cancel) &&
            (node.status === 'running' || node.status === 'paused' || (node.status === 'waiting_approval' && node.capabilities?.cancel)) ? (
              <Button size="sm" variant="ghost" onClick={() => onCancel(node.id)}>
                {labels?.stop ?? 'Stop'}
              </Button>
            ) : null}
            {onArchive ? (
              <Button
                size="sm"
                variant="ghost"
                ariaLabel={node.archived ? `Unarchive ${node.title}` : `Archive ${node.title}`}
                onClick={() => onArchive(node.id, !node.archived)}
              >
                {node.archived ? (labels?.restore ?? 'Restore') : (labels?.archive ?? 'Archive')}
              </Button>
            ) : null}
            {renderNodeActions ? renderNodeActions(node) : null}
          </span>
        </div>
      </div>
      {hasKids && !isCollapsed ? (
        <ul className="aui-session-list aui-session-children">
          {node.children!.map((child) => (
            <SessionRow
              key={child.id}
              node={child}
              selectedId={selectedId}
              collapsed={collapsed}
              editingId={editingId}
              draftTitle={draftTitle}
              labels={labels}
              onDraftTitleChange={onDraftTitleChange}
              onStartRename={onStartRename}
              onCommitRename={onCommitRename}
              onCancelRename={onCancelRename}
              onToggleCollapse={onToggleCollapse}
              onSelect={onSelect}
              onCancel={onCancel}
              onResume={onResume}
              onFork={onFork}
              onRename={onRename}
              onWatch={onWatch}
              onPin={onPin}
              onArchive={onArchive}
              renderNodeActions={renderNodeActions}
              renderNodeBadges={renderNodeBadges}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
});

export function SessionTree({
  sessions,
  selectedId,
  onSelect,
  onCancel,
  onResume,
  onFork,
  onRename,
  onWatch,
  onPin,
  onArchive,
  renderNodeActions,
  renderNodeBadges,
  showArchived = false,
  searchable = false,
  filterable = false,
  labels,
  empty,
  className,
}: SessionTreeProps) {
  const [filter, setFilter] = useState<SessionFilter>('all');
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');

  const archivedPresent = useMemo(() => hasAnyArchived(sessions), [sessions]);
  const normalizedQuery = query.trim().toLowerCase();
  const visible = useMemo(
    () => filterTree(sessions, filter, showArchived, normalizedQuery),
    [sessions, filter, showArchived, normalizedQuery],
  );

  const toggleCollapse = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleStartRename = useCallback((node: AgentSessionNode) => {
    setEditingId(node.id);
    setDraftTitle(node.title);
  }, []);

  const handleCancelRename = useCallback(() => {
    setEditingId(null);
    setDraftTitle('');
  }, []);

  const handleCommitRename = useCallback(() => {
    if (!editingId) return;
    const trimmed = draftTitle.trim();
    if (trimmed) onRename?.(editingId, trimmed);
    setEditingId(null);
    setDraftTitle('');
  }, [editingId, draftTitle, onRename]);

  const filterOptions = useMemo(
    () => [
      { value: 'all' as const, label: labels?.all ?? 'All' },
      { value: 'active' as const, label: labels?.active ?? 'Active' },
      { value: 'waiting' as const, label: labels?.approvals ?? 'Approvals' },
      { value: 'failed' as const, label: labels?.failed ?? 'Failed' },
      ...(archivedPresent ? [{ value: 'archived' as const, label: labels?.archived ?? 'Archived' }] : []),
    ],
    [archivedPresent, labels],
  );

  return (
    <div className={className ? `aui-session-tree ${className}` : 'aui-session-tree'}>
      {searchable ? (
        <TextField
          label={labels?.searchAriaLabel ?? 'Filter sessions'}
          labelHidden
          reserve={false}
          value={query}
          onValueChange={setQuery}
          placeholder={labels?.searchPlaceholder ?? 'Search sessions, branches, repos…'}
        />
      ) : null}
      {filterable ? (
        <div className="aui-session-filters">
          <SegmentedControl<SessionFilter>
            ariaLabel={labels?.filterAriaLabel ?? 'Filter agent sessions'}
            size="sm"
            value={filter}
            onValueChange={(next) => setFilter(next)}
            options={filterOptions}
          />
        </div>
      ) : null}
      {visible.length === 0 ? (
        (empty ?? <EmptyState compact title={labels?.emptyTitle ?? 'No agent sessions'} />)
      ) : (
        <ul className="aui-session-list" role="tree" aria-label={labels?.treeAriaLabel ?? 'Agent sessions'}>
          {visible.map((node) => (
            <SessionRow
              key={node.id}
              node={node}
              selectedId={selectedId}
              collapsed={collapsed}
              editingId={editingId}
              draftTitle={draftTitle}
              labels={labels}
              onDraftTitleChange={setDraftTitle}
              onStartRename={handleStartRename}
              onCommitRename={handleCommitRename}
              onCancelRename={handleCancelRename}
              onToggleCollapse={toggleCollapse}
              onSelect={onSelect}
              onCancel={onCancel}
              onResume={onResume}
              onFork={onFork}
              onRename={onRename}
              onWatch={onWatch}
              onPin={onPin}
              onArchive={onArchive}
              renderNodeActions={renderNodeActions}
              renderNodeBadges={renderNodeBadges}
            />
          ))}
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

export interface RaceCompareLabels {
  readonly regionAriaLabel?: string;
  readonly emptyTitle?: string;
  readonly winner?: string;
  readonly selectedWinner?: string;
  readonly pickWinner?: string;
  readonly inspectDiff?: string;
}

export interface RaceCompareProps {
  readonly candidates: readonly RaceCandidate[];
  readonly winnerId?: string;
  readonly onPickWinner?: (id: string) => void;
  readonly onInspect?: (id: string) => void;
  readonly renderDiff?: (candidate: RaceCandidate) => ReactNode;
  readonly labels?: RaceCompareLabels;
  readonly empty?: ReactNode;
  readonly className?: string;
}

export function RaceCompare({ candidates, winnerId, onPickWinner, onInspect, renderDiff, labels, empty, className }: RaceCompareProps) {
  if (candidates.length === 0) {
    return empty ? <div className={className}>{empty}</div> : <EmptyState compact title={labels?.emptyTitle ?? 'No race candidates'} />;
  }

  return (
    <div
      className={className ? `aui-race-grid ${className}` : 'aui-race-grid'}
      role="region"
      aria-label={labels?.regionAriaLabel ?? 'Agent race comparison'}
    >
      {candidates.map((candidate) => {
        const isWinner = winnerId === candidate.id;
        return (
          <article key={candidate.id} className="aui-race-card" data-winner={isWinner ? 'true' : undefined}>
            <header className="aui-race-head">
              <span className="aui-race-title">
                <StatusDot tone={sessionTone(candidate.status)} pulse={candidate.status === 'running'} />
                <span>{candidate.label}</span>
              </span>
              <Badge tone={isWinner ? 'good' : 'neutral'}>{isWinner ? (labels?.winner ?? 'Winner') : candidate.model}</Badge>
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
                  {isWinner ? (labels?.selectedWinner ?? 'Selected winner') : (labels?.pickWinner ?? 'Pick winner')}
                </Button>
              ) : null}
              {onInspect ? (
                <Button size="sm" variant="secondary" onClick={() => onInspect(candidate.id)}>
                  {labels?.inspectDiff ?? 'Inspect diff'}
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

export interface ApprovalQueueLabels {
  readonly title?: string;
  readonly emptyTitle?: string;
  readonly approve?: string;
  readonly deny?: string;
  readonly alwaysAllow?: string;
  readonly approveAllLowRisk?: (count: number) => string;
  readonly approveAll?: (count: number) => string;
  readonly denyAll?: (count: number) => string;
}

export interface ApprovalQueueProps {
  readonly approvals: readonly ApprovalQueueItem[];
  readonly onApprove: (id: string) => void;
  readonly onDeny: (id: string) => void;
  readonly onAlwaysAllow?: (approval: ApprovalQueueItem) => void;
  readonly onApproveAllLowRisk?: (ids: readonly string[]) => void;
  /** Batch approve all pending requests when multiple approvals are queued. */
  readonly onApproveAll?: (ids: readonly string[]) => void;
  /** Batch deny all pending requests when multiple approvals are queued. */
  readonly onDenyAll?: (ids: readonly string[]) => void;
  readonly title?: string;
  readonly labels?: ApprovalQueueLabels;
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
  onApproveAll,
  onDenyAll,
  title,
  labels,
  empty,
  className,
}: ApprovalQueueProps) {
  const resolvedTitle = title ?? labels?.title ?? 'Pending approvals';
  const allIds = useMemo(() => approvals.map((a) => a.id), [approvals]);
  const lowRiskIds = useMemo(() => approvals.filter((a) => a.risk === 'low').map((a) => a.id), [approvals]);

  if (approvals.length === 0) {
    return empty ? <div className={className}>{empty}</div> : <EmptyState compact title={labels?.emptyTitle ?? 'No pending approvals'} />;
  }

  return (
    <section className={className ? `aui-approval-queue ${className}` : 'aui-approval-queue'} aria-label={resolvedTitle}>
      <header className="aui-approval-queue-head">
        <span className="aui-approval-queue-title">
          <span>{resolvedTitle}</span>
          <Badge tone="warning">{String(approvals.length)}</Badge>
        </span>
        <div className="aui-approval-batch-actions">
          {onApproveAll && allIds.length > 1 ? (
            <Button size="sm" variant="primary" onClick={() => onApproveAll(allIds)}>
              {labels?.approveAll ? labels.approveAll(allIds.length) : `Approve all (${allIds.length})`}
            </Button>
          ) : null}
          {onDenyAll && allIds.length > 1 ? (
            <Button size="sm" variant="secondary" onClick={() => onDenyAll(allIds)}>
              {labels?.denyAll ? labels.denyAll(allIds.length) : `Deny all (${allIds.length})`}
            </Button>
          ) : null}
          {onApproveAllLowRisk && lowRiskIds.length > 0 ? (
            <Button size="sm" variant="secondary" onClick={() => onApproveAllLowRisk(lowRiskIds)}>
              {labels?.approveAllLowRisk ? labels.approveAllLowRisk(lowRiskIds.length) : `Approve all low-risk (${lowRiskIds.length})`}
            </Button>
          ) : null}
        </div>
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
          <PermissionReview approval={approval} />
          <div className="kit-agent-approval-actions">
            <Button size="sm" variant="primary" onClick={() => onApprove(approval.id)}>
              {labels?.approve ?? 'Approve'}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => onDeny(approval.id)}>
              {labels?.deny ?? 'Deny'}
            </Button>
            {onAlwaysAllow ? (
              <Button size="sm" variant="ghost" onClick={() => onAlwaysAllow(approval)}>
                {labels?.alwaysAllow ?? 'Always allow'}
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

export interface PlanViewLabels {
  readonly title?: string;
  readonly emptyTitle?: string;
  readonly progressAriaLabel?: string;
  readonly statusPending?: string;
  readonly statusInProgress?: string;
  readonly statusCompleted?: string;
  readonly statusBlocked?: string;
  readonly statusSkipped?: string;
}

export interface PlanViewProps {
  readonly steps: readonly PlanStep[];
  readonly title?: string;
  readonly summary?: string;
  readonly labels?: PlanViewLabels;
  readonly empty?: ReactNode;
  readonly className?: string;
}

function stepTone(status: PlanStepStatus): Tone {
  if (status === 'completed') return 'good';
  if (status === 'in_progress') return 'info';
  if (status === 'blocked') return 'critical';
  return 'neutral';
}

function stepLabel(status: PlanStepStatus, labels?: PlanViewLabels): string {
  if (status === 'in_progress') return labels?.statusInProgress ?? 'In progress';
  if (status === 'completed') return labels?.statusCompleted ?? 'Done';
  if (status === 'blocked') return labels?.statusBlocked ?? 'Blocked';
  if (status === 'skipped') return labels?.statusSkipped ?? 'Skipped';
  return labels?.statusPending ?? 'Pending';
}

export function PlanView({ steps, title, summary, labels, empty, className }: PlanViewProps) {
  const resolvedTitle = title ?? labels?.title ?? 'Execution plan';
  if (steps.length === 0) {
    return empty ? <div className={className}>{empty}</div> : <EmptyState compact title={labels?.emptyTitle ?? 'No plan steps'} />;
  }

  const doneCount = steps.filter((step) => step.status === 'completed' || step.status === 'skipped').length;

  return (
    <section className={className ? `aui-plan ${className}` : 'aui-plan'} aria-label={resolvedTitle}>
      <header className="aui-plan-head">
        <span className="aui-plan-title">{resolvedTitle}</span>
        <Badge tone={doneCount === steps.length ? 'good' : 'info'}>{`${doneCount}/${steps.length}`}</Badge>
      </header>
      {summary ? <p className="aui-plan-step-detail">{summary}</p> : null}
      <Meter
        value={doneCount}
        min={0}
        max={steps.length}
        ariaLabel={labels?.progressAriaLabel ?? `${resolvedTitle} progress`}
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
              <Badge tone={stepTone(step.status)}>{stepLabel(step.status, labels)}</Badge>
            </div>
            {step.detail ? <p className="aui-plan-step-detail">{step.detail}</p> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}
