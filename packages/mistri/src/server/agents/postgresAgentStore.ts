/**
 * PostgreSQL durable agent session & checkpoint store (`mistri.agent_sessions`
 * and `mistri.agent_checkpoints`).
 *
 * Powers:
 * - Multi-replica `mistri acp --session-store-url postgres://...` session persistence
 *   (compatible with `session/new`, `session/load`, `session/set_mode`, `session/set_config_option`,
 *   and `session/prompt` across restarts and horizontally scaled instances).
 * - Durable step checkpoint persistence for `runAgentTurn` / `createDurableAgentWorkflow`
 *   via `onStepCheckpoint` (`store.stepCheckpointHandler(sessionId)`), enabling crash recovery
 *   and human-in-the-loop pause/resume across HTTP requests or worker restarts.
 */
import { randomUUID } from 'node:crypto';
import { RUNTIME_SCHEMA } from '@mistriwork/engine/shared/runtimeTables.js';
import { pgConnectionOptions } from '@mistriwork/engine/adapters/postgresValues.js';
import type { ModelMessage } from '../assistant/assistantModel.js';
import type { AgentTurnCheckpoint } from './agentRunner.js';
import type { PermissionMode } from './permissionBroker.js';

const SESSIONS_TABLE = `${RUNTIME_SCHEMA}.agent_sessions`;
const CHECKPOINTS_TABLE = `${RUNTIME_SCHEMA}.agent_checkpoints`;
const MAX_SESSION_HISTORY = 100;
const DEFAULT_POOL_MAX = 4;

/** Minimal `pg` Pool/Client query contract accepted by `createPostgresAgentSessionStore` and `provisionPostgresAgentStore`. */
export interface PostgresAgentQueryResult {
  readonly rows: Record<string, unknown>[];
  readonly rowCount?: number | null;
}

export interface PostgresAgentQueryable {
  query(sql: string, values?: readonly unknown[]): Promise<PostgresAgentQueryResult>;
  end?(): Promise<void>;
}

/** Idempotent DDL statements provisioning `mistri.agent_sessions` and `mistri.agent_checkpoints`. */
export const POSTGRES_AGENT_STORE_DDL: readonly string[] = Object.freeze([
  `CREATE SCHEMA IF NOT EXISTS ${RUNTIME_SCHEMA}`,
  `CREATE TABLE IF NOT EXISTS ${SESSIONS_TABLE} (
    id text PRIMARY KEY,
    cwd text NOT NULL,
    mode text NOT NULL DEFAULT 'ask',
    history jsonb NOT NULL DEFAULT '[]'::jsonb,
    config_values jsonb NOT NULL DEFAULT '{}'::jsonb,
    agent_id text,
    tenant_id text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS agent_sessions_updated_idx ON ${SESSIONS_TABLE} (updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS agent_sessions_tenant_idx ON ${SESSIONS_TABLE} (tenant_id, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS ${CHECKPOINTS_TABLE} (
    id text PRIMARY KEY,
    session_id text NOT NULL,
    agent_id text NOT NULL,
    step_index integer NOT NULL,
    checkpoint jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS agent_checkpoints_session_step_idx ON ${CHECKPOINTS_TABLE} (session_id, step_index DESC, created_at DESC)`,
]);

export interface StoredAgentSession {
  readonly id: string;
  readonly cwd: string;
  readonly mode: PermissionMode;
  readonly history: readonly ModelMessage[];
  readonly configValues?: Readonly<Record<string, string>>;
  readonly agentId?: string;
  readonly tenantId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface StoredAgentCheckpoint {
  readonly id: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly stepIndex: number;
  readonly checkpoint: AgentTurnCheckpoint;
  readonly createdAt: string;
}

export interface ListAgentSessionsOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly tenantId?: string;
  readonly agentId?: string;
}

/**
 * Minimal structural durable session & checkpoint store contract accepted by
 * `runAgentTurn`, `resumeAgentTurn`, `createDurableAgentWorkflow`, and `createMistriAcpAgentSession`.
 * Satisfied by `PostgresAgentSessionStore` and `createMemoryAgentSessionStore()`.
 */
export interface AgentSessionStore {
  saveSession(session: StoredAgentSession): Promise<void>;
  loadSession(sessionId: string): Promise<StoredAgentSession | undefined>;
  listSessions?(options?: ListAgentSessionsOptions): Promise<readonly StoredAgentSession[]>;
  deleteSession?(sessionId: string): Promise<boolean>;
  saveCheckpoint(sessionId: string, checkpoint: AgentTurnCheckpoint, options?: { readonly id?: string }): Promise<StoredAgentCheckpoint>;
  loadLatestCheckpoint(sessionId: string): Promise<StoredAgentCheckpoint | undefined>;
  listCheckpoints?(sessionId: string, options?: { readonly limit?: number }): Promise<readonly StoredAgentCheckpoint[]>;
  deleteCheckpoints?(sessionId: string): Promise<number>;
  /** Build an `onStepCheckpoint` callback compatible with `runAgentTurn` and `createDurableAgentWorkflow`. */
  stepCheckpointHandler?(sessionId: string): (checkpoint: AgentTurnCheckpoint) => Promise<void>;
  close?(): Promise<void>;
}

export interface PostgresAgentSessionStore extends AgentSessionStore {
  listSessions(options?: ListAgentSessionsOptions): Promise<readonly StoredAgentSession[]>;
  deleteSession(sessionId: string): Promise<boolean>;
  listCheckpoints(sessionId: string, options?: { readonly limit?: number }): Promise<readonly StoredAgentCheckpoint[]>;
  deleteCheckpoints(sessionId: string): Promise<number>;
  /** Build an `onStepCheckpoint` callback compatible with `runAgentTurn` and `createDurableAgentWorkflow`. */
  stepCheckpointHandler(sessionId: string): (checkpoint: AgentTurnCheckpoint) => Promise<void>;
  close(): Promise<void>;
}

interface PgClientLike extends PostgresAgentQueryable {
  connect(): Promise<void>;
  end(): Promise<void>;
}

interface PgPoolLike extends PostgresAgentQueryable {
  end(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): void;
}

export function isPostgresUrl(value: string | undefined): value is string {
  return typeof value === 'string' && /^postgres(?:ql)?:\/\//i.test(value.trim());
}

function assertPostgresUrl(url: string): string {
  const trimmed = url.trim();
  if (!isPostgresUrl(trimmed)) {
    throw new Error('PostgreSQL agent store requires a postgres:// or postgresql:// connection URL.');
  }
  return trimmed;
}

function connectionSettings(url: string): Record<string, unknown> {
  return {
    ...pgConnectionOptions(url),
    connectionTimeoutMillis: 5_000,
    application_name: 'mistri-agent-store',
    query_timeout: 15_000,
  };
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (raw instanceof Date) return raw.toISOString();
  if (typeof raw === 'string' && raw.trim()) return raw;
  return undefined;
}

function normalizeMode(raw: unknown): PermissionMode {
  return raw === 'plan' || raw === 'ask' || raw === 'auto' ? raw : 'ask';
}

function sessionFromRow(row: Record<string, unknown>): StoredAgentSession {
  const history = parseJsonValue<unknown>(row.history, []);
  const configValues = parseJsonValue<Record<string, string>>(row.config_values, {});
  const metadata = parseJsonValue<Record<string, unknown>>(row.metadata, {});
  const createdAt = normalizeIsoTimestamp(row.created_at);
  const updatedAt = normalizeIsoTimestamp(row.updated_at);
  return {
    id: String(row.id),
    cwd: typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd : process.cwd(),
    mode: normalizeMode(row.mode),
    history: Array.isArray(history) ? (history as ModelMessage[]) : [],
    configValues: configValues && typeof configValues === 'object' ? configValues : {},
    ...(typeof row.agent_id === 'string' && row.agent_id ? { agentId: row.agent_id } : {}),
    ...(typeof row.tenant_id === 'string' && row.tenant_id ? { tenantId: row.tenant_id } : {}),
    ...(metadata && typeof metadata === 'object' && Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function checkpointFromRow(row: Record<string, unknown>): StoredAgentCheckpoint {
  const checkpoint = parseJsonValue<AgentTurnCheckpoint>(row.checkpoint, {} as AgentTurnCheckpoint);
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    agentId: String(row.agent_id),
    stepIndex: Number(row.step_index ?? 0),
    checkpoint,
    createdAt: normalizeIsoTimestamp(row.created_at) ?? new Date().toISOString(),
  };
}

/**
 * Provision `mistri.agent_sessions` and `mistri.agent_checkpoints` cleanly and idempotently.
 * Accepts either a PostgreSQL connection URL (`postgres://...`) or an already-connected `pg` client/pool.
 */
export async function provisionPostgresAgentStore(target: string | PostgresAgentQueryable): Promise<void> {
  if (typeof target !== 'string') {
    for (const ddl of POSTGRES_AGENT_STORE_DDL) {
      await target.query(ddl);
    }
    return;
  }
  const url = assertPostgresUrl(target);
  const moduleName = 'pg';
  const pg = (await import(moduleName)) as { Client: new (options: unknown) => PgClientLike };
  const client = new pg.Client(connectionSettings(url));
  await client.connect();
  try {
    await client.query('BEGIN');
    try {
      for (const ddl of POSTGRES_AGENT_STORE_DDL) {
        await client.query(ddl);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end();
  }
}

/**
 * Create a durable PostgreSQL-backed agent session and step-checkpoint store over any `pg` Pool/Client.
 */
export function createPostgresAgentSessionStore(pool: PostgresAgentQueryable): PostgresAgentSessionStore {
  const store: PostgresAgentSessionStore = {
    async saveSession(session) {
      if (!session.id?.trim()) throw new Error('saveSession requires a non-empty session id.');
      const trimmedHistory = session.history.slice(-MAX_SESSION_HISTORY);
      await pool.query(
        `INSERT INTO ${SESSIONS_TABLE}
          (id, cwd, mode, history, config_values, agent_id, tenant_id, metadata, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET
           cwd = EXCLUDED.cwd,
           mode = EXCLUDED.mode,
           history = EXCLUDED.history,
           config_values = EXCLUDED.config_values,
           agent_id = COALESCE(EXCLUDED.agent_id, ${SESSIONS_TABLE}.agent_id),
           tenant_id = COALESCE(EXCLUDED.tenant_id, ${SESSIONS_TABLE}.tenant_id),
           metadata = EXCLUDED.metadata,
           updated_at = now()`,
        [
          session.id,
          session.cwd,
          normalizeMode(session.mode),
          JSON.stringify(trimmedHistory),
          JSON.stringify(session.configValues ?? {}),
          session.agentId ?? null,
          session.tenantId ?? null,
          JSON.stringify(session.metadata ?? {}),
        ],
      );
    },

    async loadSession(sessionId) {
      if (!sessionId?.trim()) return undefined;
      const result = await pool.query(
        `SELECT id, cwd, mode, history, config_values, agent_id, tenant_id, metadata, created_at, updated_at
         FROM ${SESSIONS_TABLE}
         WHERE id = $1`,
        [sessionId],
      );
      const row = result.rows[0];
      return row ? sessionFromRow(row) : undefined;
    },

    async listSessions(options = {}) {
      const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 50)));
      const offset = Math.max(0, Math.floor(options.offset ?? 0));
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (options.tenantId !== undefined) {
        values.push(options.tenantId);
        clauses.push(`tenant_id = $${values.length}`);
      }
      if (options.agentId !== undefined) {
        values.push(options.agentId);
        clauses.push(`agent_id = $${values.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      values.push(limit, offset);
      const result = await pool.query(
        `SELECT id, cwd, mode, history, config_values, agent_id, tenant_id, metadata, created_at, updated_at
         FROM ${SESSIONS_TABLE}
         ${where}
         ORDER BY updated_at DESC
         LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      );
      return result.rows.map(sessionFromRow);
    },

    async deleteSession(sessionId) {
      if (!sessionId?.trim()) return false;
      await pool.query(`DELETE FROM ${CHECKPOINTS_TABLE} WHERE session_id = $1`, [sessionId]);
      const result = await pool.query(`DELETE FROM ${SESSIONS_TABLE} WHERE id = $1`, [sessionId]);
      return (result.rowCount ?? result.rows.length) > 0;
    },

    async saveCheckpoint(sessionId, checkpoint, options) {
      if (!sessionId?.trim()) throw new Error('saveCheckpoint requires a non-empty sessionId.');
      const id = options?.id?.trim() || `cp_${randomUUID().slice(0, 12)}`;
      const stepIndex = Number.isFinite(checkpoint.modelSteps) ? Math.max(0, Math.floor(checkpoint.modelSteps)) : 0;
      const createdAt = new Date().toISOString();
      const result = await pool.query(
        `INSERT INTO ${CHECKPOINTS_TABLE}
          (id, session_id, agent_id, step_index, checkpoint, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
         ON CONFLICT (id) DO UPDATE SET
           step_index = EXCLUDED.step_index,
           checkpoint = EXCLUDED.checkpoint
         RETURNING id, session_id, agent_id, step_index, checkpoint, created_at`,
        [id, sessionId, checkpoint.agentId, stepIndex, JSON.stringify(checkpoint), createdAt],
      );
      const row = result.rows[0];
      if (row) return checkpointFromRow(row);
      return { id, sessionId, agentId: checkpoint.agentId, stepIndex, checkpoint, createdAt };
    },

    async loadLatestCheckpoint(sessionId) {
      if (!sessionId?.trim()) return undefined;
      const result = await pool.query(
        `SELECT id, session_id, agent_id, step_index, checkpoint, created_at
         FROM ${CHECKPOINTS_TABLE}
         WHERE session_id = $1
         ORDER BY step_index DESC, created_at DESC
         LIMIT 1`,
        [sessionId],
      );
      const row = result.rows[0];
      return row ? checkpointFromRow(row) : undefined;
    },

    async listCheckpoints(sessionId, options = {}) {
      if (!sessionId?.trim()) return [];
      const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
      const result = await pool.query(
        `SELECT id, session_id, agent_id, step_index, checkpoint, created_at
         FROM ${CHECKPOINTS_TABLE}
         WHERE session_id = $1
         ORDER BY step_index ASC, created_at ASC
         LIMIT $2`,
        [sessionId, limit],
      );
      return result.rows.map(checkpointFromRow);
    },

    async deleteCheckpoints(sessionId) {
      if (!sessionId?.trim()) return 0;
      const result = await pool.query(`DELETE FROM ${CHECKPOINTS_TABLE} WHERE session_id = $1`, [sessionId]);
      return result.rowCount ?? 0;
    },

    stepCheckpointHandler(sessionId) {
      return async (checkpoint) => {
        await store.saveCheckpoint(sessionId, checkpoint);
      };
    },

    async close() {
      await pool.end?.();
    },
  };
  return store;
}

export interface OpenAgentSessionStoreOptions {
  /** Provision `mistri.agent_sessions` and `mistri.agent_checkpoints` if missing. Defaults to `true` in `openAgentSessionStoreFromUrl`. */
  readonly provision?: boolean;
  /** Maximum PostgreSQL pool connections (1..32, default 4). */
  readonly maxConnections?: number;
}

/**
 * Open a bounded `pg.Pool` for a PostgreSQL connection URL, optionally provisioning
 * `mistri.agent_sessions` and `mistri.agent_checkpoints`, and return a ready store.
 */
export async function openPostgresAgentSessionStore(
  url: string,
  options: OpenAgentSessionStoreOptions = {},
): Promise<PostgresAgentSessionStore> {
  const cleanUrl = assertPostgresUrl(url);
  if (options.maxConnections !== undefined && (!Number.isFinite(options.maxConnections) || options.maxConnections < 1)) {
    throw new Error('PostgreSQL agent store maxConnections must be a positive finite number.');
  }
  if (options.provision) {
    await provisionPostgresAgentStore(cleanUrl);
  }
  const moduleName = 'pg';
  const pg = (await import(moduleName)) as { Pool: new (opts: unknown) => PgPoolLike };
  const pool = new pg.Pool({
    ...connectionSettings(cleanUrl),
    max: Math.max(1, Math.min(32, Math.floor(options.maxConnections ?? DEFAULT_POOL_MAX))),
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });
  pool.on?.('error', () => undefined);
  const inner = createPostgresAgentSessionStore(pool);
  let closed = false;
  return {
    ...inner,
    async close() {
      if (closed) return;
      closed = true;
      await inner.close();
    },
  };
}

/**
 * Ergonomic URL opener for durable agent session stores: validates the `postgres://` or
 * `postgresql://` URL, idempotently provisions schema tables by default (`provision: true`),
 * and returns a store with an idempotent `close()` lifecycle.
 */
export async function openAgentSessionStoreFromUrl(
  url: string,
  options: OpenAgentSessionStoreOptions = {},
): Promise<PostgresAgentSessionStore> {
  return openPostgresAgentSessionStore(url, {
    provision: options.provision ?? true,
    ...(options.maxConnections !== undefined ? { maxConnections: options.maxConnections } : {}),
  });
}

interface ResolveAgentSessionStoreOptions extends OpenAgentSessionStoreOptions {
  readonly sessionStore?: AgentSessionStore;
  readonly sessionStoreUrl?: string;
  /** Optional opener override for tests or custom connection factories. */
  readonly openFromUrl?: (url: string, options?: OpenAgentSessionStoreOptions) => Promise<AgentSessionStore>;
}

interface ResolvedAgentSessionStore {
  readonly store: AgentSessionStore;
  /** True when opened from `sessionStoreUrl` and therefore owned by the caller's `close()`. */
  readonly owned: boolean;
  /** Closes the underlying pool ONLY when `owned === true`; safe to call multiple times. */
  close(): Promise<void>;
}

/**
 * Resolve either a caller-supplied `sessionStore` or a `sessionStoreUrl` into a unified
 * lifecycle handle. Caller-supplied stores are never closed by the returned `close()`.
 */
export async function resolveAgentSessionStore(options: ResolveAgentSessionStoreOptions): Promise<ResolvedAgentSessionStore | undefined> {
  if (options.sessionStore) {
    return {
      store: options.sessionStore,
      owned: false,
      async close() {
        // Caller-owned store; do not close.
      },
    };
  }
  if (options.sessionStoreUrl === undefined) return undefined;
  const cleanUrl = assertPostgresUrl(options.sessionStoreUrl);
  const opener = options.openFromUrl ?? openAgentSessionStoreFromUrl;
  const store = await opener(cleanUrl, {
    provision: options.provision ?? true,
    ...(options.maxConnections !== undefined ? { maxConnections: options.maxConnections } : {}),
  });
  let closed = false;
  return {
    store,
    owned: true,
    async close() {
      if (closed) return;
      closed = true;
      await store.close?.();
    },
  };
}

/**
 * In-memory reference implementation of `PostgresAgentSessionStore` / `AgentSessionStore`,
 * preserving full session history & checkpoint ordering semantics for tests and local runs.
 */
export function createMemoryAgentSessionStore(): PostgresAgentSessionStore {
  const sessions = new Map<string, StoredAgentSession>();
  const checkpoints = new Map<string, StoredAgentCheckpoint[]>();
  const store: PostgresAgentSessionStore = {
    async saveSession(session) {
      if (!session.id?.trim()) throw new Error('saveSession requires a non-empty session id.');
      const now = new Date().toISOString();
      const prev = sessions.get(session.id);
      sessions.set(session.id, {
        id: session.id,
        cwd: session.cwd,
        mode: normalizeMode(session.mode),
        history: session.history.slice(-MAX_SESSION_HISTORY).map((m) => structuredClone(m)),
        configValues: { ...(session.configValues ?? {}) },
        ...((session.agentId ?? prev?.agentId) ? { agentId: session.agentId ?? prev?.agentId } : {}),
        ...((session.tenantId ?? prev?.tenantId) ? { tenantId: session.tenantId ?? prev?.tenantId } : {}),
        ...(session.metadata && Object.keys(session.metadata).length > 0 ? { metadata: structuredClone(session.metadata) } : {}),
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      });
    },
    async loadSession(sessionId) {
      if (!sessionId?.trim()) return undefined;
      const found = sessions.get(sessionId);
      return found ? structuredClone(found) : undefined;
    },
    async listSessions(options = {}) {
      const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 50)));
      const offset = Math.max(0, Math.floor(options.offset ?? 0));
      let items = [...sessions.values()];
      if (options.tenantId !== undefined) items = items.filter((s) => s.tenantId === options.tenantId);
      if (options.agentId !== undefined) items = items.filter((s) => s.agentId === options.agentId);
      items.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
      return items.slice(offset, offset + limit).map((s) => structuredClone(s));
    },
    async deleteSession(sessionId) {
      if (!sessionId?.trim()) return false;
      checkpoints.delete(sessionId);
      return sessions.delete(sessionId);
    },
    async saveCheckpoint(sessionId, checkpoint, options) {
      if (!sessionId?.trim()) throw new Error('saveCheckpoint requires a non-empty sessionId.');
      const id = options?.id?.trim() || `cp_${randomUUID().slice(0, 12)}`;
      const stepIndex = Number.isFinite(checkpoint.modelSteps) ? Math.max(0, Math.floor(checkpoint.modelSteps)) : 0;
      const createdAt = new Date().toISOString();
      const record: StoredAgentCheckpoint = {
        id,
        sessionId,
        agentId: checkpoint.agentId,
        stepIndex,
        checkpoint: structuredClone(checkpoint),
        createdAt,
      };
      const list = checkpoints.get(sessionId) ?? [];
      const idx = list.findIndex((c) => c.id === id);
      if (idx >= 0) list[idx] = record;
      else list.push(record);
      checkpoints.set(sessionId, list);
      return structuredClone(record);
    },
    async loadLatestCheckpoint(sessionId) {
      if (!sessionId?.trim()) return undefined;
      const list = checkpoints.get(sessionId);
      if (!list?.length) return undefined;
      const sorted = [...list].sort((a, b) => b.stepIndex - a.stepIndex || b.createdAt.localeCompare(a.createdAt));
      return structuredClone(sorted[0]!);
    },
    async listCheckpoints(sessionId, options = {}) {
      if (!sessionId?.trim()) return [];
      const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
      const list = checkpoints.get(sessionId) ?? [];
      return [...list]
        .sort((a, b) => a.stepIndex - b.stepIndex || a.createdAt.localeCompare(b.createdAt))
        .slice(0, limit)
        .map((c) => structuredClone(c));
    },
    async deleteCheckpoints(sessionId) {
      if (!sessionId?.trim()) return 0;
      const count = checkpoints.get(sessionId)?.length ?? 0;
      checkpoints.delete(sessionId);
      return count;
    },
    stepCheckpointHandler(sessionId) {
      return async (checkpoint) => {
        await store.saveCheckpoint(sessionId, checkpoint);
      };
    },
    async close() {
      // No external resources.
    },
  };
  return store;
}
