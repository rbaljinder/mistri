/** Static edits to an App declaration. Never import project code or echo source,
 * even in diagnostics. A spread or computed key can hide a provider or grant. */
import { authTest } from './addAuthTest.js';
import { available, reviewed } from './addEdits.js';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse, parseExpression } from '@babel/parser';
import type { Node, ObjectExpression } from '@babel/types';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';

function unwrap(node: Node | undefined): Node | undefined {
  while (node?.type === 'TSSatisfiesExpression' || node?.type === 'TSAsExpression' || node?.type === 'TSNonNullExpression')
    node = node.expression;
  return node;
}

function declaration(file: string, source: string) {
  if (file === 'app.json') {
    JSON.parse(source);
    return parseExpression(source);
  }
  const { body } = parse(source, { sourceType: 'module', plugins: file === 'app.ts' ? ['typescript'] : [] }).program;
  const value = unwrap(body.find((n) => n.type === 'ExportDefaultDeclaration')?.declaration);
  if (value?.type !== 'CallExpression') return value;
  const { callee, arguments: args } = value;
  if (callee.type !== 'Identifier' || args.length !== 1) return;
  const fromMistri = body.some(
    (node) =>
      node.type === 'ImportDeclaration' &&
      node.source.value === '@mistriwork/mistri/app' &&
      node.specifiers.some(
        (spec) =>
          spec.type === 'ImportSpecifier' &&
          spec.local.name === callee.name &&
          spec.imported.type === 'Identifier' &&
          spec.imported.name === 'defineApp',
      ),
  );
  if (fromMistri) return unwrap(args[0]);
}

function fields(obj: ObjectExpression) {
  const entries = new Map<string, Node>();
  for (const prop of obj.properties) {
    if (prop.type !== 'ObjectProperty' || prop.computed) return;
    const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'StringLiteral' ? prop.key.value : undefined;
    if (!key || key === '__proto__' || entries.has(key)) return;
    entries.set(key, prop.value);
  }
  return entries;
}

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
  const base = { schemaVersion: 2, mistriVersion: runtimeVersion(), feature: 'auth', dryRun: true };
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
  const creates = [authTest];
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
      ' Configure the first account, BETTER_AUTH_SECRET and reset email before rollout.',
  };
}
