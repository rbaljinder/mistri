/**
 * End-to-end verification of Foundry Market (`examples/apps/foundry`) exercising
 * the standalone Web Platform features:
 *  - Mistri Duration ISR cache (`MISS` -> `HIT`, `s-maxage`, `stale-while-revalidate`, `Cache-Tag`)
 *  - Nested layout (`pages/_layout.tsx`) wrapping SSR storefront HTML
 *  - Single-file VDP declarative `definePage({ record })` with `include` + co-located dynamic `seo({ record })`
 *    on `pages/item.page.tsx` emitting per-listing `<title>` and Schema.org `Product` + `Offer` + seller JSON-LD
 *  - Public RSS 2.0 XML custom route (`routes/feed.xml.route.ts`)
 *  - Dynamic env-aware middleware (`middleware.ts`, `FOUNDRY_EDITION` / `FOUNDRY_DISABLE_HEADERS`)
 *  - Enhanced `ui.redirects` (`/shop/*` 301 -> `/browse`) and `ui.rewrites` (`/collection` -> `/browse`)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const ROOT = resolve('.');
const FOUNDRY_DIR = join(ROOT, 'examples/apps/foundry');

describe('Foundry Market Web Platform end-to-end', () => {
  it('serves cached SSR storefront, dynamic Product JSON-LD, nested layout, RSS feed, env middleware, redirects, and rewrites', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-foundry-web-'));
    const dbPath = join(dir, 'foundry.db');
    const prevEdition = process.env.FOUNDRY_EDITION;
    const prevDisable = process.env.FOUNDRY_DISABLE_HEADERS;
    const registry = new Registry();
    let server: http.Server | undefined;

    try {
      const child = spawn(process.execPath, [join(ROOT, 'examples/databases/foundry/seed.mjs'), dbPath], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const [code] = await once(child, 'exit');
      assert.equal(code, 0, `foundry seed failed: ${stderr}`);

      await registry.add({ id: 'foundry', name: 'Foundry', url: dbPath, writable: true, source: 'config' });
      const loaded = await loadApp(FOUNDRY_DIR);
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

      // 1. Public door page: ISR MISS -> HIT, Store JSON-LD, nested _layout.tsx, env middleware header
      process.env.FOUNDRY_EDITION = 'autumn-2026';
      delete process.env.FOUNDRY_DISABLE_HEADERS;

      const door1 = await fetch(`${baseUrl}/`);
      assert.equal(door1.status, 200);
      assert.equal(door1.headers.get('x-foundry-edition'), 'autumn-2026');
      assert.equal(door1.headers.get('x-mistri-cache'), 'MISS');
      assert.match(door1.headers.get('cache-control') ?? '', /s-maxage=120, stale-while-revalidate=600/);
      assert.match(door1.headers.get('cache-tag') ?? '', /foundry:door/);
      const doorHtml = await door1.text();
      assert.match(doorHtml, /data-foundry-layout="storefront"/);
      assert.match(doorHtml, /Foundry Market — Curated Vintage Design &amp; Objects/);
      assert.match(doorHtml, /"@type":"Store"/);
      const itemLinkMatch = /href="(\/item\/1-[a-z0-9-]+)"/.exec(doorHtml);
      assert.ok(itemLinkMatch, 'expected door SSR HTML to link to clean slugged /item/1-{slug} URL');
      const canonicalItemPath = itemLinkMatch[1]!;
      assert.match(doorHtml, /href="\/category\/cameras"/);

      const door2 = await fetch(`${baseUrl}/`);
      assert.equal(door2.status, 200);
      assert.equal(door2.headers.get('x-mistri-cache'), 'HIT');

      // 2. Dynamic env middleware predicate toggle (no restart)
      process.env.FOUNDRY_DISABLE_HEADERS = 'true';
      const doorNoHeader = await fetch(`${baseUrl}/`);
      assert.equal(doorNoHeader.status, 200);
      assert.equal(doorNoHeader.headers.get('x-foundry-edition'), null);
      delete process.env.FOUNDRY_DISABLE_HEADERS;

      // 3. Dynamic category page (/category/:slug): SSR, per-category SEO + CollectionPage JSON-LD, ISR MISS -> HIT
      const catRes1 = await fetch(`${baseUrl}/category/cameras`);
      assert.equal(catRes1.status, 200);
      assert.equal(catRes1.headers.get('x-mistri-cache'), 'MISS');
      assert.match(catRes1.headers.get('cache-tag') ?? '', /foundry:category/);
      const catHtml = await catRes1.text();
      assert.match(catHtml, /data-foundry-layout="storefront"/);
      assert.match(catHtml, /<title>Cameras — Foundry Market<\/title>/);
      assert.match(catHtml, /"@type":"CollectionPage"/);
      assert.match(catHtml, /"numberOfItems":[1-9]\d*/);
      assert.match(catHtml, new RegExp(`href="${canonicalItemPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));

      const catRes2 = await fetch(`${baseUrl}/category/cameras`);
      assert.equal(catRes2.status, 200);
      assert.equal(catRes2.headers.get('x-mistri-cache'), 'HIT');

      const unknownCat = await fetch(`${baseUrl}/category/spaceships`);
      assert.equal(unknownCat.status, 200);
      const unknownCatHtml = await unknownCat.text();
      assert.match(unknownCatHtml, /Category not found — Foundry Market/);
      assert.match(unknownCatHtml, /<meta name="robots" content="noindex">/);

      // 4. Item detail page: bare /item/1 301-redirects to canonical /item/1-{slug}, which serves SSR + Product JSON-LD + ISR HIT
      const bareItemRedir = await fetch(`${baseUrl}/item/1`, { redirect: 'manual' });
      assert.equal(bareItemRedir.status, 301);
      assert.equal(bareItemRedir.headers.get('location'), canonicalItemPath);

      const itemRes = await fetch(`${baseUrl}${canonicalItemPath}`);
      assert.equal(itemRes.status, 200);
      assert.equal(itemRes.headers.get('x-foundry-edition'), 'autumn-2026');
      assert.equal(itemRes.headers.get('x-mistri-cache'), 'MISS');
      const itemHtml = await itemRes.text();
      assert.match(itemHtml, /data-foundry-layout="storefront"/);
      assert.match(itemHtml, /<title>[^<]*Foundry Market<\/title>/);
      assert.match(itemHtml, /href="\/category\/cameras"/);
      assert.match(itemHtml, new RegExp(`rel="canonical" href="[^"]*${canonicalItemPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
      assert.match(itemHtml, /"@type":"Product"/);
      assert.match(itemHtml, /"@type":"Offer"/);
      assert.match(itemHtml, /"priceCurrency":"USD"/);
      assert.match(itemHtml, /"@type":"Organization"/);

      const itemRes2 = await fetch(`${baseUrl}${canonicalItemPath}`);
      assert.equal(itemRes2.status, 200);
      assert.equal(itemRes2.headers.get('x-mistri-cache'), 'HIT');

      // Missing record on clean path invokes seo({ record: null }) -> robots: noindex
      const missingRes = await fetch(`${baseUrl}/item/999999`);
      assert.equal(missingRes.status, 200);
      const missingHtml = await missingRes.text();
      assert.match(missingHtml, /Piece not found — Foundry Market/);
      assert.match(missingHtml, /<meta name="robots" content="noindex">/);

      // 5. Custom RSS 2.0 XML route (/feed.xml) emits clean slugged /item/{id}-{slug} links
      const feedRes = await fetch(`${baseUrl}/feed.xml`);
      assert.equal(feedRes.status, 200);
      assert.match(feedRes.headers.get('content-type') ?? '', /application\/xml/);
      assert.match(feedRes.headers.get('cache-control') ?? '', /s-maxage=300, stale-while-revalidate=900/);
      const feedXml = await feedRes.text();
      assert.match(feedXml, /<rss version="2\.0">/);
      assert.match(feedXml, /<title>Foundry Market — Curated Vintage Catalog<\/title>/);
      assert.match(feedXml, /<item>/);
      assert.match(feedXml, new RegExp(`<link>${canonicalItemPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</link>`));

      // 6. Enhanced redirect (/shop/* 301 -> /browse) and internal rewrite (/collection -> /browse)
      const shopRedir = await fetch(`${baseUrl}/shop/cameras`, { redirect: 'manual' });
      assert.equal(shopRedir.status, 301);
      assert.equal(shopRedir.headers.get('location'), '/browse');

      const collectionRes = await fetch(`${baseUrl}/collection`);
      assert.equal(collectionRes.status, 200);
      const collectionHtml = await collectionRes.text();
      assert.match(collectionHtml, /Collection — Foundry Market/);
      assert.match(collectionHtml, /"@type":"CollectionPage"/);

      // 7. Sitemap lists static public pages and omits dynamic :slug patterns
      const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
      assert.equal(sitemapRes.status, 200);
      const sitemapXml = await sitemapRes.text();
      assert.match(sitemapXml, /\/browse<\/loc>/);
      assert.doesNotMatch(sitemapXml, /\/category\/:slug/);
    } finally {
      if (prevEdition === undefined) delete process.env.FOUNDRY_EDITION;
      else process.env.FOUNDRY_EDITION = prevEdition;
      if (prevDisable === undefined) delete process.env.FOUNDRY_DISABLE_HEADERS;
      else process.env.FOUNDRY_DISABLE_HEADERS = prevDisable;
      if (server) {
        const closed = new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
        server.closeAllConnections();
        await closed;
      }
      await registry.closeAll();
      clearJournal('foundry');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
