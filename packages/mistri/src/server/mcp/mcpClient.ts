/**
 * First-class MCP client supporting both Streamable HTTP (routed through
 * Mistri's SSRF-protected `egress.requestRaw`) and pluggable transports
 * (such as `@mistriwork/acp`'s stdio transport or in-memory test doubles).
 *
 * Protocol support:
 * - MCP `2026-07-28` stateless `server/discover` + per-request `MCP-Protocol-Version`
 *   and `_meta` capability/extension signaling.
 * - Automatic fallback to `2025-11-25` / `2025-06-18` / `2025-03-26` `initialize` +
 *   `notifications/initialized` handshake with `Mcp-Session-Id` tracking and DELETE cleanup.
 * - Streamable HTTP response decoding for both `application/json` and `text/event-stream` (SSE).
 * - Automatic `nextCursor` pagination for `tools/list`, `resources/list`,
 *   `resources/templates/list`, and `prompts/list`.
 */
import { DEFAULT_POLICY, requestRaw, type EgressPolicy } from '@mistriwork/engine/adapters/http/egress.js';
import { JSON_RPC_ERRORS, JsonRpcError, parseJsonRpcLine, parseSseMessages } from '@mistriwork/engine/server/jsonrpc.js';
import { validateExternalEndpointUrl } from '../../shared/appAssistantExternal.js';
import { sanitizeMcpInputSchema } from './mcpSchema.js';
import {
  MCP_LATEST_VERSION,
  MCP_PROTOCOL_VERSIONS,
  type McpClient,
  type McpClientTransport,
  type McpConnectionInfo,
  type McpContentBlock,
  type McpPromptDescriptor,
  type McpPromptMessage,
  type McpResourceContent,
  type McpResourceDescriptor,
  type McpResourceTemplate,
  type McpServerCapabilities,
  type McpServerInfo,
  type McpToolAnnotations,
  type McpToolDescriptor,
} from './mcpTypes.js';

const DEFAULT_CLIENT_INFO = Object.freeze({ name: 'mistri', version: '1.3.0' });
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_MAX_TOOLS = 256;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_HTTP_MAX_BYTES = 1024 * 1024;

export interface StreamableHttpTransportOptions {
  /** Target MCP endpoint URL (`https:` or loopback `http:`). */
  readonly url: string;
  /** Extra request headers (e.g., `Authorization: Bearer ...`). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional Mistri egress policy override (SSRF & redirect rules still apply). */
  readonly egressPolicy?: Partial<EgressPolicy>;
  /** Optional observer for server-pushed JSON-RPC notifications received inside SSE replies. */
  readonly onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Initial protocol version header value (updated after `connect()`). */
  readonly protocolVersion?: string;
}

export class McpHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly wwwAuthenticate?: string,
  ) {
    super(message);
    this.name = 'McpHttpError';
  }
}

/**
 * Create a Streamable HTTP `McpClientTransport` backed by Mistri's SSRF-protected
 * `requestRaw`, decoding both `application/json` and `text/event-stream` responses
 * and preserving `Mcp-Session-Id` across requests.
 */
export function createStreamableHttpMcpTransport(options: StreamableHttpTransportOptions): McpClientTransport {
  const target = validateExternalEndpointUrl(options.url, 'mcp.url');
  const policy: EgressPolicy = {
    ...DEFAULT_POLICY,
    insecure: target.protocol === 'http:',
    allowLinkLocal: false,
    timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    maxBytes: DEFAULT_HTTP_MAX_BYTES,
    ...options.egressPolicy,
  };
  let nextId = 0;
  let sessionId: string | undefined;
  let negotiatedVersion = options.protocolVersion ?? MCP_LATEST_VERSION;

  const baseHeaders = (protocolVersion?: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'content-length' || lower === 'content-type' || lower === 'accept') continue;
      out[lower] = v;
    }
    out.accept = 'application/json, text/event-stream';
    out['mcp-protocol-version'] = protocolVersion ?? negotiatedVersion;
    if (sessionId) out['mcp-session-id'] = sessionId;
    return out;
  };

  const decodeRpcResponse = (
    expectedId: number,
    contentType: string,
    text: string,
  ): { readonly found: true; readonly result: unknown } | { readonly found: false } => {
    if (/^text\/event-stream\b/i.test(contentType)) {
      const events = parseSseMessages(text);
      for (const evt of events) {
        if (!evt.data.trim()) continue;
        const parsed = parseJsonRpcLine(evt.data);
        if (!parsed.ok) continue;
        const msg = parsed.message;
        if ('method' in msg && !('id' in msg)) {
          options.onNotification?.(msg.method, msg.params ?? {});
          continue;
        }
        if (!('method' in msg) && msg.id === expectedId) {
          if ('error' in msg) throw new JsonRpcError(msg.error.code, msg.error.message, msg.error.data);
          return { found: true, result: msg.result };
        }
      }
      return { found: false };
    }
    if (!text.trim()) return { found: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('MCP server returned invalid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('MCP server returned a non-object JSON-RPC response.');
    }
    const rpc = parsed as { error?: { code?: unknown; message?: unknown; data?: unknown }; result?: unknown };
    if (rpc.error && typeof rpc.error === 'object') {
      throw new JsonRpcError(
        typeof rpc.error.code === 'number' ? rpc.error.code : JSON_RPC_ERRORS.INTERNAL_ERROR,
        typeof rpc.error.message === 'string' ? rpc.error.message : 'MCP JSON-RPC error.',
        rpc.error.data,
      );
    }
    return { found: true, result: rpc.result };
  };

  return {
    get sessionId() {
      return sessionId;
    },
    async request(method, params, reqOpts) {
      const id = ++nextId;
      if (reqOpts?.protocolVersion) negotiatedVersion = reqOpts.protocolVersion;
      const reply = await requestRaw(
        target,
        {
          method: 'POST',
          headers: baseHeaders(reqOpts?.protocolVersion),
          body: {
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          },
          kind: 'http',
          ...(reqOpts?.signal ? { signal: reqOpts.signal } : {}),
        },
        policy,
      );
      if (reply.headers['mcp-session-id']) sessionId = reply.headers['mcp-session-id'];
      if (reply.headers['mcp-protocol-version']) negotiatedVersion = reply.headers['mcp-protocol-version'];
      if (reply.status < 200 || reply.status >= 300) {
        throw new McpHttpError(reply.status, `MCP server returned HTTP ${reply.status} for ${method}.`, reply.headers['www-authenticate']);
      }
      const decoded = decodeRpcResponse(id, reply.contentType, reply.text);
      if (!decoded.found) {
        throw new Error(`MCP server answered HTTP ${reply.status} without a JSON-RPC result for ${method}.`);
      }
      return decoded.result;
    },
    async notify(method, params, reqOpts) {
      const reply = await requestRaw(
        target,
        {
          method: 'POST',
          headers: baseHeaders(reqOpts?.protocolVersion),
          body: {
            jsonrpc: '2.0',
            method,
            ...(params !== undefined ? { params } : {}),
          },
          kind: 'http',
          ...(reqOpts?.signal ? { signal: reqOpts.signal } : {}),
        },
        policy,
      );
      if (reply.headers['mcp-session-id']) sessionId = reply.headers['mcp-session-id'];
    },
    async close() {
      if (!sessionId) return;
      const closing = sessionId;
      sessionId = undefined;
      try {
        await requestRaw(
          target,
          {
            method: 'DELETE',
            headers: { ...baseHeaders(), 'mcp-session-id': closing },
            discard: true,
            kind: 'http',
          },
          { ...policy, timeoutMs: Math.min(policy.timeoutMs, 3_000) },
        );
      } catch {
        // Best-effort session teardown: ignore network/405 errors on stateless servers.
      }
    },
  };
}

export interface CreateMcpClientOptions {
  /** Streamable HTTP target URL (`https:` or loopback `http:`). Mutually exclusive with `transport`. */
  readonly url?: string;
  /** Extra HTTP headers for Streamable HTTP (e.g. `Authorization`). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional egress policy override for Streamable HTTP. */
  readonly egressPolicy?: Partial<EgressPolicy>;
  /** Custom transport (e.g., stdio transport from `@mistriwork/acp` or in-memory test double). */
  readonly transport?: McpClientTransport;
  /** Client identity advertised during `initialize`. */
  readonly clientInfo?: { readonly name: string; readonly version: string };
  /** Client capabilities / extensions advertised to the server. */
  readonly capabilities?: Readonly<Record<string, unknown>>;
  /** Optional notification hook for SSE / bidirectional notifications. */
  readonly onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Skip `server/discover` and go directly to legacy `initialize` when talking to known 2025 servers. */
  readonly preferLegacyInitialize?: boolean;
  /** Proceed without failing `connect()` if a minimal stateless server does not implement `server/discover` or `initialize`. */
  readonly allowStatelessFallback?: boolean;
  /**
   * 2026-07-28 stateless HTTP fast-path: send `tools/list`, `tools/call`, etc. directly
   * in 1 round-trip without a prior handshake, automatically falling back to `initialize`
   * + `notifications/initialized` and retrying once if the server requires a session.
   */
  readonly statelessFirst?: boolean;
}

function parseAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  const out: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } = {};
  if (typeof a.title === 'string' && a.title.trim()) out.title = a.title.trim().slice(0, 128);
  if (typeof a.readOnlyHint === 'boolean') out.readOnlyHint = a.readOnlyHint;
  if (typeof a.destructiveHint === 'boolean') out.destructiveHint = a.destructiveHint;
  if (typeof a.idempotentHint === 'boolean') out.idempotentHint = a.idempotentHint;
  if (typeof a.openWorldHint === 'boolean') out.openWorldHint = a.openWorldHint;
  return Object.keys(out).length ? out : undefined;
}

function parseToolDescriptor(raw: unknown): McpToolDescriptor | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 128) return undefined;
  const annotations = parseAnnotations(item.annotations);
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 128) : annotations?.title;
  const description = typeof item.description === 'string' && item.description.trim() ? item.description.trim().slice(0, 1024) : undefined;
  const inputSchema = sanitizeMcpInputSchema(item.inputSchema);
  const outputSchema =
    item.outputSchema && typeof item.outputSchema === 'object' && !Array.isArray(item.outputSchema)
      ? (item.outputSchema as Record<string, unknown>)
      : undefined;
  const _meta =
    item._meta && typeof item._meta === 'object' && !Array.isArray(item._meta) ? (item._meta as Record<string, unknown>) : undefined;
  return {
    name: item.name.trim(),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
    ...(annotations ? { annotations } : {}),
    ...(_meta ? { _meta } : {}),
  };
}

function parseContentBlocks(raw: unknown): McpContentBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: McpContentBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const part = item as Record<string, unknown>;
    if (part.type === 'text' && typeof part.text === 'string') {
      out.push({ type: 'text', text: part.text });
    } else if ((part.type === 'image' || part.type === 'audio') && typeof part.data === 'string' && typeof part.mimeType === 'string') {
      out.push({ type: part.type, data: part.data, mimeType: part.mimeType });
    } else if (part.type === 'resource' && part.resource && typeof part.resource === 'object' && !Array.isArray(part.resource)) {
      const r = part.resource as Record<string, unknown>;
      if (typeof r.uri === 'string') {
        out.push({
          type: 'resource',
          resource: {
            uri: r.uri,
            ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType } : {}),
            ...(typeof r.text === 'string' ? { text: r.text } : {}),
            ...(typeof r.blob === 'string' ? { blob: r.blob } : {}),
          },
        });
      }
    } else if (part.type === 'resource_link' && typeof part.uri === 'string') {
      out.push({
        type: 'resource_link',
        uri: part.uri,
        ...(typeof part.name === 'string' ? { name: part.name } : {}),
        ...(typeof part.title === 'string' ? { title: part.title } : {}),
        ...(typeof part.mimeType === 'string' ? { mimeType: part.mimeType } : {}),
      });
    }
  }
  return out;
}

/** Flatten MCP content blocks + optional structuredContent into a compact plain-text string. */
export function flattenMcpContent(content: readonly McpContentBlock[], structuredContent?: unknown): string {
  const parts = content
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'resource') return block.resource.text ?? `[resource ${block.resource.uri}]`;
      if (block.type === 'resource_link') return `[resource ${block.uri}${block.title ? `: ${block.title}` : ''}]`;
      return `[${block.type} ${block.mimeType}]`;
    })
    .filter(Boolean);
  if (parts.length) return parts.join('\n');
  if (structuredContent !== undefined) return JSON.stringify(structuredContent);
  return '';
}

function parseServerInfo(raw: unknown): McpServerInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const info = raw as Record<string, unknown>;
  if (typeof info.name !== 'string') return undefined;
  return {
    name: info.name,
    version: typeof info.version === 'string' ? info.version : '0.0.0',
    ...(typeof info.title === 'string' ? { title: info.title } : {}),
  };
}

function parseCapabilities(raw: unknown): McpServerCapabilities {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cap = raw as Record<string, unknown>;
  const pick = (key: string) =>
    cap[key] && typeof cap[key] === 'object' && !Array.isArray(cap[key]) ? (cap[key] as Record<string, unknown>) : undefined;
  return {
    ...(pick('tools') ? { tools: pick('tools') } : {}),
    ...(pick('resources') ? { resources: pick('resources') } : {}),
    ...(pick('prompts') ? { prompts: pick('prompts') } : {}),
    ...(pick('completions') ? { completions: pick('completions') } : {}),
    ...(pick('extensions') ? { extensions: pick('extensions') } : {}),
  };
}

/**
 * Create a first-class MCP client supporting `2026-07-28` (`server/discover`) and
 * `2025-*` (`initialize`) servers over Streamable HTTP or any custom transport.
 */
export function createMcpClient(options: CreateMcpClientOptions): McpClient {
  if (!options.transport && !options.url) {
    throw new Error('createMcpClient requires either `url` or `transport`.');
  }
  const transport =
    options.transport ??
    createStreamableHttpMcpTransport({
      url: options.url!,
      headers: options.headers,
      egressPolicy: options.egressPolicy,
      onNotification: options.onNotification,
    });
  const clientInfo = options.clientInfo ?? DEFAULT_CLIENT_INFO;
  let connected: McpConnectionInfo | undefined;
  let connectPromise: Promise<McpConnectionInfo> | undefined;

  const shouldFallbackToInitialize = (err: unknown): boolean => {
    if (err instanceof JsonRpcError) {
      return err.code === JSON_RPC_ERRORS.METHOD_NOT_FOUND || err.code === JSON_RPC_ERRORS.INVALID_REQUEST;
    }
    if (err instanceof McpHttpError) {
      return err.status === 400 || err.status === 404 || err.status === 405;
    }
    return false;
  };

  const performConnect = async (signal?: AbortSignal): Promise<McpConnectionInfo> => {
    // 1. Try 2026-07-28 stateless `server/discover` unless caller prefers legacy handshake.
    if (!options.preferLegacyInitialize) {
      try {
        const res = (await transport.request(
          'server/discover',
          options.capabilities ? { _meta: { capabilities: options.capabilities } } : {},
          { signal, protocolVersion: MCP_LATEST_VERSION },
        )) as Record<string, unknown> | undefined;
        if (res && typeof res === 'object') {
          const version =
            typeof res.protocolVersion === 'string' && res.protocolVersion.trim() ? res.protocolVersion.trim() : MCP_LATEST_VERSION;
          return {
            protocolVersion: version,
            serverInfo: parseServerInfo(res.serverInfo),
            capabilities: parseCapabilities(res.capabilities),
            ...(typeof res.instructions === 'string' ? { instructions: res.instructions } : {}),
            ...(transport.sessionId ? { sessionId: transport.sessionId } : {}),
          };
        }
      } catch (err) {
        if (!shouldFallbackToInitialize(err)) throw err;
      }
    }

    // 2. Fallback to 2025-11-25 `initialize` + `notifications/initialized`.
    const legacyVersion = MCP_PROTOCOL_VERSIONS[MCP_PROTOCOL_VERSIONS.length - 2];
    let initRes: Record<string, unknown> | undefined;
    try {
      initRes = (await transport.request(
        'initialize',
        {
          protocolVersion: legacyVersion,
          capabilities: options.capabilities ?? {},
          clientInfo,
        },
        { signal, protocolVersion: legacyVersion },
      )) as Record<string, unknown> | undefined;
    } catch (err) {
      if (options.allowStatelessFallback && shouldFallbackToInitialize(err)) {
        return {
          protocolVersion: MCP_LATEST_VERSION,
          capabilities: { tools: {} },
          ...(transport.sessionId ? { sessionId: transport.sessionId } : {}),
        };
      }
      throw err;
    }

    const negotiated =
      initRes && typeof initRes === 'object' && typeof initRes.protocolVersion === 'string' ? initRes.protocolVersion : legacyVersion;

    if (transport.notify) {
      try {
        await transport.notify('notifications/initialized', {}, { signal, protocolVersion: negotiated });
      } catch {
        // Some minimal stateless servers reject or ignore `notifications/initialized`; proceed.
      }
    }

    return {
      protocolVersion: negotiated,
      serverInfo: parseServerInfo(initRes?.serverInfo),
      capabilities: parseCapabilities(initRes?.capabilities),
      ...(initRes && typeof initRes.instructions === 'string' ? { instructions: initRes.instructions } : {}),
      ...(transport.sessionId ? { sessionId: transport.sessionId } : {}),
    };
  };

  const ensureConnected = async (signal?: AbortSignal): Promise<McpConnectionInfo> => {
    if (connected) return connected;
    if (!connectPromise) {
      connectPromise = performConnect(signal)
        .then((info) => {
          connected = info;
          return info;
        })
        .catch((err) => {
          connectPromise = undefined;
          throw err;
        });
    }
    return connectPromise;
  };

  const needsSessionHandshake = (err: unknown): boolean => {
    if (err instanceof McpHttpError) return err.status === 400;
    if (err instanceof JsonRpcError) {
      return (
        err.code === JSON_RPC_ERRORS.INVALID_REQUEST ||
        err.code === JSON_RPC_ERRORS.RESOURCE_NOT_FOUND ||
        /initializ|session/i.test(err.message)
      );
    }
    return false;
  };

  const requestWithConnection = async (method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    if (options.statelessFirst && !connected) {
      try {
        return await transport.request(method, params, { signal, protocolVersion: MCP_LATEST_VERSION });
      } catch (err) {
        if (!needsSessionHandshake(err)) throw err;
        const info = await ensureConnected(signal);
        return transport.request(method, params, { signal, protocolVersion: info.protocolVersion });
      }
    }
    const info = await ensureConnected(signal);
    return transport.request(method, params, { signal, protocolVersion: info.protocolVersion });
  };

  const paginate = async <T>(
    method: string,
    field: string,
    parse: (raw: unknown) => T | undefined,
    opts?: { readonly signal?: AbortSignal; readonly maxPages?: number; readonly maxItems?: number },
  ): Promise<T[]> => {
    const maxPages = Math.max(1, Math.min(opts?.maxPages ?? DEFAULT_MAX_PAGES, 100));
    const maxItems = opts?.maxItems ?? DEFAULT_MAX_TOOLS;
    const items: T[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < maxPages; page++) {
      const raw = (await requestWithConnection(method, cursor ? { cursor } : {}, opts?.signal)) as Record<string, unknown> | undefined;
      const list = raw && Array.isArray(raw[field]) ? (raw[field] as unknown[]) : [];
      for (const entry of list) {
        const parsed = parse(entry);
        if (parsed) {
          items.push(parsed);
          if (items.length >= maxItems) return items;
        }
      }
      const next = raw && typeof raw.nextCursor === 'string' && raw.nextCursor.trim() ? raw.nextCursor : undefined;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return items;
  };

  return Object.freeze<McpClient>({
    connect: ensureConnected,
    async ping(signal) {
      await requestWithConnection('ping', {}, signal);
    },
    async listTools(opts) {
      return paginate('tools/list', 'tools', parseToolDescriptor, opts);
    },
    async callTool(name, args = {}, opts) {
      const params: Record<string, unknown> = {
        name,
        arguments: args,
        ...(opts?.meta ? { _meta: opts.meta } : {}),
      };
      const raw = (await requestWithConnection('tools/call', params, opts?.signal)) as Record<string, unknown> | undefined;
      const content = parseContentBlocks(raw?.content);
      const structuredContent = raw && 'structuredContent' in raw ? raw.structuredContent : undefined;
      const isError = Boolean(raw?.isError);
      const _meta =
        raw?._meta && typeof raw._meta === 'object' && !Array.isArray(raw._meta) ? (raw._meta as Record<string, unknown>) : undefined;
      const text = flattenMcpContent(content, structuredContent) || (raw ? JSON.stringify(raw) : '');
      return {
        content,
        ...(structuredContent !== undefined ? { structuredContent } : {}),
        isError,
        text,
        ...(_meta ? { _meta } : {}),
      };
    },
    async listResources(opts) {
      return paginate<McpResourceDescriptor>(
        'resources/list',
        'resources',
        (raw) => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
          const r = raw as Record<string, unknown>;
          if (typeof r.uri !== 'string' || typeof r.name !== 'string') return undefined;
          return {
            uri: r.uri,
            name: r.name,
            ...(typeof r.title === 'string' ? { title: r.title } : {}),
            ...(typeof r.description === 'string' ? { description: r.description } : {}),
            ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType } : {}),
            ...(typeof r.size === 'number' ? { size: r.size } : {}),
          };
        },
        opts,
      );
    },
    async listResourceTemplates(opts) {
      return paginate<McpResourceTemplate>(
        'resources/templates/list',
        'resourceTemplates',
        (raw) => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
          const r = raw as Record<string, unknown>;
          if (typeof r.uriTemplate !== 'string' || typeof r.name !== 'string') return undefined;
          return {
            uriTemplate: r.uriTemplate,
            name: r.name,
            ...(typeof r.title === 'string' ? { title: r.title } : {}),
            ...(typeof r.description === 'string' ? { description: r.description } : {}),
            ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType } : {}),
          };
        },
        opts,
      );
    },
    async readResource(uri, opts) {
      const info = await ensureConnected(opts?.signal);
      const raw = (await transport.request('resources/read', { uri }, { signal: opts?.signal, protocolVersion: info.protocolVersion })) as
        | Record<string, unknown>
        | undefined;
      const list = raw && Array.isArray(raw.contents) ? raw.contents : [];
      const out: McpResourceContent[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const c = item as Record<string, unknown>;
        if (typeof c.uri !== 'string') continue;
        out.push({
          uri: c.uri,
          ...(typeof c.mimeType === 'string' ? { mimeType: c.mimeType } : {}),
          ...(typeof c.text === 'string' ? { text: c.text } : {}),
          ...(typeof c.blob === 'string' ? { blob: c.blob } : {}),
        });
      }
      return out;
    },
    async listPrompts(opts) {
      return paginate<McpPromptDescriptor>(
        'prompts/list',
        'prompts',
        (raw) => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
          const p = raw as Record<string, unknown>;
          if (typeof p.name !== 'string') return undefined;
          const args = Array.isArray(p.arguments)
            ? p.arguments
                .filter((a): a is Record<string, unknown> =>
                  Boolean(a && typeof a === 'object' && typeof (a as { name?: unknown }).name === 'string'),
                )
                .map((a) => ({
                  name: a.name as string,
                  ...(typeof a.description === 'string' ? { description: a.description } : {}),
                  ...(typeof a.required === 'boolean' ? { required: a.required } : {}),
                }))
            : undefined;
          return {
            name: p.name,
            ...(typeof p.title === 'string' ? { title: p.title } : {}),
            ...(typeof p.description === 'string' ? { description: p.description } : {}),
            ...(args ? { arguments: args } : {}),
          };
        },
        opts,
      );
    },
    async getPrompt(name, args, opts) {
      const info = await ensureConnected(opts?.signal);
      const raw = (await transport.request(
        'prompts/get',
        { name, ...(args && Object.keys(args).length ? { arguments: args } : {}) },
        { signal: opts?.signal, protocolVersion: info.protocolVersion },
      )) as Record<string, unknown> | undefined;
      const messages: McpPromptMessage[] = [];
      if (raw && Array.isArray(raw.messages)) {
        for (const m of raw.messages) {
          if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
          const msg = m as Record<string, unknown>;
          if (msg.role !== 'user' && msg.role !== 'assistant') continue;
          const blocks = parseContentBlocks([msg.content]);
          if (blocks[0]) messages.push({ role: msg.role, content: blocks[0] });
        }
      }
      return {
        ...(raw && typeof raw.description === 'string' ? { description: raw.description } : {}),
        messages,
      };
    },
    async close() {
      connected = undefined;
      connectPromise = undefined;
      await transport.close?.();
    },
  });
}
