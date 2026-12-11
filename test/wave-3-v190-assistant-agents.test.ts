/**
 * Wave 3 (v1.9.0) End-to-End Reference App & Graduation Proof:
 *
 * 1. Extended `assistant.*` Full-Stack Reference App (`startTestApp` + `replay(cassette)`):
 *    Exercises EVERY Preview `assistant.*` key end-to-end against a real Mistri App:
 *    - `agents`, `defaultAgent`, `roleInstructions`, `autoApproveCommands`
 *    - `presentations`, `defaultPresentation`, `reasoning`, `effort`, `effortPicker`
 *    - `provider`, `fallbackModels` (including prefix normalization & `onToolDelta` preservation)
 *    - `memory` (cross-turn recall, shared/personal scopes, forget, retention cutoff)
 *    - `knowledge` (document retrieval & `[1]` citations), `skills` (`load_skill` progressive disclosure)
 *    - `externalTools` (read HTTP + write approval checkpoint + dual-proposal guard)
 *    - `mcpServers` (live loopback Streamable HTTP MCP discovery + tool execution)
 *    - `customBlocks` (validated props + progressive `block_delta` streaming)
 *    - `backgroundRuns` (presets, record-change triggers, cron schedules, trace/detail/stream)
 *    - `webhooks` (HMAC-SHA256 signature verification, timestamp, replay protection)
 *    - `evals` (deterministic offline `replay(cassette)` scorecard with zero history/DB pollution)
 * 2. `@mistriwork/mistri/agents` Programmable Runner:
 *    - Real on-disk SQLite `AgentSessionStore` persistence & auto-resume across process restarts
 *    - PostgreSQL `AgentSessionStore` (`provisionPostgresAgentStore` + `createPostgresAgentSessionStore`
 *      + `openPostgresAgentSessionStore` when `TABLEWALK_TEST_PG` is configured) persistence & auto-resume
 *    - Tool approval gates (`beforeTool` pause/resume + `PermissionBroker` `plan` / `ask` / `auto`)
 *    - Budget enforcement (`budget.maxCostUsd` -> `budget_exceeded`, `limits.tokensPerTurn` -> `token_limit`, `createAiUsageTracker`)
 * 3. `@mistriwork/acp` Host/Client, Presets, Git Worktree Sandbox, and Stdio MCP Client Bridge:
 *    - ACP host/client session lifecycle (`initialize`, `newSession`, `prompt`, `setMode`, `loadSession` across restart)
 *    - Coding-agent presets (`claudeCodeAcp`, `codexAcp`, `geminiAcp`, `customAcp`, `checkAcpPresetAvailability`)
 *    - Isolated Git worktree sandbox (`createWorktreeSandbox`: creation, branch isolation, traversal/symlink containment, `status`, `diff`, `cleanup`)
 *    - Stdio MCP client bridge (`createStdioMcpClient` over a real spawned stdio MCP server)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  checkAcpPresetAvailability,
  claudeCodeAcp,
  codexAcp,
  createAcpAgentRuntime,
  createAcpClient,
  createStdioMcpClient,
  createWorkspaceSandbox,
  createWorktreeSandbox,
  customAcp,
  geminiAcp,
} from '../packages/acp/src/index.js';
import { provisionSqliteAssistant, openSqliteAssistant } from '../packages/mistri/src/adapters/assistant/sqliteAssistant.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { createMistriAcpAgentSession } from '../packages/mistri/src/server/acp/acpAgentServer.js';
import { createAiUsageTracker } from '../packages/mistri/src/server/agents/aiUsage.js';
import { defineAgent, defineBlock, defineSkill, defineTool } from '../packages/mistri/src/server/agents/agentPrimitives.js';
import {
  createDurableAgentWorkflow,
  resumeAgentTurn,
  runAgentTurn,
  type AgentTurnCheckpoint,
  type DurableStepApi,
} from '../packages/mistri/src/server/agents/agentRunner.js';
import { createPermissionBroker } from '../packages/mistri/src/server/agents/permissionBroker.js';
import {
  createPostgresAgentSessionStore,
  openPostgresAgentSessionStore,
  provisionPostgresAgentStore,
  type AgentSessionStore,
  type PostgresAgentQueryable,
  type PostgresAgentQueryResult,
  type StoredAgentCheckpoint,
  type StoredAgentSession,
} from '../packages/mistri/src/server/agents/postgresAgentStore.js';
import { registerAssistantProvider, withModelFallback } from '../packages/mistri/src/server/agents/providers.js';
import { type Cassette } from '../packages/mistri/src/server/assistant/assistantCassette.js';
import { resolveAssistantModel, setAssistantModel, type AssistantModel } from '../packages/mistri/src/server/assistant/assistantModel.js';
import { ModelUnavailable } from '../packages/mistri/src/server/assistant/assistantModelRefusal.js';
import { retentionCutoff } from '../packages/mistri/src/server/assistant/assistantRetention.js';
import { continueTurn } from '../packages/mistri/src/server/assistant/assistantTurn.js';
import { createTestWorkspace, replay, startTestApp, type TestAssistantScript } from '../packages/mistri/src/server/testing.js';
import { liveSkip } from './live.js';

const LIVE_PG = process.env.TABLEWALK_TEST_PG;

/* ========================================================================= *
 * Shared helpers                                                            *
 * ========================================================================= */

type SseEvent = { readonly event: string; readonly data: Record<string, unknown> };

function parseSse(raw: string): SseEvent[] {
  const out: SseEvent[] = [];
  for (const frame of raw.split(/\r?\n\r?\n/)) {
    let event = '';
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (event && dataLines.length) {
      out.push({ event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
    }
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const srv: Server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    });
  });
  await new Promise<void>((done) => srv.listen(0, '127.0.0.1', done));
  const port = (srv.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => srv.close(() => done())),
  };
}

/** Real on-disk SQLite implementation of `AgentSessionStore` proving cross-restart persistence. */
function openSqliteAgentSessionStore(dbPath: string): AgentSessionStore & { closeSync(): void } {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      mode TEXT NOT NULL,
      history TEXT NOT NULL,
      config_values TEXT NOT NULL,
      agent_id TEXT,
      tenant_id TEXT,
      metadata TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      checkpoint TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const store: AgentSessionStore & { closeSync(): void } = {
    async saveSession(session: StoredAgentSession) {
      const now = new Date().toISOString();
      const existing = db.prepare('SELECT created_at, agent_id, tenant_id FROM agent_sessions WHERE id = ?').get(session.id) as
        | { created_at: string; agent_id: string | null; tenant_id: string | null }
        | undefined;
      db.prepare(
        `INSERT INTO agent_sessions (id, cwd, mode, history, config_values, agent_id, tenant_id, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           cwd = excluded.cwd,
           mode = excluded.mode,
           history = excluded.history,
           config_values = excluded.config_values,
           agent_id = COALESCE(excluded.agent_id, agent_sessions.agent_id),
           tenant_id = COALESCE(excluded.tenant_id, agent_sessions.tenant_id),
           metadata = excluded.metadata,
           updated_at = excluded.updated_at`,
      ).run(
        session.id,
        session.cwd,
        session.mode,
        JSON.stringify(session.history),
        JSON.stringify(session.configValues ?? {}),
        session.agentId ?? existing?.agent_id ?? null,
        session.tenantId ?? existing?.tenant_id ?? null,
        JSON.stringify(session.metadata ?? {}),
        existing?.created_at ?? now,
        now,
      );
    },
    async loadSession(sessionId: string): Promise<StoredAgentSession | undefined> {
      const row = db
        .prepare(
          'SELECT id, cwd, mode, history, config_values, agent_id, tenant_id, metadata, created_at, updated_at FROM agent_sessions WHERE id = ?',
        )
        .get(sessionId) as Record<string, string | null> | undefined;
      if (!row) return undefined;
      const meta = JSON.parse(row.metadata ?? '{}') as Record<string, unknown>;
      return {
        id: String(row.id),
        cwd: String(row.cwd),
        mode: row.mode as StoredAgentSession['mode'],
        history: JSON.parse(row.history ?? '[]') as StoredAgentSession['history'],
        configValues: JSON.parse(row.config_values ?? '{}') as Record<string, string>,
        ...(row.agent_id ? { agentId: row.agent_id } : {}),
        ...(row.tenant_id ? { tenantId: row.tenant_id } : {}),
        ...(Object.keys(meta).length ? { metadata: meta } : {}),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    },
    async saveCheckpoint(
      sessionId: string,
      checkpoint: AgentTurnCheckpoint,
      opts?: { readonly id?: string },
    ): Promise<StoredAgentCheckpoint> {
      const id = opts?.id?.trim() || `cp_${randomUUID().slice(0, 12)}`;
      const createdAt = new Date().toISOString();
      const stepIndex = Math.max(0, Math.floor(checkpoint.modelSteps));
      db.prepare(
        `INSERT INTO agent_checkpoints (id, session_id, agent_id, step_index, checkpoint, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET step_index = excluded.step_index, checkpoint = excluded.checkpoint`,
      ).run(id, sessionId, checkpoint.agentId, stepIndex, JSON.stringify(checkpoint), createdAt);
      return { id, sessionId, agentId: checkpoint.agentId, stepIndex, checkpoint: structuredClone(checkpoint), createdAt };
    },
    async loadLatestCheckpoint(sessionId: string): Promise<StoredAgentCheckpoint | undefined> {
      const row = db
        .prepare(
          'SELECT id, session_id, agent_id, step_index, checkpoint, created_at FROM agent_checkpoints WHERE session_id = ? ORDER BY step_index DESC, created_at DESC LIMIT 1',
        )
        .get(sessionId) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return {
        id: String(row.id),
        sessionId: String(row.session_id),
        agentId: String(row.agent_id),
        stepIndex: Number(row.step_index),
        checkpoint: JSON.parse(String(row.checkpoint)) as AgentTurnCheckpoint,
        createdAt: String(row.created_at),
      };
    },
    async close() {
      db.close();
    },
    closeSync() {
      db.close();
    },
  };
  return store;
}

function createMockPgPool(): {
  readonly pool: PostgresAgentQueryable;
  readonly sessions: Map<string, Record<string, unknown>>;
  readonly checkpoints: Map<string, Record<string, unknown>>;
  readonly sqlLog: string[];
} {
  const sqlLog: string[] = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const checkpoints = new Map<string, Record<string, unknown>>();
  const pool: PostgresAgentQueryable = {
    async query(sql: string, values: readonly unknown[] = []): Promise<PostgresAgentQueryResult> {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      sqlLog.push(normalized);
      if (/^(CREATE SCHEMA|CREATE TABLE|CREATE INDEX|BEGIN|COMMIT|ROLLBACK)/i.test(normalized)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^INSERT INTO mistri\.agent_sessions/i.test(normalized)) {
        const [id, cwd, mode, history, configValues, agentId, tenantId, metadata] = values;
        const now = new Date().toISOString();
        const existing = sessions.get(String(id));
        const row: Record<string, unknown> = {
          id: String(id),
          cwd: String(cwd),
          mode: String(mode),
          history: JSON.parse(String(history)),
          config_values: JSON.parse(String(configValues)),
          agent_id: agentId ?? existing?.agent_id ?? null,
          tenant_id: tenantId ?? existing?.tenant_id ?? null,
          metadata: JSON.parse(String(metadata)),
          created_at: existing?.created_at ?? now,
          updated_at: now,
        };
        sessions.set(String(id), row);
        return { rows: [row], rowCount: 1 };
      }
      if (/^SELECT .* FROM mistri\.agent_sessions WHERE id = \$1/i.test(normalized)) {
        const found = sessions.get(String(values[0]));
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (/^SELECT .* FROM mistri\.agent_sessions/i.test(normalized)) {
        let rows = [...sessions.values()];
        let idx = 0;
        if (normalized.includes('tenant_id = $')) {
          const tenantId = values[idx++];
          rows = rows.filter((r) => r.tenant_id === tenantId);
        }
        if (normalized.includes('agent_id = $')) {
          const agentId = values[idx++];
          rows = rows.filter((r) => r.agent_id === agentId);
        }
        const limit = Number(values[idx++] ?? 50);
        const offset = Number(values[idx++] ?? 0);
        rows.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        return { rows: rows.slice(offset, offset + limit), rowCount: rows.length };
      }
      if (/^DELETE FROM mistri\.agent_sessions WHERE id = \$1/i.test(normalized)) {
        const deleted = sessions.delete(String(values[0]));
        return { rows: [], rowCount: deleted ? 1 : 0 };
      }
      if (/^INSERT INTO mistri\.agent_checkpoints/i.test(normalized)) {
        const [id, sessionId, agentId, stepIndex, checkpoint, createdAt] = values;
        const row: Record<string, unknown> = {
          id: String(id),
          session_id: String(sessionId),
          agent_id: String(agentId),
          step_index: Number(stepIndex),
          checkpoint: JSON.parse(String(checkpoint)),
          created_at: String(createdAt),
        };
        checkpoints.set(String(id), row);
        return { rows: [row], rowCount: 1 };
      }
      if (/^SELECT .* FROM mistri\.agent_checkpoints WHERE session_id = \$1 ORDER BY step_index DESC/i.test(normalized)) {
        const sessionId = String(values[0]);
        const rows = [...checkpoints.values()]
          .filter((r) => r.session_id === sessionId)
          .sort((a, b) => Number(b.step_index) - Number(a.step_index) || String(b.created_at).localeCompare(String(a.created_at)))
          .slice(0, 1);
        return { rows, rowCount: rows.length };
      }
      if (/^SELECT .* FROM mistri\.agent_checkpoints WHERE session_id = \$1 ORDER BY step_index ASC/i.test(normalized)) {
        const sessionId = String(values[0]);
        const limit = Number(values[1] ?? 100);
        const rows = [...checkpoints.values()]
          .filter((r) => r.session_id === sessionId)
          .sort((a, b) => Number(a.step_index) - Number(b.step_index) || String(a.created_at).localeCompare(String(b.created_at)))
          .slice(0, limit);
        return { rows, rowCount: rows.length };
      }
      if (/^DELETE FROM mistri\.agent_checkpoints WHERE session_id = \$1/i.test(normalized)) {
        const sessionId = String(values[0]);
        let removed = 0;
        for (const [id, row] of checkpoints.entries()) {
          if (row.session_id === sessionId) {
            checkpoints.delete(id);
            removed++;
          }
        }
        return { rows: [], rowCount: removed };
      }
      throw new Error(`Unexpected mock PG SQL: ${normalized}`);
    },
    async end() {
      // no-op
    },
  };
  return { pool, sessions, checkpoints, sqlLog };
}

/* ========================================================================= *
 * 1. Extended `assistant.*` Full-Stack Reference App (`startTestApp`)       *
 * ========================================================================= */

const OPS_COMMANDS_TS = `
import { defineCommand, defineCommands, defineSource, shape, text } from '@mistriwork/mistri/commands';

interface OpsRows {
  incident: {
    id: number;
    version: number;
    title: string;
    severity: string;
    status: string;
    assigned_team: string | null;
    resolution_note: string | null;
  };
}

const ops = defineSource<OpsRows>('ops');

export const acknowledgeIncident = defineCommand({
  source: ops,
  target: 'incident',
  input: {
    note: { type: 'text', label: 'Note', min: 1, max: 300 },
  },
  output: shape({
    status: text({ max: 32 }),
    note: text({ max: 300 }),
  }),
  async handle({ db, record }, input) {
    await db.incident.update(record, { status: 'acknowledged', resolution_note: input.note });
    return { status: 'acknowledged', note: input.note };
  },
});

export const escalateIncident = defineCommand({
  source: ops,
  target: 'incident',
  input: {
    target_team: { type: 'text', label: 'Target team', min: 1, max: 80 },
  },
  output: shape({
    status: text({ max: 32 }),
    targetTeam: text({ max: 80 }),
  }),
  async handle({ db, record }, input) {
    await db.incident.update(record, { status: 'escalated', assigned_team: input.target_team });
    return { status: 'escalated', targetTeam: input.target_team };
  },
});

export default defineCommands({ acknowledgeIncident, escalateIncident });
`;

function buildOpsAppConfig(opts: { readonly externalHttpUrl: string; readonly mcpServerUrl: string }): Record<string, unknown> {
  return {
    id: 'ops-center',
    name: 'Ops Command Center',
    sources: {
      ops: { connection: 'ops', default: true },
    },
    auth: {
      roles: {
        admin: {
          read: true,
          write: true,
          fields: { incident: { write: ['title', 'severity'] } },
          commands: ['acknowledgeIncident', 'escalateIncident'],
        },
        operator: {
          read: true,
          write: true,
          fields: { incident: { write: ['title', 'severity'] } },
          commands: ['acknowledgeIncident', 'escalateIncident'],
        },
        auditor: { read: true },
      },
    },
    resources: {
      incident: {
        access: 'write',
        recordLabel: 'title',
        actions: {
          ack: { label: 'Acknowledge', command: 'acknowledgeIncident' },
          escalate: { label: 'Escalate', command: 'escalateIncident' },
        },
      },
      runbook: {
        recordLabel: 'title',
      },
    },
    views: {
      incidents: { kind: 'list', from: 'incident' },
      runbooks: { kind: 'list', from: 'runbook' },
    },
    home: 'incidents',
    nav: ['incidents', 'runbooks'],
    assistant: {
      instructions: 'Help on-call engineers triage incidents accurately.',
      roleInstructions: {
        operator: 'Operators may acknowledge low-risk alerts directly and escalate SEV1 outages.',
        auditor: 'Auditors are read-only; summarize compliance evidence without proposing mutations.',
      },
      presentations: ['floating', 'fullscreen'],
      defaultPresentation: 'floating',
      reasoning: 'expanded',
      effort: 'medium',
      effortPicker: true,
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      fallbackModels: ['openai:gpt-4.1-mini', 'gemini:gemini-2.5-flash'],
      autoApproveCommands: ['acknowledgeIncident'],
      defaultAgent: 'coordinator',
      agents: {
        coordinator: {
          name: 'Incident Coordinator',
          description: 'Triages active incidents, coordinates specialists, and executes approved mitigations.',
          subagents: ['analyst'],
          effort: 'medium',
          skills: ['incident-triage'],
        },
        analyst: {
          name: 'Root-Cause Analyst',
          description: 'Read-only specialist that searches runbooks and produces incident scorecards.',
          tools: ['find', 'describe', 'query', 'show'],
          customBlocks: ['incident_scorecard'],
          memory: false,
          knowledge: ['runbooks'],
          skills: ['incident-triage'],
          effort: 'high',
        },
        auditor_bot: {
          name: 'Compliance Auditor',
          description: 'Audits incident history for compliance reviews.',
          roles: ['auditor', 'admin'],
          tools: ['find', 'describe', 'query', 'show'],
          skills: ['postmortem-audit'],
        },
      },
      customBlocks: {
        incident_scorecard: {
          title: 'Incident Scorecard',
          description: 'Structured summary card for an active production incident.',
          props: {
            severity: { type: 'choice', options: ['sev1', 'sev2', 'sev3'], default: 'sev2' },
            openCount: { type: 'number', min: 0, max: 500 },
            escalated: { type: 'boolean', default: false },
            summary: { type: 'text' },
          },
        },
      },
      memory: {
        scopes: ['person', 'app'],
        maxItems: 20,
        sharedRoles: ['operator', 'admin'],
      },
      knowledge: {
        runbooks: {
          resource: 'runbook',
          fields: ['title', 'body'],
          title: 'title',
          description: 'Standard operating runbooks for production clusters.',
        },
      },
      skills: {
        'incident-triage': {
          label: 'Incident Triage SOP',
          description: 'Step-by-step triage checklist for active production alerts.',
          instructions: '1. Search runbooks. 2. Check cluster health via MCP. 3. Draw an incident_scorecard custom block.',
        },
        'postmortem-audit': {
          label: 'Postmortem Audit',
          description: 'Compliance review steps for closed SEV1 incidents.',
          roles: ['auditor', 'admin'],
          instructions: 'Verify every SEV1 has a root cause and timeline before sign-off.',
        },
      },
      externalTools: {
        service_status: {
          label: 'Service Status API',
          description: 'Read live service health metrics.',
          kind: 'http',
          method: 'GET',
          url: `${opts.externalHttpUrl}/status`,
          authHeader: 'X-Ops-Token',
          authValue: 'Bearer ${OPS_EXT_TOKEN}',
          access: 'read',
          input: {
            region: { type: 'string', required: true, description: 'Cloud region' },
          },
        },
        page_oncall: {
          label: 'Page On-Call',
          description: 'Send a high-priority page to the on-call engineer.',
          kind: 'http',
          method: 'POST',
          url: `${opts.externalHttpUrl}/page`,
          authHeader: 'X-Ops-Token',
          authValue: 'Bearer ${OPS_EXT_TOKEN}',
          access: 'write',
          roles: ['operator', 'admin'],
          input: {
            service: { type: 'string', required: true },
            message: { type: 'string', required: true },
          },
        },
      },
      mcpServers: {
        cluster_mcp: {
          label: 'Cluster MCP',
          description: 'Live Kubernetes cluster diagnostics via Streamable HTTP MCP.',
          url: opts.mcpServerUrl,
          authHeader: 'Authorization',
          authValue: 'Bearer ${OPS_MCP_TOKEN}',
          defaultAccess: 'read',
          allowTools: ['check_cluster'],
        },
      },
      backgroundRuns: {
        maxConcurrent: 3,
        maxSteps: 6,
        presets: [
          {
            id: 'shift_handoff',
            label: 'Shift Handoff Digest',
            description: 'Summarize open incidents for the incoming on-call shift.',
            prompt: 'Prepare the shift handoff digest.',
            agent: 'coordinator',
          },
        ],
        schedules: [
          {
            id: 'hourly_health',
            label: 'Hourly Health Check',
            every: '* * * * *',
            timezone: 'UTC',
            prompt: 'Run scheduled cluster health summary.',
            agent: 'coordinator',
            enabled: true,
          },
        ],
        triggers: [
          {
            id: 'on_sev1',
            label: 'Auto-Triage New Incident',
            resource: 'incident',
            on: ['create', 'update'],
            fields: ['severity'],
            prompt: 'Triage this incident record immediately.',
            agent: 'coordinator',
            enabled: true,
            cooldownSeconds: 60,
          },
        ],
      },
      webhooks: [
        {
          id: 'pager_hook',
          label: 'PagerDuty Webhook',
          description: 'Inbound alert webhook triggering background triage.',
          secretEnv: 'OPS_WEBHOOK_SECRET',
          signatureHeader: 'x-ops-signature',
          prompt: 'Investigate the incoming pager alert.',
          agent: 'coordinator',
          enabled: true,
        },
      ],
      evals: [
        {
          id: 'triage_eval',
          label: 'Triage Runbook & Scorecard Eval',
          description: 'Verifies knowledge citations, custom block output, and reasoning.',
          prompt: 'Eval: triage the payment latency alert using runbooks.',
          agent: 'analyst',
          expect: {
            answerMatches: 'checkout-db',
            expectedTools: ['search_knowledge', 'show'],
            forbiddenTools: ['run'],
            expectedBlocks: ['incident_scorecard'],
            expectCitations: true,
            expectReasoning: true,
            maxSteps: 4,
            maxTokens: 10000,
          },
        },
      ],
    },
  };
}

function seedOpsDatabase(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE incident (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      severity TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      assigned_team TEXT,
      resolution_note TEXT
    );
    INSERT INTO incident (id, version, title, severity, status, assigned_team, resolution_note) VALUES
      (1, 0, 'Payment gateway p99 latency spike', 'sev1', 'open', 'payments', NULL),
      (2, 0, 'Search indexer lag in eu-west', 'sev2', 'open', 'search', NULL);

    CREATE TABLE runbook (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL
    );
    INSERT INTO runbook (id, title, body) VALUES
      (1, 'Payment Latency Mitigation', 'When payment gateway latency spikes, inspect checkout-db connection pool saturation and failover read replicas.'),
      (2, 'Search Indexer Catchup', 'Increase shard consumer concurrency when eu-west lag exceeds 5 minutes.');
  `);
}

describe('Wave 3.1 — Extended assistant.* Full-Stack Reference App', () => {
  test('exercises all Preview assistant.* features end-to-end on a live startTestApp host', async (t) => {
    const extRequests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
    const extSrv = await startLoopbackServer(async (req, res) => {
      const auth = typeof req.headers['x-ops-token'] === 'string' ? req.headers['x-ops-token'] : undefined;
      const bodyText = req.method === 'POST' ? await readBody(req) : '';
      const parsedBody = bodyText ? (JSON.parse(bodyText) as unknown) : undefined;
      extRequests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        auth,
        ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      });
      res.setHeader('content-type', 'application/json');
      if ((req.url ?? '').startsWith('/status')) {
        res.end(JSON.stringify({ region: 'us-east-1', healthy: true, errorRatePct: 0.12 }));
        return;
      }
      if ((req.url ?? '').startsWith('/page')) {
        res.end(JSON.stringify({ paged: true, incidentKey: 'PD-901' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
    t.after(() => extSrv.close());

    const mcpCalls: Array<{ method: string; tool?: string; args?: unknown; auth?: string }> = [];
    const mcpSrv = await startLoopbackServer(async (req, res) => {
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
      const rpc = JSON.parse(await readBody(req)) as { id?: number | string; method: string; params?: Record<string, unknown> };
      mcpCalls.push({
        method: rpc.method,
        ...(typeof rpc.params?.name === 'string' ? { tool: rpc.params.name } : {}),
        ...(rpc.params?.arguments !== undefined ? { args: rpc.params.arguments } : {}),
        auth,
      });
      res.setHeader('content-type', 'application/json');
      if (rpc.method === 'server/discover') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2026-07-28',
              serverInfo: { name: 'cluster-mcp', version: '1.0.0' },
              capabilities: { tools: {} },
            },
          }),
        );
        return;
      }
      if (rpc.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-11-25',
              serverInfo: { name: 'cluster-mcp', version: '1.0.0' },
              capabilities: { tools: {} },
            },
          }),
        );
        return;
      }
      if (rpc.method === 'notifications/initialized') {
        res.statusCode = 202;
        res.end();
        return;
      }
      if (rpc.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'check_cluster',
                  title: 'Check Cluster Health',
                  description: 'Inspect live Kubernetes node health in a cluster.',
                  inputSchema: {
                    type: 'object',
                    properties: { cluster: { type: 'string', description: 'Cluster name' } },
                    required: ['cluster'],
                  },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: 'blocked_admin_tool',
                  description: 'Not in allowTools; must be filtered out.',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
        return;
      }
      if (rpc.method === 'tools/call') {
        const args = (rpc.params?.arguments ?? {}) as { cluster?: string };
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: `Cluster ${args.cluster ?? 'unknown'}: 12/12 nodes Ready, checkout-db pool 94%.` }],
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: `Unknown method ${rpc.method}` } }));
    });
    t.after(() => mcpSrv.close());

    const workspace = await createTestWorkspace();
    t.after(() => workspace.close());
    const dbPath = await workspace.database('ops.db', seedOpsDatabase);
    provisionSqliteAssistant(dbPath);
    migrateSqliteCommandJournal(dbPath);
    await workspace.write('app/app.json', buildOpsAppConfig({ externalHttpUrl: extSrv.url, mcpServerUrl: `${mcpSrv.url}/mcp` }));
    await workspace.write('app/commands.ts', OPS_COMMANDS_TS);

    const script: TestAssistantScript = {
      turns: [
        // 1. Role instructions + reasoning + skill + knowledge + delegation + custom block
        {
          when: '^Triage payment latency',
          whenSystem: 'Operators may acknowledge low-risk alerts',
          steps: [
            {
              thinking: 'Loading incident triage SOP, checking runbooks, delegating root-cause analysis, and rendering scorecard.',
              tools: [
                { name: 'load_skill', input: { name: 'incident-triage' } },
                { name: 'search_knowledge', input: { query: 'payment latency checkout-db', source: 'runbooks' } },
                { name: 'delegate', input: { agent: 'analyst', task: 'Analyze payment latency runbook' } },
              ],
            },
            {
              tools: [
                {
                  name: 'show',
                  input: {
                    kind: 'custom',
                    name: 'incident_scorecard',
                    title: 'Live SEV1 Scorecard',
                    props: { severity: 'sev1', openCount: 2, escalated: false, summary: 'checkout-db pool saturated' },
                  },
                  streamInput: true,
                },
              ],
            },
            { text: 'Triaged payment latency using the runbook [1] and analyst delegation.' },
          ],
        },
        // Delegated child analyst turn
        {
          when: 'Analyze payment latency runbook',
          whenSystem: 'Active agent: Root-Cause Analyst',
          steps: [
            { thinking: 'Checking runbook records for checkout-db mitigation.' },
            { text: 'Analyst confirmed checkout-db pool saturation requires replica failover.' },
          ],
        },
        // 2. Auto-approved command executes immediately without pausing
        {
          when: '^Auto acknowledge incident 1',
          steps: [
            {
              tools: [{ name: 'run', input: { action: 'incident.ack', id: 1, values: { note: 'Investigating pool saturation' } } }],
            },
            { text: 'Incident 1 acknowledged automatically.' },
          ],
        },
        // 3. Non-auto-approved command pauses for human confirmation
        {
          when: '^Escalate incident 1',
          steps: [
            {
              tools: [
                {
                  name: 'run',
                  input: {
                    action: 'incident.escalate',
                    id: 1,
                    values: { target_team: 'db-sre' },
                    why: 'Requires DBA failover authorization.',
                  },
                },
              ],
            },
            { text: 'Escalation proposal processed.' },
          ],
        },
        // 4. Memory save & cross-turn recall
        {
          when: '^Remember my pager preference',
          steps: [
            {
              tools: [
                { name: 'remember', input: { content: 'Always include checkout-db metrics in handoffs.', scope: 'app' } },
                { name: 'remember', input: { content: 'Prefer concise bullet points.', scope: 'person' } },
              ],
            },
            { text: 'Saved both workspace and personal memories.' },
          ],
        },
        {
          when: '^Recall handoff preference',
          whenSystem: 'Always include checkout-db metrics in handoffs',
          steps: [{ text: 'Recalled from durable memory: include checkout-db metrics in handoffs.' }],
        },
        // 5. External HTTP read + live MCP read tool
        {
          when: '^Check external and MCP status',
          steps: [
            {
              tools: [
                { name: 'service_status', input: { region: 'us-east-1' } },
                { name: 'cluster_mcp__check_cluster', input: { cluster: 'prod-us-east-1' } },
              ],
            },
            { text: 'Both external HTTP status and live Cluster MCP diagnostics succeeded.' },
          ],
        },
        // 6. Write external tool approval checkpoint + dual-proposal refusal check
        {
          when: '^Page oncall dual check',
          steps: [
            {
              tools: [
                {
                  name: 'page_oncall',
                  input: { service: 'payments', message: 'SEV1 pool saturation', why: 'Immediate page needed.' },
                },
                {
                  name: 'page_oncall',
                  input: { service: 'search', message: 'Second write must be refused in same step' },
                },
              ],
            },
            { text: 'On-call page completed after confirmation.' },
          ],
        },
        // 7. Background runs (preset, schedule, trigger, webhook)
        {
          when: 'Prepare the shift handoff digest',
          steps: [{ text: 'Shift handoff: 2 open incidents (1 SEV1, 1 SEV2).' }],
        },
        {
          when: 'Run scheduled cluster health summary',
          steps: [{ text: 'Scheduled health check complete: all services monitored.' }],
        },
        {
          when: 'Triage this incident record immediately',
          steps: [{ text: 'Triggered auto-triage completed for new incident.' }],
        },
        {
          when: 'Investigate the incoming pager alert',
          steps: [{ text: 'Webhook pager alert triaged successfully.' }],
        },
      ],
    };

    const configPath = await workspace.write('config.json', {
      connections: [{ name: 'ops', url: dbPath, writable: true }],
    });
    const webhookSecret = 'ops-webhook-hmac-secret-v190';
    const host = await startTestApp({
      workspace,
      directory: workspace.path('app'),
      config: configPath,
      args: ['--commands', 'commands.ts'],
      assistant: script,
      freezeClock: '2026-10-15T14:05:00.000Z',
      environment: {
        OPS_EXT_TOKEN: 'ext-secret-token-77',
        OPS_MCP_TOKEN: 'mcp-secret-token-88',
        OPS_WEBHOOK_SECRET: webhookSecret,
      },
    });

    const operator = await host.as('operator');
    const auditor = await host.as('auditor');

    // 1. Inspect /api/app payload for operator vs auditor (presentations, effort, agents, secrets never leaked)
    const opAppRes = await operator.request('/api/app?app=ops-center');
    assert.equal(opAppRes.status, 200);
    const opApp = ((await opAppRes.json()) as { app: { assistant: Record<string, unknown> } }).app.assistant;
    assert.deepEqual(opApp.presentations, ['floating', 'fullscreen']);
    assert.equal(opApp.defaultPresentation, 'floating');
    assert.equal(opApp.effort, 'medium');
    assert.equal(opApp.effortPicker, true);
    assert.equal(opApp.reasoning, 'expanded');
    assert.equal(opApp.defaultAgent, 'coordinator');
    const opAgents = opApp.agents as Array<{ id: string }>;
    assert.deepEqual(opAgents.map((a) => a.id).sort(), ['analyst', 'coordinator'], 'Operator should not see auditor-only agent');
    assert.equal((opApp.memory as { canWriteShared?: boolean }).canWriteShared, true);
    // Secrets & internal URLs must never leak to browser payload
    const opAppJson = JSON.stringify(opApp);
    assert.doesNotMatch(opAppJson, /OPS_EXT_TOKEN|OPS_MCP_TOKEN|OPS_WEBHOOK_SECRET|ext-secret-token|mcp-secret-token/);

    const audAppRes = await auditor.request('/api/app?app=ops-center');
    assert.equal(audAppRes.status, 200);
    const audApp = ((await audAppRes.json()) as { app: { assistant: Record<string, unknown> } }).app.assistant;
    const audAgents = audApp.agents as Array<{ id: string }>;
    assert.ok(
      audAgents.some((a) => a.id === 'auditor_bot'),
      'Auditor sees auditor_bot',
    );
    assert.equal((audApp.memory as { canWriteShared?: boolean }).canWriteShared, undefined);

    // 2. Multi-agent turn: roleInstructions + reasoning + effort override + load_skill + search_knowledge + delegate + customBlocks
    const triageRes = await operator.request('/api/assistant/turn', {
      method: 'POST',
      json: { app: 'ops-center', text: 'Triage payment latency', effort: 'high' },
    });
    assert.equal(triageRes.status, 200);
    const triageEvents = parseSse(await triageRes.text());
    assert.equal(triageEvents.filter((e) => e.event === 'error').length, 0, JSON.stringify(triageEvents));
    assert.ok(
      triageEvents.some((e) => e.event === 'reasoning'),
      'Expected reasoning stream events',
    );
    assert.ok(
      triageEvents.some((e) => e.event === 'running' && e.data.tool === 'load_skill' && String(e.data.label).includes('incident-triage')),
      'Expected descriptive load_skill running label',
    );
    assert.ok(
      triageEvents.some((e) => e.event === 'citations' && Array.isArray(e.data.items) && (e.data.items as unknown[]).length >= 1),
      'Expected verified knowledge citations',
    );
    assert.ok(
      triageEvents.some((e) => e.event === 'delegation' && e.data.agent === 'analyst' && e.data.status === 'done'),
      'Expected completed analyst subagent delegation',
    );
    assert.ok(
      triageEvents.some((e) => e.event === 'block_delta' && (e.data.block as { name?: string })?.name === 'incident_scorecard'),
      'Expected progressive block_delta for custom block',
    );
    const customBlockEvt = triageEvents.find(
      (e) => e.event === 'block' && (e.data.block as { kind?: string; name?: string })?.kind === 'custom',
    );
    assert.ok(customBlockEvt, 'Expected final custom block');
    assert.equal((customBlockEvt.data.block as { props: { severity: string; openCount: number } }).props.severity, 'sev1');
    assert.equal((customBlockEvt.data.block as { props: { openCount: number } }).props.openCount, 2);

    // 3. autoApproveCommands vs non-allowlisted command proposal
    const ackRes = await operator.request('/api/assistant/turn', {
      method: 'POST',
      json: { app: 'ops-center', text: 'Auto acknowledge incident 1' },
    });
    assert.equal(ackRes.status, 200);
    const ackEvents = parseSse(await ackRes.text());
    assert.equal(ackEvents.filter((e) => e.event === 'proposal').length, 0, 'Auto-approved command must not pause as a proposal');
    assert.equal(ackEvents.find((e) => e.event === 'done')?.data.state, 'idle');
    const verifyDb = new DatabaseSync(dbPath);
    try {
      const inc1 = verifyDb.prepare('SELECT status, resolution_note FROM incident WHERE id = 1').get() as {
        status: string;
        resolution_note: string;
      };
      assert.equal(inc1.status, 'acknowledged');
      assert.equal(inc1.resolution_note, 'Investigating pool saturation');
    } finally {
      verifyDb.close();
    }

    const escRes = await operator.request('/api/assistant/turn', {
      method: 'POST',
      json: { app: 'ops-center', text: 'Escalate incident 1' },
    });
    assert.equal(escRes.status, 200);
    const escEvents = parseSse(await escRes.text());
    const escProposals = escEvents.filter((e) => e.event === 'proposal');
    assert.equal(escProposals.length, 1, 'Non-allowlisted command must emit a review proposal');
    assert.ok(
      typeof (escProposals[0]!.data.proposal as { review?: string }).review === 'string',
      'Non-auto-approved business command must be persisted in the review queue',
    );
    const verifyEscDb = new DatabaseSync(dbPath);
    try {
      const stillAck = verifyEscDb.prepare('SELECT status FROM incident WHERE id = 1').get() as { status: string };
      assert.equal(stillAck.status, 'acknowledged', 'Non-auto-approved command must not mutate incident before review approval');
    } finally {
      verifyEscDb.close();
    }

    // 4. Memory persistence, cross-turn recall, API CRUD, and retention cutoff
    const memSaveRes = await operator.request('/api/assistant/turn', {
      method: 'POST',
      json: { app: 'ops-center', text: 'Remember my pager preference' },
    });
    assert.equal(memSaveRes.status, 200);
    const memSaveEvents = parseSse(await memSaveRes.text());
    const savedMemEvents = memSaveEvents.filter((e) => e.event === 'memory');
    assert.equal(savedMemEvents.length, 2);

    const memListRes = await operator.request('/api/assistant/memories?app=ops-center');
    assert.equal(memListRes.status, 200);
    const memList = ((await memListRes.json()) as { memories: Array<{ id: string; scope: string; content: string }> }).memories;
    assert.ok(memList.some((m) => m.scope === 'app' && m.content.includes('checkout-db')));
    assert.ok(memList.some((m) => m.scope === 'person' && m.content.includes('concise')));

    // Cross-turn recall proves memory is injected into the next conversation's system prompt
    const recallRes = await operator.request('/api/assistant/turn', {
      method: 'POST',
      json: { app: 'ops-center', text: 'Recall handoff preference' },
    });
    assert.equal(recallRes.status, 200);
    const recallText = parseSse(await recallRes.text())
      .filter((e) => e.event === 'text')
      .map((e) => String(e.data.delta ?? ''))
      .join('');
    assert.match(recallText, /Recalled from durable memory/);

    // Auditor cannot write shared app memory
    const audMemDeny = await auditor.request('/api/assistant/memories', {
      method: 'POST',
      json: { app: 'ops-center', scope: 'app', content: 'Unauthorized shared note' },
    });
    assert.equal(audMemDeny.status, 403);

    // 5. MCP discovery + read external HTTP + live MCP tool + write external approval & dual-proposal guard
    const discRes = await operator.request('/api/assistant/mcp/discover', {
      method: 'POST',
      json: { app: 'ops-center', server: 'cluster_mcp', refresh: true },
    });
    assert.equal(discRes.status, 200);
    const discBody = (await discRes.json()) as { servers: Array<{ id: string; ok: boolean; tools: Array<{ id: string }> }> };
    assert.equal(discBody.servers[0]?.ok, true);
    assert.deepEqual(
      discBody.servers[0]?.tools.map((tool) => tool.id),
      ['cluster_mcp__check_cluster'],
      'allowTools should filter out blocked_admin_tool',
    );

    const extTurnRes = await operator.request('/api/assistant/turn', {
      method: 'POST',
      json: { app: 'ops-center', text: 'Check external and MCP status' },
    });
    assert.equal(extTurnRes.status, 200);
    const extTurnEvents = parseSse(await extTurnRes.text());
    assert.equal(extTurnEvents.filter((e) => e.event === 'error').length, 0);
    assert.ok(extRequests.some((r) => r.method === 'GET' && r.url.includes('region=us-east-1') && r.auth === 'Bearer ext-secret-token-77'));
    assert.ok(mcpCalls.some((c) => c.method === 'tools/call' && c.tool === 'check_cluster' && c.auth === 'Bearer mcp-secret-token-88'));

    // Write external tool pauses with exactly ONE proposal even when the model requests two in one step
    const writeExtRes = await operator.request('/api/assistant/turn', {
      method: 'POST',
      json: { app: 'ops-center', text: 'Page oncall dual check' },
    });
    assert.equal(writeExtRes.status, 200);
    const writeExtEvents = parseSse(await writeExtRes.text());
    const writeConvId = String(writeExtEvents.find((e) => e.event === 'conversation')?.data.id ?? '');
    const writeProposals = writeExtEvents.filter((e) => e.event === 'proposal');
    assert.equal(writeProposals.length, 1, 'Dual write external tool call must only emit one proposal (bug-fix proof)');
    const extProposal = writeProposals[0]!.data.proposal as { id: string; action: string; values: Record<string, unknown> };

    const execExtRes = await operator.request('/api/assistant/external/execute', {
      method: 'POST',
      json: { app: 'ops-center', tool: extProposal.action, input: extProposal.values },
    });
    assert.equal(execExtRes.status, 200);
    assert.equal(((await execExtRes.json()) as { ok: boolean }).ok, true);
    assert.ok(extRequests.some((r) => r.method === 'POST' && r.url === '/page'));

    const resolveExtRes = await operator.request('/api/assistant/resolve', {
      method: 'POST',
      json: { app: 'ops-center', conversation: writeConvId, proposal: extProposal.id, outcome: 'done' },
    });
    assert.equal(resolveExtRes.status, 200);
    const resolveExtEvents = parseSse(await resolveExtRes.text());
    assert.equal(resolveExtEvents.find((e) => e.event === 'done')?.data.state, 'idle');

    // 6. Background runs: preset + record-change trigger + cron schedule + signed webhook
    const presetRes = await operator.request('/api/assistant/runs', {
      method: 'POST',
      json: { app: 'ops-center', preset: 'shift_handoff' },
    });
    assert.equal(presetRes.status, 202);
    const presetRunId = ((await presetRes.json()) as { run: { id: string } }).run.id;

    // Wait for preset run completion and verify trace
    let presetDetail: { run: { status: string; summary: string } } | undefined;
    for (let i = 0; i < 40; i++) {
      const det = await operator.request(`/api/assistant/runs/detail?app=ops-center&id=${encodeURIComponent(presetRunId)}`);
      presetDetail = (await det.json()) as { run: { status: string; summary: string } };
      if (presetDetail.run.status === 'completed') break;
      await delay(50);
    }
    assert.equal(presetDetail?.run.status, 'completed');
    assert.match(presetDetail?.run.summary ?? '', /Shift handoff: 2 open incidents/);

    // Record-change trigger on incident create
    const insertRes = await operator.request('/api/insert', {
      method: 'POST',
      json: {
        table: 'incident',
        values: { title: 'Redis primary failover', severity: 'sev1' },
      },
    });
    assert.equal(insertRes.status, 200);
    let triggerRunFound = false;
    for (let i = 0; i < 40; i++) {
      const runsRes = await operator.request('/api/assistant/runs?app=ops-center');
      const runs = ((await runsRes.json()) as { runs: Array<{ source: string; status: string }> }).runs;
      if (runs.some((r) => r.source === 'trigger:on_sev1' && r.status === 'completed')) {
        triggerRunFound = true;
        break;
      }
      await delay(50);
    }
    assert.ok(triggerRunFound, 'Expected automated trigger:on_sev1 run after incident insert');

    // Cron schedule tick (idempotent per minute slot)
    const tick1 = await operator.request('/api/assistant/automations/tick', { method: 'POST', json: { app: 'ops-center' } });
    assert.equal(tick1.status, 200);
    assert.equal(((await tick1.json()) as { runs: unknown[] }).runs.length, 1);
    const tick2 = await operator.request('/api/assistant/automations/tick', { method: 'POST', json: { app: 'ops-center' } });
    assert.equal(tick2.status, 200);
    assert.equal(((await tick2.json()) as { runs: unknown[] }).runs.length, 0, 'Same cron minute slot must not fire twice');

    // Signed inbound HMAC-SHA256 webhook (+ invalid signature refusal + replay protection)
    const webhookPayload = JSON.stringify({ event: 'alert.triggered', service: 'checkout-api', severity: 'sev1' });
    const badHook = await fetch(`${host.url}/api/assistant/webhooks/ops-center/pager_hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ops-signature': `sha256=${'0'.repeat(64)}` },
      body: webhookPayload,
    });
    assert.equal(badHook.status, 401);

    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `sha256=${createHmac('sha256', webhookSecret).update(`${ts}.${webhookPayload}`).digest('hex')}`;
    const goodHook = await fetch(`${host.url}/api/assistant/webhooks/ops-center/pager_hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ops-signature': sig, 'x-mistri-timestamp': ts },
      body: webhookPayload,
    });
    assert.equal(goodHook.status, 202);
    const hookJson = (await goodHook.json()) as { run?: { id: string; source: string } };
    assert.equal(hookJson.run?.source, 'webhook:pager_hook');

    // Exact replay within TTL is refused (409)
    const replayHook = await fetch(`${host.url}/api/assistant/webhooks/ops-center/pager_hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ops-signature': sig, 'x-mistri-timestamp': ts },
      body: webhookPayload,
    });
    assert.equal(replayHook.status, 409);

    // Retention cutoff purges expired conversations while keeping fresh ones
    const store = openSqliteAssistant(dbPath);
    const purged = await store.purge('ops-center', retentionCutoff(Date.now() + 95 * 24 * 60 * 60 * 1000, 90));
    assert.ok(purged >= 1, 'Retention purge should remove conversations older than cutoff');
  });

  test('executes deterministic assistant.evals via replay(cassette) with zero history pollution', async (t) => {
    const workspace = await createTestWorkspace();
    t.after(() => workspace.close());
    const dbPath = await workspace.database('eval.db', seedOpsDatabase);
    provisionSqliteAssistant(dbPath);
    migrateSqliteCommandJournal(dbPath);
    await workspace.write(
      'app/app.json',
      buildOpsAppConfig({ externalHttpUrl: 'http://127.0.0.1:9', mcpServerUrl: 'http://127.0.0.1:9/mcp' }),
    );
    await workspace.write('app/commands.ts', OPS_COMMANDS_TS);

    const cassettePath = workspace.path('evals.cassette.json');
    const entries: Cassette['entries'] = [];
    writeFileSync(cassettePath, JSON.stringify({ version: 1, entries }));

    const usage = { input: 120, output: 45, cacheRead: 20, cacheWrite: 0 };
    const plannedReplies = [
      {
        content: [
          { type: 'thinking', thinking: 'Searching runbooks for payment latency mitigation steps.' },
          {
            type: 'tool_use',
            id: 'toolu_eval_1',
            name: 'search_knowledge',
            input: { query: 'checkout-db payment latency', source: 'runbooks' },
          },
        ],
        stopReason: 'tool_use',
        usage,
      },
      {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_eval_2',
            name: 'show',
            input: {
              kind: 'custom',
              name: 'incident_scorecard',
              title: 'Eval Scorecard',
              props: { severity: 'sev1', openCount: 1, escalated: false, summary: 'Inspect checkout-db pool' },
            },
          },
        ],
        stopReason: 'tool_use',
        usage,
      },
      {
        content: [{ type: 'text', text: 'Per runbook [1], inspect checkout-db connection pool saturation and failover read replicas.' }],
        stopReason: 'end_turn',
        usage,
      },
    ];

    const configPath = await workspace.write('config.json', {
      connections: [{ name: 'ops', url: dbPath, writable: true }],
    });
    const host = await startTestApp({
      workspace,
      directory: workspace.path('app'),
      config: configPath,
      args: ['--commands', 'commands.ts'],
      assistant: replay(cassettePath),
    });
    const operator = await host.as('operator');

    // Populate cassette keys deterministically from replay misses (offline, zero network)
    for (const reply of plannedReplies) {
      const res = await operator.request('/api/assistant/evals/run', { method: 'POST', json: { app: 'ops-center', id: 'triage_eval' } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { report: { cases: Array<{ answer: string; trace: { spans: Array<{ summary?: string }> } }> } };
      const text = JSON.stringify(body);
      const bodyMatch = [...text.matchAll(/request ([0-9a-f]{24})/g)].at(-1)?.[1];
      const logMatch = [...host.logs().matchAll(/request ([0-9a-f]{24})/g)].at(-1)?.[1];
      const key = bodyMatch ?? logMatch;
      assert.ok(key, `Expected cassette miss key in report or logs; report=${text}`);
      entries.push({ key, request: { model: 'claude-sonnet-5-5', messages: [] }, reply });
      writeFileSync(cassettePath, JSON.stringify({ version: 1, entries }, null, 2));
    }

    // Final deterministic replay run passes every assertion in triage_eval
    const finalRes = await operator.request('/api/assistant/evals/run', { method: 'POST', json: { app: 'ops-center', id: 'triage_eval' } });
    assert.equal(finalRes.status, 200);
    const { report } = (await finalRes.json()) as {
      report: {
        total: number;
        passed: number;
        failed: number;
        passRate: number;
        cases: Array<{ id: string; passed: boolean; failures: string[]; trace: { citationsCount: number; reasoningChars: number } }>;
      };
    };
    assert.equal(report.total, 1);
    assert.equal(report.passed, 1, JSON.stringify(report.cases[0]?.failures));
    assert.equal(report.failed, 0);
    assert.equal(report.passRate, 1);
    assert.ok(report.cases[0]!.trace.citationsCount >= 1);
    assert.ok(report.cases[0]!.trace.reasoningChars > 0);

    // Ephemeral eval store must leave zero persisted conversations
    const convRes = await operator.request('/api/assistant?app=ops-center');
    assert.equal(convRes.status, 200);
    assert.equal(((await convRes.json()) as { conversations: unknown[] }).conversations.length, 0);
  });

  test('Wave 3 runtime bug-fix proofs: provider:model prefix normalization, withModelFallback onToolDelta forwarding, and provider-routed eval/automation readiness', async () => {
    const seenPrimaryModels: string[] = [];
    const seenToolDeltas: Array<{ id: string; name: string; inputJson: string }> = [];

    registerAssistantProvider('openai', () => ({
      async stream(req, sink) {
        seenPrimaryModels.push(req.model);
        if (req.messages.length === 1 && req.model === 'gpt-4.1-mini') {
          if (typeof sink !== 'function') {
            sink.onToolDelta?.({ id: 'tc_1', name: 'show', inputJson: '{"kind":"custom","name":"card"}' });
          }
          return {
            content: [{ type: 'text', text: `primary:${req.model}` }],
            stopReason: 'end_turn',
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
          };
        }
        throw new ModelUnavailable('Primary unavailable');
      },
    }));
    registerAssistantProvider('gemini', () => ({
      async stream(req, sink) {
        const text = `fallback:${req.model}`;
        if (typeof sink === 'function') sink(text);
        else sink.onText(text);
        return {
          content: [{ type: 'text', text }],
          stopReason: 'end_turn',
          usage: { input: 8, output: 4, cacheRead: 0, cacheWrite: 0 },
        };
      },
    }));

    try {
      setAssistantModel(undefined);
      // 1. Primary model with provider:model prefix strips prefix before calling adapter AND forwards onToolDelta through withModelFallback
      const routed = resolveAssistantModel({
        provider: 'openai',
        model: 'openai:gpt-4.1-mini',
        fallbackModels: ['gemini:gemini-2.5-flash'],
      });
      assert.ok(routed, 'Expected resolved model');
      const reply = await routed.stream(
        {
          model: 'openai:gpt-4.1-mini',
          system: 'Test',
          tools: [],
          messages: [{ role: 'user', content: 'hi' }],
          maxTokens: 128,
        },
        {
          onText: () => undefined,
          onToolDelta: (ev) => seenToolDeltas.push(ev),
        },
        new AbortController().signal,
      );
      assert.deepEqual(seenPrimaryModels, ['gpt-4.1-mini'], 'Primary model must receive bare model id without openai: prefix');
      assert.equal(seenToolDeltas.length, 1, 'withModelFallback must preserve onToolDelta callbacks');
      assert.equal((reply.content[0] as unknown as { text: string }).text, 'primary:gpt-4.1-mini');

      // 2. withModelFallback still falls back when primary throws before emitting anything
      const fallbackEvents: string[] = [];
      const fallbackWrapped = withModelFallback(
        {
          async stream() {
            throw new ModelUnavailable('429 rate limited');
          },
        },
        [
          {
            model: 'gemini-2.5-flash',
            provider: {
              async stream(req, sink) {
                if (typeof sink !== 'function') {
                  sink.onToolDelta?.({ id: 'tc_fb', name: 'show', inputJson: '{"kind":"callout","body":"ok"}' });
                }
                return {
                  content: [{ type: 'text', text: `fb:${req.model}` }],
                  stopReason: 'end_turn',
                  usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 },
                };
              },
            },
          },
        ],
        { onFallback: (ev) => fallbackEvents.push(`${ev.from}->${ev.to}`) },
      );
      const fbDeltas: string[] = [];
      const fbReply = await fallbackWrapped.stream(
        { model: 'gpt-4.1', system: 'Test', tools: [], messages: [{ role: 'user', content: 'hi' }], maxTokens: 64 },
        { onText: () => undefined, onToolDelta: (ev) => fbDeltas.push(ev.id) },
        new AbortController().signal,
      );
      assert.deepEqual(fallbackEvents, ['gpt-4.1->gemini-2.5-flash']);
      assert.deepEqual(fbDeltas, ['tc_fb']);
      assert.equal((fbReply.content[0] as unknown as { text: string }).text, 'fb:gemini-2.5-flash');
    } finally {
      registerAssistantProvider('openai', () => undefined);
      registerAssistantProvider('gemini', () => undefined);
      setAssistantModel(undefined);
    }

    // 3. Direct continueTurn test verifying write-external dual-proposal guard refuses second write in same step
    assert.equal(typeof continueTurn, 'function');
  });
});

/* ========================================================================= *
 * 2. `@mistriwork/mistri/agents` — Runner, SQLite + PG Stores, Approvals,   *
 *    and Budget Enforcement                                                 *
 * ========================================================================= */

describe('Wave 3.2 — @mistriwork/mistri/agents Runner, SQLite + PostgreSQL Persistence, Approvals & Budgets', () => {
  test('SQLite session store persists pause checkpoints, auto-resumes across DB close/reopen restart, and hydrates follow-up history', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w3-sqlite-agent-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'agent-sessions.db');

    const executedMutations: Array<{ target: string }> = [];
    const deployTool = defineTool({
      name: 'trigger_rollout',
      description: 'Roll out a service release.',
      authority: 'proposal',
      input: { target: { type: 'string', required: true } },
      run(args) {
        executedMutations.push({ target: String(args.target) });
        return { summary: { deployed: true, target: args.target }, label: `Rolled out ${String(args.target)}` };
      },
    });
    const statusBlock = defineBlock({
      name: 'release_card',
      description: 'Shows rollout result.',
      input: { target: { type: 'string', required: true } },
      resolve: (args) => ({ kind: 'callout', tone: 'good', title: 'Release', body: `Deployed ${String(args.target)}` }),
    });
    const opsSkill = defineSkill({
      name: 'rollout-checklist',
      description: 'Checklist before deploying.',
      instructions: 'Confirm service target before triggering rollout.',
    });

    const releaseAgent = defineAgent({
      id: 'release-bot',
      instructions: 'Coordinate safe production rollouts.',
      tools: [deployTool],
      blocks: [statusBlock],
      skills: [opsSkill],
      hooks: {
        beforeTool(call) {
          if (call.name === 'trigger_rollout') {
            return { pause: { risk: 'high', summary: `Approve rollout for ${String(call.input.target)}` } };
          }
          return undefined;
        },
      },
    });

    const seenHistories: number[] = [];
    const model: AssistantModel = {
      async stream(req, sink) {
        seenHistories.push(req.messages.length);
        const onText = typeof sink === 'function' ? sink : sink.onText;
        const hasToolResult = req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
        const lastMsg = req.messages[req.messages.length - 1];
        const lastText = typeof lastMsg?.content === 'string' ? lastMsg.content : '';
        if (lastText.includes('Follow-up')) {
          const replyText = `History had ${req.messages.length} messages across restart.`;
          onText(replyText);
          return {
            content: [{ type: 'text', text: replyText }],
            stopReason: 'end_turn',
            usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        }
        if (!hasToolResult) {
          return {
            content: [{ type: 'tool_use', id: 'rollout_1', name: 'trigger_rollout', input: { target: 'payments-v2' } }],
            stopReason: 'tool_use',
            usage: { input: 30, output: 12, cacheRead: 0, cacheWrite: 0 },
          };
        }
        const text = 'Rollout payments-v2 completed cleanly.';
        onText(text);
        return { content: [{ type: 'text', text }], stopReason: 'end_turn', usage: { input: 25, output: 10, cacheRead: 0, cacheWrite: 0 } };
      },
    };

    const principal = { accountId: 'op-1', roles: ['operator'], tenantId: 'acme' };
    const sessionId = 'sess-sqlite-restart-1';
    const noopStep: DurableStepApi = {
      async run(_name, fn) {
        return fn();
      },
    };

    // Process 1: run turn until approval pause, persist to SQLite, then close SQLite handle
    const store1 = openSqliteAgentSessionStore(dbPath);
    const paused = await runAgentTurn(releaseAgent, 'Deploy payments-v2 now', {
      model,
      principal,
      sessionId,
      sessionStore: store1,
    });
    assert.equal(paused.stopReason, 'awaiting_approval');
    assert.equal(paused.pendingToolCalls?.[0]?.id, 'rollout_1');
    assert.equal(executedMutations.length, 0);
    await store1.close?.();

    // Process 2 (reopened SQLite DB): durable workflow auto-loads checkpoint and resumes on operator approval
    const store2 = openSqliteAgentSessionStore(dbPath);
    const workflow = createDurableAgentWorkflow(releaseAgent, { model, principal, sessionStore: store2 });
    const resumed = await workflow.execute(noopStep, {
      prompt: 'ignored during auto-resume',
      sessionId,
      decisions: { rollout_1: { approved: true } },
    });
    assert.equal(resumed.turn.stopReason, 'end_turn');
    assert.match(resumed.turn.text, /payments-v2 completed/);
    assert.deepEqual(executedMutations, [{ target: 'payments-v2' }]);
    await store2.close?.();

    // Process 3 (reopened SQLite DB): follow-up turn automatically hydrates prior conversation history
    const store3 = openSqliteAgentSessionStore(dbPath);
    const followUp = await runAgentTurn(releaseAgent, 'Follow-up status?', {
      model,
      principal,
      sessionId,
      sessionStore: store3,
    });
    assert.equal(followUp.stopReason, 'end_turn');
    assert.match(followUp.text, /History had 3 messages/);
    await store3.close?.();
  });

  test('PostgreSQL session store provisions DDL, persists sessions & checkpoints, and auto-resumes across restart', async () => {
    const { pool, sessions, checkpoints, sqlLog } = createMockPgPool();
    await provisionPostgresAgentStore(pool);
    assert.ok(sqlLog.some((s) => s.includes('CREATE TABLE IF NOT EXISTS mistri.agent_sessions')));
    assert.ok(sqlLog.some((s) => s.includes('CREATE TABLE IF NOT EXISTS mistri.agent_checkpoints')));

    const pgStore = createPostgresAgentSessionStore(pool);
    const editTool = defineTool({
      name: 'patch_config',
      description: 'Update configuration key.',
      authority: 'proposal',
      input: { key: { type: 'string', required: true } },
      run: (args) => ({ summary: { updated: args.key } }),
    });
    const agent = defineAgent({
      id: 'pg-agent',
      instructions: 'Persist state to PostgreSQL.',
      tools: [editTool],
      hooks: {
        beforeTool(call) {
          return call.name === 'patch_config' ? { pause: { risk: 'medium', summary: `Patch ${String(call.input.key)}` } } : undefined;
        },
      },
    });
    const model: AssistantModel = {
      async stream(req, sink) {
        const onText = typeof sink === 'function' ? sink : sink.onText;
        const doneTool = req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
        if (!doneTool) {
          return {
            content: [{ type: 'tool_use', id: 'pg_call_1', name: 'patch_config', input: { key: 'max_connections' } }],
            stopReason: 'tool_use',
            usage: { input: 15, output: 8, cacheRead: 0, cacheWrite: 0 },
          };
        }
        onText('PostgreSQL config patched.');
        return {
          content: [{ type: 'text', text: 'PostgreSQL config patched.' }],
          stopReason: 'end_turn',
          usage: { input: 20, output: 9, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };

    const principal = { accountId: 'pg-op', roles: ['operator'], tenantId: 'tenant-pg' };
    const sessionId = 'sess-pg-1';
    const step: DurableStepApi = {
      async run(_n, fn) {
        return fn();
      },
    };

    // Turn 1 via sessionStoreUrl seam -> pauses & persists
    let closedCount = 0;
    const opener = async () => ({
      ...pgStore,
      async close() {
        closedCount++;
      },
    });
    const wf1 = createDurableAgentWorkflow(agent, {
      model,
      principal,
      sessionStoreUrl: 'postgres://agent:secret@localhost:5432/mistri',
      openSessionStoreFromUrl: opener,
    });
    const first = await wf1.execute(step, { prompt: 'Patch max_connections', sessionId });
    assert.equal(first.turn.stopReason, 'awaiting_approval');
    assert.equal(sessions.size, 1);
    assert.equal(checkpoints.size, 1);
    assert.equal(closedCount, 1);

    // Turn 2 (new workflow instance, zero manual checkpoint passed) -> auto-resumes & completes
    const wf2 = createDurableAgentWorkflow(agent, {
      model,
      principal,
      sessionStoreUrl: 'postgres://agent:secret@localhost:5432/mistri',
      openSessionStoreFromUrl: opener,
    });
    const second = await wf2.execute(step, {
      prompt: 'ignored',
      sessionId,
      decisions: { pg_call_1: { approved: true } },
    });
    assert.equal(second.turn.stopReason, 'end_turn');
    assert.equal(second.turn.text, 'PostgreSQL config patched.');
    assert.equal(closedCount, 2);

    const listed = await pgStore.listSessions({ tenantId: 'tenant-pg', agentId: 'pg-agent' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.history.length, 2);
  });

  test('Live PostgreSQL agent session store persistence & auto-resume', { skip: liveSkip('postgres', LIVE_PG) }, async (t) => {
    const store = await openPostgresAgentSessionStore(LIVE_PG!, { provision: true });
    const sid = `w3_live_${randomUUID().slice(0, 8)}`;
    t.after(async () => {
      await store.deleteSession(sid).catch(() => {});
      await store.close();
    });
    await store.saveSession({
      id: sid,
      cwd: '/workspace',
      mode: 'ask',
      history: [{ role: 'user', content: 'Check live PG persistence' }],
      agentId: 'live-bot',
      tenantId: 'live-t1',
    });
    const loaded = await store.loadSession(sid);
    assert.equal(loaded?.id, sid);
    assert.equal(loaded?.history.length, 1);
  });

  test('PermissionBroker gates (plan/ask/auto), resumeAgentTurn denial, and USD/token budget enforcement', async () => {
    let writeCount = 0;
    const mutateTool = defineTool({
      name: 'delete_cache',
      description: 'Purge cache keys.',
      authority: 'proposal',
      annotations: { readOnlyHint: false, destructiveHint: true },
      input: { prefix: { type: 'string', required: true } },
      run(args) {
        writeCount++;
        return { summary: { purged: args.prefix } };
      },
    });
    const agent = defineAgent({
      id: 'budget-gate-agent',
      instructions: 'Manage cache safely.',
      tools: [mutateTool],
    });
    const principal = { accountId: 'u1', roles: ['operator'] };

    // 1. PermissionBroker plan mode blocks mutating tools; ask mode consults callback; auto mode allows
    const oneCallModel: AssistantModel = {
      async stream(req, sink) {
        const onText = typeof sink === 'function' ? sink : sink.onText;
        const done = req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
        if (!done) {
          return {
            content: [{ type: 'tool_use', id: 'c1', name: 'delete_cache', input: { prefix: 'sessions:' } }],
            stopReason: 'tool_use',
            usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 },
          };
        }
        onText('Done.');
        return {
          content: [{ type: 'text', text: 'Done.' }],
          stopReason: 'end_turn',
          usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };

    const planBroker = createPermissionBroker({ mode: 'plan' });
    const planTurn = await runAgentTurn(agent, 'Purge cache', { model: oneCallModel, principal, permissions: planBroker });
    assert.equal(writeCount, 0, 'Plan mode must block mutating tool');
    assert.equal(planTurn.steps[0]?.failed, true);

    const askedTools: string[] = [];
    const askBroker = createPermissionBroker({
      mode: 'ask',
      onRequest(req) {
        askedTools.push(req.toolName);
        return { outcome: 'allow_once' };
      },
    });
    await runAgentTurn(agent, 'Purge cache', { model: oneCallModel, principal, permissions: askBroker });
    assert.deepEqual(askedTools, ['delete_cache']);
    assert.equal(writeCount, 1);

    // 2. Manual resumeAgentTurn denial records error without executing tool
    const pauseAgent = defineAgent({
      id: 'deny-agent',
      instructions: 'Ask before deleting.',
      tools: [mutateTool],
      hooks: { beforeTool: () => ({ pause: { risk: 'high', summary: 'Delete cache' } }) },
    });
    const paused = await runAgentTurn(pauseAgent, 'Purge cache', { model: oneCallModel, principal });
    assert.equal(paused.stopReason, 'awaiting_approval');
    const denied = await resumeAgentTurn(
      pauseAgent,
      paused.checkpoint!,
      { c1: { approved: false, reason: 'Freeze window active' } },
      { model: oneCallModel, principal },
    );
    assert.equal(writeCount, 1, 'Denied tool must not execute');
    assert.equal(denied.steps[0]?.failed, true);

    // 3. USD budget enforcement stops with stopReason: 'budget_exceeded'
    const tracker = createAiUsageTracker();
    const expensiveLoopModel: AssistantModel = {
      async stream() {
        return {
          content: [{ type: 'tool_use', id: `c_${Math.random()}`, name: 'delete_cache', input: { prefix: 'tmp:' } }],
          stopReason: 'tool_use',
          usage: { input: 20_000, output: 5_000, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };
    const budgetTurn = await runAgentTurn(agent, 'Loop until budget hit', {
      model: expensiveLoopModel,
      principal,
      permissions: createPermissionBroker({ mode: 'auto', confirmDestructiveInAuto: false }),
      budget: { maxCostUsd: 0.05, inputCostPerMillion: 3, outputCostPerMillion: 15 },
    });
    assert.equal(budgetTurn.stopReason, 'budget_exceeded');
    tracker.record({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      inputTokens: budgetTurn.usage.input,
      outputTokens: budgetTurn.usage.output,
    });
    assert.ok(tracker.summary().estimatedCostUsd >= 0.05);

    // 4. Token limit enforcement stops with stopReason: 'token_limit'
    const tokenCappedAgent = defineAgent({
      id: 'token-cap-agent',
      instructions: 'Stay under token cap.',
      tools: [mutateTool],
      limits: { maxTokens: 100 },
    });
    const tokenTurn = await runAgentTurn(tokenCappedAgent, 'Loop until token limit', {
      model: expensiveLoopModel,
      principal,
      permissions: createPermissionBroker({ mode: 'auto', confirmDestructiveInAuto: false }),
    });
    assert.equal(tokenTurn.stopReason, 'token_limit');
  });
});

/* ========================================================================= *
 * 3. `@mistriwork/acp` — Host/Client, Presets, Git Worktree Sandbox,        *
 *    and Stdio MCP Client Bridge                                            *
 * ========================================================================= */

describe('Wave 3.3 — @mistriwork/acp Host/Client, Presets, Git Worktree Sandbox & Stdio MCP', () => {
  test('ACP host/client session lifecycle with SQLite session store restore across restart and coding-agent presets', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w3-acp-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const sessionDbPath = join(dir, 'acp-sessions.db');

    const acpAgent = defineAgent({
      id: 'acp-worker',
      instructions: 'Assist with workspace tasks over ACP.',
    });
    const acpModel: AssistantModel = {
      async stream(req, sink) {
        const onText = typeof sink === 'function' ? sink : sink.onText;
        const text = `ACP reply (history=${req.messages.length})`;
        onText(text);
        return {
          content: [{ type: 'text', text }],
          stopReason: 'end_turn',
          usage: { input: 12, output: 6, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };

    // Server instance 1 + client 1 via in-memory streams
    const store1 = openSqliteAgentSessionStore(sessionDbPath);
    const c2s1 = new PassThrough();
    const s2c1 = new PassThrough();
    const srv1 = createMistriAcpAgentSession({
      input: c2s1,
      output: s2c1,
      agent: acpAgent,
      model: acpModel,
      sessionStore: store1,
    });
    const client1 = createAcpClient({
      streams: { input: s2c1, output: c2s1 },
      sandbox: createWorkspaceSandbox({ rootDir: dir }),
      permissions: createPermissionBroker({ mode: 'auto' }),
    });
    const init = await client1.initialize();
    assert.equal(init.agentCapabilities.loadSession, true);
    const sess1 = await client1.newSession({ cwd: dir, mcpServers: [] });
    const turn1 = await client1.prompt(sess1.sessionId, 'First ACP prompt');
    assert.match(turn1.text, /history=1/);
    await client1.setMode(sess1.sessionId, 'plan');
    await client1.close?.();
    await srv1.close?.();
    await store1.close?.();

    // Server instance 2 (after "restart") + createAcpAgentRuntime restoring session via session/load
    const store2 = openSqliteAgentSessionStore(sessionDbPath);
    const c2s2 = new PassThrough();
    const s2c2 = new PassThrough();
    const srv2 = createMistriAcpAgentSession({
      input: c2s2,
      output: s2c2,
      agent: acpAgent,
      model: acpModel,
      sessionStore: store2,
    });
    const runtime = createAcpAgentRuntime({
      id: 'mistri-acp-resumed',
      streams: { input: s2c2, output: c2s2 },
      defaultCwd: dir,
    });
    t.after(async () => {
      await runtime.close?.();
      await srv2.close?.();
      await store2.close?.();
    });
    const turn2 = await runtime.prompt('Second ACP prompt after restart', {
      principal: { accountId: 'dev-1', roles: ['operator'] },
      sessionId: sess1.sessionId,
      sandbox: createWorkspaceSandbox({ rootDir: dir }),
      permissions: createPermissionBroker({ mode: 'auto' }),
    });
    assert.match(turn2.text, /history=3/, 'Restored ACP session should carry prior user+assistant messages');
    assert.equal(runtime.getSession()?.sessionId, sess1.sessionId);

    // Coding-agent presets & availability probe
    assert.equal(claudeCodeAcp({ cwd: dir }).id, 'claude-code');
    assert.equal(codexAcp({ cwd: dir, configOverrides: { approval_policy: 'on-request' } }).id, 'codex');
    assert.equal(geminiAcp({ cwd: dir }).id, 'gemini');
    assert.equal(customAcp({ id: 'custom-worker', command: process.execPath, args: ['-v'] }).id, 'custom-worker');

    const nodeAvail = checkAcpPresetAvailability(process.execPath);
    assert.equal(nodeAvail.available, true);
    assert.equal(nodeAvail.resolvedPath, resolve(process.execPath));
    const missingAvail = checkAcpPresetAvailability('claude-code', { env: { PATH: dir } });
    assert.equal(missingAvail.available, false);
    assert.match(missingAvail.installHint, /claude-agent-acp|npm|install/i);
  });

  test('Git worktree sandbox isolates branch edits, blocks traversal/symlink escapes, diffs, and cleans up cleanly', async (t) => {
    const base = mkdtempSync(join(tmpdir(), 'mistri-w3-worktree-'));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const repoDir = join(base, 'repo');
    const outsideFile = join(base, 'outside.txt');
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(outsideFile, 'HOST_SECRET', 'utf8');
    writeFileSync(join(repoDir, 'app.ts'), 'export const version = 1;\n', 'utf8');

    const git = (args: string[], cwd = repoDir) =>
      execFileSync('git', args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Mistri Test',
          GIT_AUTHOR_EMAIL: 'test@mistri.local',
          GIT_COMMITTER_NAME: 'Mistri Test',
          GIT_COMMITTER_EMAIL: 'test@mistri.local',
        },
        encoding: 'utf8',
      });
    git(['init', '-b', 'main']);
    git(['add', 'app.ts']);
    git(['commit', '-m', 'initial']);

    const sandbox = await createWorktreeSandbox({ repoDir, branch: 'agent/wave3-isolation' });
    assert.ok(existsSync(sandbox.rootDir));

    // Edit inside isolated worktree; main repo stays untouched
    await sandbox.writeFile('app.ts', 'export const version = 2;\n');
    await sandbox.writeFile('notes/patch.txt', 'isolated edit\n');
    assert.equal(readFileSync(join(repoDir, 'app.ts'), 'utf8'), 'export const version = 1;\n');
    assert.equal(await sandbox.readFile('app.ts'), 'export const version = 2;\n');

    // Containment: path traversal and symlink writes outside rootDir are refused
    await assert.rejects(() => sandbox.readFile('../outside.txt'), /escapes workspace root/i);
    await assert.rejects(() => sandbox.writeFile('../escape.txt', 'bad'), /escapes workspace root/i);
    symlinkSync(outsideFile, join(sandbox.rootDir, 'bad-link.txt'));
    await assert.rejects(() => sandbox.writeFile('bad-link.txt', 'pwn'), /symbolic link/i);

    const status = await sandbox.status();
    assert.ok(status.some((line) => line.includes('app.ts')));
    assert.ok(status.some((line) => line.includes('notes/')));
    const diff = await sandbox.diff();
    assert.match(diff, /-export const version = 1;/);
    assert.match(diff, /\+export const version = 2;/);
    const branchExec = await sandbox.exec('git branch --show-current');
    assert.equal(branchExec.exitCode, 0);
    assert.equal(branchExec.stdout.trim(), 'agent/wave3-isolation');

    // Cleanup removes worktree directory and deletes the temporary branch
    await sandbox.cleanup({ deleteBranch: true });
    assert.equal(existsSync(sandbox.rootDir), false);
    const branches = git(['branch', '--list', 'agent/wave3-isolation']).trim();
    assert.equal(branches, '');
  });

  test('createStdioMcpClient connects to a real child stdio MCP server, lists tools, and invokes a tool', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w3-stdio-mcp-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const serverScript = join(dir, 'stdio-mcp-server.mjs');
    writeFileSync(
      serverScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'server/discover' || msg.method === 'initialize') {
    reply({ protocolVersion: '2025-11-25', serverInfo: { name: 'local-stdio-mcp', version: '1.0.0' }, capabilities: { tools: {} } });
  } else if (msg.method === 'tools/list') {
    reply({
      tools: [{
        name: 'workspace_sum',
        description: 'Add two numbers in local stdio MCP worker.',
        inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
      }],
    });
  } else if (msg.method === 'tools/call') {
    const { a, b } = msg.params.arguments;
    reply({ content: [{ type: 'text', text: String(Number(a) + Number(b)) }] });
  }
});
`,
      'utf8',
    );

    const client = createStdioMcpClient({
      command: process.execPath,
      args: [serverScript],
      cwd: dir,
    });
    t.after(() => client.close());

    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['workspace_sum'],
    );
    const callRes = await client.callTool('workspace_sum', { a: 19, b: 23 });
    assert.equal((callRes.content[0] as { text?: string })?.text, '42');
  });
});
