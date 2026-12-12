/** What FirstRun says, in the shell room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  getStarted: 'Get started',
  done: '(done)',
  open: 'Open',
  progressCount: '{done} of {total} completed',
  progressLabel: 'Setup progress',
});
