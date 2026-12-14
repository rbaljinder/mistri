/** Preview a built-in App change and report safe edits or a manual review. */
import { parseArgs } from 'node:util';
import { previewAuth } from './addPlan.js';

const USAGE = `mistri add auth --dry-run [--app <dir>] [--json]
Preview email sign-in without running project code or editing files (Preview).
The default directory is the current one. See mistri docs sign-in.`;

export async function runAddCommand(argv: string[]): Promise<number> {
  let input;
  try {
    input = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        app: { type: 'string', default: '.' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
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
  if (positionals.length !== 1 || positionals[0] !== 'auth' || !values['dry-run'] || !values.app.trim()) {
    console.error(USAGE);
    return 2;
  }
  const plan = previewAuth(values.app);
  if (values.json) console.log(JSON.stringify(plan, null, 2));
  else {
    console.log(`Add auth · ${plan.status} (Preview, no files changed)`);
    if (plan.found.length) console.log('Found ' + plan.found.join(', '));
    for (const edit of plan.edits) console.log(`${edit.file}:${edit.line}:${edit.column}\n+ ${edit.insert.trim()}`);
    console.log(plan.reason);
    console.log('See mistri docs sign-in');
  }
  return plan.status === 'manual' ? 1 : 0;
}
