/**
 * Platform email fallback for tenant Apps.
 *
 * When a tenant App declares a platform `"kind": "email"` connection and does
 * not configure its own custom tenant `mail` jobs module, tenant invitations,
 * verification emails, and tenant notice emails fall back to the platform
 * email transport with a tenant-branded `From` display name
 * (`"<Tenant Name> via <App Name>" <platform-from>`) and optional per-tenant
 * `Reply-To`, while preserving the platform's authenticated envelope sender so
 * SPF/DKIM alignment stays intact.
 *
 * When a tenant App DOES configure its own `mail` jobs module, those tenant
 * mail jobs keep precedence unchanged.
 */
import { randomBytes } from 'node:crypto';
import {
  addressOf,
  EmailFailure,
  isAddress,
  openMailSender,
  type EmailMessage,
  type EmailServiceConfig,
  type EmailTransport,
  type OutboundMail,
} from '../email/email.js';

type TenantEmailRoute = 'tenant-mail' | 'platform-fallback' | 'none';

interface TenantFallbackEmailRequest {
  readonly tenantId: string;
  readonly tenantName?: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly replyTo?: string;
}

export interface TenantFallbackEmailDelivery {
  readonly route: Exclude<TenantEmailRoute, 'none'>;
  readonly from: string;
  readonly envelopeFrom: string;
  readonly replyTo?: string;
}

interface TenantPlatformEmailFallbackOptions {
  /** Platform `"kind": "email"` service config. */
  readonly service?: EmailServiceConfig;
  /** Optional pre-opened outbound sender (or test double) receiving composed `OutboundMail` + `envelopeFrom`. */
  readonly outboundSender?: { send(mail: OutboundMail, envelopeFrom: string): Promise<void> };
  /** Fallback plain `EmailTransport` when only a transport is available. */
  readonly transport?: Pick<EmailTransport, 'send'>;
  /** Platform `from` header (`"App <no-reply@example.com>"` or bare address) when `service` is not passed. */
  readonly platformFrom?: string;
  /** Application display name used in `"<Tenant Name> via <App Name>"`. */
  readonly appName: string;
  /** True when the tenant App declares its own custom tenant `mail` jobs. */
  readonly hasTenantMailJobs?: boolean;
  /** Optional tenant-mail dispatcher invoked first when `hasTenantMailJobs` is true. */
  readonly tenantMailSend?: (request: TenantFallbackEmailRequest) => Promise<void>;
  /** Optional per-tenant `Reply-To` address resolver. */
  readonly replyToForTenant?: (tenantId: string) => string | undefined | Promise<string | undefined>;
  /** Optional per-tenant display name resolver. */
  readonly tenantNameFor?: (tenantId: string) => string | undefined | Promise<string | undefined>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

export interface TenantPlatformEmailFallback {
  readonly route: TenantEmailRoute;
  sendForTenant(request: TenantFallbackEmailRequest): Promise<TenantFallbackEmailDelivery>;
  transportForTenant(tenantId: string, overrides?: Readonly<{ tenantName?: string; replyTo?: string }>): EmailTransport;
}

function cleanDisplayPart(value: string): string {
  return value
    .replace(/[\r\n"<>\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Decide whether a tenant App routes mail through its own tenant `mail` jobs or falls back to platform email. */
export function resolveTenantEmailRoute(input: Readonly<{ hasTenantMailJobs: boolean; hasPlatformEmail: boolean }>): TenantEmailRoute {
  if (input.hasTenantMailJobs) return 'tenant-mail';
  if (input.hasPlatformEmail) return 'platform-fallback';
  return 'none';
}

/**
 * Format a tenant-branded `From` display name (`"<Tenant Name> via <App Name>" <platform-from>`)
 * while keeping the platform's authenticated address as both header address and SMTP envelope sender.
 */
export function formatTenantFallbackFrom(
  input: Readonly<{
    platformFrom: string;
    appName: string;
    tenantName?: string;
  }>,
): Readonly<{
  from: { readonly address: string; readonly name?: string };
  formatted: string;
  envelopeFrom: string;
}> {
  const parsed = addressOf(input.platformFrom);
  if (!parsed) {
    throw new EmailFailure(`Platform email "from" is not a valid address: "${input.platformFrom}".`, true);
  }
  const safeApp = cleanDisplayPart(input.appName);
  const safeTenant = input.tenantName ? cleanDisplayPart(input.tenantName) : '';
  const displayName = safeTenant && safeApp ? `${safeTenant} via ${safeApp}` : safeTenant || safeApp || parsed.name;
  const from = Object.freeze({
    address: parsed.address,
    ...(displayName ? { name: displayName } : {}),
  });
  const formatted = displayName ? `"${displayName}" <${parsed.address}>` : parsed.address;
  return Object.freeze({
    from,
    formatted,
    envelopeFrom: parsed.address,
  });
}

/**
 * Create a tenant email fallback dispatcher that prefers custom tenant `mail`
 * jobs when configured, and otherwise falls back cleanly to the platform
 * `"kind": "email"` transport with tenant-branded display name and `Reply-To`.
 */
export function createTenantPlatformEmailFallback(options: TenantPlatformEmailFallbackOptions): TenantPlatformEmailFallback {
  const hasTenantMailJobs = options.hasTenantMailJobs === true;
  const platformFrom = options.service?.from ?? options.platformFrom;
  const sender =
    options.outboundSender ??
    (options.service
      ? openMailSender(options.service, {
          ...(options.environment ? { environment: options.environment } : {}),
          ...(options.now ? { now: options.now } : {}),
        })
      : undefined);
  const hasPlatformEmail = Boolean((sender && platformFrom) || options.transport);
  const route = resolveTenantEmailRoute({ hasTenantMailJobs, hasPlatformEmail });

  const sendForTenant = async (request: TenantFallbackEmailRequest): Promise<TenantFallbackEmailDelivery> => {
    if (!isAddress(request.to)) {
      throw new EmailFailure('The recipient is not one address.', true);
    }
    const tenantName = request.tenantName ?? (await options.tenantNameFor?.(request.tenantId));
    const replyToRaw = request.replyTo ?? (await options.replyToForTenant?.(request.tenantId));
    const replyTo = replyToRaw?.trim() || undefined;
    if (replyTo !== undefined && !isAddress(replyTo)) {
      throw new EmailFailure('The Reply-To value is not one email address.', true);
    }

    if (hasTenantMailJobs && options.tenantMailSend) {
      await options.tenantMailSend({
        ...request,
        ...(tenantName ? { tenantName } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
      const fallbackFrom = platformFrom
        ? formatTenantFallbackFrom({ platformFrom, appName: options.appName, ...(tenantName ? { tenantName } : {}) })
        : undefined;
      return Object.freeze({
        route: 'tenant-mail',
        from: fallbackFrom?.formatted ?? options.appName,
        envelopeFrom: fallbackFrom?.envelopeFrom ?? '',
        ...(replyTo ? { replyTo } : {}),
      });
    }

    if (sender && platformFrom) {
      const branded = formatTenantFallbackFrom({
        platformFrom,
        appName: options.appName,
        ...(tenantName ? { tenantName } : {}),
      });
      const domain = branded.envelopeFrom.split('@')[1];
      const mail: OutboundMail = {
        from: branded.from,
        ...(replyTo ? { replyTo } : {}),
        to: [request.to],
        subject: request.subject,
        text: request.text,
        ...(request.html ? { html: request.html } : {}),
        messageId: `<${randomBytes(12).toString('hex')}@${domain}>`,
      };
      await sender.send(mail, branded.envelopeFrom);
      return Object.freeze({
        route: 'platform-fallback',
        from: branded.formatted,
        envelopeFrom: branded.envelopeFrom,
        ...(replyTo ? { replyTo } : {}),
      });
    }

    if (options.transport) {
      const branded = platformFrom
        ? formatTenantFallbackFrom({ platformFrom, appName: options.appName, ...(tenantName ? { tenantName } : {}) })
        : undefined;
      await options.transport.send({
        to: request.to,
        subject: request.subject,
        text: request.text,
        ...(request.html ? { html: request.html } : {}),
      });
      return Object.freeze({
        route: 'platform-fallback',
        from: branded?.formatted ?? options.appName,
        envelopeFrom: branded?.envelopeFrom ?? '',
        ...(replyTo ? { replyTo } : {}),
      });
    }

    throw new EmailFailure('No email transport is configured for this tenant App.', true);
  };

  return Object.freeze({
    route,
    sendForTenant,
    transportForTenant(tenantId: string, overrides?: Readonly<{ tenantName?: string; replyTo?: string }>): EmailTransport {
      return Object.freeze({
        name: options.service?.name ?? 'platform-email-fallback',
        async send(message: EmailMessage): Promise<void> {
          await sendForTenant({
            tenantId,
            ...(overrides?.tenantName ? { tenantName: overrides.tenantName } : {}),
            ...(overrides?.replyTo ? { replyTo: overrides.replyTo } : {}),
            to: message.to,
            subject: message.subject,
            text: message.text,
            ...(message.html ? { html: message.html } : {}),
          });
        },
      });
    },
  });
}
