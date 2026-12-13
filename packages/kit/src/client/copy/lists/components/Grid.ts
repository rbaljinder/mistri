/** What Grid says, in the lists and grid room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '../../../messages.js';

export const say = defineMessages({
  moreTags: '+{count}',
  moreColumnsHidden: 'More columns: {columns}',
  total: 'Total',
  noRowsMatch: 'No rows match.',
  thisTableIsEmpty: 'This table is empty.',
  expandEveryRow: 'Expand every row',
  collapseEveryRow: 'Collapse every row',
  actions: 'Actions',
  rowsDrawnAsYouScroll: { one: '{count} row, drawn as you scroll.', other: '{count} rows, drawn as you scroll.' },
});
