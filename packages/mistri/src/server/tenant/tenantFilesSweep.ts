/**
 * A tenant App's file sweep, as its job host runs it: the built-in job
 * `mistri-files-sweep` once a day at the minute the App's id picks, one run
 * per active tenant (jobs/jobHost.ts `realm: 'tenant'`), each deleting only
 * objects under its own tenant's prefix that none of its own rows names
 * (files/filesCli.ts sweepTenantFiles). The rows are read over a lazily-opened,
 * shared pooled adapter using the attested ownership schema (rather than
 * opening a fresh unpooled TCP connection + 6-query introspect per tenant),
 * closing automatically once the sweep goes idle.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { bucketResources } from '../files/fileStorage.js';
import type { BuiltInJob } from '../jobs/jobHost.js';
import { parseEvery } from '../jobs/jobSchedule.js';
import { FILES_SWEEP_JOB, filesSweepEvery, sweepTenantFiles } from '../files/filesCli.js';
import type { AppDef } from '../../shared/app.js';
import type { TenantOwnershipSnapshot } from './tenantOwnership.js';

const SWEEP_IDLE_CLOSE_MS = 5_000;

export function tenantFilesSweep(
  app: AppDef,
  ownership: TenantOwnershipSnapshot,
  source: Readonly<{ path: string }> | Readonly<{ url: string }>,
): BuiltInJob[] {
  if (!bucketResources([app]).length) return [];
  const owners = new Map(
    Object.entries(ownership.ownership).flatMap(([resource, rule]) => (rule.kind === 'tenant' ? [[resource, rule.column] as const] : [])),
  );
  let shared: Promise<Adapter> | undefined;
  let sharedSchema: Promise<DatabaseSchema> | undefined;
  let inFlight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const acquireAdapter = (): Promise<Adapter> => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (!shared) {
      shared = import('@mistriwork/engine/adapters/connectAsync.js').then(({ connectAsync }) =>
        connectAsync('path' in source ? source.path : source.url),
      );
      void shared.catch(() => {
        shared = undefined;
      });
    }
    return shared;
  };

  const acquireSchema = (adapter: Adapter): Promise<DatabaseSchema> => {
    if (ownership.schema) return Promise.resolve(ownership.schema);
    if (!sharedSchema) {
      sharedSchema = adapter.introspect();
      void sharedSchema.catch(() => {
        sharedSchema = undefined;
      });
    }
    return sharedSchema;
  };

  const releaseAdapter = () => {
    inFlight -= 1;
    if (inFlight > 0 || !shared) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (inFlight > 0 || !shared) return;
      const closing = shared;
      shared = undefined;
      sharedSchema = undefined;
      void closing.then(
        (adapter) => adapter.close().catch(() => {}),
        () => {},
      );
    }, SWEEP_IDLE_CLOSE_MS);
    idleTimer.unref?.();
  };

  return [
    {
      id: FILES_SWEEP_JOB,
      every: parseEvery(filesSweepEvery(app.id)),
      realm: 'tenant',
      run: async (tenantId) => {
        inFlight += 1;
        try {
          const adapter = await acquireAdapter();
          const schema = await acquireSchema(adapter);
          const lines: string[] = [];
          const code = await sweepTenantFiles(app, schema, adapter, owners, tenantId!, (line) => lines.push(line.trim()));
          for (const line of lines) console.log(`mistri: files sweep of ${app.id} for tenant ${tenantId}: ${line}`);
          // A failed delete is retried with the job: an object no row names is still there tomorrow if not today.
          if (code !== 0) throw new Error(`the files sweep of ${app.id} for tenant ${tenantId} did not finish.`);
        } finally {
          releaseAdapter();
        }
      },
    },
  ];
}
