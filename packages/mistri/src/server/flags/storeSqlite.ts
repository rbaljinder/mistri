/**
 * SQLite flag control store (`__mistri_flag_*`), mirroring `storePostgres.ts`'s
 * `FlagStore` contract so single-node and standalone apps can run feature flags
 * without requiring PostgreSQL.
 */
import { DatabaseSync } from 'node:sqlite';
import {
  normalizeFlagCatalog,
  normalizeFlagScope,
  normalizeFlagSnapshot,
  type FlagCatalog,
  type FlagOverrideSnapshot,
  type FlagScope,
} from '../../shared/appFlags.js';
import {
  FlagRevisionConflict,
  FlagStoreUnavailable,
  flagStoreRecord,
  normalizeFlagHistoryQuery,
  normalizeFlagStoreBinding,
  normalizeFlagStoreMutation,
  type FlagHistoryEntry,
  type FlagStore,
  type FlagStoreBinding,
} from './store.js';

export interface SqliteFlagStoreOptions {
  /** SQLite file path, `sqlite://...`, or `:memory:`. */
  readonly url: string;
  readonly binding: FlagStoreBinding;
}

const P = '__mistri_flag_';
const META = `"${P}binding"`;
const STATE = `"${P}state"`;
const AUDIT = `"${P}audit"`;
const LIMIT = 1_048_576;
const VERSION = 1;

function normalizeSqlitePath(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || /^postgres(ql)?:\/\//i.test(trimmed)) throw new FlagStoreUnavailable();
  if (trimmed === ':memory:') return ':memory:';
  if (trimmed.startsWith('sqlite://')) return trimmed.slice('sqlite://'.length);
  if (trimmed.startsWith('sqlite:')) return trimmed.slice('sqlite:'.length);
  return trimmed;
}

function optionsOf(input: unknown): { readonly path: string; readonly binding: FlagStoreBinding } {
  const value = flagStoreRecord(input, ['url', 'binding']);
  if (typeof value.url !== 'string') throw new FlagStoreUnavailable();
  return Object.freeze({ path: normalizeSqlitePath(value.url), binding: normalizeFlagStoreBinding(value.binding) });
}

const keyOf = (binding: FlagStoreBinding, scope: FlagScope): readonly string[] => [
  binding.suiteId,
  binding.deploymentId,
  scope.appId,
  scope.environment,
  scope.tenantId ?? '',
];

const serialized = (snapshot: FlagOverrideSnapshot): string => {
  const json = JSON.stringify({ overrides: snapshot.overrides });
  if (Buffer.byteLength(json) > LIMIT) throw new FlagStoreUnavailable();
  return json;
};

function snapshotOf(raw: unknown, scope: FlagScope, catalog: FlagCatalog, revision: number): FlagOverrideSnapshot {
  if (typeof raw !== 'string') throw new FlagStoreUnavailable();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FlagStoreUnavailable();
  }
  const obj = flagStoreRecord(parsed, ['overrides']);
  return normalizeFlagSnapshot({ ...scope, revision, overrides: obj.overrides }, catalog);
}

function entryOf(row: Record<string, unknown>, scope: FlagScope, catalog: FlagCatalog): FlagHistoryEntry {
  const revision = Number(row.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new FlagStoreUnavailable();
  const operation = String(row.operation);
  if (operation !== 'set' && operation !== 'kill' && operation !== 'revert' && operation !== 'decide') {
    throw new FlagStoreUnavailable();
  }
  const revertRevision = row.revert_revision === null || row.revert_revision === undefined ? null : Number(row.revert_revision);
  const evidence =
    operation === 'decide' && typeof row.decision_evidence === 'string'
      ? (JSON.parse(row.decision_evidence) as FlagHistoryEntry['evidence'])
      : undefined;
  return Object.freeze({
    scope,
    revision,
    flagId: String(row.flag_id),
    operation,
    actorId: String(row.actor_id),
    reason: String(row.reason),
    at: String(row.at),
    revertRevision,
    ...(evidence ? { evidence } : {}),
    before: snapshotOf(row.before_snapshot, scope, catalog, revision - 1),
    after: snapshotOf(row.after_snapshot, scope, catalog, revision),
  });
}

function initSchema(db: DatabaseSync, binding: FlagStoreBinding): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS ${META} (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      version INTEGER NOT NULL CHECK (version = ${VERSION}),
      suite_id TEXT NOT NULL,
      deployment_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${STATE} (
      suite_id TEXT NOT NULL,
      deployment_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      tenant_key TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 0),
      snapshot TEXT NOT NULL,
      PRIMARY KEY (suite_id, deployment_id, app_id, environment, tenant_key)
    );
    CREATE TABLE IF NOT EXISTS ${AUDIT} (
      suite_id TEXT NOT NULL,
      deployment_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      environment TEXT NOT NULL,
      tenant_key TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      flag_id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('set', 'kill', 'revert', 'decide')),
      actor_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      at TEXT NOT NULL,
      revert_revision INTEGER,
      before_snapshot TEXT NOT NULL,
      after_snapshot TEXT NOT NULL,
      decision_evidence TEXT,
      PRIMARY KEY (suite_id, deployment_id, app_id, environment, tenant_key, revision)
    );
    CREATE TRIGGER IF NOT EXISTS "${P}audit_no_update" BEFORE UPDATE ON ${AUDIT}
    BEGIN SELECT RAISE(ABORT, 'Flag control audit is append-only.'); END;
    CREATE TRIGGER IF NOT EXISTS "${P}audit_no_delete" BEFORE DELETE ON ${AUDIT}
    BEGIN SELECT RAISE(ABORT, 'Flag control audit is append-only.'); END;
  `);
  const existing = db.prepare(`SELECT version, suite_id, deployment_id FROM ${META} WHERE singleton = 1`).get() as
    | { version: number; suite_id: string; deployment_id: string }
    | undefined;
  if (!existing) {
    db.prepare(`INSERT INTO ${META} (singleton, version, suite_id, deployment_id) VALUES (1, ?, ?, ?)`).run(
      VERSION,
      binding.suiteId,
      binding.deploymentId,
    );
  } else if (existing.version !== VERSION || existing.suite_id !== binding.suiteId || existing.deployment_id !== binding.deploymentId) {
    throw new FlagStoreUnavailable('SQLite flag store binding does not match this suite/deployment.');
  }
}

/** Provision a SQLite flag control database idempotently. */
export async function provisionSqliteFlagStore(input: SqliteFlagStoreOptions): Promise<void> {
  const { path, binding } = optionsOf(input);
  const db = new DatabaseSync(path);
  try {
    initSchema(db, binding);
  } finally {
    db.close();
  }
}

/** Open a provisioned SQLite flag control database implementing the `FlagStore` contract. */
export async function openSqliteFlagStore(input: SqliteFlagStoreOptions): Promise<FlagStore> {
  const { path, binding } = optionsOf(input);
  const db = new DatabaseSync(path);
  try {
    if (path === ':memory:') {
      initSchema(db, binding);
    } else {
      const existing = db.prepare(`SELECT version, suite_id, deployment_id FROM ${META} WHERE singleton = 1`).get() as
        | { version: number; suite_id: string; deployment_id: string }
        | undefined;
      if (
        !existing ||
        existing.version !== VERSION ||
        existing.suite_id !== binding.suiteId ||
        existing.deployment_id !== binding.deploymentId
      ) {
        throw new FlagStoreUnavailable('SQLite flag store is not provisioned or does not match binding.');
      }
    }
  } catch (error) {
    db.close();
    throw error instanceof FlagStoreUnavailable ? error : new FlagStoreUnavailable();
  }

  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new FlagStoreUnavailable();
  };

  const selectState = db.prepare(
    `SELECT revision, snapshot FROM ${STATE} WHERE suite_id = ? AND deployment_id = ? AND app_id = ? AND environment = ? AND tenant_key = ?`,
  );
  const insertEmptyState = db.prepare(
    `INSERT OR IGNORE INTO ${STATE} (suite_id, deployment_id, app_id, environment, tenant_key, revision, snapshot) VALUES (?, ?, ?, ?, ?, 0, ?)`,
  );
  const updateState = db.prepare(
    `UPDATE ${STATE} SET revision = ?, snapshot = ? WHERE suite_id = ? AND deployment_id = ? AND app_id = ? AND environment = ? AND tenant_key = ? AND revision = ?`,
  );
  const insertAudit = db.prepare(
    `INSERT INTO ${AUDIT} (suite_id, deployment_id, app_id, environment, tenant_key, revision, flag_id, operation, actor_id, reason, at, revert_revision, before_snapshot, after_snapshot, decision_evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectHistory = db.prepare(
    `SELECT * FROM ${AUDIT} WHERE suite_id = ? AND deployment_id = ? AND app_id = ? AND environment = ? AND tenant_key = ? AND flag_id = ? AND (? IS NULL OR revision < ?) ORDER BY revision DESC LIMIT ?`,
  );
  const selectAuditRevision = db.prepare(
    `SELECT * FROM ${AUDIT} WHERE suite_id = ? AND deployment_id = ? AND app_id = ? AND environment = ? AND tenant_key = ? AND flag_id = ? AND revision = ?`,
  );

  const readSnapshot = (scope: FlagScope, catalog: FlagCatalog): FlagOverrideSnapshot => {
    const row = selectState.get(...keyOf(binding, scope)) as { revision: number; snapshot: string } | undefined;
    return row
      ? snapshotOf(row.snapshot, scope, catalog, Number(row.revision))
      : normalizeFlagSnapshot({ ...scope, revision: 0, overrides: {} }, catalog);
  };

  let writeChain: Promise<unknown> = Promise.resolve();

  return Object.freeze({
    binding,
    async read(inputScope, inputCatalog) {
      ensureOpen();
      const scope = normalizeFlagScope(inputScope);
      const catalog = normalizeFlagCatalog(inputCatalog);
      return readSnapshot(scope, catalog);
    },
    async readRequestScopes(inputScope, inputCatalog) {
      ensureOpen();
      const scope = normalizeFlagScope(inputScope);
      const catalog = normalizeFlagCatalog(inputCatalog);
      const global = readSnapshot({ ...scope, tenantId: null }, catalog);
      const tenant = scope.tenantId === null ? null : readSnapshot(scope, catalog);
      return Object.freeze({ global, tenant });
    },
    async history(inputScope, inputCatalog, inputQuery) {
      ensureOpen();
      const scope = normalizeFlagScope(inputScope);
      const catalog = normalizeFlagCatalog(inputCatalog);
      const query = normalizeFlagHistoryQuery(inputQuery, catalog);
      const rows = selectHistory.all(
        ...keyOf(binding, scope),
        query.flagId,
        query.beforeRevision ?? null,
        query.beforeRevision ?? null,
        query.limit + 1,
      ) as Record<string, unknown>[];
      const entries = rows.slice(0, query.limit).map((row) => entryOf(row, scope, catalog));
      return Object.freeze({
        entries: Object.freeze(entries),
        nextBeforeRevision: rows.length > query.limit ? entries.at(-1)!.revision : null,
      });
    },
    mutate(inputChange, beforeCommit) {
      const change = normalizeFlagStoreMutation(inputChange);
      if (typeof beforeCommit !== 'function') return Promise.reject(new FlagStoreUnavailable());
      const run = async (): Promise<FlagHistoryEntry> => {
        ensureOpen();
        const { scope, catalog, flagId } = change;
        const values = keyOf(binding, scope);
        const empty = normalizeFlagSnapshot({ ...scope, revision: 0, overrides: {} }, catalog);
        db.exec('BEGIN IMMEDIATE');
        try {
          insertEmptyState.run(...values, serialized(empty));
          const row = selectState.get(...values) as { revision: number; snapshot: string } | undefined;
          if (!row) throw new FlagStoreUnavailable();
          const revision = Number(row.revision);
          if (revision !== change.expectedRevision) throw new FlagRevisionConflict();
          const before = snapshotOf(row.snapshot, scope, catalog, revision);
          const overrides = { ...before.overrides };
          if (change.operation === 'set') overrides[flagId] = change.override;
          else if (change.operation === 'decide') overrides[flagId] = { value: change.evidence.winnerVariant };
          else if (change.operation === 'kill') overrides[flagId] = { ...overrides[flagId], disabled: true };
          else if (change.revertRevision === 0) delete overrides[flagId];
          else {
            if (change.revertRevision > revision) throw new FlagStoreUnavailable();
            const prevRow = selectAuditRevision.get(...values, flagId, change.revertRevision) as Record<string, unknown> | undefined;
            if (!prevRow) throw new FlagStoreUnavailable();
            const restored = entryOf(prevRow, scope, catalog).after.overrides[flagId];
            if (restored) overrides[flagId] = restored;
            else delete overrides[flagId];
          }
          const after = normalizeFlagSnapshot({ ...scope, revision: revision + 1, overrides }, catalog);
          const beforeJson = serialized(before);
          const afterJson = serialized(after);
          const updated = updateState.run(after.revision, afterJson, ...values, revision);
          if (Number(updated.changes) !== 1) throw new FlagRevisionConflict();
          const at = new Date().toISOString();
          const evidenceJson = change.operation === 'decide' ? JSON.stringify(change.evidence) : null;
          const revertRev = change.operation === 'revert' ? change.revertRevision : null;
          insertAudit.run(
            ...values,
            after.revision,
            flagId,
            change.operation,
            change.actorId,
            change.reason,
            at,
            revertRev,
            beforeJson,
            afterJson,
            evidenceJson,
          );
          await beforeCommit();
          db.exec('COMMIT');
          return Object.freeze({
            scope,
            revision: after.revision,
            flagId,
            operation: change.operation,
            actorId: change.actorId,
            reason: change.reason,
            at,
            revertRevision: revertRev,
            ...(change.operation === 'decide' ? { evidence: change.evidence } : {}),
            before,
            after,
          });
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Ignore rollback error if transaction already closed.
          }
          throw error;
        }
      };
      const chained = writeChain.then(run, run);
      writeChain = chained.catch(() => {});
      return chained;
    },
    async close() {
      if (closed) return;
      closed = true;
      await writeChain.catch(() => {});
      db.close();
    },
  } satisfies FlagStore);
}
