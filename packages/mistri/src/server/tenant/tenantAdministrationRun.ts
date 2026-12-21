/**
 * Transactional execution and receipt-replay runner for tenant administration
 * mutations (`execute`, `status`, and `openTenant` claims), plus historical
 * change-image validation (`captureChange`). Split from `tenantAdministration.ts`
 * so session/store lifecycle and read/directory surfaces stay separate from the
 * mutation state machine.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { isPromise } from 'node:util/types';
import { TransactionOutcomeUnknown } from '@mistriwork/engine/adapters/adapter.js';
import { isPoolBusy } from '@mistriwork/engine/adapters/poolMetrics.js';
import { captureTenantData, denyTenant, tenantIdentifier, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import type {
  AdministrationChange,
  AdministrationMembershipImage as MembershipImage,
  AdministrationResult,
  AdministrationSession,
  AdministrationState,
  AdministrationTenantImage as TenantImage,
} from '../../shared/tenantAdministration.js';
import { PLATFORM_TENANT_ID } from '../../shared/tenantContext.js';
import { SUPPORT_OPENING_AGE_MS } from '../../shared/tenantSupport.js';
import type { captureAppAuthRuntime, captureNativeSignInAge, VerifiedSessionInstance } from '../auth/auth.js';
import type { AdministrationRequest } from './tenantAdministration.js';
import { count, exact, next, stateImage } from './tenantAdministrationImages.js';
import type { StoredAdministrationReceipt } from './tenantAdministrationJournal.js';
import {
  administrationFingerprint,
  administrationGrant,
  assertAdministrationRoles,
  assertDelegatedTerms,
  captureAdministrationIntent,
  hasRoleRules,
  operatorGrant,
  operatorPrincipal,
  type AdministrationIntent,
  type AdministrationPolicy,
} from './tenantAdministrationModel.js';
import type { AdministrationStore, StoreSession } from './tenantAdministrationStores.js';
import * as assistantSwitches from './tenantAssistantSwitch.js';
import { copyTenant, planImport } from './tenantCloneEngine.js';
import type { TenantClonePlan } from './tenantClonePlan.js';
import { captureInvitationChange } from './tenantInvitationChange.js';
import { TenantOpenKeyConflict, type OpeningClaim } from './tenantOpening.js';
import { assertSandboxStore, sandboxRows, type SandboxSession } from './tenantSandboxStore.js';
import type { TenantStoreBinding } from './tenantStore.js';

export const sameRoles = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((role) => b.includes(role));

/** Stored JSON is not authority. Validate both historical images against the
 * exact operation before releasing them under today's operator role ceiling. */
function captureChange(input: unknown, intent: AdministrationIntent, ceiling: readonly string[]): AdministrationChange {
  const value = captureTenantData(input);
  exact(value, ['operation', 'before', 'after'], ['invitation', 'clone', 'import']);
  if (value.operation !== intent.operation) return denyTenant();
  stateImage(value.after);
  const after = value.after;
  if (after.tenant.tenantId !== intent.tenantId) return denyTenant();
  // Only the switch's own change carries the switch.
  if (intent.operation !== 'setTenantAssistant' && (after.assistant || (value.before as AdministrationState | null)?.assistant))
    return denyTenant();
  if (intent.operation !== 'setTenantDecisions' && (after.decisions || (value.before as AdministrationState | null)?.decisions))
    return denyTenant();
  // A clone's and an import's own account of what they did, and nobody else's.
  if (
    Object.hasOwn(value, 'clone') !== (intent.operation === 'cloneTenant') ||
    Object.hasOwn(value, 'import') !== (intent.operation === 'importTenant')
  )
    return denyTenant();
  if (intent.operation === 'cloneTenant') {
    if (value.before !== null || after.tenant.status !== 'active' || after.tenant.version !== '1') return denyTenant();
    exact(value.clone, ['sourceTenantId', 'samples', 'rows']);
    const clone = value.clone;
    count(clone.rows);
    if (clone.sourceTenantId !== intent.sourceTenantId || clone.samples !== intent.samples) return denyTenant();
    // A delegate who clones is a member of its copy, as of its own tenant: active, new.
    if (after.membership && (after.membership.status !== 'active' || after.membership.version !== '1')) return denyTenant();
    return value as unknown as AdministrationChange;
  }
  if (intent.operation === 'importTenant') {
    stateImage(value.before);
    const before = value.before;
    // The import writes the tenant's records, never its row: an open tab's lease there stays.
    if (
      before.membership ||
      after.membership ||
      before.tenant.tenantId !== intent.tenantId ||
      before.tenant.version !== intent.expectedTenantVersion ||
      before.tenant.status !== 'active' ||
      !isDeepStrictEqual(before.tenant, after.tenant)
    )
      return denyTenant();
    exact(value.import, ['sandboxTenantId', 'inserted', 'updated', 'deleted']);
    const imported = value.import;
    for (const counted of [imported.inserted, imported.updated, imported.deleted]) count(counted);
    if (imported.sandboxTenantId !== intent.sandboxTenantId) return denyTenant();
    return value as unknown as AdministrationChange;
  }
  if (intent.operation === 'createTenant') {
    if (value.before !== null || after.membership || after.tenant.status !== 'active' || after.tenant.version !== '1') return denyTenant();
  } else {
    stateImage(value.before);
    const before = value.before;
    if (before.tenant.tenantId !== intent.tenantId || before.tenant.version !== intent.expectedTenantVersion) return denyTenant();
    if (intent.operation === 'setTenantAssistant') {
      /* The tenant row is read and locked, not written: a new version would end every open tab's lease there. */
      if (
        before.membership ||
        after.membership ||
        !before.assistant ||
        !after.assistant ||
        before.tenant.status === 'closed' ||
        after.tenant.status !== before.tenant.status ||
        after.tenant.version !== before.tenant.version ||
        after.assistant.enabled !== intent.enabled ||
        after.assistant.consent !== intent.consent ||
        (intent.enabled && before.tenant.status !== 'active')
      )
        return denyTenant();
    } else if (intent.operation === 'setTenantDecisions') {
      // As the assistant's: the tenant row is read and locked, not written.
      if (
        before.membership ||
        after.membership ||
        !before.decisions ||
        !after.decisions ||
        before.decisions.provider !== intent.provider ||
        after.decisions.provider !== intent.provider ||
        before.tenant.status === 'closed' ||
        after.tenant.status !== before.tenant.status ||
        after.tenant.version !== before.tenant.version ||
        after.decisions.enabled !== intent.enabled ||
        after.decisions.consent !== intent.consent ||
        (intent.enabled && before.tenant.status !== 'active')
      )
        return denyTenant();
    } else if (intent.operation === 'setTenantStatus') {
      if (
        before.membership ||
        after.membership ||
        before.tenant.status === 'closed' ||
        after.tenant.status !== intent.status ||
        after.tenant.version !== next(before.tenant.version)
      )
        return denyTenant();
    } else {
      if (after.tenant.version !== before.tenant.version || after.tenant.status !== before.tenant.status || !after.membership)
        return denyTenant();
      const member = after.membership;
      if (member.roles.some((role) => !ceiling.includes(role))) return denyTenant();
      if (intent.operation === 'grantMembership') {
        if (
          before.membership ||
          before.tenant.status !== 'active' ||
          member.status !== 'active' ||
          member.version !== '1' ||
          member.accountId !== intent.accountId ||
          !sameRoles(member.roles, intent.roles) ||
          member.validUntil !== intent.validUntil
        )
          return denyTenant();
      } else {
        const previous = before.membership;
        if (
          !previous ||
          previous.status === 'revoked' ||
          previous.membershipId !== intent.membershipId ||
          previous.version !== intent.expectedMembershipVersion ||
          previous.roles.some((role) => !ceiling.includes(role)) ||
          member.membershipId !== previous.membershipId ||
          member.accountId !== previous.accountId ||
          member.version !== next(previous.version)
        )
          return denyTenant();
        if (intent.operation === 'replaceMembership') {
          // Invitations have their own acceptance workflow; role replacement
          // cannot activate a pending invitation as an accidental side effect.
          if (
            before.tenant.status !== 'active' ||
            previous.status !== 'active' ||
            member.status !== 'active' ||
            !sameRoles(member.roles, intent.roles) ||
            member.validUntil !== intent.validUntil
          )
            return denyTenant();
        } else if (member.status !== 'revoked' || !sameRoles(member.roles, previous.roles) || member.validUntil !== previous.validUntil)
          return denyTenant();
      }
    }
  }
  if (Object.hasOwn(value, 'invitation')) {
    if (intent.operation !== 'revokeMembership') return denyTenant();
    exact(value.invitation, ['before', 'after']);
    stateImage(value.before);
    stateImage(value.after);
    if (!value.before.membership || !value.after.membership) return denyTenant();
    tenantRecord(value.invitation.before);
    const link = value.invitation.before;
    const linked = captureInvitationChange(
      {
        operation: 'revokeInvitation',
        tenant: value.after.tenant,
        before: { invitation: link, membership: value.before.membership },
        after: {
          invitation: value.invitation.after,
          membership: value.after.membership,
        },
      },
      {
        operation: 'revokeInvitation',
        tenantId: intent.tenantId,
        expectedTenantVersion: intent.expectedTenantVersion,
        invitationId: link.invitationId as string,
        expectedInvitationVersion: link.version as string,
        membershipId: intent.membershipId,
        expectedMembershipVersion: intent.expectedMembershipVersion,
      },
      ceiling,
    );
    if (linked.before!.membership.status !== 'invited') return denyTenant();
  }
  return value as unknown as AdministrationChange;
}

interface AdministrationRunnerDeps {
  readonly owner: TenantStoreBinding;
  readonly policy: AdministrationPolicy | undefined;
  readonly auth: ReturnType<typeof captureAppAuthRuntime>;
  readonly signInAge: ReturnType<typeof captureNativeSignInAge>;
  readonly deployment: string;
  readonly lifetime: number;
  readonly invitationStorage: boolean;
  readonly assistantEnabled: boolean;
  readonly providers: readonly string[] | undefined;
  readonly clonePlan: TenantClonePlan | undefined;
  readonly sessions: ReadonlyMap<
    string,
    {
      readonly value: AdministrationSession;
      readonly proof: VerifiedSessionInstance;
    }
  >;
  readonly clock: () => number;
  readonly tracked: <T>(work: () => Promise<T>) => Promise<T>;
  readonly runForTenant: <T>(tenantId: string, work: () => Promise<T>) => Promise<T>;
  readonly maintenance: AdministrationStore['maintenance'];
  readonly attested: (session: StoreSession, live: () => void) => void | Promise<void>;
  readonly opened: () => AdministrationStore;
  readonly uncertain: () => void;
  readonly offered: (operation: string) => boolean;
  readonly sandboxSession: (session: StoreSession, active: () => void) => SandboxSession;
  readonly principalOf: (
    session: StoreSession,
    accountId: string,
    lock: boolean,
  ) => Promise<{
    readonly principal: ReturnType<typeof operatorPrincipal>;
    readonly validUntil: number;
  }>;
  readonly delegatedGrant: (
    session: StoreSession,
    accountId: string,
    tenantId: string,
    operation: string,
    lock: boolean,
  ) => Promise<
    Readonly<{
      roles: readonly string[];
      validUntil: number;
      memberRoles: readonly string[];
    }>
  >;
  readonly fail: (outcome: 'not_applied' | 'unknown') => Error;
}

const MEMBERSHIP_CHANGE_OPERATIONS = new Set<string>(['grantMembership', 'replaceMembership', 'revokeMembership']);

export function createAdministrationRunner(deps: AdministrationRunnerDeps) {
  const {
    owner,
    policy,
    auth,
    signInAge,
    deployment,
    lifetime,
    invitationStorage,
    assistantEnabled,
    providers,
    clonePlan,
    sessions,
    clock,
    tracked,
    runForTenant,
    maintenance,
    attested,
    opened,
    uncertain,
    offered,
    sandboxSession,
    principalOf,
    delegatedGrant,
    fail,
  } = deps;
  const run = (
    execute: boolean,
    request: IncomingMessage,
    input: AdministrationRequest,
    claim?: OpeningClaim,
  ): Promise<AdministrationResult | null> => {
    let captured: AdministrationRequest, started: number;
    let session: {
      readonly value: AdministrationSession;
      readonly proof: VerifiedSessionInstance;
    };
    try {
      captured = captureTenantData(input);
      exact(captured, ['expectedAccount', 'context', 'idempotencyKey', 'intent']);
      tenantIdentifier(captured.expectedAccount, 1024);
      tenantIdentifier(captured.idempotencyKey);
      tenantIdentifier(captured.context);
      const found = sessions.get(captured.context);
      if (!found || found.value.accountId !== captured.expectedAccount) return denyTenant();
      session = found;
      if (Buffer.byteLength(captured.idempotencyKey) > 256) return denyTenant();
      captured = {
        ...captured,
        intent: captureAdministrationIntent(captured.intent),
      };
      started = clock();
      if (started > Number.MAX_SAFE_INTEGER - lifetime) return denyTenant();
    } catch {
      return Promise.reject(fail('not_applied'));
    }
    const work = async (): Promise<AdministrationResult | null> => {
      let completed = false,
        attempted = false,
        entered = false;
      let deadline = Math.min(started + lifetime, session.value.expiresAt),
        lastTime = started;
      let proof: VerifiedSessionInstance | undefined;
      const intent = captured.intent;
      const requireRecentSignIn = execute && MEMBERSHIP_CHANGE_OPERATIONS.has(intent.operation);
      let requiredAccount: string | undefined;
      let requiredValidity: number | undefined;
      // An operator's grant is the policy's; a delegate's is its own member
      // row, read (and on PostgreSQL locked) inside the transaction below.
      /* A clone is authorized at its source as well: an operator's grant names both tenants, and a delegate's
         authority is its membership in the source, the tenant it is copying. */
      const authority = intent.operation === 'cloneTenant' ? intent.sourceTenantId : intent.tenantId;
      /* The account's platform roles join it inside the transaction, read (and on PostgreSQL locked) as a
         delegate's member row is, and only when a rule names a platform role. */
      let principal = operatorPrincipal(captured.expectedAccount);
      let platformValidUntil: number | undefined;
      const operatorOf = (who: typeof principal) =>
        policy && (intent.operation !== 'cloneTenant' || operatorGrant(policy, who, authority, intent.operation))
          ? operatorGrant(policy, who, intent.tenantId, intent.operation)
          : null;
      let operator = operatorOf(principal);
      let delegated:
        | Readonly<{
            roles: readonly string[];
            validUntil: number;
            memberRoles: readonly string[];
          }>
        | undefined;
      const live = (): number => {
        const instant = clock();
        auth.assertSessionCurrent(session.proof);
        if (proof) auth.assertSessionCurrent(proof);
        if (requireRecentSignIn) {
          signInAge.assertAge(session.proof, instant, SUPPORT_OPENING_AGE_MS);
          if (proof) signInAge.assertAge(proof, instant, SUPPORT_OPENING_AGE_MS);
        }
        if (request.aborted || instant < lastTime || instant >= deadline) return denyTenant();
        if (
          (requiredValidity !== undefined && instant >= requiredValidity) ||
          (delegated !== undefined && instant >= delegated.validUntil) ||
          (platformValidUntil !== undefined && instant >= platformValidUntil) ||
          (requiredAccount && auth.synchronous && auth.lookupAccount(requiredAccount)?.accountId !== requiredAccount)
        )
          return denyTenant();
        lastTime = instant;
        return instant;
      };
      const current = async () => {
        live();
        const verified = await auth.sessionInstance(request);
        live();
        if (
          !verified ||
          verified.identity.id !== captured.expectedAccount ||
          verified.sessionId !== session.proof.sessionId ||
          (proof && (verified.sessionId !== proof.sessionId || verified.identity.id !== proof.identity.id))
        )
          return denyTenant();
        deadline = Math.min(deadline, verified.expiresAt);
        proof ??= verified;
        live();
        if (requireRecentSignIn) {
          const observed = signInAge.observeRecent(verified, live(), SUPPORT_OPENING_AGE_MS);
          if (isPromise(observed)) await observed;
          live();
        }
        // A PostgreSQL auth store cannot be read in `live`: observe the
        // admission proof and the target account here, at every await the
        // operation passes, the last of them just before COMMIT.
        if (!auth.synchronous) {
          await auth.observeSession(session.proof);
          if (requiredAccount && (await auth.lookupAccountCurrent(requiredAccount))?.accountId !== requiredAccount) return denyTenant();
          live();
        }
        if (!policy) return denyTenant();
        // Null until a delegate's own membership is read in the transaction.
        const who = { accountId: verified.identity.id, platformRoles: principal.platformRoles };
        if (operator && intent.operation === 'cloneTenant') administrationGrant(policy, who, authority, intent.operation);
        const grant: { readonly roles: readonly string[] } | null = operator
          ? administrationGrant(policy, who, intent.tenantId, intent.operation)
          : (delegated ?? null);
        if (requiredAccount && auth.synchronous && auth.lookupAccount(requiredAccount)?.accountId !== requiredAccount) return denyTenant();
        live();
        return grant;
      };
      try {
        if (!policy || (!operator && !policy.delegates && !hasRoleRules(policy))) return denyTenant();
        await current();
        const fingerprint = administrationFingerprint(policy, owner, intent);
        const scope = {
          actorId: captured.expectedAccount,
          tenantId: intent.tenantId,
          operation: intent.operation,
          operationVersion: 1,
          idempotencyKey: captured.idempotencyKey,
        };
        const returned = await runForTenant(intent.tenantId, async () => {
          await current();
          attempted = true;
          return maintenance<AdministrationResult | null>(
            (session) => {
              entered = true;
              const checked = attested(session, live);
              if (auth.synchronous) return checked;
              // PG storage attestation can yield after the work's native-auth
              // check. Observe again after that final attestation and drain,
              // before COMMIT; this is not cross-database atomic revocation.
              return Promise.resolve(checked).then(async () => {
                await current();
                live();
              });
            },
            async (session, operations, assertCurrent) => {
              const active = () => {
                live();
                assertCurrent();
              };
              const journal = opened().journal(session, operations, active);
              const administration = opened().administration(session, operations, active);
              if (hasRoleRules(policy)) {
                const found = await principalOf(session, captured.expectedAccount, true);
                principal = found.principal;
                if (found.principal.platformRoles.length) platformValidUntil = found.validUntil;
                operator = operatorOf(principal);
                active();
              }
              if (!operator) {
                // A delegate: the tenant row, then its own member row, locked to
                // COMMIT where the engine has row locks (SQLite's writer fence
                // holds everything), so a concurrent demotion waits or refuses it.
                delegated = await delegatedGrant(session, captured.expectedAccount, authority, intent.operation, true);
                active();
              }
              let grant = (await current()) ?? denyTenant();
              /* An opening's key is claimed beside its createTenant receipt: the same key with another input is
                 refused before anything is read back or written, whichever tenant either names. */
              const claimScope = claim && {
                actorId: captured.expectedAccount,
                tenantId: PLATFORM_TENANT_ID,
                operation: 'openTenant',
                operationVersion: 1,
                idempotencyKey: claim.key,
              };
              const claimed = claimScope ? await journal.read(claimScope) : null;
              if (claim && claimed && claimed.fingerprint !== claim.fingerprint) throw new TenantOpenKeyConflict(claim.key);
              const commitClaim = async (requestId: string, completedAt: string) => {
                if (!claim || !claimScope || claimed) return;
                await journal.commit(
                  {
                    ...claimScope,
                    id: randomUUID(),
                    fingerprint: claim.fingerprint,
                    requestId,
                    completedAt,
                    resultJson: claim.resultJson,
                  },
                  {
                    policyId: policy.id,
                    policyVersion: policy.version,
                    deployment,
                    sessionId: proof!.sessionId,
                    changeJson: claim.resultJson,
                  },
                );
                await current();
              };
              const stored = await journal.read(scope);
              // A verified matching receipt establishes a historical commit even
              // if the next authentication barrier refuses its disclosure.
              if (stored?.fingerprint === fingerprint) completed = true;
              grant = (await current()) ?? denyTenant();
              if (stored) {
                if (stored.fingerprint !== fingerprint) return denyTenant();
                const change = captureChange(JSON.parse(stored.resultJson), intent, grant.roles);
                if (execute) await commitClaim(stored.requestId, stored.completedAt);
                return {
                  receiptId: stored.id,
                  requestId: stored.requestId,
                  completedAt: stored.completedAt,
                  change,
                  replayed: true,
                };
              }
              if (!execute) return null;
              let before: AdministrationState | null = null;
              let after: AdministrationState;
              let invitation: AdministrationChange['invitation'];
              let cloned: AdministrationChange['clone'];
              let imported: AdministrationChange['import'];
              if (intent.operation === 'cloneTenant' || intent.operation === 'importTenant') {
                if (!clonePlan) return denyTenant();
                const rows = sandboxSession(session, active);
                await assertSandboxStore(rows);
                const sandboxes = sandboxRows(rows, owner.appId);
                const other = intent.operation === 'cloneTenant' ? intent.sourceTenantId : intent.sandboxTenantId;
                // Both tenant rows, locked in byte order: two clones or imports of one pair take them alike, and neither deadlocks.
                const images = new Map<string, TenantImage | null>();
                for (const id of [intent.tenantId, other].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
                  images.set(id, await opened().readTenant(session, id, true));
                active();
                if (intent.operation === 'cloneTenant') {
                  const source = images.get(intent.sourceTenantId);
                  if (images.get(intent.tenantId) || source?.status !== 'active' || source.version !== intent.expectedSourceVersion)
                    return denyTenant();
                  // A sandbox imports back into its source only, so it is not itself cloned.
                  if (await sandboxes.read(intent.sourceTenantId)) return denyTenant();
                  // A delegate names a sandbox of its own tenant, never a tenant id of its choosing.
                  if (delegated && !intent.tenantId.startsWith(`${intent.sourceTenantId}-sandbox`)) return denyTenant();
                  await administration.putTenant({
                    tenantId: intent.tenantId,
                    status: 'active',
                    expectedVersion: null,
                  });
                  await sandboxes.create({
                    tenantId: intent.tenantId,
                    sourceTenantId: intent.sourceTenantId,
                    samples: intent.samples,
                    createdAt: new Date(live()).toISOString(),
                  });
                  const copied = await copyTenant(rows, clonePlan, sandboxes, intent);
                  active();
                  let membership: MembershipImage | undefined;
                  if (delegated) {
                    membership = {
                      membershipId: randomUUID(),
                      tenantId: intent.tenantId,
                      accountId: captured.expectedAccount,
                      status: 'active',
                      version: '1',
                      roles: delegated.memberRoles,
                      validUntil: delegated.validUntil,
                    };
                    const { version: _new, ...change } = membership;
                    await administration.putMembership({
                      ...change,
                      expectedVersion: null,
                    });
                  }
                  after = {
                    tenant: {
                      tenantId: intent.tenantId,
                      status: 'active',
                      version: '1',
                    },
                    ...(membership ? { membership } : {}),
                  };
                  cloned = {
                    sourceTenantId: intent.sourceTenantId,
                    samples: intent.samples,
                    rows: Object.values(copied.rows).reduce((sum, n) => sum + n, 0),
                  };
                } else {
                  // The live tenant's owner approves, through its own membership; an operator never does.
                  if (!delegated) return denyTenant();
                  const current = images.get(intent.tenantId),
                    sandbox = images.get(intent.sandboxTenantId);
                  if (
                    current?.status !== 'active' ||
                    current.version !== intent.expectedTenantVersion ||
                    !sandbox ||
                    sandbox.version !== intent.expectedSandboxVersion
                  )
                    return denyTenant();
                  const record = await sandboxes.read(intent.sandboxTenantId);
                  // Only a sandbox, only into the tenant it was cloned from, and never into another sandbox.
                  if (record?.sourceTenantId !== intent.tenantId || (await sandboxes.read(intent.tenantId))) return denyTenant();
                  const planned = await planImport(rows, clonePlan, sandboxes, intent, {
                    actor: proof!.identity.id,
                    ...(proof!.identity.name ? { actorName: proof!.identity.name } : {}),
                    via: 'app',
                    action: 'Sandbox import',
                  });
                  if (planned.summary.conflicts.length) return denyTenant();
                  await planned.apply();
                  active();
                  before = { tenant: current };
                  after = { tenant: current };
                  imported = {
                    sandboxTenantId: intent.sandboxTenantId,
                    inserted: planned.summary.inserted,
                    updated: planned.summary.updated,
                    deleted: planned.summary.deleted,
                  };
                }
              } else {
                const beforeTenant = await opened().readTenant(session, intent.tenantId, true);
                if (intent.operation === 'createTenant') {
                  if (beforeTenant) return denyTenant();
                  await administration.putTenant({
                    tenantId: intent.tenantId,
                    status: 'active',
                    expectedVersion: null,
                  });
                  after = {
                    tenant: {
                      tenantId: intent.tenantId,
                      status: 'active',
                      version: '1',
                    },
                  };
                } else {
                  if (!beforeTenant || beforeTenant.version !== intent.expectedTenantVersion) return denyTenant();
                  before = { tenant: beforeTenant };
                  if (intent.operation === 'setTenantAssistant') {
                    // A tenant's own admin may turn its assistant off, never on: turning it on is the platform owner's.
                    if (!offered(intent.operation) || (delegated !== undefined && intent.enabled)) return denyTenant();
                    if (beforeTenant.status === 'closed' || (intent.enabled && beforeTenant.status !== 'active')) return denyTenant();
                    const switches = opened().assistant(session);
                    const previous = (await switches.read(intent.tenantId)) ?? denyTenant();
                    active();
                    const assistant = {
                      enabled: intent.enabled,
                      consent: intent.consent,
                    };
                    await switches.put(intent.tenantId, assistant, new Date(live()).toISOString());
                    active();
                    before = { tenant: beforeTenant, assistant: previous };
                    after = { tenant: beforeTenant, assistant };
                  } else if (intent.operation === 'setTenantDecisions') {
                    // A tenant's own admin may turn a provider off, never on: turning it on is the platform owner's.
                    if (!providers?.includes(intent.provider) || (delegated !== undefined && intent.enabled)) return denyTenant();
                    if (beforeTenant.status === 'closed' || (intent.enabled && beforeTenant.status !== 'active')) return denyTenant();
                    const switches = opened().decisions(session);
                    const previous = ((await switches.read(intent.tenantId, [intent.provider])) ?? denyTenant())[0];
                    active();
                    const decisions = {
                      provider: intent.provider,
                      enabled: intent.enabled,
                      consent: intent.consent,
                    };
                    await switches.put(intent.tenantId, decisions, new Date(live()).toISOString());
                    active();
                    before = { tenant: beforeTenant, decisions: previous };
                    after = { tenant: beforeTenant, decisions };
                  } else if (intent.operation === 'setTenantStatus') {
                    await administration.putTenant({
                      tenantId: intent.tenantId,
                      status: intent.status,
                      expectedVersion: intent.expectedTenantVersion,
                    });
                    // A closed tenant's conversations go with it, in this transaction; its token counts stay for the bill.
                    if (intent.status === 'closed' && assistantEnabled) {
                      await opened().assistant(session).forget(intent.tenantId);
                      active();
                    }
                    // Likewise its decision records and switches; the usage rows stay for the bill.
                    if (intent.status === 'closed' && providers !== undefined) {
                      await opened().decisions(session).forget(intent.tenantId);
                      active();
                    }
                    after = {
                      tenant: {
                        ...beforeTenant,
                        status: intent.status,
                        version: next(beforeTenant.version),
                      },
                    };
                  } else {
                    const previous =
                      intent.operation === 'grantMembership'
                        ? null
                        : await opened().readMembership(session, intent.tenantId, intent.membershipId, true);
                    if (intent.operation !== 'grantMembership') {
                      // A delegate never replaces or revokes its own membership.
                      if (
                        !previous ||
                        previous.status === 'revoked' ||
                        previous.version !== intent.expectedMembershipVersion ||
                        previous.roles.some((role) => !grant.roles.includes(role)) ||
                        (delegated !== undefined && previous.accountId === captured.expectedAccount)
                      )
                        return denyTenant();
                      before = { tenant: beforeTenant, membership: previous };
                    }
                    const revoking = intent.operation === 'revokeMembership';
                    if (!revoking) {
                      if (beforeTenant.status !== 'active' || (previous && previous.status !== 'active')) return denyTenant();
                      if (delegated) {
                        if (intent.operation === 'grantMembership' && intent.accountId === captured.expectedAccount) return denyTenant();
                        assertDelegatedTerms(policy, grant.roles, intent.roles, intent.validUntil, live());
                      } else {
                        assertAdministrationRoles(
                          policy,
                          principal,
                          intent.tenantId,
                          intent.operation,
                          intent.roles,
                          intent.validUntil,
                          live(),
                        );
                      }
                      requiredAccount = intent.operation === 'grantMembership' ? intent.accountId : previous!.accountId;
                      requiredValidity = intent.validUntil;
                      await current();
                    }
                    const membership: MembershipImage = {
                      membershipId: previous?.membershipId ?? randomUUID(),
                      tenantId: intent.tenantId,
                      accountId: intent.operation === 'grantMembership' ? intent.accountId : previous!.accountId,
                      status: revoking ? 'revoked' : 'active',
                      version: previous ? next(previous.version) : '1',
                      roles: revoking ? previous!.roles : intent.roles,
                      validUntil: revoking ? previous!.validUntil : intent.validUntil,
                    };
                    const adminDisplayName = !revoking ? (intent as { displayName?: string | null }).displayName : undefined;
                    await administration.putMembership({
                      membershipId: membership.membershipId,
                      tenantId: membership.tenantId,
                      accountId: membership.accountId,
                      status: membership.status,
                      roles: membership.roles,
                      validUntil: membership.validUntil,
                      expectedVersion: previous?.version ?? null,
                      ...(adminDisplayName !== undefined ? { displayName: adminDisplayName } : {}),
                    });
                    if (
                      revoking &&
                      previous?.status === 'invited' &&
                      invitationStorage &&
                      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(previous.membershipId)
                    ) {
                      // Older administrative reservations may use non-UUID IDs.
                      // Invitation-owned pairs always use UUIDv4; those unrelated
                      // reservations still retain their ordinary revoke path.
                      const invitations = opened().invitations(session, operations, active);
                      const linked = await invitations.forMembership(previous.membershipId);
                      if (linked) {
                        if (linked.status !== 'pending') return denyTenant();
                        const { digest: _digest, ...image } = linked;
                        invitation = {
                          before: image,
                          after: {
                            ...image,
                            version: next(image.version),
                            status: 'revoked',
                          },
                        };
                        await invitations.transition({
                          invitationId: linked.invitationId,
                          expectedVersion: linked.version,
                          status: 'revoked',
                        });
                      }
                    }
                    after = { tenant: beforeTenant, membership };
                  }
                }
              }
              grant = (await current()) ?? denyTenant();
              const change = captureChange(
                {
                  operation: intent.operation,
                  before,
                  after,
                  ...(invitation ? { invitation } : {}),
                  ...(cloned ? { clone: cloned } : {}),
                  ...(imported ? { import: imported } : {}),
                },
                intent,
                grant.roles,
              );
              const receipt: StoredAdministrationReceipt = {
                ...scope,
                id: randomUUID(),
                fingerprint,
                requestId: randomUUID(),
                completedAt: new Date(live()).toISOString(),
                resultJson: JSON.stringify(change),
              };
              await journal.commit(receipt, {
                policyId: policy.id,
                policyVersion: policy.version,
                deployment,
                sessionId: proof!.sessionId,
                changeJson: receipt.resultJson,
              });
              await current();
              await commitClaim(receipt.requestId, receipt.completedAt);
              return {
                receiptId: receipt.id,
                requestId: receipt.requestId,
                completedAt: receipt.completedAt,
                change,
                replayed: false,
              };
            },
          );
        });
        completed = returned !== null;
        if (returned) assistantSwitches.evictAssistantSwitch(owner.appId, intent);
        const finalGrant = (await current()) ?? denyTenant();
        if (returned) captureChange(returned.change, intent, finalGrant.roles);
        live();
        return captureTenantData(returned);
      } catch (error) {
        // A refused key applied nothing and says which key; it is no uncertain outcome.
        if (error instanceof TenantOpenKeyConflict && Object.getPrototypeOf(error) === TenantOpenKeyConflict.prototype) throw error;
        // A checkout the pool refused leased nothing: busy, not uncertain (tenantWriteSource.ts says why).
        if (error instanceof TransactionOutcomeUnknown || (attempted && !entered && !isPoolBusy(error))) uncertain();
        throw fail(completed || error instanceof TransactionOutcomeUnknown ? 'unknown' : 'not_applied');
      }
    };
    // Publish the drain entry before trusted clocks or authentication can reenter.
    return tracked(work);
  };
  return run;
}
