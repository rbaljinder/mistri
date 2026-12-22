/**
 * Starter templates for `mistri new --template <suite|storefront|workstation|agent|embed>`:
 * each generates a clean, self-contained SQLite App that passes `mistri check` out of the box.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join, resolve } from 'node:path';
import { formatScripts, oxfmtConfigText, oxfmtRange } from '../formatterConfig.js';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import { shownPath } from '../scaffold.js';
import { agentReadme } from '../scaffoldProjectFiles.js';
import { insideCheckout, nodeTypesRange, slug, typescriptRange } from './newApi.js';

type StarterTemplateKind = 'suite' | 'storefront' | 'workstation' | 'agent' | 'embed';

interface TemplateBlueprint {
  readonly defaultName: string;
  readonly schema: string;
  readonly seed: string;
  readonly migrationName: string;
  readonly appJson: (id: string, name: string) => Record<string, unknown>;
  readonly readmeSummary: string;
}

const BLUEPRINTS: Readonly<Record<StarterTemplateKind, TemplateBlueprint>> = {
  suite: {
    defaultName: 'Workspace Suite',
    migrationName: 'V1__suite.sql',
    schema: `CREATE TABLE doc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT 'General',
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published'))
);
CREATE TABLE sheet_row (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  q1 REAL NOT NULL DEFAULT 0,
  q2 REAL NOT NULL DEFAULT 0,
  q3 REAL NOT NULL DEFAULT 0
);
CREATE TABLE slide (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0
);
`,
    seed: `INSERT INTO doc (title, folder, body, status) VALUES
  ('Q2 Operating Plan', 'Strategy', 'Key goals and milestones for Q2.', 'published'),
  ('Release Notes Draft', 'Product', 'Draft highlights for the next release.', 'draft');
INSERT INTO sheet_row (category, q1, q2, q3) VALUES
  ('Infrastructure', 12000, 13400, 14100),
  ('Growth', 8500, 9200, 11000);
INSERT INTO slide (title, subtitle, body, notes, position) VALUES
  ('Welcome', 'Quarterly Review', 'Key metrics and roadmap priorities.', 'Introduce team leads.', 1),
  ('Next Milestones', 'Execution Plan', 'Ship customer-requested improvements.', 'Highlight launch dates.', 2);`,
    appJson: (id, name) => ({
      id,
      name,
      connection: id,
      resources: {
        doc: { access: 'write', delete: true, recordLabel: 'title' },
        sheet_row: { access: 'write', delete: true, recordLabel: 'category' },
        slide: { access: 'write', delete: true, recordLabel: 'title' },
      },
      views: {
        docs: { kind: 'list', from: 'doc', show: ['title', 'folder', 'status'], filters: ['folder', 'status'] },
        budget: { kind: 'list', from: 'sheet_row', show: ['category', 'q1', 'q2', 'q3'] },
        slides: { kind: 'list', from: 'slide', show: ['title', 'subtitle', 'position'] },
      },
      home: 'docs',
      nav: ['docs', 'budget', 'slides'],
      ui: { theme: { preset: 'atelier' } },
    }),
    readmeSummary: 'A collaborative documents, sheets, and slides starter workspace.',
  },

  storefront: {
    defaultName: 'Catalog Storefront',
    migrationName: 'V1__catalog.sql',
    schema: `CREATE TABLE product (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  in_stock BOOLEAN NOT NULL DEFAULT 1 CHECK (in_stock IN (0, 1)),
  summary TEXT NOT NULL DEFAULT ''
);
`,
    seed: `INSERT INTO product (sku, title, category, price_cents, in_stock, summary) VALUES
  ('COAT-001', 'Tailored Linen Overcoat', 'Outerwear', 42000, 1, 'Lightweight unlined coat woven in Belgium.'),
  ('KNIT-002', 'Merino Crewneck Sweater', 'Knitwear', 18500, 1, 'Fine-gauge extra-soft merino knit.'),
  ('VESL-003', 'Stoneware Pouring Vessel', 'Objects', 7800, 1, 'Wheel-thrown ceramic pitcher with matte glaze.');`,
    appJson: (id, name) => ({
      id,
      name,
      connection: id,
      resources: {
        product: { access: 'write', delete: true, recordLabel: 'title' },
      },
      views: {
        catalog: {
          kind: 'list',
          from: 'product',
          show: ['title', 'category', 'price_cents', 'in_stock'],
          filters: ['category', 'in_stock'],
          presentation: { kind: 'cards', primary: 'title', description: 'summary', value: 'price_cents', badge: 'category' },
        },
      },
      home: 'catalog',
      nav: ['catalog'],
      ui: {
        theme: { preset: 'storefront' },
        shell: { placement: 'top', width: 'wide' },
      },
    }),
    readmeSummary: 'A storefront catalog starter using the storefront theme and card presentation.',
  },

  workstation: {
    defaultName: 'Ops Workstation',
    migrationName: 'V1__workstation.sql',
    schema: `CREATE TABLE ticket (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  queue TEXT NOT NULL DEFAULT 'Support',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'triage', 'resolved')),
  assignee TEXT
);
`,
    seed: `INSERT INTO ticket (subject, queue, priority, status, assignee) VALUES
  ('Checkout latency spike in eu-west', 'SRE', 'urgent', 'open', 'maya'),
  ('SSO SAML certificate renewal', 'Security', 'high', 'triage', 'dev'),
  ('Export CSV missing UTF-8 BOM', 'Support', 'normal', 'open', 'alex');`,
    appJson: (id, name) => ({
      id,
      name,
      connection: id,
      resources: {
        ticket: { access: 'write', delete: true, recordLabel: 'subject' },
      },
      views: {
        inbox: {
          kind: 'list',
          from: 'ticket',
          show: ['subject', 'queue', 'priority', 'status', 'assignee'],
          filters: ['queue', 'priority', 'status'],
        },
      },
      home: 'inbox',
      nav: ['inbox'],
      ui: {
        theme: { preset: 'workshop' },
        shell: { placement: 'side', width: 'full' },
      },
    }),
    readmeSummary: 'A keyboard-first operational triage workstation.',
  },

  agent: {
    defaultName: 'Agent Workbench',
    migrationName: 'V1__agent.sql',
    schema: `CREATE TABLE run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  model TEXT NOT NULL DEFAULT 'default',
  summary TEXT NOT NULL DEFAULT ''
);
`,
    seed: `INSERT INTO run (prompt, status, model, summary) VALUES
  ('Audit weekly error budgets', 'completed', 'default', 'All SLO targets met with 99.98% availability.'),
  ('Draft migration safety checklist', 'queued', 'default', 'Pending operator approval.');`,
    appJson: (id, name) => ({
      id,
      name,
      connection: id,
      resources: {
        run: { access: 'write', delete: true, recordLabel: 'prompt' },
      },
      views: {
        runs: {
          kind: 'list',
          from: 'run',
          show: ['prompt', 'status', 'model', 'summary'],
          filters: ['status', 'model'],
        },
      },
      home: 'runs',
      nav: ['runs'],
      ui: { theme: { preset: 'atelier' } },
    }),
    readmeSummary: 'An agent workflow and run-tracking workbench starter.',
  },

  embed: {
    defaultName: 'Embedded Portal',
    migrationName: 'V1__embed.sql',
    schema: `CREATE TABLE metric (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  segment TEXT NOT NULL DEFAULT 'Core',
  value REAL NOT NULL DEFAULT 0,
  target REAL NOT NULL DEFAULT 100
);
`,
    seed: `INSERT INTO metric (label, segment, value, target) VALUES
  ('Activation Rate', 'Growth', 68.4, 75),
  ('P95 Response (ms)', 'Reliability', 42.1, 80),
  ('Weekly Active Teams', 'Core', 312, 350);`,
    appJson: (id, name) => ({
      id,
      name,
      connection: id,
      resources: {
        metric: { access: 'write', delete: true, recordLabel: 'label' },
      },
      views: {
        metrics: {
          kind: 'list',
          from: 'metric',
          show: ['label', 'segment', 'value', 'target'],
          filters: ['segment'],
        },
      },
      home: 'metrics',
      nav: ['metrics'],
      ui: {
        theme: { preset: 'workshop' },
        shell: { placement: 'top', width: 'wide', search: false, breadcrumbs: false },
      },
    }),
    readmeSummary: 'A lightweight embeddable portal starter configured for clean host integration.',
  },
};

export async function runNewStarterTemplate(template: StarterTemplateKind, rest: readonly string[]): Promise<number> {
  const bp = BLUEPRINTS[template];
  const name = (rest[0] ?? bp.defaultName).trim();
  const id = slug(name);
  if (!id || !/^[a-z]/.test(id)) {
    console.error('mistri: the name needs a letter to start an id from.');
    return 1;
  }
  const dir = resolve(rest[1] ?? id);
  if (existsSync(dir) && readdirSync(dir).length) {
    console.error(`mistri: ${shownPath(dir)} is not empty — new refuses to write over anything. Choose a new directory.`);
    return 1;
  }
  mkdirSync(dir, { recursive: true });
  const database = join(dir, `${id}.db`);
  const version = runtimeVersion();

  const files: Record<string, string> = {
    'app.json': `${JSON.stringify(bp.appJson(id, name), null, 2)}\n`,
    'mistri.json': `${JSON.stringify(
      {
        app: { dir: '.' },
        connections: [{ name: id, url: basename(database), writable: true, migrations: { dir: 'db/migrations' } }],
      },
      null,
      2,
    )}\n`,
    'db/schema.sql': bp.schema,
    [`db/migrations/${bp.migrationName}`]: bp.schema,
    'package.json': `${JSON.stringify(
      {
        name: id,
        private: true,
        type: 'module',
        scripts: {
          dev: 'mistri dev',
          check: 'mistri check',
          build: 'mistri build',
          ...formatScripts,
        },
        dependencies: { '@mistriwork/mistri': `^${version}` },
        devDependencies: {
          '@types/node': nodeTypesRange(),
          oxfmt: oxfmtRange(),
          typescript: typescriptRange(),
        },
      },
      null,
      2,
    )}\n`,
    '.oxfmtrc.json': oxfmtConfigText,
    'README.md': [
      `# ${name}`,
      '',
      bp.readmeSummary,
      '',
      '```sh',
      'npm install',
      'npm run check',
      'npm run dev',
      '```',
      '',
      ...agentReadme,
      '',
    ].join('\n'),
  };

  if (insideCheckout(dir)) {
    delete files['package.json'];
    delete files['.oxfmtrc.json'];
  }

  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }

  const [{ migrateUp }, { DEFAULT_HISTORY_TABLE }] = await Promise.all([
    import('@mistriwork/engine/server/migrate/runner.js'),
    import('@mistriwork/engine/server/migrate/history.js'),
  ]);
  const made = await migrateUp({ url: database, schemas: [], dir: join(dir, 'db', 'migrations'), table: DEFAULT_HISTORY_TABLE });
  if (made.failure || made.refused) throw new Error(made.failure?.message ?? made.refused);

  const db = new DatabaseSync(database);
  try {
    db.exec(bp.seed);
  } finally {
    db.close();
  }

  console.log(
    `mistri: wrote ${name} (${template} template) to ${shownPath(dir)} — ${Object.keys(files).sort().join(', ')} and ${basename(database)}.`,
  );
  console.log(`Next: cd ${shownPath(dir)} && npm install && npm run dev`);
  return 0;
}
