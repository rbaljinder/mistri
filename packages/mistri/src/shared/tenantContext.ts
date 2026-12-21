/**
 * A tenant's request context: what a request asserts and the headers it
 * asserts it by, and the lease it was granted (whose own shape is below the
 * kit, which holds it in the session's identity: sessionLease.ts).
 */
import type { TenantContextReply } from '@mistriwork/engine/shared/sessionLease.js';
export { PLATFORM_TENANT_ID, TENANT_HTTP_HEADERS, type TenantContextReply } from '@mistriwork/engine/shared/sessionLease.js';

/** Browser-safe assertions and verified response ownership. None is a bearer
 * credential; session and membership evidence never belong in these DTOs. */
export interface TenantContextAssertion {
  readonly tabId: string;
  readonly expectedContext: string;
  readonly expectedRevision: number;
}
export type TenantContextRecovery = TenantContextReply | Readonly<{ tabId: string; status: 'inactive' }>;
