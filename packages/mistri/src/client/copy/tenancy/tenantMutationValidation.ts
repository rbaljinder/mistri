/** What tenantMutationValidation says, in the tenancy room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  invalidMutationData: 'Invalid mutation data.',
  invalidMutationFields: 'Invalid mutation fields.',
  invalidUndoRequest: 'Invalid Undo request.',
  invalidImportRequest: 'Invalid import request.',
  invalidCommandRequest: 'Invalid command request.',
  invalidRecordRequest: 'Invalid record request.',
  invalidDeleteRequest: 'Invalid delete request.',
  invalidWriteValues: 'Invalid write values.',
  invalidExpectedValues: 'Invalid expected values.',
});
