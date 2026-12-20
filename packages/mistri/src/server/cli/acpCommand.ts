/**
 * `mistri acp`: run Mistri as an Agent Client Protocol (ACP) v1 agent over stdio,
 * for Zed, JetBrains, Neovim, or any ACP-compatible host.
 */
import { spawn } from 'node:child_process';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import { defineAgent, defineTool } from '../agents/agentPrimitives.js';
import { isPostgresUrl, openPostgresAgentSessionStore, type PostgresAgentSessionStore } from '../agents/postgresAgentStore.js';
import { resolveAssistantModel } from '../assistant/assistantModel.js';
import { planCapabilities, renderPlan } from '../capabilities.js';
import { docTopicNames, docUri, readDoc } from '../observe/docShelf.js';
import {
  createMistriAcpAgentSession,
  createSqliteMistriAcpSessionStore,
  type AcpSessionStore,
  type MistriAcpAgentSessionOptions,
  type MistriAcpSlashCommand,
} from '../acp/acpAgentServer.js';

const ACP_USAGE =
  'mistri acp [--app <dir>] [--config <file>] [--sessions-dir <dir>] [--session-store <sqlite:path|postgres://...>] [--session-store-url <postgres://...>]\n' +
  'Run Mistri as an Agent Client Protocol (ACP v1) agent over stdio.\n' +
  'Advertises /check, /plan, /docs, /explain, /schema, /observe, /shot, and /grade commands; when a model API key is set, also answers free-form prompts.\n' +
  'Set --session-store (or MISTRI_ACP_SESSION_STORE) to sqlite:<path> or postgres://... for durable sessions with session/list, session/resume, and session/fork.';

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
      name: 'plan',
      description: 'Match a request to built-in features offline, or list the catalog.',
      hint: '[request]',
      async run(args) {
        return { text: renderPlan(planCapabilities(args.trim())), toolLabel: 'mistri plan' };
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
        const read = readDoc(docUri(topic));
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
      'Before adding a dependency, route or table, call mistri_plan with the request, check the guides with mistri_docs and explain what the App can reuse. ' +
      'For login, read "sign-in" and check the existing auth configuration. Run mistri_check and respect workspace permissions.',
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
        name: 'mistri_plan',
        description: 'Suggest built-in features for a request, or list the catalog. No App code runs.',
        authority: 'readOnly',
        annotations: { title: 'Mistri Plan', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
        input: { request: { type: 'string', description: 'What the App should do.' } },
        async run(input) {
          return { label: 'Mistri Plan', summary: planCapabilities(typeof input.request === 'string' ? input.request.trim() : '') };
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
          const read = readDoc(docUri(topic));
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

interface AcpCommandSeams {
  readonly env?: NodeJS.ProcessEnv;
  readonly openSessionStore?: (url: string) => Promise<PostgresAgentSessionStore>;
  readonly createSession?: (options: MistriAcpAgentSessionOptions) => { readonly closed: Promise<void>; close(): void };
}

export async function runAcpCommand(argv: string[], seams: AcpCommandSeams = {}): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${ACP_USAGE}\n`);
    return 0;
  }
  const env = seams.env ?? process.env;
  let appDir: string | undefined;
  let configFile: string | undefined;
  let sessionsDir: string | undefined;
  let sessionStoreUrl: string | undefined;
  let sessionStoreSpec: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--app') appDir = argv[++i];
    else if (arg === '--config') configFile = argv[++i];
    else if (arg === '--sessions-dir') sessionsDir = argv[++i];
    else if (arg === '--session-store') {
      sessionStoreSpec = argv[++i];
      if (!sessionStoreSpec || sessionStoreSpec.startsWith('-')) {
        process.stderr.write(`mistri acp: --session-store requires sqlite:<path> or postgres://...\n${ACP_USAGE}\n`);
        return 2;
      }
    } else if (arg.startsWith('--session-store=')) {
      sessionStoreSpec = arg.slice('--session-store='.length);
      if (!sessionStoreSpec) {
        process.stderr.write(`mistri acp: --session-store requires sqlite:<path> or postgres://...\n${ACP_USAGE}\n`);
        return 2;
      }
    } else if (arg === '--session-store-url') {
      sessionStoreUrl = argv[++i];
      if (!sessionStoreUrl || sessionStoreUrl.startsWith('-')) {
        process.stderr.write(`mistri acp: --session-store-url requires a postgres:// URL.\n${ACP_USAGE}\n`);
        return 2;
      }
    } else if (arg.startsWith('--session-store-url=')) {
      sessionStoreUrl = arg.slice('--session-store-url='.length);
      if (!sessionStoreUrl) {
        process.stderr.write(`mistri acp: --session-store-url requires a postgres:// URL.\n${ACP_USAGE}\n`);
        return 2;
      }
    } else {
      process.stderr.write(`mistri acp: unknown option "${arg}".\n${ACP_USAGE}\n`);
      return 2;
    }
  }

  const effectiveStoreSpec = sessionStoreSpec ?? env.MISTRI_ACP_SESSION_STORE?.trim() ?? undefined;
  const effectiveStoreUrl = sessionStoreUrl ?? env.MISTRI_ACP_SESSION_STORE_URL?.trim() ?? undefined;
  let sessionStore: AcpSessionStore | undefined;
  if (effectiveStoreSpec) {
    const storeSpec: string = effectiveStoreSpec;
    if (isPostgresUrl(storeSpec as string | undefined)) {
      const openStore = seams.openSessionStore ?? ((url: string) => openPostgresAgentSessionStore(url, { provision: true }));
      sessionStore = await openStore(storeSpec);
    } else if (storeSpec === ':memory:' || storeSpec.startsWith('sqlite:') || /\.(?:db|sqlite|sqlite3)$/i.test(storeSpec)) {
      const sqlitePath = storeSpec.startsWith('sqlite:') ? storeSpec.slice('sqlite:'.length) || ':memory:' : storeSpec;
      sessionStore = createSqliteMistriAcpSessionStore(sqlitePath);
    } else {
      process.stderr.write(`mistri acp: --session-store must be sqlite:<path>, :memory:, or a postgres:// URL.\n`);
      return 2;
    }
  } else if (effectiveStoreUrl) {
    if (!isPostgresUrl(effectiveStoreUrl)) {
      process.stderr.write(`mistri acp: --session-store-url / MISTRI_ACP_SESSION_STORE_URL must be a postgres:// or postgresql:// URL.\n`);
      return 2;
    }
    const openStore = seams.openSessionStore ?? ((url: string) => openPostgresAgentSessionStore(url, { provision: true }));
    sessionStore = await openStore(effectiveStoreUrl);
  }

  const model = resolveAssistantModel();
  const createSession = seams.createSession ?? createMistriAcpAgentSession;
  try {
    const session = createSession({
      input: process.stdin,
      output: process.stdout,
      version: runtimeVersion(),
      commands: builtInCommands(appDir, configFile),
      ...(sessionsDir ? { sessionStoreDir: sessionsDir } : {}),
      ...(sessionStore ? { sessionStore } : {}),
      ...(model ? { agent: builtInAcpAgent(appDir, configFile), model } : {}),
    });
    await session.closed;
    return 0;
  } finally {
    await sessionStore?.close?.();
  }
}
