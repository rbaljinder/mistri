/**
 * A reply held in memory: what a route sends when it answers a request made
 * inside another (recordCompose.ts). The route is the same code an HTTP
 * request reaches — the same grants, row scope and hidden columns — and
 * writes through `send` as ever; only the bytes stop here instead of on a
 * socket. Just enough of ServerResponse for the reply helpers (reply.ts) and
 * the routes that set a header on the way.
 */
import { EventEmitter } from 'node:events';
import type { OutgoingHttpHeaders, ServerResponse } from 'node:http';

export class CapturedReply {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  /** No request: nothing is compressed, and the whole reply is one JSON body. */
  readonly req = undefined;
  private readonly headers = new Map<string, number | string | readonly string[]>();
  private chunks: Buffer[] = [];
  private capturedText?: string;
  private hasCapturedBody = false;
  private capturedBody: unknown;
  private emitter: EventEmitter | null = null;

  private events(): EventEmitter {
    return (this.emitter ??= new EventEmitter());
  }
  on(event: string | symbol, listener: (...args: unknown[]) => void): this {
    this.events().on(event, listener);
    return this;
  }
  addListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
    this.events().addListener(event, listener);
    return this;
  }
  once(event: string | symbol, listener: (...args: unknown[]) => void): this {
    this.events().once(event, listener);
    return this;
  }
  off(event: string | symbol, listener: (...args: unknown[]) => void): this {
    this.emitter?.off(event, listener);
    return this;
  }
  removeListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
    this.emitter?.removeListener(event, listener);
    return this;
  }
  emit(event: string | symbol, ...args: unknown[]): boolean {
    return this.emitter ? this.emitter.emit(event, ...args) : false;
  }

  setHeader(name: string, value: number | string | readonly string[]): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }
  getHeader(name: string) {
    return this.headers.get(name.toLowerCase());
  }
  hasHeader(name: string) {
    return this.headers.has(name.toLowerCase());
  }
  removeHeader(name: string) {
    this.headers.delete(name.toLowerCase());
  }
  writeHead(status: number, headers?: OutgoingHttpHeaders): this {
    this.statusCode = status;
    for (const [name, value] of Object.entries(headers ?? {})) if (value !== undefined) this.setHeader(name, value as string);
    this.headersSent = true;
    return this;
  }
  write(chunk: Buffer | string): boolean {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.chunks.push(buf);
    return true;
  }
  end(chunk?: Buffer | string): this {
    if (chunk !== undefined) this.write(chunk);
    this.headersSent = true;
    this.writableEnded = true;
    this.emit('finish');
    return this;
  }
  /** Capture an already-frozen JSON payload by reference without JSON stringify/parse round-tripping. */
  captureFrozen(status: number, body: unknown, headers?: OutgoingHttpHeaders): this {
    this.statusCode = status;
    for (const [name, value] of Object.entries(headers ?? {})) if (value !== undefined) this.setHeader(name, value as string);
    this.hasCapturedBody = true;
    this.capturedBody = body;
    this.headersSent = true;
    this.writableEnded = true;
    this.emit('finish');
    return this;
  }
  /** Capture serialized JSON text directly without UTF-8 Buffer encode/decode round-tripping. */
  captureJsonText(status: number, text: string, headers?: OutgoingHttpHeaders): this {
    this.statusCode = status;
    for (const [name, value] of Object.entries(headers ?? {})) if (value !== undefined) this.setHeader(name, value as string);
    this.capturedText = text;
    this.headersSent = true;
    this.writableEnded = true;
    this.emit('finish');
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  /** As the route answered: its status and its JSON, or undefined when it sent nothing. */
  answer(): { status: number; body: unknown } | undefined {
    if (!this.writableEnded) return undefined;
    if (this.hasCapturedBody) return { status: this.statusCode, body: this.capturedBody };
    const text = this.capturedText !== undefined ? this.capturedText : Buffer.concat(this.chunks).toString('utf8');
    try {
      return { status: this.statusCode, body: text ? JSON.parse(text) : null };
    } catch {
      return undefined;
    }
  }

  /** Typed as the response the routes take. */
  asResponse(): ServerResponse {
    return this as unknown as ServerResponse;
  }
}
