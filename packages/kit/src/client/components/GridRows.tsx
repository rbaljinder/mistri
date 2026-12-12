/**
 * Row and grouped-header renderers for `Grid.tsx`.
 */
import { memo, useContext, type ReactNode } from 'react';
import { columnDisplay, keyOf } from '../core.js';
import { opensRecord } from '../recordIntent.js';
import { SumsAway, TotalValue, type AwaySum } from './GridTotals.js';
import type { DisplayRule } from './valueModel.js';
import { dueOpen } from './dueOpen.js';
import { formatNumber } from '../locale.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { DetailRow } from './Nested.js';
import { Icon } from './Icon.js';
import { RowHostScope, RowTrailScope, type RowHostStore } from './RowHost.js';
import { AvatarPhotoContext } from './avatarPhotos.js';
import { Cell, foldedOf, keyName, leadOf, type CellColumn, type Row } from './GridCell.js';
import type { CellDraw } from './gridCellModel.js';
import type { GroupHead } from './Grid.js';

type RowHostRef = ReturnType<RowHostStore['ref']>;

type EditCellFn = (row: Row, column: string, draw: CellDraw, label?: unknown) => ReactNode | undefined;
type AdornCellFn = (row: Row, column: string) => ReactNode | undefined;

/**
 * A group's head (a list view's `group`): a hairline row, not a box, that says the value, how many rows it holds and,
 * under each `totals` column, its subtotal — the breakdown's figures, so a group a page divides is counted whole. The
 * value is a button that folds the group's rows away and opens them again.
 */
export function GroupHeadRow({
  head,
  hostRef,
  folded,
  onToggle,
  slot,
  trail,
  columns,
  away,
  table,
}: {
  head: GroupHead;
  /** The head's leading cell is a host as a row's is, under the group's key (`groupHostKey`): a selection puts its
      "all in this group" box there. */
  hostRef: (element: HTMLElement | null) => (() => void) | undefined;
  folded: boolean;
  onToggle: () => void;
  slot: boolean;
  trail: boolean;
  columns: string[];
  /** The totalled columns folded under the row's name: their subtotals are said beside the count. */
  away: readonly AwaySum[];
  table: TableMeta | undefined;
}) {
  const sums = head.sums ?? {};
  /* The value spans the columns before the first subtotal, so each figure stands under the column it sums. */
  const first = columns.findIndex((name) => Object.hasOwn(sums, name));
  const lead = first < 0 ? columns.length : Math.max(1, first);
  return (
    <tr className={`grid-group-head${folded ? ' is-folded' : ''}`}>
      {slot && <td className="expander-cell row-host" ref={hostRef} />}
      <td colSpan={lead} className="grid-group-cell">
        <button type="button" className="grid-group-toggle" aria-expanded={!folded} onClick={onToggle}>
          <Icon name={folded ? 'caret-right' : 'caret-down'} size={14} className="grid-group-caret" />
          <span className="grid-group-name">{head.label}</span>
          {head.count !== undefined && <span className="grid-group-count">{formatNumber(head.count)}</span>}
          {head.sums && away.length > 0 && (
            <span>
              <SumsAway sums={sums} away={away} table={table} />
            </span>
          )}
        </button>
      </td>
      {columns.slice(lead).map((name) =>
        Object.hasOwn(sums, name) ? (
          <td key={name} className="align-right num grid-group-sum">
            <TotalValue value={sums[name]} display={columnDisplay(table?.id, name) as DisplayRule | null} />
          </td>
        ) : (
          <td key={name} />
        ),
      )}
      {trail && <td />}
    </tr>
  );
}

/**
 * One row, and its detail row when it is open. The leading cell, when the
 * grid draws one, is the row's host: React never gives it children of its
 * own, so what a decoration portals there is left alone by every repaint.
 */
export const GridRow = memo(function GridRow({
  index,
  rowKey,
  slot,
  hostRef,
  trail = false,
  trailRef,
  record,
  navigable,
  opensPage = false,
  onOpen,
  open,
  current = false,
  changed,
  table,
  colSpan,
  columns,
  editCell,
  adornCell,
  gridComponent,
}: {
  index: number;
  rowKey: string | null;
  slot: boolean;
  hostRef?: RowHostRef;
  trail?: boolean;
  trailRef?: RowHostRef;
  record: Row;
  navigable: boolean;
  onOpen: (row: Row) => void;
  open: boolean;
  /** The row opens its record (not a caller's own click): a press on it begins reading the record's page (recordCompose.ts). */
  opensPage?: boolean;
  /** The record shown beside the list (a split's detail). */
  current?: boolean;
  /** Another person's change to this row, just announced: which of two tints it wears. */
  changed?: 1 | 2;
  table: TableMeta | undefined;
  colSpan: number;
  columns: CellColumn[];
  editCell?: EditCellFn;
  adornCell?: AdornCellFn;
  gridComponent: typeof import('./Grid.js').Grid;
}) {
  const photoOf = useContext(AvatarPhotoContext);
  /* A click inside a dialog one of its cells opened reaches the row through
     React's tree, not the page's: only a click on the row opens it. */
  const row = (
    <tr
      className={
        `${navigable ? 'clickable' : ''}${open ? ' expanded' : ''}${current ? ' is-current' : ''}${changed ? ` row-changed-${changed}` : ''}`.trim() ||
        undefined
      }
      aria-current={current ? 'true' : undefined}
      data-row={index}
      data-row-key={rowKey ?? undefined}
      data-opens={opensPage && table ? opensRecord(table.id, keyOf(table, record)) : undefined}
      onClick={
        navigable
          ? (e) => {
              if (e.currentTarget.contains(e.target as Node)) onOpen(record);
            }
          : undefined
      }
    >
      {slot && <td className="expander-cell row-host" ref={hostRef} />}
      {columns.map((column) => (
        <Cell
          key={column.name}
          meta={column.meta}
          plan={column.plan}
          value={column.named ? keyName(column.named, record[column.name]) : record[column.name]}
          label={column.label ? record[column.label] : undefined}
          display={column.display}
          pin={column.pin}
          edge={column.edge}
          more={column.more ? foldedOf(column.more, record) : undefined}
          sub={column.subtitle && Object.hasOwn(record, column.subtitle) ? record[column.subtitle] : undefined}
          currency={column.currency ? record[column.currency] : undefined}
          open={(column.display as DisplayRule | null)?.format === 'relative' && dueOpen(table?.id, column.name, record) ? true : undefined}
          lead={leadOf(column, record)}
          name={column.name}
          editCell={editCell}
          adornCell={adornCell}
          record={editCell || adornCell ? record : undefined}
          photo={column.photoOwner ? photoOf(column.name, record[column.photoOwner]) : undefined}
          row={column.display?.component ? record : undefined}
          table={table?.id}
        />
      ))}
      {trail && <td className="row-trail" ref={trailRef} />}
    </tr>
  );
  if (!open || !table) return row;
  return (
    <>
      {row}
      {/* Its grids publish nowhere: a presentation decorating this grid must
          never find a nested row under one of its keys. */}
      <RowHostScope store={null}>
        <RowTrailScope store={null}>
          <DetailRow table={table} row={record} colSpan={colSpan} grid={gridComponent} />
        </RowTrailScope>
      </RowHostScope>
    </>
  );
});
