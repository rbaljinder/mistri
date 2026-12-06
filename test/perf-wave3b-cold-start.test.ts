/**
 * Wave 3B cold-start, SSR & edge bundle regressions:
 * - pageHost.ts memoizes diamond chunk rewriting and checks moduleCache before rewriteHostImports
 * - appComponents.ts memoizes stripped componentCode and componentChunks per CompiledComponents
 * - tenantValidationRecord.ts excludes components and brand from declaration fingerprints so UI-only deploys keep mode: 'skip'
 * - dockerfile.ts pre-warms NODE_COMPILE_CACHE=/srv/.v8-cache in image build
 * - @mistriwork/cloudflare drops default --enable-source-maps, short-circuits isProbe before URL parse, proxies /api/agent-stream, and caches public GET responses in caches.default
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadSsrPageComponent, rewriteHostImports } from '../packages/mistri/src/client/ssr/pageHost.js';
import { componentChunks, componentCode, type CompiledComponents } from '../packages/mistri/src/server/app/appComponents.js';
import { captureCompiledComponents } from '../packages/mistri/src/server/app/componentCapture.js';
import { appDockerfile } from '../packages/mistri/src/server/build/dockerfile.js';
import { buildFingerprints } from '../packages/mistri/src/server/tenant/tenantValidationRecord.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';

const stub = pathToFileURL(new URL('./support/containersStub.ts', import.meta.url).pathname).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === '@cloudflare/containers' ? { url: stub, shortCircuit: true } : next(specifier, context),
});
const { containerEnv, isProbe, mistriWorker } = await import('../packages/cloudflare/src/index.js');

test('rewriteHostImports memoizes diamond chunks and loadSsrPageComponent caches by raw code+chunks', async () => {
  const chunks = {
    'b.js': 'import { d } from "./d.js"; export const b = d + 1;',
    'c.js': 'import { d } from "./d.js"; export const c = d + 2;',
    'd.js': 'export const d = 40;',
  };
  const code = 'import { b } from "./b.js"; import { c } from "./c.js"; export default function Page() { return b + c; }';
  const memo = new Map<string, string>();
  const rewritten = rewriteHostImports(code, chunks, new Set(), memo);
  assert.ok(memo.has('d.js'));
  assert.ok(rewritten.includes('data:text/javascript'));

  const first = loadSsrPageComponent(code, {}, chunks);
  const second = loadSsrPageComponent(code, {}, chunks);
  assert.equal(first, second, 'second call returns the exact cached module Promise');
  const Comp = await first;
  assert.equal((Comp as unknown as () => number)(), 83);
});

test('componentCode and componentChunks memoize sourcemap-stripped strings per CompiledComponents', () => {
  const compiled: CompiledComponents = {
    entries: {
      feed: { kind: 'section', js: 'feed-1.js', chunks: ['shared-1.js'], sources: [] },
    },
    files: {
      'feed-1.js': 'export default 1;\n//# sourceMappingURL=feed-1.js.map\n',
      'shared-1.js': 'export const x = 2;\n//# sourceMappingURL=shared-1.js.map\n',
    },
  };
  const code1 = componentCode(compiled, 'feed');
  const code2 = componentCode(compiled, 'feed');
  assert.equal(code1, 'export default 1;\n');
  assert.equal(code1, code2);

  const chunks1 = componentChunks(compiled, ['feed']);
  const chunks2 = componentChunks(compiled, ['feed']);
  assert.equal(chunks1, chunks2, 'componentChunks returns identical cached frozen object');
  assert.equal(chunks1?.['shared-1.js'], 'export const x = 2;\n');
});

test('tenantValidationRecord excludes components and brand from declaration fingerprints', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'mistri-w3b-val-'));
  try {
    const policy = join(dir, 'policy.mjs');
    writeFileSync(policy, 'export default {};');
    writeFileSync(join(dir, 'mistri-build.json'), JSON.stringify({ sha256: { 'policy.mjs': 'abc' }, entries: { policy: 'policy.mjs' } }));
    const app = parseAppConfig(
      {
        id: 'crm',
        name: 'CRM',
        resources: { leads: { physical: 'leads' } },
        views: { leads: { kind: 'list', from: 'leads' } },
        home: 'leads',
      },
      'test',
    );
    const base: LoadedApp = {
      path: join(dir, 'app.json'),
      dir,
      app,
      pages: [],
      sources: {},
      build: { dir, mistri: '1.4.2', node: '24', entries: { policy }, id: 'b1' },
      components: { entries: {}, files: { 'a.js': 'v1' } },
      brand: { light: { file: 'logo.svg', contentType: 'image/svg+xml', bytes: Buffer.from('<svg>1</svg>') } },
    } as unknown as LoadedApp;
    const changedUi: LoadedApp = {
      ...base,
      build: { dir, mistri: '1.4.2', node: '24', entries: { policy }, id: 'b2' },
      components: { entries: {}, files: { 'a.js': 'v2-redesigned' } },
      brand: { light: { file: 'logo.svg', contentType: 'image/svg+xml', bytes: Buffer.from('<svg>2</svg>') } },
    } as unknown as LoadedApp;

    const fp1 = await buildFingerprints(base, { policy }, []);
    const fp2 = await buildFingerprints(changedUi, { policy }, []);
    assert.ok(fp1 && fp2);
    assert.equal(fp1.declarations, fp2.declarations, 'UI-only component/brand changes keep declaration fingerprint identical');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('appDockerfile pre-warms NODE_COMPILE_CACHE=/srv/.v8-cache', () => {
  const text = appDockerfile({ app: 'my-app', config: 'mistri.json' });
  assert.match(text, /ENV NODE_COMPILE_CACHE=\/srv\/\.v8-cache/);
  assert.match(text, /node_modules\/\.bin\/mistri --version/);
});

test('@mistriwork/cloudflare env, probe short-circuit, and edge public cache safety', async () => {
  const envVars = containerEnv({}, {});
  assert.equal(envVars.NODE_COMPILE_CACHE, '/srv/.v8-cache');
  assert.equal('NODE_OPTIONS' in envVars, false, 'default --enable-source-maps overhead removed');

  // isProbe must not throw on a non-probe request without restart header even if URL is odd.
  assert.equal(isProbe(new Request('https://app.test/'), { MISTRI_RESTART_TOKEN: 'a'.repeat(40) }), false);

  // Edge caches.default caches public GET responses and bypasses auth/cookie/private/Set-Cookie/SSE.
  const store = new Map<string, Response>();
  const fakeCache = {
    async match(req: Request) {
      return store.get(req.url)?.clone();
    },
    async put(req: Request, res: Response) {
      store.set(req.url, res);
    },
  };
  const prevCaches = (globalThis as Record<string, unknown>).caches;
  (globalThis as Record<string, unknown>).caches = { default: fakeCache };
  try {
    let originHits = 0;
    const env = {
      APP: {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async (req: Request) => {
            originHits += 1;
            const url = new URL(req.url);
            if (url.pathname === '/public.html') {
              return new Response(`hit-${originHits}`, {
                status: 200,
                headers: { 'cache-control': 'public, max-age=30, stale-while-revalidate=300' },
              });
            }
            if (url.pathname === '/private.html') {
              return new Response(`priv-${originHits}`, {
                status: 200,
                headers: { 'cache-control': 'private, max-age=30' },
              });
            }
            return new Response(`cookie-${originHits}`, {
              status: 200,
              headers: { 'cache-control': 'public, max-age=30', 'set-cookie': 's=1' },
            });
          },
        }),
      },
    };
    const worker = mistriWorker({ binding: 'APP', instance: 'main' });

    // 1st public GET populates edge cache; 2nd serves from edge cache without hitting origin.
    const r1 = await worker.fetch(new Request('https://app.test/public.html'), env);
    assert.equal(await r1.text(), 'hit-1');
    const r2 = await worker.fetch(new Request('https://app.test/public.html'), env);
    assert.equal(await r2.text(), 'hit-1');
    assert.equal(originHits, 1, 'second public GET served from caches.default');

    // Authenticated request bypasses edge cache.
    const r3 = await worker.fetch(new Request('https://app.test/public.html', { headers: { cookie: 'session=abc' } }), env);
    assert.equal(await r3.text(), 'hit-2');
    assert.equal(originHits, 2);

    // Private and Set-Cookie responses are never stored in caches.default.
    await worker.fetch(new Request('https://app.test/private.html'), env);
    await worker.fetch(new Request('https://app.test/private.html'), env);
    assert.equal(originHits, 4);

    await worker.fetch(new Request('https://app.test/set-cookie.html'), env);
    await worker.fetch(new Request('https://app.test/set-cookie.html'), env);
    assert.equal(originHits, 6);
  } finally {
    (globalThis as Record<string, unknown>).caches = prevCaches;
  }
});

test('captureCompiledComponents preserves valid mapDir/maps and refuses invalid shapes', () => {
  const maps = new Set(['entry-1.js.map']);
  const captured = captureCompiledComponents({
    entries: { 'page:home': { js: 'entry-1.js', sources: ['home.tsx'] } },
    files: { 'entry-1.js': 'export default 1;' },
    mapDir: '/tmp/app/components',
    maps,
  });
  assert.ok(captured);
  assert.equal(captured.mapDir, '/tmp/app/components');
  assert.equal(captured.maps?.has('entry-1.js.map'), true);
  // Mutating caller's Set must not affect the captured snapshot.
  maps.add('tampered.js.map');
  assert.equal(captured.maps?.has('tampered.js.map'), false);

  assert.throws(() =>
    captureCompiledComponents({
      entries: {},
      files: {},
      mapDir: '',
    }),
  );
  assert.throws(() =>
    captureCompiledComponents({
      entries: {},
      files: {},
      maps: ['not-a-set'],
    }),
  );
  assert.throws(() =>
    captureCompiledComponents({
      entries: {},
      files: {},
      maps: new Set([123]),
    }),
  );
});
