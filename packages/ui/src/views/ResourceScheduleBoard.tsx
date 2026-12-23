/** Multi-column resource time-grid schedule board with live now-line, open-gap slots, optimistic moves, and buffered date navigation. */
'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { Icon } from '../Icon.js';
import { cx, toDataTone, type Tone } from '../internal/cx.js';
import { Button } from '../primitives/actions.js';
import { ToneMark } from '../primitives/ergonomics.js';

/** Resource column definition for `ResourceScheduleBoard`. */
export interface ScheduleBoardResource {
  id: string;
  label: string;
  subtitle?: string;
  tone?: Tone;
}

/** Scheduled block placed in a `ResourceScheduleBoard` column. */
export interface ScheduleBoardEvent<T = unknown> {
  id: string;
  resourceId: string;
  title: string;
  subtitle?: string;
  /** Start time in minutes since midnight (0–1440). */
  startMinute: number;
  /** End time in minutes since midnight (must exceed `startMinute`). */
  endMinute: number;
  tone?: Tone;
  statusLabel?: string;
  locked?: boolean;
  data?: T;
}

/** Open gap slot computed between scheduled events on a resource column. */
export interface ScheduleBoardOpenSlot {
  resourceId: string;
  startMinute: number;
  endMinute: number;
}

/** Move payload delivered to `onEventMove`. */
export interface ScheduleBoardMove<T = unknown> {
  event: ScheduleBoardEvent<T>;
  toResourceId: string;
  toStartMinute: number;
  toEndMinute: number;
}

/** Localized strings for `ResourceScheduleBoard`. */
export interface ResourceScheduleBoardWords {
  previousDay?: string;
  nextDay?: string;
  today?: string;
  dateLabel?: string;
  openSlotLabel?: string;
  nowLabel?: string;
}

/** Props for the `ResourceScheduleBoard` composite view. */
export interface ResourceScheduleBoardProps<T = unknown> {
  resources: ReadonlyArray<ScheduleBoardResource>;
  events: ReadonlyArray<ScheduleBoardEvent<T>>;
  /** Active ISO calendar date (`YYYY-MM-DD`). */
  date: string;
  onDateChange?: (isoDate: string) => void;
  /** Earliest visible minute since midnight (default 480 = 08:00). */
  startMinute?: number;
  /** Latest visible minute since midnight (default 1080 = 18:00). */
  endMinute?: number;
  /** Grid tick interval in minutes (default 30). */
  stepMinutes?: number;
  /** Minimum gap duration in minutes rendered as a clickable open-gap slot (default `stepMinutes`). */
  minOpenSlotMinutes?: number;
  /** Explicit current-time minute for the live "now" indicator; omit to use the wall clock. */
  nowMinute?: number | null;
  showNowLine?: boolean;
  onEventClick?: (event: ScheduleBoardEvent<T>) => void;
  onOpenSlotClick?: (slot: ScheduleBoardOpenSlot) => void;
  /** Optimistic move handler; rejecting the returned Promise automatically reverts the optimistic move. */
  onEventMove?: (move: ScheduleBoardMove<T>) => void | Promise<unknown>;
  renderEvent?: (event: ScheduleBoardEvent<T>) => ReactNode;
  headerActions?: ReactNode;
  ariaLabel?: string;
  words?: ResourceScheduleBoardWords;
  framed?: boolean;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatMinuteLabel(minute: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.floor(minute)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  if (!ISO_DATE_RE.test(iso)) return iso;
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function todayIsoDate(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function computeOpenSlots(
  resourceId: string,
  columnEvents: ReadonlyArray<ScheduleBoardEvent<unknown>>,
  startMinute: number,
  endMinute: number,
  minGap: number,
): ScheduleBoardOpenSlot[] {
  const sorted = [...columnEvents]
    .filter((e) => e.endMinute > startMinute && e.startMinute < endMinute)
    .sort((a, b) => a.startMinute - b.startMinute);

  const slots: ScheduleBoardOpenSlot[] = [];
  let cursor = startMinute;
  for (const ev of sorted) {
    const start = Math.max(startMinute, ev.startMinute);
    if (start - cursor >= minGap) {
      slots.push({ resourceId, startMinute: cursor, endMinute: start });
    }
    cursor = Math.max(cursor, Math.min(endMinute, ev.endMinute));
  }
  if (endMinute - cursor >= minGap) {
    slots.push({ resourceId, startMinute: cursor, endMinute });
  }
  return slots;
}

/** Multi-column resource time-grid schedule board with live now-line, open-gap slots, optimistic moves, and buffered date input. */
export function ResourceScheduleBoard<T = unknown>({
  resources,
  events,
  date,
  onDateChange,
  startMinute = 480,
  endMinute = 1080,
  stepMinutes = 30,
  minOpenSlotMinutes,
  nowMinute,
  showNowLine = true,
  onEventClick,
  onOpenSlotClick,
  onEventMove,
  renderEvent,
  headerActions,
  ariaLabel = 'Resource schedule board',
  words,
  framed = true,
  className,
  ref,
}: ResourceScheduleBoardProps<T>) {
  const safeStep = Math.max(5, Math.min(120, Math.floor(stepMinutes)));
  const safeStart = Math.max(0, Math.min(1435, Math.floor(startMinute)));
  const safeEnd = Math.max(safeStart + safeStep, Math.min(1440, Math.floor(endMinute)));
  const totalMinutes = safeEnd - safeStart;
  const minGap = minOpenSlotMinutes ?? safeStep;

  /* Buffered date input: typing partial dates never emits invalid queries until blur/Enter or a valid ISO date. */
  const [dateDraft, setDateDraft] = useState(date);
  useEffect(() => {
    setDateDraft(date);
  }, [date]);

  const commitDate = useCallback(
    (candidate: string) => {
      const trimmed = candidate.trim();
      if (ISO_DATE_RE.test(trimmed)) {
        setDateDraft(trimmed);
        if (trimmed !== date) onDateChange?.(trimmed);
      } else {
        setDateDraft(date);
      }
    },
    [date, onDateChange],
  );

  /* Live wall-clock minute for the "now" indicator when nowMinute is not passed explicitly. */
  const [clockMinute, setClockMinute] = useState<number>(() => {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  });
  useEffect(() => {
    if (!showNowLine || nowMinute !== undefined) return;
    const timer = window.setInterval(() => {
      const d = new Date();
      setClockMinute(d.getHours() * 60 + d.getMinutes());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [showNowLine, nowMinute]);

  const effectiveNow = showNowLine ? (nowMinute !== undefined ? nowMinute : clockMinute) : null;
  const nowPct =
    effectiveNow !== null && effectiveNow >= safeStart && effectiveNow <= safeEnd
      ? ((effectiveNow - safeStart) / totalMinutes) * 100
      : null;

  /* Optimistic move overrides keyed by event id; cleared once confirmed or rolled back on rejection. */
  const [optimisticMoves, setOptimisticMoves] = useState<Record<string, { resourceId: string; startMinute: number; endMinute: number }>>(
    {},
  );
  /* Each event's newest move: one answered late does not take down the placement of the one made after it. */
  const newestMove = useRef(new Map<string, symbol>());
  const [draggingId, setDraggingId] = useState<string | null>(null);

  const displayedEvents = useMemo(
    () =>
      events.map((ev) => {
        const override = optimisticMoves[ev.id];
        return override ? { ...ev, ...override } : ev;
      }),
    [events, optimisticMoves],
  );

  const runMove = useCallback(
    async (event: ScheduleBoardEvent<T>, toResourceId: string, toStartMinute: number) => {
      if (!onEventMove || event.locked) return;
      const duration = Math.max(safeStep, event.endMinute - event.startMinute);
      const clampedStart = Math.max(safeStart, Math.min(safeEnd - duration, toStartMinute));
      const clampedEnd = clampedStart + duration;
      if (toResourceId === event.resourceId && clampedStart === event.startMinute && clampedEnd === event.endMinute) {
        return;
      }

      const mine = Symbol();
      newestMove.current.set(event.id, mine);
      setOptimisticMoves((prev) => ({
        ...prev,
        [event.id]: { resourceId: toResourceId, startMinute: clampedStart, endMinute: clampedEnd },
      }));

      try {
        await onEventMove({
          event,
          toResourceId,
          toStartMinute: clampedStart,
          toEndMinute: clampedEnd,
        });
      } catch {
        /* Refused: the placement comes down as it does for one taken, and the event stands where the host has it. */
      }
      if (newestMove.current.get(event.id) !== mine) return;
      newestMove.current.delete(event.id);
      setOptimisticMoves((prev) => {
        const next = { ...prev };
        delete next[event.id];
        return next;
      });
    },
    [onEventMove, safeStart, safeEnd, safeStep],
  );

  const ticks = useMemo(() => {
    const out: number[] = [];
    for (let m = safeStart; m < safeEnd; m += safeStep) {
      out.push(m);
    }
    return out;
  }, [safeStart, safeEnd, safeStep]);

  const eventsByResource = useMemo(() => {
    const map = new Map<string, ScheduleBoardEvent<T>[]>();
    for (const res of resources) map.set(res.id, []);
    for (const ev of displayedEvents) {
      const list = map.get(ev.resourceId);
      if (list) list.push(ev);
    }
    return map;
  }, [resources, displayedEvents]);

  const handleDropOnSlot = (e: DragEvent<HTMLElement>, resourceId: string, startMin: number) => {
    e.preventDefault();
    const eventId = e.dataTransfer?.getData('text/plain') || draggingId;
    setDraggingId(null);
    if (!eventId) return;
    const found = displayedEvents.find((ev) => ev.id === eventId);
    if (found) void runMove(found, resourceId, startMin);
  };

  const handleEventKeyDown = (e: KeyboardEvent<HTMLElement>, ev: ScheduleBoardEvent<T>, colIdx: number) => {
    if (!onEventMove || ev.locked) return;
    if (e.altKey && e.key === 'ArrowDown') {
      e.preventDefault();
      void runMove(ev, ev.resourceId, ev.startMinute + safeStep);
    } else if (e.altKey && e.key === 'ArrowUp') {
      e.preventDefault();
      void runMove(ev, ev.resourceId, ev.startMinute - safeStep);
    } else if (e.altKey && e.key === 'ArrowRight' && colIdx + 1 < resources.length) {
      e.preventDefault();
      void runMove(ev, resources[colIdx + 1].id, ev.startMinute);
    } else if (e.altKey && e.key === 'ArrowLeft' && colIdx - 1 >= 0) {
      e.preventDefault();
      void runMove(ev, resources[colIdx - 1].id, ev.startMinute);
    }
  };

  const prevLabel = words?.previousDay ?? 'Previous day';
  const nextLabel = words?.nextDay ?? 'Next day';
  const todayLabel = words?.today ?? 'Today';
  const dateLabel = words?.dateLabel ?? 'Schedule date';
  const openSlotLabel = words?.openSlotLabel ?? 'Open slot';
  const nowLabel = words?.nowLabel ?? 'Current time';

  return (
    <section ref={ref} aria-label={ariaLabel} data-framed={framed ? '' : undefined} className={cx('nx-schedule-board', className)}>
      <header className="nx-schedule-toolbar">
        <div className="nx-schedule-date-nav">
          {onDateChange ? (
            <>
              <Button type="button" size="sm" variant="outline" ariaLabel={prevLabel} onClick={() => onDateChange(shiftIsoDate(date, -1))}>
                <Icon name="caret-left" size={14} weight="bold" />
              </Button>
              <input
                type="date"
                aria-label={dateLabel}
                value={dateDraft}
                onChange={(e) => setDateDraft(e.target.value)}
                onBlur={(e) => commitDate(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitDate(e.currentTarget.value);
                  } else if (e.key === 'Escape') {
                    setDateDraft(date);
                  }
                }}
                className="nx-schedule-date-input nx-focusable"
              />
              <Button type="button" size="sm" variant="outline" ariaLabel={nextLabel} onClick={() => onDateChange(shiftIsoDate(date, 1))}>
                <Icon name="caret-right" size={14} weight="bold" />
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => onDateChange(todayIsoDate())}>
                {todayLabel}
              </Button>
            </>
          ) : (
            <span className="nx-schedule-date-static">{date}</span>
          )}
        </div>
        {headerActions ? <div className="nx-schedule-actions">{headerActions}</div> : null}
      </header>

      <div className="nx-schedule-grid" role="grid" aria-label={ariaLabel}>
        {/* Time ruler column */}
        <div className="nx-schedule-ruler" aria-hidden="true">
          <div className="nx-schedule-col-head nx-schedule-ruler-head" />
          <div className="nx-schedule-ruler-body">
            {ticks.map((minute) => {
              const topPct = ((minute - safeStart) / totalMinutes) * 100;
              return (
                <div key={minute} className="nx-schedule-tick" style={{ top: `${topPct}%` }}>
                  {formatMinuteLabel(minute)}
                </div>
              );
            })}
          </div>
        </div>

        {/* Resource columns */}
        <div className="nx-schedule-columns">
          {resources.map((res, colIdx) => {
            const colEvents = eventsByResource.get(res.id) ?? [];
            const openSlots = computeOpenSlots(res.id, colEvents, safeStart, safeEnd, minGap);
            return (
              <div key={res.id} role="columnheader" data-resource-id={res.id} className="nx-schedule-column">
                <div className="nx-schedule-col-head">
                  <div className="nx-schedule-col-title">
                    {res.tone ? <ToneMark tone={res.tone} size="sm" /> : null}
                    <span>{res.label}</span>
                  </div>
                  {res.subtitle ? <div className="nx-schedule-col-sub">{res.subtitle}</div> : null}
                </div>

                <div className="nx-schedule-track" onDragOver={onEventMove ? (e) => e.preventDefault() : undefined}>
                  {/* Tick drop zones */}
                  {ticks.map((minute) => {
                    const topPct = ((minute - safeStart) / totalMinutes) * 100;
                    const heightPct = (safeStep / totalMinutes) * 100;
                    return (
                      <div
                        key={minute}
                        data-tick-minute={minute}
                        className="nx-schedule-grid-slot"
                        style={{ top: `${topPct}%`, height: `${heightPct}%` }}
                        onDragOver={onEventMove ? (e) => e.preventDefault() : undefined}
                        onDrop={onEventMove ? (e) => handleDropOnSlot(e, res.id, minute) : undefined}
                      />
                    );
                  })}

                  {/* Open gap slots */}
                  {onOpenSlotClick
                    ? openSlots.map((slot) => {
                        const topPct = ((slot.startMinute - safeStart) / totalMinutes) * 100;
                        const heightPct = ((slot.endMinute - slot.startMinute) / totalMinutes) * 100;
                        const rangeLabel = `${formatMinuteLabel(slot.startMinute)}–${formatMinuteLabel(slot.endMinute)}`;
                        return (
                          <button
                            key={`${slot.startMinute}-${slot.endMinute}`}
                            type="button"
                            data-open-slot={`${slot.startMinute}-${slot.endMinute}`}
                            aria-label={`${openSlotLabel} ${res.label} ${rangeLabel}`}
                            className="nx-schedule-open-slot nx-focusable"
                            style={{ top: `${topPct}%`, height: `${heightPct}%` }}
                            onClick={() => onOpenSlotClick(slot)}
                            onDragOver={onEventMove ? (e) => e.preventDefault() : undefined}
                            onDrop={onEventMove ? (e) => handleDropOnSlot(e, res.id, slot.startMinute) : undefined}
                          >
                            <span className="nx-schedule-open-slot-text">{rangeLabel}</span>
                          </button>
                        );
                      })
                    : null}

                  {/* Live "now" indicator */}
                  {nowPct !== null ? (
                    <div
                      role="presentation"
                      data-now-line=""
                      aria-label={nowLabel}
                      className="nx-schedule-now-line"
                      style={{ top: `${nowPct}%` }}
                    />
                  ) : null}

                  {/* Scheduled event blocks */}
                  {colEvents.map((ev) => {
                    const clippedStart = Math.max(safeStart, ev.startMinute);
                    const clippedEnd = Math.min(safeEnd, ev.endMinute);
                    if (clippedEnd <= clippedStart) return null;
                    const topPct = ((clippedStart - safeStart) / totalMinutes) * 100;
                    const heightPct = ((clippedEnd - clippedStart) / totalMinutes) * 100;
                    const isOptimistic = Boolean(optimisticMoves[ev.id]);
                    const draggable = Boolean(onEventMove && !ev.locked);
                    return (
                      <button
                        key={ev.id}
                        type="button"
                        draggable={draggable}
                        data-event-id={ev.id}
                        data-tone={toDataTone(ev.tone as string | undefined) ?? 'info'}
                        data-optimistic={isOptimistic ? '' : undefined}
                        className="nx-schedule-event nx-focusable"
                        style={{ top: `${topPct}%`, height: `${heightPct}%` }}
                        onClick={() => onEventClick?.(ev)}
                        onKeyDown={(e) => handleEventKeyDown(e, ev, colIdx)}
                        onDragStart={
                          draggable
                            ? (e) => {
                                setDraggingId(ev.id);
                                e.dataTransfer?.setData('text/plain', ev.id);
                              }
                            : undefined
                        }
                        onDragEnd={() => setDraggingId(null)}
                      >
                        {renderEvent ? (
                          renderEvent(ev)
                        ) : (
                          <>
                            <span className="nx-schedule-event-time">
                              {formatMinuteLabel(ev.startMinute)}–{formatMinuteLabel(ev.endMinute)}
                            </span>
                            <span className="nx-schedule-event-title">{ev.title}</span>
                            {ev.subtitle ? <span className="nx-schedule-event-sub">{ev.subtitle}</span> : null}
                          </>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
