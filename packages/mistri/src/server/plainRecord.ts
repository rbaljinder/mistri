/**
 * Shared plain-object validation for server definition modules (commands, jobs,
 * workflows, decisions), rejecting Proxies, inherited prototypes, reserved
 * keys, and non-enumerable or accessor descriptors.
 */
import { isProxy } from 'node:util/types';

const RESERVED_RECORD_KEYS = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);

export function validatePlainRecord(
  value: unknown,
  where: string,
  fail: (message: string) => never,
  options?: { readonly copy?: boolean; readonly carried?: symbol },
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isProxy(value)) {
    return fail(`${where} must be a plain object.`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    return fail(`${where} must not inherit configuration.`);
  }
  const copy: Record<string, unknown> | undefined = options?.copy ? Object.create(null) : undefined;
  for (const key of Reflect.ownKeys(value)) {
    if (options?.carried !== undefined && key === options.carried) continue;
    if (typeof key !== 'string' || RESERVED_RECORD_KEYS.has(key)) {
      return fail(`${where} has an unsafe property.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!descriptor.enumerable || !('value' in descriptor)) {
      return fail(`${where} must contain only enumerable data properties.`);
    }
    if (copy) copy[key] = descriptor.value;
  }
  return copy ?? (value as Record<string, unknown>);
}
