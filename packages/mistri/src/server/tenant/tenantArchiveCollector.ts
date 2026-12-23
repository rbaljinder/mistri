/**
 * Database-backed verifiable tenant archive collector for SQLite and PostgreSQL.
 *
 * Reads ONLY tables declared `{ kind: 'tenant', column }` in the tenant policy's
 * ownership map, strictly scoped by `WHERE <tenantColumn> = $tenantId`, ordered
 * deterministically by primary key (or `rowid` / `ctid` fallback) so canonical
 * NDJSON files and SHA-256 digests are reproducible across runs.
 *
 * Security invariants:
 * - Never exports `kind: 'platform'` or `kind: 'global'` tables, and fails closed
 *   if a caller explicitly requests a non-tenant-owned or unknown table.
 * - Rejects internal `__mistri_*` tables and unsafe SQL identifiers. An export of every table
 *   adds the tenant's own insert receipts (../../adapters/receipts/archivedInsertReceipts.ts) and its members' saved
 *   views (../../adapters/savedViews/tenantSavedViewRows.ts).
 * - Always binds `tenantId` as a parameterized SQL operand (never interpolated).
 * - Enforces bounded per-table and total row ceilings (`413`) to prevent memory
 *   exhaustion on large tenants.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { ARCHIVED_RECEIPTS, postgresArchivedReceipts, sqliteArchivedReceipts } from '../../adapters/receipts/archivedInsertReceipts.js';
import { ARCHIVED_VIEWS, postgresArchivedViews, sqliteArchivedViews } from '../../adapters/savedViews/tenantSavedViewRows.js';
import type { ResourceOwnership } from './tenantOwnership.js';
import { buildSignedTenantArchiveManifest, buildTenantArchive, canonicalJson, type TenantArchive } from './tenantArchive.js';

const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const PRIVATE_TABLE_PREFIX = '__mistri_';
const DEFAULT_MAX_ROWS = 100_000;
const DEFAULT_MAX_ROWS_PER_TABLE = 50_000;
const DEFAULT_POSTGRES_SCHEMA = 'public';

export type TenantArchiveSource =
  | { readonly sqlite: string | DatabaseSync }
  | { readonly postgres: string | PgQuery; readonly schema?: string }
  | { readonly path: string }
  | { readonly url: string; readonly schema?: string };

interface CollectTenantArchiveOptions {
  readonly app: string;
  readonly tenantId: string;
  readonly ownership: Readonly<Record<string, ResourceOwnership>>;
  readonly source: TenantArchiveSource;
  /** Optional logical-to-physical table mapping (e.g. `TenantOwnershipSnapshot.resources`). */
  readonly resources?: Readonly<Record<string, string>>;
  /** Optional subset of tenant-owned tables to export (exports all tenant-owned tables when omitted). */
  readonly tables?: readonly string[];
  /** Maximum total rows exported across all tables (default `100_000`). */
  readonly maxRows?: number;
  /** Maximum rows exported per individual table (default `50_000`). */
  readonly maxRowsPerTable?: number;
  /** Optional HMAC-SHA256 signing key for manifest signing. */
  readonly signingKey?: string;
  /** Alias for `signingKey`. */
  readonly secret?: string;
  /** Alias for `signingKey` matching `buildTenantArchive`. */
  readonly signingSecret?: string;
  /** Optional key identifier included in the manifest signature metadata. */
  readonly keyId?: string;
  /** Optional explicit export timestamp for deterministic manifests. */
  readonly exportedAt?: Date | string;
}

interface CollectTenantArchivePreviewOptions {
  readonly app: string;
  readonly tenantId: string;
  readonly ownership: Readonly<Record<string, ResourceOwnership>>;
  readonly source: TenantArchiveSource;
  /** Optional logical-to-physical table mapping (e.g. `TenantOwnershipSnapshot.resources`). */
  readonly resources?: Readonly<Record<string, string>>;
  /** Optional subset of tenant-owned tables to inspect. */
  readonly tables?: readonly string[];
}

interface TenantArchiveTablePreview {
  readonly name: string;
  readonly tenantColumn: string;
  readonly rowCount: number;
}

interface TenantArchivePreview {
  readonly app: string;
  readonly tenantId: string;
  readonly tables: readonly TenantArchiveTablePreview[];
  readonly totalRows: number;
}

type TenantArchiveCollectionErrorCode =
  | 'invalid_app'
  | 'invalid_tenant'
  | 'invalid_table'
  | 'table_not_exportable'
  | 'row_limit_exceeded'
  | 'invalid_source';

export class TenantArchiveCollectionError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: TenantArchiveCollectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TenantArchiveCollectionError';
  }
}

interface ExportTargetTable {
  readonly logicalName: string;
  readonly tenantColumn: string;
  readonly physicalName: string;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertNonEmptyText(value: string, field: 'app' | 'tenantId'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || hasControlChars(value)) {
    throw new TenantArchiveCollectionError(
      400,
      field === 'app' ? 'invalid_app' : 'invalid_tenant',
      `Tenant archive requires a valid non-empty ${field}.`,
    );
  }
  return value.trim();
}

function assertSqlIdent(name: string, kind: string): string {
  if (typeof name !== 'string' || !SAFE_SQL_IDENT.test(name)) {
    throw new TenantArchiveCollectionError(400, 'invalid_table', `Invalid ${kind} identifier "${String(name)}".`);
  }
  return name;
}

function assertNotPrivateTable(name: string): void {
  if (name.toLowerCase().startsWith(PRIVATE_TABLE_PREFIX)) {
    throw new TenantArchiveCollectionError(400, 'table_not_exportable', `Internal table "${name}" cannot be exported.`);
  }
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function resolveExportTargets(
  ownership: Readonly<Record<string, ResourceOwnership>>,
  resources?: Readonly<Record<string, string>>,
  requestedTables?: readonly string[],
): readonly ExportTargetTable[] {
  if (!ownership || typeof ownership !== 'object') {
    throw new TenantArchiveCollectionError(400, 'invalid_table', 'Tenant archive requires a valid ownership map.');
  }

  const tenantOwned = new Map<string, ExportTargetTable>();
  for (const [logicalName, rule] of Object.entries(ownership)) {
    if (!rule || typeof rule !== 'object' || rule.kind !== 'tenant') continue;
    assertSqlIdent(logicalName, 'table');
    assertNotPrivateTable(logicalName);
    const tenantColumn = assertSqlIdent(rule.column, 'tenant ownership column');
    const physicalName = resources?.[logicalName] ?? logicalName;
    if (typeof physicalName !== 'string' || !physicalName.trim()) {
      throw new TenantArchiveCollectionError(400, 'invalid_table', `Invalid physical table mapping for "${logicalName}".`);
    }
    tenantOwned.set(logicalName, {
      logicalName,
      tenantColumn,
      physicalName: physicalName.trim(),
    });
  }

  if (requestedTables !== undefined) {
    if (!Array.isArray(requestedTables)) {
      throw new TenantArchiveCollectionError(400, 'invalid_table', '"tables" must be an array of tenant-owned table names.');
    }
    const selected = new Map<string, ExportTargetTable>();
    for (const rawName of requestedTables) {
      if (typeof rawName !== 'string' || !rawName.trim()) {
        throw new TenantArchiveCollectionError(400, 'invalid_table', 'Each requested table name must be a non-empty string.');
      }
      const name = rawName.trim();
      const target = tenantOwned.get(name);
      if (!target) {
        const rule = ownership[name];
        const detail =
          rule?.kind === 'platform'
            ? `Table "${name}" is platform-owned and cannot be included in a tenant archive.`
            : rule?.kind === 'global'
              ? `Table "${name}" is global read-only data and cannot be included in a tenant archive.`
              : `Table "${name}" is not an exportable tenant-owned table.`;
        throw new TenantArchiveCollectionError(400, 'table_not_exportable', detail);
      }
      selected.set(name, target);
    }
    return Object.freeze([...selected.values()].sort((a, b) => byText(a.logicalName, b.logicalName)));
  }

  return Object.freeze([...tenantOwned.values()].sort((a, b) => byText(a.logicalName, b.logicalName)));
}

function resolvePostgresTarget(physicalName: string, defaultSchema: string): { readonly schema: string; readonly table: string } {
  const parts = physicalName.split('.');
  if (parts.length === 1) {
    const schema = assertSqlIdent(defaultSchema, 'PostgreSQL schema');
    const table = assertSqlIdent(parts[0]!, 'PostgreSQL table');
    assertNotPrivateTable(table);
    return { schema, table };
  }
  if (parts.length === 2) {
    const schema = assertSqlIdent(parts[0]!, 'PostgreSQL schema');
    const table = assertSqlIdent(parts[1]!, 'PostgreSQL table');
    assertNotPrivateTable(table);
    return { schema, table };
  }
  throw new TenantArchiveCollectionError(400, 'invalid_table', `Invalid PostgreSQL physical table name "${physicalName}".`);
}

function resolveSqliteTarget(physicalName: string): string {
  const table = assertSqlIdent(physicalName, 'SQLite table');
  assertNotPrivateTable(table);
  return table;
}

type NormalizedSource =
  | { readonly dialect: 'sqlite'; readonly db: DatabaseSync; readonly close: () => void }
  | {
      readonly dialect: 'postgres';
      readonly schema: string;
      readonly run: <T>(fn: (client: PgQuery) => Promise<T>) => Promise<T>;
    };

// All related tables must describe one committed state, even if writes continue during export.
function postgresSource(url: string, schema: string): NormalizedSource {
  if (!/^postgres(ql)?:\/\//i.test(url)) {
    throw new TenantArchiveCollectionError(400, 'invalid_source', 'PostgreSQL source requires a postgres:// URL.');
  }
  return {
    dialect: 'postgres',
    schema,
    run: async <T>(fn: (client: PgQuery) => Promise<T>): Promise<T> => {
      const manager = sharedPgConnections(url, { readersOnly: true });
      try {
        return await manager.withReadClient(async (client) => {
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          try {
            const result = await fn(client);
            await client.query('COMMIT');
            return result;
          } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
          }
        });
      } finally {
        await manager.close();
      }
    },
  };
}

function openSource(source: TenantArchiveSource): NormalizedSource {
  if (!source || typeof source !== 'object') {
    throw new TenantArchiveCollectionError(400, 'invalid_source', 'Tenant archive requires a SQLite or PostgreSQL source.');
  }

  if ('sqlite' in source && source.sqlite !== undefined) {
    if (typeof source.sqlite === 'string') {
      if (!source.sqlite.trim()) {
        throw new TenantArchiveCollectionError(400, 'invalid_source', 'SQLite source path must be non-empty.');
      }
      if (source.sqlite !== ':memory:' && !existsSync(source.sqlite)) {
        throw new TenantArchiveCollectionError(400, 'invalid_source', `SQLite database file not found: ${source.sqlite}`);
      }
      const db = new DatabaseSync(source.sqlite, source.sqlite === ':memory:' ? undefined : { readOnly: true });
      return { dialect: 'sqlite', db, close: () => db.close() };
    }
    if (source.sqlite && typeof source.sqlite.prepare === 'function') {
      return { dialect: 'sqlite', db: source.sqlite, close: () => {} };
    }
    throw new TenantArchiveCollectionError(400, 'invalid_source', 'Invalid SQLite database handle.');
  }

  if ('path' in source && typeof source.path === 'string') {
    if (!source.path.trim()) {
      throw new TenantArchiveCollectionError(400, 'invalid_source', 'SQLite source path must be non-empty.');
    }
    if (source.path !== ':memory:' && !existsSync(source.path)) {
      throw new TenantArchiveCollectionError(400, 'invalid_source', `SQLite database file not found: ${source.path}`);
    }
    const db = new DatabaseSync(source.path, source.path === ':memory:' ? undefined : { readOnly: true });
    return { dialect: 'sqlite', db, close: () => db.close() };
  }

  if ('postgres' in source && source.postgres !== undefined) {
    const schema = assertSqlIdent(source.schema ?? DEFAULT_POSTGRES_SCHEMA, 'PostgreSQL schema');
    if (typeof source.postgres === 'string') {
      return postgresSource(source.postgres, schema);
    }
    // A supplied query handle may already be in a transaction. Its owner controls isolation.
    if (source.postgres && typeof source.postgres.query === 'function') {
      const client = source.postgres;
      return {
        dialect: 'postgres',
        schema,
        run: <T>(fn: (c: PgQuery) => Promise<T>) => fn(client),
      };
    }
    throw new TenantArchiveCollectionError(400, 'invalid_source', 'Invalid PostgreSQL query handle.');
  }

  if ('url' in source && typeof source.url === 'string') {
    return postgresSource(source.url, assertSqlIdent(source.schema ?? DEFAULT_POSTGRES_SCHEMA, 'PostgreSQL schema'));
  }

  throw new TenantArchiveCollectionError(400, 'invalid_source', 'Tenant archive requires a SQLite or PostgreSQL source.');
}

function sqliteOrderByClause(db: DatabaseSync, table: string): string {
  const columns = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{ name?: unknown; pk?: unknown }>;
  const pkCols = columns
    .filter((col) => Number(col.pk ?? 0) > 0 && typeof col.name === 'string' && SAFE_SQL_IDENT.test(col.name))
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((col) => quoteIdent(String(col.name)));
  if (pkCols.length > 0) {
    return pkCols.map((col) => `${col} ASC`).join(', ');
  }
  return 'rowid ASC';
}

async function postgresOrderByClause(client: PgQuery, schema: string, table: string): Promise<string> {
  const res = await client.query(
    `SELECT kcu.column_name
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
     WHERE tc.constraint_type = 'PRIMARY KEY'
       AND tc.table_schema = $1
       AND tc.table_name = $2
     ORDER BY kcu.ordinal_position ASC`,
    [schema, table],
  );
  const pkCols = res.rows
    .map((row) => (typeof row.column_name === 'string' ? row.column_name : ''))
    .filter((name) => SAFE_SQL_IDENT.test(name))
    .map((name) => quoteIdent(name));
  if (pkCols.length > 0) {
    return pkCols.map((col) => `${col} ASC`).join(', ');
  }
  return 'ctid ASC';
}

/** One table of an archive: what reads this tenant's rows of it, in order. */
interface ArchiveRead {
  readonly name: string;
  readonly sql: string;
  readonly params: readonly string[];
}

/**
 * Whether these are all the tenant's tables. A receipt does not say which table its record is in, and one that names a
 * record the archive left out would have it answered as saved after a restore: only a whole archive carries them.
 */
const everyTable = (targets: readonly ExportTargetTable[], ownership: Readonly<Record<string, ResourceOwnership>>): boolean =>
  targets.length === Object.values(ownership).filter((rule) => rule?.kind === 'tenant').length;

function sqliteReads(
  db: DatabaseSync,
  targets: readonly ExportTargetTable[],
  app: string,
  tenantId: string,
  whole: boolean,
): ArchiveRead[] {
  const reads: ArchiveRead[] = targets.map((target) => {
    const physical = resolveSqliteTarget(target.physicalName);
    return {
      name: target.logicalName,
      sql: `SELECT * FROM ${quoteIdent(physical)} WHERE ${quoteIdent(target.tenantColumn)} = ? ORDER BY ${sqliteOrderByClause(db, physical)}`,
      params: [tenantId],
    };
  });
  const receipts = whole ? sqliteArchivedReceipts(db, app, tenantId) : undefined;
  const views = whole ? sqliteArchivedViews(db, app, tenantId) : undefined;
  return inArchiveOrder([...reads, ...kept(ARCHIVED_RECEIPTS, receipts), ...kept(ARCHIVED_VIEWS, views)]);
}

async function postgresReads(
  client: PgQuery,
  defaultSchema: string,
  targets: readonly ExportTargetTable[],
  app: string,
  tenantId: string,
  whole: boolean,
): Promise<ArchiveRead[]> {
  const reads: ArchiveRead[] = [];
  for (const target of targets) {
    const { schema, table } = resolvePostgresTarget(target.physicalName, defaultSchema);
    const orderBy = await postgresOrderByClause(client, schema, table);
    reads.push({
      name: target.logicalName,
      sql: `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)} WHERE ${quoteIdent(target.tenantColumn)} = $1 ORDER BY ${orderBy}`,
      params: [tenantId],
    });
  }
  const receipts = whole ? await postgresArchivedReceipts(client, app, tenantId) : undefined;
  const views = whole ? await postgresArchivedViews(client, app, tenantId) : undefined;
  return inArchiveOrder([...reads, ...kept(ARCHIVED_RECEIPTS, receipts), ...kept(ARCHIVED_VIEWS, views)]);
}

/* What the platform keeps of a tenant's, beside its tables and under a name none of them can have. */
const kept = (name: string, read: Omit<ArchiveRead, 'name'> | undefined): ArchiveRead[] => (read ? [{ name, ...read }] : []);
const beside = (read: ArchiveRead): boolean => read.name === ARCHIVED_RECEIPTS || read.name === ARCHIVED_VIEWS;

/* By name, as `buildTenantArchive` lists them: a streamed archive has the same root digest. */
const inArchiveOrder = (reads: ArchiveRead[]): ArchiveRead[] => reads.sort((a, b) => byText(a.name, b.name));

/** The most rows one read may return. Receipts and saved views have a limit of their own: they are no rows of the tenant's tables. */
function readLimit(read: ArchiveRead, limits: { readonly rows: number; readonly perTable: number }, soFar: number): number {
  return beside(read) ? limits.rows : Math.min(limits.perTable, limits.rows - soFar);
}

function rowLimitError(read: ArchiveRead, tenantId: string, limits: { readonly rows: number; readonly perTable: number }, found: number) {
  return new TenantArchiveCollectionError(
    413,
    'row_limit_exceeded',
    read.name === ARCHIVED_RECEIPTS
      ? `Tenant "${tenantId}" has more than ${limits.rows} receipts of new records from the last 30 days, the export limit. Export it with mistri tenant export --format dir, which has none.`
      : found > limits.perTable
        ? `Table "${read.name}" exceeds the ${limits.perTable}-row export limit for tenant "${tenantId}".`
        : `Tenant "${tenantId}" archive exceeds the ${limits.rows}-row total export limit.`,
  );
}

function normalizeLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TenantArchiveCollectionError(400, 'invalid_table', `"${name}" must be a positive integer.`);
  }
  return value;
}

/**
 * Inspect exportable tenant-owned tables and per-table row counts for `tenantId`
 * without materializing row data (used by `GET /api/tenant/export` and the Settings UI).
 */
export async function collectTenantArchivePreview(options: CollectTenantArchivePreviewOptions): Promise<TenantArchivePreview> {
  const app = assertNonEmptyText(options.app, 'app');
  const tenantId = assertNonEmptyText(options.tenantId, 'tenantId');
  const targets = resolveExportTargets(options.ownership, options.resources, options.tables);
  const opened = openSource(options.source);

  if (opened.dialect === 'sqlite') {
    try {
      const tables: TenantArchiveTablePreview[] = [];
      let totalRows = 0;
      for (const target of targets) {
        const physical = resolveSqliteTarget(target.physicalName);
        const row = opened.db
          .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdent(physical)} WHERE ${quoteIdent(target.tenantColumn)} = ?`)
          .get(tenantId) as { count?: unknown } | undefined;
        const rowCount = Number(row?.count ?? 0);
        tables.push(Object.freeze({ name: target.logicalName, tenantColumn: target.tenantColumn, rowCount }));
        totalRows += rowCount;
      }
      return Object.freeze({
        app,
        tenantId,
        tables: Object.freeze(tables),
        totalRows,
      });
    } finally {
      opened.close();
    }
  }

  return opened.run(async (client) => {
    const tables: TenantArchiveTablePreview[] = [];
    let totalRows = 0;
    for (const target of targets) {
      const { schema, table } = resolvePostgresTarget(target.physicalName, opened.schema);
      const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`;
      const res = await client.query(`SELECT COUNT(*) AS count FROM ${qualified} WHERE ${quoteIdent(target.tenantColumn)} = $1`, [
        tenantId,
      ]);
      const rowCount = Number((res.rows[0] as { count?: unknown } | undefined)?.count ?? 0);
      tables.push(Object.freeze({ name: target.logicalName, tenantColumn: target.tenantColumn, rowCount }));
      totalRows += rowCount;
    }
    return Object.freeze({
      app,
      tenantId,
      tables: Object.freeze(tables),
      totalRows,
    });
  });
}

/**
 * Collect all rows belonging to `tenantId` across tenant-owned tables in SQLite or
 * PostgreSQL and build a deterministic, verifiable `TenantArchive` (canonical NDJSON
 * files + per-table SHA-256 + root manifest SHA-256 + optional HMAC-SHA256 signature).
 */
export async function collectTenantArchive(options: CollectTenantArchiveOptions): Promise<TenantArchive> {
  const app = assertNonEmptyText(options.app, 'app');
  const tenantId = assertNonEmptyText(options.tenantId, 'tenantId');
  const targets = resolveExportTargets(options.ownership, options.resources, options.tables);
  const whole = everyTable(targets, options.ownership);
  const limits = {
    rows: normalizeLimit(options.maxRows, DEFAULT_MAX_ROWS, 'maxRows'),
    perTable: normalizeLimit(options.maxRowsPerTable, DEFAULT_MAX_ROWS_PER_TABLE, 'maxRowsPerTable'),
  };
  const signingSecret = options.signingKey ?? options.secret ?? options.signingSecret;
  const opened = openSource(options.source);

  const collectedTables: Array<{ readonly name: string; readonly rows: readonly Record<string, unknown>[] }> = [];
  let runningTotal = 0;

  if (opened.dialect === 'sqlite') {
    const ownSnapshot = !opened.db.isTransaction;
    try {
      if (ownSnapshot) opened.db.exec('BEGIN');
      for (const read of sqliteReads(opened.db, targets, app, tenantId, whole)) {
        const limit = readLimit(read, limits, runningTotal);
        const statement = opened.db.prepare(`${read.sql} LIMIT ?`);
        statement.setReadBigInts(true);
        const rawRows = statement.all(...read.params, limit + 1);
        if (rawRows.length > limit) throw rowLimitError(read, tenantId, limits, rawRows.length);

        // Keep safe integers as JSON numbers. Canonical encoding preserves larger values as decimal strings.
        const rows = rawRows.map((row) => {
          for (const [name, value] of Object.entries(row)) {
            if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) row[name] = Number(value);
          }
          return { ...row };
        });
        if (!beside(read)) runningTotal += rows.length;
        collectedTables.push({ name: read.name, rows });
      }
    } finally {
      try {
        if (ownSnapshot && opened.db.isTransaction) opened.db.exec('ROLLBACK');
      } finally {
        opened.close();
      }
    }
  } else {
    await opened.run(async (client) => {
      for (const read of await postgresReads(client, opened.schema, targets, app, tenantId, whole)) {
        const limit = readLimit(read, limits, runningTotal);
        const res = await client.query(`${read.sql} LIMIT $${read.params.length + 1}`, [...read.params, limit + 1]);
        if (res.rows.length > limit) throw rowLimitError(read, tenantId, limits, res.rows.length);

        const rows = res.rows.map((row) => ({ ...row }));
        if (!beside(read)) runningTotal += rows.length;
        collectedTables.push({ name: read.name, rows });
      }
    });
  }

  return buildTenantArchive({
    app,
    tenant: tenantId,
    ...(options.exportedAt !== undefined ? { exportedAt: options.exportedAt } : {}),
    tables: collectedTables,
    ...(signingSecret !== undefined && signingSecret.length > 0 ? { signingSecret } : {}),
    ...(options.keyId ? { keyId: options.keyId } : {}),
  });
}

interface StreamTenantArchiveOptions extends Omit<CollectTenantArchiveOptions, 'maxRows' | 'maxRowsPerTable'> {
  readonly outDir: string;
  readonly batchSize?: number;
  readonly includeComments?: boolean;
  readonly includeAttachments?: boolean;
  readonly attachmentsDir?: string;
}

interface StreamTenantArchiveResult {
  readonly manifest: TenantArchive['manifest'];
  readonly outDir: string;
  readonly commentsExported: number;
  readonly attachmentsExported: number;
}

/**
 * Stream a tenant's data directly to a `--format dir` JSONL archive directory in
 * paginated batches with incremental SHA-256 hashing so arbitrarily large tenants
 * export with bounded memory. Preserves v1 `rootSha256` parity with `buildTenantArchive`.
 */
export async function streamTenantArchiveToDir(options: StreamTenantArchiveOptions): Promise<StreamTenantArchiveResult> {
  const app = assertNonEmptyText(options.app, 'app');
  const tenantId = assertNonEmptyText(options.tenantId, 'tenantId');
  const targets = resolveExportTargets(options.ownership, options.resources, options.tables);
  const whole = everyTable(targets, options.ownership);
  const batchSize = Math.max(1, Math.min(10_000, Math.floor(options.batchSize ?? 1_000)));
  const signingSecret = options.signingKey ?? options.secret ?? options.signingSecret;
  const exportedAt =
    options.exportedAt instanceof Date
      ? options.exportedAt.toISOString()
      : typeof options.exportedAt === 'string'
        ? options.exportedAt
        : new Date().toISOString();

  const outPath = resolve(options.outDir);
  const tablesDir = join(outPath, 'tables');
  mkdirSync(tablesDir, { recursive: true });

  const opened = openSource(options.source);
  const manifestTables: Array<{ readonly name: string; readonly rowCount: number; readonly bytes: number; readonly sha256: string }> = [];
  let commentsExported = 0;
  let attachmentsExported = 0;

  const normalizeRow = (row: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = typeof v === 'bigint' && Number.isSafeInteger(Number(v)) ? Number(v) : v;
    }
    return out;
  };

  if (opened.dialect === 'sqlite') {
    const ownSnapshot = !opened.db.isTransaction;
    try {
      if (ownSnapshot) opened.db.exec('BEGIN');
      for (const read of sqliteReads(opened.db, targets, app, tenantId, whole)) {
        const safeName = read.name.replace(/[^A-Za-z0-9._-]/g, '_');
        const filePath = join(tablesDir, `${safeName}.jsonl`);
        const fd = openSync(filePath, 'w');
        const hash = createHash('sha256');
        let bytes = 0;
        let rowCount = 0;
        try {
          const stmt = opened.db.prepare(`${read.sql} LIMIT ? OFFSET ?`);
          stmt.setReadBigInts(true);
          let offset = 0;
          for (;;) {
            const chunk = stmt.all(...read.params, batchSize, offset) as Array<Record<string, unknown>>;
            if (!chunk.length) break;
            let buf = '';
            for (const rawRow of chunk) {
              buf += `${canonicalJson(normalizeRow(rawRow))}\n`;
              rowCount += 1;
            }
            const encoded = Buffer.from(buf, 'utf8');
            writeSync(fd, encoded);
            hash.update(encoded);
            bytes += encoded.byteLength;
            if (chunk.length < batchSize) break;
            offset += chunk.length;
          }
        } finally {
          closeSync(fd);
        }
        manifestTables.push({ name: read.name, rowCount, bytes, sha256: hash.digest('hex') });
      }

      if (options.includeComments) {
        const hasComments = opened.db
          .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__mistri_record_comments'`)
          .get();
        if (hasComments) {
          const commentsPath = join(outPath, 'comments.jsonl');
          const fd = openSync(commentsPath, 'w');
          try {
            const stmt = opened.db.prepare(
              `SELECT * FROM "__mistri_record_comments" WHERE tenant_id = ? ORDER BY rowid ASC LIMIT ? OFFSET ?`,
            );
            let offset = 0;
            for (;;) {
              const chunk = stmt.all(tenantId, batchSize, offset) as Array<Record<string, unknown>>;
              if (!chunk.length) break;
              let buf = '';
              for (const row of chunk) {
                buf += `${canonicalJson(normalizeRow(row))}\n`;
                commentsExported += 1;
              }
              writeSync(fd, Buffer.from(buf, 'utf8'));
              if (chunk.length < batchSize) break;
              offset += chunk.length;
            }
          } finally {
            closeSync(fd);
          }
        }
      }
    } finally {
      try {
        if (ownSnapshot && opened.db.isTransaction) opened.db.exec('ROLLBACK');
      } finally {
        opened.close();
      }
    }
  } else {
    await opened.run(async (client) => {
      for (const read of await postgresReads(client, opened.schema, targets, app, tenantId, whole)) {
        const page = `LIMIT $${read.params.length + 1} OFFSET $${read.params.length + 2}`;
        const safeName = read.name.replace(/[^A-Za-z0-9._-]/g, '_');
        const filePath = join(tablesDir, `${safeName}.jsonl`);
        const fd = openSync(filePath, 'w');
        const hash = createHash('sha256');
        let bytes = 0;
        let rowCount = 0;
        try {
          let offset = 0;
          for (;;) {
            const res = await client.query(`${read.sql} ${page}`, [...read.params, batchSize, offset]);
            if (!res.rows.length) break;
            let buf = '';
            for (const row of res.rows) {
              buf += `${canonicalJson(row as Record<string, unknown>)}\n`;
              rowCount += 1;
            }
            const encoded = Buffer.from(buf, 'utf8');
            writeSync(fd, encoded);
            hash.update(encoded);
            bytes += encoded.byteLength;
            if (res.rows.length < batchSize) break;
            offset += res.rows.length;
          }
        } finally {
          closeSync(fd);
        }
        manifestTables.push({ name: read.name, rowCount, bytes, sha256: hash.digest('hex') });
      }

      if (options.includeComments) {
        const res = await client
          .query(`SELECT * FROM mistri.record_comments WHERE tenant_id = $1 ORDER BY created_at ASC`, [tenantId])
          .catch(() => ({ rows: [] as Record<string, unknown>[] }));
        if (res.rows.length) {
          const commentsPath = join(outPath, 'comments.jsonl');
          const content = `${res.rows.map((r) => canonicalJson(r)).join('\n')}\n`;
          writeFileSync(commentsPath, content, 'utf8');
          commentsExported = res.rows.length;
        }
      }
    });
  }

  if (options.includeAttachments && options.attachmentsDir) {
    const srcDir = join(resolve(options.attachmentsDir), tenantId);
    if (existsSync(srcDir) && statSync(srcDir).isDirectory()) {
      const destRoot = join(outPath, 'attachments');
      mkdirSync(destRoot, { recursive: true });
      const attachmentIndex: Array<{ readonly path: string; readonly bytes: number; readonly sha256: string }> = [];
      const walk = (dir: string, relPrefix: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => byText(a.name, b.name))) {
          const full = join(dir, entry.name);
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            mkdirSync(join(destRoot, rel), { recursive: true });
            walk(full, rel);
          } else {
            const dest = join(destRoot, rel);
            copyFileSync(full, dest);
            const buf = readFileSync(full);
            attachmentIndex.push({
              path: rel,
              bytes: buf.byteLength,
              sha256: createHash('sha256').update(buf).digest('hex'),
            });
            attachmentsExported += 1;
          }
        }
      };
      walk(srcDir, '');
      writeFileSync(join(outPath, 'attachments.json'), `${JSON.stringify(attachmentIndex, null, 2)}\n`, 'utf8');
    }
  }

  const manifest = buildSignedTenantArchiveManifest({
    app,
    tenant: tenantId,
    exportedAt,
    tables: manifestTables,
    ...(signingSecret ? { signingSecret } : {}),
    ...(options.keyId ? { keyId: options.keyId } : {}),
  });
  writeFileSync(join(outPath, 'manifest.json'), `${JSON.stringify({ ...manifest, format: 'dir' }, null, 2)}\n`, 'utf8');
  return Object.freeze({ manifest, outDir: outPath, commentsExported, attachmentsExported });
}
