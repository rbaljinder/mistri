/**
 * Per-file PostgreSQL template database cloning for fast, isolated integration tests (`@mistriwork/mistri/testing`).
 *
 * Clones a pre-migrated template database via `CREATE DATABASE "<clone>" WITH TEMPLATE "<template>"`
 * and tears it down cleanly on `close()`, terminating any remaining test connections first.
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

interface PgClientLike {
  connect(): Promise<void>;
  query(sql: string, params?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
}

const require = createRequire(import.meta.url);
function createPgClient(connectionString: string): PgClientLike {
  const mod = require('pg') as { Client: new (options: { connectionString: string }) => PgClientLike };
  return new mod.Client({ connectionString });
}

export interface PostgresTemplateOptions {
  /** PostgreSQL admin connection URL (typically targeting the `postgres` maintenance database). */
  readonly adminUrl: string;
  /** Name of the pre-migrated template database to clone. */
  readonly templateDb: string;
  /** Optional prefix for generated clone database names (default `'mistri_test_'`). */
  readonly dbNamePrefix?: string;
  /** Optional explicit clone database name (must be `[a-z0-9_]+`). */
  readonly cloneName?: string;
}

export interface ClonedPostgresDb {
  /** Connection URL pointing directly at the cloned database. */
  readonly url: string;
  /** Name of the cloned PostgreSQL database. */
  readonly database: string;
  /** Name of the template database it was cloned from. */
  readonly templateDb: string;
  /** Terminates active sessions and drops the cloned database. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const PG_IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

function assertPgIdent(name: string, label: string): string {
  if (!PG_IDENT.test(name)) {
    throw new Error(`${label} "${name}" must match ${PG_IDENT.source} (lowercase letters, digits, underscores, <= 63 chars).`);
  }
  return name;
}

/** Build a PostgreSQL URL targeting `database` from an existing PostgreSQL URL. */
export function postgresUrlForDatabase(baseUrl: string, database: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/**
 * Clone a pre-migrated PostgreSQL template database for an isolated test file or worker.
 * Always register `clone.close()` (or `workspace.own(clone.close)`) so cloned databases are dropped on teardown.
 */
export async function createPostgresTemplateDb(options: PostgresTemplateOptions): Promise<ClonedPostgresDb> {
  const templateDb = assertPgIdent(options.templateDb, 'templateDb');
  const prefix = (options.dbNamePrefix ?? 'mistri_test_').toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const cloneName = assertPgIdent(options.cloneName ?? `${prefix}${randomBytes(6).toString('hex')}`, 'cloneName');

  const client = createPgClient(options.adminUrl);
  await client.connect();
  try {
    await client.query(`CREATE DATABASE "${cloneName}" WITH TEMPLATE "${templateDb}"`);
  } finally {
    await client.end();
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    const teardown = createPgClient(options.adminUrl);
    await teardown.connect();
    try {
      await teardown.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [
        cloneName,
      ]);
      await teardown.query(`DROP DATABASE IF EXISTS "${cloneName}"`);
    } finally {
      await teardown.end();
    }
  };

  return {
    url: postgresUrlForDatabase(options.adminUrl, cloneName),
    database: cloneName,
    templateDb,
    close,
    [Symbol.asyncDispose]: close,
  };
}
