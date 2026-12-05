/**
 * Heavy dialect-specific command journal implementations, lazy-loaded by
 * commandStores.ts on the first command transaction so read-only startup and
 * serve-core never parse SQLite, scopedTransaction, or command journal layouts.
 */
import type { DatabaseSync } from 'node:sqlite';
import { Refusal, type WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import type { PostgresTransactionVerifier } from '@mistriwork/engine/adapters/postgres.js';
import { isRuntimeRelation } from '@mistriwork/engine/adapters/postgresValues.js';
import type {
  PostgresStoreHost,
  PostgresTransactionJournal,
  SqliteStoreHost,
  SqliteTransactionJournal,
  StoreMeta,
  TriggerAcceptance,
} from '@mistriwork/engine/adapters/storeHost.js';
import { sameTables } from '@mistriwork/engine/adapters/scoped/scopedTransaction.js';
import type { SqliteScopeCatalog } from '@mistriwork/engine/adapters/scoped/sqliteScopeCatalog.js';
import { captureRowScope, type RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { isRuntimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { STORE_META_TABLE } from '@mistriwork/engine/adapters/storeMeta.js';
import {
  assertSqliteCommandJournal,
  captureCommandJournalMember,
  CommandTransactionFailure,
  createSqliteCommandJournal,
  JOURNAL_VERSION as SQLITE_JOURNAL_VERSION,
} from '../../adapters/commands/commandJournal.js';
import { COMMAND_JOURNAL_STORE_ID } from '../../adapters/commands/commandJournalSchema.js';
import type {
  CommandJournal,
  CommandJournalAppScope,
  CommandJournalPlatform,
  CommandJournalTenant,
  StoredCommandReceipt,
} from '../../adapters/commands/commandJournalTypes.js';
import {
  assertPostgresCommandJournal,
  createPostgresCommandJournal,
  JOURNAL_VERSION as POSTGRES_JOURNAL_VERSION,
  postgresCommandLookupAhead,
} from '../../adapters/commands/postgresCommandJournal.js';
import { capturePostgresCommandVerifier } from '../../adapters/commands/postgresCommandTransaction.js';
import {
  admitPostgresPublicPlacement,
  admitSqlitePublicPlacement,
  capturePublicPlacementAdmission,
  capturePublicPlacementOwner,
  capturePublicPlacementScope,
  publicPlacementRecords,
} from '../../adapters/commands/publicPlacementTransaction.js';
import {
  createPostgresPublicPlacementJournal,
  createSqlitePublicPlacementJournal,
  readSqlitePublicPlacementReceipt,
  recoverPostgresPublicPlacementReceipt,
} from '../../adapters/commands/publicPlacementJournal.js';
import { assertSqlitePublicPlacementJournal, pinPostgresPublicPlacementJournal } from '../../adapters/commands/publicPlacementSchema.js';
import type { PublicPlacementAdmission, PublicPlacementOwner, PublicPlacementRun } from '../../adapters/commands/publicPlacementTypes.js';

type Owner = CommandJournalTenant | CommandJournalPlatform | CommandJournalAppScope;
type CommandRun<T> = (records: WriteTransaction, journal: CommandJournal) => Promise<T>;
type ScopedCommandRun<T> = (records: WriteTransaction, journal: CommandJournal, catalog: DatabaseSchema) => Promise<T>;

interface NativeCommands {
  commandTransaction<T>(run: CommandRun<T>, events?: CommandJournalAppScope): Promise<T>;
  verifiedCommandTransaction<T>(verify: () => unknown, run: CommandRun<T>, events?: CommandJournalAppScope): Promise<T>;
  scopeCommandTransaction<T>(
    input: RowScope,
    run: ScopedCommandRun<T>,
    events?: CommandJournalAppScope,
    triggers?: TriggerAcceptance,
  ): Promise<T>;
  publicPlacementCommandTransaction<T>(input: RowScope, admission: PublicPlacementAdmission, run: PublicPlacementRun<T>): Promise<T>;
  publicPlacementReceipt(owner: PublicPlacementOwner, submission: string): Promise<StoredCommandReceipt | undefined>;
}

export interface SqliteCommands extends NativeCommands {
  scopeVerifiedCommandTransaction<T>(
    input: RowScope,
    verify: (db: DatabaseSync, catalog: SqliteScopeCatalog) => void,
    tenant: CommandJournalTenant | CommandJournalPlatform,
    run: ScopedCommandRun<T>,
    boundInput?: RowScope,
  ): Promise<T>;
}

export interface PostgresCommands extends NativeCommands {
  scopeVerifiedCommandTransaction<T>(
    input: RowScope,
    verify: PostgresTransactionVerifier,
    tenant: CommandJournalTenant | CommandJournalPlatform,
    run: ScopedCommandRun<T>,
    boundInput?: RowScope,
    options?: { readonly tenant?: string | null },
  ): Promise<T>;
}

const SQLITE_JOURNAL: StoreMeta = Object.freeze({
  name: 'command',
  table: STORE_META_TABLE,
  storeId: COMMAND_JOURNAL_STORE_ID,
  version: SQLITE_JOURNAL_VERSION,
});
const POSTGRES_JOURNAL: StoreMeta = Object.freeze({
  name: 'command',
  table: STORE_META_TABLE,
  storeId: COMMAND_JOURNAL_STORE_ID,
  version: POSTGRES_JOURNAL_VERSION,
});

function captureTriggerAcceptance(input: TriggerAcceptance, isRuntime: (table: string) => boolean): TriggerAcceptance {
  const named = new Map<string, ReadonlyMap<string, string | undefined>>();
  for (const [table, triggers] of input.named) {
    if (isRuntime(table)) throw new Refusal('Reserved resources are runtime-only.');
    named.set(table, new Map(triggers));
  }
  return Object.freeze({ named, ...(input.changed ? { changed: input.changed } : {}) });
}

const failure = (error: unknown, outcome: 'unknown' | 'not_applied') => new CommandTransactionFailure(error, outcome);

const sqliteCommandJournal = (owner?: Owner): SqliteTransactionJournal<CommandJournal> =>
  Object.freeze<SqliteTransactionJournal<CommandJournal>>({
    meta: SQLITE_JOURNAL,
    attest: assertSqliteCommandJournal,
    open: (db, operations, verified) => createSqliteCommandJournal(db, operations, owner, verified),
    failure,
  });

const postgresCommandJournal = (owner?: Owner): PostgresTransactionJournal<CommandJournal> =>
  Object.freeze<PostgresTransactionJournal<CommandJournal>>({
    meta: POSTGRES_JOURNAL,
    attest: assertPostgresCommandJournal,
    open: (client, operations) => createPostgresCommandJournal(client, operations, owner),
    failure,
    ahead: (receipt) => postgresCommandLookupAhead(owner, receipt),
  });

const sqlitePlacementJournal = (admission: PublicPlacementAdmission): SqliteTransactionJournal<CommandJournal> =>
  Object.freeze<SqliteTransactionJournal<CommandJournal>>({
    attest: assertSqlitePublicPlacementJournal,
    admit: (db, catalog, scope) => admitSqlitePublicPlacement(db, catalog, scope, admission),
    fixedRecords: publicPlacementRecords,
    open: (db, operations) => createSqlitePublicPlacementJournal(db, operations, admission),
    failure,
  });

const postgresPlacementJournal = (admission: PublicPlacementAdmission): PostgresTransactionJournal<CommandJournal> =>
  Object.freeze<PostgresTransactionJournal<CommandJournal>>({
    attest: pinPostgresPublicPlacementJournal,
    admit: (client, catalog, scope) => admitPostgresPublicPlacement(client, catalog, scope, admission),
    fixedRecords: publicPlacementRecords,
    open: (client, operations) => createPostgresPublicPlacementJournal(client, operations, admission),
    failure,
  });

export function sqliteCommandsImpl(host: SqliteStoreHost): SqliteCommands {
  return {
    commandTransaction: (run, events) => host.journalTransaction(sqliteCommandJournal(events), run),
    verifiedCommandTransaction: (verify, run, events) =>
      host.journalTransaction(sqliteCommandJournal(events), run, { ordinaryVerify: verify }),
    scopeCommandTransaction: async (input, run, events, triggers) => {
      const scope = captureRowScope(input);
      if (Object.keys(scope).some(isRuntimeTable)) throw new Refusal('Reserved resources are runtime-only.');
      if (host.closed()) throw new Refusal('This adapter is closed.');
      return host.journalTransaction(sqliteCommandJournal(events), (records, journal, catalog) => run(records, journal, catalog!), {
        scope,
        ...(triggers ? { triggers: captureTriggerAcceptance(triggers, isRuntimeTable) } : {}),
      });
    },
    publicPlacementCommandTransaction: async (input, inputAdmission, run) => {
      const scope = capturePublicPlacementScope(input),
        admission = capturePublicPlacementAdmission(inputAdmission);
      if (host.closed() || typeof run !== 'function' || Object.keys(scope).some(isRuntimeTable))
        throw new Refusal('Public placement is unavailable.');
      return host.journalTransaction(sqlitePlacementJournal(admission), (records, journal, catalog) => run(records, journal, catalog!), {
        scope,
      });
    },
    publicPlacementReceipt: async (owner, submission) => {
      if (host.closed()) throw new Refusal('This adapter is closed.');
      host.assertWriteIdentity();
      return readSqlitePublicPlacementReceipt(host.file(), owner, submission, () => host.assertWriteIdentity());
    },
    scopeVerifiedCommandTransaction: async (input, verify, tenant, run, boundInput) => {
      const scope = captureRowScope(input),
        owner = captureCommandJournalMember(tenant),
        bound = boundInput === undefined ? undefined : captureRowScope(boundInput);
      if (
        typeof verify !== 'function' ||
        typeof run !== 'function' ||
        !owner ||
        host.closed() ||
        Object.keys(scope).some(isRuntimeTable) ||
        (bound !== undefined && !sameTables(scope, bound))
      )
        throw new Refusal('This verified command transaction is unavailable.');
      return host.journalTransaction(sqliteCommandJournal(owner), (records, journal, catalog) => run(records, journal, catalog!), {
        scope,
        verify,
        bound,
      });
    },
  };
}

export function postgresCommandsImpl(host: PostgresStoreHost): PostgresCommands {
  return {
    commandTransaction: (run, events) => host.journalTransaction(postgresCommandJournal(events), run),
    verifiedCommandTransaction: async (verify, run, events) => {
      if (!host.verifiedSource()) throw new Refusal('This verified command transaction is unavailable.');
      return host.journalTransaction(postgresCommandJournal(events), run, { ordinaryVerify: capturePostgresCommandVerifier(verify) });
    },
    scopeCommandTransaction: async (input, run, events, triggers) => {
      const scope = captureRowScope(input);
      if (Object.keys(scope).some(isRuntimeRelation)) throw new Refusal('Reserved resources are runtime-only.');
      return host.journalTransaction(postgresCommandJournal(events), (records, journal, catalog) => run(records, journal, catalog!), {
        scope,
        ...(triggers ? { triggers: captureTriggerAcceptance(triggers, isRuntimeRelation) } : {}),
      });
    },
    publicPlacementCommandTransaction: async (input, inputAdmission, run) => {
      const scope = capturePublicPlacementScope(input),
        admission = capturePublicPlacementAdmission(inputAdmission);
      if (typeof run !== 'function' || Object.keys(scope).some(isRuntimeRelation)) throw new Refusal('Public placement is unavailable.');
      return host.journalTransaction(postgresPlacementJournal(admission), (records, journal, catalog) => run(records, journal, catalog!), {
        scope,
      });
    },
    publicPlacementReceipt: async (input, submission) => {
      const owner = capturePublicPlacementOwner(input);
      return host.readSnapshot((snapshot) => recoverPostgresPublicPlacementReceipt(snapshot.client, owner, submission));
    },
    scopeVerifiedCommandTransaction: async (input, verify, tenant, run, boundInput, options = {}) => {
      const scope = captureRowScope(input),
        owner = captureCommandJournalMember(tenant),
        bound = boundInput === undefined ? undefined : captureRowScope(boundInput);
      if (
        typeof verify !== 'function' ||
        typeof run !== 'function' ||
        !owner ||
        Object.keys(scope).some(isRuntimeRelation) ||
        (bound !== undefined && !sameTables(scope, bound))
      )
        throw new Refusal('This verified command transaction is unavailable.');
      return host.journalTransaction(postgresCommandJournal(owner), (records, journal, catalog) => run(records, journal, catalog!), {
        scope,
        verify,
        bound,
        ...(options.tenant !== undefined ? { tenant: options.tenant } : {}),
      });
    },
  };
}
