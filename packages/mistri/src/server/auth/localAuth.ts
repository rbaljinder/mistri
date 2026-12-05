/**
 * Loopback-only zero-sign-in auth runtime for `auth.mode: 'local'`: synthesizes
 * an operator session on loopback sockets without opening an `auth.db` file, and
 * mints a process-local bearer token for `/$mcp` and App API loopback calls.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AppAuthRuntime, Identity, VerifiedSessionInstance } from './auth.js';
import type { StoreObserver } from './storeObserver.js';

type AppAuthSpec = AppAuthRuntime['spec'];

type LocalApiTokenRecord = Readonly<{
  token: string;
  role: string;
  createdAt: number;
  expiresAt: number;
}>;

const localApiTokens = new WeakMap<AppAuthRuntime, LocalApiTokenRecord>();

/** Ephemeral loopback-only API/MCP bearer credential for an App running in `auth.mode: 'local'`. */
export function localApiTokenOf(runtime?: AppAuthRuntime): string | undefined {
  return runtime ? localApiTokens.get(runtime)?.token : undefined;
}

/** Internal record lookup for `nativeTokenObservation.ts` via `nativeFileOwner`. */
export function localApiTokenRecordOf(runtime: AppAuthRuntime): LocalApiTokenRecord | undefined {
  return localApiTokens.get(runtime);
}

/** Build and register the fail-closed loopback-only `AppAuthRuntime` for `auth.mode: 'local'`. */
export function buildLocalAuthRuntime(
  appId: string,
  appPath: string,
  spec: AppAuthSpec,
  listenHost: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  denyTenant: () => never,
  register: (
    runtime: AppAuthRuntime,
    appId: string,
    isClosed: () => boolean,
    observer: StoreObserver,
    signInInstants: WeakMap<VerifiedSessionInstance, number>,
    displayNames: WeakMap<VerifiedSessionInstance, string>,
    stepUps: {
      readonly instants: WeakMap<VerifiedSessionInstance, number | null>;
      readonly providers: WeakMap<VerifiedSessionInstance, string>;
    },
  ) => void,
): AppAuthRuntime {
  const listen = listenHost?.trim().toLowerCase();
  const isLoopbackHost = !listen || listen === '127.0.0.1' || listen === 'localhost' || listen === '::1' || listen === '[::1]';
  if (!isLoopbackHost) {
    throw new Error(
      `${appPath}: auth.mode "local" is loopback-only and refuses to bind to "${listenHost}". ` +
        'Bind to 127.0.0.1/localhost or configure real auth.providers for network deployments.',
    );
  }
  if (environment.NODE_ENV === 'production' && environment.MISTRI_ALLOW_LOCAL_AUTH !== '1') {
    throw new Error(
      `${appPath}: auth.mode "local" is refused when NODE_ENV=production. ` +
        'Configure real auth.providers, or set MISTRI_ALLOW_LOCAL_AUTH=1 for an intentional local-only deployment.',
    );
  }
  const localIdentity: Readonly<Identity> = Object.freeze({
    id: 'local-operator',
    who: 'local@localhost',
    role: spec.defaultRole,
    name: 'Local Operator',
    emailVerified: true as const,
  });
  const isLoopbackSocket = (req: IncomingMessage): boolean => {
    const addr = req.socket?.remoteAddress;
    return !addr || addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  };
  const startedAt = Date.now();
  let localClosed = false;
  const signInInstants = new WeakMap<VerifiedSessionInstance, number>();
  const displayNames = new WeakMap<VerifiedSessionInstance, string>();
  const stepUps = {
    instants: new WeakMap<VerifiedSessionInstance, number | null>(),
    providers: new WeakMap<VerifiedSessionInstance, string>(),
  };
  const makeLocalProof = (): VerifiedSessionInstance => {
    const proof: VerifiedSessionInstance = Object.freeze({
      identity: Object.freeze({ ...localIdentity }),
      sessionId: 'local-session',
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    signInInstants.set(proof, startedAt);
    displayNames.set(proof, localIdentity.name!);
    stepUps.instants.set(proof, startedAt);
    return proof;
  };
  const observer: StoreObserver = {
    synchronous: true,
    lookupAccount(accountId) {
      return accountId === localIdentity.id ? Object.freeze({ accountId }) : null;
    },
    lookupEligibleAccount(accountId) {
      return accountId === localIdentity.id ? Object.freeze({ accountId }) : null;
    },
    lookupEligibleAccountRoles(accountId) {
      return accountId === localIdentity.id ? Object.freeze({ accountId, roles: Object.freeze([spec.defaultRole]) }) : null;
    },
    checkSession(proof) {
      if (localClosed || proof.identity.id !== localIdentity.id) denyTenant();
    },
  };
  const runtime: AppAuthRuntime = {
    spec,
    store: 'local (loopback-only)',
    async handler(req, res) {
      const pathname = (req.url ?? '/').split('?')[0] ?? '/';
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.endsWith('/get-session') && isLoopbackSocket(req)) {
        const payload = JSON.stringify({
          session: {
            id: 'local-session',
            userId: localIdentity.id,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          },
          user: {
            id: localIdentity.id,
            email: localIdentity.who,
            name: localIdentity.name,
            role: localIdentity.role,
            emailVerified: true,
          },
        });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? '' : payload);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'Local auth mode does not serve sign-in routes.' }));
    },
    async session(req) {
      if (localClosed || !isLoopbackSocket(req)) return null;
      return { ...localIdentity };
    },
    async freshSession(req) {
      if (localClosed || !isLoopbackSocket(req)) return null;
      return { ...localIdentity };
    },
    async sessionInstance(req) {
      if (localClosed || !isLoopbackSocket(req)) return null;
      return makeLocalProof();
    },
    close() {
      localClosed = true;
    },
  };
  const localCreatedAt = Date.now();
  localApiTokens.set(
    runtime,
    Object.freeze({
      token: `mistri_local_${randomBytes(24).toString('base64url')}`,
      role: spec.defaultRole,
      createdAt: localCreatedAt,
      expiresAt: localCreatedAt + 365 * 24 * 60 * 60 * 1000,
    }),
  );
  register(runtime, appId, () => localClosed, observer, signInInstants, displayNames, stepUps);
  return runtime;
}
