/**
 * Regression suite for Wave D (modularization, `mistri doctor` deployment diagnostics,
 * and slow-query missing-index advisories).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { diagnoseDeployment, runDoctorCommand } from '../packages/mistri/src/server/cli/doctorCommand.js';
import { suggestIndexForSlowSql } from '../packages/mistri/src/server/observe/indexAdvisory.js';
import { Masker } from '../packages/mistri/src/server/observe/mask.js';
import { ObserverStore } from '../packages/mistri/src/server/observe/store.js';

function startMockValkey(policy: string): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('PING')) {
          buf = buf.replace('PING', '');
          socket.write('+PONG\r\n');
        }
        if (buf.includes('maxmemory-policy')) {
          buf = buf.replace('maxmemory-policy', '');
          socket.write(`*2\r\n$16\r\nmaxmemory-policy\r\n$${Buffer.byteLength(policy)}\r\n${policy}\r\n`);
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `redis://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function bufferStream() {
  let text = '';
  return {
    stream: {
      write(chunk: string | Uint8Array): boolean {
        text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
    read: () => text,
  };
}

describe('Wave D2 — mistri doctor deployment diagnostics', () => {
  it('passes a clean default environment and supports JSON CLI output', async () => {
    const report = await diagnoseDeployment({ env: {}, workers: 2, pgMaxConnections: 100 });
    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.ok(report.findings.some((f) => f.id === 'node.version' && f.status === 'ok'));
    assert.ok(report.findings.some((f) => f.id === 'sqlite.native' && f.status === 'ok'));

    const out = bufferStream();
    const err = bufferStream();
    const code = await runDoctorCommand(['--json'], {
      stdout: out.stream,
      stderr: err.stream,
      env: {},
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out.read());
    assert.equal(parsed.ok, true);
  });

  it('flags weak L2 cache secrets, invalid session cache TTLs, oversized PG pools, and PgBouncer wake gaps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-doctor-'));
    try {
      const cfgPath = join(dir, 'mistri.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          connections: {
            primary: {
              url: 'postgres://user:pass@127.0.0.1:5432/app',
              readPool: 20,
              writePool: 10,
              pooler: 'transaction',
            },
            analytics: {
              url: 'postgres://user:pass@127.0.0.1:5432/analytics',
              readPool: 10,
              writePool: 5,
            },
          },
        }),
      );
      const report = await diagnoseDeployment({
        configPath: cfgPath,
        workers: 4,
        pgMaxConnections: 100,
        env: { MISTRI_AUTH_SESSION_CACHE: '999', MISTRI_PG_PREPARED: 'off' },
      });
      assert.equal(report.ok, false);
      assert.equal(report.findings.find((f) => f.id === 'auth.sessionCache')?.status, 'fail');
      assert.equal(report.findings.find((f) => f.id === 'pg.poolSizing')?.status, 'fail');
      assert.equal(report.findings.find((f) => f.id === 'pg.wake.primary')?.status, 'warn');
      assert.equal(report.findings.find((f) => f.id === 'pg.prepared.analytics')?.status, 'warn');

      const cacheReport = await diagnoseDeployment({
        env: { MISTRI_CACHE_URL: 'redis://127.0.0.1:6379', MISTRI_CACHE_KEY: 'too-short' },
      });
      assert.equal(cacheReport.ok, false);
      assert.equal(cacheReport.findings.find((f) => f.id === 'cache.sealing')?.status, 'fail');

      const out = bufferStream();
      const err = bufferStream();
      const badCode = await runDoctorCommand(['--unknown-flag'], {
        stdout: out.stream,
        stderr: err.stream,
      });
      assert.equal(badCode, 2);
      assert.match(err.read(), /unknown argument/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('probes a live Valkey/Redis server when --live is passed and flags noeviction policy', async () => {
    const valkeyNoEvict = await startMockValkey('noeviction');
    const valkeyLru = await startMockValkey('allkeys-lru');
    try {
      const secret = 'x'.repeat(40);
      const warnReport = await diagnoseDeployment({
        live: true,
        env: { MISTRI_CACHE_URL: valkeyNoEvict.url, MISTRI_CACHE_KEY: secret },
      });
      assert.equal(warnReport.findings.find((f) => f.id === 'valkey.evictionPolicy')?.status, 'warn');

      const okReport = await diagnoseDeployment({
        live: true,
        env: { MISTRI_CACHE_URL: valkeyLru.url, MISTRI_CACHE_KEY: secret },
      });
      assert.equal(okReport.findings.find((f) => f.id === 'valkey.live')?.status, 'ok');
    } finally {
      await valkeyNoEvict.close();
      await valkeyLru.close();
    }
  });
});

describe('Wave D3 — slow-query missing-index advisories', () => {
  it('orders composite index columns Equality -> Order -> Range and quotes identifiers', () => {
    const hint = suggestIndexForSlowSql(
      'SELECT id, total FROM public.orders o WHERE o.status = $1 AND o.created_at >= $2 AND o.account_id = $3 ORDER BY o.priority DESC LIMIT 50',
    );
    assert.equal(
      hint,
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_orders_status_account_id_priority_created_at" ON "public"."orders" ("status", "account_id", "priority", "created_at");',
    );
  });

  it('skips non-SELECT statements, internal __mistri_* tables, and trivial single-id lookups', () => {
    assert.equal(suggestIndexForSlowSql('UPDATE orders SET status = $1 WHERE id = $2'), undefined);
    assert.equal(suggestIndexForSlowSql('SELECT * FROM __mistri_sessions WHERE token = $1'), undefined);
    assert.equal(suggestIndexForSlowSql('SELECT * FROM orders WHERE id = $1'), undefined);
    assert.equal(suggestIndexForSlowSql('SELECT * FROM orders'), undefined);
  });

  it('attaches indexHint automatically to slowQueries() output in ObserverStore', () => {
    const store = new ObserverStore(new Masker(), { slowMs: 25 });
    store.addSpan({
      traceId: 'trace-1',
      spanId: 'span-1',
      name: 'db.query',
      kind: 'client',
      remoteParent: false,
      startTime: 1000,
      endTime: 1085,
      attributes: {
        'db.system.name': 'postgresql',
      },
      detail: {
        sql: 'SELECT * FROM invoices WHERE tenant_id = $1 AND status = $2 ORDER BY issued_at DESC LIMIT 20',
      },
      status: { code: 'ok' },
      events: [],
      links: [],
      sampled: true,
    });
    const slow = store.slowQueries();
    assert.equal(slow.statements.length, 1);
    assert.equal(
      slow.statements[0]!.indexHint,
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_invoices_tenant_id_status_issued_at" ON "invoices" ("tenant_id", "status", "issued_at");',
    );
  });
});
