/**
 * Pre-1.0 hardening tests for Web Platform Phases 1–4:
 *  - `defineWebhook`: enforces explicit verification (`verify`), strips auth cookies, accepts raw non-JSON
 *    POST without Origin, attests cleanly in `authority.lock`, and rejects unsigned/bad requests with 401.
 *  - Full `mistri build` (`buildApp`) -> `loadBuiltApp` round-trip for nested layouts, `render: 'static'`,
 *    Mistri Duration ISR `cache`, custom routes (`server/routes.json` + `server/route-*.mjs`),
 *    middleware (`server/middleware.mjs`), redirects, and rewrites.
 *  - Production `builtClient` (`packages/mistri/dist/client`) verification for streaming SSR with
 *    brotli + per-request CSP `nonce` and zero-JS `staticHtml` (`data-render="static"`) with ETag + 304.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { PageReadUnavailable } from '../packages/engine/src/shared/pageReadUnavailable.js';
import { builtClient } from '../packages/engine/src/server/clientHttp.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { loadBuiltApp } from '../packages/mistri/src/server/app/appBuild.js';
import { defineWebhook } from '../packages/mistri/src/server/app/appRoutes.js';
import { type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { buildApp } from '../packages/mistri/src/server/build/build.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const COMMANDS_IMPORT = resolve('packages/mistri/src/server/commands.ts');

describe('Pre-1.0 Web Platform Hardening: webhooks, mistri build, and builtClient production mode', () => {
  it('validates defineWebhook verify declarations strictly', () => {
    assert.throws(
      () =>
        defineWebhook({
          verify: undefined as never,
          handle: () => ({ ok: true }),
        }),
      /requires "verify"/i,
    );
    assert.throws(
      () =>
        defineWebhook({
          verify: { hmac: 'sha256', header: 'x-sig', secret: 'not-an-env-var' },
          handle: () => ({ ok: true }),
        }),
      /environment variable name/i,
    );
  });

  it('builds and serves an App with layouts, duration ISR, render: static, custom routes, HMAC webhook, middleware, redirects, and rewrites', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mistri-wp-build-'));
    const appDir = join(root, 'src-app');
    const outDir = join(root, 'built-app');
    const dbPath = join(root, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE article (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL
      );
      INSERT INTO article (title) VALUES ('Built Production Story');
    `);
    sqlite.close();

    const owner = 'wp-build-main';
    clearJournal(owner);
    const registry = new Registry();
    registry.add({ id: owner, name: 'BuildTest', url: dbPath, source: 'config', writable: true });

    await mkdir(join(appDir, 'pages'), { recursive: true });
    await mkdir(join(appDir, 'routes', 'webhooks'), { recursive: true });

    await writeFile(
      join(appDir, 'app.ts'),
      `export default {
  id: 'prodapp',
  name: 'Prod App',
  connection: '${owner}',
  resources: { article: {} },
  views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title'] } },
  nav: ['articles'],
  auth: {
    roles: { admin: { read: true, write: true } },
    public: { read: ['article'] },
  },
  ui: {
    redirects: {
      '/legacy/*': { to: '/about', status: 301 },
    },
    rewrites: {
      '/story': '/about',
    },
  },
};
`,
    );

    await writeFile(
      join(appDir, 'pages', '_layout.tsx'),
      `import { defineLayout, type LayoutProps } from '@mistriwork/mistri/page';
export default defineLayout({
  component: function ProdLayout({ children, path }: LayoutProps) {
    return <div data-built-layout={path}><header>Built Layout Chrome</header>{children}</div>;
  },
});
`,
    );

    await writeFile(
      join(appDir, 'pages', 'about.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
const page = definePage({
  label: 'About',
  public: true,
  render: 'static',
  cache: { fresh: '2 minutes', tags: ['stories'] },
  reads: ['article'],
  component: function AboutPage() {
    const rows = page.useRows('article', { show: ['id', 'title'], limit: 5 });
    return <main>{(rows.data ?? []).map((r) => <h2 key={String(r.id)}>{String(r.title)}</h2>)}</main>;
  },
});
export default page;
`,
    );

    await writeFile(
      join(appDir, 'routes', 'feed.xml.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  reads: ['article'],
  async handle({ db, xml }) {
    const rows = await db.article.where({}).limit(5);
    return xml('<feed>' + rows.map((r) => String(r.title)).join(',') + '</feed>');
  },
});
`,
    );

    await writeFile(
      join(appDir, 'routes', 'webhooks', 'hook.route.ts'),
      `import { defineWebhook } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineWebhook({
  verify: { hmac: 'sha256', header: 'x-webhook-sig', secret: 'MISTRI_BUILD_WEBHOOK_SECRET', prefix: 'sha256=' },
  handle({ rawBody }) {
    return { ok: true, bodyLength: rawBody.length };
  },
});
`,
    );

    await writeFile(
      join(appDir, 'middleware.ts'),
      `import { defineMiddleware } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineMiddleware({
  handle(ctx) {
    ctx.header('x-built-mw', ctx.path);
  },
});
`,
    );

    const { manifest } = await buildApp({ app: appDir, out: outDir }, { typecheck: false });
    assert.equal(manifest.outputs.routes, 'server/routes.json');
    assert.equal(manifest.outputs.middleware, 'server/middleware.mjs');
    assert.ok(manifest.sha256['server/routes.json']);
    assert.ok(manifest.sha256['server/middleware.mjs']);

    const built = await loadBuiltApp(outDir);
    assert.equal(built.routes?.length, 2);
    assert.ok(built.middleware);
    assert.match(
      built.authority?.report ?? '',
      /webhook \/webhooks\/hook \(POST, verify:hmac-sha256\(x-webhook-sig,MISTRI_BUILD_WEBHOOK_SECRET\)\)/,
    );

    const host: AppHost = {
      app: built,
      pages: built.pages,
      auth: {
        spec: built.app.auth!,
        store: 'not-used',
        handler: async () => {},
        // Even if session() would return a user, defineWebhook MUST run strictly anonymous!
        session: async () => ({ id: 'u-admin', who: 'admin@example.com', name: 'Admin', role: 'admin' }),
        close: async () => {},
      },
    };

    const bound = { host: '127.0.0.1', port: 0 };
    const server = createApp({ registry, bound, apps: [host], pages: built.pages });
    server.listen(0, bound.host);
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    bound.port = port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const prevSecret = process.env.MISTRI_BUILD_WEBHOOK_SECRET;
    process.env.MISTRI_BUILD_WEBHOOK_SECRET = 'built-webhook-secret';

    try {
      const payload = 'raw-webhook-payload';
      const validSig = 'sha256=' + createHmac('sha256', 'built-webhook-secret').update(payload).digest('hex');

      // 1a. Missing/invalid HMAC signature -> 401
      const badHook = await fetch(`${baseUrl}/webhooks/hook`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-webhook-sig': 'sha256=invalid' },
        body: payload,
      });
      assert.equal(badHook.status, 401);

      // 1b. External webhook POST with raw text/plain body, NO Origin header, valid HMAC -> 200
      const hook = await fetch(`${baseUrl}/webhooks/hook`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'x-webhook-sig': validSig,
          cookie: 'mistri-prodapp.session_token=fake-token',
        },
        body: payload,
      });
      assert.equal(hook.status, 200);
      assert.equal(hook.headers.get('x-built-mw'), '/webhooks/hook');
      assert.deepEqual(await hook.json(), { ok: true, bodyLength: 19 });

      // 2. Built custom XML route reading DB
      const feed = await fetch(`${baseUrl}/feed.xml`);
      assert.equal(feed.status, 200);
      assert.equal(await feed.text(), '<feed>Built Production Story</feed>');

      // 3. Built redirect + rewrite + zero-JS ISR page with nested layout
      const redir = await fetch(`${baseUrl}/legacy/v1`, { redirect: 'manual' });
      assert.equal(redir.status, 301);
      assert.equal(redir.headers.get('location'), '/about');

      host.auth!.session = async () => null;
      const story = await fetch(`${baseUrl}/story`);
      assert.equal(story.status, 200);
      assert.equal(story.headers.get('x-built-mw'), '/story');
      assert.equal(story.headers.get('x-mistri-cache'), 'MISS');
      assert.match(story.headers.get('content-security-policy') ?? '', /script-src 'none'/);
      const html = await story.text();
      assert.match(html, /Built Layout Chrome/);
      assert.match(html, /Built Production Story/);
      assert.match(html, /data-ssr="page" data-render="static"/);

      const storyHit = await fetch(`${baseUrl}/story`);
      assert.equal(storyHit.headers.get('x-mistri-cache'), 'HIT');
    } finally {
      if (prevSecret === undefined) delete process.env.MISTRI_BUILD_WEBHOOK_SECRET;
      else process.env.MISTRI_BUILD_WEBHOOK_SECRET = prevSecret;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await registry.closeAll();
      clearJournal(owner);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves progressive streaming SSR with brotli + CSP nonce and zero-JS staticHtml with ETag/304 through production builtClient', async () => {
    const distDir = await mkdtemp(join(tmpdir(), 'mistri-built-client-'));
    const shellHtml = [
      '<!doctype html>',
      '<html lang="en" data-starting="1">',
      '<head>',
      '<meta charset="utf-8" />',
      '<title>Mistri</title>',
      '<link rel="modulepreload" href="/assets/boot.js" />',
      '</head>',
      '<body>',
      '<main class="content" id="content"></main>',
      '<script type="module" src="/assets/boot.js"></script>',
      '</body>',
      '</html>',
    ].join('\n');
    await writeFile(join(distDir, 'index.html'), shellHtml, 'utf8');
    await writeFile(join(distDir, 'index.html.br'), brotliCompressSync(Buffer.from(shellHtml, 'utf8')));

    const serve = builtClient(distDir);
    const server = http.createServer((req, res) => {
      void (async () => {
        if (req.url === '/unavailable' || req.url === '/unavailable-static') {
          const fail = async (): Promise<never> => {
            throw new PageReadUnavailable();
          };
          await serve(req, res, false, {
            data: async () => ({ block: '', answers: {} }),
            ...(req.url === '/unavailable' ? { streamPane: fail } : { staticHtml: true, pane: fail }),
          });
          return;
        }
        if (req.url === '/stream-test') {
          await serve(req, res, false, {
            title: 'Stream Built Test',
            path: '/demo/stream-test',
            data: async () => ({
              block: '<script type="application/json" id="mistri-first-paint">{"reads":{}}</script>',
              answers: {},
            }),
            streamPane: async (_answers, writer, { nonce }) => {
              writer.open('page');
              writer.write('<div id="shell">Built Shell</div>');
              await new Promise((r) => setTimeout(r, 25));
              writer.write(`<div id="deferred">Deferred Built Chunk</div><script nonce="${nonce}">/*swap*/</script>`);
              return true;
            },
          });
          return;
        }
        if (req.url === '/static-test') {
          await serve(req, res, false, {
            title: 'Static Built Test',
            path: '/demo/static-test',
            staticHtml: true,
            robots: 'index, follow',
            jsonLd: { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Static Built Test' },
            data: async () => ({ block: '', answers: {} }),
            pane: async () => ({ kind: 'page', html: '<article><h1>Pure Static Built HTML</h1></article>' }),
          });
          return;
        }
        res.writeHead(404).end('not found');
      })().catch((err) => {
        if (!res.headersSent) res.writeHead(500).end(String(err));
        else if (!res.writableEnded) res.end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };

    try {
      for (const path of ['/unavailable', '/unavailable-static']) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'accept-encoding': 'br' } });
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('retry-after'), '1');
        assert.equal(await response.text(), '');
      }
      // 1. Streaming SSR through builtClient with brotli + per-request CSP nonce (no unsafe-inline)
      const streamRes = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolveRes, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/stream-test`, { headers: { 'accept-encoding': 'br' } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks);
            const body = res.headers['content-encoding'] === 'br' ? brotliDecompressSync(raw).toString('utf8') : raw.toString('utf8');
            resolveRes({ status: res.statusCode ?? 0, headers: res.headers, body });
          });
          res.on('error', reject);
        });
        req.on('error', reject);
      });
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers['content-encoding'], 'br');
      const csp = String(streamRes.headers['content-security-policy'] ?? '');
      const scriptSrc = csp
        .split(';')
        .map((s) => s.trim())
        .find((s) => s.startsWith('script-src '));
      assert.ok(scriptSrc);
      assert.doesNotMatch(scriptSrc, /'unsafe-inline'/);
      const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(scriptSrc)?.[1];
      assert.ok(nonce, `expected CSP nonce in builtClient streaming response, got ${scriptSrc}`);
      assert.match(streamRes.body, /Built Shell/);
      assert.match(streamRes.body, /Deferred Built Chunk/);
      assert.ok(streamRes.body.includes(`<script nonce="${nonce}">/*swap*/</script>`));

      // 2. Zero-JS staticHtml through builtClient with script-src 'none', ETag, and 304 Not Modified
      const static1 = await fetch(`http://127.0.0.1:${port}/static-test`);
      assert.equal(static1.status, 200);
      assert.match(static1.headers.get('content-security-policy') ?? '', /script-src 'none'/);
      const etag = static1.headers.get('etag');
      assert.ok(etag);
      const staticHtml = await static1.text();
      assert.match(staticHtml, /Pure Static Built HTML/);
      assert.match(staticHtml, /data-ssr="page" data-render="static"/);
      assert.match(staticHtml, /application\/ld\+json/);
      const scripts = [...staticHtml.matchAll(/<script\b([^>]*)>/gi)];
      assert.equal(scripts.length, 1);

      const static304 = await fetch(`http://127.0.0.1:${port}/static-test`, {
        headers: { 'if-none-match': etag },
      });
      assert.equal(static304.status, 304);
    } finally {
      const closed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      server.closeAllConnections();
      await closed;
      await rm(distDir, { recursive: true, force: true });
    }
  });
});
