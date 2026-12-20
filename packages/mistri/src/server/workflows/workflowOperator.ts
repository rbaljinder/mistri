/**
 * What an operator may do to the workflow instances of the running host
 *: the list, one instance's steps, Cancel and Retry. The room over
 * HTTP (operations/workflowOperationsHttp.ts) is a thin reading of this. It
 * is the in-process twin of `inspectWorkflows`, `cancelWorkflow` and
 * `retryWorkflow` in maintenance: the same stores and the same rules, over
 * the connections the host already holds rather than ones of its own.
 */
import type { JobStore } from '../../adapters/jobs/jobStoreContract.js';
import type { WorkflowStore } from '../../adapters/workflows/workflowStoreContract.js';
import {
  WORKFLOW_OPERATOR,
  workflowRefuse,
  type WorkflowActionInspection,
  type WorkflowInspection,
  type WorkflowState,
  type WorkflowStepInspection,
} from '../../adapters/workflows/workflowStoreTypes.js';
import { retryAdmits, wakeKey, WORKFLOW_JOB_VERSION, workflowJobId, workflowOfPartition, workflowPartition } from './workflowKeys.js';

export interface WorkflowOperator {
  list(
    filter: Readonly<{ state?: WorkflowState; workflow?: string; after?: string; recent?: true }>,
    limit: number,
  ): Promise<readonly WorkflowInspection[]>;
  steps(id: string): Promise<readonly WorkflowStepInspection[]>;
  /** Who cancelled or retried the instance, and when. */
  actions(id: string): Promise<readonly WorkflowActionInspection[]>;
  cancel(id: string, operator: string): Promise<Readonly<{ outcome: 'cancelled' | 'unchanged'; state: WorkflowState }>>;
  /** On a tenant App, `tenantId` names the instance's tenant: without it, or with another, a tenant's instance is not retryable. */
  retry(id: string, operator: string, tenantId?: string): Promise<WorkflowInspection>;
  /** Start a durable workflow instance directly from a verified inbound delivery. */
  start?(
    request: Readonly<{
      workflow: string;
      version: number;
      key: string;
      eventId: string;
      payload: unknown;
      tenantId?: string;
    }>,
  ): Promise<Readonly<{ id: string }> | undefined>;
  /** Deliver a durable signal directly to waiting workflow instances from a verified inbound delivery. */
  signal?(
    request: Readonly<{
      workflow: string;
      event: string;
      version: number;
      eventId: string;
      payload: unknown;
      tenantId?: string;
    }>,
  ): Promise<number>;
}

export function createWorkflowOperator(
  options: Readonly<{
    workflows: WorkflowStore;
    jobs: JobStore;
    appId: string;
    now: () => number;
    wake?: () => void;
  }>,
): WorkflowOperator {
  const { workflows, jobs, appId, now } = options;
  const named = (operator: string): string => (WORKFLOW_OPERATOR.test(operator) ? operator : workflowRefuse('operator_invalid'));
  const built: WorkflowOperator = {
    list: (filter, limit) =>
      workflows.inspect(
        {
          ...(filter.recent ? { recent: true as const } : {}),
          ...(filter.state === undefined ? {} : { state: filter.state }),
          ...(filter.workflow === undefined ? {} : { workflow: filter.workflow }),
          ...(filter.after === undefined ? {} : { afterId: filter.after }),
        },
        limit,
      ),
    steps: (id) => workflows.steps(id),
    actions: (id) => workflows.actions(id),
    async cancel(id, operator) {
      return workflows.cancel(id, named(operator), now());
    },
    async retry(id, operator, tenantId) {
      named(operator);
      const at = now();
      const instance = await workflows.retry(id, operator, at, retryAdmits(tenantId));
      await jobs.enqueue(
        {
          job: workflowJobId(workflowOfPartition(instance.workflow).name),
          version: WORKFLOW_JOB_VERSION,
          idempotencyKey: wakeKey('retry', instance.id, instance.epoch),
          input: { instance: instance.id },
          provenance: {
            appId,
            actorId: `operator:${operator}`,
            ...(tenantId === undefined ? {} : { tenantId }),
            correlationId: instance.id,
            causationId: instance.id,
          },
        },
        at,
      );
      options.wake?.();
      return Object.freeze({
        id: instance.id,
        workflow: instance.workflow,
        version: instance.version,
        key: instance.key,
        state: instance.state,
        currentStep: instance.currentStep,
        waitEvent: instance.waitEvent,
        wakeAt: instance.wakeAt,
        problem: instance.problem,
        problemStep: instance.problemStep,
        createdAt: instance.createdAt,
        updatedAt: instance.updatedAt,
      });
    },
    async start(request) {
      const at = now();
      const partition = workflowPartition(request.workflow, request.tenantId);
      const started = await workflows.start(
        {
          workflow: partition,
          version: request.version,
          key: request.key,
          eventId: request.eventId,
          startJson: JSON.stringify(request.payload ?? {}),
        },
        at,
      );
      if (!started) return undefined;
      await jobs.enqueue(
        {
          job: workflowJobId(request.workflow),
          version: WORKFLOW_JOB_VERSION,
          idempotencyKey: wakeKey('start', started.id),
          input: { instance: started.id },
          provenance: {
            appId,
            actorId: 'service:inbound',
            ...(request.tenantId === undefined ? {} : { tenantId: request.tenantId }),
            correlationId: started.id,
            causationId: request.eventId,
          },
        },
        at,
      );
      options.wake?.();
      return Object.freeze({ id: started.id });
    },
    async signal(request) {
      const at = now();
      const partition = workflowPartition(request.workflow, request.tenantId);
      const woken = await workflows.signal(
        {
          workflow: partition,
          eventId: request.eventId,
          name: request.event,
          version: request.version,
          payloadJson: JSON.stringify(request.payload ?? {}),
        },
        at,
      );
      for (const instance of woken) {
        await jobs.enqueue(
          {
            job: workflowJobId(request.workflow),
            version: WORKFLOW_JOB_VERSION,
            idempotencyKey: wakeKey('signal', instance, request.eventId),
            input: { instance },
            provenance: {
              appId,
              actorId: 'service:inbound',
              ...(request.tenantId === undefined ? {} : { tenantId: request.tenantId }),
              correlationId: instance,
              causationId: request.eventId,
            },
          },
          at,
        );
      }
      if (woken.length) options.wake?.();
      return woken.length;
    },
  };
  return Object.freeze(built);
}
