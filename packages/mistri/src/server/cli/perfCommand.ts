/**
 * `mistri perf`: `Server-Timing` `flights=N` database round-trip budget checker.
 *
 * Fetches one or more endpoints on a Mistri server started with `MISTRI_SERVER_TIMING=1`
 * (or `--dev`), parses `flights=N` from the `Server-Timing` header, and verifies every
 * endpoint stays within `--budget <n>` round trips.
 */
import { roundTrips } from '../testing/roundTrips.js';

const USAGE = `mistri perf [--budget <n>] [--header <Name: Value>] [--json] <url> [<url> ...]`;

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

export async function runPerfCommand(
  argv: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    write(
      `${USAGE}\n\nMeasure database round trips (Server-Timing \`flights=N\`) against a per-request budget.\n` +
        '  --budget <n>          maximum allowed DB flights per request (default: 3)\n' +
        '  --header <Name: Val>  extra HTTP request header (repeatable, e.g. Cookie or Authorization)\n' +
        '  --json                emit machine-readable JSON results\n' +
        'Exit codes: 0 all URLs within budget, 1 over budget or failed.',
    );
    return argv.length ? 0 : 1;
  }

  let budget = 3;
  let json = false;
  const headers: Record<string, string> = {};
  const urls: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--budget') {
      const val = argv[++i];
      if (val === undefined || !/^\d+$/.test(val)) {
        console.error(`mistri perf: --budget requires a non-negative integer.\n${USAGE}`);
        return 1;
      }
      budget = Number(val);
      continue;
    }
    if (arg === '--header' || arg === '-H') {
      const raw = argv[++i];
      const colon = raw?.indexOf(':') ?? -1;
      if (!raw || colon <= 0) {
        console.error(`mistri perf: --header expects "Name: Value".\n${USAGE}`);
        return 1;
      }
      headers[raw.slice(0, colon).trim()] = raw.slice(colon + 1).trim();
      continue;
    }
    if (arg === '--url') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        console.error(`mistri perf: --url requires a URL.\n${USAGE}`);
        return 1;
      }
      urls.push(val);
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`mistri perf: unknown option "${arg}".\n${USAGE}`);
      return 1;
    }
    urls.push(arg);
  }

  if (!urls.length) {
    console.error(`mistri perf: provide at least one URL.\n${USAGE}`);
    return 1;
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
}
