/**
 * `mistri perf`: `Server-Timing` `flights=N` database round-trip budget checker.
 *
 * Fetches one or more endpoints on a Mistri server started with `MISTRI_SERVER_TIMING=1`
 * (or `--dev`), or boots an ephemeral local server for `--app <dir>` to probe the App's
 * routes automatically, parses `flights=N` from the `Server-Timing` header, and verifies
 * every endpoint stays within `--budget <n>` round trips.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { roundTrips } from '../testing/roundTrips.js';

const USAGE = `mistri perf [--app <dir>] [--config <path>] [--as <role>] [--budget <n>] [--header <Name: Value>] [--json] [<url> ...]`;

interface PerfEndpointResult {
  readonly url: string;
  readonly status: number;
  readonly flights: number | null;
  readonly budget: number;
  readonly durationMs: number;
  readonly withinBudget: boolean;
  readonly error?: string;
}

/** Parse total database flights from a `Server-Timing` header string, or `null` if absent. */
export function parseServerTimingFlights(header: string | null | undefined): number | null {
  if (!header) return null;
  try {
    return roundTrips(header);
  } catch {
    return null;
  }
}

async function discoverAppProbeRoutes(appDir: string): Promise<string[]> {
  const { loadApp } = await import('../app/apps.js');
  const loaded = await loadApp(appDir);
  const app = loaded.app;
  const routes = new Set<string>(['/api/apps']);
  if (app.id) {
    routes.add(`/api/apps/${encodeURIComponent(app.id)}`);
    if (app.resources) {
      for (const key of Object.keys(app.resources).slice(0, 8)) {
        routes.add(`/api/apps/${encodeURIComponent(app.id)}/resources/${encodeURIComponent(key)}`);
      }
    }
  }
  return [...routes];
}

export async function runPerfCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    write(
      `${USAGE}\n\nMeasure database round trips (Server-Timing \`flights=N\`) against a per-request budget.\n` +
        '  --app <dir>           boot an ephemeral server for this App and probe its routes\n' +
        '  --config <path>       mistri.json naming the App database (used with --app)\n' +
        '  --as <role>           optional X-Mistri-As-Role header when probing in dev mode\n' +
        '  --budget <n>          maximum allowed DB flights per request (default: 3)\n' +
        '  --header <Name: Val>  extra HTTP request header (repeatable, e.g. Cookie or Authorization)\n' +
        '  --json                emit machine-readable JSON results\n' +
        'Exit codes: 0 all URLs within budget, 1 over budget or failed, 2 invalid arguments.',
    );
    return argv.length ? 0 : 2;
  }

  let budget = 3;
  let json = false;
  let appDir: string | undefined;
  let configPath: string | undefined;
  let asRole: string | undefined;
  const headers: Record<string, string> = {};
  const urls: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--app') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --app requires a directory.\n${USAGE}`);
        return 2;
      }
      appDir = resolve(val);
      continue;
    }
    if (arg === '--config') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --config requires a file path.\n${USAGE}`);
        return 2;
      }
      configPath = resolve(val);
      continue;
    }
    if (arg === '--as') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --as requires a role name.\n${USAGE}`);
        return 2;
      }
      asRole = val;
      continue;
    }
    if (arg === '--budget') {
      const val = argv[++i];
      if (val === undefined || !/^\d+$/.test(val)) {
        console.error(`mistri perf: --budget requires a non-negative integer.\n${USAGE}`);
        return 2;
      }
      budget = Number(val);
      continue;
    }
    if (arg === '--header' || arg === '-H') {
      const raw = argv[++i];
      const colon = raw?.indexOf(':') ?? -1;
      if (!raw || colon <= 0) {
        console.error(`mistri perf: --header expects "Name: Value".\n${USAGE}`);
        return 2;
      }
      headers[raw.slice(0, colon).trim()] = raw.slice(colon + 1).trim();
      continue;
    }
    if (arg === '--url') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --url requires a URL.\n${USAGE}`);
        return 2;
      }
      urls.push(val);
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`mistri perf: unknown option "${arg}".\n${USAGE}`);
      return 2;
    }
    urls.push(arg);
  }

  if (asRole) {
    headers['x-mistri-as-role'] = asRole;
  }

  if (!urls.length && !appDir) {
    console.error(`mistri perf: provide at least one URL or --app <dir>.\n${USAGE}`);
    return 2;
  }

  let cleanup: (() => Promise<void>) | undefined;
  const prevTiming = process.env.MISTRI_SERVER_TIMING;

  try {
    if (appDir) {
      process.env.MISTRI_SERVER_TIMING = '1';
      const [{ createHandler }, { findConfig }] = await Promise.all([
        import('../embed/handler.js'),
        import('@mistriwork/engine/server/config/profile.js'),
      ]);
      const resolvedConfig = configPath ?? findConfig({ app: appDir })?.path ?? resolve(appDir, 'mistri.json');
      const discovered = urls.length ? [] : await discoverAppProbeRoutes(appDir);
      const embedded = createHandler({
        app: appDir,
        basePath: '',
        publicOrigin: 'http://127.0.0.1',
        config: resolvedConfig,
      });
      await embedded.ready;
      const srv = createServer(embedded.node);
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(0, '127.0.0.1', () => resolveListen());
      });
      const { port } = srv.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      cleanup = async () => {
        await new Promise<void>((res) => srv.close(() => res()));
        await embedded.close();
      };
      if (!urls.length) {
        for (const path of discovered) urls.push(`${baseUrl}${path}`);
      } else {
        for (let i = 0; i < urls.length; i++) {
          if (urls[i]!.startsWith('/')) urls[i] = `${baseUrl}${urls[i]!}`;
        }
      }
    }

    const results: PerfEndpointResult[] = [];
    for (const url of urls) {
      const start = performance.now();
      try {
        const res = await fetcher(url, { headers });
        const durationMs = Math.round(performance.now() - start);
        const timing = res.headers.get('server-timing');
        const flights = parseServerTimingFlights(timing);
        if (flights === null) {
          results.push({
            url,
            status: res.status,
            flights: null,
            budget,
            durationMs,
            withinBudget: false,
            error: 'Missing Server-Timing header (start server with MISTRI_SERVER_TIMING=1 or mistri dev).',
          });
        } else {
          results.push({
            url,
            status: res.status,
            flights,
            budget,
            durationMs,
            withinBudget: res.ok && flights <= budget,
            ...(!res.ok ? { error: `HTTP ${res.status}` } : {}),
          });
        }
      } catch (err) {
        results.push({
          url,
          status: 0,
          flights: null,
          budget,
          durationMs: Math.round(performance.now() - start),
          withinBudget: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const ok = results.every((r) => r.withinBudget);
    if (json) {
      write(JSON.stringify({ ok, budget, results }, null, 2));
    } else {
      for (const r of results) {
        const mark = r.withinBudget ? 'PASS' : 'FAIL';
        const detail =
          r.flights !== null ? `flights=${r.flights}/${r.budget} (${r.durationMs}ms, HTTP ${r.status})` : (r.error ?? 'no timing');
        write(`${mark}  ${r.url}  ${detail}`);
      }
    }
    return ok ? 0 : 1;
  } catch (err) {
    console.error(`mistri perf: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (prevTiming === undefined) delete process.env.MISTRI_SERVER_TIMING;
    else process.env.MISTRI_SERVER_TIMING = prevTiming;
    await cleanup?.();
  }
}
