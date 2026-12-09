/**
 * `mistri mcp`: first-class developer helpers for inspecting MCP servers and
 * generating ready-to-paste client configs (Claude Code, Cursor, Codex, Zed)
 * without ever embedding raw secrets.
 */
import { createMcpClient } from '../mcp/mcpClient.js';

const MCP_USAGE =
  'mistri mcp config [--mode observe|app] [--client json|claude|cursor|codex|zed] [--app <dir>] [--config <file>] [--commands <file>] [--url <url>]\n' +
  'mistri mcp inspect <url> [--header "Name: Value"] [--json]\n' +
  'Emit safe MCP client configuration or inspect a Streamable HTTP MCP server.';

type McpConfigClient = 'json' | 'claude' | 'cursor' | 'codex' | 'zed';

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function formatConfig(opts: {
  mode: 'observe' | 'app';
  client: McpConfigClient;
  app?: string;
  config?: string;
  commands?: string;
  url?: string;
}): string {
  if (opts.url) {
    if (opts.client === 'claude') {
      return `claude mcp add --transport http mistri ${opts.url}`;
    }
    if (opts.client === 'codex') {
      return `[mcp_servers.mistri]\nurl = ${tomlString(opts.url)}`;
    }
    return JSON.stringify(
      {
        mcpServers: {
          mistri: { type: 'http', url: opts.url },
        },
      },
      null,
      2,
    );
  }

  const args =
    opts.mode === 'observe'
      ? ['-y', '@mistriwork/mistri', 'observe', '--mcp']
      : [
          '-y',
          '@mistriwork/mistri',
          '--app',
          opts.app ?? '.',
          ...(opts.config ? ['--config', opts.config] : []),
          ...(opts.commands ? ['--commands', opts.commands] : []),
          '--app-mcp',
        ];

  if (opts.client === 'claude') {
    const envFlag = opts.mode === 'app' ? ' -e MISTRI_API_TOKEN="$MISTRI_API_TOKEN"' : '';
    return `claude mcp add mistri-${opts.mode}${envFlag} -- npx ${args.join(' ')}`;
  }

  if (opts.client === 'codex') {
    const lines = [
      `[mcp_servers.mistri-${opts.mode}]`,
      `command = "npx"`,
      `args = [${args.map(tomlString).join(', ')}]`,
      ...(opts.mode === 'app' ? ['', `[mcp_servers.mistri-${opts.mode}.env]`, 'MISTRI_API_TOKEN = "${MISTRI_API_TOKEN}"'] : []),
    ];
    return lines.join('\n');
  }

  if (opts.client === 'zed') {
    return JSON.stringify(
      {
        context_servers: {
          [`mistri-${opts.mode}`]: {
            command: {
              path: 'npx',
              args,
              ...(opts.mode === 'app' ? { env: { MISTRI_API_TOKEN: '${MISTRI_API_TOKEN}' } } : {}),
            },
          },
        },
      },
      null,
      2,
    );
  }

  // `json` and `cursor` (.cursor/mcp.json) share the standard mcpServers schema
  return JSON.stringify(
    {
      mcpServers: {
        [`mistri-${opts.mode}`]: {
          command: 'npx',
          args,
          ...(opts.mode === 'app' ? { env: { MISTRI_API_TOKEN: '${MISTRI_API_TOKEN}' } } : {}),
        },
      },
    },
    null,
    2,
  );
}

export async function runMcpCommand(
  argv: string[],
  io: { readonly stdout?: { write(chunk: string): unknown }; readonly stderr?: { write(chunk: string): unknown } } = {},
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const errOut = io.stderr ?? process.stderr;
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    out.write(`${MCP_USAGE}\n`);
    return 0;
  }
  const [sub, ...rest] = argv;

  if (sub === 'config') {
    let mode: 'observe' | 'app' = 'observe';
    let client: McpConfigClient = 'json';
    let app: string | undefined;
    let config: string | undefined;
    let commands: string | undefined;
    let url: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--mode') {
        const val = rest[++i];
        if (val !== 'observe' && val !== 'app') {
          errOut.write('mistri mcp config: --mode must be "observe" or "app".\n');
          return 2;
        }
        mode = val;
      } else if (arg === '--client') {
        const val = rest[++i];
        if (val !== 'json' && val !== 'claude' && val !== 'cursor' && val !== 'codex' && val !== 'zed') {
          errOut.write('mistri mcp config: --client must be "json", "claude", "cursor", "codex", or "zed".\n');
          return 2;
        }
        client = val;
      } else if (arg === '--app') app = rest[++i];
      else if (arg === '--config') config = rest[++i];
      else if (arg === '--commands') commands = rest[++i];
      else if (arg === '--url') url = rest[++i];
      else if (arg === '--help' || arg === '-h') {
        out.write(`${MCP_USAGE}\n`);
        return 0;
      } else {
        errOut.write(`mistri mcp config: unknown option "${arg}".\n`);
        return 2;
      }
    }
    out.write(`${formatConfig({ mode, client, app, config, commands, url })}\n`);
    return 0;
  }

  if (sub === 'inspect') {
    const url = rest[0];
    if (!url || url.startsWith('-')) {
      errOut.write('mistri mcp inspect: expected a Streamable HTTP MCP URL.\n');
      return 2;
    }
    const headers: Record<string, string> = {};
    let asJson = false;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--json') asJson = true;
      else if (arg === '--header' || arg === '-H') {
        const raw = rest[++i] ?? '';
        const colon = raw.indexOf(':');
        if (colon <= 0) {
          errOut.write('mistri mcp inspect: --header expects "Name: Value".\n');
          return 2;
        }
        headers[raw.slice(0, colon).trim()] = raw.slice(colon + 1).trim();
      } else {
        errOut.write(`mistri mcp inspect: unknown option "${arg}".\n`);
        return 2;
      }
    }
    const client = createMcpClient({ url, headers, allowStatelessFallback: true });
    try {
      const info = await client.connect();
      const tools = await client.listTools();
      const resources = info.capabilities.resources ? await client.listResources().catch(() => []) : [];
      const prompts = info.capabilities.prompts ? await client.listPrompts().catch(() => []) : [];
      const report = {
        protocolVersion: info.protocolVersion,
        serverInfo: info.serverInfo,
        capabilities: info.capabilities,
        tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, annotations: t.annotations })),
        resources,
        prompts,
      };
      if (asJson) {
        out.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        out.write(
          `${info.serverInfo?.name ?? url} (MCP ${info.protocolVersion})\n` +
            `  tools (${tools.length}): ${tools.map((t) => t.name).join(', ') || 'none'}\n` +
            `  resources (${resources.length}): ${resources.map((r) => r.uri).join(', ') || 'none'}\n` +
            `  prompts (${prompts.length}): ${prompts.map((p) => p.name).join(', ') || 'none'}\n`,
        );
      }
      return 0;
    } catch (err) {
      errOut.write(`mistri mcp inspect: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      await client.close();
    }
  }

  errOut.write(`mistri mcp: unknown subcommand "${sub}".\n${MCP_USAGE}\n`);
  return 2;
}
