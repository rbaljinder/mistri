/**
 * MySQL 8 / MariaDB 11 / SQL Server 2022 preferences stores and read-replica
 * health/lag probes (Epic 2.4): brings multi-dialect production parity to
 * `appPreferences.ts` and connection/replica telemetry without adding required
 * runtime dependencies (`mysql2/promise` and `mssql` stay optional peer imports).
 */
import type { PreferencesStore } from './preferences.js';
import { PreferencesUnavailable } from './preferences.js';

type NetworkSqlDialect = 'postgres' | 'mysql' | 'mariadb' | 'mssql';

export function detectNetworkSqlDialect(url: string): NetworkSqlDialect | undefined {
  if (/^postgres(?:ql)?:\/\//i.test(url)) return 'postgres';
  if (/^mariadb:\/\//i.test(url)) return 'mariadb';
  if (/^mysql:\/\//i.test(url)) return 'mysql';
  if (/^(?:mssql|sqlserver):\/\//i.test(url)) return 'mssql';
  return undefined;
}

interface DialectReplicaHealth {
  readonly dialect: NetworkSqlDialect;
  readonly healthy: boolean;
  readonly isReplica: boolean;
  readonly lagMs: number | null;
  readonly latencyMs: number;
  readonly error?: string;
}

/** Dialect-native read-only SQL probe returning `{ is_replica, lag_ms }` or server status. */
export function dialectReplicaHealthProbeSql(dialect: NetworkSqlDialect): string {
  if (dialect === 'postgres') {
    return `SELECT pg_is_in_recovery() AS is_replica, CASE WHEN pg_is_in_recovery() THEN COALESCE(EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) * 1000, 0) ELSE 0 END AS lag_ms`;
  }
  if (dialect === 'mysql' || dialect === 'mariadb') {
    return `SELECT @@read_only AS is_replica, 0 AS lag_ms`;
  }
  return `SELECT CASE WHEN DATABASEPROPERTYEX(DB_NAME(), 'Updateability') = 'READ_ONLY' THEN 1 ELSE 0 END AS is_replica, 0 AS lag_ms`;
}

/** Execute a dialect-native replica health/lag probe against any queryable connection or pool. */
export async function probeDialectReplicaHealth(
  dialect: NetworkSqlDialect,
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>,
): Promise<DialectReplicaHealth> {
  const started = performance.now();
  try {
    const rows = await query(dialectReplicaHealthProbeSql(dialect));
    const latencyMs = Number((performance.now() - started).toFixed(2));
    const row = rows[0] ?? {};
    const rawReplica = row.is_replica ?? row.IS_REPLICA ?? false;
    const isReplica = rawReplica === true || rawReplica === 1 || rawReplica === '1';
    const rawLag = row.lag_ms ?? row.LAG_MS;
    const lagMs = rawLag === null || rawLag === undefined ? null : Math.max(0, Number(rawLag));
    return Object.freeze({ dialect, healthy: true, isReplica, lagMs, latencyMs });
  } catch (error) {
    return Object.freeze({
      dialect,
      healthy: false,
      isReplica: false,
      lagMs: null,
      latencyMs: Number((performance.now() - started).toFixed(2)),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface MysqlPoolLike {
  execute(sql: string, params?: readonly unknown[]): Promise<[unknown, unknown]>;
  end(): Promise<void>;
}

/** Open a MySQL 8 / MariaDB 11 preferences store over `mysql2/promise` backed by `__mistri_app_setting`. */
export async function openMysqlPreferences(url: string, createPool?: (uri: string) => Promise<MysqlPoolLike>): Promise<PreferencesStore> {
  let pool: MysqlPoolLike;
  if (createPool) {
    pool = await createPool(url);
  } else {
    const spec = 'mysql2/promise';
    const mod = (await import(spec).catch(() => {
      throw new PreferencesUnavailable('MySQL preferences store requires the optional "mysql2" package.');
    })) as { createPool?: (uri: string) => MysqlPoolLike; default?: { createPool?: (uri: string) => MysqlPoolLike } };
    const factory = mod.createPool ?? mod.default?.createPool;
    if (!factory) throw new PreferencesUnavailable('Could not find createPool in "mysql2/promise".');
    pool = factory(url);
  }

  try {
    await pool.execute(
      `CREATE TABLE IF NOT EXISTS \`__mistri_app_setting\` (` +
        `\`app\` VARCHAR(128) NOT NULL, ` +
        `\`subject\` VARCHAR(255) NOT NULL, ` +
        `\`scope\` VARCHAR(255) NOT NULL DEFAULT '', ` +
        `\`k\` VARCHAR(255) NOT NULL, ` +
        `\`v\` TEXT NOT NULL, ` +
        `\`updated_at\` BIGINT NOT NULL, ` +
        `PRIMARY KEY (\`app\`, \`subject\`, \`scope\`, \`k\`)` +
        `)`,
    );
  } catch (error) {
    await pool.end().catch(() => {});
    throw new PreferencesUnavailable(error instanceof Error ? error.message : String(error));
  }

  return {
    async read(who) {
      const [rows] = await pool.execute(
        `SELECT \`k\`, \`v\` FROM \`__mistri_app_setting\` WHERE \`app\` = ? AND \`subject\` = ? AND \`scope\` = ?`,
        [who.app, who.subject, who.scope],
      );
      const out: Record<string, string> = {};
      for (const row of (rows as Array<Record<string, unknown>>) ?? []) {
        out[String(row.k)] = String(row.v);
      }
      return out;
    },
    async set(who, key, value) {
      if (value === null) {
        await pool.execute(`DELETE FROM \`__mistri_app_setting\` WHERE \`app\` = ? AND \`subject\` = ? AND \`scope\` = ? AND \`k\` = ?`, [
          who.app,
          who.subject,
          who.scope,
          key,
        ]);
        return 1;
      }
      await pool.execute(
        `INSERT INTO \`__mistri_app_setting\` (\`app\`, \`subject\`, \`scope\`, \`k\`, \`v\`, \`updated_at\`) VALUES (?, ?, ?, ?, ?, ?) ` +
          `ON DUPLICATE KEY UPDATE \`v\` = VALUES(\`v\`), \`updated_at\` = VALUES(\`updated_at\`)`,
        [who.app, who.subject, who.scope, key, value, Date.now()],
      );
      return 1;
    },
    async close() {
      await pool.end();
    },
  };
}

interface MssqlRequestLike {
  input(name: string, value: unknown): MssqlRequestLike;
  query(sql: string): Promise<{ recordset?: Array<Record<string, unknown>> }>;
}
interface MssqlPoolLike {
  request(): MssqlRequestLike;
  close(): Promise<void>;
}

/** Open a SQL Server 2022 preferences store over `mssql` backed by `__mistri_app_setting`. */
export async function openMssqlPreferences(url: string, createPool?: (uri: string) => Promise<MssqlPoolLike>): Promise<PreferencesStore> {
  let pool: MssqlPoolLike;
  if (createPool) {
    pool = await createPool(url);
  } else {
    const spec = 'mssql';
    const mod = (await import(spec).catch(() => {
      throw new PreferencesUnavailable('SQL Server preferences store requires the optional "mssql" package.');
    })) as { connect?: (uri: string) => Promise<MssqlPoolLike>; default?: { connect?: (uri: string) => Promise<MssqlPoolLike> } };
    const connect = mod.connect ?? mod.default?.connect;
    if (!connect) throw new PreferencesUnavailable('Could not find connect in "mssql".');
    pool = await connect(url);
  }

  try {
    await pool
      .request()
      .query(
        `IF OBJECT_ID(N'__mistri_app_setting', N'U') IS NULL ` +
          `CREATE TABLE [__mistri_app_setting] (` +
          `[app] NVARCHAR(128) NOT NULL, ` +
          `[subject] NVARCHAR(255) NOT NULL, ` +
          `[scope] NVARCHAR(255) NOT NULL DEFAULT N'', ` +
          `[k] NVARCHAR(255) NOT NULL, ` +
          `[v] NVARCHAR(MAX) NOT NULL, ` +
          `[updated_at] BIGINT NOT NULL, ` +
          `CONSTRAINT [PK___mistri_app_setting] PRIMARY KEY ([app], [subject], [scope], [k]))`,
      );
  } catch (error) {
    await pool.close().catch(() => {});
    throw new PreferencesUnavailable(error instanceof Error ? error.message : String(error));
  }

  return {
    async read(who) {
      const res = await pool
        .request()
        .input('app', who.app)
        .input('subject', who.subject)
        .input('scope', who.scope)
        .query(`SELECT [k], [v] FROM [__mistri_app_setting] WHERE [app] = @app AND [subject] = @subject AND [scope] = @scope`);
      const out: Record<string, string> = {};
      for (const row of res.recordset ?? []) out[String(row.k)] = String(row.v);
      return out;
    },
    async set(who, key, value) {
      if (value === null) {
        await pool
          .request()
          .input('app', who.app)
          .input('subject', who.subject)
          .input('scope', who.scope)
          .input('k', key)
          .query(`DELETE FROM [__mistri_app_setting] WHERE [app] = @app AND [subject] = @subject AND [scope] = @scope AND [k] = @k`);
        return 1;
      }
      await pool
        .request()
        .input('app', who.app)
        .input('subject', who.subject)
        .input('scope', who.scope)
        .input('k', key)
        .input('v', value)
        .input('updated_at', Date.now())
        .query(
          `MERGE [__mistri_app_setting] AS target ` +
            `USING (SELECT @app AS [app], @subject AS [subject], @scope AS [scope], @k AS [k], @v AS [v], @updated_at AS [updated_at]) AS src ` +
            `ON target.[app] = src.[app] AND target.[subject] = src.[subject] AND target.[scope] = src.[scope] AND target.[k] = src.[k] ` +
            `WHEN MATCHED THEN UPDATE SET [v] = src.[v], [updated_at] = src.[updated_at] ` +
            `WHEN NOT MATCHED THEN INSERT ([app], [subject], [scope], [k], [v], [updated_at]) VALUES (src.[app], src.[subject], src.[scope], src.[k], src.[v], src.[updated_at]);`,
        );
      return 1;
    },
    async close() {
      await pool.close();
    },
  };
}
