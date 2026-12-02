/**
 * Phase 4 web-platform tests:
 *  - Custom server routes (`routes/*.route.ts` via `defineRoute`): static, `[param]`, `[...catchall]`,
 *    scoped read-only `db`, Web `Response` + streaming SSE, CDN cache headers, auth/RBAC enforcement,
 *    and on-demand ISR tag revalidation (`invalidateTags`).
 *  - Scoped request middleware (`middleware.ts` via `defineMiddleware`): safe response headers (never
 *    overriding CSP), redirect, internal rewrite, short-circuit Web `Response`.
 *  - Enhanced `ui.redirects` (status codes, wildcards, external `https://`) & `ui.rewrites` over live HTTP.
 *  - Load-time guardrails (route/view collisions, reserved `/api`, `auth.public` read boundary, `authority.lock`).
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const COMMANDS_IMPORT = resolve('packages/mistri/src/server/commands.ts');

describe('Phase 4: Custom App Routes, Scoped Middleware, Enhanced Redirects & Rewrites', () => {
  it('serves custom routes (XML, dynamic params, catchall, SSE, RBAC, ISR invalidateTags), middleware, redirects, and rewrites', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-phase4-'));
    const dbPath = join(dir, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE article (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL,
        title TEXT NOT NULL
      );
      INSERT INTO article (slug, title) VALUES ('launch', 'Mistri Web Platform');
    `);
    sqlite.close();

    const owner = 'phase4-main';
    clearJournal(owner);
    const registry = new Registry();
    registry.add({ id: owner, name: 'Phase4', url: dbPath, source: 'config', writable: true });

    await mkdir(join(dir, 'pages'), { recursive: true });
    await mkdir(join(dir, 'routes', 'posts'), { recursive: true });
    await mkdir(join(dir, 'routes', 'files'), { recursive: true });

    await writeFile(
      join(dir, 'app.ts'),
      `export default {
  id: 'site',
  name: 'Site App',
  connection: '${owner}',
  resources: { article: {} },
  views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['slug', 'title'] } },
  nav: ['articles'],
  auth: {
    roles: { admin: { read: true, write: true }, member: { read: ['article'] } },
    public: { read: ['article'] },
  },
  ui: {
    redirects: {
      '/old/*': { to: '/about', status: 301 },
      '/external-docs/*': { to: 'https://docs.mistri.example/*', status: 302 },
    },
    rewrites: {
      '/alias-about': '/about',
    },
  },
};
`,
    );

    // Public ISR-cached zero-JS page tagged with 'editorial'
    await writeFile(
      join(dir, 'pages', 'about.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
const page = definePage({
  label: 'About',
  public: true,
  hydrate: 'none',
  cache: { revalidate: 300, staleWhileRevalidate: 600, tags: ['editorial'] },
  reads: ['article'],
  component: function AboutPage() {
    const rows = page.useRows('article', { show: ['id', 'slug', 'title'], limit: 10 });
    return (
      <section>
        <h1>Editorial</h1>
        {(rows.data ?? []).map((row) => (
          <p key={String(row.id)}>{String(row.title)}</p>
        ))}
      </section>
    );
  },
});
export default page;
`,
    );

    // Custom public GET route reading scoped read-only DB + returning XML with CDN cache headers
    await writeFile(
      join(dir, 'routes', 'feed.xml.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  reads: ['article'],
  cache: { revalidate: 60, staleWhileRevalidate: 300, tags: ['feed'] },
  async handle({ db }) {
    const rows = await db.article.where({}).limit(10);
    const items = rows.map((r) => '<item><title>' + String(r.title) + '</title></item>').join('');
    return new Response('<?xml version="1.0"?><rss>' + items + '</rss>', {
      headers: { 'content-type': 'application/xml; charset=utf-8' },
    });
  },
});
`,
    );

    // Dynamic [slug] route
    await writeFile(
      join(dir, 'routes', 'posts', '[slug].route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  async handle({ params, query }) {
    return Response.json({ slug: params.slug, preview: query.get('preview') });
  },
});
`,
    );

    // Catch-all [...path] route
    await writeFile(
      join(dir, 'routes', 'files', '[...path].route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  async handle({ params }) {
    return Response.json({ path: params.path });
  },
});
`,
    );

    // Streaming SSE ReadableStream route
    await writeFile(
      join(dir, 'routes', 'events.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  async handle() {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: hello\\n\\n'));
        controller.enqueue(encoder.encode('data: world\\n\\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  },
});
`,
    );

    // Role-gated POST route that invalidates ISR cache tags
    await writeFile(
      join(dir, 'routes', 'revalidate.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['POST'],
  auth: { roles: ['admin'] },
  async handle({ req, invalidateTags, actor }) {
    const body = (await req.json()) as { tags?: string[] };
    await invalidateTags(body.tags ?? []);
    return Response.json({ revalidated: body.tags ?? [], by: actor.account });
  },
});
`,
    );

    // Scoped middleware beside app.ts
    await writeFile(
      join(dir, 'middleware.ts'),
      `import { defineMiddleware } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineMiddleware({
  async handle({ path, cookies }) {
    if (path === '/mw-short') {
      return { action: 'respond', response: Response.json({ shortCircuited: true, theme: cookies.theme ?? null }, { status: 202 }) };
    }
    if (path === '/mw-redirect') {
      return { action: 'redirect', to: 'https://example.com/migrated', status: 307 };
    }
    if (path === '/mw-rewrite') {
      return { action: 'rewrite', to: '/about', headers: { 'x-mw-rewritten': 'yes' } };
    }
    return {
      action: 'next',
      headers: {
        'x-mw-seen': path,
        'content-security-policy': "default-src * 'unsafe-inline'",
      },
    };
  },
});
`,
    );

    const loaded = await loadApp(dir);
    assert.equal(loaded.routes?.length, 5);
    assert.ok(loaded.middleware);
    // Verify authority report attests custom routes, middleware, and external redirect origin
    const report = loaded.authority?.report ?? '';
    assert.match(report, /route \/feed\.xml GET public reads:article/);
    assert.match(report, /route \/revalidate POST roles:admin/);
    assert.match(report, /middleware middleware\.ts/);
    assert.match(report, /redirect \/external-docs\/\* -> https:\/\/docs\.mistri\.example/);

    let currentSession: { id: string; role: string } | null = null;
    const host: AppHost = {
      app: loaded,
      pages: loaded.pages,
      auth: {
        spec: loaded.app.auth!,
        store: 'not-used',
        handler: async () => {},
        session: async () =>
          currentSession
            ? {
                id: currentSession.id,
                who: `${currentSession.id}@example.com`,
                name: currentSession.id,
                role: currentSession.role,
              }
            : null,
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
      // 1. Custom public XML route with read-only DB + CDN cache headers + 405 on POST
      const feed = await fetch(`${baseUrl}/feed.xml`);
      assert.equal(feed.status, 200);
      assert.equal(feed.headers.get('content-type'), 'application/xml; charset=utf-8');
      assert.equal(feed.headers.get('cache-control'), 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
      assert.match(feed.headers.get('cache-tag') ?? '', /mistri:site:article/);
      assert.match(feed.headers.get('cache-tag') ?? '', /mistri:site:tag:feed/);
      assert.equal(feed.headers.get('x-mw-seen'), '/feed.xml');
      assert.match(await feed.text(), /<title>Mistri Web Platform<\/title>/);

      const feedPost = await fetch(`${baseUrl}/feed.xml`, {
        method: 'POST',
        headers: { origin: baseUrl, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(feedPost.status, 405);
      assert.match(feedPost.headers.get('allow') ?? '', /GET/);

      // 2. Dynamic [slug] and catch-all [...path] routes
      const postRes = await fetch(`${baseUrl}/posts/hello-world?preview=1`);
      assert.equal(postRes.status, 200);
      assert.deepEqual(await postRes.json(), { slug: 'hello-world', preview: '1' });

      const fileRes = await fetch(`${baseUrl}/files/a/b/c.txt`);
      assert.equal(fileRes.status, 200);
      assert.deepEqual(await fileRes.json(), { path: 'a/b/c.txt' });

      // 3. Streaming SSE route
      const sseRes = await fetch(`${baseUrl}/events`);
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get('content-type'), 'text/event-stream; charset=utf-8');
      assert.equal(await sseRes.text(), 'data: hello\n\ndata: world\n\n');

      // 4. Enhanced ui.redirects (301 wildcard + 302 external https://)
      const r301 = await fetch(`${baseUrl}/old/a/b?ref=nav`, { redirect: 'manual' });
      assert.equal(r301.status, 301);
      assert.equal(r301.headers.get('location'), '/about?ref=nav');

      const rExt = await fetch(`${baseUrl}/external-docs/api/routes?v=2`, { redirect: 'manual' });
      assert.equal(rExt.status, 302);
      assert.equal(rExt.headers.get('location'), 'https://docs.mistri.example/api/routes?v=2');

      // 5. ui.rewrites serves /about SSR HTML directly at /alias-about without redirect
      const rw = await fetch(`${baseUrl}/alias-about`, { redirect: 'manual' });
      assert.equal(rw.status, 200);
      assert.equal(rw.headers.get('x-mw-seen'), '/alias-about');
      // Middleware cannot override Mistri's strict CSP!
      assert.match(rw.headers.get('content-security-policy') ?? '', /default-src 'self'/);
      assert.match(rw.headers.get('content-security-policy') ?? '', /script-src 'none'/);
      assert.match(await rw.text(), /Mistri Web Platform/);

      // 6. Scoped middleware actions: respond, redirect, rewrite
      const mwShort = await fetch(`${baseUrl}/mw-short`, { headers: { cookie: 'theme=dark' } });
      assert.equal(mwShort.status, 202);
      assert.deepEqual(await mwShort.json(), { shortCircuited: true, theme: 'dark' });

      const mwRedir = await fetch(`${baseUrl}/mw-redirect`, { redirect: 'manual' });
      assert.equal(mwRedir.status, 307);
      assert.equal(mwRedir.headers.get('location'), 'https://example.com/migrated');

      const mwRewrite = await fetch(`${baseUrl}/mw-rewrite`, { redirect: 'manual' });
      assert.equal(mwRewrite.status, 200);
      assert.equal(mwRewrite.headers.get('x-mw-rewritten'), 'yes');
      assert.match(await mwRewrite.text(), /Mistri Web Platform/);

      // 7. RBAC + On-demand ISR tag revalidation via custom route invalidateTags()
      // /alias-about and /mw-rewrite already warmed the /about ISR cache entry
      const about1 = await fetch(`${baseUrl}/about`);
      assert.equal(about1.status, 200);
      assert.equal(about1.headers.get('x-mistri-cache'), 'HIT');

      // Mutate SQLite directly (outside Mistri write routes) to prove tag invalidation triggers fresh render
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`UPDATE article SET title = 'Revalidated Platform Title' WHERE slug = 'launch';`);
      rawDb.close();

      // Still cached HIT before revalidate
      const aboutStillCached = await fetch(`${baseUrl}/about`);
      assert.equal(aboutStillCached.headers.get('x-mistri-cache'), 'HIT');
      assert.match(await aboutStillCached.text(), /Mistri Web Platform/);

      // Anonymous POST /revalidate -> 401
      const unauth = await fetch(`${baseUrl}/revalidate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ tags: ['editorial'] }),
      });
      assert.equal(unauth.status, 401);

      // Member role POST /revalidate -> 403
      currentSession = { id: 'u-member', role: 'member' };
      const forbidden = await fetch(`${baseUrl}/revalidate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ tags: ['editorial'] }),
      });
      assert.equal(forbidden.status, 403);

      // Admin role POST /revalidate -> 200 and purges 'editorial' tag
      currentSession = { id: 'u-admin', role: 'admin' };
      const ok = await fetch(`${baseUrl}/revalidate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ tags: ['editorial'] }),
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { revalidated: ['editorial'], by: 'u-admin' });

      // Next anonymous request to /about is a MISS with the fresh DB title!
      currentSession = null;
      const aboutAfter = await fetch(`${baseUrl}/about`);
      assert.equal(aboutAfter.status, 200);
      assert.equal(aboutAfter.headers.get('x-mistri-cache'), 'MISS');
      assert.match(await aboutAfter.text(), /Revalidated Platform Title/);
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await registry.closeAll();
      clearJournal(owner);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses custom routes that read non-public resources, shadow views, or use /api', async () => {
    const baseApp = `export default {
  id: 'guard',
  name: 'Guard',
  connection: 'main',
  resources: { item: {}, secret: {} },
  views: { items: { kind: 'list', from: 'item', label: 'Items' } },
  nav: ['items'],
  auth: {
    roles: { admin: { read: true, write: true } },
    public: { read: ['item'] },
  },
};`;

    // Case 1: public route reading non-public resource
    const dir1 = await mkdtemp(join(tmpdir(), 'mistri-p4-guard1-'));
    await mkdir(join(dir1, 'routes'), { recursive: true });
    await writeFile(join(dir1, 'app.ts'), baseApp);
    await writeFile(
      join(dir1, 'routes', 'leak.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({ methods: ['GET'], auth: 'public', reads: ['secret'], handle: () => new Response('no') });`,
    );
    try {
      await assert.rejects(() => loadApp(dir1), /auth\.public\.read/);
    } finally {
      await rm(dir1, { recursive: true, force: true });
    }

    // Case 2: route colliding with declared view key 'items'
    const dir2 = await mkdtemp(join(tmpdir(), 'mistri-p4-guard2-'));
    await mkdir(join(dir2, 'routes'), { recursive: true });
    await writeFile(join(dir2, 'app.ts'), baseApp);
    await writeFile(
      join(dir2, 'routes', 'items.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({ methods: ['GET'], auth: 'public', handle: () => new Response('clash') });`,
    );
    try {
      await assert.rejects(() => loadApp(dir2), /route-clash/);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }

    // Case 3: route under reserved /api/
    const dir3 = await mkdtemp(join(tmpdir(), 'mistri-p4-guard3-'));
    await mkdir(join(dir3, 'routes', 'api'), { recursive: true });
    await writeFile(join(dir3, 'app.ts'), baseApp);
    await writeFile(
      join(dir3, 'routes', 'api', 'custom.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({ methods: ['GET'], auth: 'public', handle: () => new Response('no') });`,
    );
    try {
      await assert.rejects(() => loadApp(dir3), /reserved by Mistri/);
    } finally {
      await rm(dir3, { recursive: true, force: true });
    }
  });
});
