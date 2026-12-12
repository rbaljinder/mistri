/**
 * Static validation, diagnostics, branding binding, and route resolution for a
 * loaded App against a database catalog (`appProblems`, `appAdvisories`,
 * `appRoutes`, `appBrandingCatalog`, `bindAppBranding`, `appThemeProblems`,
 * `saidByMessage`). Separated from `apps.ts` so module loading/reloading and
 * schema-level App checks stay independent.
 */
import { dirname, relative } from 'node:path';
import { chooseProblems } from './appChoices.js';
import { zoneColumnProblem } from './readerZone.js';
import { catalogColumnProblems, menuWhenProblems, sharedProfileProblems } from './appTenantProfile.js';
import { localeColumnProblem } from './readerLocale.js';
import { unionProblems } from '../../shared/appUnions.js';
import { validateAppSharding } from '../../shared/appSharding.js';
import { derivedProblems } from '../../shared/appDerived.js';
import {
  appCoverRules,
  appFileRules,
  appTagRules,
  appTransitionRules,
  appCeilingWarnings,
  grantsByRole,
  listFilterProblems,
  resolveAppAccess,
  resolveDisplay,
  resolveResources,
  resolveViews,
  viewOrder,
  type AppDef,
  appCatalog,
  appRollupRules,
  resolveValidation,
  resourceValidation,
} from '../../shared/app.js';
import { appStructureAdvisories } from './appAdvisories.js';
import { destinationTabProblem, servedViewKind } from '../../shared/appDestinations.js';
import { compileAppDefinitionValidation } from './appValidation.js';
import { compileAppStamps } from './appStamps.js';
import { cardsProblem } from '@mistriwork/engine/shared/appCards.js';
import { servedApp } from '../../shared/appPayload.js';
import { appAddressBook, naturalKeyProblems, type AddressBook } from '../../shared/appAddress.js';
import { appSurfaceForRealm } from '../../shared/appTenancy.js';
import { appForRoles, pagesForRoles } from '../../shared/appViewRoles.js';
import { appThemeWarnings } from '@mistriwork/engine/shared/theme.js';
import { checkThemeWithFixes, type FixedThemeProblem } from '../../shared/themeFix.js';
import { reactionEntryTable, validatePage } from '@mistriwork/engine/shared/page.js';
import type { PageFields } from '@mistriwork/engine/shared/pageModel.js';
import { publicPrefillProblems } from '../forms/publicPrefill.js';
import {
  CONNECTION_HIDDEN,
  columnKind,
  findTable,
  isFlagColumn,
  isJsonType,
  tableNamed,
  type DatabaseSchema,
  type TableMeta,
} from '@mistriwork/engine/shared/schema.js';
import { splitInclude } from '@mistriwork/engine/shared/viewInclude.js';
import { ANYONE, parseQuery } from '@mistriwork/engine/shared/query.js';
import { bindRecordBranding, type BrandingBinding, type BrandingCatalog, type BrandingColumnKind } from '../../shared/branding.js';
import { appComputedRules } from '../../shared/appComputed.js';
import { formLinesProblems } from '../../shared/formLines.js';
import { locateProblem } from '../../shared/appProvenance.js';
import { appLiteralWarnings, appMenuWarnings, appReachWarnings, appRestatedWarnings, publicKeyWarnings } from '../../shared/appWarnings.js';
import { deprecatedOf } from '../../shared/deprecations.js';
import { accessibleSchema } from './appAccess.js';
import type { AppRealm } from '../../shared/appModel.js';
import { machineChecks } from './appMachineChecks.js';
import { segmentProblems, servedSegments } from '../../shared/appSegments.js';
import { appConsumesRules } from '../../shared/appConsumes.js';
import { appDataRules } from '../../shared/appDataRules.js';
import { isMessageRef } from '@mistriwork/engine/shared/appMessages.js';
import { appNotifyRules, notifyAdvisories } from '../../shared/appNotify.js';
import { appLinkAdvisories, appLinkProblems } from '../../shared/appLinks.js';
import { componentMessageKeys } from './componentLint.js';
import { valueLabelFindings } from './valueLabels.js';
import { appCatalogs, localizerOf, messageAdvisories, messageArgProblems } from './appMessages.js';
import { apiScopeAdvisories } from '../api/apiRowScope.js';
import type { DefinitionInput, LoadedApp } from './apps.js';

/*
 * What a feature wrote is named by the feature, after the file.
 * One list, three readers: the startup log, mistri check, and the shell's
 * issues pill. An author mid-loop should never have to guess which of
 * five files holds the line to fix.
 */
const OUTSIDE_RESOURCES = 'The App serves only its declared resources: declare the table in "resources".';

/** The catalog an App without role grants serves its one reader; undefined with role grants, or a grant that does not resolve (named on its own). */
function servedReach(app: AppDef, schema: DatabaseSchema): DatabaseSchema | undefined {
  if (grantsByRole(app)) return undefined;
  try {
    return accessibleSchema(schema, resolveAppAccess(app, schema, []));
  } catch {
    return undefined;
  }
}

/** The branding compiler's small, immutable catalog, in logical resource names.
 * Supply RuntimeResources.schema (already source-bound), never a physical or
 * per-reader catalog. This checks the App's ceiling, not a request's authority. */
export function appBrandingCatalog(app: AppDef, schema: DatabaseSchema): BrandingCatalog {
  const files = appFileRules(app, schema).rules;
  const exact = grantsByRole(app);
  const resources: Record<string, BrandingCatalog['resources'][string]> = Object.create(null);
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    const table = exact ? schema.tables.find((table) => table.id === name) : tableNamed(schema, name);
    if (!table) continue;
    const hidden = new Set([...(resource.hidden ?? []), ...(table[CONNECTION_HIDDEN] ?? [])]);
    const columns: Record<string, BrandingColumnKind> = Object.create(null);
    for (const column of table.columns) {
      if (hidden.has(column.name) || (resource.fields?.read && !column.primaryKey && !resource.fields.read.includes(column.name))) continue;
      const kind = columnKind(column.type);
      if (isFlagColumn(column)) columns[column.name] = 'boolean';
      else if (/^(?:tinyint|smallint|mediumint|int(?:eger|[248])?|bigint|smallserial|serial[248]?|bigserial)\b/i.test(column.type.trim()))
        columns[column.name] = 'integer';
      else if (kind === 'number') columns[column.name] = 'number';
      else if (kind === 'text' && !isJsonType(column.type)) columns[column.name] = 'text';
    }
    resources[name] = Object.freeze({
      columns: Object.freeze(columns),
      primaryKey: Object.freeze(table.columns.filter((column) => column.primaryKey).map((column) => column.name)),
      ...(files.has(table.id) ? { file: true } : {}),
    });
  }
  return Object.freeze({ resources: Object.freeze(resources) });
}

/** Bind once against the logical catalog. No database reads, row selection or
 * authorization: those remain the request branding owner's responsibility. */
export function bindAppBranding(app: AppDef, schema: DatabaseSchema): BrandingBinding | undefined {
  if (!app.ui.branding) return undefined;
  try {
    return bindRecordBranding(app.ui.branding, appBrandingCatalog(app, schema));
  } catch (error) {
    throw new Error(`ui.theme fromRecord "${app.ui.branding.from}": ${(error as Error).message}`);
  }
}

/* What every request compiles before it serves the App (http/source.ts servedFor), against the catalog it is
   handed there. A rule that fails to compile there answers /api/app with a 500 and the App does not load, so
   check and startup compile it here too, every resource's rules rather than the first that fails. */
function servedCompileProblems(loaded: LoadedApp, schema: DatabaseSchema): string[] {
  const problems: string[] = [];
  if (resourceValidation(loaded.app)) {
    try {
      problems.push(...resolveValidation(loaded.app, schema).warnings);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  for (const compile of [compileAppDefinitionValidation, compileAppStamps]) {
    try {
      compile(schema, loaded.app);
    } catch (error) {
      const message = (error as Error).message;
      if (!problems.includes(message)) problems.push(message);
    }
  }
  return problems;
}

/**
 * Every failure of the App's own themes, each with the fix that passes where
 * one of its hue does (themeFix.ts): what validation says, and what `check`
 * places at the color's own line and `check --fix` writes.
 */
export function appThemeProblems(app: AppDef): FixedThemeProblem[] {
  return (app.ui.customThemes ?? []).flatMap((theme) => checkThemeWithFixes(theme, app.ui.theme));
}

function recordQueryPathError(schema: DatabaseSchema, start: TableMeta, path: string): string | undefined {
  const parts = path.split('.');
  let cur: TableMeta = start;
  for (const seg of parts.slice(0, -1)) {
    const col = cur.columns.find((c) => c.name === seg);
    if (!col) return `column "${seg}" in "${path}" does not exist on "${cur.name}"`;
    if (!col.references) return `column "${seg}" in "${path}" on "${cur.name}" is not a foreign key`;
    const next = findTable(schema, col.references.table) ?? tableNamed(schema, col.references.table);
    if (!next) return `referenced table "${col.references.table}" for "${path}" was not found`;
    cur = next;
  }
  const leaf = parts[parts.length - 1];
  const has =
    leaf === '$label' ||
    (leaf === 'tags' && Boolean(cur.tags)) ||
    (leaf === 'cover' && Boolean(cur.cover)) ||
    cur.columns.some((c) => c.name === leaf) ||
    Boolean(cur.rollups && Object.hasOwn(cur.rollups, leaf)) ||
    Boolean(cur.computed && Object.hasOwn(cur.computed, leaf));
  return has ? undefined : `column "${leaf}" in "${path}" does not exist on "${cur.name}"`;
}

function recordQueryProblems(app: AppDef, schema: DatabaseSchema): string[] {
  const out: string[] = [];
  const check = (prefix: string, table: TableMeta, paths: readonly string[] | undefined) => {
    for (const p of paths ?? []) {
      const err = recordQueryPathError(schema, table, p);
      if (err) out.push(`${prefix}: ${err}`);
    }
  };
  for (const [key, view] of Object.entries(app.views)) {
    const rq = 'page' in view ? view.page?.recordQuery : undefined;
    if (!rq) continue;
    const base = tableNamed(schema, rq.from);
    if (!base) {
      out.push(`view "${key}": record.from "${rq.from}" does not exist in the schema`);
      continue;
    }
    check(`view "${key}": record.show`, base, rq.show);
    const { parents, children } = splitInclude(rq.include);
    for (const parent of parents)
      check(
        `view "${key}": record.include.${parent.alias}`,
        base,
        parent.show.map((p) => `${parent.via}.${p}`),
      );
    for (const child of Object.values(children)) {
      const target = tableNamed(schema, child.from);
      if (!target) {
        out.push(`view "${key}": record.include.${child.alias}: table "${child.from}" does not exist in the schema`);
        continue;
      }
      for (const col of Array.isArray(child.by) ? child.by : [child.by]) {
        if (!target.columns.some((c) => c.name === col))
          out.push(`view "${key}": record.include.${child.alias}: column "${col}" in "by" does not exist on "${target.name}"`);
      }
      check(`view "${key}": record.include.${child.alias}`, target, child.show);
    }
  }
  return out;
}

export function appProblems(loaded: LoadedApp, schema: DatabaseSchema): string[] {
  const home = loaded.dir ?? dirname(loaded.path);
  const at = (file: string) => relative(home, file) || file;
  const manifest = at(loaded.path);
  /* The App's own themes meet the one validator (themeCheck.ts): contrast and the chart's colour-blind
     separation, each failure by its colour's name. Its accent is held against every look it offers. */
  const problems: string[] = [
    ...appThemeWarnings([], loaded.app.ui.theme),
    ...appThemeProblems(loaded.app).map((problem) => problem.message),
  ];
  try {
    bindAppBranding(loaded.app, schema);
  } catch (error) {
    problems.push(`${manifest}: ${(error as Error).message}`);
  }
  const zone = zoneColumnProblem(loaded.app, schema);
  if (zone) problems.push(`${manifest}: ${zone}`);
  problems.push(...sharedProfileProblems(loaded.app, schema).map((p) => `${manifest}: ${p}`));
  problems.push(...menuWhenProblems(loaded.app, schema).map((p) => `${manifest}: ${p}`));
  problems.push(...catalogColumnProblems(loaded.app, schema, appCatalogs(loaded.app)).map((p) => `${manifest}: ${p}`));
  const locale = localeColumnProblem(loaded.app, schema);
  if (locale) problems.push(`${manifest}: ${locale}`);
  problems.push(...messageProblems(loaded, schema).map((p) => `${manifest}: ${p}`));
  problems.push(...unionProblems(loaded.app, schema).map((p) => `${manifest}: ${p}`));
  problems.push(...validateAppSharding(loaded.app, schema).errors.map((p) => `${manifest}: ${p}`));
  problems.push(...derivedProblems(loaded.app, schema).map((p) => `${manifest}: ${p}`));
  problems.push(...chooseProblems(loaded.app, schema).map((p) => `${manifest}: ${p}`));
  /* Rollups read like columns wherever a view, a page or a sort names one,
     so everything below is judged against the catalog that serves them. */
  problems.push(...servedCompileProblems(loaded, schema).map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  const rollups = appRollupRules(loaded.app, schema);
  problems.push(...rollups.problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  /* Each machine's graph (appMachine.ts): its states reached and left, its column the table's, and each verb one some role may run. */
  problems.push(...machineChecks(loaded.app, schema).map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  /* A segment is judged before one that does not read is left out of what is served (appSegments.ts). */
  const whole = appCatalog(loaded.app, schema);
  problems.push(...segmentProblems(loaded.app, whole).map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...appConsumesRules(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  /* Rows that may not overlap, and the PostgreSQL constraint that holds them (appDataRules.ts): without it the App does not load. */
  problems.push(...appDataRules(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  schema = servedSegments(whole);
  /* A list's filters across its related tables, judged whole: a reader's catalog leaves one it cannot read off. */
  problems.push(...listFilterProblems(loaded.app, schema).map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  /* A computed column is judged over the rollups it may read. */
  problems.push(...appComputedRules(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  /* A form's lines and live figures read those rollups and computed columns (formLines.ts). */
  problems.push(...formLinesProblems(loaded.app, schema).map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  const views = resolveViews(loaded.app, schema);
  for (const key of viewOrder({ views, nav: loaded.app.nav })) {
    const view = views[key];
    const every = 'errors' in view && view.errors?.length ? view.errors : view.error ? [view.error] : [];
    for (const line of every) problems.push(`${manifest}: ${locateProblem(loaded.origins, `view "${key}": ${line}`)}`);
  }
  /* Without role grants there is one reader, served the declared resources
     and nothing else: a view or page that reaches past them would be an
     empty room for everyone, so it is named here. With role grants a room
     one role cannot read is that role's to lose, and is dropped for it. */
  const reach = servedReach(loaded.app, schema);
  if (reach) {
    const within = resolveViews(loaded.app, reach);
    for (const key of viewOrder({ views, nav: loaded.app.nav })) {
      const before = views[key];
      if (('errors' in before && before.errors?.length) || before.error) continue;
      const after = within[key];
      const line = ('errors' in after && after.errors?.[0]) || after.error;
      if (line) problems.push(`${manifest}: ${locateProblem(loaded.origins, `view "${key}": ${line} ${OUTSIDE_RESOURCES}`)}`);
    }
  }
  problems.push(...recordQueryProblems(loaded.app, schema).map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...resolveResources(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...appTransitionRules(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...appNotifyRules(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...appLinkProblems(loaded.app, schema).map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  const files = appFileRules(loaded.app, schema, { strict: true });
  problems.push(...files.problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...appTagRules(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...appCoverRules(loaded.app, schema).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...resolveDisplay(loaded.app, schema).warnings.map((w) => `${manifest}: ${locateProblem(loaded.origins, w)}`));
  problems.push(...valueLabelFindings(loaded.app).problems.map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`));
  problems.push(...appCeilingWarnings(loaded.app, schema).map((w) => `${manifest}: ${w}`));
  /* Every address the App answers to, once: a collision, a reserved word, a
     natural key the database does not keep unique (shared/appAddress.ts). */
  const routes = appRoutes(loaded, schema);
  const tenantOwned = (table: string) => loaded.app.resources?.[table]?.owner === 'tenant';
  problems.push(
    ...[...routes.problems, ...naturalKeyProblems(routes, tenantOwned)].map((p) => `${manifest}: ${locateProblem(loaded.origins, p)}`),
  );
  for (const p of loaded.pages) {
    const checked = validatePage(schema, p);
    const feature = loaded.origins?.pages[p.id];
    const outside = !checked.error && reach ? validatePage(reach, p).error : undefined;
    if (checked.error || outside)
      problems.push(
        `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": ` +
          (checked.error ?? `${outside} ${OUTSIDE_RESOURCES}`),
      );
    /* A record header names its verbs by id: each one of the base resource's
       actions, or the filled button silently falls to another. */
    const header = p.sections.find((section): section is PageFields => section.kind === 'fields' && section.presentation === 'header');
    if (header && (header.primary !== undefined || header.destructive?.length || header.headerActions?.length)) {
      const baseId = tableNamed(schema, p.base)?.id;
      const actions =
        Object.entries(loaded.app.resources ?? {}).find(([name]) => baseId !== undefined && tableNamed(schema, name)?.id === baseId)?.[1]
          .actions ?? [];
      const ids = actions.map((action) => action.id);
      for (const [key, id] of [
        ...(header.primary === undefined ? [] : [['primary', header.primary] as const]),
        ...(header.destructive ?? []).map((id) => ['destructive', id] as const),
        ...(header.headerActions ?? []).map((id) => ['actions', id] as const),
      ]) {
        /* `header: false` is the action saying it is never drawn there, so the head would fill or list nothing. */
        if (actions.find((action) => action.id === id)?.header === false) {
          problems.push(
            `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": the header's ${key} "${id}" ` +
              `says header: false, so the record's action bar never draws it. Drop one of the two.`,
          );
          continue;
        }
        if (ids.includes(id)) continue;
        problems.push(
          `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": the header's ${key} "${id}" is not an action of "${p.base}". ` +
            (ids.length
              ? `Its actions: ${ids.map((each) => `"${each}"`).join(', ')}.`
              : `It declares none: add it to resources.${p.base}.actions.`),
        );
      }
    }
    /* A related list's `actions` are the record's own verbs drawn in the list's head: each one the base resource
       declares, and one its action bar may draw. */
    for (const section of p.sections) {
      if (section.kind !== 'list' || !section.listActions?.length) continue;
      const baseId = tableNamed(schema, p.base)?.id;
      const actions =
        Object.entries(loaded.app.resources ?? {}).find(([name]) => baseId !== undefined && tableNamed(schema, name)?.id === baseId)?.[1]
          .actions ?? [];
      const where = `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": the list of "${section.from}"`;
      for (const id of section.listActions) {
        const action = actions.find((each) => each.id === id);
        if (!action)
          problems.push(
            `${where} has actions "${id}", which is not an action of "${p.base}". ` +
              (actions.length
                ? `Its actions: ${actions.map((each) => `"${each.id}"`).join(', ')}.`
                : `It declares none: add it to resources.${p.base}.actions.`),
          );
        else if (action.header === false)
          problems.push(`${where} has actions "${id}", which says header: false, so no action bar draws it. Drop one of the two.`);
      }
    }
    /* A related list's row menu draws its rows' own verbs: a resource that declares none would draw no menu. */
    for (const section of p.sections) {
      if (section.kind !== 'list' || !section.rowActions) continue;
      const fromId = tableNamed(schema, section.from)?.id;
      const resource = Object.entries(loaded.app.resources ?? {}).find(
        ([name]) => fromId !== undefined && tableNamed(schema, name)?.id === fromId,
      )?.[1];
      if (!resource?.actions?.some((action) => action.header !== false) && !resource?.machine)
        problems.push(
          `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": the list of "${section.from}" has rowActions, ` +
            `but resources.${section.from} declares no action or machine for its rows' menu.`,
        );
    }
    /* A conversation's composer runs commands by name, and the browser finds each through an action of the base
       resource that offers it (the way a component's useCommand does), so a name no action offers is a composer
       that can never send. */
    for (const section of p.sections) {
      if (section.kind !== 'timeline' || !section.composer) continue;
      const baseId = tableNamed(schema, p.base)?.id;
      const templates = section.composer.templates;
      if (templates) {
        const where = `${at(loaded.sources[p.id] ?? loaded.path)}: page "${p.name}": the composer's templates`;
        const from = tableNamed(schema, templates.from);
        if (!from || !loaded.app.resources?.[templates.from])
          problems.push(`${where} read "${templates.from}", which is not a resource of the App.`);
        else {
          for (const column of [templates.labelColumn, templates.text])
            if (!from.columns.some((c) => c.name === column)) problems.push(`${where}: "${templates.from}" has no column "${column}".`);
          /* The rows offered: judged by the parser that will read them, against the resource they narrow. */
          const error =
            templates.query === undefined ? undefined : parseQuery(`${from.id} ${templates.query}`, { schema, me: ANYONE }).errors[0];
          if (error) problems.push(`${where}: "query" does not read on "${templates.from}": ${error.message}`);
        }
      }
      const actions =
        Object.entries(loaded.app.resources ?? {}).find(([name]) => baseId !== undefined && tableNamed(schema, name)?.id === baseId)?.[1]
          .actions ?? [];
      for (const [mode, name] of [
        ['reply', section.composer.reply],
        ['note', section.composer.note],
      ] as const) {
        if (name === undefined) continue;
        const offered = actions.find((action) => 'command' in action && action.command?.id === name);
        if (offered) {
          if (
            'command' in offered &&
            offered.command &&
            offered.command.target !== baseId &&
            tableNamed(schema, offered.command.target)?.id !== baseId
          ) {
            problems.push(
              `${at(loaded.sources[p.id] ?? loaded.path)}: page "${p.name}": the composer's ${mode} command "${name}" acts on "${offered.command.target}", not on "${p.base}", the record the page is about.`,
            );
          }
          continue;
        }
        problems.push(
          `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": the composer's ${mode} command "${name}" is offered by no action of "${p.base}". ` +
            `Add one to resources.${p.base}.actions: ${name}: action('${mode === 'reply' ? 'Reply' : 'Add note'}', { command: '${name}' }).`,
        );
      }
    }
    /* A timeline's reactions run the App's own command on the entry, found the way a composer's is: through an action
       of the entry's resource that offers it, the kind handed to it as its input of the kind column's name. A name no
       action offers is a row of kinds that can never be pressed. */
    for (const section of checked.error ? [] : checked.sections) {
      if (section.kind !== 'timeline' || !section.reactions?.whose || !section.reactions.column) continue;
      const { command: name, column } = section.reactions;
      const where = `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": the reactions' command "${name}"`;
      const entryId = reactionEntryTable(schema, section.reactions);
      const entry = entryId === undefined ? undefined : findTable(schema, entryId)?.name;
      const [resource, block] =
        Object.entries(loaded.app.resources ?? {}).find(([key]) => entryId !== undefined && tableNamed(schema, key)?.id === entryId) ?? [];
      const offered = block?.actions?.find((action) => 'command' in action && action.command?.id === name);
      if (!offered || !('command' in offered) || !offered.command) {
        problems.push(
          `${where} is offered by no action of "${resource ?? entry}", the entry a reaction is to. ` +
            `Add one to resources.${resource ?? entry}.actions: react: action('React', { command: '${name}' }).`,
        );
        continue;
      }
      if (tableNamed(schema, offered.command.target)?.id !== entryId)
        problems.push(`${where} acts on "${offered.command.target}", not on "${resource}", the entry a reaction is to.`);
      else if (!offered.command.input.some((field) => field.name === column))
        problems.push(`${where} takes no "${column}" input: the kind pressed is handed to it as "${column}", the column it is held in.`);
    }
    /* A gallery draws image files: over rows that are not files it would be
       a grid pretending, so the page names which section and why. */
    for (const section of p.sections) {
      if (section.kind !== 'list' || section.presentation !== 'gallery') continue;
      const table = tableNamed(schema, section.from);
      if (table && files.rules.has(table.id)) continue;
      problems.push(
        `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": ` +
          `section "${section.title ?? section.from}" draws a gallery over "${section.from}", whose rows are not files. Declare "file" on that resource, or drop the presentation.`,
      );
    }
    /* Related cards are the list view's cards, judged the same way: a title through a reference, an icon its
       display rule draws, a fact past one join. */
    for (const section of p.sections) {
      if (section.kind !== 'list' || typeof section.presentation !== 'object' || section.presentation.kind !== 'cards') continue;
      const table = tableNamed(schema, section.from);
      if (!table) continue;
      const resource = loaded.app.resources?.[section.from];
      const problem = cardsProblem(section.presentation, table, schema, new Set(files.rules.keys()), (column) =>
        Boolean(resource?.display?.[column]?.icons && Object.keys(resource.display[column].icons!).length),
      );
      if (!problem) continue;
      problems.push(
        `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": ` +
          `section "${section.title ?? section.from}": ${problem}`,
      );
    }
    /* A headline's call to action that opens nothing is a typo. */
    for (const section of p.sections) {
      if (section.kind !== 'fields') continue;
      for (const action of section.actions ?? []) {
        if (!('view' in action)) continue;
        if (Object.hasOwn(loaded.app.views, action.view)) {
          const target = loaded.app.views[action.view];
          const problem = destinationTabProblem(
            `the headline's "${action.label}"`,
            action.view,
            action.tab,
            servedViewKind(target),
            'tabs' in target ? target.tabs : undefined,
          );
          if (problem)
            problems.push(
              `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": ${problem}`,
            );
          continue;
        }
        problems.push(
          `${at(loaded.sources[p.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${p.name}": ` +
            `the headline's "${action.label}" opens "${action.view}", which is not one of this App's views.`,
        );
      }
    }
  }
  for (const { page, problem } of publicPrefillProblems(loaded.app, loaded.pages, schema)) {
    const feature = loaded.origins?.pages[page.id];
    problems.push(
      `${at(loaded.sources[page.id] ?? loaded.path)}: ${feature ? `features "${feature}", ` : ''}page "${page.name}": ${problem}`,
    );
  }
  return problems;
}

/**
 * What an App says that parses, resolves and can never happen: a literal
 * outside a column's values, an action no role may run. Advice, not a
 * problem — kept out of appProblems, which the API owners, token commands and
 * tenant startup treat as a refusal. Startup prints these as App warnings and
 * `mistri check` beside its verdict; neither fails on them.
 */
export function appAdvisories(loaded: LoadedApp, schema: DatabaseSchema): string[] {
  const manifest = relative(dirname(loaded.path), loaded.path) || loaded.path;
  return [
    ...appLiteralWarnings(loaded.app, loaded.pages, schema),
    ...appReachWarnings(loaded.app, schema),
    ...appMenuWarnings(loaded.app),
    ...publicKeyWarnings(loaded.app, schema),
    ...appRestatedWarnings(loaded.app, schema).filter((warning) => !saidByMessage(loaded, warning)),
    ...messageAdvice(loaded),
    ...deprecatedOf(loaded.app),
    ...appStructureAdvisories(loaded.app, loaded.pages, schema),
    ...notifyAdvisories(loaded.app, schema),
    ...valueLabelFindings(loaded.app).warnings,
    ...apiScopeAdvisories(loaded.app.api),
    ...appLinkAdvisories(loaded.app, schema),
  ].map((w) => `${manifest}: ${locateProblem(loaded.origins, w)}`);
}

/* ---------- what check says about the App's words (appMessages.ts) ---------- */

/** The definition a load was parsed from, its catalogs beside it, where it has any. */
const wordsOf = (loaded: LoadedApp) => {
  const localizer = localizerOf(loaded.app);
  if (!localizer) return undefined;
  const definition = localizer.definition as DefinitionInput;
  return { raw: definition.raw, definition, catalogs: localizer.catalogs };
};

/**
 * `[message-arg]`: a notify title's or a record name's argument that reads no
 * column, or one of the wrong kind; and a `ui.messages` binding the catalog
 * cannot serve: a declared resource whose tenant, key, locale and text are text columns.
 */
function messageProblems(loaded: LoadedApp, schema: DatabaseSchema): string[] {
  const problems: string[] = [];
  const words = wordsOf(loaded);
  if (words) {
    const kindOf = (resource: string, path: string) => {
      let table = tableNamed(schema, resource);
      const steps = path.split('.');
      for (const [i, step] of steps.entries()) {
        const column = table?.columns.find((candidate) => candidate.name === step);
        if (!column) return undefined;
        if (i === steps.length - 1) {
          const kind = columnKind(column.type);
          return kind === 'number' || kind === 'boolean' || kind === 'date' || kind === 'text' ? kind : 'other';
        }
        table = column.references ? findTable(schema, column.references.table) : undefined;
      }
      return undefined;
    };
    problems.push(...messageArgProblems(words.raw, words.catalogs, kindOf));
  }
  const spec = loaded.app.ui.messages;
  if (spec) {
    const where = `ui.messages reads "${spec.from}"`;
    const table = tableNamed(schema, spec.from);
    if (!Object.hasOwn(loaded.app.resources ?? {}, spec.from)) problems.push(`${where}, which is not one of the App's resources.`);
    else if (!table) problems.push(`${where}, which this connection does not have.`);
    else
      for (const name of [spec.tenantField, spec.fields.key, spec.fields.locale, spec.fields.text]) {
        const column = table.columns.find((candidate) => candidate.name === name);
        if (!column) problems.push(`${where}, which has no column "${name}".`);
        else if (columnKind(column.type) !== 'text')
          problems.push(`${where}: "${name}" is ${column.type}; a tenant, a key, a locale and words are text.`);
      }
  }
  return problems;
}

/** `[message-untranslated]` and `[message-unused]`: advice about the catalogs, never a refusal. */
function messageAdvice(loaded: LoadedApp): string[] {
  const words = wordsOf(loaded);
  if (!words) return [];
  const componentKeys = loaded.components ? loaded.dir && componentMessageKeys(loaded.dir, loaded.components) : new Set<string>();
  const sources = [
    words.raw,
    ...(words.definition.catalog ? [...words.definition.catalog.values()] : []),
    ...words.definition.filePages.map((page) => page.raw),
    ...(words.definition.surfaces?.map((surface) => surface.fields) ?? []),
  ];
  return messageAdvisories(sources, words.catalogs, componentKeys || undefined);
}

/* A label said from the App's messages restates nothing: its words differ in every other language. */
export function saidByMessage(loaded: LoadedApp, warning: string): boolean {
  const found = /^resources "([^"]+)" \[restated\]: labels "([^"]+)"/.exec(warning);
  const raw = found && wordsOf(loaded)?.raw;
  if (!found || !raw) return false;
  type Resources = Record<string, { labels?: Record<string, unknown> }> | undefined;
  /* A feature's resources are the App's too: its labels are said there. */
  const declared = [
    raw.resources as Resources,
    ...((raw.features as { resources?: Resources }[] | undefined) ?? []).map((feature) => feature?.resources),
  ];
  return declared.some((resources) => isMessageRef(resources?.[found[1]]?.labels?.[found[2]]));
}

/**
 * The App's address book on this catalog, as the browser builds it from the
 * payload it is served (client publicAddress.ts): the check, the route table
 * and the browser route by one rule. With `roles`, the book of a person who
 * holds them — the views and pages they are served, so a link written for
 * them (a mail, a suite link) is the address their browser says; without,
 * the whole App's, every address it answers to.
 */
type RoutedApp = { app: LoadedApp['app']; pages: readonly LoadedApp['pages'][number][] };
export function appRoutes(loaded: RoutedApp, schema: DatabaseSchema, realm?: AppRealm, roles?: readonly string[]): AddressBook {
  /* One realm of a two-realm App is what that realm's context is served: its
     own surface (appSurfaceForRealm) over the tables it has, a tenant's
     without the platform's own. */
  let surface: RoutedApp = realm ? appSurfaceForRealm(loaded.app, loaded.pages, realm) : loaded;
  if (roles) surface = { app: appForRoles(surface.app, roles), pages: pagesForRoles(surface.pages, roles, surface.app.auth) };
  if (realm === 'tenant')
    schema = { ...schema, tables: schema.tables.filter((table) => loaded.app.resources?.[table.id]?.owner !== 'platform') };
  const served = servedApp(surface.app, schema, surface.pages);
  return appAddressBook({
    views: served.views as never,
    order: viewOrder(served),
    resources: served.resources,
    pages: served.pages ?? [],
    tables: schema.tables,
    inbox: served.inbox === true,
    assistant: served.assistant?.page === true,
    directory: served.directory !== undefined,
    ...(roles ? { projected: true } : {}),
  });
}
