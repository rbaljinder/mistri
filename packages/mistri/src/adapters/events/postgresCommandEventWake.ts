/**
 * The cross-process half of commandEventSignal.ts: a command that writes
 * facts to PostgreSQL also sends `NOTIFY` on one channel, and a `--jobs` host
 * in any process holds a connection that `LISTEN`s on it, so a fact written
 * by the web server is seen by a jobs host elsewhere at once rather than at
 * the end of its idle wait, which backs off to half a minute.
 *
 * The notification is sent inside the writing transaction, and PostgreSQL
 * delivers it only when that transaction commits — never for one that rolls
 * back — so, unlike the in-process signal, the first look finds the fact. It
 * carries nothing (an empty payload: no receipt, tenant or event) and grants
 * nothing: a woken host reads only what its stores attest, as a polling one
 * does. It is per database, which is the unit a host's stores live in; a
 * wake from another App in the same database costs one idle cycle.
 *
 * Behind a transaction-mode pooler a session never holds a server connection
 * between statements, so `LISTEN` cannot work there; the host keeps polling,
 * unless the connection names a direct `"listen"` URL, which skips the pooler
 * (the writers' `NOTIFY` still goes through it: PostgreSQL delivers it to any
 * listener on the database at commit).
 * A job enqueued or redriven on PostgreSQL sends the same notification, so a
 * host waits for work rather than polling for it (jobHost.ts).
 * A listener that loses its connection reconnects after a pause, and while
 * it is down (`hearing()` false) the host polls again, up to its idle ceiling.
 */

import { holdConnections } from '@mistriwork/engine/adapters/connectionBudget.js';
import { pgConnectionOptions } from '@mistriwork/engine/adapters/postgresValues.js';

/** The one channel command facts are announced on. */
export const COMMAND_EVENT_CHANNEL = 'mistri_command_events';

/** The statement an appending transaction runs: delivered at its commit. */
export const NOTIFY_COMMAND_EVENTS = `SELECT pg_notify('${COMMAND_EVENT_CHANNEL}', '')`;

/**
 * Where a jobs host should hold its `LISTEN`: the connection's `"listen"` URL
 * when it names one, else the connection's own URL on a session-mode pooler
 * (or none), else nowhere — a transaction-mode pooler cannot keep a listening
 * session, and the host polls.
 */
export function wakeListenUrl(url: string, pooler: 'session' | 'transaction', listen?: string): string | undefined {
  return listen ?? (pooler === 'session' ? url : undefined);
}

/** How long a lost listener waits before connecting again. */
const RECONNECT_MS = 5_000;

interface ListenClient {
  connect(): Promise<void>;
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: 'notification', listener: (message: { channel: string; payload?: string }) => void): unknown;
  on(event: 'error' | 'end', listener: (error?: Error) => void): unknown;
}
type ListenClientClass = new (options: {
  connectionString: string;
  ssl?: { rejectUnauthorized: true };
  connectionTimeoutMillis: number;
}) => ListenClient;

export interface CommandEventListener {
  /** A LISTEN is in place now: false while a lost connection waits to reconnect, when a fact may go unheard. */
  hearing(): boolean;
  close(): Promise<void>;
}

const loadPg = async (): Promise<unknown> => {
  const specifier = 'pg';
  return import(specifier);
};

/**
 * Listen for command facts on `connectionString`, calling `wake` for each
 * notification. Resolves once the first `LISTEN` is in place, so a fact
 * committed after it is heard; a first connection that fails rejects, and
 * the caller polls instead.
 */
export function listenForCommandEvents(
  connectionString: string,
  wake: () => void,
  load: () => Promise<unknown> = loadPg,
): Promise<CommandEventListener> {
  return listenForWake(connectionString, COMMAND_EVENT_CHANNEL, wake, load);
}

interface MuxSubscriber {
  readonly channel: string;
  readonly wake: (payload?: string) => void;
  everOpened: boolean;
  closed: boolean;
}

class ListenMux {
  private client: ListenClient | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private opening: Promise<void> | undefined;
  private release: (() => void) | undefined;
  private closed = false;
  private pendingJoins = 0;
  private readonly channels = new Map<string, Set<MuxSubscriber>>();
  private readonly listened = new Set<string>();
  private listenChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly connectionString: string,
    private readonly Client: ListenClientClass,
    private readonly onEmpty: () => void,
  ) {}

  private scheduleReconnect(): void {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.closed) return;
      void this.open().catch(() => this.scheduleReconnect());
    }, RECONNECT_MS);
    this.retry.unref?.();
  }

  private open(): Promise<void> {
    if (this.client) return Promise.resolve();
    if (this.opening) return this.opening;
    const attempt = (async () => {
      const next = new this.Client({ ...pgConnectionOptions(this.connectionString), connectionTimeoutMillis: 10_000 });
      let lost = false;
      const reconnect = () => {
        if (lost) return;
        lost = true;
        if (this.client === next) {
          this.client = undefined;
          this.listened.clear();
        }
        void next.end().catch(() => {});
        if (this.closed) return;
        this.scheduleReconnect();
      };
      next.on('error', reconnect);
      next.on('end', reconnect);
      next.on('notification', (message) => {
        const subs = this.channels.get(message.channel);
        if (!subs) return;
        for (const sub of [...subs]) {
          if (!sub.closed) sub.wake(message.payload);
        }
      });
      try {
        await next.connect();
        const activeChannels = [...this.channels.keys()];
        for (const ch of activeChannels) {
          await next.query(`LISTEN ${ch}`);
        }
        if (this.closed || lost) {
          await next.end().catch(() => {});
          return;
        }
        this.client = next;
        this.listened.clear();
        for (const ch of activeChannels) this.listened.add(ch);
      } catch (error) {
        lost = true;
        await next.end().catch(() => {});
        throw error;
      }
      /* A fact may have been written while disconnected: wake once LISTEN is active again. */
      for (const subs of this.channels.values()) {
        for (const sub of [...subs]) {
          if (!sub.closed && sub.everOpened) sub.wake();
        }
      }
    })().finally(() => {
      if (this.opening === attempt) this.opening = undefined;
    });
    this.opening = attempt;
    return attempt;
  }

  private ensureChannel(channel: string): Promise<void> {
    const run = async () => {
      const current = this.client;
      if (!current || this.closed || !this.channels.has(channel) || this.listened.has(channel)) return;
      await current.query(`LISTEN ${channel}`);
      if (this.client === current && this.channels.has(channel)) this.listened.add(channel);
    };
    const next = this.listenChain.then(run, run);
    this.listenChain = next.catch(() => {});
    return next;
  }

  private unlistenChannel(channel: string): void {
    const run = async () => {
      const current = this.client;
      if (!current || this.closed || this.channels.has(channel) || !this.listened.has(channel)) return;
      this.listened.delete(channel);
      await current.query(`UNLISTEN ${channel}`).catch(() => {});
    };
    this.listenChain = this.listenChain.then(run, run);
  }

  private async maybeDispose(): Promise<void> {
    if (this.closed || this.pendingJoins > 0 || this.channels.size > 0) return;
    this.closed = true;
    this.onEmpty();
    const release = this.release;
    this.release = undefined;
    release?.();
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    const current = this.client;
    this.client = undefined;
    this.listened.clear();
    await current?.end().catch(() => {});
  }

  async subscribe(channel: string, wake: (payload?: string) => void): Promise<CommandEventListener> {
    this.pendingJoins += 1;
    const sub: MuxSubscriber = { channel, wake, everOpened: false, closed: false };
    let subs = this.channels.get(channel);
    if (!subs) {
      subs = new Set();
      this.channels.set(channel, subs);
    }
    subs.add(sub);
    try {
      await this.open();
      if (!this.client) throw new Error('The PostgreSQL LISTEN connection closed before subscribing.');
      await this.ensureChannel(channel);
      if (!this.client) throw new Error('The PostgreSQL LISTEN connection closed before subscribing.');
      sub.everOpened = true;
      /* One connection held for as long as the mux listens, counted once against the database's limit. */
      this.release ??= holdConnections(this.connectionString, 1);
    } catch (error) {
      sub.closed = true;
      subs.delete(sub);
      if (!subs.size) {
        this.channels.delete(channel);
        this.unlistenChannel(channel);
      }
      this.pendingJoins -= 1;
      await this.maybeDispose();
      throw error;
    }
    this.pendingJoins -= 1;

    return Object.freeze({
      hearing: () => !sub.closed && !this.closed && this.client !== undefined && this.listened.has(channel),
      close: async (): Promise<void> => {
        if (sub.closed) return;
        sub.closed = true;
        const set = this.channels.get(channel);
        if (set) {
          set.delete(sub);
          if (!set.size) {
            this.channels.delete(channel);
            this.unlistenChannel(channel);
          }
        }
        await this.maybeDispose();
      },
    });
  }
}

const listenMuxesByLoader = new WeakMap<() => Promise<unknown>, Map<string, ListenMux>>();

/**
 * The same listener on another of mistri's own channels (live sync's,
 * adapters/live/liveChange.ts). `channel` is a constant of ours, never a
 * caller's text: it is written into the LISTEN statement.
 *
 * Subscriptions sharing a database URL and pg loader are multiplexed onto one
 * backend `LISTEN` connection with ref-counted `LISTEN`/`UNLISTEN` per channel.
 */
export async function listenForWake(
  connectionString: string,
  channel: string,
  wake: (payload?: string) => void,
  load: () => Promise<unknown> = loadPg,
): Promise<CommandEventListener> {
  if (!/^[a-z_][a-z0-9_]*$/.test(channel)) throw new Error('A wake channel is a plain lower-case name.');
  const module = (await load()) as { Client?: ListenClientClass; default?: { Client?: ListenClientClass } };
  const Client = module.Client ?? module.default?.Client;
  if (!Client) throw new Error('Could not find a Client export in the "pg" package.');
  let byUrl = listenMuxesByLoader.get(load);
  if (!byUrl) {
    byUrl = new Map();
    listenMuxesByLoader.set(load, byUrl);
  }
  const key = JSON.stringify(pgConnectionOptions(connectionString));
  let mux = byUrl.get(key);
  if (!mux) {
    const map = byUrl;
    const created = new ListenMux(connectionString, Client, () => {
      if (map.get(key) === created) map.delete(key);
    });
    map.set(key, created);
    mux = created;
  }
  return mux.subscribe(channel, wake);
}
