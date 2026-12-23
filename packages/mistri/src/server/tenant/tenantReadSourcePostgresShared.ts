/**
 * Shared PostgreSQL read snapshots (`together` / `togetherFenced`), `lastWave`
 * release-fence pipelining, scoped reader binding, and batch execution
 * extracted from `tenantReadSource.ts`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ScopedReads } from '@mistriwork/engine/adapters/adapter.js';
import type { PostgresReadSnapshot } from '@mistriwork/engine/adapters/postgres.js';
import { primaryReads, replicaReadWanted } from '@mistriwork/engine/adapters/replicas.js';
import { createScopedReads } from '@mistriwork/engine/adapters/scoped/scopedReads.js';
import { isFixedScopeCatalog, type mapScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
import { isRowScopeSnapshot, snapshotRowScope, type RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { mapAppScopedReads } from '../app/appResources.js';
import {
  captureTenantData,
  denyTenant,
  denyTenantFor,
  recordRefusalCause,
  TenantContextError,
} from '@mistriwork/engine/server/evidence.js';
import { schemaMoved } from '@mistriwork/engine/adapters/postgresSchemaEpoch.js';
import { pipelinesAs, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { LOOK } from '@mistriwork/engine/adapters/postgresKeptReads.js';
import { isWitnessed, sayRead, sayUnkept, unwitnessed, type ReadOwner } from '@mistriwork/engine/adapters/readWitness.js';
import { PostgresTenantStates, type TenantState } from './tenantKeptAnswers.js';
import type { TenantOwnershipSnapshot } from './tenantOwnership.js';
import type { TenantStoreBinding } from './tenantStore.js';
import { physicalRowScope } from './tenantReadScope.js';
import { readBatch, refusedBefore, type PostgresLead as Lead, type PostgresReadFence as ReadFence } from './tenantReadSourceShared.js';
import { fenceKeyOf, fenceSqlFor } from './tenantReadSourcePostgresHelpers.js';
import type { PostgresReadTarget, Route, Snapshot, WholeLock } from './tenantReadSourcePostgresSnapshots.js';

/* Cross-handle bridge for a boot's shared snapshot (`togetherFenced`): lets `discovery.readTenantAddresses`
   on the exact same database/app/store/source (when no RLS backstop isolates OWNER) ride behind the boot's
   BEGIN in Flight 1 instead of opening a second connection and round trip. */
export const sharedAddressSnapshot = new AsyncLocalStorage<{
  readonly ownerKey: string;
  readonly isOpen: () => boolean;
  readonly queryRows: (sql: string) => Promise<Record<string, unknown>[]>;
}>();

/* The snapshot `together` shares, for the fence it was asked under: opened by the first read, held while its
   work runs. Reads find it by the async context they were asked in, never by an argument, so nothing a request
   says can point a read at another's snapshot; and only a read bound for the very same fence joins it. */
interface Shared {
  readonly readFence: ReadFence;
  readonly key: string;
  open: boolean;
  lease?: Promise<Snapshot>;
  readonly running: Set<Promise<unknown>>;
  /* Resolved once `together` has ended: the snapshot is let go then. */
  readonly ended: Promise<void>;
  /* `togetherFenced`'s: the release fence rides the message that ends the snapshot, once `ended` resolved. */
  fence: boolean;
  /* Settled once the snapshot is let go: whether the release fence rode its end, and held. */
  closed?: Promise<boolean>;
  /* `togetherFenced`'s alone: its fence may leave with the work's last wave of reads (`lastWave`). */
  readonly closable: boolean;
  /* Asked by `lastWave`: the fence leaves behind the next statement sent on the snapshot. */
  closing?: boolean;
  /* The fence, once it has left: the attestation it was sent under, and its answers. A read asked from then on
     is refused, and the request with it. */
  finishing?: { readonly standing: string; readonly answers: ReturnType<NonNullable<Snapshot['finish']>> };
  /* A read was asked after the fence left: the request is denied even where its work caught the refusal. */
  overrun?: boolean;
  /* `lookAhead`: the statement that opens the snapshot takes a look with it. */
  ahead?: boolean;
  /* The state this snapshot sees, once anything asked for it (tenantKeptAnswers.ts): one look answers all. */
  looked?: Promise<TenantState | undefined>;
  /* A kept answer's look, asked before anything was read: the state it found, and that the membership was proved
     beside it. Where nothing is read after it, that is the release fence. */
  alone?: Promise<TenantState | undefined>;
  stood?: boolean;
}

export function createPostgresSharedReadSupport(deps: {
  readonly url: string;
  readonly owned: TenantOwnershipSnapshot;
  readonly owner: TenantStoreBinding;
  readonly physicalSchema: ReturnType<typeof mapScopeCatalog>;
  readonly style: Awaited<ReturnType<import('@mistriwork/engine/adapters/postgres.js').PostgresAdapter['scopeStyle']>>;
  readonly toPhysical: (id: string) => string;
  readonly toLogical: (id: string) => string;
  readonly pinProfile: string;
  readonly hasOwnerTarget: boolean;
  readonly hasStandbys: () => boolean;
  /** The relations (`schema.name`) under a row policy of mistri's own: every tenant's table under the backstop. */
  readonly policed: ReadonlySet<string>;
  readonly active: () => void;
  readonly trusted: (target: PostgresReadTarget) => string | undefined;
  readonly targetForRoute: (route: Route) => PostgresReadTarget;
  readonly invoke: <A, R>(
    input: A,
    work: (captured: A, lease: Snapshot) => R | Promise<R>,
    fence?: (captured: A) => ReadFence,
    lead?: (captured: A) => Lead,
    alone?: boolean,
    route?: (captured: A) => Route,
    wholeLock?: WholeLock,
    beside?: string,
  ) => Promise<R>;
  readonly revalidateFence: (lease: Snapshot, fence: ReadFence) => Promise<void>;
  readonly assertFenceRows: (fence: ReadFence, rows: readonly Record<string, unknown>[]) => void;
  readonly fenceRoute: (fence: ReadFence) => Route;
}) {
  const {
    url,
    owned,
    owner,
    physicalSchema,
    style,
    toPhysical,
    toLogical,
    pinProfile,
    hasOwnerTarget,
    hasStandbys,
    policed,
    active,
    trusted,
    targetForRoute,
    invoke,
    revalidateFence,
    assertFenceRows,
    fenceRoute,
  } = deps;
  const fenceSql = (fence: ReadFence): string => fenceSqlFor(owned, owner, fence);

  // One compiled reader per admitted scope, tenant, platform, support or public. Each call
  // executes on the snapshot its own invocation leased, after revalidating
  // there the principal it was bound for.
  /* The physical scope each composed scope maps to. A composition is a snapshot, kept by the scope and the
     evidence it was composed from (tenantReadScope.ts), so the same request shape hands the same object back;
     a snapshot cannot change, and the mapping reads nothing else that can, so its mapped twin is kept with it.
     Anything else is mapped and checked afresh, as before. */
  const physicalScopes = new WeakMap<RowScope, RowScope>();
  const scoped = (scope: RowScope) => {
    /* Checked once here against the physical catalog, so the reader bound for each operation, and each of its
       statements, finds it checked (rowScope.ts) rather than copying it again. */
    let physicalScope = physicalScopes.get(scope);
    if (!physicalScope) {
      physicalScope = snapshotRowScope(physicalSchema, physicalRowScope(scope, toPhysical));
      if (isRowScopeSnapshot(scope) && isFixedScopeCatalog(physicalSchema)) physicalScopes.set(scope, physicalScope);
    }
    return (lease: PostgresReadSnapshot) =>
      mapAppScopedReads(
        createScopedReads(physicalSchema, physicalScope, style, async (sql, hint) => lease.execute(sql, hint)),
        { schema: owned.schema, toPhysical, toLogical },
      );
  };

  const sharing = new AsyncLocalStorage<Shared>();
  /* The release fence in the message that ends the shared snapshot (PostgresReadSnapshot.finish): its COMMIT, then
     the realm's fence in a fresh snapshot of its own, after every read on this one has settled. Store-only fences
     (tenant, platform, support) read only mistri.tenant_* / support_* and need no business-table LOCK TABLE; a
     public fence reads the tenant profile's intake column and locks only that profile table. Only on an attestation
     that stands, as a whole snapshot is (`on`), and heard as one: a fence that no longer holds refuses here. Where
     it cannot ride, the snapshot ends with a bare COMMIT and the caller fences as before. */
  const fenceNeedsPin = (fence: ReadFence) => fence.kind === 'public';
  const fenceStatement = (fence: ReadFence) => (fenceNeedsPin(fence) ? `${pinProfile}; ${fenceSql(fence)}` : fenceSql(fence));
  /* The fence's answers, heard: an attestation replaced while it was out is no fence (the caller fences again). */
  const fenceHeld = (
    answers: Awaited<ReturnType<NonNullable<Snapshot['finish']>>>,
    standing: string,
    fence: ReadFence,
    target: PostgresReadTarget,
  ): boolean => {
    const expected = fenceNeedsPin(fence) ? 2 : 1;
    if (answers.length !== expected) return denyTenant();
    if (target.attested !== standing) return false;
    assertFenceRows(fence, answers[expected - 1]!.rows);
    active();
    return true;
  };
  const releaseFence = async (lease: Snapshot, fence: ReadFence, target: PostgresReadTarget): Promise<boolean> => {
    const standing = trusted(target);
    if (standing === undefined || target.attested !== standing || !lease.finish) return false;
    return fenceHeld(await lease.finish(fenceStatement(fence)), standing, fence, target);
  };
  /* The shared snapshot, on the primary (or owner target for platform): begun as any fenced read begins (its fence
     in the BEGIN's flight where the attestation stands), proved once, and each read's rows held for that proof as
     `bind` holds them. */
  const openShared = (shared: Shared): Promise<Snapshot> =>
    new Promise<Snapshot>((resolve, reject) => {
      const route = fenceRoute(shared.readFence);
      const sharedTarget = targetForRoute(route);
      const held = primaryReads(() =>
        invoke(
          shared.readFence,
          async (fence, lease): Promise<boolean> => {
            /* What the reads on it are handed: never the snapshot's end, which is its owner's. */
            const { finish: _finish, behind: _behind, ...readable } = lease;
            /* After `lastWave`, the fence leaves behind the wave's statements: scheduled once the first of them is
               sent, for when the turn that sent them is done, so the rest of the wave, asked in that same turn,
               is sent before it. Pipelined, the fence then shares their flight; it is still run after them. Only
               on an attestation that stands, as `releaseFence` is; where it cannot ride, nothing leaves here and
               the snapshot ends as before. */
            let due: NodeJS.Immediate | undefined;
            let settledFence = false;
            const ride = () => {
              if (!shared.closing || shared.finishing || due || settledFence) return;
              due = setImmediate(() => {
                due = undefined;
                const standing = trusted(sharedTarget);
                if (settledFence || standing === undefined || sharedTarget.attested !== standing || !lease.finish) return;
                const answers = lease.finish(fenceStatement(fence));
                void answers.catch(() => {});
                shared.finishing = { standing, answers };
              });
            };
            const sending =
              <A extends unknown[], R>(send: (...args: A) => Promise<R>) =>
              (...args: A): Promise<R> => {
                const asked = send(...args);
                ride();
                return asked;
              };
            /* The snapshot's end: the fence that left with the last wave, heard once the snapshot is let go, or the
               one `releaseFence` sends now. A failed read is no fence either way: its request is denied. */
            const release = async (): Promise<boolean> => {
              settledFence = true;
              if (due) clearImmediate(due);
              const left = shared.finishing;
              if (!left) return shared.fence && (await releaseFence(lease, fence, sharedTarget));
              const answers = await left.answers;
              return shared.fence && fenceHeld(answers, left.standing, fence, sharedTarget);
            };
            if (!lease.fenced?.ahead) {
              await revalidateFence(lease, fence);
              const client: PgQuery = Object.freeze({
                query: sending((...args: unknown[]) =>
                  (lease.client.query as (...values: unknown[]) => Promise<unknown>)(...args),
                ) as PgQuery['query'],
              });
              pipelinesAs(client, lease.client);
              resolve(
                Object.freeze({
                  ...readable,
                  client,
                  execute: sending(lease.execute as (...values: unknown[]) => Promise<unknown>) as Snapshot['execute'],
                }),
              );
              await shared.ended;
              return release();
            }
            const proved = revalidateFence(lease, fence);
            void proved.catch(() => {});
            const gated = async <R>(asked: Promise<R>): Promise<R> => {
              const [read, membership] = await Promise.allSettled([asked, proved]);
              if (membership.status === 'rejected') throw membership.reason;
              if (read.status === 'rejected') throw read.reason;
              return read.value;
            };
            const query = sending((...args: unknown[]) =>
              ((lease.behind ?? lease.client).query as (...values: unknown[]) => Promise<unknown>)(...args),
            );
            const execute = sending(lease.execute as (...values: unknown[]) => Promise<unknown>);
            resolve(
              Object.freeze({
                ...readable,
                /* A store's read (the inbox's) asks the client: sent behind the BEGIN, and held for the proof as
                   every read is. */
                client: Object.freeze({
                  query: ((...args: unknown[]) => gated(query(...args))) as PgQuery['query'],
                }),
                execute: ((...args: unknown[]) => gated(execute(...args))) as Snapshot['execute'],
              }),
            );
            await shared.ended;
            /* A fence that already left is heard before the proof's refusal is, so no answer is left unheard. */
            const fencing = release();
            void fencing.catch(() => {});
            await proved;
            return fencing;
          },
          (fence) => fence,
          undefined,
          false,
          () => route,
        ),
      );
      shared.closed = held;
      held.catch(reject);
    });
  /* What a finished answer read is said from here (tenantKeptAnswers.ts), to whoever watches it being made: the
     state its own snapshot sees. Every read of an answer that is watched is on the shared snapshot, or is no part
     of one that is kept. */
  const states = new PostgresTenantStates(policed);
  const lookOn = (shared: Shared, lease: Snapshot, target: PostgresReadTarget): Promise<TenantState | undefined> =>
    (shared.looked ??= states.look(lease.client, target).catch(() => undefined));
  const watched = (shared: Shared, lease: Snapshot): Snapshot => {
    if (!isWitnessed()) return lease;
    // A replica's rows are of a state no look here speaks for, whichever of an answer's reads one takes.
    if (hasStandbys()) {
      sayUnkept();
      return lease;
    }
    const target = targetForRoute(fenceRoute(shared.readFence));
    return Object.freeze({
      ...lease,
      execute: (async (sql, hint) => {
        const rows = lease.execute(sql, hint);
        void rows.catch(() => {});
        /* Sent in the turn the read is, so the two are one flight and the fence behind them leaves after both. */
        const looked = states.speaksFor(sql.text, sql.params, lease.client, target) ? lookOn(shared, lease, target) : undefined;
        const answer = await rows;
        const state = await looked;
        if (state) sayRead(keeper, state);
        else sayUnkept();
        return answer;
      }) as Snapshot['execute'],
    });
  };
  /* Whether nothing has been committed since an answer saw `state`, and the person is still a member. Before anything
     is read, both leave in a message that is a snapshot of its own; past that, the look is on the request's. */
  const keeper: ReadOwner = Object.freeze({
    async stillStands(state: object): Promise<boolean> {
      const shared = sharing.getStore();
      if (!shared?.open || !shared.closable || shared.finishing) return false;
      const target = targetForRoute(fenceRoute(shared.readFence));
      if (hasStandbys() || !states.worthALook(state, target)) return false;
      let found: TenantState | undefined;
      /* On the snapshot where there is one, or is about to be: a reader held while its own request waits for a second
         is one a full pool never gives back. */
      if (shared.lease || shared.ahead) found = await onShared(shared, undefined, (_nothing, lease) => lookOn(shared, lease, target));
      else {
        // The catalog is attested by the read that finds it due, not by a look.
        if (trusted(target) === undefined) return false;
        found = await (shared.alone ??= invoke(
          shared.readFence,
          async (fence, lease) => {
            await revalidateFence(lease, fence);
            return lease.beside && states.said(lease.beside, target);
          },
          (fence) => fence,
          undefined,
          true,
          fenceRoute,
          undefined,
          LOOK,
        ));
        // Only where the answer is given: one read again is fenced after its reads.
        shared.stood = found === state;
      }
      states.looked(found === state);
      return found === state;
    },
  });
  const lookAhead = () => {
    const shared = sharing.getStore();
    if (shared?.closable && !shared.lease) shared.ahead = true;
  };
  /* The shared snapshot, opened by its first read: whoever watches that read hears of its rows, not of the connection. */
  const opened = (shared: Shared): Promise<Snapshot> => {
    if (shared.lease) return shared.lease;
    const lease = (shared.lease = unwitnessed(() => openShared(shared)));
    const target = targetForRoute(fenceRoute(shared.readFence));
    if (!shared.ahead || hasStandbys() || !states.warm(target)) return lease;
    return (shared.lease = lease.then((snapshot) => {
      void lookOn(shared, snapshot, target);
      return snapshot;
    }));
  };
  /* One read on the shared snapshot: its arguments captured as `invoke` captures them, counted until it settles
     (the snapshot ends only after every read on it has), and its failure mapped as any snapshot's is. */
  const onShared = <A, R>(shared: Shared, input: A, work: (captured: A, lease: Snapshot) => Promise<R>): Promise<R> => {
    let value: A;
    try {
      active();
      /* The fence left with what was asked as the last wave: a read asked after it would read past the state the
         fence proved, so the request is refused rather than answered from it. */
      if (shared.finishing) {
        shared.overrun = true;
        denyTenant(new Error('Tenant read snapshot ran a query after lastWave().'));
      }
      value = captureTenantData(input);
    } catch (error) {
      return refusedBefore(error);
    }
    const sharedTarget = targetForRoute(fenceRoute(shared.readFence));
    const operation = (async () => {
      try {
        const result = await work(value, await opened(shared));
        active();
        return result;
      } catch (error) {
        if (schemaMoved(error)) sharedTarget.attested = sharedTarget.checked = undefined;
        return denyTenantFor(error);
      }
    })();
    const settled = operation.then(
      () => {},
      () => {},
    );
    shared.running.add(settled);
    void settled.then(() => shared.running.delete(settled));
    return operation;
  };
  const togetherOf = async <T>(readFence: ReadFence, work: () => Promise<T>): Promise<T> => {
    if (typeof work !== 'function') return Promise.reject(new TenantContextError());
    /* Inside another `together` of this source: its snapshot is the one. */
    if (sharing.getStore()) return work();
    let captured: ReadFence;
    try {
      active();
      captured = captureTenantData(readFence);
    } catch (error) {
      return refusedBefore(error);
    }
    let end!: () => void;
    const shared: Shared = {
      readFence: captured,
      key: fenceKeyOf(captured),
      open: true,
      fence: false,
      closable: false,
      running: new Set(),
      ended: new Promise<void>((resolve) => {
        end = resolve;
      }),
    };
    try {
      return await sharing.run(shared, work);
    } finally {
      /* Asked from now on, a read takes a snapshot of its own; one already on this one is let finish first. */
      shared.open = false;
      while (shared.running.size) await Promise.allSettled([...shared.running]);
      end();
    }
  };
  const togetherFencedOf = async <T>(
    readFence: ReadFence,
    work: () => Promise<T>,
    options?: { readonly lastWave?: boolean },
  ): Promise<{ value: T; fenced: boolean }> => {
    if (typeof work !== 'function') return Promise.reject(new TenantContextError());
    /* Inside another `together` of this source: its snapshot is the one, and its owner fences. */
    if (sharing.getStore()) return { value: await work(), fenced: false };
    let captured: ReadFence;
    try {
      active();
      captured = captureTenantData(readFence);
    } catch (error) {
      return refusedBefore(error);
    }
    let end!: () => void;
    const shared: Shared = {
      readFence: captured,
      key: fenceKeyOf(captured),
      open: true,
      fence: false,
      /* A boot or a composed page asks many waves, and a read of one saying "last" must not send the fence ahead
         of the rest: only a request that declares its last wave (withBoundedReads) may. */
      closable: options?.lastWave !== false,
      running: new Set(),
      ended: new Promise<void>((resolve) => {
        end = resolve;
      }),
    };
    const ownKey = `${url}\0${owner.appId}\0${owner.storeId}\0${owner.source.id}`;
    const runShared = () =>
      !hasOwnerTarget
        ? sharedAddressSnapshot.run(
            {
              ownerKey: ownKey,
              isOpen: () => shared.open && !shared.finishing,
              queryRows: (sql) => onShared(shared, undefined, async (_q, lease) => (await lease.client.query(sql)).rows),
            },
            work,
          )
        : work();
    let value: T;
    try {
      value = await sharing.run(shared, runShared);
      /* Only an answer is fenced: a failure lets the snapshot go with a bare COMMIT. */
      shared.fence = true;
    } finally {
      shared.open = false;
      while (shared.running.size) await Promise.allSettled([...shared.running]);
      end();
    }
    /* Never opened (nothing read), or let go without the fence: the caller fences as before. A refused
       fence, or a database that failed to answer it, is the answer. Where a kept answer's look was all that was
       asked, the membership was proved beside it. */
    const fenced = shared.lease === undefined ? shared.stood === true : await shared.closed!;
    /* It asked more than it said its last wave was: an answer built past what the fence proved fails closed. */
    if (shared.overrun) return denyTenant(new Error('Tenant read snapshot ran a query after lastWave().'));
    return { value, fenced };
  };
  const markLastWave = () => {
    /* Only the fenced snapshot this context began, while its work runs: a nested `together`'s owner fences. */
    const shared = sharing.getStore();
    if (shared?.closable && shared.open) shared.closing = true;
  };
  /* A store's read the request's own context asks (its inbox: tenantHttp.ts names the lease's own): on the
     request's shared snapshot where one is open — its rows held for the fence that snapshot proves, as every
     read on it is — and on a snapshot of its own otherwise. It admits nobody either way; what it reads is named by
     the caller, and the snapshot it joins is only ever found in the async context the request itself began. */
  const inRequest = <A, R>(input: A, work: (captured: A, lease: Snapshot) => Promise<R>): Promise<R> => {
    sayUnkept();
    const shared = sharing.getStore();
    if (shared?.open && !(hasStandbys() && replicaReadWanted())) return onShared(shared, input, work);
    // A store's rows, which no policy binds: no tenant is needed to read them.
    return invoke(input, work, undefined, undefined, false, () => null);
  };
  const bind = (
    scope: RowScope,
    revalidate: (lease: Snapshot) => Promise<void>,
    fence: ReadFence | undefined,
    /* Where each of its snapshots reads (`snapshot`): the tenant its scope is for, or OWNER for the platform's. */
    route: Route,
  ): ScopedReads => {
    const reads = scoped(scope);
    const fenceKey = fence === undefined ? undefined : fenceKeyOf(fence);
    const run = <A extends unknown[], R>(args: A, work: (bound: ScopedReads, ...args: A) => Promise<R>) => {
      /* Asked inside `together` for this same fence: on its snapshot, which proved the fence once. One
         that wants a replica keeps to one, on a snapshot of its own (the shared one is the primary's). */
      const shared = fenceKey === undefined ? undefined : sharing.getStore();
      if (shared?.open && shared.key === fenceKey && !(hasStandbys() && replicaReadWanted()))
        return onShared(shared, args, (capturedArgs, lease) => work(reads(watched(shared, lease)), ...capturedArgs));
      sayUnkept();
      return invoke(
        args,
        async (capturedArgs, next) => {
          if (!next.fenced?.ahead) {
            await revalidate(next);
            return work(reads(next), ...capturedArgs);
          }
          /* The fence is on its way with the BEGIN: the read is sent now, behind it in the same flight,
             and its rows wait for the fence's answer. A refusal there is the answer, whatever the read
             said; the read's own failure is heard only once the fence held. The SQL is the scope's,
             compiled from this evidence alone, so what it reads is this realm's whatever the answer. */
          const proved = revalidate(next);
          void proved.catch(() => {});
          const answer = Promise.resolve().then(() => work(reads(next), ...capturedArgs));
          void answer.catch(() => {});
          await proved;
          return answer;
        },
        fence === undefined ? undefined : () => fence,
        undefined,
        false,
        () => route,
      );
    };
    return Object.freeze({
      query: (request) => run([request] as [typeof request], (bound, value) => bound.query(value)),
      count: (table, filter, limit) =>
        run([table, filter, limit] as [typeof table, typeof filter, typeof limit], (bound, id, value, boundLimit) =>
          bound.count(id, value, boundLimit),
        ),
      runView: (view, offset) =>
        run([view, offset] as [typeof view, typeof offset], (bound, value, boundOffset) => bound.runView(value, boundOffset)),
      // The bound reaches the statement: never counted past it.
      countView: (view, limit) =>
        run([view, limit] as [typeof view, typeof limit], (bound, value, boundLimit) => bound.countView(value, boundLimit)),
      runBreakdown: (breakdown, offset) =>
        run([breakdown, offset] as [typeof breakdown, typeof offset], (bound, value, boundOffset) =>
          bound.runBreakdown(value, boundOffset),
        ),
      countBreakdown: (breakdown, limit) =>
        run([breakdown, limit] as [typeof breakdown, typeof limit], (bound, value, boundLimit) => bound.countBreakdown(value, boundLimit)),
      // On the same snapshot, under the same fence, as `count` is.
      aggregate: (request) =>
        run([request] as [typeof request], (bound, value) =>
          bound.aggregate ? bound.aggregate(value) : Promise.reject(new TenantContextError()),
        ),
      cte: (request) =>
        run([request] as [typeof request], (bound, value) => (bound.cte ? bound.cte(value) : Promise.reject(new TenantContextError()))),
    } satisfies ScopedReads);
  };
  /* A batch is one leased snapshot, revalidated once, its reads on that lease. When `fenceRelease` is true, the
     release fence rides the COMMIT that ends the snapshot, turning advisoryReads' 3 flights into 2. */
  const batchCore = <C, T>(
    input: C,
    open: (captured: C, lease: Snapshot) => Promise<RowScope>,
    work: (reads: ScopedReads) => T | Promise<T>,
    fence: ((captured: C) => ReadFence) | undefined,
    /* For a fenced batch whose check rides with its BEGIN (`fenced.ahead`): the scope, composed from the
       evidence alone, and the revalidation, asked of the same flight rather than waited on before the reads. */
    ahead: Readonly<{ scope: (captured: C) => RowScope; proof: (captured: C, lease: Snapshot) => Promise<void> }> | undefined,
    route: (captured: C) => Route,
    fenceRelease = false,
    lastWave = false,
  ): Promise<{ value: T; fenced: boolean }> => {
    if (typeof work !== 'function') return Promise.reject(new TenantContextError());
    sayUnkept();
    let own: { error: unknown } | undefined;
    const heard = (error: unknown) => {
      own = { error };
    };
    return invoke(
      input,
      async (captured, lease) => {
        const readFence = fenceRelease && fence ? fence(captured) : undefined;
        const target = readFence ? targetForRoute(route(captured)) : undefined;
        let finishing: { readonly standing: string; readonly answers: ReturnType<NonNullable<Snapshot['finish']>> } | undefined;
        let due: NodeJS.Immediate | undefined;
        let settledFence = false;
        let overrun = false;
        const finishWithFence = async (value: T): Promise<{ value: T; fenced: boolean }> => {
          settledFence = true;
          if (due) clearImmediate(due);
          if (!readFence || !target) return { value, fenced: false };
          if (overrun) return denyTenant(new Error('Tenant read snapshot ran a query after lastWave().'));
          if (finishing) {
            const answers = await finishing.answers;
            return { value, fenced: fenceHeld(answers, finishing.standing, readFence, target) };
          }
          const fenced = await releaseFence(lease, readFence, target);
          return { value, fenced };
        };
        if (!ahead || !lease.fenced?.ahead) {
          const value = await readBatch(scoped(await open(captured, lease))(lease), active, work, heard);
          return finishWithFence(value);
        }
        const ride = () => {
          if (!lastWave || !readFence || !target || finishing || due || settledFence) return;
          due = setImmediate(() => {
            due = undefined;
            const standing = trusted(target);
            if (settledFence || standing === undefined || target.attested !== standing || !lease.finish) return;
            const answers = lease.finish(fenceStatement(readFence));
            void answers.catch(() => {});
            finishing = { standing, answers };
          });
        };
        /* `work` reads at once, behind the BEGIN and the fence in one flight, and no read's rows reach it
           before the fence's answer has: a refusal there is every read's answer, whatever the read said,
           and the batch's, though it asked nothing at all. */
        const proved = ahead.proof(captured, lease);
        void proved.catch(() => {});
        const held = async <R>(asked: Promise<R>): Promise<R> => {
          const [read, membership] = await Promise.allSettled([asked, proved]);
          if (membership.status === 'rejected') throw membership.reason;
          if (read.status === 'rejected') throw read.reason;
          return read.value;
        };
        const gated: Snapshot = Object.freeze({
          ...lease,
          execute: ((...args: unknown[]) => {
            if (finishing) {
              overrun = true;
              return Promise.reject(
                recordRefusalCause(new TenantContextError(), new Error('Tenant read snapshot ran a query after lastWave().')),
              );
            }
            const asked = (lease.execute as (...values: unknown[]) => Promise<unknown>)(...args);
            ride();
            return held(asked);
          }) as Snapshot['execute'],
        });
        const [answer, membership] = await Promise.allSettled([
          readBatch(scoped(ahead.scope(captured))(gated), active, work, heard),
          proved,
        ]);
        /* Whatever `work` made of a held read — availability turns a failed one into "temporarily unavailable" —
           a refused fence is the answer, as it was when the fence was read first. */
        if (membership.status === 'rejected') {
          settledFence = true;
          if (due) clearImmediate(due);
          if (finishing) await finishing.answers.catch(() => {});
          own = undefined;
          throw membership.reason;
        }
        if (answer.status === 'rejected') {
          settledFence = true;
          if (due) clearImmediate(due);
          if (finishing) await finishing.answers.catch(() => {});
          throw answer.reason;
        }
        return finishWithFence(answer.value);
      },
      fence,
      undefined,
      false,
      route,
    ).catch((error: unknown) => {
      throw own ? own.error : error;
    });
  };
  const batch = <C, T>(
    input: C,
    open: (captured: C, lease: Snapshot) => Promise<RowScope>,
    work: (reads: ScopedReads) => T | Promise<T>,
    fence: ((captured: C) => ReadFence) | undefined,
    ahead: Readonly<{ scope: (captured: C) => RowScope; proof: (captured: C, lease: Snapshot) => Promise<void> }> | undefined,
    route: (captured: C) => Route,
  ): Promise<T> => batchCore(input, open, work, fence, ahead, route, false).then((res) => res.value);
  // Arguments captured now, as `invoke` captures them; no snapshot is leased.
  const bindLater = <A>(input: A, make: (captured: A) => ScopedReads): Promise<ScopedReads> => {
    try {
      active();
      return Promise.resolve(make(captureTenantData(input)));
    } catch (error) {
      return refusedBefore(error);
    }
  };

  return {
    togetherOf,
    togetherFencedOf,
    markLastWave,
    lookAhead,
    inRequest,
    bind,
    batchCore,
    batch,
    bindLater,
  };
}
