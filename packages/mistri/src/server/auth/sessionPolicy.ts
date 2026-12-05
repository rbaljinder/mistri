/**
 * Session timeout policy helpers (`auth.session`): validates captured idle and
 * absolute lifetime settings, translates idle windows into Better Auth options,
 * and checks or clamps session expiry against hard absolute ceilings.
 */
import { denyTenant, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { isRecord } from '@mistriwork/engine/shared/model.js';
import { SIGN_UP_MODES, type AppSignIn } from '../../shared/appModel.js';
import { EMAIL_DOMAIN, isAuthProvider } from '../../shared/appAuthGrants.js';
import { instantOf } from './storeObserver.js';

const DEFAULT_SESSION_MARK_LIFETIME_MS = 365 * 86_400_000;

interface ResolvedSessionPolicy {
  readonly idleSeconds?: number;
  readonly absoluteMs?: number;
}

/** Validate and narrow a captured `auth.session` object from a sign-in spec. */
export function resolveSessionPolicy(raw: unknown): ResolvedSessionPolicy {
  if (raw === undefined) return {};
  tenantRecord(raw, ['idleSeconds', 'absoluteSeconds']);
  const record = raw as Record<string, unknown>;
  let idleSeconds: number | undefined;
  let absoluteMs: number | undefined;
  if (record.idleSeconds !== undefined) {
    if (typeof record.idleSeconds !== 'number' || !Number.isFinite(record.idleSeconds) || record.idleSeconds <= 0) {
      return denyTenant();
    }
    idleSeconds = record.idleSeconds;
  }
  if (record.absoluteSeconds !== undefined) {
    if (typeof record.absoluteSeconds !== 'number' || !Number.isFinite(record.absoluteSeconds) || record.absoluteSeconds <= 0) {
      return denyTenant();
    }
    absoluteMs = record.absoluteSeconds * 1000;
  }
  return {
    ...(idleSeconds === undefined ? {} : { idleSeconds }),
    ...(absoluteMs === undefined ? {} : { absoluteMs }),
  };
}

/** Better Auth `session` options derived from a sliding idle window, or `{}` when default. */
export function betterAuthSessionConfig(idleSeconds: number | undefined): Record<string, unknown> {
  if (idleSeconds === undefined) return {};
  return { session: { expiresIn: idleSeconds, updateAge: Math.max(60, Math.min(Math.floor(idleSeconds / 4), 86_400)) } };
}

/** True while a session is within both its sliding `expiresAt` and any hard `absoluteMs` ceiling from `createdAt`. */
export function isSessionAlive(
  session: { expiresAt?: unknown; createdAt?: unknown } | undefined,
  absoluteMs: number | undefined,
  now = Date.now(),
): boolean {
  if (!session) return false;
  const expiresAt = instantOf(session.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  if (absoluteMs !== undefined) {
    const created = instantOf(session.createdAt);
    if (!Number.isFinite(created) || created + absoluteMs <= now) return false;
  }
  return true;
}

/** Clamp a session's expiry instant to `createdAt + absoluteMs` when an absolute lifetime is configured. */
export function clampedSessionExpiry(rawExpiresAt: number, createdAt: number, absoluteMs: number | undefined): number {
  return absoluteMs !== undefined && Number.isSafeInteger(createdAt) ? Math.min(rawExpiresAt, createdAt + absoluteMs) : rawExpiresAt;
}

/** Ceiling for auxiliary verification marks (`HOST_PIN`, embed session marks, IdP step-up) that must outlive sliding refreshes. */
export function sessionMarkExpiry(rawExpiresAt: number, createdAt: number, absoluteMs: number | undefined, now = Date.now()): number {
  const base = Number.isSafeInteger(createdAt) ? createdAt : now;
  return Math.max(rawExpiresAt, base + (absoluteMs ?? DEFAULT_SESSION_MARK_LIFETIME_MS));
}

/** True when an account carries an active (non-expired) ban. */
export function isActiveBan(user: { banned?: unknown; banExpires?: unknown }, now = Date.now()): boolean {
  if (user.banned !== true && user.banned !== 1) return false;
  if (user.banExpires === null || user.banExpires === undefined) return true;
  const until = instantOf(user.banExpires);
  return !Number.isSafeInteger(until) || until > now;
}

/** A name that is one plain line: trimmed, short, no control characters. A malformed one is not said at all. */
export function sayableName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name === name.trim() &&
    Buffer.byteLength(name, 'utf8') <= 256 &&
    !/[\p{Cc}\p{Cs}]/u.test(name)
  );
}

/** A captured sign-up, re-read before anything trusts it: one of the two words, or just in time within the App's own providers. */
export function signUpShape(spec: AppSignIn): boolean {
  const signUp: unknown = spec.signUp;
  if (typeof signUp === 'string') return (SIGN_UP_MODES as readonly string[]).includes(signUp);
  if (!isRecord(signUp)) return false;
  const { domains = [], providers = [] } = signUp as { domains?: unknown; providers?: unknown };
  return (
    Array.isArray(domains) &&
    domains.every((domain) => typeof domain === 'string' && EMAIL_DOMAIN.test(domain)) &&
    Array.isArray(providers) &&
    providers.every((provider) => isAuthProvider(provider) && spec.providers.includes(provider))
  );
}
