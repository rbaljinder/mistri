/**
 * Real-time record comments, 1-level threaded replies, and `@mentions` over Mistri Apps.
 *
 * Persists comments in `__mistri_record_comments` (SQLite or PostgreSQL), enforces strict
 * `appId` + `tenantId` isolation and per-record access callbacks, extracts deduplicated
 * `@mentions` (ignoring inline/fenced code), and emits structured live events for `/api/live`
 * fan-out and Mistri Inbox notifications.
 */
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import {
  ensurePostgresStoreMeta,
  ensureSqliteStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { runtimeRelation, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

export const RECORD_COMMENTS_TABLE = '__mistri_record_comments';
const RECORD_COMMENTS_STORE_ID = 'record-comments';
const RECORD_COMMENTS_VERSION = 1 as const;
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

export function encodeCommentCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id]), 'utf8').toString('base64url');
}

function decodeCommentCursor(cursor: string | undefined): { readonly createdAt: string; readonly id: string } | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { createdAt: parsed[0], id: parsed[1] };
    }
  } catch {
    /* invalid cursor */
  }
  return undefined;
}

export interface RecordCommentsStore {
  list(params: {
    appId: string;
    tenantId?: string;
    resource: string;
    recordKey: string;
    limit?: number;
    cursor?: string;
  }): Promise<RecordComment[]>;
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
  /** Permanently hard-erase matching comments (for GDPR / compliance erasure). */
  erase?(params: { appId: string; tenantId?: string; resource?: string; recordKey?: string; authorId?: string }): Promise<number>;
}

export interface RecordCommentsHooks {
  readonly onEvent?: (event: RecordCommentLiveEvent) => void | Promise<void>;
  readonly onMention?: (payload: { readonly mention: string; readonly comment: RecordComment }) => void | Promise<void>;
  readonly now?: () => string;
  /** When false, never run `CREATE TABLE` / `CREATE INDEX` during store construction or queries. Defaults to true for programmatic callers. */
  readonly ensureSchema?: boolean;
}

/** Check whether SQLite already holds `__mistri_record_comments` without mutating `schema_version`. */
export function sqliteRecordCommentsReady(db: DatabaseSync): boolean {
  try {
    if (
      db
        .prepare(`SELECT 1 FROM temp.sqlite_schema WHERE name = ? OR tbl_name = ? LIMIT 1`)
        .get(RECORD_COMMENTS_TABLE, RECORD_COMMENTS_TABLE)
    ) {
      return false;
    }
    if (!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1`).get(RECORD_COMMENTS_TABLE)) {
      return false;
    }
    const meta = sqliteStoreMetaRow(db, RECORD_COMMENTS_STORE_ID);
    if (meta !== null) {
      const verified = sqliteStoreMetaReady(db, RECORD_COMMENTS_STORE_ID, RECORD_COMMENTS_VERSION);
      return verified !== null && verified.bindingJson === null && !verified.immutable;
    }
    return true;
  } catch {
    return false;
  }
}

/** Check whether PostgreSQL already holds the record comments table without running DDL. */
export async function postgresRecordCommentsReady(pg: PgQuery): Promise<boolean> {
  try {
    const rel = runtimeRelation('postgres', RECORD_COMMENTS_TABLE);
    const res = await pg.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') LIMIT 1`,
      [rel.schema, rel.relname],
    );
    if (res.rows.length === 0) return false;
    const meta = await postgresStoreMetaRow(pg, RECORD_COMMENTS_STORE_ID);
    if (meta !== null) {
      const verified = await postgresStoreMetaReady(pg, RECORD_COMMENTS_STORE_ID, RECORD_COMMENTS_VERSION);
      return verified !== null && verified.bindingJson === null && !verified.immutable;
    }
    return true;
  } catch {
    return false;
  }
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
      ON "${RECORD_COMMENTS_TABLE}" (app_id, tenant_id, resource, record_key, created_at, id);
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
    `CREATE INDEX IF NOT EXISTS "idx_${RECORD_COMMENTS_TABLE}_lookup" ON ${table} (app_id, tenant_id, resource, record_key, created_at, id)`,
  );
}

/** Explicit maintenance provisioning for SQLite record comments (never run inside an HTTP request). */
export function provisionSqliteRecordComments(existingPath: string): { version: typeof RECORD_COMMENTS_VERSION; provisioned: boolean } {
  if (!statSync(existingPath).isFile()) throw new Refusal('Record comments provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      const existed = sqliteRecordCommentsReady(db);
      if (!existed) ensureSqliteRecordCommentsSchema(db);
      ensureSqliteStoreMeta(db, RECORD_COMMENTS_STORE_ID, RECORD_COMMENTS_VERSION);
      db.exec('COMMIT');
      return { version: RECORD_COMMENTS_VERSION, provisioned: !existed };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

/** Explicit maintenance provisioning for PostgreSQL record comments under the shared migration lock. */
export async function provisionPostgresRecordComments(
  url: string,
): Promise<{ version: typeof RECORD_COMMENTS_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url)) {
    throw new Refusal('Record comments provisioning requires a postgres:// URL.');
  }
  return withPostgresMaintenanceTransaction(url, async (client) => {
    const existed = await postgresRecordCommentsReady(client);
    if (!existed) await ensurePostgresRecordCommentsSchema(client);
    await ensurePostgresStoreMeta(client, RECORD_COMMENTS_STORE_ID, RECORD_COMMENTS_VERSION);
    return { version: RECORD_COMMENTS_VERSION, provisioned: !existed };
  });
}

/** Create a SQLite-backed real-time record comments store with live and `@mention` hooks. */
export function createSqliteRecordCommentsStore(db: DatabaseSync, hooks: RecordCommentsHooks = {}): RecordCommentsStore {
  if (hooks.ensureSchema !== false) ensureSqliteRecordCommentsSchema(db);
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
    async list({ appId, tenantId = '', resource, recordKey, limit = 100, cursor }) {
      const cap = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)));
      const after = decodeCommentCursor(cursor);
      const rows = after
        ? (db
            .prepare(
              `SELECT * FROM ${table}
                WHERE app_id = ? AND tenant_id = ? AND resource = ? AND record_key = ?
                  AND (created_at > ? OR (created_at = ? AND id > ?))
                ORDER BY created_at ASC, id ASC
                LIMIT ?`,
            )
            .all(appId, tenantId, resource, recordKey, after.createdAt, after.createdAt, after.id, cap) as unknown as CommentStoreRow[])
        : (db
            .prepare(
              `SELECT * FROM ${table}
                WHERE app_id = ? AND tenant_id = ? AND resource = ? AND record_key = ?
                ORDER BY created_at ASC, id ASC
                LIMIT ?`,
            )
            .all(appId, tenantId, resource, recordKey, cap) as unknown as CommentStoreRow[]);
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
      const prevMentions = new Set(rowToComment(existing).mentions);
      const nextBody = body !== undefined ? validateBody(body) : existing.body;
      const nextMentions = body !== undefined ? extractMentions(nextBody) : [...prevMentions];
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
      if (body !== undefined) {
        for (const mention of nextMentions) {
          if (!prevMentions.has(mention)) await hooks.onMention?.({ mention, comment: updated });
        }
      }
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

    async erase({ appId, tenantId, resource, recordKey, authorId }) {
      const where: string[] = ['app_id = ?'];
      const params: unknown[] = [appId];
      if (tenantId !== undefined) {
        where.push('tenant_id = ?');
        params.push(tenantId);
      }
      if (resource !== undefined) {
        where.push('resource = ?');
        params.push(resource);
      }
      if (recordKey !== undefined) {
        where.push('record_key = ?');
        params.push(recordKey);
      }
      if (authorId !== undefined) {
        where.push('author_id = ?');
        params.push(authorId);
      }
      const res = db.prepare(`DELETE FROM ${table} WHERE ${where.join(' AND ')}`).run(...(params as (string | number | null)[]));
      return Number(res.changes ?? 0);
    },
  };
}

/** Create a PostgreSQL-backed real-time record comments store with cursor pagination and `@mention` hooks. */
export function createPostgresRecordCommentsStore(pg: PgQuery, hooks: RecordCommentsHooks = {}): RecordCommentsStore {
  const table = runtimeTable('postgres', RECORD_COMMENTS_TABLE);
  const nowIso = () => hooks.now?.() ?? new Date().toISOString();
  let ready: Promise<void> | undefined;

  const ensureReady = (): Promise<void> => {
    if (hooks.ensureSchema === false) return Promise.resolve();
    if (!ready) {
      ready = ensurePostgresRecordCommentsSchema(pg).catch((err) => {
        ready = undefined;
        throw err;
      });
    }
    return ready;
  };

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
    async list({ appId, tenantId = '', resource, recordKey, limit = 100, cursor }) {
      await ensureReady();
      const cap = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)));
      const after = decodeCommentCursor(cursor);
      const res = after
        ? await pg.query(
            `SELECT * FROM ${table}
              WHERE app_id = $1 AND tenant_id = $2 AND resource = $3 AND record_key = $4
                AND (created_at > $5 OR (created_at = $5 AND id > $6))
              ORDER BY created_at ASC, id ASC
              LIMIT $7`,
            [appId, tenantId, resource, recordKey, after.createdAt, after.id, cap],
          )
        : await pg.query(
            `SELECT * FROM ${table}
              WHERE app_id = $1 AND tenant_id = $2 AND resource = $3 AND record_key = $4
              ORDER BY created_at ASC, id ASC
              LIMIT $5`,
            [appId, tenantId, resource, recordKey, cap],
          );
      return (res.rows as unknown as CommentStoreRow[]).map(rowToComment);
    },

    async get({ appId, tenantId = '', id }) {
      await ensureReady();
      const res = await pg.query(`SELECT * FROM ${table} WHERE id = $1 AND app_id = $2 AND tenant_id = $3`, [id, appId, tenantId]);
      const row = res.rows[0] as unknown as CommentStoreRow | undefined;
      return row ? rowToComment(row) : null;
    },

    async create({ appId, tenantId = '', resource, recordKey, parentId = null, author, body }) {
      await ensureReady();
      const cleanBody = validateBody(body);
      if (parentId !== null) {
        const parentRes = await pg.query(
          `SELECT * FROM ${table} WHERE id = $1 AND app_id = $2 AND tenant_id = $3 AND resource = $4 AND record_key = $5`,
          [parentId, appId, tenantId, resource, recordKey],
        );
        const parent = parentRes.rows[0] as unknown as CommentStoreRow | undefined;
        if (!parent) throw new Refusal('Parent comment was not found on this record.');
        if (parent.parent_id !== null) throw new Refusal('Replies can only target a top-level comment thread.');
      }
      const id = randomUUID();
      const ts = nowIso();
      const mentions = extractMentions(cleanBody);
      await pg.query(
        `INSERT INTO ${table}
          (id, app_id, tenant_id, resource, record_key, parent_id, author_id, author_name, body, mentions_json, resolved_at, created_at, updated_at, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12, NULL)`,
        [id, appId, tenantId, resource, recordKey, parentId, author.id, author.name, cleanBody, JSON.stringify(mentions), ts, ts],
      );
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
      await ensureReady();
      const existingRes = await pg.query(`SELECT * FROM ${table} WHERE id = $1 AND app_id = $2 AND tenant_id = $3`, [id, appId, tenantId]);
      const existing = existingRes.rows[0] as unknown as CommentStoreRow | undefined;
      if (!existing || existing.deleted_at) throw new Refusal('Comment was not found.');
      if (body !== undefined && existing.author_id !== actor.id && !actor.isAdmin) {
        throw new Refusal('Only the comment author or an administrator may edit this comment.');
      }
      if (resolved !== undefined && existing.parent_id !== null) {
        throw new Refusal('Only top-level comment threads can be resolved or reopened.');
      }
      const ts = nowIso();
      const prevMentions = new Set(rowToComment(existing).mentions);
      const nextBody = body !== undefined ? validateBody(body) : existing.body;
      const nextMentions = body !== undefined ? extractMentions(nextBody) : [...prevMentions];
      const nextResolved = resolved === undefined ? existing.resolved_at : resolved ? ts : null;
      await pg.query(
        `UPDATE ${table} SET body = $1, mentions_json = $2, resolved_at = $3, updated_at = $4 WHERE id = $5 AND app_id = $6 AND tenant_id = $7`,
        [nextBody, JSON.stringify(nextMentions), nextResolved, ts, id, appId, tenantId],
      );
      const updated = rowToComment({
        ...existing,
        body: nextBody,
        mentions_json: JSON.stringify(nextMentions),
        resolved_at: nextResolved,
        updated_at: ts,
      });
      await emit(resolved !== undefined && body === undefined ? 'comment.resolved' : 'comment.updated', updated);
      if (body !== undefined) {
        for (const mention of nextMentions) {
          if (!prevMentions.has(mention)) await hooks.onMention?.({ mention, comment: updated });
        }
      }
      return updated;
    },

    async remove({ appId, tenantId = '', id, actor }) {
      await ensureReady();
      const existingRes = await pg.query(`SELECT * FROM ${table} WHERE id = $1 AND app_id = $2 AND tenant_id = $3`, [id, appId, tenantId]);
      const existing = existingRes.rows[0] as unknown as CommentStoreRow | undefined;
      if (!existing || existing.deleted_at) throw new Refusal('Comment was not found.');
      if (existing.author_id !== actor.id && !actor.isAdmin) {
        throw new Refusal('Only the comment author or an administrator may delete this comment.');
      }
      const ts = nowIso();
      await pg.query(
        `UPDATE ${table} SET body = '', mentions_json = '[]', deleted_at = $1, updated_at = $2 WHERE id = $3 AND app_id = $4 AND tenant_id = $5`,
        [ts, ts, id, appId, tenantId],
      );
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

    async erase({ appId, tenantId, resource, recordKey, authorId }) {
      await ensureReady();
      const where: string[] = ['app_id = $1'];
      const params: unknown[] = [appId];
      if (tenantId !== undefined) {
        params.push(tenantId);
        where.push(`tenant_id = $${params.length}`);
      }
      if (resource !== undefined) {
        params.push(resource);
        where.push(`resource = $${params.length}`);
      }
      if (recordKey !== undefined) {
        params.push(recordKey);
        where.push(`record_key = $${params.length}`);
      }
      if (authorId !== undefined) {
        params.push(authorId);
        where.push(`author_id = $${params.length}`);
      }
      const res = await pg.query(`DELETE FROM ${table} WHERE ${where.join(' AND ')}`, params);
      return Number(res.rowCount ?? 0);
    },
  };
}

/**
 * Authorization-checked HTTP dispatcher for `/api/record-comments` and `/api/record-comments/:id`.
 * Validates parameters and enforces record read/comment visibility callbacks before opening or touching the comment store.
 */
export async function dispatchRecordCommentsHttp(request: {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly commentId?: string;
  readonly appId: string;
  readonly tenantId?: string;
  readonly resource?: string;
  readonly recordKey?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly body?: Record<string, unknown>;
  readonly actor: RecordCommentActor;
  readonly store: RecordCommentsStore | (() => RecordCommentsStore | undefined | Promise<RecordCommentsStore | undefined>);
  readonly canReadRecord: (resource: string, recordKey: string) => Promise<boolean>;
  readonly canCommentRecord?: (resource: string, recordKey: string) => Promise<boolean>;
}): Promise<{ readonly status: number; readonly body: unknown }> {
  const { method, commentId, appId, tenantId = '', actor, canReadRecord, canCommentRecord } = request;
  const openStore = async (): Promise<RecordCommentsStore | undefined> =>
    typeof request.store === 'function' ? await request.store() : request.store;
  const unprovisioned = {
    status: 503,
    body: { error: 'Record comments store is not provisioned. Run `mistri migrate stores up` before serving.' },
  } as const;
  try {
    if (method === 'GET') {
      if (!request.resource || !request.recordKey) {
        return { status: 400, body: { error: 'Query requires resource and recordKey.' } };
      }
      if (!(await canReadRecord(request.resource, request.recordKey))) {
        return { status: 403, body: { error: 'You cannot read comments for this record.' } };
      }
      const store = await openStore();
      if (!store) return unprovisioned;
      const pageSize = Math.max(1, Math.min(MAX_PAGE_LIMIT - 1, Math.floor(request.limit ?? 100)));
      const rows = await store.list({
        appId,
        tenantId,
        resource: request.resource,
        recordKey: request.recordKey,
        limit: pageSize + 1,
        ...(request.cursor ? { cursor: request.cursor } : {}),
      });
      const hasMore = rows.length > pageSize;
      const comments = hasMore ? rows.slice(0, pageSize) : rows;
      const last = comments[comments.length - 1];
      const nextCursor = hasMore && last ? encodeCommentCursor(last.createdAt, last.id) : undefined;
      return { status: 200, body: { comments, ...(nextCursor ? { nextCursor } : {}) } };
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
      const cleanBody = validateBody(request.body?.body ?? '');
      const allowed = canCommentRecord ? await canCommentRecord(resource, recordKey) : await canReadRecord(resource, recordKey);
      if (!allowed) {
        return { status: 403, body: { error: 'You cannot comment on this record.' } };
      }
      const store = await openStore();
      if (!store) return unprovisioned;
      const parentId = typeof request.body?.parentId === 'string' && request.body.parentId ? request.body.parentId : null;
      const comment = await store.create({
        appId,
        tenantId,
        resource,
        recordKey,
        parentId,
        author: actor,
        body: cleanBody,
      });
      return { status: 201, body: { comment } };
    }

    if (method === 'PATCH') {
      if (!commentId) return { status: 400, body: { error: 'Missing comment id.' } };
      const store = await openStore();
      if (!store) return unprovisioned;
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
      const store = await openStore();
      if (!store) return unprovisioned;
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
