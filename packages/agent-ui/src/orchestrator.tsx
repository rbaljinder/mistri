/**
 * Multi-agent & orchestrator primitives for `@mistriwork/agent-ui`:
 * - `<SessionTree>`: hierarchical tree of agent runs, sub-agents, and worktrees
 * - `<RaceCompare>`: side-by-side comparison of parallel agent / model runs
 * - `<ApprovalQueue>`: cross-agent permission & checkpoint approval inbox
 * - `<PlanView>`: structured agent execution plan with progress meter
 */
import { memo, useCallback, useMemo, useState, useRef, useLayoutEffect, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge, type BadgeTone as Tone } from '@mistriwork/ui/HeroBlocks.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { StatusDot } from '@mistriwork/ui/primitives/display.js';
import { EmptyState } from '@mistriwork/ui/primitives/feedbackStatic.js';
import { Meter } from '@mistriwork/ui/primitives/meter.js';
import { SegmentedControl } from '@mistriwork/ui/primitives/segmentedControl.js';
import { PermissionReview, type AgentSessionCapabilities } from './sessionControls.js';
import type { ApprovalQueueItem } from './streamBridge.js';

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
  readonly repositories?: readonly { readonly id: string; readonly name: string; readonly path: string }[];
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

export interface SessionTreeSlots {
  readonly leading?: (session: AgentSessionNode) => ReactNode;
  readonly primary?: (session: AgentSessionNode) => ReactNode;
  readonly secondary?: (session: AgentSessionNode) => ReactNode;
  readonly trailing?: (session: AgentSessionNode) => ReactNode;
  readonly body?: (session: AgentSessionNode) => ReactNode;
}
export interface SessionTreeProps {
  readonly density?: 'compact' | 'regular';
  readonly slots?: SessionTreeSlots;
  readonly expandedIds?: readonly string[];
  readonly onExpandedIdsChange?: (ids: readonly string[]) => void;
  readonly defaultCollapsed?: boolean;
  /** Open ancestors when selection changes. Controlled hosts receive the next IDs. */
  readonly revealSelected?: boolean;
  readonly query?: string;
  readonly onQueryChange?: (query: string) => void;
  readonly filter?: SessionFilter;
  readonly onFilterChange?: (filter: SessionFilter) => void;
  readonly toolbar?: ReactNode;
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

export type SessionFilter = 'all' | 'active' | 'waiting' | 'failed' | 'archived';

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
    const haystack = [
      node.title,
      node.model,
      node.branch,
      ...(node.repos ?? []),
      ...(node.repositories?.flatMap((r) => [r.name, r.path]) ?? []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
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

function approvalCount(node: AgentSessionNode): number {
  return (
    (node.pendingApprovals ?? (node.status === 'waiting_approval' ? 1 : 0)) +
    (node.children?.reduce((count, child) => count + approvalCount(child), 0) ?? 0)
  );
}
interface SessionRowProps {
  readonly compact: boolean;
  readonly slots?: SessionTreeSlots;
  readonly focusId?: string;
  readonly onFocusRow: (id: string) => void;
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
  compact,
  slots,
  focusId,
  onFocusRow,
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
  const isCollapsed = hasKids && collapsed.has(node.id);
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

  const pending = isCollapsed ? approvalCount(node) : node.pendingApprovals;
  const repos = (
    <>
      {node.repos?.map((repo, i) => (
        <Badge key={i} tone="neutral">
          {repo}
        </Badge>
      ))}
      {node.repositories?.map((repo) => (
        <span key={repo.id} title={repo.path} role="img" aria-label={repo.name + ' ' + repo.path}>
          {repo.name}
        </span>
      ))}
    </>
  );
  const status = <Badge tone={sessionTone(node.status)}>{sessionLabel(node.status, labels)}</Badge>;
  const toggle = hasKids ? (
    <Button
      size="sm"
      variant="ghost"
      ariaLabel={isCollapsed ? `Expand ${node.title}` : `Collapse ${node.title}`}
      onClick={() => onToggleCollapse(node.id)}
    >
      {isCollapsed ? '▸' : '▾'}
      {compact && isCollapsed ? (
        <span title={node.children!.length + ' ' + (node.children!.length === 1 ? 'child' : 'children')}>{node.children!.length}</span>
      ) : null}
    </Button>
  ) : null;
  return (
    <li
      role="treeitem"
      data-session-id={node.id}
      aria-label={node.title}
      tabIndex={focusId === node.id ? 0 : -1}
      onFocus={(e) => {
        if (e.currentTarget === e.target) onFocusRow(node.id);
      }}
      aria-selected={selected}
      aria-expanded={hasKids ? !isCollapsed : undefined}
    >
      <div
        className="aui-session-row"
        part="session-row"
        onClick={(e) => {
          if (
            isEditing ||
            e.defaultPrevented ||
            (e.target as Element).closest(
              'button,a,input,select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=switch],[contenteditable], [data-session-action]',
            )
          )
            return;
          e.currentTarget.parentElement?.focus({ preventScroll: true });
          onSelect(node.id);
        }}
        data-selected={selected ? 'true' : undefined}
        data-pinned={node.pinned ? 'true' : undefined}
        data-watched={node.watched ? 'true' : undefined}
        data-archived={node.archived ? 'true' : undefined}
      >
        {compact && !isEditing ? (
          <div className="aui-compact-row">
            <span part="session-expander">{toggle}</span>
            {slots?.body ? (
              slots.body(node)
            ) : (
              <>
                {slots?.leading && <span part="session-leading">{slots.leading(node)}</span>}
                <div part="session-copy">
                  <div part="session-primary" title={node.title}>
                    {slots?.primary?.(node) ?? node.title}
                  </div>
                  <div
                    part="session-secondary"
                    title={[node.model, node.branch, ...(node.repositories?.map((r) => r.path) ?? [])].filter(Boolean).join(' · ')}
                  >
                    {slots?.secondary ? (
                      slots.secondary(node)
                    ) : (
                      <>
                        {node.model ?? node.branch} {repos}
                      </>
                    )}
                  </div>
                </div>
                <div part="session-trailing">{slots?.trailing?.(node) ?? status}</div>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="aui-session-row-head">
              {toggle}
              <StatusDot tone={sessionTone(node.status)} pulse={node.status === 'running'} />
              {isEditing ? (
                <div className="aui-session-rename" onKeyDown={handleRenameKeyDown}>
                  <TextField
                    label={`Rename ${node.title}`}
                    labelHidden
                    reserve={false}
                    value={draftTitle}
                    onValueChange={onDraftTitleChange}
                  />
                  <Button size="sm" variant="primary" onClick={onCommitRename}>
                    {labels?.save ?? 'Save'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={onCancelRename}>
                    {labels?.cancel ?? 'Cancel'}
                  </Button>
                </div>
              ) : (
                <button type="button" className="aui-session-title" tabIndex={-1} onClick={() => onSelect(node.id)}>
                  {node.title}
                </button>
              )}
              {status}
            </div>
            {node.repos?.length || node.repositories?.length ? (
              <div className="aui-session-repos" aria-label="Repositories">
                {repos}
              </div>
            ) : null}
          </>
        )}
        <div className="aui-session-meta">
          {node.pinned ? <Badge tone="neutral">{labels?.pinned ?? 'Pinned'}</Badge> : null}
          {node.watched ? <Badge tone="info">{labels?.watching ?? 'Watching'}</Badge> : null}
          {node.archived ? <Badge tone="neutral">{labels?.archived ?? 'Archived'}</Badge> : null}
          {!compact && (
            <>
              {node.model ? <span>{node.model}</span> : null}
              {node.branch ? <span>{node.branch}</span> : null}
              {node.durationLabel ? <span>{node.durationLabel}</span> : null}
              {node.tokensLabel ? <span>{node.tokensLabel}</span> : null}
            </>
          )}
          {pending && pending > 0 ? <Badge tone="warning">{`${pending} approval${pending === 1 ? '' : 's'}`}</Badge> : null}
          {renderNodeBadges ? renderNodeBadges(node) : null}
          <span className="aui-session-actions" data-session-action="">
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
        <ul role="group" className="aui-session-list aui-session-children">
          {node.children!.map((child) => (
            <SessionRow
              key={child.id}
              node={child}
              compact={compact}
              slots={slots}
              focusId={focusId}
              onFocusRow={onFocusRow}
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
  density,
  slots,
  expandedIds,
  onExpandedIdsChange,
  defaultCollapsed = false,
  revealSelected = false,
  query: queryProp,
  filter: filterProp,
  onQueryChange,
  onFilterChange,
  toolbar,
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
  const [localFilter, setFilter] = useState<SessionFilter>('all');
  const [localQuery, setQuery] = useState('');
  const filter = filterProp ?? localFilter,
    query = queryProp ?? localQuery;
  const [open, setOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [focused, setFocused] = useState<string>();
  const tree = useRef<HTMLUListElement>(null);
  const compact = density === 'compact' || (density === undefined && !!slots);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');

  const archivedPresent = useMemo(() => hasAnyArchived(sessions), [sessions]);
  const normalizedQuery = query.trim().toLowerCase();
  const visible = useMemo(
    () => filterTree(sessions, filter, showArchived, normalizedQuery),
    [sessions, filter, showArchived, normalizedQuery],
  );

  const parents = new Map<string, string>();
  const collapsed = new Set<string>(),
    expanded = new Set<string>();
  const controlled = expandedIds && new Set(expandedIds);
  function index(nodes: readonly AgentSessionNode[], parent?: string) {
    for (const node of nodes) {
      if (parent !== undefined) parents.set(node.id, parent);
      if (node.children?.length) {
        const isOpen = controlled ? controlled.has(node.id) : (open.get(node.id) ?? !defaultCollapsed);
        (isOpen ? expanded : collapsed).add(node.id);
        index(node.children, node.id);
      }
    }
  }
  index(sessions);
  // Matching ancestors are temporarily open. Do not send these IDs back
  // to a controlled host or lose the user's expansion on clearing search.
  const searching = !!normalizedQuery || filter !== 'all';
  const [searchClosed, setSearchClosed] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => {
    setSearchClosed((previous) => (previous.size ? new Set() : previous));
  }, [normalizedQuery, filter]);
  if (searching) {
    collapsed.clear();
    for (const id of searchClosed) collapsed.add(id);
  }
  function update(changes: string[], value: boolean) {
    const next = new Map(open);
    for (const id of changes) {
      next.set(id, value);
    }
    if (!controlled) setOpen(next);
    const ids = new Set(controlled ?? expanded);
    for (const id of changes) {
      if (value) ids.add(id);
      else ids.delete(id);
    }
    onExpandedIdsChange?.([...ids]);
  }
  const toggleCollapse = (id: string) => {
    if (!searching) return update([id], collapsed.has(id));
    setSearchClosed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const ids: string[] = [];
  function visit(nodes: readonly AgentSessionNode[]) {
    for (const node of nodes) {
      ids.push(node.id);
      if (node.children && !collapsed.has(node.id)) visit(node.children);
    }
  }
  visit(visible);
  const focusId = focused && ids.includes(focused) ? focused : selectedId && ids.includes(selectedId) ? selectedId : ids[0];
  const revealed = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (searching || !revealSelected || !selectedId) {
      revealed.current = undefined;
      return;
    }
    if (revealed.current === selectedId) return;
    if (!ids.includes(selectedId) && !parents.has(selectedId)) return;
    revealed.current = selectedId;
    const path: string[] = [];
    const seen = new Set<string>();
    for (let id = parents.get(selectedId); id !== undefined && !seen.has(id); id = parents.get(id)) {
      seen.add(id);
      if (collapsed.has(id)) path.push(id);
    }
    if (path.length) update(path, true);
  });
  const lastSelection = useRef<string | undefined>(undefined);
  const beforeSearch = useRef<{ id?: string; top: number } | null>(null);
  const scroll = useRef(0);
  useLayoutEffect(() => {
    if (searching && !beforeSearch.current) {
      beforeSearch.current = { id: selectedId, top: scroll.current };
      if (tree.current) tree.current.scrollTop = 0;
    } else if (!searching && beforeSearch.current) {
      const prior = beforeSearch.current;
      beforeSearch.current = null;
      if (prior.id === selectedId && tree.current) tree.current.scrollTop = prior.top;
      else lastSelection.current = undefined;
    }
  });
  useLayoutEffect(() => {
    if (!revealSelected || !selectedId) {
      lastSelection.current = undefined;
      return;
    }
    if (lastSelection.current === selectedId || !ids.includes(selectedId)) return;
    lastSelection.current = selectedId;
    tree.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  });
  function navigate(e: KeyboardEvent<HTMLUListElement>) {
    const item = e.target as HTMLElement;
    if (item.getAttribute('role') !== 'treeitem' || e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
    const id = item.dataset.sessionId!,
      at = ids.indexOf(id);
    let target: string | undefined;
    switch (e.key) {
      case 'ArrowDown':
        target = ids[at + 1];
        break;
      case 'ArrowUp':
        target = ids[at - 1];
        break;
      case 'Home':
        target = ids[0];
        break;
      case 'End':
        target = ids.at(-1);
        break;
      case 'ArrowRight':
        if (item.getAttribute('aria-expanded') === 'false') toggleCollapse(id);
        else if (item.getAttribute('aria-expanded') === 'true') target = ids[at + 1];
        break;
      case 'ArrowLeft':
        if (item.getAttribute('aria-expanded') === 'true') toggleCollapse(id);
        else target = parents.get(id);
        break;
      case 'Enter':
      case ' ':
        onSelect(id);
        break;
      default:
        return;
    }
    e.preventDefault();
    if (target) tree.current?.querySelectorAll<HTMLElement>('[role=treeitem]')[ids.indexOf(target)]?.focus();
  }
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
    <div
      part="session-tree"
      data-density={compact ? 'compact' : undefined}
      className={className ? `aui-session-tree ${className}` : 'aui-session-tree'}
    >
      {toolbar}
      {searchable ? (
        <TextField
          label={labels?.searchAriaLabel ?? 'Filter sessions'}
          labelHidden
          reserve={false}
          value={query}
          onValueChange={(next) => {
            setQuery(next);
            onQueryChange?.(next);
          }}
          placeholder={labels?.searchPlaceholder ?? 'Search sessions, branches, repos…'}
        />
      ) : null}
      {filterable ? (
        <div className="aui-session-filters">
          <SegmentedControl<SessionFilter>
            ariaLabel={labels?.filterAriaLabel ?? 'Filter agent sessions'}
            size="sm"
            value={filter}
            onValueChange={(next) => {
              setFilter(next);
              onFilterChange?.(next);
            }}
            options={filterOptions}
          />
        </div>
      ) : null}
      {visible.length === 0 ? (
        (empty ?? <EmptyState compact title={labels?.emptyTitle ?? 'No agent sessions'} />)
      ) : (
        <ul
          ref={tree}
          onScroll={(e) => {
            if (!searching) scroll.current = e.currentTarget.scrollTop;
          }}
          onKeyDown={navigate}
          className="aui-session-list"
          role="tree"
          aria-label={labels?.treeAriaLabel ?? 'Agent sessions'}
        >
          {visible.map((node) => (
            <SessionRow
              key={node.id}
              node={node}
              compact={compact}
              slots={slots}
              focusId={focusId}
              onFocusRow={setFocused}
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
  readonly rawRequest?: string;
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
  /** Optional custom slot rendered inside each approval card between structured evidence and action buttons. */
  readonly renderEvidence?: (approval: ApprovalQueueItem) => ReactNode;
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
  renderEvidence,
  title,
  labels,
  empty,
  className,
}: ApprovalQueueProps) {
  const resolvedTitle = title ?? labels?.title ?? 'Pending approvals';
  const allIds = useMemo(() => approvals.filter((a) => !a.once).map((a) => a.id), [approvals]);
  const lowRiskIds = useMemo(() => approvals.filter((a) => !a.once && a.risk === 'low').map((a) => a.id), [approvals]);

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
            {approval.risk !== undefined ? <Badge tone={approvalRiskTone(approval.risk)}>{approval.risk}</Badge> : null}
            <code>{approval.tool}</code>
            {approval.agentLabel ? <Badge tone="neutral">{approval.agentLabel}</Badge> : null}
            {approval.createdAt ? <span className="kit-agent-msg-meta">{approval.createdAt}</span> : null}
          </div>
          <p className="kit-agent-approval-summary">{approval.summary}</p>
          <PermissionReview approval={approval} rawRequestLabel={labels?.rawRequest} />
          {renderEvidence ? renderEvidence(approval) : null}
          <div className="kit-agent-approval-actions">
            <Button
              size="sm"
              variant="primary"
              disabled={!!approval.once && !approval.once.includes('allow')}
              onClick={() => onApprove(approval.id)}
            >
              {labels?.approve ?? (approval.once ? 'Allow once' : 'Approve')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!!approval.once && !approval.once.includes('deny')}
              onClick={() => onDeny(approval.id)}
            >
              {labels?.deny ?? (approval.once ? 'Deny once' : 'Deny')}
            </Button>
            {onAlwaysAllow && !approval.once ? (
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
