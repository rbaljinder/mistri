/** What SheetGrid says, in the lists and grid room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '../../../messages.js';

export const say = defineMessages({
  sheetLabel: '{table} spreadsheet',
  readOnlyColumn: 'Read-only column',
  cellsSelected: { one: '{count} cell selected', other: '{count} cells selected' },
  sumStat: 'Sum {sum}',
  avgStat: 'Avg {avg}',
  copyHint: 'Copy TSV',
  pasteHint: 'Paste',
  copiedCells: { one: 'Copied {count} cell', other: 'Copied {count} cells' },
  skippedReadOnly: { one: '{count} read-only skipped', other: '{count} read-only skipped' },
  pendingChanges: { one: '{count} cell changed', other: '{count} cells changed' },
  validationErrors: { one: '{count} validation error · 0 writes sent', other: '{count} validation errors · 0 writes sent' },
  saveChanges: { one: 'Save {count} row', other: 'Save {count} rows' },
  saving: 'Saving…',
  discard: 'Discard',
  undo: 'Undo',
  redo: 'Redo',
  resizeColumn: 'Resize {column} column',
  savedRows: { one: 'Saved {count} row', other: 'Saved {count} rows' },
  saveFailed: 'Could not save changes: {reason}',
  dragFillHandle: 'Drag to fill cells',
  editingBy: '{initials} editing',
  emptySheet: 'No rows to edit in sheet mode.',
});
