/**
 * Power-user spreadsheet grid bulk-edit primitives:
 * - Rectangular multi-cell range selection & keyboard navigation
 * - TSV/CSV clipboard serialization & multi-cell paste parsing
 * - Drag-fill (numeric progression & value repeat)
 * - Optimistic batched inline edit planning (`$batch` + `If-Match`) honoring
 *   per-column write grants and per-cell validation without clobbering invalid cells
 */

export interface GridCellCoord {
  readonly row: number;
  readonly col: number;
}

export interface GridSelectionRange {
  readonly anchor: GridCellCoord;
  readonly focus: GridCellCoord;
}

export interface GridColumnSpec {
  readonly name: string;
  readonly writable: boolean;
  readonly type?: 'text' | 'number' | 'integer' | 'boolean' | 'date';
  readonly required?: boolean;
  readonly allowed?: readonly (string | number)[];
  readonly validate?: (value: unknown) => string | undefined;
}

export interface GridRowRecord {
  readonly id: string;
  readonly etag?: string;
  readonly values: Readonly<Record<string, unknown>>;
}

export interface GridCellValidationError {
  readonly rowIndex: number;
  readonly rowId: string;
  readonly column: string;
  readonly message: string;
}

interface GridBatchUpdateOp {
  readonly id: string;
  readonly op: 'update';
  readonly resource: string;
  readonly target: Readonly<Record<string, string>>;
  readonly input: Readonly<Record<string, unknown>>;
  readonly ifMatch?: string;
}

export interface GridBatchPlan {
  readonly ok: boolean;
  readonly operations: readonly GridBatchUpdateOp[];
  readonly errors: readonly GridCellValidationError[];
  readonly skippedReadOnlyCells: number;
  readonly changedCellCount: number;
}

/** Normalize a selection range into inclusive `[top, bottom] x [left, right]` bounds clamped to grid size. */
export function normalizeGridRange(
  range: GridSelectionRange,
  rowCount: number,
  colCount: number,
): { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number } {
  const maxRow = Math.max(0, rowCount - 1);
  const maxCol = Math.max(0, colCount - 1);
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, Math.floor(v)));
  const r1 = clamp(range.anchor.row, maxRow);
  const r2 = clamp(range.focus.row, maxRow);
  const c1 = clamp(range.anchor.col, maxCol);
  const c2 = clamp(range.focus.col, maxCol);
  return Object.freeze({
    top: Math.min(r1, r2),
    bottom: Math.max(r1, r2),
    left: Math.min(c1, c2),
    right: Math.max(c1, c2),
  });
}

function escapeDelimitedCell(raw: string, delimiter: '\t' | ','): string {
  const needsQuotes = raw.includes(delimiter) || raw.includes('"') || raw.includes('\n') || raw.includes('\r');
  return needsQuotes ? `"${raw.replaceAll('"', '""')}"` : raw;
}

/** Serialize a selected cell rectangle into TSV (default, Excel/Sheets compatible) or RFC-4180 CSV. */
export function serializeGridRange(
  rows: readonly GridRowRecord[],
  columns: readonly GridColumnSpec[],
  range: GridSelectionRange,
  format: 'tsv' | 'csv' = 'tsv',
): string {
  if (!rows.length || !columns.length) return '';
  const { top, bottom, left, right } = normalizeGridRange(range, rows.length, columns.length);
  const delimiter = format === 'csv' ? ',' : '\t';
  const lines: string[] = [];
  for (let r = top; r <= bottom; r++) {
    const row = rows[r]!;
    const cells: string[] = [];
    for (let c = left; c <= right; c++) {
      const col = columns[c]!;
      const value = row.values[col.name];
      const text = value === null || value === undefined ? '' : String(value);
      cells.push(escapeDelimitedCell(text, delimiter));
    }
    lines.push(cells.join(delimiter));
  }
  return lines.join('\n');
}

/** Parse pasted TSV or CSV clipboard text into a 2D matrix of cell strings (handles quoted newlines & escaped quotes). */
export function parseGridClipboard(raw: string, delimiter?: '\t' | ','): string[][] {
  if (!raw) return [];
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const sep: '\t' | ',' = delimiter ?? (text.includes('\t') ? '\t' : ',');
  const matrix: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      matrix.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    matrix.push(row);
  }
  if (matrix.length > 1 && matrix[matrix.length - 1]!.length === 1 && matrix[matrix.length - 1]![0] === '') {
    matrix.pop();
  }
  return matrix;
}

/**
 * Compute drag-fill values extending a source range vertically or horizontally into a target range.
 * Detects arithmetic progression when >= 2 numeric source cells share a constant step; otherwise repeats cyclically.
 */
export function computeDragFill(sourceValues: readonly (readonly string[])[], targetRows: number, targetCols: number): string[][] {
  const srcRows = sourceValues.length;
  const srcCols = srcRows ? sourceValues[0]!.length : 0;
  if (!srcRows || !srcCols || targetRows <= 0 || targetCols <= 0) return [];

  const colSteps: Array<{ readonly start: number; readonly step: number } | null> = [];
  for (let c = 0; c < srcCols; c++) {
    if (srcRows >= 2) {
      const nums = sourceValues.map((r) => Number(r[c]));
      if (nums.every((n) => Number.isFinite(n) && String(sourceValues[0]![c]).trim() !== '')) {
        const diff = nums[1]! - nums[0]!;
        const arithmetic = nums.every((n, idx) => idx === 0 || Math.abs(n - nums[idx - 1]! - diff) < 1e-9);
        colSteps.push(arithmetic ? { start: nums[0]!, step: diff } : null);
        continue;
      }
    }
    colSteps.push(null);
  }

  const out: string[][] = [];
  for (let r = 0; r < targetRows; r++) {
    const line: string[] = [];
    for (let c = 0; c < targetCols; c++) {
      const sc = c % srcCols;
      const stepInfo = colSteps[sc];
      if (stepInfo && targetRows > srcRows) {
        const val = stepInfo.start + r * stepInfo.step;
        line.push(Number.isInteger(val) ? String(val) : String(Number(val.toFixed(6))));
      } else {
        line.push(sourceValues[r % srcRows]![sc] ?? '');
      }
    }
    out.push(line);
  }
  return out;
}

function coerceAndValidateCell(raw: string, col: GridColumnSpec): { readonly value?: unknown; readonly error?: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    if (col.required) return { error: `${col.name} is required.` };
    return { value: null };
  }
  let parsed: unknown = raw;
  if (col.type === 'integer') {
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n)) return { error: `${col.name} must be an integer.` };
    parsed = n;
  } else if (col.type === 'number') {
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return { error: `${col.name} must be a number.` };
    parsed = n;
  } else if (col.type === 'boolean') {
    if (/^(true|1|yes)$/i.test(trimmed)) parsed = true;
    else if (/^(false|0|no)$/i.test(trimmed)) parsed = false;
    else return { error: `${col.name} must be true or false.` };
  }
  if (col.allowed?.length && !col.allowed.includes(parsed as string | number)) {
    return { error: `${col.name} must be one of: ${col.allowed.join(', ')}.` };
  }
  const customErr = col.validate?.(parsed);
  if (customErr) return { error: customErr };
  return { value: parsed };
}

/**
 * Plan an optimistic atomic `$batch` payload for a multi-cell paste or drag-fill starting at `anchor`.
 * Enforces per-column write grants (`writable`), per-cell validation, and preserves `If-Match` revision ETags.
 */
export function planGridBatchEdits(input: {
  readonly resource: string;
  readonly keyColumn?: string;
  readonly rows: readonly GridRowRecord[];
  readonly columns: readonly GridColumnSpec[];
  readonly anchor: GridCellCoord;
  readonly matrix: readonly (readonly string[])[];
}): GridBatchPlan {
  const keyColumn = input.keyColumn ?? 'id';
  const errors: GridCellValidationError[] = [];
  let skippedReadOnlyCells = 0;
  let changedCellCount = 0;
  const rowPatches = new Map<number, Record<string, unknown>>();

  for (let dr = 0; dr < input.matrix.length; dr++) {
    const rowIndex = input.anchor.row + dr;
    const row = input.rows[rowIndex];
    if (!row) break;
    const cells = input.matrix[dr]!;
    for (let dc = 0; dc < cells.length; dc++) {
      const colIndex = input.anchor.col + dc;
      const col = input.columns[colIndex];
      if (!col) break;
      if (!col.writable) {
        skippedReadOnlyCells += 1;
        continue;
      }
      const checked = coerceAndValidateCell(cells[dc] ?? '', col);
      if (checked.error) {
        errors.push(Object.freeze({ rowIndex, rowId: row.id, column: col.name, message: checked.error }));
        continue;
      }
      const prev = row.values[col.name];
      if (prev === checked.value) continue;
      let patch = rowPatches.get(rowIndex);
      if (!patch) {
        patch = {};
        rowPatches.set(rowIndex, patch);
      }
      patch[col.name] = checked.value;
      changedCellCount += 1;
    }
  }

  if (errors.length > 0) {
    return Object.freeze({
      ok: false,
      operations: Object.freeze([]),
      errors: Object.freeze(errors),
      skippedReadOnlyCells,
      changedCellCount: 0,
    });
  }

  const operations: GridBatchUpdateOp[] = [];
  for (const [rowIndex, patch] of [...rowPatches.entries()].sort((a, b) => a[0] - b[0])) {
    const row = input.rows[rowIndex]!;
    operations.push(
      Object.freeze({
        id: `row-${rowIndex}-${row.id}`,
        op: 'update',
        resource: input.resource,
        target: Object.freeze({ [keyColumn]: row.id }),
        input: Object.freeze(patch),
        ...(row.etag ? { ifMatch: row.etag } : {}),
      }),
    );
  }

  return Object.freeze({
    ok: true,
    operations: Object.freeze(operations),
    errors: Object.freeze([]),
    skippedReadOnlyCells,
    changedCellCount,
  });
}

/** Compute live numeric statistics (count, sum, avg) over a selected cell rectangle. */
export function summarizeGridSelection(
  rows: readonly GridRowRecord[],
  columns: readonly GridColumnSpec[],
  range: GridSelectionRange,
): { readonly cellCount: number; readonly numericCount: number; readonly sum: number; readonly avg: number } {
  if (!rows.length || !columns.length) return { cellCount: 0, numericCount: 0, sum: 0, avg: 0 };
  const { top, bottom, left, right } = normalizeGridRange(range, rows.length, columns.length);
  let cellCount = 0;
  let numericCount = 0;
  let sum = 0;
  for (let r = top; r <= bottom; r++) {
    const row = rows[r]!;
    for (let c = left; c <= right; c++) {
      cellCount += 1;
      const raw = row.values[columns[c]!.name];
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        numericCount += 1;
        sum += raw;
      } else if (typeof raw === 'string' && raw.trim() !== '') {
        const n = Number(raw);
        if (Number.isFinite(n)) {
          numericCount += 1;
          sum += n;
        }
      }
    }
  }
  return Object.freeze({
    cellCount,
    numericCount,
    sum,
    avg: numericCount > 0 ? sum / numericCount : 0,
  });
}
