/**
 * `@mistriwork/mistri/react/headless`: a front end that draws everything itself and uses mistri as its back end.
 *
 *   <Provider endpoint="/api/mistri" app="compass" surface="leads">
 *     <Leads />   // useRows('leads'), useCommand('qualify'), … with the front end's own elements
 *   </Provider>
 *
 * It asks the boot for the surface as this reader may use it, then provides the surface as the page frame the hooks
 * hold a component to (its declared reads and commands) and the host they read through (./host.ts), which names the
 * surface on every request so the server can refuse anything outside it. It draws nothing of mistri's: no shell, no
 * stylesheet, no chrome — only the front end's own children. Its own entry, apart from `@mistriwork/mistri/react`, so
 * the embedding Provider stays as small as it was and this one carries the hooks with no lazy step.
 */
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery, type DehydratedState } from '@tanstack/react-query';
import { UiHostContext, UiPageContext, useUiHost, type UiHost, type UiPageFrame } from '../client/components/sdk/context.js';
import { EMBED_BOOT_PATH, embedRefusal, type EmbedBoot, type EmbedSurface } from '../shared/embedProtocol.js';
import { embedHost } from './host.js';
import { crossOrigin, startSession, type Auth, type EmbedSession } from './session.js';
import { browserNavigator, type Navigator } from './navigator.js';

export {
  useAction,
  useAnalytics,
  useBreakdown,
  useCommand,
  useFlags,
  useForm,
  useGranted,
  useHref,
  useRecord,
  useRows,
  useRows as useInfiniteRows,
  useViewer,
} from '../client/components/sdk/hooks.js';
export { useOptions } from '../client/components/sdk/options.js';
export type { Auth } from './session.js';
export type { Navigator } from './navigator.js';
export type { DehydratedState } from '@tanstack/react-query';

/** Run the headless surface's declared loader (`defineSurface({ loader })`) through the active QueryClient. */
export function useLoader(name: string, options: { enabled?: boolean } = {}) {
  const host = useUiHost();
  const frame = useContext(UiPageContext);
  if (!frame) throw new Error('useLoader must be used inside a headless <Provider>.');
  if (!(frame.loaders ?? []).includes(name)) {
    throw new Error(`The surface "${frame.label}" does not declare loader "${name}".`);
  }
  const result = useQuery({
    queryKey: ['mistri-page', 'load', ...host.scope, frame.view, name, {}] as const,
    queryFn: async ({ signal }) => (await host.load(frame.view, {}, name, signal)) ?? null,
    enabled: options.enabled ?? true,
  });
  return { ...result, isStale: result.isRefetchError, refreshError: result.isRefetchError ? result.error : null };
}

/** Lightweight locale-aware value formatters for headless front ends using native `Intl` (zero kit runtime overhead). */
export function useFormat() {
  const host = useUiHost();
  const locale = host.deployment().locale ?? undefined;
  return useMemo(
    () => ({
      number: (value: number | string, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, options).format(Number(value)),
      money: (value: number | string, currency = 'USD') =>
        new Intl.NumberFormat(locale, { style: 'currency', currency }).format(Number(value)),
      percent: (value: number) => new Intl.NumberFormat(locale, { style: 'percent' }).format(value),
      date: (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value)),
      dateTime: (value: string, options?: { timezone?: string; style?: 'short' }) =>
        new Intl.DateTimeFormat(locale, {
          dateStyle: options?.style === 'short' ? 'short' : 'medium',
          timeStyle: 'short',
          ...(options?.timezone ? { timeZone: options.timezone } : {}),
        }).format(new Date(value)),
    }),
    [locale],
  );
}

export interface HeadlessProviderProps {
  /** Where the mistri handler answers: this page's origin (`/api/mistri`) or another one. */
  endpoint: string;
  /** `'cookie'` (the default): the page already carries mistri's session. Or exchange the host's own sign-in. */
  auth?: Auth;
  /** The App the surface belongs to. */
  app: string;
  /** The surface's key (`defineSurface`): every read and command the children use is one it declares. */
  surface: string;
  /** Where the front end's own pages live, for `useHref`; the front end keeps its own addresses. */
  basePath?: string;
  /** The front end's router, when a hook moves to another address; the window's history otherwise. */
  navigator?: Navigator;
  /** Optional caller-owned TanStack QueryClient for sharing cache or SSR hydration (e.g. Next.js / React Router). */
  queryClient?: QueryClient;
  /** Optional dehydrated TanStack Query state hydrated into the active QueryClient on mount. */
  dehydratedState?: DehydratedState;
  /** Optional pre-booted surface snapshot for synchronous SSR rendering before client session boot completes. */
  initialSurface?: EmbedSurface;
  /** Drawn until the surface is open, and while no one is signed in. */
  fallback?: ReactNode;
  /** The package's version, to check the server's protocol against; none under a test or a source server. */
  version?: string;
  children?: ReactNode;
}

/**
 * The surface as a free-form page's frame: a hook may name a resource as the surface declared it, or by its name or
 * table in the reader's catalog, and run the commands it runs. It keeps no address: the front end keeps its own.
 */
export function surfaceFrame(surface: EmbedSurface): UiPageFrame {
  return {
    view: surface.key,
    label: surface.label,
    reads: [...new Set([...surface.declared, ...surface.reads.flatMap((read) => [read.name, read.id])])],
    commands: surface.commands.map((command) => command.id),
    actions: [],
    params: [],
    ...(surface.loader ? { loader: surface.key, loaders: [surface.key] } : {}),
    get: () => undefined,
    set: () => {},
  };
}

/** The boot, asked for the surface: undefined signed out; the server's sentence when it refuses the surface. */
async function bootSurface(
  endpoint: string,
  session: Pick<EmbedSession, 'authorization'>,
  app: string,
  key: string,
  version: string | undefined,
): Promise<EmbedSurface | undefined> {
  const authorization = session.authorization();
  const reply = await fetch(`${endpoint}${EMBED_BOOT_PATH}?${new URLSearchParams({ app, surface: key })}`, {
    credentials: crossOrigin(endpoint) ? 'omit' : 'same-origin',
    ...(authorization ? { headers: { authorization } } : {}),
  });
  const answer = (await reply.json().catch(() => null)) as (EmbedBoot & { error?: string }) | null;
  if (version) {
    const refused = embedRefusal(version, answer);
    if (refused) throw new Error(refused);
  }
  if (!reply.ok) throw new Error(answer?.error ?? `The surface "${key}" could not be opened (${reply.status}).`);
  return answer?.signedIn && answer.surface ? answer.surface : undefined;
}

/** The version this package was built from; under a test or a source server, no build said one. */
const VERSION = typeof __MISTRI_VERSION__ === 'string' ? __MISTRI_VERSION__ : undefined;

const noopNavigator = (pathname: string): Navigator => ({
  current: () => ({ pathname, search: '', state: null }),
  push() {},
  replace() {},
  listen: () => () => {},
});

/** The surface, its reads and its commands, for every hook inside it; nothing of mistri's is drawn. */
export function Provider({
  endpoint,
  auth,
  app,
  surface: key,
  basePath,
  navigator,
  queryClient: externalClient,
  dehydratedState,
  initialSurface,
  version = VERSION,
  fallback,
  children,
}: HeadlessProviderProps) {
  const base = endpoint.replace(/\/+$/, '');
  const authKey = !auth || auth === 'cookie' ? 'cookie' : auth;
  /* Own QueryClient unless the host hands in one to share cache or SSR hydration. */
  const [ownedClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));
  const client = externalClient ?? ownedClient;
  const hydratedRef = useRef<DehydratedState | undefined>(undefined);
  if (dehydratedState && hydratedRef.current !== dehydratedState) {
    for (const q of dehydratedState.queries ?? []) {
      if (q.state?.data !== undefined) {
        client.setQueryData(q.queryKey, q.state.data, q.state.dataUpdatedAt ? { updatedAt: q.state.dataUpdatedAt } : undefined);
      }
    }
    hydratedRef.current = dehydratedState;
  }
  const [opened, setOpened] = useState<{ surface: EmbedSurface; host: UiHost } | null>(() =>
    initialSurface
      ? {
          surface: initialSurface,
          host: embedHost({
            surface: initialSurface,
            endpoint: base,
            authorization: () => undefined,
            navigator: navigator ?? noopNavigator(basePath ?? '/'),
            basePath,
            queryClient: client,
          }),
        }
      : null,
  );
  useEffect(() => {
    if (!app || !key) return;
    let gone = false;
    if (!initialSurface) setOpened(null);
    if (!externalClient && !dehydratedState) client.clear();
    const session = startSession(
      base,
      authKey === 'cookie'
        ? 'cookie'
        : {
            assertion: () => authKey.assertion(),
            onUnauthenticated: () => {
              if (!externalClient) client.clear();
              if (!gone) setOpened(null);
              authKey.onUnauthenticated?.();
            },
          },
    );
    session.ready
      .then(async () => {
        if (gone) return;
        const found = await bootSurface(base, session, app, key, version);
        if (gone) return;
        if (!found) {
          console.error(`@mistriwork/mistri/react/headless: the surface "${key}" needs a signed-in person; drawing the fallback.`);
          if (initialSurface) setOpened(null);
          return;
        }
        if (!externalClient && !dehydratedState) client.clear();
        /* The host reads the session's bearer on every request, so a refreshed one is used as it arrives. The window's
           history is read here, on the client, never while the server renders. */
        const moves = navigator ?? browserNavigator();
        setOpened({
          surface: found,
          host: embedHost({
            surface: found,
            endpoint: base,
            authorization: session.authorization,
            navigator: moves,
            basePath,
            queryClient: client,
          }),
        });
      })
      .catch((error: unknown) => {
        if (!gone) console.error(`@mistriwork/mistri/react/headless: ${error instanceof Error ? error.message : String(error)}`);
      });
    return () => {
      gone = true;
      session.close();
      if (!externalClient) client.clear();
    };
  }, [base, authKey, app, key, basePath, navigator, version, client, externalClient, dehydratedState, initialSurface]);
  const frame = useMemo(() => (opened ? surfaceFrame(opened.surface) : null), [opened]);
  if (!app || !key)
    throw new Error(
      '<Provider> from @mistriwork/mistri/react/headless names the App and the surface its children use: app="…" surface="…".',
    );
  if (!opened || !frame) return <>{fallback ?? null}</>;
  return (
    <QueryClientProvider client={client}>
      <UiHostContext.Provider value={opened.host}>
        <UiPageContext.Provider value={frame}>{children}</UiPageContext.Provider>
      </UiHostContext.Provider>
    </QueryClientProvider>
  );
}
