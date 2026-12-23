/** What ConfirmEmail says, in the account room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  confirmYourEmail: 'Confirm your email',
  weSentALink: 'Follow the link we sent to {email} to see what is yours here.',
  sendItAgain: 'Send it again',
  sending: 'Sending…',
  sentAgain: 'Sent. Look for a new message to {email}.',
  notSent: 'The link was not sent. Try again in a minute.',
});
