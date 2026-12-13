/** Connection and participant labels for a shared rich text draft. */
import { defineMessages } from '../../../messages.js';

export const say = defineMessages({
  draftConnecting: 'Opening shared draft…',
  draftSaving: 'Saving…',
  draftSynced: 'Synced',
  draftOffline: 'Offline. Keep this page open while reconnecting.',
  draftDenied: 'You no longer have access to this draft.',
  draftRejected: 'Could not save. Copy your changes before reopening this draft.',
  draftPeople: 'Other editors',
  draftOthers: '+{count}',
});
