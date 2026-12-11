/**
 * Wave 3 (v1.8.2) Preview Graduations & Suite Console Experiment Statistics Suite:
 *   1. Suite Console Welch continuous & sequential mSPRT experiment statistics backend + route integration.
 *   2. SQLite + PostgreSQL flag store parity (targeting rules, audiences, rollouts, history, CAS, scoped capabilities),
 *      OpenFeature provider parity across boolean/string/number/object flags, and experiment assignment/conversion/stats.
 *   3. Second-App domain proof (Clinical Lab Triage Ops) & conformance for `@mistriwork/mistri/views`, `/charts`,
 *      `/primitives`, `/behaviors`, and `uiKit` (`defineUiKit`), plus Preview -> Stable graduation assertions.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it, test } from 'node:test';
import { createElement, useId, type ReactNode } from 'react';
import { Window } from 'happy-dom';
import { defineApp, experiment, flag, listView } from '@mistriwork/mistri/app';
import { defineEvent, shape, text } from '@mistriwork/mistri/commands';
import { parseAppConfig, signInOf } from '../packages/mistri/src/shared/app.js';
import { normalizeFlagCatalog, type FlagCatalog, type FlagEvaluation, type FlagScope } from '../packages/mistri/src/shared/appFlags.js';
import {
  PREVIEW_CLI,
  PREVIEW_ENTRIES,
  PREVIEW_EXPORTS,
  PREVIEW_PATHS,
  previewImportsUsed,
  previewKeysUsed,
} from '../packages/mistri/src/shared/preview.js';
import { BEHAVIORS_EXPORTS, CHARTS_EXPORTS, HOST_MODULES, PRIMITIVES_EXPORTS, VIEWS_EXPORTS } from '../packages/mistri/src/shared/uiSdk.js';
import { createAppAuth, createSuiteAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { openSuiteGrantStore, provisionSuiteGrantStore } from '../packages/mistri/src/server/auth/suiteGrantStore.js';
import { createCommandFlags, executeWithCommandFlags } from '../packages/mistri/src/server/commands/commandFlags.js';
import { consoleIdentityRegistration, openSuiteConsole } from '../packages/mistri/src/server/console/host.js';
import { identifyEpoch, type ExperimentEpoch } from '../packages/mistri/src/server/experiments/contracts.js';
import { defineExperimentConversion } from '../packages/mistri/src/server/experiments/declarations.js';
import {
  buildExperimentResult,
  computeConsoleExperimentSupplements,
  type ConsoleContinuousMetricRow,
  type ConsoleSequentialArmResult,
} from '../packages/mistri/src/server/experiments/results.js';
import { computeContinuousMetricStatistics, computeSequentialMSprt } from '../packages/mistri/src/server/experiments/statistics.js';
import { matchFlagCapabilities, normalizeFlagRoleCapabilities } from '../packages/mistri/src/server/flags/authority.js';
import { createFlagDeployment } from '../packages/mistri/src/server/flags/deployment.js';
import { createFlagEvaluator } from '../packages/mistri/src/server/flags/evaluation.js';
import { createFlagManagement } from '../packages/mistri/src/server/flags/management.js';
import {
  FlagManagementDenied,
  FlagRevisionConflict,
  FlagStoreUnavailable,
  type FlagStore,
} from '../packages/mistri/src/server/flags/store.js';
import {
  openPostgresFlagStore,
  provisionPostgresFlagStore,
  type PostgresFlagStoreOptions,
} from '../packages/mistri/src/server/flags/storePostgres.js';
import { openSqliteFlagStore, provisionSqliteFlagStore } from '../packages/mistri/src/server/flags/storeSqlite.js';
import { createOpenFeatureProvider } from '../packages/mistri/src/server/openfeature.js';

/* ---- Happy DOM global setup for `@mistriwork/ui` second-App `uiKit` conformance ---- */
const domWindow = new Window({ url: 'http://localhost/', width: 1000, height: 800 });
const DOM_GLOBAL_RE =
  /^(?:HTML\w+|SVG\w+|DOM\w+|Node\w*|Element|Document\w*|ShadowRoot|CharacterData|Text|Comment|Range|Selection|TreeWalker|Event|UIEvent|MouseEvent|KeyboardEvent|PointerEvent|FocusEvent|InputEvent|CustomEvent|CompositionEvent|WheelEvent|AnimationEvent|TransitionEvent|ClipboardEvent|DragEvent|TouchEvent|ErrorEvent|SubmitEvent|HashChangeEvent|PopStateEvent|StorageEvent|MutationObserver|ResizeObserver|IntersectionObserver|CSS\w*|StyleSheet\w*|MediaQueryList\w*|File|FileList|DataTransfer|FormData)$/;
const EXPLICIT_DOM_KEYS = [
  'window',
  'self',
  'document',
  'navigator',
  'location',
  'history',
  'getComputedStyle',
  'matchMedia',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'innerWidth',
  'innerHeight',
  'devicePixelRatio',
];
const winRecord = domWindow as unknown as Record<string, unknown>;
const allWinKeys = new Set<string>(EXPLICIT_DOM_KEYS);
for (let proto: object | null = domWindow; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (DOM_GLOBAL_RE.test(key)) allWinKeys.add(key);
  }
}
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
for (const key of allWinKeys) {
  const value = winRecord[key];
  if (value === undefined) continue;
  savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    value: typeof value === 'function' && EXPLICIT_DOM_KEYS.includes(key) ? value.bind(domWindow) : value,
    configurable: true,
    writable: true,
  });
}
after(async () => {
  await domWindow.happyDOM.close();
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as unknown as Record<string, unknown>)[key];
  }
});

const { defineUiKit, dress, SLOT_NAMES, uiKitProblems } = await import('@mistriwork/ui');
const { uiKitConformance } = await import('@mistriwork/ui/conformance.js');
type UiKitSlots = import('@mistriwork/ui').UiKitSlots;
type SlotName = import('@mistriwork/ui').SlotName;

/* ============================================================================
 * 1. Suite Console Welch Continuous & Sequential mSPRT Integration
 * ============================================================================ */

describe('Goal 1 — Suite Console Welch continuous & sequential mSPRT experiment statistics', () => {
  const epochDeclaration: ExperimentEpoch = {
    scope: { appId: 'clinic', environment: 'production', controlTenantId: null, evaluationTenantId: null },
    flagId: 'triageFlow',
    version: 'v1',
    owner: 'clinical-ops',
    unit: 'subject',
    control: 'variant-0',
    arms: [
      { id: 'variant-0', value: 'standard', weight: 50 },
      { id: 'variant-1', value: 'fasttrack', weight: 50 },
    ],
    eligibility: { rollout: 100, audiences: {} },
    startsAtMs: 1_000,
    endsAtMs: 2_000,
    conversionWindowMs: 100,
    deliveryGraceMs: 50,
    primary: { id: 'completed', event: 'triageCompleted', eventVersion: 1, unitField: 'actorId' },
    guardrails: [],
  };
  const epoch = identifyEpoch({ suiteId: 'suite', deploymentId: 'production' }, epochDeclaration);

  it('computeConsoleExperimentSupplements matches Welch t-test and mSPRT math with Bonferroni adjustment', () => {
    const expResult = buildExperimentResult({
      epoch,
      declaration: epochDeclaration,
      dataRevision: 4,
      evidenceRevision: 2,
      capturedAtMs: 2_500,
      delivery: { throughMs: 2_500, pending: 0, failed: 0, incomplete: 0 },
      diagnostics: { pendingConversions: 0, unattributedConversions: 0, lateConversions: 0, lateExposures: 0 },
      aggregates: [
        { arm: 'variant-0', exposed: 5000, mature: 5000, primary: 500, guardrails: [] },
        { arm: 'variant-1', exposed: 5000, mature: 5000, primary: 720, guardrails: [] },
      ],
    });

    const revControl = { n: 500, mean: 42.0, variance: 115 };
    const revTreatment = { n: 500, mean: 48.2, variance: 120 };
    const latControl = { n: 500, mean: 180.0, variance: 400 };
    const latTreatment = { n: 500, mean: 192.0, variance: 420 };

    const supplements = computeConsoleExperimentSupplements(expResult.statistics, {
      sequential: { tau: 0.01, alpha: 0.05 },
      continuousMetrics: [
        {
          id: 'revenue_per_visit',
          label: 'Revenue per visit',
          unit: 'USD',
          control: revControl,
          arms: [{ arm: 'variant-1', summary: revTreatment }],
        },
        {
          id: 'triage_latency_ms',
          label: 'Triage latency',
          unit: 'ms',
          control: latControl,
          arms: [{ arm: 'variant-1', summary: latTreatment }],
        },
      ],
    });

    assert.equal(supplements.sequential.length, 1);
    const directSeq = computeSequentialMSprt({ converted: 720, total: 5000 }, { converted: 500, total: 5000 }, { tau: 0.01, alpha: 0.05 });
    const seq = supplements.sequential[0]!;
    assert.equal(seq.arm, 'variant-1');
    assert.equal(seq.decision, 'positive');
    assert.equal(seq.crossed, true);
    assert.equal(seq.boundary, 20);
    assert.equal(seq.alwaysValidPValue, directSeq.alwaysValidPValue);
    assert.ok(seq.alwaysValidPValue <= 0.05);
    assert.ok(seq.eValue === null || seq.eValue >= 20);

    assert.equal(supplements.continuous.length, 2);
    const directRev = computeContinuousMetricStatistics(revTreatment, revControl, { familySize: 2 });
    const revRow = supplements.continuous[0]!;
    assert.equal(revRow.metric, 'revenue_per_visit');
    assert.equal(revRow.label, 'Revenue per visit');
    assert.equal(revRow.unit, 'USD');
    assert.equal(revRow.mean, 48.2);
    assert.equal(revRow.controlMean, 42.0);
    assert.equal(revRow.difference, directRev.difference);
    assert.equal(revRow.pValue, directRev.pValue);
    assert.deepEqual(revRow.interval, directRev.interval);
    assert.equal(revRow.significance, 'positive');
    assert.ok(Object.isFrozen(supplements));
    assert.ok(Object.isFrozen(revRow));
    assert.ok(Object.isFrozen(seq));

    // A/A null sequential monitoring stays below stopping boundary ('continue')
    const nullResult = buildExperimentResult({
      epoch,
      declaration: epochDeclaration,
      dataRevision: 5,
      evidenceRevision: 3,
      capturedAtMs: 2_500,
      delivery: { throughMs: 2_500, pending: 0, failed: 0, incomplete: 0 },
      diagnostics: { pendingConversions: 0, unattributedConversions: 0, lateConversions: 0, lateExposures: 0 },
      aggregates: [
        { arm: 'variant-0', exposed: 5000, mature: 5000, primary: 500, guardrails: [] },
        { arm: 'variant-1', exposed: 5000, mature: 5000, primary: 502, guardrails: [] },
      ],
    });
    const nullSupp = computeConsoleExperimentSupplements(nullResult.statistics);
    assert.equal(nullSupp.sequential[0]!.decision, 'continue');
    assert.equal(nullSupp.sequential[0]!.crossed, false);
    assert.ok(nullSupp.sequential[0]!.alwaysValidPValue > 0.05);
  });

  it('Suite Console HTTP /api/console/flags/:id/results returns sequential mSPRT and Welch continuous stats', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-v182-console-'));
    const secret = 'wave3-v182-suite-console-fixture-secret-longer-than-32-chars';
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
      { baseURL: 'http://localhost:4119/tools', trustedOrigins: ['http://localhost:4119'], environment: { BETTER_AUTH_SECRET: secret } },
    );
    const db = new DatabaseSync(native.store);
    const grantDb = new DatabaseSync(join(dir, 'grants.db'));
    provisionSuiteGrantStore(grantDb, 'suite');
    const grants = openSuiteGrantStore(grantDb, 'suite');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES(?,?,?,?,?,?,?,?)').run(
      'alice',
      'Alice',
      'alice@clinic.test',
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
    const registration = consoleIdentityRegistration('/tools');
    grants.change({
      subjectId: 'alice',
      appId: registration.app.app.id,
      roles: ['admitted'],
      expectedRevision: 0,
      actorId: 'operator',
      declaredRoles: ['admitted'],
    });
    grants.change({
      subjectId: 'alice',
      appId: 'clinic',
      roles: ['analyst'],
      expectedRevision: 0,
      actorId: 'operator',
      declaredRoles: ['analyst'],
    });
    const suiteAuth = createSuiteAppAuth(native, {
      appId: registration.app.app.id,
      spec: signInOf(registration.app.app.auth)!,
      roles: ['admitted'],
      basePath: registration.basePath,
      suiteBase: '/tools',
      grant: grants.read,
    });
    const clinicAuth = createSuiteAppAuth(native, {
      appId: 'clinic',
      spec: signInOf(registration.app.app.auth)!,
      roles: ['analyst'],
      basePath: '/tools/clinic',
      suiteBase: '/tools',
      grant: grants.read,
    });

    const flagDbPath = join(dir, 'flags.sqlite');
    const flagBinding = { suiteId: 'suite', deploymentId: 'production' };
    await provisionSqliteFlagStore({ url: flagDbPath, binding: flagBinding });
    const flagStore = await openSqliteFlagStore({ url: flagDbPath, binding: flagBinding });

    const clinicCatalog = {
      flags: {
        triageFlow: {
          type: 'string' as const,
          default: 'standard',
          variants: ['standard', 'fasttrack'],
          safeValue: 'standard',
          owner: 'clinical-ops',
        },
      },
      roles: ['analyst'],
      audiences: {},
    };
    const deployment = await createFlagDeployment(
      {
        suiteId: 'suite',
        deploymentId: 'production',
        environment: 'production',
        storeUrl: 'postgresql://operator@private.invalid/flags',
        targets: [
          {
            appId: 'clinic',
            catalog: clinicCatalog,
            tenantApp: false,
            roles: {
              analyst: {
                flags: [{ actions: ['view'], environments: ['production'], owners: ['clinical-ops'] }],
              },
            },
            auth: clinicAuth,
            assertCurrent() {},
          },
        ],
      },
      flagStore,
    );

    const expResult = buildExperimentResult({
      epoch,
      declaration: epochDeclaration,
      dataRevision: 10,
      evidenceRevision: 2,
      capturedAtMs: 2_500,
      delivery: { throughMs: 2_500, pending: 0, failed: 0, incomplete: 0 },
      diagnostics: { pendingConversions: 0, unattributedConversions: 0, lateConversions: 0, lateExposures: 0 },
      aggregates: [
        { arm: 'variant-0', exposed: 2000, mature: 2000, primary: 200, guardrails: [] },
        { arm: 'variant-1', exposed: 2000, mature: 2000, primary: 340, guardrails: [] },
      ],
    });

    const bound = { host: '127.0.0.1', port: 0 };
    const consoleHost = await openSuiteConsole({
      registration,
      suiteBase: '/tools',
      suiteAuth,
      bound,
      compiledComponents: { entries: {}, files: {} },
      targets: [
        {
          target: deployment.target('clinic'),
          auth: clinicAuth,
          name: 'Clinic Triage',
          tenantApp: false,
          flags: clinicCatalog.flags,
          experimentFlags: ['triageFlow'],
          experiment: async () => ({
            proof: { assertCurrent() {}, reobserve: async () => {} },
            result: expResult,
            canDecide: true,
            continuousMetrics: [
              {
                id: 'wait_minutes',
                label: 'Wait time',
                unit: 'min',
                control: { n: 400, mean: 24.5, variance: 64 },
                arms: [{ arm: 'variant-1', summary: { n: 400, mean: 18.2, variance: 58 } }],
              },
            ],
          }),
        },
      ],
    });
    await new Promise<void>((resolve) => consoleHost.server.listen(0, '127.0.0.1', resolve));
    bound.port = (consoleHost.server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${bound.port}`;
    const base = `${origin}${registration.basePath}`;
    consoleHost.start();

    t.after(async () => {
      await consoleHost.stop();
      await new Promise<void>((resolve) => consoleHost.server.close(() => resolve()));
      await consoleHost.close();
      await deployment.close();
      await flagStore.close();
      clinicAuth.close();
      native.close();
      db.close();
      grantDb.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const cookie = `mistri-suite.session_token=${encodeURIComponent(`alice.${createHmac('sha256', secret).update('alice').digest('base64')}`)}`;
    const call = async (path: string) => {
      const response = await fetch(`${base}${path}`, {
        headers: { cookie, origin, 'x-mistri-account': 'alice' },
      });
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };

    const catalogRes = await call('/api/console/catalog');
    assert.equal(catalogRes.status, 200);
    const scopeId = (catalogRes.json.targets as Array<{ scopes: Array<{ id: string }> }>)[0]!.scopes[0]!.id;
    const flagsRes = await call(`/api/console/scopes/${scopeId}/flags`);
    assert.equal(flagsRes.status, 200);
    const flagHandle = (flagsRes.json.items as Array<{ id: string; flagId: string }>)[0]!.id;

    const resultsRes = await call(`/api/console/flags/${flagHandle}/results`);
    assert.equal(resultsRes.status, 200);
    const evidence = resultsRes.json.evidence as {
      canDecide: boolean;
      sequential: readonly ConsoleSequentialArmResult[];
      continuous: readonly ConsoleContinuousMetricRow[];
    };
    assert.equal(evidence.canDecide, false, 'no decide callback configured so canDecide stays false');
    assert.equal(evidence.sequential.length, 1);
    assert.equal(evidence.sequential[0]!.arm, 'variant-1');
    assert.equal(evidence.sequential[0]!.decision, 'positive');
    assert.equal(evidence.sequential[0]!.crossed, true);
    assert.ok(evidence.sequential[0]!.alwaysValidPValue <= 0.05);

    assert.equal(evidence.continuous.length, 1);
    assert.equal(evidence.continuous[0]!.metric, 'wait_minutes');
    assert.equal(evidence.continuous[0]!.label, 'Wait time');
    assert.equal(evidence.continuous[0]!.unit, 'min');
    assert.equal(evidence.continuous[0]!.mean, 18.2);
    assert.equal(evidence.continuous[0]!.controlMean, 24.5);
    assert.equal(evidence.continuous[0]!.significance, 'negative');
    assert.ok(evidence.continuous[0]!.difference < 0);
    assert.ok(evidence.continuous[0]!.pValue < 0.001);
  });
});

/* ============================================================================
 * 2. PostgreSQL + SQLite Flag Store Parity, OpenFeature Parity & Graduations
 * ============================================================================ */

const parityCatalog: FlagCatalog = normalizeFlagCatalog({
  flags: {
    fastCheckout: { type: 'boolean', default: false, safeValue: false, owner: 'commerce', tenantManaged: true },
    bannerCopy: { type: 'string', default: 'classic', variants: ['classic', 'holiday', 'vip'], safeValue: 'classic', owner: 'growth' },
    maxBatch: { type: 'number', default: 10, safeValue: 5, owner: 'commerce' },
    layoutConfig: { type: 'object', default: { dense: false, cols: 2 }, safeValue: { dense: false, cols: 1 }, owner: 'growth' },
  },
  roles: ['staff', 'vip', 'operator'],
  audiences: {
    betaStaff: { roles: ['staff'] },
    vipTier: { roles: ['vip'] },
    halfRollout: { rollout: 50 },
  },
});

/** Shared parity behavioral matrix executed identically against SQLite and live PostgreSQL flag stores. */
async function runFlagStoreParityMatrix(store: FlagStore, scope: FlagScope): Promise<void> {
  const authorize = () => ({ actorId: 'op-1', reobserve() {} });
  const manager = createFlagManagement({ ...scope, catalog: parityCatalog, store, authorize });

  // 1. Initial read starts at revision 0
  const initial = await store.read(scope, parityCatalog);
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.overrides, {});

  // 2. Targeting rules with audiences + percentage rollout + CAS revision increment
  const r1 = await manager.change({
    tenantId: scope.tenantId,
    flagId: 'bannerCopy',
    operation: 'set',
    expectedRevision: 0,
    reason: 'Target VIP audience and 50% rollout',
    override: {
      value: 'holiday',
      rollout: 50,
      rules: [{ audiences: ['vipTier'], value: 'vip' }],
    },
  });
  assert.equal(r1.revision, 1);

  // 3. Stale expectedRevision rejected with FlagRevisionConflict
  await assert.rejects(
    manager.change({
      tenantId: scope.tenantId,
      flagId: 'fastCheckout',
      operation: 'set',
      expectedRevision: 0,
      reason: 'Stale write must fail',
      override: { value: true },
    }),
    FlagRevisionConflict,
  );

  // 4. Typed number & object overrides
  const r2 = await manager.change({
    tenantId: scope.tenantId,
    flagId: 'maxBatch',
    operation: 'set',
    expectedRevision: 1,
    reason: 'Increase batch size',
    override: { value: 25 },
  });
  assert.equal(r2.revision, 2);

  const r3 = await manager.change({
    tenantId: scope.tenantId,
    flagId: 'layoutConfig',
    operation: 'set',
    expectedRevision: 2,
    reason: 'Enable dense layout for staff',
    override: { value: { dense: false, cols: 2 }, rules: [{ audiences: ['betaStaff'], value: { dense: true, cols: 4 } }] },
  });
  assert.equal(r3.revision, 3);

  // 5. Evaluation parity: audience match, deterministic rollout bucket, kill switch
  const snap3 = await store.read(scope, parityCatalog);
  const vipEval = createFlagEvaluator({
    catalog: parityCatalog,
    scope,
    snapshot: snap3,
    context: { identity: { kind: 'subject', id: 'user-vip' }, roles: ['vip'] },
  });
  assert.equal(vipEval.evaluate('bannerCopy').value, 'vip');
  assert.equal(vipEval.evaluate('bannerCopy').reason, 'target');
  assert.equal(vipEval.evaluate('maxBatch').value, 25);

  const staffEval = createFlagEvaluator({
    catalog: parityCatalog,
    scope,
    snapshot: snap3,
    context: { identity: { kind: 'subject', id: 'user-staff' }, roles: ['staff'] },
  });
  assert.deepEqual(staffEval.evaluate('layoutConfig').value, { dense: true, cols: 4 });
  assert.equal(staffEval.evaluate('layoutConfig').reason, 'target');

  // Deterministic rollout split across 100 distinct subjects (~50% receive 'holiday', ~50% receive 'classic')
  let rolled = 0;
  for (let i = 0; i < 100; i++) {
    const ev = createFlagEvaluator({
      catalog: parityCatalog,
      scope,
      snapshot: snap3,
      context: { identity: { kind: 'subject', id: `subj-${i}` }, roles: [] },
    }).evaluate('bannerCopy');
    if (ev.value === 'holiday') rolled++;
  }
  assert.ok(rolled > 20 && rolled < 80, `expected 50% rollout split, got ${rolled}/100`);

  // 6. Kill switch serves safeValue
  const r4 = await manager.change({
    tenantId: scope.tenantId,
    flagId: 'maxBatch',
    operation: 'kill',
    expectedRevision: 3,
    reason: 'Incident kill switch',
  });
  assert.equal(r4.revision, 4);
  const snap4 = await store.read(scope, parityCatalog);
  const killed = createFlagEvaluator({
    catalog: parityCatalog,
    scope,
    snapshot: snap4,
    context: { identity: { kind: 'subject', id: 'user-1' }, roles: [] },
  }).evaluate('maxBatch');
  assert.equal(killed.value, 5);
  assert.equal(killed.reason, 'disabled');

  // 7. History pagination & revert to prior revision
  const hist = await store.history(scope, parityCatalog, { flagId: 'maxBatch', limit: 10 });
  assert.equal(hist.entries.length, 2);
  assert.equal(hist.entries[0]!.operation, 'kill');
  assert.equal(hist.entries[1]!.operation, 'set');

  const r5 = await manager.change({
    tenantId: scope.tenantId,
    flagId: 'maxBatch',
    operation: 'revert',
    expectedRevision: 4,
    revertRevision: 2,
    reason: 'Restore revision 2 after incident resolved',
  });
  assert.equal(r5.revision, 5);
  const snap5 = await store.read(scope, parityCatalog);
  assert.equal(
    createFlagEvaluator({
      catalog: parityCatalog,
      scope,
      snapshot: snap5,
      context: { identity: { kind: 'subject', id: 'user-1' }, roles: [] },
    }).evaluate('maxBatch').value,
    25,
  );
}

describe('Goal 2 — Flag store parity (SQLite + PostgreSQL), OpenFeature parity, experiments & graduation', () => {
  const livePgUrl = process.env.DATABASE_URL || process.env.TABLEWALK_TEST_PG;

  it('SQLite flag store passes full parity matrix (targeting, rollouts, CAS, kill, revert, history) and scoped capabilities', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-v182-flags-sqlite-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const options = { url: join(dir, 'flags.db'), binding: { suiteId: 'suite', deploymentId: 'prod' } };
    await provisionSqliteFlagStore(options);
    const store = await openSqliteFlagStore(options);
    t.after(() => store.close());

    const scope: FlagScope = { appId: 'storefront', environment: 'production', tenantId: null };
    await runFlagStoreParityMatrix(store, scope);

    // Scoped flag capabilities: commerce-only killer can kill commerce flags but cannot view/manage or touch growth flags
    const scopedRoles = normalizeFlagRoleCapabilities(
      {
        staff: {
          flags: [{ actions: ['killswitch'], environments: ['production'], owners: ['commerce'] }],
        },
        vip: {
          flags: [{ actions: ['view'], environments: ['production'], owners: ['growth'] }],
        },
        operator: {
          flags: [{ actions: ['view', 'manage', 'killswitch'], environments: ['production'], owners: ['commerce', 'growth'] }],
        },
      },
      parityCatalog,
      false,
    );
    const scopedManager = createFlagManagement({
      ...scope,
      catalog: parityCatalog,
      store,
      authorize: (req) => {
        if (!matchFlagCapabilities(scopedRoles, ['staff'], 'app', req)) throw new FlagManagementDenied();
        return { actorId: 'killer-1', reobserve() {} };
      },
    });
    const killed = await scopedManager.change({
      tenantId: null,
      flagId: 'fastCheckout',
      operation: 'kill',
      expectedRevision: 5,
      reason: 'Scoped commerce killswitch',
    });
    assert.equal(killed.revision, 6);
    await assert.rejects(
      scopedManager.change({
        tenantId: null,
        flagId: 'bannerCopy',
        operation: 'kill',
        expectedRevision: 6,
        reason: 'Cross-owner killswitch must be denied',
      }),
      FlagManagementDenied,
    );
    await assert.rejects(
      scopedManager.change({
        tenantId: null,
        flagId: 'fastCheckout',
        operation: 'set',
        expectedRevision: 6,
        override: { value: true },
        reason: 'Manage without grant must be denied',
      }),
      FlagManagementDenied,
    );
  });

  it('PostgreSQL flag store passes identical parity matrix when DATABASE_URL/TABLEWALK_TEST_PG is set, or verifies offline contract', async (t) => {
    if (!livePgUrl) {
      // Offline contract parity verification when no live Postgres instance is provisioned
      await assert.rejects(
        provisionPostgresFlagStore({ url: 'sqlite:///tmp/not-pg.db', binding: { suiteId: 's', deploymentId: 'd' } }),
        FlagStoreUnavailable,
      );
      await assert.rejects(
        openPostgresFlagStore({ url: 'http://invalid', binding: { suiteId: 's', deploymentId: 'd' } }),
        FlagStoreUnavailable,
      );
      await assert.rejects(
        openPostgresFlagStore({ url: 'postgres://localhost/db', binding: { suiteId: '', deploymentId: 'd' } } as PostgresFlagStoreOptions),
      );
      assert.equal(typeof provisionPostgresFlagStore, 'function');
      assert.equal(typeof openPostgresFlagStore, 'function');
      return;
    }

    const pgMod = 'pg';
    const pg = (await import(pgMod)) as {
      Client: new (o: { connectionString: string }) => {
        connect(): Promise<void>;
        end(): Promise<void>;
        query(sql: string): Promise<unknown>;
      };
    };
    const admin = new pg.Client({ connectionString: livePgUrl });
    await admin.connect();
    const suffix = randomUUID().replaceAll('-', '');
    const dbName = `mistri_v182_flags_${suffix}`;
    await admin.query(`CREATE DATABASE "${dbName}" TEMPLATE template0`);
    const url = new URL(livePgUrl);
    url.pathname = `/${dbName}`;
    const binding = { suiteId: 'suite', deploymentId: 'prod' };
    let store: FlagStore | undefined;
    t.after(async () => {
      await store?.close();
      try {
        await admin.query(`DROP DATABASE "${dbName}" WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    });

    await provisionPostgresFlagStore({ url: url.href, binding });
    store = await openPostgresFlagStore({ url: url.href, binding });
    await runFlagStoreParityMatrix(store, { appId: 'storefront', environment: 'production', tenantId: null });
  });

  it('OpenFeature provider evaluates boolean/string/number/object flags in parity with SQLite store and ignores spoofed context', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-v182-of-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const options = { url: join(dir, 'flags.db'), binding: { suiteId: 'suite', deploymentId: 'prod' } };
    await provisionSqliteFlagStore(options);
    const store = await openSqliteFlagStore(options);
    t.after(() => store.close());

    const scope: FlagScope = { appId: 'storefront', environment: 'production', tenantId: null };
    const manager = createFlagManagement({
      ...scope,
      catalog: parityCatalog,
      store,
      authorize: () => ({ actorId: 'op-1', reobserve() {} }),
    });
    await manager.change({
      tenantId: null,
      flagId: 'fastCheckout',
      operation: 'set',
      expectedRevision: 0,
      reason: 'enable for staff',
      override: { value: false, rules: [{ audiences: ['betaStaff'], value: true }] },
    });
    await manager.change({
      tenantId: null,
      flagId: 'bannerCopy',
      operation: 'set',
      expectedRevision: 1,
      reason: 'rollout holiday',
      override: { value: 'holiday', rollout: 100 },
    });
    await manager.change({
      tenantId: null,
      flagId: 'maxBatch',
      operation: 'kill',
      expectedRevision: 2,
      reason: 'kill batch size',
    });
    await manager.change({
      tenantId: null,
      flagId: 'layoutConfig',
      operation: 'set',
      expectedRevision: 3,
      reason: 'object override',
      override: { value: { dense: true, cols: 3 } },
    });

    const snapshot = await store.read(scope, parityCatalog);
    const evaluator = createFlagEvaluator({
      catalog: parityCatalog,
      scope,
      snapshot,
      context: { identity: { kind: 'subject', id: 'staff-42' }, roles: ['staff'] },
    });

    const provider = createOpenFeatureProvider();
    const exposures: string[] = [];
    const reader = createCommandFlags(
      parityCatalog,
      { evaluate: (id): FlagEvaluation => evaluator.evaluate(id) },
      () => {},
      async (id) => {
        exposures.push(id);
      },
    );

    await executeWithCommandFlags(reader, undefined, async () => {
      const boolRes = await provider.resolveBooleanEvaluation('fastCheckout', false, { targetingKey: 'spoofed', roles: ['admin'] });
      assert.deepEqual(boolRes, { value: true, reason: 'TARGETING_MATCH' });

      const strRes = await provider.resolveStringEvaluation('bannerCopy', 'fallback');
      assert.deepEqual(strRes, { value: 'holiday', reason: 'SPLIT' });

      const numRes = await provider.resolveNumberEvaluation('maxBatch', 99);
      assert.deepEqual(numRes, { value: 5, reason: 'DISABLED' });

      const objRes = await provider.resolveObjectEvaluation('layoutConfig', { dense: false });
      assert.deepEqual(objRes, { value: { dense: true, cols: 3 }, reason: 'DEFAULT' });

      const missing = await provider.resolveBooleanEvaluation('unknownFlag', true);
      assert.equal(missing.value, true);
      assert.equal(missing.errorCode, 'FLAG_NOT_FOUND');

      const wrongType = await provider.resolveNumberEvaluation('bannerCopy', 7);
      assert.equal(wrongType.value, 7);
      assert.equal(wrongType.errorCode, 'TYPE_MISMATCH');
    });

    assert.deepEqual(exposures.sort(), ['bannerCopy', 'fastCheckout', 'layoutConfig', 'maxBatch']);

    // Outside command attempt returns INVALID_CONTEXT
    const outside = await provider.resolveBooleanEvaluation('fastCheckout', false);
    assert.equal(outside.reason, 'ERROR');
    assert.equal(outside.errorCode, 'INVALID_CONTEXT');
  });

  it('defineExperimentConversion and graduation registries mark flags, audiences, experiments, and openfeature Stable', () => {
    const triageCompletedEvent = defineEvent('triage.completed', shape({ specimenId: text() }));
    const conversion = defineExperimentConversion({
      id: 'triageCompleted',
      on: triageCompletedEvent,
      unit: { kind: 'subject', source: 'actor' },
    });
    assert.equal(conversion.id, 'triageCompleted');

    assert.equal(PREVIEW_ENTRIES.includes('./openfeature'), false);
    assert.equal(PREVIEW_CLI.includes('command flags'), false);
    assert.equal(PREVIEW_CLI.includes('command experiments'), false);
    assert.equal(PREVIEW_CLI.includes('command analytics'), false, 'analytics CLI graduated in 1.9.0');
    assert.equal(PREVIEW_CLI.includes('command suite'), false, 'suite CLI graduated in 1.9.0');
    assert.equal(PREVIEW_CLI.includes('command deploy'), true, 'deploy CLI remains Preview');
    assert.deepEqual(previewImportsUsed([`import { createOpenFeatureProvider } from '@mistriwork/mistri/openfeature';`]), []);
    for (const graduatedExport of [
      './app: flag',
      './app: experiment',
      './app: AudienceDefinition',
      './commands: defineExperimentConversion',
      './ui: useFlags',
      './ui: useVisitor',
    ]) {
      assert.equal(PREVIEW_EXPORTS.includes(graduatedExport), false, `${graduatedExport} must be graduated`);
    }
    assert.deepEqual(
      previewKeysUsed({
        flags: { triageFlow: flag.string('standard', { variants: ['standard', 'fasttrack'], owner: 'ops' }) },
        audiences: { nurses: { roles: ['nurse'] } },
        experiments: {
          triageFlow: experiment({
            version: 'v1',
            unit: 'subject',
            control: 'standard',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-15T00:00:00.000Z',
            conversionWindow: '24 hours',
            deliveryGrace: '12 hours',
            eligibility: { rollout: 100, audiences: ['nurses'] },
            allocation: [
              { value: 'standard', weight: 50 },
              { value: 'fasttrack', weight: 50 },
            ],
            primary: { conversion: 'triageCompleted' },
          }),
        },
        auth: {
          roles: {
            lead: {
              flags: [{ actions: ['view', 'manage'], environments: ['production'], owners: ['ops'] }],
              experiments: [{ actions: ['view', 'decide'], environments: ['production'], owners: ['ops'] }],
            },
          },
        },
      }),
      [],
    );
  });
});

/* ============================================================================
 * 3. Second-App Proof & Graduation of /views, /charts, /primitives, /behaviors & uiKit
 * ============================================================================ */

const clinicInvokedSlots = new Set<SlotName>();
const trackClinic = (slot: SlotName) => {
  clinicInvokedSlots.add(slot);
};

function buildClinicalTriageUiKit() {
  const Button: UiKitSlots['Button'] = ({
    variant = 'secondary',
    loading = false,
    loadingLabel,
    leadingIcon,
    trailingIcon,
    shortcut,
    type = 'button',
    ariaLabel,
    className,
    disabled,
    onClick,
    children,
    ref,
    ...rest
  }) => {
    trackClinic('Button');
    return createElement(
      'button',
      {
        ...rest,
        ref,
        type,
        'aria-label': ariaLabel,
        'data-clinic-kit': 'Button',
        'data-variant': variant,
        className: ['clinic-btn', className].filter(Boolean).join(' '),
        disabled: disabled || loading,
        'aria-busy': loading || undefined,
        onClick: onClick
          ? (e: React.MouseEvent<HTMLButtonElement>) => onClick(e, { reason: 'press', source: 'pointer', event: e.nativeEvent } as never)
          : undefined,
      },
      leadingIcon,
      loading && loadingLabel ? loadingLabel : children,
      trailingIcon,
      shortcut,
    );
  };

  const Badge: UiKitSlots['Badge'] = ({ children, className, tone }) => {
    trackClinic('Badge');
    return createElement(
      'span',
      { 'data-clinic-kit': 'Badge', 'data-tone': tone, className: ['clinic-badge', className].filter(Boolean).join(' ') },
      children,
    );
  };

  const TextField: UiKitSlots['TextField'] = ({
    id,
    label,
    hint,
    problem,
    value,
    onValueChange,
    disabled,
    required,
    placeholder,
    className,
    ref,
  }) => {
    trackClinic('TextField');
    const autoId = useId();
    const inputId = id ?? autoId;
    const hintId = hint ? `${inputId}-hint` : undefined;
    const errorId = problem ? `${inputId}-err` : undefined;
    const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
    return createElement(
      'div',
      { 'data-clinic-kit': 'TextField', className: ['clinic-field', className].filter(Boolean).join(' ') },
      label ? createElement('label', { htmlFor: inputId }, label) : null,
      createElement('input', {
        id: inputId,
        ref,
        type: 'text',
        value: value ?? '',
        placeholder,
        disabled,
        required,
        'aria-invalid': problem ? true : undefined,
        'aria-describedby': describedBy,
        onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
          onValueChange?.(e.target.value, { reason: 'input-change', source: 'keyboard', event: e.nativeEvent }),
      }),
      hint ? createElement('p', { id: hintId }, hint) : null,
      problem ? createElement('p', { id: errorId, role: 'alert' }, problem) : null,
    );
  };

  const ProgressBar: UiKitSlots['ProgressBar'] = ({ value, min = 0, max = 100, label, className }) => {
    trackClinic('ProgressBar');
    return createElement('div', {
      role: 'progressbar',
      'data-clinic-kit': 'ProgressBar',
      'aria-label': label,
      'aria-valuenow': value,
      'aria-valuemin': min,
      'aria-valuemax': max,
      className: ['clinic-progress', className].filter(Boolean).join(' '),
    });
  };

  const allSlots: Record<string, unknown> = { Button, Badge, TextField, ProgressBar };
  for (const name of SLOT_NAMES) {
    if (Object.hasOwn(allSlots, name)) continue;
    allSlots[name] = dress(name, (Default, props) => {
      trackClinic(name);
      return createElement(Default as (p: Record<string, unknown>) => ReactNode, props as Record<string, unknown>);
    });
  }
  return defineUiKit(allSlots as unknown as UiKitSlots);
}

const clinicUiKit = buildClinicalTriageUiKit();

describe('Goal 3 — Second-App domain proof (Clinical Lab Triage) & graduation of /views, /charts, /primitives, /behaviors & uiKit', () => {
  it('second distinct App using uiKit, flags, audiences, experiments, and all 4 UI subpaths has zero Preview findings', async () => {
    const clinicApp = defineApp({
      id: 'clinic-triage',
      name: 'Clinical Lab Triage',
      connection: 'clinic',
      uiKit: './ui/clinicKit.tsx',
      resources: {
        specimen: { access: 'write' },
        intake: {},
      },
      views: {
        queue: listView('Queue', 'specimen'),
      },
      home: 'queue',
      auth: {
        roles: {
          lead: { read: true, write: true },
        },
      },
      flags: {
        priorityQueue: flag.boolean(false, { safeValue: false, owner: 'clinical-ops' }),
      },
      audiences: {
        triageLeads: { roles: ['lead'] },
      },
    });

    assert.equal(clinicApp.uiKit, './ui/clinicKit.tsx');
    assert.deepEqual(previewKeysUsed(clinicApp), []);

    // Verify all 4 graduated UI SDK subpaths are registered host modules and emit zero preview import findings
    const clinicPageSource = [
      `import { definePage, defineUiKit } from '@mistriwork/mistri/page';`,
      `import { DataTable, KanbanBoard, ReviewQueueView, ResourceScheduleBoard } from '@mistriwork/mistri/views';`,
      `import { BarChart, DonutChart, LineChart, FunnelChart, Sparkline } from '@mistriwork/mistri/charts';`,
      `import { Button, Badge, TextField, Modal, Tabs, StatCard, StatusDot } from '@mistriwork/mistri/primitives';`,
      `import { Sortable, Transfer, Days, Spans, Scrub, Pick, Turns, Widths, Editable } from '@mistriwork/mistri/behaviors';`,
    ];
    assert.deepEqual(previewImportsUsed(clinicPageSource), []);

    for (const subpath of ['./behaviors', './primitives', './charts', './views'] as const) {
      assert.equal(PREVIEW_ENTRIES.includes(subpath), false, `${subpath} must be graduated`);
      assert.ok(`@mistriwork/mistri/${subpath.slice(2)}` in HOST_MODULES);
    }
    for (const uiKitExport of ['./page: defineUiKit', './page: SlotName', './page: SlotProps', './page: UiKit', './page: UiKitSlots']) {
      assert.equal(PREVIEW_EXPORTS.includes(uiKitExport), false, `${uiKitExport} must be graduated`);
    }
    assert.equal(
      PREVIEW_PATHS.some((rule) => rule.test('uiKit')),
      false,
      'uiKit path must be graduated',
    );

    // Verify runtime export contracts for all 4 UI SDK subpaths backing @mistriwork/mistri/{views,charts,primitives,behaviors}
    const [viewsMod, chartsMod, primitivesMod, behaviorsMod] = await Promise.all([
      import('@mistriwork/ui/views.js') as Promise<Record<string, unknown>>,
      import('@mistriwork/ui/charts.js') as Promise<Record<string, unknown>>,
      import('@mistriwork/ui/primitives.js') as Promise<Record<string, unknown>>,
      import('@mistriwork/ui/behaviors/index.js') as Promise<Record<string, unknown>>,
    ]);
    for (const name of VIEWS_EXPORTS) assert.ok(name in viewsMod, `views export missing: ${name}`);
    for (const name of CHARTS_EXPORTS) assert.ok(name in chartsMod, `charts export missing: ${name}`);
    for (const name of PRIMITIVES_EXPORTS) assert.ok(name in primitivesMod, `primitives export missing: ${name}`);
    for (const name of BEHAVIORS_EXPORTS) assert.ok(name in behaviorsMod, `behaviors export missing: ${name}`);

    // Verify packages/mistri/package.json exposes all graduated subpaths cleanly
    const pkg = JSON.parse(readFileSync(new URL('../packages/mistri/package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, unknown>;
    };
    for (const key of ['./views', './charts', './primitives', './behaviors', './openfeature']) {
      assert.ok(key in pkg.exports, `packages/mistri/package.json must export ${key}`);
    }

    // Verify our second-App Clinical Triage control kit freezes with 46/46 slots and zero uiKitProblems
    assert.equal(Object.isFrozen(clinicUiKit), true);
    assert.deepEqual(uiKitProblems(clinicUiKit), []);
    assert.equal(Object.keys(clinicUiKit).length, SLOT_NAMES.length);
  });
});

/* Run the full `@mistriwork/ui/conformance` suite against the second-App Clinical Triage uiKit. */
uiKitConformance(clinicUiKit, test);

test('Goal 3 — Clinical Triage second-App uiKit conformance exercised all 46 slots', () => {
  assert.ok(clinicInvokedSlots.has('Button'));
  assert.ok(clinicInvokedSlots.has('Badge'));
  assert.ok(clinicInvokedSlots.has('TextField'));
  assert.ok(clinicInvokedSlots.has('ProgressBar'));
  assert.equal(
    clinicInvokedSlots.size,
    SLOT_NAMES.length,
    `expected all ${SLOT_NAMES.length} slots exercised; missing: ${SLOT_NAMES.filter((s) => !clinicInvokedSlots.has(s)).join(', ')}`,
  );
});
