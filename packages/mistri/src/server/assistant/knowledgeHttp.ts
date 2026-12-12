/**
 * Admin-gated HTTP route handlers for the self-serve Assistant Knowledge Base
 * (`/api/assistant/knowledge` on plain Apps and `/api/tenant/knowledge` on
 * tenant Apps).
 *
 * - `GET    <basePath>`     — list documents for active `(appId, tenantId)` scope with previews and quota
 * - `POST   <basePath>`     — upload or update a markdown, plain-text, or base64 PDF knowledge document
 * - `DELETE <basePath>/:id` — remove a knowledge document strictly scoped to `(appId, tenantId)`
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import { KnowledgeValidationError, summarizeKnowledgeDoc, type KnowledgeDocStore, type KnowledgeScope } from './knowledgeStore.js';

export const TENANT_KNOWLEDGE_BASE_PATH = '/api/tenant/knowledge';
export const ASSISTANT_KNOWLEDGE_BASE_PATH = '/api/assistant/knowledge';

const DEFAULT_ADMIN_ROLES: readonly string[] = Object.freeze(['admin', 'owner', 'tenant_admin']);
/** Default max JSON body size (2 MiB, accommodating 1 MiB base64-encoded PDF uploads plus JSON overhead). */
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;

/** Authenticated caller identity and active scope resolved for a knowledge route request. */
export interface KnowledgeCaller {
  readonly appId: string;
  /** Active tenant id on tenant Apps, or `''` on plain Apps. */
  readonly tenantId?: string;
  readonly actorId?: string;
  readonly roles?: readonly string[];
  readonly isAdmin?: boolean;
}

/** Per-request options for `handleKnowledgeRequest`. */
interface KnowledgeRequestOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly bound: Bound;
  readonly store: KnowledgeDocStore;
  readonly authenticate: (req: IncomingMessage) => KnowledgeCaller | null | Promise<KnowledgeCaller | null>;
  /** Route prefix (default `'/api/tenant/knowledge'`). */
  readonly basePath?: string;
  /** Require a non-empty tenant id (default `true` when `basePath` starts with `/api/tenant/`, otherwise `false`). */
  readonly requireTenant?: boolean;
  /** Explicit admin authorization predicate; falls back to `caller.isAdmin` or role intersection. */
  readonly isAdmin?: (caller: KnowledgeCaller) => boolean;
  /** Roles granted knowledge base administration access (default `['admin', 'owner', 'tenant_admin']`). */
  readonly adminRoles?: readonly string[];
  /** Maximum JSON request body size in bytes (default 2 MiB). */
  readonly maxBodyBytes?: number;
}

/** Configuration for the reusable route handler factory `createKnowledgeRouteHandler`. */
interface KnowledgeRouteHandlerOptions {
  readonly store: KnowledgeDocStore | (() => KnowledgeDocStore | Promise<KnowledgeDocStore>);
  readonly authenticate: (req: IncomingMessage) => KnowledgeCaller | null | Promise<KnowledgeCaller | null>;
  readonly basePath?: string;
  readonly requireTenant?: boolean;
  readonly isAdmin?: (caller: KnowledgeCaller) => boolean;
  readonly adminRoles?: readonly string[];
  readonly maxBodyBytes?: number;
}

class BodyReadError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BodyReadError';
  }
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string') return raw[0];
  return undefined;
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

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new BodyReadError(413, 'payload_too_large', `Request body exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    throw new BodyReadError(400, 'invalid_json', 'A JSON object body is required.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BodyReadError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BodyReadError(400, 'invalid_json', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

/** True when `caller` is authorized to manage assistant knowledge documents. */
export function isKnowledgeAdmin(caller: KnowledgeCaller | null | undefined, adminRoles: readonly string[] = DEFAULT_ADMIN_ROLES): boolean {
  if (!caller || typeof caller.appId !== 'string' || !caller.appId.trim()) return false;
  if (typeof caller.isAdmin === 'boolean') return caller.isAdmin;
  if (!Array.isArray(caller.roles)) return false;
  const allowed = new Set(adminRoles);
  return caller.roles.some((role) => typeof role === 'string' && allowed.has(role));
}

export function normalizeKnowledgeBasePath(raw?: string): string {
  const trimmed = (raw ?? TENANT_KNOWLEDGE_BASE_PATH).trim().replace(/\/+$/, '');
  return trimmed.startsWith('/') ? trimmed : `/${trimmed || 'api/tenant/knowledge'}`;
}

/**
 * Handle self-serve assistant knowledge base HTTP requests (`GET`, `POST`, `DELETE /:id`).
 * Returns `false` when the request path does not match `basePath`.
 */
export async function handleKnowledgeRequest(options: KnowledgeRequestOptions): Promise<boolean> {
  const { req, res, bound, store } = options;
  const basePath = normalizeKnowledgeBasePath(options.basePath);
  const requireTenant = options.requireTenant ?? basePath.startsWith('/api/tenant/');

  const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
  const isRoot = pathname === basePath;
  const isItem = pathname.startsWith(`${basePath}/`);
  if (!isRoot && !isItem) {
    return false;
  }

  const method = (req.method ?? 'GET').toUpperCase();

  // Enforce Host, Origin, and JSON write protection on every request.
  const refused = doorRefusal(req, bound, { writing: method !== 'GET' });
  if (refused) {
    sendJson(res, 403, { error: refused.error, code: 'forbidden' });
    return true;
  }

  // Require authenticated caller.
  let caller: KnowledgeCaller | null = null;
  try {
    caller = await options.authenticate(req);
  } catch {
    sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
    return true;
  }
  if (!caller || typeof caller.appId !== 'string' || !caller.appId.trim()) {
    sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
    return true;
  }

  const appId = caller.appId.trim();
  const tenantId = typeof caller.tenantId === 'string' ? caller.tenantId.trim() : '';

  if (requireTenant) {
    if (!tenantId) {
      sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
      return true;
    }
    if (!TENANT_ID_RE.test(tenantId)) {
      sendJson(res, 403, { error: 'Invalid tenant context.', code: 'forbidden' });
      return true;
    }
  } else if (tenantId && !TENANT_ID_RE.test(tenantId)) {
    sendJson(res, 403, { error: 'Invalid tenant context.', code: 'forbidden' });
    return true;
  }

  // Fail closed on any cross-tenant header or query mismatch.
  const headerTenant = singleHeader(req, headers.tenant)?.trim();
  if (headerTenant && headerTenant !== tenantId) {
    sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'tenant_mismatch' });
    return true;
  }
  const queryTenant = parsedUrl.searchParams.get('tenantId')?.trim();
  if (queryTenant && queryTenant !== tenantId) {
    sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'tenant_mismatch' });
    return true;
  }

  // Require administrator authorization.
  const adminAllowed = options.isAdmin ? options.isAdmin(caller) : isKnowledgeAdmin(caller, options.adminRoles ?? DEFAULT_ADMIN_ROLES);
  if (!adminAllowed) {
    sendJson(res, 403, { error: 'Administrator role required to manage knowledge documents.', code: 'forbidden' });
    return true;
  }

  const scope: KnowledgeScope = Object.freeze({ appId, tenantId });
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  try {
    if (isRoot) {
      if (method === 'GET') {
        const [documents, quota] = await Promise.all([store.list(scope), store.quota(scope)]);
        sendJson(res, 200, { appId, tenantId, documents, quota });
        return true;
      }

      if (method === 'POST') {
        const body = await readJsonBody(req, maxBodyBytes);
        const result = await store.upsert(scope, {
          ...(typeof body.id === 'string' ? { id: body.id } : {}),
          title: body.title as string,
          ...(typeof body.filename === 'string' ? { filename: body.filename } : {}),
          ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
          ...(typeof body.content === 'string' ? { content: body.content } : {}),
          ...(typeof body.base64 === 'string' ? { base64: body.base64 } : {}),
          createdBy: caller.actorId ?? '',
        });
        const quota = await store.quota(scope);
        sendJson(res, result.created ? 201 : 200, {
          document: summarizeKnowledgeDoc(result.doc),
          created: result.created,
          deduplicated: result.deduplicated,
          quota,
        });
        return true;
      }

      sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET, POST' });
      return true;
    }

    // Item route: DELETE <basePath>/:id
    const rawSegment = pathname.slice(basePath.length + 1);
    if (!rawSegment || rawSegment.includes('/')) {
      sendJson(res, 404, { error: 'Knowledge document not found.', code: 'not_found' });
      return true;
    }

    if (method !== 'DELETE') {
      sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'DELETE' });
      return true;
    }

    let docId: string;
    try {
      docId = decodeURIComponent(rawSegment).trim();
    } catch {
      sendJson(res, 400, { error: 'Invalid knowledge document id.', code: 'invalid_id' });
      return true;
    }
    if (!docId || docId.includes('/') || docId.includes('\\') || docId.includes('\0')) {
      sendJson(res, 400, { error: 'Invalid knowledge document id.', code: 'invalid_id' });
      return true;
    }

    const removed = await store.remove(scope, docId);
    if (!removed) {
      sendJson(res, 404, { error: 'Knowledge document not found.', code: 'not_found' });
      return true;
    }
    const quota = await store.quota(scope);
    sendJson(res, 200, { removed: true, id: docId, quota });
    return true;
  } catch (error) {
    if (error instanceof KnowledgeValidationError || error instanceof BodyReadError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    sendJson(res, 500, { error: 'Unable to complete knowledge request.', code: 'knowledge_unavailable' });
    return true;
  }
}

/**
 * Create a reusable HTTP route handler for either `/api/tenant/knowledge` (tenant Apps)
 * or `/api/assistant/knowledge` (plain Apps).
 */
export function createKnowledgeRouteHandler(
  options: KnowledgeRouteHandlerOptions,
): (req: IncomingMessage, res: ServerResponse, bound: Bound) => Promise<boolean> {
  const basePath = normalizeKnowledgeBasePath(options.basePath);
  return async (req: IncomingMessage, res: ServerResponse, bound: Bound): Promise<boolean> => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
      return false;
    }
    const store = typeof options.store === 'function' ? await options.store() : options.store;
    return handleKnowledgeRequest({
      req,
      res,
      bound,
      store,
      basePath,
      authenticate: options.authenticate,
      requireTenant: options.requireTenant,
      isAdmin: options.isAdmin,
      adminRoles: options.adminRoles,
      maxBodyBytes: options.maxBodyBytes,
    });
  };
}
