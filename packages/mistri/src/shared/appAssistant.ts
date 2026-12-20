/** An App's assistant, as declared: who is offered it, which of the fixed
 * tools and blocks it may use, which of the App's verbs it may never propose,
 * and what it may spend. The declaration only narrows: every read and every
 * proposal is still the person's own, under their grants (docs/assistant.md). */

import { parseIcon, type AppIconName } from '@mistriwork/engine/shared/appIcons.js';
import { parseComponentDecl, parsePropDecls, type ComponentDecl, type ComponentPropDecl } from '@mistriwork/engine/shared/appComponents.js';
import {
  parseAssistantWebhooks,
  parseExternalTools,
  parseMcpServers,
  type AppAssistantExternalTool,
  type AppAssistantMcpServer,
  type AppAssistantWebhook,
} from './appAssistantExternal.js';
import { parseAssistantSkills, type AppAssistantSkill } from './appAssistantSkills.js';
import { parseAssistantProvider, parseFallbackModels, type AssistantProvider } from './appAssistantRouting.js';
import { parseAssistantAttachments, type AppAssistantAttachments } from './appAssistantAttachments.js';
import { parseBackgroundRuns, parseEvals } from './appAssistantRuns.js';

/** The tool core, the same for every App: discovery is a tool, not a preamble. */
export const ASSISTANT_TOOLS = ['find', 'describe', 'query', 'show', 'run'] as const;
type AssistantTool = (typeof ASSISTANT_TOOLS)[number];
/** The blocks the model may compose: the App's own components, never markup. */
export const ASSISTANT_BLOCKS = [
  'table',
  'metric',
  'metrics',
  'chart',
  'breakdown',
  'funnel',
  'board',
  'timeline',
  'gallery',
  'calendar',
  'record',
  'callout',
  'tabs',
] as const;
type AssistantBlockKind = (typeof ASSISTANT_BLOCKS)[number];
/** Where it is offered: a panel beside every room, with a record as its context, and a room of its own (`/{app}/assistant`). */
export const ASSISTANT_PLACEMENTS = ['panel', 'record', 'page'] as const;
/** Presentation surface modes the panel can switch between. */
const ASSISTANT_PRESENTATIONS = ['sidebar', 'floating', 'fullscreen'] as const;
type AssistantPresentation = (typeof ASSISTANT_PRESENTATIONS)[number];
/** How model reasoning / thinking traces are surfaced in the assistant UI. */
const ASSISTANT_REASONING = ['collapsed', 'expanded', 'hidden'] as const;
type AssistantReasoningVisibility = (typeof ASSISTANT_REASONING)[number];
export const ASSISTANT_EFFORTS = ['low', 'medium', 'high'] as const;
/** Scopes for durable assistant memory: per-person private notes, or shared app/tenant knowledge. */
const ASSISTANT_MEMORY_SCOPES = ['person', 'app'] as const;
type AssistantMemoryScope = (typeof ASSISTANT_MEMORY_SCOPES)[number];
/** The model an App gets unless it names one; the operator's key decides whether any is reachable. */
const DEFAULT_ASSISTANT_MODEL = 'claude-sonnet-5-5';
const TOKEN_LIMIT_KEYS = ['tokensPerTurn', 'tokensPerPersonPerDay', 'tokensPerDay'] as const;
const USD_LIMIT_KEYS = ['usdPerPersonPerDay', 'usdPerTenantPerDay', 'usdPerDay'] as const;
const LIMIT_KEYS = [...TOKEN_LIMIT_KEYS, ...USD_LIMIT_KEYS, 'steps'] as const;
const MAX_USD_DAILY_LIMIT = 1_000_000;
/** The rounds of tool calls one answer takes before it must be written, when the App names no figure. */
export const DEFAULT_ASSISTANT_STEPS = 8;
/** The most an App may ask for: every round resends the turn so far, so a long one is paid for many times over. */
const MAX_ASSISTANT_STEPS = 32;
/** What one person may spend in a UTC day when the App names no figure: an assistant is a bill the operator pays,
 * so an open sign-up is not an open tab. A modest day's use fits; an App that expects more names its own
 * `limits.tokensPerPersonPerDay`. */
export const DEFAULT_TOKENS_PER_PERSON_PER_DAY = 200_000;
/** How long a conversation untouched is kept, in days, when nothing says otherwise: every App's, and a tenant App's
 * unless its policy names `assistant.retentionDays`. */
export const ASSISTANT_RETENTION_DAYS = 90;
const KEYS = [
  'instructions',
  'roleInstructions',
  'starters',
  'model',
  'provider',
  'fallbackModels',
  'effort',
  'effortPicker',
  'reasoning',
  'presentations',
  'defaultPresentation',
  'roles',
  'tools',
  'exclude',
  'autoApproveCommands',
  'blocks',
  'placement',
  'limits',
  'budgets',
  'attachments',
  'agents',
  'defaultAgent',
  'customBlocks',
  'memory',
  'knowledge',
  'backgroundRuns',
  'evals',
  'externalTools',
  'mcpServers',
  'skills',
  'webhooks',
] as const;
const AGENT_ID = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_AGENTS = 16;
const AGENT_KEYS = [
  'name',
  'description',
  'icon',
  'instructions',
  'model',
  'provider',
  'fallbackModels',
  'effort',
  'starters',
  'roles',
  'tools',
  'exclude',
  'blocks',
  'customBlocks',
  'subagents',
  'limits',
  'memory',
  'knowledge',
  'skills',
] as const;
const CUSTOM_BLOCK_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const MAX_CUSTOM_BLOCKS = 32;
const CUSTOM_BLOCK_KEYS = ['description', 'title', 'component', 'props'] as const;
const MEMORY_KEYS = ['scopes', 'maxItems', 'sharedRoles'] as const;
const DEFAULT_MEMORY_ITEMS = 50;
const MAX_MEMORY_ITEMS = 200;
const KNOWLEDGE_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const MAX_KNOWLEDGE_SOURCES = 16;
const KNOWLEDGE_KEYS = ['resource', 'fields', 'title', 'description', 'where', 'roles', 'limit'] as const;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_KNOWLEDGE_LIMIT = 6;
const MAX_KNOWLEDGE_LIMIT = 12;
/** An empty conversation offers a few of the App's own questions, each a line the person sends with one press: at
    most six in any one place, however many the App declares for its different places. */
const MAX_STARTERS = 6;
const MAX_STARTER = 120;
const STARTER_KEYS = ['text', 'views', 'records', 'roles'] as const;

/**
 * A starter offered in some places only: in the named views (their own rooms, a list or a dashboard), on a record of
 * the named tables, or both; and to some people only, by `roles`. A starter that is a bare line is offered everywhere,
 * to everyone.
 *
 *   starters: ['Find stale deals', { text: 'Summarize this ticket', records: ['incident'] }, { text: 'Who is behind?', roles: ['manager'] }]
 */
export interface AssistantStarter {
  text: string;
  /** View keys: offered while one of these views is the room. */
  views?: string[];
  /** Table names: offered while a record of one of these tables is open. */
  records?: string[];
  /** Role names: offered to a person who holds one of them. The server leaves the rest out; a served starter carries none. */
  roles?: string[];
}

export interface AssistantLimits {
  /** Input and output tokens one turn may spend, every model call in it counted; a call's cached input (the turn so far,
   * read again) counts at a tenth, as it is billed. */
  tokensPerTurn?: number;
  /** One person's tokens in a UTC day, across their conversations; `DEFAULT_TOKENS_PER_PERSON_PER_DAY` when not named. */
  tokensPerPersonPerDay?: number;
  /** Every person's tokens in the App in a UTC day. */
  tokensPerDay?: number;
  /** One person's estimated USD spend in a UTC day, across their conversations. */
  usdPerPersonPerDay?: number;
  /** One tenant's estimated USD spend in a UTC day, across all its people. */
  usdPerTenantPerDay?: number;
  /** Every person's estimated USD spend in the App in a UTC day. */
  usdPerDay?: number;
  /** The rounds of tool calls one answer may take before it is written, 1 to `MAX_ASSISTANT_STEPS`; a round whose
   * every call was refused is not counted, and the answer after the last round is always words. */
  steps?: number;
}

/** An author-declared custom block the assistant may compose via `show({ kind: 'custom', name, props })`. */
interface AppAssistantCustomBlock {
  /** Short description shown to the model in the system prompt so it knows when and how to draw this block. */
  description: string;
  /** Optional default heading for the block when the model omits `title`. */
  title?: string;
  /** Optional custom React component compiled and served through Mistri's component pipeline. */
  component?: ComponentDecl;
  /** Validated JSON-safe props schema the model may pass when drawing this block. */
  props?: Record<string, ComponentPropDecl>;
}

/** Durable scoped memory settings for an App's assistant. */
export interface AppAssistantMemory {
  /** Which memory scopes are enabled: `'person'` (private per signed-in user) and/or `'app'` (shared across the App/tenant). */
  scopes: AssistantMemoryScope[];
  /** Maximum retained memories per scope/owner (1–200, default 50). */
  maxItems: number;
  /** Roles allowed to write or delete `'app'`-scoped shared memories. Absent, everyone who may open the assistant. */
  sharedRoles?: string[];
}

/** Viewer-safe memory summary served in `/api/app` (never leaks `sharedRoles`). */
export interface ServedAssistantMemory {
  scopes: AssistantMemoryScope[];
  maxItems: number;
  canWriteShared?: boolean;
}

/** A declarative, authority-scoped knowledge source backed by an App resource/table. */
export interface AppAssistantKnowledgeSource {
  id: string;
  /** Resource/table name in the App; searches run strictly through the viewer's own grants and row policies. */
  resource: string;
  /** Text columns searched and excerpted for grounded citations. */
  fields: string[];
  /** Optional column naming the record/document title; defaults to the first field or record label. */
  title?: string;
  /** Short description shown to the model so it knows when to search this source. */
  description?: string;
  /** Optional static filter expression applied to every search of this source (e.g. `"status = 'published'"`). */
  where?: string;
  /** Optional roles permitted to query this source; stripped before serving to the browser. */
  roles?: string[];
  /** Maximum citations returned per search (1–12, default 6). */
  limit: number;
}

/** Viewer-safe knowledge source summary served in `/api/app`. */
export interface ServedAssistantKnowledge {
  id: string;
  resource: string;
  description?: string;
}

/** A named, role-scoped agent inside a multi-agent Mistri App. Always narrows the top-level assistant's authority. */
export interface AppAssistantAgent {
  id: string;
  name: string;
  description?: string;
  icon?: AppIconName;
  instructions?: string;
  model?: string;
  provider?: AssistantProvider;
  fallbackModels?: string[];
  effort?: (typeof ASSISTANT_EFFORTS)[number];
  starters?: Array<string | AssistantStarter>;
  roles?: string[];
  tools?: AssistantTool[];
  exclude?: string[];
  blocks?: AssistantBlockKind[];
  customBlocks?: string[];
  /** Named sibling agents this agent may delegate bounded read/analysis sub-tasks to. */
  subagents?: string[];
  limits?: AssistantLimits;
  /** `false` disables memory for this agent even when the top-level assistant enables it. */
  memory?: boolean;
  /** Subset of `assistant.knowledge` keys this agent may search. */
  knowledge?: string[];
  /** Subset of `assistant.skills` keys this agent may load on demand. */
  skills?: string[];
}

/** Viewer-safe agent summary served in `/api/app` (never leaks `roles` or internal instructions). */
export interface ServedAssistantAgent {
  id: string;
  name: string;
  description?: string;
  icon?: AppIconName;
  effort?: (typeof ASSISTANT_EFFORTS)[number];
  starters?: Array<string | AssistantStarter>;
  subagents?: string[];
}

export interface AppAssistant {
  /** What the App's assistant is for and how it should answer: the author's words, prefixed by the platform's own rules. */
  instructions?: string;
  /** Optional role-specific guidance keyed by declared role name (server-only; appended when viewer holds that role). */
  roleInstructions?: Record<string, string>;
  /** Questions an empty conversation offers, in the App's words: each sent as the person's own when pressed. A bare
      line is offered everywhere, a starter with `views` or `records` only there. */
  starters: Array<string | AssistantStarter>;
  model: string;
  /** Optional explicit provider; inferred from `model` when absent. */
  provider?: AssistantProvider;
  /** Optional ordered fallback models tried automatically on provider unavailability. */
  fallbackModels?: string[];
  effort?: (typeof ASSISTANT_EFFORTS)[number];
  /** Offer a per-turn reasoning effort selector in the assistant composer. */
  effortPicker?: boolean;
  /** How model reasoning / thinking traces appear in the UI: `'collapsed'` (default), `'expanded'`, or `'hidden'`. */
  reasoning: AssistantReasoningVisibility;
  /** Presentation modes offered by the assistant panel: `'sidebar'`, `'floating'`, `'fullscreen'`. */
  presentations: AssistantPresentation[];
  /** Default presentation mode when opening the panel before a reader chooses one. */
  defaultPresentation: AssistantPresentation;
  /** The roles offered the assistant; absent, everyone who may open the App. */
  roles?: string[];
  tools: AssistantTool[];
  /** Verbs it may never propose, as `resource.action` (an action's key, or `new` for the New form). */
  exclude: string[];
  /** Named low-risk business commands allowed to execute directly under the viewer's own grants & row policy. */
  autoApproveCommands?: string[];
  blocks: AssistantBlockKind[];
  placement: Array<(typeof ASSISTANT_PLACEMENTS)[number]>;
  limits: AssistantLimits;
  /** Optional per-tenant and per-role AI cost ceilings with soft-warning and hard-stop guards. */
  budgets?: {
    default?: {
      maxTokensPerDay?: number;
      maxUsdPerDay?: number;
      maxTokensPerRun?: number;
      maxUsdPerRun?: number;
      softWarningRatio?: number;
    };
    tenants?: Record<
      string,
      {
        maxTokensPerDay?: number;
        maxUsdPerDay?: number;
        maxTokensPerRun?: number;
        maxUsdPerRun?: number;
        softWarningRatio?: number;
      }
    >;
    roles?: Record<
      string,
      {
        maxTokensPerDay?: number;
        maxUsdPerDay?: number;
        maxTokensPerRun?: number;
        maxUsdPerRun?: number;
        softWarningRatio?: number;
      }
    >;
  };
  /** Optional multimodal image & PDF attachment settings (`true` for defaults, or custom limits/allowlist). */
  attachments?: AppAssistantAttachments;
  /** Optional named agents for multi-agent Apps, each narrowing tools, blocks, starters, instructions, and roles. */
  agents?: Record<string, AppAssistantAgent>;
  /** Default agent key when `agents` is declared. */
  defaultAgent?: string;
  /** Optional author-declared interactive custom blocks the assistant may compose via `show({ kind: 'custom', name, props })`. */
  customBlocks?: Record<string, AppAssistantCustomBlock>;
  /** Optional scoped persistent memory (`person` and/or shared `app` notes). */
  memory?: AppAssistantMemory;
  /** Optional authority-scoped knowledge sources searchable with inline record citations. */
  knowledge?: Record<string, AppAssistantKnowledgeSource>;
  /** Optional durable background agent runs configuration and one-click run presets. */
  backgroundRuns?: AppAssistantBackgroundRuns;
  /** Optional declarative evaluation cases run on demand from the Trace & Eval console. */
  evals?: AppAssistantEvalCase[];
  /** Optional declarative outbound HTTP & MCP tool bridges. */
  externalTools?: Record<string, AppAssistantExternalTool>;
  /** Optional declarative MCP servers supporting live `tools/list` discovery. */
  mcpServers?: Record<string, AppAssistantMcpServer>;
  /** Optional progressive-disclosure skills loaded on demand via `load_skill`. */
  skills?: Record<string, AppAssistantSkill>;
  /** Optional signed inbound webhooks that launch durable background runs. */
  webhooks?: AppAssistantWebhook[];
}

/** Declarative expectations graded against an assistant eval run. */
export interface AppAssistantEvalExpect {
  answerMatches?: string;
  expectedTools?: string[];
  forbiddenTools?: string[];
  expectedBlocks?: string[];
  expectCitations?: boolean;
  expectReasoning?: boolean;
  maxTokens?: number;
  maxSteps?: number;
}

/** A declarative assistant evaluation case. */
export interface AppAssistantEvalCase {
  id: string;
  label: string;
  description?: string;
  prompt: string;
  agent?: string;
  roles?: string[];
  expect: AppAssistantEvalExpect;
}

/** Viewer-safe evaluation case summary served in `/api/app` (never leaks `roles`). */
export interface ServedAssistantEvalCase {
  id: string;
  label: string;
  description?: string;
  prompt: string;
  agent?: string;
  expect: AppAssistantEvalExpect;
}

/** A declarative one-click background run preset shown in the Run Monitor. */
export interface AppAssistantRunPreset {
  id: string;
  label: string;
  description?: string;
  prompt: string;
  agent?: string;
  roles?: string[];
}

/** A declarative cron-scheduled background run. */
export interface AppAssistantRunSchedule {
  id: string;
  label: string;
  description?: string;
  /** Five cron fields or @hourly, @daily, @weekly, @monthly. */
  every: string;
  /** Optional IANA timezone (defaults to App ui.timezone or UTC). */
  timezone?: string;
  prompt: string;
  agent?: string;
  roles?: string[];
  /** Whether enabled by default before a person toggles it (default true). */
  enabled: boolean;
}

/** A declarative record-change triggered background run. */
export interface AppAssistantRunTrigger {
  id: string;
  label: string;
  description?: string;
  resource: string;
  on: Array<'create' | 'update'>;
  fields?: string[];
  prompt: string;
  agent?: string;
  roles?: string[];
  /** Whether enabled by default before a person toggles it (default true). */
  enabled: boolean;
  /** Minimum seconds between automatic fires for the same record (default 60). */
  cooldownSeconds: number;
}

/** Durable background agent run settings for an App's assistant. */
export interface AppAssistantBackgroundRuns {
  /** Maximum active concurrent background runs per person (1–5, default 2). */
  maxConcurrent: number;
  /** Maximum tool rounds per background run (1–32, default 16). */
  maxSteps: number;
  /** Optional one-click background run playbooks/presets. */
  presets: AppAssistantRunPreset[];
  /** Optional cron-scheduled background runs. */
  schedules: AppAssistantRunSchedule[];
  /** Optional record-change event-triggered background runs. */
  triggers: AppAssistantRunTrigger[];
}

/** Viewer-safe background runs capability served in `/api/app` (never leaks `roles`). */
export interface ServedAssistantBackgroundRuns {
  maxConcurrent: number;
  maxSteps: number;
  presets: Array<{ id: string; label: string; description?: string; prompt: string; agent?: string }>;
  schedules?: Array<{
    id: string;
    label: string;
    description?: string;
    every: string;
    timezone?: string;
    agent?: string;
    enabled: boolean;
  }>;
  triggers?: Array<{
    id: string;
    label: string;
    description?: string;
    resource: string;
    on: Array<'create' | 'update'>;
    fields?: string[];
    agent?: string;
    enabled: boolean;
    cooldownSeconds: number;
  }>;
}

export interface AssistantContext {
  roles: readonly string[] | undefined;
  /** Each resource's action keys, so an exclusion names a verb that exists. */
  actions: Readonly<Record<string, readonly string[]>>;
  /** Each view's key and the table it shows, so a starter names a view that exists. */
  views?: Readonly<Record<string, string | undefined>>;
  /** The tables a record can be opened from: a list view's or a page's. */
  recordTables?: readonly string[];
}

function subset<T extends string>(raw: unknown, allowed: readonly T[], where: string): T[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error(`${where} is a non-empty list of ${allowed.map((x) => `"${x}"`).join(', ')}.`);
  for (const value of raw) {
    if (!allowed.includes(value as T))
      throw new Error(`${where} names "${String(value)}"; it is one of ${allowed.map((x) => `"${x}"`).join(', ')}.`);
  }
  return [...new Set(raw as T[])];
}

function parseExclude(raw: unknown, context: AssistantContext, where: string): string[] {
  if (!Array.isArray(raw)) throw new Error(`${where} is a list of "resource.action", "resource.new", or command names.`);
  const exclude: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry) {
      throw new Error(`${where} has "${String(entry)}"; each is "resource.action", "resource.new", or a command name.`);
    }
    if (!entry.includes('.')) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry)) {
        throw new Error(`${where} has "${entry}"; each is "resource.action", "resource.new", or a command identifier.`);
      }
      if (Object.hasOwn(context.actions, entry)) {
        throw new Error(`${where} names resource "${entry}"; write "${entry}.action" or "${entry}.new" to exclude a resource action.`);
      }
      exclude.push(entry);
      continue;
    }
    const [resource, action, rest] = entry.split('.');
    if (!resource || !action || rest !== undefined)
      throw new Error(`${where} has "${entry}"; each is "resource.action", "resource.new", or a command name.`);
    const actions = context.actions[resource];
    if (!actions) throw new Error(`${where} names "${resource}", which is not one of the App's resources.`);
    if (action !== 'new' && !actions.includes(action)) {
      throw new Error(
        `${where} names "${entry}"; resources.${resource} has no action "${action}"${actions.length ? ` (it has ${actions.join(', ')})` : ''}.`,
      );
    }
    exclude.push(entry);
  }
  return exclude;
}

function parseLimits(raw: unknown, where: string, defaults: AssistantLimits = {}): AssistantLimits {
  const limits: AssistantLimits = { ...defaults };
  if (raw === undefined) return limits;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} is an object.`);
  for (const [key, value] of Object.entries(raw)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key))
      throw new Error(`${where} has an unknown key "${key}"; it takes ${LIMIT_KEYS.join(', ')}.`);
    if (key === 'steps') {
      if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_ASSISTANT_STEPS)
        throw new Error(`${where}.steps is a whole number of tool rounds, 1 to ${MAX_ASSISTANT_STEPS}.`);
    } else if ((USD_LIMIT_KEYS as readonly string[]).includes(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_USD_DAILY_LIMIT)
        throw new Error(`${where}.${key} is a positive number of US dollars (up to ${MAX_USD_DAILY_LIMIT}).`);
    } else if (!Number.isSafeInteger(value) || (value as number) < 1000)
      throw new Error(`${where}.${key} is a whole number of tokens, at least 1000.`);
    limits[key as keyof AssistantLimits] = value as number;
  }
  return limits;
}

const BUDGET_LIMIT_KEYS = ['maxTokensPerDay', 'maxUsdPerDay', 'maxTokensPerRun', 'maxUsdPerRun', 'softWarningRatio'] as const;
const BUDGET_SECTION_KEYS = ['default', 'tenants', 'roles'] as const;

function parseBudgetLimit(raw: unknown, where: string): NonNullable<NonNullable<AppAssistant['budgets']>['default']> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} is an object.`);
  const out: NonNullable<NonNullable<AppAssistant['budgets']>['default']> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(BUDGET_LIMIT_KEYS as readonly string[]).includes(key)) {
      throw new Error(`${where} has an unknown key "${key}"; it takes ${BUDGET_LIMIT_KEYS.join(', ')}.`);
    }
    if (key === 'softWarningRatio') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
        throw new Error(`${where}.softWarningRatio is a number strictly between 0 and 1.`);
      }
      out.softWarningRatio = value;
    } else if (key === 'maxUsdPerDay' || key === 'maxUsdPerRun') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_USD_DAILY_LIMIT) {
        throw new Error(`${where}.${key} is a positive number of US dollars (up to ${MAX_USD_DAILY_LIMIT}).`);
      }
      out[key] = value;
    } else {
      if (!Number.isSafeInteger(value) || (value as number) < 1) {
        throw new Error(`${where}.${key} is a positive whole number of tokens.`);
      }
      out[key as 'maxTokensPerDay' | 'maxTokensPerRun'] = value as number;
    }
  }
  return out;
}

function parseBudgets(raw: unknown, context: AssistantContext, where: string): AppAssistant['budgets'] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} is an object.`);
  for (const key of Object.keys(raw)) {
    if (!(BUDGET_SECTION_KEYS as readonly string[]).includes(key)) {
      throw new Error(`${where} has an unknown key "${key}"; it takes ${BUDGET_SECTION_KEYS.join(', ')}.`);
    }
  }
  const obj = raw as Record<string, unknown>;
  const out: NonNullable<AppAssistant['budgets']> = {};
  if (obj.default !== undefined) out.default = parseBudgetLimit(obj.default, `${where}.default`);
  if (obj.tenants !== undefined) {
    if (!obj.tenants || typeof obj.tenants !== 'object' || Array.isArray(obj.tenants)) {
      throw new Error(`${where}.tenants is a map of tenant id to budget limits.`);
    }
    const tenants: NonNullable<NonNullable<AppAssistant['budgets']>['tenants']> = {};
    for (const [tenantId, limit] of Object.entries(obj.tenants)) {
      if (!tenantId.trim()) throw new Error(`${where}.tenants keys must be non-empty tenant ids.`);
      tenants[tenantId] = parseBudgetLimit(limit, `${where}.tenants.${tenantId}`);
    }
    out.tenants = tenants;
  }
  if (obj.roles !== undefined) {
    if (!obj.roles || typeof obj.roles !== 'object' || Array.isArray(obj.roles)) {
      throw new Error(`${where}.roles is a map of role name to budget limits.`);
    }
    if (!context.roles) throw new Error(`${where}.roles names roles, and the App declares no "auth" with roles.`);
    const roles: NonNullable<NonNullable<AppAssistant['budgets']>['roles']> = {};
    for (const [role, limit] of Object.entries(obj.roles)) {
      if (!context.roles.includes(role)) {
        throw new Error(`${where}.roles.${role} names a role "${role}" that is not declared in auth.roles.`);
      }
      roles[role] = parseBudgetLimit(limit, `${where}.roles.${role}`);
    }
    out.roles = roles;
  }
  return out;
}

function parseCustomBlocks(raw: unknown, where: string): Record<string, AppAssistantCustomBlock> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length)
    throw new Error(`${where} is a non-empty object of custom block declarations.`);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_BLOCKS)
    throw new Error(`${where} declares ${entries.length} blocks; at most ${MAX_CUSTOM_BLOCKS} are allowed.`);
  const out: Record<string, AppAssistantCustomBlock> = {};
  for (const [name, entry] of entries) {
    const at = `${where}.${name}`;
    if (!CUSTOM_BLOCK_NAME.test(name))
      throw new Error(`${at}: a custom block name is lowercase letters, digits, hyphens or underscores, starting with a letter.`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error(`${at} is an object: { description, component?, props? }.`);
    const b = entry as Record<string, unknown>;
    for (const key of Object.keys(b)) {
      if (!(CUSTOM_BLOCK_KEYS as readonly string[]).includes(key))
        throw new Error(`${at} has an unknown key "${key}"; it takes ${CUSTOM_BLOCK_KEYS.join(', ')}.`);
    }
    if (typeof b.description !== 'string' || !b.description.trim() || b.description.trim().length > 240)
      throw new Error(`${at}.description is a non-empty string of at most 240 characters.`);
    if (b.title !== undefined && (typeof b.title !== 'string' || !b.title.trim() || b.title.trim().length > 120))
      throw new Error(`${at}.title is a non-empty string of at most 120 characters.`);
    const component = b.component === undefined ? undefined : parseComponentDecl(b.component, `${at}.component`, 'section');
    const props = b.props !== undefined ? parsePropDecls(b.props, at) : component?.props;
    out[name] = {
      description: b.description.trim(),
      ...(b.title !== undefined ? { title: (b.title as string).trim() } : {}),
      ...(component ? { component } : {}),
      ...(props ? { props } : {}),
    };
  }
  return out;
}

function parseMemory(raw: unknown, context: AssistantContext, where: string): AppAssistantMemory | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) return { scopes: ['person'], maxItems: DEFAULT_MEMORY_ITEMS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${where} is true, false, or an object: { scopes, maxItems, sharedRoles }.`);
  const m = raw as Record<string, unknown>;
  for (const key of Object.keys(m)) {
    if (!(MEMORY_KEYS as readonly string[]).includes(key))
      throw new Error(`${where} has an unknown key "${key}"; it takes ${MEMORY_KEYS.join(', ')}.`);
  }
  const scopes =
    m.scopes === undefined ? (['person'] as AssistantMemoryScope[]) : subset(m.scopes, ASSISTANT_MEMORY_SCOPES, `${where}.scopes`);
  let maxItems = DEFAULT_MEMORY_ITEMS;
  if (m.maxItems !== undefined) {
    if (!Number.isSafeInteger(m.maxItems) || (m.maxItems as number) < 1 || (m.maxItems as number) > MAX_MEMORY_ITEMS)
      throw new Error(`${where}.maxItems is a whole number of memories, 1 to ${MAX_MEMORY_ITEMS}.`);
    maxItems = m.maxItems as number;
  }
  let sharedRoles: string[] | undefined;
  if (m.sharedRoles !== undefined) {
    if (!scopes.includes('app')) throw new Error(`${where}.sharedRoles requires "app" in ${where}.scopes.`);
    if (!context.roles) throw new Error(`${where}.sharedRoles names roles, and the App declares no "auth" with roles.`);
    sharedRoles = subset(m.sharedRoles, context.roles as string[], `${where}.sharedRoles`);
  }
  return { scopes, maxItems, ...(sharedRoles ? { sharedRoles } : {}) };
}

function parseKnowledge(raw: unknown, context: AssistantContext, where: string): Record<string, AppAssistantKnowledgeSource> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length)
    throw new Error(`${where} is a non-empty object of knowledge source declarations.`);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_KNOWLEDGE_SOURCES)
    throw new Error(`${where} declares ${entries.length} knowledge sources; at most ${MAX_KNOWLEDGE_SOURCES} are allowed.`);
  const out: Record<string, AppAssistantKnowledgeSource> = {};
  for (const [id, entry] of entries) {
    const at = `${where}.${id}`;
    if (!KNOWLEDGE_NAME.test(id))
      throw new Error(`${at}: a knowledge source name is lowercase letters, digits, hyphens or underscores, starting with a letter.`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error(`${at} is an object: { resource, fields, title?, description?, where?, roles?, limit? }.`);
    const k = entry as Record<string, unknown>;
    for (const key of Object.keys(k)) {
      if (!(KNOWLEDGE_KEYS as readonly string[]).includes(key))
        throw new Error(`${at} has an unknown key "${key}"; it takes ${KNOWLEDGE_KEYS.join(', ')}.`);
    }
    if (typeof k.resource !== 'string' || !k.resource || !Object.hasOwn(context.actions, k.resource))
      throw new Error(`${at}.resource names "${String(k.resource)}", which is not one of the App's resources.`);
    if (!Array.isArray(k.fields) || !k.fields.length || k.fields.some((f) => typeof f !== 'string' || !FIELD_NAME.test(f)))
      throw new Error(`${at}.fields is a non-empty list of column names to search.`);
    const fields = [...new Set(k.fields as string[])];
    if (k.title !== undefined && (typeof k.title !== 'string' || !FIELD_NAME.test(k.title)))
      throw new Error(`${at}.title is a column name.`);
    if (k.description !== undefined && (typeof k.description !== 'string' || !k.description.trim() || k.description.trim().length > 240))
      throw new Error(`${at}.description is a non-empty string of at most 240 characters.`);
    if (k.where !== undefined && (typeof k.where !== 'string' || !k.where.trim() || k.where.trim().length > 400))
      throw new Error(`${at}.where is a non-empty filter expression of at most 400 characters.`);
    let roles: string[] | undefined;
    if (k.roles !== undefined) {
      if (!context.roles) throw new Error(`${at}.roles names roles, and the App declares no "auth" with roles.`);
      roles = subset(k.roles, context.roles as string[], `${at}.roles`);
    }
    let limit = DEFAULT_KNOWLEDGE_LIMIT;
    if (k.limit !== undefined) {
      if (!Number.isSafeInteger(k.limit) || (k.limit as number) < 1 || (k.limit as number) > MAX_KNOWLEDGE_LIMIT)
        throw new Error(`${at}.limit is a whole number of citations, 1 to ${MAX_KNOWLEDGE_LIMIT}.`);
      limit = k.limit as number;
    }
    out[id] = {
      id,
      resource: k.resource,
      fields,
      ...(k.title !== undefined ? { title: k.title as string } : {}),
      ...(k.description !== undefined ? { description: (k.description as string).trim() } : {}),
      ...(k.where !== undefined ? { where: (k.where as string).trim() } : {}),
      ...(roles ? { roles } : {}),
      limit,
    };
  }
  return out;
}

function parseAgents(
  raw: unknown,
  placement: AppAssistant['placement'],
  customBlocks: Record<string, AppAssistantCustomBlock> | undefined,
  knowledge: Record<string, AppAssistantKnowledgeSource> | undefined,
  skills: Record<string, AppAssistantSkill> | undefined,
  context: AssistantContext,
  where: string,
): Record<string, AppAssistantAgent> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length)
    throw new Error(`${where} is a non-empty object of agent declarations.`);
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_AGENTS) throw new Error(`${where} declares ${entries.length} agents; at most ${MAX_AGENTS} are allowed.`);
  const ids = new Set(entries.map(([id]) => id));
  const blockNames = Object.keys(customBlocks ?? {});
  const knowledgeNames = Object.keys(knowledge ?? {});
  const skillNames = Object.keys(skills ?? {});
  const out: Record<string, AppAssistantAgent> = {};
  for (const [id, entry] of entries) {
    const at = `${where}.${id}`;
    if (!AGENT_ID.test(id))
      throw new Error(`${at}: an agent id is lowercase letters, digits, hyphens or underscores, starting with a letter.`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${at} is an object: { name, instructions, ... }.`);
    const a = entry as Record<string, unknown>;
    for (const key of Object.keys(a)) {
      if (!(AGENT_KEYS as readonly string[]).includes(key))
        throw new Error(`${at} has an unknown key "${key}"; it takes ${AGENT_KEYS.join(', ')}.`);
    }
    if (typeof a.name !== 'string' || !a.name.trim() || a.name.trim().length > 48)
      throw new Error(`${at}.name is a non-empty string of at most 48 characters.`);
    if (a.description !== undefined && (typeof a.description !== 'string' || !a.description.trim() || a.description.trim().length > 240))
      throw new Error(`${at}.description is a non-empty string of at most 240 characters.`);
    const icon = a.icon === undefined ? undefined : parseIcon(a.icon, at);
    if (a.instructions !== undefined && (typeof a.instructions !== 'string' || !a.instructions.trim()))
      throw new Error(`${at}.instructions is a non-empty string.`);
    if (a.model !== undefined && (typeof a.model !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(a.model)))
      throw new Error(`${at}.model is a model id, such as "${DEFAULT_ASSISTANT_MODEL}".`);
    if (a.effort !== undefined && !(ASSISTANT_EFFORTS as readonly unknown[]).includes(a.effort))
      throw new Error(`${at}.effort is "low", "medium" or "high".`);
    if (a.memory !== undefined && typeof a.memory !== 'boolean') throw new Error(`${at}.memory is true or false.`);
    let roles: string[] | undefined;
    if (a.roles !== undefined) {
      if (!context.roles) throw new Error(`${at}.roles names roles, and the App declares no "auth" with roles.`);
      roles = subset(a.roles, context.roles as string[], `${at}.roles`);
    }
    const tools = a.tools === undefined ? undefined : subset(a.tools, ASSISTANT_TOOLS, `${at}.tools`);
    const blocks = a.blocks === undefined ? undefined : subset(a.blocks, ASSISTANT_BLOCKS, `${at}.blocks`);
    const exclude = a.exclude === undefined ? undefined : parseExclude(a.exclude, context, `${at}.exclude`);
    const starters = a.starters === undefined ? undefined : parseStarters(a.starters, placement, context, `${at}.starters`);
    let agentCustomBlocks: string[] | undefined;
    if (a.customBlocks !== undefined) {
      if (!blockNames.length) throw new Error(`${at}.customBlocks names custom blocks, and the assistant declares no "customBlocks".`);
      agentCustomBlocks = subset(a.customBlocks, blockNames, `${at}.customBlocks`);
    }
    let agentKnowledge: string[] | undefined;
    if (a.knowledge !== undefined) {
      if (!knowledgeNames.length) throw new Error(`${at}.knowledge names knowledge sources, and the assistant declares no "knowledge".`);
      agentKnowledge = subset(a.knowledge, knowledgeNames, `${at}.knowledge`);
    }
    let agentSkills: string[] | undefined;
    if (a.skills !== undefined) {
      if (!skillNames.length) throw new Error(`${at}.skills names skills, and the assistant declares no "skills".`);
      agentSkills = subset(a.skills, skillNames, `${at}.skills`);
    }
    let subagents: string[] | undefined;
    if (a.subagents !== undefined) {
      subagents = nameList(a.subagents, (name) => ids.has(name), `${at}.subagents`, 'agent ids', 'is not one of the declared agents');
      if (subagents.includes(id)) throw new Error(`${at}.subagents cannot name "${id}" itself.`);
    }
    const limits = a.limits === undefined ? undefined : parseLimits(a.limits, `${at}.limits`);
    const agentProvider = parseAssistantProvider(a.provider, `${at}.provider`);
    const agentFallbacks = parseFallbackModels(a.fallbackModels, `${at}.fallbackModels`);
    out[id] = {
      id,
      name: a.name.trim(),
      ...(a.description !== undefined ? { description: (a.description as string).trim() } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(a.instructions !== undefined ? { instructions: (a.instructions as string).trim() } : {}),
      ...(a.model !== undefined ? { model: a.model as string } : {}),
      ...(agentProvider ? { provider: agentProvider } : {}),
      ...(agentFallbacks ? { fallbackModels: agentFallbacks } : {}),
      ...(a.effort !== undefined ? { effort: a.effort as AppAssistant['effort'] } : {}),
      ...(starters ? { starters } : {}),
      ...(roles ? { roles } : {}),
      ...(tools ? { tools } : {}),
      ...(exclude ? { exclude } : {}),
      ...(blocks ? { blocks } : {}),
      ...(agentCustomBlocks ? { customBlocks: agentCustomBlocks } : {}),
      ...(subagents ? { subagents } : {}),
      ...(limits ? { limits } : {}),
      ...(a.memory !== undefined ? { memory: a.memory as boolean } : {}),
      ...(agentKnowledge ? { knowledge: agentKnowledge } : {}),
      ...(agentSkills ? { skills: agentSkills } : {}),
    };
  }
  return out;
}

export function parseAppAssistant(raw: unknown, context: AssistantContext, where = 'assistant'): AppAssistant | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} is an object: assistant({ instructions, ... }).`);
  const a = raw as Record<string, unknown>;
  /* Writes wait for the person, and an author cannot turn that off: the record text the model reads is not theirs.
     A key that could only restate it was dropped before 1.0, so it is refused with the reason, not as a stranger. */
  if (Object.hasOwn(a, 'confirm'))
    throw new Error(`${where}.confirm is gone: every write the assistant proposes waits for the person to confirm it. Delete it.`);
  for (const key of Object.keys(a)) {
    if (!(KEYS as readonly string[]).includes(key)) throw new Error(`${where} has an unknown key "${key}"; it takes ${KEYS.join(', ')}.`);
  }
  if (a.instructions !== undefined && (typeof a.instructions !== 'string' || !a.instructions.trim())) {
    throw new Error(`${where}.instructions is a non-empty string.`);
  }
  if (a.model !== undefined && (typeof a.model !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(a.model))) {
    throw new Error(`${where}.model is a model id, such as "${DEFAULT_ASSISTANT_MODEL}".`);
  }
  const provider = parseAssistantProvider(a.provider, `${where}.provider`);
  const fallbackModels = parseFallbackModels(a.fallbackModels, `${where}.fallbackModels`);
  if (a.effort !== undefined && !(ASSISTANT_EFFORTS as readonly unknown[]).includes(a.effort)) {
    throw new Error(`${where}.effort is "low", "medium" or "high".`);
  }
  if (a.effortPicker !== undefined && typeof a.effortPicker !== 'boolean') {
    throw new Error(`${where}.effortPicker is true or false.`);
  }
  if (a.reasoning !== undefined && !(ASSISTANT_REASONING as readonly unknown[]).includes(a.reasoning)) {
    throw new Error(`${where}.reasoning is "collapsed", "expanded" or "hidden".`);
  }
  const reasoning: AssistantReasoningVisibility = (a.reasoning as AssistantReasoningVisibility | undefined) ?? 'collapsed';
  const presentations =
    a.presentations === undefined
      ? [...ASSISTANT_PRESENTATIONS]
      : subset(a.presentations, ASSISTANT_PRESENTATIONS, `${where}.presentations`);
  if (a.defaultPresentation !== undefined && !(ASSISTANT_PRESENTATIONS as readonly unknown[]).includes(a.defaultPresentation)) {
    throw new Error(`${where}.defaultPresentation is "sidebar", "floating" or "fullscreen".`);
  }
  const defaultPresentation: AssistantPresentation =
    (a.defaultPresentation as AssistantPresentation | undefined) ?? (presentations.includes('sidebar') ? 'sidebar' : presentations[0]!);
  if (!presentations.includes(defaultPresentation)) {
    throw new Error(`${where}.defaultPresentation names "${defaultPresentation}", which is not in ${where}.presentations.`);
  }
  let roles: string[] | undefined;
  if (a.roles !== undefined) {
    if (!context.roles) throw new Error(`${where}.roles names roles, and the App declares no "auth" with roles.`);
    roles = subset(a.roles as unknown, context.roles as string[], `${where}.roles`);
  }
  const tools = a.tools === undefined ? [...ASSISTANT_TOOLS] : subset(a.tools, ASSISTANT_TOOLS, `${where}.tools`);
  const blocks = a.blocks === undefined ? [...ASSISTANT_BLOCKS] : subset(a.blocks, ASSISTANT_BLOCKS, `${where}.blocks`);
  // A page of its own is a room in the App's menu: the author's to add, so absent it is the panel and the record.
  const placement =
    a.placement === undefined
      ? (['panel', 'record'] as AppAssistant['placement'])
      : subset(a.placement, ASSISTANT_PLACEMENTS, `${where}.placement`);
  if (!placement.includes('panel'))
    throw new Error(`${where}.placement includes "panel": the record placement and the page open the same conversation.`);
  const starters = a.starters === undefined ? [] : parseStarters(a.starters, placement, context, `${where}.starters`);
  const exclude = a.exclude === undefined ? [] : parseExclude(a.exclude, context, `${where}.exclude`);
  const roleInstructions = parseRoleInstructions(a.roleInstructions, context, `${where}.roleInstructions`);
  const autoApproveCommands = parseAutoApproveCommands(a.autoApproveCommands, `${where}.autoApproveCommands`);
  const limits = parseLimits(a.limits, `${where}.limits`, { tokensPerPersonPerDay: DEFAULT_TOKENS_PER_PERSON_PER_DAY });
  const budgets = parseBudgets(a.budgets, context, `${where}.budgets`);
  const attachments = parseAssistantAttachments(a.attachments, `${where}.attachments`);
  const customBlocks = parseCustomBlocks(a.customBlocks, `${where}.customBlocks`);
  const memory = parseMemory(a.memory, context, `${where}.memory`);
  const knowledge = parseKnowledge(a.knowledge, context, `${where}.knowledge`);
  const skills = parseAssistantSkills(a.skills, context.roles, `${where}.skills`);
  const agents = parseAgents(a.agents, placement, customBlocks, knowledge, skills, context, `${where}.agents`);
  const backgroundRuns = parseBackgroundRuns(a.backgroundRuns, agents, context, `${where}.backgroundRuns`);
  const evals = parseEvals(a.evals, agents, context, `${where}.evals`);
  const externalTools = parseExternalTools(a.externalTools, context.roles, `${where}.externalTools`);
  const mcpServers = parseMcpServers(a.mcpServers, context.roles, `${where}.mcpServers`);
  const webhooks = parseAssistantWebhooks(a.webhooks, agents ? new Set(Object.keys(agents)) : undefined, `${where}.webhooks`);
  let defaultAgent: string | undefined;
  if (a.defaultAgent !== undefined) {
    if (!agents) throw new Error(`${where}.defaultAgent names an agent, and ${where} declares no "agents".`);
    if (typeof a.defaultAgent !== 'string' || !Object.hasOwn(agents, a.defaultAgent))
      throw new Error(`${where}.defaultAgent names "${String(a.defaultAgent)}", which is not one of ${where}.agents.`);
    defaultAgent = a.defaultAgent;
  } else if (agents) {
    defaultAgent = Object.keys(agents)[0];
  }
  const parsed: AppAssistant = {
    ...(a.instructions === undefined ? {} : { instructions: (a.instructions as string).trim() }),
    ...(roleInstructions ? { roleInstructions } : {}),
    starters,
    model: (a.model as string | undefined) ?? DEFAULT_ASSISTANT_MODEL,
    ...(provider ? { provider } : {}),
    ...(fallbackModels ? { fallbackModels } : {}),
    ...(a.effort === undefined ? {} : { effort: a.effort as AppAssistant['effort'] }),
    ...(a.effortPicker === true ? { effortPicker: true } : {}),
    reasoning,
    presentations,
    defaultPresentation,
    ...(roles ? { roles } : {}),
    tools,
    exclude,
    ...(autoApproveCommands ? { autoApproveCommands } : {}),
    blocks,
    placement,
    limits,
    ...(budgets ? { budgets } : {}),
    ...(attachments ? { attachments } : {}),
    ...(agents ? { agents } : {}),
    ...(defaultAgent ? { defaultAgent } : {}),
    ...(customBlocks ? { customBlocks } : {}),
    ...(memory ? { memory } : {}),
    ...(knowledge ? { knowledge } : {}),
    ...(backgroundRuns ? { backgroundRuns } : {}),
    ...(evals ? { evals } : {}),
    ...(externalTools ? { externalTools } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(skills ? { skills } : {}),
    ...(webhooks ? { webhooks } : {}),
  };
  authoredAssistantKeyMap.set(parsed, new Set(Object.keys(a).filter((key) => a[key] !== undefined)));
  return parsed;
}

const authoredAssistantKeyMap = new WeakMap<object, ReadonlySet<string>>();

/** The keys an App's `assistant` declaration actually wrote, before defaults filled in `reasoning`, `presentations`, etc. */
export function authoredAssistantKeys(assistant: object): ReadonlySet<string> | undefined {
  return authoredAssistantKeyMap.get(assistant);
}

const AUTO_APPROVE_ID = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

function parseRoleInstructions(raw: unknown, context: AssistantContext, where: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${where} is a map of role names to instruction strings.`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length || entries.length > 24) {
    throw new Error(`${where} maps 1 to 24 declared role names to instruction strings.`);
  }
  if (!context.roles) {
    throw new Error(`${where} names roles, and the App declares no "auth" with roles.`);
  }
  const out: Record<string, string> = {};
  for (const [role, value] of entries) {
    if (!context.roles.includes(role)) {
      throw new Error(`${where}.${role} names a role "${role}" that is not declared in auth.roles.`);
    }
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 2000) {
      throw new Error(`${where}.${role} is a non-empty instruction string (up to 2,000 characters).`);
    }
    out[role] = value.trim();
  }
  return out;
}

function parseAutoApproveCommands(raw: unknown, where: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) {
    throw new Error(`${where} is a list of 1 to 20 command names.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== 'string' || !AUTO_APPROVE_ID.test(item.trim())) {
      throw new Error(`${where}[${i}] is a command id or "resource.action" name.`);
    }
    const clean = item.trim();
    if (seen.has(clean)) throw new Error(`${where} lists "${clean}" more than once.`);
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function nameList(raw: unknown, known: (name: string) => boolean, where: string, what: string, unknown: string): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.some((name) => typeof name !== 'string' || !name))
    throw new Error(`${where} is a non-empty list of ${what}.`);
  for (const name of raw as string[]) if (!known(name)) throw new Error(`${where} names "${name}", which ${unknown}.`);
  return [...new Set(raw as string[])];
}

function parseStarters(
  raw: unknown,
  placement: AppAssistant['placement'],
  context: AssistantContext,
  where: string,
): AppAssistant['starters'] {
  if (!Array.isArray(raw) || !raw.length)
    throw new Error(`${where} is a list of questions an empty conversation offers: a line, or { text, views, records, roles }.`);
  const views = context.views ?? {};
  const tables = new Set(context.recordTables ?? Object.values(views).filter((table) => table !== undefined));
  const seen = new Set<string>();
  const starters = raw.map((entry, i): string | AssistantStarter => {
    const at = `${where}[${i}]`;
    const scoped = Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
    const text = scoped ? (entry as Record<string, unknown>).text : entry;
    if (typeof text !== 'string' || !text.trim() || text.trim().length > MAX_STARTER || /[\p{Cc}\p{Cs}]/u.test(text))
      throw new Error(`${where} has ${JSON.stringify(text)}; each is one line of at most ${MAX_STARTER} characters.`);
    const line = text.trim();
    if (seen.has(line)) throw new Error(`${where} names "${line}" twice.`);
    seen.add(line);
    if (!scoped) return line;
    const starter = entry as Record<string, unknown>;
    for (const key of Object.keys(starter))
      if (!(STARTER_KEYS as readonly string[]).includes(key))
        throw new Error(`${at} has an unknown key "${key}"; a starter takes ${STARTER_KEYS.join(', ')}.`);
    if (starter.views === undefined && starter.records === undefined && starter.roles === undefined)
      throw new Error(`${at} names no place and no role: give it views, records or roles, or write the line alone to offer it everywhere.`);
    const out: AssistantStarter = { text: line };
    if (starter.roles !== undefined) {
      if (!context.roles) throw new Error(`${at}.roles names roles, and the App declares no "auth" with roles.`);
      out.roles = nameList(
        starter.roles,
        (role) => (context.roles as readonly string[]).includes(role),
        `${at}.roles`,
        'role names',
        `is not one of the App's roles (${(context.roles as readonly string[]).join(', ')})`,
      );
    }
    if (starter.views !== undefined)
      out.views = nameList(starter.views, (key) => Object.hasOwn(views, key), `${at}.views`, 'view keys', "is not one of this App's views");
    if (starter.records !== undefined) {
      // A record's starter speaks of the open record ("Summarize this ticket"), so the assistant must be handed it.
      if (!placement.includes('record'))
        throw new Error(
          `${at}.records offers it on an open record, and the assistant does not take the record as context: add "record" to placement.`,
        );
      out.records = nameList(
        starter.records,
        (table) => tables.has(table),
        `${at}.records`,
        'table names',
        'no list view or page of this App opens a record of',
      );
    }
    return out;
  });
  /* At most six in any one place: everywhere's, with a view's own or a record's own, as one person is offered them
     (a starter for one role is not counted against another's). */
  const scoped = starters.some((s) => typeof s !== 'string' && s.roles);
  for (const role of scoped ? (context.roles as readonly string[]) : [undefined]) {
    const theirs = starters.filter((s) => typeof s === 'string' || !s.roles || (role !== undefined && s.roles.includes(role)));
    const placed = (s: string | AssistantStarter): s is AssistantStarter => typeof s !== 'string' && Boolean(s.views || s.records);
    const everywhere = theirs.filter((s) => !placed(s)).length;
    const places = [
      ['everywhere', everywhere] as const,
      ...Object.keys(views).map(
        (key) => [`in view "${key}"`, everywhere + theirs.filter((s) => placed(s) && s.views?.includes(key)).length] as const,
      ),
      ...[...tables].map(
        (table) => [`on a ${table} record`, everywhere + theirs.filter((s) => placed(s) && s.records?.includes(table)).length] as const,
      ),
    ];
    const crowded = places.find(([, count]) => count > MAX_STARTERS);
    if (crowded)
      throw new Error(
        `${where} offers ${crowded[1]} starters ${crowded[0]}${role === undefined ? '' : ` to role "${role}"`}; at most ${MAX_STARTERS} are offered in one place.`,
      );
  }
  return starters;
}

export {
  agentsFor,
  backgroundRunsFor,
  canWriteSharedMemory,
  evalsFor,
  isAutoApprovedCommand,
  knowledgeFor,
  memoryFor,
  resolveAgentAssistant,
  startersFor,
  startersHere,
} from './appAssistantRuntime.js';
