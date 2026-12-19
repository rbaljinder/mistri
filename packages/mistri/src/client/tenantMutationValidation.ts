/**
 * Client-side payload sanitization and field-allowlist validation for tenant
 * mutations, extracted from `tenantTransport.ts`.
 */
import { historyToken } from '@mistriwork/kit/client/historyToken.js';
import { recordKey, writeValues } from '@mistriwork/kit/client/resourceRequests.js';
import { MUTATION_PATHS } from '@mistriwork/kit/client/writePaths.js';
import { say } from './copy/tenancy/tenantMutationValidation.js';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && value === value.trim() && !/\p{Cc}/u.test(value);

const mutationFields: Record<(typeof MUTATION_PATHS)[number], readonly string[]> = {
  /* A record's lines (`form.lines`) go with its save; the row policy judges each one (scopedWrites.ts). */
  '/api/update': ['table', 'key', 'values', 'column', 'value', 'expected', 'lines'],
  '/api/insert': ['table', 'values', 'lines'],
  // A file into a file resource: the bytes as base64, the row they belong to in `values`.
  // `parent` is the record the related list hangs off: the server writes the link to it (files/uploadParent.ts).
  '/api/file/upload': ['table', 'values', 'file', 'parent'],
  '/api/delete': ['table', 'key', 'confirm'],
  '/api/revert': ['limit', 'confirm', 'expectedId'],
  // A CSV file into a resource this member writes: checked, then written in one transaction of the lease's tenant.
  '/api/import': ['table', 'view', 'name', 'csv', 'mapping', 'mode', 'skipRefused'],
  '/api/commands/prepare': ['command', 'commandVersion', 'key', 'keys'],
  '/api/commands/execute': ['command', 'commandVersion', 'key', 'keys', 'expectedVersion', 'expectedVersions', 'idempotencyKey', 'input'],
  '/api/commands/status': ['command', 'commandVersion', 'key', 'keys', 'expectedVersion', 'expectedVersions', 'idempotencyKey', 'input'],
  // A signed-in saved form's step, resume, review, submit or discard: the server finds the draft by its owner.
  '/api/commands/draft': ['form', 'op', 'step', 'draft', 'version', 'request'],
  // A file held for a signed-in form's command: sent on its own as it is picked, named in the input by its id.
  '/api/commands/files': ['command', 'field', 'file'],
};

export const isTenantMutationPath = (path: string): boolean => (MUTATION_PATHS as readonly string[]).includes(path);

export const mutationError = (message: string, outcome: 'not_applied' | 'rejected' | 'unknown', detail: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), detail, { outcome });

/** Capture only inert JSON data before dispatch. Accessors, hidden properties,
 * cycles and lossy JSON coercion must not turn a submitted attempt into another. */
export function mutationData(value: unknown, ancestors = new Set<object>(), depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
    return value;
  if (depth > 32 || !value || typeof value !== 'object' || ancestors.has(value)) throw new Error(say('invalidMutationData'));
  const array = Array.isArray(value),
    prototype = Object.getPrototypeOf(value);
  if (!array && prototype !== Object.prototype && prototype !== null) throw new Error(say('invalidMutationData'));
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(value).length) throw new Error(say('invalidMutationData'));
  ancestors.add(value);
  try {
    const pairs = Object.entries(descriptors)
      .filter(([key]) => !array || key !== 'length')
      .map(([key, descriptor]) => {
        if (!descriptor.enumerable || !('value' in descriptor)) throw new Error(say('invalidMutationData'));
        return [key, mutationData(descriptor.value, ancestors, depth + 1)] as const;
      });
    if (!array) return Object.fromEntries(pairs);
    if (pairs.length !== value.length || pairs.some(([key], index) => key !== String(index))) throw new Error(say('invalidMutationData'));
    return pairs.map(([, item]) => item);
  } finally {
    ancestors.delete(value);
  }
}

export function mutationBody(path: string, body: Record<string, unknown>): void {
  if (Object.keys(body).some((key) => !mutationFields[path as keyof typeof mutationFields].includes(key)))
    throw new Error(say('invalidMutationFields'));
  if (path === '/api/revert') {
    if (
      (body.confirm !== undefined && typeof body.confirm !== 'boolean') ||
      (body.expectedId !== undefined && historyToken(body.expectedId, true) === undefined) ||
      (body.confirm === true && historyToken(body.expectedId, true) === undefined) ||
      (body.limit !== undefined && (!Number.isSafeInteger(body.limit) || (body.limit as number) < 1))
    )
      throw new Error(say('invalidUndoRequest'));
    return;
  }
  if (path === '/api/import') {
    if (
      !id(body.table) ||
      typeof body.csv !== 'string' ||
      !Array.isArray(body.mapping) ||
      (body.mode !== 'check' && body.mode !== 'commit')
    ) {
      throw new Error(say('invalidImportRequest'));
    }
    return;
  }
  if (path === '/api/commands/draft') {
    /* The envelope a step or submit carries is the command's own, judged by the server as an execute's is; the
       draft id is only a hint, which the owner predicate decides (forms/draftHttp.ts). */
    if (
      !id(body.form) ||
      typeof body.op !== 'string' ||
      (body.step !== undefined && !id(body.step)) ||
      (body.draft !== undefined && typeof body.draft !== 'string' && typeof body.draft !== 'number') ||
      (body.version !== undefined && typeof body.version !== 'string') ||
      (body.request !== undefined && !object(body.request))
    )
      throw new Error(say('invalidCommandRequest'));
    return;
  }
  if (path === '/api/commands/files') {
    if (!id(body.command) || !id(body.field) || !object(body.file)) throw new Error(say('invalidCommandRequest'));
    return;
  }
  if (path.startsWith('/api/commands/')) {
    if (!id(body.command) || !Number.isSafeInteger(body.commandVersion) || (body.commandVersion as number) < 1)
      throw new Error(say('invalidCommandRequest'));
    /* A command that names no record (`targets: 'none'`: a signed-in form's)
       sends an empty key; a bulk command (`targets: 'many'`) sends `keys` and `expectedVersions`. */
    const bulk = body.keys !== undefined;
    if (bulk) {
      if (body.key !== undefined || !Array.isArray(body.keys) || !body.keys.length) throw new Error(say('invalidCommandRequest'));
      for (const each of body.keys) recordKey(each);
    } else if (!(object(body.key) && Object.keys(body.key).length === 0)) {
      recordKey(body.key);
    }
    if (path !== '/api/commands/prepare') {
      const validVersions = bulk
        ? Array.isArray(body.expectedVersions) &&
          body.expectedVersions.length === (body.keys as unknown[]).length &&
          body.expectedVersions.every((v) => Number.isSafeInteger(v) && (v as number) >= 0)
        : Number.isSafeInteger(body.expectedVersion) && (body.expectedVersion as number) >= 0;
      if (!validVersions || !id(body.idempotencyKey) || !object(body.input)) throw new Error(say('invalidCommandRequest'));
    }
    return;
  }
  if (!id(body.table)) throw new Error(say('invalidRecordRequest'));
  if (path === '/api/file/upload') {
    const file = body.file;
    if (
      !object(file) ||
      Object.keys(file).some((key) => !['name', 'type', 'data'].includes(key)) ||
      typeof file.name !== 'string' ||
      (file.type !== undefined && typeof file.type !== 'string') ||
      typeof file.data !== 'string' ||
      !object(body.values) ||
      (body.parent !== undefined && (!object(body.parent) || !id(body.parent.table) || !object(body.parent.key)))
    )
      throw new Error(say('invalidWriteValues'));
    writeValues(body.values);
    return;
  }
  if (path !== '/api/insert') recordKey(body.key);
  if (path === '/api/delete') {
    if (body.confirm !== undefined && typeof body.confirm !== 'boolean') throw new Error(say('invalidDeleteRequest'));
  } else {
    if (body.values !== undefined) {
      if (!object(body.values)) throw new Error(say('invalidWriteValues'));
      writeValues(body.values);
    } else if (path === '/api/update' && id(body.column)) writeValues({ [body.column]: body.value ?? null });
    else throw new Error(say('invalidWriteValues'));
    if (body.expected !== undefined) {
      if (!object(body.expected)) throw new Error(say('invalidExpectedValues'));
      writeValues(body.expected);
    }
  }
}
