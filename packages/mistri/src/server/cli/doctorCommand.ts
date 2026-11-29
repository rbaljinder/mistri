/**
 * `mistri doctor` — pre-flight deployment and environment diagnostics.
 *
 * Audits Node.js runtime readiness, L2 cache sealing secret strength, session
 * cache and prepared-statement configuration, PostgreSQL connection pool sizing
 * vs `max_connections` across workers, PgBouncer transaction-mode vs direct
 * `listen`/Valkey wake configuration, and optional `--live` Valkey eviction
 * policy checks.
 *
 * Loaded lazily by `mistriCommands.ts` so `mistri --help` pays zero startup cost.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { NODE_FLOOR, oldNodeRefusal } from '@mistriwork/engine/server/startupWarnings.js';
import { authReadTtlMs } from '../auth/authStoreReads.js';

type FindingStatus = 'ok' | 'warn' | 'fail';

interface DoctorFinding {
  readonly id: string;
  readonly status: FindingStatus;
  readonly summary: string;
  readonly fix?: string;
}

interface DoctorReport {
  readonly ok: boolean;
  readonly summary: Readonly<{ ok: number; warn: number; fail: number }>;
  readonly findings: readonly DoctorFinding[];
}

interface DoctorInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly nodeVersion?: string;
  readonly configPath?: string;
  readonly cwd?: string;
  readonly workers?: number;
  readonly pgMaxConnections?: number;
  readonly live?: boolean;
}

const USAGE = `mistri doctor [--config <file>] [--workers <n>] [--pg-max-connections <n>] [--live] [--json]

Audit runtime, security, connection pool sizing, and Valkey/PostgreSQL readiness.
Exit codes: 0 healthy (or warnings only), 1 one or more failures, 2 invalid arguments.`;

const MIN_SECRET_BYTES = 32;
const DEFAULT_PG_MAX_CONNECTIONS = 100;
const DEFAULT_READ_POOL = 8;
const DEFAULT_WRITE_POOL = 4;

interface ParsedConnection {
  readonly name: string;
  readonly url: string;
  readonly pooler?: string;
  readonly listen?: string;
  readonly readPool: number;
  readonly writePool: number;
  readonly replicas: number;
}

function parseConfigConnections(raw: Record<string, unknown>): {
  postgres: ParsedConnection[];
  cacheUrl?: string;
} {
  const postgres: ParsedConnection[] = [];
  const entries =
    raw.connections && typeof raw.connections === 'object' && !Array.isArray(raw.connections)
      ? Object.entries(raw.connections as Record<string, unknown>)
      : [];
  for (const [name, value] of entries) {
    if (typeof value === 'string') {
      if (/^postgres(ql)?:\/\//i.test(value)) {
        postgres.push({ name, url: value, readPool: DEFAULT_READ_POOL, writePool: DEFAULT_WRITE_POOL, replicas: 0 });
      }
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const url = typeof obj.url === 'string' ? obj.url : typeof obj.postgres === 'string' ? obj.postgres : '';
    if (!/^postgres(ql)?:\/\//i.test(url)) continue;
    const readPool = typeof obj.readPool === 'number' && obj.readPool > 0 ? obj.readPool : DEFAULT_READ_POOL;
    const writePool = typeof obj.writePool === 'number' && obj.writePool > 0 ? obj.writePool : DEFAULT_WRITE_POOL;
    const replicas = Array.isArray(obj.replicas) ? obj.replicas.length : 0;
    postgres.push({
      name,
      url,
      ...(typeof obj.pooler === 'string' ? { pooler: obj.pooler } : {}),
      ...(typeof obj.listen === 'string' ? { listen: obj.listen } : {}),
      readPool,
      writePool,
      replicas,
    });
  }
  const cacheSection = raw.cache;
  const cacheUrl =
    typeof cacheSection === 'string'
      ? cacheSection
      : cacheSection && typeof cacheSection === 'object' && typeof (cacheSection as Record<string, unknown>).url === 'string'
        ? ((cacheSection as Record<string, unknown>).url as string)
        : undefined;
  return { postgres, ...(cacheUrl ? { cacheUrl } : {}) };
}

function encodeResp(args: readonly string[]): string {
  let out = `*${args.length}\r\n`;
  for (const arg of args) out += `$${Buffer.byteLength(arg, 'utf8')}\r\n${arg}\r\n`;
  return out;
}

async function probeValkeyEvictionPolicy(
  rawUrl: string,
  timeoutMs = 2_500,
): Promise<Readonly<{ ok: boolean; policy?: string; error?: string }>> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid Valkey/Redis URL.' };
  }
  const tls = parsed.protocol === 'rediss:' || parsed.protocol === 'valkeys:';
  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port ? Number(parsed.port) : 6379;
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  return new Promise((resolveProbe) => {
    let settled = false;
    const done = (result: Readonly<{ ok: boolean; policy?: string; error?: string }>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };
    const socket = tls ? connectTls({ host, port, servername: host }) : createConnection({ host, port });
    const timer = setTimeout(() => done({ ok: false, error: `Timed out after ${timeoutMs}ms.` }), timeoutMs);
    let buffer = '';
    socket.on('error', (error) => done({ ok: false, error: error.message }));
    socket.on('connect', () => {
      const cmds: string[] = [];
      if (password) cmds.push(encodeResp(username ? ['AUTH', username, password] : ['AUTH', password]));
      cmds.push(encodeResp(['PING']));
      cmds.push(encodeResp(['CONFIG', 'GET', 'maxmemory-policy']));
      socket.write(cmds.join(''));
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('PONG') && (buffer.includes('maxmemory-policy') || buffer.includes('-ERR') || buffer.includes('-NOPERM'))) {
        const match = /maxmemory-policy\r\n\$\d+\r\n([^\r\n]+)/i.exec(buffer);
        done({ ok: true, ...(match ? { policy: match[1] } : {}) });
      }
    });
  });
}

/** Run Mistri deployment and environment diagnostics. */
export async function diagnoseDeployment(input: DoctorInput = {}): Promise<DoctorReport> {
  const env = input.env ?? process.env;
  const findings: DoctorFinding[] = [];
  const nodeVersion = input.nodeVersion ?? process.versions.node;
  const workers = Math.max(1, Math.floor(input.workers ?? 1));
  const pgMax = Math.max(1, Math.floor(input.pgMaxConnections ?? DEFAULT_PG_MAX_CONNECTIONS));

  // 1. Node.js floor
  const tooOld = oldNodeRefusal(nodeVersion);
  if (tooOld) {
    findings.push({
      id: 'node.version',
      status: 'fail',
      summary: `Node.js ${nodeVersion} is below the required floor (Node ${NODE_FLOOR}+).`,
      fix: `Upgrade Node.js to >= ${NODE_FLOOR}.`,
    });
  } else {
    findings.push({ id: 'node.version', status: 'ok', summary: `Node.js ${nodeVersion} meets the Node ${NODE_FLOOR}+ floor.` });
  }

  // 2. Native node:sqlite availability
  try {
    await import('node:sqlite');
    findings.push({ id: 'sqlite.native', status: 'ok', summary: 'Built-in node:sqlite driver is available.' });
  } catch {
    findings.push({
      id: 'sqlite.native',
      status: 'fail',
      summary: 'Built-in node:sqlite could not be loaded.',
      fix: `Run on Node.js >= ${NODE_FLOOR} with native SQLite enabled.`,
    });
  }

  // 3. Auth session read cache TTL
  try {
    const ttlMs = authReadTtlMs(env);
    findings.push({
      id: 'auth.sessionCache',
      status: 'ok',
      summary: ttlMs > 0 ? `MISTRI_AUTH_SESSION_CACHE is valid (${ttlMs / 1000}s).` : 'MISTRI_AUTH_SESSION_CACHE is disabled (0s).',
    });
  } catch (error) {
    findings.push({
      id: 'auth.sessionCache',
      status: 'fail',
      summary: error instanceof Error ? error.message : 'Invalid MISTRI_AUTH_SESSION_CACHE value.',
      fix: 'Set MISTRI_AUTH_SESSION_CACHE to a number of seconds between 0 and 60.',
    });
  }

  // 4. Optional config inspection
  const cwd = input.cwd ?? process.cwd();
  const explicitConfig = input.configPath ? resolve(cwd, input.configPath) : undefined;
  const autoConfig =
    explicitConfig ??
    (['mistri.json', 'tablewalk.json'].map((name) => resolve(cwd, name)).find((candidate) => existsSync(candidate)) || undefined);
  let parsedConfig: { postgres: ParsedConnection[]; cacheUrl?: string } | undefined;
  if (autoConfig) {
    if (!existsSync(autoConfig)) {
      findings.push({
        id: 'config.file',
        status: 'fail',
        summary: `Config file not found: ${autoConfig}`,
        fix: 'Pass a valid --config <file> path.',
      });
    } else {
      try {
        const raw = JSON.parse(readFileSync(autoConfig, 'utf8')) as unknown;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Config root must be a JSON object.');
        parsedConfig = parseConfigConnections(raw as Record<string, unknown>);
        findings.push({
          id: 'config.file',
          status: 'ok',
          summary: `Loaded ${autoConfig} (${parsedConfig.postgres.length} PostgreSQL connection${parsedConfig.postgres.length === 1 ? '' : 's'}).`,
        });
      } catch (error) {
        findings.push({
          id: 'config.file',
          status: 'fail',
          summary: `Could not parse ${autoConfig}: ${error instanceof Error ? error.message : String(error)}`,
          fix: 'Fix JSON syntax in the configuration file.',
        });
      }
    }
  }

  // 5. Shared cache / Valkey sealing key check
  const cacheUrl = env.MISTRI_CACHE_URL ?? env.VALKEY_URL ?? env.REDIS_URL ?? parsedConfig?.cacheUrl;
  const secret = env.MISTRI_CACHE_KEY ?? env.BETTER_AUTH_SECRET;
  const secretBytes = typeof secret === 'string' ? Buffer.byteLength(secret, 'utf8') : 0;
  if (cacheUrl) {
    if (secretBytes < MIN_SECRET_BYTES) {
      findings.push({
        id: 'cache.sealing',
        status: 'fail',
        summary: `Shared cache is configured, but MISTRI_CACHE_KEY / BETTER_AUTH_SECRET is ${secretBytes} bytes (minimum ${MIN_SECRET_BYTES}).`,
        fix: 'Set MISTRI_CACHE_KEY (or BETTER_AUTH_SECRET) to at least 32 random bytes so L2 auth/admission sealing can run.',
      });
    } else {
      findings.push({
        id: 'cache.sealing',
        status: 'ok',
        summary: 'Shared cache L2 AES-256-GCM sealing secret meets the >= 32-byte minimum.',
      });
    }
  } else if (env.NODE_ENV === 'production' && secretBytes > 0 && secretBytes < MIN_SECRET_BYTES) {
    findings.push({
      id: 'cache.sealing',
      status: 'warn',
      summary: `BETTER_AUTH_SECRET / MISTRI_CACHE_KEY is only ${secretBytes} bytes in production (recommended >= ${MIN_SECRET_BYTES}).`,
      fix: 'Rotate to a high-entropy secret of at least 32 bytes.',
    });
  }

  // 6. PostgreSQL pool sizing & PgBouncer wake checks
  if (parsedConfig && parsedConfig.postgres.length > 0) {
    let totalConns = 0;
    for (const conn of parsedConfig.postgres) {
      const perWorker = conn.readPool + conn.writePool + 1 + (conn.listen || conn.pooler !== 'transaction' ? 1 : 0);
      totalConns += perWorker * workers;
      if (conn.pooler === 'transaction' && !conn.listen && !cacheUrl) {
        findings.push({
          id: `pg.wake.${conn.name}`,
          status: 'warn',
          summary: `Connection "${conn.name}" uses pooler: "transaction" with neither a direct "listen" URL nor a shared Valkey cache.`,
          fix: 'Configure a Valkey shared cache (for live.wake/jobs.wake Pub/Sub) or a direct "listen" URL to avoid 1s polling lag.',
        });
      }
      if (conn.pooler !== 'transaction' && env.MISTRI_PG_PREPARED?.trim().toLowerCase() === 'off') {
        findings.push({
          id: `pg.prepared.${conn.name}`,
          status: 'warn',
          summary: `MISTRI_PG_PREPARED=off disables named prepared statements on session-mode connection "${conn.name}".`,
          fix: 'Unset MISTRI_PG_PREPARED on direct/session-mode connections for lower query latency.',
        });
      }
    }
    const ratio = totalConns / pgMax;
    if (ratio >= 0.95) {
      findings.push({
        id: 'pg.poolSizing',
        status: 'fail',
        summary: `Configured pools need up to ${totalConns} connections across ${workers} worker(s), exceeding ${pgMax} pg max_connections (${Math.round(ratio * 100)}%).`,
        fix: 'Lower readPool/writePool, reduce --workers, raise PostgreSQL max_connections, or place PgBouncer in front.',
      });
    } else if (ratio >= 0.7) {
      findings.push({
        id: 'pg.poolSizing',
        status: 'warn',
        summary: `Configured pools may use ${totalConns}/${pgMax} connections (${Math.round(ratio * 100)}%) across ${workers} worker(s).`,
        fix: 'Keep >= 30% headroom for maintenance, migrations, and rolling deploys.',
      });
    } else {
      findings.push({
        id: 'pg.poolSizing',
        status: 'ok',
        summary: `Pool budget (${totalConns}/${pgMax} connections across ${workers} worker(s)) leaves healthy headroom.`,
      });
    }
  }

  // 7. OTLP telemetry posture
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    findings.push({ id: 'telemetry.otlp', status: 'ok', summary: 'OTLP telemetry export is configured.' });
  } else {
    findings.push({
      id: 'telemetry.otlp',
      status: 'ok',
      summary: 'OTLP telemetry export is off (set OTEL_EXPORTER_OTLP_ENDPOINT to export traces and cache/pool metrics).',
    });
  }

  // 8. Optional live Valkey check
  if (input.live && cacheUrl) {
    const probed = await probeValkeyEvictionPolicy(cacheUrl);
    if (!probed.ok) {
      findings.push({
        id: 'valkey.live',
        status: 'fail',
        summary: `Could not reach Valkey/Redis: ${probed.error ?? 'connection failed'}`,
        fix: 'Verify Valkey host, port, TLS scheme, and credentials.',
      });
    } else if (probed.policy && !['allkeys-lru', 'volatile-lru', 'allkeys-lfu', 'volatile-lfu'].includes(probed.policy)) {
      findings.push({
        id: 'valkey.evictionPolicy',
        status: 'warn',
        summary: `Valkey is reachable, but maxmemory-policy is "${probed.policy}".`,
        fix: 'Set maxmemory-policy to allkeys-lru or volatile-lru so cache growth evicts old keys cleanly.',
      });
    } else {
      findings.push({
        id: 'valkey.live',
        status: 'ok',
        summary: probed.policy ? `Valkey is reachable (maxmemory-policy=${probed.policy}).` : 'Valkey is reachable (PING OK).',
      });
    }
  }

  const summary = {
    ok: findings.filter((f) => f.status === 'ok').length,
    warn: findings.filter((f) => f.status === 'warn').length,
    fail: findings.filter((f) => f.status === 'fail').length,
  };
  return Object.freeze({ ok: summary.fail === 0, summary, findings });
}

/** CLI entry point for `mistri doctor`. */
export async function runDoctorCommand(
  argv: readonly string[],
  io: Readonly<{
    stdout?: Pick<NodeJS.WriteStream, 'write'>;
    stderr?: Pick<NodeJS.WriteStream, 'write'>;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
  }> = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let json = false;
  let live = false;
  let configPath: string | undefined;
  let workers: number | undefined;
  let pgMaxConnections: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--live') {
      live = true;
      continue;
    }
    if (arg === '--config') {
      const next = argv[++i];
      if (!next) {
        stderr.write('mistri doctor: --config requires a file path.\n');
        return 2;
      }
      configPath = next;
      continue;
    }
    if (arg === '--workers') {
      const next = Number(argv[++i]);
      if (!Number.isSafeInteger(next) || next < 1) {
        stderr.write('mistri doctor: --workers must be a positive integer.\n');
        return 2;
      }
      workers = next;
      continue;
    }
    if (arg === '--pg-max-connections') {
      const next = Number(argv[++i]);
      if (!Number.isSafeInteger(next) || next < 1) {
        stderr.write('mistri doctor: --pg-max-connections must be a positive integer.\n');
        return 2;
      }
      pgMaxConnections = next;
      continue;
    }
    stderr.write(`mistri doctor: unknown argument "${arg}". Run "mistri doctor --help" for usage.\n`);
    return 2;
  }

  const report = await diagnoseDeployment({ env: io.env, cwd: io.cwd, configPath, workers, pgMaxConnections, live });
  if (json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const finding of report.findings) {
      const tag = finding.status === 'ok' ? 'OK  ' : finding.status === 'warn' ? 'WARN' : 'FAIL';
      stdout.write(`[${tag}] ${finding.id}: ${finding.summary}\n`);
      if (finding.fix) stdout.write(`       fix: ${finding.fix}\n`);
    }
    stdout.write(`\nSummary: ${report.summary.ok} ok, ${report.summary.warn} warning(s), ${report.summary.fail} failure(s).\n`);
  }
  return report.ok ? 0 : 1;
}
