/**
 * Encrypted server-only storage and on-demand OAuth2 refresh for opt-in
 * delegated OIDC user bearer tokens (`forwardTokens: true` on a `"kind": "oidc"`
 * identity provider).
 *
 * Security invariants:
 * - Opt-in per provider (disabled by default; nothing is stored unless
 *   `forwardTokens: true` is declared).
 * - Tokens are sealed at rest with AES-256-GCM under a key derived from
 *   `MISTRI_SECRETS_KEY` via HKDF, bound as associated data to `(appId,
 *   accountId, providerId)`. Production refuses to start without
 *   `MISTRI_SECRETS_KEY` when any OIDC provider enables `forwardTokens: true`.
 * - Stored in Better Auth's `verification` table under an internal identifier
 *   so `/api/auth/*` session/account endpoints can never expose them, and the
 *   auth store's attested SQLite/PostgreSQL schema stays unchanged.
 * - Never logged, never included in error messages, and never returned to
 *   browsers.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { openUnder, SecretsKeyMissing, sealUnder } from '../integrations/integrationSecrets.js';
import { parsePreviousKeys } from '../keyring.js';
import type { HostAdapter } from './hostHandoff.js';

const SECRETS_KEY_VARIABLE = 'MISTRI_SECRETS_KEY';
const SECRETS_KEY_PREVIOUS_VARIABLE = 'MISTRI_SECRETS_KEY_PREVIOUS';
const TOKEN_IDENTIFIER_PREFIX = 'mistri-delegated-token:';
const REFRESH_SKEW_MS = 60_000;
const REFRESH_TOKEN_RETENTION_MS = 90 * 86_400_000;
const DEFAULT_ACCESS_RETENTION_MS = 3_600_000;

/** Decrypted OIDC token bundle held only transiently in server memory. */
export interface DelegatedTokenBundle {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly accessTokenExpiresAt?: number;
  readonly providerId: string;
  readonly scopes: readonly string[];
}

/** OIDC provider capability needed to refresh an expiring delegated access token. */
export interface DelegatedTokenRefresher {
  readonly id: string;
  refreshAccessToken(refreshToken: string): Promise<Omit<DelegatedTokenBundle, 'providerId'> | null>;
}

/** Options accepted by `AppAuthRuntime.userAccessToken`. */
export interface UserAccessTokenOptions {
  readonly provider?: string;
}

/** Minimal Better Auth adapter slice required to persist sealed delegated tokens. */
export type DelegatedTokenAdapter = Pick<HostAdapter, 'create' | 'findOne' | 'findMany' | 'delete' | 'deleteMany'>;

interface StoredTokenPayload {
  readonly v: 1;
  readonly providerId: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly accessTokenExpiresAt?: number;
  readonly scopes: readonly string[];
  readonly updatedAt: number;
}

const ephemeralDevKeys = new Map<string, Buffer>();
const derivedSecretKeys = new Map<string, Buffer>();

function missingDelegatedKey(): SecretsKeyMissing {
  return new SecretsKeyMissing(
    'An OIDC provider enables "forwardTokens", whose user tokens are sealed',
    'requires signed-in users to re-authenticate so fresh tokens can be sealed',
  );
}

function deriveDelegatedKey(appId: string, raw: string): Buffer {
  const cacheId = `${appId}\0${raw}`;
  let key = derivedSecretKeys.get(cacheId);
  if (!key) {
    key = Buffer.from(hkdfSync('sha256', Buffer.from(raw, 'utf8'), 'mistri.delegated-tokens', `oidc-user-token.v1:${appId}`, 32));
    if (derivedSecretKeys.size > 128) derivedSecretKeys.clear();
    derivedSecretKeys.set(cacheId, key);
  }
  return key;
}

/**
 * Derive the AES-256-GCM key used to seal delegated OIDC tokens for `appId`.
 * Requires `MISTRI_SECRETS_KEY` (>= 32 bytes) in production; in dev/test
 * (`development === true && NODE_ENV !== 'production'`), falls back to an
 * ephemeral process-local key when unset.
 */
function resolveDelegatedTokenKey(appId: string, environment: NodeJS.ProcessEnv = process.env, development = false): Buffer {
  const raw = environment[SECRETS_KEY_VARIABLE] ?? process.env[SECRETS_KEY_VARIABLE];
  if (typeof raw === 'string' && Buffer.byteLength(raw, 'utf8') >= 32) return deriveDelegatedKey(appId, raw);
  const isDev = development && (environment.NODE_ENV ?? process.env.NODE_ENV) !== 'production';
  if (!isDev) throw missingDelegatedKey();
  let devKey = ephemeralDevKeys.get(appId);
  if (!devKey) {
    devKey = randomBytes(32);
    if (ephemeralDevKeys.size > 64) ephemeralDevKeys.clear();
    ephemeralDevKeys.set(appId, devKey);
  }
  return devKey;
}

/** Derive primary + retired rotation keys for opening previously sealed delegated OIDC tokens. */
function resolveDelegatedTokenKeys(appId: string, environment: NodeJS.ProcessEnv = process.env, development = false): readonly Buffer[] {
  const primary = resolveDelegatedTokenKey(appId, environment, development);
  const rawPrimary = environment[SECRETS_KEY_VARIABLE] ?? process.env[SECRETS_KEY_VARIABLE];
  const rawPrevious = environment[SECRETS_KEY_PREVIOUS_VARIABLE] ?? process.env[SECRETS_KEY_PREVIOUS_VARIABLE];
  const previous = parsePreviousKeys(rawPrevious, SECRETS_KEY_PREVIOUS_VARIABLE)
    .filter((secret) => secret !== rawPrimary)
    .map((secret) => deriveDelegatedKey(appId, secret));
  return previous.length ? [primary, ...previous] : [primary];
}

/** Validate at startup that the deployment can seal delegated OIDC tokens. */
export function assertDelegatedTokenKey(appId: string, environment: NodeJS.ProcessEnv = process.env, development = false): void {
  resolveDelegatedTokenKeys(appId, environment, development);
}

/** Prefix of Better Auth verification.identifier rows storing sealed delegated OIDC tokens. */
export const DELEGATED_TOKEN_IDENTIFIER_PREFIX = TOKEN_IDENTIFIER_PREFIX;

const tokenIdentifier = (accountId: string) => `${TOKEN_IDENTIFIER_PREFIX}${accountId}`;
/** Deterministic Better Auth verification.id for one `(appId, accountId, providerId)` delegated token row. */
export const tokenRowId = (appId: string, accountId: string, providerId: string) =>
  `delegated-tok-${createHash('sha256').update(`${appId}\0${accountId}\0${providerId}`).digest('base64url')}`;
const tokenAad = (appId: string, accountId: string, providerId: string) =>
  Buffer.from(JSON.stringify(['mistri.delegated-oidc-token.v1', appId, accountId, providerId]));

/** Open a sealed delegated OIDC token row against primary + `MISTRI_SECRETS_KEY_PREVIOUS` keys for offline rotation. */
export function openDelegatedTokenForRotation(
  appId: string,
  accountId: string,
  providerId: string,
  sealed: string,
  environment: NodeJS.ProcessEnv = process.env,
): { readonly value: string; readonly needsReseal: boolean } | undefined {
  const keys = resolveDelegatedTokenKeys(appId, environment, false);
  const aad = tokenAad(appId, accountId, providerId);
  for (let i = 0; i < keys.length; i++) {
    const raw = openUnder(() => keys[i]!, aad, sealed);
    if (raw === undefined) continue;
    const parsed = parsePayload(raw);
    if (!parsed || parsed.providerId !== providerId) return undefined;
    return { value: raw, needsReseal: i > 0 };
  }
  return undefined;
}

/** Re-seal a validated delegated OIDC token JSON payload under the current primary `MISTRI_SECRETS_KEY`. */
export function sealDelegatedTokenWithEnv(
  appId: string,
  accountId: string,
  providerId: string,
  payloadJson: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const key = resolveDelegatedTokenKey(appId, environment, false);
  return sealUnder(() => key, tokenAad(appId, accountId, providerId), payloadJson);
}

function parsePayload(raw: string): StoredTokenPayload | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredTokenPayload>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.providerId !== 'string' ||
      !parsed.providerId ||
      typeof parsed.accessToken !== 'string' ||
      !parsed.accessToken ||
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt) ||
      !Array.isArray(parsed.scopes) ||
      parsed.scopes.some((s) => typeof s !== 'string')
    ) {
      return undefined;
    }
    if (parsed.refreshToken !== undefined && typeof parsed.refreshToken !== 'string') return undefined;
    if (
      parsed.accessTokenExpiresAt !== undefined &&
      (typeof parsed.accessTokenExpiresAt !== 'number' || !Number.isFinite(parsed.accessTokenExpiresAt))
    ) {
      return undefined;
    }
    return parsed as StoredTokenPayload;
  } catch {
    return undefined;
  }
}

export interface DelegatedTokenStore {
  save(accountId: string, bundle: DelegatedTokenBundle): Promise<void>;
  userAccessToken(accountId: string, options?: UserAccessTokenOptions): Promise<string | undefined>;
}

/**
 * Create a per-App encrypted delegated token store backed by Better Auth's
 * `verification` table, with in-flight refresh coalescing and token rotation.
 */
export function createDelegatedTokenStore(options: {
  readonly appId: string;
  readonly adapter: () => Promise<DelegatedTokenAdapter>;
  readonly providers: ReadonlyMap<string, DelegatedTokenRefresher>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly development?: boolean;
  readonly now?: () => number;
}): DelegatedTokenStore {
  const { appId, providers } = options;
  const now = options.now ?? Date.now;
  const key = () => resolveDelegatedTokenKey(appId, options.environment, options.development === true);
  const keys = () => resolveDelegatedTokenKeys(appId, options.environment, options.development === true);
  const inflightRefreshes = new Map<string, Promise<string | undefined>>();

  const save = async (accountId: string, bundle: DelegatedTokenBundle): Promise<void> => {
    if (!accountId || !bundle.providerId || !bundle.accessToken) return;
    const db = await options.adapter();
    const currentNow = now();
    const payload: StoredTokenPayload = {
      v: 1,
      providerId: bundle.providerId,
      accessToken: bundle.accessToken,
      ...(bundle.refreshToken ? { refreshToken: bundle.refreshToken } : {}),
      ...(bundle.accessTokenExpiresAt !== undefined ? { accessTokenExpiresAt: bundle.accessTokenExpiresAt } : {}),
      scopes: [...bundle.scopes],
      updatedAt: currentNow,
    };
    const sealed = sealUnder(key, tokenAad(appId, accountId, bundle.providerId), JSON.stringify(payload));
    const id = tokenRowId(appId, accountId, bundle.providerId);
    const expiresAtMs = bundle.refreshToken
      ? Math.max(bundle.accessTokenExpiresAt ?? 0, currentNow + REFRESH_TOKEN_RETENTION_MS)
      : (bundle.accessTokenExpiresAt ?? currentNow + DEFAULT_ACCESS_RETENTION_MS);
    await db.delete({ model: 'verification', where: [{ field: 'id', value: id }] }).catch(() => {});
    await db.create({
      model: 'verification',
      forceAllowId: true,
      data: {
        id,
        identifier: tokenIdentifier(accountId),
        value: sealed,
        expiresAt: new Date(expiresAtMs),
        createdAt: new Date(currentNow),
        updatedAt: new Date(currentNow),
      },
    });
  };

  const unsealRow = (accountId: string, row: { id?: unknown; value?: unknown }): StoredTokenPayload | undefined => {
    if (typeof row.value !== 'string') return undefined;
    for (const providerId of providers.keys()) {
      if (row.id !== tokenRowId(appId, accountId, providerId)) continue;
      const opened = openUnder(keys, tokenAad(appId, accountId, providerId), row.value);
      if (!opened) return undefined;
      const parsed = parsePayload(opened);
      if (parsed && parsed.providerId === providerId) return parsed;
      return undefined;
    }
    return undefined;
  };

  const loadRecord = async (accountId: string, provider?: string): Promise<StoredTokenPayload | undefined> => {
    const db = await options.adapter();
    if (provider !== undefined) {
      if (!providers.has(provider)) return undefined;
      const id = tokenRowId(appId, accountId, provider);
      const row = await db.findOne<{ id?: unknown; value?: unknown }>({
        model: 'verification',
        where: [{ field: 'id', value: id }],
      });
      if (!row || typeof row.value !== 'string') return undefined;
      const opened = openUnder(keys, tokenAad(appId, accountId, provider), row.value);
      if (!opened) return undefined;
      const parsed = parsePayload(opened);
      return parsed && parsed.providerId === provider ? parsed : undefined;
    }
    const rows = await db.findMany<{ id?: unknown; value?: unknown }>({
      model: 'verification',
      where: [{ field: 'identifier', value: tokenIdentifier(accountId) }],
    });
    let latest: StoredTokenPayload | undefined;
    for (const row of rows) {
      const parsed = unsealRow(accountId, row);
      if (!parsed) continue;
      if (!latest || parsed.updatedAt > latest.updatedAt) latest = parsed;
    }
    return latest;
  };

  const userAccessToken = async (accountId: string, opts?: UserAccessTokenOptions): Promise<string | undefined> => {
    if (!accountId || !providers.size) return undefined;
    let record: StoredTokenPayload | undefined;
    try {
      record = await loadRecord(accountId, opts?.provider);
    } catch {
      return undefined;
    }
    if (!record) return undefined;
    const currentNow = now();
    const expiresAt = record.accessTokenExpiresAt;
    const needsRefresh = expiresAt !== undefined && expiresAt <= currentNow + REFRESH_SKEW_MS;
    if (!needsRefresh) return record.accessToken;

    const provider = providers.get(record.providerId);
    if (!record.refreshToken || !provider) {
      return expiresAt !== undefined && expiresAt > currentNow ? record.accessToken : undefined;
    }

    const flightKey = `${accountId}\0${record.providerId}`;
    const active = inflightRefreshes.get(flightKey);
    if (active) return active;

    const run = (async (): Promise<string | undefined> => {
      try {
        const refreshed = await provider.refreshAccessToken(record.refreshToken!);
        if (!refreshed?.accessToken) return undefined;
        const rotated: DelegatedTokenBundle = {
          providerId: record.providerId,
          accessToken: refreshed.accessToken,
          ...((refreshed.refreshToken ?? record.refreshToken) ? { refreshToken: refreshed.refreshToken ?? record.refreshToken } : {}),
          ...(refreshed.accessTokenExpiresAt !== undefined ? { accessTokenExpiresAt: refreshed.accessTokenExpiresAt } : {}),
          scopes: refreshed.scopes.length ? refreshed.scopes : record.scopes,
        };
        await save(accountId, rotated);
        return rotated.accessToken;
      } catch {
        return undefined;
      }
    })();
    inflightRefreshes.set(flightKey, run);
    run.finally(() => {
      if (inflightRefreshes.get(flightKey) === run) inflightRefreshes.delete(flightKey);
    });
    return run;
  };

  return Object.freeze({ save, userAccessToken });
}

/** Per-request command-lookup user token resolver, threaded via AsyncLocalStorage from HTTP command doors. */
type CommandUserTokenResolver = (provider?: string) => Promise<string | undefined>;

const commandUserTokenStore = new AsyncLocalStorage<CommandUserTokenResolver>();

/** Run `fn` with `resolver` bound as the signed-in caller's delegated token resolver for command lookups. */
export function withCommandUserToken<T>(resolver: ((provider?: string) => Promise<string | undefined>) | undefined, fn: () => T): T {
  if (!resolver) return fn();
  return commandUserTokenStore.run(resolver, fn);
}

/** Return the active signed-in command caller's delegated token resolver, if any. */
export function currentCommandUserToken(): ((provider?: string) => Promise<string | undefined>) | undefined {
  return commandUserTokenStore.getStore();
}
