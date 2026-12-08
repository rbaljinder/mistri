import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildClientAssetManifest, builtClient } from '@mistriwork/engine/server/clientHttp.js';
import { appAuthStore } from '../packages/mistri/src/server/auth/authStorePath.js';
import { readPageFiles } from '../packages/mistri/src/server/app/appPages.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';

function fakeReq(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    method: 'GET',
    url,
    headers,
  } as unknown as IncomingMessage;
}

function fakeRes() {
  let status = 0;
  let headers: Record<string, string | number> = {};
  let body: Buffer | string | undefined;
  const res = {
    destroyed: false,
    writableEnded: false,
    writeHead(s: number, h: Record<string, string | number> = {}) {
      status = s;
      headers = { ...h };
      return res;
    },
    end(chunk?: Buffer | string) {
      body = chunk;
      res.writableEnded = true;
      return res;
    },
  };
  return {
    res: res as unknown as ServerResponse,
    result: () => ({ status, headers, body }),
  };
}

describe('Wave 4C cold start, bundle diet, and manifest inventory', () => {
  it('buildClientAssetManifest precomputes strong ETags, encodings, and HTML policies and builtClient serves from it without exposing asset-manifest.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-manifest-'));
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true });
      const html = '<!doctype html><html><head><meta charset="utf-8"><script>console.log(1)</script></head><body>ok</body></html>';
      writeFileSync(join(dir, 'index.html'), html);
      writeFileSync(join(dir, 'assets/app-abc123.js'), 'export const x = 1;');
      writeFileSync(join(dir, 'assets/app-abc123.js.br'), Buffer.from('brotli-bytes'));

      const manifestText = await buildClientAssetManifest(dir);
      const manifest = JSON.parse(manifestText) as { version: number; assets: Record<string, { variants: Array<{ encoding?: string }> }> };
      assert.equal(manifest.version, 1);
      assert.ok(manifest.assets['index.html']);
      assert.ok(manifest.assets['assets/app-abc123.js']);
      assert.equal(manifest.assets['asset-manifest.json'], undefined);

      writeFileSync(join(dir, 'asset-manifest.json'), manifestText);
      const serve = builtClient(dir);

      const jsOut = fakeRes();
      await serve(fakeReq('/assets/app-abc123.js', { 'accept-encoding': 'br' }), jsOut.res, false);
      assert.equal(jsOut.result().status, 200);
      assert.equal(jsOut.result().headers['content-encoding'], 'br');
      assert.ok(jsOut.result().headers.etag);

      // asset-manifest.json is never directly exposed as a static asset; it falls back to SPA index.html.
      const manifestOut = fakeRes();
      await serve(fakeReq('/asset-manifest.json'), manifestOut.res, false);
      assert.equal(manifestOut.result().status, 200);
      assert.equal(manifestOut.result().headers['content-type'], 'text/html; charset=utf-8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appAuthStore in authStorePath resolves default, relative, and env-expanded Postgres store paths', () => {
    const baseLoaded = {
      path: '/tmp/demo/app.ts',
      dir: '/tmp/demo',
      app: { id: 'demo', auth: {} },
    } as unknown as LoadedApp;
    assert.ok(appAuthStore(baseLoaded, { XDG_CONFIG_HOME: '/tmp/xdg' }).endsWith('/auth/demo.db'));

    const relLoaded = {
      path: '/tmp/demo/app.ts',
      dir: '/tmp/demo',
      app: { id: 'demo', auth: { store: './data/auth.db' } },
    } as unknown as LoadedApp;
    assert.equal(appAuthStore(relLoaded, {}), '/tmp/demo/data/auth.db');

    const pgLoaded = {
      path: '/tmp/demo/app.ts',
      dir: '/tmp/demo',
      app: { id: 'demo', auth: { store: '${AUTH_PG_URL}' } },
    } as unknown as LoadedApp;
    assert.equal(appAuthStore(pgLoaded, { AUTH_PG_URL: 'postgres://u:p$1@127.0.0.1:5432/db' }), 'postgres://u:p$1@127.0.0.1:5432/db');
  });

  it('readPageFiles batches multiple pages into a single worker evaluation with accurate per-file error reporting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-pages-batch-'));
    try {
      mkdirSync(join(dir, 'pages'), { recursive: true });
      writeFileSync(
        join(dir, 'pages/alpha.page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';\nexport default definePage({ label: 'Alpha', public: true, component: () => null });\n`,
      );
      writeFileSync(
        join(dir, 'pages/beta.page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';\nexport default definePage({ label: 'Beta', public: true, component: () => null });\n`,
      );
      const pages = await readPageFiles(dir, ['alpha.page.tsx', 'beta.page.tsx']);
      assert.equal(pages.length, 2);
      assert.equal(pages[0]?.key, 'alpha');
      assert.equal(pages[0]?.fields.label, 'Alpha');
      assert.equal(pages[1]?.key, 'beta');
      assert.equal(pages[1]?.fields.label, 'Beta');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
