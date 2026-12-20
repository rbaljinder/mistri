/**
 * The package.json an install unpacks (scripts/pack-manifest.mjs): no script that needs the checkout, every export
 * answering from dist/, and links that go somewhere a person can open.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  BUILT,
  BUNDLER_ONLY,
  CHANGELOG_URL,
  CHECKOUT_ONLY,
  GENERATED,
  builtTarget,
  hostExports,
  published,
  rcChangelog,
} from '../scripts/pack-manifest.mjs';

const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')) as Record<string, any>;
const manifests = readdirSync(new URL('../packages/', import.meta.url)).map((dir) => [dir, read(`packages/${dir}/package.json`)] as const);

test('the dev form of an export becomes its built target, and anything else stays as written', () => {
  assert.equal(builtTarget({ [BUILT]: './dist/*', default: './src/*' }), './dist/*');
  assert.deepEqual(builtTarget({ types: './schema/ui.d.ts', [BUILT]: './dist/ui/index.js', default: './src/ui.ts' }), {
    types: './schema/ui.d.ts',
    default: './dist/ui/index.js',
  });
  assert.deepEqual(builtTarget({ [BUILT]: { types: './dist/x.d.ts', default: './dist/x.js' }, default: './src/x.ts' }), {
    types: './dist/x.d.ts',
    default: './dist/x.js',
  });
  assert.equal(builtTarget('./schema/*'), './schema/*');
  assert.deepEqual(builtTarget({ types: './a.d.ts', default: './a.js' }), { types: './a.d.ts', default: './a.js' });
});

for (const [dir, manifest] of manifests)
  test(`${manifest.name}: a pack strips the scripts, names dist/ in every export, and keeps everything else`, () => {
    assert.equal(manifest.scripts.prepack, 'node ../../scripts/pack-manifest.mjs strip');
    assert.equal(manifest.scripts.postpack, 'node ../../scripts/pack-manifest.mjs restore');
    const shipped = published(manifest);
    for (const key of CHECKOUT_ONLY) assert.equal(key in shipped, false, `${key} would ship`);
    assert.deepEqual(
      Object.keys(shipped),
      Object.keys(manifest).filter((key) => !CHECKOUT_ONLY.includes(key)),
    );
    /* A package with no exports (create-mistri: a bin) has no dist/ either. */
    const text = JSON.stringify(shipped.exports) ?? '';
    assert.ok(!text.includes(BUILT), `${dir}: an export still names the checkout's condition`);
    assert.ok(!text.includes('./src/'), `${dir}: an export names src/, which does not ship`);
    if (manifest.exports) assert.ok(manifest.files.includes('dist'), `${dir} ships its dist`);
    assert.ok(
      !manifest.files.some((entry: string) => /^(?:test|e2e|scripts|src|packages)\b/.test(entry)),
      'what the checkout runs does not ship',
    );
  });

test('the links name the repository, its issues and the site', () => {
  for (const [dir, manifest] of manifests) {
    assert.equal(manifest.repository.url, 'git+https://github.com/rbaljinder/mistri.git');
    assert.equal(manifest.repository.directory, `packages/${dir}`);
    assert.equal(manifest.bugs.url, 'https://github.com/rbaljinder/mistri/issues');
    assert.equal(manifest.homepage, 'https://mistriwork.dev');
    assert.equal(manifest.engines.node, '>=24');
  }
});

test('every package carries the workspace version, and names the others at exactly it', () => {
  const { version } = read('package.json');
  const names = new Set(manifests.map(([, manifest]) => manifest.name));
  for (const [dir, manifest] of manifests) {
    assert.equal(manifest.version, version, `packages/${dir}`);
    for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies }))
      if (names.has(name)) assert.equal(range, version, `packages/${dir} depends on ${name}`);
  }
});

test('the engine, the kit and ui name every export: no pattern, in the checkout or in the package', () => {
  for (const [dir, manifest] of manifests) {
    if (!['engine', 'kit', 'ui'].includes(dir)) continue;
    for (const exports of [manifest.exports, published(manifest).exports])
      assert.deepEqual(
        Object.keys(exports).filter((subpath) => subpath.includes('*')),
        [],
        `${manifest.name} exports a pattern`,
      );
  }
});

test('an install of the kit names its client modules only where the host list does, and the rest of it whole', () => {
  const kit = read('packages/kit/package.json');
  const bundlerOnly = BUNDLER_ONLY['@mistriwork/kit'];
  const shipped = Object.keys(published(kit).exports).filter(bundlerOnly);
  assert.deepEqual(shipped, [...hostExports()['@mistriwork/kit']].filter(bundlerOnly));
  assert.ok(shipped.length > 0, "the host list names some of the kit's client");
  /* Off the list, none: the client's other modules are bundled into each product's page, never imported by name. */
  assert.deepEqual(Object.keys(published(kit, {}).exports).filter(bundlerOnly), []);
  assert.deepEqual(
    Object.keys(published(kit, {}).exports),
    Object.keys(kit.exports).filter((subpath) => !bundlerOnly(subpath)),
  );
});

test('ui exports no ./internal/* subpaths and strips workspace-only surface barrels on publish so @mistriwork/mistri/* is the one path', () => {
  const ui = read('packages/ui/package.json');
  assert.deepEqual(
    Object.keys(ui.exports).filter((subpath) => subpath.startsWith('./internal/')),
    [],
  );
  const shipped = Object.keys(published(ui).exports);
  for (const internalOnly of ['./charts.js', './primitives.js', './views.js', './styles/surfaces.css', './styles/ui-sdk-surfaces.css'])
    assert.equal(shipped.includes(internalOnly), false, `${internalOnly} must not be published on @mistriwork/ui`);
  assert.deepEqual(
    shipped.filter((subpath) => subpath.startsWith('./views/')),
    [],
    'individual @mistriwork/ui view modules stay internal; hosts import @mistriwork/mistri/views/*',
  );
  for (const cssLayer of [
    './styles/surfaces/base.css',
    './styles/surfaces/primitives.css',
    './styles/surfaces/views.css',
    './styles/surfaces/charts.css',
  ])
    assert.equal(shipped.includes(cssLayer), true, `${cssLayer} must be published on @mistriwork/ui for Shadow DOM hosts`);
});

test('the App framework carries the 1.0 line and a link to the rest, not the whole changelog', () => {
  const whole = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const carried = rcChangelog(whole);
  const headings = carried.match(/^## .*/gm) ?? [];
  const hasStable = /^## [1-9]\d*\.\d+\.\d+(?:\s|$)/m.test(whole);
  assert.ok(headings.length >= (hasStable ? 1 : 10));
  assert.ok(
    headings.every((heading) => (hasStable ? /^## [1-9]\d*\.\d+\.\d+(?:\s|$)/.test(heading) : heading.startsWith('## 1.0.0-rc.'))),
    headings.join('\n'),
  );
  assert.ok(carried.length < whole.length);
  assert.ok(carried.trimEnd().endsWith(`The full changelog: ${CHANGELOG_URL}`));
  assert.match(CHANGELOG_URL, /^https:\/\/github\.com\/rbaljinder\/mistri\/blob\/main\/CHANGELOG\.md$/);
  assert.ok(Object.keys(GENERATED.mistri ?? {}).includes('CHANGELOG.md'));

  // Once 1.0.0 ships, pre-1.0 release candidate headings are omitted from the packed tarball.
  const ga = rcChangelog('# Changelog\n\n## 1.0.0\n\nGA.\n\n## 1.0.0-rc.95\n\nRC.\n\n## 0.9.0\n\nOld.\n');
  assert.deepEqual(ga.match(/^## .*/gm), ['## 1.0.0']);
});
