/**
 * Authenticated tenant-admin HTTP routes for self-serve tenant webhooks:
 *
 * - `GET    /endpoints`             — list tenant webhook endpoints
 * - `POST   /endpoints`             — register an endpoint (SSRF-validated, returns initial secret once)
 * - `PATCH  /endpoints/:id`         — update endpoint url/events/active/description
 * - `DELETE /endpoints/:id`         — remove an endpoint
 * - `POST   /endpoints/:id/rotate`  — rotate signing secret with dual-secret grace window
 * - `GET    /deliveries`            — list recent deliveries (`?endpointId=...&limit=...`)
 * - `POST   /deliveries/:id/replay` — replay a prior delivery
 *
 * Enforces strict tenant-admin role checks, core-egress SSRF validation,
 * bounded JSON request bodies, and `X-Content-Type-Options: nosniff` /
 * `Cache-Control: no-store` response headers on every reply.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TenantWebhookDelivery, TenantWebhookEndpoint } from './tenantWebhookRegistry.js';
import { validateTenantWebhookUrl } from './tenantWebhookRegistryPostgres.js';

const DEFAULT_ADMIN_ROLES: readonly string[] = Object.freeze(['admin', 'owner', 'tenant_admin']);
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const MAX_GRACE_PERIOD_MS = 30 * 24 * 60 * 60_000;

export interface TenantWebhookCaller {
  readonly tenantId: string;
  readonly actorId?: string;
  readonly roles: readonly string[];
}

export interface TenantWebhookRegistryLike {
  register(input: {
    readonly tenantId: string;
    readonly url: string;
    readonly events: readonly string[];
    readonly description?: string;
  }):
    | { readonly endpoint: TenantWebhookEndpoint; readonly secret: string }
    | Promise<{ readonly endpoint: TenantWebhookEndpoint; readonly secret: string }>;
  list(tenantId: string): readonly TenantWebhookEndpoint[] | Promise<readonly TenantWebhookEndpoint[]>;
  update?(
    tenantId: string,
    endpointId: string,
    patch: { readonly url?: string; readonly events?: readonly string[]; readonly active?: boolean; readonly description?: string },
  ): TenantWebhookEndpoint | Promise<TenantWebhookEndpoint>;
  rotateSecret(
    tenantId: string,
    endpointId: string,
    options?: { readonly gracePeriodMs?: number },
  ):
    | { readonly endpoint: TenantWebhookEndpoint; readonly secret: string }
    | Promise<{ readonly endpoint: TenantWebhookEndpoint; readonly secret: string }>;
  remove(tenantId: string, endpointId: string): boolean | Promise<boolean>;
  listDeliveries(
    tenantId: string,
    endpointId?: string,
    limit?: number,
  ): readonly TenantWebhookDelivery[] | Promise<readonly TenantWebhookDelivery[]>;
  replayDelivery(tenantId: string, deliveryId: string): Promise<TenantWebhookDelivery>;
}

export interface TenantWebhookHandlerOptions {
  /** SQLite or PostgreSQL tenant webhook registry instance. */
  readonly registry: TenantWebhookRegistryLike;
  /** Resolve the authenticated caller for this request, or return `null` when unauthenticated. */
  readonly authenticate: (req: IncomingMessage) => TenantWebhookCaller | null | Promise<TenantWebhookCaller | null>;
  /** Optional mount prefix (for example `'/api/tenant/webhooks'`). Defaults to `''`. */
  readonly basePath?: string;
  /** Roles authorized to administer tenant webhooks (default: `['admin', 'owner', 'tenant_admin']`). */
  readonly adminRoles?: readonly string[];
  /** Allow `http://localhost` / loopback endpoints for local development/tests (default `false`). */
  readonly allowLocalhost?: boolean;
  /** Maximum JSON body bytes accepted per request (default 64 KiB). */
  readonly maxBodyBytes?: number;
}

class RequestBodyError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: 'invalid_json' | 'payload_too_large',
    message: string,
  ) {
    super(message);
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

async function readJsonBody(req: IncomingMessage, maxBytes: number, allowEmpty = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new RequestBodyError(413, 'payload_too_large', `Request body exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    if (allowEmpty) return {};
    throw new RequestBodyError(400, 'invalid_json', 'A JSON object body is required.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RequestBodyError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RequestBodyError(400, 'invalid_json', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 && decoded.length <= 128 && !decoded.includes('/') ? decoded : null;
  } catch {
    return null;
  }
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && /not found|no longer exists/i.test(error.message);
}

/**
 * Create an HTTP request handler serving authenticated tenant-admin webhook
 * administration endpoints (`/endpoints`, `/endpoints/:id`, `/endpoints/:id/rotate`,
 * `/deliveries`, `/deliveries/:id/replay`).
 *
 * Returns `true` when the request path matched `basePath` and a response was sent,
 * or `false` when the path lies outside `basePath`.
 */
export function createTenantWebhookHandler(
  options: TenantWebhookHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const adminRoles = new Set(options.adminRoles ?? DEFAULT_ADMIN_ROLES);
  const allowLocalhost = options.allowLocalhost === true;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return async function handleTenantWebhookRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    if (basePath && pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
      return false;
    }
    const subpath = (basePath ? pathname.slice(basePath.length) : pathname) || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    let caller: TenantWebhookCaller | null;
    try {
      caller = await options.authenticate(req);
    } catch {
      sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
      return true;
    }
    if (!caller || typeof caller.tenantId !== 'string' || caller.tenantId.trim().length === 0) {
      sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
      return true;
    }
    const isAdmin = Array.isArray(caller.roles) && caller.roles.some((role) => typeof role === 'string' && adminRoles.has(role));
    if (!isAdmin) {
      sendJson(res, 403, { error: 'Tenant administrator role required.', code: 'forbidden' });
      return true;
    }
    const tenantId = caller.tenantId;

    try {
      if (subpath === '/endpoints') {
        if (method === 'GET') {
          const endpoints = await options.registry.list(tenantId);
          sendJson(res, 200, { endpoints });
          return true;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, maxBodyBytes);
          if (typeof body.url !== 'string') {
            sendJson(res, 400, { error: 'Webhook endpoint "url" must be a string.', code: 'invalid_webhook_url' });
            return true;
          }
          let safeUrl: string;
          try {
            safeUrl = validateTenantWebhookUrl(body.url, allowLocalhost);
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid webhook URL.', code: 'invalid_webhook_url' });
            return true;
          }
          if (!Array.isArray(body.events) || body.events.some((e) => typeof e !== 'string')) {
            sendJson(res, 400, { error: 'Webhook endpoint "events" must be a non-empty array of strings.', code: 'invalid_events' });
            return true;
          }
          const events = [...new Set(body.events.map((e) => e.trim()).filter(Boolean))];
          if (events.length === 0) {
            sendJson(res, 400, { error: 'Webhook endpoint must subscribe to at least one event.', code: 'invalid_events' });
            return true;
          }
          if (body.description !== undefined && typeof body.description !== 'string') {
            sendJson(res, 400, { error: 'Webhook endpoint "description" must be a string.', code: 'invalid_request' });
            return true;
          }
          const created = await options.registry.register({
            tenantId,
            url: safeUrl,
            events,
            ...(body.description !== undefined ? { description: body.description } : {}),
          });
          sendJson(res, 201, { endpoint: created.endpoint, secret: created.secret });
          return true;
        }
        sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET, POST' });
        return true;
      }

      const rotateMatch = /^\/endpoints\/([^/]+)\/rotate$/.exec(subpath);
      if (rotateMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'POST' });
          return true;
        }
        const endpointId = decodeSegment(rotateMatch[1]!);
        if (!endpointId) {
          sendJson(res, 400, { error: 'Invalid endpoint identifier.', code: 'invalid_request' });
          return true;
        }
        const body = await readJsonBody(req, maxBodyBytes, true);
        let gracePeriodMs: number | undefined;
        if (body.gracePeriodMs !== undefined) {
          if (
            typeof body.gracePeriodMs !== 'number' ||
            !Number.isSafeInteger(body.gracePeriodMs) ||
            body.gracePeriodMs < 0 ||
            body.gracePeriodMs > MAX_GRACE_PERIOD_MS
          ) {
            sendJson(res, 400, {
              error: `gracePeriodMs must be a whole number between 0 and ${MAX_GRACE_PERIOD_MS}.`,
              code: 'invalid_request',
            });
            return true;
          }
          gracePeriodMs = body.gracePeriodMs;
        }
        const rotated = await options.registry.rotateSecret(
          tenantId,
          endpointId,
          gracePeriodMs !== undefined ? { gracePeriodMs } : undefined,
        );
        sendJson(res, 200, { endpoint: rotated.endpoint, secret: rotated.secret });
        return true;
      }

      const endpointMatch = /^\/endpoints\/([^/]+)$/.exec(subpath);
      if (endpointMatch) {
        const endpointId = decodeSegment(endpointMatch[1]!);
        if (!endpointId) {
          sendJson(res, 400, { error: 'Invalid endpoint identifier.', code: 'invalid_request' });
          return true;
        }
        if (method === 'DELETE') {
          const deleted = await options.registry.remove(tenantId, endpointId);
          if (!deleted) {
            sendJson(res, 404, { error: `Webhook endpoint "${endpointId}" not found.`, code: 'not_found' });
            return true;
          }
          sendJson(res, 200, { deleted: true, id: endpointId });
          return true;
        }
        if (method === 'PATCH' && options.registry.update) {
          const body = await readJsonBody(req, maxBodyBytes);
          let nextUrl: string | undefined;
          if (body.url !== undefined) {
            if (typeof body.url !== 'string') {
              sendJson(res, 400, { error: 'Webhook endpoint "url" must be a string.', code: 'invalid_webhook_url' });
              return true;
            }
            try {
              nextUrl = validateTenantWebhookUrl(body.url, allowLocalhost);
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid webhook URL.', code: 'invalid_webhook_url' });
              return true;
            }
          }
          let nextEvents: string[] | undefined;
          if (body.events !== undefined) {
            if (!Array.isArray(body.events) || body.events.some((e) => typeof e !== 'string')) {
              sendJson(res, 400, { error: 'Webhook endpoint "events" must be an array of strings.', code: 'invalid_events' });
              return true;
            }
            nextEvents = [...new Set(body.events.map((e) => e.trim()).filter(Boolean))];
            if (nextEvents.length === 0) {
              sendJson(res, 400, { error: 'Webhook endpoint must subscribe to at least one event.', code: 'invalid_events' });
              return true;
            }
          }
          if (body.active !== undefined && typeof body.active !== 'boolean') {
            sendJson(res, 400, { error: 'Webhook endpoint "active" must be a boolean.', code: 'invalid_request' });
            return true;
          }
          if (body.description !== undefined && typeof body.description !== 'string') {
            sendJson(res, 400, { error: 'Webhook endpoint "description" must be a string.', code: 'invalid_request' });
            return true;
          }
          const updated = await options.registry.update(tenantId, endpointId, {
            ...(nextUrl !== undefined ? { url: nextUrl } : {}),
            ...(nextEvents !== undefined ? { events: nextEvents } : {}),
            ...(body.active !== undefined ? { active: body.active } : {}),
            ...(body.description !== undefined ? { description: body.description } : {}),
          });
          sendJson(res, 200, { endpoint: updated });
          return true;
        }
        sendJson(
          res,
          405,
          { error: 'Method not allowed.', code: 'method_not_allowed' },
          { allow: options.registry.update ? 'PATCH, DELETE' : 'DELETE' },
        );
        return true;
      }

      if (subpath === '/deliveries') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET' });
          return true;
        }
        const endpointId = parsedUrl.searchParams.get('endpointId') || undefined;
        const statusFilter = parsedUrl.searchParams.get('status') || undefined;
        if (statusFilter !== undefined && statusFilter !== 'failed' && statusFilter !== 'delivered') {
          sendJson(res, 400, { error: 'Query parameter "status" must be "failed" or "delivered".', code: 'invalid_request' });
          return true;
        }
        const limitRaw = parsedUrl.searchParams.get('limit');
        let limit: number | undefined;
        if (limitRaw !== null && limitRaw !== '') {
          const parsedLimit = Number(limitRaw);
          if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500) {
            sendJson(res, 400, { error: 'Query parameter "limit" must be an integer between 1 and 500.', code: 'invalid_request' });
            return true;
          }
          limit = parsedLimit;
        }
        const rawDeliveries = await options.registry.listDeliveries(tenantId, endpointId, statusFilter ? 500 : limit);
        const deliveries = statusFilter ? rawDeliveries.filter((d) => d.status === statusFilter).slice(0, limit ?? 50) : rawDeliveries;
        sendJson(res, 200, { deliveries });
        return true;
      }

      if (subpath === '/deliveries/redrive') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'POST' });
          return true;
        }
        const body = await readJsonBody(req, maxBodyBytes, true);
        const endpointId =
          body.endpointId === undefined
            ? undefined
            : typeof body.endpointId === 'string' && body.endpointId.trim()
              ? body.endpointId.trim()
              : null;
        if (endpointId === null) {
          sendJson(res, 400, { error: 'Field "endpointId" must be a non-empty string.', code: 'invalid_request' });
          return true;
        }
        const rawLimit = body.limit === undefined ? 25 : body.limit;
        if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
          sendJson(res, 400, { error: 'Field "limit" must be an integer between 1 and 100.', code: 'invalid_request' });
          return true;
        }
        const failed = (await options.registry.listDeliveries(tenantId, endpointId, 500))
          .filter((d) => d.status === 'failed')
          .slice(0, rawLimit);
        const replayed: TenantWebhookDelivery[] = [];
        let succeeded = 0;
        let stillFailed = 0;
        for (const item of failed) {
          const result = await options.registry.replayDelivery(tenantId, item.id);
          replayed.push(result);
          if (result.status === 'delivered') succeeded += 1;
          else stillFailed += 1;
        }
        sendJson(res, 200, {
          attempted: replayed.length,
          succeeded,
          failed: stillFailed,
          deliveries: replayed,
        });
        return true;
      }

      const replayMatch = /^\/deliveries\/([^/]+)\/replay$/.exec(subpath);
      if (replayMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'POST' });
          return true;
        }
        const deliveryId = decodeSegment(replayMatch[1]!);
        if (!deliveryId) {
          sendJson(res, 400, { error: 'Invalid delivery identifier.', code: 'invalid_request' });
          return true;
        }
        const delivery = await options.registry.replayDelivery(tenantId, deliveryId);
        sendJson(res, 200, { delivery });
        return true;
      }

      sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
      return true;
    } catch (error) {
      if (error instanceof RequestBodyError) {
        sendJson(res, error.status, { error: error.message, code: error.code });
        return true;
      }
      if (isNotFoundError(error)) {
        sendJson(res, 404, { error: error instanceof Error ? error.message : 'Not found.', code: 'not_found' });
        return true;
      }
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid webhook request.', code: 'invalid_request' });
      return true;
    }
  };
}
