/**
 * The queue's selection on a grid: a checkbox in each row's leading cell —
 * the row host, so the grid is not told about it — one in the header row's
 * for every row at once, and the same bulk bar, the same keys and the same
 * per-record writes as a queue over the resource.
 */
import { useLayoutEffect, useRef, type ComponentProps } from 'react';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { AppAction } from '@mistriwork/engine/schema/model.js';
import { keyOf, rowLabel } from '../core.js';
import { shell } from '../shellMode.js';
import { bulkKey } from '../bulkActions.js';
import { resourceOf } from './appRooms.js';
import { RowDecoration, RowHeadDecoration } from './RowHost.js';
import { groupHostKey, type GridGroup } from './Grid.js';
import { useBulkSelection, type BulkRecord } from './useBulkSelection.js';
import { say } from '../copy/lists/components/GridSelection.js';

export function GridSelection({
  table,
  rows,
  actions,
  interactive,
  editable = [],
  group,
}: {
  table: TableMeta;
  rows: Array<Record<string, unknown>>;
  actions: AppAction[];
  interactive: boolean;
  /** The list's editable columns: the selection offers "Set field…" over them. */
  editable?: readonly string[];
  /** The list's groups (a list view's `group`): each group's head gets a box for every row of it loaded here. */
  group?: GridGroup;
}) {
  const keyed: BulkRecord[] = rows.flatMap((row) => {
    const key = keyOf(table, row) as Record<string, unknown> | null;
    return key ? [{ id: bulkKey(table, key), key, label: String(rowLabel(table, row) ?? say('common.untitled')), row }] : [];
  });
  const { offered, selection, change, bar, dialogs } = useBulkSelection({ table, keyed, actions, interactive, editable });
  if (!offered) return null;
  const chosen = new Set(selection);
  const every = keyed.length > 0 && selection.length === keyed.length;
  const partly = selection.length > 0 && !every;
  /* The box every table has in its header row: no label and no count, since
     the column says what it is. Its name says what "all" takes — the rows
     loaded here, as before — in the resource's own word where it has one. */
  const noun = resourceOf(shell().app(), table.id)?.noun?.many ?? 'rows';
  return (
    <>
      {/* At the foot of the rows it acts on, over them (features.css): choosing a row moves nothing. */}
      <div className="grid-select-bar" data-bulk-dock={selection.length > 0 ? 'active' : undefined}>
        <div className="grid-select-float">{bar}</div>
      </div>
      {keyed.length > 0 && (
        <RowHeadDecoration>
          {/* Mixed is a property, not an attribute: set on every paint, because
          the box may reach the header after the selection changed. */}
          <label className="row-select-hit">
            <input
              type="checkbox"
              className="row-select"
              aria-label={say('selectAll', { noun })}
              checked={every}
              ref={(box) => {
                if (box) box.indeterminate = partly;
              }}
              onChange={() => change(every ? [] : keyed.map((record) => record.id))}
            />
          </label>
        </RowHeadDecoration>
      )}
      {group &&
        [
          ...keyed.reduce((groups, record) => {
            const host = groupHostKey(record.row[group.column]);
            let bucket = groups.get(host);
            if (!bucket) groups.set(host, (bucket = []));
            bucket.push(record);
            return groups;
          }, new Map<string, BulkRecord[]>()),
        ].map(([host, members]) => {
          /* Every row of the group that is loaded here, as the header's box takes every row loaded. */
          const ids = members.map((record) => record.id);
          const all = ids.every((id) => chosen.has(id));
          const some = !all && ids.some((id) => chosen.has(id));
          return (
            <RowDecoration key={host} rowKey={host}>
              <RowBox
                aria-label={say('selectGroup', { group: group.head(members[0].row[group.column]).label })}
                checked={all}
                indeterminate={some}
                onClick={(event) => event.stopPropagation()}
                onChange={() => {
                  if (all) {
                    const idSet = new Set(ids);
                    change(selection.filter((id) => !idSet.has(id)));
                  } else {
                    change([...selection, ...ids.filter((id) => !chosen.has(id))]);
                  }
                }}
              />
            </RowDecoration>
          );
        })}
      {keyed.map((record) => (
        <RowDecoration key={record.id} rowKey={record.id}>
          {/* Choosing is not opening: the click stays on the box. */}
          <RowBox
            aria-label={say('select', { label: record.label })}
            checked={chosen.has(record.id)}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => change(event.target.checked ? [...selection, record.id] : selection.filter((id) => id !== record.id))}
          />
        </RowDecoration>
      ))}
      {dialogs}
    </>
  );
}

/**
 * A row's box, which marks its row as chosen while it is ticked (features.css tints a marked row). The row
 * says so itself because a rule reading the box from the row with :has() held every cell of the grid to any
 * change inside it: a header's sort restyled them all in its click.
 */
function RowBox({ checked, indeterminate = false, ...props }: ComponentProps<'input'> & { checked: boolean; indeterminate?: boolean }) {
  const box = useRef<HTMLInputElement>(null);
  /* Mixed is a property, not an attribute: set on every paint, as the header's box sets it, since a click clears it. */
  useLayoutEffect(() => {
    if (box.current) box.current.indeterminate = indeterminate;
  });
  useLayoutEffect(() => {
    const row = box.current?.closest('tr');
    if (!row || !checked) return undefined;
    row.setAttribute('data-chosen', '');
    return () => row.removeAttribute('data-chosen');
  }, [checked]);
  /* In its label, which a coarse pointer pads to a finger's 44px (features.css): a checkbox cannot be padded itself.
     A tap on that padding is the box's, never the row's, so it does not open the record. */
  return (
    <label className="row-select-hit" onClick={(event) => event.stopPropagation()}>
      <input ref={box} type="checkbox" className="row-select" checked={checked} {...props} />
    </label>
  );
}
