/**
 * `mistri check --deploy`: whether this App, with this configuration and
 * this environment, is the shape that survives a container being replaced.
 *
 * A container's disk goes with it and a second replica has a disk of its own,
 * so every store must be a network database, and the secrets a start refuses
 * without must be there. Each of these starts and works on a laptop, then
 * signs everyone out on the next deploy, which is why a command says so
 * before a deploy does (docs/deploy-targets.md, G1). Pure: the caller hands
 * in what it read, so each refusal is a test of its own.
 *
 * It is not run at start. `NODE_ENV=production` is set by every image and by
 * plenty of hosts, and a single container with a mounted volume and a SQLite
 * file is a deployment this project supports; refusing there would break it.
 */
import { isAbsolute } from 'node:path';
import { availableCores, shutdownTimings } from '@mistriwork/engine/server/cli/args.js';
import { appReaders } from '@mistriwork/engine/adapters/postgresPool.js';
import { balancedPoolSize } from '@mistriwork/engine/adapters/writeLanes.js';
import { databaseOf, primaryConnections, sayBudget, type DatabaseBudget } from '@mistriwork/engine/adapters/connectionBudget.js';
import { isPublicCommandPage, type AppDef } from '../../shared/appModel.js';
import { authPoolSize } from '../auth/authStore.js';
import { servedHosts, type HostConnections, type ServedFacts } from './servedHosts.js';
import { hasTicketKey } from '../forms/publicTicket.js';
import { platformCredentialsNamed } from '../files/platformCredentials.js';
import { parsePreviousKeys } from '../keyring.js';

export type DeployTarget = 'cloudflare' | 'cloudrun' | 'ecs';

export interface DeployFinding {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  fix: string;
}

export interface DeployInput {
  app: Pick<AppDef, 'id' | 'connection' | 'sources' | 'auth'> & Partial<Pick<AppDef, 'views' | 'resources'>>;
  /** The connections the configuration holds, as written (references intact). */
  connections: ReadonlyArray<{ id: string; name: string; url: string; http?: unknown; pool?: unknown; replicas?: unknown }>;
  /** The connection a start with none named uses. */
  activeId?: string;
  /** Whether the configuration names a `cache` service (Valkey) for the limiters to share. */
  cache: boolean;
  /** How many instances the deployment runs, when the operator said (`--replicas`). */
  replicas?: number;
  /** How many processes each instance runs (`--workers`): each is a process of its own to the database and the limits. */
  workers?: number;
  /** What the database allows this role, when the operator said (`--connection-limit`): the sum below must fit it. */
  connectionLimit?: number;
  /** The process's `--read-pool` and `--write-pool`, when given; a connection's own `pool` wins over them. */
  pools?: { readers?: number; writers?: number };
  /** The cores the deployment has (`--cpus`), which size the pool defaults; this machine's when absent. */
  cpus?: number;
  /** The hosts the App serves with, from its declarations and jobs module (servedHosts.ts). */
  served?: ServedFacts;
  /** Optional target host (`--target cloudflare|cloudrun|ecs`) for target-specific timing and proxy-trust checks. */
  target?: DeployTarget;
  /** Optional analytics store & sink declarations from `mistri.json` (`analytics` section). */
  analytics?: { store: string; sinks?: ReadonlyArray<{ id: string; key?: string }> };
  /** Optional service declarations from `mistri.json` (`cache`, `email`, `webhook`, `oidc`, `saml`, `scim`, `embed`, `oauth`). */
  services?: ReadonlyArray<Record<string, unknown> & { kind: string; name?: string }>;
  /** True when any declared file resource stores bytes in an S3-compatible bucket (`storage: 'bucket'`). */
  fileBuckets?: boolean;
  /** True when a tenant App enables platform support access (`MISTRI_AUDIT_KEY` required). */
  tenantSupport?: boolean;
  /** True when an OIDC provider forwards upstream tokens (`MISTRI_SECRETS_KEY` required). */
  oidcForwardTokens?: boolean;
  env: NodeJS.ProcessEnv;
}

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const networkDatabase = (url: string): boolean => /^(postgres(?:ql)?|mysql|mariadb|mssql|sqlserver):\/\//i.test(url);
const isPostgresUrl = (url: string): boolean => /^postgres(?:ql)?:\/\//i.test(url);
const isDialectTlsDisabled = (url: string): boolean =>
  /(?:^|[?&])(?:ssl=false|sslmode=disable|encrypt=false|trustServerCertificate=true)(?:&|$)/i.test(url);

/** The URL with its `${NAME}` references filled in, and the names the environment lacks. */
function expanded(text: string, env: NodeJS.ProcessEnv): { value: string; missing: string[] } {
  const missing: string[] = [];
  const value = text.replace(REFERENCE, (_, name: string) => {
    if (env[name] === undefined) {
      missing.push(name);
      return '';
    }
    return env[name]!;
  });
  return { value, missing };
}

/** Collect every `${NAME}` string value nested inside a service configuration object. */
function collectServiceReferences(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    for (const match of value.matchAll(REFERENCE)) out.add(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) collectServiceReferences(item, out);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectServiceReferences(entry, out);
  }
}

export function deployFindings(input: DeployInput): DeployFinding[] {
  const found: DeployFinding[] = [];
  const { app, env } = input;

  /* The connections the App reads and writes: its bindings, else its one connection, else the active one. */
  const bound = [
    ...new Set([...Object.values(app.sources ?? {}).map((source) => source.connection), ...(app.connection ? [app.connection] : [])]),
  ];
  const used = bound.length
    ? bound.map((name) => input.connections.find((c) => c.id === name || c.name === name)).filter((c) => c !== undefined)
    : input.connections.filter((c) => c.id === input.activeId);
  const homeBusinessUrls: string[] = [];
  for (const connection of used) {
    if (connection.http) continue;
    const { value, missing } = expanded(connection.url, env);
    if (missing.length) {
      found.push({
        code: 'deploy-unset-reference',
        severity: 'error',
        message: `Connection "${connection.name}" references ${missing.map((name) => `$${name}`).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not set here.`,
        fix: `Export ${missing.join(', ')} when you run check (the deployment's secret store holds the real value), or the start will refuse.`,
      });
    } else if (!networkDatabase(value)) {
      found.push({
        code: 'deploy-sqlite-source',
        severity: 'error',
        message: `Connection "${connection.name}" is a SQLite file. A container's disk is lost when it is replaced, and each replica would have its own.`,
        fix: 'Point the connection at a network database URL (postgres://, mysql://, mariadb://, or mssql://), e.g. "${DATABASE_URL}".',
      });
    } else {
      if (isDialectTlsDisabled(value)) {
        found.push({
          code: 'deploy-dialect-tls-disabled',
          severity: 'warning',
          message: `Connection "${connection.name}" explicitly disables TLS verification in its URL query parameters.`,
          fix: 'Enable TLS (ssl=true / sslmode=verify-full / encrypt=true) before deploying to production.',
        });
      }
      if (isPostgresUrl(value)) homeBusinessUrls.push(value);
    }
  }

  /* Sign-in: where sessions live, and what signs them. */
  if (app.auth) {
    const store = app.auth.store;
    if (!store) {
      found.push({
        code: 'deploy-default-auth-store',
        severity: 'error',
        message:
          'auth.store is not set, so accounts and sessions live in a SQLite file in the config directory. It is lost with the container (everyone is signed out on each deploy) and not shared between replicas.',
        fix: 'Set auth: { store: "${AUTH_DATABASE_URL}" } to a postgres:// URL, kept apart from the business database.',
      });
    } else {
      const { value, missing } = expanded(store, env);
      if (missing.length) {
        found.push({
          code: 'deploy-unset-reference',
          severity: 'error',
          message: `auth.store references ${missing.map((name) => `$${name}`).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not set here.`,
          fix: `Export ${missing.join(', ')} when you run check, or the start will refuse.`,
        });
      } else if (!/^postgres(ql)?:\/\//i.test(value)) {
        found.push({
          code: 'deploy-sqlite-auth-store',
          severity: 'error',
          message: `auth.store is a SQLite file (${isAbsolute(value) ? value : `./${value}`}). It is lost with the container and not shared between replicas.`,
          fix: 'Set auth.store to a postgres:// URL.',
        });
      } else if (app.auth.rows === 'tenant' && homeBusinessUrls.some((business) => databaseOf(business) === databaseOf(value))) {
        found.push({
          code: 'deploy-auth-same-db',
          severity: 'error',
          message:
            'auth.store resolves to the same PostgreSQL database as the tenant business connection. Tenant Apps keep accounts and sessions in a separate database.',
          fix: 'Point auth.store at its own postgres:// database URL (e.g. "${AUTH_DATABASE_URL}") apart from the tenant business database.',
        });
      }
    }
    if ((env.BETTER_AUTH_SECRET ?? '').trim().length < 32) {
      found.push({
        code: 'deploy-missing-secret',
        severity: 'error',
        message: `BETTER_AUTH_SECRET is ${env.BETTER_AUTH_SECRET?.trim() ? 'shorter than 32 characters' : 'not set'}; the App signs sessions with it and a start refuses without it.`,
        fix: 'Generate one once with `openssl rand -base64 32`, keep it in the platform secret store, and expose it as BETTER_AUTH_SECRET. Changing it signs everyone out.',
      });
    }
    const publicUrl = env.MISTRI_PUBLIC_URL?.trim();
    if (!publicUrl) {
      found.push({
        code: 'deploy-public-url',
        severity: 'warning',
        message: 'MISTRI_PUBLIC_URL is not set, so cookies and emailed or OAuth links name the loopback address, not the one people reach.',
        fix: 'Set MISTRI_PUBLIC_URL to the public https address.',
      });
    } else {
      let parsed: URL | undefined;
      try {
        parsed = new URL(publicUrl);
      } catch {
        parsed = undefined;
      }
      if (!parsed || parsed.protocol !== 'https:') {
        const allowHttp = env.MISTRI_INSECURE_HTTP_SIGN_IN?.trim() === '1';
        found.push({
          code: 'deploy-insecure-public-url',
          severity: allowHttp ? 'warning' : 'error',
          message: !parsed
            ? `MISTRI_PUBLIC_URL (${JSON.stringify(publicUrl)}) is not a valid URL.`
            : `MISTRI_PUBLIC_URL (${publicUrl}) is not https://; production sign-in refuses plain http unless MISTRI_INSECURE_HTTP_SIGN_IN=1.`,
          fix: 'Set MISTRI_PUBLIC_URL to the public https:// origin people reach (e.g. https://app.example.com).',
        });
      }
    }
  }

  /* Behavior analytics store and sink keys (mistri.json `analytics` section). */
  if (input.analytics?.store) {
    const { value, missing } = expanded(input.analytics.store, env);
    if (missing.length) {
      found.push({
        code: 'deploy-unset-reference',
        severity: 'error',
        message: `analytics.store references ${missing.map((name) => `$${name}`).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not set here.`,
        fix: `Export ${missing.join(', ')} when you run check, or the start will refuse.`,
      });
    } else if (!networkDatabase(value)) {
      found.push({
        code: 'deploy-sqlite-analytics-store',
        severity: 'error',
        message: `analytics.store is a SQLite file (${isAbsolute(value) ? value : `./${value}`}). A container's disk is lost when it is replaced, and each replica would have its own.`,
        fix: 'Set analytics.store to a postgres:// URL, e.g. "${ANALYTICS_DATABASE_URL}".',
      });
    }
    for (const sink of input.analytics.sinks ?? []) {
      if (!sink.key) continue;
      const { missing: sinkMissing } = expanded(sink.key, env);
      if (sinkMissing.length) {
        found.push({
          code: 'deploy-unset-reference',
          severity: 'error',
          message: `Analytics sink "${sink.id}" references ${sinkMissing.map((name) => `$${name}`).join(', ')}, which ${sinkMissing.length === 1 ? 'is' : 'are'} not set here.`,
          fix: `Export ${sinkMissing.join(', ')} when you run check, or the sink cannot authenticate.`,
        });
      }
    }
  }

  /* Service declarations (`cache`, `email`, `webhook`, `oidc`, `saml`, `scim`, `embed`, `oauth`): check `${NAME}` refs and container-unsafe log transport. */
  for (const service of input.services ?? []) {
    const label = `${service.kind} service${service.name ? ` "${service.name}"` : ''}`;
    if (service.kind === 'email' && typeof service.url === 'string' && service.url.startsWith('log:')) {
      found.push({
        code: 'deploy-local-email-log',
        severity: 'warning',
        message: `Email service uses a local "${service.url}" log transport, which writes to the container's ephemeral disk instead of delivering mail.`,
        fix: 'Point the email service at an smtps:// or smtp:// relay for production container deployments.',
      });
    }
    const refs = new Set<string>();
    collectServiceReferences(service, refs);
    const missing = [...refs].filter((name) => env[name] === undefined);
    if (missing.length) {
      found.push({
        code: 'deploy-unset-reference',
        severity: 'error',
        message: `${label} references ${missing.map((name) => `$${name}`).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not set here.`,
        fix: `Export ${missing.join(', ')} when you run check (the deployment's secret store holds the real value), or the service will fail at runtime.`,
      });
    }
  }

  /* Tenant support audit signing key (`MISTRI_AUDIT_KEY`). */
  if (input.tenantSupport) {
    const auditKey = (env.MISTRI_AUDIT_KEY ?? '').trim();
    const authSecret = (env.BETTER_AUTH_SECRET ?? '').trim();
    if (auditKey.length < 32 || (authSecret.length >= 32 && auditKey === authSecret)) {
      found.push({
        code: 'deploy-missing-audit-key',
        severity: 'error',
        message:
          auditKey.length < 32
            ? `MISTRI_AUDIT_KEY is ${auditKey ? 'shorter than 32 characters' : 'not set'}; tenant support access refuses to start without a dedicated audit signing key.`
            : 'MISTRI_AUDIT_KEY is identical to BETTER_AUTH_SECRET; support audit signing must use an independent key.',
        fix: 'Generate a separate key with `openssl rand -base64 32` and expose it as MISTRI_AUDIT_KEY.',
      });
    }
  }

  /* Integration / OIDC token-forwarding encryption key (`MISTRI_SECRETS_KEY`). */
  if ((input.served?.integrations || input.oidcForwardTokens) && (env.MISTRI_SECRETS_KEY ?? '').trim().length < 32) {
    found.push({
      code: 'deploy-missing-secrets-key',
      severity: 'error',
      message: `MISTRI_SECRETS_KEY is ${(env.MISTRI_SECRETS_KEY ?? '').trim() ? 'shorter than 32 characters' : 'not set'}; stored integration credentials or forwarded OIDC tokens require a 32+ character encryption key.`,
      fix: 'Generate one once with `openssl rand -base64 32` and expose it as MISTRI_SECRETS_KEY to every instance.',
    });
  }
  for (const previousVar of ['MISTRI_SECRETS_KEY_PREVIOUS', 'MISTRI_FORM_KEY_PREVIOUS', 'MISTRI_AUDIT_KEY_PREVIOUS'] as const) {
    if (env[previousVar]?.trim()) {
      try {
        parsePreviousKeys(env[previousVar], previousVar);
      } catch (error) {
        found.push({
          code: 'deploy-invalid-previous-key',
          severity: 'error',
          message: (error as Error).message,
          fix:
            previousVar === 'MISTRI_AUDIT_KEY_PREVIOUS'
              ? 'List up to eight previous audit keys in MISTRI_AUDIT_KEY_PREVIOUS, comma-separated and each at least 32 bytes. Retain the provisioning key and all session signing keys.'
              : `List retired keys comma-separated in ${previousVar} (each at least 32 bytes), and unset it once rotation completes.`,
        });
      }
    }
  }

  /* Sealed L2 Valkey cache key check. */
  const cacheKey = (env.MISTRI_CACHE_KEY ?? '').trim();
  const authSecret = (env.BETTER_AUTH_SECRET ?? '').trim();
  if (cacheKey && cacheKey.length < 32) {
    found.push({
      code: 'deploy-cache-sealing-key',
      severity: 'error',
      message: 'MISTRI_CACHE_KEY is shorter than 32 characters; the sealed L2 Valkey cache requires a 32+ character key.',
      fix: 'Generate a 32+ character key with `openssl rand -base64 32` and expose it as MISTRI_CACHE_KEY.',
    });
  } else if (input.cache && input.target !== undefined && authSecret.length < 32 && cacheKey.length < 32) {
    found.push({
      code: 'deploy-cache-sealing-key',
      severity: 'error',
      message:
        'A cache service is configured, but neither MISTRI_CACHE_KEY nor BETTER_AUTH_SECRET is at least 32 characters to seal shared L2 cache entries.',
      fix: 'Set MISTRI_CACHE_KEY (or BETTER_AUTH_SECRET) to a 32+ character key (`openssl rand -base64 32`).',
    });
  }

  /* Bucket-backed file storage credentials check. */
  if (input.fileBuckets) {
    const hasStaticS3 = Boolean(env.MISTRI_S3_ACCESS_KEY_ID?.trim() && env.MISTRI_S3_SECRET_ACCESS_KEY?.trim());
    const hasPlatformRole = Boolean(platformCredentialsNamed(env)) || input.target === 'ecs';
    if (!hasStaticS3 && !hasPlatformRole) {
      found.push({
        code: 'deploy-bucket-credentials',
        severity: 'warning',
        message:
          'This App stores files in an S3-compatible bucket, but neither static MISTRI_S3_ACCESS_KEY_ID/MISTRI_S3_SECRET_ACCESS_KEY nor a platform role is set.',
        fix: 'Set MISTRI_S3_ACCESS_KEY_ID and MISTRI_S3_SECRET_ACCESS_KEY in the secret store, or attach an ECS task role / EC2 instance role (`MISTRI_S3_INSTANCE_ROLE=1`).',
      });
    }
  }

  /* Proxy trust conflict & target-aware missing proxy trust check. */
  const hasProxyList = Boolean(env.MISTRI_TRUST_PROXY?.trim());
  const hasProxyHops = Boolean(env.MISTRI_TRUST_PROXY_HOPS?.trim());
  const hasProxyCf = env.MISTRI_TRUST_PROXY_CLOUDFLARE?.trim() === '1';
  if (hasProxyHops && hasProxyCf) {
    found.push({
      code: 'deploy-trust-proxy',
      severity: 'error',
      message: 'Both MISTRI_TRUST_PROXY_HOPS and MISTRI_TRUST_PROXY_CLOUDFLARE=1 are set; startup refuses conflicting proxy-trust modes.',
      fix: 'Set only the proxy-trust variable for your host (MISTRI_TRUST_PROXY_HOPS=1 on Cloud Run, MISTRI_TRUST_PROXY_CLOUDFLARE=1 on Cloudflare, or MISTRI_TRUST_PROXY=<CIDR> behind an ALB).',
    });
  } else if (input.target && !hasProxyList && !hasProxyHops && !hasProxyCf) {
    const targetFix =
      input.target === 'cloudrun'
        ? 'Set MISTRI_TRUST_PROXY_HOPS=1 for Cloud Run.'
        : input.target === 'ecs'
          ? 'Set MISTRI_TRUST_PROXY to your VPC/ALB CIDR (e.g. 10.0.0.0/16).'
          : 'Set MISTRI_TRUST_PROXY_CLOUDFLARE=1 for Cloudflare Containers.';
    found.push({
      code: 'deploy-trust-proxy',
      severity: 'warning',
      message: `No proxy-trust setting is configured for target "${input.target}", so every visitor behind the load balancer shares one rate-limit and sign-in lockout budget.`,
      fix: targetFix,
    });
  }

  /* Shutdown timing validation (`MISTRI_DRAIN_DELAY` / `MISTRI_SHUTDOWN_GRACE`) and Cloud Run's fixed 10s SIGTERM window. */
  const hasDrain = env.MISTRI_DRAIN_DELAY !== undefined && env.MISTRI_DRAIN_DELAY.trim() !== '';
  const hasGrace = env.MISTRI_SHUTDOWN_GRACE !== undefined && env.MISTRI_SHUTDOWN_GRACE.trim() !== '';
  if (hasDrain || hasGrace || input.target === 'cloudrun') {
    const parsedTimings = shutdownTimings({
      ...(hasDrain ? { drainDelay: env.MISTRI_DRAIN_DELAY!.trim() } : {}),
      ...(hasGrace ? { shutdownGrace: env.MISTRI_SHUTDOWN_GRACE!.trim() } : {}),
    });
    if (typeof parsedTimings === 'string') {
      found.push({
        code: 'deploy-shutdown-budget',
        severity: 'error',
        message: parsedTimings,
        fix: 'Set MISTRI_DRAIN_DELAY (0..120 seconds) and MISTRI_SHUTDOWN_GRACE (1..300 seconds) to valid integers.',
      });
    } else if (input.target === 'cloudrun') {
      const totalSeconds = Math.round((parsedTimings.drainMs + parsedTimings.graceMs) / 1000);
      if (totalSeconds >= 10) {
        found.push({
          code: 'deploy-shutdown-budget',
          severity: 'warning',
          message: `Cloud Run sends SIGKILL 10 seconds after SIGTERM, but MISTRI_DRAIN_DELAY + MISTRI_SHUTDOWN_GRACE totals ${totalSeconds}s (default 0s + 10s), leaving no margin for clean pool shutdown.`,
          fix: 'Set MISTRI_DRAIN_DELAY=0 and MISTRI_SHUTDOWN_GRACE=8 on Cloud Run.',
        });
      }
    }
  }

  /* A public page's door signs its tickets with the form key: without it each instance signs with its own, and a
     page served by one is refused by the next (forms/publicTicket.ts). */
  if (Object.values(app.views ?? {}).some((view) => isPublicCommandPage(view)) && !hasTicketKey(env)) {
    const several = (input.replicas ?? 1) > 1;
    found.push({
      code: 'deploy-form-key',
      severity: several ? 'error' : 'warning',
      message: several
        ? `MISTRI_FORM_KEY is not set and ${input.replicas} replicas are expected: each signs a public page's tickets with a key of its own and refuses the others'.`
        : "MISTRI_FORM_KEY is not set: a public page's tickets are signed with a key made at start, so a restart or a second instance refuses the pages already open.",
      fix: 'Generate one once with `openssl rand -base64 32`, keep it in the platform secret store, and expose it as MISTRI_FORM_KEY to every instance.',
    });
  }

  /* Timing is a load-test tool: its process entry (heap, GC, pools) is public unless a token holds it back. */
  if (env.MISTRI_SERVER_TIMING?.trim() === '1' && !env.MISTRI_SERVER_TIMING_TOKEN?.trim()) {
    found.push({
      code: 'deploy-server-timing-public',
      severity: 'warning',
      message:
        "MISTRI_SERVER_TIMING=1 is set and MISTRI_SERVER_TIMING_TOKEN is not, so every response's Server-Timing header shows the process's heap, garbage collection and pool use to any requester, signed in or not.",
      fix: 'Unset MISTRI_SERVER_TIMING in production, or set MISTRI_SERVER_TIMING_TOKEN and send it as an x-mistri-timing header from the load driver.',
    });
  }

  /* Rate limits and lockout counters are each replica's own without a cache service. A start's workers are not
     counted: they share their primary's (cli/primaryCounters.ts), as they share one form key (processKey.ts). */
  if ((input.replicas ?? 1) > 1 && !input.cache) {
    found.push({
      code: 'deploy-per-process-limits',
      severity: 'warning',
      message: `${input.replicas} replicas are expected and no cache service is configured, so each keeps its own rate limits and sign-in lockout counters: a visitor gets ${input.replicas} times the budget.`,
      fix: 'Add a "cache" service (Valkey) to the configuration so the replicas share them, or run one replica.',
    });
  }

  /* CDN edge purge configuration (`MISTRI_CLOUDFLARE_*`, `MISTRI_CDN_PURGE_URL`). */
  const cfZone = env.MISTRI_CLOUDFLARE_ZONE_ID?.trim();
  const cfToken = env.MISTRI_CLOUDFLARE_API_TOKEN?.trim();
  if (Boolean(cfZone) !== Boolean(cfToken)) {
    found.push({
      code: 'deploy-cdn-purge',
      severity: 'error',
      message:
        'Only one of MISTRI_CLOUDFLARE_ZONE_ID and MISTRI_CLOUDFLARE_API_TOKEN is set; startup refuses partial Cloudflare purge configuration.',
      fix: 'Set both MISTRI_CLOUDFLARE_ZONE_ID and MISTRI_CLOUDFLARE_API_TOKEN in the secret store, or unset both.',
    });
  }
  const purgeUrl = env.MISTRI_CDN_PURGE_URL?.trim();
  if (purgeUrl) {
    let parsedPurge: URL | undefined;
    try {
      parsedPurge = new URL(purgeUrl);
    } catch {
      parsedPurge = undefined;
    }
    const cleanHost = parsedPurge?.hostname.replace(/^\[|\]$/g, '').toLowerCase() ?? '';
    const loopbackPurge = cleanHost === 'localhost' || cleanHost === '127.0.0.1' || cleanHost === '::1';
    if (!parsedPurge || (parsedPurge.protocol !== 'https:' && !(parsedPurge.protocol === 'http:' && loopbackPurge))) {
      found.push({
        code: 'deploy-cdn-purge',
        severity: 'error',
        message: `MISTRI_CDN_PURGE_URL (${JSON.stringify(purgeUrl)}) must be a valid https:// URL.`,
        fix: 'Set MISTRI_CDN_PURGE_URL to an https:// CDN purge webhook endpoint.',
      });
    }
  }
  return found;
}

const MULTI_INSTANCE_REFUSAL_CODES = new Set([
  'deploy-sqlite-source',
  'deploy-sqlite-auth-store',
  'deploy-default-auth-store',
  'deploy-sqlite-analytics-store',
  'deploy-form-key',
  'deploy-per-process-limits',
]);

/**
 * Multi-instance fail-fast startup refusals (docs/deploy-targets.md, G1).
 *
 * Returns `[]` whenever `replicas <= 1` so single-container SQLite deployments
 * (including those with `NODE_ENV=production`) continue to start unchanged.
 * When `replicas > 1` is declared explicitly via `--replicas` or `MISTRI_REPLICAS`,
 * refuses startup if any data/auth/analytics store is SQLite, if a public command
 * page lacks a shared `MISTRI_FORM_KEY`, or if no shared Valkey `"cache"` service
 * is configured for rate limits and lockouts.
 */
export function multiInstanceStartupRefusals(
  input: Pick<DeployInput, 'app' | 'connections' | 'activeId' | 'cache' | 'replicas' | 'analytics' | 'env'>,
): DeployFinding[] {
  if ((input.replicas ?? 1) <= 1) return [];
  return deployFindings(input)
    .filter((finding) => MULTI_INSTANCE_REFUSAL_CODES.has(finding.code))
    .map((finding) => ({ ...finding, severity: 'error' as const }));
}

/** The processes the deployment runs: each replica's workers (`--replicas` × `--workers`). */
const processCount = (input: Pick<DeployInput, 'replicas' | 'workers'>): number => (input.replicas ?? 1) * (input.workers ?? 1);

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;

/**
 * What the processes of this App may hold against each database: one process's pools times the replicas times each
 * one's workers, summed by database, because two connections or the auth store may name one. Per process, a
 * PostgreSQL source holds its readers, its writers and the background writer, one LISTEN connection for live sync,
 * and each read replica another reader pool; the sign-in store holds `MISTRI_AUTH_POOL`. Sizes follow the flags, a
 * connection's `pool`, and else the defaults an App gets (writers: twice the cores, 4 to 16; readers: as many as the
 * writers) — the cores of the machine that runs the check, which are the deployment's only when the two match, and a
 * worker's share of them under `--workers`. The hosts the App builds from what it declares — a tenant App's shared
 * request manager, the server's own stores — are servedHosts.ts's,
 * on the home connection (docs/postgresql.md).
 */
export function connectionBudgets(input: DeployInput): { rows: DatabaseBudget[]; findings: DeployFinding[] } {
  const { app, env } = input;
  const processes = processCount(input);
  const perProcess = new Map<string, number>();
  const parts = new Map<string, HostConnections[]>();
  const add = (url: string, connections: number, host: string) => {
    const database = databaseOf(url);
    perProcess.set(database, (perProcess.get(database) ?? 0) + connections);
    parts.set(database, [...(parts.get(database) ?? []), { host, connections }]);
  };
  const cores = input.cpus ?? availableCores().cpus;
  /* A worker's default pools are sized for its share of the cores, as the start sizes them (cli/mistriMain.ts). */
  const share = Math.ceil(cores / (input.workers ?? 1));
  let sized = false;
  const bound = [
    ...new Set([...Object.values(app.sources ?? {}).map((source) => source.connection), ...(app.connection ? [app.connection] : [])]),
  ];
  const used = bound.length
    ? bound.map((name) => input.connections.find((c) => c.id === name || c.name === name)).filter((c) => c !== undefined)
    : input.connections.filter((c) => c.id === input.activeId);
  const known = (url: string): string | undefined => {
    const { value, missing } = expanded(url, env);
    return missing.length || !networkDatabase(value) ? undefined : value;
  };
  let home = true;
  for (const connection of used) {
    const url = connection.http ? undefined : known(connection.url);
    if (!url) continue;
    const pool = (connection.pool ?? {}) as { read?: unknown; write?: unknown };
    const given = { write: count(pool.write) ?? input.pools?.writers, read: count(pool.read) ?? input.pools?.readers };
    if (given.write === undefined || given.read === undefined) sized = true;
    const writers = given.write ?? balancedPoolSize(share);
    const readers = given.read ?? appReaders(writers, share);
    /* A tenant App opens no adapter of its own on its home connection: its request paths share one manager there,
       which servedHosts counts with the LISTEN (tenant/tenantConnections.ts). */
    if (!(home && input.served?.tenant)) add(url, primaryConnections({ readers, writers }), 'adapter');
    /* The hosts the App serves with sit on its home connection, the one its commands' stores are beside. */
    if (home) for (const host of servedHosts(input.served ?? {}, readers, writers)) add(url, host.connections, host.host);
    home = false;
    for (const replica of Array.isArray(connection.replicas) ? connection.replicas : []) {
      const found = typeof replica === 'string' ? known(replica) : undefined;
      if (found) add(found, readers, 'read replica');
    }
  }
  const store = app.auth?.store ? known(app.auth.store) : undefined;
  if (store) add(store, authPoolSize(env), 'sign-in store');
  const limit = input.connectionLimit;
  const rows = [...perProcess].map(([database, each]): DatabaseBudget => ({
    database,
    perProcess: each,
    processes,
    total: each * processes,
    ...(limit === undefined ? {} : { limit }),
    ...(sized ? { cpus: cores } : {}),
    parts: parts.get(database)!,
  }));
  const findings = rows
    .filter((row) => limit !== undefined && row.total > limit)
    .map((row): DeployFinding => ({
      code: 'deploy-connection-limit',
      severity: 'error',
      message: `${sayBudget(row)}: more than the ${limit} connections the database allows.`,
      fix: 'Lower --read-pool and --write-pool (or a connection\'s "pool", or MISTRI_AUTH_POOL for the sign-in store), run fewer replicas, or put a pooler in front (--pooler transaction).',
    }));
  return { rows, findings };
}
