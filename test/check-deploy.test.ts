/**
 * `mistri check --deploy`: each thing that would not survive a replaced
 * container is refused with its fix, and a deployment that is safe passes.
 * The findings are a pure function of what the command read (checkDeploy.ts),
 * so each refusal is tested there; one run of the command holds the wiring:
 * the step, the exit code 7 and the report's schema.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { deployFindings, multiInstanceStartupRefusals, type DeployInput } from '../packages/mistri/src/server/build/checkDeploy.js';
import { parseArgs, replicaCount } from '../packages/engine/src/server/cli/args.js';

const secret = 'x'.repeat(40);
const postgres = { id: 'main', name: 'main', url: 'postgres://u:p@db.example/app' };
const input = (more: Partial<DeployInput> = {}): DeployInput => ({
  app: { id: 'a', connection: 'main' },
  connections: [postgres],
  cache: false,
  env: {},
  ...more,
});
const withAuth = (store?: string): DeployInput['app'] =>
  ({
    id: 'a',
    connection: 'main',
    auth: { providers: ['email'], signUp: 'invite', defaultRole: 'user', rows: 'all', ...(store ? { store } : {}) },
  }) as DeployInput['app'];
const codes = (findings: ReturnType<typeof deployFindings>) => findings.map((finding) => `${finding.severity} ${finding.code}`);

describe('deployFindings', () => {
  test('server timing left on without a token is a warning; with a token, or off, it is clean', () => {
    const found = deployFindings(input({ env: { MISTRI_SERVER_TIMING: '1' } }));
    assert.deepEqual(codes(found), ['warning deploy-server-timing-public']);
    assert.match(found[0].fix, /MISTRI_SERVER_TIMING_TOKEN/);
    assert.deepEqual(deployFindings(input({ env: { MISTRI_SERVER_TIMING: '1', MISTRI_SERVER_TIMING_TOKEN: 'abc' } })), []);
    assert.deepEqual(deployFindings(input({ env: { MISTRI_SERVER_TIMING_TOKEN: 'abc' } })), []);
  });

  test('a network database and no sign-in is clean', () => {
    assert.deepEqual(deployFindings(input()), []);
  });

  test('an App source on a SQLite file is refused, named, with its fix', () => {
    const found = deployFindings(input({ connections: [{ id: 'main', name: 'main', url: '/data/app.db' }] }));
    assert.deepEqual(codes(found), ['error deploy-sqlite-source']);
    assert.match(found[0].message, /"main" is a SQLite file/);
    assert.match(found[0].fix, /postgres:\/\//);
    assert.deepEqual(codes(deployFindings(input({ connections: [{ id: 'main', name: 'main', url: 'sqlite:///data/app.db' }] }))), [
      'error deploy-sqlite-source',
    ]);
  });

  test('every bound source is judged, and a connection the App does not use is not', () => {
    const found = deployFindings(
      input({
        app: { id: 'a', sources: { crm: { connection: 'main', default: true }, legacy: { connection: 'old', default: false } } },
        connections: [postgres, { id: 'old', name: 'old', url: 'legacy.db' }, { id: 'scratch', name: 'scratch', url: 'scratch.db' }],
      }),
    );
    assert.deepEqual(codes(found), ['error deploy-sqlite-source']);
    assert.match(found[0].message, /"old"/);
  });

  test('a reference resolves against the environment: a network URL passes, a file is refused, an unset name is named', () => {
    const referenced = (env: NodeJS.ProcessEnv) =>
      deployFindings(input({ connections: [{ id: 'main', name: 'main', url: '${DATABASE_URL}' }], env }));
    assert.deepEqual(referenced({ DATABASE_URL: 'postgres://db/app' }), []);
    assert.deepEqual(codes(referenced({ DATABASE_URL: 'app.db' })), ['error deploy-sqlite-source']);
    const unset = referenced({});
    assert.deepEqual(codes(unset), ['error deploy-unset-reference']);
    assert.match(unset[0].message, /\$DATABASE_URL/);
  });

  test('an HTTP connection is not a database file', () => {
    assert.deepEqual(deployFindings(input({ connections: [{ id: 'main', name: 'main', url: 'https://api.example', http: {} }] })), []);
  });

  test('the default auth.store is refused', () => {
    const found = deployFindings(input({ app: withAuth(), env: { BETTER_AUTH_SECRET: secret, MISTRI_PUBLIC_URL: 'https://x.example' } }));
    assert.deepEqual(codes(found), ['error deploy-default-auth-store']);
    assert.match(found[0].fix, /postgres:\/\//);
  });

  test('an auth.store on a SQLite file is refused; a PostgreSQL one, by reference or written, is not', () => {
    const env = { BETTER_AUTH_SECRET: secret, MISTRI_PUBLIC_URL: 'https://x.example', AUTH_URL: 'postgres://db/auth' };
    assert.deepEqual(codes(deployFindings(input({ app: withAuth('./auth.db'), env }))), ['error deploy-sqlite-auth-store']);
    assert.deepEqual(deployFindings(input({ app: withAuth('${AUTH_URL}'), env })), []);
    assert.deepEqual(deployFindings(input({ app: withAuth('postgres://db/auth'), env })), []);
    assert.deepEqual(codes(deployFindings(input({ app: withAuth('${NOPE}'), env }))), ['error deploy-unset-reference']);
  });

  test('a missing or short BETTER_AUTH_SECRET is refused, only for an App that signs people in', () => {
    const store = 'postgres://db/auth';
    const base = { MISTRI_PUBLIC_URL: 'https://x.example' };
    assert.deepEqual(codes(deployFindings(input({ app: withAuth(store), env: base }))), ['error deploy-missing-secret']);
    const short = deployFindings(input({ app: withAuth(store), env: { ...base, BETTER_AUTH_SECRET: 'short' } }));
    assert.match(short[0].message, /shorter than 32/);
    assert.deepEqual(deployFindings(input({ app: withAuth(store), env: { ...base, BETTER_AUTH_SECRET: secret } })), []);
    assert.deepEqual(deployFindings(input({ env: {} })), []);
  });

  test('a missing MISTRI_PUBLIC_URL is a warning', () => {
    const found = deployFindings(input({ app: withAuth('postgres://db/auth'), env: { BETTER_AUTH_SECRET: secret } }));
    assert.deepEqual(codes(found), ['warning deploy-public-url']);
  });

  test('per-process rate limits are warned of for several replicas without a cache, and only then', () => {
    assert.deepEqual(codes(deployFindings(input({ replicas: 3 }))), ['warning deploy-per-process-limits']);
    assert.deepEqual(deployFindings(input({ replicas: 3, cache: true })), []);
    assert.deepEqual(deployFindings(input({ replicas: 1 })), []);
    assert.deepEqual(deployFindings(input()), []);
  });

  test("a start's workers are not warned of: they share their primary's counts, and only replicas keep their own", () => {
    assert.deepEqual(deployFindings(input({ workers: 4 })), []);
    const found = deployFindings(input({ replicas: 3, workers: 2 }));
    assert.deepEqual(codes(found), ['warning deploy-per-process-limits']);
    assert.match(found[0].message, /^3 replicas are expected .* 3 times the budget/);
    assert.deepEqual(deployFindings(input({ replicas: 3, workers: 2, cache: true })), []);
  });

  test("a public page's door without MISTRI_FORM_KEY is warned of, and refused for several replicas", () => {
    const doors = {
      id: 'a',
      connection: 'main',
      views: { lobby: { kind: 'page', page: { public: true, commands: ['enrol'] } } },
    } as unknown as DeployInput['app'];
    assert.deepEqual(codes(deployFindings(input({ app: doors }))), ['warning deploy-form-key']);
    assert.deepEqual(codes(deployFindings(input({ app: doors, replicas: 3, cache: true }))), ['error deploy-form-key']);
    // Workers derive one key between them (processKey.ts), so they alone do not make the missing key an error.
    assert.deepEqual(codes(deployFindings(input({ app: doors, workers: 4, cache: true }))), ['warning deploy-form-key']);
    assert.deepEqual(deployFindings(input({ app: doors, replicas: 3, cache: true, env: { MISTRI_FORM_KEY: secret } })), []);
    assert.deepEqual(deployFindings(input({ replicas: 3, cache: true })), [], 'no door, no ticket');
  });

  test('tenant auth.store pointing at the same database as the business connection is refused', () => {
    const tenantApp = {
      id: 'a',
      connection: 'main',
      auth: { providers: ['email'], signUp: 'invite', defaultRole: 'user', rows: 'tenant', store: 'postgres://u:p@db.example/app' },
    } as unknown as DeployInput['app'];
    const env = { BETTER_AUTH_SECRET: secret, MISTRI_PUBLIC_URL: 'https://x.example' };
    assert.deepEqual(codes(deployFindings(input({ app: tenantApp, env }))), ['error deploy-auth-same-db']);
    const separateAuth = { ...tenantApp, auth: { ...tenantApp.auth!, store: 'postgres://u:p@db.example/auth' } };
    assert.deepEqual(deployFindings(input({ app: separateAuth, env })), []);
  });

  test('http MISTRI_PUBLIC_URL is refused unless MISTRI_INSECURE_HTTP_SIGN_IN=1 (then warned)', () => {
    const app = withAuth('postgres://db/auth');
    assert.deepEqual(
      codes(deployFindings(input({ app, env: { BETTER_AUTH_SECRET: secret, MISTRI_PUBLIC_URL: 'http://app.example.com' } }))),
      ['error deploy-insecure-public-url'],
    );
    assert.deepEqual(
      codes(
        deployFindings(
          input({
            app,
            env: { BETTER_AUTH_SECRET: secret, MISTRI_PUBLIC_URL: 'http://app.example.com', MISTRI_INSECURE_HTTP_SIGN_IN: '1' },
          }),
        ),
      ),
      ['warning deploy-insecure-public-url'],
    );
    assert.deepEqual(codes(deployFindings(input({ app, env: { BETTER_AUTH_SECRET: secret, MISTRI_PUBLIC_URL: 'not a url' } }))), [
      'error deploy-insecure-public-url',
    ]);
  });

  test('analytics.store rejects SQLite and unset references, and checks sink keys', () => {
    assert.deepEqual(codes(deployFindings(input({ analytics: { store: './analytics.db' } }))), ['error deploy-sqlite-analytics-store']);
    assert.deepEqual(codes(deployFindings(input({ analytics: { store: '${ANALYTICS_URL}' }, env: {} }))), ['error deploy-unset-reference']);
    assert.deepEqual(
      codes(
        deployFindings(
          input({
            analytics: { store: '${ANALYTICS_URL}', sinks: [{ id: 'ph', key: '${POSTHOG_KEY}' }] },
            env: { ANALYTICS_URL: 'postgres://db/analytics' },
          }),
        ),
      ),
      ['error deploy-unset-reference'],
    );
    assert.deepEqual(
      deployFindings(
        input({
          analytics: { store: '${ANALYTICS_URL}', sinks: [{ id: 'ph', key: '${POSTHOG_KEY}' }] },
          env: { ANALYTICS_URL: 'postgres://db/analytics', POSTHOG_KEY: 'phc_123' },
        }),
      ),
      [],
    );
  });

  test('services check local email log transport and unset ${VAR} references', () => {
    assert.deepEqual(codes(deployFindings(input({ services: [{ kind: 'email', name: 'mail', url: 'log:./mail.log' }] }))), [
      'warning deploy-local-email-log',
    ]);
    assert.deepEqual(
      codes(
        deployFindings(
          input({ services: [{ kind: 'webhook', name: 'crm', url: 'https://crm.example', auth: { bearer: '${CRM_TOKEN}' } }] }),
        ),
      ),
      ['error deploy-unset-reference'],
    );
    assert.deepEqual(
      deployFindings(
        input({
          services: [{ kind: 'webhook', name: 'crm', url: 'https://crm.example', auth: { bearer: '${CRM_TOKEN}' } }],
          env: { CRM_TOKEN: 'tok' },
        }),
      ),
      [],
    );
  });

  test('validate previous support audit keys without exposing them or recommending removal', () => {
    const check = (previous: string) =>
      deployFindings(
        input({
          tenantSupport: true,
          env: { BETTER_AUTH_SECRET: secret, MISTRI_AUDIT_KEY: 'y'.repeat(40), MISTRI_AUDIT_KEY_PREVIOUS: previous },
        }),
      );
    const old = 'z'.repeat(40);
    assert.deepEqual(codes(check(old)), []);
    const invalid = check(old + ',short-secret');
    assert.deepEqual(codes(invalid), ['error deploy-invalid-previous-key']);
    assert.match(JSON.stringify(invalid), /MISTRI_AUDIT_KEY_PREVIOUS/);
    assert.doesNotMatch(JSON.stringify(invalid), /short-secret|zzzz|unset/);
  });

  test('MISTRI_AUDIT_KEY, MISTRI_SECRETS_KEY, and MISTRI_CACHE_KEY rules', () => {
    assert.deepEqual(codes(deployFindings(input({ tenantSupport: true, env: {} }))), ['error deploy-missing-audit-key']);
    assert.deepEqual(codes(deployFindings(input({ tenantSupport: true, env: { BETTER_AUTH_SECRET: secret, MISTRI_AUDIT_KEY: secret } }))), [
      'error deploy-missing-audit-key',
    ]);
    assert.deepEqual(
      deployFindings(input({ tenantSupport: true, env: { BETTER_AUTH_SECRET: secret, MISTRI_AUDIT_KEY: 'y'.repeat(40) } })),
      [],
    );
    assert.deepEqual(codes(deployFindings(input({ oidcForwardTokens: true, env: {} }))), ['error deploy-missing-secrets-key']);
    assert.deepEqual(deployFindings(input({ oidcForwardTokens: true, env: { MISTRI_SECRETS_KEY: secret } })), []);
    assert.deepEqual(codes(deployFindings(input({ cache: true, env: { MISTRI_CACHE_KEY: 'short' } }))), ['error deploy-cache-sealing-key']);
    assert.deepEqual(codes(deployFindings(input({ cache: true, target: 'ecs', env: { MISTRI_TRUST_PROXY: '10.0.0.0/16' } }))), [
      'error deploy-cache-sealing-key',
    ]);
    assert.deepEqual(
      deployFindings(input({ cache: true, target: 'ecs', env: { MISTRI_TRUST_PROXY: '10.0.0.0/16', MISTRI_CACHE_KEY: secret } })),
      [],
    );
  });

  test('bucket credentials, proxy trust, and Cloud Run 10s shutdown budget', () => {
    assert.deepEqual(codes(deployFindings(input({ fileBuckets: true, env: {} }))), ['warning deploy-bucket-credentials']);
    assert.deepEqual(
      deployFindings(input({ fileBuckets: true, env: { MISTRI_S3_ACCESS_KEY_ID: 'ak', MISTRI_S3_SECRET_ACCESS_KEY: 'sk' } })),
      [],
    );
    assert.deepEqual(deployFindings(input({ fileBuckets: true, target: 'ecs', env: { MISTRI_TRUST_PROXY: '10.0.0.0/16' } })), []);

    assert.deepEqual(codes(deployFindings(input({ env: { MISTRI_TRUST_PROXY_HOPS: '1', MISTRI_TRUST_PROXY_CLOUDFLARE: '1' } }))), [
      'error deploy-trust-proxy',
    ]);
    assert.deepEqual(codes(deployFindings(input({ target: 'cloudrun', env: { MISTRI_SHUTDOWN_GRACE: '8' } }))), [
      'warning deploy-trust-proxy',
    ]);
    assert.deepEqual(codes(deployFindings(input({ target: 'cloudrun', env: { MISTRI_TRUST_PROXY_HOPS: '1' } }))), [
      'warning deploy-shutdown-budget',
    ]);
    assert.deepEqual(
      deployFindings(
        input({ target: 'cloudrun', env: { MISTRI_TRUST_PROXY_HOPS: '1', MISTRI_DRAIN_DELAY: '0', MISTRI_SHUTDOWN_GRACE: '8' } }),
      ),
      [],
    );
    assert.deepEqual(codes(deployFindings(input({ env: { MISTRI_SHUTDOWN_GRACE: '9999' } }))), ['error deploy-shutdown-budget']);
  });

  test('CDN purge env vars reject partial Cloudflare config and insecure remote webhook URLs', () => {
    assert.deepEqual(codes(deployFindings(input({ env: { MISTRI_CLOUDFLARE_ZONE_ID: 'z1' } }))), ['error deploy-cdn-purge']);
    assert.deepEqual(codes(deployFindings(input({ env: { MISTRI_CLOUDFLARE_API_TOKEN: 't1' } }))), ['error deploy-cdn-purge']);
    assert.deepEqual(deployFindings(input({ env: { MISTRI_CLOUDFLARE_ZONE_ID: 'z1', MISTRI_CLOUDFLARE_API_TOKEN: 't1' } })), []);
    assert.deepEqual(codes(deployFindings(input({ env: { MISTRI_CDN_PURGE_URL: 'http://cdn.example/purge' } }))), [
      'error deploy-cdn-purge',
    ]);
    assert.deepEqual(deployFindings(input({ env: { MISTRI_CDN_PURGE_URL: 'https://cdn.example/purge' } })), []);
  });
});

describe('mistri check --deploy', () => {
  const ROOT = resolve('.');
  const work = mkdtempSync(join(tmpdir(), 'mistri-check-deploy-'));
  after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, 'node_modules'));
  mkdirSync(join(work, 'node_modules', '@mistriwork'), { recursive: true });
  symlinkSync(join(ROOT, 'packages', 'mistri'), join(work, 'node_modules', '@mistriwork', 'mistri'), 'dir');
  const db = join(work, 'tick.db');
  spawnSync(process.execPath, [join(ROOT, 'examples/databases/tick/seed.mjs'), db], { encoding: 'utf8' });
  const config = `${db}.json`;
  const dir = join(work, 'app');
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(
    join(dir, 'app.ts'),
    "export default { id: 'tiny', name: 'Tiny', connection: 'tick', resources: { task: {} }, views: { tasks: { kind: 'list', from: 'task' } }, home: 'tasks' };\n",
  );
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(
    JSON.parse(readFileSync(join(ROOT, 'packages/mistri/schema/check.schema.json'), 'utf8')),
  );

  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; out: string; err: string }>((done) => {
      execFile(
        process.execPath,
        ['--import', 'tsx', join(ROOT, 'packages/mistri/src/server/index.ts'), ...args],
        {
          cwd: ROOT,
          env: { ...process.env, XDG_CONFIG_HOME: join(work, 'xdg'), BETTER_AUTH_SECRET: '', ...env },
          timeout: 180_000,
          killSignal: 'SIGKILL',
        },
        (error, out, err) => done({ code: (error as { code?: number } | null)?.code ?? 0, out, err }),
      );
    });

  test('a SQLite-backed App fails the deploy step with exit 7, in the report too', async () => {
    const ran = await run(['check', '--app', dir, '--config', config, '--deploy', '--replicas', '2', '--json']);
    assert.equal(ran.code, 7, ran.out + ran.err);
    const report = JSON.parse(ran.out) as { problems: Array<{ step: string; code: string; severity: string; fix?: string }> };
    assert.ok(validate(report), JSON.stringify(validate.errors));
    const deploy = report.problems.filter((problem) => problem.step === 'deploy');
    assert.deepEqual(
      deploy.map((problem) => `${problem.severity} ${problem.code}`),
      ['error deploy-sqlite-source', 'warning deploy-per-process-limits'],
    );
    assert.ok(deploy.every((problem) => problem.fix));
  });

  test('server timing left on without a token is a warning in the report, not a failure of its own', async () => {
    const ran = await run(['check', '--app', dir, '--config', config, '--deploy', '--json'], { MISTRI_SERVER_TIMING: '1' });
    const report = JSON.parse(ran.out) as { problems: Array<{ step: string; code: string; severity: string }> };
    assert.ok(report.problems.some((problem) => problem.code === 'deploy-server-timing-public' && problem.severity === 'warning'));
    const tokened = await run(['check', '--app', dir, '--config', config, '--deploy', '--json'], {
      MISTRI_SERVER_TIMING: '1',
      MISTRI_SERVER_TIMING_TOKEN: 'abc',
    });
    assert.ok(!JSON.parse(tokened.out).problems.some((problem: { code: string }) => problem.code === 'deploy-server-timing-public'));
  });

  test('a pending migration that breaks the running code is a warning, an error with --strict-migrations, a note when marked', async () => {
    const migrations = join(work, 'migrations');
    mkdirSync(migrations);
    writeFileSync(join(migrations, 'V1__shrink.sql'), 'ALTER TABLE task DROP COLUMN note;\n-- mistri: contract\nDROP VIEW old_tasks;\n');
    type Found = { step: string; code: string; severity: string; message: string };
    const found = async (...more: string[]) => {
      const ran = await run(['check', '--app', dir, '--config', config, '--deploy', '--migrations', migrations, '--json', ...more]);
      const report = JSON.parse(ran.out) as { problems: Found[] };
      assert.ok(validate(report), JSON.stringify(validate.errors));
      return report.problems.filter((problem) => problem.code === 'migration-breaks-running-code');
    };
    const lax = await found();
    assert.deepEqual(
      lax.map((problem) => problem.severity),
      ['warning', 'info'],
    );
    assert.match(lax[0].message, /V1__shrink\.sql:1 DROP COLUMN/);
    assert.match(lax[1].message, /V1__shrink\.sql:3 DROP VIEW, marked as a contract step/);
    assert.deepEqual(
      (await found('--strict-migrations')).map((problem) => problem.severity),
      ['error', 'info'],
    );
    const alone = await run(['check', '--app', dir, '--config', config, '--strict-migrations']);
    assert.equal(alone.code, 1);
    assert.match(alone.err, /--strict-migrations makes --deploy fail/);
  });

  test('without --deploy nothing about deployment is judged, and --replicas or --workers alone is refused', async () => {
    const without = await run(['check', '--app', dir, '--config', config, '--json']);
    assert.ok(!JSON.parse(without.out).problems.some((problem: { step: string }) => problem.step === 'deploy'));
    const alone = await run(['check', '--app', dir, '--config', config, '--replicas', '2']);
    assert.equal(alone.code, 1);
    assert.match(alone.err, /--replicas says how many instances --deploy judges for/);
    const limit = await run(['check', '--app', dir, '--config', config, '--connection-limit', '100']);
    assert.equal(limit.code, 1);
    assert.match(limit.err, /--connection-limit says what --deploy holds the pools to/);
    const cpus = await run(['check', '--app', dir, '--config', config, '--deploy', '--cpus', '0']);
    assert.equal(cpus.code, 1);
    assert.match(cpus.err, /--cpus takes the cores the deployment has/);
    const bad = await run(['check', '--app', dir, '--config', config, '--deploy', '--connection-limit', 'many']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /--connection-limit takes the connections the database allows/);
    const workers = await run(['check', '--app', dir, '--config', config, '--workers', '2']);
    assert.equal(workers.code, 1);
    assert.match(workers.err, /--workers says how many processes each instance runs, for --deploy to count/);
    const many = await run(['check', '--app', dir, '--config', config, '--deploy', '--workers', 'lots']);
    assert.equal(many.code, 1);
    assert.match(many.err, /--workers takes a whole number from 1 to 64 or "auto"/);
    const targetAlone = await run(['check', '--app', dir, '--config', config, '--target', 'cloudrun']);
    assert.equal(targetAlone.code, 1);
    assert.match(targetAlone.err, /--target says which host --deploy judges for/);
    const badTarget = await run(['check', '--app', dir, '--config', config, '--deploy', '--target', 'fly']);
    assert.equal(badTarget.code, 1);
    assert.match(badTarget.err, /--target takes "cloudflare", "cloudrun" or "ecs"/);
    const cr = await run(['check', '--app', dir, '--config', config, '--deploy', '--target', 'cloudrun', '--json']);
    assert.equal(cr.code, 7);
    const crProblems = (JSON.parse(cr.out) as { problems: Array<{ code: string }> }).problems.map((p) => p.code);
    assert.ok(crProblems.includes('deploy-trust-proxy'), crProblems.join(','));
    assert.ok(crProblems.includes('deploy-shutdown-budget'), crProblems.join(','));
  });

  test('startup refuses --replicas > 1 and MISTRI_REPLICAS > 1 on SQLite / missing cache, and validates invalid counts', async () => {
    const flag = await run(['--app', dir, '--config', config, '--replicas', '2', '--workers', '1', '--port', '0']);
    assert.equal(flag.code, 2, flag.out + flag.err);
    assert.match(flag.err, /refusing to start with 2 replicas/);
    assert.match(flag.err, /deploy-sqlite-source/);
    assert.match(flag.err, /deploy-per-process-limits/);

    const envRun = await run(['--app', dir, '--config', config, '--workers', '1', '--port', '0'], {
      MISTRI_REPLICAS: '3',
      NODE_ENV: 'production',
    });
    assert.equal(envRun.code, 2, envRun.out + envRun.err);
    assert.match(envRun.err, /refusing to start with 3 replicas/);
    assert.match(envRun.err, /deploy-sqlite-source/);

    const bad = await run(['--app', dir, '--config', config, '--replicas', '0']);
    assert.equal(bad.code, 2, bad.out + bad.err);
    assert.match(bad.err, /--replicas takes a whole number from 1 to 1000/);
  });
});

describe('multiInstanceStartupRefusals and replicaCount', () => {
  const authBase: NonNullable<DeployInput['app']['auth']> = {
    rows: 'all',
    providers: ['email'],
    signUp: 'invite',
    defaultRole: 'user',
  };

  test('never refuses single-instance deployments even under NODE_ENV=production', () => {
    const sqliteInput = input({
      connections: [{ id: 'main', name: 'main', url: './app.db' }],
      app: { id: 'a', connection: 'main', auth: { ...authBase } },
      cache: false,
      replicas: 1,
      env: { NODE_ENV: 'production' },
    });
    assert.deepEqual(multiInstanceStartupRefusals(sqliteInput), []);
    assert.deepEqual(multiInstanceStartupRefusals({ ...sqliteInput, replicas: undefined }), []);
  });

  test('refuses SQLite stores, missing MISTRI_FORM_KEY on public forms, and missing cache when replicas > 1', () => {
    const refusals = multiInstanceStartupRefusals(
      input({
        connections: [{ id: 'main', name: 'main', url: './app.db' }],
        app: {
          id: 'a',
          connection: 'main',
          auth: { ...authBase },
          views: { lobby: { kind: 'page', page: { public: true, commands: ['enrol'] } } as never },
        },
        analytics: { store: './analytics.db' },
        cache: false,
        replicas: 2,
        env: {},
      }),
    );
    const codes = new Set(refusals.map((r) => r.code));
    assert.ok(codes.has('deploy-sqlite-source'));
    assert.ok(codes.has('deploy-default-auth-store'));
    assert.ok(codes.has('deploy-sqlite-analytics-store'));
    assert.ok(codes.has('deploy-form-key'));
    assert.ok(codes.has('deploy-per-process-limits'));
    assert.ok(refusals.every((r) => r.severity === 'error'));
  });

  test('accepts PostgreSQL + Valkey cache + MISTRI_FORM_KEY with replicas > 1', () => {
    const refusals = multiInstanceStartupRefusals(
      input({
        app: {
          id: 'a',
          connection: 'main',
          auth: { ...authBase, store: 'postgres://u:p@db.example/auth' },
          views: { lobby: { kind: 'page', page: { public: true, commands: ['enrol'] } } as never },
        },
        analytics: { store: 'postgres://u:p@db.example/analytics' },
        cache: true,
        replicas: 4,
        env: { BETTER_AUTH_SECRET: secret, MISTRI_FORM_KEY: secret },
      }),
    );
    assert.deepEqual(refusals, []);
  });

  test('replicaCount parses valid integers and rejects out-of-range values', () => {
    assert.equal(replicaCount({}), 1);
    assert.equal(replicaCount(parseArgs(['--replicas', '3'])), 3);
    assert.equal(parseArgs(['--replicas', '3']).replicasFromFlag, true);
    assert.match(String(replicaCount({ replicas: '0' })), /1 to 1000/);
    assert.match(String(replicaCount({ replicas: '1001' })), /1 to 1000/);
    assert.match(String(replicaCount({ replicas: 'many' })), /1 to 1000/);
  });
});
