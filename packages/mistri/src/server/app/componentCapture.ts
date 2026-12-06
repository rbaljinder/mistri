/**
 * Leaf helper for capturing compiled browser component bundles for tenant and
 * auth hosts without pulling Rolldown or the App loader into cold-start paths
 * and without counting compiled JS/CSS/source-map payloads against
 * `captureTenantData`'s 16 MB tenant-evidence cap.
 */
import { isProxy } from 'node:util/types';
import { captureTenantData, denyTenant, tenantOptions } from '@mistriwork/engine/server/evidence.js';
import type { CompiledComponents } from './appComponents.js';

/**
 * Snapshot compiled components for tenant hosts without counting compiled
 * JS/CSS/source-map payloads against `captureTenantData`'s 16 MB tenant-evidence
 * cap. Metadata (`entries`, `kit`) is captured through `captureTenantData`;
 * `files` is copied into a frozen null-prototype record after verifying every
 * own property is an enumerable string value (no proxies, accessors, or symbols).
 */
export function captureCompiledComponents(raw: unknown): CompiledComponents | undefined {
  if (raw === undefined) return undefined;
  const given = tenantOptions(raw, ['entries', 'files', 'kit', 'mapDir', 'maps']);
  const metadata = captureTenantData({
    entries: given.entries,
    ...(given.kit !== undefined ? { kit: given.kit } : {}),
  }) as Pick<CompiledComponents, 'entries' | 'kit'>;
  const rawFiles = given.files;
  if (!rawFiles || typeof rawFiles !== 'object' || isProxy(rawFiles) || Array.isArray(rawFiles)) return denyTenant();
  const prototype = Object.getPrototypeOf(rawFiles);
  if (prototype !== null && prototype !== Object.prototype) return denyTenant();
  const files: Record<string, string> = Object.create(null);
  for (const key of Reflect.ownKeys(rawFiles)) {
    if (typeof key !== 'string') return denyTenant();
    const descriptor = Object.getOwnPropertyDescriptor(rawFiles, key);
    if (!descriptor?.enumerable || !('value' in descriptor) || typeof descriptor.value !== 'string') return denyTenant();
    files[key] = descriptor.value;
  }
  let mapDir: string | undefined;
  if (given.mapDir !== undefined) {
    if (typeof given.mapDir !== 'string' || !given.mapDir.length) return denyTenant();
    mapDir = given.mapDir;
  }
  let maps: ReadonlySet<string> | undefined;
  if (given.maps !== undefined) {
    if (!(given.maps instanceof Set) || isProxy(given.maps) || Object.getPrototypeOf(given.maps) !== Set.prototype) return denyTenant();
    const copied = new Set<string>();
    for (const item of Set.prototype.values.call(given.maps)) {
      if (typeof item !== 'string' || !item.length) return denyTenant();
      copied.add(item);
    }
    maps = copied;
  }
  return Object.freeze({
    ...metadata,
    files: Object.freeze(files),
    ...(mapDir !== undefined ? { mapDir } : {}),
    ...(maps !== undefined ? { maps } : {}),
  }) as CompiledComponents;
}
