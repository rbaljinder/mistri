/**
 * PostgreSQL catalog metadata readers (triggers, constraints, and trigger-effect
 * facts) extracted from PostgresAdapter so the core adapter stays focused on
 * connection lifecycle, reads, and writes.
 */
import type { DatabaseSchema } from '../shared/schema.js';
import type { TableConstraint } from './adapter.js';
import type { PgConnectionManager, PgQuery } from './postgresPool.js';
import { primaryReads } from './replicas.js';
import { effectCatalogFacts } from './scoped/postgresScopeCatalog.js';
import type { ScopeTrigger } from './scoped/scopeTriggers.js';
import type { TriggerKeyFacts } from './scoped/triggerEffects.js';
import {
  postgresTriggerAnalyzer,
  postgresTriggersByTable,
  postgresTriggerStatement,
  readPostgresTableCode,
  type PostgresTriggerAnalyzer,
} from './scoped/postgresTriggers.js';

/**
 * Each table's triggers, read as a scoped write reads them on its writer. On
 * a writer, inside a transaction rolled back: the proof has PostgreSQL parse
 * each condition into a temporary view (postgresTriggers.ts), which a
 * read-only transaction may not make. Without a writer nothing with a
 * condition is proven, and such a trigger is then said to block.
 */
export async function readPostgresTriggers(
  connections: PgConnectionManager,
  conn: () => Promise<PgQuery>,
  schema: DatabaseSchema,
): Promise<ReadonlyMap<string, readonly ScopeTrigger[]>> {
  const tables = schema.tables.filter((table) => !table.isView);
  const read = async (db: PgQuery, analyzer: PostgresTriggerAnalyzer | undefined) => {
    const triggers = await postgresTriggersByTable((await db.query(postgresTriggerStatement(false))).rows, analyzer);
    const code = await readPostgresTableCode(db, tables);
    return (key: string) => [...(triggers.get(key)?.triggers ?? []), ...(code.get(key) ?? [])];
  };
  const byTable = await connections
    .withWriteClient(async (write) => {
      await write.query('BEGIN');
      try {
        return await read(write, postgresTriggerAnalyzer(write));
      } finally {
        await write.query('ROLLBACK');
      }
    })
    .catch(() => primaryReads(async () => read(await conn(), undefined)));
  const found = new Map<string, readonly ScopeTrigger[]>();
  for (const table of tables) {
    const triggers = byTable(`${table.schema}.${table.name}`);
    if (triggers.length) found.set(table.id, triggers);
  }
  return found;
}

/**
 * Each table's constraints and unique indexes by name, with what an exclusion constraint excludes: its index
 * method, each key's expression and operator as the catalog writes them, and its predicate. On the reader.
 */
export async function readPostgresConstraints(
  conn: () => Promise<PgQuery>,
  schema: DatabaseSchema,
): Promise<ReadonlyMap<string, readonly TableConstraint[]>> {
  const tables = new Map(schema.tables.filter((table) => !table.isView).map((table) => [`${table.schema}.${table.name}`, table.id]));
  const rows = await primaryReads(async () =>
    (await conn()).query(
      `SELECT n.nspname AS schema, c.relname AS "table", con.conname AS name, con.contype::text AS kind, con.condeferrable AS deferrable,
              am.amname AS method, pg_catalog.pg_get_expr(i.indpred, i.indrelid) AS predicate,
              (SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
                        'expression', pg_catalog.pg_get_indexdef(con.conindid, k.ord::int, false), 'operator', o.oprname) ORDER BY k.ord)
                 FROM unnest(con.conexclop) WITH ORDINALITY AS k(op, ord)
                 JOIN pg_catalog.pg_operator o ON o.oid = k.op) AS keys
         FROM pg_catalog.pg_constraint con
         JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = con.conindid AND con.contype = 'x'
         LEFT JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
         LEFT JOIN pg_catalog.pg_am am ON am.oid = ic.relam
        WHERE con.contype IN ('x', 'u', 'p', 'c', 'f')
       UNION ALL
       SELECT n.nspname, c.relname, ic.relname, 'u', false, NULL, NULL, NULL
         FROM pg_catalog.pg_index i
         JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
         JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE i.indisunique AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = i.indexrelid)
        ORDER BY 1, 2, 3`,
    ),
  );
  const kinds: Record<string, TableConstraint['kind']> = {
    x: 'exclusion',
    u: 'unique',
    p: 'unique',
    c: 'check',
    f: 'reference',
  };
  const found = new Map<string, TableConstraint[]>();
  for (const row of rows.rows as Array<Record<string, unknown>>) {
    const id = tables.get(`${String(row.schema)}.${String(row.table)}`);
    const kind = kinds[String(row.kind)];
    if (!id || !kind) continue;
    const keys = Array.isArray(row.keys) ? (row.keys as Array<{ expression: unknown; operator: unknown }>) : [];
    found.set(id, [
      ...(found.get(id) ?? []),
      {
        name: String(row.name),
        kind,
        named: true,
        ...(kind === 'exclusion'
          ? {
              exclusion: {
                method: String(row.method ?? ''),
                keys: keys.map((key) => ({
                  expression: String(key.expression),
                  operator: String(key.operator),
                })),
                ...(typeof row.predicate === 'string' ? { predicate: row.predicate } : {}),
                deferrable: row.deferrable === true,
              },
            }
          : {}),
      },
    ]);
  }
  return found;
}

/**
 * What a write reads of `tables` to judge a trigger's effects (postgresScopeCatalog.ts effectCatalogFacts): their
 * keys, which are in a partition or inheritance hierarchy, and which a scoped write cannot target. On a writer where there is one,
 * inside a transaction rolled back, so the privileges read are the writer's, as `triggers` reads.
 */
export async function readPostgresTriggerKeys(
  connections: PgConnectionManager,
  conn: () => Promise<PgQuery>,
  tables: readonly string[],
  rowSecurity: Parameters<typeof effectCatalogFacts>[2],
): Promise<TriggerKeyFacts> {
  return connections
    .withWriteClient(async (write) => {
      await write.query('BEGIN');
      try {
        return await effectCatalogFacts(write, tables, rowSecurity);
      } finally {
        await write.query('ROLLBACK');
      }
    })
    .catch(() => primaryReads(async () => effectCatalogFacts(await conn(), tables, rowSecurity)));
}
