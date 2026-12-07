/**
 * Local stdio MCP transport and client for workspace-scoped MCP servers
 * (git, LSP, test runners, local tooling). Runs on Mistri's shared NDJSON
 * JSON-RPC peer with strict allowlisted child environments and process-group teardown.
 */
import type { Readable } from 'node:stream';
import { createJsonRpcPeer } from '@mistriwork/engine/server/jsonrpc.js';
import { createMcpClient, type McpClient, type McpClientTransport } from '@mistriwork/mistri/mcp';
import { killProcessTree, spawnManagedSubprocess } from './env.js';

export interface StdioMcpTransportOptions {
  /** Executable path or command name to spawn (mutually exclusive with `streams`). */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly passThroughEnv?: readonly string[];
  /** Optional raw stream pair instead of spawning a subprocess (for tests). */
  readonly streams?: { readonly input: Readable; readonly output: { write(chunk: string): unknown } };
  readonly onNotification?: (method: string, params: Record<string, unknown>) => void;
  readonly onStderr?: (chunk: string) => void;
  readonly timeoutMs?: number;
}

/** Create an `McpClientTransport` speaking NDJSON JSON-RPC 2.0 over a managed child process's stdio. */
export function createStdioMcpTransport(options: StdioMcpTransportOptions): McpClientTransport {
  if (!options.command && !options.streams) {
    throw new Error('createStdioMcpTransport requires either `command` or `streams`.');
  }
  const child = options.command
    ? spawnManagedSubprocess({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        extraEnv: options.extraEnv,
        passThroughEnv: options.passThroughEnv,
      })
    : undefined;

  if (child?.stderr && options.onStderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => options.onStderr!(chunk));
  }

  const input = options.streams ? options.streams.input : child!.stdout!;
  const output = options.streams ? options.streams.output : child!.stdin!;

  const peer = createJsonRpcPeer({
    input,
    output,
    defaultTimeoutMs: options.timeoutMs ?? 30_000,
    onNotification: options.onNotification,
  });

  let closing = false;
  if (child) {
    child.on('error', (error: Error) => {
      peer.close(`Stdio MCP subprocess error: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      if (!closing) {
        const why = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
        peer.close(`Stdio MCP subprocess exited unexpectedly (${why}).`);
      }
    });
  }

  return {
    request(method, params, reqOpts) {
      return peer.request(method, params, { ...(reqOpts?.signal ? { signal: reqOpts.signal } : {}) });
    },
    notify(method, params) {
      peer.notify(method, params);
    },
    async close() {
      closing = true;
      peer.close('Stdio MCP client closed.');
      if (child) {
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        await killProcessTree(child);
      }
    },
  };
}

export interface CreateStdioMcpClientOptions extends StdioMcpTransportOptions {
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly preferLegacyInitialize?: boolean;
}

/** Spawn a local stdio MCP server and return a full Mistri `McpClient` bound to it. */
export function createStdioMcpClient(options: CreateStdioMcpClientOptions): McpClient {
  const transport = createStdioMcpTransport(options);
  return createMcpClient({
    transport,
    clientInfo: options.clientInfo,
    capabilities: options.capabilities,
    preferLegacyInitialize: options.preferLegacyInitialize,
    onNotification: options.onNotification,
  });
}
