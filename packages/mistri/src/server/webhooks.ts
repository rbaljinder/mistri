/**
 * A webhook connection in the config file: where a command's effects are
 * POSTed once it has committed.
 *
 *   { "name": "dealer-hooks", "kind": "webhook", "url": "https://hooks.example/mistri",
 *     "auth": { "bearer": "${DEALER_HOOK_TOKEN}" } }
 *
 * The name is what `post('dealer-hooks', …)` names. The URL is https, or
 * plain http only to this machine (a local receiver, a test); a credential
 * never rides in it. Every request goes through egress: the address a name
 * resolves to is checked and is the one connected to, a redirect is refused,
 * cloud metadata and link-local addresses are never reached, and the answer's
 * body is never read — its status is the whole answer. Credentials are
 * `${VAR}` references expanded only when the connection opens, never logged,
 * and written back on save exactly as they were read.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DEFAULT_POLICY, request, type EgressPolicy } from '@mistriwork/engine/adapters/http/egress.js';
import { expandEnvReferences } from '@mistriwork/engine/server/auth/credentials.js';
import type { EffectPayload, EffectRequest, Webhook } from './commands/commandEffects.js';

export const WEBHOOK_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const DEFAULT_WEBHOOK_SIGNATURE_HEADER = 'x-mistri-signature-256';
export const DEFAULT_WEBHOOK_TIMESTAMP_HEADER = 'x-mistri-timestamp';
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

export interface WebhookServiceConfig {
  kind: 'webhook';
  name: string;
  /** https, or http to this machine only. `${VAR}` references intact. */
  url: string;
  auth?:
    | { bearer: string }
    | { header: string; value: string }
    | { hmac: string; previousHmac?: string; header?: string; timestampHeader?: string };
}

const WEBHOOK_KEYS = ['name', 'kind', 'url', 'auth'] as const;
const HMAC_AUTH_KEYS = new Set(['hmac', 'previousHmac', 'header', 'timestampHeader']);
/* RFC 9110's token, minus the headers the request itself owns. */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const OWNED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'connection',
  'transfer-encoding',
  'cookie',
  'idempotency-key',
]);
/* A webhook answers quickly or is asked again: well inside an effect delivery's lease. */
const TIMEOUT_MS = 10_000;

const loopback = (host: string) => host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);

/**
 * Sign a webhook payload with HMAC-SHA256 over `<unix-seconds>.<raw-body>`.
 * Passing multiple secrets emits multiple `v1=` signatures in the header so
 * receivers can verify with either the active or previous secret during rotation.
 */
export function signWebhookPayload(
  payload: string | Uint8Array,
  secrets: string | readonly string[],
  options: { readonly now?: Date; readonly header?: string; readonly timestampHeader?: string } = {},
): { readonly timestamp: number; readonly signature: string; readonly headers: Record<string, string> } {
  const list = (typeof secrets === 'string' ? [secrets] : [...secrets]).filter((secret) => secret.length > 0);
  if (list.length === 0) throw new Error('At least one non-empty HMAC secret is required to sign a webhook payload.');
  const timestamp = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const digests = list.map((secret) => createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(payload).digest('hex'));
  const signature = `t=${timestamp},${digests.map((digest) => `v1=${digest}`).join(',')}`;
  const header = (options.header ?? DEFAULT_WEBHOOK_SIGNATURE_HEADER).toLowerCase();
  const timestampHeader = (options.timestampHeader ?? DEFAULT_WEBHOOK_TIMESTAMP_HEADER).toLowerCase();
  return {
    timestamp,
    signature,
    headers: { [header]: signature, [timestampHeader]: String(timestamp) },
  };
}

/**
 * Constant-time verification of a Mistri HMAC-SHA256 webhook signature header
 * (`t=<unix-seconds>,v1=<hex>[,v1=<hex>...]`) with replay-window enforcement
 * and dual-secret rotation support.
 */
export function verifyWebhookSignature(input: {
  readonly payload: string | Uint8Array;
  readonly signatureHeader: string | undefined;
  readonly secrets: string | readonly string[];
  readonly toleranceSeconds?: number;
  readonly now?: Date;
}):
  | { readonly ok: true; readonly timestamp: number }
  | {
      readonly ok: false;
      readonly reason: 'missing_signature' | 'malformed_signature' | 'timestamp_out_of_range' | 'invalid_signature' | 'missing_secret';
    } {
  const list = (typeof input.secrets === 'string' ? [input.secrets] : [...input.secrets]).filter((secret) => secret.length > 0);
  if (list.length === 0) return { ok: false, reason: 'missing_secret' };
  const raw = input.signatureHeader?.trim();
  if (!raw) return { ok: false, reason: 'missing_signature' };

  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { ok: false, reason: 'malformed_signature' };
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value) || timestamp !== undefined) return { ok: false, reason: 'malformed_signature' };
      timestamp = Number(value);
    } else if (key === 'v1') {
      if (!HEX_SHA256.test(value)) return { ok: false, reason: 'malformed_signature' };
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === undefined || !Number.isSafeInteger(timestamp) || signatures.length === 0) {
    return { ok: false, reason: 'malformed_signature' };
  }

  const tolerance = input.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (Number.isFinite(tolerance) && Math.abs(nowSeconds - timestamp) > tolerance) {
    return { ok: false, reason: 'timestamp_out_of_range' };
  }

  const presented = signatures.map((hex) => Buffer.from(hex, 'hex'));
  let matched = false;
  for (const secret of list) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(input.payload).digest();
    for (const candidate of presented) {
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) matched = true;
    }
  }
  return matched ? { ok: true, timestamp } : { ok: false, reason: 'invalid_signature' };
}

/** The URL a webhook POSTs to: https, or http to this machine; no credential, no fragment. */
function webhookUrl(text: string, where: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${where} has a "url" that is not a URL.`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) {
    throw new Error(`${where} has a ${url.protocol}// "url". A webhook is https; plain http reaches only this machine (localhost).`);
  }
  if (url.username || url.password || url.search)
    throw new Error(`${where} has a credential or a query in its "url"; a credential belongs in "auth".`);
  if (url.hash) throw new Error(`${where} has a fragment in its "url".`);
  return url;
}

/** An entry of kind "webhook", checked. Throws naming the field. */
export function webhookConnectionOf(entry: Record<string, unknown>, where: string): WebhookServiceConfig {
  const stray = Object.keys(entry).find((key) => !(WEBHOOK_KEYS as readonly string[]).includes(key));
  if (stray) throw new Error(`${where} is a webhook connection, which takes no "${stray}". It takes: ${WEBHOOK_KEYS.join(', ')}.`);
  const name = String(entry.name);
  if (!WEBHOOK_NAME.test(name)) {
    throw new Error(
      `${where} is a webhook, whose name is what a command's post() names: letters, digits, underscores and hyphens, starting with a letter.`,
    );
  }
  const url = String(entry.url);
  if (!url.includes('${')) webhookUrl(url, where);
  return { kind: 'webhook', name, url, ...(entry.auth !== undefined ? { auth: webhookAuth(entry.auth, where) } : {}) };
}

function validAuthHeaderName(value: unknown, where: string, field: string): string {
  if (typeof value !== 'string' || !HEADER_NAME.test(value) || OWNED_HEADERS.has(value.toLowerCase())) {
    throw new Error(`${where} has "${field}": ${JSON.stringify(value)}, which is not a header a credential can travel in.`);
  }
  return value;
}

function webhookAuth(value: unknown, where: string): NonNullable<WebhookServiceConfig['auth']> {
  const auth = value as Record<string, unknown>;
  const keyList = auth && typeof auth === 'object' && !Array.isArray(auth) ? Object.keys(auth).sort() : [];
  const keys = keyList.join(',');
  if (keys === 'bearer' && typeof auth.bearer === 'string' && auth.bearer) return { bearer: auth.bearer };
  if (keys === 'header,value' && typeof auth.header === 'string' && typeof auth.value === 'string' && auth.value) {
    const header = validAuthHeaderName(auth.header, where, 'auth.header');
    return { header, value: auth.value };
  }
  if (
    keyList.length > 0 &&
    keyList.every((key) => HMAC_AUTH_KEYS.has(key)) &&
    typeof auth.hmac === 'string' &&
    auth.hmac.length > 0 &&
    (auth.previousHmac === undefined || (typeof auth.previousHmac === 'string' && auth.previousHmac.length > 0))
  ) {
    const header = auth.header !== undefined ? validAuthHeaderName(auth.header, where, 'auth.header') : undefined;
    const timestampHeader =
      auth.timestampHeader !== undefined ? validAuthHeaderName(auth.timestampHeader, where, 'auth.timestampHeader') : undefined;
    if (
      (header ?? DEFAULT_WEBHOOK_SIGNATURE_HEADER).toLowerCase() === (timestampHeader ?? DEFAULT_WEBHOOK_TIMESTAMP_HEADER).toLowerCase()
    ) {
      throw new Error(`${where} has the same header for "auth.header" and "auth.timestampHeader".`);
    }
    return {
      hmac: auth.hmac,
      ...(typeof auth.previousHmac === 'string' ? { previousHmac: auth.previousHmac } : {}),
      ...(header !== undefined ? { header } : {}),
      ...(timestampHeader !== undefined ? { timestampHeader } : {}),
    };
  }
  throw new Error(
    `${where} has an "auth" mistri cannot read. Write { "bearer": "\${TOKEN}" }, { "header": "x-signature", "value": "\${SECRET}" } or { "hmac": "\${SECRET}" }.`,
  );
}

/** Whether a call's path, as spelled, stays inside its connection's address: one leading "/", no climbing out, no
 * fragment. A workflow's `w.call` is checked by it before it is tried, since no retry can change the answer. */
export const callPathStaysInside = (path: string): boolean =>
  path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') && !/(^|[/?])\.\.?([/?#]|$)/.test(path) && !path.includes('#');

/** Open a webhook: its URL and credential expanded now, and a POST that answers its status alone. */
export function openWebhook(service: WebhookServiceConfig, resolver?: EgressPolicy['resolver']): Webhook {
  const where = `connection "${service.name}"`;
  const url = webhookUrl(expandEnvReferences(service.url), where);
  const credential: Record<string, string> = {};
  let hmacConfig: { readonly secrets: readonly string[]; readonly header: string; readonly timestampHeader: string } | undefined;
  if (service.auth) {
    if ('bearer' in service.auth) credential.authorization = `Bearer ${expandEnvReferences(service.auth.bearer)}`;
    else if ('header' in service.auth && 'value' in service.auth) {
      credential[service.auth.header.toLowerCase()] = expandEnvReferences(service.auth.value);
    } else if ('hmac' in service.auth) {
      const active = expandEnvReferences(service.auth.hmac);
      const previous = service.auth.previousHmac !== undefined ? expandEnvReferences(service.auth.previousHmac) : undefined;
      hmacConfig = {
        secrets: previous ? [active, previous] : [active],
        header: (service.auth.header ?? DEFAULT_WEBHOOK_SIGNATURE_HEADER).toLowerCase(),
        timestampHeader: (service.auth.timestampHeader ?? DEFAULT_WEBHOOK_TIMESTAMP_HEADER).toLowerCase(),
      };
    }
  }
  const credentialHeader =
    service.auth && 'header' in service.auth && 'value' in service.auth ? service.auth.header.toLowerCase() : hmacConfig?.header;
  const authHeadersFor = (serializedBody: string): Record<string, string> =>
    hmacConfig
      ? signWebhookPayload(serializedBody, hmacConfig.secrets, {
          header: hmacConfig.header,
          timestampHeader: hmacConfig.timestampHeader,
        }).headers
      : credential;
  /* The credential is spread last: a call's headers are checked against it before they get here (callHeaders),
     and if one ever is not, it still cannot replace the connection's own. */
  const policy: EgressPolicy = {
    ...DEFAULT_POLICY,
    insecure: url.protocol === 'http:',
    allowLinkLocal: false,
    timeoutMs: TIMEOUT_MS,
    ...(resolver ? { resolver } : {}),
  };
  return Object.freeze({
    ...(credentialHeader ? { credentialHeader } : {}),
    async post(
      body: EffectRequest | EffectPayload,
      idempotencyKey: string,
      perCall?: Readonly<Record<string, string>>,
      signal?: AbortSignal,
    ): Promise<number> {
      // A call's own headers follow the platform's, so a provider's Idempotency-Key replaces it; only the credential is later.
      const serialized = hmacConfig ? JSON.stringify(body) : undefined;
      const reply = await request(
        url,
        {
          method: 'POST',
          headers: { 'idempotency-key': idempotencyKey, ...perCall, ...authHeadersFor(serialized ?? '') },
          ...(serialized !== undefined ? { text: { type: 'application/json', body: serialized } } : { body }),
          discard: true,
          kind: 'webhook',
          ...(signal ? { signal } : {}),
        },
        policy,
      );
      return reply.status;
    },
    async postReply(
      body: EffectRequest | EffectPayload,
      idempotencyKey: string,
      perCall?: Readonly<Record<string, string>>,
      signal?: AbortSignal,
    ) {
      const serialized = hmacConfig ? JSON.stringify(body) : undefined;
      const reply = await request(
        url,
        {
          method: 'POST',
          headers: { 'idempotency-key': idempotencyKey, ...perCall, ...authHeadersFor(serialized ?? '') },
          ...(serialized !== undefined ? { text: { type: 'application/json', body: serialized } } : { body }),
          discard: true,
          kind: 'webhook',
          ...(signal ? { signal } : {}),
        },
        policy,
      );
      return {
        status: reply.status,
        ...(reply.retryAfterMs !== undefined ? { retryAfterMs: reply.retryAfterMs } : {}),
        ...(reply.errorClaim !== undefined ? { errorClaim: reply.errorClaim } : {}),
      };
    },
    async call(asked: Parameters<NonNullable<Webhook['call']>>[0], idempotencyKey: string, signal?: AbortSignal) {
      // The path extends the connection's address and never leaves it: no other host, no climbing out of the base path.
      if (!callPathStaysInside(asked.path)) {
        throw new Error('A call path starts with a single "/" and stays inside the connection\'s address.');
      }
      const base = url.pathname.replace(/\/$/, '');
      const target = new URL(`${url.origin}${base}${asked.path}`);
      if (target.origin !== url.origin) throw new Error("A call stays on the connection's host.");
      /* URL parsing resolves an encoded dot segment (`%2e%2e`) as `..`, which the
         spelling check above cannot see: the parsed path must still be under the base. */
      if (base && target.pathname !== base && !target.pathname.startsWith(`${base}/`)) {
        throw new Error('A call path starts with a single "/" and stays inside the connection\'s address.');
      }
      const serialized = hmacConfig && asked.body !== undefined ? JSON.stringify(asked.body) : undefined;
      const reply = await request(
        target,
        {
          method: asked.method,
          headers: { 'idempotency-key': idempotencyKey, ...asked.headers, ...authHeadersFor(serialized ?? '') },
          ...(serialized !== undefined
            ? { text: { type: 'application/json', body: serialized } }
            : asked.body === undefined
              ? {}
              : { body: asked.body }),
          kind: 'webhook',
          ...(signal ? { signal } : {}),
        },
        policy,
      );
      return {
        status: reply.status,
        json: reply.json,
        ...(reply.retryAfterMs !== undefined ? { retryAfterMs: reply.retryAfterMs } : {}),
        ...(reply.errorClaim !== undefined ? { errorClaim: reply.errorClaim } : {}),
      };
    },
  });
}
