/**
 * HTTP route wiring for `/api/record-comments` and `/api/record-comments/:id` on
 * both standalone/row-policy App servers (`recordCommentsRoute`) and tenant HTTP
 * servers (`handleTenantRecordComments`).
 *
 * Enforces:
 * - `doorRefusal` (Host + same-origin / vouched Origin on writes)
 * - authenticated session (`401` when signed out on auth-enabled Apps)
 * - record-level read visibility (`canReadRecord`, respecting row policies and
 *   tenant isolation) before returning or mutating any comment thread
 * - automatic SQLite / PostgreSQL store lifecycle per host/deployment.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { sharedPgConnections, type PgConnectionManager } from '@mistriwork/engine/adapters/postgresPool.js';
import { RUNTIME_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { readJson, send } from '@mistriwork/engine/server/http/reply.js';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { findTable, primaryKey } from '@mistriwork/engine/shared/schema.js';
import { isRowPolicyApp, resolveAppAccess, type AppDef } from '../../shared/app.js';
import { appUsesRecordComments } from '../../shared/appModel.js';
import { sessionRoles } from '../../shared/appViewRoles.js';
import type { AppHost } from '../app/apps.js';
import { authorizeResources } from '../app/appAccess.js';
import { appEntrypoint } from '../app/appEntrypoint.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import { probedKeys } from '../live/liveRoute.js';
import type { AppPolicyContext } from '../policy/appPolicyContext.js';
import { httpPolicyReads } from '../policy/appPolicyHttpHelpers.js';
import {
  createPostgresRecordCommentsStore,
  createSqliteRecordCommentsStore,
  dispatchRecordCommentsHttp,
  postgresRecordCommentsReady,
  sqliteRecordCommentsReady,
  type RecordCommentActor,
  type RecordCommentsHooks,
  type RecordCommentsStore,
} from './recordComments.js';

export const RECORD_COMMENTS_PATH = '/api/record-comments';

const MAX_COMMENT_HTTP_BYTES = 16 * 1024;
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PATCH', 'DELETE']);

function writeCommentJson(res: ServerResponse, status: number, body: unknown, headers?: Readonly<Record<string, string>>): void {
  if (!res.headersSent) {
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (headers) {
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    }
  }
  send(res, status, body);
}

function commentIdFromPath(pathname: string): string | undefined {
  if (pathname === RECORD_COMMENTS_PATH) return undefined;
  if (!pathname.startsWith(`${RECORD_COMMENTS_PATH}/`)) return undefined;
  const raw = pathname.slice(RECORD_COMMENTS_PATH.length + 1);
  if (!raw || raw.includes('/')) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function parseRecordKeyObject(recordKey: string, pkCols: readonly string[]): Record<string, string | number> | undefined {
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

interface ManagedStore {
  readonly store: RecordCommentsStore;
  close(): Promise<void>;
}

const storesByRegistry = new WeakMap<Registry, Map<string, ManagedStore>>();

/**
 * Open a provisioned `RecordCommentsStore` without ever executing DDL inside a request.
 * Returns `undefined` if the database does not already hold `__mistri_record_comments`.
 */
async function openCommentsStoreForUrl(url: string, hooks?: RecordCommentsHooks): Promise<ManagedStore | undefined> {
  if (/^postgres(ql)?:\/\//i.test(url)) {
    const pg: PgConnectionManager = sharedPgConnections(url, RUNTIME_STORE_POOL);
    const queryable = {
      query: ((sql: string | { text: string; values?: unknown[] }, params?: unknown[]) =>
        pg.withWriteClient((c) =>
          typeof sql === 'string' ? c.query(sql, params) : c.query(sql.text, sql.values),
        )) as unknown as Parameters<typeof createPostgresRecordCommentsStore>[0]['query'],
    };
    if (!(await postgresRecordCommentsReady(queryable))) {
      await pg.close().catch(() => {});
      return undefined;
    }
    const store = createPostgresRecordCommentsStore(queryable, { ...hooks, ensureSchema: false });
    return {
      store,
      close: () => pg.close().catch(() => {}),
    };
  }
  const dbPath = url === ':memory:' ? ':memory:' : url.replace(/^file:/, '');
  const db = new DatabaseSync(dbPath);
  if (!sqliteRecordCommentsReady(db)) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    return undefined;
  }
  const store = createSqliteRecordCommentsStore(db, { ...hooks, ensureSchema: false });
  return {
    store,
    close: async () => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/** Open or reuse an already-provisioned `RecordCommentsStore` bound to an App's database inside a `Registry`. */
async function recordCommentsStoreFor(
  registry: Registry,
  host: AppHost,
  hooks?: RecordCommentsHooks,
): Promise<RecordCommentsStore | undefined> {
  const entrypoint = appEntrypoint(host, registry);
  if (!entrypoint) return undefined;
  const openable = registry.openableUrlOf(entrypoint);
  if (!openable) return undefined;
  let map = storesByRegistry.get(registry);
  if (!map) {
    map = new Map();
    storesByRegistry.set(registry, map);
  }
  const existing = map.get(openable);
  if (existing) return existing.store;
  const managed = await openCommentsStoreForUrl(openable, hooks);
  if (!managed) return undefined;
  map.set(openable, managed);
  return managed.store;
}

function hostOf(ctx: RequestContext): AppHost | undefined {
  const appId = ctx.url.searchParams.get('app');
  if (appId) return ctx.appHosts?.find((h) => h.app.app.id === appId);
  return ctx.appHosts?.[0];
}

/** Handle `GET|POST|PATCH|DELETE /api/record-comments[/:id]` on a standalone or row-policy App server. */
export async function recordCommentsRoute(ctx: RequestContext, storeOverride?: RecordCommentsStore): Promise<boolean> {
  if (ctx.path !== RECORD_COMMENTS_PATH && !ctx.path.startsWith(`${RECORD_COMMENTS_PATH}/`)) return false;
  const method = (ctx.req.method ?? 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    if (!ctx.res.headersSent) ctx.res.setHeader('allow', 'GET, POST, PATCH, DELETE');
    writeCommentJson(ctx.res, 405, { error: 'Record comments support GET, POST, PATCH, and DELETE.' });
    return true;
  }
  const refused = doorRefusal(ctx.req, ctx.bound, { writing: method !== 'GET' });
  if (refused) {
    writeCommentJson(ctx.res, 403, { error: refused.error });
    return true;
  }
  const host = hostOf(ctx);
  if (!host) {
    writeCommentJson(ctx.res, 404, { error: 'No App is mounted for record comments.' });
    return true;
  }
  const app = host.app.app;
  if (!storeOverride && !appUsesRecordComments(app)) {
    writeCommentJson(ctx.res, 404, { error: 'Record comments are not enabled for this App.' });
    return true;
  }
  if (app.auth && !ctx.identity.id) {
    writeCommentJson(ctx.res, 401, { error: 'Sign in to continue.' });
    return true;
  }
  const roles = sessionRoles(ctx.identity.role);
  const actor: RecordCommentActor = {
    id: ctx.identity.id ?? 'local',
    name: ctx.identity.who || ctx.identity.id || 'Member',
    isAdmin: roles.includes('admin'),
  };
  const body = method === 'POST' || method === 'PATCH' ? await readJson(ctx.req, MAX_COMMENT_HTTP_BYTES) : undefined;
  const commentId = commentIdFromPath(ctx.path);
  const limitParam = ctx.url.searchParams.get('limit');
  const parsedLimit = limitParam && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;

  const canReadRecord = async (resource: string, recordKey: string): Promise<boolean> => {
    if (isRowPolicyApp(app)) {
      const policyContext = ctx.policyContext as AppPolicyContext | undefined;
      if (!policyContext) return false;
      const table = findTable(policyContext.schema, resource);
      if (!table) return false;
      const keyObj = parseRecordKeyObject(recordKey, primaryKey(table));
      if (!keyObj) return false;
      const admitted = await probedKeys((q) => httpPolicyReads(policyContext).adapter.query(q), table.id, [keyObj]);
      return admitted.size > 0;
    }
    const target = appEntrypoint(host, ctx.registry);
    if (!target) return false;
    const releases: Array<() => void> = [];
    try {
      const resources = await loadAppRuntimeResources(ctx.registry, app, target, (owner) => releases.push(ctx.registry.lease(owner)));
      const access = resolveAppAccess(app, resources.schema, roles);
      const authorized = authorizeResources(resources, access);
      const table = findTable(authorized.schema, resource);
      if (!table) return false;
      const keyObj = parseRecordKeyObject(recordKey, primaryKey(table));
      if (!keyObj) return false;
      const admitted = await probedKeys((q) => authorized.adapter.query(q), table.id, [keyObj]);
      return admitted.size > 0;
    } finally {
      for (const release of releases.reverse()) release();
    }
  };

  const reply = await dispatchRecordCommentsHttp({
    method: method as 'GET' | 'POST' | 'PATCH' | 'DELETE',
    ...(commentId ? { commentId } : {}),
    appId: app.id,
    resource: ctx.url.searchParams.get('resource') ?? undefined,
    recordKey: ctx.url.searchParams.get('recordKey') ?? undefined,
    cursor: ctx.url.searchParams.get('cursor') ?? undefined,
    ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    ...(body ? { body } : {}),
    actor,
    store: () => storeOverride ?? recordCommentsStoreFor(ctx.registry, host),
    canReadRecord,
  });
  writeCommentJson(ctx.res, reply.status, reply.body);
  return true;
}

/** Parameters for mounting `/api/record-comments[/:id]` inside a tenant HTTP server. */
interface TenantRecordCommentsOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly bound: Bound;
  readonly app: AppDef;
  readonly tenantId: string;
  readonly actor: RecordCommentActor;
  readonly store: RecordCommentsStore | (() => RecordCommentsStore | undefined | Promise<RecordCommentsStore | undefined>);
  readonly canReadRecord: (resource: string, recordKey: string) => Promise<boolean>;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Handle `GET|POST|PATCH|DELETE /api/record-comments[/:id]` inside a tenant HTTP server. */
export async function handleTenantRecordComments(options: TenantRecordCommentsOptions): Promise<boolean> {
  const pathname = options.url.pathname;
  if (pathname !== RECORD_COMMENTS_PATH && !pathname.startsWith(`${RECORD_COMMENTS_PATH}/`)) return false;
  const method = (options.req.method ?? 'GET').toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    if (!options.res.headersSent) options.res.setHeader('allow', 'GET, POST, PATCH, DELETE');
    writeCommentJson(options.res, 405, { error: 'Record comments support GET, POST, PATCH, and DELETE.' }, options.headers);
    return true;
  }
  const refused = doorRefusal(options.req, options.bound, { writing: method !== 'GET' });
  if (refused) {
    writeCommentJson(options.res, 403, { error: refused.error }, options.headers);
    return true;
  }
  const body = method === 'POST' || method === 'PATCH' ? await readJson(options.req, MAX_COMMENT_HTTP_BYTES) : undefined;
  const commentId = commentIdFromPath(pathname);
  const limitParam = options.url.searchParams.get('limit');
  const parsedLimit = limitParam && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;

  const reply = await dispatchRecordCommentsHttp({
    method: method as 'GET' | 'POST' | 'PATCH' | 'DELETE',
    ...(commentId ? { commentId } : {}),
    appId: options.app.id,
    tenantId: options.tenantId,
    resource: options.url.searchParams.get('resource') ?? undefined,
    recordKey: options.url.searchParams.get('recordKey') ?? undefined,
    cursor: options.url.searchParams.get('cursor') ?? undefined,
    ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    ...(body ? { body } : {}),
    actor: options.actor,
    store: options.store,
    canReadRecord: options.canReadRecord,
  });
  writeCommentJson(options.res, reply.status, reply.body, options.headers);
  return true;
}

/** Open an already-provisioned SQLite or PostgreSQL `RecordCommentsStore` from a tenant server's storage source (never runs DDL). */
export function openTenantRecordCommentsStore(
  source: { readonly path: string } | { readonly url: string },
  hooks?: RecordCommentsHooks,
): Promise<ManagedStore | undefined> {
  return openCommentsStoreForUrl('url' in source ? source.url : source.path, hooks);
}

/** Build a row-scoped `canReadRecord` probe over any table schema + query function. */
export function recordProbeChecker(
  schema: Parameters<typeof findTable>[0],
  query: Parameters<typeof probedKeys>[0],
): (resource: string, recordKey: string) => Promise<boolean> {
  return async (resource, recordKey) => {
    const table = findTable(schema, resource);
    if (!table) return false;
    const keyObj = parseRecordKeyObject(recordKey, primaryKey(table));
    if (!keyObj) return false;
    const admitted = await probedKeys(query, table.id, [keyObj]);
    return admitted.size > 0;
  };
}
