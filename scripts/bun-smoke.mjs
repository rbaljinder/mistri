#!/usr/bin/env bun
/**
 * Bun 1.5 compatibility & AOT smoke gate (`bun scripts/bun-smoke.mjs [--aot]`).
 *
 * Verifies that Mistri's built CLI, slim serve entry (`serveIndex.js`), `mistri build`,
 * cross-engine `app.bin` -> `app.json` fallback, SQLite + React SSR + ISR + Better-Auth
 * serving, core `bun test` suites, and (with `--aot`) `bun compile` native executables all
 * pass cleanly on Bun 1.5+.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN_AOT = process.argv.includes('--aot');
const BUN_BIN = process.env.BUN_BIN || process.execPath;
const NODE_BIN = process.env.NODE_BIN || 'node';

const DIST_CLI = join(ROOT, 'packages/mistri/dist/server/index.js');
const DIST_SERVE = join(ROOT, 'packages/mistri/dist/server/serveIndex.js');
const SRC_CLI = join(ROOT, 'packages/mistri/src/server/index.ts');
const FOUNDRY_APP = join(ROOT, 'examples/apps/foundry');
const FOUNDRY_SEED = join(ROOT, 'examples/databases/foundry/seed.mjs');

const AOT_EXTERNALS = [
  'rolldown',
  'sharp',
  '@resvg/resvg-js',
  'vite',
  'playwright',
  '@playwright/test',
  'mysql2',
  'mssql',
  '@duckdb/node-api',
  '@clickhouse/client',
  'ioredis',
  'typesense',
  'tsx',
];

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

async function verifyServer(label, cmd, args, env, port) {
  const proc = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  try {
    const deadline = Date.now() + 20_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        throw new Error(`${label} exited early (${proc.exitCode}):\n${stderr}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Not listening yet.
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(ready, `${label} did not become ready within 20s:\n${stderr}`);

    for (const route of ['/healthz', '/', '/browse', '/category/cameras', '/feed.xml']) {
      const res = await fetch(`http://127.0.0.1:${port}${route}`);
      const body = await res.text();
      assert.equal(res.status, 200, `${label} GET ${route} returned ${res.status}`);
      assert.ok(body.length > 20, `${label} GET ${route} returned empty body`);
      if (route === '/') {
        assert.match(body, /Foundry Market/, `${label} GET / missing SSR title`);
      }
      if (route === '/feed.xml') {
        assert.match(body, /<rss\b/, `${label} GET /feed.xml missing RSS payload`);
      }
    }
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        r();
      }, 3000);
      proc.once('exit', () => {
        clearTimeout(timer);
        r();
      });
    });
  }
}

if (!existsSync(DIST_CLI) || !existsSync(DIST_SERVE)) {
  console.error('bun-smoke: run `npm run build` first so packages/mistri/dist/ exists.');
  process.exit(1);
}

const bunVersion = execFileSync(BUN_BIN, ['--version'], { encoding: 'utf8' }).trim();
console.log(`bun-smoke: Bun ${bunVersion} (aot=${RUN_AOT})`);

const work = mkdtempSync(join(tmpdir(), 'mistri-bun-smoke-'));
try {
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    MISTRI_BUILT_CLIENT: '1',
    MISTRI_OPEN: '0',
    MISTRI_WORKERS: '1',
    XDG_CONFIG_HOME: join(work, 'xdg'),
    BETTER_AUTH_SECRET: 'foundry-smoke-secret-at-least-32-bytes-long',
    MISTRI_FORM_KEY: 'foundry-smoke-form-key-at-least-32-bytes-long',
    MISTRI_AUTH_ADMIN_EMAIL: 'curator@foundry.test',
    MISTRI_AUTH_ADMIN_PASSWORD: 'foundry-curator-password',
  };

  // 1. CLI + slim serve entry --version under Bun
  const vDist = execFileSync(BUN_BIN, ['--conditions=mistri-built', DIST_CLI, '--version'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const vServe = execFileSync(BUN_BIN, ['--conditions=mistri-built', DIST_SERVE, '--version'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const vSrc = execFileSync(BUN_BIN, [SRC_CLI, '--version'], { cwd: ROOT, encoding: 'utf8' }).trim();
  assert.match(vDist, /^\d+\.\d+\.\d+/);
  assert.equal(vServe, vDist);
  assert.equal(vSrc, vDist);
  console.log(`  [ok] CLI & serveIndex --version (${vDist})`);

  // 2. Seed Foundry SQLite fixture + build under both Node (if present) and Bun
  const dbPath = join(work, 'foundry.db');
  const configPath = `${dbPath}.json`;
  execFileSync(BUN_BIN, [FOUNDRY_SEED, dbPath], { cwd: ROOT, env, stdio: 'pipe' });

  const bunBuildDir = join(work, 'foundry-bun-build');
  execFileSync(BUN_BIN, ['--conditions=mistri-built', DIST_CLI, 'build', '--app', FOUNDRY_APP, '--out', bunBuildDir], {
    cwd: ROOT,
    env: { ...env, MISTRI_TYPECHECK: 'bun' },
    stdio: 'pipe',
  });
  console.log('  [ok] mistri build under Bun 1.5 (with MISTRI_TYPECHECK=bun)');

  // Verify cross-engine app.bin -> app.json fallback by building with Node and serving with Bun
  const nodeBuildDir = join(work, 'foundry-node-build');
  execFileSync(NODE_BIN, ['--conditions=mistri-built', DIST_CLI, 'build', '--app', FOUNDRY_APP, '--out', nodeBuildDir], {
    cwd: ROOT,
    env,
    stdio: 'pipe',
  });
  const jitPort = await freePort();
  await verifyServer(
    'Bun JIT (Node-built Foundry)',
    BUN_BIN,
    ['--conditions=mistri-built', DIST_SERVE, '--config', configPath, '--app', nodeBuildDir, '--port', String(jitPort)],
    env,
    jitPort,
  );
  console.log('  [ok] Bun 1.5 JIT serving Node-built Foundry (SQLite + React SSR + ISR + RSS + cross-engine app.bin fallback)');

  // 3. Core subsystem tests under `bun test`
  const smokeTests = [
    'test/core-perf-wave.test.ts',
    'test/sqlite-transaction.test.ts',
    'test/public-page-cache.test.ts',
    'test/search-sqlite.test.ts',
    'test/app-dockerfile.test.ts',
  ];
  execFileSync(BUN_BIN, ['test', '--timeout', '30000', ...smokeTests], { cwd: ROOT, env, stdio: 'inherit' });
  console.log(`  [ok] bun test passed (${smokeTests.length} core files)`);

  // 4. Optional `bun compile` AOT smoke on built dist/server/serveIndex.js
  if (RUN_AOT) {
    const aotFile = join(work, 'mistri-serve.aot');
    const externalFlags = AOT_EXTERNALS.flatMap((pkg) => ['--external', pkg]);
    execFileSync(
      BUN_BIN,
      [
        'compile',
        '--compile-in-place',
        '--aot-allow-code-from-disk',
        '--no-compile-runtime',
        '--conditions',
        'mistri-built',
        ...externalFlags,
        DIST_SERVE,
        '--outfile',
        aotFile,
      ],
      { cwd: ROOT, env, stdio: 'inherit' },
    );
    const vAot = execFileSync(BUN_BIN, ['--aot-program-file', aotFile, '--version'], { cwd: ROOT, encoding: 'utf8' }).trim();
    assert.equal(vAot, vDist);
    const aotPort = await freePort();
    await verifyServer(
      'Bun AOT (mistri-serve.aot)',
      BUN_BIN,
      ['--aot-program-file', aotFile, '--config', configPath, '--app', bunBuildDir, '--port', String(aotPort)],
      env,
      aotPort,
    );
    console.log('  [ok] bun compile AOT program compiled from dist/server/serveIndex.js and served Foundry cleanly');
  }

  console.log('bun-smoke: all checks passed.');
} finally {
  rmSync(work, { recursive: true, force: true });
}
