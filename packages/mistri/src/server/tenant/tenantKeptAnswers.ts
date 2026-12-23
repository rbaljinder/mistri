/**
 * A tenant member's finished answers, kept until something they were made
 * from changes (the engine's server/http/keptAnswers.ts).
 *
 * An ordinary App's reads run on a pool that says what each of them saw. A
 * tenant's run on snapshots its source leases, proves the membership in and
 * ends with the release fence, so the source says it instead. Nothing a
 * request is admitted by is kept or skipped: its session, its membership, its
 * row policy and the fence are asked every time, and only then may the rows
 * and the shaping behind them be the ones worked out before.
 *
 * - On PostgreSQL the look (`pg_current_snapshot()`) is asked of the very
 *   snapshot the rows were read in, so an answer's state is exactly what it
 *   saw. Asked again, the look and the membership leave in one message that is
 *   a snapshot of its own: one round trip, as the reads are, and it is the
 *   release fence too, for it proves the membership after every read there was.
 * - Where the request's snapshot is open already (its zone or locale is a row),
 *   the look rode the statement that opened it (`lookAhead`).
 * - A look that finds a commit is a round trip the reads then follow, so after
 *   a run of those nothing is looked for or kept for a while, longer each time.
 *
 * A composed record page is one answer: its plan and every read its sections
 * ask. Its history is read beside it, from a store no look speaks for, and its
 * commands' availability after it, so neither is ever a kept one's.
 *
 * Which names no kept statement may say is asked once per attested catalog,
 * not per snapshot: the source reads only relations it has pinned, whose
 * description may not change under it. A table under row security is one of
 * them, except under the backstop, where the policy is mistri's own and reads
 * the tenant the snapshot was begun for, which every answer is kept under.
 *
 * A replica's rows are of a state the primary's look says nothing of, so with
 * replicas nothing is kept, nor where an ordinary App keeps nothing.
 */
import { LOOK, NAMES, readsRowsBut, valuesAreSaid } from '@mistriwork/engine/adapters/postgresKeptReads.js';
import type { AnswerScope } from '@mistriwork/engine/server/http/keptAnswers.js';
import type { PostgresAdapter } from '@mistriwork/engine/adapters/postgres.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';

/* What a member's context reads through, by the context, as its row scope is (tenantReadRuntime.ts): said only where
   the reader is made of nothing else. */
const scopes = new WeakMap<object, AnswerScope>();
export const keepTenantAnswerScope = (context: object, scope: AnswerScope): void => void scopes.set(context, scope);
/** What an answer read through `context` is made of besides the catalog it is served, or none where nothing may be kept. */
export const tenantAnswerScopeOf = (context: object): AnswerScope | undefined => scopes.get(context);

/* Looks in a row that found a commit before nothing is looked for, those tried after a rest, and how long one is: doubling. */
const FRUITLESS_MOST = 6;
const TRIED_AGAIN = 2;
const REST_MS = 250;
const REST_MOST_MS = 8_000;
const STATEMENTS = 512;

/** What the database had committed when a snapshot was taken, as far as the sessions it was read on can say. */
export interface TenantState {
  readonly snapshot: string;
  readonly run: object;
}
/** The database a snapshot is read on, and the attestation its catalog stands on. */
interface Target {
  readonly reader: PostgresAdapter;
  readonly attested?: string;
}
interface Names {
  readonly attested: string;
  /** None where this server's snapshot does not say what was committed. */
  readonly unseen?: ReadonlySet<string>;
  readonly statements: Map<string, boolean>;
}

export class PostgresTenantStates {
  /** The last state a look said: one object while it stands, so two reads of one state are told the same. */
  private last?: TenantState;
  private names?: Names;
  private asking = false;
  private fruitless = 0;
  private rest = REST_MS;
  private restUntil = 0;

  /** `policed` are the relations (`schema.name`) whose row security is mistri's own. */
  constructor(private readonly policed: ReadonlySet<string>) {}

  /** Whether an answer that saw `state` is worth a look: no later one has been seen, and looks have not been wasted. */
  worthALook(state: object, target: Target): boolean {
    return state === this.last && this.last.run === target.reader.sessionsRun && !this.resting();
  }

  /** Whether an answer may be asked for again on the snapshot being opened: a look sent with it saves a round trip. */
  warm(target: Target): boolean {
    return this.last !== undefined && this.worthALook(this.last, target);
  }

  /** The state of `client`'s snapshot, asked now. */
  async look(client: PgQuery, target: Target): Promise<TenantState | undefined> {
    return this.said((await client.query(LOOK)).rows, target);
  }

  /** The state the rows of a look (`LOOK`) say. */
  said(rows: readonly unknown[], target: Target): TenantState | undefined {
    const run = target.reader.sessionsRun;
    const snapshot = (rows[0] as { snapshot?: unknown } | undefined)?.snapshot;
    if (typeof snapshot !== 'string' || run === undefined) return undefined;
    if (this.last?.snapshot !== snapshot || this.last.run !== run) this.last = { snapshot, run };
    return this.last;
  }

  /** What a look sent to answer from what is kept found. */
  looked(stood: boolean): void {
    if (stood) {
      this.fruitless = 0;
      this.rest = REST_MS;
    } else if (++this.fruitless > FRUITLESS_MOST) {
      this.restUntil = performance.now() + this.rest;
      this.rest = Math.min(REST_MOST_MS, this.rest * 2);
      this.fruitless = FRUITLESS_MOST - TRIED_AGAIN;
    }
  }

  /**
   * Whether an answer made of this statement may be kept: it reads rows alone, as far as its text can say, of
   * relations a snapshot speaks for. The first asked under a catalog asks which those are, beside it on `client`.
   */
  speaksFor(text: string, params: readonly unknown[], client: PgQuery, target: Target): boolean {
    const { attested } = target;
    if (attested === undefined || target.reader.sessionsRun === undefined || this.resting()) return false;
    const { names } = this;
    if (names?.attested !== attested) {
      this.ask(client, attested);
      return false;
    }
    if (!names.unseen) return false;
    let alone = names.statements.get(text);
    if (alone === undefined) {
      alone = readsRowsBut(text, names.unseen);
      if (names.statements.size >= STATEMENTS) names.statements.clear();
      names.statements.set(text, alone);
    }
    return alone && valuesAreSaid(params);
  }

  private resting(): boolean {
    return performance.now() < this.restUntil;
  }

  private ask(client: PgQuery, attested: string): void {
    if (this.asking) return;
    this.asking = true;
    void client
      .query(NAMES)
      .then(
        ({ rows }) => {
          const { own, unseen, secured } = rows[0] as { own?: unknown; unseen?: unknown; secured?: unknown };
          const known = own === true && Array.isArray(unseen) && Array.isArray(secured);
          this.names = {
            attested,
            statements: new Map(),
            ...(known
              ? {
                  unseen: new Set([
                    ...(unseen as string[]),
                    ...(secured as string[]).filter((id) => !this.policed.has(id)).map((id) => id.slice(id.indexOf('.') + 1).toLowerCase()),
                  ]),
                }
              : {}),
          };
        },
        // The snapshot it was asked on failed, and the read beside it says so.
        () => {},
      )
      .finally(() => {
        this.asking = false;
      });
  }
}
