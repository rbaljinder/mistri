/** Rectangle operations shared by the pointer, keyboard and clipboard. */
export interface Coordinate {
  row: number;
  col: number;
}
export type GridRange = { anchor: Coordinate; focus: Coordinate };
export function rectangle({ anchor: a, focus: b }: GridRange) {
  return { top: Math.min(a.row, b.row), bottom: Math.max(a.row, b.row), left: Math.min(a.col, b.col), right: Math.max(a.col, b.col) };
}

export type GridColumnSummary<T> = 'sum' | 'avg' | 'count' | ((rows: readonly T[]) => string | number | null);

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
  /** Enable header sort toggle when `onSortChange` is provided. */
  sortable?: boolean;
  /** Enable inline header filter input when `onFilterChange` is provided. */
  filterable?: boolean;
  /** Optional footer summary computation for this column. */
  summary?: GridColumnSummary<T>;
}
export interface GridEdit<T> {
  row: T;
  column: string;
  value: string | number | null;
}

/** Spreadsheet column letter label: 0 -> "A", 25 -> "Z", 26 -> "AA". */
export function colLetter(index: number): string {
  let n = Math.max(0, Math.floor(index));
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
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

/**
 * Compute fill-handle destination range and string matrix from `sourceRange` extended to `target`.
 * Continues arithmetic numeric progressions when 2+ numeric seeds exist along the fill axis;
 * repeats source values cyclically otherwise.
 */
export function computeRangeDragFill<T>(
  rows: readonly T[],
  columns: readonly GridColumn<T>[],
  sourceRange: GridRange,
  target: Coordinate,
): { targetRange: GridRange; values: string[][] } | null {
  const src = rectangle(sourceRange);
  const rowDelta = target.row > src.bottom ? target.row - src.bottom : target.row < src.top ? target.row - src.top : 0;
  const colDelta = target.col > src.right ? target.col - src.right : target.col < src.left ? target.col - src.left : 0;
  if (rowDelta === 0 && colDelta === 0) return null;

  const vertical = Math.abs(rowDelta) >= Math.abs(colDelta);
  const dstTop = vertical ? (rowDelta > 0 ? src.bottom + 1 : target.row) : src.top;
  const dstBottom = vertical ? (rowDelta > 0 ? target.row : src.top - 1) : src.bottom;
  const dstLeft = vertical ? src.left : colDelta > 0 ? src.right + 1 : target.col;
  const dstRight = vertical ? src.right : colDelta > 0 ? target.col : src.left - 1;
  if (dstTop < 0 || dstLeft < 0 || dstBottom >= rows.length || dstRight >= columns.length || dstTop > dstBottom || dstLeft > dstRight) {
    return null;
  }

  const nextValue = (seeds: string[], offset: number, forward: boolean): string => {
    if (seeds.length >= 2) {
      const nums = seeds.map((s) => (s.trim() !== '' ? Number(s) : Number.NaN));
      if (nums.every((n) => Number.isFinite(n))) {
        const step = nums[1] - nums[0];
        const linear = nums.every((n, i) => i === 0 || Math.abs(n - nums[i - 1] - step) < 1e-9);
        if (linear) {
          const base = forward ? nums[nums.length - 1] : nums[0];
          const val = base + (forward ? 1 : -1) * step * (offset + 1);
          return String(Number(val.toFixed(10)));
        }
      }
    }
    const idx = forward ? offset % seeds.length : (((seeds.length - 1 - offset) % seeds.length) + seeds.length) % seeds.length;
    return seeds[idx] ?? '';
  };

  const outHeight = dstBottom - dstTop + 1;
  const outWidth = dstRight - dstLeft + 1;
  const values: string[][] = Array.from({ length: outHeight }, () => Array<string>(outWidth).fill(''));

  if (vertical) {
    const forward = rowDelta > 0;
    for (let x = 0; x < outWidth; x++) {
      const col = columns[dstLeft + x];
      const seeds: string[] = [];
      for (let r = src.top; r <= src.bottom; r++) seeds.push(String(cellEditValue(col, rows[r]) ?? ''));
      for (let y = 0; y < outHeight; y++) {
        const stepIndex = forward ? y : outHeight - 1 - y;
        values[y][x] = nextValue(seeds, stepIndex, forward);
      }
    }
  } else {
    const forward = colDelta > 0;
    for (let y = 0; y < outHeight; y++) {
      const row = rows[dstTop + y];
      const seeds: string[] = [];
      for (let c = src.left; c <= src.right; c++) seeds.push(String(cellEditValue(columns[c], row) ?? ''));
      for (let x = 0; x < outWidth; x++) {
        const stepIndex = forward ? x : outWidth - 1 - x;
        values[y][x] = nextValue(seeds, stepIndex, forward);
      }
    }
  }

  return {
    targetRange: { anchor: { row: dstTop, col: dstLeft }, focus: { row: dstBottom, col: dstRight } },
    values,
  };
}

/** Compute a column's summary value for a pinned summary footer row. */
export function columnSummary<T>(column: GridColumn<T>, rows: readonly T[]): string | number | null {
  if (!column.summary) return null;
  if (typeof column.summary === 'function') return column.summary(rows);
  if (column.summary === 'count') {
    let count = 0;
    for (const row of rows) {
      const v = cellDisplayValue(column, row);
      if (v !== null && v !== '') count++;
    }
    return count;
  }
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    const v = cellDisplayValue(column, row);
    if (typeof v === 'number' && Number.isFinite(v)) {
      sum += v;
      count++;
    }
  }
  if (!count) return null;
  return column.summary === 'avg' ? Number((sum / count).toFixed(2)) : Number(sum.toFixed(2));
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
