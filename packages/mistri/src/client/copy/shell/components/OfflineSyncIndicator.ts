/** What OfflineSyncIndicator says, in the shell room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  offline: 'Offline',
  online: 'Online',
  syncing: 'Syncing…',
  offlinePending: {
    one: 'Offline · {count} pending',
    other: 'Offline · {count} pending',
  },
  pendingStatus: {
    one: '{count} pending',
    other: '{count} pending',
  },
  conflictsStatus: {
    one: '{count} sync conflict',
    other: '{count} sync conflicts',
  },
  openSyncQueue: 'Open offline sync status and conflict queue',
  sheetTitle: 'Offline sync',
  syncNow: 'Sync now',
  conflictsHeading: 'Sync conflicts',
  conflictsExplanation: 'These edits could not be applied automatically. Retry them against the latest server state or discard them.',
  pendingHeading: 'Queued changes',
  retry: 'Retry',
  discard: 'Discard',
  httpStatus: 'HTTP {status}',
  allSynced: 'All changes are synced.',
  offlineEmpty: 'You are offline. Edits you save will be queued and synced automatically when you reconnect.',
});
