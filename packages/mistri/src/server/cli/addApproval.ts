/** Small, explicit patterns for a signed-in App with a pending → approved status.
 * The role gets a single action. Broad write access would bypass its condition. */
import { fixtureTest } from './addAuthTest.js';
import type { Node, ObjectExpression } from '@babel/types';
import { fields, unwrap } from './addManifest.js';

export type ApprovalRequest =
  | { feature: 'notifications'; resource: string; to: string }
  | { feature: 'approvals'; resource: string; role: string; requester?: string; to?: string };

function object(node: Node | undefined) {
  const value = unwrap(node);
  if (value?.type !== 'ObjectExpression' || value.start == null || !value.loc) return;
  const entries = fields(value);
  if (entries) return { node: value, entries };
}
const name = (key: string) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) && !['constructor', '__proto__', 'prototype'].includes(key);

// Compare the generated declarations structurally, without evaluating project code.
type Pattern = string | Pattern[] | { [key: string]: Pattern };
function matches(node: Node | undefined, expected: Pattern): boolean {
  const value = unwrap(node);
  if (typeof expected === 'string') return value?.type === 'StringLiteral' && value.value === expected;
  if (Array.isArray(expected))
    return (
      value?.type === 'ArrayExpression' &&
      value.elements.length === expected.length &&
      expected.every((item, index) => matches(value.elements[index] ?? undefined, item))
    );
  const entries = object(value)?.entries;
  const keys = Object.keys(expected);
  return entries?.size === keys.length && keys.every((key) => matches(entries.get(key), expected[key]));
}

export function approvalEdits(request: ApprovalRequest, app: Map<string, Node>, file: string, source: string) {
  const { resource, to } = request;
  const manual = (reason: string) => ({ status: 'manual' as const, reason });
  const existing = (path: string) => ({
    status: 'existing' as const,
    found: [path],
    reason: 'Keep the existing declaration. Review its condition, recipients and grants before changing it.',
  });
  if (!name(resource) || (to !== undefined && !name(to)) || (request.feature === 'approvals' && !name(request.role)))
    return manual('Use simple identifiers for the resource, role and recipient column.');
  const auth = object(app.get('auth'));
  const resources = object(app.get('resources'));
  const target = object(resources?.entries.get(resource));
  if (!auth || !target || auth.entries.has('mode') || app.has('features'))
    return manual('Choose an inline, signed-in App with an explicit resource. Review composed or local Apps by hand.');
  const access = target.entries.get('access');
  if (access?.type !== 'StringLiteral' || access.value !== 'write')
    return manual('Use a writable resource. Review the access limit before making any changes.');

  function insert(node: ObjectExpression, data: Record<string, unknown>) {
    const offset = node.start! + 1;
    const indent = /^[ \t]*([\r\n]+[ \t]*)/.exec(source.slice(offset))?.[1] ?? ' ';
    const insert = indent + JSON.stringify(data).slice(1, -1) + (node.properties.length ? ',' : '');
    return { file, offset, line: node.loc!.start.line, column: node.loc!.start.column + 2, insert };
  }
  const additions: Record<string, unknown> = {};
  const edits: ReturnType<typeof insert>[] = [];
  const notice = to ? [{ on: { changes: 'status' }, when: 'status = approved', to, title: 'Request approved' }] : undefined;
  if (request.feature === 'approvals') {
    const requester = request.requester;
    if (
      requester !== undefined &&
      (!name(requester) ||
        ['status', 'me', 'and', 'or', 'not'].includes(requester.toLowerCase()) ||
        auth.entries.has('me') ||
        auth.entries.has('public'))
    )
      return manual('Choose a trusted, immutable requester email column in a signed-in App without a custom me mapping.');
    const actions = object(target.entries.get('actions'));
    if (target.entries.has('machine') || (target.entries.has('actions') && !actions))
      return manual('Review the existing state machine or action declarations by hand.');
    const current = actions?.entries.get('approve');
    const path = 'resources.' + resource + '.actions.approve';
    if (current && !requester) return existing(path);
    const roles = object(auth.entries.get('roles'));
    const role = object(roles?.entries.get(request.role));
    const read = unwrap(role?.entries.get('read'));
    const readsTarget =
      (read?.type === 'BooleanLiteral' && read.value) ||
      (read?.type === 'ArrayExpression' && read.elements.some((item) => item?.type === 'StringLiteral' && item.value === resource));
    if (!role || !readsTarget || ['extends', 'write', 'service'].some((k) => role.entries.has(k)))
      return manual('Choose an explicit role with read access and no general writes, inheritance or service grants.');
    const grants = object(role.entries.get('actions'));
    const original = { label: 'Approve', set: { status: 'approved' }, when: 'status = pending' };
    const condition = requester ? ' and ' + requester + ' != me' : '';
    const action = { approve: { ...original, when: original.when + condition } };
    if (current) {
      if (!matches(grants?.entries.get(resource), ['approve']))
        return manual('Review the role grant. The selected role must have only the approve action on this resource.');
      if (notice && !matches(target.entries.get('notify'), notice))
        return manual('Review the inbox rule and recipient. Omit --to to change only the approval condition.');
      if (matches(current, action.approve)) return existing(path);
      const when = unwrap(object(current)?.entries.get('when'));
      if (!matches(current, original) || when?.type !== 'StringLiteral' || when.end == null || !when.loc)
        return manual('Review the custom approval action and its requester condition by hand.');
      // Insert before the closing quote so comments and formatting survive.
      const { line, column } = when.loc.end;
      return {
        status: 'upgrade' as const,
        found: [path],
        edits: [{ file, offset: when.end - 1, line, column, insert: condition }],
        reason:
          'Require a different reviewer. Verify the requester email is trusted, canonical and immutable. Check other write grants and test self-approval with a requester who also holds the reviewer role.',
      };
    }
    if ((role.entries.has('actions') && !grants) || grants?.entries.has(resource))
      return manual('Review existing action grants for this role. No grants were replaced.');
    if (actions) edits.push(insert(actions.node, action));
    else additions.actions = action;
    const grant = { [resource]: ['approve'] };
    edits.push(grants ? insert(grants.node, grant) : insert(role.node, { actions: grant }));
  }
  if (notice) {
    if (target.entries.has('notify'))
      return request.feature === 'notifications'
        ? existing('resources.' + resource + '.notify')
        : manual('Review existing notices. Omit --to to install only the approval action and grant.');
    additions.notify = notice;
  }
  if (Object.keys(additions).length) edits.push(insert(target.node, additions));
  return {
    status: 'proposed' as const,
    found: [] as string[],
    edits,
    reason:
      (request.feature === 'approvals'
        ? (request.requester
            ? 'Require a trusted, immutable, canonical requester email. The reviewer must be a different account. '
            : 'This role grant alone permits self-approval. Use --requester for separation of duties. ') +
          'Review the pending to approved transition and the single action grant. Check other roles with write access. '
        : '') +
      (to
        ? 'Confirm the status and email columns, recipient access and inbox store. This sends no external email.'
        : 'Verify the status column.'),
  };
}

/** Emit only when an explicit ordinary reader can exercise the negative case.
 * A fixture must supply one pending record and, for notices, the test recipient. */
export function approvalTest(request: ApprovalRequest, app: Map<string, Node>) {
  if (request.feature !== 'approvals' || request.role.toLowerCase() === 'reader') return;
  const auth = object(app.get('auth'));
  const roles = object(auth?.entries.get('roles'));
  const reader = object(roles?.entries.get('reader'));
  const read = unwrap(reader?.entries.get('read'));
  if (
    !auth ||
    ['public', 'rows', 'me'].some((k) => auth.entries.has(k)) ||
    !reader ||
    [...reader.entries.keys()].some((key) => key !== 'read') ||
    !(
      (read?.type === 'BooleanLiteral' && read.value) ||
      (read?.type === 'ArrayExpression' && read.elements.some((v) => v?.type === 'StringLiteral' && v.value === request.resource))
    )
  )
    return;
  const inbox = request.to
    ? `
  assert.ok(record[${JSON.stringify(request.to)}] === 'reader@example.test', 'Use reader@example.test as the fixture recipient.');
  const notices = async (client: typeof reader) => {
    const response = await client.request('/api/inbox', { method: 'POST', json: { app: await client.appId() } });
    assert.equal(response.status, 200);
    return (await response.json()).notices.length;
  };
  assert.equal(await notices(reader), 0);
  assert.equal(await notices(reviewer), 0);
`
    : '';
  return {
    file: 'tests/approval.test.ts',
    content: `${fixtureTest('only the reviewer can approve the pending fixture once')}  const reviewer = await host.as(${JSON.stringify(request.role)});
  const reader = await host.as('reader');
  const table = ${JSON.stringify(request.resource)};
  const sample = await reader.rows(table, { limit: 2 });
  assert.ok(sample.ok && sample.value.length === 1 && sample.value[0]?.status === 'pending',
    'Use a disposable fixture with one pending record.');
  const record = sample.value[0]!;
  const key = await reader.key(table, record);
${inbox}
  const approve = (client: typeof reader) => client.update(table, key, { status: 'approved' }, { status: 'pending' });
  const denied = await approve(reader);
  assert.ok(!denied.ok && denied.status === 403);
  assert.ok((await approve(reviewer)).ok);
  assert.ok(!(await approve(reviewer)).ok);
  const final = await reader.rows(table, { limit: 2 });
  assert.ok(final.ok && final.value.length === 1 && final.value[0]?.status === 'approved');
${request.to ? '  assert.equal(await notices(reader), 1);\n  assert.equal(await notices(reviewer), 0);' : ''}
});
`,
  };
}
