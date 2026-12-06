/**
 * One destination's delivery store on PostgreSQL: the same namespace, rows,
 * history and rules as the SQLite store (shared through
 * eventDeliveryRules.ts and eventDeliverySource.ts), behind the same
 * contract, for several hosts sharing one database.
 *
 * What is different, and why:
 *
 * - Discovery walks event batches by the id of the transaction that wrote
 *   them. PostgreSQL assigns ids at insert, not at commit, so a high-water
 *   mark over any id would skip a transaction that committed late. Each
 *   destination keeps a cursor and moves it only past transactions no
 *   snapshot can still be waiting on (`pg_snapshot_xmin`), never past a
 *   batch it has not seen; the anti-join against receipt markers runs only
 *   over the unsettled window above it, not over the whole history.
 * - Claims take the next due row `FOR UPDATE SKIP LOCKED`: two hosts never
 *   lease the same delivery, and neither waits on the other's row.
 * - "Now" is the database's clock in each transaction, as in the job store,
 *   so hosts whose clocks disagree do not halt each other on the floor.
 * - Attestation compares a catalog description with the one pinned below,
 *   with the event store's and the journal's, in every transaction. The
 *   whole-history marker count the SQLite store checks is not repeated:
 *   foreign keys hold the association, and each row is verified against
 *   the receipt it belongs to when it is read.
 */
import { asBackgroundWork } from '@mistriwork/engine/adapters/writeLanes.js';
import { randomUUID } from 'node:crypto';
import { APP_SETTING_TABLE, ensurePostgresAppSettingTable, postgresAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import {
  ensurePostgresStoreMeta,
  POSTGRES_STORE_META_TABLE,
  postgresStoreMetaTableReady,
  postgresStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { COMMAND_JOURNAL_TABLES as journal } from '../commands/commandJournal.js';
import {
  describePostgresRelations,
  withPostgresMaintenanceTransaction,
  type PostgresRelationDescription,
} from '../commands/postgresCommandJournal.js';
import type { PgQuery, PgWriteClientSource } from '@mistriwork/engine/adapters/postgresPool.js';
import { foldRelations, layoutTrust, type LayoutTrust } from '../commands/postgresRelations.js';
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { COMMAND_EVENT_TABLES as eventTables } from './commandEventSchema.js';
import { commandEventsAppended } from './commandEventSignal.js';
import { NOTIFY_COMMAND_EVENTS } from './postgresCommandEventWake.js';
import type { CommandEventEnvelope } from './commandEventTypes.js';
import type { EventDeliveryStore } from './eventDeliveryContract.js';
import {
  assertDeliveryRedrivable,
  captureDeliveryCompletion,
  captureDeliveryEventId,
  captureDeliveryInspect,
  captureDeliveryPrune,
  DELIVERY_MAX_CLOCK,
  deliveryAttemptInspection,
  scheduleDeliveryBackoff,
  deliveryStateAfter,
  inspectDeliveryRow,
  verifyDeliveryHistory,
  type DeliveryRow,
} from './eventDeliveryRules.js';
import {
  EVENT_DELIVERY_CLOCK_NS,
  EVENT_DELIVERY_DEST_NS,
  EVENT_DELIVERY_PREFIX,
  EVENT_DELIVERY_TABLES as t,
  encodeDeliveryClock,
  encodeDeliveryDestination,
  eventDeliveryPostgresStoreId,
  parseDeliveryClock,
  parseDeliveryDestination,
  type EventDeliveryProvisionOptions,
  type StoredDeliveryDestination,
} from './eventDeliverySchema.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { EVENT_DELIVERY_RECEIPT_BOUNDS, eventDeliveryReceiptContext, eventDeliveryRouteFor, firstTargetOf } from './eventDeliverySource.js';
import { COMPLETED_AT } from '../commands/postgresCommandJournalSchema.js';
import {
  captureEventDeliveryPolicy,
  captureEventOperator,
  deliveryFail,
  deliveryInteger,
  deliveryStanding,
  deliveryRefuse,
  deliveryText,
  EventDeliveryDestinationChanged,
  EventDeliveryRefusal,
  EventDeliveryUnavailable,
  EVENT_DELIVERY_ATTEMPT_OUTCOMES,
  EVENT_DELIVERY_CODES,
  EVENT_DELIVERY_HISTORY_LIMIT,
  EVENT_DELIVERY_OPEN,
  EVENT_DELIVERY_REDRIVE_LIMIT,
  EVENT_DELIVERY_STATES,
  type EventDeliveryCode,
  type EventDeliveryOutcome,
  type EventDeliveryPolicy,
} from './eventDeliveryTypes.js';
import { assertPostgresCommandEventStore, assertPostgresCommandEvents } from './postgresCommandEventStore.js';
import { runtimeName, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

const q = (name: string) => runtimeTable('postgres', name);
const PG_SETTING = q(APP_SETTING_TABLE);
const SETTING_UPDATED_AT = '1970-01-01T00:00:00.000Z';
// Index and constraint names are PostgreSQL's own, so they take the table names' Postgres spelling.
const PG_PREFIX = runtimeName('postgres', EVENT_DELIVERY_PREFIX);
const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');
const OPEN = list(EVENT_DELIVERY_OPEN);

/* A CHECK that evaluates to NULL passes, so every conditional column is
   tested with IS [NOT] NULL first. A destination's cursor starts below
   every transaction id, so a new destination takes the store from its start. */
/* PostgreSQL: a `store_meta` row per App (`event-delivery:<appId>`), as the
   event store beneath keeps one, and per-App clock/destination rows in
   `app_setting`. A destination's policy names its App's source, discovery
   reads only that App's batches, and the sixteen destinations are per App. */
const POSTGRES_EVENT_DELIVERY_STORE_VERSION = 1;
const VERSION = POSTGRES_EVENT_DELIVERY_STORE_VERSION;
const DELIVERY_RECEIPT_INDEX_DDL = `CREATE INDEX "${PG_PREFIX}delivery_receipt" ON ${q(t.delivery)} (receipt_id)`;
const ATTEMPT_FINISHED_INDEX_DDL = `CREATE INDEX "${PG_PREFIX}attempt_finished" ON ${q(t.attempt)} (finished_at)`;
const EVENT_DELIVERY_POSTGRES_DEFINITIONS: readonly string[] = [
  `CREATE TABLE ${q(t.delivery)} (
  kind text COLLATE "C" NOT NULL CHECK (kind IN ('receipt', 'event')),
  destination_id text COLLATE "C" NOT NULL CHECK (octet_length(destination_id) BETWEEN 1 AND 128),
  entry_id text COLLATE "C" NOT NULL CHECK (octet_length(entry_id) BETWEEN 1 AND 128),
  receipt_id text COLLATE "C" NOT NULL REFERENCES ${q(journal.receipt)} (id) ON DELETE RESTRICT,
  event_id text COLLATE "C" REFERENCES ${q(eventTables.event)} (event_id) ON DELETE RESTRICT CHECK (event_id IS NULL OR octet_length(event_id) = 36),
  event_count integer CHECK (event_count IS NULL OR event_count BETWEEN 0 AND 32),
  pruned_at bigint CHECK (pruned_at IS NULL OR (pruned_at >= 0 AND event_count > 0)),
  ordinal integer CHECK (ordinal IS NULL OR ordinal BETWEEN 0 AND 31),
  state text COLLATE "C" CHECK (state IS NULL OR state IN (${list(EVENT_DELIVERY_STATES)})),
  attempts integer CHECK (attempts IS NULL OR attempts BETWEEN 0 AND ${EVENT_DELIVERY_HISTORY_LIMIT}),
  redrives integer CHECK (redrives IS NULL OR redrives BETWEEN 0 AND ${EVENT_DELIVERY_REDRIVE_LIMIT}),
  attempt_limit integer CHECK (attempt_limit IS NULL OR attempt_limit BETWEEN 1 AND ${EVENT_DELIVERY_HISTORY_LIMIT}),
  next_at bigint CHECK (next_at IS NULL OR next_at >= 0),
  token text COLLATE "C",
  lease_until bigint,
  last_code text COLLATE "C" CHECK (last_code IS NULL OR last_code IN (${list(EVENT_DELIVERY_CODES)})),
  PRIMARY KEY (destination_id, kind, entry_id),
  CONSTRAINT "${PG_PREFIX}delivery_destination_id_event_id_key" UNIQUE (destination_id, event_id),
  -- Named: the name PostgreSQL would choose depends on the prefix's length (cut at 63 bytes).
  CONSTRAINT "${PG_PREFIX}delivery_destination_id_receipt_id_ord_key" UNIQUE (destination_id, receipt_id, ordinal),
  CHECK ((kind = 'receipt' AND entry_id = receipt_id AND event_id IS NULL AND event_count IS NOT NULL AND ordinal IS NULL AND state IS NULL AND attempts IS NULL AND redrives IS NULL AND attempt_limit IS NULL AND next_at IS NULL AND token IS NULL AND lease_until IS NULL AND last_code IS NULL)
    OR (kind = 'event' AND event_id IS NOT NULL AND entry_id = event_id AND event_count IS NULL AND pruned_at IS NULL AND ordinal IS NOT NULL AND state IS NOT NULL AND attempts IS NOT NULL AND redrives IS NOT NULL AND attempt_limit IS NOT NULL AND next_at IS NOT NULL AND attempts <= attempt_limit
      AND ((state = 'leased' AND token IS NOT NULL AND octet_length(token) = 36 AND lease_until IS NOT NULL AND lease_until >= 0 AND attempts > 0)
        OR (state <> 'leased' AND token IS NULL AND lease_until IS NULL))
      AND ((state = 'pending' AND attempts = 0 AND last_code IS NULL) OR (state <> 'pending' AND attempts > 0))))
)`,
  `CREATE TABLE ${q(t.attempt)} (
  destination_id text COLLATE "C" NOT NULL,
  event_id text COLLATE "C" NOT NULL,
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND ${EVENT_DELIVERY_HISTORY_LIMIT}),
  token text COLLATE "C" UNIQUE CHECK (token IS NULL OR octet_length(token) = 36),
  started_at bigint NOT NULL CHECK (started_at >= 0),
  deadline bigint,
  outcome text COLLATE "C" NOT NULL CHECK (outcome IN (${list(EVENT_DELIVERY_ATTEMPT_OUTCOMES)})),
  code text COLLATE "C" CHECK (code IN (${list(EVENT_DELIVERY_CODES)})),
  finished_at bigint,
  operator text COLLATE "C" CHECK (operator IS NULL OR octet_length(operator) BETWEEN 1 AND 128),
  PRIMARY KEY (destination_id, event_id, attempt),
  FOREIGN KEY (destination_id, event_id) REFERENCES ${q(t.delivery)} (destination_id, event_id) ON DELETE RESTRICT,
  CHECK ((outcome = 'redriven' AND token IS NULL AND deadline IS NULL AND code IS NOT NULL AND code = 'redriven'
      AND finished_at IS NOT NULL AND finished_at = started_at AND operator IS NOT NULL)
    OR (outcome <> 'redriven' AND token IS NOT NULL AND deadline IS NOT NULL AND deadline > started_at AND operator IS NULL
      AND ((outcome = 'leased' AND code IS NULL AND finished_at IS NULL)
        OR (outcome <> 'leased' AND code IS NOT NULL AND code <> 'redriven' AND finished_at IS NOT NULL AND finished_at >= started_at))))
)`,
  `CREATE INDEX "${PG_PREFIX}ready" ON ${q(t.delivery)} (destination_id, state, next_at) WHERE kind = 'event'`,
  `CREATE INDEX "${PG_PREFIX}live" ON ${q(t.delivery)} (destination_id) WHERE kind = 'receipt' AND pruned_at IS NULL AND event_count > 0`,
  DELIVERY_RECEIPT_INDEX_DDL,
  ATTEMPT_FINISHED_INDEX_DDL,
];

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const relation = (
  name: string,
  columns: PostgresRelationDescription['columns'],
  constraints: string[],
  indexes: string[],
): PostgresRelationDescription => ({
  schema: runtimeSchema('postgres'),
  name,
  kind: 'r',
  rls: false,
  columns,
  constraints: [...constraints].sort(byCodeUnit),
  indexes: [...indexes].sort(byCodeUnit),
  triggers: 0,
  rules: 0,
  policies: 0,
});
const column = (name: string, type: string, notnull: boolean, collation: string | null, fallback: string | null = null) => ({
  name,
  type,
  notnull,
  collation,
  default: fallback,
});
/* Read back from a PostgreSQL catalog after the DDL above ran. Pinned
   rather than derived at runtime, so attestation is of this layout and not
   of whatever is there. */
const LAYOUT: readonly PostgresRelationDescription[] = [
  relation(
    'delivery_attempt',
    [
      column('destination_id', 'text', true, 'C'),
      column('event_id', 'text', true, 'C'),
      column('attempt', 'integer', true, null),
      column('token', 'text', false, 'C'),
      column('started_at', 'bigint', true, null),
      column('deadline', 'bigint', false, null),
      column('outcome', 'text', true, 'C'),
      column('code', 'text', false, 'C'),
      column('finished_at', 'bigint', false, null),
      column('operator', 'text', false, 'C'),
    ],
    [
      "CHECK ((((outcome = 'redriven'::text) AND (token IS NULL) AND (deadline IS NULL) AND (code IS NOT NULL) AND (code = 'redriven'::text) AND (finished_at IS NOT NULL) AND (finished_at = started_at) AND (operator IS NOT NULL)) OR ((outcome <> 'redriven'::text) AND (token IS NOT NULL) AND (deadline IS NOT NULL) AND (deadline > started_at) AND (operator IS NULL) AND (((outcome = 'leased'::text) AND (code IS NULL) AND (finished_at IS NULL)) OR ((outcome <> 'leased'::text) AND (code IS NOT NULL) AND (code <> 'redriven'::text) AND (finished_at IS NOT NULL) AND (finished_at >= started_at))))))",
      'CHECK (((attempt >= 1) AND (attempt <= 67)))',
      'CHECK (((operator IS NULL) OR ((octet_length(operator) >= 1) AND (octet_length(operator) <= 128))))',
      'CHECK (((token IS NULL) OR (octet_length(token) = 36)))',
      "CHECK ((code = ANY (ARRAY['accepted'::text, 'rejected'::text, 'transport'::text, 'timeout'::text, 'shutdown'::text, 'lease_expired'::text, 'redriven'::text])))",
      "CHECK ((outcome = ANY (ARRAY['leased'::text, 'accepted'::text, 'rejected'::text, 'unknown'::text, 'redriven'::text])))",
      'CHECK ((started_at >= 0))',
      'FOREIGN KEY (destination_id, event_id) REFERENCES delivery_delivery(destination_id, event_id) ON DELETE RESTRICT',
      'PRIMARY KEY (destination_id, event_id, attempt)',
      'UNIQUE (token)',
    ],
    [
      `CREATE INDEX delivery_attempt_finished ON ${runtimeSchema('postgres')}.delivery_attempt USING btree (finished_at)`,
      `CREATE UNIQUE INDEX delivery_attempt_pkey ON ${runtimeSchema('postgres')}.delivery_attempt USING btree (destination_id, event_id, attempt)`,
      `CREATE UNIQUE INDEX delivery_attempt_token_key ON ${runtimeSchema('postgres')}.delivery_attempt USING btree (token)`,
    ],
  ),
  relation(
    'delivery_delivery',
    [
      column('kind', 'text', true, 'C'),
      column('destination_id', 'text', true, 'C'),
      column('entry_id', 'text', true, 'C'),
      column('receipt_id', 'text', true, 'C'),
      column('event_id', 'text', false, 'C'),
      column('event_count', 'integer', false, null),
      column('pruned_at', 'bigint', false, null),
      column('ordinal', 'integer', false, null),
      column('state', 'text', false, 'C'),
      column('attempts', 'integer', false, null),
      column('redrives', 'integer', false, null),
      column('attempt_limit', 'integer', false, null),
      column('next_at', 'bigint', false, null),
      column('token', 'text', false, 'C'),
      column('lease_until', 'bigint', false, null),
      column('last_code', 'text', false, 'C'),
    ],
    [
      "CHECK ((((kind = 'receipt'::text) AND (entry_id = receipt_id) AND (event_id IS NULL) AND (event_count IS NOT NULL) AND (ordinal IS NULL) AND (state IS NULL) AND (attempts IS NULL) AND (redrives IS NULL) AND (attempt_limit IS NULL) AND (next_at IS NULL) AND (token IS NULL) AND (lease_until IS NULL) AND (last_code IS NULL)) OR ((kind = 'event'::text) AND (event_id IS NOT NULL) AND (entry_id = event_id) AND (event_count IS NULL) AND (pruned_at IS NULL) AND (ordinal IS NOT NULL) AND (state IS NOT NULL) AND (attempts IS NOT NULL) AND (redrives IS NOT NULL) AND (attempt_limit IS NOT NULL) AND (next_at IS NOT NULL) AND (attempts <= attempt_limit) AND (((state = 'leased'::text) AND (token IS NOT NULL) AND (octet_length(token) = 36) AND (lease_until IS NOT NULL) AND (lease_until >= 0) AND (attempts > 0)) OR ((state <> 'leased'::text) AND (token IS NULL) AND (lease_until IS NULL))) AND (((state = 'pending'::text) AND (attempts = 0) AND (last_code IS NULL)) OR ((state <> 'pending'::text) AND (attempts > 0))))))",
      'CHECK (((attempt_limit IS NULL) OR ((attempt_limit >= 1) AND (attempt_limit <= 67))))',
      'CHECK (((attempts IS NULL) OR ((attempts >= 0) AND (attempts <= 67))))',
      'CHECK (((event_count IS NULL) OR ((event_count >= 0) AND (event_count <= 32))))',
      'CHECK (((event_id IS NULL) OR (octet_length(event_id) = 36)))',
      "CHECK (((last_code IS NULL) OR (last_code = ANY (ARRAY['accepted'::text, 'rejected'::text, 'transport'::text, 'timeout'::text, 'shutdown'::text, 'lease_expired'::text, 'redriven'::text]))))",
      'CHECK (((next_at IS NULL) OR (next_at >= 0)))',
      'CHECK (((octet_length(destination_id) >= 1) AND (octet_length(destination_id) <= 128)))',
      'CHECK (((octet_length(entry_id) >= 1) AND (octet_length(entry_id) <= 128)))',
      'CHECK (((ordinal IS NULL) OR ((ordinal >= 0) AND (ordinal <= 31))))',
      'CHECK (((pruned_at IS NULL) OR ((pruned_at >= 0) AND (event_count > 0))))',
      'CHECK (((redrives IS NULL) OR ((redrives >= 0) AND (redrives <= 3))))',
      "CHECK (((state IS NULL) OR (state = ANY (ARRAY['pending'::text, 'leased'::text, 'retry'::text, 'unknown'::text, 'delivered'::text, 'failed'::text]))))",
      "CHECK ((kind = ANY (ARRAY['receipt'::text, 'event'::text])))",
      'FOREIGN KEY (event_id) REFERENCES event_event(event_id) ON DELETE RESTRICT',
      'FOREIGN KEY (receipt_id) REFERENCES command_receipt(id) ON DELETE RESTRICT',
      'PRIMARY KEY (destination_id, kind, entry_id)',
      'UNIQUE (destination_id, event_id)',
      'UNIQUE (destination_id, receipt_id, ordinal)',
    ],
    [
      `CREATE INDEX delivery_delivery_receipt ON ${runtimeSchema('postgres')}.delivery_delivery USING btree (receipt_id)`,
      `CREATE INDEX delivery_live ON ${runtimeSchema('postgres')}.delivery_delivery USING btree (destination_id) WHERE ((kind = 'receipt'::text) AND (pruned_at IS NULL) AND (event_count > 0))`,
      `CREATE INDEX delivery_ready ON ${runtimeSchema('postgres')}.delivery_delivery USING btree (destination_id, state, next_at) WHERE (kind = 'event'::text)`,
      `CREATE UNIQUE INDEX delivery_delivery_destination_id_event_id_key ON ${runtimeSchema('postgres')}.delivery_delivery USING btree (destination_id, event_id)`,
      `CREATE UNIQUE INDEX delivery_delivery_destination_id_receipt_id_ord_key ON ${runtimeSchema('postgres')}.delivery_delivery USING btree (destination_id, receipt_id, ordinal)`,
      `CREATE UNIQUE INDEX delivery_delivery_pkey ON ${runtimeSchema('postgres')}.delivery_delivery USING btree (destination_id, kind, entry_id)`,
    ],
  ),
];

const BIGINTS = new Set([
  'next_at',
  'lease_until',
  'started_at',
  'deadline',
  'finished_at',
  'last_clock',
  'scanned_count',
  'pruned_at',
  'now',
]);
/** pg returns bigint as text. A value past 2^53 is damage here, never a number to round. */
function normal(row: Record<string, unknown>): DeliveryRow {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] =
      BIGINTS.has(key) && typeof value === 'string'
        ? /^(0|[1-9][0-9]{0,15})$/.test(value) && Number.isSafeInteger(Number(value))
          ? Number(value)
          : Number.NaN
        : value;
  }
  return out;
}
const read = async (client: PgQuery, text: string, values: unknown[] = []): Promise<DeliveryRow[]> =>
  (await client.query(text, values)).rows.map(normal);
const safe = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const canonical = (value: readonly PostgresRelationDescription[]) => canonicalCommandJson(foldRelations(value), 1_048_576);

async function readPgClock(client: PgQuery, appId: string): Promise<number | null> {
  const rows = (
    await client.query(
      `SELECT value_json FROM ${PG_SETTING} WHERE namespace = $1 AND app = $2 AND tenant = '' AND owner = '' AND key = 'last_clock'`,
      [EVENT_DELIVERY_CLOCK_NS, appId],
    )
  ).rows as Array<{ value_json?: unknown }>;
  if (rows.length !== 1) return null;
  return parseDeliveryClock(rows[0].value_json);
}

async function readPgDestination(client: PgQuery, destinationId: string, lock = false): Promise<StoredDeliveryDestination | null> {
  const rows = (
    await client.query(
      `SELECT value_json FROM ${PG_SETTING} WHERE namespace = $1 AND app = '' AND tenant = '' AND owner = '' AND key = $2${lock ? ' FOR UPDATE' : ''}`,
      [EVENT_DELIVERY_DEST_NS, destinationId],
    )
  ).rows as Array<{ value_json?: unknown }>;
  if (rows.length !== 1) return null;
  return parseDeliveryDestination(rows[0].value_json, true);
}

async function writePgDestination(client: PgQuery, destinationId: string, value: StoredDeliveryDestination): Promise<void> {
  await client.query(
    `INSERT INTO ${PG_SETTING} (namespace, app, tenant, owner, key, value_json, revision, updated_at)
     VALUES ($1, '', '', '', $2, $3, 1, $4)
     ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json`,
    [EVENT_DELIVERY_DEST_NS, destinationId, encodeDeliveryDestination(value), SETTING_UPDATED_AT],
  );
}

/** Rows of a destination still to deliver, or awaiting an operator's redrive: everything but `delivered`. */
const undelivered = async (client: PgQuery, id: string): Promise<number> =>
  Number(
    (
      await client.query(
        `SELECT count(*)::int AS n FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND state <> 'delivered'`,
        [id],
      )
    ).rows[0].n,
  );
/** A destination and everything kept for it, children first (the keys restrict). */
async function dropDestination(client: PgQuery, id: string): Promise<void> {
  for (const table of [t.attempt, t.delivery]) await client.query(`DELETE FROM ${q(table)} WHERE destination_id = $1`, [id]);
  await client.query(`DELETE FROM ${PG_SETTING} WHERE namespace = $1 AND app = '' AND tenant = '' AND owner = '' AND key = $2`, [
    EVENT_DELIVERY_DEST_NS,
    id,
  ]);
}
/** The destinations among `policies` that the store holds under a different policy, read and changed by nothing. */
export async function changedPostgresDestinations(
  client: PgQuery,
  policies: readonly EventDeliveryPolicy[],
): Promise<EventDeliveryDestinationChanged[]> {
  const changed: EventDeliveryDestinationChanged[] = [];
  if (!(await client.query(`SELECT to_regclass($1) AS r`, [PG_SETTING])).rows[0].r) return changed;
  for (const policy of policies) {
    const dest = await readPgDestination(client, policy.destinationId);
    if (dest && dest.policyJson !== canonicalCommandJson(policy, 65_536))
      changed.push(
        new EventDeliveryDestinationChanged(policy.destinationId, dest.policyJson, policy, await undelivered(client, policy.destinationId)),
      );
  }
  return changed;
}
async function replaceChangedDestination(client: PgQuery, policy: EventDeliveryPolicy): Promise<boolean> {
  const dest = await readPgDestination(client, policy.destinationId);
  if (!dest || dest.policyJson === canonicalCommandJson(policy, 65_536)) return false;
  const changed = new EventDeliveryDestinationChanged(
    policy.destinationId,
    dest.policyJson,
    policy,
    await undelivered(client, policy.destinationId),
  );
  if (!changed.replaceable || changed.undelivered) throw changed;
  await dropDestination(client, policy.destinationId);
  return true;
}
async function retireDrainedDestinations(
  client: PgQuery,
  appId: string,
  retire: NonNullable<EventDeliveryProvisionOptions['retire']>,
): Promise<string[]> {
  const retired: string[] = [];
  // This App's own: another App's destinations on this database are not this one's to retire.
  const rows = (
    await client.query(
      `SELECT key AS id, value_json FROM ${PG_SETTING}
       WHERE namespace = $1 AND app = '' AND tenant = '' AND owner = '' AND left(key, $2) = $3`,
      [EVENT_DELIVERY_DEST_NS, retire.prefix.length, retire.prefix],
    )
  ).rows as { id: string; value_json: string }[];
  for (const { id, value_json } of rows) {
    const dest = parseDeliveryDestination(value_json, true);
    if (!dest || dest.appId !== appId) continue;
    if (retire.keep.includes(id) || (await undelivered(client, id))) continue;
    await dropDestination(client, id);
    retired.push(id);
  }
  return retired;
}

/** Exact layout, the source it is bound to, and this destination's own
 * immutable policy. Also attests the event store and the journal beneath.
 * A tenant enrollment attests it in its read snapshot too. */
export async function assertPostgresEventDeliveryStore(
  client: PgQuery,
  input: EventDeliveryPolicy,
  allowNewDestination = false,
  trust?: LayoutTrust,
): Promise<void> {
  try {
    const policy = captureEventDeliveryPolicy(input);
    const storeId = eventDeliveryPostgresStoreId(policy.source.appId);
    await assertPostgresCommandEventStore(client, policy.source, trust);
    const described = async () => {
      if (canonical(await describePostgresRelations(client, EVENT_DELIVERY_PREFIX)) !== canonical(LAYOUT))
        return deliveryFail(layoutRefusal('The event delivery store', await postgresStoreMetaVersion(client, storeId), VERSION));
      if (!(await postgresStoreMetaTableReady(client)) || !(await postgresAppSettingTableReady(client)))
        return deliveryFail(layoutRefusal('The event delivery store', await postgresStoreMetaVersion(client, storeId), VERSION));
    };
    await (trust ? trust.through(EVENT_DELIVERY_PREFIX, described) : described());
    const metaRows = (await client.query(`SELECT version, binding_json FROM ${POSTGRES_STORE_META_TABLE} WHERE store_id = $1`, [storeId]))
      .rows;
    if (
      metaRows.length !== 1 ||
      Number(metaRows[0].version) !== VERSION ||
      metaRows[0].binding_json !== canonicalCommandJson(policy.source)
    )
      return deliveryFail(layoutRefusal('The event delivery store', metaRows.length === 1 ? metaRows[0].version : undefined, VERSION));
    if ((await readPgClock(client, policy.source.appId)) === null) return deliveryFail();
    const rawDest = (
      await client.query(`SELECT 1 FROM ${PG_SETTING} WHERE namespace = $1 AND app = '' AND tenant = '' AND owner = '' AND key = $2`, [
        EVENT_DELIVERY_DEST_NS,
        policy.destinationId,
      ])
    ).rows;
    if (!rawDest.length && allowNewDestination) return;
    const destination = await readPgDestination(client, policy.destinationId);
    if (!destination) return deliveryFail();
    /* A destination made for another policy: said as that, with its producer versions, and not as a store nobody can read. */
    if (destination.policyJson !== canonicalCommandJson(policy, 65_536))
      throw new EventDeliveryDestinationChanged(
        policy.destinationId,
        destination.policyJson,
        policy,
        await undelivered(client, policy.destinationId),
      );
  } catch (error) {
    if (error instanceof EventDeliveryUnavailable) throw error;
    return deliveryFail();
  }
}

/** Explicit maintenance, under the shared migration lock, on a database
 * whose event store is already provisioned: creates the namespace where
 * there is none, and adds this destination (at most sixteen). An existing
 * destination must carry the same policy. Several hosts may keep running. */
export async function provisionPostgresEventDeliveryStore(
  url: string,
  input: EventDeliveryPolicy,
  options: EventDeliveryProvisionOptions = {},
): Promise<{ version: 1; provisioned: boolean; destinationAdded: boolean; destinationReplaced: boolean; retired: readonly string[] }> {
  const policy = captureEventDeliveryPolicy(input);
  const storeId = eventDeliveryPostgresStoreId(policy.source.appId);
  try {
    return await withPostgresMaintenanceTransaction(url, async (client) => {
      await assertPostgresCommandEventStore(client, policy.source);
      if (!(await describePostgresRelations(client, EVENT_DELIVERY_PREFIX)).length) {
        for (const ddl of EVENT_DELIVERY_POSTGRES_DEFINITIONS) await client.query(ddl);
      }
      await ensurePostgresAppSettingTable(client);
      const meta = await ensurePostgresStoreMeta(client, storeId, VERSION, {
        bindingJson: canonicalCommandJson(policy.source),
      });
      const provisioned = meta.created;
      await client.query(
        `INSERT INTO ${PG_SETTING} (namespace, app, tenant, owner, key, value_json, revision, updated_at)
         VALUES ($1, $2, '', '', 'last_clock', $3, 0, $4)
         ON CONFLICT (namespace, app, tenant, owner, key) DO NOTHING`,
        [EVENT_DELIVERY_CLOCK_NS, policy.source.appId, encodeDeliveryClock(0), SETTING_UPDATED_AT],
      );
      const destinationReplaced = options.replace === true && (await replaceChangedDestination(client, policy));
      const retired = options.retire ? await retireDrainedDestinations(client, policy.source.appId, options.retire) : [];
      await assertPostgresEventDeliveryStore(client, policy, true);
      const present =
        (
          await client.query(`SELECT 1 FROM ${PG_SETTING} WHERE namespace = $1 AND app = '' AND tenant = '' AND owner = '' AND key = $2`, [
            EVENT_DELIVERY_DEST_NS,
            policy.destinationId,
          ])
        ).rows.length > 0;
      if (!present) {
        // Sixteen per App: another App's destinations on this database are not this one's to count.
        const destRows = (
          await client.query(`SELECT value_json FROM ${PG_SETTING} WHERE namespace = $1 AND app = '' AND tenant = '' AND owner = ''`, [
            EVENT_DELIVERY_DEST_NS,
          ])
        ).rows as Array<{ value_json: string }>;
        const count = destRows.filter((row) => parseDeliveryDestination(row.value_json, true)?.appId === policy.source.appId).length;
        if (!Number.isSafeInteger(count) || count >= 16) return deliveryFail();
        await writePgDestination(client, policy.destinationId, {
          appId: policy.source.appId,
          policyJson: canonicalCommandJson(policy, 65_536),
          scannedCount: 0,
          cursorXact: '0',
        });
      }
      await assertPostgresEventDeliveryStore(client, policy);
      return { version: VERSION as 1, provisioned, destinationAdded: !present, destinationReplaced, retired };
    });
  } catch (error) {
    /* The one refusal that names its cause: the others stay as unreadable as they were. */
    if (error instanceof EventDeliveryDestinationChanged) throw error;
    return deliveryFail();
  }
}

/** The receipt and first audit row, bounded in JavaScript (PostgreSQL text
 * holds no NUL), then read under the rules the SQLite reader uses. */
export async function readPostgresEventDeliveryReceipt(
  client: PgQuery,
  policy: EventDeliveryPolicy,
  receiptId: string,
  trust?: LayoutTrust,
): Promise<readonly CommandEventEnvelope[]> {
  deliveryText(receiptId, 128);
  const bounds = EVENT_DELIVERY_RECEIPT_BOUNDS;
  const r = (
    await client.query(
      `SELECT ${Object.keys(bounds.receipt)
        .map((name) => (name === 'completed_at' ? `${COMPLETED_AT} AS completed_at` : name))
        .join(', ')}, command_version FROM ${q(journal.receipt)}
    WHERE id = $1`,
      [receiptId],
    )
  ).rows;
  if (r.length !== 1) return deliveryFail();
  for (const [name, limit] of Object.entries(bounds.receipt)) {
    const value = r[0][name];
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > limit || (!value.length && !bounds.empty.includes(name)))
      return deliveryFail();
  }
  const a = [firstTargetOf(r[0]) ?? deliveryFail()];
  const { owner, receipt, audit } = eventDeliveryReceiptContext(policy, r[0], a[0], receiptId);
  const route = eventDeliveryRouteFor(policy, owner, receipt.commandId, receipt.commandVersion);
  if (!route) return Object.freeze([]);
  return assertPostgresCommandEvents(client, owner, receipt, audit, route.manifest, trust);
}

export interface PostgresEventDeliveryStoreOptions {
  /** 'database' (the default) takes now from the database in each
   * transaction; 'caller' uses the `now` each call passes, as SQLite does. */
  readonly clock?: 'database' | 'caller';
}

export async function openPostgresEventDeliveryStore(
  connection: PgWriteClientSource,
  input: EventDeliveryPolicy,
  options: PostgresEventDeliveryStoreOptions = {},
): Promise<EventDeliveryStore> {
  const policy = captureEventDeliveryPolicy(input),
    clock = options.clock ?? 'database';
  if (!connection || typeof connection.withWriteClient !== 'function' || (clock !== 'database' && clock !== 'caller'))
    return deliveryFail();
  const destination = policy.destinationId,
    limits = policy.limits;
  let closed = false;
  /* The layouts the poller's transactions attest, kept across them (postgresRelations.ts LayoutTrust). */
  const trust = layoutTrust();

  /** One transaction on one leased client. A coded refusal rolls back and
   * keeps the client; anything else destroys it and is unavailability.
   * `bump` moves the clock floor, which a claim does as it leases. */
  const transaction = async <T>(
    mode: 'read' | 'write',
    host: number | undefined,
    work: (client: PgQuery, now: number) => Promise<T>,
    bump = false,
  ): Promise<T> => {
    if (closed) return deliveryFail();
    if (host !== undefined) deliveryInteger(host, 0, DELIVERY_MAX_CLOCK);
    let refusal: EventDeliveryRefusal | undefined;
    try {
      const result = await asBackgroundWork(() =>
        connection.withWriteClient(async (client) => {
          /* A read verifies a row against its history in a second statement, so it
           reads one snapshot: at READ COMMITTED a host's attempt committing
           between the two made a sound row look inconsistent, and the read refused. */
          await client.query(mode === 'read' ? 'BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
          try {
            await assertPostgresEventDeliveryStore(client, policy, false, trust);
            let now = 0;
            if (host !== undefined) {
              // Floor first, clock second, as in the job store.
              const floor = await readPgClock(client, policy.source.appId);
              now =
                clock === 'caller'
                  ? host
                  : ((await read(client, 'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now'))[0].now as number);
              if (!safe(floor) || !safe(now) || now > DELIVERY_MAX_CLOCK || now < floor) return deliveryFail();
              if (bump)
                await client.query(
                  `UPDATE ${PG_SETTING} SET value_json = $1, revision = $2
                   WHERE namespace = $3 AND app = $4 AND tenant = '' AND owner = '' AND key = 'last_clock' AND revision < $2`,
                  [encodeDeliveryClock(now), now, EVENT_DELIVERY_CLOCK_NS, policy.source.appId],
                );
            }
            const value = await work(client, now);
            await client.query('COMMIT');
            return value;
          } catch (error) {
            // Any failure re-attests next time: a moved table or column surfaces here first.
            trust.forget();
            try {
              await client.query('ROLLBACK');
            } catch {
              throw new EventDeliveryUnavailable();
            }
            if (error instanceof EventDeliveryRefusal) {
              refusal = error;
              return undefined as T;
            }
            throw error;
          }
        }),
      );
      if (refusal) throw refusal;
      return result;
    } catch (error) {
      if (error instanceof EventDeliveryRefusal || error instanceof EventDeliveryUnavailable) throw error;
      return deliveryFail();
    }
  };
  await transaction('read', undefined, async () => {});

  const history = (client: PgQuery, eventId: string) =>
    read(
      client,
      `SELECT * FROM ${q(t.attempt)}
    WHERE destination_id = $1 AND event_id = $2 ORDER BY attempt LIMIT ${EVENT_DELIVERY_HISTORY_LIMIT + 1}`,
      [destination, eventId],
    );
  const rowOf = async (client: PgQuery, eventId: string, lock = false) =>
    (
      await read(
        client,
        `SELECT * FROM ${q(t.delivery)}
    WHERE kind = 'event' AND destination_id = $1 AND event_id = $2${lock ? ' FOR UPDATE' : ''}`,
        [destination, eventId],
      )
    )[0];
  const verifyRow = async (client: PgQuery, row: DeliveryRow): Promise<CommandEventEnvelope> => {
    inspectDeliveryRow(row);
    const events = await readPostgresEventDeliveryReceipt(client, policy, row.receipt_id as string, trust);
    const envelope = events[row.ordinal as number];
    if (!envelope || envelope.eventId !== row.event_id) return deliveryFail();
    // Receipt order must be represented completely. Missing delivery rows are
    // corruption, never permission to skip an earlier declaration.
    const siblings = await read(
      client,
      `SELECT event_id, ordinal FROM ${q(t.delivery)}
      WHERE kind = 'event' AND destination_id = $1 AND receipt_id = $2 ORDER BY ordinal LIMIT 33`,
      [destination, envelope.receiptId],
    );
    if (siblings.length !== events.length || siblings.some((sibling, i) => sibling.ordinal !== i || sibling.event_id !== events[i].eventId))
      return deliveryFail();
    verifyDeliveryHistory(policy, row, await history(client, envelope.eventId));
    return envelope;
  };
  const settle = async (
    client: PgQuery,
    row: DeliveryRow,
    outcome: EventDeliveryOutcome,
    code: EventDeliveryCode,
    now: number,
    nextAt: number,
  ) => {
    const state = deliveryStateAfter(row, outcome);
    const attempt = await client.query(
      `UPDATE ${q(t.attempt)} SET outcome = $1, code = $2, finished_at = $3
      WHERE destination_id = $4 AND event_id = $5 AND attempt = $6 AND token = $7 AND outcome = 'leased'`,
      [outcome, code, now, destination, row.event_id, row.attempts, row.token],
    );
    if (attempt.rowCount !== 1) return deliveryFail();
    const changed = await client.query(
      `UPDATE ${q(t.delivery)} SET state = $1, next_at = $2, token = NULL, lease_until = NULL, last_code = $3
      WHERE kind = 'event' AND destination_id = $4 AND event_id = $5 AND state = 'leased' AND token = $6 AND attempts = $7`,
      [state, nextAt, code, destination, row.event_id, row.token, row.attempts],
    );
    if (changed.rowCount !== 1) return deliveryFail();
  };
  /* A batch is its receipt row's, and this App's when the row is: the journal is shared by every App on the database.
     Receipts outside the tenant realm, outside this source, outside subscribed routes (including other tenants on a
     single-tenant route), or with zero emitted events (event_count = 0) are skipped so they neither halt nor starve discovery. */
  const routeParams: (string | number)[] = [];
  const nextParam = (value: string | number) => {
    routeParams.push(value);
    return `$${routeParams.length + 6}`;
  };
  const routeConditions = policy.routes.map((route) => {
    const cmd = nextParam(route.commandId);
    const ver = nextParam(route.commandVersion);
    if (route.scope === 'app') return `(b.command_id = ${cmd} AND b.command_version = ${ver} AND b.tenant_id = '')`;
    if (route.scope === 'tenant') {
      const tid = nextParam(route.tenantId);
      return `(b.command_id = ${cmd} AND b.command_version = ${ver} AND b.tenant_id = ${tid})`;
    }
    return `(b.command_id = ${cmd} AND b.command_version = ${ver} AND b.tenant_id <> '')`;
  });
  const routeClause = routeConditions.length ? `(${routeConditions.join(' OR ')})` : 'FALSE';
  const unseen =
    `b.app_id = $4 AND b.realm = 'tenant'` +
    ` AND ((b.store_id = $5 AND b.source_id = $6) OR (b.store_id = '' AND b.source_id = '' AND b.tenant_id = ''))` +
    ` AND ${routeClause}` +
    ` AND (b.event_count IS NULL OR b.event_count > 0)` +
    ` AND NOT EXISTS (SELECT 1 FROM ${q(t.delivery)} seen WHERE seen.kind = 'receipt' AND seen.destination_id = $2 AND seen.receipt_id = b.id)`;

  const store: EventDeliveryStore = {
    policy,
    discover: () =>
      transaction('write', undefined, async (client) => {
        // Read first: every transaction below this id had finished by then, so
        // any of its batches that committed is visible to what follows.
        const horizon = String((await client.query('SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS horizon')).rows[0].horizon);
        const own = await readPgDestination(client, destination, true);
        if (!own || !own.cursorXact) return deliveryFail();
        const cursor = own.cursorXact;
        let open = Number(
          (
            await client.query(
              `SELECT count(*)::int AS n FROM ${q(t.delivery)}
        WHERE kind = 'event' AND destination_id = $1 AND state IN (${OPEN})`,
              [destination],
            )
          ).rows[0].n,
        );
        if (!Number.isSafeInteger(open) || open > limits.maxRetained) return deliveryFail();
        const candidates = await read(
          client,
          `SELECT b.id AS receipt_id FROM ${q(journal.receipt)} b WHERE b.xact_id >= $1::xid8 AND ${unseen}
        ORDER BY b.xact_id, b.id LIMIT $3`,
          [cursor, destination, limits.scanBatch, policy.source.appId, policy.source.storeId, policy.source.sourceId, ...routeParams],
        );
        let scanned = 0,
          scheduled = 0,
          pressure = false;
        for (const candidate of candidates) {
          const receiptId = candidate.receipt_id as string;
          const events = await readPostgresEventDeliveryReceipt(client, policy, receiptId, trust);
          if (!events.length) continue;
          const existing = await read(
            client,
            `SELECT event_id, ordinal FROM ${q(t.delivery)}
          WHERE kind = 'event' AND destination_id = $1 AND receipt_id = $2 ORDER BY ordinal LIMIT 33`,
            [destination, receiptId],
          );
          if (
            existing.length &&
            (existing.length !== events.length || existing.some((saved, i) => saved.event_id !== events[i].eventId || saved.ordinal !== i))
          )
            return deliveryFail();
          const additional = existing.length ? 0 : events.length;
          // A whole receipt or none of it: an ordered batch is never split.
          if (open + additional > limits.maxRetained) {
            pressure = true;
            break;
          }
          if (!existing.length) {
            await client.query(
              `INSERT INTO ${q(t.delivery)}
            (kind, destination_id, entry_id, receipt_id, event_id, ordinal, state, attempts, redrives, attempt_limit, next_at, token, lease_until, last_code)
            SELECT 'event', $1, e.event_id, $2, e.event_id, e.ordinal, 'pending', 0, 0, $3, 0, NULL, NULL, NULL
            FROM unnest($4::text[], $5::int[]) AS e(event_id, ordinal)`,
              [destination, receiptId, limits.maxAttempts, events.map((event) => event.eventId), events.map((event) => event.ordinal)],
            );
          }
          open += additional;
          scheduled += additional;
          scanned++;
          await client.query(
            `INSERT INTO ${q(t.delivery)} (kind, destination_id, entry_id, receipt_id, event_count, pruned_at) VALUES ('receipt', $1, $2, $2, $3, NULL)`,
            [destination, receiptId, events.length],
          );
        }
        // Past every batch this destination has seen, but never past one a
        // transaction still in flight may yet commit.
        const nextCursor = String(
          (
            await client.query(
              `SELECT GREATEST($3::xid8, LEAST($1::xid8, COALESCE((SELECT min(b.xact_id) FROM ${q(journal.receipt)} b WHERE b.xact_id >= $3::xid8 AND ${unseen}),
                $1::xid8)))::text AS xact`,
              [horizon, destination, cursor, policy.source.appId, policy.source.storeId, policy.source.sourceId, ...routeParams],
            )
          ).rows[0].xact,
        );
        if (scanned || nextCursor !== cursor) {
          await writePgDestination(client, destination, {
            ...own,
            scannedCount: own.scannedCount + scanned,
            cursorXact: nextCursor,
          });
        }
        return { scanned, scheduled, pressure };
      }),
    claim: (now) =>
      transaction(
        'write',
        now,
        async (client, at) => {
          // Recover a bounded number of abandoned attempts, retaining ambiguity.
          const expired = await read(
            client,
            `SELECT * FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1
        AND state = 'leased' AND lease_until <= $2 ORDER BY lease_until, event_id LIMIT 8 FOR UPDATE SKIP LOCKED`,
            [destination, at],
          );
          for (const row of expired) {
            await verifyRow(client, row);
            await settle(client, row, 'unknown', 'lease_expired', at, (row.lease_until as number) + scheduleDeliveryBackoff(policy, row));
          }
          const row = (
            await read(
              client,
              `SELECT d.* FROM ${q(t.delivery)} d WHERE d.kind = 'event' AND d.destination_id = $1
        AND d.state IN ('pending', 'retry', 'unknown') AND d.next_at <= $2 AND d.attempts < d.attempt_limit
        AND NOT EXISTS (SELECT 1 FROM ${q(t.delivery)} prior WHERE prior.kind = 'event' AND prior.destination_id = d.destination_id
          AND prior.receipt_id = d.receipt_id AND prior.ordinal < d.ordinal AND prior.state <> 'delivered')
        ORDER BY d.next_at, d.receipt_id, d.ordinal LIMIT 1 FOR UPDATE OF d SKIP LOCKED`,
              [destination, at],
            )
          )[0];
          if (!row) {
            // Nothing due. A receipt whose delivery rows went missing would look
            // the same: refuse that instead of reporting an empty queue. Only
            // receipts still holding rows are checked, not the kept history.
            if (
              (
                await client.query(
                  `SELECT 1 FROM ${q(t.delivery)} seen WHERE seen.kind = 'receipt' AND seen.destination_id = $1 AND seen.pruned_at IS NULL
          AND seen.event_count > 0 AND seen.event_count <> (SELECT count(*) FROM ${q(t.delivery)} d
            WHERE d.kind = 'event' AND d.destination_id = seen.destination_id AND d.receipt_id = seen.receipt_id) LIMIT 1`,
                  [destination],
                )
              ).rows.length
            )
              return deliveryFail();
            return undefined;
          }
          const envelope = await verifyRow(client, row),
            attempt = (row.attempts as number) + 1,
            token = randomUUID(),
            deadline = at + limits.leaseMs;
          await client.query(
            `UPDATE ${q(t.delivery)} SET state = 'leased', attempts = $1, token = $2, lease_until = $3
        WHERE kind = 'event' AND destination_id = $4 AND event_id = $5`,
            [attempt, token, deadline, destination, envelope.eventId],
          );
          await client.query(
            `INSERT INTO ${q(t.attempt)} (destination_id, event_id, attempt, token, started_at, deadline, outcome, code, finished_at, operator)
        VALUES ($1, $2, $3, $4, $5, $6, 'leased', NULL, NULL, NULL)`,
            [destination, envelope.eventId, attempt, token, at, deadline],
          );
          return Object.freeze({
            destinationId: destination,
            eventId: envelope.eventId,
            attempt,
            token,
            deadline,
            envelope,
          });
        },
        true,
      ),
    complete: async (claim, outcome, code, now, minDelayMs) => {
      captureDeliveryCompletion(outcome, code);
      return transaction('write', now, async (client, at) => {
        if (claim.destinationId !== destination) return false;
        const row = await rowOf(client, claim.eventId, true);
        if (
          !row ||
          row.state !== 'leased' ||
          row.token !== claim.token ||
          row.attempts !== claim.attempt ||
          row.lease_until !== claim.deadline ||
          at >= claim.deadline
        )
          return false;
        await verifyRow(client, row);
        await settle(client, row, outcome, code, at, outcome === 'accepted' ? at : at + scheduleDeliveryBackoff(policy, row, minDelayMs));
        return true;
      });
    },
    inspect: async (state, afterEventId = '', limit = 32) => {
      captureDeliveryInspect(state, afterEventId, limit);
      return transaction('read', undefined, async (client) => {
        const rows = await read(
          client,
          `SELECT * FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND event_id > $2
          ${state === undefined ? '' : 'AND state = $4'} ORDER BY event_id LIMIT $3`,
          state === undefined ? [destination, afterEventId, limit] : [destination, afterEventId, limit, state],
        );
        const inspected = [];
        for (const row of rows) {
          await verifyRow(client, row);
          inspected.push(inspectDeliveryRow(row));
        }
        return Object.freeze(inspected);
      });
    },
    /* One statement, no row verified: the host's readiness and its next wake read this (jobHost.ts). */
    standing: (now) => {
      deliveryInteger(now, 0, DELIVERY_MAX_CLOCK);
      return transaction('read', undefined, async (client) => {
        const [row] = await read(
          client,
          `WITH c AS (SELECT ${clock === 'caller' ? '$2::bigint' : 'floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint'} AS at)
          SELECT c.at,
            EXISTS (SELECT 1 FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND state = 'failed') AS failed,
            (SELECT min(next_at) FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND state IN ('pending', 'retry', 'unknown')) AS waiting,
            least((SELECT min(next_at) FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND state IN ('pending', 'retry', 'unknown') AND next_at > c.at),
              (SELECT min(lease_until) FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND state = 'leased' AND lease_until > c.at)) AS next
          FROM c`,
          clock === 'caller' ? [destination, now] : [destination],
        );
        return deliveryStanding(row as Readonly<Record<string, unknown>> | undefined);
      });
    },
    attempts: async (eventId) => {
      if (typeof eventId !== 'string' || eventId.length !== 36) return deliveryFail();
      return transaction('read', undefined, async (client) =>
        Object.freeze((await history(client, eventId)).map(deliveryAttemptInspection)),
      );
    },
    redrive: async (eventId, operator, now) => {
      const who = captureEventOperator(operator),
        id = captureDeliveryEventId(eventId);
      return transaction('write', now, async (client, at) => {
        const row = await rowOf(client, id, true);
        if (!row) return deliveryRefuse('not_found');
        await verifyRow(client, row);
        assertDeliveryRedrivable(row);
        const attempt = (row.attempts as number) + 1;
        await client.query(
          `INSERT INTO ${q(t.attempt)} (destination_id, event_id, attempt, token, started_at, deadline, outcome, code, finished_at, operator)
          VALUES ($1, $2, $3, NULL, $4, NULL, 'redriven', 'redriven', $4, $5)`,
          [destination, id, attempt, at, who],
        );
        const changed = await client.query(
          `UPDATE ${q(t.delivery)} SET state = 'retry', attempts = $1, redrives = redrives + 1,
          attempt_limit = $2, next_at = $3, token = NULL, lease_until = NULL, last_code = 'redriven'
          WHERE kind = 'event' AND destination_id = $4 AND event_id = $5 AND attempts = $6`,
          [attempt, attempt + limits.maxAttempts, at, destination, id, row.attempts],
        );
        if (changed.rowCount !== 1) return deliveryFail();
        const after = (await rowOf(client, id))!;
        await verifyRow(client, after);
        // Due again: a host anywhere hears it at commit (postgresCommandEventWake.ts).
        await client.query(NOTIFY_COMMAND_EVENTS);
        return inspectDeliveryRow(after);
      }).then((inspected) => {
        commandEventsAppended();
        return inspected;
      });
    },
    prune: async (olderThanMs, now, limit = 64) => {
      captureDeliveryPrune(olderThanMs, limit);
      return transaction('write', now, async (client, at) => {
        // Whole receipts only: every declared fact delivered, the last of
        // them long enough ago. A partly delivered receipt keeps its order.
        const receipts = await read(
          client,
          `SELECT receipt_id FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 GROUP BY receipt_id
          HAVING bool_and(state = 'delivered') AND max(next_at) < $2 ORDER BY max(next_at), receipt_id LIMIT $3`,
          [destination, at - olderThanMs, limit],
        );
        let deliveries = 0;
        for (const { receipt_id: receiptId } of receipts) {
          const marker = (
            await read(
              client,
              `SELECT event_count FROM ${q(t.delivery)}
            WHERE kind = 'receipt' AND destination_id = $1 AND receipt_id = $2 AND pruned_at IS NULL FOR UPDATE SKIP LOCKED`,
              [destination, receiptId],
            )
          )[0];
          if (!marker) continue;
          await client.query(
            `DELETE FROM ${q(t.attempt)} WHERE destination_id = $1 AND event_id IN
            (SELECT event_id FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND receipt_id = $2)`,
            [destination, receiptId],
          );
          const gone = await client.query(
            `DELETE FROM ${q(t.delivery)} WHERE kind = 'event' AND destination_id = $1 AND receipt_id = $2 AND state = 'delivered'`,
            [destination, receiptId],
          );
          if (gone.rowCount !== marker.event_count) return deliveryFail();
          deliveries += gone.rowCount ?? 0;
          await client.query(
            `UPDATE ${q(t.delivery)} SET pruned_at = $1 WHERE kind = 'receipt' AND destination_id = $2 AND receipt_id = $3`,
            [at, destination, receiptId],
          );
        }
        return Object.freeze({
          receipts: receipts.length,
          deliveries,
          more: receipts.length === limit,
        });
      });
    },
    close: async () => {
      closed = true;
    },
  };
  return Object.freeze(store);
}
