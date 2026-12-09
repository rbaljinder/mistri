/**
 * Gap 831: Hash Better Auth session tokens at rest with SHA-256 (`sha256:<hex>`).
 *
 * Better Auth signs the raw 32-character session token into the HTTP-only session
 * cookie and passes that raw token to its database adapter on create, lookup,
 * refresh, and delete. Wrapping the adapter intercepts only the `session` model's
 * `token` column:
 *
 * - Writes (`create`) persist `sha256:<hex>` in the database while returning the
 *   raw token to Better Auth so the signed cookie continues to carry the raw
 *   token (and never the stored digest).
 * - Lookups (`findOne`, `findMany`), updates (`update`, `updateMany`), and deletes
 *   (`delete`, `deleteMany`) map raw `token` predicates to `sha256:<hex>`, with a
 *   transparent single fallback to the raw token for smooth rolling upgrades of
 *   pre-existing sessions.
 * - Listing sessions by `userId` returns the stored `sha256:<hex>` digests rather
 *   than raw tokens; revoking a listed session passes that digest back, and
 *   `hashSessionToken` is idempotent on `sha256:`-prefixed values.
 */
import { createHash } from 'node:crypto';

const HASH_PREFIX = 'sha256:';

/** Deterministic SHA-256 digest of a raw session token (idempotent if already hashed). */
export function hashSessionToken(token: string): string {
  if (token.startsWith(HASH_PREFIX)) return token;
  return `${HASH_PREFIX}${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

interface WhereClause {
  field: string;
  value: unknown;
  operator?: string;
  connector?: string;
}

interface AdapterCall {
  model: string;
  where?: WhereClause[];
  data?: Record<string, unknown>;
  update?: Record<string, unknown>;
  [key: string]: unknown;
}

interface BetterAuthAdapterLike {
  create(input: AdapterCall): Promise<Record<string, unknown>>;
  findOne(input: AdapterCall): Promise<Record<string, unknown> | null>;
  findMany(input: AdapterCall): Promise<Record<string, unknown>[]>;
  update(input: AdapterCall): Promise<Record<string, unknown> | null>;
  updateMany(input: AdapterCall): Promise<number>;
  delete(input: AdapterCall): Promise<void>;
  deleteMany(input: AdapterCall): Promise<number>;
  transaction?<T>(cb: (trx: BetterAuthAdapterLike) => Promise<T>): Promise<T>;
  [key: string]: unknown;
}

const wrapped = new WeakSet<object>();

function rawTokenFilter(where: WhereClause[] | undefined): string | undefined {
  if (!Array.isArray(where)) return undefined;
  for (const clause of where) {
    if (clause.field === 'token' && (clause.operator === undefined || clause.operator === 'eq') && typeof clause.value === 'string') {
      return clause.value;
    }
  }
  return undefined;
}

function hashWhere(where: WhereClause[] | undefined): { next: WhereClause[] | undefined; changed: boolean } {
  if (!Array.isArray(where)) return { next: where, changed: false };
  let changed = false;
  const next = where.map((clause) => {
    if (clause.field !== 'token') return clause;
    if (typeof clause.value === 'string') {
      const hashed = hashSessionToken(clause.value);
      if (hashed !== clause.value) {
        changed = true;
        return { ...clause, value: hashed };
      }
      return clause;
    }
    if (Array.isArray(clause.value)) {
      const expanded: unknown[] = [];
      for (const item of clause.value) {
        if (typeof item === 'string') {
          const hashed = hashSessionToken(item);
          expanded.push(hashed);
          if (hashed !== item) {
            changed = true;
            // Include raw value alongside hash in `in` lists for legacy pre-upgrade rows.
            expanded.push(item);
          }
        } else {
          expanded.push(item);
        }
      }
      return changed ? { ...clause, value: expanded } : clause;
    }
    return clause;
  });
  return { next, changed };
}

function restoreRawToken(row: Record<string, unknown> | null, rawToken: string | undefined): Record<string, unknown> | null {
  if (!row || !rawToken || rawToken.startsWith(HASH_PREFIX)) return row;
  // When `join: { user: true }` is used, the session fields sit at the top level beside `user`.
  if (typeof row.token === 'string' && row.token === hashSessionToken(rawToken)) {
    return { ...row, token: rawToken };
  }
  return row;
}

function wrapAdapter(adapter: BetterAuthAdapterLike): BetterAuthAdapterLike {
  if (!adapter || typeof adapter !== 'object' || wrapped.has(adapter)) return adapter;
  wrapped.add(adapter);
  const origCreate = adapter.create.bind(adapter);
  const origFindOne = adapter.findOne.bind(adapter);
  const origFindMany = adapter.findMany.bind(adapter);
  const origUpdate = adapter.update.bind(adapter);
  const origUpdateMany = adapter.updateMany.bind(adapter);
  const origDelete = adapter.delete.bind(adapter);
  const origDeleteMany = adapter.deleteMany.bind(adapter);
  const origTransaction = typeof adapter.transaction === 'function' ? adapter.transaction.bind(adapter) : undefined;

  adapter.create = async (input: AdapterCall) => {
    if (input.model === 'session' && input.data && typeof input.data.token === 'string') {
      const rawToken = input.data.token;
      const stored = await origCreate({
        ...input,
        data: { ...input.data, token: hashSessionToken(rawToken) },
      });
      return restoreRawToken(stored, rawToken) ?? stored;
    }
    return origCreate(input);
  };

  adapter.findOne = async (input: AdapterCall) => {
    if (input.model === 'session') {
      const raw = rawTokenFilter(input.where);
      const { next, changed } = hashWhere(input.where);
      if (changed) {
        const hit = await origFindOne({ ...input, where: next });
        if (hit) return restoreRawToken(hit, raw);
        // Rolling upgrade fallback: allow pre-existing plaintext session rows until they expire.
        return origFindOne(input);
      }
    }
    return origFindOne(input);
  };

  adapter.findMany = async (input: AdapterCall) => {
    if (input.model === 'session') {
      const raw = rawTokenFilter(input.where);
      const { next, changed } = hashWhere(input.where);
      if (changed) {
        const hits = await origFindMany({ ...input, where: next });
        if (hits.length > 0) return raw ? hits.map((row) => restoreRawToken(row, raw) ?? row) : hits;
        return origFindMany(input);
      }
    }
    return origFindMany(input);
  };

  adapter.update = async (input: AdapterCall) => {
    if (input.model === 'session') {
      const raw = rawTokenFilter(input.where);
      const { next, changed } = hashWhere(input.where);
      const nextUpdate =
        input.update && typeof input.update.token === 'string'
          ? { ...input.update, token: hashSessionToken(input.update.token) }
          : input.update;
      if (changed) {
        const updated = await origUpdate({ ...input, where: next, ...(nextUpdate ? { update: nextUpdate } : {}) });
        if (updated) return restoreRawToken(updated, raw);
        return origUpdate({ ...input, ...(nextUpdate ? { update: nextUpdate } : {}) });
      }
      if (nextUpdate !== input.update) return origUpdate({ ...input, update: nextUpdate });
    }
    return origUpdate(input);
  };

  adapter.updateMany = async (input: AdapterCall) => {
    if (input.model === 'session') {
      const { next, changed } = hashWhere(input.where);
      const nextUpdate =
        input.update && typeof input.update.token === 'string'
          ? { ...input.update, token: hashSessionToken(input.update.token) }
          : input.update;
      if (changed) {
        const count = await origUpdateMany({ ...input, where: next, ...(nextUpdate ? { update: nextUpdate } : {}) });
        if (count > 0) return count;
        return origUpdateMany({ ...input, ...(nextUpdate ? { update: nextUpdate } : {}) });
      }
      if (nextUpdate !== input.update) return origUpdateMany({ ...input, update: nextUpdate });
    }
    return origUpdateMany(input);
  };

  adapter.delete = async (input: AdapterCall) => {
    if (input.model === 'session') {
      const { next, changed } = hashWhere(input.where);
      if (changed) {
        await origDelete({ ...input, where: next });
        // Also remove any legacy plaintext row if one existed before upgrade.
        await origDelete(input);
        return;
      }
    }
    return origDelete(input);
  };

  adapter.deleteMany = async (input: AdapterCall) => {
    if (input.model === 'session') {
      const { next, changed } = hashWhere(input.where);
      if (changed) {
        const a = await origDeleteMany({ ...input, where: next });
        const b = await origDeleteMany(input);
        return a + b;
      }
    }
    return origDeleteMany(input);
  };

  if (origTransaction) {
    adapter.transaction = <T>(cb: (trx: BetterAuthAdapterLike) => Promise<T>) => origTransaction((trx) => cb(wrapAdapter(trx)));
  }

  return adapter;
}

/** Wrap the initialized Better Auth context's adapter in place so all session tokens are stored as SHA-256 digests. */
export function installSessionTokenHashing(context: { adapter?: unknown }): void {
  if (context.adapter && typeof context.adapter === 'object') {
    wrapAdapter(context.adapter as BetterAuthAdapterLike);
  }
}
