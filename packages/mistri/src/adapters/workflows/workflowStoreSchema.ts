// The workflow store's layout on SQLite and PostgreSQL: its tables, its migration, and the checks that refuse a foreign file.
import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describePostgresRelations, withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournal.js';
import type { LayoutTrust } from '../commands/postgresRelations.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import {
  ensurePostgresStoreMeta,
  ensureSqliteStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaVersion,
  sqliteStoreMetaReady,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import {
  STEP_KINDS,
  STEP_STATUSES,
  WORKFLOW_STATES,
  workflowFail,
  WorkflowStoreUnavailable,
  WORKFLOW_JSON_MAX,
} from './workflowStoreTypes.js';
import { postgresRuntimeNames, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

/* The reserved runtime prefix, as every runtime namespace uses: the App
   catalog and the command facade hide whatever sits under it
   (shared/runtimeTables.ts). The workflow store is its own namespace beside
   the job store's, in the same database, so the job store's exact-catalog
   attestation never sees it. */
export const WORKFLOW_PREFIX = '__mistri_workflow_';
/** Store identifier in the shared `store_meta` table (SQLite uses `'workflows'`; PostgreSQL uses `'workflows:<namespace>'`). */
const WORKFLOW_META_STORE_ID = 'workflows';
const workflowPostgresStoreId = (namespace: string): string => `${WORKFLOW_META_STORE_ID}:${namespace}`;
export const WORKFLOW_STORE_VERSION = 1;
export const WORKFLOW_TABLES = Object.freeze({
  instance: `${WORKFLOW_PREFIX}instance`,
  event: `${WORKFLOW_PREFIX}event`,
});
const WORKFLOW_EVENT_KINDS = Object.freeze(['step', 'signal', 'action'] as const);
/** What an operator did to an instance, kept in its history. */
const WORKFLOW_ACTIONS = Object.freeze(['cancel', 'retry'] as const);
const t = WORKFLOW_TABLES;
const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(',');

/* ---------- SQLite ---------- */

const text = (name: string, max: number) =>
  `${name} TEXT COLLATE BINARY NOT NULL CHECK (typeof(${name})='text' AND instr(${name},char(0))=0 AND length(CAST(${name} AS BLOB)) BETWEEN 1 AND ${max})`;
const maybeText = (name: string, max: number) =>
  `${name} TEXT COLLATE BINARY CHECK (${name} IS NULL OR (typeof(${name})='text' AND instr(${name},char(0))=0 AND length(CAST(${name} AS BLOB)) BETWEEN 1 AND ${max}))`;
const integer = (name: string) => `${name} INTEGER NOT NULL CHECK (typeof(${name})='integer' AND ${name}>=0)`;
const maybeInteger = (name: string) => `${name} INTEGER CHECK (${name} IS NULL OR (typeof(${name})='integer' AND ${name}>=0))`;

const inMain = (ddl: string) =>
  ddl.replace('CREATE TABLE ', 'CREATE TABLE main.').replace(/CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX main.');

const definitions = new Map([
  [
    t.instance,
    `CREATE TABLE "${t.instance}" (
  ${text('id', 36)} PRIMARY KEY,
  ${text('workflow', 128)},
  version INTEGER NOT NULL CHECK (typeof(version)='integer' AND version>=1),
  ${text('key', 512)},
  state TEXT NOT NULL CHECK (state IN (${list(WORKFLOW_STATES)})),
  ${integer('epoch')},
  ${text('start_event_id', 128)},
  ${text('start_json', WORKFLOW_JSON_MAX)},
  ${integer('signal_floor')},
  ${maybeText('wait_event', 256)},
  ${maybeInteger('wake_at')},
  ${maybeText('current_step', 256)},
  ${maybeText('problem', 128)},
  ${maybeText('problem_step', 256)},
  ${maybeText('problem_json', 4096)},
  ${maybeText('result_json', WORKFLOW_JSON_MAX)},
  ${integer('created_at')},
  ${integer('updated_at')},
  UNIQUE (workflow,start_event_id)
)`,
  ],
  [
    t.event,
    `CREATE TABLE "${t.event}" (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN (${list(WORKFLOW_EVENT_KINDS)})),
  ${maybeText('instance_id', 36)} REFERENCES "${t.instance}" (id) ON DELETE CASCADE,
  ${maybeText('workflow', 128)},
  ${text('name', 256)},
  version INTEGER CHECK (version IS NULL OR (typeof(version)='integer' AND version>=1)),
  ${maybeInteger('ordinal')},
  step_kind TEXT CHECK (step_kind IS NULL OR step_kind IN (${list(STEP_KINDS)})),
  ${maybeText('hash', 64)},
  status TEXT CHECK (status IS NULL OR status IN (${list(STEP_STATUSES)})),
  ${maybeInteger('attempts')},
  ${maybeInteger('wake_at')},
  ${maybeText('payload_json', WORKFLOW_JSON_MAX)},
  ${maybeText('event_id', 128)},
  ${maybeText('error_code', 128)},
  ${maybeText('operator', 128)},
  ${integer('created_at')},
  ${maybeInteger('updated_at')},
  CHECK (kind!='step' OR (instance_id IS NOT NULL AND ordinal IS NOT NULL AND step_kind IS NOT NULL AND hash IS NOT NULL AND status IS NOT NULL AND attempts IS NOT NULL AND updated_at IS NOT NULL)),
  CHECK (kind!='signal' OR (instance_id IS NULL AND workflow IS NOT NULL AND length(CAST(name AS BLOB))<=128 AND event_id IS NOT NULL AND version IS NOT NULL AND payload_json IS NOT NULL)),
  CHECK (kind!='action' OR (instance_id IS NOT NULL AND name IN (${list(WORKFLOW_ACTIONS)}) AND operator IS NOT NULL))
)`,
  ],
  [
    `${WORKFLOW_PREFIX}live`,
    `CREATE UNIQUE INDEX "${WORKFLOW_PREFIX}live" ON "${t.instance}" (workflow,key) WHERE state IN ('running','waiting')`,
  ],
  [`${WORKFLOW_PREFIX}waiting`, `CREATE INDEX "${WORKFLOW_PREFIX}waiting" ON "${t.instance}" (workflow,wait_event) WHERE state='waiting'`],
  [
    `${WORKFLOW_PREFIX}event_step`,
    `CREATE UNIQUE INDEX "${WORKFLOW_PREFIX}event_step" ON "${t.event}" (instance_id,name) WHERE kind='step'`,
  ],
  [
    `${WORKFLOW_PREFIX}event_signal_id`,
    `CREATE UNIQUE INDEX "${WORKFLOW_PREFIX}event_signal_id" ON "${t.event}" (workflow,event_id) WHERE kind='signal'`,
  ],
  [
    `${WORKFLOW_PREFIX}event_signal`,
    `CREATE INDEX "${WORKFLOW_PREFIX}event_signal" ON "${t.event}" (workflow,name,version,seq) WHERE kind='signal'`,
  ],
  [`${WORKFLOW_PREFIX}event_action`, `CREATE INDEX "${WORKFLOW_PREFIX}event_action" ON "${t.event}" (instance_id,seq) WHERE kind='action'`],
]);

type Catalog = {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
};
function catalog(db: DatabaseSync, schema: 'main' | 'temp'): Catalog[] {
  return db
    .prepare(
      `SELECT type,name,tbl_name,sql FROM ${schema}.sqlite_schema
    WHERE substr(name,1,?)=? COLLATE NOCASE OR substr(tbl_name,1,?)=? COLLATE NOCASE`,
    )
    .all(WORKFLOW_PREFIX.length, WORKFLOW_PREFIX, WORKFLOW_PREFIX.length, WORKFLOW_PREFIX) as unknown as Catalog[];
}

/** The reserved namespace must be exactly the known objects, at the version this build holds. */
export function assertSqliteWorkflowStore(db: DatabaseSync): void {
  try {
    if (db.prepare('PRAGMA foreign_keys').get()!.foreign_keys !== 1) return workflowFail();
    // AUTOINCREMENT keeps its counter in sqlite_sequence, which is SQLite's and is not under our prefix.
    const entries = catalog(db, 'main');
    if (
      catalog(db, 'temp').length ||
      entries.filter((entry) => entry.sql !== null && entry.type !== 'index').length !== 2 ||
      entries.some((entry) => (entry.sql === null ? false : definitions.get(entry.name) !== entry.sql)) ||
      entries.filter((entry) => entry.type === 'index' && entry.sql !== null).length !== 6
    )
      return workflowFail(layoutRefusal('The workflow store', sqliteStoreMetaVersion(db, WORKFLOW_META_STORE_ID), WORKFLOW_STORE_VERSION));
    if (!sqliteStoreMetaReady(db, WORKFLOW_META_STORE_ID, WORKFLOW_STORE_VERSION))
      return workflowFail(layoutRefusal('The workflow store', sqliteStoreMetaVersion(db, WORKFLOW_META_STORE_ID), WORKFLOW_STORE_VERSION));
  } catch (error) {
    if (error instanceof WorkflowStoreUnavailable) throw error;
    return workflowFail();
  }
}

/** Opens an existing file, refusing a link or anything but a file; never creates a database. */
export function openWorkflowStoreFile(existingPath: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    if (typeof existingPath !== 'string' || !lstatSync(existingPath).isFile()) return workflowFail();
    db = new DatabaseSync(realpathSync(existingPath), {
      enableForeignKeyConstraints: true,
    });
    db.exec('PRAGMA busy_timeout=5000');
    return db;
  } catch {
    try {
      db?.close();
    } catch {
      /* Discard failed acquisition. */
    }
    return workflowFail();
  }
}

/** Explicit provisioning of an existing file, idempotent. A foreign or older layout is refused unchanged. */
export function provisionSqliteWorkflowStore(existingPath: string): {
  version: 1;
  provisioned: boolean;
} {
  const db = openWorkflowStoreFile(existingPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const createdTables = !catalog(db, 'main').length && !catalog(db, 'temp').length;
    if (createdTables) {
      for (const ddl of definitions.values()) db.exec(inMain(ddl));
    }
    const meta = ensureSqliteStoreMeta(db, WORKFLOW_META_STORE_ID, WORKFLOW_STORE_VERSION);
    assertSqliteWorkflowStore(db);
    db.exec('COMMIT');
    return { version: 1, provisioned: createdTables || meta.created };
  } catch {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      /* Never reuse the handle. */
    }
    return workflowFail();
  } finally {
    db.close();
  }
}

/* ---------- PostgreSQL ---------- */

const q = (name: string) => runtimeTable('postgres', name);
const NAMESPACE = /^[A-Za-z0-9_-]{1,128}$/;
/** The App's job namespace (jobLoader.ts), which the workflow store shares. */
export const captureWorkflowNamespace = (namespace: unknown): string =>
  typeof namespace === 'string' && NAMESPACE.test(namespace) ? namespace : workflowFail();

const PG_INDEXES = [
  `CREATE UNIQUE INDEX "${WORKFLOW_PREFIX}live" ON ${q(t.instance)} (namespace, workflow, key) WHERE state IN ('running', 'waiting')`,
  `CREATE INDEX "${WORKFLOW_PREFIX}waiting" ON ${q(t.instance)} (namespace, workflow, wait_event) WHERE state = 'waiting'`,
  `CREATE UNIQUE INDEX "${WORKFLOW_PREFIX}event_step" ON ${q(t.event)} (instance_id, name) WHERE kind = 'step'`,
  `CREATE UNIQUE INDEX "${WORKFLOW_PREFIX}event_signal_id" ON ${q(t.event)} (namespace, workflow, event_id) WHERE kind = 'signal'`,
  `CREATE INDEX "${WORKFLOW_PREFIX}event_signal" ON ${q(t.event)} (namespace, workflow, name, version, seq) WHERE kind = 'signal'`,
  `CREATE INDEX "${WORKFLOW_PREFIX}event_action" ON ${q(t.event)} (instance_id, seq) WHERE kind = 'action'`,
];
const START_UNIQUE = `CONSTRAINT "${WORKFLOW_PREFIX}instance_start" UNIQUE (namespace, workflow, start_event_id)`;
const POSTGRES_DEFINITIONS: readonly string[] = [
  `CREATE TABLE ${q(t.instance)} (
  id text COLLATE "C" PRIMARY KEY CHECK (octet_length(id) = 36),
  workflow text COLLATE "C" NOT NULL CHECK (octet_length(workflow) BETWEEN 1 AND 128),
  version bigint NOT NULL CHECK (version >= 1),
  key text COLLATE "C" NOT NULL CHECK (octet_length(key) BETWEEN 1 AND 512),
  state text COLLATE "C" NOT NULL CHECK (state IN (${list(WORKFLOW_STATES)})),
  epoch bigint NOT NULL CHECK (epoch >= 0),
  start_event_id text COLLATE "C" NOT NULL CHECK (octet_length(start_event_id) BETWEEN 1 AND 128),
  start_json text COLLATE "C" NOT NULL CHECK (octet_length(start_json) BETWEEN 1 AND ${WORKFLOW_JSON_MAX}),
  signal_floor bigint NOT NULL CHECK (signal_floor >= 0),
  wait_event text COLLATE "C" CHECK (octet_length(wait_event) BETWEEN 1 AND 256),
  wake_at bigint CHECK (wake_at >= 0),
  current_step text COLLATE "C" CHECK (octet_length(current_step) BETWEEN 1 AND 256),
  problem text COLLATE "C" CHECK (octet_length(problem) BETWEEN 1 AND 128),
  problem_step text COLLATE "C" CHECK (octet_length(problem_step) BETWEEN 1 AND 256),
  problem_json text COLLATE "C" CHECK (octet_length(problem_json) BETWEEN 1 AND 4096),
  result_json text COLLATE "C" CHECK (octet_length(result_json) BETWEEN 1 AND ${WORKFLOW_JSON_MAX}),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= 0),
  namespace text COLLATE "C" NOT NULL CHECK (octet_length(namespace) BETWEEN 1 AND 128),
  ${START_UNIQUE}
)`,
  `CREATE TABLE ${q(t.event)} (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text COLLATE "C" NOT NULL CHECK (kind IN (${list(WORKFLOW_EVENT_KINDS)})),
  instance_id text COLLATE "C" REFERENCES ${q(t.instance)} (id) ON DELETE CASCADE,
  workflow text COLLATE "C" CHECK (octet_length(workflow) BETWEEN 1 AND 128),
  name text COLLATE "C" NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 256),
  version bigint CHECK (version >= 1),
  ordinal integer CHECK (ordinal >= 0),
  step_kind text COLLATE "C" CHECK (step_kind IN (${list(STEP_KINDS)})),
  hash text COLLATE "C" CHECK (octet_length(hash) BETWEEN 1 AND 64),
  status text COLLATE "C" CHECK (status IN (${list(STEP_STATUSES)})),
  attempts integer CHECK (attempts >= 0),
  wake_at bigint CHECK (wake_at >= 0),
  payload_json text COLLATE "C" CHECK (octet_length(payload_json) BETWEEN 1 AND ${WORKFLOW_JSON_MAX}),
  event_id text COLLATE "C" CHECK (octet_length(event_id) BETWEEN 1 AND 128),
  error_code text COLLATE "C" CHECK (octet_length(error_code) BETWEEN 1 AND 128),
  operator text COLLATE "C" CHECK (octet_length(operator) BETWEEN 1 AND 128),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  updated_at bigint CHECK (updated_at >= 0),
  namespace text COLLATE "C" CHECK (octet_length(namespace) BETWEEN 1 AND 128),
  CHECK (kind <> 'step' OR (instance_id IS NOT NULL AND ordinal IS NOT NULL AND step_kind IS NOT NULL AND hash IS NOT NULL AND status IS NOT NULL AND attempts IS NOT NULL AND updated_at IS NOT NULL)),
  CHECK (kind <> 'signal' OR (instance_id IS NULL AND workflow IS NOT NULL AND octet_length(name) <= 128 AND event_id IS NOT NULL AND version IS NOT NULL AND payload_json IS NOT NULL AND namespace IS NOT NULL)),
  CHECK (kind <> 'action' OR (instance_id IS NOT NULL AND name IN (${list(WORKFLOW_ACTIONS)}) AND operator IS NOT NULL))
)`,
  ...PG_INDEXES,
];

/* The columns each table holds, by name, type and nullability; the checks and
   indexes are provisioned with them. Deparsed constraint text differs
   between PostgreSQL releases, so the layout is attested by what a reader
   and a writer depend on, not by the text of a CHECK. */
// The tables as PostgreSQL names them in the runtime schema.
const pg = postgresRuntimeNames(t);
const COLUMNS: Readonly<Record<string, readonly string[]>> = {
  [pg.instance]: [
    'id text not null',
    'workflow text not null',
    'version bigint not null',
    'key text not null',
    'state text not null',
    'epoch bigint not null',
    'start_event_id text not null',
    'start_json text not null',
    'signal_floor bigint not null',
    'wait_event text',
    'wake_at bigint',
    'current_step text',
    'problem text',
    'problem_step text',
    'problem_json text',
    'result_json text',
    'created_at bigint not null',
    'updated_at bigint not null',
    'namespace text not null',
  ],
  [pg.event]: [
    'seq bigint not null',
    'kind text not null',
    'instance_id text',
    'workflow text',
    'name text not null',
    'version bigint',
    'ordinal integer',
    'step_kind text',
    'hash text',
    'status text',
    'attempts integer',
    'wake_at bigint',
    'payload_json text',
    'event_id text',
    'error_code text',
    'operator text',
    'created_at bigint not null',
    'updated_at bigint',
    'namespace text',
  ],
};
/** The indexes a reader and a writer depend on, by the table they are on. */
const INDEXES: Readonly<Record<string, readonly string[]>> = {
  [pg.instance]: [`${WORKFLOW_PREFIX}live`, `${WORKFLOW_PREFIX}waiting`, `${WORKFLOW_PREFIX}instance_start`],
  [pg.event]: [
    `${WORKFLOW_PREFIX}event_step`,
    `${WORKFLOW_PREFIX}event_signal_id`,
    `${WORKFLOW_PREFIX}event_signal`,
    `${WORKFLOW_PREFIX}event_action`,
  ],
};
// The identity column's own sequence is the only other relation.
const SEQUENCES = [`${pg.event}_seq_seq`];

/** The exact layout, and this namespace's row in `store_meta` at this version. */
export async function assertPostgresWorkflowStore(client: PgQuery, namespace: string, trust?: LayoutTrust): Promise<void> {
  try {
    const ns = captureWorkflowNamespace(namespace);
    const storeId = workflowPostgresStoreId(ns);
    const layoutFail = async () =>
      workflowFail(layoutRefusal('The workflow store', await postgresStoreMetaVersion(client, storeId), WORKFLOW_STORE_VERSION));
    const described = async () => {
      const actual = await describePostgresRelations(client, WORKFLOW_PREFIX);
      const tables = actual.filter((relation) => relation.kind === 'r');
      const others = actual.filter((relation) => relation.kind !== 'r' && !SEQUENCES.includes(relation.name));
      if (others.length || tables.length !== Object.keys(COLUMNS).length) return layoutFail();
      for (const relation of tables) {
        const expected = COLUMNS[relation.name];
        const found = relation.columns.map((column) => `${column.name} ${column.type}${column.notnull ? ' not null' : ''}`);
        if (
          relation.schema !== runtimeSchema('postgres') ||
          !expected ||
          found.join('|') !== expected.join('|') ||
          relation.triggers ||
          relation.rules ||
          relation.policies ||
          relation.rls
        )
          return layoutFail();
        const names = relation.indexes.map((definition) => /INDEX (\S+) ON/.exec(definition)?.[1]);
        if ((INDEXES[relation.name] ?? []).some((name) => !names.includes(name))) return layoutFail();
      }
    };
    await (trust ? trust.through(WORKFLOW_PREFIX, described) : described());
    if (!(await postgresStoreMetaReady(client, storeId, WORKFLOW_STORE_VERSION)))
      return workflowFail(layoutRefusal('The workflow store', await postgresStoreMetaVersion(client, storeId), WORKFLOW_STORE_VERSION));
  } catch (error) {
    if (error instanceof WorkflowStoreUnavailable) throw error;
    return workflowFail();
  }
}

/** Explicit maintenance, idempotent, under the shared migration lock. A
 * database without the store gets its tables; a namespace without a row gets one. */
export async function migratePostgresWorkflowStore(url: string, namespace: string): Promise<{ version: 1; migrated: boolean }> {
  const ns = captureWorkflowNamespace(namespace);
  const storeId = workflowPostgresStoreId(ns);
  try {
    return await withPostgresMaintenanceTransaction(url, async (client) => {
      if (!(await describePostgresRelations(client, WORKFLOW_PREFIX)).length)
        for (const ddl of POSTGRES_DEFINITIONS) await client.query(ddl);
      const meta = await ensurePostgresStoreMeta(client, storeId, WORKFLOW_STORE_VERSION);
      await assertPostgresWorkflowStore(client, ns);
      return { version: 1 as const, migrated: meta.created };
    });
  } catch {
    return workflowFail();
  }
}
