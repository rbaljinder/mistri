/**
 * Mistri as an Agent Client Protocol (ACP) v1 Agent.
 *
 * Powers both:
 * 1. `mistri acp` CLI — lets Zed, JetBrains, Neovim, and any ACP host drive
 *    Mistri's App authoring & diagnostics loop (`/check`, `/docs`, `/explain`,
 *    plus LLM-backed coding turns delegating `fs/*` and `session/request_permission`
 *    back to the editor).
 * 2. Programmable `createMistriAcpAgentSession({ agent, model, ... })` exported
 *    from `@mistriwork/mistri/agents` — lets any Mistri App expose its own
 *    `defineAgent` over ACP stdio or custom streams.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { createJsonRpcPeer, JSON_RPC_ERRORS, JsonRpcError } from '@mistriwork/engine/server/jsonrpc.js';
import type { AssistantModel, ModelMessage } from '../assistant/assistantModel.js';
import { createPermissionBroker, type PermissionBroker, type PermissionMode } from '../agents/permissionBroker.js';
import { defineTool, type AgentDefinition, type AgentPrincipal, type ToolDefinition } from '../agents/agentPrimitives.js';
import { runAgentTurn } from '../agents/agentRunner.js';
import {
  isPostgresUrl,
  openAgentSessionStoreFromUrl,
  type AgentSessionStore,
  type OpenAgentSessionStoreOptions,
} from '../agents/postgresAgentStore.js';
import { createMcpClient } from '../mcp/mcpClient.js';
import type { McpClient } from '../mcp/mcpTypes.js';
import { mcpToolsToAgentTools } from '../mcp/mcpAgentBridge.js';

export interface MistriAcpSlashCommandResult {
  readonly text: string;
  readonly toolLabel?: string;
}

export interface MistriAcpSlashCommand {
  readonly name: string;
  readonly description: string;
  readonly hint?: string;
  run(
    args: string,
    ctx: { readonly cwd: string; readonly sessionId: string; readonly signal: AbortSignal },
  ): Promise<MistriAcpSlashCommandResult>;
}

export interface AcpPersistedSession {
  readonly id: string;
  readonly cwd: string;
  readonly mode: PermissionMode;
  readonly history: readonly ModelMessage[];
  readonly configValues?: Readonly<Record<string, string>>;
  readonly parentSessionId?: string;
  readonly forkedFromTurnIndex?: number;
}

export interface AcpSessionStore {
  loadSession(sessionId: string): Promise<AcpPersistedSession | undefined>;
  saveSession(session: AcpPersistedSession): Promise<void>;
  listSessions?(): Promise<readonly AcpPersistedSession[]>;
  close?(): Promise<void>;
}

export interface MistriAcpAgentSessionOptions {
  readonly input: Readable;
  readonly output: { write(chunk: string): unknown };
  readonly version?: string;
  readonly name?: string;
  readonly title?: string;
  /** Optional Mistri `defineAgent` + `model` used for free-form prompts. */
  readonly agent?: AgentDefinition;
  readonly model?: AssistantModel;
  readonly principal?: AgentPrincipal;
  /** Built-in or custom slash commands advertised via `available_commands_update`. */
  readonly commands?: readonly MistriAcpSlashCommand[];
  /**
   * Optional directory for persisting ACP session state (`mode`, `history`, `configOptions`)
   * across process restarts so `session/load` resumes prior sessions seamlessly.
   */
  readonly sessionStoreDir?: string;
  /**
   * Optional pluggable durable session store (e.g. `createPostgresAgentSessionStore(pool)`).
   * Takes precedence over `sessionStoreUrl` and file-backed `sessionStoreDir` when provided.
   */
  readonly sessionStore?: AcpSessionStore;
  /**
   * Optional PostgreSQL connection URL (`postgres://...`) to automatically open a
   * `PostgresAgentSessionStore` for this ACP server and close it cleanly on shutdown.
   */
  readonly sessionStoreUrl?: string;
  /** Provision PostgreSQL agent tables when opening via `sessionStoreUrl` (default `true`). */
  readonly sessionStoreProvision?: boolean;
  /** Optional opener seam for `sessionStoreUrl` (primarily for tests and custom connection factories). */
  readonly openSessionStoreFromUrl?: (url: string, options?: OpenAgentSessionStoreOptions) => Promise<AcpSessionStore>;
  /**
   * When true (default), if the ACP client advertises `clientCapabilities.fs`,
   * automatically attach `workspace_read_file` and `workspace_write_file` tools
   * backed by the client's `fs/read_text_file` and `fs/write_text_file` callbacks.
   */
  readonly exposeClientFsTools?: boolean;
}

const MAX_SESSION_HISTORY = 40;

interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly type: 'select';
  readonly currentValue: string;
  readonly options: readonly { readonly value: string; readonly name: string }[];
}

type PersistedSessionRecord = AcpPersistedSession;

interface ActiveSession {
  readonly id: string;
  readonly cwd: string;
  mode: PermissionMode;
  readonly configValues: Record<string, string>;
  readonly broker: PermissionBroker;
  readonly history: ModelMessage[];
  readonly mcpServers: readonly Record<string, unknown>[];
  readonly parentSessionId?: string;
  readonly forkedFromTurnIndex?: number;
  mcpClients?: McpClient[];
  mcpTools?: readonly ToolDefinition[];
  mcpInitialized?: boolean;
  activeTurn?: AbortController;
}

/** Durable SQLite-backed ACP session store supporting restart survival, listing, and turn forking. */
export function createSqliteMistriAcpSessionStore(dbPath = ':memory:'): AcpSessionStore {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mistri_acp_sessions (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      mode TEXT NOT NULL,
      history_json TEXT NOT NULL,
      config_json TEXT,
      parent_session_id TEXT,
      forked_from_turn_index INTEGER,
      updated_at TEXT NOT NULL
    );
  `);
  const loadStmt = db.prepare(`SELECT * FROM mistri_acp_sessions WHERE id = ?`);
  const listStmt = db.prepare(`SELECT * FROM mistri_acp_sessions ORDER BY updated_at DESC`);
  const saveStmt = db.prepare(`
    INSERT INTO mistri_acp_sessions (id, cwd, mode, history_json, config_json, parent_session_id, forked_from_turn_index, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      cwd = excluded.cwd,
      mode = excluded.mode,
      history_json = excluded.history_json,
      config_json = excluded.config_json,
      parent_session_id = excluded.parent_session_id,
      forked_from_turn_index = excluded.forked_from_turn_index,
      updated_at = excluded.updated_at
  `);
  const hydrate = (row: Record<string, unknown>): AcpPersistedSession => {
    const mode = row.mode === 'plan' || row.mode === 'ask' || row.mode === 'auto' ? row.mode : 'ask';
    let history: ModelMessage[] = [];
    try {
      const parsed = JSON.parse(String(row.history_json ?? '[]'));
      if (Array.isArray(parsed)) history = parsed as ModelMessage[];
    } catch {
      history = [];
    }
    let configValues: Record<string, string> | undefined;
    if (typeof row.config_json === 'string' && row.config_json) {
      try {
        const parsed = JSON.parse(row.config_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) configValues = parsed as Record<string, string>;
      } catch {
        configValues = undefined;
      }
    }
    return {
      id: String(row.id),
      cwd: String(row.cwd || process.cwd()),
      mode,
      history,
      ...(configValues ? { configValues } : {}),
      ...(typeof row.parent_session_id === 'string' && row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
      ...(typeof row.forked_from_turn_index === 'number' ? { forkedFromTurnIndex: row.forked_from_turn_index } : {}),
    };
  };
  return {
    async loadSession(sessionId) {
      const row = loadStmt.get(sessionId) as Record<string, unknown> | undefined;
      return row ? hydrate(row) : undefined;
    },
    async saveSession(session) {
      saveStmt.run(
        session.id,
        session.cwd,
        session.mode,
        JSON.stringify(session.history),
        session.configValues ? JSON.stringify(session.configValues) : null,
        session.parentSessionId ?? null,
        session.forkedFromTurnIndex ?? null,
        new Date().toISOString(),
      );
    },
    async listSessions() {
      const rows = listStmt.all() as Record<string, unknown>[];
      return rows.map(hydrate);
    },
    async close() {
      db.close();
    },
  };
}

function safeSessionFilename(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return `${safe || 'session'}.json`;
}

async function loadPersistedSession(
  store: AcpSessionStore | undefined,
  storeDir: string | undefined,
  sessionId: string,
): Promise<PersistedSessionRecord | undefined> {
  if (store) {
    try {
      const found = await store.loadSession(sessionId);
      if (!found) return undefined;
      const mode = found.mode === 'plan' || found.mode === 'ask' || found.mode === 'auto' ? found.mode : 'ask';
      const history = Array.isArray(found.history) ? found.history : [];
      const cwd = typeof found.cwd === 'string' && found.cwd.trim() ? found.cwd : process.cwd();
      return {
        id: sessionId,
        cwd,
        mode,
        history,
        configValues: found.configValues,
        ...(found.parentSessionId ? { parentSessionId: found.parentSessionId } : {}),
        ...(found.forkedFromTurnIndex !== undefined ? { forkedFromTurnIndex: found.forkedFromTurnIndex } : {}),
      };
    } catch {
      return undefined;
    }
  }
  if (!storeDir) return undefined;
  const file = join(storeDir, safeSessionFilename(sessionId));
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedSessionRecord>;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const mode = parsed.mode === 'plan' || parsed.mode === 'ask' || parsed.mode === 'auto' ? parsed.mode : 'ask';
    const history = Array.isArray(parsed.history) ? (parsed.history as ModelMessage[]) : [];
    const cwd = typeof parsed.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd : process.cwd();
    const configValues =
      parsed.configValues && typeof parsed.configValues === 'object' ? (parsed.configValues as Record<string, string>) : undefined;
    return {
      id: sessionId,
      cwd,
      mode,
      history,
      configValues,
      ...(typeof parsed.parentSessionId === 'string' ? { parentSessionId: parsed.parentSessionId } : {}),
      ...(typeof parsed.forkedFromTurnIndex === 'number' ? { forkedFromTurnIndex: parsed.forkedFromTurnIndex } : {}),
    };
  } catch {
    return undefined;
  }
}

async function listPersistedSessions(store: AcpSessionStore | undefined, storeDir: string | undefined): Promise<PersistedSessionRecord[]> {
  if (store?.listSessions) {
    try {
      return [...(await store.listSessions())];
    } catch {
      return [];
    }
  }
  if (!storeDir || !existsSync(storeDir)) return [];
  const out: PersistedSessionRecord[] = [];
  for (const name of readdirSync(storeDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(storeDir, name), 'utf8')) as Partial<PersistedSessionRecord>;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') continue;
      const mode = parsed.mode === 'plan' || parsed.mode === 'ask' || parsed.mode === 'auto' ? parsed.mode : 'ask';
      out.push({
        id: parsed.id,
        cwd: typeof parsed.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd : process.cwd(),
        mode,
        history: Array.isArray(parsed.history) ? (parsed.history as ModelMessage[]) : [],
        ...(parsed.configValues && typeof parsed.configValues === 'object'
          ? { configValues: parsed.configValues as Record<string, string> }
          : {}),
        ...(typeof parsed.parentSessionId === 'string' ? { parentSessionId: parsed.parentSessionId } : {}),
        ...(typeof parsed.forkedFromTurnIndex === 'number' ? { forkedFromTurnIndex: parsed.forkedFromTurnIndex } : {}),
      });
    } catch {
      // Ignore corrupt session file
    }
  }
  return out;
}

async function savePersistedSession(
  store: AcpSessionStore | undefined,
  storeDir: string | undefined,
  session: ActiveSession,
): Promise<void> {
  const payload: PersistedSessionRecord = {
    id: session.id,
    cwd: session.cwd,
    mode: session.mode,
    history: session.history.slice(-MAX_SESSION_HISTORY),
    configValues: { ...session.configValues },
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(session.forkedFromTurnIndex !== undefined ? { forkedFromTurnIndex: session.forkedFromTurnIndex } : {}),
  };
  if (store) {
    try {
      await store.saveSession(payload);
    } catch {
      // Non-fatal persistence failure
    }
    return;
  }
  if (!storeDir) return;
  try {
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const file = join(storeDir, safeSessionFilename(session.id));
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // Non-fatal persistence failure (e.g. read-only directory)
  }
}

function createStdioMcpClient(spec: {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}): McpClient {
  const child = spawn(spec.command, [...(spec.args ?? [])], {
    cwd: spec.cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const peer = createJsonRpcPeer({
    input: child.stdout,
    output: child.stdin,
    onRequest: async (method) => {
      throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
    },
  });
  let closed = false;
  return createMcpClient({
    transport: {
      request: (method, params, opts) => peer.request(method, params ?? {}, { signal: opts?.signal }),
      notify: (method, params) => {
        peer.notify(method, params ?? {});
      },
      close: () => {
        if (closed) return;
        closed = true;
        peer.close();
        if (!child.killed) child.kill('SIGTERM');
      },
    },
  });
}

function buildConfigOptions(session: ActiveSession): AcpConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Permission mode',
      category: 'mode',
      type: 'select',
      currentValue: session.mode,
      options: [
        { value: 'plan', name: 'Plan' },
        { value: 'ask', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
      ],
    },
    {
      id: 'effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: session.configValues.effort ?? 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

function extractPromptText(prompt: unknown): string {
  if (typeof prompt === 'string') return prompt;
  if (!Array.isArray(prompt)) return '';
  const parts: string[] = [];
  for (const item of prompt) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const r = block.resource as { uri?: unknown; text?: unknown };
      if (typeof r.text === 'string') parts.push(`[Resource ${String(r.uri ?? '')}]\n${r.text}`);
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      parts.push(`[Resource link: ${block.uri}]`);
    }
  }
  return parts.join('\n').trim();
}

function isCheckpointCapableStore(store: AcpSessionStore | undefined): store is AgentSessionStore {
  return Boolean(
    store &&
    typeof (store as Partial<AgentSessionStore>).saveCheckpoint === 'function' &&
    typeof (store as Partial<AgentSessionStore>).loadLatestCheckpoint === 'function',
  );
}

/**
 * Start an ACP v1 agent session over any NDJSON stream pair (stdio or in-memory).
 */
export function createMistriAcpAgentSession(options: MistriAcpAgentSessionOptions): {
  readonly closed: Promise<void>;
  close(): void;
} {
  if (!options.sessionStore && options.sessionStoreUrl !== undefined && !isPostgresUrl(options.sessionStoreUrl)) {
    throw new Error('ACP sessionStoreUrl requires a postgres:// or postgresql:// connection URL.');
  }

  let ownedStorePromise: Promise<AcpSessionStore> | undefined;
  let ownedStore: AcpSessionStore | undefined;
  const resolveStore = async (): Promise<AcpSessionStore | undefined> => {
    if (options.sessionStore) return options.sessionStore;
    if (options.sessionStoreUrl === undefined) return undefined;
    if (!ownedStorePromise) {
      const opener = options.openSessionStoreFromUrl ?? openAgentSessionStoreFromUrl;
      ownedStorePromise = opener(options.sessionStoreUrl.trim(), {
        provision: options.sessionStoreProvision ?? true,
      }).then((opened) => {
        ownedStore = opened;
        return opened;
      });
    }
    return ownedStorePromise;
  };

  const sessions = new Map<string, ActiveSession>();
  const commands = new Map((options.commands ?? []).map((cmd) => [cmd.name, cmd]));
  const principal: AgentPrincipal = options.principal ?? { accountId: 'acp-user', roles: [] };
  const agentInfo = {
    name: options.name ?? 'mistri',
    version: options.version ?? '1.8.0',
    title: options.title ?? 'Mistri Agent',
  };

  let clientSupportsPermissions = true;
  let clientCanReadFs = false;
  let clientCanWriteFs = false;

  const createSessionBroker = (
    sessionId: string,
    getSignal: () => AbortSignal | undefined,
    mode: PermissionMode = 'ask',
  ): PermissionBroker =>
    createPermissionBroker({
      mode,
      onRequest: async (req) => {
        if (!clientSupportsPermissions) return { outcome: 'reject_once', reason: 'Client does not support permissions.' };
        try {
          const reply =
            (await peer.request<{ outcome?: { outcome?: string; optionId?: string } }>(
              'session/request_permission',
              {
                sessionId,
                toolCall: { toolCallId: req.id, title: req.title, kind: req.kind, rawInput: req.input },
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
              { signal: getSignal() },
            )) ?? {};
          const picked = reply.outcome?.outcome === 'selected' ? reply.outcome.optionId : undefined;
          if (picked === 'allow_once' || picked === 'allow_always' || picked === 'reject_once') {
            return { outcome: picked };
          }
          return { outcome: 'reject_once', reason: 'Cancelled by client.' };
        } catch {
          return { outcome: 'reject_once', reason: 'Permission request failed.' };
        }
      },
    });

  const makeSession = (
    id: string,
    cwd: string,
    mcpServers: readonly Record<string, unknown>[],
    restored?: PersistedSessionRecord,
  ): ActiveSession => {
    const mode = restored?.mode ?? 'ask';
    const session: ActiveSession = {
      id,
      cwd: restored?.cwd ?? cwd,
      mode,
      configValues: { effort: 'medium', ...(restored?.configValues ?? {}) },
      broker: createSessionBroker(id, () => session.activeTurn?.signal, mode),
      history: restored ? [...restored.history] : [],
      mcpServers,
      ...(restored?.parentSessionId ? { parentSessionId: restored.parentSessionId } : {}),
      ...(restored?.forkedFromTurnIndex !== undefined ? { forkedFromTurnIndex: restored.forkedFromTurnIndex } : {}),
    };
    return session;
  };

  const buildClientFsTools = (sessionId: string): ToolDefinition[] => {
    if (options.exposeClientFsTools === false) return [];
    const tools: ToolDefinition[] = [];
    if (clientCanReadFs) {
      tools.push(
        defineTool({
          name: 'workspace_read_file',
          description: 'Read a text file from the client workspace.',
          authority: 'readOnly',
          annotations: { title: 'Read workspace file', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
          input: {
            path: { type: 'string', required: true, description: 'Workspace-relative or absolute file path.' },
            line: { type: 'number', description: 'Optional 1-based starting line number.' },
            limit: { type: 'number', description: 'Optional maximum number of lines to return.' },
          },
          async run(input, ctx) {
            const reply =
              (await peer.request<{ content?: unknown }>(
                'fs/read_text_file',
                {
                  sessionId,
                  path: String(input.path),
                  ...(typeof input.line === 'number' ? { line: input.line } : {}),
                  ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
                },
                { signal: ctx.signal },
              )) ?? {};
            return {
              label: `Read ${String(input.path)}`,
              summary: { path: String(input.path), content: String(reply.content ?? '') },
            };
          },
        }),
      );
    }
    if (clientCanWriteFs) {
      tools.push(
        defineTool({
          name: 'workspace_write_file',
          description: 'Write or replace a text file in the client workspace.',
          authority: 'proposal',
          annotations: { title: 'Write workspace file', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          input: {
            path: { type: 'string', required: true, description: 'Workspace-relative or absolute file path.' },
            content: { type: 'string', required: true, description: 'Full UTF-8 file contents to write.' },
          },
          async run(input, ctx) {
            await peer.request(
              'fs/write_text_file',
              { sessionId, path: String(input.path), content: String(input.content) },
              { signal: ctx.signal },
            );
            return {
              label: `Wrote ${String(input.path)}`,
              summary: { path: String(input.path), written: true, bytes: Buffer.byteLength(String(input.content), 'utf8') },
            };
          },
        }),
      );
    }
    return tools;
  };

  const peer = createJsonRpcPeer({
    input: options.input,
    output: options.output,
    onNotification: (method, params) => {
      if (method === 'session/cancel') {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
        sessions.get(sid)?.activeTurn?.abort();
      }
    },
    onRequest: async (method, params) => {
      switch (method) {
        case 'initialize': {
          const requestedVersion = typeof params.protocolVersion === 'number' ? params.protocolVersion : 1;
          clientSupportsPermissions = true;
          const caps =
            params.clientCapabilities && typeof params.clientCapabilities === 'object' && !Array.isArray(params.clientCapabilities)
              ? (params.clientCapabilities as Record<string, unknown>)
              : undefined;
          const fsCaps =
            caps?.fs && typeof caps.fs === 'object' && !Array.isArray(caps.fs) ? (caps.fs as Record<string, unknown>) : undefined;
          clientCanReadFs = fsCaps?.readTextFile === true;
          clientCanWriteFs = fsCaps?.writeTextFile === true;
          return {
            protocolVersion: Math.min(requestedVersion, 1),
            agentInfo,
            agentCapabilities: {
              loadSession: true,
              sessionList: true,
              sessionResume: true,
              sessionFork: true,
              promptCapabilities: { image: false, audio: false, embeddedContext: true },
              mcpCapabilities: { http: true, sse: false },
            },
            authMethods: [],
          };
        }

        case 'authenticate':
          return {};

        case 'session/list': {
          const persisted = await listPersistedSessions(await resolveStore(), options.sessionStoreDir);
          const merged = new Map<
            string,
            {
              readonly sessionId: string;
              readonly cwd: string;
              readonly mode: PermissionMode;
              readonly messageCount: number;
              readonly parentSessionId?: string;
              readonly forkedFromTurnIndex?: number;
            }
          >();
          for (const rec of persisted) {
            merged.set(rec.id, {
              sessionId: rec.id,
              cwd: rec.cwd,
              mode: rec.mode,
              messageCount: rec.history.length,
              ...(rec.parentSessionId ? { parentSessionId: rec.parentSessionId } : {}),
              ...(rec.forkedFromTurnIndex !== undefined ? { forkedFromTurnIndex: rec.forkedFromTurnIndex } : {}),
            });
          }
          for (const active of sessions.values()) {
            merged.set(active.id, {
              sessionId: active.id,
              cwd: active.cwd,
              mode: active.mode,
              messageCount: active.history.length,
              ...(active.parentSessionId ? { parentSessionId: active.parentSessionId } : {}),
              ...(active.forkedFromTurnIndex !== undefined ? { forkedFromTurnIndex: active.forkedFromTurnIndex } : {}),
            });
          }
          return { sessions: [...merged.values()] };
        }

        case 'session/resume': {
          const sid = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
          if (!sid) throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'session/resume requires sessionId.');
          let session = sessions.get(sid);
          let restoredFromStore = false;
          if (!session) {
            const persisted = await loadPersistedSession(await resolveStore(), options.sessionStoreDir, sid);
            if (!persisted) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, `Unknown session: ${sid}`);
            const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : persisted.cwd;
            const mcpServers = Array.isArray(params.mcpServers)
              ? params.mcpServers.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
              : [];
            session = makeSession(sid, cwd, mcpServers, persisted);
            sessions.set(sid, session);
            restoredFromStore = true;
          }
          if (restoredFromStore && session.history.length > 0) {
            for (const msg of session.history) {
              if (typeof msg.content !== 'string' || !msg.content) continue;
              peer.notify('session/update', {
                sessionId: session.id,
                update: {
                  sessionUpdate: msg.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
                  content: { type: 'text', text: msg.content },
                },
              });
            }
          }
          return {
            sessionId: session.id,
            messageCount: session.history.length,
            ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
            ...(session.forkedFromTurnIndex !== undefined ? { forkedFromTurnIndex: session.forkedFromTurnIndex } : {}),
            modes: {
              currentModeId: session.mode,
              availableModes: [
                { id: 'plan', name: 'Plan', description: 'Read-only planning and diagnostics.' },
                { id: 'ask', name: 'Ask', description: 'Ask before running writes or commands.' },
                { id: 'auto', name: 'Auto', description: 'Run non-destructive actions automatically.' },
              ],
            },
            configOptions: buildConfigOptions(session),
          };
        }

        case 'session/fork': {
          const sourceId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
          if (!sourceId) throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'session/fork requires sessionId.');
          let source = sessions.get(sourceId);
          if (!source) {
            const persisted = await loadPersistedSession(await resolveStore(), options.sessionStoreDir, sourceId);
            if (!persisted) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, `Unknown session: ${sourceId}`);
            source = makeSession(sourceId, persisted.cwd, [], persisted);
            sessions.set(sourceId, source);
          }
          const rawTurn = params.upToTurnIndex;
          const upToTurnIndex = typeof rawTurn === 'number' && Number.isInteger(rawTurn) && rawTurn >= 0 ? rawTurn : undefined;
          let slicedHistory: ModelMessage[];
          if (upToTurnIndex !== undefined) {
            let userTurnsSeen = 0;
            let endIdx = 0;
            for (let i = 0; i < source.history.length; i += 1) {
              if (source.history[i]?.role === 'user') {
                if (userTurnsSeen > upToTurnIndex) break;
                userTurnsSeen += 1;
              }
              endIdx = i + 1;
            }
            slicedHistory = source.history.slice(0, endIdx);
          } else {
            slicedHistory = [...source.history];
          }
          const forkedId =
            typeof params.newSessionId === 'string' && params.newSessionId.trim()
              ? params.newSessionId.trim()
              : `mistri_acp_${randomUUID().slice(0, 12)}`;
          const forkRecord: PersistedSessionRecord = {
            id: forkedId,
            cwd: source.cwd,
            mode: source.mode,
            history: slicedHistory,
            configValues: { ...source.configValues },
            parentSessionId: source.id,
            ...(upToTurnIndex !== undefined ? { forkedFromTurnIndex: upToTurnIndex } : {}),
          };
          const forked = makeSession(forkedId, source.cwd, source.mcpServers, forkRecord);
          sessions.set(forkedId, forked);
          await savePersistedSession(await resolveStore(), options.sessionStoreDir, forked);
          for (const msg of forked.history) {
            if (typeof msg.content !== 'string' || !msg.content) continue;
            peer.notify('session/update', {
              sessionId: forked.id,
              update: {
                sessionUpdate: msg.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
                content: { type: 'text', text: msg.content },
              },
            });
          }
          return {
            sessionId: forked.id,
            parentSessionId: source.id,
            ...(upToTurnIndex !== undefined ? { forkedFromTurnIndex: upToTurnIndex } : {}),
            messageCount: forked.history.length,
            modes: {
              currentModeId: forked.mode,
              availableModes: [
                { id: 'plan', name: 'Plan', description: 'Read-only planning and diagnostics.' },
                { id: 'ask', name: 'Ask', description: 'Ask before running writes or commands.' },
                { id: 'auto', name: 'Auto', description: 'Run non-destructive actions automatically.' },
              ],
            },
            configOptions: buildConfigOptions(forked),
          };
        }

        case 'session/new': {
          const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : process.cwd();
          const id = `mistri_acp_${randomUUID().slice(0, 12)}`;
          const mcpServers = Array.isArray(params.mcpServers)
            ? params.mcpServers.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
            : [];
          const session = makeSession(id, cwd, mcpServers);
          sessions.set(id, session);
          await savePersistedSession(await resolveStore(), options.sessionStoreDir, session);
          if (commands.size > 0) {
            peer.notify('session/update', {
              sessionId: id,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [...commands.values()].map((c) => ({
                  name: c.name,
                  description: c.description,
                  ...(c.hint ? { input: { hint: c.hint } } : {}),
                })),
              },
            });
          }
          return {
            sessionId: id,
            modes: {
              currentModeId: session.mode,
              availableModes: [
                { id: 'plan', name: 'Plan', description: 'Read-only planning and diagnostics.' },
                { id: 'ask', name: 'Ask', description: 'Ask before running writes or commands.' },
                { id: 'auto', name: 'Auto', description: 'Run non-destructive actions automatically.' },
              ],
            },
            configOptions: buildConfigOptions(session),
          };
        }

        case 'session/load': {
          const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
          let session = sessions.get(sid);
          let restoredFromDisk = false;
          if (!session) {
            const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : process.cwd();
            const mcpServers = Array.isArray(params.mcpServers)
              ? params.mcpServers.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
              : [];
            const persisted = sid ? await loadPersistedSession(await resolveStore(), options.sessionStoreDir, sid) : undefined;
            restoredFromDisk = Boolean(persisted);
            session = makeSession(sid || `mistri_acp_${randomUUID().slice(0, 12)}`, cwd, mcpServers, persisted);
            sessions.set(session.id, session);
          }
          if (restoredFromDisk && session.history.length > 0) {
            for (const msg of session.history) {
              if (typeof msg.content !== 'string' || !msg.content) continue;
              peer.notify('session/update', {
                sessionId: session.id,
                update: {
                  sessionUpdate: msg.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
                  content: { type: 'text', text: msg.content },
                },
              });
            }
          }
          return {
            sessionId: session.id,
            modes: {
              currentModeId: session.mode,
              availableModes: [
                { id: 'plan', name: 'Plan', description: 'Read-only planning and diagnostics.' },
                { id: 'ask', name: 'Ask', description: 'Ask before running writes or commands.' },
                { id: 'auto', name: 'Auto', description: 'Run non-destructive actions automatically.' },
              ],
            },
            configOptions: buildConfigOptions(session),
          };
        }

        case 'session/set_mode': {
          const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
          const session = sessions.get(sid);
          if (!session) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, `Unknown session: ${sid}`);
          const mode = params.modeId;
          if (mode !== 'plan' && mode !== 'ask' && mode !== 'auto') {
            throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unsupported mode "${String(mode)}". Use plan, ask, or auto.`);
          }
          session.mode = mode;
          session.broker.setMode(mode);
          await savePersistedSession(await resolveStore(), options.sessionStoreDir, session);
          peer.notify('session/update', {
            sessionId: sid,
            update: { sessionUpdate: 'current_mode_update', currentModeId: mode },
          });
          return {};
        }

        case 'session/set_config_option': {
          const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
          const session = sessions.get(sid);
          if (!session) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, `Unknown session: ${sid}`);
          const configId = typeof params.configId === 'string' ? params.configId : '';
          const value = typeof params.value === 'string' ? params.value : '';
          if (configId === 'mode') {
            if (value !== 'plan' && value !== 'ask' && value !== 'auto') {
              throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unsupported mode "${value}". Use plan, ask, or auto.`);
            }
            session.mode = value;
            session.broker.setMode(value);
          } else if (configId === 'effort') {
            if (value !== 'low' && value !== 'medium' && value !== 'high') {
              throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unsupported effort "${value}". Use low, medium, or high.`);
            }
            session.configValues.effort = value;
          } else {
            throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unsupported config option "${configId}".`);
          }
          await savePersistedSession(await resolveStore(), options.sessionStoreDir, session);
          const configOptions = buildConfigOptions(session);
          peer.notify('session/update', {
            sessionId: sid,
            update: { sessionUpdate: 'config_option_update', configOptions },
          });
          return { configOptions };
        }

        case 'session/prompt': {
          const sid = typeof params.sessionId === 'string' ? params.sessionId : '';
          const session = sessions.get(sid);
          if (!session) throw new JsonRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, `Unknown session: ${sid}`);
          const text = extractPromptText(params.prompt);
          const ac = new AbortController();
          session.activeTurn = ac;

          const sendText = (delta: string) => {
            if (!delta) return;
            peer.notify('session/update', {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta } },
            });
          };

          try {
            // 1. Dispatch slash commands directly (works even with zero LLM API keys!).
            if (text.startsWith('/')) {
              const space = text.indexOf(' ');
              const cmdName = (space === -1 ? text.slice(1) : text.slice(1, space)).trim();
              const cmdArgs = space === -1 ? '' : text.slice(space + 1).trim();
              const handler = commands.get(cmdName);
              if (handler) {
                const callId = `cmd_${randomUUID().slice(0, 8)}`;
                peer.notify('session/update', {
                  sessionId: sid,
                  update: { sessionUpdate: 'tool_call', toolCallId: callId, title: `/${cmdName}`, kind: 'read', status: 'in_progress' },
                });
                const res = await handler.run(cmdArgs, { cwd: session.cwd, sessionId: sid, signal: ac.signal });
                peer.notify('session/update', {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: callId,
                    title: res.toolLabel ?? `/${cmdName}`,
                    status: 'completed',
                  },
                });
                sendText(res.text);
                return { stopReason: ac.signal.aborted ? 'cancelled' : 'end_turn' };
              }
            }

            // 2. Run the configured Mistri `defineAgent` + `model` if present!
            if (options.agent && options.model) {
              // Attach HTTP and stdio MCP servers provided by the ACP client in `session/new.mcpServers`,
              // reusing connected McpClient instances and discovered tools across turns of this session.
              const extraTools: ToolDefinition[] = [];
              const existingNames = new Set((options.agent.tools ?? []).map((t) => t.name));
              for (const fsTool of buildClientFsTools(sid)) {
                if (!existingNames.has(fsTool.name)) {
                  extraTools.push(fsTool);
                  existingNames.add(fsTool.name);
                }
              }
              if (!session.mcpInitialized && session.mcpServers.length > 0) {
                const clients: McpClient[] = [];
                const adaptedTools: ToolDefinition[] = [];
                for (const srv of session.mcpServers) {
                  if (srv.type === 'http' && typeof srv.url === 'string' && typeof srv.name === 'string') {
                    const hdrs: Record<string, string> = {};
                    if (Array.isArray(srv.headers)) {
                      for (const h of srv.headers) {
                        if (h && typeof h === 'object' && typeof (h as { name?: unknown }).name === 'string') {
                          hdrs[String((h as { name: string }).name)] = String((h as { value?: unknown }).value ?? '');
                        }
                      }
                    }
                    const mcp = createMcpClient({ url: srv.url, headers: hdrs, statelessFirst: true });
                    try {
                      const adapted = await mcpToolsToAgentTools(mcp, {
                        namespace: srv.name,
                        authority: 'auto-from-annotations',
                        signal: ac.signal,
                      });
                      clients.push(mcp);
                      adaptedTools.push(...adapted);
                    } catch {
                      await mcp.close();
                    }
                  } else if (
                    (srv.type === undefined || srv.type === 'stdio') &&
                    typeof srv.command === 'string' &&
                    typeof srv.name === 'string'
                  ) {
                    const envMap: Record<string, string> = {};
                    if (Array.isArray(srv.env)) {
                      for (const entry of srv.env) {
                        if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
                          envMap[String((entry as { name: string }).name)] = String((entry as { value?: unknown }).value ?? '');
                        }
                      }
                    } else if (srv.env && typeof srv.env === 'object') {
                      for (const [k, v] of Object.entries(srv.env as Record<string, unknown>)) {
                        if (typeof v === 'string') envMap[k] = v;
                      }
                    }
                    const mcp = createStdioMcpClient({
                      command: srv.command,
                      args: Array.isArray(srv.args) ? srv.args.map(String) : [],
                      env: envMap,
                      cwd: session.cwd,
                    });
                    try {
                      const adapted = await mcpToolsToAgentTools(mcp, {
                        namespace: srv.name,
                        authority: 'auto-from-annotations',
                        signal: ac.signal,
                      });
                      clients.push(mcp);
                      adaptedTools.push(...adapted);
                    } catch {
                      await mcp.close();
                    }
                  }
                }
                session.mcpClients = clients;
                session.mcpTools = adaptedTools;
                session.mcpInitialized = true;
              }
              for (const t of session.mcpTools ?? []) {
                if (!existingNames.has(t.name)) {
                  extraTools.push(t);
                  existingNames.add(t.name);
                }
              }

              const effectiveAgent: AgentDefinition = extraTools.length
                ? { ...options.agent, tools: [...(options.agent.tools ?? []), ...extraTools] }
                : options.agent;
              const activeStore = await resolveStore();
              const checkpointStore = isCheckpointCapableStore(activeStore) ? activeStore : undefined;
              const turn = await runAgentTurn(effectiveAgent, text, {
                model: options.model,
                principal,
                history: session.history,
                sessionId: sid,
                ...(checkpointStore ? { sessionStore: checkpointStore, persistSession: false } : {}),
                permissions: session.broker,
                signal: ac.signal,
                emit: (ev) => {
                  if (ev.event === 'text' && typeof ev.data.delta === 'string') {
                    sendText(ev.data.delta);
                  } else if (ev.event === 'reasoning' && typeof ev.data.delta === 'string') {
                    peer.notify('session/update', {
                      sessionId: sid,
                      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ev.data.delta } },
                    });
                  } else if (ev.event === 'plan' && Array.isArray(ev.data.entries)) {
                    peer.notify('session/update', {
                      sessionId: sid,
                      update: { sessionUpdate: 'plan', entries: ev.data.entries },
                    });
                  } else if (ev.event === 'tool_call') {
                    peer.notify('session/update', {
                      sessionId: sid,
                      update: {
                        sessionUpdate: 'tool_call',
                        toolCallId: String(ev.data.id ?? ''),
                        title: String(ev.data.title ?? ev.data.name ?? 'tool'),
                        kind: String(ev.data.kind ?? 'tool'),
                        status: 'in_progress',
                        rawInput: ev.data.input ?? {},
                      },
                    });
                  } else if (ev.event === 'tool_call_update') {
                    peer.notify('session/update', {
                      sessionId: sid,
                      update: {
                        sessionUpdate: 'tool_call_update',
                        toolCallId: String(ev.data.id ?? ''),
                        status: ev.data.status === 'failed' ? 'failed' : 'completed',
                        ...(ev.data.output !== undefined ? { rawOutput: ev.data.output } : {}),
                        ...(ev.data.error !== undefined ? { rawOutput: ev.data.error } : {}),
                      },
                    });
                  }
                },
              });
              if (text) session.history.push({ role: 'user', content: text });
              if (turn.text) session.history.push({ role: 'assistant', content: turn.text });
              if (session.history.length > MAX_SESSION_HISTORY) {
                session.history.splice(0, session.history.length - MAX_SESSION_HISTORY);
              }
              await savePersistedSession(activeStore, options.sessionStoreDir, session);
              return { stopReason: ac.signal.aborted ? 'cancelled' : turn.stopReason === 'max_tokens' ? 'max_tokens' : 'end_turn' };
            }

            // 3. No model configured: guide the user to slash commands or setting a model API key.
            const available = [...commands.keys()].map((c) => `/${c}`).join(', ');
            sendText(
              `Mistri ACP agent is ready (cwd: ${session.cwd}).` +
                (available ? `\nAvailable built-in commands: ${available}.` : '') +
                '\nSet ANTHROPIC_API_KEY, OPENAI_API_KEY, or GEMINI_API_KEY for free-form prompts.',
            );
            return { stopReason: 'end_turn' };
          } finally {
            session.activeTurn = undefined;
          }
        }

        default:
          throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    },
  });

  let mcpClosed = false;
  const closeResources = async () => {
    if (mcpClosed) return;
    mcpClosed = true;
    const all: McpClient[] = [];
    for (const s of sessions.values()) {
      if (s.mcpClients) {
        all.push(...s.mcpClients);
        s.mcpClients = undefined;
      }
    }
    const cleanups: Array<Promise<unknown>> = all.map((c) => c.close());
    if (ownedStorePromise) {
      cleanups.push(ownedStorePromise.then((store) => store.close?.()).catch(() => undefined));
    } else if (ownedStore) {
      cleanups.push(Promise.resolve(ownedStore.close?.()).catch(() => undefined));
    }
    await Promise.allSettled(cleanups);
  };
  const closed = peer.closed.then(closeResources, closeResources);

  return Object.freeze({
    closed,
    close: () => {
      peer.close();
      void closeResources();
    },
  });
}
