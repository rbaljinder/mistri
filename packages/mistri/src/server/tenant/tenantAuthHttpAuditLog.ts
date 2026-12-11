/**
 * Admin-gated HTTP routes for the self-serve tenant security & audit log viewer:
 *
 * - `GET /api/tenant/audit-log`        — paginated JSON feed of unified tenant-scoped security & activity entries
 * - `GET /api/tenant/audit-log/export` — RFC 4180 CSV, NDJSON, or native OOXML `.xlsx` export with active filters preserved
 *
 * Enforces an active authenticated session (401), tenant-admin role (403),
 * strict cross-tenant `x-mistri-tenant` header and query mismatch refusal (403),
 * `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff` on every reply.
 *
 * Includes a default SQLite/in-memory aggregator (`createDefaultTenantAuditLogSource`)
 * that unifies read-audit, support-audit, and custom entries strictly scoped to the
 * authenticated active `tenantId` so `tenantAuthenticatedHttp.ts` can mount it with zero glue.
 */
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { buildXlsx, XLSX_MIME } from '@mistriwork/engine/server/http/xlsxExport.js';
import { CRLF, csvField, csvRecord } from '@mistriwork/engine/shared/csv.js';
import { READ_AUDIT_TABLES, storedReadAudit, type ReadAuditQuery, type StoredReadAudit } from '../../adapters/readAudit/readAudit.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import { tenantHttpHeader } from './tenantHttp.js';
import { ENTRY_SELECT, SUPPORT_AUDIT_TABLES, type SupportEntryRow, type SupportLogRows } from './tenantSupportAuditContract.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

export const TENANT_AUDIT_LOG_PATH = '/api/tenant/audit-log';
export const TENANT_AUDIT_LOG_EXPORT_PATH = '/api/tenant/audit-log/export';

const DEFAULT_ADMIN_ROLES: readonly string[] = Object.freeze(['admin', 'owner', 'tenant_admin']);
const DEFAULT_JSON_LIMIT = 50;
const MAX_JSON_LIMIT = 200;
const MAX_EXPORT_LIMIT = 10_000;

const VALID_KINDS = new Set<TenantAuditLogKind>(['read', 'command', 'support', 'account', 'admin']);
const VALID_FORMATS = new Set<TenantAuditLogExportFormat>(['csv', 'ndjson', 'xlsx']);

const EXPORT_COLUMNS = Object.freeze(['id', 'at', 'kind', 'actor', 'roles', 'resource', 'action', 'record', 'summary', 'count'] as const);

type TenantAuditLogKind = 'read' | 'command' | 'support' | 'account' | 'admin';
type TenantAuditLogExportFormat = 'csv' | 'ndjson' | 'xlsx';

export interface TenantAuditLogEntry {
  readonly id: string;
  readonly tenantId?: string;
  readonly at: string;
  readonly kind: TenantAuditLogKind;
  readonly actor: string;
  readonly roles?: readonly string[];
  readonly resource?: string;
  readonly action: string;
  readonly record?: string;
  readonly summary: string;
  readonly count?: number;
}

interface TenantAuditLogFilter {
  readonly actor?: string;
  readonly resource?: string;
  readonly kind?: TenantAuditLogKind;
  readonly since?: string;
  readonly until?: string;
  readonly cursor?: string;
  readonly before?: string;
  readonly limit: number;
}

interface TenantAuditLogPage {
  readonly entries: readonly TenantAuditLogEntry[];
  readonly nextCursor?: string;
}

export interface TenantAuditLogCaller {
  readonly tenantId: string;
  readonly actorId?: string;
  readonly roles: readonly string[];
}

interface TenantAuditLogSource {
  listEntries(
    tenantId: string,
    filter: TenantAuditLogFilter,
  ): readonly TenantAuditLogEntry[] | TenantAuditLogPage | Promise<readonly TenantAuditLogEntry[] | TenantAuditLogPage>;
}

type TenantAuditLogReadAuditReader = (
  tenantId: string,
  query: Omit<ReadAuditQuery, 'tenant' | 'app'>,
) => readonly StoredReadAudit[] | Promise<readonly StoredReadAudit[]>;

type TenantAuditLogSupportAuditReader = (
  tenantId: string,
  filter: TenantAuditLogFilter,
) => SupportLogRows | readonly SupportEntryRow[] | Promise<SupportLogRows | readonly SupportEntryRow[]>;

export interface TenantAuditLogMountOptions {
  /** Mount the self-serve tenant audit log HTTP API (default `true`). */
  readonly enabled?: boolean;
  /** Mount prefix (default `'/api/tenant/audit-log'`). */
  readonly basePath?: string;
  /** Roles authorized to view and export tenant audit logs. */
  readonly adminRoles?: readonly string[];
  /** Optional pre-built audit log source. */
  readonly source?: TenantAuditLogSource;
  /** Optional custom entry lister callback combined into the unified tenant audit log. */
  readonly listEntries?: TenantAuditLogSource['listEntries'];
  /** Optional read-audit reader combined into the unified tenant audit log. */
  readonly readAudit?: TenantAuditLogReadAuditReader;
  /** Optional support-audit reader combined into the unified tenant audit log. */
  readonly supportAudit?: TenantAuditLogSupportAuditReader;
  /** Optional in-memory entries combined into the unified tenant audit log. */
  readonly entries?: readonly TenantAuditLogEntry[];
  /** Optional SQLite store path to inspect read-audit and support-audit tables lazily. */
  readonly sqlitePath?: string;
  /** Default JSON page limit (default `50`, bounded to `maxLimit`). */
  readonly defaultLimit?: number;
  /** Maximum JSON page limit (default `200`). */
  readonly maxLimit?: number;
  /** Maximum export row count (default `10_000`). */
  readonly maxExportLimit?: number;
}

interface TenantAuditLogRuntimeDeps {
  readonly source?: { readonly path: string } | { readonly url: string };
  readonly brandingEditors?: readonly string[];
  readonly domainEditors?: readonly string[];
  readonly enrollment: TenantEnrollmentRuntime;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly active: () => void;
  readonly now: () => number;
  readonly mappedHost: (req: IncomingMessage) => TenantHostIntent | undefined;
  readonly memberOf: (
    accountId: string,
    tenantId: string,
    environment: string,
  ) => Promise<Readonly<{ tenantId: string; membershipId: string; membershipVersion: string; roles: readonly string[] }> | null>;
}

export interface TenantAuditLogHandlerOptions extends TenantAuditLogMountOptions {
  /** Direct caller resolver returning the authenticated tenant caller, or `null` when unauthenticated. */
  readonly authenticate?: (req: IncomingMessage) => TenantAuditLogCaller | null | Promise<TenantAuditLogCaller | null>;
  /** Optional `tenantAuthenticatedHttp.ts` runtime dependencies used when `authenticate` is omitted. */
  readonly runtime?: TenantAuditLogRuntimeDeps;
}

class QueryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryValidationError';
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function sendAttachment(res: ServerResponse, contentType: string, filename: string, body: string | Buffer): void {
  const buffer = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(200, {
    'content-type': contentType,
    'content-disposition': `attachment; filename="${filename}"`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-length': String(buffer.byteLength),
  });
  res.end(buffer);
}

function sanitizeFilenameSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || 'tenant';
}

function isPageResult(value: readonly TenantAuditLogEntry[] | TenantAuditLogPage): value is TenantAuditLogPage {
  return !Array.isArray(value) && typeof value === 'object' && value !== null && Array.isArray((value as TenantAuditLogPage).entries);
}

function entryTimeMs(entry: TenantAuditLogEntry): number {
  const parsed = Date.parse(entry.at);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareEntriesDesc(a: TenantAuditLogEntry, b: TenantAuditLogEntry): number {
  const diff = entryTimeMs(b) - entryTimeMs(a);
  if (diff !== 0) return diff;
  if (a.at !== b.at) return b.at > a.at ? 1 : -1;
  if (a.id === b.id) return 0;
  return b.id > a.id ? 1 : -1;
}

function encodeCursor(entry: TenantAuditLogEntry): string {
  return Buffer.from(`${entry.at}\0${entry.id}`, 'utf8').toString('base64url');
}

function decodeCursor(raw: string): { readonly at: string; readonly ms: number; readonly id: string } | null {
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    const sep = decoded.indexOf('\0');
    if (sep <= 0) return null;
    const at = decoded.slice(0, sep);
    const id = decoded.slice(sep + 1);
    const ms = Date.parse(at);
    if (!id || !Number.isFinite(ms)) return null;
    return { at, ms, id };
  } catch {
    return null;
  }
}

function normalizePublicEntry(entry: TenantAuditLogEntry, tenantId: string): TenantAuditLogEntry {
  return Object.freeze({
    id: String(entry.id),
    tenantId,
    at: String(entry.at),
    kind: entry.kind,
    actor: String(entry.actor),
    ...(entry.roles !== undefined ? { roles: Object.freeze([...entry.roles]) } : {}),
    ...(entry.resource !== undefined ? { resource: String(entry.resource) } : {}),
    action: String(entry.action),
    ...(entry.record !== undefined ? { record: String(entry.record) } : {}),
    summary: String(entry.summary),
    ...(entry.count !== undefined ? { count: entry.count } : {}),
  });
}

function matchesFilter(entry: TenantAuditLogEntry, tenantId: string, filter: TenantAuditLogFilter): boolean {
  if (entry.tenantId !== undefined && entry.tenantId !== tenantId) return false;
  if (filter.kind !== undefined && entry.kind !== filter.kind) return false;
  if (filter.actor !== undefined) {
    if (!entry.actor.toLowerCase().includes(filter.actor.toLowerCase())) return false;
  }
  if (filter.resource !== undefined) {
    if (!entry.resource || entry.resource.toLowerCase() !== filter.resource.toLowerCase()) return false;
  }
  const timeMs = entryTimeMs(entry);
  if (filter.since !== undefined) {
    const sinceMs = Date.parse(filter.since);
    if (Number.isFinite(sinceMs) && timeMs < sinceMs) return false;
  }
  if (filter.until !== undefined) {
    const untilMs = Date.parse(filter.until);
    if (Number.isFinite(untilMs) && timeMs > untilMs) return false;
  }
  return true;
}

function paginateEntries(rawEntries: readonly TenantAuditLogEntry[], tenantId: string, filter: TenantAuditLogFilter): TenantAuditLogPage {
  const filtered = rawEntries
    .filter((entry) => matchesFilter(entry, tenantId, filter))
    .map((entry) => normalizePublicEntry(entry, tenantId))
    .sort(compareEntriesDesc);

  const cursorToken = filter.cursor ?? filter.before;
  let afterCursor = filtered;
  if (cursorToken !== undefined) {
    const directIndex = filtered.findIndex((entry) => entry.id === cursorToken);
    if (directIndex >= 0) {
      afterCursor = filtered.slice(directIndex + 1);
    } else {
      const parsed = decodeCursor(cursorToken);
      if (parsed) {
        afterCursor = filtered.filter((entry) => {
          const ms = entryTimeMs(entry);
          if (ms !== parsed.ms) return ms < parsed.ms;
          if (entry.at !== parsed.at) return entry.at < parsed.at;
          return entry.id < parsed.id;
        });
      }
    }
  }

  const page = afterCursor.slice(0, filter.limit);
  const hasMore = afterCursor.length > filter.limit;
  return Object.freeze({
    entries: Object.freeze(page),
    ...(hasMore && page.length > 0 ? { nextCursor: encodeCursor(page[page.length - 1]!) } : {}),
  });
}

function readAuditToEntry(row: StoredReadAudit): TenantAuditLogEntry {
  const action = row.record !== undefined ? 'opened' : 'listed';
  const summary =
    row.record !== undefined
      ? `Opened ${row.resource} (${row.record}) via ${row.route}`
      : `Listed ${row.resource} (${row.count ?? 0} rows) via ${row.route}`;
  return {
    id: `read:${row.id}`,
    tenantId: row.tenant,
    at: row.at,
    kind: 'read',
    actor: row.actor,
    ...(row.roles !== undefined ? { roles: row.roles } : {}),
    resource: row.resource,
    action,
    ...(row.record !== undefined ? { record: row.record } : {}),
    summary,
    ...(row.count !== undefined ? { count: row.count } : {}),
  };
}

function supportRowToEntry(row: SupportEntryRow): TenantAuditLogEntry {
  const action = row.operation ? `${row.kind}:${row.operation}` : row.kind;
  const resourcePart = row.resource ? ` on ${row.resource}` : '';
  return {
    id: `support:${row.sessionId}:${row.seq}`,
    tenantId: row.tenantId,
    at: row.at,
    kind: 'support',
    actor: row.actorId,
    ...(row.resource ? { resource: row.resource } : {}),
    action,
    ...(row.keyJson ? { record: row.keyJson } : {}),
    summary: `Support ${action}${resourcePart}`,
  };
}

function readSqliteAuditEntries(sqlitePath: string, tenantId: string, limit: number): TenantAuditLogEntry[] {
  if (!sqlitePath || sqlitePath === ':memory:' || !existsSync(sqlitePath)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>)
        .map((row) => (typeof row.name === 'string' ? row.name : ''))
        .filter(Boolean),
    );
    const out: TenantAuditLogEntry[] = [];
    const fetchLimit = Math.min(Math.max(limit * 4, 200), MAX_EXPORT_LIMIT);

    if (tables.has(READ_AUDIT_TABLES.row)) {
      const readRows = db
        .prepare(`SELECT * FROM "${READ_AUDIT_TABLES.row}" WHERE tenant = ? ORDER BY at DESC, id DESC LIMIT ?`)
        .all(tenantId, fetchLimit) as Array<Record<string, unknown>>;
      for (const rawRow of readRows) {
        out.push(readAuditToEntry(storedReadAudit(rawRow)));
      }
    }

    if (tables.has(SUPPORT_AUDIT_TABLES.entry)) {
      const supportRows = db
        .prepare(`SELECT ${ENTRY_SELECT} FROM "${SUPPORT_AUDIT_TABLES.entry}" WHERE tenant_id = ? ORDER BY at DESC, seq DESC LIMIT ?`)
        .all(tenantId, fetchLimit) as unknown as SupportEntryRow[];
      for (const rawRow of supportRows) {
        out.push(supportRowToEntry(rawRow));
      }
    }

    return out;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/**
 * Default SQLite/in-memory audit log aggregator. Unifies read-audit rows,
 * support-audit rows, static entries, and custom entry listers while enforcing
 * strict tenant isolation, filtering, deterministic ordering, and cursor pagination.
 */
export function createDefaultTenantAuditLogSource(options: {
  readonly entries?: readonly TenantAuditLogEntry[];
  readonly listEntries?: TenantAuditLogSource['listEntries'];
  readonly readAudit?: TenantAuditLogReadAuditReader;
  readonly supportAudit?: TenantAuditLogSupportAuditReader;
  readonly sqlitePath?: string;
}): TenantAuditLogSource {
  return Object.freeze({
    async listEntries(tenantId: string, filter: TenantAuditLogFilter): Promise<TenantAuditLogPage> {
      const collected: TenantAuditLogEntry[] = [];

      if (options.entries?.length) {
        collected.push(...options.entries);
      }

      if (options.listEntries) {
        const result = await options.listEntries(tenantId, filter);
        collected.push(...(isPageResult(result) ? result.entries : result));
      }

      if (options.readAudit && (filter.kind === undefined || filter.kind === 'read')) {
        const readRows = await options.readAudit(tenantId, {
          ...(filter.resource !== undefined ? { resource: filter.resource } : {}),
          ...(filter.since !== undefined ? { since: filter.since } : {}),
          ...(filter.until !== undefined ? { until: filter.until } : {}),
          limit: Math.min(Math.max(filter.limit * 2, 200), MAX_EXPORT_LIMIT),
        });
        for (const row of readRows) {
          collected.push(readAuditToEntry(row));
        }
      }

      if (options.supportAudit && (filter.kind === undefined || filter.kind === 'support')) {
        const rawSupport = await options.supportAudit(tenantId, filter);
        const rows = Array.isArray(rawSupport) ? rawSupport : (rawSupport as SupportLogRows).entries;
        for (const row of rows) {
          collected.push(supportRowToEntry(row));
        }
      }

      if (options.sqlitePath && !options.readAudit && !options.supportAudit) {
        collected.push(...readSqliteAuditEntries(options.sqlitePath, tenantId, filter.limit));
      }

      return paginateEntries(collected, tenantId, filter);
    },
  });
}

function toExportRow(entry: TenantAuditLogEntry): Record<string, unknown> {
  return {
    id: entry.id,
    at: entry.at,
    kind: entry.kind,
    actor: entry.actor,
    roles: entry.roles ? entry.roles.join(' ') : undefined,
    resource: entry.resource,
    action: entry.action,
    record: entry.record,
    summary: entry.summary,
    count: entry.count,
  };
}

function serializeCsv(entries: readonly TenantAuditLogEntry[]): string {
  const lines = [EXPORT_COLUMNS.map(csvField).join(',')];
  for (const entry of entries) {
    lines.push(csvRecord(EXPORT_COLUMNS, toExportRow(entry)));
  }
  return `${lines.join(CRLF)}${CRLF}`;
}

function serializeNdjson(entries: readonly TenantAuditLogEntry[]): string {
  if (!entries.length) return '';
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function serializeXlsx(entries: readonly TenantAuditLogEntry[]): Buffer {
  return buildXlsx({
    sheetName: 'Audit Log',
    columns: EXPORT_COLUMNS,
    rows: entries.map(toExportRow),
  });
}

function parseQuery(
  params: URLSearchParams,
  options: {
    readonly isExport: boolean;
    readonly defaultLimit: number;
    readonly maxLimit: number;
    readonly maxExportLimit: number;
  },
): { readonly filter: TenantAuditLogFilter; readonly format: TenantAuditLogExportFormat } {
  const actorRaw = params.get('actor')?.trim();
  const resourceRaw = params.get('resource')?.trim();
  const kindRaw = params.get('kind')?.trim();
  const sinceRaw = params.get('since')?.trim();
  const untilRaw = params.get('until')?.trim();
  const cursorRaw = params.get('cursor')?.trim();
  const beforeRaw = params.get('before')?.trim();
  const limitRaw = params.get('limit')?.trim();
  const formatRaw = params.get('format')?.trim().toLowerCase();

  let kind: TenantAuditLogKind | undefined;
  if (kindRaw) {
    if (!VALID_KINDS.has(kindRaw as TenantAuditLogKind)) {
      throw new QueryValidationError('Invalid "kind" parameter. Expected read, command, support, account, or admin.');
    }
    kind = kindRaw as TenantAuditLogKind;
  }

  let since: string | undefined;
  if (sinceRaw) {
    if (Number.isNaN(Date.parse(sinceRaw))) {
      throw new QueryValidationError('Invalid "since" parameter. Expected an ISO-8601 timestamp.');
    }
    since = sinceRaw;
  }

  let until: string | undefined;
  if (untilRaw) {
    if (Number.isNaN(Date.parse(untilRaw))) {
      throw new QueryValidationError('Invalid "until" parameter. Expected an ISO-8601 timestamp.');
    }
    until = untilRaw;
  }

  const ceiling = options.isExport ? options.maxExportLimit : options.maxLimit;
  let limit = options.isExport ? ceiling : Math.min(options.defaultLimit, ceiling);
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new QueryValidationError('Invalid "limit" parameter. Expected a positive integer.');
    }
    const parsed = Number.parseInt(limitRaw, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new QueryValidationError('Invalid "limit" parameter. Expected a positive integer.');
    }
    limit = Math.min(parsed, ceiling);
  }

  let format: TenantAuditLogExportFormat = 'csv';
  if (options.isExport && formatRaw) {
    if (!VALID_FORMATS.has(formatRaw as TenantAuditLogExportFormat)) {
      throw new QueryValidationError('Invalid "format" parameter. Expected csv, ndjson, or xlsx.');
    }
    format = formatRaw as TenantAuditLogExportFormat;
  }

  return {
    filter: Object.freeze({
      ...(actorRaw ? { actor: actorRaw } : {}),
      ...(resourceRaw ? { resource: resourceRaw } : {}),
      ...(kind ? { kind } : {}),
      ...(since ? { since } : {}),
      ...(until ? { until } : {}),
      ...(cursorRaw ? { cursor: cursorRaw } : {}),
      ...(beforeRaw ? { before: beforeRaw } : {}),
      limit,
    }),
    format,
  };
}

function createRuntimeAuthenticator(
  runtime: TenantAuditLogRuntimeDeps,
): (req: IncomingMessage) => Promise<TenantAuditLogCaller | null | 'cross_tenant'> {
  return async (req: IncomingMessage) => {
    const proof = await runtime.verify(req);
    runtime.active();
    if (!proof || proof.expiresAt <= runtime.now()) return null;
    const expectedAccount = tenantHttpHeader(req, headers.account);
    if (expectedAccount !== undefined && expectedAccount !== proof.identity.id) return null;

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const headerTenant = tenantHttpHeader(req, headers.tenant);
    const queryTenant = reqUrl.searchParams.get('tenantId')?.trim() || undefined;
    const hostTenant = runtime.mappedHost(req)?.tenant;

    if (headerTenant && hostTenant && headerTenant !== hostTenant) return 'cross_tenant';
    if (queryTenant && headerTenant && queryTenant !== headerTenant) return 'cross_tenant';
    if (queryTenant && hostTenant && queryTenant !== hostTenant) return 'cross_tenant';

    let tenantId = headerTenant ?? queryTenant ?? hostTenant;
    if (tenantId === undefined) {
      const found = await runtime.enrollment.discover(req);
      runtime.active();
      if (found.status !== 'ready' || found.memberships.length !== 1) return null;
      tenantId = found.memberships[0]!.tenantId;
    }

    const member = await runtime.memberOf(proof.identity.id, tenantId, 'audit-log').catch(() => null);
    runtime.active();
    if (!member) return 'cross_tenant';
    if (member.tenantId !== tenantId) return 'cross_tenant';
    return {
      tenantId: member.tenantId,
      actorId: proof.identity.id,
      roles: member.roles,
    };
  };
}

/**
 * Create the admin-gated `/api/tenant/audit-log` and `/api/tenant/audit-log/export`
 * HTTP request handler. Returns `true` when the request path was handled, or `false`
 * so unrelated routes continue downstream.
 */
export function createTenantAuthAuditLogHandler(
  options: TenantAuditLogHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  if (options.enabled === false) {
    return async () => false;
  }

  const basePath = (options.basePath ?? TENANT_AUDIT_LOG_PATH).replace(/\/+$/, '') || TENANT_AUDIT_LOG_PATH;
  const exportPath = `${basePath}/export`;
  const defaultLimit = Math.max(1, options.defaultLimit ?? DEFAULT_JSON_LIMIT);
  const maxLimit = Math.max(1, options.maxLimit ?? MAX_JSON_LIMIT);
  const maxExportLimit = Math.max(1, options.maxExportLimit ?? MAX_EXPORT_LIMIT);

  const adminRoles = new Set(
    options.adminRoles ?? [
      ...new Set([...DEFAULT_ADMIN_ROLES, ...(options.runtime?.brandingEditors ?? []), ...(options.runtime?.domainEditors ?? [])]),
    ],
  );

  const sqlitePath =
    options.sqlitePath ?? (options.runtime?.source && 'path' in options.runtime.source ? options.runtime.source.path : undefined);

  const source: TenantAuditLogSource =
    options.source ??
    createDefaultTenantAuditLogSource({
      ...(options.entries ? { entries: options.entries } : {}),
      ...(options.listEntries ? { listEntries: options.listEntries } : {}),
      ...(options.readAudit ? { readAudit: options.readAudit } : {}),
      ...(options.supportAudit ? { supportAudit: options.supportAudit } : {}),
      ...(sqlitePath ? { sqlitePath } : {}),
    });

  const runtimeAuth = !options.authenticate && options.runtime ? createRuntimeAuthenticator(options.runtime) : undefined;

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const isJsonRoute = pathname === basePath;
    const isExportRoute = pathname === exportPath;
    if (!isJsonRoute && !isExportRoute) {
      return false;
    }

    let caller: TenantAuditLogCaller | null = null;
    try {
      if (options.authenticate) {
        caller = await options.authenticate(req);
      } else if (runtimeAuth) {
        const resolved = await runtimeAuth(req);
        if (resolved === 'cross_tenant') {
          sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'forbidden' });
          return true;
        }
        caller = resolved;
      }
    } catch {
      sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
      return true;
    }

    if (!caller || typeof caller.tenantId !== 'string' || caller.tenantId.trim().length === 0) {
      sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
      return true;
    }

    const activeTenantId = caller.tenantId.trim();
    const headerTenant = tenantHttpHeader(req, headers.tenant);
    if (headerTenant !== undefined && headerTenant !== activeTenantId) {
      sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'forbidden' });
      return true;
    }
    const queryTenant = parsedUrl.searchParams.get('tenantId')?.trim();
    if (queryTenant && queryTenant !== activeTenantId) {
      sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'forbidden' });
      return true;
    }

    const isAdmin = Array.isArray(caller.roles) && caller.roles.some((role) => typeof role === 'string' && adminRoles.has(role));
    if (!isAdmin) {
      sendJson(res, 403, { error: 'Tenant administrator role required.', code: 'forbidden' });
      return true;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET' });
      return true;
    }

    let parsedQuery: { readonly filter: TenantAuditLogFilter; readonly format: TenantAuditLogExportFormat };
    try {
      parsedQuery = parseQuery(parsedUrl.searchParams, {
        isExport: isExportRoute,
        defaultLimit,
        maxLimit,
        maxExportLimit,
      });
    } catch (error) {
      sendJson(res, 400, {
        error: error instanceof Error ? error.message : 'Invalid audit log query.',
        code: 'invalid_request',
      });
      return true;
    }

    const rawResult = await source.listEntries(activeTenantId, parsedQuery.filter);
    const page: TenantAuditLogPage = isPageResult(rawResult)
      ? Object.freeze({
          entries: Object.freeze(
            rawResult.entries
              .filter((entry) => entry.tenantId === undefined || entry.tenantId === activeTenantId)
              .slice(0, parsedQuery.filter.limit)
              .map((entry) => normalizePublicEntry(entry, activeTenantId)),
          ),
          ...(rawResult.nextCursor ? { nextCursor: rawResult.nextCursor } : {}),
        })
      : paginateEntries(rawResult, activeTenantId, parsedQuery.filter);

    if (isExportRoute) {
      const safeTenant = sanitizeFilenameSegment(activeTenantId);
      if (parsedQuery.format === 'csv') {
        sendAttachment(res, 'text/csv; charset=utf-8', `audit-log-${safeTenant}.csv`, serializeCsv(page.entries));
        return true;
      }
      if (parsedQuery.format === 'ndjson') {
        sendAttachment(res, 'application/x-ndjson; charset=utf-8', `audit-log-${safeTenant}.ndjson`, serializeNdjson(page.entries));
        return true;
      }
      sendAttachment(res, XLSX_MIME, `audit-log-${safeTenant}.xlsx`, serializeXlsx(page.entries));
      return true;
    }

    sendJson(res, 200, {
      tenantId: activeTenantId,
      entries: page.entries,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    });
    return true;
  };
}
