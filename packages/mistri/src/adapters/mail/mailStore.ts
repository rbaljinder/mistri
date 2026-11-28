/**
 * A tenant App's mail store, beside its job store in the tenant source: what
 * the platform keeps of mail that the App never sees, and of the links it
 * signs.
 *
 * - The log: every inbound message the webhook was handed, and what became
 *   of it — `applied`, `replayed`, or one the App never saw: `dropped` (an
 *   auto-reply, a list, a loop, a sender past its rate) or `unrouted`. An
 *   operator reads why a message did not arrive here, never in the App's
 *   rows, which only ever hold what it was given. Kept ninety days.
 * - The links: one row per signed link, by its nonce. A link opens only
 *   while its row is there and not revoked, so revoking is a row, and a
 *   leaked link stops working without rotating the secret every other link
 *   is signed with. Removed a day after it expires.
 *
 * Under the reserved runtime prefix, so no App lists, reads or writes it.
 * Provisioned with the jobs module's stores (provisionStores with a tenant
 * App's `jobs`, when the module declares mail) and attested
 * at enrollment, never created by a server that starts.
 *
 * Version 2 adds the version row `mistri migrate stores` reads
 * (storeLayouts.ts); version 1, as 0.8 provisioned it, kept none, and its
 * two tables are its marker. `migrate stores up` adds the row, and nothing
 * else changes.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describePostgresRelations } from '../commands/postgresRelations.js';
import { withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournalSchema.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { RUNTIME_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  ensurePostgresStoreMeta,
  ensureSqliteStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { runtimeName, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

const MAIL_STORE_ID = 'mail';
const MAIL_PREFIX = '__mistri_mail_';
const MAIL_STORE_VERSION = 1;
const MAIL_TABLE = `${MAIL_PREFIX}entry`;
const MAIL_OUTCOMES = Object.freeze(['applied', 'replayed', 'refused', 'dropped', 'unrouted']);
const outcomes = MAIL_OUTCOMES.map((value) => `'${value}'`).join(',');
const LOG_DAYS = 90;
const DAY = 86_400_000;

const SQLITE = [
  `CREATE TABLE "${MAIL_TABLE}" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('log', 'link')),
  at INTEGER NOT NULL,
  tenant_id TEXT,
  recipient TEXT,
  sender TEXT,
  message_id TEXT,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN (${outcomes})),
  reason TEXT,
  nonce TEXT,
  resource TEXT,
  key_json TEXT,
  expires_at INTEGER,
  revoked_at INTEGER
)`,
  `CREATE INDEX "${MAIL_TABLE}_at" ON "${MAIL_TABLE}" (at) WHERE kind = 'log'`,
  `CREATE UNIQUE INDEX "${MAIL_TABLE}_nonce" ON "${MAIL_TABLE}" (nonce) WHERE kind = 'link'`,
  `CREATE INDEX "${MAIL_TABLE}_record" ON "${MAIL_TABLE}" (tenant_id, resource, key_json) WHERE kind = 'link'`,
  `CREATE INDEX "${MAIL_TABLE}_expires" ON "${MAIL_TABLE}" (expires_at) WHERE kind = 'link'`,
];
const POSTGRES = [
  `CREATE TABLE ${runtimeTable('postgres', MAIL_TABLE)} (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('log', 'link')),
  at bigint NOT NULL,
  tenant_id text,
  recipient text,
  sender text,
  message_id text,
  outcome text CHECK (outcome IS NULL OR outcome IN (${outcomes})),
  reason text,
  nonce text,
  resource text,
  key_json text,
  expires_at bigint,
  revoked_at bigint
)`,
  `CREATE INDEX "${MAIL_TABLE}_at" ON ${runtimeTable('postgres', MAIL_TABLE)} (at) WHERE kind = 'log'`,
  `CREATE UNIQUE INDEX "${MAIL_TABLE}_nonce" ON ${runtimeTable('postgres', MAIL_TABLE)} (nonce) WHERE kind = 'link'`,
  `CREATE INDEX "${MAIL_TABLE}_record" ON ${runtimeTable('postgres', MAIL_TABLE)} (tenant_id, resource, key_json) WHERE kind = 'link'`,
  `CREATE INDEX "${MAIL_TABLE}_expires" ON ${runtimeTable('postgres', MAIL_TABLE)} (expires_at) WHERE kind = 'link'`,
];

class MailStoreUnavailable extends Error {
  constructor(message = 'The mail store is unavailable.') {
    super(message);
    this.name = 'MailStoreUnavailable';
  }
}
const unavailable = (): never => {
  throw new MailStoreUnavailable();
};

/** One line of the log. */
export interface MailLogEntry {
  at: number;
  tenantId: string | null;
  recipient: string;
  sender: string | null;
  messageId: string | null;
  outcome: (typeof MAIL_OUTCOMES)[number];
  reason: string | null;
}

/** A signed link's row. */
interface MailLink {
  nonce: string;
  tenantId: string;
  resource: string;
  keyJson: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

/** Which links a revocation ends: one by its nonce, or every link to one record. */
type MailLinkSelector = Readonly<{ tenantId: string; nonce: string }> | Readonly<{ tenantId: string; resource: string; keyJson: string }>;

export interface MailStore {
  log(entry: MailLogEntry): Promise<void>;
  issueLink(link: Omit<MailLink, 'revokedAt'>): Promise<void>;
  link(nonce: string): Promise<MailLink | undefined>;
  revoke(selector: MailLinkSelector, at: number): Promise<number>;
  close(): Promise<void>;
}

/* ---------- SQLite ---------- */

function sqliteCatalog(db: DatabaseSync): string[] {
  return db
    .prepare(`SELECT name FROM main.sqlite_master WHERE lower(name) LIKE '${MAIL_PREFIX}%' ESCAPE '\\' ORDER BY name`)
    .all()
    .map((row) => String(row.name));
}
const EXPECTED = [MAIL_TABLE, `${MAIL_TABLE}_at`, `${MAIL_TABLE}_expires`, `${MAIL_TABLE}_nonce`, `${MAIL_TABLE}_record`].sort();

/** The store is there, as provisioned: its table, its indexes and its store_meta version row, nothing more. */
export function assertSqliteMailStore(db: DatabaseSync): void {
  let found: string[];
  try {
    found = sqliteCatalog(db);
  } catch {
    return unavailable();
  }
  if (JSON.stringify(found) !== JSON.stringify(EXPECTED) || sqliteStoreMetaReady(db, MAIL_STORE_ID, MAIL_STORE_VERSION) === null) {
    const refusal = layoutRefusal('The mail store', sqliteStoreMetaVersion(db, MAIL_STORE_ID), MAIL_STORE_VERSION);
    throw refusal ? new MailStoreUnavailable(refusal) : new MailStoreUnavailable();
  }
}

function openFile(existingPath: string): DatabaseSync {
  if (typeof existingPath !== 'string' || !lstatSync(existingPath).isFile()) return unavailable();
  const db = new DatabaseSync(realpathSync(existingPath));
  db.exec('PRAGMA busy_timeout=2000');
  return db;
}

/** Explicit provisioning, idempotent: an existing store is left as it is. */
export function provisionSqliteMailStore(existingPath: string): {
  provisioned: boolean;
} {
  const db = openFile(existingPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const provisioned = !sqliteCatalog(db).length && sqliteStoreMetaRow(db, MAIL_STORE_ID) === null;
    if (provisioned) {
      for (const ddl of SQLITE) db.exec(ddl);
      ensureSqliteStoreMeta(db, MAIL_STORE_ID, MAIL_STORE_VERSION);
    }
    assertSqliteMailStore(db);
    db.exec('COMMIT');
    return { provisioned };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error instanceof MailStoreUnavailable ? error : new MailStoreUnavailable();
  } finally {
    db.close();
  }
}

const linkOf = (row: Record<string, unknown>): MailLink => ({
  nonce: String(row.nonce),
  tenantId: String(row.tenant_id),
  resource: String(row.resource),
  keyJson: String(row.key_json),
  createdAt: Number(row.at),
  expiresAt: Number(row.expires_at),
  revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
});

function openSqliteMailStore(existingPath: string): MailStore {
  const db = openFile(existingPath);
  assertSqliteMailStore(db);
  let closed = false;
  const write = <T>(run: () => T): T => {
    if (closed) return unavailable();
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = run();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
  return Object.freeze({
    async log(entry: MailLogEntry) {
      write(() => {
        db.prepare(
          `INSERT INTO "${MAIL_TABLE}" (kind, at, tenant_id, recipient, sender, message_id, outcome, reason) VALUES ('log', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          entry.at,
          entry.tenantId,
          entry.recipient.slice(0, 320),
          entry.sender?.slice(0, 320) ?? null,
          entry.messageId?.slice(0, 512) ?? null,
          entry.outcome,
          entry.reason?.slice(0, 500) ?? null,
        );
        db.prepare(`DELETE FROM "${MAIL_TABLE}" WHERE id IN (SELECT id FROM "${MAIL_TABLE}" WHERE kind = 'log' AND at < ? LIMIT 100)`).run(
          entry.at - LOG_DAYS * DAY,
        );
      });
    },
    async issueLink(link: Omit<MailLink, 'revokedAt'>) {
      write(() => {
        db.prepare(
          `INSERT INTO "${MAIL_TABLE}" (kind, at, tenant_id, nonce, resource, key_json, expires_at) VALUES ('link', ?, ?, ?, ?, ?, ?)`,
        ).run(link.createdAt, link.tenantId, link.nonce, link.resource, link.keyJson, link.expiresAt);
        db.prepare(
          `DELETE FROM "${MAIL_TABLE}" WHERE id IN (SELECT id FROM "${MAIL_TABLE}" WHERE kind = 'link' AND expires_at < ? LIMIT 100)`,
        ).run(link.createdAt - DAY);
      });
    },
    async link(nonce: string) {
      if (closed) return unavailable();
      const row = db.prepare(`SELECT * FROM "${MAIL_TABLE}" WHERE kind = 'link' AND nonce = ?`).get(nonce);
      return row ? linkOf(row) : undefined;
    },
    async revoke(selector: MailLinkSelector, at: number) {
      return write(() =>
        Number(
          ('nonce' in selector
            ? db
                .prepare(
                  `UPDATE "${MAIL_TABLE}" SET revoked_at = ? WHERE kind = 'link' AND tenant_id = ? AND nonce = ? AND revoked_at IS NULL`,
                )
                .run(at, selector.tenantId, selector.nonce)
            : db
                .prepare(
                  `UPDATE "${MAIL_TABLE}" SET revoked_at = ? WHERE kind = 'link' AND tenant_id = ? AND resource = ? AND key_json = ? AND revoked_at IS NULL`,
                )
                .run(at, selector.tenantId, selector.resource, selector.keyJson)
          ).changes,
        ),
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  });
}

/* ---------- PostgreSQL ---------- */

const MAIL_TABLES_POSTGRES = [
  `${runtimeSchema('postgres')}.${runtimeName('postgres', MAIL_TABLE)}`,
  `${runtimeSchema('postgres')}.${runtimeName('postgres', MAIL_TABLE)}_id_seq`,
].sort();

/** The store is there, as provisioned: its table, its id sequence and its store_meta row, nothing more under the prefix. */
export async function assertPostgresMailStore(client: PgQuery): Promise<void> {
  let found: string[];
  try {
    found = (await describePostgresRelations(client, MAIL_PREFIX)).map((relation) => `${relation.schema}.${relation.name}`).sort();
  } catch {
    return unavailable();
  }
  if (
    JSON.stringify(found) !== JSON.stringify(MAIL_TABLES_POSTGRES) ||
    (await postgresStoreMetaReady(client, MAIL_STORE_ID, MAIL_STORE_VERSION)) === null
  ) {
    const refusal = layoutRefusal('The mail store', await postgresStoreMetaVersion(client, MAIL_STORE_ID), MAIL_STORE_VERSION);
    throw refusal ? new MailStoreUnavailable(refusal) : new MailStoreUnavailable();
  }
}

/** Explicit provisioning under the shared migration lock, idempotent. */
export async function migratePostgresMailStore(url: string): Promise<{ provisioned: boolean }> {
  return withPostgresMaintenanceTransaction(url, async (client) => {
    const provisioned =
      !(await describePostgresRelations(client, MAIL_PREFIX)).length && (await postgresStoreMetaRow(client, MAIL_STORE_ID)) === null;
    if (provisioned) {
      for (const ddl of POSTGRES) await client.query(ddl);
      await ensurePostgresStoreMeta(client, MAIL_STORE_ID, MAIL_STORE_VERSION);
    }
    await assertPostgresMailStore(client);
    return { provisioned };
  });
}

async function openPostgresMailStore(url: string): Promise<MailStore> {
  const pg = sharedPgConnections(url, RUNTIME_STORE_POOL);
  try {
    await pg.withWriteClient((client) => assertPostgresMailStore(client));
  } catch (error) {
    await pg.close().catch(() => {});
    throw error;
  }
  const query = (text: string, values: unknown[]) => pg.withWriteClient((client) => client.query(text, values));
  const table = runtimeTable('postgres', MAIL_TABLE);
  return Object.freeze({
    async log(entry: MailLogEntry) {
      await query(
        `WITH old AS (DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE kind = 'log' AND at < $8 LIMIT 100))
         INSERT INTO ${table} (kind, at, tenant_id, recipient, sender, message_id, outcome, reason) VALUES ('log', $1, $2, $3, $4, $5, $6, $7)`,
        [
          entry.at,
          entry.tenantId,
          entry.recipient.slice(0, 320),
          entry.sender?.slice(0, 320) ?? null,
          entry.messageId?.slice(0, 512) ?? null,
          entry.outcome,
          entry.reason?.slice(0, 500) ?? null,
          entry.at - LOG_DAYS * DAY,
        ],
      );
    },
    async issueLink(link: Omit<MailLink, 'revokedAt'>) {
      await query(
        `WITH old AS (DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE kind = 'link' AND expires_at < $7 LIMIT 100))
         INSERT INTO ${table} (kind, at, tenant_id, nonce, resource, key_json, expires_at) VALUES ('link', $5, $2, $1, $3, $4, $6)`,
        [link.nonce, link.tenantId, link.resource, link.keyJson, link.createdAt, link.expiresAt, link.createdAt - DAY],
      );
    },
    async link(nonce: string) {
      const found = await query(`SELECT * FROM ${table} WHERE kind = 'link' AND nonce = $1`, [nonce]);
      return found.rows[0] ? linkOf(found.rows[0] as Record<string, unknown>) : undefined;
    },
    async revoke(selector: MailLinkSelector, at: number) {
      const done =
        'nonce' in selector
          ? await query(
              `UPDATE ${table} SET revoked_at = $1 WHERE kind = 'link' AND tenant_id = $2 AND nonce = $3 AND revoked_at IS NULL`,
              [at, selector.tenantId, selector.nonce],
            )
          : await query(
              `UPDATE ${table} SET revoked_at = $1 WHERE kind = 'link' AND tenant_id = $2 AND resource = $3 AND key_json = $4 AND revoked_at IS NULL`,
              [at, selector.tenantId, selector.resource, selector.keyJson],
            );
      return done.rowCount ?? 0;
    },
    close: () => pg.close(),
  });
}

/** The store over a tenant source's target, as the job store is opened. */
export function openMailStore(target: Readonly<{ sqlite: string }> | Readonly<{ postgres: string }>): Promise<MailStore> {
  return 'sqlite' in target ? Promise.resolve(openSqliteMailStore(target.sqlite)) : openPostgresMailStore(target.postgres);
}
