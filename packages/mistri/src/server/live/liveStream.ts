/**
 * One `/api/live` stream: a reader's subscription to the databases an App
 * reads, written as server-sent events.
 *
 *   hello  {cursor?}                     once, first; a replay follows it as one change or a reset
 *   change {cursor, tables, self?, primary?}
 *   reset  {cursor}                      refetch everything once
 *   end    {reason}                      the server closed it; reconnect with the cursor
 *   : (a comment)                        every 25 s while nothing else is said
 *
 * `tables` is `{<table id>: {keys: [...] | "many", kinds: [...]}}`, each key
 * the record's key columns as the reader reads them. The cursor is opaque to
 * the client: a change row id per database, joined with `.` where the App
 * reads several.
 *
 * Changes are coalesced over 250 ms. A stream lives ten minutes and then
 * ends, so a reconnect re-reads everything about the reader; its authority is
 * resolved again every 30 s meanwhile, and a resolution that fails (a session
 * that expired, a lease released, a membership revoked) ends it. A stream
 * that cannot keep up — 64 KiB unread for ten seconds — is dropped; the client
 * reconnects with its cursor and replays. There are at most 2,000 streams in
 * a process and eight per account; past either the answer is 503 with
 * Retry-After, and the page keeps its focus refresh.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { LIVE_CHANGE_LIMITS, type LiveKey } from '../../adapters/live/liveChange.js';
import type { LiveAuthority, LiveDelivery } from './liveFilter.js';
import { guard, liveFault, type LiveHub, type LiveTap } from './liveHub.js';
import type { LivePresenceRegistry } from './livePresence.js';
import type { LivePosition } from './liveStore.js';
import { registerGauge } from '@mistriwork/engine/adapters/telemetry/serverTiming.js';

const LIVE_LIMITS = Object.freeze({
  streams: 2_000,
  maxStreams: 50_000,
  perAccount: 8,
  perTenant: 0,
  coalesceMs: 250,
  heartbeatMs: 25_000,
  lifetimeMs: 10 * 60_000,
  authorityMs: 30_000,
  backlogBytes: 64 * 1024,
  stalledMs: 10_000,
  retryAfterSeconds: 30,
});
type LiveLimits = { readonly [K in Exclude<keyof typeof LIVE_LIMITS, 'maxStreams'>]: number };

/** Process-wide live stream cap: `MISTRI_LIVE_MAX_STREAMS` (1..50000), defaulting to 2000. */
export function liveStreamLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MISTRI_LIVE_MAX_STREAMS?.trim();
  if (!raw || !/^[1-9]\d*$/.test(raw)) return LIVE_LIMITS.streams;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return LIVE_LIMITS.streams;
  return Math.min(LIVE_LIMITS.maxStreams, Math.max(1, parsed));
}

/** Per-account live stream cap: `MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT` (1..streams), defaulting to 8. */
export function livePerAccountLimit(env: NodeJS.ProcessEnv = process.env): number {
  const cap = liveStreamLimit(env);
  const raw = env.MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT?.trim();
  if (!raw || !/^[1-9]\d*$/.test(raw)) return Math.min(cap, LIVE_LIMITS.perAccount);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return Math.min(cap, LIVE_LIMITS.perAccount);
  return Math.min(cap, Math.max(1, parsed));
}

/** Optional per-tenant live stream cap: `MISTRI_LIVE_MAX_STREAMS_PER_TENANT` (1..streams); 0 means uncapped beyond process/account limits. */
export function livePerTenantLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MISTRI_LIVE_MAX_STREAMS_PER_TENANT?.trim();
  if (!raw || !/^[1-9]\d*$/.test(raw)) return LIVE_LIMITS.perTenant;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return LIVE_LIMITS.perTenant;
  return Math.min(liveStreamLimit(env), Math.max(1, parsed));
}

function parsePresenceKeyToLiveKey(recordKey: string, pkCols: readonly string[]): Record<string, string | number> | undefined {
  if (!pkCols.length) return undefined;
  const trimmed = recordKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const out: Record<string, string | number> = {};
      for (const col of pkCols) {
        const v = (parsed as Record<string, unknown>)[col];
        if (typeof v !== 'string' && typeof v !== 'number') return undefined;
        out[col] = v;
      }
      return out;
    } catch {
      return undefined;
    }
  }
  if (pkCols.length === 1) return { [pkCols[0]!]: trimmed };
  return undefined;
}

/** Scoped presence subscription attached to an authenticated `/api/live` stream. */
export interface LiveStreamPresenceOptions {
  readonly registry: LivePresenceRegistry;
  readonly appId: string;
  readonly scopeKey: string;
  readonly accountId?: string;
  readonly tabId?: string;
}

interface LiveStreamOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  /** Who the per-account cap counts this stream against: the verified account, or the visitor's address. */
  readonly account: string;
  readonly hubs: readonly LiveHub[];
  /** The cursor the client asked to resume from, as `hello` gave it. */
  readonly cursor?: string;
  /** With no cursor: the time from which it is told what changed (shared/liveAge.ts). */
  readonly since?: number;
  /** The authority on each hub, in `hubs` order, resolved now. */
  readonly authority: readonly LiveAuthority[];
  /** Resolve the authority again, the session and every scope with it; a throw ends the stream. */
  readonly resolve: () => Promise<readonly LiveAuthority[]>;
  /** Headers a stream answer carries beside its own (the tenant lease's). */
  readonly headers?: Readonly<Record<string, string>>;
  /** The App's resources kept out of live sync (`live: false`), said in `hello` so the page never treats them as followed. */
  readonly off?: readonly string[];
  /** Scoped presence delivery and disconnect cleanup when record presence is enabled for this App. */
  readonly presence?: LiveStreamPresenceOptions;
  readonly now?: () => number;
  readonly limits?: Partial<LiveLimits>;
}

/* Every open stream, for the caps and the server's close. */
const streams = new Set<LiveStream>();
/* Open streams, in the process entry of server timing (nothing when it is off). */
registerGauge('sse', () => streams.size);
const byAccount = new Map<string, number>();
const byTenant = new Map<string, number>();
let heartbeat: ReturnType<typeof setInterval> | undefined;

/** End every stream: the server is stopping. */
export function closeLiveStreams(): void {
  for (const stream of [...streams]) stream.end('stopping');
}

/** End the streams written to these responses (one server's, as it retires). */
export function endLiveStreams(responses: Iterable<ServerResponse>, reason: 'stopping'): void {
  const ending = new Set(responses);
  for (const stream of [...streams]) if (ending.has(stream.response)) stream.end(reason);
}

class LiveStream {
  private readonly taps: LiveTap[] = [];
  private readonly positions: Array<LivePosition | undefined>;
  private readonly tenant?: string;
  private authority: readonly LiveAuthority[];
  private resolvedAt: number;
  private resolving?: Promise<readonly LiveAuthority[]>;
  private opened = false;
  private ended = false;
  private wantsReset = false;
  private pending?: {
    tables: LiveDelivery['tables'];
    self: boolean;
    primary: boolean;
  };
  private flushTimer?: ReturnType<typeof setTimeout>;
  private lifetime?: ReturnType<typeof setTimeout>;
  private refresher?: ReturnType<typeof setInterval>;
  private stalledSince?: number;
  private readonly limits: LiveLimits;
  private readonly now: () => number;
  private disconnectCleanups: Array<() => void> = [];
  private unpresence?: () => void;

  get response(): ServerResponse {
    return this.options.res;
  }

  constructor(private readonly options: LiveStreamOptions) {
    this.limits = {
      ...LIVE_LIMITS,
      streams: liveStreamLimit(),
      perAccount: livePerAccountLimit(),
      perTenant: livePerTenantLimit(),
      ...options.limits,
    };
    this.now = options.now ?? Date.now;
    this.authority = options.authority;
    this.tenant = options.authority.find((entry) => entry.tenant !== undefined)?.tenant;
    this.resolvedAt = this.now();
    this.positions = options.hubs.map(() => undefined);
  }

  isDisconnected(): boolean {
    const { req, res } = this.options;
    return Boolean(req.aborted || req.destroyed || res.destroyed || res.writableEnded || res.socket?.destroyed);
  }

  async open(): Promise<void> {
    const { res, req, hubs } = this.options;
    if (this.isDisconnected()) return this.end(undefined);
    req.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      ...this.options.headers,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
      'x-accel-buffering': 'no',
    });
    const done = () => guard('stream', () => this.end(undefined));
    const watch = (
      emitter: { once?(event: string, fn: () => void): unknown; off?(event: string, fn: () => void): unknown } | null | undefined,
      event: string,
    ) => {
      if (!emitter || typeof emitter.once !== 'function') return;
      emitter.once(event, done);
      this.disconnectCleanups.push(() => emitter.off?.(event, done));
    };
    watch(req, 'close');
    watch(req, 'aborted');
    watch(req, 'error');
    watch(res, 'close');
    watch(res, 'error');
    watch(res.socket, 'close');
    watch(res.socket, 'error');
    /* `retry`: a restarted server is back within a second or two (the client's own backoff governs after that). */
    this.writeRaw('retry: 2000\n\n');
    if (this.ended || this.isDisconnected()) return this.end(undefined);
    res.on('drain', () => guard('stream', () => this.flush()));
    const cursors = this.cursorParts();
    const resuming = this.options.cursor !== undefined;
    hubs.forEach((_hub, index) => {
      const tenant = this.authority[index]?.tenant;
      const tap: LiveTap = {
        ...(tenant === undefined ? {} : { tenant }),
        ...(cursors ? { cursor: cursors[index] } : {}),
        ...(resuming || this.options.since === undefined ? {} : { since: this.options.since }),
        authority: async () => (await this.current())[index],
        receive: (delivery, position, replay, primary) => {
          this.positions[index] = position;
          if (replay && delivery.unkeyed) this.wantsReset = true;
          this.add(delivery, primary);
        },
        placed: (position) => {
          this.positions[index] = position;
        },
        reset: (position) => {
          this.positions[index] = position;
          this.wantsReset = true;
          if (this.opened) this.schedule();
        },
        fail: () => this.end('unavailable'),
      };
      this.taps.push(tap);
    });
    /* A cursor that does not fit these databases is another App's, or older than a change of connections: start over. */
    if (this.options.cursor !== undefined && !cursors) this.wantsReset = true;
    try {
      await Promise.all(hubs.map((hub, index) => hub.attach(this.taps[index])));
    } catch {
      return this.end('unavailable');
    }
    if (this.ended || this.isDisconnected()) return this.end(undefined);
    this.opened = true;
    /* Before a replay, hello holds the cursor asked for, or none where none was: a client that drops before the replay's
       change asks for it again. */
    const replaying = Boolean(this.pending || this.wantsReset) && (resuming ? cursors !== undefined : this.options.since !== undefined);
    const off = this.options.off ?? [];
    const presence = this.options.presence;
    this.write('hello', {
      cursor: replaying ? this.options.cursor : this.cursor(),
      ...(off.length ? { off } : {}),
      ...(presence ? { presence: true } : {}),
    });
    if (presence) {
      this.unpresence = presence.registry.subscribe(
        (event) => {
          if (!this.opened || this.ended) return;
          if (event.appId !== presence.appId || event.scopeKey !== presence.scopeKey) return;
          const matched = this.findPresenceGrant(event.table);
          if (!matched) return;
          if (this.options.res.writableLength > this.limits.backlogBytes) return;
          const deliver = () => {
            if (!this.opened || this.ended) return;
            if (this.options.res.writableLength > this.limits.backlogBytes) return;
            const viewers = presence.tabId
              ? presence.registry.viewersFor({
                  appId: event.appId,
                  scopeKey: event.scopeKey,
                  table: event.table,
                  recordKey: event.recordKey,
                  excludeTabId: presence.tabId,
                })
              : event.viewers;
            this.write('presence', {
              table: event.table,
              key: event.recordKey,
              viewers,
            });
          };
          if (matched.grant.scope === true) {
            deliver();
            return;
          }
          const liveKey = parsePresenceKeyToLiveKey(event.recordKey, matched.grant.key);
          if (!liveKey) return;
          void matched.entry
            .probe(matched.physical, [liveKey])
            .then((admitted) => {
              if (admitted.size > 0) deliver();
            })
            .catch(() => {
              /* fail closed on probe failure */
            });
        },
        { appId: presence.appId, scopeKey: presence.scopeKey },
      );
    }
    const jitter = (ms: number, min = 0.8, span = 0.4) =>
      ms >= 5_000 ? Math.max(1_000, Math.round(ms * (min + Math.random() * span))) : ms;
    this.lifetime = setTimeout(() => guard('stream', () => this.end('lifetime')), jitter(this.limits.lifetimeMs));
    this.lifetime.unref?.();
    const scheduleRefresh = () => {
      if (this.ended) return;
      this.refresher = setTimeout(
        () => {
          if (this.ended) return;
          guard('stream', () => this.current(true).catch(() => {}));
          scheduleRefresh();
        },
        jitter(this.limits.authorityMs, 0.85, 0.15),
      );
      this.refresher.unref?.();
    };
    scheduleRefresh();
    if (this.wantsReset || this.pending) this.flush();
  }

  private cursorParts(): string[] | undefined {
    const cursor = this.options.cursor;
    if (cursor === undefined) return undefined;
    const parts = cursor.split('.');
    return parts.length === this.options.hubs.length && parts.every((part) => /^(0|[1-9][0-9]{0,18})$/.test(part)) ? parts : undefined;
  }

  private cursor(): string {
    const parts = this.cursorParts();
    return this.positions.map((position, index) => position?.id ?? parts?.[index] ?? '0').join('.');
  }

  /** The authority, resolved again once stale; a failure ends the stream. */
  private current(scheduled = false): Promise<readonly LiveAuthority[]> {
    if (this.ended) return Promise.reject(new Error('ended'));
    /* The refresher fires one interval after the last resolve, and a timer wakes a hair early or the clock reads a few
       milliseconds short, so a strict comparison found the authority "fresh" and a stream was re-verified only every
       second tick (60 s). A tenth of the interval (a second at 30 s) keeps the stated 30 s. */
    if (!scheduled && this.now() - this.resolvedAt < this.limits.authorityMs - Math.min(1_000, this.limits.authorityMs / 10))
      return Promise.resolve(this.authority);
    this.resolving ??= this.options
      .resolve()
      .then(
        (authority) => {
          if (authority.length !== this.options.hubs.length) throw new Error('The databases this reader reads changed.');
          this.authority = authority;
          this.resolvedAt = this.now();
          return authority;
        },
        (error: unknown) => {
          this.end('authority');
          throw error;
        },
      )
      .finally(() => {
        this.resolving = undefined;
      });
    return this.resolving;
  }

  private add(delivery: LiveDelivery, primary: boolean): void {
    if (!delivery.tables.size) return;
    const pending = (this.pending ??= {
      tables: new Map(),
      self: true,
      primary: false,
    });
    for (const [id, table] of delivery.tables) {
      const known = pending.tables.get(id);
      if (!known) {
        pending.tables.set(id, {
          keys: table.keys === 'many' ? 'many' : new Map(table.keys),
          kinds: new Set(table.kinds),
        });
        continue;
      }
      for (const kind of table.kinds) known.kinds.add(kind);
      if (table.keys === 'many' || known.keys === 'many') known.keys = 'many';
      else {
        for (const [text, key] of table.keys) {
          known.keys.set(text, key);
          if (known.keys.size > LIVE_CHANGE_LIMITS.keys) {
            known.keys = 'many';
            break;
          }
        }
      }
    }
    pending.self &&= delivery.self;
    pending.primary ||= primary;
    if (this.opened) this.schedule();
  }

  private schedule(): void {
    if (this.flushTimer || this.ended) return;
    this.flushTimer = setTimeout(
      () =>
        guard('stream', () => {
          this.flushTimer = undefined;
          this.flush();
        }),
      this.limits.coalesceMs,
    );
    this.flushTimer.unref?.();
  }

  /** Write what is pending, unless the client has not read what it was sent. */
  private flush(): void {
    if (!this.opened || this.ended) return;
    const { res } = this.options;
    if (res.writableLength > this.limits.backlogBytes) {
      this.stalledSince ??= this.now();
      if (this.now() - this.stalledSince > this.limits.stalledMs) return this.drop();
      /* Asked again shortly, not left to a 'drain' that may never be emitted for this response or to the next
         heartbeat 25 s away: under load a reader that catches up is told what waited at once (G211), and one that
         never does is dropped once the stall limit passes. */
      if (this.pending || this.wantsReset) this.schedule();
      return;
    }
    this.stalledSince = undefined;
    if (this.wantsReset) {
      this.wantsReset = false;
      this.pending = undefined;
      this.write('reset', { cursor: this.cursor() });
      return;
    }
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    const tables: Record<string, { keys: LiveKey[] | 'many'; kinds: string[] }> = {};
    for (const [id, table] of pending.tables)
      tables[id] = {
        keys: table.keys === 'many' ? 'many' : [...table.keys.values()],
        kinds: [...table.kinds].sort(),
      };
    this.write('change', {
      cursor: this.cursor(),
      tables,
      ...(pending.self ? { self: true } : {}),
      ...(pending.primary ? { primary: true } : {}),
    });
  }

  private writeRaw(chunk: string): void {
    const { res } = this.options;
    if (this.isDisconnected()) {
      this.end(undefined);
      return;
    }
    try {
      res.write(chunk, (error?: Error | null) => {
        if (error) guard('stream', () => this.end(undefined));
      });
    } catch {
      this.end(undefined);
    }
  }

  private findPresenceGrant(tableId: string) {
    for (const entry of this.authority) {
      for (const [physical, grant] of entry.tables) {
        if (grant.id === tableId || grant.aliases?.includes(tableId)) {
          return { entry, physical, grant };
        }
      }
    }
    return undefined;
  }

  private write(event: string, data: unknown): void {
    this.writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  heartbeat(): void {
    if (!this.opened || this.ended) return;
    const { res } = this.options;
    if (this.isDisconnected()) return this.end(undefined);
    if (res.writableLength > this.limits.backlogBytes) return this.flush();
    this.writeRaw(': \n\n');
  }

  /* A client that stopped reading: dropped without a word, since a word would wait behind the backlog too. */
  private drop(): void {
    const { res } = this.options;
    this.end(undefined);
    res.destroy();
  }

  end(reason: 'stopping' | 'lifetime' | 'authority' | 'unavailable' | undefined): void {
    if (this.ended) return;
    this.ended = true;
    this.unpresence?.();
    this.unpresence = undefined;
    for (const cleanup of this.disconnectCleanups) cleanup();
    this.disconnectCleanups = [];
    const wasAdmitted = streams.delete(this);
    if (wasAdmitted) {
      const left = (byAccount.get(this.options.account) ?? 1) - 1;
      if (left > 0) byAccount.set(this.options.account, left);
      else byAccount.delete(this.options.account);
      if (this.tenant !== undefined) {
        const tenantLeft = (byTenant.get(this.tenant) ?? 1) - 1;
        if (tenantLeft > 0) byTenant.set(this.tenant, tenantLeft);
        else byTenant.delete(this.tenant);
      }
    }
    const presence = this.options.presence;
    if (presence?.accountId && reason !== 'lifetime') {
      const documentId = this.options.req.headers['x-mistri-document'];
      if (presence.tabId) {
        guard('presence', () =>
          presence.registry.leave({
            appId: presence.appId,
            scopeKey: presence.scopeKey,
            accountId: presence.accountId!,
            tabId: presence.tabId,
            ...(typeof documentId === 'string' ? { documentId } : {}),
          }),
        );
      } else {
        const anotherOpen = [...streams].some(
          (other) =>
            other.options.presence?.registry === presence.registry &&
            other.options.presence.appId === presence.appId &&
            other.options.presence.scopeKey === presence.scopeKey &&
            other.options.presence.accountId === presence.accountId,
        );
        if (!anotherOpen) {
          guard('presence', () =>
            presence.registry.leave({
              appId: presence.appId,
              scopeKey: presence.scopeKey,
              accountId: presence.accountId!,
            }),
          );
        }
      }
    }
    if (!streams.size && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.lifetime) clearTimeout(this.lifetime);
    if (this.refresher) clearTimeout(this.refresher);
    this.options.hubs.forEach((hub, index) => this.taps[index] && hub.detach(this.taps[index]));
    const { res } = this.options;
    if (reason && !res.writableEnded && !res.destroyed) {
      if (this.opened) this.flush();
      res.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
    }
    if (!res.writableEnded) res.end();
  }

  /** Counted against the caps, or returns the reason it was refused. */
  admit(): 'process' | 'account' | 'tenant' | null {
    const limits = this.limits;
    const tenantOver = () => this.tenant !== undefined && limits.perTenant > 0 && (byTenant.get(this.tenant) ?? 0) >= limits.perTenant;
    /* Reclaim any streams whose underlying socket already closed only when a cap would be exceeded. */
    if (streams.size >= limits.streams || (byAccount.get(this.options.account) ?? 0) >= limits.perAccount || tenantOver()) {
      for (const existing of [...streams]) {
        if (existing.isDisconnected()) guard('stream', () => existing.end(undefined));
      }
    }
    if (streams.size >= limits.streams) return 'process';
    if ((byAccount.get(this.options.account) ?? 0) >= limits.perAccount) return 'account';
    if (tenantOver()) return 'tenant';
    streams.add(this);
    byAccount.set(this.options.account, (byAccount.get(this.options.account) ?? 0) + 1);
    if (this.tenant !== undefined) byTenant.set(this.tenant, (byTenant.get(this.tenant) ?? 0) + 1);
    heartbeat ??= setInterval(() => {
      for (const stream of streams) guard('stream', () => stream.heartbeat());
    }, LIVE_LIMITS.heartbeatMs);
    heartbeat.unref?.();
    return null;
  }

  limitDetail(reason: 'process' | 'account' | 'tenant'): string {
    if (reason === 'process')
      return `process stream limit reached (${streams.size}/${this.limits.streams}; set MISTRI_LIVE_MAX_STREAMS to raise it)`;
    if (reason === 'tenant')
      return `per-tenant stream limit reached (${(this.tenant !== undefined ? byTenant.get(this.tenant) : 0) ?? 0}/${this.limits.perTenant}; set MISTRI_LIVE_MAX_STREAMS_PER_TENANT to raise it)`;
    return `per-account stream limit reached (${byAccount.get(this.options.account) ?? 0}/${this.limits.perAccount}; set MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT to raise it)`;
  }
}

/**
 * Answer `/api/live` for a reader whose authority is resolved: the stream, or
 * 503 past the caps. Returns once `hello` is written (or the answer is sent);
 * the stream goes on until it ends.
 */
export async function openLiveStream(options: LiveStreamOptions): Promise<void> {
  const stream = new LiveStream(options);
  if (stream.isDisconnected()) return;
  const refused = stream.admit();
  if (refused) {
    liveFault(`limit (${refused})`, stream.limitDetail(refused));
    const { res } = options;
    const status = refused === 'process' ? 503 : 429;
    res.writeHead(status, {
      ...options.headers,
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'retry-after': String(options.limits?.retryAfterSeconds ?? LIVE_LIMITS.retryAfterSeconds),
    });
    res.end(
      JSON.stringify({
        error: 'Too many pages are following changes right now.',
      }),
    );
    return;
  }
  await stream.open();
}
