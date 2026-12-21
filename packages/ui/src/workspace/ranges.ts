/** Rectangle operations shared by the pointer, keyboard and clipboard. */
export interface Coordinate {
  row: number;
  col: number;
}
export type GridRange = { anchor: Coordinate; focus: Coordinate };
export function rectangle({ anchor: a, focus: b }: GridRange) {
  return { top: Math.min(a.row, b.row), bottom: Math.max(a.row, b.row), left: Math.min(a.col, b.col), right: Math.max(a.col, b.col) };
}

export interface GridColumn<T> {
  id: string;
  label: string;
  width?: number;
  value: (row: T) => string | number | null;
  /** Optional raw value opened in the inline editor and compared when committing edits (for example, a formula string). Defaults to `value`. */
  editValue?: (row: T) => string | number | null;
  /** Optional evaluated or formatted value rendered in cells, copied to the clipboard, and summarized. Defaults to `value`. */
  displayValue?: (row: T) => string | number | null;
  /** Omit to keep cells read-only. Throw a descriptive error for invalid input. */
  parse?: (value: string, row: T) => string | number | null;
  editable?: (row: T) => boolean;
}
export interface GridEdit<T> {
  row: T;
  column: string;
  value: string | number | null;
}

export function cellDisplayValue<T>(column: GridColumn<T>, row: T): string | number | null {
  return column.displayValue ? column.displayValue(row) : column.value(row);
}

export function cellEditValue<T>(column: GridColumn<T>, row: T): string | number | null {
  return column.editValue ? column.editValue(row) : column.value(row);
}

function asText(value: string | number | null) {
  if (value === null) return '';
  // Spreadsheet programs can interpret a copied text field as a formula.
  const str = typeof value === 'string' && /^[\s]*[=+@-]/.test(value) ? "'" + value : String(value);
  return /["\t\r\n]/.test(str) ? '"' + str.replaceAll('"', '""') + '"' : str;
}

export function copyRange<T>(rows: readonly T[], columns: readonly GridColumn<T>[], range: GridRange) {
  const { left, right, top, bottom } = rectangle(range);
  return rows
    .slice(top, bottom + 1)
    .map((row) =>
      columns
        .slice(left, right + 1)
        .map((c) => asText(cellDisplayValue(c, row)))
        .join('\t'),
    )
    .join('\n');
}

/** Parse spreadsheet TSV including escaped quotes, embedded tabs and line breaks. */
export function readCells(input: string) {
  if (input.length > 1_000_000) throw Error('Paste a smaller range.');
  const text = input.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const result: string[][] = [[]];
  let quoted = false,
    field = '',
    count = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted && c === '"') {
      if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        if (text[i + 1] && !['\n', '\t'].includes(text[i + 1])) throw Error('Invalid quoted cell.');
      }
    } else if (!quoted && c === '"' && !field) quoted = true;
    else if (!quoted && (c === '\t' || c === '\n' || i === text.length)) {
      if (++count > 10000) throw Error('Paste at most 10,000 cells.');
      result[result.length - 1].push(field);
      field = '';
      if (c === '\n') result.push([]);
    } else field += c;
  }
  if (quoted || result.some((line) => line.length !== result[0].length)) throw Error('Paste a rectangular selection.');
  return result;
}

/** Validate every destination before invoking the host once. A single value fills a selected rectangle. */
export function prepareEdits<T>(
  rows: readonly T[],
  columns: readonly GridColumn<T>[],
  range: GridRange,
  values: string[][],
): GridEdit<T>[] {
  const { left, right, top, bottom } = rectangle(range);
  const fill = values.length === 1 && values[0].length === 1;
  const height = fill ? bottom - top + 1 : values.length;
  const width = fill ? right - left + 1 : values[0]?.length;
  if (
    !height ||
    !width ||
    values.some((line) => !fill && line.length !== width) ||
    height * width > 10000 ||
    top < 0 ||
    left < 0 ||
    top + height > rows.length ||
    left + width > columns.length
  )
    throw Error('Selection exceeds the editable area.');
  const edits: GridEdit<T>[] = [];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const row = rows[top + y],
        col = columns[left + x];
      if (!col.parse || col.editable?.(row) === false) throw Error(col.label + ' is read-only.');
      const value = col.parse(fill ? values[0][0] : values[y][x], row);
      if (value !== cellEditValue(col, row)) edits.push({ row, column: col.id, value });
    }
  return edits;
}

export function summarize<T>(rows: readonly T[], columns: readonly GridColumn<T>[], range: GridRange) {
  const { top, bottom, left, right } = rectangle(range);
  let total = 0,
    count = 0;
  for (let i = top; i <= bottom; i++)
    for (let j = left; j <= right; j++) {
      const n = cellDisplayValue(columns[j], rows[i]);
      if (typeof n === 'number' && Number.isFinite(n)) {
        total += n;
        count++;
      }
    }
  return { cells: (bottom - top + 1) * (right - left + 1), total, count, average: count ? total / count : null };
}
