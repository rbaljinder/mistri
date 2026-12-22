/**
 * Option validation, runtime capture, and outer platform-route attachment for
 * `tenantAuthenticatedHttp.ts`: validates the dedicated tenant host's startup
 * options, freezes its immutable metadata and network bindings, and wires
 * probes, embed boot, OAuth discovery, mount stripping, and dev observer
 * routes around the tenant listener.
 */
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_SHUTDOWN_TIMINGS } from '@mistriwork/engine/server/cli/args.js';
import { applyServerTimeouts } from '@mistriwork/engine/server/serverTimeouts.js';
import { platformRequests, routedPath, servedApp } from '@mistriwork/engine/server/http/traceRequest.js';
import { routeAddress } from '@mistriwork/engine/server/http/serverCore.js';
import { arrivedUrls } from '@mistriwork/engine/server/http/context.js';
import type { AddressMount } from '@mistriwork/engine/shared/mount.js';
import { probe } from '@mistriwork/engine/server/http/probes.js';
import { SOURCE_CLIENT } from '@mistriwork/engine/server/devclient.js';
import { captureTenantData, denyTenant, tenantIdentifier, tenantOptions, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import type { Bound, ProxyRange } from '@mistriwork/engine/server/http/trust.js';
import { timeRequests } from '@mistriwork/engine/adapters/telemetry/serverTiming.js';
import { signInOf } from '../../shared/app.js';
import { LOADED_APP_KEYS, type LoadedApp } from '../app/apps.js';
import { captureAppAuthRuntime, signInInfo, type AppAuthRuntime } from '../auth/auth.js';
import { answerOAuthWellKnown } from '../auth/oauthResource.js';
import { claimsApiNamespace } from '../api/apiHttpAdmission.js';
import { captureCompiledComponents } from '../app/componentCapture.js';
import { challengesOf, namedChallenge } from '../commands/challenges.js';
import { embedBoot } from '../embed/boot.js';
import type { TestControl } from '../http/testControl.js';
import { observerRoute } from '../observe/mount.js';
import type { createTenantCustomDomainHostBridge } from './tenantCustomDomains.js';
import type { TenantEnrollmentOptions } from './tenantEnrollment.js';
import { tenantHttpBinding } from './tenantHttp.js';
import { startTenantWarmup } from './tenantWarmup.js';
import { pausedTenantWriters } from './tenantWriterHealth.js';
import type { TenantAuthenticatedHttpOptions } from './tenantAuthHttpHelpers.js';

type CustomDomainBridge = Awaited<ReturnType<typeof createTenantCustomDomainHostBridge>>;

const AUTH_HTTP_OPTION_KEYS = [
  'loaded',
  'auth',
  'enrollment',
  'bound',
  'browser',
  'api',
  'mount',
  'sourceClient',
  'registry',
  'publicURL',
  'hosts',
  'primaryHost',
  'hostIntent',
  'platformHost',
  'suiteBase',
  'domains',
  'testControl',
  'trustedProxies',
  'shutdown',
  'jobsMode',
  'acceptHost',
  'webhooks',
  'quotas',
  'quotaCache',
  'quotaMeter',
  'usedStorageBytes',
  'billing',
  'customDomains',
  'usage',
  'auditLog',
  'sso',
  'export',
  'knowledge',
] as const;

/** Validate and freeze startup options for {@link createTenantAuthenticatedHttpServer}. */
export function parseTenantAuthenticatedOptions(
  options: TenantAuthenticatedHttpOptions,
  getCustomDomainBridge: () => CustomDomainBridge | undefined,
) {
  const raw = tenantOptions(options, AUTH_HTTP_OPTION_KEYS);
  if (raw.jobsMode !== undefined && raw.jobsMode !== 'auto' && raw.jobsMode !== 'manual' && raw.jobsMode !== 'disabled')
    return denyTenant();
  const jobsMode = raw.jobsMode as 'auto' | 'manual' | 'disabled' | undefined;
  if (raw.acceptHost !== undefined && typeof raw.acceptHost !== 'function') return denyTenant();
  const acceptHost = raw.acceptHost as ((req: IncomingMessage) => boolean) | undefined;
  let shutdown = DEFAULT_SHUTDOWN_TIMINGS as { readonly drainMs: number; readonly graceMs: number };
  if (raw.shutdown !== undefined) {
    const timings = tenantOptions(raw.shutdown, ['drainMs', 'graceMs']);
    if (
      typeof timings.drainMs !== 'number' ||
      !Number.isFinite(timings.drainMs) ||
      timings.drainMs < 0 ||
      typeof timings.graceMs !== 'number' ||
      !Number.isFinite(timings.graceMs) ||
      timings.graceMs <= 0
    )
      return denyTenant();
    shutdown = Object.freeze({ drainMs: timings.drainMs, graceMs: timings.graceMs });
  }
  if (raw.trustedProxies !== undefined && !Array.isArray(raw.trustedProxies)) return denyTenant();
  if (Object.hasOwn(raw, 'testControl') && typeof (raw.testControl as TestControl | undefined)?.handle !== 'function') return denyTenant();
  const testControl = raw.testControl as TestControl | undefined;
  if (Object.hasOwn(raw, 'browser') && raw.browser !== true) return denyTenant();
  if (Object.hasOwn(raw, 'sourceClient') && raw.sourceClient !== false) return denyTenant();
  const browser = raw.browser === true;
  const sourceClient = browser && SOURCE_CLIENT && raw.sourceClient !== false;
  // `build` is admitted because a tenant App served from a `mistri build`
  // output carries it (apps.ts) — production is exactly the case a tenant
  // App is built for, and leaving it off this list refused every built
  // tenant deployment with a message that named nothing. `components` is
  // the App's compiled custom components (appComponents.ts): code served
  // to a signed-in reader, never a row.
  // Handlers belong to enrollment, not to the browser/auth metadata snapshot.
  const metadata = tenantOptions(raw.loaded, LOADED_APP_KEYS);
  /* A page's loaders are code beside the commands, so they are not data to capture: they are handed to the
     data server as they are, which holds each one by its own check (tenantHttp.ts capturedLoaders). */
  const pageLoaders = metadata.loaders;
  /* Custom routes/webhooks (`routes/*.route.ts`) and scoped `middleware.ts`, validated at load time. */
  const appRoutes = metadata.routes as LoadedApp['routes'];
  const publicRoutes = appRoutes?.filter((entry) => entry.route.kind === 'route' && entry.route.auth === 'public');
  const appMiddleware = metadata.middleware as LoadedApp['middleware'];
  /* The App's human checks are code too: held apart, each one defineChallenges made, and the one `auth.challenge`
     names asked by every tenant's public doors (tenantPublicHttp.ts). One check for the App — its secret is the
     deployment's, in the verifier — never a tenant's, and never in anything a tenant or a visitor is sent. */
  const challenges = metadata.challenges === undefined ? undefined : challengesOf({ challenges: metadata.challenges }, 'commands');
  const compiledComponents = captureCompiledComponents(metadata.components);
  const capturedLoaded = captureTenantData({
    ...metadata,
    commands: undefined,
    loaders: undefined,
    challenges: undefined,
    routes: undefined,
    middleware: undefined,
    components: undefined,
  }) as unknown as LoadedApp;
  const loaded: LoadedApp = compiledComponents ? Object.freeze({ ...capturedLoaded, components: compiledComponents }) : capturedLoaded;
  tenantIdentifier(loaded.path, 32768);
  tenantRecord(loaded.app);
  const challenge = namedChallenge(loaded.app.auth?.challenge, challenges, loaded.path);
  if (!Array.isArray(loaded.pages)) return denyTenant();
  const auth = captureAppAuthRuntime(raw.auth as AppAuthRuntime);
  if (loaded.app.id !== auth.appId || !isDeepStrictEqual(signInOf(loaded.app.auth), signInOf(auth.spec))) return denyTenant();
  const originalBinding = tenantHttpBinding(raw.bound);
  const baseBound = originalBinding();
  const allowsWithCustomDomains = (host: string) =>
    Boolean(originalBinding().allowsHost?.(host)) || Boolean(getCustomDomainBridge()?.allowsHost(host));
  const dataBound: Bound = { ...baseBound, allowsHost: allowsWithCustomDomains };
  /* The public doors' boundary: the host's, with the proxies whose forwarded address names a visitor, as the App API's
     is given its own (`api.trustedProxies`); the tenant binding itself takes none. */
  const publicBound: Bound = {
    ...baseBound,
    allowsHost: allowsWithCustomDomains,
    ...((raw.trustedProxies as readonly ProxyRange[] | undefined)?.length
      ? { trustedProxies: captureTenantData(raw.trustedProxies) as readonly ProxyRange[] }
      : {}),
  };
  const binding = (): Bound => {
    const live = originalBinding();
    if (dataBound.port !== live.port) dataBound.port = live.port;
    if (publicBound.port !== live.port) publicBound.port = live.port;
    return Object.freeze({ ...live, allowsHost: allowsWithCustomDomains });
  };
  // `platformSources` travels with the source it belongs to: an App that
  // declares one is refused without it (tenantEnrollment's capture).
  const input = tenantOptions(raw.enrollment, [
    'policy',
    'source',
    'platformSources',
    'deployment',
    'roles',
    'maxLifetimeMs',
    'commands',
    'jobs',
    'now',
    'supportAuditKey',
  ]) as unknown as Omit<TenantEnrollmentOptions<IncomingMessage>, 'app' | 'pages' | 'verifySession'>;
  auth.assertCurrent();
  const signIn = captureTenantData(signInInfo(raw.auth as AppAuthRuntime, loaded.app.name));
  return {
    raw,
    jobsMode,
    acceptHost,
    shutdown,
    testControl,
    browser,
    sourceClient,
    pageLoaders,
    appRoutes,
    publicRoutes,
    appMiddleware,
    loaded,
    challenge,
    auth,
    dataBound,
    publicBound,
    binding,
    input,
    signIn,
  };
}

/** Attach outer platform probes, warmup, mount routing, embed boot, server timing, and timeouts. */
export function attachTenantAuthPlatformRoutes(args: {
  server: Server;
  reader: Parameters<typeof startTenantWarmup>[0];
  appId: string;
  rawAuth: unknown;
  embedOrigins: ReadonlySet<string> | undefined;
  mount: AddressMount;
  hasApi: boolean;
  apiBase: string;
  acceptHost?: (req: IncomingMessage) => boolean;
  customDomainBridge?: CustomDomainBridge;
  separateApiReq: WeakSet<IncomingMessage>;
  insidePaths: WeakMap<IncomingMessage, string>;
  isUnavailable: () => boolean;
}): { stop(): void } {
  /* Warm the shared connection pool and catalog attestation on boot (bounded so /readyz stays O(1) at 1,000+ tenants). */
  const warmup = startTenantWarmup(args.reader, { maxTenants: 8 });
  platformRequests(args.server, (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return false;
    }
    args.acceptHost?.(req);
    args.customDomainBridge?.acceptSync(req);
    /* The OAuth documents a client discovers the API's authorization server by (auth/oauthResource.ts), read
       before the base path as the App server reads them (http/server.ts). Only where the API is served. */
    if (args.hasApi && answerOAuthWellKnown(args.rawAuth, req, res, url.pathname)) {
      routedPath(req, url.pathname);
      return true;
    }
    if (args.hasApi && args.apiBase !== args.mount.base) {
      const stripped = args.apiBase
        ? url.pathname === args.apiBase || url.pathname.startsWith(`${args.apiBase}/`)
          ? url.pathname.slice(args.apiBase.length) || '/'
          : undefined
        : url.pathname;
      if (stripped !== undefined && claimsApiNamespace(stripped)) {
        if (args.apiBase) {
          arrivedUrls.set(req, req.url ?? '/');
          const rawUrl = req.url ?? '/';
          req.url = rawUrl.startsWith(args.apiBase) ? rawUrl.slice(args.apiBase.length) || '/' : stripped + url.search;
        }
        args.separateApiReq.add(req);
        routedPath(req, stripped);
        servedApp(req, args.appId);
        return false;
      }
    }
    if (!routeAddress(req, res, url, args.mount)) {
      routedPath(req, undefined);
      return true;
    }
    routedPath(req, url.pathname);
    servedApp(req, args.appId);
    args.insidePaths.set(req, url.pathname);
    /* Bare whatever it is asked: the tenant host carries no first answers, and its shell asks for itself. */
    return (
      probe(req, res, url.pathname, () => (args.isUnavailable() || pausedTenantWriters().length > 0 ? false : warmup.answer())) ||
      embedBoot(req, res, url.pathname, { origins: args.embedOrigins }) ||
      observerRoute(req, res, url, args.mount)
    );
  });
  /* Outermost, so a request's timing covers every listener above (serverTiming.ts); nothing when off. */
  const { server } = args;
  timeRequests(server);
  applyServerTimeouts(server);
  return { stop: () => warmup.stop() };
}
