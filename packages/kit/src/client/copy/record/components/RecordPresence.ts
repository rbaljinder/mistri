/** What RecordPresence says in a record's header when teammates are viewing or editing the same record. */
import { defineMessages } from '../../../messages.js';

export const say = defineMessages({
  viewingOne: '{name} is viewing',
  editingOne: '{name} is editing',
  viewingMany: '{name} and {others} viewing',
  editingMany: '{name} and {others} editing',
  others: { one: '{count} other', other: '{count} others' },
  softLockOne: '{name} is currently editing this record. Saving may overwrite or conflict with their changes.',
  softLockOneField: '{name} is currently editing {fields} on this record. Saving may overwrite or conflict with their changes.',
  softLockMany: '{name} and {others} are currently editing this record. Saving may overwrite or conflict with their changes.',
  fieldLockOne: '{name} is editing',
  fieldLockMany: '{name} and {others} editing',
  remoteMergeApplied: 'Updated {fields} from a teammate’s save without touching your draft.',
  remoteMergeConflict: 'A teammate updated {fields} while you were editing. Your draft was kept.',
  keepMine: 'Keep mine',
  takeRemote: 'Use theirs',
});
