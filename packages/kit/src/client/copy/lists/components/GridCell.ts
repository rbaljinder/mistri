/** What GridCell says, in the lists and grid room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '../../../messages.js';

export const say = defineMessages({
  moreTags: '+{count}',
  moreCharactersOpenTheRow: {
    one: '{count} more character — open the row to read it',
    other: '{count} more characters — open the row to read it',
  },
});
