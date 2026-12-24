/**
 * What each role meets only at runtime, said by `mistri check`.
 *
 * Every signed-in request is served a catalog cut to its roles' grants
 * (accessibleSchema), and what that catalog cannot draw is quietly left out
 * for them: a rollup over a column they cannot read is not served, so a list
 * showing it loses its presentation or is dropped; a page naming one is
 * dropped, and the record opens on the default anatomy; a record name naming
 * one is not said, and the record reads "(row)"; a command whose footprint
 * they cannot read loses its buttons and its form; a write grant whose
 * columns cannot make a row offers no New. Each is right at runtime — nothing
 * a role may not see is drawn — and each was a mistake the author found only
 * by signing in as the role. So the check reads the App once per role, over
 * the catalog that role is served, and names the role, the thing and the
 * column.
 *
 * What a role cannot be served is appRoleReach's; grants that do less than
 * they say are appRoleWarnings'. Only check reads these: the payload's
 * problems are judged over a reader's already-pruned catalog, where another
 * role's reach is not known.
 */
import { dirname, relative } from 'node:path';
import { appComputedRules } from '../../shared/appComputed.js';
import { appRollupRules, withRollups } from '../../shared/appRollups.js';
import {
  appCommandGrants,
  grantsByRole,
  logicalResource,
  resolveAppAccess,
  resolveViews,
  storedComputed,
  type AppDef,
} from '../../shared/app.js';
import { derivedSource } from '../../shared/formRules.js';
import { labelTemplateProblem } from '../../shared/appRecordLabels.js';
import { isFormView, isTenantApp } from '../../shared/appModel.js';
import { isRoom, servedView, servedViewKind } from '../../shared/appDestinations.js';
import { assertNever, humanName } from '@mistriwork/engine/shared/model.js';
import { ADMIN_ROLE } from '../../shared/accountAdministration.js';
import { isLabelTemplate, parseLabelTemplate } from '@mistriwork/engine/shared/recordLabel.js';
import { locateProblem } from '../../shared/appProvenance.js';
import { timelineMarkColumns, validatePage, type PageSection } from '@mistriwork/engine/shared/page.js';
import { ANYONE, parseQuery } from '@mistriwork/engine/shared/query.js';
import { unformedColumns } from '@mistriwork/engine/shared/form.js';
import { findTable, tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { tryResolvePath } from '@mistriwork/engine/shared/viewPaths.js';
import { callerMustRead, type BusinessCommandRegistry } from '../commands/businessCommands.js';
import { opensTo } from '../../shared/appViewRoles.js';
import { resolveHome } from '../../shared/appHome.js';
import { accessibleSchema } from './appAccess.js';
import { fieldAccessibleApp, fieldAccessiblePage, readablePage, readableSection } from './appFieldProjection.js';
import type { LoadedApp } from './apps.js';

/** A role and the catalog it is served: its tables, their columns, the rollups that resolve in them. */
interface RoleView {
  role: string;
  /** Before rollups: what appRollupRules judges a role's rollups against. */
  plain: DatabaseSchema;
  served: DatabaseSchema;
  reads: ReadonlySet<string>;
}

function roleViews(app: AppDef, schema: DatabaseSchema): RoleView[] {
  if (!grantsByRole(app)) return [];
  return Object.keys(app.auth?.roles ?? {}).flatMap((role) => {
    try {
      const access = resolveAppAccess(app, schema, [role]);
      const plain = accessibleSchema(schema, access);
      return [{ role, plain, served: withRollups(app, plain), reads: access.readable }];
    } catch {
      return []; // An invalid grant is refused on its own, with its own reason.
    }
  });
}

/** The signed-out visitor's view: what `auth.public` names, within the ceilings. */
function visitorView(app: AppDef, schema: DatabaseSchema): RoleView | undefined {
  if (!app.auth?.public) return undefined;
  try {
    const access = resolveAppAccess(app, schema, [], 'public');
    const plain = accessibleSchema(schema, access);
    return { role: 'public', plain, served: withRollups(app, plain), reads: access.readable };
  } catch {
    return undefined; // An invalid grant is refused on its own, with its own reason.
  }
}

/**
 * A headline's second figure or line on a derived column (a rollup, a computed column) a grant leaves out.
 * The headline goes without it, as it goes without an earlier figure, and a base column the grant leaves out
 * is usually meant; but a `read` list is the whole of what a reader reads, derived columns included, so one
 * missing from it is more often forgotten: the rent a square foot beside a rent and an area the reader reads.
 */
function headlineGaps(
  whole: DatabaseSchema,
  view: RoleView,
  base: string,
  sections: readonly PageSection[],
): { part: 'second figure' | 'second line'; missing: string }[] {
  return sections.flatMap((section) => {
    if (section.kind !== 'fields' || section.presentation !== 'headline') return [];
    return (
      [
        ['second figure', section.subfigure],
        ['second line', section.subtitle],
      ] as const
    ).flatMap(([part, path]) => {
      const there = path ? tryResolvePath(whole, base, path).resolved : undefined;
      const missing = path && there && (there.rollup || there.computed) ? unreadable(whole, view, base, path) : undefined;
      return missing ? [{ part, missing }] : [];
    });
  });
}

/**
 * The roles only a client or a job holds: declared `service: true`, or named
 * by the API's `roles` or a jobs module's principal and by nothing a person
 * signs in through (the default role, a home rule, a claim rule). No one
 * opens a list or a page under them, so what those would not draw for them
 * is no finding.
 */
function serviceRoles(app: AppDef, jobRoles: ReadonlySet<string>): Set<string> {
  const declared = Object.entries(app.auth?.roles ?? {}).flatMap(([role, grant]) => (grant.service ? [role] : []));
  const held = new Set<string>([...(app.api?.roles ?? []), ...jobRoles, ...declared]);
  const person = new Set<string>([
    ...(app.auth?.defaultRole ? [app.auth.defaultRole] : []),
    ...app.home.flatMap((rule) => rule.roles ?? []),
  ]);
  for (const [role, grant] of Object.entries(app.auth?.roles ?? {})) if (grant.claims !== undefined) person.add(role);
  return new Set([...held].filter((role) => !person.has(role)));
}

/** What a role cannot read on the way along `path` from `base`: a table, a column, or a rollup it is not served. */
function unreadable(whole: DatabaseSchema, view: RoleView, base: string, path: string): string | undefined {
  const segments = path.split('.');
  for (let length = 1; length <= segments.length; length++) {
    const prefix = segments.slice(0, length).join('.');
    const there = tryResolvePath(whole, base, prefix).resolved;
    if (!there) return undefined; // Not the App's to draw at all: validation names it.
    if (!view.reads.has(there.table.id)) return `"${there.table.id}"`;
    if (tryResolvePath(view.served, base, prefix).resolved) continue;
    return there.rollup ? `the rollup "${there.table.id}.${there.column.name}"` : `"${there.table.id}.${there.column.name}"`;
  }
  return undefined;
}

/** The roles, as a sentence names them: role "a", roles "a" and "b". */
const whose = (roles: readonly string[]) =>
  roles.length === 1
    ? `role "${roles[0]}"`
    : `roles ${roles
        .slice(0, -1)
        .map((role) => `"${role}"`)
        .join(', ')} and "${roles[roles.length - 1]}"`;

/** The sentence that gives the roles what they lack: a table to read, or a column within one. */
function grantFix(roles: readonly string[], what: string): string {
  if (what.startsWith('the rollup')) return 'Give the role what that rollup reads (said with the rollup)';
  const [table, column] = what.slice(1, -1).split(/\.(?=[^.]+$)/);
  const where = column === undefined ? 'read' : `fields.${table}.read`;
  return `Add "${column ?? table}" to ${roles.length === 1 ? `roles.${roles[0]}.${where}` : `${where} in each role's grant`}`;
}

/** Every column a filter in the query language names, as written: judged against the table it runs over. */
function queryColumns(schema: DatabaseSchema, table: string, query: string | undefined): string[] {
  if (!query) return [];
  // `me` as anyone's: a condition about the reader still names the columns it reads.
  const parsed = parseQuery(`${table} ${query}`, { schema, me: ANYONE });
  return parsed.query
    ? parsed.query.filter.groups.flat().flatMap((condition) => [condition.column, ...(condition.other ? [condition.other] : [])])
    : [];
}

/** The paths one page section reads, each from the table it reads it on. Every kind has its case: a kind
    without one would name nothing for a role that cannot read it. Exported for its test. */
export function sectionReads(schema: DatabaseSchema, base: string, section: PageSection): Array<{ from: string; path: string }> {
  const on = (from: string, paths: ReadonlyArray<string | undefined>) => paths.flatMap((path) => (path ? [{ from, path }] : []));
  // A breakdown's `by` may lead with its bucket ("month funded_on"): the path is its last word.
  const lastWord = (text: string | undefined) => text?.trim().split(/\s+/).pop();
  switch (section.kind) {
    case 'fields':
      return on(base, [
        ...(section.paths ?? []),
        section.status,
        section.subfigure,
        section.subtitle,
        section.was,
        ...queryColumns(schema, base, section.when),
      ]);
    case 'custom':
      return on(base, section.record ?? []);
    case 'list':
      return on(section.from, [
        section.path,
        ...(section.columns ?? []),
        ...(section.orderBy ?? []).map((order) => order.column),
        ...queryColumns(schema, section.from, section.filter),
      ]);
    case 'metric':
      return on(section.from, [section.path, section.column, ...queryColumns(schema, section.from, section.filter)]);
    case 'breakdown':
    case 'chart':
      return on(section.from, [section.path, section.column, lastWord(section.by), ...queryColumns(schema, section.from, section.filter)]);
    case 'timeline':
      return section.streams.flatMap((stream) =>
        on(stream.from, [
          stream.path,
          stream.at,
          stream.text,
          stream.badge,
          stream.by,
          ...timelineMarkColumns(section, stream, findTable(schema, stream.from)),
          ...queryColumns(schema, stream.from, stream.filter),
        ]),
      );
    /* A note reads nothing of its own; a history and flow runs are the record's own, read by their own routes;
       a diagram's steps are read as the reader's rows. */
    case 'note':
    case 'history':
    case 'flows':
    case 'diagram':
      return [];
    default:
      return assertNever(section, 'page section kind');
  }
}

const CODE = 'role-cannot-read';

/** Every word in a view that could be a column or a path: its show, its presentation's fields, its sort and filters, its tabs' queries. */
function mentioned(view: unknown): string[] {
  const words = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === 'string') for (const word of value.match(/[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*/g) ?? []) words.add(word);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object')
      for (const [key, inner] of Object.entries(value)) if (!['label', 'title', 'empty', 'icon', 'description'].includes(key)) walk(inner);
  };
  walk(view);
  return [...words];
}

/** One thing some roles cannot be served, said once for all of them. */
interface Finding {
  file: string;
  head: string;
  missing: string;
  roles: string[];
  tail: (roles: string[]) => string;
}

/**
 * What some role cannot be served because it names a table or a column that
 * role's grants leave out. A record name is a problem: its records read
 * "(row)" for that role, and a name of the columns every role reads is always
 * there to write. A list or a page is a warning: the role is served less —
 * the list without its presentation or not at all, the default page — which
 * is sometimes the point (a credit file whose bureau only the deciders read,
 * a moderators' room), and there is no other way yet to make a room one
 * role's and not another's. A rollup is said where it is shown, with the
 * column under it that the role cannot read.
 */
export function appRoleReach(
  loaded: LoadedApp,
  schema: DatabaseSchema,
  jobRoles: ReadonlySet<string> = new Set(),
): { problems: string[]; warnings: string[] } {
  const app = loaded.app;
  const service = serviceRoles(app, jobRoles);
  const views = roleViews(app, schema).filter((view) => !service.has(view.role));
  if (!views.length && !app.auth?.public) return { problems: [], warnings: [] };
  const home = loaded.dir ?? dirname(loaded.path);
  const manifest = relative(home, loaded.path) || loaded.path;
  const whole = withRollups(app, schema);
  const fullRules = appRollupRules(app, schema).rules;
  const exact = (name: string) => schema.tables.find((table) => table.id === name) ?? tableNamed(schema, name);
  const problems = new Map<string, Finding>();
  const warnings = new Map<string, Finding>();
  const note = (into: Map<string, Finding>, finding: Omit<Finding, 'roles'>, role: string) => {
    const key = `${finding.file}\n${finding.head}\n${finding.missing}`;
    const held = into.get(key);
    if (held) held.roles.push(role);
    else into.set(key, { ...finding, roles: [role] });
  };

  for (const view of views) {
    const { role } = view;
    /* Rollups this role is not served, and why: named with a list or a page that shows one. */
    const served = appRollupRules(app, view.plain).rules;
    const rollupWhy = new Map<string, string>();
    for (const [name, resource] of Object.entries(app.resources ?? {})) {
      const table = exact(name);
      if (!table || !resource.rollups || !view.reads.has(table.id)) continue;
      for (const [key, rollup] of Object.entries(resource.rollups)) {
        if (!fullRules.get(table.id)?.[key] || served.get(table.id)?.[key]) continue;
        const child = exact(rollup.from)!;
        /* The reference it counts through: the one it names, or the one it found. */
        const via = fullRules.get(table.id)![key].via;
        const through = rollup.whose ? [rollup.whose] : via.slice(via.lastIndexOf('.') + 1).split('+');
        // A computed column it sums is read through the columns under it.
        const reads = [
          ...through,
          ...(rollup.fn !== 'count' && rollup.column
            ? ((fullRules.get(table.id)![key].expression ?? fullRules.get(table.id)![key].of?.expression)?.reads ?? [rollup.column])
            : []),
          ...(fullRules.get(table.id)![key].by === undefined ? [] : [fullRules.get(table.id)![key].by!]),
          ...queryColumns(schema, child.id, rollup.query),
        ];
        rollupWhy.set(
          `${table.id}.${key}`,
          !view.reads.has(child.id)
            ? `"${child.id}"`
            : (reads.map((path) => unreadable(whole, view, child.id, path)).find(Boolean) ?? `a column of "${child.id}"`),
        );
      }
    }
    /* What a rollup stands for in a sentence and in its fix: the column under it. */
    const explain = (missing: string) => {
      const rollup = /^the rollup "(.+)"$/.exec(missing)?.[1];
      const under = rollup ? rollupWhy.get(rollup) : undefined;
      return { said: under ? `${missing}, which reads ${under}` : missing, fix: under ?? missing };
    };
    /* Lists: one over a table this role reads that its catalog cannot draw,
       or draws without its presentation — as a request projects the App. */
    const projected = fieldAccessibleApp(app, view.served);
    const drawn = resolveViews(projected, view.served);
    const meTable = app.auth?.me?.from ? exact(app.auth.me.from) : undefined;
    const wholeTableSegments = (tableId: string): Record<string, string> => {
      const fromCatalog = whole.tables.find((t) => t.id === tableId)?.segments ?? {};
      const fromApp: Record<string, string> = {};
      const declared = app.resources?.[tableId]?.segments ?? {};
      for (const [k, v] of Object.entries(declared)) {
        const q =
          typeof v === 'string' ? v : typeof v === 'object' && v && 'query' in v && typeof v.query === 'string' ? v.query : undefined;
        if (q) fromApp[k] = q;
      }
      return { ...fromApp, ...fromCatalog };
    };
    const servedTableSegments = (tableId: string) => view.served.tables.find((t) => t.id === tableId)?.segments ?? {};
    const referencesTable = (table: DatabaseSchema['tables'][number], colName: string, targetId: string): boolean => {
      const col = table.columns.find((c) => c.name === colName);
      if (col?.references?.table === targetId) return true;
      return Boolean(
        schema.foreignKeys?.some(
          (fk) => fk.from.table === table.id && fk.from.columns.length === 1 && fk.from.columns[0] === colName && fk.to.table === targetId,
        ),
      );
    };
    const segmentWhy = (tableId: string, segName: string, segQuery: string): string => {
      const fromCols = queryColumns(whole, tableId, segQuery)
        .map((path) => unreadable(whole, view, tableId, path))
        .find(Boolean);
      if (fromCols) return `the segment "${tableId}.${segName}", which reads ${fromCols}`;
      if (meTable && !view.reads.has(meTable.id) && /\bme\b/.test(segQuery))
        return `the segment "${tableId}.${segName}", which reads "${meTable.id}" (for "me")`;
      return `the segment "${tableId}.${segName}"`;
    };
    const roleHomeView = resolveHome(app, { signedIn: true, roles: [role] });
    const homeForRole = (key: string) => roleHomeView === key;
    for (const [key, raw] of Object.entries(app.views)) {
      // A view that names its roles is not this role's to be served less of, unless a home rule explicitly points this role at it.
      if (!('table' in raw) || 'command' in raw) continue;
      const isHomeForRole = homeForRole(key);
      const table = exact((raw as { table: string }).table);
      if (!opensTo(raw, [role], app.auth)) {
        if (isHomeForRole)
          note(
            warnings,
            {
              file: manifest,
              head: locateProblem(loaded.origins, `home view "${key}" [${CODE}]`),
              missing: `the view (its "roles" exclude ${whose([role])})`,
              tail: (roles) =>
                `so ${roles.length === 1 ? 'that role lands' : 'they land'} on an empty fallback instead of its home view. ` +
                `Open "${key}" to ${roles.length === 1 ? 'that role' : 'them'}, or point its home rule at a view it can open.`,
            },
            role,
          );
        continue;
      }
      if (!table) continue;
      if (!view.reads.has(table.id)) {
        if (isHomeForRole)
          note(
            warnings,
            {
              file: manifest,
              head: locateProblem(loaded.origins, `home view "${key}" [${CODE}]: it reads`),
              missing: `"${table.id}"`,
              tail: (roles) =>
                `so ${roles.length === 1 ? 'that role lands' : 'they land'} on an empty fallback instead of its home view. ` +
                `${grantFix(roles, `"${table.id}"`)}, or point its home rule at a view it can open.`,
            },
            role,
          );
        continue;
      }
      const mine = drawn[key] as { error?: string; errors?: string[] } | undefined;
      if (!mine) continue;
      const dropped = Boolean(mine.error || mine.errors?.length);
      const plain =
        !dropped &&
        (raw as { presentation?: unknown }).presentation !== undefined &&
        (projected.views[key] as { presentation?: unknown }).presentation === undefined;
      const words = mentioned(raw);
      const allSegs = wholeTableSegments(table.id);
      const keptSegs = servedTableSegments(table.id);
      /* At runtime `meOperand` resolves `col = me` against `col.references.table === auth.me.from`: when a role
         cannot read `auth.me.from`, `accessibleSchema` strips the FK and a non-text FK column fails at runtime even
         though static `parseViewQuery(..., { me: ANYONE })` short-circuits before checking the FK. Optional tabs are
         omitted cleanly by `fieldAccessibleApp`, so only a standing `view.query` blocks the view itself. */
      const meSegmentRefusal = (): { seg?: string } | undefined => {
        if (!meTable || view.reads.has(meTable.id)) return undefined;
        const standing = typeof (raw as { query?: unknown }).query === 'string' ? (raw as { query: string }).query : undefined;
        if (!standing) return undefined;
        const usesMeRef = (q: string): boolean => {
          if (!/\bme\b/.test(q)) return false;
          const cols = new Set(queryColumns(whole, table.id, q));
          for (const m of q.matchAll(/\b([A-Za-z_]\w*)\s*(?:=|!=)\s*me\b|\b([A-Za-z_]\w*)\s+(?:not\s+)?in\s*\([^)]*\bme\b/gi)) {
            const col = m[1] ?? m[2];
            if (col) cols.add(col);
          }
          return [...cols].some((colName) => referencesTable(table, colName, meTable.id));
        };
        const tokens = standing.match(/\b[A-Za-z_]\w*\b/g) ?? [];
        for (const word of tokens) {
          if (Object.hasOwn(allSegs, word) && usesMeRef(allSegs[word]!)) return { seg: word };
        }
        if (usesMeRef(standing)) return {};
        return undefined;
      };
      const meBlocked = meSegmentRefusal();
      if (!dropped && !plain && !meBlocked) continue;
      const emit = (missing: string, fixTarget: string | undefined, refusedAtRuntime: boolean) => {
        const explained = explain(missing);
        const said = explained.said;
        const fix = fixTarget ? explain(fixTarget).fix : explained.fix;
        const kindWord = isHomeForRole ? 'home view' : 'view';
        note(
          warnings,
          {
            file: manifest,
            head: locateProblem(loaded.origins, `${kindWord} "${key}" [${CODE}]: ${refusedAtRuntime ? 'it' : 'its presentation'} names`),
            missing: said,
            tail: (roles) =>
              `so ${refusedAtRuntime ? `the view is not served to ${roles.length === 1 ? 'that role' : 'them'}${isHomeForRole ? ' (landing on an empty fallback instead of its home view)' : ''}` : `the view is drawn as a plain grid for ${roles.length === 1 ? 'that role' : 'them'}`}. ` +
              `${fixTarget || !missing.startsWith('the segment') ? grantFix(roles, fix) : 'Give the role what that segment reads'}, or leave it out of the view.`,
          },
          role,
        );
      };
      let emitted = false;
      const columnMissing = words.map((path) => unreadable(whole, view, table.id, path)).find(Boolean);
      if (columnMissing) {
        emit(columnMissing, columnMissing, dropped || Boolean(meBlocked));
        emitted = true;
      }
      if (meBlocked) {
        const segMissing = meBlocked.seg
          ? `the segment "${table.id}.${meBlocked.seg}", which reads "${meTable!.id}" (for "me")`
          : `"${meTable!.id}" (for "me")`;
        if (segMissing !== columnMissing) {
          emit(segMissing, `"${meTable!.id}"`, true);
          emitted = true;
        }
      }
      if (!emitted) {
        const droppedSeg = words.find((word) => Object.hasOwn(allSegs, word) && !Object.hasOwn(keptSegs, word));
        if (droppedSeg) {
          const segQuery = allSegs[droppedSeg] ?? '';
          const segMissing = segmentWhy(table.id, droppedSeg, segQuery);
          const colFix = queryColumns(whole, table.id, segQuery)
            .map((path) => unreadable(whole, view, table.id, path))
            .find(Boolean);
          const fixTarget = colFix ?? (meTable && !view.reads.has(meTable.id) && /\bme\b/.test(segQuery) ? `"${meTable.id}"` : undefined);
          emit(segMissing, fixTarget, dropped);
        } else if (meTable && !view.reads.has(meTable.id) && words.includes('me')) {
          emit(`"${meTable.id}" (for "me")`, `"${meTable.id}"`, dropped);
        }
      }
    }
    /* Dashboards and free-form pages: one that opens to this role by `roles`, yet cannot be drawn for it because a
       section names a table/column the role cannot read or a free-form page requires a read it lacks. (Ungranted
       commands in `page.commands` simply omit their buttons at runtime and do NOT refuse the page.) */
    for (const [key, raw] of Object.entries(app.views)) {
      if (!('sections' in raw)) continue;
      const isHomeForRole = homeForRole(key);
      if (!opensTo(raw, [role], app.auth)) {
        if (isHomeForRole && !raw.page?.public) {
          const kindWord = raw.page ? 'home page' : 'home dashboard';
          note(
            warnings,
            {
              file: manifest,
              head: locateProblem(loaded.origins, `${kindWord} "${key}" [${CODE}]: its "roles" gate excludes`),
              missing: `"${role}"`,
              tail: (roles) =>
                `so ${roles.length === 1 ? 'that role lands' : 'those roles land'} on an empty fallback instead of its home view. ` +
                `Add ${roles.map((r) => `"${r}"`).join(', ')} to "${key}.roles", or give ${roles.length === 1 ? 'that role' : 'them'} a home rule of its own.`,
            },
            role,
          );
        }
        continue;
      }
      if (raw.page?.public) continue;
      const kindWord = isHomeForRole ? `home ${raw.page ? 'page' : 'dashboard'}` : raw.page ? 'page' : 'dashboard';
      if (raw.page) {
        const missingTable = raw.page.reads
          .map((name) => exact(name)?.id ?? name)
          .find((tableId) => exact(tableId) && !view.reads.has(tableId));
        if (missingTable) {
          note(
            warnings,
            {
              file: manifest,
              head: locateProblem(loaded.origins, `${kindWord} "${key}" [${CODE}]: it reads`),
              missing: `"${missingTable}"`,
              tail: (roles) =>
                `so the page is refused to ${roles.length === 1 ? 'that role' : 'them'}${isHomeForRole ? ' as its home page' : ''}. ` +
                `${grantFix(roles, `"${missingTable}"`)}, gate "${key}" with "roles"${isHomeForRole ? ' and give each other role a home rule' : ''}, or move "${missingTable}" to optionalReads.`,
            },
            role,
          );
          continue;
        }
      }
      const mine = drawn[key] as { error?: string } | undefined;
      if (!mine?.error) continue;
      const allSections = [...raw.sections, ...(raw.aside ?? [])];
      let missing: string | undefined;
      for (const section of allSections) {
        const tableName =
          'table' in section && typeof section.table === 'string'
            ? section.table
            : 'from' in section && typeof section.from === 'string'
              ? section.from
              : undefined;
        if (tableName) {
          const table = exact(tableName);
          if (table && !view.reads.has(table.id)) {
            missing = `"${table.id}"`;
            break;
          }
          if (table) {
            missing = mentioned(section)
              .map((path) => unreadable(whole, view, table.id, path))
              .find(Boolean);
            if (missing) break;
          }
        }
        if ('tables' in section && Array.isArray(section.tables)) {
          const blindTable = section.tables.map((t) => exact(t)).find((t) => t && !view.reads.has(t.id));
          if (blindTable) {
            missing = `"${blindTable.id}"`;
            break;
          }
        }
      }
      if (!missing) continue;
      const { said, fix } = explain(missing);
      note(
        warnings,
        {
          file: manifest,
          head: locateProblem(loaded.origins, `${kindWord} "${key}" [${CODE}]: it names`),
          missing: said,
          tail: (roles) =>
            `so the ${raw.page ? 'page' : 'dashboard'} is not served to ${roles.length === 1 ? 'that role' : 'them'}${isHomeForRole ? ' as its home page' : ''}. ` +
            `${grantFix(roles, fix)}, gate "${key}" with "roles"${isHomeForRole ? ' and give each other role a home rule' : ''}, or leave that section out.`,
        },
        role,
      );
    }
    // Record names: a template or path this role cannot resolve reads "(row)".
    for (const [name, resource] of Object.entries(app.resources ?? {})) {
      const label = resource.recordLabel;
      const table = exact(name);
      if (typeof label !== 'string' || !table || !view.reads.has(table.id)) continue;
      const fine = (catalog: DatabaseSchema) => {
        const meta = catalog.tables.find((candidate) => candidate.id === table.id);
        return (
          Boolean(meta) &&
          (isLabelTemplate(label)
            ? !labelTemplateProblem(catalog, meta!, label)
            : Boolean(tryResolvePath(catalog, table.id, label).resolved))
        );
      };
      if (!fine(whole) || fine(view.served)) continue;
      const parsed = isLabelTemplate(label) ? parseLabelTemplate(label) : { paths: [label] };
      const paths = 'paths' in parsed ? parsed.paths : [];
      const missing = paths.map((path) => unreadable(whole, view, table.id, path)).find(Boolean) ?? 'one of its columns';
      note(
        problems,
        {
          file: manifest,
          head: locateProblem(loaded.origins, `resources "${name}", recordLabel [${CODE}]`),
          missing,
          tail: (roles) =>
            `so its records have no name there and read "(row)". ${grantFix(roles, missing)}, or name the record by columns every role reads.`,
        },
        role,
      );
    }
    // Pages: one the whole catalog draws and this role's drops for the default anatomy.
    for (const page of loaded.pages) {
      if (!opensTo(page, [role], app.auth)) continue;
      const checked = validatePage(whole, page);
      if (checked.error) continue; // Validation names it for everyone.
      const base = tableNamed(view.served, checked.base);
      if (!base) continue;
      const feature = loaded.origins?.pages[page.id];
      const file = relative(home, loaded.sources[page.id] ?? loaded.path) || loaded.path;
      for (const { part, missing } of headlineGaps(whole, view, base.id, checked.sections)) {
        const { said, fix } = explain(missing);
        note(
          warnings,
          {
            file,
            head: `${feature ? `features "${feature}", ` : ''}page "${page.name}" [${CODE}]: its headline's ${part} names`,
            missing: said,
            tail: (roles) =>
              `so the headline goes without it for ${roles.length === 1 ? 'that role' : 'them'}. ` +
              `${grantFix(roles, fix)}, or leave it out of the headline.`,
          },
          role,
        );
      }
      if (fieldAccessiblePage(view.served, page)) continue;
      // Left out for this role, section by section (readablePage), or the whole page when nothing of it reads.
      const kept = readablePage(view.served, page);
      /* A related list the role reads but does not write into is drawn without its New, which is what a create
         for some roles means: no finding. Nor is a headline whose earlier figure the role does not read. A fields
         section drawn without some of its fields is a finding, as one left out is. */
      const leavesOut = (section: (typeof checked.sections)[number]) => {
        const drawn = readableSection(view.served, page, section);
        return !drawn || (drawn.kind === 'fields' && section.kind === 'fields' && drawn.paths?.length !== section.paths?.length);
      };
      if (kept && !checked.sections.some(leavesOut)) continue;
      const culprits = checked.sections.flatMap((section) => {
        if (!leavesOut(section)) return [];
        const found = sectionReads(schema, base.id, section)
          .map(({ from, path }) => {
            const fromId = exact(from)?.id ?? from;
            return !view.reads.has(fromId) ? `"${fromId}"` : unreadable(whole, view, fromId, path);
          })
          .find(Boolean);
        const title = (section as { title?: string }).title;
        const where =
          section.kind === 'fields' && section.presentation === 'header'
            ? 'its header'
            : title
              ? `its section "${title}"`
              : `a ${section.kind} section`;
        return [{ where, what: found }];
      });
      const first = culprits.find((culprit) => culprit.what) ?? culprits[0];
      const { said: missing, fix } = explain(first?.what ?? 'something');
      note(
        warnings,
        {
          file,
          head: `${feature ? `features "${feature}", ` : ''}page "${page.name}" [${CODE}]: ${first ? first.where : 'it'} names`,
          missing,
          tail: (roles) =>
            (kept
              ? `so the page leaves it out for ${roles.length === 1 ? 'that role' : 'them'}. `
              : `so ${roles.length === 1 ? 'that role opens' : 'they open'} its records on the default page instead. `) +
            `${first?.what ? grantFix(roles, fix) : 'Give the role what it names'}, or leave it out of the page.`,
        },
        role,
      );
    }
  }
  /* The signed-out visitor is served what `auth.public` names, so a headline it reads is judged against that
     grant too: the asking rent on a listing without the rent a square foot beside it. */
  const visitor = visitorView(app, schema);
  const visitorWarnings: string[] = [];
  if (visitor)
    for (const page of loaded.pages) {
      const checked = validatePage(whole, page);
      if (checked.error) continue;
      const base = tableNamed(visitor.served, checked.base);
      if (!base) continue;
      const feature = loaded.origins?.pages[page.id];
      const file = relative(home, loaded.sources[page.id] ?? loaded.path) || loaded.path;
      for (const { part, missing } of headlineGaps(whole, visitor, base.id, checked.sections)) {
        const [table, column] = missing.slice(1, -1).split(/\.(?=[^.]+$)/);
        const fix = missing.startsWith('the rollup')
          ? 'Give the public grant what that rollup reads'
          : column === undefined
            ? `Add "${table}" to auth.public.read`
            : `Add "${column}" to auth.public.fields.${table}.read`;
        visitorWarnings.push(
          `${file}: ${feature ? `features "${feature}", ` : ''}page "${page.name}" [${CODE}]: its headline's ${part} names ${missing}, ` +
            `which the public grant cannot read, so the headline goes without it for a signed-out visitor. ${fix}, or leave it out of the headline.`,
        );
      }
    }
  const say = (finding: Finding) =>
    finding.head.endsWith(' names') || finding.head.endsWith(' reads')
      ? `${finding.file}: ${finding.head} ${finding.missing}, which ${whose(finding.roles)} cannot read, ${finding.tail(finding.roles)}`
      : finding.head.endsWith(' requires')
        ? `${finding.file}: ${finding.head} ${finding.missing}, which ${whose(finding.roles)} ${finding.roles.length === 1 ? 'is' : 'are'} not granted, ${finding.tail(finding.roles)}`
        : `${finding.file}: ${finding.head}: ${whose(finding.roles)} cannot read ${finding.missing}, ${finding.tail(finding.roles)}`;
  return { problems: [...problems.values()].map(say), warnings: [...[...warnings.values()].map(say), ...visitorWarnings] };
}

/* Where the App plainly means rows to be made by hand: a New form it dresses,
   a quick add over the table, or a related list's create into it. A write
   grant with none of these is often an edit-only grant on purpose (a
   borrower's own profile), and New is simply not offered for it. */
function asksForNew(loaded: LoadedApp, schema: DatabaseSchema, tableId: string): boolean {
  const app = loaded.app;
  const is = (name: string | undefined) =>
    name !== undefined && (schema.tables.find((table) => table.id === name) ?? tableNamed(schema, name))?.id === tableId;
  if (Object.entries(app.resources ?? {}).some(([name, resource]) => is(name) && resource.form)) return true;
  if (
    Object.values(app.views).some(
      (view) => 'table' in view && (view as { quickAdd?: unknown }).quickAdd && is((view as { table: string }).table),
    )
  )
    return true;
  return loaded.pages.some((page) => page.sections.some((section) => section.kind === 'list' && section.create && is(section.from)));
}

/**
 * Grants that do less than they say: a command granted to a role that cannot
 * read its footprint (its buttons and form are never offered to that role),
 * a write grant whose columns cannot make a row (New is never offered).
 */
export function appRoleWarnings(loaded: LoadedApp, schema: DatabaseSchema, commands?: BusinessCommandRegistry): string[] {
  const app = loaded.app;
  if (!grantsByRole(app)) return [];
  const manifest = relative(loaded.dir ?? dirname(loaded.path), loaded.path) || loaded.path;
  const say = (text: string) => `${manifest}: ${locateProblem(loaded.origins, text)}`;
  const warnings: string[] = [];
  const roles = Object.keys(app.auth?.roles ?? {});
  /* Every role of an App that signs people in is named to people: on the
     accounts screen, a suite's grants, a tenant's members and invitations.
     Without a label they read its id made words, which is rarely what the
     business calls it. Words only, so a warning. */
  for (const role of roles) {
    if (app.auth?.roles?.[role]?.label !== undefined) continue;
    warnings.push(
      say(
        `role "${role}" [role-label]: it has no "label", so the screens that name it to people say "${humanName(role)}". ` +
          `Give it the name people know it by: roles.${role}.label.`,
      ),
    );
  }
  /* The account a first start makes (MISTRI_AUTH_ADMIN_EMAIL) holds `admin`, and `admin` reads and writes what its
     entry here grants: none, and the App's owner signs in to an App with nothing in it. A tenant App's members are
     its own administration's. */
  if (!isTenantApp(app) && !roles.includes(ADMIN_ROLE))
    warnings.push(
      say(
        `role "${ADMIN_ROLE}" [admin-grants-nothing]: auth.roles declares no "${ADMIN_ROLE}", the role the first account ` +
          `(MISTRI_AUTH_ADMIN_EMAIL) and every administrator holds, so it signs in to an App that shows it nothing. ` +
          `Grant it what an administrator reads and writes: roles.${ADMIN_ROLE}, for example { read: true, write: true }.`,
      ),
    );
  for (const role of roles) {
    let access: ReturnType<typeof resolveAppAccess>;
    try {
      access = resolveAppAccess(app, schema, [role]);
    } catch {
      continue;
    }
    for (const id of appCommandGrants(app, [role])) {
      const command = commands?.[id];
      if (!command) continue;
      const blind = callerMustRead(command)
        .map((local) => logicalResource(app, command.source, local))
        .filter((table) => !access.readable.has(table));
      if (!blind.length) continue;
      warnings.push(
        say(
          `role "${role}" [command-unreadable]: it is granted command "${id}", which reads ${blind.map((table) => `"${table}"`).join(', ')}; ` +
            `the role does not read ${blind.length === 1 ? 'it' : 'them'}, so the command's actions and form are never offered to it. ` +
            `Add ${blind.length === 1 ? 'it' : 'them'} to roles.${role}.read, or take the command from the role.`,
        ),
      );
    }
    /* A column the role writes that references a table it does not read:
       every write that sets it is refused (a write may point a row only at
       a parent the principal reads), while the rest of the row edits. Said
       here, where the grant is, and not first at a Save. */
    for (const tableId of access.writable) {
      const writes = access.fields?.get(tableId)?.write;
      for (const fk of schema.foreignKeys.filter((fk) => fk.from.table === tableId && !fk.declared)) {
        const set = fk.from.columns.filter((column) => writes?.has(column) ?? true);
        if (!set.length) continue;
        const reads = access.readable.has(fk.to.table) ? access.fields?.get(fk.to.table)?.read : undefined;
        if (access.readable.has(fk.to.table) && fk.to.columns.every((column) => reads?.has(column) ?? true)) continue;
        warnings.push(
          say(
            `role "${role}" [write-unreadable-parent]: it writes ${set.map((column) => `"${tableId}".${column}`).join(', ')}, which references ` +
              `"${fk.to.table}", and the role does not read ${access.readable.has(fk.to.table) ? 'its key' : 'it'}: a write that sets ` +
              `${set.length === 1 ? 'it' : 'them'} is refused, while the rest of the row edits. Let the role read "${fk.to.table}", ` +
              `or leave ${set.length === 1 ? 'the column' : 'the columns'} out of roles.${role}.fields.${tableId}.write.`,
          ),
        );
      }
    }
    /* A column the database computes (a generated column) is read and never written: a write grant that names it
       grants nothing, and a write that sets it is refused. Said where the grant is, not first at a Save. */
    for (const tableId of access.writable) {
      const table = schema.tables.find((candidate) => candidate.id === tableId);
      const named = new Set([
        ...(app.auth?.roles?.[role]?.fields?.[tableId]?.write ?? []),
        ...(app.resources?.[tableId]?.fields?.write ?? []),
      ]);
      const computed = (table?.columns ?? [])
        .filter((column) => column.writable === false && named.has(column.name))
        .map((column) => column.name);
      if (!computed.length) continue;
      warnings.push(
        say(
          `role "${role}" [write-generated]: it writes ${computed.map((column) => `"${tableId}".${column}`).join(', ')}, which the ` +
            `database computes, so nothing writes ${computed.length === 1 ? 'it' : 'them'} and a write that sets ` +
            `${computed.length === 1 ? 'it' : 'them'} is refused; ${computed.length === 1 ? 'it is' : 'they are'} read like any other column. ` +
            `Leave ${computed.length === 1 ? 'the column' : 'the columns'} out of fields.write.`,
        ),
      );
    }
    for (const tableId of access.writable) {
      const table = schema.tables.find((candidate) => candidate.id === tableId);
      const fields = access.fields?.get(tableId);
      if (!table || table.isView || !fields || !asksForNew(loaded, schema, tableId)) continue;
      // The role says it edits and never creates here (`create`): no New is the point.
      if (access.creatable && !access.creatable.has(tableId)) continue;
      const missing = unformedColumns(table, (column) => fields.write.has(column));
      if (!missing.length) continue;
      /* A machine's column is never the role's to write, so the fixes left
         are a command that makes the rows, or saying so. */
      const owned = missing.some((column) => app.resources?.[tableId]?.machine?.column === column);
      warnings.push(
        say(
          `role "${role}" [new-cannot-form]: it ${access.appendOnly?.has(tableId) ? 'appends to' : 'writes'} "${tableId}" but not ${missing.map((column) => `"${column}"`).join(', ')}, ` +
            `which a new row needs, so it can ${access.appendOnly?.has(tableId) ? 'read' : 'edit'} ${tableId} rows and New is never offered to it. ` +
            (owned ? '' : `Add ${missing.length === 1 ? 'it' : 'them'} to roles.${role}.fields.${tableId}.write, `) +
            `make the rows with a command, or say the role edits and never creates them (roles.${role}.create).`,
        ),
      );
    }
  }
  return warnings;
}

/**
 * A New form's default on a column some role that makes rows here does not
 * write. That role is served the form without the default (appFieldProjection
 * fieldAccessibleApp), so the column is left to the database for it, while the
 * author meant the form to fill it: refused here, naming the role, and not
 * first found by signing in as it (a field report).
 */
export function appRoleFormDefaultProblems(loaded: LoadedApp, schema: DatabaseSchema, jobRoles: ReadonlySet<string> = new Set()): string[] {
  const app = loaded.app;
  if (!grantsByRole(app)) return [];
  const service = serviceRoles(app, jobRoles);
  const manifest = relative(loaded.dir ?? dirname(loaded.path), loaded.path) || loaded.path;
  const found = new Map<string, { name: string; tableId: string; columns: string[]; roles: string[] }>();
  for (const role of Object.keys(app.auth?.roles ?? {})) {
    if (service.has(role)) continue;
    let access: ReturnType<typeof resolveAppAccess>;
    try {
      access = resolveAppAccess(app, schema, [role]);
    } catch {
      continue; // An invalid grant is refused on its own, with its own reason.
    }
    for (const [name, resource] of Object.entries(app.resources ?? {})) {
      const table = tableNamed(schema, name);
      const writes = table && access.fields?.get(table.id)?.write;
      if (!table || !writes || !access.writable.has(table.id) || (access.creatable && !access.creatable.has(table.id))) continue;
      // A column the database computes is said on its own (write-generated, and the form's check).
      const columns = Object.keys(resource.form?.defaults ?? {}).filter(
        (column) => !writes.has(column) && table.columns.some((candidate) => candidate.name === column && candidate.writable !== false),
      );
      if (!columns.length) continue;
      const key = `${name}\n${columns.join('\n')}`;
      const held = found.get(key);
      if (held) held.roles.push(role);
      else found.set(key, { name, tableId: table.id, columns, roles: [role] });
    }
  }
  return [...found.values()].map(({ name, tableId, columns, roles }) => {
    const them = columns.length === 1 ? 'it' : 'them';
    const where = roles.length === 1 ? `roles.${roles[0]}.fields.${tableId}.write` : `fields.${tableId}.write in each role's grant`;
    return (
      `${manifest}: ${locateProblem(loaded.origins, `resources "${name}", form [form-default-unwritable]`)}: its defaults name ` +
      `${columns.map((column) => `"${column}"`).join(', ')}, which ${whose(roles)} ${roles.length === 1 ? 'makes rows with and does' : 'make rows with and do'} not write, so ` +
      `${roles.length === 1 ? 'that role is' : 'they are'} served the form without ${columns.length === 1 ? 'that default' : 'those defaults'} ` +
      `and the database fills ${them}. Add ${them} to ${where}, or take ${columns.length === 1 ? 'the default' : 'the defaults'} out of the form.`
    );
  });
}

/**
 * A New form's default taken from the record it references (`{ from: 'service_id.price' }`) where a role that makes the
 * rows reads the column it lands in and not the one it comes from. The server fills it whoever saves, so adding a row
 * tells that role a value its grant keeps from it. That may be the point (a price is told once the thing is sold), so it
 * is said and not refused. A record the row policy hides is refused as the reference and is not this. A computed source
 * is read where every column it reads is.
 */
export function appFormDefaultReveals(loaded: LoadedApp, schema: DatabaseSchema, jobRoles: ReadonlySet<string> = new Set()): string[] {
  const app = loaded.app;
  if (!grantsByRole(app)) return [];
  const service = serviceRoles(app, jobRoles);
  const manifest = relative(loaded.dir ?? dirname(loaded.path), loaded.path) || loaded.path;
  const whole = storedComputed(app, schema);
  const taken = Object.entries(app.resources ?? {}).flatMap(([name, resource]) => {
    const table = tableNamed(schema, name);
    if (!table) return [];
    return Object.entries(resource.form?.derived ?? {}).flatMap(([column, path]) => {
      const source = derivedSource(path, table, whole);
      // A path the catalog cannot follow is the form's own problem.
      return 'problem' in source ? [] : [{ name, tableId: table.id, column, path, source, roles: [] as string[] }];
    });
  });
  if (!taken.length) return [];
  for (const role of Object.keys(app.auth?.roles ?? {})) {
    if (service.has(role)) continue;
    let access: ReturnType<typeof resolveAppAccess>;
    try {
      access = resolveAppAccess(app, schema, [role]);
    } catch {
      continue; // An invalid grant is refused on its own, with its own reason.
    }
    const served = accessibleSchema(schema, access);
    const { rules } = appComputedRules(app, served);
    const reads = (tableId: string, column: string) =>
      Boolean(findTable(served, tableId)?.columns.some((each) => each.name === column) || rules.get(tableId)?.[column]);
    for (const each of taken) {
      const makes = access.writable.has(each.tableId) && (!access.creatable || access.creatable.has(each.tableId));
      // A reference to a table the role does not read is refused as it is written (write-unreadable-parent).
      if (!makes || !access.readable.has(each.source.target.id)) continue;
      if (reads(each.tableId, each.column) && !reads(each.source.target.id, each.source.column.name)) each.roles.push(role);
    }
  }
  return taken
    .filter(({ roles }) => roles.length)
    .map(({ name, tableId, column, path, source, roles }) => {
      const one = roles.length === 1;
      const grant = (table: string) => (one ? `roles.${roles[0]}.fields.${table}.read` : `fields.${table}.read in each role's grant`);
      const stored = findTable(schema, source.target.id)?.columns.some((each) => each.name === source.column.name);
      const theirs = stored ? `"${source.column.name}"` : `every column "${source.column.name}" is worked out of`;
      return (
        `${manifest}: ${locateProblem(loaded.origins, `resources "${name}", form [form-default-reveals]`)}: its default "${column}" is taken from ` +
        `"${path}", and ${whose(roles)} ${one ? 'reads' : 'read'} "${tableId}".${column} and not "${source.target.id}".${source.column.name}, so ` +
        `adding a row tells ${one ? 'it' : 'them'} the value. Leave "${column}" out of ${grant(tableId)}, or let ${one ? 'it' : 'them'} ` +
        `read ${theirs} too (${grant(source.target.id)}).`
      );
    });
}

/**
 * An action whose destination some role that sees it cannot open. Every surface that opens a room by its key — a
 * dashboard's note or banner, a record page's note, a list's or a related list's empty action — is drawn for a
 * reader only where its destination is among the rooms that reader is served (appDestinations.ts): a view's
 * `roles`, a signed-in form's command grant, a list's table. That is right at runtime, nothing is exposed, and the
 * author found the missing button only by signing in as the role (a field report: a customer's banner and its
 * form). Said once here, naming the roles, the action and why. A warning, since an action meant for some of a
 * room's readers and not others is a way to write one.
 */
export function appDestinationWarnings(loaded: LoadedApp, schema: DatabaseSchema, jobRoles: ReadonlySet<string> = new Set()): string[] {
  const app = loaded.app;
  if (!grantsByRole(app)) return [];
  const service = serviceRoles(app, jobRoles);
  const manifest = relative(loaded.dir ?? dirname(loaded.path), loaded.path) || loaded.path;
  const exact = (name: string) => schema.tables.find((table) => table.id === name) ?? tableNamed(schema, name);
  type Opener = { role: string; reads: ReadonlySet<string>; commands: ReadonlySet<string> };
  const openers: Opener[] = Object.keys(app.auth?.roles ?? {}).flatMap((role) => {
    if (service.has(role)) return [];
    try {
      return [{ role, reads: resolveAppAccess(app, schema, [role]).readable, commands: appCommandGrants(app, [role]) }];
    } catch {
      return []; // An invalid grant is refused on its own, with its own reason.
    }
  });
  /* Why this role is not served the room, or undefined when it is, in the order the projection judges it: the
     view's roles, then a form's command grant or a list's table. Said for one role or several. */
  type Shut = { roles: true } | { command: string } | { table: string };
  const shut = (opener: Opener, key: string): Shut | undefined => {
    const view = servedView(app.views, key);
    const kind = servedViewKind(view);
    if (!view || !isRoom(kind)) return undefined; // Not a room at all: the parse refuses it.
    if (!opensTo(view as { roles?: string[] }, [opener.role], app.auth)) return { roles: true };
    if (kind === 'form') {
      const command = (view as { command: { id: string } }).command.id;
      return opener.commands.has(command) ? undefined : { command };
    }
    if (kind === 'list') {
      const table = exact((view as { table: string }).table);
      return table && !opener.reads.has(table.id) ? { table: table.id } : undefined;
    }
    return undefined;
  };
  const because = (reason: Shut, many: boolean) =>
    'roles' in reason
      ? `its "roles" leave ${many ? 'them' : 'it'} out`
      : 'command' in reason
        ? `${many ? 'they are' : 'it is'} not granted command "${reason.command}"`
        : `${many ? 'they do' : 'it does'} not read "${reason.table}"`;
  const sees = (opener: Opener, source: { roles?: readonly string[] }, table: string | undefined): boolean => {
    if (!opensTo(source, [opener.role], app.auth)) return false;
    const base = table === undefined ? undefined : exact(table);
    return !base || opener.reads.has(base.id);
  };
  type Destination = { at: string; source: { roles?: readonly string[] }; table?: string; to: string };
  const destinations: Destination[] = [];
  for (const [key, view] of Object.entries(app.views)) {
    if ('sections' in view) {
      const placed = [
        ...view.sections.map((section, i) => ({ section, at: `views "${key}", section ${i + 1}` })),
        ...(view.aside ?? []).map((section, i) => ({ section, at: `views "${key}", "aside", section ${i + 1}` })),
      ];
      for (const { section, at } of placed) {
        if (section.kind === 'note' && section.action && 'view' in section.action)
          destinations.push({ at: `${at}, note action "${section.action.label}"`, source: view, to: section.action.view });
        // A rows section's empty, its own or the one an embedded list's tab or list lends it.
        if (section.kind === 'rows' && section.empty?.action)
          destinations.push({ at: `${at}, empty action "${section.empty.action.label}"`, source: view, to: section.empty.action.view });
      }
    } else if (!isFormView(view)) {
      const said = [
        { at: `views "${key}"`, empty: view.empty },
        ...(view.tabs ?? []).map((tab, i) => ({ at: `views "${key}", tab ${i + 1}`, empty: tab.empty })),
      ];
      for (const { at, empty } of said)
        if (empty?.action)
          destinations.push({ at: `${at}, empty action "${empty.action.label}"`, source: view, table: view.table, to: empty.action.view });
      if (view.link)
        destinations.push({ at: `views "${key}", link "${view.link.label}"`, source: view, table: view.table, to: view.link.view });
    }
  }
  for (const page of loaded.pages) {
    page.sections.forEach((section, i) => {
      const at = `pages "${page.id}", section ${i + 1}`;
      if (section.kind === 'note' && section.action && 'view' in section.action)
        destinations.push({ at: `${at}, note action "${section.action.label}"`, source: page, table: page.base, to: section.action.view });
      if (section.kind === 'list' && section.empty?.action)
        destinations.push({
          at: `${at}, empty action "${section.empty.action.label}"`,
          source: page,
          table: page.base,
          to: section.empty.action.view,
        });
    });
  }
  const warnings: string[] = [];
  for (const { at, source, table, to } of destinations) {
    // The roles that see the action and cannot follow it, gathered by why.
    const why = new Map<string, { reason: Shut; roles: string[] }>();
    for (const opener of openers) {
      if (!sees(opener, source, table)) continue;
      const reason = shut(opener, to);
      if (!reason) continue;
      const key = JSON.stringify(reason);
      why.set(key, { reason, roles: [...(why.get(key)?.roles ?? []), opener.role] });
    }
    for (const { reason, roles } of why.values()) {
      const many = roles.length > 1;
      warnings.push(
        `${manifest}: ${locateProblem(loaded.origins, `${at} [destination-unreachable]`)}: it opens "${to}", which ${whose(roles)} ` +
          `cannot open: ${because(reason, many)}. The action is not drawn for ${many ? 'them' : 'that role'}; ` +
          `open "${to}" to ${many ? 'them' : 'it'}, or point the action at a room ${many ? 'they open' : 'it opens'}.`,
      );
    }
  }
  return warnings;
}
