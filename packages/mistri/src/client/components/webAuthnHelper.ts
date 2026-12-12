/**
 * Lazy-loaded WebAuthn / Passkey ceremony helpers for `SignIn.tsx` and
 * `AccountSecurityPanel.tsx`. Kept out of the first-paint bundle via dynamic
 * `import('./webAuthnHelper.js')` when the user initiates a passkey ceremony.
 */
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { AuthRefusal, post } from './authRequest.js';

type WebAuthnErrorCode = 'unsupported' | 'cancelled' | 'failed';

class WebAuthnError extends Error {
  constructor(
    readonly code: WebAuthnErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

function fromBase64Url(input: string): ArrayBuffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function toBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unwrapOptions(data: Record<string, unknown>): Record<string, unknown> {
  if (data.options && typeof data.options === 'object' && !Array.isArray(data.options)) {
    return data.options as Record<string, unknown>;
  }
  return data;
}

function mapDescriptors(raw: unknown): PublicKeyCredentialDescriptor[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: PublicKeyCredentialDescriptor[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string') continue;
    result.push({
      type: 'public-key',
      id: fromBase64Url(item.id),
      ...(Array.isArray(item.transports) ? { transports: item.transports as AuthenticatorTransport[] } : {}),
    });
  }
  return result;
}

function isAbortLike(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'NotAllowedError' || error.name === 'AbortError';
}

export async function authenticateWithPasskey(): Promise<Record<string, unknown>> {
  if (
    typeof window === 'undefined' ||
    typeof PublicKeyCredential === 'undefined' ||
    typeof navigator === 'undefined' ||
    typeof navigator.credentials?.get !== 'function'
  ) {
    throw new WebAuthnError('unsupported');
  }
  let rawOptions: Record<string, unknown>;
  try {
    rawOptions = await post('/api/auth/passkey/generate-authenticate-options', {});
  } catch (error) {
    throw new WebAuthnError('failed', error instanceof AuthRefusal ? error.message : 'failed');
  }
  const opts = unwrapOptions(rawOptions);
  if (typeof opts.challenge !== 'string') throw new WebAuthnError('failed');
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: fromBase64Url(opts.challenge),
    ...(typeof opts.rpId === 'string' ? { rpId: opts.rpId } : {}),
    ...(typeof opts.timeout === 'number' ? { timeout: opts.timeout } : {}),
    ...(typeof opts.userVerification === 'string' ? { userVerification: opts.userVerification as UserVerificationRequirement } : {}),
    ...(mapDescriptors(opts.allowCredentials) ? { allowCredentials: mapDescriptors(opts.allowCredentials) } : {}),
  };
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey });
  } catch (error) {
    if (isAbortLike(error)) throw new WebAuthnError('cancelled');
    throw new WebAuthnError('failed');
  }
  if (!credential || credential.type !== 'public-key') throw new WebAuthnError('cancelled');
  const pk = credential as PublicKeyCredential;
  const response = pk.response as AuthenticatorAssertionResponse;
  const payload = {
    id: pk.id,
    rawId: toBase64Url(pk.rawId),
    type: pk.type,
    response: {
      authenticatorData: toBase64Url(response.authenticatorData),
      clientDataJSON: toBase64Url(response.clientDataJSON),
      signature: toBase64Url(response.signature),
      ...(response.userHandle ? { userHandle: toBase64Url(response.userHandle) } : {}),
    },
    clientExtensionResults: typeof pk.getClientExtensionResults === 'function' ? pk.getClientExtensionResults() : {},
    ...(pk.authenticatorAttachment ? { authenticatorAttachment: pk.authenticatorAttachment } : {}),
  };
  try {
    return await post('/api/auth/passkey/verify-authentication', { response: payload });
  } catch (error) {
    throw new WebAuthnError('failed', error instanceof AuthRefusal ? error.message : 'failed');
  }
}

export async function registerPasskey(name?: string): Promise<Record<string, unknown>> {
  if (
    typeof window === 'undefined' ||
    typeof PublicKeyCredential === 'undefined' ||
    typeof navigator === 'undefined' ||
    typeof navigator.credentials?.create !== 'function'
  ) {
    throw new WebAuthnError('unsupported');
  }
  const trimmed = name?.trim();
  const query = trimmed ? `?${new URLSearchParams({ name: trimmed })}` : '';
  const res = await fetchServer(`/api/auth/passkey/generate-register-options${query}`, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  let rawOptions: Record<string, unknown> = {};
  try {
    rawOptions = (await res.json()) as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  if (!res.ok) {
    throw new WebAuthnError('failed', typeof rawOptions.message === 'string' ? rawOptions.message : 'failed');
  }
  const opts = unwrapOptions(rawOptions);
  const user = opts.user && typeof opts.user === 'object' ? (opts.user as Record<string, unknown>) : undefined;
  const rp = opts.rp && typeof opts.rp === 'object' ? (opts.rp as Record<string, unknown>) : undefined;
  if (typeof opts.challenge !== 'string' || !user || typeof user.id !== 'string' || !rp || typeof rp.name !== 'string') {
    throw new WebAuthnError('failed');
  }
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: fromBase64Url(opts.challenge),
    rp: {
      name: rp.name,
      ...(typeof rp.id === 'string' ? { id: rp.id } : {}),
    },
    user: {
      id: fromBase64Url(user.id),
      name: typeof user.name === 'string' ? user.name : '',
      displayName: typeof user.displayName === 'string' ? user.displayName : '',
    },
    pubKeyCredParams: Array.isArray(opts.pubKeyCredParams)
      ? (opts.pubKeyCredParams as PublicKeyCredentialParameters[])
      : [{ type: 'public-key', alg: -7 }],
    ...(typeof opts.timeout === 'number' ? { timeout: opts.timeout } : {}),
    ...(typeof opts.attestation === 'string' ? { attestation: opts.attestation as AttestationConveyancePreference } : {}),
    ...(opts.authenticatorSelection && typeof opts.authenticatorSelection === 'object'
      ? { authenticatorSelection: opts.authenticatorSelection as AuthenticatorSelectionCriteria }
      : {}),
    ...(mapDescriptors(opts.excludeCredentials) ? { excludeCredentials: mapDescriptors(opts.excludeCredentials) } : {}),
  };
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({ publicKey });
  } catch (error) {
    if (isAbortLike(error)) throw new WebAuthnError('cancelled');
    throw new WebAuthnError('failed');
  }
  if (!credential || credential.type !== 'public-key') throw new WebAuthnError('cancelled');
  const pk = credential as PublicKeyCredential;
  const response = pk.response as AuthenticatorAttestationResponse;
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : undefined;
  const payload = {
    id: pk.id,
    rawId: toBase64Url(pk.rawId),
    type: pk.type,
    response: {
      attestationObject: toBase64Url(response.attestationObject),
      clientDataJSON: toBase64Url(response.clientDataJSON),
      ...(transports ? { transports } : {}),
    },
    clientExtensionResults: typeof pk.getClientExtensionResults === 'function' ? pk.getClientExtensionResults() : {},
    ...(pk.authenticatorAttachment ? { authenticatorAttachment: pk.authenticatorAttachment } : {}),
  };
  try {
    return await post('/api/auth/passkey/verify-registration', {
      response: payload,
      ...(trimmed ? { name: trimmed } : {}),
    });
  } catch (error) {
    throw new WebAuthnError('failed', error instanceof AuthRefusal ? error.message : 'failed');
  }
}
