# @mistriwork/acp

Agent Client Protocol (ACP) host runtime, stdio MCP client, and coding-agent presets for [mistri](https://mistriwork.dev) Apps — zero extra runtime dependencies.

## What is in it

- **`createAcpClient`**: Full ACP v1 JSON-RPC 2.0 client over stdio subprocesses (or custom streams), with strict allowlisted child environments, detached process-group teardown, `SandboxAdapter` delegation for `fs/*` and `terminal/*`, and `PermissionBroker` integration for `session/request_permission`.
- **`createAcpAgentRuntime`**: Implements `@mistriwork/mistri/agents`'s `ExternalAgentRuntime`, folding ACP `session/update` notifications into Mistri's normalized `AgentEvent` stream (`text`, `reasoning`, `tool_call`, `tool_call_update`, `plan`, `diff`, `permission_request`, `permission_resolved`, `mode_changed`, `done`).
- **`createStdioMcpClient` / `createStdioMcpTransport`**: Spawns workspace-local stdio MCP servers with allowlisted environments and wraps them in `@mistriwork/mistri/mcp`'s `createMcpClient`.
- **Presets**: `claudeCodeAcp()`, `codexAcp()`, `geminiAcp()`, and `customAcp()`.
