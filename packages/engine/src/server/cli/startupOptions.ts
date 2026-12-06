/**
 * The API modes' own flags, checked before anything is read or loaded.
 *
 * Kept apart from the modes themselves (`api-read-startup-options.ts`,
 * `appMcpMode.ts`) because `main` asks these questions on every start, and
 * the modes import the auth store, the API owners and the tenant host: a
 * check that lived beside them made `--help` and `--mcp` load all of that to
 * learn that no API flag was given. This module imports nothing but types.
 */
import type { Options } from './args.js';
import { product } from '../product.js';
import type { ProxyRange } from '../http/trust.js';

export const APP_MCP_TOKEN_VARIABLE = 'MISTRI_API_TOKEN';

/** Startup options for an App that declares `api` in its DSL: wire integer format,
 * per-token arrival budget, and whether the listener reaches beyond loopback. */
export function apiReadStartupOptions(opts: Options, api?: Readonly<{ integers: 'decimal-string' | 'number'; requestsPerMinute: number }>) {
  if (!api) return undefined;
  if (
    !['decimal-string', 'number'].includes(api.integers) ||
    !Number.isInteger(api.requestsPerMinute) ||
    api.requestsPerMinute < 1 ||
    api.requestsPerMinute > 1000000
  ) {
    throw new Error('api requires explicit integers ("decimal-string" or "number") and requestsPerMinute (1–1000000).');
  }
  // A client address read from an arbitrary header could be anyone's: the
  // per-address budget trusts only X-Forwarded-For from a --trust-proxy peer.
  if (opts.authProxyHeader) throw new Error('An App API cannot be served with --auth-proxy-header.');
  /* Listening beyond loopback — another interface, a name other than this
     machine's, or behind a proxy — is the operator's half of the network
     opt-in; the App's `api.network: true` is the other, checked once the App
     is loaded (assertApiReadStartupComposition). Loopback names in
     `allowedHosts` (such as `localhost:3000` or `[::1]:4111`) do not widen
     exposure beyond loopback. */
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1']);
  const isLoopbackAllowedHost = (entry: string): boolean => {
    const trimmed = entry.trim().toLowerCase();
    if (loopbackHosts.has(trimmed)) return true;
    if (trimmed.startsWith('[')) {
      const end = trimmed.indexOf(']');
      if (end < 0) return false;
      const host = trimmed.slice(1, end);
      const rest = trimmed.slice(end + 1);
      return loopbackHosts.has(host) && (rest === '' || /^:\d{1,5}$/.test(rest));
    }
    return loopbackHosts.has(trimmed.replace(/:\d{1,5}$/, ''));
  };
  const network =
    !loopbackHosts.has(opts.host.toLowerCase()) ||
    opts.allowedHosts.some((entry) => !isLoopbackAllowedHost(entry)) ||
    opts.trustProxy.length > 0 ||
    opts.trustProxyHops !== undefined ||
    opts.trustProxyCloudflare ||
    (opts.trustedProxies?.length ?? 0) > 0;
  return Object.freeze({
    integers: api.integers,
    requestsPerMinute: api.requestsPerMinute,
    ...(network ? { network: true as const } : {}),
  });
}

/** The startup line for a served App API: where it answers, to whom, and at
 * what rate — said where the operator is looking, so a network exposure is
 * never a surprise. */
export function apiServingLine(
  app: Readonly<{ name: string; id: string; api?: Readonly<{ version: number; explorer?: true }> }>,
  api: Readonly<{ requestsPerMinute: number; network?: true }>,
  tenant = false,
  apiBasePath = '',
): string {
  const prefix = apiBasePath.replace(/\/+$/, '');
  const at = `${prefix}/api/apps/${app.id}/v${app.api?.version ?? 1}`;
  const extras = [`MCP at ${at}/$mcp`, ...(app.api?.explorer ? [`Explorer at ${at}/$docs`] : [])].join(', ');
  return (
    `${product()}: "${app.name}" API at ${at} (${extras}) ` +
    (api.network ? 'beyond loopback' : 'on loopback') +
    `: scoped bearer tokens only${tenant ? ', each bound to one membership' : ''}; ` +
    `${api.requestsPerMinute} requests a minute per token, counted in this process` +
    (api.network ? '. Terminate TLS in front of it.' : '.')
  );
}

/**
 * What a listener beyond loopback exposes, said once it listens. The Workbench, or an App that signs no one in,
 * reads the database for whoever reaches the port; an App that signs people in reads for a signed-out visitor only
 * what its `auth.public` opens, so the warning that "anyone can read the database" was not true of it (OP8).
 * Behind `--auth-proxy-header` a request from beyond loopback must carry the proxy's identity, so nobody is read for
 * without one and the warning would be false; without it, the warning names the three ways out, because the Docker
 * image binds 0.0.0.0 by default and the person who started it never typed a host (SSRF-4).
 */
export function exposureLines(
  host: string,
  apps: ReadonlyArray<Readonly<{ name: string; auth?: Readonly<{ public?: Readonly<{ read: readonly string[] }> }> }>>,
  authProxyHeader?: string,
): string[] {
  if (/^(localhost|127\.0\.0\.1|::1)$/i.test(host)) return [];
  if (authProxyHeader) return [];
  const way = 'Bind --host 127.0.0.1, put it behind a proxy that signs people in (--auth-proxy-header)';
  /* No App is served (the database browser, or a Workbench): there is no App sign-in to give. */
  if (!apps.length)
    return [`Warning: bound to ${host}, beyond loopback, with no sign-in. Anyone who can reach this port can read the database. ${way}.`];
  const remedy = `${way}, or give the App sign-in.`;
  return apps.map((app) =>
    !app.auth
      ? `Warning: bound to ${host}, beyond loopback, and "${app.name}" signs no one in: anyone who can reach this port reads what it shows. ${remedy}`
      : app.auth.public?.read.length
        ? `${product()}: bound beyond loopback; "${app.name}" signs people in, and a signed-out visitor reads only what auth.public opens (${app.auth.public.read.join(', ')}) and its public forms show.`
        : `${product()}: bound beyond loopback; "${app.name}" signs people in, and a signed-out visitor reads nothing but what its public forms show.`,
  );
}

/**
 * Who may set `--auth-proxy-header`, said once it listens: loopback and the `--auth-proxy-from` peers, nobody else
 * (`identityFor`); `--trust-proxy` is a different question (which client) and never answers this one. A server beyond
 * loopback with no peer listed believes the header only from this machine, so a proxy on another one has every request
 * refused; that is said at start rather than learned from the first refusal. A range wider than one host is warned
 * about, not refused: it is sometimes the only address a proxy has, but every peer in it can then name the person.
 */
export function proxyIdentityLines(host: string, header: string | undefined, from: readonly ProxyRange[] = []): string[] {
  if (!header) return [];
  const source = from.length ? `loopback and ${from.map((range) => range.text).join(', ')}` : 'loopback only';
  const lines = [`${product()}: trusting ${header} for who is asking, from ${source}; a request from anywhere else is refused`];
  if (!from.length && !/^(localhost|127\.0\.0\.1|::1)$/i.test(host))
    lines.push(
      `Warning: bound to ${host} with --auth-proxy-header and no --auth-proxy-from: a proxy on another machine is refused on every request. Name its address with --auth-proxy-from.`,
    );
  /* IPv4 is held mapped (parseTrustedProxies), so /32 is 128 and a single host is 128 in both families.
     This module imports types only, so the test is here rather than a helper in trust.ts. */
  const wide = from.filter((range) => range.prefix < 128);
  if (wide.length)
    lines.push(
      `Warning: --auth-proxy-from ${wide.map((range) => range.text).join(', ')} is wider than one host: every peer in it can assert who is signed in through ${header}. Name the proxy's own address.`,
    );
  return lines;
}

/** `--app-mcp`'s own flags. */
export function appMcpStartupOptions(opts: Options) {
  if (!opts.appMcp) return undefined;
  if (
    opts.mcp ||
    opts.export !== undefined ||
    opts.fromOpenapi !== undefined ||
    opts.openapi !== undefined ||
    opts.lint !== undefined ||
    opts.diff !== undefined ||
    opts.scaffoldApp !== undefined ||
    opts.checkApp ||
    opts.writeAuthority ||
    opts.reindex !== undefined ||
    opts.demo ||
    opts.open ||
    opts.portGiven
  ) {
    throw new Error('--app-mcp has no listener: it cannot be combined with --mcp, --port, --open, or an import, one-shot or demo mode.');
  }
  return Object.freeze({ enabled: true as const });
}

/** Taken once and removed from the environment before any App or command code
 * loads, so neither can find it there and no child process inherits it.
 * Never echoed: the message names the variable, not its value. */
export function readAppMcpToken(env: NodeJS.ProcessEnv): string {
  const value = env[APP_MCP_TOKEN_VARIABLE];
  delete env[APP_MCP_TOKEN_VARIABLE];
  // Shape only; whether it is a token at all is the owners' decision, per call.
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\s\p{Cc}]/u.test(value)) {
    throw new Error(`--app-mcp reads the App API token from ${APP_MCP_TOKEN_VARIABLE}; set it to a token from mistri api-token issue.`);
  }
  return value;
}
