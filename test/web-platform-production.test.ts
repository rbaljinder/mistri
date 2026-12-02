/**
 * Pre-1.0 hardening tests for Web Platform Phases 1–4:
 *  - External server-to-server webhook route (`originCheck: false` on `auth: 'public'`):
 *    accepts raw non-JSON POST without Origin, runs strictly anonymous, attested in authority.lock,
 *    and refused on authenticated routes.
 *  - Full `mistri build` (`buildApp`) -> `loadBuiltApp` round-trip for nested layouts, zero-JS ISR,
 *    custom routes (`server/routes.json` + `server/route-*.mjs`), middleware (`server/middleware.mjs`),
 *    redirects, and rewrites.
 *  - Production `builtClient` (`packages/mistri/dist/client`) verification for streaming SSR with
 *    brotli + per-request CSP `nonce` and zero-JS `staticHtml` with strong ETag + 304.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { builtClient } from '../packages/engine/src/server/clientHttp.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { loadBuiltApp } from '../packages/mistri/src/server/app/appBuild.js';
import { defineRoute } from '../packages/mistri/src/server/app/appRoutes.js';
import { type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { buildApp } from '../packages/mistri/src/server/build/build.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const COMMANDS_IMPORT = resolve('packages/mistri/src/server/commands.ts');
const BUILT_CLIENT_DIR = resolve('packages/mistri/dist/client');

describe('Pre-1.0 Web Platform Hardening: webhooks, mistri build, and builtClient production mode', () => {
  it('refuses originCheck: false on authenticated routes', () => {
    assert.throws(
      () =>
        defineRoute({
          methods: ['POST'],
          auth: 'signedIn',
          originCheck: false,
          handle: () => new Response('no'),
        }),
      /originCheck: false.*only allowed when auth is 'public'/i,
    );
    assert.throws(
      () =>
        defineRoute({
          methods: ['POST'],
          auth: { roles: ['admin'] },
          originCheck: false,
          handle: () => new Response('no'),
        }),
      /originCheck: false.*only allowed when auth is 'public'/i,
    );
  });

  it('builds and serves an App with layouts, ISR, hydrate: none, custom routes, webhook (originCheck: false), middleware, redirects, and rewrites', async () => {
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
  hydrate: 'none',
  cache: { revalidate: 120, tags: ['stories'] },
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
  async handle({ db }) {
    const rows = await db.article.where({}).limit(5);
    return new Response('<feed>' + rows.map((r) => String(r.title)).join(',') + '</feed>', {
      headers: { 'content-type': 'application/xml; charset=utf-8' },
    });
  },
});
`,
    );

    await writeFile(
      join(appDir, 'routes', 'webhooks', 'hook.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['POST'],
  auth: 'public',
  originCheck: false,
  async handle({ req, actor }) {
    const raw = await req.text();
    const sig = req.headers.get('x-webhook-sig') ?? '';
    return Response.json({ ok: true, sig, bodyLength: raw.length, signedIn: actor.signedIn });
  },
});
`,
    );

    await writeFile(
      join(appDir, 'middleware.ts'),
      `import { defineMiddleware } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineMiddleware({
  handle({ path }) {
    return { action: 'next', headers: { 'x-built-mw': path } };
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
    assert.match(built.authority?.report ?? '', /route \/webhooks\/hook POST public originCheck:false/);

    const host: AppHost = {
      app: built,
      pages: built.pages,
      auth: {
        spec: built.app.auth!,
        store: 'not-used',
        handler: async () => {},
        // Even if session() would return a user, originCheck:false webhooks MUST run strictly anonymous!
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

    try {
      // 1. External webhook POST with raw text/plain body, NO Origin header, and a session cookie -> 200 & strictly anonymous
      const hook = await fetch(`${baseUrl}/webhooks/hook`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'x-webhook-sig': 'sha256=abc123',
          cookie: 'mistri-prodapp.session_token=fake-token',
        },
        body: 'raw-webhook-payload',
      });
      assert.equal(hook.status, 200);
      assert.equal(hook.headers.get('x-built-mw'), '/webhooks/hook');
      assert.deepEqual(await hook.json(), { ok: true, sig: 'sha256=abc123', bodyLength: 19, signedIn: false });

      // 2. Built custom XML route reading DB
      const feed = await fetch(`${baseUrl}/feed.xml`);
      assert.equal(feed.status, 200);
      assert.equal(await feed.text(), '<feed>Built Production Story</feed>');

      // 3. Built redirect + rewrite + zero-JS ISR page with nested layout
      const redir = await fetch(`${baseUrl}/legacy/v1`, { redirect: 'manual' });
      assert.equal(redir.status, 301);
      assert.equal(redir.headers.get('location'), '/about');

      // Use anonymous session for public page test
      host.auth!.session = async () => null;
      const story = await fetch(`${baseUrl}/story`);
      assert.equal(story.status, 200);
      assert.equal(story.headers.get('x-built-mw'), '/story');
      assert.match(story.headers.get('content-security-policy') ?? '', /script-src 'none'/);
      const html = await story.text();
      assert.match(html, /Built Layout Chrome/);
      assert.match(html, /Built Production Story/);
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await registry.closeAll();
      clearJournal(owner);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves progressive streaming SSR with brotli + CSP nonce and zero-JS staticHtml with ETag/304 through production builtClient', async () => {
    const serve = builtClient(BUILT_CLIENT_DIR);
    let mode: 'stream' | 'static' = 'stream';

    const server = http.createServer((req, res) => {
      if (mode === 'stream') {
        void serve(req, res, req.method === 'HEAD', {
          path: '/demo/stream',
          title: 'Streaming Built Page',
          data: async () => ({ block: '<script type="application/json" id="mistri-first-paint">{}</script>' }),
          streamPane: async (_answers, writer, { nonce }) => {
            writer.open('page');
            writer.write('<div id="shell">Shell Ready</div>');
            await new Promise((r) => setTimeout(r, 40));
            writer.write(`<div hidden id="S:0">Resolved</div><script nonce="${nonce}">/*swap*/</script>`);
            return true;
          },
        });
      } else {
        void serve(req, res, req.method === 'HEAD', {
          path: '/demo/static',
          title: 'Static Built Page',
          staticHtml: true,
          jsonLd: { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Static Built Page' },
          pane: async () => ({ kind: 'page', html: '<h1>Zero JS Built</h1>' }),
        });
      }
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Streaming SSR through builtClient with brotli compression and per-request CSP nonce
      const streamRes = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolveRes, reject) => {
        http
          .get(`${baseUrl}/demo/stream`, { headers: { 'accept-encoding': 'br' } }, (res) => {
            const parts: Buffer[] = [];
            res.on('data', (chunk: Buffer) => parts.push(chunk));
            res.on('end', () => resolveRes({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
            res.on('error', reject);
          })
          .on('error', reject);
      });
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers['content-encoding'], 'br');
      const csp = String(streamRes.headers['content-security-policy'] ?? '');
      const scriptSrc = csp
        .split(';')
        .map((d) => d.trim())
        .find((d) => d.startsWith('script-src '));
      assert.ok(scriptSrc);
      assert.doesNotMatch(scriptSrc, /'unsafe-inline'/);
      const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(scriptSrc)?.[1];
      assert.ok(nonce, `expected nonce in builtClient CSP script-src: ${scriptSrc}`);
      const decoded = brotliDecompressSync(streamRes.body).toString('utf8');
      assert.match(decoded, /data-ssr="page"/);
      assert.match(decoded, /Shell Ready/);
      assert.ok(decoded.includes(`<script nonce="${nonce}">/*swap*/</script>`));

      // 2. Zero-JS staticHtml through builtClient with script-src 'none', JSON-LD intact, strong ETag, and 304 Not Modified
      mode = 'static';
      const s1 = await fetch(`${baseUrl}/demo/static`);
      assert.equal(s1.status, 200);
      const etag = s1.headers.get('etag');
      assert.ok(etag);
      assert.match(s1.headers.get('content-security-policy') ?? '', /script-src 'none'/);
      const html = await s1.text();
      assert.match(html, /Zero JS Built/);
      assert.match(html, /data-hydrate="none"/);
      assert.match(html, /application\/ld\+json/);
      assert.equal(html.match(/<script\b(?![^>]*type=["']application\/ld\+json["'])/gi), null);

      const s2 = await fetch(`${baseUrl}/demo/static`, { headers: { 'if-none-match': etag } });
      assert.equal(s2.status, 304);
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  });
});
