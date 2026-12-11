/**
 * What an operator may do to a running host's queues: its jobs and each of
 * its delivery destinations (a job's, a workflow's, a webhook's), listed by
 * state and redriven by name. The in-process twin of `inspectJobs`,
 * `redriveJobs`, `inspectEventDeliveries` and `redriveEventDeliveries` in
 * maintenance, over the stores the host already holds. The stores' own rules
 * stand: a redrive is recorded with its operator, refused past its limit, and
 * nothing here carries an input, payload, result or error text.
 */
import type { EventDeliveryStore } from '../../adapters/events/eventDeliveryContract.js';
import type {
  EventDeliveryAttemptInspection,
  EventDeliveryInspection,
  EventDeliveryState,
} from '../../adapters/events/eventDeliveryTypes.js';
import type { JobStore } from '../../adapters/jobs/jobStoreContract.js';
import type { JobAttemptInspection, JobInspection, JobState } from '../../adapters/jobs/jobStoreTypes.js';
import { enqueueManualRun, jobToRun } from '../jobs/jobManualRun.js';
import type { CapturedJob, CapturedJobModule } from '../jobs/jobModule.js';
import { nextSlot, parseEvery } from '../jobs/jobSchedule.js';

export interface JobQueueOperator {
  list(filter: Readonly<{ state?: JobState; after?: string }>, limit: number): Promise<readonly JobInspection[]>;
  attempts(id: string): Promise<readonly JobAttemptInspection[]>;
  redrive(id: string, operator: string): Promise<JobInspection>;
}
export interface DeliveryQueueOperator {
  /** `<kind>:<name>`, stable for one host. */
  readonly id: string;
  readonly kind: 'job' | 'workflow' | 'webhook';
  /** The job, workflow or webhook connection it delivers to. */
  readonly name: string;
  list(filter: Readonly<{ state?: EventDeliveryState; after?: string }>, limit: number): Promise<readonly EventDeliveryInspection[]>;
  attempts(eventId: string): Promise<readonly EventDeliveryAttemptInspection[]>;
  redrive(eventId: string, operator: string): Promise<EventDeliveryInspection>;
}

/** One declared recurring job (`every` cron or `defineScheduledReport`), projected for the Console Schedules tab. */
interface ScheduleSnapshot {
  readonly name: string;
  readonly every: string;
  readonly timezone: string;
  readonly command: string;
  readonly reportFormat?: string;
  readonly reportTarget?: string;
  readonly realm?: 'tenant' | 'platform';
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastState: string | null;
  readonly paused?: boolean;
}

/** Bounded immediate manual trigger result for a scheduled job. */
interface ScheduleRunResult {
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly enqueuedAt: string;
  readonly schedule: string;
  readonly state?: string;
  readonly code?: string | null;
}

/** Controlled domain refusal raised when a scheduled job cannot be triggered. */
export class ScheduleRefusal extends Error {
  readonly code: 'not_found' | 'tenant_required' | 'tenant_not_allowed' | 'paused' | 'unavailable';
  constructor(code: 'not_found' | 'tenant_required' | 'tenant_not_allowed' | 'paused' | 'unavailable', message?: string) {
    super(message ?? code);
    this.name = 'ScheduleRefusal';
    this.code = code;
  }
}

/** What an operator may inspect and manually trigger for an App's declared recurring schedules. */
export interface JobScheduleOperator {
  list(now?: number): Promise<readonly ScheduleSnapshot[]> | readonly ScheduleSnapshot[];
  run(name: string, options: Readonly<{ operator: string; tenantId?: string }>): Promise<ScheduleRunResult>;
}

const REPORT_FORMATS = new Set(['csv', 'json', 'ndjson', 'xlsx']);
const SCHEDULE_INSPECT_PAGES = 5;
const SCHEDULE_INSPECT_PAGE_SIZE = 128;

/** Compute the next matching slot (ISO-8601 UTC) for a cron expression and IANA timezone. */
export function computeScheduleNextRun(every: string, timezone = 'UTC', afterMs = Date.now()): string | null {
  if (timezone === 'tenant') return null;
  const parsed = parseEvery(every, timezone, false);
  const slot = nextSlot(parsed, afterMs);
  return slot === undefined ? null : new Date(slot).toISOString();
}

function reportMetadataOf(input: unknown): { readonly reportFormat?: string; readonly reportTarget?: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const record = input as Record<string, unknown>;
  const format = typeof record.format === 'string' && REPORT_FORMATS.has(record.format) ? record.format : undefined;
  if (!format) return {};
  const target =
    typeof record.filename === 'string' && record.filename.trim()
      ? record.filename.trim()
      : typeof record.sheetName === 'string' && record.sheetName.trim()
        ? record.sheetName.trim()
        : undefined;
  return { reportFormat: format, ...(target ? { reportTarget: target } : {}) };
}

async function latestRunOf(store: JobStore, jobId: string): Promise<JobInspection | undefined> {
  let afterId: string | undefined;
  let latest: JobInspection | undefined;
  for (let page = 0; page < SCHEDULE_INSPECT_PAGES; page++) {
    const rows = await store.inspect({ job: jobId, ...(afterId ? { afterId } : {}) }, SCHEDULE_INSPECT_PAGE_SIZE);
    if (!rows.length) break;
    latest = rows[rows.length - 1];
    if (rows.length < SCHEDULE_INSPECT_PAGE_SIZE) break;
    afterId = latest.id;
  }
  return latest;
}

/**
 * Operator over an App's declared `every` / `defineScheduledReport` jobs: lists
 * each schedule with its computed `nextRunAt` and most recent durable run state,
 * and enqueues a bounded immediate manual run via `enqueueManualRun`.
 */
export function jobScheduleOperator(options: {
  readonly appId: string;
  readonly module: Pick<CapturedJobModule, 'jobs'>;
  readonly store: JobStore;
  readonly now: () => number;
  readonly wake?: () => void;
  readonly paused?: boolean;
}): JobScheduleOperator {
  const { appId, module, store, now, wake, paused = false } = options;
  const scheduled = (): readonly CapturedJob[] =>
    [...module.jobs.values()].filter((job) => job.every !== undefined).sort((a, b) => a.id.localeCompare(b.id));

  return Object.freeze({
    async list(at = now()): Promise<readonly ScheduleSnapshot[]> {
      const rows: ScheduleSnapshot[] = [];
      for (const job of scheduled()) {
        const every = job.every!;
        const timezone = every.tenantZone ? 'tenant' : every.timezone;
        const nextMs = every.tenantZone ? undefined : nextSlot(every, at);
        const latest = await latestRunOf(store, job.id);
        const report = reportMetadataOf(job.input);
        rows.push(
          Object.freeze({
            name: job.id,
            every: every.text,
            timezone,
            command: job.command.id,
            ...report,
            ...(job.realm ? { realm: job.realm } : {}),
            nextRunAt: nextMs === undefined ? null : new Date(nextMs).toISOString(),
            lastRunAt: latest ? new Date(latest.updatedAt).toISOString() : null,
            lastState: latest ? latest.state : null,
            ...(paused ? { paused: true } : {}),
          }),
        );
      }
      return Object.freeze(rows);
    },
    async run(name: string, runOptions: Readonly<{ operator: string; tenantId?: string }>): Promise<ScheduleRunResult> {
      const declared = module.jobs.get(name);
      if (!declared?.every) throw new ScheduleRefusal('not_found');
      if (declared.realm === 'tenant' && runOptions.tenantId === undefined) throw new ScheduleRefusal('tenant_required');
      if (runOptions.tenantId !== undefined && declared.realm !== 'tenant') throw new ScheduleRefusal('tenant_not_allowed');
      const job = jobToRun(module, name, runOptions.tenantId !== undefined);
      if (typeof job === 'string') throw new ScheduleRefusal('not_found');
      const at = now();
      const { id, key } = await enqueueManualRun(store, appId, job, at, runOptions.tenantId);
      wake?.();
      return Object.freeze({
        jobId: id,
        idempotencyKey: key,
        enqueuedAt: new Date(at).toISOString(),
        schedule: job.id,
      });
    },
  });
}

export function jobQueueOperator(store: JobStore, now: () => number, wake?: () => void): JobQueueOperator {
  return Object.freeze({
    list: (filter: Readonly<{ state?: JobState; after?: string }>, limit: number) =>
      store.inspect({ ...(filter.state ? { state: filter.state } : {}), ...(filter.after ? { afterId: filter.after } : {}) }, limit),
    attempts: (id: string) => store.attempts(id),
    async redrive(id: string, operator: string) {
      const row = await store.redrive(id, operator, now());
      wake?.();
      return row;
    },
  });
}

export function deliveryQueueOperator(
  kind: DeliveryQueueOperator['kind'],
  name: string,
  store: EventDeliveryStore,
  now: () => number,
  wake?: () => void,
): DeliveryQueueOperator {
  return Object.freeze({
    id: `${kind}:${name}`,
    kind,
    name,
    list: (filter: Readonly<{ state?: EventDeliveryState; after?: string }>, limit: number) =>
      store.inspect(filter.state, filter.after ?? '', limit),
    attempts: (eventId: string) => store.attempts(eventId),
    async redrive(eventId: string, operator: string) {
      const row = await store.redrive(eventId, operator, now());
      wake?.();
      return row;
    },
  });
}
