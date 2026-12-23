/**
 * Emitted project files (`app.ts`, `resources.ts`, `views.ts`, `dashboard.ts`,
 * `pages/`, `tsconfig.json`, `package.json`, `README.md`, `mistri-run.mjs`)
 * and package/database naming helpers for `mistri --scaffold-app`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import { formatScripts, oxfmtConfigText, oxfmtRange } from './formatterConfig.js';
import { identifier } from './scaffoldWords.js';
import { typesForSchema } from './typegen.js';

// Keep the lookup available even in projects that haven't installed the agent skill.
export const agentReadme = [
  'Working with a coding agent? Run `npx @mistriwork/mistri agent init` to install the project instructions.',
  'Run `npx @mistriwork/mistri plan "<request>"` and check `npx @mistriwork/mistri docs builtins` before adding tables, routes or packages.',
  'For user login and sessions, start with `npx @mistriwork/mistri docs sign-in`.',
  '',
];

interface ScaffoldTreeTools {
  readonly render: (value: unknown, indent: string, lead?: number) => string;
  readonly helpersIn: (tree: unknown) => Set<string>;
  readonly isRef: (value: unknown) => boolean;
  readonly makeRef: (name: string) => unknown;
}

function moduleText(head: string, imports: string[], body: string): string {
  return `${head}\n${imports.filter(Boolean).join('\n')}\n\n${body}\n`;
}

function importLine(helpersIn: (tree: unknown) => Set<string>, tree: unknown, from = '@mistriwork/mistri/app'): string {
  const used = [...helpersIn(tree)].sort();
  return used.length ? `import { ${used.join(', ')} } from '${from}';` : '';
}

export function renderProjectFiles(
  {
    recipe,
    people,
    appTree,
    viewsTree,
    overview,
    pages,
    resources,
    name,
    id,
    typed,
    connections,
    database,
    tabs,
    notDrafted = [],
  }: {
    /** What a brief asked for that the draft leaves to its author, each a sentence for the README. */
    notDrafted?: string[];
    recipe: { name: string; why: string };
    people?: { label: string; email: string };
    appTree: Record<string, unknown>;
    viewsTree: Record<string, unknown>;
    overview?: unknown;
    pages: Array<{ key: string; page: unknown }>;
    resources: Record<string, unknown>;
    name: string;
    id: string;
    typed: DatabaseSchema;
    connections?: readonly string[];
    database?: { config: string } | { sqlite: string };
    tabs?: Readonly<Record<string, readonly string[]>>;
  },
  tools: ScaffoldTreeTools,
): Record<string, string> {
  const { render, helpersIn, isRef, makeRef } = tools;
  const files: Record<string, string> = {};
  const exported = (binding: string, tree: unknown, satisfies?: string) => {
    const lead = `export const ${binding} = `;
    return `${lead}${render(tree, '', lead.length)}${satisfies ? ` satisfies ${satisfies}` : ''};`;
  };

  files['app.ts'] = moduleText(
    `/**\n * ${name} — drafted by \`mistri --scaffold-app\` from the database's schema.\n` +
      ' * A start to curate: rename, regroup, cut. A running server reloads every\n' +
      ' * save; `mistri check --app <dir>` regenerates the schema types, typechecks\n' +
      ' * and validates the App in one pass.\n */',
    [
      `import { ${['defineApp', ...helpersIn(appTree)].sort().join(', ')} } from '@mistriwork/mistri/app';`,
      "import type { App } from './mistri-schema.d.ts';",
      ...(pages.length ? ["import { pages } from './pages/index.ts';"] : []),
      "import { resources } from './resources.ts';",
      "import { views } from './views.ts';",
    ],
    `export default defineApp(${render(appTree, '', 'export default defineApp('.length)} satisfies App);`,
  );

  files['resources.ts'] = moduleText(
    '/* What the App says about each table: what one record is called (`noun`) where\n' +
      "   the table's own name would not say it, how values dress, and its `segments`:\n" +
      '   each query named once, which a tab, a metric and a list read by name. Browsing is\n' +
      '   read-only; add `access: \'write\'` to a resource, and `"writable": true` to its\n' +
      '   connection, to let it be edited. */',
    [importLine(helpersIn, resources), "import type { Resources } from './mistri-schema.d.ts';"],
    exported('resources', resources, 'Resources'),
  );

  if (overview) {
    files['dashboard.ts'] = moduleText(
      '/* The Overview: a count per main table, how the busiest flows and divides,\n' +
        '   how it trends by month, and its newest rows. Give a metric a segment to\n' +
        "   count what matters ('<table>.open'), `over: '<date column>'` and dashboard\n" +
        '   `windows` to narrow it by time, a banner `note` to introduce the board. */',
      [importLine(helpersIn, overview)],
      exported('overview', overview),
    );
  }

  const listsOnly = Object.fromEntries(Object.entries(viewsTree).filter(([, v]) => !isRef(v)));
  files['views.ts'] = moduleText(
    '/* Everything a visitor can open; `nav` in app.ts arranges them. Captions come\n' +
      '   from the column names; say one differently with `labels` on its resource. */',
    [
      importLine(helpersIn, listsOnly),
      ...(overview ? ["import { overview } from './dashboard.ts';"] : []),
      "import type { Views } from './mistri-schema.d.ts';",
    ],
    exported('views', viewsTree, 'Views'),
  );

  if (pages.length) {
    for (const { key, page } of pages) {
      files[`pages/${key}.ts`] = moduleText(
        '/* A record page: its header and figures, the records that point at it as tabs, and beside them the record it belongs to, the one that is current and the rest of its fields. */',
        [importLine(helpersIn, page), "import type { Page } from '../mistri-schema.d.ts';"],
        exported(identifier(key, 'Page'), page, 'Page'),
      );
    }
    const index = Object.fromEntries(pages.map(({ key }) => [key, makeRef(identifier(key, 'Page'))]));
    files['pages/index.ts'] = moduleText(
      "/* Keyed by page id: the key is what a link names when the page's name alone is ambiguous. */",
      [
        ...pages.map(({ key }) => `import { ${identifier(key, 'Page')} } from './${key}.ts';`),
        "import type { Pages } from '../mistri-schema.d.ts';",
      ],
      exported('pages', index, 'Pages'),
    );
  }

  // The connections `mistri check` will find: the one mistri.json names, when the scaffold writes it.
  files['mistri-schema.d.ts'] = typesForSchema(typed, name, database && 'sqlite' in database ? [id] : connections, {}, tabs);
  files['tsconfig.json'] = `${JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2023',
        /* A free-form page and a component are drawn in a browser: JSX and the DOM, so `include` can name them. */
        lib: ['ES2023', 'DOM', 'DOM.Iterable'],
        jsx: 'react-jsx',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        skipLibCheck: true,
        /* TypeScript 7 loads no @types package unless one is named: a command's, a job's or a test's `node:` import
           read "Cannot find module 'node:test'" in check's typecheck and `tsc`, about thirty errors after test init. */
        types: ['node'],
      },
      include: ['**/*.ts', '**/*.tsx'],
    },
    null,
    2,
  )}\n`;
  /* The CLI supplies an absolute SQLite path so an explicit --config opens
     the same database from any working directory. Scripts remain local to
     the App; a caller-supplied config path is relative to that directory. */
  const explicitConfig = database && 'config' in database;
  if (explicitConfig) {
    /* Keep paths out of shell text: npm scripts run through cmd.exe on Windows,
       and through a POSIX shell elsewhere. The launcher passes the config as data. */
    files['mistri-run.mjs'] = moduleText(
      '/* The authoring loop, with the selected config passed as one argument on every platform. */',
      [
        "import { readFileSync } from 'node:fs';",
        "import { createRequire } from 'node:module';",
        "import { dirname, resolve } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
      ],
      'const [action, ...userArgs] = process.argv.slice(2);\n' +
        "if (!['dev', 'check', 'start', 'seed'].includes(action)) throw new Error('Usage: node mistri-run.mjs <dev|check|start|seed>');\n\n" +
        'const require = createRequire(import.meta.url);\n' +
        "const manifest = require.resolve('@mistriwork/mistri/package.json');\n" +
        "const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));\n" +
        "const entry = resolve(dirname(manifest), typeof bin === 'string' ? bin : bin.mistri);\n" +
        `process.argv = [process.execPath, entry, ...(action === 'start' ? [] : [action]), '--config', ${JSON.stringify(database.config)}, '--app', '.', ...userArgs];\n` +
        'await import(pathToFileURL(entry).href);',
    );
  }
  if (database && 'sqlite' in database) {
    files['mistri.json'] = `${JSON.stringify({ connections: [{ name: id, url: database.sqlite }] }, null, 2)}\n`;
  }
  files['.oxfmtrc.json'] = oxfmtConfigText;
  // What `mistri dev` keeps beside the App: a throwaway secret, passwords and accounts, never committed.
  files['.gitignore'] = '.mistri/\n';
  files['package.json'] = `${JSON.stringify(
    {
      name: id,
      private: true,
      type: 'module',
      /* The commands of the authoring loop, run from this directory. Without
       a config named here they find the database the way mistri always
       does: ./mistri.json, then the user's config directory. */
      scripts: {
        plan: 'mistri plan',
        dev: explicitConfig ? 'node mistri-run.mjs dev' : 'mistri dev --app .',
        check: explicitConfig ? 'node mistri-run.mjs check' : 'mistri check --app .',
        start: explicitConfig ? 'node mistri-run.mjs start' : 'mistri --app .',
        ...formatScripts,
      },
      /* mistri for its bin and the `@mistriwork/mistri/app` the modules import; the database browser (`tablewalk`) is not
         needed. */
      dependencies: { '@mistriwork/mistri': `^${runtimeVersion()}` },
      devDependencies: { '@types/node': nodeTypesRange(), oxfmt: oxfmtRange(), typescript: typescriptRange() },
    },
    null,
    2,
  )}\n`;
  const reach = database ? '' : ' <db>';
  files['README.md'] = [
    `# ${name}`,
    '',
    "Drafted by `mistri --scaffold-app` from the database's schema: a list view per table, an",
    'Overview, and a record page for each main table; a table that only belongs to another (an',
    "order's lines) is listed on its parent's page. Curate it — rename, regroup, cut.",
    '',
    '```sh',
    "npm install                                   # mistri, TypeScript and Node's types (not inside a mistri checkout)",
    explicitConfig
      ? 'npm run check                                 # schema types, typecheck, validation'
      : `npx @mistriwork/mistri check --app .${reach}      # schema types, typecheck, validation`,
    explicitConfig
      ? 'npm start                                     # serve it; a save to the App reloads it'
      : `npx @mistriwork/mistri${reach} --app .            # serve it; a save to the App reloads it`,
    '```',
    '',
    'Try `npm run plan -- "staff login"` for offline guidance. In a trusted App, append `--app .` to inspect existing declarations.',
    '',
    ...agentReadme,
    ...(explicitConfig
      ? [
          'Run these commands from this directory. `mistri-run.mjs` names the selected config; relative config paths resolve from this directory.',
          '',
        ]
      : []),
    ...(database && 'sqlite' in database
      ? [
          isAbsolute(database.sqlite)
            ? 'Run these commands from this directory. The generated SQLite configuration uses an absolute database path, so an explicit `--config` also works from another directory. Update that path if you move the database.'
            : `Run these commands from this directory: \`mistri.json\` names the database as \`${database.sqlite}\`, beside it.`,
          '',
          'For existing configurations, relative SQLite paths resolve from the process working directory, not from the config file or App directory.',
          '',
        ]
      : []),
    ...(notDrafted.length
      ? [
          '## Not drafted',
          '',
          'The brief asked for these and the draft leaves them to you:',
          '',
          ...notDrafted.map((line) => `- ${line}`),
          '',
        ]
      : []),
    `## Recipe: ${recipe.name}`,
    '',
    `Nearest first-shot recipe: ${recipe.name}, because ${recipe.why} \`npx @mistriwork/mistri docs\` and the`,
    "mistri skill's recipes say what an App of this kind shows first.",
    '',
    '## Rows to look at',
    '',
    '```sh',
    explicitConfig
      ? 'node mistri-run.mjs seed                  # about 40 believable rows per table'
      : `npx @mistriwork/mistri seed --app .${reach}   # about 40 believable rows per table`,
    '```',
    '',
    '`seed` writes only to a writable connection, refuses a table that already has rows unless',
    '`--append`, and walks each status the way the App moves it, its stamps set to match.',
    '`--seed <n>` makes the same rows again.',
    ...(people
      ? [
          '',
          `Sign in as one of the ${people.label}: \`me\` is the row whose \`${people.email}\` is the`,
          'address signed in with, and the "My …" list is their work.',
        ]
      : []),
    '',
    `${database ? '' : '`<db>` is a SQLite file, `--db <url>` or `--config <file>`. '}\`mistri check\` regenerates`,
    '`mistri-schema.d.ts` from the database, so run it after every migration.',
    '',
    'A save to the App reloads it, except a change to what it grants, its sources or its sign-in,',
    'and any change to the mistri config: those need a restart. `npx @mistriwork/mistri docs` lists the',
    'reference topics (`npx @mistriwork/mistri docs reload-and-restart`, `npx @mistriwork/mistri docs access-model`, …).',
    '',
    "Browsing is read-only. To edit, give a resource `access: 'write'` in `resources.ts` and its",
    `connection \`"writable": true\`${database && 'sqlite' in database ? ' in `mistri.json`' : ' in the mistri config'}; writes are refused at the`,
    'database adapter otherwise, whatever the App says.',
    '',
    '- `app.ts` — the App: its id, name, `home`, `nav` and `ui` — the look, logo and shell it was drafted with.',
    "  `ui.theme` names the look and the App's one colour. The looks, by what they are for: `lumen` an internal tool,",
    '  `parlor` a clinic or welcoming front-of-house workspace, `ledger` finance, `graphite` operations, `gallery` a',
    '  public storefront or catalog, `storefront` architectural editorial commerce, `atelier` reporting, `signal` telemetry, `porcelain` calm minimalist, `mono` a terminal, `workshop` a dense desk.',
    "- `resources.ts` — what each table's records are called, how values dress, and each New form.",
    '- `views.ts`, `dashboard.ts` — the lists and the Overview.',
    '- `pages/` — record pages, one per file.',
    '',
  ].join('\n');
  return files;
}

/* The Node types the tsconfig names (`types: ['node']`): the range mistri itself builds against. */
function nodeTypesRange(): string {
  try {
    const own = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      devDependencies?: Record<string, string>;
    };
    return own.devDependencies?.['@types/node'] ?? '*';
  } catch {
    return '*';
  }
}

function typescriptRange(): string {
  try {
    /* The peer range first: it is the TypeScript an App's check needs (7 or later), whatever the checkout's own compiler is. */
    const own = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      peerDependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return own.peerDependencies?.typescript ?? own.devDependencies?.typescript ?? '>=7';
  } catch {
    return '>=7';
  }
}

/** The manifests a checkout's directories sit under: the workspace root's, or a product package's own. */
export const CHECKOUT_NAMES = new Set(['mistri-workspace', '@mistriwork/mistri']);

export function packageScope(dir: string): string | undefined {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const manifest = join(at, 'package.json');
    if (existsSync(manifest)) {
      try {
        return (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name ?? '';
      } catch {
        return '';
      }
    }
    if (dirname(at) === at) return undefined;
  }
}

/* The files that are the App: never overwritten. The project's own files — a
   package.json or tsconfig.json the directory already has — are kept as they
   are and named, since they are someone's project, not a draft. */
export const PROJECT_FILES = new Set(['package.json', 'tsconfig.json', '.oxfmtrc.json', '.gitignore', 'mistri-schema.d.ts', 'README.md']);

/**
 * What an App is named after when `--name` is not given: a file's name, or
 * the database a URL names (`postgres://…/helpdesk` is Helpdesk), never the
 * redacted URL, which read "Postgres@127.0.0.1".
 */
export function databaseName(label: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(label)) {
    try {
      const url = new URL(label);
      const database = decodeURIComponent(url.pathname.replace(/^\/+/, '').split('/')[0] ?? '');
      if (database) return database;
      return url.hostname;
    } catch {
      /* not a URL after all: the label as it is */
    }
  }
  return (label.split(/[\\/]/).pop() ?? label).replace(/\.(sqlite3?|db)$/i, '');
}
