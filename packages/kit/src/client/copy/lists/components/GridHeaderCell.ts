/** What GridHeaderCell says, in the lists and grid room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '../../../messages.js';

export const say = defineMessages({
  sortingAResultLike: '{name} — sorting a result like this one means editing the statement that produced it',
  notSortableHere: '{name} — this list cannot be sorted from its header.',
  sortBy: 'Sort by {name}',
  theApiDocumentsNoSort: '{name} — the API documents no sort by it.',
  isNotIndexedSorting: '{name} is not indexed — sorting it would scan the whole table. Type "sort {name}" in the query bar if you mean it.',
  isNotIndexedSortingInApp: '{name} is not indexed — sorting it would scan the whole table.',
  filterOn: 'Filter on {name}',
  moveColumnLeft: 'Move {name} left',
  moveColumnRight: 'Move {name} right',
  resizeColumn: 'Resize {name} column',
  resizeColumnHint: 'Drag or use arrow keys to resize {name}; double-click or Alt+Backspace to restore its fitted width',
  defaultOrderRowsHaveToCome: 'default order — rows have to come back in some order, and this is the one used when none is asked for',
});
