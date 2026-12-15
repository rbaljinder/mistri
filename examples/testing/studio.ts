import { mkdir, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateSqliteCommandJournal, provisionStores } from '@mistriwork/mistri/maintenance';
import { createTestWorkspace } from '@mistriwork/mistri/testing';
import type { TestContext } from 'node:test';

export async function sample(t: TestContext, url: URL, seed: (path: string) => string) {
  const workspace = await createTestWorkspace();
  t.after(() => workspace.close());
  await mkdir(workspace.path('node_modules/@mistriwork'), { recursive: true });
  await symlink(
    dirname(createRequire(import.meta.url).resolve('@mistriwork/mistri/package.json')),
    workspace.path('node_modules/@mistriwork/mistri'),
    'dir',
  );
  const directory = await workspace.copy(fileURLToPath(url), 'app');
  const database = workspace.path('studio.db');
  const config = seed(database);
  migrateSqliteCommandJournal(database);

  await provisionStores({ sqlite: database }, { only: ['live-change'] });
  return { workspace, directory, config, database };
}
