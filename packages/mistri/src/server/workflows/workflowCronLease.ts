/**
 * DB-leased cron workflow scheduling and workflow dead-letter queue (DLQ) operations (Epic 2.2):
 * - Exactly-once multi-replica slot claiming over SQLite (`INSERT OR IGNORE`) or PostgreSQL (`ON CONFLICT DO NOTHING`)
 * - Dead-letter queue inspection, replay (re-enqueuing failed/diverged workflow instances), and safe pruning
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { latestSlot, parseEvery, type JobEvery } from '../jobs/jobSchedule.js';
import type { CapturedWorkflow } from './workflowModule.js';

interface PgCronQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
}

/** Backing store for exactly-once cron workflow slot claiming across replicas. */
interface WorkflowCronLeaseStore {
  /** Atomically claim `(workflow, slotMs)` once; returns `true` only to the single winning replica. */
  claimSlot(workflow: string, slotMs: number, ownerId: string, claimedAtMs: number): Promise<boolean>;
  /** Most recently claimed slot timestamp for `workflow`, or `null` if never fired. */
  lastClaimedSlot(workflow: string): Promise<number | null>;
  close?(): void | Promise<void>;
}

/** SQLite-backed cron lease store (multi-process safe under WAL + `PRIMARY KEY (workflow, slot_ms)`). */
export function createSqliteWorkflowCronLeaseStore(dbPath: string): WorkflowCronLeaseStore {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS __mistri_workflow_cron_slots (
      workflow TEXT NOT NULL,
      slot_ms INTEGER NOT NULL,
      owner_id TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (workflow, slot_ms)
    );
  `);
  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO __mistri_workflow_cron_slots (workflow, slot_ms, owner_id, claimed_at) VALUES (?, ?, ?, ?)`,
  );
  const lastStmt = db.prepare(`SELECT MAX(slot_ms) AS slot_ms FROM __mistri_workflow_cron_slots WHERE workflow = ?`);
  return {
    async claimSlot(workflow, slotMs, ownerId, claimedAtMs) {
      const result = insertStmt.run(workflow, slotMs, ownerId, claimedAtMs);
      return Number(result.changes ?? 0) > 0;
    },
    async lastClaimedSlot(workflow) {
      const row = lastStmt.get(workflow) as { slot_ms: number | null } | undefined;
      return row && row.slot_ms !== null ? Number(row.slot_ms) : null;
    },
    close() {
      db.close();
    },
  };
}

/** PostgreSQL-backed cron lease store (`INSERT ... ON CONFLICT DO NOTHING` guarantees single-replica fire). */
export function createPostgresWorkflowCronLeaseStore(pg: PgCronQueryable, schema = 'mistri'): WorkflowCronLeaseStore {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) throw new Error(`Invalid Postgres schema "${schema}".`);
  const table = `"${schema}"."workflow_cron_slots"`;
  let ready = false;
  const ensure = async (): Promise<void> => {
    if (ready) return;
    await pg.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await pg.query(
      `CREATE TABLE IF NOT EXISTS ${table} (workflow text NOT NULL, slot_ms bigint NOT NULL, owner_id text NOT NULL, claimed_at bigint NOT NULL, PRIMARY KEY (workflow, slot_ms))`,
    );
    ready = true;
  };
  return {
    async claimSlot(workflow, slotMs, ownerId, claimedAtMs) {
      await ensure();
      const res = await pg.query(
        `INSERT INTO ${table} (workflow, slot_ms, owner_id, claimed_at) VALUES ($1, $2, $3, $4) ON CONFLICT (workflow, slot_ms) DO NOTHING`,
        [workflow, slotMs, ownerId, claimedAtMs],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async lastClaimedSlot(workflow) {
      await ensure();
      const res = await pg.query(`SELECT MAX(slot_ms) AS slot_ms FROM ${table} WHERE workflow = $1`, [workflow]);
      const raw = res.rows[0]?.slot_ms;
      return raw === null || raw === undefined ? null : Number(raw);
    },
  };
}

interface CronWorkflowFire {
  readonly workflow: string;
  readonly slotMs: number;
  readonly key: string;
}

/**
 * Multi-replica cron workflow scheduler: evaluates every workflow declaring `schedule: { cron, timezone? }`
 * and atomically claims the due slot through `leaseStore` before invoking `startWorkflow`.
 */
export function createWorkflowCronScheduler(options: {
  readonly workflows: readonly CapturedWorkflow[];
  readonly leaseStore: WorkflowCronLeaseStore;
  readonly ownerId?: string;
  readonly now?: () => number;
  readonly startWorkflow: (fire: CronWorkflowFire) => Promise<void>;
}) {
  const ownerId = options.ownerId ?? `replica-${randomUUID().slice(0, 8)}`;
  const now = options.now ?? (() => Date.now());
  const scheduled: Array<{ readonly workflow: CapturedWorkflow; readonly every: JobEvery }> = [];
  for (const wf of options.workflows) {
    if (!wf.schedule) continue;
    scheduled.push({ workflow: wf, every: parseEvery(wf.schedule.cron, wf.schedule.timezone) });
  }

  return {
    get count(): number {
      return scheduled.length;
    },

    /** Evaluate all scheduled workflows at `atMs` (default `now()`) and fire newly claimed due slots once. */
    async tick(atMs = now()): Promise<readonly CronWorkflowFire[]> {
      const fired: CronWorkflowFire[] = [];
      for (const { workflow, every } of scheduled) {
        const slotMs = latestSlot(every, atMs);
        if (slotMs === undefined || slotMs > atMs) continue;
        const last = await options.leaseStore.lastClaimedSlot(workflow.name);
        if (last !== null && slotMs <= last) continue;
        const claimed = await options.leaseStore.claimSlot(workflow.name, slotMs, ownerId, atMs);
        if (!claimed) continue;
        const fire: CronWorkflowFire = Object.freeze({
          workflow: workflow.name,
          slotMs,
          key: `cron:${workflow.name}:${slotMs}`,
        });
        await options.startWorkflow(fire);
        fired.push(fire);
      }
      return fired;
    },
  };
}

/** One dead-lettered workflow record stored for operator inspection and replay. */
interface WorkflowDlqEntry {
  readonly id: string;
  readonly workflow: string;
  readonly instanceId: string;
  readonly state: 'failed' | 'diverged';
  readonly problem: string;
  readonly problemStep: string | null;
  readonly startJson: string;
  readonly replayedCount: number;
  readonly failedAt: string;
  readonly lastReplayedAt: string | null;
}

/** Durable SQLite-backed workflow Dead-Letter Queue (DLQ) store for `mistri flows dlq`. */
export function createSqliteWorkflowDlqStore(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS __mistri_workflow_dlq (
      id TEXT PRIMARY KEY,
      workflow TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('failed', 'diverged')),
      problem TEXT NOT NULL,
      problem_step TEXT,
      start_json TEXT NOT NULL,
      replayed_count INTEGER NOT NULL DEFAULT 0,
      failed_at TEXT NOT NULL,
      last_replayed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS __mistri_workflow_dlq_wf_idx ON __mistri_workflow_dlq (workflow, failed_at DESC);
  `);

  const toEntry = (row: Record<string, unknown>): WorkflowDlqEntry =>
    Object.freeze({
      id: String(row.id),
      workflow: String(row.workflow),
      instanceId: String(row.instance_id),
      state: row.state === 'diverged' ? 'diverged' : 'failed',
      problem: String(row.problem),
      problemStep: row.problem_step === null || row.problem_step === undefined ? null : String(row.problem_step),
      startJson: String(row.start_json),
      replayedCount: Number(row.replayed_count ?? 0),
      failedAt: String(row.failed_at),
      lastReplayedAt: row.last_replayed_at === null || row.last_replayed_at === undefined ? null : String(row.last_replayed_at),
    });

  return {
    record(entry: Omit<WorkflowDlqEntry, 'id' | 'replayedCount' | 'lastReplayedAt'> & { readonly id?: string }): WorkflowDlqEntry {
      const id = entry.id ?? `dlq_${randomUUID()}`;
      db.prepare(
        `INSERT OR REPLACE INTO __mistri_workflow_dlq (id, workflow, instance_id, state, problem, problem_step, start_json, replayed_count, failed_at, last_replayed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)`,
      ).run(id, entry.workflow, entry.instanceId, entry.state, entry.problem, entry.problemStep, entry.startJson, entry.failedAt);
      return this.inspect(id)!;
    },

    list(filter?: { readonly workflow?: string; readonly limit?: number }): readonly WorkflowDlqEntry[] {
      const limit = Math.max(1, Math.min(500, Math.floor(filter?.limit ?? 50)));
      const rows = (
        filter?.workflow
          ? db
              .prepare(`SELECT * FROM __mistri_workflow_dlq WHERE workflow = ? ORDER BY failed_at DESC, id ASC LIMIT ?`)
              .all(filter.workflow, limit)
          : db.prepare(`SELECT * FROM __mistri_workflow_dlq ORDER BY failed_at DESC, id ASC LIMIT ?`).all(limit)
      ) as Array<Record<string, unknown>>;
      return rows.map(toEntry);
    },

    inspect(id: string): WorkflowDlqEntry | null {
      const row = db.prepare(`SELECT * FROM __mistri_workflow_dlq WHERE id = ? OR instance_id = ? LIMIT 1`).get(id, id) as
        | Record<string, unknown>
        | undefined;
      return row ? toEntry(row) : null;
    },

    markReplayed(id: string, atIso = new Date().toISOString()): WorkflowDlqEntry | null {
      const existing = this.inspect(id);
      if (!existing) return null;
      db.prepare(`UPDATE __mistri_workflow_dlq SET replayed_count = replayed_count + 1, last_replayed_at = ? WHERE id = ?`).run(
        atIso,
        existing.id,
      );
      return this.inspect(existing.id);
    },

    purge(filter?: { readonly workflow?: string; readonly beforeIso?: string }): number {
      const clauses: string[] = [];
      const params: string[] = [];
      if (filter?.workflow) {
        clauses.push('workflow = ?');
        params.push(filter.workflow);
      }
      if (filter?.beforeIso) {
        clauses.push('failed_at <= ?');
        params.push(filter.beforeIso);
      }
      const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
      const result = db.prepare(`DELETE FROM __mistri_workflow_dlq${where}`).run(...params);
      return Number(result.changes ?? 0);
    },

    close(): void {
      db.close();
    },
  };
}
