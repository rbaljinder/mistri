/**
 * Whether a list's answer can be drawn as a checklist. Apart from the checklist itself, which is a chunk fetched the
 * first time one is drawn: the list asks this before it knows whether to.
 */
import type { AppChecklist } from '@mistriwork/engine/shared/listPresentations.js';
import { columnKind, primaryKey, type TableMeta } from '@mistriwork/engine/shared/schema.js';

/** Advanced queries can return aggregates, or omit required fields. Keep their grid. */
export function canShowChecklist(table: TableMeta | undefined, columns: string[] | undefined, spec: AppChecklist): table is TableMeta {
  return Boolean(
    table &&
    primaryKey(table).length &&
    [spec.primary, spec.checked, ...(spec.lines ?? []), ...primaryKey(table)].every((name) => columns?.includes(name)) &&
    columnKind(table.columns.find((c) => c.name === spec.checked)?.type ?? '') === 'boolean',
  );
}
