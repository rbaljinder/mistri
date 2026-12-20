/**
 * Automated Compliance Evidence Generator (`mistri audit-report` / `mistri audit report`).
 *
 * Produces a deterministic, SHA-256-fingerprinted (and optionally HMAC-SHA256-signed)
 * compliance evidence pack for any Mistri App: resource/field data-classification map,
 * complete RBAC & row-policy matrix, `authority.lock` digest, retention & erasure
 * schedule, security/transport/door/SIEM posture, and dependency SBOM summary.
 * Never reads or emits raw secrets or database row values.
 */
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AppDef } from '../../shared/app.js';
import { isRowPolicyApp, isTenantApp } from '../../shared/appModel.js';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';

const USAGE = `mistri audit-report [--app <dir>] [--config <path>] [--out <path>]
                    [--format json|markdown] [--sign-key-env <VAR>] [--key-id <id>]`;

const HELP = `${USAGE}

  Generates a deterministic compliance evidence pack for a Mistri App:
  data classification map, RBAC & row-policy matrix, authority.lock digest,
  retention & erasure schedule, security/transport/SIEM posture, and
  dependency SBOM summary.

  --app <dir>            App directory (default: .)
  --config <path>        Optional mistri.json config file to summarize service kinds (redacted)
  --out <path>           Write report to file instead of stdout
  --format <fmt>         json (default) or markdown
  --sign-key-env <VAR>   Environment variable holding HMAC-SHA256 signing secret
  --key-id <id>          Optional key identifier embedded in the signature block
Exit codes: 0 generated, 1 could not run.`;

const PII_FIELD_RE =
  /(email|phone|mobile|ssn|social_security|tax_id|passport|dob|birth|address|street|postal|zip|ip_address|credit_card|iban|bank_account|password|secret|token)/i;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface ComplianceResourceClassification {
  readonly resource: string;
  readonly access: string;
  readonly owner?: string;
  readonly auditedReads: boolean;
  readonly hasFileStorage: boolean;
  readonly hiddenFields: readonly string[];
  readonly piiSuspectedFields: readonly string[];
  readonly retention?: unknown;
  readonly erasure?: unknown;
}

interface ComplianceRoleEntry {
  readonly role: string;
  readonly realm?: string;
  readonly service: boolean;
  readonly read: unknown;
  readonly write: unknown;
  readonly commands: readonly string[];
  readonly fields?: unknown;
}

interface ComplianceEvidencePack {
  readonly schemaVersion: '1.0';
  readonly generatedAt: string;
  readonly app: Readonly<{
    readonly id: string;
    readonly name: string;
    readonly runtimeVersion: string;
    readonly authRows: string;
    readonly tenantApp: boolean;
    readonly rowPolicyApp: boolean;
  }>;
  readonly dataClassification: readonly ComplianceResourceClassification[];
  readonly accessMatrix: Readonly<{
    readonly roles: readonly ComplianceRoleEntry[];
    readonly publicSurface: Readonly<{
      readonly enabled: boolean;
      readonly read: readonly string[];
      readonly hasLanding: boolean;
      readonly publicForms: readonly string[];
    }>;
    readonly authorityLock: Readonly<{
      readonly present: boolean;
      readonly sha256?: string;
      readonly lines?: number;
    }>;
  }>;
  readonly retentionSchedule: Readonly<{
    readonly appRetention: unknown;
    readonly resourceRules: readonly Readonly<{ readonly resource: string; readonly retention?: unknown; readonly erasure?: unknown }>[];
  }>;
  readonly securityPosture: Readonly<{
    readonly authProviders: readonly string[];
    readonly signUp: string;
    readonly api: Readonly<{
      readonly enabled: boolean;
      readonly version?: number;
      readonly network?: boolean;
      readonly events: readonly string[];
      readonly eventScope?: string;
      readonly publicSpec: boolean;
    }>;
    readonly readAuditResources: readonly string[];
    readonly configuredServices: readonly Readonly<{ readonly kind: string; readonly name: string }>[];
  }>;
  readonly dependencies: Readonly<{
    readonly packageName?: string;
    readonly packageVersion?: string;
    readonly dependencyCount: number;
    readonly dependencies: Readonly<Record<string, string>>;
    readonly lockfileSha256?: string;
  }>;
  readonly integrity: Readonly<{
    readonly canonicalSha256: string;
    readonly signature?: Readonly<{
      readonly algorithm: 'hmac-sha256';
      readonly keyId?: string;
      readonly value: string;
    }>;
  }>;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function collectDeclaredFieldNames(resource: Record<string, unknown>): string[] {
  const names = new Set<string>();
  const hidden = Array.isArray(resource.hidden) ? resource.hidden : [];
  for (const h of hidden) if (typeof h === 'string') names.add(h);
  const fields = resource.fields as { read?: unknown; write?: unknown } | undefined;
  if (fields) {
    if (Array.isArray(fields.read)) for (const f of fields.read) if (typeof f === 'string') names.add(f);
    if (Array.isArray(fields.write)) for (const f of fields.write) if (typeof f === 'string') names.add(f);
  }
  const display = resource.display as Record<string, unknown> | undefined;
  if (display && typeof display === 'object') {
    for (const k of Object.keys(display)) names.add(k);
  }
  return [...names].sort();
}

/** Build a deterministic, optionally HMAC-signed compliance evidence pack for a loaded App. */
export function generateComplianceEvidence(
  options: Readonly<{
    readonly app: AppDef;
    readonly appDir: string;
    readonly configPath?: string;
    readonly signingKey?: string;
    readonly keyId?: string;
    readonly now?: () => number;
  }>,
): ComplianceEvidencePack {
  const { app, appDir } = options;
  const generatedAt = new Date((options.now ?? Date.now)()).toISOString();
  const resources = app.resources ?? {};
  const resourceNames = Object.keys(resources).sort();

  const dataClassification: ComplianceResourceClassification[] = resourceNames.map((name) => {
    const res = resources[name] as Record<string, unknown>;
    const hiddenFields = Array.isArray(res.hidden) ? [...(res.hidden as string[])].sort() : [];
    const declaredFields = collectDeclaredFieldNames(res);
    const piiSuspectedFields = declaredFields.filter((f) => PII_FIELD_RE.test(f));
    const audit = res.audit as { reads?: boolean } | undefined;
    return {
      resource: name,
      access: typeof res.access === 'string' ? res.access : 'read',
      ...(typeof res.owner === 'string' ? { owner: res.owner } : {}),
      auditedReads: audit?.reads === true,
      hasFileStorage: Boolean(res.file),
      hiddenFields,
      piiSuspectedFields,
      ...(res.retention !== undefined ? { retention: res.retention } : {}),
      ...(res.erasure !== undefined ? { erasure: res.erasure } : {}),
    };
  });

  const rawRoles = app.auth?.roles ?? {};
  const roles: ComplianceRoleEntry[] = Object.keys(rawRoles)
    .sort()
    .map((roleName) => {
      const def = rawRoles[roleName] as unknown as Record<string, unknown>;
      return {
        role: roleName,
        ...(typeof def.realm === 'string' ? { realm: def.realm } : {}),
        service: def.service === true,
        read: def.read ?? false,
        write: def.write ?? false,
        commands: Array.isArray(def.commands) ? [...(def.commands as string[])].sort() : [],
        ...(def.fields !== undefined ? { fields: def.fields } : {}),
      };
    });

  const publicForms = Object.entries(app.views ?? {})
    .filter(([, v]) => (v as { kind?: string; public?: boolean }).kind === 'form' && (v as { public?: boolean }).public === true)
    .map(([id]) => id)
    .sort();

  const lockPath = join(appDir, 'authority.lock');
  let authorityLock: ComplianceEvidencePack['accessMatrix']['authorityLock'] = { present: false };
  if (existsSync(lockPath)) {
    const lockText = readFileSync(lockPath, 'utf8');
    authorityLock = {
      present: true,
      sha256: sha256Hex(lockText),
      lines: lockText.split('\n').filter((line) => line.trim().length > 0).length,
    };
  }

  const configuredServices: Array<{ readonly kind: string; readonly name: string }> = [];
  const cfgCandidate = options.configPath ? resolve(options.configPath) : join(appDir, 'mistri.json');
  if (existsSync(cfgCandidate)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgCandidate, 'utf8')) as Record<string, unknown>;
      if (Array.isArray(parsed.services)) {
        for (const svc of parsed.services) {
          if (svc && typeof svc === 'object') {
            const s = svc as Record<string, unknown>;
            if (typeof s.kind === 'string') {
              configuredServices.push({ kind: s.kind, name: typeof s.name === 'string' ? s.name : s.kind });
            }
          }
        }
      }
      if (parsed.search && typeof parsed.search === 'object') {
        const srch = parsed.search as Record<string, unknown>;
        configuredServices.push({ kind: 'search', name: typeof srch.provider === 'string' ? srch.provider : 'configured' });
      }
    } catch {
      /* Ignore unreadable config file; posture still covers manifest. */
    }
  }
  configuredServices.sort((a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`));

  let packageName: string | undefined;
  let packageVersion: string | undefined;
  let dependenciesMap: Record<string, string> = {};
  let lockfileSha256: string | undefined;
  const pkgPath = join(appDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        version?: string;
        dependencies?: Record<string, string>;
      };
      packageName = pkg.name;
      packageVersion = pkg.version;
      if (pkg.dependencies && typeof pkg.dependencies === 'object') {
        dependenciesMap = Object.fromEntries(Object.entries(pkg.dependencies).sort(([a], [b]) => a.localeCompare(b)));
      }
    } catch {
      /* Ignore malformed package.json */
    }
  }
  const pkgLockPath = join(appDir, 'package-lock.json');
  if (existsSync(pkgLockPath)) {
    lockfileSha256 = sha256Hex(readFileSync(pkgLockPath, 'utf8'));
  }

  const corePayload = {
    schemaVersion: '1.0' as const,
    app: {
      id: app.id,
      name: app.name,
      runtimeVersion: runtimeVersion(),
      authRows: app.auth?.rows ?? 'none',
      tenantApp: isTenantApp(app),
      rowPolicyApp: isRowPolicyApp(app),
    },
    dataClassification,
    accessMatrix: {
      roles,
      publicSurface: {
        enabled: Boolean(app.auth?.public || app.landing || publicForms.length),
        read: [...(app.auth?.public?.read ?? [])].sort(),
        hasLanding: Boolean(app.landing),
        publicForms,
      },
      authorityLock,
    },
    retentionSchedule: {
      appRetention: app.retention ?? null,
      resourceRules: dataClassification
        .filter((r) => r.retention !== undefined || r.erasure !== undefined)
        .map((r) => ({
          resource: r.resource,
          ...(r.retention !== undefined ? { retention: r.retention } : {}),
          ...(r.erasure !== undefined ? { erasure: r.erasure } : {}),
        })),
    },
    securityPosture: {
      authProviders: [...(app.auth?.providers ?? [])].sort(),
      signUp: typeof app.auth?.signUp === 'string' ? app.auth.signUp : app.auth?.signUp ? 'configured' : 'invite',
      api: {
        enabled: Boolean(app.api),
        ...(app.api ? { version: app.api.version, network: Boolean(app.api.network) } : {}),
        events: [...(app.api?.events ?? [])].sort(),
        ...(app.api?.eventScope ? { eventScope: app.api.eventScope } : {}),
        publicSpec: Boolean(app.api?.publicSpec),
      },
      readAuditResources: dataClassification.filter((r) => r.auditedReads).map((r) => r.resource),
      configuredServices,
    },
    dependencies: {
      ...(packageName ? { packageName } : {}),
      ...(packageVersion ? { packageVersion } : {}),
      dependencyCount: Object.keys(dependenciesMap).length,
      dependencies: dependenciesMap,
      ...(lockfileSha256 ? { lockfileSha256 } : {}),
    },
  };

  const canonicalSha256 = sha256Hex(canonicalJson(corePayload));
  const signature = options.signingKey
    ? {
        algorithm: 'hmac-sha256' as const,
        ...(options.keyId ? { keyId: options.keyId } : {}),
        value: createHmac('sha256', options.signingKey).update(canonicalSha256, 'utf8').digest('hex'),
      }
    : undefined;

  return {
    ...corePayload,
    generatedAt,
    integrity: {
      canonicalSha256,
      ...(signature ? { signature } : {}),
    },
  };
}

/** Render a ComplianceEvidencePack as a clean auditor-ready Markdown report. */
export function renderComplianceMarkdown(pack: ComplianceEvidencePack): string {
  const lines: string[] = [
    `# Compliance Evidence Report — ${pack.app.name} (\`${pack.app.id}\`)`,
    '',
    `- **Generated:** ${pack.generatedAt}`,
    `- **Mistri Runtime:** \`${pack.app.runtimeVersion}\``,
    `- **Isolation Model:** \`auth.rows=${pack.app.authRows}\` (tenantApp=${pack.app.tenantApp}, rowPolicyApp=${pack.app.rowPolicyApp})`,
    `- **Evidence SHA-256:** \`${pack.integrity.canonicalSha256}\``,
    `- **Signature:** ${pack.integrity.signature ? `\`${pack.integrity.signature.algorithm}\`${pack.integrity.signature.keyId ? ` (keyId: \`${pack.integrity.signature.keyId}\`)` : ''} \`${pack.integrity.signature.value}\`` : 'unsigned'}`,
    '',
    '## 1. Data Classification Map',
    '',
    '| Resource | Access | Audited Reads | File Storage | Hidden Fields | PII-Suspected Fields |',
    '|---|---|---|---|---|---|',
    ...pack.dataClassification.map(
      (r) =>
        `| \`${r.resource}\` | \`${r.access}\` | ${r.auditedReads ? 'Yes' : 'No'} | ${r.hasFileStorage ? 'Yes' : 'No'} | ${r.hiddenFields.length ? r.hiddenFields.map((f) => `\`${f}\``).join(', ') : '—'} | ${r.piiSuspectedFields.length ? r.piiSuspectedFields.map((f) => `\`${f}\``).join(', ') : '—'} |`,
    ),
    '',
    '## 2. RBAC & Row-Policy Matrix',
    '',
    `- **authority.lock:** ${pack.accessMatrix.authorityLock.present ? `present (${pack.accessMatrix.authorityLock.lines} lines, SHA-256 \`${pack.accessMatrix.authorityLock.sha256}\`)` : 'absent'}`,
    `- **Public Surface:** ${pack.accessMatrix.publicSurface.enabled ? `enabled (read: ${pack.accessMatrix.publicSurface.read.join(', ') || 'none'}, landing: ${pack.accessMatrix.publicSurface.hasLanding}, publicForms: ${pack.accessMatrix.publicSurface.publicForms.join(', ') || 'none'})` : 'disabled'}`,
    '',
    '| Role | Realm | Service | Read | Write | Commands |',
    '|---|---|---|---|---|---|',
    ...pack.accessMatrix.roles.map(
      (r) =>
        `| \`${r.role}\` | \`${r.realm ?? 'app'}\` | ${r.service ? 'Yes' : 'No'} | \`${JSON.stringify(r.read)}\` | \`${JSON.stringify(r.write)}\` | ${r.commands.length ? r.commands.map((c) => `\`${c}\``).join(', ') : '—'} |`,
    ),
    '',
    '## 3. Security, Transport & Read-Audit Posture',
    '',
    `- **Auth Providers:** ${pack.securityPosture.authProviders.join(', ') || 'none'}`,
    `- **Sign-Up Mode:** \`${pack.securityPosture.signUp}\``,
    `- **App API:** ${pack.securityPosture.api.enabled ? `v${pack.securityPosture.api.version} (network=${pack.securityPosture.api.network}, events=${pack.securityPosture.api.events.join(', ') || 'none'}, publicSpec=${pack.securityPosture.api.publicSpec})` : 'disabled'}`,
    `- **Audited Read Resources:** ${pack.securityPosture.readAuditResources.join(', ') || 'none'}`,
    `- **Configured Services:** ${pack.securityPosture.configuredServices.map((s) => `${s.kind}:${s.name}`).join(', ') || 'none'}`,
    '',
    '## 4. Retention & Erasure Schedule',
    '',
    `- **App Retention:** \`${JSON.stringify(pack.retentionSchedule.appRetention)}\``,
    `- **Resource Rules:** ${pack.retentionSchedule.resourceRules.length}`,
    '',
    '## 5. Dependency Manifest (SBOM Summary)',
    '',
    `- **Declared Dependencies:** ${pack.dependencies.dependencyCount}`,
    ...(pack.dependencies.lockfileSha256 ? [`- **package-lock.json SHA-256:** \`${pack.dependencies.lockfileSha256}\``] : []),
    '',
  ];
  return lines.join('\n');
}

/** CLI entry point for `mistri audit-report` (and `mistri audit report`). */
export async function runAuditReportCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  now: () => number = Date.now,
): Promise<number> {
  const fail = (why: string) => {
    console.error(`mistri audit-report: ${why}`);
    return 1;
  };
  if (argv.includes('--help') || argv.includes('-h')) {
    write(HELP);
    return 0;
  }
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      flags['--format'] = 'json';
      continue;
    }
    if (['--app', '--config', '--out', '--format', '--sign-key-env', '--key-id'].includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return fail(`${arg} needs a value.\n${USAGE}`);
      if (Object.hasOwn(flags, arg)) return fail(`${arg} may be supplied only once.`);
      flags[arg] = value;
      i += 1;
      continue;
    }
    return fail(`unknown option "${arg}".\n${USAGE}`);
  }
  const format = flags['--format'] ?? 'json';
  if (format !== 'json' && format !== 'markdown') return fail(`--format must be "json" or "markdown", got "${format}".`);

  let signingKey: string | undefined;
  if (flags['--sign-key-env'] !== undefined) {
    const varName = flags['--sign-key-env'];
    if (!ENV_NAME_RE.test(varName)) return fail(`--sign-key-env must name a valid environment variable.`);
    const secret = process.env[varName];
    if (!secret) return fail(`Environment variable ${varName} (named by --sign-key-env) is not set or empty.`);
    signingKey = secret;
  }

  const appDir = resolve(flags['--app'] ?? '.');
  if (!existsSync(appDir)) return fail(`${flags['--app'] ?? appDir} is not a directory.`);
  const { loadApp } = await import('../app/apps.js');
  let loaded: Awaited<ReturnType<typeof loadApp>>;
  try {
    loaded = await loadApp(appDir);
  } catch (error) {
    return fail(`the App in ${appDir} did not load: ${(error as Error).message.split('\n')[0]}`);
  }

  const pack = generateComplianceEvidence({
    app: loaded.app,
    appDir,
    ...(flags['--config'] ? { configPath: flags['--config'] } : {}),
    ...(signingKey ? { signingKey } : {}),
    ...(flags['--key-id'] ? { keyId: flags['--key-id'] } : {}),
    now,
  });

  const output = format === 'markdown' ? renderComplianceMarkdown(pack) : JSON.stringify(pack, null, 2);
  if (flags['--out']) {
    const outPath = resolve(flags['--out']);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${output}\n`, 'utf8');
    write(`Wrote compliance evidence (${format}) to ${outPath} (sha256: ${pack.integrity.canonicalSha256})`);
    return 0;
  }
  write(output);
  return 0;
}
