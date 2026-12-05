/**
 * Integration secrets, sealed before they reach a row: AES-256-GCM under a
 * key derived from `MISTRI_SECRETS_KEY`, bound (as associated data) to
 * the App, the tenant, the integration and the secret's name. A row copied
 * to another tenant, another integration or another name does not open; a
 * database read without the key holds ciphertext alone.
 *
 * The key is read from the environment the deployment captured, per App, as
 * the form key is (forms/formKey.ts), derived per purpose with HKDF, never
 * printed or stored, and kept apart from BETTER_AUTH_SECRET: a deployment
 * that lists integrations and has no key refuses to start rather than keep
 * a secret in the clear. Changing the key makes every saved secret unreadable,
 * so each is entered again; nothing is silently lost.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { keyringSecrets } from '../keyring.js';

const SECRETS_KEY_VARIABLE = 'MISTRI_SECRETS_KEY';
const SECRETS_KEY_PREVIOUS_VARIABLE = 'MISTRI_SECRETS_KEY_PREVIOUS';
const SEALED = /^v1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]*)$/;

export class SecretsKeyMissing extends Error {
  constructor(sealed = 'The App lists integrations, whose secrets are sealed', lost = 'means entering every integration secret again') {
    super(
      `${sealed} under ${SECRETS_KEY_VARIABLE}: a secret of at least 32 bytes, ` +
        `kept apart from BETTER_AUTH_SECRET and MISTRI_FORM_KEY. It is read, never printed or stored; changing it ${lost}.`,
    );
    this.name = 'SecretsKeyMissing';
  }
}

const configured = new Map<string, string | undefined>();
const configuredPrevious = new Map<string, string | undefined>();
const derived = new Map<string, Buffer>();

/** Bind an App's sealing key (and optional retired rotation keys) to the environment its deployment captured. */
export function configureSecretsKey(appId: string, environment: NodeJS.ProcessEnv): () => void {
  const secret = environment[SECRETS_KEY_VARIABLE];
  const previous = environment[SECRETS_KEY_PREVIOUS_VARIABLE];
  configured.set(appId, secret);
  configuredPrevious.set(appId, previous);
  return () => {
    if (configured.get(appId) === secret) configured.delete(appId);
    if (configuredPrevious.get(appId) === previous) configuredPrevious.delete(appId);
  };
}

function derivePurposeKey(secret: string, salt: string, info: string): Buffer {
  const id = `${salt}\0${info}\0${secret}`;
  let key = derived.get(id);
  if (!key) {
    key = Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), salt, info, 32));
    if (derived.size > 128) derived.clear();
    derived.set(id, key);
  }
  return key;
}

/** An App's primary key for one purpose, derived from the deployment's secret with HKDF: one secret, a key per use. */
export function purposeKey(appId: string, salt: string, info: string, missing: () => Error = () => new SecretsKeyMissing()): Buffer {
  const secret = configured.has(appId) ? configured.get(appId) : process.env[SECRETS_KEY_VARIABLE];
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) throw missing();
  return derivePurposeKey(secret, salt, info);
}

/** An App's primary key followed by any retired rotation keys from `MISTRI_SECRETS_KEY_PREVIOUS`. */
export function purposeKeys(
  appId: string,
  salt: string,
  info: string,
  missing: () => Error = () => new SecretsKeyMissing(),
): readonly Buffer[] {
  const primary = configured.has(appId) ? configured.get(appId) : process.env[SECRETS_KEY_VARIABLE];
  const previous = configuredPrevious.has(appId) ? configuredPrevious.get(appId) : process.env[SECRETS_KEY_PREVIOUS_VARIABLE];
  return keyringSecrets(primary, previous, SECRETS_KEY_PREVIOUS_VARIABLE, missing).map((secret) => derivePurposeKey(secret, salt, info));
}

const secretsKey = (appId: string): Buffer => purposeKey(appId, 'mistri.integration-secrets', 'sealed-secret.v1');
const secretsKeys = (appId: string): readonly Buffer[] => purposeKeys(appId, 'mistri.integration-secrets', 'sealed-secret.v1');

/** Whether the deployment can seal: asked at startup, before a settings screen could take a secret it cannot keep. */
export function assertSecretsKey(appId: string): void {
  secretsKeys(appId);
}

/** Where a secret belongs: the associated data that binds a sealed value to it. */
interface SecretPlace {
  readonly app: string;
  readonly tenant: string;
  readonly integration: string;
  readonly name: string;
}
const placeOf = (place: SecretPlace) =>
  Buffer.from(JSON.stringify(['mistri.integration-secret.v1', place.app, place.tenant, place.integration, place.name]));

/** AES-256-GCM under `key`, bound to `place`: `v1.<iv>.<tag>.<ciphertext>`, each base64url. */
export function sealUnder(key: () => Buffer, place: Buffer, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(place);
  const sealed = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${sealed.toString('base64url')}`;
}

function decryptParts(opening: Buffer, place: Buffer, iv: Buffer, tag: Buffer, body: Buffer): string | undefined {
  try {
    const decipher = createDecipheriv('aes-256-gcm', opening, iv);
    decipher.setAAD(place);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/** What `sealUnder` sealed, or undefined for a value that does not open here (another key, another place, a damaged
    row). A missing key is thrown: that is the deployment's to fix, not the row's. Accepts a single key or a keyring
    (primary key first, then retired rotation keys). */
export function openUnder(key: () => Buffer | readonly Buffer[], place: Buffer, sealed: string): string | undefined {
  const parts = SEALED.exec(sealed);
  if (!parts) return undefined;
  const resolved = key();
  const keys = Array.isArray(resolved) ? resolved : [resolved];
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const body = Buffer.from(parts[3], 'base64url');
  for (const opening of keys) {
    const opened = decryptParts(opening, place, iv, tag, body);
    if (opened !== undefined) return opened;
  }
  return undefined;
}

export const sealSecret = (place: SecretPlace, value: string): string => sealUnder(() => secretsKey(place.app), placeOf(place), value);

/** The secret, or undefined for a value that does not open here (another key, another place, a damaged row). */
export const openSecret = (place: SecretPlace, sealed: string): string | undefined =>
  openUnder(() => secretsKeys(place.app), placeOf(place), sealed);

/** Open a stored secret and report whether it opened under a retired key (`needsReseal: true`). */
export function openSecretForRotation(
  place: SecretPlace,
  sealed: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly value: string; readonly needsReseal: boolean } | undefined {
  const parts = SEALED.exec(sealed);
  if (!parts) return undefined;
  const keys = keyringSecrets(
    env[SECRETS_KEY_VARIABLE],
    env[SECRETS_KEY_PREVIOUS_VARIABLE],
    SECRETS_KEY_PREVIOUS_VARIABLE,
    () => new SecretsKeyMissing(),
  ).map((secret) => derivePurposeKey(secret, 'mistri.integration-secrets', 'sealed-secret.v1'));
  const aad = placeOf(place);
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const body = Buffer.from(parts[3], 'base64url');
  for (let i = 0; i < keys.length; i++) {
    const value = decryptParts(keys[i], aad, iv, tag, body);
    if (value !== undefined) return { value, needsReseal: i > 0 };
  }
  return undefined;
}

/** Seal a secret explicitly under `env[MISTRI_SECRETS_KEY]` (for offline maintenance re-encryption). */
export function sealSecretWithEnv(place: SecretPlace, value: string, env: NodeJS.ProcessEnv = process.env): string {
  const primary = env[SECRETS_KEY_VARIABLE];
  if (typeof primary !== 'string' || Buffer.byteLength(primary, 'utf8') < 32) throw new SecretsKeyMissing();
  const key = derivePurposeKey(primary, 'mistri.integration-secrets', 'sealed-secret.v1');
  return sealUnder(() => key, placeOf(place), value);
}
