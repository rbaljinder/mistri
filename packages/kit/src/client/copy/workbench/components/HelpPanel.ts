/** What HelpPanel says, in the Workbench room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '../../../messages.js';

export const say = defineMessages({
  thisDatabase: 'this database',
  keyboard: 'Keyboard',
  queryLanguage: 'Query language',
  theKeysThisPage: 'The keys this page takes. Single keys stand aside while you type.',
  everyExampleBelowRuns: 'Every example below runs against {label}. Click one.',
  closeParenEsc: 'Close (Esc)',
  thisPage: '· this page',
  runThisQuery: 'Run this query',
  viewShortcuts: 'View shortcuts',
  viewShortcutsNote: 'Single-key actions on this list.',
});
