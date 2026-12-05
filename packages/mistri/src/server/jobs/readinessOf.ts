/** Combine optional job/workflow readiness providers without pulling commandHost.ts into serve-core. */
import type { JobsReadiness } from '../http/appContext.js';

export function readinessOf(...hosts: Array<JobsReadiness | undefined>): JobsReadiness | undefined {
  const present = hosts.filter((host): host is JobsReadiness => host !== undefined);
  const workflows = present.find((host) => host.workflows)?.workflows;
  return present.length ? { readiness: () => present.flatMap((host) => host.readiness()), ...(workflows ? { workflows } : {}) } : undefined;
}
