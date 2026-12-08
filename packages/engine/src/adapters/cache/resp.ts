/**
 * A small RESP2 client for a Valkey (or Redis) cache.
 *
 * Built in rather than a dependency for one reason: the socket has to go
 * where the operator's config said and nowhere else, so its host resolves
 * through the shared network policy (networkPolicy.ts) — the address checked
 * is the address connected — and a client library opens its own sockets. It
 * speaks only what the cache needs: AUTH, SELECT, GET, SET … PX, DEL, EVAL,
 * PING. Commands pipeline over one connection in order.
 *
 * A cache is never a source of truth, so every failure is one kind of
 * error, `CacheUnavailable`, and its message never carries the credential.
 * After a failure the client stays quiet for a moment (`retryAfterMs`) and
 * answers at once with the same error, so an outage costs a miss, not a
 * connect timeout on every request.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { checkedLookup, refusedLiteral, type NetworkPolicy } from '../net/networkPolicy.js';

export class CacheUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CacheUnavailable';
  }
}

type RespValue = string | number | null | RespValue[];

interface RespOptions {
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  db?: number;
  policy: NetworkPolicy;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  retryAfterMs?: number;
  /** Subscriber PING heartbeat interval in ms (default `30_000`; `0` disables). */
  heartbeatMs?: number;
}

interface Waiting {
  resolve: (value: RespValue) => void;
  reject: (error: Error) => void;
}

const CRLF = Buffer.from('\r\n');

/** One command as RESP: an array of bulk strings. */
export function encodeCommand(args: ReadonlyArray<string | number>): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const bytes = Buffer.from(String(arg), 'utf8');
    parts.push(Buffer.from(`$${bytes.byteLength}\r\n`), bytes, CRLF);
  }
  return Buffer.concat(parts);
}

/** A server's error reply (`-ERR …`), kept apart from the transport's. */
export class RespReplyError extends Error {}

/**
 * One reply from the front of `buffer`: the value and where it ended, or
 * undefined when the reply has not fully arrived. An error reply is returned
 * as a RespReplyError value for the caller to reject with.
 */
export function decodeReply(buffer: Buffer, start = 0): { value: RespValue | RespReplyError; end: number } | undefined {
  if (start >= buffer.length) return undefined;
  const line = buffer.indexOf(CRLF, start);
  if (line < 0) return undefined;
  const type = String.fromCharCode(buffer[start]);
  const head = buffer.toString('utf8', start + 1, line);
  const next = line + 2;
  switch (type) {
    case '+':
      return { value: head, end: next };
    case '-':
      return { value: new RespReplyError(head), end: next };
    case ':':
      return { value: Number(head), end: next };
    case '$': {
      const size = Number(head);
      if (!Number.isInteger(size)) throw new CacheUnavailable('the cache answered an invalid bulk string length.');
      if (size < 0) return { value: null, end: next };
      if (buffer.length < next + size + 2) return undefined;
      return { value: buffer.toString('utf8', next, next + size), end: next + size + 2 };
    }
    case '*': {
      const count = Number(head);
      if (!Number.isInteger(count)) throw new CacheUnavailable('the cache answered an invalid array length.');
      if (count < 0) return { value: null, end: next };
      const items: RespValue[] = [];
      let firstError: RespReplyError | undefined;
      let at = next;
      for (let i = 0; i < count; i++) {
        const item = decodeReply(buffer, at);
        if (!item) return undefined;
        if (item.value instanceof RespReplyError) firstError ??= item.value;
        else items.push(item.value);
        at = item.end;
      }
      if (firstError) return { value: firstError, end: at };
      return { value: items, end: at };
    }
    default:
      throw new CacheUnavailable(`the cache answered something that is not RESP ("${type}").`);
  }
}

const MAX_WAITING = 1024;
const MAX_REPLY_BYTES = 32 * 1024 * 1024;
const SLAB_COPY_THRESHOLD = 64 * 1024;

/**
 * Fast prefix check on the first buffered chunk to avoid O(N^2) `Buffer.concat`
 * on every TCP packet while a large bulk string (`$<len>\r\n...`) is still arriving.
 */
function needsMoreBytesForBulkHead(chunks: readonly Buffer[], buffered: number): boolean {
  if (chunks.length <= 1) return false;
  const first = chunks[0];
  if (!first || first.length < 4 || first[0] !== 0x24 /* '$' */) return false;
  const line = first.indexOf(CRLF, 1);
  if (line < 0) return false;
  let size = 0;
  for (let i = 1; i < line; i++) {
    const code = first[i];
    if (code < 0x30 || code > 0x39) return false;
    size = size * 10 + (code - 0x30);
    if (size > MAX_REPLY_BYTES) return false;
  }
  return buffered < line + 2 + size + 2;
}

function retainRemainder(buffer: Buffer, offset: number): Buffer[] {
  if (offset >= buffer.length) return [];
  const rest = buffer.subarray(offset);
  // Copy out of large or mostly-consumed slabs so multi-MB backing ArrayBuffers can be GC'd.
  if (offset > buffer.length >>> 1 || buffer.length > SLAB_COPY_THRESHOLD) {
    return [Buffer.from(rest)];
  }
  return [rest];
}

interface RespConnection {
  readonly socket: Socket;
  chunks: Buffer[];
  buffered: number;
  readonly waiting: Waiting[];
  dead: boolean;
}

export class RespClient {
  private connection?: RespConnection;
  private connecting?: RespConnection;
  private opening?: Promise<RespConnection>;
  private quietUntil = 0;
  private lastFailure = '';
  private closed = false;

  constructor(private readonly options: RespOptions) {}

  private get where(): string {
    return `${this.options.host}:${this.options.port}`;
  }

  /** Send one command and wait for its reply. Rejects with CacheUnavailable, or RespReplyError for the server's own refusal. */
  async command(...args: Array<string | number>): Promise<RespValue> {
    if (this.closed) throw new CacheUnavailable('the cache connection is closed.');
    if (Date.now() < this.quietUntil) throw new CacheUnavailable(this.lastFailure);
    if ((this.connection?.waiting.length ?? 0) >= MAX_WAITING) {
      throw new CacheUnavailable(`${this.where}: too many commands waiting for a reply.`);
    }
    const conn = await this.connected();
    return this.write(conn, args);
  }

  async close(): Promise<void> {
    this.closed = true;
    const connecting = this.connecting;
    this.connecting = undefined;
    if (connecting) this.fail(connecting, 'the cache connection is closed.');
    const conn = this.connection;
    if (conn) {
      if (!conn.dead) {
        try {
          await this.write(conn, ['QUIT']);
        } catch {
          /* already gone */
        }
      }
      if (this.connection === conn) this.connection = undefined;
      this.fail(conn, 'the cache connection is closed.');
    }
  }

  private write(conn: RespConnection, args: Array<string | number>): Promise<RespValue> {
    if (conn.dead || (conn !== this.connection && conn !== this.connecting) || conn.socket.destroyed || !conn.socket.writable) {
      return Promise.reject(new CacheUnavailable(this.lastFailure || `${this.where} closed the connection.`));
    }
    if (conn.waiting.length >= MAX_WAITING) {
      return Promise.reject(new CacheUnavailable(`${this.where}: too many commands waiting for a reply.`));
    }
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(conn, `${this.where} did not answer within ${(this.options.commandTimeoutMs ?? 1_000) / 1000} s.`),
        this.options.commandTimeoutMs ?? 1_000,
      );
      timer.unref?.();
      conn.waiting.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      conn.socket.write(encodeCommand(args));
    });
  }

  /* Every waiting command on `conn` fails with the transport's reason, the
     socket is dropped, and the client stays quiet for a moment before dialing
     again. Scoped to `conn` so a late event on a retired socket can never
     disturb a newer connection or its queued replies. */
  private fail(conn: RespConnection, message: string): void {
    if (conn.dead) return;
    conn.dead = true;
    const isCurrent = this.connection === conn || this.connecting === conn;
    if (this.connection === conn) this.connection = undefined;
    if (this.connecting === conn) this.connecting = undefined;
    if (isCurrent && !this.closed) {
      this.lastFailure = message;
      this.quietUntil = Date.now() + (this.options.retryAfterMs ?? 2_000);
    }
    conn.chunks = [];
    conn.buffered = 0;
    conn.socket.destroy();
    for (const waiting of conn.waiting.splice(0)) waiting.reject(new CacheUnavailable(message));
  }

  private connected(): Promise<RespConnection> {
    if (this.connection && !this.connection.dead) return Promise.resolve(this.connection);
    return (this.opening ??= this.open().finally(() => {
      this.opening = undefined;
    }));
  }

  private async open(): Promise<RespConnection> {
    const { host, port, tls, policy } = this.options;
    const literal = refusedLiteral(host, policy);
    if (literal) {
      this.lastFailure = `${this.where}: the address ${literal} is one this connection may not reach.`;
      this.quietUntil = Date.now() + (this.options.retryAfterMs ?? 2_000);
      throw new CacheUnavailable(this.lastFailure);
    }
    const lookup = checkedLookup(
      policy,
      (name, addresses) =>
        new CacheUnavailable(`${name} resolves only to addresses this connection may not reach (${addresses.join(', ')}).`),
    ) as never;
    let earlyError: NodeJS.ErrnoException | undefined;
    let onSocketError: ((error: NodeJS.ErrnoException) => void) | undefined;
    const socket = await new Promise<Socket>((resolve, reject) => {
      const timeoutMs = this.options.connectTimeoutMs ?? 2_000;
      const opened = tls ? tlsConnect({ host, port, servername: host, lookup }) : netConnect({ host, port, lookup });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        opened.destroy();
        reject(new CacheUnavailable(`${this.where} did not accept a connection within ${timeoutMs / 1000} s.`));
      }, timeoutMs);
      opened.on('error', (error: NodeJS.ErrnoException) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            error instanceof CacheUnavailable ? error : new CacheUnavailable(`${this.where}: ${error.code ?? 'the connection failed'}.`),
          );
          return;
        }
        if (onSocketError) onSocketError(error);
        else earlyError = error;
      });
      opened.once(tls ? 'secureConnect' : 'connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(opened);
      });
    }).catch((error: CacheUnavailable) => {
      this.lastFailure = error.message;
      this.quietUntil = Date.now() + (this.options.retryAfterMs ?? 2_000);
      throw error;
    });
    if (this.closed) {
      socket.destroy();
      throw new CacheUnavailable('the cache connection is closed.');
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    const conn: RespConnection = { socket, chunks: [], buffered: 0, waiting: [], dead: false };
    onSocketError = (error: NodeJS.ErrnoException) => this.fail(conn, `${this.where}: ${error.code ?? 'the connection failed'}.`);
    socket.on('data', (chunk: Buffer) => this.read(conn, chunk));
    socket.on('close', () => {
      this.fail(conn, `${this.where} closed the connection.`);
    });
    if (earlyError || socket.destroyed) {
      const message = earlyError ? `${this.where}: ${earlyError.code ?? 'the connection failed'}.` : `${this.where} closed the connection.`;
      this.fail(conn, message);
      throw new CacheUnavailable(message);
    }
    /* Hold the socket privately until AUTH and SELECT finish so concurrent callers
       await `this.opening` and can never pipeline commands before authentication. */
    this.connecting = conn;
    try {
      if (this.options.password !== undefined) {
        await this.write(
          conn,
          this.options.username ? ['AUTH', this.options.username, this.options.password] : ['AUTH', this.options.password],
        );
      }
      if (this.options.db) await this.write(conn, ['SELECT', this.options.db]);
    } catch (error) {
      /* The server's own words for a bad password name the password's
         owner at most; still, only the fact is kept. */
      const message =
        error instanceof RespReplyError ? `${this.where} refused the connection's credential or database.` : (error as Error).message;
      this.fail(conn, message);
      throw new CacheUnavailable(message);
    }
    if (this.connecting === conn) this.connecting = undefined;
    if (this.closed || conn.dead) {
      this.fail(conn, this.closed ? 'the cache connection is closed.' : this.lastFailure || `${this.where} closed the connection.`);
      throw new CacheUnavailable(
        this.closed ? 'the cache connection is closed.' : this.lastFailure || `${this.where} closed the connection.`,
      );
    }
    this.connection = conn;
    return conn;
  }

  private read(conn: RespConnection, chunk: Buffer): void {
    if (conn.dead) return;
    conn.buffered += chunk.length;
    if (conn.buffered > MAX_REPLY_BYTES) {
      return this.fail(conn, `${this.where} exceeded the ${MAX_REPLY_BYTES}-byte reply buffer limit.`);
    }
    conn.chunks.push(chunk);
    if (needsMoreBytesForBulkHead(conn.chunks, conn.buffered)) return;
    const buffer = conn.chunks.length === 1 ? conn.chunks[0] : Buffer.concat(conn.chunks, conn.buffered);
    let offset = 0;
    for (;;) {
      let reply;
      try {
        reply = decodeReply(buffer, offset);
      } catch (error) {
        return this.fail(conn, (error as Error).message);
      }
      if (!reply) {
        if (offset > 0) {
          conn.chunks = retainRemainder(buffer, offset);
          conn.buffered = conn.chunks.length ? conn.chunks[0].length : 0;
        } else if (conn.chunks.length > 64) {
          conn.chunks = [buffer];
        }
        return;
      }
      offset = reply.end;
      const waiting = conn.waiting.shift();
      if (!waiting) continue;
      if (reply.value instanceof RespReplyError) waiting.reject(reply.value);
      else waiting.resolve(reply.value);
    }
  }
}

interface SubscriberEntry {
  readonly listener: (message: string) => void;
  readonly onReconnect?: () => void;
}

interface SubscriberConnection {
  readonly socket: Socket;
  chunks: Buffer[];
  buffered: number;
  readonly handshake: Waiting[];
  ready: boolean;
  dead: boolean;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  pongTimer?: ReturnType<typeof setTimeout>;
}

/**
 * A dedicated RESP2 Pub/Sub connection behind the same network policy as
 * `RespClient`. Connects lazily on the first subscription, reconnects with
 * backoff after a drop, re-subscribes active channels, and notifies
 * `onReconnect` so L1 caches can flush entries that may have missed an
 * invalidation while disconnected.
 */
export class RespSubscriber {
  private readonly channels = new Map<string, Set<SubscriberEntry>>();
  private connection?: SubscriberConnection;
  private opening = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private needsFlushOnConnect = false;
  private closed = false;

  constructor(
    private readonly options: RespOptions,
    private readonly onUnavailable: (message: string) => void = () => {},
  ) {}

  private get where(): string {
    return `${this.options.host}:${this.options.port}`;
  }

  subscribe(channel: string, listener: (message: string) => void, options?: { onReconnect?: () => void }): () => void {
    if (this.closed) return () => {};
    let entries = this.channels.get(channel);
    const first = !entries;
    if (!entries) this.channels.set(channel, (entries = new Set()));
    const entry: SubscriberEntry = { listener, ...(options?.onReconnect ? { onReconnect: options.onReconnect } : {}) };
    entries.add(entry);
    if (first) {
      if (this.connection && this.connection.ready && !this.connection.dead && this.connection.socket.writable) {
        this.connection.socket.write(encodeCommand(['SUBSCRIBE', channel]));
      } else {
        this.ensureConnected();
      }
    }
    return () => {
      const set = this.channels.get(channel);
      if (!set || !set.delete(entry)) return;
      if (set.size > 0) return;
      this.channels.delete(channel);
      if (this.channels.size === 0) {
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = undefined;
        }
        const conn = this.connection;
        if (conn) {
          if (conn.ready && !conn.dead && conn.socket.writable) {
            conn.socket.write(encodeCommand(['UNSUBSCRIBE', channel]));
          }
          this.drop(conn, 'no active cache subscriptions.', false, false);
        }
        return;
      }
      if (this.connection && this.connection.ready && !this.connection.dead && this.connection.socket.writable) {
        this.connection.socket.write(encodeCommand(['UNSUBSCRIBE', channel]));
      }
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.channels.clear();
    const conn = this.connection;
    this.connection = undefined;
    if (conn) this.drop(conn, 'the cache subscriber connection is closed.', false, false);
  }

  private ensureConnected(): void {
    if (this.closed || this.opening || (this.connection && !this.connection.dead) || this.reconnectTimer || this.channels.size === 0)
      return;
    this.opening = true;
    void this.open().finally(() => {
      this.opening = false;
      if (!this.closed && this.channels.size > 0 && (!this.connection || this.connection.dead) && !this.reconnectTimer) {
        this.ensureConnected();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer || this.channels.size === 0) return;
    const delayMs = this.options.retryAfterMs ?? 2_000;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.ensureConnected();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private handshakeCommand(conn: SubscriberConnection, args: Array<string | number>): Promise<RespValue> {
    if (conn.dead || conn.socket.destroyed || !conn.socket.writable) {
      return Promise.reject(new CacheUnavailable(`${this.where} closed the connection.`));
    }
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(
        () => this.drop(conn, `${this.where} did not answer within ${(this.options.commandTimeoutMs ?? 1_000) / 1000} s.`),
        this.options.commandTimeoutMs ?? 1_000,
      );
      conn.handshake.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      conn.socket.write(encodeCommand(args));
    });
  }

  private drop(conn: SubscriberConnection, message: string, report = true, unexpected = true): void {
    if (conn.dead) return;
    conn.dead = true;
    if (conn.heartbeatTimer) {
      clearInterval(conn.heartbeatTimer);
      conn.heartbeatTimer = undefined;
    }
    if (conn.pongTimer) {
      clearTimeout(conn.pongTimer);
      conn.pongTimer = undefined;
    }
    if (this.connection === conn) this.connection = undefined;
    conn.chunks = [];
    conn.buffered = 0;
    conn.socket.destroy();
    for (const waiting of conn.handshake.splice(0)) waiting.reject(new CacheUnavailable(message));
    if (!this.closed && unexpected) {
      this.needsFlushOnConnect = true;
      if (report) this.onUnavailable(message);
      this.scheduleReconnect();
    }
  }

  private async open(): Promise<void> {
    const { host, port, tls, policy } = this.options;
    const literal = refusedLiteral(host, policy);
    if (literal) {
      this.needsFlushOnConnect = true;
      this.onUnavailable(`${this.where}: the address ${literal} is one this connection may not reach.`);
      this.scheduleReconnect();
      return;
    }
    const lookup = checkedLookup(
      policy,
      (name, addresses) =>
        new CacheUnavailable(`${name} resolves only to addresses this connection may not reach (${addresses.join(', ')}).`),
    ) as never;
    let socket: Socket;
    let earlyError: NodeJS.ErrnoException | undefined;
    let onSocketError: ((error: NodeJS.ErrnoException) => void) | undefined;
    try {
      socket = await new Promise<Socket>((resolve, reject) => {
        const timeoutMs = this.options.connectTimeoutMs ?? 2_000;
        const opened = tls ? tlsConnect({ host, port, servername: host, lookup }) : netConnect({ host, port, lookup });
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          opened.destroy();
          reject(new CacheUnavailable(`${this.where} did not accept a connection within ${timeoutMs / 1000} s.`));
        }, timeoutMs);
        opened.on('error', (error: NodeJS.ErrnoException) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(
              error instanceof CacheUnavailable ? error : new CacheUnavailable(`${this.where}: ${error.code ?? 'the connection failed'}.`),
            );
            return;
          }
          if (onSocketError) onSocketError(error);
          else earlyError = error;
        });
        opened.once(tls ? 'secureConnect' : 'connect', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(opened);
        });
      });
    } catch (error) {
      this.needsFlushOnConnect = true;
      if (!this.closed) {
        this.onUnavailable(error instanceof Error ? error.message : 'the cache subscriber failed to connect.');
        this.scheduleReconnect();
      }
      return;
    }
    if (this.closed || this.channels.size === 0) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    socket.unref();
    const conn: SubscriberConnection = { socket, chunks: [], buffered: 0, handshake: [], ready: false, dead: false };
    this.connection = conn;
    onSocketError = (error: NodeJS.ErrnoException) => this.drop(conn, `${this.where}: ${error.code ?? 'the connection failed'}.`);
    socket.on('data', (chunk: Buffer) => this.read(conn, chunk));
    socket.on('close', () => this.drop(conn, `${this.where} closed the connection.`));
    if (earlyError || socket.destroyed) {
      this.drop(
        conn,
        earlyError ? `${this.where}: ${earlyError.code ?? 'the connection failed'}.` : `${this.where} closed the connection.`,
      );
      return;
    }
    try {
      if (this.options.password !== undefined) {
        await this.handshakeCommand(
          conn,
          this.options.username ? ['AUTH', this.options.username, this.options.password] : ['AUTH', this.options.password],
        );
      }
      if (this.options.db) await this.handshakeCommand(conn, ['SELECT', this.options.db]);
    } catch (error) {
      const message =
        error instanceof RespReplyError ? `${this.where} refused the connection's credential or database.` : (error as Error).message;
      this.drop(conn, message);
      return;
    }
    if (this.closed || conn.dead || this.channels.size === 0) {
      this.drop(conn, 'the cache subscriber connection is closed.', false, false);
      return;
    }
    conn.ready = true;
    const heartbeatMs = this.options.heartbeatMs ?? 30_000;
    if (heartbeatMs > 0) {
      const pongTimeoutMs = Math.max(50, Math.min(this.options.commandTimeoutMs ?? 5_000, heartbeatMs));
      conn.heartbeatTimer = setInterval(() => {
        if (conn.dead || !conn.socket.writable) return;
        if (conn.pongTimer) return;
        conn.pongTimer = setTimeout(() => {
          this.drop(conn, `${this.where} did not answer subscriber heartbeat within ${pongTimeoutMs / 1000} s.`);
        }, pongTimeoutMs);
        conn.pongTimer.unref?.();
        conn.socket.write(encodeCommand(['PING']));
      }, heartbeatMs);
      conn.heartbeatTimer.unref?.();
    }
    const activeChannels = [...this.channels.keys()];
    if (activeChannels.length > 0 && socket.writable) {
      socket.write(encodeCommand(['SUBSCRIBE', ...activeChannels]));
    }
    if (this.needsFlushOnConnect) {
      this.needsFlushOnConnect = false;
      const seen = new Set<() => void>();
      for (const entries of this.channels.values()) {
        for (const entry of entries) {
          if (entry.onReconnect && !seen.has(entry.onReconnect)) {
            seen.add(entry.onReconnect);
            try {
              entry.onReconnect();
            } catch {
              /* isolate subscriber callback errors */
            }
          }
        }
      }
    }
  }

  private read(conn: SubscriberConnection, chunk: Buffer): void {
    if (conn.dead) return;
    if (conn.pongTimer) {
      clearTimeout(conn.pongTimer);
      conn.pongTimer = undefined;
    }
    conn.buffered += chunk.length;
    if (conn.buffered > MAX_REPLY_BYTES) {
      return this.drop(conn, `${this.where} exceeded the ${MAX_REPLY_BYTES}-byte subscriber reply buffer limit.`);
    }
    conn.chunks.push(chunk);
    if (needsMoreBytesForBulkHead(conn.chunks, conn.buffered)) return;
    const buffer = conn.chunks.length === 1 ? conn.chunks[0] : Buffer.concat(conn.chunks, conn.buffered);
    let offset = 0;
    for (;;) {
      let reply;
      try {
        reply = decodeReply(buffer, offset);
      } catch (error) {
        return this.drop(conn, (error as Error).message);
      }
      if (!reply) {
        if (offset > 0) {
          conn.chunks = retainRemainder(buffer, offset);
          conn.buffered = conn.chunks.length ? conn.chunks[0].length : 0;
        } else if (conn.chunks.length > 64) {
          conn.chunks = [buffer];
        }
        return;
      }
      offset = reply.end;
      if (!conn.ready) {
        const waiting = conn.handshake.shift();
        if (!waiting) continue;
        if (reply.value instanceof RespReplyError) waiting.reject(reply.value);
        else waiting.resolve(reply.value);
        continue;
      }
      const value = reply.value;
      if (
        Array.isArray(value) &&
        value.length === 3 &&
        value[0] === 'message' &&
        typeof value[1] === 'string' &&
        typeof value[2] === 'string'
      ) {
        const entries = this.channels.get(value[1]);
        if (!entries) continue;
        for (const entry of [...entries]) {
          try {
            entry.listener(value[2]);
          } catch {
            /* isolate subscriber callback errors */
          }
        }
      }
    }
  }
}
