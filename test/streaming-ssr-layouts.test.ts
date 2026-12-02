import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { publicComponentIds } from '../packages/mistri/src/shared/appComponentPlaces.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

async function readChunks(url: string): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  chunks: Array<{ at: number; text: string }>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const req = http.get(url, (res) => {
      const chunks: Array<{ at: number; text: string }> = [];
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => chunks.push({ at: Date.now() - start, text: chunk }));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          chunks,
          body: chunks.map((c) => c.text).join(''),
        }),
      );
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

describe('Phase 3: Streaming SSR (<Suspense> + CSP nonce) and Nested Layouts (_layout.tsx)', () => {
  it('streams <Suspense> boundaries progressively with per-request CSP nonce and renders nested layouts outer-to-inner', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-phase3-'));
    const dbPath = join(dir, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        summary TEXT NOT NULL
      );
      INSERT INTO item (name, summary) VALUES ('Stream Guide', 'Progressive HTML with Suspense');
    `);
    sqlite.close();

    await mkdir(join(dir, 'pages', 'docs'), { recursive: true });
    await writeFile(
      join(dir, 'app.ts'),
      `export default {
  id: 'docsapp',
  name: 'Docs App',
  connection: 'main',
  resources: { item: {} },
  views: { items: { kind: 'list', from: 'item', label: 'Items' } },
  nav: ['items'],
  auth: {
    roles: { admin: { read: true, write: true } },
    public: { read: ['item'] },
  },
};
`,
    );

    // Root layout: wraps all non-bare free-form pages
    await writeFile(
      join(dir, 'pages', '_layout.tsx'),
      `import { defineLayout, type LayoutProps } from '@mistriwork/mistri/page';
export default defineLayout({
  reads: ['item'],
  component: function RootLayout({ children, path }: LayoutProps) {
    return (
      <div className="root-layout-shell" data-root-path={path}>
        <nav data-testid="root-layout-nav">Global Docs Shell</nav>
        {children}
      </div>
    );
  },
});
`,
    );

    // Subdirectory layout: wraps pages under pages/docs/
    await writeFile(
      join(dir, 'pages', 'docs', '_layout.tsx'),
      `import { defineLayout, type LayoutProps } from '@mistriwork/mistri/page';
export default defineLayout({
  component: function DocsLayout({ children, path }: LayoutProps) {
    return (
      <div className="docs-layout-shell" data-docs-path={path}>
        <aside data-testid="docs-sidebar">Docs Section Rail</aside>
        <div className="docs-slot">{children}</div>
      </div>
    );
  },
});
`,
    );

    // Nested public page under pages/docs/
    await writeFile(
      join(dir, 'pages', 'docs', 'guide.page.tsx'),
      `import { definePage, useRows } from '@mistriwork/mistri/page';
const page = definePage({
  label: 'Guide',
  public: true,
  reads: ['item'],
  component: function GuidePage() {
    const items = page.useRows('item', { show: ['id', 'name', 'summary'] });
    return (
      <article data-testid="guide-article">
        <h1>Documentation Guide</h1>
        {(items.data ?? []).map((row) => (
          <p key={String(row.id)}>{String(row.name)}: {String(row.summary)}</p>
        ))}
      </article>
    );
  },
});
export default page;
`,
    );

    // Bare public page under pages/docs/ (must skip both root and docs layouts)
    await writeFile(
      join(dir, 'pages', 'docs', 'bare-note.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Bare Note',
  public: true,
  layout: 'bare',
  reads: [],
  component: function BareNotePage() {
    return <section data-testid="bare-content">Standalone Bare Page</section>;
  },
});
`,
    );

    // Streaming public page using React 19 Suspense + delayed async promise
    await writeFile(
      join(dir, 'pages', 'stream.page.tsx'),
      `import { Suspense, use } from 'react';
import { definePage } from '@mistriwork/mistri/page';

function SlowSection({ promise }: { promise: Promise<string> }) {
  const message = use(promise);
  return <div data-testid="slow-resolved">{message}</div>;
}

export default definePage({
  label: 'Stream Demo',
  public: true,
  reads: [],
  component: function StreamDemoPage() {
    const delayed = new Promise<string>((resolve) => {
      setTimeout(() => resolve('Streamed async chunk arrived!'), 120);
    });
    return (
      <section data-testid="stream-shell">
        <h1>Immediate Shell Heading</h1>
        <Suspense fallback={<p data-testid="stream-fallback">Loading slow section...</p>}>
          <SlowSection promise={delayed} />
        </Suspense>
      </section>
    );
  },
});
`,
    );

    const loaded = await loadApp(dir);
    assert.ok(loaded.components, 'expected compiled components including layouts');

    // Verify nested layout discovery and publicComponentIds inclusion
    const publicIds = publicComponentIds(loaded.app, loaded.pages);
    assert.ok(publicIds.has('layout-root'), 'root layout must be in publicComponentIds');
    assert.ok(publicIds.has('layout-docs'), 'docs layout must be in publicComponentIds');
    assert.ok(publicIds.has('page-docs-guide'), 'docs-guide page must be in publicComponentIds');
    assert.ok(publicIds.has('page-stream'), 'stream page must be in publicComponentIds');

    const registry = new Registry();
    clearJournal('main');
    registry.add({ id: 'main', name: 'Main', url: dbPath, source: 'config', writable: true });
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
      // 1. Nested layouts render outer-to-inner on /docs-guide and preload layout assets
      const guide = await readChunks(`${baseUrl}/docs-guide`);
      assert.equal(guide.status, 200);
      assert.match(guide.body, /data-component="layout-root"/);
      assert.match(guide.body, /data-root-path="docs-guide"/);
      assert.match(guide.body, /Global Docs Shell/);
      assert.match(guide.body, /data-component="layout-docs"/);
      assert.match(guide.body, /data-docs-path="docs-guide"/);
      assert.match(guide.body, /Docs Section Rail/);
      assert.match(guide.body, /Documentation Guide/);
      assert.match(guide.body, /Stream Guide/);
      assert.match(guide.body, /Progressive HTML with Suspense/);
      // Outer-to-inner ordering check
      assert.ok(
        guide.body.indexOf('data-component="layout-root"') < guide.body.indexOf('data-component="layout-docs"'),
        'root layout must wrap docs layout',
      );
      assert.ok(
        guide.body.indexOf('data-component="layout-docs"') < guide.body.indexOf('data-component="page-docs-guide"'),
        'docs layout must wrap guide page',
      );

      // 2. Bare page skips all nested layouts
      const bare = await readChunks(`${baseUrl}/docs-bare-note`);
      assert.equal(bare.status, 200);
      assert.match(bare.body, /Standalone Bare Page/);
      assert.doesNotMatch(bare.body, /Global Docs Shell/);
      assert.doesNotMatch(bare.body, /Docs Section Rail/);

      // 3. True progressive <Suspense> streaming with per-request CSP nonce (no unsafe-inline!)
      const stream1 = await readChunks(`${baseUrl}/stream`);
      assert.equal(stream1.status, 200);
      const csp1 = String(stream1.headers['content-security-policy'] ?? '');
      const scriptSrc1 = csp1
        .split(';')
        .map((s) => s.trim())
        .find((s) => s.startsWith('script-src '));
      assert.ok(scriptSrc1, 'expected script-src directive in CSP');
      assert.doesNotMatch(scriptSrc1, /'unsafe-inline'/, 'streaming SSR must never introduce unsafe-inline in script-src');
      const nonceMatch1 = /'nonce-([A-Za-z0-9+/=]+)'/.exec(scriptSrc1);
      assert.ok(nonceMatch1, `expected nonce in script-src, got: ${scriptSrc1}`);
      const nonce1 = nonceMatch1[1]!;

      // Shell + fallback + resolved async Suspense chunk all present in streamed HTML
      assert.match(stream1.body, /data-ssr="page"/);
      assert.match(stream1.body, /Immediate Shell Heading/);
      assert.match(stream1.body, /Loading slow section\.\.\./);
      assert.match(stream1.body, /Streamed async chunk arrived!/);

      // React's inline swap script carries the exact CSP nonce from the header
      assert.ok(
        stream1.body.includes(`<script nonce="${nonce1}">`),
        `expected React streaming swap script with matching nonce="${nonce1}"`,
      );

      // Verify progressive delivery: shell fallback arrived in an earlier chunk than the resolved content
      const fallbackIdx = stream1.chunks.findIndex((c) => c.text.includes('Loading slow section...'));
      const resolvedIdx = stream1.chunks.findIndex((c) => c.text.includes('Streamed async chunk arrived!'));
      assert.ok(
        fallbackIdx >= 0 && resolvedIdx > fallbackIdx,
        `expected fallback chunk (${fallbackIdx}) before resolved chunk (${resolvedIdx})`,
      );

      // Second request gets a fresh cryptographic nonce
      const stream2 = await readChunks(`${baseUrl}/stream`);
      const csp2 = String(stream2.headers['content-security-policy'] ?? '');
      const nonce2 = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp2)?.[1];
      assert.ok(nonce2 && nonce2 !== nonce1, 'each streamed response must receive a fresh per-request nonce');
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await registry.closeAll();
      clearJournal('main');
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces auth.public read boundaries when a layout declares reads wrapping a public page', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-phase3-reads-'));
    const dbPath = join(dir, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE secret (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
    `);
    sqlite.close();

    await mkdir(join(dir, 'pages'), { recursive: true });
    await writeFile(
      join(dir, 'app.ts'),
      `export default {
  id: 'privapp',
  name: 'Private Layout Check',
  connection: 'main',
  resources: {
    item: {},
    secret: {},
  },
  views: { items: { kind: 'list', from: 'item', label: 'Items' } },
  nav: ['items'],
  auth: {
    roles: { admin: { read: true, write: true } },
    public: { read: ['item'] },
  },
};
`,
    );
    await writeFile(
      join(dir, 'pages', '_layout.tsx'),
      `import { defineLayout, type LayoutProps } from '@mistriwork/mistri/page';
export default defineLayout({
  reads: ['secret'],
  component: function BadPublicLayout({ children }: LayoutProps) {
    return <div>{children}</div>;
  },
});
`,
    );
    await writeFile(
      join(dir, 'pages', 'home.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Home',
  public: true,
  reads: ['item'],
  component: function HomePage() {
    return <h1>Home</h1>;
  },
});
`,
    );

    try {
      await assert.rejects(() => loadApp(dir), /auth\.public|public.*secret|secret.*public/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('streams SSR with <Suspense> for signed-in private pages and resolves dynamic seo({ data, params }) from loaders', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-signedin-ssr-seo-'));
    const dbPath = join(dir, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE article (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL);
      INSERT INTO article (id, slug, title, summary) VALUES (1, 'craft', 'Live Loader Title', 'Dynamic SEO from loader');
    `);
    sqlite.close();

    const owner = 'signedin-ssr-main';
    clearJournal(owner);
    const registry = new Registry();
    registry.add({ id: owner, name: 'SignedInSSR', url: dbPath, source: 'config', writable: true });

    await mkdir(join(dir, 'node_modules', '@mistriwork'), { recursive: true });
    await symlink(join(process.cwd(), 'packages', 'mistri'), join(dir, 'node_modules', '@mistriwork', 'mistri'), 'dir');
    await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
    await mkdir(join(dir, 'pages'), { recursive: true });
    await writeFile(
      join(dir, 'app.ts'),
      `export default {
  id: 'portal',
  name: 'Portal',
  connection: '${owner}',
  resources: { article: {} },
  views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title'] } },
  nav: ['articles'],
  auth: {
    roles: { member: { read: true } },
    public: { read: ['article'] },
  },
};
`,
    );
    await writeFile(
      join(dir, 'commands.ts'),
      `import { defineCommands, defineLoader, defineLoaders } from '@mistriwork/mistri/commands';
export default defineCommands({});
export const loaders = defineLoaders({
  featured: defineLoader({
    reads: ['article'],
    async load({ db }) {
      const row = await db.article.where({ slug: 'craft' }).first();
      return { article: row ?? null };
    },
  }),
});
`,
    );
    await writeFile(
      join(dir, 'pages', '_layout.tsx'),
      `import { defineLayout, type LayoutProps } from '@mistriwork/mistri/page';
export default defineLayout({
  component: function PortalLayout({ children }: LayoutProps) {
    return <div data-portal-layout="1">{children}</div>;
  },
});
`,
    );
    // Private signed-in page (NO public: true!) using <Suspense> streaming SSR
    await writeFile(
      join(dir, 'pages', 'workspace.page.tsx'),
      `import { Suspense } from 'react';
import { definePage } from '@mistriwork/mistri/page';

let settled = false;
let pending: Promise<void> | undefined;
function SlowPrivateMetrics() {
  if (!settled) {
    pending ??= new Promise<void>((r) => setTimeout(() => { settled = true; r(); }, 40));
    throw pending;
  }
  return <p data-private-stream="ok">Signed-In Streamed KPI: 42</p>;
}

const page = definePage({
  label: 'Workspace',
  reads: ['article'],
  component: function WorkspacePage() {
    const rows = page.useRows('article', { show: ['id', 'title'], limit: 5 });
    return (
      <section>
        <h1>Private Workspace Shell</h1>
        <p>{(rows.data ?? []).map((r) => String(r.title)).join(', ')}</p>
        <Suspense fallback={<p>Loading private KPI...</p>}>
          <SlowPrivateMetrics />
        </Suspense>
      </section>
    );
  },
});
export default page;
`,
    );
    // Public page with dynamic seo({ data, params }) reusing its loader data (zero duplicate DB queries!)
    await writeFile(
      join(dir, 'pages', 'spotlight.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Spotlight',
  public: true,
  reads: ['article'],
  loader: 'featured',
  seo: ({ data }) => {
    const item = (data as { article?: { title?: string; summary?: string } } | null)?.article;
    if (!item?.title) return undefined;
    return {
      title: item.title + ' · Portal',
      description: item.summary,
      robots: 'index, follow',
      type: 'article',
      jsonLd: { '@context': 'https://schema.org', '@type': 'Article', headline: item.title },
    };
  },
  component: function SpotlightPage({ data }) {
    const item = (data as { article?: { title?: string } } | null)?.article;
    return <article><h1>{item?.title ?? 'Empty'}</h1></article>;
  },
});
`,
    );

    const loaded = await loadApp(dir);
    let currentSession: { id: string; role: string } | null = null;
    const host: AppHost = {
      app: loaded,
      pages: loaded.pages,
      auth: {
        spec: loaded.app.auth!,
        store: 'not-used',
        handler: async () => {},
        session: async () =>
          currentSession ? { id: currentSession.id, who: 'alice@example.com', name: 'Alice', role: currentSession.role } : null,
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
      // 1. Anonymous visitor on private /workspace does NOT receive signed-in SSR markup
      const anon = await readChunks(`${baseUrl}/workspace`);
      assert.equal(anon.status, 200);
      assert.doesNotMatch(anon.body, /Private Workspace Shell/);
      assert.doesNotMatch(anon.body, /Signed-In Streamed KPI/);

      // 2. Signed-in user on private /workspace DOES receive progressive streaming SSR + nested layout + private no-store!
      currentSession = { id: 'u-alice', role: 'member' };
      const signed = await readChunks(`${baseUrl}/workspace`);
      assert.equal(signed.status, 200);
      assert.equal(signed.headers['cache-control'], 'private, no-store');
      assert.equal(signed.headers['x-mistri-cache'], undefined);
      const csp = String(signed.headers['content-security-policy'] ?? '');
      const scriptSrc = csp
        .split(';')
        .map((s) => s.trim())
        .find((s) => s.startsWith('script-src '));
      assert.ok(scriptSrc);
      assert.match(scriptSrc, /'nonce-[A-Za-z0-9+/=]+'/);
      assert.doesNotMatch(scriptSrc, /'unsafe-inline'/);
      assert.match(signed.body, /data-portal-layout="1"/);
      assert.match(signed.body, /Private Workspace Shell/);
      assert.match(signed.body, /Live Loader Title/);
      assert.match(signed.body, /Loading private KPI\.\.\./);
      assert.match(signed.body, /Signed-In Streamed KPI: 42/);

      // 3. Public page with dynamic seo({ data, params }) populates <title>, description, og:title, robots & JSON-LD from loader!
      currentSession = null;
      const spot = await readChunks(`${baseUrl}/spotlight`);
      assert.equal(spot.status, 200);
      assert.match(spot.body, /<title>Live Loader Title · Portal<\/title>/);
      assert.match(spot.body, /<meta name="robots" content="index, follow">/);
      assert.match(spot.body, /<meta property="og:title" content="Live Loader Title · Portal">/);
      assert.match(spot.body, /<meta property="og:description" content="Dynamic SEO from loader">/);
      assert.match(spot.body, /<script type="application\/ld\+json">.*"headline":"Live Loader Title".*<\/script>/);
      assert.match(spot.body, /<h1>Live Loader Title<\/h1>/);
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await registry.closeAll();
      clearJournal(owner);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
