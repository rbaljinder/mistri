/**
 * Configures the signed billing webhook route and the lazy-provisioned
 * self-serve tenant webhooks handler for `tenantAuthenticatedHttp.ts`.
 */
import type { IncomingMessage } from 'node:http';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import type { TenantHostIntent } from '../http/tenantHosts.js';
import { tenantHttpHeader } from './tenantHttp.js';
import { createBillingWebhookHandler } from './tenantQuotaEnforcement.js';
import type { TenantQuotaPolicy } from './tenantQuotas.js';
import { createTenantWebhookRegistry } from './tenantWebhookRegistry.js';
import { createPostgresTenantWebhookRegistry, provisionPostgresTenantWebhooks } from './tenantWebhookRegistryPostgres.js';
import { createTenantWebhookHandler, type TenantWebhookCaller, type TenantWebhookRegistryLike } from './tenantWebhookRoutes.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import type { TenantBillingWebhookConfig, TenantWebhookMountOptions } from './tenantAuthHttpHelpers.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

export function createTenantAuthWebhooksAndBilling(deps: {
  readonly billingConfig: TenantBillingWebhookConfig | undefined;
  readonly effectiveQuotaPolicy: TenantQuotaPolicy | undefined;
  readonly webhookConfig: TenantWebhookMountOptions | undefined;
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
}) {
  const { billingConfig, effectiveQuotaPolicy, source, enrollment, verify, active, now, mappedHost, memberOf } = deps;
  const billingPath = billingConfig
    ? (billingConfig.path ?? '/api/billing/webhook').replace(/\/+$/, '') || '/api/billing/webhook'
    : undefined;
  const billingHandler = billingConfig
    ? createBillingWebhookHandler({
        ...billingConfig,
        policy: billingConfig.policy ?? effectiveQuotaPolicy,
      })
    : undefined;

  const webhookConfig = deps.webhookConfig ?? {};
  const webhooksEnabled = webhookConfig.enabled !== false;
  const webhooksBasePath = (webhookConfig.basePath ?? '/api/tenant/webhooks').replace(/\/+$/, '') || '/api/tenant/webhooks';
  let closeAutoWebhooks: (() => Promise<void> | void) | undefined;
  let lazyWebhookRegistryPromise: Promise<TenantWebhookRegistryLike> | undefined;
  const resolveWebhookRegistry = (): Promise<TenantWebhookRegistryLike> => {
    if (webhookConfig.registry) return Promise.resolve(webhookConfig.registry);
    if (lazyWebhookRegistryPromise) return lazyWebhookRegistryPromise;
    lazyWebhookRegistryPromise = (async () => {
      const allowLocalhost = webhookConfig.allowLocalhost === true;
      const customFetch = webhookConfig.fetch;
      if ('path' in source) {
        // Keep the auto-provisioned SQLite webhook tables in a sibling store beside the business DB
        // so creating them lazily never mutates the business store's schema fingerprint.
        const sqliteRegistry = createTenantWebhookRegistry({
          path: `${source.path}.webhooks.db`,
          allowLocalhost,
          ...(customFetch ? { fetch: customFetch } : {}),
        });
        closeAutoWebhooks = () => sqliteRegistry.close();
        return sqliteRegistry;
      }
      await provisionPostgresTenantWebhooks(source.url);
      const pgManager = sharedPgConnections(source.url);
      const pgQuery: PgQuery = {
        query: ((sqlOrConfig: unknown, params?: unknown[]) =>
          pgManager.withWriteClient((client) =>
            typeof sqlOrConfig === 'string' ? client.query(sqlOrConfig, params) : client.query(sqlOrConfig as never),
          )) as unknown as PgQuery['query'],
      };
      closeAutoWebhooks = () => pgManager.close();
      return createPostgresTenantWebhookRegistry(pgQuery, {
        allowLocalhost,
        ...(customFetch ? { fetch: customFetch } : {}),
      });
    })().catch((err) => {
      lazyWebhookRegistryPromise = undefined;
      throw err;
    });
    return lazyWebhookRegistryPromise;
  };
  const lazyWebhookRegistryImpl: TenantWebhookRegistryLike = {
    register: async (regInput) => (await resolveWebhookRegistry()).register(regInput),
    list: async (tenantId) => (await resolveWebhookRegistry()).list(tenantId),
    update: async (tenantId, endpointId, patch) => {
      const reg = await resolveWebhookRegistry();
      if (!reg.update) throw new Error('Webhook endpoint updates are not supported by this registry.');
      return reg.update(tenantId, endpointId, patch);
    },
    rotateSecret: async (tenantId, endpointId, opts) => (await resolveWebhookRegistry()).rotateSecret(tenantId, endpointId, opts),
    remove: async (tenantId, endpointId) => (await resolveWebhookRegistry()).remove(tenantId, endpointId),
    listDeliveries: async (tenantId, endpointId, limit) => (await resolveWebhookRegistry()).listDeliveries(tenantId, endpointId, limit),
    replayDelivery: async (tenantId, deliveryId) => (await resolveWebhookRegistry()).replayDelivery(tenantId, deliveryId),
  };
  const lazyWebhookRegistry: TenantWebhookRegistryLike = Object.freeze(lazyWebhookRegistryImpl);
  const webhookAdminRoles = webhookConfig.adminRoles ?? [
    ...new Set(['admin', 'owner', 'tenant_admin', ...(deps.brandingEditors ?? []), ...(deps.domainEditors ?? [])]),
  ];

  const webhooksHandler = webhooksEnabled
    ? createTenantWebhookHandler({
        registry: lazyWebhookRegistry,
        basePath: webhooksBasePath,
        adminRoles: webhookAdminRoles,
        allowLocalhost: webhookConfig.allowLocalhost === true,
        ...(webhookConfig.maxBodyBytes !== undefined ? { maxBodyBytes: webhookConfig.maxBodyBytes } : {}),
        authenticate: async (req: IncomingMessage): Promise<TenantWebhookCaller | null> => {
          const proof = await verify(req);
          active();
          if (!proof || proof.expiresAt <= now()) return null;
          const expectedAccount = tenantHttpHeader(req, headers.account);
          if (expectedAccount !== undefined && expectedAccount !== proof.identity.id) return null;
          const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
          let tenantId =
            tenantHttpHeader(req, headers.tenant) ?? reqUrl.searchParams.get('tenantId') ?? mappedHost(req)?.tenant ?? undefined;
          if (tenantId === undefined) {
            const found = await enrollment.discover(req);
            active();
            if (found.status !== 'ready' || found.memberships.length !== 1) return null;
            tenantId = found.memberships[0]!.tenantId;
          }
          const member = await memberOf(proof.identity.id, tenantId, 'webhooks').catch(() => null);
          active();
          return member
            ? { tenantId: member.tenantId, actorId: proof.identity.id, roles: member.roles }
            : { tenantId, actorId: proof.identity.id, roles: [] };
        },
      })
    : undefined;

  return {
    billingPath,
    billingHandler,
    webhooksBasePath,
    webhooksHandler,
    close: async () => {
      await closeAutoWebhooks?.();
    },
  };
}
