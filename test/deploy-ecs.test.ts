/**
 * `mistri deploy` AWS ECS Fargate target adapter tests (packages/mistri/src/server/deploy/targets/ecs.ts).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { runDeployCommand } from '../packages/mistri/src/server/deploy/command.js';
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
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-ecs-')));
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

interface EcsScript {
  secrets?: string[];
  secretArns?: Record<string, string>;
  pending?: PendingMigration[];
  taskDefArn?: string;
  rolloutState?: string;
  rolloutStateReason?: string;
  describeSequence?: Array<
    Array<{
      status: string;
      taskDefinition: string;
      runningCount: number;
      desiredCount: number;
      rolloutState: string;
      rolloutStateReason?: string;
      updatedAt?: string;
    }>
  >;
  readyz?: Array<HttpAnswer | { error: string }>;
}

function fakeEcs(script: EcsScript = {}, rows: DeployRow[] = []) {
  const calls: string[] = [];
  const said: string[] = [];
  let clock = 1_800_000_000_000;
  let ids = 0;
  let polls = 0;
  let describePolls = 0;
  let deployId = '';
  let registeredTaskDef: Record<string, unknown> | undefined;

  const runner: DeployRunner = {
    say: (line) => said.push(line),
    confirm: async () => (calls.push('confirm'), true),
    async wrangler(): Promise<Exec> {
      throw new Error('wrangler should not be called for ECS');
    },
    async exec(command, args, options): Promise<Exec> {
      calls.push(`${command} ${args.slice(0, 4).join(' ')}${options.stdin ? ' [stdin]' : ''}`);
      if (command === 'aws' && args[0] === 'secretsmanager' && args[1] === 'list-secrets') {
        const names = script.secrets ?? ['shop/BETTER_AUTH_SECRET', 'shop/APP_DB_PASSWORD'];
        return {
          code: 0,
          stdout: JSON.stringify({
            SecretList: names.map((Name) => ({
              Name,
              ...(script.secretArns?.[Name] ? { ARN: script.secretArns[Name] } : {}),
            })),
          }),
          stderr: '',
        };
      }
      if (command === 'aws' && args[0] === 'ecr' && args[1] === 'get-login-password') {
        return { code: 0, stdout: 'ecr-pass-token\n', stderr: '' };
      }
      if (command === 'docker' && args[0] === 'login') {
        return { code: 0, stdout: 'Login Succeeded\n', stderr: '' };
      }
      if (command === 'docker' && args[0] === 'buildx') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (command === 'aws' && args[0] === 'ecs' && args[1] === 'register-task-definition') {
        const idx = args.indexOf('--cli-input-json');
        if (idx >= 0) {
          registeredTaskDef = JSON.parse(args[idx + 1]!) as Record<string, unknown>;
          const env = (registeredTaskDef.containerDefinitions as Array<{ environment?: Array<{ name: string; value: string }> }>)[0]
            ?.environment;
          deployId = env?.find((e) => e.name === 'MISTRI_DEPLOY_ID')?.value ?? '';
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            taskDefinition: { taskDefinitionArn: script.taskDefArn ?? 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:7' },
          }),
          stderr: '',
        };
      }
      if (command === 'aws' && args[0] === 'ecs' && args[1] === 'update-service') {
        calls.push(`update-service:${args[args.indexOf('--task-definition') + 1]}`);
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (command === 'aws' && args[0] === 'ecs' && args[1] === 'describe-services') {
        const deployments = script.describeSequence
          ? script.describeSequence[Math.min(describePolls++, script.describeSequence.length - 1)]
          : [
              {
                status: 'PRIMARY',
                taskDefinition: script.taskDefArn ?? 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:7',
                runningCount: 1,
                desiredCount: 1,
                rolloutState: script.rolloutState ?? 'IN_PROGRESS',
                rolloutStateReason: script.rolloutStateReason,
                updatedAt: '2026-12-04T00:00:00Z',
              },
            ];
        return {
          code: 0,
          stdout: JSON.stringify({ services: [{ deployments }] }),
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
    newId: () => `20000000-0000-0000-0000-00000000000${++ids}`,
    env: () => undefined,
    git: async () => ({ sha: 'fedcba9876543210', dirty: false }),
    operator: () => 'ops@ci',
    check: async () => ({ problems: [], connections: [] }),
    build: async () => (calls.push('build'), { out: 'build/shop', buildId: 'build-new' }),
    migrations: {
      pending: async () => ({ files: script.pending ?? [], problems: [] }),
      up: async () => (calls.push('migrate'), (script.pending ?? []).map((f) => f.script)),
    },
    ledger: async () => memoryLedger(rows),
  };
  return { runner, calls, said, rows, getRegisteredTaskDef: () => registeredTaskDef };
}

async function run(argv: string[], script?: EcsScript, rows?: DeployRow[]) {
  const made = fakeEcs(script, rows);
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

function configureEcs(patch: Record<string, unknown> = {}) {
  const file = join(dir, 'deploy/ecs/ecs.json');
  const current = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(
    file,
    JSON.stringify(
      {
        ...current,
        image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/shop',
        executionRoleArn: 'arn:aws:iam::123456789012:role/ecsTaskExecutionRole',
        taskRoleArn: 'arn:aws:iam::123456789012:role/shop-task-role',
        url: 'https://shop.example.com',
        ...patch,
      },
      null,
      2,
    ),
  );
}

test('init ecs scaffolds deploy/ecs with Fargate ARM64, stopTimeout 30, and task definition template', async () => {
  const res = await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  assert.equal(res.code, 0, res.printed.join('\n'));
  assert.ok(existsSync('deploy/ecs/mistri-deploy.json'));
  assert.ok(existsSync('deploy/ecs/ecs.json'));
  assert.ok(existsSync('deploy/ecs/task-definition.template.json'));

  const deployCfg = JSON.parse(readFileSync('deploy/ecs/mistri-deploy.json', 'utf8'));
  assert.equal(deployCfg.target, 'ecs');
  assert.deepEqual(deployCfg.secrets, ['BETTER_AUTH_SECRET', 'APP_DB_PASSWORD']);

  const spec = JSON.parse(readFileSync('deploy/ecs/ecs.json', 'utf8'));
  assert.equal(spec.arch, 'ARM64');
  assert.equal(spec.stopTimeout, 30);
  assert.equal(spec.vars.MISTRI_SHUTDOWN_GRACE, '20');
  assert.equal(spec.vars.MISTRI_TRUST_PROXY, '10.0.0.0/16');

  const taskDef = JSON.parse(readFileSync('deploy/ecs/task-definition.template.json', 'utf8'));
  assert.equal(taskDef.runtimePlatform.cpuArchitecture, 'ARM64');
  assert.deepEqual(taskDef.requiresCompatibilities, ['FARGATE']);
  assert.equal(taskDef.containerDefinitions[0].stopTimeout, 30);
  assert.equal(taskDef.containerDefinitions[0].secrets.length, 2);
});

test('ecs plan refuses placeholder account id, invalid Fargate cpu/memory, stopTimeout overrun, and missing secrets', async () => {
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  const placeholder = await run(['--dry-run']);
  assert.equal(placeholder.code, 7);
  assert.match(placeholder.said.join('\n'), /YOUR_AWS_ACCOUNT_ID/);

  configureEcs({
    cpu: '512',
    memory: '512',
    desiredCount: 0,
    stopTimeout: 15,
    vars: { MISTRI_PUBLIC_URL: 'https://shop.example.com', MISTRI_DRAIN_DELAY: '5', MISTRI_SHUTDOWN_GRACE: '12' },
  });
  const bad = await run(['--dry-run'], { secrets: ['shop/BETTER_AUTH_SECRET'] });
  assert.equal(bad.code, 7);
  const text = bad.said.join('\n');
  assert.match(text, /not a valid Fargate size/);
  assert.match(text, /desiredCount is 0/);
  assert.match(text, /stopTimeout is 15s/);
  assert.match(text, /secret shop\/APP_DB_PASSWORD is not in AWS Secrets Manager/);
});

test('ecs rejects a healthy endpoint serving the wrong build after a push', async () => {
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureEcs();
  const rows: DeployRow[] = [];
  const stale = JSON.stringify({ status: 'ok', deploy: '20000000-0000-0000-0000-000000000001', build: 'previous' });
  const result = await run(['--yes'], { readyz: [{ status: 200, headers: {}, body: stale }] }, rows);
  assert.equal(result.code, 1);
  assert.equal(rows[0].result, 'failed');
  assert.match(rows[0].note ?? '', /never reported the new fingerprint/);
  assert.match(rows[0].note ?? '', /mistri deploy verify/);
  assert.ok(result.calls.filter((call) => call.endsWith('/readyz')).length > 1);
});

test('ecs full deploy logs into ECR, pushes ARM64 image, registers task definition with MISTRI_DEPLOY_ID, updates service, and verifies /readyz', async () => {
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureEcs();
  const rows: DeployRow[] = [];
  const res = await run(
    ['--yes', '--backup-check', 'check-backup'],
    {
      pending: [{ script: 'V2__add.sql', sql: 'ALTER TABLE t ADD COLUMN c int;\n' }],
      taskDefArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:9',
    },
    rows,
  );
  assert.equal(res.code, 0, res.said.join('\n'));
  assert.ok(res.calls.some((c) => c.startsWith('aws ecr get-login-password')));
  assert.ok(res.calls.some((c) => c.startsWith('docker login --username AWS') && c.includes('[stdin]')));
  assert.ok(res.calls.some((c) => c.startsWith('docker buildx build --platform')));
  assert.ok(res.calls.some((c) => c === 'update-service:arn:aws:ecs:us-east-1:123456789012:task-definition/shop:9'));

  const taskDef = res.getRegisteredTaskDef() as {
    containerDefinitions: Array<{ image: string; environment: Array<{ name: string; value: string }> }>;
  };
  assert.equal(taskDef.containerDefinitions[0].image, '123456789012.dkr.ecr.us-east-1.amazonaws.com/shop:fedcba987654');
  assert.equal(
    taskDef.containerDefinitions[0].environment.find((e) => e.name === 'MISTRI_DEPLOY_ID')?.value,
    '20000000-0000-0000-0000-000000000001',
  );
  assert.equal(rows[0].result, 'ok');
  assert.equal(rows[0].workerVersion, 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:9');
});

test('ecs roll fast-fails immediately when ECS circuit breaker reports rolloutState FAILED', async () => {
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureEcs();
  const rows: DeployRow[] = [];
  const res = await run(
    ['--yes'],
    {
      rolloutState: 'FAILED',
      rolloutStateReason: 'ECS deployment circuit breaker: tasks failed to start.',
    },
    rows,
  );
  assert.equal(res.code, 1);
  assert.match(res.said.join('\n'), /ECS deployment rollout FAILED.*circuit breaker/);
  assert.equal(rows[0].result, 'failed');
});

test('ecs status, logs, and rollback work cleanly', async () => {
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureEcs();
  const rows: DeployRow[] = [
    {
      id: '22222222-0000-0000-0000-000000000002',
      startedAt: '2026-12-04T02:00:00.000Z',
      finishedAt: '2026-12-04T02:01:00.000Z',
      operator: 'ops@ci',
      gitSha: 'bbbbbb',
      buildId: 'build-2',
      workerVersion: 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:8',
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
      workerVersion: 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:7',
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
  assert.match(st.said.join('\n'), /AWS ECS Fargate \(shop-cluster\/shop\)/);
  assert.match(st.said.join('\n'), /PRIMARY/);

  const lg = await run(['logs'], {}, rows);
  assert.equal(lg.code, 0);
  assert.ok(lg.calls.some((c) => c.startsWith('aws logs tail /ecs/shop')));

  const targetId = rows[1].id;
  const rb = await run(
    ['rollback', '--yes'],
    {
      readyz: [{ status: 200, headers: {}, body: JSON.stringify({ status: 'ok', deploy: targetId, build: 'build-1' }) }],
    },
    rows,
  );
  assert.equal(rb.code, 0, rb.said.join('\n'));
  assert.ok(rb.calls.includes('update-service:arn:aws:ecs:us-east-1:123456789012:task-definition/shop:7'));
  assert.equal(rows[0].rollbackOf, targetId);
  assert.equal(rows[0].result, 'ok');
});

test('ecs validates taskRoleArn placeholder, stopTimeout > 120, and missing MISTRI_TRUST_PROXY warning', async () => {
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  configureEcs({
    taskRoleArn: 'arn:aws:iam::YOUR_AWS_ACCOUNT_ID:role/shop-task-role',
    stopTimeout: 180,
    vars: { MISTRI_PUBLIC_URL: 'https://shop.example.com', MISTRI_DRAIN_DELAY: '5', MISTRI_SHUTDOWN_GRACE: '20' },
  });
  const bad = await run(['--dry-run']);
  assert.equal(bad.code, 7);
  const text = bad.said.join('\n');
  assert.match(text, /YOUR_AWS_ACCOUNT_ID/);
  assert.match(text, /stopTimeout \(180s\) must be an integer between 2 and 120/);
  assert.match(text, /do not set MISTRI_TRUST_PROXY/);
});

test('ecs syncs spec edits, resolves full Secrets Manager ARNs (with optional rotation secrets), checks MISTRI_BASE_PATH healthCheck, and waits for multi-task rollout COMPLETED', async () => {
  await run(['init', 'ecs', '--app', 'apps/shop', '--config', 'mistri.json']);
  const deployFile = join(dir, 'deploy/ecs/mistri-deploy.json');
  const deployCfg = JSON.parse(readFileSync(deployFile, 'utf8'));
  deployCfg.optionalSecrets = ['MISTRI_FORM_KEY_PREVIOUS', 'MISTRI_SECRETS_KEY_PREVIOUS'];
  writeFileSync(deployFile, JSON.stringify(deployCfg, null, 2));

  configureEcs({
    cpu: '1024',
    memory: '2048',
    arch: 'X86_64',
    desiredCount: 2,
    stopTimeout: 45,
    vars: {
      MISTRI_PUBLIC_URL: 'https://shop.example.com/app',
      MISTRI_BASE_PATH: '/app',
      MISTRI_TRUST_PROXY: '10.0.0.0/16',
      MISTRI_DRAIN_DELAY: '10',
      MISTRI_SHUTDOWN_GRACE: '25',
    },
  });

  const taskDefArn = 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:11';
  const rows: DeployRow[] = [];
  const res = await run(
    ['--yes'],
    {
      taskDefArn,
      secrets: ['shop/BETTER_AUTH_SECRET', 'shop/APP_DB_PASSWORD', 'shop/MISTRI_SECRETS_KEY_PREVIOUS'],
      secretArns: {
        'shop/BETTER_AUTH_SECRET': 'arn:aws:secretsmanager:us-east-1:123456789012:secret:shop/BETTER_AUTH_SECRET-AbCdEf',
        'shop/APP_DB_PASSWORD': 'arn:aws:secretsmanager:us-east-1:123456789012:secret:shop/APP_DB_PASSWORD-GhIjKl',
        'shop/MISTRI_SECRETS_KEY_PREVIOUS': 'arn:aws:secretsmanager:us-east-1:123456789012:secret:shop/MISTRI_SECRETS_KEY_PREVIOUS-MnOpQr',
      },
      describeSequence: [
        [
          { status: 'PRIMARY', taskDefinition: taskDefArn, runningCount: 1, desiredCount: 2, rolloutState: 'IN_PROGRESS' },
          {
            status: 'ACTIVE',
            taskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/shop:10',
            runningCount: 2,
            desiredCount: 2,
            rolloutState: 'COMPLETED',
          },
        ],
        [{ status: 'PRIMARY', taskDefinition: taskDefArn, runningCount: 2, desiredCount: 2, rolloutState: 'COMPLETED' }],
      ],
      readyz: [
        {
          status: 200,
          headers: {},
          body: JSON.stringify({ status: 'ok', deploy: '20000000-0000-0000-0000-000000000001', build: 'build-new' }),
        },
      ],
    },
    rows,
  );
  assert.equal(res.code, 0, res.said.join('\n'));
  const describeCalls = res.calls.filter((c) => c.startsWith('aws ecs describe-services'));
  assert.equal(describeCalls.length, 2, 'must wait for multi-task rolloutState COMPLETED even after /readyz reports new deploy');

  const taskDef = res.getRegisteredTaskDef() as {
    cpu: string;
    memory: string;
    runtimePlatform: { cpuArchitecture: string };
    containerDefinitions: Array<{
      stopTimeout: number;
      healthCheck: { command: string[] };
      environment: Array<{ name: string; value: string }>;
      secrets: Array<{ name: string; valueFrom: string }>;
    }>;
  };
  assert.equal(taskDef.cpu, '1024');
  assert.equal(taskDef.memory, '2048');
  assert.equal(taskDef.runtimePlatform.cpuArchitecture, 'X86_64');
  assert.equal(taskDef.containerDefinitions[0].stopTimeout, 45);
  assert.match(taskDef.containerDefinitions[0].healthCheck.command.join(' '), /MISTRI_BASE_PATH/);
  assert.deepEqual(taskDef.containerDefinitions[0].secrets, [
    { name: 'BETTER_AUTH_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:shop/BETTER_AUTH_SECRET-AbCdEf' },
    { name: 'APP_DB_PASSWORD', valueFrom: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:shop/APP_DB_PASSWORD-GhIjKl' },
    {
      name: 'MISTRI_SECRETS_KEY_PREVIOUS',
      valueFrom: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:shop/MISTRI_SECRETS_KEY_PREVIOUS-MnOpQr',
    },
  ]);
  assert.equal(taskDef.containerDefinitions[0].environment.find((e) => e.name === 'MISTRI_BASE_PATH')?.value, '/app');
});
