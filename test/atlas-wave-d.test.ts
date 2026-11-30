/**
 * Regression tests for Wave D (Atlas Freight #20 seed realism) and DenAssist bug report
 * items GAPS 599 (`field.reference` / `field.choice` `labelColumn` template error) and
 * GAPS 600 (opt-in `{ api: true }` refusal detail in RFC 9457 API command problems).
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connect } from '../packages/engine/src/adapters/connect.js';
import { seedDatabase } from '../packages/engine/src/server/seed/seed.js';
import { defineCommand } from '../packages/mistri/src/server/commands/businessCommands.js';
import {
  BusinessCommandExecutionError,
  carryErrorOwnership,
  refusalApiDetail,
  refusalReason,
  refuse,
} from '../packages/mistri/src/server/commands/commandErrors.js';
import { commandProblem } from '../packages/mistri/src/server/api/apiCommandResponse.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'mistri-wave-d-'));
after(() => rmSync(tmpDir, { recursive: true, force: true }));

describe('DenAssist GAPS 599: field.reference / field.choice labelColumn error clarity', () => {
  it('names labelColumn and rejects {template} strings with an actionable message', () => {
    assert.throws(
      () =>
        defineCommand({
          source: 'main',
          label: 'Book',
          target: 'appointment',
          read: ['appointment', 'patient'],
          write: ['appointment'],
          input: {
            patient_id: {
              type: 'reference',
              label: 'Patient',
              from: 'patient',
              by: 'id',
              labelColumn: '{first_name} {last_name}',
            },
          },
          handle: async () => {},
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /labelColumn/);
        assert.match(error.message, /single column name/i);
        assert.match(error.message, /template/i);
        return true;
      },
    );

    assert.throws(
      () =>
        defineCommand({
          source: 'main',
          label: 'Book',
          target: 'appointment',
          read: ['appointment', 'provider'],
          write: ['appointment'],
          input: {
            provider_id: {
              type: 'choice',
              label: 'Provider',
              from: 'provider',
              labelColumn: '{first_name} {last_name}',
            },
          },
          handle: async () => {},
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /labelColumn/);
        assert.match(error.message, /single column name/i);
        return true;
      },
    );
  });
});

describe('DenAssist GAPS 600: opt-in RFC 9457 detail for API command refusals', () => {
  it('omits detail by default so internal refusal text never leaks to API callers', () => {
    let caught: unknown;
    try {
      refuse('Provider unavailable at 14:00');
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof BusinessCommandExecutionError);
    assert.equal(refusalApiDetail(caught), undefined);
    const problem = commandProblem(caught.code, caught.outcome, caught.field, caught.key, refusalApiDetail(caught));
    assert.equal('detail' in problem, false);
    assert.equal(problem.title, 'This record is not eligible for this command.');
  });

  it('includes RFC 9457 detail when the handler opts in with { api: true } and preserves it across re-wraps', () => {
    let caught: unknown;
    try {
      refuse('Provider unavailable at 14:00', { api: true });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof BusinessCommandExecutionError);
    const rewrapped = carryErrorOwnership(
      caught,
      new BusinessCommandExecutionError(caught.code, caught.outcome, caught.field, caught.key, caught.reason),
    );
    const detail = refusalApiDetail(rewrapped);
    assert.equal(detail, 'Provider unavailable at 14:00');
    const problem = commandProblem(rewrapped.code, rewrapped.outcome, rewrapped.field, rewrapped.key, detail);
    assert.equal(problem.title, 'This record is not eligible for this command.');
    assert.equal(problem.detail, 'Provider unavailable at 14:00');
    assert.equal(problem.status, 409);
  });

  it('supports msg() refusals with { api: true } once resolved by refusalReason', () => {
    let caught: unknown;
    try {
      refuse({ message: 'booking.full' }, { field: 'slot', api: true });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof BusinessCommandExecutionError);
    const resolved = carryErrorOwnership(
      caught,
      new BusinessCommandExecutionError(
        caught.code,
        caught.outcome,
        caught.field,
        caught.key,
        refusalReason(caught, (ref) => (ref.message === 'booking.full' ? 'That appointment slot is full.' : undefined)),
      ),
    );
    const detail = refusalApiDetail(resolved);
    assert.equal(detail, 'That appointment slot is full.');
    const problem = commandProblem(resolved.code, resolved.outcome, resolved.field, resolved.key, detail);
    assert.equal(problem.status, 422);
    assert.equal(problem.field, 'slot');
    assert.equal(problem.detail, 'That appointment slot is full.');
  });
});

describe('Atlas Wave D (#20): mistri seed realism for statuses, billing, origin/destination, and service levels', () => {
  it('seeds minority void share, balanced payments <= billed invoices, city/state routes, and realistic service levels', async () => {
    const dbPath = join(tmpDir, 'atlas-seed.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE service_level (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        base_rate REAL NOT NULL,
        sla_days INTEGER NOT NULL
      );
      CREATE TABLE shipment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reference TEXT NOT NULL UNIQUE,
        service_level_id INTEGER NOT NULL REFERENCES service_level(id),
        origin TEXT NOT NULL,
        destination TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('booked','in_transit','delivered','cancelled'))
      );
      CREATE TABLE invoice (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shipment_id INTEGER NOT NULL REFERENCES shipment(id),
        amount REAL NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft','open','paid','void'))
      );
      CREATE TABLE payment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id INTEGER NOT NULL REFERENCES invoice(id),
        amount REAL NOT NULL,
        method TEXT NOT NULL CHECK (method IN ('ach','wire','card'))
      );
    `);
    db.close();

    const adapter = connect(dbPath, { schemas: [] });
    try {
      const schema = await adapter.introspect();
      await seedDatabase(adapter, schema, {
        seed: 42,
        rows: 40,
        today: new Date('2026-11-30T12:00:00Z'),
        // Simulate an App config where `invoice` has no declared machine so CHECK(status) drives seeding.
        resources: {
          service_level: {},
          shipment: {},
          invoice: {},
          payment: {},
        },
      });
    } finally {
      await adapter.close();
    }

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // 1. service_level names are realistic tiers, never "Service level N"
      const levels = verify.prepare('SELECT name FROM service_level').all() as Array<{ name: string }>;
      assert.ok(levels.length > 0 && levels.length <= 12, `expected lookup-sized service_level table, got ${levels.length}`);
      for (const row of levels) {
        assert.doesNotMatch(row.name, /^Service level \d+$/i, `placeholder service_level name: ${row.name}`);
      }

      // 2. shipment origin/destination are City, ST strings, never "Shipment N"
      const shipments = verify.prepare('SELECT origin, destination FROM shipment').all() as Array<{
        origin: string;
        destination: string;
      }>;
      assert.ok(shipments.length > 0);
      for (const s of shipments) {
        assert.doesNotMatch(s.origin, /^Shipment \d+$/i, `placeholder origin: ${s.origin}`);
        assert.doesNotMatch(s.destination, /^Shipment \d+$/i, `placeholder destination: ${s.destination}`);
        assert.match(s.origin, /^[A-Za-z ]+, [A-Z]{2}$/, `expected "City, ST" origin, got ${s.origin}`);
        assert.match(s.destination, /^[A-Za-z ]+, [A-Z]{2}$/, `expected "City, ST" destination, got ${s.destination}`);
      }

      // 3. void invoices are a small minority (< 20%, not ~46%)
      const invoices = verify.prepare('SELECT id, amount, status FROM invoice').all() as Array<{
        id: number;
        amount: number;
        status: string;
      }>;
      const voidCount = invoices.filter((i) => i.status === 'void').length;
      const voidRatio = voidCount / invoices.length;
      assert.ok(
        voidRatio < 0.2,
        `expected void invoice share < 20%, got ${(voidRatio * 100).toFixed(1)}% (${voidCount}/${invoices.length})`,
      );

      // 4. payments never target void/draft invoices and total collected <= total billed (and per-invoice <= amount)
      const badPayments = verify
        .prepare(`SELECT p.id, i.status FROM payment p JOIN invoice i ON i.id = p.invoice_id WHERE i.status IN ('void', 'draft')`)
        .all();
      assert.equal(badPayments.length, 0, `found payments attached to void/draft invoices: ${JSON.stringify(badPayments)}`);

      const billed = (
        verify.prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM invoice WHERE status != 'void'`).get() as { total: number }
      ).total;
      const collected = (verify.prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM payment`).get() as { total: number }).total;
      assert.ok(collected > 0, 'expected seeded payments > 0');
      assert.ok(collected <= billed + 0.01, `expected collected (${collected}) <= billed (${billed})`);

      const overpaid = verify
        .prepare(
          `SELECT i.id, i.amount, SUM(p.amount) AS paid FROM invoice i JOIN payment p ON p.invoice_id = i.id GROUP BY i.id HAVING SUM(p.amount) > i.amount + 0.02`,
        )
        .all();
      assert.equal(overpaid.length, 0, `found overpaid invoices: ${JSON.stringify(overpaid)}`);
    } finally {
      verify.close();
    }
  });
});
