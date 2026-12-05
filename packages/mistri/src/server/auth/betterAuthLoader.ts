/**
 * Better Auth module loader and deterministic session-cookie naming, extracted
 * from `auth.ts` so standard PostgreSQL deployments can defer loading the ~790 KB
 * `betterAuthCore.mjs` graph and `betterAuth()` runtime until a Better Auth route
 * or method is actually invoked.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { AccountProfileApi } from './accountProfile.js';
import type { AuditTransactions } from './accountAudit.js';
import type { Jose } from './identityProviders.js';
import type { signInLockoutPlugin } from './signInLockout.js';
import { loadBundledBetterAuth } from './betterAuthBundle.js';

/** The slice of Better Auth's instance auth.ts calls. */
export interface AuthLike {
  $context: Promise<{ adapter: unknown }>;
  handler: (request: Request) => Promise<Response>;
  api: Omit<AccountProfileApi, 'getSession'> & {
    getSession: (a: { headers: Headers; query?: { disableCookieCache: true; disableRefresh: true } }) => Promise<{
      user?: Record<string, unknown>;
      session?: { id: string; userId: string; expiresAt: Date; createdAt?: unknown; impersonatedBy?: unknown };
    } | null>;
    createUser: (a: { body: Record<string, unknown> }) => Promise<unknown>;
  };
}

export interface LoadedBetterAuthModules {
  readonly load: (name: string) => Promise<Record<string, unknown>>;
  readonly betterAuth: (o: Record<string, unknown>) => AuthLike;
  readonly toNodeHandler: (a: AuthLike) => (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly fromNodeHeaders: (h: IncomingMessage['headers']) => Headers;
  readonly admin: (o: Record<string, unknown>) => unknown;
  readonly createAuthMiddleware: Parameters<typeof signInLockoutPlugin>[0]['createAuthMiddleware'];
  readonly transactions: AuditTransactions & { tryGetCurrentAuthEndpointContext(): object | undefined };
  readonly jose: Jose;
  readonly APIError: new (status: string, body: { code: string; message: string }) => Error;
}

/** Deterministic Better Auth session-token cookie name matching `better-auth/cookies`. */
export function sessionCookieName(baseURL: string, appId: string): string {
  const prefix = baseURL.startsWith('https://') ? '__Secure-' : '';
  return `${prefix}mistri-${appId.replace(/[^A-Za-z0-9_-]/g, '-')}.session_token`;
}

export async function loadBetterAuthModules(at: string, hasExternalAuthPlugins: boolean): Promise<LoadedBetterAuthModules> {
  const bundledAuth = hasExternalAuthPlugins ? undefined : await loadBundledBetterAuth();
  const load = async (name: string): Promise<Record<string, unknown>> => {
    if (bundledAuth && Object.hasOwn(bundledAuth.modules, name)) return bundledAuth.modules[name]!;
    try {
      return (await import(name)) as Record<string, unknown>;
    } catch {
      throw new Error(`${at}: "auth" needs the better-auth package. Install it with: npm install better-auth`);
    }
  };
  const [{ betterAuth }, { toNodeHandler, fromNodeHeaders }, { admin }, { createAuthMiddleware }, { transactions, jose, APIError }] =
    bundledAuth
      ? [
          bundledAuth.modules['better-auth'] as { betterAuth: (o: Record<string, unknown>) => AuthLike },
          bundledAuth.modules['better-auth/node'] as {
            toNodeHandler: (a: AuthLike) => (req: IncomingMessage, res: ServerResponse) => Promise<void>;
            fromNodeHeaders: (h: IncomingMessage['headers']) => Headers;
          },
          bundledAuth.modules['better-auth/plugins/admin'] as { admin: (o: Record<string, unknown>) => unknown },
          bundledAuth.modules['better-auth/api'] as {
            createAuthMiddleware: Parameters<typeof signInLockoutPlugin>[0]['createAuthMiddleware'];
          },
          {
            transactions: bundledAuth.transactions as AuditTransactions & { tryGetCurrentAuthEndpointContext(): object | undefined },
            jose: bundledAuth.jose as Jose,
            APIError: bundledAuth.APIError,
          },
        ]
      : await Promise.all([
          load('better-auth') as Promise<{ betterAuth: (o: Record<string, unknown>) => AuthLike }>,
          load('better-auth/node') as Promise<{
            toNodeHandler: (a: AuthLike) => (req: IncomingMessage, res: ServerResponse) => Promise<void>;
            fromNodeHeaders: (h: IncomingMessage['headers']) => Headers;
          }>,
          load('better-auth/plugins/admin') as Promise<{ admin: (o: Record<string, unknown>) => unknown }>,
          load('better-auth/api') as Promise<{
            createAuthMiddleware: Parameters<typeof signInLockoutPlugin>[0]['createAuthMiddleware'];
          }>,
          (async () => {
            try {
              const fromBetterAuth = createRequire(import.meta.resolve('better-auth'));
              const beside = async (name: string) =>
                (await import(pathToFileURL(fromBetterAuth.resolve(name)).href)) as Record<string, unknown>;
              const [txMod, joseMod, errorMod] = await Promise.all([
                beside('@better-auth/core/context'),
                beside('jose'),
                beside('@better-auth/core/error'),
              ]);
              return {
                transactions: txMod as unknown as AuditTransactions & {
                  tryGetCurrentAuthEndpointContext(): object | undefined;
                },
                jose: joseMod as unknown as Jose,
                APIError: errorMod.APIError as new (status: string, body: { code: string; message: string }) => Error,
              };
            } catch {
              throw new Error(`${at}: "auth" needs the better-auth package. Install it with: npm install better-auth`);
            }
          })(),
        ]);
  return { load, betterAuth, toNodeHandler, fromNodeHeaders, admin, createAuthMiddleware, transactions, jose, APIError };
}
