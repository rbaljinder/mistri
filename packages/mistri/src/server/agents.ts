/**
 * Server-only package entry, `@mistriwork/mistri/agents`: programmable,
 * authority-aware agent harness primitives (`defineAgent`, `defineTool`,
 * `defineSkill`, `defineBlock`, `runAgentTurn`, `createDurableAgentWorkflow`,
 * `bindAgentChannel`, `defineAgentEval`, `runAgentEval`), multi-provider
 * registry (`registerAssistantProvider`, `geminiModel`, `openaiCompatibleModel`,
 * `withModelFallback`), artifact offloading, and optional `SandboxAdapter` seam.
 *
 * Never import this module into a browser bundle or App manifest.
 */
export {
  AgentValidationError,
  createMemoryArtifactStore,
  defineAgent,
  defineBlock,
  defineSkill,
  defineTool,
} from './agents/agentPrimitives.js';
export type {
  AgentDefinition,
  AgentHooks,
  AgentLimits,
  AgentPrincipal,
  AgentToolCallInfo,
  AgentToolContext,
  AgentToolPauseRequest,
  ArtifactStore,
  BlockDefinition,
  FieldSchema,
  FieldType,
  InputSchema,
  SandboxAdapter,
  SkillDefinition,
  StoredArtifact,
  ToolAnnotations,
  ToolAuthority,
  ToolDefinition,
  ToolRunResult,
} from './agents/agentPrimitives.js';
export { bindAgentChannel, createDurableAgentWorkflow, resumeAgentTurn, runAgentTurn } from './agents/agentRunner.js';
export type {
  AgentEvent,
  AgentEventKind,
  AgentReasoningRecord,
  AgentToolApprovalDecision,
  AgentTurnCheckpoint,
  AgentTurnResult,
  AgentTurnStep,
  ChannelBindingOptions,
  ChannelIngressKind,
  ChannelMessage,
  DurableStepApi,
  ExternalAgentRuntime,
  ExternalAgentTurnOptions,
  PendingAgentToolCall,
  RunAgentOptions,
} from './agents/agentRunner.js';
export { createPermissionBroker, isPermissionAllowed } from './agents/permissionBroker.js';
export type {
  PermissionBroker,
  PermissionBrokerOptions,
  PermissionDecision,
  PermissionDecisionKind,
  PermissionKind,
  PermissionMode,
  PermissionRequest,
  PermissionRequestInput,
} from './agents/permissionBroker.js';
export { checkPromptDiffGate, compareEvalSummaries, defineAgentEval, isDraftScenario, runAgentEval } from './agents/agentEval.js';
export type {
  AgentEvalCase,
  AgentEvalCaseResult,
  AgentEvalExpectations,
  AgentEvalMode,
  AgentEvalReport,
  AgentEvalSuite,
  EvalSummaryComparison,
  PromptDiffGateOptions,
  PromptDiffGateResult,
} from './agents/agentEval.js';
export { createAiUsageTracker, estimateModelCost, formatAiUsageLog, recordAiUsage, withAiUsageTracking } from './agents/aiUsage.js';
export type {
  AiUsageInput,
  AiUsageRecord,
  AiUsageSummary,
  AiUsageTracker,
  AiUsageTrackerOptions,
  ModelPricingRate,
} from './agents/aiUsage.js';
export {
  classifyReviewOutcome,
  closeJsonSchema,
  computeEditDistance,
  createZeroPiiRouter,
  verifyFactsSubset,
  verifyVerbatimQuotes,
} from './agents/guardrails.js';
export type {
  ClassifyReviewOutcomeOptions,
  CloseJsonSchemaOptions,
  EditDistanceOptions,
  EditDistanceResult,
  ReviewOutcomeClass,
  ReviewOutcomeClassification,
  VerifyFactsOptions,
  VerifyFactsResult,
  VerifyQuotesOptions,
  VerifyQuotesResult,
  ZeroPiiRouteEntry,
  ZeroPiiRouter,
  ZeroPiiRouterConfig,
} from './agents/guardrails.js';
export {
  computeRealtimeGo,
  createEncryptedSpool,
  createMemoryRealtimePassStore,
  issueRealtimePass,
  trimToSpoken,
  verifyRealtimeGo,
  verifyRealtimePass,
} from './agents/realtimeTicket.js';
export type {
  EncryptedSpool,
  EncryptedSpoolEntry,
  EncryptedSpoolOptions,
  IssueRealtimePassOptions,
  IssuedRealtimePass,
  RealtimePassClaims,
  RealtimePassStore,
  TrimToSpokenOptions,
  VerifyRealtimePassResult,
} from './agents/realtimeTicket.js';
export {
  geminiModel,
  getAssistantProvider,
  listAssistantProviders,
  openaiCompatibleModel,
  registerAssistantProvider,
  withModelFallback,
} from './agents/providers.js';
export type {
  AssistantProviderFactory,
  FallbackEntry,
  ModelFallbackEvent,
  OpenAICompatibleOptions,
  WithModelFallbackOptions,
} from './agents/providers.js';
export { anthropicModel, resolveAssistantModel } from './assistant/assistantModel.js';
export type { AssistantModel, ModelBlock, ModelMessage, ModelRequest, ModelTool, ModelUsage } from './assistant/assistantModel.js';
export { openaiModel } from './assistant/assistantOpenAI.js';
export { scriptedModel } from './assistant/assistantScripted.js';
export type { AssistantScript } from './assistant/assistantScripted.js';
export { createMistriAcpAgentSession } from './acp/acpAgentServer.js';
export type { MistriAcpAgentSessionOptions, MistriAcpSlashCommand, MistriAcpSlashCommandResult } from './acp/acpAgentServer.js';
export {
  closeAgentStream,
  configureAgentStreamTransport,
  createAgentStreamBridge,
  publishAgentEvent,
  readAgentStreamHistory,
  subscribeAgentStream,
} from './agents/agentStream.js';
export type {
  AgentStreamBridge,
  AgentStreamEnvelope,
  AgentStreamPublishOptions,
  AgentStreamSubscribeOptions,
  AgentStreamTransport,
} from './agents/agentStream.js';
export { createAgentRetriever } from './agents/agentRetrieval.js';
export type {
  AgentRetriever,
  AgentRetrieverOptions,
  PgVectorQueryAdapter,
  RetrievalHit,
  RetrievalQueryOptions,
} from './agents/agentRetrieval.js';
export {
  createGoogleCachedContent,
  googleBody,
  googleModel,
  readGoogleStream,
  validateGoogleEndpoint,
  type GoogleModelOptions,
} from './assistant/assistantGoogle.js';
export { structuredModelUsage } from './assistant/assistantModel.js';
export {
  createPostgresAgentSessionStore,
  openPostgresAgentSessionStore,
  POSTGRES_AGENT_STORE_DDL,
  provisionPostgresAgentStore,
  type ListAgentSessionsOptions,
  type PostgresAgentQueryable,
  type PostgresAgentQueryResult,
  type PostgresAgentSessionStore,
  type StoredAgentCheckpoint,
  type StoredAgentSession,
} from './agents/postgresAgentStore.js';
export type { AcpPersistedSession, AcpSessionStore } from './acp/acpAgentServer.js';
export {
  formatAgentDagSseEvent,
  runMultiAgentDag,
  validateAndLayerDag,
  type MultiAgentDagNodeDefinition,
  type MultiAgentDagNodeSnapshot,
  type MultiAgentDagResult,
  type MultiAgentDagStreamEvent,
  type MultiAgentNodeResult,
  type MultiAgentNodeStatus,
} from './assistant/multiAgentDag.js';
