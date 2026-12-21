/**
 * Public intake, public read, and public-form flag/experiment dispatch wiring
 * extracted from `tenantAuthenticatedHttp.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { Bound } from '@mistriwork/engine/server/http/trust.js';
import type { AddressMount } from '@mistriwork/engine/shared/mount.js';
import { isPublicForm } from '../../shared/app.js';
import { PLATFORM_TENANT_ID, TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import { isPublicReadRequest } from '../../shared/tenantPublicReads.js';
import type { LoadedApp } from '../app/apps.js';
import type { LoadedAppRoute } from '../app/appRoutes.js';
import type { AppAuthRuntime, VerifiedSessionInstance } from '../auth/auth.js';
import { nativeMailAccount } from '../auth/authAccounts.js';
import type { namedChallenge } from '../commands/challenges.js';
import { publicPageCommands } from '../commands/commandContracts.js';
import type { PageLoader } from '../commands/pageLoaders.js';
import { experimentPublicSelection } from '../experiments/publicSelection.js';
import { flagHttpRequest } from '../flags/httpRuntime.js';
import { PublicPageCache, publicPageCacheFor } from '../http/publicPageCache.js';
import { getTenantHostIntent, type TenantHostIntent } from '../http/tenantHosts.js';
import { sayPublicLinks, type tenantPublicLinks } from '../links/publicLink.js';
import { emailOf } from '../serviceConnections.js';
import type { createTenantBrandingService } from './tenantBranding.js';
import type { captureTenantEnrollment, createTenantEnrollment, TenantEnrollmentOptions } from './tenantEnrollment.js';
import { tenantHttpHeader } from './tenantHttp.js';
import type { TenantAddresses } from './tenantIntakeModel.js';
import type { TenantLook } from './tenantLook.js';
import type { createTenantPlatformEmailFallback } from './tenantPlatformEmail.js';
import { tenantPublicAsked } from './tenantPublicAsked.js';
import { tenantPublicChoices } from './tenantPublicChoices.js';
import { createTenantPublicHttp } from './tenantPublicHttp.js';
import { tenantPublicPlacement } from './tenantPublicPlacement.js';
import { publicAddress } from './tenantPublicRead.js';
import { createTenantPublicReadHttp, resolvePublicPathPlacement } from './tenantPublicReadHttp.js';
import { TenantPublicNotFound } from './tenantPublicReadRuntime.js';
import { createTenantPublicRouteDispatch } from './tenantPublicRouteDispatch.js';
import type { TenantSearch } from './tenantSearch.js';
import { observeTenantCommits } from './tenantWriteSource.js';
import { createSavedFormLinkAccountResolver, refuse } from './tenantAuthHttpHelpers.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;
type CapturedEnrollment = ReturnType<typeof captureTenantEnrollment<IncomingMessage>>;

export function createTenantAuthPublicHandlers(deps: {
  readonly loaded: LoadedApp;
  readonly policy: TenantEnrollmentOptions<IncomingMessage>['policy'];
  readonly enrollment: TenantEnrollmentRuntime;
  readonly captured: CapturedEnrollment;
  readonly auth: AppAuthRuntime;
  readonly registry: Registry | undefined;
  readonly mount: AddressMount;
  readonly publicBound: Bound;
  readonly branding: ReturnType<typeof createTenantBrandingService> | undefined;
  readonly challenge: ReturnType<typeof namedChallenge>;
  readonly search: TenantSearch | undefined;
  readonly pageLoaders: unknown;
  readonly publicRoutes?: readonly LoadedAppRoute[];
  readonly visitorHrefs: Readonly<Record<string, { kind: string; href: string; css?: string; sharedCss?: readonly string[] }>> | undefined;
  readonly publicUrl: ReturnType<typeof tenantPublicLinks>;
  readonly platformEmailFallback: ReturnType<typeof createTenantPlatformEmailFallback> | undefined;
  readonly getLook: () => TenantLook | undefined;
  readonly verify: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  readonly active: () => void;
  readonly now: () => number;
  readonly memberOf: (
    accountId: string,
    tenantId: string,
    environment: string,
  ) => Promise<Readonly<{ tenantId: string; membershipId: string; membershipVersion: string; roles: readonly string[] }> | null>;
  readonly readerName: (req: IncomingMessage) => string | undefined;
  readonly mappedHost: (req: IncomingMessage) => TenantHostIntent | undefined;
}) {
  const {
    loaded,
    policy,
    enrollment,
    captured,
    auth,
    registry,
    mount,
    publicBound,
    branding,
    challenge,
    search,
    pageLoaders,
    publicRoutes,
    visitorHrefs,
    publicUrl,
    platformEmailFallback,
    getLook,
    verify,
    active,
    now,
    memberOf,
    readerName,
    mappedHost,
  } = deps;
  const deployment = enrollment.deployment;
  const addressesOf = enrollment.addresses;

  /* A mapped host's public pages wear its tenant's branding: the host names the tenant there, and these pages
     show only what that tenant chose to publish about its look — never a member's private presentation. */
  const hostBranding = async (req: IncomingMessage) => {
    const host = getTenantHostIntent(req);
    return branding && host && host.app === loaded.app.id
      ? branding.presentation(host.tenant, { private: false, public: true })
      : undefined;
  };
  /* A public form reached through a tenant's own intake address wears that tenant's published look: the address
     places the tenant by the intake's one resolution and fence, and the platform's triage places none. An address
     that places nobody reads a look too, the platform's, and drops it: otherwise skipping that read answered
     an unknown address sooner than a real tenant's that published nothing, and the time told which was real. */
  const placedBranding =
    branding && deployment.intake && deployment.withPublicFlagIntake
      ? async (address: string, form: string) => {
          const tenant = await deployment.withPublicFlagIntake!(form, address, async (owner) => owner.tenantId);
          const worn = await branding.presentation(tenant ?? PLATFORM_TENANT_ID, { private: false, public: true });
          return tenant ? worn : undefined;
        }
      : undefined;
  /* A tenant's own intake address, by which this App's mapped host places a public form and a page's flags. */
  const hostAddress = deployment.intake ? async (tenant: string) => ((await addressesOf(tenant)) as TenantAddresses).intake : undefined;
  /* A public page's visitor carries the public address its reads were placed by; its run goes to that tenant's
     intake address, through the intake's own resolution and fence. An address that places nobody is no address,
     and the run lands in triage; any other failure is the store's and is not turned into a placement. */
  const pageAddress =
    hostAddress && deployment.publicReads
      ? async (carried: string) => {
          const address = publicAddress(carried);
          if (address === undefined) return undefined;
          let tenant: string;
          try {
            tenant = await deployment.withPublicContext({ address }, (context) => context.principal.tenantId);
          } catch (error) {
            if (error instanceof TenantPublicNotFound) return undefined;
            throw error;
          }
          return hostAddress(tenant);
        }
      : undefined;

  const dispatchPublic = createTenantPublicHttp({
    app: loaded.app,
    pages: loaded.pages,
    ...(loaded.components ? { components: loaded.components } : {}),
    ...(challenge ? { challenge } : {}),
    /* A form's choices from a table, read for the tenant its address or mapped host places it with, as that tenant's
       visitor reads them (`auth.public`), and kept per tenant. */
    ...(deployment.intake && deployment.publicReads && deployment.withPublicFlagIntake
      ? {
          choices: tenantPublicChoices({
            app: loaded.app,
            ownership: captured.ownership,
            ...(captured.registry ? { commands: captured.registry } : {}),
            withPublicContext: deployment.withPublicContext,
            intakeTenant: (form, address) => deployment.withPublicFlagIntake!(form, address, async (owner) => owner.tenantId),
          }),
        }
      : {}),
    /* A form's inputs asked by its tenant's shared profile, judged for the tenant its address or mapped host places it
       with, as its submission is; an address that places nobody places no profile, and those inputs are not asked. */
    ...(deployment.intake && deployment.withPublicFlagIntake
      ? {
          asked: (address, form, input) =>
            tenantPublicAsked(input, async () => {
              if (!address) return undefined;
              try {
                return await deployment.withPublicFlagIntake!(form, address, (owner) => owner.profile());
              } catch {
                return undefined;
              }
            }),
        }
      : {}),
    /* A mapped host places a form by its tenant's own intake address, so the read, the submission and every step
       land where the host says, through the intake's one resolution and fence. */
    ...(hostAddress ? { hostAddress } : {}),
    ...(pageAddress ? { pageAddress } : {}),
    /* A handler's public link said to its visitor as the URL of the tenant the submission was placed with, read by the
       intake's own resolution; triage places no tenant, and the message is kept with its references said as nothing. */
    ...(deployment.intake && deployment.withPublicFlagIntake
      ? {
          publicLinks: async (text: string, address: string | undefined, form: string) => {
            if (!address) return undefined;
            try {
              const tenant = await deployment.withPublicFlagIntake!(form, address, async (owner) => owner.tenantId);
              return tenant ? await sayPublicLinks(text, loaded.app.id, publicUrl, tenant) : undefined;
            } catch {
              return undefined;
            }
          },
        }
      : {}),
    look: getLook,
    ...(branding ? { branding: (req: IncomingMessage) => hostBranding(req) } : {}),
    /* A form reached through a tenant's own intake address wears that tenant's published look. */
    ...(placedBranding ? { placedBranding } : {}),
    bound: publicBound,
    assertActive: active,
    basePath: mount.base,
    ...(deployment.intake
      ? { submit: deployment.submitIntake, resume: deployment.resumeIntake, hold: deployment.holdIntake, status: deployment.statusIntake }
      : {}),
    /* A status check's step-up code and email verification go out through the platform email fallback or host email service. */
    mail: () => (registry ? emailOf(registry) : undefined),
    ...(platformEmailFallback
      ? {
          mailForTenant: (tenantId: string) =>
            tenantId !== PLATFORM_TENANT_ID ? platformEmailFallback.transportForTenant(tenantId) : undefined,
        }
      : {}),
    linkAccount: createSavedFormLinkAccountResolver({
      verify,
      active,
      now,
      memberOf,
      readerName,
      verifiedEmailOf: async (accountId, who) => {
        const found = await nativeMailAccount(auth, who);
        return found && found.id === accountId && found.verified ? who.trim().toLowerCase() : undefined;
      },
    }),
    ...(captured.registry ? { commands: captured.registry } : {}),
  });

  /* A visitor's reads (`auth.public`): placed with one tenant by its public
     address (`?via=`) or by this App's mapped host, and answered by the
     deployment's public owner — never a session, a lease or a membership. */
  const dispatchPublicReads = deployment.publicReads
    ? createTenantPublicReadHttp({
        app: loaded.app,
        pages: loaded.pages,
        withPublicContext: deployment.withPublicContext,
        bound: publicBound,
        now,
        assertActive: active,
        ...(branding
          ? {
              branding: (tenantId: string) => branding.presentation(tenantId, { private: false, public: true }),
            }
          : {}),
        ...(search ? { search } : {}),
        ...(pageLoaders === undefined ? {} : { loaders: pageLoaders as Readonly<Record<string, PageLoader>> }),
        ...(visitorHrefs ? { components: visitorHrefs } : {}),
        /* A public page's commands, sent through its door on the tenant host and taken by the intake that places them. */
        ...(deployment.intake ? { publicCommands: publicPageCommands(loaded.app.views, captured.registry) } : {}),
      })
    : undefined;

  const handleVisitorRead = (req: IncomingMessage, res: ServerResponse, url: URL) => {
    // A visitor names no lease, tenant or realm, and holds no bearer: a request that does is a member's, or no one's.
    if (req.headers.authorization !== undefined) return refuse(403);
    for (const name of Object.values(headers)) tenantHttpHeader(req, name);
    const app = tenantHttpHeader(req, headers.app);
    if (
      (app !== undefined && app !== loaded.app.id) ||
      Object.values(headers).some((name) => name !== headers.app && req.headers[name] !== undefined) ||
      url.searchParams.has('tenant') ||
      url.searchParams.has('realm') ||
      url.searchParams.has('conn')
    )
      return refuse(400);
    const host = mappedHost(req);
    // A mapped host names its tenant; an address there would name a second.
    if (host && url.searchParams.has('via')) return refuse(400);
    const vias = url.searchParams.getAll('via');
    /* Two addresses, or one that is not an address, place nobody: answered as an unknown one is. */
    const placement = host
      ? { tenant: host.tenant }
      : {
          address: vias.length === 1 ? (publicAddress(vias[0]!) ?? '') : '',
        };
    return dispatchPublicReads!(req, res, url, placement);
  };

  const handlePublicSlugRead = async (req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> => {
    if (!dispatchPublicReads || mappedHost(req) || url.searchParams.has('via')) return false;
    const slugPlacement = resolvePublicPathPlacement(loaded.app, policy, path);
    if (slugPlacement && isPublicReadRequest(req.method, slugPlacement.rewrittenPath)) {
      await dispatchPublicReads(req, res, new URL(slugPlacement.rewrittenPath + url.search, 'http://localhost'), {
        address: slugPlacement.address,
      });
      return true;
    }
    return false;
  };

  const handlePublicFlagValues = async (req: IncomingMessage, res: ServerResponse, url: URL, bound: Bound) => {
    const selection = experimentPublicSelection(req),
      scope = flagHttpRequest();
    if ([...url.searchParams.keys()].some((key) => key !== 'app')) return refuse(400);
    /* Placed by the forms' one rule (tenantPublicPlacement.ts): the page's address on the shared host, the host's
       tenant's own on this App's mapped host, where an address too would name a second tenant. */
    const placement = tenantPublicPlacement(req, loaded.app.id, selection.address, hostAddress);
    if (placement.conflict) return refuse(400);
    if (
      !scope ||
      scope.request !== req ||
      !selection.form ||
      !isPublicForm(loaded.app.views[selection.form]) ||
      !deployment.withPublicFlagIntake
    )
      return refuse(403);
    if (req.headers.authorization || Object.values(headers).some((name) => name !== headers.app && req.headers[name] !== undefined))
      return refuse(403);
    const handler = scope.runtime.valuesHttp({
      bound,
      async withRequest(request, _response, guard, use) {
        await deployment.withPublicFlagIntake!(selection.form!, await placement.address(), async (owner) => {
          const assertCurrent = () => {
            active();
            guard();
            scope.lifetime.assertCurrent();
            owner.assertCurrent();
          };
          await use(
            await scope.runtime.public(request, {
              generation: scope.lifetime.generation,
              form: selection.form,
              tenantId: owner.tenantId,
              assertCurrent,
              async current() {
                assertCurrent();
                await owner.current();
                assertCurrent();
              },
            }),
          );
        });
        active();
        guard();
      },
    });
    await handler(req, res);
  };

  const ownedLocalCache = !registry;
  const publicCache = registry ? publicPageCacheFor(registry) : new PublicPageCache();
  const stopPublicCacheCommits = observeTenantCommits(captured.ownership, (writes) => {
    const byTenant = new Map<string, Set<string>>();
    for (const write of writes) {
      if (!write.tenant) continue;
      let tables = byTenant.get(write.tenant);
      if (!tables) {
        tables = new Set();
        byTenant.set(write.tenant, tables);
      }
      tables.add(write.table);
    }
    for (const [tenantId, tables] of byTenant) {
      publicCache.invalidateTenantTables(loaded.app.id, tenantId, [...tables]);
    }
  });
  const closePublicCache = () => {
    stopPublicCacheCommits();
    if (ownedLocalCache) publicCache.close();
  };

  const publicRouteDispatch =
    deployment.publicReads && publicRoutes?.length
      ? createTenantPublicRouteDispatch({
          app: loaded.app,
          routes: publicRoutes,
          policy,
          mount,
          withPublicContext: deployment.withPublicContext,
          mappedHost,
          bound: publicBound,
          now,
          assertActive: active,
          publicCache,
          ...(deployment.intake && deployment.submitIntake ? { submitIntake: deployment.submitIntake } : {}),
          ...(hostAddress ? { hostAddress } : {}),
        })
      : undefined;

  return {
    hostBranding,
    placedBranding,
    dispatchPublic,
    dispatchPublicReads,
    publicCache,
    closePublicCache,
    handleVisitorRead,
    handlePublicSlugRead,
    handlePublicFlagValues,
    matchesPublicCustomRoute: (path: string) => publicRouteDispatch?.matchesPath(path) ?? false,
    handlePublicCustomRoute: (req: IncomingMessage, res: ServerResponse, path: string, url: URL) =>
      publicRouteDispatch ? publicRouteDispatch.handle(req, res, path, url) : Promise.resolve(false),
  };
}
