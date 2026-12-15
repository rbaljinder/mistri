/**
 * Read-only session lookups for PostgreSQL and non-refreshing SQLite reads.
 *
 * On cache misses (cold pods, L1/L2 expiry, post-eviction), Better Auth's `getSession`
 * allocates Web `Headers`, runs Zod query parsing, async WebCrypto `SubtleCrypto.importKey`,
 * and Kysely SQL AST compilation before issuing a single `auth_session JOIN auth_user` query.
 * Because `attestPostgresAuthStore` guarantees the exact PostgreSQL schema of `auth_session`
 * and `auth_user`, this module verifies Better Auth's HMAC-SHA256 signed session cookie
 * synchronously via `node:crypto` and runs one static parameterized JOIN (eligible for
 * named prepared statement caching on direct connections), falling back to Better Auth on
 * any edge case (missing/duplicate cookie ambiguity, `Authorization` header, expired row
 * needing cleanup, or unexpected column format).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { PgQuery, PgResult } from '@mistriwork/engine/adapters/postgresPool.js';
import { instantOf } from './storeObserver.js';

import { hashSessionToken } from './sessionTokenHash.js';

const SESSION_COLUMNS =
  `SELECT s."id" AS "s_id", s."expiresAt" AS "s_expiresAt", s."token" AS "s_token", ` +
  `s."createdAt" AS "s_createdAt", s."updatedAt" AS "s_updatedAt", ` +
  `s."ipAddress" AS "s_ipAddress", s."userAgent" AS "s_userAgent", ` +
  `s."userId" AS "s_userId", s."impersonatedBy" AS "s_impersonatedBy", ` +
  `u."id" AS "u_id", u."name" AS "u_name", u."email" AS "u_email", ` +
  `u."emailVerified" AS "u_emailVerified", u."image" AS "u_image", ` +
  `u."createdAt" AS "u_createdAt", u."updatedAt" AS "u_updatedAt", ` +
  `u."role" AS "u_role", u."banned" AS "u_banned", ` +
  `u."banReason" AS "u_banReason", u."banExpires" AS "u_banExpires" `;
const SESSION_JOIN_SQL =
  SESSION_COLUMNS + `FROM "auth_session" s JOIN "auth_user" u ON u."id" = s."userId" WHERE s."token" = $1 OR s."token" = $2`;

export const SQLITE_SESSION_JOIN_SQL = SESSION_COLUMNS + 'FROM "session" s JOIN "user" u ON u."id" = s."userId" WHERE s."token" = ?';

interface DirectSessionAnswer {
  session: {
    id: string;
    expiresAt: Date;
    token: string;
    createdAt: Date;
    updatedAt: Date;
    ipAddress: string | null;
    userAgent: string | null;
    userId: string;
    impersonatedBy: string | null;
  };
  user: {
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    image: string | null;
    createdAt: Date;
    updatedAt: Date;
    role: string | null;
    banned: boolean | null;
    banReason: string | null;
    banExpires: Date | null;
  };
}

function tryDecode(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Match `better-call`'s `parseCookies` first-occurrence extraction without allocating a Map. */
function readCookieValue(header: string, name: string): string | undefined {
  let index = 0;
  while (index < header.length) {
    const eqIdx = header.indexOf('=', index);
    if (eqIdx === -1) break;
    let endIdx = header.indexOf(';', index);
    if (endIdx === -1) endIdx = header.length;
    else if (endIdx < eqIdx) {
      index = header.lastIndexOf(';', eqIdx - 1) + 1;
      continue;
    }
    const key = header.slice(index, eqIdx).trim();
    if (key === name) {
      let val = header.slice(eqIdx + 1, endIdx).trim();
      if (val.codePointAt(0) === 34) val = val.slice(1, -1);
      return tryDecode(val);
    }
    index = endIdx + 1;
  }
  return undefined;
}

/**
 * Verify a Better Auth HMAC-SHA256 signed session cookie synchronously.
 * Returns the verified raw session token, or `null` if absent or invalid.
 */
export function verifySignedSessionCookie(cookieHeader: string | undefined, cookieName: string, secret: string): string | null {
  if (!cookieHeader) return null;
  const raw = readCookieValue(cookieHeader, cookieName);
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 1) return null;
  const token = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  if (signature.length !== 44 || !signature.endsWith('=')) return null;
  const expected = createHmac('sha256', secret).update(token).digest('base64');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) return null;
  return token;
}

function toDate(value: unknown): Date | undefined {
  const ms = instantOf(value);
  return Number.isSafeInteger(ms) ? new Date(ms) : undefined;
}

interface LeasablePool extends PgQuery {
  connect?: () => Promise<PgQuery & { release(err?: unknown): void }>;
}

async function querySessionRow(pool: LeasablePool, token: string): Promise<Record<string, unknown> | undefined> {
  const params = [hashSessionToken(token), token];
  if (typeof pool.connect === 'function') {
    const client = await pool.connect();
    let failed: unknown;
    try {
      const result: PgResult<Record<string, unknown>> = await client.query(SESSION_JOIN_SQL, params);
      return result.rows[0];
    } catch (error) {
      failed = error;
      throw error;
    } finally {
      client.release(failed);
    }
  }
  return (await pool.query(SESSION_JOIN_SQL, params)).rows[0];
}

/**
 * Direct read-only session lookup against an attested PostgreSQL auth store.
 *
 * Returns:
 * - `{ session, user }` when the cookie is valid and an unexpired session exists
 * - `null` when no valid signed session cookie is present or no matching row exists
 * - `undefined` to delegate to Better Auth (e.g. `Authorization` header present,
 *   expired session requiring Better Auth's cleanup delete, or unexpected row shape)
 */
export async function readPostgresSessionDirect(
  pool: PgQuery,
  req: IncomingMessage,
  cookieName: string,
  secret: string,
  now: () => number = Date.now,
  absoluteMs?: number,
): Promise<DirectSessionAnswer | null | undefined> {
  if (req.headers.authorization !== undefined) return undefined;
  const cookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined;
  const token = verifySignedSessionCookie(cookieHeader, cookieName, secret);
  if (token === null) return null;
  const row = await querySessionRow(pool as LeasablePool, token);
  if (!row) return null;

  return decodeSession(row, token, now, absoluteMs);
}

/**
 * Only the statement lives across requests. Re-read the digest and account together
 * so a revocation or role change takes effect on the very next request. Better Auth
 * owns legacy tokens, additional cookies, impersonation, refresh and expiry cleanup.
 */
export function sqliteSessionReader(
  file: DatabaseSync,
  cookieName: string,
  secret: string,
  config: { expiresIn: number; updateAge: number },
  absoluteMs?: number,
  now: () => number = Date.now,
) {
  const refreshWindow = (config.expiresIn - config.updateAge) * 1000;
  const prefix = `${cookieName}=`;
  let statement: StatementSync | undefined;
  return (req: IncomingMessage): DirectSessionAnswer | null | undefined => {
    const cookie = req.headers.cookie;
    if (req.headers.authorization !== undefined || !cookie?.startsWith(prefix) || cookie.includes(';')) return undefined;
    const token = verifySignedSessionCookie(cookie, cookieName, secret);
    if (!token || !/^[a-zA-Z0-9]{32}$/.test(token)) return undefined;
    const digest = hashSessionToken(token);
    let row;
    try {
      statement ??= file.prepare(SQLITE_SESSION_JOIN_SQL);
      row = statement.get(digest);
    } catch {
      // Let the regular adapter handle store errors and older schemas.
      statement = undefined;
      return undefined;
    }
    if (!row || row.s_token !== digest || row.s_userId !== row.u_id || row.s_impersonatedBy !== null) return undefined;
    if (row.u_emailVerified !== 0 && row.u_emailVerified !== 1) return undefined;
    if (row.u_banned !== null && row.u_banned !== 0 && row.u_banned !== 1) return undefined;
    const expiry = instantOf(row.s_expiresAt);
    if (!(expiry - refreshWindow > now())) return undefined;
    return decodeSession(
      {
        ...row,
        u_emailVerified: row.u_emailVerified === 1,
        u_banned: row.u_banned === null ? null : row.u_banned === 1,
      },
      token,
      now,
      absoluteMs,
    );
  };
}

function decodeSession(
  row: Record<string, unknown>,
  token: string,
  now: () => number,
  absoluteMs?: number,
): DirectSessionAnswer | null | undefined {
  const expiresAt = toDate(row.s_expiresAt);
  const sessionCreatedAt = toDate(row.s_createdAt);
  const sessionUpdatedAt = toDate(row.s_updatedAt);
  const userCreatedAt = toDate(row.u_createdAt);
  const userUpdatedAt = toDate(row.u_updatedAt);
  const banExpires = row.u_banExpires === null || row.u_banExpires === undefined ? null : toDate(row.u_banExpires);

  if (
    !expiresAt ||
    !sessionCreatedAt ||
    !sessionUpdatedAt ||
    !userCreatedAt ||
    !userUpdatedAt ||
    banExpires === undefined ||
    typeof row.s_id !== 'string' ||
    typeof row.s_token !== 'string' ||
    typeof row.s_userId !== 'string' ||
    typeof row.u_id !== 'string' ||
    typeof row.u_name !== 'string' ||
    typeof row.u_email !== 'string' ||
    typeof row.u_emailVerified !== 'boolean'
  ) {
    return undefined;
  }

  // Delegate expired sessions to Better Auth so it performs its standard expired-row cleanup.
  if (expiresAt.getTime() <= now()) return undefined;
  // Enforce hard absolute session lifetime from creation regardless of sliding refresh.
  if (absoluteMs !== undefined && sessionCreatedAt.getTime() + absoluteMs <= now()) return null;
  // Reject actively banned accounts immediately rather than returning a valid session.
  const banned = row.u_banned === true || row.u_banned === 1;
  if (banned && (!banExpires || banExpires.getTime() > now())) return null;

  return {
    session: {
      id: row.s_id,
      expiresAt,
      token,
      createdAt: sessionCreatedAt,
      updatedAt: sessionUpdatedAt,
      ipAddress: (row.s_ipAddress as string | null) ?? null,
      userAgent: (row.s_userAgent as string | null) ?? null,
      userId: row.s_userId,
      impersonatedBy: (row.s_impersonatedBy as string | null) ?? null,
    },
    user: {
      id: row.u_id,
      name: row.u_name,
      email: row.u_email,
      emailVerified: row.u_emailVerified,
      image: (row.u_image as string | null) ?? null,
      createdAt: userCreatedAt,
      updatedAt: userUpdatedAt,
      role: (row.u_role as string | null) ?? null,
      banned: (row.u_banned as boolean | null) ?? null,
      banReason: (row.u_banReason as string | null) ?? null,
      banExpires,
    },
  };
}
