// Package the exact example and acceptance tests exercised by CI. Never edit a user's project.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3) throw new Error('Pass a new directory for the example.');
const root = fileURLToPath(new URL('../../', import.meta.url));
const output = resolve(process.argv[2]);
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const version = read('packages/mistri/package.json').version;
const fixture = 'test/fixtures/apps/loaner-desk';
const tests = 'test/loaner-desk-acceptance';
mkdirSync(output);
const write = (path, value) => writeFileSync(join(output, path), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
write('package.json', {
  name: 'loaner-desk',
  private: true,
  type: 'module',
  engines: { node: '>=24' },
  dependencies: { '@mistriwork/mistri': version },
  devDependencies: {
    tsx: '^4.20.0',
    typescript: read('package.json').devDependencies.typescript,
    '@types/node': read('package.json').devDependencies['@types/node'],
  },
  scripts: {
    seed: 'node seed.mjs data/loans.db',
    check: 'mistri check --app app --config data/loans.db.json',
    'provision:kiosk': 'mistri migrate stores up --app app --jobs app/jobs.ts --config data/loans.db.json',
    'check:kiosk': 'mistri check --app app --jobs app/jobs.ts --config data/loans.db.json',
    dev: 'mistri dev --app app --config data/loans.db.json --port 4746',
    start: 'mistri --app app --config data/loans.db.json --port 4746',
    test: 'node --import tsx --test tests/acceptance.test.ts',
    'prove-red': 'node --import tsx tests/prove-red.mjs',
    draft: 'mistri ./data/loans.db --scaffold-app ./draft --name Lending',
  },
});
mkdirSync(join(output, 'app'));
mkdirSync(join(output, 'tests'));
for (const name of ['app.ts', 'jobs.ts', 'commands.ts', 'authority.lock', 'mistri-schema.d.ts', 'mistri-commands.d.ts']) {
  copyFileSync(join(root, fixture, name), join(output, 'app', name));
}
const config = read(join(fixture, 'tsconfig.json'));
delete config.compilerOptions.paths;
write('app/tsconfig.json', config);
copyFileSync(join(root, 'test/fixtures/databases/loaner-desk/seed.mjs'), join(output, 'seed.mjs'));
for (const name of ['acceptance.test.ts', 'fixture.ts', 'return-kiosk.ts', 'prove-red.mjs']) {
  const source = readFileSync(join(root, tests, name), 'utf8')
    .replaceAll('../fixtures/apps/loaner-desk', '../app')
    .replaceAll('../fixtures/databases/loaner-desk/seed.mjs', '../seed.mjs')
    .replaceAll('test/loaner-desk-acceptance/', 'tests/');
  writeFileSync(join(output, 'tests', name), source);
}
copyFileSync(new URL('README.md', import.meta.url), join(output, 'README.md'));
writeFileSync(join(output, '.gitignore'), 'node_modules/\ndata/\n.env*\n.mistri/\n*.tgz\n');
console.log('Created', output, 'for Mistri', version, '— see README.md for the package and test commands.');
