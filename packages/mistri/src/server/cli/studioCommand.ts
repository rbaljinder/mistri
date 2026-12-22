/**
 * `mistri studio`: launches the local-only loopback Dev Studio v2 cockpit
 * (`devStudio.ts`, Epic 5.2) for inspecting SQL round-trip waterfalls, live
 * row-policy grants, full-text search indexes, offline PWA queues, and inbound
 * webhook replays.
 */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { frontDoor } from '@mistriwork/engine/server/http/frontDoor.js';
import { loadApp } from '../app/apps.js';
import { createDevStudio } from '../http/devStudio.js';

const USAGE = `mistri studio [--app <dir>] [--port <port>] [--target <http://127.0.0.1:PORT>] [--open]`;

function openInBrowser(url: string): void {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.unref();
  } catch {
    /* ignore headless environment without browser opener */
  }
}

export async function runStudioCommand(
  argv: string[],
  io?: { readonly write?: (s: string) => void; readonly err?: (s: string) => void },
): Promise<number> {
  const write = io?.write ?? ((s: string) => process.stdout.write(s));
  const err = io?.err ?? ((s: string) => process.stderr.write(s));
  if (argv.includes('--help') || argv.includes('-h')) {
    write(`${USAGE}\n`);
    return 0;
  }
  let appDir = process.cwd();
  let port = 4321;
  let targetOrigin: string | undefined;
  let once = false;
  let openBrowser = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--app' && argv[i + 1]) appDir = resolve(argv[++i]!);
    else if (arg === '--port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (!Number.isInteger(p) || p < 0 || p > 65535) {
        err('mistri studio: --port must be an integer between 0 and 65535.\n');
        return 2;
      }
      port = p;
    } else if (arg === '--target' && argv[i + 1]) {
      targetOrigin = argv[++i];
    } else if (arg === '--once') {
      once = true;
    } else if (arg === '--open') {
      openBrowser = true;
    }
  }
  let loadedApp: Awaited<ReturnType<typeof loadApp>> | undefined;
  try {
    loadedApp = await loadApp(appDir);
  } catch {
    loadedApp = undefined;
  }
  const studio = createDevStudio({
    app: loadedApp?.app,
    targetOrigin,
  });
  const server = frontDoor({ admit: false }, (req, res) => {
    void studio.handle(req, res).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404).end('Not found');
      }
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const studioUrl = `http://127.0.0.1:${actualPort}/`;
  write(`Mistri Studio v2 listening on ${studioUrl}\n`);
  if (openBrowser && !once) openInBrowser(studioUrl);
  if (once) {
    await new Promise<void>((r) => server.close(() => r()));
    return 0;
  }
  await new Promise<void>((resolveDone) => {
    const shutdown = () => {
      server.close(() => resolveDone());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}
