/**
 * Bridges between MCP servers/clients and Mistri's `@mistriwork/mistri/agents`
 * harness and ACP sessions:
 *
 * 1. `mcpToolsToAgentTools`: adapts an `McpClient`'s discovered tools into
 *    Mistri `ToolDefinition` objects with full JSON Schema preservation,
 *    annotation-aware authority defaults, and role scoping.
 * 2. `createScopedMcpBridge`: starts a scoped, loopback-only Streamable HTTP
 *    MCP server authenticated by an ephemeral 256-bit bearer token, exposing
 *    selected Mistri `ToolDefinition`s and resources to an external ACP agent
 *    (Claude Code, Codex, Gemini CLI) strictly under one `AgentPrincipal`.
 * 3. `createAppMcpBridgeConfig`: formats an existing Mistri App `/$mcp` URL
 *    and scoped bearer token as an ACP `session/new.mcpServers` HTTP entry.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JSON_RPC_ERRORS, parseJsonRpcLine } from '@mistriwork/engine/server/jsonrpc.js';
import { readBounded } from '@mistriwork/engine/server/http/reply.js';
import {
  createMemoryArtifactStore,
  defineTool,
  toolDefinitionToSpec,
  type AgentPrincipal,
  type AgentToolContext,
  type ArtifactStore,
  type SandboxAdapter,
  type ToolAuthority,
  type ToolDefinition,
  type ToolRunResult,
} from '../agents/agentPrimitives.js';
import { validateJsonSchema } from './mcpSchema.js';
import {
  MCP_LATEST_VERSION,
  MCP_PROTOCOL_VERSIONS,
  type AcpHttpMcpServerConfig,
  type McpClient,
  type McpResourceContent,
  type McpResourceDescriptor,
  type McpToolDescriptor,
} from './mcpTypes.js';

const BRIDGE_BODY_LIMIT = 1024 * 1024;

export interface McpToolsToAgentToolsOptions {
  /** Optional prefix (`<namespace>__<tool>`) so multiple MCP servers never collide. */
  readonly namespace?: string;
  /** Optional allowlist of remote MCP tool names. */
  readonly allowTools?: readonly string[];
  /** Optional denylist of remote MCP tool names. */
  readonly denyTools?: readonly string[];
  /** Roles allowed to invoke the adapted tools. */
  readonly roles?: readonly string[];
  /**
   * Authority policy for adapted tools:
   * - `'proposal'` (default, safest): every remote tool requires approval unless overridden.
   * - `'auto-from-annotations'`: tools explicitly advertising `readOnlyHint: true` get `'readOnly'`; all others get `'proposal'`.
   * - `'readOnly'` / `'user'`: apply uniformly to every adapted tool.
   */
  readonly authority?: ToolAuthority | 'auto-from-annotations';
  /** Maximum inline characters before offloading to `ArtifactStore`. */
  readonly maxInlineChars?: number;
  /** Signal used for the initial `listTools` discovery call. */
  readonly signal?: AbortSignal;
}

function normalizeToolName(raw: string, namespace?: string): string {
  const cleanTool = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[^a-z]+/, 't_')
    .slice(0, 44);
  if (!namespace) return cleanTool.slice(0, 64);
  const cleanNs = namespace
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[^a-z]+/, 'm_')
    .slice(0, 18);
  return `${cleanNs}__${cleanTool}`.slice(0, 64);
}

function resolveAdaptedAuthority(descriptor: McpToolDescriptor, policy: McpToolsToAgentToolsOptions['authority']): ToolAuthority {
  if (policy === 'auto-from-annotations') {
    return descriptor.annotations?.readOnlyHint === true ? 'readOnly' : 'proposal';
  }
  return policy ?? 'proposal';
}

/**
 * Discover tools from a connected `McpClient` and convert them into Mistri
 * `ToolDefinition` objects ready for `defineAgent({ tools })` / `runAgentTurn`.
 */
export async function mcpToolsToAgentTools(
  client: McpClient,
  options: McpToolsToAgentToolsOptions = {},
): Promise<readonly ToolDefinition[]> {
  const descriptors = await client.listTools({ signal: options.signal });
  const allow = options.allowTools ? new Set(options.allowTools) : undefined;
  const deny = options.denyTools ? new Set(options.denyTools) : undefined;
  const used = new Set<string>();
  const tools: ToolDefinition[] = [];

  for (const desc of descriptors) {
    if (allow && !allow.has(desc.name)) continue;
    if (deny && deny.has(desc.name)) continue;
    let name = normalizeToolName(desc.name, options.namespace);
    if (used.has(name)) {
      const hash = createHash('sha256').update(desc.name).digest('hex').slice(0, 6);
      name = `${name.slice(0, 57)}_${hash}`;
    }
    used.add(name);
    const authority = resolveAdaptedAuthority(desc, options.authority);
    const labelPrefix = options.namespace ? `${options.namespace}: ` : '';
    const tool = defineTool({
      name,
      description: desc.description ?? `Invoke MCP tool "${desc.name}".`,
      jsonSchema: desc.inputSchema,
      authority,
      ...(desc.annotations
        ? {
            annotations: {
              ...(desc.annotations.readOnlyHint !== undefined ? { readOnlyHint: desc.annotations.readOnlyHint } : {}),
              ...(desc.annotations.destructiveHint !== undefined ? { destructiveHint: desc.annotations.destructiveHint } : {}),
              ...(desc.annotations.idempotentHint !== undefined ? { idempotentHint: desc.annotations.idempotentHint } : {}),
              ...(desc.annotations.openWorldHint !== undefined ? { openWorldHint: desc.annotations.openWorldHint } : {}),
            },
          }
        : {}),
      ...(options.roles ? { roles: options.roles } : {}),
      ...(options.maxInlineChars !== undefined ? { maxInlineChars: options.maxInlineChars } : {}),
      async run(input, ctx) {
        const res = await client.callTool(desc.name, input, { signal: ctx.signal });
        if (res.isError) {
          throw new Error(res.text || `MCP tool "${desc.name}" returned an error.`);
        }
        return {
          label: `${labelPrefix}${desc.title ?? desc.name}`,
          summary: res.structuredContent !== undefined ? res.structuredContent : { text: res.text },
        };
      },
    });
    tools.push(tool);
  }
  return tools;
}

export interface ScopedMcpResourceProvider {
  readonly descriptor: McpResourceDescriptor;
  readonly roles?: readonly string[];
  read(principal: AgentPrincipal, signal: AbortSignal): Promise<McpResourceContent> | McpResourceContent;
}

export interface ScopedMcpBridgeOptions {
  /** Logical name shown to the ACP agent in `mcpServers`. */
  readonly name: string;
  /** Principal whose roles govern which tools & resources are exposed and passed to every `run()`. */
  readonly principal: AgentPrincipal;
  /** Mistri `ToolDefinition`s to expose over the scoped MCP bridge. */
  readonly tools: readonly ToolDefinition[];
  /** Optional read-only resources to expose alongside tools. */
  readonly resources?: readonly ScopedMcpResourceProvider[];
  /** Optional shared server-side capabilities injected into `AgentToolContext`. */
  readonly sandbox?: SandboxAdapter;
  readonly artifacts?: ArtifactStore;
  readonly query?: AgentToolContext['query'];
  readonly readRecord?: AgentToolContext['readRecord'];
  /** Optional authorization / approval hook invoked before any bridged tool executes. */
  readonly beforeTool?: (
    tool: ToolDefinition,
    input: Record<string, unknown>,
    principal: AgentPrincipal,
  ) => Promise<{ readonly allow: boolean; readonly reason?: string } | void> | { readonly allow: boolean; readonly reason?: string } | void;
  /** Server version advertised in `serverInfo` (defaults to `'1.3.0'`). */
  readonly version?: string;
  /** Optional instructions returned in `server/discover` and `initialize`. */
  readonly instructions?: string;
}

export interface ScopedMcpBridge {
  /** Loopback URL (`http://127.0.0.1:<port>/mcp`). */
  readonly url: string;
  /** Ephemeral per-bridge 256-bit bearer token. */
  readonly token: string;
  /** Ready-to-pass HTTP headers (`Authorization: Bearer <token>`). */
  readonly headers: Readonly<Record<string, string>>;
  /** Ready-to-pass ACP `session/new.mcpServers` entry. */
  readonly mcpServerConfig: AcpHttpMcpServerConfig;
  /** Stop the loopback server and revoke the ephemeral token immediately. */
  close(): Promise<void>;
}

function hasRole(required: readonly string[] | undefined, principal: AgentPrincipal): boolean {
  if (!required || required.length === 0) return true;
  return required.some((r) => principal.roles.includes(r));
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function constantTimeEquals(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function writeJson(res: ServerResponse, status: number, body?: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(text ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    'content-length': String(Buffer.byteLength(text)),
    ...extraHeaders,
  });
  res.end(text);
}

/**
 * Start a loopback-only Streamable HTTP MCP server exposing a curated, role-scoped
 * set of Mistri `ToolDefinition`s and resources to an external ACP coding agent.
 *
 * Security invariants:
 * - Listens strictly on `127.0.0.1:0` (never reachable off-host).
 * - Requires a fresh per-bridge 256-bit bearer token checked in constant time.
 * - Enforces `Host` header against the bound loopback port (prevents DNS rebinding).
 * - Only lists and executes tools/resources permitted for `options.principal.roles`.
 */
export async function createScopedMcpBridge(options: ScopedMcpBridgeOptions): Promise<ScopedMcpBridge> {
  const token = randomBytes(32).toString('base64url');
  const artifacts = options.artifacts ?? createMemoryArtifactStore();
  const allowedTools = new Map<string, ToolDefinition>();
  for (const tool of options.tools) {
    if (hasRole(tool.roles, options.principal)) {
      allowedTools.set(tool.name, tool);
    }
  }
  const allowedResources = new Map<string, ScopedMcpResourceProvider>();
  for (const res of options.resources ?? []) {
    if (hasRole(res.roles, options.principal)) {
      allowedResources.set(res.descriptor.uri, res);
    }
  }

  let closed = false;
  let boundPort = 0;

  const isAllowedHost = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false;
    return hostHeader === `127.0.0.1:${boundPort}` || hostHeader === `localhost:${boundPort}`;
  };

  const authenticate = (req: IncomingMessage): boolean => {
    const raw = req.headers.authorization;
    if (typeof raw !== 'string') return false;
    const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
    if (!match) return false;
    return constantTimeEquals(match[1]!, token);
  };

  const serverCapabilities = () => ({
    tools: {},
    ...(allowedResources.size > 0 ? { resources: {} } : {}),
  });

  const serverInfo = { name: `mistri-bridge:${options.name}`, version: options.version ?? '1.3.0' };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (closed) {
      writeJson(res, 503, { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.INTERNAL_ERROR, message: 'Bridge closed.' } });
      return;
    }
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/mcp') {
      writeJson(res, 404, { error: 'not_found' });
      return;
    }
    if (!isAllowedHost(req.headers.host)) {
      writeJson(res, 403, { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Host not allowed.' } });
      return;
    }
    if (!authenticate(req)) {
      writeJson(
        res,
        401,
        { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.AUTH_REQUIRED, message: 'Valid bearer token required.' } },
        { 'www-authenticate': 'Bearer' },
      );
      return;
    }
    if (req.method === 'DELETE') {
      writeJson(res, 204);
      return;
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, undefined, { allow: 'POST, DELETE' });
      return;
    }
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      writeJson(res, 415, {
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Expected application/json.' },
      });
      return;
    }
    const rawBody = await readBounded(req, BRIDGE_BODY_LIMIT);
    if (!rawBody) {
      writeJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Body too large.' } });
      return;
    }
    const parsed = parseJsonRpcLine(rawBody.toString('utf8'));
    if (!parsed.ok) {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: parsed.code, message: parsed.message } });
      return;
    }
    const msg = parsed.message;
    if (!('method' in msg)) {
      writeJson(res, 202);
      return;
    }
    if (!('id' in msg)) {
      writeJson(res, 202);
      return;
    }

    const id = msg.id;
    const params = msg.params ?? {};
    const reply = (result: unknown, version: string = MCP_LATEST_VERSION) =>
      writeJson(res, 200, { jsonrpc: '2.0', id, result }, { 'mcp-protocol-version': version });
    const fail = (code: number, message: string) => writeJson(res, 200, { jsonrpc: '2.0', id, error: { code, message } });

    const ac = new AbortController();
    const onClose = () => ac.abort();
    req.once('close', onClose);

    try {
      switch (msg.method) {
        case 'server/discover':
          return reply(
            {
              protocolVersion: MCP_LATEST_VERSION,
              capabilities: serverCapabilities(),
              serverInfo,
              ...(options.instructions ? { instructions: options.instructions } : {}),
            },
            MCP_LATEST_VERSION,
          );
        case 'initialize': {
          const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
          const negotiated = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_LATEST_VERSION;
          return reply(
            {
              protocolVersion: negotiated,
              capabilities: serverCapabilities(),
              serverInfo,
              ...(options.instructions ? { instructions: options.instructions } : {}),
            },
            negotiated,
          );
        }
        case 'ping':
          return reply({});
        case 'tools/list': {
          const tools = [...allowedTools.values()].map((tool) => {
            const spec = toolDefinitionToSpec(tool);
            return {
              name: tool.name,
              description: tool.description,
              inputSchema: spec.input_schema,
              annotations: {
                readOnlyHint: tool.annotations?.readOnlyHint ?? tool.authority === 'readOnly',
                ...(tool.annotations?.destructiveHint !== undefined ? { destructiveHint: tool.annotations.destructiveHint } : {}),
                ...(tool.annotations?.idempotentHint !== undefined ? { idempotentHint: tool.annotations.idempotentHint } : {}),
                openWorldHint: tool.annotations?.openWorldHint ?? false,
              },
            };
          });
          return reply({ tools });
        }
        case 'tools/call': {
          const toolName = typeof params.name === 'string' ? params.name : '';
          const tool = allowedTools.get(toolName);
          if (!tool) {
            return reply({
              content: [{ type: 'text', text: `Unknown or unauthorized tool: ${toolName}` }],
              isError: true,
            });
          }
          let validated: Record<string, unknown>;
          try {
            const schema = toolDefinitionToSpec(tool).input_schema;
            validated = validateJsonSchema(schema, params.arguments ?? {}, `tool "${toolName}"`);
          } catch (err) {
            return reply({
              content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
              isError: true,
            });
          }
          if (options.beforeTool) {
            const decision = await options.beforeTool(tool, validated, options.principal);
            if (decision && decision.allow === false) {
              return reply({
                content: [{ type: 'text', text: decision.reason ?? `Tool "${toolName}" was refused.` }],
                isError: true,
              });
            }
          }
          const ctx: AgentToolContext = {
            principal: options.principal,
            signal: ac.signal,
            artifacts,
            sandbox: options.sandbox,
            query: options.query,
            readRecord: options.readRecord,
          };
          try {
            const raw = await tool.run(validated, ctx);
            const structured: ToolRunResult =
              raw && typeof raw === 'object' && 'summary' in raw ? (raw as ToolRunResult) : { summary: raw ?? null };
            const payload = structured.summary ?? null;
            const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
            return reply({
              content: [{ type: 'text', text }],
              ...(payload !== null && typeof payload === 'object' ? { structuredContent: payload } : {}),
              isError: false,
            });
          } catch (err) {
            return reply({
              content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
              isError: true,
            });
          }
        }
        case 'resources/list':
          return reply({ resources: [...allowedResources.values()].map((r) => r.descriptor) });
        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : '';
          const provider = allowedResources.get(uri);
          if (!provider) return fail(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, `Resource not found: ${uri}`);
          const content = await provider.read(options.principal, ac.signal);
          return reply({ contents: [content] });
        }
        default:
          return fail(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
      }
    } finally {
      req.removeListener('close', onClose);
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      writeJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.INTERNAL_ERROR, message: 'Internal error.' } });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  boundPort = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${boundPort}/mcp`;
  const authHeader = `Bearer ${token}`;
  const headers = Object.freeze({ Authorization: authHeader });
  const mcpServerConfig: AcpHttpMcpServerConfig = Object.freeze({
    type: 'http',
    name: options.name,
    url,
    headers: Object.freeze([Object.freeze({ name: 'Authorization', value: authHeader })]),
  });

  return Object.freeze({
    url,
    token,
    headers,
    mcpServerConfig,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  });
}

/**
 * Format an existing Mistri App `/$mcp` endpoint and scoped bearer token as an
 * ACP `session/new.mcpServers` HTTP entry.
 */
export function createAppMcpBridgeConfig(options: {
  readonly name: string;
  readonly url: string;
  readonly token: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}): AcpHttpMcpServerConfig {
  const headers: Array<{ readonly name: string; readonly value: string }> = [{ name: 'Authorization', value: `Bearer ${options.token}` }];
  for (const [name, value] of Object.entries(options.extraHeaders ?? {})) {
    if (name.toLowerCase() === 'authorization') continue;
    headers.push({ name, value });
  }
  return Object.freeze({
    type: 'http',
    name: options.name,
    url: options.url,
    headers: Object.freeze(headers),
  });
}
