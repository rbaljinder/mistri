/** Dedicated placement storage. No native journal migration or
 * synthetic membership namespace. Provisioning is an explicit owner action. */
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  POSTGRES_STORE_META_TABLE,
  ensurePostgresStoreMeta,
  ensureSqliteStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
  type StoreMetaRow,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { describePostgresRelations, type PostgresRelationDescription } from './postgresRelations.js';
import { withPostgresMaintenanceTransaction } from './postgresCommandJournal.js';
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { runtimeName, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

export const PUBLIC_PLACEMENT_STORE_ID = 'public-placement';
export const PUBLIC_PLACEMENT_PREFIX = '__mistri_public_placement_';
export const PUBLIC_PLACEMENT_TABLES = Object.freeze({
  receipt: `${PUBLIC_PLACEMENT_PREFIX}receipt`,
});
const { receipt } = PUBLIC_PLACEMENT_TABLES;
const FORMAT_OWNER = 'mistri.public-placement';
const VERSION = 1;
export const placementNamespaceColumns = [
  'issuer_id',
  'source_identity',
  'app_id',
  'form',
  'tenant',
  'command_id',
  'command_version',
  'submission',
] as const;
export const placementReceiptColumns = [
  'id',
  ...placementNamespaceColumns,
  'fingerprint',
  'result_json',
  'request_id',
  'completed_at',
  'epoch',
  /* The submission's audit, in the receipt's own row as the command journal
     keeps it: the resource it wrote, and per target its key and its changes,
     each a JSON array of the exact texts given. */
  'target',
  'keys_json',
  'changes_json',
] as const;
const integer = (name: string) => ['command_version', 'ordinal'].includes(name);
const q = (name: string) => `"${name}"`;
export const placementTable = (dialect: 'sqlite' | 'postgres', name: string) => runtimeTable(dialect, name);
const fail = (message?: string): never => {
  throw new Refusal(message ?? 'Public placement journal requires explicit v1 provisioning and an intact layout.');
};

function definitions(dialect: 'sqlite' | 'postgres'): ReadonlyMap<string, string> {
  const pg = dialect === 'postgres';
  const column = (name: string) => `${name} ${integer(name) ? 'INTEGER' : `TEXT COLLATE ${pg ? '"C"' : 'BINARY'}`} NOT NULL`;
  const at = (name: string) => (pg ? placementTable(dialect, name) : q(name));
  return new Map([
    [
      receipt,
      `CREATE TABLE ${at(receipt)} (\n  ${placementReceiptColumns.map(column).join(',\n  ')},\n  CONSTRAINT mistri_pp_receipt_pk PRIMARY KEY (id),\n  CONSTRAINT mistri_pp_receipt_scope UNIQUE (${placementNamespaceColumns.join(', ')})\n)`,
    ],
  ]);
}

// Stable format ownership, not an issuer, tenant membership, connection alias
// or deployment epoch. Only explicit provisioning writes this durable marker.
const fingerprintOf = (dialect: 'sqlite' | 'postgres', entries: unknown[]) =>
  createHash('sha256')
    .update(canonicalCommandJson([FORMAT_OWNER, VERSION, dialect, entries], 1_048_576))
    .digest('hex');
const fingerprints = Object.fromEntries(
  (['sqlite', 'postgres'] as const).map((dialect) => [dialect, fingerprintOf(dialect, [...definitions(dialect)])]),
);
const bindingFor = (dialect: 'sqlite' | 'postgres') =>
  JSON.stringify({ format_owner: FORMAT_OWNER, schema_fingerprint: fingerprints[dialect] });
const layoutMessage = (found: unknown) => layoutRefusal('The public placement journal', found, VERSION);
function attestMarker(row: StoreMetaRow | null, dialect: 'sqlite' | 'postgres'): void {
  if (!row || row.immutable || row.version !== VERSION || typeof row.bindingJson !== 'string') return fail(layoutMessage(row?.version));
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.bindingJson) as Record<string, unknown>;
  } catch {
    return fail(layoutMessage(row.version));
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 2 ||
    parsed.format_owner !== FORMAT_OWNER ||
    parsed.schema_fingerprint !== fingerprints[dialect]
  )
    fail(layoutMessage(row.version));
}

interface Entry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}
function sqliteEntries(db: DatabaseSync, schema: 'main' | 'temp'): Entry[] {
  return db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM ${schema}.sqlite_schema
    WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE`,
    )
    .all(
      PUBLIC_PLACEMENT_PREFIX.length,
      PUBLIC_PLACEMENT_PREFIX,
      PUBLIC_PLACEMENT_PREFIX.length,
      PUBLIC_PLACEMENT_PREFIX,
    ) as unknown as Entry[];
}

/** Introspection only: never creates tables on serve or recovery. */
export function assertSqlitePublicPlacementJournal(db: DatabaseSync): void {
  const layout = definitions('sqlite'),
    entries = sqliteEntries(db, 'main');
  const tables = entries.filter((entry) => entry.type === 'table');
  if (
    db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1 ||
    sqliteEntries(db, 'temp').length ||
    tables.length !== layout.size ||
    tables.some((entry) => layout.get(entry.name) !== entry.sql) ||
    entries.some((entry) => entry.type !== 'table' && !(entry.type === 'index' && entry.sql === null && layout.has(entry.tbl_name)))
  )
    fail(layoutMessage(sqliteStoreMetaVersion(db, PUBLIC_PLACEMENT_STORE_ID)));
  const row = sqliteStoreMetaReady(db, PUBLIC_PLACEMENT_STORE_ID, VERSION);
  if (!row) fail(layoutMessage(sqliteStoreMetaVersion(db, PUBLIC_PLACEMENT_STORE_ID)));
  attestMarker(row, 'sqlite');
}

export function provisionSqlitePublicPlacementJournal(path: string): {
  version: 1;
  provisioned: boolean;
} {
  if (!statSync(path).isFile()) fail();
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      const provisioned = sqliteEntries(db, 'main').length === 0 && sqliteStoreMetaRow(db, PUBLIC_PLACEMENT_STORE_ID) === null;
      if (provisioned) {
        for (const ddl of definitions('sqlite').values()) db.exec(ddl.replace('CREATE TABLE ', 'CREATE TABLE main.'));
        ensureSqliteStoreMeta(db, PUBLIC_PLACEMENT_STORE_ID, VERSION, { bindingJson: bindingFor('sqlite') });
      }
      assertSqlitePublicPlacementJournal(db);
      db.exec('COMMIT');
      return { version: 1, provisioned };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* Preserve cause. */
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

const sorted = (items: string[]) => items.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
function pgTable(name: string, columns: readonly string[], constraints: string[], indexes: string[]): PostgresRelationDescription {
  return {
    schema: runtimeSchema('postgres'),
    name,
    kind: 'r',
    rls: false,
    triggers: 0,
    rules: 0,
    policies: 0,
    columns: columns.map((name) => ({
      name,
      type: integer(name) ? 'integer' : 'text',
      notnull: true,
      collation: integer(name) ? null : 'C',
      default: null,
    })),
    constraints: sorted(constraints),
    indexes: sorted(indexes),
  };
}
// Expected catalog shape derived from our fixed DDL, never learned from the
// installed database. Deliberately separate from parameterized receipt SQL.
const pgReceipt = runtimeName('postgres', receipt);
const pgLayout = [
  pgTable(
    pgReceipt,
    placementReceiptColumns,
    ['PRIMARY KEY (id)', `UNIQUE (${placementNamespaceColumns.join(', ')})`],
    [
      `CREATE UNIQUE INDEX mistri_pp_receipt_pk ON ${runtimeSchema('postgres')}.${pgReceipt} USING btree (id)`,
      `CREATE UNIQUE INDEX mistri_pp_receipt_scope ON ${runtimeSchema('postgres')}.${pgReceipt} USING btree (${placementNamespaceColumns.join(', ')})`,
    ],
  ),
];

export async function assertPostgresPublicPlacementJournal(db: PgQuery): Promise<void> {
  const actual = await describePostgresRelations(db, PUBLIC_PLACEMENT_PREFIX);
  if (canonicalCommandJson(actual, 1_048_576) !== canonicalCommandJson(pgLayout, 1_048_576))
    fail(layoutMessage(await postgresStoreMetaVersion(db, PUBLIC_PLACEMENT_STORE_ID)));
  const row = await postgresStoreMetaReady(db, PUBLIC_PLACEMENT_STORE_ID, VERSION);
  if (!row) fail(layoutMessage(await postgresStoreMetaVersion(db, PUBLIC_PLACEMENT_STORE_ID)));
  attestMarker(row, 'postgres');
}

/** DDL pin before introspection, held through transaction completion. */
export async function pinPostgresPublicPlacementJournal(db: PgQuery): Promise<void> {
  await db.query(`LOCK TABLE ${POSTGRES_STORE_META_TABLE}, ${placementTable('postgres', receipt)} IN ROW EXCLUSIVE MODE`);
  // A marker is a data fact too: hold it against UPDATE/DELETE through commit.
  await db.query(`SELECT version FROM ${POSTGRES_STORE_META_TABLE} WHERE store_id = $1 FOR SHARE`, [PUBLIC_PLACEMENT_STORE_ID]);
  await assertPostgresPublicPlacementJournal(db);
}

export function provisionPostgresPublicPlacementJournal(url: string): Promise<{ version: 1; provisioned: boolean }> {
  return withPostgresMaintenanceTransaction(url, async (db) => {
    const provisioned =
      (await describePostgresRelations(db, PUBLIC_PLACEMENT_PREFIX)).length === 0 &&
      (await postgresStoreMetaRow(db, PUBLIC_PLACEMENT_STORE_ID)) === null;
    if (provisioned) {
      for (const ddl of definitions('postgres').values()) await db.query(ddl);
      await ensurePostgresStoreMeta(db, PUBLIC_PLACEMENT_STORE_ID, VERSION, { bindingJson: bindingFor('postgres') });
    }
    await pinPostgresPublicPlacementJournal(db);
    return { version: 1, provisioned };
  });
}
