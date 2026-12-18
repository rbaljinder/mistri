/** Check that the desktop client can run outside of a node_modules tree. */
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const { outputFiles, metafile } = await build({
  stdin: { contents: "export {createAcpClient} from '@mistriwork/acp/client';", resolveDir: process.cwd() },
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  write: false,
  metafile: true,
  conditions: process.argv.includes('--built') ? ['mistri-built'] : [],
});
assert.ok(!Object.keys(metafile.inputs).some((name) => name.includes('packages/mistri/')), 'client loaded the server barrel');
const bytes = outputFiles[0].contents;
console.log('Standalone ACP client', bytes.length, 'bytes');
assert.ok(bytes.length < 65536);
const home = mkdtempSync(join(tmpdir(), 'acp-client-'));
try {
  const entry = join(home, 'client.mjs');
  writeFileSync(entry, bytes);
  const { createAcpClient } = await import(pathToFileURL(entry).href);
  async function initialize(args) {
    const client = createAcpClient({
      command: process.execPath,
      args,
      cwd: home,
      extraEnv: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home },
      controlTimeoutMs: 15000,
    });
    try {
      const result = await client.initialize();
      assert.equal(result.protocolVersion, 1);
      assert.equal(result.agentCapabilities?.loadSession, true);
      console.log(result.agentInfo?.name ?? 'fixture', 'initialized');
    } finally {
      await client.close();
    }
  }
  await initialize([
    '--input-type=module',
    '-e',
    `import {createInterface} from 'node:readline';
 for await(const line of createInterface({input:process.stdin})) {
 const {id,method}=JSON.parse(line);
 if(method!=='initialize')process.exit(1);
 console.log(JSON.stringify({jsonrpc:'2.0',id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}}));
 }`,
  ]);
  for (const adapter of process.argv.slice(2).filter((arg) => arg !== '--built')) await initialize([resolve(adapter)]);
} finally {
  rmSync(home, { recursive: true, force: true });
}
