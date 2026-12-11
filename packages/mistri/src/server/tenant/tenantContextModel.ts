/**
 * Shared types, error classes, refusal helpers, and evidence/target validators
 * for per-tab tenant context leases (`tenantContexts.ts`).
 */
import { isPromise } from 'node:util/types';
import type { TenantContextAssertion, TenantContextReply } from '../../shared/tenantContext.js';
import { BusinessCommandExecutionError } from '../commands/businessCommandExecution.js';
import {
  captureTenantData,
  denyTenant,
  denyTenantFor,
  TenantContextError,
  tenantIdentifier,
  tenantRecord,
} from '@mistriwork/engine/server/evidence.js';
import { parseTenantSelector, type TenantMembershipEvidence } from './tenantMembership.js';
import { PLATFORM_TENANT_ID, type PlatformMembershipEvidence } from './tenantPlatform.js';
import { TenantWriteFailure } from './tenantWriteSource.js';
import type { SupportMembershipEvidence, SupportTarget } from './tenantSupportLease.js';

/** A tab holds one lease: a tenant's, the platform realm's, or a support
 * session's inside one dealer. A support lease reads that dealer's rows through
 * its own read family, every read ledgered before a body is released; it acts
 * on nothing, so every other family refuses it with TenantSupportUnavailable,
 * and it never switches, renews or nests; its owner opens, resumes and ends it. */
export type Principal = TenantMembershipEvidence | PlatformMembershipEvidence | SupportMembershipEvidence;
export type Target = { readonly realm: 'tenant'; readonly selectors: readonly string[] } | { readonly realm: 'platform' } | SupportTarget;

export interface TenantContextResult<T> {
  readonly context: TenantContextReply;
  readonly value: T;
}

export interface LeaseWindow {
  readonly revision: number;
  readonly expiresAt: number;
}

export interface Lease {
  readonly token: string;
  readonly realm: 'tenant' | 'platform' | 'support';
  readonly principal: Principal;
  window: LeaseWindow;
  receipt?: { readonly expectedRevision: number; readonly window: LeaseWindow };
  active: boolean;
  readonly pending: Set<Promise<void>>;
}

export interface Tab {
  readonly id: string;
  readonly accountId: string;
  readonly sessionId: string;
  sessionExpiresAt: number;
  expiresAt: number;
  lease?: Lease;
  switching?: Promise<void>;
  /** Let go by its page (pagehide): kept only RELEASE_GRACE, for the same tab's next page to resume. */
  released?: boolean;
}

/* How long a released context waits for its tab's next page: a reload, or a
   link followed in the same tab, resumes it rather than opening another. */
export const RELEASE_GRACE = 15_000;
export const MOST_RELEASE_GRACE = 60_000;

export type LeaseCode = 'tenant_lease_stale' | 'tenant_lease_expired';

export class TenantLeaseError extends TenantContextError {
  constructor(override readonly code: LeaseCode) {
    super();
    this.name = 'TenantLeaseError';
    this.message = 'The selected tenant lease must be renewed before continuing.';
  }
}

/**
 * Every one of an account's contexts is in use, a request in flight on each,
 * so none could be let go for a new page. Its own code and sentence, not the
 * opaque denial: it says nothing about the caller's authority, only that the
 * account is busy, and the operator hears it (tenantHttp.ts reports it).
 */
export class TenantContextsBusy extends TenantContextError {
  override readonly code: string = 'too_many_contexts';
  constructor() {
    super();
    this.name = 'TenantContextsBusy';
    this.message = 'Every tenant context this account holds is busy. Finish or close another tab, then try again.';
  }
}

export const leaseFailures = new WeakMap<Error, LeaseCode>();
/* A command or write refused because this server holds no such context — a restart forgot it — before anything ran.
   Without the mark it answered as a denial of the person's role (403 forbidden), and the page said so; a read refused
   the same way already answers tenant_context_unavailable, so the mark tells the caller nothing a read does not. */
export const lostContexts = new WeakSet<Error>();

/** A command's or write's refusal that names a context this server does not hold, refused before anything ran. */
function tenantContextLost(error: unknown): boolean {
  return error instanceof Error && lostContexts.has(error);
}

/** A write refused before it ran: its refusal, its outcome, and what a delete or a revert says it did not do. */
export function refusedWriteBody(path: string, refusal: { readonly code: string; readonly message: string }, outcome: string) {
  const side = path === '/api/delete' ? { deleted: false } : path === '/api/revert' ? { reverted: false } : {};
  return { error: refusal.message, code: refusal.code, outcome, ...side };
}

/** A write or renewal whose context this server no longer holds (a restart forgot it) and that ran nothing: refused as the
 * context, never as the person's role, so the page can enter again (while retired login instances still lock). */
export function lostContext(
  error: unknown,
  path: string,
): ReturnType<typeof refusedWriteBody> | { error: string; code: string; lost: true } | undefined {
  if (!tenantContextLost(error)) return undefined;
  if (path.endsWith('/renew') && error instanceof TenantContextError) return { error: error.message, code: error.code, lost: true };
  return error instanceof BusinessCommandExecutionError || error instanceof TenantWriteFailure
    ? refusedWriteBody(path, new TenantContextError(), error.outcome)
    : undefined;
}

/** Preserve the operation family's outcome/class while exposing only a safe
 * lease category. Never infer it from a provider's arbitrary error properties. */
export function tenantLeaseFailureCode(error: unknown): LeaseCode | undefined {
  return error instanceof TenantLeaseError ? error.code : error instanceof Error ? leaseFailures.get(error) : undefined;
}

export function token(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) denyTenant();
}

const platformEvidence = (value: Principal): value is PlatformMembershipEvidence =>
  (value as PlatformMembershipEvidence).realm === 'platform';
const supportEvidence = (value: Principal): value is SupportMembershipEvidence => (value as SupportMembershipEvidence).realm === 'support';

/** The same admission, in the same realm: evidence of two realms never matches. */
export function same(a: Principal, b: Principal): boolean {
  const common =
    a.appId === b.appId &&
    a.accountId === b.accountId &&
    a.source.id === b.source.id &&
    a.source.connection === b.source.connection &&
    a.deployment === b.deployment &&
    a.membershipId === b.membershipId &&
    a.membershipVersion === b.membershipVersion &&
    a.roles.length === b.roles.length &&
    a.roles.every((role) => b.roles.includes(role));
  if (supportEvidence(a) || supportEvidence(b)) {
    return (
      supportEvidence(a) &&
      supportEvidence(b) &&
      common &&
      a.tenantId === b.tenantId &&
      a.supportId === b.supportId &&
      a.tenantVersion === b.tenantVersion &&
      a.parentId === b.parentId &&
      a.parentVersion === b.parentVersion &&
      a.platformVersion === b.platformVersion &&
      a.validUntil === b.validUntil
    );
  }
  if (platformEvidence(a) || platformEvidence(b)) {
    return platformEvidence(a) && platformEvidence(b) && common && a.platformVersion === b.platformVersion;
  }
  return common && a.tenantId === b.tenantId && a.tenantVersion === b.tenantVersion;
}

export function delivered<T>(value: T | Promise<T>): T | Promise<T> {
  return isPromise(value)
    ? (Promise.prototype.then.call(
        value,
        (value: T) => captureTenantData(value),
        // A verifier whose store did not answer refuses as unavailable (503); this kept only that it refused (403).
        (error: unknown) => denyTenantFor(error),
      ) as Promise<T>)
    : captureTenantData(value);
}

export function assertion(input: TenantContextAssertion): TenantContextAssertion {
  const value = captureTenantData(input);
  tenantRecord(value, ['tabId', 'expectedContext', 'expectedRevision']);
  token(value.tabId);
  token(value.expectedContext);
  if (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1) return denyTenant();
  return value;
}

/** Capture a target before any wait: a tenant by its one canonical selector, or the platform realm. */
export function captureTarget(target: Target): Target {
  if (target.realm === 'platform') return { realm: 'platform' };
  if (target.realm === 'support') {
    const value = captureTenantData(target);
    tenantRecord(value, ['realm', 'tenantId', 'supportId']);
    tenantIdentifier(value.supportId, 1024);
    return { realm: 'support', tenantId: parseTenantSelector([value.tenantId as string]), supportId: value.supportId };
  }
  const selectors = captureTenantData(target.selectors);
  parseTenantSelector(selectors);
  return { realm: 'tenant', selectors };
}

/** The tenant a lease names: its own, the dealer a support session is inside,
 * or the platform realm's reserved `@platform`. */
export const tenantOf = (lease: Lease): string =>
  lease.realm === 'platform' ? PLATFORM_TENANT_ID : (lease.principal as TenantMembershipEvidence | SupportMembershipEvidence).tenantId;

export const targetOf = (lease: Lease): Target =>
  lease.realm === 'platform'
    ? { realm: 'platform' }
    : lease.realm === 'support'
      ? {
          realm: 'support',
          tenantId: (lease.principal as SupportMembershipEvidence).tenantId,
          supportId: (lease.principal as SupportMembershipEvidence).supportId,
        }
      : { realm: 'tenant', selectors: [(lease.principal as TenantMembershipEvidence).tenantId] };
