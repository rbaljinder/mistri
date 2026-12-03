/** What sdk/commands says, in the custom components room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  theRecordHanded: 'The record handed to "{label}" has no {column}.',
  isNotAvailableOnThisRecord: '{label} is not available on this record now.',
  isNotSomethingYouCanDo: '{label} is not something you can do here.',
  signInToDo: 'Sign in to do that.',
  this: 'This',
  asksAReason: '{label} asks for a reason; run it with the reason in its input.',
  confirmBody: 'Run {label} on this record?',
  actionDone: '{label} done.',
  formProcessing: '{label} was received and is still being processed.',
  reviewStale: 'The record changed after you reviewed {label}. Review it again before you run it.',
  reviewNotOffered: '{label} has no record revision to review; run it as it is.',
  notConfirmed: '{label} was sent, and its result is not confirmed. Check the record before you send it again.',
  finalConfirmBody: 'This change is final and cannot be undone.',
});
