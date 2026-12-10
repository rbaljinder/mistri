/**
 * Google Cloud Run target adapter (`mistri deploy init cloudrun`).
 *
 * Scaffolds `deploy/cloudrun/` (`mistri-deploy.json`, `cloudrun.json`, `service.yaml`) with Mistri's
 * Cloud Run invariants baked in:
 *   - `minInstances >= 1` and `cpuAlwaysAllocated: true` (no scale-to-zero / CPU throttling for jobs & SSE)
 *   - `MISTRI_TRUST_PROXY_HOPS=1` (Google Frontend appends one hop to X-Forwarded-For)
 *   - `MISTRI_DRAIN_DELAY=0` and `MISTRI_SHUTDOWN_GRACE=8` (fits inside Cloud Run's fixed 10s SIGTERM window)
 *   - Secret Manager secrets checked by name via `gcloud secrets list --format=json` (never read)
 *   - Container built for `linux/amd64` and pushed via `docker buildx build --push`
 *   - Deployed via `gcloud run deploy --update-env-vars MISTRI_DEPLOY_ID=<id> --format=json`
 *   - Rollback via `gcloud run services update-traffic --to-revisions <rev>=100`
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { CONFIG_FILE, secureOrLocal } from '../config.js';
import { targetEnvNeeds, slugName } from '../init.js';
import { seen } from '../probe.js';
import type { DeployConfig, DeployRunner } from '../types.js';
import type { DeployTargetAdapter, TargetDescriptor, TargetInitRequest, TargetPlanCheck } from './types.js';

const POLL_MS = 5_000;
const CLOUDRUN_FILE = 'cloudrun.json';

interface CloudRunSpec {
  service: string;
  project: string;
  region: string;
  /** Artifact Registry repository + image name without tag, e.g. `us-central1-docker.pkg.dev/PROJECT/mistri/app`. */
  image: string;
  /** Public https:// URL (custom domain or Cloud Run service URL) verified at `/readyz`. */
  url: string;
  minInstances: number;
  maxInstances: number;
  cpu: string;
  memory: string;
  cpuAlwaysAllocated: boolean;
  concurrency?: number;
  port?: number;
  timeoutSeconds?: number;
  /** Optional container target platform for docker buildx (default `linux/amd64`). */
  platform?: string;
  /** Optional IAM service account email the Cloud Run revision runs as. */
  serviceAccount?: string;
  /** Optional Serverless VPC Access connector name (mutually exclusive with Direct VPC `network`/`subnet`). */
  vpcConnector?: string;
  /** Optional Direct VPC network name. */
  network?: string;
  /** Optional Direct VPC subnet name (used with `network`). */
  subnet?: string;
  /** Optional VPC egress policy (`private-ranges-only` or `all-traffic`). */
  vpcEgress?: 'private-ranges-only' | 'all-traffic';
  /** Optional Cloud SQL instance connection names (`project:region:instance`). */
  cloudSqlInstances?: readonly string[];
  /** Optional prefix prepended to Secret Manager secret names (e.g. `prod-`). */
  secretPrefix?: string;
  /** Non-secret environment variables forwarded to the revision. */
  vars: Record<string, string>;
}

/** Format KEY=VAL pairs for gcloud `--update-env-vars`, using custom delimiters when any value contains a comma. */
export function formatGcloudKeyValues(entries: ReadonlyArray<readonly [string, string]>): string {
  const hasComma = entries.some(([, value]) => value.includes(','));
  if (!hasComma) return entries.map(([key, value]) => `${key}=${value}`).join(',');
  const delimiter = ['@', '|', ';', ':', '^'].find((cand) => entries.every(([k, v]) => !k.includes(cand) && !v.includes(cand))) ?? '\u001f';
  return `^${delimiter}^${entries.map(([key, value]) => `${key}=${value}`).join(delimiter)}`;
}

function readCloudRunSpec(dir: string): CloudRunSpec {
  const file = join(dir, CLOUDRUN_FILE);
  if (!existsSync(file)) throw new Error(`${file} does not exist. Write it with: mistri deploy init cloudrun`);
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CloudRunSpec>;
  if (!raw.service || !raw.project || !raw.region || !raw.image) {
    throw new Error(`${file} needs "service", "project", "region", and "image".`);
  }
  const url = raw.url ?? raw.vars?.MISTRI_PUBLIC_URL;
  if (!url) throw new Error(`${file} has no "url" or vars.MISTRI_PUBLIC_URL to verify the deploy at.`);
  if (!secureOrLocal(url)) {
    throw new Error(`${file} has url ${JSON.stringify(url)}; Cloud Run verification requires https:// (http:// only for localhost).`);
  }
  return {
    service: raw.service,
    project: raw.project,
    region: raw.region,
    image: raw.image.replace(/:[^/]+$/, ''),
    url: url.replace(/\/+$/, ''),
    minInstances: typeof raw.minInstances === 'number' ? raw.minInstances : 1,
    maxInstances: typeof raw.maxInstances === 'number' ? raw.maxInstances : 3,
    cpu: raw.cpu ?? '1',
    memory: raw.memory ?? '1Gi',
    cpuAlwaysAllocated: raw.cpuAlwaysAllocated ?? true,
    concurrency: typeof raw.concurrency === 'number' ? raw.concurrency : 80,
    port: typeof raw.port === 'number' ? raw.port : 4111,
    timeoutSeconds: typeof raw.timeoutSeconds === 'number' ? raw.timeoutSeconds : 900,
    ...(typeof raw.platform === 'string' && raw.platform.trim() ? { platform: raw.platform.trim() } : {}),
    ...(typeof raw.serviceAccount === 'string' && raw.serviceAccount.trim() ? { serviceAccount: raw.serviceAccount.trim() } : {}),
    ...(typeof raw.vpcConnector === 'string' && raw.vpcConnector.trim() ? { vpcConnector: raw.vpcConnector.trim() } : {}),
    ...(typeof raw.network === 'string' && raw.network.trim() ? { network: raw.network.trim() } : {}),
    ...(typeof raw.subnet === 'string' && raw.subnet.trim() ? { subnet: raw.subnet.trim() } : {}),
    ...(raw.vpcEgress === 'private-ranges-only' || raw.vpcEgress === 'all-traffic' ? { vpcEgress: raw.vpcEgress } : {}),
    ...(Array.isArray(raw.cloudSqlInstances) && raw.cloudSqlInstances.length > 0
      ? { cloudSqlInstances: raw.cloudSqlInstances.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) }
      : {}),
    secretPrefix: raw.secretPrefix ?? '',
    vars: raw.vars ?? {},
  };
}

function execOrFail(runner: DeployRunner) {
  if (!runner.exec) throw new Error('This runner does not support external commands (docker/gcloud).');
  return runner.exec.bind(runner);
}

function parseRevisionFromDeployOutput(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as {
      status?: { latestCreatedRevisionName?: string; latestReadyRevisionName?: string };
      metadata?: { name?: string };
    };
    return parsed.status?.latestCreatedRevisionName ?? parsed.status?.latestReadyRevisionName ?? null;
  } catch {
    return /Revision\s+\[([^\]]+)\]/i.exec(stdout)?.[1] ?? null;
  }
}

function serviceYaml(spec: CloudRunSpec, secrets: readonly string[]): string {
  const port = spec.port ?? 4111;
  const timeoutSeconds = spec.timeoutSeconds ?? 900;
  const envEntries = Object.entries(spec.vars)
    .map(([key, value]) => `            - name: ${key}\n              value: ${JSON.stringify(value)}`)
    .join('\n');
  const secretEntries = secrets
    .map(
      (name) =>
        `            - name: ${name}\n              valueFrom:\n                secretKeyRef:\n                  name: ${spec.secretPrefix ?? ''}${name}\n                  key: latest`,
    )
    .join('\n');
  const extraAnnotations = [
    ...(spec.vpcConnector ? [`        run.googleapis.com/vpc-access-connector: ${JSON.stringify(spec.vpcConnector)}`] : []),
    ...(spec.vpcEgress ? [`        run.googleapis.com/vpc-access-egress: ${JSON.stringify(spec.vpcEgress)}`] : []),
    ...(spec.cloudSqlInstances?.length
      ? [`        run.googleapis.com/cloudsql-instances: ${JSON.stringify(spec.cloudSqlInstances.join(','))}`]
      : []),
  ].join('\n');
  const saLine = spec.serviceAccount ? `      serviceAccountName: ${spec.serviceAccount}\n` : '';
  return `# Reference Google Cloud Run service manifest generated by \`mistri deploy init cloudrun\`.
# Edit cloudrun.json for \`mistri deploy\`; keep minScale >= 1 and cpu-throttling: "false" for background jobs and SSE.
apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: ${spec.service}
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/minScale: "${spec.minInstances}"
        autoscaling.knative.dev/maxScale: "${spec.maxInstances}"
        run.googleapis.com/cpu-throttling: "${spec.cpuAlwaysAllocated ? 'false' : 'true'}"
        run.googleapis.com/startup-cpu-boost: "true"${extraAnnotations ? `\n${extraAnnotations}` : ''}
    spec:
${saLine}      containerConcurrency: ${spec.concurrency ?? 80}
      timeoutSeconds: ${timeoutSeconds}
      containers:
        - image: ${spec.image}:latest
          ports:
            - containerPort: ${port}
          resources:
            limits:
              cpu: "${spec.cpu}"
              memory: ${spec.memory}
          env:
${envEntries}
${secretEntries}
          startupProbe:
            httpGet:
              path: /readyz
              port: ${port}
            initialDelaySeconds: 2
            periodSeconds: 3
            failureThreshold: 20
          livenessProbe:
            httpGet:
              path: /healthz
              port: ${port}
            periodSeconds: 15
            failureThreshold: 3
`;
}

export const cloudrunAdapter: DeployTargetAdapter = {
  name: 'cloudrun',
  label: 'Google Cloud Run',
  defaultDir: 'deploy/cloudrun',
  versionLabel: 'Cloud Run revision',

  initFiles(request: TargetInitRequest) {
    const { dir } = request;
    const name = slugName(request.appName ?? basename(resolve(request.app)));
    const { secrets, optionalSecrets } = targetEnvNeeds(request.configText, request.sourceTexts);
    const { dir: _dir, configText: _text, sourceTexts: _sources, appName: _name, force: _force, profiled = [], ...build } = request;
    const deployConfig: Partial<DeployConfig> = { target: 'cloudrun', ...build, secrets, optionalSecrets };
    for (const key of profiled) delete deployConfig[key];
    const spec: CloudRunSpec = {
      service: name,
      project: 'YOUR_GCP_PROJECT_ID',
      region: 'us-central1',
      image: `us-central1-docker.pkg.dev/YOUR_GCP_PROJECT_ID/mistri/${name}`,
      url: 'https://app.example.com',
      minInstances: 1,
      maxInstances: 3,
      cpu: '1',
      memory: '1Gi',
      cpuAlwaysAllocated: true,
      concurrency: 80,
      port: 4111,
      timeoutSeconds: 900,
      secretPrefix: '',
      vars: {
        MISTRI_PUBLIC_URL: 'https://app.example.com',
        MISTRI_ALLOWED_HOSTS: 'app.example.com',
        MISTRI_TRUST_PROXY_HOPS: '1',
        MISTRI_DRAIN_DELAY: '0',
        MISTRI_SHUTDOWN_GRACE: '8',
      },
    };
    return [
      { path: join(dir, CONFIG_FILE), content: `${JSON.stringify(deployConfig, null, 2)}\n` },
      { path: join(dir, CLOUDRUN_FILE), content: `${JSON.stringify(spec, null, 2)}\n` },
      { path: join(dir, 'service.yaml'), content: serviceYaml(spec, secrets) },
    ];
  },

  initNextSteps(dir: string, secrets: readonly string[]) {
    return (
      `\nNext: set your GCP project, region, image, and url in ${join(dir, CLOUDRUN_FILE)}, create Secret Manager secrets` +
      ` (${secrets.join(', ')}) with \`gcloud secrets create <NAME> --data-file=-\`, then run \`mistri deploy --target cloudrun --dry-run\`.` +
      `\nNothing was created on Google Cloud.`
    );
  },

  describe(dir: string): TargetDescriptor {
    const spec = readCloudRunSpec(dir);
    return {
      target: 'cloudrun',
      label: 'Google Cloud Run',
      name: spec.service,
      url: spec.url,
      capacity: `${spec.cpu} vCPU / ${spec.memory}, min ${spec.minInstances} / max ${spec.maxInstances} (${spec.region})`,
      serverTiming: spec.vars.MISTRI_SERVER_TIMING === '1',
      meta: { spec },
    };
  },

  async checkPlan(runner, descriptor, config, flags): Promise<TargetPlanCheck> {
    const spec = descriptor.meta.spec as CloudRunSpec;
    const exec = execOrFail(runner);
    const refusals: string[] = [];
    const warnings: string[] = [];
    const secrets: TargetPlanCheck['secrets'] = { present: [], missing: [], optionalUnset: [] };

    if (spec.project === 'YOUR_GCP_PROJECT_ID' || spec.image.includes('YOUR_GCP_PROJECT_ID')) {
      refusals.push(`${join(flags.dir, CLOUDRUN_FILE)} still contains the placeholder YOUR_GCP_PROJECT_ID.`);
    }
    if (spec.minInstances < 1) {
      refusals.push(
        `Cloud Run minInstances is ${spec.minInstances}: Mistri requires minInstances >= 1 so scheduled jobs, timers, and SSE connections stay warm.`,
      );
    }
    if (spec.maxInstances < spec.minInstances) {
      refusals.push(`Cloud Run maxInstances (${spec.maxInstances}) must be >= minInstances (${spec.minInstances}).`);
    }
    if (spec.vpcConnector && (spec.network || spec.subnet)) {
      refusals.push('Cloud Run cannot combine vpcConnector with Direct VPC network/subnet; pick one VPC egress mechanism.');
    }
    if (spec.subnet && !spec.network) {
      refusals.push('Cloud Run subnet requires network to be set alongside it.');
    }
    const timeoutSeconds = spec.timeoutSeconds ?? 900;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
      refusals.push(`Cloud Run timeoutSeconds (${timeoutSeconds}) must be an integer between 1 and 3600.`);
    } else if (timeoutSeconds < 600) {
      warnings.push(
        `Cloud Run timeoutSeconds is ${timeoutSeconds}s (< 600s): Mistri SSE streams expect at least 600s; set timeoutSeconds to 900.`,
      );
    }
    if (spec.vars.MISTRI_TRUST_PROXY_CLOUDFLARE === '1' && spec.vars.MISTRI_TRUST_PROXY_HOPS) {
      refusals.push('Cloud Run vars set both MISTRI_TRUST_PROXY_HOPS and MISTRI_TRUST_PROXY_CLOUDFLARE=1; pick one proxy-trust mode.');
    } else if (!spec.vars.MISTRI_TRUST_PROXY_HOPS && !spec.vars.MISTRI_TRUST_PROXY && spec.vars.MISTRI_TRUST_PROXY_CLOUDFLARE !== '1') {
      warnings.push(
        'Cloud Run vars do not set MISTRI_TRUST_PROXY_HOPS=1; rate limits and audit IPs will see the load balancer instead of visitors.',
      );
    }
    if (!spec.cpuAlwaysAllocated) {
      warnings.push(
        'Cloud Run cpuAlwaysAllocated is false: background jobs and SSE heartbeats stall when CPU is throttled between requests.',
      );
    }
    const drain = Number(spec.vars.MISTRI_DRAIN_DELAY ?? 0);
    const grace = Number(spec.vars.MISTRI_SHUTDOWN_GRACE ?? 10);
    if (!Number.isFinite(drain) || !Number.isFinite(grace) || drain + grace >= 10) {
      refusals.push(
        `Cloud Run sends SIGKILL 10s after SIGTERM, but MISTRI_DRAIN_DELAY (${drain}s) + MISTRI_SHUTDOWN_GRACE (${grace}s) is >= 10s. Set MISTRI_DRAIN_DELAY=0 and MISTRI_SHUTDOWN_GRACE=8.`,
      );
    }

    const listed = await exec('gcloud', ['secrets', 'list', '--project', spec.project, '--format=json'], { cwd: flags.dir });
    if (listed.code !== 0) {
      refusals.push(
        `gcloud secrets list failed, so Secret Manager secrets cannot be compared: ${listed.stderr.trim().split('\n')[0] || `exit ${listed.code}`}`,
      );
    } else {
      let held: Set<string>;
      try {
        const items = JSON.parse(listed.stdout) as Array<{ name?: string }>;
        held = new Set(items.map((item) => (item.name ?? '').split('/').pop() ?? '').filter(Boolean));
      } catch {
        held = new Set();
        refusals.push('gcloud secrets list did not answer JSON, so Secret Manager secrets cannot be compared.');
      }
      const prefix = spec.secretPrefix ?? '';
      const presentOptionalSecrets: string[] = [];
      for (const name of config.secrets) (held.has(`${prefix}${name}`) ? secrets.present : secrets.missing).push(name);
      for (const name of config.optionalSecrets ?? []) {
        if (config.secrets.includes(name)) continue;
        if (held.has(`${prefix}${name}`)) presentOptionalSecrets.push(name);
        else secrets.optionalUnset.push(name);
      }
      descriptor.meta.presentOptionalSecrets = presentOptionalSecrets;
      for (const name of secrets.missing) {
        refusals.push(
          `the secret ${prefix}${name} is not in Secret Manager (project ${spec.project}): gcloud secrets create ${prefix}${name} --project ${spec.project} --data-file=-`,
        );
      }
      if (descriptor.serverTiming && !held.has(`${prefix}MISTRI_SERVER_TIMING_TOKEN`)) {
        warnings.push('Server-Timing is on with no MISTRI_SERVER_TIMING_TOKEN secret, so its process entry is public.');
      }
    }
    return { secrets, refusals, warnings };
  },

  async push(runner, descriptor, config, flags, context) {
    const spec = descriptor.meta.spec as CloudRunSpec;
    const exec = execOrFail(runner);
    const tag = context.gitSha?.slice(0, 12) ?? context.deployId.slice(0, 12);
    const imageRef = `${spec.image}:${tag}`;
    const platform = spec.platform ?? 'linux/amd64';

    runner.say(`Building and pushing ${imageRef} (${platform})...`);
    const built = await exec('docker', ['buildx', 'build', '--platform', platform, '-t', imageRef, '--push', '.'], {
      cwd: process.cwd(),
      stream: true,
    });
    if (built.code !== 0) {
      return {
        ok: false,
        error: `docker buildx build exited ${built.code}: ${built.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }

    const envPairs = formatGcloudKeyValues(Object.entries({ ...spec.vars, MISTRI_DEPLOY_ID: context.deployId }));
    const prefix = spec.secretPrefix ?? '';
    const optionalPresent = Array.isArray(descriptor.meta.presentOptionalSecrets)
      ? (descriptor.meta.presentOptionalSecrets as string[])
      : [];
    const boundSecrets = [...new Set([...config.secrets, ...optionalPresent])];
    const secretBindings = boundSecrets.map((name) => `${name}=${prefix}${name}:latest`).join(',');

    const args = [
      'run',
      'deploy',
      spec.service,
      '--project',
      spec.project,
      '--region',
      spec.region,
      '--image',
      imageRef,
      '--port',
      String(spec.port ?? 4111),
      '--timeout',
      String(spec.timeoutSeconds ?? 900),
      '--min-instances',
      String(spec.minInstances),
      '--max-instances',
      String(spec.maxInstances),
      '--cpu',
      spec.cpu,
      '--memory',
      spec.memory,
      ...(spec.concurrency ? ['--concurrency', String(spec.concurrency)] : []),
      spec.cpuAlwaysAllocated ? '--no-cpu-throttling' : '--cpu-throttling',
      ...(spec.serviceAccount ? ['--service-account', spec.serviceAccount] : []),
      ...(spec.vpcConnector ? ['--vpc-connector', spec.vpcConnector] : []),
      ...(spec.network ? ['--network', spec.network] : []),
      ...(spec.subnet ? ['--subnet', spec.subnet] : []),
      ...(spec.vpcEgress ? ['--vpc-egress', spec.vpcEgress] : []),
      ...(spec.cloudSqlInstances?.length ? ['--add-cloudsql-instances', spec.cloudSqlInstances.join(',')] : []),
      '--update-env-vars',
      envPairs,
      ...(secretBindings ? ['--update-secrets', secretBindings] : []),
      '--format=json',
    ];
    runner.say(`gcloud run deploy ${spec.service}...`);
    const deployed = await exec('gcloud', args, { cwd: flags.dir, stream: true });
    if (deployed.code !== 0) {
      return {
        ok: false,
        error: `gcloud run deploy exited ${deployed.code}: ${deployed.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    const revision = parseRevisionFromDeployOutput(deployed.stdout);
    descriptor.meta.deployedRevision = revision;
    return {
      ok: true,
      version: revision,
      servingPhrase: `The new Cloud Run revision ${revision ?? '(id not read from gcloud)'} is serving.`,
    };
  },

  async roll(runner, descriptor, expected, flags, options) {
    const spec = descriptor.meta.spec as CloudRunSpec;
    const revision = typeof descriptor.meta.deployedRevision === 'string' ? descriptor.meta.deployedRevision : null;
    const started = runner.now();
    let saw = 'nothing yet';
    for (;;) {
      const elapsed = runner.now() - started;
      if (elapsed >= options.timeoutMs) return { ok: false, saw };
      if (revision && runner.exec) {
        const described = await runner.exec(
          'gcloud',
          ['run', 'revisions', 'describe', revision, '--project', spec.project, '--region', spec.region, '--format=json'],
          { cwd: flags.dir },
        );
        if (described.code === 0) {
          try {
            const parsed = JSON.parse(described.stdout) as {
              status?: { conditions?: Array<{ type?: string; status?: string; message?: string }> };
            };
            const readyCond = parsed.status?.conditions?.find((c) => c.type === 'Ready');
            if (readyCond?.status === 'False') {
              return { ok: false, saw: `revision ${revision} failed Ready check: ${readyCond.message ?? 'Ready=False'}` };
            }
          } catch {
            // Fall through to /readyz HTTP check if gcloud output was not JSON.
          }
        }
      }
      const reading = seen(await runner.http(`${descriptor.url}/readyz`));
      saw = reading.saw;
      if (reading.match?.deploy === expected.deployId && reading.match.build === expected.buildId) {
        const secs = Math.round((runner.now() - started) / 1000);
        runner.say(`  verified: deploy ${expected.deployId.slice(0, 8)} build ${expected.buildId} (${secs}s)`);
        return { ok: true };
      }
      await runner.sleep(POLL_MS);
    }
  },

  async rollback(runner, descriptor, targetRow, flags) {
    const spec = descriptor.meta.spec as CloudRunSpec;
    const exec = execOrFail(runner);
    const updated = await exec(
      'gcloud',
      [
        'run',
        'services',
        'update-traffic',
        spec.service,
        '--project',
        spec.project,
        '--region',
        spec.region,
        '--to-revisions',
        `${targetRow.workerVersion!}=100`,
        '--format=json',
      ],
      { cwd: flags.dir },
    );
    if (updated.code !== 0) {
      return {
        ok: false,
        error: `gcloud run services update-traffic exited ${updated.code}: ${updated.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    descriptor.meta.deployedRevision = targetRow.workerVersion ?? null;
    return { ok: true };
  },

  async listDeployments(runner, descriptor, flags) {
    const spec = descriptor.meta.spec as CloudRunSpec;
    const exec = execOrFail(runner);
    const lines = ['Google Cloud Run (newest 5 revisions):'];
    const listed = await exec(
      'gcloud',
      [
        'run',
        'revisions',
        'list',
        '--service',
        spec.service,
        '--project',
        spec.project,
        '--region',
        spec.region,
        '--limit',
        '5',
        '--format=json',
      ],
      { cwd: flags.dir },
    );
    if (listed.code !== 0) {
      lines.push(`  could not list: ${listed.stderr.trim().split('\n')[0] || `exit ${listed.code}`}`);
      return lines;
    }
    try {
      const revisions = JSON.parse(listed.stdout) as Array<{
        metadata?: { name?: string; creationTimestamp?: string };
        status?: { conditions?: Array<{ type?: string; status?: string }> };
      }>;
      if (!revisions.length) lines.push('  none');
      revisions.forEach((rev, index) => {
        const name = rev.metadata?.name ?? '-';
        const created = rev.metadata?.creationTimestamp ?? '';
        const ready = rev.status?.conditions?.find((c) => c.type === 'Ready')?.status === 'True' ? 'ready' : 'not-ready';
        lines.push(`  ${created}  ${name}  ${ready}${index === 0 ? '  (latest)' : ''}`);
      });
    } catch {
      lines.push('  could not parse gcloud revisions output');
    }
    return lines;
  },

  async logs(runner, descriptor, flags) {
    const spec = descriptor.meta.spec as CloudRunSpec;
    const exec = execOrFail(runner);
    return (
      await exec('gcloud', ['beta', 'run', 'services', 'logs', 'tail', spec.service, '--project', spec.project, '--region', spec.region], {
        cwd: flags.dir,
        inherit: true,
      })
    ).code;
  },
};
