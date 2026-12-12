/**
 * `mistri deploy verify --local` / `--url <origin>`: automated production-readiness HTTP contract verifier.
 *
 * Probes a running Mistri origin (or boots a local App via `--local`) across five security and
 * runtime invariants:
 *   1. `GET /readyz` -> HTTP 200 JSON + `X-Content-Type-Options: nosniff` + latency measurement
 *   2. `GET /` -> HTTP 200/302/303 + `X-Content-Type-Options: nosniff` + `Content-Security-Policy`
 *   3. `GET /api/auth/get-session` (fallback `/api/session`) -> `X-Content-Type-Options: nosniff` + `Cache-Control: no-store` / non-5xx
 *   4. `POST /api/update` with foreign `Origin: https://evil.example` -> HTTP 401/403 and no reflected/wildcard CORS
 *   5. `GET /api/live` -> HTTP 200 SSE, 204, or 401 (never 5xx)
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { findBaseDeployConfigFile, parseSafeJsonObject, resolveEnvironmentOverlay } from './environments.js';
import { detectTargetInDir, resolveDeployDir } from './targets/index.js';
import type { DeployTargetName } from './types.js';

type DeployVerifyStatus = 'pass' | 'warn' | 'fail';

interface DeployVerifyCheck {
  readonly id: 'readyz' | 'landing' | 'auth-session' | 'csrf-cors' | 'live';
  readonly name: string;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly status: DeployVerifyStatus;
  readonly httpStatus: number | null;
  readonly latencyMs: number;
  readonly message: string;
  readonly hint?: string;
}

interface DeployVerifySummary {
  readonly total: number;
  readonly pass: number;
  readonly warn: number;
  readonly fail: number;
}

interface DeployVerifyReport {
  readonly command: 'deploy-verify';
  readonly ok: boolean;
  readonly origin: string;
  readonly local: boolean;
  readonly environment: string | null;
  readonly checks: readonly DeployVerifyCheck[];
  readonly summary: DeployVerifySummary;
  readonly totalLatencyMs: number;
}

export interface DeployVerifyOptions {
  /** Explicit origin URL to verify (e.g. `http://127.0.0.1:4111` or `https://app.example.com`). */
  readonly url?: string;
  /** Verify against a local runtime / container origin. */
  readonly local?: boolean;
  /** Named deploy environment overlay (`--env <name>`). */
  readonly env?: string;
  readonly dir?: string;
  readonly dirExplicit?: boolean;
  readonly target?: DeployTargetName;
  readonly cwd?: string;
  /** Per-request HTTP timeout in milliseconds (default 10000). */
  readonly timeoutMs?: number;
  /** Optional custom fetch implementation (defaults to globalThis.fetch). */
  readonly fetch?: typeof globalThis.fetch;
  /** Optional seam for booting a local App / container when `--local` is passed without `--url`. */
  readonly bootLocal?: () => Promise<{ readonly url: string; readonly close: () => Promise<void> }>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const FOREIGN_ORIGIN = 'https://evil.example';

interface RawProbeResult {
  readonly ok: true;
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
  readonly latencyMs: number;
}

interface RawProbeError {
  readonly ok: false;
  readonly error: string;
  readonly latencyMs: number;
}

async function probeHttp(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly timeoutMs: number;
    readonly discardStream?: boolean;
  },
): Promise<RawProbeResult | RawProbeError> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${init.timeoutMs}ms`)), init.timeoutMs);
  const started = performance.now();
  try {
    const res = await fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: 'manual',
      signal: controller.signal,
    });
    let body = '';
    if (init.discardStream) {
      await res.body?.cancel().catch(() => {});
    } else {
      body = await res.text();
    }
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    return { ok: true, status: res.status, headers: res.headers, body, latencyMs };
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message, latencyMs };
  } finally {
    clearTimeout(timer);
  }
}

function hasNosniff(headers: Headers): boolean {
  return (headers.get('x-content-type-options') ?? '').trim().toLowerCase() === 'nosniff';
}

function resolveOriginFromDeployDir(options: DeployVerifyOptions): string | undefined {
  const cwd = options.cwd ?? process.cwd();
  let deployDir: string | undefined;
  try {
    if (options.dirExplicit && options.dir) {
      deployDir = resolve(cwd, options.dir);
    } else if (options.target) {
      deployDir = join(cwd, 'deploy', options.target);
    } else if (findBaseDeployConfigFile(cwd)) {
      deployDir = cwd;
    } else {
      deployDir = resolveDeployDir({ dir: join(cwd, 'deploy', 'cloudflare'), dirExplicit: false });
    }
  } catch {
    return undefined;
  }

  const baseFile = deployDir ? findBaseDeployConfigFile(deployDir) : undefined;
  if (baseFile && existsSync(baseFile)) {
    try {
      const raw = parseSafeJsonObject(readFileSync(baseFile, 'utf8'), baseFile);
      const overlay = resolveEnvironmentOverlay(raw, deployDir!, options.env, baseFile);
      const cfg = overlay.config;
      const fromCfg =
        cfg.url ??
        cfg.env?.MISTRI_PUBLIC_URL ??
        cfg.vars?.MISTRI_PUBLIC_URL ??
        (cfg.domain ? `https://${cfg.domain.replace(/^https?:\/\//i, '')}` : undefined) ??
        (cfg.host ? `https://${cfg.host.replace(/^https?:\/\//i, '')}` : undefined);
      if (fromCfg) return fromCfg.replace(/\/+$/, '');
    } catch {
      // Fall through to target files or local default.
    }
  }

  if (deployDir && existsSync(deployDir)) {
    const target = options.target ?? detectTargetInDir(deployDir);
    if (target === 'cloudrun' && existsSync(join(deployDir, 'cloudrun.json'))) {
      try {
        const spec = JSON.parse(readFileSync(join(deployDir, 'cloudrun.json'), 'utf8')) as { url?: string };
        if (spec.url) return spec.url.replace(/\/+$/, '');
      } catch {
        // ignore
      }
    }
    if (target === 'ecs' && existsSync(join(deployDir, 'ecs.json'))) {
      try {
        const spec = JSON.parse(readFileSync(join(deployDir, 'ecs.json'), 'utf8')) as { url?: string };
        if (spec.url) return spec.url.replace(/\/+$/, '');
      } catch {
        // ignore
      }
    }
    if (target === 'k8s' && existsSync(join(deployDir, 'k8s.json'))) {
      try {
        const spec = JSON.parse(readFileSync(join(deployDir, 'k8s.json'), 'utf8')) as { url?: string; host?: string };
        const u = spec.url ?? (spec.host ? `https://${spec.host}` : undefined);
        if (u) return u.replace(/\/+$/, '');
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}

/**
 * Run automated production-readiness HTTP contract checks against a running Mistri server
 * or local runtime container.
 */
export async function runDeployVerify(options: DeployVerifyOptions = {}): Promise<DeployVerifyReport> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const isLocal = Boolean(options.local);
  const environment = options.env ?? null;

  let booted: { readonly url: string; readonly close: () => Promise<void> } | undefined;
  let origin: string;

  if (options.url) {
    origin = options.url.replace(/\/+$/, '');
  } else if (isLocal && options.bootLocal) {
    booted = await options.bootLocal();
    origin = booted.url.replace(/\/+$/, '');
  } else if (isLocal) {
    const configured = process.env.MISTRI_PUBLIC_URL;
    if (configured && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(configured)) {
      origin = configured.replace(/\/+$/, '');
    } else {
      const port = process.env.PORT && /^\d+$/.test(process.env.PORT) ? process.env.PORT : '4111';
      origin = `http://127.0.0.1:${port}`;
    }
  } else {
    const resolved = resolveOriginFromDeployDir(options);
    if (!resolved) {
      throw new Error('Could not determine target origin. Pass --url <origin> or --local.');
    }
    origin = resolved;
  }

  const checks: DeployVerifyCheck[] = [];
  const startedAll = performance.now();

  try {
    // 1. GET /readyz -> HTTP 200 JSON + X-Content-Type-Options: nosniff + latency
    {
      const res = await probeHttp(fetchImpl, `${origin}/readyz`, { method: 'GET', timeoutMs });
      if (!res.ok) {
        checks.push(
          Object.freeze({
            id: 'readyz',
            name: 'Readiness probe',
            method: 'GET',
            path: '/readyz',
            status: 'fail',
            httpStatus: null,
            latencyMs: res.latencyMs,
            message: `GET /readyz failed: ${res.error}`,
            hint: 'Ensure the Mistri server is running and reachable at the target origin.',
          }),
        );
      } else {
        const problems: string[] = [];
        if (res.status !== 200) problems.push(`expected HTTP 200, got ${res.status}`);
        let parsedBody: Record<string, unknown> | undefined;
        try {
          const parsed = JSON.parse(res.body);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedBody = parsed as Record<string, unknown>;
          }
        } catch {
          parsedBody = undefined;
        }
        if (!parsedBody) {
          problems.push('body is not a JSON object');
        } else {
          if (parsedBody.ok === false || parsedBody.ready === false) {
            problems.push('readiness payload reports not ready');
          }
          if (parsedBody.stores && typeof parsedBody.stores === 'object' && !Array.isArray(parsedBody.stores)) {
            const badStores = Object.entries(parsedBody.stores as Record<string, unknown>)
              .filter(([, state]) => state === false || state === 'behind' || state === 'refused' || state === 'error')
              .map(([name, state]) => `${name}=${String(state)}`);
            if (badStores.length) {
              problems.push(`unhealthy store(s): ${badStores.join(', ')}`);
            }
          }
        }
        if (!hasNosniff(res.headers)) problems.push('missing X-Content-Type-Options: nosniff');

        checks.push(
          Object.freeze({
            id: 'readyz',
            name: 'Readiness probe',
            method: 'GET',
            path: '/readyz',
            status: problems.length ? 'fail' : 'pass',
            httpStatus: res.status,
            latencyMs: res.latencyMs,
            message: problems.length
              ? `GET /readyz failed contract: ${problems.join('; ')}.`
              : `HTTP 200 JSON with X-Content-Type-Options: nosniff (${res.latencyMs}ms).`,
            ...(problems.length
              ? {
                  hint: problems.some((p) => p.includes('store'))
                    ? 'Run `mistri migrate stores up` before serving traffic and re-verify /readyz.'
                    : 'Verify /readyz returns 200 JSON with X-Content-Type-Options: nosniff.',
                }
              : {}),
          }),
        );
      }
    }

    // 2. GET / -> HTTP 200/302/303 + X-Content-Type-Options: nosniff + Content-Security-Policy
    {
      const res = await probeHttp(fetchImpl, `${origin}/`, { method: 'GET', timeoutMs });
      if (!res.ok) {
        checks.push(
          Object.freeze({
            id: 'landing',
            name: 'Landing & security headers',
            method: 'GET',
            path: '/',
            status: 'fail',
            httpStatus: null,
            latencyMs: res.latencyMs,
            message: `GET / failed: ${res.error}`,
            hint: 'Ensure the root route serves HTTP 200 or 302 with security headers.',
          }),
        );
      } else {
        const failures: string[] = [];
        const warnings: string[] = [];
        const validStatus = res.status === 200 || res.status === 302 || res.status === 303;
        if (!validStatus) failures.push(`expected HTTP 200/302, got ${res.status}`);
        if (!hasNosniff(res.headers)) failures.push('missing X-Content-Type-Options: nosniff');
        const csp = (res.headers.get('content-security-policy') ?? '').trim();
        if (!csp) {
          if (res.status === 200) failures.push('missing Content-Security-Policy header');
          else warnings.push('redirect response omits Content-Security-Policy header');
        }
        const status: DeployVerifyStatus = failures.length ? 'fail' : warnings.length ? 'warn' : 'pass';
        checks.push(
          Object.freeze({
            id: 'landing',
            name: 'Landing & security headers',
            method: 'GET',
            path: '/',
            status,
            httpStatus: res.status,
            latencyMs: res.latencyMs,
            message: failures.length
              ? `GET / failed security header contract: ${failures.join('; ')}.`
              : warnings.length
                ? `HTTP ${res.status} with nosniff (${warnings.join('; ')}).`
                : `HTTP ${res.status} with nosniff and Content-Security-Policy (${res.latencyMs}ms).`,
            ...(status !== 'pass'
              ? { hint: 'Ensure reverse proxies preserve Mistri X-Content-Type-Options and Content-Security-Policy headers.' }
              : {}),
          }),
        );
      }
    }

    // 3. GET /api/auth/get-session (or /api/session) -> nosniff + Cache-Control: no-store + non-5xx
    {
      let probePath = '/api/auth/get-session';
      let res = await probeHttp(fetchImpl, `${origin}${probePath}`, { method: 'GET', timeoutMs });
      if (res.ok && res.status === 404) {
        const fallback = await probeHttp(fetchImpl, `${origin}/api/session`, { method: 'GET', timeoutMs });
        if (fallback.ok && fallback.status !== 404) {
          probePath = '/api/session';
          res = fallback;
        }
      }
      if (!res.ok) {
        checks.push(
          Object.freeze({
            id: 'auth-session',
            name: 'Auth session posture',
            method: 'GET',
            path: probePath,
            status: 'fail',
            httpStatus: null,
            latencyMs: res.latencyMs,
            message: `GET ${probePath} failed: ${res.error}`,
            hint: 'Verify the auth session endpoint is reachable and never returns 5xx.',
          }),
        );
      } else {
        const failures: string[] = [];
        const warnings: string[] = [];
        if (res.status >= 500) failures.push(`returned server error HTTP ${res.status}`);
        if (!hasNosniff(res.headers)) failures.push('missing X-Content-Type-Options: nosniff');
        const cacheControl = (res.headers.get('cache-control') ?? '').toLowerCase();
        const hasNoStore = /\bno-store\b/.test(cacheControl);
        if (/\bpublic\b/.test(cacheControl)) {
          failures.push('Cache-Control must not be public on session responses');
        } else if (!hasNoStore) {
          if (res.status === 200) failures.push('missing Cache-Control: no-store on HTTP 200 session response');
          else warnings.push('Cache-Control header does not include no-store');
        }
        const status: DeployVerifyStatus = failures.length ? 'fail' : warnings.length ? 'warn' : 'pass';
        checks.push(
          Object.freeze({
            id: 'auth-session',
            name: 'Auth session posture',
            method: 'GET',
            path: probePath,
            status,
            httpStatus: res.status,
            latencyMs: res.latencyMs,
            message: failures.length
              ? `GET ${probePath} failed auth posture: ${failures.join('; ')}.`
              : warnings.length
                ? `HTTP ${res.status} with nosniff (${warnings.join('; ')}).`
                : `HTTP ${res.status} with nosniff and Cache-Control: no-store (${res.latencyMs}ms).`,
            ...(status !== 'pass'
              ? { hint: 'Ensure session endpoints return Cache-Control: no-store, X-Content-Type-Options: nosniff, and never 5xx.' }
              : {}),
          }),
        );
      }
    }

    // 4. POST /api/update with foreign Origin -> HTTP 401/403 and no reflected/wildcard ACAO
    {
      const res = await probeHttp(fetchImpl, `${origin}/api/update`, {
        method: 'POST',
        headers: {
          Origin: FOREIGN_ORIGIN,
          'Content-Type': 'application/json',
        },
        body: '{}',
        timeoutMs,
      });
      if (!res.ok) {
        checks.push(
          Object.freeze({
            id: 'csrf-cors',
            name: 'Cross-origin write refusal',
            method: 'POST',
            path: '/api/update',
            status: 'fail',
            httpStatus: null,
            latencyMs: res.latencyMs,
            message: `POST /api/update failed: ${res.error}`,
            hint: 'Ensure cross-origin writes return HTTP 401 or 403.',
          }),
        );
      } else {
        const failures: string[] = [];
        if (res.status !== 401 && res.status !== 403) {
          failures.push(`expected HTTP 401 or 403 for foreign Origin, got ${res.status}`);
        }
        const acao = (res.headers.get('access-control-allow-origin') ?? '').trim();
        if (acao === FOREIGN_ORIGIN || acao === '*') {
          failures.push(`leaked Access-Control-Allow-Origin: ${acao}`);
        }
        checks.push(
          Object.freeze({
            id: 'csrf-cors',
            name: 'Cross-origin write refusal',
            method: 'POST',
            path: '/api/update',
            status: failures.length ? 'fail' : 'pass',
            httpStatus: res.status,
            latencyMs: res.latencyMs,
            message: failures.length
              ? `Cross-origin write check failed: ${failures.join('; ')}.`
              : `Refused foreign Origin with HTTP ${res.status} and no reflected ACAO (${res.latencyMs}ms).`,
            ...(failures.length
              ? { hint: 'Enforce same-origin / CSRF checks on write routes and never reflect untrusted Origin headers in ACAO.' }
              : {}),
          }),
        );
      }
    }

    // 5. GET /api/live -> HTTP 200 SSE, 204, or 401 (never 5xx)
    {
      const res = await probeHttp(fetchImpl, `${origin}/api/live`, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        timeoutMs,
        discardStream: true,
      });
      if (!res.ok) {
        checks.push(
          Object.freeze({
            id: 'live',
            name: 'Live sync endpoint',
            method: 'GET',
            path: '/api/live',
            status: 'fail',
            httpStatus: null,
            latencyMs: res.latencyMs,
            message: `GET /api/live failed: ${res.error}`,
            hint: 'Ensure /api/live answers 200 (text/event-stream), 204 (--no-live), or 401 (auth required).',
          }),
        );
      } else {
        let status: DeployVerifyStatus = 'pass';
        let message: string;
        if (res.status >= 500) {
          status = 'fail';
          message = `GET /api/live returned server error HTTP ${res.status}.`;
        } else if (res.status === 200) {
          const ct = (res.headers.get('content-type') ?? '').toLowerCase();
          if (ct.includes('text/event-stream')) {
            message = `HTTP 200 text/event-stream SSE ready (${res.latencyMs}ms).`;
          } else {
            status = 'warn';
            message = `HTTP 200 without text/event-stream Content-Type (${ct || 'none'}).`;
          }
        } else if (res.status === 204) {
          message = `HTTP 204 live sync disabled (${res.latencyMs}ms).`;
        } else if (res.status === 401) {
          message = `HTTP 401 authentication required for live sync (${res.latencyMs}ms).`;
        } else {
          status = 'fail';
          message = `GET /api/live returned unexpected HTTP ${res.status} (expected 200 SSE, 204, or 401).`;
        }
        checks.push(
          Object.freeze({
            id: 'live',
            name: 'Live sync endpoint',
            method: 'GET',
            path: '/api/live',
            status,
            httpStatus: res.status,
            latencyMs: res.latencyMs,
            message,
            ...(status !== 'pass' ? { hint: 'Check reverse-proxy SSE buffering and live-sync store configuration.' } : {}),
          }),
        );
      }
    }
  } finally {
    if (booted) await booted.close().catch(() => {});
  }

  const totalLatencyMs = Math.max(0, Math.round(performance.now() - startedAll));
  const summary: DeployVerifySummary = Object.freeze({
    total: checks.length,
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  });

  return Object.freeze({
    command: 'deploy-verify',
    ok: summary.fail === 0,
    origin,
    local: isLocal,
    environment,
    checks: Object.freeze(checks),
    summary,
    totalLatencyMs,
  });
}

/** Format a `DeployVerifyReport` as a clean PASS/WARN/FAIL table. */
export function formatDeployVerifyReport(report: DeployVerifyReport): string {
  const mode = report.local ? 'local' : 'remote';
  const envPart = report.environment ? `, env=${report.environment}` : '';
  const header = `mistri deploy verify (${mode}${envPart}) — ${report.origin}: ${report.ok ? 'PASS' : 'FAIL'} (${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail, ${report.totalLatencyMs}ms)`;
  const lines = [header, `  ${'STATUS'.padEnd(6)}  ${'CHECK'.padEnd(14)}  ${'HTTP'.padEnd(4)}  ${'TIME'.padEnd(7)}  DETAILS`];
  for (const check of report.checks) {
    const badge = check.status === 'pass' ? 'PASS' : check.status === 'warn' ? 'WARN' : 'FAIL';
    const httpCol = check.httpStatus !== null ? String(check.httpStatus) : 'ERR';
    const timeCol = `${check.latencyMs}ms`;
    lines.push(`  [${badge}]  ${check.id.padEnd(14)}  ${httpCol.padEnd(4)}  ${timeCol.padEnd(7)}  ${check.message}`);
    if (check.hint) {
      lines.push(`          hint: ${check.hint}`);
    }
  }
  return lines.join('\n');
}
