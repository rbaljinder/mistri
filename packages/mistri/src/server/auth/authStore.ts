/**
 * Where an App's sessions live: a SQLite file of mistri's own, or a
 * PostgreSQL database named by a `postgres://` URL in the same manifest
 * field (`auth.store`). Better Auth is handed whichever this opens; what
 * differs is how the layout is brought up and what the server can observe
 * synchronously afterwards.
 *
 * The file store keeps its behaviour: created on first start, migrated by
 * Better Auth itself before sign-in is accepted (its own tables; a store of
 * another mistri layout version is refused first), and read directly by the
 * tenant binding's synchronous lookups. The PostgreSQL store is attested at
 * start and never migrated implicitly — `migratePostgresAuthStore` is the
 * maintenance step, as the command journal's is — and offers no synchronous
 * lookups, so it does not carry a tenant binding.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  attestPostgresAuthStore,
  AuthStoreUnavailable,
  POSTGRES_AUTH_PREFIX,
  POSTGRES_AUTH_SEARCH_PATH,
  type PostgresAuthFeatures,
} from '../../adapters/auth/postgresAuthStore.js';
import { migrateLegacySqliteAuthMeta, SQLITE_AUTH_STORE_ID, SQLITE_AUTH_STORE_VERSION } from '../../adapters/auth/sqliteAuthStoreLayout.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { ensureSqliteStoreMeta, sqliteStoreMetaRow, sqliteStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { holdConnections } from '@mistriwork/engine/adapters/connectionBudget.js';
import { postgresPoolDefaults, resolvePoolIdle, type PgPool, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { serverSettings } from '@mistriwork/engine/adapters/serverSettings.js';
import { transactionScoped } from '@mistriwork/engine/adapters/postgresPooler.js';
import { probeRoundTrips, timeClient, timePoolCheckouts, type ProbeClient } from '@mistriwork/engine/adapters/telemetry/serverTiming.js';
import { pgConnectionOptions } from '@mistriwork/engine/adapters/postgresValues.js';
import { RUNTIME_SCHEMA } from '@mistriwork/engine/shared/runtimeTables.js';
import { authReadTtlMs, createAuthStoreReads, type AuthStoreReads } from './authStoreReads.js';

const POSTGRES_URL = /^postgres(ql)?:\/\//i;

/** A `postgres://` or `postgresql://` URL selects the PostgreSQL store. */
export const isPostgresAuthStore = (store: string): boolean => POSTGRES_URL.test(store);

/* Better Auth answers a store that failed beneath one of its calls with an error of its own: its getSession catches
   whatever the adapter threw and throws a bare 500, "Failed to get session", with nothing of the driver's error
   beneath it. Read as no cause, that was a denial — a member's read answered 403 tenant_context_unavailable when the
   store's pool would not lend a connection (a field deployment at its database's connection limit). So the store's
   own failure is noted here, for the async context of the call that asked, and handed back in place of Better
   Auth's word for it (`storeFailureBeneath`). Only the PostgreSQL store notes one; the file store's calls are
   answered as before. */
const failures = new AsyncLocalStorage<{ error?: unknown }>();
type Noted = { error?: unknown } | undefined;
const note = (slot: Noted, error: unknown) => {
  if (slot && error !== undefined) slot.error ??= error;
};

/**
 * `work` (a Better Auth call), and where it failed with Better Auth's own 500 over a store that failed beneath it,
 * the store's failure instead: what the tenant path reads to tell the store not answering (a 503) from a refusal
 * (evidence.ts `databaseUnanswered`). Any other outcome, a refusal of Better Auth's own among them, is unchanged.
 */
export async function storeFailureBeneath<T>(work: () => Promise<T>): Promise<T> {
  const slot: { error?: unknown } = {};
  try {
    return await failures.run(slot, work);
  } catch (error) {
    const internal = !!error && typeof error === 'object' && (error as { statusCode?: unknown }).statusCode === 500;
    throw internal && slot.error !== undefined ? slot.error : error;
  }
}

export interface AuthStoreHandle {
  readonly kind: 'sqlite' | 'postgres';
  /** For the startup log. A file is its path; a PostgreSQL store is a fixed
   * label, never its URL, whose every part may be an expanded `${NAME}`. */
  readonly label: string;
  /** What Better Auth is given as `database`. */
  readonly database: unknown;
  /** Bring the layout to the one this build expects (file) or attest it (PostgreSQL). */
  readonly prepare: (migrate: () => Promise<void>) => Promise<void>;
  /** The open handle for the tenant binding's synchronous observations; the file store only. */
  readonly file?: DatabaseSync;
  /** What the PostgreSQL store answered about sessions, kept briefly (authStoreReads.ts); the file is read in place. */
  readonly reads?: AuthStoreReads;
  /** Idempotent. */
  readonly close: () => void;
}

/**
 * Before Better Auth touches the file. Unlike the other stores, this one is
 * migrated at start: Better Auth owns these tables and makes them itself, so
 * the version row is written in `store_meta` at that same point, for a new file.
 * Only a version row that says another version is refused, unchanged.
 */
function checkSqliteAuthStore(db: DatabaseSync): boolean {
  const existing = sqliteStoreMetaRow(db, SQLITE_AUTH_STORE_ID);
  if (existing !== null) {
    const message = layoutRefusal(
      'The SQLite authentication store',
      sqliteStoreMetaVersion(db, SQLITE_AUTH_STORE_ID),
      SQLITE_AUTH_STORE_VERSION,
    );
    if (message) throw new AuthStoreUnavailable(message);
    return false;
  }
  return true;
}

export function openSqliteAuthStore(path: string, fence: () => void): AuthStoreHandle {
  fence();
  mkdirSync(dirname(path), { recursive: true });
  fence();
  const database = new DatabaseSync(path, { timeout: 15_000 });
  /* Better Auth's Kysely dialect opens deferred `BEGIN` transactions, reads `"user"` under a shared lock, hashes the
     password asynchronously, and then inserts — a shared-to-reserved upgrade SQLite refuses at once (`SQLITE_BUSY`,
     ignoring `busy_timeout`) whenever two processes make accounts together. Taking the write lock up front lets every
     other writer wait out `timeout` cleanly while keeping `database instanceof DatabaseSync`. */
  Object.defineProperty(database, 'prepare', {
    value(this: DatabaseSync, sql: string) {
      return DatabaseSync.prototype.prepare.call(this, !this.isTransaction && /^\s*begin\s*;?\s*$/i.test(sql) ? 'BEGIN IMMEDIATE' : sql);
    },
    configurable: true,
    writable: true,
  });
  let closed = false;
  return {
    kind: 'sqlite',
    label: path,
    database,
    file: database,
    prepare: async (migrate) => {
      fence();
      database.exec('BEGIN IMMEDIATE');
      try {
        migrateLegacySqliteAuthMeta(database);
        const created = checkSqliteAuthStore(database);
        await migrate();
        if (created) {
          ensureSqliteStoreMeta(database, SQLITE_AUTH_STORE_ID, SQLITE_AUTH_STORE_VERSION);
        }
        database.exec('COMMIT');
      } catch (error) {
        if (database.isTransaction) database.exec('ROLLBACK');
        throw error;
      }
      fence();
    },
    close: () => {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}

type ClientClass = new (options: Record<string, unknown>) => PgQuery;
interface PoolModule {
  Pool?: new (options: Record<string, unknown>) => PgPool;
  Client?: ClientClass;
  default?: PoolModule;
}

/** A statement's cap on the store, on a session or in each transaction. */
const AUTH_STATEMENT_CAP_MS = 30_000;

/** Connections the store's pool holds: MISTRI_AUTH_POOL, 1 to 64, default 4. */
const DEFAULT_AUTH_POOL = 4;
const MAX_AUTH_POOL = 64;
export function authPoolSize(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.MISTRI_AUTH_POOL?.trim();
  if (!raw) return DEFAULT_AUTH_POOL;
  const size = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isInteger(size) && size >= 1 && size <= MAX_AUTH_POOL))
    throw new RangeError(`MISTRI_AUTH_POOL takes a whole number from 1 to ${MAX_AUTH_POOL}; "${raw}" is not one.`);
  return size;
}

/**
 * The driver's client, made safe behind a transaction-mode pooler: every
 * statement runs in a transaction that sets the store's search path and cap
 * with `SET LOCAL` (postgresPooler.ts), whether Better Auth's Kysely adapter,
 * pg-pool's own `pool.query` or the platform's observers sent it. A query
 * with a callback, as pg-pool's is, is answered through it. The client
 * pipelines (the pool's `pipeline`), so a statement and the transaction
 * around it leave together: one round trip where they were three.
 */
export function transactionPooledClient(Client: ClientClass): ClientClass {
  return class extends (Client as new (options: Record<string, unknown>) => PgQuery) {
    #scoped = transactionScoped(
      { query: (request: unknown, params?: unknown) => super.query(request as string, params as unknown[]) } as PgQuery,
      {
        role: 'write',
        capMs: AUTH_STATEMENT_CAP_MS,
        untrusted: false,
        searchPath: POSTGRES_AUTH_SEARCH_PATH,
        pipelines: true,
      },
    );
    override query(...args: unknown[]): never {
      const done = typeof args.at(-1) === 'function' ? (args.pop() as (error: unknown, result?: unknown) => void) : undefined;
      const request = args[0];
      /* A submittable (a cursor, a stream) runs on the session as the driver
         schedules it, outside any transaction this could open. */
      if (request && typeof request === 'object' && typeof (request as { submit?: unknown }).submit === 'function')
        throw new Error('The authentication store does not stream behind a transaction-mode pooler.');
      const pending = (this.#scoped.query as (request: unknown, params?: unknown) => Promise<unknown>)(request, args[1]);
      if (!done) return pending as never;
      pending.then(
        (result) => done(null, result),
        (error: unknown) => done(error),
      );
      return undefined as never;
    }
  } as unknown as ClientClass;
}

/**
 * The client every statement to the store leaves through, whoever sent it,
 * told to the store's kept reads before it leaves and when it is answered:
 * how a sign-out or a ban in this process drops what was kept
 * (authStoreReads.ts). Outermost, so it sees what the caller sent, not the
 * transaction a transaction-mode pooler's client wraps it in.
 */
export function observedClient(Client: ClientClass, reads: AuthStoreReads): ClientClass {
  return class extends (Client as new (options: Record<string, unknown>) => PgQuery & { on(event: 'end', listener: () => void): unknown }) {
    constructor(options: Record<string, unknown>) {
      super(options);
      this.on('end', () => reads.ended(this));
    }
    override query(...args: unknown[]): never {
      const request = args[0];
      const text =
        typeof request === 'string'
          ? request
          : request && typeof request === 'object' && typeof (request as { text?: unknown }).text === 'string'
            ? (request as { text: string }).text
            : undefined;
      const params =
        request && typeof request === 'object' && Array.isArray((request as { values?: unknown }).values)
          ? (request as { values: readonly unknown[] }).values
          : Array.isArray(args[1])
            ? (args[1] as readonly unknown[])
            : undefined;
      const answered = reads.statement(this, text, params);
      // Taken as the statement is sent: the call that sent it is the one told (storeFailureBeneath).
      const slot = failures.getStore();
      const done = args.at(-1);
      if (typeof done === 'function') {
        args[args.length - 1] = (error: unknown, result: unknown) => {
          answered();
          if (error) note(slot, error);
          (done as (error: unknown, result: unknown) => void)(error, result);
        };
      }
      let pending: unknown;
      try {
        pending = (super.query as (...given: unknown[]) => unknown)(...args);
      } catch (error) {
        answered();
        note(slot, error);
        throw error;
      }
      if (typeof done !== 'function') {
        if (pending && typeof (pending as Promise<unknown>).then === 'function')
          (pending as Promise<unknown>).then(answered, (error: unknown) => {
            answered();
            note(slot, error);
          });
        // A submittable (a cursor, a stream) says it is done by its events.
        else if (request && typeof (request as { once?: unknown }).once === 'function') {
          (request as { once(event: string, listener: () => void): void }).once('end', answered);
          (request as { once(event: string, listener: () => void): void }).once('error', answered);
        } else answered();
      }
      return pending as never;
    }
  } as unknown as ClientClass;
}

/**
 * The pool the store's statements are leased from, with a checkout it would not lend — every connection in use past
 * its wait, or the server refusing another — noted for the call that asked, as a statement's failure is
 * (storeFailureBeneath). Better Auth's adapter asks with the promise form; a callback (pool.query's own checkout)
 * answers its caller with the error itself.
 */
function witnessedPool(Pool: new (options: Record<string, unknown>) => PgPool): new (options: Record<string, unknown>) => PgPool {
  return class extends (Pool as unknown as new (options: Record<string, unknown>) => { connect(...args: unknown[]): unknown }) {
    override connect(...args: unknown[]): unknown {
      if (args.length) return super.connect(...args);
      const slot = failures.getStore();
      return (super.connect() as Promise<unknown>).catch((error: unknown) => {
        note(slot, error);
        throw error;
      });
    }
  } as unknown as new (options: Record<string, unknown>) => PgPool;
}

/**
 * How long the store's idle connections stay open, and the one kept through it. A session read leases a connection;
 * at the old thirty seconds the first read after a quiet spell reconnected (TCP, TLS, SCRAM and the two SETs), about
 * 185 to 260 ms on a hosted database, before a page's first byte. It takes the App pools' window (five minutes, or
 * MISTRI_POOL_IDLE) and keeps one backend warm, which holdConnections already counts as part of the pool's size.
 * Idle ones never hold the process open, so a one-shot mode that forgets to close still exits.
 */
export function authPoolIdle(size: number): { idleTimeoutMillis: number; min: number; allowExitOnIdle: true } {
  return { ...resolvePoolIdle({}, serverSettings(), 1, size), allowExitOnIdle: true };
}

interface SharedPostgresAuthPool {
  readonly key: string;
  readonly pool: PgPool;
  readonly reads: AuthStoreReads;
  readonly releaseBudget: () => void;
  refs: number;
  ended: boolean;
}

const sharedAuthPools = new Map<string, SharedPostgresAuthPool>();

export async function openPostgresAuthStore(url: string, features?: PostgresAuthFeatures): Promise<AuthStoreHandle> {
  const specifier = 'pg';
  const pg = (await import(specifier).catch(() => {
    throw new Error('A postgres:// authentication store needs the "pg" package. Install it with: npm install pg');
  })) as PoolModule;
  const Pool = pg.Pool ?? pg.default?.Pool;
  const Client = pg.Client ?? pg.default?.Client;
  if (!Pool || !Client) throw new Error('Could not find the Pool and Client exports in the "pg" package.');
  /* `search_path` is the whole of how Better Auth's unqualified table names
     land in the runtime schema; `public` is deliberately not on it, and
     `pg_catalog` is named first (see POSTGRES_AUTH_SEARCH_PATH). It was a
     startup `options` parameter until rc.1, which PgBouncer refuses or drops
     rather than carry to the server: behind it every Better Auth statement
     ran on the server's default path and failed with `relation "auth_user"
     does not exist`. On a
     session of our own, direct or through a session-mode pooler, it is set
     once as the client connects. Behind a transaction-mode pooler
     (`--pooler transaction`) nothing is set on a session, since a session
     setting stays on whichever server connection the pooler lent and
     follows it to the pooler's next client: each statement carries the path
     and the cap in its own transaction, as the App's pools do. Small and
     short-lived: with sessions read once per few seconds (authStoreReads.ts),
     a page's burst of calls is a read or two, and sign-in a few statements;
     MISTRI_AUTH_POOL sizes it where that is not enough. */
  const pooled = postgresPoolDefaults().pooler === 'transaction';
  const size = authPoolSize();
  const ttlMs = authReadTtlMs();
  const connectionOptions = pgConnectionOptions(url);
  const idle = authPoolIdle(size);
  const poolKey = JSON.stringify([connectionOptions, pooled, size, ttlMs, idle.idleTimeoutMillis, idle.min]);
  let shared = sharedAuthPools.get(poolKey);
  let created = false;
  if (!shared || shared.ended) {
    const reads = createAuthStoreReads(url, ttlMs);
    const pool = new (witnessedPool(Pool))({
      ...connectionOptions,
      max: size,
      connectionTimeoutMillis: 10_000,
      ...idle,
      Client: observedClient(pooled ? transactionPooledClient(Client) : Client, reads),
      ...(pooled ? { pipeline: true } : {}),
      onConnect: async (client: { query(text: string): Promise<unknown>; on(event: 'error', listener: () => void): unknown }) => {
        /* An idle client's error is the pool's to hear; a leased one's is its
           own. When the store's backends are ended under a lease (a failover,
           an administrator's pg_terminate_backend), node-postgres emits 'error'
           on that client, and an 'error' nobody hears ends the process — every
           App's sign-in and API with it. The query the client was running
           rejects with the same failure, and is answered there, as the store
           being unavailable. */
        client.on('error', () => {});
        if (!pooled)
          await client.query(`SET search_path TO ${POSTGRES_AUTH_SEARCH_PATH}; SET statement_timeout = ${AUTH_STATEMENT_CAP_MS}`);
      },
    });
    pool.on('error', () => {});
    /* Counted against its database's limit for as long as the pool lives (connectionBudget.ts). */
    const releaseBudget = holdConnections(url, size, async () => pool);
    /* Server timing (serverTiming.ts), when on: the store's checkouts and round trips, as `auth`. */
    timePoolCheckouts(pool, 'auth');
    (pool as unknown as { on(event: 'connect', listener: (client: object) => void): void }).on('connect', (client) =>
      timeClient(client, 'auth'),
    );
    shared = { key: poolKey, pool, reads, releaseBudget, refs: 0, ended: false };
    sharedAuthPools.set(poolKey, shared);
    created = true;
  }
  shared.refs += 1;
  const entry = shared;
  const { pool, reads } = entry;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    entry.refs -= 1;
    if (entry.refs > 0 || entry.ended) return;
    entry.ended = true;
    if (sharedAuthPools.get(entry.key) === entry) sharedAuthPools.delete(entry.key);
    entry.releaseBudget();
    void entry.pool.end().catch(() => {});
  };
  try {
    await attestPostgresAuthStore(pool, features);
  } catch (error) {
    close();
    throw error;
  }
  /* With server timing on, the round trip to the store, once, on a connection of its own. */
  if (created) {
    void probeRoundTrips(
      'auth',
      () =>
        new (Client as unknown as new (options: Record<string, unknown>) => ProbeClient)({
          ...connectionOptions,
          connectionTimeoutMillis: 10_000,
        }),
    );
  }
  return {
    kind: 'postgres',
    label: `postgresql auth store (the ${POSTGRES_AUTH_PREFIX} tables in schema ${RUNTIME_SCHEMA})`,
    database: pool,
    reads,
    /* Attested, not migrated: Better Auth's own migration is not run here.
       The layout it would plan against is exactly the one just attested. */
    prepare: async () => {
      await attestPostgresAuthStore(pool, features);
    },
    close,
  };
}
