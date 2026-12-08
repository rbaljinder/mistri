/**
 * An App's integrations at run time: one per App the server hosts, opened
 * over the integrations store beside its records, registered by App id so a
 * command's lookup finds it wherever the command was bound (the browser, the
 * API, MCP, a job), as the analytics recorder is found.
 *
 * Secrets: read per call, opened with the deployment's sealing key, one
 * tenant's alone ('' on an App without tenants). Nothing caches a secret
 * past the call that needed it, so a secret saved on one instance is the
 * next call's on every other.
 *
 * Calls: each is keyed by the request it serves — App, tenant, command,
 * actor, the request's idempotency key, the integration, the action and
 * its place among the lookup's calls of that action — and that key is
 * what the provider receives as its idempotency key. A key already
 * recorded is answered from the record and never sent again, so a retried
 * or replayed command charges once. A call that fails for a reason that may
 * pass (anything but the package's own refuse()) is tried again within the
 * request, three times in all with backoff, each try under its own deadline;
 * one that still fails refuses the command `temporarily_unavailable` and
 * records nothing, so the next attempt asks the provider again with the same
 * key. A package's refuse(reason) is recorded and answered as the command's
 * refusal, with its reason, every time.
 */
import { createHash, randomUUID } from 'node:crypto';
import { retryAfterWithJitter, RetryBudgetRegistry } from '@mistriwork/engine/shared/retry.js';
import type { IntegrationStore } from '../../adapters/integrations/integrationStore.js';
import { channelHolder } from './integrationChannels.js';
import { BusinessCommandExecutionError, isBusinessCommandExecutionError, markErrorOwnership } from '../commands/commandErrors.js';
import type { CapturedIntegrations } from './integrationDeclaration.js';
import { SIGNING_SECRET_LEAST, type IntegrationCalls } from './integrationModule.js';
import { openSecret, sealSecret } from './integrationSecrets.js';
import type { PublicLinkRender } from '../links/publicLink.js';

/* Three tries, 250 ms then 500 ms apart (with equal jitter), each given 12 s:
   the effects' per-request bound, inside a request someone waits on. When an
   outer durable layer (workflow/job) owns retries, this layer tries once so
   retries never multiply across layers. */
const CALL_LIMITS = Object.freeze({ attempts: 3, backoffMs: 250, maxBackoffMs: 2_000, timeoutMs: 12_000 });

const integrationRetryBudgets = new RetryBudgetRegistry({ maxTokens: 10, retryCost: 1, successCredit: 0.1, refillPerMinute: 6 });

/** Reset process-local per-integration retry budgets (for tests). */
export function resetIntegrationRetryBudgets(): void {
  integrationRetryBudgets.reset();
}

const providerRetryAfterMs = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
};

export interface IntegrationRuntime {
  readonly appId: string;
  readonly declared: CapturedIntegrations;
  readonly store: IntegrationStore;
  readonly now: () => number;
  /** One tenant's opened secrets for an integration, or undefined while any it declares is missing. */
  secrets(tenant: string, integration: string): Promise<Readonly<Record<string, string>> | undefined>;
  /** How a public link in a held message is said for its tenant; a message one does not say is not sent. */
  readonly publicLinks?: PublicLinkRender;
  /** How a capability link (`mistri-link:<id>.<seal>`) in a channel message is rendered to its URL for its tenant. */
  readonly links?: (id: string, tenant?: string) => Promise<string | undefined>;
}

/** The runtime over an opened store. The store is the caller's to close. */
export function createIntegrationRuntime(
  options: Readonly<{
    appId: string;
    declared: CapturedIntegrations;
    store: IntegrationStore;
    now?: () => number;
    publicLinks?: PublicLinkRender;
    links?: (id: string, tenant?: string) => Promise<string | undefined>;
  }>,
): IntegrationRuntime {
  const { appId, declared, store } = options;
  const now = options.now ?? Date.now;
  return Object.freeze({
    appId,
    declared,
    store,
    now,
    ...(options.publicLinks ? { publicLinks: options.publicLinks } : {}),
    ...(options.links ? { links: options.links } : {}),
    async secrets(tenant: string, integration: string) {
      const wanted = declared.use.get(integration)?.secrets;
      if (!wanted) return undefined;
      const rows = await store.secrets(appId, tenant, integration);
      const opened: Record<string, string> = {};
      for (const row of rows) {
        if (!wanted.includes(row.name)) continue;
        const value = openSecret({ app: appId, tenant, integration, name: row.name }, row.sealed);
        if (value !== undefined) opened[row.name] = value;
      }
      return wanted.every((name) => Object.hasOwn(opened, name)) ? Object.freeze(opened) : undefined;
    },
  });
}

const runtimes = new Map<string, IntegrationRuntime>();

/** Make an App's runtime the one its commands call through; the returned function withdraws it. */
export function registerIntegrationRuntime(runtime: IntegrationRuntime): () => void {
  runtimes.set(runtime.appId, runtime);
  return () => {
    if (runtimes.get(runtime.appId) === runtime) runtimes.delete(runtime.appId);
  };
}

/** The runtime registered for an App, as its settings routes reach it. */
export function integrationRuntimeOf(appId: string): IntegrationRuntime | undefined {
  return runtimes.get(appId);
}

/** What became of a one-time code sent on a channel; only `sent` reached the provider. */
type ChannelSendOutcome = 'sent' | 'opted_out' | 'no_channel' | 'not_set_up';

/**
 * A one-time code on an integration's channel (a step-up's, shared/appStepUp.ts), to an address the record holds,
 * under one tenant's secrets. Not a notice: the person asked for it this minute, so no consent is asked of the App
 * and no quiet hours hold it, but a recipient who opted out on the channel (a STOP) is not sent to. Nothing is
 * written to the message table — the text is the secret — and the send is tried once under the call deadline,
 * with a fresh idempotency key: asking again is the retry, and makes a new code. A failed send throws; the caller
 * logs it and answers as if it went.
 */
export async function sendOnChannel(
  runtime: IntegrationRuntime,
  tenant: string,
  channel: string,
  message: Readonly<{ to: string; text: string }>,
): Promise<ChannelSendOutcome> {
  const integration = [...runtime.declared.use.values()].find((candidate) => candidate.channel?.name === channel);
  if (!integration?.channel) return 'no_channel';
  const consent = await runtime.store.consent(runtime.appId, tenant, channel, channelHolder(message.to, channel));
  if (consent?.state === 'out') return 'opted_out';
  const secrets = await runtime.secrets(tenant, integration.name);
  if (!secrets) return 'not_set_up';
  await integration.channel.send(
    integration.client(secrets),
    Object.freeze({ to: message.to, text: message.text, idempotencyKey: randomUUID() }),
    Object.freeze({ signal: AbortSignal.timeout(CALL_LIMITS.timeoutMs) }),
  );
  return 'sent';
}

/** The key a call is recorded and sent under: the same for every try of the same request's same call. */
function integrationCallKey(
  parts: Readonly<{
    appId: string;
    tenant: string;
    commandId: string;
    actorId: string;
    idempotencyKey: string;
    integration: string;
    action: string;
    ordinal: number;
  }>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'mistri.integration-call.v1',
        parts.appId,
        parts.tenant,
        parts.commandId,
        parts.actorId,
        parts.idempotencyKey,
        parts.integration,
        parts.action,
        parts.ordinal,
      ]),
    )
    .digest('hex');
}

const notSetUp = (integration: string) =>
  new BusinessCommandExecutionError(
    'ineligible_state',
    'not_applied',
    undefined,
    undefined,
    `${integration} is not set up yet: an administrator enters its secrets in the App's settings.`,
  );
const unavailable = (unclaimed = false, retryAfterMs?: number) => {
  const error = new BusinessCommandExecutionError('temporarily_unavailable');
  return unclaimed ? markErrorOwnership(error, 'unclaimed', retryAfterMs) : markErrorOwnership(error, 'claimed', retryAfterMs);
};
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

/**
 * The `integrations` a command's lookup is handed: each action it declares,
 * as a function of its input. Outside a registered runtime every call
 * refuses `temporarily_unavailable`, as a lookup source that cannot be read
 * does.
 */
export function integrationCalls(
  context: Readonly<{
    appId: string;
    tenant: string;
    commandId: string;
    actorId: string;
    idempotencyKey: string;
    signal: AbortSignal;
    declared: Readonly<Record<string, readonly string[]>> | undefined;
    /** True when a durable outer layer (workflow or job) already owns retries: run 1 attempt here to avoid R^d amplification. */
    outerRetries?: boolean;
    /** Optional delegated OIDC user bearer resolver for signed-in command lookups (omitted for jobs/webhooks/anonymous runs). */
    userToken?: (provider?: string) => Promise<string | undefined>;
  }>,
): IntegrationCalls {
  const ordinals = new Map<string, number>();
  const result: Record<string, Record<string, (input: unknown) => Promise<Readonly<Record<string, unknown>>>>> = {};
  for (const [integration, actions] of Object.entries(context.declared ?? {})) {
    const calls: Record<string, (input: unknown) => Promise<Readonly<Record<string, unknown>>>> = {};
    for (const action of actions) {
      calls[action] = async (input: unknown) => {
        const ordinal = (ordinals.get(`${integration}\n${action}`) ?? 0) + 1;
        ordinals.set(`${integration}\n${action}`, ordinal);
        const runtime = runtimes.get(context.appId);
        if (!runtime) throw unavailable();
        return call(runtime, context, integration, action, input, ordinal);
      };
    }
    result[integration] = Object.freeze(calls);
  }
  return Object.freeze(result);
}

async function call(
  runtime: IntegrationRuntime,
  context: Parameters<typeof integrationCalls>[0],
  integration: string,
  action: string,
  input: unknown,
  ordinal: number,
): Promise<Readonly<Record<string, unknown>>> {
  const definition = runtime.declared.use.get(integration);
  const declared = definition?.actions.get(action);
  // The check refused this before the App started; a runtime without it cannot call it.
  if (!definition || !declared) throw unavailable();
  let parsed: unknown;
  try {
    parsed = declared.input.parse(input);
  } catch {
    throw new TypeError(`The lookup called ${integration}.${action} with input its shape refuses.`);
  }
  const key = integrationCallKey({ ...context, integration, action, ordinal });
  const output = (value: unknown) => declared.output.parse(value) as Readonly<Record<string, unknown>>;
  const recorded = await runtime.store.call(runtime.appId, key);
  if (recorded?.state === 'done') return output(JSON.parse(recorded.resultJson ?? '{}'));
  if (recorded?.state === 'refused')
    throw new BusinessCommandExecutionError('ineligible_state', 'not_applied', undefined, undefined, recorded.reason ?? undefined);
  const secrets = await runtime.secrets(context.tenant, integration);
  if (!secrets) throw notSetUp(integration);
  const client = definition.client(secrets);
  const row = {
    app: runtime.appId,
    key,
    tenant: context.tenant,
    integration,
    action,
    command: context.commandId,
  };
  const maxAttempts = context.outerRetries ? 1 : CALL_LIMITS.attempts;
  const budget = integrationRetryBudgets.for(`${runtime.appId}\n${context.tenant}\n${integration}`);
  for (let attempt = 1; ; attempt++) {
    if (context.signal.aborted) throw new BusinessCommandExecutionError('cancelled');
    const deadline = AbortSignal.any([context.signal, AbortSignal.timeout(CALL_LIMITS.timeoutMs)]);
    try {
      const callOptions = Object.freeze({
        idempotencyKey: key,
        signal: deadline,
        ...(context.userToken ? { userToken: context.userToken } : {}),
      });
      const answered = await Promise.race([
        Promise.resolve(declared.run(client, parsed, callOptions)),
        new Promise<never>((_, reject) =>
          deadline.addEventListener('abort', () => reject(new Error('The call ran out of time.')), { once: true }),
        ),
      ]);
      const result = output(answered);
      const at = runtime.now();
      budget.recordSuccess(at);
      await runtime.store.recordCall({
        ...row,
        state: 'done',
        resultJson: JSON.stringify(result),
        reason: null,
        attempts: attempt,
        at,
      });
      return result;
    } catch (error) {
      if (isBusinessCommandExecutionError(error)) {
        const reason = error.reason ?? null;
        await runtime.store.recordCall({ ...row, state: 'refused', resultJson: null, reason, attempts: attempt, at: runtime.now() });
        throw new BusinessCommandExecutionError('ineligible_state', 'not_applied', undefined, undefined, reason ?? undefined);
      }
      const at = runtime.now();
      const retryAfterMs = providerRetryAfterMs(error);
      budget.recordFailure(at, retryAfterMs);
      if (attempt >= maxAttempts || context.signal.aborted) {
        // When we already tried multiple times (or budget is dry), unclaim so upstream callers do not multiply retries.
        // When `outerRetries` is true, we ran 1 try so the outer durable workflow/job still owns its retry budget.
        throw unavailable(!context.outerRetries, retryAfterMs);
      }
      const cooldownMs = budget.cooldownRemainingMs(at);
      if (cooldownMs > CALL_LIMITS.maxBackoffMs) {
        throw unavailable(true, retryAfterMs ?? cooldownMs);
      }
      const nominal = Math.min(CALL_LIMITS.maxBackoffMs, CALL_LIMITS.backoffMs * 2 ** Math.max(0, attempt - 1));
      const baseWaitMs = Math.max(nominal, retryAfterMs ?? 0, cooldownMs);
      const waitMs = retryAfterWithJitter(baseWaitMs, Math.min(250, Math.max(25, Math.round(baseWaitMs * 0.25))));
      const decision = budget.tryConsumeRetry(at + waitMs);
      if (!decision.allowed) {
        throw unavailable(true, retryAfterMs ?? decision.waitMs);
      }
      await pause(waitMs, context.signal);
    }
  }
}

/* ---------- the settings screen ---------- */

/** What the settings screen shows for one tenant: each integration and its secrets, set or not — never a value. */
export interface IntegrationSettings {
  readonly integrations: readonly Readonly<{
    name: string;
    /** The package's own words for the screen; absent, the screen makes the name readable. */
    label?: string;
    description?: string;
    /** Whether the package declares a connection check, so the screen offers "Test connection". */
    canCheck: boolean;
    /** `least`: the fewest characters the secret is saved with, said beside its input (a webhook's signing secret). */
    secrets: readonly Readonly<{ name: string; set: boolean; savedAt: number | null; least?: number }>[];
    webhook: string | null;
    channel: string | null;
  }>[];
}

export async function readIntegrationSettings(
  runtime: IntegrationRuntime,
  tenant: string,
  webhookPath: (integration: string) => string,
): Promise<IntegrationSettings> {
  const rows = await runtime.store.secrets(runtime.appId, tenant);
  return Object.freeze({
    integrations: [...runtime.declared.use.values()].map((integration) => ({
      name: integration.name,
      ...(integration.label ? { label: integration.label } : {}),
      ...(integration.description ? { description: integration.description } : {}),
      canCheck: !!integration.check,
      secrets: integration.secrets.map((name) => {
        const row = rows.find((candidate) => candidate.integration === integration.name && candidate.name === name);
        return {
          name,
          set: !!row,
          savedAt: row?.savedAt ?? null,
          ...(integration.webhooks?.signing === name ? { least: SIGNING_SECRET_LEAST } : {}),
        };
      }),
      webhook: integration.webhooks ? webhookPath(integration.name) : null,
      channel: integration.channel?.name ?? null,
    })),
  });
}

export class IntegrationSettingsRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationSettingsRefusal';
  }
}

/** Save what the screen sent: `{ integration, secrets: { name: value | null } }`; a null removes a secret. */
export async function saveIntegrationSettings(runtime: IntegrationRuntime, tenant: string, by: string, body: unknown): Promise<void> {
  const refuse = (message: string): never => {
    throw new IntegrationSettingsRefusal(message);
  };
  const value = body as { integration?: unknown; secrets?: unknown } | null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('Send { integration, secrets }.');
  const integration = typeof value!.integration === 'string' ? runtime.declared.use.get(value!.integration) : undefined;
  if (!integration) return refuse('That is not an integration this App uses.');
  const secrets = value!.secrets;
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) return refuse('Send the secrets by name.');
  const entries = Object.entries(secrets as Record<string, unknown>);
  if (!entries.length) refuse('Send at least one secret.');
  for (const [name, given] of entries) {
    if (!integration.secrets.includes(name)) refuse(`${integration.name} has no secret "${name}".`);
    if (given !== null && (typeof given !== 'string' || !given.trim() || given.length > 4096))
      refuse(`${name} is from 1 to 4,096 characters, or null to remove it.`);
    if (given !== null && integration.webhooks?.signing === name && (given as string).trim().length < SIGNING_SECRET_LEAST)
      refuse(
        `${name} signs ${integration.name}'s webhooks, so it is at least ${SIGNING_SECRET_LEAST} characters: a shorter one lets a forged delivery be signed by guessing. Ask the provider for a longer one.`,
      );
  }
  const at = runtime.now();
  for (const [name, given] of entries) {
    const place = { app: runtime.appId, tenant, integration: integration.name, name };
    await runtime.store.saveSecret({
      ...place,
      sealed: given === null ? null : sealSecret(place, (given as string).trim()),
      savedBy: by,
      at,
    });
  }
}

/** How long a connection check may take: a person is watching the button. */
const CHECK_LIMIT_MS = 10_000;

/** What "Test connection" answers: the check's own result, or a fixed sentence when it could not give one. */
export type IntegrationCheckOutcome = Readonly<{ ok: true }> | Readonly<{ ok: false; message: string }>;

/**
 * Run an integration's connection check under one tenant's saved secrets: `{ integration }`. Every secret the
 * integration declares must be saved first. A throw, a time-out or an answer that is not `{ ok }` is a fixed sentence,
 * never the error's text (an SDK's error can carry the key it was given), and a failure message the package wrote
 * has any saved secret value taken out of it before it leaves.
 */
export async function checkIntegrationConnection(
  runtime: IntegrationRuntime,
  tenant: string,
  body: unknown,
  limitMs: number = CHECK_LIMIT_MS,
): Promise<IntegrationCheckOutcome> {
  const value = body as { integration?: unknown } | null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntegrationSettingsRefusal('Send { integration }.');
  const integration = typeof value.integration === 'string' ? runtime.declared.use.get(value.integration) : undefined;
  if (!integration) throw new IntegrationSettingsRefusal('That is not an integration this App uses.');
  if (!integration.check) throw new IntegrationSettingsRefusal(`${integration.name} has no connection check.`);
  const secrets = await runtime.secrets(tenant, integration.name);
  if (!secrets) return { ok: false, message: 'Save every secret first, then test the connection.' };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => integration.check!({ secrets, signal: controller.signal })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('timeout'));
        }, limitMs);
      }),
    ]);
    const got = answer as { ok?: unknown; message?: unknown } | null;
    if (got && typeof got === 'object' && got.ok === true) return { ok: true };
    if (got && typeof got === 'object' && got.ok === false && typeof got.message === 'string' && got.message.trim()) {
      let said = got.message.trim().slice(0, 300);
      for (const secret of Object.values(secrets)) if (secret.length >= 4) said = said.split(secret).join('…');
      return { ok: false, message: said };
    }
    return { ok: false, message: 'The connection check gave no answer.' };
  } catch {
    return { ok: false, message: 'The connection could not be tested. Check the saved secrets and try again.' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
