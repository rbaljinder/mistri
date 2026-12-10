/**
 * Programmable agent harness runner, durable workflow bridge, and multi-channel ingress binding.
 *
 * Implements Mistri's Flue/Eve-class agent execution loop:
 * - Role & principal authority propagation across tools, skills, custom blocks, and subagents
 * - Harness lifecycle hooks (`beforeTurn`, `beforeTool`, `afterTool`, `onProposal`, `onCompact`)
 * - Progressive skill disclosure (`load_skill`)
 * - Author-defined typed Generative UI blocks (`render_block`)
 * - Artifact offloading for oversized tool outputs (`read_artifact`)
 * - Isolated-context subagent delegation (`delegate`)
 * - Durable workflow-step execution (`createDurableAgentWorkflow`)
 * - Multi-channel ingress (`bindAgentChannel`) for schedules, email, and webhooks
 */
import { randomUUID } from 'node:crypto';
import type { AssistantModel, ModelBlock, ModelMessage, ModelTool, ModelUsage } from '../assistant/assistantModel.js';
import type { AssistantBlock } from '../assistant/assistantTools.js';
import {
  AgentValidationError,
  createMemoryArtifactStore,
  toolDefinitionToSpec,
  validateInput,
  type AgentDefinition,
  type AgentPrincipal,
  type AgentToolContext,
  type ArtifactStore,
  type BlockDefinition,
  type SandboxAdapter,
  type SkillDefinition,
  type ToolDefinition,
  type ToolRunResult,
} from './agentPrimitives.js';
import { withModelFallback, type FallbackEntry, type WithModelFallbackOptions } from './providers.js';
import { validateJsonSchema } from '../mcp/mcpSchema.js';
import { isPermissionAllowed, type PermissionBroker, type PermissionMode } from './permissionBroker.js';
import {
  resolveAgentSessionStore,
  type AgentSessionStore,
  type OpenAgentSessionStoreOptions,
  type StoredAgentSession,
} from './postgresAgentStore.js';

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_MAX_OUTPUT = 4096;
const DEFAULT_MAX_INLINE_CHARS = 6_000;
const MAX_DELEGATION_DEPTH = 3;

export type AgentEventKind =
  | 'reasoning'
  | 'text'
  | 'running'
  | 'step'
  | 'block'
  | 'artifact'
  | 'delegated'
  | 'tool_call'
  | 'tool_call_update'
  | 'plan'
  | 'diff'
  | 'permission_request'
  | 'permission_resolved'
  | 'mode_changed'
  | 'done'
  | 'error';

export interface AgentEvent {
  readonly event: AgentEventKind;
  readonly data: Record<string, unknown>;
}

export interface AgentTurnStep {
  readonly id: string;
  readonly tool: string;
  readonly label: string;
  readonly failed?: boolean;
  readonly offloadedArtifactId?: string;
}

export interface AgentReasoningRecord {
  readonly id: string;
  readonly text: string;
  readonly redacted?: boolean;
  readonly durationMs?: number;
}

/** A tool call paused by `beforeTool` awaiting an external operator approval decision. */
export interface PendingAgentToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly risk?: 'low' | 'medium' | 'high';
  readonly summary: string;
  readonly payload?: Record<string, unknown>;
}

/** Operator decision passed to `resumeAgentTurn` for one paused tool call. */
export type AgentToolApprovalDecision =
  | { readonly approved: true; readonly input?: Record<string, unknown> }
  | { readonly approved: false; readonly reason?: string };

/** JSON-serializable turn checkpoint returned when `stopReason === 'awaiting_approval'`. */
export interface AgentTurnCheckpoint {
  readonly version: 1;
  readonly agentId: string;
  readonly messages: readonly ModelMessage[];
  readonly completedToolResults: readonly ModelBlock[];
  readonly pendingToolCalls: readonly PendingAgentToolCall[];
  readonly remainingToolCalls: readonly { readonly id: string; readonly name: string; readonly input: Record<string, unknown> }[];
  readonly activeSkills: readonly string[];
  readonly steps: readonly AgentTurnStep[];
  readonly reasoning: readonly AgentReasoningRecord[];
  readonly blocks: readonly AssistantBlock[];
  readonly artifacts: readonly string[];
  readonly usage: ModelUsage;
  readonly modelSteps: number;
  readonly extraSystem?: string;
}

export interface AgentTurnResult {
  readonly agentId: string;
  readonly text: string;
  readonly reasoning: readonly AgentReasoningRecord[];
  readonly steps: readonly AgentTurnStep[];
  readonly blocks: readonly AssistantBlock[];
  readonly artifacts: readonly string[];
  readonly usage: ModelUsage;
  readonly totalTokens: number;
  readonly modelSteps: number;
  readonly stopReason: string;
  /** Logical session id used for this turn (populated when `sessionId`, `sessionStore`, or `sessionStoreUrl` is set). */
  readonly sessionId?: string;
  /** Populated when `stopReason === 'awaiting_approval'`. */
  readonly pendingToolCalls?: readonly PendingAgentToolCall[];
  /** JSON-serializable checkpoint to pass into `resumeAgentTurn` when `stopReason === 'awaiting_approval'`. */
  readonly checkpoint?: AgentTurnCheckpoint;
}

export interface RunAgentOptions {
  readonly model: AssistantModel;
  readonly fallbacks?: readonly FallbackEntry[];
  /** Optional hook invoked when `withModelFallback` switches providers/models on transient failure. */
  readonly onFallback?: WithModelFallbackOptions['onFallback'];
  readonly principal: AgentPrincipal;
  readonly history?: readonly ModelMessage[];
  readonly effort?: 'low' | 'medium' | 'high';
  readonly signal?: AbortSignal;
  readonly artifacts?: ArtifactStore;
  readonly sandbox?: SandboxAdapter;
  /** Optional interactive permission broker (`plan` / `ask` / `auto` + mid-turn approval suspension). */
  readonly permissions?: PermissionBroker;
  /** Optional logical session id propagated to permission requests, events, and durable session persistence. */
  readonly sessionId?: string;
  /**
   * Optional durable session & step-checkpoint store (e.g. `createPostgresAgentSessionStore(pool)`).
   * Automatically persists step checkpoints, paused approval checkpoints, and turn transcripts without
   * wiring `onStepCheckpoint` manually.
   */
  readonly sessionStore?: AgentSessionStore;
  /**
   * Optional PostgreSQL connection URL (`postgres://...`) used to automatically open and close a
   * `PostgresAgentSessionStore` for this turn or workflow execution.
   */
  readonly sessionStoreUrl?: string;
  /** Provision PostgreSQL agent tables when opening via `sessionStoreUrl` (default `true`). */
  readonly sessionStoreProvision?: boolean;
  /** Persist/hydrate session transcript in `sessionStore` (default `true`; set `false` when caller manages history directly). */
  readonly persistSession?: boolean;
  /** When `true` on `runAgentTurn`, resume from the latest persisted checkpoint for `sessionId` if one exists. */
  readonly resumeLatestCheckpoint?: boolean;
  /** Optional working directory recorded on persisted session rows (defaults to `process.cwd()`). */
  readonly sessionCwd?: string;
  /** Optional opener seam for `sessionStoreUrl` (primarily for tests and custom connection factories). */
  readonly openSessionStoreFromUrl?: (url: string, options?: OpenAgentSessionStoreOptions) => Promise<AgentSessionStore>;
  readonly query?: AgentToolContext['query'];
  readonly readRecord?: AgentToolContext['readRecord'];
  readonly emit?: (event: AgentEvent) => void;
  /** Optional callback invoked after each completed model+tool step with a JSON-serializable checkpoint for crash recovery. */
  readonly onStepCheckpoint?: (checkpoint: AgentTurnCheckpoint) => Promise<void> | void;
  /** Optional USD spend ceiling evaluated before each model step; stops with `stopReason: 'budget_exceeded'`. */
  readonly budget?: {
    readonly maxCostUsd: number;
    readonly inputCostPerMillion?: number;
    readonly outputCostPerMillion?: number;
  };
  /** Internal recursion guard for subagent delegation. */
  readonly depth?: number;
}

function hasRoleAccess(requiredRoles: readonly string[] | undefined, principal: AgentPrincipal): boolean {
  if (!requiredRoles || requiredRoles.length === 0) return true;
  return requiredRoles.some((role) => principal.roles.includes(role));
}

function isToolRunResult(value: unknown): value is ToolRunResult {
  return Boolean(value && typeof value === 'object' && 'summary' in value);
}

interface PendingCallStub {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

type TurnInit =
  | { readonly kind: 'start'; readonly userText: string }
  | {
      readonly kind: 'resume';
      readonly checkpoint: AgentTurnCheckpoint;
      readonly decisions: Readonly<Record<string, AgentToolApprovalDecision>>;
    };

function lastStringUserMessage(messages: readonly ModelMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === 'user' && typeof msg.content === 'string' && msg.content.trim()) {
      return msg.content;
    }
  }
  return undefined;
}

async function executeAgentTurn(agent: AgentDefinition, options: RunAgentOptions, init: TurnInit): Promise<AgentTurnResult> {
  if (!hasRoleAccess(agent.roles, options.principal)) {
    throw new AgentValidationError(`Principal "${options.principal.accountId}" is not authorized to run agent "${agent.id}".`);
  }
  if (init.kind === 'resume') {
    if (init.checkpoint.version !== 1 || init.checkpoint.agentId !== agent.id) {
      throw new AgentValidationError(`Checkpoint does not match agent "${agent.id}".`);
    }
  }

  const resolvedStore = await resolveAgentSessionStore({
    sessionStore: options.sessionStore,
    sessionStoreUrl: options.sessionStoreUrl,
    provision: options.sessionStoreProvision ?? true,
    openFromUrl: options.openSessionStoreFromUrl,
  });

  try {
    const effectiveSessionId = options.sessionId ?? (resolvedStore ? `agent_${agent.id}_${randomUUID().slice(0, 12)}` : undefined);
    const shouldPersistSession = Boolean(resolvedStore && effectiveSessionId && options.persistSession !== false);
    const existingSession: StoredAgentSession | undefined =
      resolvedStore && effectiveSessionId && shouldPersistSession ? await resolvedStore.store.loadSession(effectiveSessionId) : undefined;

    let effectiveInit: TurnInit = init;
    if (init.kind === 'start' && options.resumeLatestCheckpoint && resolvedStore && effectiveSessionId) {
      const storedCp = await resolvedStore.store.loadLatestCheckpoint(effectiveSessionId);
      if (storedCp && storedCp.checkpoint.version === 1 && storedCp.checkpoint.agentId === agent.id) {
        effectiveInit = { kind: 'resume', checkpoint: storedCp.checkpoint, decisions: {} };
      }
    }

    const hydratedHistory: readonly ModelMessage[] | undefined = options.history !== undefined ? options.history : existingSession?.history;

    return await executeAgentTurnCore(agent, options, effectiveInit, {
      store: resolvedStore?.store,
      sessionId: effectiveSessionId,
      persistSession: shouldPersistSession,
      existingSession,
      hydratedHistory,
      originUserText: init.kind === 'start' ? init.userText : undefined,
    });
  } finally {
    await resolvedStore?.close();
  }
}

interface TurnPersistenceContext {
  readonly store?: AgentSessionStore;
  readonly sessionId?: string;
  readonly persistSession: boolean;
  readonly existingSession?: StoredAgentSession;
  readonly hydratedHistory?: readonly ModelMessage[];
  readonly originUserText?: string;
}

async function executeAgentTurnCore(
  agent: AgentDefinition,
  options: RunAgentOptions,
  init: TurnInit,
  persistence: TurnPersistenceContext,
): Promise<AgentTurnResult> {
  const depth = options.depth ?? 0;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const artifacts = options.artifacts ?? createMemoryArtifactStore();
  const emit = options.emit ?? (() => undefined);

  const toolCtx: AgentToolContext = {
    principal: options.principal,
    signal,
    artifacts,
    sandbox: options.sandbox,
    query: options.query,
    readRecord: options.readRecord,
    emitStep: (label) => emit({ event: 'running', data: { label } }),
  };

  /* Filter capabilities to those the principal's roles permit. */
  const availableSkills = (agent.skills ?? []).filter((skill) => hasRoleAccess(skill.roles, options.principal));
  const activeSkills = new Map<string, SkillDefinition>();
  const toolMap = new Map<string, ToolDefinition>();
  for (const tool of agent.tools ?? []) {
    if (hasRoleAccess(tool.roles, options.principal)) toolMap.set(tool.name, tool);
  }
  const blockMap = new Map<string, BlockDefinition>();
  for (const block of agent.blocks ?? []) {
    if (hasRoleAccess(block.roles, options.principal)) blockMap.set(block.name, block);
  }
  const subagentMap = new Map<string, AgentDefinition>();
  if (depth < MAX_DELEGATION_DEPTH) {
    for (const child of agent.subagents ?? []) {
      if (hasRoleAccess(child.roles, options.principal)) subagentMap.set(child.id, child);
    }
  }

  const activateSkill = (skill: SkillDefinition) => {
    activeSkills.set(skill.name, skill);
    const unlockedTools: string[] = [];
    for (const t of skill.tools ?? []) {
      if (hasRoleAccess(t.roles, options.principal)) {
        toolMap.set(t.name, t);
        unlockedTools.push(t.name);
      }
    }
    const unlockedBlocks: string[] = [];
    for (const b of skill.blocks ?? []) {
      if (hasRoleAccess(b.roles, options.principal)) {
        blockMap.set(b.name, b);
        unlockedBlocks.push(b.name);
      }
    }
    return { unlockedTools, unlockedBlocks };
  };

  if (init.kind === 'resume') {
    for (const skillName of init.checkpoint.activeSkills) {
      const skill = availableSkills.find((s) => s.name === skillName);
      if (skill) activateSkill(skill);
    }
  }

  const buildSystem = (extraSystem?: string): string => {
    const parts = [agent.instructions.trim()];
    if (extraSystem?.trim()) parts.push(extraSystem.trim());
    if (availableSkills.length) {
      const skillLines = availableSkills.map((s) => `- ${s.name}: ${s.description}`);
      parts.push(`Available skills (call load_skill to load full playbook and tools):\n${skillLines.join('\n')}`);
    }
    if (activeSkills.size) {
      for (const skill of activeSkills.values()) {
        parts.push(`[Skill: ${skill.name}]\n${skill.instructions.trim()}`);
      }
    }
    if (blockMap.size) {
      const blockLines = [...blockMap.values()].map((b) => `- ${b.name}: ${b.description}`);
      parts.push(`Available UI blocks (call render_block to display):\n${blockLines.join('\n')}`);
    }
    if (subagentMap.size) {
      const subLines = [...subagentMap.values()].map((s) => `- ${s.id}: ${s.description ?? s.instructions.slice(0, 100)}`);
      parts.push(`Available subagents (call delegate to run an isolated subtask):\n${subLines.join('\n')}`);
    }
    return parts.join('\n\n');
  };

  let extraSystem: string | undefined;
  if (init.kind === 'start') {
    const baseSystem = buildSystem();
    const beforeTurnResult = await agent.hooks?.beforeTurn?.({ ...toolCtx, userText: init.userText, system: baseSystem });
    extraSystem = beforeTurnResult?.extraSystem;
  } else {
    extraSystem = init.checkpoint.extraSystem;
  }

  const buildTools = (): ModelTool[] => {
    const specs: ModelTool[] = [...toolMap.values()].map(toolDefinitionToSpec);
    if (availableSkills.length) {
      specs.push({
        name: 'load_skill',
        description: 'Load a skill playbook and unlock its scoped tools and UI blocks.',
        input_schema: {
          type: 'object',
          properties: { name: { type: 'string', enum: availableSkills.map((s) => s.name) } },
          required: ['name'],
          additionalProperties: false,
        },
      });
    }
    if (blockMap.size) {
      specs.push({
        name: 'render_block',
        description: 'Resolve and render a typed author-defined Generative UI block.',
        input_schema: {
          type: 'object',
          properties: {
            name: { type: 'string', enum: [...blockMap.keys()] },
            title: { type: 'string' },
            input: { type: 'object' },
          },
          required: ['name'],
          additionalProperties: false,
        },
      });
    }
    if (subagentMap.size) {
      specs.push({
        name: 'delegate',
        description: 'Delegate a focused subtask to a specialized subagent in an isolated context window.',
        input_schema: {
          type: 'object',
          properties: {
            agent: { type: 'string', enum: [...subagentMap.keys()] },
            task: { type: 'string' },
          },
          required: ['agent', 'task'],
          additionalProperties: false,
        },
      });
    }
    specs.push({
      name: 'read_artifact',
      description: 'Read a slice of an offloaded tool output artifact by id.',
      input_schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          offset: { type: 'integer' },
          length: { type: 'integer' },
        },
        required: ['id'],
        additionalProperties: false,
      },
    });
    return specs;
  };

  const fallbackEntries: FallbackEntry[] = [...(options.fallbacks ?? []), ...(agent.fallbackModels ?? []).map((model) => ({ model }))];
  const activeModel = fallbackEntries.length
    ? withModelFallback(options.model, fallbackEntries, options.onFallback ? { onFallback: options.onFallback } : undefined)
    : options.model;

  const priorHistory: readonly ModelMessage[] = persistence.hydratedHistory ?? [];
  const messages: ModelMessage[] =
    init.kind === 'start' ? [...priorHistory, { role: 'user', content: init.userText }] : [...init.checkpoint.messages];
  const maxSteps = agent.limits?.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxTokens = agent.limits?.maxTokens;
  const maxOutputTokens = agent.limits?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT;
  const defaultInlineCap = agent.limits?.maxInlineToolChars ?? DEFAULT_MAX_INLINE_CHARS;

  const usage: ModelUsage = init.kind === 'resume' ? { ...init.checkpoint.usage } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const textParts: string[] = [];
  const reasoningRecords: AgentReasoningRecord[] = init.kind === 'resume' ? [...init.checkpoint.reasoning] : [];
  const steps: AgentTurnStep[] = init.kind === 'resume' ? [...init.checkpoint.steps] : [];
  const blocks: AssistantBlock[] = init.kind === 'resume' ? [...init.checkpoint.blocks] : [];
  const artifactIds: string[] = init.kind === 'resume' ? [...init.checkpoint.artifacts] : [];
  let modelSteps = init.kind === 'resume' ? init.checkpoint.modelSteps : 0;
  let stopReason = 'end_turn';

  const executeSingleToolCall = async (
    call: PendingCallStub,
    execOpts: { readonly skipApprovalGate?: boolean } = {},
  ): Promise<ModelBlock> => {
    const { id, name, input } = call;
    emit({ event: 'running', data: { id, tool: name, label: `Running ${name}…` } });

    let resultText = '';
    let isError = false;
    let stepLabel = `Ran ${name}`;
    let emittedBlock: AssistantBlock | undefined;
    let offloadedId: string | undefined;

    try {
      if (name === 'load_skill') {
        const skillName = String(input.name ?? '');
        const skill = availableSkills.find((s) => s.name === skillName);
        if (!skill) throw new AgentValidationError(`Skill "${skillName}" is not available to this principal.`);
        const { unlockedTools, unlockedBlocks } = activateSkill(skill);
        stepLabel = `Loaded skill ${skill.name}`;
        resultText = JSON.stringify({
          loaded: skill.name,
          unlockedTools,
          unlockedBlocks,
        });
      } else if (name === 'render_block') {
        const blockName = String(input.name ?? '');
        const blockDef = blockMap.get(blockName);
        if (!blockDef) throw new AgentValidationError(`Block "${blockName}" is not available.`);
        const validated = validateInput(blockDef.input, input.input ?? {}, `block "${blockName}"`);
        const resolvedProps = await blockDef.resolve(validated, toolCtx);
        if (!resolvedProps) {
          stepLabel = `Skipped ${blockName} (no visible data)`;
          resultText = JSON.stringify({ shown: 'nothing', reason: 'Block suppressed because no authorized data matched.' });
        } else {
          const blockTitle = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : blockDef.title;
          emittedBlock = {
            kind: 'custom',
            name: blockDef.name,
            ...(blockTitle ? { title: blockTitle } : {}),
            props: resolvedProps,
          };
          stepLabel = `Rendered ${blockTitle ?? blockDef.name}`;
          resultText = JSON.stringify({ shown: blockDef.name, props: resolvedProps });
        }
      } else if (name === 'delegate') {
        const targetId = String(input.agent ?? '');
        const task = String(input.task ?? '').trim();
        const child = subagentMap.get(targetId);
        if (!child) throw new AgentValidationError(`Subagent "${targetId}" is not available.`);
        if (!task) throw new AgentValidationError('delegate requires a non-empty task.');
        const usedNow = usage.input + usage.output + Math.ceil(usage.cacheRead / 10) + usage.cacheWrite;
        const remainingTokens = maxTokens !== undefined ? Math.max(0, maxTokens - usedNow) : undefined;
        if (remainingTokens !== undefined && remainingTokens <= 0) {
          throw new AgentValidationError('Token budget exhausted; cannot delegate.');
        }
        const childMaxTokens =
          remainingTokens !== undefined
            ? child.limits?.maxTokens !== undefined
              ? Math.min(child.limits.maxTokens, remainingTokens)
              : remainingTokens
            : child.limits?.maxTokens;
        const boundedChild: AgentDefinition =
          childMaxTokens !== undefined ? { ...child, limits: { ...child.limits, maxTokens: childMaxTokens } } : child;
        const childResult = await runAgentTurn(boundedChild, task, {
          model: options.model,
          fallbacks: options.fallbacks,
          onFallback: options.onFallback,
          principal: options.principal,
          effort: options.effort,
          signal,
          artifacts,
          sandbox: options.sandbox,
          permissions: options.permissions,
          sessionId: options.sessionId,
          query: options.query,
          readRecord: options.readRecord,
          depth: depth + 1,
          emit: (childEvent) => {
            if (childEvent.event === 'running') {
              emit({
                event: 'running',
                data: { id, tool: `delegate:${child.id}`, label: `[${child.id}] ${String(childEvent.data.label ?? '')}` },
              });
            } else if (childEvent.event === 'permission_request' || childEvent.event === 'permission_resolved') {
              emit(childEvent);
            }
          },
        });
        usage.input += childResult.usage.input;
        usage.output += childResult.usage.output;
        usage.cacheRead += childResult.usage.cacheRead;
        usage.cacheWrite += childResult.usage.cacheWrite;
        for (const b of childResult.blocks) {
          blocks.push(b);
          emit({ event: 'block', data: { id: `${id}_${blocks.length}`, block: b } });
        }
        stepLabel = `Delegated to ${child.id} (${childResult.steps.length} steps)`;
        emit({ event: 'delegated', data: { id, agent: child.id, steps: childResult.steps.length } });
        resultText = JSON.stringify({
          agent: child.id,
          answer: childResult.text,
          steps: childResult.steps.map((s) => s.label),
        });
      } else if (name === 'read_artifact') {
        const artId = String(input.id ?? '');
        const artifact = await artifacts.get(artId);
        if (!artifact) throw new AgentValidationError(`Artifact "${artId}" was not found.`);
        const offset = typeof input.offset === 'number' && input.offset >= 0 ? Math.floor(input.offset) : 0;
        const length =
          typeof input.length === 'number' && input.length > 0 ? Math.min(defaultInlineCap, Math.floor(input.length)) : defaultInlineCap;
        const slice = artifact.content.slice(offset, offset + length);
        stepLabel = `Read artifact ${artId}`;
        resultText = JSON.stringify({
          id: artifact.id,
          offset,
          totalChars: artifact.content.length,
          hasMore: offset + slice.length < artifact.content.length,
          content: slice,
        });
      } else {
        const toolDef = toolMap.get(name);
        if (!toolDef) throw new AgentValidationError(`Tool "${name}" is not available to this principal.`);
        const validated = toolDef.jsonSchema
          ? validateJsonSchema(toolDef.jsonSchema, input, `tool "${name}"`)
          : validateInput(toolDef.input, input, `tool "${name}"`);
        const isReadOnly = toolDef.annotations?.readOnlyHint ?? toolDef.authority === 'readOnly';
        const isDestructive = toolDef.annotations?.destructiveHint === true;
        emit({
          event: 'tool_call',
          data: {
            id,
            name: toolDef.name,
            title: toolDef.name,
            kind: isReadOnly ? 'read' : isDestructive ? 'delete' : 'tool',
            input: validated,
            status: 'in_progress',
          },
        });
        if (options.permissions && !execOpts.skipApprovalGate) {
          const permInput = {
            id: `perm_${id}`,
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            agentId: agent.id,
            principal: options.principal,
            toolName: toolDef.name,
            title: toolDef.name,
            kind: (isReadOnly ? 'read' : isDestructive ? 'delete' : 'tool') as 'read' | 'delete' | 'tool',
            input: validated,
            readOnly: isReadOnly,
            destructive: isDestructive,
            scopeKey: toolDef.name,
          };
          if (!isReadOnly) {
            emit({ event: 'permission_request', data: { request: permInput } });
          }
          const decision = await options.permissions.authorize(permInput, signal);
          if (!isReadOnly) {
            emit({ event: 'permission_resolved', data: { requestId: permInput.id, decision } });
          }
          if (!isPermissionAllowed(decision)) {
            isError = true;
            stepLabel = `${toolDef.name}: denied`;
            resultText = JSON.stringify({
              denied: true,
              outcome: decision.outcome,
              reason: decision.reason ?? `Permission denied for tool "${toolDef.name}".`,
              ...(decision.feedback ? { feedback: decision.feedback } : {}),
            });
            await agent.hooks?.onProposal?.({ tool: toolDef.name, input: validated, denied: true, decision }, toolCtx);
            const stepRecord: AgentTurnStep = { id, tool: name, label: stepLabel, failed: true };
            steps.push(stepRecord);
            emit({ event: 'tool_call_update', data: { id, status: 'failed', label: stepLabel, error: resultText } });
            emit({ event: 'step', data: { ...stepRecord } });
            return { type: 'tool_result', tool_use_id: id, content: resultText, is_error: true };
          }
        }
        const raw = await toolDef.run(validated, toolCtx);
        const structured: ToolRunResult = isToolRunResult(raw) ? raw : { summary: raw };
        stepLabel = structured.label ?? `Ran ${toolDef.name}`;
        if (structured.block) emittedBlock = structured.block;
        const serialized = JSON.stringify(structured.summary ?? {});
        const cap = toolDef.maxInlineChars ?? defaultInlineCap;
        if (serialized.length > cap) {
          const stored = await artifacts.put({ tool: toolDef.name, content: serialized });
          offloadedId = stored.id;
          artifactIds.push(stored.id);
          emit({ event: 'artifact', data: { id: stored.id, tool: toolDef.name, bytes: stored.bytes } });
          resultText = JSON.stringify({
            offloaded: true,
            artifactId: stored.id,
            bytes: stored.bytes,
            preview: serialized.slice(0, Math.min(800, cap)),
            note: `Full output (${serialized.length} chars) offloaded to artifact "${stored.id}". Call read_artifact to inspect slices.`,
          });
        } else {
          resultText = serialized;
        }
      }
    } catch (error) {
      isError = true;
      const message = error instanceof AgentValidationError ? error.message : error instanceof Error ? error.message : String(error);
      stepLabel = `${name}: ${message}`;
      resultText = JSON.stringify({ error: message });
    }

    const afterDecision = await agent.hooks?.afterTool?.(
      { id, name, input },
      { result: resultText, isError, block: emittedBlock },
      toolCtx,
    );
    if (afterDecision?.result !== undefined) resultText = afterDecision.result;

    const stepRecord: AgentTurnStep = {
      id,
      tool: name,
      label: stepLabel,
      ...(isError ? { failed: true } : {}),
      ...(offloadedId ? { offloadedArtifactId: offloadedId } : {}),
    };
    steps.push(stepRecord);
    emit({
      event: 'tool_call_update',
      data: {
        id,
        status: isError ? 'failed' : 'completed',
        label: stepLabel,
        ...(isError ? { error: resultText } : { output: resultText.length <= 2000 ? resultText : `${resultText.slice(0, 2000)}…` }),
      },
    });
    emit({ event: 'step', data: { ...stepRecord } });

    if (emittedBlock) {
      blocks.push(emittedBlock);
      emit({ event: 'block', data: { id, block: emittedBlock } });
    }

    return {
      type: 'tool_result',
      tool_use_id: id,
      content: resultText,
      ...(isError ? { is_error: true } : {}),
    };
  };

  const buildPausedResult = (
    completedToolResults: ModelBlock[],
    pendingToolCalls: PendingAgentToolCall[],
    remainingToolCalls: PendingCallStub[],
  ): AgentTurnResult => {
    const totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    const checkpoint: AgentTurnCheckpoint = {
      version: 1,
      agentId: agent.id,
      messages: [...messages],
      completedToolResults: [...completedToolResults],
      pendingToolCalls: [...pendingToolCalls],
      remainingToolCalls: [...remainingToolCalls],
      activeSkills: [...activeSkills.keys()],
      steps: [...steps],
      reasoning: [...reasoningRecords],
      blocks: [...blocks],
      artifacts: [...artifactIds],
      usage: { ...usage },
      modelSteps,
      ...(extraSystem !== undefined ? { extraSystem } : {}),
    };
    emit({ event: 'permission_request', data: { paused: true, pendingToolCalls } });
    emit({ event: 'done', data: { stopReason: 'awaiting_approval', tokens: totalTokens } });
    return {
      agentId: agent.id,
      text: textParts.join(''),
      reasoning: reasoningRecords,
      steps,
      blocks,
      artifacts: artifactIds,
      usage,
      totalTokens,
      modelSteps,
      stopReason: 'awaiting_approval',
      ...(persistence.sessionId ? { sessionId: persistence.sessionId } : {}),
      pendingToolCalls,
      checkpoint,
    };
  };

  const persistPaused = async (paused: AgentTurnResult): Promise<AgentTurnResult> => {
    if (persistence.store && persistence.sessionId && paused.checkpoint) {
      await persistence.store.saveCheckpoint(persistence.sessionId, paused.checkpoint);
      if (persistence.persistSession) {
        const prevMeta = persistence.existingSession?.metadata ?? {};
        const pendingUserText =
          persistence.originUserText ??
          (typeof prevMeta.pendingUserText === 'string' ? prevMeta.pendingUserText : lastStringUserMessage(paused.checkpoint.messages));
        await persistence.store.saveSession({
          id: persistence.sessionId,
          cwd: options.sessionCwd ?? persistence.existingSession?.cwd ?? process.cwd(),
          mode: options.permissions?.getMode() ?? persistence.existingSession?.mode ?? 'ask',
          history: priorHistory,
          configValues: persistence.existingSession?.configValues ?? {},
          agentId: agent.id,
          ...((options.principal.tenantId ?? persistence.existingSession?.tenantId)
            ? { tenantId: options.principal.tenantId ?? persistence.existingSession?.tenantId }
            : {}),
          metadata: {
            ...prevMeta,
            paused: true,
            ...(pendingUserText ? { pendingUserText } : {}),
          },
        });
      }
    }
    return paused;
  };

  const runToolBatch = async (
    calls: readonly PendingCallStub[],
    existingResults: ModelBlock[],
  ): Promise<{ readonly paused?: AgentTurnResult; readonly results: ModelBlock[] }> => {
    const toolResults = [...existingResults];
    for (let idx = 0; idx < calls.length; idx++) {
      const stub = calls[idx]!;
      let input = stub.input;
      const hookDecision = await agent.hooks?.beforeTool?.({ id: stub.id, name: stub.name, input }, toolCtx);
      if (hookDecision?.pause) {
        const pendingCall: PendingAgentToolCall = {
          id: stub.id,
          name: stub.name,
          input: hookDecision.input ?? input,
          ...(hookDecision.pause.risk ? { risk: hookDecision.pause.risk } : {}),
          summary: hookDecision.pause.summary,
          ...(hookDecision.pause.payload ? { payload: hookDecision.pause.payload } : {}),
        };
        await agent.hooks?.onProposal?.(
          { tool: stub.name, input: pendingCall.input, paused: true, summary: pendingCall.summary, risk: pendingCall.risk },
          toolCtx,
        );
        return {
          paused: buildPausedResult(toolResults, [pendingCall], calls.slice(idx + 1)),
          results: toolResults,
        };
      }
      if (hookDecision?.allow === false) {
        const reason = hookDecision.reason ?? `Tool "${stub.name}" was blocked by policy hook.`;
        const step: AgentTurnStep = { id: stub.id, tool: stub.name, label: `${stub.name}: ${reason}`, failed: true };
        steps.push(step);
        emit({ event: 'step', data: { ...step } });
        toolResults.push({ type: 'tool_result', tool_use_id: stub.id, content: JSON.stringify({ error: reason }), is_error: true });
        continue;
      }
      if (hookDecision?.input) input = hookDecision.input;
      toolResults.push(await executeSingleToolCall({ id: stub.id, name: stub.name, input }));
    }
    return { results: toolResults };
  };

  // When resuming from an `awaiting_approval` checkpoint, settle pending & remaining tool calls first.
  if (init.kind === 'resume') {
    const resumedResults: ModelBlock[] = [...init.checkpoint.completedToolResults];
    for (const pendingCall of init.checkpoint.pendingToolCalls) {
      const decision = init.decisions[pendingCall.id];
      emit({
        event: 'permission_resolved',
        data: {
          requestId: pendingCall.id,
          decision: decision?.approved ? { outcome: 'allow_once' } : { outcome: 'reject_once', reason: decision?.reason },
        },
      });
      if (!decision || !decision.approved) {
        const reason = decision?.reason ?? `Approval denied for tool "${pendingCall.name}".`;
        const step: AgentTurnStep = { id: pendingCall.id, tool: pendingCall.name, label: `${pendingCall.name}: ${reason}`, failed: true };
        steps.push(step);
        emit({ event: 'tool_call_update', data: { id: pendingCall.id, status: 'failed', label: step.label, error: reason } });
        emit({ event: 'step', data: { ...step } });
        resumedResults.push({
          type: 'tool_result',
          tool_use_id: pendingCall.id,
          content: JSON.stringify({ denied: true, reason }),
          is_error: true,
        });
      } else {
        const finalInput = decision.input ?? pendingCall.input;
        resumedResults.push(
          await executeSingleToolCall({ id: pendingCall.id, name: pendingCall.name, input: finalInput }, { skipApprovalGate: true }),
        );
      }
    }
    const batch = await runToolBatch(init.checkpoint.remainingToolCalls, resumedResults);
    if (batch.paused) return await persistPaused(batch.paused);
    if (batch.results.length > 0) {
      messages.push({ role: 'user', content: batch.results });
    }
  }

  const estimateCostUsd = (): number => {
    const inputRate = options.budget?.inputCostPerMillion ?? 3;
    const outputRate = options.budget?.outputCostPerMillion ?? 15;
    return (usage.input / 1_000_000) * inputRate + (usage.output / 1_000_000) * outputRate;
  };

  const snapshotCheckpoint = (): AgentTurnCheckpoint => ({
    version: 1,
    agentId: agent.id,
    messages: [...messages],
    completedToolResults: [],
    pendingToolCalls: [],
    remainingToolCalls: [],
    activeSkills: [...activeSkills.keys()],
    steps: [...steps],
    reasoning: [...reasoningRecords],
    blocks: [...blocks],
    artifacts: [...artifactIds],
    usage: { ...usage },
    modelSteps,
    ...(extraSystem !== undefined ? { extraSystem } : {}),
  });

  for (let stepIndex = modelSteps; stepIndex <= maxSteps; stepIndex++) {
    const answerOnly = stepIndex === maxSteps;
    const totalUsed = usage.input + usage.output + Math.ceil(usage.cacheRead / 10) + usage.cacheWrite;
    if (maxTokens !== undefined && totalUsed >= maxTokens) {
      stopReason = 'token_limit';
      break;
    }
    if (options.budget !== undefined && estimateCostUsd() >= options.budget.maxCostUsd) {
      stopReason = 'budget_exceeded';
      break;
    }

    modelSteps += 1;
    const reasoningDrafts = new Map<string, { text: string; redacted?: boolean; durationMs?: number }>();
    const reply = await activeModel.stream(
      {
        model: agent.model ?? 'claude-sonnet-5-5',
        system: buildSystem(extraSystem),
        tools: buildTools(),
        messages,
        maxTokens: maxTokens !== undefined ? Math.min(maxOutputTokens, Math.max(1, maxTokens - totalUsed)) : maxOutputTokens,
        ...((options.effort ?? agent.effort) ? { effort: options.effort ?? agent.effort } : {}),
        ...(answerOnly ? { answerOnly: true as const } : {}),
      },
      {
        onText: (delta) => {
          textParts.push(delta);
          emit({ event: 'text', data: { delta } });
        },
        onReasoning: (ev) => {
          const entry = reasoningDrafts.get(ev.id) ?? { text: '' };
          if (ev.delta) entry.text += ev.delta;
          if (ev.redacted) entry.redacted = true;
          if (ev.durationMs !== undefined) entry.durationMs = ev.durationMs;
          reasoningDrafts.set(ev.id, entry);
          if (agent.reasoning !== 'hidden') {
            emit({ event: 'reasoning', data: { ...ev } });
          }
        },
      },
      signal,
    );

    usage.input += reply.usage.input;
    usage.output += reply.usage.output;
    usage.cacheRead += reply.usage.cacheRead;
    usage.cacheWrite += reply.usage.cacheWrite;
    stopReason = reply.stopReason;

    for (const [id, entry] of reasoningDrafts) {
      reasoningRecords.push({
        id,
        text: entry.text,
        ...(entry.redacted ? { redacted: true } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      });
    }

    messages.push({ role: 'assistant', content: reply.content });

    const rawCalls = reply.content.filter((b) => b.type === 'tool_use');
    if (!rawCalls.length || answerOnly) break;

    const callStubs: PendingCallStub[] = rawCalls.map((call, idx) => ({
      id: String(call.id ?? `call_${stepIndex}_${idx}`),
      name: String(call.name ?? ''),
      input: (call.input && typeof call.input === 'object' && !Array.isArray(call.input) ? call.input : {}) as Record<string, unknown>,
    }));

    const batch = await runToolBatch(callStubs, []);
    if (batch.paused) return await persistPaused(batch.paused);
    messages.push({ role: 'user', content: batch.results });
    const stepCp = snapshotCheckpoint();
    if (persistence.store && persistence.sessionId) {
      await persistence.store.saveCheckpoint(persistence.sessionId, stepCp);
    }
    await options.onStepCheckpoint?.(stepCp);
  }

  const totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  const finalText = textParts.join('');

  if (persistence.store && persistence.sessionId && persistence.persistSession) {
    const prevMeta = persistence.existingSession?.metadata ?? {};
    const { paused: _paused, pendingUserText: storedPendingUser, ...cleanMeta } = prevMeta;
    const nextHistory: ModelMessage[] = [...priorHistory];
    const userPrompt =
      init.kind === 'start'
        ? init.userText
        : typeof storedPendingUser === 'string' && storedPendingUser
          ? storedPendingUser
          : lastStringUserMessage(init.checkpoint.messages);
    if (userPrompt) {
      const lastPrev = nextHistory[nextHistory.length - 1];
      if (!(lastPrev?.role === 'user' && lastPrev.content === userPrompt)) {
        nextHistory.push({ role: 'user', content: userPrompt });
      }
    }
    if (finalText) {
      nextHistory.push({ role: 'assistant', content: finalText });
    }
    await persistence.store.saveSession({
      id: persistence.sessionId,
      cwd: options.sessionCwd ?? persistence.existingSession?.cwd ?? process.cwd(),
      mode: options.permissions?.getMode() ?? persistence.existingSession?.mode ?? 'ask',
      history: nextHistory,
      configValues: persistence.existingSession?.configValues ?? {},
      agentId: agent.id,
      ...((options.principal.tenantId ?? persistence.existingSession?.tenantId)
        ? { tenantId: options.principal.tenantId ?? persistence.existingSession?.tenantId }
        : {}),
      metadata: cleanMeta,
    });
  }

  const result: AgentTurnResult = {
    agentId: agent.id,
    text: finalText,
    reasoning: reasoningRecords,
    steps,
    blocks,
    artifacts: artifactIds,
    usage,
    totalTokens,
    modelSteps,
    stopReason,
    ...(persistence.sessionId ? { sessionId: persistence.sessionId } : {}),
  };
  emit({ event: 'done', data: { stopReason, tokens: totalTokens } });
  return result;
}

/**
 * Execute one full programmable agent turn with hooks, progressive skill disclosure,
 * custom tools, custom Generative UI blocks, artifact offloading, subagent delegation,
 * and optional serializable pause/resume approval checkpoints.
 */
export async function runAgentTurn(agent: AgentDefinition, userText: string, options: RunAgentOptions): Promise<AgentTurnResult> {
  return executeAgentTurn(agent, options, { kind: 'start', userText });
}

/**
 * Resume an agent turn paused with `stopReason: 'awaiting_approval'` or saved via
 * `onStepCheckpoint` from its JSON-serializable `AgentTurnCheckpoint` (safe to store
 * in SQLite/PostgreSQL across HTTP requests or process restarts).
 */
export async function resumeAgentTurn(
  agent: AgentDefinition,
  checkpoint: AgentTurnCheckpoint,
  decisions: Readonly<Record<string, AgentToolApprovalDecision>>,
  options: RunAgentOptions,
): Promise<AgentTurnResult> {
  return executeAgentTurn(agent, options, { kind: 'resume', checkpoint, decisions });
}

/* ============================================================================
 * Durable Workflow Bridge (Phase 4.1)
 * ========================================================================== */

/** Minimal durable workflow step interface compatible with Mistri's `WorkflowApi`. */
export interface DurableStepApi {
  run<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
  waitForEvent?<T = unknown>(eventName: string, options?: { timeout?: string }): Promise<T | null>;
}

/**
 * Bridge a `defineAgent` onto durable workflow step checkpoints (`step.run` + optional `waitForEvent`),
 * enabling restart-safe background research and human-in-the-loop approval workflows.
 *
 * When `options.sessionStore` or `options.sessionStoreUrl` is provided, step checkpoints,
 * paused approval checkpoints, and turn transcripts are persisted and resumed automatically
 * without manually wiring `onStepCheckpoint`.
 */
export function createDurableAgentWorkflow(
  agent: AgentDefinition,
  options: Omit<RunAgentOptions, 'signal' | 'history'> & {
    /** When true, persist each completed model+tool step checkpoint through `step.run`. */
    readonly stepGranular?: boolean;
  },
): {
  readonly id: string;
  execute(
    step: DurableStepApi,
    input: {
      prompt: string;
      sessionId?: string;
      checkpoint?: AgentTurnCheckpoint;
      decisions?: Readonly<Record<string, AgentToolApprovalDecision>>;
      /** When true, automatically load and resume the latest checkpoint stored for `sessionId`. */
      resumeFromStore?: boolean;
      approvalEvent?: string;
      approvalTimeout?: string;
    },
  ): Promise<{ turn: AgentTurnResult; approval?: unknown; lastCheckpoint?: AgentTurnCheckpoint; sessionId?: string }>;
} {
  return {
    id: `agent-workflow:${agent.id}`,
    async execute(step, input) {
      const resolvedStore = await resolveAgentSessionStore({
        sessionStore: options.sessionStore,
        sessionStoreUrl: options.sessionStoreUrl,
        provision: options.sessionStoreProvision ?? true,
        openFromUrl: options.openSessionStoreFromUrl,
      });

      try {
        const effectiveSessionId =
          input.sessionId ?? options.sessionId ?? (resolvedStore ? `agent_${agent.id}_${randomUUID().slice(0, 12)}` : undefined);

        let checkpointToResume = input.checkpoint;
        if (
          !checkpointToResume &&
          resolvedStore &&
          effectiveSessionId &&
          (input.resumeFromStore || (input.decisions && Object.keys(input.decisions).length > 0))
        ) {
          const stored = await resolvedStore.store.loadLatestCheckpoint(effectiveSessionId);
          if (stored && stored.checkpoint.version === 1 && stored.checkpoint.agentId === agent.id) {
            checkpointToResume = stored.checkpoint;
          }
        }

        let lastCheckpoint: AgentTurnCheckpoint | undefined;
        const { sessionStoreUrl: _url, ...restOptions } = options;
        const runOptions: RunAgentOptions = {
          ...restOptions,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(resolvedStore ? { sessionStore: resolvedStore.store } : {}),
          onStepCheckpoint: async (cp) => {
            lastCheckpoint = cp;
            if (options.stepGranular) {
              await step.run(`agent:${agent.id}:step:${cp.modelSteps}`, () => cp);
            }
            await options.onStepCheckpoint?.(cp);
          },
        };
        const turn = await step.run(`agent:${agent.id}:turn`, () =>
          checkpointToResume
            ? resumeAgentTurn(agent, checkpointToResume, input.decisions ?? {}, runOptions)
            : runAgentTurn(agent, input.prompt, runOptions),
        );
        if (turn.checkpoint) lastCheckpoint = turn.checkpoint;

        if (input.approvalEvent && step.waitForEvent) {
          const approval = await step.waitForEvent(input.approvalEvent, {
            ...(input.approvalTimeout ? { timeout: input.approvalTimeout } : {}),
          });
          return {
            turn,
            approval,
            ...(lastCheckpoint ? { lastCheckpoint } : {}),
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          };
        }
        return {
          turn,
          ...(lastCheckpoint ? { lastCheckpoint } : {}),
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        };
      } finally {
        await resolvedStore?.close();
      }
    },
  };
}

/* ============================================================================
 * Multi-Channel Ingress Binding (Phase 4.2 — Schedule, Email, Webhook/Slack)
 * ========================================================================== */

export type ChannelIngressKind = 'schedule' | 'email' | 'webhook' | 'slack';

export interface ChannelMessage {
  readonly channel: ChannelIngressKind;
  readonly sender?: string;
  readonly subject?: string;
  readonly text: string;
  readonly threadId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ChannelBindingOptions {
  readonly channel: ChannelIngressKind;
  readonly runAs: AgentPrincipal;
  readonly model: AssistantModel;
  readonly fallbacks?: readonly FallbackEntry[];
  readonly query?: AgentToolContext['query'];
  readonly readRecord?: AgentToolContext['readRecord'];
  readonly sandbox?: SandboxAdapter;
  readonly onReply?: (reply: AgentTurnResult, incoming: ChannelMessage) => Promise<void> | void;
}

/** Bind a `defineAgent` to an inbound channel (schedule, email, webhook, or Slack) under an explicit `runAs` principal. */
export function bindAgentChannel(
  agent: AgentDefinition,
  options: ChannelBindingOptions,
): {
  readonly channel: ChannelIngressKind;
  readonly agentId: string;
  handle(incoming: ChannelMessage, signal?: AbortSignal): Promise<AgentTurnResult>;
} {
  return {
    channel: options.channel,
    agentId: agent.id,
    async handle(incoming, signal) {
      const prompt = [
        `[Channel: ${incoming.channel}${incoming.sender ? ` | From: ${incoming.sender}` : ''}${incoming.subject ? ` | Subject: ${incoming.subject}` : ''}]`,
        incoming.text,
      ].join('\n');
      const result = await runAgentTurn(agent, prompt, {
        model: options.model,
        fallbacks: options.fallbacks,
        principal: options.runAs,
        signal,
        query: options.query,
        readRecord: options.readRecord,
        sandbox: options.sandbox,
      });
      await options.onReply?.(result, incoming);
      return result;
    },
  };
}

/* ============================================================================
 * External Agent Runtime Seam (Implemented by `@mistriwork/acp` and custom runners)
 * ========================================================================== */

export interface ExternalAgentTurnOptions {
  readonly principal: AgentPrincipal;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly mode?: PermissionMode;
  readonly permissions?: PermissionBroker;
  readonly sandbox?: SandboxAdapter;
  readonly signal?: AbortSignal;
  readonly emit?: (event: AgentEvent) => void;
}

/**
 * Unified runtime seam implemented by external agent adapters (such as `@mistriwork/acp`
 * driving Claude Code, Codex, or Gemini CLI) so Mistri Apps and workflows can execute
 * native `runAgentTurn` and external coding agents through one event and permission model.
 */
export interface ExternalAgentRuntime {
  readonly id: string;
  readonly kind: string;
  prompt(userText: string, options: ExternalAgentTurnOptions): Promise<AgentTurnResult>;
  setMode?(mode: PermissionMode): Promise<void> | void;
  cancel?(sessionId?: string): Promise<void> | void;
  close?(): Promise<void> | void;
}
