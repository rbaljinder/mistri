/**
 * Pure reducers/bridges connecting Mistri's `page.useAgentStream()` state
 * (`AgentStreamState` / `AgentStreamEvent`) directly to `@mistriwork/agent-ui`
 * primitives (`<AgentThread>`, `<ToolCallInspector>`, `<ApprovalQueue>`,
 * `<DiffSurface>`).
 */
import type { AgentThreadApproval, AgentThreadMessage, AgentThreadToolCall } from './agentIde.js';
import { parseUnifiedDiff, type DiffFile } from './diffParser.js';
import type { PermissionDetails } from './sessionControls.js';
import type { PlanStep } from './orchestrator.js';

export type AgentStreamStatusLike = 'idle' | 'connecting' | 'streaming' | 'done' | 'error';
export type AgentStreamConnectionStatusLike = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error';
export type AgentStreamTurnStatusLike = 'idle' | 'streaming' | 'paused' | 'done' | 'error';

export interface AgentStreamToolCallLike {
  readonly id: string;
  readonly name: string;
  readonly label?: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly input?: Readonly<Record<string, unknown>>;
  readonly output?: string;
}

export interface AgentStreamApprovalLike extends PermissionDetails {
  readonly id: string;
  readonly tool: string;
  readonly risk?: 'low' | 'medium' | 'high';
  readonly summary: string;
  readonly input?: Readonly<Record<string, unknown>>;
}

export interface AgentStreamDiffLike {
  readonly path: string;
  readonly patch: string;
  readonly oldText?: string;
  readonly newText?: string;
}

export interface AgentStreamPlanStepLike {
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
  readonly priority?: 'low' | 'medium' | 'high';
}

/** Structural subset of Mistri's `AgentStreamState` returned by `page.useAgentStream(sessionId)`. */
export interface AgentStreamSnapshot {
  readonly status: AgentStreamStatusLike;
  /** Optional SSE transport status (`'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error'`). */
  readonly connectionStatus?: AgentStreamConnectionStatusLike;
  /** Optional turn execution status (`'idle' | 'streaming' | 'paused' | 'done' | 'error'`). */
  readonly turnStatus?: AgentStreamTurnStatusLike;
  readonly text: string;
  readonly reasoning: string;
  readonly toolCalls: readonly AgentStreamToolCallLike[];
  readonly pendingApprovals: readonly AgentStreamApprovalLike[];
  readonly diffs: readonly AgentStreamDiffLike[];
  readonly plan?: readonly AgentStreamPlanStepLike[];
  readonly mode?: string | null;
  readonly error: string | null;
}

export interface StreamToMessageOptions {
  /** Stable message id for the streaming assistant turn. Defaults to `'streaming-turn'`. */
  readonly id?: string;
  /** Optional model badge displayed in the message header. */
  readonly model?: string;
  /** Optional timestamp string displayed in the message header. */
  readonly timestamp?: string;
}

function reviewFields({
  once,
  scope,
  checkout,
  patch,
  details,
  command,
  diffs,
  rawRequest,
  rawInput,
  rawLabel,
}: PermissionDetails): PermissionDetails {
  return {
    ...(once && { once }),
    ...(scope !== undefined && { scope }),
    ...(checkout !== undefined && { checkout }),
    ...(patch !== undefined && { patch }),
    ...(details && { details }),
    ...(command !== undefined && { command }),
    ...(diffs && { diffs }),
    ...(rawRequest !== undefined && { rawRequest }),
    ...(rawInput !== undefined && { rawInput }),
    ...(rawLabel !== undefined && { rawLabel }),
  };
}
export interface ApprovalQueueItem extends AgentThreadApproval {
  readonly sessionId?: string;
  readonly agentLabel?: string;
  readonly createdAt?: string;
}

export interface ToolCallRecord extends AgentThreadToolCall {
  readonly input?: Readonly<Record<string, unknown>>;
  readonly durationMs?: number;
  readonly error?: string;
}

/** Convert an `AgentStreamState` snapshot into an `AgentThreadMessage`, or `null` when idle and empty. */
export function streamStateToThreadMessage(stream: AgentStreamSnapshot, options?: StreamToMessageOptions): AgentThreadMessage | null {
  const hasPayload =
    stream.text.length > 0 ||
    stream.reasoning.length > 0 ||
    stream.toolCalls.length > 0 ||
    stream.pendingApprovals.length > 0 ||
    stream.error !== null;
  const turnInFlight = stream.turnStatus === 'streaming' || stream.turnStatus === 'paused';
  if (!hasPayload && !turnInFlight) return null;

  const content = stream.error ? (stream.text ? `${stream.text}\n\nError: ${stream.error}` : `Error: ${stream.error}`) : stream.text;
  const waiting = stream.pendingApprovals.length > 0;
  const isStreaming =
    !waiting && !stream.error && (stream.turnStatus !== undefined ? stream.turnStatus === 'streaming' : stream.status === 'streaming');

  return {
    id: options?.id ?? 'streaming-turn',
    role: 'assistant',
    content,
    ...(stream.reasoning ? { reasoning: stream.reasoning } : {}),
    ...(stream.toolCalls.length > 0
      ? {
          toolCalls: stream.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            ...(tc.label !== undefined ? { label: tc.label } : {}),
            status: tc.status,
            ...(tc.input !== undefined ? { input: tc.input } : {}),
            ...(tc.output !== undefined ? { output: tc.output } : {}),
          })),
        }
      : {}),
    ...(stream.pendingApprovals.length > 0
      ? {
          approvals: stream.pendingApprovals.map((ap) => ({
            id: ap.id,
            ...reviewFields(ap),
            tool: ap.tool,
            ...(ap.risk !== undefined ? { risk: ap.risk } : {}),
            summary: ap.summary,
            ...(ap.input !== undefined ? { input: ap.input } : {}),
          })),
        }
      : {}),
    ...(options?.model !== undefined ? { model: options.model } : {}),
    ...(options?.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
    ...(waiting ? { turnState: 'pending_decision' as const } : stream.turnStatus === 'paused' ? { turnState: 'paused' as const } : {}),
    streaming: isStreaming,
  };
}

/** Merge a live `AgentStreamState` onto persisted `AgentThreadMessage[]` history without duplicating by id. */
export function mergeStreamingTurn(
  messages: readonly AgentThreadMessage[],
  stream: AgentStreamSnapshot,
  options?: StreamToMessageOptions,
): AgentThreadMessage[] {
  const live = streamStateToThreadMessage(stream, options);
  if (!live) return [...messages];
  const idx = messages.findIndex((msg) => msg.id === live.id);
  if (idx === -1) return [...messages, live];
  const next = [...messages];
  next[idx] = live;
  return next;
}

/** Map `AgentStreamState.toolCalls` to `ToolCallRecord[]` for `<ToolCallInspector>`. */
export function streamStateToToolCalls(stream: AgentStreamSnapshot): ToolCallRecord[] {
  return stream.toolCalls.map((tc) => ({
    id: tc.id,
    name: tc.name,
    ...(tc.label !== undefined ? { label: tc.label } : {}),
    status: tc.status,
    ...(tc.input !== undefined ? { input: tc.input } : {}),
    ...(tc.output !== undefined ? { output: tc.output } : {}),
  }));
}

/** Map `AgentStreamState.pendingApprovals` to `ApprovalQueueItem[]` for `<ApprovalQueue>`. */
export function streamStateToApprovals(
  stream: AgentStreamSnapshot,
  meta?: { readonly sessionId?: string; readonly agentLabel?: string },
): ApprovalQueueItem[] {
  return stream.pendingApprovals.map((ap) => ({
    id: ap.id,
    ...reviewFields(ap),
    tool: ap.tool,
    ...(ap.risk !== undefined ? { risk: ap.risk } : {}),
    summary: ap.summary,
    ...(ap.input !== undefined ? { input: ap.input } : {}),
    ...(meta?.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    ...(meta?.agentLabel !== undefined ? { agentLabel: meta.agentLabel } : {}),
  }));
}

/** Parse `AgentStreamState.diffs` into `DiffFile[]` ready for `<DiffView>` or `<DiffSurface>`. */
export function streamStateToDiffFiles(stream: AgentStreamSnapshot): DiffFile[] {
  const out: DiffFile[] = [];
  for (const entry of stream.diffs) {
    const parsed = parseUnifiedDiff(entry.patch);
    if (parsed.length > 0) {
      out.push(...parsed);
    } else {
      out.push({
        path: entry.path,
        patch: entry.patch,
        status: entry.oldText === undefined && entry.newText !== undefined ? 'A' : 'M',
      });
    }
  }
  return out;
}

/** Map `AgentStreamState.plan` into `PlanStep[]` ready for `<PlanView>`. */
export function streamStateToPlanSteps(stream: AgentStreamSnapshot): PlanStep[] {
  const entries = stream.plan ?? [];
  return entries.map((entry, idx) => ({
    id: `plan-${idx + 1}`,
    title: entry.content,
    status: entry.status === 'completed' ? 'completed' : entry.status === 'in_progress' ? 'in_progress' : 'pending',
    ...(entry.priority ? { detail: entry.priority } : {}),
  }));
}
