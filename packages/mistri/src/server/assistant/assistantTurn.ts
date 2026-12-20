/**
 * One turn of a conversation: the model is asked, its text streams to the
 * panel as it is written, the tools it calls are answered as the person, and
 * it is asked again with their results — until it answers, proposes a change,
 * reaches a cap, or the person stops it.
 *
 * Every step is appended to the conversation's events as it happens, so a
 * restart, a second device or a reload resumes where the turn was: a
 * proposal waiting for the person is the conversation's `awaiting` state, and
 * its outcome (resolveProposal) continues the same turn. The model's content
 * is kept exactly as it came, thinking and its signatures too, so every call
 * after the first is the previous one's prefix.
 */
import { inSpan } from '@mistriwork/engine/adapters/telemetry/trace.js';
import { DEFAULT_ASSISTANT_STEPS, resolveAgentAssistant, type AppAssistant, type AppAssistantAgent } from '../../shared/appAssistant.js';
import type { AssistantAttachment, AssistantAttachmentMeta } from '../../shared/appAssistantAttachments.js';
import { estimateModelCostUsd } from '../../shared/appAssistantRouting.js';
import type { AssistantOwner, AssistantStore, ConversationState, StoredEvent } from '../../adapters/assistant/assistantStore.js';
import { attachmentBlocksOf } from './assistantAttachments.js';
import type { createAssistantCostGuard } from './assistantCostBudget.js';
import type { AssistantModel, ModelBlock, ModelMessage, ModelTool, ModelUsage } from './assistantModel.js';
import type { ModelRefusal } from './assistantModelRefusal.js';
import {
  answerTool,
  partialBlockFromJson,
  runningLabel,
  type AssistantBlock,
  type DisplayItem,
  type Proposal,
  type ToolSession,
} from './assistantTools.js';
import { catalogFromPayload, estimateTokens, systemPrompt, toolSpecs } from './assistantCatalog.js';

const MAX_OUTPUT = 4096;
/** Past this many tokens of history, the earlier part is summarised before the next call. */
const COMPACT_AT = 100_000;

export type Emit = (event: string, data: unknown) => void;

interface ToolResultRecord {
  id: string;
  /** Null while the proposal it answers waits for the person. */
  content: string | null;
  isError?: true;
}
type Outcome = { id: string; status: 'done' | 'declined' | 'failed'; detail?: string };

/** What the panel draws, rebuilt from the events: the same items a live turn streams. */
export type PanelItem =
  | { type: 'person'; seq: number; text: string; attachments?: readonly AssistantAttachmentMeta[] }
  | { type: 'reasoning'; id: string; text: string; redacted?: true; durationMs?: number }
  | { type: 'text'; text: string }
  | { type: 'note'; text: string }
  | DisplayItem
  | { type: 'proposal'; id: string; proposal: Proposal; outcome?: Omit<Outcome, 'id'> };

const OUTCOME_WORDS: Record<Outcome['status'], string> = {
  done: 'The person confirmed it, and it was applied.',
  declined: 'The person declined it; it was not applied.',
  failed: 'The person confirmed it, and the application refused it.',
};
const outcomeText = (outcome: Outcome) => `${OUTCOME_WORDS[outcome.status]}${outcome.detail ? ` ${outcome.detail}` : ''}`;

/** A verb the person ran themselves from what the conversation drew — a record's card, a table's row — and what came of it. */
export interface Acted {
  resource: string;
  action: string;
  label: string;
  key: Record<string, unknown>;
  record?: string;
  status: 'done' | 'failed';
  detail?: string;
}
/** The person's words for it, in the conversation. */
export const actedNote = (acted: Acted): string =>
  `${acted.label}${acted.record ? ` on ${acted.record}` : ''}: ${acted.status === 'done' ? 'applied' : `not applied${acted.detail ? ` (${acted.detail})` : ''}`}.`;
/* The model's: what the person did, said as a fact it reads, never as words it was asked to act on. */
export const ACTED_MARK = '(From the App, not typed:';
const actedText = (acted: Acted): string =>
  `${ACTED_MARK} the person ran ${acted.resource}.${acted.action} ("${acted.label}") on ${acted.resource}${acted.record ? ` ${JSON.stringify(acted.record)}` : ''} ${JSON.stringify(acted.key)}` +
  ` themselves, from what this conversation showed. ${acted.status === 'done' ? 'It was applied.' : `It was not applied.${acted.detail ? ` ${acted.detail}` : ''}`})`;

function outcomesOf(events: readonly StoredEvent[]): Map<string, Outcome> {
  const outcomes = new Map<string, Outcome>();
  for (const event of events) if (event.kind === 'outcome') outcomes.set((event.body as Outcome).id, event.body as Outcome);
  return outcomes;
}

/** The proposal still waiting for the person, if there is one. */
export function pendingProposal(events: readonly StoredEvent[]): Proposal | undefined {
  const outcomes = outcomesOf(events);
  for (const event of [...events].reverse()) {
    if (event.kind !== 'tool') continue;
    const { results, display } = event.body as { results: ToolResultRecord[]; display: DisplayItem[] };
    const waiting = results.find((result) => result.content === null && !outcomes.has(result.id));
    if (!waiting) return undefined;
    const item = display.find((each) => each.type === 'proposal' && each.id === waiting.id);
    return item?.type === 'proposal' ? item.proposal : undefined;
  }
  return undefined;
}

/* Thinking is the model's own, signed by it: another model is not handed it. A reply kept before the model was
   recorded (0.9.8 and earlier) is taken to be the current model's, as it almost always was. UI-only timing metadata
   (`durationMs`) is stripped before sending blocks back to the provider. */
const THINKING = new Set(['thinking', 'redacted_thinking']);
const wireBlock = (block: ModelBlock): ModelBlock => {
  if (!THINKING.has(block.type) || !('durationMs' in block)) return block;
  const { durationMs: _durationMs, ...rest } = block;
  return rest;
};
const replyFor = (body: Record<string, unknown>, model: string): ModelBlock[] => {
  const content = body.content as ModelBlock[];
  const kept = typeof body.model === 'string' && body.model !== model ? content.filter((block) => !THINKING.has(block.type)) : content;
  return kept.map(wireBlock);
};

function storedAttachmentsOf(raw: unknown): AssistantAttachmentMeta[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const list: AssistantAttachmentMeta[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as { name?: unknown; mediaType?: unknown; sizeBytes?: unknown };
    if (typeof rec.name === 'string' && typeof rec.mediaType === 'string' && typeof rec.sizeBytes === 'number') {
      list.push({
        name: rec.name,
        mediaType: rec.mediaType as AssistantAttachmentMeta['mediaType'],
        sizeBytes: rec.sizeBytes,
      });
    }
  }
  return list.length ? list : undefined;
}

/** The conversation as `model` reads it: alternating messages, a summary in place of what it covers. */
function messagesOf(events: readonly StoredEvent[], model: string, currentAttachments?: readonly AssistantAttachment[]): ModelMessage[] {
  const outcomes = outcomesOf(events);
  const summary = [...events].reverse().find((event) => event.kind === 'summary')?.body as { text: string; through: number } | undefined;
  const lastPersonSeq = currentAttachments?.length ? [...events].reverse().find((event) => event.kind === 'person')?.seq : undefined;
  const messages: ModelMessage[] = [];
  const user = (blocks: ModelBlock[]) => {
    const last = messages[messages.length - 1];
    if (last?.role === 'user') last.content = [...(last.content as ModelBlock[]), ...blocks];
    else messages.push({ role: 'user', content: blocks });
  };
  if (summary) user([{ type: 'text', text: `Earlier in this conversation, summarised:\n${summary.text}` }]);
  for (const event of events) {
    if (summary && event.seq <= summary.through) continue;
    const body = event.body as Record<string, unknown>;
    if (event.kind === 'person') {
      const blocks: ModelBlock[] = [];
      const combinedText = [body.text, body.context].filter(Boolean).join('\n\n');
      if (combinedText) blocks.push({ type: 'text', text: combinedText });
      if (lastPersonSeq !== undefined && event.seq === lastPersonSeq && currentAttachments?.length) {
        blocks.push(...attachmentBlocksOf(currentAttachments));
      } else {
        const past = storedAttachmentsOf(body.attachments);
        if (past?.length) {
          blocks.push({
            type: 'text',
            text: `[Attached earlier: ${past.map((a) => `${a.name} (${a.mediaType}, ${a.sizeBytes} bytes)`).join(', ')}]`,
          });
        }
      }
      if (blocks.length) user(blocks);
    } else if (event.kind === 'acted') {
      user([{ type: 'text', text: actedText(body as unknown as Acted) }]);
    } else if (event.kind === 'assistant') {
      const content = replyFor(body, model);
      if (content.length) messages.push({ role: 'assistant', content });
    } else if (event.kind === 'tool') {
      user(
        (body.results as ToolResultRecord[]).map((result) => {
          const outcome = outcomes.get(result.id);
          return {
            type: 'tool_result',
            tool_use_id: result.id,
            content: result.content ?? (outcome ? outcomeText(outcome) : 'Still waiting for the person.'),
            ...(result.isError ? { is_error: true } : {}),
          };
        }),
      );
    }
  }
  return answered(messages);
}

/* Every call the model made is answered, first in the message after it: a call with no result makes the provider
   refuse every later request, so a conversation whose results were never kept (a restart between the two writes, a
   store that refused them) could not be continued at all. What the events do not answer is answered here. */
const UNANSWERED = 'Not answered: the step was interrupted before its result was kept.';
function answered(messages: ModelMessage[]): ModelMessage[] {
  for (let at = 0; at < messages.length; at++) {
    const message = messages[at];
    if (message.role !== 'assistant' || typeof message.content === 'string') continue;
    const asked = message.content.filter((block) => block.type === 'tool_use').map((block) => String(block.id));
    if (!asked.length) continue;
    const next = messages[at + 1];
    const blocks = next?.role === 'user' ? (typeof next.content === 'string' ? [{ type: 'text', text: next.content }] : next.content) : [];
    const results = new Map(blocks.filter((block) => block.type === 'tool_result').map((block) => [String(block.tool_use_id), block]));
    if (asked.every((id) => results.has(id)) && blocks.slice(0, asked.length).every((block) => block.type === 'tool_result')) continue;
    const ordered: ModelBlock[] = asked.map(
      (id) => results.get(id) ?? { type: 'tool_result', tool_use_id: id, content: UNANSWERED, is_error: true },
    );
    const rest = blocks.filter((block) => block.type !== 'tool_result' || !asked.includes(String(block.tool_use_id)));
    const reply: ModelMessage = { role: 'user', content: [...ordered, ...rest] };
    if (next?.role === 'user') messages[at + 1] = reply;
    else messages.splice(at + 1, 0, reply);
  }
  return messages;
}

/** A stored proposal's outcome as the panel says it (`reviewOutcome`): decided in the review queue, on the record or
 * here, the conversation never heard of it, so a reload asks the store (assistantRoutes.ts). */
export type ReviewOutcomes = ReadonlyMap<string, Omit<Outcome, 'id'>>;

/** What a stored proposal's state says to the panel: nothing while it waits for a person. */
export function reviewOutcome(state: string): Omit<Outcome, 'id'> | undefined {
  if (state === 'approved') return { status: 'done' };
  if (state === 'dismissed' || state === 'expired') return { status: 'declined' };
  if (state === 'failed') return { status: 'failed' };
  return undefined;
}

/** The stored proposals (by their review id) a conversation's cards name and whose outcome its events do not say. */
export function undecidedReviews(events: readonly StoredEvent[]): string[] {
  const outcomes = outcomesOf(events);
  const ids: string[] = [];
  for (const event of events)
    if (event.kind === 'tool')
      for (const item of (event.body as { display: DisplayItem[] }).display)
        if (item.type === 'proposal' && item.proposal.review && !outcomes.has(item.id)) ids.push(item.proposal.review);
  return ids;
}

/** The panel's items, from the events, and from `reviewed` each stored proposal's outcome the events do not say. */
export function itemsOf(events: readonly StoredEvent[], reviewed?: ReviewOutcomes, options?: { showReasoning?: boolean }): PanelItem[] {
  const showReasoning = options?.showReasoning !== false;
  const outcomes = outcomesOf(events);
  const items: PanelItem[] = [];
  for (const event of events) {
    const body = event.body as Record<string, unknown>;
    if (event.kind === 'person') {
      const attachments = storedAttachmentsOf(body.attachments);
      items.push({ type: 'person', seq: event.seq, text: String(body.text ?? ''), ...(attachments ? { attachments } : {}) });
    } else if (event.kind === 'assistant') {
      const blocks = body.content as ModelBlock[];
      const durations = Array.isArray(body.reasoningDurations) ? (body.reasoningDurations as Array<number | undefined>) : undefined;
      let rIndex = 0;
      let textBuf = '';
      const flushText = () => {
        if (textBuf) {
          items.push({ type: 'text', text: textBuf });
          textBuf = '';
        }
      };
      for (const block of blocks) {
        if (block.type === 'text') {
          textBuf += String(block.text ?? '');
        } else if (showReasoning && block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          flushText();
          const durationMs = durations?.[rIndex];
          items.push({
            type: 'reasoning',
            id: `r_${event.seq}_${rIndex++}`,
            text: block.thinking,
            ...(typeof durationMs === 'number' ? { durationMs } : {}),
          });
        } else if (showReasoning && block.type === 'redacted_thinking') {
          flushText();
          const durationMs = durations?.[rIndex];
          items.push({
            type: 'reasoning',
            id: `r_${event.seq}_${rIndex++}`,
            text: '',
            redacted: true,
            ...(typeof durationMs === 'number' ? { durationMs } : {}),
          });
        }
      }
      flushText();
    } else if (event.kind === 'tool') {
      for (const item of body.display as DisplayItem[]) {
        if (item.type !== 'proposal') items.push(item);
        else {
          const outcome = outcomes.get(item.id) ?? (item.proposal.review ? reviewed?.get(item.proposal.review) : undefined);
          items.push({
            ...item,
            ...(outcome ? { outcome: { status: outcome.status, ...(outcome.detail ? { detail: outcome.detail } : {}) } } : {}),
          });
        }
      }
    } else if (event.kind === 'note') items.push({ type: 'note', text: String(body.text) });
    else if (event.kind === 'acted') items.push({ type: 'note', text: actedNote(body as unknown as Acted) });
  }
  return items;
}

interface TurnContext {
  store: AssistantStore;
  owner: AssistantOwner;
  conversation: string;
  model: AssistantModel;
  /** Optional provider/fallback resolver for delegated child subagents (passed by callers to keep turn logic cycle-free). */
  resolveModel?: (assistant: AppAssistant) => AssistantModel | undefined;
  assistant: AppAssistant;
  /** Un-narrowed top-level assistant definition, used to resolve sibling subagents on `delegate`. */
  baseAssistant?: AppAssistant;
  /** Currently active named agent (if the App declares `assistant.agents`). */
  activeAgent?: AppAssistantAgent;
  /** Viewer's verified roles, enforced when resolving delegated subagents. */
  viewerRoles?: readonly string[];
  system: string;
  tools: readonly ModelTool[];
  session: ToolSession;
  emit: Emit;
  /** Optional validated multimodal image & PDF attachments submitted for this turn (in-memory only, never stored as base64). */
  attachments?: readonly AssistantAttachment[];
  /** Optional per-turn effort override chosen in the composer when `assistant.effortPicker` is enabled. */
  effort?: AppAssistant['effort'];
  /** For tests: summarise past this many tokens instead of the default. */
  compactAt?: number;
  /** A tenant App's: what one customer may spend in a day, all its people together (the platform owner's policy). */
  tokensPerTenantPerDay?: number;
  /** A tenant App's: optional daily USD spend ceiling across all people in one tenant (from tenant policy). */
  usdPerTenantPerDay?: number;
  /** Optional per-tenant / per-role AI cost guard with soft-warning events and hard-stop enforcement (Epic 4.4). */
  costGuard?: ReturnType<typeof createAssistantCostGuard>;
  /** A tenant App's: why the assistant is no longer this customer's (the switch turned off), asked before every model
   * call so a switch turned off mid-answer stops the next call, not the next conversation. */
  withdrawn?: () => Promise<string | undefined>;
}

const MAX_DELEGATION_DEPTH = 2;
const MAX_SUBAGENT_STEPS = 4;

const total = (usage: ModelUsage) => usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
const costMicrosOf = (model: string, usage: ModelUsage) => Math.round(estimateModelCostUsd(model, usage) * 1_000_000);
const minDefined = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);
const formatUsdCap = (value: number) => `$${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
/* What a step weighs against `tokensPerTurn`: every step resends the turn so far, and its cached part is read at a
   tenth of the price. Counted whole, a five-step answer over a long catalog met a 60,000-token limit having said
   nothing (a field report). The day's spend is the bill and keeps counting it whole. */
const turnWeight = (usage: ModelUsage) => usage.input + usage.output + usage.cacheWrite + Math.ceil(usage.cacheRead / 10);
const today = () => new Date().toISOString().slice(0, 10);
const now = () => new Date().toISOString();

/** Why the next model call may not be made, or nothing. */
async function capReached(context: TurnContext, spentThisTurn: number): Promise<string | undefined> {
  const { limits } = context.assistant;
  if (limits.tokensPerTurn !== undefined && spentThisTurn >= limits.tokensPerTurn)
    return 'This answer reached its length limit. Ask again to continue.';
  const withdrawn = await context.withdrawn?.();
  if (withdrawn) return withdrawn;
  if (context.costGuard) {
    const decision = context.costGuard.check({
      tenantId: context.owner.tenant,
      roles: context.viewerRoles,
      runId: context.conversation,
    });
    for (const warning of decision.warnings) context.emit('budget_warning', warning);
    if (!decision.allowed) return decision.reason ?? 'AI budget ceiling reached.';
  }
  const perTenant = context.tokensPerTenantPerDay;
  const usdPerTenant = minDefined(limits.usdPerTenantPerDay, context.usdPerTenantPerDay);
  const hasTokenCap = limits.tokensPerPersonPerDay !== undefined || limits.tokensPerDay !== undefined || perTenant !== undefined;
  const hasUsdCap = limits.usdPerPersonPerDay !== undefined || limits.usdPerDay !== undefined || usdPerTenant !== undefined;
  if (!hasTokenCap && !hasUsdCap) return undefined;
  const spent = await context.store.spent(context.owner, today());
  if (limits.tokensPerPersonPerDay !== undefined && spent.person >= limits.tokensPerPersonPerDay)
    return 'You have reached your assistant limit for today.';
  if (perTenant !== undefined && spent.tenant >= perTenant) return "This customer's assistant has reached its limit for today.";
  if (limits.tokensPerDay !== undefined && spent.app >= limits.tokensPerDay) return "The App's assistant has reached its limit for today.";
  const personUsd = spent.personUsd ?? 0;
  const tenantUsd = spent.tenantUsd ?? 0;
  const appUsd = spent.appUsd ?? 0;
  if (limits.usdPerPersonPerDay !== undefined && personUsd >= limits.usdPerPersonPerDay)
    return `You have reached your daily assistant spend limit (${formatUsdCap(limits.usdPerPersonPerDay)}).`;
  if (usdPerTenant !== undefined && tenantUsd >= usdPerTenant)
    return `This customer's assistant has reached its daily spend limit (${formatUsdCap(usdPerTenant)}).`;
  if (limits.usdPerDay !== undefined && appUsd >= limits.usdPerDay)
    return `The App's assistant has reached its daily spend limit (${formatUsdCap(limits.usdPerDay)}).`;
  return undefined;
}

async function append(context: TurnContext, kind: string, body: unknown, state: ConversationState = 'idle') {
  await context.store.append(context.owner, context.conversation, [{ kind, body }], state, now());
}

async function compactIfLong(context: TurnContext, events: StoredEvent[]): Promise<number | undefined> {
  const lastPerson = [...events].reverse().find((event) => event.kind === 'person');
  if (!lastPerson) return undefined;
  const before = events.filter((event) => event.seq < lastPerson.seq);
  const model = context.assistant.model;
  if (!before.length || estimateTokens(JSON.stringify(messagesOf(events, model))) < (context.compactAt ?? COMPACT_AT)) return undefined;
  const messages = messagesOf(before, model);
  const ask: ModelBlock = {
    type: 'text',
    text: 'Summarise this conversation so far for your own later use: what was asked, what was found (with ids and addresses), what was proposed and what came of it. Plain text, under 300 words.',
  };
  const last = messages[messages.length - 1];
  if (last?.role === 'user') last.content = [...(last.content as ModelBlock[]), ask];
  else messages.push({ role: 'user', content: [ask] });
  const reply = await context.model.stream(
    { model: context.assistant.model, system: context.system, tools: context.tools, messages, maxTokens: 1024 },
    () => undefined,
    context.session.signal,
  );
  const text = reply.content
    .filter((block) => block.type === 'text')
    .map((block) => String(block.text))
    .join('')
    .trim();
  if (text) await append(context, 'summary', { text, through: lastPerson.seq - 1 });
  await context.store.spend(context.owner, today(), total(reply.usage), costMicrosOf(context.assistant.model, reply.usage));
  return turnWeight(reply.usage);
}

/**
 * Run a bounded read-only subagent delegation under the exact same viewer authority and loopback session.
 * Streams live `delegation` SSE updates (`running` → `done`/`error`) and returns a persisted `DisplayItem`
 * so reloading the conversation replays the exact delegation trace, child reasoning, and child blocks.
 */
async function runDelegation(
  context: TurnContext,
  use: { id: string; name: string; input: unknown },
  spentSoFar: number,
  depth = 1,
): Promise<{ result: string; isError?: true; display: DisplayItem[]; spent: number }> {
  const args = use.input && typeof use.input === 'object' && !Array.isArray(use.input) ? (use.input as Record<string, unknown>) : {};
  const targetId = typeof args.agent === 'string' ? args.agent.trim() : '';
  const task = typeof args.task === 'string' ? args.task.trim().slice(0, 1000) : '';
  const allowedSubs = context.activeAgent?.subagents ?? [];
  const baseAssistant = context.baseAssistant ?? context.assistant;
  if (depth > MAX_DELEGATION_DEPTH) {
    return {
      result: JSON.stringify({ error: 'Maximum subagent delegation depth reached.' }),
      isError: true,
      display: [{ type: 'step', id: use.id, tool: 'delegate', label: 'delegate: max depth reached', failed: true }],
      spent: 0,
    };
  }
  if (!targetId || !allowedSubs.includes(targetId) || !baseAssistant.agents?.[targetId]) {
    return {
      result: JSON.stringify({
        error: `Subagent "${targetId}" is not available here. Available: ${allowedSubs.join(', ') || 'none'}.`,
      }),
      isError: true,
      display: [{ type: 'step', id: use.id, tool: 'delegate', label: `delegate: unknown subagent "${targetId}"`, failed: true }],
      spent: 0,
    };
  }
  if (!task) {
    return {
      result: JSON.stringify({ error: 'delegate requires a non-empty task.' }),
      isError: true,
      display: [{ type: 'step', id: use.id, tool: 'delegate', label: 'delegate: missing task', failed: true }],
      spent: 0,
    };
  }
  let resolved: ReturnType<typeof resolveAgentAssistant>;
  try {
    resolved = resolveAgentAssistant(baseAssistant, targetId, context.viewerRoles);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Subagent is not permitted.';
    return {
      result: JSON.stringify({ error: message }),
      isError: true,
      display: [{ type: 'step', id: use.id, tool: 'delegate', label: `delegate: ${message}`, failed: true }],
      spent: 0,
    };
  }
  const target = resolved.agent!;
  // Subagents are strictly read/analyze/visualize: write proposals and memory mutations remain with the primary agent.
  const readOnlyExternal = resolved.assistant.externalTools
    ? Object.fromEntries(Object.entries(resolved.assistant.externalTools).filter(([, ext]) => ext.access !== 'write'))
    : undefined;
  const childAssistant: AppAssistant = {
    ...resolved.assistant,
    tools: resolved.assistant.tools.filter((tool) => tool !== 'run'),
    externalTools: readOnlyExternal && Object.keys(readOnlyExternal).length ? readOnlyExternal : undefined,
    mcpServers: undefined,
    memory: undefined,
    limits: {
      ...resolved.assistant.limits,
      steps: Math.min(resolved.assistant.limits.steps ?? MAX_SUBAGENT_STEPS, MAX_SUBAGENT_STEPS),
    },
  };
  const childAgent: AppAssistantAgent = depth < MAX_DELEGATION_DEPTH ? target : { ...target, subagents: undefined };
  const startedAt = Date.now();
  const baseDisplay: Extract<DisplayItem, { type: 'delegation' }> = {
    type: 'delegation',
    id: use.id,
    ...(context.activeAgent ? { fromAgent: context.activeAgent.id, fromAgentName: context.activeAgent.name } : {}),
    agent: target.id,
    agentName: target.name,
    task,
    status: 'running',
  };
  context.emit('delegation', baseDisplay);

  const tables = context.session.catalog.resources.map((each) => each.name);
  const childCatalog = catalogFromPayload(context.session.payload, childAssistant, tables, childAgent);
  const childSystem = systemPrompt(childCatalog, context.session.ask ? 'ask' : undefined);
  const childTools = toolSpecs(childAssistant, childAgent);
  const childSession: ToolSession = {
    ...context.session,
    assistant: childAssistant,
    catalog: childCatalog,
  };
  const showReasoning = childAssistant.reasoning !== 'hidden';
  const messages: ModelMessage[] = [{ role: 'user', content: [{ type: 'text', text: task }] }];
  const reasoningParts: string[] = [];
  const textParts: string[] = [];
  const childBlocks: AssistantBlock[] = [];
  let childSpent = 0;

  try {
    const maxSteps = childAssistant.limits.steps ?? MAX_SUBAGENT_STEPS;
    for (let step = 0; step <= maxSteps; step++) {
      if (context.session.signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
      const refused = await capReached(context, spentSoFar + childSpent);
      if (refused) throw new Error(refused);
      const last = step === maxSteps;
      let stepReasoning = '';
      const childModel = context.resolveModel?.(childAssistant) ?? context.model;
      const reply = await childModel.stream(
        {
          model: childAssistant.model,
          system: childSystem,
          tools: childTools,
          messages,
          maxTokens: 2048,
          ...(childAssistant.effort ? { effort: childAssistant.effort } : {}),
          ...(last ? { answerOnly: true as const } : {}),
        },
        {
          onText: () => undefined,
          onReasoning: (event) => {
            if (showReasoning && event.delta) stepReasoning += event.delta;
          },
        },
        context.session.signal,
      );
      childSpent += turnWeight(reply.usage);
      await context.store.spend(context.owner, today(), total(reply.usage), costMicrosOf(childAssistant.model, reply.usage));
      if (showReasoning && stepReasoning.trim()) reasoningParts.push(stepReasoning.trim());
      for (const block of reply.content) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) textParts.push(block.text.trim());
      }
      const uses =
        reply.stopReason === 'tool_use' && !last
          ? (reply.content.filter((block) => block.type === 'tool_use') as unknown as Array<{ id: string; name: string; input: unknown }>)
          : [];
      if (!uses.length) break;
      messages.push({ role: 'assistant', content: reply.content });
      const toolResults: ModelBlock[] = [];
      for (const childUse of uses) {
        if (context.session.signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
        if (childUse.name === 'delegate') {
          const nested = await runDelegation(
            { ...context, assistant: childAssistant, activeAgent: childAgent, session: childSession },
            childUse,
            spentSoFar + childSpent,
            depth + 1,
          );
          childSpent += nested.spent;
          toolResults.push({
            type: 'tool_result',
            tool_use_id: childUse.id,
            content: nested.result,
            ...(nested.isError ? { is_error: true } : {}),
          });
          continue;
        }
        const answer = await answerTool(childSession, childUse.name, childUse.input, childUse.id);
        for (const item of answer.display) {
          if (item.type === 'block') childBlocks.push(item.block);
        }
        toolResults.push({
          type: 'tool_result',
          tool_use_id: childUse.id,
          content: answer.result,
          ...(answer.isError ? { is_error: true } : {}),
        });
      }
      messages.push({ role: 'user', content: toolResults });
    }
    const summary = textParts.join('\n\n').slice(0, 2000) || `${target.name} completed analysis.`;
    const reasoning = reasoningParts.join('\n\n').slice(0, 2000) || undefined;
    const durationMs = Math.max(1, Date.now() - startedAt);
    const doneDisplay: Extract<DisplayItem, { type: 'delegation' }> = {
      ...baseDisplay,
      status: 'done',
      ...(reasoning ? { reasoning } : {}),
      summary,
      ...(childBlocks.length ? { blocks: childBlocks.slice(0, 4) } : {}),
      durationMs,
    };
    context.emit('delegation', doneDisplay);
    return {
      result: JSON.stringify({
        agent: target.id,
        agentName: target.name,
        summary,
        blocksDrawn: childBlocks.length,
      }),
      display: [doneDisplay],
      spent: childSpent,
    };
  } catch (error) {
    if (context.session.signal.aborted) throw error;
    const message = error instanceof Error ? error.message : 'Subagent delegation failed.';
    const errorDisplay: Extract<DisplayItem, { type: 'delegation' }> = {
      ...baseDisplay,
      status: 'error',
      summary: message,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
    context.emit('delegation', errorDisplay);
    return {
      result: JSON.stringify({ error: message }),
      isError: true,
      display: [errorDisplay],
      spent: childSpent,
    };
  }
}

/**
 * Continue the conversation from its events: called after the person's words
 * are appended, and after a proposal's outcome is. Ends `idle` or `awaiting`.
 */
export async function continueTurn(context: TurnContext): Promise<ConversationState> {
  const { emit, session } = context;
  const showReasoning = context.assistant.reasoning !== 'hidden';
  const effort = context.effort ?? context.assistant.effort;
  let spent = 0;
  let streamed = '';
  let pendingTools: Array<{ id: string; name: string; input: unknown }> = [];
  const finish = async (state: ConversationState, note?: string) => {
    if (note) {
      await append(context, 'note', { text: note }, state);
      emit('note', { text: note });
    }
    emit('done', { state, tokens: spent });
    return state;
  };
  try {
    /* A turn takes the rounds of tool calls the App allows (`limits.steps`), and then one more call that may only
       write: the person is owed an answer from what was read, not "Stopped after 8 steps" over a page of folded
       reads. A round whose every call was refused taught the model the language and read nothing, so it is not
       counted; twice the allowance of calls is the bound on that, whatever was refused. */
    const most = context.assistant.limits.steps ?? DEFAULT_ASSISTANT_STEPS;
    let counted = 0;
    for (let step = 0; ; step++) {
      const last = counted >= most || step >= most * 2;
      const refused = await capReached(context, spent);
      if (refused) return await finish('idle', refused);
      let events = await context.store.events(context.owner, context.conversation);
      if (step === 0) {
        const cost = await compactIfLong(context, events);
        if (cost !== undefined) {
          // Summarising history is a separate provider call. Even a reply
          // reporting zero tokens may have outlived the viewer's access.
          spent += cost;
          const stopped = await capReached(context, spent);
          if (stopped) return await finish('idle', stopped);
          events = await context.store.events(context.owner, context.conversation);
        }
      }
      streamed = '';
      const reasoningDurations: Array<number | undefined> = [];
      const emittedPartialBlocks = new Map<string, string>();
      const reply = await inSpan(
        `gen_ai.chat ${context.assistant.model}`,
        {
          kind: 'client',
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': context.assistant.model,
            'gen_ai.step': step,
          },
        },
        async (span) => {
          const out = await context.model.stream(
            {
              model: context.assistant.model,
              system: context.system,
              tools: context.tools,
              messages: messagesOf(events, context.assistant.model, context.attachments),
              maxTokens: MAX_OUTPUT,
              ...(effort ? { effort } : {}),
              ...(last ? { answerOnly: true as const } : {}),
            },
            {
              onText: (delta) => {
                streamed += delta;
                emit('text', { delta });
              },
              onReasoning: (event) => {
                if (event.done) reasoningDurations.push(event.durationMs);
                if (!showReasoning) return;
                emit('reasoning', { ...event, id: `s${step}_${event.id}` });
              },
              onToolDelta: (event) => {
                if (event.name !== 'show') return;
                const partial = partialBlockFromJson(context.assistant, event.inputJson);
                if (!partial) return;
                const sig = JSON.stringify(partial);
                if (emittedPartialBlocks.get(event.id) === sig) return;
                emittedPartialBlocks.set(event.id, sig);
                emit('block_delta', { id: event.id, block: partial, streaming: true });
              },
            },
            session.signal,
          );
          const costUsd = estimateModelCostUsd(context.assistant.model, out.usage);
          span.setAttributes({
            'gen_ai.response.finish_reason': out.stopReason,
            'gen_ai.usage.input_tokens': out.usage.input,
            'gen_ai.usage.output_tokens': out.usage.output,
            ...(out.usage.cacheRead ? { 'gen_ai.usage.cache_read_input_tokens': out.usage.cacheRead } : {}),
            ...(out.usage.cacheWrite ? { 'gen_ai.usage.cache_creation_input_tokens': out.usage.cacheWrite } : {}),
            ...(costUsd > 0 ? { 'gen_ai.usage.cost_usd': Math.round(costUsd * 1_000_000) / 1_000_000 } : {}),
          });
          return out;
        },
      );
      spent += turnWeight(reply.usage);
      const stepCostUsd = estimateModelCostUsd(context.assistant.model, reply.usage);
      await context.store.spend(context.owner, today(), total(reply.usage), Math.round(stepCostUsd * 1_000_000));
      if (context.costGuard) {
        const recorded = context.costGuard.record(
          { tenantId: context.owner.tenant, roles: context.viewerRoles, runId: context.conversation },
          total(reply.usage),
          stepCostUsd,
        );
        for (const warning of recorded.warnings) emit('budget_warning', warning);
      }
      const uses = reply.content.filter((block) => block.type === 'tool_use') as Array<{
        type: string;
        id: string;
        name: string;
        input: unknown;
      }>;
      // The last call was asked for words only; a tool it named all the same is not run.
      const calling = reply.stopReason === 'tool_use' && !last;
      pendingTools = calling ? uses.map(({ id, name, input }) => ({ id, name, input })) : [];
      /* A reply that stopped anywhere but at its tool calls keeps none of
         them: a tool_use with no result would make every later call invalid. */
      const kept = calling ? reply.content : reply.content.filter((block) => block.type !== 'tool_use');
      // The model that made it is kept with it: its thinking goes back to that model only.
      await append(context, 'assistant', {
        content: kept,
        usage: reply.usage,
        model: context.assistant.model,
        ...(reasoningDurations.length ? { reasoningDurations } : {}),
      });
      streamed = '';
      if (reply.stopReason === 'refusal') return await finish('idle', 'The model declined to answer that.');
      if (reply.stopReason === 'max_tokens') return await finish('idle', 'The answer was cut short. Ask again to continue.');
      if (last) {
        const wrote = kept.some((block) => block.type === 'text' && String(block.text ?? '').trim());
        return await finish('idle', wrote ? undefined : `Stopped after ${most} steps. Ask again to continue.`);
      }
      if (!pendingTools.length) return await finish('idle');
      const results: ToolResultRecord[] = [];
      const display: DisplayItem[] = [];
      let proposed = false;
      for (const use of pendingTools) {
        if (session.signal.aborted) break;
        emit('running', { id: use.id, tool: use.name, label: runningLabel(use.name, use.input) });
        if (use.name === 'delegate') {
          const delegated = await inSpan(
            'gen_ai.tool delegate',
            { kind: 'internal', attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'delegate' } },
            () => runDelegation(context, use, spent, 1),
          );
          spent += delegated.spent;
          results.push({
            id: use.id,
            content: delegated.result,
            ...(delegated.isError ? { isError: true as const } : {}),
          });
          display.push(...delegated.display);
          continue;
        }
        const isWriteExternal = Boolean(
          session.assistant.externalTools &&
          Object.hasOwn(session.assistant.externalTools, use.name) &&
          session.assistant.externalTools[use.name]?.access === 'write',
        );
        if ((use.name === 'run' || isWriteExternal) && proposed) {
          const refusal = JSON.stringify({ error: 'One change at a time: wait for the outcome of the first.' });
          results.push({ id: use.id, content: refusal, isError: true });
          continue;
        }
        const answer = await inSpan(
          `gen_ai.tool ${use.name}`,
          {
            kind: 'internal',
            attributes: {
              'gen_ai.operation.name': 'execute_tool',
              'gen_ai.tool.name': use.name,
            },
          },
          async (toolSpan) => {
            const out = await answerTool(session, use.name, use.input, use.id);
            if (out.isError) toolSpan.fail('tool_error');
            if (out.proposal) toolSpan.setAttribute('gen_ai.tool.proposed', true);
            return out;
          },
        );
        if (answer.proposal) proposed = true;
        results.push({
          id: use.id,
          content: answer.proposal ? null : answer.result,
          ...(answer.isError ? { isError: true as const } : {}),
        });
        for (const item of answer.display) emit(item.type, item);
        display.push(...answer.display);
      }
      if (session.signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError', results, display });
      // Still pending until kept: a store that refuses the results leaves the catch below to answer the calls.
      await append(context, 'tool', { results, display }, proposed ? 'awaiting' : 'idle');
      pendingTools = [];
      if (proposed) return await finish('awaiting');
      if (results.some((result) => !result.isError)) counted++;
    }
  } catch (error) {
    /* What was said stays said: a stopped stream keeps its text, and a stopped
       step answers its calls, so the conversation can always be continued. */
    const stopped = session.signal.aborted;
    /* A call stopped or cut off midway was still paid for: the usage it carries counts against the caps, or stopping
       answers over and over spent what the caps never saw. */
    const lost = (error as { usage?: ModelUsage } | null)?.usage;
    if (lost && total(lost) > 0) {
      spent += turnWeight(lost);
      await context.store.spend(context.owner, today(), total(lost), costMicrosOf(context.assistant.model, lost)).catch(() => {});
    }
    if (streamed) await append(context, 'assistant', { content: [{ type: 'text', text: streamed }], model: context.assistant.model });
    if (pendingTools.length) {
      const partial = (error as { results?: ToolResultRecord[]; display?: DisplayItem[] }).results ?? [];
      const answered = new Set(partial.map((result) => result.id));
      const results = [
        ...partial.map((result) =>
          result.content === null ? { ...result, content: 'Stopped by the person before it was confirmed.' } : result,
        ),
        ...pendingTools
          .filter((use) => !answered.has(use.id))
          .map((use) => ({ id: use.id, content: stopped ? 'Stopped by the person.' : 'Failed.', isError: true as const })),
      ];
      await append(context, 'tool', {
        results,
        display: ((error as { display?: DisplayItem[] }).display ?? []).filter((item) => item.type !== 'proposal'),
      });
    }
    const unavailable = !stopped && error instanceof Error && error.name === 'ModelUnavailable' ? (error as ModelRefusal) : undefined;
    const note = stopped ? 'Stopped.' : unavailable ? unavailable.message : 'The assistant could not answer just now.';
    /* The operator's account of it: the error's name, or a provider's refusal in our own words with the kind of error
       the provider named (its type, never its message) — never a message that may quote a row or a tool's answer. Unlogged, a refused key or a bug left the server's log empty. */
    if (!stopped)
      console.error(
        `mistri: an assistant answer failed (${unavailable ? (unavailable.operator ?? unavailable.message) : error instanceof Error ? error.name : 'error'})`,
      );
    await append(context, 'note', { text: note });
    if (!stopped) emit('error', { message: note });
    emit('done', { state: 'idle', tokens: spent });
    return 'idle';
  }
}
