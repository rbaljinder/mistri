/**
 * Model Context Protocol (MCP) types and version/extension constants shared by
 * Mistri's MCP client (`@mistriwork/mistri/mcp`), App MCP server (`$mcp` and
 * `--app-mcp`), Dev Observer MCP server, and `@mistriwork/acp`.
 */

/** MCP protocol revisions understood by Mistri servers and clients, oldest to newest. */
export const MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];
export const MCP_LATEST_VERSION: McpProtocolVersion = '2026-07-28';

/** Official MCP 2026-07-28 extension identifiers. */
export const MCP_EXTENSIONS = Object.freeze({
  TASKS: 'io.modelcontextprotocol/tasks',
  APPS: 'io.modelcontextprotocol/ui',
  SKILLS: 'io.modelcontextprotocol/skills',
});

export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: McpToolAnnotations;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export type McpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'audio'; readonly data: string; readonly mimeType: string }
  | {
      readonly type: 'resource';
      readonly resource: { readonly uri: string; readonly mimeType?: string; readonly text?: string; readonly blob?: string };
    }
  | { readonly type: 'resource_link'; readonly uri: string; readonly name?: string; readonly title?: string; readonly mimeType?: string };

export interface McpToolCallResult {
  readonly content: readonly McpContentBlock[];
  readonly structuredContent?: unknown;
  readonly isError: boolean;
  /** Convenience flattened plain-text representation of `content` for model consumption. */
  readonly text: string;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface McpResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
}

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface McpPromptDescriptor {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly arguments?: readonly McpPromptArgument[];
}

export interface McpPromptMessage {
  readonly role: 'user' | 'assistant';
  readonly content: McpContentBlock;
}

export interface McpPromptResult {
  readonly description?: string;
  readonly messages: readonly McpPromptMessage[];
}

export interface McpServerInfo {
  readonly name: string;
  readonly version: string;
  readonly title?: string;
}

export interface McpServerCapabilities {
  readonly tools?: Readonly<Record<string, unknown>>;
  readonly resources?: Readonly<Record<string, unknown>>;
  readonly prompts?: Readonly<Record<string, unknown>>;
  readonly completions?: Readonly<Record<string, unknown>>;
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface McpConnectionInfo {
  readonly protocolVersion: string;
  readonly serverInfo?: McpServerInfo;
  readonly capabilities: McpServerCapabilities;
  readonly instructions?: string;
  readonly sessionId?: string;
}

/**
 * Low-level transport seam implemented by Streamable HTTP (built in),
 * stdio subprocesses (`@mistriwork/acp`), or in-memory test doubles.
 */
export interface McpClientTransport {
  /** Send one JSON-RPC request and return its decoded `result` (throwing `JsonRpcError` or `Error` on failure). */
  request(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly protocolVersion?: string },
  ): Promise<unknown>;
  /** Send a JSON-RPC notification (no response expected). */
  notify?(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly protocolVersion?: string },
  ): Promise<void> | void;
  /** Optional current session identifier negotiated over HTTP (`Mcp-Session-Id`). */
  readonly sessionId?: string;
  /** Close the underlying connection/session cleanly. */
  close?(): Promise<void> | void;
}

export interface McpClient {
  /** Discover server capabilities (`2026-07-28` `server/discover` with automatic `2025-*` `initialize` fallback). */
  connect(signal?: AbortSignal): Promise<McpConnectionInfo>;
  /** Health-check the MCP server. */
  ping(signal?: AbortSignal): Promise<void>;
  /** List all tools, following `nextCursor` pagination automatically. */
  listTools(options?: { readonly signal?: AbortSignal; readonly maxPages?: number }): Promise<readonly McpToolDescriptor[]>;
  /** Invoke one tool by name with validated JSON arguments. */
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal; readonly meta?: Record<string, unknown> },
  ): Promise<McpToolCallResult>;
  /** List static resources exposed by the server, following pagination. */
  listResources(options?: { readonly signal?: AbortSignal; readonly maxPages?: number }): Promise<readonly McpResourceDescriptor[]>;
  /** List URI templates for parameterized resources exposed by the server. */
  listResourceTemplates(options?: { readonly signal?: AbortSignal; readonly maxPages?: number }): Promise<readonly McpResourceTemplate[]>;
  /** Read one resource by URI. */
  readResource(uri: string, options?: { readonly signal?: AbortSignal }): Promise<readonly McpResourceContent[]>;
  /** List prompts exposed by the server, following pagination. */
  listPrompts(options?: { readonly signal?: AbortSignal; readonly maxPages?: number }): Promise<readonly McpPromptDescriptor[]>;
  /** Fetch one rendered prompt by name and arguments. */
  getPrompt(name: string, args?: Record<string, string>, options?: { readonly signal?: AbortSignal }): Promise<McpPromptResult>;
  /** Close any negotiated session or underlying transport. */
  close(): Promise<void>;
}

/**
 * ACP-compatible HTTP MCP server configuration object passed to `session/new.mcpServers`.
 * Headers use ACP's `{ name, value }[]` tuple representation rather than a plain object.
 */
export interface AcpHttpMcpServerConfig {
  readonly type: 'http';
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}
