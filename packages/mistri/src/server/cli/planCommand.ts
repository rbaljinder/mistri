/** Parse offline planning requests and load a trusted App only for an explicit --app. */
import { parseArgs } from 'node:util';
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
  const loaded = values.app ? await (await import('../app/apps.js')).loadApp(resolve(values.app)) : undefined;
  const plan = planCapabilities(request, loaded);
  process.stdout.write(values.json ? JSON.stringify(plan, null, 2) + '\n' : renderPlan(plan));
  return 0;
}
