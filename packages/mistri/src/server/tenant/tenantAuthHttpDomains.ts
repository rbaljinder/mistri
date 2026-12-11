/**
 * Configures the auto-mounted, admin-gated `/api/tenant/custom-domains` HTTP
 * routes for `tenantAuthenticatedHttp.ts`, matching the exact lazy-provisioned
 * SQLite/PostgreSQL pattern of `tenantAuthHttpWebhooks.ts`:
 *
 * - `GET    /api/tenant/custom-domains`                 — list the active tenant's custom domains + TXT instructions
 * - `POST   /api/tenant/custom-domains`                 — register a custom domain (201, 400 invalid, 409 conflict without owner leakage)
 * - `POST   /api/tenant/custom-domains/:domain/verify`  — run DNS TXT verification for a domain owned by the active tenant (404 otherwise)
 * - `DELETE /api/tenant/custom-domains/:domain`         — remove a domain owned by the active tenant (404 otherwise)
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import { tenantHttpHeader } from './tenantHttp.js';
import {
  createTenantCustomDomainStore,
  normalizeCustomDomain,
  tenantCustomDomainStorePath,
  verificationHostOf,
  verificationValueOf,
  type TenantCustomDomainRecord,
  type TenantCustomDomainStoreLike,
} from './tenantCustomDomains.js';
import { createPostgresTenantCustomDomainStore, provisionPostgresTenantCustomDomains } from './tenantCustomDomainsPostgres.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import type { TenantCustomDomainMountOptions } from './tenantAuthHttpHelpers.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

class RequestBodyError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: 'invalid_json' | 'payload_too_large',
    message: string,
  ) {
    super(message);
  }
}

/** True when a `customDomains` option is a pre-built store rather than a mount config object. */
export function isCustomDomainStore(
  value: TenantCustomDomainStoreLike | TenantCustomDomainMountOptions | undefined,
): value is TenantCustomDomainStoreLike {
  return Boolean(value && typeof value === 'object' && typeof (value as TenantCustomDomainStoreLike).add === 'function');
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
      throw new RequestBodyError(413, 'payload_too_large', `Request body exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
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

function decodeDomainSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 && decoded.length <= 253 && !decoded.includes('/') ? decoded : null;
  } catch {
    return null;
  }
}

function toPublicRecord(record: TenantCustomDomainRecord) {
  return Object.freeze({
    domain: record.domain,
    tenantId: record.tenantId,
    status: record.status,
    expectedHost: verificationHostOf(record.domain),
    expectedValue: verificationValueOf(record.verificationToken),
    createdAt: record.createdAt,
    verifiedAt: record.verifiedAt,
  });
}

function isAlreadyRegisteredError(error: unknown): boolean {
  return error instanceof Error && /already registered/i.test(error.message);
}

export function createTenantAuthCustomDomains(deps: {
  readonly domainConfig: TenantCustomDomainMountOptions | undefined;
  readonly source: { readonly path: string } | { readonly url: string };
  readonly brandingEditors: readonly string[] | undefined;
  readonly domainEditors: readonly string[] | undefined;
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
  readonly onStoreReady?: (store: TenantCustomDomainStoreLike) => Promise<void> | void;
}) {
  const { source, enrollment, verify, active, now, mappedHost, memberOf, onStoreReady } = deps;
  const domainConfig = deps.domainConfig ?? {};
  const enabled = domainConfig.enabled !== false;
  const basePath = (domainConfig.basePath ?? '/api/tenant/custom-domains').replace(/\/+$/, '') || '/api/tenant/custom-domains';
  const maxBodyBytes = domainConfig.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const adminRoles = new Set(
    domainConfig.adminRoles ?? [
      ...new Set(['admin', 'owner', 'tenant_admin', ...(deps.brandingEditors ?? []), ...(deps.domainEditors ?? [])]),
    ],
  );
  const resolveTxt = domainConfig.resolveTxt;

  let closeAutoStore: (() => Promise<void> | void) | undefined;
  let lazyStorePromise: Promise<TenantCustomDomainStoreLike> | undefined;

  const resolveStore = (): Promise<TenantCustomDomainStoreLike> => {
    if (domainConfig.store) return Promise.resolve(domainConfig.store);
    if (lazyStorePromise) return lazyStorePromise;
    lazyStorePromise = (async (): Promise<TenantCustomDomainStoreLike> => {
      let store: TenantCustomDomainStoreLike;
      if ('path' in source) {
        const sqliteStore = createTenantCustomDomainStore({
          path: tenantCustomDomainStorePath(source.path),
          ...(resolveTxt ? { resolveTxt } : {}),
        });
        closeAutoStore = () => sqliteStore.close();
        store = sqliteStore;
      } else {
        await provisionPostgresTenantCustomDomains(source.url);
        const pgManager = sharedPgConnections(source.url);
        const pgQuery: PgQuery = {
          query: ((sqlOrConfig: unknown, params?: unknown[]) =>
            pgManager.withWriteClient((client) =>
              typeof sqlOrConfig === 'string' ? client.query(sqlOrConfig, params) : client.query(sqlOrConfig as never),
            )) as unknown as PgQuery['query'],
        };
        const pgStore = createPostgresTenantCustomDomainStore(pgQuery, {
          ...(resolveTxt ? { resolveTxt } : {}),
        });
        await pgStore.sync();
        closeAutoStore = async () => {
          await pgStore.close();
          await pgManager.close();
        };
        store = pgStore;
      }
      await onStoreReady?.(store);
      return store;
    })().catch((err) => {
      lazyStorePromise = undefined;
      throw err;
    });
    return lazyStorePromise;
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
    let tenantId = tenantHttpHeader(req, headers.tenant) ?? reqUrl.searchParams.get('tenantId') ?? mappedHost(req)?.tenant ?? undefined;
    if (tenantId === undefined) {
      const found = await enrollment.discover(req);
      active();
      if (found.status !== 'ready' || found.memberships.length !== 1) return null;
      tenantId = found.memberships[0]!.tenantId;
    }
    const member = await memberOf(proof.identity.id, tenantId, 'custom-domains').catch(() => null);
    active();
    return member
      ? { tenantId: member.tenantId, actorId: proof.identity.id, roles: member.roles }
      : { tenantId, actorId: proof.identity.id, roles: [] };
  };

  const handler = enabled
    ? async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname;
        if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
          return false;
        }
        const subpath = pathname.slice(basePath.length) || '/';
        const method = (req.method ?? 'GET').toUpperCase();

        let caller: Readonly<{ tenantId: string; actorId: string; roles: readonly string[] }> | null;
        try {
          caller = await authenticate(req);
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
          if (subpath === '/') {
            if (method === 'GET') {
              const store = await resolveStore();
              const records = await store.list(tenantId);
              sendJson(res, 200, { domains: records.map(toPublicRecord) });
              return true;
            }
            if (method === 'POST') {
              const body = await readJsonBody(req, maxBodyBytes);
              if (typeof body.domain !== 'string') {
                sendJson(res, 400, { error: 'Custom domain "domain" must be a hostname string.', code: 'invalid_domain' });
                return true;
              }
              let normalized: string;
              try {
                normalized = normalizeCustomDomain(body.domain);
              } catch (err) {
                sendJson(res, 400, {
                  error: err instanceof Error ? err.message : 'Invalid custom domain.',
                  code: 'invalid_domain',
                });
                return true;
              }
              const store = await resolveStore();
              try {
                const created = await store.add(tenantId, normalized);
                const record = toPublicRecord(created);
                sendJson(res, 201, {
                  record,
                  expectedHost: record.expectedHost,
                  expectedValue: record.expectedValue,
                });
                return true;
              } catch (err) {
                if (isAlreadyRegisteredError(err)) {
                  sendJson(res, 409, {
                    error: 'Custom domain is already registered.',
                    code: 'domain_conflict',
                  });
                  return true;
                }
                throw err;
              }
            }
            sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET, POST' });
            return true;
          }

          const verifyMatch = /^\/([^/]+)\/verify$/.exec(subpath);
          if (verifyMatch) {
            if (method !== 'POST') {
              sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'POST' });
              return true;
            }
            const rawDomain = decodeDomainSegment(verifyMatch[1]!);
            if (!rawDomain) {
              sendJson(res, 404, { error: 'Custom domain not found.', code: 'not_found' });
              return true;
            }
            const store = await resolveStore();
            const existing = await store.get(rawDomain);
            if (!existing || existing.tenantId !== tenantId) {
              sendJson(res, 404, { error: 'Custom domain not found.', code: 'not_found' });
              return true;
            }
            const result = await store.verify(existing.domain, resolveTxt ? { resolveTxt } : undefined);
            sendJson(res, 200, {
              verified: result.verified,
              record: toPublicRecord(result.record),
              expectedHost: result.expectedHost,
              expectedValue: result.expectedValue,
              ...(result.reason ? { reason: result.reason } : {}),
            });
            return true;
          }

          const domainMatch = /^\/([^/]+)$/.exec(subpath);
          if (domainMatch) {
            if (method !== 'DELETE') {
              sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'DELETE' });
              return true;
            }
            const rawDomain = decodeDomainSegment(domainMatch[1]!);
            if (!rawDomain) {
              sendJson(res, 404, { error: 'Custom domain not found.', code: 'not_found' });
              return true;
            }
            const store = await resolveStore();
            const existing = await store.get(rawDomain);
            if (!existing || existing.tenantId !== tenantId) {
              sendJson(res, 404, { error: 'Custom domain not found.', code: 'not_found' });
              return true;
            }
            const removed = await store.remove(existing.domain);
            if (!removed) {
              sendJson(res, 404, { error: 'Custom domain not found.', code: 'not_found' });
              return true;
            }
            sendJson(res, 200, { removed: true, domain: existing.domain });
            return true;
          }

          sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
          return true;
        } catch (error) {
          if (error instanceof RequestBodyError) {
            sendJson(res, error.status, { error: error.message, code: error.code });
            return true;
          }
          sendJson(res, 400, {
            error: error instanceof Error ? error.message : 'Invalid custom domain request.',
            code: 'invalid_request',
          });
          return true;
        }
      }
    : undefined;

  return {
    customDomainsBasePath: basePath,
    customDomainsHandler: handler,
    close: async () => {
      await closeAutoStore?.();
    },
  };
}
