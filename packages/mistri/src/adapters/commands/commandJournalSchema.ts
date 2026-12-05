// The journal's layout and its attestation, apart from the journal that writes
// receipts: the event store's own attestation asks whether the journal is
// intact, and the journal appends to the event store, so keeping both in one
// file made them a loop. commandJournal.ts re-exports what callers import.

import type { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { cachedStatement } from '@mistriwork/engine/adapters/sqlite.js';
import { sqliteStoreMetaReady, sqliteStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { registerPrune } from '../retention/pruner.js';

export const COMMAND_JOURNAL_STORE_ID = 'command-journal';

export class CommandJournalUnavailable extends Refusal {
  constructor(
    message = `The command journal requires schema version ${JOURNAL_VERSION}. Run the explicit journal migration where no journal exists, or upgrade the App's stores where an older one does; neither changes anything else.`,
  ) {
    super(message);
    this.name = 'CommandJournalUnavailable';
  }
}

const PREFIX = '__mistri_command_';
export const COMMAND_JOURNAL_TABLES = Object.freeze({
  receipt: `${PREFIX}receipt`,
  link: `${PREFIX}link`,
  proposal: `${PREFIX}proposal`,
});
/** Pass the unqualified catalog table name, never a SQL fragment or resource alias. */
export const isCommandJournalTable = (name: string): boolean => name.toLowerCase().startsWith(PREFIX);

/** The bounds of a receipt's per-target columns, over all its targets: a command's
 * changes are kept whole or not at all, so a bulk command past them is refused. */
export const COMMAND_TARGET_BOUNDS = Object.freeze({ owners: 65_536, keys: 2_097_152, changes: 4_194_304 });
/** Maximum serialized JSON byte size for a command's return value (256 KiB; previously 16 KiB). */
export const COMMAND_RESULT_BYTES = 262_144;
const PREVIOUS_COMMAND_RESULT_BYTES = 16_384;

/** How many changes one target's audit keeps in all, and how many of them sit in one stored piece: the receipt row
 * holds a target's first AUDIT_PART_ENTRIES in `changes_json`, and any continuation pieces in `audit_parts_json`.
 * The bytes of a target stay bounded by COMMAND_TARGET_BOUNDS. */
export const AUDIT_PART_ENTRIES = 256;
export const AUDIT_TARGET_ENTRIES = 4096;
/** The most a command may raise that to with `maxChanges`: a receipt is read back whole, so the platform keeps a ceiling
 * of its own however a command asks. The target's 4 MiB (COMMAND_TARGET_BOUNDS) holds whatever the count says. */
export const AUDIT_TARGET_ENTRIES_MOST = 16_384;

export const JOURNAL_VERSION = 1;
const array = (name: string, max: number) =>
  `${name} TEXT NOT NULL CHECK (json_valid(${name}) AND json_type(${name}) = 'array' AND length(CAST(${name} AS BLOB)) <= ${max})`;
const B = COMMAND_TARGET_BOUNDS;
const COMPLETED_INDEX = `${COMMAND_JOURNAL_TABLES.receipt}_completed`;
const LINK_INDEX = `${COMMAND_JOURNAL_TABLES.link}_row`;
const LINK_EXPIRES_INDEX = `${COMMAND_JOURNAL_TABLES.link}_expires`;

/** Who a receipt's command ran for: the in-memory actor kinds (commands/businessCommands.ts) and the non-person makers. */
export const RECEIPT_ACTOR_KINDS = Object.freeze([
  'person',
  'public',
  'service',
  'link',
  'assistant',
  'job',
  'decision',
  'agent',
  'flow',
] as const);
export type ReceiptActorKind = (typeof RECEIPT_ACTOR_KINDS)[number];
/** Who may make a proposal or a provenance mark: never a person, whose own write needs no approval and is its own confirmation. */
export const MAKER_KINDS = Object.freeze(['assistant', 'job', 'decision', 'agent', 'flow'] as const);
export type MakerKind = (typeof MAKER_KINDS)[number];
export const PROPOSAL_STATES = Object.freeze(['proposed', 'approved', 'dismissed', 'expired', 'failed'] as const);
export type ProposalState = (typeof PROPOSAL_STATES)[number];
const listed = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');
/** A proposal's and a mark's evidence and a proposal's input: what a person reads before deciding, bounded as a receipt's result is. */
export const PROPOSAL_BOUNDS = Object.freeze({ input: 65_536, evidence: 65_536, reason: 2048 });

const receiptDdl = (maxResultBytes: number) => `CREATE TABLE "${COMMAND_JOURNAL_TABLES.receipt}" (
  id TEXT COLLATE BINARY PRIMARY KEY NOT NULL,
  app_id TEXT COLLATE BINARY NOT NULL,
  store_id TEXT COLLATE BINARY NOT NULL,
  source_id TEXT COLLATE BINARY NOT NULL,
  realm TEXT COLLATE BINARY NOT NULL CHECK (realm IN ('tenant', 'platform')),
  tenant_id TEXT COLLATE BINARY NOT NULL,
  actor_id TEXT COLLATE BINARY NOT NULL,
  command_id TEXT COLLATE BINARY NOT NULL,
  command_version INTEGER NOT NULL CHECK (command_version > 0),
  idempotency_key TEXT COLLATE BINARY NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json) AND length(CAST(result_json AS BLOB)) <= ${maxResultBytes}),
  request_id TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  membership_id TEXT COLLATE BINARY NOT NULL,
  membership_version TEXT COLLATE BINARY NOT NULL,
  realm_version TEXT COLLATE BINARY NOT NULL,
  roles_json TEXT NOT NULL CHECK (json_valid(roles_json) AND length(CAST(roles_json AS BLOB)) <= 65536),
  deployment TEXT COLLATE BINARY NOT NULL,
  target TEXT NOT NULL,
  ${array('owners_json', B.owners)},
  ${array('keys_json', B.keys)},
  ${array('changes_json', B.changes)},
  audit_parts_json TEXT CHECK (audit_parts_json IS NULL OR (json_valid(audit_parts_json) AND json_type(audit_parts_json) = 'object' AND length(CAST(audit_parts_json AS BLOB)) <= ${B.changes * 2})),
  manifest_json TEXT CHECK (manifest_json IS NULL OR (typeof(manifest_json) = 'text' AND json_valid(manifest_json) AND json_type(manifest_json) = 'array' AND length(CAST(manifest_json AS BLOB)) BETWEEN 1 AND 65536)),
  event_count INTEGER CHECK (event_count IS NULL OR (typeof(event_count) = 'integer' AND event_count BETWEEN 0 AND 32)),
  digest TEXT CHECK (digest IS NULL OR (typeof(digest) = 'text' AND length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*')),
  actor_kind TEXT COLLATE BINARY NOT NULL CHECK (actor_kind IN (${listed(RECEIPT_ACTOR_KINDS)})),
  proposal_id TEXT COLLATE BINARY CHECK (proposal_id IS NULL OR (typeof(proposal_id) = 'text' AND length(CAST(proposal_id AS BLOB)) BETWEEN 1 AND 128)),
  CHECK (realm = 'tenant' OR tenant_id = ''),
  CHECK ((manifest_json IS NULL) = (event_count IS NULL) AND (manifest_json IS NULL) = (digest IS NULL)),
  UNIQUE (app_id, store_id, source_id, realm, tenant_id, actor_id, command_id, command_version, idempotency_key)
)`;
const RECEIPT_DDL = receiptDdl(COMMAND_RESULT_BYTES);
const PREVIOUS_RECEIPT_DDL = receiptDdl(PREVIOUS_COMMAND_RESULT_BYTES);
const COMPLETED_INDEX_DDL = `CREATE INDEX "${COMPLETED_INDEX}" ON "${COMMAND_JOURNAL_TABLES.receipt}" (completed_at)`;

const LINK_DDL = `CREATE TABLE "${COMMAND_JOURNAL_TABLES.link}" (
  id TEXT COLLATE BINARY PRIMARY KEY NOT NULL,
  app_id TEXT COLLATE BINARY NOT NULL,
  tenant_id TEXT COLLATE BINARY NOT NULL,
  resource TEXT COLLATE BINARY NOT NULL,
  row_key TEXT COLLATE BINARY NOT NULL,
  name TEXT COLLATE BINARY NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > 0),
  uses_left INTEGER CHECK (uses_left IS NULL OR (typeof(uses_left) = 'integer' AND uses_left >= 0)),
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  created_by TEXT COLLATE BINARY NOT NULL,
  command TEXT COLLATE BINARY NOT NULL,
  receipt TEXT COLLATE BINARY NOT NULL,
  opens INTEGER NOT NULL CHECK (opens >= 0),
  last_opened_at INTEGER,
  row_stamp TEXT CHECK (row_stamp IS NULL OR (typeof(row_stamp) = 'text' AND length(CAST(row_stamp AS BLOB)) BETWEEN 1 AND 512))
)`;
const LINK_INDEX_DDL = `CREATE INDEX "${LINK_INDEX}" ON "${COMMAND_JOURNAL_TABLES.link}" (app_id, resource, row_key)`;
const LINK_EXPIRES_INDEX_DDL = `CREATE INDEX "${LINK_EXPIRES_INDEX}" ON "${COMMAND_JOURNAL_TABLES.link}" (expires_at)`;

const PROPOSAL_INDEX = `${COMMAND_JOURNAL_TABLES.proposal}_state`;
const PROPOSAL_CREATED_INDEX = `${COMMAND_JOURNAL_TABLES.proposal}_created`;
const PROVENANCE_INDEX = `${COMMAND_JOURNAL_TABLES.proposal}_row`;
/* Unified proposals (`kind = 'proposal'`) and provenance marks (`kind = 'provenance'`): both are maker-authored
   records bound to `(app_id, tenant_id)` with evidence and a person's decision/confirmation stamp (`decided_by`/`decided_at`). */
const PROPOSAL_DDL = `CREATE TABLE "${COMMAND_JOURNAL_TABLES.proposal}" (
  id TEXT COLLATE BINARY PRIMARY KEY NOT NULL,
  kind TEXT COLLATE BINARY NOT NULL CHECK (kind IN ('proposal', 'provenance')),
  app_id TEXT COLLATE BINARY NOT NULL,
  tenant_id TEXT COLLATE BINARY NOT NULL,
  command TEXT COLLATE BINARY,
  target TEXT COLLATE BINARY,
  input TEXT CHECK (input IS NULL OR (json_valid(input) AND json_type(input) = 'object' AND length(CAST(input AS BLOB)) <= ${PROPOSAL_BOUNDS.input})),
  resource TEXT COLLATE BINARY,
  row_key TEXT COLLATE BINARY,
  field TEXT COLLATE BINARY,
  actor_kind TEXT COLLATE BINARY NOT NULL CHECK (actor_kind IN (${listed(MAKER_KINDS)})),
  actor TEXT COLLATE BINARY NOT NULL,
  model TEXT,
  model_version TEXT,
  cost_micros INTEGER CHECK (cost_micros IS NULL OR (typeof(cost_micros) = 'integer' AND cost_micros >= 0)),
  ${array('evidence', PROPOSAL_BOUNDS.evidence)},
  reason TEXT CHECK (reason IS NULL OR length(CAST(reason AS BLOB)) <= ${PROPOSAL_BOUNDS.reason}),
  state TEXT COLLATE BINARY CHECK (state IS NULL OR state IN (${listed(PROPOSAL_STATES)})),
  decided_by TEXT COLLATE BINARY,
  decided_at INTEGER,
  receipt_id TEXT COLLATE BINARY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  CHECK ((kind = 'proposal') = (command IS NOT NULL AND input IS NOT NULL AND reason IS NOT NULL AND state IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK ((kind = 'provenance') = (resource IS NOT NULL AND row_key IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK (kind <> 'proposal' OR ((state = 'proposed') = (decided_at IS NULL))),
  CHECK (kind <> 'provenance' OR ((decided_by IS NULL) = (decided_at IS NULL)))
)`;
const PROPOSAL_INDEX_DDL = `CREATE INDEX "${PROPOSAL_INDEX}" ON "${COMMAND_JOURNAL_TABLES.proposal}" (app_id, tenant_id, state, created_at) WHERE kind = 'proposal'`;
const PROPOSAL_CREATED_INDEX_DDL = `CREATE INDEX "${PROPOSAL_CREATED_INDEX}" ON "${COMMAND_JOURNAL_TABLES.proposal}" (created_at) WHERE kind = 'proposal'`;
const PROVENANCE_INDEX_DDL = `CREATE INDEX "${PROVENANCE_INDEX}" ON "${COMMAND_JOURNAL_TABLES.proposal}" (app_id, tenant_id, resource, row_key) WHERE kind = 'provenance'`;

/* Old receipts are forgotten under the App's `commands` window
   (server/retention.ts). A receipt exists only once its command committed, so
   none is pending; one that carries an event batch stays while its events do,
   and one an event destination has taken up stays while its marker does. The
   tables are named, not imported: the event and delivery schemas import this
   file. */
registerPrune({
  id: 'command-receipts',
  window: 'commands',
  table: COMMAND_JOURNAL_TABLES.receipt,
  time: 'completed_at',
  clock: { sqlite: 'iso-text', postgres: 'timestamp' },
  where: () => 'manifest_json IS NULL',
  referencedBy: [
    { table: '__mistri_event_event', column: 'receipt_id' },
    { table: '__mistri_delivery_delivery', column: 'receipt_id' },
  ],
});
/* A decided or lapsed proposal is history like a receipt: forgotten on the same window. One still waiting (or a provenance mark) is not. */
registerPrune({
  id: 'command-proposals',
  window: 'commands',
  table: COMMAND_JOURNAL_TABLES.proposal,
  time: 'created_at',
  clock: 'epoch-ms',
  where: () => "kind = 'proposal' AND state <> 'proposed'",
});
/* A link past its expiry opens nothing, whatever the App keeps of anything else: gone with the daily run. */
registerPrune({ id: 'command-links', window: 'expired', table: COMMAND_JOURNAL_TABLES.link, time: 'expires_at', clock: 'epoch-ms' });

export const definitions = new Map<string, string>([
  [COMMAND_JOURNAL_TABLES.receipt, RECEIPT_DDL],
  [COMPLETED_INDEX, COMPLETED_INDEX_DDL],
  [COMMAND_JOURNAL_TABLES.link, LINK_DDL],
  [LINK_INDEX, LINK_INDEX_DDL],
  [LINK_EXPIRES_INDEX, LINK_EXPIRES_INDEX_DDL],
  [COMMAND_JOURNAL_TABLES.proposal, PROPOSAL_DDL],
  [PROPOSAL_INDEX, PROPOSAL_INDEX_DDL],
  [PROPOSAL_CREATED_INDEX, PROPOSAL_CREATED_INDEX_DDL],
  [PROVENANCE_INDEX, PROVENANCE_INDEX_DDL],
]);

/** Pre-1.3.0 v1 command journal layout (16 KiB result_json ceiling); accepted on startup and upgraded in place by migrate. */
const previousDefinitions = new Map<string, string>([...definitions.entries(), [COMMAND_JOURNAL_TABLES.receipt, PREVIOUS_RECEIPT_DDL]]);

interface CatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}
export function catalog(db: DatabaseSync): CatalogEntry[] {
  return cachedStatement(
    db,
    `SELECT type, name, tbl_name, sql FROM main.sqlite_schema
    WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE`,
  ).all(PREFIX.length, PREFIX, PREFIX.length, PREFIX) as unknown as CatalogEntry[];
}

/** Whether the reserved tables are exactly this layout at this version: every
 * table and named index by its stored text, and nothing else but the indexes
 * SQLite makes for a table's own keys. */
function isLayout(db: DatabaseSync, layout: ReadonlyMap<string, string>, version: number): boolean {
  // TEMP triggers can attach to main tables even without a reserved name.
  if (
    cachedStatement(
      db,
      `SELECT 1 FROM temp.sqlite_schema
    WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE LIMIT 1`,
    ).get(PREFIX.length, PREFIX, PREFIX.length, PREFIX)
  )
    return false;
  const entries = catalog(db);
  const named = entries.filter((entry) => entry.sql !== null);
  if (
    named.length !== layout.size ||
    named.some((entry) => layout.get(entry.name) !== entry.sql) ||
    entries.some((entry) => entry.sql === null && !(entry.type === 'index' && layout.has(entry.tbl_name)))
  ) {
    return false;
  }
  return sqliteStoreMetaReady(db, COMMAND_JOURNAL_STORE_ID, version) !== null;
}

/** Upgrade a pre-1.3.0 16 KiB SQLite command journal in place to the 256 KiB result_json ceiling. Must be called outside an active transaction. */
export function upgradePreviousSqliteCommandJournal(db: DatabaseSync): boolean {
  if (!isLayout(db, previousDefinitions, JOURNAL_VERSION)) return false;
  const receipt = COMMAND_JOURNAL_TABLES.receipt;
  const temp = `${receipt}__upgrade`;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(RECEIPT_DDL.replace(`CREATE TABLE "${receipt}"`, `CREATE TABLE main."${temp}"`));
      db.exec(`INSERT INTO main."${temp}" SELECT * FROM main."${receipt}"`);
      db.exec(`DROP TABLE main."${receipt}"`);
      db.exec(`ALTER TABLE main."${temp}" RENAME TO "${receipt}"`);
      db.exec(COMPLETED_INDEX_DDL.replace(/^CREATE INDEX /, 'CREATE INDEX main.'));
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* Preserve the upgrade failure. */
      }
      throw error;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  return true;
}

/** Exact schema attestation rejects unrelated tables, altered constraints, triggers and an older version. */
export function assertSqliteCommandJournal(db: DatabaseSync): void {
  /* Asked on every command a tenant writer runs (tenantWriteSource.ts): its statements are kept per handle, as a
     catalog scan's are (sqliteHandles.ts `cachedStatement`), and answer afresh each time. */
  if (
    (!isLayout(db, definitions, JOURNAL_VERSION) && !isLayout(db, previousDefinitions, JOURNAL_VERSION)) ||
    cachedStatement(db, 'PRAGMA foreign_keys').get()?.foreign_keys !== 1
  )
    throw new CommandJournalUnavailable(
      layoutRefusal('The command journal', sqliteStoreMetaVersion(db, COMMAND_JOURNAL_STORE_ID), JOURNAL_VERSION),
    );
}
