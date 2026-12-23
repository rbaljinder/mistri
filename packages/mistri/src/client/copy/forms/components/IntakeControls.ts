/** What IntakeControls says, in the forms room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  choosePlaceholder: 'Choose {label}',
  chooseOne: 'Choose one',
  showValue: 'Show',
  hideValue: 'Hide',
  yesWord: 'Yes',
  noWord: 'No',
  couldNotRead: 'The choices could not be read.',
  tryAgain: 'Try again',
  // A month's box, before anything is typed: the order its digits go in.
});
