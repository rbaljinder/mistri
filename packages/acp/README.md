# @mistriwork/acp

Agent Client Protocol (ACP) host runtime, stdio MCP client, and coding-agent presets for [mistri](https://mistriwork.dev) Apps — zero extra runtime dependencies.

## What is in it

- **`createAcpClient`**: Full ACP v1 JSON-RPC 2.0 client over stdio subprocesses (or custom streams), with strict allowlisted child environments, detached process-group teardown, `SandboxAdapter` delegation for `fs/*` and `terminal/*`, and `PermissionBroker` integration for `session/request_permission`.
- **`createAcpAgentRuntime`**: Implements `@mistriwork/mistri/agents`'s `ExternalAgentRuntime`, folding ACP `session/update` notifications into Mistri's normalized `AgentEvent` stream (`text`, `reasoning`, `tool_call`, `tool_call_update`, `plan`, `diff`, `permission_request`, `permission_resolved`, `mode_changed`, `done`).
- **`createStdioMcpClient` / `createStdioMcpTransport`**: Spawns workspace-local stdio MCP servers with allowlisted environments and wraps them in `@mistriwork/mistri/mcp`'s `createMcpClient`.
- **Presets**: `claudeCodeAcp()`, `codexAcp()`, `geminiAcp()`, and `customAcp()`.

## Embedding the client

Import `createAcpClient` from `@mistriwork/acp/client` for an isolated Node bundle. The client entry uses the shared JSON-RPC transport without loading the server agents. The full package entry remains available for MCP and runtime adapters.

A broker receives the validated `request.options` and ordered `request.diffs` for each ACP permission request. Each diff includes the path, previous text when provided and replacement text. Keep the review private. The legacy `diff` field holds only the first replacement.

The client requires an exact decision by default. A missing option, repeated ID or ambiguous kind cancels the request. A one-time decision never creates a persistent choice. Setting `strictPermissions: false` lets a persistent decision select a one-time choice when that is all the adapter offers. An approved edit can cover one matching write of the reviewed contents. Hosts must still enforce filesystem permissions through the sandbox.

If the adapter input pipe fails, pending and future requests on that peer reject with a JSON-RPC error whose `data.reason` is `output_failed`. The transport cancels outstanding permission requests and contains late pipe errors during shutdown. Call `client.close()` to release subprocess resources. Check the workspace before retrying a prompt because actions may already have started. A lost response is never permission to repeat a write.

The Claude and Codex presets look for `claude-agent-acp` and `codex-acp`. The corresponding npm packages are `@agentclientprotocol/claude-agent-acp` and `@agentclientprotocol/codex-acp`.
