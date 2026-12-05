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
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'vite';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVER_DIST = resolve(ROOT, 'packages/mistri/dist/server');
const ENTRY = resolve(SERVER_DIST, 'cli/mistriMain.js');
const OUT_DIR = resolve(SERVER_DIST, 'cli/bundle');
const PACKAGES_DIR = resolve(ROOT, 'packages');

/**
 * Every public server entrypoint exported by `packages/mistri/package.json`.
 * Bundling them alongside `mistriMain` in a single multi-entry Rolldown build
 * guarantees that user modules (e.g. `commands.ts`, `policy.ts`, `jobs.ts`,
 * `workflows.ts`) and the bundled server share the exact same chunk instances
 * for module-scoped `WeakSet`/`WeakMap` brands, `AsyncLocalStorage` contexts,
 * custom `Error` classes, and registries.
 */
const SERVER_ENTRIES = [
  'commands',
  'policy',
  'jobs',
  'workflows',
  'agents',
  'handler',
  'testing',
  'maintenance',
  'openfeature',
  'integration',
  'search',
];
const SHIM_MARKER = '// mistri-bundled-entry\n';

const PACKAGE_DIST = new Map([
  ['@mistriwork/engine/', resolve(ROOT, 'packages/engine/dist') + sep],
  ['@mistriwork/mistri/', resolve(ROOT, 'packages/mistri/dist') + sep],
  ['@mistriwork/kit/', resolve(ROOT, 'packages/kit/dist') + sep],
  ['@mistriwork/ui/', resolve(ROOT, 'packages/ui/dist') + sep],
  ['@mistriwork/cloudflare/', resolve(ROOT, 'packages/cloudflare/dist') + sep],
  ['@mistriwork/search-sqlite/', resolve(ROOT, 'packages/search-sqlite/dist') + sep],
  ['@mistriwork/search-postgres/', resolve(ROOT, 'packages/search-postgres/dist') + sep],
  ['@mistriwork/search-typesense/', resolve(ROOT, 'packages/search-typesense/dist') + sep],
  ['@mistriwork/challenge-turnstile/', resolve(ROOT, 'packages/challenge-turnstile/dist') + sep],
]);

function toPosix(p) {
  return p.split(sep).join(posix.sep);
}

for (const name of SERVER_ENTRIES) {
  const entryPath = resolve(SERVER_DIST, `${name}.js`);
  if (!existsSync(entryPath)) {
    throw new Error(`bundle-server: missing ${entryPath}; run tsc before bundle-server.mjs`);
  }
  if (readFileSync(entryPath, 'utf8').startsWith(SHIM_MARKER)) {
    throw new Error(`bundle-server: ${relative(ROOT, entryPath)} is already a bundled shim; run tsc before re-running bundle-server.mjs`);
  }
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
        const ast = this.parse(code);
        const ranges = [];
        const walk = (node) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) {
            for (const item of node) walk(item);
            return;
          }
          if (
            node.type === 'MemberExpression' &&
            !node.computed &&
            node.property?.type === 'Identifier' &&
            node.property.name === 'url' &&
            node.object?.type === 'MetaProperty' &&
            node.object.meta?.name === 'import' &&
            node.object.property?.name === 'meta' &&
            typeof node.start === 'number' &&
            typeof node.end === 'number'
          ) {
            ranges.push([node.start, node.end]);
            return;
          }
          for (const key of Object.keys(node)) {
            if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
            const child = node[key];
            if (child && typeof child === 'object') walk(child);
          }
        };
        walk(ast);
        if (!ranges.length) return null;
        ranges.sort((a, b) => b[0] - a[0]);
        let out = code;
        for (const [start, end] of ranges) {
          out = out.slice(0, start) + expr + out.slice(end);
        }
        return { code: out, map: null };
      },
    },
  ],
  ssr: {
    target: 'node',
    noExternal: [/^@mistriwork\//],
  },
  build: {
    ssr: true,
    outDir: OUT_DIR,
    emptyOutDir: true,
    target: 'node24',
    minify: true,
    sourcemap: false,
    rolldownOptions: {
      input: {
        mistriMain: ENTRY,
        ...Object.fromEntries(SERVER_ENTRIES.map((name) => [name, resolve(SERVER_DIST, `${name}.js`)])),
      },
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
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name]-[hash].mjs',
        codeSplitting: {
          groups: [
            {
              name: 'tenant',
              priority: 20,
              test: (id) => id.includes('/packages/mistri/dist/server/tenant/') && !id.endsWith('/tenantWriterHealth.js'),
            },
            { name: 'assistant', priority: 18, test: /\/packages\/mistri\/dist\/server\/assistant\// },
            { name: 'auth', priority: 16, test: /\/packages\/mistri\/dist\/(?:server|adapters)\/auth\// },
            { name: 'commands', priority: 15, test: /\/packages\/mistri\/dist\/(?:server|adapters)\/commands\// },
            { name: 'api', priority: 14, test: /\/packages\/mistri\/dist\/server\/api\// },
            { name: 'mistri-http', priority: 12, test: /\/packages\/mistri\/dist\/server\/http\// },
            { name: 'mistri-app', priority: 11, test: /\/packages\/mistri\/dist\/server\/app\// },
            { name: 'adapters', priority: 10, test: /\/packages\/engine\/dist\/adapters\// },
            { name: 'engine-server', priority: 9, test: /\/packages\/engine\/dist\/server\// },
            { name: 'engine-shared', priority: 8, test: /\/packages\/engine\/dist\/(?:shared|schema)\// },
            { name: 'mistri-shared', priority: 7, test: /\/packages\/mistri\/dist\/(?:shared|schema)\// },
          ],
        },
      },
    },
  },
});

const outFile = resolve(OUT_DIR, 'mistriMain.mjs');
if (!existsSync(outFile)) {
  throw new Error(`bundle-server: expected ${outFile}`);
}
for (const name of SERVER_ENTRIES) {
  const bundled = resolve(OUT_DIR, `${name}.mjs`);
  if (!existsSync(bundled)) {
    throw new Error(`bundle-server: expected ${bundled}`);
  }
  writeFileSync(resolve(SERVER_DIST, `${name}.js`), `${SHIM_MARKER}export * from './cli/bundle/${name}.mjs';\n`);
}
console.log(
  `bundle-server: emitted ${relative(ROOT, outFile)} + ${SERVER_ENTRIES.length} shared SDK entrypoints (${dirname(relative(ROOT, outFile))})`,
);
