/** Rehearse quiesced SQLite and PostgreSQL restores with an actual App host and sign-in. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migratePostgresAuthStore, migratePostgresCommandJournal, provisionStores } from '@mistriwork/mistri/maintenance';
import { createTestWorkspace, startTestApp, type TestClient, type TestWorkspace } from '@mistriwork/mistri/testing';
import { PgConnectionManager } from '../packages/engine/src/adapters/postgresPool.js';
import { runtimeTable } from '../packages/engine/src/shared/runtimeTables.js';
import { COMMAND_JOURNAL_TABLES } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { openPostgresWorkflowStore } from '../packages/mistri/src/adapters/workflows/postgresWorkflowStore.js';
import { openSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStore.js';
import type { WorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreContract.js';
import {
  migratePostgresWorkflowStore,
  provisionSqliteWorkflowStore,
} from '../packages/mistri/src/adapters/workflows/workflowStoreSchema.js';
import { defineEvent } from '../packages/mistri/src/server/commands/businessEvents.js';
import { shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { createWorkflowDriver } from '../packages/mistri/src/server/testing/workflows.js';
import { defineWorkflow } from '../packages/mistri/src/server/workflows.js';
import { seed } from './fixtures/databases/loaner-desk/seed.mjs';
import { liveSkip } from './live.js';
import { appSource, createLoanerDeskFixture, PASSWORD } from './loaner-desk-acceptance/fixture.js';
import { signDelivery } from './loaner-desk-acceptance/return-kiosk.js';
import { postgresAuditRows, sqliteAuditRows } from './support/commandTargets.js';
import { LIVE_PG, pgControl } from './support/jobStoreEngines.js';
import { copySqliteToPostgres } from './support/sqliteToPostgres.js';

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

async function workflow(store: WorkflowStore, deliver: () => Promise<void>) {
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

async function checkout(staff: TestClient) {
  const request = {
    command: 'checkoutEquipment',
    commandVersion: 1,
    expectedVersion: 0,
    key: { id: 'camera' },
    idempotencyKey: randomUUID(),
    input: { borrower: 'ada', due_on: new Date(Date.now() + 86400000).toISOString().slice(0, 10) },
  };
  const committed = await staff.request('/api/commands/execute', { method: 'POST', json: request });
  assert.equal(committed.status, 200, await committed.clone().text());
  const { receiptId } = (await committed.json()) as { receiptId: string };
  assert.ok(receiptId);
  return async (restored: TestClient) => {
    const replay = await restored.request('/api/commands/execute', { method: 'POST', json: request });
    assert.equal(replay.status, 200, await replay.clone().text());
    const result = (await replay.json()) as { receiptId: string; replayed: boolean };
    assert.equal(result.receiptId, receiptId);
    assert.equal(result.replayed, true);
  };
}

async function waitForReturn(store: WorkflowStore, loan: number) {
  const first = await workflow(store, async () => assert.fail('unexpected delivery before restore'));
  try {
    await first.driver.emit(checkedOut, { loan: String(loan) }, 'checkout');
    assert.equal((await first.driver.instances())[0].state, 'waiting');
  } finally {
    await first.close();
  }
}

async function resumeReturn(store: WorkflowStore, loan: number, url: string, secret: string) {
  const body = JSON.stringify({ scan: 'restore-scan', loan });
  const deliver = async (timestamp: number) => {
    const response = await fetch(url + '/api/inbound/kioskReturn', {
      method: 'POST',
      body,
      headers: signDelivery(secret, timestamp, body),
    });
    assert.equal(response.status, 204, await response.text());
  };
  const now = Date.now();
  const resumed = await workflow(store, () => deliver(now));
  try {
    assert.equal((await resumed.driver.instances())[0].state, 'waiting');
    for (let attempt = 0; attempt < 2; attempt++) await resumed.driver.emit(scanned, { loan: String(loan) }, 'scan');
    assert.equal((await resumed.driver.instances())[0].state, 'completed');
    assert.equal(resumed.driver.executed('returnEquipment'), 1);
    await deliver(now + 1000);
  } finally {
    await resumed.close();
  }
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
    const replayCheckout = await checkout(primary.staff);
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
    await waitForReturn(openSqliteWorkflowStore(state), loan);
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
    await replayCheckout(staff);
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
    await resumeReturn(openSqliteWorkflowStore(pending), loan, host.url, secret);
    assert.equal(image.prepare(receiptSql).all().length, 2);
    assert.deepEqual(
      image
        .prepare('SELECT status FROM equipment_loan')
        .all()
        .map((row) => row.status),
      ['returned'],
    );
  },
);

/** Two quiesced databases, restored into fresh names with the source databases gone. */
test(
  'restore PostgreSQL Loaner Desk accounts, receipt, attachment and waiting return',
  {
    skip: liveSkip('postgres', LIVE_PG),
    timeout: 180000,
  },
  async (t) => {
    const workspace = await createTestWorkspace();
    const restored = await createTestWorkspace();
    const admin = new PgConnectionManager(LIVE_PG!);
    const databases = new Set<string>();
    async function database() {
      const name = 'desk_' + randomUUID().replaceAll('-', '');
      await admin.withWriteClient((client) => client.query('CREATE DATABASE ' + name));
      databases.add(name);
      const url = new URL(LIVE_PG!);
      url.pathname = '/' + name;
      return url.href;
    }
    async function dropOwnedDatabases() {
      for (const name of databases) {
        await admin.withWriteClient((client) => client.query('DROP DATABASE ' + name + ' WITH (FORCE)'));
        databases.delete(name);
      }
    }
    t.after(async () => {
      try {
        await Promise.all([workspace.close(), restored.close()]);
      } finally {
        try {
          await dropOwnedDatabases();
        } finally {
          await admin.close();
        }
      }
    });
    const secret = randomUUID();
    const authSecret = randomUUID();
    const run = async (workspace: TestWorkspace, business: string, auth: string) => {
      const config = workspace.path('connections.json');
      writeFileSync(
        config,
        JSON.stringify({
          connections: [{ name: 'loaner-desk', url: business, writable: true }],
          auth: { 'loaner-desk': { store: auth } },
        }),
        { mode: 0o600 },
      );
      return startTestApp({
        workspace,
        directory: appSource,
        config,
        args: ['--jobs', join(appSource, 'jobs.ts')],
        environment: {
          // The test client uses manual redirects. Keep every request on one worker.
          MISTRI_WORKERS: '1',
          BETTER_AUTH_SECRET: authSecret,
          KIOSK_CALLBACK_SECRET: secret,
          MISTRI_AUTH_ADMIN_EMAIL: 'admin@example.test',
          MISTRI_AUTH_ADMIN_PASSWORD: PASSWORD,
        },
      });
    };
    const primary = await database();
    const accounts = await database();
    const source = await pgControl(primary);
    workspace.own(() => source.end());
    await copySqliteToPostgres(seed(workspace.path('seed.db')), source);
    await source.query('CREATE TABLE loan_attachment(loan INTEGER PRIMARY KEY REFERENCES equipment_loan(id), bytes bytea NOT NULL)');
    await migratePostgresAuthStore(accounts);
    await migratePostgresCommandJournal(primary);
    await provisionStores({ postgres: primary }, { only: ['integrations'] });
    await migratePostgresWorkflowStore(primary, 'desk');
    const host = await run(workspace, primary, accounts);
    const owner = host.client();
    await owner.signIn('admin@example.test', PASSWORD);
    const email = 'staff@example.test';
    const made = await owner.request('/api/accounts', {
      method: 'POST',
      json: { app: 'loaner-desk', operation: 'create', name: 'Desk Staff', email, roles: ['staff'], password: PASSWORD },
    });
    assert.equal(made.status, 200, await made.clone().text());
    const staff = host.client();
    await staff.signIn(email, PASSWORD);
    const replayCheckout = await checkout(staff);
    await host.close();
    const loan = Number((await source.query('SELECT id FROM equipment_loan')).rows[0].id);
    const bytes = Buffer.from([0, 1, 2, 255, 0]);
    await source.query('INSERT INTO loan_attachment VALUES ($1,$2)', [loan, bytes]);
    const auditSql = 'SELECT * FROM ' + postgresAuditRows + ' a ORDER BY receipt_id, ordinal';
    const audits = (await source.query(auditSql)).rows;
    assert.ok(audits.length);
    const before = new PgConnectionManager(primary);
    try {
      await waitForReturn(await openPostgresWorkflowStore(before, 'desk'), loan);
    } finally {
      await before.close();
    }
    await source.end();

    // Quiesce both writers before the first dump. Never put the password in argv.
    function archive(mode: 'dump' | 'restore', url: string, file: string) {
      const target = new URL(url);
      const env = { ...process.env };
      if (target.password) env.PGPASSWORD = decodeURIComponent(target.password);
      target.password = '';
      const dump = mode === 'dump';
      const tool = dump ? process.env.PG_DUMP || 'pg_dump' : process.env.PG_RESTORE || 'pg_restore';
      const args = dump ? ['--format=custom', '--file', workspace.path(file)] : ['--exit-on-error', '--no-owner', workspace.path(file)];
      execFileSync(tool, ['--no-password', '--dbname', target.href, ...args], { env, timeout: 30000 });
    }
    archive('dump', primary, 'desk.dump');
    archive('dump', accounts, 'auth.dump');
    await dropOwnedDatabases();
    const business = await database();
    const identity = await database();
    archive('restore', business, 'desk.dump');
    archive('restore', identity, 'auth.dump');
    const users = await pgControl(identity);
    try {
      assert.deepEqual((await users.query('SELECT email FROM mistri.auth_user WHERE email = $1', [email])).rows, [{ email }]);
    } finally {
      await users.end();
    }
    const recovered = await run(restored, business, identity);
    const reader = recovered.client();
    await reader.signIn(email, PASSWORD);
    await replayCheckout(reader);
    const image = await pgControl(business);
    workspace.own(() => image.end());
    assert.deepEqual((await image.query(auditSql)).rows, audits);
    assert.deepEqual((await image.query('SELECT bytes FROM loan_attachment WHERE loan=$1', [loan])).rows, [{ bytes }]);
    const after = new PgConnectionManager(business);
    try {
      await resumeReturn(await openPostgresWorkflowStore(after, 'desk'), loan, recovered.url, secret);
      assert.deepEqual((await image.query('SELECT status FROM equipment_loan')).rows, [{ status: 'returned' }]);
      assert.equal((await image.query('SELECT id FROM ' + runtimeTable('postgres', COMMAND_JOURNAL_TABLES.receipt))).rows.length, 2);
    } finally {
      await after.close();
    }
  },
);
