/** What draftFormApi says, in the forms room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  missingReceipt: 'The server did not confirm the submission. Check before trying again.',
  noStep: 'No step "{step}".',
  theReviewHadNoVersion: 'The review had no version.',
});
