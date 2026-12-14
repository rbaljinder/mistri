/** Inspect a direct App declaration without loading any project modules. */
import { parse, parseExpression } from '@babel/parser';
import type { Node, ObjectExpression } from '@babel/types';
export function unwrap(node: Node | undefined): Node | undefined {
  while (node?.type === 'TSSatisfiesExpression' || node?.type === 'TSAsExpression' || node?.type === 'TSNonNullExpression')
    node = node.expression;
  return node;
}

export function declaration(file: string, source: string) {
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

export function fields(obj: ObjectExpression) {
  const entries = new Map<string, Node>();
  for (const prop of obj.properties) {
    if (prop.type !== 'ObjectProperty' || prop.computed) return;
    const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'StringLiteral' ? prop.key.value : undefined;
    if (!key || key === '__proto__' || entries.has(key)) return;
    entries.set(key, prop.value);
  }
  return entries;
}
