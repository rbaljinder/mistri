/**
 * The `--jobs` host: the one loop owner in a process. It opens the job store
 * and one delivery store per job destination on the jobs' source, activates
 * one publisher per destination and one runner, and drives them with a
 * `setTimeout` chain, never `setInterval`: again at once after work, and
 * never two cycles at a time. A command in this process that writes facts,
 * or a job enqueued here, wakes it (commandEventSignal.ts), and on
 * PostgreSQL so does one in any other process, by LISTEN/NOTIFY
 * (postgresCommandEventWake.ts), so new work is picked up at once.
 *
 * Idle, it waits for the next thing due, which an idle cycle reads in one
 * statement per store (`standing`): a job's `runAt`, a retry, a lease running
 * out, the next slot of a job at times, the next timer sweep. While it hears
 * every write — PostgreSQL with its LISTEN in place, and no flow tail, whose
 * history rows announce nothing — that is the whole wait, up to a fallback of
 * minutes (`QUIET_MS`). Otherwise (SQLite, which another process may write;
 * a listener down or behind a transaction-mode pooler; work past due that
 * the cycle could not take) it polls: a second, then twice as long each
 * time nothing moved, up to a ceiling (`nextIdleWait`). An idle cycle once
 * polled a second apart, some sixty statements a second against a metered
 * PostgreSQL doing nothing; its readiness snapshot inspected pages of waiting
 * rows, each verified against its attempt history, every five seconds.
 *
 * A store that fails before anything is claimed or sent costs a cycle, not
 * the worker: the cycle reports unavailable and the next poll tries again.
 * A publisher or runner halts only where the outcome is in doubt — a lost
 * acknowledgement, a handler that outlived its lease — and then stays
 * halted; readiness says so, and a restart is the recovery. Recreating one
 * in-process would evade the bounds that halted it. Shutdown runs in one order: stop claiming, halt the runner
 * (aborting in-flight command signals), stop the publishers, close the
 * stores; the caller then closes the adapters.
 */
import type { EventDeliveryStore } from '../../adapters/events/eventDeliveryContract.js';
import { appClockOffset } from '@mistriwork/engine/server/http/clock.js';
import type { FlagRequestRuntime } from '../flags/requestRuntime.js';
import { onCommandEvents } from '../../adapters/events/commandEventSignal.js';
import { listenForCommandEvents, wakeListenUrl, type CommandEventListener } from '../../adapters/events/postgresCommandEventWake.js';
import { openSqliteEventDeliveryStore } from '../../adapters/events/eventDeliveryStore.js';
import { EventDeliveryDestinationChanged } from '../../adapters/events/eventDeliveryTypes.js';
import { openPostgresEventDeliveryStore } from '../../adapters/events/postgresEventDeliveryStore.js';
import { openSqliteJobStore } from '../../adapters/jobs/jobStore.js';
import type { JobStore } from '../../adapters/jobs/jobStoreContract.js';
import { openPostgresJobStore } from '../../adapters/jobs/postgresJobStore.js';
import { openSqliteWorkflowStore } from '../../adapters/workflows/workflowStore.js';
import type { WorkflowStore } from '../../adapters/workflows/workflowStoreContract.js';
import { openPostgresWorkflowStore } from '../../adapters/workflows/postgresWorkflowStore.js';
import { sweepOverdueWorkflows, workflowHandlers, workflowTransport, type WebhookSource } from '../workflows/workflowHost.js';
import { decisionHandlers } from '../decide/decideHost.js';
import { connectionFailure } from '../storeConnection.js';
import { workflowJobId } from '../workflows/workflowKeys.js';
import { createWorkflowOperator, type WorkflowOperator } from '../workflows/workflowOperator.js';
import {
  deliveryQueueOperator,
  jobQueueOperator,
  jobScheduleOperator,
  type DeliveryQueueOperator,
  type JobQueueOperator,
  type JobScheduleOperator,
} from '../operations/queueOperator.js';
import { RUNTIME_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { sharedPgConnections } from '@mistriwork/engine/adapters/postgresPool.js';
import type { CommandJournalAppScope } from '../../adapters/commands/commandJournalTypes.js';
import type { AppDef } from '../../shared/app.js';
import { loadAppRuntimeResources } from '../app/appRuntimeResources.js';
import type { StoreTarget } from '../commands/appCommandEvents.js';
import { bindHttpBusinessCommands } from '../commands/businessCommandLoader.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import { activateEventProducer, type EventProducer } from '../events/eventProducer.js';
import type { ReadinessCheckInput, ReadinessCode } from '../operations/operations.js';
import { createJobAuthorizer } from './jobAuthorization.js';
import {
  everySlotKey,
  everyTenantSlotKey,
  jobHandlers,
  jobTransport,
  type JobAttemptBinding,
  type JobCommandBinding,
} from './jobCommands.js';
import { JOB_SERVICE_ID, type JobDeployment } from './jobLoader.js';
import { JobDeclarationError, type CapturedJob, type CapturedJobModule, type MachineTimer } from './jobModule.js';
import { createJobRunner, type JobAuthorizationRequest, type JobAuthorizer } from './jobRunner.js';
import { defineJobHandler, JobRejected, type AnyJobDefinition } from './jobs.js';
import { inZone, latestSlot, nextSlot, type JobEvery } from './jobSchedule.js';
import { createHash } from 'node:crypto';
import { attemptEnded, enqueueManualRun, findRun, jobToRun } from './jobManualRun.js';
import { AppAccessDenied } from '../app/appAccess.js';
import type { HttpAppPolicy } from '../policy/appPolicyHttp.js';
import { createFlowTail, type FlowChangeReader } from '../workflows/flowTail.js';
import { flowRunsAccess, provideFlowRuns } from '../workflows/flowRuns.js';
import { onSharedInvalidation } from '../cache/sharedCache.js';
import {
  advisoryLockKeyForNamespace,
  createPostgresAdvisoryLeaderElector,
  createPostgresLeaseLeaderElector,
  type PostgresAdvisoryLeaderElector,
} from './leaderElection.js';

interface JobHostOptions {
  readonly module: CapturedJobModule;
  readonly deployment: JobDeployment;
  readonly target: StoreTarget;
  /** A direct PostgreSQL URL to hold `LISTEN` on when `target` goes through a transaction-mode pooler, which cannot. */
  readonly listen?: string;
  /** The registry the App's commands are registered in: a workflow's steps run commands by name, at the versions it holds. */
  readonly commands?: BusinessCommandRegistry;
  /** The webhook connections a workflow's `w.call` reaches, by name. */
  readonly webhooks?: WebhookSource;
  /** The App as it is loaded now: each attempt is authorized against it. */
  readonly app: () => AppDef;
  /** A command binding for one attempt: over the current App, or a tenant App's service principal. */
  readonly bind: JobAttemptBinding;
  /** A further condition every attempt meets, asked after its grants and before
   * its handler: a tenant App's jobs ask that the anchors their command fences
   * are active, and keep the versions they read for the attempt's fence. */
  readonly admit?: (request: JobAuthorizationRequest) => Promise<boolean>;
  /** The maintenance steps that provision the stores, named in the refusal. */
  readonly provisioning?: string;
  /** Injected in tests. PostgreSQL stores then keep the caller's clock rather than the database's. */
  readonly now?: () => number;
  /** The first wait after an idle cycle. */
  readonly idleMs?: number;
  /** The longest an idle host waits between cycles: given, it bounds the wait for what is due too. */
  readonly maxIdleMs?: number;
  /** false: only another process's wake reaches it. Tests use it to prove LISTEN/NOTIFY alone. */
  readonly wakeInProcess?: false;
  /** A tenant App's active tenants, asked at each slot of a job at times with
   * `realm: 'tenant'`: each gets its own run, carrying its tenant. */
  readonly tenants?: () => Promise<readonly string[]>;
  /** The same tenants, each with its zone (the App's own where its profile names none it knows): whom a job on
   * each tenant's zone (`timezone: 'tenant'`) runs for, grouped by zone. */
  readonly tenantZones?: () => Promise<readonly Readonly<{ id: string; zone: string }>[]>;
  /** The same tenants, each with its own `every` for a job that reads one per tenant (`every: { column, default }`):
   * already in the tenant's zone, and the job's default where its value does not parse. */
  readonly tenantSchedules?: (job: Pick<CapturedJob, 'id' | 'every'>) => Promise<readonly Readonly<{ id: string; every: JobEvery }>[]>;
  /** The new history rows of the resources whose flows a runner of this module runs (workflows/flowTail.ts). */
  readonly flowChanges?: FlowChangeReader;
  /** The records a machine timer is due on: in its state since at or before `cutoff` (appMachine.ts `after`).
   * On a tenant App each carries the tenant its row's owner column names, read by the server (tenantJobs.ts). */
  readonly sweep?: (
    timer: MachineTimer,
    cutoff: Date,
    /** The principal the timer's job runs as: under a row policy, the records it may find are its. */
    runAs: string,
  ) => Promise<readonly Readonly<{ key: Readonly<Record<string, string | number>>; since: string; tenantId?: string }>[]>;
  /** The server's own work at times, beside the module's jobs (a bucket's daily sweep). */
  readonly builtIn?: readonly BuiltInJob[];
  /** What the module's decisions decide with (decide/decideHost.ts): their `decide-` jobs run through it. */
  readonly decide?: import('../decide/decideHost.js').DecisionRuntime;
  /** The App's jobs at times and its timers are never enqueued on their own: only `runNow` runs one. The test host's
   * `startTestApp({ jobs: 'manual' })`, so a job at ten past cannot fire in the middle of a test. Event jobs, workflows
   * and the server's own work still run. Unsaid, MISTRI_JOBS=manual under NODE_ENV=test says it (`heldByTest`). */
  readonly manual?: boolean;
}

/** MISTRI_JOBS=manual, which only a test's server reads (NODE_ENV=test, as http/testControl.ts): a deployment that set
    it by mistake still runs its schedule rather than silently none. */
const heldByTest = (env: NodeJS.ProcessEnv): boolean => env.NODE_ENV === 'test' && env.MISTRI_JOBS === 'manual';

/**
 * Work the server schedules for itself, beside an App's jobs: enqueued slot
 * by slot as a job at times is, under the key every process computes alike,
 * so the store keeps one run of each slot and one runner holds it at a time
 * (its lease); run by the same runner, granted by the server rather than a
 * principal, since no command and no person is behind it.
 */
export interface BuiltInJob {
  /** Outside every App's job names: `mistri-…`. */
  readonly id: string;
  readonly every: JobEvery;
  /** 'tenant': on a tenant App's host, one run per active tenant at each slot, given its tenant. */
  readonly realm?: 'tenant';
  run(tenantId?: string): Promise<void>;
}
/** A built-in job's actor in the job store's provenance. */
const BUILT_IN_ACTOR = 'service:mistri';

/** How often a machine timer looks for the records that have waited long enough. */
const SWEEP_MS = 60_000;

export interface JobHost {
  /** The `jobs` and `events.delivery` checks, from the last snapshot and the live worker states. */
  readiness(): readonly ReadinessCheckInput[];
  /** The instances an operator may list, cancel and retry; present when the module declares workflows. */
  readonly workflows?: WorkflowOperator;
  /** Declared recurring jobs (`every` / `defineScheduledReport`) and bounded manual triggering; present when the module declares `every` jobs. */
  readonly schedules?: JobScheduleOperator;
  /** The job store and each delivery destination, as an operator lists and redrives them (the Console's Operations room). */
  readonly queue: Readonly<{ jobs: JobQueueOperator; deliveries: readonly DeliveryQueueOperator[] }>;
  /** One cycle: each publisher delivers what is due, then the runner claims. True when anything moved. */
  tick(): Promise<boolean>;
  start(): void;
  /** Look again soon, and poll from the shortest wait: something may have been written. */
  wake(): void;
  /**
   * A job at times run once now, as its next slot would run it — the same runner, principal and grants, at the
   * host's clock, a manual run as `mistri jobs run` enqueues one (jobManualRun.ts) — and the attempt's end: for a
   * test (testing/host.ts `runJob`), never on a schedule's behalf. A job per tenant runs for the tenant named, as
   * that tenant's slot would; a job on the platform takes none. A timer (`at-<resource>-<column>`) is swept now
   * instead, and every record it finds due is run, page after page: `ran` says how many, and the state is the first
   * run's that did not succeed.
   */
  runNow(job: string, timeoutMs?: number, tenantId?: string): Promise<Readonly<{ state: string; code: string | null; ran?: number }>>;
  stop(): Promise<void>;
}

/** The longest an idle host that polls waits between cycles, unless told otherwise. */
const MAX_IDLE_MS = 30_000;
/** The longest an idle host that hears every write waits: a fallback, for a notification lost with its connection. */
const QUIET_MS = 5 * 60_000;
/* How long a job on each tenant's zone goes without reading the tenants' zones again: a tenant that joins or moves
   zone is seen within it. */
const ZONE_READ_MS = 15 * 60_000;

/** The wait before the next cycle: none after work, else double the last idle wait, from `idleMs` up to `maxIdleMs`. */
export function nextIdleWait(last: number | undefined, worked: boolean, idleMs: number, maxIdleMs: number): number {
  if (worked) return 0;
  const ceiling = Math.max(idleMs, maxIdleMs);
  return last === undefined || last <= 0 ? idleMs : Math.min(ceiling, last * 2);
}

/** How soon a wake looks: long enough for the writing transaction to have committed, usually. */
const WAKE_MS = 50;

/** An attempt's command binding over the registry's sources and the App
 * loaded now, exactly as an HTTP command request binds; its leases are
 * returned when the attempt ends. A row-policy App's attempt is its
 * principal's under the policy instead: the commands bound to the rows the
 * policy gives `service:<runAs>`, held until the attempt releases them. */
export function registryJobBinding(
  options: Readonly<{
    registry: Registry;
    app: () => AppDef;
    owner: string;
    commands: BusinessCommandRegistry;
    events?: CommandJournalAppScope;
    flagRuntime?: () => FlagRequestRuntime | undefined;
    /** A row-policy App's policy as it serves now: absent while it restarts after a save. */
    policy?: () => HttpAppPolicy | undefined;
  }>,
): (context?: Parameters<JobAttemptBinding>[0], runAs?: string) => Promise<JobCommandBinding> {
  const { registry, flagRuntime } = options;
  return async (context, runAs) => {
    const releases: Array<() => void> = [];
    let active = true;
    const generation = Object.freeze({});
    const assertCurrent = () => {
      if (!active || context?.signal.aborted) throw new Error('Job attempt retired.');
    };
    const release = () => {
      active = false;
      for (const done of releases.splice(0).reverse()) done();
    };
    try {
      let binding: JobCommandBinding['binding'];
      if (options.policy) binding = await policyBinding(options.policy(), runAs, (done) => releases.push(done));
      else {
        const app = options.app();
        const resources = await loadAppRuntimeResources(registry, app, options.owner, (id) => releases.push(registry.lease(id)));
        binding = bindHttpBusinessCommands(
          app,
          options.commands,
          resources,
          (id) => registry.configOf(id)?.writable === true,
          options.events,
        ).binding;
      }
      return {
        binding,
        release,
        async captureFlags(actor) {
          assertCurrent();
          const runtime = flagRuntime?.();
          if (!runtime) return undefined;
          if (actor.kind !== 'service') throw new Error('Service attempt required.');
          const capture = await runtime.attempt(generation, {
            actor: { ...actor, kind: 'service' },
            generation,
            realm: 'app',
            tenantId: null,
            assertCurrent,
            current: async () => assertCurrent(),
          });
          return capture.captureFlags(actor);
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  };
}

/**
 * A service's commands under the row policy, for as long as the attempt holds
 * them: the policy's own invocation stays open until `hold`'s release runs,
 * so retiring the policy waits for the attempt, and the attempt's commands
 * are refused once it ends. A principal the policy does not name is refused
 * for good; a policy that is restarting, or a resolveRows that threw, is
 * tried again on the job's own retries.
 */
async function policyBinding(
  policy: HttpAppPolicy | undefined,
  runAs: string | undefined,
  hold: (release: () => void) => void,
): Promise<JobCommandBinding['binding']> {
  if (!policy) throw new Error('The row policy is starting again; the attempt is tried again.');
  if (runAs === undefined || !policy.services.includes(runAs)) throw new AppAccessDenied();
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  hold(end);
  return await new Promise<JobCommandBinding['binding']>((resolve, reject) => {
    let bound = false;
    policy
      .withService(runAs, async (_context, commands) => {
        if (!commands) throw new AppAccessDenied();
        bound = true;
        resolve(commands);
        await ended;
      })
      .catch((error: unknown) => {
        // Once bound, a failure is the command's own, already answered to the attempt.
        if (!bound)
          reject(
            error instanceof AppAccessDenied
              ? new Error('The row policy did not give the service its rows; the attempt is tried again.')
              : error,
          );
      });
  });
}

/** Deliveries one publisher may make in a cycle before the runner's turn. */
const DELIVERIES_PER_CYCLE = 16;
/** How often, at most, the readiness snapshot reads the stores. */
const SNAPSHOT_MS = 5_000;
/** Due work older than this many leases is a backlog. */
const BACKLOG_LEASES = 5;

export async function openJobHost(options: JobHostOptions): Promise<JobHost> {
  const { module, deployment, target } = options;
  const builtIn = options.builtIn ?? [];
  for (const job of builtIn)
    if (module.jobs.has(job.id) || !job.id.startsWith('mistri-'))
      throw new JobDeclarationError(`Jobs: "${job.id}" is the server's own job; an App's jobs are named otherwise.`);
  const now = options.now ?? Date.now,
    idleMs = options.idleMs ?? 1_000,
    maxIdleMs = options.maxIdleMs ?? MAX_IDLE_MS,
    quietMs = options.maxIdleMs ?? QUIET_MS;
  const clock = options.now ? ('caller' as const) : ('database' as const);
  const manual = options.manual ?? heldByTest(process.env);
  // A tenant App's host is the one that knows its tenants: its workflows keep each tenant's instances apart.
  const tenancy = options.tenants !== undefined;
  const pg = 'postgres' in target ? sharedPgConnections(target.postgres, RUNTIME_STORE_POOL) : undefined;
  const deliveries: Array<{ job: string; store: EventDeliveryStore; producer: EventProducer; kind: 'job' | 'workflow'; name: string }> = [];
  let opened: JobStore | undefined;
  let workflows: WorkflowStore | undefined;
  /* What was being opened when it failed: "could not be opened" named no store, and the one a new event job adds is the
     delivery destination, which is not the one an older App already had. */
  let opening = 'the job store';
  try {
    const store = pg
      ? await openPostgresJobStore(pg, deployment.store, { clock })
      : openSqliteJobStore((target as { sqlite: string }).sqlite, deployment.store);
    opened = store;
    if (module.workflows.size) {
      opening = 'the workflow store';
      // One App's instances on a shared database: the workflow store shares the job store's namespace.
      workflows = pg
        ? await openPostgresWorkflowStore(pg, deployment.store.namespace)
        : openSqliteWorkflowStore((target as { sqlite: string }).sqlite);
      for (const { workflow, policy } of deployment.workflowDestinations) {
        opening = `the event delivery destination of workflow "${workflow}"`;
        const delivery = pg
          ? await openPostgresEventDeliveryStore(pg, policy, { clock })
          : openSqliteEventDeliveryStore((target as { sqlite: string }).sqlite, policy);
        try {
          deliveries.push({
            job: workflowJobId(workflow),
            kind: 'workflow',
            name: workflow,
            store: delivery,
            producer: activateEventProducer(delivery, {
              enrollment: { source: deployment.events, producerId: JOB_SERVICE_ID, correlationNamespace: JOB_SERVICE_ID },
              transport: workflowTransport({
                workflow: module.workflows.get(workflow)!,
                workflows,
                jobs: store,
                appId: deployment.appId,
                now,
                tenancy,
              }),
              clock: now,
            }),
          });
        } catch (error) {
          await delivery.close().catch(() => {});
          throw error;
        }
      }
    }
    for (const { job, policy } of deployment.destinations) {
      opening = `the event delivery destination of job "${job}"`;
      const delivery = pg
        ? await openPostgresEventDeliveryStore(pg, policy, { clock })
        : openSqliteEventDeliveryStore((target as { sqlite: string }).sqlite, policy);
      try {
        deliveries.push({
          job,
          kind: 'job',
          name: job,
          store: delivery,
          producer: activateEventProducer(delivery, {
            enrollment: { source: deployment.events, producerId: JOB_SERVICE_ID, correlationNamespace: JOB_SERVICE_ID },
            transport: jobTransport({ job: module.jobs.get(job)!, store, appId: deployment.appId, now }),
            clock: now,
          }),
        });
      } catch (error) {
        await delivery.close().catch(() => {});
        throw error;
      }
    }
  } catch (error) {
    for (const { producer } of deliveries) await producer.stop().catch(() => {});
    await opened?.close().catch(() => {});
    await workflows?.close().catch(() => {});
    await pg?.close().catch(() => {});
    const unreachable = connectionFailure(error);
    if (unreachable !== undefined) {
      throw new JobDeclarationError(
        `Jobs: the database for source "${deployment.sourceId}" could not be reached (${unreachable}). The stores are not the problem; ` +
          'fix the connection (the server may be refusing connections, or out of them) and start again.',
      );
    }
    /* A destination made for another producer version: the cause, with the two ways out, and not the generic line. */
    if (error instanceof EventDeliveryDestinationChanged) {
      throw new JobDeclarationError(
        `Jobs: the delivery store on source "${deployment.sourceId}" holds a destination made under a different policy (store-destination-changed). ${error.message}`,
      );
    }
    throw new JobDeclarationError(
      `Jobs: ${opening} on source "${deployment.sourceId}" could not be opened and attested; it is not provisioned here, or is not this version's layout. ` +
        `Provision it once, with the server stopped, through ${options.provisioning ?? "`mistri migrate up --app <the App's directory> --jobs <file>` (`mistri migrate status` lists what is missing), or provisionStores with the App and its jobs from @mistriwork/mistri/maintenance"}.`,
    );
  }
  const jobs = opened;
  const granted = createJobAuthorizer({
    module,
    appId: deployment.appId,
    app: options.app,
    attemptTimeoutMs: deployment.attemptTimeoutMs,
    leaseMs: deployment.store.leaseMs,
    now,
  });
  const admit = options.admit;
  const workflowTeardowns: Array<() => void> = [];
  const lastHandlerErrors = new Map<string, string>();
  const runner = createJobRunner({
    store: jobs,
    now,
    attemptTimeoutMs: deployment.attemptTimeoutMs,
    onHandlerError: (runId, _jobName, error) => {
      const name = error instanceof Error && error.name ? error.name : 'Error';
      const raw = error instanceof Error ? error.message : String(error ?? '');
      const firstLine = raw
        .split(/\r?\n/, 1)[0]
        .replace(/(postgres(?:ql)?|mysql|mariadb|mssql|redis|rediss|amqps?|https?):\/\/[^@\s]+@/gi, '$1://[redacted]@')
        .trim()
        .slice(0, 220);
      const summary = firstLine ? `${name}: ${firstLine}` : name;
      if (lastHandlerErrors.size >= 256) {
        const oldest = lastHandlerErrors.keys().next().value;
        if (oldest !== undefined) lastHandlerErrors.delete(oldest);
      }
      lastHandlerErrors.set(runId, summary);
    },
    registry: jobHandlers({
      module,
      appId: deployment.appId,
      bind: options.bind,
      store: jobs,
      now,
      ...(workflows || builtIn.length || options.decide
        ? {
            extra: {
              ...builtInHandlers(builtIn),
              ...(options.decide
                ? decisionHandlers({
                    module,
                    appId: deployment.appId,
                    app: options.app,
                    bind: options.bind,
                    jobs,
                    now,
                    runtime: options.decide,
                  })
                : {}),
              ...(workflows
                ? workflowHandlers({
                    module,
                    appId: deployment.appId,
                    bind: options.bind,
                    commands: options.commands ?? {},
                    webhooks: options.webhooks ?? { get: () => undefined },
                    workflows,
                    jobs,
                    now,
                    attemptTimeoutMs: deployment.attemptTimeoutMs,
                    tenancy,
                    onStop: (teardown) => workflowTeardowns.push(teardown),
                  })
                : {}),
            },
          }
        : {}),
    }),
    authorize: builtInGrants(
      builtIn,
      deployment.appId,
      () => now() + deployment.store.leaseMs,
      admit
        ? async (request) => {
            const grant = await granted(request);
            return grant && (await admit(request)) ? grant : null;
          }
        : granted,
    ),
  });

  const flowRunners = new Map(
    [...module.workflows.values()].flatMap((workflow) =>
      workflow.flows ? [[workflow.flows.resource, { workflow: workflow.name, runAs: workflow.runAs }] as const] : [],
    ),
  );
  let withdrawFlowRuns: (() => void) | undefined;
  const flowTail =
    workflows && options.flowChanges ? createFlowTail({ read: options.flowChanges, jobs, appId: deployment.appId, now }) : undefined;

  let stopping = false;
  let stopped: Promise<void> | undefined;
  let active: Promise<boolean> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pressure = new Set<string>();

  type Check = ReadinessCheckInput;
  const check = (name: string, code: ReadinessCode): Check =>
    Object.freeze({
      name,
      state: code === 'ok' ? 'ready' : code === 'worker_halted' || code === 'shutting_down' ? 'not_ready' : 'degraded',
      code,
    });
  let jobsCheck = check('jobs', 'ok'),
    deliveryCheck = check('events.delivery', 'ok');
  let refreshedAt = Number.NEGATIVE_INFINITY;
  /* From the last standing read: when, on this process's clock, the stores next have something fall due, and
     whether something already due was left waiting. Unknown (a store unavailable) reads as both: poll. */
  let nextDue = Number.POSITIVE_INFINITY;
  let overdue = true;
  /** One statement a store, no row read: what readiness reports and when the next thing falls due. `idle` reads
   * it now — the wait about to begin is sized by it — and a busy host at most every few seconds. */
  async function refresh(idle: boolean): Promise<void> {
    const at = now();
    if (!idle && at - refreshedAt < SNAPSHOT_MS) return;
    refreshedAt = at;
    const wall = Date.now();
    let ahead = Number.POSITIVE_INFINITY,
      behind = false;
    const late = (time: number | null, storeAt: number) => time !== null && time + BACKLOG_LEASES * deployment.store.leaseMs < storeAt;
    const note = (standing: Readonly<{ waitingSince: number | null; next: number | null; at: number }>) => {
      if (standing.next !== null) ahead = Math.min(ahead, wall + Math.max(0, standing.next - standing.at));
      if (standing.waitingSince !== null && standing.waitingSince <= standing.at) behind = true;
    };
    try {
      const standing = await jobs.standing(at);
      note(standing);
      jobsCheck = check('jobs', standing.failed ? 'work_failed' : late(standing.waitingSince, standing.at) ? 'backlog_pressure' : 'ok');
    } catch {
      jobsCheck = check('jobs', 'unknown');
      behind = true;
    }
    try {
      let code: ReadinessCode = 'ok';
      for (const { job, store } of deliveries) {
        // A delivery's 'unknown' is retryable, and counted as waiting; a job's may still hold a handler lease.
        const standing = await store.standing(at);
        note(standing);
        if (standing.failed) code = 'work_failed';
        else if (code === 'ok' && (pressure.has(job) || late(standing.waitingSince, standing.at))) code = 'backlog_pressure';
      }
      deliveryCheck = check('events.delivery', code);
    } catch {
      deliveryCheck = check('events.delivery', 'unknown');
      behind = true;
    }
    nextDue = ahead;
    overdue = behind;
  }

  async function cycle(): Promise<boolean> {
    let worked = false;
    for (const { job, producer } of deliveries) {
      for (let i = 0; i < DELIVERIES_PER_CYCLE && !stopping; i++) {
        const tick = await producer.tick(i > 0 ? { skipDiscover: true } : undefined);
        if (tick.pressure) pressure.add(job);
        else if (tick.status === 'idle') pressure.delete(job);
        if (tick.status !== 'accepted' && tick.status !== 'rejected' && tick.status !== 'unknown') break;
        worked = true;
      }
    }
    if (!stopping && flowTail && (await flowTail.tick())) worked = true;
    if (!stopping && (await enqueueSlots())) worked = true;
    if (!stopping) {
      const { status } = await runner.tick();
      if (status === 'ran') worked = true;
      /* The page a sweep found has been worked through: the next cycle reads the page after it. */
      else if (status === 'idle' && pending) {
        pending = false;
        more = 2;
        worked = true;
      }
    }
    if (!stopping) await refresh(!worked);
    return worked;
  }

  /* Jobs at times (jobSchedule.ts): each due slot enqueued once, under a key
     every process computes alike, so the store keeps one run of it however
     many hosts see the minute. After a stop the most recent missed slot is
     the one enqueued; the ones before it are skipped. A store with no run of
     the job yet starts at the next slot instead. */
  const timed: readonly Pick<CapturedJob, 'id' | 'version' | 'every' | 'input' | 'realm' | 'runAs'>[] = [
    ...(manual ? [] : [...module.jobs.values()].filter((job) => job.every)),
    ...builtIn.map((job) => ({
      id: job.id,
      version: BUILT_IN_VERSION,
      every: job.every,
      runAs: BUILT_IN_ACTOR.slice('service:'.length),
      ...(job.realm ? { realm: job.realm } : {}),
    })),
  ];
  const slotDue = new Map<string, number | undefined>();
  /* A machine's timers: each a sweep a minute for the records that have waited
     long enough, each enqueued once per stay — keyed by the record and the
     moment it entered the state — whichever process sees it first. The
     timer's command runs only from that state (its verb), so a record that
     moved on meanwhile is refused and the job ends. */
  // A timer's `failed` job is its handler's to enqueue (jobCommands.ts), never the sweep's.
  const timers = options.sweep ? [...module.jobs.values()].filter((job) => job.timer && job.timer.failedOf === undefined) : [];
  let swept = Number.NEGATIVE_INFINITY;
  /* The last sweep found runs the store had not seen: rows queued for work come a page a sweep, so once the runner
     has nothing left to claim the next page is read at once rather than a minute on. A sweep that finds only what
     it found before (a warning that leaves its record due) waits the minute, so nothing here spins: two sweeps at
     once at most, since a sweep's page moves on (commandHost.ts, tenantDueTimers.ts) and the one after a full page
     can come back empty while rows remain before it. */
  let more = 0;
  /** A sweep's new runs are not yet worked through. */
  let pending = false;
  /** One sweep: of every timer when its minute has come, or of `only` now. The runs it enqueued that are new. */
  async function sweepTimers(only?: (typeof timers)[number]): Promise<string[]> {
    const at = now();
    const fresh: string[] = [];
    if (only === undefined) {
      if (manual || !timers.length || (at - swept < SWEEP_MS && more <= 0)) return fresh;
      swept = at;
      more = Math.max(0, more - 1);
    }
    for (const job of only === undefined ? timers : [only]) {
      let due: Awaited<ReturnType<NonNullable<typeof options.sweep>>>;
      try {
        /* Which rows are due is App logic, as of its clock (http/clock.ts); when to sweep stays real. */
        due = await options.sweep!(job.timer!, new Date(at + appClockOffset() - job.timer!.ms), job.runAs);
      } catch {
        continue;
      }
      for (const { key, since, tenantId } of due) {
        /* A tenant's stay is that tenant's: its tenant is part of the key, so two
           tenants' records alike in key and moment are two runs, never one. */
        const stay = `after-${createHash('sha256')
          .update(JSON.stringify(tenantId === undefined ? [job.id, key, since] : [job.id, tenantId, key, since]))
          .digest('hex')
          .slice(0, 48)}`;
        try {
          const accepted = await jobs.enqueue(
            {
              job: job.id,
              version: job.version,
              idempotencyKey: stay,
              input: { key, input: {}, since },
              provenance: {
                appId: deployment.appId,
                actorId: `service:${job.runAs}`,
                ...(tenantId === undefined ? {} : { tenantId }),
                correlationId: stay,
                causationId: stay,
              },
            },
            at,
          );
          if (!accepted.replayed) fresh.push(accepted.id);
        } catch {
          /* Unavailable now: the next sweep asks again, under the same key. */
        }
      }
    }
    return fresh;
  }
  type TimedJob = (typeof timed)[number];
  /** One slot's runs, each carrying its tenant (none: once, on the platform); throws when the store is unavailable. */
  async function enqueueRuns(job: TimedJob, slot: number, runs: readonly (string | undefined)[], at: number): Promise<boolean> {
    if (!runs.length) return false;
    const toRequest = (tenantId: string | undefined) => {
      const key = tenantId === undefined ? everySlotKey(slot) : everyTenantSlotKey(slot, tenantId);
      return {
        job: job.id,
        version: job.version,
        idempotencyKey: key,
        input: { key: {}, input: job.input ?? {} },
        runAt: slot,
        provenance: {
          appId: deployment.appId,
          actorId: `service:${job.runAs}`,
          ...(tenantId === undefined ? {} : { tenantId }),
          correlationId: key,
          causationId: key,
        },
      };
    };
    if (jobs.enqueueMany && runs.length > 1) {
      const BATCH = 64;
      for (let i = 0; i < runs.length; i += BATCH) {
        await jobs.enqueueMany(runs.slice(i, i + BATCH).map(toRequest), at);
      }
      return true;
    }
    const CONCURRENCY = 8;
    for (let i = 0; i < runs.length; i += CONCURRENCY) {
      await Promise.all(runs.slice(i, i + CONCURRENCY).map((tenantId) => jobs.enqueue(toRequest(tenantId), at)));
    }
    return true;
  }
  /* A job with no run yet, as a server waiting to lead first saw it: the moment, or 'ran' once the leader has run it.
     Its first slot is the next one after that moment, so a leader lost around the slot leaves it to be caught up. */
  const unrun = new Map<string, number | 'ran'>();
  /** What a server that is not leading keeps of the schedule. */
  async function watchFirstSlots(): Promise<void> {
    const at = now();
    for (const job of timed) {
      const seen = unrun.get(job.id);
      if (seen === 'ran') continue;
      // Asked again only as a slot has passed: until then the leader has nothing to run. A zone's slot is not known here.
      if (seen !== undefined && !job.every!.tenantZone && job.every!.column === undefined && at < (nextSlot(job.every!, seen) ?? Infinity))
        continue;
      const fresh = await freshJob(job);
      if (fresh === false) unrun.set(job.id, 'ran');
      else if (fresh && seen === undefined) unrun.set(job.id, at);
    }
  }
  /** The moment a job with no run is counted from: when this server first saw it so, or now. */
  const unrunSince = (job: TimedJob, at: number): number => {
    const seen = unrun.get(job.id);
    return typeof seen === 'number' ? Math.min(seen, at) : at;
  };
  /** Whether the store holds no run of the job: undefined when it cannot say now. */
  async function freshJob(job: TimedJob): Promise<boolean | undefined> {
    try {
      return (await jobs.inspect({ job: job.id }, 1)).length === 0;
    } catch {
      return undefined;
    }
  }
  /* A job on each tenant's zone (`timezone: 'tenant'`): the tenants grouped by the zone their profile names, and
     each zone's slots its own (`job@zone`), so six in the morning comes to each tenant at its own six. Under the job's
     own key, the gate: the soonest zone's next slot, or ZONE_READ_MS on, so a tenant that joins or moves is seen. On
     the process's first pass each zone catches up its latest missed slot (none on a fresh store); a zone first seen
     later starts at its next slot. A tenant that moves zone keeps its new zone's slots from then: that day it may run
     twice, or not at all. A job whose `every` is each tenant's own (`every: { column }`) groups by zone and
     expression together (`job@zone|every`), and a tenant that moves its schedule is the same as one that moves zone. */
  async function enqueueZoneSlots(job: TimedJob, at: number): Promise<boolean> {
    const gate = slotDue.get(job.id),
      own = job.every!.column !== undefined;
    if ((gate !== undefined && at < gate) || !(own ? options.tenantSchedules : options.tenantZones)) return false;
    let tenants: readonly Readonly<{ id: string; every: JobEvery }>[];
    try {
      tenants = own
        ? await options.tenantSchedules!(job)
        : (await options.tenantZones!()).map((tenant) => ({ id: tenant.id, every: inZone(job.every!, tenant.zone) }));
    } catch {
      return false; // Unavailable now: the next cycle asks again.
    }
    const first = gate === undefined;
    const fresh = first ? await freshJob(job) : false;
    if (fresh === undefined) return false;
    const groups = new Map<string, { every: JobEvery; ids: string[] }>();
    for (const tenant of tenants) {
      const group = own ? `${tenant.every.timezone}|${tenant.every.text}` : tenant.every.timezone;
      let held = groups.get(group);
      if (!held) groups.set(group, (held = { every: tenant.every, ids: [] }));
      held.ids.push(tenant.id);
    }
    for (const key of [...slotDue.keys()])
      if (key.startsWith(`${job.id}@`) && !groups.has(key.slice(job.id.length + 1))) slotDue.delete(key);
    let enqueued = false,
      failed = false,
      soonest = at + ZONE_READ_MS;
    for (const [group, { every, ids }] of groups) {
      const key = `${job.id}@${group}`;
      let next = slotDue.get(key);
      if (next === undefined && (fresh || !first)) slotDue.set(key, (next = nextSlot(every, fresh ? unrunSince(job, at) : at)));
      if (next === undefined || at >= next) {
        const slot = latestSlot(every, at);
        if (slot !== undefined && (next === undefined || slot >= next)) {
          try {
            enqueued = (await enqueueRuns(job, slot, ids, at)) || enqueued;
          } catch {
            failed = true; // Unavailable now: the next cycle asks again, under the same keys.
            continue;
          }
        }
        slotDue.set(key, (next = nextSlot(every, slot ?? at)));
      }
      if (next !== undefined) soonest = Math.min(soonest, next);
    }
    if (failed) slotDue.delete(job.id);
    else slotDue.set(job.id, soonest);
    return enqueued;
  }
  const leaderElector: PostgresAdvisoryLeaderElector | undefined = (() => {
    if (module.leaderElection !== 'postgres-advisory' || !pg) return undefined;
    const lockKey = advisoryLockKeyForNamespace(deployment.appId, deployment.store.namespace);
    const directUrl = wakeListenUrl((target as { postgres: string }).postgres, pg.pooler, options.listen);
    if (directUrl) {
      return createPostgresAdvisoryLeaderElector({
        url: directUrl,
        lockKey,
        now,
      });
    }
    return createPostgresLeaseLeaderElector({
      queryable: {
        query: (sql, params) => pg.withWriteClient((client) => client.query(sql, params ? [...params] : undefined)),
      },
      lockKey,
      now,
    });
  })();
  let workflowsSwept = Number.NEGATIVE_INFINITY;
  async function enqueueSlots(): Promise<boolean> {
    if (leaderElector && !(await leaderElector.ensureLeader())) {
      await watchFirstSlots();
      return false;
    }
    let enqueued = (await sweepTimers()).length > 0;
    if (enqueued) pending = true;
    // A sweep at once that found nothing new still has its second to come: the next cycle follows without a wait.
    else if (more > 0) enqueued = true;
    if (workflows && module.workflows.size && !stopping) {
      const at = now();
      if (at - workflowsSwept >= SWEEP_MS) {
        workflowsSwept = at;
        const recovered = await sweepOverdueWorkflows(
          {
            module,
            appId: deployment.appId,
            workflows,
            jobs,
            now,
            attemptTimeoutMs: deployment.attemptTimeoutMs,
            tenancy,
            ...(options.tenants ? { tenants: options.tenants } : {}),
          },
          at,
        );
        if (recovered > 0) enqueued = true;
      }
    }
    for (const job of timed) {
      const at = now();
      if (job.every!.tenantZone || job.every!.column !== undefined) {
        enqueued = (await enqueueZoneSlots(job, at)) || enqueued;
        continue;
      }
      let next = slotDue.get(job.id);
      if (next !== undefined && at < next) continue;
      /* A store that holds no run of the job has missed nothing (OP9): its first slot is the next one, so a first
         start never runs a job by surprise. One that holds a run catches up the latest slot it missed. */
      if (next === undefined) {
        const fresh = await freshJob(job);
        if (fresh === undefined) continue; // Unavailable now: the next cycle asks again.
        if (fresh) {
          slotDue.set(job.id, (next = nextSlot(job.every!, unrunSince(job, at))));
          if (next === undefined || at < next) continue;
        }
      }
      const slot = latestSlot(job.every!, at);
      if (slot !== undefined && (next === undefined || slot >= next)) {
        /* A tenant App's job per tenant runs once for each tenant active now,
           each carrying its tenant: the one its attempt is admitted in and
           bounded by (tenantJobs.ts). Once on the platform, it carries none. */
        let runs: readonly (string | undefined)[] = [undefined];
        if (job.realm === 'tenant') {
          if (!options.tenants) continue;
          try {
            runs = await options.tenants();
          } catch {
            continue;
          }
        }
        try {
          enqueued = (await enqueueRuns(job, slot, runs, at)) || enqueued;
        } catch {
          continue;
        } // Unavailable now: the next cycle asks again, under the same keys.
      }
      slotDue.set(job.id, nextSlot(job.every!, slot ?? at));
    }
    return enqueued;
  }
  /* The schedule is the leader's: a server waiting to lead has nothing of its own falling due, and a slot or a sweep it
     cannot run would read as due now for as long as it waits, one cycle straight after another. */
  const scheduling = (): boolean => !leaderElector || leaderElector.isLeader();
  /** How long until the next slot of a job at times, so an idle wait never sleeps past it. */
  const untilSlot = (): number => {
    if (!scheduling()) return Number.POSITIVE_INFINITY;
    const next = Math.min(...[...slotDue.values()].filter((value): value is number => value !== undefined));
    return Number.isFinite(next) ? Math.max(0, next - Date.now()) : Number.POSITIVE_INFINITY;
  };
  const tick = (): Promise<boolean> => {
    if (stopping) return Promise.resolve(false);
    return (active ??= cycle().finally(() => {
      active = undefined;
    }));
  };
  /* The last polling wait, which the next one doubles, and when the scheduled
     cycle fires: a wake shortens a long wait and never lengthens a short one. */
  let waited: number | undefined;
  let due = 0;
  /** How long until a machine timer's next sweep, so a quiet wait never sleeps past it. */
  const untilSweep = (): number =>
    timers.length && !manual && scheduling() ? Math.max(0, swept + SWEEP_MS - now()) : Number.POSITIVE_INFINITY;
  /** The wait after a cycle: none after work; for the next thing due while every write is heard; else a poll. */
  const idleWait = (worked: boolean): number => {
    if (worked) {
      waited = 0;
      return 0;
    }
    const hearing = !flowTail && heard?.hearing() === true;
    let wait: number;
    if (hearing && !overdue) {
      waited = 0;
      wait = quietMs;
    } else wait = waited = nextIdleWait(waited, false, idleMs, maxIdleMs);
    return Math.min(wait, untilSlot(), Math.max(0, nextDue - Date.now()), untilSweep());
  };
  /* A wake heard while a cycle runs: that cycle may already have read past
     the fact, so the next one follows at a wake's delay rather than an idle
     wait's — which, with a long idle wait, was the fact left for a minute. */
  let woken = false;
  const after = (worked: boolean): void => {
    const again = woken && !worked;
    woken = false;
    if (!again) {
      schedule(idleWait(worked));
      return;
    }
    // As a wake between cycles does: soon, and the idle waits after it start short.
    schedule(WAKE_MS);
    waited = 0;
  };
  const schedule = (delay: number): void => {
    if (stopping) return;
    due = Date.now() + delay;
    timer = setTimeout(() => {
      timer = undefined;
      woken = false;
      void tick().then(after, () => after(false));
    }, delay);
    // The listener keeps the process alive, not the loop.
    timer.unref?.();
  };
  let started = false;
  let unlisten: (() => void) | undefined;
  let unsharedWake: (() => void) | undefined;
  let listening: Promise<CommandEventListener | undefined> | undefined;
  /** The listener once its first LISTEN is in place: until then, and without one, the host polls. */
  let heard: CommandEventListener | undefined;
  const wake = (): void => {
    if (!started || stopping) return;
    // The cycle running now looks again soon after it ends, and from then the waits start short again.
    if (!timer) {
      waited = 0;
      woken = true;
      return;
    }
    if (due - Date.now() <= WAKE_MS) {
      waited = 0;
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    schedule(WAKE_MS);
    waited = 0;
  };

  const hasDeclaredSchedules = [...module.jobs.values()].some((job) => job.every !== undefined);

  return Object.freeze({
    ...(workflows ? { workflows: createWorkflowOperator({ workflows, jobs, appId: deployment.appId, now, wake: () => wake() }) } : {}),
    ...(hasDeclaredSchedules
      ? { schedules: jobScheduleOperator({ appId: deployment.appId, module, store: jobs, now, wake: () => wake(), paused: manual }) }
      : {}),
    queue: Object.freeze({
      jobs: jobQueueOperator(jobs, now, () => wake()),
      deliveries: Object.freeze(deliveries.map(({ kind, name, store }) => deliveryQueueOperator(kind, name, store, now, () => wake()))),
    }),
    readiness(): readonly ReadinessCheckInput[] {
      if (stopping) return Object.freeze([check('jobs', 'shutting_down'), check('events.delivery', 'shutting_down')]);
      return Object.freeze([
        runner.status() === 'running' ? jobsCheck : check('jobs', 'worker_halted'),
        deliveries.every(({ producer }) => producer.status() === 'running') ? deliveryCheck : check('events.delivery', 'worker_halted'),
      ]);
    },
    tick,
    async runNow(name: string, timeoutMs = 30_000, tenantId?: string) {
      /* A job per tenant has no run of its own: each is one tenant's, which the runner refuses without its tenant,
         so the test names it here rather than reading a refusal off a run that could never succeed. */
      const declared = module.jobs.get(name);
      /* A timer (`at-<resource>-<column>`, `after-…`): its sweep now, and every run it finds, until a sweep finds
         nothing new — the rows queued behind an `at`, worked through as the host would over its next minutes. */
      const timer = timers.find((job) => job.id === name);
      if (timer) {
        const deadline = Date.now() + timeoutMs;
        const ids: string[] = [];
        for (let empty = 0; empty < 2;) {
          const fresh = await sweepTimers(timer);
          empty = fresh.length ? 0 : empty + 1;
          ids.push(...fresh);
          for (;;) {
            if (Date.now() > deadline) throw new Error(`Jobs: "${name}" did not finish within ${timeoutMs}ms.`);
            if (await tick()) continue;
            const open = await jobs.standing(now());
            // Nothing is due now: what is left waits for a retry's backoff, which a test reads as not done.
            if (open.waitingSince === null || open.waitingSince > open.at) break;
            await new Promise((done) => setTimeout(done, 25));
          }
        }
        let ended: Readonly<{ state: string; code: string | null; error?: string }> = {
          state: 'succeeded',
          code: null,
        };
        for (const id of ids) {
          const found = await findRun(jobs, timer.id, id);
          if (found && found.state !== 'succeeded' && ended.state === 'succeeded') {
            const error = found.lastCode === 'handler_error' ? lastHandlerErrors.get(id) : undefined;
            ended = { state: found.state, code: found.lastCode, ...(error ? { error } : {}) };
          }
        }
        return Object.freeze({ ...ended, ran: ids.length });
      }
      if (declared?.every && declared.realm === 'tenant' && tenantId === undefined)
        throw new JobDeclarationError(`Jobs: "${name}" runs per tenant: name the tenant, host.runJob('${name}', { tenantId }).`);
      const job = jobToRun(module, name, tenantId !== undefined);
      if (typeof job === 'string') throw new JobDeclarationError(`Jobs: ${job}`);
      if (tenantId !== undefined && job.realm !== 'tenant')
        throw new JobDeclarationError(`Jobs: "${name}" runs once on the platform, not per tenant: leave out the tenant.`);
      /* Its own key, not a slot's: the slot the schedule enqueues is still its own, and a run now is a second run,
         after the schedule's if that one holds its lease (jobManualRun.ts). */
      const { id } = await enqueueManualRun(jobs, deployment.appId, job, now(), tenantId);
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = await findRun(jobs, job.id, id);
        /* Its first attempt has ended: done, refused, or waiting for a retry, which a test reads as not done. */
        const ended = attemptEnded(found);
        if (ended) {
          const error = ended.lastCode === 'handler_error' ? lastHandlerErrors.get(id) : undefined;
          return Object.freeze({ state: ended.state, code: ended.lastCode, ...(error ? { error } : {}) });
        }
        if (Date.now() > deadline)
          throw new Error(`Jobs: "${name}" did not finish within ${timeoutMs}ms (it is ${found?.state ?? 'unknown'}).`);
        if (!(await tick())) await new Promise((done) => setTimeout(done, 25));
      }
    },
    start(): void {
      if (started || stopping) return;
      started = true;
      if (options.wakeInProcess !== false) unlisten = onCommandEvents(wake);
      unsharedWake = onSharedInvalidation('jobs.wake', wake, wake);
      // The App's record pages show their flows' runs, and start a manual one, through the host that keeps them.
      if (workflows && flowRunners.size)
        withdrawFlowRuns = provideFlowRuns(
          deployment.appId,
          flowRunsAccess({ workflows, jobs, appId: deployment.appId, runners: flowRunners, now, wake: () => wake() }),
        );
      /* Behind a transaction-mode pooler no session keeps a LISTEN: the connection's
         "listen" URL, which skips the pooler, carries it, and without one polling
         alone is the answer, as it is when the first connect fails. */
      const listenUrl = pg ? wakeListenUrl((target as { postgres: string }).postgres, pg.pooler, options.listen) : undefined;
      if (listenUrl) {
        listening = listenForCommandEvents(listenUrl, wake).then(
          (listener) => (stopping ? void listener.close() : (heard = listener)),
          () => undefined,
        );
      }
      schedule(0);
    },
    wake,
    stop(): Promise<void> {
      return (stopped ??= (async () => {
        stopping = true;
        unlisten?.();
        unsharedWake?.();
        unsharedWake = undefined;
        withdrawFlowRuns?.();
        for (const teardown of workflowTeardowns.splice(0)) teardown();
        await (await listening)?.close();
        if (timer) clearTimeout(timer);
        await runner.halt();
        for (const { producer } of deliveries) await producer.stop().catch(() => {});
        await active?.catch(() => false);
        await jobs.close().catch(() => {});
        await workflows?.close().catch(() => {});
        // The decision store is the host's once given: its runs are done when the runner halts.
        await options.decide?.store.close().catch(() => {});
        await leaderElector?.close().catch(() => {});
        await pg?.close().catch(() => {});
      })());
    },
  });
}

const BUILT_IN_VERSION = 1;

/** The runner's handlers for the server's own jobs: each runs its work, as background work, and takes no input. */
function builtInHandlers(builtIn: readonly BuiltInJob[]): Record<string, AnyJobDefinition> {
  return Object.fromEntries(
    builtIn.map((job) => [
      job.id,
      defineJobHandler<unknown>({
        version: BUILT_IN_VERSION,
        input: { parse: (input: unknown) => input },
        // A run per tenant carries the tenant the host enqueued it for; one without is no run of it.
        handle: (context) => {
          const tenantId = context.provenance.tenantId;
          if (job.realm !== 'tenant') return job.run();
          if (typeof tenantId !== 'string' || !tenantId) throw new JobRejected('A run per tenant names its tenant.');
          return job.run(tenantId);
        },
      }),
    ]),
  );
}

/** The server grants its own jobs, for this App and at their one version; every other job is asked of the App's authorizer. */
function builtInGrants(builtIn: readonly BuiltInJob[], appId: string, expiresAt: () => number, others: JobAuthorizer): JobAuthorizer {
  if (!builtIn.length) return others;
  const ids = new Set(builtIn.map((job) => job.id));
  return (request) =>
    ids.has(request.job)
      ? request.version === BUILT_IN_VERSION && request.provenance.appId === appId && request.provenance.actorId === BUILT_IN_ACTOR
        ? { audience: 'mistri.jobs', job: request.job, version: request.version, appId, expiresAt: expiresAt() }
        : null
      : others(request);
}
