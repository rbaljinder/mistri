/**
 * Column header cell renderer (sort, reorder, filter menu, and drag/keyboard resizer) for `Grid.tsx`.
 */
import type { MutableRefObject, ReactNode } from 'react';
import { currentEntry, viewportScale } from '../core.js';
import { sortDirection } from '../clauses.js';
import { sortableFromHeader } from '../columns.js';
import { openFilterMenu, sortBy } from '../thmenu.js';
import { AppColumnMenuButton, type useAppColumnMenu } from './AppColumnMenu.js';
import type { ColumnMeta, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { clampColumnWidth, columnResizeStep, MIN_COLUMN_WIDTH } from './gridArrange.js';
import { Icon } from './Icon.js';
import { say } from '../copy/lists/components/GridHeaderCell.js';
import type { Plan, Row } from './GridCell.js';

const REFERENCE_MARK = '→';

export interface ResizeDragState {
  name: string;
  startX: number;
  startWidth: number;
  hadOverride: boolean;
  prevWidth: number | undefined;
  seed: Record<string, number> | null;
  seeded: boolean;
}

interface GridHeaderCellProps {
  name: string;
  index: number;
  ordered: string[];
  meta: ColumnMeta | undefined;
  plan: Plan;
  headLabel: string;
  table: TableMeta | undefined;
  rows: Row[];
  query: string;
  implicitOrder: ReadonlyArray<{ column: string; direction: 'asc' | 'desc' }> | undefined;
  language: boolean;
  interactive: boolean;
  inApp: boolean;
  sizing: 'fit' | 'scroll' | undefined;
  colWidths: readonly number[];
  columnWidths: Readonly<Record<string, number>>;
  floors: Readonly<Record<string, number>>;
  hasWidthOverrides: boolean;
  hasCustomArrangement: boolean;
  pin: number | undefined;
  lastPinned: string | undefined;
  trailing: boolean;
  droppedBadge: ReactNode;
  appMenu: ReturnType<typeof useAppColumnMenu>;
  referenceLabels: Readonly<Record<string, string>> | undefined;
  resizeDrag: MutableRefObject<ResizeDragState | null>;
  canMove: (name: string, dir: 'left' | 'right') => boolean;
  stepColumn: (name: string, dir: 'left' | 'right') => void;
  resetArrangement: () => void;
  measureDrawn: (anchor: HTMLElement) => Record<string, number> | null;
  setColumnWidth: (name: string, width: number) => void;
  setColumnWidths: (next: Record<string, number> | ((current: Record<string, number>) => Record<string, number>)) => void;
  resetColumnWidth: (name: string) => void;
}

export function GridHeaderCell({
  name,
  index,
  ordered,
  meta,
  plan,
  headLabel,
  table,
  rows,
  query,
  implicitOrder,
  language,
  interactive,
  inApp,
  sizing,
  colWidths,
  columnWidths,
  floors,
  hasWidthOverrides,
  hasCustomArrangement,
  pin,
  lastPinned,
  trailing,
  droppedBadge,
  appMenu,
  referenceLabels,
  resizeDrag,
  canMove,
  stepColumn,
  resetArrangement,
  measureDrawn,
  setColumnWidth,
  setColumnWidths,
  resetColumnWidth,
}: GridHeaderCellProps) {
  const appliedWidth = sizing === 'fit' ? colWidths[index] : columnWidths[name];
  const sortable = table
    ? table.sortable
      ? table.sortable.includes(name)
      : !table.indexed || table.indexed.includes(name) || sortableFromHeader(table)
    : false;
  const explicit = language ? (sortDirection(query, name) as 'asc' | 'desc' | null) : null;
  const implied = !explicit && implicitOrder ? (implicitOrder.find((o) => o.column === name)?.direction ?? null) : null;
  const sorted = explicit ?? implied;

  return (
    <th
      scope="col"
      className={`align-${plan.align}${explicit ? ' sorted' : ''}${implied ? ' sorted-default' : ''}${pin !== undefined ? ` pinned${name === lastPinned ? ' pinned-edge' : ''}` : ''}`}
      style={pin !== undefined ? { left: `${pin}px` } : undefined}
      data-col={name}
      onKeyDown={(e) => {
        if (!interactive) return;
        if (e.altKey && e.key === '0' && hasCustomArrangement) {
          e.preventDefault();
          resetArrangement();
          return;
        }
        if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'Home' || e.key === 'End')) {
          const buttons = [...(e.currentTarget.closest('thead')?.querySelectorAll<HTMLElement>('th[data-col] .th-sort') ?? [])];
          if (buttons.length > 1) {
            e.preventDefault();
            (e.key === 'Home' ? buttons[0] : buttons[buttons.length - 1])?.focus();
          }
          return;
        }
        if (e.defaultPrevented || e.ctrlKey || e.metaKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
        const forward = (e.key === 'ArrowRight') !== (e.currentTarget.closest('[dir]')?.getAttribute('dir') === 'rtl');
        if (!e.altKey) {
          if (!(e.target as HTMLElement).closest('.th-sort')) return;
          const adjacent = forward ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
          const button = adjacent?.querySelector<HTMLElement>('.th-sort');
          if (button) {
            e.preventDefault();
            button.focus();
          }
          return;
        }
        e.preventDefault();
        stepColumn(name, forward ? 'right' : 'left');
      }}
      aria-sort={explicit ? (explicit === 'desc' ? 'descending' : 'ascending') : undefined}
      title={
        inApp
          ? implied
            ? say('defaultOrderRowsHaveToCome')
            : undefined
          : implied
            ? `${meta ? `${meta.type} · ` : ''}${say('defaultOrderRowsHaveToCome')}`
            : meta?.type
              ? `${meta.type}${meta.nullable ? '' : ' NOT NULL'}`
              : name
      }
    >
      <span className="th-controls">
        <button
          type="button"
          className={`th-sort${language && !sortable ? ' not-sortable' : ''}`}
          aria-disabled={!language || !sortable}
          title={
            !language
              ? say(inApp ? 'notSortableHere' : 'sortingAResultLike', {
                  name: inApp ? headLabel : name,
                })
              : sortable
                ? say('sortBy', { name: inApp ? headLabel : name })
                : table?.sortable
                  ? say('theApiDocumentsNoSort', { name: inApp ? headLabel : name })
                  : say(inApp ? 'isNotIndexedSortingInApp' : 'isNotIndexedSorting', { name: inApp ? headLabel : name })
          }
          onClick={(e) => {
            if (!language || !sortable) return;
            if (e.shiftKey) sortBy(name, sortDirection(currentEntry()?.query ?? '', name) === 'asc' ? 'desc' : 'asc', true);
            else sortBy(name);
          }}
        >
          <span className="th-label">{headLabel}</span>
          {meta?.primaryKey && <span className="pk">{say('common.key')}</span>}
          {meta?.references && !inApp && <span className="fk">{REFERENCE_MARK}</span>}
          {sorted && <Icon name="arrow-up" size={12} className={sorted === 'desc' ? 'th-arrow is-desc' : 'th-arrow'} />}
        </button>
        {interactive && (
          <span className="th-moves">
            <button
              type="button"
              className="th-move th-move-left"
              tabIndex={-1}
              disabled={!canMove(name, 'left')}
              title={say('moveColumnLeft', { name: headLabel })}
              aria-label={say('moveColumnLeft', { name: headLabel })}
              onClick={(e) => {
                e.stopPropagation();
                stepColumn(name, 'left');
              }}
            />
            <button
              type="button"
              className="th-move th-move-right"
              tabIndex={-1}
              disabled={!canMove(name, 'right')}
              title={say('moveColumnRight', { name: headLabel })}
              aria-label={say('moveColumnRight', { name: headLabel })}
              onClick={(e) => {
                e.stopPropagation();
                stepColumn(name, 'right');
              }}
            />
          </span>
        )}
        {language && appMenu && (
          <AppColumnMenuButton
            host={appMenu}
            name={name}
            label={headLabel}
            kind={plan.kind}
            meta={meta}
            sortable={sortable}
            current={sorted}
            columns={ordered}
            drawnBy={referenceLabels?.[name]}
          />
        )}
        {language && !appMenu && (!table?.filterable || table.filterable.includes(name)) && (
          <button
            type="button"
            className="th-filter"
            title={say('filterOn', { name })}
            aria-label={say('filterOn', { name })}
            onClick={(e) => {
              e.stopPropagation();
              openFilterMenu(e.currentTarget, meta, name, rows, plan);
            }}
          >
            <span className="th-filter-icon" aria-hidden="true" />
          </button>
        )}
        {!trailing && index === ordered.length - 1 && droppedBadge}
      </span>
      {interactive && (
        <span
          role="separator"
          aria-orientation="vertical"
          aria-label={say('resizeColumn', { name: headLabel })}
          title={say('resizeColumnHint', { name: headLabel })}
          tabIndex={0}
          className="th-resizer"
          {...(appliedWidth !== undefined ? { 'aria-valuenow': appliedWidth, 'aria-valuemin': MIN_COLUMN_WIDTH } : {})}
          onPointerDown={(e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            const seed = sizing !== 'fit' && !hasWidthOverrides ? measureDrawn(e.currentTarget) : null;
            resizeDrag.current = {
              name,
              startX: e.clientX,
              startWidth: seed?.[name] ?? appliedWidth ?? colWidths[index] ?? 0,
              hadOverride: name in columnWidths,
              prevWidth: columnWidths[name],
              seed,
              seeded: false,
            };
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              /* A renderer without capture still delivers the moves to the handle. */
            }
          }}
          onPointerMove={(e) => {
            const drag = resizeDrag.current;
            if (!drag || drag.name !== name) return;
            const width = drag.startWidth + (e.clientX - drag.startX) / viewportScale();
            if (drag.seed) {
              const seed = drag.seed;
              drag.seed = null;
              drag.seeded = true;
              setColumnWidths({ ...seed, [name]: clampColumnWidth(width, floors[name]) });
              return;
            }
            setColumnWidth(name, width);
          }}
          onPointerUp={() => {
            if (resizeDrag.current?.name === name) resizeDrag.current = null;
          }}
          onPointerCancel={() => {
            const drag = resizeDrag.current;
            if (drag?.name !== name) return;
            resizeDrag.current = null;
            if (drag.seeded) {
              setColumnWidths({});
              return;
            }
            setColumnWidths((current) => {
              const next = { ...current };
              if (drag.hadOverride && drag.prevWidth !== undefined) next[name] = drag.prevWidth;
              else delete next[name];
              return next;
            });
          }}
          onKeyDown={(e) => {
            if (e.altKey && e.key === 'Backspace') {
              e.preventDefault();
              resetColumnWidth(name);
              return;
            }
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            const seed = sizing !== 'fit' && !hasWidthOverrides ? measureDrawn(e.currentTarget) : null;
            const current = seed?.[name] ?? appliedWidth ?? colWidths[index] ?? 0;
            const width = current + (e.key === 'ArrowRight' ? 1 : -1) * columnResizeStep(e.shiftKey);
            if (seed) setColumnWidths({ ...seed, [name]: clampColumnWidth(width, floors[name]) });
            else setColumnWidth(name, width);
          }}
          onDoubleClick={() => resetColumnWidth(name)}
        />
      )}
    </th>
  );
}
