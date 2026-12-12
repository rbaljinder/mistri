/**
 * Real-time record comments, 1-level threaded replies, and `@mentions` over Mistri Apps.
 *
 * Persists comments in `__mistri_record_comments` (SQLite or PostgreSQL), enforces strict
 * `appId` + `tenantId` isolation and per-record access callbacks, extracts deduplicated
 * `@mentions` (ignoring inline/fenced code), and emits structured live events for `/api/live`
 * fan-out and Mistri Inbox notifications.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

export const RECORD_COMMENTS_TABLE = '__mistri_record_comments';
const MAX_COMMENT_BYTES = 8 * 1024;
const MAX_MENTIONS = 20;
const MAX_PAGE_LIMIT = 200;

export interface RecordComment {
  readonly id: string;
  readonly appId: string;
  readonly tenantId: string;
  readonly resource: string;
  readonly recordKey: string;
  readonly parentId: string | null;
  readonly authorId: string;
  readonly authorName: string;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly resolvedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export type RecordCommentEventKind = 'comment.created' | 'comment.updated' | 'comment.deleted' | 'comment.resolved';

export interface RecordCommentLiveEvent {
  readonly kind: RecordCommentEventKind;
  readonly appId: string;
  readonly tenantId: string;
  readonly resource: string;
  readonly recordKey: string;
  readonly comment: RecordComment;
}

export interface RecordCommentActor {
  readonly id: string;
  readonly name: string;
  readonly isAdmin?: boolean;
}

interface CommentStoreRow {
  id: string;
  app_id: string;
  tenant_id: string;
  resource: string;
  record_key: string;
  parent_id: string | null;
  author_id: string;
  author_name: string;
  body: string;
  mentions_json: string;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** Canonical stable serialization of a record's primary key for comment storage. */
export function canonicalRecordKey(key: Readonly<Record<string, string | number>> | string | number): string {
  if (typeof key === 'string' || typeof key === 'number') return String(key);
  const entries = Object.entries(key).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) throw new Refusal('Record key must not be empty.');
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * Extract unique `@handle` / `@email` mentions from comment markdown while ignoring
 * fenced code blocks (` ``` `) and inline code spans (`` `...` ``).
 */
export function extractMentions(body: string): string[] {
  if (!body) return [];
  const stripped = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s([{"',;:!?])@([A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)/g;
  for (const match of stripped.matchAll(re)) {
    const raw = match[1]?.replace(/[.,;:!?)]+$/, '');
    if (!raw) continue;
    const normalized = raw.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    found.push(raw);
    if (found.length >= MAX_MENTIONS) break;
  }
  return found;
}

function validateBody(raw: unknown): string {
  if (typeof raw !== 'string') throw new Refusal('Comment body must be text.');
  const trimmed = raw.trim();
  if (!trimmed) throw new Refusal('Comment body must not be empty.');
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_COMMENT_BYTES) {
    throw new Refusal(`Comment body exceeds maximum length of ${MAX_COMMENT_BYTES} bytes.`);
  }
  return trimmed;
}

function rowToComment(row: CommentStoreRow): RecordComment {
  let mentions: string[] = [];
  try {
    const parsed = JSON.parse(row.mentions_json) as unknown;
    if (Array.isArray(parsed)) mentions = parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    mentions = [];
  }
  return {
    id: row.id,
    appId: row.app_id,
    tenantId: row.tenant_id,
    resource: row.resource,
    recordKey: row.record_key,
    parentId: row.parent_id ?? null,
    authorId: row.author_id,
    authorName: row.author_name,
    body: row.deleted_at ? '' : row.body,
    mentions: row.deleted_at ? [] : mentions,
    resolvedAt: row.resolved_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

export interface RecordCommentsStore {
  list(params: { appId: string; tenantId?: string; resource: string; recordKey: string; limit?: number }): Promise<RecordComment[]>;
  get(params: { appId: string; tenantId?: string; id: string }): Promise<RecordComment | null>;
  create(params: {
    appId: string;
    tenantId?: string;
    resource: string;
    recordKey: string;
    parentId?: string | null;
    author: RecordCommentActor;
    body: string;
  }): Promise<RecordComment>;
  update(params: {
    appId: string;
    tenantId?: string;
    id: string;
    actor: RecordCommentActor;
    body?: string;
    resolved?: boolean;
  }): Promise<RecordComment>;
  remove(params: { appId: string; tenantId?: string; id: string; actor: RecordCommentActor }): Promise<RecordComment>;
}

export interface RecordCommentsHooks {
  readonly onEvent?: (event: RecordCommentLiveEvent) => void | Promise<void>;
  readonly onMention?: (payload: { readonly mention: string; readonly comment: RecordComment }) => void | Promise<void>;
  readonly now?: () => string;
}

/** Ensure the SQLite `__mistri_record_comments` table and indexes exist. */
export function ensureSqliteRecordCommentsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS "${RECORD_COMMENTS_TABLE}" (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT '',
      resource TEXT NOT NULL,
      record_key TEXT NOT NULL,
      parent_id TEXT,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      resolved_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS "idx_${RECORD_COMMENTS_TABLE}_lookup"
      ON "${RECORD_COMMENTS_TABLE}" (app_id, tenant_id, resource, record_key, created_at);
  `);
}

/** Ensure the PostgreSQL `__mistri_record_comments` table and indexes exist. */
export async function ensurePostgresRecordCommentsSchema(pg: PgQuery): Promise<void> {
  const table = runtimeTable('postgres', RECORD_COMMENTS_TABLE);
  await pg.query(`
    CREATE TABLE IF NOT EXISTS ${table} (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT '',
      resource TEXT NOT NULL,
      record_key TEXT NOT NULL,
      parent_id TEXT,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      resolved_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    )
  `);
  await pg.query(
    `CREATE INDEX IF NOT EXISTS "idx_${RECORD_COMMENTS_TABLE}_lookup" ON ${table} (app_id, tenant_id, resource, record_key, created_at)`,
  );
}

/** Create a SQLite-backed real-time record comments store with live and `@mention` hooks. */
export function createSqliteRecordCommentsStore(db: DatabaseSync, hooks: RecordCommentsHooks = {}): RecordCommentsStore {
  ensureSqliteRecordCommentsSchema(db);
  const nowIso = () => hooks.now?.() ?? new Date().toISOString();
  const table = `"${RECORD_COMMENTS_TABLE}"`;

  const emit = async (kind: RecordCommentEventKind, comment: RecordComment) => {
    await hooks.onEvent?.({
      kind,
      appId: comment.appId,
      tenantId: comment.tenantId,
      resource: comment.resource,
      recordKey: comment.recordKey,
      comment,
    });
  };

  return {
    async list({ appId, tenantId = '', resource, recordKey, limit = 100 }) {
      const cap = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)));
      const rows = db
        .prepare(
          `SELECT * FROM ${table}
            WHERE app_id = ? AND tenant_id = ? AND resource = ? AND record_key = ?
            ORDER BY created_at ASC, id ASC
            LIMIT ?`,
        )
        .all(appId, tenantId, resource, recordKey, cap) as unknown as CommentStoreRow[];
      return rows.map(rowToComment);
    },

    async get({ appId, tenantId = '', id }) {
      const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND app_id = ? AND tenant_id = ?`).get(id, appId, tenantId) as unknown as
        | CommentStoreRow
        | undefined;
      return row ? rowToComment(row) : null;
    },

    async create({ appId, tenantId = '', resource, recordKey, parentId = null, author, body }) {
      const cleanBody = validateBody(body);
      if (parentId !== null) {
        const parent = db
          .prepare(`SELECT * FROM ${table} WHERE id = ? AND app_id = ? AND tenant_id = ? AND resource = ? AND record_key = ?`)
          .get(parentId, appId, tenantId, resource, recordKey) as unknown as CommentStoreRow | undefined;
        if (!parent) throw new Refusal('Parent comment was not found on this record.');
        if (parent.parent_id !== null) throw new Refusal('Replies can only target a top-level comment thread.');
      }
      const id = randomUUID();
      const ts = nowIso();
      const mentions = extractMentions(cleanBody);
      db.prepare(
        `INSERT INTO ${table}
          (id, app_id, tenant_id, resource, record_key, parent_id, author_id, author_name, body, mentions_json, resolved_at, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`,
      ).run(id, appId, tenantId, resource, recordKey, parentId, author.id, author.name, cleanBody, JSON.stringify(mentions), ts, ts);
      const comment: RecordComment = {
        id,
        appId,
        tenantId,
        resource,
        recordKey,
        parentId,
        authorId: author.id,
        authorName: author.name,
        body: cleanBody,
        mentions,
        resolvedAt: null,
        createdAt: ts,
        updatedAt: ts,
        deletedAt: null,
      };
      await emit('comment.created', comment);
      for (const mention of mentions) await hooks.onMention?.({ mention, comment });
      return comment;
    },

    async update({ appId, tenantId = '', id, actor, body, resolved }) {
      const existing = db
        .prepare(`SELECT * FROM ${table} WHERE id = ? AND app_id = ? AND tenant_id = ?`)
        .get(id, appId, tenantId) as unknown as CommentStoreRow | undefined;
      if (!existing || existing.deleted_at) throw new Refusal('Comment was not found.');
      if (body !== undefined && existing.author_id !== actor.id && !actor.isAdmin) {
        throw new Refusal('Only the comment author or an administrator may edit this comment.');
      }
      if (resolved !== undefined && existing.parent_id !== null) {
        throw new Refusal('Only top-level comment threads can be resolved or reopened.');
      }
      const ts = nowIso();
      const nextBody = body !== undefined ? validateBody(body) : existing.body;
      const nextMentions = body !== undefined ? extractMentions(nextBody) : rowToComment(existing).mentions;
      const nextResolved = resolved === undefined ? existing.resolved_at : resolved ? ts : null;
      db.prepare(
        `UPDATE ${table} SET body = ?, mentions_json = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND app_id = ? AND tenant_id = ?`,
      ).run(nextBody, JSON.stringify(nextMentions), nextResolved, ts, id, appId, tenantId);
      const updated = rowToComment({
        ...existing,
        body: nextBody,
        mentions_json: JSON.stringify(nextMentions),
        resolved_at: nextResolved,
        updated_at: ts,
      });
      await emit(resolved !== undefined && body === undefined ? 'comment.resolved' : 'comment.updated', updated);
      return updated;
    },

    async remove({ appId, tenantId = '', id, actor }) {
      const existing = db
        .prepare(`SELECT * FROM ${table} WHERE id = ? AND app_id = ? AND tenant_id = ?`)
        .get(id, appId, tenantId) as unknown as CommentStoreRow | undefined;
      if (!existing || existing.deleted_at) throw new Refusal('Comment was not found.');
      if (existing.author_id !== actor.id && !actor.isAdmin) {
        throw new Refusal('Only the comment author or an administrator may delete this comment.');
      }
      const ts = nowIso();
      db.prepare(
        `UPDATE ${table} SET body = '', mentions_json = '[]', deleted_at = ?, updated_at = ? WHERE id = ? AND app_id = ? AND tenant_id = ?`,
      ).run(ts, ts, id, appId, tenantId);
      const removed = rowToComment({
        ...existing,
        body: '',
        mentions_json: '[]',
        deleted_at: ts,
        updated_at: ts,
      });
      await emit('comment.deleted', removed);
      return removed;
    },
  };
}

/**
 * Authorization-checked HTTP dispatcher for `/api/record-comments` and `/api/record-comments/:id`.
 * Enforces record read/comment visibility callbacks before touching the comment store.
 */
export async function dispatchRecordCommentsHttp(request: {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly commentId?: string;
  readonly appId: string;
  readonly tenantId?: string;
  readonly resource?: string;
  readonly recordKey?: string;
  readonly body?: Record<string, unknown>;
  readonly actor: RecordCommentActor;
  readonly store: RecordCommentsStore;
  readonly canReadRecord: (resource: string, recordKey: string) => Promise<boolean>;
  readonly canCommentRecord?: (resource: string, recordKey: string) => Promise<boolean>;
}): Promise<{ readonly status: number; readonly body: unknown }> {
  const { method, commentId, appId, tenantId = '', actor, store, canReadRecord, canCommentRecord } = request;
  try {
    if (method === 'GET') {
      if (!request.resource || !request.recordKey) {
        return { status: 400, body: { error: 'Query requires resource and recordKey.' } };
      }
      if (!(await canReadRecord(request.resource, request.recordKey))) {
        return { status: 403, body: { error: 'You cannot read comments for this record.' } };
      }
      const comments = await store.list({ appId, tenantId, resource: request.resource, recordKey: request.recordKey });
      return { status: 200, body: { comments } };
    }

    if (method === 'POST') {
      const resource = typeof request.body?.resource === 'string' ? request.body.resource : request.resource;
      const rawKey = request.body?.recordKey ?? request.recordKey;
      const recordKey =
        typeof rawKey === 'string' || typeof rawKey === 'number'
          ? String(rawKey)
          : rawKey && typeof rawKey === 'object'
            ? canonicalRecordKey(rawKey as Record<string, string | number>)
            : '';
      if (!resource || !recordKey) {
        return { status: 400, body: { error: 'Comment requires resource and recordKey.' } };
      }
      const allowed = canCommentRecord ? await canCommentRecord(resource, recordKey) : await canReadRecord(resource, recordKey);
      if (!allowed) {
        return { status: 403, body: { error: 'You cannot comment on this record.' } };
      }
      const parentId = typeof request.body?.parentId === 'string' && request.body.parentId ? request.body.parentId : null;
      const comment = await store.create({
        appId,
        tenantId,
        resource,
        recordKey,
        parentId,
        author: actor,
        body: String(request.body?.body ?? ''),
      });
      return { status: 201, body: { comment } };
    }

    if (method === 'PATCH') {
      if (!commentId) return { status: 400, body: { error: 'Missing comment id.' } };
      const existing = await store.get({ appId, tenantId, id: commentId });
      if (!existing) return { status: 404, body: { error: 'Comment not found.' } };
      if (!(await canReadRecord(existing.resource, existing.recordKey))) {
        return { status: 403, body: { error: 'You cannot access comments for this record.' } };
      }
      const comment = await store.update({
        appId,
        tenantId,
        id: commentId,
        actor,
        ...(typeof request.body?.body === 'string' ? { body: request.body.body } : {}),
        ...(typeof request.body?.resolved === 'boolean' ? { resolved: request.body.resolved } : {}),
      });
      return { status: 200, body: { comment } };
    }

    if (method === 'DELETE') {
      if (!commentId) return { status: 400, body: { error: 'Missing comment id.' } };
      const existing = await store.get({ appId, tenantId, id: commentId });
      if (!existing) return { status: 404, body: { error: 'Comment not found.' } };
      if (!(await canReadRecord(existing.resource, existing.recordKey))) {
        return { status: 403, body: { error: 'You cannot access comments for this record.' } };
      }
      const comment = await store.remove({ appId, tenantId, id: commentId, actor });
      return { status: 200, body: { comment } };
    }

    return { status: 405, body: { error: 'Method not allowed.' } };
  } catch (error) {
    if (error instanceof Refusal) return { status: 400, body: { error: error.message } };
    throw error;
  }
}
