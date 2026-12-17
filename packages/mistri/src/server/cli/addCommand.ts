/** Review a built-in App change or apply the exact reviewed edits. */
import { parseArgs } from 'node:util';
import { applyReviewed } from './addEdits.js';
import { previewAdd } from './addPlan.js';

const USAGE = `mistri add auth --dry-run [--app <dir>] [--json]
mistri add auth --apply <review> [--app <dir>] [--json]
mistri add notifications --resource <table> --to <emailColumn> --dry-run [--app <dir>] [--json]
mistri add approvals --resource <table> --role <name> [--requester <emailColumn>] [--to <emailColumn>] --dry-run [--app <dir>] [--json]
Preview sign-in, a pending-to-approved action or an inbox notice (Preview).
Replace --dry-run with --apply <review> to install the reviewed changes.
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
        resource: { type: 'string' },
        role: { type: 'string' },
        requester: { type: 'string' },
        to: { type: 'string' },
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
  const [feature] = positionals;
  const { resource, role, to, requester } = values;
  const request =
    feature === 'auth' && requester === undefined && resource === undefined && role === undefined && to === undefined
      ? ({ feature } as const)
      : feature === 'notifications' && requester === undefined && resource && to && role === undefined
        ? ({ feature, resource, to } as const)
        : feature === 'approvals' && resource && role
          ? ({ feature, resource, role, to, requester } as const)
          : undefined;
  if (
    positionals.length !== 1 ||
    !request ||
    Boolean(values['dry-run']) === (values.apply !== undefined) ||
    (values.apply !== undefined && !/^[a-f0-9]{64}$/.test(values.apply)) ||
    !values.app.trim()
  ) {
    console.error(USAGE);
    return 2;
  }
  const preview = previewAdd(values.app, request);
  const plan =
    !values.apply || preview.status !== 'proposed'
      ? preview
      : applyReviewed(values.app, preview, values.apply)
        ? {
            ...preview,
            dryRun: false,
            status: 'applied',
            reason:
              feature !== 'auth'
                ? 'Provision the inbox if needed. Run mistri check and test access before deployment.'
                : 'Run mistri check and node --test tests/auth.test.ts with a SQLite fixture in your trusted project.',
          }
        : { ...preview, dryRun: false, status: 'manual', reason: 'Could not apply this review. Inspect the files and preview again.' };
  if (values.json) console.log(JSON.stringify(plan, null, 2));
  else {
    console.log(`Add ${feature} · ${plan.status} (Preview)`);
    if (plan.found.length) console.log('Found ' + plan.found.join(', '));
    for (const edit of plan.edits) console.log(`${edit.file}:${edit.line}:${edit.column}\n+ ${edit.insert.trim()}`);
    for (const file of plan.creates) console.log('Create ' + file.file + '\n' + file.content);
    if (plan.status === 'proposed' && 'review' in plan) console.log('Review all edits before using --apply ' + plan.review);
    console.log(plan.reason);
    console.log(feature === 'auth' ? 'See mistri docs sign-in' : 'See mistri docs actions');
  }
  return plan.status === 'manual' ? 1 : 0;
}
