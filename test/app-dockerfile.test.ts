/**
 * `mistri build --dockerfile`: the image recipe is written from the build's own options and keeps the repository
 * Dockerfile's conventions (pinned node:24 alpine, tini, uid 1000, PORT, /healthz).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appDockerfile } from '../packages/mistri/src/server/build/dockerfile.js';
import { runBuild } from '../packages/mistri/src/server/build/build.js';

const root = mkdtempSync(join(tmpdir(), 'mistri-dockerfile-'));
const home = process.cwd();
before(() => process.chdir(root));
after(() => {
  process.chdir(home);
  rmSync(root, { recursive: true, force: true });
});

describe('mistri build --dockerfile', () => {
  test('builds with the options given and serves the build with its own entries', () => {
    const text = appDockerfile({ app: 'my-app', commands: 'my-app/commands.ts', jobs: 'my-app/jobs.ts', config: 'mistri.json' });
    assert.match(text, /^ARG NODE_IMAGE=node:24\.\d+\.\d+-alpine/m);
    assert.match(
      text,
      /RUN npx @mistriwork\/mistri build --app my-app --out build\/my-app --commands my-app\/commands\.ts --jobs my-app\/jobs\.ts\n/,
    );
    assert.match(text, /COPY my-app \.\/my-app\n/);
    assert.match(text, /COPY mistri\.json \/config\/mistri\.json\n/);
    assert.match(text, /ENTRYPOINT \["\/sbin\/tini", "--", "node_modules\/\.bin\/mistri"\]/);
    assert.match(
      text,
      /CMD \["--host", "0\.0\.0\.0", "--config", "\/config\/mistri\.json", "--app", "build\/my-app", "--commands", "build\/my-app\/server\/commands\.mjs", "--jobs", "build\/my-app\/server\/jobs\.mjs"\]/,
    );
    assert.match(text, /^USER node$/m);
    assert.match(text, /ENV PORT=4111/);
    assert.match(text, /HEALTHCHECK[^]*\/healthz/);
  });

  test('copies an entry that sits outside the App, and omits what was not asked for', () => {
    const text = appDockerfile({ app: 'apps/crm', commands: 'server/commands.ts' });
    assert.match(text, /COPY server \.\/server\n/);
    assert.doesNotMatch(text, /\/config\/mistri\.json/);
    assert.match(text, /CMD \["--host", "0\.0\.0\.0", "--app", "build\/crm", "--commands", "build\/crm\/server\/commands\.mjs"\]/);
  });

  test('an App that is the project root is built from a folder of its own, beside the build', () => {
    const text = appDockerfile({ app: '.', commands: 'server/commands.ts', config: 'mistri.json' });
    assert.match(text, /^COPY \. \.\/app$/m);
    assert.match(text, /RUN npx @mistriwork\/mistri build --app app --out build\/[^ ]+ --commands app\/server\/commands\.ts\n/);
    assert.doesNotMatch(text, /^COPY server /m);
  });

  test('refuses a path outside the build context', () => {
    assert.throws(() => appDockerfile({ app: '../elsewhere' }), /not inside the current directory/);
    assert.throws(() => appDockerfile({ app: 'a', config: '/etc/mistri.json' }), /not inside the current directory/);
  });

  test('the command writes the file and builds nothing', async () => {
    mkdirSync(join(root, 'tick'));
    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(await runBuild(['--app', 'tick', '--dockerfile', 'Dockerfile'], ''), 0);
    } finally {
      console.log = log;
    }
    assert.match(readFileSync(join(root, 'Dockerfile'), 'utf8'), /build --app tick --out build\/tick\n/);
  });

  test('--runtime bun writes a hardened Bun 1.5 Alpine image serving via serveIndex', () => {
    const text = appDockerfile({ app: 'my-app', commands: 'my-app/commands.ts', config: 'mistri.json', runtime: 'bun' });
    assert.match(text, /^ARG BUN_IMAGE=oven\/bun:1\.5\.\d+-alpine$/m);
    assert.match(text, /RUN bun node_modules\/\.bin\/mistri build --app my-app --out build\/my-app --commands my-app\/commands\.ts\n/);
    assert.match(text, /ENTRYPOINT \["\/sbin\/tini", "--", "bun", "node_modules\/@mistriwork\/mistri\/dist\/server\/serveIndex\.js"\]/);
    assert.match(text, /^USER bun$/m);
    assert.match(text, /HEALTHCHECK[^]*bun -e[^]*\/healthz/);
    assert.match(text, /RUN rm -rf node_modules && bun install --production/);
    assert.match(text, /-name '\*\.map' -delete/);
    assert.match(text, /-name '\*\.d\.ts' -delete/);
    assert.match(text, /node_modules\/rolldown node_modules\/@rolldown/);
    assert.match(text, /dist\/embed/);
  });

  test('--runtime bun-aot compiles mistri serveIndex ahead of time on Bun 1.5 slim', () => {
    const text = appDockerfile({ app: 'my-app', config: 'mistri.json', runtime: 'bun-aot' });
    assert.match(text, /^ARG BUN_IMAGE=oven\/bun:1\.5\.\d+-slim$/m);
    assert.match(
      text,
      /RUN bun compile --compile-in-place --aot-allow-code-from-disk --no-compile-runtime .*node_modules\/@mistriwork\/mistri\/dist\/server\/serveIndex\.js --outfile \/srv\/mistri-serve\.aot/s,
    );
    assert.match(text, /COPY --from=build \/srv\/mistri-serve\.aot \.\/mistri-serve\.aot/);
    assert.match(text, /ENTRYPOINT \["\/usr\/bin\/tini", "--", "bun", "--aot-program-file", "\/srv\/mistri-serve\.aot"\]/);
    assert.match(text, /^USER bun$/m);
    assert.match(text, /HEALTHCHECK[^]*\/healthz/);
  });

  test('--runtime validates values and requires --dockerfile', async () => {
    mkdirSync(join(root, 'bun-app'), { recursive: true });
    const log = console.log;
    const err = console.error;
    const errors: string[] = [];
    console.log = () => {};
    console.error = (msg?: unknown) => errors.push(String(msg ?? ''));
    try {
      assert.equal(await runBuild(['--app', 'bun-app', '--runtime', 'bun'], ''), 1);
      assert.match(errors.at(-1) ?? '', /--runtime goes with --dockerfile/);
      assert.equal(await runBuild(['--app', 'bun-app', '--dockerfile', 'Dockerfile.bad', '--runtime', 'deno'], ''), 1);
      assert.match(errors.at(-1) ?? '', /expects node, bun, or bun-aot/);
      assert.equal(await runBuild(['--app', 'bun-app', '--dockerfile', 'Dockerfile.bun', '--runtime=bun-aot'], ''), 0);
    } finally {
      console.log = log;
      console.error = err;
    }
    assert.match(readFileSync(join(root, 'Dockerfile.bun'), 'utf8'), /\/srv\/mistri-serve\.aot/);
  });
});
