/** What RecordConflictDialog says when a record save hits a 409 optimistic concurrency conflict. */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  title: 'Resolve save conflict',
  subtitle: 'Someone else saved changes to this {table} while you were editing. Choose which values to keep before saving.',
  subtitleVersion:
    'Someone else saved version {version} of this {table} while you were editing. Choose which values to keep before saving.',
  conflictCount: { one: '{count} conflicting field', other: '{count} conflicting fields' },
  autoMergedSummary: { one: '{count} auto-merged field ({fields})', other: '{count} auto-merged fields ({fields})' },
  noFieldConflicts: 'No fields conflict directly, but the record changed on the server while you were editing.',
  keepMine: 'Keep mine',
  takeTheirs: 'Take theirs',
  keepAllMine: 'Keep all mine',
  takeAllTheirs: 'Take all theirs',
  yourValue: 'Your value',
  latestSavedValue: 'Latest saved value',
  originalValue: 'Original value',
  autoYoursHeading: 'Your non-conflicting changes (will be applied)',
  autoTheirsHeading: 'Latest server changes (preserved)',
  applyAndSave: 'Apply & save',
  saving: 'Saving…',
  emptyValue: 'Empty',
  fieldChoiceGroup: 'Resolution choice for {field}',
});
