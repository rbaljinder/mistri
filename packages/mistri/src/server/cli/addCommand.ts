/** Review a built-in App change or apply the exact reviewed edits. */
import { parseArgs } from 'node:util';
import { applyReviewed } from './addEdits.js';
import { previewAdd } from './addPlan.js';

const USAGE = `mistri add auth --dry-run [--app <dir>] [--json]
mistri add auth --apply <review> [--app <dir>] [--json]
mistri add notifications --resource <table> --to <emailColumn> --dry-run [--app <dir>] [--json]
mistri add approvals --resource <table> --role <name> [--requester <emailColumn>] [--to <emailColumn>] --dry-run [--app <dir>] [--json]
mistri add workflow --name <id> [--resource <table>] --dry-run [--app <dir>] [--json]
mistri add api --resource <table> [--role <name>] --dry-run [--app <dir>] [--json]
Preview sign-in, approvals, inbox notices, durable workflows or App API exposure.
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
        name: { type: 'string' },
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
  const { name, resource, role, to, requester } = values;
  const request =
    feature === 'auth' && name === undefined && requester === undefined && resource === undefined && role === undefined && to === undefined
      ? ({ feature } as const)
      : feature === 'notifications' && name === undefined && requester === undefined && resource && to && role === undefined
        ? ({ feature, resource, to } as const)
        : feature === 'approvals' && name === undefined && resource && role
          ? ({ feature, resource, role, to, requester } as const)
          : feature === 'workflow' && name && role === undefined && to === undefined && requester === undefined
            ? ({ feature, name, ...(resource !== undefined ? { resource } : {}) } as const)
            : feature === 'api' && resource && name === undefined && to === undefined && requester === undefined
              ? ({ feature, resource, ...(role !== undefined ? { role } : {}) } as const)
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
  const manifestFile = 'manifestFile' in preview ? preview.manifestFile : undefined;
  const plan =
    !values.apply || preview.status !== 'proposed'
      ? preview
      : applyReviewed(values.app, preview, values.apply, manifestFile)
        ? {
            ...preview,
            dryRun: false,
            status: 'applied',
            reason:
              feature === 'workflow'
                ? 'Rehearse the workflow with mistri simulate, then register it in defineWorkflows() and run mistri check.'
                : feature === 'api'
                  ? 'Review exposed fields and filters, run mistri check, and verify token access in tests/api.test.ts.'
                  : feature !== 'auth'
                    ? 'Provision the inbox if needed. Run mistri check and test access before deployment.'
                    : 'Run mistri check and node --test tests/auth.test.ts with a SQLite fixture in your trusted project.',
          }
        : { ...preview, dryRun: false, status: 'manual', reason: 'Could not apply this review. Inspect the files and preview again.' };
  if (values.json) console.log(JSON.stringify(plan, null, 2));
  else {
    console.log(`Add ${feature} · ${plan.status}`);
    if (plan.found.length) console.log('Found ' + plan.found.join(', '));
    for (const edit of plan.edits) console.log(`${edit.file}:${edit.line}:${edit.column}\n+ ${edit.insert.trim()}`);
    for (const file of plan.creates) console.log('Create ' + file.file + '\n' + file.content);
    if (plan.status === 'proposed' && 'review' in plan) console.log('Review all edits before using --apply ' + plan.review);
    console.log(plan.reason);
    console.log(
      feature === 'auth'
        ? 'See mistri docs sign-in'
        : feature === 'workflow'
          ? 'See mistri docs workflows'
          : feature === 'api'
            ? 'See mistri docs app-api'
            : 'See mistri docs actions',
    );
  }
  return plan.status === 'manual' ? 1 : 0;
}
