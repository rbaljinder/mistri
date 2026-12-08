/* The checks of a command's own declaration against the App's roles and its handler's text: what it reads under its own
   authority, what a granted role cannot read, and a tenant App's public command that removes a row. */
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { genericWriteOf } from '../commands/genericWriteBrand.js';
import { flowCommandOf } from '../commands/flowCommandBrand.js';
import { callerMustRead, type BusinessCommandRegistry } from '../commands/businessCommands.js';
import type { PageLoader } from '../commands/pageLoaders.js';
import { appCommandGrants, logicalResource, resolveAppAccess, type AppDef } from '../../shared/app.js';
import { isFormView, isRowPolicyApp } from '../../shared/appModel.js';
import { heldFileFields } from '../../shared/commandInput.js';

/**
 * Every read a command makes under its own authority rather than its
 * caller's (`elevate`), as `check --design` lists them: which tables, and
 * which roles granted the command would not read them otherwise.
 */
export function commandElevations(app: AppDef, commands: BusinessCommandRegistry, schema: DatabaseSchema | undefined): string[] {
  return Object.entries(commands)
    .filter(([, command]) => command.elevate?.read.length)
    .map(([id, command]) => {
      const tables = command.elevate!.read.map((local) => logicalResource(app, command.source, local));
      const roles = Object.keys(app.auth?.roles ?? {}).filter((role) => appCommandGrants(app, [role]).has(id));
      const blind = schema
        ? roles.filter((role) => {
            try {
              const readable = resolveAppAccess(app, schema, [role]).readable;
              return tables.some((table) => !readable.has(table));
            } catch {
              return false;
            }
          })
        : [];
      return (
        `command "${id}" reads ${tables.map((table) => `"${table}"`).join(', ')} under its own authority` +
        (command.elevate?.bypassScope ? ' (bypasses token row scope)' : '') +
        (blind.length ? `, for role${blind.length === 1 ? '' : 's'} ${blind.map((role) => `"${role}"`).join(', ')}` : '')
      );
    });
}

/**
 * Every read a page's loader makes under the App's authority rather than its reader's (`defineLoader({ elevate })`),
 * beside the commands' in `check --design`: which tables, on which pages, and which roles those pages are offered to
 * would not read them otherwise. A loader no page names never runs, and is not listed.
 */
export function loaderElevations(
  app: AppDef,
  loaders: Readonly<Record<string, PageLoader>> | undefined,
  schema: DatabaseSchema | undefined,
): string[] {
  return Object.entries(loaders ?? {})
    .filter(([, loader]) => loader.elevate?.read.length)
    .flatMap(([name, loader]) => {
      const tables = loader.elevate!.read.map((local) => (loader.source ? logicalResource(app, loader.source, local) : local));
      const pages = Object.entries(app.views).filter(
        ([, view]) => 'sections' in view && view.page && [view.page.loader, ...(view.page.loaders ?? [])].includes(name),
      );
      if (!pages.length) return [];
      const offered = [...new Set(pages.flatMap(([, view]) => (view as { roles?: string[] }).roles ?? []))];
      const blind = schema
        ? offered.filter((role) => {
            try {
              const readable = resolveAppAccess(app, schema, [role]).readable;
              return tables.some((table) => !readable.has(table));
            } catch {
              return false;
            }
          })
        : [];
      return [
        `loader "${name}" (${pages.map(([key]) => `page "${key}"`).join(', ')}) reads ${tables.map((table) => `"${table}"`).join(', ')} under its own authority` +
          (blind.length ? `, for role${blind.length === 1 ? '' : 's'} ${blind.map((role) => `"${role}"`).join(', ')}` : ''),
      ];
    });
}

/**
 * Each role granted a command that cannot read a table the command's caller must (`read`, less what it `elevate`s):
 * every run is refused for that role, so each is named with its command and table. Public, flow and generic-write
 * commands are no role's grant.
 */
export function commandUnreadable(app: AppDef, commands: BusinessCommandRegistry, schema: DatabaseSchema): string[] {
  const out: string[] = [];
  for (const [id, command] of Object.entries(commands)) {
    if (command.public === true || genericWriteOf(command) !== undefined || flowCommandOf(command) !== undefined) continue;
    /* A table it writes beside its target, it may only add to for a role that cannot read it: the run goes ahead and
       a read of those rows is refused then (businessCommandAuthorization.ts insertOnly). */
    const tables = callerMustRead(command).map((local) => logicalResource(app, command.source, local));
    for (const role of Object.keys(app.auth?.roles ?? {})) {
      if (!appCommandGrants(app, [role]).has(id)) continue;
      let readable: ReadonlySet<string>;
      try {
        readable = resolveAppAccess(app, schema, [role]).readable;
      } catch {
        continue;
      }
      for (const table of tables.filter((each) => !readable.has(each)))
        out.push(
          `command "${id}" is granted to role "${role}", which cannot read "${table}" its read names, so every run is refused [command-reads-unreadable]. ` +
            `Let "${role}" read "${table}", drop it from the command's read, or elevate its read.`,
        );
    }
  }
  return out;
}

/* `db.lead.remove(`, `db['lead'].remove(`, `tx.remove(`, or destructured `const { lead } = db; lead.remove(`: what a
   handler's text shows of a removal. A removal it makes through a helper elsewhere is not seen, and the run refuses it
   all the same. */
const HANDLER_REMOVES =
  /\b(?:db\s*(?:\.\s*[A-Za-z_$][\w$]*|\[[^\]\n]{1,80}\])|tx(?:\s*(?:\.\s*[A-Za-z_$][\w$]*|\[[^\]\n]{1,80}\]))?)\s*\.\s*remove\s*\(/;

function destructuredDbRemoves(text: string): boolean {
  for (const match of text.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=\s*db\b/g)) {
    for (const part of match[1].split(',')) {
      const alias = part.split(':')[1]?.trim() ?? part.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(alias) && new RegExp(`\\b${alias}\\s*\\.\\s*remove\\s*\\(`).test(text)) return true;
    }
  }
  return false;
}

function savedFormCommands(app: AppDef | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const view of Object.values(app?.views ?? {})) {
    if (!isFormView(view) || !view.save) continue;
    if (view.command?.id) ids.add(view.command.id);
    for (const step of view.steps ?? []) if (step.command?.id) ids.add(step.command.id);
  }
  return ids;
}

/**
 * Each public command whose handler removes a row: a signed-out submission may insert and update declared rows,
 * never delete, so every run is refused across plain, row-policy, and tenant Apps (saved-form draft steps replace
 * their own draft's child rows inside `draftScope`, which refuses root removal).
 */
export function publicCommandRemovals(commands: BusinessCommandRegistry, app?: AppDef): string[] {
  const out: string[] = [];
  const saved = savedFormCommands(app);
  for (const [id, command] of Object.entries(commands)) {
    if (command.public !== true || saved.has(id) || typeof command.handle !== 'function') continue;
    let text: string;
    try {
      text = Function.prototype.toString.call(command.handle);
    } catch {
      continue;
    }
    if (HANDLER_REMOVES.test(text) || destructuredDbRemoves(text))
      out.push(
        `public command "${id}" removes a row in its handler, and a public command may not delete rows, so every run is refused [public-command-remove]. ` +
          `Mark the row (a status or a closed_at) instead of removing it, or make the removal a signed-in command.`,
      );
  }
  return out;
}

const FRACTIONAL_MONEY_TYPE = /^(?:real|float|double|numeric|decimal)\b/i;

/**
 * Advisory for the money-unit trap: `field.money({ minor: true })` hands the handler integer minor units (e.g. cents,
 * `50000` for $500). When the command writes a table with a same-named column whose SQL type is fractional (`REAL`,
 * `NUMERIC`, `DECIMAL`, `FLOAT`, `DOUBLE`), warn so a dollars ledger is not accidentally fed cents.
 */
export function moneyUnitWarnings(app: AppDef, commands: BusinessCommandRegistry, schema: DatabaseSchema): string[] {
  const out: string[] = [];
  for (const [id, command] of Object.entries(commands)) {
    if (genericWriteOf(command) !== undefined || flowCommandOf(command) !== undefined) continue;
    const minorFields = (command.fields ?? []).filter((field) => field.type === 'money' && field.minor === true);
    if (!minorFields.length) continue;
    const written = (command.write ?? []).map((local) => logicalResource(app, command.source, local));
    const tables = written
      .map((name) => schema.tables.find((table) => table.id === name || table.name === name))
      .filter((table): table is NonNullable<typeof table> => Boolean(table));
    for (const field of minorFields) {
      for (const table of tables) {
        const col = table.columns.find((candidate) => candidate.name === field.name);
        if (!col || !FRACTIONAL_MONEY_TYPE.test(col.type.trim())) continue;
        out.push(
          `command "${id}" input "${field.name}" sets minor: true (integer minor units, e.g. cents), while ${table.name}.${col.name} is ${col.type} [money-unit-mismatch]. ` +
            `Omit minor: true if ${table.name}.${col.name} stores major units (e.g. dollars), or use an INTEGER column for minor units.`,
        );
      }
    }
  }
  return out;
}

/**
 * Each command of a row-policy App that declares `field.files` or `field.signature`: at runtime
 * `commandRoutes.ts` refuses `/api/commands/files` with 403 because a row policy's commands run in
 * their own policy-scoped transaction and journal without staged file holds. Refuse it at check time
 * rather than letting authors discover it only when filling the form.
 */
export function rowPolicyFileInputProblems(app: AppDef, commands: BusinessCommandRegistry): string[] {
  if (!isRowPolicyApp(app)) return [];
  const out: string[] = [];
  for (const [id, command] of Object.entries(commands)) {
    if (genericWriteOf(command) !== undefined || flowCommandOf(command) !== undefined) continue;
    for (const { field, path } of heldFileFields(command.fields ?? [])) {
      const kind = field.type === 'signature' ? 'field.signature' : 'field.files';
      out.push(
        `command "${id}" declares ${kind} ("${path}"), which a row-policy App cannot accept at runtime ` +
          '(a row policy runs commands in a scoped transaction and journal without staged file holds, so uploads return 403) [row-policy-command-files]. ' +
          `Remove "${path}" from "${id}", or upload files through a file resource outside command inputs.`,
      );
    }
  }
  return out;
}
