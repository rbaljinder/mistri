/**
 * Out-of-band live sync notifications (`handler.notifyChange`) for tenant Apps:
 * resolves physical table names, enforces `tenantId` on tenant-owned tables,
 * and appends to the tenant writer's live change store.
 */
import { bareTable, type LiveEntry } from '../../adapters/live/liveChange.js';
import type { AppDef } from '../../shared/app.js';
import { liveSyncOn } from '../live/liveBinding.js';
import { buildLiveNotificationEntry, liveStoreOf, validateLiveNotification, type LiveChangeNotification } from '../live/liveStore.js';
import { tenantLiveHub } from './tenantLive.js';
import type { TenantOwnershipSnapshot } from './tenantOwnership.js';

const physicalLookupCache = new WeakMap<
  TenantOwnershipSnapshot,
  Readonly<{ byPhysical: ReadonlyMap<string, readonly [string, string]>; byBare: ReadonlyMap<string, readonly [string, string]> }>
>();

function physicalLookupOf(ownership: TenantOwnershipSnapshot) {
  let cached = physicalLookupCache.get(ownership);
  if (!cached) {
    const byPhysical = new Map<string, readonly [string, string]>();
    const byBare = new Map<string, readonly [string, string]>();
    for (const [logical, physical] of Object.entries(ownership.resources)) {
      if (!byPhysical.has(physical)) byPhysical.set(physical, [logical, physical]);
      const bare = bareTable(physical);
      if (!byBare.has(bare)) byBare.set(bare, [logical, physical]);
    }
    cached = { byPhysical, byBare };
    physicalLookupCache.set(ownership, cached);
  }
  return cached;
}

/** Append out-of-band change notifications to a tenant App's live change store and wake active SSE hubs. */
export async function notifyTenantLiveChanges(
  app: AppDef,
  ownership: TenantOwnershipSnapshot,
  changes: readonly LiveChangeNotification[],
): Promise<void> {
  if (!changes.length) return;
  const entries: LiveEntry[] = [];
  let lookup: ReturnType<typeof physicalLookupOf> | undefined;
  for (const raw of changes) {
    const change = validateLiveNotification(raw);
    let logical: string | undefined;
    let physical: string | undefined;
    const qualified = change.source ? `${change.source}.${change.table}` : undefined;
    if (qualified && Object.hasOwn(ownership.resources, qualified)) {
      logical = qualified;
      physical = ownership.resources[qualified];
    } else if (Object.hasOwn(ownership.resources, change.table)) {
      logical = change.table;
      physical = ownership.resources[change.table];
    } else {
      lookup ??= physicalLookupOf(ownership);
      const found = lookup.byPhysical.get(change.table) ?? lookup.byBare.get(bareTable(change.table));
      if (found) {
        [logical, physical] = found;
      }
    }
    if (!logical || !physical) {
      throw new Error(`notifyChange: unknown table "${change.table}" for App "${app.id}".`);
    }
    const rule = ownership.ownership[logical];
    if (rule?.kind === 'tenant' && !change.tenantId) {
      throw new Error(`notifyChange: tenantId is required for tenant-owned table "${change.table}".`);
    }
    if (app.resources?.[logical]?.live === false) continue;
    const entry = buildLiveNotificationEntry(physical, change, change.tenantId);
    if (entry) entries.push(entry);
  }
  if (!entries.length || !liveSyncOn() || !app.live) return;
  const hub = tenantLiveHub(ownership);
  if (!hub) return;
  const store = liveStoreOf(hub.adapter);
  if (!store?.append) return;
  const tenants = new Set(entries.map((entry) => entry.tenant ?? null));
  await store.append({
    at: Date.now(),
    actor: '',
    tenant: tenants.size === 1 ? [...tenants][0] : null,
    entries,
  });
}
