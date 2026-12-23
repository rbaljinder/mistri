/**
 * What a read route answered, kept until something it was made from changes.
 *
 * The rows of a read are kept by its adapter (sqliteKeptReads.ts,
 * postgresKeptReads.ts), and a dashboard asked again still parsed its text,
 * compiled its statements, found each row set and shaped, copied and wrote
 * out every one: over half of what the page cost a server whose data had not
 * moved. This keeps the finished answer instead.
 *
 * An answer must never reach a person it was not made for, so what it was
 * made from is known rather than assumed:
 *
 * - The reader. An answer is kept under the two objects it was read through
 *   (`AnswerScope.owners`): the grant and the catalog the server itself hands
 *   to everyone it serves alike, by identity. A source says them only where
 *   its reader is made of nothing else (the App framework's source.ts): an
 *   App with a row policy, a scope per person, a read audit or a person's own
 *   token has no scope and keeps nothing.
 * - The person. `me` is asked for only by text that says it, and an answer
 *   that asked is not kept.
 * - The data. Every read says which state of its database it saw
 *   (readWitness.ts), and all of them are looked at again before the answer
 *   is given: one commit to any of them and it is worked out anew.
 * - The clock. Text that read the day is kept for that day, in the zone it
 *   was read in; text that read the instant is not kept.
 *
 * Anything that cannot say one of these spoils the answer's keeping, never
 * the answer. Only a success is kept: a read that failed is asked again.
 *
 * It is worked out twice before it is kept, as rows are, so a question
 * nobody repeats costs a key.
 */
import type { ServerResponse } from 'node:http';
import { sayAll, sayUnkept, witnesses, type Testimony, type Witness } from '../../adapters/readWitness.js';
import { onRead } from '../../shared/query.js';
import { fixedJson } from './keptJson.js';

/* A date phrase or a folded constant says how finely it read the clock (query.ts noteRead), and whether it read the person. */
onRead((clock, reader) => {
  const witness = witnesses.getStore();
  if (!witness) return;
  if (clock > witness.clock) witness.clock = clock;
  if (reader) witness.spoiled = true;
});

/** `work`'s value, and what it was made from; no testimony where that cannot be told, or where it read nothing. */
export async function witnessed<T>(work: () => Promise<T>): Promise<{ value: T; from?: Testimony }> {
  const witness: Witness = { states: new Map(), clock: 0, spoiled: false };
  const value = await witnesses.run(witness, work);
  const { states, clock, spoiled } = witness;
  if (spoiled || clock === 2) {
    // Work around this one took what it took.
    sayUnkept();
    return { value };
  }
  if (!states.size) return { value };
  const from: Testimony = { states, clock };
  sayAll(from);
  return { value, from };
}

/** What an answer's reader is made of, where the server serves the same one to more than one request. */
export interface AnswerScope {
  /** The objects a reader is made of, by identity: replaced whenever what they say changes, and holding no person. */
  readonly owners: readonly object[];
  /** What else shapes an answer: the reader's roles, zone and locale. */
  readonly said: readonly string[];
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}
interface Kept {
  readonly answer?: Answer;
  readonly headers?: ReadonlyArray<readonly [string, string]>;
  readonly from?: Testimony;
  readonly day?: string;
  readonly weight: number;
}

const ENTRIES = 1024;
const WEIGHT_EACH = 256 * 1024;
const WEIGHT_ALL = 16 * 1024 * 1024;

/* A number an object keeps for its life and no other ever has, so a key can say it without holding it. */
const numbers = new WeakMap<object, number>();
let numbered = 0;
const numberOf = (owner: object): number => {
  let number = numbers.get(owner);
  if (number === undefined) numbers.set(owner, (number = ++numbered));
  return number;
};

const kept = new Map<string, Kept>();
let weight = 0;

function forget(key: string): void {
  const entry = kept.get(key);
  if (!entry) return;
  kept.delete(key);
  weight -= entry.weight;
}

function keep(key: string, entry: Kept): void {
  forget(key);
  kept.set(key, entry);
  weight += entry.weight;
  while (kept.size > ENTRIES || weight > WEIGHT_ALL) forget(kept.keys().next().value!);
}

/* The day as a date phrase reads it (query.ts dayKey): the fields of the App's own now. */
const dayOf = (now: Date): string => `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;

/** Whether an answer says anything went wrong, in itself or in one item of a batch. */
function failed(answer: Answer): boolean {
  if (answer.status !== 200 || answer.body === null || typeof answer.body !== 'object') return true;
  const { error, errors, results } = answer.body as { error?: unknown; errors?: unknown; results?: unknown };
  // A read says `errors: []` when nothing went wrong.
  if (error !== undefined || (errors !== undefined && !(Array.isArray(errors) && errors.length === 0))) return true;
  return (
    Array.isArray(results) &&
    results.some((item) => item && typeof item === 'object' && 'status' in item && failed(item as unknown as Answer))
  );
}

async function stands(from: Testimony): Promise<boolean> {
  for (const [owner, state] of from.states) {
    const still = owner.stillStands(state);
    if (!(typeof still === 'boolean' ? still : await still)) return false;
  }
  return true;
}

/**
 * The answer `work` gives to `body` at `path`, or the one it gave before
 * while all it was made from stands. `headers` are the ones reading sets on
 * `res` (which tables it read), said again with a kept answer.
 */
export async function keptAnswer<T extends Answer>(
  scope: AnswerScope | undefined,
  asked: {
    path: string;
    body: Record<string, unknown>;
    now: () => Date;
    res: Pick<ServerResponse, 'headersSent' | 'setHeader' | 'getHeader'>;
    headers: readonly string[];
    /** How the server holds an answer it hands out again, where that is not as it is kept here. */
    held?: (body: object) => object;
  },
  work: () => Promise<T | undefined>,
): Promise<T | undefined> {
  if (!scope) return work();
  const { res } = asked;
  const key = JSON.stringify([scope.owners.map(numberOf), scope.said, asked.path, asked.body]);
  const found = kept.get(key);
  if (found?.answer) {
    if ((found.day === undefined || found.day === dayOf(asked.now())) && (await stands(found.from!))) {
      if (kept.get(key) === found) {
        kept.delete(key);
        kept.set(key, found);
      }
      sayAll(found.from!);
      if (!res.headersSent) for (const [name, value] of found.headers!) res.setHeader(name, value);
      return found.answer as T;
    }
  } else if (!found) {
    keep(key, { weight: key.length * 2 });
    return work();
  }
  const day = dayOf(asked.now());
  const { value, from } = await witnessed(work);
  if (!value || !from || failed(value) || (from.clock === 1 && day !== dayOf(asked.now()))) {
    // Met, and no more: the next one is worked out as this was.
    if (found?.answer) keep(key, { weight: key.length * 2 });
    return value;
  }
  const fixed = fixedJson(value.body);
  if (!fixed || fixed.weight > WEIGHT_EACH) return value;
  const answer = { status: value.status, body: asked.held?.(fixed.value) ?? fixed.value } as T;
  const headers = asked.headers.flatMap((name) => {
    const said = res.getHeader(name);
    return typeof said === 'string' ? [[name, said] as const] : [];
  });
  keep(key, { answer, headers, from, ...(from.clock ? { day } : {}), weight: fixed.weight + key.length * 2 });
  return answer;
}

/** For tests: how many finished answers are held. */
export const keptAnswerCount = (): number => [...kept.values()].filter((entry) => entry.answer).length;
