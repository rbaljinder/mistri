import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { renderApiReadOpenApi } from '../packages/mistri/src/server/api/apiReadOpenApi.js';
import { checkApiReadCatalog, readCatalogOfToken } from '../packages/mistri/src/server/api/apiReadCatalog.js';
import { previewApiMcpReadTools } from '../packages/mistri/src/server/api/apiMcpReadTools.js';
import { narrowApiReadOpenApi } from '../packages/mistri/src/server/api/apiNarrowedReadOpenApi.js';

function fixtureParts() {
  const app = parseAppConfig(
    {
      id: 'scope',
      name: 'Scope',
      home: 'items',
      auth: { roles: { reader: { read: true }, hidden_role: { read: true } } },
      resources: { item: {}, hidden_resource: {} },
      views: { items: { kind: 'list', from: 'item', query: 'id > 1' } },
      api: {
        version: 1,
        roles: ['reader', 'hidden_role'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        views: ['items'],
        resources: {
          item: { fields: ['id', 'name'], filters: ['name'], sorts: ['id'] },
          hidden_resource: { fields: ['id', 'private_field'], filters: [], sorts: [] },
        },
      },
    },
    'scoped preview',
  );
  const schema: DatabaseSchema = {
    label: '',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      ['item', 'name'],
      ['hidden_resource', 'private_field'],
    ].map(([name, field]) => ({
      id: name,
      name,
      schema: '',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: field, type: 'TEXT', primaryKey: false, nullable: false },
      ],
    })),
  };
  return { app, schema };
}
function fixture() {
  const { app, schema } = fixtureParts();
  return renderApiReadOpenApi(app, schema, { integers: 'decimal-string' }).document;
}

test('scope selects item/list/view independently and removes private metadata', () => {
  const source = fixture(),
    original = JSON.stringify(source);
  for (const [id, path] of [
    ['item:item', '/item/{id}'],
    ['list:item', '/item'],
    ['view:items', '/views/items'],
  ]) {
    const result = narrowApiReadOpenApi(source, [id]);
    assert.deepEqual(Object.keys(result.paths), [path]);
    assert.equal(result['x-mistri-document'], 'app-api-reads');
    assert.deepEqual(JSON.parse(JSON.stringify(result.servers)), source.servers);
    assert.deepEqual(JSON.parse(JSON.stringify(result.security)), source.security);
    const text = JSON.stringify(result);
    for (const hidden of [
      'hidden_resource',
      'private_field',
      'hidden_role',
      'x-mistri-eligible-roles',
      'x-mistri-standing-contract',
      'id > 1',
    ]) {
      assert.equal(text.includes(hidden), false, hidden);
    }
    assert.ok(Object.isFrozen(result.paths));
    assert.ok(Object.isFrozen(result.components.schemas));
  }
  assert.equal(JSON.stringify(source), original);
  const empty = narrowApiReadOpenApi(source, []);
  assert.deepEqual(empty.paths, {});
  assert.deepEqual(empty.components.schemas, {});
});

test('transitive schema references survive while unreachable components disappear', () => {
  const source = JSON.parse(JSON.stringify(fixture()));
  const get = source.paths['/item/{id}'].get;
  const original = get.responses['200'].content['application/json'].schema;
  source.components.schemas.Wrapper = { type: 'object', properties: { item: original } };
  source.components.schemas.Unused = { type: 'string' };
  get.responses['200'].content['application/json'].schema = { $ref: '#/components/schemas/Wrapper' };
  const result = narrowApiReadOpenApi(source, ['item:item']);
  assert.equal(Object.hasOwn(result.components.schemas, 'Wrapper'), true);
  assert.equal(Object.hasOwn(result.components.schemas, original.$ref.split('/').at(-1)), true);
  assert.equal(Object.hasOwn(result.components.schemas, 'Unused'), false);
  get.responses['200'].content['application/json'].schema = { $ref: '#/components/schemas/Missing' };
  assert.throws(() => narrowApiReadOpenApi(source, ['item:item']));
  get.responses['200'].content['application/json'].schema = { $ref: 'https://example.invalid/private' };
  assert.throws(() => narrowApiReadOpenApi(source, ['item:item']));
});

test('captured scope and document refuse proxies and sparse arrays without invoking traps', () => {
  const source = fixture();
  let traps = 0;
  const handler = {
    get() {
      traps++;
      throw new Error('must not execute');
    },
    ownKeys() {
      traps++;
      throw new Error('must not execute');
    },
  };
  assert.throws(() => narrowApiReadOpenApi(new Proxy(source, handler), ['item:item']));
  assert.throws(() => narrowApiReadOpenApi(source, new Proxy(['item:item'], handler)));
  const sparse: string[] = [];
  sparse.length = 1;
  assert.throws(() => narrowApiReadOpenApi(source, sparse));
  assert.equal(traps, 0);
});

test('returned projection is detached from later document and scope mutations', () => {
  const source = JSON.parse(JSON.stringify(fixture()));
  const ids = ['item:item'];
  const result = narrowApiReadOpenApi(source, ids),
    before = JSON.stringify(result);
  ids.push('item:hidden_resource');
  source.paths['/item/{id}'].get.responses['200'].content['application/json'].schema.$ref = '#/components/schemas/Missing';
  source.components.schemas = {};
  assert.equal(JSON.stringify(result), before);
  assert.throws(() => narrowApiReadOpenApi(source, ['item:item']));
});

test('reachable malformed or unknown transitive references refuse', () => {
  for (const target of [
    null,
    42,
    'schema',
    { $ref: '#/components/schemas/Missing' },
    { $ref: 42 },
    { $ref: '#/components/parameters/private' },
  ]) {
    const source = JSON.parse(JSON.stringify(fixture()));
    source.components.schemas.Broken = target;
    source.paths['/item/{id}'].get.responses['200'].content['application/json'].schema = { $ref: '#/components/schemas/Broken' };
    assert.throws(() => narrowApiReadOpenApi(source, ['item:item']));
  }
});

test('scope capture refuses unknown/duplicate IDs and never invokes getters', () => {
  const source = fixture();
  assert.throws(() => narrowApiReadOpenApi(source, ['item:missing']));
  assert.throws(() => narrowApiReadOpenApi(source, ['item:item', 'item:item']));
  let calls = 0;
  const ids = ['item:item'];
  Object.defineProperty(ids, '0', {
    get() {
      calls++;
      return 'item:item';
    },
  });
  assert.throws(() => narrowApiReadOpenApi(source, ids));
  assert.equal(calls, 0);
});

test('a token is told only of the fields its roles read, in every operation on a table', () => {
  // `named` reads a name and may not see the view, whose question is of the size; `sized` reads both and may.
  const app = parseAppConfig(
    {
      id: 'shapes',
      name: 'Shapes',
      home: 'large',
      auth: {
        roles: { sized: { read: true }, named: { read: ['item'], write: false, fields: { item: { read: ['id', 'label'] } } } },
      },
      resources: { item: {} },
      views: { large: { kind: 'list', from: 'item', query: 'size > 1' } },
      api: {
        version: 1,
        roles: ['sized', 'named'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        views: ['large'],
        resources: { item: { fields: ['id', 'label', 'size'], filters: ['label', 'size'], sorts: ['id', 'size'] } },
      },
    },
    'shapes',
  );
  const schema: DatabaseSchema = {
    label: '',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'label', type: 'TEXT', primaryKey: false, nullable: false },
          { name: 'size', type: 'INTEGER', primaryKey: false, nullable: false },
        ],
      },
    ],
  };
  const catalog = checkApiReadCatalog(app.api!, app, schema);
  const integers = 'decimal-string' as const;
  const told = (operations: string[], roles: string[]) =>
    narrowApiReadOpenApi(
      renderApiReadOpenApi(app, schema, { integers }, readCatalogOfToken(catalog, { operations, roles })).document,
      operations,
    ) as any;
  const rows = (document: any, path: string) => {
    const { schema: answer } = document.paths[path].get.responses['200'].content['application/json'];
    const ref = (answer.$ref ?? answer.properties.items.items.$ref) as string;
    return Object.keys(document.components.schemas[ref.split('/').at(-1)!].properties);
  };

  const named = told(['item:item', 'list:item'], ['named']);
  assert.equal(JSON.stringify(named).includes('size'), false);
  assert.deepEqual(rows(named, '/item'), ['id', 'label']);
  assert.deepEqual(rows(named, '/item/{id}'), ['id', 'label']);
  // The view is not one of its operations, and shares the table's schema: rendered beside the others it would say what they do not.
  assert.equal(catalog.operations.find((operation) => operation.id === 'view:large')!.eligibleRoles.includes('named'), false);

  // A token that holds the view by one role and the lists by both is told of each what it answers with.
  const both = told(['item:item', 'list:item', 'view:large'], ['named', 'sized']);
  assert.deepEqual(rows(both, '/item'), ['id', 'label', 'size']);
  assert.deepEqual(rows(both, '/views/large'), ['id', 'label', 'size']);
  assert.equal(Object.keys(both.components.schemas).length, 2);

  // An operation it does not hold is still refused and never left out quietly.
  assert.throws(() => told(['list:nothing'], ['named']));
  const tools = previewApiMcpReadTools(app, schema, { integers }, { operations: ['item:item', 'list:item'], roles: ['named'] }, 'owner');
  assert.equal(tools.tools.length, 2);
  assert.equal(JSON.stringify(tools.tools).includes('size'), false);
});

test('operations on a table whose fields differ have a schema each', () => {
  const source = fixtureParts();
  const catalog = checkApiReadCatalog(source.app.api!, source.app, source.schema);
  const operations = catalog.operations.map((operation) =>
    operation.id === 'view:items' ? { ...operation, fields: ['id'], filters: [] } : operation,
  );
  const document = renderApiReadOpenApi(source.app, source.schema, { integers: 'decimal-string' }, { ...catalog, operations })
    .document as any;
  const rows = (path: string) => {
    const ref = document.paths[path].get.responses['200'].content['application/json'].schema.properties.items.items.$ref as string;
    return Object.keys(document.components.schemas[ref.split('/').at(-1)!].properties);
  };
  assert.deepEqual(rows('/item'), ['id', 'name']);
  assert.deepEqual(rows('/views/items'), ['id']);
});
