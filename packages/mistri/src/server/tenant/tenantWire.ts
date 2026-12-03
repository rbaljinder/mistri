/**
 * The tenant transport's wire: the one reading of an owner's headers, the bounded JSON body, and the one JSON
 * reply that carries (or withholds) an owner's assertion. Nothing here knows a route; tenantHttp.ts decides
 * what is asked, and this decides how it is spoken, so a request is refused or answered the same way everywhere.
 */
import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { validateHeaderValue, type IncomingMessage, type ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import type { ResourceHttpPath } from '@mistriwork/engine/shared/resourceHttp.js';
import { TENANT_HTTP_HEADERS as headers, type TenantContextReply } from '../../shared/tenantContext.js';
import type { TenantHttpResourceReply } from '../../shared/tenantHttp.js';
import { type Bound } from '@mistriwork/engine/server/http/trust.js';
import { captureTenantData, denyTenant, tenantIdentifier, tenantOptions, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { poolBusyRetryAfterSeconds } from '@mistriwork/engine/adapters/poolMetrics.js';
import { replyJson } from './tenantReplyJson.js';
import { readBounded, sendCompressed } from '@mistriwork/engine/server/http/reply.js';

export class InvalidRequest extends Error {
  constructor(readonly status = 400) {
    super('The tenant request is invalid.');
  }
}
export const invalid = (status = 400): never => {
  throw new InvalidRequest(status);
};

/** rawHeaders preserves duplicates that Node's convenience map may combine or
 * discard. Ownership has one spelling, without comma-list or legacy fallbacks. */
export function tenantHttpHeader(req: IncomingMessage, name: string): string | undefined {
  let result: string | undefined;
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index].toLowerCase() !== name) continue;
    if (result !== undefined) return invalid();
    result = req.rawHeaders[index + 1];
  }
  if (result !== undefined && (!result || result !== result.trim() || result.includes(','))) return invalid();
  return result;
}
export function revisionHeader(req: IncomingMessage): number {
  const value = tenantHttpHeader(req, headers.revision);
  if (!value || !/^[1-9][0-9]*$/.test(value)) return invalid();
  const revision = Number(value);
  if (!Number.isSafeInteger(revision)) return invalid();
  return revision;
}

const bindingKeys = new Set(['host', 'port', 'allowedHosts', 'identityHeader', 'allowsHost']);
/** Shared restart-only host boundary for the data transport and auth host. */
export function tenantHttpBinding(value: unknown): () => Bound {
  const capture = (): Bound => {
    // `allowsHost` is a function, which captured data cannot hold: it is lifted out and put back, and it is pinned like the list.
    const { allowsHost, ...plain } = tenantOptions(value, ['host', 'port', 'allowedHosts', 'identityHeader', 'allowsHost']);
    if (allowsHost !== undefined && typeof allowsHost !== 'function') return denyTenant();
    const bound = captureTenantData(plain);
    if (
      bound.identityHeader !== undefined ||
      typeof bound.host !== 'string' ||
      !bound.host ||
      typeof bound.port !== 'number' ||
      !Number.isInteger(bound.port) ||
      bound.port < 0 ||
      bound.port > 65535 ||
      (bound.allowedHosts !== undefined &&
        (!Array.isArray(bound.allowedHosts) || bound.allowedHosts.some((value) => typeof value !== 'string')))
    )
      return denyTenant();
    return Object.freeze({ ...bound, ...(allowsHost ? { allowsHost } : {}) }) as unknown as Bound;
  };
  const original = capture();
  const raw = value as Record<string, unknown>;
  const frozen =
    typeof value === 'object' &&
    value !== null &&
    !isProxy(value) &&
    Object.isFrozen(value) &&
    (original.allowedHosts === undefined ||
      (Array.isArray(raw.allowedHosts) && !isProxy(raw.allowedHosts) && Object.isFrozen(raw.allowedHosts)));
  const sameDataProperty = (obj: object, key: string, expected: unknown): boolean => {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) return expected === undefined && !(key in obj);
    return 'value' in desc && desc.value === expected;
  };
  return () => {
    if (frozen) return original;
    if (
      typeof value === 'object' &&
      value !== null &&
      !isProxy(value) &&
      Object.getOwnPropertySymbols(value).length === 0 &&
      Object.getOwnPropertyNames(value).every((key) => bindingKeys.has(key)) &&
      sameDataProperty(raw, 'host', original.host) &&
      sameDataProperty(raw, 'port', original.port) &&
      sameDataProperty(raw, 'identityHeader', undefined) &&
      sameDataProperty(raw, 'allowsHost', original.allowsHost)
    ) {
      const allowedDesc = Object.getOwnPropertyDescriptor(raw, 'allowedHosts');
      const allowed = allowedDesc && 'value' in allowedDesc ? allowedDesc.value : undefined;
      if (original.allowedHosts === undefined && !allowedDesc && !('allowedHosts' in raw)) return original;
      if (
        original.allowedHosts !== undefined &&
        Array.isArray(allowed) &&
        !isProxy(allowed) &&
        allowed.length === original.allowedHosts.length &&
        Object.getOwnPropertySymbols(allowed).length === 0 &&
        original.allowedHosts.every((host, index) => {
          const item = Object.getOwnPropertyDescriptor(allowed, index);
          return item !== undefined && 'value' in item && item.value === host;
        })
      )
        return original;
    }
    const current = capture();
    if (
      current.host !== original.host ||
      !isDeepStrictEqual(current.allowedHosts, original.allowedHosts) ||
      current.allowsHost !== original.allowsHost
    )
      return denyTenant();
    return current;
  };
}
export function exposed(name: string, value: string): string {
  tenantIdentifier(value, 1024);
  validateHeaderValue(name, value);
  return value;
}
export function ownerHeaders(owner: TenantContextReply): Record<string, string> {
  if (!Number.isSafeInteger(owner.revision) || owner.revision < 1) return denyTenant();
  return {
    [headers.app]: exposed(headers.app, owner.appId),
    [headers.account]: exposed(headers.account, owner.accountId),
    [headers.tenant]: exposed(headers.tenant, owner.tenantId),
    [headers.tab]: exposed(headers.tab, owner.tabId),
    [headers.context]: exposed(headers.context, owner.context),
    [headers.revision]: String(owner.revision),
    ...(owner.realm === 'platform' || owner.realm === 'support' ? { [headers.realm]: owner.realm } : {}),
  };
}
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// A body past `maximum` is still read off the wire and dropped, so its 413 leaves the keep-alive connection clean (readBounded).
export async function body(req: IncomingMessage, maximum: number): Promise<Record<string, unknown>> {
  const read = await readBounded(req, maximum);
  if (!read) return invalid(413);
  try {
    const value: unknown = captureTenantData(JSON.parse(UTF8_DECODER.decode(read)));
    tenantRecord(value);
    return value;
  } catch {
    return invalid();
  }
}
// `cause`: the error behind a 503, so a pool held at its connection limit says how long (poolBusyRetryAfterSeconds).
export function send(req: IncomingMessage, res: ServerResponse, status: number, value: unknown, ownership = {}, cause?: unknown): void {
  // Serialize before installing ownership headers: a failed projection must not
  // release either a partial private body or a success-looking owner assertion.
  const json = replyJson(value);
  if (res.destroyed || res.writableEnded) return;
  sendCompressed(req, res, status, json, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    /* Every 503 here is the database or the writer not answering for a
       moment (a busy pool, a writer reopening): said with when to come back,
       which is what an HTTP client and a load balancer retry on. */
    ...(status === 503 ? { 'retry-after': String(poolBusyRetryAfterSeconds(cause)) } : {}),
    ...ownership,
  });
}
/**
 * Send a JSON reply with a strong content+owner ETag and honor `If-None-Match`
 * with a bodiless `304 Not Modified`, preserving `cache-control: no-store` and
 * all tenant ownership headers.
 */
export function sendWithEtag(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  value: unknown,
  ownership: Record<string, string> = {},
): void {
  const json = replyJson(value);
  if (res.destroyed || res.writableEnded) return;
  const etag = `"${createHash('sha256').update(JSON.stringify(ownership)).update('\0').update(json).digest('base64url').slice(0, 27)}"`;
  const baseHeaders = {
    'cache-control': 'no-store',
    etag,
    'x-content-type-options': 'nosniff',
    ...ownership,
  };
  const asked = req.headers['if-none-match'];
  if (status === 200 && typeof asked === 'string' && asked.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }
  sendCompressed(req, res, status, json, {
    ...baseHeaders,
    'content-type': 'application/json; charset=utf-8',
  });
}
export function sendResource<Path extends ResourceHttpPath>(
  req: IncomingMessage,
  res: ServerResponse,
  _path: Path,
  value: TenantHttpResourceReply<NoInfer<Path>>,
  owner: TenantContextReply,
): void {
  send(req, res, 200, value, ownerHeaders(owner));
}
