/** Private native read-snapshot shape owner. Locks and native catalog identity
 * are evidence of source shape, never caller authorization or an ACL fence.
 * Only PostgresAdapter supplies the snapshot runner in production. */
import { POSTGRES_STYLE, Refusal, TransactionOperations, type SqlFragment, type QueryResult } from './adapter.js';
import type { PostgresReadSnapshot } from './postgres.js';
import { snapshot } from './commands/canonicalJson.js';
import { assertScopeCatalog, captureScopeCatalog } from '../shared/scopeCatalog.js';
import type { DatabaseSchema } from '../shared/schema.js';
import { isProxy } from 'node:util/types';
export { isTrustedSnapshotRows, isTrustedSnapshotTuples } from './postgresReadSnapshot.js';

export interface PostgresReadDependency {
  readonly schema: string;
  readonly name: string;
}
export interface PinnedPostgresRead {
  readonly schema: DatabaseSchema;
  assertCurrent(): void;
  execute(statement: SqlFragment, hint?: { binary?: true; numericColumns?: readonly string[]; tupleRows?: true }): Promise<QueryResult>;
}
export interface PinnedPostgresReadOwner {
  readonly schema: DatabaseSchema;
  withSnapshot<T>(callback: (read: PinnedPostgresRead) => Promise<T>, options?: { readonly singleStatement?: boolean }): Promise<T>;
  /** Whether a snapshot has seen these tables differ from the baseline: then
   * no later one will match, and an owner holding several may retire them all. */
  drifted(): boolean;
  retire(): Promise<void>;
}
/** Default TTL for API read token + pinned catalog trust cache (MISTRI_API_READ_CACHE, 0 to 300s; 0 = strict per-request). */
export const DEFAULT_API_READ_CACHE_TTL_MS = 30_000;
const MAX_API_READ_CACHE_S = 300;
const SCHEMA_DRIFT_CODES = new Set(['42P01', '42703', '0A000', '42804', '42P10']);

export function apiReadCacheTtlMs(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.MISTRI_API_READ_CACHE?.trim();
  if (!raw) return DEFAULT_API_READ_CACHE_TTL_MS;
  const seconds = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(seconds >= 0 && seconds <= MAX_API_READ_CACHE_S))
    throw new RangeError(`MISTRI_API_READ_CACHE takes seconds from 0 to ${MAX_API_READ_CACHE_S}; "${raw}" is not one.`);
  return Math.round(seconds * 1000);
}

type Runner = <T>(run: (snapshot: PostgresReadSnapshot) => Promise<T>) => Promise<T>;
type FastReadRunner = <T>(run: (execute: PinnedPostgresRead['execute'], assertCurrent: () => void) => Promise<T>) => Promise<T>;
const refuse = (): never => {
  throw new Refusal('The pinned PostgreSQL read snapshot is unavailable.');
};
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const id = (value: PostgresReadDependency) => JSON.stringify([value.schema, value.name]);

const LONE_SURROGATE = /\p{Cs}/u;

const capturedFragments = new WeakSet<object>();
const validatedSqlText = new Set<string>();
const VALIDATED_SQL_TEXT_CAP = 512;

function isValidSqlText(text: string): boolean {
  if (validatedSqlText.has(text)) return true;
  if (LONE_SURROGATE.test(text)) return false;
  if (validatedSqlText.size >= VALIDATED_SQL_TEXT_CAP) {
    validatedSqlText.delete(validatedSqlText.keys().next().value!);
  }
  validatedSqlText.add(text);
  return true;
}

/** Fast capture for plain `{ text, params }` SQL fragments with scalar params, avoiding canonical JSON stringification on every query. */
function captureSqlFragment(statement: unknown): SqlFragment {
  if (statement && typeof statement === 'object' && capturedFragments.has(statement)) {
    return statement as SqlFragment;
  }
  if (statement && typeof statement === 'object' && !Array.isArray(statement) && !isProxy(statement)) {
    const proto = Object.getPrototypeOf(statement);
    if (proto === Object.prototype || proto === null) {
      const keys = Reflect.ownKeys(statement);
      if (keys.length === 2) {
        const textDesc = Object.getOwnPropertyDescriptor(statement, 'text');
        const paramsDesc = Object.getOwnPropertyDescriptor(statement, 'params');
        if (
          textDesc?.enumerable &&
          Object.hasOwn(textDesc, 'value') &&
          typeof textDesc.value === 'string' &&
          paramsDesc?.enumerable &&
          Object.hasOwn(paramsDesc, 'value') &&
          Array.isArray(paramsDesc.value) &&
          !isProxy(paramsDesc.value) &&
          Object.getPrototypeOf(paramsDesc.value) === Array.prototype
        ) {
          const text = textDesc.value;
          const rawParams = paramsDesc.value;
          let budget = 1_048_576 - 24 - text.length * 3;
          if (budget >= 0 && isValidSqlText(text) && rawParams.length <= 2048) {
            const params: unknown[] = Array.from({ length: rawParams.length });
            let fastOk = true;
            for (let i = 0; i < rawParams.length; i++) {
              const d = Object.getOwnPropertyDescriptor(rawParams, i);
              if (!d?.enumerable || !Object.hasOwn(d, 'value')) {
                fastOk = false;
                break;
              }
              const v = d.value;
              if (v === null || typeof v === 'boolean') {
                budget -= 6;
                params[i] = v;
              } else if (typeof v === 'number') {
                if (!Number.isFinite(v)) {
                  fastOk = false;
                  break;
                }
                budget -= 24;
                params[i] = Object.is(v, -0) ? 0 : v;
              } else if (typeof v === 'string') {
                budget -= v.length * 3 + 3;
                if (budget < 0 || LONE_SURROGATE.test(v)) {
                  fastOk = false;
                  break;
                }
                params[i] = v;
              } else {
                fastOk = false;
                break;
              }
              if (budget < 0) {
                fastOk = false;
                break;
              }
            }
            if (fastOk) {
              const frozen = Object.freeze({ text, params: Object.freeze(params) }) as unknown as SqlFragment;
              capturedFragments.add(frozen as object);
              if (Object.isFrozen(statement) && Object.isFrozen(rawParams)) capturedFragments.add(statement);
              return frozen;
            }
          }
        }
      }
    }
  }
  return snapshot(statement, 1048576).value as unknown as SqlFragment;
}

function captureExecuteHint(hint?: {
  binary?: true;
  numericColumns?: readonly string[];
  tupleRows?: true;
}): { binary?: true; numericColumns?: readonly string[]; tupleRows?: true } | undefined {
  if (!hint) return undefined;
  const binary = hint.binary === true ? (true as const) : undefined;
  const tupleRows = hint.tupleRows === true ? (true as const) : undefined;
  const numericColumns =
    Array.isArray(hint.numericColumns) && hint.numericColumns.length
      ? Object.freeze(hint.numericColumns.filter((col): col is string => typeof col === 'string'))
      : undefined;
  if (!binary && !tupleRows && !numericColumns?.length) return undefined;
  return {
    ...(binary ? { binary } : {}),
    ...(tupleRows ? { tupleRows } : {}),
    ...(numericColumns?.length ? { numericColumns } : {}),
  };
}

function dependencies(raw: readonly PostgresReadDependency[]): readonly PostgresReadDependency[] {
  const value = snapshot(raw, 65536).value;
  if (!Array.isArray(value) || !value.length || value.length > 128) return refuse();
  const captured = value
    .map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join(',') !== 'name,schema') return refuse();
      const valid = (text: unknown): text is string =>
        typeof text === 'string' && text.length > 0 && Buffer.byteLength(text) <= 63 && !/[\p{Cc}\p{Cs}]/u.test(text);
      if (!valid(item.schema) || !valid(item.name) || item.schema === 'information_schema' || item.schema.startsWith('pg_'))
        return refuse();
      return Object.freeze({ schema: item.schema, name: item.name });
    })
    .sort((a, b) => order(a.schema, b.schema) || order(a.name, b.name));
  if (new Set(captured.map(id)).size !== captured.length) return refuse();
  return Object.freeze(captured);
}

export function lockPinnedReadDependenciesSql(raw: readonly PostgresReadDependency[]): string {
  const wanted = dependencies(raw);
  return `LOCK TABLE ${wanted.map((at) => `ONLY ${POSTGRES_STYLE.quote(at.schema)}.${POSTGRES_STYLE.quote(at.name)}`).join(', ')} IN ACCESS SHARE MODE`;
}

const FACTS = `SELECT n.nspname AS schema, c.relname AS name, c.oid::text AS oid,
  c.relkind::text AS kind, c.relpersistence::text AS persistence,
  c.relispartition AS partition, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
  EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid=c.oid OR i.inhparent=c.oid) AS inheritance,
  EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class=c.oid) AS rules,
  EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid) AS policies,
  COALESCE((SELECT json_agg(json_build_object('name', a.attname, 'number', a.attnum,
    'typeOid', a.atttypid::text, 'type', t.typname, 'typeSchema', tn.nspname, 'typeKind', t.typtype,
    'modifier', a.atttypmod, 'notnull', a.attnotnull, 'dropped', a.attisdropped,
    'generated', a.attgenerated, 'identity', a.attidentity, 'collation', a.attcollation::text) ORDER BY a.attnum)
    FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
    LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid=t.typnamespace
    WHERE a.attrelid=c.oid AND a.attnum>0), '[]'::json) AS columns,
  COALESCE((SELECT json_agg(json_build_object('oid', p.oid::text, 'index', p.conindid::text,
    'keys', p.conkey, 'valid', i.indisvalid, 'ready', i.indisready, 'deferrable', p.condeferrable))
    FROM pg_catalog.pg_constraint p JOIN pg_catalog.pg_index i ON i.indexrelid=p.conindid
    WHERE p.conrelid=c.oid AND p.contype='p'), '[]'::json) AS primary,
  COALESCE((SELECT json_agg(json_build_object('oid', fk.oid::text, 'name', fk.conname,
    'keys', fk.conkey, 'refSchema', rn.nspname, 'refName', rc.relname, 'refKeys', fk.confkey) ORDER BY fk.conname COLLATE "C", fk.oid)
    FROM pg_catalog.pg_constraint fk
    JOIN pg_catalog.pg_class rc ON rc.oid=fk.confrelid
    JOIN pg_catalog.pg_namespace rn ON rn.oid=rc.relnamespace
    WHERE fk.conrelid=c.oid AND fk.contype='f'), '[]'::json) AS fkeys
 FROM unnest($1::text[], $2::text[]) AS w(schema, name)
 JOIN pg_catalog.pg_namespace n ON n.nspname=w.schema
 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=w.name
 ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`;

// Compact per-snapshot catalog fingerprint used after baseline full FACTS validation on native Postgres.
// Captures every relation flag, column OID/type/modifier/nullability/collation/generated/identity, and
// primary/foreign-key constraint + referenced target name without scanning pg_type or building nested JSON.
const FACTS_FAST = `SELECT n.nspname AS schema, c.relname AS name,
  c.oid::text || E'\\x1f' ||
  c.relkind::text || c.relpersistence::text || c.relispartition::text || c.relrowsecurity::text || c.relforcerowsecurity::text || E'\\x1f' ||
  (EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid=c.oid OR i.inhparent=c.oid))::text ||
  (EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class=c.oid))::text ||
  (EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid))::text || E'\\x1f' ||
  COALESCE((SELECT string_agg(
    a.attnum::text || ':' || a.attname || ':' || a.atttypid::text || ':' || a.atttypmod::text || ':' ||
    a.attnotnull::text || ':' || a.attisdropped::text || ':' || a.attgenerated::text || ':' ||
    a.attidentity::text || ':' || a.attcollation::text, E'\\x1e' ORDER BY a.attnum)
    FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0), '') || E'\\x1f' ||
  COALESCE((SELECT string_agg(
    p.oid::text || ':' || p.contype::text || ':' || p.conname || ':' || p.conindid::text || ':' ||
    p.conkey::text || ':' || COALESCE(p.confrelid::text, '') || ':' || COALESCE(p.confkey::text, '') || ':' ||
    p.condeferrable::text || ':' || COALESCE(i.indisvalid::text, '') || ':' || COALESCE(i.indisready::text, '') || ':' ||
    COALESCE(rn.nspname || '.' || rc.relname, ''), E'\\x1e' ORDER BY p.oid)
    FROM pg_catalog.pg_constraint p
    LEFT JOIN pg_catalog.pg_index i ON p.contype='p' AND i.indexrelid=p.conindid
    LEFT JOIN pg_catalog.pg_class rc ON p.contype='f' AND rc.oid=p.confrelid
    LEFT JOIN pg_catalog.pg_namespace rn ON rn.oid=rc.relnamespace
    WHERE p.conrelid=c.oid AND p.contype IN ('p', 'f')), '') AS fp
 FROM unnest($1::text[], $2::text[]) AS w(schema, name)
 JOIN pg_catalog.pg_namespace n ON n.nspname=w.schema
 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=w.name
 ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`;

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : refuse();
const oid = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,9}(?![\s\S])/.test(value) && BigInt(value) <= 4294967295n;
const TYPES = new Set([
  'int2',
  'int4',
  'int8',
  'float4',
  'float8',
  'text',
  'varchar',
  'bpchar',
  'bool',
  'date',
  'timestamp',
  'timestamptz',
]);

async function ensureLocked(lease: PostgresReadSnapshot, wanted: readonly PostgresReadDependency[], current: () => void) {
  if (lease.prologue !== undefined) return;
  await lease.client.query(
    `LOCK TABLE ${wanted.map((at) => `ONLY ${POSTGRES_STYLE.quote(at.schema)}.${POSTGRES_STYLE.quote(at.name)}`).join(', ')} IN ACCESS SHARE MODE`,
  );
  current();
}

async function captureFastFacts(
  lease: PostgresReadSnapshot,
  wanted: readonly PostgresReadDependency[],
  schemas: readonly string[],
  names: readonly string[],
  current: () => void,
  skipLock = false,
): Promise<string | undefined> {
  if (!skipLock) await ensureLocked(lease, wanted, current);
  const rows = (await lease.client.query(FACTS_FAST, [schemas, names])).rows;
  current();
  if (!Array.isArray(rows) || rows.length !== wanted.length) return undefined;
  const parts: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') return undefined;
    const rec = row as Record<string, unknown>;
    if (typeof rec.schema !== 'string' || typeof rec.name !== 'string' || typeof rec.fp !== 'string') return undefined;
    parts.push(`${rec.schema}\x1f${rec.name}\x1f${rec.fp}`);
  }
  return parts.join('\x1d');
}

async function captureFacts(
  lease: PostgresReadSnapshot,
  wanted: readonly PostgresReadDependency[],
  schemas: readonly string[],
  names: readonly string[],
  current: () => void,
) {
  if (typeof lease.assertCurrent !== 'function') return refuse();
  const ownerCurrent = current;
  current = () => {
    ownerCurrent();
    lease.assertCurrent!();
  };
  current();
  await ensureLocked(lease, wanted, current);
  const rows = snapshot((await lease.client.query(FACTS, [schemas, names])).rows, 1048576).value;
  current();
  if (!Array.isArray(rows) || rows.length !== wanted.length) return refuse();
  const seen = new Set<string>();
  let hasFkeys = true;
  for (const value of rows) {
    const row = record(value),
      key = JSON.stringify([row.schema, row.name]);
    if (
      !wanted.some((at) => id(at) === key) ||
      seen.has(key) ||
      !oid(row.oid) ||
      row.kind !== 'r' ||
      row.persistence !== 'p' ||
      ['partition', 'rls', 'force', 'inheritance', 'rules', 'policies'].some((field) => row[field] !== false) ||
      !Array.isArray(row.columns) ||
      !row.columns.length ||
      !Array.isArray(row.primary) ||
      row.primary.length !== 1
    )
      return refuse();
    if (!Array.isArray(row.fkeys)) hasFkeys = false;
    seen.add(key);
    const numbers = new Set<number>(),
      namesSet = new Set<string>();
    for (const value of row.columns) {
      const column = record(value);
      if (
        typeof column.name !== 'string' ||
        !column.name ||
        namesSet.has(column.name) ||
        !Number.isSafeInteger(column.number) ||
        Number(column.number) < 1 ||
        numbers.has(Number(column.number)) ||
        !oid(column.typeOid) ||
        column.typeSchema !== 'pg_catalog' ||
        column.typeKind !== 'b' ||
        typeof column.type !== 'string' ||
        !TYPES.has(column.type) ||
        column.dropped !== false ||
        // A generated column ('s' stored, 'v' virtual) is read like any other: the database computes it from the row.
        !['', 's', 'v'].includes(String(column.generated)) ||
        !['', 'a', 'd'].includes(String(column.identity)) ||
        !Number.isSafeInteger(column.modifier) ||
        typeof column.notnull !== 'boolean' ||
        typeof column.collation !== 'string' ||
        !/^(?:0|[1-9][0-9]{0,9})(?![\s\S])/.test(column.collation)
      )
        return refuse();
      namesSet.add(column.name);
      numbers.add(Number(column.number));
    }
    const columns = row.columns;
    const primary = record(row.primary[0]);
    if (
      !oid(primary.oid) ||
      !oid(primary.index) ||
      primary.valid !== true ||
      primary.ready !== true ||
      primary.deferrable !== false ||
      !Array.isArray(primary.keys) ||
      !primary.keys.length ||
      new Set(primary.keys).size !== primary.keys.length ||
      primary.keys.some(
        (key) =>
          typeof key !== 'number' ||
          !numbers.has(key) ||
          !columns.some((value) => record(value).number === key && record(value).notnull === true),
      )
    )
      return refuse();
  }
  return { facts: snapshot(rows, 1048576).json, hasFkeys, current };
}

async function capture(
  lease: PostgresReadSnapshot,
  wanted: readonly PostgresReadDependency[],
  schemas: readonly string[],
  names: readonly string[],
  current: () => void,
  withFast = false,
) {
  /* Pipeline describe() beside captureFacts() so PG executes both metadata reads in overlapping RTTs. */
  const describedPromise = lease.describe().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const checked = await captureFacts(lease, wanted, schemas, names, current);
  const fastFacts = withFast && checked.hasFkeys ? await captureFastFacts(lease, wanted, schemas, names, checked.current, true) : undefined;
  const describedOutcome = await describedPromise;
  if (!describedOutcome.ok) throw describedOutcome.error;
  const described = describedOutcome.value;
  checked.current();
  const selected = described.tables.filter((table) => wanted.some((at) => at.schema === table.schema && at.name === table.name));
  if (described.dialect !== 'postgres' || selected.length !== wanted.length) return refuse();
  const selectedIds = new Set(selected.map((table) => table.id));
  if (described.foreignKeys.some((fk) => selectedIds.has(fk.from.table) && !selectedIds.has(fk.to.table))) return refuse();
  const schema = captureScopeCatalog({
    ...described,
    label: 'Pinned PostgreSQL read',
    readAt: '',
    tables: selected,
    foreignKeys: described.foreignKeys.filter((fk) => selectedIds.has(fk.from.table) && selectedIds.has(fk.to.table)),
  });
  return { facts: checked.facts, hasFkeys: checked.hasFkeys, fastFacts, schema };
}

/** Adapter-only construction seam. Baseline is captured from that adapter's
 * native transaction, not accepted as a caller-authored schema/hash. Callback
 * code is trusted and must not await retirement of its own active operation. */
export async function createPinnedPostgresReadOwner(
  run: Runner,
  raw: readonly PostgresReadDependency[],
  assertCurrent: () => void,
  fastRun?: FastReadRunner,
): Promise<PinnedPostgresReadOwner> {
  if (
    typeof run !== 'function' ||
    isProxy(run) ||
    typeof assertCurrent !== 'function' ||
    isProxy(assertCurrent) ||
    (fastRun !== undefined && (typeof fastRun !== 'function' || isProxy(fastRun)))
  )
    return refuse();
  const wanted = dependencies(raw),
    wantedSchemas = Object.freeze(wanted.map((at) => at.schema)),
    wantedNames = Object.freeze(wanted.map((at) => at.name)),
    pending = new Set<Promise<unknown>>(),
    catalogTrustMs = apiReadCacheTtlMs();
  let retired = false,
    drift = false,
    lastVerifiedAt = 0;
  let revalidating: Promise<void> | undefined;
  const current = () => {
    if (retired) return refuse();
    assertCurrent();
    if (retired) return refuse();
  };
  current();
  const baseline = await run((lease) => capture(lease, wanted, wantedSchemas, wantedNames, current, true));
  lastVerifiedAt = Date.now();
  current();
  return Object.freeze({
    schema: baseline.schema,
    withSnapshot: <T>(callback: (read: PinnedPostgresRead) => Promise<T>, options?: { readonly singleStatement?: boolean }): Promise<T> => {
      const work = Promise.resolve().then(async () => {
        current();
        if (typeof callback !== 'function' || isProxy(callback)) return refuse();
        if (options?.singleStatement !== false && catalogTrustMs > 0 && fastRun && baseline.fastFacts !== undefined) {
          const now = Date.now();
          if (!(now >= lastVerifiedAt && now - lastVerifiedAt < catalogTrustMs)) {
            if (!revalidating) {
              const flight = run(async (lease) => {
                current();
                if (typeof lease.assertCurrent !== 'function') return refuse();
                const leaseCurrent = () => {
                  current();
                  lease.assertCurrent!();
                };
                leaseCurrent();
                const observedFast = await captureFastFacts(lease, wanted, wantedSchemas, wantedNames, leaseCurrent);
                leaseCurrent();
                if (observedFast !== baseline.fastFacts) {
                  drift = true;
                  return refuse();
                }
                lastVerifiedAt = Date.now();
              }).finally(() => {
                if (revalidating === flight) revalidating = undefined;
              });
              revalidating = flight;
            }
            await revalidating;
            current();
          }
          const MULTI_STATEMENT_FALLBACK = Symbol('multi-statement-fallback');
          try {
            const result = await fastRun(async (exec, checkoutCurrent) => {
              current();
              checkoutCurrent();
              let active = true;
              let executed = 0;
              let multiStatement = false;
              let inflight: Promise<unknown> | undefined;
              const held = () => {
                current();
                if (!active) return refuse();
                checkoutCurrent();
              };
              try {
                const output = await callback(
                  Object.freeze({
                    schema: baseline.schema,
                    assertCurrent: held,
                    execute: (statement: SqlFragment, hint?: { binary?: true; numericColumns?: readonly string[] }) => {
                      if (executed >= 1) {
                        multiStatement = true;
                        return Promise.reject(MULTI_STATEMENT_FALLBACK);
                      }
                      executed += 1;
                      const captured = captureSqlFragment(statement);
                      const capturedHint = captureExecuteHint(hint);
                      const op = (async () => {
                        held();
                        try {
                          const res = await exec(captured, capturedHint);
                          held();
                          return res;
                        } catch (error) {
                          const code =
                            error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
                              ? (error as { code: string }).code
                              : undefined;
                          if (code && SCHEMA_DRIFT_CODES.has(code)) lastVerifiedAt = 0;
                          throw error;
                        }
                      })();
                      inflight = op;
                      void op.then(
                        () => {
                          if (inflight === op) inflight = undefined;
                        },
                        () => {
                          if (inflight === op) inflight = undefined;
                        },
                      );
                      return op;
                    },
                  }),
                );
                if (multiStatement) throw MULTI_STATEMENT_FALLBACK;
                held();
                if (inflight) await Promise.allSettled([inflight]);
                held();
                return output;
              } finally {
                active = false;
                if (inflight) await Promise.allSettled([inflight]);
              }
            });
            current();
            return result;
          } catch (error) {
            if (error !== MULTI_STATEMENT_FALLBACK) throw error;
            current();
          }
        }
        const result = await run(async (lease) => {
          current();
          if (baseline.fastFacts !== undefined) {
            if (typeof lease.assertCurrent !== 'function') return refuse();
            const leaseCurrent = () => {
              current();
              lease.assertCurrent!();
            };
            leaseCurrent();
            const now = Date.now();
            if (!(catalogTrustMs > 0 && now >= lastVerifiedAt && now - lastVerifiedAt < catalogTrustMs)) {
              const observedFast = await captureFastFacts(lease, wanted, wantedSchemas, wantedNames, leaseCurrent);
              leaseCurrent();
              if (observedFast !== baseline.fastFacts) {
                drift = true;
                return refuse();
              }
              lastVerifiedAt = Date.now();
            }
          } else if (baseline.hasFkeys) {
            const observed = await captureFacts(lease, wanted, wantedSchemas, wantedNames, current);
            current();
            try {
              if (!observed.hasFkeys || observed.facts !== baseline.facts) return refuse();
            } catch (error) {
              drift = true;
              throw error;
            }
            lastVerifiedAt = Date.now();
          } else {
            const observed = await capture(lease, wanted, wantedSchemas, wantedNames, current);
            current();
            try {
              if (observed.facts !== baseline.facts) return refuse();
              assertScopeCatalog(baseline.schema, observed.schema);
            } catch (error) {
              drift = true;
              throw error;
            }
            lastVerifiedAt = Date.now();
          }
          let active = true;
          const operations = new TransactionOperations(true);
          const held = () => {
            current();
            if (!active || !lease.assertCurrent) return refuse();
            lease.assertCurrent();
          };
          try {
            const output = await callback(
              Object.freeze({
                schema: baseline.schema,
                assertCurrent: held,
                execute: (statement: SqlFragment, hint?: { binary?: true; numericColumns?: readonly string[] }) => {
                  const captured = captureSqlFragment(statement);
                  const capturedHint = captureExecuteHint(hint);
                  return operations.read(async () => {
                    held();
                    try {
                      const result = await lease.execute(captured, capturedHint);
                      held();
                      return result;
                    } catch (error) {
                      const code =
                        error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
                          ? (error as { code: string }).code
                          : undefined;
                      if (code && SCHEMA_DRIFT_CODES.has(code)) lastVerifiedAt = 0;
                      throw error;
                    }
                  });
                },
              }),
            );
            held();
            await operations.finish();
            held();
            return output;
          } finally {
            active = false;
            await operations.finish();
          }
        });
        current();
        return result;
      });
      pending.add(work);
      void work.then(
        () => pending.delete(work),
        () => pending.delete(work),
      );
      return work;
    },
    drifted: () => drift,
    retire: async () => {
      retired = true;
      await Promise.allSettled([...pending]);
    },
  });
}
