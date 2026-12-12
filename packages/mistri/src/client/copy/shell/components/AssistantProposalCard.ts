/** What AssistantProposalCard says, in the shell room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  askRan: 'Ran',
  askRows: { one: '{count} row', other: '{count} rows' },
  askEvidence: 'Records read',
  confirm: 'Confirm',
  review: 'Review and confirm',
  decline: 'Decline',
  reason: 'Reason',
  proposedChange: 'Proposed change',
  failed: 'Failed: {detail}',
  failedPlain: 'Not applied.',
  newRecord: 'New {resource}',
});
