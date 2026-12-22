/**
 * Crash-safe SQLite WAL outbox for durable search indexing (`SearchIndexOutbox`).
 *
 * Persists coalesced `(appId, connection, resource, physical, key, tenant)` indexing jobs
 * to a local SQLite WAL file (`synchronous = FULL`) so process crashes or restarts never
 * silently drop pending search index mutations. Pending entries survive restart and drain
 * automatically with exponential backoff once the server comes back up.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SearchOutboxEntry {
  readonly dedupKey: string;
  readonly appId: string;
  readonly connection: string;
  readonly resource: string;
  readonly physical: string;
  readonly key: Record<string, string | number>;
  readonly tenantColumn?: string;
  readonly tenant?: string;
  readonly dependents: boolean;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly lastError?: string;
}

export interface SearchIndexOutboxOptions {
  /** SQLite file path (or `':memory:'` in tests). */
  readonly path: string;
  /** Clock seam for deterministic testing. */
  readonly now?: () => number;
  /** Maximum attempts before dead-lettering a failing entry (default 8). */
  readonly maxAttempts?: number;
  /** Maximum queued rows retained (default 50_000). */
  readonly maxRows?: number;
}

const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_MAX_ROWS = 50_000;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 60_000;

export class SearchIndexOutbox {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly maxRows: number;
  private closed = false;

  constructor(options: SearchIndexOutboxOptions) {
    this.now = options.now ?? Date.now;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.maxRows = Math.max(100, options.maxRows ?? DEFAULT_MAX_ROWS);
    if (options.path !== ':memory:') {
      mkdirSync(dirname(options.path), { recursive: true });
    }
    this.db = new DatabaseSync(options.path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS search_index_outbox (
        dedup_key TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        connection TEXT NOT NULL,
        resource TEXT NOT NULL,
        physical TEXT NOT NULL,
        key_json TEXT NOT NULL,
        tenant_column TEXT,
        tenant TEXT,
        dependents INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_search_index_outbox_due
        ON search_index_outbox (next_attempt_at, created_at);
    `);
  }

  /** Enqueue or coalesce a search index mutation durably on disk. */
  enqueue(entry: {
    readonly dedupKey: string;
    readonly appId: string;
    readonly connection: string;
    readonly resource: string;
    readonly physical: string;
    readonly key: Record<string, string | number>;
    readonly tenantColumn?: string;
    readonly tenant?: string;
    readonly dependents?: boolean;
  }): void {
    if (this.closed) return;
    const t = this.now();
    const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM search_index_outbox').get() as { n: number };
    if (countRow.n >= this.maxRows) {
      this.db
        .prepare(
          'DELETE FROM search_index_outbox WHERE dedup_key IN (SELECT dedup_key FROM search_index_outbox ORDER BY created_at ASC LIMIT 1)',
        )
        .run();
    }
    this.db
      .prepare(
        `INSERT INTO search_index_outbox
          (dedup_key, app_id, connection, resource, physical, key_json, tenant_column, tenant, dependents, attempts, next_attempt_at, created_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, NULL)
         ON CONFLICT(dedup_key) DO UPDATE SET
          physical = excluded.physical,
          key_json = excluded.key_json,
          tenant_column = excluded.tenant_column,
          tenant = excluded.tenant,
          dependents = CASE WHEN search_index_outbox.dependents = 1 OR excluded.dependents = 1 THEN 1 ELSE 0 END,
          attempts = 0,
          next_attempt_at = 0,
          last_error = NULL`,
      )
      .run(
        entry.dedupKey,
        entry.appId,
        entry.connection,
        entry.resource,
        entry.physical,
        JSON.stringify(entry.key),
        entry.tenantColumn ?? null,
        entry.tenant ?? null,
        entry.dependents ? 1 : 0,
        t,
      );
  }

  /** Read up to `limit` entries whose `next_attempt_at <= now`. */
  claimDue(limit = 64): SearchOutboxEntry[] {
    if (this.closed) return [];
    const t = this.now();
    const rows = this.db
      .prepare(
        `SELECT dedup_key, app_id, connection, resource, physical, key_json, tenant_column, tenant, dependents, attempts, next_attempt_at, last_error
           FROM search_index_outbox
          WHERE next_attempt_at <= ? AND attempts < ?
          ORDER BY next_attempt_at ASC, created_at ASC
          LIMIT ?`,
      )
      .all(t, this.maxAttempts, Math.max(1, Math.floor(limit))) as Array<{
      dedup_key: string;
      app_id: string;
      connection: string;
      resource: string;
      physical: string;
      key_json: string;
      tenant_column: string | null;
      tenant: string | null;
      dependents: number;
      attempts: number;
      next_attempt_at: number;
      last_error: string | null;
    }>;
    const out: SearchOutboxEntry[] = [];
    for (const row of rows) {
      let key: Record<string, string | number> = {};
      try {
        key = JSON.parse(row.key_json) as Record<string, string | number>;
      } catch {
        continue;
      }
      out.push({
        dedupKey: row.dedup_key,
        appId: row.app_id,
        connection: row.connection,
        resource: row.resource,
        physical: row.physical,
        key,
        ...(row.tenant_column ? { tenantColumn: row.tenant_column } : {}),
        ...(row.tenant ? { tenant: row.tenant } : {}),
        dependents: row.dependents === 1,
        attempts: row.attempts,
        nextAttemptAt: row.next_attempt_at,
        ...(row.last_error ? { lastError: row.last_error } : {}),
      });
    }
    return out;
  }

  /** Remove entries that have been successfully indexed. */
  complete(dedupKeys: readonly string[]): void {
    if (this.closed || !dedupKeys.length) return;
    const stmt = this.db.prepare('DELETE FROM search_index_outbox WHERE dedup_key = ?');
    for (const key of dedupKeys) stmt.run(key);
  }

  /** Record a transient failure with bounded exponential backoff. */
  fail(dedupKey: string, errorMessage: string): void {
    if (this.closed) return;
    const row = this.db.prepare('SELECT attempts FROM search_index_outbox WHERE dedup_key = ?').get(dedupKey) as
      | { attempts: number }
      | undefined;
    if (!row) return;
    const nextAttempts = row.attempts + 1;
    const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.min(10, nextAttempts - 1)));
    this.db
      .prepare('UPDATE search_index_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE dedup_key = ?')
      .run(nextAttempts, this.now() + delay, errorMessage.slice(0, 500), dedupKey);
  }

  /** Total pending (non-dead-lettered) entries waiting to be indexed. */
  pendingCount(): number {
    if (this.closed) return 0;
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM search_index_outbox WHERE attempts < ?').get(this.maxAttempts) as {
      n: number;
    };
    return row.n;
  }

  /** Total permanently failed (dead-lettered) entries. */
  deadLetterCount(): number {
    if (this.closed) return 0;
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM search_index_outbox WHERE attempts >= ?').get(this.maxAttempts) as {
      n: number;
    };
    return row.n;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      /* ignore close errors */
    }
  }
}
