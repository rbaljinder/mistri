#!/usr/bin/env node
/**
 * Build every package under packages/ into its own dist/.
 *
 * The server, shared and adapter modules of every package compile as one tsc program (config/tsconfig.build.json), because
 * a declaration graph crosses packages — `@mistriwork/mistri/commands`'s types reach the engine's — and one program emits that
 * graph whole. The declarations come from config/tsconfig.commands.json: mistri's public entries, and the engine and the kit's
 * server modules whole, since tsc does not emit a file it reached through node_modules (a workspace link included) and
 * mistri's declarations import the engine by its package name. tsc writes the program under a stage, laid out as
 * packages/ is, and each package's share (`<stage>/<dir>/src/…`)
 * moves to `packages/<dir>/dist/…`. The kit's client is a third program (config/tsconfig.kit-client.json): its modules
 * one by one, with their declarations, and beside them the stylesheets, fonts and index.html they name, for a product
 * outside this repository to bundle with `@mistriwork/kit/vite` (an install names those on the host list,
 * scripts/pack-manifest.mjs). Then the files tsc does not make: ui's stylesheets, the
 * docs and the Console rooms mistri ships, the kit's page as each product serves it (`vite build -c vite.<product>.config.ts`, into that product's
 * dist/client), and
 * mistri's bundles (@mistriwork/mistri/ui, @mistriwork/mistri/react, the observability page, the server renderer).
 *
 * The built modules import each other by package name (`@mistriwork/engine/shared/page.js`). An install resolves those
 * to the package's dist; in this checkout each package's `exports` answers from source unless Node is started with
 * `--conditions=mistri-built`, which is how anything here runs what this writes (package-console below, the built
 * browser checks). A package's own `npm run build` runs this whole build: the program is one, so a package's dist is
 * only right beside the others'.
 *
 *   node scripts/build-packages.mjs
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { untypedExports } from './export-types.mjs';
import { published } from './pack-manifest.mjs';
import { sanitizeUiDistDts } from './self-contained-ui-dts.mjs';
import { agentStyles } from './agent-ui-styles.mjs';
import { PACKAGES } from './workspace.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STAGE = join(ROOT, 'node_modules/.cache/build-stage');
const KIT_STAGE = join(ROOT, 'node_modules/.cache/kit-client-stage');
const bin = (name) => join(ROOT, 'node_modules/.bin', name);
const runAsync = (command, args, options = {}) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: 'inherit', ...options });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} ${args.join(' ')} failed (${signal ? `signal ${signal}` : `exit ${code}`})`));
    });
  });
const nodeAsync = (...args) => runAsync(process.execPath, args);

rmSync(STAGE, { recursive: true, force: true });
rmSync(KIT_STAGE, { recursive: true, force: true });
for (const { dir } of PACKAGES) rmSync(join(ROOT, dir, 'dist'), { recursive: true, force: true });

const RELATIVE_DTS_IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*)['"](\.\.?\/[^'"]+?)\.js['"]/g;

/**
 * TypeScript 7's multi-threaded `emitDeclarationOnly` pass can intermittently omit transitive `.d.ts` files
 * that are not listed directly in `config/tsconfig.commands.json`'s `include` (for example `./inboxTables.d.ts`
 * or `./tenantRuntimeBrand.d.ts`), leaving emitted `.d.ts` files with dangling relative imports that fail
 * downstream `skipLibCheck: false` consumers with TS7016. Scan every emitted `.d.ts` in `stageDir` and return
 * any missing `.ts`/`.tsx` source targets so we can explicitly emit them into the same stage before copying.
 */
function findMissingDeclarations(stageDir) {
  const missingSources = new Set();
  const missingRefs = [];
  for (const { dir } of PACKAGES) {
    const emittedRoot = join(stageDir, dir.replace(/^packages\//, ''), 'src');
    if (!existsSync(emittedRoot)) continue;
    const stack = [emittedRoot];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const file = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(file);
          continue;
        }
        if (!entry.name.endsWith('.d.ts')) continue;
        const text = readFileSync(file, 'utf8');
        for (const match of text.matchAll(RELATIVE_DTS_IMPORT)) {
          const targetDts = resolve(dirname(file), `${match[1]}.d.ts`);
          if (existsSync(targetDts)) continue;
          const rel = relative(emittedRoot, targetDts);
          if (rel.startsWith('..')) continue;
          const srcBase = join(ROOT, dir, 'src', rel.slice(0, -'.d.ts'.length));
          const tsSource = existsSync(`${srcBase}.ts`) ? `${srcBase}.ts` : existsSync(`${srcBase}.tsx`) ? `${srcBase}.tsx` : undefined;
          if (!tsSource) continue;
          missingSources.add(tsSource);
          missingRefs.push(`${relative(stageDir, file)} -> ${match[1]}.d.ts`);
        }
      }
    }
  }
  return { missingSources, missingRefs };
}

async function ensureCompleteDeclarations(stageDir) {
  for (let pass = 0; pass < 5; pass++) {
    const { missingSources } = findMissingDeclarations(stageDir);
    if (!missingSources.size) return;
    const repairConfig = join(stageDir, `tsconfig.commands-repair-${pass}.json`);
    writeFileSync(
      repairConfig,
      JSON.stringify({
        extends: join(ROOT, 'config/tsconfig.commands.json'),
        compilerOptions: {
          outDir: stageDir,
          rootDir: join(ROOT, 'packages'),
          noCheck: true,
        },
        include: [...missingSources],
        exclude: [],
      }),
    );
    try {
      await runAsync(bin('tsc'), ['-p', repairConfig]);
    } finally {
      rmSync(repairConfig, { force: true });
    }
  }
  const { missingRefs } = findMissingDeclarations(stageDir);
  if (missingRefs.length) {
    throw new Error(`build-packages: emitted declarations still reference missing .d.ts files:\n  ${missingRefs.join('\n  ')}`);
  }
}

/* The first program is checked: a build from a tag or a tarball has not run `npm test` first, and an emit that
   ignores a type error ships it. The second is the same sources again, emitting only declarations, so it is not
   checked twice (a declaration the checker could not name is still an emit error). The kit's client compiles into
   its own stage directory, so it runs concurrently with the server/shared tsc stages. */
await Promise.all([
  (async () => {
    await runAsync(bin('tsc'), ['-p', 'config/tsconfig.build.json']);
    await runAsync(bin('tsc'), ['-p', 'config/tsconfig.commands.json']);
    await ensureCompleteDeclarations(STAGE);
    for (const { dir } of PACKAGES) {
      const emitted = join(STAGE, dir.replace(/^packages\//, ''), 'src');
      if (!existsSync(emitted)) continue;
      mkdirSync(join(ROOT, dir, 'dist'), { recursive: true });
      for (const name of readdirSync(emitted)) cpSync(join(emitted, name), join(ROOT, dir, 'dist', name), { recursive: true });
    }
    rmSync(STAGE, { recursive: true, force: true });
  })(),
  (async () => {
    await runAsync(bin('tsc'), ['-p', 'config/tsconfig.kit-client.json', '--noCheck']);
    mkdirSync(join(ROOT, 'packages/kit/dist'), { recursive: true });
    cpSync(join(KIT_STAGE, 'client'), join(ROOT, 'packages/kit/dist/client'), { recursive: true });
    rmSync(KIT_STAGE, { recursive: true, force: true });
  })(),
]);
/* What the client's modules name that tsc does not write: stylesheets, fonts and their licenses, the page, and the
   declarations written by hand (a stylesheet import, the product's main). */
cpSync(join(ROOT, 'packages/kit/src/client'), join(ROOT, 'packages/kit/dist/client'), {
  recursive: true,
  filter: (source) => !/\.(?:[jt]sx?)$/.test(source) || source.endsWith('.d.ts'),
});
for (const name of readdirSync(join(ROOT, 'packages/kit/src')))
  if (name.endsWith('.css')) cpSync(join(ROOT, 'packages/kit/src', name), join(ROOT, 'packages/kit/dist', name));
/* @mistriwork/ui's stylesheets are its own files, which tsc does not carry: copied as they are, with the sheets its
   entry points import beside them (styles/). */
for (const name of readdirSync(join(ROOT, 'packages/ui/src')))
  if (name.endsWith('.css')) cpSync(join(ROOT, 'packages/ui/src', name), join(ROOT, 'packages/ui/dist', name));
cpSync(join(ROOT, 'packages/ui/src/styles'), join(ROOT, 'packages/ui/dist/styles'), { recursive: true });
for (const name of readdirSync(join(ROOT, 'packages/agent-ui/src')))
  if (name.endsWith('.css')) cpSync(join(ROOT, 'packages/agent-ui/src', name), join(ROOT, 'packages/agent-ui/dist', name));
writeFileSync(join(ROOT, 'packages/agent-ui/dist/style.css'), await agentStyles());
/* The behaviors' declarations are written by hand. UI SDK does not export the type a primitive's slots are inferred
   as, so tsc cannot write a primitive's declaration in a form another package can read (TS2883), and the parts are
   typed from the primitives. The parts are declared once, for an App's components
   (packages/mistri/schema/behaviors.d.ts, held to the source by packages/mistri's SDK tests); @mistriwork/ui's own
   entry adds what only it exports: the primitives, as UI SDK's own `Primitive`, their option types, which are the
   roots' props without the element's own, `createParts` and the zoom helper. */
const BEHAVIOR_PRIMITIVES = ['days', 'editable', 'pick', 'scrub', 'sortable', 'spans', 'transfer', 'turns', 'widths'];
const titled = (name) => name[0].toUpperCase() + name.slice(1);
writeFileSync(
  join(ROOT, 'packages/ui/dist/behaviors/index.d.ts'),
  `${readFileSync(join(ROOT, 'packages/mistri/schema/behaviors.d.ts'), 'utf8')}
import type { Primitive } from '@ui-sdk/core';
export { createParts } from '@ui-sdk/react/primitive';
/** How much the page is zoomed where an element stands. */
export declare function zoomOf(el: HTMLElement): number;
export type SortableOrientation = 'vertical' | 'horizontal' | 'grid';
export type SpansChange = Change<SpansReason, { id: string; action: SpanAction }>;
${BEHAVIOR_PRIMITIVES.map(
  (name) => `export declare const ${name}: Primitive;\nexport type ${titled(name)}Options = Record<string, unknown>;`,
).join('\n')}
`,
);
sanitizeUiDistDts(join(ROOT, 'packages/ui/dist'));

/* Every downstream branch writes to its own dist/ subdirectory: run independent builds concurrently,
   chaining embed:headless after embed and bundle-server after package-console. */
await Promise.all([
  nodeAsync('scripts/package-docs.mjs'),
  (async () => {
    await nodeAsync('--conditions=mistri-built', 'scripts/package-console.mjs');
    await nodeAsync('scripts/bundle-server.mjs');
  })(),
  (async () => {
    await runAsync(bin('vite'), ['build', '-c', 'config/vite.mistri.config.ts']);
    const clientDir = join(ROOT, 'packages/mistri/dist/client');
    const { buildClientAssetManifest } = await import(new URL('../packages/engine/dist/server/clientHttp.js', import.meta.url).href);
    writeFileSync(join(clientDir, 'asset-manifest.json'), await buildClientAssetManifest(clientDir));
  })(),
  runAsync(bin('vite'), ['build', '-c', 'config/vite.ui.config.ts']),
  runAsync(bin('vite'), ['build', '-c', 'config/vite.observe.config.ts']),
  (async () => {
    await runAsync(bin('vite'), ['build', '-c', 'config/vite.embed.config.ts']);
    /* After the embed build, which empties dist/embed: @mistriwork/mistri/react/headless is built apart (the config says why). */
    await runAsync(bin('vite'), ['build', '-c', 'config/vite.embed.config.ts', '--mode', 'headless']);
  })(),
  runAsync(bin('vite'), ['build', '-c', 'config/vite.ssr.config.ts']),
]);

const expected = [
  'packages/ui/dist/index.js',
  'packages/ui/dist/index.d.ts',
  'packages/ui/dist/style.css',
  'packages/kit/dist/client/app.js',
  'packages/kit/dist/client/app.d.ts',
  'packages/kit/dist/client/boot.js',
  'packages/kit/dist/client/index.html',
  'packages/kit/dist/client/style.css',
  'packages/kit/dist/client/shellMain.d.ts',
  'packages/kit/dist/vite.js',
  'packages/cloudflare/dist/index.js',
  'packages/cloudflare/dist/index.d.ts',
  'packages/cloudflare/dist/hostCertificates.js',
  'packages/cloudflare/dist/hostCertificates.d.ts',
  'packages/search-sqlite/dist/index.js',
  'packages/search-sqlite/dist/index.d.ts',
  'packages/search-postgres/dist/index.js',
  'packages/search-postgres/dist/index.d.ts',
  'packages/search-typesense/dist/index.js',
  'packages/search-typesense/dist/index.d.ts',
  'packages/challenge-turnstile/dist/index.js',
  'packages/challenge-turnstile/dist/index.d.ts',
  'packages/mistri/dist/client/index.html',
  'packages/mistri/dist/client/index.public.html',
  'packages/mistri/dist/client/index.site.html',
  'packages/mistri/dist/ssr/render.js',
  'packages/mistri/dist/ui/index.js',
  'packages/mistri/dist/observe/observe/index.html',
  'packages/mistri/dist/embed/react/index.js',
  'packages/mistri/dist/embed/react/headless.js',
  'packages/mistri/dist/server/index.js',
];
const missing = expected.filter((file) => !existsSync(join(ROOT, file)));
if (missing.length) {
  console.error(`build-packages: the build did not write ${missing.join(', ')}.`);
  process.exit(1);
}
/* Every module an install can import has its types (scripts/export-types.mjs says the rule, and why). */
const untyped = PACKAGES.flatMap(({ dir }) =>
  untypedExports(join(ROOT, dir), published(JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'))).exports).map(
    (missing) => `${dir}: ${missing}`,
  ),
);
if (untyped.length) {
  console.error(`build-packages: these exports have no declarations:\n  ${untyped.join('\n  ')}`);
  process.exit(1);
}
