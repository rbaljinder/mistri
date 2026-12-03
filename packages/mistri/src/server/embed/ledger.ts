/**
 * The assertions already spent, kept in the App's auth store so every
 * instance that shares the store refuses a replay, whatever cache the
 * deployment has or has not named.
 *
 * A row of Better Auth's own `verification` table, the store's table of
 * single-use values with an expiry: the row's id is the issuer and `jti`,
 * hashed, so the insert itself is the spend — a second instance inserting the
 * same id fails on the primary key, in SQLite and PostgreSQL alike, and that
 * failure is the replay. No new table, so the store's attested layout is
 * unchanged. Rows past their expiry are swept at most once a minute per
 * process, and one still lying there when its `jti` comes back after expiry
 * is cleared and spent anew.
 */
import { createHash } from 'node:crypto';
import { sessionMarkExpiry } from '../auth/sessionPolicy.js';

/** The rows this ledger owns in `verification`, and the only ones it sweeps. */
export const SPENT_ASSERTION = 'mistri-embed-assertion';
const SWEEP_EVERY_MS = 60_000;

/** The part of Better Auth's adapter (`(await auth.$context).adapter`) the ledger uses. */
export interface LedgerAdapter {
  create(input: { model: string; data: Record<string, unknown>; forceAllowId?: boolean }): Promise<unknown>;
  findOne<T>(input: { model: string; where: { field: string; value: unknown; operator?: string }[] }): Promise<T | null>;
  delete(input: { model: string; where: { field: string; value: unknown; operator?: string }[] }): Promise<void>;
  deleteMany(input: { model: string; where: { field: string; value: unknown; operator?: string }[] }): Promise<number>;
}

const rowId = (issuer: string, jti: string) => `embed-${createHash('sha256').update(`${issuer}\0${jti}`).digest('base64url')}`;
const time = (value: unknown) => (value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(String(value)));

export function assertionLedger(adapter: () => Promise<LedgerAdapter>, now: () => number = Date.now) {
  let swept = 0;
  const sweep = async (db: LedgerAdapter) => {
    if (now() - swept < SWEEP_EVERY_MS) return;
    swept = now();
    await db.deleteMany({
      model: 'verification',
      where: [
        { field: 'identifier', value: SPENT_ASSERTION },
        { field: 'expiresAt', value: new Date(now()), operator: 'lt' },
      ],
    });
  };
  const insert = (db: LedgerAdapter, id: string, issuer: string, until: number) =>
    db.create({
      model: 'verification',
      data: {
        id,
        identifier: SPENT_ASSERTION,
        value: issuer,
        expiresAt: new Date(until),
        createdAt: new Date(now()),
        updatedAt: new Date(now()),
      },
      forceAllowId: true,
    });

  return {
    /** True the first time `jti` from `issuer` is spent, false for a replay; throws when the store cannot say. */
    async spend(issuer: string, jti: string, until: number): Promise<boolean> {
      const db = await adapter();
      await sweep(db).catch(() => {});
      const id = rowId(issuer, jti);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await insert(db, id, issuer, until);
          return true;
        } catch (error) {
          const held = await db.findOne<{ expiresAt: unknown }>({ model: 'verification', where: [{ field: 'id', value: id }] });
          if (!held) throw error;
          if (time(held.expiresAt) > now()) return false;
          // Expired and not yet swept: its assertion could not be spent any more, so the id is free again.
          await db.delete({ model: 'verification', where: [{ field: 'id', value: id }] });
        }
      }
      return false;
    },
  };
}

/** The rows that say a session was opened by a host's assertion, and the only ones `embedSessionMarks` sweeps. */
const EMBED_SESSION = 'mistri-embed-session';
const markId = (sessionId: string) => `embed-session-${createHash('sha256').update(sessionId).digest('base64url')}`;

/**
 * Sessions a host's assertion opened (exchange.ts), kept beside the spent
 * assertions in the auth store, so every instance that shares the store knows
 * one whatever cache it has. A host signs a person in without asking them
 * anything this App can see, so such a session is never a recent sign-in: what
 * asks for one (opening a support session, issuing an API token) asks the
 * person to sign in here again (auth.ts, nativeSignInAge.ts).
 *
 * The mark is written before the session's cookie or bearer leaves the
 * server, so a session nobody has seen marked never gains a mark later.
 */
export function embedSessionMarks(adapter: () => Promise<LedgerAdapter>, now: () => number = Date.now, absoluteMs?: number) {
  let swept = 0;
  return {
    /** Mark `sessionId` until its hard absolute ceiling, keeping `record` (the roles the host's assertion gave it) beside the mark; throws when the store cannot say it did. */
    async mark(sessionId: string, until: number, record?: string): Promise<void> {
      const db = await adapter();
      const currentNow = now();
      if (currentNow - swept >= SWEEP_EVERY_MS) {
        swept = currentNow;
        await db
          .deleteMany({
            model: 'verification',
            where: [
              { field: 'identifier', value: EMBED_SESSION },
              { field: 'expiresAt', value: new Date(currentNow), operator: 'lt' },
            ],
          })
          .catch(() => {});
      }
      const ceiling = sessionMarkExpiry(until, currentNow, absoluteMs, currentNow);
      await db.create({
        model: 'verification',
        data: {
          id: markId(sessionId),
          identifier: EMBED_SESSION,
          value: record ?? 'embed',
          expiresAt: new Date(ceiling),
          createdAt: new Date(currentNow),
          updatedAt: new Date(currentNow),
        },
        forceAllowId: true,
      });
    },
    /** Whether a host's assertion opened `sessionId`; throws when the store cannot say. */
    async marked(sessionId: string): Promise<boolean> {
      return (await this.recorded(sessionId)) !== null;
    },
    /** What was kept with `sessionId`'s mark (`'embed'` when nothing was), or `null` when the session is not a host's; throws when the store cannot say. */
    async recorded(sessionId: string): Promise<string | null> {
      const db = await adapter();
      const row = await db.findOne<{ value?: unknown }>({ model: 'verification', where: [{ field: 'id', value: markId(sessionId) }] });
      return row === null ? null : typeof row.value === 'string' ? row.value : '';
    },
  };
}
