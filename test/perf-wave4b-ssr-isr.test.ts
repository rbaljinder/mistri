import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { loopbackRequest } from '@mistriwork/engine/server/http/firstPaint.js';
import { HttpError, readBounded, readJson, send } from '@mistriwork/engine/server/http/reply.js';
import { CapturedReply } from '@mistriwork/engine/server/http/captured.js';
import { withHead } from '@mistriwork/engine/server/clientHttp.js';
import {
  appFaceHead,
  groundsOf,
  lookDensityFor,
  lookFacesFor,
  lookGroundsFor,
  lookHeadFor,
  lookSchemeFor,
  lookSheetsFor,
} from '@mistriwork/engine/server/clientSurface.js';
import { canonicalCacheSearch } from '../packages/mistri/src/server/http/handlerLoopback.js';
import type { AppDef } from '../packages/mistri/src/shared/app.js';
import { PublicPageCache } from '../packages/mistri/src/server/http/publicPageCache.js';
import { drawShareCardsWith, shareCard, shareCardImage, shareCardUnavailable } from '../packages/mistri/src/server/http/shareCard.js';
import { appAddressBook, resolveAppHref } from '../packages/mistri/src/shared/appAddress.js';

function fakePageReq(): IncomingMessage {
  return {
    method: 'GET',
    url: '/demo',
    headers: { host: 'localhost:4111', cookie: 'a=1' },
    httpVersion: '1.1',
    httpVersionMajor: 1,
    httpVersionMinor: 1,
    socket: { remoteAddress: '127.0.0.1', remotePort: 12345, remoteFamily: 'IPv4' },
  } as unknown as IncomingMessage;
}

describe('Wave 4B SSR & ISR optimizations', () => {
  it('loopbackRequest supports zero-copy readJson, lazy stream readBounded, and prototype-pollution rejection', async () => {
    const payload = { app: 'chirper', view: { base: 'posts', limit: 50 } };
    const req1 = loopbackRequest(fakePageReq(), 'POST', '/api/view/run', payload);
    const parsed = await readJson(req1);
    assert.strictEqual(parsed, payload);

    // Lazy stream fallback still works for raw stream readers.
    const req2 = loopbackRequest(fakePageReq(), 'POST', '/api/view/run', payload);
    const raw = await readBounded(req2, 1024);
    assert.ok(raw);
    assert.deepEqual(JSON.parse(raw.toString('utf8')), payload);

    // Prototype-pollution keys are still rejected on the zero-copy path.
    const hostile = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') as Record<string, unknown>;
    const req3 = loopbackRequest(fakePageReq(), 'POST', '/api/view/run', hostile);
    await assert.rejects(
      () => readJson(req3),
      (err: unknown) => err instanceof HttpError && err.status === 400,
    );
  });

  it('CapturedReply skips JSON round-trip for plain JSON-safe payloads and preserves JSON semantics for Date/undefined/NaN', () => {
    const plain = { rows: [{ id: 1, title: 'hello', score: 3.5, pinned: true, extra: null }], count: 1 };
    const r1 = new CapturedReply();
    send(r1.asResponse(), 200, plain);
    const ans1 = r1.answer();
    assert.ok(ans1);
    assert.strictEqual(ans1.status, 200);
    assert.strictEqual(ans1.body, plain);

    const now = new Date('2026-01-02T03:04:05.000Z');
    const tricky = { when: now, missing: undefined, badNum: Number.NaN, ok: 'yes' };
    const r2 = new CapturedReply();
    send(r2.asResponse(), 200, tricky);
    const ans2 = r2.answer();
    assert.ok(ans2);
    assert.deepEqual(ans2.body, { when: '2026-01-02T03:04:05.000Z', badNum: null, ok: 'yes' });
  });

  it('lookHeadFor matches individual look* helpers and caches repeated unbranded lookups', () => {
    const ui = { theme: { preset: 'workshop' } };
    const audience = { public: true, roles: [] as string[] };
    const shown = (href: string) => `/app${href}`;
    const first = lookHeadFor(ui, shown, '/app', audience);
    const second = lookHeadFor(ui, shown, '/app', audience);
    assert.strictEqual(first, second);
    assert.deepEqual(first.looks, lookSheetsFor(ui, audience));
    assert.deepEqual(first.faces, lookFacesFor(ui, audience));
    assert.equal(first.appFaces, appFaceHead(ui, shown, audience));
    assert.equal(first.density, lookDensityFor(ui, audience));
    assert.equal(first.scheme, lookSchemeFor(ui, audience));
    assert.deepEqual(first.grounds, lookGroundsFor(ui, audience));

    const branded = {
      id: 'acme',
      label: 'Acme',
      light: { surface: '#ffffff', ground: '#fafafa', ink: '#111111', accent: '#2563eb' },
      dark: { surface: '#111111', ground: '#0a0a0a', ink: '#f5f5f5', accent: '#60a5fa' },
      scheme: 'dark' as const,
      density: 'compact' as const,
    };
    const brandedHead = lookHeadFor(ui, shown, '/app', audience, branded);
    assert.deepEqual(brandedHead.grounds, groundsOf(branded));
    assert.equal(brandedHead.scheme, 'dark');
    assert.equal(brandedHead.density, 'compact');
  });

  it('withHead batches beforeScripts and </head> insertions safely including $ patterns', () => {
    const template = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>App</title></head><body></body></html>';
    const out = withHead(template, {
      title: "Price $'100 & <deals>",
      mount: { base: '', json: '{"base":""}' },
      scheme: 'dark',
      density: 'compact',
      canonical: '/demo/posts',
      robots: 'index, follow',
      pageAsset: { id: 'home', js: '/assets/home.js', css: '/assets/home.css', sharedCss: ['/assets/shared.css'] },
    });
    assert.ok(out.includes('<title>Price $&#39;100') || out.includes("<title>Price $'100 &amp; &lt;deals&gt;</title>"));
    assert.ok(!out.includes('</body></title>'));
    assert.ok(out.includes('<meta name="mistri-mount"'));
    assert.ok(out.includes('<meta name="mistri-scheme" content="dark">'));
    assert.ok(out.includes('<meta name="mistri-density" content="compact">'));
    assert.ok(out.includes('<link rel="canonical" href="/demo/posts">'));
    assert.ok(out.includes('data-component-css="shared"'));
    assert.ok(out.includes('data-component-css="home"'));
  });

  it('PublicPageCache pre-flattened epoch tuples invalidate on table, tag, and app bumps and expose appEpochOf', async () => {
    let now = 1_000;
    const cache = new PublicPageCache({ maxEntries: 4, now: () => now });
    const plan = {
      policy: { fresh: '30s', stale: '60s', tags: ['feed'] },
      tables: ['posts', 'users'],
      tags: ['mistri:chirper', 'mistri:chirper:posts', 'mistri:chirper:users', 'mistri:chirper:tag:feed'],
      customTags: ['feed'],
      varyLanguage: false,
    };
    let renders = 0;
    const render = async () => ({
      html: `<html>render-${++renders}</html>`,
      permissions: {},
      supportsCompression: true,
      complete: true,
    });

    const first = await cache.getOrRender({ key: 'k1', appId: 'chirper', plan, render });
    assert.equal(first?.status, 'MISS');
    assert.equal(renders, 1);

    const hit = cache.peekL1('k1', 'chirper');
    assert.equal(hit?.status, 'HIT');
    assert.equal(hit?.page.html, '<html>render-1</html>');

    cache.invalidateTables('chirper', ['posts']);
    assert.equal(cache.peekL1('k1', 'chirper'), undefined);

    const second = await cache.getOrRender({ key: 'k1', appId: 'chirper', plan, render });
    assert.equal(second?.status, 'MISS');
    assert.equal(renders, 2);

    cache.invalidateTags('chirper', ['feed']);
    assert.equal(cache.peekL1('k1', 'chirper'), undefined);

    const epochBefore = cache.appEpochOf('chirper');
    cache.invalidateApp('chirper');
    assert.equal(cache.appEpochOf('chirper'), epochBefore + 1);
    now += 100;
    cache.close();
  });

  it('shareCardUnavailable flips true when drawing backend is absent and resets on drawShareCardsWith', async () => {
    drawShareCardsWith(async () => undefined);
    assert.equal(shareCardUnavailable(), false);
    const card = shareCard({ site: 'Chirper', title: 'Feed', ui: {} });
    const img = await shareCardImage('https://example.com', { base: '', apps: {} }, '/chirper', card);
    assert.equal(img, undefined);
    assert.equal(shareCardUnavailable(), true);

    drawShareCardsWith(async () => async () => new Uint8Array([1, 2, 3]));
    assert.equal(shareCardUnavailable(), false);
    const img2 = await shareCardImage('https://example.com', { base: '', apps: {} }, '/chirper', card);
    assert.ok(img2?.startsWith('https://example.com/api/og?'));
    assert.equal(shareCardUnavailable(), false);
  });

  it('canonicalizes declared page keys consistently across single, duplicate and discarded parameters', () => {
    const app = { views: { detail: { page: { params: ['id'] } } } } as unknown as AppDef;
    const search = (query: string) => canonicalCacheSearch(app, 'detail', new URLSearchParams(query));
    assert.equal(search('id=a%20b%2Bc'), '?id=a+b%2Bc');
    assert.equal(search('id=a%20b%2Bc&tracking=ignore'), search('id=a%20b%2Bc'));
    assert.equal(search('tracking=ignore'), '');
    assert.equal(search('id=2&id=1'), '?id=1&id=2');
    assert.equal(search('id'), '?id=');
  });

  it('record links consume the id and keep only own query keys, including __proto__', () => {
    const book = appAddressBook({
      views: { detail: { sections: [], page: { params: ['id'], recordQuery: { from: 'posts', param: 'id' } } } },
      order: ['detail'],
      resources: {},
      pages: [],
      tables: [{ id: 'posts', name: 'posts', columns: [{ name: 'id', primaryKey: true }] }],
    });
    const link = (params: Record<string, string>) => resolveAppHref(book, 'blog', { kind: 'page', path: 'detail', params });
    assert.equal(link({ id: '7' }), '/blog/detail/7');
    const params = { id: '7', q: 'A B', ['__proto__']: 'text' };
    Object.setPrototypeOf(params, { inherited: 'ignored' });
    assert.equal(link(params), '/blog/detail/7?q=A+B&__proto__=text');
  });

  it('resolveAppHref encodes query parameters cleanly without URLSearchParams overhead', () => {
    const book = appAddressBook({
      views: { posts: { table: 'posts' } },
      order: ['posts'],
      resources: {},
      pages: [],
      tables: [{ id: 'posts', name: 'posts', columns: [{ name: 'id', primaryKey: true }] }],
    });
    const href = resolveAppHref(book, 'chirper', { kind: 'view', view: 'posts', params: { tab: 'top', q: 'hello world&more' } });
    assert.equal(href, '/chirper/posts?tab=top&q=hello+world%26more');
  });
});
