/** Review a built-in App change or apply the exact reviewed edits. */
import { parseArgs } from 'node:util';
import { applyReviewed } from './addEdits.js';
import { previewAuth } from './addPlan.js';

const USAGE = `mistri add auth --dry-run [--app <dir>] [--json]
mistri add auth --apply <review> [--app <dir>] [--json]
Preview or apply email sign-in and an account access test (Preview).
Review all edits first. Only --apply writes files.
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
        apply: { type: 'string' },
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
  if (
    positionals.length !== 1 ||
    positionals[0] !== 'auth' ||
    Boolean(values['dry-run']) === (values.apply !== undefined) ||
    (values.apply !== undefined && !/^[a-f0-9]{64}$/.test(values.apply)) ||
    !values.app.trim()
  ) {
    console.error(USAGE);
    return 2;
  }
  const preview = previewAuth(values.app);
  const plan =
    !values.apply || preview.status !== 'proposed'
      ? preview
      : applyReviewed(values.app, preview, values.apply)
        ? {
            ...preview,
            dryRun: false,
            status: 'applied',
            reason: 'Run mistri check and node --test tests/auth.test.ts with a SQLite fixture in your trusted project.',
          }
        : { ...preview, dryRun: false, status: 'manual', reason: 'Could not apply this review. Inspect the files and preview again.' };
  if (values.json) console.log(JSON.stringify(plan, null, 2));
  else {
    console.log(`Add auth · ${plan.status} (Preview)`);
    if (plan.found.length) console.log('Found ' + plan.found.join(', '));
    for (const edit of plan.edits) console.log(`${edit.file}:${edit.line}:${edit.column}\n+ ${edit.insert.trim()}`);
    for (const file of plan.creates) console.log('Create ' + file.file + '\n' + file.content);
    if (plan.status === 'proposed' && 'review' in plan) console.log('Review all edits before using --apply ' + plan.review);
    console.log(plan.reason);
    console.log('See mistri docs sign-in');
  }
  return plan.status === 'manual' ? 1 : 0;
}
