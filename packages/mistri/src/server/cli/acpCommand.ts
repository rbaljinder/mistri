/**
 * `mistri acp`: run Mistri as an Agent Client Protocol (ACP) v1 agent over stdio,
 * for Zed, JetBrains, Neovim, or any ACP-compatible host.
 */
import { spawn } from 'node:child_process';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import { defineAgent, defineTool } from '../agents/agentPrimitives.js';
import { resolveAssistantModel } from '../assistant/assistantModel.js';
import { docTopicNames, readDoc } from '../observe/docShelf.js';
import { createMistriAcpAgentSession, type MistriAcpSlashCommand } from '../acp/acpAgentServer.js';

const ACP_USAGE =
  'mistri acp [--app <dir>] [--config <file>] [--sessions-dir <dir>]\n' +
  'Run Mistri as an Agent Client Protocol (ACP v1) agent over stdio.\n' +
  'Advertises /check, /docs, /explain, /schema, /observe, /shot, and /grade commands; when a model API key is set, also answers free-form prompts.';

async function runSelfJson(argv: string[], cwd: string, signal: AbortSignal): Promise<string> {
  const { selfInvocation } = await import('../build/build.js');
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [...selfInvocation(), ...argv], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      err += String(chunk);
    });
    const onAbort = () => child.kill('SIGTERM');
    signal.addEventListener('abort', onAbort, { once: true });
    child.once('error', reject);
    child.once('close', () => {
      signal.removeEventListener('abort', onAbort);
      resolve((out || err).trim() || '(no output)');
    });
  });
}

function builtInCommands(defaultApp?: string, defaultConfig?: string): MistriAcpSlashCommand[] {
  const appFlags = ['--app', defaultApp ?? '.', ...(defaultConfig ? ['--config', defaultConfig] : [])];
  return [
    {
      name: 'check',
      description: 'Run mistri check on the App (optionally pass --design or --routes).',
      hint: '[--design] [--routes]',
      async run(args, ctx) {
        const extra = args.trim() ? args.trim().split(/\s+/) : [];
        const output = await runSelfJson(['check', ...appFlags, ...extra], ctx.cwd, ctx.signal);
        return { text: output, toolLabel: 'mistri check' };
      },
    },
    {
      name: 'docs',
      description: 'Read offline Mistri documentation by topic name.',
      hint: '<topic>',
      async run(args) {
        const topic = args.trim();
        if (!topic) {
          return { text: `Available topics: ${docTopicNames().join(', ')}`, toolLabel: 'mistri docs' };
        }
        const read = readDoc(`mistri://docs/${encodeURIComponent(topic)}`);
        if ('error' in read) {
          return { text: `${read.error}\nAvailable topics: ${docTopicNames().join(', ')}`, toolLabel: `mistri docs ${topic}` };
        }
        const text = read.contents.map((c) => c.text).join('\n\n');
        return { text, toolLabel: `mistri docs ${topic}` };
      },
    },
    {
      name: 'explain',
      description: 'Explain a Mistri check code or runtime refusal code.',
      hint: '<code>',
      async run(args, ctx) {
        const code = args.trim();
        if (!code) return { text: 'Usage: /explain <check-code|runtime-code>', toolLabel: 'mistri explain' };
        const output = await runSelfJson(['explain', code], ctx.cwd, ctx.signal);
        return { text: output, toolLabel: `mistri explain ${code}` };
      },
    },
    {
      name: 'schema',
      description: 'Print a concise summary of the database schema (`mistri schema --brief`).',
      hint: '[--brief]',
      async run(args, ctx) {
        const extra = args.trim() ? args.trim().split(/\s+/) : ['--brief'];
        const argv = ['schema', ...(defaultConfig ? ['--config', defaultConfig] : []), ...extra];
        const output = await runSelfJson(argv, ctx.cwd, ctx.signal);
        return { text: output, toolLabel: 'mistri schema' };
      },
    },
    {
      name: 'observe',
      description: 'Inspect the running App routes, layout, and runtime status (`mistri observe`).',
      hint: '[args]',
      async run(args, ctx) {
        const extra = args.trim() ? args.trim().split(/\s+/) : ['--brief'];
        const output = await runSelfJson(['observe', ...appFlags, ...extra], ctx.cwd, ctx.signal);
        return { text: output, toolLabel: 'mistri observe' };
      },
    },
    {
      name: 'shot',
      description: 'Render and capture a route text/DOM snapshot (`mistri shot <route> --text`).',
      hint: '<route> [--text|--both]',
      async run(args, ctx) {
        const parts = args.trim() ? args.trim().split(/\s+/) : ['/'];
        const hasMode = parts.some((p) => p === '--text' || p === '--both' || p === '--image');
        const output = await runSelfJson(['shot', ...appFlags, ...parts, ...(hasMode ? [] : ['--text'])], ctx.cwd, ctx.signal);
        return { text: output, toolLabel: `mistri shot ${parts[0] ?? '/'}` };
      },
    },
    {
      name: 'grade',
      description: 'Grade the App across architecture, UX, and safety checks (`mistri grade`).',
      hint: '[--json]',
      async run(args, ctx) {
        const extra = args.trim() ? args.trim().split(/\s+/) : [];
        const output = await runSelfJson(['grade', ...appFlags, ...extra], ctx.cwd, ctx.signal);
        return { text: output, toolLabel: 'mistri grade' };
      },
    },
  ];
}

function builtInAcpAgent(defaultApp?: string, defaultConfig?: string) {
  return defineAgent({
    id: 'mistri-acp',
    description: 'Mistri Authoring Agent',
    instructions:
      'You are Mistri, helping the developer inspect, validate, and evolve a Mistri App. ' +
      'Prefer calling mistri_docs and mistri_check before making changes, and respect workspace permissions.',
    tools: [
      defineTool({
        name: 'mistri_check',
        description: 'Validate the Mistri App against its schema and DSL rules.',
        authority: 'readOnly',
        annotations: { title: 'Mistri Check', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        input: {
          flags: { type: 'string', description: 'Optional extra flags such as "--design" or "--routes".' },
        },
        async run(input, ctx) {
          const extra = typeof input.flags === 'string' && input.flags.trim() ? input.flags.trim().split(/\s+/) : [];
          const argv = ['check', '--app', defaultApp ?? '.', ...(defaultConfig ? ['--config', defaultConfig] : []), ...extra];
          const output = await runSelfJson(argv, process.cwd(), ctx.signal);
          return { label: 'mistri check', summary: { output } };
        },
      }),
      defineTool({
        name: 'mistri_docs',
        description: 'Read offline Mistri documentation by topic name, or list available topics when omitted.',
        authority: 'readOnly',
        annotations: { title: 'Mistri Docs', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        input: {
          topic: { type: 'string', description: 'Documentation topic name (leave empty to list topics).' },
        },
        async run(input) {
          const topic = typeof input.topic === 'string' ? input.topic.trim() : '';
          if (!topic) return { label: 'List Mistri docs', summary: { topics: docTopicNames() } };
          const read = readDoc(`mistri://docs/${encodeURIComponent(topic)}`);
          if ('error' in read) return { label: `Mistri docs (${topic})`, summary: { error: read.error, topics: docTopicNames() } };
          return { label: `Mistri docs (${topic})`, summary: { topic, text: read.contents.map((c) => c.text).join('\n\n') } };
        },
      }),
      defineTool({
        name: 'mistri_explain',
        description: 'Explain a Mistri check code or runtime refusal code.',
        authority: 'readOnly',
        annotations: { title: 'Mistri Explain', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        input: {
          code: { type: 'string', required: true, description: 'Check or refusal code to explain.' },
        },
        async run(input, ctx) {
          const output = await runSelfJson(['explain', String(input.code)], process.cwd(), ctx.signal);
          return { label: `mistri explain ${String(input.code)}`, summary: { output } };
        },
      }),
    ],
  });
}

export async function runAcpCommand(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${ACP_USAGE}\n`);
    return 0;
  }
  let appDir: string | undefined;
  let configFile: string | undefined;
  let sessionsDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--app') appDir = argv[++i];
    else if (arg === '--config') configFile = argv[++i];
    else if (arg === '--sessions-dir') sessionsDir = argv[++i];
    else {
      process.stderr.write(`mistri acp: unknown option "${arg}".\n${ACP_USAGE}\n`);
      return 2;
    }
  }

  const model = resolveAssistantModel();
  const session = createMistriAcpAgentSession({
    input: process.stdin,
    output: process.stdout,
    version: runtimeVersion(),
    commands: builtInCommands(appDir, configFile),
    ...(sessionsDir ? { sessionStoreDir: sessionsDir } : {}),
    ...(model ? { agent: builtInAcpAgent(appDir, configFile), model } : {}),
  });
  await session.closed;
  return 0;
}
