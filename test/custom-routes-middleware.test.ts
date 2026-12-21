/**
 * Phase 4 web-platform tests:
 *  - Custom server routes (`routes/*.route.ts` via `defineRoute`): static, `[param]`, `[...catchall]`,
 *    scoped read-only `db`, ergonomic response helpers (`xml`, `sse`, `json`, plain-object return, `notFound`),
 *    composable per-route `middleware: [...]`, duration `cache` headers, auth/RBAC, and `invalidateTags`.
 *  - Dedicated `defineWebhook`: timing-safe HMAC-SHA256 verification (401 on invalid/missing sig, 200 on valid),
 *    raw body access, cookie stripping, declared `commands` execution via `run(...)` with auto ISR invalidation.
 *  - Scoped request middleware (`middleware.ts` via `defineMiddleware`): imperative `ctx.header` (never
 *    overriding CSP), `ctx.redirect`, `ctx.rewrite`, `ctx.respond`, AND dynamic predicate `match(ctx)` using `ctx.env`.
 *  - Enhanced `ui.redirects` (status codes, wildcards, external `https://`) & `ui.rewrites` over live HTTP.
 *  - Load-time guardrails (route/view collisions, reserved `/api`, `auth.public` read boundary, `authority.lock`).
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { defineMiddleware, loadAppMiddleware } from '../packages/mistri/src/server/app/appMiddleware.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const COMMANDS_IMPORT = resolve('packages/mistri/src/server/commands.js');

describe('Phase 4: Custom Routes, Webhooks, Composable/Dynamic Middleware, Redirects & Rewrites', () => {
  it('serves custom routes, composable middleware, dynamic env matcher, HMAC webhook + command run, redirects, and rewrites', async () => {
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
    migrateSqliteCommandJournal(dbPath);

    const owner = 'phase4main';
    clearJournal(owner);
    const registry = new Registry();
    registry.add({ id: owner, name: 'Phase4', url: dbPath, source: 'config', writable: true });

    await mkdir(join(dir, 'node_modules', '@mistriwork'), { recursive: true });
    await symlink(resolve('packages/mistri'), join(dir, 'node_modules', '@mistriwork', 'mistri'), 'dir');
    await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
    await mkdir(join(dir, 'pages'), { recursive: true });
    await mkdir(join(dir, 'routes', 'posts'), { recursive: true });
    await mkdir(join(dir, 'routes', 'files'), { recursive: true });
    await mkdir(join(dir, 'routes', 'webhooks'), { recursive: true });

    await writeFile(
      join(dir, 'app.ts'),
      `export default {
  id: 'site',
  name: 'Site App',
  connection: '${owner}',
  resources: { article: { access: 'write' } },
  views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['slug', 'title'] } },
  nav: ['articles'],
  auth: {
    roles: {
      admin: { read: true, write: false, commands: ['renameArticle'] },
      member: { read: ['article'] },
      webhook: { service: true, read: ['article'], commands: ['renameArticle'] },
    },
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

    // Business command invoked by webhook via ctx.run('renameArticle', ...)
    await writeFile(
      join(dir, 'commands.ts'),
      `import { bool, defineCommand, defineCommands, field, shape, text } from '@mistriwork/mistri/commands';
export default defineCommands({
  renameArticle: defineCommand({
    targets: 'none',
    source: '${owner}',
    target: 'article',
    read: ['article'],
    write: ['article'],
    input: {
      slug: field.text(),
      title: field.text(),
    },
    output: shape({ updated: bool(), title: text() }),
    async handle(ctx, input) {
      const row = await ctx.db.article.where({ slug: input.slug }).first();
      if (!row) return { updated: false, title: '' };
      await ctx.db.article.update(row, { title: input.title });
      return { updated: true, title: input.title };
    },
  }),
});
`,
    );

    // Public ISR-cached zero-JS page tagged with 'editorial' using Mistri Duration grammar + render: 'static'
    await writeFile(
      join(dir, 'pages', 'about.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
const page = definePage({
  label: 'About',
  public: true,
  render: 'static',
  cache: { fresh: '5 minutes', stale: '10 minutes', tags: ['editorial'] },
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

    // Custom public GET route using xml() helper + duration cache + composable per-route middleware
    await writeFile(
      join(dir, 'routes', 'feed.xml.route.ts'),
      `import { defineMiddleware, defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};

const tagFeed = defineMiddleware({
  handle(ctx) {
    ctx.header('x-route-mw', 'feed-mw');
  },
});

export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  reads: ['article'],
  middleware: [tagFeed],
  cache: { fresh: '1 minute', stale: '5 minutes', tags: ['feed'] },
  async handle({ db, xml }) {
    const rows = await db.article.where({}).limit(10);
    const items = rows.map((r) => '<item><title>' + String(r.title) + '</title></item>').join('');
    return xml('<?xml version="1.0"?><rss>' + items + '</rss>');
  },
});
`,
    );

    // Dynamic [slug] route returning a plain object directly (auto-serialized to JSON) or notFound()
    await writeFile(
      join(dir, 'routes', 'posts', '[slug].route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  async handle({ params, query, notFound }) {
    if (params.slug === 'missing') return notFound('No such post');
    return { slug: params.slug, preview: query.get('preview') };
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
  handle({ params }) {
    return { path: params.path };
  },
});
`,
    );

    // Streaming SSE route using ergonomic sse(asyncIterable) helper
    await writeFile(
      join(dir, 'routes', 'events.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
let discarded = 0;
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle({ sse, req }) {
    if (new URL(req.url).searchParams.has('discarded')) return { discarded };
    if (req.method === 'HEAD') {
      return sse(new ReadableStream<Uint8Array>({
        cancel() {
          discarded++;
          // Producer cleanup must not hold up the HEAD response.
          return new Promise<void>(() => {});
        },
      }));
    }
    async function* events() {
      yield 'hello';
      yield 'world';
    }
    return sse(events());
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
    return { revalidated: body.tags ?? [], by: actor.account };
  },
});
`,
    );

    await writeFile(
      join(dir, 'routes', 'draft.route.ts'),
      `import { createRichTextSync, defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
const drafts = new Map();
const sync = createRichTextSync({
  async read(room) { return drafts.get(room); },
  async compareAndSet(room, expected, next) {
    if ((drafts.get(room)?.version ?? null) !== expected) return false;
    drafts.set(room, next);
    return true;
  },
});
export default defineRoute({
  methods: ['POST'],
  auth: 'signedIn',
  handle(ctx) {
    return sync(ctx, ctx.actor.roles.includes('admin') ? { room: 'editorial', name: 'Editor' } : null);
  },
});
`,
    );

    // Dedicated defineWebhook with built-in timing-safe HMAC-SHA256 verification + command execution
    await writeFile(
      join(dir, 'routes', 'webhooks', 'cms.route.ts'),
      `import { defineWebhook } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineWebhook({
  verify: {
    hmac: 'sha256',
    header: 'x-cms-sig',
    secret: 'MISTRI_TEST_CMS_SECRET',
    prefix: 'sha256=',
  },
  commands: ['renameArticle'],
  async handle({ bodyJson, run }) {
    const payload = bodyJson<{ slug: string; title: string }>();
    const out = await run('renameArticle', { slug: payload.slug, title: payload.title });
    return { accepted: true, out };
  },
});
`,
    );

    // Scoped middleware with dynamic predicate matcher using env var + imperative ctx helpers
    await writeFile(
      join(dir, 'middleware.ts'),
      `import { defineMiddleware } from ${JSON.stringify(COMMANDS_IMPORT)};
const first = defineMiddleware({
  async handle(ctx) {
    await Promise.resolve();
    ctx.header('x-first', 'yes');
    ctx.header('x-order', 'first');
  },
});
const gate = defineMiddleware({
  match: ({ path, env }) => path !== '/skip-mw' || env.MISTRI_FORCE_MW === '1',
  handle(ctx) {
    if (ctx.path === '/beta-flag' && ctx.env.MISTRI_BETA_GATE === '1') {
      return ctx.respond(Response.json({ betaGate: true }, { status: 200 }));
    }
    if (ctx.path === '/mw-short') {
      return ctx.respond(Response.json({ shortCircuited: true, theme: ctx.cookies.theme ?? null }, { status: 202 }));
    }
    if (ctx.path === '/mw-redirect') {
      return ctx.redirect('https://example.com/migrated', 307);
    }
    if (ctx.path === '/mw-rewrite') {
      ctx.header('x-mw-rewritten', 'yes');
      return ctx.rewrite('/about');
    }
    if (ctx.path === '/mw-stop') throw new Error('stop');
    ctx.header('x-mw-seen', ctx.path);
    ctx.header('content-security-policy', "default-src * 'unsafe-inline'");
  },
});
const last = defineMiddleware({
  match: ['/about','/mw-short','/mw-redirect','/mw-stop','/skip-mw'],
  handle(ctx) {
    if (ctx.path === '/mw-stop') return new Response('should not run');
    ctx.header('x-last', ctx.path);
    ctx.header('x-order', 'last');
  },
});
export default [first, gate, last];
`,
    );

    const loaded = await loadApp(dir);
    assert.equal(loaded.routes?.length, 7);
    assert.ok(loaded.middleware);
    // Verify authority report attests routes, webhook, middleware, and external redirect origin
    const report = loaded.authority?.report ?? '';
    assert.match(report, /route \/feed\.xml \(GET, public, reads:article\)/);
    assert.match(report, /route \/revalidate \(POST, roles:admin\)/);
    assert.match(
      report,
      /webhook \/webhooks\/cms \(POST, verify:hmac-sha256\(x-cms-sig,MISTRI_TEST_CMS_SECRET\), commands:renameArticle\)/,
    );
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

    const prevSecret = process.env.MISTRI_TEST_CMS_SECRET;
    const prevBeta = process.env.MISTRI_BETA_GATE;
    const prevForce = process.env.MISTRI_FORCE_MW;
    process.env.MISTRI_TEST_CMS_SECRET = 'super-secret-webhook-key';
    delete process.env.MISTRI_BETA_GATE;
    delete process.env.MISTRI_FORCE_MW;

    try {
      // 1. Custom public XML route with composable per-route middleware + duration cache + 405 on POST
      const feed = await fetch(`${baseUrl}/feed.xml`);
      assert.equal(feed.status, 200);
      assert.equal(feed.headers.get('content-type'), 'application/xml; charset=utf-8');
      assert.equal(feed.headers.get('cache-control'), 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
      assert.match(feed.headers.get('cache-tag') ?? '', /feed/);
      assert.equal(feed.headers.get('x-mw-seen'), '/feed.xml');
      assert.equal(feed.headers.get('x-route-mw'), 'feed-mw');
      assert.match(await feed.text(), /<title>Mistri Web Platform<\/title>/);

      const feedPost = await fetch(`${baseUrl}/feed.xml`, {
        method: 'POST',
        headers: { origin: baseUrl, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(feedPost.status, 405);
      assert.match(feedPost.headers.get('allow') ?? '', /GET/);

      // 2. Dynamic [slug] (plain object -> JSON + notFound()) and catch-all [...path]
      const postRes = await fetch(`${baseUrl}/posts/hello-world?preview=1`);
      assert.equal(postRes.status, 200);
      assert.deepEqual(await postRes.json(), { slug: 'hello-world', preview: '1' });

      const missingPost = await fetch(`${baseUrl}/posts/missing`);
      assert.equal(missingPost.status, 404);
      assert.deepEqual(await missingPost.json(), { error: 'No such post' });

      const fileRes = await fetch(`${baseUrl}/files/a/b/c.txt`);
      assert.equal(fileRes.status, 200);
      assert.deepEqual(await fileRes.json(), { path: 'a/b/c.txt' });

      // HEAD falls back to GET. Discard the body while preserving its headers.
      for (let i = 0; i < 3; i++) {
        const head = await fetch(`${baseUrl}/events`, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get('content-type'), 'text/event-stream; charset=utf-8');
        assert.equal(await head.text(), '');
      }
      const discarded = await fetch(`${baseUrl}/events?discarded=1`);
      assert.deepEqual(await discarded.json(), { discarded: 3 });

      // 3. Streaming SSE route via sse(asyncIterable)
      const sseRes = await fetch(`${baseUrl}/events`);
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get('content-type'), 'text/event-stream; charset=utf-8');
      assert.equal(await sseRes.text(), 'data: hello\n\ndata: world\n\n');

      // 4. Dynamic predicate middleware matcher + env var toggle!
      const skipped = await fetch(`${baseUrl}/skip-mw`);
      assert.equal(skipped.headers.get('x-mw-seen'), null);
      assert.equal(skipped.headers.get('x-last'), '/skip-mw');
      const failed = await fetch(`${baseUrl}/mw-stop`);
      assert.equal(failed.status, 500);
      process.env.MISTRI_FORCE_MW = '1';
      const forced = await fetch(`${baseUrl}/skip-mw`);
      assert.equal(forced.headers.get('x-mw-seen'), '/skip-mw');
      process.env.MISTRI_BETA_GATE = '1';
      const gated = await fetch(`${baseUrl}/beta-flag`);
      assert.equal(gated.status, 200);
      assert.deepEqual(await gated.json(), { betaGate: true });

      // 5. Enhanced ui.redirects + ui.rewrites + CSP protection
      const r301 = await fetch(`${baseUrl}/old/a/b?ref=nav`, { redirect: 'manual' });
      assert.equal(r301.status, 301);
      assert.equal(r301.headers.get('location'), '/about?ref=nav');

      const rExt = await fetch(`${baseUrl}/external-docs/api/routes?v=2`, { redirect: 'manual' });
      assert.equal(rExt.status, 302);
      assert.equal(rExt.headers.get('location'), 'https://docs.mistri.example/api/routes?v=2');

      const rw = await fetch(`${baseUrl}/alias-about`, { redirect: 'manual' });
      assert.equal(rw.status, 200);
      assert.equal(rw.headers.get('x-mw-seen'), '/alias-about');
      assert.match(rw.headers.get('content-security-policy') ?? '', /default-src 'self'/);
      assert.match(rw.headers.get('content-security-policy') ?? '', /script-src 'none'/);
      assert.match(await rw.text(), /Mistri Web Platform/);

      // 6. Imperative middleware short-circuits: respond, redirect, rewrite
      const mwShort = await fetch(`${baseUrl}/mw-short`, { headers: { cookie: 'theme=dark' } });
      assert.equal(mwShort.status, 202);
      assert.equal(mwShort.headers.get('x-first'), 'yes');
      assert.equal(mwShort.headers.get('x-last'), null);
      assert.deepEqual(await mwShort.json(), { shortCircuited: true, theme: 'dark' });

      const mwRedir = await fetch(`${baseUrl}/mw-redirect`, { redirect: 'manual' });
      assert.equal(mwRedir.status, 307);
      assert.equal(mwRedir.headers.get('x-first'), 'yes');
      assert.equal(mwRedir.headers.get('x-last'), null);
      assert.equal(mwRedir.headers.get('location'), 'https://example.com/migrated');

      const mwRewrite = await fetch(`${baseUrl}/mw-rewrite`, { redirect: 'manual' });
      assert.equal(mwRewrite.status, 200);
      assert.equal(mwRewrite.headers.get('x-first'), 'yes');
      assert.equal(mwRewrite.headers.get('x-last'), '/about');
      assert.equal(mwRewrite.headers.get('x-order'), 'last');
      assert.equal(mwRewrite.headers.get('x-mw-rewritten'), 'yes');
      assert.match(await mwRewrite.text(), /Mistri Web Platform/);

      // 7. RBAC + On-demand ISR tag revalidation via custom route invalidateTags()
      const about1 = await fetch(`${baseUrl}/about`);
      assert.equal(about1.status, 200);
      assert.equal(about1.headers.get('x-mistri-cache'), 'HIT');

      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`UPDATE article SET title = 'Revalidated Platform Title' WHERE slug = 'launch';`);
      rawDb.close();

      assert.equal((await fetch(`${baseUrl}/about`)).headers.get('x-mistri-cache'), 'HIT');

      const draft = (client: number) =>
        fetch(`${baseUrl}/draft`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl },
          body: JSON.stringify({ client, name: 'Ignored' }),
        });
      assert.equal((await draft(1)).status, 401);
      const unauth = await fetch(`${baseUrl}/revalidate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ tags: ['editorial'] }),
      });
      assert.equal(unauth.status, 401);

      currentSession = { id: 'u-member', role: 'member' };
      const forbidden = await fetch(`${baseUrl}/revalidate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ tags: ['editorial'] }),
      });
      assert.equal(forbidden.status, 403);

      currentSession = { id: 'u-admin', role: 'admin' };
      const ok = await fetch(`${baseUrl}/revalidate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ tags: ['editorial'] }),
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { revalidated: ['editorial'], by: 'u-admin' });

      const joined = await draft(1);
      assert.equal(joined.status, 200);
      assert.equal((await joined.json()).name, 'Editor');
      assert.equal((await (await draft(2)).json()).peers[0].name, 'Editor');
      currentSession = { id: 'u-admin', role: 'member' };
      assert.equal((await draft(1)).status, 403);
      currentSession = null;
      const aboutAfter = await fetch(`${baseUrl}/about`);
      assert.equal(aboutAfter.status, 200);
      assert.equal(aboutAfter.headers.get('x-mistri-cache'), 'MISS');
      assert.match(await aboutAfter.text(), /Revalidated Platform Title/);

      // 8. defineWebhook: rejects bad/missing HMAC with 401, accepts valid HMAC with 200,
      // runs declared command transactionally, and auto-invalidates ISR cache for `article`!
      const webhookPayload = JSON.stringify({ slug: 'launch', title: 'Webhook Updated Story' });
      const badSig = await fetch(`${baseUrl}/webhooks/cms`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-cms-sig': 'sha256=deadbeef' },
        body: webhookPayload,
      });
      assert.equal(badSig.status, 401);

      const goodSig =
        'sha256=' + createHmac('sha256', 'super-secret-webhook-key').update(Buffer.from(webhookPayload, 'utf8')).digest('hex');
      const goodHook = await fetch(`${baseUrl}/webhooks/cms`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-cms-sig': goodSig },
        body: webhookPayload,
      });
      const goodBody = await goodHook.text();
      assert.equal(goodHook.status, 200, `webhook failed (${goodHook.status}): ${goodBody}`);
      assert.deepEqual(JSON.parse(goodBody), {
        accepted: true,
        out: { updated: true, title: 'Webhook Updated Story' },
      });

      // Because renameArticle wrote `article`, /about ISR cache was automatically invalidated!
      const aboutAfterHook = await fetch(`${baseUrl}/about`);
      assert.equal(aboutAfterHook.status, 200);
      assert.equal(aboutAfterHook.headers.get('x-mistri-cache'), 'MISS');
      assert.match(await aboutAfterHook.text(), /Webhook Updated Story/);
    } finally {
      if (prevSecret === undefined) delete process.env.MISTRI_TEST_CMS_SECRET;
      else process.env.MISTRI_TEST_CMS_SECRET = prevSecret;
      if (prevBeta === undefined) delete process.env.MISTRI_BETA_GATE;
      else process.env.MISTRI_BETA_GATE = prevBeta;
      if (prevForce === undefined) delete process.env.MISTRI_FORCE_MW;
      else process.env.MISTRI_FORCE_MW = prevForce;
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
export default defineRoute({ methods: ['GET'], auth: 'public', reads: ['secret'], handle: () => ({ ok: false }) });`,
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
export default defineRoute({ methods: ['GET'], auth: 'public', handle: () => ({ clash: true }) });`,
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
export default defineRoute({ methods: ['GET'], auth: 'public', handle: () => ({ no: true }) });`,
    );
    try {
      await assert.rejects(() => loadApp(dir3), /reserved by Mistri/);
    } finally {
      await rm(dir3, { recursive: true, force: true });
    }
  });
});

it('loads a single handler or a frozen chain and identifies invalid entries before serving', async () => {
  const handler = defineMiddleware({ handle() {} });
  const load = (value: unknown) => loadAppMiddleware('middleware.ts', async () => ({ default: value }));
  assert.equal((await load(handler))?.middleware, handler);
  const list = [handler];
  const loaded = await load(list);
  list.pop();
  assert.deepEqual(loaded?.middleware, [handler]);
  assert.ok(Object.isFrozen(loaded?.middleware));
  await assert.rejects(load([]), /at least one/);
  await assert.rejects(load([handler, { handle() {} }]), /middleware.ts.*index 1.*defineMiddleware/);
  const sparse: unknown[] = [];
  sparse.length = 1;
  await assert.rejects(load(sparse), /index 0/);
});

it('serves static public defineRoute on the buffered fast path while enforcing Host and baseline headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-p4-fastpath-'));
  const dbPath = join(dir, 'app.db');
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec(`CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT NOT NULL);`);
  sqlite.close();

  const owner = 'p4fast';
  const registry = new Registry();
  registry.add({ id: owner, name: 'Fast', url: dbPath, source: 'config', writable: false });

  await mkdir(join(dir, 'routes'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
  await writeFile(
    join(dir, 'app.ts'),
    `export default {
  id: 'fast',
  name: 'Fast App',
  connection: '${owner}',
  resources: { item: {} },
  views: { items: { kind: 'list', from: 'item', label: 'Items' } },
  home: 'items',
  nav: ['items'],
  auth: {
    roles: { viewer: { read: ['item'] } },
    public: { read: ['item'] },
  },
};
`,
  );
  await writeFile(
    join(dir, 'routes', 'plaintext.route.ts'),
    `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle: ({ text }) => text('Hello, World!'),
});
`,
  );
  await writeFile(
    join(dir, 'routes', 'json.route.ts'),
    `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  cache: { fresh: '30 seconds', stale: '2 minutes', tags: ['hello'] },
  handle: () => ({ message: 'Hello, World!' }),
});
`,
  );
  await writeFile(
    join(dir, 'routes', 'plain-string.route.ts'),
    `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle: () => 'Hello, World!',
});
`,
  );
  await writeFile(
    join(dir, 'routes', 'plain-bytes.route.ts'),
    `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
const HELLO = Buffer.from('Hello, World!');
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle: () => HELLO,
});
`,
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
    // Allow lazy customRouteDispatch preload to settle
    await new Promise((r) => setTimeout(r, 50));

    // 1. Plaintext helper: buffered Content-Length + baseline security headers
    const plain = await fetch(`${baseUrl}/plaintext`);
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(plain.headers.get('content-length'), '13');
    assert.equal(plain.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(plain.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.ok(plain.headers.get('permissions-policy'));
    assert.equal(await plain.text(), 'Hello, World!');

    // 2. HEAD on GET route: empty body + Content-Length preserved
    const headRes = await fetch(`${baseUrl}/plaintext`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-length'), '13');
    assert.equal(await headRes.text(), '');

    // 3. Plain-object JSON return with declarative cache headers + Content-Length
    const jsonRes = await fetch(`${baseUrl}/json`);
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(jsonRes.headers.get('content-length'), '27');
    assert.match(jsonRes.headers.get('cache-control') ?? '', /s-maxage=30/);
    assert.equal(jsonRes.headers.get('cache-tag'), 'mistri:fast,mistri:fast:tag:hello');
    assert.deepEqual(await jsonRes.json(), { message: 'Hello, World!' });

    // 4. Direct zero-arg string return (text/plain; charset=utf-8 + Content-Length)
    const strRes = await fetch(`${baseUrl}/plain-string`);
    assert.equal(strRes.status, 200);
    assert.equal(strRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(strRes.headers.get('content-length'), '13');
    assert.equal(strRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await strRes.text(), 'Hello, World!');

    // 5. Direct zero-arg Buffer/Uint8Array return (application/octet-stream + Content-Length)
    const bytesRes = await fetch(`${baseUrl}/plain-bytes`);
    assert.equal(bytesRes.status, 200);
    assert.equal(bytesRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(bytesRes.headers.get('content-length'), '13');
    assert.equal(await bytesRes.text(), 'Hello, World!');
    const bytesHead = await fetch(`${baseUrl}/plain-bytes`, { method: 'HEAD' });
    assert.equal(bytesHead.status, 200);
    assert.equal(bytesHead.headers.get('content-length'), '13');
    assert.equal(await bytesHead.text(), '');

    // 6. Foreign Host header MUST still be refused with 403 + baseline headers
    const { request } = await import('node:http');
    const foreignStatus = await new Promise<{ status: number; referrer: string | undefined }>((resolveReq, rejectReq) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/plaintext', headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        res.on('end', () => resolveReq({ status: res.statusCode ?? 0, referrer: res.headers['referrer-policy'] as string | undefined }));
      });
      req.on('error', rejectReq);
      req.end();
    });
    assert.equal(foreignStatus.status, 403);
    assert.equal(foreignStatus.referrer, 'strict-origin-when-cross-origin');
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
