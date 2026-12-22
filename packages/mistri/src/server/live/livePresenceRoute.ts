/**
 * `POST /api/live/presence` and `GET /api/live/presence`: record-level viewer
 * and soft-lock presence over live sync.
 *
 * Every request requires:
 *   1. an authenticated session (401 when signed out);
 *   2. the HTTP door fence (`doorRefusal`, enforcing Host on reads and Host +
 *      same-origin / vouched Origin + JSON content-type on POST, matching
 *      `/api/update`);
 *   3. a read grant on the requested `table` for the caller's own session
 *      (403 otherwise — never leaking whether an unreadable table exists).
 *
 * Presence state is strictly partitioned in `LivePresenceRegistry` by
 * `(appId, scopeKey, table, recordKey)` (`app:<appId>` for standalone Apps,
 * `tenant:<tenantId>` for tenant Apps). Also exports `handleTenantLivePresence`
 * so tenant HTTP servers can mount the same endpoint without duplicating logic.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { HttpError, readJson, send } from '@mistriwork/engine/server/http/reply.js';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { findTable, primaryKey } from '@mistriwork/engine/shared/schema.js';
import { isRowPolicyApp, resolveAppAccess, type AppDef } from '../../shared/app.js';
import { sessionRoles } from '../../shared/appViewRoles.js';
import type { AppHost } from '../app/apps.js';
import { AppAccessDenied, authorizeResources } from '../app/appAccess.js';
import { appEntrypoint } from '../app/appEntrypoint.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { policyLiveScopeOf, type AppPolicyContext } from '../policy/appPolicyContext.js';
import { httpPolicyReads } from '../policy/appPolicyHttpHelpers.js';
import {
  appScopeKey,
  canonicalPresenceKey,
  defaultLivePresenceRegistry,
  livePresenceEnabled,
  presenceInitials,
  tenantScopeKey,
  type LivePresenceRegistry,
} from './livePresence.js';
import { probedKeys } from './liveRoute.js';

export const LIVE_PRESENCE_PATH = '/api/live/presence';

const MAX_PRESENCE_BODY_BYTES = 4096;
const MAX_TOKEN_LENGTH = 128;
const MAX_KEY_LENGTH = 512;

type PresenceActionMode = 'viewing' | 'editing' | 'leave';

function writePresenceJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>): void {
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (!res.headersSent) res.setHeader(name, value);
    }
  }
  if (!res.headersSent) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
  }
  send(res, status, body);
}

function writePresenceOff(res: ServerResponse, extraHeaders?: Readonly<Record<string, string>>): void {
  res.writeHead(204, {
    ...extraHeaders,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end();
}

/** Derive a safe viewer label from verified session attributes without exposing raw email addresses. */
function presenceDisplayName(identity: { name?: string; who?: string }): string {
  const named = typeof identity.name === 'string' ? identity.name.trim().replace(/\0/g, '') : '';
  if (named) return named.slice(0, 80);
  const who = typeof identity.who === 'string' ? identity.who.trim().replace(/\0/g, '') : '';
  if (who) {
    const at = who.indexOf('@');
    const handle = (at > 0 ? who.slice(0, at) : who).trim();
    if (handle) return handle.slice(0, 80);
  }
  return 'Member';
}

function hostOf(ctx: RequestContext): AppHost {
  const id = ctx.url.searchParams.get('app');
  const hosts = (ctx.appHosts ?? []) as AppHost[];
  const host = id ? hosts.find((each) => each.app.app.id === id) : hosts.length === 1 ? hosts[0] : undefined;
  if (!host) throw new HttpError(id ? 404 : 400, id ? 'Application not found.' : 'Choose an application.');
  return host;
}

function parseToken(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new HttpError(400, `Invalid ${field}.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_LENGTH || trimmed.includes('\0')) {
    throw new HttpError(400, `Invalid ${field}.`);
  }
  return trimmed;
}

function parseRecordKey(value: unknown): string {
  if (typeof value === 'string') {
    const normalized = canonicalPresenceKey(value);
    if (!normalized || normalized.length > MAX_KEY_LENGTH || normalized.includes('\0')) {
      throw new HttpError(400, 'Invalid record key.');
    }
    return normalized;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const normalized = canonicalPresenceKey(value as Record<string, unknown>);
    if (!normalized || normalized.length > MAX_KEY_LENGTH || normalized.includes('\0')) {
      throw new HttpError(400, 'Invalid record key.');
    }
    return normalized;
  }
  throw new HttpError(400, 'Invalid record key.');
}

function parseMode(value: unknown): PresenceActionMode {
  if (value === 'viewing' || value === 'editing' || value === 'leave') return value;
  throw new HttpError(400, 'Presence mode must be viewing, editing, or leave.');
}

async function readableTablesForApp(ctx: RequestContext, host: AppHost): Promise<ReadonlySet<string>> {
  const app = host.app.app;
  if (isRowPolicyApp(app)) {
    const policyContext = ctx.policyContext as AppPolicyContext | undefined;
    if (!policyContext) throw new AppAccessDenied();
    const scope = policyLiveScopeOf(policyContext);
    if (!scope) throw new AppAccessDenied();
    const readable = new Set<string>();
    for (const table of policyContext.schema.tables) {
      const rule = scope.rows[table.id];
      if (rule !== undefined && rule !== false) readable.add(table.id);
    }
    return readable;
  }
  const target = appEntrypoint(host, ctx.registry);
  if (!target) throw new HttpError(503, 'Application data is unavailable.');
  const releases: Array<() => void> = [];
  try {
    const resources = await loadAppRuntimeResources(ctx.registry, app, target, (owner) => releases.push(ctx.registry.lease(owner)));
    const access = resolveAppAccess(app, resources.schema, sessionRoles(ctx.identity.role));
    const authorized = authorizeResources(resources, access);
    return new Set(authorized.schema.tables.map((table) => table.id));
  } finally {
    for (const release of releases.reverse()) release();
  }
}

function parsePresenceRecordKey(recordKey: string, pkCols: readonly string[]): Record<string, string | number> | undefined {
  if (!pkCols.length) return undefined;
  const trimmed = recordKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const out: Record<string, string | number> = {};
      for (const col of pkCols) {
        const v = (parsed as Record<string, unknown>)[col];
        if (typeof v !== 'string' && typeof v !== 'number') return undefined;
        out[col] = v;
      }
      return out;
    } catch {
      return undefined;
    }
  }
  if (pkCols.length === 1) return { [pkCols[0]!]: trimmed };
  return undefined;
}

interface ScopedPresenceRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly bound: Bound;
  readonly app: AppDef;
  readonly scopeKey: string;
  readonly accountId: string | undefined;
  readonly displayName: string;
  readonly canReadTable: (table: string) => Promise<boolean> | boolean;
  readonly canReadRecord?: (table: string, recordKey: string) => Promise<boolean> | boolean;
  readonly registry: LivePresenceRegistry;
  readonly headers?: Readonly<Record<string, string>>;
}

async function handleScopedPresence(input: ScopedPresenceRequest): Promise<void> {
  const { req, res, url, bound, app, scopeKey, accountId, displayName, canReadTable, canReadRecord, registry, headers } = input;
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'POST') {
    if (!res.headersSent) res.setHeader('allow', 'GET, POST');
    writePresenceJson(res, 405, { error: 'Presence uses GET or POST.' }, headers);
    return;
  }
  const refused = doorRefusal(req, bound, { writing: req.method !== 'GET' });
  if (refused) {
    writePresenceJson(res, 403, { error: refused.error }, headers);
    return;
  }
  if (!accountId || !accountId.trim()) {
    writePresenceJson(res, 401, { error: 'Sign in to continue.' }, headers);
    return;
  }
  if (!livePresenceEnabled(app)) {
    writePresenceOff(res, headers);
    return;
  }

  if (method === 'GET') {
    const table = parseToken(url.searchParams.get('table'), 'table');
    const recordKey = parseRecordKey(url.searchParams.get('key'));
    const rawTabId = url.searchParams.get('tabId');
    const tabId = rawTabId !== null && rawTabId !== '' ? parseToken(rawTabId, 'tabId') : undefined;
    if (!(await canReadTable(table)) || (canReadRecord && !(await canReadRecord(table, recordKey)))) {
      writePresenceJson(res, 403, { error: 'You do not have permission to view this resource.' }, headers);
      return;
    }
    if (app.resources?.[table]?.live === false) {
      writePresenceJson(res, 200, { viewers: [] }, headers);
      return;
    }
    const viewers = registry.viewersFor({
      appId: app.id,
      scopeKey,
      table,
      recordKey,
      ...(tabId ? { excludeTabId: tabId } : {}),
    });
    writePresenceJson(res, 200, { viewers }, headers);
    return;
  }

  const body = await readJson(req, MAX_PRESENCE_BODY_BYTES);
  const table = parseToken(body.table, 'table');
  const recordKey = parseRecordKey(body.key);
  const mode = parseMode(body.mode);
  const activeField =
    typeof body.activeField === 'string' && body.activeField.trim() !== '' ? parseToken(body.activeField, 'activeField') : undefined;
  const surface = body.surface === 'board' || body.surface === 'record' ? body.surface : undefined;
  const documentId = req.headers['x-mistri-document'];
  const document = documentId ? { documentId: parseToken(documentId, 'documentId') } : {};
  const tabId = parseToken(body.tabId, 'tabId');
  if (!(await canReadTable(table)) || (mode !== 'leave' && canReadRecord && !(await canReadRecord(table, recordKey)))) {
    writePresenceJson(res, 403, { error: 'You do not have permission to view this resource.' }, headers);
    return;
  }
  if (app.resources?.[table]?.live === false) {
    writePresenceJson(res, 200, { viewers: [] }, headers);
    return;
  }

  if (mode === 'leave') {
    registry.leave({ ...document, appId: app.id, scopeKey, accountId: accountId.trim(), tabId, table, recordKey });
  } else {
    registry.heartbeat({
      ...document,
      appId: app.id,
      scopeKey,
      table,
      recordKey,
      accountId: accountId.trim(),
      tabId,
      displayName,
      initials: presenceInitials(displayName),
      mode,
      ...(activeField ? { activeField } : {}),
      ...(surface ? { surface } : {}),
    });
  }
  const viewers = registry.viewersFor({
    appId: app.id,
    scopeKey,
    table,
    recordKey,
    excludeTabId: tabId,
  });
  writePresenceJson(res, 200, { viewers }, headers);
}

/** Answer `/api/live/presence` on a standalone App server; returns false for any other path. */
export async function livePresenceRoute(
  ctx: RequestContext,
  registry: LivePresenceRegistry = defaultLivePresenceRegistry(),
): Promise<boolean> {
  if (ctx.path !== LIVE_PRESENCE_PATH) return false;
  const method = ctx.req.method ?? 'GET';
  if (method !== 'GET' && method !== 'POST') {
    ctx.res.setHeader('allow', 'GET, POST');
    writePresenceJson(ctx.res, 405, { error: 'Presence uses GET or POST.' });
    return true;
  }
  if (!ctx.appHosts?.length) {
    writePresenceOff(ctx.res);
    return true;
  }
  const host = hostOf(ctx);
  const app = host.app.app;
  const accountId = typeof ctx.identity.id === 'string' && ctx.identity.id.trim() ? ctx.identity.id.trim() : undefined;
  const displayName = presenceDisplayName(ctx.identity);
  await handleScopedPresence({
    req: ctx.req,
    res: ctx.res,
    url: ctx.url,
    bound: ctx.bound,
    app,
    scopeKey: appScopeKey(app.id),
    accountId,
    displayName,
    canReadTable: async (table) => (await readableTablesForApp(ctx, host)).has(table),
    ...(isRowPolicyApp(app)
      ? {
          canReadRecord: async (tableId: string, recordKey: string) => {
            const policyContext = ctx.policyContext as AppPolicyContext | undefined;
            if (!policyContext) return false;
            const scope = policyLiveScopeOf(policyContext);
            if (!scope) return false;
            const rule = scope.rows[tableId];
            if (rule === undefined || rule === false) return false;
            if (rule === true) return true;
            const table = findTable(policyContext.schema, tableId);
            if (!table) return false;
            const keyObj = parsePresenceRecordKey(recordKey, primaryKey(table));
            if (!keyObj) return false;
            const admitted = await probedKeys((req) => httpPolicyReads(policyContext).adapter.query(req), table.id, [keyObj]);
            return admitted.size > 0;
          },
        }
      : {}),
    registry,
  });
  return true;
}

/** Parameters for mounting `/api/live/presence` inside a tenant HTTP server. */
interface TenantLivePresenceOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly bound: Bound;
  readonly app: AppDef;
  readonly tenantId: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly readableTables: ReadonlySet<string>;
  readonly canReadRecord?: (table: string, recordKey: string) => Promise<boolean> | boolean;
  readonly registry?: LivePresenceRegistry;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Clean helper for mounting `/api/live/presence` on tenant-authenticated HTTP servers.
 * Enforces `doorRefusal`, authenticated tenant identity, table read grant, optional row-policy
 * record probing, and strict `tenant:<tenantId>` isolation. Returns `false` when the path is
 * not `/api/live/presence`.
 */
export async function handleTenantLivePresence(options: TenantLivePresenceOptions): Promise<boolean> {
  if (options.url.pathname !== LIVE_PRESENCE_PATH) return false;
  await handleScopedPresence({
    req: options.req,
    res: options.res,
    url: options.url,
    bound: options.bound,
    app: options.app,
    scopeKey: tenantScopeKey(options.tenantId),
    accountId: options.accountId,
    displayName: options.displayName.trim() || 'Member',
    canReadTable: (table) => options.readableTables.has(table),
    ...(options.canReadRecord ? { canReadRecord: options.canReadRecord } : {}),
    registry: options.registry ?? defaultLivePresenceRegistry(),
    headers: options.headers,
  });
  return true;
}
