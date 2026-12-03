/**
 * What `mistri check` says of an App's machines (appMachine.ts), beside
 * the graph's own shape: its column and `since` are the table's, and every
 * verb can run through a role, a public form, a public page or a link — a
 * command granted to a role, named by a public form or public page, or run by
 * a link's holder (`links.<name>.commands`); a fixed verb on a table a role
 * writes or runs by name. Otherwise the record cannot leave that state by that
 * verb.
 *
 * `machineCommandWarnings` reads the commands module beside the App: a
 * command that judges a machine's column in its `when`, writes that column in
 * its handler and is not one of its verbs or timers moves the record outside
 * the graph as far as the App says; the server refuses such a write at run
 * time unless it follows an edge. What a handler writes is read off its
 * source (`status:` in an object it passes), so the check can miss a column
 * written through a computed key; the run-time refusal cannot.
 */
import {
  appCommandGrants,
  grantsByRole,
  isPublicCommandPage,
  isPublicForm,
  logicalResource,
  resolveAppAccess,
  type AppDef,
} from '../../shared/app.js';
import { machineProblems, machineVerbs } from '../../shared/appMachine.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { parseViewQuery } from '@mistriwork/engine/shared/view.js';
import { appConsumesRules } from '../../shared/appConsumes.js';
import type { BusinessCommandRegistry } from '../commands/businessCommands.js';

export function machineChecks(app: AppDef, schema: DatabaseSchema): string[] {
  const problems: string[] = [];
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    if (!resource.machine) continue;
    problems.push(...machineProblems(resource.machine, `resources "${name}", machine`));
  }
  if (!grantsByRole(app)) return problems;
  /* Who can run a verb is judged on the whole catalog, at startup and by `check`. A reader's own catalog (the App's
     payload, built per principal) leaves out the tables their role cannot read, and every role's grants resolve
     against all the App's resources: there they would refuse, so a role that cannot read a table with a fixed verb
     was answered 500. */
  if (Object.keys(app.resources ?? {}).some((name) => !schema.tables.some((table) => table.id === name))) return problems;
  const roles = Object.keys(app.auth?.roles ?? {});
  /* Run with no role's grant: by a public form or public page's visitor, and by a link's holder on its one record. */
  const publicCommands = new Set([
    ...Object.values(app.views)
      .filter(isPublicForm)
      .flatMap((form) => [form.command.id, ...(form.steps ?? []).flatMap((step) => (step.command ? [step.command.id] : []))]),
    ...Object.values(app.views).flatMap((view) => (isPublicCommandPage(view) ? view.page.commands : [])),
    ...Object.values(app.resources ?? {}).flatMap((resource) => Object.values(resource.links ?? {}).flatMap((link) => link.commands ?? [])),
  ]);
  /* Each role's command grants and access, read once for every verb: both
     re-read the App's whole policy, and a large App's machines have many
     verbs. */
  const commandsOf = new Map<string, ReadonlySet<string>>();
  const writableOf = new Map<string, ReadonlySet<string>>();
  const commands = (role: string) => commandsOf.get(role) ?? commandsOf.set(role, appCommandGrants(app, [role])).get(role)!;
  const writable = (role: string) =>
    writableOf.get(role) ?? writableOf.set(role, resolveAppAccess(app, schema, [role]).writable).get(role)!;
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    if (!resource.machine) continue;
    for (const verb of machineVerbs(resource.machine)) {
      const runs =
        (verb.command !== undefined && publicCommands.has(verb.command)) ||
        roles.some((role) =>
          verb.command
            ? commands(role).has(verb.command)
            : writable(role).has(name) || (app.auth?.roles?.[role]?.actions?.[name] ?? []).includes(verb.verb),
        );
      if (!runs) {
        problems.push(
          `resources "${name}", machine: the verb "${verb.verb}" from ${verb.froms.map((from) => `"${from}"`).join(', ')} is one no role may run ` +
            `[machine-verb-unrunnable]: ${verb.command ? `grant the command to a role (roles.<role>.commands: ['${verb.command}'])` : `let a role write "${name}", or run it by name (roles.<role>.actions: { ${name}: ['${verb.verb}'] })`}.`,
        );
      }
    }
  }
  return problems;
}

/**
 * A timer at an instant (`at`) on a resource with a frozen state (`final: { freeze: true }`) that does not say, in its
 * `when`, which states it runs in: a record that reached the freeze takes no write, so each sweep would be refused it.
 */
function freezeWarnings(app: AppDef): string[] {
  const warnings: string[] = [];
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    const machine = resource.machine;
    const frozen = machine?.states.filter((state) => state.freeze).map((state) => `"${state.name}"`) ?? [];
    if (!machine || !frozen.length) continue;
    for (const timer of resource.at ?? []) {
      if (typeof timer.when === 'string' && new RegExp(`(^|[^\\w.])${machine.column}([^\\w]|$)`).test(timer.when)) continue;
      warnings.push(
        `resources "${name}": the timer at "${timer.column}" runs "${timer.command}" without a when on "${machine.column}", and ${frozen.join(', ')} ` +
          `${frozen.length === 1 ? 'is' : 'are'} frozen [machine-freeze-timer]: a record there takes no write, so the command is refused each time it comes due. ` +
          `Add when: "${machine.column} != ${machine.states.find((state) => state.freeze)!.name}" (or the states it should run in).`,
      );
    }
  }
  return warnings;
}

/** Commands that judge a machine's column and are neither its verbs, its timers nor a service's own moves. */
export function machineCommandWarnings(app: AppDef, commands: BusinessCommandRegistry | undefined): string[] {
  const warnings: string[] = [...freezeWarnings(app), ...machineInsertWarnings(app, commands)];
  if (!commands) return warnings;
  for (const [id, command] of Object.entries(commands)) {
    const target = logicalResource(app, command.source, command.target);
    const machine = app.resources?.[target]?.machine;
    if (!machine || command.when === undefined) continue;
    const judged =
      typeof command.when === 'string'
        ? new RegExp(`(^|[^\\w.])${machine.column}([^\\w]|$)`).test(command.when)
        : Object.hasOwn(command.when, machine.column);
    const inGraph =
      machine.edges.some((edge) => edge.command === id) ||
      machine.states.some((state) => (state.after ?? []).some((timer) => timer.command === id)) ||
      /* A service's own move (`by`) is no verb: its command is the one a role it names is granted. */
      machine.states.some((state) => state.by?.some((move) => appCommandGrants(app, [move.role]).has(id)));
    const writes = new RegExp(`(^|[^\\w.])['"]?${machine.column}['"]?\\s*:`).test(writtenTo(app, target, String(command.handle)));
    if (judged && writes && !inGraph) {
      warnings.push(
        `command "${id}" judges "${machine.column}" of "${target}" and is not a verb of its machine [machine-command-outside]: ` +
          `name it in the states it runs from (on: { ${id}: '<next>' }), which then decides where it runs; a write of "${machine.column}" off the graph is refused.`,
      );
    }
  }
  return warnings;
}

/**
 * A command that inserts a row of a machine's table in a state written out as a literal that is neither the first state
 * nor one of the machine's `entry`: the run refuses it as ineligible_state, which the caller hears as "not eligible"
 * (businessCommandExecution, machineInsert). Read off the handler's source as the checks around it are, so a state
 * chosen by a variable is missed and a literal in a branch that never runs is named all the same: advice, not a problem.
 */
function machineInsertWarnings(app: AppDef, commands: BusinessCommandRegistry | undefined): string[] {
  if (!commands) return [];
  const machines = Object.entries(app.resources ?? {}).filter(([, resource]) => resource.machine);
  if (!machines.length) return [];
  const resourceOf = (name: string) =>
    machines.find(
      ([key, resource]) =>
        key === name || resource.physical === name || resource.physical?.slice(resource.physical.lastIndexOf('.') + 1) === name,
    );
  const warnings = new Set<string>();
  for (const [id, command] of Object.entries(commands)) {
    const source = String(command.handle);
    const check = (tableName: string, written: string) => {
      const found = resourceOf(tableName);
      const machine = found?.[1].machine;
      if (!found || !machine) return;
      const state = new RegExp(`(?:^|[^\\w.])['"]?${machine.column}['"]?\\s*:\\s*(['"\`])([^'"\`\\n]+)\\1`).exec(written)?.[2];
      const start = machine.states[0]!.name;
      if (state === undefined || state === start || (machine.entry ?? []).includes(state)) return;
      if (!machine.states.some((candidate) => candidate.name === state)) return; // Not a state of it: another refusal says so.
      const entry = machine.entry?.length ? `, or ${machine.entry.map((name) => `"${name}"`).join(', ')} (its entry)` : '';
      warnings.add(
        `command "${id}" inserts a "${found[0]}" in "${state}", past the first state of its machine on "${machine.column}" [machine-insert-state]: ` +
          `a new record starts in "${start}"${entry}, so the run refuses it as "not eligible". ` +
          `Name "${state}" in the machine's entry (resources.${found[0]}.machine.entry: ['${state}']), or insert it in "${start}" and move it with a verb.`,
      );
    };
    for (const match of source.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.\s*(insert|insertFile)\s*\(/g)) {
      const open = match.index + match[0].length - 1;
      const call = source.slice(open, closing(source, open));
      if (match[1] === 'tx') {
        const table = /\btable\s*:\s*['"]([^'"]+)['"]/.exec(call)?.[1];
        const values = call.search(/\bvalues\b/);
        if (table && values !== -1) check(table, call.slice(values));
      } else check(match[1]!, call);
    }
  }
  return [...warnings];
}

/* What a table's handle says it reads and writes; the rest of a call is the table's own. A moveFile's values are
   the row it writes in another table, so on the target's own handle too they are not the target's. */
const TABLE_CALL = /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|find|where|count|readFile|insert|insertFile|moveFile|update|remove)\s*\(/g;
const NOT_OWN = new Set(['get', 'find', 'where', 'count', 'readFile', 'moveFile']);

/**
 * A handler's source with what it says to another of the App's tables, and
 * what it reads of its own, cut out: `db.payment.update(row, { status: 'paid' })`
 * in a command over an order writes the payment's status, not the order's, and
 * `db.order.find({ status: 'open' })` reads one. A write through anything else
 * (an alias, a helper, an object built first) still reads as the target's.
 */
function writtenTo(app: AppDef, target: string, source: string): string {
  const namesOf = (name: string) => {
    const physical = app.resources?.[name]?.physical;
    return physical ? [name, physical, physical.slice(physical.lastIndexOf('.') + 1)] : [name];
  };
  const own = new Set(namesOf(target));
  const tables = new Set(Object.keys(app.resources ?? {}).flatMap(namesOf));
  let out = '';
  let from = 0;
  for (const match of source.matchAll(TABLE_CALL)) {
    const open = match.index + match[0].length - 1;
    if (open < from) continue;
    const [, table, method] = match;
    const elsewhere = tables.has(table) && !own.has(table);
    if (!elsewhere && !(own.has(table) && NOT_OWN.has(method))) continue;
    out += source.slice(from, open + 1);
    from = closing(source, open);
  }
  return out + source.slice(from);
}

/** Past the bracket that closes the one at `open`, strings and templates skipped. */
function closing(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < source.length && source[i] !== c; i++) if (source[i] === '\\') i++;
    } else if (c === '(' || c === '{' || c === '[') depth++;
    else if ((c === ')' || c === '}' || c === ']') && --depth === 0) return i;
  }
  return source.length;
}

/**
 * Commands that write a balance a line's `consumes` (or `restocks`) already
 * moves while writing such a line: the handler's write and the rule's would
 * count the same line twice. A command that writes the balance and no line —
 * a stock count, a restock with no receipt — keeps the balance itself, which
 * is its to do, and is not named. Read off the handler's source, as
 * machineCommandWarnings reads a machine's column (`on_hand:` in an object it
 * passes, on a command over the parent or naming its table; the line's table
 * as its target or named), so a column written through a computed key is missed.
 */
export function consumesCommandWarnings(app: AppDef, schema: DatabaseSchema, commands: BusinessCommandRegistry | undefined): string[] {
  if (!commands) return [];
  const rules = [...appConsumesRules(app, schema).rules.values()].flat();
  if (!rules.length) return [];
  const names = (id: string) => {
    const table = schema.tables.find((candidate) => candidate.id === id);
    return { said: table?.name ?? id, all: new Set([id, table?.name ?? id]) };
  };
  const warnings = new Set<string>();
  for (const [id, command] of Object.entries(commands)) {
    const source = String(command.handle);
    const target = logicalResource(app, command.source, command.target);
    const touches = (all: Set<string>) =>
      all.has(target) || [...all].some((name) => source.includes(`'${name}'`) || source.includes(`"${name}"`));
    for (const rule of rules) {
      const parent = names(rule.parent);
      const line = names(rule.table);
      if (!touches(parent.all) || !touches(line.all)) continue;
      if (!new RegExp(`(^|[^\\w.])['"]?${rule.balance}['"]?\\s*:`).test(source)) continue;
      warnings.add(
        `command "${id}" writes "${rule.balance}" of "${parent.said}" and a "${line.said}" line, whose ${rule.gives ? 'restocks' : 'consumes'} already moves it [consumes-written]: ` +
          `leave the balance to the rule, or drop the rule where the command keeps the balance itself.`,
      );
    }
  }
  return [...warnings];
}

/**
 * Simple local object-literal bindings inside a handler's source: `const row = { part_id: 1, ... }` (plus property
 * assignments `row.part_id = ...`), so `db.<table>.insert(row)` or `tx.insert({ table: '...', values: row })` is
 * inspected the same way as an inline object literal.
 */
function localObjectBindings(source: string): Map<string, string> {
  const bindings = new Map<string, string>();
  for (const match of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g)) {
    const name = match[1]!;
    const open = match.index + match[0].length - 1;
    bindings.set(name, source.slice(open, closing(source, open) + 1));
  }
  for (const match of source.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*=/g)) {
    const name = match[1]!;
    if (!bindings.has(name)) continue;
    bindings.set(name, `${bindings.get(name)!} { ${match[2]!}: }`);
  }
  return bindings;
}

/**
 * A command whose handler inserts or updates a row with a reference column set,
 * where the table that reference points at is in neither its `read` nor its
 * `write`: the run refuses it (invalid_result on a plain App, or forbidden on a
 * tenant App), only visible at runtime. Read off the handler's source as the
 * checks above are: `db.<table>.insert({ part_id: … })`, a simple local object
 * binding `const row = { part_id: … }; db.<table>.insert(row)`, or
 * `tx.insert({ table: '…', values: … })`, with the column written as a key of
 * the object it passes. A call built through a computed key or a helper the
 * handler calls is missed, which the run-time refusal is not: the warning says
 * so, since a clean check does not.
 */
export function referenceReadWarnings(app: AppDef, schema: DatabaseSchema, commands: BusinessCommandRegistry | undefined): string[] {
  if (!commands) return [];
  const idOf = (name: string) => {
    const physical = app.resources?.[name]?.physical ?? name;
    return schema.tables.find((table) => table.id === physical || table.name === physical)?.id ?? physical;
  };
  const warnings = new Set<string>();
  for (const [id, command] of Object.entries(commands)) {
    const source = String(command.handle);
    const locals = localObjectBindings(source);
    const footprint = new Set([...(command.read ?? []), ...(command.write ?? [])].map(idOf));
    const expandLocals = (snippet: string): string => {
      let expanded = snippet;
      for (const [name, body] of locals) {
        if (new RegExp(`(?<![.\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(snippet)) {
          expanded += `\n${body}`;
        }
      }
      return expanded;
    };
    const check = (tableName: string, written: string) => {
      const table = schema.tables.find((candidate) => candidate.id === idOf(tableName));
      if (!table) return;
      const body = expandLocals(written);
      for (const column of table.columns) {
        const to = column.references?.table;
        if (!to || footprint.has(idOf(to))) continue;
        if (!new RegExp(`(^|[^\\w.])['"]?${column.name}['"]?\\s*(:|,|\\})`).test(body)) continue;
        const said = schema.tables.find((candidate) => candidate.id === idOf(to))?.name ?? to;
        warnings.add(
          `command "${id}" sets ${table.name}.${column.name}, which points at a "${said}" row, and "${said}" is not in its read [command-reference-unread]: ` +
            `the run refuses it (invalid_result on a plain App, or forbidden on a tenant App) → add "${said}" to read. ` +
            "Only the handler's own text is read: a row a helper it calls writes is not seen here, so give read the tables its helpers point at too.",
        );
      }
    };
    for (const match of source.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.\s*(insert|update)\s*\(/g)) {
      const open = match.index + match[0].length - 1;
      const call = source.slice(open, closing(source, open));
      if (match[1] === 'tx') {
        const table = /\btable\s*:\s*['"]([^'"]+)['"]/.exec(call)?.[1];
        const values = call.search(/\bvalues\b/);
        if (table && values !== -1) check(table, call.slice(values));
      } else if (app.resources?.[match[1]] || schema.tables.some((table) => table.id === match[1] || table.name === match[1])) {
        check(match[1], call);
      }
    }
  }
  return [...warnings];
}

/** Read a JS template literal starting at the opening backtick, returning its static quasis and end index. */
function readTemplateLiteral(source: string, openTick: number): { quasis: string[]; end: number } | undefined {
  if (source[openTick] !== '`') return undefined;
  const quasis: string[] = [];
  let current = '';
  for (let i = openTick + 1; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '\\' && i + 1 < source.length) {
      current += source[i + 1]!;
      i++;
      continue;
    }
    if (ch === '`') {
      quasis.push(current);
      return { quasis, end: i + 1 };
    }
    if (ch === '$' && source[i + 1] === '{') {
      quasis.push(current);
      current = '';
      // Advance past the matching `}` of the interpolated expression.
      let depth = 1;
      i += 2;
      for (; i < source.length && depth > 0; i++) {
        const c = source[i]!;
        if (c === '"' || c === "'" || c === '`') {
          const quote = c;
          for (i++; i < source.length && source[i] !== quote; i++) {
            if (source[i] === '\\') i++;
          }
        } else if (c === '{') {
          depth++;
        } else if (c === '}') {
          depth--;
          if (depth === 0) break;
        }
      }
      continue;
    }
    current += ch;
  }
  return undefined;
}

/** Vocabulary/allowed values statically known for a column (from schema values/enum or the resource's machine states). */
function allowedValuesFor(
  app: AppDef,
  resourceName: string,
  table: DatabaseSchema['tables'][number],
  columnName: string,
): readonly string[] | undefined {
  const res =
    app.resources?.[resourceName] ?? Object.values(app.resources ?? {}).find((r) => r.physical === table.id || r.physical === table.name);
  if (res?.machine && res.machine.column === columnName) {
    return res.machine.states.map((s) => s.name);
  }
  const col = table.columns.find((c) => c.name === columnName);
  if (col?.allowed?.length) return col.allowed;
  return undefined;
}

/**
 * Static check over tagged-template ``where`...` `` queries in command handlers (`db.<table>.where`...` ` or
 * destructured `<table>.where`...` `): validates referenced column names against the table's schema and checks static
 * literal comparisons against known vocabulary/machine values, without false positives on interpolated `${...}` values.
 */
export function whereTemplateWarnings(app: AppDef, schema: DatabaseSchema, commands: BusinessCommandRegistry | undefined): string[] {
  if (!commands) return [];
  const idOf = (name: string) => {
    const physical = app.resources?.[name]?.physical ?? name;
    return schema.tables.find((table) => table.id === physical || table.name === physical)?.id ?? physical;
  };
  const resolveTable = (name: string) => {
    const id = idOf(name);
    const table = schema.tables.find((candidate) => candidate.id === id || candidate.name === name);
    return table ? { resourceName: app.resources?.[name] ? name : table.id, table } : undefined;
  };
  const warnings = new Set<string>();
  for (const [id, command] of Object.entries(commands)) {
    if (typeof command.handle !== 'function') continue;
    const source = String(command.handle);
    // Map destructured aliases: `const { order, invoice: inv } = db`
    const aliases = new Map<string, string>();
    for (const decl of source.matchAll(/\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*db\b/g)) {
      for (const part of decl[1]!.split(',')) {
        const [rawKey, rawAlias] = part.split(':').map((s) => s.trim());
        const key = rawKey?.replace(/=.*/, '').trim();
        const alias = (rawAlias ?? key)?.replace(/=.*/, '').trim();
        if (key && alias && /^[A-Za-z_$][\w$]*$/.test(key) && /^[A-Za-z_$][\w$]*$/.test(alias)) {
          aliases.set(alias, key);
        }
      }
    }
    const validateTemplate = (tableKey: string, quasis: string[]) => {
      const resolved = resolveTable(tableKey);
      if (!resolved) return;
      const { resourceName, table } = resolved;
      // Check static quasis: substitute each `${...}` with a type-safe placeholder when it sits on the RHS of a comparison.
      // If `${...}` appears in a column/clause position (e.g. `${dynamicFilter}`), skip parseViewQuery to avoid false positives.
      let reconstructed = '';
      let hasDynamicClause = false;
      for (let i = 0; i < quasis.length; i++) {
        reconstructed += quasis[i]!;
        if (i < quasis.length - 1) {
          const before = quasis[i]!;
          const cmp = /(?:^|[\s(])([A-Za-z_][\w.]*)\s*(?:=|!=|<>|<=|>=|<|>|~|!~|\bin\b|\bnot\s+in\b)\s*$/i.exec(before);
          if (!cmp) {
            hasDynamicClause = true;
            break;
          }
          const colName = cmp[1]!;
          const col = table.columns.find((c) => c.name === colName);
          const colType = (col?.type ?? '').toUpperCase();
          if (/\b(?:INT|INTEGER|BIGINT|SMALLINT|REAL|FLOAT|DOUBLE|NUMERIC|DECIMAL)\b/.test(colType)) {
            reconstructed += '0';
          } else if (/\bBOOL/.test(colType)) {
            reconstructed += 'true';
          } else if (/\bDATE|\bTIME|\bas date\b|\bas datetime\b/i.test(colType)) {
            reconstructed += "'2026-01-01'";
          } else {
            const vocab = allowedValuesFor(app, resourceName, table, colName);
            reconstructed += vocab?.length ? JSON.stringify(vocab[0]).replace(/^"|"$/g, "'") : "'__expr__'";
          }
        }
      }
      if (!hasDynamicClause && reconstructed.trim()) {
        const parsed = parseViewQuery(schema, table.id, reconstructed, undefined, { columnValues: false });
        for (const err of parsed.errors) {
          if (/has no column|not a column|unknown column|did you mean/i.test(err.message)) {
            warnings.add(
              `command "${id}" where template on "${table.name}" has an invalid column reference [command-where-invalid]: ${err.message}`,
            );
          }
        }
      }
      // Validate static literal comparisons against known vocabulary/machine values (never touching interpolated values).
      for (const quasi of quasis) {
        const cmpRe = /(?:^|[\s(])([A-Za-z_]\w*)\s*(=|!=)\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_][\w-]*))(?=\s|$|\))/g;
        for (const m of quasi.matchAll(cmpRe)) {
          const colName = m[1]!;
          const op = m[2]!;
          const literalVal = m[3] ?? m[4] ?? m[5];
          if (literalVal === undefined) continue;
          // Ignore query keywords on RHS (e.g. `null`, `empty`, `true`, `false`, `today`, `now`, `me`).
          if (m[5] !== undefined && /^(?:null|empty|true|false|today|now|me|and|or|not|is|in)$/i.test(literalVal)) continue;
          const allowed = allowedValuesFor(app, resourceName, table, colName);
          if (!allowed || !allowed.length || allowed.includes(literalVal)) continue;
          warnings.add(
            `command "${id}" where template on "${table.name}" compares "${colName} ${op} ${literalVal}", which is not one of its allowed values (${allowed.join(', ')}) [command-where-invalid].`,
          );
        }
      }
    };
    // Match `db.<table>.where`...` `, `db['<table>'].where`...` `, or `<alias>.where`...` ` plus chained `.where`...` `.
    const startRe = /\b(?:db\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])|([A-Za-z_$][\w$]*))\s*\.\s*where\s*`/g;
    for (const match of source.matchAll(startRe)) {
      const rawName = match[1] ?? match[2] ?? (match[3] ? (aliases.get(match[3]) ?? match[3]) : undefined);
      if (!rawName || rawName === 'db' || rawName === 'tx') continue;
      if (!resolveTable(rawName)) continue;
      let tick = match.index + match[0].length - 1;
      while (tick >= 0 && source[tick] === '`') {
        const lit = readTemplateLiteral(source, tick);
        if (!lit) break;
        validateTemplate(rawName, lit.quasis);
        // Follow immediate chained `.where`...` ` calls on the same query chain.
        const next = /^\s*\.\s*where\s*`/.exec(source.slice(lit.end));
        if (!next) break;
        tick = lit.end + next[0].length - 1;
      }
    }
  }
  return [...warnings];
}
