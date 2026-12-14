/** The test is part of the reviewed change. Run it only in a trusted App.
 * Use the public testing kit and the App's own accounts API on disposable data. */
export const authTest = {
  file: 'tests/auth.test.ts',
  content: `/** Account access on a copy of the App's SQLite fixture. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertAuthorizationMatrix, createTestWorkspace, startTestApp } from '@mistriwork/mistri/testing';

test('only administrators can list accounts', async (t) => {
  const directory = fileURLToPath(new URL('..', import.meta.url));
  const config = resolve(process.env.MISTRI_TEST_CONFIG ?? join(directory, 'mistri.json'));
  const { connections } = JSON.parse(await readFile(config, 'utf8'));
  assert.ok(Array.isArray(connections) && connections.length, 'Set MISTRI_TEST_CONFIG to a SQLite fixture config.');
  for (const { url, kind } of connections) {
    assert.ok(!kind && typeof url === 'string' && !/[:$]/.test(url) && /\\.(?:db|sqlite3?)$/i.test(url),
      'Use a local .db or .sqlite fixture. Adapt the test for other databases.');
  }

  const workspace = await createTestWorkspace();
  t.after(() => workspace.close());
  const host = await startTestApp({ workspace, directory, config: await workspace.copyConfig(config), jobs: 'manual' });
  const admin = await host.as('admin');
  const user = await host.as('user');
  const path = '/api/accounts?app=' + encodeURIComponent(await admin.appId());
  await assertAuthorizationMatrix([
    { name: 'signed out', client: host.client(), path, status: 401 },
    { name: 'administrator', client: admin, path, status: 200 },
    { name: 'ordinary account', client: user, path, status: 403 },
  ]);
});
`,
};
