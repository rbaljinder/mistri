/**
 * Additional static checks for `mistri check`: Preview sub-path imports across App source files,
 * read-audit retention advisory, and job lease/timeout vs built-in integration call budget.
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { LoadedApp } from '../app/apps.js';
import { isTenantApp } from '../../shared/appModel.js';
import { previewImportsUsed } from '../../shared/preview.js';

/** Built-in per-attempt integration call timeout (integrations/integrationRuntime.ts CALL_LIMITS.timeoutMs). */
const INTEGRATION_CALL_TIMEOUT_MS = 12_000;
/** Default job store lease duration when omitted (jobs/jobLoader.ts). */
const DEFAULT_JOB_LEASE_MS = 30_000;

/** Scan an App's authored source files for imports of Preview package entry points. */
export async function appPreviewImports(
  loaded: LoadedApp,
  appDir: string,
  extraFiles: readonly (string | undefined)[] = [],
): Promise<string[]> {
  const paths = new Set<string>();
  const add = (file: string | undefined) => {
    if (!file) return;
    paths.add(file.startsWith('/') ? file : join(appDir, file));
  };
  add(loaded.path);
  for (const mod of loaded.modules ?? []) add(mod);
  add(loaded.commands?.file);
  for (const file of loaded.pageFiles ?? []) add(file);
  for (const route of loaded.routes ?? []) add(route.file);
  add(loaded.middleware?.file);
  for (const entry of Object.values(loaded.components?.entries ?? {})) {
    for (const source of entry.sources) add(source);
  }
  for (const source of loaded.components?.kit?.sources ?? []) add(source);
  for (const file of extraFiles) {
    if (file) paths.add(resolve(file));
  }
  const contents = await Promise.all([...paths].filter((p) => /\.[cm]?[jt]sx?$/i.test(p)).map((p) => readFile(p, 'utf8').catch(() => '')));
  return previewImportsUsed(contents);
}

/** Minimum leaseMs whose defaultAttemptTimeoutMs(leaseMs) meets INTEGRATION_CALL_TIMEOUT_MS (leaseMs - 5_000 >= 12_000). */
const MIN_INTEGRATION_LEASE_MS = INTEGRATION_CALL_TIMEOUT_MS + 5_000;

/**
 * Advisory when a jobs module declares both integrations and jobs/workflows with a store lease so short
 * that the derived per-attempt timeout (`defaultAttemptTimeoutMs(leaseMs)`) is below the built-in 12,000 ms
 * integration call timeout.
 */
export async function jobLeaseIntegrationWarnings(jobsFile: string | undefined): Promise<string[]> {
  if (!jobsFile) return [];
  try {
    const { defaultAttemptTimeoutMs, loadJobModule } = await import('../jobs/jobLoader.js');
    const mod = await loadJobModule(resolve(jobsFile));
    if (!mod.integrations) return [];
    if (!mod.jobs.size && !mod.workflows.size) return [];
    const warnings: string[] = [];
    const maxJobLeaseMs = Math.max(0, ...[...mod.jobs.values()].map((job) => job.leaseMs ?? 0));
    const storeLeaseMs = mod.store?.leaseMs ?? (maxJobLeaseMs > DEFAULT_JOB_LEASE_MS ? maxJobLeaseMs : DEFAULT_JOB_LEASE_MS);
    const storeAttemptMs = defaultAttemptTimeoutMs(storeLeaseMs);
    if (storeAttemptMs < INTEGRATION_CALL_TIMEOUT_MS) {
      warnings.push(
        `jobs store leaseMs (${storeLeaseMs}ms) yields a ${storeAttemptMs}ms attempt timeout, below the built-in ${INTEGRATION_CALL_TIMEOUT_MS}ms integration call budget [job-lease-below-integration-budget]: ` +
          `a job invoking an integration can time out before the integration call completes. Raise store.leaseMs to at least ${MIN_INTEGRATION_LEASE_MS}ms.`,
      );
    }
    for (const [name, job] of mod.jobs) {
      const effectiveTimeout =
        job.timeoutMs ?? (job.leaseMs !== undefined ? Math.min(storeAttemptMs, defaultAttemptTimeoutMs(job.leaseMs)) : undefined);
      if (effectiveTimeout !== undefined && effectiveTimeout < INTEGRATION_CALL_TIMEOUT_MS) {
        warnings.push(
          `job "${name}" timeout (${effectiveTimeout}ms) is below the built-in ${INTEGRATION_CALL_TIMEOUT_MS}ms integration call budget [job-lease-below-integration-budget]: ` +
            `raise its timeoutMs (or leaseMs to at least ${MIN_INTEGRATION_LEASE_MS}ms) so integration calls are not cut short.`,
        );
      }
    }
    return warnings;
  } catch {
    return [];
  }
}

/**
 * Advisory when a Tenant App configures `postgresSearch(...)` in its source files without specifying
 * an isolated `schema` (such as `schema: 'mistri_search'`). Sharing the business PostgreSQL database's
 * `public` schema causes search index tables to appear during schema introspection and fail tenant
 * policy coverage checks.
 */
export async function postgresSearchSchemaWarnings(
  loaded: LoadedApp | undefined,
  appDir: string,
): Promise<Array<{ file: string; message: string }>> {
  if (!loaded || !isTenantApp(loaded.app)) return [];
  const { readdir } = await import('node:fs/promises');
  const candidates = new Set<string>();
  const addDir = async (dir: string) => {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!/\.[cm]?[jt]sx?$/i.test(entry.name) || /\.test\.[cm]?[jt]sx?$/i.test(entry.name)) continue;
        candidates.add(join(dir, entry.name));
      }
    } catch {
      /* directory absent or unreadable */
    }
  };
  await addDir(appDir);
  await addDir(join(appDir, 'src'));
  for (const mod of loaded.modules ?? []) {
    if (/\.[cm]?[jt]sx?$/i.test(mod)) candidates.add(mod.startsWith('/') ? mod : join(appDir, mod));
  }
  const findings: Array<{ file: string; message: string }> = [];
  for (const file of candidates) {
    const text = await readFile(file, 'utf8').catch(() => '');
    if (!text.includes('postgresSearch(')) continue;
    // Match each postgresSearch(...) call block up to a reasonable window and check for an explicit schema option.
    const pattern = /\bpostgresSearch\s*\(/g;
    let match: RegExpExecArray | null;
    let missingSchema = false;
    while ((match = pattern.exec(text)) !== null) {
      let depth = 1;
      let i = match.index + match[0].length;
      const limit = Math.min(text.length, i + 4000);
      while (i < limit && depth > 0) {
        const ch = text[i];
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        i++;
      }
      const callBody = text.slice(match.index + match[0].length, i);
      if (!/\bschema\s*:/.test(callBody)) {
        missingSchema = true;
        break;
      }
    }
    if (missingSchema) {
      findings.push({
        file,
        message:
          `Tenant App calls postgresSearch() without an isolated schema [postgres-search-shared-schema]: ` +
          `if the search index shares the business PostgreSQL database, pass schema: 'mistri_search' so search tables live outside public and never collide with tenant policy coverage.`,
      });
    }
  }
  return findings;
}
