/** Private encrypted cursor data, never bearer authority or query admission. */
import { createCipheriv, createDecipheriv, randomFillSync } from 'node:crypto';
import { types } from 'node:util';
import { createApiReadBoundaryCodec } from './apiReadBoundary.js';

const NONCE_POOL = Buffer.allocUnsafe(4092); // 341 * 12 bytes
let noncePoolOffset = NONCE_POOL.length;
function nextCursorNonce(): Buffer {
  if (noncePoolOffset + 12 > NONCE_POOL.length) {
    randomFillSync(NONCE_POOL);
    noncePoolOffset = 0;
  }
  const nonce = NONCE_POOL.subarray(noncePoolOffset, noncePoolOffset + 12);
  noncePoolOffset += 12;
  return nonce;
}

const PREFIX = 'twc1.',
  DOMAIN = Buffer.from('mistri:api-read-cursor:twc1');
const MAX_PLAIN = 3000,
  MAX_TOKEN = 4096;
const fail = (): never => {
  throw new Error('API read cursor is unavailable.');
};
const record = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) return fail();
  return value as Record<string, unknown>;
};
const time = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000 ? value : fail();
const LONE_SURROGATE = /\p{Cs}/u;
const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Cs}]/u;
const text = (value: unknown): string =>
  typeof value === 'string' && !!value && value === value.trim() && !CONTROL_OR_SURROGATE.test(value) && Buffer.byteLength(value) <= 256
    ? value
    : fail();
type BoundaryArgs = Parameters<typeof createApiReadBoundaryCodec>;

function ownPlain(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return fail();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return fail();
  return value as Record<string, unknown>;
}

function ownDataValue(obj: Record<string, unknown>, key: string): unknown {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return fail();
  return desc.value;
}

function canonicalScalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return fail();
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'string') {
    if (LONE_SURROGATE.test(value)) return fail();
    return JSON.stringify(value);
  }
  return fail();
}

/** Expected bindings must be freshly computed by a trusted caller. Their
 * equality proves neither host identity, current grants nor DB collation.
 * No TTL/default representation, key persistence or live transport is chosen.
 */
export function createApiReadCursorCodec(
  secret: unknown,
  operation: BoundaryArgs[0],
  schema: BoundaryArgs[1],
  order: BoundaryArgs[2],
  options: BoundaryArgs[3],
) {
  let key: Buffer;
  try {
    if (
      types.isProxy(secret) ||
      !types.isUint8Array(secret) ||
      ![Uint8Array.prototype, Buffer.prototype].includes(Object.getPrototypeOf(secret))
    )
      return fail();
    const descriptors = Object.getOwnPropertyDescriptors(secret);
    if (Reflect.ownKeys(descriptors).length !== 32) return fail();
    key = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) {
      const descriptor = descriptors[String(i)];
      if (
        !descriptor ||
        !('value' in descriptor) ||
        typeof descriptor.value !== 'number' ||
        !Number.isInteger(descriptor.value) ||
        descriptor.value < 0 ||
        descriptor.value > 255
      )
        return fail();
      key[i] = descriptor.value;
    }
  } catch {
    return fail();
  }
  const boundary = createApiReadBoundaryCodec(operation, schema, order, options);
  const operationId = operation.id,
    integers = options.integers;
  const sortedBoundaryKeys = Object.freeze([...order.map((o) => o.column)].sort());
  const validatedBindings = new WeakMap<object, ReturnType<typeof parseBinding>>();
  const parseBinding = (raw: unknown) => {
    const obj = ownPlain(raw);
    if (Reflect.ownKeys(obj).length !== 7) return fail();
    const apiVersion = ownDataValue(obj, 'apiVersion');
    const appId = ownDataValue(obj, 'appId');
    const opId = ownDataValue(obj, 'operationId');
    const scopeFingerprint = ownDataValue(obj, 'scopeFingerprint');
    const queryFingerprint = ownDataValue(obj, 'queryFingerprint');
    const orderFingerprint = ownDataValue(obj, 'orderFingerprint');
    const ints = ownDataValue(obj, 'integers');
    if (typeof apiVersion !== 'number' || !Number.isSafeInteger(apiVersion) || apiVersion < 1 || opId !== operationId || ints !== integers)
      return fail();
    return Object.freeze({
      appId: text(appId),
      apiVersion,
      operationId: text(opId),
      scopeFingerprint: text(scopeFingerprint),
      queryFingerprint: text(queryFingerprint),
      orderFingerprint: text(orderFingerprint),
      integers,
    });
  };
  const binding = (raw: unknown) => {
    if (raw && typeof raw === 'object' && Object.isFrozen(raw)) {
      const hit = validatedBindings.get(raw);
      if (hit) return hit;
      const parsed = parseBinding(raw);
      validatedBindings.set(raw, parsed);
      return parsed;
    }
    return parseBinding(raw);
  };
  const typed = (raw: unknown) => {
    const obj = ownPlain(raw);
    const rawKeys = Reflect.ownKeys(obj);
    if (rawKeys.length !== sortedBoundaryKeys.length) return fail();
    const copy: Record<string, unknown> = Object.create(null);
    for (let i = 0; i < sortedBoundaryKeys.length; i++) {
      const k = sortedBoundaryKeys[i]!;
      const v = ownDataValue(obj, k);
      if (typeof v === 'string' && LONE_SURROGATE.test(v)) return fail();
      if (typeof v === 'number' && !Number.isFinite(v)) return fail();
      copy[k] = typeof v === 'number' && Object.is(v, -0) ? 0 : v;
    }
    return boundary.encode(copy);
  };
  const sortedBoundaryKeyJson = sortedBoundaryKeys.map((k) => JSON.stringify(k));
  const encodeCanonicalBoundary = (encoded: Readonly<Record<string, unknown>>): string => {
    let out = '{';
    for (let i = 0; i < sortedBoundaryKeys.length; i++) {
      const k = sortedBoundaryKeys[i]!;
      if (i > 0) out += ',';
      out += sortedBoundaryKeyJson[i]! + ':' + canonicalScalar(encoded[k]);
    }
    return out + '}';
  };
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const bindingPrefixCache = new Map<string, string>();
  const bindingPrefixOf = (b: ReturnType<typeof binding>): string => {
    const cacheKey = `${b.apiVersion}\0${b.appId}\0${b.integers}\0${b.operationId}\0${b.orderFingerprint}\0${b.queryFingerprint}\0${b.scopeFingerprint}`;
    let prefix = bindingPrefixCache.get(cacheKey);
    if (prefix === undefined) {
      prefix =
        `{"binding":{"apiVersion":${b.apiVersion},"appId":${JSON.stringify(b.appId)},"integers":${JSON.stringify(b.integers)},` +
        `"operationId":${JSON.stringify(b.operationId)},"orderFingerprint":${JSON.stringify(b.orderFingerprint)},` +
        `"queryFingerprint":${JSON.stringify(b.queryFingerprint)},"scopeFingerprint":${JSON.stringify(b.scopeFingerprint)}},"boundary":`;
      if (bindingPrefixCache.size >= 256) bindingPrefixCache.delete(bindingPrefixCache.keys().next().value!);
      bindingPrefixCache.set(cacheKey, prefix);
    }
    return prefix;
  };
  const encodeCanonicalPayload = (
    b: ReturnType<typeof binding>,
    bound: Readonly<Record<string, unknown>>,
    issued: number,
    expires: number,
  ): string => `${bindingPrefixOf(b)}${encodeCanonicalBoundary(bound)},"expiresAt":${expires},"issuedAt":${issued}}`;
  return Object.freeze({
    stage: 'encrypted-read-cursor' as const,
    authorization: 'pending' as const,
    collationValidation: 'pending' as const,
    seal(rawBinding: unknown, rawBoundary: unknown, issuedAt: number, expiresAt: number): string {
      try {
        const issued = time(issuedAt),
          expires = time(expiresAt);
        if (expires <= issued) return fail();
        const b = binding(rawBinding);
        const bound = typed(rawBoundary);
        const payload = encodeCanonicalPayload(b, bound, issued, expires);
        if (payload.length * 3 > MAX_PLAIN && Buffer.byteLength(payload, 'utf8') > MAX_PLAIN) return fail();
        const nonce = nextCursorNonce(),
          cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
        cipher.setAAD(DOMAIN);
        const updated = cipher.update(payload, 'utf8');
        const final = cipher.final();
        const tag = cipher.getAuthTag();
        const packed = Buffer.allocUnsafe(12 + updated.length + final.length + tag.length);
        nonce.copy(packed, 0);
        updated.copy(packed, 12);
        if (final.length) final.copy(packed, 12 + updated.length);
        tag.copy(packed, 12 + updated.length + final.length);
        const token = PREFIX + packed.toString('base64url');
        if (token.length > MAX_TOKEN) return fail();
        return token;
      } catch {
        return fail();
      }
    },
    open(token: unknown, expectedBinding: unknown, now: number) {
      try {
        const expected = binding(expectedBinding),
          clock = time(now);
        if (typeof token !== 'string' || token.length > MAX_TOKEN || !token.startsWith(PREFIX)) return fail();
        const body = token.slice(PREFIX.length);
        if (!/^[A-Za-z0-9_-]+$/.test(body)) return fail();
        const bytes = Buffer.from(body, 'base64url');
        if (bytes.length <= 28 || bytes.length > MAX_PLAIN + 28 || bytes.toString('base64url') !== body) return fail();
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
        decipher.setAAD(DOMAIN);
        decipher.setAuthTag(bytes.subarray(-16));
        const head = decipher.update(bytes.subarray(12, -16));
        const tail = decipher.final();
        const plain = tail.length === 0 ? head : Buffer.concat([head, tail]);
        const decoded = utf8Decoder.decode(plain);
        if (Buffer.byteLength(decoded, 'utf8') > MAX_PLAIN) return fail();
        const parsed: unknown = JSON.parse(decoded);
        const payload = record(parsed, ['binding', 'boundary', 'issuedAt', 'expiresAt']);
        const actualBinding = binding(payload.binding);
        if (
          actualBinding.apiVersion !== expected.apiVersion ||
          actualBinding.appId !== expected.appId ||
          actualBinding.integers !== expected.integers ||
          actualBinding.operationId !== expected.operationId ||
          actualBinding.orderFingerprint !== expected.orderFingerprint ||
          actualBinding.queryFingerprint !== expected.queryFingerprint ||
          actualBinding.scopeFingerprint !== expected.scopeFingerprint
        )
          return fail();
        const issuedAt = time(payload.issuedAt),
          expiresAt = time(payload.expiresAt);
        if (expiresAt <= issuedAt || clock < issuedAt || clock >= expiresAt) return fail();
        const value = typed(payload.boundary);
        // Verify exact canonical form of the decrypted JSON (sorted keys, exact wire encoding, no whitespace/duplicates).
        if (encodeCanonicalPayload(actualBinding, value, issuedAt, expiresAt) !== decoded) return fail();
        return Object.freeze({ boundary: value, issuedAt, expiresAt, authorization: 'pending' as const });
      } catch {
        return fail();
      }
    },
  });
}
