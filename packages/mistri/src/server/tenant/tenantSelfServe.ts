/**
 * Opt-in PLG self-serve tenant onboarding (`policy.selfServe`), branded tenant
 * invitation email delivery, and lightweight tenant-host readiness probing.
 *
 * Extracted as a sibling module to keep `tenantAuthenticatedHttp.ts` safely
 * under the repository line cap while maintaining strict fail-closed validation.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isProxy } from 'node:util/types';
import { captureTenantData, denyTenant, tenantIdentifier, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { log } from '@mistriwork/engine/adapters/telemetry/trace.js';
import { renderPlatformEmailHtml, type EmailTransport } from '../email/email.js';
import type { TenantFallbackEmailDelivery, TenantPlatformEmailFallback } from './tenantPlatformEmail.js';

const DEFAULT_MAX_TENANTS_PER_ACCOUNT = 5;
const MAX_TENANTS_PER_ACCOUNT_CEILING = 100;

const RESERVED_TENANT_SLUGS = new Set([
  'admin',
  'api',
  'app',
  'auth',
  'default',
  'healthz',
  'login',
  'platform',
  'public',
  'readyz',
  'root',
  'system',
  'www',
]);

interface SelfServeTenantCreatedEvent {
  readonly tenantId: string;
  readonly name: string;
  readonly accountId: string;
  readonly founderRoles: readonly string[];
  readonly membershipId: string;
  readonly createdAt: string;
}

export interface TenantSelfServePolicy {
  readonly enabled: true;
  /** Roles granted to the founding user on the newly created tenant. */
  readonly founderRoles: readonly string[];
  /** Maximum tenants one account may self-create (default 5, max 100). */
  readonly maxTenantsPerAccount: number;
  /** Optional policy gate callback allowing custom eligibility checks. */
  readonly authorize?: (input: {
    readonly accountId: string;
    readonly email?: string;
    readonly tenantId: string;
    readonly name: string;
  }) => boolean | Promise<boolean>;
  /** Optional lifecycle hook invoked after tenant + founder membership creation. */
  readonly onCreated?: (event: SelfServeTenantCreatedEvent) => void | Promise<void>;
}

/** Validate and freeze a `policy.selfServe` declaration inside `defineAppTenantPolicy`. */
export function captureSelfServePolicy(input: unknown): TenantSelfServePolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input) || isProxy(input)) {
    denyTenant(new Error("The tenant policy's selfServe must be an object."));
  }
  const raw = input as Record<string, unknown>;
  const allowed = ['enabled', 'founderRoles', 'maxTenantsPerAccount', 'authorize', 'onCreated'];
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      denyTenant(new Error(`The tenant policy's selfServe takes no "${String(key)}".`));
    }
  }
  let authorize: TenantSelfServePolicy['authorize'];
  if (Object.hasOwn(raw, 'authorize') && raw.authorize !== undefined) {
    if (typeof raw.authorize !== 'function' || isProxy(raw.authorize)) {
      denyTenant(new Error("The tenant policy's selfServe.authorize must be a function."));
    }
    authorize = raw.authorize as TenantSelfServePolicy['authorize'];
  }
  let onCreated: TenantSelfServePolicy['onCreated'];
  if (Object.hasOwn(raw, 'onCreated') && raw.onCreated !== undefined) {
    if (typeof raw.onCreated !== 'function' || isProxy(raw.onCreated)) {
      denyTenant(new Error("The tenant policy's selfServe.onCreated must be a function."));
    }
    onCreated = raw.onCreated as TenantSelfServePolicy['onCreated'];
  }
  const data = captureTenantData({
    enabled: raw.enabled,
    founderRoles: raw.founderRoles,
    ...(raw.maxTenantsPerAccount !== undefined ? { maxTenantsPerAccount: raw.maxTenantsPerAccount } : {}),
  });
  tenantRecord(data, ['enabled', 'founderRoles', 'maxTenantsPerAccount']);
  if (data.enabled !== true) {
    denyTenant(new Error("The tenant policy's selfServe.enabled must be true when selfServe is declared."));
  }
  if (
    !Array.isArray(data.founderRoles) ||
    data.founderRoles.length < 1 ||
    data.founderRoles.length > 16 ||
    new Set(data.founderRoles).size !== data.founderRoles.length
  ) {
    return denyTenant(new Error("The tenant policy's selfServe.founderRoles must be a unique list of 1 to 16 role names."));
  }
  for (const role of data.founderRoles) tenantIdentifier(role);
  const max = data.maxTenantsPerAccount === undefined ? DEFAULT_MAX_TENANTS_PER_ACCOUNT : data.maxTenantsPerAccount;
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1 || max > MAX_TENANTS_PER_ACCOUNT_CEILING) {
    return denyTenant(
      new Error(`The tenant policy's selfServe.maxTenantsPerAccount must be an integer from 1 to ${MAX_TENANTS_PER_ACCOUNT_CEILING}.`),
    );
  }
  return Object.freeze({
    enabled: true as const,
    founderRoles: Object.freeze([...(data.founderRoles as string[])]),
    maxTenantsPerAccount: max,
    ...(authorize ? { authorize } : {}),
    ...(onCreated ? { onCreated } : {}),
  });
}

/** Normalize a workspace/organization name or explicit slug into a safe tenant ID. */
export function slugifyTenantId(raw: string): string | undefined {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  if (slug.length < 2 || !/^[a-z][a-z0-9-]*[a-z0-9]$/.test(slug) || RESERVED_TENANT_SLUGS.has(slug)) {
    return undefined;
  }
  return slug;
}

interface SelfServeOnboardingResult {
  readonly tenant: Readonly<{
    id: string;
    name: string;
    roles: readonly string[];
    membershipId: string;
    createdAt: string;
  }>;
}

interface SelfServeOnboardingError {
  readonly status: number;
  readonly code: string;
  readonly error: string;
}

interface SelfServeExecutorOptions {
  readonly appId: string;
  readonly policy: TenantSelfServePolicy | undefined;
  readonly countOwnedTenants: (accountId: string) => Promise<number>;
  readonly tenantExists: (tenantId: string) => Promise<boolean>;
  readonly createTenantAndFounder: (input: {
    readonly tenantId: string;
    readonly name: string;
    readonly accountId: string;
    readonly founderRoles: readonly string[];
  }) => Promise<{ readonly membershipId: string }>;
  readonly now?: () => number;
}

/**
 * Execute one self-serve tenant creation request fail-closed: validates name/slug,
 * per-account tenant cap, uniqueness, and optional `policy.authorize` callback,
 * then creates the tenant + founder membership and emits a structured audit log.
 */
export async function executeSelfServeTenantOnboarding(
  options: SelfServeExecutorOptions,
  input: Readonly<{ accountId: string; email?: string; name: unknown; tenantId?: unknown }>,
): Promise<SelfServeOnboardingResult | SelfServeOnboardingError> {
  const { policy } = options;
  if (!policy?.enabled) {
    return { status: 403, code: 'self_serve_disabled', error: 'Self-serve workspace creation is not enabled for this application.' };
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80 || /[\p{Cc}]/u.test(name)) {
    return { status: 400, code: 'invalid_tenant_name', error: 'Enter a workspace name of 1 to 80 characters.' };
  }
  const rawSlug = input.tenantId !== undefined ? (typeof input.tenantId === 'string' ? input.tenantId : '') : name;
  const tenantId = slugifyTenantId(rawSlug);
  if (!tenantId) {
    return {
      status: 400,
      code: 'invalid_tenant_id',
      error: 'Workspace identifier must be 2 to 63 lowercase letters, digits, or hyphens and cannot use a reserved name.',
    };
  }
  const owned = await options.countOwnedTenants(input.accountId);
  if (owned >= policy.maxTenantsPerAccount) {
    return {
      status: 409,
      code: 'tenant_limit_reached',
      error: `You can create at most ${policy.maxTenantsPerAccount} workspaces.`,
    };
  }
  if (await options.tenantExists(tenantId)) {
    return { status: 409, code: 'tenant_exists', error: `Workspace "${tenantId}" already exists. Choose another name.` };
  }
  if (policy.authorize) {
    let permitted = false;
    try {
      permitted =
        (await policy.authorize({ accountId: input.accountId, ...(input.email ? { email: input.email } : {}), tenantId, name })) === true;
    } catch {
      permitted = false;
    }
    if (!permitted) {
      return { status: 403, code: 'self_serve_denied', error: 'Your account is not eligible to create a workspace.' };
    }
  }
  const created = await options.createTenantAndFounder({
    tenantId,
    name,
    accountId: input.accountId,
    founderRoles: policy.founderRoles,
  });
  const createdAt = new Date((options.now ?? Date.now)()).toISOString();
  const event: SelfServeTenantCreatedEvent = Object.freeze({
    tenantId,
    name,
    accountId: input.accountId,
    founderRoles: policy.founderRoles,
    membershipId: created.membershipId,
    createdAt,
  });
  log('info', 'tenant', 'tenant.self_serve.created', {
    attributes: { 'app.id': options.appId, 'tenant.id': tenantId },
  });
  if (policy.onCreated) {
    await Promise.resolve(policy.onCreated(event)).catch(() => {});
  }
  return Object.freeze({
    tenant: Object.freeze({
      id: tenantId,
      name,
      roles: policy.founderRoles,
      membershipId: created.membershipId,
      createdAt,
    }),
  });
}

function readJsonSmall(req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Record<string, unknown> | undefined) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        req.resume();
        finish(undefined);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown;
        finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined);
      } catch {
        finish(undefined);
      }
    };
    const onError = () => finish(undefined);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/** HTTP handler for `POST /api/tenants/self-serve` with same-origin CSRF protection. */
export function createSelfServeTenantHandler(
  options: SelfServeExecutorOptions & {
    readonly trustedOrigins: readonly string[];
    readonly caller: (req: IncomingMessage) => Promise<{ readonly accountId: string; readonly email?: string } | null>;
  },
) {
  const origins = new Set(options.trustedOrigins.map((o) => new URL(o).origin));
  const reply = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': String(Buffer.byteLength(text)),
    });
    res.end(text);
  };
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return reply(res, 405, { code: 'method_not_allowed', error: 'Use POST to create a workspace.' });
    }
    const origin = req.headers.origin;
    if (req.headers['sec-fetch-site'] === 'cross-site' || typeof origin !== 'string' || !origins.has(origin)) {
      return reply(res, 403, { code: 'forbidden', error: 'Workspace creation requests must come from this application.' });
    }
    const caller = await options.caller(req);
    if (!caller) {
      return reply(res, 401, { code: 'unauthenticated', error: 'Sign in to create a workspace.' });
    }
    const body = await readJsonSmall(req);
    if (!body) {
      return reply(res, 400, { code: 'invalid_json', error: 'Request body must be a JSON object.' });
    }
    const result = await executeSelfServeTenantOnboarding(options, {
      accountId: caller.accountId,
      ...(caller.email ? { email: caller.email } : {}),
      name: body.name,
      ...(body.tenantId !== undefined ? { tenantId: body.tenantId } : {}),
    });
    if ('error' in result) return reply(res, result.status, result);
    return reply(res, 201, result);
  };
}

/**
 * Send a branded tenant invitation email via a `TenantPlatformEmailFallback`
 * (using `"<Tenant Name> via <App Name>" <platform-from>` + optional `Reply-To`
 * while keeping platform SPF/DKIM envelope alignment) or any configured
 * `EmailTransport` (SMTP, Resend, Postmark, or AWS SES v2), with both
 * accessible plain-text fallback and XSS-safe HTML template.
 */
export async function sendTenantInvitationEmail(
  transport: Pick<EmailTransport, 'send'> | TenantPlatformEmailFallback,
  input: Readonly<{
    to: string;
    appName: string;
    tenantName: string;
    inviteUrl: string;
    tenantId?: string;
    replyTo?: string;
    inviterName?: string;
    roles?: readonly string[];
    expiresHours?: number;
  }>,
): Promise<TenantFallbackEmailDelivery | void> {
  const subject = `You're invited to join ${input.tenantName} on ${input.appName}`;
  const who = input.inviterName ? `${input.inviterName} invited you` : 'You have been invited';
  const roleLine = input.roles?.length ? ` as ${input.roles.join(', ')}` : '';
  const expiryLine = input.expiresHours ? ` This invitation expires in ${input.expiresHours} hours.` : '';
  const body = `${who} to join ${input.tenantName} on ${input.appName}${roleLine}.${expiryLine}`;
  const text = `${body}\n\nAccept your invitation:\n${input.inviteUrl}\n\nIf you did not expect this invitation, you can ignore this email.`;
  const html = renderPlatformEmailHtml({
    brand: input.appName,
    heading: `Join ${input.tenantName}`,
    text: body,
    actionLabel: 'Accept invitation',
    actionUrl: input.inviteUrl,
    footer: 'If you did not expect this invitation, you can safely ignore this email.',
  });
  if ('sendForTenant' in transport) {
    return transport.sendForTenant({
      tenantId: input.tenantId ?? input.tenantName,
      tenantName: input.tenantName,
      to: input.to,
      subject,
      text,
      html,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    });
  }
  await transport.send({ to: input.to, subject, text, html });
}

/**
 * Send a tenant-branded email verification code or link via platform email
 * fallback or any configured `EmailTransport`.
 */
export async function sendTenantVerificationEmail(
  transport: Pick<EmailTransport, 'send'> | TenantPlatformEmailFallback,
  input: Readonly<{
    to: string;
    appName: string;
    tenantName: string;
    tenantId?: string;
    code?: string;
    verifyUrl?: string;
    replyTo?: string;
    expiresMinutes?: number;
  }>,
): Promise<TenantFallbackEmailDelivery | void> {
  const expiryLine = input.expiresMinutes ? ` It expires in ${input.expiresMinutes} minutes.` : '';
  const subject = input.code
    ? `${input.tenantName} (${input.appName}): your verification code is ${input.code}`
    : `Verify your email for ${input.tenantName} on ${input.appName}`;
  const body = input.code
    ? `Your verification code for ${input.tenantName} on ${input.appName} is ${input.code}.${expiryLine}`
    : `Confirm your email address for ${input.tenantName} on ${input.appName}.${expiryLine}`;
  const text = input.verifyUrl
    ? `${body}\n\nVerify your email:\n${input.verifyUrl}\n\nIf you did not request this, you can ignore this email.`
    : `${body}\n\nIf you did not request this, you can ignore this email.`;
  const html = renderPlatformEmailHtml({
    brand: `${input.tenantName} via ${input.appName}`,
    heading: 'Verify your email',
    text: body,
    ...(input.verifyUrl ? { actionLabel: 'Verify email', actionUrl: input.verifyUrl } : {}),
    footer: 'If you did not request this, you can safely ignore this email.',
  });
  if ('sendForTenant' in transport) {
    return transport.sendForTenant({
      tenantId: input.tenantId ?? input.tenantName,
      tenantName: input.tenantName,
      to: input.to,
      subject,
      text,
      html,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    });
  }
  await transport.send({ to: input.to, subject, text, html });
}

interface TenantReadinessCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

/**
 * Lightweight O(1) tenant-host `/readyz` evaluator: aggregates writer health,
 * warmup settlement, job host readiness, and optional dependency probes without
 * per-tenant fan-out.
 */
export function evaluateTenantHostReadiness(checks: readonly TenantReadinessCheck[]): Readonly<{
  ok: boolean;
  status: 200 | 503;
  checks: readonly TenantReadinessCheck[];
}> {
  const frozen = Object.freeze(checks.map((c) => Object.freeze({ ...c })));
  const ok = frozen.every((c) => c.ok);
  return Object.freeze({ ok, status: ok ? (200 as const) : (503 as const), checks: frozen });
}
