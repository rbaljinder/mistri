import { AsyncLocalStorage } from 'node:async_hooks';
import { isPromise } from 'node:util/types';
import { admitTenant } from '@mistriwork/engine/adapters/poolAdmission.js';
import type { Adapter, AggregateRequest, CteRequest, ScopedReads } from '@mistriwork/engine/adapters/adapter.js';
import { declaredDates, declaredReferences, physicalBindings, resolveAppAccess, tenantAppShape, type AppDef } from '../../shared/app.js';
import type { RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { assertScopeCatalog, captureScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { authorizeResources, markStableGrant, type ResourceAccess } from '../app/appAccess.js';
import { appResourceCatalog } from '../app/appResources.js';
import type { RuntimeResources } from '../app/appRuntimeResources.js';
import type { Identity } from '../auth/auth.js';
import {
  captureTenantData,
  denyTenant,
  denyTenantFor,
  recordRefusalCause,
  TenantContextError,
  TenantRequestFault,
  tenantIdentifier,
  tenantOptions,
  tenantRecord,
} from '@mistriwork/engine/server/evidence.js';
import { createTenantMembershipIssuer, type TenantMembershipEvidence, type TenantMembershipRecord } from './tenantMembership.js';
import { tenantHostIntentOf } from '../http/tenantHosts.js';
import { composeTenantReadScope } from './tenantReadScope.js';
import { keepTenantAnswerScope } from './tenantKeptAnswers.js';
import { captureTenantReadSource, readSharedProfile, type TenantReadSource } from './tenantReadSource.js';
import type { TenantRowsContext } from '../policy/appTenantPolicy.js';
import { resolveTenantPolicyRows } from '../policy/tenantPolicyDb.js';
import type { TenantValue } from '@mistriwork/engine/shared/queryOperands.js';
import { assertStructuredReadFilter, ResourceReadError } from '@mistriwork/engine/server/resourceReadOperations.js';
import { PathError } from '@mistriwork/engine/shared/viewPaths.js';
import { isRequestFault } from '@mistriwork/engine/shared/refusal.js';
import { wrongTypeValue } from '@mistriwork/engine/server/constraints.js';
import { tenantRuntimeClock } from './tenantRuntimeClock.js';
import { tenantRetirement } from './tenantRetirement.js';
import {
  checkTenantInvocation,
  isAdmittedAgain,
  isHeadlessInvocation,
  revalidateTenantInvocation,
  type TenantInvocationGuard,
} from './tenantInvocation.js';
import type { TenantCapabilities } from './tenantCapabilities.js';
import { tenantVisibleFields } from './tenantVisibleFields.js';
import type { AdmissionCache } from './tenantAdmissionCache.js';
import { bindTenantFlagOwner } from './tenantFlagRuntime.js';
import { actingPrincipal } from './tenantApiRequest.js';
import { apiScopeName, narrowAuthoredRows, requestApiScope } from '../api/apiRowScope.js';
import { withTenantReadAudit } from './tenantReadAudit.js';
import type { ReadAuditRow } from '../../adapters/readAudit/readAudit.js';
import { readZone } from '../app/readerZone.js';
import { readerZone, zoneColumn } from '../../shared/appUi.js';
import { readLocale } from '../app/readerLocale.js';
import { localeColumn } from '@mistriwork/engine/shared/appLocale.js';

type DiscoveryAdmitter = (
  request: unknown,
  record: TenantMembershipRecord,
  verifiedAt: number,
  guard?: TenantInvocationGuard,
) => Promise<TenantMembershipEvidence>;
const discoveryAdmitters = new WeakMap<object, DiscoveryAdmitter>();
export const discoveryAdmitterOf = (owner: object): DiscoveryAdmitter | undefined => discoveryAdmitters.get(owner);
export const forwardDiscoveryAdmitter = (from: object, to: object): void => {
  const admitter = discoveryAdmitters.get(from);
  if (admitter) discoveryAdmitters.set(to, admitter);
};

/* The row scope a context reads under, by the context: live sync asks it of a
   context it holds (tenantHttp.ts's /api/live), to judge a changed row as it
   stood. It cannot be reached from the context itself, which a callback can
   hand anywhere; only a holder of this module's function reads it. */
const liveRows = new WeakMap<object, RowScope>();

/** The row scope `context` reads under, for live sync's filter: undefined for anything this runtime did not make. */
/** Test-only: how many role-set read grants a runtime resolved rather than reused. */
export const tenantReadCounters = { grants: 0 };
const READ_GRANTS = 64;
export const tenantLiveRowsOf = (context: object): RowScope | undefined => liveRows.get(context);

/* What a draft's file is read against (forms/draftFiles.ts), by the context, as `liveRows` is: whether the row
   beneath a signed-in draft has a root that is still a draft, and whose. It is asked under this tenant's rows and the
   member's membership scope but not the App's authored scope or the member's grants: the person may have no grant on
   the root at all, only on the form's commands, and a root the member cannot see must still hide its files. Made on
   first use, so only a file read beneath a draft pays for it, and never handed to App code. A visitor's context
   (tenantPublicReadRuntime.ts) keeps one too, under the tenant's rows alone: a visitor owns no draft. */
type DraftReader = { readonly schema: DatabaseSchema; readonly reader: Pick<Adapter, 'query'> };
const draftReads = new WeakMap<object, () => DraftReader>();
export const tenantDraftReaderOf = (context: object): DraftReader | undefined => draftReads.get(context)?.();
export function keepTenantDraftReader(context: object, make: () => DraftReader): void {
  let made: DraftReader | undefined;
  draftReads.set(context, () => (made ??= make()));
}

/* What a page loader's elevated tables are read through (`defineLoader({ elevate })`, commands/pageLoaderRun.ts), by
   the context, as the draft reader is: this member's tenant and their whole row scope, membership and authored, exactly
   as their own reads are bound, with the role's table grant alone left out, and only over the tables the loader
   names. So it reads what a command's handler reads of its footprint in this tenant (tenantCommands.ts), and never a
   row of another tenant or one the row policy hides from this member. A member's context only: the platform realm,
   a support visit and a visitor keep none, and a loader that elevates is refused there. */
type ElevatedReader = {
  readonly schema: DatabaseSchema;
  readonly reader: Pick<Adapter, 'query' | 'count'> & Partial<Pick<Adapter, 'aggregate'>>;
};
const elevatedReads = new WeakMap<object, (tables: readonly string[]) => ElevatedReader>();
export const tenantElevatedReaderOf = (context: object, tables: readonly string[]): ElevatedReader | undefined =>
  elevatedReads.get(context)?.(tables);

/* Set by the host around a request whose reads are all its context's own and bounded — a list, its counts, the inbox
   (tenantHttp.ts) — and claimed by the first context it opens; `live` while that context runs. */
const boundedRequest = new AsyncLocalStorage<{ claimed: boolean; live: boolean }>();
/* The snapshots a callback's own `together` rides the release fence on (`fencedTogether`), keyed by per-request token. */
const riding = new AsyncLocalStorage<object>();
/**
 * `work`, a request whose every read is asked inside its context's callback, bounded, with no wait on anything but
 * the database between them: its context reads on one snapshot, and the release fence rides the message that ends it
 * (TenantReadSource.togetherFenced). A list with its count was three snapshots — rows, count, fence — and six round
 * trips; its tab counts one snapshot per tab and a fence. Now each is two round trips, and every read of the request
 * sees one state. Not for a request that waits on a search engine, object storage or a write between its reads: the
 * snapshot would be held open across it. Nothing but the database is awaited while that snapshot is open: the
 * session is asked before the context's first read and once after its snapshot has ended, never between its reads.
 * A context opened inside it while it runs is refused: its own fence would wait on a second reader of the pool the
 * first snapshot holds one of, and a small pool full of such requests would wait on itself.
 */
export function withBoundedReads<T>(work: () => T): T {
  return boundedRequest.run({ claimed: false, live: false }, work);
}
/** Internal: the active bounded-reads slot, shared across tenant, platform, support, and public read runtimes. */
export const boundedReadSlot = (): { claimed: boolean; live: boolean } | undefined => boundedRequest.getStore();

export interface TenantReadContext {
  readonly principal: TenantMembershipEvidence;
  readonly schema: DatabaseSchema;
  readonly data: ScopedReads;
  /** Presentation only; the read adapter remains incapable of writing. */
  readonly capabilities?: TenantCapabilities;
  /** The zone this reader's days are counted in, where `ui.timezone` reads one (readerZone.ts); read through `appZone`. */
  readonly zone?: string;
  /** This member's own locale, where `ui.locale` reads one (readerLocale.ts); resolved with the tenant's and the App's. */
  readonly locale?: string;
  /** The tenant's shared profile columns (`auth.tenancy.shared`), read once for this request; empty where it shares none. */
  readonly tenant: Readonly<Record<string, TenantValue>>;
  /** `work`, its reads of this context on one snapshot (tenantReadSource.ts `together`): for a request that asks
      many at once — a composed record page, a page's boot, a post-write refresh. */
  readonly together?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Internal, for a bounded request (`withBoundedReads`): asked just before its last wave of reads, so the release
      fence leaves with that wave rather than after it (TenantReadSource.lastWave). Elsewhere, nothing. */
  readonly lastWave?: () => void;
  /** Says a bounded read is about to open this request's snapshot, so what looks at the database's state meanwhile
      does it there rather than on a second one (TenantReadSource.lookAhead). Elsewhere, nothing. */
  readonly lookAhead?: () => void;
}
export interface TenantReadRuntimeOptions<Request> {
  readonly app: AppDef;
  /** A dedicated genuine source. Ownership transfers only on successful creation. */
  readonly source: TenantReadSource;
  readonly deployment: string;
  readonly roles: readonly string[];
  readonly maxLifetimeMs: number;
  readonly verifySession: (request: Request) => Identity | null | Promise<Identity | null>;
  readonly resolveMembershipRows: (principal: TenantMembershipEvidence) => RowScope | Promise<RowScope>;
  readonly resolveRows: (principal: TenantMembershipEvidence, context: TenantRowsContext) => RowScope | Promise<RowScope>;
  readonly presentation?: (principal: TenantMembershipEvidence, schema: DatabaseSchema) => TenantCapabilities;
  readonly now?: () => number;
  /** The deployment's kept admissions (tenantAdmissionCache.ts). */
  readonly admissions?: AdmissionCache;
  /** Where an audited resource's read is written (tenantReadAudit.ts): the deployment's writer, never this source. */
  readonly readAudit?: (row: ReadAuditRow, delivery?: 'sync' | 'outbox') => Promise<number | void>;
}

/** A callback's failure that is the request's and not the context's: the
 * page operations' not-found, and a read the resource reader refused as asked
 * (a column or path it does not have). Anything else is the context's. */
function requestFault(error: unknown): TenantRequestFault | undefined {
  if (error instanceof TenantRequestFault) return error;
  // The operator hears which; the caller, only that it was the read. Only a
  // request asked wrongly (400): a table or path the context does not have
  // (404) stays the context's refusal, as it ever was.
  if (error instanceof ResourceReadError && error.status === 400)
    return recordRefusalCause(new TenantRequestFault(error.status, 'invalid_read'), error);
  /* A question its compiler cannot write — a path it cannot walk, `has` of
     something that is not tags — is the request's too, as the single-App host
     answers it (http/handler.ts): answered as a denial, one bad filter in a
     rail's counts ended a session the person still held. */
  if (error instanceof PathError || isRequestFault(error) || wrongTypeValue(error))
    return recordRefusalCause(new TenantRequestFault(400, 'invalid_read'), error);
  return undefined;
}

/** Capture synchronous transfers immediately, asynchronous ones on native
 * delivery. Custom thenables are data errors, not another provider protocol. */
function delivered<T>(value: T | Promise<T>): T | Promise<T> {
  return isPromise(value)
    ? (Promise.prototype.then.call(
        value,
        (result: T) => captureTenantData(result),
        (error: unknown) => denyTenantFor(error),
      ) as Promise<T>)
    : captureTenantData(value);
}

const EMPTY_SQL = captureTenantData({ text: '', params: [] });

/** Compiler diagnostics contain private predicates and physical names. A read
 * grant authorizes projected data, not SQL/bindings from server-owned policy. */
function withoutDiagnostics<T extends { sql: unknown }>(result: T): T {
  return { ...result, sql: EMPTY_SQL };
}

/** Private read-only deployment. No HTTP enrollment, generic writer, command,
 * raw SQL, history, browser tenant selector or cross-source capability is installed.
 * Callbacks are trusted server code and must buffer their response until return;
 * this owner cannot retract independent side effects or streamed output. */
export function createTenantReadRuntime<Request>(options: TenantReadRuntimeOptions<Request>) {
  try {
    const raw = tenantOptions(options, optionKeys);
    const binding = bindTenantReadRuntime(raw as unknown as TenantReadRuntimeOptions<Request>);
    const source = captureTenantReadSource(raw.source as TenantReadSource);
    const retire = tenantRetirement([binding.retire], [source.close]);
    let retirement: Promise<void> | undefined;
    return Object.freeze({
      withContext: binding.withContext,
      retire() {
        retirement ??= retire().catch(() => denyTenant());
        void retirement.catch(() => {});
        return retirement;
      },
    });
  } catch {
    return denyTenant();
  }
}

const optionKeys = [
  'app',
  'source',
  'deployment',
  'roles',
  'maxLifetimeMs',
  'verifySession',
  'resolveMembershipRows',
  'resolveRows',
  'presentation',
  'now',
  'admissions',
  'readAudit',
];
/** Internal read admission/draining only; source closure belongs to the outer
 * owner after every read, write and history publication has settled. */
export function bindTenantReadRuntime<Request>(options: TenantReadRuntimeOptions<Request>) {
  const raw = tenantOptions(options, optionKeys);
  const source = captureTenantReadSource(raw.source as TenantReadSource);
  const ownership = source.ownership;
  const app = captureTenantData(raw.app as AppDef);
  if (!app || !tenantAppShape(app, ownership)) return denyTenant();
  const catalog = appResourceCatalog(
    ownership.physicalSchema,
    physicalBindings(app, ownership.source.id),
    declaredReferences(app, ownership.source.id),
    declaredDates(app, ownership.source.id),
  );
  assertScopeCatalog(ownership.schema, catalog.schema);
  for (const id of Object.keys(ownership.resources)) {
    if (catalog.toPhysical(id) !== ownership.resources[id]) return denyTenant();
  }
  // Validate every authored role/field ceiling, including inactive roles. This
  // deployment deliberately projects read authority only, even for writer roles.
  resolveAppAccess(app, ownership.schema, []);
  if (
    typeof raw.verifySession !== 'function' ||
    typeof raw.resolveRows !== 'function' ||
    typeof raw.resolveMembershipRows !== 'function' ||
    (raw.now !== undefined && typeof raw.now !== 'function') ||
    (raw.presentation !== undefined && typeof raw.presentation !== 'function') ||
    (raw.readAudit !== undefined && typeof raw.readAudit !== 'function')
  )
    return denyTenant();
  const presentation = raw.presentation as TenantReadRuntimeOptions<Request>['presentation'];
  const readAudit = raw.readAudit as TenantReadRuntimeOptions<Request>['readAudit'];
  /* A role set's read grant, resolved once for this runtime and kept: every
     request resolved and filtered it afresh, though its answer depends on
     nothing but the App, this catalog and the roles, all fixed here — a field
     report's profile put it among the largest costs of a page. Keyed by the
     role set alone (sorted: a grant is a union, so order changes nothing),
     never by the person or the tenant: who reads which rows is the scope,
     composed per request and set beside the kept grant there, never kept in
     it. Marked stable, so pruning and checks over it are kept by identity
     too (columnGrants.ts); nothing changes these sets after they are made.
     Bounded, oldest out first: a role set is the App's, but a deployment
     can still be handed many. */
  const readGrants = new Map<string, ResourceAccess>();
  const readGrant = (roles: readonly string[]): ResourceAccess => {
    const set = [...new Set(roles)].sort();
    const key = JSON.stringify(set);
    const kept = readGrants.get(key);
    if (kept) return kept;
    tenantReadCounters.grants++;
    const grant = markStableGrant(
      tenantVisibleFields(ownership, { ...resolveAppAccess(app, ownership.schema, set), writable: new Set<string>() }),
    );
    if (readGrants.size >= READ_GRANTS) readGrants.delete(readGrants.keys().next().value!);
    readGrants.set(key, grant);
    return grant;
  };
  const verify = raw.verifySession as TenantReadRuntimeOptions<Request>['verifySession'];
  const membershipRows = raw.resolveMembershipRows as TenantReadRuntimeOptions<Request>['resolveMembershipRows'];
  const authoredRows = raw.resolveRows as TenantReadRuntimeOptions<Request>['resolveRows'];
  const now = tenantRuntimeClock((raw.now ?? Date.now) as () => number);
  const issuer = createTenantMembershipIssuer({
    ownership,
    deployment: raw.deployment as string,
    roles: raw.roles as readonly string[],
    maxLifetimeMs: raw.maxLifetimeMs as number,
    verifySession: verify,
    membership: { source: ownership.source, read: source.readMembership },
    now,
    ...(raw.admissions === undefined ? {} : { admissions: raw.admissions as AdmissionCache }),
  });
  let retired = false;
  let retirement: Promise<void> | undefined;
  const pendingRequests = new Set<Promise<void>>();

  const runtime = Object.freeze({
    /** Stop synchronously and drain accepted requests, including verification.
     * Never await retirement inside its request. This binding does not close. */
    retire(): Promise<void> {
      if (retirement) return retirement;
      retired = true;
      retirement = (async () => {
        try {
          await issuer.retire();
          await Promise.allSettled([...pendingRequests]);
        } catch {
          return denyTenant();
        }
      })();
      void retirement.catch(() => {});
      return retirement;
    },
    async withContext<T>(
      request: Request,
      selectors: readonly string[],
      callback: (context: TenantReadContext) => T | Promise<T>,
      guard?: TenantInvocationGuard,
    ): Promise<T> {
      if (retired || typeof callback !== 'function') return denyTenant();
      // Claimed here, once; a context opened inside a bounded one while it runs is refused (withBoundedReads).
      const slot = boundedRequest.getStore();
      if (slot?.live) return denyTenant();
      const bounded = slot !== undefined && !slot.claimed;
      if (slot) slot.claimed = true;
      if (bounded) slot.live = true;
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      // Reserve before authentication/clock/provider callbacks can retire us.
      pendingRequests.add(held);
      try {
        return await issuer.withMembership(
          request,
          selectors,
          async (principal) => {
            let active = true,
              accepting = true;
            let failed = false;
            // The first failure decides the answer: a database fault stays one
            // through every later denial it causes.
            let failure: unknown;
            let lastTime = principal.verifiedAt;
            const pending = new Set<Promise<void>>();
            const rideToken = {};
            let ridden = false,
              beside = false,
              ridingOpen = 0;
            let releaseFlags = () => {};
            const assertActive = () => {
              checkTenantInvocation(guard, principal);
              if (retired || !active || failed) return denyTenant();
              const instant = now();
              checkTenantInvocation(guard, principal);
              if (isPromise(instant)) void Promise.prototype.then.call(instant, undefined, () => {});
              if (
                retired ||
                !active ||
                failed ||
                typeof instant !== 'number' ||
                !Number.isSafeInteger(instant) ||
                instant < lastTime ||
                instant >= principal.validUntil
              )
                denyTenant();
              lastTime = instant;
            };
            /* The session and the invocation guard, around every accepted
             operation. The membership is not asked here: each operation's
             own snapshot revalidates it before its SQL (tenantReadSource.ts,
             `bind`), and asking again in a snapshot of its own, before and
             after, bought nothing but two more snapshots per read. */
            const revalidateSession = async () => {
              assertActive();
              const result = delivered(verify(request));
              const session = isPromise(result) ? await result : result;
              assertActive();
              tenantRecord(session, ['id', 'who', 'role']);
              tenantIdentifier(session.id, 1024);
              if (
                session.id !== principal.accountId ||
                typeof session.who !== 'string' ||
                (session.role !== undefined && typeof session.role !== 'string')
              )
                return denyTenant();
              const verified = revalidateTenantInvocation(guard, principal);
              if (isPromise(verified)) await verified;
              assertActive();
            };
            /* The release fence: the session, then the membership in a fresh
             snapshot of its own, after every accepted read has settled. */
            const revalidate = async () => {
              await revalidateSession();
              await source.assertCurrent(principal);
              assertActive();
            };
            const track = <A, R>(input: A, work: (captured: A) => Promise<R>, validate: (captured: A) => void): Promise<R> => {
              if (!accepting || !active || retired) return Promise.reject(new TenantContextError());
              if ((ridden || ridingOpen) && riding.getStore() !== rideToken) beside = true;
              let complete!: () => void;
              const reserved = new Promise<void>((resolve) => {
                complete = resolve;
              });
              pending.add(reserved);
              const operation = (async () => {
                try {
                  // Invalid accepted input poisons the invocation even if caught.
                  const captured = captureTenantData(input);
                  validate(captured);
                  /* Bounded, the session was asked before the first read and is asked again once the snapshot
                     has ended (withBoundedReads): asked here, between reads, a store that was slow to answer held
                     the snapshot open — and a connection of the pool with it — for as long as it took. */
                  if (bounded) assertActive();
                  else await revalidateSession();
                  const value = await work(captured);
                  const snapshot = captureTenantData(value);
                  if (bounded) assertActive();
                  else await revalidateSession();
                  return snapshot;
                } catch (error) {
                  /* A question the compiler could not write ran nothing: the
                     read is refused as the request's (requestFault), and the
                     context it was asked in stands. A denial still poisons. */
                  if (error instanceof PathError) throw recordRefusalCause(new TenantRequestFault(400, 'invalid_read'), error);
                  failed = true;
                  failure ??= error;
                  return denyTenantFor(error);
                }
              })();
              void operation.then(
                () => {
                  pending.delete(reserved);
                  complete();
                },
                () => {
                  pending.delete(reserved);
                  complete();
                },
              );
              return operation;
            };
            try {
              assertActive();
              admitTenant(principal.tenantId);
              const membershipResult = delivered(membershipRows(principal));
              const member = isPromise(membershipResult) ? await membershipResult : membershipResult;
              assertActive();
              // Granted to the roles this request acts under: a token's own (tenantApiRequest.ts).
              const acting = actingPrincipal(request, principal);
              // The tenant's shared profile, once: what `resolveRows`, `tenant.<column>` and the reader's zone read.
              const tenant = await readSharedProfile(source, app, principal.tenantId);
              assertActive();
              const { rows: authored } = await resolveTenantPolicyRows({
                app,
                ownership,
                principal: acting,
                tenant,
                bind: () => source.bindReads(principal, member),
                resolveRows: authoredRows,
                now,
                assertActive,
              });
              assertActive();
              // A row-scoped token (api.scopes) reads inside its key: folded into the authored rows, no read of its own.
              const apiScope = requestApiScope(app.api, request, denyTenant);
              const rows = composeTenantReadScope(
                ownership,
                principal,
                member,
                apiScope ? narrowAuthoredRows(ownership.schema, authored, apiScope) : authored,
              );
              // No snapshot yet: whatever reads next, an operation or the release fence, revalidates the membership first.
              await revalidateSession();
              const adapter: Adapter = Object.freeze({
                dialect: 'sqlite',
                introspect: async () => ownership.schema,
                close: async () => {},
                query: denyTenant,
                count: denyTenant,
                scopeReads: (scope: RowScope) => source.bindReads(principal, scope),
              });
              const connection = ownership.source.connection;
              const resource = (id: string) => {
                if (!Object.hasOwn(ownership.resources, id)) return denyTenant();
                return id;
              };
              const resources: RuntimeResources = {
                adapter,
                schema: ownership.schema,
                connections: [connection],
                toPhysical: (id) => ownership.resources[resource(id)],
                toLogical: catalog.toLogical,
                connectionFor: (id) => {
                  resource(id);
                  return connection;
                },
                toLogicalAt: (id, owner) => {
                  if (owner !== connection) return denyTenant();
                  return catalog.toLogical(id);
                },
                forConnection: (owner) => {
                  if (owner !== connection) return denyTenant();
                  return adapter;
                },
              };
              const grant = readGrant([...acting.roles]);
              const guarded = authorizeResources(
                resources,
                withTenantReadAudit(
                  { ...grant, rows },
                  {
                    app: app.id,
                    tenant: principal.tenantId,
                    actor: principal.accountId,
                    roles: acting.roles,
                    membership: principal.membershipId,
                    ...(apiScope ? { scope: apiScopeName(apiScope) } : {}),
                  },
                  readAudit,
                ),
                assertActive,
              );
              const reader = guarded.adapter;
              const data = Object.freeze<ScopedReads>({
                query: (input) =>
                  track(
                    input,
                    async (value) => withoutDiagnostics(await reader.query(value)),
                    (value) => assertStructuredReadFilter(value.filter, 'column'),
                  ),
                count: (table, filter, limit) =>
                  track(
                    { table, filter, limit },
                    (value) => reader.count(value.table, value.filter, value.limit),
                    (value) => assertStructuredReadFilter(value.filter, 'column'),
                  ),
                runView: (view, offset) =>
                  track(
                    { view, offset },
                    async (value) => withoutDiagnostics(await reader.runView!(value.view, value.offset)),
                    (value) => assertStructuredReadFilter(value.view.filter, 'path'),
                  ),
                // The bound travels into the statement: a count that stops at
                // `limit` rows reads at most that many, however large the tenant.
                countView: (view, limit) =>
                  track(
                    { view, limit },
                    (value) => reader.countView!(value.view, value.limit),
                    (value) => assertStructuredReadFilter(value.view.filter, 'path'),
                  ),
                runBreakdown: (definition, offset) =>
                  track(
                    { definition, offset },
                    async (value) => withoutDiagnostics(await reader.runBreakdown!(value.definition, value.offset)),
                    (value) => assertStructuredReadFilter(value.definition.filter, 'path'),
                  ),
                countBreakdown: (definition, limit) =>
                  track(
                    { definition, limit },
                    (value) => reader.countBreakdown!(value.definition, value.limit),
                    (value) => assertStructuredReadFilter(value.definition.filter, 'path'),
                  ),
                /* A sum or a group, read through the same guarded reader as `count`: the same rows, the same granted columns. */
                ...(reader.aggregate
                  ? {
                      aggregate: (request: AggregateRequest) =>
                        track(
                          request,
                          (value) => reader.aggregate!(value),
                          (value) => assertStructuredReadFilter(value.filter, 'column'),
                        ),
                    }
                  : {}),
                ...(reader.cte
                  ? {
                      cte: (request: CteRequest) =>
                        track(
                          request,
                          (value) => reader.cte!(value),
                          (value) => {
                            for (const step of value.with) assertStructuredReadFilter(step.filter, 'column');
                            assertStructuredReadFilter(value.query.filter, 'column');
                          },
                        ),
                    }
                  : {}),
              });
              const schema = captureScopeCatalog(guarded.schema);
              const headless = isHeadlessInvocation(guard);
              const capabilities = !headless && presentation ? captureTenantData(presentation(principal, schema)) : undefined;
              /* This tenant's zone, read under this context's own scope: no other context can be handed it (readerZone.ts).
                 This member's own locale, read the same way: under this context's scope, from their row. Neither
                 reads the other's answer, so both are asked at once, and both are settled before either failure
                 is told: no read of this context is left running behind it. */
              // A first admission its owner makes again (tenantInvocationAdmittedAgain): that one is the fence.
              const again = isAdmittedAgain(guard);
              const together = <R>(work: () => Promise<R>): Promise<R> => source.together(principal, work);
              /* What the callback's own `together` (a boot's, a composed page's) is handed where the request is not
                 bounded: the same one snapshot, whose end carries the release fence (TenantReadSource.togetherFenced)
                 instead of leaving it to a snapshot of its own once the reads are done — a round trip on every boot,
                 page load and compose. The fence only proves the membership after the reads it followed, so it is
                 trusted only while every read of this context was asked inside such a snapshot and had settled when
                 it ended; a read asked beside one, or after it, or a second snapshot open at once, and the caller
                 fences as it always did. A refused fence fails the callback as the separate one failed the request. */
              const fencedTogether = <R>(work: () => Promise<R>): Promise<R> => {
                if (bounded || again || riding.getStore() === rideToken) return together(work);
                if (pending.size || ridingOpen) beside = true;
                ridingOpen++;
                ridden = false;
                return source
                  .togetherFenced(principal, () => riding.run(rideToken, work), { lastWave: false })
                  .then((ran) => {
                    if (pending.size) beside = true;
                    ridden = ran.fenced;
                    return ran.value;
                  })
                  .finally(() => {
                    ridingOpen--;
                  });
              };
              /* Whether the membership was proved after every read, by the end of the snapshot they were on. */
              const fenceRode = () => ridden && !beside && ridingOpen === 0;
              const lastWave = () => source.lastWave();
              let output: T | undefined,
                callbackFailed = false,
                fault: TenantRequestFault | undefined;
              /* The context's reads and its callback, every accepted read settled; true once the session has been
               revalidated after them (bounded: once they are settled, the session is the caller's to ask after the
               snapshot ends), false where the callback or a read failed. */
              const answer = async (): Promise<boolean> => {
                let zone: string | undefined, locale: string | undefined;
                if (!headless) {
                  /* On one snapshot between them, as they are asked at once. */
                  /* Where `ui.timezone: { column: 'tenant.<column>' }` names the profile, it is the shared profile this request
                     read already, and a value it does not know as a zone is the App's, as an App-owned column's is. */
                  const named = zoneColumn(app.ui);
                  const fromProfile = named !== undefined && named.resource === 'tenant';
                  const needsZoneDb = named !== undefined && !fromProfile;
                  const needsLocaleDb = localeColumn(app.ui) !== undefined;
                  if (needsZoneDb || needsLocaleDb) {
                    if (bounded) source.lookAhead();
                    const [zoneRead, localeRead] = await (needsZoneDb && needsLocaleDb
                      ? together(() => Promise.allSettled([readZone(app.ui, schema, data.query), readLocale(app.ui, schema, data.query)]))
                      : Promise.allSettled([
                          needsZoneDb ? readZone(app.ui, schema, data.query) : Promise.resolve(undefined),
                          needsLocaleDb ? readLocale(app.ui, schema, data.query) : Promise.resolve(undefined),
                        ]));
                    if (zoneRead.status === 'rejected') throw zoneRead.reason;
                    if (localeRead.status === 'rejected') throw localeRead.reason;
                    zone = fromProfile ? readerZone(tenant[named.column] ?? undefined) : zoneRead.value;
                    locale = localeRead.value;
                  } else if (fromProfile) {
                    zone = readerZone(tenant[named.column] ?? undefined);
                  }
                }
                assertActive();
                const context = Object.freeze({
                  principal,
                  schema,
                  data,
                  together: fencedTogether,
                  lastWave,
                  ...(bounded ? { lookAhead: () => source.lookAhead() } : {}),
                  tenant,
                  ...(capabilities === undefined ? {} : { capabilities }),
                  ...(zone === undefined ? {} : { zone }),
                  ...(locale === undefined ? {} : { locale }),
                });
                liveRows.set(context, rows);
                /* What everything read through this context is made of: whose rows (the composed scope is one object
                   per scope and tenant, tenantReadScope.ts), which columns (the grant, one per role set) and the zone
                   and locale they are counted and said in. No person is in it but where the scope names one, so two
                   members under one scope are answered alike. An audited resource's reads write a row each and are
                   never kept, so a grant that audits any has none. */
                if (!grant.audited?.size)
                  keepTenantAnswerScope(context, { owners: [source, rows, grant], said: [principal.tenantId, zone ?? '', locale ?? ''] });
                keepTenantDraftReader(context, () => {
                  const every = Object.fromEntries(ownership.schema.tables.map((table) => [table.id, true] as const));
                  const scope = composeTenantReadScope(
                    ownership,
                    principal,
                    member,
                    apiScope ? narrowAuthoredRows(ownership.schema, every, apiScope) : every,
                  );
                  const reader = authorizeResources(
                    resources,
                    tenantVisibleFields(ownership, { readable: new Set(Object.keys(every)), writable: new Set<string>(), rows: scope }),
                    assertActive,
                  ).adapter;
                  return {
                    schema: ownership.schema,
                    reader: {
                      query: (input) =>
                        track(
                          input,
                          async (value) => withoutDiagnostics(await reader.query(value)),
                          (value) => assertStructuredReadFilter(value.filter, 'column'),
                        ),
                    },
                  };
                });
                elevatedReads.set(context, (tables) => {
                  for (const id of tables) resource(id);
                  const lifted = authorizeResources(
                    resources,
                    tenantVisibleFields(ownership, { readable: new Set(tables), writable: new Set<string>(), rows }),
                    assertActive,
                  );
                  const above = lifted.adapter;
                  return {
                    schema: captureScopeCatalog(lifted.schema),
                    reader: {
                      query: (input) =>
                        track(
                          input,
                          async (value) => withoutDiagnostics(await above.query(value)),
                          (value) => assertStructuredReadFilter(value.filter, 'column'),
                        ),
                      count: (table, filter, limit) =>
                        track(
                          { table, filter, limit },
                          (value) => above.count(value.table, value.filter, value.limit),
                          (value) => assertStructuredReadFilter(value.filter, 'column'),
                        ),
                      ...(above.aggregate
                        ? {
                            aggregate: (request: AggregateRequest) =>
                              track(
                                request,
                                (value) => above.aggregate!(value),
                                (value) => assertStructuredReadFilter(value.filter, 'column'),
                              ),
                          }
                        : {}),
                      ...(above.cte
                        ? {
                            cte: (request: CteRequest) =>
                              track(
                                request,
                                (value) => above.cte!(value),
                                (value) => {
                                  for (const step of value.with) assertStructuredReadFilter(step.filter, 'column');
                                  assertStructuredReadFilter(value.query.filter, 'column');
                                },
                              ),
                          }
                        : {}),
                    },
                  };
                });
                /* A flag's own fence would be a second snapshot beside the bounded one, and a session wait inside
                   it: refused there, as a context opened inside it is (withBoundedReads). No bounded route asks one. */
                releaseFlags = bindTenantFlagOwner(request, principal, bounded ? async () => denyTenant() : revalidate, assertActive);
                try {
                  /* A record no read here admits, or a read asked wrongly, is the
                 request's fault (TenantRequestFault): kept apart from every
                 other failure, which still denies the context. */
                  const kept = (error: unknown): T => {
                    fault = requestFault(error);
                    if (fault) return undefined as T;
                    throw error;
                  };
                  // Called synchronously, as ever: admission closes when it returns.
                  let returned: T | Promise<T>;
                  try {
                    returned = callback(context);
                  } catch (error) {
                    returned = kept(error);
                  }
                  const result = delivered(
                    isPromise(returned) ? (Promise.prototype.then.call(returned, undefined, kept) as Promise<T>) : returned,
                  );
                  output = isPromise(result) ? await result : result;
                } catch (error) {
                  callbackFailed = true;
                  failure ??= error;
                }
                // Reject newly submitted work, but drain everything accepted while
                // the callback was live before final revalidation/source release.
                accepting = false;
                await Promise.allSettled([...pending]);
                if (callbackFailed || failed) return false;
                if (!bounded) await revalidateSession();
                return true;
              };
              if (bounded && !again) {
                /* Every read on one snapshot, and the membership fence in the message that ends it, after the
                 session's (`withBoundedReads`); where it could not ride, in a snapshot of its own as below. */
                let answered = false;
                const ran = await source
                  .togetherFenced(principal, async () => {
                    try {
                      answered = await answer();
                    } catch (error) {
                      failure ??= error;
                    }
                    // A failure lets the snapshot go unfenced, and is told below.
                    if (!answered) throw new TenantContextError();
                    return answered;
                  })
                  .catch((error: unknown) => {
                    if (!answered) return undefined;
                    throw error;
                  });
                if (!ran) return denyTenantFor(failure);
                /* Both after every read, with the snapshot let go: the session, then the membership where its fence
                   could not ride the snapshot's end. Neither holds a connection while the other is asked. */
                try {
                  await revalidateSession();
                } catch (error) {
                  failure ??= error;
                  return denyTenantFor(failure);
                }
                if (!ran.fenced) await source.assertCurrent(principal);
                assertActive();
              } else {
                if (!(await answer())) return denyTenantFor(failure);
                if (!again) {
                  if (!fenceRode()) await source.assertCurrent(principal);
                  assertActive();
                }
              }
              if (fault) throw fault;
              return output as T;
            } finally {
              releaseFlags();
              accepting = false;
              await Promise.allSettled([...pending]);
              active = false;
            }
            // A read writes nothing, so kept evidence that met a refusal is admitted afresh once.
          },
          { retry: true },
        );
      } catch (error) {
        if (error instanceof TenantRequestFault) throw error;
        return denyTenantFor(error);
      } finally {
        if (bounded) slot.live = false;
        pendingRequests.delete(held);
        finish();
      }
    },
  });
  const allowedRoles = new Set(raw.roles as readonly string[]);
  const admissionsCache = raw.admissions as AdmissionCache | undefined;
  const deploymentName = raw.deployment as string;
  const maxLife = raw.maxLifetimeMs as number;
  discoveryAdmitters.set(runtime, async (request, record, verifiedAt, guard) => {
    if (retired) return denyTenant();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pendingRequests.add(held);
    try {
      const onHost = tenantHostIntentOf(request);
      if (onHost && onHost.tenant !== record.tenantId) return denyTenant();
      if (
        record.appId !== ownership.appId ||
        record.status !== 'active' ||
        record.tenantStatus !== 'active' ||
        !record.roles.length ||
        record.roles.some((role) => !allowedRoles.has(role))
      )
        return denyTenant();
      const instant = now();
      if (retired || !Number.isSafeInteger(instant) || instant < verifiedAt || instant >= record.validUntil) return denyTenant();
      const validUntil = Math.min(verifiedAt + maxLife, record.validUntil);
      if (instant >= validUntil) return denyTenant();
      const evidence: TenantMembershipEvidence = captureTenantData({
        appId: ownership.appId,
        accountId: record.accountId,
        tenantId: record.tenantId,
        source: ownership.source,
        deployment: deploymentName,
        membershipId: record.membershipId,
        membershipVersion: record.membershipVersion,
        tenantVersion: record.tenantVersion,
        roles: record.roles,
        verifiedAt,
        validUntil,
      });
      checkTenantInvocation(guard, evidence);
      const membershipResult = delivered(membershipRows(evidence));
      const memberScope = isPromise(membershipResult) ? await membershipResult : membershipResult;
      if (retired) return denyTenant();
      const profile = await readSharedProfile(source, app, evidence.tenantId);
      if (retired) return denyTenant();
      const { rows: policyScope, touched: policyDbTouched } = await resolveTenantPolicyRows({
        app,
        ownership,
        principal: actingPrincipal(request, evidence),
        tenant: profile,
        bind: () => source.bindReads(evidence, memberScope),
        resolveRows: authoredRows,
        now,
        assertActive: () => {
          if (retired) denyTenant();
        },
      });
      if (retired) return denyTenant();
      const apiScope = requestApiScope(app.api, request, denyTenant);
      composeTenantReadScope(
        ownership,
        evidence,
        memberScope,
        apiScope ? narrowAuthoredRows(ownership.schema, policyScope, apiScope) : policyScope,
      );
      readGrant(actingPrincipal(request, evidence).roles);
      const sessResult = delivered(verify(request as Request));
      const sess = isPromise(sessResult) ? await sessResult : sessResult;
      tenantRecord(sess, ['id', 'who', 'role']);
      tenantIdentifier(sess.id, 1024);
      if (sess.id !== evidence.accountId || typeof sess.who !== 'string' || (sess.role !== undefined && typeof sess.role !== 'string'))
        return denyTenant();
      const revalidated = revalidateTenantInvocation(guard, evidence);
      if (isPromise(revalidated)) await revalidated;
      if (app.auth?.tenancy?.shared?.length || policyDbTouched) await source.assertCurrent(evidence);
      const nowEnd = now();
      if (retired || !Number.isSafeInteger(nowEnd) || nowEnd < verifiedAt || nowEnd >= evidence.validUntil) return denyTenant();
      if (admissionsCache) {
        const slot = admissionsCache.find(request, evidence.accountId, evidence.tenantId);
        admissionsCache.keep(slot.key, evidence);
      }
      return evidence;
    } catch (error) {
      return denyTenantFor(error);
    } finally {
      pendingRequests.delete(held);
      finish();
    }
  });
  return runtime;
}
