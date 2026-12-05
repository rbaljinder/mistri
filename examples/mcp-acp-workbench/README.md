# MCP + ACP Agent Workbench Sample

A self-contained, end-to-end sample demonstrating Mistri's first-class **MCP** (`@mistriwork/mistri/mcp`, App MCP `/$mcp`) and **ACP** (`@mistriwork/acp`, `createMistriAcpAgentSession`, `mistri acp`) support working together across real SQLite, live HTTP, and spawned subprocesses.

## What It Demonstrates

1. **Declarative Mistri App + App MCP (`/$mcp`)** ([app/app.ts](./app/app.ts), [app/commands.ts](./app/commands.ts)):
   - Exposes `workspace` reads, `mistri://` resources, prompt templates, and the transactional `logRun` command on `/api/apps/workbench/v1/$mcp` over MCP `2026-07-28`.
2. **Streamable HTTP MCP Client (`@mistriwork/mistri/mcp`)**:
   - Connects via `createMcpClient` to the live `/$mcp` endpoint, discovers tools with `readOnlyHint`/`destructiveHint` annotations, reads `mistri://` resources, and inspects prompts.
3. **Native Agent + Mid-Turn Approval Queue (`@mistriwork/mistri/agents`)**:
   - Bridges `/$mcp` tools via `mcpToolsToAgentTools(..., { authority: 'auto-from-annotations' })`.
   - Runs a turn under `createPermissionBroker({ mode: 'ask' })`: read-only MCP tools run immediately, while the mutating `logRun` command suspends mid-turn into the pending approval queue, resumes on `broker.resolve(...)`, and commits to SQLite.
4. **Spawned ACP v1 Subprocess + Workspace Sandbox (`@mistriwork/acp`)** ([acp-worker.ts](./acp-worker.ts)):
   - Spawns a real child process speaking ACP v1 over stdio NDJSON, passing the live `/$mcp` server via `createAppMcpBridgeConfig`.
   - Enforces `plan` -> `ask` mode switching via `session/set_mode`, delegates `fs/read_text_file` & `fs/write_text_file` to `@mistriwork/acp`'s `createWorkspaceSandbox`, caches `allow_always` across turns, emits inline `diff` events, and preserves multi-turn conversation history.
5. **Mistri as an ACP Agent (`mistri acp`)**:
   - Spawns the real `mistri acp` CLI over stdio and invokes `/docs` and `/check`.

## Run It

```sh
npx tsx examples/mcp-acp-workbench/demo.ts
```

Or run the automated end-to-end test:

```sh
node --import tsx --test test/mcp-acp-workbench-sample.test.ts
```
