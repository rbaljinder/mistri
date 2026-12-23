/**
 * Named PostgreSQL prepared statements on direct (session-mode) connections.
 *
 * Behind a transaction-mode pooler (PgBouncer `pooler: 'transaction'`), named
 * prepared statements are strictly disabled because consecutive transactions
 * can land on different server backends. On direct / session-mode connections,
 * however, every physical `pg.Client` stays bound to one PostgreSQL backend for
 * its lifetime, so reusing named plans skips server-side `Parse` + `Describe`
 * and lets PostgreSQL switch to generic plans on repeated queries.
 *
 * Safety invariants:
 * - Strictly opt-in at the pool checkout boundary ONLY when `pooler === 'session'`
 *   and `!destroyAfter`, and only for real `pg.Client` instances (preserving
 *   test doubles untouched).
 * - Only parameterized single DML/query statements (`SELECT`, `WITH`, `INSERT`,
 *   `UPDATE`, `DELETE`, no `;`, length <= 16 KiB, non-empty `values`). Simple
 *   protocol multi-statement messages (`BEGIN; LOCK ...; SELECT ...`) stay
 *   untouched, but for a standing statement at their end (keepStanding).
 * - Two-hit admission filter per client: one-off queries never allocate a
 *   server-side prepared statement.
 * - Bounded at 256 prepared statements per client; reaching the cap marks the
 *   client for `DEALLOCATE ALL` on its next idle checkout (never mid-transaction).
 * - DDL / schema-move invalidation bumps a global generation; on the next idle
 *   checkout each client that holds prepared statements runs `DEALLOCATE ALL`
 *   and advances its unique name prefix (`m<prefix>_<hash>`) so `node-postgres`'s
 *   internal `parsedStatements` table never collides with deallocated names.
 * - Disabled when `MISTRI_PG_PREPARED=off`.
 */
import { createHash } from 'node:crypto';
import type { PgQuery, PgResult } from './postgresPool.js';
import { recordCacheOp } from './poolMetrics.js';

const MAX_PREPARED_PER_CLIENT = 256;
const MAX_SEEN_PER_CLIENT = 512;
const MAX_SQL_LENGTH = 16_384;
const MAX_HASH_CACHE = 4_096;

const PREPARABLE = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i;
/* Wildcard projections (`SELECT *`, `RETURNING *`) change result row descriptor whenever an external
   session adds or drops a column, triggering PG 0A000 (`cached plan must not change result type`)
   mid-transaction. Skip naming them so external DDL never aborts a warm write transaction. */
const WILDCARD_RESULT = /\b(?:SELECT|RETURNING)\s+\*/i;
const PLAN_INVALIDATED_CODES = new Set(['0A000', '26000', '42P01', '42703']);

interface ClientPreparedState {
  gen: number;
  prefix: number;
  needsReset: boolean;
  serverPreparedCount: number;
  lastEpoch?: string;
  readonly seen: Set<string>;
  readonly prepared: Map<string, string>;
}

let globalGen = 0;
let globalPrefix = 0;
const states = new WeakMap<object, ClientPreparedState>();
const wrappedClients = new WeakMap<object, PgQuery>();
const hashes = new Map<string, string>();

/** Enabled by default on direct connections unless `MISTRI_PG_PREPARED=off`. */
export function preparedStatementsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MISTRI_PG_PREPARED?.trim().toLowerCase();
  return raw !== 'off' && raw !== '0' && raw !== 'false';
}

const arrayModeClients = new WeakSet<object>();

/** True for a real `node-postgres` Client (carries `connection.parsedStatements`). */
export function isRealPgClient(client: object): boolean {
  const conn = (client as { connection?: { parsedStatements?: unknown } }).connection;
  return Boolean(conn && typeof conn === 'object' && 'parsedStatements' in conn);
}

/** Mark a thin wrapper around a real PG client as supporting `rowMode: 'array'`. */
export function markArrayRowMode(client: object): void {
  arrayModeClients.add(client);
}

/** True when a client (raw or wrapped by `preparedClient`) supports `node-postgres` `rowMode: 'array'`. */
export function supportsArrayRowMode(client: object): boolean {
  return isRealPgClient(client) || arrayModeClients.has(client);
}

/** Invalidate cached prepared statements across all pooled direct clients (e.g., after DDL). */
export function invalidatePreparedStatements(): void {
  globalGen += 1;
}

/** Test/diagnostics snapshot of a physical client's prepared statement state. */
export function preparedClientStats(client: object): Readonly<{ prepared: number; seen: number; needsReset: boolean; gen: number }> {
  const state = states.get(client);
  return {
    prepared: state?.prepared.size ?? 0,
    seen: state?.seen.size ?? 0,
    needsReset: state?.needsReset ?? false,
    gen: state?.gen ?? globalGen,
  };
}

function stateOf(client: object): ClientPreparedState {
  let state = states.get(client);
  if (!state) {
    state = { gen: globalGen, prefix: ++globalPrefix, needsReset: false, serverPreparedCount: 0, seen: new Set(), prepared: new Map() };
    states.set(client, state);
  }
  return state;
}

function hashOf(text: string): string {
  let digest = hashes.get(text);
  if (digest !== undefined) return digest;
  digest = createHash('sha256').update(text).digest('base64url').slice(0, 22);
  if (hashes.size >= MAX_HASH_CACHE) hashes.delete(hashes.keys().next().value!);
  hashes.set(text, digest);
  return digest;
}

function eligible(text: string, values: readonly unknown[] | undefined): boolean {
  return (
    values !== undefined &&
    text.length <= MAX_SQL_LENGTH &&
    !text.includes(';') &&
    PREPARABLE.test(text) &&
    !WILDCARD_RESULT.test(text) &&
    !text.includes('AS epoch') &&
    !text.includes('AS digest')
  );
}

function observePrologueEpoch(state: ClientPreparedState, result: unknown): void {
  const last = Array.isArray(result) ? result.at(-1) : result;
  const rows = (last as { rows?: readonly Record<string, unknown>[] } | null)?.rows;
  if (!rows || rows.length !== 1) return;
  const row = rows[0];
  const marker = typeof row?.epoch === 'string' ? row.epoch : typeof row?.digest === 'string' ? row.digest : undefined;
  if (!marker) return;
  if (state.lastEpoch !== undefined && state.lastEpoch !== marker) {
    if (state.serverPreparedCount > 0) state.needsReset = true;
    state.prepared.clear();
    state.seen.clear();
    state.prefix = ++globalPrefix;
    invalidatePreparedStatements();
  }
  state.lastEpoch = marker;
}

/* A standing statement takes no parameters and ends the message that begins a transaction, so it costs no round trip
   of its own; and in such a message (the simple protocol) no name can be given to it, so the server planned it whole
   every time. SQL's own PREPARE can: from its second time on a connection it is `EXECUTE <name>` in the same place.
   The catalog digest is why (postgresCatalogDigest.ts): two dozen catalogs joined, 2 to 3 ms of it the plan. */
const standing = new Map<string, string>();
/* A connection that says a name it was given is not there, or is taken, is not one server session, whatever it was
   configured as: a transaction-mode pooler nobody declared. Every opening after it would fail once and begin again,
   so the process stops naming them; what it sends instead is what it always sent. */
const NOT_ONE_SESSION = new Set(['26000', '42P05']);
let standingRefused = false;

/** Have `text`, one statement without parameters, prepared where it ends a message on a direct connection. `says` is
    what the message calls it in its place, for whoever reads the server's log or the dev observer. */
export function keepStanding(text: string, says: string): void {
  standing.set(text, says);
}

/** The standing statement a message ends with. */
function standingIn(text: string): string | undefined {
  if (standingRefused) return undefined;
  for (const statement of standing.keys()) if (text.length >= statement.length && text.endsWith(statement)) return statement;
  return undefined;
}

type Answer = PgResult<Record<string, unknown>>;

/** `text`, which ends with `statement`, sent with that statement by its name; answered as `text` itself would be. */
async function throughStanding(client: PgQuery, state: ClientPreparedState, text: string, statement: string): Promise<Answer> {
  let name = state.prepared.get(statement);
  const first = name === undefined;
  if (name === undefined) {
    // As any other statement is: from its second time, and never past the cap or while a flush is due.
    if (!state.seen.has(statement)) {
      state.seen.add(statement);
      return client.query(text);
    }
    if (state.serverPreparedCount >= MAX_PREPARED_PER_CLIENT || state.needsReset || state.gen !== globalGen) {
      state.needsReset = true;
      return client.query(text);
    }
    name = `m${state.prefix}_${hashOf(statement)}`;
    state.prepared.set(statement, name);
    state.serverPreparedCount += 1;
    state.seen.delete(statement);
  }
  recordCacheOp('pg_prepared', first ? 'miss' : 'hit');
  const before = text.slice(0, -statement.length);
  // Quoted: the hash in it is base64url, whose hyphen and capitals an identifier written bare does not keep.
  const as = `"${name}"`;
  try {
    const answered: unknown = await client.query(
      `${before}${first ? `PREPARE ${as} AS ${statement}; ` : ''}EXECUTE ${as} /* ${standing.get(statement)} */`,
    );
    if (!first || !Array.isArray(answered)) return answered as Answer;
    // The PREPARE answers too, and the caller counts the answers of the message it wrote.
    const own = answered.filter((_, index) => index !== answered.length - 2);
    return (own.length === 1 ? own[0] : own) as Answer;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const refused = typeof code === 'string' && NOT_ONE_SESSION.has(code);
    if (refused) standingRefused = true;
    /* Which statement of the message failed is not said. A name already in use stands, whatever a LOCK before it
       said; one given in this very message may or may not have been taken, so the client is flushed before its next lease. */
    if (first || refused) {
      if (state.prepared.delete(statement)) recordCacheOp('pg_prepared', 'evict');
      state.needsReset = true;
    }
    throw error;
  }
}

/** Synchronous check: true only when `syncPreparedClient` actually has work to do. */
export function needsPreparedSync(client: object): boolean {
  const state = states.get(client);
  return state !== undefined && (state.needsReset || state.gen !== globalGen);
}

/**
 * Flush server-side prepared statements on an idle client before a new checkout
 * begins whenever global DDL invalidation moved or the client hit its plan cap.
 * No-op (0 queries) when the client has no prepared statements or is current.
 */
export async function syncPreparedClient(client: PgQuery): Promise<void> {
  const state = states.get(client);
  if (!state) return;
  const targetGen = globalGen;
  if (!state.needsReset && state.gen === targetGen) return;
  state.prepared.clear();
  state.seen.clear();
  state.prefix = ++globalPrefix;
  if (state.serverPreparedCount > 0) {
    recordCacheOp('pg_prepared', 'evict');
    await client.query('DEALLOCATE ALL');
    state.serverPreparedCount = 0;
  }
  state.needsReset = false;
  state.gen = targetGen;
}

/**
 * Wrap a direct (session-mode) `PgClient` so repeated parameterized DML/query
 * statements are automatically named with a 2-hit admission filter and bounded
 * per-client plan count. Cached per physical client so warm checkouts allocate nothing.
 */
export function preparedClient(client: PgQuery): PgQuery {
  const cached = wrappedClients.get(client);
  if (cached) return cached;
  const state = stateOf(client);
  function query(text: string, params?: unknown[]): Promise<PgResult<Record<string, unknown>>>;
  function query(config: {
    text: string;
    values?: unknown[];
    rowMode?: string;
    queryMode?: 'extended';
    name?: string;
  }): Promise<PgResult<unknown[]>>;
  function query(
    request:
      | string
      | {
          text: string;
          values?: unknown[];
          rowMode?: string;
          queryMode?: 'extended';
          name?: string;
        },
    params?: unknown[],
  ): Promise<PgResult<Record<string, unknown>> | PgResult<unknown[]>> {
    const isString = typeof request === 'string';
    const text = isString ? request : request.text;
    const values = isString ? params : request.values;
    if (isString && values === undefined) {
      const statement = standingIn(text);
      if (statement !== undefined) return throughStanding(client, state, text, statement);
    }
    const alreadyNamed = !isString && request.name !== undefined;
    let name: string | undefined;
    let wasPrepared = false;
    if (!alreadyNamed && values !== undefined) {
      name = state.prepared.get(text);
      wasPrepared = name !== undefined;
    }
    if (!wasPrepared) {
      if (alreadyNamed || !eligible(text, values)) {
        const pending = isString ? client.query(request, params) : client.query(request);
        if (isString && values === undefined && (text.includes('AS epoch') || text.includes('AS digest'))) {
          return pending.then((res) => {
            observePrologueEpoch(state, res);
            return res;
          });
        }
        return pending;
      }
      if (state.seen.has(text)) {
        if (
          state.prepared.size < MAX_PREPARED_PER_CLIENT &&
          state.serverPreparedCount < MAX_PREPARED_PER_CLIENT &&
          !state.needsReset &&
          state.gen === globalGen
        ) {
          name = `m${state.prefix}_${hashOf(text)}`;
          state.prepared.set(text, name);
          state.serverPreparedCount += 1;
          state.seen.delete(text);
        } else {
          state.needsReset = true;
        }
      } else {
        if (state.seen.size >= MAX_SEEN_PER_CLIENT) state.seen.clear();
        state.seen.add(text);
      }
    }
    recordCacheOp('pg_prepared', wasPrepared ? 'hit' : 'miss');
    if (name === undefined) {
      return isString ? client.query(request, params) : client.query(request);
    }
    const config = isString ? { text, values, name } : { ...request, name };
    return (
      client.query(config as { text: string; values?: unknown[]; rowMode?: string; queryMode?: 'extended' }) as Promise<
        PgResult<Record<string, unknown>> | PgResult<unknown[]>
      >
    ).catch((error: unknown) => {
      if (state.prepared.delete(text)) recordCacheOp('pg_prepared', 'evict');
      state.needsReset = true;
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && PLAN_INVALIDATED_CODES.has(code)) invalidatePreparedStatements();
      throw error;
    });
  }
  const wrapped = Object.freeze({ query });
  if (isRealPgClient(client)) arrayModeClients.add(wrapped);
  wrappedClients.set(client, wrapped);
  return wrapped;
}
