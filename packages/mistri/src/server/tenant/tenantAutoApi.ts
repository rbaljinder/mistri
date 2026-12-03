/**
 * Resolves `api.auto` for a tenant App against its tenant-visible schema and grants.
 * Kept as a leaf module inside `server/tenant/` so `tenantApiExport`, `tenantApiReadOwner`,
 * and `apiInitCommand` can all share it without creating a runtime import cycle through
 * `tenantEnrollment`.
 */
import { resolveAppAccess, tenantBusinessApp, type AppDef } from '../../shared/app.js';
import { resolveAutoApi } from '../api/apiAutoExposure.js';
import { tenantCommandEvidence } from '../api/apiTenantCommandCatalog.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';
import type { TenantOwnershipSnapshot } from './tenantOwnership.js';
import { tenantAuthoringSchema, tenantVisibleFields } from './tenantVisibleFields.js';

/** Resolve `api.auto` for a tenant App against its tenant-visible schema and grants. */
export function resolveTenantAutoApi(
  enrolled: AppDef,
  ownership: TenantOwnershipSnapshot,
  registry: BusinessCommandRegistry | undefined,
): AppDef {
  if (!enrolled.api?.auto) return enrolled;
  const business = tenantBusinessApp(enrolled);
  const schema = tenantAuthoringSchema(ownership);
  return resolveAutoApi(enrolled, schema, {
    ...(registry ? { commands: registry, evidence: tenantCommandEvidence(ownership) } : {}),
    accessFor: (role) => tenantVisibleFields(ownership, resolveAppAccess(business, ownership.schema, [role])),
    skipResource: (tableId) => {
      const source = enrolled.resources?.[tableId]?.source;
      if (source !== undefined && enrolled.sources?.[source]?.realm === 'platform') return 'platform-only source';
      if (ownership.ownership[tableId]?.kind === 'platform') return 'platform-owned resource';
      return undefined;
    },
    managedOwnership: Object.fromEntries(
      Object.entries(ownership.ownership).flatMap(([table, info]) => (info.kind === 'tenant' ? [[table, info.column]] : [])),
    ),
  });
}
