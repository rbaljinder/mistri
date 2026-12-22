/**
 * `@mistriwork/agent-ui`: Opt-in React primitives for building coding agents,
 * multi-agent orchestrators, and AI IDEs on Mistri.
 */
export { AgentThread } from './agentIde.js';
export type {
  AgentCitation,
  AgentThreadApproval,
  AgentThreadCodeBlock,
  AgentThreadLabels,
  AgentThreadMessage,
  AgentThreadProps,
  AgentThreadToolCall,
  AgentThreadTraceStyle,
} from './agentIde.js';
export { ArtifactViewer } from './artifactViewer.js';
export type {
  AgentArtifact,
  AgentArtifactChartData,
  AgentArtifactKind,
  AgentArtifactTableData,
  AgentArtifactVersion,
  ArtifactViewerProps,
} from './artifactViewer.js';
export { DiffView } from './agentDiffView.js';
export type { DiffHunkRef, DiffHunkStatus, DiffViewLabels, DiffViewProps, DiffViewRoot } from './agentDiffView.js';
export { diffTextsToFile, parseUnifiedDiff } from './diffParser.js';
export type { DiffFile, DiffLine, DiffTextInput } from './diffParser.js';
export { normalizeStreamingMarkdown, parseFileReference, parseStreamingMarkdownSegments } from './streamingMarkdown.js';
export type { FileReference, StreamingMarkdownSegment } from './streamingMarkdown.js';

export { BudgetMeter } from './budgetMeter.js';
export type { BudgetLimits, BudgetMeterLabels, BudgetMeterProps, BudgetUsage } from './budgetMeter.js';

export { CommandPalette, StatusBar, TabStrip, WorkbenchLayout } from './shell.js';
export type {
  CommandPaletteItem,
  CommandPaletteProps,
  StatusBarItem,
  StatusBarProps,
  TabStripItem,
  TabStripProps,
  WorkbenchLayoutLabels,
  WorkbenchLayoutProps,
  WorkbenchLayoutSizes,
} from './shell.js';

export { ApprovalQueue, PlanView, RaceCompare, SessionTree } from './orchestrator.js';
export type {
  AgentSessionNode,
  AgentSessionStatus,
  ApprovalQueueLabels,
  ApprovalQueueProps,
  PlanStep,
  PlanStepStatus,
  PlanViewLabels,
  PlanViewProps,
  RaceCandidate,
  RaceCheck,
  RaceCompareLabels,
  RaceCompareProps,
  SessionFilter,
  SessionTreeSlots,
  SessionTreeLabels,
  SessionTreeProps,
} from './orchestrator.js';

export { ModeSwitcher, ModelPicker, TerminalOutput, ToolCallInspector, parseAnsiLine } from './tools.js';
export type {
  AgentModeOption,
  AnsiSegment,
  ModeSwitcherProps,
  ModelOption,
  ModelPickerProps,
  TerminalOutputProps,
  ToolCallFilter,
  ToolCallInspectorLabels,
  ToolCallInspectorProps,
} from './tools.js';

export {
  mergeStreamingTurn,
  streamStateToApprovals,
  streamStateToDiffFiles,
  streamStateToPlanSteps,
  streamStateToThreadMessage,
  streamStateToToolCalls,
} from './streamBridge.js';
export type {
  AgentStreamApprovalLike,
  AgentStreamConnectionStatusLike,
  AgentStreamDiffLike,
  AgentStreamPlanStepLike,
  AgentStreamSnapshot,
  AgentStreamStatusLike,
  AgentStreamToolCallLike,
  AgentStreamTurnStatusLike,
  ApprovalQueueItem,
  StreamToMessageOptions,
  ToolCallRecord,
} from './streamBridge.js';

export { DefaultFileTree, buildFileTreeNodes } from './fileTree.js';
export type { FileGitStatus, FileTreeEntry, FileTreeNode, FileTreeProps, FileTreeRoot } from './fileTree.js';

export {
  AgentUiProvider,
  CodeSurface,
  DefaultCodeSurface,
  DefaultDiffSurface,
  DiffSurface,
  FileTree,
  useAgentUiSurfaces,
} from './surfaces.js';
export type {
  AgentUiProviderProps,
  AgentUiSurfaces,
  CodeAnnotation,
  CodeMarker,
  CodeSelectionSnippet,
  CodeSurfaceProps,
  DiffAnnotation,
  DiffSurfaceFileInput,
  DiffSurfaceProps,
  DiffSurfaceRoot,
} from './surfaces.js';

export type { AgentSessionCapabilities, PermissionDetails } from './sessionControls.js';

export { AgentComposer, type AgentComposerProps, type ComposerAttachment, type ComposerSlashCommand } from './composer.js';
export { AgentActivity, SessionHeader } from './activity.js';
export type { AgentActivityEvent, AgentActivityProps, SessionHeaderProps } from './activity.js';
export { ContextPicker } from './contextPicker.js';
export type { ContextItem, ContextPickerLabels, ContextPickerProps, ContextSourceOption } from './contextPicker.js';
export {
  AgentDagView,
  PatchReviewBar,
  computeAgentDagLayers,
  createInitialAgentDagState,
  extractPatchHunks,
  parseAgentDagSseFrames,
  reduceAgentDagStreamState,
  useAgentDagStream,
} from './agentDag.js';
export type {
  AgentDagNode,
  AgentDagStreamEvent,
  AgentDagStreamEventType,
  AgentDagStreamNodeSnapshot,
  AgentDagStreamState,
  AgentDagViewLabels,
  AgentDagViewProps,
  PatchHunkDecision,
  PatchReviewBarLabels,
  PatchReviewBarProps,
  PatchReviewHunk,
  UseAgentDagStreamOptions,
  UseAgentDagStreamResult,
} from './agentDag.js';
