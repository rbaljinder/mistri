/** Static edits to an App declaration. Never import project code or echo source,
 * even in diagnostics. A spread or computed key can hide a provider or grant. */
import { authTest } from './addAuthTest.js';
import { available, reviewed } from './addEdits.js';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Node } from '@babel/types';
import { unwrap, declaration, fields } from './addManifest.js';
import { approvalEdits, approvalTest, type ApprovalRequest } from './addApproval.js';
import { planWorkflowOrApi, type WorkflowApiRequest } from './addWorkflowApi.js';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';

function existingAuth(node: Node) {
  const value = unwrap(node);
  const auth = value?.type === 'ObjectExpression' ? fields(value) : undefined;
  if (!auth) return ['auth'];
  const found = ['auth'];
  for (const key of ['mode', 'providers', 'roles', 'rows', 'me', 'public']) {
    if (auth.has(key)) found.push('auth.' + key);
  }
  const providers = unwrap(auth.get('providers'));
  if (providers?.type === 'ArrayExpression') {
    for (const item of providers.elements) {
      const family =
        item?.type === 'StringLiteral'
          ? item.value.split(':')[0]
          : item?.type === 'CallExpression' && item.callee.type === 'Identifier'
            ? item.callee.name
            : undefined;
      if (family === 'oidc' || family === 'saml') found.push(family.toUpperCase());
    }
  }
  return [...new Set(found)];
}

export function previewAuth(dir: string) {
  return previewAdd(dir, { feature: 'auth' });
}

export function previewAdd(dir: string, request: ApprovalRequest | WorkflowApiRequest | { feature: 'auth' }) {
  const base = { schemaVersion: 2, mistriVersion: runtimeVersion(), feature: request.feature, dryRun: true };
  const manual = (reason: string) => ({ ...base, status: 'manual' as const, reason, found: [] as string[], edits: [], creates: [] });
  let file: string;
  let source: string;
  try {
    const files = readdirSync(dir).filter((f) => ['app.ts', 'app.mjs', 'app.json'].includes(f));
    if (files.length !== 1) return manual('Choose a directory containing exactly one app.ts, app.mjs or app.json.');
    file = files[0];
    const path = join(dir, file);
    if (!lstatSync(path).isFile()) return manual('Choose a regular App file without a symbolic link.');
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  } catch {
    return manual('Could not read the App as UTF-8. Check the directory and permissions.');
  }
  let obj;
  try {
    obj = declaration(file, source);
  } catch {
    return manual('Could not parse the App. Check the syntax before editing.');
  }
  if (obj?.type !== 'ObjectExpression' || obj.start == null || !obj.loc)
    return manual('Review the App by hand. Expected a direct object or a defineApp object.');
  const app = fields(obj);
  if (!app) return manual('Review the App by hand. A spread, computed key or duplicate could hide an auth declaration.');
  if (request.feature === 'workflow' || request.feature === 'api') {
    const change = planWorkflowOrApi(dir, request, obj, app, file, source);
    if (change.status === 'manual') return manual(change.reason);
    if (change.status === 'existing') return { ...base, ...change, edits: [], creates: [] };
    try {
      if (!available(dir, change.creates)) return manual('Keep existing generated files. Inspect workflows/ and tests/ before applying.');
    } catch {
      return manual('Could not inspect the target directory. Check permissions.');
    }
    return { ...base, manifestFile: file, ...change, ...reviewed(source, change.edits, change.creates) };
  }
  if (request.feature !== 'auth') {
    const change = approvalEdits(request, app, file, source);
    if (change.status === 'manual') return manual(change.reason);
    if (change.status === 'existing') return { ...base, ...change, edits: [], creates: [] };
    if (change.status === 'upgrade') return { ...base, ...change, status: 'proposed' as const, ...reviewed(source, change.edits, []) };
    const generated = approvalTest(request, app);
    const creates = generated ? [generated] : [];
    try {
      if (!available(dir, creates)) return manual('Keep existing tests. Review tests/approval.test.ts before applying.');
    } catch {
      return manual('Could not inspect the tests directory. Check permissions.');
    }
    const advice = generated
      ? ' Use a disposable SQLite fixture with one pending record.' +
        (request.to ? ' Set the recipient to reader@example.test and provision an empty inbox.' : '')
      : request.feature === 'approvals'
        ? ' Test a denied reader, an authorized decision and a repeated attempt on a disposable record.'
        : '';
    return { ...base, ...change, reason: change.reason + advice, ...reviewed(source, change.edits, creates) };
  }
  const auth = app.get('auth');
  if (auth)
    return {
      ...base,
      status: 'existing' as const,
      found: existingAuth(auth),
      edits: [],
      creates: [],
      reason: 'Keep the existing auth declaration. Check its providers, roles, row rules and any local mode before changing access.',
    };
  if (!app.has('name')) return manual('Check the App name before adding sign-in.');
  if (app.has('features')) return manual('Review the composed features and their resource grants before adding sign-in.');
  // A signed-in App with write ceilings needs grants. Never add a default
  // grant for all accounts. The administrator stays within the App's ceilings.
  const resources = unwrap(app.get('resources'));
  const withRoles = resources && (resources.type !== 'ObjectExpression' || resources.properties.length > 0);
  const inline = resources?.type === 'ObjectExpression' ? fields(resources) : undefined;
  const table =
    inline &&
    [...inline].find(([key, node]) => {
      const value = unwrap(node);
      const resource = value?.type === 'ObjectExpression' ? fields(value) : undefined;
      const access = unwrap(resource?.get('access'));
      return (
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
        resource &&
        !resource.has('policy') &&
        access?.type === 'StringLiteral' &&
        ['read', 'write'].includes(access.value)
      );
    })?.[0];
  const creates = [authTest(table)];
  try {
    if (!available(dir, creates))
      return manual('Keep the existing tests. Review tests/auth.test.ts and the tests directory before applying.');
  } catch {
    return manual('Could not inspect the tests directory. Check permissions.');
  }
  const offset = obj.start + 1;
  const indent = /^[ \t]*([\r\n]+[ \t]*)/.exec(source.slice(offset))?.[1] ?? ' ';
  const grant = withRoles ? ', roles: { admin: { read: true, write: true } }' : '';
  const jsonGrant = withRoles ? ', "roles": { "admin": { "read": true, "write": true } }' : '';
  const insert =
    indent + (file === 'app.json' ? `"auth": { "providers": ["email"]${jsonGrant} },` : `auth: { providers: ['email']${grant} },`);
  const edits = [{ file, offset, line: obj.loc.start.line, column: obj.loc.start.column + 2, insert }];
  return {
    ...base,
    status: 'proposed' as const,
    found: [] as string[],
    ...reviewed(source, edits, creates),
    reason:
      (withRoles
        ? 'Only admin gets resource grants, within the declared read and write limits. Verify the resources are nonempty and review other roles and commands.'
        : 'Email sign-in gives every signed-in account the same access. Review grants.') +
      ' The generated test checks account administration before and after a role change. ' +
      (table
        ? 'Seed a readable record in the selected resource to check session access.'
        : 'Choose a fixture and add your own business read checks.') +
      ' Configure the first account, BETTER_AUTH_SECRET and reset email before rollout.',
  };
}
