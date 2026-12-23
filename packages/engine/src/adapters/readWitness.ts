/**
 * What an answer was made from, so it can be kept until that changes.
 *
 * A read's rows are kept by the adapter that read them (sqliteKeptReads.ts,
 * postgresKeptReads.ts), which knows what they are true of: one state of one
 * database. An answer made of several reads is true while every one of them
 * is, so a piece of work run under `witnessed` (keptAnswers.ts) is told, by each read as it
 * runs, which state it saw — or that nobody can say, which spoils the whole.
 *
 * Silence is not consent: an adapter that does not say what it reads leaves
 * no word here, so a caller must know that every adapter it reads through
 * does (`Adapter.saysItsReads`) before it believes one.
 *
 * A leaf: the PostgreSQL pool speaks through it, and a start loads the pool
 * for `--help` (test/cli-startup.test.ts), so what listens is elsewhere.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** One database's reads, and whether the state one of them saw is the state it is in now. */
export interface ReadOwner {
  /** `state` is what this owner told a witness. Looked at now, never remembered. */
  stillStands(state: object): boolean | Promise<boolean>;
}

/** What a piece of work read: the state of each database, and how finely it read the clock (0 not, 1 by the day). */
export interface Testimony {
  readonly states: ReadonlyMap<ReadOwner, object>;
  readonly clock: 0 | 1;
}

export interface Witness {
  readonly states: Map<ReadOwner, object>;
  clock: 0 | 1 | 2;
  spoiled: boolean;
}

/** The work being watched; set by `witnessed` alone (server/http/keptAnswers.ts). */
export const witnesses = new AsyncLocalStorage<Witness>();

/** Whether anything would hear what a read says of itself; asked before a read pays to find out. */
export const isWitnessed = (): boolean => witnesses.getStore()?.spoiled === false;

/** This read's rows are `owner`'s at `state`. Two reads of one database at two states are no one answer. */
export function sayRead(owner: ReadOwner, state: object): void {
  const witness = witnesses.getStore();
  if (!witness) return;
  const said = witness.states.get(owner);
  if (said === undefined) witness.states.set(owner, state);
  else if (said !== state) witness.spoiled = true;
}

/** This work took something no state speaks for: the reader, a moment, a read of its own kind. */
export function sayUnkept(): void {
  const witness = witnesses.getStore();
  if (witness) witness.spoiled = true;
}

/** `work` run where nothing listens: for a transaction whose owner says itself what each read on it saw. */
export const unwitnessed = <T>(work: () => T): T => witnesses.exit(work);

/** What was kept was made from all of this: for work that uses it, as if it had made it. */
export function sayAll({ states, clock }: Testimony): void {
  const witness = witnesses.getStore();
  if (!witness) return;
  for (const [owner, state] of states) sayRead(owner, state);
  if (clock > witness.clock) witness.clock = clock;
}
