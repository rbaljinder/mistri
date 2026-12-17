/**
 * A channel that is not email (an integration's `channel`, such as SMS),
 * delivered as a command's `send(...)` effect: written beside the receipt,
 * sent after commit by event delivery, retried as any effect is. A `notify`
 * rule that sends on the channel is queued in its write's transaction instead
 * (the integrations store's message table) and decided by the loop below.
 *
 * Core decides whether a message may go before the integration sees it, in
 * this order, and logs every outcome in the integrations store's message
 * table — the inbox record an operator reads:
 *  1. the recipient opted out on this channel (a STOP the provider sent,
 *     recorded by the webhook): suppressed, `opted_out`;
 *  2. the App did not say it holds consent, and the recipient never opted
 *     in on the channel: suppressed, `no_consent`;
 *  3. it would arrive inside the App's quiet hours, in the recipient's zone
 *     when the message names one: held until they end, then sent by the
 *     host's loop, which asks 1 again first;
 *  4. otherwise it is sent, under the effect's idempotency key, which the
 *     provider dedupes a retried send by.
 * A send the package refuses (refuse(reason)) is recorded failed and not
 * tried again; one that fails otherwise is the delivery's to retry.
 *
 * Email is the one channel the platform sends itself (`send: { channel:
 * 'email' }`), through the config's email service, to an address a record
 * holds — someone who may have no account. Its order is 1 and 2 as above
 * (an unsubscribe link's opt-out is 1), then:
 *  3. the write was a public visitor's and the address is not one they
 *     proved with a code in the form: suppressed, `unproven`, so a form is
 *     no relay to whatever address someone types;
 *  4. the address had five of these emails in the last day, or the App sent
 *     five hundred in the last hour: suppressed, `rate_limited`. In a tenant
 *     App both count one tenant's mail, as its consent is one tenant's;
 *  5. otherwise it is sent: plain text, the title its subject, the reason
 *     the recipient gets it and the link that stops it at its foot, and the
 *     same link as its List-Unsubscribe header. No quiet hours: mail waits
 *     in an inbox.
 */
import { createHash } from 'node:crypto';
import { appTime } from '@mistriwork/engine/server/http/clock.js';
import { channelBody, channelWithdrawBody, effectIdempotencyKey, EFFECT_EVENT_PREFIX } from '../commands/commandEffects.js';
import { isBusinessCommandExecutionError } from '../commands/commandErrors.js';
import type { EventPublicationTransport } from '../events/eventPublisher.js';
import { QUEUED, type DueNotice, type IntegrationStore, type MessageRow } from '../../adapters/integrations/integrationStore.js';
import { EMAIL_CHANNEL } from '../../adapters/inbox/inbox.js';
import { EmailFailure, type EmailTransport } from '../email/email.js';
import type { UnsubscribeClaim } from '../email/unsubscribe.js';
import { knownTimeZone, type CapturedIntegrations } from './integrationDeclaration.js';
import type { IntegrationRuntime } from './integrationRuntime.js';
import { keptReason, NOTICE_WORDS_UNOPENED, openNoticeWords } from '../app/noticeWordsSeal.js';
import { PUBLIC_LINK_UNSAID, sayPublicLinks, type PublicLinkRender } from '../links/publicLink.js';
import { holdsLinkRef, LINK_REF_UNSAID, renderLinkRefs } from '../links/linkToken.js';

/**
 * A recipient's address as consent is kept by: a digest, so the opt-out list
 * is not a list of numbers or addresses. Each channel says what one address
 * is: a phone number's spaces, dots, dashes and brackets are the same number
 * written another way, but `john.doe@` and `johndoe@` are two people, so an
 * email address is only trimmed and lowercased.
 */
export function channelHolder(address: string, channel: string): string {
  const same = address.trim().toLowerCase();
  return createHash('sha256')
    .update(`mistri.channel-holder.v1\n${channel === EMAIL_CHANNEL ? same : same.replace(/[\s().-]/g, '')}`)
    .digest('hex');
}

/* A notice that says a write's words keeps them masked in `text`; the said text waits sealed to its row
   (noticeWordsSeal.ts), and one that does not open here is never sent masked. */
const saidOf = (appId: string, row: MessageRow): string | undefined =>
  row.words ? openNoticeWords(appId, [row.app, row.tenant, row.key], row.words) : row.text;

/* The said text with its capability links and public links as URLs for the row's tenant (a write's words may hold one);
   the reason it is not sent where it does not open or a link has no address, so a person never reads `mistri-public:` or `mistri-link:`. */
async function sentText(
  appId: string,
  row: MessageRow,
  publicLinks: PublicLinkRender | undefined,
  links?: (id: string, tenant?: string) => Promise<string | undefined>,
): Promise<{ text: string } | { reason: string }> {
  const opened = saidOf(appId, row);
  if (opened === undefined) return { reason: NOTICE_WORDS_UNOPENED };
  let text = opened;
  if (holdsLinkRef(text, appId)) {
    if (!links) return { reason: LINK_REF_UNSAID };
    const linked = await renderLinkRefs(text, appId, (id) => links(id, row.tenant || undefined));
    if (linked === undefined) return { reason: LINK_REF_UNSAID };
    text = linked;
  }
  const said = await sayPublicLinks(text, appId, publicLinks, row.tenant || undefined);
  return said === undefined ? { reason: PUBLIC_LINK_UNSAID } : { text: said };
}

const MINUTE = 60_000;
/* A send that may pass is tried again a minute on, eight times in all, then recorded failed: on every channel. */
const SEND_ATTEMPTS = 8;
/** The minute of the day it is in a zone. */
function minuteIn(zone: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return value('hour') * 60 + value('minute');
}

/** When a message sent now may arrive: now, or the end of the quiet hours it would arrive in. */
export function quietUntil(quiet: CapturedIntegrations['quietHours'], zone: string | undefined, now: number): number {
  if (!quiet) return now;
  const minute = minuteIn(zone && knownTimeZone(zone) ? zone : quiet.timezone, now);
  const inside = quiet.from < quiet.to ? minute >= quiet.from && minute < quiet.to : minute >= quiet.from || minute < quiet.to;
  if (!inside) return now;
  const wait = (quiet.to - minute + 1440) % 1440;
  return now + wait * MINUTE - (now % MINUTE);
}

interface Message {
  readonly to: string;
  readonly text: string;
  readonly consent: boolean;
  readonly timezone?: string;
  readonly reference?: string;
}

/** The channel's sender over a runtime: the delivery transport for its effects, and the loop that sends what quiet hours held. */
export function channelSender(runtime: IntegrationRuntime, channel: string) {
  const integration = [...runtime.declared.use.values()].find((candidate) => candidate.channel?.name === channel);
  const put = (row: MessageRow, expectedLease?: number | null): Promise<void> =>
    expectedLease !== undefined && expectedLease !== null
      ? runtime.store.transitionHeld(row, expectedLease).then(() => undefined)
      : runtime.store.putMessage(row);

  /** Send one message now, if it may go: the row it leaves, and whether the delivery is done with it. */
  async function attempt(row: MessageRow, signal: AbortSignal): Promise<'accepted' | 'rejected'> {
    const lease = row.leaseDueAt;
    const consent = await runtime.store.consent(runtime.appId, row.tenant, channel, channelHolder(row.recipient, channel));
    if (consent?.state === 'out') {
      await put(
        {
          ...row,
          state: 'suppressed',
          reason: 'opted_out',
          dueAt: null,
          at: runtime.now(),
        },
        lease,
      );
      return 'accepted';
    }
    if (!integration?.channel) {
      await put(
        {
          ...row,
          state: 'failed',
          reason: 'no integration sends on this channel',
          dueAt: null,
          at: runtime.now(),
        },
        lease,
      );
      return 'rejected';
    }
    const secrets = await runtime.secrets(row.tenant, integration.name);
    if (!secrets) {
      await put(
        {
          ...row,
          state: 'failed',
          reason: `${integration.name} is not set up`,
          dueAt: null,
          at: runtime.now(),
        },
        lease,
      );
      return 'rejected';
    }
    const said = await sentText(runtime.appId, row, runtime.publicLinks, runtime.links);
    if ('reason' in said) {
      await put({ ...row, state: 'failed', reason: said.reason, dueAt: null, at: runtime.now() }, lease);
      return 'rejected';
    }
    const { text } = said;
    try {
      const sent = (await integration.channel.send(
        integration.client(secrets),
        Object.freeze({
          to: row.recipient,
          text,
          idempotencyKey: row.key,
          ...(row.reference ? { reference: row.reference } : {}),
        }),
        Object.freeze({ signal }),
      )) as { id?: unknown } | null;
      const id = typeof sent?.id === 'string' ? sent.id : null;
      await put(
        {
          ...row,
          state: 'sent',
          reason: null,
          providerId: id,
          dueAt: null,
          attempts: row.attempts + 1,
          at: runtime.now(),
        },
        lease,
      );
      return 'accepted';
    } catch (error) {
      if (isBusinessCommandExecutionError(error)) {
        await put(
          {
            ...row,
            state: 'failed',
            reason: keptReason(error.reason ?? error.code, row.words),
            dueAt: null,
            attempts: row.attempts + 1,
            at: runtime.now(),
          },
          lease,
        );
        return 'rejected';
      }
      throw error;
    }
  }

  const transport =
    (routed: ReadonlySet<string>): EventPublicationTransport =>
    async (publication) => {
      const envelope = publication.envelope;
      if (!envelope.name.startsWith(EFFECT_EVENT_PREFIX) || !routed.has(`${envelope.commandId}\n${envelope.name}`)) return 'accepted';
      let rawBody: unknown;
      try {
        rawBody = (JSON.parse(envelope.payloadJson) as { body?: unknown }).body;
      } catch {
        return 'rejected';
      }
      if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && Object.hasOwn(rawBody, 'withdraw')) {
        let withdrawal: { readonly withdraw: string };
        try {
          withdrawal = channelWithdrawBody(rawBody) as { readonly withdraw: string };
        } catch {
          return 'rejected';
        }
        await runtime.store.withdrawHeld(runtime.appId, envelope.tenantId ?? '', channel, withdrawal.withdraw, runtime.now());
        return 'accepted';
      }
      let message: Message;
      try {
        message = channelBody(rawBody) as unknown as Message;
      } catch {
        return 'rejected';
      }
      const key = effectIdempotencyKey(envelope.receiptId, envelope.name.slice(EFFECT_EVENT_PREFIX.length));
      const before = await runtime.store.message(runtime.appId, key);
      // Already decided: a redelivery after the outcome was written changes nothing.
      if (before && before.state !== 'failed') return 'accepted';
      const now = runtime.now();
      const row: MessageRow = before ?? {
        app: runtime.appId,
        key,
        tenant: envelope.tenantId ?? '',
        channel,
        recipient: message.to,
        text: message.text,
        state: 'held',
        reason: null,
        providerId: null,
        dueAt: null,
        attempts: 0,
        at: now,
        ...(message.reference === undefined ? {} : { reference: message.reference }),
      };
      return decide(row, message.consent, message.timezone, publication.signal);
    };

  /** Steps 1 to 3, then the send: a command's message as its delivery arrives, a queued notice as the loop finds it. */
  async function decide(
    row: MessageRow,
    consented: boolean,
    zone: string | undefined,
    signal: AbortSignal,
  ): Promise<'accepted' | 'rejected'> {
    const lease = row.leaseDueAt;
    const now = runtime.now();
    const consent = await runtime.store.consent(runtime.appId, row.tenant, channel, channelHolder(row.recipient, channel));
    if (consent?.state === 'out') {
      await put(
        {
          ...row,
          state: 'suppressed',
          reason: 'opted_out',
          dueAt: null,
          at: now,
        },
        lease,
      );
      return 'accepted';
    }
    if (!consented && consent?.state !== 'in') {
      await put(
        {
          ...row,
          state: 'suppressed',
          reason: 'no_consent',
          dueAt: null,
          at: now,
        },
        lease,
      );
      return 'accepted';
    }
    /* Quiet hours are App logic's question, asked of its clock, which an as-of moment moves (http/clock.ts): a test
       host started at 22:00 holds a message whatever the real hour. What is stored stays on the runtime's clock, as
       every receipt does, so the wait is carried over to it: held now, due once that much time has passed. */
    const asOf = appTime(now).getTime();
    const due = now + (quietUntil(runtime.declared.quietHours, zone, asOf) - asOf);
    if (due > now) {
      await put(
        {
          ...row,
          state: 'held',
          reason: 'quiet_hours',
          dueAt: due,
          at: now,
        },
        lease,
      );
      return 'accepted';
    }
    return attempt(row, signal);
  }

  /** Send what quiet hours held and is now due, and decide the notices writes queued, a page at a time. True when
      anything was sent or settled. */
  async function sendDue(): Promise<boolean> {
    const mine = await runtime.store.due(runtime.appId, runtime.now(), 32, channel);
    for (const row of mine) {
      try {
        const signal = AbortSignal.timeout(12_000);
        await (row.reason === QUEUED ? decide(row, row.consent === true, row.timezone ?? undefined, signal) : attempt(row, signal));
      } catch {
        /* A send that may pass is held again a minute on, and the next loop asks again: eight times in all, as
           email's, then it is recorded failed. Held without end, a message the provider never takes was tried
           every minute for good and read "held" to an operator, never "failed". */
        const attempts = row.attempts + 1;
        await put(
          attempts >= SEND_ATTEMPTS
            ? {
                ...row,
                state: 'failed',
                reason: `${integration?.name ?? channel} did not accept it`,
                dueAt: null,
                attempts,
                at: runtime.now(),
              }
            : { ...row, dueAt: runtime.now() + MINUTE, attempts, at: runtime.now() },
          row.leaseDueAt,
        );
      }
    }
    return mine.length > 0;
  }
  return Object.freeze({ transport, sendDue });
}

/** The email channel's caps: per address a day, per App an hour, counted from the messages it sent. */
export const EMAIL_LIMITS = Object.freeze({
  perAddress: 5,
  perAddressMs: 86_400_000,
  perApp: 500,
  perAppMs: 3_600_000,
});

const EMAIL_PAGE = 32;

// The preview reserves projected capacity in memory. Delivery always asks
// the store again, including after a transient failure or a late opt-out.
type EmailDecision = 'eligible' | 'opted_out' | 'no_consent' | 'unproven' | 'address_limit' | 'tenant_limit';

async function emailEligibility(
  store: IntegrationStore,
  appId: string,
  row: DueNotice,
  at: number,
  holder: string,
  projected = { address: 0, total: 0 },
): Promise<EmailDecision> {
  const consent = await store.consent(appId, row.tenant, EMAIL_CHANNEL, holder);
  if (consent?.state === 'out') return 'opted_out';
  if (row.consent !== true && consent?.state !== 'in') return 'no_consent';
  if (row.actorKind === 'public') return 'unproven';
  if (
    (await store.sentSince(appId, row.tenant, EMAIL_CHANNEL, at - EMAIL_LIMITS.perAddressMs, row.recipient)) + projected.address >=
    EMAIL_LIMITS.perAddress
  )
    return 'address_limit';
  if ((await store.sentSince(appId, row.tenant, EMAIL_CHANNEL, at - EMAIL_LIMITS.perAppMs)) + projected.total >= EMAIL_LIMITS.perApp)
    return 'tenant_limit';
  return 'eligible';
}

/** Project the next page for one App and tenant. No message, address, key
 * or stable recipient identifier belongs in the operator report. */
export const MAX_PREVIEW_EMAILS = 256;
export async function previewEmailBatch(store: IntegrationStore, appId: string, tenant: string, at = Date.now(), limit = EMAIL_PAGE) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PREVIEW_EMAILS) throw Error('Invalid preview size.');
  const totals: Record<EmailDecision, number> = {
    eligible: 0,
    opted_out: 0,
    no_consent: 0,
    unproven: 0,
    address_limit: 0,
    tenant_limit: 0,
  };
  const rows = await store.peekDue(appId, tenant, EMAIL_CHANNEL, at, limit + 1);
  const seen = new Map<string, { first: number; eligible: number }>();
  const items: { position: number; attempt: number; decision: EmailDecision; repeatOf?: number }[] = [];
  let eligible = 0;
  for (const row of rows.slice(0, limit)) {
    const holder = channelHolder(row.recipient, EMAIL_CHANNEL);
    const position = items.length + 1;
    const prior = seen.get(holder) ?? { first: position, eligible: 0 };
    const decision = await emailEligibility(store, appId, row, at, holder, { address: prior.eligible, total: eligible });
    totals[decision]++;
    if (decision === 'eligible') {
      eligible++;
      prior.eligible++;
    }
    seen.set(holder, prior);
    items.push({ position, attempt: row.attempts + 1, decision, ...(prior.first === position ? {} : { repeatOf: prior.first }) });
  }
  return {
    schemaVersion: 1,
    at,
    hasMore: rows.length > limit,
    totals,
    recipients: seen.size,
    eligible,
    suppressed: items.length - eligible,
    limits: EMAIL_LIMITS,
    items,
  };
}

const EMAIL_SEND_TIMEOUT_MS = 12_000;

async function sendEmailWithTimeout(work: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sending = Promise.resolve().then(work);
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EmailFailure('email send timed out', false)), timeoutMs);
  });
  try {
    await Promise.race([sending, timedOut]);
  } catch (error) {
    // Prevent an unhandled rejection if the slow transport settles after timeout wins.
    sending.catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The built-in email channel over an App's integrations store: the loop that decides and sends what its writes queued. */
export function emailChannelSender(
  options: Readonly<{
    appId: string;
    store: IntegrationStore;
    transport: EmailTransport;
    /** The address that stops this mail for its holder, absolute. */
    unsubscribe: (claim: UnsubscribeClaim) => string;
    /** How a public link in a message is said for its tenant; a message one does not say is not sent. */
    publicLinks?: PublicLinkRender;
    /** How a capability link (`mistri-link:<id>.<seal>`) in an email channel message is rendered to its URL. */
    links?: (id: string, tenant?: string) => Promise<string | undefined>;
    now?: () => number;
    /** Optional per-message send timeout in milliseconds (defaults to 12,000 ms). */
    sendTimeoutMs?: number;
  }>,
) {
  const { appId, store, transport } = options;
  const now = options.now ?? Date.now;
  const sendTimeoutMs = options.sendTimeoutMs ?? EMAIL_SEND_TIMEOUT_MS;
  const put = (row: MessageRow, expectedLease?: number | null): Promise<void> =>
    expectedLease !== undefined && expectedLease !== null
      ? store.transitionHeld(row, expectedLease).then(() => undefined)
      : store.putMessage(row);

  /** Steps 1 to 5 for one queued message. */
  async function decide(row: MessageRow): Promise<void> {
    const lease = row.leaseDueAt;
    const at = now();
    const suppress = (reason: string) => put({ ...row, state: 'suppressed', reason, dueAt: null, at }, lease);
    const holder = channelHolder(row.recipient, EMAIL_CHANNEL);
    const decision = await emailEligibility(store, appId, row, at, holder);
    if (decision !== 'eligible') return suppress(decision === 'address_limit' || decision === 'tenant_limit' ? 'rate_limited' : decision);
    const link = options.unsubscribe({
      app: appId,
      tenant: row.tenant,
      channel: EMAIL_CHANNEL,
      holder,
    });
    const said = await sentText(appId, row, options.publicLinks, options.links);
    if ('reason' in said) return put({ ...row, state: 'failed', reason: said.reason, dueAt: null, at }, lease);
    const { text } = said;
    const [subject] = text.split('\n', 1);
    try {
      await sendEmailWithTimeout(
        () =>
          transport.send({
            to: row.recipient,
            subject,
            text: `${text}\n\nTo stop these emails: ${link}\n`,
            unsubscribe: link,
          }),
        sendTimeoutMs,
      );
    } catch (error) {
      if (error instanceof EmailFailure && error.permanent)
        return put(
          {
            ...row,
            state: 'failed',
            reason: keptReason(error.message, row.words),
            dueAt: null,
            attempts: row.attempts + 1,
            at: now(),
          },
          lease,
        );
      throw error;
    }
    await put(
      {
        ...row,
        state: 'sent',
        reason: null,
        dueAt: null,
        attempts: row.attempts + 1,
        at: now(),
      },
      lease,
    );
  }

  /** Decide what the writes queued and is due, a page at a time. True when anything was settled. */
  async function sendDue(): Promise<boolean> {
    const due = await store.due(appId, now(), EMAIL_PAGE, EMAIL_CHANNEL);
    for (const row of due) {
      try {
        await decide(row);
      } catch {
        // A relay that may come back: a minute on, and the opt-out and the caps are asked again then.
        const attempts = row.attempts + 1;
        await put(
          attempts >= SEND_ATTEMPTS
            ? {
                ...row,
                state: 'failed',
                reason: 'the email service did not accept it',
                dueAt: null,
                attempts,
                at: now(),
              }
            : { ...row, dueAt: now() + MINUTE, attempts, at: now() },
          row.leaseDueAt,
        );
      }
    }
    return due.length > 0;
  }
  return Object.freeze({ sendDue });
}

/** The App's channels by effect destination (`channel:sms`), as the effect host asks for them. */
export function channelTransports(runtime: IntegrationRuntime) {
  const senders = new Map<string, ReturnType<typeof channelSender>>();
  for (const integration of runtime.declared.use.values())
    if (integration.channel) senders.set(integration.channel.name, channelSender(runtime, integration.channel.name));
  return Object.freeze({
    transport: (destination: string, routed: ReadonlySet<string>): EventPublicationTransport | undefined =>
      senders.get(destination.replace(/^channel:/, ''))?.transport(routed),
    async sendDue(): Promise<boolean> {
      let worked = false;
      for (const sender of senders.values()) if (await sender.sendDue()) worked = true;
      return worked;
    },
  });
}
