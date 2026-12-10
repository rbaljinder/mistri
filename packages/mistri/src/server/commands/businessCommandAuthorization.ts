import { draftNames, recordComparisons } from '../../shared/commandDraft.js';
import { isPromise, isProxy } from 'node:util/types';
import { appZone } from '../../shared/appUi.js';
import { personTable } from '../../shared/appMe.js';
import { ANYONE, type QueryPerson } from '@mistriwork/engine/shared/query.js';
import {
  appCommandGrants,
  frozenWhenWords,
  homeSourceOf,
  grantsByRole,
  logicalResource,
  resolveAppAccess,
  resourceCeiling,
  type AppDef,
} from '../../shared/app.js';
import { appCommandOccurrences } from '../../shared/appCommandOccurrences.js';
import type { AppLinkDef } from '../../shared/appLinks.js';
import {
  FILE_MAX_BYTES_DEFAULT,
  frozenCondition,
  frozenExcept,
  isTenantApp,
  readAuditPolicyOf,
  type AppFileDef,
} from '../../shared/appModel.js';
import { withMachineStates } from '../../shared/appRollups.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { recordNoun } from '@mistriwork/engine/shared/appNoun.js';
import { TENANT_FILE_MOST } from '@mistriwork/engine/server/http/reply.js';
import { plainImportTargets } from '../../shared/appImport.js';
import { heldFileFields } from '../../shared/commandInput.js';
import { findTable, primaryKey, tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { AppAccessDenied } from '../app/appAccess.js';
import {
  BusinessCommandDefinitionError,
  CommandLookupRefusal,
  callerRead,
  defineCommands,
  type AnyBusinessCommand,
  type BusinessCommandActor,
  type BusinessCommandRegistry,
} from './businessCommands.js';
import { commandCatalog, zonedCatalog, type CommandCatalog } from './commandDb.js';
import { compileWhen, recordPartEnd, recordPathEnd, withDerived, type CommandPeople } from './commandWhen.js';
import { sayRefusal } from '@mistriwork/engine/shared/refusal.js';
import { withSaying } from './commandSaying.js';
import { versionColumn } from './commandRevision.js';
import { publicLinkTo, type PublicLinkRef } from '../links/publicLink.js';
import { isPublicActorId } from '../../shared/publicActor.js';
import { commandLookupProblem } from './commandLookupRules.js';
import { captureTenantData, isCapturedTenantData, tenantOptions, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { issueReadColumns, issueTargetColumns, issueTargetUnreadable } from './commandActorColumns.js';
import { genericWriteEntitled, genericWriteOf } from './genericWriteBrand.js';
import { flowCommandOf } from './flowCommandBrand.js';
import { commandWords, type CommandWords } from './commandLocale.js';

export interface BusinessCommandAuthorizationOptions {
  app: AppDef;
  registry: BusinessCommandRegistry;
  schema: DatabaseSchema;
  connectionFor: (resource: string) => string;
  writableConnection: (connection: string) => boolean;
  transactionalConnection: (connection: string) => boolean;
  /** Private, already-attested logical ownership, never an App field grant. */
  managedOwnership?: Readonly<Record<string, string>>;
  /** A tenant host's reading of what a visitor may see (tenantVisibleFields): the owner column and every platform
      table leave it, as in a public read. A public command's lookup narrows by the result, never by the raw
      `auth.public` grant, which has no `fields` rule to hide them with. */
  visitorAccess?: (access: ReturnType<typeof resolveAppAccess>) => ReturnType<typeof resolveAppAccess>;
  /** The people table's `auth.me` column holds the actor's account id, not an email: a tenant App's, whose
      people are the tenant's own rows (appMe.ts lookupTenantPerson). The tenant host says so, never the App; an
      App that binds `auth.me.by: 'account'` says so itself. */
  peopleByAccount?: boolean;
}

export interface BusinessCommandAuthorization {
  readonly command: AnyBusinessCommand;
  readonly resource: string;
  readonly actor: BusinessCommandActor;
  readonly keyColumns: readonly string[];
  /** The target's revision column when it has one (`versionColumn`), else its revision is the row's digest. */
  readonly versionField?: string;
  readonly connection: string;
  readonly read: readonly string[];
  readonly write: readonly string[];
  /** The footprint's tables by local name, for the handler's `db`. */
  readonly catalog: CommandCatalog;
  /** Present when the command looks up: each declared source's tables by local name, and a declared table's logical name. */
  readonly lookupTables?: Readonly<{
    catalogs: Readonly<Record<string, CommandCatalog>>;
    logical(source: string, local: string): string;
    /** The columns the actor's role reads of a tenant's table it looks up, where a column rule narrows them; undefined reads them all. */
    columns?(source: string, local: string): readonly string[] | undefined;
    /** A looked-up file resource's rule, for `sources.<source>.<file>.readFile`; undefined for any other table. */
    files?(source: string, local: string): CommandFileRule | undefined;
  }>;
  /** The machines of the tables it writes, by local name, and when it is a verb of its target's, where that verb leads. */
  readonly machine?: CommandMachine;
  /** The App's `ui.timezone`: the wall clock a write into a zone-less timestamp column is made in (UTC when absent). */
  readonly timezone?: string;
  /** The App's catalogs and `ui.locale` (commandLocale.ts): the locale a command is served in is clamped to them. */
  readonly words?: CommandWords;
  /** The App's `ui.currency`: what a minor-unit amount in a command's input is typed in where it names none (USD when absent). */
  readonly currency?: string;
  /** The table people are rows of (`auth.me`), where the command reads it: what `me` writes to a reference to it. */
  readonly people?: CommandPeople;
  /** The file resources it writes, by local name: where a new row's bytes go and the most it may hold (the
      resource's `maxBytes`, and a tenant host's 10 MB), as an upload is held. */
  readonly files?: ReadonlyMap<string, CommandFileRule>;
  /** The file resources it reads or writes, by local name: what `db.<file>.readFile` reads, and the most it hands over. */
  readonly fileReads?: ReadonlyMap<string, CommandFileRule>;
  /** The tables it writes beside its target that this actor cannot read, by local name, each with the sentence a read
      of it is refused in: the command may add rows there and nothing more (a photo filed or a line logged where its
      sender cannot browse). */
  readonly insertOnly?: ReadonlyMap<string, string>;
  /** The resources it reads whose reads are audited (`audit: { reads: true }`); absent where it reads none. */
  readonly audited?: CommandAudited;
  /** The capability links its handler may mint (`context.link`): its target's declared links, where this actor may
      mint one at all; absent otherwise. */
  readonly links?: Readonly<Record<string, AppLinkDef>>;
  /** The tables it writes whose resource declares links, by local name → resource: a row removed from one ends its links. */
  readonly linkedTables?: ReadonlyMap<string, string>;
  /** What `context.publicLink(view)` answers: a reference to one of the App's public views, refused for any other. */
  readonly publicLink?: (view: string) => PublicLinkRef;
  table(local: string, writing?: boolean): string;
}

/** An audited table a command reads: the resource its rows are written under, and its logical table. */
interface CommandAuditedTable {
  readonly resource: string;
  readonly table: string;
}

/**
 * Which of a command's reads write a read audit row (server/readAudit.ts auditCommandRead): its handler's tables by
 * local name, and each lookup source's by source and local name. The same resources a page's read of them is audited
 * for, so a command is no way round the audit.
 */
export interface CommandAudited {
  readonly tables: ReadonlyMap<string, CommandAuditedTable>;
  readonly lookups: ReadonlyMap<string, ReadonlyMap<string, CommandAuditedTable>>;
  readonly policies?: ReadonlyMap<string, import('../../shared/appModel.js').ReadAuditPolicy>;
}

/** A file resource a command writes: the columns its `file` names, the table, and the cap a new row's bytes meet. */
export interface CommandFileRule extends AppFileDef {
  readonly table: string;
  /** Its name in the App's `resources`, which a bucket's keys are filed under. */
  readonly resource: string;
  readonly maxBytes: number;
}

/** What a command's writes are held to by the machines of the tables it writes (appMachine.ts). */
export interface CommandMachine {
  /** Each written table's machine: its column, `since`, the first state and every (from → to) its graph allows. */
  readonly tables: ReadonlyMap<
    string,
    Readonly<{
      column: string;
      since?: string;
      start: string;
      /** The states besides `start` a command may insert a row in (the machine's `entry`). */
      entry: ReadonlySet<string>;
      moves: ReadonlyMap<string, ReadonlySet<string>>;
      /** The states declared `final: { freeze: true }` → their words: a row in one takes no write, whatever the command. */
      frozen: ReadonlyMap<string, string>;
      /** The moves no verb makes, by the service role that may make them (the machine's `by`). */
      by?: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
    }>
  >;
  /** The `frozen` condition of each table it writes and of its target, by local name, and the sentence a refusal says
      (appModel.ts): a row one matches takes no write, and a command that targets one is refused whatever it does. */
  readonly frozenWhen?: ReadonlyMap<string, Readonly<{ text: string; said: string }>>;
  /** When the command is a verb of its target's machine: the states it runs from, and the states it may leave the target in. */
  readonly verb?: Readonly<{ from: ReadonlySet<string>; to: ReadonlyMap<string, ReadonlySet<string>> }>;
  /** The machines that move with the command: each table it writes whose machine names it as a verb, the
      reference from its rows to the command's record, the one state each listed state moves to, and the
      states a row is left in (final, or already where the command leads). */
  readonly carried?: readonly Readonly<{
    table: string;
    column: string;
    reference: Readonly<{ from: readonly string[]; to: readonly string[] }>;
    moves: ReadonlyMap<string, string>;
    done: ReadonlySet<string>;
  }>[];
}

const invalid = (message: string): never => {
  throw new BusinessCommandDefinitionError(message);
};

/** A service principal's id: `service:` and the name its jobs module declares. */
const SERVICE_ID = /^service:[a-z][a-z0-9_-]{0,62}$/;

/**
 * Why these roles cannot be a service principal's in this App, or undefined
 * when they can. A service runs named commands and nothing else: a role it
 * holds must exist, and may grant no generic write and no operator read, so
 * a jobs module can never reach raw CRUD or the support bundle by naming a
 * role a person also holds.
 */
export function serviceRoleRefusal(app: AppDef, roles: readonly string[]): string | undefined {
  const grants = app.auth?.roles ?? {};
  for (const role of roles) {
    const grant = Object.hasOwn(grants, role) ? grants[role] : undefined;
    if (!grant) return `role "${role}" is not defined in the App`;
    if (grant.write === true || (Array.isArray(grant.write) && grant.write.length)) return `role "${role}" grants generic writes`;
    if (grant.operations?.length) return `role "${role}" grants operations`;
  }
  return undefined;
}

/* What a command-running App lacks, each with the line that supplies it. One
   sentence naming four requirements left the author to guess which. */
function missingCommandRequirements(app: AppDef): string {
  const missing: string[] = [];
  if (!app.sources) {
    // A connection with an identifier's name is already the App's source (parseDataBlocks); this one's name is not one.
    missing.push(
      `named sources (${app.connection ? `connection "${app.connection}" is not a name a source can have` : 'the App names none'}: ` +
        `sources: { main: { connection: ${JSON.stringify(app.connection ?? 'my-database')}, default: true } })`,
    );
  } else if (!homeSourceOf(app)) {
    missing.push('a source of the App\'s own (every source it names is "realm": "platform")');
  }
  if (!grantsByRole(app)) {
    missing.push(
      'sign-in with role grants, since a command runs only for a role granted it ' +
        "(auth: { roles: { staff: { read: true, commands: ['…'] } } }, and BETTER_AUTH_SECRET in the environment)",
    );
  }
  return `Business commands need ${missing.join(', and ')}.`;
}

/**
 * The machines a command's writes meet (appMachine.ts): each table it writes
 * that has one, and — when the command is a verb of its target's — the states
 * it runs from and those it may leave the target in. A command that is a verb
 * runs only from a state that lists it; any write of a machine's column moves
 * along an edge of the graph (businessCommandExecution.ts).
 */
function commandMachine(
  app: AppDef,
  schema: DatabaseSchema,
  id: string,
  command: AnyBusinessCommand,
  logical: (local: string) => string,
): CommandMachine | undefined {
  const tables = new Map<
    string,
    {
      column: string;
      since?: string;
      start: string;
      entry: ReadonlySet<string>;
      moves: Map<string, Set<string>>;
      frozen: ReadonlyMap<string, string>;
      by?: Map<string, Map<string, Set<string>>>;
    }
  >();
  for (const local of command.write) {
    const machine = app.resources?.[logical(local)]?.machine;
    if (!machine) continue;
    const moves = new Map<string, Set<string>>();
    for (const edge of machine.edges) {
      const next = moves.get(edge.from) ?? new Set<string>();
      for (const to of edge.to) next.add(to);
      moves.set(edge.from, next);
    }
    const by = new Map<string, Map<string, Set<string>>>();
    for (const state of machine.states)
      for (const move of state.by ?? []) {
        const role = by.get(move.role) ?? new Map<string, Set<string>>();
        role.set(state.name, new Set([...(role.get(state.name) ?? []), ...move.to]));
        by.set(move.role, role);
      }
    tables.set(local, {
      column: machine.column,
      ...(machine.since ? { since: machine.since } : {}),
      start: machine.states[0].name,
      entry: new Set(machine.entry ?? []),
      moves,
      frozen: new Map(machine.states.filter((state) => state.freeze).map((state) => [state.name, state.label])),
      ...(by.size ? { by } : {}),
    });
  }
  const own = app.resources?.[logical(command.target)]?.machine;
  const edges = own?.edges.filter((edge) => edge.command === id) ?? [];
  /* A timer's command runs from the state that waits on it. */
  const timed = own?.states.filter((state) => (state.after ?? []).some((timer) => timer.command === id)).map((state) => state.name) ?? [];
  const carried = carriedMachines(app, schema, id, command, logical);
  const frozenWhen = new Map<string, { text: string; said: string }>();
  for (const local of new Set([...command.write, command.target])) {
    const resource = app.resources?.[logical(local)];
    const frozenText = frozenCondition(resource?.frozen);
    if (frozenText === undefined) continue;
    if (frozenExcept(resource?.frozen).includes(id)) continue;
    frozenWhen.set(local, {
      text: frozenText,
      said: frozenWhenWords(resource!, schema.tables.find((table) => table.id === logical(local))?.name ?? logical(local)),
    });
  }
  if (!tables.size && !edges.length && !timed.length && !frozenWhen.size) return undefined;
  const destinations = new Map<string, Set<string>>();
  for (const edge of edges) {
    const next = destinations.get(edge.from) ?? new Set<string>();
    for (const to of edge.to) next.add(to);
    destinations.set(edge.from, next);
  }
  const verb =
    edges.length || timed.length ? { from: new Set([...edges.map((edge) => edge.from), ...timed]), to: destinations } : undefined;
  return Object.freeze({
    tables,
    ...(verb ? { verb } : {}),
    ...(carried.length ? { carried } : {}),
    ...(frozenWhen.size ? { frozenWhen } : {}),
  });
}

/**
 * The machines as this actor's writes meet them: a service principal holding
 * a role a state's `by` names may also make that state's moves no verb makes
 * (a contract's term ending, moved by the sales clock); anyone else, only the
 * graph's verbs.
 */
function machineFor(machine: CommandMachine, actor: BusinessCommandActor): CommandMachine {
  if (actor.kind !== 'service' || ![...machine.tables.values()].some((table) => table.by)) return machine;
  const tables = new Map(
    [...machine.tables].map(([local, table]) => {
      const held = table.by && actor.roles.filter((role) => table.by!.has(role));
      if (!held?.length) return [local, table] as const;
      const moves = new Map([...table.moves].map(([from, to]) => [from, new Set(to)]));
      for (const role of held) for (const [from, to] of table.by!.get(role)!) moves.set(from, new Set([...(moves.get(from) ?? []), ...to]));
      return [local, Object.freeze({ ...table, moves })] as const;
    }),
  );
  return Object.freeze({ ...machine, tables });
}

/**
 * A verb of another record's machine that names this command, on rows that
 * point at the command's record (a payment's `pending: { on: { cancelOrder:
 * 'voided' } }`), says those rows move with it: cancelling the order voids its
 * pending payment, in the same transaction, with no handler code. Each such
 * machine is judged here: the command writes its table, names its records,
 * reaches its rows by one reference, and each state that lists it moves to one
 * state, unconditionally. A machine whose rows do not point at the record (a
 * purchase order, named by `receiveLine` on one of its lines) is the
 * handler's to move: its verb only says where the handler may take it.
 */
function carriedMachines(
  app: AppDef,
  schema: DatabaseSchema,
  id: string,
  command: AnyBusinessCommand,
  logical: (local: string) => string,
): NonNullable<CommandMachine['carried']> {
  const target = logical(command.target);
  const carried: NonNullable<CommandMachine['carried']>[number][] = [];
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    const edges = name === target ? [] : (resource.machine?.edges.filter((edge) => edge.command === id) ?? []);
    if (!edges.length) continue;
    const references = schema.foreignKeys.filter((key) => key.from.table === name && key.to.table === target);
    if (!references.length) continue;
    const at = `The machine of "${name}" moves with command "${id}" (${edges.map((edge) => `${edge.from} → ${edge.to.join(' or ')}`).join(', ')})`;
    if (references.length > 1)
      invalid(
        `${at}, and "${name}" has ${references.length} references to "${target}"; its rows move with the record they point at by one.`,
      );
    if (command.targets === 'none') invalid(`${at}, which names no record for its rows to move with.`);
    const local = command.write.find((candidate) => logical(candidate) === name);
    if (local === undefined) invalid(`${at}, so the command writes "${name}": add it to write.`);
    for (const edge of edges) {
      if (edge.to.length !== 1 || edge.fixed)
        invalid(
          `${at}: from "${edge.from}" it moves to one state, unconditionally — no "when" or "bulk", and not ${edge.to.join(' or ')}.`,
        );
    }
    const machine = resource.machine!;
    carried.push(
      Object.freeze({
        table: local!,
        column: machine.column,
        reference: Object.freeze({ from: references[0].from.columns, to: references[0].to.columns }),
        moves: new Map(edges.map((edge) => [edge.from, edge.to[0]])),
        done: new Set([...machine.states.filter((state) => state.final).map((state) => state.name), ...edges.map((edge) => edge.to[0])]),
      }),
    );
  }
  return carried;
}

/** What the App calls a command where it shows it: the label of the action that runs it, else the id as words. */
function commandLabel(app: AppDef, id: string): string {
  for (const resource of Object.values(app.resources ?? {}))
    for (const action of resource.actions ?? []) if (action.command?.id === id && action.label) return action.label;
  return humanName(id);
}

type AccessOf = (roles: readonly string[]) => ReturnType<typeof resolveAppAccess>;
type LookupReader = NonNullable<BusinessCommandAuthorization['lookupTables']>;

/* Per binding's reader and per resolved access (itself kept per set of roles), so a command run twice narrows once. */
const narrowed = new WeakMap<LookupReader, WeakMap<object, LookupReader>>();

/**
 * A lookup's reader as the actor reads a tenant's own tables: each one a role's column rule narrows keeps the columns
 * the rule reads and its key (a `get` names the row by it), so a where, an order or a row never reaches another. The
 * same rule a generic read of that table is held to; reference data is not narrowed (the binding's own comment).
 *
 * `lifted` is what a resource's `hidden` cut from that rule (appAccess.ts). Hidden keeps a column from people, not from
 * the server code an author wrote — the handler's `db` reads it, and so does the record a lookup acts on — so a
 * member's lookup reads it back through `sources` too: a vendor's reference kept from every reader is the one thing
 * the outside call needs. A visitor's lookup shows the visitor what it finds, so it is given none.
 */
function narrowedLookup(
  reader: LookupReader,
  tenantOwned: readonly Readonly<{ source: string; local: string; logical: string }>[],
  fields: ReturnType<typeof resolveAppAccess>['fields'],
  lifted?: ReturnType<typeof resolveAppAccess>['hidden'],
): LookupReader {
  if (!fields || !tenantOwned.some((table) => fields.get(table.logical))) return reader;
  let byAccess = narrowed.get(reader);
  if (!byAccess) narrowed.set(reader, (byAccess = new WeakMap()));
  const known = byAccess.get(fields);
  if (known) return known;
  const catalogs: Record<string, CommandCatalog> = { ...reader.catalogs };
  const columns = new Map<string, readonly string[]>();
  for (const { source, local, logical } of tenantOwned) {
    const seen = fields.get(logical)?.read;
    if (!seen) continue;
    const table = catalogs[source][local];
    const back = lifted?.get(logical);
    const keep = (column: string) => seen.has(column) || back?.has(column) === true || table.key.includes(column);
    const meta = Object.freeze({ ...table.meta, columns: table.meta.columns.filter((column) => keep(column.name)) });
    catalogs[source] = Object.freeze({
      ...catalogs[source],
      [local]: Object.freeze({
        ...table,
        meta,
        kinds: Object.freeze(Object.fromEntries(Object.entries(table.kinds).filter(([column]) => keep(column)))),
      }),
    });
    columns.set(`${source}\u0000${local}`, Object.freeze(meta.columns.map((column) => column.name)));
  }
  const result: LookupReader = Object.freeze({
    catalogs: Object.freeze(catalogs),
    logical: reader.logical,
    ...(reader.files ? { files: reader.files } : {}),
    columns: (source: string, local: string) => columns.get(`${source}\u0000${local}`),
  });
  byAccess.set(fields, result);
  return result;
}

/**
 * One resolution per set of roles for an authorizer's life: its App and
 * catalog are captured and never change, and a resolution walks every
 * readable resource's columns once a role says `fields`. Asked afresh for
 * each command, table and role, a large tenant App spent minutes at
 * startup and looked hung. A deployment binds several authorizers over the
 * same captured App and catalog (the tenant's, the platform's), so the
 * resolutions are kept with those two and shared, and go when they do.
 */
const resolutions = new WeakMap<DatabaseSchema, WeakMap<AppDef, Map<string, ReturnType<typeof resolveAppAccess>>>>();
/** Test-only: how many sets of roles were resolved rather than reused. */
export const accessCounters = { resolved: 0 };
function accessMemo(app: AppDef, schema: DatabaseSchema): AccessOf {
  let resolved: Map<string, ReturnType<typeof resolveAppAccess>> | undefined;
  if (isCapturedTenantData(app) && isCapturedTenantData(schema)) {
    let byApp = resolutions.get(schema);
    if (!byApp) resolutions.set(schema, (byApp = new WeakMap()));
    resolved = byApp.get(app);
    if (!resolved) byApp.set(app, (resolved = new Map()));
  } else resolved = new Map();
  return (roles) => {
    const key = JSON.stringify([...roles].sort());
    let access = resolved.get(key);
    if (!access) {
      accessCounters.resolved++;
      resolved.set(key, (access = resolveAppAccess(app, schema, roles)));
    }
    return access;
  };
}

/**
 * The roles that edit a table a command writes with no word on which of its
 * columns they edit: a role edits in place what its `fields` rule lists, and
 * a machine's column is its graph's, so a role with neither could move what
 * the command's invariant holds.
 */
function unboundedEditors(app: AppDef, schema: DatabaseSchema, table: string, accessOf: AccessOf): string[] {
  if (app.resources?.[table]?.machine) return [];
  const all = findTable(schema, table)?.columns.length ?? 0;
  return Object.keys(app.auth?.roles ?? {}).filter((role) => {
    const access = accessOf([role]);
    // A role that only appends to the table edits nothing in it.
    if (!access.writable.has(table) || access.appendOnly?.has(table)) return false;
    const written = access.fields?.get(table)?.write;
    return !written || written.size >= all;
  });
}

/* A table a command writes may also be edited in place, by the roles granted
   that, once the author has said which of its columns the roles edit — a
   role's `fields` rule — or given it a machine, whose column only its verbs
   move. Without either word, a role's edit could move what the command's
   invariant holds, so the pair is refused, naming the ways out. */
function editedWithoutOwnership(id: string, table: string, roles: readonly string[], accessOf: AccessOf): string {
  const fixes = roles.map((role) => {
    const rest = [...accessOf([role]).writable].filter((other) => other !== table);
    return `role "${role}": write: ${rest.length ? `[${rest.map((name) => `'${name}'`).join(', ')}]` : 'false'}`;
  });
  return (
    `Command "${id}" writes "${table}", which ${roles.length === 1 ? 'role' : 'roles'} ${roles.map((role) => `"${role}"`).join(', ')} ` +
    `also ${roles.length === 1 ? 'edits' : 'edit'} in place [command-and-edit]. Say which of its columns the ${roles.length === 1 ? 'role edits' : 'roles edit'}, ` +
    `fields: { ${table}: { read: [...], write: [...] } } in the role, or give "${table}" a machine whose verbs move its state; ` +
    `or leave "${table}" to commands (${fixes.join('; ')}).`
  );
}

/** Metadata and grants only. No connection is opened and no writer is created.
 * The private owner must attest managedOwnership; this cannot establish it. */
export function createBusinessCommandAuthorizer(input: BusinessCommandAuthorizationOptions): Readonly<{
  authorize(id: string, actor: BusinessCommandActor): BusinessCommandAuthorization;
  /** Whether a signed-in form runs this command: then it creates its rows, and its envelope names no key. */
  creates(id: string): boolean;
}> {
  let options: BusinessCommandAuthorizationOptions;
  let app: AppDef, schema: DatabaseSchema, registry: BusinessCommandRegistry;
  let managed: Readonly<Record<string, string>> | undefined;
  try {
    options = tenantOptions(input, [
      'app',
      'registry',
      'schema',
      'connectionFor',
      'writableConnection',
      'transactionalConnection',
      'managedOwnership',
      'visitorAccess',
      'peopleByAccount',
    ]) as unknown as BusinessCommandAuthorizationOptions;
    app = captureTenantData(options.app);
    schema = captureTenantData(options.schema);
    managed = options.managedOwnership === undefined ? undefined : captureTenantData(options.managedOwnership);
    for (const callback of [options.connectionFor, options.writableConnection, options.transactionalConnection]) {
      if (typeof callback !== 'function' || isProxy(callback)) throw new Error();
    }
    // Registry members are genuine defineCommand instances containing trusted
    // code. Inspect only the registry's data descriptors, not that code's data.
    if (!options.registry || typeof options.registry !== 'object' || isProxy(options.registry)) throw new Error();
    const declarations = tenantOptions(options.registry, Object.keys(Object.getOwnPropertyDescriptors(options.registry)));
    registry = defineCommands(declarations as BusinessCommandRegistry);
    if (managed !== undefined) {
      tenantRecord(managed);
      for (const [resource, column] of Object.entries(managed)) {
        const table = findTable(schema, resource);
        if (!table || table.isView || typeof column !== 'string' || !table.columns.some((field) => field.name === column))
          throw new Error();
      }
    }
  } catch {
    return invalid('Business command authorization requires valid captured server metadata.');
  }
  const { connectionFor, writableConnection, transactionalConnection } = options;
  const synchronous = <T>(value: T): T => {
    if (isPromise(value)) {
      void Promise.prototype.then.call(value, undefined, () => {});
      invalid('Business command metadata callbacks must be synchronous.');
    }
    return value;
  };
  const connectionAt = (resource: string): string => {
    const value = synchronous(connectionFor(resource));
    if (typeof value !== 'string' || !value.trim()) invalid('Business commands require a valid source connection.');
    return value;
  };
  if (!grantsByRole(app) || !app.sources || !homeSourceOf(app)) invalid(missingCommandRequirements(app));
  // Normal App validation includes all inactive roles, root ceilings and the
  // complete-readable-PK rule. Managed ownership never relaxes any of these.
  const accessOf = accessMemo(app, schema);
  /* What a signed-out visitor reads (`auth.public`), resolved once: a tenant App's public lookup reads under it. */
  let visitorAccess: ReturnType<typeof resolveAppAccess> | undefined;
  const publicAccess = () => {
    if (visitorAccess) return visitorAccess;
    const granted = resolveAppAccess(app, schema, [], 'public');
    /* A tenant host narrows it as it narrows a public read (tenantVisibleFields); a tenant App's public lookup with
       no host to say so reads nothing rather than the columns the host would have hidden. */
    if (app.auth?.rows === 'tenant' && typeof options.visitorAccess !== 'function') throw new AppAccessDenied();
    return (visitorAccess = options.visitorAccess ? options.visitorAccess(granted) : granted);
  };
  const declaredRoles = Object.keys(app.auth!.roles!);
  accessOf(declaredRoles);
  /* Each declared role's command grants, read once. `appCommandGrants`
     re-reads and re-checks the App's whole policy on every call, and the
     App here is a captured, frozen copy that cannot change after it checked
     out: asked per command and role, and again per request, a large tenant
     App spent most of its startup re-checking the same grants. A role the
     App does not declare grants nothing, as there. */
  const commandsOf = new Map(declaredRoles.map((role) => [role, appCommandGrants(app, [role])]));
  const granted = (roles: readonly string[], id: string) => roles.some((role) => commandsOf.get(role)?.has(id) === true);
  const allGranted = appCommandGrants(app, declaredRoles);
  for (const id of allGranted) {
    if (!Object.hasOwn(registry, id)) invalid(`Access grants an unregistered command: "${id}".`);
  }
  const rootCeiling = resourceCeiling(app);
  const rootRead = new Set(rootCeiling.read),
    rootWrite = new Set(rootCeiling.write);
  /* A public command that creates records (targets: 'none') runs only through a
     public door under a public principal with no role. A public command that
     targets one existing record (targets: 'one') may also be granted to staff
     roles so one state-machine verb serves both visitors and operators. */
  for (const [id, command] of Object.entries(registry)) {
    if (command.public && command.targets === 'none' && allGranted.has(id)) {
      invalid(`Command "${id}" is public and cannot also be granted to a role.`);
    }
  }
  const forms = appCommandOccurrences(app)
    .filter((occurrence) => occurrence.surface === 'form')
    .map(({ view, form, reference }) => [view, form, reference.id] as const);
  /* A public form's principal runs the form's commands and nothing else: its
     own, and on a form saved each step, each step's. */
  const publicForms = new Map<string, Set<string>>();
  for (const [view, form, id] of forms) if (form.public) publicForms.set(view, (publicForms.get(view) ?? new Set()).add(id));
  /* A public page is a door of the same kind (http/pageCommandRoutes.ts): its principal runs the public commands the
     page names, and nothing else. The App's check already refused a public page naming any other. */
  for (const [view, served] of Object.entries(app.views)) {
    const page = (served as { page?: { public?: true; commands?: readonly string[] } }).page;
    if (page?.public !== true) continue;
    for (const id of page.commands ?? [])
      if (registry[id]?.public === true) publicForms.set(view, (publicForms.get(view) ?? new Set()).add(id));
  }
  /* A command that names no record (`targets: 'none'`) creates its rows: a
     signed-in form's, a public form's, or a job's that runs at a time rather
     than on a record. Its envelope carries an empty key, and nothing else's may. */
  const creating = new Set(
    Object.entries(registry)
      .filter(([, command]) => command.targets === 'none')
      .map(([id]) => id),
  );
  /* What a role granted the command must still read of its target, whatever
     narrows it — the role's "fields", the resource's own, `hidden`: the
     revision its form submits and every column its `when` judges, or
     preparing and a refusal would say them. */
  const judgedColumnsReadable = (id: string, command: AnyBusinessCommand) => {
    const resource = logicalResource(app, command.source, command.target);
    const table = findTable(schema, resource);
    if (!table) return;
    /* The command's `when`, and each input's that asks it only of some records: read where a granted role
       narrows the target's columns, as before. A `record.<ref>.<column>` part reads the reference on the target,
       each reference after it on the table it crosses, and its last column on the table it ends on. */
    let judged: Array<{ text: string; said: string }> | undefined;
    const judgedOf = () =>
      (judged ??= [
        ...(command.when === undefined ? [] : [{ text: command.when, said: '"when"' }]),
        ...command.fields.flatMap((field) =>
          field.type !== 'group' && field.type !== 'lines' && field.when !== undefined
            ? recordComparisons(field.when).map((text) => ({ text, said: `input "${field.name}"'s "when"` }))
            : [],
        ),
      ]);
    /* Its own columns, and those under the rollups and computed columns it derives (commandWhen.ts): a `when`
       the command's own binding refuses is said there, with its reason. What a condition reads is the
       command's, not a role's, so it is compiled once and each granted role's columns judged against it:
       compiled again for every role, a large App's ten roles made it a tenth of startup. */
    const logicalOf = (local: string) => logicalResource(app, command.source, local);
    let derived: ReturnType<typeof withDerived> | undefined | null;
    const readsOf = new Map<string, ReadonlyArray<{ local: string; reads: readonly string[] }> | undefined>();
    const readsBy = (text: string): ReadonlyArray<{ local: string; reads: readonly string[] }> | undefined => {
      if (readsOf.has(text)) return readsOf.get(text);
      let reads: Array<{ local: string; reads: readonly string[] }> | undefined;
      try {
        if (derived === undefined) {
          const stated = withMachineStates(app, schema);
          const footprint = commandCatalog(stated, command.read, logicalOf);
          derived = footprint ? withDerived(footprint, app, stated, logicalOf) : null;
        }
        if (derived) {
          const end = recordPartEnd(derived, command.target, text);
          reads = [{ local: end.table, reads: compileWhen(derived[end.table], end.comparison, new Date(), ANYONE).reads }];
          if (end.path) {
            const { segments, crossed } = end.path;
            reads.push({ local: command.target, reads: [segments[0]] });
            for (const [index, local] of crossed.slice(0, -1).entries()) reads.push({ local, reads: [segments[index + 1]] });
          }
        }
      } catch {
        reads = undefined;
      }
      readsOf.set(text, reads);
      return reads;
    };
    for (const role of declaredRoles) {
      if (!granted([role], id)) continue;
      const fields = accessOf([role]).fields;
      if (!fields) continue;
      for (const { text, said } of judgedOf()) {
        for (const { local, reads } of readsBy(text) ?? []) {
          const named = logicalOf(local);
          const seen = fields.get(named)?.read;
          if (seen && reads.some((column) => !seen.has(column))) {
            invalid(
              `Command "${id}" is granted to role "${role}", which does not read a column of "${named}" its ${said} judges ` +
                '(a "fields" rule or "hidden" leaves it out). Let the role read it, or judge the state in the handler.',
            );
          }
        }
      }
    }
    if (command.public && app.auth?.public) {
      const publicFields = resolveAppAccess(app, schema, [], 'public').fields;
      if (publicFields) {
        for (const { text, said } of judgedOf()) {
          for (const { local, reads } of readsBy(text) ?? []) {
            const named = logicalOf(local);
            const seen = publicFields.get(named)?.read;
            if (seen && reads.some((column) => !seen.has(column))) {
              invalid(
                `Public command "${id}" judges a column of "${named}" in its ${said} that "auth.public" does not read ` +
                  '(a "fields" rule or "hidden" leaves it out). Let "auth.public" read it, or judge the state in the handler.',
              );
            }
          }
        }
      }
    }
  };
  /* The command-and-edit conflicts are said together, across every command and role: each is a separate edit to
     the roles, and meeting them one a run (a table, then its revision column, then the next command's) was the
     slow part of wiring a second command into an App. */
  const conflicts: string[] = [];
  /* The tables whose reads are audited, by table id to the resource's name, as shared/appAccess.ts withAudited finds them. */
  const auditedIds = new Map<string, string>();
  const auditedPolicies = new Map<string, import('../../shared/appModel.js').ReadAuditPolicy>();
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    if (!resource.audit?.reads) continue;
    const table = findTable(schema, name) ?? tableNamed(schema, name);
    if (table) auditedIds.set(table.id, name);
    const policy = readAuditPolicyOf(resource.audit.reads);
    if (policy) auditedPolicies.set(name, policy);
  }
  const auditedTable = (logicalName: string): CommandAuditedTable | undefined => {
    const table = auditedIds.size ? findTable(schema, logicalName) : undefined;
    const resource = table && auditedIds.get(table.id);
    return resource === undefined ? undefined : Object.freeze({ resource, table: logicalName });
  };
  const bindings = new Map(
    Object.entries(registry).map(([id, command]) => {
      if (!Object.hasOwn(app.sources!, command.source)) invalid(`Command "${id}" has an unknown source.`);
      /* A member of the team is a tenant's: a membership the server can read, and a team its members may list. */
      const memberInput = command.fields.find((field) => field.type === 'text' && field.format === 'member');
      if (memberInput && !isTenantApp(app))
        invalid(
          `Command "${id}" input "${memberInput.name}" [command-member] names a member of the team, and App "${app.id}" has no team: ` +
            "field.member() is a tenant App's (auth.rows: 'tenant'), whose members it names. Ask a field.reference() to the App's people table instead.",
        );
      if (memberInput && app.auth?.tenancy?.team === false)
        invalid(
          `Command "${id}" input "${memberInput.name}" [command-member] names a member of the team, and auth.tenancy.team is false: ` +
            'its members may not list who else is a member, so the form could offer no one, and an id typed in would tell whether it is one. ' +
            "Leave team on, or ask a field.reference() to the App's people table.",
        );
      const logical = (local: string) => logicalResource(app, command.source, local);
      const read = Object.freeze(command.read.map(logical)),
        write = Object.freeze(command.write.map(logical));
      /* What the caller must read for the grant to hold: the footprint less what
       the command reads under its own authority (`elevate`). Under row policy
       the handler's reads are the actor's rows (scopedBusinessCommandAccess.ts),
       so there is no authority of the command's own to read under: refused. */
      const callerReads = Object.freeze(callerRead(command).map(logical));
      if (command.elevate && app.auth?.rows === 'policy') {
        invalid(
          `Command "${id}" elevates its read of ${command.elevate.read.map((table) => `"${table}"`).join(', ')}, but the App's rows are its policy's: ` +
            "a handler reads the caller's rows there, so no read is elevated. Grant the role the table, or drop elevate.",
        );
      }
      /* A column rule on a table the command reads — a role's, the
       resource's own, `hidden` — narrows the generic reads of those it binds:
       lists, records, the API, history. It never narrows the handler's `db`,
       which is the App's own server code reading its footprint as a service
       does (in a tenant App too: tenantCommandTransaction.ts); what reaches
       the actor is the command's declared output, the author's to shape. So
       a rule is kept (Commons hides members' emails from each other; a leads
       desk keeps the SSN from a salesperson) wherever the command itself
       cannot show what it hides:
         - a role granted the command still reads the target's revision and
           the columns its `when` judges, or preparing and a refusal would
           say them;
         - `initial` and `availability`, whose answers reach the actor as a
           prefilled form and a button, are given the target as the actor
           reads it (commandActorColumns.ts);
         - a generic write never names a column only commands change.
       A public command never runs under a role, so a role's rule on the
       table it creates rows in is the point. */
      if (!command.public || command.targets === 'one') judgedColumnsReadable(id, command);
      /* Named with the rule: a command reads and writes only within the
       resources' own ceilings, and its target is always written. */
      for (const table of read) {
        if (!rootRead.has(table) || !findTable(schema, table)) {
          invalid(
            `Command "${id}" reads "${table}", which is outside the App's resource ceiling [outside-ceiling]: ` +
              `a command reads only resources the App declares. Declare resources.${table}, or drop it from the command's footprint.`,
          );
        }
      }
      /* A target's revision is its non-null integer `version` column when it has one, else the row's digest (commandRevision.ts). */
      const targetId = logical(command.target);
      const versionField = command.targets === 'none' ? undefined : versionColumn(findTable(schema, targetId)?.columns);
      for (const table of write) {
        const meta = findTable(schema, table);
        if (meta?.isView) invalid(`Command "${id}" writes "${table}", which is a view: a command writes tables.`);
        if (!rootWrite.has(table) || meta?.isView !== false) {
          invalid(
            `Command "${id}" ${table === logical(command.target) ? 'targets' : 'writes'} "${table}", which is outside the App's write ceiling [outside-ceiling]: ` +
              `a command's target and every table it writes need access: 'write' on their resource. Give resources.${table}.access: 'write'.`,
          );
        }
        /* A generic write is the in-place edit itself, held to the role's own
         editor rules by its handler: no invariant of its own to protect. */
        /* A flow's own command writes only the columns the App lists in `flows.set`, held to the App's validation: no invariant of its own either. */
        const generic = genericWriteOf(command) !== undefined || flowCommandOf(command) !== undefined;
        const editors = generic ? [] : unboundedEditors(app, schema, table, accessOf);
        if (editors.length) conflicts.push(editedWithoutOwnership(id, table, editors, accessOf));
        /* The revision a command's form was prepared at is the command's to
         move: an in-place edit that could set it back would let a stale form
         through, or refuse every fresh one. */
        if (table === logical(command.target) && versionField !== undefined) {
          const editing = Object.keys(app.auth?.roles ?? {}).filter(
            (role) =>
              accessOf([role]).fields?.get(table)?.write.has(versionField) ||
              (accessOf([role]).writable.has(table) && !accessOf([role]).appendOnly?.has(table) && !accessOf([role]).fields?.get(table)),
          );
          if (editing.length) {
            const said = editing.map((role) => `"${role}"`).join(', ');
            conflicts.push(
              `Command "${id}" keeps its revision in "${versionField}" of "${table}", which ${editing.length === 1 ? 'role' : 'roles'} ${said} also ${editing.length === 1 ? 'edits' : 'edit'} in place [command-and-edit]. ` +
                `Leave "${versionField}" out of the role's fields write: a table's non-null integer "version" column is its revision, which only commands move.`,
            );
          }
        }
        /* A plain import is the generic insert, many times: it would go around
         the command that owns these rows unless a machine says where a new
         one starts and how it moves. */
        const plain = plainImportTargets(app).find((target) => target.resource === table);
        if (plain && !generic && !app.resources?.[table]?.machine) {
          invalid(
            `${plain.at} imports rows into "${table}", which command "${id}" writes. Give "${table}" a machine, whose first state a new row starts in, ` +
              `name the command each row runs, as import: { command, match: ['…'] }, or drop "import".`,
          );
        }
      }
      const resource = logical(command.target),
        connection = connectionAt(resource);
      const keyColumns = Object.freeze(
        schema.tables
          .find((table) => table.id === resource)!
          .columns.filter((column) => column.primaryKey)
          .map((column) => column.name),
      );
      if (!keyColumns.length) invalid(`Command "${id}" requires a target with a primary key.`);
      if (read.some((table) => connectionAt(table) !== connection)) invalid(`Command "${id}" spans physical database connections.`);
      if (synchronous(writableConnection(connection)) !== true || synchronous(transactionalConnection(connection)) !== true) {
        invalid(`Command "${id}" requires a writable source with transaction support.`);
      }
      // What its handler's `db` and the target's read are built on, and what
      // the command says of its target, judged against it now rather than on
      // the first request.
      const stated = withMachineStates(app, schema);
      const catalog = zonedCatalog(
        withSaying(
          withDerived(
            commandCatalog(stated, command.read, logical) ?? invalid(`Command "${id}" reads outside the application resource ceiling.`),
            app,
            stated,
            logical,
          ),
          app,
          stated,
          logical,
        ),
        appZone(app.ui),
      );
      const target = catalog[command.target];
      /* `me` is the actor at run time (whenPerson): judged here as someone signed in, with a row where the
         command reads the people table, so a `me` no actor could be — on a reference to another table — is
         refused now rather than on the first request. */
      const found = peopleIn(app, schema, catalog).people;
      const someone: QueryPerson = { email: 'someone@example.invalid', ...(found ? { person: { table: found.id, key: 0 } } : {}) };
      const tenancy = app.auth?.tenancy;
      const shared = new Set(tenancy?.shared ?? []);
      const member: QueryPerson =
        tenancy?.profile === undefined ? someone : { ...someone, tenant: Object.fromEntries([...shared].map((column) => [column, null])) };
      if (command.when !== undefined) {
        try {
          compileWhen(target, command.when, new Date(), command.realm === 'platform' ? someone : member);
        } catch (error) {
          // A `me` on a reference is the actor's row only where the command reads the people table, as a handler's `me` is.
          const hint =
            !found && app.auth?.me && /\bme\b/.test((error as Error).message)
              ? " Add the people table (auth.me) to the command's reads."
              : '';
          invalid(`Command "${id}" when: ${(error as Error).message}${hint}`);
        }
      }
      /* An input's `when` and its default may read the tenant's shared profile (`tenant.<column>`) and follow the
         target's references (`record.<ref>.<column>`, commandWhen.ts recordPathEnd): each column a listed one, each
         reference one to a table the command reads, judged now. A member reads its tenant's columns as nulls here. */
      const tenantProblem = (column: string): string | undefined =>
        tenancy?.profile === undefined
          ? `reads "tenant.${column}", and the App has no auth.tenancy.profile [tenant-shared-column].`
          : command.realm === 'platform'
            ? `reads "tenant.${column}" in the platform realm, where no tenant is meant [tenant-shared-column].`
            : shared.has(column)
              ? undefined
              : `reads "tenant.${column}", and auth.tenancy.shared does not list "${column}" [tenant-shared-column].`;
      for (const field of command.fields) {
        if (field.type === 'group' || field.type === 'lines') continue;
        const start =
          typeof field.default === 'object' && field.default !== null ? (field.default as { record?: string; tenant?: string }) : undefined;
        try {
          if (start?.tenant !== undefined) {
            const problem = tenantProblem(start.tenant);
            if (problem) throw new Error(problem);
          }
          if (start?.record?.includes('.')) recordPathEnd(catalog, command.target, start.record);
        } catch (error) {
          invalid(`Command "${id}" input "${field.name}" default ${(error as Error).message}`);
        }
        // An option's `when` reads the tenant alone (command.ts optionWhen): its columns judged as a field's are.
        for (const option of field.type === 'choice' || field.type === 'choices' ? field.options : [])
          for (const column of option.when === undefined ? [] : draftNames(option.when, 'when').tenant) {
            const problem = tenantProblem(column);
            if (problem) invalid(`Command "${id}" input "${field.name}" option ${JSON.stringify(option.value)} when: ${problem}`);
          }
        if (field.when === undefined) continue;
        try {
          for (const column of draftNames(field.when, 'when').tenant) {
            const problem = tenantProblem(column);
            if (problem) throw new Error(problem);
          }
          for (const comparison of recordComparisons(field.when)) {
            const end = recordPartEnd(catalog, command.target, comparison);
            compileWhen(catalog[end.table], end.comparison, new Date(), member);
          }
        } catch (error) {
          invalid(`Command "${id}" input "${field.name}" when: ${(error as Error).message}`);
        }
      }
      // A lookup reads the App's other sources before the transaction: judged
      // like a read — inside the root ceiling — and held to the App's own rule
      // for lookups (commandLookupRules.ts). A tenant's own table it looks up is
      // narrowed by the actor's column rule when the command is authorized.
      let lookup:
        | Readonly<{
            tables: readonly string[];
            reader: NonNullable<BusinessCommandAuthorization['lookupTables']>;
            /** The tenant's own tables it looks up, which the actor's column rule narrows (narrowedLookup). */
            tenantOwned: readonly Readonly<{ source: string; local: string; logical: string }>[];
            /** Every table it looks up: a visitor's column rule narrows them all, reference data too. */
            every: readonly Readonly<{ source: string; local: string; logical: string }>[];
          }>
        | undefined;
      if (command.sources) {
        const problem = commandLookupProblem(app, id, command.sources, command.realm);
        if (problem) throw new CommandLookupRefusal(problem);
        const sources = command.sources;
        /* Each looked-up file resource, the rule the handler's readFile holds it to: one cap whichever phase reads it. */
        const lookupFiles = new Map<string, CommandFileRule>();
        const catalogs: Record<string, CommandCatalog> = {},
          tables: string[] = [],
          tenantOwned: { source: string; local: string; logical: string }[] = [],
          every: { source: string; local: string; logical: string }[] = [];
        for (const [source, locals] of Object.entries(sources)) {
          const named = (local: string) => logicalResource(app, source, local);
          for (const local of locals) {
            const looked = named(local),
              table = findTable(schema, looked);
            if (!rootRead.has(looked) || !table)
              invalid(`Command "${id}" looks up "${looked}", which is outside the application resource ceiling.`);
            // A lookup of reference data is the handler's own read, before its
            // transaction: a column rule never narrows it (as above). A tenant's
            // own table is read as the person could read it, column rule and all.
            tables.push(looked);
            every.push({ source, local, logical: looked });
            const file = app.resources?.[looked]?.file;
            if (file) {
              const most = file.maxBytes ?? FILE_MAX_BYTES_DEFAULT;
              lookupFiles.set(
                `${source}\u0000${local}`,
                Object.freeze({
                  ...file,
                  table: local,
                  resource: looked,
                  maxBytes: isTenantApp(app) ? Math.min(most, TENANT_FILE_MOST) : most,
                }),
              );
            }
            if (app.auth?.rows === 'tenant' && app.resources?.[looked]?.owner === 'tenant')
              tenantOwned.push({ source, local, logical: looked });
          }
          catalogs[source] = zonedCatalog(
            commandCatalog(stated, locals, named) ?? invalid(`Command "${id}" looks up outside the application resource ceiling.`),
            appZone(app.ui),
          );
        }
        lookup = Object.freeze({
          tables: Object.freeze(tables),
          tenantOwned: Object.freeze(tenantOwned),
          every: Object.freeze(every),
          reader: Object.freeze({
            catalogs: Object.freeze(catalogs),
            logical(source: string, local: string): string {
              if (!Object.hasOwn(sources, source) || !sources[source].includes(local)) throw new AppAccessDenied();
              return logicalResource(app, source, local);
            },
            ...(lookupFiles.size ? { files: (source: string, local: string) => lookupFiles.get(`${source}\u0000${local}`) } : {}),
          }),
        });
      }
      /* A lookup that only calls integrations, or reads nothing but its input, reads no source: its reader holds no table, only the target as it stands. */
      if (!lookup && (command.integrations || typeof command.lookup === 'function' || typeof command.prepare === 'function'))
        lookup = Object.freeze({
          tables: Object.freeze([]),
          tenantOwned: Object.freeze([]),
          every: Object.freeze([]),
          reader: Object.freeze({
            catalogs: Object.freeze({}),
            logical(): string {
              throw new AppAccessDenied();
            },
          }),
        });
      const machine = commandMachine(app, schema, id, command, logical);
      const auditedTables = new Map<string, CommandAuditedTable>();
      for (const local of Object.keys(catalog)) {
        const found = auditedTable(logical(local));
        if (found) auditedTables.set(local, found);
      }
      const auditedLookups = new Map<string, Map<string, CommandAuditedTable>>();
      for (const [source, locals] of Object.entries(command.sources ?? {}))
        for (const local of locals) {
          const found = auditedTable(logicalResource(app, source, local));
          if (found) auditedLookups.set(source, (auditedLookups.get(source) ?? new Map()).set(local, found));
        }
      const audited: CommandAudited | undefined =
        auditedTables.size || auditedLookups.size
          ? Object.freeze({
              tables: auditedTables,
              lookups: auditedLookups,
              ...(auditedPolicies.size ? { policies: auditedPolicies } : {}),
            })
          : undefined;
      /* A file resource it writes takes bytes only as an upload would: in its content column, within its cap. */
      const files = new Map<string, CommandFileRule>();
      /* Every file resource it reads or writes, the same rule: what `readFile` hands over is held to the cap a new
         row's bytes meet, so no file is read whole into a handler that an upload could not have put there. */
      const fileReads = new Map<string, CommandFileRule>();
      for (const local of new Set([...command.read, ...command.write])) {
        const file = app.resources?.[logical(local)]?.file;
        if (!file) continue;
        const most = file.maxBytes ?? FILE_MAX_BYTES_DEFAULT;
        const rule = Object.freeze({
          ...file,
          table: local,
          resource: logical(local),
          maxBytes: isTenantApp(app) ? Math.min(most, TENANT_FILE_MOST) : most,
        });
        fileReads.set(local, rule);
        if (command.write.includes(local)) files.set(local, rule);
      }
      /* Held files land in their resource through insertFile, which takes bytes only into a file resource's content. */
      for (const { field, path } of heldFileFields(command.fields))
        if ((field.type === 'files' || field.type === 'signature') && !files.has(field.from))
          conflicts.push(
            `Command "${id}" input "${path}" takes ${field.type === 'files' ? 'files' : 'a signature'} of "${field.from}", ` +
              `which holds no files: give resources.${logical(field.from)} a file: { content, name, … }.`,
          );
      return [
        id,
        {
          command,
          resource,
          connection,
          logical,
          read,
          callerReads,
          write,
          keyColumns,
          catalog,
          lookup,
          machine,
          audited,
          versionField,
          ...(appZone(app.ui) ? { timezone: appZone(app.ui) } : {}),
          words: commandWords(app),
          currency: app.ui?.currency ?? 'USD',
          ...peopleIn(app, schema, catalog, options.peopleByAccount === true || app.auth?.me?.by === 'account'),
          ...(files.size ? { files } : {}),
          ...(fileReads.size ? { fileReads } : {}),
        },
      ] as const;
    }),
  );
  if (conflicts.length) invalid([...new Set(conflicts)].join('\n'));
  return Object.freeze({
    creates: (id: string): boolean => creating.has(id),
    authorize(id: string, actor: BusinessCommandActor): BusinessCommandAuthorization {
      const binding = bindings.get(id);
      let identity: BusinessCommandActor;
      try {
        if (!actor || typeof actor !== 'object' || isProxy(actor)) throw new Error();
        const own = (key: keyof BusinessCommandActor) => {
          const descriptor = Object.getOwnPropertyDescriptor(actor, key);
          if (!descriptor?.enumerable || !('value' in descriptor)) throw new Error();
          return descriptor.value;
        };
        const optional = (key: 'kind' | 'form' | 'support' | 'email' | 'name' | 'accountName' | 'link' | 'scope') =>
          Object.hasOwn(actor, key) ? own(key) : undefined;
        const rawId = own('id');
        const rawAppId = own('appId');
        const rawRoles = own('roles');
        if (
          typeof rawId !== 'string' ||
          !rawId.trim() ||
          rawAppId !== app.id ||
          !Array.isArray(rawRoles) ||
          isProxy(rawRoles) ||
          Object.getPrototypeOf(rawRoles) !== Array.prototype
        )
          throw new Error();
        const roleKeys = Reflect.ownKeys(rawRoles);
        if (roleKeys.length !== rawRoles.length + 1) throw new Error();
        const roles: string[] = [];
        for (let i = 0; i < rawRoles.length; i++) {
          const desc = Object.getOwnPropertyDescriptor(rawRoles, i);
          if (!desc?.enumerable || !('value' in desc) || typeof desc.value !== 'string') throw new Error();
          roles.push(desc.value);
        }
        const rawLink = optional('link');
        const rawScope = optional('scope');
        const captured = {
          id: rawId,
          appId: rawAppId,
          roles: Object.freeze(roles),
          kind: optional('kind'),
          form: optional('form'),
          support: optional('support'),
          email: optional('email'),
          name: optional('name'),
          accountName: optional('accountName'),
          link: rawLink === undefined ? undefined : captureTenantData(rawLink),
          scope: rawScope === undefined ? undefined : captureTenantData(rawScope),
        };
        /* Who a person is, in words: a verified session's email and name. A
           public or service principal is nobody's account, so carrying
           either is malformed rather than quietly dropped. */
        const said = (value: unknown, max: number) =>
          value === undefined || (typeof value === 'string' && value.trim() !== '' && value.length <= max && !value.includes('\0'));
        if (
          !said(captured.email, 320) ||
          !said(captured.name, 200) ||
          !said(captured.accountName, 200) ||
          (captured.kind !== undefined &&
            (captured.email !== undefined || captured.name !== undefined || captured.accountName !== undefined))
        )
          throw new Error();
        // Inside a dealer, or not there at all: a marker that is anything but
        // true is malformed. A public or service principal is never inside one,
        // so the combination is refused rather than quietly ignored.
        if (captured.support !== undefined && (captured.support !== true || captured.kind !== undefined)) throw new Error();
        if (captured.link !== undefined && captured.kind !== 'link') throw new Error();
        // A token's row scope belongs to a signed-in account's token: a name and a key, nothing else.
        const scoped = captured.scope as BusinessCommandActor['scope'] | undefined;
        if (
          scoped !== undefined &&
          (captured.kind !== undefined ||
            !scoped ||
            typeof scoped !== 'object' ||
            [scoped.name, scoped.key].some((part) => typeof part !== 'string' || !part))
        )
          throw new Error();
        if (captured.kind === 'service') {
          // A declared service principal: the id its declaration derives,
          // the roles it declares, and no public form.
          if (captured.form !== undefined || !captured.roles.length || !SERVICE_ID.test(captured.id)) throw new Error();
        } else if (captured.kind === 'link') {
          // A link's holder: no roles, no form, the id its link derives, and a
          // link this App's resource declares (server/links/linkRoutes.ts).
          const held = captured.link as BusinessCommandActor['link'] | undefined;
          if (
            captured.form !== undefined ||
            captured.roles.length ||
            !held ||
            typeof held !== 'object' ||
            [held.id, held.name, held.resource, held.key].some((part) => typeof part !== 'string' || !part) ||
            captured.id !== `link:${held.id}` ||
            !Object.hasOwn(app.resources?.[held.resource]?.links ?? {}, held.name)
          )
            throw new Error();
        } else if (captured.kind !== undefined || captured.form !== undefined) {
          // A public principal is whole or nothing: the kind, the public form
          // it came through, no roles, and the id the form route derives.
          if (
            captured.kind !== 'public' ||
            typeof captured.form !== 'string' ||
            !publicForms.has(captured.form) ||
            captured.roles.length ||
            !isPublicActorId(captured.id, captured.form)
          )
            throw new Error();
        }
        // Rebuilt, not adopted: only these properties survive, so a forged extra
        // one on the caller's object reaches nothing below.
        identity = Object.freeze({
          id: captured.id,
          appId: captured.appId,
          roles: Object.freeze([...captured.roles]),
          ...(captured.kind === 'public'
            ? { kind: 'public' as const, form: captured.form as string }
            : captured.kind === 'service'
              ? { kind: 'service' as const }
              : captured.kind === 'link'
                ? (() => {
                    const held = captured.link as NonNullable<BusinessCommandActor['link']>;
                    return {
                      kind: 'link' as const,
                      link: Object.freeze({ id: held.id, name: held.name, resource: held.resource, key: held.key }),
                    };
                  })()
                : {}),
          ...(captured.support === true ? { support: true as const } : {}),
          ...(typeof captured.email === 'string' ? { email: captured.email } : {}),
          ...(typeof captured.name === 'string' ? { name: captured.name } : {}),
          ...(typeof captured.accountName === 'string' ? { accountName: captured.accountName } : {}),
          ...(scoped ? { scope: Object.freeze({ name: scoped.name, key: scoped.key }) } : {}),
        });
      } catch {
        throw new AppAccessDenied();
      }
      if (!binding) throw new AppAccessDenied();
      const insertOnly = new Map<string, string>();
      let lookupTables = binding.lookup?.reader;
      if (identity.kind === 'public') {
        /* No role, so no grant and no role ceiling: the command must be
           public and be the one the public form or page names. Its reads were
           bounded by the root ceiling at bind time; that is all a public handler gets. */
        if (binding.command.public !== true || publicForms.get(identity.form!)?.has(id) !== true) throw new AppAccessDenied();
        if (binding.command.targets === 'one') {
          /* A public command that targets one record may only target a resource open in auth.public.read;
             its refusal messages may only mention columns the public visitor is already allowed to read. */
          const visitor = publicAccess();
          if (!visitor.readable.has(binding.resource)) throw new AppAccessDenied();
          const seen = visitor.fields?.get(binding.resource)?.read;
          if (seen) issueTargetColumns(identity, seen);
        } else {
          issueTargetUnreadable(identity);
        }
        /* A tenant App's public lookup shows the visitor what it finds, so it reads what a visitor may (`auth.public`),
           never the command's own reads: a table the public grant does not open, or opens only by a record's key, is
           refused (tenantIntakePages.ts says so at startup), and every table it reads is narrowed to the visitor's
           columns. The tenant's rows it reads are the placed tenant's alone (tenantIntake.ts). */
        if (app.auth?.rows === 'tenant' && binding.lookup?.tables.length) {
          const visitor = publicAccess();
          if (binding.lookup.tables.some((table) => !visitor.readable.has(table) || visitor.byKey?.has(table))) throw new AppAccessDenied();
          lookupTables = narrowedLookup(binding.lookup.reader, binding.lookup.every, visitor.fields);
        }
      } else if (identity.kind === 'link') {
        /* No role either: the link is the grant. Only a command the link declares, on the resource it was minted on,
           one record at a time (the executor holds it to the link's own record); what it is told of that record is
           the link's `show`, and nothing of any other table. */
        const link = identity.link!;
        const declared = app.resources?.[link.resource]?.links?.[link.name];
        if (
          !declared?.commands?.includes(id) ||
          binding.resource !== link.resource ||
          (binding.command.targets ?? 'one') !== 'one' ||
          binding.command.public === true ||
          creating.has(id)
        )
          throw new AppAccessDenied();
        issueTargetColumns(identity, declared.show);
        issueReadColumns(identity, () => new Set());
      } else {
        // A generic write is granted where the role's editor could make the change; a flow's own command, to its runner alone.
        const generic = genericWriteOf(binding.command);
        const flow = flowCommandOf(binding.command);
        const publicOnly = binding.command.public === true && binding.command.targets === 'none';
        if (
          publicOnly ||
          !(flow
            ? identity.kind === 'service' && identity.id === `service:${flow.runAs}`
            : generic
              ? genericWriteEntitled(app, schema, identity.roles, generic)
              : granted(identity.roles, id))
        )
          /* An ordinary command the roles simply do not hold says so, by the label the App shows for it; the rest
             (a flow's, a public-only one, a generic write) keep the fixed sentence. */
          throw !flow && !generic && !publicOnly
            ? sayRefusal(new AppAccessDenied(), `Your role has no grant for "${commandLabel(app, id)}".`)
            : new AppAccessDenied();
        if (identity.kind === 'service' && serviceRoleRefusal(app, identity.roles)) throw new AppAccessDenied();
        /* A command the App withholds from a lender's operator inside a dealer
           (`support: 'refuse'`). Today a support visit is read-only: the tenant
           contexts refuse every command before it reaches here (tenantContexts.ts),
           and nothing yet mints a principal carrying `support`. This is the guard
           for the day a visit may act, so an App can already keep an operation whose
           consequence leaves the dealer's records theirs to run. The dealer's own
           members are unaffected. */
        if (identity.support === true && binding.command.support === 'refuse') throw new AppAccessDenied();
        const access = accessOf(identity.roles);
        /* A signed-in caller is told which table: the refusal is theirs to act on, and the fixed sentence sent them to
           the command's author. (A public caller never reaches here, and keeps the generic message.) */
        /* A table it writes beside its target, which the role cannot read, is no reason to refuse the run: a command
           that files a photo, logs a line or leaves a to-do for another team only adds a row there, and a role that
           may send one need not browse every other (a write grant never implies a read grant). It is held to adding
           (insertOnly, enforced by the executor's db), so read stays where the role puts it: a handler that reads,
           counts, changes or removes those rows is refused as before. */
        for (const local of binding.command.write) {
          const resource = binding.logical(local);
          if (local !== binding.command.target && !access.readable.has(resource))
            insertOnly.set(
              local,
              `Your role cannot read ${recordNoun(app.resources?.[resource]?.noun, resource)} records, which "${commandLabel(app, id)}" reads: it may only add them.`,
            );
        }
        const unread = binding.callerReads.find(
          (table) => !access.readable.has(table) && ![...insertOnly.keys()].some((local) => binding.logical(local) === table),
        );
        if (unread !== undefined) {
          const noun = app.resources?.[unread]?.noun;
          throw sayRefusal(
            new AppAccessDenied(),
            `Your role cannot read ${recordNoun(noun, unread)} records, which "${commandLabel(app, id)}" needs.`,
          );
        }
        /* A table it looks up that the role cannot read is said by name, as a handler's read is: the person could not
           read it, so neither may the command they run. It refuses this command, nothing after it. */
        const unlooked = binding.lookup?.tables.find((table) => !access.readable.has(table));
        if (unlooked !== undefined)
          throw sayRefusal(
            new AppAccessDenied(),
            `Your role cannot read ${recordNoun(app.resources?.[unlooked]?.noun, unlooked)} records, which "${commandLabel(app, id)}" looks up.`,
          );
        if (binding.lookup?.tenantOwned.length)
          lookupTables = narrowedLookup(binding.lookup.reader, binding.lookup.tenantOwned, access.fields, access.hidden);
        // A job's service principal prepares no form and presses no button.
        const seen = access.fields?.get(binding.resource)?.read;
        if (seen && identity.kind !== 'service') issueTargetColumns(identity, seen);
        if (access.fields && identity.kind !== 'service') {
          const fields = access.fields;
          issueReadColumns(identity, (local) => fields.get(binding.logical(local))?.read);
        }
        if (!access.readable.has(binding.resource) && identity.kind !== 'service') issueTargetUnreadable(identity);
      }
      /* The links a handler may mint (context.link): its target's, in an App that serves links at all
         (appLinkProblems) — on one existing record, by a signed-in person or a service, or on the one record a public
         command made, for its visitor alone (the execution finds that row). A link's holder mints no further link. In a
         tenant App only a member or a service mints, on one existing record of its own tenant: a visitor's run lands
         through intake, which places a tenant by an address, and a link is held to the tenant whose row it names. */
      const declaredLinks = app.resources?.[binding.resource]?.links;
      const onRecord =
        identity.kind !== 'public' && identity.kind !== 'link' && (binding.command.targets ?? 'one') === 'one' && !creating.has(id);
      const mints = declaredLinks && (isTenantApp(app) ? onRecord : identity.kind === 'public' || onRecord) ? declaredLinks : undefined;
      /* A row removed ends the links minted on it, whoever removes it and under whichever command: each written
         table whose resource declares links is named here, and the removal revokes in its own transaction. */
      const linkedTables = new Map<string, string>();
      for (const local of binding.command.write) {
        const resource = binding.logical(local);
        if (app.resources?.[resource]?.links) linkedTables.set(local, resource);
      }
      return Object.freeze({
        command: binding.command,
        resource: binding.resource,
        actor: identity,
        // A creating command (`targets: 'none'`) creates its rows: the envelope names no key.
        // A `targets: 'one'` command (including a public record transition) carries the target's primary key.
        keyColumns: creating.has(id) ? Object.freeze([]) : binding.keyColumns,
        connection: binding.connection,
        read: binding.read,
        write: binding.write,
        catalog: binding.catalog,
        ...(binding.versionField ? { versionField: binding.versionField } : {}),
        ...(lookupTables ? { lookupTables } : {}),
        ...(binding.machine ? { machine: machineFor(binding.machine, identity) } : {}),
        ...(binding.timezone ? { timezone: binding.timezone } : {}),
        ...(binding.words ? { words: binding.words } : {}),
        ...(binding.currency ? { currency: binding.currency } : {}),
        ...(binding.people ? { people: binding.people } : {}),
        ...(binding.files ? { files: binding.files } : {}),
        ...(binding.fileReads ? { fileReads: binding.fileReads } : {}),
        ...(insertOnly.size ? { insertOnly } : {}),
        ...(binding.audited ? { audited: binding.audited } : {}),
        ...(mints ? { links: mints } : {}),
        ...(linkedTables.size ? { linkedTables } : {}),
        publicLink: publicLinkTo.bind(undefined, app),
        table(local: string, writing = false): string {
          if (!(writing ? binding.command.write : binding.command.read).includes(local)) throw new AppAccessDenied();
          return binding.logical(local);
        },
      });
    },
  });
}

/* The people table by its local name in the command's catalog, where the command reads it: a handler's `me`
   on a reference to it is the actor's row, looked up in the same transaction as the write. */
function peopleIn(app: AppDef, schema: DatabaseSchema, catalog: CommandCatalog, byAccount = false): { people?: CommandPeople } {
  const { table, column } = personTable(app, schema);
  if (!table || !column) return {};
  const local = Object.keys(catalog).find((name) => catalog[name].meta.id === table.id);
  return local
    ? {
        people: Object.freeze({
          table: local,
          column,
          key: primaryKey(table)[0],
          id: table.id,
          ...(byAccount ? { account: true as const } : {}),
        }),
      }
    : {};
}
