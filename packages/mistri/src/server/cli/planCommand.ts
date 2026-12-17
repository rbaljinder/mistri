/** Parse offline planning requests and load a trusted App only for an explicit --app. */
import { parseArgs } from 'node:util';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { planCapabilities, renderPlan } from '../capabilities.js';

const USAGE = `mistri plan [<request>] [--app <dir>] [--json]
Find built-in features for a request, or omit the request to list the catalog (Preview).
Only use --app on trusted projects. It loads the App and its commands to report declarations.
Example: mistri plan "staff login and password resets" --json`;

export async function runPlanCommand(argv: string[]): Promise<number> {
  let input;
  try {
    input = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { app: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch {
    console.error(USAGE);
    return 2;
  }
  const { values, positionals } = input;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const request = positionals.join(' ').trim();
  if ((values.app !== undefined && !values.app.trim()) || (positionals.length && !request)) {
    console.error(USAGE);
    return 2;
  }
  let loaded;
  if (values.app) {
    const dir = resolve(values.app);
    try {
      loaded = await (await import('../app/apps.js')).loadApp(dir);
    } catch {
      const found = existsSync(dir);
      const code = found ? 'app-load-failed' : 'app-path-missing';
      const message = found
        ? 'Could not inspect the App. Check its entry and dependencies with mistri check from the trusted project directory.'
        : 'The App path does not exist. Pass --app with the directory containing app.ts, app.mjs or app.json, or omit --app for offline planning.';
      if (values.json) console.log(JSON.stringify({ schemaVersion: 1, inspected: false, error: { code, message } }));
      else console.error('mistri plan: ' + message);
      return 1;
    }
  }
  const plan = planCapabilities(request, loaded);
  process.stdout.write(values.json ? JSON.stringify(plan, null, 2) + '\n' : renderPlan(plan));
  return 0;
}
