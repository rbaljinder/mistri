#!/usr/bin/env node
/**
 * The tarballs have what they need and nothing they should not.
 *
 * Reads the JSON `npm pack --workspaces --dry-run --json` printed (a file
 * named on the command line) after `npm run build`: a pack builds nothing
 * (each package's prepack refuses a missing dist/), so the build comes first.
 *
 * It runs in two places, the release's preflight and CI's package job, from
 * this one file. It lived only in the release once, inline, and kept asking
 * for files a tarball had stopped shipping when the packages split; nothing
 * ran it between releases, so the first tag after the split would have
 * failed there. CI runs it on every change now.
 */
import { readFileSync } from 'node:fs';
import { published } from './pack-manifest.mjs';
import { packProblems } from './pack-inventory.mjs';

const report = process.argv[2];
if (!report) {
  console.error('usage: node scripts/check-tarballs.mjs <npm pack --json output>');
  process.exit(2);
}
const reports = JSON.parse(readFileSync(report, 'utf8'));
const manifests = JSON.parse(readFileSync('package.json', 'utf8')).workspaces.map((dir) =>
  published(JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'))),
);
const problems = packProblems(manifests, reports);
for (const problem of problems) console.error(`::error::${problem}`);
/* The client entry is named for its content, so it is found the way a browser
   finds it: by the module script index.html names. Its compressed copies are
   what the server sends, and its map is what a trace reads. The App
   framework builds its own client (config/vite.mistri.config.ts). */
const client = (product) => {
  const html = readFileSync(`packages/${product}/dist/client/index.html`, 'utf8');
  const entry = /<script type="module"[^>]*\ssrc="\/(assets\/[^"]+\.js)"/.exec(html)?.[1];
  if (!entry) {
    console.error(`::error::${product}'s dist/client/index.html names no module entry under assets/`);
    process.exit(1);
  }
  return [
    'index.html',
    'index.html.br',
    'index.html.gz',
    'index.public.html',
    'index.public.html.br',
    'index.public.html.gz',
    'index.site.html',
    'index.site.html.br',
    'index.site.html.gz',
    'fonts/GeistMono-OFL.txt',
    'fonts/GeistMono-OFL.txt.br',
    'fonts/GeistMono-OFL.txt.gz',
    'fonts/Newsreader-OFL.txt',
    'fonts/Newsreader-OFL.txt.br',
    'fonts/Newsreader-OFL.txt.gz',
    entry,
    entry + '.br',
    entry + '.gz',
    entry + '.map',
  ].map((p) => 'dist/client/' + p);
};
const common = ['package.json', 'README.md', 'LICENSE'];
/* `schema/` is in mistri's exports map (`@mistriwork/mistri/app`, the JSON
   schemas): a tarball without it installs and then fails at the first import. */
const need = {
  '@mistriwork/engine': [...common, 'dist/server/connections.js'],
  /* The kit's client, as modules a product outside this repository bundles with the preset (the database browser,
     https://github.com/rbaljinder/tablewalk, builds so from the published packages). */
  '@mistriwork/kit': [
    ...common,
    'dist/clientFiles.js',
    'dist/vite.js',
    'dist/vite.d.ts',
    'dist/client/index.html',
    'dist/client/boot.js',
    'dist/client/app.js',
    'dist/client/app.d.ts',
    'dist/client/style.css',
    'dist/client/workbenchBase.css',
    'dist/client/fonts/geist-mono-latin.woff2',
    'dist/client/fonts/GeistMono-OFL.txt',
    'dist/client/fonts/newsreader-latin.woff2',
    'dist/client/fonts/Newsreader-OFL.txt',
  ],
  '@mistriwork/mistri': [
    ...common,
    ...client('mistri'),
    'dist/server/index.js',
    'dist/server/serveIndex.js',
    'dist/server/app/apps.js',
    'schema/app.d.ts',
    'schema/app.mjs',
    'schema/app.schema.json',
    'schema/page.schema.json',
    'skills/mistri/SKILL.md',
    /* Written by the pack (scripts/pack-manifest.mjs): the release candidates, not the repository's 700 KB. */
    'CHANGELOG.md',
  ],
  /* The control-kit seam and opt-in collaborative workspace primitives. */
  '@mistriwork/ui': [
    ...common,
    'dist/UiKit.js',
    'dist/uiKitSlots.js',
    'dist/conformance.js',
    'dist/workspace.js',
    'dist/workspace.d.ts',
    'dist/workspace.css',
  ],
  'create-mistri': [...common, 'bin.js'],
  '@mistriwork/cloudflare': [...common, 'dist/index.js', 'dist/index.d.ts', 'dist/hostCertificates.js', 'dist/hostCertificates.d.ts'],
  '@mistriwork/search-sqlite': [...common, 'dist/index.js', 'dist/index.d.ts'],
  '@mistriwork/search-postgres': [...common, 'dist/index.js', 'dist/index.d.ts'],
  '@mistriwork/search-typesense': [...common, 'dist/index.js', 'dist/index.d.ts'],
  '@mistriwork/challenge-turnstile': [...common, 'dist/index.js', 'dist/index.d.ts'],
  '@mistriwork/acp': [...common, 'dist/index.js', 'dist/index.d.ts', 'dist/client.js', 'dist/client.d.ts'],
  '@mistriwork/agent-ui': [
    ...common,
    'dist/index.js',
    'dist/index.d.ts',
    'dist/pierre.js',
    'dist/pierre.d.ts',
    'dist/workbench.css',
    'dist/agentIde.css',
    'dist/style.css',
  ],
};
let failed = problems.length > 0;
for (const { name, files: entries } of reports) {
  const files = entries.map((entry) => entry.path);
  const missing = (need[name] ?? common).filter((p) => !files.includes(p));
  if (name === '@mistriwork/mistri' && !files.some((p) => /^dist\/client\/assets\/geist-mono-latin-[^/]+\.woff2$/.test(p))) {
    missing.push('dist/client/assets/geist-mono-latin-*.woff2');
  }
  if (name === '@mistriwork/mistri' && !files.some((p) => /^dist\/client\/assets\/newsreader-latin-[^/]+\.woff2$/.test(p))) {
    missing.push('dist/client/assets/newsreader-latin-*.woff2');
  }
  if (missing.length) {
    console.error(`::error::${name} tarball is missing:`, missing.join(', '));
    failed = true;
  }
  const leak = files.filter((p) => /(^|\/)(\.env(\..+)?|credentials\.json|mistri\.json|tablewalk\.json)$|(^|\/)\.(demo|mistri)\//.test(p));
  if (leak.length) {
    console.error(`::error::${name} tarball would ship something private:`, leak.join(', '));
    failed = true;
  }
  console.log(name, files.length, 'files');
}
const absent = Object.keys(need).filter((name) => !manifests.some((manifest) => manifest.name === name));
if (absent.length) {
  console.error('::error::required package missing from workspaces:', absent.join(', '));
  failed = true;
}
if (failed) process.exit(1);
console.log('dist present in every package, nothing private');
