/**
 * Opens tenant mail, notice mail, contact mail, integrations, and read-audit
 * services for `tenantAuthenticatedHttp.ts`.
 */
import type { IncomingMessage } from 'node:http';
import { expandEnvReferences } from '@mistriwork/engine/server/auth/credentials.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import type { AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { LoadedApp } from '../app/apps.js';
import type { AppAuthRuntime } from '../auth/auth.js';
import { nativeAccountProfileOf, nativeAccountProfilesOf, nativeMailAccount } from '../auth/authAccounts.js';
import { appEmailsContacts, openContactMail, type ContactMail } from '../email/contactMail.js';
import { appSendsEmail } from '../email/outbox.js';
import { UNSUBSCRIBE_PATH } from '../email/unsubscribe.js';
import type { TenantDomainsService } from '../http/customDomains.js';
import { contactEmailFindings } from '../integrations/integrationChecks.js';
import type { tenantPublicLinks } from '../links/publicLink.js';
import { emailConfigOf, emailOf, webhookConfigOf } from '../serviceConnections.js';
import type { createTenantBrandingService } from './tenantBranding.js';
import type { createTenantEnrollment } from './tenantEnrollment.js';
import { openTenantIntegrations, type TenantIntegrations } from './tenantIntegrations.js';
import { tenantMailRuntime } from './tenantJobs.js';
import { openTenantMail, type TenantMail } from './tenantMail.js';
import { openTenantNoticeMail } from './tenantNoticeMail.js';
import { createTenantPlatformEmailFallback } from './tenantPlatformEmail.js';
import { auditsReads } from './tenantReadAudit.js';
import type { TenantReadsService } from './tenantReadsRoute.js';

type TenantEnrollmentRuntime = Awaited<ReturnType<typeof createTenantEnrollment<IncomingMessage>>>;

export async function openTenantAuthPrimaryMail(deps: {
  readonly loaded: LoadedApp;
  readonly enrollment: TenantEnrollmentRuntime;
  readonly registry: Registry | undefined;
  readonly publicURL: unknown;
  readonly mount: unknown;
  readonly branding: ReturnType<typeof createTenantBrandingService> | undefined;
}): Promise<{
  readonly mail: TenantMail | undefined;
  readonly platformEmailFallback: ReturnType<typeof createTenantPlatformEmailFallback> | undefined;
}> {
  const { loaded, enrollment, registry, publicURL, mount, branding } = deps;
  let mail: TenantMail | undefined;
  /* The jobs module's mail: the webhook and link routes now, the send loop once the job host starts.
     Its settings and transport are the config's email service, never the App's. */
  const mailRuntime = tenantMailRuntime(enrollment);
  if (mailRuntime) {
    const service = registry && emailConfigOf(registry);
    if (!service) throw new Error('The jobs module declares mail, and the config names no email service ("kind": "email").');
    const base = mount === undefined ? '' : (mount as AddressMount).base;
    mail = await openTenantMail({
      runtime: mailRuntime,
      service,
      baseURL: `${String(publicURL ?? `http://localhost`).replace(/\/+$/, '')}${base}`,
      cache: registry!.cache(),
      ...(branding ? { branding } : {}),
      // Its secrets resolve where its connections do: a suite App's own environment, not the process's.
      ...(registry!.environment ? { environment: registry!.environment } : {}),
    });
  }
  const fallbackEmailService = !mailRuntime && registry ? emailConfigOf(registry) : undefined;
  const preboundEmailTransport =
    fallbackEmailService && registry
      ? registry.serviceState('email', () => ({ transport: undefined as ReturnType<typeof emailOf> })).transport
      : undefined;
  const platformEmailFallback = fallbackEmailService
    ? createTenantPlatformEmailFallback({
        ...(preboundEmailTransport
          ? { transport: preboundEmailTransport, platformFrom: fallbackEmailService.from }
          : { service: fallbackEmailService }),
        appName: loaded.app.name,
        hasTenantMailJobs: false,
        environment: registry!.environment,
        tenantNameFor: async (id) => (await enrollment.names([id]).catch((): Record<string, string> => ({})))[id],
      })
    : undefined;
  return { mail, platformEmailFallback };
}

export function createTenantReadAuditService(deps: {
  readonly loaded: LoadedApp;
  readonly enrollment: TenantEnrollmentRuntime;
  readonly auth: AppAuthRuntime;
  readonly domains: TenantDomainsService | undefined;
  readonly branding: ReturnType<typeof createTenantBrandingService> | undefined;
}): TenantReadsService | undefined {
  const { loaded, enrollment, auth, domains, branding } = deps;
  /* The tenant's read audit for its readers (`auth.tenancy.readAudit`, else the domains editors, else the branding
     editors): read through the deployment's fenced reader, which takes the tenant as its own argument, with each
     reader named from the sign-in store. */
  const readsEditors = loaded.app.auth?.tenancy?.readAudit ?? domains?.editors ?? branding?.declaration.editors ?? [];
  const readsAudited = Object.entries(loaded.app.resources ?? {})
    .filter(([, resource]) => resource.audit?.reads !== undefined)
    .map(([name]) => name);
  const auditReader = enrollment.deployment.readAudit;
  if (!auditsReads(loaded.app) || !readsEditors.length) return undefined;
  return Object.freeze({
    editors: readsEditors,
    resources: Object.freeze(readsAudited),
    read: (tenantId: string, query: Parameters<TenantReadsService['read']>[1]) => auditReader.read(tenantId, query),
    people: async (accountIds: readonly string[]) => {
      const named = new Map<string, { name?: string; email: string | null }>();
      if (!accountIds.length) return named;
      try {
        const profiles = await nativeAccountProfilesOf(auth, accountIds);
        for (const [id, who] of profiles) named.set(id, who);
        return named;
      } catch {
        /* Fall back to per-account lookup so one unreadable account never refuses the audit page. */
      }
      for (const id of accountIds) {
        try {
          const who = await nativeAccountProfileOf(auth, id);
          if (who) named.set(id, who);
        } catch {
          /* An account the store cannot say is shown by its id: the page is never refused for it. */
        }
      }
      return named;
    },
  });
}

export async function openTenantAuthOutbound(deps: {
  readonly loaded: LoadedApp;
  readonly enrollment: TenantEnrollmentRuntime;
  readonly auth: AppAuthRuntime;
  readonly registry: Registry | undefined;
  readonly publicURL: unknown;
  readonly mount: unknown;
  readonly source: { readonly path: string } | { readonly url: string };
  readonly platformEmailFallback: ReturnType<typeof createTenantPlatformEmailFallback> | undefined;
  readonly linkBase: (tenant: string) => string | undefined;
  readonly publicUrl: ReturnType<typeof tenantPublicLinks>;
  readonly assertCurrent: () => void;
  readonly checkBinding: () => void;
}): Promise<{
  readonly noticeMail: ReturnType<typeof openTenantNoticeMail<IncomingMessage>> | undefined;
  readonly integrations: TenantIntegrations | undefined;
  readonly contactMail: ContactMail | undefined;
}> {
  const { loaded, enrollment, auth, registry, publicURL, mount, source, platformEmailFallback, linkBase, publicUrl } = deps;
  let noticeMail: ReturnType<typeof openTenantNoticeMail<IncomingMessage>> | undefined;
  let integrations: TenantIntegrations | undefined;
  let contactMail: ContactMail | undefined;
  try {
    /* Notices that are emailed too (`notify` with `email: true`): sent after each write commits, from the outbox
       beside each tenant's inbox, each read as its recipient's own membership (tenantNoticeMail.ts). Started
       with the job host's loops; the transport is the config's email service, never the App's. */
    if (appSendsEmail(loaded.app)) {
      const transport = registry && emailOf(registry);
      if (!transport)
        throw new Error(`${loaded.app.name}: a notify rule says email: true, and the config names no email service ("kind": "email").`);
      noticeMail = openTenantNoticeMail<IncomingMessage>({
        loaded,
        deployment: enrollment.deployment,
        account: (email) => nativeMailAccount(auth, email),
        transport,
        ...(platformEmailFallback ? { platformFallback: platformEmailFallback } : {}),
        baseURL: String(publicURL ?? `http://localhost`),
        ...(mount === undefined ? {} : { mount: captureTenantData(mount) as AddressMount }),
        names: enrollment.names,
        publicLinks: publicUrl,
      });
    }
    /* Effects and integrations: deliveries after commit, the signed webhooks, the channels and the settings
       screen's secrets (tenantIntegrations.ts). Opened now, their loops started with the job host. An effect's
       link renders for the link's own tenant: the delivery names none, and the link's row is what says it. */
    {
      const base = mount === undefined ? '' : (mount as AddressMount).base;
      const links = enrollment.deployment.links;
      integrations = await openTenantIntegrations({
        enrollment,
        webhookConfig: (name) => registry && webhookConfigOf(registry, name),
        webhookBase: `${String(publicURL ?? `http://localhost`).replace(/\/+$/, '')}${base}`,
        ...(links ? { links: (id: string) => links.render(id, undefined, linkBase) } : {}),
        publicLinks: publicUrl,
      });
    }
    deps.assertCurrent();
    deps.checkBinding();
    /* Mail to an address a record holds (`notify.via` email): each tenant's write queued it beside that tenant's
       records, one loop over the deployment's source decides and sends it under that tenant's own opt-out, consent
       and caps, and the link that stops it — its token naming the tenant — is answered under this deployment's
       mount (email/contactMail.ts). Started with the job host's loops. */
    if (appEmailsContacts(loaded.app)) {
      const service = registry && emailConfigOf(registry);
      const findings = contactEmailFindings(loaded.app, {
        email: service ? { links: Boolean(service.links?.secret) } : undefined,
        ...(loaded.commands ? { commands: loaded.commands.registry } : {}),
      });
      for (const warning of findings.warnings) console.warn(`mistri: warning: ${warning}`);
      if (findings.problems.length) throw new Error(`${loaded.app.name}: ${findings.problems[0]}`);
      const base = mount === undefined ? '' : (mount as AddressMount).base;
      contactMail = await openContactMail({
        apps: [
          {
            id: loaded.app.id,
            name: loaded.app.name,
            target: 'path' in source ? { sqlite: source.path } : { postgres: source.url },
            publicLinks: publicUrl,
          },
        ],
        transport: emailOf(registry!)!,
        // A reference, read where the deployment's connections are: a suite App's own environment, else the process's.
        secret: expandEnvReferences(service!.links!.secret, registry!.environment),
        address: `${String(publicURL ?? `http://localhost`).replace(/\/+$/, '')}${base}${UNSUBSCRIBE_PATH}`,
      });
    }
    deps.assertCurrent();
    deps.checkBinding();
    return { noticeMail, integrations, contactMail };
  } catch (error) {
    await noticeMail?.stop().catch(() => {});
    await integrations?.stop().catch(() => {});
    await contactMail?.stop().catch(() => {});
    throw error;
  }
}
