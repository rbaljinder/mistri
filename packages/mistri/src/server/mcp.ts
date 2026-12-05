/**
 * Server-only package entry, `@mistriwork/mistri/mcp`: first-class Model Context
 * Protocol (MCP) client (`createMcpClient`, `createStreamableHttpMcpTransport`),
 * recursive JSON Schema validation (`validateJsonSchema`, `sanitizeMcpInputSchema`),
 * agent tool adaptation (`mcpToolsToAgentTools`), and scoped loopback MCP bridges
 * (`createScopedMcpBridge`, `createAppMcpBridgeConfig`) for passing least-privilege
 * Mistri tools into ACP coding agents.
 *
 * Never import this module into a browser bundle or App manifest.
 */
export { MCP_EXTENSIONS, MCP_LATEST_VERSION, MCP_PROTOCOL_VERSIONS } from './mcp/mcpTypes.js';
export type {
  AcpHttpMcpServerConfig,
  McpClient,
  McpClientTransport,
  McpConnectionInfo,
  McpContentBlock,
  McpPromptArgument,
  McpPromptDescriptor,
  McpPromptMessage,
  McpPromptResult,
  McpProtocolVersion,
  McpResourceContent,
  McpResourceDescriptor,
  McpResourceTemplate,
  McpServerCapabilities,
  McpServerInfo,
  McpToolAnnotations,
  McpToolCallResult,
  McpToolDescriptor,
} from './mcp/mcpTypes.js';
export { McpSchemaError, sanitizeMcpInputSchema, validateJsonSchema } from './mcp/mcpSchema.js';
export { createMcpClient, createStreamableHttpMcpTransport, flattenMcpContent, McpHttpError } from './mcp/mcpClient.js';
export type { CreateMcpClientOptions, StreamableHttpTransportOptions } from './mcp/mcpClient.js';
export { createAppMcpBridgeConfig, createScopedMcpBridge, mcpToolsToAgentTools } from './mcp/mcpAgentBridge.js';
export type {
  McpToolsToAgentToolsOptions,
  ScopedMcpBridge,
  ScopedMcpBridgeOptions,
  ScopedMcpResourceProvider,
} from './mcp/mcpAgentBridge.js';
