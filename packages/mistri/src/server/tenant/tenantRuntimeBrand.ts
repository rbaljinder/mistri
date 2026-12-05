/* The request runtimes createTenantRequestRuntime / bindTenantRequestRuntime built, and no other: a structural
   lookalike is not one. A module of its own so command access can verify the brand without importing tenant runtime. */
import { denyTenant } from '@mistriwork/engine/server/evidence.js';

const runtimes = new WeakSet<object>();

export function brandTenantRequestRuntime(runtime: object): void {
  runtimes.add(runtime);
}

/** The runtime itself when tenantRequestRuntime built it; anything else is refused. */
export function captureTenantRequestRuntime<T extends object>(runtime: T): T {
  if (!runtimes.has(runtime)) return denyTenant();
  return runtime;
}
