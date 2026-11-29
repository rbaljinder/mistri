/**
 * Flat item model for virtualized grouped grids: turns a sorted grouped row
 * slice and the reader's set of folded groups into a linear sequence of group
 * headers and visible data rows so `@tanstack/react-virtual` can window large
 * grouped tables with the same uniform-row budget as ungrouped grids.
 */
type GroupedVirtualItem =
  | { kind: 'head'; named: string; value: unknown; folded: boolean; firstRow: number }
  | { kind: 'row'; rowIndex: number };

/**
 * Flatten grouped rows into visible group headers and unfolded row indices.
 * Runs of identical group keys emit one header at the run boundary; folded
 * groups keep their header and omit their member rows.
 */
export function buildGroupedVirtualItems(
  rows: ReadonlyArray<Record<string, unknown>>,
  column: string,
  shutGroups: ReadonlySet<string>,
  keyOfValue: (value: unknown) => string,
): GroupedVirtualItem[] {
  const out: GroupedVirtualItem[] = [];
  let prevNamed: string | undefined;
  let hasPrev = false;
  for (let i = 0; i < rows.length; i++) {
    const value = rows[i]![column];
    const named = keyOfValue(value);
    const folded = shutGroups.has(named);
    if (!hasPrev || named !== prevNamed) {
      out.push({ kind: 'head', named, value, folded, firstRow: i });
      prevNamed = named;
      hasPrev = true;
    }
    if (!folded) out.push({ kind: 'row', rowIndex: i });
  }
  return out;
}
