/**
 * Platform-realm and support-realm lease execution runners extracted from
 * `tenantContexts.ts`.
 */
import type { TenantContextAssertion, TenantContextReply } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import { BusinessCommandExecutionError } from '../commands/businessCommandExecution.js';
import { captureTenantCommandExecution, type TenantCommandExecutionOptions } from './tenantCommands.js';
import { bindPlatformDeploymentContext, type TenantDeployment } from './tenantDeployment.js';
import { captureTenantData, denyTenant, denyTenantFor, recordRefusalCause } from '@mistriwork/engine/server/evidence.js';
import { parseTenantSelector } from './tenantMembership.js';
import type { PlatformMembershipEvidence } from './tenantPlatform.js';
import type { PlatformReadContext } from './tenantPlatformReadRuntime.js';
import { TenantWriteFailure } from './tenantWriteSource.js';
import { refusedFields } from './tenantWriteKindContract.js';
import { tenantInvocationGuard, tenantInvocationHeadless } from './tenantInvocation.js';
import {
  markSupportRefusal,
  TenantSupportActive,
  TenantSupportUnavailable,
  type SupportAdmission,
  type SupportMembershipEvidence,
} from './tenantSupportLease.js';
import type { SupportReadContext } from './tenantSupportReadRuntime.js';
import { platformAnswerProvenByCommit, platformAnswerProvenByFence } from './tenantPlatformCommands.js';
import {
  assertion,
  leaseFailures,
  lostContexts,
  tenantLeaseFailureCode,
  tenantOf,
  TenantLeaseError,
  type Lease,
  type LeaseCode,
  type LeaseWindow,
  type Principal,
  type Tab,
  type TenantContextResult,
} from './tenantContextModel.js';

export function createTenantContextRealmRunners<Request>(deps: {
  readonly deployment: TenantDeployment<Request>;
  readonly supportHolds: SupportAdmission<Request>['holds'] | undefined;
  readonly tabs: ReadonlyMap<string, Tab>;
  readonly resolveTabForAssertion: (expected: TenantContextAssertion) => Promise<Tab | undefined>;
  readonly tracked: <T>(run: () => Promise<T>) => Promise<T>;
  readonly onSupport: (tab: Tab | undefined, expectedContext: string) => boolean;
  readonly session: (request: Request) => Promise<VerifiedSessionInstance>;
  readonly belongs: (tab: Tab, proof: VerifiedSessionInstance) => void;
  readonly generation: (tab: Tab, lease: Lease, principal?: Principal) => number;
  readonly live: (tab: Tab, lease: Lease, window?: LeaseWindow, principal?: Principal) => void;
  readonly reply: (tab: Tab, lease: Lease, window?: LeaseWindow) => TenantContextReply;
}) {
  const { deployment, supportHolds, tabs, resolveTabForAssertion, tracked, onSupport, session, belongs, generation, live, reply } = deps;

  /** The platform lease's one family: a read, with the same revision, lifetime,
   * session bracketing and fresh final evidence as a tenant's read. */
  const readPlatform = <T>(
    request: Request,
    inputAssertion: TenantContextAssertion,
    run: (context: PlatformReadContext, lease: TenantContextReply) => T | Promise<T>,
  ): Promise<TenantContextResult<T>> => {
    let leaseProblem: LeaseCode | undefined;
    return tracked(async () => {
      const expected = assertion(inputAssertion);
      const tab = await resolveTabForAssertion(expected),
        lease = tab?.lease;
      if (onSupport(tab, expected.expectedContext)) throw new TenantSupportUnavailable();
      if (!tab || !lease || lease.realm !== 'platform' || expected.expectedContext !== lease.token) return denyTenant();
      const window = lease.window,
        matchingRevision = expected.expectedRevision === window.revision;
      const current = (principal?: PlatformMembershipEvidence) => {
        try {
          live(tab, lease, window, principal);
        } catch (error) {
          leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
          throw error;
        }
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        const proof = await session(request);
        belongs(tab, proof);
        generation(tab, lease);
        if (!matchingRevision) throw new TenantLeaseError('tenant_lease_stale');
        current();
        if (proof.expiresAt < window.expiresAt) return denyTenant();
        const guard = tenantInvocationGuard<PlatformMembershipEvidence>(
          (member) => current(member),
          async (member) => {
            const verified = await session(request);
            belongs(tab, verified);
            current(member);
            if (verified.expiresAt < window.expiresAt) return denyTenant();
          },
        );
        const value = captureTenantData(
          await deployment.withPlatformContext(request, (context) => run(context, reply(tab, lease, window)), guard),
        );
        const released = await session(request);
        belongs(tab, released);
        current();
        if (released.expiresAt < window.expiresAt) return denyTenant();
        // Nothing more is asked of the source: the runtime's release fence ran
        // this lease's own guard (this session, the generation, `same`
        // evidence) and then observed the membership in a fresh snapshot,
        // after its last read, as a tenant's read does. Observing it once more
        // in a snapshot of its own would only repeat both.
        current();
        return captureTenantData({ context: reply(tab, lease, window), value });
      } finally {
        lease.pending.delete(held);
        finish();
      }
    }).catch((error) => {
      if (error instanceof TenantSupportUnavailable) throw error;
      leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
      if (leaseProblem) throw new TenantLeaseError(leaseProblem);
      // Classified as a tenant's read is (above): a database that could not answer is a 503, not a denial.
      return denyTenantFor(error);
    });
  };

  /** A support session's one family: a read inside the dealer it entered, with
   * the same revision, lifetime, session bracketing and fresh final evidence as
   * a tenant's read. It runs on the support owner's own evidence, which this
   * family never mints — the fence that admitted the session is the support row
   * itself. The session may look; nothing here acts, and the caller ledgers the
   * read before it releases a body. */
  const readSupport = <T>(
    request: Request,
    inputSelectors: readonly string[],
    inputAssertion: TenantContextAssertion,
    run: (context: SupportReadContext) => T | Promise<T>,
  ): Promise<TenantContextResult<T>> => {
    let leaseProblem: LeaseCode | undefined;
    return tracked(async () => {
      const selectors = captureTenantData(inputSelectors),
        selected = parseTenantSelector(selectors);
      const expected = assertion(inputAssertion);
      const tab = tabs.get(expected.tabId),
        lease = tab?.lease;
      // The named dealer must be the one this session entered: a support lease
      // reads that tenant's rows and no other's.
      if (!tab || !lease || lease.realm !== 'support' || expected.expectedContext !== lease.token || selected !== tenantOf(lease))
        return denyTenant();
      const principal = lease.principal as SupportMembershipEvidence;
      const window = lease.window,
        matchingRevision = expected.expectedRevision === window.revision;
      const current = (member?: SupportMembershipEvidence) => {
        try {
          live(tab, lease, window, member);
        } catch (error) {
          leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
          throw error;
        }
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        const proof = await session(request);
        belongs(tab, proof);
        generation(tab, lease);
        if (!matchingRevision) throw new TenantLeaseError('tenant_lease_stale');
        current();
        if (proof.expiresAt < window.expiresAt) return denyTenant();
        const guard = tenantInvocationGuard<SupportMembershipEvidence>(
          (member) => current(member),
          async (member) => {
            const verified = await session(request);
            belongs(tab, verified);
            current(member);
            if (verified.expiresAt < window.expiresAt) return denyTenant();
          },
        );
        const value = captureTenantData(await deployment.withSupportContext(request, principal, run, guard));
        const released = await session(request);
        belongs(tab, released);
        current();
        if (released.expiresAt < window.expiresAt) return denyTenant();
        // Nothing more is asked of the source: the support read runtime's
        // release fence ran this lease's own guard and observed the support
        // lease in a fresh snapshot after its last read, as tenant and platform
        // reads do.
        current();
        return captureTenantData({ context: reply(tab, lease, window), value });
      } finally {
        lease.pending.delete(held);
        finish();
      }
    }).catch((error) => {
      leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
      if (leaseProblem) throw new TenantLeaseError(leaseProblem);
      // Its runtime classifies (tenantSupportReadRuntime.ts); flattened here, a busy database still read as a denial.
      return denyTenantFor(error);
    });
  };

  /** A command or a generic edit on this tab's platform lease: a read's
   * revision, lifetime and session bracketing, with a command's option capture
   * and failure classes, or a write's as a tenant's are. */
  const commandPlatform = <T>(
    family: 'availability' | 'prepare' | 'execute' | 'status' | 'write' | 'preview',
    request: Request,
    inputAssertion: TenantContextAssertion,
    input: unknown,
    run: (
      bound: ReturnType<typeof bindPlatformDeploymentContext<Request>>,
      captured: unknown,
      options?: TenantCommandExecutionOptions,
    ) => Promise<T>,
    options?: TenantCommandExecutionOptions,
  ): Promise<TenantContextResult<T>> => {
    const editing = family === 'write' || family === 'preview';
    let leaseProblem: LeaseCode | undefined,
      invalidInput = false,
      entered = false,
      lost = false,
      completed = false,
      commandOptions: ReturnType<typeof captureTenantCommandExecution> | undefined;
    return tracked(async () => {
      let captured: unknown;
      try {
        captured = captureTenantData(input);
        if (!editing) commandOptions = captureTenantCommandExecution(options ?? {});
      } catch (error) {
        invalidInput = true;
        throw error;
      }
      const expected = assertion(inputAssertion);
      const tab = await resolveTabForAssertion(expected),
        lease = tab?.lease;
      // Platform commands and edits never run under support, not even later.
      if (onSupport(tab, expected.expectedContext)) throw new TenantSupportUnavailable();
      if (!tab || !lease || lease.realm !== 'platform' || expected.expectedContext !== lease.token) {
        lost = true;
        return denyTenant();
      }
      const window = lease.window,
        matchingRevision = expected.expectedRevision === window.revision;
      const current = (principal?: PlatformMembershipEvidence) => {
        try {
          live(tab, lease, window, principal);
        } catch (error) {
          leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
          throw error;
        }
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        const proof = await session(request);
        belongs(tab, proof);
        generation(tab, lease);
        if (!matchingRevision) throw new TenantLeaseError('tenant_lease_stale');
        current();
        if (proof.expiresAt < window.expiresAt) return denyTenant();
        // The tab check above is not enough: a live support session anywhere on
        // this account refuses the platform realm's commands, so an operator
        // inside a dealer cannot act as the platform in another tab at the same
        // time. The owner's answer fails closed, and it is asked only once a
        // genuine platform lease and login have been proved, so an unauthorized
        // caller never reaches its transaction.
        // A generic edit is held the same way: it acts as the platform too.
        // Availability is not asked: it acts on nothing, and the command it
        // advises on meets this refusal when it runs. The answer is a writer
        // transaction of its own, which put forty-odd statements and the one
        // writer in front of every record a lender opened.
        if (family !== 'availability' && supportHolds && (await supportHolds(request))) throw new TenantSupportActive();
        current();
        const guard = tenantInvocationGuard<PlatformMembershipEvidence>(
          (member) => current(member),
          async (member) => {
            const verified = await session(request);
            belongs(tab, verified);
            current(member);
            if (verified.expiresAt < window.expiresAt) return denyTenant();
          },
        );
        const bound = bindPlatformDeploymentContext(deployment, guard);
        entered = true;
        const value = captureTenantData(await run(bound, captured, commandOptions?.options));
        completed = true;
        const released = await session(request);
        belongs(tab, released);
        current();
        if (released.expiresAt < window.expiresAt) return denyTenant();
        if (!platformAnswerProvenByCommit(request) && !(family === 'availability' && platformAnswerProvenByFence(request)))
          await deployment.withPlatformContext(request, () => undefined, tenantInvocationHeadless(guard));
        current();
        return captureTenantData({ context: reply(tab, lease, window), value });
      } finally {
        lease.pending.delete(held);
        finish();
      }
    })
      .catch((error) => {
        leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
        const supported = error instanceof TenantSupportUnavailable;
        if (editing) {
          // A write's classes, as a tenant's write says them (execute above).
          const outcome =
            (completed && family === 'write') || (error instanceof TenantWriteFailure && error.outcome === 'unknown')
              ? 'unknown'
              : 'not_applied';
          const refused = recordRefusalCause(
            new TenantWriteFailure(outcome, outcome === 'not_applied' ? refusedFields(error) : undefined),
            error,
          );
          if (leaseProblem) leaseFailures.set(refused, leaseProblem);
          if (lost && !entered) lostContexts.add(refused);
          if (supported) markSupportRefusal(refused, error as TenantSupportUnavailable);
          throw refused;
        }
        const failure =
          error instanceof BusinessCommandExecutionError
            ? error
            : new BusinessCommandExecutionError(
                invalidInput ? 'invalid_input' : 'forbidden',
                // Refused at the door, as a tenant's command is (execute above): nothing ran.
                family !== 'prepare' &&
                  family !== 'availability' &&
                  !supported &&
                  !(!entered && (leaseProblem || lost) && family !== 'status')
                  ? 'unknown'
                  : 'not_applied',
              );
        if (leaseProblem) leaseFailures.set(failure, leaseProblem);
        if (lost && !entered) lostContexts.add(failure);
        if (supported) markSupportRefusal(failure, error as TenantSupportUnavailable);
        throw failure;
      })
      .finally(() => commandOptions?.close());
  };

  return { readPlatform, readSupport, commandPlatform };
}
