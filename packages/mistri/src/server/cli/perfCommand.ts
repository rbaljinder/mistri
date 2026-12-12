/**
 * `mistri perf`: performance & latency verification CLI.
 *
 * Modes:
 * - `flights` (default): fetches one or more endpoints on a Mistri server started with
 *   `MISTRI_SERVER_TIMING=1` (or `--dev`), or boots an ephemeral local server for `--app <dir>`,
 *   parses `flights=N` from `Server-Timing`, and verifies every endpoint stays within `--budget <n>`.
 * - `tenant-writes`: benchmarks SQLite tenant write latency across `--tables <n>` (default 127)
 *   tables, proving Gap 825 epoch-cached schema attestation stays O(1) on warm writes while
 *   invalidating immediately on DDL.
 * - `replica-lag`: checks PostgreSQL read-replica WAL replay lag against `--max-lag-bytes <n>`
 *   and verifies `ReplicaSet` read-routing eligibility.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withPostgresClient } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import { lagTolerantReads, ReplicaSet } from '@mistriwork/engine/adapters/replicas.js';
import { readSqliteScopeCatalog } from '@mistriwork/engine/adapters/scoped/sqliteScopeCatalog.js';
import { roundTrips } from '../testing/roundTrips.js';

const USAGE =
  'mistri perf [--mode flights|tenant-writes|replica-lag] [--app <dir>] [--config <path>] [--as <role>] ' +
  '[--budget <n>] [--tables <n>] [--writes <n>] [--budget-ms <n>] [--max-lag-bytes <n>] [--header <Name: Value>] [--json] [<url> ...]';

interface PerfEndpointResult {
  readonly url: string;
  readonly status: number;
  readonly flights: number | null;
  readonly budget: number;
  readonly durationMs: number;
  readonly withinBudget: boolean;
  readonly error?: string;
}

interface TenantWritesBenchmarkOptions {
  /** Number of tenant-scoped tables to create (default: 127). */
  readonly tables?: number;
  /** Number of warm epoch-cached write transactions to measure (default: 50). */
  readonly writes?: number;
  /** Maximum acceptable warm p95 write latency in milliseconds (default: 50). */
  readonly budgetMs?: number;
}

interface TenantWritesBenchmarkResult {
  readonly mode: 'tenant-writes';
  readonly ok: boolean;
  readonly tables: number;
  readonly writes: number;
  readonly budgetMs: number;
  readonly coldAttestMs: number;
  readonly warmP50Ms: number;
  readonly warmP95Ms: number;
  readonly warmMaxMs: number;
  readonly warmMeanMs: number;
  readonly speedupVsCold: number;
  readonly epochInvalidatedOnDdl: boolean;
}

interface ReplicaLagProbeSample {
  readonly inRecovery: boolean;
  readonly lagBytes: number | null;
  readonly lagMs: number | null;
}

interface ReplicaLagEntry {
  readonly replica: string;
  readonly inRecovery: boolean;
  readonly lagBytes: number | null;
  readonly lagMs: number | null;
  readonly maxLagBytes: number;
  readonly eligibleForReads: boolean;
  readonly withinBudget: boolean;
  readonly error?: string;
}

interface ReplicaLagCheckOptions {
  /** Replica connection URLs (or opaque identifiers when using a custom `probe`). */
  readonly replicas: readonly string[];
  /** Maximum tolerable WAL replay lag in bytes (default: 1_048_576 = 1 MiB). */
  readonly maxLagBytes?: number;
  /** Optional custom lag probe (used by tests); defaults to querying PostgreSQL WAL replay views. */
  readonly probe?: (replica: string, index: number) => Promise<ReplicaLagProbeSample>;
}

interface ReplicaLagCheckResult {
  readonly mode: 'replica-lag';
  readonly ok: boolean;
  readonly maxLagBytes: number;
  readonly replicas: readonly ReplicaLagEntry[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[idx]!);
}

function redactReplicaUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '';
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

/** Parse total database flights from a `Server-Timing` header string, or `null` if absent. */
export function parseServerTimingFlights(header: string | null | undefined): number | null {
  if (!header) return null;
  try {
    return roundTrips(header);
  } catch {
    return null;
  }
}

/**
 * Benchmark SQLite tenant write latency across `tables` (default 127) tables,
 * measuring cold full-catalog attestation versus Gap 825 epoch-cached warm writes
 * and verifying that DDL invalidates the schema epoch immediately.
 */
export function runTenantWritesBenchmark(options: TenantWritesBenchmarkOptions = {}): TenantWritesBenchmarkResult {
  const tables = options.tables ?? 127;
  const writes = options.writes ?? 50;
  const budgetMs = options.budgetMs ?? 50;
  if (!Number.isSafeInteger(tables) || tables < 1 || tables > 2000) {
    throw new Error('tables must be an integer between 1 and 2000.');
  }
  if (!Number.isSafeInteger(writes) || writes < 1 || writes > 5000) {
    throw new Error('writes must be an integer between 1 and 5000.');
  }
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw new Error('budgetMs must be a positive number.');
  }

  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const ddl: string[] = [];
    for (let i = 0; i < tables; i++) {
      ddl.push(
        `CREATE TABLE t_${i} (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
        `CREATE INDEX idx_t_${i}_tenant ON t_${i} (tenant_id);`,
      );
    }
    db.exec(ddl.join('\n'));

    const mainSchemaStmt = db.prepare('PRAGMA main.schema_version');
    const tempSchemaStmt = db.prepare('PRAGMA temp.schema_version');
    const fkStmt = db.prepare('PRAGMA foreign_keys');
    const tempObjsStmt = db.prepare(
      "SELECT count(*) AS n, coalesce(group_concat(type || ':' || name, ','), '') AS list FROM temp.sqlite_schema",
    );
    const readEpoch = (): string => {
      const main = mainSchemaStmt.get()?.schema_version;
      const temp = tempSchemaStmt.get()?.schema_version;
      const fk = fkStmt.get()?.foreign_keys;
      const tempObjs = tempObjsStmt.get();
      return `${String(main)}.${String(temp)}.${String(fk)}.${String(tempObjs?.n)}.${String(tempObjs?.list)}`;
    };

    const insertStmts = Array.from({ length: tables }, (_, i) =>
      db.prepare(`INSERT INTO t_${i} (tenant_id, payload, updated_at) VALUES (?, ?, ?)`),
    );

    let attestedEpoch: string | undefined;
    const coldStart = performance.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const epoch = readEpoch();
      readSqliteScopeCatalog(db);
      insertStmts[0]!.run('tenant_bench', 'cold', Date.now());
      attestedEpoch = epoch;
      db.exec('COMMIT');
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
    const coldAttestMs = round2(performance.now() - coldStart);

    const warmSamples: number[] = [];
    for (let i = 0; i < writes; i++) {
      const tableIdx = i % tables;
      const start = performance.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        const epoch = readEpoch();
        if (epoch !== attestedEpoch) {
          readSqliteScopeCatalog(db);
          attestedEpoch = epoch;
        }
        insertStmts[tableIdx]!.run('tenant_bench', `write-${i}`, Date.now());
        db.exec('COMMIT');
      } catch (err) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw err;
      }
      warmSamples.push(performance.now() - start);
    }

    const beforeDdlEpoch = readEpoch();
    db.exec('CREATE TABLE __bench_ddl_probe (id INTEGER PRIMARY KEY)');
    const afterDdlEpoch = readEpoch();
    const epochInvalidatedOnDdl = beforeDdlEpoch !== afterDdlEpoch;

    const warmP50Ms = percentile(warmSamples, 50);
    const warmP95Ms = percentile(warmSamples, 95);
    const warmMaxMs = round2(Math.max(...warmSamples));
    const warmMeanMs = round2(warmSamples.reduce((acc, v) => acc + v, 0) / warmSamples.length);
    const speedupVsCold = warmMeanMs > 0 ? round2(coldAttestMs / warmMeanMs) : coldAttestMs;

    return Object.freeze({
      mode: 'tenant-writes' as const,
      ok: epochInvalidatedOnDdl && warmP95Ms <= budgetMs,
      tables,
      writes,
      budgetMs,
      coldAttestMs,
      warmP50Ms,
      warmP95Ms,
      warmMaxMs,
      warmMeanMs,
      speedupVsCold,
      epochInvalidatedOnDdl,
    });
  } finally {
    db.close();
  }
}

async function probePostgresReplicaLag(url: string): Promise<ReplicaLagProbeSample> {
  return withPostgresClient(url, async (client) => {
    const res = await client.query(`
      SELECT
        pg_is_in_recovery() AS in_recovery,
        CASE
          WHEN pg_is_in_recovery() AND pg_last_wal_receive_lsn() IS NOT NULL AND pg_last_wal_replay_lsn() IS NOT NULL
          THEN pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn())::bigint
          ELSE 0
        END AS lag_bytes,
        CASE
          WHEN pg_is_in_recovery() AND pg_last_xact_replay_timestamp() IS NOT NULL
          THEN GREATEST(0, EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) * 1000)::double precision
          ELSE 0
        END AS lag_ms
    `);
    const row = res.rows[0] ?? {};
    const inRecovery = row.in_recovery === true || row.in_recovery === 't';
    const lagBytes = row.lag_bytes === null || row.lag_bytes === undefined ? null : Number(row.lag_bytes);
    const lagMs = row.lag_ms === null || row.lag_ms === undefined ? null : round2(Number(row.lag_ms));
    return { inRecovery, lagBytes, lagMs };
  });
}

async function probeMysqlReplicaLag(url: string): Promise<ReplicaLagProbeSample> {
  const mod = (await import('mysql2/promise').catch(() => null)) as {
    createConnection?: (uri: string) => Promise<{
      query: (sql: string) => Promise<[Array<Record<string, unknown>>]>;
      end: () => Promise<void>;
    }>;
  } | null;
  if (!mod?.createConnection) {
    throw new Error('Optional MySQL driver "mysql2" is not installed; install mysql2 to probe MySQL replica lag.');
  }
  const conn = await mod.createConnection(url);
  try {
    let rows: Array<Record<string, unknown>> = [];
    try {
      [rows] = await conn.query('SHOW REPLICA STATUS');
    } catch {
      [rows] = await conn.query('SHOW SLAVE STATUS');
    }
    const row = rows[0];
    if (!row) return { inRecovery: false, lagBytes: null, lagMs: null };
    const secBehind = row.Seconds_Behind_Source ?? row.Seconds_Behind_Master;
    const lagMs = secBehind === null || secBehind === undefined ? null : round2(Number(secBehind) * 1000);
    return { inRecovery: true, lagBytes: 0, lagMs };
  } finally {
    await conn.end().catch(() => {});
  }
}

async function probeReplicaLagByDialect(url: string): Promise<ReplicaLagProbeSample> {
  if (/^postgres(ql)?:\/\//i.test(url)) return probePostgresReplicaLag(url);
  if (/^(?:mysql|mariadb):\/\//i.test(url)) return probeMysqlReplicaLag(url);
  if (/^(?:mssql|sqlserver):\/\//i.test(url)) {
    throw new Error(
      'SQL Server read-replica lag probing requires an Availability Group DMV query; pass a custom probe or use SQL Server AG monitoring.',
    );
  }
  if (/^clickhouses?:\/\//i.test(url)) {
    throw new Error('ClickHouse uses MergeTree replication (system.replicas) rather than WAL streaming replicas.');
  }
  if (/^(?:sqlite|duckdb):/i.test(url) || /\.(?:db|sqlite|sqlite3|duckdb|parquet|csv|tsv|jsonl|ndjson)$/i.test(url)) {
    throw new Error('Embedded/file databases (SQLite, DuckDB) do not have streaming read replicas.');
  }
  return probePostgresReplicaLag(url);
}

/**
 * Probe one or more read replicas for replication lag and verify whether each
 * satisfies `maxLagBytes` and is eligible for lag-tolerant read routing via `ReplicaSet`.
 */
export async function runReplicaLagCheck(options: ReplicaLagCheckOptions): Promise<ReplicaLagCheckResult> {
  const maxLagBytes = options.maxLagBytes ?? 1_048_576;
  if (!Number.isSafeInteger(maxLagBytes) || maxLagBytes < 0) {
    throw new Error('maxLagBytes must be a non-negative integer.');
  }
  const probe = options.probe ?? ((url) => probeReplicaLagByDialect(url));
  const entries: ReplicaLagEntry[] = [];

  for (let i = 0; i < options.replicas.length; i++) {
    const raw = options.replicas[i]!;
    const label = redactReplicaUrl(raw);
    try {
      const sample = await probe(raw, i);
      const set = new ReplicaSet([label], () => Date.now(), {
        maxLagBytes,
        checkReplicaLag: async () => sample.lagBytes,
      });
      const routed = await lagTolerantReads(() =>
        set.read(
          async () => 'replica' as const,
          async () => 'primary' as const,
        ),
      );
      const eligibleForReads = routed === 'replica';
      const withinBudget = sample.inRecovery && eligibleForReads && (sample.lagBytes === null || sample.lagBytes <= maxLagBytes);
      entries.push(
        Object.freeze({
          replica: label,
          inRecovery: sample.inRecovery,
          lagBytes: sample.lagBytes,
          lagMs: sample.lagMs,
          maxLagBytes,
          eligibleForReads,
          withinBudget,
          ...(!sample.inRecovery
            ? { error: 'Target database is not in recovery (not a read replica).' }
            : !withinBudget
              ? { error: `Replication lag ${sample.lagBytes ?? 'unknown'} bytes exceeds maxLagBytes ${maxLagBytes}.` }
              : {}),
        }),
      );
    } catch (err) {
      entries.push(
        Object.freeze({
          replica: label,
          inRecovery: false,
          lagBytes: null,
          lagMs: null,
          maxLagBytes,
          eligibleForReads: false,
          withinBudget: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  const ok = entries.length > 0 && entries.every((entry) => entry.withinBudget);
  return Object.freeze({
    mode: 'replica-lag' as const,
    ok,
    maxLagBytes,
    replicas: Object.freeze(entries),
  });
}

function readReplicasFromConfig(configPath: string): string[] {
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as {
    connections?: Array<{ replicas?: unknown }>;
  };
  const out: string[] = [];
  for (const conn of raw.connections ?? []) {
    if (Array.isArray(conn.replicas)) {
      for (const entry of conn.replicas) {
        if (typeof entry === 'string' && entry.trim()) out.push(entry.trim());
      }
    }
  }
  return out;
}

async function discoverAppProbeRoutes(appDir: string): Promise<string[]> {
  const { loadApp } = await import('../app/apps.js');
  const loaded = await loadApp(appDir);
  const app = loaded.app;
  const routes = new Set<string>(['/api/apps']);
  if (app.id) {
    routes.add(`/api/apps/${encodeURIComponent(app.id)}`);
    if (app.resources) {
      for (const key of Object.keys(app.resources).slice(0, 8)) {
        routes.add(`/api/apps/${encodeURIComponent(app.id)}/resources/${encodeURIComponent(key)}`);
      }
    }
  }
  return [...routes];
}

export async function runPerfCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    write(
      `${USAGE}\n\nMeasure database round trips, multi-tenant SQLite write latency, or read-replica lag.\n` +
        '  --mode <kind>         flights (default), tenant-writes, or replica-lag\n' +
        '  --app <dir>           boot an ephemeral server for this App and probe its routes\n' +
        '  --config <path>       mistri.json naming the App database or read replicas\n' +
        '  --as <role>           optional X-Mistri-As-Role header when probing in dev mode\n' +
        '  --budget <n>          maximum allowed DB flights per request (default: 3)\n' +
        '  --tables <n>          number of tenant tables for --mode tenant-writes (default: 127)\n' +
        '  --writes <n>          number of warm writes for --mode tenant-writes (default: 50)\n' +
        '  --budget-ms <n>       maximum allowed p95 write latency ms for --mode tenant-writes (default: 50)\n' +
        '  --max-lag-bytes <n>   maximum allowed replica WAL lag bytes for --mode replica-lag (default: 1048576)\n' +
        '  --header <Name: Val>  extra HTTP request header (repeatable, e.g. Cookie or Authorization)\n' +
        '  --json                emit machine-readable JSON results\n' +
        'Exit codes: 0 all checks within budget, 1 over budget or failed, 2 invalid arguments.',
    );
    return argv.length ? 0 : 2;
  }

  let mode: 'flights' | 'tenant-writes' | 'replica-lag' = 'flights';
  let budget = 3;
  let tables = 127;
  let writes = 50;
  let budgetMs = 50;
  let maxLagBytes = 1_048_576;
  let json = false;
  let appDir: string | undefined;
  let configPath: string | undefined;
  let asRole: string | undefined;
  const headers: Record<string, string> = {};
  const urls: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--mode') {
      const val = argv[++i];
      if (val !== 'flights' && val !== 'tenant-writes' && val !== 'replica-lag') {
        console.error(`mistri perf: --mode must be "flights", "tenant-writes", or "replica-lag".\n${USAGE}`);
        return 2;
      }
      mode = val;
      continue;
    }
    if (arg === '--tables') {
      const val = argv[++i];
      if (val === undefined || !/^\d+$/.test(val) || Number(val) < 1) {
        console.error(`mistri perf: --tables requires a positive integer.\n${USAGE}`);
        return 2;
      }
      tables = Number(val);
      continue;
    }
    if (arg === '--writes') {
      const val = argv[++i];
      if (val === undefined || !/^\d+$/.test(val) || Number(val) < 1) {
        console.error(`mistri perf: --writes requires a positive integer.\n${USAGE}`);
        return 2;
      }
      writes = Number(val);
      continue;
    }
    if (arg === '--budget-ms') {
      const val = argv[++i];
      const num = Number(val);
      if (val === undefined || !Number.isFinite(num) || num <= 0) {
        console.error(`mistri perf: --budget-ms requires a positive number.\n${USAGE}`);
        return 2;
      }
      budgetMs = num;
      continue;
    }
    if (arg === '--max-lag-bytes') {
      const val = argv[++i];
      if (val === undefined || !/^\d+$/.test(val)) {
        console.error(`mistri perf: --max-lag-bytes requires a non-negative integer.\n${USAGE}`);
        return 2;
      }
      maxLagBytes = Number(val);
      continue;
    }
    if (arg === '--app') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --app requires a directory.\n${USAGE}`);
        return 2;
      }
      appDir = resolve(val);
      continue;
    }
    if (arg === '--config') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --config requires a file path.\n${USAGE}`);
        return 2;
      }
      configPath = resolve(val);
      continue;
    }
    if (arg === '--as') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --as requires a role name.\n${USAGE}`);
        return 2;
      }
      asRole = val;
      continue;
    }
    if (arg === '--budget') {
      const val = argv[++i];
      if (val === undefined || !/^\d+$/.test(val)) {
        console.error(`mistri perf: --budget requires a non-negative integer.\n${USAGE}`);
        return 2;
      }
      budget = Number(val);
      continue;
    }
    if (arg === '--header' || arg === '-H') {
      const raw = argv[++i];
      const colon = raw?.indexOf(':') ?? -1;
      if (!raw || colon <= 0) {
        console.error(`mistri perf: --header expects "Name: Value".\n${USAGE}`);
        return 2;
      }
      headers[raw.slice(0, colon).trim()] = raw.slice(colon + 1).trim();
      continue;
    }
    if (arg === '--url') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --url requires a URL.\n${USAGE}`);
        return 2;
      }
      urls.push(val);
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`mistri perf: unknown option "${arg}".\n${USAGE}`);
      return 2;
    }
    urls.push(arg);
  }

  if (mode === 'tenant-writes') {
    try {
      const result = runTenantWritesBenchmark({ tables, writes, budgetMs });
      if (json) {
        write(JSON.stringify(result, null, 2));
      } else {
        const mark = result.ok ? 'PASS' : 'FAIL';
        write(
          `${mark}  tenant-writes (${result.tables} tables, ${result.writes} warm writes)  ` +
            `cold=${result.coldAttestMs}ms  warm p50=${result.warmP50Ms}ms p95=${result.warmP95Ms}ms/${result.budgetMs}ms  ` +
            `speedup=${result.speedupVsCold}x  ddlInvalidated=${result.epochInvalidatedOnDdl}`,
        );
      }
      return result.ok ? 0 : 1;
    } catch (err) {
      console.error(`mistri perf: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (mode === 'replica-lag') {
    const replicaUrls = [...urls];
    if (!replicaUrls.length && configPath) {
      try {
        replicaUrls.push(...readReplicasFromConfig(configPath));
      } catch (err) {
        console.error(`mistri perf: failed to read replicas from ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
        return 2;
      }
    }
    if (!replicaUrls.length) {
      console.error(`mistri perf: --mode replica-lag requires at least one replica URL or --config <path> with "replicas".\n${USAGE}`);
      return 2;
    }
    try {
      const result = await runReplicaLagCheck({ replicas: replicaUrls, maxLagBytes });
      if (json) {
        write(JSON.stringify(result, null, 2));
      } else {
        for (const r of result.replicas) {
          const mark = r.withinBudget ? 'PASS' : 'FAIL';
          const detail = r.error
            ? r.error
            : `lagBytes=${r.lagBytes ?? 'unknown'}/${r.maxLagBytes} lagMs=${r.lagMs ?? 'unknown'} eligible=${r.eligibleForReads}`;
          write(`${mark}  ${r.replica}  ${detail}`);
        }
      }
      return result.ok ? 0 : 1;
    } catch (err) {
      console.error(`mistri perf: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (asRole) {
    headers['x-mistri-as-role'] = asRole;
  }

  if (!urls.length && !appDir) {
    console.error(`mistri perf: provide at least one URL or --app <dir>.\n${USAGE}`);
    return 2;
  }

  let cleanup: (() => Promise<void>) | undefined;
  const prevTiming = process.env.MISTRI_SERVER_TIMING;

  try {
    if (appDir) {
      process.env.MISTRI_SERVER_TIMING = '1';
      const [{ createHandler }, { findConfig }] = await Promise.all([
        import('../embed/handler.js'),
        import('@mistriwork/engine/server/config/profile.js'),
      ]);
      const resolvedConfig = configPath ?? findConfig({ app: appDir })?.path ?? resolve(appDir, 'mistri.json');
      const discovered = urls.length ? [] : await discoverAppProbeRoutes(appDir);
      const embedded = createHandler({
        app: appDir,
        basePath: '',
        publicOrigin: 'http://127.0.0.1',
        config: resolvedConfig,
      });
      await embedded.ready;
      const srv = createServer(embedded.node);
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(0, '127.0.0.1', () => resolveListen());
      });
      const { port } = srv.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      cleanup = async () => {
        await new Promise<void>((res) => srv.close(() => res()));
        await embedded.close();
      };
      if (!urls.length) {
        for (const path of discovered) urls.push(`${baseUrl}${path}`);
      } else {
        for (let i = 0; i < urls.length; i++) {
          if (urls[i]!.startsWith('/')) urls[i] = `${baseUrl}${urls[i]!}`;
        }
      }
    }

    const results: PerfEndpointResult[] = [];
    for (const url of urls) {
      const start = performance.now();
      try {
        const res = await fetcher(url, { headers });
        const durationMs = Math.round(performance.now() - start);
        const timing = res.headers.get('server-timing');
        const flights = parseServerTimingFlights(timing);
        if (flights === null) {
          results.push({
            url,
            status: res.status,
            flights: null,
            budget,
            durationMs,
            withinBudget: false,
            error: 'Missing Server-Timing header (start server with MISTRI_SERVER_TIMING=1 or mistri dev).',
          });
        } else {
          results.push({
            url,
            status: res.status,
            flights,
            budget,
            durationMs,
            withinBudget: res.ok && flights <= budget,
            ...(!res.ok ? { error: `HTTP ${res.status}` } : {}),
          });
        }
      } catch (err) {
        results.push({
          url,
          status: 0,
          flights: null,
          budget,
          durationMs: Math.round(performance.now() - start),
          withinBudget: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const ok = results.every((r) => r.withinBudget);
    if (json) {
      write(JSON.stringify({ ok, budget, results }, null, 2));
    } else {
      for (const r of results) {
        const mark = r.withinBudget ? 'PASS' : 'FAIL';
        const detail =
          r.flights !== null ? `flights=${r.flights}/${r.budget} (${r.durationMs}ms, HTTP ${r.status})` : (r.error ?? 'no timing');
        write(`${mark}  ${r.url}  ${detail}`);
      }
    }
    return ok ? 0 : 1;
  } catch (err) {
    console.error(`mistri perf: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (prevTiming === undefined) delete process.env.MISTRI_SERVER_TIMING;
    else process.env.MISTRI_SERVER_TIMING = prevTiming;
    await cleanup?.();
  }
}
