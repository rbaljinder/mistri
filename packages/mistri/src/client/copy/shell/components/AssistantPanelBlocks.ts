/** What AssistantPanelBlocks says, in the shell room (packages/kit/src/client/messages.ts says how the catalog is split). */
import { defineMessages } from '@mistriwork/kit/client/messages.js';

export const say = defineMessages({
  steps: { one: '{count} step', other: '{count} steps' },
  thinking: 'Thinking…',
  reasoning: 'Reasoning',
  thoughtFor: 'Thought for {duration}',
  reasoningRedacted: 'Reasoning hidden by model provider.',
  reasoningRegion: 'Model reasoning',
  editRecord: 'Edit',
  editRecordLabel: 'Edit {label}',
  recordActions: 'What you can do with {label}',
  delegatedTo: 'Delegated to {agent}',
  delegationRunning: 'Running…',
  delegationFailed: 'Failed',
  delegationRegion: 'Subagent delegation',
  streamingBlock: 'Streaming…',
  openInCanvas: 'Open in Canvas',
  canvasTitle: 'Canvas',
});
