/**
 * End-to-end HTTP + SSR + SEO + sitemap verification for `definePage({ path })`:
 *  - Static multi-segment path (`path: '/collections/featured'`)
 *  - Dynamic `:param` segment (`path: '/category/:slug'`) with auto-inferred `params` and `seo({ params })`
 *  - Dynamic multi-param + declarative `record` + `slug: true` (`path: '/pieces/:category/:id'`) with
 *    canonical 301 redirect from `/pieces/cameras/1` -> `/pieces/cameras/1-leica-m3` and `href.record('piece', row)`
 *  - Catch-all `*slug` segment (`path: '/docs/*slug'`) matching nested paths (`/docs/guides/getting-started`)
 *  - Sitemap inclusion of static multi-segment pages and exclusion of parameterized `:param`/`*slug` routes
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

describe('definePage({ path }) dynamic & catch-all routes end-to-end', () => {
  it('renders SSR, SEO, 301 canonical slugs, catch-all params, and sitemap for custom page paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-page-paths-'));
    const dbPath = join(dir, 'shop.db');
    const appDir = join(dir, 'app');
    const pagesDir = join(appDir, 'pages');
    mkdirSync(pagesDir, { recursive: true });

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        price_cents INTEGER NOT NULL
      );
      INSERT INTO item (title, category, price_cents) VALUES
        ('Leica M3', 'cameras', 245000),
        ('Braun SK4', 'audio', 180000);
    `);
    db.close();

    writeFileSync(
      join(appDir, 'app.ts'),
      `import { defineApp } from '@mistriwork/mistri/app';
export default defineApp({
  id: 'gallery',
  name: 'Gallery',
  connection: 'gallery',
  home: 'featured',
  auth: {
    roles: {
      admin: { read: true, write: true },
    },
    public: {
      read: ['item'],
    },
  },
  resources: {
    item: {
      recordLabel: '{title}',
      slug: true,
    },
  },
  views: {},
  nav: [],
});
`,
    );

    writeFileSync(
      join(pagesDir, 'featured.page.tsx'),
      `import type { ReactNode } from 'react';
import { definePage, useHref } from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Featured',
  path: '/collections/featured',
  public: true,
  reads: ['item'],
  seo: { title: 'Featured Pieces', description: 'Hand-picked gallery objects' },
  component(): ReactNode {
    const href = useHref();
    const rows = page.useRows('item', { show: ['id', 'title', 'category'], sort: 'id asc' });
    return (
      <main data-page="featured">
        <h1>Featured Collection</h1>
        {(rows.data ?? []).map((row) => (
          <a key={String(row.id)} data-piece-link={String(row.id)} href={href.record('piece', row)}>
            {String(row.title)}
          </a>
        ))}
        <a data-cat-link="cameras" href={href.page('category', { slug: 'cameras' })}>Cameras</a>
        <a data-docs-link="guide" href={href.page('docs', { slug: 'guides/getting-started' })}>Guide</a>
      </main>
    );
  },
});
export default page;
`,
    );

    writeFileSync(
      join(pagesDir, 'category.page.tsx'),
      `import type { ReactNode } from 'react';
import { definePage } from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Category',
  path: '/category/:slug',
  public: true,
  reads: ['item'],
  cache: '1 minute',
  seo({ params }) {
    return {
      title: \`Category: \${params.slug}\`,
      description: \`Browse \${params.slug} in Gallery\`,
    };
  },
  component(): ReactNode {
    const [slug] = page.useParam('slug');
    const rows = page.useRows('item', {
      show: ['id', 'title', 'category'],
      where: slug ? { category: slug } : undefined,
      sort: 'id asc',
    });
    return (
      <main data-page="category" data-slug={slug ?? ''}>
        <h1>Category {slug}</h1>
        {(rows.data ?? []).map((row) => (
          <div key={String(row.id)} data-item-title={String(row.title)}>{String(row.title)}</div>
        ))}
      </main>
    );
  },
});
export default page;
`,
    );

    writeFileSync(
      join(pagesDir, 'piece.page.tsx'),
      `import type { ReactNode } from 'react';
import { definePage } from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Piece',
  path: '/pieces/:category/:id',
  public: true,
  record: {
    from: 'item',
    show: ['id', 'title', 'category', 'price_cents'],
  },
  seo({ record, params }) {
    if (!record) return { title: 'Not found', robots: 'noindex' };
    return {
      title: \`\${record.title} in \${params.category}\`,
      description: \`Item \${record.id} in \${params.category}\`,
    };
  },
  component({ record }): ReactNode {
    const [category] = page.useParam('category');
    return (
      <main data-page="piece" data-category={category ?? ''}>
        <h1>{record ? String(record.title) : 'Missing'}</h1>
      </main>
    );
  },
});
export default page;
`,
    );

    writeFileSync(
      join(pagesDir, 'docs.page.tsx'),
      `import type { ReactNode } from 'react';
import { definePage } from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Docs',
  path: '/docs/*slug',
  public: true,
  reads: ['item'],
  seo({ params }) {
    return {
      title: \`Docs: \${params.slug}\`,
      description: \`Documentation for \${params.slug}\`,
    };
  },
  component(): ReactNode {
    const [slug] = page.useParam('slug');
    return <main data-page="docs" data-doc-slug={slug ?? ''}><h1>{slug}</h1></main>;
  },
});
export default page;
`,
    );

    writeFileSync(
      join(pagesDir, 'showroom.page.tsx'),
      `import type { ReactNode } from 'react';
import { definePage } from '@mistriwork/mistri/page';

export default definePage({
  label: 'Showroom',
  path: '/showroom/:slug',
  public: true,
  rows: {
    matching: {
      from: 'item',
      where: ({ params: { slug } }) => (slug === 'none' ? false : { category: slug }),
      show: ['id', 'title'],
    },
    all: {
      from: 'item',
      show: ['id', 'title'],
      sort: 'id asc',
    },
  },
  seo({ params: { slug }, rows: { matching, all } }) {
    return {
      title: \`Showroom \${slug}: \${matching.length} of \${all.length}\`,
    };
  },
  component({ params: { slug }, rows: { matching, all } }): ReactNode {
    return (
      <main data-page="showroom" data-slug={slug} data-matching={String(matching.length)} data-all={String(all.length)}>
        {matching.map((r) => (
          <span key={r.id}>{r.title}</span>
        ))}
      </main>
    );
  },
});
`,
    );

    const registry = new Registry();
    let server: http.Server | undefined;
    try {
      await registry.add({ id: 'gallery', name: 'Gallery', url: dbPath, writable: true, source: 'config' });
      const loaded = await loadApp(appDir);
      const appHost: AppHost = {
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
      server = createApp({ registry, bound, apps: [appHost], pages: loaded.pages });
      server.listen(0, bound.host);
      await once(server, 'listening');
      const { port } = server.address() as { port: number };
      bound.port = port;
      const baseUrl = `http://127.0.0.1:${port}`;

      // 1. Static multi-segment path `/collections/featured` renders SSR and links to dynamic pattern pages
      const featuredRes = await fetch(`${baseUrl}/collections/featured`);
      assert.equal(featuredRes.status, 200);
      const featuredHtml = await featuredRes.text();
      assert.match(featuredHtml, /Featured Collection/);
      assert.match(featuredHtml, /href="\/pieces\/cameras\/1-leica-m3"/);
      assert.match(featuredHtml, /href="\/pieces\/audio\/2-braun-sk4"/);
      assert.match(featuredHtml, /href="\/category\/cameras"/);
      assert.match(featuredHtml, /href="\/docs\/guides\/getting-started"/);

      // 2. Dynamic `:slug` segment passes param to SSR component + `seo({ params })` + ISR cache
      const cat1 = await fetch(`${baseUrl}/category/cameras`);
      assert.equal(cat1.status, 200);
      assert.equal(cat1.headers.get('x-mistri-cache'), 'MISS');
      const catHtml = await cat1.text();
      assert.match(catHtml, /<title>Category: cameras<\/title>/);
      assert.match(catHtml, /data-slug="cameras"/);
      assert.match(catHtml, /data-item-title="Leica M3"/);
      assert.doesNotMatch(catHtml, /data-item-title="Braun SK4"/);

      const cat2 = await fetch(`${baseUrl}/category/cameras`);
      assert.equal(cat2.status, 200);
      assert.equal(cat2.headers.get('x-mistri-cache'), 'HIT');

      // 3. Dynamic multi-param + record + slug: bare `/pieces/cameras/1` 301-redirects to slugged canonical URL
      const barePiece = await fetch(`${baseUrl}/pieces/cameras/1`, { redirect: 'manual' });
      assert.equal(barePiece.status, 301);
      assert.equal(barePiece.headers.get('location'), '/pieces/cameras/1-leica-m3');

      const canonicalPiece = await fetch(`${baseUrl}/pieces/cameras/1-leica-m3`);
      assert.equal(canonicalPiece.status, 200);
      const pieceHtml = await canonicalPiece.text();
      assert.match(pieceHtml, /<title>Leica M3 in cameras<\/title>/);
      assert.match(pieceHtml, /data-category="cameras"/);
      assert.match(pieceHtml, /<h1>Leica M3<\/h1>/);

      // Missing record on dynamic pattern emits `noindex` from `seo({ record: null })`
      const missingPiece = await fetch(`${baseUrl}/pieces/cameras/999`);
      assert.equal(missingPiece.status, 200);
      const missingHtml = await missingPiece.text();
      assert.match(missingHtml, /name="robots" content="noindex"/);

      // 4. Catch-all `*slug` passes multi-segment path into SSR component and `seo({ params })`
      const docsRes = await fetch(`${baseUrl}/docs/guides/getting-started`);
      assert.equal(docsRes.status, 200);
      const docsHtml = await docsRes.text();
      assert.match(docsHtml, /<title>Docs: guides\/getting-started<\/title>/);
      assert.match(docsHtml, /data-doc-slug="guides\/getting-started"/);

      // 5. Named-map `definePage({ rows: { matching, all } })` preloads multiple queries in parallel & skips `where => false`
      const showRes = await fetch(`${baseUrl}/showroom/cameras`);
      assert.equal(showRes.status, 200);
      const showHtml = await showRes.text();
      assert.match(showHtml, /<title>Showroom cameras: 1 of 2<\/title>/);
      assert.match(showHtml, /data-matching="1"/);
      assert.match(showHtml, /data-all="2"/);
      assert.match(showHtml, /Leica M3/);

      const showNone = await fetch(`${baseUrl}/showroom/none`);
      assert.equal(showNone.status, 200);
      const showNoneHtml = await showNone.text();
      assert.match(showNoneHtml, /<title>Showroom none: 0 of 2<\/title>/);
      assert.match(showNoneHtml, /data-matching="0"/);
      assert.match(showNoneHtml, /data-all="2"/);

      // 6. Sitemap includes static multi-segment page `/collections/featured` and excludes `:param` / `*slug` patterns
      const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
      assert.equal(sitemapRes.status, 200);
      const sitemapXml = await sitemapRes.text();
      assert.match(sitemapXml, /\/collections\/featured<\/loc>/);
      assert.doesNotMatch(sitemapXml, /:slug/);
      assert.doesNotMatch(sitemapXml, /\*slug/);
      assert.doesNotMatch(sitemapXml, /:category/);
    } finally {
      if (server) {
        server.close();
        await once(server, 'close');
      }
      await registry.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
