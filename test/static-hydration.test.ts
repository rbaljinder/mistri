/**
 * Phase 2 web-platform tests:
 *  - `definePage({ public: true, render: 'static' })` zero-JS static SSR mode
 *  - `definePage({ render: 'client' })` SPA-only opt-out (skips SSR)
 *  - `stripClientRuntime` & `staticScriptPolicy` (`script-src 'none'`)
 *  - Validation refusals for `render: 'static'` on non-public pages or pages with commands/forms
 *  - End-to-end HTTP test combining `render: 'static'`, duration `cache`, and `seo` (JSON-LD + robots)
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { shellPolicy, staticScriptPolicy, stripClientRuntime, withHead } from '../packages/engine/src/server/clientHttp.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { parsePageRender } from '../packages/mistri/src/shared/appPublicCache.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const SAMPLE_SHELL = `<!doctype html>
<html lang="en" data-starting>
  <head>
    <meta charset="utf-8" />
    <title>mistri</title>
    <link rel="stylesheet" href="/assets/style-abc.css">
    <link rel="modulepreload" crossorigin href="/assets/shell-abc.js">
    <script>window.__boot = true;</script>
  </head>
  <body>
    <div id="startup-status"><div class="startup-skeleton"><i></i></div></div>
    <header class="topbar"><form id="querybar"></form></header>
    <div class="layout">
      <nav class="sidebar"></nav>
      <main class="content" id="content"><div class="empty">empty</div></main>
    </div>
    <script type="application/json" id="mistri-first-paint">{"reads":{}}</script>
  </body>
  <script type="module" src="/boot.js"></script>
</html>`;

test('parsePageRender accepts stream, static, or client and refuses other values', () => {
  assert.equal(parsePageRender('stream', 'test'), 'stream');
  assert.equal(parsePageRender('static', 'test'), 'static');
  assert.equal(parsePageRender('client', 'test'), 'client');
  assert.throws(() => parsePageRender('islands', 'test'), /render/);
  assert.throws(() => parsePageRender(false, 'test'), /render/);
});

test('stripClientRuntime removes all executable scripts and staff chrome while preserving JSON-LD and CSS', () => {
  const headed = withHead(SAMPLE_SHELL, {
    title: 'About · Foundry',
    canonical: '/about',
    robots: 'index, follow',
    jsonLd: { '@context': 'https://schema.org', '@type': 'AboutPage', name: 'About Foundry' },
  });
  const stripped = stripClientRuntime(headed, '<article><h1>Hello Static World</h1></article>');

  assert.equal(stripped.includes('data-starting'), false);
  assert.equal(stripped.includes('modulepreload'), false);
  assert.equal(stripped.includes('window.__boot'), false);
  assert.equal(stripped.includes('/boot.js'), false);
  assert.equal(stripped.includes('mistri-first-paint'), false);
  assert.equal(stripped.includes('startup-status'), false);
  assert.equal(stripped.includes('querybar'), false);
  assert.equal(stripped.includes('<nav class="sidebar">'), false);

  // Semantic head, stylesheet, JSON-LD, and SSR content remain intact.
  assert.match(stripped, /<title>About · Foundry<\/title>/);
  assert.match(stripped, /<link rel="stylesheet" href="\/assets\/style-abc\.css">/);
  assert.match(stripped, /<meta name="robots" content="index, follow">/);
  assert.match(stripped, /<script type="application\/ld\+json">.*"AboutPage".*<\/script>/);
  assert.match(
    stripped,
    /<main class="content" id="content" data-ssr="page" data-render="static"><article><h1>Hello Static World<\/h1><\/article><\/main>/,
  );

  // Zero executable <script> tags remain (only application/ld+json).
  const scripts = [...stripped.matchAll(/<script\b([^>]*)>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]![1], /application\/ld\+json/);

  const csp = staticScriptPolicy(shellPolicy(SAMPLE_SHELL));
  assert.match(csp, /(?:^|; )script-src 'none'(?:;|$)/);
});

test('loadApp refuses render: "static" on non-public pages and accepts render: "client" on private pages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-render-refuse-'));
  try {
    mkdirSync(join(dir, 'pages'), { recursive: true });
    writeFileSync(
      join(dir, 'app.ts'),
      `export default {
        id: 'demo',
        name: 'Demo',
        connection: 'db',
        resources: { item: { access: 'write' } },
        views: { items: { kind: 'list', from: 'item', label: 'Items', show: ['name'] } },
        nav: ['items'],
        home: 'items',
        auth: {
          providers: ['email'],
          roles: { admin: { read: true, write: true } },
          public: { read: ['item'] },
        },
      };`,
    );
    writeFileSync(
      join(dir, 'pages', 'private-static.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
      export default definePage({
        label: 'Private Static',
        render: 'static',
        reads: ['item'],
        component: () => null,
      });`,
    );
    await assert.rejects(() => loadApp(dir), /\[page-render\]/);

    // render: 'client' (SPA-only opt-out) is valid on any page, including private ones.
    writeFileSync(
      join(dir, 'pages', 'private-static.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
      export default definePage({
        label: 'Private Canvas',
        render: 'client',
        reads: ['item'],
        component: () => null,
      });`,
    );
    const ok = await loadApp(dir);
    assert.equal((ok.app.views['private-static'] as { page?: { render?: string } }).page?.render, 'client');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP integration: public definePage with render: "static", duration cache, and seo serves zero-JS cached HTML (and render: "client" skips SSR)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-static-http-'));
  const dbFile = join(dir, 'editorial.db');
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE article (id INTEGER PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL);
    INSERT INTO article (id, title, summary) VALUES (1, 'Zero JS Craft', 'Rendered completely on the server.');
  `);
  db.close();

  const owner = 'static-editorial';
  clearJournal(owner);
  const registry = new Registry();
  registry.add({ id: owner, name: 'Editorial', url: dbFile, source: 'config', writable: true });

  mkdirSync(join(dir, 'pages'), { recursive: true });
  writeFileSync(
    join(dir, 'app.ts'),
    `export default {
      id: 'journal',
      name: 'Journal',
      connection: '${owner}',
      resources: { article: { access: 'write', recordLabel: '{title}' } },
      views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title', 'summary'] } },
      nav: ['articles'],
      home: [{ view: 'about', signedOut: true }, { view: 'articles' }],
      auth: {
        providers: ['email'],
        roles: { editor: { read: true, write: true } },
        public: { read: ['article'] },
      },
    };`,
  );
  writeFileSync(
    join(dir, 'pages', 'about.page.tsx'),
    `import { definePage, Heading, Stack, Text } from '@mistriwork/mistri/page';
    const page = definePage({
      label: 'About',
      public: true,
      head: false,
      render: 'static',
      cache: { fresh: '2 minutes', stale: '10 minutes', tags: ['editorial'] },
      seo: {
        title: 'About Journal',
        description: 'Zero-JS server-rendered editorial page',
        robots: 'index, follow',
        type: 'article',
        jsonLd: { '@context': 'https://schema.org', '@type': 'AboutPage', name: 'About Journal' },
      },
      reads: ['article'],
      component: function AboutPage() {
        const rows = page.useRows('article', { show: ['id', 'title', 'summary'], limit: 5 });
        return (
          <Stack>
            <Heading level={1}>Journal Dispatch</Heading>
            {(rows.data ?? []).map((row) => (
              <Text key={String(row.id)}>{String(row.title)} — {String(row.summary)}</Text>
            ))}
          </Stack>
        );
      },
    });
    export default page;`,
  );
  writeFileSync(
    join(dir, 'pages', 'canvas.page.tsx'),
    `import { definePage } from '@mistriwork/mistri/page';
    export default definePage({
      label: 'Canvas',
      public: true,
      render: 'client',
      reads: ['article'],
      component: () => <div>CLIENT_ONLY_CANVAS_MARKER</div>,
    });`,
  );

  const loaded = await loadApp(dir);
  const host: AppHost = {
    app: loaded,
    pages: loaded.pages,
    auth: {
      spec: loaded.app.auth!,
      store: 'not-used',
      handler: async () => {},
      session: async () => null,
      close: async () => {},
    },
  };

  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages: loaded.pages });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  bound.port = port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res1 = await fetch(`${baseUrl}/about`);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('x-mistri-cache'), 'MISS');
    assert.equal(res1.headers.get('cache-control'), 'public, max-age=0, s-maxage=120, stale-while-revalidate=600');
    assert.match(res1.headers.get('cache-tag') ?? '', /mistri:journal:article/);
    assert.match(res1.headers.get('cache-tag') ?? '', /mistri:journal:tag:editorial/);
    assert.match(res1.headers.get('content-security-policy') ?? '', /script-src 'none'/);
    const html = await res1.text();

    // Server-rendered database content is present in HTML.
    assert.match(html, /Journal Dispatch/);
    assert.match(html, /Zero JS Craft/);
    assert.match(html, /data-ssr="page" data-render="static"/);
    assert.match(html, /<title>About Journal<\/title>/);
    assert.match(html, /<meta name="robots" content="index, follow">/);
    assert.match(html, /<meta property="og:type" content="article">/);
    assert.match(html, /<script type="application\/ld\+json">.*"AboutPage".*<\/script>/);

    // Literally zero executable <script> tags and zero JS modulepreloads!
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
    assert.equal(scripts.length, 1);
    assert.match(scripts[0]![1], /application\/ld\+json/);
    assert.equal(html.includes('modulepreload'), false);
    assert.equal(html.includes('mistri-first-paint'), false);

    // Second request hits ISR cache directly.
    const res2 = await fetch(`${baseUrl}/about`);
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('x-mistri-cache'), 'HIT');
    assert.equal(res2.headers.get('etag'), res1.headers.get('etag'));

    // render: 'client' skips server-side React rendering and serves the SPA shell directly.
    const clientOnly = await fetch(`${baseUrl}/canvas`);
    assert.equal(clientOnly.status, 200);
    const clientHtml = await clientOnly.text();
    assert.equal(clientHtml.includes('CLIENT_ONLY_CANVAS_MARKER'), false);
    assert.doesNotMatch(clientHtml, /<main[^>]*data-ssr="page"/);
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await registry.closeAll();
    clearJournal(owner);
    rmSync(dir, { recursive: true, force: true });
  }
});
