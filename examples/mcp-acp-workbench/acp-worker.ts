/**
 * Standalone ACP v1 coding-agent subprocess built on `createMistriAcpAgentSession`.
 *
 * Spawned over stdio by `@mistriwork/acp` (`createAcpClient` / `createAcpAgentRuntime`).
 * Demonstrates:
 * - Receiving Mistri's App MCP server (`/$mcp`) dynamically via `session/new.mcpServers`
 * - Delegating file reads/writes back to the ACP host's `SandboxAdapter` (`fs/*`)
 * - Enforcing `plan` / `ask` / `auto` modes with persistent per-session `PermissionBroker`
 * - Retaining multi-turn conversation history across `session/prompt` calls
 */
import { createMistriAcpAgentSession, defineAgent } from '@mistriwork/mistri/agents';
import type { AssistantModel, ModelBlock } from '@mistriwork/mistri/agents';

function latestUserText(messages: readonly { role: string; content: string | readonly ModelBlock[] }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user' && typeof m.content === 'string') return m.content;
  }
  return '';
}

function collectToolResults(messages: readonly { role: string; content: string | readonly ModelBlock[] }[]): Array<{
  id: string;
  content: string;
  isError: boolean;
}> {
  const out: Array<{ id: string; content: string; isError: boolean }> = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (block.type === 'tool_result') {
        out.push({
          id: String(block.tool_use_id ?? ''),
          content: String(block.content ?? ''),
          isError: block.is_error === true,
        });
      }
    }
  }
  return out;
}

function createScriptedWorkbenchModel(): AssistantModel {
  return {
    async stream(request, sink) {
      const onText = typeof sink === 'function' ? sink : (sink.onText ?? (() => undefined));
      const prompt = latestUserText(request.messages).toLowerCase();
      const results = collectToolResults(request.messages);
      const priorUserCount = request.messages.filter((m) => m.role === 'user' && typeof m.content === 'string').length - 1;
      const listWorkspacesTool = request.tools.find((t) => /list_.*workspace/i.test(t.name));
      const readFileTool = request.tools.find((t) => t.name === 'workspace_read_file');
      const writeFileTool = request.tools.find((t) => t.name === 'workspace_write_file');

      const replyText = (text: string) => {
        onText(text);
        return {
          content: [{ type: 'text', text }] as ModelBlock[],
          stopReason: 'end_turn',
          usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 },
        };
      };

      // Turn 1: Inspect README.md via fs/read_text_file, query live App MCP, then attempt write (blocked in plan mode).
      if (prompt.includes('inspect and draft')) {
        if (results.length === 0 && readFileTool && listWorkspacesTool) {
          return {
            content: [
              { type: 'tool_use', id: 'call_read', name: readFileTool.name, input: { path: 'README.md' } },
              { type: 'tool_use', id: 'call_mcp', name: listWorkspacesTool.name, input: {} },
            ],
            stopReason: 'tool_use',
            usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 },
          };
        }
        if (results.length === 2 && writeFileTool) {
          return {
            content: [
              {
                type: 'tool_use',
                id: 'call_plan_write',
                name: writeFileTool.name,
                input: { path: 'notes.md', content: '# Draft\n' },
              },
            ],
            stopReason: 'tool_use',
            usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 },
          };
        }
        const readRes = results.find((r) => r.id === 'call_read')?.content ?? '';
        const mcpRes = results.find((r) => r.id === 'call_mcp')?.content ?? '';
        const writeRes = results.find((r) => r.id === 'call_plan_write');
        return replyText(
          `Inspected README and MCP workspaces. Read=${readRes.slice(0, 80)} | MCP=${mcpRes.slice(0, 120)} | WriteDenied=${String(Boolean(writeRes?.isError))}`,
        );
      }

      // Turn 2: Apply notes.md via fs/write_text_file (triggers PermissionBroker in ask mode).
      if (prompt.includes('apply notes')) {
        if (results.length === 0 && writeFileTool) {
          return {
            content: [
              {
                type: 'tool_use',
                id: 'call_apply',
                name: writeFileTool.name,
                input: { path: 'notes.md', content: '# Workbench Notes\nStatus: approved\n' },
              },
            ],
            stopReason: 'tool_use',
            usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 },
          };
        }
        return replyText('Applied notes.md after approval.');
      }

      // Turn 3: Update notes.md again (reuses persistent allow_always cache + multi-turn history).
      if (prompt.includes('update notes')) {
        if (results.length === 0 && writeFileTool) {
          return {
            content: [
              {
                type: 'tool_use',
                id: 'call_update',
                name: writeFileTool.name,
                input: {
                  path: 'notes.md',
                  content: `# Workbench Notes\nStatus: updated\nPriorUserTurns: ${priorUserCount}\n`,
                },
              },
            ],
            stopReason: 'tool_use',
            usage: { input: 20, output: 15, cacheRead: 0, cacheWrite: 0 },
          };
        }
        return replyText(`Updated notes.md with ${priorUserCount} prior user turns remembered.`);
      }

      return replyText(`Echo: ${prompt} (tools: ${request.tools.map((t) => t.name).join(', ')})`);
    },
  };
}

const workerAgent = defineAgent({
  id: 'workbench-acp-worker',
  description: 'Workbench ACP Worker',
  instructions: 'You are a Mistri ACP coding agent operating inside an isolated workspace.',
});

const session = createMistriAcpAgentSession({
  input: process.stdin,
  output: process.stdout,
  name: 'workbench-acp-worker',
  version: '1.3.0',
  title: 'Workbench ACP Worker',
  agent: workerAgent,
  model: createScriptedWorkbenchModel(),
  principal: { accountId: 'operator-1', roles: ['operator'] },
});

await session.closed;
