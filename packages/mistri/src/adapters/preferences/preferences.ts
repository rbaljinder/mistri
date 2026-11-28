/**
 * An App's per-person preferences, the engine-neutral half of their store: one row per person, scope and key, its
 * value a short text and a revision that moves with every change. Generic on purpose: the first key is the App-wide
 * pick (`choose.<name>`, appPreferences.ts), and a later per-person setting lands here without a layout of its own.
 *
 * Kept in reserved `__mistri_preference_*` tables beside the App's records, provisioned once by maintenance and
 * attested when it is opened. Unlike a store an App declares and cannot serve without, a database that holds none is
 * not refused: the picks stay in the browser, as they did before the store existed. `scope` is the tenant of a tenant
 * App and '' elsewhere, so a person's pick in one tenant is never read in another.
 */
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { APP_SETTING_TABLE } from '@mistriwork/engine/adapters/appSetting.js';

export const PREFERENCES_STORE_ID = 'preferences';
export const PREFERENCES_VERSION = 1;
const PREFERENCES_NAMESPACE = 'preference';
export const PREFERENCES_TABLES = Object.freeze({
  setting: APP_SETTING_TABLE,
});

/** Bounds, the same on every engine: a key and its value are words, never a document. */
export const PREFERENCES_LIMITS = Object.freeze({
  app: 128,
  subject: 1024,
  scope: 128,
  key: 128,
  value: 128,
});

export class PreferencesUnavailable extends Refusal {
  constructor(message = 'The preferences store is unavailable or not this version.') {
    super(message);
    this.name = 'PreferencesUnavailable';
  }
}

/** Whose preferences: the App, the signed-in account, and the tenant ('' outside a tenant App). */
interface PreferenceOwner {
  readonly app: string;
  readonly subject: string;
  readonly scope: string;
}

export type Row = Record<string, unknown>;
export interface Db {
  all(sql: string, ...params: unknown[]): Promise<Row[]>;
  run(sql: string, ...params: unknown[]): Promise<number>;
}
/** One transaction over an attested store; the engine's file says what that means. */
export type Transaction = <T>(work: (db: Db) => Promise<T>) => Promise<T>;

export interface PreferencesStore {
  /** Every key this person holds in this scope, by key. */
  read(owner: PreferenceOwner): Promise<Record<string, string>>;
  /** One key set, or cleared (null); the revision it is now at. Clearing a key never held changes nothing. */
  set(owner: PreferenceOwner, key: string, value: string | null): Promise<number>;
  close(): Promise<void>;
}

const bytes = (value: string) => Buffer.byteLength(value, 'utf8');
const KEY = /^[a-z][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

function text(value: unknown, limit: number, what: string, empty = false): asserts value is string {
  if (typeof value !== 'string' || (!empty && !value) || bytes(value) > limit || /[\p{Cc}\p{Cs}]/u.test(value))
    throw new Refusal(`Preferences: ${what} is not valid.`);
}

function assertOwner(owner: unknown): asserts owner is PreferenceOwner {
  const value = owner as PreferenceOwner;
  if (!value || typeof value !== 'object') throw new Refusal('Preferences: a person is named by App, account and scope.');
  text(value.app, PREFERENCES_LIMITS.app, 'the App');
  text(value.subject, PREFERENCES_LIMITS.subject, 'the account');
  text(value.scope, PREFERENCES_LIMITS.scope, 'the scope', true);
}

function assertKey(key: unknown): asserts key is string {
  text(key, PREFERENCES_LIMITS.key, 'the key');
  if (!KEY.test(key)) throw new Refusal('Preferences: the key is not valid.');
}

/** The store over a driver: the SQL is the same on every engine, `t` qualifying a table. */
export function createPreferencesStore(
  transaction: Transaction,
  t: (name: string) => string,
  close: () => Promise<void>,
  read: Transaction = transaction,
): PreferencesStore {
  const table = t(APP_SETTING_TABLE);
  return {
    async read(owner) {
      assertOwner(owner);
      const rows = await read((db) =>
        db.all(
          `SELECT key, value_json FROM ${table} WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ?`,
          PREFERENCES_NAMESPACE,
          owner.app,
          owner.scope,
          owner.subject,
        ),
      );
      return Object.fromEntries(rows.map((row) => [String(row.key), String(JSON.parse(String(row.value_json)))]));
    },
    async set(owner, key, next) {
      assertOwner(owner);
      assertKey(key);
      if (next !== null) text(next, PREFERENCES_LIMITS.value, 'the value');
      return transaction(async (db) => {
        const held = await db.all(
          `SELECT revision FROM ${table} WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ? AND key = ?`,
          PREFERENCES_NAMESPACE,
          owner.app,
          owner.scope,
          owner.subject,
          key,
        );
        const revision = held.length ? Number(held[0].revision) : 0;
        if (next === null) {
          if (held.length)
            await db.run(
              `DELETE FROM ${table} WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ? AND key = ?`,
              PREFERENCES_NAMESPACE,
              owner.app,
              owner.scope,
              owner.subject,
              key,
            );
          return revision;
        }
        const now = new Date().toISOString();
        const encoded = JSON.stringify(next);
        if (held.length)
          await db.run(
            `UPDATE ${table} SET value_json = ?, revision = ?, updated_at = ? WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ? AND key = ?`,
            encoded,
            revision + 1,
            now,
            PREFERENCES_NAMESPACE,
            owner.app,
            owner.scope,
            owner.subject,
            key,
          );
        else
          await db.run(
            `INSERT INTO ${table} (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
            PREFERENCES_NAMESPACE,
            owner.app,
            owner.scope,
            owner.subject,
            key,
            encoded,
            now,
          );
        return revision + 1;
      });
    },
    close,
  };
}
