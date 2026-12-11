/** What RecordPresence says in a record's header when teammates are viewing or editing the same record. */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  viewingOne: '{name} is viewing',
  editingOne: '{name} is editing',
  viewingMany: '{name} and {others} viewing',
  editingMany: '{name} and {others} editing',
  others: { one: '{count} other', other: '{count} others' },
});
