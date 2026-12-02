/**
 * Session timeout policy helpers (`auth.session`): validates captured idle and
 * absolute lifetime settings, translates idle windows into Better Auth options,
 * and checks or clamps session expiry against hard absolute ceilings.
 */
import { denyTenant, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { instantOf } from './storeObserver.js';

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
  if (instantOf(session.expiresAt) <= now) return false;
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
