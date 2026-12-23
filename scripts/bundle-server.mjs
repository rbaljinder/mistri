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
import { execFileSync } from 'node:child_process';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

function resolveWorkspaceSpec(fromFile, spec) {
  if (spec.startsWith('.')) return resolve(dirname(fromFile), spec);
  for (const [prefix, dir] of PACKAGE_DIST) {
    if (spec.startsWith(prefix)) return resolve(dir, spec.slice(prefix.length));
  }
  return null;
}

function collectStaticGraph(entryFile) {
  const seen = new Set();
  const stack = [entryFile];
  const importRe = /(?:^|[\n;{}])\s*(?:import|export)\s+(?:[^'"\n]*?from\s+)?['"]([^'"]+)['"]/g;
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    try {
      if (!statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    seen.add(file);
    const code = readFileSync(file, 'utf8');
    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(code)) !== null) {
      const target = resolveWorkspaceSpec(file, m[1]);
      if (target && !seen.has(target)) stack.push(target);
    }
  }
  return seen;
}

const cliEntryReachable = collectStaticGraph(ENTRY);
const serveReachable = new Set([
  ...collectStaticGraph(resolve(SERVER_DIST, 'cli/serve.js')),
  ...collectStaticGraph(resolve(SERVER_DIST, 'cli/apps.js')),
  ...collectStaticGraph(resolve(SERVER_DIST, 'cli/commandHost.js')),
]);
const TENANT_LEAF_BRANDS = new Set([
  resolve(SERVER_DIST, 'tenant/backstopCheck.js'),
  resolve(SERVER_DIST, 'tenant/tenantWriterHealth.js'),
  resolve(SERVER_DIST, 'tenant/tenantApiRequest.js'),
  resolve(SERVER_DIST, 'tenant/tenantServiceBrand.js'),
  resolve(SERVER_DIST, 'tenant/tenantRuntimeBrand.js'),
]);
for (const leaf of TENANT_LEAF_BRANDS) serveReachable.add(leaf);
const postgresServeReachable = new Set([
  ...collectStaticGraph(resolve(SERVER_DIST, 'app/apps.js')),
  ...collectStaticGraph(resolve(SERVER_DIST, 'app/valueLabels.js')),
  ...collectStaticGraph(resolve(ROOT, 'packages/engine/dist/adapters/postgres.js')),
  ...collectStaticGraph(resolve(SERVER_DIST, 'api/postgresApiReadHttp.js')),
  ...collectStaticGraph(resolve(SERVER_DIST, 'api/postgresApiReadOwner.js')),
  ...collectStaticGraph(resolve(SERVER_DIST, 'auth/nativeTokenObservation.js')),
]);

// Precompute the 8 static PostgreSQL auth-store layout SHA-256 digests at build time so
// production cold starts skip folding all expected auth DDL tables in JS (~40 ms saved).
const authStoreUrl = pathToFileURL(resolve(ROOT, 'packages/mistri/dist/adapters/auth/postgresAuthStore.js')).href;
const authLayoutDigests = JSON.parse(
  execFileSync(
    process.execPath,
    [
      '--conditions=mistri-built',
      '--input-type=module',
      '-e',
      `import { computePostgresAuthStoreLayoutDigests } from ${JSON.stringify(authStoreUrl)}; process.stdout.write(JSON.stringify(computePostgresAuthStoreLayoutDigests()));`,
    ],
    { encoding: 'utf8', cwd: ROOT },
  ),
);

await build({
  root: ROOT,
  configFile: false,
  logLevel: 'warn',
  define: {
    __MISTRI_AUTH_LAYOUT_SHA256__: JSON.stringify(authLayoutDigests),
  },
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
        // The simulator and user workflow must share the declaration registry.
        simulationWorker: resolve(SERVER_DIST, 'cli/simulationWorker.js'),
        // The validation subprocess must recognize the same command brands as the installed App.
        maintenanceWorker: resolve(SERVER_DIST, 'testing/maintenanceWorker.js'),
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
            { name: 'cli-entry', priority: 30, includeDependenciesRecursively: false, test: (id) => cliEntryReachable.has(id) },
            {
              name: 'serve-core',
              priority: 20,
              includeDependenciesRecursively: false,
              test: (id) => serveReachable.has(id) && !cliEntryReachable.has(id),
            },
            {
              name: 'postgres-serve',
              priority: 15,
              includeDependenciesRecursively: false,
              test: (id) => postgresServeReachable.has(id) && !serveReachable.has(id) && !cliEntryReachable.has(id),
            },
            {
              name: 'tenant-runtime',
              priority: 10,
              includeDependenciesRecursively: false,
              test: (id) =>
                !serveReachable.has(id) &&
                !postgresServeReachable.has(id) &&
                !TENANT_LEAF_BRANDS.has(id) &&
                id.includes('/packages/mistri/dist/server/tenant/'),
            },
          ],
        },
      },
    },
  },
});

// Build-time pre-bundle of better-auth's core ESM graph into one minified chunk so
// authenticated App cold starts avoid statting/parsing ~400 individual files in node_modules.
const BETTER_AUTH_PKG = resolve(ROOT, 'node_modules/better-auth/package.json');
if (existsSync(BETTER_AUTH_PKG)) {
  const betterAuthVersion = JSON.parse(readFileSync(BETTER_AUTH_PKG, 'utf8')).version;
  const virtualId = '\0mistri-better-auth-core';
  const virtualSource = `
import { betterAuth } from 'better-auth';
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node';
import { admin } from 'better-auth/plugins/admin';
import { createAuthMiddleware, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import * as transactions from '@better-auth/core/context';
import * as jose from 'jose';
import { APIError } from '@better-auth/core/error';

export const VERSION = ${JSON.stringify(betterAuthVersion)};
export const modules = Object.freeze({
  'better-auth': { betterAuth },
  'better-auth/node': { toNodeHandler, fromNodeHeaders },
  'better-auth/plugins/admin': { admin },
  'better-auth/api': { createAuthMiddleware, createAuthEndpoint, getSessionFromCtx },
  'better-auth/cookies': { setSessionCookie },
});
export { transactions, jose, APIError };
`;
  await build({
    root: ROOT,
    configFile: false,
    logLevel: 'warn',
    plugins: [
      {
        name: 'mistri-better-auth-virtual',
        resolveId(id) {
          if (id === virtualId) return virtualId;
          return null;
        },
        load(id) {
          if (id === virtualId) return virtualSource;
          return null;
        },
      },
    ],
    ssr: {
      target: 'node',
      noExternal: true,
    },
    build: {
      ssr: true,
      outDir: OUT_DIR,
      emptyOutDir: false,
      target: 'node24',
      minify: true,
      sourcemap: false,
      rolldownOptions: {
        input: { betterAuthCore: virtualId },
        external(id) {
          if (id.startsWith('node:')) return true;
          // Keep native/optional DB drivers external; pure JS better-auth graph is inlined.
          if (
            /^(?:pg|pg-native|mysql2|tedious|oracledb|better-sqlite3|sqlite3|@libsql\/client|mongodb|prisma|@prisma\/client|drizzle-orm)(?:\/|$)/.test(
              id,
            )
          ) {
            return true;
          }
          return false;
        },
        output: {
          format: 'esm',
          entryFileNames: '[name].mjs',
          inlineDynamicImports: true,
        },
      },
    },
  });
}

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
