/**
 * Runtime projection and role/agent narrowing helpers for an App's assistant.
 */
import type { AppAssistantExternalTool, AppAssistantMcpServer } from './appAssistantExternal.js';
import type { AppAssistantSkill } from './appAssistantSkills.js';
import type {
  AppAssistant,
  AppAssistantAgent,
  AppAssistantKnowledgeSource,
  AppAssistantMemory,
  AssistantLimits,
  AssistantStarter,
  ServedAssistantAgent,
  ServedAssistantBackgroundRuns,
  ServedAssistantEvalCase,
  ServedAssistantKnowledge,
  ServedAssistantMemory,
} from './appAssistant.js';
/**
 * The starters a person holding `roles` is offered, as they are served: one for other roles is left out, and the
 * rest carry no role list (which roles an App has is not the browser's to know). One that named only roles is a bare
 * line again, offered everywhere.
 */
export function startersFor(
  starters: readonly (string | AssistantStarter)[] | undefined,
  roles: readonly string[],
): Array<string | AssistantStarter> {
  return (starters ?? []).flatMap((starter): Array<string | AssistantStarter> => {
    if (typeof starter === 'string' || !starter.roles) return [starter];
    if (!starter.roles.some((role) => roles.includes(role))) return [];
    const { roles: _roles, ...rest } = starter;
    return [rest.views || rest.records ? rest : rest.text];
  });
}

/** Where the person is, as the starters read it: the view that is the room, the table of the record that is open. */
interface StarterPlace {
  view?: string;
  record?: string;
}

/** The starters offered here, in the App's order: every bare line, and a scoped one where its view or record is. */
export function startersHere(starters: readonly (string | AssistantStarter)[] | undefined, here: StarterPlace): string[] {
  return (starters ?? []).flatMap((starter) => {
    if (typeof starter === 'string') return [starter];
    const offered =
      (here.view !== undefined && starter.views?.includes(here.view)) ||
      (here.record !== undefined && starter.records?.includes(here.record));
    return offered ? [starter.text] : [];
  });
}

/** Whether a person holding `roles` may use `agent`: an agent without `roles` is offered to everyone who may open the assistant. */
function agentAllowedFor(agent: Pick<AppAssistantAgent, 'roles'>, roles: readonly string[]): boolean {
  return !agent.roles || agent.roles.some((role) => roles.includes(role));
}

/**
 * The agents a person holding `roles` is offered, as they are served: agents for other roles are left out, each agent's
 * `starters` are filtered for `roles`, `subagents` only name accessible sibling agents, and `roles` itself is never sent.
 */
export function agentsFor(
  agents: ReadonlyArray<ServedAssistantAgent & { roles?: readonly string[] }> | undefined,
  roles: readonly string[],
): ServedAssistantAgent[] {
  if (!agents?.length) return [];
  const accessible = agents.filter((agent) => !agent.roles || agent.roles.some((role) => roles.includes(role)));
  const ids = new Set(accessible.map((agent) => agent.id));
  return accessible.map(({ roles: _roles, starters, subagents, ...rest }) => {
    const theirs = startersFor(starters, roles);
    const allowedSubs = subagents?.filter((id) => ids.has(id));
    return {
      ...rest,
      ...(theirs.length ? { starters: theirs } : {}),
      ...(allowedSubs?.length ? { subagents: allowedSubs } : {}),
    };
  });
}

/** Whether a viewer holding `roles` may write or delete `'app'`-scoped shared memories. */
export function canWriteSharedMemory(memory: AppAssistantMemory | undefined, roles: readonly string[]): boolean {
  if (!memory || !memory.scopes.includes('app')) return false;
  return !memory.sharedRoles || memory.sharedRoles.some((role) => roles.includes(role));
}

/** Viewer-safe memory capability summary for `/api/app` (never leaks `sharedRoles`). */
export function memoryFor(
  memory: (ServedAssistantMemory & { sharedRoles?: readonly string[] }) | undefined,
  roles: readonly string[],
): ServedAssistantMemory | undefined {
  if (!memory) return undefined;
  const { sharedRoles, ...rest } = memory;
  const writable = memory.scopes.includes('app') && (!sharedRoles || sharedRoles.some((role) => roles.includes(role)));
  return { ...rest, ...(writable ? { canWriteShared: true } : {}) };
}

/** Viewer-safe knowledge source summaries for `/api/app` (filters by `roles` and strips `roles`). */
export function knowledgeFor(
  knowledge: ReadonlyArray<ServedAssistantKnowledge & { roles?: readonly string[] }> | undefined,
  roles: readonly string[],
): ServedAssistantKnowledge[] {
  if (!knowledge?.length) return [];
  return knowledge
    .filter((source) => !source.roles || source.roles.some((role) => roles.includes(role)))
    .map(({ roles: _roles, ...rest }) => rest);
}

/** Viewer-safe background runs capability for `/api/app` (filters presets/schedules/triggers by `roles` and strips `roles`). */
export function backgroundRunsFor(
  runs:
    | (Omit<ServedAssistantBackgroundRuns, 'presets' | 'schedules' | 'triggers'> & {
        presets: ReadonlyArray<ServedAssistantBackgroundRuns['presets'][number] & { roles?: readonly string[] }>;
        schedules?: ReadonlyArray<NonNullable<ServedAssistantBackgroundRuns['schedules']>[number] & { roles?: readonly string[] }>;
        triggers?: ReadonlyArray<NonNullable<ServedAssistantBackgroundRuns['triggers']>[number] & { roles?: readonly string[] }>;
      })
    | undefined,
  roles: readonly string[],
): ServedAssistantBackgroundRuns | undefined {
  if (!runs) return undefined;
  const schedules = (runs.schedules ?? [])
    .filter((each) => !each.roles || each.roles.some((role) => roles.includes(role)))
    .map(({ roles: _roles, ...rest }) => rest);
  const triggers = (runs.triggers ?? [])
    .filter((each) => !each.roles || each.roles.some((role) => roles.includes(role)))
    .map(({ roles: _roles, ...rest }) => rest);
  return {
    maxConcurrent: runs.maxConcurrent,
    maxSteps: runs.maxSteps,
    presets: runs.presets
      .filter((preset) => !preset.roles || preset.roles.some((role) => roles.includes(role)))
      .map(({ roles: _roles, ...rest }) => rest),
    ...(schedules.length ? { schedules } : {}),
    ...(triggers.length ? { triggers } : {}),
  };
}

/** Viewer-safe eval cases for `/api/app` (filters by `roles` and strips `roles`). */
export function evalsFor(
  evals: ReadonlyArray<ServedAssistantEvalCase & { roles?: readonly string[] }> | undefined,
  roles: readonly string[],
): ServedAssistantEvalCase[] {
  if (!evals?.length) return [];
  return evals.filter((each) => !each.roles || each.roles.some((role) => roles.includes(role))).map(({ roles: _roles, ...rest }) => rest);
}

const minDefined = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);

function filterKnowledge(
  knowledge: Record<string, AppAssistantKnowledgeSource> | undefined,
  viewerRoles: readonly string[] | undefined,
  agentKeys?: readonly string[],
): Record<string, AppAssistantKnowledgeSource> | undefined {
  if (!knowledge) return undefined;
  const entries = Object.entries(knowledge).filter(([id, source]) => {
    if (agentKeys && !agentKeys.includes(id)) return false;
    if (viewerRoles && source.roles && !source.roles.some((role) => viewerRoles.includes(role))) return false;
    return true;
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function filterExternalTools(
  tools: Record<string, AppAssistantExternalTool> | undefined,
  viewerRoles: readonly string[] | undefined,
): Record<string, AppAssistantExternalTool> | undefined {
  if (!tools) return undefined;
  const entries = Object.entries(tools).filter(([, tool]) => {
    if (viewerRoles && tool.roles && !tool.roles.some((role) => viewerRoles.includes(role))) return false;
    return true;
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/**
 * Resolve an active named agent onto the App's base assistant definition, strictly narrowing authority and budgets.
 * Returns `{ assistant: base }` (with role-filtered knowledge sources) when the App declares no `agents`. Throws an
 * error if `agentId` is explicitly requested and does not exist or is not permitted for `viewerRoles`.
 */
function filterMcpServers(
  servers: Record<string, AppAssistantMcpServer> | undefined,
  viewerRoles?: readonly string[],
): Record<string, AppAssistantMcpServer> | undefined {
  if (!servers) return undefined;
  const entries = Object.entries(servers).filter(
    ([, srv]) => !srv.roles || !viewerRoles || viewerRoles.some((r) => srv.roles!.includes(r)),
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function filterSkills(
  skills: Record<string, AppAssistantSkill> | undefined,
  viewerRoles?: readonly string[],
  subsetIds?: readonly string[],
): Record<string, AppAssistantSkill> | undefined {
  if (!skills) return undefined;
  const entries = Object.entries(skills).filter(
    ([id, skill]) =>
      (!subsetIds || subsetIds.includes(id)) && (!skill.roles || !viewerRoles || viewerRoles.some((r) => skill.roles!.includes(r))),
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function roleInstructionLines(
  roleInstructions: Record<string, string> | undefined,
  viewerRoles: readonly string[] | undefined,
): string | undefined {
  if (!roleInstructions || !viewerRoles?.length) return undefined;
  const matched = Object.entries(roleInstructions)
    .filter(([role]) => viewerRoles.includes(role))
    .map(([role, text]) => `Role guidance (${role}): ${text}`);
  return matched.length ? matched.join('\n') : undefined;
}

/** Whether a named business command is explicitly allowlisted for direct execution under the viewer's own grants. */
export function isAutoApprovedCommand(
  assistant: Pick<AppAssistant, 'autoApproveCommands'>,
  resource: string,
  actionId: string,
  commandId: string | undefined,
): boolean {
  const list = assistant.autoApproveCommands;
  if (!list?.length || !commandId) return false;
  return list.includes(commandId) || list.includes(`${resource}.${actionId}`);
}

export function resolveAgentAssistant(
  base: AppAssistant,
  agentId: string | undefined,
  viewerRoles?: readonly string[],
): { assistant: AppAssistant; agent?: AppAssistantAgent } {
  const filteredExternal = filterExternalTools(base.externalTools, viewerRoles);
  const filteredMcp = filterMcpServers(base.mcpServers, viewerRoles);
  const roleGuidance = roleInstructionLines(base.roleInstructions, viewerRoles);
  const readOnlyExternalOf = (tools: readonly string[], external: typeof filteredExternal) => {
    if (!external || tools.includes('run')) return external;
    const kept = Object.fromEntries(Object.entries(external).filter(([, entry]) => entry.access !== 'write'));
    return Object.keys(kept).length ? kept : undefined;
  };
  const readOnlyMcpOf = (tools: readonly string[], servers: typeof filteredMcp) => {
    if (!servers || tools.includes('run')) return servers;
    const kept = Object.fromEntries(Object.entries(servers).filter(([, entry]) => entry.defaultAccess !== 'write'));
    return Object.keys(kept).length ? kept : undefined;
  };
  if (!base.agents || !Object.keys(base.agents).length) {
    if (agentId !== undefined) throw new Error('This assistant does not declare named agents.');
    const filteredKnowledge = filterKnowledge(base.knowledge, viewerRoles);
    const filteredSkills = filterSkills(base.skills, viewerRoles);
    const mergedInstructions = [base.instructions, roleGuidance].filter(Boolean).join('\n\n') || undefined;
    const scopedExternal = readOnlyExternalOf(base.tools, filteredExternal);
    const scopedMcp = readOnlyMcpOf(base.tools, filteredMcp);
    if (
      mergedInstructions === base.instructions &&
      filteredKnowledge === base.knowledge &&
      scopedExternal === base.externalTools &&
      scopedMcp === base.mcpServers &&
      filteredSkills === base.skills
    )
      return { assistant: base };
    return {
      assistant: {
        ...base,
        ...(mergedInstructions ? { instructions: mergedInstructions } : {}),
        ...(filteredKnowledge ? { knowledge: filteredKnowledge } : { knowledge: undefined }),
        ...(scopedExternal ? { externalTools: scopedExternal } : { externalTools: undefined }),
        ...(scopedMcp ? { mcpServers: scopedMcp } : { mcpServers: undefined }),
        ...(filteredSkills ? { skills: filteredSkills } : { skills: undefined }),
      },
    };
  }
  const roles = viewerRoles ?? [];
  const allowedEntries = Object.values(base.agents).filter((each) => (viewerRoles ? agentAllowedFor(each, roles) : true));
  let agent: AppAssistantAgent | undefined;
  if (agentId !== undefined) {
    const candidate = base.agents[agentId];
    if (!candidate || (viewerRoles && !agentAllowedFor(candidate, roles))) {
      throw new Error(`Agent "${agentId}" is not available to you here.`);
    }
    agent = candidate;
  } else {
    const fallback = base.defaultAgent ? base.agents[base.defaultAgent] : undefined;
    agent = fallback && (!viewerRoles || agentAllowedFor(fallback, roles)) ? fallback : allowedEntries[0];
  }
  if (!agent) {
    const filteredKnowledge = filterKnowledge(base.knowledge, viewerRoles);
    const filteredSkills = filterSkills(base.skills, viewerRoles);
    const mergedInstructions = [base.instructions, roleGuidance].filter(Boolean).join('\n\n') || undefined;
    const scopedExternal = readOnlyExternalOf(base.tools, filteredExternal);
    const scopedMcp = readOnlyMcpOf(base.tools, filteredMcp);
    return {
      assistant: {
        ...base,
        ...(mergedInstructions ? { instructions: mergedInstructions } : {}),
        ...(filteredKnowledge ? { knowledge: filteredKnowledge } : { knowledge: undefined }),
        ...(scopedExternal ? { externalTools: scopedExternal } : { externalTools: undefined }),
        ...(scopedMcp ? { mcpServers: scopedMcp } : { mcpServers: undefined }),
        ...(filteredSkills ? { skills: filteredSkills } : { skills: undefined }),
      },
    };
  }
  const tools = agent.tools ? base.tools.filter((tool) => agent.tools!.includes(tool)) : base.tools;
  const blocks = agent.blocks ? base.blocks.filter((block) => agent.blocks!.includes(block)) : base.blocks;
  const exclude = [...new Set([...base.exclude, ...(agent.exclude ?? [])])];
  const customBlocks =
    base.customBlocks && agent.customBlocks
      ? Object.fromEntries(Object.entries(base.customBlocks).filter(([name]) => agent.customBlocks!.includes(name)))
      : base.customBlocks;
  const memory = agent.memory === false ? undefined : base.memory;
  const knowledge = filterKnowledge(base.knowledge, viewerRoles, agent.knowledge);
  const skills = filterSkills(base.skills, viewerRoles, agent.skills);
  const scopedExternal = readOnlyExternalOf(tools, filteredExternal);
  const scopedMcp = readOnlyMcpOf(tools, filteredMcp);
  const instructions = [base.instructions, roleGuidance, agent.instructions].filter(Boolean).join('\n\n') || undefined;
  const limits: AssistantLimits = {
    ...(minDefined(base.limits.tokensPerTurn, agent.limits?.tokensPerTurn) !== undefined
      ? { tokensPerTurn: minDefined(base.limits.tokensPerTurn, agent.limits?.tokensPerTurn) }
      : {}),
    ...(minDefined(base.limits.tokensPerPersonPerDay, agent.limits?.tokensPerPersonPerDay) !== undefined
      ? { tokensPerPersonPerDay: minDefined(base.limits.tokensPerPersonPerDay, agent.limits?.tokensPerPersonPerDay) }
      : {}),
    ...(minDefined(base.limits.tokensPerDay, agent.limits?.tokensPerDay) !== undefined
      ? { tokensPerDay: minDefined(base.limits.tokensPerDay, agent.limits?.tokensPerDay) }
      : {}),
    ...(minDefined(base.limits.usdPerPersonPerDay, agent.limits?.usdPerPersonPerDay) !== undefined
      ? { usdPerPersonPerDay: minDefined(base.limits.usdPerPersonPerDay, agent.limits?.usdPerPersonPerDay) }
      : {}),
    ...(minDefined(base.limits.usdPerTenantPerDay, agent.limits?.usdPerTenantPerDay) !== undefined
      ? { usdPerTenantPerDay: minDefined(base.limits.usdPerTenantPerDay, agent.limits?.usdPerTenantPerDay) }
      : {}),
    ...(minDefined(base.limits.usdPerDay, agent.limits?.usdPerDay) !== undefined
      ? { usdPerDay: minDefined(base.limits.usdPerDay, agent.limits?.usdPerDay) }
      : {}),
    ...(minDefined(base.limits.steps, agent.limits?.steps) !== undefined
      ? { steps: minDefined(base.limits.steps, agent.limits?.steps) }
      : {}),
  };
  const accessibleSubagents = agent.subagents?.filter((id) => {
    const target = base.agents?.[id];
    return Boolean(target && (!viewerRoles || agentAllowedFor(target, roles)));
  });
  const resolvedAgent: AppAssistantAgent = {
    ...agent,
    ...(accessibleSubagents?.length ? { subagents: accessibleSubagents } : { subagents: undefined }),
  };
  return {
    agent: resolvedAgent,
    assistant: {
      ...base,
      ...(instructions ? { instructions } : {}),
      model: agent.model ?? base.model,
      ...((agent.provider ?? base.provider) ? { provider: agent.provider ?? base.provider } : {}),
      ...((agent.fallbackModels ?? base.fallbackModels) ? { fallbackModels: agent.fallbackModels ?? base.fallbackModels } : {}),
      ...((agent.effort ?? base.effort) ? { effort: agent.effort ?? base.effort } : {}),
      starters: agent.starters ?? base.starters,
      tools,
      blocks,
      exclude,
      limits,
      ...(customBlocks && Object.keys(customBlocks).length ? { customBlocks } : { customBlocks: undefined }),
      ...(memory ? { memory } : { memory: undefined }),
      ...(knowledge ? { knowledge } : { knowledge: undefined }),
      ...(scopedExternal ? { externalTools: scopedExternal } : { externalTools: undefined }),
      ...(scopedMcp ? { mcpServers: scopedMcp } : { mcpServers: undefined }),
      ...(skills ? { skills } : { skills: undefined }),
    },
  };
}
