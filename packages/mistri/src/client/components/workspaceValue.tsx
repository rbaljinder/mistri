/**
 * What the workspace layouts (the workstation, a deck, a matrix, a document, an inbox) say a record's columns and
 * values as: the App's words, tones and formats, by the rules every list and record page reads (core.js `columnLabel`
 * and `columnDisplay`, valueModel.ts).
 *
 * Each of these layouts read its own once, off a column's name: `/price|cap|value/` was dollars, a status holding
 * "hold" was amber though its App said neutral, and a figure Postgres hands back as text was no figure at all.
 */
import { columnKind, type ColumnMeta, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { columnDisplay, columnLabel, findTable } from '@mistriwork/kit/client/core.js';
import { listColumn } from '@mistriwork/kit/client/components/listColumn.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { formatColumnValue, type DisplayRule } from '@mistriwork/kit/client/components/valueModel.js';

type Row = Readonly<Record<string, unknown>>;

/** The table a layout's record is of, by the id its `recordRef` names. */
export const tableOf = (id: string | undefined): TableMeta | undefined =>
  id === undefined ? undefined : (findTable(id) as TableMeta | undefined);

/** What the App calls a column. */
export const columnWord = (table: TableMeta | undefined, name: string): string =>
  (table && (columnLabel(table.id, name) as string | null)) ?? humanName(name);

/** A column whose values are figures: a number, and not a key or a reference to one. */
export function isFigure(table: TableMeta | undefined, name: string): boolean {
  const column = table && listColumn(table, name);
  return Boolean(column && !column.primaryKey && !column.references && !column.flag && columnKind(column.type ?? '') === 'number');
}

export const isBlank = (value: unknown): boolean => value === null || value === undefined || String(value).trim() === '';

/* A figure of seven digits does not fit a card, an axis or a matrix's cell whole: it is said short, and whole on hover. */
const LONG = 1_000_000;
const isLong = (value: unknown) => Math.abs(Number(value)) >= LONG;

/** A value as text, under its column's display rule; `short` says a long figure as $48.2B. */
export function valueText(table: TableMeta | undefined, name: string | undefined, value: unknown, row?: Row, short = false): string {
  const column: ColumnMeta | undefined = table && listColumn(table, name);
  const rule = table && name ? (columnDisplay(table.id, name) as DisplayRule | null) : null;
  const said = short && isLong(value) ? { ...rule, format: rule?.format ?? ('number' as const), compact: true as const } : rule;
  return formatColumnValue(column, said, value, row);
}

/** A change as text, with its sign said when it is a rise; a fall's is its own. */
export function changeText(table: TableMeta | undefined, name: string, value: unknown, row?: Row): string {
  if (isBlank(value)) return '';
  const text = valueText(table, name, value, row);
  return Number(value) > 0 && !text.startsWith('+') ? `+${text}` : text;
}

/** A value drawn as the App dresses it, a long figure short. */
export function Said({ table, name, value, row }: { table: TableMeta | undefined; name: string; value: unknown; row?: Row }) {
  if (isFigure(table, name) && isLong(value))
    return (
      <span className="num-value" title={valueText(table, name, value, row)}>
        {valueText(table, name, value, row, true)}
      </span>
    );
  return <Value tableId={table?.id} col={table && listColumn(table, name)} value={value} row={row} compact />;
}
