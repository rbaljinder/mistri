/**
 * Plain Cloudflare Worker storage provider targeting D1 and R2 bindings directly,
 * with zero Containers dependency.
 *
 * Provides:
 * - Conditional compare-and-swap revision storage over D1 (`createD1RevisionStore`)
 * - Authorized object attachment storage over R2 + D1 metadata with automatic orphan cleanup (`createR2AttachmentStore`)
 */

/** Minimal Cloudflare D1 prepared statement contract used by Worker storage providers. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run(): Promise<D1ResultLike>;
}

/** Minimal Cloudflare D1 query result shape. */
export interface D1ResultLike<T = Record<string, unknown>> {
  results?: T[];
  success: boolean;
  meta?: {
    changes?: number;
    last_row_id?: number;
  };
}

/** Minimal Cloudflare D1 database binding contract. */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(statements: readonly D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]>;
}

/** Minimal Cloudflare R2 object returned from `bucket.get()`. */
export interface R2ObjectBodyLike {
  key: string;
  size: number;
  etag?: string;
  httpMetadata?: {
    contentType?: string;
    contentDisposition?: string;
  };
  customMetadata?: Record<string, string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

/** Minimal Cloudflare R2 list response shape. */
export interface R2ObjectsLike {
  objects: Array<{ key: string; size: number; uploaded?: Date | string | number }>;
  truncated: boolean;
  cursor?: string;
}

/** Options for {@link createR2AttachmentStore}'s `reconcileOrphans` sweep. */
export interface ReconcileOrphansOptions {
  /** Optional scope prefix to restrict the sweep. */
  scope?: string;
  /** Minimum object age in milliseconds before deleting an unreferenced R2 key (default `60_000`). Pass `0` to disable the grace window. */
  minAgeMs?: number;
}

/** Minimal Cloudflare R2 bucket binding contract. */
export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream | string | Blob,
    options?: {
      httpMetadata?: { contentType?: string; contentDisposition?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<{ key: string; size: number; etag?: string } | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ObjectsLike>;
}

/** Idempotent DDL statements creating the default D1 revision and attachment tables. */
export const D1_WORKER_STORAGE_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS mistri_revisions (
    scope TEXT NOT NULL,
    record_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, record_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mistri_attachments (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    record_id TEXT NOT NULL,
    r2_key TEXT NOT NULL UNIQUE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    uploaded_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mistri_attachments_scope_record ON mistri_attachments (scope, record_id, created_at)`,
];

/** Stored revision record returned by {@link createD1RevisionStore}. */
export interface RevisionRecord {
  scope: string;
  recordId: string;
  revision: number;
  payload: string;
  updatedBy: string;
  updatedAt: string;
}

/** Conditional write input for {@link createD1RevisionStore}. Pass `expectedRevision: 0` to create a new record. */
export interface SaveRevisionInput {
  scope: string;
  recordId: string;
  expectedRevision: number;
  payload: string;
  updatedBy: string;
  updatedAt?: string;
}

/** Thrown when a conditional revision write fails its optimistic compare-and-swap check. */
export class RevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT' as const;
  readonly scope: string;
  readonly recordId: string;
  readonly expectedRevision: number;
  readonly currentRevision: number | null;

  constructor(options: { scope: string; recordId: string; expectedRevision: number; currentRevision: number | null }) {
    super(
      `Revision conflict for ${options.scope}/${options.recordId}: expected ${options.expectedRevision}, current is ${options.currentRevision ?? 'missing'}.`,
    );
    this.name = 'RevisionConflictError';
    this.scope = options.scope;
    this.recordId = options.recordId;
    this.expectedRevision = options.expectedRevision;
    this.currentRevision = options.currentRevision;
  }
}

/** Thrown when an attachment operation fails the host's authorization predicate. */
export class AttachmentForbiddenError extends Error {
  readonly code = 'ATTACHMENT_FORBIDDEN' as const;
  readonly action: AttachmentAction;
  readonly scope: string;
  readonly recordId: string;

  constructor(options: { action: AttachmentAction; scope: string; recordId: string }) {
    super(`Attachment ${options.action} forbidden for ${options.scope}/${options.recordId}.`);
    this.name = 'AttachmentForbiddenError';
    this.action = options.action;
    this.scope = options.scope;
    this.recordId = options.recordId;
  }
}

/** Options for {@link createD1RevisionStore}. */
export interface D1RevisionStoreOptions {
  /** Custom table name (must be a safe SQL identifier; defaults to `'mistri_revisions'`). */
  table?: string;
  /** Clock function returning ISO timestamps (defaults to `() => new Date().toISOString()`). */
  now?: () => string;
}

const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_KEY_SEGMENT = /^[A-Za-z0-9._-]+$/;

function assertIdentifier(name: string, label: string): string {
  if (!SAFE_SQL_IDENT.test(name)) throw new Error(`Invalid SQL ${label}: ${name}`);
  return name;
}

function assertKeySegment(segment: string, label: string): string {
  if (!segment || segment === '.' || segment === '..' || !SAFE_KEY_SEGMENT.test(segment)) {
    throw new Error(`Invalid ${label} segment for R2 object key.`);
  }
  return segment;
}

interface RawRevisionRow {
  scope: string;
  record_id: string;
  revision: number;
  payload: string;
  updated_by: string;
  updated_at: string;
}

function mapRevision(row: RawRevisionRow): RevisionRecord {
  return {
    scope: row.scope,
    recordId: row.record_id,
    revision: Number(row.revision),
    payload: row.payload,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

/**
 * Create a conditional compare-and-swap revision store over a Cloudflare Worker D1 binding.
 * Supports single-record saves and atomic D1 `batch()` saves with conflict reporting.
 */
export function createD1RevisionStore(db: D1DatabaseLike, options: D1RevisionStoreOptions = {}) {
  const table = assertIdentifier(options.table ?? 'mistri_revisions', 'table');
  const now = options.now ?? (() => new Date().toISOString());

  async function ensureSchema(): Promise<void> {
    const ddl = `CREATE TABLE IF NOT EXISTS ${table} (
      scope TEXT NOT NULL,
      record_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      payload TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope, record_id)
    )`;
    await db.batch([db.prepare(ddl)]);
  }

  async function get(scope: string, recordId: string): Promise<RevisionRecord | null> {
    const row = await db
      .prepare(`SELECT scope, record_id, revision, payload, updated_by, updated_at FROM ${table} WHERE scope = ? AND record_id = ?`)
      .bind(scope, recordId)
      .first<RawRevisionRow>();
    return row ? mapRevision(row) : null;
  }

  function isConstraintConflict(error: unknown): boolean {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    return /constraint|unique|not null|abort/i.test(msg);
  }

  function statementFor(input: SaveRevisionInput, timestamp: string): D1PreparedStatementLike {
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error('expectedRevision must be a non-negative integer.');
    }
    if (input.expectedRevision === 0) {
      return db
        .prepare(
          `INSERT INTO ${table} (scope, record_id, revision, payload, updated_by, updated_at)
           VALUES (?, ?, 1, ?, ?, ?)`,
        )
        .bind(input.scope, input.recordId, input.payload, input.updatedBy, timestamp);
    }
    return db
      .prepare(
        `UPDATE ${table}
         SET revision = revision + 1, payload = ?, updated_by = ?, updated_at = ?
         WHERE scope = ? AND record_id = ? AND revision = ?`,
      )
      .bind(input.payload, input.updatedBy, timestamp, input.scope, input.recordId, input.expectedRevision);
  }

  /**
   * Returns atomic D1 statements for a conditional revision write.
   * On conflict (duplicate create or 0-row update), raises a SQLite/D1 constraint error
   * so `db.batch()` rolls back the entire transaction including sibling statements.
   */
  function statementsFor(input: SaveRevisionInput, timestamp: string): D1PreparedStatementLike[] {
    const primary = statementFor(input, timestamp);
    if (input.expectedRevision === 0) return [primary];
    const guard = db
      .prepare(
        `INSERT INTO ${table} (scope, record_id, revision, payload, updated_by, updated_at)
         SELECT ?, ?, NULL, '', '', '' WHERE changes() = 0`,
      )
      .bind(input.scope, input.recordId);
    return [primary, guard];
  }

  async function save(input: SaveRevisionInput, extraStatements: readonly D1PreparedStatementLike[] = []): Promise<RevisionRecord> {
    const timestamp = input.updatedAt ?? now();
    const stmts = statementsFor(input, timestamp);
    try {
      const results = await db.batch([...stmts, ...extraStatements]);
      const changes = results[0]?.meta?.changes ?? 0;
      if (changes !== 1) {
        const current = await get(input.scope, input.recordId);
        throw new RevisionConflictError({
          scope: input.scope,
          recordId: input.recordId,
          expectedRevision: input.expectedRevision,
          currentRevision: current?.revision ?? null,
        });
      }
    } catch (error) {
      if (error instanceof RevisionConflictError) throw error;
      if (isConstraintConflict(error)) {
        const current = await get(input.scope, input.recordId);
        if ((current?.revision ?? 0) !== input.expectedRevision) {
          throw new RevisionConflictError({
            scope: input.scope,
            recordId: input.recordId,
            expectedRevision: input.expectedRevision,
            currentRevision: current?.revision ?? null,
          });
        }
      }
      throw error;
    }
    return {
      scope: input.scope,
      recordId: input.recordId,
      revision: input.expectedRevision + 1,
      payload: input.payload,
      updatedBy: input.updatedBy,
      updatedAt: timestamp,
    };
  }

  /**
   * Commit multiple conditional revisions atomically in a single D1 `batch()`.
   * Every entry includes a SQL-level CAS guard so any concurrent conflict rolls back the entire batch.
   */
  async function saveBatch(entries: readonly SaveRevisionInput[]): Promise<RevisionRecord[]> {
    if (!entries.length) return [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = `${entry.scope}\0${entry.recordId}`;
      if (seen.has(key)) {
        throw new Error(`Duplicate revision target in batch: ${entry.scope}/${entry.recordId}`);
      }
      seen.add(key);
    }

    const timestamps = entries.map((entry) => entry.updatedAt ?? now());
    const statements: D1PreparedStatementLike[] = [];
    const primaryIndices: number[] = [];
    for (let i = 0; i < entries.length; i++) {
      primaryIndices.push(statements.length);
      statements.push(...statementsFor(entries[i]!, timestamps[i]!));
    }

    try {
      const results = await db.batch(statements);
      for (let i = 0; i < entries.length; i++) {
        const changes = results[primaryIndices[i]!]?.meta?.changes ?? 0;
        if (changes !== 1) {
          const entry = entries[i]!;
          const current = await get(entry.scope, entry.recordId);
          throw new RevisionConflictError({
            scope: entry.scope,
            recordId: entry.recordId,
            expectedRevision: entry.expectedRevision,
            currentRevision: current?.revision ?? null,
          });
        }
      }
    } catch (error) {
      if (error instanceof RevisionConflictError) throw error;
      if (isConstraintConflict(error)) {
        for (const entry of entries) {
          const current = await get(entry.scope, entry.recordId);
          if ((current?.revision ?? 0) !== entry.expectedRevision) {
            throw new RevisionConflictError({
              scope: entry.scope,
              recordId: entry.recordId,
              expectedRevision: entry.expectedRevision,
              currentRevision: current?.revision ?? null,
            });
          }
        }
      }
      throw error;
    }

    return entries.map((entry, idx) => ({
      scope: entry.scope,
      recordId: entry.recordId,
      revision: entry.expectedRevision + 1,
      payload: entry.payload,
      updatedBy: entry.updatedBy,
      updatedAt: timestamps[idx]!,
    }));
  }

  return { ensureSchema, get, save, saveBatch, statementFor, statementsFor };
}

export type AttachmentAction = 'upload' | 'read' | 'list' | 'delete';

export interface AttachmentAuthContext {
  action: AttachmentAction;
  actorId: string;
  scope: string;
  recordId: string;
  attachmentId?: string;
}

export interface AttachmentRecord {
  id: string;
  scope: string;
  recordId: string;
  r2Key: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string;
  createdAt: string;
}

export interface R2AttachmentStoreOptions {
  /** Mandatory authorization check invoked before every upload, read, list, or delete. */
  authorize: (ctx: AttachmentAuthContext) => boolean | Promise<boolean>;
  /** Key prefix inside the R2 bucket (defaults to `'attachments'`). */
  prefix?: string;
  /** Custom D1 metadata table name (defaults to `'mistri_attachments'`). */
  table?: string;
  /** Maximum permitted upload size in bytes (defaults to 25 MiB). */
  maxBytes?: number;
  /** Clock function returning ISO timestamps. */
  now?: () => string;
  /** ID generator for new attachments (defaults to `crypto.randomUUID`). */
  generateId?: () => string;
}

export interface UploadAttachmentInput {
  id?: string;
  actorId: string;
  scope: string;
  recordId: string;
  filename: string;
  contentType: string;
  body: Uint8Array | ArrayBuffer | string;
  /** Optional extra D1 statements executed atomically alongside attachment registration (for example a revision bump). */
  extraStatements?: readonly D1PreparedStatementLike[];
}

export interface GetAttachmentInput {
  actorId: string;
  scope: string;
  recordId: string;
  attachmentId: string;
}

export interface ListAttachmentsInput {
  actorId: string;
  scope: string;
  recordId: string;
}

export interface RemoveAttachmentInput {
  actorId: string;
  scope: string;
  recordId: string;
  attachmentId: string;
  /** Optional extra D1 statements executed atomically alongside metadata removal. */
  extraStatements?: readonly D1PreparedStatementLike[];
}

interface RawAttachmentRow {
  id: string;
  scope: string;
  record_id: string;
  r2_key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  uploaded_by: string;
  created_at: string;
}

function mapAttachment(row: RawAttachmentRow): AttachmentRecord {
  return {
    id: row.id,
    scope: row.scope,
    recordId: row.record_id,
    r2Key: row.r2_key,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    uploadedBy: row.uploaded_by,
    createdAt: row.created_at,
  };
}

function byteLengthOf(body: Uint8Array | ArrayBuffer | string): number {
  if (typeof body === 'string') return new TextEncoder().encode(body).byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  return body.byteLength;
}

/**
 * Create an authorized R2 + D1 attachment provider for plain Cloudflare Workers.
 * Enforces caller authorization on every operation and automatically cleans up orphaned R2 objects
 * if the companion D1 metadata batch fails.
 */
export function createR2AttachmentStore(bucket: R2BucketLike, db: D1DatabaseLike, options: R2AttachmentStoreOptions) {
  const table = assertIdentifier(options.table ?? 'mistri_attachments', 'table');
  const prefix = assertKeySegment(options.prefix ?? 'attachments', 'prefix');
  const maxBytes = options.maxBytes ?? 25 * 1024 * 1024;
  const now = options.now ?? (() => new Date().toISOString());
  const generateId = options.generateId ?? (() => crypto.randomUUID());

  async function requireAuth(ctx: AttachmentAuthContext): Promise<void> {
    const allowed = await options.authorize(ctx);
    if (!allowed) throw new AttachmentForbiddenError({ action: ctx.action, scope: ctx.scope, recordId: ctx.recordId });
  }

  async function ensureSchema(): Promise<void> {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        record_id TEXT NOT NULL,
        r2_key TEXT NOT NULL UNIQUE,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_${table}_scope_record ON ${table} (scope, record_id, created_at)`),
    ]);
  }

  async function upload(input: UploadAttachmentInput): Promise<AttachmentRecord> {
    await requireAuth({
      action: 'upload',
      actorId: input.actorId,
      scope: input.scope,
      recordId: input.recordId,
      attachmentId: input.id,
    });
    const sizeBytes = byteLengthOf(input.body);
    if (sizeBytes > maxBytes) {
      throw new Error(`Attachment exceeds maximum size of ${maxBytes} bytes.`);
    }
    const id = assertKeySegment(input.id ?? generateId(), 'attachmentId');
    const safeScope = assertKeySegment(input.scope, 'scope');
    const safeRecordId = assertKeySegment(input.recordId, 'recordId');
    const r2Key = `${prefix}/${safeScope}/${safeRecordId}/${id}`;
    const createdAt = now();

    await bucket.put(r2Key, input.body, {
      httpMetadata: { contentType: input.contentType },
      customMetadata: {
        attachmentId: id,
        scope: input.scope,
        recordId: input.recordId,
        filename: input.filename,
        uploadedBy: input.actorId,
      },
    });

    const insertStmt = db
      .prepare(
        `INSERT INTO ${table} (id, scope, record_id, r2_key, filename, content_type, size_bytes, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, input.scope, input.recordId, r2Key, input.filename, input.contentType, sizeBytes, input.actorId, createdAt);

    try {
      await db.batch([insertStmt, ...(input.extraStatements ?? [])]);
    } catch (error) {
      // Clean up the orphaned R2 object if D1 batch persistence fails.
      try {
        await bucket.delete(r2Key);
      } catch {
        // Preserve the original D1 error for the caller.
      }
      throw error;
    }

    return {
      id,
      scope: input.scope,
      recordId: input.recordId,
      r2Key,
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes,
      uploadedBy: input.actorId,
      createdAt,
    };
  }

  async function get(input: GetAttachmentInput): Promise<{ attachment: AttachmentRecord; object: R2ObjectBodyLike } | null> {
    await requireAuth({
      action: 'read',
      actorId: input.actorId,
      scope: input.scope,
      recordId: input.recordId,
      attachmentId: input.attachmentId,
    });
    const row = await db
      .prepare(
        `SELECT id, scope, record_id, r2_key, filename, content_type, size_bytes, uploaded_by, created_at
         FROM ${table}
         WHERE id = ? AND scope = ? AND record_id = ?`,
      )
      .bind(input.attachmentId, input.scope, input.recordId)
      .first<RawAttachmentRow>();
    if (!row) return null;
    const object = await bucket.get(row.r2_key);
    if (!object) return null;
    return { attachment: mapAttachment(row), object };
  }

  async function list(input: ListAttachmentsInput): Promise<AttachmentRecord[]> {
    await requireAuth({
      action: 'list',
      actorId: input.actorId,
      scope: input.scope,
      recordId: input.recordId,
    });
    const res = await db
      .prepare(
        `SELECT id, scope, record_id, r2_key, filename, content_type, size_bytes, uploaded_by, created_at
         FROM ${table}
         WHERE scope = ? AND record_id = ?
         ORDER BY created_at ASC`,
      )
      .bind(input.scope, input.recordId)
      .all<RawAttachmentRow>();
    return (res.results ?? []).map(mapAttachment);
  }

  async function remove(input: RemoveAttachmentInput): Promise<boolean> {
    await requireAuth({
      action: 'delete',
      actorId: input.actorId,
      scope: input.scope,
      recordId: input.recordId,
      attachmentId: input.attachmentId,
    });
    const row = await db
      .prepare(`SELECT r2_key FROM ${table} WHERE id = ? AND scope = ? AND record_id = ?`)
      .bind(input.attachmentId, input.scope, input.recordId)
      .first<{ r2_key: string }>();
    if (!row) return false;

    const deleteStmt = db
      .prepare(`DELETE FROM ${table} WHERE id = ? AND scope = ? AND record_id = ?`)
      .bind(input.attachmentId, input.scope, input.recordId);
    const results = await db.batch([deleteStmt, ...(input.extraStatements ?? [])]);
    if ((results[0]?.meta?.changes ?? 0) === 0) return false;

    await bucket.delete(row.r2_key);
    return true;
  }

  /**
   * Sweep orphaned R2 objects under the store prefix that have no corresponding D1 metadata row.
   * Queries D1 in <=50-key chunks (staying well under D1's 100 bind-parameter limit) and skips
   * objects newer than `minAgeMs` (default 60s) when `uploaded` metadata is present so in-flight
   * uploads are never deleted before their D1 metadata commits.
   */
  async function reconcileOrphans(scopeFilterOrOptions?: string | ReconcileOrphansOptions): Promise<string[]> {
    if (!bucket.list) return [];
    const opts: ReconcileOrphansOptions =
      typeof scopeFilterOrOptions === 'string' ? { scope: scopeFilterOrOptions } : (scopeFilterOrOptions ?? {});
    const scanPrefix = opts.scope ? `${prefix}/${assertKeySegment(opts.scope, 'scope')}/` : `${prefix}/`;
    const minAgeMs = opts.minAgeMs ?? 60_000;
    const cutoffMs = Date.parse(now()) - Math.max(0, minAgeMs);
    const D1_IN_CHUNK_SIZE = 50;
    const deleted: string[] = [];
    let cursor: string | undefined;

    do {
      const page = await bucket.list({ prefix: scanPrefix, cursor });
      const candidates = page.objects
        .filter((obj) => {
          if (minAgeMs <= 0 || obj.uploaded === undefined) return true;
          const uploadedMs =
            obj.uploaded instanceof Date
              ? obj.uploaded.getTime()
              : typeof obj.uploaded === 'number'
                ? obj.uploaded
                : Date.parse(obj.uploaded);
          return Number.isFinite(uploadedMs) ? uploadedMs <= cutoffMs : true;
        })
        .map((o) => o.key);

      if (candidates.length) {
        const known = new Set<string>();
        for (let i = 0; i < candidates.length; i += D1_IN_CHUNK_SIZE) {
          const chunk = candidates.slice(i, i + D1_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          const existing = await db
            .prepare(`SELECT r2_key FROM ${table} WHERE r2_key IN (${placeholders})`)
            .bind(...chunk)
            .all<{ r2_key: string }>();
          for (const row of existing.results ?? []) known.add(row.r2_key);
        }
        const orphans = candidates.filter((k) => !known.has(k));
        if (orphans.length) {
          await bucket.delete(orphans);
          deleted.push(...orphans);
        }
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);

    return deleted;
  }

  return { ensureSchema, upload, get, list, remove, reconcileOrphans };
}

/** Compatible with `@mistriwork/mistri`'s `RichTextDraftStore` (`read` / `compareAndSet`) backed by Cloudflare D1. */
export interface D1RichTextDraft {
  version: string;
  state: Uint8Array;
}

export interface D1RichTextDraftStore {
  read(room: string): Promise<D1RichTextDraft | undefined>;
  compareAndSet(room: string, expected: string | null, next: D1RichTextDraft): Promise<boolean>;
}

/**
 * Create a Cloudflare D1-backed `RichTextDraftStore` (`read` + atomic CAS `compareAndSet`)
 * powered by `createD1RevisionStore`, enabling collaborative rich-text sync directly inside
 * a plain Cloudflare Worker with zero container dependencies.
 */
export function createD1RichTextDraftStore(
  db: D1DatabaseLike,
  options: Readonly<{ table?: string; scope?: string; now?: () => string }> = {},
): D1RichTextDraftStore {
  const revisions = createD1RevisionStore(db, {
    ...(options.table ? { table: options.table } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const scope = options.scope ?? 'rich-text';

  return {
    async read(room: string): Promise<D1RichTextDraft | undefined> {
      const record = await revisions.get(scope, room);
      if (!record) return undefined;
      try {
        const parsed = JSON.parse(record.payload) as { version?: unknown; stateB64?: unknown };
        if (typeof parsed.version !== 'string' || typeof parsed.stateB64 !== 'string') return undefined;
        const binary = atob(parsed.stateB64);
        const state = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) state[i] = binary.charCodeAt(i);
        return { version: parsed.version, state };
      } catch {
        return undefined;
      }
    },

    async compareAndSet(room: string, expected: string | null, next: D1RichTextDraft): Promise<boolean> {
      const current = await revisions.get(scope, room);
      if (expected === null) {
        if (current) return false;
      } else {
        if (!current) return false;
        let currentVersion: string | undefined;
        try {
          currentVersion = (JSON.parse(current.payload) as { version?: string }).version;
        } catch {
          return false;
        }
        if (currentVersion !== expected) return false;
      }
      let bin = '';
      for (let i = 0; i < next.state.byteLength; i += 1) bin += String.fromCharCode(next.state[i]!);
      const stateB64 = btoa(bin);
      try {
        await revisions.save({
          scope,
          recordId: room,
          expectedRevision: current ? current.revision : 0,
          payload: JSON.stringify({ version: next.version, stateB64 }),
          updatedBy: 'rich-text',
        });
        return true;
      } catch (error) {
        if (error instanceof RevisionConflictError) return false;
        throw error;
      }
    },
  };
}

export {
  createQueueJobBridge,
  createDurableLeaseCoordinator,
  createD1SessionStore,
  D1_SESSION_STORAGE_SQL,
  type QueueProducerLike,
  type QueueMessageLike,
  type QueueMessageBatchLike,
  type QueuedJobEnvelope,
  type QueueJobBridgeOptions,
  type QueueBatchOutcome,
  type DurableObjectStorageLike,
  type DurableLeaseRecord,
  type DurablePresenceRecord,
  type D1SessionRecord,
} from './workerPrimitives.js';
