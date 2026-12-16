import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packProblems } from '../scripts/pack-inventory.mjs';
import { published } from '../scripts/pack-manifest.mjs';

const widget = published({
  name: 'example-widget',
  version: '2.0.0',
  bin: { widget: 'bin/run.js' },
  exports: {
    '.': {
      'mistri-built': { types: './dist/index.d.ts', import: './dist/index.js', require: './dist/index.cjs' },
      default: './src/index.ts',
    },
    './schema/*': './schema/*',
    './internal': null,
  },
});
const files = ['dist/index.js', 'dist/index.cjs', 'dist/index.d.ts', 'schema/example.json', 'bin/run.js'];
const pack = (paths = files) => ({ name: widget.name, version: widget.version, files: paths.map((path) => ({ path })) });

test('pack checks every published condition, pattern and command and ignores checkout-only targets', () => {
  assert.deepEqual(packProblems([widget], [pack()]), []);
  for (const missing of files) {
    const problems = packProblems([widget], [pack(files.filter((path) => path !== missing))]);
    assert.equal(problems.length, 1, missing);
    assert.ok(problems[0].includes(missing.startsWith('schema/') ? 'schema/*' : missing), problems[0]);
  }
});

test('pack catches missing, unexpected, duplicate and stale packages before a name map can hide them', () => {
  const problems = packProblems(
    [widget, { name: 'lost', version: '2.0.0' }],
    [pack(), { ...pack(), version: '1.0.0' }, { ...pack(), name: 'unexpected' }],
  );
  assert.equal(problems.length, 4);
  assert.match(problems.join('\n'), /duplicate tarball for example-widget/);
  assert.match(problems.join('\n'), /1.0.0 differs from 2.0.0/);
  assert.match(problems.join('\n'), /unexpected tarball for unexpected/);
  assert.match(problems.join('\n'), /no tarball for lost/);
});
