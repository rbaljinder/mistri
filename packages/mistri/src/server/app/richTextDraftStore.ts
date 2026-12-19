/**
 * Built-in persistent {@link RichTextDraftStore} implementations for SQLite
 * (`node:sqlite`) and PostgreSQL (`pg`-compatible query runners).
 *
 * Each store enforces atomic compare-and-set semantics (`expected === null`
 * inserts only when absent; non-null `expected` updates only when the stored
 * `version` still matches) so {@link createRichTextSync} can merge concurrent
 * Yjs edits safely across server restarts and multiple app instances.
 */
import { DatabaseSync } from 'node:sqlite';
import type { RichTextDraft, RichTextDraftStore } from './richTextSync.js';

const DEFAULT_TABLE = '__mistri_rich_text_drafts';
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function safeIdentifier(name: string, label: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new RangeError(`Invalid ${label} "${name}": expected letters, digits, and underscores starting with a letter or underscore.`);
  }
  return name;
}

function quoteSqlite(name: string): string {
  return `"${safeIdentifier(name, 'SQLite table name')}"`;
}

function quotePostgres(schema: string | undefined, table: string): string {
  const safeTable = `"${safeIdentifier(table, 'PostgreSQL table name')}"`;
  if (!schema) return safeTable;
  return `"${safeIdentifier(schema, 'PostgreSQL schema name')}".${safeTable}`;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError('Stored rich text draft state is not binary.');
}

/** Minimal PostgreSQL query runner accepted by {@link createPostgresRichTextDraftStore}. */
export interface RichTextPgQuery {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

/** Options for {@link createSqliteRichTextDraftStore}. */
export interface SqliteRichTextDraftStoreOptions {
  /** Backing table name. Defaults to `__mistri_rich_text_drafts`. */
  readonly table?: string;
  /** Create the backing table automatically when opening the store. Defaults to `true`. */
  readonly autoMigrate?: boolean;
}

/** Options for {@link createPostgresRichTextDraftStore}. */
export interface PostgresRichTextDraftStoreOptions {
  /** Optional PostgreSQL schema name (e.g. `public`). */
  readonly schema?: string;
  /** Backing table name. Defaults to `__mistri_rich_text_drafts`. */
  readonly table?: string;
  /** Create the backing table lazily on first access. Defaults to `true`. */
  readonly autoMigrate?: boolean;
}

/** Persistent {@link RichTextDraftStore} with explicit room deletion and lifecycle cleanup. */
export interface ManagedRichTextDraftStore extends RichTextDraftStore {
  /** Ensure the backing drafts table exists. */
  migrate(): Promise<void>;
  /** Delete the unpublished draft for `room`, e.g. after publishing to a business record. */
  delete(room: string): Promise<boolean>;
  /** Release owned resources (closes the SQLite connection only when opened from a file path). */
  close(): Promise<void>;
}

function migrateSqliteRichTextDraftStore(db: DatabaseSync, options: Pick<SqliteRichTextDraftStoreOptions, 'table'> = {}): void {
  const table = quoteSqlite(options.table ?? DEFAULT_TABLE);
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${table} (
      room TEXT PRIMARY KEY NOT NULL,
      version TEXT NOT NULL,
      state BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
  );
}

async function migratePostgresRichTextDraftStore(
  client: RichTextPgQuery,
  options: Pick<PostgresRichTextDraftStoreOptions, 'schema' | 'table'> = {},
): Promise<void> {
  const table = quotePostgres(options.schema, options.table ?? DEFAULT_TABLE);
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${table} (
      room TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      state BYTEA NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
  );
}

/**
 * Open a SQLite-backed {@link RichTextDraftStore} from a file path (including
 * `':memory:'`) or an existing `node:sqlite` `DatabaseSync` connection.
 */
export function createSqliteRichTextDraftStore(
  pathOrDb: string | DatabaseSync,
  options: SqliteRichTextDraftStoreOptions = {},
): ManagedRichTextDraftStore {
  const tableName = safeIdentifier(options.table ?? DEFAULT_TABLE, 'SQLite table name');
  const table = quoteSqlite(tableName);
  const owned = typeof pathOrDb === 'string';
  const db = owned ? new DatabaseSync(pathOrDb) : pathOrDb;
  if (owned) {
    db.exec('PRAGMA busy_timeout = 5000');
    if (pathOrDb !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  }
  let migrated = false;
  const ensureMigrated = () => {
    if (migrated) return;
    migrateSqliteRichTextDraftStore(db, { table: tableName });
    migrated = true;
  };
  if (options.autoMigrate !== false) ensureMigrated();

  return {
    async migrate() {
      ensureMigrated();
    },
    async read(room: string): Promise<RichTextDraft | undefined> {
      const row = db.prepare(`SELECT version, state FROM ${table} WHERE room = ?`).get(room) as
        | { version: string; state: Uint8Array }
        | undefined;
      if (!row) return undefined;
      return { version: String(row.version), state: new Uint8Array(toBytes(row.state)) };
    },
    async compareAndSet(room: string, expected: string | null, next: RichTextDraft): Promise<boolean> {
      const now = Date.now();
      const payload = Buffer.from(next.state.buffer, next.state.byteOffset, next.state.byteLength);
      if (expected === null) {
        const result = db
          .prepare(`INSERT OR IGNORE INTO ${table} (room, version, state, updated_at) VALUES (?, ?, ?, ?)`)
          .run(room, next.version, payload, now);
        return Number(result.changes) === 1;
      }
      const result = db
        .prepare(`UPDATE ${table} SET version = ?, state = ?, updated_at = ? WHERE room = ? AND version = ?`)
        .run(next.version, payload, now, room, expected);
      return Number(result.changes) === 1;
    },
    async delete(room: string): Promise<boolean> {
      const result = db.prepare(`DELETE FROM ${table} WHERE room = ?`).run(room);
      return Number(result.changes) > 0;
    },
    async close(): Promise<void> {
      if (owned) db.close();
    },
  };
}

/**
 * Create a PostgreSQL-backed {@link RichTextDraftStore} over any `pg.Pool`,
 * `pg.Client`, or compatible {@link RichTextPgQuery} runner.
 */
export function createPostgresRichTextDraftStore(
  client: RichTextPgQuery,
  options: PostgresRichTextDraftStoreOptions = {},
): ManagedRichTextDraftStore {
  const table = quotePostgres(options.schema, options.table ?? DEFAULT_TABLE);
  const autoMigrate = options.autoMigrate !== false;
  let ready: Promise<void> | undefined;

  const ensureReady = async () => {
    if (!autoMigrate) return;
    if (!ready) {
      ready = migratePostgresRichTextDraftStore(client, options).catch((error) => {
        ready = undefined;
        throw error;
      });
    }
    await ready;
  };

  return {
    async migrate() {
      await migratePostgresRichTextDraftStore(client, options);
      ready = Promise.resolve();
    },
    async read(room: string): Promise<RichTextDraft | undefined> {
      await ensureReady();
      const result = await client.query(`SELECT version, state FROM ${table} WHERE room = $1`, [room]);
      const row = result.rows[0];
      if (!row) return undefined;
      return { version: String(row.version), state: new Uint8Array(toBytes(row.state)) };
    },
    async compareAndSet(room: string, expected: string | null, next: RichTextDraft): Promise<boolean> {
      await ensureReady();
      const now = Date.now();
      const payload = Buffer.from(next.state.buffer, next.state.byteOffset, next.state.byteLength);
      if (expected === null) {
        const result = await client.query(
          `INSERT INTO ${table} (room, version, state, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (room) DO NOTHING RETURNING room`,
          [room, next.version, payload, now],
        );
        return result.rows.length === 1;
      }
      const result = await client.query(
        `UPDATE ${table} SET version = $2, state = $3, updated_at = $4 WHERE room = $1 AND version = $5 RETURNING room`,
        [room, next.version, payload, now, expected],
      );
      return result.rows.length === 1;
    },
    async delete(room: string): Promise<boolean> {
      await ensureReady();
      const result = await client.query(`DELETE FROM ${table} WHERE room = $1 RETURNING room`, [room]);
      return result.rows.length > 0;
    },
    async close(): Promise<void> {
      // Caller owns the PostgreSQL pool or client lifecycle.
    },
  };
}
