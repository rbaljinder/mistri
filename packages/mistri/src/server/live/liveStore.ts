/**
 * Live sync's change store, read the same way on every engine: where the
 * newest settled row is, the rows after a position, whether a subscriber's
 * cursor is still inside what is kept, and the minute's prune.
 *
 * A position orders rows as they committed. On SQLite that is the id, since
 * one file commits one transaction at a time. On PostgreSQL it is the
 * transaction id and then the row id, read only below the snapshot horizon
 * (adapters/live/postgresLiveChange.ts), so a lower id that commits late is
 * still ahead of every position.
 *
 * A cursor, the thing a client holds, is a row id and nothing else; its
 * position is looked up again, so a client never carries a transaction id.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import { storeHostOf } from '@mistriwork/engine/adapters/storeHost.js';
import {
  LIVE_CHANGE_LIMITS,
  notifyLiveChangesCommitted,
  type LiveChangeRow,
  type LiveEntry,
  type LiveKey,
  type LiveKind,
  type StoredLiveChange,
} from '../../adapters/live/liveChange.js';
import {
  POSTGRES_LIVE_START,
  appendPostgresLiveChange,
  locatePostgresLiveCursor,
  postgresLiveChangeReady,
  postgresLiveHead,
  postgresLiveSince,
  postgresLiveUnsettled,
  prunePostgresLiveChanges,
  readPostgresLiveChanges,
} from '../../adapters/live/postgresLiveChange.js';
import {
  appendSqliteLiveChange,
  pruneSqliteLiveChanges,
  readSqliteLiveChanges,
  sqliteLiveChangeReady,
  sqliteLiveHead,
  sqliteLiveKept,
  sqliteLiveSince,
} from '../../adapters/live/sqliteLiveChange.js';

export interface LiveChangeNotification {
  /** Resource or physical table name that changed (as declared in the App). */
  readonly table: string;
  /** Owning tenant id (required for tenant-owned tables in a tenant App). */
  readonly tenantId?: string;
  /** Changed record keys (up to 200; larger arrays are clamped to `'many'`), or `'many'` (default). */
  readonly keys?: readonly LiveKey[] | 'many';
  /** Change kind (`'update'` by default). */
  readonly kind?: LiveKind;
  /** Changed column names (used for `'update'`). */
  readonly columns?: readonly string[];
  /** Optional source id for multi-source Apps. */
  readonly source?: string;
}

const VALID_NOTIFICATION_KINDS = new Set<string>(['insert', 'update', 'delete']);

/** Validate and normalize a single `LiveChangeNotification` input before dispatching to a store. */
export function validateLiveNotification(input: unknown): LiveChangeNotification {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('notifyChange: each change must be an object naming { table, ... }.');
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.table !== 'string' || !raw.table.trim()) {
    throw new Error('notifyChange: table must be a non-empty string.');
  }
  const kind = raw.kind === undefined ? 'update' : raw.kind;
  if (typeof kind !== 'string' || !VALID_NOTIFICATION_KINDS.has(kind)) {
    throw new Error(`notifyChange: kind must be "insert", "update", or "delete", not ${JSON.stringify(raw.kind)}.`);
  }
  let keys: readonly LiveKey[] | 'many' | undefined;
  if (raw.keys !== undefined) {
    if (raw.keys === 'many') keys = 'many';
    else if (Array.isArray(raw.keys)) {
      if (raw.keys.length > LIVE_CHANGE_LIMITS.keys) {
        keys = 'many';
      } else {
        const checked: LiveKey[] = [];
        for (const item of raw.keys) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error('notifyChange: each entry in keys must be a plain record of string or number key columns.');
          }
          const copy: Record<string, string | number> = {};
          for (const [col, value] of Object.entries(item as Record<string, unknown>)) {
            if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) copy[col] = value;
            else throw new Error(`notifyChange: key column "${col}" must be a string or finite number.`);
          }
          if (!Object.keys(copy).length) throw new Error('notifyChange: each key record must name at least one column.');
          checked.push(Object.freeze(copy));
        }
        keys = checked;
      }
    } else {
      throw new Error('notifyChange: keys must be "many" or an array of key records.');
    }
  }
  let columns: readonly string[] | undefined;
  if (raw.columns !== undefined) {
    if (!Array.isArray(raw.columns) || raw.columns.some((col) => typeof col !== 'string' || !col.trim())) {
      throw new Error('notifyChange: columns must be an array of non-empty column names.');
    }
    columns = [...raw.columns];
  }
  let tenantId: string | undefined;
  if (raw.tenantId !== undefined) {
    if (typeof raw.tenantId !== 'string' || !raw.tenantId.trim() || raw.tenantId.length > LIVE_CHANGE_LIMITS.tenant) {
      throw new Error('notifyChange: tenantId must be a non-empty string.');
    }
    tenantId = raw.tenantId;
  }
  let source: string | undefined;
  if (raw.source !== undefined) {
    if (typeof raw.source !== 'string' || !raw.source.trim()) {
      throw new Error('notifyChange: source must be a non-empty string.');
    }
    source = raw.source;
  }
  return {
    table: raw.table.trim(),
    kind: kind as LiveKind,
    ...(keys !== undefined ? { keys } : {}),
    ...(columns !== undefined ? { columns } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

/** Build a normalized `LiveEntry`, or undefined when an explicit empty `keys` list changes nothing. */
export function buildLiveNotificationEntry(physical: string, change: LiveChangeNotification, tenant?: string): LiveEntry | undefined {
  const kind = change.kind ?? 'update';
  let keys: readonly LiveKey[] | 'many';
  if (change.keys === undefined || change.keys === 'many') keys = 'many';
  else if (change.keys.length === 0) return undefined;
  else if (change.keys.length > LIVE_CHANGE_LIMITS.keys) keys = 'many';
  else keys = change.keys;
  return Object.freeze({
    table: physical,
    kind,
    ...(tenant ? { tenant } : {}),
    keys,
    ...(kind === 'update' && change.columns?.length ? { columns: [...change.columns] } : {}),
  });
}

/** Where a reader stands in commit order. `xact` only on PostgreSQL. */
export interface LivePosition {
  readonly id: string;
  readonly xact?: string;
}

/** Whether `a` is past `b` in commit order. */
export function livePast(a: LivePosition, b: LivePosition): boolean {
  if (a.xact !== undefined && b.xact !== undefined) {
    const ax = BigInt(a.xact),
      bx = BigInt(b.xact);
    if (ax !== bx) return ax > bx;
  }
  return BigInt(a.id) > BigInt(b.id);
}

interface LiveRead {
  readonly change: StoredLiveChange;
  readonly position: LivePosition;
}

/** One database's change store, as the hub reads it. */
export interface LiveStore {
  readonly dialect: 'sqlite' | 'postgres';
  /** Whether the store stands attested: until it does, live sync is off on this database. */
  ready(): Promise<boolean>;
  /** The newest settled position: a new subscriber starts there. */
  head(): Promise<LivePosition>;
  /** Settled rows past `from`, oldest first. */
  read(from: LivePosition, limit: number): Promise<LiveRead[]>;
  /** A cursor's position, or undefined when its row is pruned, lost or never was: the subscriber is reset. */
  locate(cursor: string): Promise<LivePosition | undefined>;
  /** The place just before the first settled row filed at `at` (ms) or later, or undefined where none was. */
  since(at: number): Promise<LivePosition | undefined>;
  /** Rows older than `before` (ms), the newest always kept. */
  prune(before: number): Promise<number>;
  /** Append an out-of-band change row and wake local (and PostgreSQL LISTEN) subscribers. */
  append?(row: LiveChangeRow): Promise<void>;
  /** A cheap look for a commit on the database since the last look (SQLite's data_version). */
  moved?(): Promise<boolean>;
  /**
   * Whether a row past `from` has committed but cannot be read in order yet
   * (PostgreSQL: an older transaction holds the horizon). Nothing will announce when it can: the
   * hub reads again on its own while this says yes.
   */
  unsettled?(from: LivePosition): Promise<boolean>;
}

const nonNegative = (cursor: string) => /^(0|[1-9][0-9]{0,18})$/.test(cursor);

/** The change store behind an adapter, or undefined where the adapter keeps no stores (an HTTP source). */
export function liveStoreOf(adapter: Adapter): LiveStore | undefined {
  const host = storeHostOf(adapter);
  if (!host) return undefined;
  switch (host.dialect) {
    case 'sqlite': {
      let version: number | undefined;
      return {
        dialect: 'sqlite',
        ready: async () => sqliteLiveChangeReady(host.reader()),
        head: async () => Object.freeze({ id: sqliteLiveHead(host.reader()) }),
        read: async (from, limit) =>
          readSqliteLiveChanges(host.reader(), from.id, limit).map((change) => ({ change, position: Object.freeze({ id: change.id }) })),
        locate: async (cursor) =>
          nonNegative(cursor) && sqliteLiveKept(host.reader(), cursor) ? Object.freeze({ id: cursor }) : undefined,
        since: async (at) => {
          const id = sqliteLiveSince(host.reader(), at);
          return id === undefined ? undefined : Object.freeze({ id });
        },
        prune: (before) => host.queueWrite((write) => pruneSqliteLiveChanges(write, before)),
        append: async (row) => {
          await host.queueWrite((write) => {
            appendSqliteLiveChange(write, row);
          });
          notifyLiveChangesCommitted();
        },
        /* data_version moves when any other connection to the file commits, this process's writer included. */
        moved: async () => {
          if (host.closed()) return false;
          const row = host.reader().prepare('PRAGMA data_version').get() as { data_version: number } | undefined;
          const next = Number(row?.data_version ?? 0);
          /* The first look has nothing to compare with: a commit between the hub's start and now would be missed, so it reads. */
          const moved = version === undefined || next !== version;
          version = next;
          return moved;
        },
      };
    }
    case 'postgres':
      return {
        dialect: 'postgres',
        ready: () => host.withReadClient((client) => postgresLiveChangeReady(client)),
        head: () => host.withReadClient((client) => postgresLiveHead(client)),
        read: (from, limit) =>
          host.withReadClient((client) =>
            readPostgresLiveChanges(client, from.xact === undefined ? POSTGRES_LIVE_START : { xact: from.xact, id: from.id }, limit),
          ),
        locate: (cursor) =>
          nonNegative(cursor) ? host.withReadClient((client) => locatePostgresLiveCursor(client, cursor)) : Promise.resolve(undefined),
        since: (at) => host.withReadClient((client) => postgresLiveSince(client, at)),
        prune: (before) => host.withWriteClient((client) => prunePostgresLiveChanges(client, before)),
        append: async (row) => {
          await host.withWriteClient(async (client) => {
            await client.query('BEGIN');
            try {
              await appendPostgresLiveChange(client, row);
              await client.query('COMMIT');
            } catch (error) {
              await client.query('ROLLBACK').catch(() => {});
              throw error;
            }
          });
          notifyLiveChangesCommitted();
        },
        unsettled: (from) =>
          host.withReadClient((client) =>
            postgresLiveUnsettled(client, from.xact === undefined ? POSTGRES_LIVE_START : { xact: from.xact, id: from.id }),
          ),
      };
  }
}
