/**
 * Parsers for `assistant.backgroundRuns` (presets, schedules, triggers) and `assistant.evals`.
 */
import type {
  AppAssistantAgent,
  AppAssistantBackgroundRuns,
  AppAssistantEvalCase,
  AppAssistantEvalExpect,
  AppAssistantRunPreset,
  AppAssistantRunSchedule,
  AppAssistantRunTrigger,
  AssistantContext,
} from './appAssistant.js';

const MAX_ASSISTANT_STEPS = 32;
const MAX_EVALS = 24;
const EVAL_KEYS = ['id', 'label', 'description', 'prompt', 'agent', 'roles', 'expect'] as const;
const EVAL_EXPECT_KEYS = [
  'answerMatches',
  'expectedTools',
  'forbiddenTools',
  'expectedBlocks',
  'expectCitations',
  'expectReasoning',
  'maxTokens',
  'maxSteps',
] as const;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BACKGROUND_RUNS_KEYS = ['maxConcurrent', 'maxSteps', 'presets', 'schedules', 'triggers'] as const;
const DEFAULT_RUN_CONCURRENT = 2;
const MAX_RUN_CONCURRENT = 5;
const DEFAULT_RUN_STEPS = 16;
const RUN_PRESET_ID = /^[a-z][a-z0-9_-]{0,47}$/;
const MAX_RUN_PRESETS = 12;
const RUN_PRESET_KEYS = ['id', 'label', 'description', 'prompt', 'agent', 'roles'] as const;
const MAX_RUN_SCHEDULES = 12;
const RUN_SCHEDULE_KEYS = ['id', 'label', 'description', 'every', 'timezone', 'prompt', 'agent', 'roles', 'enabled'] as const;
const MAX_RUN_TRIGGERS = 16;
const RUN_TRIGGER_KEYS = [
  'id',
  'label',
  'description',
  'resource',
  'on',
  'fields',
  'prompt',
  'agent',
  'roles',
  'enabled',
  'cooldownSeconds',
] as const;
const RUN_TRIGGER_EVENTS = ['create', 'update'] as const;
const DEFAULT_TRIGGER_COOLDOWN = 60;
const MAX_TRIGGER_COOLDOWN = 86_400;
const CRON_WORDS: Readonly<Record<string, string>> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 1 * * *',
};
const CRON_BOUNDS: readonly [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function subset<T extends string>(raw: unknown, allowed: readonly T[], where: string): T[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || !allowed.includes(item as T))) {
    throw new Error(`${where} is a list of ${allowed.join(', ')}.`);
  }
  return [...new Set(raw as T[])];
}
function validateCronEvery(raw: unknown, where: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${where} is five cron fields, or @hourly, @daily, @weekly or @monthly.`);
  const trimmed = raw.trim();
  const expr = CRON_WORDS[trimmed] ?? trimmed;
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) throw new Error(`${where} "${trimmed}" is not five cron fields: minute, hour, day of month, month, day of week.`);
  for (let idx = 0; idx < 5; idx++) {
    const [low, high] = CRON_BOUNDS[idx]!;
    for (const part of parts[idx]!.split(',')) {
      const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
      if (!match) throw new Error(`${where} "${trimmed}", field ${idx + 1} "${part}" is invalid.`);
      const from = match[1] === '*' ? low : Number(match[2]);
      const to = match[1] === '*' ? high : match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? high : from;
      const step = match[4] === undefined ? 1 : Number(match[4]);
      if (from < low || to > high || from > to || step < 1)
        throw new Error(`${where} "${trimmed}", field ${idx + 1} "${part}" is outside ${low}-${high}.`);
    }
  }
  return trimmed;
}

export function parseBackgroundRuns(
  raw: unknown,
  agents: Record<string, AppAssistantAgent> | undefined,
  context: AssistantContext,
  where: string,
): AppAssistantBackgroundRuns | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) return { maxConcurrent: DEFAULT_RUN_CONCURRENT, maxSteps: DEFAULT_RUN_STEPS, presets: [], schedules: [], triggers: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${where} is true, false, or an object: { maxConcurrent, maxSteps, presets, schedules, triggers }.`);
  const cfg = raw as Record<string, unknown>;
  for (const key of Object.keys(cfg)) {
    if (!(BACKGROUND_RUNS_KEYS as readonly string[]).includes(key))
      throw new Error(`${where} has an unknown key "${key}"; it takes ${BACKGROUND_RUNS_KEYS.join(', ')}.`);
  }
  let maxConcurrent = DEFAULT_RUN_CONCURRENT;
  if (cfg.maxConcurrent !== undefined) {
    if (!Number.isSafeInteger(cfg.maxConcurrent) || (cfg.maxConcurrent as number) < 1 || (cfg.maxConcurrent as number) > MAX_RUN_CONCURRENT)
      throw new Error(`${where}.maxConcurrent is a whole number, 1 to ${MAX_RUN_CONCURRENT}.`);
    maxConcurrent = cfg.maxConcurrent as number;
  }
  let maxSteps = DEFAULT_RUN_STEPS;
  if (cfg.maxSteps !== undefined) {
    if (!Number.isSafeInteger(cfg.maxSteps) || (cfg.maxSteps as number) < 1 || (cfg.maxSteps as number) > MAX_ASSISTANT_STEPS)
      throw new Error(`${where}.maxSteps is a whole number of tool rounds, 1 to ${MAX_ASSISTANT_STEPS}.`);
    maxSteps = cfg.maxSteps as number;
  }
  const presets: AppAssistantRunPreset[] = [];
  if (cfg.presets !== undefined) {
    if (!Array.isArray(cfg.presets) || cfg.presets.length > MAX_RUN_PRESETS)
      throw new Error(`${where}.presets is a list of at most ${MAX_RUN_PRESETS} background run presets.`);
    const seen = new Set<string>();
    for (let i = 0; i < cfg.presets.length; i++) {
      const entry = cfg.presets[i];
      const at = `${where}.presets[${i}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        throw new Error(`${at} is an object: { id, label, description?, prompt, agent?, roles? }.`);
      const p = entry as Record<string, unknown>;
      for (const key of Object.keys(p)) {
        if (!(RUN_PRESET_KEYS as readonly string[]).includes(key))
          throw new Error(`${at} has an unknown key "${key}"; it takes ${RUN_PRESET_KEYS.join(', ')}.`);
      }
      if (typeof p.id !== 'string' || !RUN_PRESET_ID.test(p.id))
        throw new Error(`${at}.id is lowercase letters, digits, hyphens or underscores, starting with a letter.`);
      if (seen.has(p.id)) throw new Error(`${at}.id duplicates "${p.id}".`);
      seen.add(p.id);
      if (typeof p.label !== 'string' || !p.label.trim() || p.label.trim().length > 80)
        throw new Error(`${at}.label is a non-empty string of at most 80 characters.`);
      if (p.description !== undefined && (typeof p.description !== 'string' || !p.description.trim() || p.description.trim().length > 240))
        throw new Error(`${at}.description is a non-empty string of at most 240 characters.`);
      if (typeof p.prompt !== 'string' || !p.prompt.trim() || p.prompt.trim().length > 2000)
        throw new Error(`${at}.prompt is a non-empty string of at most 2000 characters.`);
      let agent: string | undefined;
      if (p.agent !== undefined) {
        if (!agents || typeof p.agent !== 'string' || !Object.hasOwn(agents, p.agent))
          throw new Error(`${at}.agent names "${String(p.agent)}", which is not one of assistant.agents.`);
        agent = p.agent;
      }
      let roles: string[] | undefined;
      if (p.roles !== undefined) {
        if (!context.roles) throw new Error(`${at}.roles names roles, and the App declares no "auth" with roles.`);
        roles = subset(p.roles, context.roles as string[], `${at}.roles`);
      }
      presets.push({
        id: p.id,
        label: p.label.trim(),
        ...(p.description !== undefined ? { description: (p.description as string).trim() } : {}),
        prompt: p.prompt.trim(),
        ...(agent ? { agent } : {}),
        ...(roles ? { roles } : {}),
      });
    }
  }
  const schedules: AppAssistantRunSchedule[] = [];
  if (cfg.schedules !== undefined) {
    if (!Array.isArray(cfg.schedules) || cfg.schedules.length > MAX_RUN_SCHEDULES)
      throw new Error(`${where}.schedules is a list of at most ${MAX_RUN_SCHEDULES} schedules.`);
    const seen = new Set<string>();
    for (let i = 0; i < cfg.schedules.length; i++) {
      const entry = cfg.schedules[i];
      const at = `${where}.schedules[${i}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        throw new Error(`${at} is an object: { id, label, every, prompt, ... }.`);
      const s = entry as Record<string, unknown>;
      for (const key of Object.keys(s)) {
        if (!(RUN_SCHEDULE_KEYS as readonly string[]).includes(key))
          throw new Error(`${at} has an unknown key "${key}"; it takes ${RUN_SCHEDULE_KEYS.join(', ')}.`);
      }
      if (typeof s.id !== 'string' || !RUN_PRESET_ID.test(s.id))
        throw new Error(`${at}.id is lowercase letters, digits, hyphens or underscores, starting with a letter.`);
      if (seen.has(s.id)) throw new Error(`${at}.id duplicates "${s.id}".`);
      seen.add(s.id);
      if (typeof s.label !== 'string' || !s.label.trim() || s.label.trim().length > 80)
        throw new Error(`${at}.label is a non-empty string of at most 80 characters.`);
      if (s.description !== undefined && (typeof s.description !== 'string' || !s.description.trim() || s.description.trim().length > 240))
        throw new Error(`${at}.description is a non-empty string of at most 240 characters.`);
      const every = validateCronEvery(s.every, `${at}.every`);
      let timezone: string | undefined;
      if (s.timezone !== undefined) {
        if (typeof s.timezone !== 'string' || !s.timezone.trim()) throw new Error(`${at}.timezone is an IANA time zone name.`);
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: s.timezone.trim() });
        } catch {
          throw new Error(`${at}.timezone "${s.timezone}" is not an IANA time zone name.`);
        }
        timezone = s.timezone.trim();
      }
      if (typeof s.prompt !== 'string' || !s.prompt.trim() || s.prompt.trim().length > 2000)
        throw new Error(`${at}.prompt is a non-empty string of at most 2000 characters.`);
      let agent: string | undefined;
      if (s.agent !== undefined) {
        if (!agents || typeof s.agent !== 'string' || !Object.hasOwn(agents, s.agent))
          throw new Error(`${at}.agent names "${String(s.agent)}", which is not one of assistant.agents.`);
        agent = s.agent;
      }
      let roles: string[] | undefined;
      if (s.roles !== undefined) {
        if (!context.roles) throw new Error(`${at}.roles names roles, and the App declares no "auth" with roles.`);
        roles = subset(s.roles, context.roles as string[], `${at}.roles`);
      }
      if (s.enabled !== undefined && typeof s.enabled !== 'boolean') throw new Error(`${at}.enabled is true or false.`);
      schedules.push({
        id: s.id,
        label: s.label.trim(),
        ...(s.description !== undefined ? { description: (s.description as string).trim() } : {}),
        every,
        ...(timezone ? { timezone } : {}),
        prompt: s.prompt.trim(),
        ...(agent ? { agent } : {}),
        ...(roles ? { roles } : {}),
        enabled: s.enabled !== false,
      });
    }
  }
  const triggers: AppAssistantRunTrigger[] = [];
  if (cfg.triggers !== undefined) {
    if (!Array.isArray(cfg.triggers) || cfg.triggers.length > MAX_RUN_TRIGGERS)
      throw new Error(`${where}.triggers is a list of at most ${MAX_RUN_TRIGGERS} triggers.`);
    const seen = new Set<string>();
    for (let i = 0; i < cfg.triggers.length; i++) {
      const entry = cfg.triggers[i];
      const at = `${where}.triggers[${i}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        throw new Error(`${at} is an object: { id, label, resource, prompt, ... }.`);
      const t = entry as Record<string, unknown>;
      for (const key of Object.keys(t)) {
        if (!(RUN_TRIGGER_KEYS as readonly string[]).includes(key))
          throw new Error(`${at} has an unknown key "${key}"; it takes ${RUN_TRIGGER_KEYS.join(', ')}.`);
      }
      if (typeof t.id !== 'string' || !RUN_PRESET_ID.test(t.id))
        throw new Error(`${at}.id is lowercase letters, digits, hyphens or underscores, starting with a letter.`);
      if (seen.has(t.id)) throw new Error(`${at}.id duplicates "${t.id}".`);
      seen.add(t.id);
      if (typeof t.label !== 'string' || !t.label.trim() || t.label.trim().length > 80)
        throw new Error(`${at}.label is a non-empty string of at most 80 characters.`);
      if (t.description !== undefined && (typeof t.description !== 'string' || !t.description.trim() || t.description.trim().length > 240))
        throw new Error(`${at}.description is a non-empty string of at most 240 characters.`);
      if (typeof t.resource !== 'string' || !Object.hasOwn(context.actions, t.resource))
        throw new Error(`${at}.resource names "${String(t.resource)}", which is not a declared resource.`);
      const on: Array<'create' | 'update'> = t.on === undefined ? ['create'] : subset(t.on, RUN_TRIGGER_EVENTS, `${at}.on`);
      let fields: string[] | undefined;
      if (t.fields !== undefined) {
        if (!Array.isArray(t.fields) || !t.fields.length || t.fields.length > 20)
          throw new Error(`${at}.fields is a non-empty list of at most 20 field names.`);
        fields = [];
        for (const f of t.fields) {
          if (typeof f !== 'string' || !FIELD_NAME.test(f)) throw new Error(`${at}.fields names invalid column "${String(f)}".`);
          if (!fields.includes(f)) fields.push(f);
        }
      }
      if (typeof t.prompt !== 'string' || !t.prompt.trim() || t.prompt.trim().length > 2000)
        throw new Error(`${at}.prompt is a non-empty string of at most 2000 characters.`);
      let agent: string | undefined;
      if (t.agent !== undefined) {
        if (!agents || typeof t.agent !== 'string' || !Object.hasOwn(agents, t.agent))
          throw new Error(`${at}.agent names "${String(t.agent)}", which is not one of assistant.agents.`);
        agent = t.agent;
      }
      let roles: string[] | undefined;
      if (t.roles !== undefined) {
        if (!context.roles) throw new Error(`${at}.roles names roles, and the App declares no "auth" with roles.`);
        roles = subset(t.roles, context.roles as string[], `${at}.roles`);
      }
      if (t.enabled !== undefined && typeof t.enabled !== 'boolean') throw new Error(`${at}.enabled is true or false.`);
      let cooldownSeconds = DEFAULT_TRIGGER_COOLDOWN;
      if (t.cooldownSeconds !== undefined) {
        if (
          !Number.isSafeInteger(t.cooldownSeconds) ||
          (t.cooldownSeconds as number) < 0 ||
          (t.cooldownSeconds as number) > MAX_TRIGGER_COOLDOWN
        )
          throw new Error(`${at}.cooldownSeconds is a whole number, 0 to ${MAX_TRIGGER_COOLDOWN}.`);
        cooldownSeconds = t.cooldownSeconds as number;
      }
      triggers.push({
        id: t.id,
        label: t.label.trim(),
        ...(t.description !== undefined ? { description: (t.description as string).trim() } : {}),
        resource: t.resource,
        on,
        ...(fields ? { fields } : {}),
        prompt: t.prompt.trim(),
        ...(agent ? { agent } : {}),
        ...(roles ? { roles } : {}),
        enabled: t.enabled !== false,
        cooldownSeconds,
      });
    }
  }
  return { maxConcurrent, maxSteps, presets, schedules, triggers };
}

function parseEvalStringList(raw: unknown, where: string): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${where} is a non-empty list of non-empty strings.`);
  }
  return [...new Set((raw as string[]).map((item) => item.trim()))];
}

export function parseEvals(
  raw: unknown,
  agents: Record<string, AppAssistantAgent> | undefined,
  context: AssistantContext,
  where: string,
): AppAssistantEvalCase[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_EVALS) {
    throw new Error(`${where} is a list of 1 to ${MAX_EVALS} evaluation cases.`);
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    const at = `${where}[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${at} is an object: { id, label, prompt, expect }.`);
    }
    const e = entry as Record<string, unknown>;
    for (const key of Object.keys(e)) {
      if (!(EVAL_KEYS as readonly string[]).includes(key)) {
        throw new Error(`${at} has an unknown key "${key}"; an eval case takes ${EVAL_KEYS.join(', ')}.`);
      }
    }
    if (typeof e.id !== 'string' || !RUN_PRESET_ID.test(e.id)) {
      throw new Error(`${at}.id is a lowercase identifier (letters, digits, hyphens, underscores).`);
    }
    if (seen.has(e.id)) throw new Error(`${at}.id "${e.id}" is declared more than once.`);
    seen.add(e.id);
    if (typeof e.label !== 'string' || !e.label.trim() || e.label.trim().length > 80) {
      throw new Error(`${at}.label is a non-empty string up to 80 characters.`);
    }
    if (e.description !== undefined && (typeof e.description !== 'string' || !e.description.trim() || e.description.trim().length > 240)) {
      throw new Error(`${at}.description is a non-empty string up to 240 characters.`);
    }
    if (typeof e.prompt !== 'string' || !e.prompt.trim() || e.prompt.trim().length > 2000) {
      throw new Error(`${at}.prompt is a non-empty string up to 2000 characters.`);
    }
    if (e.agent !== undefined) {
      if (!agents || typeof e.agent !== 'string' || !Object.hasOwn(agents, e.agent)) {
        throw new Error(`${at}.agent names "${String(e.agent)}", which is not one of assistant.agents.`);
      }
    }
    let evalRoles: string[] | undefined;
    if (e.roles !== undefined) {
      if (!context.roles) throw new Error(`${at}.roles names roles, and the App declares no "auth" with roles.`);
      evalRoles = subset(e.roles, context.roles as string[], `${at}.roles`);
    }
    if (!e.expect || typeof e.expect !== 'object' || Array.isArray(e.expect)) {
      throw new Error(`${at}.expect is an object declaring at least one expectation.`);
    }
    const ex = e.expect as Record<string, unknown>;
    for (const key of Object.keys(ex)) {
      if (!(EVAL_EXPECT_KEYS as readonly string[]).includes(key)) {
        throw new Error(`${at}.expect has an unknown key "${key}"; it takes ${EVAL_EXPECT_KEYS.join(', ')}.`);
      }
    }
    const expect: AppAssistantEvalExpect = {};
    if (ex.answerMatches !== undefined) {
      if (typeof ex.answerMatches !== 'string' || !ex.answerMatches.trim()) {
        throw new Error(`${at}.expect.answerMatches is a non-empty string.`);
      }
      expect.answerMatches = ex.answerMatches.trim();
    }
    if (ex.expectedTools !== undefined) expect.expectedTools = parseEvalStringList(ex.expectedTools, `${at}.expect.expectedTools`);
    if (ex.forbiddenTools !== undefined) expect.forbiddenTools = parseEvalStringList(ex.forbiddenTools, `${at}.expect.forbiddenTools`);
    if (ex.expectedBlocks !== undefined) expect.expectedBlocks = parseEvalStringList(ex.expectedBlocks, `${at}.expect.expectedBlocks`);
    if (ex.expectCitations !== undefined) {
      if (typeof ex.expectCitations !== 'boolean') throw new Error(`${at}.expect.expectCitations is true or false.`);
      expect.expectCitations = ex.expectCitations;
    }
    if (ex.expectReasoning !== undefined) {
      if (typeof ex.expectReasoning !== 'boolean') throw new Error(`${at}.expect.expectReasoning is true or false.`);
      expect.expectReasoning = ex.expectReasoning;
    }
    if (ex.maxTokens !== undefined) {
      if (typeof ex.maxTokens !== 'number' || !Number.isInteger(ex.maxTokens) || ex.maxTokens < 1) {
        throw new Error(`${at}.expect.maxTokens is a positive integer.`);
      }
      expect.maxTokens = ex.maxTokens;
    }
    if (ex.maxSteps !== undefined) {
      if (typeof ex.maxSteps !== 'number' || !Number.isInteger(ex.maxSteps) || ex.maxSteps < 1 || ex.maxSteps > 32) {
        throw new Error(`${at}.expect.maxSteps is an integer from 1 to 32.`);
      }
      expect.maxSteps = ex.maxSteps;
    }
    if (!Object.keys(expect).length) {
      throw new Error(`${at}.expect declares at least one expectation.`);
    }
    return {
      id: e.id,
      label: e.label.trim(),
      ...(e.description === undefined ? {} : { description: (e.description as string).trim() }),
      prompt: e.prompt.trim(),
      ...(e.agent === undefined ? {} : { agent: e.agent as string }),
      ...(evalRoles ? { roles: evalRoles } : {}),
      expect,
    };
  });
}
