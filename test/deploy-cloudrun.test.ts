/**
 * `mistri deploy` Google Cloud Run target adapter tests (packages/mistri/src/server/deploy/targets/cloudrun.ts).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { runDeployCommand } from '../packages/mistri/src/server/deploy/command.js';
import { formatGcloudKeyValues } from '../packages/mistri/src/server/deploy/targets/cloudrun.js';
import type {
  DeployLedger,
  DeployRow,
  DeployRunner,
  Exec,
  HttpAnswer,
  PendingMigration,
} from '../packages/mistri/src/server/deploy/types.js';

let dir: string;
let cwd: string;

beforeEach(() => {
  cwd = process.cwd();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-cloudrun-')));
  process.chdir(dir);
  writeFileSync('mistri.json', JSON.stringify({ connections: [{ url: 'postgres://u:${APP_DB_PASSWORD}@h/db' }] }));
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

function memoryLedger(rows: DeployRow[]): DeployLedger {
  return {
    async ensure() {},
    async start(row) {
      rows.unshift({ ...row });
    },
    async finish(id, patch) {
      Object.assign(
        rows.find((row) => row.id === id)!,
        patch,
      );
    },
    async recent(limit) {
      return rows.slice(0, limit);
    },
    async close() {},
  };
}

interface CloudRunScript {
  secrets?: string[];
  pending?: PendingMigration[];
  revision?: string;
  revisions?: Array<{
    metadata: { name: string; creationTimestamp: string };
    status: { conditions: Array<{ type: string; status: string }> };
  }>;
  readyz?: Array<HttpAnswer | { error: string }>;
  dockerFails?: boolean;
}

function fakeCloudRun(script: CloudRunScript = {}, rows: DeployRow[] = []) {
  const calls: string[] = [];
  const said: string[] = [];
  let clock = 1_800_000_000_000;
  let ids = 0;
  let polls = 0;
  let deployId = '';

  const runner: DeployRunner = {
    say: (line) => said.push(line),
    confirm: async () => (calls.push('confirm'), true),
    async wrangler(): Promise<Exec> {
      throw new Error('wrangler should not be called for Cloud Run');
    },
    async exec(command, args): Promise<Exec> {
      calls.push(`${command} ${args.join(' ')}`);
      if (command === 'gcloud' && args[0] === 'secrets' && args[1] === 'list') {
        const names = script.secrets ?? ['BETTER_AUTH_SECRET', 'APP_DB_PASSWORD'];
        return {
          code: 0,
          stdout: JSON.stringify(names.map((name) => ({ name: `projects/123/secrets/${name}` }))),
          stderr: '',
        };
      }
      if (command === 'docker' && args[0] === 'buildx') {
        return script.dockerFails ? { code: 1, stdout: '', stderr: 'build failed' } : { code: 0, stdout: '', stderr: '' };
      }
      if (command === 'gcloud' && args[0] === 'run' && args[1] === 'deploy') {
        const envFlag = args.indexOf('--update-env-vars');
        if (envFlag >= 0) {
          const m = /MISTRI_DEPLOY_ID=([^,]+)/.exec(args[envFlag + 1] ?? '');
          if (m) deployId = m[1];
        }
        return {
          code: 0,
          stdout: JSON.stringify({ status: { latestCreatedRevisionName: script.revision ?? 'shop-00002-abc' } }),
          stderr: '',
        };
      }
      if (command === 'gcloud' && args[0] === 'run' && args[1] === 'services' && args[2] === 'update-traffic') {
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (command === 'gcloud' && args[0] === 'run' && args[1] === 'revisions' && args[2] === 'list') {
        return {
          code: 0,
          stdout: JSON.stringify(
            script.revisions ?? [
              {
                metadata: { name: 'shop-00002-abc', creationTimestamp: '2026-12-04T00:00:00Z' },
                status: { conditions: [{ type: 'Ready', status: 'True' }] },
              },
            ],
          ),
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    async http(url) {
      calls.push(`GET ${url}`);
      if (url.endsWith('/readyz')) {
        const answers = script.readyz ?? [
          { status: 200, headers: {}, body: JSON.stringify({ status: 'ok', deploy: 'old', build: 'build-old' }) },
          { status: 200, headers: {}, body: JSON.stringify({ status: 'ok', deploy: deployId, build: 'build-new' }) },
        ];
        return answers[Math.min(polls++, answers.length - 1)];
      }
      if (url.endsWith('/app.js')) return { status: 200, headers: {}, body: '' };
      return { status: 200, headers: {}, body: '<script type="module" src="/app.js"></script>' };
    },
    async hook(command) {
      calls.push(`hook ${command}`);
      return 0;
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    newId: () => `10000000-0000-0000-0000-00000000000${++ids}`,
    env: () => undefined,
    git: async () => ({ sha: 'abcdef1234567890', dirty: false }),
    operator: () => 'ops@ci',
    check: async () => ({ problems: [], connections: [] }),
    build: async () => (calls.push('build'), { out: 'build/shop', buildId: 'build-new' }),
    migrations: {
      pending: async () => ({ files: script.pending ?? [], problems: [] }),
      up: async () => (calls.push('migrate'), (script.pending ?? []).map((f) => f.script)),
    },
    ledger: async () => memoryLedger(rows),
  };
  return { runner, calls, said, rows };
}

async function run(argv: string[], script?: CloudRunScript, rows?: DeployRow[]) {
  const made = fakeCloudRun(script, rows);
  const printed: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => printed.push(a.join(' '));
  console.error = (...a: unknown[]) => printed.push(a.join(' '));
  try {
    const code = await runDeployCommand(argv, {
      runner: async () => made.runner,
      env: () => undefined,
      appName: async () => 'Shop',
    });
    return { code, ...made, printed };
  } finally {
    console.log = log;
    console.error = error;
  }
}

function configureCloudRun(patch: Record<string, unknown> = {}) {
  const file = join(dir, 'deploy/cloudrun/cloudrun.json');
  const current = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(
    file,
    JSON.stringify(
      {
        ...current,
        project: 'my-gcp-project',
        image: 'us-central1-docker.pkg.dev/my-gcp-project/mistri/shop',
        url: 'https://shop.example.com',
        ...patch,
      },
      null,
      2,
    ),
  );
}

test('init cloudrun scaffolds deploy/cloudrun with safe Cloud Run defaults and refuses overwrite without --force', async () => {
  const res = await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  assert.equal(res.code, 0, res.printed.join('\n'));
  assert.ok(existsSync('deploy/cloudrun/mistri-deploy.json'));
  assert.ok(existsSync('deploy/cloudrun/cloudrun.json'));
  assert.ok(existsSync('deploy/cloudrun/service.yaml'));

  const deployCfg = JSON.parse(readFileSync('deploy/cloudrun/mistri-deploy.json', 'utf8'));
  assert.equal(deployCfg.target, 'cloudrun');
  assert.deepEqual(deployCfg.secrets, ['BETTER_AUTH_SECRET', 'APP_DB_PASSWORD']);

  const spec = JSON.parse(readFileSync('deploy/cloudrun/cloudrun.json', 'utf8'));
  assert.equal(spec.minInstances, 1);
  assert.equal(spec.cpuAlwaysAllocated, true);
  assert.equal(spec.vars.MISTRI_TRUST_PROXY_HOPS, '1');
  assert.equal(spec.vars.MISTRI_DRAIN_DELAY, '0');
  assert.equal(spec.vars.MISTRI_SHUTDOWN_GRACE, '8');

  const yaml = readFileSync('deploy/cloudrun/service.yaml', 'utf8');
  assert.match(yaml, /autoscaling\.knative\.dev\/minScale: "1"/);
  assert.match(yaml, /run\.googleapis\.com\/cpu-throttling: "false"/);
  assert.match(yaml, /path: \/readyz/);
  assert.match(yaml, /path: \/healthz/);

  const again = await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  assert.equal(again.code, 1);
  assert.match(again.printed.join('\n'), /already exist.*--force/);
});

test('cloudrun plan refuses placeholder project, minInstances=0, shutdown >= 10s, and missing secrets', async () => {
  await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  const placeholder = await run(['--dry-run']);
  assert.equal(placeholder.code, 7);
  assert.match(placeholder.said.join('\n'), /YOUR_GCP_PROJECT_ID/);

  configureCloudRun({
    minInstances: 0,
    cpuAlwaysAllocated: false,
    vars: { MISTRI_PUBLIC_URL: 'https://shop.example.com', MISTRI_DRAIN_DELAY: '2', MISTRI_SHUTDOWN_GRACE: '8' },
  });
  const bad = await run(['--dry-run'], { secrets: ['BETTER_AUTH_SECRET'] });
  assert.equal(bad.code, 7);
  const text = bad.said.join('\n');
  assert.match(text, /minInstances is 0/);
  assert.match(text, /SIGKILL 10s/);
  assert.match(text, /secret APP_DB_PASSWORD is not in Secret Manager/);
  assert.match(text, /cpuAlwaysAllocated is false/);
});

test('cloudrun rejects a healthy endpoint serving the wrong build after a push', async () => {
  await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureCloudRun();
  const rows: DeployRow[] = [];
  const stale = JSON.stringify({ status: 'ok', deploy: '10000000-0000-0000-0000-000000000001', build: 'previous' });
  const result = await run(['--yes'], { readyz: [{ status: 200, headers: {}, body: stale }] }, rows);
  assert.equal(result.code, 1);
  assert.equal(rows[0].result, 'failed');
  assert.match(rows[0].note ?? '', /never reported the new fingerprint/);
  assert.match(rows[0].note ?? '', /mistri deploy verify/);
  assert.ok(result.calls.filter((call) => call.endsWith('/readyz')).length > 1);
});

test('cloudrun full deploy builds, migrates, pushes linux/amd64 image, deploys revision, verifies /readyz, and records ledger', async () => {
  await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureCloudRun();
  const rows: DeployRow[] = [];
  const res = await run(
    ['--yes', '--backup-check', 'check-backup'],
    {
      pending: [{ script: 'V2__add.sql', sql: 'ALTER TABLE t ADD COLUMN c int;\n' }],
      revision: 'shop-00005-xyz',
    },
    rows,
  );
  assert.equal(res.code, 0, res.said.join('\n'));
  assert.ok(
    res.calls.some((c) =>
      c.startsWith(
        'docker buildx build --platform linux/amd64 -t us-central1-docker.pkg.dev/my-gcp-project/mistri/shop:abcdef123456 --push .',
      ),
    ),
  );
  assert.ok(
    res.calls.some(
      (c) =>
        c.includes('gcloud run deploy shop') &&
        c.includes('--no-cpu-throttling') &&
        c.includes('MISTRI_DEPLOY_ID=10000000-0000-0000-0000-000000000001'),
    ),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result, 'ok');
  assert.equal(rows[0].workerVersion, 'shop-00005-xyz');
  assert.deepEqual(rows[0].migrations, ['V2__add.sql']);
});

test('cloudrun status, logs, and rollback (including contract refusal) work cleanly', async () => {
  await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureCloudRun();
  const rows: DeployRow[] = [
    {
      id: '22222222-0000-0000-0000-000000000002',
      startedAt: '2026-12-04T02:00:00.000Z',
      finishedAt: '2026-12-04T02:01:00.000Z',
      operator: 'ops@ci',
      gitSha: 'bbbbbb',
      buildId: 'build-2',
      workerVersion: 'shop-00002-bbb',
      migrations: [],
      contract: false,
      result: 'ok',
      rollbackOf: null,
      note: null,
    },
    {
      id: '11111111-0000-0000-0000-000000000001',
      startedAt: '2026-12-04T01:00:00.000Z',
      finishedAt: '2026-12-04T01:01:00.000Z',
      operator: 'ops@ci',
      gitSha: 'aaaaaa',
      buildId: 'build-1',
      workerVersion: 'shop-00001-aaa',
      migrations: [],
      contract: false,
      result: 'ok',
      rollbackOf: null,
      note: null,
    },
  ];

  const st = await run(
    ['status'],
    {
      readyz: [{ status: 200, headers: {}, body: JSON.stringify({ status: 'ok', deploy: rows[0].id, build: 'build-2' }) }],
    },
    rows,
  );
  assert.equal(st.code, 0);
  assert.match(st.said.join('\n'), /Google Cloud Run \(newest 5 revisions\)/);
  assert.match(st.said.join('\n'), /shop-00002-abc/);

  const lg = await run(['logs'], {}, rows);
  assert.equal(lg.code, 0);
  assert.ok(lg.calls.includes('gcloud beta run services logs tail shop --project my-gcp-project --region us-central1'));

  const targetId = rows[1].id;
  const rb = await run(
    ['rollback', '--yes'],
    {
      readyz: [{ status: 200, headers: {}, body: JSON.stringify({ status: 'ok', deploy: targetId, build: 'build-1' }) }],
    },
    rows,
  );
  assert.equal(rb.code, 0, rb.said.join('\n'));
  assert.ok(rb.calls.some((c) => c.includes('gcloud run services update-traffic shop') && c.includes('--to-revisions shop-00001-aaa=100')));
  assert.equal(rows[0].rollbackOf, targetId);
  assert.equal(rows[0].result, 'ok');

  // Contract migration after target refuses rollback
  const contractRows: DeployRow[] = [
    {
      ...rows[1],
      id: '33333333-0000-0000-0000-000000000003',
      startedAt: '2026-12-04T03:00:00.000Z',
      contract: true,
      migrations: ['V3__drop.sql'],
    },
    rows[2],
  ];
  const refused = await run(['rollback', '--yes'], {}, contractRows);
  assert.equal(refused.code, 7);
  assert.match(refused.said.join('\n'), /contract migration/);
});

test('multiple initialized targets refuse without --target or --dir', async () => {
  await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  const ambiguous = await run(['status']);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.printed.join('\n'), /multiple deploy targets are initialized.*--target/);
});

test('formatGcloudKeyValues escapes commas using gcloud custom delimiter syntax', () => {
  assert.equal(
    formatGcloudKeyValues([
      ['A', '1'],
      ['B', 'two'],
    ]),
    'A=1,B=two',
  );
  assert.equal(
    formatGcloudKeyValues([
      ['MISTRI_ALLOWED_HOSTS', 'a.example.com,b.example.com'],
      ['MISTRI_DEPLOY_ID', 'dep-1'],
    ]),
    '^@^MISTRI_ALLOWED_HOSTS=a.example.com,b.example.com@MISTRI_DEPLOY_ID=dep-1',
  );
});

test('cloudrun validates maxInstances, timeoutSeconds, proxy-trust conflicts, and passes port/timeout/escaped env/optional secrets', async () => {
  await run(['init', 'cloudrun', '--app', 'apps/shop', '--config', 'mistri.json']);
  const spec = JSON.parse(readFileSync('deploy/cloudrun/cloudrun.json', 'utf8'));
  assert.equal(spec.memory, '1Gi');
  assert.equal(spec.port, 4111);
  assert.equal(spec.timeoutSeconds, 900);
  const yaml = readFileSync('deploy/cloudrun/service.yaml', 'utf8');
  assert.match(yaml, /timeoutSeconds: 900/);
  assert.match(yaml, /containerPort: 4111/);

  configureCloudRun({
    minInstances: 2,
    maxInstances: 1,
    timeoutSeconds: 4000,
    vars: {
      MISTRI_PUBLIC_URL: 'https://shop.example.com',
      MISTRI_TRUST_PROXY_HOPS: '1',
      MISTRI_TRUST_PROXY_CLOUDFLARE: '1',
      MISTRI_DRAIN_DELAY: '0',
      MISTRI_SHUTDOWN_GRACE: '8',
    },
  });
  const bad = await run(['--dry-run']);
  assert.equal(bad.code, 7);
  const badText = bad.said.join('\n');
  assert.match(badText, /maxInstances \(1\) must be >= minInstances \(2\)/);
  assert.match(badText, /timeoutSeconds \(4000\) must be an integer between 1 and 3600/);
  assert.match(badText, /pick one proxy-trust mode/);

  /* Add optional rotation secret to mistri-deploy.json and multi-host comma-separated MISTRI_ALLOWED_HOSTS */
  const deployFile = join(dir, 'deploy/cloudrun/mistri-deploy.json');
  const deployCfg = JSON.parse(readFileSync(deployFile, 'utf8'));
  deployCfg.optionalSecrets = ['MISTRI_FORM_KEY_PREVIOUS', 'MISTRI_SECRETS_KEY_PREVIOUS'];
  writeFileSync(deployFile, JSON.stringify(deployCfg, null, 2));

  configureCloudRun({
    minInstances: 1,
    maxInstances: 3,
    port: 4111,
    timeoutSeconds: 900,
    vars: {
      MISTRI_PUBLIC_URL: 'https://shop.example.com',
      MISTRI_ALLOWED_HOSTS: 'shop.example.com,admin.example.com',
      MISTRI_TRUST_PROXY_HOPS: '1',
      MISTRI_DRAIN_DELAY: '0',
      MISTRI_SHUTDOWN_GRACE: '8',
    },
  });

  const ok = await run(
    ['--yes'],
    {
      secrets: ['BETTER_AUTH_SECRET', 'APP_DB_PASSWORD', 'MISTRI_SECRETS_KEY_PREVIOUS'],
    },
    [],
  );
  assert.equal(ok.code, 0, ok.said.join('\n'));
  const deployCmd = ok.calls.find((c) => c.startsWith('gcloud run deploy shop'));
  assert.ok(deployCmd, 'expected gcloud run deploy call');
  assert.match(deployCmd!, /--port 4111/);
  assert.match(deployCmd!, /--timeout 900/);
  assert.match(deployCmd!, /\^@\^.*MISTRI_ALLOWED_HOSTS=shop\.example\.com,admin\.example\.com/);
  assert.match(deployCmd!, /MISTRI_SECRETS_KEY_PREVIOUS=MISTRI_SECRETS_KEY_PREVIOUS:latest/);
  assert.doesNotMatch(deployCmd!, /MISTRI_FORM_KEY_PREVIOUS=/);
});
