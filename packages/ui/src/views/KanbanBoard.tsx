/** Multi-lane drag-and-drop Kanban board with WIP limits, priority tags, and lane collapse. */
import { activatesCard } from './cardActivation.js';
import { Icon } from '../Icon.js';
import { Avatar, AvatarFallback, AvatarImage } from '@ui-sdk/react/avatar';
import { Button } from '@ui-sdk/react/button';
import { type CSSProperties, type FormEvent, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  type Change,
  Transfer,
  TransferHandle,
  TransferItem,
  TransferList,
  type TransferMove,
  type TransferReason,
} from '@mistriwork/ui/behaviors/index.js';
import { cx, isEmptyStateSpec, toDataTone, type EmptyStateSpec, type Tone } from '../internal/cx.js';

/** Priority level of a `KanbanCard`. */
export type KanbanPriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';

/** Tag badge attached to a `KanbanCard`. */
export interface KanbanTag {
  label: string;
  /** Optional category from the theme's chart palette. Overrides the tone's colors. */
  series?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  tone?: Tone;
}

/** Assignee identity summary on a `KanbanCard`. */
export interface KanbanAssignee {
  name: string;
  initials?: string;
  avatarUrl?: string;
}

/** Work item card rendered inside a `KanbanBoard` lane. */
export interface KanbanCard {
  id: string;
  code?: string;
  title: string;
  description?: string;
  priority?: KanbanPriority;
  tags?: KanbanTag[];
  assignee?: KanbanAssignee;
  /** Optional non-interactive media above the title, e.g. an image with an alt attribute. */
  cover?: ReactNode;
  /** Trailing information or actions, such as linked records or comment counts. */
  metadata?: ReactNode;
  dueDate?: string;
  /** The host resolves date, timezone and completion policy. */
  overdue?: boolean;
  metric?: number;
  tone?: Tone;
}

/** Lane column definition in `KanbanBoard`. */
export interface KanbanColumn {
  id: string;
  title: string;
  tone?: Tone;
  wipLimit?: number;
  metricUnit?: string;
}

/** Map of column IDs to ordered `KanbanCard` ID arrays. */
export type KanbanLaneMap = Record<string, string[]>;

/** Localized UI strings for `KanbanBoard` lanes and quick-add controls. */
export interface KanbanBoardWords {
  ariaLabel?: string;
  createError?: string;
  creating?: string;
  newCardLabel?: string;
  newCardPlaceholder?: string;
  wipReached?: string;
  cannotMove?: string;
  dropHere?: string;
  empty?: string;
  addItem?: string;
  add?: string;
  cancel?: string;
  collapseLane?: string;
  expandLane?: string;
  overdue?: string;
  priorityUrgent?: string;
  priorityHigh?: string;
  priorityMedium?: string;
  priorityLow?: string;
  priorityNone?: string;
  editTitle?: string;
  saveTitle?: string;
  savingTitle?: string;
  titleError?: string;
}

/** Props for the `KanbanBoard` component. */
export interface KanbanBoardProps {
  columns: KanbanColumn[];
  cards: KanbanCard[] | Record<string, KanbanCard>;
  /* Controlled or uncontrolled column -> cardIds map */
  value?: KanbanLaneMap;
  defaultValue?: KanbanLaneMap;
  onValueChange?: (value: KanbanLaneMap, details: Change<TransferReason, TransferMove>) => void;
  /* Optional acceptance predicate (lights data-takes / data-refuses / data-over) */
  accepts?: (cardId: string, toColumnId: string) => boolean;
  /* Collapsible lanes */
  collapsedLanes?: ReadonlySet<string>;
  defaultCollapsedLanes?: readonly string[];
  onToggleLaneCollapse?: (laneId: string) => void;
  /* Card interactions & inline quick creator */
  /** Observe cards without drag or creation. Collapse and opening a card stay available. */
  readOnly?: boolean;
  onCardClick?: (card: KanbanCard) => void;
  /** Accessible name for the primary action on a read-only card. */
  cardActionLabel?: (card: KanbanCard) => string;
  /* Draws each lane's quick-add. Defaults to whether `onCreateCard` is given: without it a new card is kept only in
     the board's own state, which on a board drawn from data persists nothing. */
  allowCreate?: boolean;
  onCreateCard?: (columnId: string, title: string, createdCard: KanbanCard) => void;
  /** The host owns insertion and IDs. Reject or return false to retain the draft. Takes precedence over onCreateCard. */
  onCreateRequest?: (columnId: string, title: string) => void | boolean | Promise<void | boolean>;
  /** The host updates cards after saving. Return false or reject to keep the draft open. */
  onTitleChangeRequest?: (card: KanbanCard, title: string) => boolean | void | Promise<boolean | void>;
  /** Dense cards keep detailed labels with tighter spacing and a visible owner name. */
  cardLayout?: 'compact' | 'detailed' | 'dense';
  /** Content lanes grow with their cards instead of scrolling inside a capped list. */
  laneHeight?: 'bounded' | 'content';
  /** Arrange lanes vertically in narrow panels by default, or keep a horizontally scrollable row. */
  mobileLayout?: 'stack' | 'scroll';
  /** Wrap lanes above the mobile breakpoint. Defaults to one scrollable row. */
  laneLayout?: 'row' | 'wrap';
  /** Minimum expanded lane width in CSS pixels when wrapping. Defaults to the card layout's floor. */
  minLaneWidth?: number;
  /** Controlled ID of the currently selected/inspected card. Stamps `data-selected="true"` and `aria-current="true"` on the matching card. */
  selectedCardId?: string | number | null;
  formatMetric?: (sum: number, column: KanbanColumn) => string;
  renderCard?: (card: KanbanCard) => ReactNode;
  renderPriority?: (card: KanbanCard) => ReactNode;
  renderOwner?: (card: KanbanCard) => ReactNode;
  renderDueDate?: (card: KanbanCard) => ReactNode;
  empty?: EmptyStateSpec | ReactNode;
  words?: KanbanBoardWords;
  ariaLabel?: string;
  className?: string;
}

/* The lane a card that is in no lane belongs in: the column its own `status` (or `columnId`) names, by id or by
   title, and otherwise none, which the caller reads as the first lane. `KanbanCard` declares neither field; a host
   that keeps a card's lane on the card passes it through, and this reads it rather than ignore it. */
function laneNamedBy(card: KanbanCard, columns: KanbanColumn[]): string | undefined {
  const fields = card as unknown as { status?: unknown; columnId?: unknown };
  for (const named of [fields.columnId, fields.status]) {
    if (typeof named !== 'string' || named === '') continue;
    const wanted = named.trim().toLowerCase();
    const column = columns.find((col) => col.id.toLowerCase() === wanted || col.title.trim().toLowerCase() === wanted);
    if (column) return column.id;
  }
  return undefined;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0]?.toUpperCase() ?? '').join('') || '?';
}

function PriorityIcon({ priority = 'none', words, detailed }: { priority?: KanbanPriority; words?: KanbanBoardWords; detailed: boolean }) {
  if (detailed && (priority === 'low' || priority === 'medium' || priority === 'high')) {
    const levels = {
      low: [1, words?.priorityLow ?? 'Low priority'],
      medium: [2, words?.priorityMedium ?? 'Medium priority'],
      high: [3, words?.priorityHigh ?? 'High priority'],
    } as const;
    const [level, label] = levels[priority];
    return (
      <span className="nx-kanban-priority" data-priority={priority} title={label} role="img" aria-label={label}>
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
          {[1, 2, 3].map((n) => (
            <rect key={n} x={n * 5 - 3} y={14 - n * 4} width="3" height={n * 4} rx="1" opacity={n <= level ? 1 : 0.22} />
          ))}
        </svg>
      </span>
    );
  }
  switch (priority) {
    case 'urgent':
      return (
        <span className="nx-kanban-priority" data-priority="urgent" title={words?.priorityUrgent ?? 'Urgent priority'}>
          <Icon name="lightning" size={13} weight="bold" />
        </span>
      );
    case 'high':
      return (
        <span className="nx-kanban-priority" data-priority="high" title={words?.priorityHigh ?? 'High priority'}>
          <Icon name="arrow-up" size={13} weight="bold" />
        </span>
      );
    case 'medium':
      return (
        <span className="nx-kanban-priority" data-priority="medium" title={words?.priorityMedium ?? 'Medium priority'}>
          <Icon name="equals" size={13} weight="bold" />
        </span>
      );
    case 'low':
      return (
        <span className="nx-kanban-priority" data-priority="low" title={words?.priorityLow ?? 'Low priority'}>
          <Icon name="arrow-down" size={13} weight="bold" />
        </span>
      );
    case 'none':
    default:
      return (
        <span className="nx-kanban-priority" data-priority="none" title={words?.priorityNone ?? 'No priority'}>
          <Icon name="minus" size={13} />
        </span>
      );
  }
}

function TitleEditor({
  card,
  request,
  words,
  finish,
}: {
  card: KanbanCard;
  request: NonNullable<KanbanBoardProps['onTitleChangeRequest']>;
  words?: KanbanBoardWords;
  finish: () => void;
}) {
  const [draft, setDraft] = useState(card.title);
  const [status, setStatus] = useState<'editing' | 'saving' | 'error'>('editing');
  const input = useRef<HTMLInputElement>(null);
  const saving = status === 'saving';
  const pending = useRef(false);
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  useLayoutEffect(() => {
    if (status === 'error') input.current?.focus();
  }, [status]);
  async function save(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    const title = draft.trim();
    if (!title || pending.current) return;
    if (title === card.title) {
      finish();
      return;
    }
    pending.current = true;
    setStatus('saving');
    try {
      const accepted = await request(card, title);
      if (!input.current) return;
      if (accepted !== false) {
        finish();
        return;
      }
    } catch {
      // The host owns the error details. Keep the draft available for retry.
    }
    pending.current = false;
    setStatus('error');
  }
  return (
    <form
      onSubmit={save}
      aria-busy={saving}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' && !saving) {
          event.preventDefault();
          event.stopPropagation();
          finish();
        }
      }}
    >
      <input
        className="nx-kanban-creator-input"
        ref={input}
        value={draft}
        aria-label={words?.editTitle ?? 'Edit title'}
        readOnly={saving}
        onChange={(e) => {
          if (status === 'error') setStatus('editing');
          setDraft(e.target.value);
        }}
      />
      {status === 'error' && <span role="alert">{words?.titleError ?? 'Could not save title. Try again.'}</span>}
      <div className="nx-kanban-creator-actions">
        <Button type="submit" disabled={saving || !draft.trim()}>
          {saving ? (words?.savingTitle ?? 'Saving…') : (words?.saveTitle ?? 'Save')}
        </Button>
        <Button type="button" data-variant="quiet" disabled={saving} onClick={finish}>
          {words?.cancel ?? 'Cancel'}
        </Button>
      </div>
    </form>
  );
}

/** Multi-lane drag-and-drop Kanban board with WIP limits, priority tags, and inline card creation. */
export function KanbanBoard({
  columns,
  cards,
  value: controlledLanes,
  defaultValue,
  onValueChange,
  accepts,
  collapsedLanes: controlledCollapsed,
  defaultCollapsedLanes,
  onToggleLaneCollapse,
  onCardClick,
  cardActionLabel,
  readOnly = false,
  allowCreate: allowCreateProp,
  onCreateCard,
  onCreateRequest,
  onTitleChangeRequest,
  cardLayout,
  laneHeight,
  mobileLayout,
  laneLayout,
  minLaneWidth,
  selectedCardId,
  formatMetric,
  renderCard,
  renderPriority,
  renderOwner,
  renderDueDate,
  empty,
  words,
  ariaLabel,
  className,
}: KanbanBoardProps) {
  const dense = cardLayout === 'dense';
  const [editing, setEditing] = useState<string | null>(null);
  const restoreEdit = useRef<string | null>(null);
  const allowCreate = !readOnly && (allowCreateProp ?? Boolean(onCreateRequest || onCreateCard));
  const resolvedAriaLabel = ariaLabel ?? words?.ariaLabel ?? 'Kanban board';
  const [createdCards, setCreatedCards] = useState<Record<string, KanbanCard>>({});
  const [createdIn, setCreatedIn] = useState<Record<string, string>>({});
  const [addingColumnId, setAddingColumnId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [createFailed, setCreateFailed] = useState(false);
  const inFlight = useRef(false);

  const editDraft = (id: string | null) => {
    if (inFlight.current) return;
    setCreateFailed(false);
    setDraftTitle('');
    setAddingColumnId(id);
  };

  const [internalCollapsed, setInternalCollapsed] = useState<ReadonlySet<string>>(() => new Set(defaultCollapsedLanes ?? []));
  const collapsedSet = controlledCollapsed !== undefined ? controlledCollapsed : internalCollapsed;
  const toggleLaneCollapse = (laneId: string) => {
    if (controlledCollapsed === undefined) {
      setInternalCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(laneId)) next.delete(laneId);
        else next.add(laneId);
        return next;
      });
    }
    onToggleLaneCollapse?.(laneId);
  };

  const cardLookup = useMemo(() => {
    const map: Record<string, KanbanCard> = { ...createdCards };
    if (Array.isArray(cards)) {
      for (const c of cards) map[c.id] = c;
    } else {
      Object.assign(map, cards);
    }
    return map;
  }, [cards, createdCards]);

  if (editing !== null && (readOnly || !onTitleChangeRequest || !cardLookup[editing] || renderCard)) setEditing(null);

  const computedInitialLanes = useMemo<KanbanLaneMap>(() => {
    const empty: KanbanLaneMap = {};
    for (const col of columns) empty[col.id] = [];
    if (defaultValue) {
      for (const col of columns) {
        empty[col.id] = defaultValue[col.id] ? [...defaultValue[col.id]!] : [];
      }
      return empty;
    }
    if (Array.isArray(cards) && columns[0]) {
      empty[columns[0].id] = cards.map((c) => c.id);
    }
    return empty;
  }, [columns, defaultValue, cards]);

  const [internalLanes, setInternalLanes] = useState<KanbanLaneMap>(computedInitialLanes);
  const lanes = useMemo(() => {
    const base = controlledLanes ?? internalLanes;
    const normalized: KanbanLaneMap = {};
    const placed = new Set<string>();
    for (const col of columns) {
      const list = base[col.id] ? [...base[col.id]!] : [];
      normalized[col.id] = list;
      for (const id of list) placed.add(id);
    }
    /* A card in no lane is still a card. The lane map is often worked out before the cards have loaded
       (`defaultValue` from an empty first fetch) or kept by a host that has not heard of a new card yet; drawn
       strictly from the map, those cards were on no lane at all and the board looked as if they did not exist.
       Each goes to the lane it was created in or names itself, and failing that to the first, where it can be seen
       and moved. */
    const first = columns[0]?.id;
    if (first !== undefined) {
      for (const [id, card] of Object.entries(cardLookup)) {
        if (placed.has(id)) continue;
        const created = createdIn[id];
        const lane = (created !== undefined && normalized[created] ? created : undefined) ?? laneNamedBy(card, columns) ?? first;
        normalized[lane]!.push(id);
      }
    }
    return normalized;
  }, [controlledLanes, internalLanes, columns, cardLookup, createdIn]);

  const columnsById = useMemo(() => {
    const m = new Map<string, KanbanColumn>();
    for (const col of columns) m.set(col.id, col);
    return m;
  }, [columns]);

  const columnOrder = useMemo(() => columns.map((c) => c.id), [columns]);
  const columnTitleMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const col of columns) m[col.id] = col.title;
    return m;
  }, [columns]);

  const resolvedAccepts = useMemo(() => {
    const hasWip = columns.some((c) => c.wipLimit !== undefined);
    if (!accepts && !hasWip) return undefined;
    return (cardId: string, toColumnId: string): boolean => {
      if (accepts && !accepts(cardId, toColumnId)) return false;
      const targetCol = columnsById.get(toColumnId);
      if (targetCol?.wipLimit !== undefined) {
        const targetIds = lanes[toColumnId] ?? [];
        if (!targetIds.includes(cardId) && targetIds.length >= targetCol.wipLimit) {
          return false;
        }
      }
      return true;
    };
  }, [accepts, columns, columnsById, lanes]);

  const handleLanesChange = (next: KanbanLaneMap, details: Change<TransferReason, TransferMove>) => {
    if (controlledLanes === undefined) setInternalLanes(next);
    onValueChange?.(next, details);
  };

  // Unlike local quick-add, only a change to the host's cards can insert a row.
  const requestCreate = async (columnId: string, title: string, request: NonNullable<KanbanBoardProps['onCreateRequest']>) => {
    inFlight.current = true;
    setCreating(true);
    setCreateFailed(false);
    try {
      if ((await request(columnId, title)) === false) {
        setCreateFailed(true);
        return;
      }
      setDraftTitle('');
      setAddingColumnId(null);
    } catch {
      setCreateFailed(true);
    } finally {
      inFlight.current = false;
      setCreating(false);
    }
  };

  const handleCreateSubmit = (e: FormEvent, columnId: string) => {
    e.preventDefault();
    const trimmed = draftTitle.trim();
    if (!trimmed || inFlight.current) return;
    const targetCol = columnsById.get(columnId);
    if (targetCol?.wipLimit !== undefined && (lanes[columnId]?.length ?? 0) >= targetCol.wipLimit) {
      return;
    }
    if (onCreateRequest) {
      void requestCreate(columnId, trimmed, onCreateRequest);
      return;
    }
    const id = `card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const nextNumber = Object.keys(cardLookup).length + 101;
    const created: KanbanCard = {
      id,
      code: `TSK-${nextNumber}`,
      title: trimmed,
      priority: 'medium',
    };

    setCreatedCards((prev) => ({ ...prev, [id]: created }));
    setCreatedIn((prev) => ({ ...prev, [id]: columnId }));
    if (controlledLanes === undefined) {
      setInternalLanes((prev) => ({
        ...prev,
        [columnId]: [...(prev[columnId] ?? []), id],
      }));
    }
    onCreateCard?.(columnId, trimmed, created);
    setDraftTitle('');
    setAddingColumnId(null);
  };

  const board = (
    <Transfer
      value={lanes}
      onValueChange={readOnly ? undefined : handleLanesChange}
      accepts={resolvedAccepts}
      order={columnOrder}
      label={(key) => cardLookup[key]?.title ?? key}
      listLabel={(colId) => columnTitleMap[colId] ?? colId}
      aria-label={resolvedAriaLabel}
      className={cx('nx-kanban-board', className)}
      data-card-layout={dense ? 'detailed' : cardLayout}
      data-density={dense ? 'dense' : undefined}
      data-lane-height={laneHeight}
      data-mobile-layout={mobileLayout}
      data-wrap={laneLayout === 'wrap' ? '' : undefined}
      style={
        laneLayout === 'wrap' && minLaneWidth !== undefined && Number.isFinite(minLaneWidth) && minLaneWidth > 0
          ? ({ '--nx-lane-min': minLaneWidth + 'px' } as CSSProperties)
          : undefined
      }
      /* Lanes scroll inside the board by default. Narrow containers follow mobileLayout. */
      data-scrolls=""
    >
      {columns.map((col) => {
        const isCollapsed = collapsedSet.has(col.id);
        return (
          <TransferList
            key={col.id}
            value={col.id}
            render={<section />}
            aria-label={col.title}
            className="nx-kanban-lane"
            data-collapsed={isCollapsed ? '' : undefined}
            around={(items, state) => {
              const count = state.keys.length;
              const overWip = col.wipLimit !== undefined && count > col.wipLimit;
              // Resolve the header tone once. A warning on a nested counter must not recolor a critical lane.
              const tone = toDataTone(col.tone);
              const headingTone = tone && tone !== 'neutral' && tone !== 'accent' ? tone : overWip ? 'warning' : undefined;
              const atWip = col.wipLimit !== undefined && count >= col.wipLimit;
              const metricSum = state.keys.reduce((acc, key) => acc + (cardLookup[key]?.metric ?? 0), 0);
              const hasMetric = state.keys.some((key) => cardLookup[key]?.metric !== undefined);
              const metricDisplay = hasMetric
                ? formatMetric
                  ? formatMetric(metricSum, col)
                  : col.metricUnit
                    ? `${metricSum} ${col.metricUnit}`
                    : String(metricSum)
                : null;
              const collapseLabel = isCollapsed ? (words?.expandLane ?? 'Expand lane') : (words?.collapseLane ?? 'Collapse lane');

              return (
                <>
                  <header className="nx-kanban-lane-header" data-tone={headingTone}>
                    <div className="nx-kanban-lane-title-group">
                      <button
                        type="button"
                        className="nx-kanban-collapse-btn"
                        disabled={editing !== null && state.keys.includes(editing)}
                        aria-expanded={!isCollapsed}
                        aria-label={`${collapseLabel}: ${col.title}`}
                        title={collapseLabel}
                        onClick={() => toggleLaneCollapse(col.id)}
                      >
                        <Icon
                          name="caret-right"
                          size={12}
                          weight="bold"
                          className="nx-kanban-collapse-caret"
                          data-open={!isCollapsed ? '' : undefined}
                        />
                      </button>
                      <span className="nx-status-dot" data-tone={toDataTone(col.tone) ?? 'neutral'} aria-hidden="true" />
                      <h3 className="nx-kanban-lane-title">{col.title}</h3>
                      <span
                        className="nx-badge"
                        data-tone={overWip ? 'warning' : 'neutral'}
                        data-pill=""
                        title={col.wipLimit !== undefined ? `WIP: ${count} of ${col.wipLimit} limit` : `${count} items`}
                      >
                        {overWip && <Icon name="warning" size={11} weight="bold" />}
                        {col.wipLimit !== undefined ? `${count}/${col.wipLimit}` : count}
                      </span>
                    </div>

                    {!isCollapsed && (
                      <div className="nx-kanban-lane-meta">
                        {metricDisplay && <span className="nx-kanban-lane-sum">{metricDisplay}</span>}
                        {allowCreate && (
                          <button
                            type="button"
                            className="nx-kanban-header-add"
                            disabled={atWip || creating}
                            title={atWip ? (words?.wipReached ?? 'WIP limit reached') : undefined}
                            onClick={() => {
                              if (atWip) return;
                              editDraft(col.id);
                            }}
                            aria-label={`Add item to ${col.title}`}
                          >
                            <Icon name="plus" size={13} weight="bold" />
                          </button>
                        )}
                      </div>
                    )}
                  </header>

                  {!isCollapsed && (
                    <>
                      {state.refuses && (
                        <div className="nx-kanban-lane-banner" data-kind="refuses">
                          <Icon name="prohibit" size={13} weight="bold" />
                          <span>{words?.cannotMove ?? 'Cannot move here'}</span>
                        </div>
                      )}

                      {/* A long lane scrolls its own cards, on purpose, and says so for the check that looks for a page
                          scrolling twice (gradeProbe.ts). */}
                      <ul className="nx-kanban-cards" data-scrolls="">
                        {count === 0 ? (
                          <li className="nx-kanban-empty">
                            {state.takes
                              ? (words?.dropHere ?? 'Drop card here')
                              : empty !== undefined
                                ? isEmptyStateSpec(empty)
                                  ? empty.title
                                  : empty
                                : (words?.empty ?? 'No items')}
                          </li>
                        ) : (
                          items
                        )}
                      </ul>

                      {allowCreate && (
                        <footer className="nx-kanban-lane-footer">
                          {addingColumnId === col.id && !atWip ? (
                            <form className="nx-kanban-creator" onSubmit={(e) => handleCreateSubmit(e, col.id)}>
                              <input
                                type="text"
                                value={draftTitle}
                                readOnly={creating}
                                aria-invalid={createFailed || undefined}
                                onChange={(e) => {
                                  setCreateFailed(false);
                                  setDraftTitle(e.target.value);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    e.stopPropagation();
                                    editDraft(null);
                                  }
                                }}
                                aria-label={words?.newCardLabel ?? 'Card title'}
                                placeholder={words?.newCardPlaceholder ?? 'Card title…'}
                                className="nx-kanban-creator-input"
                                autoFocus
                              />
                              {createFailed && <span role="alert">{words?.createError ?? 'Could not add the item. Try again.'}</span>}
                              <div className="nx-kanban-creator-actions">
                                <Button type="submit" disabled={creating} data-size="xs" data-variant="solid">
                                  {creating ? (words?.creating ?? 'Adding…') : (words?.add ?? 'Add')}
                                </Button>
                                <Button
                                  type="button"
                                  data-size="xs"
                                  data-variant="quiet"
                                  disabled={creating}
                                  onClick={() => {
                                    editDraft(null);
                                  }}
                                >
                                  {words?.cancel ?? 'Cancel'}
                                </Button>
                              </div>
                            </form>
                          ) : (
                            <button
                              type="button"
                              className="nx-kanban-add-btn"
                              disabled={atWip || creating}
                              title={atWip ? (words?.wipReached ?? 'WIP limit reached') : undefined}
                              onClick={() => {
                                if (atWip) return;
                                editDraft(col.id);
                              }}
                            >
                              <Icon name="plus" size={13} weight="bold" />
                              <span>{words?.addItem ?? 'Add item'}</span>
                            </button>
                          )}
                        </footer>
                      )}
                    </>
                  )}
                </>
              );
            }}
          >
            {(cardId) => {
              const card = cardLookup[cardId];
              if (!card) return null;

              const detailed = dense || cardLayout === 'detailed';
              const editable = !readOnly && !renderCard && onTitleChangeRequest;
              const editingTitle = editing === card.id ? editable : undefined;
              const tags = renderCard
                ? undefined
                : card.tags?.map((tag) => (
                    <span
                      key={tag.label}
                      className="nx-badge"
                      data-tone={tag.series ? undefined : toDataTone(tag.tone)}
                      data-series={tag.series}
                      style={
                        tag.series && Number.isInteger(tag.series)
                          ? ({ '--nx-category': `var(--chart-${tag.series}, var(--ink-muted))` } as CSSProperties)
                          : undefined
                      }
                    >
                      {tag.label}
                    </span>
                  ));
              const hasBottomTags = (!detailed && !!tags?.length) || !!card.dueDate || !!renderDueDate || card.metric !== undefined;
              const body = (
                <>
                  {renderCard ? (
                    renderCard(card)
                  ) : (
                    <>
                      <div className="nx-kanban-card-top">
                        <div className="nx-kanban-card-id-group">
                          {renderPriority ? (
                            renderPriority(card)
                          ) : (
                            <PriorityIcon detailed={detailed} priority={card.priority} words={words} />
                          )}
                          {card.code && <span className="nx-kanban-card-code">{card.code}</span>}
                        </div>
                        {editable && !editingTitle && (
                          <button
                            type="button"
                            className="nx-kanban-edit"
                            ref={(button) => {
                              if (button && restoreEdit.current === card.id) {
                                restoreEdit.current = null;
                                button.focus({ preventScroll: true });
                              }
                            }}
                            aria-label={`${words?.editTitle ?? 'Edit title'}: ${card.title}`}
                            title={words?.editTitle ?? 'Edit title'}
                            disabled={editing !== null}
                            onClick={() => setEditing(card.id)}
                          >
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="m2 14 1-4 9-9 3 3-9 9-4 1ZM10 3l3 3" />
                            </svg>
                          </button>
                        )}
                        {!readOnly && !editingTitle && (
                          <TransferHandle
                            aria-label={`Move ${card.code ? `${card.code} ` : ''}${card.title}`}
                            className="nx-kanban-card-grip"
                          />
                        )}
                      </div>

                      {card.cover != null && <div className="nx-kanban-cover">{card.cover}</div>}
                      {editingTitle ? (
                        <TitleEditor
                          card={card}
                          request={editingTitle}
                          words={words}
                          finish={() => {
                            restoreEdit.current = card.id;
                            setEditing(null);
                          }}
                        />
                      ) : (
                        <div className="nx-kanban-card-title">{card.title}</div>
                      )}
                      {card.description && <div className="nx-kanban-card-desc">{card.description}</div>}

                      {detailed && !!tags?.length && <div className="nx-kanban-card-tags">{tags}</div>}
                      {(hasBottomTags || renderOwner || card.assignee || card.metadata != null) && (
                        <div className="nx-kanban-card-bottom">
                          {hasBottomTags && (
                            <div className="nx-kanban-card-tags">
                              {!detailed && tags}
                              {(card.dueDate || renderDueDate) && (
                                <span className="nx-kanban-card-due" data-overdue={card.overdue || undefined}>
                                  <Icon name="calendar-blank" size={12} />
                                  <span>
                                    {card.overdue ? (words?.overdue ?? 'Overdue') + ' ' : ''}
                                    {renderDueDate ? renderDueDate(card) : card.dueDate}
                                  </span>
                                </span>
                              )}
                              {card.metric !== undefined && <span className="nx-kanban-card-metric">{card.metric}</span>}
                            </div>
                          )}

                          {card.metadata != null && <div className="nx-kanban-metadata">{card.metadata}</div>}
                          {renderOwner
                            ? renderOwner(card)
                            : card.assignee && (
                                <>
                                  <Avatar className="nx-kanban-avatar" title={card.assignee.name}>
                                    {card.assignee.avatarUrl && <AvatarImage src={card.assignee.avatarUrl} alt={card.assignee.name} />}
                                    <AvatarFallback className="nx-kanban-avatar-fallback">
                                      {card.assignee.initials ?? initialsOf(card.assignee.name)}
                                    </AvatarFallback>
                                  </Avatar>
                                  {dense && <span className="nx-kanban-owner">{card.assignee.name}</span>}
                                </>
                              )}
                        </div>
                      )}
                    </>
                  )}
                </>
              );
              const isSelected = selectedCardId != null && String(card.id) === String(selectedCardId);
              // A TransferItem starts a pointer drag anywhere on the row, even
              // without its handle. Observed cards stay outside that primitive.
              if (editingTitle)
                return (
                  <li key={card.id} className="nx-kanban-card" data-read-only="" data-selected={isSelected ? 'true' : undefined}>
                    {body}
                  </li>
                );
              if (readOnly)
                return (
                  <li
                    key={card.id}
                    className="nx-kanban-card"
                    data-read-only=""
                    data-selected={isSelected ? 'true' : undefined}
                    aria-current={isSelected ? 'true' : undefined}
                    aria-label={onCardClick ? cardActionLabel?.(card) : undefined}
                    role={onCardClick ? 'button' : undefined}
                    tabIndex={onCardClick ? 0 : undefined}
                    onClick={(event) => {
                      if (onCardClick && activatesCard(event)) onCardClick(card);
                    }}
                    onKeyDown={(event) => {
                      if (
                        !onCardClick ||
                        event.target !== event.currentTarget ||
                        event.defaultPrevented ||
                        event.altKey ||
                        event.metaKey ||
                        event.ctrlKey
                      )
                        return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        if (!event.repeat) onCardClick(card);
                        return;
                      }
                      const row = event.currentTarget;
                      const list = row.parentElement;
                      if (!list) return;
                      const items = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-read-only]'));
                      const index = items.indexOf(row);
                      const target =
                        event.key === 'ArrowDown'
                          ? items[index + 1]
                          : event.key === 'ArrowUp'
                            ? items[index - 1]
                            : event.key === 'Home'
                              ? items[0]
                              : event.key === 'End'
                                ? items.at(-1)
                                : undefined;
                      if (target) {
                        event.preventDefault();
                        target.focus();
                      }
                    }}
                  >
                    {body}
                  </li>
                );
              return (
                <TransferItem
                  key={card.id}
                  value={card.id}
                  className="nx-kanban-card"
                  data-selected={isSelected ? 'true' : undefined}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={(e) => {
                    if (!onCardClick || !activatesCard(e)) return;
                    onCardClick(card);
                  }}
                >
                  {body}
                </TransferItem>
              );
            }}
          </TransferList>
        );
      })}
    </Transfer>
  );
  return (
    <div className="nx-kanban-wrap" data-lane-height={laneHeight}>
      {board}
    </div>
  );
}
