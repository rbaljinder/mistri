/**
 * Custom components, end to end on the server side: the declaration checked
 * as data, the placements refused where phase 1 refuses them, a page
 * section's reads judged against the schema, the module compiled with the
 * page's singletons left external and the server's modules refused, its CSS
 * layered and scoped, `mistri check`'s lints, the host modules the import
 * map points at, a real server serving the compiled files and listing them in
 * /api/app, and `mistri build` carrying the components/ graph; and an App's
 * control kit (Preview), compiled the same way and named in its page's head.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { componentPropValues, MAX_CUSTOM_READS, parseComponentDecl } from '../packages/engine/src/shared/appComponents.js';
import { appComponents } from '../packages/mistri/src/shared/appComponentPlaces.js';
import { parseAppConfig, type AppDef } from '../packages/mistri/src/shared/app.js';
import { parsePagesConfig, validatePage, type PageDef } from '../packages/engine/src/shared/page.js';
import { compileComponents, componentChunks } from '../packages/mistri/src/server/app/appComponents.js';
import { pageFiles, readPageFiles } from '../packages/mistri/src/server/app/appPages.js';
import { captureCompiledComponents } from '../packages/mistri/src/server/app/componentCapture.js';
import { componentsIndex } from '../packages/mistri/src/server/app/appBuild.js';
import { withHead } from '../packages/engine/src/server/clientHttp.js';
import { tenantComponentRoute, withHostPaths } from '../packages/mistri/src/server/http/componentRoutes.js';
import { rewriteHostImports } from '../packages/mistri/src/client/ssr/pageHost.js';
import { captureTenantData, refusalReasons, TenantContextError } from '../packages/engine/src/server/evidence.js';
import { startupReport } from '../packages/engine/src/shared/refusal.js';
import { HAND_ROLES, lintComponents, NATIVE_CONTROLS } from '../packages/mistri/src/server/app/componentLint.js';
import { componentCode } from '../packages/mistri/src/server/build/checkProblems.js';
import { hostModuleSource } from '../packages/mistri/src/server/app/componentSdk.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';

const ROOT = resolve('.');
/* An App's starts are mistri's (test/support/bins.ts). */
const ENTRY = join(ROOT, 'packages', 'mistri', 'src', 'server', 'index.ts');
const work = mkdtempSync(join(tmpdir(), 'mistri-components-'));
after(() => rmSync(work, { recursive: true, force: true }));
mkdirSync(join(work, 'node_modules'));
mkdirSync(join(work, 'node_modules', '@mistriwork'), { recursive: true });
symlinkSync(join(ROOT, 'packages', 'mistri'), join(work, 'node_modules', '@mistriwork', 'mistri'), 'dir');

function dir(name: string, files: Record<string, string>): string {
  const at = join(work, name);
  for (const [file, text] of Object.entries({ 'package.json': '{ "type": "module" }\n', ...files })) {
    mkdirSync(join(at, file, '..'), { recursive: true });
    writeFileSync(join(at, file), text);
  }
  return at;
}

const HELLO = [
  "import { Value, useSectionSize } from '@mistriwork/mistri/ui';",
  "import './hello.css';",
  'export default function Hello({ rows }) {',
  '  const { compact } = useSectionSize();',
  "  return <ul className=\"c-hello-list\">{rows.tasks.map(task => <li key={task.id}>{task.name} <Value value={task.completed} /></li>)}{compact ? 'narrow' : ''}</ul>;",
  '}',
].join('\n');
const WIDGETS = {
  'widgets/Hello.jsx': HELLO,
  'widgets/hello.css': '.c-hello-list { color: var(--ink); }\n',
  'widgets/Done.jsx': "export default function Done({ value }) { return <b className=\"c-done\">{value ? 'done' : 'open'}</b>; }\n",
};

describe('the declaration', () => {
  test('a component is a name and a path inside the App, with checked props', () => {
    const decl = parseComponentDecl(
      { id: 'hello', module: './widgets/Hello.jsx', kind: 'section', props: { months: { type: 'number', default: 3, min: 1 } } },
      'here',
    );
    assert.deepEqual(componentPropValues(decl, undefined, 'here'), { months: 3 });
    assert.deepEqual(componentPropValues(decl, { months: 5 }, 'here'), { months: 5 });
    assert.throws(() => componentPropValues(decl, { months: 0 }, 'here'), /below its min of 1/);
    assert.throws(() => componentPropValues(decl, { weeks: 2 }, 'here'), /does not declare.*It declares: months/);
    for (const module of ['widgets/Hello.jsx', './../x.tsx', '/abs.tsx', './widgets/Hello.vue', './a//b.tsx']) {
      assert.throws(() => parseComponentDecl({ id: 'hello', module }, 'here'), /A module is a path inside the App directory/);
    }
    assert.throws(() => parseComponentDecl({ id: 'Hello', module: './a.tsx' }, 'here'), /lowercase letters/);
    assert.throws(
      () => parseComponentDecl({ id: 'x', module: './a.tsx', props: { n: { type: 'number', default: 'a' } } }, 'here'),
      /not a number/,
    );
    assert.throws(() => parseComponentDecl({ id: 'x', module: './a.tsx', kind: 'value' }, 'here', 'section'), /value renderer/);
  });

  const base = { name: 'Tick', resources: { task: {} }, views: { tasks: { kind: 'list', from: 'task' } }, home: 'tasks' };
  const hello = { id: 'hello', module: './widgets/Hello.jsx', kind: 'section' };
  const done = { id: 'done', module: './widgets/Done.jsx', kind: 'value' };

  test('a value renderer stands where a display rule does, and one id is one component', () => {
    const app = parseAppConfig({ ...base, resources: { task: { display: { completed: done } } } }, 'fixture');
    assert.deepEqual(app.resources!.task.display!.completed, { component: done });
    assert.equal(appComponents(app, [], 'fixture').get('done')?.module, './widgets/Done.jsx');
    const twice = parseAppConfig(
      { ...base, resources: { task: { display: { completed: done, name: { ...done, module: './widgets/Other.jsx' } } } } },
      'fixture',
    );
    assert.throws(() => appComponents(twice, [], 'fixture'), /declares the component "done" differently/);
    assert.throws(
      () => parseAppConfig({ ...base, resources: { task: { display: { completed: hello } } } }, 'fixture'),
      /A display rule takes a component of kind "value"/,
    );
  });

  test('a rule with a component names no face, which the component sets itself; a mask still takes one', () => {
    const rule = (display: object) => parseAppConfig({ ...base, resources: { task: { display: { name: display } } } }, 'fixture');
    assert.throws(() => rule({ component: done, face: 'code' }), /"face", which a component sets itself/);
    assert.equal(rule({ face: 'code', masked: { prefix: 'ENC:' } }).resources!.task.display!.name.face, 'code');
    assert.throws(() => rule({ face: 'code', masked: true }), /"masked: true".*no "face"/);
  });

  test('a value renderer is drawn for a signed-out visitor where the public reads, and on a tenant App', () => {
    const app = parseAppConfig({ ...base, resources: { task: { display: { completed: done } } } }, 'fixture');
    assert.ok(appComponents({ ...app, auth: { public: { read: ['task'] } } } as AppDef, [], 'fixture').has('done'));
    // A tenant App's host serves it to a signed-in member, whose every read stays in their tenant.
    assert.ok(appComponents({ ...app, auth: { rows: 'tenant' } } as AppDef, [], 'fixture').has('done'));
  });

  const schema: DatabaseSchema = {
    label: 'Tick',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'task',
        name: 'task',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
          { name: 'completed', type: 'BOOLEAN', nullable: false, primaryKey: false },
        ],
      },
    ],
  };
  const page = (rows: object): PageDef =>
    parsePagesConfig(
      {
        pages: [
          {
            id: 'task',
            base: 'task',
            label: 'Task',
            sections: [{ kind: 'custom', title: 'Others', component: hello, record: ['name'], rows }],
          },
        ],
      },
      'fixture',
    )[0];

  test("a page section's reads are judged as the lists they are planned as, before a reader sees one", () => {
    assert.equal(validatePage(schema, page({ tasks: { from: 'task', show: ['id', 'name'], sort: 'name' } })).error, undefined);
    assert.match(validatePage(schema, page({ tasks: { from: 'task', show: ['nmae'] } })).error ?? '', /nmae/);
    assert.match(validatePage(schema, page({ tasks: { from: 'tsk', show: ['id'] } })).error ?? '', /"tsk" is not a table/);
    /* A real section needs more than four reads; the cap is the fan-out one paint may ask, not a style limit. */
    const reads = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`read${i}`, { from: 'task', show: ['id'] }]));
    assert.equal(Object.keys((page(reads(MAX_CUSTOM_READS)).sections[0] as { reads?: object }).reads ?? {}).length, MAX_CUSTOM_READS);
    assert.ok(MAX_CUSTOM_READS >= 8);
    assert.throws(() => page(reads(MAX_CUSTOM_READS + 1)), new RegExp(`at most ${MAX_CUSTOM_READS}`));
  });

  test("a dashboard section's reads name declared resources and may follow the window", () => {
    const app = parseAppConfig(
      {
        ...base,
        views: {
          ...base.views,
          home: {
            kind: 'dashboard',
            label: 'Home',
            sections: [
              { kind: 'custom', title: 'Hello', component: hello, rows: { tasks: { from: 'task', show: ['id', 'name'], over: 'due_on' } } },
            ],
          },
        },
        home: 'home',
        nav: ['home', 'tasks'],
      },
      'fixture',
    );
    const section = (app.views.home as { sections: Array<{ kind: string; reads?: object }> }).sections[0];
    assert.equal(section.kind, 'custom');
    assert.deepEqual(section.reads, { tasks: { table: 'task', show: ['id', 'name'], over: 'due_on' } });
  });
});

describe('the compile', () => {
  test("bundles the App's own modules, keeps the page's singletons external, layers and scopes the CSS", async () => {
    const at = dir('compiled', WIDGETS);
    const compiled = (await compileComponents(at, new Map([['hello', { id: 'hello', module: './widgets/Hello.jsx', kind: 'section' }]])))!;
    const entry = compiled.entries.hello;
    assert.match(entry.js, /^hello-[0-9a-f]{12}\.js$/);
    const js = compiled.files[entry.js];
    assert.match(js, /from "@mistriwork\/mistri\/ui"/);
    assert.match(js, /from "react\/jsx-runtime"/);
    assert.doesNotMatch(js, /react\.production|__SECRET_INTERNALS/);
    assert.match(compiled.files[entry.css!], /^@layer app \{\n@scope \(\[data-component="hello"\]\) \{\n\.c-hello-list/);
    assert.deepEqual(entry.sources, ['widgets/Hello.jsx', 'widgets/hello.css']);
    // Same source, same names: a reload that changed nothing serves the same files.
    const again = (await compileComponents(at, new Map([['hello', { id: 'hello', module: './widgets/Hello.jsx', kind: 'section' }]])))!;
    assert.equal(again.entries.hello.js, entry.js);
  });

  test('collects the stylesheet of a module reached through import(), after the static ones', async () => {
    const at = dir('lazy', {
      'widgets/Lazy.jsx': [
        "import './first.css';",
        "const Part = import('./Part.jsx');",
        'export default function Lazy() { return <div className="c-lazy">{String(Boolean(Part))}</div>; }',
      ].join('\n'),
      'widgets/Part.jsx': 'import \'./part.css\';\nexport default function Part() { return <p className="c-part" />; }\n',
      'widgets/first.css': '.c-lazy { color: var(--ink); }\n',
      'widgets/part.css': '.c-part { color: var(--ink-2); }\n',
    });
    const compiled = (await compileComponents(at, new Map([['lazy', { id: 'lazy', module: './widgets/Lazy.jsx', kind: 'section' }]])))!;
    const entry = compiled.entries.lazy;
    assert.match(compiled.files[entry.css!], /\.c-lazy[^]*\.c-part/);
    assert.deepEqual(entry.sources, ['widgets/Lazy.jsx', 'widgets/Part.jsx', 'widgets/first.css', 'widgets/part.css']);
  });

  test("the App framework's own SDK name is the same page module, served as the same file", async () => {
    const at = dir('@mistriwork/ui', {
      'widgets/Hello.jsx': HELLO.replace("from '@mistriwork/mistri/ui'", "from '@mistriwork/mistri/ui'").replace(
        "import './hello.css';\n",
        '',
      ),
    });
    const compiled = (await compileComponents(at, new Map([['hello', { id: 'hello', module: './widgets/Hello.jsx', kind: 'section' }]])))!;
    const js = compiled.files[compiled.entries.hello.js];
    assert.match(js, /from "@mistriwork\/mistri\/ui"/);
    assert.match(withHostPaths(compiled.files, compiled.entries.hello.js, '/tick'), /from "\/tick\/_mistri\/sdk\/[0-9a-f]{10}\/ui\.js"/);
  });

  test('refuses what a browser module may never reach, and a module with nothing to draw', async () => {
    const cases: Array<[string, RegExp]> = [
      [
        "import { defineCommands } from '@mistriwork/mistri/commands'; export default () => defineCommands;",
        /mistri\/commands" is server code/,
      ],
      ["import { readFileSync } from 'node:fs'; export default () => readFileSync;", /is a Node module/],
      ["import x from '../../outside.js'; export default () => x;", /outside the App directory/],
      ["import { useQuery } from '@tanstack/react-query'; export default () => useQuery;", /query cache of its own/],
      ['export const Named = () => null;', /no default export/],
    ];
    writeFileSync(join(work, 'outside.js'), 'export default 1;\n');
    for (const [i, [source, refusal]] of cases.entries()) {
      const at = dir(`refused-${i}`, { 'widgets/Bad.jsx': source });
      await assert.rejects(compileComponents(at, new Map([['bad', { id: 'bad', module: './widgets/Bad.jsx', kind: 'section' }]])), refusal);
    }
    await assert.rejects(
      compileComponents(dir('missing', {}), new Map([['gone', { id: 'gone', module: './widgets/Gone.jsx', kind: 'section' }]])),
      /does not exist/,
    );
  });
});

describe("mistri check's lints", () => {
  test("fails on markup and code from text and on the server's environment; warns on what a look cannot dress", async () => {
    const at = dir('linted', {
      'widgets/Loud.jsx': [
        "import './loud.css';",
        '// dangerouslySetInnerHTML in a comment is not a finding',
        'export default function Loud({ rows }) {',
        '  const key = process.env.SECRET;',
        '  const r = document.body.getBoundingClientRect();',
        "  return <div className=\"c-loud\" style={{ color: '#ff0000', transition: 'opacity 400ms' }} dangerouslySetInnerHTML={{ __html: rows }} onClick={() => eval('1')} />;",
        '}',
      ].join('\n'),
      'widgets/loud.css': [
        '.c-loud { color: #123456; border-radius: 6px; transition: opacity 120ms; box-shadow: 0 1px 2px var(--line); }',
        '.card { color: var(--ink); }',
        '@media (prefers-reduced-motion: no-preference) { .c-loud-in { transition: opacity 150ms; } }',
      ].join('\n'),
    });
    const compiled = (await compileComponents(at, new Map([['loud', { id: 'loud', module: './widgets/Loud.jsx', kind: 'section' }]])))!;
    const { problems, warnings } = await lintComponents(at, compiled);
    const said = (list: typeof problems) => list.map((finding) => `${finding.file}:${finding.line} ${finding.text}`).join('\n');
    assert.match(said(problems), /Loud\.jsx:4 .*server environment/);
    assert.match(said(problems), /Loud\.jsx:6 dangerouslySetInnerHTML/);
    assert.match(said(problems), /Loud\.jsx:6 eval runs text as code/);
    assert.doesNotMatch(said(problems), /Loud\.jsx:2 /);
    for (const expected of [
      /Loud\.jsx:5 .*ruler/,
      /Loud\.jsx:6 a literal color/,
      /Loud\.jsx:6 transition of 400ms/,
      /loud\.css:1 "#123456"/,
      /loud\.css:1 .*literal radius/,
      /loud\.css:1 transition outside @media/,
      /loud\.css:1 a shadow/,
      /loud\.css:2 the class "\.card"/,
    ]) {
      assert.match(said(warnings), expected);
    }
    assert.doesNotMatch(said(warnings), /loud\.css:3/);
  });

  test('a string literal containing comment openers cannot hide disallowed DOM sinks from the linter', async () => {
    const at = dir('comment-trick', {
      'widgets/Tricky.jsx': [
        'export default function Tricky({ html }) {',
        '  const marker = "/*";',
        '  const end = "*/";',
        '  return <div data-m={marker + end} dangerouslySetInnerHTML={{ __html: html }} />;',
        '}',
      ].join('\n'),
    });
    const compiled = (await compileComponents(
      at,
      new Map([['tricky', { id: 'tricky', module: './widgets/Tricky.jsx', kind: 'section' }]]),
    ))!;
    const { problems } = await lintComponents(at, compiled);
    assert.ok(
      problems.some((finding) => finding.file.endsWith('Tricky.jsx') && finding.line === 4 && /dangerouslySetInnerHTML/.test(finding.text)),
      'expected dangerouslySetInnerHTML finding despite "/*" string literal',
    );
  });

  test("warns on a widget's role written by hand, naming the primitive that keeps its keys", async () => {
    const at = dir('roles', {
      'widgets/Picker.jsx': [
        '// role="menu" in a comment is not a finding',
        'export default function Picker({ rows }) {',
        '  return (',
        '    <ul role="listbox" className="c-picker">',
        "      {rows.map((row) => <li key={row.id} role={'option'}>{row.name}</li>)}",
        '      <li role="presentation" />',
        '    </ul>',
        '  );',
        '}',
      ].join('\n'),
    });
    const compiled = (await compileComponents(
      at,
      new Map([['picker', { id: 'picker', module: './widgets/Picker.jsx', kind: 'section' }]]),
    ))!;
    const { problems, warnings } = await lintComponents(at, compiled);
    assert.deepEqual(problems, [], 'a warning, never a refusal');
    const lines = warnings.map((finding) => `${finding.file}:${finding.line} ${finding.text}`);
    assert.deepEqual(
      lines.filter((line) => line.includes('[component-role]')),
      [
        'widgets/Picker.jsx:4 [component-role] role="listbox" written by hand: its keys, focus and states are a primitive\'s work; draw Dropdown (or Select) from @mistriwork/mistri/ui',
        'widgets/Picker.jsx:5 [component-role] role="option" written by hand: its keys, focus and states are a primitive\'s work; draw Dropdown\'s options from @mistriwork/mistri/ui',
      ],
    );
    assert.equal(componentCode(warnings.find((finding) => finding.line === 4)!.text), 'component-role');
  });

  test('a role is a finding only as a JSX attribute, and names only what an App can import', async () => {
    const at = dir('roles-attribute', {
      'widgets/Hand.jsx': [
        "export default function Hand({ role = 'menu', rows }) {",
        "  { var role='dialog'; }",
        "  { const role='combobox'; }",
        "  { const { role='menu' } = rows; }",
        '  const text = \'<div role="menu">\';',
        '  return (',
        '    <div data-role="listbox" aria-role="tab" title="Don\'t" role="tablist">',
        '      <span role="menu" />',
        '      <span role="combobox" />',
        '      <span role="presentation" />',
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
    });
    const compiled = (await compileComponents(at, new Map([['hand', { id: 'hand', module: './widgets/Hand.jsx', kind: 'section' }]])))!;
    const { warnings } = await lintComponents(at, compiled);
    const roles = warnings
      .filter((finding) => finding.text.includes('[component-role]'))
      .map((finding) => `${finding.line} ${finding.text}`);
    assert.equal(roles.length, 3, roles.join('\n'));
    assert.match(roles[0]!, /^7 .*role="tablist" written by hand.*draw Tabs from @mistriwork\/mistri\/page/);
    assert.match(roles[1]!, /^8 .*role="menu" written by hand.*draw DropdownMenu from @mistriwork\/mistri\/primitives/);
    assert.doesNotMatch(roles[1]!, /DropMenu|DropItem/);
    assert.match(roles[2]!, /^9 .*role="combobox" written by hand.*draw Combobox from @mistriwork\/mistri\/primitives/);
    assert.doesNotMatch(roles[2]!, /Typeahead/);
  });

  test('every primitive the role warning names is one its module publishes', () => {
    // The table said a menu and a combobox had no primitive after `/primitives` shipped both: each name is read off the
    // module's declarations, so a rename there fails here.
    const published = new Map<string, string>();
    const declared = (module: string): string => {
      const file = module.replace('@mistriwork/mistri/', '');
      if (!published.has(file)) published.set(file, readFileSync(join(ROOT, 'packages/mistri/schema', `${file}.d.ts`), 'utf8'));
      return published.get(file)!;
    };
    for (const [role, advice] of Object.entries(HAND_ROLES)) {
      const module = /@mistriwork\/mistri\/\w+$/.exec(advice)?.[0];
      assert.ok(module, `role="${role}" names no module: ${advice}`);
      const names = advice.match(/\b[A-Z]\w+/g) ?? [];
      assert.ok(names.length > 0, `role="${role}" names no component: ${advice}`);
      for (const name of names)
        assert.match(
          declared(module),
          new RegExp(`^\\s*(?:export declare (?:function|const) )?${name}\\b`, 'm'),
          `${module} does not publish ${name}`,
        );
    }
  });

  test('warns on raw HTML controls in free-form pages and names published primitives', () => {
    const pageDts = readFileSync(join(ROOT, 'packages/mistri/schema/page.d.ts'), 'utf8');
    const kitDts = readFileSync(join(ROOT, 'packages/mistri/schema/kit.d.ts'), 'utf8');
    const uiDts = readFileSync(join(ROOT, 'packages/mistri/schema/ui.d.ts'), 'utf8');
    const published = `${pageDts}\n${uiDts}\n${kitDts}`;
    for (const [tag, advice] of Object.entries(NATIVE_CONTROLS)) {
      const names = advice.match(/\b[A-Z]\w+/g) ?? [];
      assert.ok(names.length > 0, `<${tag}> names no primitive: ${advice}`);
      for (const name of names) assert.match(published, new RegExp(`\\b${name}\\b`), `@mistriwork/mistri/page does not publish ${name}`);
    }
  });
});

describe("the host modules a component's imports are served as", () => {
  test("each is the page's own copy, named from the package or the SDK", () => {
    assert.match(hostModuleSource('react.js')!, /export const \{ [^}]*\buseState\b/);
    assert.match(hostModuleSource('react-jsx-runtime.js')!, /\bjsx\b/);
    assert.match(hostModuleSource('ui.js')!, /\buseRows\b.*\bCard\b|\bCard\b.*\buseRows\b/);
    assert.doesNotMatch(hostModuleSource('react.js')!, /__CLIENT_INTERNALS|__SECRET/);
    assert.equal(hostModuleSource('fs.js'), undefined);
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

describe('served, and built', () => {
  const db = join(work, 'tick.db');
  spawnSync(process.execPath, [join(ROOT, 'examples/databases/tick/seed.mjs'), db], { encoding: 'utf8' });
  const appDir = dir('served', {
    ...WIDGETS,
    'app.mjs': [
      "import { component, custom, dashboard, defineApp } from '@mistriwork/mistri/app';",
      "const hello = component('hello', { module: './widgets/Hello.jsx' });",
      "const done = component('done', { module: './widgets/Done.jsx', kind: 'value' });",
      "export default defineApp({ id: 'tick', name: 'Tick', connection: 'tick', resources: { task: { display: { completed: done } } },",
      "  views: { tasks: { kind: 'list', from: 'task' }, home: dashboard('Home', [custom('Hello', hello, { rows: { tasks: { from: 'task', show: ['id', 'name', 'completed'] } } })]) },",
      "  home: 'home', nav: ['home', 'tasks'] });",
    ].join('\n'),
  });

  test('a real server lists each component in /api/app and serves its files immutably, the host modules fresh', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY, '--config', `${db}.json`, '--app', appDir, '--port', String(port)], {
      cwd: ROOT,
      env: { ...process.env, MISTRI_OPEN: '0', XDG_CONFIG_HOME: join(work, 'xdg') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (chunk) => {
      log += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      log += String(chunk);
    });
    try {
      const deadline = Date.now() + 30_000;
      while (!log.includes('Listening on ')) {
        if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server did not start: ${log}`);
        await new Promise((done) => setTimeout(done, 100));
      }
      const origin = `http://127.0.0.1:${port}`;
      const payload = (await (await fetch(`${origin}/api/app`, { headers: { 'x-mistri-connection': 'tick' } })).json()) as {
        app?: { components?: Record<string, { kind: string; href: string; css?: string }> };
      };
      const components = payload.app?.components;
      assert.ok(components, `no components in /api/app: ${JSON.stringify(payload).slice(0, 300)}`);
      assert.equal(components.done.kind, 'value');
      // The payload says the inside address; one App is served at the root (shared/mount.ts).
      assert.match(components.hello.href, /^\/tick\/_components\/hello-[0-9a-f]{12}\.js$/);
      const js = await fetch(origin + components.hello.href.slice('/tick'.length));
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type') ?? '', /text\/javascript/);
      assert.match(js.headers.get('cache-control') ?? '', /immutable/);
      // Its bare host imports are said as the host modules' paths: no page needs an import map for them.
      const code = await js.text();
      const named = /["'](\/_mistri\/sdk\/([0-9a-f]{10})\/ui\.js)["']/.exec(code);
      assert.ok(named, 'host modules are named under the build hash');
      assert.doesNotMatch(code, /from\s*["'](?:react|@mistriwork\/mistri\/ui)["']/);
      assert.equal((await fetch(`${origin}/_components/hello-000000000000.js`)).status, 404);
      const react = await fetch(`${origin}/_mistri/sdk/react.js`);
      assert.equal(react.headers.get('cache-control'), 'no-cache');
      assert.match(await react.text(), /__mistri/);
      // A host path under the build's hash is kept for a year; any other hash still answers, asked about each time.
      const kept = await fetch(`${origin}${named[1]}`);
      assert.equal(kept.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      const etag = kept.headers.get('etag');
      assert.ok(etag);
      assert.equal((await fetch(`${origin}${named[1]}`, { headers: { 'if-none-match': etag } })).status, 304);
      const old = await fetch(`${origin}/_mistri/sdk/0123456789/ui.js`);
      assert.equal(old.status, 200);
      assert.equal(old.headers.get('cache-control'), 'no-cache');
      assert.equal(await old.text(), await (await fetch(`${origin}${named[1]}`)).text());
      const plain = await fetch(`${origin}/_mistri/sdk/ui.js`);
      assert.equal(
        (await fetch(`${origin}/_mistri/sdk/ui.js`, { headers: { 'if-none-match': plain.headers.get('etag') ?? '' } })).status,
        304,
      );
      const shell = await fetch(`${origin}/`);
      assert.doesNotMatch(await shell.text(), /type="importmap"/, 'a page needs no import map, so a host page can mount the App');
    } finally {
      child.kill('SIGTERM');
    }
  });

  test("check fails a component's message key the App's catalog lacks, and a message in an App with no catalog", async () => {
    /* A field report: a component's text was missing in the browser while `check` passed. useMessage says a key the
       catalog lacks as itself, by design, so nothing failed until a person read the page. */
    const said = (name: string, files: Record<string, string>) => {
      const at = dir(name, {
        'widgets/Hello.jsx': [
          "import { useMessage } from '@mistriwork/mistri/ui';",
          '// useMessage("in.a.comment") is not a finding',
          'export default function Hello() {',
          '  return <p className="c-hello">{useMessage(\'hello.title\')} {useMessage("hello.count", { count: 2 })}</p>;',
          '}',
        ].join('\n'),
        'app.mjs': [
          "import { component, custom, dashboard, defineApp } from '@mistriwork/mistri/app';",
          "const hello = component('hello', { module: './widgets/Hello.jsx' });",
          "export default defineApp({ id: 'tick', name: 'Tick', connection: 'tick', resources: { task: {} },",
          "  views: { tasks: { kind: 'list', from: 'task' }, home: dashboard('Home', [custom('Hello', hello)]) },",
          "  home: 'home', nav: ['home', 'tasks'] });",
        ].join('\n'),
        ...files,
      });
      const run = spawnSync(process.execPath, ['--import', 'tsx', ENTRY, 'check', '--app', at, '--config', `${db}.json`, '--warnings'], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, XDG_CONFIG_HOME: join(work, 'xdg') },
        timeout: 120_000,
      });
      return { at, status: run.status, out: run.stdout + run.stderr };
    };
    const lacking = said('messages-lacking', {
      'messages/en.mjs':
        "import { defineMessages } from '@mistriwork/mistri/app';\nexport default defineMessages('en', { 'hello.title': 'Hello there' });\n",
    });
    assert.notEqual(lacking.status, 0, lacking.out);
    assert.match(lacking.out, /Hello\.jsx:4 {2}.*"hello\.count" is not in messages\/en\.mjs/);
    assert.doesNotMatch(lacking.out, /"hello\.title"/);
    assert.doesNotMatch(lacking.out, /in\.a\.comment/);
    // Serving keeps saying the slip as the key, as before: a missing message is check's to fail, not a load's.
    assert.deepEqual(Object.keys((await loadApp(lacking.at)).components!.entries), ['hello']);

    const none = said('messages-none', {});
    assert.notEqual(none.status, 0, none.out);
    assert.match(none.out, /Hello\.jsx:4 {2}.*useMessage\("hello\.title"\): the App has no messages\/<locale>\.ts/);

    const whole = said('messages-whole', {
      'messages/en.mjs':
        "import { defineMessages } from '@mistriwork/mistri/app';\n" +
        "export default defineMessages('en', { 'hello.title': 'Hello there', 'hello.count': '{count, plural, one {# task} other {# tasks}}', 'spare.key': 'Spare' });\n",
    });
    assert.equal(whole.status, 0, whole.out);
    // A key only a component says is named: check advised removing it, which is how a component's text goes missing.
    assert.match(whole.out, /"spare\.key" is named by no msg\(\)/);
    assert.doesNotMatch(whole.out, /"hello\.(title|count)" is named by no msg\(\)/);
  });

  test('mistri build writes the components/ graph and serves it back with no compiler', async () => {
    const out = join(work, 'build');
    const built = await new Promise<{ code: number; out: string; err: string }>((done) =>
      execFile(
        process.execPath,
        ['--import', 'tsx', ENTRY, 'build', '--app', appDir, '--out', out],
        { cwd: ROOT, timeout: 120_000 },
        (error, stdout, stderr) => done({ code: (error as { code?: number } | null)?.code ?? 0, out: stdout, err: stderr }),
      ),
    );
    assert.equal(built.code, 0, built.err);
    assert.match(built.out, /components: done \(done-[0-9a-f]{12}\.js\), hello \(hello-[0-9a-f]{12}\.js, hello-[0-9a-f]{12}\.css\)/);
    const manifest = JSON.parse(readFileSync(join(out, 'mistri-build.json'), 'utf8')) as {
      outputs: { components?: string };
      sha256: Record<string, string>;
    };
    assert.equal(manifest.outputs.components, 'components/components.json');
    assert.ok(Object.keys(manifest.sha256).some((file) => /^components\/hello-[0-9a-f]{12}\.js$/.test(file)));
    const loaded = await loadApp(out);
    assert.deepEqual(Object.keys(loaded.components!.entries).sort(), ['done', 'hello']);
    assert.match(loaded.components!.files[loaded.components!.entries.hello.js], /mistri\/ui/);
  });
});

describe('the lint is held where a component is served', () => {
  const appWith = (name: string, jsx: string) =>
    dir(name, {
      'widgets/Raw.jsx': jsx,
      'app.mjs': [
        "import { component, custom, dashboard, defineApp } from '@mistriwork/mistri/app';",
        "const raw = component('raw', { module: './widgets/Raw.jsx' });",
        "export default defineApp({ id: 'raw', name: 'Raw', connection: 'tick', resources: { task: {} },",
        "  views: { home: dashboard('Home', [custom('Raw', raw, { rows: { tasks: { from: 'task', show: ['id', 'name'] } } })]) },",
        "  home: 'home', nav: ['home'] });",
      ].join('\n'),
    });

  test('a load refuses a component that sets raw HTML, with the text check gives, and accepts one that does not', async () => {
    const refused = appWith(
      'raw-html',
      'export default function Raw({ rows }) { return <div dangerouslySetInnerHTML={{ __html: rows }} />; }\n',
    );
    await assert.rejects(loadApp(refused), /widgets\/Raw\.jsx:1 {2}dangerouslySetInnerHTML turns text into markup/);
    const fine = appWith('raw-fine', 'export default function Raw({ rows }) { return <div>{String(rows)}</div>; }\n');
    assert.deepEqual(Object.keys((await loadApp(fine)).components!.entries), ['raw']);
  });
});

describe("mistri check's lints, spelled another way", () => {
  test('markup and code from text are found in their bracket, frame, parser and timer spellings too', async () => {
    const at = dir('linted-spellings', {
      'widgets/Sly.jsx': [
        'export default function Sly({ rows }) {',
        "  const el = document.createElement('div'); el['innerHTML'] = rows;",
        '  const frag = document.createRange().createContextualFragment(rows);',
        "  const doc = new DOMParser().parseFromString(rows, 'text/html');",
        "  setTimeout('alert(1)', 0);",
        '  return <iframe srcDoc={rows} title={String(frag) + String(doc)} />;',
        '}',
      ].join('\n'),
    });
    const compiled = (await compileComponents(at, new Map([['sly', { id: 'sly', module: './widgets/Sly.jsx', kind: 'section' }]])))!;
    const { problems } = await lintComponents(at, compiled);
    const lines = new Set(problems.map((finding) => finding.line));
    for (const line of [2, 3, 4, 5, 6]) assert.ok(lines.has(line), `line ${line} is a finding: ${JSON.stringify(problems)}`);
  });
});

describe("an App's control kit (Preview)", () => {
  /* The fixture e2e/ui-kit.spec.ts drives: a plain-HTML kit beside an App that declares it. */
  const KIT_DESK = join(ROOT, 'test/fixtures/apps/kit-desk');
  const kitApp = (name: string, kit: string) =>
    dir(name, {
      'ui/kit.jsx': kit,
      'app.mjs': [
        "import { defineApp } from '@mistriwork/mistri/app';",
        "export default defineApp({ id: 'tick', name: 'Tick', connection: 'tick', resources: { task: {} },",
        "  views: { tasks: { kind: 'list', from: 'task' } },",
        "  home: 'tasks', nav: ['tasks'], uiKit: './ui/kit.jsx' });",
      ].join('\n'),
    });

  test("is compiled beside the components, its sheet layered under the look, and listed in a build's index", async () => {
    const loaded = await loadApp(KIT_DESK);
    const kit = loaded.components?.kit;
    assert.ok(kit, 'the declared kit is compiled');
    assert.match(kit.js, /^ui-kit-[0-9a-f]{12}\.js$/);
    assert.match(kit.css ?? '', /^ui-kit-[0-9a-f]{12}\.css$/);
    // Page-wide, not scoped to a placement: the kit draws every page's controls, under the look's layer.
    assert.match(loaded.components!.files[kit.css!], /^@layer app \{[\s\S]*\.kit-button/);
    // React and the page module stay external: the kit draws in the page's one React, as a component does.
    assert.match(loaded.components!.files[kit.js], /from "react-dom";\nimport \{ defineUiKit \} from "@mistriwork\/mistri\/page";/);
    assert.deepEqual(componentsIndex(loaded.components!)['#uiKit'], { kind: 'kit', js: kit.js, css: kit.css });
  });

  test('a slot the kit does not have refuses the load, naming the nearest one', async () => {
    const bad = kitApp(
      'kit-misspelled',
      "import { defineUiKit } from '@mistriwork/mistri/page';\nexport default defineUiKit({ Buton: () => null });\n",
    );
    await assert.rejects(loadApp(bad), /the UI kit \(\.\/ui\/kit\.jsx\) has no slot named "Buton" \(did you mean "Button"\?\)/);
    const bare = kitApp('kit-bare', 'export default { Button: () => null };\n');
    await assert.rejects(loadApp(bare), /no default export made by defineUiKit/);
  });

  test("the page's head preloads the module and links the sheet before the first render; the Workbench's never does", () => {
    const page = '<html><head><meta charset="utf-8"><title>x</title></head><body></body></html>';
    const uiKit = { js: '/desk/_components/ui-kit-0123456789ab.js', css: '/desk/_components/ui-kit-0123456789ab.css' };
    const html = withHead(page, { uiKit });
    assert.match(html, /<link rel="modulepreload" crossorigin href="\/desk\/_components\/ui-kit-0123456789ab\.js">/);
    assert.match(html, /<link rel="stylesheet" href="\/desk\/_components\/ui-kit-0123456789ab\.css" data-component-css="ui-kit">/);
    assert.match(html, /<meta name="mistri-ui-kit" content="\/desk\/_components\/ui-kit-0123456789ab\.js" data-css="[^"]+\.css">/);
    assert.ok(html.indexOf('mistri-ui-kit') < html.indexOf('</head>'));
    assert.doesNotMatch(withHead(page, { uiKit, workbench: true }), /ui-kit/);
    assert.doesNotMatch(withHead(page, { title: 'No kit' }), /ui-kit/, 'an App without a kit is told of nothing extra');
  });

  test('mistri build carries the kit and serves it back with no compiler', async () => {
    const out = join(work, 'kit-build');
    const built = await new Promise<{ code: number; err: string }>((done) =>
      execFile(
        process.execPath,
        ['--import', 'tsx', ENTRY, 'build', '--app', KIT_DESK, '--out', out],
        { cwd: ROOT, timeout: 120_000 },
        (error, _stdout, stderr) => done({ code: (error as { code?: number } | null)?.code ?? 0, err: stderr }),
      ),
    );
    assert.equal(built.code, 0, built.err);
    const loaded = await loadApp(out);
    assert.match(loaded.components?.kit?.js ?? '', /^ui-kit-[0-9a-f]{12}\.js$/);
    assert.match(loaded.components!.files[loaded.components!.kit!.js], /data-kit/);
    assert.deepEqual(Object.keys(loaded.components!.entries), []);
  });
});

describe('first-class host UI deduplication across custom pages', () => {
  test('installed agent workspaces share the App control kit without bundling the standalone controls', async () => {
    const at = dir('agent-host-controls', {
      'node_modules/@mistriwork/agent-ui/package.json': JSON.stringify({ name: '@mistriwork/agent-ui', exports: './dist/index.js' }),
      'node_modules/@mistriwork/agent-ui/dist/index.js': "export { Button as Action } from '@mistriwork/ui';",
      'pages/a.page.tsx': "import { Action } from '@mistriwork/agent-ui'; export default () => <Action>Review</Action>;",
    });
    const compiled = (await compileComponents(at, new Map([['a', { id: 'a', module: './pages/a.page.tsx', kind: 'page' }]])))!;
    const js = compiled.files[compiled.entries.a.js];
    assert.match(js, /@mistriwork\/mistri\/ui/);
    assert.doesNotMatch(js, /@mistriwork\/ui/);
  });

  test('installed real @mistriwork/agent-ui pages compile and load cleanly with useShown bundled and charts routed to @mistriwork/mistri/charts', async () => {
    const at = dir('agent-ui-real-workbench', {
      'pages/workbench.page.tsx': [
        "import { definePage } from '@mistriwork/mistri/page';",
        'import {',
        '  AgentActivity,',
        '  AgentComposer,',
        '  AgentDagView,',
        '  AgentThread,',
        '  ApprovalQueue,',
        '  ArtifactViewer,',
        '  BudgetMeter,',
        '  CodeSurface,',
        '  ContextPicker,',
        '  DefaultFileTree,',
        '  DiffView,',
        '  SessionHeader,',
        '  ToolCallInspector,',
        '  WorkbenchLayout,',
        "} from '@mistriwork/agent-ui';",
        'export default definePage({',
        "  label: 'Workbench',",
        '  reads: [],',
        '  component: () => (',
        '    <WorkbenchLayout',
        "      header={<SessionHeader title='Run' />}",
        '      left={<DefaultFileTree nodes={[]} />}',
        '      center={<div><AgentThread messages={[]} /><AgentComposer onSend={() => {}} /><ContextPicker items={[]} selectedIds={[]} onChange={() => {}} /></div>}',
        "      right={<div><ArtifactViewer artifacts={[]} /><DiffView files={[]} /><CodeSurface code='' /><ToolCallInspector calls={[]} /><ApprovalQueue items={[]} /><AgentDagView nodes={[]} /><BudgetMeter usage={{}} limits={{}} /><AgentActivity events={[]} /></div>}",
        '    />',
        '  ),',
        '});',
      ].join('\n'),
    });
    const agentUiDir = join(at, 'node_modules', '@mistriwork', 'agent-ui');
    const uiDir = join(at, 'node_modules', '@mistriwork', 'ui');
    mkdirSync(agentUiDir, { recursive: true });
    mkdirSync(join(uiDir, 'src'), { recursive: true });
    cpSync(join(ROOT, 'packages', 'agent-ui', 'package.json'), join(agentUiDir, 'package.json'));
    cpSync(join(ROOT, 'packages', 'agent-ui', 'src'), join(agentUiDir, 'src'), { recursive: true });
    cpSync(join(ROOT, 'packages', 'ui', 'package.json'), join(uiDir, 'package.json'));
    // The two the page bundles; every other name comes from the host.
    for (const own of ['shown.ts', 'foot.ts']) cpSync(join(ROOT, 'packages', 'ui', 'src', own), join(uiDir, 'src', own));

    // Exercises compileComponents + withStandIns + dynamic import against every real HOST_MODULES export list.
    const discovered = await pageFiles(at);
    const read = await readPageFiles(at, discovered.pages);
    assert.deepEqual(read, [{ key: 'workbench', module: './pages/workbench.page.tsx', fields: { label: 'Workbench', reads: [] } }]);

    const compiled = (await compileComponents(
      at,
      new Map([['workbench', { id: 'workbench', module: './pages/workbench.page.tsx', kind: 'page' }]]),
    ))!;
    const js = compiled.files[compiled.entries.workbench.js];
    assert.match(js, /from\s+["']@mistriwork\/mistri\/ui["']/);
    assert.match(js, /from\s+["']@mistriwork\/mistri\/charts["']/);
    assert.doesNotMatch(js, /from\s+["']@mistriwork\/ui(?:\/[^"']*)?["']/);
    assert.match(js, /function useShown\(/);
    assert.match(js, /function readFoot\(/);
    assert.doesNotMatch(js, /useShown[^}]*}\s*from\s*["']@mistriwork\/mistri\/ui["']/);

    // Also verify workspace-symlinked @mistriwork/ui (npm/pnpm monorepos and local workspace fixtures).
    rmSync(uiDir, { recursive: true, force: true });
    symlinkSync(join(ROOT, 'packages', 'ui'), uiDir, 'dir');
    const symlinkCompiled = (await compileComponents(
      at,
      new Map([['workbench-symlink', { id: 'workbench-symlink', module: './pages/workbench.page.tsx', kind: 'page' }]]),
    ))!;
    assert.match(symlinkCompiled.files[symlinkCompiled.entries['workbench-symlink'].js], /function useShown\(/);
  });

  test('custom pages share host UI views/charts/primitives with zero per-page CSS duplication and resolve quoted, url(), layer, and media CSS @imports', async () => {
    const at = dir('relay-pages', {
      'pages/quoted.css': '.relay-badge { font-weight: 600; }\n',
      'pages/quoted-url.css': '.relay-quoted-url { gap: var(--space-2); }\n',
      'pages/bare-url.css': '.relay-bare-url { display: flex; }\n',
      'pages/layered.css': '.relay-card { border-radius: var(--radius); }\n',
      'pages/supports.css': '.relay-subgrid { grid-template-columns: subgrid; }\n',
      'pages/media.css': '.relay-wide { grid-template-columns: 1fr 1fr; }\n',
      'node_modules/acme-design/package.json': JSON.stringify({
        name: 'acme-design',
        version: '1.0.0',
        exports: { './index.css': './index.css' },
      }),
      'node_modules/acme-design/tokens.css': '.acme-token { color: var(--ink); }\n',
      'node_modules/acme-design/index.css': '@import "./tokens.css";\n.acme-box { padding: var(--space-2); }\n',
      'pages/board.css': [
        '/* @import "./does-not-exist.css"; */',
        '@import "@mistriwork/ui/style.css";',
        '@import "acme-design/index.css";',
        '@import "./quoted.css";',
        '@import url("./quoted-url.css");',
        '@import url(./bare-url.css);',
        '@import "./layered.css" layer(cards);',
        '@import "./supports.css" supports(grid-template-columns: subgrid);',
        "@import url('./media.css') /* keep ; safe */ (min-width: 640px);",
        '.relay-board { display: grid; }',
        '',
      ].join('\n'),
      'pages/board.page.tsx': [
        "import '@mistriwork/ui/style.css';",
        "import './board.css';",
        "import { Button, definePage } from '@mistriwork/mistri/page';",
        "import { KanbanBoard } from '@mistriwork/mistri/views';",
        "import { AreaChart } from '@mistriwork/mistri/charts';",
        "import { Alert } from '@mistriwork/mistri/primitives';",
        "export default definePage({ label: 'Board', reads: [], component: () => <div className='relay-board'><Alert title='Ready' /><KanbanBoard columns={[]} cards={[]}>{() => <Button><AreaChart data={[]} xKey='x' series={[]} /></Button>}</KanbanBoard></div> });",
      ].join('\n'),
      'pages/inbox.page.tsx': [
        "import { definePage, SplitView, useAccountProfile } from '@mistriwork/mistri/page';",
        "import { ReviewQueueView } from '@mistriwork/mistri/views';",
        "export default definePage({ label: 'Inbox', reads: [], component: () => { const a = useAccountProfile(); return <div data-user={a.profile?.name}><SplitView items={[]} renderItem={() => null} renderDetail={() => <ReviewQueueView items={[]} />} /></div>; } });",
      ].join('\n'),
    });
    const compiled = (await compileComponents(
      at,
      new Map([
        ['board', { id: 'board', module: './pages/board.page.tsx', kind: 'page' }],
        ['inbox', { id: 'inbox', module: './pages/inbox.page.tsx', kind: 'page' }],
      ]),
      { minify: true },
    ))!;
    const boardJs = compiled.files[compiled.entries.board.js];
    const boardCss = compiled.files[compiled.entries.board.css!];
    assert.ok(Buffer.byteLength(boardJs, 'utf8') < 2048, `board JS is ${Buffer.byteLength(boardJs, 'utf8')} bytes (< 2 KB)`);
    assert.match(boardJs, /@mistriwork\/mistri\/views/);
    assert.match(boardJs, /@mistriwork\/mistri\/charts/);
    assert.match(boardJs, /@mistriwork\/mistri\/primitives/);
    assert.ok(
      Buffer.byteLength(boardCss, 'utf8') < 1024,
      `board CSS only carries the page's own rules (${Buffer.byteLength(boardCss, 'utf8')} B)`,
    );
    assert.match(boardCss, /\.acme-token/);
    assert.match(boardCss, /\.acme-box/);
    assert.match(boardCss, /\.relay-badge/);
    assert.match(boardCss, /\.relay-quoted-url/);
    assert.match(boardCss, /\.relay-bare-url/);
    assert.match(boardCss, /@layer cards\s*\{[\s\S]*?\.relay-card/);
    assert.match(boardCss, /@supports \(grid-template-columns:\s*subgrid\)\s*\{[\s\S]*?\.relay-subgrid/);
    assert.match(boardCss, /@media \(min-width:\s*640px\)\s*\{[\s\S]*?\.relay-wide/);
    assert.match(boardCss, /\.relay-board/);
    assert.doesNotMatch(boardCss.replace(/\/\*[\s\S]*?\*\//g, ''), /@import/);
    assert.equal(compiled.entries.inbox.css, undefined, 'inbox carries zero duplicated UI CSS');
    assert.ok(Buffer.byteLength(compiled.files[compiled.entries.inbox.js], 'utf8') < 2048);
  });

  test('refuses remote URL and unresolved CSS @imports at compile time instead of emitting invalid nested @imports', async () => {
    const remoteDir = dir('remote-css-import', {
      'pages/bad.css': '@import "https://example.com/external.css";\n.x { color: var(--ink); }\n',
      'pages/bad.page.tsx':
        "import './bad.css';\nimport { definePage } from '@mistriwork/mistri/page';\nexport default definePage({ label: 'Bad', reads: [], component: () => <div className='x' /> });\n",
    });
    await assert.rejects(
      compileComponents(remoteDir, new Map([['bad', { id: 'bad', module: './pages/bad.page.tsx', kind: 'page' }]])),
      /cannot load an external URL/,
    );

    const missingDir = dir('missing-css-import', {
      'pages/missing.css': '@import "./nope.css";\n.x { color: var(--ink); }\n',
      'pages/missing.page.tsx':
        "import './missing.css';\nimport { definePage } from '@mistriwork/mistri/page';\nexport default definePage({ label: 'Missing', reads: [], component: () => <div className='x' /> });\n",
    });
    await assert.rejects(
      compileComponents(missingDir, new Map([['missing', { id: 'missing', module: './pages/missing.page.tsx', kind: 'page' }]])),
      /could not be resolved/,
    );
  });

  test("a host stylesheet a component's CSS names brings the entry that carries it, and no more than the code already imports", async () => {
    const page = (imports: string, sheet: string) => ({
      'pages/p.css': `@import "${sheet}";\n.x { color: var(--ink); }\n`,
      'pages/p.page.tsx': `import './p.css';\nimport { definePage } from '@mistriwork/mistri/page';\n${imports}\nexport default definePage({ label: 'P', reads: [], component: () => <div className='x'>{String(typeof used)}</div> });\n`,
    });
    const leading = async (name: string, imports: string, sheet: string) => {
      const compiled = (await compileComponents(
        dir(name, page(imports, sheet)),
        new Map([['p', { id: 'p', module: './pages/p.page.tsx', kind: 'page' }]]),
      ))!;
      return /^import "(@mistriwork\/mistri\/[a-z]+)";/.exec(compiled.files[compiled.entries.p.js])?.[1];
    };
    const chart = "import { AreaChart as used } from '@mistriwork/mistri/charts';";
    const control = "import { Alert as used } from '@mistriwork/mistri/primitives';";
    const none = 'const used = 1;';
    /* Every surface at once is the views' entry, which stands on the other two; a chart's import does not bring it. */
    assert.equal(await leading('sheet-all-chart', chart, '@mistriwork/ui/styles/surfaces.css'), '@mistriwork/mistri/views');
    assert.equal(await leading('sheet-all-none', none, '@mistriwork/ui/style.css'), '@mistriwork/mistri/views');
    assert.equal(await leading('sheet-sdk-chart', chart, '@mistriwork/ui/styles/ui-sdk-surfaces.css'), '@mistriwork/mistri/primitives');
    assert.equal(await leading('sheet-charts-none', none, '@mistriwork/ui/styles/surfaces/charts.css'), '@mistriwork/mistri/charts');
    /* The primitives' sheet stands on the charts', so a component that imports a primitive already has it. */
    assert.equal(await leading('sheet-charts-control', control, '@mistriwork/ui/styles/surfaces/charts.css'), undefined);
    assert.equal(await leading('sheet-primitives-control', control, '@mistriwork/ui/styles/surfaces/primitives.css'), undefined);
  });

  test('code-splits dynamic imports into lazy chunks served with host-SDK rewriting, visitor gating, and SSR chunk resolution', async () => {
    const splitDir = dir('code-split', {
      'pages/shared.ts': 'let counter = 0;\nexport function bump() { return ++counter; }\n',
      'pages/heavyGrammar.tsx':
        "import { useState } from 'react';\nimport { bump } from './shared.js';\nexport const HEAVY_PAYLOAD = 'x'.repeat(8192);\nexport function HeavyViewer() { const [n] = useState(() => bump()); return <div>{HEAVY_PAYLOAD.length}:{n}</div>; }\n",
      'pages/workbench.page.tsx':
        "import { definePage } from '@mistriwork/mistri/page';\nimport { bump } from './shared.js';\nexport default definePage({ label: 'Workbench', reads: [], component: () => { const load = () => import('./heavyGrammar.js'); return <div data-count={bump()}>{String(typeof load)}</div>; } });\n",
      'pages/review.page.tsx':
        "import { definePage } from '@mistriwork/mistri/page';\nexport default definePage({ label: 'Review', reads: [], component: () => { const load = () => import('./heavyGrammar.js'); return <div>{String(typeof load)}</div>; } });\n",
    });

    const compiled = (await compileComponents(
      splitDir,
      new Map([
        ['workbench', { id: 'workbench', module: './pages/workbench.page.tsx', kind: 'page' }],
        ['review', { id: 'review', module: './pages/review.page.tsx', kind: 'page' }],
      ]),
    ))!;

    const wbEntry = compiled.entries.workbench;
    assert.ok(wbEntry.chunks && wbEntry.chunks.length > 0, 'dynamic import emits lazy chunks');
    const entryJs = compiled.files[wbEntry.js];
    assert.ok(!entryJs.includes('HEAVY_PAYLOAD'), 'lazy module stays out of the initial entry bundle');
    const heavyChunk = wbEntry.chunks.find((name) => compiled.files[name]?.includes('HEAVY_PAYLOAD'));
    assert.ok(heavyChunk, 'lazy chunk holds the dynamically imported module');
    assert.ok(Object.hasOwn(compiled.files, `${heavyChunk}.map`), 'lazy chunk emits a hidden source map');
    assert.match(withHostPaths(compiled.files, heavyChunk, ''), /\/_mistri\/sdk\/[0-9a-f]{10}\/react\.js/);

    const index = componentsIndex(compiled);
    assert.deepEqual(index.workbench.chunks, wbEntry.chunks);

    /* Serve the lazy chunk through tenantComponentRoute (including mixed-case Rolldown hashes). */
    const served = async (path: string, signedIn: boolean, visitorFiles: ReadonlySet<string>) => {
      let status = 0;
      const chunks: Buffer[] = [];
      const req = { method: 'GET', headers: {} } as unknown as import('node:http').IncomingMessage;
      const res = {
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(body?: string | Buffer) {
          if (body) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
        },
      } as unknown as import('node:http').ServerResponse;
      await tenantComponentRoute({ req, res }, path, 'app', compiled.files, async () => signedIn, '', visitorFiles);
      return { status, body: Buffer.concat(chunks).toString('utf8') };
    };

    const visitorFiles = new Set([wbEntry.js, ...wbEntry.chunks]);
    const chunkReply = await served(`/app/_components/${heavyChunk}`, false, visitorFiles);
    assert.equal(chunkReply.status, 200);
    assert.match(chunkReply.body, /\/_mistri\/sdk\/[0-9a-f]{10}\/react\.js/);

    const mapVisitorReply = await served(`/app/_components/${heavyChunk}.map`, false, visitorFiles);
    assert.equal(mapVisitorReply.status, 404, 'visitors never receive chunk source maps');

    const mapMemberReply = await served(`/app/_components/${heavyChunk}.map`, true, visitorFiles);
    assert.equal(mapMemberReply.status, 200, 'signed-in members receive chunk source maps');

    /* SSR static chunk resolution inlines static relative chunk imports as data: URLs. */
    const ssrChunks = componentChunks(compiled, ['workbench']);
    assert.ok(ssrChunks && Object.keys(ssrChunks).length === wbEntry.chunks.length);
    const rewrittenForSsr = rewriteHostImports(entryJs, ssrChunks);
    assert.match(rewrittenForSsr, /data:text\/javascript;charset=utf-8,/);
  });

  test('captureCompiledComponents snapshots >16 MB compiled assets outside captureTenantData while rejecting proxies and accessors', () => {
    const bigJs = `export default function Big() { return "${'a'.repeat(10_000_000)}"; }\n`;
    const bigMap = JSON.stringify({ version: 3, sources: ['big.tsx'], mappings: 'A'.repeat(10_000_000) });
    const compiled = {
      entries: {
        workbench: {
          kind: 'page' as const,
          js: 'workbench-1234567890ab.js',
          chunks: ['chunk-abc1234567-AbC_9.js'],
          sources: ['pages/wb.tsx'],
        },
      },
      files: {
        'workbench-1234567890ab.js': bigJs,
        'workbench-1234567890ab.js.map': bigMap,
        'chunk-abc1234567-AbC_9.js': 'export const ok = 1;\n',
      },
    };

    /* Raw captureTenantData rejects >16 MB and records the exact limit cause for startup diagnostics. */
    assert.throws(
      () => captureTenantData(compiled),
      (err: unknown) => {
        assert.ok(err instanceof TenantContextError);
        assert.deepEqual(refusalReasons(err), ['characters exceeded 16777216']);
        assert.match(startupReport(err), /characters exceeded 16777216/);
        return true;
      },
    );

    /* captureCompiledComponents keeps >20 MB of compiled assets frozen and detached without hitting the 16 MB cap. */
    const snapped = captureCompiledComponents(compiled)!;
    assert.ok(Object.isFrozen(snapped));
    assert.ok(Object.isFrozen(snapped.files));
    assert.equal(snapped.files['workbench-1234567890ab.js'], bigJs);
    assert.equal(snapped.entries.workbench.js, 'workbench-1234567890ab.js');

    /* Security boundaries remain strict: proxies and getters on files are still rejected. */
    assert.throws(
      () => captureCompiledComponents({ entries: {}, files: new Proxy({}, {}) }),
      (err: unknown) => err instanceof TenantContextError,
    );
    const getterFiles = {};
    Object.defineProperty(getterFiles, 'evil.js', { enumerable: true, get: () => 'boom' });
    assert.throws(
      () => captureCompiledComponents({ entries: {}, files: getterFiles }),
      (err: unknown) => err instanceof TenantContextError,
    );
  });
});
