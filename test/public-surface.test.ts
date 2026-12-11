/**
 * The public surface against its checked-in inventory.
 *
 * test/fixtures/public-surface.json lists every public name (the DSL keys and
 * enum values, the package entry points and their exports, the CLI, the MCP
 * tools, the `check` codes); scripts/public-surface.mjs generates it. Any
 * difference fails, an addition too: the change is the regenerated file in
 * the same commit, so a review sees what moved. From 1.0.0 (package.json's
 * version) a public name is promised until the next major (docs/compatibility.md):
 * a removal, a rename or a demotion to preview fails with that said, and
 * `--write` refuses to regenerate it away without `--major`.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { field } from '../packages/mistri/src/server/commands.js';
import { previewFieldsUsed, previewKeysUsed } from '../packages/mistri/src/shared/preview.js';
import { breaks, diffSurface, dslSection, frozen, iconsSection, liveSurface, readInventory } from '../scripts/public-surface.mjs';

type Inventory = { sections: Record<string, Record<string, 'public' | 'preview'>> };
type Difference = Record<string, { added: string[]; removed: string[]; changed: string[] }>;

const message = (found: Difference) =>
  Object.entries(found)
    .map(([section, { added, removed, changed }]) =>
      [
        `${section}:`,
        ...added.slice(0, 15).map((name) => `  + ${name}`),
        ...removed.slice(0, 15).map((name) => `  - ${name}`),
        ...changed.slice(0, 15).map((name) => `  ~ ${name}`),
      ].join('\n'),
    )
    .join('\n');

describe('the public surface', () => {
  test('the live surface matches the inventory', async () => {
    const recorded = readInventory() as Inventory;
    const difference = diffSurface(recorded, await liveSurface()) as Difference;
    const broken = frozen() ? (breaks(difference, recorded) as Difference) : {};
    assert.deepEqual(
      broken,
      {},
      `A public name went or became preview, which 1.x promises it will not:\n${message(broken)}\n` +
        'Keep it working and deprecate it (packages/mistri/src/shared/deprecations.ts); it goes only in a major release (docs/compatibility.md).',
    );
    assert.deepEqual(
      difference,
      {},
      `The public surface changed:\n${message(difference)}\nRegenerate with: node scripts/public-surface.mjs --write`,
    );
  });

  test('the freeze starts at the first major version', () => {
    assert.equal(frozen('0.8.14'), false);
    assert.equal(frozen('1.0.0'), true);
    assert.equal(frozen('1.4.2'), true);
    assert.equal(frozen('2.0.0-rc.1'), true);
  });

  test('`check` names the Preview keys an App uses, nested ones too, from the same rules as the inventory', () => {
    assert.deepEqual(
      previewKeysUsed({
        ui: { pwa: true },
        uiKit: './kit.tsx',
        flags: { a: {} },
        audiences: { beta: { rollout: 10 } },
        experiments: { a: {} },
      }),
      [],
    );
    assert.deepEqual(
      previewKeysUsed({
        resources: { leads: { triggers: [] }, jobs: { triggers: ['t'] } },
        auth: { roles: { agent: { operations: ['analytics'] } } },
        features: [{ id: 'f', analytics: { collect: ['views'] } }],
      }),
      [],
    );
    /* A view names no kind in an App's config: its table makes it a list, its sections a dashboard. */
    assert.deepEqual(
      previewKeysUsed({
        views: {
          plan: { table: 'task', presentation: { kind: 'gantt', start: 'starts_on', end: 'ends_on', primary: 'name' } },
          deals: { table: 'deal', group: 'stage', presentation: { kind: 'calendar', span: 'week' } },
          home: { sections: [{ kind: 'metric', measure: 'count', figure: 'compact' }] },
        },
        resources: { deal: { display: { amount: { format: 'money', whole: true, round: true }, site: { format: 'url' } } } },
      }),
      [],
    );
    /* Every Preview rule is read off a path the inventory names; in 1.9.0 all App DSL keys are graduated to Stable,
       while any future Preview DSL key remains checked by the loop below. */
    const inv = readInventory() as Inventory;
    const marked = Object.entries(inv.sections.dsl).filter(([name, status]) => status === 'preview' && /^app: [a-z]/i.test(name));
    assert.equal(marked.length, 0);
    assert.equal(inv.sections.cli['command deploy'], 'preview');
    assert.equal(inv.sections.cli['command analytics'], 'public');
    assert.equal(inv.sections.cli['command suite'], 'public');
    assert.equal(inv.sections['package @mistriwork/mistri']?.['entry @mistriwork/mistri/agents'], 'public');
    assert.equal(inv.sections['package @mistriwork/acp']?.['entry @mistriwork/acp'], 'public');
    assert.equal(inv.sections['package @mistriwork/agent-ui']?.['entry @mistriwork/agent-ui'], 'public');
    assert.equal(inv.sections['package @mistriwork/cloudflare']?.['entry @mistriwork/cloudflare'], 'preview');
    for (const [name] of marked) {
      const path = name.slice(5).replace(/^features\[\]\./, '');
      if (/ = | mirrors |\*\]|\.kind$/.test(path) || path.endsWith('[]')) continue;
      const config = path
        .split('.')
        .reverse()
        .reduce<unknown>((inner, key) => {
          const tag = /^([^[]*)\[kind=([^\]]+)\]$/.exec(key);
          const array = /^([^[]*)\[\]$/.exec(key);
          if (tag) return { [tag[1]!.replace('*', 'x')]: { kind: tag[2], ...(typeof inner === 'object' ? inner : {}) } };
          return { [(array?.[1] ?? key).replace('*', 'x')]: array ? [inner] : inner };
        }, true);
      assert.ok(previewKeysUsed(config).length > 0, `${name} is Preview in the inventory, but check does not see it`);
    }
  });

  test('graduated command inputs and everyday DSL/CLI items are Stable in the inventory', () => {
    const input = {
      stars: field.number({ as: 'rating' }),
      note: field.text(),
      sign: field.group({ at: field.time(), plate: field.text({ as: 'scan' }), swatch: field.text({ as: 'color' }) }),
    };
    assert.deepEqual(previewFieldsUsed({ rate: { input }, none: { input: { n: field.number({ max: 5 }) } } }), []);
    assert.deepEqual(previewFieldsUsed(undefined), []);
    const inv = readInventory() as Inventory;
    const names = Object.keys(inv.sections.package).filter((name) => name.startsWith('./commands: field.'));
    assert.ok(names.includes('./commands: field.files') && names.includes('./commands: field.text'), 'the field kinds are inventoried');
    assert.equal(inv.sections.cli['command doctor'], 'public');
    assert.equal(inv.sections.cli['command policy'], 'public');
    assert.equal(inv.sections.cli['command diff'], 'public');
    assert.equal(inv.sections.cli['flag --reindex'], 'public');
    assert.equal(inv.sections.package['./testing: roundTrips'], 'public');
    assert.equal(inv.sections.package['./testing: replay'], 'public');
    assert.equal(inv.sections.package['./testing: TestReplay'], 'public');
    assert.equal(inv.sections.package['./commands: count'], 'public');
    assert.equal(inv.sections.package['./app: gantt'], 'public');
    assert.equal(inv.sections.package['./app: AppGanttList'], 'public');
    assert.equal(inv.sections.package['./page: Gantt'], 'public');
    assert.equal(inv.sections.package['export ./search'], 'public');
    assert.equal(inv.sections.package['./search: plugSearch'], 'public');
    assert.equal(inv.sections.package['export ./react/next'], 'public');
    assert.equal(inv.sections.package['export ./react/react-router'], 'public');
    assert.equal(inv.sections.package['export ./react/tanstack-router'], 'public');
    for (const pack of [
      '@mistriwork/search-sqlite',
      '@mistriwork/search-postgres',
      '@mistriwork/search-typesense',
      '@mistriwork/challenge-turnstile',
    ]) {
      assert.equal(inv.sections[`package ${pack}`]?.[`entry ${pack}`], 'public', `${pack} should be public`);
    }
    assert.deepEqual(
      previewKeysUsed({ ui: { pwa: true }, resources: { deal: { search: { connection: 'search', fields: ['name'] } } } }),
      [],
    );
  });

  test("an App's preview root keys say @preview where an editor shows them", () => {
    /* The root keys of AppConfig in the authored types, each with the doc comment above it. */
    const types = readFileSync(new URL('../packages/mistri/schema/app.d.ts', import.meta.url), 'utf8');
    const body = /^export interface AppConfig \{\n([\s\S]*?)^\}/m.exec(types)?.[1] ?? '';
    const tagged = new Map<string, boolean>();
    let doc = '';
    for (const line of body.split('\n')) {
      const key = /^ {2}([A-Za-z]+)\??:/.exec(line)?.[1];
      if (key) {
        tagged.set(key, /@preview\b/.test(doc));
        doc = '';
      } else if (/^ {2}\/\*\*/.test(line) || doc) doc = /^ {2}[a-z]/.test(line) ? '' : doc + line;
    }
    const dsl = (readInventory() as Inventory).sections.dsl;
    const roots = Object.entries(dsl).filter(([name]) => /^app: [A-Za-z]+$/.test(name));
    assert.ok(roots.length > 10 && tagged.size >= roots.length, 'AppConfig was read');
    for (const [name, status] of roots)
      assert.equal(
        tagged.get(name.slice(5)),
        status === 'preview',
        `${name} is ${status}: its doc comment in packages/mistri/schema/app.d.ts ${status === 'preview' ? 'says' : 'must not say'} @preview`,
      );
  });

  test('graduated Web Platform features and @mistriwork/ui are public with no preview warnings', () => {
    assert.deepEqual(
      previewKeysUsed({
        auth: { public: { read: ['items'], cache: '2 minutes' } },
        ui: {
          rewrites: { '/blog/*': '/posts/*' },
          redirects: { '/old': { to: '/new', status: 301 } },
        },
      }),
      [],
    );
    const recorded = readInventory() as Inventory;
    assert.equal(recorded.sections['package @mistriwork/ui']['entry @mistriwork/ui'], 'public');
    for (const key of [
      './page: defineLayout',
      './page: LayoutDefinition',
      './page: LayoutProps',
      './commands: defineRoute',
      './commands: defineWebhook',
      './commands: defineMiddleware',
    ]) {
      assert.equal(recorded.sections.package[key], 'public', `${key} must be public`);
    }
  });

  describe('what breaks the promise', () => {
    const recorded: Inventory = { sections: { dsl: { 'app: a': 'public', 'app: b': 'public', 'app: p': 'preview' } } };
    const live = (entries: Record<string, 'public' | 'preview'>) => ({ sections: { dsl: entries } });
    const differs = (entries: Record<string, 'public' | 'preview'>) => diffSurface(recorded, live(entries)) as Difference;
    const broken = (entries: Record<string, 'public' | 'preview'>) => breaks(differs(entries), recorded) as Difference;

    test('every difference needs the regenerated inventory, an addition too', () => {
      assert.deepEqual(differs({ 'app: a': 'public', 'app: b': 'public', 'app: p': 'preview', 'app: c': 'public' }).dsl.added, ['app: c']);
      assert.deepEqual(differs({ 'app: a': 'public', 'app: b': 'public' }).dsl.removed, ['app: p']);
      assert.deepEqual(differs({ 'app: a': 'public', 'app: b': 'public', 'app: p': 'public' }).dsl.changed, ['app: p']);
      assert.deepEqual(differs({ 'app: a': 'public', 'app: b': 'public', 'app: p': 'preview' }), {});
    });

    test('a public name removed, renamed or demoted breaks it; an addition and a preview name do not', () => {
      assert.deepEqual(broken({ 'app: a': 'public', 'app: b': 'public', 'app: p': 'preview', 'app: c': 'public' }), {}, 'an addition');
      assert.deepEqual(broken({ 'app: a': 'public', 'app: b': 'public' }), {}, 'a preview name may go');
      assert.deepEqual(broken({ 'app: a': 'public', 'app: b': 'public', 'app: p': 'public' }), {}, 'a preview name may graduate');
      assert.deepEqual(broken({ 'app: a': 'public', 'app: p': 'preview' }).dsl.removed, ['app: b'], 'a removal');
      assert.deepEqual(broken({ 'app: a': 'public', 'app: b2': 'public', 'app: p': 'preview' }).dsl.removed, ['app: b'], 'a rename');
      assert.deepEqual(broken({ 'app: a': 'public', 'app: b': 'preview', 'app: p': 'preview' }).dsl.changed, ['app: b'], 'a demotion');
    });

    /* One more kind of section came to take `empty`, so the seven kinds' keys were said once as `[kind=*]`: every
       kind still takes it, and the write refused it as twelve public names gone. */
    test('a per-kind key restated for every kind is kept, not removed', () => {
      const shared: Inventory = {
        sections: { dsl: { 'app: sections[][kind=rows].empty': 'public', 'app: sections[][kind=view].kind': 'public' } },
      };
      const after = { sections: { dsl: { 'app: sections[][kind=*].empty': 'public', 'app: sections[][kind=view].kind': 'public' } } };
      assert.deepEqual(breaks(diffSurface(shared, after), shared), {});
      const gone = { sections: { dsl: { 'app: sections[][kind=view].kind': 'public' } } };
      assert.deepEqual((breaks(diffSurface(shared, gone), shared) as Difference).dsl.removed, ['app: sections[][kind=rows].empty']);
    });
  });

  describe('the inventory is compact and still guards', () => {
    /* The schemas, one edit made: what the inventory would say if that edit shipped. */
    const edited = (edit: (app: Record<string, any>) => void) => {
      const app = JSON.parse(readFileSync(new URL('../packages/mistri/schema/app.schema.json', import.meta.url), 'utf8'));
      edit(app);
      return (name: string) =>
        name === 'app.schema.json' ? app : JSON.parse(readFileSync(new URL(`../packages/mistri/schema/${name}`, import.meta.url), 'utf8'));
    };
    const frozenAfter = (section: 'dsl' | 'icons', entries: object) => {
      const recorded = readInventory() as Inventory;
      const live = { sections: { ...recorded.sections, [section]: entries as Inventory['sections'][string] } };
      return breaks(diffSurface(recorded, live), recorded) as Difference;
    };

    test('an icon is listed once, and removing one breaks the freeze', () => {
      const recorded = readInventory() as Inventory;
      assert.ok(recorded.sections.icons['icon house']);
      // `motion = "house"` is a theme's pace and `rhythm = "house"` its spacing, not icons.
      assert.ok(
        !Object.keys(recorded.sections.dsl).some((name) => name.endsWith(' = "house"') && !/\.(?:motion|rhythm) = "house"$/.test(name)),
        'no icon key repeats the names',
      );
      const found = frozenAfter(
        'icons',
        iconsSection(
          edited((app) => {
            app.$defs.appIcon.enum = app.$defs.appIcon.enum.filter((icon: string) => icon !== 'house');
          }),
        ),
      );
      assert.deepEqual(found.icons?.removed, ['icon house']);
    });

    test('a feature slice is one rule per root key it mirrors, and removing a root key breaks the freeze', () => {
      const recorded = readInventory() as Inventory;
      assert.equal(recorded.sections.dsl['app: features[].views mirrors views'], 'public');
      assert.ok(!Object.keys(recorded.sections.dsl).some((name) => name.startsWith('app: features[].views.')));
      const found = frozenAfter(
        'dsl',
        dslSection(
          edited((app) => {
            delete app.properties.views;
          }),
        ),
      );
      assert.ok(found.dsl?.removed.includes('app: views'), 'the root key');
      assert.ok(found.dsl?.removed.includes('app: features[].views mirrors views'), 'the mirror rule, now listed in full');
    });

    test('a shape many keys take is listed once, so one rename is one failure', () => {
      const recorded = readInventory() as Inventory;
      const names = Object.keys(recorded.sections.dsl);
      assert.ok(recorded.sections.dsl['app: <component>.props'], 'the shape, under its own name');
      assert.ok(recorded.sections.dsl['app: resources.*.display.* = <component>'], 'the key that takes it says so');
      assert.ok(!names.some((name) => /\.component\.props/.test(name)), "no key repeats the shape's keys");
      assert.ok(!names.some((name) => /\.title\.(fallback|translations)$/.test(name)), 'a message is not spelled out at each key');
      const found = frozenAfter(
        'dsl',
        dslSection(
          edited((app) => {
            delete app.$defs.component.properties.props;
          }),
        ),
      );
      assert.ok(found.dsl?.removed.includes('app: <component>.props'), 'one rename, one entry');
      assert.ok(
        !found.dsl?.removed.some((name: string) => name.includes('.component.props')),
        'and not one per key that takes a component',
      );
    });

    test('the keys every kind of a section list shares are listed once', () => {
      const recorded = readInventory() as Inventory;
      const names = Object.keys(recorded.sections.dsl);
      assert.ok(recorded.sections.dsl['app: pages.*.sections[][kind=*].title']);
      assert.ok(recorded.sections.dsl['app: views.*[kind=dashboard].sections[][kind=*].width']);
      assert.ok(!names.some((name) => /sections\[\]\[kind=(fields|metric)\]\.title/.test(name)), 'not once per kind');
    });
  });
});
