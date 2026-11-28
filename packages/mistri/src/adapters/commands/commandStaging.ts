/**
 * Files held for a command: what a form's `field.files` or `field.signature`
 * sends as it is picked, kept until the command runs (server/commands/
 * stagedFiles.ts). A row is one file, its bytes and what it was held for —
 * the App, the journal's namespace (a tenant's files are its own), the
 * person who sent it, the command and the field — under the hash of its id:
 * the id itself is the sender's alone, never kept, so a row read out of the
 * database names nothing a request could use.
 *
 * Taken in the command's own transaction: the rows are deleted as the handler
 * is handed their files, so a command refused or rolled back takes none and
 * they stay held for the next try, and a command that commits leaves nothing
 * to take again. A row past its time is never taken, and the daily retention
 * job deletes it (the prune rule below).
 *
 * Added with the command journal (`mistri migrate stores up`, or the
 * journal's own explicit migration), never on startup, and attested before
 * each use: a missing or foreign layout refuses the request.
 */
import type { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { APP_BLOB_TABLE, ensureSqliteAppBlobTable, sqliteAppBlobTableReady } from '@mistriwork/engine/adapters/appBlob.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { ensureSqliteStoreMeta, sqliteStoreMetaReady, sqliteStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import { registerPrune } from '../retention/pruner.js';

export const COMMAND_STAGED_STORE_ID = 'command-staging';
export const COMMAND_STAGED_KIND = 'command_staged';
export const COMMAND_STAGED_TABLE = APP_BLOB_TABLE;
export const COMMAND_STAGED_VERSION = 1;

/* Rows past their time, every day, whatever the App keeps of anything else: a held file is never history. */
registerPrune({
  id: 'staged-files',
  window: 'expired',
  table: APP_BLOB_TABLE,
  time: 'expires_at',
  clock: 'iso-text',
  where: () => `kind = '${COMMAND_STAGED_KIND}' AND expires_at IS NOT NULL`,
});

export class CommandStagingUnavailable extends Refusal {
  constructor(
    message = 'The store of files held for commands is missing or is not the layout this version expects. It is made with the ' +
      'command journal; a foreign layout is refused, not altered.',
  ) {
    super(message);
    this.name = 'CommandStagingUnavailable';
  }
}

/** The sender holds as many files, or as many bytes, as they may: nothing more is held until some are used or expire. */
export class StagedFilesFull extends Refusal {
  constructor(readonly shared = false) {
    super(shared ? 'Too many files are held for this form just now.' : 'Too many files are held for you just now.');
    this.name = 'StagedFilesFull';
  }
}

/** A held file a command was sent that it may not take: none by that id, another person's, another field's, or expired. */
export class StagedFileRefused extends Refusal {
  constructor(readonly field: string) {
    super('A file sent with this command is not held for it.');
    this.name = 'StagedFileRefused';
  }
}

/** Where a held file is kept: the App and the journal's namespace (store, source, realm, tenant). */
export type StagedNamespace = readonly [string, string, 'tenant' | 'platform', string];

/** A file to hold, as the server checked it. */
export interface StagedFileRow {
  /** The SHA-256 of its id, hex. */
  readonly idHash: string;
  /** `actor:<id>` signed in; `visitor:<hash>` on a public form, from the visitor's own cookie. */
  readonly owner: string;
  readonly command: string;
  readonly field: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly data: Uint8Array;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

/** How much one sender may hold at once, and, on a public form, every visitor together. */
export interface StagedLimits {
  readonly files: number;
  readonly bytes: number;
  /** Every owner under this prefix together (`visitor:`), in this App: a public form's whole share. */
  readonly shared?: Readonly<{ prefix: string; bytes: number }>;
}

/** What a command takes: these hashes, held for this owner, command and field, unexpired at `now`. */
export interface StagedTake {
  readonly owner: string;
  readonly command: string;
  readonly field: string;
  readonly hashes: readonly string[];
  readonly now: number;
}

/** A taken file, in the order its id was sent. */
export interface TakenFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly data: Uint8Array;
}

const HASH = /^[0-9a-f]{64}$/;
const OWNER = /^(?:actor|visitor):[^\0]{1,200}$/;
const WORD = /^[A-Za-z][\w.-]{0,63}$/;
/* A held file is its field's by the field's path in the declaration: `photos`, `address.photo`, a repeating group's
   `attachments[].file` (shared/commandInput.ts heldFileFields); groups nest two deep, so three names at most. */
const FIELD_PATH = /^(?=.{1,200}$)[A-Za-z_]\w*(?:(?:\[\])?\.[A-Za-z_]\w*){0,2}$/;

/** The row as the store may keep it: every column inside its bounds, or nothing is written. */
export function checkStagedRow(row: StagedFileRow): void {
  if (
    !HASH.test(row.idHash) ||
    !OWNER.test(row.owner) ||
    !WORD.test(row.command) ||
    !FIELD_PATH.test(row.field) ||
    typeof row.name !== 'string' ||
    !row.name ||
    row.name.length > 255 ||
    typeof row.type !== 'string' ||
    !row.type ||
    row.type.length > 127 ||
    !(row.data instanceof Uint8Array) ||
    row.size !== row.data.byteLength ||
    !Number.isSafeInteger(row.expiresAt)
  )
    throw new Refusal('A held file was malformed.');
}

/** The take as the store may run it. */
export function checkStagedTake(take: StagedTake): void {
  if (
    !OWNER.test(take.owner) ||
    !WORD.test(take.command) ||
    !FIELD_PATH.test(take.field) ||
    !Array.isArray(take.hashes) ||
    !take.hashes.length ||
    take.hashes.length > 20 ||
    take.hashes.some((hash) => typeof hash !== 'string' || !HASH.test(hash)) ||
    new Set(take.hashes).size !== take.hashes.length ||
    !Number.isSafeInteger(take.now)
  )
    throw new StagedFileRefused(typeof take.field === 'string' ? take.field : '');
}

/** JSON metadata stored in `app_blob.meta_json` for a staged command file. */
export function stagedMetaJson(namespace: StagedNamespace, row: StagedFileRow): string {
  return JSON.stringify({
    store_id: namespace[0],
    source_id: namespace[1],
    realm: namespace[2],
    owner: row.owner,
    command_id: row.command,
    field: row.field,
    name: row.name,
    size: row.size,
  });
}

/* ---------- SQLite ---------- */

/** Shared `store_meta` and `app_blob` tables, and the staging store's version row. */
function assertSqliteCommandStaging(db: DatabaseSync): void {
  const meta = sqliteStoreMetaReady(db, COMMAND_STAGED_STORE_ID, COMMAND_STAGED_VERSION);
  if (!meta || meta.bindingJson !== null || meta.immutable || !sqliteAppBlobTableReady(db)) {
    throw new CommandStagingUnavailable(
      layoutRefusal('The store of files held for commands', sqliteStoreMetaVersion(db, COMMAND_STAGED_STORE_ID), COMMAND_STAGED_VERSION),
    );
  }
}

/** Inside the journal migration's transaction: create the store where it is missing, then attest it. */
export function provisionSqliteCommandStaging(db: DatabaseSync): boolean {
  let created = false;
  try {
    created = ensureSqliteStoreMeta(db, COMMAND_STAGED_STORE_ID, COMMAND_STAGED_VERSION).created;
    ensureSqliteAppBlobTable(db);
  } catch {
    throw new CommandStagingUnavailable(
      layoutRefusal('The store of files held for commands', sqliteStoreMetaVersion(db, COMMAND_STAGED_STORE_ID), COMMAND_STAGED_VERSION),
    );
  }
  assertSqliteCommandStaging(db);
  return created;
}

/**
 * How many lapsed files, anyone's, each new one clears. The retention job removes them daily, but an App that keeps
 * everything forever runs none, and a visitor who never came back would leave theirs: a store that only takes files
 * as it sweeps them never grows past what is held, whatever the App's retention.
 */
export const STAGED_SWEEP = 32;

/* Whose count it is: the place's own store (an App's, or a tenant's, or the platform's), so one tenant's visitors never
   spend another's share, and a flood of files into one place leaves the others' room alone. */
const PLACE = `tenant = ? AND json_extract(meta_json, '$.store_id') = ? AND json_extract(meta_json, '$.source_id') = ? AND json_extract(meta_json, '$.realm') = ?`;

/** Holds one file, in the caller's open transaction, unless its sender (or, on a public form, every visitor) holds enough already. */
export function stageSqliteFile(
  db: DatabaseSync,
  appId: string,
  namespace: StagedNamespace,
  row: StagedFileRow,
  most: StagedLimits,
  now: number,
): void {
  if (!db.isTransaction) throw new CommandStagingUnavailable();
  assertSqliteCommandStaging(db);
  checkStagedRow(row);
  const table = `main."${APP_BLOB_TABLE}"`;
  const [storeId, sourceId, realm, tenantId] = namespace;
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(row.expiresAt).toISOString();
  // What this sender let lapse goes first, so it never counts against them; and a few of anyone's (sweepStaged).
  db.prepare(`DELETE FROM ${table} WHERE kind = ? AND app = ? AND json_extract(meta_json, '$.owner') = ? AND expires_at <= ?`).run(
    COMMAND_STAGED_KIND,
    appId,
    row.owner,
    nowIso,
  );
  db.prepare(
    `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE kind = ? AND app = ? AND expires_at <= ? LIMIT ${STAGED_SWEEP})`,
  ).run(COMMAND_STAGED_KIND, appId, nowIso);
  const held = db
    .prepare(
      `SELECT count(*) AS files, coalesce(sum(length(bytes)), 0) AS bytes FROM ${table} WHERE kind = ? AND app = ? AND ${PLACE} AND json_extract(meta_json, '$.owner') = ? AND expires_at > ?`,
    )
    .get(COMMAND_STAGED_KIND, appId, tenantId, storeId, sourceId, realm, row.owner, nowIso) as { files: number; bytes: number };
  if (Number(held.files) + 1 > most.files || Number(held.bytes) + row.size > most.bytes) throw new StagedFilesFull();
  if (most.shared) {
    const all = db
      .prepare(
        `SELECT coalesce(sum(length(bytes)), 0) AS bytes FROM ${table} WHERE kind = ? AND app = ? AND ${PLACE} AND substr(json_extract(meta_json, '$.owner'), 1, ?) = ? AND expires_at > ?`,
      )
      .get(COMMAND_STAGED_KIND, appId, tenantId, storeId, sourceId, realm, most.shared.prefix.length, most.shared.prefix, nowIso) as {
      bytes: number;
    };
    if (Number(all.bytes) + row.size > most.shared.bytes) throw new StagedFilesFull(true);
  }
  db.prepare(
    `INSERT INTO ${table} (kind, app, tenant, id, content_type, bytes, meta_json, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(COMMAND_STAGED_KIND, appId, tenantId, row.idHash, row.type, row.data, stagedMetaJson(namespace, row), nowIso, expiresIso);
}

/** Takes the files, in the caller's open transaction: every one, deleted as it is read, or none and refused. */
export function takeSqliteStaged(db: DatabaseSync, appId: string, namespace: StagedNamespace, take: StagedTake): TakenFile[] {
  if (!db.isTransaction) throw new CommandStagingUnavailable();
  assertSqliteCommandStaging(db);
  checkStagedTake(take);
  const [storeId, sourceId, realm, tenantId] = namespace;
  const nowIso = new Date(take.now).toISOString();
  const statement = db.prepare(`DELETE FROM main."${APP_BLOB_TABLE}"
    WHERE kind = ? AND app = ? AND tenant = ? AND id = ?
      AND json_extract(meta_json, '$.store_id') = ? AND json_extract(meta_json, '$.source_id') = ? AND json_extract(meta_json, '$.realm') = ?
      AND json_extract(meta_json, '$.owner') = ? AND json_extract(meta_json, '$.command_id') = ? AND json_extract(meta_json, '$.field') = ?
      AND expires_at > ?
    RETURNING content_type, bytes, meta_json`);
  return take.hashes.map((hash) => {
    const row = statement.get(
      COMMAND_STAGED_KIND,
      appId,
      tenantId,
      hash,
      storeId,
      sourceId,
      realm,
      take.owner,
      take.command,
      take.field,
      nowIso,
    ) as { content_type: string; bytes: Uint8Array; meta_json: string } | undefined;
    // The transaction rolls back with the refusal, so a file taken before this one is held again.
    if (!row) throw new StagedFileRefused(take.field);
    const meta = JSON.parse(row.meta_json) as { name: string; size: number };
    return { name: meta.name, type: row.content_type, size: Number(meta.size), data: new Uint8Array(row.bytes) };
  });
}
