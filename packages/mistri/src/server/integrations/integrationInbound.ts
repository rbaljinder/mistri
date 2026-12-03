/**
 * An integration's webhooks, lowered onto an inbound endpoint (jobs/inboundHost.ts):
 * `defineIntegration({ webhooks })` with the App's mapping
 * (`integrations.webhooks` in its jobs module) compiles to the same endpoint
 * a `defineInbound` does, served by the same host at
 * `POST {mount}/api/inbound/<name>` — `…/<name>/<tenant>` on a tenant App,
 * where each tenant gives its provider its own address and its own secrets.
 *
 * What the lowering supplies is only what a provider decides:
 *  - the secrets are the tenant's own, entered on the settings screen
 *    (sealed in the integrations store), and a tenant that has not set them
 *    is the same 404 as an address that names nothing;
 *  - the signature is read by the package's `verify`, which answers the
 *    provider's event (its id, type, time and data) or nothing; its time is
 *    held to the five minutes providers' own libraries hold;
 *  - the event's id is the sender's id: a replay, or a provider's retry,
 *    answers the command's receipt, and consent is recorded once;
 *  - an event the App does not map is 202; an `optOut`/`optIn` event records
 *    the recipient's consent (core's, read before every channel send); a
 *    mapped event runs its command as the mapping's principal with the
 *    payload as input, named by no record;
 *  - a callback may be `multipart/form-data`: the signature is still over the whole body, `verify` is given the
 *    non-file parts as `form`, and each file part is put in the command's `field.files` of that name, judged as
 *    a person's upload is (stagedFiles.ts `deliveredFiles`): the field's own accept and count, the file
 *    resource's cap. Nothing is declared for it.
 * Everything else — size, time window, replay, the answer, the span — is the
 * inbound host's, so there is one implementation of it to secure.
 */
import type { IncomingMessage } from 'node:http';
import type { AppDef } from '../../shared/app.js';
import { FILE_MAX_BYTES_DEFAULT } from '../../shared/appModel.js';
import { multipartBoundary, readMultipart, type MultipartFile } from '../jobs/multipartBody.js';
import type { InboundEndpoint, InboundPlan, InboundReading } from '../jobs/inboundHost.js';
import type { JobCommandReference } from '../jobs/jobModule.js';
import { channelHolder } from './integrationChannels.js';
import type { IntegrationEvent } from './integrationModule.js';
import type { IntegrationRuntime } from './integrationRuntime.js';

/** What a callback's fields weigh beside its files: an endpoint's usual 256 KiB. */
const INTEGRATION_BODY_BYTES = 256 * 1024;

/** The largest file the App's resources take: the most a multipart callback may add to its fields. Zero for an App with none. */
function fileBytesOf(app: AppDef | undefined): number {
  let most = 0;
  for (const resource of Object.values(app?.resources ?? {}))
    if (resource.file) most = Math.max(most, resource.file.maxBytes ?? FILE_MAX_BYTES_DEFAULT);
  return most;
}

/** What `verify` answers with: the event, and the files that came beside it in a multipart body. */
interface Verified {
  readonly event: IntegrationEvent;
  readonly files: readonly MultipartFile[];
}

/** How far a delivery's own time may be from ours: five minutes, as providers' own libraries hold it. */
const INTEGRATION_WEBHOOK_WINDOW_MS = 5 * 60_000;

/* The package's answer, read as data: anything that is not an event of the contract's shape verifies nothing. */
function eventOf(value: unknown): IntegrationEvent | undefined {
  const event = value as Partial<IntegrationEvent> | null;
  if (!event || typeof event !== 'object') return undefined;
  if (typeof event.id !== 'string' || !event.id || event.id.length > 256) return undefined;
  if (typeof event.type !== 'string' || !event.type || event.type.length > 128) return undefined;
  if (typeof event.at !== 'number' || !Number.isFinite(event.at)) return undefined;
  return Object.freeze({ id: event.id, type: event.type, at: event.at, data: event.data });
}

/** The headers as a package reads them: lowercased names, one string each. */
function headersOf(headers: IncomingMessage['headers']): Readonly<Record<string, string | undefined>> {
  const read: Record<string, string | undefined> = {};
  for (const [header, value] of Object.entries(headers)) read[header] = Array.isArray(value) ? value.join(', ') : value;
  return Object.freeze(read);
}

/** Header names that carry a webhook signature, MAC, digest, or auth credential. */
const SIGNATURE_HEADER = /(?:^|[-_])(signature|sig|hmac|digest|mac)(?:[-_]|$)|^authorization$/i;
const TIMESTAMP_HEADER = /(?:^|[-_])(timestamp|time)(?:[-_]|$)/i;
const INLINE_TIMESTAMP = /(?:^|[,\s;])t=(\d{9,16})(?:$|[,\s;])/;

function parseEpochMs(raw: string): number | undefined {
  if (!/^\d{9,16}$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return undefined;
  return n < 100_000_000_000 ? n * 1000 : n;
}

/**
 * Cheap pre-body check for large (>256 KiB) multipart integration callbacks:
 * requires a non-trivial signature/auth header and rejects an obviously stale
 * timestamp before buffering the body. Full cryptographic verification still runs in `verify`.
 */
function hasPlausibleSignature(headers: IncomingMessage['headers'], now: number): boolean {
  let foundSignature = false;
  let timestampMs: number | undefined;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const value = (Array.isArray(rawValue) ? rawValue.join(', ') : rawValue)?.trim();
    if (!value) continue;
    if (SIGNATURE_HEADER.test(rawName)) {
      if (value.replace(/\s+/g, '').length >= 16) foundSignature = true;
      const inline = INLINE_TIMESTAMP.exec(value);
      if (inline) {
        const parsed = parseEpochMs(inline[1]);
        if (parsed !== undefined) timestampMs = parsed;
      }
    } else if (TIMESTAMP_HEADER.test(rawName) && timestampMs === undefined) {
      const parsed = parseEpochMs(value);
      if (parsed !== undefined) timestampMs = parsed;
    }
  }
  if (!foundSignature) return false;
  if (timestampMs !== undefined && Math.abs(now - timestampMs) > INTEGRATION_WEBHOOK_WINDOW_MS) return false;
  return true;
}

/**
 * Each integration the App uses that sends webhooks, as an inbound endpoint
 * named after it. `commands` pins each mapped command at the version the
 * registry holds, as a defineInbound's is pinned.
 */
export function integrationEndpoints(
  runtime: IntegrationRuntime,
  commands: Readonly<Record<string, { readonly version: number }>>,
  app?: AppDef,
): InboundEndpoint[] {
  const fileBytes = fileBytesOf(app);
  const endpoints: InboundEndpoint[] = [];
  for (const [name, integration] of runtime.declared.use) {
    const webhooks = integration.webhooks;
    if (!webhooks) continue;
    const mapping = runtime.declared.webhooks.get(name);
    const channel = integration.channel?.name;
    endpoints.push(
      Object.freeze({
        name,
        windowMs: INTEGRATION_WEBHOOK_WINDOW_MS,
        // A multipart callback may bring a file past 256 KiB, up to the largest the App's file resources take.
        maxBytesFor: (headers: IncomingMessage['headers']) =>
          fileBytes && multipartBoundary(headers['content-type']) ? INTEGRATION_BODY_BYTES + fileBytes : undefined,
        signed: (headers: IncomingMessage['headers'], now: number) => hasPlausibleSignature(headers, now),
        secrets: (tenant: string) => runtime.secrets(tenant, name),
        verify(
          delivery: Readonly<{ headers: IncomingMessage['headers']; body: Buffer }>,
          secrets: Readonly<Record<string, string>>,
          now: number,
        ) {
          // The signature is over the whole body, as the provider signed it; the parts are only read to be handed on.
          const boundary = multipartBoundary(delivery.headers['content-type']);
          const form = boundary ? readMultipart(delivery.body, boundary) : undefined;
          if (boundary && !form) return undefined;
          const event = eventOf(
            webhooks.verify(
              Object.freeze({ headers: headersOf(delivery.headers), body: delivery.body, ...(form ? { form: form.fields } : {}) }),
              Object.freeze({ secrets, now }),
            ),
          );
          return event
            ? Object.freeze({ at: event.at, payload: Object.freeze({ event, files: form?.files ?? [] }) as Verified })
            : undefined;
        },
        read(payload: unknown): InboundReading {
          const { event, files } = payload as Verified;
          return Object.freeze({
            key: event.id,
            plan(): InboundPlan {
              const declared = [...webhooks.events].find(([, definition]) => definition.type === event.type);
              // Providers send many events; one the package does not name is no one's.
              if (!declared) return Object.freeze({ status: 202 });
              const [eventName, definition] = declared;
              const data = definition.payload.parse(event.data) as Record<string, unknown>;
              const consent = (
                [
                  [definition.optOut, 'out'],
                  [definition.optIn, 'in'],
                ] as const
              ).filter(([key]) => key && channel && typeof data[key] === 'string');
              const record = consent.length
                ? async (tenant: string, at: number) => {
                    for (const [key, state] of consent)
                      await runtime.store.setConsent({
                        app: runtime.appId,
                        tenant,
                        channel: channel!,
                        holder: channelHolder(data[key!] as string, channel!),
                        state,
                        source: `${name}:${eventName}`,
                        at,
                      });
                  }
                : undefined;
              const command = mapping?.events.get(eventName);
              if (!command)
                return Object.freeze({ ...(record ? { record } : {}), status: definition.optOut || definition.optIn ? 204 : 202 });
              const reference: JobCommandReference = Object.freeze({
                id: command,
                version: Object.hasOwn(commands, command) ? commands[command].version : 1,
              });
              return Object.freeze({
                ...(record ? { record } : {}),
                run: Object.freeze({
                  command: reference,
                  runAs: mapping!.runAs,
                  input: data,
                  ...(files.length
                    ? { parts: files.map(({ field, name, type, data }) => Object.freeze({ field, name, type, data })) }
                    : {}),
                }),
              });
            },
          });
        },
        receipts: (tenant: string) => `integration:${name}:${tenant}`,
      }),
    );
  }
  return endpoints;
}
