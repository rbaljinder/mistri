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
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { dirname, resolve } from 'node:path';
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

const USAGE = `mistri doctor [--app <dir>] [--config <file>] [--workers <n>] [--pg-max-connections <n>] [--live] [--json]

Audit runtime, security, PostgreSQL pool sizing, and optional live Valkey checks.
Exit codes: 0 healthy (or warnings only), 1 one or more failures, 2 invalid arguments.`;

const MIN_SECRET_BYTES = 32;
const DEFAULT_PG_MAX_CONNECTIONS = 100;
const DEFAULT_READ_POOL = 8;
const DEFAULT_WRITE_POOL = 4;

type DoctorDbDialect = 'postgres' | 'mysql' | 'mssql' | 'clickhouse' | 'duckdb' | 'sqlite';

interface ParsedConnection {
  readonly name: string;
  readonly dialect: DoctorDbDialect;
  readonly url: string;
  readonly pooler?: string;
  readonly listen?: string;
  readonly readPool: number;
  readonly writePool: number;
  readonly replicas: number;
  readonly writable?: boolean;
}

function detectDoctorDialect(url: string, explicitKind?: string): DoctorDbDialect | undefined {
  if (/^postgres(ql)?:\/\//i.test(url)) return 'postgres';
  if (/^(?:mysql|mariadb):\/\//i.test(url)) return 'mysql';
  if (/^(?:mssql|sqlserver):\/\//i.test(url)) return 'mssql';
  if (/^clickhouses?:\/\//i.test(url)) return 'clickhouse';
  if (/^duckdb:/i.test(url) || /\.(?:duckdb|parquet|csv|tsv|jsonl|ndjson)$/i.test(url)) return 'duckdb';
  if (explicitKind === 'duckdb' || explicitKind === 'iceberg') return 'duckdb';
  if (/^sqlite:/i.test(url) || /\.(?:db|sqlite|sqlite3)$/i.test(url) || url === ':memory:') return 'sqlite';
  return undefined;
}

function expandEnvRefs(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, key: string) => {
    const value = env[key];
    return typeof value === 'string' ? value : match;
  });
}

function parseDbObject(name: string, obj: Record<string, unknown>, env: NodeJS.ProcessEnv, out: ParsedConnection[]): void {
  const rawUrl = typeof obj.url === 'string' ? obj.url : typeof obj.postgres === 'string' ? obj.postgres : '';
  const url = rawUrl ? expandEnvRefs(rawUrl, env) : '';
  const poolObj = obj.pool && typeof obj.pool === 'object' && !Array.isArray(obj.pool) ? (obj.pool as Record<string, unknown>) : undefined;
  const readPool =
    typeof poolObj?.read === 'number' && poolObj.read > 0
      ? poolObj.read
      : typeof obj.readPool === 'number' && obj.readPool > 0
        ? obj.readPool
        : DEFAULT_READ_POOL;
  const writePool =
    typeof poolObj?.write === 'number' && poolObj.write > 0
      ? poolObj.write
      : typeof obj.writePool === 'number' && obj.writePool > 0
        ? obj.writePool
        : DEFAULT_WRITE_POOL;
  const replicas = Array.isArray(obj.replicas) ? obj.replicas.length : 0;
  const pooler = typeof obj.pooler === 'string' ? obj.pooler : undefined;
  const listen = typeof obj.listen === 'string' ? expandEnvRefs(obj.listen, env) : undefined;
  const writable = typeof obj.writable === 'boolean' ? obj.writable : undefined;
  const explicitKind = typeof obj.dialect === 'string' ? obj.dialect : typeof obj.format === 'string' ? obj.format : undefined;
  const dialect = url ? detectDoctorDialect(url, explicitKind) : undefined;
  if (dialect) {
    out.push({
      name,
      dialect,
      url,
      ...(pooler ? { pooler } : {}),
      ...(listen ? { listen } : {}),
      ...(writable !== undefined ? { writable } : {}),
      readPool,
      writePool,
      replicas,
    });
  }
  const shardList = Array.isArray(obj.shards)
    ? obj.shards
    : obj.shards && typeof obj.shards === 'object' && Array.isArray((obj.shards as Record<string, unknown>).nodes)
      ? ((obj.shards as Record<string, unknown>).nodes as unknown[])
      : [];
  for (let i = 0; i < shardList.length; i++) {
    const shard = shardList[i];
    if (!shard || typeof shard !== 'object' || Array.isArray(shard)) continue;
    const shardObj = shard as Record<string, unknown>;
    const shardId = typeof shardObj.id === 'string' && shardObj.id ? shardObj.id : `shard-${i + 1}`;
    parseDbObject(`${name}:${shardId}`, { pool: poolObj, pooler, listen, ...shardObj }, env, out);
  }
}

function parseConfigConnections(
  raw: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): {
  all: ParsedConnection[];
  postgres: ParsedConnection[];
  cacheUrl?: string;
} {
  const all: ParsedConnection[] = [];
  let cacheUrl: string | undefined;

  if (Array.isArray(raw.connections)) {
    for (let i = 0; i < raw.connections.length; i++) {
      const item = raw.connections[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (obj.kind === 'cache' && typeof obj.url === 'string') {
        cacheUrl ??= expandEnvRefs(obj.url, env);
        continue;
      }
      if (typeof obj.kind === 'string' && obj.kind !== 'database') continue;
      const name =
        typeof obj.name === 'string' && obj.name ? obj.name : typeof obj.id === 'string' && obj.id ? obj.id : `connection-${i + 1}`;
      parseDbObject(name, obj, env, all);
    }
  } else if (raw.connections && typeof raw.connections === 'object') {
    for (const [name, value] of Object.entries(raw.connections as Record<string, unknown>)) {
      if (typeof value === 'string') {
        const expanded = expandEnvRefs(value, env);
        const dialect = detectDoctorDialect(expanded);
        if (dialect) {
          all.push({ name, dialect, url: expanded, readPool: DEFAULT_READ_POOL, writePool: DEFAULT_WRITE_POOL, replicas: 0 });
        }
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      parseDbObject(name, value as Record<string, unknown>, env, all);
    }
  }

  const postgres = all.filter((c) => c.dialect === 'postgres');

  const cacheSection = raw.cache;
  if (!cacheUrl) {
    const rawCacheUrl =
      typeof cacheSection === 'string'
        ? cacheSection
        : cacheSection && typeof cacheSection === 'object' && typeof (cacheSection as Record<string, unknown>).url === 'string'
          ? ((cacheSection as Record<string, unknown>).url as string)
          : undefined;
    if (rawCacheUrl) cacheUrl = expandEnvRefs(rawCacheUrl, env);
  }
  return { all, postgres, ...(cacheUrl ? { cacheUrl } : {}) };
}

const doctorRequire = createRequire(import.meta.url);

function isOptionalPackageInstalled(pkg: string): boolean {
  try {
    doctorRequire.resolve(pkg);
    return true;
  } catch {
    return false;
  }
}

function isLocalHostname(hostname: string): boolean {
  const h = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function encodeResp(args: readonly string[]): string {
  let out = `*${args.length}\r\n`;
  for (const arg of args) out += `$${Buffer.byteLength(arg, 'utf8')}\r\n${arg}\r\n`;
  return out;
}

type DecodedResp = { readonly kind: 'ok' | 'err'; readonly value: unknown; readonly next: number };

function tryDecodeRespFrame(buf: Buffer, offset: number): DecodedResp | undefined {
  if (offset >= buf.length) return undefined;
  const nl = buf.indexOf('\r\n', offset);
  if (nl < 0) return undefined;
  const prefix = buf[offset];
  const line = buf.toString('utf8', offset + 1, nl);
  if (prefix === 0x2b /* + */) return { kind: 'ok', value: line, next: nl + 2 };
  if (prefix === 0x2d /* - */) return { kind: 'err', value: line, next: nl + 2 };
  if (prefix === 0x3a /* : */) return { kind: 'ok', value: Number(line), next: nl + 2 };
  if (prefix === 0x24 /* $ */) {
    const len = Number(line);
    if (!Number.isSafeInteger(len)) return { kind: 'err', value: 'Malformed bulk string length', next: nl + 2 };
    if (len < 0) return { kind: 'ok', value: null, next: nl + 2 };
    const end = nl + 2 + len;
    if (buf.length < end + 2) return undefined;
    return { kind: 'ok', value: buf.toString('utf8', nl + 2, end), next: end + 2 };
  }
  if (prefix === 0x2a /* * */) {
    const count = Number(line);
    if (!Number.isSafeInteger(count)) return { kind: 'err', value: 'Malformed array length', next: nl + 2 };
    if (count < 0) return { kind: 'ok', value: null, next: nl + 2 };
    const items: unknown[] = [];
    let pos = nl + 2;
    for (let i = 0; i < count; i++) {
      const elem = tryDecodeRespFrame(buf, pos);
      if (!elem) return undefined;
      items.push(elem.value);
      pos = elem.next;
    }
    return { kind: 'ok', value: items, next: pos };
  }
  return { kind: 'err', value: `Unexpected RESP prefix 0x${prefix?.toString(16)}`, next: nl + 2 };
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
    timer.unref?.();
    const expectedReplies = (password ? 1 : 0) + 2;
    const replies: DecodedResp[] = [];
    let pendingBuf: Buffer = Buffer.alloc(0);
    socket.on('error', (error) => done({ ok: false, error: error.message }));
    socket.on('connect', () => {
      const cmds: string[] = [];
      if (password) cmds.push(encodeResp(username ? ['AUTH', username, password] : ['AUTH', password]));
      cmds.push(encodeResp(['PING']));
      cmds.push(encodeResp(['CONFIG', 'GET', 'maxmemory-policy']));
      socket.write(cmds.join(''));
    });
    socket.on('data', (chunk) => {
      pendingBuf = Buffer.concat([pendingBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      let offset = 0;
      while (replies.length < expectedReplies) {
        const frame = tryDecodeRespFrame(pendingBuf, offset);
        if (!frame) break;
        replies.push(frame);
        offset = frame.next;
        if (frame.kind === 'err' && /^(WRONGPASS|NOAUTH)\b/i.test(String(frame.value))) {
          done({ ok: false, error: `Authentication failed: ${String(frame.value)}` });
          return;
        }
      }
      if (offset > 0) pendingBuf = pendingBuf.subarray(offset);
      if (replies.length < expectedReplies) return;
      const pingReply = replies[password ? 1 : 0]!;
      if (pingReply.kind === 'err') {
        done({ ok: false, error: String(pingReply.value) });
        return;
      }
      const configReply = replies[replies.length - 1]!;
      let policy: string | undefined;
      if (configReply.kind === 'ok' && Array.isArray(configReply.value)) {
        const idx = configReply.value.findIndex((item) => String(item).toLowerCase() === 'maxmemory-policy');
        if (idx >= 0 && typeof configReply.value[idx + 1] === 'string') {
          policy = configReply.value[idx + 1] as string;
        }
      }
      done({ ok: true, ...(policy ? { policy } : {}) });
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
  let parsedConfig: { all: ParsedConnection[]; postgres: ParsedConnection[]; cacheUrl?: string } | undefined;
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
        parsedConfig = parseConfigConnections(raw as Record<string, unknown>, env);
        const nonPgCount = parsedConfig.all.length - parsedConfig.postgres.length;
        const summarySuffix =
          nonPgCount > 0
            ? `${parsedConfig.postgres.length} PostgreSQL, ${nonPgCount} other connection${nonPgCount === 1 ? '' : 's'}`
            : `${parsedConfig.postgres.length} PostgreSQL connection${parsedConfig.postgres.length === 1 ? '' : 's'}`;
        findings.push({
          id: 'config.file',
          status: 'ok',
          summary: `Loaded ${autoConfig} (${summarySuffix}).`,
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

  // 6b. Multi-DB diagnostics (MySQL/MariaDB, MSSQL, ClickHouse, DuckDB/lakehouse)
  if (parsedConfig) {
    const configDir = autoConfig ? dirname(autoConfig) : cwd;
    const mysqlConns = parsedConfig.all.filter((c) => c.dialect === 'mysql');
    if (mysqlConns.length > 0) {
      const hasMysql2 = isOptionalPackageInstalled('mysql2');
      findings.push(
        hasMysql2
          ? {
              id: 'mysql.driver',
              status: 'ok',
              summary: `MySQL/MariaDB driver (mysql2) is installed for ${mysqlConns.length} connection(s).`,
            }
          : {
              id: 'mysql.driver',
              status: 'fail',
              summary: `MySQL/MariaDB connection(s) configured, but optional peer dependency "mysql2" is not installed.`,
              fix: 'Install mysql2 (`npm install mysql2`) to open MySQL/MariaDB sources.',
            },
      );
      for (const conn of mysqlConns) {
        const poolTotal = (conn.readPool + conn.writePool) * workers;
        findings.push({
          id: `mysql.pool.${conn.name}`,
          status: poolTotal > 150 ? 'warn' : 'ok',
          summary: `MySQL connection "${conn.name}" budgets up to ${poolTotal} connections across ${workers} worker(s).`,
          ...(poolTotal > 150 ? { fix: 'Ensure MySQL max_connections exceeds the combined pool budget across workers.' } : {}),
        });
        try {
          const parsed = new URL(conn.url);
          const hasSsl = parsed.searchParams.has('ssl') || parsed.searchParams.has('ssl-mode') || parsed.searchParams.has('sslmode');
          if (parsed.hostname && !isLocalHostname(parsed.hostname) && !hasSsl) {
            findings.push({
              id: `mysql.tls.${conn.name}`,
              status: 'warn',
              summary: `MySQL connection "${conn.name}" targets remote host "${parsed.hostname}" without an explicit SSL query parameter.`,
              fix: 'Append ?ssl={"rejectUnauthorized":true} or ?ssl-mode=REQUIRED to enforce TLS in transit.',
            });
          }
        } catch {
          // Malformed URL already flagged elsewhere
        }
      }
    }

    const mssqlConns = parsedConfig.all.filter((c) => c.dialect === 'mssql');
    if (mssqlConns.length > 0) {
      const hasTedious = isOptionalPackageInstalled('tedious');
      findings.push(
        hasTedious
          ? {
              id: 'mssql.driver',
              status: 'ok',
              summary: `SQL Server driver (tedious) is installed for ${mssqlConns.length} connection(s).`,
            }
          : {
              id: 'mssql.driver',
              status: 'fail',
              summary: `SQL Server connection(s) configured, but optional peer dependency "tedious" is not installed.`,
              fix: 'Install tedious (`npm install tedious`) to open MSSQL/SQL Server sources.',
            },
      );
      for (const conn of mssqlConns) {
        try {
          const parsed = new URL(conn.url);
          const encrypt = (parsed.searchParams.get('encrypt') ?? '').toLowerCase();
          if (parsed.hostname && !isLocalHostname(parsed.hostname) && encrypt === 'false') {
            findings.push({
              id: `mssql.tls.${conn.name}`,
              status: 'warn',
              summary: `SQL Server connection "${conn.name}" explicitly disables TLS (encrypt=false) on remote host "${parsed.hostname}".`,
              fix: 'Use encrypt=true (default) for remote SQL Server / Azure SQL connections.',
            });
          }
        } catch {
          // ignore
        }
      }
    }

    const clickhouseConns = parsedConfig.all.filter((c) => c.dialect === 'clickhouse');
    for (const conn of clickhouseConns) {
      try {
        const parsed = new URL(conn.url);
        const isTls = parsed.protocol.toLowerCase() === 'clickhouses:' || parsed.protocol.toLowerCase() === 'https:';
        if (parsed.hostname && !isLocalHostname(parsed.hostname) && !isTls) {
          findings.push({
            id: `clickhouse.tls.${conn.name}`,
            status: 'warn',
            summary: `ClickHouse connection "${conn.name}" uses plaintext HTTP on remote host "${parsed.hostname}".`,
            fix: 'Switch to clickhouses:// (HTTPS) for remote ClickHouse clusters.',
          });
        } else {
          findings.push({
            id: `clickhouse.connection.${conn.name}`,
            status: 'ok',
            summary: `ClickHouse analytical source "${conn.name}" configured (${isTls ? 'TLS' : 'local'}).`,
          });
        }
      } catch {
        // ignore
      }
    }

    const duckdbConns = parsedConfig.all.filter((c) => c.dialect === 'duckdb');
    if (duckdbConns.length > 0) {
      const hasDuckdb = isOptionalPackageInstalled('@duckdb/node-api');
      findings.push(
        hasDuckdb
          ? {
              id: 'duckdb.driver',
              status: 'ok',
              summary: `DuckDB driver (@duckdb/node-api) is installed for ${duckdbConns.length} source(s).`,
            }
          : {
              id: 'duckdb.driver',
              status: 'fail',
              summary: `DuckDB/lakehouse source(s) configured, but optional peer dependency "@duckdb/node-api" is not installed.`,
              fix: 'Install @duckdb/node-api (`npm install @duckdb/node-api`) to query DuckDB, Parquet, CSV, JSONL, or Iceberg sources.',
            },
      );
      for (const conn of duckdbConns) {
        const stripped = conn.url.replace(/^duckdb:(\/\/)?/i, '');
        const isRemoteOrMemory = stripped === ':memory:' || /^(?:s3|gs|gcs|az|abfs|https?):\/\//i.test(stripped) || stripped.includes('*');
        if (!isRemoteOrMemory) {
          const resolvedPath = resolve(configDir, stripped);
          if (!existsSync(resolvedPath)) {
            findings.push({
              id: `duckdb.path.${conn.name}`,
              status: 'fail',
              summary: `DuckDB/lakehouse source "${conn.name}" path not found: ${resolvedPath}`,
              fix: 'Verify the file or directory path relative to mistri.json.',
            });
          } else {
            findings.push({
              id: `duckdb.path.${conn.name}`,
              status: 'ok',
              summary: `DuckDB/lakehouse source "${conn.name}" path exists (${resolvedPath}).`,
            });
          }
        }
      }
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

  // 9. Optional live PostgreSQL `SHOW max_connections` probe
  if (input.live && parsedConfig?.postgres.length) {
    const primaryPg = parsedConfig.postgres[0]!;
    try {
      const { sharedPgConnections } = await import('@mistriwork/engine/adapters/postgresPool.js');
      const { SMALL_STORE_POOL } = await import('@mistriwork/engine/adapters/connectionBudget.js');
      const manager = sharedPgConnections(primaryPg.url, SMALL_STORE_POOL);
      try {
        const liveMax = await manager.withReadClient(async (client) => {
          const res = await client.query('SHOW max_connections');
          const row = res.rows[0] as { max_connections?: string } | undefined;
          return Number(row?.max_connections ?? 0);
        });
        if (liveMax > 0) {
          const perWorker = parsedConfig.postgres.reduce((sum, c) => sum + c.readPool + c.writePool, 0);
          const totalNeeded = perWorker * workers;
          findings.push(
            totalNeeded > liveMax
              ? {
                  id: 'postgres.liveMaxConnections',
                  status: 'fail',
                  summary: `Live PostgreSQL max_connections=${liveMax}, but ${workers} worker(s) require ${totalNeeded} connections.`,
                  fix: 'Lower per-worker pool sizes, add PgBouncer in transaction mode, or raise PostgreSQL max_connections.',
                }
              : {
                  id: 'postgres.liveMaxConnections',
                  status: 'ok',
                  summary: `Live PostgreSQL max_connections=${liveMax} accommodates ${totalNeeded} planned connections across ${workers} worker(s).`,
                },
          );
        }
      } finally {
        await manager.close();
      }
    } catch (error) {
      findings.push({
        id: 'postgres.liveMaxConnections',
        status: 'warn',
        summary: `Could not probe live PostgreSQL max_connections: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // 10. SQLite multi-worker concurrency advisory
  const sqliteConns = parsedConfig?.all.filter((c) => c.dialect === 'sqlite') ?? [];
  if (sqliteConns.length > 0 && workers > 1) {
    findings.push({
      id: 'sqlite.multiWorker',
      status: 'warn',
      summary: `SQLite connection(s) configured with --workers ${workers}; concurrent multi-process SQLite writes serialize on WAL locks.`,
      fix: 'Use a single writer process with WAL mode for SQLite, or move to PostgreSQL for multi-worker deployments.',
    });
  }

  // 11. authority.lock parity check (when present in workspace)
  const lockPath = resolve(cwd, 'authority.lock');
  if (existsSync(lockPath)) {
    try {
      const [{ loadApp }, { checkAuthorityLock }] = await Promise.all([import('../app/apps.js'), import('../app/authorityLock.js')]);
      const loaded = await loadApp(cwd, { lock: 'report' });
      const lockResult = await checkAuthorityLock(loaded.authority, false);
      findings.push(
        lockResult.problem
          ? {
              id: 'app.authorityLock',
              status: 'fail',
              summary: `authority.lock mismatch: ${lockResult.problem}`,
              fix: 'Review authority changes and update authority.lock with `mistri check --update-lock`.',
            }
          : {
              id: 'app.authorityLock',
              status: 'ok',
              summary: 'authority.lock matches current App authority.',
            },
      );
    } catch {
      /* ignore directories without a loadable App beside authority.lock */
    }
  }

  // 12. Migration safety lint check (when db/migrations exists)
  const migrationsDir = resolve(cwd, 'db', 'migrations');
  if (existsSync(migrationsDir)) {
    try {
      const { inferMigrationDialect, lintMigrationsDirectory } = await import('./migrationLint.js');
      const dialect = inferMigrationDialect(cwd) ?? (parsedConfig?.postgres.length ? 'postgres' : 'sqlite');
      const lint = lintMigrationsDirectory(migrationsDir, { dialect });
      findings.push(
        lint.errors > 0
          ? {
              id: 'migrations.lint',
              status: 'fail',
              summary: `Migration safety lint reported ${lint.errors} error(s) and ${lint.warnings} warning(s) across ${lint.filesChecked} file(s).`,
              fix: 'Run `mistri check --migrations` to inspect and resolve hazardous DDL before deploying.',
            }
          : lint.warnings > 0
            ? {
                id: 'migrations.lint',
                status: 'warn',
                summary: `Migration safety lint reported ${lint.warnings} warning(s) across ${lint.filesChecked} file(s).`,
              }
            : {
                id: 'migrations.lint',
                status: 'ok',
                summary: `Migration safety lint passed across ${lint.filesChecked} file(s) (${lint.dialect}).`,
              },
      );
    } catch {
      /* ignore unreadable migrations directory */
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
  let appDir: string | undefined;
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
    if (arg === '--app') {
      const next = argv[++i];
      if (!next) {
        stderr.write('mistri doctor: --app requires a directory or app file path.\n');
        return 2;
      }
      const resolved = resolve(io.cwd ?? process.cwd(), next);
      appDir = existsSync(resolved) && statSync(resolved).isFile() ? dirname(resolved) : resolved;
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

  const report = await diagnoseDeployment({ env: io.env, cwd: appDir ?? io.cwd, configPath, workers, pgMaxConnections, live });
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
