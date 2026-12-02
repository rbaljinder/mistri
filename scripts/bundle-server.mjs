#!/usr/bin/env node
/**
 * Bundle the built CLI + HTTP server (`packages/mistri/dist/server/cli/mistriMain.js`)
 * into a small set of ESM chunks under `packages/mistri/dist/server/cli/bundle/`
 * so Node does not stat/resolve/parse ~2,300 separate internal ESM files on every cold start.
 *
 * All third-party dependencies, `node:*` builtins, and dynamic runtime assets (`dist/ssr/render.js`)
 * stay external. Every inlined module's `import.meta.url` is rewritten to preserve its exact
 * original path relative to the emitted bundle directory.
 */
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, rmSync } from 'node:fs';
import { build } from 'vite';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ENTRY = resolve(ROOT, 'packages/mistri/dist/server/cli/mistriMain.js');
const OUT_DIR = resolve(ROOT, 'packages/mistri/dist/server/cli/bundle');
const PACKAGES_DIR = resolve(ROOT, 'packages');

const PACKAGE_DIST = new Map([
  ['@mistriwork/engine/', resolve(ROOT, 'packages/engine/dist') + sep],
  ['@mistriwork/mistri/', resolve(ROOT, 'packages/mistri/dist') + sep],
  ['@mistriwork/kit/', resolve(ROOT, 'packages/kit/dist') + sep],
  ['@mistriwork/ui/', resolve(ROOT, 'packages/ui/dist') + sep],
  ['@mistriwork/cloudflare/', resolve(ROOT, 'packages/cloudflare/dist') + sep],
]);

function toPosix(p) {
  return p.split(sep).join(posix.sep);
}

rmSync(OUT_DIR, { recursive: true, force: true });

await build({
  root: ROOT,
  configFile: false,
  logLevel: 'warn',
  plugins: [
    {
      name: 'mistri-workspace-dist-resolve',
      enforce: 'pre',
      resolveId(source) {
        for (const [prefix, dir] of PACKAGE_DIST) {
          if (source.startsWith(prefix)) {
            const candidate = resolve(dir, source.slice(prefix.length));
            if (existsSync(candidate)) return candidate;
          }
        }
        return null;
      },
    },
    {
      name: 'preserve-import-meta-url',
      transform(code, id) {
        if (!id.startsWith(PACKAGES_DIR) || !code.includes('import.meta.url')) return null;
        const rel = toPosix(relative(OUT_DIR, id));
        const expr = `new URL(${JSON.stringify(rel)}, import.meta.url).href`;
        return {
          code: code.replace(/\bimport\.meta\.url\b/g, expr),
          map: null,
        };
      },
    },
  ],
  ssr: {
    target: 'node',
    noExternal: [/^@mistriwork\//],
  },
  build: {
    ssr: ENTRY,
    outDir: OUT_DIR,
    emptyOutDir: true,
    target: 'node24',
    minify: false,
    sourcemap: false,
    rolldownOptions: {
      external(id) {
        if (id.startsWith('node:')) return true;
        if (id.endsWith('/dist/ssr/render.js')) return true;
        if (id.endsWith('schema/app.mjs')) return true;
        // Keep all non-workspace bare specifiers (pg, better-auth, vite, sharp, etc.) external
        if (!id.startsWith('.') && !id.startsWith('/') && !id.startsWith('@mistriwork/')) return true;
        return false;
      },
      output: {
        format: 'esm',
        entryFileNames: 'mistriMain.mjs',
        chunkFileNames: '[name]-[hash].mjs',
      },
    },
  },
});

const outFile = resolve(OUT_DIR, 'mistriMain.mjs');
if (!existsSync(outFile)) {
  throw new Error(`bundle-server: expected ${outFile}`);
}
console.log(`bundle-server: emitted ${relative(ROOT, outFile)} (${dirname(relative(ROOT, outFile))})`);
