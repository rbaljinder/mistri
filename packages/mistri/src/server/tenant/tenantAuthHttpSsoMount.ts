/**
 * Auto-mounted `/api/tenant/sso` and `/api/tenant/scim` factory for
 * `tenantAuthenticatedHttp.ts`, lazily provisioning a SQLite or PostgreSQL
 * `TenantSsoStore` and wiring session authentication cleanly.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import type { Bound } from '@mistriwork/engine/server/http/trust.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import { tenantHttpHeader } from './tenantHttp.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import type { TenantSsoMountOptions } from './tenantAuthHttpHelpers.js';
import {
  TENANT_SCIM_BASE_PATH,
  TENANT_SSO_BASE_PATH,
  createPostgresTenantSsoStore,
  createSqliteTenantSsoStore,
  handleTenantSsoRequest,
  provisionPostgresTenantSsoStore,
  type TenantSsoStore,
} from './tenantAuthHttpSso.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

interface CreateTenantAuthSsoInput {
  readonly ssoConfig: TenantSsoMountOptions | undefined;
  readonly source: { readonly path: string } | { readonly url: string };
  readonly publicUrl?: string;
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

/** Build the lazy-provisioned `/api/tenant/sso` + `/api/tenant/scim` mount for `tenantAuthenticatedHttp.ts`. */
export function createTenantAuthSso(input: CreateTenantAuthSsoInput): {
  readonly ssoBasePath: string;
  readonly scimBasePath: string;
  readonly ssoHandler: ((req: IncomingMessage, res: ServerResponse, bound: Bound) => Promise<boolean>) | undefined;
  readonly close: () => Promise<void>;
} {
  const {
    ssoConfig = {},
    source,
    publicUrl,
    brandingEditors,
    domainEditors,
    enrollment,
    verify,
    active,
    now,
    mappedHost,
    memberOf,
  } = input;
  const enabled = ssoConfig.enabled !== false;
  const ssoBasePath = (ssoConfig.ssoBasePath ?? TENANT_SSO_BASE_PATH).replace(/\/+$/, '') || TENANT_SSO_BASE_PATH;
  const scimBasePath = (ssoConfig.scimBasePath ?? TENANT_SCIM_BASE_PATH).replace(/\/+$/, '') || TENANT_SCIM_BASE_PATH;
  const adminRoles = ssoConfig.adminRoles ?? [...new Set(['admin', 'owner', ...(brandingEditors ?? []), ...(domainEditors ?? [])])];

  let closeAutoStore: (() => Promise<void> | void) | undefined;
  let lazyStorePromise: Promise<TenantSsoStore> | undefined;

  const resolveStore = (): Promise<TenantSsoStore> => {
    if (ssoConfig.store) return Promise.resolve(ssoConfig.store);
    if (lazyStorePromise) return lazyStorePromise;
    lazyStorePromise = (async (): Promise<TenantSsoStore> => {
      if ('path' in source) {
        const sqliteStore = createSqliteTenantSsoStore({ path: `${source.path}.sso.db`, now });
        closeAutoStore = () => sqliteStore.close?.();
        return sqliteStore;
      }
      await provisionPostgresTenantSsoStore(source.url);
      const pgManager = sharedPgConnections(source.url);
      const pgQuery: PgQuery = {
        query: ((sqlOrConfig: unknown, params?: unknown[]) =>
          pgManager.withWriteClient((client) =>
            typeof sqlOrConfig === 'string' ? client.query(sqlOrConfig, params) : client.query(sqlOrConfig as never),
          )) as unknown as PgQuery['query'],
      };
      const pgStore = createPostgresTenantSsoStore(pgQuery, { now });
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
    const member = await memberOf(proof.identity.id, tenantId, 'sso').catch(() => null);
    active();
    return member
      ? { tenantId: member.tenantId, actorId: proof.identity.id, roles: member.roles }
      : { tenantId, actorId: proof.identity.id, roles: [] };
  };

  const ssoHandler = enabled
    ? async (req: IncomingMessage, res: ServerResponse, bound: Bound): Promise<boolean> => {
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
        const matches =
          pathname === ssoBasePath ||
          pathname.startsWith(`${ssoBasePath}/`) ||
          pathname === scimBasePath ||
          pathname.startsWith(`${scimBasePath}/`);
        if (!matches) return false;
        const store = await resolveStore();
        return handleTenantSsoRequest({
          req,
          res,
          bound,
          store,
          ssoBasePath,
          scimBasePath,
          ...(publicUrl ? { baseUrl: publicUrl } : {}),
          adminRoles,
          ...(ssoConfig.allowPrivateUrls ? { allowPrivateUrls: true } : {}),
          ...(ssoConfig.fetch ? { fetch: ssoConfig.fetch } : {}),
          now,
          authenticate,
        });
      }
    : undefined;

  return {
    ssoBasePath,
    scimBasePath,
    ssoHandler,
    close: async () => {
      if (closeAutoStore) {
        const closer = closeAutoStore;
        closeAutoStore = undefined;
        await closer();
      }
    },
  };
}
