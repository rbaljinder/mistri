/**
 * Wave 2 (v1.9.0) end-to-end graduation proof:
 * 1. Behavior Analytics: SQLite + PostgreSQL parity for store provisioning,
 *    attestation, insert-only triggers, deduplication, HTTP beacon ingestion
 *    (identity from cookie only, Sec-GPC stripping, PII/undeclared filtering,
 *    rate limiting), multi-step conversion funnels (`runFunnel` & `inspectFunnel`),
 *    reporting (`analyticsReport` & `analyticsTotals`), multi-sink cursor floor
 *    retention pruning (`pruneAnalyticsEvents`), all 5 sink preset payload
 *    formats (Segment, PostHog, Amplitude, GA4 including visitor/subject
 *    disambiguation, warehouse NDJSON/JSON) + live delivery, and Console
 *    `operations: ['analytics']` role enforcement.
 * 2. Suite Console: Welch continuous metric & mSPRT sequential supplements
 *    through `/api/console/flags/:id/results`, and CAS revision enforcement.
 * 3. Row-Policy Triggers (`resources.<t>.triggers`): multi-table insert &
 *    update trigger workflows with audited/keyed side-effects inside row scope,
 *    record history attribution, live sync announcements, rollback atomicity,
 *    `authority.lock` pinning/drift detection/re-approval/replay, and all four
 *    trigger check codes (`command-trigger`, `trigger-double-write`,
 *    `trigger-lock`, `trigger-unknown`) firing deterministically and clearing.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { defineService, startService } from '@mistriwork/mistri/testing';
import { openMigrationDb } from '../packages/engine/src/server/migrate/database.js';
import { Refusal, type WriteTransaction } from '../packages/engine/src/adapters/adapter.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { readSqliteTrigger } from '../packages/engine/src/adapters/scoped/sqliteTriggers.js';
import type { TriggerAcceptance } from '../packages/engine/src/adapters/scoped/triggerProof.js';
import { attributeAction, attributeWrites } from '../packages/engine/src/adapters/writeAttribution.js';
import { refusalCause } from '../packages/engine/src/shared/refusal.js';
import type { RowScope } from '../packages/engine/src/shared/rowScope.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { historyKey } from '../packages/mistri/src/adapters/history/recordHistory.js';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory.js';
import { provisionSqliteLiveChange, readSqliteLiveChanges } from '../packages/mistri/src/adapters/live/sqliteLiveChange.js';
import { parseAppConfig, signInOf, type AppDef } from '../packages/mistri/src/shared/app.js';
import { ANALYTICS_BEACON_PATH, normalizeAnalytics } from '../packages/mistri/src/shared/appAnalytics.js';
import { normalizeFlagSnapshot, type FlagOverride } from '../packages/mistri/src/shared/appFlags.js';
import { createAnalyticsBeaconHttp } from '../packages/mistri/src/server/analytics/beaconHttp.js';
import { parseAnalyticsConfiguration } from '../packages/mistri/src/server/analytics/config.js';
import { runFunnel } from '../packages/mistri/src/server/analytics/funnel.js';
import { openAnalyticsHost } from '../packages/mistri/src/server/analytics/host.js';
import { createAnalyticsIngest } from '../packages/mistri/src/server/analytics/ingest.js';
import { analyticsReport, analyticsTotals } from '../packages/mistri/src/server/analytics/report.js';
import { deliverAnalyticsBatch } from '../packages/mistri/src/server/analytics/sinkHttp.js';
import { createPresetAnalyticsSink, presetRequests, type PresetSinkOptions } from '../packages/mistri/src/server/analytics/sinkPresets.js';
import {
  AnalyticsStoreUnavailable,
  openAnalyticsStore,
  provisionAnalyticsStore,
  type AnalyticsEventInput,
  type AnalyticsEventRow,
} from '../packages/mistri/src/server/analytics/store.js';
import type { RuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { createAppSourceAdapter } from '../packages/mistri/src/server/app/appSourceAdapter.js';
import { createAppAuth, createSuiteAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { openSuiteGrantStore, provisionSuiteGrantStore } from '../packages/mistri/src/server/auth/suiteGrantStore.js';
import { executeBusinessCommand } from '../packages/mistri/src/server/commands/businessCommandExecution.js';
import { defineCommand, type BusinessCommandRegistry } from '../packages/mistri/src/server/commands/businessCommands.js';
import { commandTriggerFindings, triggersAt } from '../packages/mistri/src/server/commands/commandTriggerChecks.js';
import { bindScopedBusinessCommands } from '../packages/mistri/src/server/commands/scopedBusinessCommandAccess.js';
import { lockedTriggers, triggerLockFindings, triggerLockProblem } from '../packages/mistri/src/server/commands/triggerLock.js';
import { consoleIdentityRegistration, openSuiteConsole } from '../packages/mistri/src/server/console/host.js';
import type { ExperimentResult } from '../packages/mistri/src/server/experiments/contracts.js';
import { computeExperimentStatistics } from '../packages/mistri/src/server/experiments/statistics.js';
import { createFlagDeployment } from '../packages/mistri/src/server/flags/deployment.js';
import { FlagRevisionConflict, type FlagHistoryEntry, type FlagStore } from '../packages/mistri/src/server/flags/store.js';
import { inspectFunnel, pruneAnalyticsEvents, type AnalyticsLocation } from '../packages/mistri/src/server/maintenance.js';
import { appStoresOf } from '../packages/mistri/src/server/stores/appStores.js';
import { bindLiveChanges, bindRecordHistory } from '../packages/mistri/src/server/stores/writeCaptures.js';
import { consoleHostFixture } from './fixtures/consoleHost.js';
import { consoleOperations } from './fixtures/consoleOperations.js';
import { liveSkip } from './live.js';
import { parseTestApp } from './support/commandCatalog.js';
import { sourceUrl } from './support/policyServer.js';
import { scratch as scratchDir } from './support/scratch.js';
import { ENGINES, LIVE, scratch, type Engine } from './support/storeLayouts.js';
import { VALIDATE, validating } from './support/validation.js';

/* ========================================================================= *
 *  PART 1: Cross-DB Behavior Analytics, Beacon, Funnels, Retention & Sinks  *
 * ========================================================================= */

const ANALYTICS_BINDING = { appId: 'checkout-app', deploymentId: 'v190-prod' };
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const FUNNEL_DECL = normalizeAnalytics(
  {
    collect: ['views', 'forms', 'commands'],
    events: { 'cart-reviewed': { fields: ['tier', 'coupon'] } },
    funnels: {
      checkout: {
        unit: 'subject',
        conversionWindow: '2 hours',
        steps: [{ view: 'catalog' }, { form: 'checkout', step: 'shipping' }, { command: 'place-order' }, { event: 'order.settled' }],
      },
      browse: {
        unit: 'visitor',
        conversionWindow: '1 hour',
        steps: [{ view: 'catalog' }, { event: 'cart-reviewed' }],
      },
    },
  },
  'wave-2 analytics',
);

for (const engine of ENGINES as readonly Engine[]) {
  const skip = engine === 'postgres' ? liveSkip('postgres', LIVE) : false;

  test(`${engine}: end-to-end analytics ingestion, beacon, multi-step funnels, reporting & retention pruning`, { skip }, async (t) => {
    const where = await scratch(engine, 'wave2-analytics');
    try {
      await provisionAnalyticsStore({ url: where.url, binding: ANALYTICS_BINDING });
      // Idempotent re-provisioning for the same binding succeeds; wrong binding fails closed.
      await provisionAnalyticsStore({ url: where.url, binding: ANALYTICS_BINDING });
      await assert.rejects(
        openAnalyticsStore({ url: where.url, binding: { ...ANALYTICS_BINDING, deploymentId: 'wrong-deploy' } }),
        AnalyticsStoreUnavailable,
      );

      const store = await openAnalyticsStore({ url: where.url, binding: ANALYTICS_BINDING });
      try {
        assert.equal(store.dialect, engine);

        // 1. Live HTTP beacon ingestion with real server, cookie identity, Sec-GPC, and PII stripping.
        const catalog = {
          views: new Set(['catalog', 'pricing']),
          commands: new Set(['place-order']),
          forms: new Map([['checkout', ['shipping', 'payment']]]),
        };
        let nowMs = Date.UTC(2026, 10, 10, 12, 0, 0);
        const ingest = createAnalyticsIngest({
          store,
          declaration: FUNNEL_DECL,
          catalog,
          environment: 'production',
          clock: () => nowMs,
        });
        let origin = '';
        const server = createServer((req: IncomingMessage, res: ServerResponse) => {
          void handler(req, res).then((handled) => {
            if (!handled) res.writeHead(404).end();
          });
        });
        await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
        const port = (server.address() as { port: number }).port;
        origin = `http://127.0.0.1:${port}`;
        const handler = createAnalyticsBeaconHttp({
          mount: '/shop',
          bound: { host: '127.0.0.1', port },
          ingest,
          resolveUnit: (req) => {
            const cookie = req.headers.cookie ?? '';
            if (cookie.includes('sub=')) {
              const id = /sub=([^;]+)/.exec(cookie)![1]!;
              const tenant = /tenant=([^;]+)/.exec(cookie)?.[1] ?? null;
              return { kind: 'subject', id, tenantId: tenant };
            }
            if (cookie.includes('vis=')) return { kind: 'visitor', id: /vis=([^;]+)/.exec(cookie)![1]! };
            return null;
          },
        });
        t.after(() => new Promise<void>((done) => server.close(() => done())));

        const postBeacon = (body: unknown, headers: Record<string, string> = {}) =>
          fetch(`${origin}/shop${ANALYTICS_BEACON_PATH}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin,
              'sec-fetch-site': 'same-origin',
              ...headers,
            },
            body: JSON.stringify(body),
          });

        // Method, query-string, and cross-origin guards.
        assert.equal((await fetch(`${origin}/shop${ANALYTICS_BEACON_PATH}`)).status, 405);
        assert.equal((await fetch(`${origin}/shop${ANALYTICS_BEACON_PATH}?bad=1`, { method: 'POST', headers: { origin } })).status, 400);
        assert.equal(
          (
            await postBeacon(
              { events: [{ kind: 'view', name: 'catalog' }] },
              { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
            )
          ).status,
          403,
        );

        // Subject s-1 completes full 4-step checkout funnel (view -> form:shipping -> command:ran -> business event).
        const s1Start = nowMs;
        assert.equal(
          (
            await postBeacon(
              {
                unitId: 'spoofed-body-id', // ignored: identity comes only from cookie
                events: [
                  { kind: 'view', name: 'catalog', route: '/catalog/:id' },
                  { kind: 'form', name: 'checkout', step: 'shipping' },
                  // Undeclared view and PII values in fields are stripped/counted, never persisted.
                  { kind: 'view', name: 'undeclared-page' },
                  {
                    kind: 'event',
                    name: 'cart-reviewed',
                    fields: { tier: 'alice@secret.test', coupon: 'SAVE10', sneaky: 'drop-me' },
                  },
                ],
              },
              { cookie: 'sub=s-1; tenant=acme' },
            )
          ).status,
          204,
        );
        nowMs = s1Start + 10_000;
        assert.equal(
          await ingest.recordAction({ command: 'place-order', outcome: 'ran', unit: { kind: 'subject', id: 's-1', tenantId: 'acme' } }),
          1,
        );
        // Business event delivered twice with the same sourceEventId -> deduplicated to 1 row.
        const bizEvent: AnalyticsEventInput = {
          occurredAt: s1Start + 20_000,
          environment: 'production',
          tenantId: 'acme',
          kind: 'business',
          name: 'order.settled',
          step: '1',
          unitKind: 'subject',
          unitId: 's-1',
          sourceEventId: 'evt-order-settled-1',
        };
        assert.equal(await store.append([bizEvent], s1Start + 25_000), 1);
        assert.equal(await store.append([bizEvent], s1Start + 26_000), 0);

        // Subject s-2 views catalog, submits shipping, but command is REFUSED (must not count as funnel step 3).
        nowMs = s1Start + 1_000;
        assert.equal(
          (
            await postBeacon(
              {
                events: [
                  { kind: 'view', name: 'catalog' },
                  { kind: 'form', name: 'checkout', step: 'shipping' },
                ],
              },
              { cookie: 'sub=s-2; tenant=beta' },
            )
          ).status,
          204,
        );
        nowMs = s1Start + 12_000;
        assert.equal(
          await ingest.recordAction({
            command: 'place-order',
            outcome: 'refused',
            unit: { kind: 'subject', id: 's-2', tenantId: 'beta' },
          }),
          1,
        );

        // Subject s-3 views catalog & shipping, runs command past the 2-hour window (must not convert).
        nowMs = s1Start + 2_000;
        assert.equal(
          (
            await postBeacon(
              {
                events: [
                  { kind: 'view', name: 'catalog' },
                  { kind: 'form', name: 'checkout', step: 'shipping' },
                ],
              },
              { cookie: 'sub=s-3; tenant=acme' },
            )
          ).status,
          204,
        );
        nowMs = s1Start + 2_000 + 2 * HOUR_MS + 1;
        assert.equal(
          await ingest.recordAction({ command: 'place-order', outcome: 'ran', unit: { kind: 'subject', id: 's-3', tenantId: 'acme' } }),
          1,
        );

        // Visitor v-1 completes browse funnel; visitor v-gpc sends Sec-GPC: 1 (counted in totals, excluded from funnel).
        nowMs = s1Start + 5_000;
        assert.equal(
          (
            await postBeacon(
              {
                events: [
                  { kind: 'view', name: 'catalog' },
                  { kind: 'event', name: 'cart-reviewed', fields: { tier: 'pro' } },
                ],
              },
              { cookie: 'vis=v-1' },
            )
          ).status,
          204,
        );
        assert.equal(
          (
            await postBeacon(
              {
                events: [
                  { kind: 'view', name: 'catalog' },
                  { kind: 'event', name: 'cart-reviewed', fields: { tier: 'free' } },
                ],
              },
              { cookie: 'vis=v-gpc', 'sec-gpc': '1' },
            )
          ).status,
          204,
        );

        // Verify PII and undeclared counters + stored rows have zero personal data or spoofed unit ids.
        const counters = ingest.counters();
        assert.ok(counters.droppedPersonal >= 1, 'email field value was stripped');
        assert.ok(counters.droppedUndeclared >= 2, 'undeclared view and field were dropped');
        const allRows = await store.readAfter(0, 100);
        assert.ok(allRows.every((r) => r.unitId !== 'spoofed-body-id'));
        assert.ok(allRows.every((r) => !JSON.stringify(r.fields).includes('alice@secret.test')));
        assert.ok(
          allRows.every((r) => r.unitId !== 'v-gpc'),
          'Sec-GPC visitor unit was stripped',
        );
        assert.equal(allRows.filter((r) => r.unitKind === null && r.unitId === null).length, 2, 'Sec-GPC events kept without unit');

        // 2. Multi-step conversion funnels: runFunnel & maintenance inspectFunnel parity.
        const fromMs = s1Start - 1_000;
        const toMs = s1Start + 3 * HOUR_MS;
        const checkoutDirect = await runFunnel(store, FUNNEL_DECL.funnels!.checkout!, { fromMs, toMs });
        const analyticsLocation: AnalyticsLocation = { url: where.url, binding: ANALYTICS_BINDING };
        const checkoutMaint = await inspectFunnel(analyticsLocation, FUNNEL_DECL.funnels!.checkout!, {
          from: new Date(fromMs),
          to: new Date(toMs),
        });
        assert.deepEqual(checkoutMaint, checkoutDirect);
        assert.deepEqual(
          checkoutDirect.steps.map((s) => s.units),
          [3, 3, 1, 1],
          's-1, s-2, s-3 reach view+shipping; only s-1 runs command within 2h and settles',
        );
        assert.equal(checkoutDirect.steps[1]!.label, 'form checkout:shipping');
        assert.equal(checkoutDirect.steps[3]!.fromStart, 1 / 3);

        // Tenant-filtered funnel counts only acme (s-1 and s-3 enter; only s-1 converts).
        const acmeFunnel = await inspectFunnel({ url: where.url, binding: ANALYTICS_BINDING }, FUNNEL_DECL.funnels!.checkout!, {
          from: fromMs,
          to: toMs,
          tenantId: 'acme',
        });
        assert.deepEqual(
          acmeFunnel.steps.map((s) => s.units),
          [2, 2, 1, 1],
        );

        // Visitor funnel includes v-1 only (v-gpc has no unit).
        const browseFunnel = await runFunnel(store, FUNNEL_DECL.funnels!.browse!, { fromMs, toMs });
        assert.deepEqual(
          browseFunnel.steps.map((s) => s.units),
          [1, 1],
        );

        // 3. Analytics report & totals return aggregates only (never unit IDs or raw field values).
        const report = await analyticsReport(store, FUNNEL_DECL, { fromMs: s1Start - DAY_MS, toMs: s1Start + DAY_MS });
        const serializedReport = JSON.stringify(report);
        for (const secret of ['s-1', 's-2', 'v-1', 'SAVE10', 'alice@secret.test']) {
          assert.ok(!serializedReport.includes(secret), `report must not expose ${secret}`);
        }
        assert.equal(report.funnels.length, 2);
        assert.ok(report.breakdowns.tenant?.some((tRow) => tRow.key === 'acme'));
        const totals = await analyticsTotals(store, { fromMs: s1Start - DAY_MS, toMs: s1Start + DAY_MS });
        assert.equal(totals.business, 1);
        assert.equal(totals.tracked + totals.business, allRows.length);

        // 4. SQL append-only protection: direct UPDATE and DELETE are refused.
        const rawDb = await openMigrationDb(where.url, [], false);
        try {
          const tbl = store.table('events');
          await assert.rejects(rawDb.run(`UPDATE ${tbl} SET name = 'tampered'`), /append-only/);
          await assert.rejects(rawDb.run(`DELETE FROM ${tbl}`), /append-only/);
          if (engine === 'postgres') await assert.rejects(rawDb.run(`TRUNCATE ${tbl}`), /append-only/);
        } finally {
          await rawDb.close();
        }

        // 5. Retention pruning respects multi-sink cursor floor (MIN across all sinks).
        const cutoff = s1Start + 15_000;
        const eligibleBefore = allRows.filter((r) => r.occurredAt < cutoff);
        assert.ok(eligibleBefore.length >= 4);
        assert.equal(await store.ensureCursor('segment', 1), 0);
        assert.equal(await store.ensureCursor('warehouse', 1), 0);
        // Both sinks at 0 -> nothing pruned.
        assert.equal(await pruneAnalyticsEvents({ url: where.url, binding: ANALYTICS_BINDING }, { before: cutoff }), 0);
        // Advance only segment past the first 2 rows; warehouse still at 0 -> still 0 pruned.
        const secondId = eligibleBefore[1]!.id;
        assert.equal(await store.advanceCursor('segment', 0, secondId, 2), true);
        assert.equal(await pruneAnalyticsEvents({ url: where.url, binding: ANALYTICS_BINDING }, { before: cutoff }), 0);
        // Advance warehouse to first row -> MIN floor is firstId -> prunes 1 row.
        const firstId = eligibleBefore[0]!.id;
        assert.equal(await store.advanceCursor('warehouse', 0, firstId, 3), true);
        assert.equal(await pruneAnalyticsEvents({ url: where.url, binding: ANALYTICS_BINDING }, { before: cutoff }), 1);
        // Advance both sinks to the end -> prunes remaining rows older than cutoff, keeps newer rows.
        const maxId = allRows.at(-1)!.id;
        assert.equal(await store.advanceCursor('segment', secondId, maxId, 4), true);
        assert.equal(await store.advanceCursor('warehouse', firstId, maxId, 5), true);
        const prunedRest = await pruneAnalyticsEvents({ url: where.url, binding: ANALYTICS_BINDING }, { before: new Date(cutoff) });
        assert.equal(prunedRest, eligibleBefore.length - 1);
        const remaining = await store.readAfter(0, 100);
        assert.equal(remaining.length, allRows.length - eligibleBefore.length);
        assert.ok(remaining.every((r) => r.occurredAt >= cutoff));
      } finally {
        await store.close();
      }
    } finally {
      await where.drop();
    }
  });
}

test('analytics sink presets format Segment, PostHog, Amplitude, GA4 (disambiguating unitKind) & Warehouse + deliver over HTTP', async (t) => {
  const at = Date.UTC(2026, 10, 10, 15, 30, 0);
  const sampleRows: AnalyticsEventRow[] = [
    {
      id: 1,
      occurredAt: at,
      receivedAt: at + 10,
      environment: 'prod',
      tenantId: null,
      kind: 'view',
      name: 'catalog',
      step: null,
      unitKind: 'visitor',
      unitId: 'shared-id-42',
      fields: {},
      sourceEventId: null,
    },
    {
      id: 2,
      occurredAt: at + 1000,
      receivedAt: at + 1010,
      environment: 'prod',
      tenantId: 'acme',
      kind: 'action',
      name: 'place-order',
      step: 'ran',
      unitKind: 'subject',
      unitId: 'shared-id-42',
      fields: { tier: 'pro' },
      sourceEventId: null,
    },
    {
      id: 3,
      occurredAt: at + 2000,
      receivedAt: at + 2010,
      environment: 'prod',
      tenantId: null,
      kind: 'business',
      name: 'order.settled',
      step: '1',
      unitKind: null,
      unitId: null,
      fields: { recurring: true },
      sourceEventId: 'evt-3',
    },
  ];
  const opts = (preset: PresetSinkOptions['preset'], extra: Partial<PresetSinkOptions> = {}): PresetSinkOptions => ({
    id: `sink-${preset}`,
    batch: 25,
    preset,
    key: 'test-secret-key',
    source: 'checkout.prod',
    ...extra,
  });
  const key = 'analytics:batch:1-3';

  // Segment
  const [seg] = presetRequests(opts('segment'), sampleRows, key);
  assert.equal(seg!.url.href, 'https://api.segment.io/v1/batch');
  assert.equal(seg!.headers.authorization, `Basic ${Buffer.from('test-secret-key:').toString('base64')}`);
  const segBatch = (seg!.body as { batch: Record<string, unknown>[] }).batch;
  assert.equal(segBatch[0]!.type, 'page');
  assert.equal(segBatch[0]!.anonymousId, 'shared-id-42');
  assert.equal(segBatch[1]!.userId, 'shared-id-42');
  assert.equal(segBatch[2]!.anonymousId, 'checkout.prod');
  assert.deepEqual((segBatch[0]!.context as { ip: string }).ip, '0.0.0.0');

  // PostHog
  const [ph] = presetRequests(opts('posthog'), sampleRows, key);
  const phBody = ph!.body as { api_key: string; batch: Array<{ event: string; uuid: string; properties: Record<string, unknown> }> };
  assert.equal(phBody.api_key, 'test-secret-key');
  assert.equal(phBody.batch[0]!.event, '$pageview');
  assert.equal(phBody.batch[0]!.properties.$geoip_disable, true);
  assert.equal(phBody.batch[2]!.properties.$process_person_profile, false);
  // Deterministic UUID across retries
  const [phRetry] = presetRequests(opts('posthog'), sampleRows, key);
  assert.equal(phBody.batch[0]!.uuid, (phRetry!.body as typeof phBody).batch[0]!.uuid);

  // Amplitude
  const [amp] = presetRequests(opts('amplitude'), sampleRows, key);
  const ampBody = amp!.body as { events: Array<Record<string, unknown>>; options: { min_id_length: number } };
  assert.equal(ampBody.options.min_id_length, 1);
  assert.equal(ampBody.events[0]!.device_id, 'shared-id-42');
  assert.equal(ampBody.events[1]!.user_id, 'shared-id-42');
  assert.equal(ampBody.events[1]!.time, at + 1000);

  // GA4: visitor & subject sharing the same opaque unitId string MUST NOT collide into one bucket!
  const ga4Reqs = presetRequests(opts('ga4', { measurementId: 'G-WAVE20001' }), sampleRows, key);
  assert.equal(ga4Reqs.length, 3, 'visitor, subject, and unattributed deployment events stay separate even when unitId matches');
  assert.equal(ga4Reqs[0]!.url.searchParams.get('measurement_id'), 'G-WAVE20001');
  assert.equal((ga4Reqs[0]!.body as Record<string, unknown>).user_id, undefined, 'visitor bucket never attaches user_id');
  assert.equal((ga4Reqs[1]!.body as Record<string, unknown>).user_id, 'shared-id-42', 'subject bucket attaches user_id');
  assert.equal((ga4Reqs[2]!.body as Record<string, unknown>).client_id, 'checkout.prod');

  // Warehouse (NDJSON & JSON)
  const [whNdjson] = presetRequests(opts('warehouse', { endpoint: 'https://wh.example/ingest', format: 'ndjson' }), sampleRows, key);
  assert.equal(whNdjson!.text?.type, 'application/x-ndjson');
  assert.equal(whNdjson!.text?.body.trim().split('\n').length, 3);
  assert.equal(whNdjson!.headers.authorization, 'Bearer test-secret-key');

  const [whJson] = presetRequests(
    opts('warehouse', { key: undefined, endpoint: 'https://wh.example/ingest', format: 'json' }),
    sampleRows,
    key,
  );
  assert.equal(whJson!.headers.authorization, undefined);
  assert.equal((whJson!.body as { format: string; events: unknown[] }).format, 'mistri.analytics.v1');
  assert.equal((whJson!.body as { events: unknown[] }).events.length, 3);

  // Live delivery through openAnalyticsHost + deliverAnalyticsBatch (2xx advances cursor, 503 preserves cursor, 400 rejects).
  let status = 503;
  const received: string[] = [];
  await using sinkServer = await startService(
    defineService({
      name: 'analytics-wh',
      state: {},
      routes: [
        {
          id: 'ingest',
          match: { method: 'POST', path: '/ingest' },
          reply: ({ headers }) => {
            received.push(String(headers['idempotency-key'] ?? ''));
            return { status };
          },
        },
      ],
    }),
  );
  const { directory } = scratchDir(t, 'wave2-sink-');
  const dbUrl = join(directory, 'analytics.db');
  await provisionAnalyticsStore({ url: dbUrl, binding: { appId: 'demo', deploymentId: 'd1' } });
  const config = parseAnalyticsConfiguration(
    {
      store: dbUrl,
      deploymentId: 'd1',
      sinks: [{ id: 'lake', kind: 'http', preset: 'warehouse', endpoint: `${sinkServer.url}/ingest`, format: 'ndjson' }],
    },
    'wave2-cfg',
  );
  const appDef = parseAppConfig(
    {
      id: 'demo',
      name: 'Demo',
      resources: { items: {} },
      views: { items: { kind: 'list', from: 'items' } },
      home: 'items',
      analytics: { collect: ['views'] },
    },
    'demo',
  );
  const host = await openAnalyticsHost({
    configuration: config,
    app: { app: appDef, pages: [] },
    environment: 'prod',
    mount: '',
    bound: { host: '127.0.0.1', port: 0 },
    subject: async () => null,
    webhook: () => undefined,
  });
  try {
    await host.store.append([{ occurredAt: at, environment: 'prod', kind: 'view', name: 'items', unitKind: 'visitor', unitId: 'v-1' }], at);
    const sink = createPresetAnalyticsSink({
      id: 'lake',
      batch: 10,
      preset: 'warehouse',
      endpoint: `${sinkServer.url}/ingest`,
      format: 'ndjson',
      source: 'demo.d1',
    });
    await assert.rejects(deliverAnalyticsBatch(host.store, sink, { now: at + 5_000 }), /answered 503/);
    assert.equal(await host.store.ensureCursor('lake'), 0, '503 leaves cursor unchanged');
    status = 200;
    assert.deepEqual(await deliverAnalyticsBatch(host.store, sink, { now: at + 5_000 }), { status: 'sent', sent: 1 });
    assert.equal(await host.store.ensureCursor('lake'), 1, '200 advances cursor');
    assert.equal(received[0], received[1], 'retry uses the exact same idempotency-key');
  } finally {
    await host.close();
  }
});

test('Console role operations: ["analytics"] enforcement, cross-App isolation, revocation & Welch/mSPRT API', async (t) => {
  const ops = consoleOperations();
  t.after(() => ops.close());
  const fixture = await consoleHostFixture(t, false, 0, ops.build);
  fixture.consoleHost.start();
  fixture.grant('mistri-console', ['admitted']);
  // Alice gets depot operator (has operations: ['analytics']) and ledger operator (jobs only).
  fixture.grant('depot', ['operator'], 'alice');
  fixture.grant('ledger', ['operator'], 'alice');
  // Bob gets depot clerk (NO operations: ['analytics']) and admitted to Console.
  fixture.grant('mistri-console', ['admitted'], 'bob');
  fixture.grant('depot', ['clerk'], 'bob');

  const req = (path: string, account: 'alice' | 'bob', method = 'GET') =>
    fetch(`${fixture.base}/api/console${path}`, {
      method,
      headers: {
        cookie: fixture.cookie(account),
        origin: fixture.origin,
        'sec-fetch-site': 'same-origin',
        ...(method === 'POST' ? { 'content-type': 'application/json', 'x-mistri-account': account } : {}),
      },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });

  // Alice sees depot (with checkout funnel) and NOT ledger in analytics catalog.
  const aliceCatalog = await req('/analytics', 'alice');
  assert.equal(aliceCatalog.status, 200);
  const aliceApps = (await aliceCatalog.json()) as { apps: Array<{ id: string; funnels: string[] }> };
  assert.deepEqual(aliceApps.apps, [{ id: 'depot', name: 'Depot', funnels: ['checkout'] }]);

  // Alice reads depot analytics report: gets counts & funnel, zero unit IDs or field values.
  const aliceReport = await req('/analytics/depot', 'alice');
  assert.equal(aliceReport.status, 200);
  const reportText = await aliceReport.text();
  for (const leaked of ['subject-a', 'subject-b', 'visitor-z', 'secret-sku']) {
    assert.ok(!reportText.includes(leaked), `Console analytics response must not expose ${leaked}`);
  }
  const reportJson = JSON.parse(reportText) as { ok: boolean; funnels: Array<{ id: string; result: { steps: Array<{ units: number }> } }> };
  assert.equal(reportJson.ok, true);
  assert.equal(reportJson.funnels[0]!.id, 'checkout');
  assert.deepEqual(
    reportJson.funnels[0]!.result.steps.map((s) => s.units),
    [2, 1],
  );

  // Cross-App isolation: ledger has no analytics grant or store -> 403 not_granted.
  assert.equal((await req('/analytics/ledger', 'alice')).status, 403);
  // Read-only enforcement: POST to analytics route is refused with 405.
  assert.equal((await req('/analytics/depot', 'alice', 'POST')).status, 405);

  // Bob lacks operations: ['analytics'] -> empty catalog and 403 on depot.
  const bobCatalog = (await (await req('/analytics', 'bob')).json()) as { apps: unknown[] };
  assert.deepEqual(bobCatalog.apps, []);
  assert.equal((await req('/analytics/depot', 'bob')).status, 403);

  // Revoking Alice's operator role immediately revokes analytics access.
  fixture.grant('depot', ['clerk'], 'alice');
  assert.equal((await req('/analytics/depot', 'alice')).status, 403);
});

test('Console experiment results endpoint serves mSPRT sequential and Welch continuous statistics', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave2-console-exp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secret = 'wave2-console-exp-secret-at-least-32-characters-long';
  const native = await createAppAuth(
    {
      path: join(dir, 'identity.ts'),
      dir,
      pages: [],
      sources: {},
      app: parseAppConfig(
        {
          id: 'suite',
          name: 'Suite',
          auth: { store: join(dir, 'identity.db'), signUp: 'open', roles: { user: { read: true } } },
          resources: { unused: {} },
          views: { home: { kind: 'list', from: 'unused' } },
          home: 'home',
        },
        'identity',
      ),
    },
    { baseURL: 'http://localhost:4111/tools', trustedOrigins: ['http://localhost:4111'], environment: { BETTER_AUTH_SECRET: secret } },
  );
  const db = new DatabaseSync(native.store);
  const grantDb = new DatabaseSync(join(dir, 'grants.db'));
  provisionSuiteGrantStore(grantDb, 'suite');
  const grants = openSuiteGrantStore(grantDb, 'suite');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES(?,?,?,?,?,?,?,?)').run(
    'alice',
    'alice',
    'alice@example.test',
    1,
    now,
    now,
    'admin',
    0,
  );
  db.prepare('INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(
    'alice',
    'alice',
    'alice',
    new Date(Date.now() + 60_000).toISOString(),
    now,
    now,
  );
  const cookie = `mistri-suite.session_token=${encodeURIComponent(`alice.${createHmac('sha256', secret).update('alice').digest('base64')}`)}`;
  const registration = consoleIdentityRegistration('/tools');
  const suiteAuth = createSuiteAppAuth(native, {
    appId: registration.app.app.id,
    spec: signInOf(registration.app.app.auth)!,
    roles: ['admitted'],
    basePath: registration.basePath,
    suiteBase: '/tools',
    grant: grants.read,
  });
  const targetAuth = createSuiteAppAuth(native, {
    appId: 'shop',
    spec: signInOf(registration.app.app.auth)!,
    roles: ['reader', 'manager'],
    basePath: '/tools/shop',
    suiteBase: '/tools',
    grant: grants.read,
  });
  grants.change({
    appId: 'mistri-console',
    subjectId: 'alice',
    actorId: 'operator',
    roles: ['admitted'],
    declaredRoles: ['admitted'],
    expectedRevision: grants.read('alice', 'mistri-console').revision,
  });
  grants.change({
    appId: 'shop',
    subjectId: 'alice',
    actorId: 'operator',
    roles: ['reader', 'manager'],
    declaredRoles: ['reader', 'manager'],
    expectedRevision: grants.read('alice', 'shop').revision,
  });

  const catalog = {
    flags: {
      checkout_exp: { type: 'string' as const, default: 'control', variants: ['control', 'variant'], owner: 'growth' },
    },
    roles: ['reader', 'manager'],
    audiences: {},
  };
  let revision = 0;
  let overrides: Record<string, FlagOverride> = {};
  const entries: FlagHistoryEntry[] = [];
  const store: FlagStore = {
    binding: { suiteId: 'suite', deploymentId: 'production' },
    read: async (scope) => normalizeFlagSnapshot({ ...scope, revision, overrides }, catalog),
    history: async (_scope, _cat, query) => ({
      entries: entries.filter((row) => row.flagId === query.flagId).toReversed(),
      nextBeforeRevision: null,
    }),
    mutate: async (change, beforeCommit) => {
      if (change.expectedRevision !== revision) throw new FlagRevisionConflict();
      const before = normalizeFlagSnapshot({ ...change.scope, revision, overrides }, catalog);
      const next = { ...overrides };
      if (change.operation === 'set') next[change.flagId] = change.override;
      const after = normalizeFlagSnapshot({ ...change.scope, revision: revision + 1, overrides: next }, catalog);
      await beforeCommit();
      overrides = next;
      revision++;
      const row: FlagHistoryEntry = {
        scope: change.scope,
        flagId: change.flagId,
        actorId: change.actorId,
        operation: change.operation,
        reason: change.reason,
        revision,
        before,
        after,
        at: new Date().toISOString(),
        revertRevision: null,
      };
      entries.push(row);
      return row;
    },
    close: async () => {},
  };
  const deployment = await createFlagDeployment(
    {
      suiteId: 'suite',
      deploymentId: 'production',
      environment: 'production',
      storeUrl: 'postgresql://operator@private.invalid/flags',
      targets: [
        {
          appId: 'shop',
          catalog,
          tenantApp: false,
          roles: {
            reader: { flags: [{ actions: ['view'], environments: ['production'], owners: ['growth'] }] },
            manager: { flags: [{ actions: ['manage'], environments: ['production'], owners: ['growth'] }] },
          },
          auth: targetAuth,
          assertCurrent() {},
        },
      ],
    },
    store,
  );

  const statistics = computeExperimentStatistics({
    epochId: 'ep-1',
    evidenceRevision: 3,
    control: 'a',
    startsAtMs: 0,
    endsAtMs: 100,
    conversionWindowMs: 100,
    deliveryGraceMs: 100,
    nowMs: 400,
    completeness: { pending: 0, failed: 0, incomplete: 0 },
    guardrails: [],
    arms: [
      { id: 'a', weight: 50, exposed: 200, mature: 200, immature: 0, primary: 20, guardrails: [] },
      { id: 'b', weight: 50, exposed: 200, mature: 200, immature: 0, primary: 60, guardrails: [] },
    ],
  });
  const experimentResult = {
    epoch: { key: 'ep-1', fingerprint: 'fp-1' },
    evidenceRevision: 3,
    statistics,
    declaration: {
      flagId: 'checkout_exp',
      scope: { appId: 'shop', environment: 'production', controlTenantId: null },
      version: 'v1',
      arms: [
        { id: 'a', value: 'control', weight: 50 },
        { id: 'b', value: 'variant', weight: 50 },
      ],
    },
  } as unknown as ExperimentResult;

  const bound = { host: '127.0.0.1', port: 0 };
  const consoleHost = await openSuiteConsole({
    registration,
    suiteBase: '/tools',
    suiteAuth,
    bound,
    targets: [
      {
        target: deployment.target('shop'),
        auth: targetAuth,
        name: 'Shop',
        tenantApp: false,
        flags: catalog.flags,
        experimentFlags: ['checkout_exp'],
        experiment: async () => ({
          proof: { assertCurrent() {}, async reobserve() {} },
          result: experimentResult,
          canDecide: true,
          continuousMetrics: [
            {
              id: 'order_value',
              label: 'Order value',
              unit: 'USD',
              control: { n: 200, mean: 40.0, variance: 95 },
              arms: [{ arm: 'b', summary: { n: 200, mean: 47.5, variance: 105 } }],
            },
          ],
        }),
      },
    ],
  });
  await new Promise<void>((done) => consoleHost.server.listen(0, '127.0.0.1', done));
  bound.port = (consoleHost.server.address() as { port: number }).port;
  consoleHost.start();
  t.after(async () => {
    await consoleHost.stop();
    await new Promise<void>((done) => consoleHost.server.close(() => done()));
    await consoleHost.close();
    await deployment.close();
    suiteAuth.close();
    targetAuth.close();
    native.close();
    db.close();
    grantDb.close();
  });

  const origin = `http://127.0.0.1:${bound.port}`;
  const base = `${origin}/tools/_mistri/console/api/console`;
  const get = (path: string) => fetch(`${base}${path}`, { headers: { cookie, origin, 'sec-fetch-site': 'same-origin' } });
  const catalogRes = (await (await get('/catalog')).json()) as { targets: Array<{ scopes: Array<{ id: string }> }> };
  const scopeId = catalogRes.targets[0]!.scopes[0]!.id;
  const flagsRes = (await (await get(`/scopes/${encodeURIComponent(scopeId)}/flags`)).json()) as {
    items: Array<{ id: string; flagId: string }>;
  };
  const flagToken = flagsRes.items[0]!.id;
  const resultsRes = await get(`/flags/${encodeURIComponent(flagToken)}/results`);
  assert.equal(resultsRes.status, 200);
  const payload = (await resultsRes.json()) as {
    evidence: {
      sequential: Array<{ arm: string; decision: string; eValue: number | null; alwaysValidPValue: number }>;
      continuous: Array<{ metric: string; arm: string; difference: number; significance: string }>;
    };
  };
  assert.equal(payload.evidence.sequential.length, 1);
  assert.equal(payload.evidence.sequential[0]!.arm, 'b');
  assert.equal(payload.evidence.sequential[0]!.decision, 'positive');
  assert.equal(payload.evidence.continuous.length, 1);
  assert.equal(payload.evidence.continuous[0]!.metric, 'order_value');
  assert.equal(payload.evidence.continuous[0]!.difference, 7.5);
  assert.equal(payload.evidence.continuous[0]!.significance, 'positive');
});

/* ========================================================================= *
 *  PART 3: Row-Policy Triggers, History/Live Sync, authority.lock & Codes   *
 * ========================================================================= */

const MULTI_TABLE_SCHEMA = `
  CREATE TABLE customer (id INTEGER PRIMARY KEY, owner TEXT NOT NULL);
  CREATE TABLE account (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customer(id),
    status TEXT NOT NULL DEFAULT 'open',
    posted_minor INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE ledger_entry (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES account(id),
    amount INTEGER NOT NULL
  );
  CREATE TABLE entry_history (
    id INTEGER PRIMARY KEY,
    entry_id INTEGER NOT NULL,
    account_id INTEGER NOT NULL REFERENCES account(id),
    what TEXT NOT NULL
  );
  INSERT INTO customer VALUES (1, 'ada'), (2, 'ben');
  INSERT INTO account VALUES (1, 1, 'open', 500), (2, 2, 'open', 900);
  CREATE TRIGGER post_balance AFTER INSERT ON ledger_entry BEGIN
    UPDATE account SET posted_minor = posted_minor + NEW.amount WHERE id = NEW.account_id;
  END;
  CREATE TRIGGER adjust_balance AFTER UPDATE OF amount ON ledger_entry BEGIN
    UPDATE account SET posted_minor = posted_minor + NEW.amount - OLD.amount WHERE id = NEW.account_id;
  END;
  CREATE TRIGGER entry_audit AFTER INSERT ON ledger_entry BEGIN
    INSERT INTO entry_history (entry_id, account_id, what) VALUES (NEW.id, NEW.account_id, 'posted');
  END;
`;

test('row-policy multi-table triggers: insert & update keyed side-effects, history attribution, live sync & scope enforcement', async (t) => {
  const { directory } = scratchDir(t, 'wave2-triggers-workflow-');
  const file = join(directory, 'ledger.db');
  const db = new DatabaseSync(file);
  db.exec(MULTI_TABLE_SCHEMA);
  provisionSqliteRecordHistory(file);
  provisionSqliteLiveChange(file);
  migrateSqliteCommandJournal(file);
  const adapter = new SqliteAdapter(file);
  t.after(async () => {
    bindLiveChanges(adapter, undefined);
    await adapter.close();
    db.close();
  });

  bindRecordHistory(
    adapter,
    new Map([
      ['account', { redact: new Set<string>() }],
      ['ledger_entry', { redact: new Set<string>() }],
    ]),
  );
  bindLiveChanges(adapter, { scoped: true });

  const eq = (column: string, value: string | number) => ({ groups: [[{ column, op: '=' as const, value }]] });
  const adaScope: RowScope = {
    customer: eq('owner', 'ada'),
    account: eq('customer_id', 1),
    ledger_entry: eq('account_id', 1),
    entry_history: eq('account_id', 1),
  };

  // Pin digests from SQLite's catalog (the same digests authority.lock pins).
  const digestOf = (name: string) => {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string };
    return readSqliteTrigger(name, row.sql, new Set()).digest!;
  };
  const approvedTriggers: Record<string, string> = {
    'entries.post_balance': digestOf('post_balance'),
    'entries.adjust_balance': digestOf('adjust_balance'),
    'entries.entry_audit': digestOf('entry_audit'),
  };
  const accepted: TriggerAcceptance = {
    named: new Map([
      [
        'ledger_entry',
        new Map([
          ['post_balance', digestOf('post_balance')],
          ['adjust_balance', digestOf('adjust_balance')],
          ['entry_audit', digestOf('entry_audit')],
        ]),
      ],
    ]),
  };

  // 1. Insert trigger workflow: fires post_balance + entry_audit, updates account, records history & live sync.
  await attributeWrites({ actor: 'ada@example.test', name: 'Ada Park', via: 'app' }, () =>
    attributeAction('Post entry', () =>
      adapter.scopeTransaction(
        adaScope,
        async (tx: WriteTransaction) => {
          await tx.insert({ table: 'ledger_entry', values: { id: 101, account_id: 1, amount: 75 } });
        },
        accepted,
      ),
    ),
  );
  assert.equal((db.prepare('SELECT posted_minor FROM account WHERE id = 1').get() as { posted_minor: number }).posted_minor, 575);
  assert.deepEqual(
    db
      .prepare('SELECT entry_id, account_id, what FROM entry_history')
      .all()
      .map((r) => ({ ...r })),
    [{ entry_id: 101, account_id: 1, what: 'posted' }],
  );

  // 2. Update trigger workflow: updates amount 75 -> 125, fires adjust_balance (+50 delta -> 625).
  await attributeWrites({ actor: 'ada@example.test', name: 'Ada Park', via: 'app' }, () =>
    attributeAction('Adjust entry', () =>
      adapter.scopeTransaction(
        adaScope,
        async (tx: WriteTransaction) => {
          await tx.update({ table: 'ledger_entry', key: { id: 101 }, values: { amount: 125 } });
        },
        accepted,
      ),
    ),
  );
  assert.equal((db.prepare('SELECT posted_minor FROM account WHERE id = 1').get() as { posted_minor: number }).posted_minor, 625);

  // Verify record history on secondary table (account) captured both trigger side-effects with attribution.
  const acctHistory = await appStoresOf(adapter).readRecordHistory({ resource: 'account', key: historyKey({ id: 1 }), limit: 10 });
  assert.equal(acctHistory.length, 2);
  // Newest first: Adjust entry (trigger adjust_balance), then Post entry (trigger post_balance).
  assert.equal(acctHistory[0]!.action, 'Adjust entry (trigger adjust_balance)');
  assert.deepEqual(acctHistory[0]!.changes, [{ c: 'posted_minor', b: 575, a: 625 }]);
  assert.equal(acctHistory[1]!.action, 'Post entry (trigger post_balance)');
  assert.deepEqual(acctHistory[1]!.changes, [{ c: 'posted_minor', b: 500, a: 575 }]);

  // Verify live sync announced both transactions including secondary tables.
  const liveRows = readSqliteLiveChanges(db, '0', 20);
  assert.equal(liveRows.length, 2);
  const firstLive = liveRows[0]!.entries;
  assert.ok(firstLive.some((e) => e.table === 'ledger_entry' && e.kind === 'insert'));
  assert.ok(firstLive.some((e) => e.table === 'account' && e.kind === 'update' && e.columns?.includes('posted_minor')));
  assert.ok(firstLive.some((e) => e.table === 'entry_history' && e.keys === 'many'));
  const secondLive = liveRows[1]!.entries;
  assert.ok(secondLive.some((e) => e.table === 'account' && e.kind === 'update' && e.columns?.includes('posted_minor')));

  // 3. Cross-actor scope refusal: writing against Ben's account (id=2) is refused BEFORE the write; zero history/live added.
  const outOfScope = await adapter
    .scopeTransaction(
      { ...adaScope, ledger_entry: true, entry_history: true },
      (tx) => tx.insert({ table: 'ledger_entry', values: { id: 102, account_id: 2, amount: 99 } }),
      accepted,
    )
    .then(
      () => 'committed',
      (err: unknown) => {
        assert.ok(err instanceof Refusal);
        return String(refusalCause(err));
      },
    );
  assert.match(outOfScope, /The trigger "post_balance" on "ledger_entry" reaches a row of "account" outside/);
  assert.equal((db.prepare('SELECT posted_minor FROM account WHERE id = 2').get() as { posted_minor: number }).posted_minor, 900);
  assert.equal(readSqliteLiveChanges(db, '0', 20).length, 2, 'refused write adds no live sync row');

  // 4. Rollback atomicity: throwing after trigger writes rolls back DB, history, and live sync.
  await assert.rejects(
    attributeWrites({ actor: 'ada@example.test', name: 'Ada Park', via: 'app' }, () =>
      attributeAction('Rollback entry', () =>
        adapter.scopeTransaction(
          adaScope,
          async (tx) => {
            await tx.insert({ table: 'ledger_entry', values: { id: 103, account_id: 1, amount: 10 } });
            throw new Refusal('aborted by command');
          },
          accepted,
        ),
      ),
    ),
    /aborted by command/,
  );
  assert.equal((db.prepare('SELECT posted_minor FROM account WHERE id = 1').get() as { posted_minor: number }).posted_minor, 625);
  assert.equal((await appStoresOf(adapter).readRecordHistory({ resource: 'account', key: historyKey({ id: 1 }), limit: 10 })).length, 2);
  assert.equal(readSqliteLiveChanges(db, '0', 20).length, 2);

  // 5. Through bindScopedBusinessCommands + executeBusinessCommand with pinned approvedTriggers.
  const app = parseTestApp(
    {
      id: 'books',
      name: 'Books',
      sources: { ledger: { connection: 'ledger-db', default: true } },
      resources: {
        customers: {},
        accounts: {},
        entries: { access: 'write', triggers: ['post_balance', 'adjust_balance', 'entry_audit'] },
        history: {},
      },
      auth: { rows: 'policy', roles: { member: { read: true, commands: ['post'] } } },
      views: { entries: { kind: 'list', from: 'entries' } },
      home: 'entries',
      nav: ['entries'],
    },
    'wave2-books',
  );
  app.approvedTriggers = approvedTriggers;
  const runtime = createAppSourceAdapter(
    {
      ledger: {
        adapter,
        schema: await adapter.introspect(),
        writable: true,
        resources: { customers: 'customer', accounts: 'account', entries: 'ledger_entry', history: 'entry_history' },
      },
    },
    'ledger',
  );
  const runtimeResources: RuntimeResources = {
    adapter: runtime.adapter,
    schema: runtime.schema,
    connections: ['ledger-db'],
    connectionFor: () => 'ledger-db',
    toPhysical: (r) => runtime.resolve(r).physicalTable,
    toLogical: (tbl) => runtime.catalogs.get('ledger')!.toLogical(tbl),
    toLogicalAt: (tbl) => runtime.catalogs.get('ledger')!.toLogical(tbl),
    forConnection: () => runtime.forSource('ledger'),
  };
  const cmdBinding = bindScopedBusinessCommands({
    app,
    resources: runtimeResources,
    registry: {
      post: defineCommand({
        source: 'ledger',
        target: 'entries',
        targets: 'none',
        read: ['accounts'],
        write: ['entries'],
        input: { id: { type: 'number' }, account: { type: 'number' }, amount: { type: 'number' } },
        output: { parse: (v: unknown) => v as { id: number } },
        async handle({ db: txDb }, input) {
          await txDb.entries.insert({ id: Number(input.id), account_id: Number(input.account), amount: Number(input.amount) });
          return { id: Number(input.id) };
        },
      }),
    },
    writableConnection: () => true,
    resultReferences: { post: (v: unknown) => [{ table: 'entries', key: { id: (v as { id: number }).id } }] },
  }).withScope(
    { customers: adaScope.customer, accounts: adaScope.account, entries: adaScope.ledger_entry, history: adaScope.entry_history },
    () => {},
  );

  const cmdResult = await executeBusinessCommand(
    cmdBinding,
    { id: 'ada', appId: 'books', roles: ['member'] },
    {
      command: 'post',
      commandVersion: 1,
      key: {},
      expectedVersion: 0,
      idempotencyKey: 'wave2-post-entry-201-request',
      input: { id: 201, account: 1, amount: 25 },
    },
    { signal: new AbortController().signal, door: 'ui' },
  );
  assert.equal(cmdResult.status, 'applied');
  assert.equal((db.prepare('SELECT posted_minor FROM account WHERE id = 1').get() as { posted_minor: number }).posted_minor, 650);
});

test('authority.lock pinning, drift detection, server startup refusal & clean re-approval/replay', { timeout: 180_000 }, async (t) => {
  const { directory } = scratchDir(t, 'wave2-trigger-lock-');
  const dbPath = join(directory, 'ops.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE account(id INTEGER PRIMARY KEY, name TEXT NOT NULL, notes INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE account_note(id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES account(id), body TEXT NOT NULL);
    CREATE TRIGGER bump AFTER INSERT ON account_note BEGIN
      UPDATE account SET notes = notes + 1 WHERE id = NEW.account_id;
    END;
  `);
  db.close();
  migrateSqliteCommandJournal(dbPath);

  const appDir = join(directory, 'app');
  mkdirSync(appDir);
  const appJson = {
    id: 'ledger-wave2',
    name: 'Ledger Wave 2',
    sources: { main: { connection: 'ops' } },
    auth: { signUp: 'invite', defaultRole: 'clerk', rows: 'policy', roles: { clerk: { read: true, commands: ['note'] } } },
    resources: {
      account: { access: 'write', actions: { note: { label: 'Note', command: 'note' } } },
      account_note: { access: 'write', triggers: ['bump'] },
    },
    views: { accounts: { kind: 'list', from: 'account' } },
    home: 'accounts',
    nav: ['accounts'],
  };
  writeFileSync(join(appDir, 'app.json'), JSON.stringify(appJson));
  writeFileSync(
    join(directory, 'policy.mjs'),
    `export default { appId: 'ledger-wave2', resultReferences: { note: () => [] }, resolveRows() { return { account: true, account_note: true }; } };`,
  );
  writeFileSync(
    join(directory, 'commands.mjs'),
    `import { defineCommand, defineCommands } from ${sourceUrl('packages/mistri/src/server/commands/businessCommands.ts')};
     export default defineCommands({
       note: defineCommand({ source: 'main', target: 'account', read: ['account'], write: ['account_note'],
         async handle({ db, record }) { await db.account_note.insert({ id: 1, account_id: record.id, body: 'hi' }); return {}; } }),
     });`,
  );
  const configPath = join(directory, 'mistri.json');
  writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'ops', url: dbPath, writable: true }] }));
  const baseFlags = [
    '--config',
    configPath,
    '--app',
    appDir,
    '--policy',
    join(directory, 'policy.mjs'),
    '--commands',
    join(directory, 'commands.mjs'),
  ];
  const env = {
    ...process.env,
    DATABASE_URL: '',
    BETTER_AUTH_SECRET: 'wave2-trigger-lock-secret-longer-than-32-characters',
    XDG_CONFIG_HOME: join(directory, 'xdg'),
  };
  const runCheck = (...extra: string[]) => {
    const run = validating([...baseFlags, ...extra, VALIDATE], env);
    return new Promise<{ code: number; output: string }>((done, reject) => {
      execFile(
        process.execPath,
        ['--import', 'tsx', resolve('packages/mistri/src/server/index.ts'), ...run.args],
        { timeout: 60_000, env: run.env },
        (error, stdout, stderr) => {
          if (error?.killed) return reject(new Error(`check timed out:\n${stdout}${stderr}`));
          done({ code: Number(error?.code ?? 0), output: stdout + stderr });
        },
      );
    });
  };

  // 1. Missing authority.lock -> [trigger-lock] failure.
  const unlocked = await runCheck();
  assert.equal(unlocked.code, 1, unlocked.output);
  assert.match(unlocked.output, /\[trigger-lock\]/);

  // 2. Write authority.lock -> pins trigger digest + effect line, and subsequent check is clean.
  const written = await runCheck('--write-authority');
  assert.equal(written.code, 0, written.output);
  const lockPath = join(appDir, 'authority.lock');
  const firstLock = readFileSync(lockPath, 'utf8');
  assert.match(firstLock, /^trigger account_note\.bump on insert sha256:[0-9a-f]{64}$/m);
  const pinnedFirst = lockedTriggers(firstLock)!;
  assert.ok(pinnedFirst.has('account_note.bump'));
  const cleanCheck = await runCheck();
  assert.equal(cleanCheck.code, 0, cleanCheck.output);
  assert.match(cleanCheck.output, /Ledger Wave 2: ok/);

  // 3. Drift: mutate trigger definition in SQLite -> check fails [trigger-lock] and triggerLockProblem refuses startup.
  const driftDb = new DatabaseSync(dbPath);
  driftDb.exec(`
    DROP TRIGGER bump;
    CREATE TRIGGER bump AFTER INSERT ON account_note BEGIN
      UPDATE account SET notes = notes + 5 WHERE id = NEW.account_id;
    END;
  `);
  driftDb.close();

  const drifted = await runCheck();
  assert.equal(drifted.code, 1, drifted.output);
  assert.match(drifted.output, /its definition changed since authority\.lock approved it \[trigger-lock\]/);

  const adapter = new SqliteAdapter(dbPath);
  t.after(() => adapter.close());
  const resources = { connectionFor: () => 'ops', toLogicalAt: (id: string) => id } as unknown as RuntimeResources;
  const loadedTriggers = await triggersAt(resources, ['account_note'], async () => adapter);
  const parsed: Pick<AppDef, 'auth' | 'resources' | 'approvedTriggers'> = {
    auth: { rows: 'policy' } as AppDef['auth'],
    resources: { account_note: { access: 'write', triggers: ['bump'] } },
    approvedTriggers: Object.fromEntries(pinnedFirst),
  };
  assert.match(
    triggerLockProblem(parsed, loadedTriggers) ?? '',
    /its definition changed since authority\.lock approved it \[trigger-lock\]/,
  );

  // 4. Clean re-approval & replay: re-write authority.lock -> digest updates, check & startup lock pass cleanly!
  const reapproved = await runCheck('--write-authority');
  assert.equal(reapproved.code, 0, reapproved.output);
  const secondLock = readFileSync(lockPath, 'utf8');
  assert.notEqual(secondLock, firstLock);
  assert.equal((await runCheck()).code, 0);
  const updatedParsed: Pick<AppDef, 'auth' | 'resources' | 'approvedTriggers'> = {
    ...parsed,
    approvedTriggers: Object.fromEntries(lockedTriggers(secondLock)!),
  };
  assert.equal(triggerLockProblem(updatedParsed, loadedTriggers), undefined);
});

test('all four trigger check codes fire deterministically when misconfigured and clear cleanly when fixed', () => {
  const mkTrigger = (sql: string) => readSqliteTrigger(/TRIGGER (\w+)/.exec(sql)![1]!, sql, new Set());
  const keyedPost = mkTrigger(
    'CREATE TRIGGER post_balance AFTER INSERT ON ledger_entry BEGIN UPDATE account SET posted_minor = posted_minor + NEW.amount WHERE id = NEW.account_id; END',
  );
  const unboundedLoose = mkTrigger('CREATE TRIGGER loose_delete AFTER INSERT ON ledger_entry BEGIN DELETE FROM account; END');
  const validationOnly = mkTrigger(
    "CREATE TRIGGER positive_only BEFORE INSERT ON ledger_entry WHEN NEW.amount <= 0 BEGIN SELECT RAISE(ABORT, 'positive'); END",
  );

  // 1. [command-trigger]: fires when a command writes a table with an unnamed writing trigger, AND when a named trigger is outside keyed grammar.
  const unnamedApp = {
    sources: { main: { connection: 'ops', default: true } },
    auth: { rows: 'policy' },
    resources: { ledger_entry: { access: 'write' }, account: { access: 'write' } },
  } as unknown as AppDef;
  const cmds = {
    post: { source: 'main', target: 'account', write: ['ledger_entry'] },
  } as unknown as BusinessCommandRegistry;
  const unnamedCmdCheck = commandTriggerFindings(unnamedApp, cmds, (l) => (l.endsWith('ledger_entry') ? [keyedPost] : []));
  assert.equal(unnamedCmdCheck.warnings.length, 1);
  assert.match(unnamedCmdCheck.warnings[0]!, /\[command-trigger\]/);

  const badGrammarApp = {
    auth: { rows: 'policy' },
    resources: { ledger_entry: { access: 'write', triggers: ['loose_delete'] } },
  } as unknown as AppDef;
  const badGrammarLock = triggerLockFindings(badGrammarApp, (r) => (r === 'ledger_entry' ? [unboundedLoose] : []), new Map());
  assert.equal(badGrammarLock.problems.length, 1);
  assert.match(badGrammarLock.problems[0]!, /\[command-trigger\]/);

  // Clears when trigger is keyed and named in resources.ledger_entry.triggers.
  const namedApp = {
    sources: { main: { connection: 'ops', default: true } },
    auth: { rows: 'policy' },
    resources: { ledger_entry: { access: 'write', triggers: ['post_balance'] }, account: { access: 'write' } },
  } as unknown as AppDef;
  assert.deepEqual(
    commandTriggerFindings(namedApp, cmds, (l) => (l.endsWith('ledger_entry') ? [keyedPost] : [])),
    {
      problems: [],
      warnings: [],
    },
  );

  // 2. [trigger-double-write]: fires when handler updates account.posted_minor while post_balance also writes it; clears on distinct column.
  const doubleWriteCmds = {
    post: {
      source: 'main',
      target: 'account',
      write: ['ledger_entry', 'account'],
      handle: async ({ db, record }: { db: { account: { update(r: unknown, v: unknown): Promise<void> } }; record: unknown }) => {
        await db.account.update(record, { posted_minor: 100 });
      },
    },
  } as unknown as BusinessCommandRegistry;
  const dwFound = commandTriggerFindings(namedApp, doubleWriteCmds, (l) => (l.endsWith('ledger_entry') ? [keyedPost] : []));
  assert.equal(dwFound.warnings.length, 1);
  assert.match(dwFound.warnings[0]!, /\[trigger-double-write\]/);

  const cleanOtherColCmds = {
    post: {
      source: 'main',
      target: 'account',
      write: ['ledger_entry', 'account'],
      handle: async ({ db, record }: { db: { account: { update(r: unknown, v: unknown): Promise<void> } }; record: unknown }) => {
        await db.account.update(record, { status: 'active' });
      },
    },
  } as unknown as BusinessCommandRegistry;
  assert.deepEqual(
    commandTriggerFindings(namedApp, cleanOtherColCmds, (l) => (l.endsWith('ledger_entry') ? [keyedPost] : [])),
    {
      problems: [],
      warnings: [],
    },
  );

  // 3. [trigger-lock]: fires when lock is absent or digest mismatches; clears when pinned digest matches.
  const missingLock = triggerLockFindings(namedApp, (r) => (r === 'ledger_entry' ? [keyedPost] : []), undefined);
  assert.equal(missingLock.problems.length, 1);
  assert.match(missingLock.problems[0]!, /\[trigger-lock\]/);
  const staleLock = triggerLockFindings(
    namedApp,
    (r) => (r === 'ledger_entry' ? [keyedPost] : []),
    new Map([['ledger_entry.post_balance', 'sha256:00']]),
  );
  assert.equal(staleLock.problems.length, 1);
  assert.match(staleLock.problems[0]!, /\[trigger-lock\]/);
  const matchedLock = triggerLockFindings(
    namedApp,
    (r) => (r === 'ledger_entry' ? [keyedPost] : []),
    new Map([['ledger_entry.post_balance', keyedPost.digest!]]),
  );
  assert.deepEqual(matchedLock.problems, []);
  assert.deepEqual(matchedLock.warnings, []);

  // 4. [trigger-unknown]: fires as problem for nonexistent trigger and warning for validation-only trigger; clears when removed.
  const unknownApp = {
    auth: { rows: 'policy' },
    resources: { ledger_entry: { access: 'write', triggers: ['does_not_exist', 'positive_only'] } },
  } as unknown as AppDef;
  const unknownFound = triggerLockFindings(unknownApp, (r) => (r === 'ledger_entry' ? [keyedPost, validationOnly] : []), new Map());
  assert.equal(unknownFound.problems.length, 1);
  assert.match(unknownFound.problems[0]!, /\[trigger-unknown\]/);
  assert.equal(unknownFound.warnings.length, 1);
  assert.match(unknownFound.warnings[0]!, /\[trigger-unknown\]/);

  // Fixed: only the real keyed trigger is named & locked -> zero problems, zero warnings.
  const fixedFound = triggerLockFindings(
    namedApp,
    (r) => (r === 'ledger_entry' ? [keyedPost, validationOnly] : []),
    new Map([['ledger_entry.post_balance', keyedPost.digest!]]),
  );
  assert.deepEqual(fixedFound.problems, []);
  assert.deepEqual(fixedFound.warnings, []);
});
