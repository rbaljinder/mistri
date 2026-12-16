import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

function scratch(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'mistri-maintainer-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('a release cannot silently move a stable command into Preview in the generated guide', (t) => {
  const dir = scratch(t);
  for (const path of ['docs', 'scripts', 'test/fixtures', 'packages/example']) mkdirSync(join(dir, path), { recursive: true });
  for (const file of ['scripts/architecture-doc.mjs', 'docs/architecture.md']) copyFileSync(file, join(dir, file));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['packages/example'] }));
  writeFileSync(join(dir, 'packages/example/package.json'), JSON.stringify({ name: 'example', description: 'Example | fixture' }));
  writeFileSync(
    join(dir, 'test/fixtures/public-surface.json'),
    JSON.stringify({ sections: { cli: { public: ['command check'], preview: ['command plan'] } } }),
  );
  const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/architecture-doc.mjs', ...args], { cwd: dir, stdio: 'pipe' });
  run('--write');
  run();
  const guide = join(dir, 'docs/architecture.md');
  const generated = readFileSync(guide, 'utf8');
  assert.ok(generated.includes('Example &#124; fixture'));
  writeFileSync(guide, generated.replace('**Stable** `check`', '**Preview** `check`'));
  assert.throws(() => run(), /architecture-doc.mjs --write/);
});

test('Loaner Desk exports a standalone project and refuses to overwrite it', (t) => {
  const dir = join(scratch(t), 'desk');
  const create = () => execFileSync(process.execPath, ['examples/loaner-desk/create.mjs', dir], { stdio: 'pipe' });
  create();
  const read = (path: string) => readFileSync(join(dir, path), 'utf8');
  assert.equal(
    JSON.parse(read('package.json')).dependencies['@mistriwork/mistri'],
    JSON.parse(readFileSync('packages/mistri/package.json', 'utf8')).version,
  );
  assert.equal(JSON.parse(read('app/tsconfig.json')).compilerOptions.paths, undefined);
  for (const path of ['tests/fixture.ts', 'tests/acceptance.test.ts', 'tests/prove-red.mjs']) {
    assert.doesNotMatch(read(path), /\.\.\/fixtures\//);
  }
  writeFileSync(join(dir, 'app/app.ts'), 'local changes');
  assert.throws(create, /EEXIST/);
  assert.equal(read('app/app.ts'), 'local changes');
});
