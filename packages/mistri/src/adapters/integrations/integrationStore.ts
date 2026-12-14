/**
 * The integrations store, beside an App's records in its commands' source:
 * what core keeps so that no integration package ever has to.
 *
 * - secret: each integration's secrets, per tenant ('' for an App without
 *   tenants), sealed by the server (integrationSecrets.ts) before they reach
 *   a row. A row holds ciphertext alone; its name and who saved it are what
 *   the settings screen shows.
 * - call: one row per action call, by the key it was sent with. A call made
 *   again with the same key (a retry, a replayed command) is answered from
 *   here and never reaches the provider twice.
 * - seen: a verified inbound delivery (a defineInbound endpoint's, or an
 *   integration's webhook lowered onto one), while its window is open: the
 *   same delivery again is a replay and is refused.
 * - consent: a recipient's opt-out (or opt-in again) on a channel, per
 *   tenant, by a digest of the address: core checks it before every send.
 * - message: every channel message and what became of it — sent, held for
 *   quiet hours, suppressed, failed: the inbox record an operator reads. A
 *   notice sent on a channel is queued here by the write that tells it, in
 *   that write's transaction (`queued`, with the consent and zone the record
 *   said), and decided and sent after it commits, as a command's message is.
 *   It keeps who made the write (`actor_kind`: an account, a service,
 *   a public visitor, or one who proved the address), which decides whether
 *   an email to an address a visitor typed may go, and an index by recipient
 *   that the email channel's caps count sent rows through. Version 2 adds
 *   `words`: where the notice's title says a write's words (`{words.code}`),
 *   `text` keeps them masked and `words` the said text, sealed
 *   (noticeWordsSeal.ts), only while the message is held: a row that is sent,
 *   suppressed or fails keeps none. Version 3 adds `reference`, the App's own
 *   name for a command's message (`send(…, { reference })`), and `settle`, set
 *   while the App's `integrations.settled` command has not yet been told the
 *   state the row is in (integrationSettled.ts), with the index it is found by.
 *
 * Under the reserved runtime prefix, so no App lists, reads or writes it.
 * Provisioned explicitly (provisionStores in @mistriwork/mistri/maintenance, `only:
 * ['integrations']` or with a jobs module that lists integrations) and attested at
 * open; never created by a server that starts.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describePostgresRelations } from '../commands/postgresRelations.js';
import { withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournalSchema.js';
import {
  APP_SETTING_TABLE,
  ensurePostgresAppSettingTable,
  ensureSqliteAppSettingTable,
  postgresAppSettingTableReady,
  sqliteAppSettingTableReady,
} from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { RUNTIME_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { beforeCommit } from '@mistriwork/engine/adapters/postgresTransactionHandle.js';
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

const INTEGRATION_STORE_ID = 'integrations';
const INTEGRATION_PREFIX = '__mistri_integration_';
const INTEGRATION_VERSION = 1;
const SECRET_NS = 'integration_secret';
const CONSENT_NS = 'integration_consent';
const t = Object.freeze({
  log: `${INTEGRATION_PREFIX}log`,
  message: `${INTEGRATION_PREFIX}message`,
});
const LOG_KINDS = ['call', 'seen'] as const;
const CALL_STATES = ['done', 'refused'] as const;
const CONSENT_STATES = ['out', 'in'] as const;
const MESSAGE_STATES = ['sent', 'held', 'suppressed', 'failed'] as const;
/** Who made the write that queued a notice: a signed-in account, the platform or a service, a public visitor, or a visitor
    who proved the address in the form (`link.email.verified`). A command's message keeps none. */
const ACTOR_KINDS = ['account', 'service', 'public', 'proven'] as const;
type ActorKind = (typeof ACTOR_KINDS)[number];
const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');
/* Messages and calls are kept ninety days: long enough to answer "did it go?", short enough not to become an archive. */
const KEEP_MS = 90 * 86_400_000;
/* How long a held message a process took to send stays out of the others' reach: a page is 32 sends of at most 12
   seconds each (integrationChannels.ts), so ten minutes outlasts any page a live process is still working through. */
const DUE_LEASE_MS = 10 * 60_000;

/* Who made the write, and the index the email caps count by. */
const ACTOR_KIND_SQLITE = `actor_kind TEXT CHECK (actor_kind IN (${list(ACTOR_KINDS)}))`;
const ACTOR_KIND_POSTGRES = `actor_kind text CHECK (actor_kind IN (${list(ACTOR_KINDS)}))`;
const SQLITE_RECIPIENT_INDEX = `CREATE INDEX "${t.message}_recipient" ON "${t.message}" (app, channel, recipient, at)`;
const POSTGRES_RECIPIENT_INDEX = `CREATE INDEX "${t.message}_recipient" ON ${runtimeTable('postgres', t.message)} (app, channel, recipient, at)`;
/* The messages whose settle the App has not been told yet, found without reading the rest. */
const SQLITE_SETTLE_INDEX = `CREATE INDEX "${t.message}_settle" ON "${t.message}" (app, settle, at)`;
const POSTGRES_SETTLE_INDEX = `CREATE INDEX "${t.message}_settle" ON ${runtimeTable('postgres', t.message)} (app, settle, at)`;

const SQLITE = [
  `CREATE TABLE "${t.log}" (
  kind TEXT NOT NULL CHECK (kind IN (${list(LOG_KINDS)})),
  app TEXT NOT NULL,
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  tenant TEXT,
  integration TEXT,
  action TEXT,
  command TEXT,
  state TEXT CHECK (state IS NULL OR state IN (${list(CALL_STATES)})),
  result_json TEXT,
  reason TEXT,
  attempts INTEGER,
  PRIMARY KEY (kind, app, key)
)`,
  `CREATE INDEX "${t.log}_at" ON "${t.log}" (kind, at)`,
  `CREATE TABLE "${t.message}" (
  app TEXT NOT NULL,
  key TEXT NOT NULL,
  tenant TEXT NOT NULL,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (${list(MESSAGE_STATES)})),
  reason TEXT,
  provider_id TEXT,
  due_at INTEGER,
  consent INTEGER CHECK (consent IN (0, 1)),
  timezone TEXT,
  attempts INTEGER NOT NULL,
  at INTEGER NOT NULL, ${ACTOR_KIND_SQLITE}, words TEXT, reference TEXT, settle INTEGER,
  PRIMARY KEY (app, key)
)`,
  `CREATE INDEX "${t.message}_due" ON "${t.message}" (app, state, due_at)`,
  `CREATE INDEX "${t.message}_at" ON "${t.message}" (at)`,
  SQLITE_RECIPIENT_INDEX,
  SQLITE_SETTLE_INDEX,
];
const POSTGRES = [
  `CREATE TABLE ${runtimeTable('postgres', t.log)} (
  kind text NOT NULL CHECK (kind IN (${list(LOG_KINDS)})),
  app text NOT NULL,
  key text NOT NULL,
  at bigint NOT NULL,
  tenant text,
  integration text,
  action text,
  command text,
  state text CHECK (state IS NULL OR state IN (${list(CALL_STATES)})),
  result_json text,
  reason text,
  attempts integer,
  PRIMARY KEY (kind, app, key)
)`,
  `CREATE INDEX "${t.log}_at" ON ${runtimeTable('postgres', t.log)} (kind, at)`,
  `CREATE TABLE ${runtimeTable('postgres', t.message)} (
  app text NOT NULL,
  key text NOT NULL,
  tenant text NOT NULL,
  channel text NOT NULL,
  recipient text NOT NULL,
  text text NOT NULL,
  state text NOT NULL CHECK (state IN (${list(MESSAGE_STATES)})),
  reason text,
  provider_id text,
  due_at bigint,
  consent integer CHECK (consent IN (0, 1)),
  timezone text,
  attempts integer NOT NULL,
  at bigint NOT NULL,
  ${ACTOR_KIND_POSTGRES},
  words text,
  reference text,
  settle integer,
  PRIMARY KEY (app, key)
)`,
  `CREATE INDEX "${t.message}_due" ON ${runtimeTable('postgres', t.message)} (app, state, due_at)`,
  `CREATE INDEX "${t.message}_at" ON ${runtimeTable('postgres', t.message)} (at)`,
  POSTGRES_RECIPIENT_INDEX,
  POSTGRES_SETTLE_INDEX,
];

class IntegrationStoreUnavailable extends Error {
  constructor(message = 'The integrations store is unavailable.') {
    super(message);
    this.name = 'IntegrationStoreUnavailable';
  }
}
const unavailable = (message?: string): never => {
  throw new IntegrationStoreUnavailable(message);
};

interface StoredSecret {
  readonly integration: string;
  readonly name: string;
  readonly sealed: string;
  readonly savedBy: string;
  readonly savedAt: number;
}
interface CallRow {
  readonly app: string;
  readonly key: string;
  readonly tenant: string;
  readonly integration: string;
  readonly action: string;
  readonly command: string;
  readonly state: (typeof CALL_STATES)[number];
  readonly resultJson: string | null;
  readonly reason: string | null;
  readonly attempts: number;
  readonly at: number;
}
interface ConsentRow {
  readonly app: string;
  readonly tenant: string;
  readonly channel: string;
  readonly holder: string;
  readonly state: (typeof CONSENT_STATES)[number];
  readonly source: string;
  readonly at: number;
}
export interface MessageRow {
  readonly app: string;
  readonly key: string;
  readonly tenant: string;
  readonly channel: string;
  readonly recipient: string;
  readonly text: string;
  readonly state: (typeof MESSAGE_STATES)[number];
  readonly reason: string | null;
  readonly providerId: string | null;
  readonly dueAt: number | null;
  /** A queued notice's: whether the App holds the recipient's consent, and the zone their quiet hours are read in. */
  readonly consent?: boolean | null;
  readonly timezone?: string | null;
  /** A queued notice's: who made the write that queued it. */
  readonly actorKind?: ActorKind | null;
  /** A held notice's said text, sealed, where its title says a write's words (`text` has them masked). The store keeps
      it only while the row is held. */
  readonly words?: string | null;
  /** A command's message's own name, the App's (`send(…, { reference })`): kept from its first write, never changed. */
  readonly reference?: string | null;
  readonly attempts: number;
  readonly at: number;
  /** Lease timestamp stamped on `due_at` when `due()` leased this held row for a worker. */
  readonly leaseDueAt?: number | null;
}

/** What `notify ... via` queues, in the transaction of the write that tells it: decided and sent once it commits. */
export interface QueuedChannelNotice {
  readonly app: string;
  readonly key: string;
  readonly tenant: string;
  readonly channel: string;
  readonly recipient: string;
  readonly text: string;
  readonly consent: boolean;
  readonly timezone: string | null;
  readonly actorKind: ActorKind;
  /** The said text, sealed, where the title says a write's words: `text` has them masked. */
  readonly words?: string;
  readonly at: number;
}
/** The reason a queued notice is held under until the sender has decided it (integrationChannels.ts). */
export const QUEUED = 'queued';

export type DueNotice = Pick<MessageRow, 'tenant' | 'recipient' | 'actorKind' | 'consent' | 'attempts'>;

export interface IntegrationStore {
  /** One tenant's sealed secrets for one integration, or every integration's when `integration` is left out. */
  secrets(app: string, tenant: string, integration?: string): Promise<readonly StoredSecret[]>;
  /** All sealed secrets across tenants (optionally narrowed to one App), for key rotation maintenance. */
  allSecrets(app?: string): Promise<readonly (StoredSecret & { readonly app: string; readonly tenant: string })[]>;
  /** Save a sealed secret, or remove it with `sealed: null`. */
  saveSecret(
    row: Readonly<{
      app: string;
      tenant: string;
      integration: string;
      name: string;
      sealed: string | null;
      savedBy: string;
      at: number;
    }>,
  ): Promise<void>;
  call(app: string, key: string): Promise<CallRow | undefined>;
  recordCall(row: CallRow): Promise<void>;
  /** Record a delivery's key until `expiresAt`: true the first time, false when it is already there (a replay). */
  firstSeen(app: string, key: string, at: number, expiresAt: number): Promise<boolean>;
  /** Let a delivery's key go again: its first answer told the sender to retry, so the same bytes are not a replay. */
  forgetSeen(app: string, key: string): Promise<void>;
  consent(app: string, tenant: string, channel: string, holder: string): Promise<ConsentRow | undefined>;
  /** Newest wins: a row older than the one held (a provider's late resend of an old opt-out) changes nothing. */
  setConsent(row: ConsentRow): Promise<void>;
  message(app: string, key: string): Promise<MessageRow | undefined>;
  putMessage(row: MessageRow): Promise<void>;
  /** Conditionally update a leased `held` row only if `state = 'held' AND due_at = expectedLease`. Returns true when applied. */
  transitionHeld(row: MessageRow, expectedLease: number): Promise<boolean>;
  /** Messages with a reference whose state the App's `integrations.settled` command has not been told yet, oldest first. */
  unsettled(app: string, limit: number, skipTenants?: readonly string[]): Promise<readonly MessageRow[]>;
  /** The App was told the message is in `state`: it is not told again unless the message moves on. */
  settled(app: string, key: string, state: MessageRow['state']): Promise<void>;
  /** A settle report could not run yet: move it behind every unsettled row so others do not wait behind it. */
  deferSettled(app: string, key: string, state: MessageRow['state'], now: number): Promise<void>;
  /** Withdraw held messages carrying `reference` on `channel` for `tenant`: marked `suppressed` (`withdrawn`) and `settle = 1`. */
  withdrawHeld(app: string, tenant: string, channel: string, reference: string, at: number): Promise<number>;
  /** Only eligibility metadata, without taking a lease or reading message content. */
  peekDue(app: string, tenant: string, channel: string, now: number, limit: number): Promise<readonly DueNotice[]>;
  /** Held messages whose quiet hours are over, oldest first: one channel's, or every channel's. */
  due(app: string, now: number, limit: number, channel?: string): Promise<readonly MessageRow[]>;
  /** How many messages one tenant's writes sent on a channel since a moment, to one recipient or to anyone: what the email
      caps count. A tenant's caps are its own, as its consent is: one tenant's mail never spends another's. */
  sentSince(app: string, tenant: string, channel: string, since: number, recipient?: string): Promise<number>;
  /** One tenant's latest messages, newest first: what the settings screen and an operator read. */
  messages(app: string, tenant: string, limit: number): Promise<readonly MessageRow[]>;
  close(): Promise<void>;
}

const num = (value: unknown) => Number(value);
const nullable = (value: unknown) => (value === null || value === undefined ? null : String(value));
const stamp = (at: number) => String(Math.max(0, Math.trunc(at))).padStart(16, '0');
const secretOf = (row: Record<string, unknown>): StoredSecret => {
  const payload = JSON.parse(String(row.value_json)) as { sealed: string; saved_by: string; saved_at: number };
  return {
    integration: String(row.owner),
    name: String(row.key),
    sealed: String(payload.sealed),
    savedBy: String(payload.saved_by),
    savedAt: num(payload.saved_at),
  };
};
const callOf = (row: Record<string, unknown>): CallRow => ({
  app: String(row.app),
  key: String(row.key),
  tenant: String(row.tenant),
  integration: String(row.integration),
  action: String(row.action),
  command: String(row.command),
  state: String(row.state) as CallRow['state'],
  resultJson: nullable(row.result_json),
  reason: nullable(row.reason),
  attempts: num(row.attempts),
  at: num(row.at),
});
const consentOf = (row: Record<string, unknown>): ConsentRow => {
  const payload = JSON.parse(String(row.value_json)) as { state: ConsentRow['state']; source: string; at: number };
  return {
    app: String(row.app),
    tenant: String(row.tenant),
    channel: String(row.owner),
    holder: String(row.key),
    state: payload.state,
    source: String(payload.source),
    at: num(payload.at),
  };
};
const dueNoticeOf = (row: Record<string, unknown>): DueNotice => ({
  tenant: String(row.tenant),
  recipient: String(row.recipient),
  consent: row.consent === null || row.consent === undefined ? null : num(row.consent) === 1,
  ...(row.actor_kind === null || row.actor_kind === undefined ? {} : { actorKind: String(row.actor_kind) as ActorKind }),
  attempts: num(row.attempts),
});
const messageOf = (row: Record<string, unknown>): MessageRow => ({
  ...dueNoticeOf(row),
  app: String(row.app),
  key: String(row.key),
  channel: String(row.channel),
  text: String(row.text),
  state: String(row.state) as MessageRow['state'],
  reason: nullable(row.reason),
  providerId: nullable(row.provider_id),
  dueAt: row.due_at === null || row.due_at === undefined ? null : num(row.due_at),
  timezone: nullable(row.timezone),
  ...(row.words === null || row.words === undefined ? {} : { words: String(row.words) }),
  ...(row.reference === null || row.reference === undefined ? {} : { reference: String(row.reference) }),
  at: num(row.at),
});
const clip = (value: string | null, most: number) => (value === null ? null : value.slice(0, most));
/* A notice's sealed words outlive nothing but the wait: once a row is sent, suppressed or failed it keeps none. */
const heldWords = (row: MessageRow) => (row.state === 'held' ? (row.words ?? null) : null);

/* ---------- SQLite ---------- */

function sqliteCatalog(db: DatabaseSync): Array<{ type: string; name: string; sql: string | null }> {
  return db
    .prepare(
      `SELECT type, name, sql FROM main.sqlite_schema
    WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE ORDER BY name`,
    )
    .all(INTEGRATION_PREFIX.length, INTEGRATION_PREFIX, INTEGRATION_PREFIX.length, INTEGRATION_PREFIX) as Array<{
    type: string;
    name: string;
    sql: string | null;
  }>;
}

/** Exactly this version's tables and indexes, as written (SQLite keeps each statement's text), plus store_meta and app_setting. */
function sqliteIntegrationsReady(db: DatabaseSync): boolean {
  const written = new Set(SQLITE);
  const entries = sqliteCatalog(db);
  const own = entries.filter((entry) => entry.sql !== null);
  if (own.length !== written.size || own.some((entry) => !written.has(entry.sql!.replace(/^CREATE (TABLE|INDEX) main\./, 'CREATE $1 '))))
    return false;
  if (entries.some((entry) => entry.sql === null && entry.type !== 'index')) return false;
  return sqliteStoreMetaReady(db, INTEGRATION_STORE_ID, INTEGRATION_VERSION) !== null && sqliteAppSettingTableReady(db);
}

/** The same, refused as the store being unavailable: what enrollment attests. */
export function assertSqliteIntegrations(db: DatabaseSync): void {
  let ready = false;
  try {
    ready = sqliteIntegrationsReady(db);
  } catch {
    ready = false;
  }
  if (!ready)
    unavailable(
      layoutRefusal('The integrations store', sqliteStoreMetaVersion(db, INTEGRATION_STORE_ID), INTEGRATION_VERSION) ??
        "The integrations store is not provisioned on this source. Run provisionStores({ sqlite: path }, { only: ['integrations'] }) from @mistriwork/mistri/maintenance with the server stopped.",
    );
}

function openFile(existingPath: string): DatabaseSync {
  if (typeof existingPath !== 'string' || !lstatSync(existingPath).isFile()) return unavailable();
  const db = new DatabaseSync(realpathSync(existingPath));
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

/**
 * Explicit maintenance, idempotent: a file without the store gets this
 * version; the same layout again changes nothing; anything else under the
 * prefix is refused unchanged.
 */
export function provisionSqliteIntegrations(existingPath: string): {
  version: number;
  provisioned: boolean;
} {
  const db = openFile(existingPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const provisioned = !sqliteCatalog(db).length && sqliteStoreMetaRow(db, INTEGRATION_STORE_ID) === null;
    if (provisioned) {
      for (const ddl of SQLITE) db.exec(ddl);
      ensureSqliteAppSettingTable(db);
      ensureSqliteStoreMeta(db, INTEGRATION_STORE_ID, INTEGRATION_VERSION);
    }
    assertSqliteIntegrations(db);
    db.exec('COMMIT');
    return { version: INTEGRATION_VERSION, provisioned };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error instanceof IntegrationStoreUnavailable ? error : new IntegrationStoreUnavailable();
  } finally {
    db.close();
  }
}

function openSqliteIntegrationStore(existingPath: string): IntegrationStore {
  const db = openFile(existingPath);
  try {
    assertSqliteIntegrations(db);
  } catch (error) {
    db.close();
    throw error;
  }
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
  const read = <T>(run: () => T): T => (closed ? unavailable() : run());
  return Object.freeze<IntegrationStore>({
    async secrets(app, tenant, integration) {
      return read(() =>
        (integration === undefined
          ? db
              .prepare(
                `SELECT owner, key, value_json FROM "${APP_SETTING_TABLE}" WHERE namespace = ? AND app = ? AND tenant = ? ORDER BY owner, key`,
              )
              .all(SECRET_NS, app, tenant)
          : db
              .prepare(
                `SELECT owner, key, value_json FROM "${APP_SETTING_TABLE}" WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ? ORDER BY key`,
              )
              .all(SECRET_NS, app, tenant, integration)
        ).map((row) => secretOf(row as Record<string, unknown>)),
      );
    },
    async allSecrets(app) {
      return read(() =>
        (app === undefined
          ? db
              .prepare(
                `SELECT app, tenant, owner, key, value_json FROM "${APP_SETTING_TABLE}" WHERE namespace = ? ORDER BY app, tenant, owner, key`,
              )
              .all(SECRET_NS)
          : db
              .prepare(
                `SELECT app, tenant, owner, key, value_json FROM "${APP_SETTING_TABLE}" WHERE namespace = ? AND app = ? ORDER BY tenant, owner, key`,
              )
              .all(SECRET_NS, app)
        ).map((row) => {
          const record = row as Record<string, unknown>;
          return { ...secretOf(record), app: String(record.app), tenant: String(record.tenant) };
        }),
      );
    },
    async saveSecret(row) {
      write(() => {
        if (row.sealed === null)
          db.prepare(`DELETE FROM "${APP_SETTING_TABLE}" WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ? AND key = ?`).run(
            SECRET_NS,
            row.app,
            row.tenant,
            row.integration,
            row.name,
          );
        else
          db.prepare(
            `INSERT INTO "${APP_SETTING_TABLE}" (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          ).run(
            SECRET_NS,
            row.app,
            row.tenant,
            row.integration,
            row.name,
            JSON.stringify({ sealed: row.sealed, saved_by: row.savedBy.slice(0, 200), saved_at: row.at }),
            stamp(row.at),
          );
      });
    },
    async call(app, key) {
      return read(() => {
        const row = db.prepare(`SELECT * FROM "${t.log}" WHERE kind = 'call' AND app = ? AND key = ?`).get(app, key);
        return row ? callOf(row as Record<string, unknown>) : undefined;
      });
    },
    async recordCall(row) {
      write(() => {
        db.prepare(
          `INSERT INTO "${t.log}" (kind, app, key, tenant, integration, action, command, state, result_json, reason, attempts, at)
           VALUES ('call', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (kind, app, key) DO UPDATE SET state = excluded.state, result_json = excluded.result_json, reason = excluded.reason,
             attempts = excluded.attempts, at = excluded.at`,
        ).run(
          row.app,
          row.key,
          row.tenant,
          row.integration,
          row.action,
          row.command,
          row.state,
          row.resultJson,
          clip(row.reason, 500),
          row.attempts,
          row.at,
        );
        db.prepare(`DELETE FROM "${t.log}" WHERE rowid IN (SELECT rowid FROM "${t.log}" WHERE kind = 'call' AND at < ? LIMIT 100)`).run(
          row.at - KEEP_MS,
        );
      });
    },
    async firstSeen(app, key, at, expiresAt) {
      return write(() => {
        db.prepare(`DELETE FROM "${t.log}" WHERE rowid IN (SELECT rowid FROM "${t.log}" WHERE kind = 'seen' AND at < ? LIMIT 100)`).run(at);
        return (
          db.prepare(`INSERT INTO "${t.log}" (kind, app, key, at) VALUES ('seen', ?, ?, ?) ON CONFLICT DO NOTHING`).run(app, key, expiresAt)
            .changes === 1
        );
      });
    },
    async forgetSeen(app, key) {
      write(() => {
        db.prepare(`DELETE FROM "${t.log}" WHERE kind = 'seen' AND app = ? AND key = ?`).run(app, key);
      });
    },
    async consent(app, tenant, channel, holder) {
      return read(() => {
        const row = db
          .prepare(
            `SELECT app, tenant, owner, key, value_json FROM "${APP_SETTING_TABLE}" WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ? AND key = ?`,
          )
          .get(CONSENT_NS, app, tenant, channel, holder);
        return row ? consentOf(row as Record<string, unknown>) : undefined;
      });
    },
    async setConsent(row) {
      write(() => {
        db.prepare(
          `INSERT INTO "${APP_SETTING_TABLE}" AS held (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
           WHERE held.updated_at <= excluded.updated_at`,
        ).run(
          CONSENT_NS,
          row.app,
          row.tenant,
          row.channel,
          row.holder,
          JSON.stringify({ state: row.state, source: row.source.slice(0, 200), at: row.at }),
          stamp(row.at),
        );
      });
    },
    async message(app, key) {
      return read(() => {
        const row = db.prepare(`SELECT * FROM "${t.message}" WHERE app = ? AND key = ?`).get(app, key);
        return row ? messageOf(row as Record<string, unknown>) : undefined;
      });
    },
    async putMessage(row) {
      write(() => {
        db.prepare(
          `INSERT INTO "${t.message}" (app, key, tenant, channel, recipient, text, state, reason, provider_id, due_at, attempts, at, consent, timezone, words, reference, settle)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (app, key) DO UPDATE SET state = excluded.state, reason = excluded.reason, provider_id = excluded.provider_id,
             due_at = excluded.due_at, attempts = excluded.attempts, at = excluded.at, words = excluded.words,
             settle = CASE WHEN reference IS NOT NULL AND state <> excluded.state THEN 1 ELSE settle END`,
        ).run(
          row.app,
          row.key,
          row.tenant,
          row.channel,
          row.recipient.slice(0, 320),
          row.text.slice(0, 2000),
          row.state,
          clip(row.reason, 500),
          clip(row.providerId, 200),
          row.dueAt,
          row.attempts,
          row.at,
          row.consent === undefined || row.consent === null ? null : Number(row.consent),
          row.timezone ?? null,
          heldWords(row),
          clip(row.reference ?? null, 200),
          row.reference ? 1 : null,
        );
        db.prepare(
          `DELETE FROM "${t.message}" WHERE rowid IN (SELECT rowid FROM "${t.message}" WHERE at < ? AND state <> 'held' LIMIT 100)`,
        ).run(row.at - KEEP_MS);
      });
    },
    async transitionHeld(row, expectedLease) {
      return write(() => {
        const changed = db
          .prepare(
            `UPDATE "${t.message}"
                SET state = ?, reason = ?, provider_id = ?, due_at = ?, attempts = ?, at = ?, words = ?,
                    settle = CASE WHEN reference IS NOT NULL AND state <> ? THEN 1 ELSE settle END
              WHERE app = ? AND key = ? AND state = 'held' AND due_at = ?`,
          )
          .run(
            row.state,
            clip(row.reason, 500),
            clip(row.providerId, 200),
            row.dueAt,
            row.attempts,
            row.at,
            heldWords(row),
            row.state,
            row.app,
            row.key,
            expectedLease,
          ).changes;
        if (changed === 1 && row.state !== 'held') {
          db.prepare(
            `DELETE FROM "${t.message}" WHERE rowid IN (SELECT rowid FROM "${t.message}" WHERE at < ? AND state <> 'held' LIMIT 100)`,
          ).run(row.at - KEEP_MS);
        }
        return changed === 1;
      });
    },
    async unsettled(app, limit, skipTenants) {
      return read(() => {
        const skipped = skipTenants?.length ? skipTenants : undefined;
        const filter = skipped ? ` AND tenant NOT IN (${skipped.map(() => '?').join(', ')})` : '';
        return db
          .prepare(`SELECT * FROM "${t.message}" WHERE app = ? AND settle = 1${filter} ORDER BY at LIMIT ?`)
          .all(app, ...(skipped ?? []), limit)
          .map((row) => messageOf(row as Record<string, unknown>));
      });
    },
    async settled(app, key, state) {
      write(() => {
        db.prepare(`UPDATE "${t.message}" SET settle = NULL WHERE app = ? AND key = ? AND state = ?`).run(app, key, state);
      });
    },
    async deferSettled(app, key, state, now) {
      write(() => {
        const latest = Number(
          (db.prepare(`SELECT COALESCE(MAX(at), 0) AS m FROM "${t.message}" WHERE app = ? AND settle = 1`).get(app) as { m?: unknown })
            ?.m ?? 0,
        );
        db.prepare(`UPDATE "${t.message}" SET at = ? WHERE app = ? AND key = ? AND state = ? AND settle = 1`).run(
          Math.max(now, latest) + 1,
          app,
          key,
          state,
        );
      });
    },
    async withdrawHeld(app, tenant, channel, reference, at) {
      return write(() =>
        Number(
          db
            .prepare(
              `UPDATE "${t.message}" SET state = 'suppressed', reason = 'withdrawn', due_at = NULL, words = NULL, at = ?, settle = 1
                WHERE app = ? AND tenant = ? AND channel = ? AND reference = ? AND state = 'held'`,
            )
            .run(at, app, tenant, channel, reference).changes,
        ),
      );
    },
    async peekDue(app, tenant, channel, now, limit) {
      return read(() =>
        db
          .prepare(`SELECT tenant,recipient,consent,actor_kind,attempts FROM "${t.message}"
      WHERE app=? AND tenant=? AND channel=? AND state='held' AND due_at<=? ORDER BY due_at,key LIMIT ?`)
          .all(app, tenant, channel, now, limit)
          .map((row) => dueNoticeOf(row as Record<string, unknown>)),
      );
    },
    async due(app, now, limit, channel) {
      const hasCandidates = read(() => {
        const probe =
          channel === undefined
            ? db.prepare(`SELECT 1 FROM "${t.message}" WHERE app = ? AND state = 'held' AND due_at <= ? LIMIT 1`).get(app, now)
            : db
                .prepare(`SELECT 1 FROM "${t.message}" WHERE app = ? AND state = 'held' AND due_at <= ? AND channel = ? LIMIT 1`)
                .get(app, now, channel);
        return probe !== undefined;
      });
      if (!hasCandidates) return [];
      const leaseDueAt = now + DUE_LEASE_MS;
      return write(() => {
        const rows = (
          channel === undefined
            ? db
                .prepare(`SELECT * FROM "${t.message}" WHERE app = ? AND state = 'held' AND due_at <= ? ORDER BY due_at LIMIT ?`)
                .all(app, now, limit)
            : db
                .prepare(
                  `SELECT * FROM "${t.message}" WHERE app = ? AND state = 'held' AND due_at <= ? AND channel = ? ORDER BY due_at,key LIMIT ?`,
                )
                .all(app, now, channel, limit)
        ).map((row) => messageOf(row as Record<string, unknown>));
        const lease = db.prepare(`UPDATE "${t.message}" SET due_at = ? WHERE app = ? AND key = ? AND state = 'held' AND due_at <= ?`);
        const leased: MessageRow[] = [];
        for (const row of rows) {
          if (lease.run(leaseDueAt, row.app, row.key, now).changes === 1) leased.push({ ...row, leaseDueAt });
        }
        return leased;
      });
    },
    async sentSince(app, tenant, channel, since, recipient) {
      return read(() => {
        const row =
          recipient === undefined
            ? db
                .prepare(
                  `SELECT count(*) AS n FROM "${t.message}" WHERE app = ? AND tenant = ? AND channel = ? AND state = 'sent' AND at >= ?`,
                )
                .get(app, tenant, channel, since)
            : db
                .prepare(
                  `SELECT count(*) AS n FROM "${t.message}" WHERE app = ? AND tenant = ? AND channel = ? AND recipient = ? AND state = 'sent' AND at >= ?`,
                )
                .get(app, tenant, channel, recipient, since);
        return num(row?.n ?? 0);
      });
    },
    async messages(app, tenant, limit) {
      return read(() =>
        db
          .prepare(`SELECT * FROM "${t.message}" WHERE app = ? AND tenant = ? ORDER BY at DESC LIMIT ?`)
          .all(app, tenant, limit)
          .map((row) => messageOf(row as Record<string, unknown>)),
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

/* The tables by their names in the runtime schema; the indexes keep the names the DDL gives them. */
const POSTGRES_RELATIONS = [
  runtimeName('postgres', t.log),
  `${t.log}_at`,
  runtimeName('postgres', t.message),
  `${t.message}_at`,
  `${t.message}_due`,
  `${t.message}_recipient`,
  `${t.message}_settle`,
];

/** The store is there, as provisioned: its tables, nothing more under the prefix, plus store_meta and app_setting. */
export async function assertPostgresIntegrations(client: PgQuery): Promise<void> {
  let ready = false;
  try {
    const relations = await describePostgresRelations(client, INTEGRATION_PREFIX);
    const tables = relations.map((relation) => `${relation.schema}.${relation.name}`).sort();
    const indexes = relations.flatMap((relation) =>
      relation.indexes.map((index) => /^CREATE (?:UNIQUE )?INDEX (\S+)/.exec(index)?.[1] ?? ''),
    );
    const found = [
      ...tables.map((name) => name.replace(`${runtimeSchema('postgres')}.`, '')),
      ...indexes.filter((name) => !name.endsWith('_pkey')),
    ].sort();
    ready =
      tables.every((name) => name.startsWith(`${runtimeSchema('postgres')}.`)) &&
      JSON.stringify(found) === JSON.stringify([...POSTGRES_RELATIONS].sort()) &&
      (await postgresStoreMetaReady(client, INTEGRATION_STORE_ID, INTEGRATION_VERSION)) !== null &&
      (await postgresAppSettingTableReady(client));
  } catch {
    ready = false;
  }
  if (!ready)
    unavailable(
      layoutRefusal('The integrations store', await postgresStoreMetaVersion(client, INTEGRATION_STORE_ID), INTEGRATION_VERSION) ??
        "The integrations store is not provisioned on this database. Run provisionStores({ postgres: url }, { only: ['integrations'] }) from @mistriwork/mistri/maintenance with the server stopped.",
    );
}

/** Explicit provisioning under the shared migration lock, idempotent. */
export async function provisionPostgresIntegrations(url: string): Promise<{ version: number; provisioned: boolean }> {
  return withPostgresMaintenanceTransaction(url, async (client) => {
    const provisioned =
      !(await describePostgresRelations(client, INTEGRATION_PREFIX)).length &&
      (await postgresStoreMetaRow(client, INTEGRATION_STORE_ID)) === null;
    if (provisioned) {
      for (const ddl of POSTGRES) await client.query(ddl);
      await ensurePostgresAppSettingTable(client);
      await ensurePostgresStoreMeta(client, INTEGRATION_STORE_ID, INTEGRATION_VERSION);
    }
    await assertPostgresIntegrations(client);
    return { version: INTEGRATION_VERSION, provisioned };
  });
}

async function openPostgresIntegrationStore(url: string): Promise<IntegrationStore> {
  const pg = sharedPgConnections(url, RUNTIME_STORE_POOL);
  try {
    await pg.withWriteClient((client) => assertPostgresIntegrations(client));
  } catch (error) {
    await pg.close().catch(() => {});
    throw error;
  }
  const query = async (text: string, values: unknown[]) =>
    (await pg.withWriteClient((client) => client.query(text, values))).rows as Array<Record<string, unknown>>;
  const table = (name: string) => runtimeTable('postgres', name);
  const settings = table(APP_SETTING_TABLE);
  return Object.freeze<IntegrationStore>({
    async secrets(app, tenant, integration) {
      const rows =
        integration === undefined
          ? await query(
              `SELECT owner, key, value_json FROM ${settings} WHERE namespace = $1 AND app = $2 AND tenant = $3 ORDER BY owner, key`,
              [SECRET_NS, app, tenant],
            )
          : await query(
              `SELECT owner, key, value_json FROM ${settings} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = $4 ORDER BY key`,
              [SECRET_NS, app, tenant, integration],
            );
      return rows.map(secretOf);
    },
    async allSecrets(app) {
      const rows =
        app === undefined
          ? await query(
              `SELECT app, tenant, owner, key, value_json FROM ${settings} WHERE namespace = $1 ORDER BY app, tenant, owner, key`,
              [SECRET_NS],
            )
          : await query(
              `SELECT app, tenant, owner, key, value_json FROM ${settings} WHERE namespace = $1 AND app = $2 ORDER BY tenant, owner, key`,
              [SECRET_NS, app],
            );
      return rows.map((row) => ({ ...secretOf(row), app: String(row.app), tenant: String(row.tenant) }));
    },
    async saveSecret(row) {
      if (row.sealed === null)
        await query(`DELETE FROM ${settings} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = $4 AND key = $5`, [
          SECRET_NS,
          row.app,
          row.tenant,
          row.integration,
          row.name,
        ]);
      else
        await query(
          `INSERT INTO ${settings} (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
           ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          [
            SECRET_NS,
            row.app,
            row.tenant,
            row.integration,
            row.name,
            JSON.stringify({ sealed: row.sealed, saved_by: row.savedBy.slice(0, 200), saved_at: row.at }),
            stamp(row.at),
          ],
        );
    },
    async call(app, key) {
      const [row] = await query(`SELECT * FROM ${table(t.log)} WHERE kind = 'call' AND app = $1 AND key = $2`, [app, key]);
      return row ? callOf(row) : undefined;
    },
    async recordCall(row) {
      await query(
        `WITH old AS (DELETE FROM ${table(t.log)} WHERE ctid IN (SELECT ctid FROM ${table(t.log)} WHERE kind = 'call' AND at < $12 LIMIT 100))
         INSERT INTO ${table(t.log)} (kind, app, key, tenant, integration, action, command, state, result_json, reason, attempts, at)
         VALUES ('call', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (kind, app, key) DO UPDATE SET state = excluded.state, result_json = excluded.result_json, reason = excluded.reason,
           attempts = excluded.attempts, at = excluded.at`,
        [
          row.app,
          row.key,
          row.tenant,
          row.integration,
          row.action,
          row.command,
          row.state,
          row.resultJson,
          clip(row.reason, 500),
          row.attempts,
          row.at,
          row.at - KEEP_MS,
        ],
      );
    },
    async firstSeen(app, key, at, expiresAt) {
      await query(
        `DELETE FROM ${table(t.log)} WHERE ctid IN (SELECT ctid FROM ${table(t.log)} WHERE kind = 'seen' AND at < $1 LIMIT 100)`,
        [at],
      );
      return (
        (
          await query(`INSERT INTO ${table(t.log)} (kind, app, key, at) VALUES ('seen', $1, $2, $3) ON CONFLICT DO NOTHING RETURNING key`, [
            app,
            key,
            expiresAt,
          ])
        ).length === 1
      );
    },
    async forgetSeen(app, key) {
      await query(`DELETE FROM ${table(t.log)} WHERE kind = 'seen' AND app = $1 AND key = $2`, [app, key]);
    },
    async consent(app, tenant, channel, holder) {
      const [row] = await query(
        `SELECT app, tenant, owner, key, value_json FROM ${settings} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = $4 AND key = $5`,
        [CONSENT_NS, app, tenant, channel, holder],
      );
      return row ? consentOf(row) : undefined;
    },
    async setConsent(row) {
      await query(
        `INSERT INTO ${settings} AS held (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
         ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
         WHERE held.updated_at <= excluded.updated_at`,
        [
          CONSENT_NS,
          row.app,
          row.tenant,
          row.channel,
          row.holder,
          JSON.stringify({ state: row.state, source: row.source.slice(0, 200), at: row.at }),
          stamp(row.at),
        ],
      );
    },
    async message(app, key) {
      const [row] = await query(`SELECT * FROM ${table(t.message)} WHERE app = $1 AND key = $2`, [app, key]);
      return row ? messageOf(row) : undefined;
    },
    async putMessage(row) {
      await query(
        `WITH old AS (DELETE FROM ${table(t.message)} WHERE ctid IN (SELECT ctid FROM ${table(t.message)} WHERE at < $13 AND state <> 'held' LIMIT 100))
         INSERT INTO ${table(t.message)} AS m (app, key, tenant, channel, recipient, text, state, reason, provider_id, due_at, attempts, at, consent, timezone, words, reference, settle)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $14, $15, $16, $17, $18)
         ON CONFLICT (app, key) DO UPDATE SET state = excluded.state, reason = excluded.reason, provider_id = excluded.provider_id,
           due_at = excluded.due_at, attempts = excluded.attempts, at = excluded.at, words = excluded.words,
           settle = CASE WHEN m.reference IS NOT NULL AND m.state <> excluded.state THEN 1 ELSE m.settle END`,
        [
          row.app,
          row.key,
          row.tenant,
          row.channel,
          row.recipient.slice(0, 320),
          row.text.slice(0, 2000),
          row.state,
          clip(row.reason, 500),
          clip(row.providerId, 200),
          row.dueAt,
          row.attempts,
          row.at,
          row.at - KEEP_MS,
          row.consent === undefined || row.consent === null ? null : Number(row.consent),
          row.timezone ?? null,
          heldWords(row),
          clip(row.reference ?? null, 200),
          row.reference ? 1 : null,
        ],
      );
    },
    async transitionHeld(row, expectedLease) {
      const updated = await query(
        `UPDATE ${table(t.message)} AS m
            SET state = $3, reason = $4, provider_id = $5, due_at = $6, attempts = $7, at = $8, words = $9,
                settle = CASE WHEN m.reference IS NOT NULL AND m.state <> $3 THEN 1 ELSE m.settle END
          WHERE m.app = $1 AND m.key = $2 AND m.state = 'held' AND m.due_at = $10
         RETURNING m.key`,
        [
          row.app,
          row.key,
          row.state,
          clip(row.reason, 500),
          clip(row.providerId, 200),
          row.dueAt,
          row.attempts,
          row.at,
          heldWords(row),
          expectedLease,
        ],
      );
      if (updated.length === 1 && row.state !== 'held') {
        await query(
          `DELETE FROM ${table(t.message)} WHERE ctid IN (SELECT ctid FROM ${table(t.message)} WHERE at < $1 AND state <> 'held' LIMIT 100)`,
          [row.at - KEEP_MS],
        );
      }
      return updated.length === 1;
    },
    async unsettled(app, limit, skipTenants) {
      const skipped = skipTenants?.length ? skipTenants : undefined;
      return (
        await query(
          skipped
            ? `SELECT * FROM ${table(t.message)} WHERE app = $1 AND settle = 1 AND NOT (tenant = ANY($3::text[])) ORDER BY at LIMIT $2`
            : `SELECT * FROM ${table(t.message)} WHERE app = $1 AND settle = 1 ORDER BY at LIMIT $2`,
          skipped ? [app, limit, [...skipped]] : [app, limit],
        )
      ).map(messageOf);
    },
    async settled(app, key, state) {
      await query(`UPDATE ${table(t.message)} SET settle = NULL WHERE app = $1 AND key = $2 AND state = $3`, [app, key, state]);
    },
    async deferSettled(app, key, state, now) {
      await query(
        `UPDATE ${table(t.message)}
            SET at = GREATEST($4::bigint, COALESCE((SELECT MAX(at) FROM ${table(t.message)} WHERE app = $1 AND settle = 1), 0)) + 1
          WHERE app = $1 AND key = $2 AND state = $3 AND settle = 1`,
        [app, key, state, now],
      );
    },
    async withdrawHeld(app, tenant, channel, reference, at) {
      return (
        await query(
          `UPDATE ${table(t.message)} SET state = 'suppressed', reason = 'withdrawn', due_at = NULL, words = NULL, at = $5, settle = 1
            WHERE app = $1 AND tenant = $2 AND channel = $3 AND reference = $4 AND state = 'held' RETURNING key`,
          [app, tenant, channel, reference, at],
        )
      ).length;
    },
    /* Every process of a deployment (replicas, --workers) runs the held-message loop, so a page is leased as it is
       read: the rows taken move their due moment past the time a page of sends can take, and another process's look
       skips them (SKIP LOCKED for one taken this instant), where two plain reads sent the same text twice. Each send
       puts its row's next state via transitionHeld CAS, which ends the lease; a process that dies holding one leaves
       the row to be looked at again once the lease runs out, and a slow worker cannot overwrite a newer transition. */
    async peekDue(app, tenant, channel, now, limit) {
      return (
        await query(
          `SELECT tenant,recipient,consent,actor_kind,attempts FROM ${table(t.message)}
      WHERE app=$1 AND tenant=$2 AND channel=$3 AND state='held' AND due_at<=$4 ORDER BY due_at,key LIMIT $5`,
          [app, tenant, channel, now, limit],
        )
      ).map(dueNoticeOf);
    },
    async due(app, now, limit, channel) {
      const leaseDueAt = now + DUE_LEASE_MS;
      const filter = channel === undefined ? '' : ' AND channel = $5';
      const rows = await query(
        `WITH leased AS (UPDATE ${table(t.message)} AS m SET due_at = $3
           FROM (SELECT * FROM ${table(t.message)} WHERE app = $1 AND state = 'held' AND due_at <= $2${filter}
                 ORDER BY due_at,key LIMIT $4 FOR UPDATE SKIP LOCKED) AS taken
          WHERE m.app = taken.app AND m.key = taken.key
          RETURNING taken.*) SELECT * FROM leased ORDER BY due_at,key`,
        channel === undefined ? [app, now, leaseDueAt, limit] : [app, now, leaseDueAt, limit, channel],
      );
      /* Keep the original due moments and the preview order even when RETURNING delivers the rows out of order. */
      return rows.map((row) => ({ ...messageOf(row), leaseDueAt }));
    },
    async sentSince(app, tenant, channel, since, recipient) {
      const [row] =
        recipient === undefined
          ? await query(
              `SELECT count(*) AS n FROM ${table(t.message)} WHERE app = $1 AND tenant = $2 AND channel = $3 AND state = 'sent' AND at >= $4`,
              [app, tenant, channel, since],
            )
          : await query(
              `SELECT count(*) AS n FROM ${table(t.message)} WHERE app = $1 AND tenant = $2 AND channel = $3 AND recipient = $4 AND state = 'sent' AND at >= $5`,
              [app, tenant, channel, recipient, since],
            );
      return num(row?.n ?? 0);
    },
    async messages(app, tenant, limit) {
      return (
        await query(`SELECT * FROM ${table(t.message)} WHERE app = $1 AND tenant = $2 ORDER BY at DESC LIMIT $3`, [app, tenant, limit])
      ).map(messageOf);
    },
    close: () => pg.close(),
  });
}

/* ---------- a notice told via a channel, queued in its write's transaction ---------- */

const queuedValues = (row: QueuedChannelNotice): Array<string | number | null> => [
  row.app,
  row.key,
  row.tenant,
  row.channel,
  row.recipient.slice(0, 320),
  row.text.slice(0, 2000),
  'held',
  QUEUED,
  row.at,
  row.consent ? 1 : 0,
  row.timezone?.slice(0, 64) ?? null,
  row.actorKind,
  row.words ?? null,
  row.at,
];

/** Queue a notice on the write's own SQLite handle: it commits or rolls back with the write. */
export function queueSqliteChannelNotice(db: DatabaseSync, row: QueuedChannelNotice): void {
  db.prepare(
    `INSERT INTO "${t.message}" (app, key, tenant, channel, recipient, text, state, reason, due_at, consent, timezone, actor_kind, words, attempts, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT (app, key) DO NOTHING`,
  ).run(...queuedValues(row));
}

/** The same on the write's PostgreSQL client. */
export async function queuePostgresChannelNotice(client: PgQuery, row: QueuedChannelNotice): Promise<void> {
  const queued = {
    text: `INSERT INTO ${runtimeTable('postgres', t.message)} (app, key, tenant, channel, recipient, text, state, reason, due_at, consent, timezone, actor_kind, words, attempts, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14) ON CONFLICT (app, key) DO NOTHING`,
    values: queuedValues(row),
  };
  // Nothing reads the answer: on a writer that pipelines it leaves with the COMMIT (beforeCommit).
  if (beforeCommit(client, [queued])) return;
  await client.query(queued.text, queued.values);
}

/** The store over a source's target: its SQLite file or its PostgreSQL database. */
export function openIntegrationStore(target: Readonly<{ sqlite: string }> | Readonly<{ postgres: string }>): Promise<IntegrationStore> {
  return 'sqlite' in target ? Promise.resolve(openSqliteIntegrationStore(target.sqlite)) : openPostgresIntegrationStore(target.postgres);
}
