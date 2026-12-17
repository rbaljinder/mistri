/** A signed tenant data export restored into a separately provisioned App.
 * The restore SQL belongs to this App. The archive contains no schema, users or platform grants. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratch } from './support/scratch.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { TENANT_HTTP_HEADERS as headers, type TenantContextReply } from '../packages/mistri/src/shared/tenantContext.js';
import { buildTenantArchive, verifyTenantArchive, type TenantArchive } from '../packages/mistri/src/server/tenant/tenantArchive.js';
import { collectTenantArchive } from '../packages/mistri/src/server/tenant/tenantArchiveCollector.js';
import { TENANT_DIALECTS } from './support/tenantDialects.js';
import { appId, tenantSupportFixture, type SupportFixture } from './support/tenantSupportFixture.js';

const key = 'synthetic-archive-key-for-the-restore-drill';
const tenantId = 'north';
const ownership = {
  dealer: { kind: 'platform' },
  lead: { kind: 'tenant', column: 'tenant_id' },
  attachment: { kind: 'tenant', column: 'tenant_id' },
} as const;
const attachmentSchema = (type: 'BLOB' | 'bytea') => `
  CREATE UNIQUE INDEX lead_in_tenant ON lead(tenant_id, id);
  CREATE TABLE attachment(id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, lead_id TEXT NOT NULL,
    sequence_no BIGINT NOT NULL, data ${type} NOT NULL, FOREIGN KEY(tenant_id, lead_id) REFERENCES lead(tenant_id, id));`;
const bytes = Buffer.from([0, 1, 254, 255]);
const checkpoint = { app: appId, tenantId, ownership, signingSecret: key, exportedAt: '2026-06-01T00:00:00.000Z' };

function compareArchives(dir: string) {
  const source = join(dir, 'original.json'),
    target = join(dir, 'target.json');
  return async (before: TenantArchive, after: TenantArchive, ...flags: string[]) => {
    writeFileSync(source, JSON.stringify(before));
    writeFileSync(target, JSON.stringify(after));
    let report = '';
    const status = await runTenantCommand(['verify-archive', source, '--against', target, '--json', ...flags], (line) => (report += line));
    assert.doesNotMatch(report, /Restored lead|PRIVATE_VALUE|synthetic-archive-key/);
    const result = JSON.parse(report);
    assert.equal(result.ok, status === 0);
    return result;
  };
}
test('offline comparison reports only verified table differences and enforces identity and rotation', async (t) => {
  const compare = compareArchives(scratch(t, 'mistri-compare-').directory);
  const before = await exportNorth();
  const make = (tenant = tenantId, signingSecret?: string) =>
    buildTenantArchive({ app: appId, tenant, signingSecret, tables: [{ name: 'lead', rows: [{ name: 'PRIVATE_VALUE' }] }] });
  const changed = make(tenantId, 'rotated-test-key');
  const flags = ['--sign-key-env', 'MISTRI_TEST_COMPARE_NEW', '--previous-sign-key-env', 'MISTRI_TEST_COMPARE_OLD'];
  process.env.MISTRI_TEST_COMPARE_NEW = 'rotated-test-key';
  process.env.MISTRI_TEST_COMPARE_OLD = key;
  t.after(() => {
    delete process.env.MISTRI_TEST_COMPARE_NEW;
    delete process.env.MISTRI_TEST_COMPARE_OLD;
  });
  const compared = await compare(before, changed, ...flags);
  assert.equal(compared.signatureVerified, true);
  assert.deepEqual(
    compared.differences.map((d: { table: string; change: string }) => [d.table, d.change]),
    [
      ['attachment', 'missing'],
      ['lead', 'changed'],
    ],
  );
  assert.equal((await compare(before, make(), ...flags)).ok, false);
  assert.equal((await compare(before, before, '--expect-app', 'wrong')).ok, false);
  assert.equal((await compare(before, before, '--expect-tenant', 'south')).ok, false);
  assert.equal((await compare(before, make('south'))).ok, false);
  assert.equal((await compare(before, { ...before, files: { ...before.files, lead: 'PRIVATE_VALUE' } })).ok, false);
  assert.equal((await compare(before, before)).signatureVerified, false);
});
async function exportNorth() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE lead(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT, version INTEGER);
      ${attachmentSchema('BLOB')}
      INSERT INTO lead VALUES ('l1','north','Restored lead',7), ('other','south','Private lead',5);
      INSERT INTO attachment VALUES ('other-file','south','other',12,X'1234');`);
    db.prepare("INSERT INTO attachment VALUES ('photo','north','l1',9223372036854775807,?)").run(bytes);
    return await collectTenantArchive({ ...checkpoint, source: { sqlite: db } });
  } finally {
    db.close();
  }
}

async function restore(f: SupportFixture, archive: TenantArchive) {
  const checked = verifyTenantArchive(archive, { signingSecrets: key, requireSignature: true });
  if (!checked.ok) throw new Error(checked.reason);
  assert.equal(archive.manifest.app, appId);
  assert.equal(archive.manifest.tenant, tenantId);
  assert.deepEqual(Object.keys(archive.files).sort(), ['attachment', 'lead']);
  const rows = (table: string) =>
    archive.files[table]
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  await f.rows('BEGIN');
  try {
    for (const row of rows('lead')) {
      assert.equal(row.tenant_id, tenantId);
      await f.rows('INSERT INTO lead(id,tenant_id,name,version) VALUES (?,?,?,?)', [row.id, tenantId, row.name, row.version]);
    }
    for (const row of rows('attachment')) {
      assert.equal(row.tenant_id, tenantId);
      await f.rows('INSERT INTO attachment(id,tenant_id,lead_id,sequence_no,data) VALUES (?,?,?,?,?)', [
        row.id,
        tenantId,
        row.lead_id,
        row.sequence_no,
        Buffer.from(row.data, 'base64'),
      ]);
    }
    await f.rows('COMMIT');
  } catch (error) {
    await f.rows('ROLLBACK');
    throw error;
  }
}

test('required signature verification cannot fall back to a checksum when a key is missing', async () => {
  const archive = await exportNorth();
  assert.equal(verifyTenantArchive(archive).ok, true);
  for (const signingSecrets of [undefined, '', [], ['']]) {
    assert.equal(verifyTenantArchive(archive, { requireSignature: true, signingSecrets }).ok, false);
  }
  assert.equal(verifyTenantArchive(archive, { signingSecrets: [] }).ok, false);
  assert.equal(JSON.parse(archive.files.attachment).sequence_no, '9223372036854775807');
  assert.equal(JSON.parse(archive.files.lead).version, 7);
});

test('SQLite holds one snapshot across tables and leaves a caller transaction open', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE lead(tenant_id TEXT, id INTEGER PRIMARY KEY); INSERT INTO lead VALUES ('north',1)");
    db.function('snapshot_active', () => Number(db.isTransaction));
    db.exec('CREATE VIEW attachment AS SELECT id AS rowid,tenant_id,snapshot_active() AS active FROM lead');
    const options = { ...checkpoint, source: { sqlite: db } };
    const archive = await collectTenantArchive(options);
    assert.equal(JSON.parse(archive.files.attachment).active, 1);
    assert.equal(db.isTransaction, false);
    db.exec("BEGIN; INSERT INTO lead VALUES ('north',2)");
    await assert.rejects(collectTenantArchive({ ...options, maxRows: 1 }), /row.*limit/);
    assert.equal(db.isTransaction, true);
    db.exec('ROLLBACK');
    assert.deepEqual(await collectTenantArchive(options), archive);
  } finally {
    db.close();
  }
});

for (const { dialect, skip } of TENANT_DIALECTS) {
  test(`${dialect}: restore a signed tenant archive with its attachment and read it under fresh grants`, { skip }, async (t) => {
    const archive = JSON.parse(JSON.stringify(await exportNorth())) as TenantArchive;
    assert.doesNotMatch(JSON.stringify(archive), /south|Private lead|other-file/);
    const f = await tenantSupportFixture(t, dialect, {
      setupBusiness: `DELETE FROM lead WHERE tenant_id='north'; ${attachmentSchema(dialect === 'sqlite' ? 'BLOB' : 'bytea')}`,
      manifest: (raw) => {
        Object.assign(raw.resources, { attachment: { owner: 'tenant' } });
      },
      tenantPolicy: {
        ownership,
        resolveMembershipRows: () => ({ lead: true, attachment: true }),
        resolveRows: () => ({ lead: true, attachment: true }),
        resolvePlatformRows: () => ({ dealer: true, lead: true, attachment: true }),
      },
    });
    const altered = { ...archive, files: { ...archive.files, lead: archive.files.lead.replace('Restored', 'Tampered') } };
    await assert.rejects(restore(f, altered), /digest mismatch/);
    // A valid signature cannot guarantee referential integrity. The second insert must unwind the first.
    const orphan = buildTenantArchive({
      app: appId,
      tenant: tenantId,
      signingSecret: key,
      tables: [
        { name: 'lead', rows: [JSON.parse(archive.files.lead)] },
        { name: 'attachment', rows: [{ ...JSON.parse(archive.files.attachment), lead_id: 'missing' }] },
      ],
    });
    await assert.rejects(restore(f, orphan), /foreign key/i);
    assert.deepEqual(await f.rows("SELECT id FROM lead WHERE tenant_id='north'"), []);
    await restore(f, archive);
    const restored = await collectTenantArchive({ ...checkpoint, source: dialect === 'sqlite' ? { path: f.path } : { url: f.url } });
    assert.deepEqual(restored, archive);
    const newer = await collectTenantArchive({
      ...checkpoint,
      exportedAt: '2026-06-02T00:00:00.000Z',
      source: dialect === 'sqlite' ? { path: f.path } : { url: f.url },
    });
    const compare = compareArchives(scratch(t, 'mistri-restored-').directory);
    const compared = await compare(archive, newer, '--expect-app', appId, '--expect-tenant', tenantId);
    assert.deepEqual(compared, { ok: true, signatureVerified: false, differences: [] });
    const [file] = await f.rows(
      'SELECT data FROM attachment JOIN lead ON lead.id=attachment.lead_id AND lead.tenant_id=attachment.tenant_id',
    );
    assert.deepEqual(Buffer.from(file.data as Uint8Array), bytes);
    assert.deepEqual(await f.rows("SELECT name FROM lead WHERE tenant_id='south'"), [{ name: 'South lead' }]);
    if (dialect === 'postgres') {
      await f.rows(`CREATE VIEW snapshot_probe AS SELECT ctid, tenant_id, current_setting('transaction_isolation') AS isolation,
        current_setting('transaction_read_only') AS read_only FROM lead`);
      const probe = await collectTenantArchive({
        ...checkpoint,
        source: { postgres: f.url },
        ownership: { snapshot_probe: ownership.lead },
      });
      const settings = JSON.parse(probe.files.snapshot_probe);
      assert.equal(settings.isolation, 'repeatable read');
      assert.equal(settings.read_only, 'on');
    }
    const { olivia, sam } = f.accounts;
    const north = await f.call(`/api/tenant/context/open?app=${appId}&tenant=north`, {
      body: {},
      headers: { cookie: sam.cookie, [headers.account]: sam.accountId },
    });
    assert.equal(north.status, 200, north.text);
    const memberRead = await f.onLease(sam, north.body as unknown as TenantContextReply, '/api/query', { table: 'lead' });
    assert.equal(memberRead.status, 200, memberRead.text);
    assert.match(memberRead.text, /Restored lead/);
    assert.doesNotMatch(memberRead.text, /South lead/);
    const south = await f.call(`/api/tenant/context/open?app=${appId}&tenant=south`, {
      body: {},
      headers: { cookie: sam.cookie, [headers.account]: sam.accountId },
    });
    assert.equal(south.status, 403, south.text);
    const opened = await f.open(olivia, 'north', 'dealer_staff');
    assert.equal(opened.status, 200, opened.text);
    const lease = opened.body.context as TenantContextReply;
    const read = await f.onLease(olivia, lease, '/api/query', { table: 'lead' }, { realm: 'support', tenant: tenantId });
    assert.equal(read.status, 200, read.text);
    assert.match(read.text, /Restored lead/);
    assert.doesNotMatch(read.text, /South lead/);
    assert.deepEqual(await f.verifyAudit(), { version: 1, sessions: 1, entries: 2, failed: [] });
  });
}
