/** Local reference host. Keep this example on loopback and use only synthetic project data. */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { build } from 'esbuild';
import { createHandler } from '@mistriwork/mistri/handler';
import { seed } from './seed.ts';
const root = import.meta.dirname;
const dir = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), 'relay-'));
const config = join(dir, 'relay.json');
process.env.XDG_CONFIG_HOME = join(dir, 'config');
if (!existsSync(config)) seed(dir);
execFileSync(
  process.execPath,
  [
    '--import',
    'tsx',
    join(root, '../../packages/mistri/src/server/index.ts'),
    'migrate',
    'stores',
    'up',
    '--app',
    join(root, 'mistri'),
    '--config',
    config,
  ],
  { stdio: 'inherit' },
);

process.env.BETTER_AUTH_SECRET ??= randomBytes(32).toString('hex');
// Ask the OS for an available test port before constructing the public origin.
async function availablePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  probe.close();
  if (!address || typeof address === 'string') throw Error('No loopback port');
  return address.port;
}
const port = Number(process.env.PORT ?? 4276) || (await availablePort());
const origin = 'http://127.0.0.1:' + port;
const mistri = createHandler({
  config,
  app: join(root, 'mistri'),
  commands: join(root, 'mistri/commands.ts'),
  basePath: '/api/mistri',
  publicOrigin: origin,
});
const { outputFiles } = await build({
  entryPoints: [join(root, 'main.tsx')],
  jsx: 'automatic',
  minify: true,
  bundle: true,
  write: false,
  outfile: 'app.js',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.woff2': 'dataurl' },
});
createServer((req, res) => {
  const url = new URL(req.url ?? '/', origin);
  if (req.headers.host !== new URL(origin).host) return void res.writeHead(403).end();
  if (url.pathname.startsWith('/api/mistri/')) return void mistri.node(req, res);
  const asset = outputFiles.find((f) => url.pathname === '/app.' + f.path.split('.').pop());
  if (asset)
    return void res.writeHead(200, { 'Content-Type': asset.path.endsWith('.css') ? 'text/css' : 'text/javascript' }).end(asset.contents);
  if (url.pathname !== '/') return void res.writeHead(404).end();
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Relay · Checkout</title><link rel="stylesheet" href="/app.css"><main></main><script src="/app.js"></script></html>',
    );
}).listen(port, '127.0.0.1', () => console.log('Relay ready at ' + origin));
