/**
 * Persistent SQLite, PostgreSQL, and in-memory ACP session stores with turn-level
 * history replay (prompts, assistant text, tool calls, file diffs, token/cost usage)
 * and atomic session forking from any historical turn index.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AcpDiffEntry, AcpStopReason, AcpToolCallRecord } from './types.js';

export type PersistedAcpSessionStatus = 'active' | 'paused' | 'completed' | 'failed' | 'archived';

export interface PersistedAcpUsage {
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly costUsd?: number;
}

export interface PersistedAcpTurn {
  readonly id: string;
  readonly sessionId: string;
  /** Zero-based monotonically increasing turn index within the session. */
  readonly turnIndex: number;
  readonly prompt: string;
  readonly assistantText: string;
  readonly stopReason?: AcpStopReason;
  readonly toolCalls: readonly AcpToolCallRecord[];
  readonly diffs: readonly AcpDiffEntry[];
  readonly usage?: PersistedAcpUsage;
  readonly createdAt: string;
  readonly completedAt?: string;
}

export interface PersistedAcpSession {
  readonly id: string;
  readonly title: string;
  readonly agentId: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly branch?: string;
  readonly status: PersistedAcpSessionStatus;
  readonly tenantId?: string;
  readonly actorId?: string;
  /** Set when this session was forked from an earlier session turn. */
  readonly parentSessionId?: string;
  readonly forkedFromTurnIndex?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AppendAcpTurnInput {
  readonly id?: string;
  readonly prompt: string;
  readonly assistantText: string;
  readonly stopReason?: AcpStopReason;
  readonly toolCalls?: readonly AcpToolCallRecord[];
  readonly diffs?: readonly AcpDiffEntry[];
  readonly usage?: PersistedAcpUsage;
  readonly createdAt?: string;
  readonly completedAt?: string;
}

export interface SaveAcpSessionInput {
  readonly id?: string;
  readonly title: string;
  readonly agentId: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly branch?: string;
  readonly status?: PersistedAcpSessionStatus;
  readonly tenantId?: string;
  readonly actorId?: string;
  readonly parentSessionId?: string;
  readonly forkedFromTurnIndex?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ListAcpSessionsOptions {
  readonly tenantId?: string;
  readonly actorId?: string;
  readonly status?: PersistedAcpSessionStatus;
  readonly limit?: number;
}

export interface ForkAcpSessionOptions {
  readonly newSessionId?: string;
  readonly title?: string;
  readonly branch?: string;
  /** Inclusive 0-based turn index to fork through (defaults to latest turn; pass `-1` for an empty fork). */
  readonly upToTurnIndex?: number;
}

export interface AcpSessionReplayBundle {
  readonly session: PersistedAcpSession;
  readonly turns: readonly PersistedAcpTurn[];
  readonly toolCalls: readonly AcpToolCallRecord[];
  readonly diffs: readonly AcpDiffEntry[];
  readonly totalTokensIn: number;
  readonly totalTokensOut: number;
  readonly totalCostUsd: number;
}

export interface AcpSessionStore {
  saveSession(input: SaveAcpSessionInput): Promise<PersistedAcpSession>;
  updateSessionStatus(sessionId: string, status: PersistedAcpSessionStatus): Promise<PersistedAcpSession | null>;
  getSession(sessionId: string): Promise<PersistedAcpSession | null>;
  listSessions(options?: ListAcpSessionsOptions): Promise<readonly PersistedAcpSession[]>;
  deleteSession(sessionId: string): Promise<boolean>;
  appendTurn(sessionId: string, turn: AppendAcpTurnInput): Promise<PersistedAcpTurn>;
  getTurns(sessionId: string, upToTurnIndex?: number): Promise<readonly PersistedAcpTurn[]>;
  forkSession(sourceSessionId: string, options?: ForkAcpSessionOptions): Promise<AcpSessionReplayBundle>;
  replaySession(sessionId: string, upToTurnIndex?: number): Promise<AcpSessionReplayBundle | null>;
  close?(): Promise<void> | void;
}

/** Minimal PostgreSQL queryable contract (matches `pg.Pool`, `pg.Client`, or a custom wrapper). */
export interface PostgresQueryable {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: readonly Row[]; readonly rowCount?: number | null }>;
  /** Optional pool checkout hook enabling explicit `BEGIN` / `COMMIT` / `ROLLBACK` transactions. */
  connect?(): Promise<PostgresQueryable & { release(): void }>;
}

function summarizeReplay(session: PersistedAcpSession, turns: readonly PersistedAcpTurn[]): AcpSessionReplayBundle {
  const toolCalls: AcpToolCallRecord[] = [];
  const diffs: AcpDiffEntry[] = [];
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let totalCostUsd = 0;
  for (const turn of turns) {
    toolCalls.push(...turn.toolCalls);
    diffs.push(...turn.diffs);
    if (turn.usage) {
      totalTokensIn += turn.usage.tokensIn;
      totalTokensOut += turn.usage.tokensOut;
      totalCostUsd += turn.usage.costUsd ?? 0;
    }
  }
  return Object.freeze({
    session,
    turns: Object.freeze([...turns]),
    toolCalls: Object.freeze(toolCalls),
    diffs: Object.freeze(diffs),
    totalTokensIn,
    totalTokensOut,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
  });
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Create an ephemeral in-memory ACP session store (useful for unit tests and stateless hosts). */
export function createMemoryAcpSessionStore(): AcpSessionStore {
  const sessions = new Map<string, PersistedAcpSession>();
  const turnsBySession = new Map<string, PersistedAcpTurn[]>();

  return {
    async saveSession(input) {
      const now = new Date().toISOString();
      const id = input.id?.trim() || `acp_${randomUUID()}`;
      const existing = sessions.get(id);
      const record: PersistedAcpSession = Object.freeze({
        id,
        title: input.title,
        agentId: input.agentId,
        ...(input.model !== undefined ? { model: input.model } : existing?.model !== undefined ? { model: existing.model } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : existing?.cwd !== undefined ? { cwd: existing.cwd } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : existing?.branch !== undefined ? { branch: existing.branch } : {}),
        status: input.status ?? existing?.status ?? 'active',
        ...(input.tenantId !== undefined
          ? { tenantId: input.tenantId }
          : existing?.tenantId !== undefined
            ? { tenantId: existing.tenantId }
            : {}),
        ...(input.actorId !== undefined
          ? { actorId: input.actorId }
          : existing?.actorId !== undefined
            ? { actorId: existing.actorId }
            : {}),
        ...(input.parentSessionId !== undefined
          ? { parentSessionId: input.parentSessionId }
          : existing?.parentSessionId !== undefined
            ? { parentSessionId: existing.parentSessionId }
            : {}),
        ...(input.forkedFromTurnIndex !== undefined
          ? { forkedFromTurnIndex: input.forkedFromTurnIndex }
          : existing?.forkedFromTurnIndex !== undefined
            ? { forkedFromTurnIndex: existing.forkedFromTurnIndex }
            : {}),
        ...(input.metadata !== undefined
          ? { metadata: Object.freeze({ ...input.metadata }) }
          : existing?.metadata
            ? { metadata: existing.metadata }
            : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      sessions.set(id, record);
      if (!turnsBySession.has(id)) turnsBySession.set(id, []);
      return record;
    },
    async updateSessionStatus(sessionId, status) {
      const existing = sessions.get(sessionId);
      if (!existing) return null;
      const updated: PersistedAcpSession = Object.freeze({ ...existing, status, updatedAt: new Date().toISOString() });
      sessions.set(sessionId, updated);
      return updated;
    },
    async getSession(sessionId) {
      return sessions.get(sessionId) ?? null;
    },
    async listSessions(options = {}) {
      let rows = [...sessions.values()];
      if (options.tenantId !== undefined) rows = rows.filter((s) => s.tenantId === options.tenantId);
      if (options.actorId !== undefined) rows = rows.filter((s) => s.actorId === options.actorId);
      if (options.status !== undefined) rows = rows.filter((s) => s.status === options.status);
      rows.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
      return Object.freeze(options.limit !== undefined ? rows.slice(0, options.limit) : rows);
    },
    async deleteSession(sessionId) {
      turnsBySession.delete(sessionId);
      return sessions.delete(sessionId);
    },
    async appendTurn(sessionId, input) {
      const existing = sessions.get(sessionId);
      if (!existing) throw new Error(`ACP session "${sessionId}" does not exist.`);
      const list = turnsBySession.get(sessionId) ?? [];
      const turnIndex = list.length;
      const now = new Date().toISOString();
      const turn: PersistedAcpTurn = Object.freeze({
        id: input.id?.trim() || `turn_${randomUUID()}`,
        sessionId,
        turnIndex,
        prompt: input.prompt,
        assistantText: input.assistantText,
        ...(input.stopReason ? { stopReason: input.stopReason } : {}),
        toolCalls: Object.freeze([...(input.toolCalls ?? [])]),
        diffs: Object.freeze([...(input.diffs ?? [])]),
        ...(input.usage ? { usage: Object.freeze({ ...input.usage }) } : {}),
        createdAt: input.createdAt ?? now,
        ...(input.completedAt ? { completedAt: input.completedAt } : {}),
      });
      list.push(turn);
      turnsBySession.set(sessionId, list);
      sessions.set(sessionId, Object.freeze({ ...existing, updatedAt: now }));
      return turn;
    },
    async getTurns(sessionId, upToTurnIndex) {
      const list = turnsBySession.get(sessionId) ?? [];
      const sliced = upToTurnIndex === undefined ? list : list.filter((t) => t.turnIndex <= upToTurnIndex);
      return Object.freeze([...sliced]);
    },
    async forkSession(sourceSessionId, options = {}) {
      const source = sessions.get(sourceSessionId);
      if (!source) throw new Error(`Cannot fork unknown ACP session "${sourceSessionId}".`);
      const sourceTurns = turnsBySession.get(sourceSessionId) ?? [];
      const maxIndex = sourceTurns.length - 1;
      const cutoff = options.upToTurnIndex === undefined ? maxIndex : options.upToTurnIndex;
      if (cutoff < -1 || cutoff > maxIndex) {
        throw new Error(`Invalid fork turn index ${cutoff} for session "${sourceSessionId}" (max ${maxIndex}).`);
      }
      const forked = await this.saveSession({
        id: options.newSessionId,
        title: options.title ?? `${source.title} (fork)`,
        agentId: source.agentId,
        model: source.model,
        cwd: source.cwd,
        branch: options.branch ?? source.branch,
        status: 'active',
        tenantId: source.tenantId,
        actorId: source.actorId,
        parentSessionId: source.id,
        forkedFromTurnIndex: cutoff,
        metadata: source.metadata,
      });
      const copied: PersistedAcpTurn[] = [];
      for (const turn of sourceTurns) {
        if (turn.turnIndex > cutoff) break;
        const cloned = await this.appendTurn(forked.id, {
          prompt: turn.prompt,
          assistantText: turn.assistantText,
          stopReason: turn.stopReason,
          toolCalls: turn.toolCalls,
          diffs: turn.diffs,
          usage: turn.usage,
          createdAt: turn.createdAt,
          completedAt: turn.completedAt,
        });
        copied.push(cloned);
      }
      return summarizeReplay(forked, copied);
    },
    async replaySession(sessionId, upToTurnIndex) {
      const session = await this.getSession(sessionId);
      if (!session) return null;
      const turns = await this.getTurns(sessionId, upToTurnIndex);
      return summarizeReplay(session, turns);
    },
  };
}

function hydrateSessionRow(row: Record<string, unknown>): PersistedAcpSession {
  return Object.freeze({
    id: String(row.id),
    title: String(row.title),
    agentId: String(row.agent_id),
    ...(row.model != null ? { model: String(row.model) } : {}),
    ...(row.cwd != null ? { cwd: String(row.cwd) } : {}),
    ...(row.branch != null ? { branch: String(row.branch) } : {}),
    status: String(row.status) as PersistedAcpSessionStatus,
    ...(row.tenant_id != null ? { tenantId: String(row.tenant_id) } : {}),
    ...(row.actor_id != null ? { actorId: String(row.actor_id) } : {}),
    ...(row.parent_session_id != null ? { parentSessionId: String(row.parent_session_id) } : {}),
    ...(row.forked_from_turn_index != null ? { forkedFromTurnIndex: Number(row.forked_from_turn_index) } : {}),
    ...(row.metadata_json != null ? { metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

function hydrateTurnRow(row: Record<string, unknown>): PersistedAcpTurn {
  const usage = row.usage_json != null ? parseJson<PersistedAcpUsage | undefined>(row.usage_json, undefined) : undefined;
  return Object.freeze({
    id: String(row.id),
    sessionId: String(row.session_id),
    turnIndex: Number(row.turn_index),
    prompt: String(row.prompt),
    assistantText: String(row.assistant_text),
    ...(row.stop_reason != null ? { stopReason: String(row.stop_reason) as AcpStopReason } : {}),
    toolCalls: Object.freeze(parseJson<AcpToolCallRecord[]>(row.tool_calls_json, [])),
    diffs: Object.freeze(parseJson<AcpDiffEntry[]>(row.diffs_json, [])),
    ...(usage ? { usage: Object.freeze(usage) } : {}),
    createdAt: String(row.created_at),
    ...(row.completed_at != null ? { completedAt: String(row.completed_at) } : {}),
  });
}

/** Create a durable SQLite-backed ACP session store using Node's built-in `node:sqlite` (lazily imported on first use). */
export function createSqliteAcpSessionStore(path = ':memory:'): AcpSessionStore {
  let dbPromise: Promise<DatabaseSync> | null = null;

  const getDb = (): Promise<DatabaseSync> => {
    if (!dbPromise) {
      dbPromise = (async () => {
        const { DatabaseSync: DatabaseSyncCtor } = await import('node:sqlite');
        const db = new DatabaseSyncCtor(path);
        db.exec('PRAGMA busy_timeout = 5000;');
        if (path !== ':memory:') {
          db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
        }
        db.exec(`
          PRAGMA foreign_keys = ON;
          CREATE TABLE IF NOT EXISTS _mistri_acp_sessions (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            model TEXT,
            cwd TEXT,
            branch TEXT,
            status TEXT NOT NULL DEFAULT 'active',
            tenant_id TEXT,
            actor_id TEXT,
            parent_session_id TEXT,
            forked_from_turn_index INTEGER,
            metadata_json TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_mistri_acp_sessions_updated ON _mistri_acp_sessions (updated_at DESC);
          CREATE INDEX IF NOT EXISTS idx_mistri_acp_sessions_tenant ON _mistri_acp_sessions (tenant_id, updated_at DESC);
          CREATE TABLE IF NOT EXISTS _mistri_acp_turns (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES _mistri_acp_sessions(id) ON DELETE CASCADE,
            turn_index INTEGER NOT NULL,
            prompt TEXT NOT NULL,
            assistant_text TEXT NOT NULL,
            stop_reason TEXT,
            tool_calls_json TEXT NOT NULL DEFAULT '[]',
            diffs_json TEXT NOT NULL DEFAULT '[]',
            usage_json TEXT,
            created_at TEXT NOT NULL,
            completed_at TEXT,
            UNIQUE(session_id, turn_index)
          );
          CREATE INDEX IF NOT EXISTS idx_mistri_acp_turns_session ON _mistri_acp_turns (session_id, turn_index ASC);
        `);
        return db;
      })();
    }
    return dbPromise;
  };

  const getSessionSync = (db: DatabaseSync, id: string): PersistedAcpSession | null => {
    const row = db.prepare('SELECT * FROM _mistri_acp_sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? hydrateSessionRow(row) : null;
  };

  const getTurnsSync = (db: DatabaseSync, sessionId: string, upToTurnIndex?: number): readonly PersistedAcpTurn[] => {
    const rows =
      upToTurnIndex === undefined
        ? (db.prepare('SELECT * FROM _mistri_acp_turns WHERE session_id = ? ORDER BY turn_index ASC').all(sessionId) as Record<
            string,
            unknown
          >[])
        : (db
            .prepare('SELECT * FROM _mistri_acp_turns WHERE session_id = ? AND turn_index <= ? ORDER BY turn_index ASC')
            .all(sessionId, upToTurnIndex) as Record<string, unknown>[]);
    return Object.freeze(rows.map(hydrateTurnRow));
  };

  return {
    async saveSession(input) {
      const db = await getDb();
      const now = new Date().toISOString();
      const id = input.id?.trim() || `acp_${randomUUID()}`;
      const existing = getSessionSync(db, id);
      db.prepare(
        `INSERT INTO _mistri_acp_sessions
          (id, title, agent_id, model, cwd, branch, status, tenant_id, actor_id, parent_session_id, forked_from_turn_index, metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          agent_id = excluded.agent_id,
          model = COALESCE(excluded.model, _mistri_acp_sessions.model),
          cwd = COALESCE(excluded.cwd, _mistri_acp_sessions.cwd),
          branch = COALESCE(excluded.branch, _mistri_acp_sessions.branch),
          status = excluded.status,
          tenant_id = COALESCE(excluded.tenant_id, _mistri_acp_sessions.tenant_id),
          actor_id = COALESCE(excluded.actor_id, _mistri_acp_sessions.actor_id),
          metadata_json = COALESCE(excluded.metadata_json, _mistri_acp_sessions.metadata_json),
          updated_at = excluded.updated_at`,
      ).run(
        id,
        input.title,
        input.agentId,
        input.model ?? existing?.model ?? null,
        input.cwd ?? existing?.cwd ?? null,
        input.branch ?? existing?.branch ?? null,
        input.status ?? existing?.status ?? 'active',
        input.tenantId ?? existing?.tenantId ?? null,
        input.actorId ?? existing?.actorId ?? null,
        input.parentSessionId ?? existing?.parentSessionId ?? null,
        input.forkedFromTurnIndex ?? existing?.forkedFromTurnIndex ?? null,
        input.metadata !== undefined ? JSON.stringify(input.metadata) : existing?.metadata ? JSON.stringify(existing.metadata) : null,
        existing?.createdAt ?? now,
        now,
      );
      return getSessionSync(db, id)!;
    },
    async updateSessionStatus(sessionId, status) {
      const db = await getDb();
      const now = new Date().toISOString();
      const res = db.prepare('UPDATE _mistri_acp_sessions SET status = ?, updated_at = ? WHERE id = ?').run(status, now, sessionId);
      if (res.changes === 0) return null;
      return getSessionSync(db, sessionId);
    },
    async getSession(sessionId) {
      const db = await getDb();
      return getSessionSync(db, sessionId);
    },
    async listSessions(options = {}) {
      const db = await getDb();
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (options.tenantId !== undefined) {
        clauses.push('tenant_id = ?');
        params.push(options.tenantId);
      }
      if (options.actorId !== undefined) {
        clauses.push('actor_id = ?');
        params.push(options.actorId);
      }
      if (options.status !== undefined) {
        clauses.push('status = ?');
        params.push(options.status);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = options.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(options.limit))}` : '';
      const rows = db.prepare(`SELECT * FROM _mistri_acp_sessions ${where} ORDER BY updated_at DESC${limit}`).all(...params) as Record<
        string,
        unknown
      >[];
      return Object.freeze(rows.map(hydrateSessionRow));
    },
    async deleteSession(sessionId) {
      const db = await getDb();
      const res = db.prepare('DELETE FROM _mistri_acp_sessions WHERE id = ?').run(sessionId);
      return Number(res.changes) > 0;
    },
    async appendTurn(sessionId, input) {
      const db = await getDb();
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        const exists = db.prepare('SELECT 1 FROM _mistri_acp_sessions WHERE id = ?').get(sessionId);
        if (!exists) throw new Error(`ACP session "${sessionId}" does not exist.`);
        const nextRow = db
          .prepare('SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_idx FROM _mistri_acp_turns WHERE session_id = ?')
          .get(sessionId) as { next_idx: number };
        const turnIndex = Number(nextRow.next_idx);
        const turnId = input.id?.trim() || `turn_${randomUUID()}`;
        db.prepare(
          `INSERT INTO _mistri_acp_turns
            (id, session_id, turn_index, prompt, assistant_text, stop_reason, tool_calls_json, diffs_json, usage_json, created_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          turnId,
          sessionId,
          turnIndex,
          input.prompt,
          input.assistantText,
          input.stopReason ?? null,
          JSON.stringify(input.toolCalls ?? []),
          JSON.stringify(input.diffs ?? []),
          input.usage ? JSON.stringify(input.usage) : null,
          input.createdAt ?? now,
          input.completedAt ?? null,
        );
        db.prepare('UPDATE _mistri_acp_sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
        db.exec('COMMIT');
        const inserted = db.prepare('SELECT * FROM _mistri_acp_turns WHERE id = ?').get(turnId) as Record<string, unknown>;
        return hydrateTurnRow(inserted);
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    async getTurns(sessionId, upToTurnIndex) {
      const db = await getDb();
      return getTurnsSync(db, sessionId, upToTurnIndex);
    },
    async forkSession(sourceSessionId, options = {}) {
      const db = await getDb();
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        const source = getSessionSync(db, sourceSessionId);
        if (!source) throw new Error(`Cannot fork unknown ACP session "${sourceSessionId}".`);
        const sourceTurns = getTurnsSync(db, sourceSessionId);
        const maxIndex = sourceTurns.length - 1;
        const cutoff = options.upToTurnIndex === undefined ? maxIndex : options.upToTurnIndex;
        if (cutoff < -1 || cutoff > maxIndex) {
          throw new Error(`Invalid fork turn index ${cutoff} for session "${sourceSessionId}" (max ${maxIndex}).`);
        }
        const newId = options.newSessionId?.trim() || `acp_${randomUUID()}`;
        db.prepare(
          `INSERT INTO _mistri_acp_sessions
            (id, title, agent_id, model, cwd, branch, status, tenant_id, actor_id, parent_session_id, forked_from_turn_index, metadata_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          newId,
          options.title ?? `${source.title} (fork)`,
          source.agentId,
          source.model ?? null,
          source.cwd ?? null,
          options.branch ?? source.branch ?? null,
          'active',
          source.tenantId ?? null,
          source.actorId ?? null,
          source.id,
          cutoff,
          source.metadata ? JSON.stringify(source.metadata) : null,
          now,
          now,
        );
        const insertTurn = db.prepare(
          `INSERT INTO _mistri_acp_turns
            (id, session_id, turn_index, prompt, assistant_text, stop_reason, tool_calls_json, diffs_json, usage_json, created_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const turn of sourceTurns) {
          if (turn.turnIndex > cutoff) break;
          insertTurn.run(
            `turn_${randomUUID()}`,
            newId,
            turn.turnIndex,
            turn.prompt,
            turn.assistantText,
            turn.stopReason ?? null,
            JSON.stringify(turn.toolCalls),
            JSON.stringify(turn.diffs),
            turn.usage ? JSON.stringify(turn.usage) : null,
            turn.createdAt,
            turn.completedAt ?? null,
          );
        }
        db.exec('COMMIT');
        const forked = getSessionSync(db, newId)!;
        const turns = getTurnsSync(db, newId);
        return summarizeReplay(forked, turns);
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    async replaySession(sessionId, upToTurnIndex) {
      const db = await getDb();
      const session = getSessionSync(db, sessionId);
      if (!session) return null;
      return summarizeReplay(session, getTurnsSync(db, sessionId, upToTurnIndex));
    },
    async close() {
      if (!dbPromise) return;
      const db = await dbPromise;
      db.close();
    },
  };
}

const PG_SCHEMA_IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** Create a PostgreSQL-backed ACP session store using any `pg.Pool`-compatible query interface. */
export async function createPostgresAcpSessionStore(
  pg: PostgresQueryable,
  options?: { readonly schema?: string },
): Promise<AcpSessionStore> {
  const schema = options?.schema ?? 'public';
  if (!PG_SCHEMA_IDENTIFIER_RE.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema name "${schema}" for ACP session store.`);
  }
  const sessionsTable = `"${schema}"."_mistri_acp_sessions"`;
  const turnsTable = `"${schema}"."_mistri_acp_turns"`;

  await pg.query(`
    CREATE TABLE IF NOT EXISTS ${sessionsTable} (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      model TEXT,
      cwd TEXT,
      branch TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      tenant_id TEXT,
      actor_id TEXT,
      parent_session_id TEXT,
      forked_from_turn_index INTEGER,
      metadata_json JSONB,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    )
  `);
  await pg.query(`
    CREATE TABLE IF NOT EXISTS ${turnsTable} (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES ${sessionsTable}(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL,
      prompt TEXT NOT NULL,
      assistant_text TEXT NOT NULL,
      stop_reason TEXT,
      tool_calls_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      diffs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      usage_json JSONB,
      created_at TIMESTAMPTZ NOT NULL,
      completed_at TIMESTAMPTZ,
      UNIQUE(session_id, turn_index)
    )
  `);

  await pg.query(`
    CREATE INDEX IF NOT EXISTS "idx_mistri_acp_sessions_updated" ON ${sessionsTable} (updated_at DESC)
  `);
  await pg.query(`
    CREATE INDEX IF NOT EXISTS "idx_mistri_acp_sessions_tenant" ON ${sessionsTable} (tenant_id, updated_at DESC)
  `);
  await pg.query(`
    CREATE INDEX IF NOT EXISTS "idx_mistri_acp_turns_session" ON ${turnsTable} (session_id, turn_index ASC)
  `);

  async function withPgTx<T>(fn: (runner: PostgresQueryable, inTx: boolean) => Promise<T>): Promise<T> {
    if (typeof pg.connect !== 'function') {
      return fn(pg, false);
    }
    const client = await pg.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client, true);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  const getSessionWith = async (runner: PostgresQueryable, sessionId: string, forUpdate = false): Promise<PersistedAcpSession | null> => {
    const suffix = forUpdate ? ' FOR UPDATE' : '';
    const res = await runner.query(`SELECT * FROM ${sessionsTable} WHERE id = $1${suffix}`, [sessionId]);
    return res.rows[0] ? hydrateSessionRow(res.rows[0]) : null;
  };
  const getSession = (sessionId: string) => getSessionWith(pg, sessionId, false);

  const getTurnsWith = async (
    runner: PostgresQueryable,
    sessionId: string,
    upToTurnIndex?: number,
  ): Promise<readonly PersistedAcpTurn[]> => {
    const res =
      upToTurnIndex === undefined
        ? await runner.query(`SELECT * FROM ${turnsTable} WHERE session_id = $1 ORDER BY turn_index ASC`, [sessionId])
        : await runner.query(`SELECT * FROM ${turnsTable} WHERE session_id = $1 AND turn_index <= $2 ORDER BY turn_index ASC`, [
            sessionId,
            upToTurnIndex,
          ]);
    return Object.freeze(res.rows.map(hydrateTurnRow));
  };
  const getTurns = (sessionId: string, upToTurnIndex?: number) => getTurnsWith(pg, sessionId, upToTurnIndex);

  const insertTurnWith = async (
    runner: PostgresQueryable,
    sessionId: string,
    turnIndex: number,
    input: AppendAcpTurnInput,
    now: string,
  ): Promise<PersistedAcpTurn> => {
    const turnId = input.id?.trim() || `turn_${randomUUID()}`;
    const res = await runner.query(
      `INSERT INTO ${turnsTable}
        (id, session_id, turn_index, prompt, assistant_text, stop_reason, tool_calls_json, diffs_json, usage_json, created_at, completed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11)
       RETURNING *`,
      [
        turnId,
        sessionId,
        turnIndex,
        input.prompt,
        input.assistantText,
        input.stopReason ?? null,
        JSON.stringify(input.toolCalls ?? []),
        JSON.stringify(input.diffs ?? []),
        input.usage ? JSON.stringify(input.usage) : null,
        input.createdAt ?? now,
        input.completedAt ?? null,
      ],
    );
    await runner.query(`UPDATE ${sessionsTable} SET updated_at = $1 WHERE id = $2`, [now, sessionId]);
    return hydrateTurnRow(res.rows[0]!);
  };

  const store: AcpSessionStore = {
    async saveSession(input) {
      const now = new Date().toISOString();
      const id = input.id?.trim() || `acp_${randomUUID()}`;
      const res = await pg.query(
        `INSERT INTO ${sessionsTable}
          (id, title, agent_id, model, cwd, branch, status, tenant_id, actor_id, parent_session_id, forked_from_turn_index, metadata_json, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)
         ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          agent_id = EXCLUDED.agent_id,
          model = COALESCE(EXCLUDED.model, ${sessionsTable}.model),
          cwd = COALESCE(EXCLUDED.cwd, ${sessionsTable}.cwd),
          branch = COALESCE(EXCLUDED.branch, ${sessionsTable}.branch),
          status = EXCLUDED.status,
          tenant_id = COALESCE(EXCLUDED.tenant_id, ${sessionsTable}.tenant_id),
          actor_id = COALESCE(EXCLUDED.actor_id, ${sessionsTable}.actor_id),
          metadata_json = COALESCE(EXCLUDED.metadata_json, ${sessionsTable}.metadata_json),
          updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          id,
          input.title,
          input.agentId,
          input.model ?? null,
          input.cwd ?? null,
          input.branch ?? null,
          input.status ?? 'active',
          input.tenantId ?? null,
          input.actorId ?? null,
          input.parentSessionId ?? null,
          input.forkedFromTurnIndex ?? null,
          input.metadata !== undefined ? JSON.stringify(input.metadata) : null,
          now,
          now,
        ],
      );
      return hydrateSessionRow(res.rows[0]!);
    },
    async updateSessionStatus(sessionId, status) {
      const now = new Date().toISOString();
      const res = await pg.query(`UPDATE ${sessionsTable} SET status = $1, updated_at = $2 WHERE id = $3 RETURNING *`, [
        status,
        now,
        sessionId,
      ]);
      return res.rows[0] ? hydrateSessionRow(res.rows[0]) : null;
    },
    getSession,
    async listSessions(options = {}) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (options.tenantId !== undefined) {
        params.push(options.tenantId);
        clauses.push(`tenant_id = $${params.length}`);
      }
      if (options.actorId !== undefined) {
        params.push(options.actorId);
        clauses.push(`actor_id = $${params.length}`);
      }
      if (options.status !== undefined) {
        params.push(options.status);
        clauses.push(`status = $${params.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      let limitClause = '';
      if (options.limit !== undefined) {
        params.push(Math.max(0, Math.floor(options.limit)));
        limitClause = ` LIMIT $${params.length}`;
      }
      const res = await pg.query(`SELECT * FROM ${sessionsTable} ${where} ORDER BY updated_at DESC${limitClause}`, params);
      return Object.freeze(res.rows.map(hydrateSessionRow));
    },
    async deleteSession(sessionId) {
      const res = await pg.query(`DELETE FROM ${sessionsTable} WHERE id = $1`, [sessionId]);
      return (res.rowCount ?? 0) > 0;
    },
    async appendTurn(sessionId, input) {
      const maxAttempts = 5;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          return await withPgTx(async (runner, inTx) => {
            const session = await getSessionWith(runner, sessionId, inTx);
            if (!session) throw new Error(`ACP session "${sessionId}" does not exist.`);
            const nextRes = await runner.query<{ next_idx: number }>(
              `SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_idx FROM ${turnsTable} WHERE session_id = $1`,
              [sessionId],
            );
            const turnIndex = Number(nextRes.rows[0]?.next_idx ?? 0);
            return insertTurnWith(runner, sessionId, turnIndex, input, new Date().toISOString());
          });
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === '23505' && attempt + 1 < maxAttempts) continue;
          throw error;
        }
      }
      throw new Error(`Failed to append turn to ACP session "${sessionId}" after ${maxAttempts} concurrent attempts.`);
    },
    getTurns,
    async forkSession(sourceSessionId, options = {}) {
      return withPgTx(async (runner, inTx) => {
        const source = await getSessionWith(runner, sourceSessionId, inTx);
        if (!source) throw new Error(`Cannot fork unknown ACP session "${sourceSessionId}".`);
        const sourceTurns = await getTurnsWith(runner, sourceSessionId);
        const maxIndex = sourceTurns.length - 1;
        const cutoff = options.upToTurnIndex === undefined ? maxIndex : options.upToTurnIndex;
        if (cutoff < -1 || cutoff > maxIndex) {
          throw new Error(`Invalid fork turn index ${cutoff} for session "${sourceSessionId}" (max ${maxIndex}).`);
        }
        const now = new Date().toISOString();
        const newId = options.newSessionId?.trim() || `acp_${randomUUID()}`;
        const forkRes = await runner.query(
          `INSERT INTO ${sessionsTable}
            (id, title, agent_id, model, cwd, branch, status, tenant_id, actor_id, parent_session_id, forked_from_turn_index, metadata_json, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)
           RETURNING *`,
          [
            newId,
            options.title ?? `${source.title} (fork)`,
            source.agentId,
            source.model ?? null,
            source.cwd ?? null,
            options.branch ?? source.branch ?? null,
            'active',
            source.tenantId ?? null,
            source.actorId ?? null,
            source.id,
            cutoff,
            source.metadata !== undefined ? JSON.stringify(source.metadata) : null,
            now,
            now,
          ],
        );
        const forked = hydrateSessionRow(forkRes.rows[0]!);
        const copied: PersistedAcpTurn[] = [];
        for (const turn of sourceTurns) {
          if (turn.turnIndex > cutoff) break;
          const cloned = await insertTurnWith(
            runner,
            forked.id,
            copied.length,
            {
              prompt: turn.prompt,
              assistantText: turn.assistantText,
              stopReason: turn.stopReason,
              toolCalls: turn.toolCalls,
              diffs: turn.diffs,
              usage: turn.usage,
              createdAt: turn.createdAt,
              completedAt: turn.completedAt,
            },
            now,
          );
          copied.push(cloned);
        }
        return summarizeReplay(forked, copied);
      });
    },
    async replaySession(sessionId, upToTurnIndex) {
      const session = await getSession(sessionId);
      if (!session) return null;
      return summarizeReplay(session, await getTurns(sessionId, upToTurnIndex));
    },
  };
  return store;
}

/** Token usage accepted across `@mistriwork/mistri/agents`, `@mistriwork/agent-ui`, and `@mistriwork/acp`. */
export type AgentUsageLike =
  | PersistedAcpUsage
  | {
      readonly input?: number;
      readonly output?: number;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cacheRead?: number;
      readonly cacheWrite?: number;
      readonly costUsd?: number;
    };

/** Session status values used across `@mistriwork/agent-ui` and `@mistriwork/acp`. */
export type CrossPackageSessionStatus = PersistedAcpSessionStatus | 'idle' | 'running' | 'waiting_approval';

/** Structural shape matching `AgentTurnResult`, `AcpPromptResult`, and `CliAgentRunResult`. */
export interface AgentTurnResultLike {
  readonly text?: string;
  readonly assistantText?: string;
  readonly stopReason?: AcpStopReason;
  readonly status?: CrossPackageSessionStatus;
  readonly toolCalls?: readonly AcpToolCallRecord[];
  readonly diffs?: readonly AcpDiffEntry[];
  readonly usage?: AgentUsageLike;
  readonly createdAt?: string;
  readonly completedAt?: string;
}

/** Normalize token usage from `{ input, output }`, `{ inputTokens, outputTokens }`, or `{ tokensIn, tokensOut }`. */
export function normalizeAcpUsage(usage?: AgentUsageLike | null): PersistedAcpUsage | undefined {
  if (!usage) return undefined;
  const u = usage as Record<string, unknown>;
  const tokensIn =
    typeof u.tokensIn === 'number'
      ? u.tokensIn
      : typeof u.input === 'number'
        ? u.input
        : typeof u.inputTokens === 'number'
          ? u.inputTokens
          : 0;
  const tokensOut =
    typeof u.tokensOut === 'number'
      ? u.tokensOut
      : typeof u.output === 'number'
        ? u.output
        : typeof u.outputTokens === 'number'
          ? u.outputTokens
          : 0;
  const costUsd = typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) ? u.costUsd : undefined;
  return Object.freeze({
    tokensIn,
    tokensOut,
    ...(costUsd !== undefined ? { costUsd } : {}),
  });
}

/** Map `@mistriwork/agent-ui` session statuses cleanly onto `@mistriwork/acp` persisted session statuses. */
export function mapAgentStatusToAcpSessionStatus(status: CrossPackageSessionStatus): PersistedAcpSessionStatus {
  if (status === 'idle' || status === 'running' || status === 'waiting_approval') return 'active';
  return status;
}

/**
 * Append a completed turn from any Mistri agent result (`AgentTurnResult`, `AcpPromptResult`,
 * or `CliAgentRunResult`) directly into an `AcpSessionStore` with zero manual field mapping.
 */
export async function appendTurnFromAgentResult(
  store: AcpSessionStore,
  sessionId: string,
  prompt: string,
  result: AgentTurnResultLike,
): Promise<PersistedAcpTurn> {
  const usage = normalizeAcpUsage(result.usage);
  const turn = await store.appendTurn(sessionId, {
    prompt,
    assistantText: result.assistantText ?? result.text ?? '',
    ...(result.stopReason !== undefined ? { stopReason: result.stopReason } : {}),
    ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}),
    ...(result.diffs ? { diffs: result.diffs } : {}),
    ...(usage ? { usage } : {}),
    ...(result.createdAt ? { createdAt: result.createdAt } : {}),
    completedAt: result.completedAt ?? new Date().toISOString(),
  });
  if (result.status !== undefined) {
    await store.updateSessionStatus(sessionId, mapAgentStatusToAcpSessionStatus(result.status));
  }
  return turn;
}
