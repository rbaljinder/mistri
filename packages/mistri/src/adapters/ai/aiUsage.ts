/**
 * Shared daily AI usage counters (`__mistri_ai_usage` on SQLite, `mistri.ai_usage`
 * on PostgreSQL), shared by the assistant and decision stores so an App that enables
 * both keeps one daily usage ledger instead of two.
 */
import type { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { runtimeName, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { describePostgresRelations, type PostgresRelationDescription } from '../commands/postgresRelations.js';

const AI_USAGE_PREFIX = '__mistri_ai_usage';
export const AI_USAGE_TABLE = '__mistri_ai_usage';

/* ---------- SQLite ---------- */

const SQLITE_DDL = `CREATE TABLE "${AI_USAGE_TABLE}" (
  kind TEXT COLLATE BINARY NOT NULL CHECK (kind IN ('assistant', 'decision')),
  app TEXT COLLATE BINARY NOT NULL,
  tenant TEXT COLLATE BINARY NOT NULL,
  account TEXT COLLATE BINARY NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL,
  tokens INTEGER NOT NULL,
  units INTEGER NOT NULL,
  cost_micros INTEGER NOT NULL,
  PRIMARY KEY (kind, app, tenant, account, day)
)`;

interface SqliteCatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

const sqliteCatalog = (db: DatabaseSync): SqliteCatalogEntry[] =>
  db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM main.sqlite_schema
      WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE`,
    )
    .all(AI_USAGE_PREFIX.length, AI_USAGE_PREFIX, AI_USAGE_PREFIX.length, AI_USAGE_PREFIX) as unknown as SqliteCatalogEntry[];

/** Whether `main."__mistri_ai_usage"` matches this build's exact DDL, with no temp shadow or extra objects. */
export function sqliteAiUsageReady(db: DatabaseSync): boolean {
  try {
    if (
      db
        .prepare(
          `SELECT 1 FROM temp.sqlite_schema
          WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE LIMIT 1`,
        )
        .get(AI_USAGE_PREFIX.length, AI_USAGE_PREFIX, AI_USAGE_PREFIX.length, AI_USAGE_PREFIX)
    )
      return false;
    const entries = sqliteCatalog(db);
    const tables = entries.filter((entry) => entry.type === 'table');
    const indexes = entries.filter((entry) => entry.type === 'index');
    return (
      tables.length === 1 &&
      tables[0].name === AI_USAGE_TABLE &&
      tables[0].sql === SQLITE_DDL &&
      entries.every((entry) => entry.type === 'table' || entry.type === 'index') &&
      indexes.every((entry) => entry.sql === null && entry.tbl_name === AI_USAGE_TABLE)
    );
  } catch {
    return false;
  }
}

/** Inside the caller's transaction: creates `__mistri_ai_usage` when absent, verifies when present. */
export function ensureSqliteAiUsage(db: DatabaseSync): boolean {
  let created = false;
  if (sqliteCatalog(db).length === 0) {
    db.exec(SQLITE_DDL.replace('CREATE TABLE ', 'CREATE TABLE main.'));
    created = true;
  }
  if (!sqliteAiUsageReady(db)) throw new Refusal('The AI usage table is not the layout this version expects.');
  return created;
}

/* ---------- PostgreSQL ---------- */

const PG_NAME = runtimeName('postgres', AI_USAGE_TABLE);
const PG_TABLE = runtimeTable('postgres', PG_NAME);
const PG_SCHEMA = runtimeSchema('postgres');

const POSTGRES_DDL = `CREATE TABLE ${PG_TABLE} (
  kind text COLLATE "C" NOT NULL CHECK (kind IN ('assistant', 'decision')),
  app text COLLATE "C" NOT NULL,
  tenant text COLLATE "C" NOT NULL,
  account text COLLATE "C" NOT NULL,
  day text NOT NULL,
  calls bigint NOT NULL,
  tokens bigint NOT NULL,
  units bigint NOT NULL,
  cost_micros bigint NOT NULL,
  PRIMARY KEY (kind, app, tenant, account, day)
)`;

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const col = (name: string, type: string, collation: string | null = null): PostgresRelationDescription['columns'][number] => ({
  name,
  type,
  notnull: true,
  collation,
  default: null,
});

const PG_LAYOUT: readonly PostgresRelationDescription[] = [
  {
    schema: PG_SCHEMA,
    name: PG_NAME,
    kind: 'r',
    rls: false,
    columns: [
      col('kind', 'text', 'C'),
      col('app', 'text', 'C'),
      col('tenant', 'text', 'C'),
      col('account', 'text', 'C'),
      col('day', 'text', 'default'),
      col('calls', 'bigint'),
      col('tokens', 'bigint'),
      col('units', 'bigint'),
      col('cost_micros', 'bigint'),
    ],
    constraints: [
      "CHECK ((kind = ANY (ARRAY['assistant'::text, 'decision'::text])))",
      'PRIMARY KEY (kind, app, tenant, account, day)',
    ].sort(byCodeUnit),
    indexes: [`CREATE UNIQUE INDEX ${PG_NAME}_pkey ON ${PG_SCHEMA}.${PG_NAME} USING btree (kind, app, tenant, account, day)`],
    triggers: 0,
    rules: 0,
    policies: 0,
  },
];

const canonical = (value: unknown) => canonicalCommandJson(value, 1_048_576);
const sortedDescription = (relations: PostgresRelationDescription[]) =>
  relations
    .map((relation) => ({
      ...relation,
      constraints: [...relation.constraints].sort(byCodeUnit),
      indexes: [...relation.indexes].sort(byCodeUnit),
    }))
    .sort((a, b) => byCodeUnit(a.name, b.name));

/** Whether `mistri.ai_usage` matches this build's exact catalog description. */
export async function postgresAiUsageReady(client: PgQuery): Promise<boolean> {
  try {
    const actual = sortedDescription(await describePostgresRelations(client, AI_USAGE_PREFIX));
    return canonical(actual) === canonical(PG_LAYOUT);
  } catch {
    return false;
  }
}

/** Inside the caller's transaction: creates `mistri.ai_usage` when absent, verifies when present. */
export async function ensurePostgresAiUsage(client: PgQuery): Promise<boolean> {
  let created = false;
  if ((await describePostgresRelations(client, AI_USAGE_PREFIX)).length === 0) {
    await client.query(POSTGRES_DDL);
    created = true;
  }
  if (!(await postgresAiUsageReady(client))) throw new Refusal('The PostgreSQL AI usage table is not the layout this version expects.');
  return created;
}
