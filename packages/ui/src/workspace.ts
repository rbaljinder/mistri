/** Opt-in workspace components for React hosts. Import workspace.css after the kit sheet. */
export * from './workspace/views.js';
export * from './workspace/RangeGrid.js';
export * from './workspace/ranges.js';
export * from './workspace/collaboration.js';
export * from './workspace/DraftWizard.js';
export * from './workspace/PlanReview.js';
export * from './workspace/ProposalReviewList.js';
export * from './workspace/confirmedAction.js';
export * from './workspace/DeckStage.js';
export * from './workspace/shell.js';
export {
  createDiscussionTransport,
  createPresenceTransport,
  createRangeGridCommitter,
  type DiscussionTransportOptions,
  type HeadlessCommandRunner,
  type PresenceTransportOptions,
  type RangeGridCommitterOptions,
  type WorkspaceFetch,
} from './workspace/headless.js';
