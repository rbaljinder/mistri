/**
 * Zero-dependency pluggable L2 catalog snapshot cache hook for `PostgresAdapter`.
 *
 * Keeps `@mistriwork/engine` decoupled from `@mistriwork/mistri`'s Valkey/shared-cache
 * layer and adds zero modules to CLI startup. When `sharedCache.ts` configures an
 * encrypted shared cache, it registers an authenticated L2 backend here so cold pods
 * booting behind a load balancer can reuse attested PostgreSQL catalog descriptions
 * keyed by `(version, describes)` instead of running all 6 catalog introspection queries.
 */
import type { DatabaseSchema } from '../shared/schema.js';

interface CatalogSnapshotCacheBackend {
  get(key: string): Promise<DatabaseSchema | undefined>;
  set(key: string, schema: DatabaseSchema, ttlMs: number): Promise<void>;
}

let backend: CatalogSnapshotCacheBackend | undefined;

/** Register (or clear) the process-wide L2 catalog snapshot cache backend. */
export function registerCatalogSnapshotCache(next: CatalogSnapshotCacheBackend | undefined): void {
  backend = next;
}

/** Whether an L2 catalog snapshot cache backend is currently active. */
export function hasCatalogSnapshotCache(): boolean {
  return backend !== undefined;
}

/** Read a validated `DatabaseSchema` snapshot from L2, failing closed to `undefined` on any error or malformed shape. */
export async function readSharedCatalogSnapshot(key: string): Promise<DatabaseSchema | undefined> {
  if (!backend) return undefined;
  try {
    const value = await backend.get(key);
    if (!value || typeof value !== 'object' || !Array.isArray(value.tables)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** Store an attested `DatabaseSchema` snapshot in L2 (best-effort, never throws). */
export function writeSharedCatalogSnapshot(key: string, schema: DatabaseSchema, ttlMs: number): void {
  if (!backend) return;
  try {
    void backend.set(key, schema, ttlMs).catch(() => {});
  } catch {
    /* best effort */
  }
}
