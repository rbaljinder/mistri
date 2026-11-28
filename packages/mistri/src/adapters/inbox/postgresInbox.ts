/**
 * Notifications on PostgreSQL: the SQLite layout, in the runtime schema
 * without the prefix, attested the way the record history's is — the catalog
 * description (columns, types, collations, constraints, indexes, and no
 * trigger, rule or policy) compared with the one provisioning produces; the
 * identity column's own sequence is left out of it.
 *
 * The append runs on the business write's leased client inside its
 * transaction; a person's read on a reader; marking read on a writer, and
 * only ever the rows that are theirs.
 */
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { ensurePostgresAppSettingTable, postgresAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { beforeCommit } from '@mistriwork/engine/adapters/postgresTransactionHandle.js';
import { canonicalCommandJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import {
  ensurePostgresStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import {
  describePostgresRelations,
  withPostgresMaintenanceTransaction,
  type PostgresRelationDescription,
} from '../commands/postgresCommandJournal.js';
import {
  INBOX_INDEX,
  INBOX_LIMITS,
  INBOX_MAIL_INDEX,
  INBOX_PREFIX,
  INBOX_STORE_ID,
  INBOX_TABLES,
  INBOX_VERSION,
  InboxUnavailable,
  assertInboxMark,
  assertInboxQuery,
  assertNoticeRow,
  storedNotice,
  type InboxMark,
  type InboxQuery,
  type NoticeRow,
  type StoredNotice,
} from './inbox.js';
import { inboxMailStore, type InboxMailStore } from './inboxMail.js';
import { postgresRuntimeNames, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

const { notice } = postgresRuntimeNames(INBOX_TABLES);
const q = (name: string) => runtimeTable('postgres', name);
/** Why the layout was refused, when the version row says: a newer or an older store (see layoutRefusal.ts). */
const layoutMessage = async (client: PgQuery) =>
  layoutRefusal('The notification store', await postgresStoreMetaVersion(client, INBOX_STORE_ID), INBOX_VERSION);

const definitions: readonly string[] = [
  `CREATE TABLE ${q(notice)} (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app text COLLATE "C" NOT NULL CHECK (octet_length(app) <= ${INBOX_LIMITS.app}),
  recipient text COLLATE "C" NOT NULL CHECK (octet_length(recipient) <= ${INBOX_LIMITS.recipient}),
  at text NOT NULL,
  resource text COLLATE "C" NOT NULL CHECK (octet_length(resource) <= ${INBOX_LIMITS.resource}),
  key_json text COLLATE "C" NOT NULL CHECK (octet_length(key_json) <= ${INBOX_LIMITS.key} AND key_json::json IS NOT NULL),
  title text NOT NULL CHECK (octet_length(title) <= ${INBOX_LIMITS.title}),
  uses_json text NOT NULL CHECK (octet_length(uses_json) <= ${INBOX_LIMITS.uses} AND uses_json::json IS NOT NULL),
  actor text COLLATE "C" NOT NULL,
  actor_name text NOT NULL,
  action text NOT NULL,
  read_at text,
  mail_state text COLLATE "C",
  mail_attempts integer,
  mail_due_at text COLLATE "C",
  mail_last_error text,
  mail_words text
)`,
  `CREATE INDEX "${INBOX_INDEX}" ON ${q(notice)} (app, recipient, id)`,
  `CREATE INDEX "${INBOX_MAIL_INDEX}" ON ${q(notice)} (app, mail_due_at, id) WHERE mail_state = 'queued'`,
];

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

/* What the DDL above reads back as, pinned so the attestation is of this layout. */
const LAYOUT: readonly PostgresRelationDescription[] = [
  table(
    notice,
    [
      column('id', 'bigint'),
      column('app', 'text', 'C'),
      column('recipient', 'text', 'C'),
      column('at', 'text', 'default'),
      column('resource', 'text', 'C'),
      column('key_json', 'text', 'C'),
      column('title', 'text', 'default'),
      column('uses_json', 'text', 'default'),
      column('actor', 'text', 'C'),
      column('actor_name', 'text', 'default'),
      column('action', 'text', 'default'),
      column('read_at', 'text', 'default', false),
      column('mail_state', 'text', 'C', false),
      column('mail_attempts', 'integer', null, false),
      column('mail_due_at', 'text', 'C', false),
      column('mail_last_error', 'text', 'default', false),
      column('mail_words', 'text', 'default', false),
    ],
    [
      `CHECK ((octet_length(app) <= ${INBOX_LIMITS.app}))`,
      `CHECK ((octet_length(recipient) <= ${INBOX_LIMITS.recipient}))`,
      `CHECK ((octet_length(resource) <= ${INBOX_LIMITS.resource}))`,
      `CHECK (((octet_length(key_json) <= ${INBOX_LIMITS.key}) AND ((key_json)::json IS NOT NULL)))`,
      `CHECK ((octet_length(title) <= ${INBOX_LIMITS.title}))`,
      `CHECK (((octet_length(uses_json) <= ${INBOX_LIMITS.uses}) AND ((uses_json)::json IS NOT NULL)))`,
      'PRIMARY KEY (id)',
    ],
    [
      `CREATE INDEX ${INBOX_MAIL_INDEX} ON ${runtimeSchema('postgres')}.${notice} USING btree (app, mail_due_at, id) WHERE (mail_state = 'queued'::text)`,
      `CREATE INDEX ${INBOX_INDEX} ON ${runtimeSchema('postgres')}.${notice} USING btree (app, recipient, id)`,
      `CREATE UNIQUE INDEX ${notice}_pkey ON ${runtimeSchema('postgres')}.${notice} USING btree (id)`,
    ],
  ),
];

const canonical = (value: unknown) => canonicalCommandJson(value, 1_048_576);

/** Whether the reserved relations are exactly this version's layout. */
export async function postgresInboxReady(client: PgQuery): Promise<boolean> {
  try {
    const actual = (await describePostgresRelations(client, INBOX_PREFIX)).filter(
      (relation) => !(relation.kind === 'S' && relation.schema === runtimeSchema('postgres') && relation.name === `${notice}_id_seq`),
    );
    if (canonical(actual) !== canonical(LAYOUT)) return false;
    return (await postgresStoreMetaReady(client, INBOX_STORE_ID, INBOX_VERSION)) !== null && (await postgresAppSettingTableReady(client));
  } catch {
    return false;
  }
}

/** Explicit maintenance, under the shared migration lock: creates this version
 * where no store exists, changes nothing where it does, refuses anything else. */
export async function provisionPostgresInbox(url: string): Promise<{ version: typeof INBOX_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Notification store provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => {
    let provisioned = false;
    if (!(await describePostgresRelations(client, INBOX_PREFIX)).length && (await postgresStoreMetaRow(client, INBOX_STORE_ID)) === null) {
      for (const ddl of definitions) await client.query(ddl);
      await ensurePostgresAppSettingTable(client);
      await ensurePostgresStoreMeta(client, INBOX_STORE_ID, INBOX_VERSION);
      provisioned = true;
    }
    if (!(await postgresInboxReady(client))) throw new InboxUnavailable(await layoutMessage(client));
    return { version: INBOX_VERSION, provisioned };
  });
}

/** One notice, on the business write's leased client, inside its transaction — and its inline mail outbox columns when emailed too. */
export async function appendPostgresNotice(client: PgQuery, row: NoticeRow): Promise<void> {
  const uses = assertNoticeRow(row);
  const values = [row.app, row.recipient, row.at, row.resource, row.key, row.title, uses, row.actor, row.actorName, row.action];
  /* A mail whose title says a write's words seals them bound to the notice's id, so the id is read back first: one
     more round trip, on these notices only. */
  if (row.email && row.sealWords) {
    const [{ id }] = (
      await client.query(
        `INSERT INTO ${q(notice)} (app, recipient, at, resource, key_json, title, uses_json, actor, actor_name, action,
          mail_state, mail_attempts, mail_due_at, mail_last_error, mail_words)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', 0, $3, NULL, NULL) RETURNING id`,
        values,
      )
    ).rows as Array<{ id: string | number }>;
    const sealed = row.sealWords(Number(id));
    if (sealed !== undefined) {
      await client.query(`UPDATE ${q(notice)} SET mail_words = $1 WHERE id = $2`, [sealed, id]);
    }
    return;
  }
  const append = row.email
    ? {
        text: `INSERT INTO ${q(notice)} (app, recipient, at, resource, key_json, title, uses_json, actor, actor_name, action,
          mail_state, mail_attempts, mail_due_at, mail_last_error)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', 0, $3, NULL)`,
        values,
      }
    : {
        text: `INSERT INTO ${q(notice)} (app, recipient, at, resource, key_json, title, uses_json, actor, actor_name, action)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        values,
      };
  if (beforeCommit(client, [append])) return;
  await client.query(append.text, append.values);
}

/** One person's notices in one App, newest first. */
/* `attested`: the adapter holds an attestation under the schema epoch it just read (postgres.ts, storeAttested). */
export async function readPostgresInbox(client: PgQuery, query: InboxQuery, attested = false): Promise<StoredNotice[]> {
  assertInboxQuery(query);
  if (!attested && !(await postgresInboxReady(client))) throw new InboxUnavailable(await layoutMessage(client));
  const params: unknown[] = [query.app, query.recipient, query.limit];
  if (query.before !== undefined) params.push(query.before);
  const result = await client.query(
    `SELECT id::text AS id, app, recipient, at, resource, key_json, title, uses_json, actor, actor_name, action, read_at
    FROM ${q(notice)} WHERE app = $1 AND recipient = $2
      ${query.unread ? 'AND read_at IS NULL' : ''} ${query.before === undefined ? '' : 'AND id < $4'}
    ORDER BY id DESC LIMIT $3`,
    params,
  );
  return (result.rows as Array<Record<string, unknown>>).map(storedNotice);
}

/** Mark one person's notices read — the ids given, or all of them — and never anyone else's. */
export async function markPostgresInboxRead(client: PgQuery, mark: InboxMark, attested = false): Promise<number> {
  assertInboxMark(mark);
  if (!attested && !(await postgresInboxReady(client))) throw new InboxUnavailable(await layoutMessage(client));
  const ids = mark.ids ?? [];
  const result = await client.query(
    `UPDATE ${q(notice)} SET read_at = $1 WHERE app = $2 AND recipient = $3 AND read_at IS NULL
    ${ids.length ? 'AND id = ANY($4::bigint[])' : ''}`,
    [mark.at, mark.app, mark.recipient, ...(ids.length ? [ids] : [])],
  );
  return Number(result.rowCount ?? 0);
}

/** The outbox on a writer, one statement shape for every engine (inboxMail.ts). */
export function postgresInboxMail(through: <T>(work: (client: PgQuery) => Promise<T>) => Promise<T>): InboxMailStore {
  const numbered = (sql: string) => {
    let n = 0;
    return sql.replace(/\?/g, () => `$${++n}`);
  };
  return inboxMailStore(q, (work) =>
    through((client) =>
      work({
        all: async (sql, params) => (await client.query(numbered(sql), [...params])).rows as Array<Record<string, unknown>>,
        run: async (sql, params) => Number((await client.query(numbered(sql), [...params])).rowCount ?? 0),
      }),
    ),
  );
}
