/**
 * The Console's Agents room: per-App AI token & USD spend breakdown, active and
 * recent background agent runs with cancel/retry controls, configured MCP
 * servers and skills inventory, and historical eval scorecards.
 *
 * Authority is strictly per App, never the Console's `admitted` role alone.
 * Each request projects the suite session through the target App's own auth
 * runtime (`grantsIn`) and admits the caller only when that App grants
 * `operations: ['agents']` OR the App's `admin` role. One App's grant never
 * reaches another App's telemetry or controls. Mutations (`cancel`, `retry`)
 * check `x-mistri-account`, re-verify the grant after reading the request body,
 * and record the acting account id. No prompt text, tool payloads, secrets,
 * or internal endpoint URLs leave this surface.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, readJson, send } from '@mistriwork/engine/server/http/reply.js';
import { AI_USAGE_TABLE } from '../../adapters/ai/aiUsage.js';
import { ASSISTANT_TABLES } from '../../adapters/assistant/assistantStore.js';
import type { AppDef } from '../../shared/app.js';
import type { AiUsageRecord } from '../agents/aiUsage.js';
import { grantsIn, type ConsoleOperationsOwner } from './operations.js';

interface ConsoleAgentSpendRow {
  readonly tenant: string;
  readonly model: string;
  readonly provider?: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
}

interface ConsoleAgentDailyBudget {
  readonly spentUsdToday: number;
  readonly limitUsdPerDay?: number;
  readonly limitUsdPerTenantPerDay?: number;
  readonly limitUsdPerPersonPerDay?: number;
  readonly percentUsed?: number;
  readonly status: 'ok' | 'warning' | 'exceeded';
}

interface ConsoleAgentSpendSummary {
  readonly totalRequests: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly dailyBudget?: ConsoleAgentDailyBudget;
  readonly byTenant: readonly ConsoleAgentSpendRow[];
  readonly byModel: readonly ConsoleAgentSpendRow[];
  readonly breakdown: readonly ConsoleAgentSpendRow[];
}

type ConsoleAgentRunStatus = 'queued' | 'running' | 'awaiting' | 'completed' | 'failed' | 'cancelled';

export interface ConsoleAgentRun {
  readonly id: string;
  readonly agent?: string;
  readonly title?: string;
  readonly status: ConsoleAgentRunStatus;
  readonly model?: string;
  readonly tenant?: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly tokens: number;
  readonly steps?: number;
  readonly error: string | null;
}

interface ConsoleMcpServerInfo {
  readonly id: string;
  readonly name: string;
  readonly transport: string;
  readonly status: 'connected' | 'configured' | 'degraded' | 'unavailable';
  readonly toolCount: number;
  readonly defaultAccess?: 'read' | 'write';
  readonly description?: string;
}

interface ConsoleAgentSkillInfo {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind?: 'skill' | 'tool' | 'agent';
  readonly access?: 'read' | 'write';
}

interface ConsoleAgentInventory {
  readonly mcpServers: readonly ConsoleMcpServerInfo[];
  readonly skills: readonly ConsoleAgentSkillInfo[];
}

export interface ConsoleEvalScorecard {
  readonly runId: string;
  readonly timestamp: string;
  readonly suite: string;
  readonly agentId?: string;
  readonly passRate: number;
  readonly passed: number;
  readonly total: number;
  readonly avgScore: number;
  readonly totalCostUsd?: number;
  readonly regression: boolean;
}

/** Controlled domain refusal thrown by a run cancel/retry handler. */
export class ConsoleAgentRunRefusal extends Error {
  readonly code: string;
  constructor(code: 'not_found' | 'not_cancellable' | 'not_retryable' | 'unavailable', message?: string) {
    super(message ?? code);
    this.name = 'ConsoleAgentRunRefusal';
    this.code = code;
  }
}

/** One App's Agents room data and run controls, supplied by its host. */
export interface ConsoleAgentsProvider {
  readonly spend?: () => Promise<ConsoleAgentSpendSummary> | ConsoleAgentSpendSummary;
  readonly runs?: () => Promise<readonly ConsoleAgentRun[]> | readonly ConsoleAgentRun[];
  readonly cancelRun?: (runId: string, operatorId: string) => Promise<ConsoleAgentRun | null> | ConsoleAgentRun | null;
  readonly retryRun?: (runId: string, operatorId: string) => Promise<ConsoleAgentRun | null> | ConsoleAgentRun | null;
  readonly inventory?: () => Promise<ConsoleAgentInventory> | ConsoleAgentInventory;
  readonly evals?: () => Promise<readonly ConsoleEvalScorecard[]> | readonly ConsoleEvalScorecard[];
}

const EMPTY_SPEND: ConsoleAgentSpendSummary = Object.freeze({
  totalRequests: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalTokens: 0,
  totalCostUsd: 0,
  byTenant: [],
  byModel: [],
  breakdown: [],
});

const EMPTY_INVENTORY: ConsoleAgentInventory = Object.freeze({
  mcpServers: [],
  skills: [],
});

const SECTIONS = ['spend', 'runs', 'inventory', 'evals'] as const;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

const roundUsd = (value: number) => Number(value.toFixed(6));

const refuse = (response: ServerResponse, status: number, code: string) => {
  send(response, status, { ok: false, code });
  return true;
};

/** Whether the caller holds this App's `operations: ['agents']` grant or its `admin` role. */
async function canAccessAgents(
  owner: Pick<ConsoleOperationsOwner, 'auth' | 'app'>,
  request: IncomingMessage,
  accountId: string,
): Promise<boolean> {
  const { roles, grants } = await grantsIn(owner, request, accountId);
  return grants.has('agents') || roles.includes('admin');
}

/** Aggregate zero-PII `AiUsageRecord` entries into App totals plus tenant, model, and tenant×model breakdowns. */
export function aggregateAiUsageRecords(records: readonly AiUsageRecord[]): ConsoleAgentSpendSummary {
  let totalRequests = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;

  interface Bucket {
    tenant: string;
    model: string;
    provider?: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  }

  const byTenantMap = new Map<string, Bucket>();
  const byModelMap = new Map<string, Bucket>();
  const breakdownMap = new Map<string, Bucket>();

  const bump = (map: Map<string, Bucket>, key: string, seed: { tenant: string; model: string; provider?: string }, rec: AiUsageRecord) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        tenant: seed.tenant,
        model: seed.model,
        ...(seed.provider ? { provider: seed.provider } : {}),
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      };
      map.set(key, bucket);
    }
    bucket.requests += 1;
    bucket.inputTokens += rec.inputTokens;
    bucket.outputTokens += rec.outputTokens;
    bucket.cachedInputTokens += rec.cachedInputTokens;
    bucket.totalTokens += rec.totalTokens;
    bucket.estimatedCostUsd += rec.estimatedCostUsd;
  };

  for (const rec of records) {
    const tenant = rec.tenantId?.trim() || 'default';
    const model = rec.model?.trim() || 'unknown';
    totalRequests += 1;
    totalInputTokens += rec.inputTokens;
    totalOutputTokens += rec.outputTokens;
    totalTokens += rec.totalTokens;
    totalCostUsd += rec.estimatedCostUsd;

    bump(byTenantMap, tenant, { tenant, model: 'all' }, rec);
    bump(byModelMap, model, { tenant: 'all', model, provider: rec.provider }, rec);
    bump(breakdownMap, `${tenant}\0${model}`, { tenant, model, provider: rec.provider }, rec);
  }

  const finalize = (map: Map<string, Bucket>): ConsoleAgentSpendRow[] =>
    [...map.values()]
      .map((row) => ({
        ...row,
        estimatedCostUsd: roundUsd(row.estimatedCostUsd),
      }))
      .sort(
        (a, b) =>
          b.estimatedCostUsd - a.estimatedCostUsd ||
          b.totalTokens - a.totalTokens ||
          a.tenant.localeCompare(b.tenant) ||
          a.model.localeCompare(b.model),
      );

  return {
    totalRequests,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    totalCostUsd: roundUsd(totalCostUsd),
    byTenant: finalize(byTenantMap),
    byModel: finalize(byModelMap),
    breakdown: finalize(breakdownMap),
  };
}

function readSqliteSpend(appId: string, databases: readonly { readonly name: string; readonly url?: string }[]): ConsoleAgentSpendSummary {
  const rows: ConsoleAgentSpendRow[] = [];
  for (const dbInfo of databases) {
    if (!dbInfo.url || dbInfo.url.includes('://') || !existsSync(dbInfo.url)) continue;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbInfo.url, { readOnly: true });
      const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(AI_USAGE_TABLE);
      if (!exists) continue;
      const found = db
        .prepare(
          `SELECT tenant, kind, SUM(calls) AS calls, SUM(tokens) AS tokens, SUM(cost_micros) AS cost_micros
           FROM "${AI_USAGE_TABLE}" WHERE app = ? GROUP BY tenant, kind`,
        )
        .all(appId) as Array<{ tenant: string; kind: string; calls: number; tokens: number; cost_micros: number }>;
      for (const row of found) {
        rows.push({
          tenant: row.tenant || 'default',
          model: row.kind || 'assistant',
          requests: Number(row.calls ?? 0),
          inputTokens: Number(row.tokens ?? 0),
          outputTokens: 0,
          totalTokens: Number(row.tokens ?? 0),
          estimatedCostUsd: roundUsd(Number(row.cost_micros ?? 0) / 1_000_000),
        });
      }
    } catch {
      /* An unreadable or non-SQLite database contributes nothing rather than breaking the room. */
    } finally {
      db?.close();
    }
  }
  if (!rows.length) return EMPTY_SPEND;
  let totalRequests = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  for (const r of rows) {
    totalRequests += r.requests;
    totalInputTokens += r.inputTokens;
    totalOutputTokens += r.outputTokens;
    totalTokens += r.totalTokens;
    totalCostUsd += r.estimatedCostUsd;
  }
  return {
    totalRequests,
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    totalCostUsd: roundUsd(totalCostUsd),
    byTenant: rows,
    byModel: rows,
    breakdown: rows,
  };
}

function readSqliteBackgroundRuns(
  appId: string,
  databases: readonly { readonly name: string; readonly url?: string }[],
): ConsoleAgentRun[] {
  const runs: ConsoleAgentRun[] = [];
  for (const dbInfo of databases) {
    if (!dbInfo.url || dbInfo.url.includes('://') || !existsSync(dbInfo.url)) continue;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbInfo.url, { readOnly: true });
      const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(ASSISTANT_TABLES.event);
      if (!exists) continue;
      const found = db
        .prepare(
          `SELECT e.body, e.at, c.tenant
           FROM "${ASSISTANT_TABLES.event}" e
           JOIN "${ASSISTANT_TABLES.conversation}" c ON c.id = e.conversation
           WHERE c.app = ? AND e.kind = 'run'
           ORDER BY e.at DESC LIMIT 100`,
        )
        .all(appId) as Array<{ body: string; at: string; tenant: string }>;
      for (const row of found) {
        try {
          const parsed = JSON.parse(row.body) as Record<string, unknown>;
          const id = typeof parsed.id === 'string' ? parsed.id : '';
          const status = parsed.status as ConsoleAgentRunStatus;
          if (!id || !['queued', 'running', 'awaiting', 'completed', 'failed', 'cancelled'].includes(status)) continue;
          runs.push({
            id,
            ...(typeof parsed.agent === 'string' && parsed.agent ? { agent: parsed.agent } : {}),
            ...(typeof parsed.title === 'string' && parsed.title ? { title: parsed.title } : {}),
            status,
            ...(typeof parsed.model === 'string' && parsed.model ? { model: parsed.model } : {}),
            tenant: row.tenant || 'default',
            startedAt: typeof parsed.createdAt === 'string' && parsed.createdAt ? parsed.createdAt : row.at,
            finishedAt: typeof parsed.finishedAt === 'string' && parsed.finishedAt ? parsed.finishedAt : null,
            tokens: typeof parsed.tokens === 'number' && Number.isFinite(parsed.tokens) ? parsed.tokens : 0,
            ...(typeof parsed.steps === 'number' && Number.isFinite(parsed.steps) ? { steps: parsed.steps } : {}),
            error: status === 'failed' && typeof parsed.summary === 'string' ? parsed.summary : null,
          });
        } catch {
          /* Skip malformed run metadata rows. */
        }
      }
    } catch {
      /* Ignore unreadable stores. */
    } finally {
      db?.close();
    }
  }
  return runs;
}

function readEvalScorecardsFromDir(appDir: string | undefined): ConsoleEvalScorecard[] {
  if (!appDir) return [];
  const candidates = [join(appDir, '.mistri', 'evals'), join(appDir, 'evals', 'results')];
  const scorecards: ConsoleEvalScorecard[] = [];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .reverse()
        .slice(0, 50);
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown;
        const fallbackId = file.replace(/\.json$/, '');
        const pushCard = (entry: Record<string, unknown>, idx: number) => {
          const total = typeof entry.total === 'number' ? entry.total : typeof entry.totalCases === 'number' ? entry.totalCases : 0;
          const passed = typeof entry.passed === 'number' ? entry.passed : typeof entry.passedCases === 'number' ? entry.passedCases : 0;
          const passRate = typeof entry.passRate === 'number' ? entry.passRate : total > 0 ? Number((passed / total).toFixed(4)) : 0;
          const avgScore =
            typeof entry.avgScore === 'number' ? entry.avgScore : typeof entry.passAtK === 'number' ? entry.passAtK : passRate;
          const regressions = Array.isArray(entry.regressions) ? entry.regressions : [];
          const regression =
            typeof entry.regression === 'boolean' ? entry.regression : regressions.length > 0 || entry.ok === false || passed < total;
          scorecards.push({
            runId: typeof entry.runId === 'string' && entry.runId ? entry.runId : idx === 0 ? fallbackId : `${fallbackId}-${idx}`,
            timestamp:
              typeof entry.timestamp === 'string'
                ? entry.timestamp
                : typeof entry.ranAt === 'string'
                  ? entry.ranAt
                  : new Date(0).toISOString(),
            suite: typeof entry.suite === 'string' && entry.suite ? entry.suite : fallbackId,
            ...(typeof entry.agentId === 'string' && entry.agentId ? { agentId: entry.agentId } : {}),
            passRate,
            passed,
            total,
            avgScore,
            ...(typeof entry.totalCostUsd === 'number' ? { totalCostUsd: entry.totalCostUsd } : {}),
            regression,
          });
        };
        if (Array.isArray(raw)) {
          raw.forEach((item, idx) => {
            if (item && typeof item === 'object') pushCard(item as Record<string, unknown>, idx);
          });
        } else if (raw && typeof raw === 'object') {
          const obj = raw as Record<string, unknown>;
          if (Array.isArray(obj.suites)) {
            obj.suites.forEach((suiteItem, idx) => {
              if (suiteItem && typeof suiteItem === 'object') {
                const s = suiteItem as Record<string, unknown>;
                pushCard(
                  {
                    ...s,
                    runId: typeof s.runId === 'string' ? s.runId : `${fallbackId}-${idx + 1}`,
                    timestamp: typeof s.timestamp === 'string' ? s.timestamp : obj.timestamp,
                  },
                  idx,
                );
              }
            });
          } else {
            pushCard(obj, 0);
          }
        }
      } catch {
        /* Skip invalid JSON files. */
      }
    }
  }
  return scorecards.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** Build a default ConsoleAgentsProvider from an App's live assistant declaration, databases, usage tracker, and eval directory. */
export function createConsoleAgentsProvider(input: {
  readonly app: () => AppDef;
  readonly appDir?: string;
  readonly usage?: () => readonly AiUsageRecord[];
  readonly databases?: () => readonly { readonly name: string; readonly url?: string }[];
  readonly runs?: () => Promise<readonly ConsoleAgentRun[]> | readonly ConsoleAgentRun[];
  readonly cancelRun?: ConsoleAgentsProvider['cancelRun'];
  readonly retryRun?: ConsoleAgentsProvider['retryRun'];
  readonly evals?: ConsoleAgentsProvider['evals'];
}): ConsoleAgentsProvider {
  const inventory = (): ConsoleAgentInventory => {
    const assistant = input.app().assistant;
    if (!assistant) return EMPTY_INVENTORY;
    const mcpServers: ConsoleMcpServerInfo[] = Object.values(assistant.mcpServers ?? {}).map((srv) => ({
      id: srv.id,
      name: srv.label,
      transport: 'streamable-http',
      status: 'configured',
      toolCount: srv.allowTools?.length ?? 0,
      defaultAccess: srv.defaultAccess,
      ...(srv.description ? { description: srv.description } : {}),
    }));
    const skills: ConsoleAgentSkillInfo[] = [
      ...Object.values(assistant.skills ?? {}).map((skill) => ({
        id: skill.id,
        name: skill.label,
        description: skill.description,
        kind: 'skill' as const,
      })),
      ...Object.values(assistant.externalTools ?? {}).map((tool) => ({
        id: tool.id,
        name: tool.label,
        description: tool.description,
        kind: 'tool' as const,
        access: tool.access,
      })),
      ...Object.entries(assistant.agents ?? {}).map(([id, agent]) => ({
        id,
        name: agent.name,
        description: agent.description ?? '',
        kind: 'agent' as const,
      })),
    ];
    return { mcpServers, skills };
  };

  const readSqliteSpendToday = (
    appId: string,
    databases: readonly { readonly name: string; readonly url?: string }[],
    day: string,
  ): number => {
    let totalMicros = 0;
    for (const dbInfo of databases) {
      if (!dbInfo.url || dbInfo.url.includes('://') || !existsSync(dbInfo.url)) continue;
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbInfo.url, { readOnly: true });
        const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(AI_USAGE_TABLE);
        if (!exists) continue;
        const row = db
          .prepare(`SELECT COALESCE(SUM(cost_micros), 0) AS cost_micros FROM "${AI_USAGE_TABLE}" WHERE app = ? AND day = ?`)
          .get(appId, day) as { cost_micros?: number } | undefined;
        totalMicros += Number(row?.cost_micros ?? 0);
      } catch {
        /* Ignore unreadable stores. */
      } finally {
        db?.close();
      }
    }
    return roundUsd(totalMicros / 1_000_000);
  };

  const dailyBudgetOf = (
    records: readonly AiUsageRecord[] | undefined,
    databases: readonly { readonly name: string; readonly url?: string }[] | undefined,
  ): ConsoleAgentDailyBudget | undefined => {
    const limits = input.app().assistant?.limits;
    const limitUsdPerDay = limits?.usdPerDay;
    const limitUsdPerTenantPerDay = limits?.usdPerTenantPerDay;
    const limitUsdPerPersonPerDay = limits?.usdPerPersonPerDay;
    if (limitUsdPerDay === undefined && limitUsdPerTenantPerDay === undefined && limitUsdPerPersonPerDay === undefined) {
      return undefined;
    }
    const day = new Date().toISOString().slice(0, 10);
    let spentUsdToday = 0;
    if (records?.length) {
      for (const rec of records) {
        if (typeof rec.recordedAt === 'string' && rec.recordedAt.startsWith(day)) {
          spentUsdToday += rec.estimatedCostUsd;
        }
      }
      spentUsdToday = roundUsd(spentUsdToday);
    } else if (databases) {
      spentUsdToday = readSqliteSpendToday(input.app().id, databases, day);
    }
    const effectiveLimit = limitUsdPerDay ?? limitUsdPerTenantPerDay ?? limitUsdPerPersonPerDay;
    const percentUsed =
      effectiveLimit !== undefined && effectiveLimit > 0
        ? Math.min(100, Math.max(0, Math.round((spentUsdToday / effectiveLimit) * 100)))
        : undefined;
    const status: ConsoleAgentDailyBudget['status'] =
      effectiveLimit !== undefined && spentUsdToday >= effectiveLimit
        ? 'exceeded'
        : percentUsed !== undefined && percentUsed >= 80
          ? 'warning'
          : 'ok';
    return {
      spentUsdToday,
      ...(limitUsdPerDay !== undefined ? { limitUsdPerDay } : {}),
      ...(limitUsdPerTenantPerDay !== undefined ? { limitUsdPerTenantPerDay } : {}),
      ...(limitUsdPerPersonPerDay !== undefined ? { limitUsdPerPersonPerDay } : {}),
      ...(percentUsed !== undefined ? { percentUsed } : {}),
      status,
    };
  };

  return Object.freeze({
    spend: async () => {
      const records = input.usage?.();
      const databases = input.databases?.();
      const base =
        records && records.length ? aggregateAiUsageRecords(records) : databases ? readSqliteSpend(input.app().id, databases) : EMPTY_SPEND;
      const dailyBudget = dailyBudgetOf(records, databases);
      return dailyBudget ? { ...base, dailyBudget } : base;
    },
    runs: async () => {
      if (input.runs) return input.runs();
      if (input.databases) return readSqliteBackgroundRuns(input.app().id, input.databases());
      return [];
    },
    ...(input.cancelRun ? { cancelRun: input.cancelRun } : {}),
    ...(input.retryRun ? { retryRun: input.retryRun } : {}),
    inventory,
    evals: async () => {
      if (input.evals) return input.evals();
      return readEvalScorecardsFromDir(input.appDir);
    },
  });
}

async function readSection<T>(fn: (() => Promise<T> | T) | undefined, fallback: T): Promise<T> {
  if (!fn) return fallback;
  return await fn();
}

/**
 * Answer one `/api/console/agents…` request; returns false for any other path.
 * `acknowledged` is called once a run mutation (`cancel` or `retry`) commits.
 */
export async function consoleAgentsApi(
  input: Readonly<{
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    path: string;
    accountId: string;
    owners: readonly ConsoleOperationsOwner[];
    acknowledged: () => void;
  }>,
): Promise<boolean> {
  const { request, response, url, accountId, owners } = input;
  if (input.path !== '/agents' && !input.path.startsWith('/agents/')) return false;

  const method = request.method ?? 'GET';
  const reading = method === 'GET' || method === 'HEAD';

  // List authorized Apps: GET /api/console/agents or GET /api/console/agents/apps
  if (input.path === '/agents' || input.path === '/agents/apps') {
    if (!reading) return refuse(response, 405, 'invalid_request');
    if (url.searchParams.size > 0) return refuse(response, 400, 'invalid_request');
    const apps = [];
    for (const owner of owners) {
      if (!owner.agents) continue;
      if (await canAccessAgents(owner, request, accountId)) {
        apps.push({
          id: owner.appId,
          name: owner.name,
          sections: [...SECTIONS],
        });
      }
    }
    send(response, 200, { ok: true, apps });
    return true;
  }

  // Run mutation: POST /api/console/agents/apps/:appId/runs/:runId/(cancel|retry)
  const runActionMatch = /^\/agents\/apps\/([A-Za-z0-9_-]{1,64})\/runs\/([^/]+)\/(cancel|retry)$/.exec(input.path);
  if (runActionMatch) {
    const [, appId, rawRunId, action] = runActionMatch;
    const runId = decodeURIComponent(rawRunId);
    if (method !== 'POST') return refuse(response, 405, 'invalid_request');
    if (url.searchParams.size > 0 || !RUN_ID.test(runId)) return refuse(response, 400, 'invalid_request');

    const owner = owners.find((item) => item.appId === appId);
    if (!owner?.agents || !(await canAccessAgents(owner, request, accountId))) return refuse(response, 403, 'not_granted');
    if (request.headers['x-mistri-account'] !== accountId) return refuse(response, 409, 'account_changed');

    let body: unknown;
    try {
      body = await readJson(request, 4_096);
    } catch (error) {
      if (error instanceof HttpError) return refuse(response, 400, 'invalid_request');
      throw error;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(response, 400, 'invalid_request');

    // Re-check authority after the body has arrived: a revoked role cannot act on a held request.
    if (!(await canAccessAgents(owner, request, accountId))) return refuse(response, 403, 'not_granted');

    const handler = action === 'cancel' ? owner.agents.cancelRun : owner.agents.retryRun;
    if (!handler) return refuse(response, 404, 'unavailable');

    try {
      const updated = await handler(runId, accountId);
      if (!updated) return refuse(response, 404, 'not_found');
      input.acknowledged();
      send(response, 200, { ok: true, run: updated });
    } catch (error) {
      if (error instanceof ConsoleAgentRunRefusal) {
        return refuse(response, error.code === 'not_found' ? 404 : error.code === 'unavailable' ? 503 : 409, error.code);
      }
      return refuse(response, 503, 'unavailable');
    }
    return true;
  }

  // App read endpoints: GET /api/console/agents/apps/:appId/(overview|spend|runs|inventory|evals)
  const readMatch = /^\/agents\/apps\/([A-Za-z0-9_-]{1,64})\/(overview|spend|runs|inventory|evals)$/.exec(input.path);
  if (!readMatch) return refuse(response, 404, 'not_found');

  const [, appId, section] = readMatch as unknown as [string, string, 'overview' | (typeof SECTIONS)[number]];
  if (!reading) return refuse(response, 405, 'invalid_request');
  if (url.searchParams.size > 0) return refuse(response, 400, 'invalid_request');

  const owner = owners.find((item) => item.appId === appId);
  // Unknown App and unauthorized App return the exact same refusal.
  if (!owner?.agents || !(await canAccessAgents(owner, request, accountId))) return refuse(response, 403, 'not_granted');

  const provider = owner.agents;
  try {
    if (section === 'overview') {
      const [spend, runs, inventory, evals] = await Promise.all([
        readSection(provider.spend, EMPTY_SPEND),
        readSection(provider.runs, []),
        readSection(provider.inventory, EMPTY_INVENTORY),
        readSection(provider.evals, []),
      ]);
      send(response, 200, {
        ok: true,
        appId: owner.appId,
        name: owner.name,
        spend,
        runs,
        inventory,
        evals,
      });
      return true;
    }
    if (section === 'spend') {
      send(response, 200, { ok: true, spend: await readSection(provider.spend, EMPTY_SPEND) });
      return true;
    }
    if (section === 'runs') {
      send(response, 200, { ok: true, runs: await readSection(provider.runs, []) });
      return true;
    }
    if (section === 'inventory') {
      send(response, 200, { ok: true, inventory: await readSection(provider.inventory, EMPTY_INVENTORY) });
      return true;
    }
    send(response, 200, { ok: true, evals: await readSection(provider.evals, []) });
    return true;
  } catch {
    return refuse(response, 503, 'unavailable');
  }
}
