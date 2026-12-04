/**
 * Wave C packaging & public-site runtime efficiency regression checks:
 * - Cold public custom pages (`site-*.js`, `CustomPage-*.js`, `host-*.js`, `sdk-*.js`) never
 *   statically (or transitively) import staff `shell-*.js` or tenant administration chunks.
 * - `@mistriwork/mistri` excludes redundant `.map` files from published tarballs while keeping
 *   the entry client source map.
 * - Both `examples/docker/Dockerfile` and `mistri build --dockerfile` prune build-only assets
 *   and sourcemaps from the runtime image.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appDockerfile } from '../packages/mistri/src/server/build/dockerfile.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function staticClosure(assetsDir: string, entryFile: string): string[] {
  const seen = new Set<string>([entryFile]);
  const queue = [entryFile];
  while (queue.length > 0) {
    const file = queue.pop()!;
    const code = readFileSync(join(assetsDir, file), 'utf8');
    for (const match of code.matchAll(/from\s*["']\.\/([^"']+\.js)["']/g)) {
      const target = match[1]!;
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen].sort();
}

describe('Wave C: packaging & lean public site runtime', () => {
  it('decouples built site and custom-page runtime chunks from staff shell and tenant admin', (t) => {
    const assetsDir = join(root, 'packages/mistri/dist/client/assets');
    if (!existsSync(assetsDir)) {
      t.skip('dist/client/assets not built yet');
      return;
    }
    const files = readdirSync(assetsDir);
    const forbidden = /^(?:shell|tenantAdministration|tenantInvitations|tenant-|public-)/;
    for (const prefix of ['site-', 'CustomPage-', 'host-', 'sdk-']) {
      const chunk = files.find((file) => file.startsWith(prefix) && file.endsWith('.js'));
      assert.ok(chunk, `expected built chunk starting with ${prefix}`);
      const closure = staticClosure(assetsDir, chunk);
      const leaked = closure.filter((file) => forbidden.test(file));
      assert.deepEqual(leaked, [], `${chunk} must not statically reach staff/tenant chunks`);
    }
  });

  it('excludes redundant sourcemaps from @mistriwork/mistri files allowlist', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'packages/mistri/package.json'), 'utf8')) as {
      files: string[];
    };
    assert.ok(pkg.files.includes('!dist/**/*.map'), 'package.json files should exclude dist/**/*.map');
    assert.ok(pkg.files.includes('dist/client/assets/index-*.js.map'), 'package.json files should retain the client entry map');
  });

  it('prunes sourcemaps and build-only directories in runtime Dockerfiles', () => {
    const example = readFileSync(join(root, 'examples/docker/Dockerfile'), 'utf8');
    const generated = appDockerfile({ app: 'examples/apps/tick' });
    for (const [label, text] of [
      ['examples/docker/Dockerfile', example],
      ['generated Dockerfile', generated],
    ] as const) {
      assert.match(text, /node_modules\/@mistriwork\/mistri/, `${label} should prune mistri runtime copy`);
      assert.match(text, /-name '\*\.map' -delete/, `${label} should delete .map files in runtime stage`);
      assert.match(text, /dist\/embed/, `${label} should prune dist/embed in runtime stage`);
    }
  });
});
