/**
 * Admin-gated HTTP routes for self-serve verifiable tenant data portability &
 * GDPR archive exports:
 *
 * - `GET  /api/tenant/export` — tenant-owned exportable table inventory with row
 *   counts and archive signing posture (never materializes row data)
 * - `POST /api/tenant/export` — validates optional `{ tables?: string[] }`, builds
 *   a deterministic verifiable tenant archive via `collectTenantArchive`, and streams
 *   it as a downloadable JSON attachment with `X-Mistri-Archive-Sha256`
 *
 * Security invariants:
 * - Enforces the HTTP door fence (`writing: method !== 'GET'`) on every request.
 * - Requires an authenticated session (`401`) and tenant-admin role (`403`).
 * - Rejects cross-tenant `x-mistri-tenant` header or `tenantId` query mismatches (`403`).
 * - Exports ONLY `kind: 'tenant'` tables scoped to the authenticated `tenantId`;
 *   refuses platform, global, or unknown tables (`400`) and oversized exports (`413`).
 * - Always emits `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import { tenantHttpHeader } from './tenantHttp.js';
import type { ResourceOwnership } from './tenantOwnership.js';
import {
  collectTenantArchive,
  collectTenantArchivePreview,
  TenantArchiveCollectionError,
  type TenantArchiveSource,
} from './tenantArchiveCollector.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

const TENANT_EXPORT_PATH = '/api/tenant/export';
const TENANT_ARCHIVE_SIGNING_KEY_ENV = 'MISTRI_ARCHIVE_SIGNING_KEY';

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_ADMIN_ROLES: readonly string[] = Object.freeze(['admin', 'owner', 'tenant_admin']);
const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;

export interface TenantExportCaller {
  readonly tenantId: string;
  readonly actorId?: string;
  readonly roles?: readonly string[];
  readonly isTenantAdmin?: boolean;
}

export interface TenantArchiveExportAuditEvent {
  readonly app: string;
  readonly tenantId: string;
  readonly actorId?: string;
  readonly tables: readonly string[];
  readonly totalRows: number;
  readonly rootSha256: string;
  readonly signed: boolean;
}

export interface TenantExportMountOptions {
  /** Mount the self-serve tenant data export HTTP API (default `true`). */
  readonly enabled?: boolean;
  /** Route path (default `'/api/tenant/export'`). */
  readonly basePath?: string;
  /** Roles authorized to inspect and download tenant archives. */
  readonly adminRoles?: readonly string[];
  /** Explicit HMAC-SHA256 signing key (overrides `signingKeyEnv`). */
  readonly signingKey?: string;
  /** Environment variable holding the HMAC-SHA256 signing key (default `MISTRI_ARCHIVE_SIGNING_KEY`). */
  readonly signingKeyEnv?: string;
  /** Optional key identifier included in signed archive manifests. */
  readonly keyId?: string;
  /** Maximum total rows permitted per export (default `100_000`). */
  readonly maxRows?: number;
  /** Maximum rows permitted per table (default `50_000`). */
  readonly maxRowsPerTable?: number;
  /** Maximum JSON request body size in bytes (default 64 KiB). */
  readonly maxBodyBytes?: number;
  /** Optional audit callback invoked when an archive export succeeds. */
  readonly onExport?: (event: TenantArchiveExportAuditEvent) => void | Promise<void>;
}

interface TenantExportRequestOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly bound: Bound;
  readonly app: string;
  readonly ownership: Readonly<Record<string, ResourceOwnership>>;
  readonly source: TenantArchiveSource;
  readonly resources?: Readonly<Record<string, string>>;
  readonly authenticate: (req: IncomingMessage) => TenantExportCaller | null | Promise<TenantExportCaller | null>;
  /** Explicit tenant-admin predicate; falls back to `caller.isTenantAdmin` or `adminRoles`. */
  readonly isTenantAdmin?: (caller: TenantExportCaller) => boolean;
  /** Roles authorized to export tenant data (default `['admin', 'owner', 'tenant_admin']`). */
  readonly adminRoles?: readonly string[];
  /** Optional HMAC-SHA256 signing key for archive manifests. */
  readonly signingKey?: string;
  /** Optional key identifier recorded in signed manifests. */
  readonly keyId?: string;
  /** Maximum total rows exported across all tables. */
  readonly maxRows?: number;
  /** Maximum rows exported per individual table. */
  readonly maxRowsPerTable?: number;
  /** Maximum JSON body size in bytes (default 64 KiB). */
  readonly maxBodyBytes?: number;
  /** Route path (default `'/api/tenant/export'`). */
  readonly basePath?: string;
  /** Clock seam for deterministic `exportedAt` timestamps. */
  readonly now?: () => number;
  /** Optional audit callback invoked on successful export. */
  readonly onExport?: (event: TenantArchiveExportAuditEvent) => void | Promise<void>;
}

interface CreateTenantAuthExportInput {
  readonly exportConfig: TenantExportMountOptions | undefined;
  readonly appId: string;
  readonly ownership: Readonly<Record<string, ResourceOwnership>>;
  readonly resources?: Readonly<Record<string, string>>;
  readonly source: TenantArchiveSource;
  readonly brandingEditors?: readonly string[];
  readonly domainEditors?: readonly string[];
  readonly enrollment: Pick<TenantEnrollmentRuntime, 'discover'>;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly active: () => void;
  readonly now: () => number;
  readonly mappedHost: (req: IncomingMessage) => TenantHostIntent | undefined;
  readonly memberOf: (
    accountId: string,
    tenantId: string,
    surface: string,
  ) => Promise<{ readonly tenantId: string; readonly roles: readonly string[] } | null>;
}

class RequestValidationError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RequestValidationError';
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

function sanitizeFilenameSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || 'tenant';
}

function isExportAdmin(caller: TenantExportCaller | null | undefined, adminRoles: readonly string[]): boolean {
  if (!caller || typeof caller.tenantId !== 'string' || !caller.tenantId.trim()) return false;
  if (typeof caller.isTenantAdmin === 'boolean') return caller.isTenantAdmin;
  if (!Array.isArray(caller.roles)) return false;
  const allowed = new Set(adminRoles);
  return caller.roles.some((role) => typeof role === 'string' && allowed.has(role));
}

async function readOptionalJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new RequestValidationError(413, 'payload_too_large', `Request body exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RequestValidationError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RequestValidationError(400, 'invalid_json', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function parseTablesSelection(body: Record<string, unknown>): readonly string[] | undefined {
  if (body.tables === undefined) return undefined;
  if (!Array.isArray(body.tables)) {
    throw new RequestValidationError(400, 'invalid_tables', '"tables" must be an array of table names.');
  }
  if (body.tables.length === 0) {
    throw new RequestValidationError(400, 'invalid_tables', 'Select at least one table to export.');
  }
  const out: string[] = [];
  for (const item of body.tables) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new RequestValidationError(400, 'invalid_tables', 'Each entry in "tables" must be a non-empty string.');
    }
    out.push(item.trim());
  }
  return out;
}

/**
 * Handle self-serve tenant data export HTTP requests under `/api/tenant/export`.
 * Returns `false` when the request path does not belong to this route.
 */
export async function handleTenantExportRequest(options: TenantExportRequestOptions): Promise<boolean> {
  const { req, res, bound } = options;
  const basePath = (options.basePath ?? TENANT_EXPORT_PATH).replace(/\/+$/, '') || TENANT_EXPORT_PATH;

  const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
  if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
    return false;
  }

  const method = (req.method ?? 'GET').toUpperCase();

  // Enforce Host, Origin, and JSON write protection on every request.
  const refused = doorRefusal(req, bound, { writing: method !== 'GET' });
  if (refused) {
    sendJson(res, 403, { error: refused.error, code: 'forbidden' });
    return true;
  }

  // Require an authenticated caller.
  let caller: TenantExportCaller | null = null;
  try {
    caller = await options.authenticate(req);
  } catch {
    sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
    return true;
  }
  if (!caller || typeof caller.tenantId !== 'string' || !caller.tenantId.trim()) {
    sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
    return true;
  }

  const tenantId = caller.tenantId.trim();
  if (!TENANT_ID_RE.test(tenantId)) {
    sendJson(res, 403, { error: 'Invalid tenant context.', code: 'forbidden' });
    return true;
  }

  // Fail closed on any cross-tenant header or query mismatch.
  const headerTenant = tenantHttpHeader(req, headers.tenant)?.trim();
  if (headerTenant && headerTenant !== tenantId) {
    sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'tenant_mismatch' });
    return true;
  }
  const queryTenant = parsedUrl.searchParams.get('tenantId')?.trim();
  if (queryTenant && queryTenant !== tenantId) {
    sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'tenant_mismatch' });
    return true;
  }

  // Require tenant-admin authorization.
  const adminAllowed = options.isTenantAdmin
    ? options.isTenantAdmin(caller)
    : isExportAdmin(caller, options.adminRoles ?? DEFAULT_ADMIN_ROLES);
  if (!adminAllowed) {
    sendJson(res, 403, { error: 'Tenant administrator role required.', code: 'forbidden' });
    return true;
  }

  if (pathname !== basePath) {
    sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
    return true;
  }

  const signingKey = options.signingKey && options.signingKey.length > 0 ? options.signingKey : undefined;
  const signed = Boolean(signingKey);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  try {
    if (method === 'GET') {
      const preview = await collectTenantArchivePreview({
        app: options.app,
        tenantId,
        ownership: options.ownership,
        source: options.source,
        ...(options.resources ? { resources: options.resources } : {}),
      });
      sendJson(res, 200, {
        app: preview.app,
        tenantId: preview.tenantId,
        tables: preview.tables,
        totalRows: preview.totalRows,
        signed,
        ...(signed && options.keyId ? { keyId: options.keyId } : {}),
      });
      return true;
    }

    if (method === 'POST') {
      const body = await readOptionalJsonBody(req, maxBodyBytes);
      const tables = parseTablesSelection(body);
      const archive = await collectTenantArchive({
        app: options.app,
        tenantId,
        ownership: options.ownership,
        source: options.source,
        ...(options.resources ? { resources: options.resources } : {}),
        ...(tables !== undefined ? { tables } : {}),
        ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
        ...(options.maxRowsPerTable !== undefined ? { maxRowsPerTable: options.maxRowsPerTable } : {}),
        ...(signingKey ? { signingKey } : {}),
        ...(options.keyId ? { keyId: options.keyId } : {}),
        ...(options.now ? { exportedAt: new Date(options.now()) } : {}),
      });

      if (options.onExport) {
        await options.onExport({
          app: archive.manifest.app,
          tenantId,
          ...(caller.actorId ? { actorId: caller.actorId } : {}),
          tables: archive.manifest.tables.map((entry) => entry.name),
          totalRows: archive.manifest.totalRows,
          rootSha256: archive.manifest.rootSha256,
          signed: Boolean(archive.manifest.signature),
        });
      }

      const payload = JSON.stringify(archive);
      const safeId = sanitizeFilenameSegment(tenantId);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="tenant-${safeId}-archive.json"`,
        'x-mistri-archive-sha256': archive.manifest.rootSha256,
        'x-mistri-archive-signed': archive.manifest.signature ? 'true' : 'false',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(payload, 'utf8')),
      });
      res.end(payload);
      return true;
    }

    sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET, POST' });
    return true;
  } catch (error) {
    if (error instanceof RequestValidationError || error instanceof TenantArchiveCollectionError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    sendJson(res, 500, { error: 'Unable to complete tenant data export.', code: 'export_unavailable' });
    return true;
  }
}

/**
 * Build the auto-mounted `/api/tenant/export` handler for `tenantAuthenticatedHttp.ts`.
 * Wires session authentication, tenant-admin role checks, ownership scoping, and
 * optional HMAC-SHA256 archive signing via `MISTRI_ARCHIVE_SIGNING_KEY` (or explicit key).
 */
export function createTenantAuthExport(input: CreateTenantAuthExportInput): {
  readonly exportBasePath: string;
  readonly exportHandler: ((req: IncomingMessage, res: ServerResponse, bound: Bound) => Promise<boolean>) | undefined;
} {
  const {
    exportConfig = {},
    appId,
    ownership,
    resources,
    source,
    brandingEditors,
    domainEditors,
    enrollment,
    verify,
    active,
    now,
    mappedHost,
    memberOf,
  } = input;

  const enabled = exportConfig.enabled !== false;
  const exportBasePath = (exportConfig.basePath ?? TENANT_EXPORT_PATH).replace(/\/+$/, '') || TENANT_EXPORT_PATH;
  const adminRoles = exportConfig.adminRoles ?? [
    ...new Set([...DEFAULT_ADMIN_ROLES, ...(brandingEditors ?? []), ...(domainEditors ?? [])]),
  ];

  const resolveSigningKey = (): string | undefined => {
    if (exportConfig.signingKey !== undefined && exportConfig.signingKey.length > 0) {
      return exportConfig.signingKey;
    }
    const envName = exportConfig.signingKeyEnv ?? TENANT_ARCHIVE_SIGNING_KEY_ENV;
    const value = process.env[envName];
    return value && value.length > 0 ? value : undefined;
  };

  const authenticate = async (
    req: IncomingMessage,
  ): Promise<Readonly<{ tenantId: string; actorId: string; roles: readonly string[] }> | null> => {
    const proof = await verify(req);
    active();
    if (!proof || proof.expiresAt <= now()) return null;
    const expectedAccount = tenantHttpHeader(req, headers.account);
    if (expectedAccount !== undefined && expectedAccount !== proof.identity.id) return null;

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const headerTenant = tenantHttpHeader(req, headers.tenant)?.trim();
    const queryTenant = reqUrl.searchParams.get('tenantId')?.trim() || undefined;
    const hostTenant = mappedHost(req)?.tenant;

    if (headerTenant && hostTenant && headerTenant !== hostTenant) {
      return { tenantId: hostTenant, actorId: proof.identity.id, roles: [] };
    }
    if (queryTenant && hostTenant && queryTenant !== hostTenant) {
      return { tenantId: hostTenant, actorId: proof.identity.id, roles: [] };
    }

    let tenantId = headerTenant ?? queryTenant ?? hostTenant;
    if (tenantId === undefined) {
      const found = await enrollment.discover(req);
      active();
      if (found.status !== 'ready' || found.memberships.length !== 1) return null;
      tenantId = found.memberships[0]!.tenantId;
    }

    const member = await memberOf(proof.identity.id, tenantId, 'export').catch(() => null);
    active();
    return member
      ? { tenantId: member.tenantId, actorId: proof.identity.id, roles: member.roles }
      : { tenantId, actorId: proof.identity.id, roles: [] };
  };

  const exportHandler = enabled
    ? async (req: IncomingMessage, res: ServerResponse, bound: Bound): Promise<boolean> => {
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
        if (pathname !== exportBasePath && !pathname.startsWith(`${exportBasePath}/`)) {
          return false;
        }
        const signingKey = resolveSigningKey();
        return handleTenantExportRequest({
          req,
          res,
          bound,
          app: appId,
          ownership,
          ...(resources ? { resources } : {}),
          source,
          basePath: exportBasePath,
          adminRoles,
          ...(signingKey ? { signingKey } : {}),
          ...(exportConfig.keyId ? { keyId: exportConfig.keyId } : {}),
          ...(exportConfig.maxRows !== undefined ? { maxRows: exportConfig.maxRows } : {}),
          ...(exportConfig.maxRowsPerTable !== undefined ? { maxRowsPerTable: exportConfig.maxRowsPerTable } : {}),
          ...(exportConfig.maxBodyBytes !== undefined ? { maxBodyBytes: exportConfig.maxBodyBytes } : {}),
          ...(exportConfig.onExport ? { onExport: exportConfig.onExport } : {}),
          now,
          authenticate,
        });
      }
    : undefined;

  return {
    exportBasePath,
    exportHandler,
  };
}
