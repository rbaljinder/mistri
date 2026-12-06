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

/** Append out-of-band change notifications to a tenant App's live change store and wake active SSE hubs. */
export async function notifyTenantLiveChanges(
  app: AppDef,
  ownership: TenantOwnershipSnapshot,
  changes: readonly LiveChangeNotification[],
): Promise<void> {
  if (!changes.length) return;
  const entries: LiveEntry[] = [];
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
      const targetBare = bareTable(change.table);
      const found = Object.entries(ownership.resources).find(([, phys]) => phys === change.table || bareTable(phys) === targetBare);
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
