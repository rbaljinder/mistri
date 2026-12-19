/**
 * Shared JSON-RPC 2.0, NDJSON framing, bidirectional stdio/stream peer, and
 * Server-Sent Events (SSE) parser.
 *
 * Lives in `@mistriwork/engine` with zero runtime dependencies so Mistri's
 * App MCP server, Observer MCP server, Streamable HTTP MCP client, `mistri acp`
 * agent, and `@mistriwork/acp` host all share one wire codec without crossing
 * package boundaries.
 */
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

type JsonRpcId = string | number;

interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

interface JsonRpcSuccess {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId | null;
  readonly result: unknown;
}

interface JsonRpcFailure {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId | null;
  readonly error: JsonRpcErrorObject;
}

type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;
type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** Standard JSON-RPC 2.0 plus MCP / ACP server-error codes. */
export const JSON_RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  REQUEST_CANCELLED: -32800,
  AUTH_REQUIRED: -32000,
  RESOURCE_NOT_FOUND: -32002,
});

/** Structured error thrown when a JSON-RPC peer returns an error response or a handler fails with a code. */
export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function isJsonRpcRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return 'method' in message && 'id' in message && isJsonRpcId(message.id);
}

function isJsonRpcNotification(message: JsonRpcMessage): message is JsonRpcNotification {
  return 'method' in message && (!('id' in message) || (message as { id?: unknown }).id === undefined);
}

function isJsonRpcResponse(message: JsonRpcMessage): message is JsonRpcResponse {
  return !('method' in message) && ('result' in message || 'error' in message);
}

/**
 * Serialize one JSON-RPC message as a single NDJSON line.
 * JSON.stringify escapes raw `\n`/`\r`, and we also escape U+2028/U+2029 line
 * separators so strict NDJSON readers never split a message mid-object.
 */
export function formatNdjsonLine(message: unknown): string {
  return `${JSON.stringify(message)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}\n`;
}

type ParsedJsonRpcLine =
  | { readonly ok: true; readonly message: JsonRpcMessage }
  | { readonly ok: false; readonly code: number; readonly message: string };

/** Parse and structurally validate one JSON-RPC 2.0 object (no batches, matching MCP & ACP). */
export function parseJsonRpcLine(text: string): ParsedJsonRpcLine {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, code: JSON_RPC_ERRORS.PARSE_ERROR, message: 'Parse error: invalid JSON.' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request: expected a JSON-RPC object.' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.jsonrpc !== '2.0') {
    return { ok: false, code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request: jsonrpc must be "2.0".' };
  }
  if (typeof obj.method === 'string') {
    if (obj.params !== undefined && (obj.params === null || typeof obj.params !== 'object' || Array.isArray(obj.params))) {
      return { ok: false, code: JSON_RPC_ERRORS.INVALID_PARAMS, message: 'Invalid params: expected an object.' };
    }
    if (obj.id === undefined || obj.id === null) {
      return {
        ok: true,
        message: {
          jsonrpc: '2.0',
          method: obj.method,
          ...(obj.params !== undefined ? { params: obj.params as Record<string, unknown> } : {}),
        },
      };
    }
    if (!isJsonRpcId(obj.id)) {
      return { ok: false, code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request: id must be a string or number.' };
    }
    return {
      ok: true,
      message: {
        jsonrpc: '2.0',
        id: obj.id,
        method: obj.method,
        ...(obj.params !== undefined ? { params: obj.params as Record<string, unknown> } : {}),
      },
    };
  }
  if ('result' in obj || 'error' in obj) {
    if (obj.id !== null && !isJsonRpcId(obj.id)) {
      return { ok: false, code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Response: id must be a string, number, or null.' };
    }
    if ('error' in obj) {
      const err = obj.error;
      if (!err || typeof err !== 'object' || Array.isArray(err)) {
        return { ok: false, code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Response: error must be an object.' };
      }
      const e = err as Record<string, unknown>;
      if (typeof e.code !== 'number' || typeof e.message !== 'string') {
        return {
          ok: false,
          code: JSON_RPC_ERRORS.INVALID_REQUEST,
          message: 'Invalid Response: error requires numeric code and string message.',
        };
      }
      return {
        ok: true,
        message: {
          jsonrpc: '2.0',
          id: obj.id,
          error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) },
        },
      };
    }
    return { ok: true, message: { jsonrpc: '2.0', id: obj.id, result: obj.result } };
  }
  return { ok: false, code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request: missing method, result, or error.' };
}

interface JsonRpcPeerOptions {
  readonly input: Readable;
  readonly output: { write(chunk: string): unknown };
  /** Handle inbound requests sent by the remote peer (returns JSON-serializable result or throws `JsonRpcError`). */
  readonly onRequest?: (method: string, params: Record<string, unknown>, id: JsonRpcId) => Promise<unknown> | unknown;
  /** Handle inbound notifications sent by the remote peer. */
  readonly onNotification?: (method: string, params: Record<string, unknown>) => Promise<void> | void;
  /** Optional observer for protocol parse/framing errors on incoming lines. */
  readonly onProtocolError?: (error: JsonRpcError, rawLine: string) => void;
  /** Default timeout in ms for outbound requests (0 or omitted disables default timeout). */
  readonly defaultTimeoutMs?: number;
}

interface JsonRpcPeer {
  /** Aborts as soon as the transport closes, before inbound handlers drain. */
  readonly signal: AbortSignal;
  /** Send an outbound JSON-RPC request and await its matched response. */
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<T>;
  /** Send an outbound JSON-RPC notification (no id, no reply expected). */
  notify(method: string, params?: Record<string, unknown>): void;
  /** Stop reading, reject any remaining in-flight outbound requests, and mark the peer closed. */
  close(reason?: string | Error): void;
  /** Resolves once the input stream closes and all inbound handlers drain. */
  readonly closed: Promise<void>;
}

// A write can fail after the reader has already closed. Keep one guard for the
// lifetime of the writable, dropping each peer's callback on its own shutdown.
// A reused stream never accumulates listeners or retains a closed peer.
const outputGuards = new WeakMap<NodeJS.WritableStream, Set<() => void>>();
function guardOutput(output: NodeJS.WritableStream) {
  const clients = new Set<() => void>();
  const onError = () => {
    for (const notify of clients) notify();
  };
  output.on('error', onError);
  output.once('close', () => {
    output.removeListener('error', onError);
    outputGuards.delete(output);
    onError();
  });
  outputGuards.set(output, clients);
  return clients;
}

function watchOutput(writer: JsonRpcPeerOptions['output'], fail: () => void) {
  const output = writer as NodeJS.WritableStream;
  if (typeof output.on !== 'function' || typeof output.once !== 'function' || typeof output.removeListener !== 'function') return;
  const watchers = outputGuards.get(output) ?? guardOutput(output);
  watchers.add(fail);
  return () => watchers.delete(fail);
}

/**
 * Bidirectional NDJSON JSON-RPC 2.0 peer over any readable/writable stream pair.
 * Supports concurrent outbound calls and inbound callbacks (required by ACP and MCP stdio).
 */
export function createJsonRpcPeer(options: JsonRpcPeerOptions): JsonRpcPeer {
  const lifetime = new AbortController();
  let nextId = 0;
  let isClosed = false;
  let closedError: Error | undefined;
  const pending = new Map<
    JsonRpcId,
    {
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
      cleanup: () => void;
    }
  >();
  const inflightInbound = new Set<Promise<void>>();

  const writeMessage = (message: unknown) => {
    if (isClosed) return;
    // Serialization errors belong to the individual message. A broken
    // transport invalidates all outstanding calls, even when a notification fails.
    const line = formatNdjsonLine(message);
    try {
      options.output.write(line);
    } catch {
      outputFailed();
    }
  };

  const rejectAllPending = (reason: Error) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.cleanup();
      entry.reject(reason);
    }
  };

  const handleInboundRequest = (req: JsonRpcRequest) => {
    const task = (async () => {
      if (!options.onRequest) {
        writeMessage({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: JSON_RPC_ERRORS.METHOD_NOT_FOUND, message: `Method not found: ${req.method}` },
        });
        return;
      }
      try {
        const result = await options.onRequest(req.method, req.params ?? {}, req.id);
        writeMessage({ jsonrpc: '2.0', id: req.id, result: result === undefined ? null : result });
      } catch (err) {
        const rpcErr =
          err instanceof JsonRpcError
            ? err
            : new JsonRpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
        writeMessage({
          jsonrpc: '2.0',
          id: req.id,
          error: {
            code: rpcErr.code,
            message: rpcErr.message,
            ...(rpcErr.data !== undefined ? { data: rpcErr.data } : {}),
          },
        });
      }
    })();
    inflightInbound.add(task);
    void task.finally(() => inflightInbound.delete(task));
  };

  const handleInboundNotification = (notif: JsonRpcNotification) => {
    if (!options.onNotification) return;
    const task = Promise.resolve()
      .then(() => options.onNotification!(notif.method, notif.params ?? {}))
      .catch(() => {});
    inflightInbound.add(task);
    void task.finally(() => inflightInbound.delete(task));
  };

  const reader = createInterface({ input: options.input, crlfDelay: Infinity });
  reader.on('line', (line) => {
    if (isClosed) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    const parsed = parseJsonRpcLine(trimmed);
    if (!parsed.ok) {
      const err = new JsonRpcError(parsed.code, parsed.message);
      options.onProtocolError?.(err, trimmed);
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: parsed.code, message: parsed.message } });
      return;
    }
    const msg = parsed.message;
    if (isJsonRpcResponse(msg)) {
      if (msg.id === null) return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      entry.cleanup();
      if ('error' in msg) {
        entry.reject(new JsonRpcError(msg.error.code, msg.error.message, msg.error.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (isJsonRpcRequest(msg)) {
      handleInboundRequest(msg);
      return;
    }
    if (isJsonRpcNotification(msg)) {
      handleInboundNotification(msg);
    }
  });

  function outputFailed() {
    close(new JsonRpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, 'JSON-RPC output failed. Work may have started.', { reason: 'output_failed' }));
  }
  const unwatch = watchOutput(options.output, outputFailed);
  function close(reason?: string | Error) {
    if (isClosed) return;
    isClosed = true;
    closedError = reason instanceof Error ? reason : new JsonRpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, reason ?? 'JSON-RPC peer closed.');
    unwatch?.();
    rejectAllPending(closedError);
    lifetime.abort();
    reader.close();
  }
  const closed = new Promise<void>((resolve) => {
    reader.once('close', () => {
      close('JSON-RPC transport closed.');
      void Promise.allSettled([...inflightInbound]).then(() => resolve());
    });
    reader.on('error', () => close('JSON-RPC input failed.'));
  });
  if ('destroyed' in options.output && options.output.destroyed) outputFailed();

  return Object.freeze({
    signal: lifetime.signal,
    request<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      reqOptions?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
    ): Promise<T> {
      if (isClosed) {
        return Promise.reject(closedError ?? new JsonRpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, 'JSON-RPC peer is closed.'));
      }
      const signal = reqOptions?.signal;
      if (signal?.aborted) {
        return Promise.reject(new JsonRpcError(JSON_RPC_ERRORS.REQUEST_CANCELLED, `Request "${method}" was cancelled.`));
      }
      const id = ++nextId;
      const timeoutMs = reqOptions?.timeoutMs ?? options.defaultTimeoutMs ?? 0;
      return new Promise<T>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          if (!pending.delete(id)) return;
          cleanup();
          reject(new JsonRpcError(JSON_RPC_ERRORS.REQUEST_CANCELLED, `Request "${method}" was cancelled.`));
        };
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (!pending.delete(id)) return;
            cleanup();
            reject(new JsonRpcError(JSON_RPC_ERRORS.INTERNAL_ERROR, `Request "${method}" timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
          timer.unref?.();
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        pending.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
          cleanup,
        });
        try {
          writeMessage({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          });
        } catch (err) {
          pending.delete(id);
          cleanup();
          reject(err);
        }
      });
    },
    notify(method: string, params?: Record<string, unknown>): void {
      if (isClosed) return;
      writeMessage({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      });
    },
    close,
    closed,
  });
}

interface SseEvent {
  readonly event?: string;
  readonly id?: string;
  readonly data: string;
}

/**
 * Parse a complete Server-Sent Events (`text/event-stream`) payload into discrete events.
 * Used by Streamable HTTP MCP clients to read JSON-RPC messages delivered over SSE.
 */
export function parseSseMessages(body: string): SseEvent[] {
  const events: SseEvent[] = [];
  const lines = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let event: string | undefined;
  let id: string | undefined;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length === 0) {
      event = undefined;
      return;
    }
    events.push({
      ...(event ? { event } : {}),
      ...(id !== undefined ? { id } : {}),
      data: dataLines.join('\n'),
    });
    event = undefined;
    dataLines = [];
  };

  for (const line of lines) {
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'id' && !value.includes('\0')) id = value;
    else if (field === 'data') dataLines.push(value);
  }
  flush();
  return events;
}
