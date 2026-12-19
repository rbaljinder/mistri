/**
 * Headless command and endpoint bindings for `@mistriwork/ui/workspace.js`.
 *
 * Bridges `RangeGrid` batch edits, `Presence` lease heartbeats, and
 * `Discussion` comment threads to Mistri headless command runners (`useCommand`)
 * or signed-in custom routes without coupling `@mistriwork/ui` to the browser
 * runtime bundle.
 */
import type { Message, Participant } from './collaboration.js';
import type { GridEdit } from './ranges.js';

/** Minimal command-runner contract matching Mistri's headless `useCommand().run`. */
export type HeadlessCommandRunner<TInput, TResult = unknown> = (input: TInput) => Promise<TResult>;

/** Options for {@link createRangeGridCommitter}. */
export interface RangeGridCommitterOptions<T, TInput, TResult = unknown> {
  /** Execute one validated command payload (for example, `useCommand('update_cells').run`). */
  readonly run: HeadlessCommandRunner<TInput, TResult>;
  /** Build the command input for one batch of `RangeGrid` edits. */
  readonly buildInput: (changes: readonly GridEdit<T>[]) => TInput;
  /** Maximum number of cell edits per command call. Defaults to `50`. */
  readonly batchSize?: number;
  /** Optional hook invoked after all batches commit successfully. */
  readonly onCommitted?: (results: readonly TResult[], changes: readonly GridEdit<T>[]) => Promise<void> | void;
}

/**
 * Create an `onCommit` handler for `<RangeGrid />` that chunks edits into
 * bounded Mistri command calls and invokes `onCommitted` once all succeed.
 */
export function createRangeGridCommitter<T, TInput, TResult = unknown>(
  options: RangeGridCommitterOptions<T, TInput, TResult>,
): (changes: GridEdit<T>[]) => Promise<void> {
  const size = Math.max(1, Math.floor(options.batchSize ?? 50));
  return async (changes: GridEdit<T>[]) => {
    if (!changes.length) return;
    const results: TResult[] = [];
    for (let offset = 0; offset < changes.length; offset += size) {
      const slice = changes.slice(offset, offset + size);
      results.push(await options.run(options.buildInput(slice)));
    }
    await options.onCommitted?.(results, changes);
  };
}

/** Fetch-compatible function signature for custom presence/discussion transports. */
export type WorkspaceFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Options for {@link createPresenceTransport}. */
export interface PresenceTransportOptions {
  /** Signed-in presence route URL (e.g. `/api/routes/presence`). */
  readonly endpoint: string;
  /** Optional custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: WorkspaceFetch;
  /** Optional extra headers merged into every presence request. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional callback receiving the latest server peer list on every lease refresh. */
  readonly onPeers?: (peers: Participant[]) => void;
}

/**
 * Create a `publish` callback for `usePresence(record, editing, publish)` that
 * exchanges advisory presence leases over a signed-in Mistri JSON route and
 * forwards returned peers to `onPeers`.
 */
export function createPresenceTransport(options: PresenceTransportOptions): {
  publish: (record: string, editing: boolean) => Promise<void>;
  abort: () => void;
} {
  let controller: AbortController | undefined;
  const fetcher = options.fetch ?? globalThis.fetch;

  return {
    async publish(record: string, editing: boolean): Promise<void> {
      controller?.abort();
      controller = new AbortController();
      const response = await fetcher(options.endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...options.headers },
        body: JSON.stringify({ record, editing }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Presence request failed (${response.status})`);
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const data = (await response.json()) as { peers?: Participant[] } | Participant[];
        const peers = Array.isArray(data) ? data : Array.isArray(data?.peers) ? data.peers : undefined;
        if (peers) options.onPeers?.(peers);
      }
    },
    abort(): void {
      controller?.abort();
      controller = undefined;
    },
  };
}

/** Options for {@link createDiscussionTransport}. */
export interface DiscussionTransportOptions<TSendInput = { text: string; mentions: string[] }, TResult = unknown> {
  /** Execute the comment-creation command (for example, `useCommand('add_comment').run`). */
  readonly run: HeadlessCommandRunner<TSendInput, TResult>;
  /** Map `(text, mentions)` from `<Discussion onSend={...} />` into the command's input shape. */
  readonly buildInput?: (text: string, mentions: string[]) => TSendInput;
  /** Optional loader invoked after sending to refresh the thread's messages. */
  readonly reload?: () => Promise<readonly Message[] | void> | void;
}

/**
 * Create an `onSend` handler for `<Discussion />` backed by a Mistri command.
 * Any command refusal rejects so `<Discussion />` preserves the viewer's draft.
 */
export function createDiscussionTransport<TSendInput = { text: string; mentions: string[] }, TResult = unknown>(
  options: DiscussionTransportOptions<TSendInput, TResult>,
): (text: string, mentions: string[]) => Promise<void> {
  const build = options.buildInput ?? ((text: string, mentions: string[]) => ({ text, mentions }) as TSendInput);
  return async (text: string, mentions: string[]) => {
    await options.run(build(text, mentions));
    await options.reload?.();
  };
}
