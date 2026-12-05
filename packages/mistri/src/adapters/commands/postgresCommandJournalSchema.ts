// The journal's layout and its attestation, apart from the journal that
// writes receipts: the event store attests the journal before it provisions,
// and the journal appends to the event store, so one file made them a loop.
// postgresCommandJournal.ts re-exports what callers import.

import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { POSTGRES_STORE_META_TABLE, postgresStoreMetaTableReady, postgresStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import {
  COMMAND_JOURNAL_STORE_ID,
  COMMAND_JOURNAL_TABLES,
  COMMAND_RESULT_BYTES,
  COMMAND_TARGET_BOUNDS,
  CommandJournalUnavailable,
  MAKER_KINDS,
  PROPOSAL_BOUNDS,
  PROPOSAL_STATES,
  RECEIPT_ACTOR_KINDS,
} from './commandJournalSchema.js';
import { postgresRuntimeNames, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { describePostgresRelations, type LayoutTrust, type PostgresRelationDescription } from './postgresRelations.js';
export { describePostgresRelations, type PostgresRelationDescription } from './postgresRelations.js';

export const PREFIX = '__mistri_command_';
export const tables = postgresRuntimeNames(COMMAND_JOURNAL_TABLES);
export const q = (name: string) => runtimeTable('postgres', name);

export const JOURNAL_VERSION = 1;
const PREVIOUS_COMMAND_RESULT_BYTES = 16_384;
const B = COMMAND_TARGET_BOUNDS;
const COMPLETED_INDEX = `${tables.receipt}_completed`;
const XACT_INDEX = `${tables.receipt}_xact`;
/** The completion time as the receipt says it, `toISOString()` text. */
export const COMPLETED_AT = `to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const LINK_INDEX = `${tables.link}_row`;
const LINK_EXPIRES_INDEX = `${tables.link}_expires`;
const ROW_STAMP = `row_stamp text COLLATE "C" CHECK (octet_length(row_stamp) BETWEEN 1 AND 512)`;
const listed = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');
const ACTOR_KIND = `actor_kind text COLLATE "C" NOT NULL CHECK (actor_kind IN (${listed(RECEIPT_ACTOR_KINDS)}))`;
const PROPOSAL_ID = `proposal_id text COLLATE "C" CHECK (octet_length(proposal_id) BETWEEN 1 AND 128)`;
const PROPOSAL_INDEX = `${tables.proposal}_state`;
const PROPOSAL_CREATED_INDEX = `${tables.proposal}_created`;
const PROVENANCE_INDEX = `${tables.proposal}_row`;
const EVIDENCE = `evidence text NOT NULL CHECK (octet_length(evidence) <= ${PROPOSAL_BOUNDS.evidence} AND json_typeof(evidence::json) = 'array')`;

export const definitions: readonly string[] = [
  `CREATE TABLE ${q(tables.receipt)} (
  id text COLLATE "C" PRIMARY KEY,
  app_id text COLLATE "C" NOT NULL,
  store_id text COLLATE "C" NOT NULL,
  source_id text COLLATE "C" NOT NULL,
  realm text COLLATE "C" NOT NULL CHECK (realm IN ('tenant', 'platform')),
  tenant_id text COLLATE "C" NOT NULL,
  actor_id text COLLATE "C" NOT NULL,
  command_id text COLLATE "C" NOT NULL,
  command_version integer NOT NULL CHECK (command_version > 0),
  idempotency_key text COLLATE "C" NOT NULL,
  fingerprint text NOT NULL,
  result_json text NOT NULL CHECK (octet_length(result_json) <= ${COMMAND_RESULT_BYTES} AND result_json::json IS NOT NULL),
  request_id text NOT NULL,
  completed_at timestamptz NOT NULL,
  membership_id text COLLATE "C" NOT NULL,
  membership_version text COLLATE "C" NOT NULL,
  realm_version text COLLATE "C" NOT NULL,
  roles_json text NOT NULL CHECK (octet_length(roles_json) <= 65536 AND json_typeof(roles_json::json) = 'array'),
  deployment text COLLATE "C" NOT NULL,
  target text NOT NULL,
  owners_json text NOT NULL CHECK (octet_length(owners_json) <= ${B.owners} AND json_typeof(owners_json::json) = 'array'),
  keys_json text NOT NULL CHECK (octet_length(keys_json) <= ${B.keys} AND json_typeof(keys_json::json) = 'array'),
  changes_json text NOT NULL CHECK (octet_length(changes_json) <= ${B.changes} AND json_typeof(changes_json::json) = 'array'),
  audit_parts_json text CHECK (audit_parts_json IS NULL OR (octet_length(audit_parts_json) <= ${B.changes * 2} AND json_typeof(audit_parts_json::json) = 'object')),
  manifest_json text COLLATE "C" CHECK (octet_length(manifest_json) BETWEEN 1 AND 65536 AND json_typeof(manifest_json::json) = 'array'),
  event_count integer CHECK (event_count BETWEEN 0 AND 32),
  digest text COLLATE "C" CHECK (digest ~ '^[0-9a-f]{64}$'),
  xact_id xid8,
  ${ACTOR_KIND},
  ${PROPOSAL_ID},
  CHECK (realm = 'tenant' OR tenant_id = ''),
  CHECK ((manifest_json IS NULL) = (event_count IS NULL) AND (manifest_json IS NULL) = (digest IS NULL) AND (manifest_json IS NULL) = (xact_id IS NULL)),
  UNIQUE (app_id, store_id, source_id, realm, tenant_id, actor_id, command_id, command_version, idempotency_key)
)`,
  `CREATE INDEX "${COMPLETED_INDEX}" ON ${q(tables.receipt)} (completed_at)`,
  `CREATE INDEX "${XACT_INDEX}" ON ${q(tables.receipt)} (xact_id) WHERE xact_id IS NOT NULL`,
  `CREATE TABLE ${q(tables.link)} (
  id text COLLATE "C" PRIMARY KEY,
  app_id text COLLATE "C" NOT NULL,
  tenant_id text COLLATE "C" NOT NULL,
  resource text COLLATE "C" NOT NULL,
  row_key text COLLATE "C" NOT NULL,
  name text COLLATE "C" NOT NULL,
  expires_at bigint NOT NULL CHECK (expires_at > 0),
  uses_left integer CHECK (uses_left >= 0),
  revoked_at bigint,
  created_at bigint NOT NULL,
  created_by text COLLATE "C" NOT NULL,
  command text COLLATE "C" NOT NULL,
  receipt text COLLATE "C" NOT NULL,
  opens integer NOT NULL CHECK (opens >= 0),
  last_opened_at bigint,
  ${ROW_STAMP}
)`,
  `CREATE INDEX "${LINK_INDEX}" ON ${q(tables.link)} (app_id, resource, row_key)`,
  `CREATE INDEX "${LINK_EXPIRES_INDEX}" ON ${q(tables.link)} (expires_at)`,
  `CREATE TABLE ${q(tables.proposal)} (
  id text COLLATE "C" PRIMARY KEY,
  kind text COLLATE "C" NOT NULL CHECK (kind IN ('proposal', 'provenance')),
  app_id text COLLATE "C" NOT NULL,
  tenant_id text COLLATE "C" NOT NULL,
  command text COLLATE "C",
  target text COLLATE "C",
  input text CHECK (input IS NULL OR (octet_length(input) <= ${PROPOSAL_BOUNDS.input} AND json_typeof(input::json) = 'object')),
  resource text COLLATE "C",
  row_key text COLLATE "C",
  field text COLLATE "C",
  actor_kind text COLLATE "C" NOT NULL CHECK (actor_kind IN (${listed(MAKER_KINDS)})),
  actor text COLLATE "C" NOT NULL,
  model text,
  model_version text,
  cost_micros bigint CHECK (cost_micros >= 0),
  ${EVIDENCE},
  reason text CHECK (reason IS NULL OR octet_length(reason) <= ${PROPOSAL_BOUNDS.reason}),
  state text COLLATE "C" CHECK (state IS NULL OR state IN (${listed(PROPOSAL_STATES)})),
  decided_by text COLLATE "C",
  decided_at bigint,
  receipt_id text COLLATE "C",
  created_at bigint NOT NULL,
  expires_at bigint,
  CHECK ((kind = 'proposal') = (command IS NOT NULL AND input IS NOT NULL AND reason IS NOT NULL AND state IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK ((kind = 'provenance') = (resource IS NOT NULL AND row_key IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK (kind <> 'proposal' OR ((state = 'proposed') = (decided_at IS NULL))),
  CHECK (kind <> 'provenance' OR ((decided_by IS NULL) = (decided_at IS NULL)))
)`,
  `CREATE INDEX "${PROPOSAL_INDEX}" ON ${q(tables.proposal)} (app_id, tenant_id, state, created_at) WHERE kind = 'proposal'`,
  `CREATE INDEX "${PROPOSAL_CREATED_INDEX}" ON ${q(tables.proposal)} (created_at) WHERE kind = 'proposal'`,
  `CREATE INDEX "${PROVENANCE_INDEX}" ON ${q(tables.proposal)} (app_id, tenant_id, resource, row_key) WHERE kind = 'provenance'`,
];

/* ---------- catalog description ---------- */

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const table = (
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
const c = (
  name: string,
  type: string,
  collation: string | null = null,
  notnull = true,
): PostgresRelationDescription['columns'][number] => ({
  name,
  type,
  notnull,
  collation,
  default: null,
});
const id = (name: string) => c(name, 'text', 'C');
const text = (name: string) => c(name, 'text', 'default');

const REALM = `CHECK ((realm = ANY (ARRAY['tenant'::text, 'platform'::text])))`;
const PLATFORM_TENANTLESS = `CHECK (((realm = 'tenant'::text) OR (tenant_id = ''::text)))`;
const on = (index: string) => index.replace(' ON ', ` ON ${runtimeSchema('postgres')}.`);
const anyOf = (column: string, values: readonly string[]) =>
  `CHECK ((${column} = ANY (ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}])))`;
const EVIDENCE_CHECK = `CHECK (((octet_length(evidence) <= ${PROPOSAL_BOUNDS.evidence}) AND (json_typeof((evidence)::json) = 'array'::text)))`;
const LAYOUT: readonly PostgresRelationDescription[] = [
  table(
    tables.link,
    [
      id('id'),
      id('app_id'),
      id('tenant_id'),
      id('resource'),
      id('row_key'),
      id('name'),
      c('expires_at', 'bigint'),
      c('uses_left', 'integer', null, false),
      c('revoked_at', 'bigint', null, false),
      c('created_at', 'bigint'),
      id('created_by'),
      id('command'),
      id('receipt'),
      c('opens', 'integer'),
      c('last_opened_at', 'bigint', null, false),
      c('row_stamp', 'text', 'C', false),
    ],
    [
      `CHECK ((expires_at > 0))`,
      `CHECK ((opens >= 0))`,
      `CHECK ((uses_left >= 0))`,
      `CHECK (((octet_length(row_stamp) >= 1) AND (octet_length(row_stamp) <= 512)))`,
      `PRIMARY KEY (id)`,
    ],
    [
      on(`CREATE INDEX ${LINK_EXPIRES_INDEX} ON ${tables.link} USING btree (expires_at)`),
      on(`CREATE INDEX ${LINK_INDEX} ON ${tables.link} USING btree (app_id, resource, row_key)`),
      on(`CREATE UNIQUE INDEX ${tables.link}_pkey ON ${tables.link} USING btree (id)`),
    ],
  ),
  table(
    tables.proposal,
    [
      id('id'),
      id('kind'),
      id('app_id'),
      id('tenant_id'),
      c('command', 'text', 'C', false),
      c('target', 'text', 'C', false),
      c('input', 'text', 'default', false),
      c('resource', 'text', 'C', false),
      c('row_key', 'text', 'C', false),
      c('field', 'text', 'C', false),
      id('actor_kind'),
      id('actor'),
      c('model', 'text', 'default', false),
      c('model_version', 'text', 'default', false),
      c('cost_micros', 'bigint', null, false),
      text('evidence'),
      c('reason', 'text', 'default', false),
      c('state', 'text', 'C', false),
      c('decided_by', 'text', 'C', false),
      c('decided_at', 'bigint', null, false),
      c('receipt_id', 'text', 'C', false),
      c('created_at', 'bigint'),
      c('expires_at', 'bigint', null, false),
    ],
    [
      `CHECK ((kind = ANY (ARRAY['proposal'::text, 'provenance'::text])))`,
      `CHECK (((input IS NULL) OR ((octet_length(input) <= ${PROPOSAL_BOUNDS.input}) AND (json_typeof((input)::json) = 'object'::text))))`,
      anyOf('actor_kind', MAKER_KINDS),
      `CHECK ((cost_micros >= 0))`,
      EVIDENCE_CHECK,
      `CHECK (((reason IS NULL) OR (octet_length(reason) <= ${PROPOSAL_BOUNDS.reason})))`,
      `CHECK (((state IS NULL) OR (state = ANY (ARRAY[${PROPOSAL_STATES.map((value) => `'${value}'::text`).join(', ')}]))))`,
      `CHECK (((kind = 'proposal'::text) = ((command IS NOT NULL) AND (input IS NOT NULL) AND (reason IS NOT NULL) AND (state IS NOT NULL) AND (expires_at IS NOT NULL))))`,
      `CHECK (((kind = 'provenance'::text) = ((resource IS NOT NULL) AND (row_key IS NOT NULL))))`,
      `CHECK (((expires_at IS NULL) OR (expires_at > created_at)))`,
      `CHECK (((kind <> 'proposal'::text) OR ((state = 'proposed'::text) = (decided_at IS NULL))))`,
      `CHECK (((kind <> 'provenance'::text) OR ((decided_by IS NULL) = (decided_at IS NULL))))`,
      `PRIMARY KEY (id)`,
    ],
    [
      on(`CREATE INDEX ${PROPOSAL_CREATED_INDEX} ON ${tables.proposal} USING btree (created_at) WHERE (kind = 'proposal'::text)`),
      on(`CREATE UNIQUE INDEX ${tables.proposal}_pkey ON ${tables.proposal} USING btree (id)`),
      on(
        `CREATE INDEX ${PROVENANCE_INDEX} ON ${tables.proposal} USING btree (app_id, tenant_id, resource, row_key) WHERE (kind = 'provenance'::text)`,
      ),
      on(
        `CREATE INDEX ${PROPOSAL_INDEX} ON ${tables.proposal} USING btree (app_id, tenant_id, state, created_at) WHERE (kind = 'proposal'::text)`,
      ),
    ],
  ),
  table(
    tables.receipt,
    [
      id('id'),
      id('app_id'),
      id('store_id'),
      id('source_id'),
      id('realm'),
      id('tenant_id'),
      id('actor_id'),
      id('command_id'),
      c('command_version', 'integer'),
      id('idempotency_key'),
      text('fingerprint'),
      text('result_json'),
      text('request_id'),
      c('completed_at', 'timestamp with time zone'),
      id('membership_id'),
      id('membership_version'),
      id('realm_version'),
      text('roles_json'),
      id('deployment'),
      text('target'),
      text('owners_json'),
      text('keys_json'),
      text('changes_json'),
      c('audit_parts_json', 'text', 'default', false),
      c('manifest_json', 'text', 'C', false),
      c('event_count', 'integer', null, false),
      c('digest', 'text', 'C', false),
      c('xact_id', 'xid8', null, false),
      id('actor_kind'),
      c('proposal_id', 'text', 'C', false),
    ],
    [
      'CHECK ((((manifest_json IS NULL) = (event_count IS NULL)) AND ((manifest_json IS NULL) = (digest IS NULL)) AND ((manifest_json IS NULL) = (xact_id IS NULL))))',
      'CHECK (((event_count >= 0) AND (event_count <= 32)))',
      `CHECK (((audit_parts_json IS NULL) OR ((octet_length(audit_parts_json) <= ${B.changes * 2}) AND (json_typeof((audit_parts_json)::json) = 'object'::text))))`,
      `CHECK (((octet_length(changes_json) <= ${B.changes}) AND (json_typeof((changes_json)::json) = 'array'::text)))`,
      `CHECK (((octet_length(keys_json) <= ${B.keys}) AND (json_typeof((keys_json)::json) = 'array'::text)))`,
      "CHECK (((octet_length(manifest_json) >= 1) AND (octet_length(manifest_json) <= 65536) AND (json_typeof((manifest_json)::json) = 'array'::text)))",
      `CHECK (((octet_length(owners_json) <= ${B.owners}) AND (json_typeof((owners_json)::json) = 'array'::text)))`,
      `CHECK (((octet_length(result_json) <= ${COMMAND_RESULT_BYTES}) AND ((result_json)::json IS NOT NULL)))`,
      `CHECK (((octet_length(roles_json) <= 65536) AND (json_typeof((roles_json)::json) = 'array'::text)))`,
      PLATFORM_TENANTLESS,
      `CHECK ((command_version > 0))`,
      "CHECK ((digest ~ '^[0-9a-f]{64}$'::text))",
      REALM,
      anyOf('actor_kind', RECEIPT_ACTOR_KINDS),
      `CHECK (((octet_length(proposal_id) >= 1) AND (octet_length(proposal_id) <= 128)))`,
      `PRIMARY KEY (id)`,
      `UNIQUE (app_id, store_id, source_id, realm, tenant_id, actor_id, command_id, command_version, idempotency_key)`,
    ],
    [
      on(`CREATE INDEX ${COMPLETED_INDEX} ON ${tables.receipt} USING btree (completed_at)`),
      on(`CREATE INDEX ${XACT_INDEX} ON ${tables.receipt} USING btree (xact_id) WHERE (xact_id IS NOT NULL)`),
      on(
        `CREATE UNIQUE INDEX ${tables.receipt}_app_id_store_id_source_id_realm_tenant_id_a_key ON ${tables.receipt} USING btree (app_id, store_id, source_id, realm, tenant_id, actor_id, command_id, command_version, idempotency_key)`,
      ),
      on(`CREATE UNIQUE INDEX ${tables.receipt}_pkey ON ${tables.receipt} USING btree (id)`),
    ],
  ),
];

const PREVIOUS_LAYOUT: readonly PostgresRelationDescription[] = LAYOUT.map((rel) =>
  rel.name === tables.receipt
    ? {
        ...rel,
        constraints: rel.constraints.map((entry) =>
          entry === `CHECK (((octet_length(result_json) <= ${COMMAND_RESULT_BYTES}) AND ((result_json)::json IS NOT NULL)))`
            ? `CHECK (((octet_length(result_json) <= ${PREVIOUS_COMMAND_RESULT_BYTES}) AND ((result_json)::json IS NOT NULL)))`
            : entry,
        ),
      }
    : rel,
);

const canonical = (value: unknown) => canonicalCommandJson(value, 1_048_576);
const CURRENT_CANONICAL = canonical(LAYOUT);
const PREVIOUS_CANONICAL = canonical(PREVIOUS_LAYOUT);

/** Upgrade a pre-1.3.0 16 KiB PostgreSQL command journal in place to the 256 KiB result_json ceiling. */
export async function upgradePreviousPostgresCommandJournal(client: PgQuery): Promise<boolean> {
  const described = await describePostgresRelations(client, PREFIX);
  if (canonical(described) !== PREVIOUS_CANONICAL) return false;
  if (!(await postgresStoreMetaTableReady(client))) return false;
  const rows = (await client.query(`SELECT version FROM ${POSTGRES_STORE_META_TABLE} WHERE store_id = $1`, [COMMAND_JOURNAL_STORE_ID]))
    .rows;
  if (rows.length !== 1 || Number(rows[0].version) !== JOURNAL_VERSION) return false;
  await client.query(`ALTER TABLE ${q(tables.receipt)} DROP CONSTRAINT IF EXISTS ${tables.receipt}_result_json_check`);
  await client.query(
    `ALTER TABLE ${q(tables.receipt)} ADD CONSTRAINT ${tables.receipt}_result_json_check CHECK (octet_length(result_json) <= ${COMMAND_RESULT_BYTES} AND result_json::json IS NOT NULL)`,
  );
  return true;
}

/** Whether the reserved relations are exactly this version's layout (or the N-1 16 KiB result_json layout). */
async function isLayout(client: PgQuery, trust?: LayoutTrust): Promise<boolean> {
  try {
    const described = async () => {
      const actual = canonical(await describePostgresRelations(client, PREFIX));
      if (actual !== CURRENT_CANONICAL && actual !== PREVIOUS_CANONICAL) throw new Error('layout');
      if (!(await postgresStoreMetaTableReady(client))) throw new Error('layout');
    };
    await (trust ? trust.through(PREFIX, described) : described());
    const rows = (await client.query(`SELECT version FROM ${POSTGRES_STORE_META_TABLE} WHERE store_id = $1`, [COMMAND_JOURNAL_STORE_ID]))
      .rows;
    return rows.length === 1 && Number(rows[0].version) === JOURNAL_VERSION;
  } catch {
    return false;
  }
}

/** Exact layout attestation: unrelated relations under the prefix, an altered
 * column or constraint, an added index, trigger, rule or policy, and an older
 * version all refuse. */
export async function assertPostgresCommandJournal(client: PgQuery, trust?: LayoutTrust): Promise<void> {
  if (!(await isLayout(client, trust)))
    throw new CommandJournalUnavailable(
      layoutRefusal('The command journal', await postgresStoreMetaVersion(client, COMMAND_JOURNAL_STORE_ID), JOURNAL_VERSION),
    );
}

/* The maintenance transaction is the engine's (../postgresMaintenance.ts):
   the schema epoch's provisioning takes the same lock. Re-exported for the
   stores that import it from here. */
export { MIGRATION_LOCK, withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
