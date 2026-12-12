/**
 * Admin-gated HTTP routes and mount helpers for the self-serve Assistant
 * Knowledge Base (`/api/tenant/knowledge` on tenant Apps and
 * `/api/assistant/knowledge` on plain Apps):
 *
 * - `GET    <basePath>`     — list documents for active `(appId, tenantId)` scope with previews and quota
 * - `POST   <basePath>`     — upload or update a markdown, plain-text, or base64 PDF knowledge document
 * - `DELETE <basePath>/:id` — remove a knowledge document strictly scoped to `(appId, tenantId)`
 *
 * Security invariants:
 * - Enforces the HTTP door fence (`writing: method !== 'GET'`) on every matching request.
 * - Requires an authenticated session (`401`) and administrator authorization (`403`).
 * - Rejects cross-tenant `x-mistri-tenant` header or `tenantId` query mismatches (`403`).
 * - Strictly partitions storage and deletion by `(appId, tenantId)`.
 * - Always emits `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import type { Bound } from '@mistriwork/engine/server/http/trust.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import {
  createPostgresKnowledgeStore,
  createSqliteKnowledgeStore,
  provisionPostgresKnowledgeStore,
  type KnowledgeDocStore,
  type KnowledgeStoreLimits,
} from '../assistant/knowledgeStore.js';
import {
  ASSISTANT_KNOWLEDGE_BASE_PATH,
  TENANT_KNOWLEDGE_BASE_PATH,
  createKnowledgeRouteHandler,
  handleKnowledgeRequest,
  isKnowledgeAdmin,
  normalizeKnowledgeBasePath,
  type KnowledgeCaller,
} from '../assistant/knowledgeHttp.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import { tenantHttpHeader } from './tenantHttp.js';

export {
  ASSISTANT_KNOWLEDGE_BASE_PATH,
  TENANT_KNOWLEDGE_BASE_PATH,
  createKnowledgeRouteHandler,
  handleKnowledgeRequest,
  isKnowledgeAdmin,
  type KnowledgeCaller,
};

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

/** Mount options exposed on `TenantAuthenticatedHttpOptions` for `/api/tenant/knowledge`. */
export interface TenantKnowledgeMountOptions extends KnowledgeStoreLimits {
  /** Mount the self-serve tenant knowledge base HTTP API (default `true`). */
  readonly enabled?: boolean;
  /** Route prefix (default `'/api/tenant/knowledge'`). */
  readonly basePath?: string;
  /** Optional explicit knowledge store (otherwise lazily provisioned on SQLite or PostgreSQL). */
  readonly store?: KnowledgeDocStore;
  /** Roles authorized to administer uploaded knowledge documents. */
  readonly adminRoles?: readonly string[];
  /** Maximum JSON body bytes accepted per upload request (default 2 MiB). */
  readonly maxBodyBytes?: number;
}

interface CreateTenantAuthKnowledgeInput {
  readonly appId: string;
  readonly knowledgeConfig: TenantKnowledgeMountOptions | undefined;
  readonly source: { readonly path: string } | { readonly url: string };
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
    surface: string,
  ) => Promise<{ readonly tenantId: string; readonly roles: readonly string[] } | null>;
}

/**
 * Build the lazy-provisioned `/api/tenant/knowledge` mount for `tenantAuthenticatedHttp.ts`.
 * Exposes `resolveStore()` so `tenantAssistant.ts` can attach the same store to `ToolSession.knowledgeStore`.
 */
export function createTenantAuthKnowledge(input: CreateTenantAuthKnowledgeInput): {
  readonly basePath: string;
  readonly knowledgeHandler: ((req: IncomingMessage, res: ServerResponse, bound: Bound) => Promise<boolean>) | undefined;
  readonly resolveStore: () => Promise<KnowledgeDocStore>;
  readonly close: () => Promise<void>;
} {
  const {
    appId,
    knowledgeConfig = {},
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
  const enabled = knowledgeConfig.enabled !== false;
  const basePath = normalizeKnowledgeBasePath(knowledgeConfig.basePath ?? TENANT_KNOWLEDGE_BASE_PATH);
  const adminRoles = knowledgeConfig.adminRoles ?? [
    ...new Set(['admin', 'owner', 'tenant_admin', ...(brandingEditors ?? []), ...(domainEditors ?? [])]),
  ];

  let closeAutoStore: (() => Promise<void> | void) | undefined;
  let lazyStorePromise: Promise<KnowledgeDocStore> | undefined;

  const resolveStore = (): Promise<KnowledgeDocStore> => {
    if (knowledgeConfig.store) return Promise.resolve(knowledgeConfig.store);
    if (lazyStorePromise) return lazyStorePromise;
    lazyStorePromise = (async (): Promise<KnowledgeDocStore> => {
      const limits: KnowledgeStoreLimits = {
        ...(knowledgeConfig.maxTextBytes !== undefined ? { maxTextBytes: knowledgeConfig.maxTextBytes } : {}),
        ...(knowledgeConfig.maxUploadBytes !== undefined ? { maxUploadBytes: knowledgeConfig.maxUploadBytes } : {}),
        ...(knowledgeConfig.maxDocsPerScope !== undefined ? { maxDocsPerScope: knowledgeConfig.maxDocsPerScope } : {}),
        ...(knowledgeConfig.maxScopeBytes !== undefined ? { maxScopeBytes: knowledgeConfig.maxScopeBytes } : {}),
      };
      if ('path' in source) {
        const sqliteStore = createSqliteKnowledgeStore({ path: `${source.path}.knowledge.db`, now, ...limits });
        closeAutoStore = () => sqliteStore.close?.();
        return sqliteStore;
      }
      await provisionPostgresKnowledgeStore(source.url);
      const pgManager = sharedPgConnections(source.url);
      const pgQuery: PgQuery = {
        query: ((sqlOrConfig: unknown, params?: unknown[]) =>
          pgManager.withWriteClient((client) =>
            typeof sqlOrConfig === 'string' ? client.query(sqlOrConfig, params) : client.query(sqlOrConfig as never),
          )) as unknown as PgQuery['query'],
      };
      const pgStore = createPostgresKnowledgeStore(pgQuery, { now, autoProvision: false, ...limits });
      closeAutoStore = async () => {
        await pgStore.close?.();
        await pgManager.close();
      };
      return pgStore;
    })().catch((err) => {
      lazyStorePromise = undefined;
      throw err;
    });
    return lazyStorePromise;
  };

  const authenticate = async (req: IncomingMessage): Promise<KnowledgeCaller | null> => {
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
    const member = await memberOf(proof.identity.id, tenantId, 'knowledge').catch(() => null);
    active();
    return member
      ? { appId, tenantId: member.tenantId, actorId: proof.identity.id, roles: member.roles }
      : { appId, tenantId, actorId: proof.identity.id, roles: [] };
  };

  const knowledgeHandler = enabled
    ? createKnowledgeRouteHandler({
        store: resolveStore,
        basePath,
        requireTenant: true,
        adminRoles,
        ...(knowledgeConfig.maxBodyBytes !== undefined ? { maxBodyBytes: knowledgeConfig.maxBodyBytes } : {}),
        authenticate,
      })
    : undefined;

  return {
    basePath,
    knowledgeHandler,
    resolveStore,
    close: async () => {
      if (closeAutoStore) {
        const closer = closeAutoStore;
        closeAutoStore = undefined;
        await closer();
      }
    },
  };
}
