/**
 * Metadata and domain-specific GET/POST routes served inside an admitted tenant,
 * platform, or support read context (`/api/app`, `/api/pages`, `/api/inbox*`,
 * `/api/tokens*`, `/api/branding*`, `/api/reads*`, `/api/team`, `/api/domains*`,
 * `/api/integrations*`, `/api/record-activity`, `/api/record-decisions*`,
 * `/api/record-history`, `/api/record-flows*`, `/api/references`,
 * `/api/pages/plan`, `/api/pages/compose`, `/api/pages/suggested`,
 * `/api/runtime`, `PAGE_LOAD_PATH`, and `CHOOSE_PATH`).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import { hasReplicas, primaryReads } from '@mistriwork/engine/adapters/replicas.js';
import { denyTenant, TenantRequestFault, tenantIdentifier, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { HttpError } from '@mistriwork/engine/server/http/reply.js';
import { filtersPath, filtersSection, layoutsFor, writeLayout } from '@mistriwork/engine/server/layouts.js';
import { resolveLocale } from '@mistriwork/engine/shared/appLocale.js';
import { PAGE_LOAD_PATH } from '@mistriwork/engine/shared/pageRoutes.js';
import { findTable } from '@mistriwork/engine/shared/schema.js';
import type { RecordActivityQuery, RecordHistoryQuery } from '../../adapters/history/recordHistory.js';
import { zonedNow, type AppDef } from '../../shared/app.js';
import { appCommandGrants } from '../../shared/appAccess.js';
import { greetReader } from '../../shared/appGreeting.js';
import { appSurfaceForRealm } from '../../shared/appTenancy.js';
import { appZone } from '../../shared/appUi.js';
import { BrandingRefused } from '../../shared/tenantBranding.js';
import { BrandingChanged } from '../../adapters/branding/branding.js';
import { AppAccessDenied } from '../app/appAccessDenied.js';
import { CHOICE_HEADER } from '../app/appChoices.js';
import { CHOOSE_PATH } from '../app/appChoosing.js';
import { componentMessages, frameworkWords } from '../app/appMessages.js';
import { LogoRefused } from '../app/brandImage.js';
import { pickedLocale, signedInLocales } from '../app/readerLocale.js';
import { readTenantMessages } from '../app/recordMessages.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import { offersReview } from '../commands/makerWrites.js';
import { decisionsServedBy, servedDecisions } from '../decide/decisionServing.js';
import type { TenantDomainsService } from '../http/customDomains.js';
import { answerDecisions, DECISION_PATHS } from '../http/decisionRoutes.js';
import { pageLoad, tellLoaderReads } from '../http/pageLoad.js';
import { brandingTenant, scopedRecordBranding, withRecordBranding } from '../http/recordBranding.js';
import { inboxEmailFor, markInboxFor, readInboxFor } from '../inbox.js';
import { IntegrationSettingsRefusal } from '../integrations/integrationRuntime.js';
import { readRecordActivityFor } from '../recordActivity.js';
import { readRecordFlowsFor, startRecordFlowFor } from '../recordFlows.js';
import { readRecordHistoryFor } from '../recordHistory.js';
import { flowRunsOf } from '../workflows/flowRuns.js';
import type { TenantBrandingService } from './tenantBranding.js';
import { composeRecordChecks, composeRecordHistory, composeTenantRecordPage } from './tenantCompose.js';
import type { tenantDomainsRoute } from './tenantDomainsRoute.js';
import type { AddressesAhead } from './tenantEnter.js';
import type { captureTenantEnrollment } from './tenantEnrollment.js';
import type { TenantHttpOptions } from './tenantHttpOptions.js';
import { leaseInbox } from './tenantInbox.js';
import type { TenantMembershipEvidence } from './tenantMembership.js';
import { tenantSuggestedPage } from './tenantMetadata.js';
import { tenantPagePlan, tenantReferences } from './tenantPageOperations.js';
import type { TenantPreferences } from './tenantPreferences.js';
import type { tenantProjection } from './tenantProjection.js';
import { readAdapter, together, type ReadContext } from './tenantReadAdapter.js';
import { tenantElevatedReaderOf } from './tenantReadRuntime.js';
import { resolveTenantParentAuditTargets, type tenantReadsRoute } from './tenantReadsRoute.js';
import { tenantHistoryStoreKey } from './tenantRecordHistoryStore.js';
import type { capturedLoaders, ReadsTold } from './tenantRequestParts.js';
import { servedBaseOf, type tenantServedSchema } from './tenantServedSchema.js';
import type { TenantSupport } from './tenantSupportOperations.js';
import type { tenantTeamRoute } from './tenantTeamRoute.js';
import { TenantTokenRefusal, type TenantTokenService } from './tenantTokenService.js';

type CapturedEnrollment = ReturnType<typeof captureTenantEnrollment<IncomingMessage>>;
type ProjectedRealm = ReturnType<typeof tenantProjection>;
type TenantRouteReply = { status: number; body: unknown; headers?: Record<string, string>; raw?: string; contentType?: string };

interface MetadataRouteParams {
  app: AppDef;
  pages: CapturedEnrollment['pages'];
  ownership: CapturedEnrollment['ownership'];
  enrollment: CapturedEnrollment['enrollment'];
  historyStore: Readonly<{
    recordHistoryReady: () => Promise<boolean>;
    readRecordHistory: (query: RecordHistoryQuery) => ReturnType<CapturedEnrollment['enrollment']['deployment']['recordHistory']>;
    readRecordActivity: (query: RecordActivityQuery) => ReturnType<CapturedEnrollment['enrollment']['deployment']['recordActivity']>;
  }>;
  loaders: ReturnType<typeof capturedLoaders> | undefined;
  components: TenantHttpOptions['components'];
  picks: TenantPreferences | undefined;
  tenantBranding: TenantBrandingService | undefined;
  tenantDomains: TenantDomainsService | undefined;
  domainsRoute: ReturnType<typeof tenantDomainsRoute> | undefined;
  readsRoute: ReturnType<typeof tenantReadsRoute> | undefined;
  teamRoute: ReturnType<typeof tenantTeamRoute> | undefined;
  integrationSettings: TenantHttpOptions['integrations'];
  tokens: TenantTokenService | undefined;
  support: TenantSupport | undefined;
  assistantSwitch: TenantHttpOptions['assistant'];
  recentSignIn: TenantHttpOptions['recentSignIn'];
  nameOf: (req: IncomingMessage) => string | undefined;
  appNow: () => Date;
  verified: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  platform: boolean;
  onSupport: boolean;
  entering: { addresses?: AddressesAhead } | undefined;
  bounded: boolean;
  boundedBoot: boolean;
  topPath: string;
  /** What keeps a composed record page (tenantKeptAnswers.ts), for the App and pages it was planned from; undefined where none is. */
  keptRecord: ((planned: object, work: () => Promise<TenantRouteReply>) => Promise<TenantRouteReply>) | undefined;
  projected: ProjectedRealm['projected'];
  variantOf: ProjectedRealm['variantOf'];
  sessionOf: () => Promise<VerifiedSessionInstance | null>;
  storedFor: (context: ReadContext) => ReturnType<TenantPreferences['storedFor']> | Record<string, string>;
  memo: {
    brandingLocaleAsked?: Promise<string | undefined>;
    tenantWordsOnce?: Promise<Awaited<ReturnType<typeof readTenantMessages>>>;
  };
  ask: (part: string, given: Record<string, unknown>) => Promise<TenantRouteReply>;
  context: ReadContext;
  schema: ReturnType<typeof tenantServedSchema>;
  path: string;
  input: Record<string, unknown>;
  asked: {
    query?: URLSearchParams;
    told?: ReadsTold;
    onChecks?: (checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>) => void;
  };
}

/** Dispatches metadata GET/POST routes within an admitted read context. */
export async function answerTenantMetadataRoute({
  app,
  pages,
  ownership,
  enrollment,
  historyStore,
  loaders,
  components,
  picks,
  tenantBranding,
  tenantDomains,
  domainsRoute,
  readsRoute,
  teamRoute,
  integrationSettings,
  tokens,
  support,
  assistantSwitch,
  recentSignIn,
  nameOf,
  appNow,
  verified,
  req,
  res,
  url,
  platform,
  onSupport,
  entering,
  bounded,
  boundedBoot,
  topPath,
  keptRecord,
  projected,
  variantOf,
  sessionOf,
  storedFor,
  memo,
  ask,
  context,
  schema,
  path,
  input,
  asked,
}: MetadataRouteParams): Promise<TenantRouteReply> {
  const reply = (body: unknown) => ({ status: 200, body });
  if (path === PAGE_LOAD_PATH) {
    /* A free-form page's loader, run as a single App runs it (http/pageLoad.ts): the page found in this
       realm's surface as the lease's roles are offered it, every read in the lease's own catalog, and its
       db the lease's reader — this tenant's rows under the member's grants and row scope, read-only —
       with its time and its result bounded. A support operator reads as the dealer it entered, ledgered
       as the one read the request is, and is no account of the dealer's. */
    const account = (context.principal as { accountId?: unknown }).accountId;
    /* Its reads on one snapshot, as a record page's are: each on one of its own took a reader, a BEGIN with
       the LOCK and the membership, a COMMIT and a fence apiece (a profile: a loader's twenty reads were
       twenty snapshots on a database 30 ms away). The loader's timeout bounds how long the one is held,
       and a read its loader asks once that timeout has passed is refused before it reaches the snapshot. */
    const chosenStored = await storedFor(context);
    const loaded = await together(context, () =>
      pageLoad({
        app: appSurfaceForRealm(app, pages, platform ? 'platform' : 'tenant').app,
        roles: context.principal.roles,
        signedIn: true,
        ...(onSupport || typeof account !== 'string' ? {} : { account }),
        loaders,
        body: input,
        reader: readAdapter(context),
        schema,
        ...(context.zone === undefined ? {} : { zone: context.zone }),
        chosenHeader: req.headers[CHOICE_HEADER],
        chosenStored,
        toldFrom: servedBaseOf(schema),
        /* A loader's elevated tables, read in this member's tenant and row scope without the role's table
           grant (tenantReadRuntime.ts): a member's own context only, never the platform realm's or a visit's. */
        ...(platform || onSupport ? {} : { elevated: (tables: readonly string[]) => tenantElevatedReaderOf(context, tables) }),
      }),
    );
    tellLoaderReads(asked.told ?? res, loaded);
    return { status: loaded.status, body: loaded.body };
  }
  // These replies consume the fresh lease context and its projected
  // catalog directly; resolving the served App/pages cannot change
  // them. Keep that pure projection for the routes that publish or
  // select from it below.
  if (path === '/api/runtime')
    return reply({
      appConfigured: true,
      active: app.id,
      apps: [{ id: app.id, name: app.name, writable: Boolean(context.capabilities?.writable.length) }],
    });
  if (path === '/api/pages/suggested')
    return reply({
      appId: app.id,
      page: tenantSuggestedPage(app, pages, schema, (asked.query ?? url.searchParams).get('table')!),
    });
  if (path === '/api/app' || path === '/api/pages') {
    /* The member's words and figures (readerLocale.ts): their own row's locale (else their pick in this
       browser), their tenant's, the App's;
       and the tenant's own words over the App's, read under this lease's scope (recordMessages.ts). */
    const wordsTenant = platform ? undefined : (context.principal as { tenantId?: unknown }).tenantId;
    /* What the payload reads below waits on nothing of the rest — the tenant's locale and own words, the
       record's or the tenant's saved branding, whether its assistant is switched on, its addresses — so
       each is asked here at once and awaited where it is used, in the order it always was. One after
       another they were a round trip each before a first page could draw. */
    const startAsked = <T>(work: () => Promise<T>): Promise<T> => {
      const pending = work();
      void pending.catch(() => {});
      return pending;
    };
    const forApp = path === '/api/app';
    const tenantDefaultAsked =
      typeof wordsTenant === 'string' && tenantBranding?.declaration.allow.includes('locale')
        ? (memo.brandingLocaleAsked ??= startAsked(
            async () => (await tenantBranding.state(wordsTenant).catch(() => undefined))?.value.locale,
          ))
        : undefined;
    const tenantWordsAsked =
      typeof wordsTenant === 'string'
        ? (memo.tenantWordsOnce ??= startAsked(() =>
            readTenantMessages({ app, schema: context.schema, query: context.data.query, tenant: wordsTenant }),
          ))
        : undefined;
    const brandingAsked =
      forApp && app.ui.branding !== undefined
        ? startAsked(() =>
            scopedRecordBranding({
              app,
              schema: context.schema,
              data: context.data,
              owner: enrollment,
              source: ownership.source.id,
              req,
              publicly: false,
              tenant: brandingTenant(req, app, url, platform ? undefined : context.principal.tenantId),
            }),
          )
        : undefined;
    /* A tenant's own branding, where the App lets its tenants brand it: the lease's tenant, never one the
       request names. The platform realm keeps the App's brand; a support operator sees the dealer's. */
    const tenantId = platform ? undefined : (context.principal as { tenantId?: unknown }).tenantId;
    const ownAsked =
      forApp && tenantBranding && typeof tenantId === 'string'
        ? startAsked(async () =>
            brandingAsked && (await brandingAsked) ? undefined : tenantBranding.presentation(tenantId, { roles: context.principal.roles }),
          )
        : undefined;
    const offeredTo = app.assistant?.roles;
    const assistantAsked =
      forApp &&
      app.assistant !== undefined &&
      !platform &&
      !onSupport &&
      typeof tenantId === 'string' &&
      (!offeredTo || context.principal.roles.some((role: string) => offeredTo.includes(role))) &&
      assistantSwitch !== undefined
        ? startAsked(() => assistantSwitch.offered(tenantId))
        : undefined;
    /* The tenant's own addresses, for a link it hands out: every member of its own lease,
       by the lease's tenant and never one the request names, read fresh so a rotation shows on the
       next load. Never on the platform realm or a support session, which are not the tenant. */
    /* Entering, they were read as the person's tenants were named (`entering.addresses`), for this very
       tenant: the same read a moment earlier in the same request, said here, under the lease, as it always
       was. Read for another tenant, or not read, they are asked now. */
    const heldAhead = entering?.addresses;
    const readAhead = heldAhead !== undefined && heldAhead.tenantId === tenantId ? heldAhead.read : undefined;
    const addressesAsked =
      forApp && !platform && !onSupport && typeof tenantId === 'string'
        ? startAsked(() =>
            readAhead ? readAhead.then((value) => value ?? enrollment.addresses(tenantId)) : enrollment.addresses(tenantId),
          )
        : undefined;
    /* This member's stored picks in their tenant, asked alongside the rest of `/api/app` so they ride the same snapshot. */
    const picksAsked =
      forApp && picks
        ? startAsked(() => picks.picksFor(context.principal, !platform && !onSupport, schema, readAdapter(context)))
        : undefined;
    const tenantDefault = await tenantDefaultAsked;
    const locale = resolveLocale({
      person: context.locale ?? pickedLocale(app, req, signedInLocales(app)),
      tenant: tenantDefault,
      app: app.ui.locale,
    });
    const tenantWords = await tenantWordsAsked;
    const metadata = projected(context, schema, locale, tenantWords);
    /* Where each custom component is served, for the page to load it the first time it is drawn. */
    const branding = await brandingAsked;
    const own = branding ? undefined : await ownAsked;
    const branded = metadata.app && withRecordBranding(metadata.app, branding ?? own);
    /* The App's catalog in this reader's words beside the components that say it (`useMessage`). */
    const catalog =
      components && Object.keys(components).length ? componentMessages(app, locale, tenantWords, variantOf(context)) : undefined;
    const withComponents = branded && components ? { ...branded, components, ...(catalog ? { messages: catalog } : {}) } : branded;
    /* The App's words for the platform's own on its forms (`mistri.*`), the tenant's words over them. */
    const words = withComponents && frameworkWords(app, locale, tenantWords, variantOf(context));
    const shown = withComponents && words ? { ...withComponents, words } : withComponents;
    /* The assistant is drawn only where its routes answer (tenantAssistant.ts): a tenant's own lease, a
       role it is offered to, a model to talk to, and the tenant's switch on, read on every page load. Never
       on the platform realm or a support session. */
    const assistantRoleAllowed = !offeredTo || context.principal.roles.some((role: string) => offeredTo.includes(role));
    const keepAssistant =
      path === '/api/app' &&
      shown?.assistant !== undefined &&
      !platform &&
      !onSupport &&
      typeof tenantId === 'string' &&
      assistantRoleAllowed &&
      assistantSwitch !== undefined &&
      (await (assistantAsked ?? assistantSwitch.offered(tenantId)));
    let served = shown;
    if (served?.assistant !== undefined && !keepAssistant) {
      const { assistant: _assistant, ...rest } = served;
      const unconfigured = path === '/api/app' && !platform && !onSupport && assistantRoleAllowed;
      served = unconfigured ? { ...rest, assistantUnavailable: 'unconfigured' as const } : rest;
    }
    if (served?.allRoutesVisible && app.assistant && !assistantRoleAllowed) {
      const { allRoutesVisible: _allRoutesVisible, ...rest } = served;
      served = rest;
    }
    /* The fields a decision answers, where this member could accept one (granted its answer command): a
       record reserves the suggestion's place, as a single App's payload does (http/appProjection.ts). On
       the tenant's own lease only, where the decision routes answer. */
    const decided =
      path === '/api/app' && served && !platform && !onSupport && typeof tenantId === 'string'
        ? servedDecisions(
            enrollment,
            app.id,
            new Set(schema.tables.map((table) => table.id)),
            appCommandGrants(app, context.principal.roles),
          )
        : undefined;
    if (served && decided) served = { ...served, decisions: decided };
    /* The screens over routes this lease already answers, offered on the same conditions those routes
       check: every tenant's support sessions on a platform lease for a role granted `supportAudit`, and a
       member's own API tokens on their tenant's lease. The shell never offers one the route would refuse. */
    if (served) {
      const supportAudit =
        support !== undefined && platform && context.principal.roles.some((role: string) => app.auth?.roles?.[role]?.supportAudit === true);
      const apiTokens = tokens !== undefined && !platform && !onSupport;
      /* The Domains section, on the tenant's own lease alone, where its route answers. */
      const domains = tenantDomains !== undefined && !platform && !onSupport && typeof tenantId === 'string';
      const reads = readsRoute?.offered(context.principal, { platform, onSupport });
      const addresses = await addressesAsked;
      /* For review on the tenant's own lease, where the proposals route answers, as a single App's is. */
      const review =
        path === '/api/app' &&
        !platform &&
        !onSupport &&
        typeof tenantId === 'string' &&
        offersReview(app.id, appCommandGrants(app, context.principal.roles));
      served = {
        ...served,
        ...(supportAudit ? { supportAudit: true as const } : {}),
        ...(apiTokens ? { apiTokens: true as const } : {}),
        ...(domains ? { domains: true as const } : {}),
        ...(reads ? { reads: true as const } : {}),
        ...(review ? { review: true as const } : {}),
        ...(addresses && Object.keys(addresses).length ? { addresses: { ...addresses } } : {}),
      };
    }
    const memberPicks = served && picksAsked ? await picksAsked : undefined;
    return path === '/api/app'
      ? reply({
          appId: app.id,
          /* A greeting is said to the lease's own member, never to a support operator inside the tenant. */
          app: served && greetReader(memberPicks ? { ...served, picks: memberPicks } : served, onSupport ? undefined : nameOf(req)),
        })
      : reply({ appId: app.id, pages: metadata.pages });
  }
  if (path === '/api/inbox' || path === '/api/inbox/read' || path === '/api/inbox/email') {
    /* The lease's own inbox, as the lease's account: its tenant's, or
       the platform realm's (tenantInbox.ts). A support operator inside
       a tenant reads its rows, never its people's notices. */
    if (onSupport) return denyTenant();
    const tenantId = platform ? undefined : (context.principal as { tenantId?: unknown }).tenantId;
    if (!platform && typeof tenantId !== 'string') return denyTenant();
    const session = await sessionOf();
    const options = {
      app,
      reader: readAdapter(context),
      schema,
      who: session?.identity.who,
      registry: { store: enrollment.deployment.inbox, namespace: leaseInbox(app.id, tenantId as string | undefined) },
      lastWave: context.lastWave,
    };
    return reply(
      path === '/api/inbox'
        ? await readInboxFor({ ...options, limit: input.limit, before: input.before, unread: input.unread })
        : path === '/api/inbox/read'
          ? await markInboxFor({ ...options, ids: input.ids, all: input.all })
          : await inboxEmailFor({ ...options, email: input.email }),
    );
  }
  if (path === CHOOSE_PATH) {
    if (!picks || !app.choose) return { status: 404, body: { error: 'Not found.', code: 'not_found' } };
    if (platform || onSupport) return denyTenant();
    const done = await picks.choose(context.principal, schema, readAdapter(context), input);
    return done === true ? reply({ ok: true }) : done;
  }
  if (path === '/api/filters' || path === '/api/filters/save') {
    if (platform || onSupport) {
      if (path === '/api/filters') return reply({ store: 'none', filters: {} });
      return denyTenant();
    }
    const principal = context.principal as { accountId?: unknown; tenantId?: unknown } | undefined;
    const accountId = typeof principal?.accountId === 'string' ? principal.accountId : undefined;
    const activeTenant = typeof principal?.tenantId === 'string' ? principal.tenantId : undefined;
    if (!activeTenant) {
      if (path === '/api/filters') return reply({ store: 'none', filters: {} });
      return denyTenant();
    }
    const section = filtersSection(app.id, { signIn: true, account: accountId, tenant: activeTenant });
    if (path === '/api/filters') {
      return reply({
        store: section ? 'account' : 'none',
        filters: section ? await layoutsFor(section, filtersPath()) : {},
      });
    }
    if (!section) return denyTenant();
    const list = typeof input.list === 'string' ? input.list.trim() : '';
    if (!list) return { status: 400, body: { error: 'Saved filters belong to a list.' } };
    const filters = input.filters;
    if (filters !== null && !Array.isArray(filters)) {
      return { status: 400, body: { error: 'Filters must be a list, or null to remove them.' } };
    }
    if (Array.isArray(filters)) {
      for (const f of filters) {
        const shaped =
          f &&
          typeof f === 'object' &&
          typeof (f as { name?: unknown }).name === 'string' &&
          typeof (f as { query?: unknown }).query === 'string';
        if (!shaped) return { status: 400, body: { error: 'Each saved filter must be { name, query }, both strings.' } };
      }
    }
    await writeLayout(section, list, (filters as unknown as Parameters<typeof writeLayout>[2]) ?? null, filtersPath());
    return reply({ ok: true });
  }
  if (path === '/api/tokens' || path === '/api/tokens/issue' || path === '/api/tokens/revoke') {
    /* A member's own API tokens, on their tenant's lease: the
       membership the lease admitted is the one a token binds, and
       nothing the body says chooses another. Not in the platform
       realm, and never for a support operator inside a tenant. */
    if (!tokens || platform || onSupport) return { status: 404, body: { error: 'Not found.', code: 'not_found' } };
    const principal = context.principal as TenantMembershipEvidence;
    if (typeof principal.membershipId !== 'string' || typeof principal.accountId !== 'string') return denyTenant();
    try {
      if (path === '/api/tokens') return reply({ tokens: await tokens.list(principal), choices: tokens.choices(principal) });
      if (path === '/api/tokens/issue') {
        /* A token outlives the session that made it, up to a year: it is made only by a sign-in made here
           a moment ago, as a support session is opened. A stolen cookie, or a session a host's assertion
           opened, makes none. */
        if (!recentSignIn || !(await recentSignIn(req)))
          return {
            status: 403,
            body: {
              error: 'Sign in again to make a token: making one needs a sign-in from the last five minutes.',
              code: 'sign_in_required',
              outcome: 'not_applied',
            },
          };
        return reply(await tokens.issue(principal, input));
      }
      await tokens.revoke(principal, input.id);
      return reply({ revoked: true });
    } catch (error) {
      if (error instanceof TenantTokenRefusal)
        return { status: error.status, body: { error: error.message, code: error.code, outcome: 'not_applied' } };
      throw error;
    }
  }
  if (path === '/api/branding' || path === '/api/branding/save') {
    /* The lease's tenant's branding, read by any member and saved only by the roles the App names as its
       editors, in their own tenant. Not in the platform realm, and never by a support operator. */
    const tenantId = (context.principal as { tenantId?: unknown }).tenantId;
    if (!tenantBranding || platform || typeof tenantId !== 'string')
      return { status: 404, body: { error: 'Not found.', code: 'not_found' } };
    const editor = !onSupport && context.principal.roles.some((role) => tenantBranding.declaration.editors.includes(role));
    /* The scope comes with the value, so the Branding form offers exactly what the App allows and previews it as the save will judge it. */
    const scope = { allow: tenantBranding.declaration.allow, themes: tenantBranding.declaration.themes };
    /* The saved value is `branding` on the wire: a service's result wrapper never becomes the envelope. */
    const said = ({ value, revision }: { value: unknown; revision: number }) => ({ branding: value, revision, editor, ...scope });
    if (path === '/api/branding') return reply(said(await tenantBranding.state(tenantId)));
    if (!editor)
      return {
        status: 403,
        body: { error: "Only this organization's admins may change its branding.", code: 'forbidden', outcome: 'not_applied' },
      };
    const session = await verified(req);
    if (!session) return denyTenant();
    try {
      const saved = await tenantBranding.save(
        tenantId,
        { value: input.branding, revision: input.revision, logo: input.logo, darkLogo: input.darkLogo, favicon: input.favicon },
        session.identity.id,
      );
      return reply(said(saved));
    } catch (error) {
      if (error instanceof BrandingRefused)
        return {
          status: 422,
          body: { error: error.message, errors: error.refusals, code: 'branding_refused', outcome: 'not_applied' },
        };
      // Somebody else saved first: the form reads theirs and lays this person's changes over it (BrandingForm.tsx).
      if (error instanceof BrandingChanged)
        return { status: 409, body: { error: error.message, code: 'branding_changed', outcome: 'not_applied' } };
      if (error instanceof LogoRefused)
        return {
          status: 422,
          body: {
            error: error.message,
            errors: [{ field: 'logo', message: error.message }],
            code: 'branding_refused',
            outcome: 'not_applied',
          },
        };
      throw error;
    }
  }
  if (path === '/api/reads' || path === '/api/reads/export') {
    const isExport = path === '/api/reads/export';
    if (readsRoute)
      return await readsRoute.answer(
        input,
        context.principal,
        { platform, onSupport },
        (parent, resolveOptions) =>
          together(context, () => resolveTenantParentAuditTargets(readAdapter(context), schema, parent, resolveOptions)),
        { export: isExport },
      );
    /* Nothing is audited on this App: never fall through to a session-ending 403 tenant_context_unavailable. */
    if (platform || onSupport || typeof (context.principal as { tenantId?: unknown }).tenantId !== 'string')
      return { status: 404, body: { error: 'Not found.', code: 'not_found' } };
    if (isExport || input.format === 'csv' || input.format === 'ndjson') {
      const fmt = input.format === 'ndjson' ? 'ndjson' : 'csv';
      return {
        status: 200,
        body: undefined,
        raw: fmt === 'csv' ? 'id,at,actor,person,roles,membership,resource,route,command,kind,record,count\r\n' : '',
        contentType: fmt === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        headers: { 'content-disposition': `attachment; filename="read-audit.${fmt}"` },
      };
    }
    return reply({ reads: [], resources: [] });
  }
  if (path === '/api/team') {
    if (teamRoute) return await teamRoute.answer(context.principal, { platform, onSupport });
    return { status: 404, body: { error: 'Not found.', code: 'not_found' } };
  }
  if (path === '/api/domains' || path.startsWith('/api/domains/')) {
    if (domainsRoute) {
      const answered = await domainsRoute.answer(path, input, context.principal, { platform, onSupport }, () => verified(req));
      return answered;
    }
    return { status: 404, body: { error: 'Not found.', code: 'not_found' } };
  }
  if (path === '/api/integrations' || path === '/api/integrations/save' || path === '/api/integrations/check') {
    /* The lease's tenant's integrations: which secrets are set, never a value, read by any member and
       saved only by the roles the jobs module names as its editors, in their own tenant. Not in the
       platform realm, and never by a support operator: a dealer does not hold a tenant's keys. */
    const tenantId = (context.principal as { tenantId?: unknown }).tenantId;
    if (!integrationSettings || platform || typeof tenantId !== 'string')
      return { status: 404, body: { error: 'Not found.', code: 'not_found' } };
    const editor = !onSupport && context.principal.roles.some((role) => integrationSettings.editors.includes(role));
    if (path === '/api/integrations') return reply({ ...(await integrationSettings.read(tenantId)), editor });
    if (!editor)
      return {
        status: 403,
        body: {
          error: "Only this organization's admins may change its integrations.",
          code: 'forbidden',
          outcome: 'not_applied',
        },
      };
    const session = await verified(req);
    if (!session) return denyTenant();
    if (path === '/api/integrations/check') {
      try {
        return reply(await integrationSettings.check(tenantId, input));
      } catch (error) {
        if (error instanceof IntegrationSettingsRefusal)
          return { status: 422, body: { error: error.message, code: 'integration_refused', outcome: 'not_applied' } };
        throw error;
      }
    }
    try {
      await integrationSettings.save(tenantId, session.identity.id, input);
    } catch (error) {
      if (error instanceof IntegrationSettingsRefusal)
        return { status: 422, body: { error: error.message, code: 'integration_refused', outcome: 'not_applied' } };
      throw error;
    }
    return reply({ ...(await integrationSettings.read(tenantId)), editor });
  }
  if (path === '/api/record-activity') {
    /* A dashboard's feed. In a tenant's context the store reads that
       tenant's rows of its tenant-owned resources alone, so no other
       tenant's writes crowd it or reach it (a global or platform
       resource's changes say no tenant, and are no member's feed);
       each record a row names is then read in this context, under
       the owner this context is, before anything about it is said.
       The platform realm's feed spans tenants, each record read as
       the platform realm reads it (tenantRecordHistoryStore.ts). */
    const tenantId = platform ? undefined : (context.principal as { tenantId?: unknown }).tenantId;
    if (!platform && typeof tenantId !== 'string') return denyTenant();
    const owned = Object.entries(ownership.ownership).flatMap(([resource, rule]) =>
      rule.kind === 'tenant' && ownership.resources[resource] !== undefined ? [[ownership.resources[resource], rule.column] as const] : [],
    );
    return reply(
      await readRecordActivityFor({
        app,
        pages,
        reader: readAdapter(context),
        schema,
        ...(context.zone === undefined ? {} : { zone: context.zone }),
        mapping: { connectionFor: () => app.id, toPhysical: (table) => ownership.resources[table] ?? denyTenant() },
        open: async () => historyStore as unknown as Adapter,
        storeKey: tenantHistoryStoreKey(ownership, tenantId as string | undefined),
        ...(typeof tenantId === 'string'
          ? {
              owners: (physical: readonly string[]) => ({
                tenant: tenantId,
                columns: Object.fromEntries(owned.filter(([table]) => physical.includes(table))),
              }),
            }
          : {}),
        view: input.view,
        section: input.section,
        period: input.period,
        now: appNow(),
        roles: context.principal.roles,
      }),
    );
  }
  if (DECISION_PATHS.includes(path)) {
    /* A record's suggestions, as a single App serves them (http/decisionRoutes.ts), on this lease: the
       rows its own tenant's decisions wrote, never another's — the owner is the lease's tenant, not
       anything the request names — read through this context first, and only for a member granted
       the decision's answer command. The platform realm decides nothing, and a support operator
       inside a dealer is offered none. A record or row out of reach is the ordinary not-found, which
       ends no context. */
    const tenantId = (context.principal as { tenantId?: unknown }).tenantId;
    const served = platform || onSupport || typeof tenantId !== 'string' ? undefined : decisionsServedBy(enrollment, app.id);
    if (path === '/api/record-decisions' || path === '/api/record-decisions/marks') tenantIdentifier(input.table);
    if (path === '/api/record-decisions') tenantRecord(input.key);
    const session = served && (path === '/api/record-decisions/settle' ? await verified(req) : undefined);
    try {
      return reply(
        await answerDecisions(path, input, {
          app,
          served,
          owner: { app: app.id, tenant: typeof tenantId === 'string' ? tenantId : '' },
          reader: readAdapter(context),
          schema,
          roles: context.principal.roles,
          by: session?.identity.who ?? '',
        }),
      );
    } catch (error) {
      if (error instanceof AppAccessDenied) throw new TenantRequestFault(404, 'not_found');
      throw error;
    }
  }
  tenantRecord(input.key);
  if (path === '/api/record-history') {
    /* The record is read first, in this context and through its own
       scope, as its page is; only then is the store asked, under the
       key and the owner this context is (tenantRecordHistoryStore.ts). */
    tenantIdentifier(input.table);
    const tenantId = platform ? undefined : (context.principal as { tenantId?: unknown }).tenantId;
    if (!platform && typeof tenantId !== 'string') return denyTenant();
    /* A record this context cannot read, or one whose page keeps no
       history, is the ordinary not-found, as a decision's is. Let
       out as the context's denial, it ended a session the person
       still held: a record's head asks who changed it for any table
       a live change names, and a write to one whose page shows no
       history put up "Session unavailable" over a committed save. */
    const outOfReach = (error: unknown): never => {
      if (error instanceof AppAccessDenied) throw new TenantRequestFault(404, 'not_found');
      throw error;
    };
    return reply(
      await readRecordHistoryFor({
        app,
        pages,
        reader: readAdapter(context),
        schema,
        mapping: { connectionFor: () => app.id, toPhysical: (table) => ownership.resources[table] ?? denyTenant() },
        open: async () => historyStore as unknown as Adapter,
        storeKey: tenantHistoryStoreKey(ownership, tenantId as string | undefined),
        table: input.table,
        key: input.key,
        before: input.before,
        limit: input.limit,
      }).catch(outOfReach),
    );
  }
  if (path === '/api/record-flows' || path === '/api/record-flows/start') {
    /* A record's flow runs, asked as its history is: the record is
       read first, in this context; the runs are then those of the
       tenant its stored key names (workflows/flowRuns.ts), which in
       a tenant's context is that tenant and in the platform realm
       the owner the row says. A manual start is a member's, in
       their own tenant, never the platform realm's or a support
       operator's: the run acts as that tenant's service. */
    tenantIdentifier(input.table);
    const tenantId = platform ? undefined : (context.principal as { tenantId?: unknown }).tenantId;
    if (!platform && typeof tenantId !== 'string') return denyTenant();
    const flows = {
      app,
      reader: readAdapter(context),
      schema,
      runs: flowRunsOf(app.id),
      table: input.table,
      key: input.key,
      roles: context.principal.roles,
      tenancy: {
        storeKey: tenantHistoryStoreKey(ownership, tenantId as string | undefined),
        tenantOf: (table: string, stored: Readonly<Record<string, unknown>>) => {
          const rule = ownership.ownership[table];
          const owner = rule?.kind === 'tenant' ? stored[rule.column] : undefined;
          return typeof owner === 'string' && (platform || owner === tenantId) ? owner : denyTenant();
        },
      },
    };
    try {
      if (path === '/api/record-flows') return reply(await readRecordFlowsFor(flows));
      if (platform || onSupport) return denyTenant();
      const session = await verified(req);
      return reply(await startRecordFlowFor({ ...flows, flow: input.flow, operator: session?.identity.who }));
    } catch (error) {
      // The route's own words (no runner, not a manual flow); a record out of reach stays a denial.
      if (error instanceof HttpError) return { status: error.status, body: { error: error.message } };
      throw error;
    }
  }
  if (path === '/api/references') {
    tenantIdentifier(input.table);
    const table = input.table;
    return reply(
      await together(context, () =>
        tenantReferences(
          readAdapter(context),
          schema,
          table,
          input.key as Record<string, string | number>,
          bounded && !boundedBoot && topPath === '/api/references' ? context.lastWave : undefined,
        ),
      ),
    );
  }
  const metadata = projected(
    context,
    schema,
    resolveLocale({
      person: context.locale ?? pickedLocale(app, req, signedInLocales(app)),
      tenant: undefined,
      app: app.ui.locale,
    }),
    undefined,
  );
  tenantIdentifier(input.page, 1024);
  const page = (input.page as string).startsWith('suggested:')
    ? tenantSuggestedPage(app, pages, schema, (input.page as string).slice('suggested:'.length))
    : metadata.pages.find((page) => page.id === input.page);
  if (!page) return denyTenant();
  const plan = () =>
    tenantPagePlan(
      readAdapter(context),
      schema,
      page,
      input.key as Record<string, string | number>,
      zonedNow(appZone(app.ui, context.zone), appNow()),
    );
  if (path === '/api/pages/plan') return reply(await plan());
  /* A record page whole: its plan and every read its sections will ask, on one snapshot whose end carries the fence. */
  const compose = () =>
    together(context, async () => {
      const base = findTable(schema, (page as { base: string }).base);
      if (base && asked.onChecks) asked.onChecks(composeRecordChecks(metadata.app, base.id, input.key as Record<string, unknown>));
      const record = { schema, key: input.key as Record<string, unknown>, tab: input.tab, app: metadata.app, ask };
      const composed = async (history: boolean, lastWave: (() => void) | undefined) =>
        composeTenantRecordPage({
          ...record,
          planned: await plan(),
          rows: input.rows,
          history,
          hasCountEach: Boolean(readAdapter(context).countEach),
          lastWave,
        });
      const lastWave = bounded && !boundedBoot && topPath === '/api/pages/compose' ? context.lastWave : undefined;
      if (!keptRecord) return composed(true, lastWave);
      /* Kept whole but for its history, which is of a store no look here speaks for, and is read at a moment of its
         own either way. The record it is of is read on this snapshot, so where there is one, the look is taken there
         and nothing the page asks is the snapshot's last wave. */
      if ((page as { sections: Array<{ kind: string }> }).sections.some((section) => section.kind === 'history')) context.lookAhead?.();
      const history = composeRecordHistory({ ...record, page: page as Parameters<typeof composeRecordHistory>[0]['page'] });
      // Where the page is refused too, the page's refusal is the one said.
      void history?.catch(() => {});
      const whole = await keptRecord(metadata, async () => reply(await composed(false, history ? undefined : lastWave)));
      const body = whole.body as Awaited<ReturnType<typeof composed>>;
      return history ? { ...body, reads: [...body.reads, ...(await history)] } : body;
    });
  return reply(await (hasReplicas() ? primaryReads(compose) : compose()));
}
