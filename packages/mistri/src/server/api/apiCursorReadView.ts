/** Cursor-authenticated predicate planning, not bearer/host authorization or
 * execution. Trusted context must be recomputed by the serving owner. */
import { createHash } from 'node:crypto';
import { isProxy, isUint8Array } from 'node:util/types';
import { snapshot } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import type { AppDef } from '../../shared/appModel.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { resolvePath } from '@mistriwork/engine/shared/view.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import { checkApiReadCatalog } from './apiReadCatalog.js';
import { planApiReadRequest, planApiViewReadRequest } from './apiReadRequest.js';
import { buildCheckedReadView } from './apiReadView.js';
import { createApiReadCursorCodec } from './apiReadCursor.js';
import { composeApiReadContinuation } from './apiReadContinuation.js';
import { apiDialectOf, apiValueCodec, apiIntegerRepresentation } from './apiValueCodec.js';
import type { ApiChosen } from './apiChosen.js';
import { ApiReadFailure } from './apiReadFailure.js';

interface Context {
  secret: Uint8Array;
  scopeFingerprint: string;
  deploymentId: string;
  catalogId: string;
  ttlMs: number;
}
const refuse = (): never => {
  throw new Error('API cursor read planning is unavailable.');
};
const fingerprint = (value: unknown) => createHash('sha256').update(snapshot(value, 1048576).json).digest('hex');

const scopeFingerprintCache = new Map<string, string>();
const orderFingerprintCache = new Map<string, string>();
const simpleQueryFingerprintCache = new Map<string, string>();
const cursorCodecCache = new WeakMap<
  Uint8Array,
  WeakMap<DatabaseSchema, Map<string, { keyBytes: Buffer; codec: ReturnType<typeof createApiReadCursorCodec> }>>
>();

function boundedCache<V>(map: Map<string, V>, key: string, compute: () => V, max = 256): V {
  const hit = map.get(key);
  if (hit !== undefined) return hit;
  const val = compute();
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, val);
  return val;
}

function readCursorRequest(raw: unknown): { operationId: string; query: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || isProxy(raw)) return refuse();
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return refuse();
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 2) return refuse();
  let operationId: unknown;
  let query: unknown;
  for (let i = 0; i < 2; i++) {
    const k = keys[i];
    if (k !== 'operationId' && k !== 'query') return refuse();
    const desc = Object.getOwnPropertyDescriptor(raw, k);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
    const val = desc.value;
    if (typeof val !== 'string' || /\p{Cs}/u.test(val)) return refuse();
    if (k === 'operationId') operationId = val;
    else query = val;
  }
  if (typeof operationId !== 'string' || typeof query !== 'string') return refuse();
  if (operationId.length + query.length + 32 > 32768) return refuse();
  return { operationId, query };
}

function readCursorContext(context: unknown): { secret: unknown; metadata: Omit<Context, 'secret'> } {
  if (!context || typeof context !== 'object' || Array.isArray(context) || isProxy(context)) return refuse();
  const proto = Object.getPrototypeOf(context);
  if (proto !== Object.prototype && proto !== null) return refuse();
  const keys = Reflect.ownKeys(context);
  if (keys.length !== 5) return refuse();
  let secret: unknown;
  let scopeFingerprint: unknown;
  let deploymentId: unknown;
  let catalogId: unknown;
  let ttlMs: unknown;
  let seenMask = 0;
  for (let i = 0; i < 5; i++) {
    const k = keys[i];
    const desc = Object.getOwnPropertyDescriptor(context, k);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return refuse();
    if (k === 'secret') {
      seenMask |= 1;
      secret = desc.value;
    } else if (k === 'scopeFingerprint') {
      seenMask |= 2;
      scopeFingerprint = desc.value;
    } else if (k === 'deploymentId') {
      seenMask |= 4;
      deploymentId = desc.value;
    } else if (k === 'catalogId') {
      seenMask |= 8;
      catalogId = desc.value;
    } else if (k === 'ttlMs') {
      seenMask |= 16;
      ttlMs = desc.value;
    } else return refuse();
  }
  if (seenMask !== 31) return refuse();
  for (const value of [scopeFingerprint, deploymentId, catalogId]) {
    if (typeof value !== 'string' || !value || value.trim() !== value || /[\p{Cc}\p{Cs}]/u.test(value) || Buffer.byteLength(value) > 256)
      return refuse();
  }
  if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) return refuse();
  return {
    secret,
    metadata: {
      scopeFingerprint: scopeFingerprint as string,
      deploymentId: deploymentId as string,
      catalogId: catalogId as string,
      ttlMs,
    },
  };
}

/* The catalog's identity, streamed into the hash rather than written out first. An App of a few
   hundred tables and their columns is past the 1 MiB and 10,000 nodes a snapshot of untrusted input is held to, and
   every paged read was refused for it. Only already-captured catalog data reaches this (captureTenantData bounds it,
   at 262,144 nodes); it is the same canonical spelling — UTF-16 sorted keys, JSON numbers — and an undefined member
   is left out as JSON leaves it out. Do not discard schema names or annotations. */
function catalogFingerprint(value: unknown) {
  const hash = createHash('sha256');
  const visit = (item: unknown): void => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') hash.update(JSON.stringify(item));
    else if (typeof item === 'number') {
      if (!Number.isFinite(item)) refuse();
      hash.update(JSON.stringify(Object.is(item, -0) ? 0 : item));
    } else if (Array.isArray(item)) {
      hash.update('[');
      item.forEach((member, index) => {
        if (index) hash.update(',');
        if (member === undefined) refuse();
        visit(member);
      });
      hash.update(']');
    } else if (item && typeof item === 'object') {
      hash.update('{');
      let first = true;
      for (const key of Object.keys(item).sort()) {
        const member = (item as Record<string, unknown>)[key];
        if (member === undefined) continue;
        hash.update(`${first ? '' : ','}${JSON.stringify(key)}:`);
        first = false;
        visit(member);
      }
      hash.update('}');
    } else refuse();
  };
  visit(value);
  return hash.digest('hex');
}

const actualCatalogCache = new WeakMap<object, WeakMap<object, Map<string, string>>>();
function cachedActualCatalog(
  capturedApp: AppDef,
  capturedSchema: DatabaseSchema,
  catalog: ReturnType<typeof checkApiReadCatalog>,
  resource: string,
): string {
  let bySchema = actualCatalogCache.get(catalog);
  if (!bySchema) {
    bySchema = new WeakMap();
    actualCatalogCache.set(catalog, bySchema);
  }
  let byResource = bySchema.get(capturedSchema);
  if (!byResource) {
    byResource = new Map();
    bySchema.set(capturedSchema, byResource);
  }
  let digest = byResource.get(resource);
  if (digest === undefined) {
    digest = catalogFingerprint({
      appId: capturedApp.id,
      api: capturedApp.api,
      resources: capturedApp.resources,
      operations: catalog.operations,
      // Introspection timestamp and approximate counts are not schema identity.
      // The engine that reads this operation's table; on several connections each table names its own.
      schema: {
        dialect: apiDialectOf(capturedSchema, resource),
        foreignKeys: capturedSchema.foreignKeys,
        tables: capturedSchema.tables.map((table) => ({
          id: table.id,
          name: table.name,
          schema: table.schema,
          isView: table.isView,
          columns: table.columns,
          ...(table.sourceDialect === undefined ? {} : { sourceDialect: table.sourceDialect }),
        })),
      },
    });
    byResource.set(resource, digest);
  }
  return digest;
}

interface CachedSimpleBaseline {
  readonly plan: ReturnType<typeof planApiReadRequest> | ReturnType<typeof planApiViewReadRequest>;
  readonly baseline: ReturnType<typeof buildCheckedReadView>;
  readonly orderKey: string;
  readonly queryFingerprint: string;
}
const simpleBaselineCache = new WeakMap<object, WeakMap<object, Map<string, CachedSimpleBaseline>>>();

export function createApiCursorReadView(
  app: AppDef,
  schema: DatabaseSchema,
  request: { operationId: string; query: string },
  options: { integers: 'decimal-string' | 'number' },
  context: Context,
  now: Date,
  /** A tenant App's catalog, from trusted composition; otherwise checked here. */
  given?: ReturnType<typeof checkApiReadCatalog>,
  /** The picks the call named (apiChosen.ts), read again by the owner under the token's reader. */
  chosen?: ApiChosen,
) {
  try {
    const trustedFrozen =
      given !== undefined &&
      !isProxy(app) &&
      Object.isFrozen(app) &&
      !isProxy(schema) &&
      Object.isFrozen(schema) &&
      !isProxy(given) &&
      Object.isFrozen(given);
    const capturedApp = trustedFrozen ? app : captureTenantData(app),
      capturedSchema = trustedFrozen ? schema : captureTenantData(schema);
    const raw = readCursorRequest(request);
    const { secret, metadata } = readCursorContext(context);
    const instant = Date.prototype.getTime.call(now),
      expiresAt = instant + metadata.ttlMs;
    if (!Number.isSafeInteger(instant) || instant < 0 || !Number.isSafeInteger(expiresAt) || expiresAt > 8640000000000000) return refuse();
    const integers = apiIntegerRepresentation(options),
      policy = { integers } as const;
    const catalog = given
      ? trustedFrozen
        ? given
        : captureTenantData(given)
      : checkApiReadCatalog(capturedApp.api!, capturedApp, capturedSchema);
    const operation = catalog.operations.find((operation) => operation.id === raw.operationId);
    if (!operation || operation.kind === 'item') return refuse();
    // Fast-path simple cursor extraction: when the query has a single plain `cursor=<token>`
    // parameter and no duplicate/encoded `cursor` spelling, strip it ONLY to look up the
    // cached baseline plan/view while preserving exact strict validation semantics.
    let cursorFromFastStrip: string | undefined;
    let baselineQuery = raw.query;
    let canCacheSimple = trustedFrozen && chosen === undefined;
    if (canCacheSimple && raw.query.includes('cursor')) {
      const stripped = raw.query.startsWith('?') ? raw.query.slice(1) : raw.query;
      const parts = stripped.split('&');
      const kept: string[] = [];
      let foundCursor: string | undefined;
      let clean = true;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!;
        const eq = part.indexOf('=');
        const rawKey = eq >= 0 ? part.slice(0, eq) : part;
        if (rawKey.includes('%') || rawKey.includes('+')) {
          clean = false;
          break;
        }
        if (rawKey === 'cursor') {
          if (foundCursor !== undefined || eq < 0) {
            clean = false;
            break;
          }
          const rawVal = part.slice(eq + 1);
          if (!rawVal || rawVal.includes('%') || rawVal.includes('+')) {
            clean = false;
            break;
          }
          foundCursor = rawVal;
        } else {
          kept.push(part);
        }
      }
      if (clean && foundCursor !== undefined) {
        cursorFromFastStrip = foundCursor;
        baselineQuery = kept.join('&');
      } else {
        canCacheSimple = false;
      }
    }
    let simpleMap: Map<string, CachedSimpleBaseline> | undefined;
    const simpleKey = canCacheSimple ? `${operation.id}\0${integers}\0${baselineQuery}` : '';
    let cachedSimple: CachedSimpleBaseline | undefined;
    if (canCacheSimple) {
      let bySchema = simpleBaselineCache.get(catalog);
      if (!bySchema) simpleBaselineCache.set(catalog, (bySchema = new WeakMap()));
      simpleMap = bySchema.get(capturedSchema);
      if (!simpleMap) bySchema.set(capturedSchema, (simpleMap = new Map()));
      cachedSimple = simpleMap.get(simpleKey);
    }
    let plan: ReturnType<typeof planApiReadRequest> | ReturnType<typeof planApiViewReadRequest>;
    let baseline: ReturnType<typeof buildCheckedReadView>;
    let orderKey: string;
    let cachedQueryFingerprint: string | undefined;
    if (cachedSimple) {
      plan =
        cursorFromFastStrip === undefined
          ? cachedSimple.plan
          : (Object.freeze({ ...cachedSimple.plan, unverifiedCursor: cursorFromFastStrip }) as typeof cachedSimple.plan);
      baseline = cachedSimple.baseline;
      orderKey = cachedSimple.orderKey;
      cachedQueryFingerprint = cachedSimple.queryFingerprint;
    } else {
      // Parse the ORIGINAL request first, including duplicate/encoded cursor
      // spellings. Only a successful strict parse permits removing that member.
      plan =
        operation.kind === 'view'
          ? planApiViewReadRequest(capturedApp, capturedSchema, raw.operationId, raw.query, policy, new Date(instant), catalog, chosen)
          : planApiReadRequest(capturedApp, capturedSchema, raw.operationId, raw.query, policy, catalog, new Date(instant), chosen);
      const table = capturedSchema.tables.find((table) => table.id === operation.resource)!;
      for (const order of plan.order) {
        const resolved = resolvePath(capturedSchema, table.id, order.column);
        const colDialect = apiDialectOf(capturedSchema, resolved.table.id);
        // Text is ordered and compared by bytes on both sides (apiReadView,
        // apiReadBoundary). Dates stay refused: their wire form is not the
        // stored value on every engine, so the boundary could not be exact.
        if (!['integer', 'number', 'boolean', 'text'].includes(apiValueCodec(resolved.column, colDialect, integers).kind)) return refuse();
      }
      const baselinePlan = plan.unverifiedCursor === undefined ? plan : Object.freeze({ ...plan, unverifiedCursor: undefined });
      baseline = buildCheckedReadView(capturedSchema, baselinePlan, policy);
      orderKey = plan.order.map((o) => `${o.column}:${o.direction}`).join('\0');
      if (
        simpleMap &&
        plan.filters.length === 0 &&
        !('standingFilter' in plan && plan.standingFilter !== undefined) &&
        (plan.unverifiedCursor === undefined || cursorFromFastStrip === plan.unverifiedCursor)
      ) {
        const qfp = boundedCache(
          simpleQueryFingerprintCache,
          `${baselinePlan.resource}\0${baselinePlan.responseFields.join('\0')}\0${baselinePlan.limit}\0${baselinePlan.count ? 1 : 0}`,
          () =>
            fingerprint({
              resource: baselinePlan.resource,
              filters: baselinePlan.filters,
              fields: baselinePlan.responseFields,
              limit: baselinePlan.limit,
              count: baselinePlan.count,
            }),
        );
        cachedQueryFingerprint = qfp;
        if (simpleMap.size >= 128) simpleMap.delete(simpleMap.keys().next().value!);
        simpleMap.set(simpleKey, { plan: baselinePlan, baseline, orderKey, queryFingerprint: qfp });
      }
    }
    const actualCatalog = trustedFrozen
      ? cachedActualCatalog(capturedApp, capturedSchema, catalog, operation.resource)
      : catalogFingerprint({
          appId: capturedApp.id,
          api: capturedApp.api,
          resources: capturedApp.resources,
          operations: catalog.operations,
          // Introspection timestamp and approximate counts are not schema identity.
          // The engine that reads this operation's table; on several connections each table names its own.
          schema: {
            dialect: apiDialectOf(capturedSchema, operation.resource),
            foreignKeys: capturedSchema.foreignKeys,
            tables: capturedSchema.tables.map((table) => ({
              id: table.id,
              name: table.name,
              schema: table.schema,
              isView: table.isView,
              columns: table.columns,
              ...(table.sourceDialect === undefined ? {} : { sourceDialect: table.sourceDialect }),
            })),
          },
        });
    const scopeKey = `${metadata.scopeFingerprint}\0${metadata.deploymentId}\0${metadata.catalogId}\0${metadata.ttlMs}\0${actualCatalog}`;
    const binding = {
      appId: capturedApp.id,
      apiVersion: capturedApp.api!.version,
      operationId: operation.id,
      integers,
      scopeFingerprint: boundedCache(scopeFingerprintCache, scopeKey, () => fingerprint({ ...metadata, actualCatalog })),
      queryFingerprint:
        cachedQueryFingerprint ??
        (plan.filters.length === 0 && !('standingFilter' in plan && plan.standingFilter !== undefined)
          ? boundedCache(
              simpleQueryFingerprintCache,
              `${plan.resource}\0${plan.responseFields.join('\0')}\0${plan.limit}\0${plan.count ? 1 : 0}`,
              () =>
                fingerprint({
                  resource: plan.resource,
                  filters: plan.filters,
                  fields: plan.responseFields,
                  limit: plan.limit,
                  count: plan.count,
                }),
            )
          : fingerprint({
              resource: plan.resource,
              filters: plan.filters,
              fields: plan.responseFields,
              limit: plan.limit,
              count: plan.count,
              ...(plan.stage === 'view-read-request-plan' ? { tab: plan.tab, standingFilter: plan.standingFilter } : {}),
              // A page of one segment never continues another's.
              ...(plan.stage === 'resource-read-request-plan' && plan.segment !== undefined
                ? { segment: plan.segment, standingFilter: plan.standingFilter }
                : {}),
            })),
      orderFingerprint: boundedCache(orderFingerprintCache, orderKey, () => fingerprint(plan.order)),
    };
    let cursor: ReturnType<typeof createApiReadCursorCodec> | undefined;
    if (
      trustedFrozen &&
      !isProxy(secret) &&
      isUint8Array(secret) &&
      (Object.getPrototypeOf(secret) === Buffer.prototype || Object.getPrototypeOf(secret) === Uint8Array.prototype) &&
      secret.byteLength === 32
    ) {
      let bySchema = cursorCodecCache.get(secret);
      if (!bySchema) cursorCodecCache.set(secret, (bySchema = new WeakMap()));
      let byOp = bySchema.get(capturedSchema);
      if (!byOp) bySchema.set(capturedSchema, (byOp = new Map()));
      const codecKey = `${operation.id}\0${integers}\0${orderKey}`;
      const hit = byOp.get(codecKey);
      if (hit && Buffer.compare(hit.keyBytes, secret) === 0) {
        cursor = hit.codec;
      } else {
        cursor = createApiReadCursorCodec(secret, operation, capturedSchema, plan.order, policy);
        if (byOp.size >= 64) byOp.delete(byOp.keys().next().value!);
        byOp.set(codecKey, { keyBytes: Buffer.from(secret), codec: cursor });
      }
    } else {
      cursor = createApiReadCursorCodec(secret, operation, capturedSchema, plan.order, policy);
    }
    const continued =
      plan.unverifiedCursor === undefined
        ? undefined
        : composeApiReadContinuation(baseline.view, plan.boundary.after(cursor.open(plan.unverifiedCursor, binding, instant).boundary));
    return Object.freeze({
      stage: 'cursor-read-view' as const,
      authorization: 'pending' as const,
      execution: 'pending' as const,
      cursorVerification: 'authenticated-data-only' as const,
      collationValidation: 'binary-text' as const,
      rows: continued?.rows ?? baseline.view,
      count: continued?.count ?? baseline.view,
      plan,
      /** Owner supplies the actual last RETURNED materialized row, never the
       * lookahead row. TTL starts at the captured request instant; owner must
       * independently enforce current token expiry and row origin. */
      sealNext(lastReturnedRow: unknown): string {
        try {
          return cursor.seal(binding, plan.boundary.encode(lastReturnedRow), instant, expiresAt);
        } catch {
          return refuse();
        }
      },
    });
  } catch (error) {
    // The caller's own mistake about a choice is answered as such, not as an unavailable read (apiChosen.ts).
    if (error instanceof ApiReadFailure) throw error;
    return refuse();
  }
}
