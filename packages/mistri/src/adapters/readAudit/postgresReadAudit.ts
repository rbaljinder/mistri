/**
 * The read audit on PostgreSQL: the SQLite layout, in the runtime schema
 * beside record history. Attestation compares the catalog description with
 * the pinned one, the identity column's sequence left out (see record
 * history), and counts the two rules that make the log append-only: rules
 * rather than triggers, as the account audit trail does (postgresAuthStore.ts),
 * so an UPDATE or DELETE by the App's own role does nothing instead of failing
 * a request that never meant to touch it.
 */
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { attestOnce } from '@mistriwork/engine/adapters/postgresTransactionHandle.js';
import { ensurePostgresStoreMeta, postgresStoreMetaReady, postgresStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { describePostgresRelations, type PostgresRelationDescription } from '../commands/postgresRelations.js';
import { withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import {
  READ_AUDIT_AT_INDEX,
  READ_AUDIT_LIMITS,
  READ_AUDIT_PREFIX,
  READ_AUDIT_PRUNE_SETTING,
  READ_AUDIT_RECORD_INDEX,
  READ_AUDIT_STORE_ID,
  READ_AUDIT_TABLES,
  READ_AUDIT_VERSION,
  READ_ROUTES,
  ReadAuditUnavailable,
  assertReadAuditQuery,
  assertReadAuditRow,
  readAuditFilters,
  storedReadAudit,
  type ReadAuditQuery,
  type ReadAuditRow,
  type StoredReadAudit,
} from './readAudit.js';
import { postgresRuntimeNames, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

const { row: log } = postgresRuntimeNames(READ_AUDIT_TABLES);
const q = (name: string) => runtimeTable('postgres', name);
const layoutMessage = async (client: PgQuery) =>
  layoutRefusal('The read audit store', await postgresStoreMetaVersion(client, READ_AUDIT_STORE_ID), READ_AUDIT_VERSION);

const APPEND_ONLY_FUNCTION = `CREATE OR REPLACE FUNCTION ${runtimeSchema('postgres')}.read_audit_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $body$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('${READ_AUDIT_PRUNE_SETTING}', true) = 'on' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'The read audit is append-only; retention goes through prune.';
END $body$`;
const APPEND_ONLY_TRIGGER = `CREATE TRIGGER "${log}_append_only" BEFORE DELETE OR UPDATE ON ${q(log)} FOR EACH ROW EXECUTE FUNCTION ${runtimeSchema('postgres')}.read_audit_append_only()`;

const routes = READ_ROUTES.map((route) => `'${route}'`).join(', ');
const definitions: readonly string[] = [
  `CREATE TABLE ${q(log)} (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL,
  app text COLLATE "C" NOT NULL CHECK (octet_length(app) <= ${READ_AUDIT_LIMITS.app}),
  tenant text COLLATE "C" NOT NULL CHECK (octet_length(tenant) <= ${READ_AUDIT_LIMITS.tenant}),
  actor text COLLATE "C" NOT NULL CHECK (octet_length(actor) <= ${READ_AUDIT_LIMITS.actor}),
  visit text COLLATE "C" CHECK (octet_length(visit) <= ${READ_AUDIT_LIMITS.visit}),
  resource text COLLATE "C" NOT NULL CHECK (octet_length(resource) <= ${READ_AUDIT_LIMITS.resource}),
  route text NOT NULL CHECK (route IN (${routes})),
  record_key text COLLATE "C" CHECK (octet_length(record_key) <= ${READ_AUDIT_LIMITS.record}),
  query_json text CHECK (octet_length(query_json) <= ${READ_AUDIT_LIMITS.query}),
  row_count integer CHECK (row_count >= 0),
  ids_json text CHECK (octet_length(ids_json) <= ${READ_AUDIT_LIMITS.ids}),
  command text COLLATE "C" CHECK (octet_length(command) <= ${READ_AUDIT_LIMITS.command}),
  roles_json text CHECK (octet_length(roles_json) <= ${READ_AUDIT_LIMITS.roles}),
  membership text COLLATE "C" CHECK (octet_length(membership) <= ${READ_AUDIT_LIMITS.membership}),
  scope text COLLATE "C" CHECK (octet_length(scope) <= ${READ_AUDIT_LIMITS.scope}),
  CHECK ((command IS NULL) <> (route = 'command'))
)`,
  `CREATE INDEX "${READ_AUDIT_RECORD_INDEX}" ON ${q(log)} (resource, record_key, id)`,
  `CREATE INDEX "${READ_AUDIT_AT_INDEX}" ON ${q(log)} (at)`,
  APPEND_ONLY_FUNCTION,
  APPEND_ONLY_TRIGGER,
];

const AT_ISO = `to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const column = (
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
const table = (
  name: string,
  columns: PostgresRelationDescription['columns'],
  constraints: string[],
  indexes: string[],
  triggers = 0,
  rules = 0,
): PostgresRelationDescription => ({
  schema: runtimeSchema('postgres'),
  name,
  kind: 'r',
  rls: false,
  columns,
  constraints: [...constraints].sort(byCodeUnit),
  indexes: [...indexes].sort(byCodeUnit),
  triggers,
  rules,
  policies: 0,
});
const bytes = (name: string, limit: number) => `CHECK ((octet_length(${name}) <= ${limit}))`;

const PREVIOUS_READ_ROUTES: readonly string[] = READ_ROUTES.filter((route) => route !== 'link');
const routeCheck = (routeList: readonly string[]) =>
  `CHECK ((route = ANY (ARRAY[${routeList.map((route) => `'${route}'::text`).join(', ')}])))`;

const layoutFor = (routeList: readonly string[]): readonly PostgresRelationDescription[] => [
  table(
    log,
    [
      column('id', 'bigint'),
      column('at', 'timestamp with time zone'),
      column('app', 'text', 'C'),
      column('tenant', 'text', 'C'),
      column('actor', 'text', 'C'),
      column('visit', 'text', 'C', false),
      column('resource', 'text', 'C'),
      column('route', 'text', 'default'),
      column('record_key', 'text', 'C', false),
      column('query_json', 'text', 'default', false),
      column('row_count', 'integer', null, false),
      column('ids_json', 'text', 'default', false),
      column('command', 'text', 'C', false),
      column('roles_json', 'text', 'default', false),
      column('membership', 'text', 'C', false),
      column('scope', 'text', 'C', false),
    ],
    [
      bytes('app', READ_AUDIT_LIMITS.app),
      bytes('tenant', READ_AUDIT_LIMITS.tenant),
      bytes('actor', READ_AUDIT_LIMITS.actor),
      bytes('visit', READ_AUDIT_LIMITS.visit),
      bytes('resource', READ_AUDIT_LIMITS.resource),
      bytes('record_key', READ_AUDIT_LIMITS.record),
      bytes('query_json', READ_AUDIT_LIMITS.query),
      bytes('ids_json', READ_AUDIT_LIMITS.ids),
      bytes('command', READ_AUDIT_LIMITS.command),
      bytes('roles_json', READ_AUDIT_LIMITS.roles),
      bytes('membership', READ_AUDIT_LIMITS.membership),
      bytes('scope', READ_AUDIT_LIMITS.scope),
      "CHECK (((command IS NULL) <> (route = 'command'::text)))",
      routeCheck(routeList),
      'CHECK ((row_count >= 0))',
      'PRIMARY KEY (id)',
    ],
    [
      `CREATE INDEX ${READ_AUDIT_AT_INDEX} ON ${runtimeSchema('postgres')}.${log} USING btree (at)`,
      `CREATE INDEX ${READ_AUDIT_RECORD_INDEX} ON ${runtimeSchema('postgres')}.${log} USING btree (resource, record_key, id)`,
      `CREATE UNIQUE INDEX ${log}_pkey ON ${runtimeSchema('postgres')}.${log} USING btree (id)`,
    ],
    1,
    0,
  ),
];

/* What the DDL above reads back as, pinned so the attestation is of this layout. */
const LAYOUT: readonly PostgresRelationDescription[] = layoutFor(READ_ROUTES);
const PREVIOUS_LAYOUT: readonly PostgresRelationDescription[] = layoutFor(PREVIOUS_READ_ROUTES);

const canonical = (value: unknown) => canonicalCommandJson(value, 1_048_576);

const readAuditRelations = async (client: PgQuery): Promise<PostgresRelationDescription[]> =>
  (await describePostgresRelations(client, READ_AUDIT_PREFIX)).filter(
    (relation) => !(relation.kind === 'S' && relation.schema === runtimeSchema('postgres') && relation.name === `${log}_id_seq`),
  );

/** Whether the reserved relations and `store_meta` row are exactly this version's layout, rules included. */
export async function postgresReadAuditReady(client: PgQuery): Promise<boolean> {
  try {
    const actual = await readAuditRelations(client);
    if (canonical(actual) !== canonical(LAYOUT)) return false;
    const row = await postgresStoreMetaReady(client, READ_AUDIT_STORE_ID, READ_AUDIT_VERSION);
    return row !== null && row.bindingJson === null && !row.immutable;
  } catch {
    return false;
  }
}

/** Explicit maintenance, under the shared migration lock: creates this version
 * where no store exists, upgrades an exact prior v1 route constraint in place,
 * changes nothing where it already matches, and refuses anything else. */
export async function provisionPostgresReadAudit(url: string): Promise<{ version: typeof READ_AUDIT_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Read audit provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => {
    let provisioned = false;
    const existing = await describePostgresRelations(client, READ_AUDIT_PREFIX);
    if (!existing.length) {
      for (const ddl of definitions) await client.query(ddl);
      try {
        await ensurePostgresStoreMeta(client, READ_AUDIT_STORE_ID, READ_AUDIT_VERSION);
      } catch {
        throw new ReadAuditUnavailable(await layoutMessage(client));
      }
      provisioned = true;
    } else {
      const actual = existing.filter(
        (relation) => !(relation.kind === 'S' && relation.schema === runtimeSchema('postgres') && relation.name === `${log}_id_seq`),
      );
      const meta = await postgresStoreMetaReady(client, READ_AUDIT_STORE_ID, READ_AUDIT_VERSION);
      if (canonical(actual) === canonical(PREVIOUS_LAYOUT) && meta !== null && meta.bindingJson === null && !meta.immutable) {
        const { rows } = await client.query(
          `SELECT c.conname
           FROM pg_catalog.pg_constraint c
           JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
           WHERE n.nspname = $1 AND r.relname = $2 AND c.contype = 'c' AND pg_catalog.pg_get_constraintdef(c.oid) = $3`,
          [runtimeSchema('postgres'), log, routeCheck(PREVIOUS_READ_ROUTES)],
        );
        if (rows.length === 1) {
          const conname = String((rows[0] as { conname: unknown }).conname).replace(/"/g, '""');
          await client.query(
            `ALTER TABLE ${q(log)} DROP CONSTRAINT "${conname}", ADD CONSTRAINT "${conname}" CHECK (route IN (${routes}))`,
          );
          provisioned = true;
        }
      }
    }
    if (!(await postgresReadAuditReady(client))) throw new ReadAuditUnavailable(await layoutMessage(client));
    return { version: READ_AUDIT_VERSION, provisioned };
  });
}

const COLUMNS = 15;

/** Attest the read audit store once per adapter on a transaction handle (`attestOnce`), or in full on a bare client. */
export async function assertPostgresReadAudit(client: PgQuery): Promise<void> {
  await attestOnce(client, READ_AUDIT_PREFIX, async () => {
    if (!(await postgresReadAuditReady(client))) throw new ReadAuditUnavailable(await layoutMessage(client));
  });
}

/** One multi-row INSERT statement for `rows`, validated first. */
export function postgresReadAuditInsertStatement(rows: readonly ReadAuditRow[]): { text: string; values: unknown[] } {
  for (const row of rows) assertReadAuditRow(row);
  const places = rows.map((_, at) => `(${Array.from({ length: COLUMNS }, (_, column) => `$${at * COLUMNS + column + 1}`).join(', ')})`);
  return {
    text: `INSERT INTO ${q(log)} (at, app, tenant, actor, visit, resource, route, record_key, query_json, row_count, ids_json, command, roles_json, membership, scope)
    VALUES ${places.join(', ')}`,
    values: rows.flatMap((row) => [
      row.at,
      row.app,
      row.tenant,
      row.actor,
      row.visit ?? null,
      row.resource,
      row.route,
      row.record ?? null,
      row.query ?? null,
      row.count ?? null,
      row.ids ?? null,
      row.command ?? null,
      row.roles === undefined ? null : JSON.stringify(row.roles),
      row.membership ?? null,
      row.scope ?? null,
    ]),
  };
}

/**
 * Rows gathered by a group commit (groupCommit.ts), in one INSERT: one
 * statement, so they are written together or not at all, and every read they
 * name is answered alike.
 */
export async function appendPostgresReadAudits(client: PgQuery, rows: readonly ReadAuditRow[], attested = false): Promise<number[]> {
  for (const row of rows) assertReadAuditRow(row);
  if (!rows.length) return [];
  if (!attested && !(await postgresReadAuditReady(client))) throw new ReadAuditUnavailable(await layoutMessage(client));
  const statement = postgresReadAuditInsertStatement(rows);
  const result = await client.query(`${statement.text} RETURNING id::text AS id`, statement.values);
  return (result.rows as Array<{ id: string }>).map((row) => Number(row.id));
}

/* `attested`: the adapter holds an attestation under the schema epoch it just read (postgres.ts, storeAttested). */
export async function readPostgresReadAudit(client: PgQuery, query: ReadAuditQuery, attested = false): Promise<StoredReadAudit[]> {
  assertReadAuditQuery(query);
  if (!attested && !(await postgresReadAuditReady(client))) throw new ReadAuditUnavailable(await layoutMessage(client));
  const targets = query.targets?.filter((target) => target.records.length > 0);
  if (query.targets !== undefined && !targets?.length) return [];
  const filters = readAuditFilters(query);
  const params: unknown[] = filters.map(([, , value]) => value);
  const clauses = filters.map(([name, op], index) =>
    op === 'shown'
      ? `(${name} = $${index + 1} OR ids_json::jsonb @> jsonb_build_array($${index + 1}::text))`
      : `${name} ${op} $${index + 1}${name === 'id' ? '::bigint' : name === 'at' ? '::timestamptz' : ''}`,
  );
  if (targets?.length) {
    const targetClauses: string[] = [];
    for (const target of targets) {
      const resourceParam = params.push(target.resource);
      const recordsParam = params.push([...target.records]);
      targetClauses.push(
        `(resource = $${resourceParam} AND (record_key = ANY($${recordsParam}::text[]) OR (ids_json IS NOT NULL AND ids_json::jsonb ?| $${recordsParam}::text[])))`,
      );
    }
    clauses.push(`(${targetClauses.join(' OR ')})`);
  }
  const order = query.after !== undefined ? 'ASC' : 'DESC';
  const result = await client.query(
    `SELECT id::text AS id, ${AT_ISO} AS at, app, tenant, actor, visit, resource, route, record_key, query_json, row_count, ids_json, command, roles_json, membership, scope
    FROM ${q(log)} ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    ORDER BY ${q(log)}.id ${order} LIMIT $${params.length + 1}`,
    [...params, query.limit],
  );
  return (result.rows as Array<Record<string, unknown>>).map(storedReadAudit);
}
