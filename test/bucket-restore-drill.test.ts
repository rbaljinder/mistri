/**
 * Coordinated backup/restore drill for S3-compatible bucket attachments and
 * incomplete-listing sweep safety:
 *
 * 1. Records a consistent checkpoint (SQLite database + bucket object versions).
 * 2. Simulates post-checkpoint corruption/deletion and a partial restore where
 *    a DB-referenced object is missing from `ListObjectsV2`.
 * 3. Proves `mistri migrate files sweep` pauses without deleting ANY object
 *    (even expired orphans) while a referenced key is missing, and `verify`
 *    flags both missing objects and checksum mismatches.
 * 4. Restores the matching bucket object versions to the checkpoint, re-runs
 *    `verify` (exit 0), and retries `sweep` (exit 0, cleaning only genuine
 *    expired orphans while keeping every restored attachment intact).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { runFiles } from '../packages/mistri/src/server/files/filesCli.js';
import { newObjectKey, S3_CREDENTIAL_VARIABLES } from '../packages/mistri/src/server/files/fileStorage.js';
import { FAKE_S3_CREDENTIALS, startFakeS3, type FakeObject, type FakeS3 } from './support/fakeS3.js';

let s3: FakeS3;

before(async () => {
  s3 = await startFakeS3('restore-drill-bucket', 'us-east-1', 2);
  process.env[S3_CREDENTIAL_VARIABLES.accessKeyId] = FAKE_S3_CREDENTIALS.accessKeyId;
  process.env[S3_CREDENTIAL_VARIABLES.secretAccessKey] = FAKE_S3_CREDENTIALS.secretAccessKey;
});

after(async () => {
  delete process.env[S3_CREDENTIAL_VARIABLES.accessKeyId];
  delete process.env[S3_CREDENTIAL_VARIABLES.secretAccessKey];
  await s3.close();
});

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('coordinated bucket object-version restore drill pauses sweep on incomplete listings and succeeds after version restore', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-bucket-restore-drill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, 'app.db');
  const backupDbPath = join(dir, 'app.checkpoint.db');
  const appPath = join(dir, 'app.json');
  const manifest = {
    id: 'vault',
    name: 'Vault',
    connection: 'vault-db',
    resources: {
      attachment: {
        access: 'write' as const,
        file: {
          content: 'data',
          name: 'file_name',
          type: 'content_type',
          size: 'byte_size',
          object: 'object_key',
          hash: 'sha256',
          storage: 'bucket' as const,
          bucket: { name: s3.bucket, endpoint: s3.endpoint, pathStyle: true, prefix: 'drill/' },
        },
      },
    },
    views: { attachments: { kind: 'list' as const, from: 'attachment', label: 'Attachments' } },
    home: 'attachments',
  };
  writeFileSync(appPath, JSON.stringify(manifest));
  const parsed = parseAppConfig(manifest, appPath);

  const fileRule = { resource: 'attachment', bucket: manifest.resources.attachment.file.bucket };
  const key1 = newObjectKey(fileRule, { app: 'vault' });
  const key2 = newObjectKey(fileRule, { app: 'vault' });
  const orphanKey = newObjectKey(fileRule, { app: 'vault' });
  const v1Doc1 = Buffer.from('checkpoint-v1-document-one');
  const v1Doc2 = Buffer.from('checkpoint-v1-document-two');
  const orphanBytes = Buffer.from('stale-unreferenced-upload');
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);

  // Seed consistent checkpoint T1 in SQLite + S3 bucket.
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE attachment (
    id INTEGER PRIMARY KEY,
    file_name TEXT NOT NULL,
    content_type TEXT,
    byte_size INTEGER,
    data BLOB,
    object_key TEXT,
    sha256 TEXT
  )`);
  const insert = db.prepare(
    'INSERT INTO attachment (id, file_name, content_type, byte_size, data, object_key, sha256) VALUES (?, ?, ?, ?, NULL, ?, ?)',
  );
  insert.run(1, 'doc-1.txt', 'text/plain', v1Doc1.byteLength, key1, sha256(v1Doc1));
  insert.run(2, 'doc-2.txt', 'text/plain', v1Doc2.byteLength, key2, sha256(v1Doc2));
  db.close();

  s3.objects.clear();
  s3.objects.set(key1, { bytes: Buffer.from(v1Doc1), lastModified: twoHoursAgo, type: 'text/plain' });
  s3.objects.set(key2, { bytes: Buffer.from(v1Doc2), lastModified: twoHoursAgo, type: 'text/plain' });
  s3.objects.set(orphanKey, { bytes: Buffer.from(orphanBytes), lastModified: twoHoursAgo, type: 'text/plain' });

  // Capture coordinated T1 checkpoint (SQLite snapshot + bucket object version snapshot).
  copyFileSync(dbPath, backupDbPath);
  const bucketCheckpoint = new Map<string, FakeObject>();
  for (const [k, obj] of s3.objects) {
    bucketCheckpoint.set(k, { bytes: Buffer.from(obj.bytes), lastModified: new Date(obj.lastModified), type: obj.type });
  }

  const run = async (sub: 'verify' | 'sweep') => {
    const lines: string[] = [];
    const connection = { id: 'vault-db', name: 'Vault DB', url: dbPath, source: 'config' as const, writable: true };
    const registry = new Registry();
    registry.add(connection);
    const config = {
      views: [],
      queries: [],
      pages: [],
      layouts: [],
      apps: [],
      appEnv: {},
    };
    const code = await runFiles(
      sub,
      {
        registry,
        config,
        appDir: dir,
        loaded: { path: appPath, app: parsed, pages: [], sources: {} },
        schemas: [],
        dryRun: false,
      },
      (line) => lines.push(line),
    );
    await registry.closeAll();
    return { code, output: lines.join('\n') };
  };

  // Baseline verify at checkpoint T1 passes cleanly.
  const baseline = await run('verify');
  assert.equal(baseline.code, 0, baseline.output);

  // T2 incident: overwrite doc-1 with mismatched bytes, delete doc-2, and mutate DB.
  const corruptedDoc1 = Buffer.from('t2-overwritten-different-payload');
  s3.objects.set(key1, { bytes: corruptedDoc1, lastModified: twoHoursAgo, type: 'text/plain' });
  s3.objects.delete(key2);

  // Partial restore: DB is restored to T1, but bucket object versions are still incomplete/diverged.
  copyFileSync(backupDbPath, dbPath);

  // 1) Sweep MUST pause when a referenced object is missing from ListObjectsV2, deleting NOTHING (even expired orphans).
  const pausedSweep = await run('sweep');
  assert.equal(pausedSweep.code, 3, pausedSweep.output);
  assert.match(pausedSweep.output, /1 referenced object missing from listing\. Sweep paused\./);
  assert.ok(s3.objects.has(orphanKey), 'paused sweep must not delete expired orphans while listing is incomplete');
  assert.ok(s3.objects.has(key1), 'paused sweep must leave existing objects untouched');

  // 2) Verify flags both the checksum mismatch on doc-1 and the missing object on doc-2.
  const partialVerify = await run('verify');
  assert.equal(partialVerify.code, 3, partialVerify.output);

  // 3) Complete coordinated restore: restore bucket object versions to checkpoint T1.
  s3.objects.clear();
  for (const [k, obj] of bucketCheckpoint) {
    s3.objects.set(k, { bytes: Buffer.from(obj.bytes), lastModified: new Date(obj.lastModified), type: obj.type });
  }

  // 4) Re-run verify: all restored objects match their checkpoint SHA-256 digests.
  const restoredVerify = await run('verify');
  assert.equal(restoredVerify.code, 0, restoredVerify.output);

  // 5) Retry sweep: now succeeds, deletes ONLY the expired unreferenced orphan, and preserves both restored attachments.
  const retriedSweep = await run('sweep');
  assert.equal(retriedSweep.code, 0, retriedSweep.output);
  assert.match(retriedSweep.output, /deleted 1\./);
  assert.equal(s3.objects.has(orphanKey), false, 'expired unreferenced orphan is removed once listing is complete');
  assert.deepEqual(s3.objects.get(key1)?.bytes, v1Doc1);
  assert.deepEqual(s3.objects.get(key2)?.bytes, v1Doc2);
});
