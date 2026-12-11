/**
 * Wave 5 (v1.11.0) acceptance tests:
 *  - Fly.io deploy target (`init`, `plan`, `doctor`, `--env` overlays, `fly.toml` determinism)
 *  - Kubernetes deploy target (`k8s` & `kubernetes` alias, multi-document YAML manifests,
 *    non-root `securityContext`, `/readyz` probes, `PodDisruptionBudget`, placeholder-only `Secret`,
 *    `--env` overlays, `plan` diffing, `doctor`)
 *  - Local container / runtime HTTP contract verifier (`mistri deploy verify --local` / `--url`)
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { parseDeployArgs } from '../packages/mistri/src/server/deploy/args.js';
import { runDeployCommand } from '../packages/mistri/src/server/deploy/command.js';
import { formatDeployDoctorReport, runDeployDoctor } from '../packages/mistri/src/server/deploy/doctor.js';
import { computeDeployPlanDiff, formatDeployPlanDiff, readDesiredPlanSnapshot } from '../packages/mistri/src/server/deploy/planDiff.js';
import { FLY_TOML_FILE, flyAdapter, parseFlyToml, renderFlyToml } from '../packages/mistri/src/server/deploy/targets/fly.js';
import {
  inspectK8sYaml,
  K8S_MANIFESTS_FILE,
  K8S_SECRET_TEMPLATE_FILE,
  K8S_SPEC_FILE,
  k8sAdapter,
  renderK8sManifests,
  renderK8sSecretTemplate,
  type K8sSpec,
} from '../packages/mistri/src/server/deploy/targets/k8s.js';
import type { DeployConfig, DeployFlags, DeployRunner } from '../packages/mistri/src/server/deploy/types.js';
import { formatDeployVerifyReport, runDeployVerify } from '../packages/mistri/src/server/deploy/verify.js';

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function captureConsole<T>(work: () => Promise<T>): Promise<{ value: T; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
  try {
    const value = await work();
    return { value, out, err };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

async function startHttpServer(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { origin: `http://127.0.0.1:${address.port}` };
}

const HARDENED_DOCKERFILE = [
  'FROM node:22-alpine',
  'WORKDIR /app',
  'USER 1000',
  'HEALTHCHECK --interval=15s --timeout=5s CMD node -e "fetch(\'http://127.0.0.1:3000/readyz\').then(r=>process.exit(r.ok?0:1))"',
  'CMD ["node", "server.mjs"]',
].join('\n');

const VALID_SECRET = 'super-secret-auth-token-must-never-leak-1234567890abcdef';
const VALID_DB_PW = 'ultra-secret-postgres-password-999999';
const VALID_DB_URL = `postgres://mistri:${VALID_DB_PW}@db.internal:5432/app_prod`;

function stubRunner(execImpl: NonNullable<DeployRunner['exec']>): DeployRunner {
  return {
    say: () => {},
    confirm: async () => true,
    wrangler: async () => ({ code: 0, stdout: '', stderr: '' }),
    exec: execImpl,
    http: async () => ({ status: 200, headers: {}, body: '{}' }),
    hook: async () => 0,
    sleep: async () => {},
    now: () => Date.now(),
    newId: () => 'deploy-test-id',
    env: () => undefined,
    git: async () => ({ sha: 'abc123456789', dirty: false }),
    operator: () => 'tester@local',
    check: async () => ({ problems: [], connections: [] }),
    build: async () => ({ buildId: 'build-1', out: 'build/app' }),
    migrations: {
      pending: async () => ({ files: [], problems: [] }),
      up: async () => [],
    },
    ledger: async () => ({
      ensure: async () => {},
      start: async () => {},
      finish: async () => {},
      recent: async () => [],
      close: async () => {},
    }),
  };
}

describe('Part A — Fly.io Deploy Target (init, fly.toml, overlays, plan diff, doctor)', () => {
  test('init generates deterministic production-ready fly.toml with /readyz checks, VM sizing, and secret hints (zero raw secrets)', async (t) => {
    const root = makeTempDir(t, 'mistri-fly-init-');
    const appDir = join(root, 'app');
    const deployDir = join(root, 'deploy', 'fly');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(root, 'mistri.json'), JSON.stringify({ connections: [{ name: 'app', url: '${DATABASE_URL}' }] }));

    const res = await captureConsole(() =>
      runDeployCommand(['init', 'fly', '--app', appDir, '--config', join(root, 'mistri.json'), '--dir', deployDir], {
        appName: async () => 'Acme Desk',
      }),
    );
    assert.equal(res.value, 0, res.err.join('\n'));
    assert.ok(existsSync(join(deployDir, 'mistri-deploy.json')));
    assert.ok(existsSync(join(deployDir, FLY_TOML_FILE)));

    const toml = readFileSync(join(deployDir, FLY_TOML_FILE), 'utf8');
    assert.match(toml, /app = "acme-desk"/);
    assert.match(toml, /primary_region = "iad"/);
    assert.match(toml, /\[http_service\]/);
    assert.match(toml, /internal_port = 3000/);
    assert.match(toml, /force_https = true/);
    assert.match(toml, /auto_stop_machines = "off"/);
    assert.match(toml, /min_machines_running = 1/);
    assert.match(toml, /\[\[http_service\.checks\]\]/);
    assert.match(toml, /path = "\/readyz"/);
    assert.match(toml, /\[\[vm\]\]/);
    assert.match(toml, /size = "shared-cpu-1x"/);
    assert.match(toml, /NODE_ENV = "production"/);
    assert.match(toml, /fly secrets set BETTER_AUTH_SECRET=<value> DATABASE_URL=<value> --app acme-desk/);

    // Verify determinism: re-rendering yields byte-for-byte identical output.
    const spec = flyAdapter.describe(deployDir).meta.spec as Parameters<typeof renderFlyToml>[0];
    assert.equal(renderFlyToml(spec, ['DATABASE_URL', 'BETTER_AUTH_SECRET']), toml);

    // Parsed fly.toml matches expected contract.
    const parsed = parseFlyToml(toml);
    assert.equal(parsed.app, 'acme-desk');
    assert.equal(parsed.primaryRegion, 'iad');
    assert.equal(parsed.internalPort, 3000);
    assert.equal(parsed.forceHttps, true);
    assert.equal(parsed.minMachinesRunning, 1);
    assert.deepEqual(parsed.checkPaths, ['/readyz']);
    assert.equal(parsed.vmSize, 'shared-cpu-1x');
  });

  test('supports --env staging|production overlays, deterministic plan diffing, and checkPlan secret comparison', async (t) => {
    const root = makeTempDir(t, 'mistri-fly-env-');
    const dir = join(root, 'deploy', 'fly');
    mkdirSync(dir, { recursive: true });

    const files = flyAdapter.initFiles({
      app: '.',
      dir,
      appName: 'portal',
      configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
      force: true,
    });
    for (const f of files) writeFileSync(f.path, f.content);

    const deployCfg = JSON.parse(readFileSync(join(dir, 'mistri-deploy.json'), 'utf8'));
    deployCfg.environments = {
      staging: {
        service: 'portal-staging',
        region: 'sjc',
        vmSize: 'shared-cpu-1x',
        memory: '512mb',
        minMachinesRunning: 1,
        domain: 'staging.portal.example',
        env: { LOG_LEVEL: 'debug' },
      },
      production: {
        service: 'portal-prod',
        region: 'iad',
        vmSize: 'performance-2x',
        memory: '4gb',
        minMachinesRunning: 3,
        domain: 'portal.example',
        env: { LOG_LEVEL: 'info' },
      },
    };
    writeFileSync(join(dir, 'mistri-deploy.json'), JSON.stringify(deployCfg, null, 2));

    const stagingSnap = readDesiredPlanSnapshot('fly', { dir, dirExplicit: true, cwd: root, env: 'staging' });
    const prodSnap = readDesiredPlanSnapshot('fly', { dir, dirExplicit: true, cwd: root, env: 'production' });
    assert.equal(stagingSnap.service, 'portal-staging');
    assert.equal(stagingSnap.region, 'sjc');
    assert.equal(stagingSnap.cpu, 'shared-cpu-1x');
    assert.equal(stagingSnap.memory, '512mb');
    assert.equal(stagingSnap.minScale, 1);

    assert.equal(prodSnap.service, 'portal-prod');
    assert.equal(prodSnap.region, 'iad');
    assert.equal(prodSnap.cpu, 'performance-2x');
    assert.equal(prodSnap.memory, '4gb');
    assert.equal(prodSnap.minScale, 3);
    assert.notEqual(stagingSnap.digest, prodSnap.digest);

    const diff = computeDeployPlanDiff(prodSnap, stagingSnap);
    assert.equal(diff.targetAlias, 'fly');
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.compute.region.before, 'sjc');
    assert.equal(diff.compute.region.after, 'iad');
    assert.equal(diff.compute.cpu.before, 'shared-cpu-1x');
    assert.equal(diff.compute.cpu.after, 'performance-2x');
    assert.match(formatDeployPlanDiff(diff), /fly, env=production/);

    // CLI plan --json works for fly target.
    const planRun = await captureConsole(() =>
      runDeployCommand(['plan', '--target', 'fly', '--env', 'production', '--dir', dir, '--json']),
    );
    assert.equal(planRun.value, 0, planRun.err.join('\n'));
    const planJson = JSON.parse(planRun.out.join('\n'));
    assert.equal(planJson.target, 'fly');
    assert.equal(planJson.environment, 'production');
    assert.equal(planJson.service, 'portal-prod');

    // Adapter checkPlan compares secrets by name via flyctl secrets list --json.
    const descriptor = flyAdapter.describe(dir);
    const fakeRunner = stubRunner(async (cmd, args) => {
      assert.equal(cmd, 'flyctl');
      assert.deepEqual(args.slice(0, 2), ['secrets', 'list']);
      return { code: 0, stdout: JSON.stringify([{ Name: 'BETTER_AUTH_SECRET' }]), stderr: '' };
    });
    const planCheck = await flyAdapter.checkPlan(
      fakeRunner,
      descriptor,
      { target: 'fly', app: '.', secrets: ['BETTER_AUTH_SECRET', 'DATABASE_URL'] } as DeployConfig,
      { dir } as DeployFlags,
    );
    assert.deepEqual(planCheck.secrets.present, ['BETTER_AUTH_SECRET']);
    assert.deepEqual(planCheck.secrets.missing, ['DATABASE_URL']);
    assert.ok(planCheck.refusals.some((r) => r.includes('DATABASE_URL')));
  });

  test('deploy doctor validates fly.toml, region, secrets, and flyctl availability via injectable runner', async (t) => {
    const root = makeTempDir(t, 'mistri-fly-doctor-');
    const dir = join(root, 'deploy', 'fly');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'Dockerfile'), HARDENED_DOCKERFILE);

    const files = flyAdapter.initFiles({
      app: '.',
      dir,
      appName: 'billing',
      configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
      force: true,
    });
    for (const f of files) writeFileSync(f.path, f.content);

    // 1. Passing run with flyctl available
    const okReport = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'fly',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
      },
      exec: async (cmd, args) => {
        assert.equal(cmd, 'flyctl');
        assert.deepEqual(args, ['version']);
        return { code: 0, stdout: 'flyctl v0.3.100 linux/amd64\n', stderr: '' };
      },
    });
    assert.equal(okReport.ok, true, formatDeployDoctorReport(okReport));
    assert.equal(okReport.target, 'fly');
    assert.ok(okReport.checks.some((c) => c.id === 'target.fly.config' && c.status === 'pass'));
    assert.ok(okReport.checks.some((c) => c.id === 'target.fly.contract' && c.status === 'pass'));
    assert.ok(okReport.checks.some((c) => c.id === 'target.fly.cli' && c.status === 'pass'));
    assert.ok(okReport.checks.some((c) => c.id === 'health.contract' && c.status === 'pass'));
    const serialized = `${JSON.stringify(okReport)}\n${formatDeployDoctorReport(okReport)}`;
    assert.ok(!serialized.includes(VALID_SECRET));
    assert.ok(!serialized.includes(VALID_DB_PW));

    // 2. Missing flyctl emits a warning, not a failure
    const warnCliReport = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'fly',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
      },
      exec: async () => ({ code: 127, stdout: '', stderr: 'ENOENT' }),
    });
    assert.equal(warnCliReport.ok, true);
    assert.ok(warnCliReport.checks.some((c) => c.id === 'target.fly.cli' && c.status === 'warn'));

    // 3. Plaintext secret in fly.toml [env] + force_https = false fails doctor without leaking secret
    const badToml = readFileSync(join(dir, FLY_TOML_FILE), 'utf8')
      .replace('force_https = true', 'force_https = false')
      .replace('[env]\n', `[env]\n  BETTER_AUTH_SECRET = "${VALID_SECRET}"\n`);
    writeFileSync(join(dir, FLY_TOML_FILE), badToml);
    const failReport = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'fly',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
      },
      exec: async () => ({ code: 0, stdout: 'flyctl v0.3.100', stderr: '' }),
    });
    assert.equal(failReport.ok, false);
    assert.ok(failReport.checks.some((c) => c.id === 'target.fly.contract' && c.status === 'fail'));
    assert.ok(failReport.checks.some((c) => c.id === 'secrets.plaintext' && c.status === 'fail'));
    assert.ok(!JSON.stringify(failReport).includes(VALID_SECRET));
  });
});

describe('Part B — Kubernetes Deploy Target (k8s / kubernetes alias, manifests, overlays, plan diff, doctor)', () => {
  test('init kubernetes generates deterministic multi-document YAML with non-root securityContext, /readyz probes, Service, Ingress, PDB, and placeholder-only Secret', async (t) => {
    const root = makeTempDir(t, 'mistri-k8s-init-');
    const appDir = join(root, 'app');
    const deployDir = join(root, 'deploy', 'k8s');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(root, 'mistri.json'), JSON.stringify({ connections: [{ name: 'app', url: '${DATABASE_URL}' }] }));

    // Accepts 'kubernetes' alias!
    const res = await captureConsole(() =>
      runDeployCommand(['init', 'kubernetes', '--app', appDir, '--config', join(root, 'mistri.json'), '--dir', deployDir], {
        appName: async () => 'Ledger Ops',
      }),
    );
    assert.equal(res.value, 0, res.err.join('\n'));
    assert.ok(existsSync(join(deployDir, 'mistri-deploy.json')));
    assert.ok(existsSync(join(deployDir, K8S_SPEC_FILE)));
    assert.ok(existsSync(join(deployDir, K8S_MANIFESTS_FILE)));
    assert.ok(existsSync(join(deployDir, K8S_SECRET_TEMPLATE_FILE)));

    const manifests = readFileSync(join(deployDir, K8S_MANIFESTS_FILE), 'utf8');
    const secretTemplate = readFileSync(join(deployDir, K8S_SECRET_TEMPLATE_FILE), 'utf8');

    // Deployment assertions
    assert.match(manifests, /kind: Deployment/);
    assert.match(manifests, /replicas: 2/);
    assert.match(manifests, /runAsNonRoot: true/);
    assert.match(manifests, /runAsUser: 1000/);
    assert.match(manifests, /readOnlyRootFilesystem: false/);
    assert.match(manifests, /allowPrivilegeEscalation: false/);
    assert.match(manifests, /requests:/);
    assert.match(manifests, /limits:/);
    assert.match(manifests, /readinessProbe:/);
    assert.match(manifests, /livenessProbe:/);
    assert.match(manifests, /path: \/readyz/);
    assert.match(manifests, /secretRef:\s*\n\s*name: ledger-ops-secrets/);
    assert.match(manifests, /name: NODE_ENV\s*\n\s*value: "production"/);

    // Service assertions (ClusterIP 80 -> 3000)
    assert.match(manifests, /kind: Service/);
    assert.match(manifests, /type: ClusterIP/);
    assert.match(manifests, /port: 80/);
    assert.match(manifests, /targetPort: 3000/);

    // Ingress & PodDisruptionBudget assertions
    assert.match(manifests, /kind: Ingress/);
    assert.match(manifests, /ssl-redirect: "true"/);
    assert.match(manifests, /kind: PodDisruptionBudget/);
    assert.match(manifests, /minAvailable: 1/);

    // Secret template assertions: placeholder values ONLY
    assert.match(secretTemplate, /kind: Secret/);
    assert.match(secretTemplate, /BETTER_AUTH_SECRET: "REPLACE_WITH_BETTER_AUTH_SECRET"/);
    assert.match(secretTemplate, /DATABASE_URL: "REPLACE_WITH_DATABASE_URL"/);
    assert.doesNotMatch(manifests, /kind: Secret/, 'workload manifests.yaml should not overwrite live Secrets');

    const inspected = inspectK8sYaml(`${manifests}\n---\n${secretTemplate}`);
    assert.equal(inspected.hasDeployment, true);
    assert.equal(inspected.hasService, true);
    assert.equal(inspected.hasIngress, true);
    assert.equal(inspected.hasPodDisruptionBudget, true);
    assert.equal(inspected.runAsNonRoot, true);
    assert.equal(inspected.runAsUser, 1000);
    assert.equal(inspected.readOnlyRootFilesystem, false);
    assert.equal(inspected.readinessPath, '/readyz');
    assert.equal(inspected.livenessPath, '/readyz');
    assert.deepEqual(inspected.nonPlaceholderSecretKeys, []);

    // When replicas === 1 and host is omitted, PodDisruptionBudget and Ingress are omitted cleanly.
    const singleReplicaSpec: K8sSpec = {
      ...(JSON.parse(readFileSync(join(deployDir, K8S_SPEC_FILE), 'utf8')) as K8sSpec),
      replicas: 1,
      host: undefined,
    };
    const singleYaml = renderK8sManifests(singleReplicaSpec, ['BETTER_AUTH_SECRET']);
    assert.doesNotMatch(singleYaml, /kind: PodDisruptionBudget/);
    assert.doesNotMatch(singleYaml, /kind: Ingress/);
    // Determinism check
    assert.equal(renderK8sManifests(singleReplicaSpec, ['BETTER_AUTH_SECRET']), singleYaml);
  });

  test('supports --env staging|production overlays, plan diffing, and checkPlan secret comparison', async (t) => {
    const root = makeTempDir(t, 'mistri-k8s-env-');
    const dir = join(root, 'deploy', 'k8s');
    mkdirSync(dir, { recursive: true });

    const files = k8sAdapter.initFiles({
      app: '.',
      dir,
      appName: 'orders',
      image: 'ghcr.io/acme/orders',
      configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
      force: true,
    });
    for (const f of files) writeFileSync(f.path, f.content);

    const deployCfg = JSON.parse(readFileSync(join(dir, 'mistri-deploy.json'), 'utf8'));
    deployCfg.environments = {
      staging: {
        namespace: 'staging',
        replicas: 1,
        host: 'staging.orders.example',
        cpuLimit: '500m',
        memoryLimit: '512Mi',
      },
      production: {
        namespace: 'production',
        replicas: 4,
        host: 'orders.example',
        cpuLimit: '2000m',
        memoryLimit: '2Gi',
      },
    };
    writeFileSync(join(dir, 'mistri-deploy.json'), JSON.stringify(deployCfg, null, 2));

    const stagingSnap = readDesiredPlanSnapshot('k8s', { dir, dirExplicit: true, cwd: root, env: 'staging' });
    const prodSnap = readDesiredPlanSnapshot('k8s', { dir, dirExplicit: true, cwd: root, env: 'production' });
    assert.equal(stagingSnap.service, 'staging/orders');
    assert.equal(stagingSnap.minScale, 1);
    assert.equal(prodSnap.service, 'production/orders');
    assert.equal(prodSnap.minScale, 4);
    assert.equal(prodSnap.cpu, '2000m');
    assert.equal(prodSnap.memory, '2Gi');
    assert.notEqual(stagingSnap.digest, prodSnap.digest);

    const diff = computeDeployPlanDiff(prodSnap, stagingSnap);
    assert.equal(diff.targetAlias, 'k8s');
    assert.equal(diff.compute.minScale.before, 1);
    assert.equal(diff.compute.minScale.after, 4);

    // CLI plan accepts --target kubernetes alias!
    const planRun = await captureConsole(() =>
      runDeployCommand(['plan', '--target', 'kubernetes', '--env', 'production', '--dir', dir, '--json']),
    );
    assert.equal(planRun.value, 0, planRun.err.join('\n'));
    const planJson = JSON.parse(planRun.out.join('\n'));
    assert.equal(planJson.target, 'k8s');
    assert.equal(planJson.environment, 'production');
    assert.equal(planJson.service, 'production/orders');

    // Adapter checkPlan verifies Secret keys via kubectl get secret -o json.
    const descriptor = k8sAdapter.describe(dir);
    const fakeRunner = stubRunner(async (cmd, args) => {
      assert.equal(cmd, 'kubectl');
      assert.equal(args[0], 'get');
      assert.equal(args[1], 'secret');
      return { code: 0, stdout: JSON.stringify({ data: { BETTER_AUTH_SECRET: 'eA==' } }), stderr: '' };
    });
    const planCheck = await k8sAdapter.checkPlan(
      fakeRunner,
      descriptor,
      { target: 'k8s', app: '.', secrets: ['BETTER_AUTH_SECRET', 'DATABASE_URL'] } as DeployConfig,
      { dir } as DeployFlags,
    );
    assert.deepEqual(planCheck.secrets.present, ['BETTER_AUTH_SECRET']);
    assert.deepEqual(planCheck.secrets.missing, ['DATABASE_URL']);
    assert.ok(planCheck.refusals.some((r) => r.includes('DATABASE_URL')));
  });

  test('deploy doctor checks kubectl, non-root securityContext, /readyz probes, and secret placeholders', async (t) => {
    const root = makeTempDir(t, 'mistri-k8s-doctor-');
    const dir = join(root, 'deploy', 'k8s');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'Dockerfile'), HARDENED_DOCKERFILE);

    const files = k8sAdapter.initFiles({
      app: '.',
      dir,
      appName: 'inventory',
      image: 'ghcr.io/acme/inventory',
      configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
      force: true,
    });
    for (const f of files) writeFileSync(f.path, f.content);

    // 1. Passing doctor check
    const okReport = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'k8s',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
      },
      exec: async (cmd, args) => {
        assert.equal(cmd, 'kubectl');
        assert.deepEqual(args, ['version', '--client']);
        return { code: 0, stdout: 'Client Version: v1.31.0\n', stderr: '' };
      },
    });
    assert.equal(okReport.ok, true, formatDeployDoctorReport(okReport));
    assert.equal(okReport.target, 'k8s');
    assert.ok(okReport.checks.some((c) => c.id === 'target.k8s.contract' && c.status === 'pass'));
    assert.ok(okReport.checks.some((c) => c.id === 'target.k8s.security-context' && c.status === 'pass'));
    assert.ok(okReport.checks.some((c) => c.id === 'target.k8s.probes' && c.status === 'pass'));
    assert.ok(okReport.checks.some((c) => c.id === 'target.k8s.secrets-placeholder' && c.status === 'pass'));
    assert.ok(okReport.checks.some((c) => c.id === 'target.k8s.cli' && c.status === 'pass'));
    assert.ok(!JSON.stringify(okReport).includes(VALID_SECRET));
    assert.ok(!JSON.stringify(okReport).includes(VALID_DB_PW));

    // 2. Failing doctor check: root securityContext + bad probe + baked real secret
    const brokenManifests = readFileSync(join(dir, K8S_MANIFESTS_FILE), 'utf8')
      .replaceAll('runAsNonRoot: true', 'runAsNonRoot: false')
      .replaceAll('runAsUser: 1000', 'runAsUser: 0')
      .replace('path: /readyz', 'path: /bad-probe');
    writeFileSync(join(dir, K8S_MANIFESTS_FILE), brokenManifests);
    const leakedSecretYaml = renderK8sSecretTemplate(k8sAdapter.describe(dir).meta.spec as K8sSpec, ['BETTER_AUTH_SECRET']).replace(
      'REPLACE_WITH_BETTER_AUTH_SECRET',
      VALID_SECRET,
    );
    writeFileSync(join(dir, K8S_SECRET_TEMPLATE_FILE), leakedSecretYaml);

    const failReport = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'k8s',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
      },
      exec: async () => ({ code: 127, stdout: '', stderr: 'not found' }),
    });
    assert.equal(failReport.ok, false);
    assert.ok(failReport.checks.some((c) => c.id === 'target.k8s.security-context' && c.status === 'fail'));
    assert.ok(failReport.checks.some((c) => c.id === 'target.k8s.probes' && c.status === 'fail'));
    assert.ok(failReport.checks.some((c) => c.id === 'target.k8s.secrets-placeholder' && c.status === 'fail'));
    assert.ok(failReport.checks.some((c) => c.id === 'target.k8s.cli' && c.status === 'warn'));
    assert.ok(!JSON.stringify(failReport).includes(VALID_SECRET), 'failing doctor report must never leak baked secret');
  });
});

describe('Part C — Local Container / Runtime Contract Verifier (mistri deploy verify --local)', () => {
  test('CLI arg parsing handles --local, --url, --timeout, --env, --json and rejects invalid values', () => {
    const parsed = parseDeployArgs(
      ['verify', '--local', '--url', 'http://127.0.0.1:4111/', '--env', 'staging', '--timeout', '5000', '--json'],
      () => undefined,
    );
    assert.deepEqual(parsed.words, ['verify']);
    assert.equal(parsed.flags.local, true);
    assert.equal(parsed.flags.url, 'http://127.0.0.1:4111');
    assert.equal(parsed.flags.env, 'staging');
    assert.equal(parsed.flags.timeoutMs, 5000);
    assert.equal(parsed.flags.json, true);

    assert.throws(() => parseDeployArgs(['verify', '--url', 'not-a-url'], () => undefined), /--url takes a valid/);
    assert.throws(() => parseDeployArgs(['verify', '--url', 'ftp://example.com'], () => undefined), /must use http:\/\/ or https:\/\//);
    assert.throws(() => parseDeployArgs(['verify', '--timeout', '0'], () => undefined), /--timeout takes a positive/);
    assert.throws(() => parseDeployArgs(['verify', '--timeout', '-10'], () => undefined), /--timeout takes a positive/);
  });

  test('passes all 5 contract checks against a production-hardened local HTTP server (including open SSE /api/live and --json CLI)', async (t) => {
    const { origin } = await startHttpServer(t, (req, res) => {
      if (req.method === 'GET' && req.url === '/readyz') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(JSON.stringify({ ok: true, build: 'b1' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'",
        });
        res.end('<!doctype html><html><body>ok</body></html>');
        return;
      }
      if (req.method === 'GET' && req.url === '/api/auth/get-session') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ session: null }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/update') {
        // Strictly refuse foreign Origin without ACAO reflection.
        res.writeHead(403, {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(JSON.stringify({ error: 'forbidden_origin' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/live') {
        // Keep SSE stream open to verify the contract checker cancels it without hanging.
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.write(': ping\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // Human-readable table output via CLI
    const tableRun = await captureConsole(() => runDeployCommand(['verify', '--local', '--url', origin, '--timeout', '5000']));
    assert.equal(tableRun.value, 0, tableRun.out.join('\n'));
    const tableText = tableRun.out.join('\n');
    assert.match(tableText, /PASS/);
    assert.match(tableText, /readyz/);
    assert.match(tableText, /landing/);
    assert.match(tableText, /auth-session/);
    assert.match(tableText, /csrf-cors/);
    assert.match(tableText, /live/);

    // Machine-readable JSON output via CLI
    const jsonRun = await captureConsole(() => runDeployCommand(['verify', '--local', '--url', origin, '--env', 'staging', '--json']));
    assert.equal(jsonRun.value, 0, jsonRun.out.join('\n'));
    const report = JSON.parse(jsonRun.out.join('\n'));
    assert.equal(report.command, 'deploy-verify');
    assert.equal(report.ok, true);
    assert.equal(report.local, true);
    assert.equal(report.environment, 'staging');
    assert.equal(report.origin, origin);
    assert.equal(report.summary.total, 5);
    assert.equal(report.summary.pass, 5);
    assert.equal(report.summary.fail, 0);
    for (const check of report.checks) {
      assert.equal(check.status, 'pass');
      assert.equal(typeof check.latencyMs, 'number');
    }

    // Also verifies bootLocal lifecycle (boots and closes cleanly)
    let closed = false;
    const bootReport = await runDeployVerify({
      local: true,
      bootLocal: async () => ({
        url: origin,
        close: async () => {
          closed = true;
        },
      }),
    });
    assert.equal(bootReport.ok, true);
    assert.equal(closed, true);
  });

  test('fails with non-zero exit when server returns 503 /readyz, omits nosniff/CSP, caches session, reflects foreign CORS, or 500s /api/live', async (t) => {
    const { origin } = await startHttpServer(t, (req, res) => {
      if (req.url === '/readyz') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>no security headers</html>');
        return;
      }
      if (req.url === '/api/auth/get-session') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' });
        res.end(JSON.stringify({ session: { user: 'alice' } }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/update') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': req.headers.origin ?? '*',
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/live') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('internal error');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const failRun = await captureConsole(() => runDeployCommand(['verify', '--local', '--url', origin, '--json']));
    assert.equal(failRun.value, 1);
    const report = JSON.parse(failRun.out.join('\n'));
    assert.equal(report.ok, false);
    assert.equal(report.summary.fail, 5);
    assert.equal(report.summary.pass, 0);

    const byId = Object.fromEntries(report.checks.map((c: { id: string; message: string }) => [c.id, c]));
    assert.match(byId.readyz.message, /expected HTTP 200, got 503/);
    assert.match(byId.readyz.message, /nosniff/);
    assert.match(byId.landing.message, /Content-Security-Policy/);
    assert.match(byId['auth-session'].message, /Cache-Control/);
    assert.match(byId['csrf-cors'].message, /leaked Access-Control-Allow-Origin: https:\/\/evil\.example/);
    assert.match(byId.live.message, /HTTP 500/);

    const formatted = formatDeployVerifyReport(report);
    assert.match(formatted, /FAIL/);
    assert.match(formatted, /hint:/);
  });

  test('supports /api/session fallback and 204/401 /api/live postures', async (t) => {
    const { origin } = await startHttpServer(t, (req, res) => {
      if (req.url === '/readyz') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
        res.end('{"ok":true}');
        return;
      }
      if (req.url === '/') {
        res.writeHead(302, {
          Location: '/login',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'",
        });
        res.end();
        return;
      }
      if (req.url === '/api/auth/get-session') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url === '/api/session') {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end('{"error":"unauthenticated"}');
        return;
      }
      if (req.method === 'POST' && req.url === '/api/update') {
        res.writeHead(401, { 'X-Content-Type-Options': 'nosniff' });
        res.end();
        return;
      }
      if (req.url === '/api/live') {
        res.writeHead(204, { 'X-Content-Type-Options': 'nosniff' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const report = await runDeployVerify({ url: origin, local: true });
    assert.equal(report.ok, true, formatDeployVerifyReport(report));
    assert.equal(report.summary.pass, 5);
    const authCheck = report.checks.find((c) => c.id === 'auth-session');
    assert.equal(authCheck?.path, '/api/session');
    const liveCheck = report.checks.find((c) => c.id === 'live');
    assert.equal(liveCheck?.httpStatus, 204);
  });
});
