/**
 * An insert asked for once, the engine-neutral half: what a receipt says, and
 * the capture that keeps one beneath the insert it is for
 * (@mistriwork/engine/adapters/writeCapture.ts).
 *
 * A browser that sent a new record and lost the answer cannot know whether it
 * was saved, and its offline queue sends it again (`ui.pwa.offline.queue`).
 * An update or a delete said twice changes nothing more, and a command has its
 * own receipt; a second insert made a second record. So the browser names each
 * insert with an `Idempotency-Key`, and the record's transaction keeps a
 * receipt of it: one commits exactly when the other does, and the same request
 * again is answered with the record it already made.
 *
 * The receipt is claimed before the row is written. A repeat that arrives
 * while the first is still being saved waits for it at the receipt's key, so
 * both are never saved; if the first rolls back, the repeat is the one that saves.
 *
 * What a receipt keeps is the new record's key, under the App, the tenant and
 * the person who sent it and a hash of the request: another person, or another
 * record under the same key, is another insert. It is kept thirty days.
 *
 * A database without the store is not refused, as one without live sync's is
 * not: an insert there is as it was before receipts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Refusal, type InsertRequest, type InsertResult } from '@mistriwork/engine/adapters/adapter.js';
import { APP_SETTING_TABLE } from '@mistriwork/engine/adapters/appSetting.js';

export const INSERT_RECEIPT_STORE_ID = 'insert-receipts';
export const INSERT_RECEIPT_VERSION = 1;
export const INSERT_RECEIPT_TABLE = APP_SETTING_TABLE;
export const INSERT_RECEIPT_NAMESPACE = 'insert-receipt';
export const INSERT_RECEIPT_RETENTION_MS = 30 * 86_400_000;

export class InsertReceiptsUnavailable extends Refusal {
  constructor(message = 'The insert receipt store is unavailable or not this version.') {
    super(message);
    this.name = 'InsertReceiptsUnavailable';
  }
}

export type RecordKey = Record<string, string | number>;

/** Whose insert it is, and which. */
export interface InsertReceipt {
  readonly app: string;
  /** The tenant of a tenant App, '' elsewhere. */
  readonly tenant: string;
  /** The verified account, '' where the App has no sign-in. */
  readonly person: string;
  readonly request: string;
}

/** One dialect's statements, on the insert's own writer inside its transaction. */
export interface InsertReceiptSink {
  /** Whether this writer's database holds the store. */
  ready(): Promise<boolean>;
  /** Takes the receipt, or answers the key of the record already saved under it. Waits for a transaction that holds it. */
  claim(receipt: InsertReceipt, at: Date): Promise<RecordKey | undefined>;
  keep(receipt: InsertReceipt, key: RecordKey): Promise<void>;
}

/** The request is one already saved: thrown to roll back what it began. */
class InsertRepeated extends Refusal {
  constructor() {
    super('This record was already saved.');
    this.name = 'InsertRepeated';
  }
}

interface Asked {
  readonly receipt: InsertReceipt;
  /** Set by the capture; said here, since what throws through a facade may arrive as another error. */
  repeated?: RecordKey;
}
const asking = new AsyncLocalStorage<Asked>();

/** Whether an insert in hand wants a receipt, so that even a lone one runs in a transaction its receipt can join. */
export const wantsInsertReceipt = (): boolean => asking.getStore() !== undefined;

/** Whether the insert in hand was found to be a repeat: its transaction's refusal is an answer, not a failed write. */
export const insertWasRepeated = (): boolean => asking.getStore()?.repeated !== undefined;

/**
 * Runs `insert`, once for this request. Without a key (a page that queues nothing sends none) it is run as it is.
 * `repeated` is the key of the record an earlier attempt saved; nothing was written by this one.
 */
export async function insertOnce<T>(
  asked: { key: string | string[] | undefined; app: string; tenant?: string; person?: string; request: unknown },
  insert: () => Promise<T>,
): Promise<{ saved: T } | { repeated: RecordKey }> {
  if (typeof asked.key !== 'string' || !asked.key) return { saved: await insert() };
  const request = createHash('sha256')
    .update(JSON.stringify([asked.key, asked.request]))
    .digest('hex');
  const frame: Asked = { receipt: { app: asked.app, tenant: asked.tenant ?? '', person: asked.person ?? '', request } };
  try {
    return { saved: await asking.run(frame, insert) };
  } catch (error) {
    if (frame.repeated) return { repeated: frame.repeated };
    throw error;
  }
}

/** One transaction's capture: the first insert is the record's own, and those that follow (its tags, its lines) go with it. */
export function captureInsertReceipt(
  sink: InsertReceiptSink,
): ((request: InsertRequest, write: (request: InsertRequest) => Promise<InsertResult>) => Promise<InsertResult>) | undefined {
  const asked = asking.getStore();
  if (!asked) return undefined;
  let first = true;
  return async (request, write) => {
    if (!first) return write(request);
    first = false;
    if (!(await sink.ready())) return write(request);
    const saved = await sink.claim(asked.receipt, new Date());
    if (saved) {
      asked.repeated = saved;
      throw new InsertRepeated();
    }
    const result = await write(request);
    await sink.keep(asked.receipt, result.key);
    return result;
  };
}

/** The saved record's key as its reader may be told it: the columns of the key in their own catalog. */
export const visibleKey = (key: RecordKey, columns: readonly { readonly name: string }[] | undefined): RecordKey =>
  Object.fromEntries(Object.entries(key).filter(([name]) => columns?.some((column) => column.name === name)));
