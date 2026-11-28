/**
 * Numbers a command hands out: LD-1001 for a dealer's next lead, PMT-7 for a
 * loan's seventh payment. A handler under a row policy or in a tenant cannot
 * find the last number by reading — the rows of other dealers, other loans
 * and other tenants are not there for it to read — and a `max() + 1` of the
 * rows it can see collides with the ones it cannot. So the count is kept in a
 * reserved table beside the command journal, one row per sequence, and
 * advanced in the command's own transaction: the row stays locked until that
 * transaction ends, so two commands never take the same number, and a
 * command that is refused or rolls back takes none.
 *
 * A sequence is named within its App and, in a tenant App, within its
 * tenant's realm: a tenant's numbers never show how many another has taken.
 * `per` splits it further by a value the handler supplies (a dealer's id).
 * Gaps are possible (a number is never reused, and nothing promises the next
 * one is the last plus one), so a number identifies and never counts.
 *
 * Rows written outside commands — a seed, an import, the rows before the App
 * — never advanced the count, so its next number can be one they hold. The
 * store cannot look (it reads no rows, above, and does not know which column
 * a number lands in), so the handler says the highest it holds as `after` and
 * the number taken is past both: `max(count + 1, after + 1)`, in the same
 * locked upsert, so two commands that read the same `after` still take two
 * numbers.
 *
 * Added by `mistri migrate stores up` (or the journal's own explicit migration), never on startup, and
 * attested before each use: a missing or foreign layout refuses the command.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { APP_SETTING_TABLE, ensureSqliteAppSettingTable, sqliteAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { ensureSqliteStoreMeta, sqliteStoreMetaReady, sqliteStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import type { CommandJournal } from './commandJournalTypes.js';

export const COMMAND_SEQUENCE_STORE_ID = 'command-sequences';
export const COMMAND_SEQUENCE_NAMESPACE = 'sequence';
export const COMMAND_SEQUENCE_TABLE = APP_SETTING_TABLE;
export const COMMAND_SEQUENCE_VERSION = 1;

export class CommandSequenceUnavailable extends Refusal {
  constructor(
    message = 'The command sequence store is missing or is not the layout this version expects. It is made with the command ' +
      'journal; a foreign layout is refused, not altered.',
  ) {
    super(message);
    this.name = 'CommandSequenceUnavailable';
  }
}

/** Which sequence, in whose namespace: the App, the journal's store, source,
 * realm and tenant, the handler's name for it and its `per` value. */
export interface CommandSequenceKey {
  readonly appId: string;
  readonly namespace: readonly [string, string, 'tenant' | 'platform', string];
  readonly name: string;
  readonly per: string;
}

const NAME = /^[a-z][a-z0-9_-]{0,62}$/;
/** The largest number either engine keeps exactly as a JavaScript number. */
const LIMIT = Number.MAX_SAFE_INTEGER;

/** The handler's request, checked: a name, a `per` of text or a number (one
 * sequence each, 7 and '7' alike, as a key read back through two drivers
 * is), a first number, and the highest number rows already hold. The last
 * two fold into one floor, the least number this call may take. */
function commandSequenceRequest(name: unknown, options: unknown): { name: string; per: string; start: number } {
  const refuse = (why: string): never => {
    throw new Refusal(`nextNumber: ${why}`);
  };
  if (typeof name !== 'string' || !NAME.test(name)) refuse('name the sequence in lower case: letters, digits, "-" and "_", 63 at most.');
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options)))
    refuse('options are { per, start, after }.');
  const given = (options ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(given))
    if (key !== 'per' && key !== 'start' && key !== 'after') refuse(`"${key}" is not an option; say per, start or after.`);
  const per = given.per;
  if (
    per !== undefined &&
    !(typeof per === 'string' && per.length <= 256 && !per.includes('\0')) &&
    !(typeof per === 'number' && Number.isFinite(per))
  ) {
    refuse("per is text or a number, the value the sequence is counted within (a dealer's id); it is never null.");
  }
  const start = given.start ?? 1;
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 1) refuse('start is a whole number, 1 or more.');
  // null is "no rows yet": what a max over an empty table reads.
  const after = given.after ?? 0;
  if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 || after >= LIMIT) {
    refuse('after is the highest number rows already hold: a whole number, 0 or more.');
  }
  return { name: name as string, per: per === undefined ? '' : String(per), start: Math.max(start as number, (after as number) + 1) };
}

/** The allocated number, refused past what a JavaScript number holds exactly. */
export function sequenceNumber(value: unknown): number {
  const number = typeof value === 'bigint' ? Number(value) : typeof value === 'string' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 || number >= LIMIT) throw new CommandSequenceUnavailable();
  return number;
}

/** Stable `owner` key inside `app_setting`: `[store_id, source_id, realm]`. */
export function sequenceOwner(namespace: CommandSequenceKey['namespace']): string {
  return JSON.stringify([namespace[0], namespace[1], namespace[2]]);
}

/** Stable `key` inside `app_setting`: `name:per`, or `#sha256` when multi-byte UTF-8 exceeds the 512-byte key cap. */
export function sequenceSettingKey(name: string, per: string): string {
  const plain = `${name}:${per}`;
  if (Buffer.byteLength(plain) <= 512) return plain;
  return `#${createHash('sha256').update(plain).digest('hex')}`;
}

/* ---------- SQLite ---------- */

/** Shared `store_meta` and `app_setting` tables, and the sequence store's version row. */
function assertSqliteCommandSequences(db: DatabaseSync): void {
  const meta = sqliteStoreMetaReady(db, COMMAND_SEQUENCE_STORE_ID, COMMAND_SEQUENCE_VERSION);
  if (!meta || meta.bindingJson !== null || meta.immutable || !sqliteAppSettingTableReady(db)) {
    throw new CommandSequenceUnavailable(
      layoutRefusal('The command sequence store', sqliteStoreMetaVersion(db, COMMAND_SEQUENCE_STORE_ID), COMMAND_SEQUENCE_VERSION),
    );
  }
}

/** Inside the journal migration's transaction: create the tables where they are missing, then attest them. */
export function provisionSqliteCommandSequences(db: DatabaseSync): boolean {
  let created = false;
  try {
    created = ensureSqliteStoreMeta(db, COMMAND_SEQUENCE_STORE_ID, COMMAND_SEQUENCE_VERSION).created;
    ensureSqliteAppSettingTable(db);
  } catch {
    throw new CommandSequenceUnavailable(
      layoutRefusal('The command sequence store', sqliteStoreMetaVersion(db, COMMAND_SEQUENCE_STORE_ID), COMMAND_SEQUENCE_VERSION),
    );
  }
  assertSqliteCommandSequences(db);
  return created;
}

/** The next number, in the caller's open transaction: one past the count, and never below `least` (the start, or past what rows hold). */
export function nextSqliteCommandNumber(db: DatabaseSync, key: CommandSequenceKey, least: number): number {
  if (!db.isTransaction) throw new CommandSequenceUnavailable();
  assertSqliteCommandSequences(db);
  const row = db
    .prepare(
      `INSERT INTO main."${APP_SETTING_TABLE}" (namespace, app, tenant, owner, key, value_json, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, '{}', ?, ?)
      ON CONFLICT (namespace, app, tenant, owner, key)
      DO UPDATE SET revision = max(revision + 1, excluded.revision), updated_at = excluded.updated_at
      RETURNING revision`,
    )
    .get(
      COMMAND_SEQUENCE_NAMESPACE,
      key.appId,
      key.namespace[3],
      sequenceOwner(key.namespace),
      sequenceSettingKey(key.name, key.per),
      least,
      new Date().toISOString(),
    ) as { revision: unknown } | undefined;
  return sequenceNumber(row?.revision);
}

/** A handler's `nextNumber`, over the journal its command's transaction holds. */
export function handlerNextNumber(
  journal: CommandJournal,
  appId: string,
): (name: string, options?: { per?: string | number; start?: number; after?: number | null }) => Promise<number> {
  return async (name, options) => {
    const request = commandSequenceRequest(name, options);
    if (typeof journal.nextNumber !== 'function') throw new CommandSequenceUnavailable();
    return journal.nextNumber(appId, request.name, request.per, request.start);
  };
}
