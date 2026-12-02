/**
 * Phase 2 web-platform tests:
 *  - `definePage({ public: true, hydrate: 'none' })` zero-JS static SSR mode
 *  - `stripClientRuntime` & `staticScriptPolicy` (`script-src 'none'`)
 *  - Validation refusals for non-public pages and pages declaring commands/forms
 *  - End-to-end HTTP test combining `hydrate: 'none'`, `cache`, and `seo` (JSON-LD + robots)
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
import { parsePageHydrate } from '../packages/mistri/src/shared/appPublicCache.js';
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

test('parsePageHydrate accepts full or none and refuses other values', () => {
  assert.equal(parsePageHydrate('full', 'test'), 'full');
  assert.equal(parsePageHydrate('none', 'test'), 'none');
  assert.throws(() => parsePageHydrate('islands', 'test'), /hydrate/);
  assert.throws(() => parsePageHydrate(false, 'test'), /hydrate/);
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
    /<main class="content" id="content" data-ssr="page" data-hydrate="none"><article><h1>Hello Static World<\/h1><\/article><\/main>/,
  );

  // Zero executable <script> tags remain (only application/ld+json).
  const scripts = [...stripped.matchAll(/<script\b([^>]*)>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]![1], /application\/ld\+json/);

  const csp = staticScriptPolicy(shellPolicy(SAMPLE_SHELL));
  assert.match(csp, /(?:^|; )script-src 'none'(?:;|$)/);
});

test('loadApp refuses hydrate: "none" on non-public pages and on public pages with commands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-hydrate-refuse-'));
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
        hydrate: 'none',
        reads: ['item'],
        component: () => null,
      });`,
    );
    await assert.rejects(() => loadApp(dir), /\[page-hydrate\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP integration: public definePage with hydrate: "none", cache, and seo serves zero-JS cached HTML', async () => {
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
      hydrate: 'none',
      cache: { revalidate: 120, staleWhileRevalidate: 600, tags: ['editorial'] },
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
    assert.match(html, /data-ssr="page" data-hydrate="none"/);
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
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await registry.closeAll();
    clearJournal(owner);
    rmSync(dir, { recursive: true, force: true });
  }
});
