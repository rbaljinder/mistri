/**
 * OAuth 2.1 `grant_type=client_credentials` for registered confidential M2M
 * clients (RFC 6749 §4.4 / OAuth 2.1 §4.4).
 *
 * Security invariants:
 * - Supports HTTP Basic (`Authorization: Basic base64(id:secret)`) or form body
 *   (`client_id` + `client_secret`), refusing ambiguous dual authentication.
 * - Constant-time secret verification via SHA-256 + `timingSafeEqual`.
 * - Explicit scope validation against the client's configured roles ∩ `ceiling`
 *   (refuses unknown or unauthorized scopes with `invalid_scope`).
 * - Issues short-lived `twa1` service bearer tokens (`expires_in` <= 3600s, default 900s)
 *   and NEVER issues refresh tokens (OAuth 2.1 §4.4.3).
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AppDef } from '../../shared/appModel.js';
import { mintApiTokenSecret } from '../api/apiTokenSecret.js';
import { captureApiTokenRecord } from '../api/apiTokenScope.js';
import { captureStoredApiToken } from '../api/apiTokenStorageContract.js';
import type { OAuthConfidentialClientConfig } from './identityConfig.js';
import type { OAuthWork } from './oauthGrants.js';

const M2M_DEFAULT_TTL_SECONDS = 900;
const M2M_MAX_TTL_SECONDS = 3600;

interface ClientCredentialsError {
  readonly status: number;
  readonly error: 'invalid_client' | 'invalid_request' | 'invalid_scope' | 'unauthorized_client';
  readonly description: string;
}

interface ClientCredentialsTokenResponse {
  readonly access_token: string;
  readonly token_type: 'Bearer';
  readonly expires_in: number;
  readonly scope: string;
}

function digestEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/** Extract `client_id` and `client_secret` from HTTP Basic or form body; refuse dual credentials. */
export function extractConfidentialCredentials(
  req: IncomingMessage,
  fields: ReadonlyMap<string, string>,
): { readonly clientId: string; readonly clientSecret: string } | ClientCredentialsError {
  const authHeader = req.headers.authorization;
  const hasBasic = typeof authHeader === 'string' && /^Basic\s+/i.test(authHeader.trim());
  const bodyId = fields.get('client_id');
  const bodySecret = fields.get('client_secret');
  const hasBody = bodyId !== undefined || bodySecret !== undefined;
  if (hasBasic && hasBody) {
    return {
      status: 400,
      error: 'invalid_request',
      description: 'Do not send client credentials in both Authorization header and form body.',
    };
  }
  if (hasBasic) {
    const encoded = authHeader!.trim().slice(6).trim();
    if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      return { status: 401, error: 'invalid_client', description: 'Malformed Basic authorization header.' };
    }
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon <= 0) {
      return { status: 401, error: 'invalid_client', description: 'Malformed Basic client credentials.' };
    }
    const clientId = decodeURIComponent(decoded.slice(0, colon));
    const clientSecret = decodeURIComponent(decoded.slice(colon + 1));
    if (!clientId || !clientSecret) {
      return { status: 401, error: 'invalid_client', description: 'Both client_id and client_secret are required.' };
    }
    return { clientId, clientSecret };
  }
  if (!bodyId || !bodySecret) {
    return { status: 401, error: 'invalid_client', description: 'Confidential client credentials are required.' };
  }
  return { clientId: bodyId, clientSecret: bodySecret };
}

/** Authenticate a confidential M2M client against `config.clients` + environment secrets. */
export function authenticateConfidentialClient(
  clients: readonly OAuthConfidentialClientConfig[] | undefined,
  credentials: { readonly clientId: string; readonly clientSecret: string },
  env: NodeJS.ProcessEnv = process.env,
): OAuthConfidentialClientConfig | ClientCredentialsError {
  if (!clients?.length) {
    return { status: 401, error: 'invalid_client', description: 'No confidential clients are configured on this server.' };
  }
  const client = clients.find((c) => c.id === credentials.clientId);
  if (!client) {
    return { status: 401, error: 'invalid_client', description: 'Unknown confidential client.' };
  }
  const expectedSecret = client.secretEnv ? env[client.secretEnv] : client.secret;
  if (!expectedSecret || !digestEqual(credentials.clientSecret, expectedSecret)) {
    return { status: 401, error: 'invalid_client', description: 'Client authentication failed.' };
  }
  return client;
}

/**
 * Issue a short-lived M2M `twa1` service bearer token in the OAuth store transaction.
 * Never returns a refresh token.
 */
export function* issueClientCredentialsToken(input: {
  readonly app: AppDef;
  readonly ceiling: readonly string[];
  readonly client: OAuthConfidentialClientConfig;
  readonly requestedScope?: string;
  readonly now: number;
}): OAuthWork<ClientCredentialsTokenResponse | ClientCredentialsError> {
  const { app, ceiling, client, requestedScope, now } = input;
  const apiRoles = new Set(app.api?.roles ?? []);
  const allowedRoles = client.roles.filter((role) => apiRoles.has(role) && ceiling.includes(role));
  if (!allowedRoles.length) {
    return {
      status: 400,
      error: 'unauthorized_client',
      description: 'This client holds no roles permitted by the API ceiling.',
    };
  }
  let grantedRoles: string[];
  if (requestedScope !== undefined && requestedScope.trim() !== '') {
    const requested = [...new Set(requestedScope.trim().split(/\s+/))];
    const forbidden = requested.find((role) => !allowedRoles.includes(role));
    if (forbidden !== undefined) {
      return {
        status: 400,
        error: 'invalid_scope',
        description: `Requested scope "${forbidden}" is not permitted for this client.`,
      };
    }
    grantedRoles = requested;
  } else {
    grantedRoles = [...allowedRoles];
  }
  const ttlSeconds = Math.min(M2M_MAX_TTL_SECONDS, Math.max(60, client.ttlSeconds ?? M2M_DEFAULT_TTL_SECONDS));
  const tokenId = randomUUID();
  const expiresAt = now + ttlSeconds * 1000;
  const tenantService = Boolean(client.tenantId && grantedRoles.length === 1);
  const record = captureApiTokenRecord({
    id: tokenId,
    appId: app.id,
    subject: tenantService ? { kind: 'service', id: grantedRoles[0]! } : { kind: 'account', id: `m2m:${client.id}` },
    createdBy: `oauth:client_credentials:${client.id}`,
    roles: grantedRoles,
    label: `OAuth M2M (${client.id})`,
    createdAt: now,
    expiresAt,
    ...(client.operations?.length ? { operations: [...client.operations] } : {}),
    ...(tenantService ? { tenant: { tenantId: client.tenantId! } } : {}),
  });
  const secret = mintApiTokenSecret(app.id, tokenId);
  const stored = captureStoredApiToken({ record, format: 'twa1', digest: secret.digest, version: '1' });
  yield { kind: 'insert', stored };
  return Object.freeze({
    access_token: secret.token,
    token_type: 'Bearer' as const,
    expires_in: ttlSeconds,
    scope: grantedRoles.join(' '),
  });
}
