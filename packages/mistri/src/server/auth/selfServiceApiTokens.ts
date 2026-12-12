/**
 * User self-service personal API token create / list / revoke logic and HTTP
 * handler, mounted beside `accountProfile.ts` under `/api/auth/api-tokens`.
 *
 * Security invariants:
 * - Strictly bounded to the signed-in caller's own account (`subject.kind === 'account'`
 *   and `subject.id === caller.accountId`). A user can never mint, list, or revoke
 *   another account's tokens or escalate beyond their currently granted roles ∩ `app.api.roles`.
 * - Every minted token goes through `issueAccountToken()` and `mintApiTokenSecret()`
 *   (`twa1.<id>.<secret>`): only the SHA-256 digest is persisted, and the raw token
 *   is returned exactly once at creation time.
 * - Cross-origin requests are refused (same origin / `sec-fetch-site` guard as `accountProfile.ts`).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppDef } from '../../shared/appModel.js';
import { accountTokenRoles, type TokenRecord } from '../api/apiTokenScope.js';
import { captureStoredApiToken, planApiTokenRevocation } from '../api/apiTokenStorageContract.js';
import { issueAccountToken, type IssueCatalog } from './apiTokenIssuance.js';

/** Default self-service personal API token lifetime (30 days) and ceiling (365 days). */
const PERSONAL_TOKEN_DEFAULT_TTL_SECONDS = 30 * 24 * 3600;
const PERSONAL_TOKEN_MAX_TTL_SECONDS = 365 * 24 * 3600;
/** Maximum active personal tokens one account may hold at once. */
const PERSONAL_TOKEN_MAX_ACTIVE = 25;

export type StoredApiToken = ReturnType<typeof captureStoredApiToken>;

export interface SelfServiceTokenStore {
  listByAccount(appId: string, accountId: string): Promise<readonly StoredApiToken[]>;
  /** Optional point lookup for O(1) revocation without loading all account tokens. */
  getById?(appId: string, tokenId: string): Promise<StoredApiToken | undefined>;
  /** Optional active-token counter for O(1) quota check during token issuance. */
  countActiveByAccount?(appId: string, accountId: string, now: number): Promise<number>;
  insert(stored: StoredApiToken): Promise<void>;
  revoke(plan: ReturnType<typeof planApiTokenRevocation>): Promise<boolean>;
}

export interface SelfServiceCaller {
  readonly accountId: string;
  readonly roles: readonly string[];
  /** For tenant Apps: the caller's active membership binding & roles. */
  readonly tenant?: Readonly<{ tenantId: string; membershipId: string; membershipVersion: string; roles: readonly string[] }>;
}

interface CreatePersonalTokenInput {
  readonly label: unknown;
  readonly roles?: unknown;
  readonly operations?: unknown;
  readonly ttlSeconds?: unknown;
}

interface PersonalTokenSummary {
  readonly id: string;
  readonly label: string;
  readonly roles: readonly string[];
  readonly operations?: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
  readonly lastUsedAt?: string;
  readonly tenantId?: string;
}

type SelfServiceTokenError = Readonly<{ status: number; code: string; error: string }>;

function summarize(record: Readonly<TokenRecord>): PersonalTokenSummary {
  return Object.freeze({
    id: record.id,
    label: record.label,
    roles: Object.freeze([...record.roles]),
    ...(record.operations ? { operations: Object.freeze([...record.operations]) } : {}),
    createdAt: new Date(record.createdAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    ...(record.revokedAt !== undefined ? { revokedAt: new Date(record.revokedAt).toISOString() } : {}),
    ...(record.lastUsedAt !== undefined ? { lastUsedAt: new Date(record.lastUsedAt).toISOString() } : {}),
    ...(record.tenant ? { tenantId: record.tenant.tenantId } : {}),
  });
}

/** List the caller's own personal API tokens (never exposing secret digests). */
export async function listPersonalApiTokens(
  store: SelfServiceTokenStore,
  appId: string,
  caller: SelfServiceCaller,
): Promise<readonly PersonalTokenSummary[]> {
  const rows = await store.listByAccount(appId, caller.accountId);
  return Object.freeze(
    rows
      .filter((row) => row.record.subject.kind === 'account' && row.record.subject.id === caller.accountId)
      .map((row) => summarize(row.record)),
  );
}

/**
 * Create a personal API token strictly scoped to the caller's own granted roles
 * intersected with `app.api.roles`. Returns the raw bearer token once.
 */
export async function createPersonalApiToken(
  options: Readonly<{
    app: AppDef;
    catalog: IssueCatalog;
    store: SelfServiceTokenStore;
    caller: SelfServiceCaller;
    now?: () => number;
  }>,
  input: CreatePersonalTokenInput,
): Promise<Readonly<{ token: string; summary: PersonalTokenSummary }> | SelfServiceTokenError> {
  const { app, catalog, store, caller } = options;
  const now = (options.now ?? Date.now)();
  if (!app.api) {
    return { status: 404, code: 'api_not_enabled', error: 'This application does not expose an API.' };
  }
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label || label.length > 100 || /[\p{Cc}]/u.test(label)) {
    return { status: 400, code: 'invalid_label', error: 'Enter a token label of 1 to 100 characters.' };
  }
  const eligible = (caller.tenant ? caller.tenant.roles : accountTokenRoles(app, caller.roles)).filter((role) =>
    app.api!.roles.includes(role),
  );
  if (!eligible.length) {
    return { status: 403, code: 'no_api_roles', error: 'Your account holds no API-eligible roles.' };
  }
  let roles: string[];
  if (input.roles === undefined) {
    roles = [...eligible];
  } else if (Array.isArray(input.roles) && input.roles.length > 0 && input.roles.every((r) => typeof r === 'string')) {
    const requested = [...new Set(input.roles as string[])];
    if (requested.some((role) => !eligible.includes(role))) {
      return { status: 403, code: 'role_not_held', error: 'A personal API token may only request roles your account currently holds.' };
    }
    roles = requested;
  } else {
    return { status: 400, code: 'invalid_roles', error: 'roles must be a non-empty list of role names.' };
  }
  let operations: string[] | undefined;
  if (input.operations !== undefined) {
    if (!Array.isArray(input.operations) || input.operations.some((op) => typeof op !== 'string')) {
      return { status: 400, code: 'invalid_operations', error: 'operations must be a list of operation IDs.' };
    }
    operations = [...new Set(input.operations as string[])];
  }
  const rawTtl = input.ttlSeconds === undefined ? PERSONAL_TOKEN_DEFAULT_TTL_SECONDS : Number(input.ttlSeconds);
  if (!Number.isSafeInteger(rawTtl) || rawTtl < 60 || rawTtl > PERSONAL_TOKEN_MAX_TTL_SECONDS) {
    return {
      status: 400,
      code: 'invalid_ttl',
      error: `ttlSeconds must be between 60 and ${PERSONAL_TOKEN_MAX_TTL_SECONDS}.`,
    };
  }
  const activeCount = store.countActiveByAccount
    ? await store.countActiveByAccount(app.id, caller.accountId, now)
    : (await store.listByAccount(app.id, caller.accountId)).filter(
        (row) => row.record.revokedAt === undefined && row.record.expiresAt > now,
      ).length;
  if (activeCount >= PERSONAL_TOKEN_MAX_ACTIVE) {
    return {
      status: 409,
      code: 'too_many_tokens',
      error: `You may have at most ${PERSONAL_TOKEN_MAX_ACTIVE} active personal API tokens. Revoke an unused token first.`,
    };
  }
  const expiresAt = now + rawTtl * 1000;
  try {
    const issued = issueAccountToken({
      app,
      appId: app.id,
      catalog,
      tokenId: randomUUID(),
      subjectId: caller.accountId,
      actorId: caller.accountId,
      roles,
      label,
      createdAt: now,
      expiresAt,
      ...(operations !== undefined ? { operations } : {}),
      ...(caller.tenant ? { tenant: caller.tenant } : {}),
    });
    const subject = { accountId: caller.accountId, roles: caller.roles };
    issued.admit(subject, subject, now);
    const minted = issued.mint();
    const stored = captureStoredApiToken(minted.stored);
    await store.insert(stored);
    return Object.freeze({ token: minted.result.token, summary: summarize(stored.record) });
  } catch {
    return {
      status: 403,
      code: 'token_issuance_refused',
      error: 'The requested roles or operations cannot be granted on a personal token.',
    };
  }
}

/** Revoke one of the caller's own personal API tokens. Refuses tokens owned by any other account. */
export async function revokePersonalApiToken(
  store: SelfServiceTokenStore,
  appId: string,
  caller: SelfServiceCaller,
  tokenId: unknown,
  now = Date.now(),
): Promise<Readonly<{ revoked: true; tokenId: string }> | SelfServiceTokenError> {
  if (typeof tokenId !== 'string' || !tokenId.trim()) {
    return { status: 400, code: 'invalid_token_id', error: 'Provide the tokenId to revoke.' };
  }
  let target: StoredApiToken | undefined;
  if (store.getById) {
    const found = await store.getById(appId, tokenId);
    if (found && found.record.id === tokenId && found.record.subject.kind === 'account' && found.record.subject.id === caller.accountId) {
      target = found;
    }
  } else {
    const rows = await store.listByAccount(appId, caller.accountId);
    target = rows.find(
      (row) => row.record.id === tokenId && row.record.subject.kind === 'account' && row.record.subject.id === caller.accountId,
    );
  }
  if (!target) {
    return { status: 404, code: 'token_not_found', error: 'No personal API token with that ID was found for your account.' };
  }
  if (target.record.revokedAt !== undefined) {
    return Object.freeze({ revoked: true as const, tokenId });
  }
  const plan = planApiTokenRevocation(target, {
    tokenId: target.record.id,
    appId,
    expectedVersion: target.version,
    revokedAt: Math.max(target.record.createdAt, now),
    revokedBy: caller.accountId,
  });
  const ok = await store.revoke(plan);
  if (!ok) {
    return { status: 409, code: 'token_conflict', error: 'The token was modified concurrently. Refresh and try again.' };
  }
  return Object.freeze({ revoked: true as const, tokenId });
}

function readJsonSmall(req: IncomingMessage, maxBytes = 8192): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Record<string, unknown> | undefined) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        req.resume();
        finish(undefined);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown;
        finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined);
      } catch {
        finish(undefined);
      }
    };
    const onError = () => finish(undefined);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/** Extracts the `:id` segment from `/api/auth/api-tokens/:id` (with optional mount prefix). */
function extractPathTokenId(pathname: string): string | undefined {
  const match = /(?:^|\/)api\/auth\/api-tokens\/([^/]+)$/.exec(pathname);
  if (!match) return undefined;
  try {
    const decoded = decodeURIComponent(match[1]);
    return decoded && !decoded.includes('/') && decoded !== '.' && decoded !== '..' ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** Computes the caller's API-eligible roles (`caller.roles ∩ app.api.roles`). */
function eligiblePersonalApiRoles(app: AppDef, caller: SelfServiceCaller): readonly string[] {
  if (!app.api?.roles.length) return Object.freeze([]);
  const held = caller.tenant ? caller.tenant.roles : accountTokenRoles(app, caller.roles);
  return Object.freeze(held.filter((role) => app.api!.roles.includes(role)));
}

/**
 * HTTP handler for `/api/auth/api-tokens` and `/api/auth/api-tokens/:id`:
 * - `GET /api/auth/api-tokens`        → list caller's own personal API tokens + eligibleRoles
 * - `POST /api/auth/api-tokens`       → mint a new personal API token
 * - `DELETE /api/auth/api-tokens/:id` → revoke one of caller's own personal API tokens (also accepts `?id=...` or `{ tokenId }`)
 */
export function createSelfServiceApiTokenHandler(options: {
  app: AppDef;
  catalog: IssueCatalog;
  store: SelfServiceTokenStore;
  trustedOrigins: readonly string[];
  caller: (req: IncomingMessage) => Promise<SelfServiceCaller | null>;
  now?: () => number;
}) {
  const origins = new Set(options.trustedOrigins.map((origin) => new URL(origin).origin));
  const reply = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': String(Buffer.byteLength(text)),
    });
    res.end(text);
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
      res.setHeader('allow', 'GET, POST, DELETE');
      return reply(res, 405, { code: 'method_not_allowed', error: 'Use GET, POST, or DELETE.' });
    }
    const origin = req.headers.origin;
    if (
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (origin !== undefined && !origins.has(origin)) ||
      (method !== 'GET' && (typeof origin !== 'string' || !origins.has(origin)))
    ) {
      return reply(res, 403, { code: 'forbidden', error: 'API token requests must come from this application.' });
    }
    const caller = await options.caller(req);
    if (!caller) {
      return reply(res, 401, { code: 'unauthenticated', error: 'Sign in to manage personal API tokens.' });
    }
    const url = new URL(req.url ?? '/', 'http://tokens.invalid');
    const pathId = extractPathTokenId(url.pathname);
    if (method === 'GET') {
      if (pathId !== undefined) return reply(res, 404, { code: 'not_found', error: 'Not found.' });
      const tokens = await listPersonalApiTokens(options.store, options.app.id, caller);
      const eligibleRoles = eligiblePersonalApiRoles(options.app, caller);
      return reply(res, 200, { tokens, eligibleRoles });
    }
    if (method === 'POST') {
      if (pathId !== undefined) return reply(res, 404, { code: 'not_found', error: 'Not found.' });
      const body = await readJsonSmall(req);
      if (!body) return reply(res, 400, { code: 'invalid_json', error: 'Request body must be a JSON object.' });
      const created = await createPersonalApiToken(
        { app: options.app, catalog: options.catalog, store: options.store, caller, ...(options.now ? { now: options.now } : {}) },
        { label: body.label, roles: body.roles, operations: body.operations, ttlSeconds: body.ttlSeconds },
      );
      if ('error' in created) return reply(res, created.status, created);
      return reply(res, 201, created);
    }
    const queryId = url.searchParams.get('id');
    const body = pathId || queryId ? undefined : await readJsonSmall(req);
    const tokenId = pathId ?? queryId ?? body?.tokenId ?? body?.id;
    const revoked = await revokePersonalApiToken(options.store, options.app.id, caller, tokenId, (options.now ?? Date.now)());
    if ('error' in revoked) return reply(res, revoked.status, revoked);
    return reply(res, 200, revoked);
  };
}
