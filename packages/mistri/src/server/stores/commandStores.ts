/**
 * The command journal and a public placement's, made over the StoreHost a
 * dialect adapter lends (../storeHost.ts). The heavy dialect journal modules
 * live in commandStoresImpl.ts and load lazily on the first command transaction
 * so read-only startup never parses SQLite, scopedTransaction, or journal DDL.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { PostgresAdapter } from '@mistriwork/engine/adapters/postgres.js';
import type { SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { storeHostOf, writeViewOf, type PostgresStoreHost, type SqliteStoreHost } from '@mistriwork/engine/adapters/storeHost.js';
import { captureRowScope } from '@mistriwork/engine/shared/rowScope.js';
import type { PostgresCommands, SqliteCommands } from './commandStoresImpl.js';

let implPromise: Promise<typeof import('./commandStoresImpl.js')> | undefined;
const loadImpl = () => (implPromise ??= import('./commandStoresImpl.js'));

function lazySqliteCommands(host: SqliteStoreHost): SqliteCommands {
  let resolved: Promise<SqliteCommands> | undefined;
  const target = () => (resolved ??= loadImpl().then((m) => m.sqliteCommandsImpl(host)));
  return {
    commandTransaction: async (run, events) => (await target()).commandTransaction(run, events),
    verifiedCommandTransaction: async (verify, run, events) => (await target()).verifiedCommandTransaction(verify, run, events),
    scopeCommandTransaction: async (input, run, events, triggers) => {
      const scope = captureRowScope(input);
      return (await target()).scopeCommandTransaction(scope, run, events, triggers);
    },
    publicPlacementCommandTransaction: async (input, admission, run) =>
      (await target()).publicPlacementCommandTransaction(input, admission, run),
    publicPlacementReceipt: async (owner, submission) => (await target()).publicPlacementReceipt(owner, submission),
    scopeVerifiedCommandTransaction: async (input, verify, tenant, run, boundInput) => {
      const scope = captureRowScope(input);
      const bound = boundInput === undefined ? undefined : captureRowScope(boundInput);
      return (await target()).scopeVerifiedCommandTransaction(scope, verify, tenant, run, bound);
    },
  };
}

function lazyPostgresCommands(host: PostgresStoreHost): PostgresCommands {
  let resolved: Promise<PostgresCommands> | undefined;
  const target = () => (resolved ??= loadImpl().then((m) => m.postgresCommandsImpl(host)));
  return {
    commandTransaction: async (run, events) => (await target()).commandTransaction(run, events),
    verifiedCommandTransaction: async (verify, run, events) => (await target()).verifiedCommandTransaction(verify, run, events),
    scopeCommandTransaction: async (input, run, events, triggers) => {
      const scope = captureRowScope(input);
      return (await target()).scopeCommandTransaction(scope, run, events, triggers);
    },
    publicPlacementCommandTransaction: async (input, admission, run) =>
      (await target()).publicPlacementCommandTransaction(input, admission, run),
    publicPlacementReceipt: async (owner, submission) => (await target()).publicPlacementReceipt(owner, submission),
    scopeVerifiedCommandTransaction: async (input, verify, tenant, run, boundInput, options) => {
      const scope = captureRowScope(input);
      const bound = boundInput === undefined ? undefined : captureRowScope(boundInput);
      return (await target()).scopeVerifiedCommandTransaction(scope, verify, tenant, run, bound, options);
    },
  };
}

const made = new WeakMap<object, SqliteCommands | PostgresCommands>();

/** A constructed SQLite or PostgreSQL adapter's journal capabilities; undefined for anything else (a facade or a proxy lends no host). */
export function nativeCommandsOf(adapter: SqliteAdapter): SqliteCommands;
export function nativeCommandsOf(adapter: PostgresAdapter): PostgresCommands;
export function nativeCommandsOf(adapter: unknown): SqliteCommands | PostgresCommands | undefined;
export function nativeCommandsOf(adapter: unknown): SqliteCommands | PostgresCommands | undefined {
  const host = storeHostOf(adapter);
  if (!host) return undefined;
  let commands = made.get(adapter as object);
  if (!commands) {
    commands = Object.freeze(host.dialect === 'postgres' ? lazyPostgresCommands(host) : lazySqliteCommands(host));
    made.set(adapter as object, commands);
  }
  return commands;
}

/** What a source answers for commands: the Adapter's command members. */
type CommandSource = Pick<
  Adapter,
  'commandTransaction' | 'scopeCommandTransaction' | 'publicPlacementCommandTransaction' | 'publicPlacementReceipt'
>;
const SOURCE_MEMBERS = [
  'commandTransaction',
  'scopeCommandTransaction',
  'publicPlacementCommandTransaction',
  'publicPlacementReceipt',
] as const;

/* A wrapper that narrowed an adapter's writes (writeViewOf) answers the
   ordinary and scoped journal of the adapter it wraps, its work handed the
   narrowed records and catalog — what the wrapper's own members did when
   the adapter carried the journal. Placement is not forwarded: it never was. */
function viewedCommandsOf(source: object): CommandSource | undefined {
  const view = writeViewOf(source);
  if (!view) return undefined;
  const under = commandsOf(view.over);
  const ordinary = under.commandTransaction,
    scoped = under.scopeCommandTransaction;
  return Object.freeze({
    ...(ordinary
      ? {
          commandTransaction: ((run, events) =>
            ordinary.call(under, (records, journal) => run(view.records(records), journal), events)) as Adapter['commandTransaction'],
        }
      : {}),
    ...(scoped
      ? {
          scopeCommandTransaction: ((scope, run, events, triggers) =>
            scoped.call(
              under,
              scope,
              (records, journal, catalog) => run(view.records(records), journal, view.catalog(catalog)),
              events,
              triggers,
            )) as Adapter['scopeCommandTransaction'],
        }
      : {}),
  });
}

/**
 * Where a source's commands are asked: a dialect adapter's own journal, or
 * the source itself when it is not one — an App's or a tenant's facade
 * answers the same calls, over the adapter it wraps. A source that keeps no
 * journal (an HTTP source) answers none of them.
 *
 * A member set on the adapter object itself still answers in place of its
 * journal's, read when asked, as a method on the class was: what code that
 * wraps or withdraws an adapter's command capability does keeps working.
 * The owner-only verified variants never read the adapter object.
 */
export function commandsOf(adapter: SqliteAdapter): SqliteCommands;
export function commandsOf(adapter: PostgresAdapter): PostgresCommands;
export function commandsOf(source: object): CommandSource;
export function commandsOf(source: object): CommandSource {
  const native = nativeCommandsOf(source) ?? viewedCommandsOf(source);
  if (!native) return source as CommandSource;
  if (!SOURCE_MEMBERS.some((name) => name in source)) return native;
  const view: Record<string, unknown> = { ...native };
  for (const name of SOURCE_MEMBERS) {
    if (!(name in source)) continue;
    const member: unknown = Reflect.get(source, name);
    view[name] = typeof member === 'function' ? member.bind(source) : member;
  }
  return Object.freeze(view) as CommandSource;
}
