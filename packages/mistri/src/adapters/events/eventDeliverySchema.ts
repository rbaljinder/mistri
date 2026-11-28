import { lstatSync, realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { APP_SETTING_TABLE, ensureSqliteAppSettingTable, sqliteAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { ensureSqliteStoreMeta, sqliteStoreMetaReady, sqliteStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { registerPrune } from '../retention/pruner.js';
import { attestEventDeliverySource } from './eventDeliverySource.js';
import {
  captureEventDeliveryPolicy,
  deliveryFail,
  EventDeliveryDestinationChanged,
  EventDeliveryUnavailable,
  EVENT_DELIVERY_ATTEMPT_OUTCOMES,
  EVENT_DELIVERY_CODES,
  EVENT_DELIVERY_HISTORY_LIMIT,
  EVENT_DELIVERY_REDRIVE_LIMIT,
  EVENT_DELIVERY_STATES,
  type EventDeliveryPolicy,
} from './eventDeliveryTypes.js';

export const EVENT_DELIVERY_PREFIX = '__mistri_delivery_';
const prefix = EVENT_DELIVERY_PREFIX;
/** Store identifier in the shared `store_meta` table (SQLite uses `'event-delivery'`; PostgreSQL uses `'event-delivery:<appId>'`). */
const EVENT_DELIVERY_META_STORE_ID = 'event-delivery';
export const eventDeliveryPostgresStoreId = (appId: string): string => `${EVENT_DELIVERY_META_STORE_ID}:${appId}`;
export const EVENT_DELIVERY_CLOCK_NS = 'event_delivery_clock';
export const EVENT_DELIVERY_DEST_NS = 'event_delivery_destination';
export const EVENT_DELIVERY_TABLES = Object.freeze({
  delivery: `${prefix}delivery`,
  attempt: `${prefix}attempt`,
});
const t = EVENT_DELIVERY_TABLES;
const SETTING_UPDATED_AT = '1970-01-01T00:00:00.000Z';

export interface StoredDeliveryDestination {
  readonly appId: string;
  readonly policyJson: string;
  readonly scannedCount: number;
  readonly cursorXact?: string;
}

export const encodeDeliveryClock = (lastClock: number): string => JSON.stringify({ lastClock });
export function parseDeliveryClock(valueJson: unknown): number | null {
  if (typeof valueJson !== 'string' || valueJson.includes('\0')) return null;
  try {
    const parsed = JSON.parse(valueJson) as { lastClock?: unknown };
    return typeof parsed?.lastClock === 'number' && Number.isSafeInteger(parsed.lastClock) && parsed.lastClock >= 0
      ? parsed.lastClock
      : null;
  } catch {
    return null;
  }
}

export const encodeDeliveryDestination = (value: StoredDeliveryDestination): string =>
  JSON.stringify(
    value.cursorXact === undefined
      ? { appId: value.appId, policyJson: value.policyJson, scannedCount: value.scannedCount }
      : { appId: value.appId, policyJson: value.policyJson, scannedCount: value.scannedCount, cursorXact: value.cursorXact },
  );

export function parseDeliveryDestination(valueJson: unknown, requireCursor = false): StoredDeliveryDestination | null {
  if (typeof valueJson !== 'string' || valueJson.includes('\0')) return null;
  try {
    const parsed = JSON.parse(valueJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { appId, policyJson, scannedCount, cursorXact } = parsed;
    if (typeof appId !== 'string' || !appId.length || Buffer.byteLength(appId, 'utf8') > 128) return null;
    if (typeof policyJson !== 'string' || !policyJson.length || policyJson.includes('\0') || Buffer.byteLength(policyJson, 'utf8') > 65_536)
      return null;
    if (typeof scannedCount !== 'number' || !Number.isSafeInteger(scannedCount) || scannedCount < 0) return null;
    if (requireCursor) {
      if (typeof cursorXact !== 'string' || !/^(0|[1-9][0-9]*)$/.test(cursorXact)) return null;
      return { appId, policyJson, scannedCount, cursorXact };
    }
    if (cursorXact !== undefined && (typeof cursorXact !== 'string' || !/^(0|[1-9][0-9]*)$/.test(cursorXact))) return null;
    return cursorXact === undefined ? { appId, policyJson, scannedCount } : { appId, policyJson, scannedCount, cursorXact };
  } catch {
    return null;
  }
}

/* The tries of a delivery that arrived, forgotten together (verifyDeliveryHistory
   accepts a delivered row with none). A delivery still pending, in flight,
   retrying, unknown or failed keeps every try: it awaits a redrive or an
   operator's reading. */
registerPrune({
  id: 'delivery-attempts',
  window: 'attempts',
  table: t.attempt,
  time: 'finished_at',
  group: ['destination_id', 'event_id'],
  clock: 'epoch-ms',
  where: (table) =>
    `outcome <> 'leased' AND (destination_id, event_id) IN (SELECT destination_id, event_id FROM ${table(t.delivery)} WHERE kind = 'event' AND state = 'delivered')`,
});
const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(',');
const string = (name: string, max: number) =>
  `${name} TEXT COLLATE BINARY NOT NULL CHECK (typeof(${name})='text' AND instr(${name},char(0))=0 AND length(CAST(${name} AS BLOB)) BETWEEN 1 AND ${max})`;
const integer = (name: string, max = Number.MAX_SAFE_INTEGER) =>
  `${name} INTEGER NOT NULL CHECK (typeof(${name})='integer' AND ${name} BETWEEN 0 AND ${max})`;
/* A receipt marker (kind='receipt') is kept for good once its receipt is discovered, so a
   pruned receipt is never taken up again; `pruned_at` says its delivery
   rows (kind='event') are gone. A redrive is a history row of its own, with an operator
   and no lease. */
const SQLITE_EVENT_DELIVERY_VERSION = 1;
const definitions = new Map([
  [
    t.delivery,
    `CREATE TABLE "${t.delivery}" (
  kind TEXT COLLATE BINARY NOT NULL CHECK (kind IN ('receipt','event')),
  ${string('destination_id', 128)},
  ${string('entry_id', 128)},
  ${string('receipt_id', 128)} REFERENCES "__mistri_command_receipt" (id) ON DELETE RESTRICT,
  event_id TEXT COLLATE BINARY CHECK (event_id IS NULL OR (typeof(event_id)='text' AND instr(event_id,char(0))=0 AND length(CAST(event_id AS BLOB))=36)) REFERENCES "__mistri_event_event" (event_id) ON DELETE RESTRICT,
  event_count INTEGER CHECK (event_count IS NULL OR (typeof(event_count)='integer' AND event_count BETWEEN 0 AND 32)),
  pruned_at INTEGER CHECK (pruned_at IS NULL OR (typeof(pruned_at)='integer' AND pruned_at>=0 AND event_count>0)),
  ordinal INTEGER CHECK (ordinal IS NULL OR (typeof(ordinal)='integer' AND ordinal BETWEEN 0 AND 31)),
  state TEXT CHECK (state IS NULL OR state IN (${list(EVENT_DELIVERY_STATES)})),
  attempts INTEGER CHECK (attempts IS NULL OR (typeof(attempts)='integer' AND attempts BETWEEN 0 AND ${EVENT_DELIVERY_HISTORY_LIMIT})),
  redrives INTEGER CHECK (redrives IS NULL OR (typeof(redrives)='integer' AND redrives BETWEEN 0 AND ${EVENT_DELIVERY_REDRIVE_LIMIT})),
  attempt_limit INTEGER CHECK (attempt_limit IS NULL OR (typeof(attempt_limit)='integer' AND attempt_limit BETWEEN 1 AND ${EVENT_DELIVERY_HISTORY_LIMIT})),
  next_at INTEGER CHECK (next_at IS NULL OR (typeof(next_at)='integer' AND next_at BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER})),
  token TEXT,
  lease_until INTEGER,
  last_code TEXT CHECK (last_code IS NULL OR last_code IN (${list(EVENT_DELIVERY_CODES)})),
  PRIMARY KEY (destination_id,kind,entry_id),
  UNIQUE (destination_id,event_id),
  UNIQUE (destination_id,receipt_id,ordinal),
  CHECK ((kind='receipt' AND entry_id=receipt_id AND event_id IS NULL AND event_count IS NOT NULL AND ordinal IS NULL AND state IS NULL AND attempts IS NULL AND redrives IS NULL AND attempt_limit IS NULL AND next_at IS NULL AND token IS NULL AND lease_until IS NULL AND last_code IS NULL)
    OR (kind='event' AND event_id IS NOT NULL AND entry_id=event_id AND event_count IS NULL AND pruned_at IS NULL AND ordinal IS NOT NULL AND state IS NOT NULL AND attempts IS NOT NULL AND redrives IS NOT NULL AND attempt_limit IS NOT NULL AND next_at IS NOT NULL AND attempts<=attempt_limit
      AND ((state='leased' AND typeof(token)='text' AND length(token)=36 AND typeof(lease_until)='integer' AND lease_until>=0 AND attempts>0)
        OR (state<>'leased' AND token IS NULL AND lease_until IS NULL))
      AND ((state='pending' AND attempts=0 AND last_code IS NULL) OR (state<>'pending' AND attempts>0))))
)`,
  ],
  [
    t.attempt,
    `CREATE TABLE "${t.attempt}" (
  ${string('destination_id', 128)},
  ${string('event_id', 36)},
  attempt INTEGER NOT NULL CHECK (typeof(attempt)='integer' AND attempt BETWEEN 1 AND ${EVENT_DELIVERY_HISTORY_LIMIT}),
  token TEXT UNIQUE CHECK (token IS NULL OR (typeof(token)='text' AND length(token)=36)),
  ${integer('started_at')},
  deadline INTEGER CHECK (deadline IS NULL OR typeof(deadline)='integer'),
  outcome TEXT NOT NULL CHECK (outcome IN (${list(EVENT_DELIVERY_ATTEMPT_OUTCOMES)})),
  code TEXT CHECK (code IN (${list(EVENT_DELIVERY_CODES)})),
  finished_at INTEGER,
  operator TEXT CHECK (operator IS NULL OR (typeof(operator)='text' AND instr(operator,char(0))=0 AND length(CAST(operator AS BLOB)) BETWEEN 1 AND 128)),
  PRIMARY KEY (destination_id,event_id,attempt),
  FOREIGN KEY (destination_id,event_id) REFERENCES "${t.delivery}" (destination_id,event_id) ON DELETE RESTRICT,
  CHECK ((outcome='redriven' AND token IS NULL AND deadline IS NULL AND code IS 'redriven' AND typeof(finished_at)='integer'
      AND finished_at=started_at AND operator IS NOT NULL)
    OR (outcome<>'redriven' AND typeof(token)='text' AND typeof(deadline)='integer' AND deadline>started_at AND operator IS NULL
      AND ((outcome='leased' AND code IS NULL AND finished_at IS NULL)
        OR (outcome<>'leased' AND code IS NOT NULL AND code<>'redriven' AND typeof(finished_at)='integer' AND finished_at>=started_at))))
)`,
  ],
  [`${prefix}ready`, `CREATE INDEX "${prefix}ready" ON "${t.delivery}" (destination_id,state,next_at) WHERE kind='event'`],
  [`${prefix}delivery_receipt`, `CREATE INDEX "${prefix}delivery_receipt" ON "${t.delivery}" (receipt_id)`],
  [`${prefix}attempt_finished`, `CREATE INDEX "${prefix}attempt_finished" ON "${t.attempt}" (finished_at)`],
]);

type Catalog = { type: string; name: string; tbl_name: string; sql: string | null };
function catalog(db: DatabaseSync, schema: 'main' | 'temp'): Catalog[] {
  return db
    .prepare(`SELECT type,name,tbl_name,sql FROM ${schema}.sqlite_schema
    WHERE substr(name,1,?)=? COLLATE NOCASE OR substr(tbl_name,1,?)=? COLLATE NOCASE`)
    .all(prefix.length, prefix, prefix.length, prefix) as unknown as Catalog[];
}
/** Read one destination's persisted setting row from `__mistri_app_setting`. */
export function readSqliteDeliveryDestination(db: DatabaseSync, destinationId: string): StoredDeliveryDestination | null {
  const row = db
    .prepare(
      `SELECT value_json, (typeof(value_json)='text' AND instr(value_json,char(0))=0) AS intact
       FROM main."${APP_SETTING_TABLE}"
       WHERE namespace=? AND app='' AND tenant='' AND owner='' AND key=?`,
    )
    .get(EVENT_DELIVERY_DEST_NS, destinationId) as { value_json?: unknown; intact?: unknown } | undefined;
  if (!row || row.intact !== 1) return null;
  return parseDeliveryDestination(row.value_json);
}
export function readSqliteDeliveryClock(db: DatabaseSync): number | null {
  const row = db
    .prepare(
      `SELECT value_json, (typeof(value_json)='text' AND instr(value_json,char(0))=0) AS intact
       FROM main."${APP_SETTING_TABLE}"
       WHERE namespace=? AND app='' AND tenant='' AND owner='' AND key='last_clock'`,
    )
    .get(EVENT_DELIVERY_CLOCK_NS) as { value_json?: unknown; intact?: unknown } | undefined;
  if (!row || row.intact !== 1) return null;
  return parseDeliveryClock(row.value_json);
}
export function writeSqliteDeliveryClock(db: DatabaseSync, lastClock: number): void {
  db.prepare(
    `INSERT INTO main."${APP_SETTING_TABLE}" (namespace, app, tenant, owner, key, value_json, revision, updated_at)
     VALUES (?, '', '', '', 'last_clock', ?, 1, ?)
     ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(EVENT_DELIVERY_CLOCK_NS, encodeDeliveryClock(lastClock), SETTING_UPDATED_AT);
}
export function writeSqliteDeliveryDestination(db: DatabaseSync, destinationId: string, value: StoredDeliveryDestination): void {
  db.prepare(
    `INSERT INTO main."${APP_SETTING_TABLE}" (namespace, app, tenant, owner, key, value_json, revision, updated_at)
     VALUES (?, '', '', '', ?, ?, 1, ?)
     ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(EVENT_DELIVERY_DEST_NS, destinationId, encodeDeliveryDestination(value), SETTING_UPDATED_AT);
}
/** Rows of a destination still to deliver, or awaiting an operator's redrive: everything but `delivered`. */
const undelivered = (db: DatabaseSync, id: string): number =>
  Number(
    db.prepare(`SELECT count(*) AS n FROM main."${t.delivery}" WHERE kind='event' AND destination_id=? AND state<>'delivered'`).get(id)!.n,
  );
/** A destination and everything kept for it, children first (the keys restrict). */
function dropDestination(db: DatabaseSync, id: string): void {
  for (const table of [t.attempt, t.delivery]) db.prepare(`DELETE FROM main."${table}" WHERE destination_id=?`).run(id);
  db.prepare(`DELETE FROM main."${APP_SETTING_TABLE}" WHERE namespace=? AND app='' AND tenant='' AND owner='' AND key=?`).run(
    EVENT_DELIVERY_DEST_NS,
    id,
  );
}
export function assertSqliteEventDeliveryStore(db: DatabaseSync, policy: EventDeliveryPolicy, allowNewDestination = false): void {
  try {
    attestEventDeliverySource(db, policy.source);
    const entries = catalog(db, 'main');
    if (
      catalog(db, 'temp').length ||
      entries.filter((entry) => entry.sql !== null).length !== definitions.size ||
      entries.some((entry) =>
        entry.sql === null ? entry.type !== 'index' || !definitions.has(entry.tbl_name) : definitions.get(entry.name) !== entry.sql,
      )
    )
      return deliveryFail(
        layoutRefusal('The event delivery store', sqliteStoreMetaVersion(db, EVENT_DELIVERY_META_STORE_ID), SQLITE_EVENT_DELIVERY_VERSION),
      );
    const meta = sqliteStoreMetaReady(db, EVENT_DELIVERY_META_STORE_ID, SQLITE_EVENT_DELIVERY_VERSION);
    if (!meta || meta.bindingJson !== canonicalCommandJson(policy.source) || !sqliteAppSettingTableReady(db))
      return deliveryFail(
        layoutRefusal('The event delivery store', sqliteStoreMetaVersion(db, EVENT_DELIVERY_META_STORE_ID), SQLITE_EVENT_DELIVERY_VERSION),
      );
    if (readSqliteDeliveryClock(db) === null) return deliveryFail();
    const rawDest = db
      .prepare(`SELECT 1 FROM main."${APP_SETTING_TABLE}" WHERE namespace=? AND app='' AND tenant='' AND owner='' AND key=?`)
      .get(EVENT_DELIVERY_DEST_NS, policy.destinationId);
    if (!rawDest && allowNewDestination) return;
    const destination = readSqliteDeliveryDestination(db, policy.destinationId);
    if (!destination) return deliveryFail();
    /* A destination made for another policy: said as that, with its producer versions, and not as a store nobody can read. */
    if (destination.policyJson !== canonicalCommandJson(policy, 65_536))
      throw new EventDeliveryDestinationChanged(
        policy.destinationId,
        destination.policyJson,
        policy,
        undelivered(db, policy.destinationId),
      );
    // A kept marker has every delivery row of its receipt, or, once pruned, none.
    const count = db
      .prepare(`SELECT count(*) AS n FROM main."${t.delivery}" WHERE kind='receipt' AND destination_id=?`)
      .get(policy.destinationId)!.n;
    if (
      count !== destination.scannedCount ||
      db
        .prepare(`SELECT 1 FROM main."${t.delivery}" r
      WHERE r.kind='receipt' AND r.destination_id=? AND (NOT EXISTS (SELECT 1 FROM main."__mistri_command_receipt" source WHERE source.id=r.receipt_id)
        OR (CASE WHEN r.pruned_at IS NULL THEN r.event_count ELSE 0 END)
          <>(SELECT count(*) FROM main."${t.delivery}" d WHERE d.kind='event' AND d.destination_id=r.destination_id AND d.receipt_id=r.receipt_id)) LIMIT 1`)
        .get(policy.destinationId)
    )
      return deliveryFail();
  } catch (error) {
    if (error instanceof EventDeliveryUnavailable) throw error;
    return deliveryFail();
  }
}

/** Pins the existing physical file for this private lifetime. Refuses symlinks,
 * replacement and unlink; never falls back to a new/in-memory database. */
export function openEventDeliveryFile(existingPath: string): { db: DatabaseSync; verifyFile(): void } {
  let db: DatabaseSync | undefined;
  try {
    if (typeof existingPath !== 'string' || !lstatSync(existingPath).isFile()) return deliveryFail();
    const path = realpathSync(existingPath),
      before = statSync(path);
    const verifyFile = () => {
      try {
        const after = lstatSync(existingPath);
        if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || realpathSync(existingPath) !== path) deliveryFail();
      } catch {
        deliveryFail();
      }
    };
    db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    verifyFile();
    db.exec('PRAGMA busy_timeout=50');
    return { db, verifyFile };
  } catch {
    try {
      db?.close();
    } catch {
      /* Discard failed acquisition. */
    }
    return deliveryFail();
  }
}

/** What maintenance may do to destinations beside the one it adds (see the provisioning that passes them). */
export interface EventDeliveryProvisionOptions {
  /** Replace this destination when it exists under a different policy, nothing in it is undelivered, and no event
   * delivered under the old policy could be delivered again. Otherwise the change is refused, with its cause. */
  readonly replace?: boolean;
  /** Retire the drained destinations whose id starts with `prefix` and is not in `keep`: the ones a producing command's
   * version bump left behind, which would otherwise fill the store's sixteen. */
  readonly retire?: Readonly<{ prefix: string; keep: readonly string[] }>;
}
/** The destinations among `policies` that the store holds under a different policy, read and changed by nothing:
 * what `migrate status` and `check` say before a start finds them. A store with no such table holds none. */
export function changedSqliteDestinations(path: string, policies: readonly EventDeliveryPolicy[]): EventDeliveryDestinationChanged[] {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    if (!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?`).get(APP_SETTING_TABLE)) return [];
    const changed: EventDeliveryDestinationChanged[] = [];
    for (const policy of policies) {
      const dest = readSqliteDeliveryDestination(db, policy.destinationId);
      if (dest && dest.policyJson !== canonicalCommandJson(policy, 65_536))
        changed.push(
          new EventDeliveryDestinationChanged(policy.destinationId, dest.policyJson, policy, undelivered(db, policy.destinationId)),
        );
    }
    return changed;
  } finally {
    db.close();
  }
}
function replaceChangedDestination(db: DatabaseSync, policy: EventDeliveryPolicy): boolean {
  const dest = readSqliteDeliveryDestination(db, policy.destinationId);
  if (!dest || dest.policyJson === canonicalCommandJson(policy, 65_536)) return false;
  const changed = new EventDeliveryDestinationChanged(policy.destinationId, dest.policyJson, policy, undelivered(db, policy.destinationId));
  if (!changed.replaceable || changed.undelivered) throw changed;
  dropDestination(db, policy.destinationId);
  return true;
}
function retireDrainedDestinations(db: DatabaseSync, retire: NonNullable<EventDeliveryProvisionOptions['retire']>): string[] {
  const retired: string[] = [];
  const rows = db
    .prepare(
      `SELECT key AS id FROM main."${APP_SETTING_TABLE}"
       WHERE namespace=? AND app='' AND tenant='' AND owner='' AND substr(key,1,?)=?`,
    )
    .all(EVENT_DELIVERY_DEST_NS, retire.prefix.length, retire.prefix);
  for (const { id } of rows as { id: string }[]) {
    if (retire.keep.includes(id) || undelivered(db, id)) continue;
    dropDestination(db, id);
    retired.push(id);
  }
  return retired;
}

/** Only explicit maintenance on a stopped existing source. The caller owns
 * stopping other users; SQLite's writer lock is not proof of process shutdown.
 * No repair, source provisioning, startup hook or public activation. */
export function provisionSqliteEventDeliveryStore(
  existingPath: string,
  input: EventDeliveryPolicy,
  maintenance: { readonly stopped: true },
  options: EventDeliveryProvisionOptions = {},
): { version: 1; provisioned: boolean; destinationAdded: boolean; destinationReplaced: boolean; retired: readonly string[] } {
  const policy = captureEventDeliveryPolicy(input);
  if (canonicalCommandJson(maintenance) !== '{"stopped":true}') return deliveryFail();
  const file = openEventDeliveryFile(existingPath),
    db = file.db;
  try {
    db.exec('BEGIN IMMEDIATE');
    attestEventDeliverySource(db, policy.source);
    const createdTables = !catalog(db, 'main').length && !catalog(db, 'temp').length;
    if (createdTables) {
      for (const ddl of definitions.values())
        db.exec(ddl.replace('CREATE TABLE ', 'CREATE TABLE main.').replace('CREATE INDEX ', 'CREATE INDEX main.'));
    }
    ensureSqliteAppSettingTable(db);
    const meta = ensureSqliteStoreMeta(db, EVENT_DELIVERY_META_STORE_ID, SQLITE_EVENT_DELIVERY_VERSION, {
      bindingJson: canonicalCommandJson(policy.source),
    });
    const provisioned = createdTables || meta.created;
    if (provisioned && readSqliteDeliveryClock(db) === null) writeSqliteDeliveryClock(db, 0);
    let destinationReplaced = false;
    const retired: string[] = [];
    if (!provisioned) {
      destinationReplaced = options.replace === true && replaceChangedDestination(db, policy);
      if (options.retire) retired.push(...retireDrainedDestinations(db, options.retire));
    }
    assertSqliteEventDeliveryStore(db, policy, true);
    // Existing namespace may only be extended with a new, bounded destination;
    // full attestation below precedes commit and rolls back collision attempts.
    const present = db
      .prepare(`SELECT 1 FROM main."${APP_SETTING_TABLE}" WHERE namespace=? AND app='' AND tenant='' AND owner='' AND key=?`)
      .get(EVENT_DELIVERY_DEST_NS, policy.destinationId);
    if (!present) {
      const count = db
        .prepare(`SELECT count(*) AS n FROM main."${APP_SETTING_TABLE}" WHERE namespace=? AND app='' AND tenant='' AND owner=''`)
        .get(EVENT_DELIVERY_DEST_NS)!.n;
      if (typeof count !== 'number' || count >= 16) return deliveryFail();
      writeSqliteDeliveryDestination(db, policy.destinationId, {
        appId: policy.source.appId,
        policyJson: canonicalCommandJson(policy, 65_536),
        scannedCount: 0,
      });
    }
    assertSqliteEventDeliveryStore(db, policy);
    file.verifyFile();
    db.exec('COMMIT');
    return { version: SQLITE_EVENT_DELIVERY_VERSION, provisioned, destinationAdded: !present, destinationReplaced, retired };
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      /* Never reuse the handle. */
    }
    /* The one refusal that names its cause: the others stay as unreadable as they were. */
    if (error instanceof EventDeliveryDestinationChanged) throw error;
    return deliveryFail();
  } finally {
    db.close();
  }
}
