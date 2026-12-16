/** Rehearse a quiesced, multi-file SQLite restore with an actual App host and sign-in. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createTestWorkspace, startTestApp } from '@mistriwork/mistri/testing';
import { COMMAND_JOURNAL_TABLES } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { provisionSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreSchema.js';
import { openSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStore.js';
import { defineEvent } from '../packages/mistri/src/server/commands/businessEvents.js';
import { shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { createWorkflowDriver } from '../packages/mistri/src/server/testing/workflows.js';
import { defineWorkflow } from '../packages/mistri/src/server/workflows.js';
import { sqliteAuditRows } from './support/commandTargets.js';
import { appSource, createLoanerDeskFixture, PASSWORD } from './loaner-desk-acceptance/fixture.js';
import { signDelivery } from './loaner-desk-acceptance/return-kiosk.js';

const checkedOut = defineEvent('desk.checkedOut', shape({ loan: text() }));
const scanned = defineEvent('desk.scanned', shape({ loan: text() }));
const returns = defineWorkflow({
  runAs: 'kiosk',
  start: { event: checkedOut, key: (event) => event.loan },
  listens: [scanned],
  async run(w, start) {
    const scan = await w.waitFor('scan', scanned, { match: (event) => event.loan === start.loan, timeout: '2 days' });
    if (scan) return w.run('return', 'returnEquipment', { target: scan.loan });
  },
});

async function workflow(path: string, deliver: () => Promise<void>) {
  const store = openSqliteWorkflowStore(path);
  const driver = await createWorkflowDriver({
    store,
    workflow: { returns },
    commands: {
      returnEquipment: async () => {
        await deliver();
        return { ok: true };
      },
    },
  });
  return {
    driver,
    async close() {
      await driver.close();
      await store.close();
    },
  };
}

async function copy(source: string, destination: string) {
  mkdirSync(dirname(destination), { recursive: true });
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, destination);
  } finally {
    db.close();
  }
}

test(
  'restore Loaner Desk authentication, receipt, audit, attachment and waiting return at one checkpoint',
  { timeout: 180000 },
  async (t) => {
    const primary = await createLoanerDeskFixture();
    t.after(() => primary.close());
    const recovered = await createTestWorkspace();
    t.after(() => recovered.close());
    const request = {
      command: 'checkoutEquipment',
      commandVersion: 1,
      expectedVersion: 0,
      key: { id: 'camera' },
      idempotencyKey: randomUUID(),
      input: { borrower: 'ada', due_on: new Date(Date.now() + 86400000).toISOString().slice(0, 10) },
    };
    const committed = await primary.staff.request('/api/commands/execute', { method: 'POST', json: request });
    assert.equal(committed.status, 200, await committed.clone().text());
    const { receiptId } = (await committed.json()) as { receiptId: string };
    assert.ok(receiptId);
    const loan = Number(primary.rows('SELECT id FROM equipment_loan')[0].id);
    const receiptSql = `SELECT id FROM "${COMMAND_JOURNAL_TABLES.receipt}" ORDER BY id`;
    const auditSql = `SELECT * FROM ${sqliteAuditRows} ORDER BY receipt_id, ordinal`;
    const audits = primary.rows(auditSql);
    assert.ok(audits.length);
    // Stop the host and the workflow runner before copying any of the stores.
    await primary.host.close();
    const payload = Buffer.from([0, 1, 2, 255, 0]);
    const db = new DatabaseSync(primary.database);
    try {
      db.exec('CREATE TABLE loan_attachment(loan INTEGER PRIMARY KEY REFERENCES equipment_loan(id), bytes BLOB NOT NULL)');
      db.prepare('INSERT INTO loan_attachment VALUES (?,?)').run(loan, payload);
    } finally {
      db.close();
    }
    const state = primary.workspace.path('workflow.db');
    writeFileSync(state, '');
    provisionSqliteWorkflowStore(state);
    const first = await workflow(state, async () => assert.fail('unexpected delivery before restore'));
    try {
      await first.driver.emit(checkedOut, { loan: String(loan) }, 'checkout');
      assert.equal((await first.driver.instances())[0].state, 'waiting');
    } finally {
      await first.close();
    }
    const database = recovered.path('loans.db');
    const auth = 'config/mistri/auth/loaner-desk.db';
    const pending = recovered.path('workflow.db');
    await copy(primary.database, database);
    await copy(primary.workspace.path(auth), recovered.path(auth));
    await copy(state, pending);
    // Remove the original workspace before proving the restored host can run.
    await primary.close();
    for (const path of [database, recovered.path(auth), pending]) {
      const image = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(image.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
        assert.deepEqual(image.prepare('PRAGMA foreign_key_check').all(), []);
      } finally {
        image.close();
      }
    }
    const secret = randomUUID();
    const config = recovered.path('connections.json');
    writeFileSync(config, JSON.stringify({ connections: [{ name: 'loaner-desk', url: database, writable: true }] }));
    const host = await startTestApp({
      workspace: recovered,
      directory: appSource,
      config,
      args: ['--jobs', join(appSource, 'jobs.ts')],
      environment: { KIOSK_CALLBACK_SECRET: secret, MISTRI_AUTH_ADMIN_EMAIL: 'admin@example.test', MISTRI_AUTH_ADMIN_PASSWORD: PASSWORD },
    });
    const staff = host.client();
    await staff.signIn('staff@example.test', PASSWORD);
    const replay = await staff.request('/api/commands/execute', { method: 'POST', json: request });
    assert.equal(replay.status, 200, await replay.clone().text());
    const result = (await replay.json()) as { receiptId: string; replayed: boolean };
    assert.equal(result.receiptId, receiptId);
    assert.equal(result.replayed, true);
    const image = new DatabaseSync(database, { readOnly: true });
    recovered.own(() => image.close());
    assert.deepEqual(
      image
        .prepare(auditSql)
        .all()
        .map((row) => ({ ...row })),
      audits,
    );
    assert.equal(image.prepare(receiptSql).all().length, 1);
    assert.deepEqual(Buffer.from(image.prepare('SELECT bytes FROM loan_attachment WHERE loan=?').get(loan)!.bytes as Uint8Array), payload);
    const body = JSON.stringify({ scan: 'restore-scan', loan });
    const deliver = async (timestamp: number) => {
      const response = await fetch(host.url + '/api/inbound/kioskReturn', {
        method: 'POST',
        body,
        headers: signDelivery(secret, timestamp, body),
      });
      assert.equal(response.status, 204, await response.text());
    };
    const now = Date.now();
    const resumed = await workflow(pending, () => deliver(now));
    try {
      for (let attempt = 0; attempt < 2; attempt++) await resumed.driver.emit(scanned, { loan: String(loan) }, 'scan');
      assert.equal((await resumed.driver.instances())[0].state, 'completed');
      assert.equal(resumed.driver.executed('returnEquipment'), 1);
      await deliver(now + 1000);
      assert.equal(image.prepare(receiptSql).all().length, 2);
      assert.deepEqual(
        image
          .prepare('SELECT status FROM equipment_loan')
          .all()
          .map((row) => row.status),
        ['returned'],
      );
    } finally {
      await resumed.close();
    }
  },
);
