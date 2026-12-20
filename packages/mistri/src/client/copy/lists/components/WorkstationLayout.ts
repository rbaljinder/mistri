/** What WorkstationLayout says, in the lists and grid room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  askAi: 'Ask AI Assistant',
  close: 'Close {title}',
  contextPane: 'Context',
  details: 'Details',
  hideContext: 'Hide context pane',
  list: 'List',
  noActivity: 'Recent activity and linked records appear here.',
  openAssistantHint: 'Ask the assistant about this record or propose typed actions.',
  railNav: 'Workstation navigation',
  selectARecordToSee: 'Select a record to inspect.',
  showContext: 'Show context pane',
  contextTabs: 'Context tabs',
  aiGenerated: 'AI',
});
